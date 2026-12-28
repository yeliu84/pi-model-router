import {
  calculateCost,
  getPromptCacheTtlMs,
  isContextOverflow,
  type Api,
  type Context,
  type Message,
  type Model,
  type SystemMessage,
  type Usage,
} from '@earendil-works/pi-ai';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type {
  AgentMessage,
  ThinkingLevel,
} from '@earendil-works/pi-agent-core';
import type {
  RouterConfig,
  RoutingDecision,
  RouterTier,
  RouterPinByProfile,
  RouterThinkingByProfile,
  RouterModelRegistry,
  RouterModelCapabilityLookup,
  VirtualRouterState,
  RouterVirtualModelDefinition,
  ModelRouteRequest,
  ModelRoute,
  ModelCooldownEntry,
  CustomSessionEntry,
  SystemPromptModel,
  UsageRecord,
  WarmCacheInfo,
} from './types';
import {
  profileNames,
  resolveProfileName,
  parseCanonicalModelRef,
  parsePositiveNumber,
  findModelByRef,
  isObjectRecord,
  ROUTER_TIERS,
  THINKING_LEVELS,
  DEFAULT_THINKING_LEVELS,
  resolveContextWindow,
  resolveMaxTokens,
  resolveThinkingLevels,
  collectProfileThinkingLevels,
  getUnsupportedTiers,
  clampThinkingLevel,
} from './config';
import {
  TIER_RANK,
  phaseForTier,
  resolveAvailableTier,
  buildRoutingDecision,
  decideRouting,
  runClassifier,
  hasImageAttachment,
  hasExplicitLowHint,
  hasExplicitTierHint,
  matchesCustomRule,
  isSyntheticSummaryMessage,
  getLastUserText,
  resolveTurnUserMessage,
} from './routing';
import { isRoutingDecision, isSameVirtualRouterState } from './state';
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  MIN_RATE_LIMIT_COOLDOWN_MS,
  MAX_RATE_LIMIT_COOLDOWN_MS,
  DEFAULT_PROMPT_CACHE_TTL_MS,
  MAX_CLOCK_SKEW_MS,
  MIN_SILENT_CACHE_PREFIX_TOKENS,
  DEFAULT_ESTIMATED_OUTPUT_TOKENS,
  MIN_ESTIMATED_OUTPUT_TOKENS,
  MAX_ESTIMATED_OUTPUT_TOKENS,
} from './constants';

let countedObjects = new WeakSet<object>();

export const resetCountedMessageCosts = (): void => {
  countedObjects = new WeakSet<object>();
};

const isBillableUsageRecord = (value: Record<string, unknown>): boolean =>
  value.role === 'assistant' ||
  value.role === 'toolResult' ||
  value.type === 'compaction' ||
  value.type === 'branch_summary' ||
  value.type === 'usage';

const extractUsageTotalCost = (
  usageObj: Record<string, unknown> | undefined,
): number => {
  const costObj =
    usageObj && isObjectRecord(usageObj.cost) ? usageObj.cost : undefined;
  if (!costObj) return 0;
  if (typeof costObj.total === 'number' && Number.isFinite(costObj.total)) {
    return costObj.total > 0 ? costObj.total : 0;
  }
  return (
    (parsePositiveNumber(costObj.input) ?? 0) +
    (parsePositiveNumber(costObj.output) ?? 0) +
    (parsePositiveNumber(costObj.cacheRead) ?? 0) +
    (parsePositiveNumber(costObj.cacheWrite) ?? 0)
  );
};

const extractSingleUsageCost = (item: unknown): number => {
  if (!isObjectRecord(item)) return 0;
  if (item.type === 'message') {
    return extractSingleUsageCost(item.message);
  }
  const usageObj = isObjectRecord(item.usage) ? item.usage : undefined;
  if (
    !isBillableUsageRecord(item) ||
    countedObjects.has(item) ||
    (usageObj !== undefined && countedObjects.has(usageObj))
  ) {
    return 0;
  }
  countedObjects.add(item);
  const total = extractUsageTotalCost(usageObj);
  if (total > 0 && usageObj) {
    countedObjects.add(usageObj);
    return total;
  }
  return 0;
};

export const extractUncountedMessageCost = (input: unknown): number => {
  if (!isObjectRecord(input)) return 0;
  if (isBillableUsageRecord(input) || input.type === 'message') {
    return extractSingleUsageCost(input);
  }
  const items = [
    input.message,
    ...(Array.isArray(input.toolResults) ? input.toolResults : []),
    input.compactionEntry,
    input.summaryEntry,
  ];
  let cost = 0;
  for (const item of items) {
    cost += extractSingleUsageCost(item);
  }
  return cost;
};

export const markMessageCostCounted = (input: unknown): void => {
  extractUncountedMessageCost(input);
};

export const extractTrailingBranchUsageCost = (
  entries: readonly CustomSessionEntry[] | undefined,
): number => {
  if (!entries) return 0;
  let cost = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === 'custom' && entry.customType === 'router-state') {
      break;
    }
    cost += extractUncountedMessageCost(entry);
  }
  return cost;
};

const getCaseInsensitiveHeader = (
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined => {
  if (!headers) return undefined;
  if (name in headers) return headers[name];
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
};

const clampCooldownMs = (ms: number): number =>
  Math.min(
    MAX_RATE_LIMIT_COOLDOWN_MS,
    Math.max(MIN_RATE_LIMIT_COOLDOWN_MS, Math.ceil(ms)),
  );

export const parseRetryAfterMs = (
  headers: Record<string, string> | undefined,
  now = Date.now(),
): number | undefined => {
  const retryAfterMsRaw = getCaseInsensitiveHeader(
    headers,
    'retry-after-ms',
  )?.trim();
  if (retryAfterMsRaw) {
    const ms = Number(retryAfterMsRaw);
    if (Number.isFinite(ms) && ms > 0) return clampCooldownMs(ms);
  }

  const retryAfterRaw = getCaseInsensitiveHeader(
    headers,
    'retry-after',
  )?.trim();
  if (retryAfterRaw) {
    const seconds = Number(retryAfterRaw);
    const delayMs = Number.isFinite(seconds)
      ? seconds * 1000
      : Date.parse(retryAfterRaw) - now;
    if (Number.isFinite(delayMs) && delayMs > 0)
      return clampCooldownMs(delayMs);
  }

  return undefined;
};

const pruneExpiredCooldowns = (
  cooldowns: Map<string, ModelCooldownEntry> | undefined,
  now = Date.now(),
): void => {
  if (!cooldowns) return;
  for (const [modelRef, entry] of cooldowns) {
    if (entry.until <= now) {
      cooldowns.delete(modelRef);
    }
  }
};

export const getActiveCooldownRemainingMs = (
  cooldowns: ReadonlyMap<string, ModelCooldownEntry> | undefined,
  modelRef: string,
  now = Date.now(),
): number => {
  const entry = cooldowns?.get(modelRef);
  return entry && entry.until > now ? entry.until - now : 0;
};

export const applyProviderResponseCooldown = (
  cooldowns: Map<string, ModelCooldownEntry>,
  modelRef: string | undefined,
  status: number,
  headers: Record<string, string> | undefined,
  now = Date.now(),
): boolean => {
  pruneExpiredCooldowns(cooldowns, now);
  if (!modelRef || modelRef.startsWith('router/')) {
    return false;
  }
  if (status >= 200 && status < 300) {
    return cooldowns.delete(modelRef);
  }
  if (status === 429 || status === 503 || status === 529) {
    const headerDelay = parseRetryAfterMs(headers, now);
    const delayMs =
      headerDelay ??
      (status === 429 || status === 529
        ? DEFAULT_RATE_LIMIT_COOLDOWN_MS
        : undefined);
    if (!delayMs) return false;
    const nextUntil = Math.max(
      cooldowns.get(modelRef)?.until ?? 0,
      now + delayMs,
    );
    cooldowns.set(modelRef, { until: nextUntil, status });
    return true;
  }
  return false;
};

const estimateMessagesTokens = (messages: readonly Message[]): number => {
  let chars = 0;
  let images = 0;
  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      chars += msg.content.length;
      continue;
    }
    for (const part of msg.content) {
      if (part.type === 'text') chars += part.text.length;
      else if (part.type === 'thinking' && !part.redacted)
        chars += part.thinking.length;
      else if (part.type === 'toolCall')
        chars +=
          part.name.length + (JSON.stringify(part.arguments) ?? '').length;
      else if (part.type === 'image') images++;
    }
  }
  return Math.ceil(chars / 4) + images * 1200;
};

