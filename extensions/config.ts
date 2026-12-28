import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { Api, Model } from '@earendil-works/pi-ai';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import type {
  RouterConfig,
  RouterProfile,
  RoutedTierConfig,
  ConfigLoadResult,
  ParsedConfigFile,
  RouterTier,
  RouterThinkingByProfile,
  RoutingRule,
  ModelDefinition,
  ClassifierConfig,
  RouterModelCapabilityLookup,
} from './types';
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS } from './constants';

export const ROUTER_TIERS = ['high', 'medium', 'low'] as const;

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];
export const ROUTER_PIN_VALUES = ['auto', 'high', 'medium', 'low'] as const;

export const DEFAULT_THINKING_LEVELS: readonly ThinkingLevel[] = [
  'high',
  'medium',
  'low',
] as const;

export const isObjectRecord = (
  value: unknown,
): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const isSafeObjectKey = (key: string): boolean =>
  key.trim().length > 0 && key !== 'prototype' && !(key in Object.prototype);

export const isThinkingLevel = (value: unknown): value is ThinkingLevel =>
  typeof value === 'string' && THINKING_LEVELS.includes(value as ThinkingLevel);

export const isRouterTier = (value: unknown): value is RouterTier =>
  value === 'high' || value === 'medium' || value === 'low';

export const parsePositiveNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : undefined;

const parseThinkingLevels = (value: unknown): ThinkingLevel[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const filtered = [...new Set(value.filter(isThinkingLevel))];
  return filtered.length > 0 ? filtered : undefined;
};

