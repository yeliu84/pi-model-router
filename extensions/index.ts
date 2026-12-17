import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import {
  type RouterConfig,
  type RouterExtensionAPI,
  type RouterExtensionContext,
  type RouterModelRegistry,
  type RoutingDecision,
  type RouterPinByProfile,
  type RouterThinkingByProfile,
  type RouterTier,
  type CustomSessionEntry,
  type ModelCooldownEntry,
  type SystemPromptModel,
  type UsageRecord,
} from './types';
import {
  loadRouterConfig,
  profileNames,
  resolveProfileName,
  applyThinkingOverride,
  isObjectRecord,
  isRouterTier,
} from './config';
import { MAX_DEBUG_HISTORY } from './constants';
import {
  isRouterPersistedState,
  isRoutingDecision,
  buildPersistedState,
  cloneThinkingByProfile,
  sanitizePinByProfile,
  serializePersistedStateSnapshot,
} from './state';
import { updateStatus, formatDecision, notifyUnsupportedThinking } from './ui';
import { registerCommands } from './commands';
import {
  registerRouterProvider,
  unregisterRouterProvider,
  markMessageCostCounted,
  extractUncountedMessageCost,
  extractTrailingBranchUsageCost,
  resetCountedMessageCosts,
  applyProviderResponseCooldown,
  rewriteRoutedModelSection,
} from './provider';

const formatModelId = (model: { provider: string; id: string }): string =>
  `${model.provider}/${model.id}`;

const routerExtension = <
  TCtx extends RouterExtensionContext = ExtensionContext,