/**
 * Detect mid-tool-loop steering messages: Pi delivers steering inside the active
 * tool loop right after appending toolResult(s), so the last non-system message
 * before trailing user message(s) is a toolResult (unlike queued follow-ups or
 * fresh turns, which follow a completed assistant message).
 */
export const isMidRunSteering = (messages: readonly Message[]): boolean => {
  let seenUser = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === 'system') continue;
    if (msg.role === 'user') {
      if (isSyntheticSummaryMessage(msg)) return false;
      seenUser = true;
      continue;
    }
    return seenUser && msg.role === 'toolResult';
  }
  return false;
};

const getCacheRetentionEnv = (): string | undefined =>
  process.env.PI_CACHE_RETENTION?.trim().toLowerCase();

/**
 * Whether `model` sends explicit prompt-cache write instructions (charging
 * `cost.cacheWrite` on new blocks and reporting 0 `cacheRead`/`cacheWrite`
 * when uncached), as opposed to automatic server-side prefix caching at `1x`
 * `input` rate (such as OpenAI Responses / Codex / Azure under default `short`
 * retention, even when the catalog lists a `cost.cacheWrite` rate for `long`).
 */
const usesExplicitCacheWrite = (model: Model<Api>): boolean => {
  if (model.cost.cacheWrite <= 0) return false;
  if (
    model.api === 'anthropic-messages' ||
    model.api === 'bedrock-converse-stream'
  ) {
    return true;
  }
  if (model.api === 'openai-completions') {
    const rawCompat: unknown = model.compat;
    const compat = isObjectRecord(rawCompat) ? rawCompat : undefined;
    return (
      compat?.cacheControlFormat === 'anthropic' ||
      model.provider === 'anthropic' ||
      (model.provider === 'openrouter' &&
        (model.id.startsWith('anthropic/') ||
          model.id.startsWith('~anthropic/')))
    );
  }
  const isLongRetention = getCacheRetentionEnv() === 'long';
  if (model.api === 'openai-responses') {
    return isLongRetention;
  }
  if (model.api === 'pi-messages') {
    return (
      model.promptCache !== undefined ||
      model.id.includes('claude') ||
      isLongRetention
    );
  }
  return false;
};

/**
 * Whether `model` encodes mid-conversation thinking-level changes in-band
 * (`configuration_update` items on OpenAI Responses / Codex, or effort-marker
 * system messages on Anthropic) so lowering thinking effort preserves the
 * provider's cached prompt prefix.
 */
export const supportsCacheSafeEffortChange = (
  model: Model<Api>,
  registry?: Pick<RouterModelRegistry, 'isUsingOAuth'>,
): boolean => {
  const rawCompat: unknown = model.compat;
  if (
    !model.reasoning ||
    !isObjectRecord(rawCompat) ||
    rawCompat.supportsMidConvoEffort !== true
  ) {
    return false;
  }
  if (
    model.api === 'anthropic-messages' ||
    model.api === 'openai-codex-responses'
  ) {
    return true;
  }
  if (model.api === 'openai-responses') {
    return !(model.provider === 'openai' && registry?.isUsingOAuth?.(model));
  }
  return false;
};

/**
 * Whether switching between `'off'` and a non-`'off'` thinking level changes
 * top-level request structure instead of being encoded in-band (`anthropic-messages`
 * toggles `thinking.type: "disabled"` vs `"adaptive"` + effort markers, and
 * `openai-responses` omits `configuration_update` items and `include` when `'off'`,
 * whereas `openai-codex-responses` sends `'off'` in-band as `effort: "none"`).
 */
const cannotCrossOffInBand = (model: Model<Api>): boolean =>
  (model.api === 'anthropic-messages' || model.api === 'openai-responses') &&
  model.thinkingLevelMap?.off !== null;

const doesEffortChangeLoseWarmCache = (
  model: Model<Api>,
  registry: Pick<RouterModelRegistry, 'isUsingOAuth'> | undefined,
  fromDelegated: ThinkingLevel,
  toDelegated: ThinkingLevel,
): boolean => {
  if (fromDelegated === toDelegated) return false;
  if (!supportsCacheSafeEffortChange(model, registry)) return true;
  return (
    cannotCrossOffInBand(model) &&
    (fromDelegated === 'off') !== (toDelegated === 'off')
  );
};

const resolveWarmCacheThinking = (
  warmModel: Model<Api>,
  keptTier: RouterTier,
  basePreviousThinking: ThinkingLevel,
  previousEffectiveThinking: ThinkingLevel,
  lastDelegatedThinking: ThinkingLevel,
  desiredThinking: ThinkingLevel,
  profile: RouterConfig['profiles'][string],
  registry: RouterModelRegistry,
): ThinkingLevel => {
  if (!supportsCacheSafeEffortChange(warmModel, registry)) {
    return previousEffectiveThinking;
  }
  const blocksOffCrossing = cannotCrossOffInBand(warmModel);
  if (blocksOffCrossing && lastDelegatedThinking === 'off') {
    return 'off';
  }
  const rawCandidate: ThinkingLevel =
    blocksOffCrossing && desiredThinking === 'off' ? 'low' : desiredThinking;
  const supported = resolveThinkingLevels(
    keptTier,
    profile,
    registry,
    warmModel,
  );
  const allowOff = warmModel.thinkingLevelMap?.off !== null;
  const clampedCandidate = clampThinkingLevel(
    rawCandidate,
    supported,
    allowOff,
  );
  const clampedBase = clampThinkingLevel(
    basePreviousThinking,
    supported,
    allowOff,
  );
  return THINKING_LEVELS.indexOf(clampedCandidate) <
    THINKING_LEVELS.indexOf(clampedBase)
    ? clampedCandidate
    : basePreviousThinking;
};

const inspectPostAssistantBranchState = (
  messages: readonly Message[],
  lastAssistantIdx: number,
  lastAssistant: {
    provider: string;
    model: string;
    responseModel?: string;
  },
  branchEntries?: readonly CustomSessionEntry[],
): { invalidated: boolean; latestWarmAt: number } => {
  let latestWarmAt = 0;
  if (branchEntries && branchEntries.length > 0) {
    for (let i = branchEntries.length - 1; i >= 0; i--) {
      const entry = branchEntries[i];
      if (
        entry.type === 'compaction' ||
        entry.type === 'branch_summary' ||
        entry.type === 'context_edit'
      ) {
        return { invalidated: true, latestWarmAt: 0 };
      }
      if (
        entry.type === 'usage' &&
        entry.kind === 'cache_warm' &&
        entry.provider === lastAssistant.provider &&
        (entry.model === lastAssistant.model ||
          (typeof lastAssistant.responseModel === 'string' &&
            entry.model === lastAssistant.responseModel))
      ) {
        const parsed =
          typeof entry.timestamp === 'number'
            ? entry.timestamp
            : typeof entry.timestamp === 'string'
              ? Date.parse(entry.timestamp)
              : Number.NaN;
        if (Number.isFinite(parsed) && parsed > latestWarmAt) {
          latestWarmAt = parsed;
        }
        continue;
      }
      if (
        entry.type === 'message' &&
        isObjectRecord(entry.message) &&
        entry.message.role === 'assistant' &&
        entry.message.stopReason !== 'error' &&
        entry.message.stopReason !== 'aborted'
      ) {
        break;
      }
    }
  }
  for (let i = lastAssistantIdx + 1; i < messages.length; i++) {
    if (isSyntheticSummaryMessage(messages[i])) {
      return { invalidated: true, latestWarmAt: 0 };
    }
  }
  return { invalidated: false, latestWarmAt };
};

