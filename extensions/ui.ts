import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type {
  RoutingDecision,
  RouterConfig,
  RouterPinByProfile,
  RouterThinkingByProfile,
  RouterTier,
  RouterUIContext,
  RouterModelCapabilityLookup,
  ModelCooldownEntry,
} from './types';
import {
  getUnsupportedTiers,
  resolveProfileName,
  ROUTER_TIERS,
} from './config';
import { resolveAvailableTier } from './routing';

const getEffectiveThinking = (
  thinkingByProfile: RouterThinkingByProfile,
  profileName: string,
  decision: RoutingDecision,
) => thinkingByProfile[profileName]?.[decision.tier] ?? decision.thinking;

const getDecisionFlags = (decision: RoutingDecision): string[] => {
  const flags: string[] = [];
  if (decision.isFallback) flags.push('fallback');
  if (decision.isBudgetForced) flags.push('budget-limit');
  if (decision.isRuleMatched) flags.push('rule');
  return flags;
};

export const formatDecision = (decision: RoutingDecision): string => {
  return `${decision.profile}: ${decision.tier} -> ${decision.targetProvider}/${decision.targetModelId} [${decision.thinking}] (${decision.reasoning})`;
};

export const formatPinSummary = (
  pinnedTierByProfile: RouterPinByProfile,
): string => {
  const entries = Object.entries(pinnedTierByProfile)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([profile, tier]) => `${profile}:${tier}`);
  return entries.length > 0 ? entries.join(', ') : 'none';
};

export const formatThinkingSummary = (
  thinkingByProfile: RouterThinkingByProfile,
): string => {
  const entries = Object.entries(thinkingByProfile)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([profile, tierMap]) => {
      const tiers = Object.entries(tierMap)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([tier, level]) => `${tier}:${level}`);
      return `${profile}(${tiers.join(',')})`;
    });
  return entries.length > 0 ? entries.join(', ') : 'none';
};

export const formatModelRef = (ref: string | undefined): string => {
  return ref ?? 'none';
};

export const formatSessionCost = (
  accumulatedCost: number,
  maxSessionBudget?: number,
): string =>
  `$${accumulatedCost.toFixed(4)}` +
  (maxSessionBudget ? ` / $${maxSessionBudget.toFixed(2)}` : '');

export const formatCooldownSummary = (
  cooldowns: ReadonlyMap<string, ModelCooldownEntry> | undefined,
  now = Date.now(),
): string | undefined => {
  if (!cooldowns || cooldowns.size === 0) return undefined;
  const entries = [...cooldowns.entries()]
    .filter(([, entry]) => entry.until > now)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([modelRef, entry]) =>
        `${modelRef} (${Math.ceil((entry.until - now) / 1000)}s)`,
    );
  return entries.length > 0 ? entries.join(', ') : undefined;
};

const formatUnsupportedThinkingWarning = (
  scope: RouterTier | 'all',
  level: ThinkingLevel,
  unsupported: string[],
): string =>
  `Router thinking (${scope}) set to ${level}. ` +
  `${unsupported.join(', ')} tier${unsupported.length > 1 ? 's' : ''} may not support '${level}'.`;

export const notifyUnsupportedThinking = (
  ctx: {
    ui: {
      notify: (message: string, type?: 'info' | 'warning' | 'error') => void;
    };
    modelRegistry?: RouterModelCapabilityLookup;
  },
  profile: RouterConfig['profiles'][string] | undefined,
  scope: RouterTier | 'all',
  level: ThinkingLevel | undefined,
): void => {
  if (!profile || !level) return;
  const unsupported = getUnsupportedTiers(
    profile,
    level,
    ctx.modelRegistry,
    scope === 'all' ? ROUTER_TIERS : [scope],
  );
  if (unsupported.length > 0) {
    ctx.ui.notify(
      formatUnsupportedThinkingWarning(scope, level, unsupported),
      'warning',
    );
  }
};