export const parseConfigFile = (path: string): ParsedConfigFile => {
  if (!existsSync(path)) {
    return { config: {}, warnings: [] };
  }

  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));
    if (!isObjectRecord(parsed)) {
      return {
        config: {},
        warnings: [`Ignored router config at ${path}: expected a JSON object.`],
      };
    }
    return { config: parsed as Partial<RouterConfig>, warnings: [] };
  } catch (error) {
    return {
      config: {},
      warnings: [
        `Failed to parse router config at ${path}: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
};

/**
 * Resolve a model reference: if it matches a key in the models map,
 * return the canonical ref and definition; otherwise treat it as a
 * canonical "provider/model" ref.
 */
export const resolveModelRef = (
  ref: string,
  models: Record<string, ModelDefinition> | undefined,
): { canonicalRef: string; definition?: ModelDefinition } => {
  if (models && Object.hasOwn(models, ref)) {
    const definition = models[ref];
    return { canonicalRef: definition.model, definition };
  }
  return { canonicalRef: ref };
};

const mergeTier = (
  existing?: unknown,
  next?: unknown,
): RoutedTierConfig | undefined => {
  if (next === undefined) {
    return isObjectRecord(existing)
      ? (existing as Partial<RoutedTierConfig> as RoutedTierConfig)
      : undefined;
  }
  if (!isObjectRecord(next)) return next as RoutedTierConfig;
  if (!isObjectRecord(existing)) {
    return next as Partial<RoutedTierConfig> as RoutedTierConfig;
  }
  return {
    ...existing,
    ...next,
  } as Partial<RoutedTierConfig> as RoutedTierConfig;
};

export const mergeConfig = (
  base: RouterConfig,
  override: Partial<RouterConfig>,
): RouterConfig => {
  const mergedProfiles: Record<string, RouterProfile> = {};
  if (isObjectRecord(base.profiles)) {
    for (const [name, profile] of Object.entries(base.profiles)) {
      if (isSafeObjectKey(name)) mergedProfiles[name] = profile;
    }
  }
  if (isObjectRecord(override.profiles)) {
    for (const [name, profile] of Object.entries(override.profiles)) {
      if (!isSafeObjectKey(name)) continue;
      if (!isObjectRecord(profile)) {
        mergedProfiles[name] = profile as RouterProfile;
        continue;
      }
      const rawExisting = Object.hasOwn(mergedProfiles, name)
        ? mergedProfiles[name]
        : undefined;
      const existing = isObjectRecord(rawExisting) ? rawExisting : undefined;
      const nextProfile = profile as Partial<RouterProfile>;
      mergedProfiles[name] = {
        high: mergeTier(existing?.high, nextProfile.high),
        medium: mergeTier(existing?.medium, nextProfile.medium),
        low: mergeTier(existing?.low, nextProfile.low),
      };
    }
  }

  const mergedModels: Record<string, ModelDefinition> = {};
  for (const source of [base.models, override.models]) {
    if (!isObjectRecord(source)) continue;
    for (const [alias, def] of Object.entries(source)) {
      if (isSafeObjectKey(alias)) mergedModels[alias] = def;
    }
  }

  return {
    debug: override.debug ?? base.debug,
    autoPinFirstTurnDecision:
      override.autoPinFirstTurnDecision ?? base.autoPinFirstTurnDecision,
    classifierModel: override.classifierModel ?? base.classifierModel,
    phaseBias: override.phaseBias ?? base.phaseBias,
    maxSessionBudget: override.maxSessionBudget ?? base.maxSessionBudget,
    rules: override.rules ?? base.rules,
    profiles: mergedProfiles,
    models: Object.keys(mergedModels).length > 0 ? mergedModels : undefined,
  };
};

export const parseCanonicalModelRef = (
  value: string,
): { provider: string; modelId: string } => {
  const slashIndex = value.indexOf('/');
  if (slashIndex === -1) {
    throw new Error(
      `Invalid model reference "${value}". Expected "provider/model".`,
    );
  }
  const provider = value.slice(0, slashIndex).trim();
  const modelId = value.slice(slashIndex + 1).trim();
  if (!provider || !modelId) {
    throw new Error(
      `Invalid model reference "${value}". Expected "provider/model".`,
    );
  }
  return { provider, modelId };
};

const formatCanonicalModelRef = (value: string): string => {
  const { provider, modelId } = parseCanonicalModelRef(value);
  return `${provider}/${modelId}`;
};

/**
 * Validate and normalize the models map from config.
 */
export const normalizeModelsMap = (
  raw: Record<string, unknown> | undefined,
  warnings: string[],
): Record<string, ModelDefinition> => {
  const result: Record<string, ModelDefinition> = {};
  if (!raw || !isObjectRecord(raw)) return result;

  for (const [alias, entry] of Object.entries(raw)) {
    if (!isSafeObjectKey(alias)) {
      warnings.push(`Ignored invalid model alias "${alias}".`);
      continue;
    }
    if (!isObjectRecord(entry)) {
      warnings.push(
        `Ignored invalid model definition "${alias}": expected an object.`,
      );
      continue;
    }

    const rawModel = typeof entry.model === 'string' ? entry.model.trim() : '';
    if (!rawModel) {
      warnings.push(
        `Model definition "${alias}" is missing the "model" field. Skipped.`,
      );
      continue;
    }

    let model: string;
    try {
      model = formatCanonicalModelRef(rawModel);
    } catch (error) {
      warnings.push(
        `Model definition "${alias}": ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }

    const contextWindow = parsePositiveNumber(entry.contextWindow);
    if (entry.contextWindow !== undefined && !contextWindow) {
      warnings.push(
        `Model definition "${alias}" has invalid contextWindow. Ignored.`,
      );
    }

    const maxTokens = parsePositiveNumber(entry.maxTokens);
    if (entry.maxTokens !== undefined && !maxTokens) {
      warnings.push(
        `Model definition "${alias}" has invalid maxTokens. Ignored.`,
      );
    }

    const reasoning =
      typeof entry.reasoning === 'boolean' ? entry.reasoning : undefined;

    const thinkingLevels = parseThinkingLevels(entry.thinkingLevels);

    result[alias] = {
      model,
      contextWindow,
      maxTokens,
      reasoning,
      thinkingLevels,
    };
  }

  return result;
};