export const detectWarmCache = (
  messages: readonly Message[],
  branchEntries: readonly CustomSessionEntry[] | undefined,
  previousTargetRef: string | undefined,
  registry: RouterModelRegistry,
  now = Date.now(),
): WarmCacheInfo | undefined => {
  if (!previousTargetRef || getCacheRetentionEnv() === 'none') {
    return undefined;
  }
  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (
      msg.role === 'assistant' &&
      msg.stopReason !== 'error' &&
      msg.stopReason !== 'aborted'
    ) {
      lastAssistantIdx = i;
      break;
    }
  }
  if (lastAssistantIdx === -1) return undefined;
  const lastAssistant = messages[lastAssistantIdx];
  if (lastAssistant.role !== 'assistant') return undefined;

  const assistantRef = `${lastAssistant.provider}/${lastAssistant.model}`;
  if (assistantRef !== previousTargetRef) return undefined;
  const branchState = inspectPostAssistantBranchState(
    messages,
    lastAssistantIdx,
    lastAssistant,
    branchEntries,
  );
  if (branchState.invalidated) {
    return undefined;
  }

  const prevModel = registry.find(lastAssistant.provider, lastAssistant.model);
  if (
    !prevModel ||
    prevModel.api === 'pi-virtual' ||
    (registry.hasConfiguredAuth && !registry.hasConfiguredAuth(prevModel))
  ) {
    return undefined;
  }

  const usage = lastAssistant.usage;
  const cachedTokens = (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
  const inputTokens = usage?.input ?? 0;
  const prefixTokens = usesExplicitCacheWrite(prevModel)
    ? cachedTokens
    : cachedTokens > 0 || inputTokens >= MIN_SILENT_CACHE_PREFIX_TOKENS
      ? inputTokens + cachedTokens
      : 0;
  if (!Number.isFinite(prefixTokens) || prefixTokens <= 0) {
    return undefined;
  }

  const explicitTtlMs = getPromptCacheTtlMs(prevModel, undefined);
  const hasCheaperCacheReads =
    (prevModel.cost.cacheRead > 0 || prevModel.cost.cacheWrite > 0) &&
    prevModel.cost.cacheRead < prevModel.cost.input;
  const ttlMs =
    explicitTtlMs ??
    (hasCheaperCacheReads ? DEFAULT_PROMPT_CACHE_TTL_MS : undefined);
  if (!ttlMs) return undefined;

  if (
    typeof lastAssistant.timestamp !== 'number' ||
    lastAssistant.timestamp <= 0
  ) {
    return undefined;
  }
  const lastTouchedAt = Math.max(
    lastAssistant.timestamp,
    branchState.latestWarmAt,
  );
  const ageMs = now - lastTouchedAt;
  if (!Number.isFinite(ageMs) || ageMs < -MAX_CLOCK_SKEW_MS || ageMs >= ttlMs) {
    return undefined;
  }

  return {
    model: prevModel,
    modelRef: assistantRef,
    prefixTokens,
    lastOutputTokens: Math.max(0, usage?.output ?? 0),
    ttlMs,
  };
};

const hasModelPricing = (model: Model<Api>): boolean =>
  model.cost.input > 0 || model.cost.cacheRead > 0 || model.cost.cacheWrite > 0;

const estimateTokenCost = (
  model: Model<Api>,
  tokens: Partial<
    Pick<
      Usage,
      'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'cacheWrite1h'
    >
  >,
): number => {
  const usage: Usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    ...tokens,
  };
  return calculateCost(model, usage).total;
};

const buildFreshInputTokens = (
  model: Model<Api>,
  tokens: number,
  isLongRetention: boolean,
): Partial<Pick<Usage, 'input' | 'cacheWrite' | 'cacheWrite1h'>> => {
  if (!usesExplicitCacheWrite(model)) {
    return { input: tokens };
  }
  return isLongRetention && model.promptCache?.long !== undefined
    ? { cacheWrite: tokens, cacheWrite1h: tokens }
    : { cacheWrite: tokens };
};

export const evaluateWarmCacheSwitchCost = (
  warmCache: WarmCacheInfo,
  nextModel: Model<Api>,
  newInputTokens: number,
): {
  shouldStay: boolean;
  stayCost: number;
  switchCost: number;
} => {
  if (
    warmCache.model.provider === nextModel.provider &&
    warmCache.model.id === nextModel.id
  ) {
    return { shouldStay: false, stayCost: 0, switchCost: 0 };
  }
  if (!hasModelPricing(warmCache.model) || !hasModelPricing(nextModel)) {
    return { shouldStay: false, stayCost: 0, switchCost: 0 };
  }
  const isLongRetention = getCacheRetentionEnv() === 'long';
  // Both staying and switching must send the previous assistant reply plus the
  // new user prompt as uncached/newly written input tokens.
  const deltaInputTokens =
    Math.max(0, newInputTokens) + Math.max(0, warmCache.lastOutputTokens);
  const estOutputTokens = Math.min(
    MAX_ESTIMATED_OUTPUT_TOKENS,
    Math.max(
      MIN_ESTIMATED_OUTPUT_TOKENS,
      warmCache.lastOutputTokens || DEFAULT_ESTIMATED_OUTPUT_TOKENS,
    ),
  );
  const stayCost = estimateTokenCost(warmCache.model, {
    cacheRead: warmCache.prefixTokens,
    ...buildFreshInputTokens(
      warmCache.model,
      deltaInputTokens,
      isLongRetention,
    ),
    output: estOutputTokens,
  });
  const totalInput = warmCache.prefixTokens + deltaInputTokens;
  const switchCost = estimateTokenCost(nextModel, {
    ...buildFreshInputTokens(nextModel, totalInput, isLongRetention),
    output: estOutputTokens,
  });
  return {
    shouldStay: stayCost < switchCost,
    stayCost,
    switchCost,
  };
};

const preferCandidates = (
  candidates: string[],
  predicate: (ref: string) => boolean,
): string[] => {
  if (candidates.length <= 1) return candidates;
  const preferred: string[] = [];
  const rest: string[] = [];
  for (const candidate of candidates) {
    (predicate(candidate) ? preferred : rest).push(candidate);
  }
  return preferred.length > 0 ? [...preferred, ...rest] : candidates;
};

const isStrictToolsFallbackMessage = (message: unknown): boolean =>
  isObjectRecord(message) &&
  Array.isArray(message.diagnostics) &&
  message.diagnostics.some(
    (d) =>
      isObjectRecord(d) &&
      (d.type === 'anthropic_strict_tools_fallback' ||
        d.type === 'bedrock_strict_tools_fallback') &&
      isObjectRecord(d.details) &&
      d.details.reason === 'schema_enforcement_failed',
  );

const unwrapOriginalReasoning = (reasoning: string): string => {
  const marker = ' (Original: ';
  const idx = reasoning.indexOf(marker);
  return idx !== -1 && reasoning.endsWith(')')
    ? reasoning.slice(idx + marker.length, -1)
    : reasoning;
};

const formatModelSwitchReasoning = ({
  resolvedRef,
  tier,
  originalTarget,
  rawReasoning,
  reason,
  failed,
  preCooldownFirst,
  preCooldownRemainingMs,
  isPrimaryRecovery,
  isVisionFallback,
  isOriginalUnavailable,
}: {
  resolvedRef: string;
  tier: RouterTier;
  originalTarget: string;
  rawReasoning: string;
  reason: ModelRouteRequest<VirtualRouterState>['reason'];
  failed: ModelRouteRequest<VirtualRouterState>['failed'];
  preCooldownFirst: string | undefined;
  preCooldownRemainingMs: number;
  isPrimaryRecovery: boolean;
  isVisionFallback: boolean;
  isOriginalUnavailable: boolean;
}): string => {
  const baseReasoning = unwrapOriginalReasoning(rawReasoning);
  if (reason === 'retry' && failed) {
    const errSuffix = failed.message.errorMessage
      ? ` (${failed.message.errorMessage})`
      : '';
    return `Fallback to ${resolvedRef} after ${failed.model.provider}/${failed.model.id} failed${errSuffix}. (Original: ${baseReasoning})`;
  }
  if (isPrimaryRecovery) {
    return `Recovered primary ${resolvedRef} for ${tier} tier. (Original: ${baseReasoning})`;
  }
  if (
    preCooldownFirst &&
    preCooldownRemainingMs > 0 &&
    resolvedRef !== preCooldownFirst
  ) {
    const secs = Math.ceil(preCooldownRemainingMs / 1000);
    return `Fallback to ${resolvedRef} while ${preCooldownFirst} is cooling down (${secs}s remaining). (Original: ${baseReasoning})`;
  }
  if (preCooldownFirst && resolvedRef !== preCooldownFirst) {
    return `Fallback to ${resolvedRef} because ${preCooldownFirst} was unavailable. (Original: ${baseReasoning})`;
  }
  if (isVisionFallback) {
    return `Fallback to ${resolvedRef} because ${originalTarget} does not support image attachments. (Original: ${baseReasoning})`;
  }
  if (isOriginalUnavailable) {
    return `Fallback to ${resolvedRef} because ${originalTarget} was unavailable. (Original: ${baseReasoning})`;
  }
  if (resolvedRef !== originalTarget) {
    return `Preserved fallback ${resolvedRef} for ${tier} tier. (Original: ${baseReasoning})`;
  }
  return rawReasoning;
};

