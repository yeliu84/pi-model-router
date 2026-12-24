import type {
  RouterPinByProfile,
  RouterThinkingByProfile,
  RouterThinkingByTier,
  RoutingDecision,
  RouterPersistedState,
  VirtualRouterState,
} from './types';
import {
  isObjectRecord,
  isRouterTier,
  isSafeObjectKey,
  isThinkingLevel,
} from './config';

export const isRoutingDecision = (value: unknown): value is RoutingDecision =>
  isObjectRecord(value) &&
  typeof value.profile === 'string' &&
  isSafeObjectKey(value.profile) &&
  isRouterTier(value.tier) &&
  (value.phase === 'planning' ||
    value.phase === 'implementation' ||
    value.phase === 'lightweight') &&
  typeof value.targetProvider === 'string' &&
  value.targetProvider.trim().length > 0 &&
  typeof value.targetModelId === 'string' &&
  value.targetModelId.trim().length > 0 &&
  typeof value.targetLabel === 'string' &&
  typeof value.reasoning === 'string' &&
  isThinkingLevel(value.thinking) &&
  typeof value.timestamp === 'number' &&
  Number.isFinite(value.timestamp);

const normalizeDecisionForSnapshot = (
  decision: RoutingDecision,
): RoutingDecision => ({
  profile: decision.profile,
  tier: decision.tier,
  phase: decision.phase,
  targetProvider: decision.targetProvider,
  targetModelId: decision.targetModelId,
  targetLabel: decision.targetLabel,
  reasoning: decision.reasoning,
  thinking: decision.thinking,
  timestamp: 0,
  isClassifier: Boolean(decision.isClassifier),
  isFallback: Boolean(decision.isFallback),
  isBudgetForced: Boolean(decision.isBudgetForced),
  isRuleMatched: Boolean(decision.isRuleMatched),
});

export const serializePersistedStateSnapshot = (
  persisted: RouterPersistedState,
): string =>
  JSON.stringify({
    ...persisted,
    timestamp: 0,
    lastDecision: isRoutingDecision(persisted.lastDecision)
      ? normalizeDecisionForSnapshot(persisted.lastDecision)
      : undefined,
    debugHistory: Array.isArray(persisted.debugHistory)
      ? persisted.debugHistory
          .filter(isRoutingDecision)
          .map(normalizeDecisionForSnapshot)
      : undefined,
  });

export const isSameVirtualRouterState = (
  prev: VirtualRouterState | undefined,
  next: VirtualRouterState,
): boolean =>
  isRoutingDecision(prev?.lastDecision) &&
  prev.phase === next.phase &&
  prev.tier === next.tier &&
  JSON.stringify(normalizeDecisionForSnapshot(prev.lastDecision)) ===
    JSON.stringify(normalizeDecisionForSnapshot(next.lastDecision));

export const isRouterPersistedState = (
  value: unknown,
): value is RouterPersistedState =>
  isObjectRecord(value) &&
  typeof value.enabled === 'boolean' &&
  typeof value.selectedProfile === 'string' &&
  typeof value.timestamp === 'number' &&
  Number.isFinite(value.timestamp);

export const sanitizePinByProfile = (value: unknown): RouterPinByProfile => {
  const sanitized: RouterPinByProfile = {};
  if (!isObjectRecord(value)) return sanitized;
  for (const [profile, tier] of Object.entries(value)) {
    if (isSafeObjectKey(profile) && isRouterTier(tier)) {
      sanitized[profile] = tier;
    }
  }
  return sanitized;
};

export const cloneThinkingByProfile = (
  thinkingByProfile: unknown,
): RouterThinkingByProfile => {
  const cloned: RouterThinkingByProfile = {};
  if (!isObjectRecord(thinkingByProfile)) return cloned;
  for (const [profile, tiers] of Object.entries(thinkingByProfile)) {
    if (!isSafeObjectKey(profile) || !isObjectRecord(tiers)) continue;
    const tierMap: RouterThinkingByTier = {};
    let hasTier = false;
    for (const [tier, level] of Object.entries(tiers)) {
      if (isRouterTier(tier) && isThinkingLevel(level)) {
        tierMap[tier] = level;
        hasTier = true;
      }
    }
    if (hasTier) cloned[profile] = tierMap;
  }
  return cloned;
};

export const buildPersistedState = (
  routerEnabled: boolean,
  selectedProfile: string | undefined,
  pinnedTierByProfile: RouterPinByProfile,
  thinkingByProfile: RouterThinkingByProfile,
  debugEnabled: boolean,
  widgetEnabled: boolean,
  debugHistory: RoutingDecision[],
  lastDecision: RoutingDecision | undefined,
  lastNonRouterModel: string | undefined,
  accumulatedCost: number,
): RouterPersistedState => {
  return {
    enabled: routerEnabled,
    selectedProfile: selectedProfile ?? '',
    pinTier: selectedProfile ? pinnedTierByProfile[selectedProfile] : undefined,
    pinByProfile: { ...pinnedTierByProfile },
    thinkingByProfile: cloneThinkingByProfile(thinkingByProfile),
    debugEnabled,
    widgetEnabled,
    debugHistory: [...debugHistory],
    lastPhase: lastDecision?.phase,
    lastDecision,
    lastNonRouterModel,
    accumulatedCost,
    timestamp: Date.now(),
  };
};