export const normalizeTierConfig = (
  value: unknown,
  profileName: string,
  tier: RouterTier,
  warnings: string[],
  models?: Record<string, ModelDefinition>,
): RoutedTierConfig | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (!isObjectRecord(value)) {
    warnings.push(
      `Profile "${profileName}" ${tier} tier must be an object. Tier disabled.`,
    );
    return undefined;
  }

  const rawModel = typeof value.model === 'string' ? value.model.trim() : '';
  let aliasDefinition: ModelDefinition | undefined;

  if (!rawModel) {
    warnings.push(
      `Profile "${profileName}" ${tier} tier is missing a model. Tier disabled.`,
    );
    return undefined;
  }

  // Try to resolve as an alias first
  const resolved = resolveModelRef(rawModel, models);
  aliasDefinition = resolved.definition;
  let parsedModel: string;
  try {
    parsedModel = formatCanonicalModelRef(resolved.canonicalRef);
  } catch (error) {
    warnings.push(
      `Profile "${profileName}" ${tier} tier: ${error instanceof Error ? error.message : String(error)} Tier disabled.`,
    );
    return undefined;
  }

  const thinking = isThinkingLevel(value.thinking) ? value.thinking : 'medium';
  if (value.thinking !== undefined && !isThinkingLevel(value.thinking)) {
    warnings.push(
      `Profile "${profileName}" ${tier} tier has invalid thinking level. Defaulting to medium.`,
    );
  }

  let fallbacks: string[] | undefined = undefined;
  if (Array.isArray(value.fallbacks)) {
    fallbacks = [];
    for (const f of value.fallbacks) {
      if (typeof f === 'string') {
        // Resolve aliases in fallbacks too
        const resolvedFallback = resolveModelRef(f.trim(), models);
        try {
          fallbacks.push(
            formatCanonicalModelRef(resolvedFallback.canonicalRef),
          );
        } catch (error) {
          warnings.push(
            `Invalid fallback model "${f}" in profile "${profileName}" ${tier} tier: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } else {
        warnings.push(
          `Invalid fallback model "${String(f)}" in profile "${profileName}" ${tier} tier: expected a model string.`,
        );
      }
    }
  }

  // Resolve contextWindow: tier config > alias > hardcoded default
  const tierContextWindow = parsePositiveNumber(value.contextWindow);
  const resolvedContextWindow =
    tierContextWindow ??
    aliasDefinition?.contextWindow ??
    DEFAULT_CONTEXT_WINDOW;

  // Resolve maxTokens: tier config > alias > hardcoded default
  const tierMaxTokens = parsePositiveNumber(value.maxTokens);
  const resolvedMaxTokens =
    tierMaxTokens ?? aliasDefinition?.maxTokens ?? DEFAULT_MAX_TOKENS;

  // Resolve reasoning: tier config > alias > undefined (assumed true)
  const tierReasoning =
    typeof value.reasoning === 'boolean' ? value.reasoning : undefined;
  const effectiveReasoning = tierReasoning ?? aliasDefinition?.reasoning;

  // Resolve thinkingLevels: tier config > alias > default
  const tierThinkingLevels = parseThinkingLevels(value.thinkingLevels);

  const explicitThinkingLevels =
    tierThinkingLevels ?? aliasDefinition?.thinkingLevels;
  const baseThinkingLevels: ThinkingLevel[] =
    explicitThinkingLevels ??
    (effectiveReasoning === false ? [] : [...DEFAULT_THINKING_LEVELS]);

  // Auto-add the tier's thinking value if it's not 'off' and not already present,
  // but only if the model supports reasoning and the user didn't explicitly constrain thinkingLevels.
  const resolvedThinkingLevels: ThinkingLevel[] = [...baseThinkingLevels];
  if (
    effectiveReasoning !== false &&
    !explicitThinkingLevels &&
    thinking !== 'off' &&
    !resolvedThinkingLevels.includes(thinking)
  ) {
    resolvedThinkingLevels.push(thinking);
  }

  return {
    model: parsedModel,
    thinking,
    fallbacks,
    contextWindow: tierContextWindow,
    maxTokens: tierMaxTokens,
    reasoning: effectiveReasoning,
    thinkingLevels: tierThinkingLevels,
    resolvedContextWindow,
    resolvedMaxTokens,
    resolvedThinkingLevels,
  };
};

export const normalizeConfig = (
  raw: RouterConfig | Record<string, unknown>,
): ConfigLoadResult => {
  const warnings: string[] = [];

  // Normalize models map first so aliases are available during tier normalization
  const rawModels = isObjectRecord(raw.models) ? raw.models : undefined;
  const normalizedModels = normalizeModelsMap(rawModels, warnings);
  const hasModels = Object.keys(normalizedModels).length > 0;

  const normalizedProfiles: Record<string, RouterProfile> = {};
  const rawProfiles = isObjectRecord(raw.profiles) ? raw.profiles : {};

  for (const [name, profile] of Object.entries(rawProfiles)) {
    if (!isSafeObjectKey(name)) {
      warnings.push(`Ignored invalid profile name "${name}".`);
      continue;
    }
    const profileObj = isObjectRecord(profile) ? profile : undefined;
    const high = normalizeTierConfig(
      profileObj?.high,
      name,
      'high',
      warnings,
      hasModels ? normalizedModels : undefined,
    );
    const medium = normalizeTierConfig(
      profileObj?.medium,
      name,
      'medium',
      warnings,
      hasModels ? normalizedModels : undefined,
    );
    const low = normalizeTierConfig(
      profileObj?.low,
      name,
      'low',
      warnings,
      hasModels ? normalizedModels : undefined,
    );

    if (!high && !medium && !low) {
      warnings.push(`Profile "${name}" has no valid tiers. Skipped.`);
      continue;
    }

    normalizedProfiles[name] = { high, medium, low };
  }

  const phaseBias =
    typeof raw.phaseBias === 'number' && Number.isFinite(raw.phaseBias)
      ? Math.max(0, Math.min(1, raw.phaseBias))
      : 0.5;

  const maxSessionBudget = parsePositiveNumber(raw.maxSessionBudget);

  const rules: RoutingRule[] = [];
  if (Array.isArray(raw.rules)) {
    for (const rule of raw.rules) {
      if (!isObjectRecord(rule)) {
        warnings.push(`Ignored invalid routing rule: ${JSON.stringify(rule)}`);
        continue;
      }
      const rawMatches = rule.matches;
      const validStringMatch =
        typeof rawMatches === 'string' && rawMatches.trim().length > 0
          ? rawMatches
          : undefined;
      const validArrayMatches =
        Array.isArray(rawMatches) &&
        rawMatches.length > 0 &&
        rawMatches.every(
          (m): m is string => typeof m === 'string' && m.trim().length > 0,
        )
          ? rawMatches
          : undefined;
      const matches = validStringMatch ?? validArrayMatches;
      if (matches !== undefined && isRouterTier(rule.tier)) {
        rules.push({
          matches,
          tier: rule.tier,
          reason: typeof rule.reason === 'string' ? rule.reason : undefined,
        });
      } else {
        warnings.push(`Ignored invalid routing rule: ${JSON.stringify(rule)}`);
      }
    }
  }

  // Resolve classifierModel — accepts string ("auto", alias, or "provider/model") or { model, thinking } object
  const resolveClassifierRef = (
    modelRef: string,
    thinking?: ThinkingLevel,
  ): ClassifierConfig | undefined => {
    if (modelRef === 'auto') {
      return { model: 'auto', ...(thinking ? { thinking } : {}) };
    }
    const resolved = resolveModelRef(
      modelRef,
      hasModels ? normalizedModels : undefined,
    );
    try {
      return {
        model: formatCanonicalModelRef(resolved.canonicalRef),
        ...(thinking ? { thinking } : {}),
      };
    } catch (error) {
      warnings.push(
        `Invalid classifierModel: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  };

  let classifierModel: ClassifierConfig | undefined;
  const rawClassifier: unknown = raw.classifierModel;
  if (typeof rawClassifier === 'string' && rawClassifier.trim()) {
    classifierModel = resolveClassifierRef(rawClassifier.trim());
  } else if (isObjectRecord(rawClassifier)) {
    const modelRef =
      typeof rawClassifier.model === 'string' ? rawClassifier.model.trim() : '';
    if (modelRef) {
      const thinking = isThinkingLevel(rawClassifier.thinking)
        ? rawClassifier.thinking
        : undefined;
      if (rawClassifier.thinking !== undefined && !thinking) {
        warnings.push(
          `classifierModel has invalid thinking level "${String(rawClassifier.thinking)}". Ignored.`,
        );
      }
      classifierModel = resolveClassifierRef(modelRef, thinking);
    } else {
      warnings.push(
        'classifierModel object is missing the "model" field. Ignored.',
      );
    }
  } else if (rawClassifier !== undefined && rawClassifier !== null) {
    warnings.push(
      'Invalid classifierModel: expected a non-empty string or { model, thinking } object. Ignored.',
    );
  }

  return {
    config: {
      debug: typeof raw.debug === 'boolean' ? raw.debug : false,
      autoPinFirstTurnDecision:
        typeof raw.autoPinFirstTurnDecision === 'boolean'
          ? raw.autoPinFirstTurnDecision
          : false,
      classifierModel,
      phaseBias,
      maxSessionBudget,
      rules: rules.length > 0 ? rules : undefined,
      profiles: normalizedProfiles,
      models: hasModels ? normalizedModels : undefined,
    },
    warnings,
  };
};

export const loadRouterConfig = (cwd: string): ConfigLoadResult => {
  const globalPath = join(getAgentDir(), 'model-router.json');
  const projectPath = join(cwd, '.pi', 'model-router.json');
  const globalResult = parseConfigFile(globalPath);
  const projectResult = parseConfigFile(projectPath);
  const baseConfig: RouterConfig = { profiles: {} };
  const merged = mergeConfig(
    mergeConfig(baseConfig, globalResult.config),
    projectResult.config,
  );
  const normalized = normalizeConfig(merged);
  return {
    config: normalized.config,
    warnings: [
      ...globalResult.warnings,
      ...projectResult.warnings,
      ...normalized.warnings,
    ],
  };
};

export const profileNames = (config: RouterConfig): string[] => {
  return Object.keys(config.profiles).sort();
};

export const resolveProfileName = (
  config: RouterConfig,
  requested?: string,
): string | undefined =>
  requested && Object.hasOwn(config.profiles, requested)
    ? requested
    : undefined;

export const findModelByRef = <TModel>(
  modelRef: string | undefined,
  modelRegistry?: {
    find: (provider: string, modelId: string) => TModel | undefined;
  },
): TModel | undefined => {
  if (!modelRef || !modelRegistry) return undefined;
  try {
    const { provider, modelId } = parseCanonicalModelRef(modelRef);
    return modelRegistry.find(provider, modelId);
  } catch {
    return undefined;
  }
};

const findTierModel = (
  tierConfig: RoutedTierConfig | undefined,
  modelRegistry?: RouterModelCapabilityLookup,
) => findModelByRef(tierConfig?.model, modelRegistry);

/**
 * Resolve the effective context window for a specific tier at runtime,
 * incorporating the API model registry as the highest-priority source.
 *
 * Resolution chain: API > tier config > model alias > hardcoded default
 */
export const resolveContextWindow = (
  tier: RouterTier,
  profile: RouterProfile,
  modelRegistry: RouterModelCapabilityLookup | undefined,
): number => {
  const tierConfig = profile[tier];
  return (
    findTierModel(tierConfig, modelRegistry)?.contextWindow ||
    tierConfig?.resolvedContextWindow ||
    DEFAULT_CONTEXT_WINDOW
  );
};

/**
 * Resolve the effective max tokens for a specific tier at runtime,
 * incorporating the API model registry as the highest-priority source.
 *
 * Resolution chain: API > tier config > model alias > hardcoded default
 */
export const resolveMaxTokens = (
  tier: RouterTier,
  profile: RouterProfile,
  modelRegistry: RouterModelCapabilityLookup | undefined,
): number => {
  const tierConfig = profile[tier];
  return (
    findTierModel(tierConfig, modelRegistry)?.maxTokens ||
    tierConfig?.resolvedMaxTokens ||
    DEFAULT_MAX_TOKENS
  );
};

/**
 * Resolve the effective supported thinking levels for a specific tier at runtime,
 * incorporating the API model registry's thinkingLevelMap when available.
 *
 * Resolution chain: API (thinkingLevelMap / reasoning=false) > tier config > model alias > default
 */
export const resolveThinkingLevels = (
  tier: RouterTier,
  profile: RouterProfile,
  modelRegistry?: RouterModelCapabilityLookup,
  targetModel?: {
    provider?: string;
    id?: string;
    reasoning?: boolean;
    thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
  },
): ThinkingLevel[] | undefined => {
  const tierConfig = profile[tier];
  const registryModel = targetModel ?? findTierModel(tierConfig, modelRegistry);
  if (registryModel?.reasoning === false) return [];
  const isFallbackTarget = Boolean(
    targetModel?.provider &&
    targetModel.id &&
    tierConfig?.model &&
    `${targetModel.provider}/${targetModel.id}` !== tierConfig.model,
  );
  if (registryModel && (registryModel.thinkingLevelMap || isFallbackTarget)) {
    return getSupportedThinkingLevels({
      reasoning: true,
      ...registryModel,
    } as Model<Api>).filter((l) => l !== 'off');
  }
  return tierConfig?.resolvedThinkingLevels;
};

/**
 * Collect the union of all tier models' resolved thinking levels for a profile.
 * Returns a Set of ThinkingLevel values.
 */
export const collectProfileThinkingLevels = (
  profile: RouterProfile,
  modelRegistry?: RouterModelCapabilityLookup,
): Set<ThinkingLevel> =>
  new Set(
    ROUTER_TIERS.flatMap(
      (tier) => resolveThinkingLevels(tier, profile, modelRegistry) ?? [],
    ),
  );

/**
 * Returns tier names whose models don't include the given thinking level
 * in their resolved thinking levels (or explicitly disallow 'off' via thinkingLevelMap).
 */
export const getUnsupportedTiers = (
  profile: RouterProfile,
  level: ThinkingLevel,
  modelRegistry?: RouterModelCapabilityLookup,
  tiers: readonly RouterTier[] = ROUTER_TIERS,
): string[] =>
  tiers.filter((tier) => {
    const tierConfig = profile[tier];
    if (!tierConfig) return false;
    if (level === 'off') {
      const registryModel = findTierModel(tierConfig, modelRegistry);
      return (
        registryModel?.reasoning !== false &&
        registryModel?.thinkingLevelMap?.off === null
      );
    }
    return !resolveThinkingLevels(tier, profile, modelRegistry)?.includes(
      level,
    );
  });

export const applyThinkingOverride = (
  thinkingByProfile: RouterThinkingByProfile,
  profileName: string,
  tier: RouterTier | 'all',
  level: ThinkingLevel | undefined,
): void => {
  if (!isSafeObjectKey(profileName)) return;
  const targetTiers = tier === 'all' ? ROUTER_TIERS : [tier];
  const profileThinking = Object.hasOwn(thinkingByProfile, profileName)
    ? thinkingByProfile[profileName]
    : (thinkingByProfile[profileName] = {});
  for (const t of targetTiers) {
    if (level) profileThinking[t] = level;
    else delete profileThinking[t];
  }
  if (Object.keys(profileThinking).length === 0) {
    delete thinkingByProfile[profileName];
  }
};

/**
 * Clamps a requested thinking level to the nearest supported level
 * in the provided array of supported levels. Searches downwards first,
 * then upwards if the model only supports higher levels (e.g. Xiaomi MiMo
 * 'high'-only or Claude 5.5 / GPT-6 without 'minimal' or 'off').
 */
export const clampThinkingLevel = (
  requested: ThinkingLevel,
  supported: ThinkingLevel[] | undefined,
  allowOff = true,
): ThinkingLevel => {
  if (!supported) return requested;
  if (requested === 'off' && allowOff) return 'off';

  const reqIdx = THINKING_LEVELS.indexOf(requested);
  if (reqIdx < 0) return 'off';
  for (let i = reqIdx; i >= 1; i--) {
    if (supported.includes(THINKING_LEVELS[i])) return THINKING_LEVELS[i];
  }
  for (let i = reqIdx + 1; i < THINKING_LEVELS.length; i++) {
    if (supported.includes(THINKING_LEVELS[i])) return THINKING_LEVELS[i];
  }

  return 'off';
};