const ROUTER_MODEL_SECTION_RE =
  /^<model>\nYou are powered by the model [^\n]+ \((?:id: [^\n]+, )?provider: router\)\.\n<\/model>$/;

export const renderSystemPromptModelSection = (
  model: SystemPromptModel,
): string => {
  const name = model.name || model.id;
  const details =
    name === model.id
      ? `provider: ${model.provider}`
      : `id: ${model.id}, provider: ${model.provider}`;
  return `<model>\nYou are powered by the model ${name} (${details}).\n</model>`;
};

const isSystemMessage = (message: AgentMessage): message is SystemMessage =>
  typeof message === 'object' && message !== null && message.role === 'system';

const hasNonEmptySystemContent = (content: SystemMessage['content']): boolean =>
  typeof content === 'string'
    ? content.length > 0
    : content.some((part) => part.type === 'text' && part.text.length > 0);

const isEmptySystemMessage = (msg: SystemMessage): boolean =>
  !hasNonEmptySystemContent(msg.content) &&
  (!msg.toolsAdded || msg.toolsAdded.length === 0) &&
  (!msg.toolsRemoved || msg.toolsRemoved.length === 0);

const omitModelSection = (
  msg: SystemMessage,
  index: number,
): SystemMessage | undefined => {
  const { model: _dropped, ...remainingSections } = msg.sections ?? {};
  const hasRemainingSections = Object.keys(remainingSections).length > 0;
  if (index > 0 && !hasRemainingSections && isEmptySystemMessage(msg)) {
    return undefined;
  }
  const { sections: _prevSections, ...rest } = msg;
  return hasRemainingSections ? { ...rest, sections: remainingSections } : rest;
};

/**
 * Replace Pi 1.9.1+'s virtual `router/*` `<model>` system prompt section with
 * the routed physical model's real identity (preserving prompt caches across
 * continuations, virtual profile switches, and physical→router switches onto
 * the same physical model).
 */
export const rewriteRoutedModelSection = (
  messages: readonly AgentMessage[],
  routedModel: SystemPromptModel,
): AgentMessage[] | undefined => {
  const modelPatches: Array<{ index: number; value: string | null }> = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!isSystemMessage(msg) || !msg.sections || !('model' in msg.sections)) {
      continue;
    }
    const value = msg.sections.model;
    if (typeof value === 'string' || value === null) {
      modelPatches.push({ index: i, value });
    }
  }
  if (modelPatches.length === 0) return undefined;

  const lastPatch = modelPatches[modelPatches.length - 1];
  if (
    typeof lastPatch.value !== 'string' ||
    !ROUTER_MODEL_SECTION_RE.test(lastPatch.value)
  ) {
    return undefined;
  }

  let runStart = modelPatches.length - 1;
  while (runStart > 0) {
    const prev = modelPatches[runStart - 1];
    if (
      typeof prev.value === 'string' &&
      ROUTER_MODEL_SECTION_RE.test(prev.value)
    ) {
      runStart--;
    } else {
      break;
    }
  }

  const previousPhysicalValue =
    runStart > 0 ? modelPatches[runStart - 1].value : undefined;
  const rendered = renderSystemPromptModelSection(routedModel);
  const keepFirstPatch = previousPhysicalValue !== rendered;
  const firstRunIndex = modelPatches[runStart].index;
  const omitIndices = new Set<number>();
  for (
    let i = keepFirstPatch ? runStart + 1 : runStart;
    i < modelPatches.length;
    i++
  ) {
    omitIndices.add(modelPatches[i].index);
  }

  const nextMessages: AgentMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (omitIndices.has(i) && isSystemMessage(msg)) {
      const updated = omitModelSection(msg, i);
      if (updated) nextMessages.push(updated);
    } else if (i === firstRunIndex && keepFirstPatch && isSystemMessage(msg)) {
      nextMessages.push({
        ...msg,
        sections: {
          ...msg.sections,
          model: rendered,
        },
      });
    } else {
      nextMessages.push(msg);
    }
  }
  return nextMessages;
};

const supportsReasoning = (
  profile: RouterConfig['profiles'][string],
  modelRegistry: RouterModelCapabilityLookup | undefined,
): boolean =>
  ROUTER_TIERS.some((tier) => {
    const tierConfig = profile[tier];
    if (!tierConfig) return false;
    const resolved = findModelByRef(tierConfig.model, modelRegistry);
    return resolved?.reasoning ?? tierConfig.reasoning !== false;
  });

const resolveVirtualThinkingLevels = (
  profile: RouterConfig['profiles'][string],
  modelRegistry: RouterModelCapabilityLookup | undefined,
): ThinkingLevel[] => {
  if (!supportsReasoning(profile, modelRegistry)) return ['off'];
  const profileLevels = collectProfileThinkingLevels(profile, modelRegistry);
  const configuredTierCount = ROUTER_TIERS.filter((tier) =>
    Boolean(profile[tier]),
  ).length;
  const anyTierSupportsOff =
    getUnsupportedTiers(profile, 'off', modelRegistry).length <
    configuredTierCount;
  const levels = THINKING_LEVELS.filter(
    (level) =>
      (level === 'off' && anyTierSupportsOff) ||
      profileLevels.has(level) ||
      (profileLevels.size === 0 && DEFAULT_THINKING_LEVELS.includes(level)),
  );
  return levels.length > 0 ? levels : ['off'];
};

const getTierModels = (
  profile: RouterConfig['profiles'][string],
  tier: RouterTier,
  preferredModel?: string,
): string[] => {
  const tierConfig = profile[tier];
  if (!tierConfig) return preferredModel ? [preferredModel] : [];
  const base = [
    ...new Set([tierConfig.model, ...(tierConfig.fallbacks ?? [])]),
  ];
  if (!preferredModel) return base;
  const preferredIdx = base.indexOf(preferredModel);
  if (preferredIdx === -1) return [preferredModel, ...base];
  if (preferredIdx === 0) return base;
  return [...base.slice(preferredIdx), ...base.slice(0, preferredIdx)];
};

const resolveVirtualInputModalities = (
  profile: RouterConfig['profiles'][string],
  modelRegistry: RouterModelCapabilityLookup | undefined,
): ('text' | 'image')[] => {
  if (!modelRegistry) return ['text', 'image'];
  const refs = ROUTER_TIERS.flatMap((tier) => getTierModels(profile, tier));
  if (refs.length === 0) return ['text', 'image'];
  const anySupportsImage = refs.some((ref) => {
    const resolved = findModelByRef(ref, modelRegistry);
    return !resolved || Boolean(resolved.input?.includes('image'));
  });
  return anySupportsImage ? ['text', 'image'] : ['text'];
};

const inferDecisionFromPrevious = (
  profileName: string,
  profile: RouterConfig['profiles'][string],
  previous: ModelRouteRequest<VirtualRouterState>['previous'],
  thinkingOverrides?: RouterThinkingByProfile[string],
): RoutingDecision | undefined => {
  if (!previous) return undefined;
  const targetRef = `${previous.model.provider}/${previous.model.id}`;
  const tier = ROUTER_TIERS.find((t) =>
    getTierModels(profile, t).includes(targetRef),
  );
  if (!tier) return undefined;
  const decision = buildRoutingDecision(
    profileName,
    profile,
    tier,
    phaseForTier(tier),
    `Inferred ${tier} tier from previous response (${targetRef}).`,
    thinkingOverrides,
  );
  return {
    ...decision,
    targetProvider: previous.model.provider,
    targetModelId: previous.model.id,
    targetLabel: targetRef,
    thinking:
      thinkingOverrides?.[tier] ?? previous.thinkingLevel ?? decision.thinking,
    ...(profile[tier]?.model !== targetRef ? { isFallback: true } : {}),
  };
};