>(
  pi: RouterExtensionAPI<TCtx>,
) => {
  const state = {
    currentConfig: { profiles: {} } as RouterConfig,
    currentModelRegistry: undefined as RouterModelRegistry | undefined,
    currentCwd: process.cwd(),
    lastDecision: undefined as RoutingDecision | undefined,
    debugEnabled: false,
    routerEnabled: false,
    selectedProfile: undefined as string | undefined,
    widgetEnabled: false,
    lastRegisteredModels: '',
    pinnedTierByProfile: {} as RouterPinByProfile,
    thinkingByProfile: {} as RouterThinkingByProfile,
    debugHistory: [] as RoutingDecision[],
    lastNonRouterModel: undefined as string | undefined,
    accumulatedCost: 0,
    lastExtensionContext: undefined as TCtx | undefined,
    lastConfigWarnings: [] as string[],
    modelCooldowns: new Map<string, ModelCooldownEntry>(),
    inFlightModelRef: undefined as string | undefined,
    inFlightModel: undefined as SystemPromptModel | undefined,
    activeRunTurns: 0,
  };
  let lastPersistedSnapshot: string | undefined;
  let isInitialized = false;
  let isInternalModelSwitch = false;
  let internalThinkingChangeDepth = 0;

  const clearInFlightModel = () => {
    state.inFlightModelRef = undefined;
    state.inFlightModel = undefined;
  };

  const scheduleThinkingEchoRelease = () => {
    setTimeout(() => {
      internalThinkingChangeDepth--;
    }, 0);
  };

  const setModelInternally = async (
    model: NonNullable<ExtensionContext['model']>,
    ctx: TCtx,
  ) => {
    if (ctx.model?.provider === model.provider && ctx.model?.id === model.id) {
      return true;
    }
    isInternalModelSwitch = true;
    internalThinkingChangeDepth++;
    try {
      return await pi.setModel(model);
    } catch {
      // Extension context may be stale after session teardown.
      return false;
    } finally {
      isInternalModelSwitch = false;
      scheduleThinkingEchoRelease();
    }
  };

  const syncPiThinkingLevel = (level: ThinkingLevel | undefined) => {
    if (!level) return;
    internalThinkingChangeDepth++;
    try {
      pi.setThinkingLevel(level);
    } catch {
      // Extension context may be stale after session teardown.
    } finally {
      scheduleThinkingEchoRelease();
    }
  };

  const recordDebugDecision = (decision: RoutingDecision) => {
    state.debugHistory = [...state.debugHistory, decision].slice(
      -MAX_DEBUG_HISTORY,
    );
    if (state.debugEnabled && state.lastExtensionContext) {
      try {
        state.lastExtensionContext.ui.notify(
          `[router] ${formatDecision(decision)}`,
          'info',
        );
      } catch {
        // Ignore notification errors on stale context.
      }
    }
  };

  const getThinkingOverride = (profileName: string, tier: RouterTier) => {
    return state.thinkingByProfile[profileName]?.[tier];
  };

  const recordUsageCost = (input: unknown) => {
    const cost = extractUncountedMessageCost(input);
    if (state.routerEnabled) {
      state.accumulatedCost += cost;
    }
  };

  const recordClassifierUsage = (record: UsageRecord) => {
    // Count once and mark record.usage in WeakSet before appending so trailing
    // branch scans never double-count the appended UsageEntry.
    recordUsageCost({ type: 'usage', usage: record.usage });
    try {
      pi.appendUsage?.(record);
    } catch {
      // Extension context may be stale after session teardown.
    }
  };

  const syncTrailingBranchUsage = (ctx: TCtx) => {
    const cost = extractTrailingBranchUsageCost(
      ctx.sessionManager?.getBranch?.(),
    );
    if (state.routerEnabled) {
      state.accumulatedCost += cost;
    }
  };

  const persistState = () => {
    const persisted = buildPersistedState(
      state.routerEnabled,
      state.selectedProfile,
      state.pinnedTierByProfile,
      state.thinkingByProfile,
      state.debugEnabled,
      state.widgetEnabled,
      state.debugHistory,
      state.lastDecision,
      state.lastNonRouterModel,
      state.accumulatedCost,
    );
    const snapshot = serializePersistedStateSnapshot(persisted);
    if (snapshot === lastPersistedSnapshot) {
      return;
    }
    try {
      pi.appendEntry('router-state', persisted);
    } catch {
      // Defensive fallback: the session_shutdown event may fire after this
      // code runs (due to event loop ordering), so isActive can still be
      // true even though the runtime is already stale.
      return;
    }
    lastPersistedSnapshot = snapshot;
  };

  const actions = {
    persistState,
    recordDebugDecision,
    recordClassifierUsage,
    getThinkingOverride,
    syncPiThinkingLevel,
    syncTrailingUsage: (ctx: TCtx, options?: { persist?: boolean }) => {
      syncTrailingBranchUsage(ctx);
      if (options?.persist !== false) {
        persistState();
      }
    },
    updateStatus: (ctx: TCtx) =>
      updateStatus(
        ctx,
        state.routerEnabled,
        state.selectedProfile,
        state.pinnedTierByProfile,
        state.thinkingByProfile,
        state.lastDecision,
        state.lastNonRouterModel,
        state.accumulatedCost,
        state.widgetEnabled,
        state.currentConfig,
        state.modelCooldowns,
      ),
    reloadConfig: (
      ctx?: TCtx,
      options?: { preserveDebug?: boolean; updateUI?: boolean },
    ) => {
      const loaded = loadRouterConfig(state.currentCwd);
      state.currentConfig = loaded.config;
      state.lastConfigWarnings = loaded.warnings;
      if (!options?.preserveDebug) {
        state.debugEnabled = state.currentConfig.debug ?? false;
      }
      state.selectedProfile = resolveProfileName(
        state.currentConfig,
        state.selectedProfile,
      );
      actions.registerRouterProvider();
      if (ctx) {
        if (options?.updateUI !== false) {
          actions.updateStatus(ctx);
        }
        if (state.lastConfigWarnings.length > 0) {
          ctx.ui.notify(
            `Router Configuration Warnings:\n${state.lastConfigWarnings.join('\n')}`,
            'warning',
          );
        }
      }
    },
    ensureValidActiveRouterProfile: (ctx: TCtx) => {
      if (ctx.model?.provider !== 'router') {
        return;
      }
      const validProfile = resolveProfileName(
        state.currentConfig,
        ctx.model.id,
      );
      if (validProfile) {
        state.selectedProfile = validProfile;
        state.routerEnabled = true;
        return;
      }

      // The active router model's profile no longer exists in config
      ctx.ui.notify(
        `Router profile "${ctx.model.id}" is no longer configured.`,
        'warning',
      );
      state.routerEnabled = false;
      state.selectedProfile = undefined;
    },
    switchToRouterProfile: async (
      profileName: string,
      ctx: TCtx,
      strict = true,
    ) => {
      if (!resolveProfileName(state.currentConfig, profileName)) {
        if (strict) {
          ctx.ui.notify(`Unknown router profile: ${profileName}`, 'error');
        }
        return false;
      }

      // Ensure the provider is registered with current capacities for this profile
      actions.registerRouterProvider();

      const routerModel = ctx.modelRegistry.find('router', profileName);
      if (!routerModel) {
        ctx.ui.notify(`Unknown router profile: ${profileName}`, 'error');
        return false;
      }
      const previousModel = ctx.model;
      const success = await setModelInternally(routerModel, ctx);
      if (!success) {
        ctx.ui.notify(`Failed to switch to router/${profileName}`, 'error');
        return false;
      }
      if (previousModel && previousModel.provider !== 'router') {
        state.lastNonRouterModel = formatModelId(previousModel);
      }
      // Drain trailing branch usage under the previous enabled state so non-router
      // entries never leak into router spend when enabling the router.
      syncTrailingBranchUsage(ctx);
      state.selectedProfile = profileName;
      state.routerEnabled = true;
      persistState();
      actions.updateStatus(ctx);
      return true;
    },
    registerRouterProvider: () => {
      registerRouterProvider(pi, state, actions);
    },
  };

  actions.reloadConfig();

  const restoreStateFromSession = (ctx: TCtx, freshSummaryEntry?: unknown) => {
    state.lastExtensionContext = ctx;
    state.currentModelRegistry = ctx.modelRegistry;
    state.currentCwd = ctx.cwd;
    actions.reloadConfig(ctx, { updateUI: false });

    const activeModelIsRouter = ctx.model?.provider === 'router';
    state.routerEnabled = false;
    state.selectedProfile = undefined;
    actions.ensureValidActiveRouterProfile(ctx);

    // Clear in-place to keep references intact
    for (const key of Object.keys(state.pinnedTierByProfile)) {
      delete state.pinnedTierByProfile[key];
    }
    for (const key of Object.keys(state.thinkingByProfile)) {
      delete state.thinkingByProfile[key];
    }
    state.widgetEnabled = false;
    state.debugHistory = [];
    state.accumulatedCost = 0;
    state.activeRunTurns = 0;
    clearInFlightModel();
    resetCountedMessageCosts();
    state.lastNonRouterModel =
      ctx.model && !activeModelIsRouter ? formatModelId(ctx.model) : undefined;
    state.lastDecision = undefined;

    const entries: readonly CustomSessionEntry[] =
      ctx.sessionManager.getBranch();
    const lastRouterStateIndex = entries.findLastIndex(
      (entry) =>
        entry.type === 'custom' &&
        entry.customType === 'router-state' &&
        isRouterPersistedState(entry.data),
    );
    const rawSavedState =
      lastRouterStateIndex >= 0
        ? entries[lastRouterStateIndex].data
        : undefined;
    const savedState = isRouterPersistedState(rawSavedState)
      ? rawSavedState
      : undefined;
    const savedEnabled = savedState?.enabled ?? false;
    lastPersistedSnapshot =
      savedState && lastRouterStateIndex === entries.length - 1
        ? serializePersistedStateSnapshot(savedState)
        : undefined;

    if (savedState) {
      const savedProfile = resolveProfileName(
        state.currentConfig,
        savedState.selectedProfile,
      );
      if (!activeModelIsRouter) {
        state.selectedProfile = savedProfile;
      }
      if (savedState.pinByProfile) {
        Object.assign(
          state.pinnedTierByProfile,
          sanitizePinByProfile(savedState.pinByProfile),
        );
      }
      if (savedState.thinkingByProfile) {
        Object.assign(
          state.thinkingByProfile,
          cloneThinkingByProfile(savedState.thinkingByProfile),
        );
      }
      if (isRouterTier(savedState.pinTier) && savedProfile) {
        state.pinnedTierByProfile[savedProfile] = savedState.pinTier;
      }
      if (typeof savedState.debugEnabled === 'boolean') {
        state.debugEnabled = savedState.debugEnabled;
      }
      if (typeof savedState.widgetEnabled === 'boolean') {
        state.widgetEnabled = savedState.widgetEnabled;
      }
      state.debugHistory = Array.isArray(savedState.debugHistory)
        ? savedState.debugHistory
            .filter(isRoutingDecision)
            .slice(-MAX_DEBUG_HISTORY)
        : [];
      if (
        (activeModelIsRouter || !ctx.model) &&
        typeof savedState.lastNonRouterModel === 'string'
      ) {
        state.lastNonRouterModel = savedState.lastNonRouterModel;
      }
      state.accumulatedCost =
        typeof savedState.accumulatedCost === 'number' &&
        Number.isFinite(savedState.accumulatedCost) &&
        savedState.accumulatedCost >= 0
          ? savedState.accumulatedCost
          : 0;
      state.lastDecision = isRoutingDecision(savedState.lastDecision)
        ? savedState.lastDecision
        : undefined;
    }

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (freshSummaryEntry !== undefined && entry === freshSummaryEntry) {
        const cost = extractUncountedMessageCost(entry);
        if (state.routerEnabled) {
          state.accumulatedCost += cost;
        }
      } else if (lastRouterStateIndex >= 0 && i > lastRouterStateIndex) {
        const cost = extractUncountedMessageCost(entry);
        if (savedEnabled) {
          state.accumulatedCost += cost;
        }
      } else {
        markMessageCostCounted(entry);
      }
    }

    if (state.routerEnabled && state.selectedProfile) {
      // Sync pi's thinking level display with the active profile's last decision / override
      const matchingDecision =
        state.lastDecision?.profile === state.selectedProfile
          ? state.lastDecision
          : undefined;
      syncPiThinkingLevel(
        matchingDecision
          ? (getThinkingOverride(
              state.selectedProfile,
              matchingDecision.tier,
            ) ?? matchingDecision.thinking)
          : undefined,
      );
    }

    persistState();
    actions.updateStatus(ctx);
  };

  registerCommands(pi, state, actions);

  pi.on('session_start', (_event, ctx) => {
    isInitialized = false;
    restoreStateFromSession(ctx);
    isInitialized = true;
    if (state.debugEnabled) {
      ctx.ui.notify(
        `Router initialized with profiles: ${profileNames(state.currentConfig).join(', ')}`,
        'info',
      );
    }
  });

  pi.on('session_shutdown', (event) => {
    if (isObjectRecord(event) && event.reason === 'reload') {
      unregisterRouterProvider(pi, state);
    }
  });

  pi.on('session_tree', (event, ctx) => {
    const summaryEntry = isObjectRecord(event) ? event.summaryEntry : undefined;
    restoreStateFromSession(ctx, summaryEntry);
  });

  // Eagerly initialize the model registry from any event that provides
  // ExtensionContext. In subagent contexts (e.g. pi-dynamic-workflows),
  // session_start may never fire, but turn_start/model_select fire before every LLM
  // call — including the first call to the router provider's streamSimple.
  // Only set when not already initialized: if extensions share instances across
  // parent/subagent sessions, always overwriting would replace the parent's valid
  // registry with the subagent's — which goes stale when the subagent ends.
  const ensureInitializedFromContext = (ctx: TCtx) => {
    if (!state.currentModelRegistry) {
      state.currentModelRegistry = ctx.modelRegistry;
      state.lastExtensionContext = ctx;
      state.currentCwd = ctx.cwd;
      actions.reloadConfig(ctx, { updateUI: false });
      if (ctx.model?.provider === 'router') {
        actions.ensureValidActiveRouterProfile(ctx);
      } else if (ctx.model) {
        state.lastNonRouterModel = formatModelId(ctx.model);
      }
      actions.updateStatus(ctx);
    }
  };

  const handleUsageEvent = (event: unknown, ctx: TCtx) => {
    ensureInitializedFromContext(ctx);
    recordUsageCost(event);
    syncTrailingBranchUsage(ctx);
    persistState();
    actions.updateStatus(ctx);
  };

  pi.on('session_compact', handleUsageEvent);

  pi.on('agent_start', () => {
    state.activeRunTurns = 0;
  });

  pi.on('agent_end', () => {
    state.activeRunTurns = 0;
    clearInFlightModel();
  });

  pi.on('turn_start', (_event, ctx) => {
    ensureInitializedFromContext(ctx);
    state.activeRunTurns++;
    state.inFlightModelRef =
      ctx.model && ctx.model.provider !== 'router'
        ? formatModelId(ctx.model)
        : undefined;
    state.inFlightModel = undefined;
    syncTrailingBranchUsage(ctx);
    actions.registerRouterProvider();
  });

  pi.on('context_with_system', (event, ctx) => {
    if (ctx.model?.provider !== 'router' || !state.inFlightModel) {
      return undefined;
    }
    const messages = rewriteRoutedModelSection(
      event.messages,
      state.inFlightModel,
    );
    return messages ? { messages } : undefined;
  });

  pi.on('model_select', (event, ctx) => {
    ensureInitializedFromContext(ctx);
    if (!isInitialized || isInternalModelSwitch) return;
    clearInFlightModel();
    syncTrailingBranchUsage(ctx);
    if (event.model.provider === 'router') {
      const profileName = resolveProfileName(
        state.currentConfig,
        event.model.id,
      );
      if (!profileName) {
        ctx.ui.notify(`Unknown router profile: ${event.model.id}`, 'error');
        state.routerEnabled = false;
        state.selectedProfile = undefined;
      } else {
        // Pi emits thinking_level_select right before model_select on model switches;
        // suppress any delayed echo on this tick so switching profiles doesn't overwrite overrides.
        internalThinkingChangeDepth++;
        scheduleThinkingEchoRelease();
        state.routerEnabled = true;
        state.selectedProfile = profileName;
        actions.registerRouterProvider();
      }
    } else {
      state.routerEnabled = false;
      state.lastNonRouterModel = formatModelId(event.model);
    }
    persistState();
    actions.updateStatus(ctx);
  });

  pi.on('turn_end', (event, ctx) => {
    clearInFlightModel();
    if (
      isObjectRecord(event) &&
      isObjectRecord(event.message) &&
      event.message.role === 'assistant' &&
      event.message.stopReason !== 'error' &&
      event.message.stopReason !== 'aborted' &&
      typeof event.message.provider === 'string' &&
      typeof event.message.model === 'string'
    ) {
      const succeededRef = `${event.message.provider}/${event.message.model}`;
      state.modelCooldowns.delete(succeededRef);
    }
    handleUsageEvent(event, ctx);
  });

  pi.on('after_provider_response', (event, ctx) => {
    ensureInitializedFromContext(ctx);
    const changed = applyProviderResponseCooldown(
      state.modelCooldowns,
      state.inFlightModelRef,
      event.status,
      event.headers,
    );
    if (changed && state.widgetEnabled) {
      actions.updateStatus(ctx);
    }
  });

  pi.on('thinking_level_select', (event, ctx) => {
    ensureInitializedFromContext(ctx);
    if (!isInitialized || !state.routerEnabled || !state.selectedProfile)
      return;
    if (internalThinkingChangeDepth > 0 || isInternalModelSwitch) return;
    if (
      ctx.model?.provider !== 'router' ||
      ctx.model?.id !== state.selectedProfile
    ) {
      return;
    }

    // User changed pi's thinking level (e.g. via shift+tab).
    // Apply as an all-tier thinking override for the active router profile.
    syncTrailingBranchUsage(ctx);
    applyThinkingOverride(
      state.thinkingByProfile,
      state.selectedProfile,
      'all',
      event.level,
    );
    persistState();
    actions.updateStatus(ctx);
    notifyUnsupportedThinking(
      ctx,
      state.currentConfig.profiles[state.selectedProfile],
      'all',
      event.level,
    );
  });
};

export default routerExtension;