export const updateStatus = (
  ctx: RouterUIContext,
  routerEnabled: boolean,
  selectedProfile: string | undefined,
  pinnedTierByProfile: RouterPinByProfile,
  thinkingByProfile: RouterThinkingByProfile,
  lastDecision: RoutingDecision | undefined,
  lastNonRouterModel: string | undefined,
  accumulatedCost: number,
  widgetEnabled: boolean,
  currentConfig: RouterConfig,
  modelCooldowns?: ReadonlyMap<string, ModelCooldownEntry>,
) => {
  const activeRouterProfile = routerEnabled ? selectedProfile : undefined;
  const statusProfile = selectedProfile ?? 'none';
  const activePin = selectedProfile
    ? pinnedTierByProfile[selectedProfile]
    : undefined;
  const pinLabel = activePin ? ` [pin:${activePin}]` : '';

  if (activeRouterProfile) {
    const matchesProfile =
      lastDecision && lastDecision.profile === activeRouterProfile;
    const activeProfile = resolveProfileName(currentConfig, activeRouterProfile)
      ? currentConfig.profiles[activeRouterProfile]
      : undefined;
    const expectedPinTier =
      activePin && activeProfile
        ? resolveAvailableTier(activeProfile, activePin)
        : activePin;
    const matchesPin = expectedPinTier
      ? lastDecision?.tier === expectedPinTier ||
        Boolean(lastDecision?.isBudgetForced && expectedPinTier === 'high')
      : true;

    let statusText: string;
    if (lastDecision && matchesProfile && matchesPin) {
      const effectiveThinking = getEffectiveThinking(
        thinkingByProfile,
        activeRouterProfile,
        lastDecision,
      );
      statusText = `router:${activeRouterProfile}${pinLabel} -> ${lastDecision.tier} -> ${lastDecision.targetProvider}/${lastDecision.targetModelId} (${effectiveThinking})`;
    } else {
      statusText = `router:${activeRouterProfile}${pinLabel} -> waiting`;
    }
    ctx.ui.setStatus('router', `🚥 ${statusText}`);
  } else {
    ctx.ui.setStatus('router', undefined);
  }

  if (!widgetEnabled) {
    ctx.ui.setWidget('router', undefined);
    return;
  }

  const widgetLines = [
    `Router: ${routerEnabled ? 'enabled' : 'disabled'}`,
    `Profile: ${statusProfile}${activeRouterProfile ? ' (active)' : ''}`,
    `Pin: ${activePin ?? 'auto'}`,
    `Cost: ${formatSessionCost(accumulatedCost, currentConfig.maxSessionBudget)}`,
  ];
  if (lastDecision && lastDecision.profile === statusProfile) {
    const effectiveThinking = getEffectiveThinking(
      thinkingByProfile,
      statusProfile,
      lastDecision,
    );
    const flags = getDecisionFlags(lastDecision);
    const flagsStr = flags.length > 0 ? ` [${flags.join(',')}]` : '';

    widgetLines.push(
      `Route: ${lastDecision.tier}${flagsStr} -> ${lastDecision.targetProvider}/${lastDecision.targetModelId} (${effectiveThinking})`,
      `Phase: ${lastDecision.phase}`,
    );
  } else if (!routerEnabled && lastNonRouterModel) {
    widgetLines.push(`Fallback: ${lastNonRouterModel}`);
  }
  if (Object.keys(pinnedTierByProfile).length > 1) {
    widgetLines.push(`Pins: ${formatPinSummary(pinnedTierByProfile)}`);
  }
  const cooldownSummary = formatCooldownSummary(modelCooldowns);
  if (cooldownSummary) {
    widgetLines.push(`Cooldowns: ${cooldownSummary}`);
  }
  ctx.ui.setWidget(
    'router',
    widgetLines.map((line) => ctx.ui.theme.fg('dim', line)),
  );
};