export interface RouterProviderState<TContext = ExtensionContext> {
  lastRegisteredModels: string;
  readonly currentConfig: RouterConfig;
  readonly currentModelRegistry: RouterModelRegistry | undefined;
  readonly lastExtensionContext: TContext | undefined;
  selectedProfile: string | undefined;
  routerEnabled: boolean;
  lastDecision: RoutingDecision | undefined;
  readonly thinkingByProfile: RouterThinkingByProfile;
  readonly pinnedTierByProfile: RouterPinByProfile;
  accumulatedCost: number;
  modelCooldowns?: Map<string, ModelCooldownEntry>;
  inFlightModelRef?: string;
  inFlightModel?: SystemPromptModel;
  activeRunTurns?: number;
}

export interface RouterProviderActions<TContext = ExtensionContext> {
  persistState: () => void;
  recordDebugDecision: (decision: RoutingDecision) => void;
  recordClassifierUsage?: (record: UsageRecord) => void;
  getThinkingOverride: (
    profileName: string,
    tier: RouterTier,
  ) => ThinkingLevel | undefined;
  updateStatus: (ctx: TContext) => void;
  syncPiThinkingLevel: (level: ThinkingLevel | undefined) => void;
}

const routeVirtualModelRequest = async <TContext = ExtensionContext>(
  request: ModelRouteRequest<VirtualRouterState>,
  ctx: TContext | undefined,
  state: RouterProviderState<TContext>,
  actions: RouterProviderActions<TContext>,
): Promise<ModelRoute<VirtualRouterState>> => {
  try {
    // Clear any prior in-flight target up front for non-direct requests so pre-route
    // aborts or validation errors never leave stale provider/prompt state.
    if (request.reason !== 'direct') {
      state.inFlightModelRef = undefined;
      state.inFlightModel = undefined;
    }
    request.signal?.throwIfAborted();
    const ctxRegistry =
      ctx &&
      typeof ctx === 'object' &&
      'modelRegistry' in ctx &&
      ctx.modelRegistry
        ? (ctx.modelRegistry as RouterModelRegistry)
        : undefined;
    const registry = ctxRegistry ?? state.currentModelRegistry;
    if (!registry) {
      throw new Error('Router model registry is unavailable.');
    }

    const profileName = request.model.id;
    const profile = resolveProfileName(state.currentConfig, profileName)
      ? state.currentConfig.profiles[profileName]
      : undefined;
    if (!profile) {
      throw new Error(`Unknown router profile: ${profileName}`);
    }

    const resolveCandidate = (
      modelRef: string,
    ):
      | {
          ok: true;
          model: Model<Api>;
          provider: string;
          modelId: string;
        }
      | {
          ok: false;
          error: string;
        } => {
      let provider: string;
      let modelId: string;
      try {
        ({ provider, modelId } = parseCanonicalModelRef(modelRef));
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      if (provider === 'router') {
        return {
          ok: false,
          error: `Invalid routed target "${modelRef}": cannot route to virtual router provider.`,
        };
      }
      const targetModel = registry.find(provider, modelId);
      if (!targetModel) {
        return {
          ok: false,
          error: `Routed model not found: ${provider}/${modelId}`,
        };
      }
      if (targetModel.api === 'pi-virtual') {
        return {
          ok: false,
          error: `Invalid routed target "${modelRef}": cannot route to virtual model.`,
        };
      }
      if (
        registry.hasConfiguredAuth &&
        !registry.hasConfiguredAuth(targetModel)
      ) {
        return {
          ok: false,
          error: `No configured credentials for routed model: ${provider}/${modelId}`,
        };
      }
      return {
        ok: true,
        model: targetModel,
        provider,
        modelId,
      };
    };

    const findFirstAvailableModel = (candidates: string[]) => {
      let lastError: Error | undefined;
      for (let i = 0; i < candidates.length; i++) {
        const modelRef = candidates[i];
        const resolved = resolveCandidate(modelRef);
        if (!resolved.ok) {
          lastError = new Error(resolved.error);
          continue;
        }
        return { resolved: { ...resolved, modelRef, index: i }, lastError };
      }
      return { resolved: undefined, lastError };
    };

    const resolveFirstAvailableModel = (candidates: string[]) => {
      const { resolved, lastError } = findFirstAvailableModel(candidates);
      if (resolved) return resolved;
      throw (
        lastError ??
        new Error('Failed to resolve any model in the routing chain.')
      );
    };

    const clampModelThinking = (
      tier: RouterTier,
      rawThinking: ThinkingLevel,
      targetModel: Model<Api>,
    ): ThinkingLevel => {
      if (!targetModel.reasoning) return 'off';
      const clamped = clampThinkingLevel(
        rawThinking,
        resolveThinkingLevels(tier, profile, registry, targetModel),
        targetModel.thinkingLevelMap?.off !== null,
      );
      return clamped !== 'off' ? clamped : 'off';
    };

    const resolveDelegatedThinking = (
      tier: RouterTier,
      baseThinking: ThinkingLevel,
      targetModel: Model<Api>,
    ): {
      effectiveThinking: ThinkingLevel;
      delegatedThinking: ThinkingLevel;
    } => {
      const effectiveThinking =
        actions.getThinkingOverride(profileName, tier) ?? baseThinking;
      return {
        effectiveThinking,
        delegatedThinking: clampModelThinking(
          tier,
          effectiveThinking,
          targetModel,
        ),
      };
    };

    const now = Date.now();
    pruneExpiredCooldowns(state.modelCooldowns, now);

    const deprioritizeCooledDownModels = (candidates: string[]): string[] =>
      !state.modelCooldowns || state.modelCooldowns.size === 0
        ? candidates
        : preferCandidates(
            candidates,
            (ref) =>
              getActiveCooldownRemainingMs(state.modelCooldowns, ref, now) ===
              0,
          );

    const effectiveCtx = ctx ?? state.lastExtensionContext;
    const ctxSessionManager =
      effectiveCtx &&
      typeof effectiveCtx === 'object' &&
      'sessionManager' in effectiveCtx &&
      isObjectRecord(effectiveCtx.sessionManager)
        ? (effectiveCtx.sessionManager as {
            getBranch?: () => readonly CustomSessionEntry[];
            getSessionId?: () => string;
          })
        : undefined;
    const sessionId = ctxSessionManager?.getSessionId?.();

    const pinnedTier = state.pinnedTierByProfile[profileName];
    const previousDecision =
      isRoutingDecision(request.state?.lastDecision) &&
      request.state.lastDecision.profile === profileName
        ? request.state.lastDecision
        : state.lastDecision?.profile === profileName
          ? state.lastDecision
          : inferDecisionFromPrevious(
              profileName,
              profile,
              request.previous,
              state.thinkingByProfile[profileName],
            );

    // Direct requests (e.g. compaction summaries) route cleanly without mutating session state.
    // Prefer the currently active model (from previous decision) to preserve the session's
    // prompt cache, falling back to pinned tier or medium only if no active model exists.
    if (request.reason === 'direct') {
      const directTier = resolveAvailableTier(
        profile,
        pinnedTier ?? previousDecision?.tier ?? 'medium',
      );
      const tierConfig = profile[directTier]!;
      const directTierModels = getTierModels(profile, directTier);
      const candidates = deprioritizeCooledDownModels(
        getTierModels(
          profile,
          directTier,
          previousDecision?.tier === directTier &&
            directTierModels.includes(previousDecision.targetLabel)
            ? previousDecision.targetLabel
            : undefined,
        ),
      );
      const resolved = resolveFirstAvailableModel(candidates);
      const { delegatedThinking } = resolveDelegatedThinking(
        directTier,
        tierConfig.thinking ?? directTier,
        resolved.model,
      );
      return {
        model: resolved.model,
        thinkingLevel: delegatedThinking,
      };
    }

    // Account for any completed assistant, toolResult (e.g. codemode), or trailing
    // branch UsageEntry (e.g. subagent pi.appendUsage / cache_warm) not yet recorded.
    const branchEntries = ctxSessionManager?.getBranch?.();
    for (const msg of request.messages) {
      state.accumulatedCost += extractUncountedMessageCost(msg);
    }
    if (request.failed?.message) {
      state.accumulatedCost += extractUncountedMessageCost(
        request.failed.message,
      );
    }
    state.accumulatedCost += extractTrailingBranchUsageCost(branchEntries);

    state.selectedProfile = profileName;
    state.routerEnabled = true;

    const isBudgetExceededNow = () =>
      state.currentConfig.maxSessionBudget !== undefined &&
      state.accumulatedCost >= state.currentConfig.maxSessionBudget;

    const applyBudgetDowngrade = (
      current: RoutingDecision,
    ): RoutingDecision => {
      if (
        current.isBudgetForced ||
        current.tier !== 'high' ||
        !isBudgetExceededNow()
      ) {
        return current;
      }
      const downgradedTier = resolveAvailableTier(profile, 'medium');
      if (downgradedTier === 'high') {
        return { ...current, isBudgetForced: true };
      }
      const downgraded = buildRoutingDecision(
        profileName,
        profile,
        downgradedTier,
        phaseForTier(downgradedTier),
        `Budget exceeded. Downgraded from high to ${downgradedTier} tier. (Original: ${unwrapOriginalReasoning(current.reasoning)})`,
        state.thinkingByProfile[profileName],
        current.isClassifier,
      );
      downgraded.isBudgetForced = true;
      return downgraded;
    };

    const isBudgetExceeded = isBudgetExceededNow();

    const context: Context = { messages: request.messages as Message[] };
    const turnUserMessage = resolveTurnUserMessage(context, branchEntries);
    const turnPromptLower = getLastUserText(
      context,
      turnUserMessage,
    ).toLowerCase();
    const lastMessage = request.messages.findLast((m) => m.role !== 'system');
    const isContinuation =
      request.reason === 'continuation' ||
      (request.reason !== 'retry' && lastMessage?.role === 'toolResult');
    const isSteeringContinuation =
      !isContinuation &&
      request.reason !== 'retry' &&
      previousDecision !== undefined &&
      (state.activeRunTurns === undefined || state.activeRunTurns > 1) &&
      isMidRunSteering(request.messages) &&
      !matchesCustomRule(turnPromptLower, state.currentConfig.rules) &&
      !hasExplicitTierHint(turnPromptLower);
    const isStickyTurn = isContinuation || isSteeringContinuation;
    const hasChangedPinOnContinuation =
      isStickyTurn &&
      pinnedTier !== undefined &&
      pinnedTier !== previousDecision?.tier;
    const warmCache =
      !isStickyTurn && request.reason !== 'retry'
        ? detectWarmCache(
            request.messages,
            branchEntries,
            previousDecision?.targetLabel,
            registry,
            now,
          )
        : undefined;
    const lastWarmDelegatedThinking =
      warmCache && previousDecision
        ? clampModelThinking(
            previousDecision.tier,
            request.previous &&
              request.previous.model.provider === warmCache.model.provider &&
              request.previous.model.id === warmCache.model.id &&
              request.previous.thinkingLevel
              ? request.previous.thinkingLevel
              : previousDecision.thinking,
            warmCache.model,
          )
        : undefined;
    const newInputTokens = turnUserMessage
      ? estimateMessagesTokens([turnUserMessage])
      : 0;

    let decision: RoutingDecision;

    if (
      (isStickyTurn || request.reason === 'retry') &&
      previousDecision &&
      !hasChangedPinOnContinuation
    ) {
      if (isBudgetExceeded && previousDecision.tier === 'high') {
        decision = applyBudgetDowngrade(previousDecision);
      } else {
        decision = {
          ...previousDecision,
          timestamp: Date.now(),
          reasoning: isContinuation
            ? `Preserved ${previousDecision.targetLabel} for tool-result continuation ` +
              `to maintain prompt cache and thinking state. (Original: ${unwrapOriginalReasoning(previousDecision.reasoning)})`
            : isSteeringContinuation
              ? `Preserved ${previousDecision.targetLabel} for mid-run steering ` +
                `to maintain prompt cache and thinking state. (Original: ${unwrapOriginalReasoning(previousDecision.reasoning)})`
              : previousDecision.reasoning,
        };
      }
    } else {
      decision = decideRouting(
        context,
        profileName,
        profile,
        previousDecision,
        pinnedTier,
        state.thinkingByProfile[profileName],
        state.currentConfig.phaseBias,
        state.currentConfig.rules,
        isBudgetExceeded,
        turnUserMessage,
      );

      // Classifier Override — skip when pinned, rule-matched, or budget exceeded.
      if (
        !isStickyTurn &&
        state.currentConfig.classifierModel &&
        !pinnedTier &&
        !decision.isRuleMatched &&
        !isBudgetExceeded
      ) {
        const tierTransitionLosesWarmCache = (
          targetTier: RouterTier,
        ): boolean => {
          const tierCfg = profile[targetTier];
          if (
            !tierCfg ||
            !warmCache ||
            !previousDecision ||
            lastWarmDelegatedThinking === undefined
          ) {
            return false;
          }
          if (tierCfg.model !== warmCache.modelRef) return true;
          const nextDelegated = resolveDelegatedThinking(
            targetTier,
            tierCfg.thinking ?? targetTier,
            warmCache.model,
          ).delegatedThinking;
          return doesEffortChangeLoseWarmCache(
            warmCache.model,
            registry,
            lastWarmDelegatedThinking,
            nextDelegated,
          );
        };
        const downgradeRisksCacheLoss =
          warmCache !== undefined &&
          previousDecision !== undefined &&
          ROUTER_TIERS.some(
            (t) =>
              Boolean(profile[t]) &&
              TIER_RANK[t] < TIER_RANK[previousDecision.tier] &&
              tierTransitionLosesWarmCache(t),
          );
        const classifierResult = await runClassifier(
          state.currentConfig.classifierModel.model,
          registry,
          context,
          previousDecision?.phase,
          state.currentConfig.classifierModel.thinking,
          state.currentConfig.phaseBias,
          {
            signal: request.signal,
            sessionId,
            userMessage: turnUserMessage,
            warmCacheTokens: downgradeRisksCacheLoss
              ? warmCache?.prefixTokens
              : undefined,
            onUsage: (record) => {
              if (actions.recordClassifierUsage) {
                actions.recordClassifierUsage(record);
              } else {
                state.accumulatedCost += extractUncountedMessageCost({
                  type: 'usage',
                  usage: record.usage,
                });
              }
            },
          },
        );
        request.signal?.throwIfAborted();
        if (classifierResult) {
          const classifiedTier = resolveAvailableTier(
            profile,
            classifierResult.tier,
          );
          decision = buildRoutingDecision(
            profileName,
            profile,
            classifiedTier,
            phaseForTier(classifiedTier),
            `Classifier: ${classifierResult.reasoning}`,
            state.thinkingByProfile[profileName],
            true,
          );
        }
        // Re-check budget in case classifier spend pushed accumulatedCost over maxSessionBudget.
        decision = applyBudgetDowngrade(decision);
      }
    }

    const imageAttached = hasImageAttachment(context);
    const checkModelSupportsImage = (modelRef: string) =>
      findModelByRef(modelRef, registry)?.input?.includes('image') ?? false;
    const checkAvailableModelSupportsImage = (modelRef: string) => {
      const candidate = resolveCandidate(modelRef);
      return candidate.ok && Boolean(candidate.model.input?.includes('image'));
    };

    let cachedEstimatedMessagesTokens: number | undefined;
    const getEstimatedMessagesTokens = () =>
      (cachedEstimatedMessagesTokens ??= estimateMessagesTokens(
        request.messages,
      ));

    const isWarmDowngradeEligible = (d: RoutingDecision): boolean =>
      warmCache !== undefined &&
      previousDecision !== undefined &&
      !pinnedTier &&
      !d.isRuleMatched &&
      !d.isBudgetForced &&
      !isBudgetExceededNow() &&
      !hasExplicitLowHint(turnPromptLower) &&
      TIER_RANK[d.tier] < TIER_RANK[previousDecision.tier] &&
      getTierModels(profile, previousDecision.tier).includes(
        warmCache.modelRef,
      ) &&
      getActiveCooldownRemainingMs(
        state.modelCooldowns,
        warmCache.modelRef,
        now,
      ) === 0 &&
      (!imageAttached || Boolean(warmCache.model.input?.includes('image'))) &&
      (warmCache.model.contextWindow === 0 ||
        getEstimatedMessagesTokens() <= warmCache.model.contextWindow * 0.9);

    const preferredModelFor = (d: RoutingDecision): string => {
      if (!previousDecision) return d.targetLabel;
      const tierModels = getTierModels(profile, d.tier);
      if (previousDecision.tier === d.tier) {
        return isStickyTurn || tierModels.includes(previousDecision.targetLabel)
          ? previousDecision.targetLabel
          : d.targetLabel;
      }
      // Cross-tier fallback affinity: on an eligible warm-cache downgrade where
      // the previous physical model is also listed in the newly routed tier,
      // prefer it unless switching to an available primary is cheaper.
      if (
        warmCache &&
        isWarmDowngradeEligible(d) &&
        tierModels.includes(warmCache.modelRef)
      ) {
        const primary = resolveCandidate(d.targetLabel);
        if (
          !primary.ok ||
          getActiveCooldownRemainingMs(
            state.modelCooldowns,
            d.targetLabel,
            now,
          ) > 0 ||
          (imageAttached && !primary.model.input?.includes('image'))
        ) {
          return warmCache.modelRef;
        }
        if (
          primary.model.provider === warmCache.model.provider &&
          primary.model.id === warmCache.model.id
        ) {
          return warmCache.modelRef;
        }
        if (
          !hasModelPricing(warmCache.model) ||
          !hasModelPricing(primary.model)
        ) {
          return warmCache.modelRef;
        }
        const costEval = evaluateWarmCacheSwitchCost(
          warmCache,
          primary.model,
          newInputTokens,
        );
        if (costEval.stayCost <= costEval.switchCost) {
          return warmCache.modelRef;
        }
      }
      return d.targetLabel;
    };

    if (
      imageAttached &&
      !getTierModels(profile, decision.tier, preferredModelFor(decision)).some(
        checkAvailableModelSupportsImage,
      )
    ) {
      const currentTierIdx = ROUTER_TIERS.indexOf(decision.tier);
      const higherTiers = ROUTER_TIERS.slice(
        0,
        currentTierIdx,
      ).reverse() as RouterTier[];
      const lowerTiers = ROUTER_TIERS.slice(currentTierIdx + 1) as RouterTier[];
      const searchTiers = isBudgetExceededNow()
        ? [...lowerTiers, ...higherTiers]
        : [...higherTiers, ...lowerTiers];
      const foundTier = searchTiers.find((t) =>
        getTierModels(profile, t).some(checkAvailableModelSupportsImage),
      );
      if (foundTier) {
        const preserveBudgetForced =
          decision.isBudgetForced && foundTier !== 'high';
        decision = buildRoutingDecision(
          profileName,
          profile,
          foundTier,
          phaseForTier(foundTier),
          `Forced ${foundTier} tier because the originally routed ${decision.tier} tier does not support image attachments.`,
          state.thinkingByProfile[profileName],
          false,
        );
        if (preserveBudgetForced) {
          decision.isBudgetForced = true;
        }
      }
    }

    const buildCandidateModels = (d: RoutingDecision): string[] => {
      let candidates = getTierModels(profile, d.tier, preferredModelFor(d));
      if (imageAttached) {
        const visionCandidates = candidates.filter(
          checkAvailableModelSupportsImage,
        );
        if (visionCandidates.length > 0) {
          candidates = visionCandidates;
        }
      }
      return candidates;
    };

    // Cache-cost downgrade guard: avoid downgrading off a warm prompt cache when
    // rebuilding the full prefix on the cheaper model costs more than a warm read.
    if (warmCache && previousDecision && isWarmDowngradeEligible(decision)) {
      const proposedCandidates = deprioritizeCooledDownModels(
        buildCandidateModels(decision),
      );
      const { resolved: proposed } =
        findFirstAvailableModel(proposedCandidates);
      if (proposed) {
        const warmLastDelegated =
          lastWarmDelegatedThinking ??
          clampModelThinking(
            previousDecision.tier,
            previousDecision.thinking,
            warmCache.model,
          );
        if (
          proposed.model.provider === warmCache.model.provider &&
          proposed.model.id === warmCache.model.id
        ) {
          // Same physical model (shared-model profile or cross-tier fallback affinity):
          // keep the newly routed tier, but avoid crossing into 'off' on in-band effort
          // APIs (anthropic-messages / openai-responses) where 'off' drops effort markers
          // or configuration_update items and invalidates the warm prefix.
          if (
            actions.getThinkingOverride(profileName, decision.tier) ===
              undefined &&
            supportsCacheSafeEffortChange(warmCache.model, registry) &&
            cannotCrossOffInBand(warmCache.model) &&
            warmLastDelegated !== 'off' &&
            decision.thinking === 'off'
          ) {
            decision = {
              ...decision,
              thinking: clampModelThinking(
                decision.tier,
                'low',
                warmCache.model,
              ),
            };
          }
        } else {
          const basePreviousThinking =
            profile[previousDecision.tier]?.thinking ?? previousDecision.tier;
          const desiredDowngradeThinking =
            actions.getThinkingOverride(profileName, decision.tier) ??
            decision.thinking;
          const explicitKeptThinking = actions.getThinkingOverride(
            profileName,
            previousDecision.tier,
          );
          const nextThinking =
            explicitKeptThinking ??
            resolveWarmCacheThinking(
              warmCache.model,
              previousDecision.tier,
              basePreviousThinking,
              previousDecision.thinking,
              warmLastDelegated,
              desiredDowngradeThinking,
              profile,
              registry,
            );
          const stayDelegatedThinking = clampModelThinking(
            previousDecision.tier,
            nextThinking,
            warmCache.model,
          );
          const stayKeepsWarmCache = !doesEffortChangeLoseWarmCache(
            warmCache.model,
            registry,
            warmLastDelegated,
            stayDelegatedThinking,
          );
          const costEval = stayKeepsWarmCache
            ? evaluateWarmCacheSwitchCost(
                warmCache,
                proposed.model,
                newInputTokens,
              )
            : { shouldStay: false, stayCost: 0, switchCost: 0 };
          if (costEval.shouldStay) {
            const cachedLabel =
              warmCache.prefixTokens >= 1000
                ? `${Math.round(warmCache.prefixTokens / 1000)}k`
                : `${warmCache.prefixTokens}`;
            const dialedThinkingNote =
              explicitKeptThinking === undefined &&
              supportsCacheSafeEffortChange(warmCache.model, registry) &&
              nextThinking !== basePreviousThinking
                ? `; dialed thinking to ${nextThinking}`
                : '';
            decision = {
              ...previousDecision,
              thinking: nextThinking,
              isClassifier: undefined,
              isRuleMatched: undefined,
              isBudgetForced: undefined,
              timestamp: now,
              reasoning:
                `Kept warm ${warmCache.modelRef} (${cachedLabel} cached; ` +
                `est. stay $${costEval.stayCost.toFixed(4)} vs switch to ${proposed.modelRef} $${costEval.switchCost.toFixed(4)}${dialedThinkingNote}). ` +
                `(Original: ${unwrapOriginalReasoning(decision.reasoning)})`,
            };
          }
        }
      }
    }

    const isFirstTurnForProfile =
      !isStickyTurn &&
      request.reason !== 'retry' &&
      !previousDecision &&
      !pinnedTier;
    if (state.currentConfig.autoPinFirstTurnDecision && isFirstTurnForProfile) {
      state.pinnedTierByProfile[profileName] = decision.tier;
      decision = {
        ...decision,
        reasoning: `${decision.reasoning} (Auto-pinned to ${decision.tier} tier from first turn.)`,
      };
    }

    let modelsToTry = buildCandidateModels(decision);

    let selfHealingRetryKind: 'compaction' | 'strict-tools' | undefined;
    if (request.reason === 'retry' && request.failed?.model) {
      const failedRef = `${request.failed.model.provider}/${request.failed.model.id}`;
      const isContextRecovery =
        request.failed.message.stopReason === 'length' ||
        isContextOverflow(
          request.failed.message,
          request.failed.model.contextWindow,
        );
      const isStrictToolsRecovery = isStrictToolsFallbackMessage(
        request.failed.message,
      );
      const estimatedTokens = getEstimatedMessagesTokens();
      const stillExceedsFailedWindow =
        request.failed.model.contextWindow > 0 &&
        estimatedTokens > request.failed.model.contextWindow * 0.9;

      if (
        (isContextRecovery || isStrictToolsRecovery) &&
        !stillExceedsFailedWindow
      ) {
        // Pi already remediated the failure for failedRef (compacted history or disabled
        // preferred strict tools for the session); keep the active model instead of rotating.
        selfHealingRetryKind = isStrictToolsRecovery
          ? 'strict-tools'
          : 'compaction';
        modelsToTry = preferCandidates(modelsToTry, (ref) => ref === failedRef);
      } else {
        // Rotate candidates so models after the failed model are attempted first.
        const failedIdx = modelsToTry.indexOf(failedRef);
        if (failedIdx !== -1 && modelsToTry.length > 1) {
          modelsToTry = [
            ...modelsToTry.slice(failedIdx + 1),
            ...modelsToTry.slice(0, failedIdx + 1),
          ];
        }
        if (stillExceedsFailedWindow) {
          modelsToTry = preferCandidates(modelsToTry, (ref) => {
            const cw = findModelByRef(ref, registry)?.contextWindow ?? 0;
            return cw === 0 || estimatedTokens <= cw * 0.9;
          });
        }
      }
    }

    const preCooldownFirst = modelsToTry[0];
    const preCooldownRemainingMs =
      !isStickyTurn && preCooldownFirst
        ? getActiveCooldownRemainingMs(
            state.modelCooldowns,
            preCooldownFirst,
            now,
          )
        : 0;
    const nonRecoveryFailedRef =
      request.reason === 'retry' &&
      request.failed?.model &&
      !selfHealingRetryKind
        ? `${request.failed.model.provider}/${request.failed.model.id}`
        : undefined;
    if (!isStickyTurn) {
      modelsToTry = deprioritizeCooledDownModels(modelsToTry);
      if (nonRecoveryFailedRef && modelsToTry.length > 1) {
        // Never let cooldown ordering move a just-failed model back ahead of untried fallbacks.
        modelsToTry = preferCandidates(
          modelsToTry,
          (ref) => ref !== nonRecoveryFailedRef,
        );
      }
    }

    const resolved = resolveFirstAvailableModel(modelsToTry);
    const selectedModel = resolved.model;
    state.inFlightModelRef = resolved.modelRef;
    state.inFlightModel = {
      id: selectedModel.id,
      name: selectedModel.name || selectedModel.id,
      provider: selectedModel.provider,
    };

    const isFallbackTarget =
      resolved.modelRef !== profile[decision.tier]?.model;

    if (
      selfHealingRetryKind &&
      request.failed &&
      resolved.modelRef ===
        `${request.failed.model.provider}/${request.failed.model.id}`
    ) {
      const baseReasoning = unwrapOriginalReasoning(decision.reasoning);
      const retryDescription =
        selfHealingRetryKind === 'strict-tools'
          ? `Retrying ${resolved.modelRef} with non-strict tools after strict schema enforcement failure.`
          : `Retrying ${resolved.modelRef} after context compaction recovery.`;
      decision = {
        ...decision,
        targetProvider: resolved.provider,
        targetModelId: resolved.modelId,
        targetLabel: resolved.modelRef,
        isFallback: isFallbackTarget ? true : undefined,
        reasoning: `${retryDescription} (Original: ${baseReasoning})`,
      };
    } else if (resolved.modelRef !== decision.targetLabel) {
      const originalTarget = decision.targetLabel;
      decision = {
        ...decision,
        targetProvider: resolved.provider,
        targetModelId: resolved.modelId,
        targetLabel: resolved.modelRef,
        isFallback: isFallbackTarget ? true : undefined,
        reasoning: formatModelSwitchReasoning({
          resolvedRef: resolved.modelRef,
          tier: decision.tier,
          originalTarget,
          rawReasoning: decision.reasoning,
          reason: request.reason,
          failed: request.failed,
          preCooldownFirst,
          preCooldownRemainingMs,
          isPrimaryRecovery: !isFallbackTarget && Boolean(decision.isFallback),
          isVisionFallback:
            imageAttached && !checkModelSupportsImage(originalTarget),
          isOriginalUnavailable: !resolveCandidate(originalTarget).ok,
        }),
      };
    }

    const { effectiveThinking, delegatedThinking } = resolveDelegatedThinking(
      decision.tier,
      decision.thinking,
      selectedModel,
    );

    decision = {
      ...decision,
      thinking: effectiveThinking,
    };

    state.lastDecision = decision;
    actions.recordDebugDecision(decision);

    try {
      actions.syncPiThinkingLevel(effectiveThinking);
      if (effectiveCtx) {
        actions.updateStatus(effectiveCtx);
      }
    } catch {
      // Stale extension context — skip non-critical UI updates.
    }

    const nextState: VirtualRouterState = {
      phase: decision.phase,
      tier: decision.tier,
      lastDecision: decision,
    };

    return {
      model: selectedModel,
      thinkingLevel: delegatedThinking,
      state: isSameVirtualRouterState(request.state, nextState)
        ? request.state
        : nextState,
    };
  } finally {
    if (request.reason !== 'direct') {
      try {
        actions.persistState();
      } catch {
        // Ignore: extension context may be stale after session teardown.
      }
    }
  }
};

const getRegisteredProfileIds = (lastRegisteredModels: string): string[] =>
  lastRegisteredModels
    ? lastRegisteredModels
        .split(',')
        .map((entry) => decodeURIComponent(entry.split(':')[0]))
        .filter(Boolean)
    : [];

export const unregisterRouterProvider = (
  pi: {
    unregisterVirtualModel?: (provider: string, id: string) => void;
  },
  state: Pick<RouterProviderState, 'lastRegisteredModels'>,
): void => {
  for (const prevId of getRegisteredProfileIds(state.lastRegisteredModels)) {
    pi.unregisterVirtualModel?.('router', prevId);
  }
  state.lastRegisteredModels = '';
};

export const registerRouterProvider = <TContext = ExtensionContext>(
  pi: {
    registerVirtualModel: (
      model: RouterVirtualModelDefinition<VirtualRouterState, TContext>,
    ) => void;
    unregisterVirtualModel?: (provider: string, id: string) => void;
  },
  state: RouterProviderState<TContext>,
  actions: RouterProviderActions<TContext>,
) => {
  const profileList = profileNames(state.currentConfig);

  const modelDefinitions = profileList.map((name) => {
    const profile = state.currentConfig.profiles[name];

    // Report the MAX context window and max output tokens across all tiers
    // before the first response. Afterwards, Pi uses the physical model's limits
    // and auto-compacts before sending if the routed model's context is smaller.
    let maxContextWindow = 0;
    let maxMaxTokens = 0;
    for (const tier of ROUTER_TIERS) {
      if (!profile[tier]) continue;
      const cw = resolveContextWindow(
        tier,
        profile,
        state.currentModelRegistry,
      );
      const mot = resolveMaxTokens(tier, profile, state.currentModelRegistry);
      if (cw > maxContextWindow) maxContextWindow = cw;
      if (mot > maxMaxTokens) maxMaxTokens = mot;
    }
    if (maxContextWindow === 0) maxContextWindow = DEFAULT_CONTEXT_WINDOW;
    if (maxMaxTokens === 0) maxMaxTokens = DEFAULT_MAX_TOKENS;

    const thinkingLevels = resolveVirtualThinkingLevels(
      profile,
      state.currentModelRegistry,
    );
    const input = resolveVirtualInputModalities(
      profile,
      state.currentModelRegistry,
    );

    return {
      id: name,
      name: `Router ${name}`,
      thinkingLevels,
      input,
      contextWindow: maxContextWindow,
      maxTokens: maxMaxTokens,
    };
  });

  const modelsKey = modelDefinitions
    .map(
      (m) =>
        `${encodeURIComponent(m.id)}:${m.contextWindow}:${m.maxTokens}:${m.thinkingLevels.join('|')}:${m.input.join('|')}`,
    )
    .join(',');
  if (state.lastRegisteredModels === modelsKey) return;

  for (const prevId of getRegisteredProfileIds(state.lastRegisteredModels)) {
    if (!profileList.includes(prevId)) {
      pi.unregisterVirtualModel?.('router', prevId);
    }
  }

  for (const def of modelDefinitions) {
    pi.registerVirtualModel({
      provider: 'router',
      id: def.id,
      name: def.name,
      thinkingLevels: def.thinkingLevels,
      contextWindow: def.contextWindow,
      maxTokens: def.maxTokens,
      input: def.input,
      route: (request, ctx) =>
        routeVirtualModelRequest(request, ctx, state, actions),
    });
  }

  state.lastRegisteredModels = modelsKey;
};
