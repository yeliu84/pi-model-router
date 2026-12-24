import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from '@earendil-works/pi-coding-agent';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { AutocompleteItem } from '@earendil-works/pi-tui';
import type {
  RouterConfig,
  RouterPinByProfile,
  RouterThinkingByProfile,
  RoutingDecision,
  RouterTier,
  RouterCommandContext,
  ModelCooldownEntry,
} from './types';
import {
  profileNames,
  resolveProfileName,
  THINKING_LEVELS,
  ROUTER_PIN_VALUES,
  ROUTER_TIERS,
  isRouterTier,
  isThinkingLevel,
  findModelByRef,
  applyThinkingOverride,
} from './config';
import {
  formatPinSummary,
  formatThinkingSummary,
  formatModelRef,
  formatSessionCost,
  formatCooldownSummary,
  formatDecision,
  notifyUnsupportedThinking,
} from './ui';

export const registerCommands = <
  TCtx extends RouterCommandContext = ExtensionCommandContext,
>(
  pi: {
    registerCommand: (
      name: string,
      options: {
        description?: string;
        getArgumentCompletions?: (
          argumentPrefix: string,
        ) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;
        handler: (args: string, ctx: TCtx) => Promise<void>;
      },
    ) => void;
    setModel: ExtensionAPI['setModel'];
  },
  state: {
    readonly currentConfig: RouterConfig;
    routerEnabled: boolean;
    selectedProfile: string | undefined;
    readonly pinnedTierByProfile: RouterPinByProfile;
    readonly thinkingByProfile: RouterThinkingByProfile;
    readonly lastDecision: RoutingDecision | undefined;
    lastNonRouterModel: string | undefined;
    readonly accumulatedCost: number;
    debugEnabled: boolean;
    widgetEnabled: boolean;
    readonly debugHistory: RoutingDecision[];
    readonly lastConfigWarnings: string[];
    readonly modelCooldowns?: ReadonlyMap<string, ModelCooldownEntry>;
  },
  actions: {
    persistState: () => void;
    updateStatus: (ctx: TCtx) => void;
    reloadConfig: (
      ctx?: TCtx,
      options?: { preserveDebug?: boolean; updateUI?: boolean },
    ) => void;
    ensureValidActiveRouterProfile: (ctx: TCtx) => Promise<void> | void;
    switchToRouterProfile: (
      profileName: string,
      ctx: TCtx,
      strict?: boolean,
    ) => Promise<boolean>;
    syncPiThinkingLevel: (level: ThinkingLevel | undefined) => void;
    registerRouterProvider?: () => void;
    syncTrailingUsage?: (ctx: TCtx, options?: { persist?: boolean }) => void;
  },
) => {
  const SUBCOMMAND_DETAILS = [
    { name: 'status', desc: 'Show current router status' },
    { name: 'profile', desc: 'Switch to a different router profile' },
    { name: 'pin', desc: 'Pin routing for a profile to a specific tier' },
    { name: 'thinking', desc: 'Override thinking level for a tier or profile' },
    { name: 'disable', desc: 'Disable the router and restore last model' },
    {
      name: 'fix',
      desc: 'Correct the last routing decision and pin that tier',
    },
    { name: 'widget', desc: 'Toggle the router status widget' },
    { name: 'debug', desc: 'Toggle or clear router debug history' },
    { name: 'reload', desc: 'Reload the model router configuration' },
    { name: 'help', desc: 'Show usage help for subcommands' },
  ];

  const getSubcommandCompletions = (
    prefix: string,
  ): AutocompleteItem[] | null => {
    const normalized = prefix.toLowerCase();
    const items = SUBCOMMAND_DETAILS.filter((s) =>
      s.name.startsWith(normalized),
    ).map((s) => ({
      value: s.name,
      label: s.name,
      description: s.desc,
    }));
    return items.length > 0 ? items : null;
  };

  const completeStaticValues = (
    subcommand: string,
    values: readonly string[],
    prefix: string,
    describe: (value: string) => string,
  ): AutocompleteItem[] | null => {
    const items = values
      .filter((value) => value.startsWith(prefix))
      .map((value) => ({
        value: `${subcommand} ${value}`,
        label: value,
        description: describe(value),
      }));
    return items.length > 0 ? items : null;
  };

  const getThinkingCompletions = (
    args: string[],
  ): AutocompleteItem[] | null => {
    // thinking [tier] <level|auto>
    const levelValues = ['auto', ...THINKING_LEVELS];

    if (args.length <= 1) {
      const token = (args[0] ?? '').toLowerCase();
      return completeStaticValues('thinking', levelValues, token, (v) =>
        v === 'auto'
          ? 'Restore default thinking level'
          : isRouterTier(v)
            ? `Set thinking to ${v}, or override ${v} tier`
            : `Set thinking level to ${v}`,
      );
    }

    const firstArg = (args[0] ?? '').toLowerCase();
    if (args.length === 2 && (isRouterTier(firstArg) || firstArg === 'all')) {
      const tier = firstArg;
      const levelPrefix = (args[1] ?? '').toLowerCase();
      return completeStaticValues(
        `thinking ${tier}`,
        levelValues,
        levelPrefix,
        (v) =>
          v === 'auto'
            ? `Restore default thinking level for ${tier} tier`
            : `Set thinking level to ${v} for ${tier} tier`,
      );
    }

    return null;
  };

  const handleStatus = async (args: string[], ctx: TCtx) => {
    if (args.length > 0) {
      ctx.ui.notify('Usage: /router status (no arguments)', 'error');
      return;
    }
    actions.registerRouterProvider?.();
    actions.syncTrailingUsage?.(ctx);
    const names = profileNames(state.currentConfig).join(', ');
    const cooldownSummary = formatCooldownSummary(state.modelCooldowns);
    const lines = [
      'Model Router Status:',
      `Router enabled: ${state.routerEnabled ? 'yes' : 'off'}`,
      `Selected profile: ${state.selectedProfile ?? 'none'}`,
      `Selected profile pin: ${state.selectedProfile ? (state.pinnedTierByProfile[state.selectedProfile] ?? 'auto') : 'none'}`,
      `Auto-pin first turn: ${state.currentConfig.autoPinFirstTurnDecision ? 'on' : 'off'}`,
      `Pins by profile: ${formatPinSummary(state.pinnedTierByProfile)}`,
      `Thinking overrides: ${formatThinkingSummary(state.thinkingByProfile)}`,
      `Widget: ${state.widgetEnabled ? 'on' : 'off'}`,
      `Phase bias: ${state.currentConfig.phaseBias}`,
      `Session cost: ${formatSessionCost(state.accumulatedCost, state.currentConfig.maxSessionBudget)}`,
      ...(cooldownSummary ? [`Model cooldowns: ${cooldownSummary}`] : []),
      `Available profiles: ${names}`,
      `Last non-router model: ${formatModelRef(state.lastNonRouterModel)}`,
      `Debug: ${state.debugEnabled ? 'on' : 'off'}`,
      `Debug history: ${state.debugHistory.length} decisions`,
    ];
    if (state.lastDecision) {
      lines.push(
        `Last routed tier: ${state.lastDecision.tier}`,
        `Last phase: ${state.lastDecision.phase}`,
        `Last model: ${state.lastDecision.targetProvider}/${state.lastDecision.targetModelId} (${state.lastDecision.thinking})`,
        `Reason: ${state.lastDecision.reasoning}`,
      );
    }
    if (state.lastConfigWarnings && state.lastConfigWarnings.length > 0) {
      lines.push(
        '',
        '⚠️ Configuration Warnings:',
        ...state.lastConfigWarnings.map((w) => `  - ${w}`),
      );
    }
    ctx.ui.notify(lines.join('\n'), 'info');
    actions.updateStatus(ctx);
  };

  const promptInteractiveChoice = async <T extends string>(
    ctx: TCtx,
    title: string,
    values: readonly T[],
    currentValue: string | undefined,
    currentSuffix: string,
  ): Promise<{ handled: false } | { handled: true; value?: T }> => {
    if (!ctx.hasUI || !ctx.ui.select || values.length === 0) {
      return { handled: false };
    }
    const labels = values.map((v) =>
      v === currentValue ? `${v} (${currentSuffix})` : v,
    );
    const choice = await ctx.ui.select(title, labels, {
      blockedKind: 'question',
    });
    if (!choice) return { handled: true };
    const idx = labels.indexOf(choice);
    return { handled: true, value: idx >= 0 ? values[idx] : (choice as T) };
  };

  const handleProfile = async (args: string[], ctx: TCtx) => {
    if (args.length > 1) {
      ctx.ui.notify('Usage: /router profile [name]', 'error');
      return;
    }
    let profileName = args[0];
    if (!profileName) {
      const names = profileNames(state.currentConfig);
      const interactive = await promptInteractiveChoice(
        ctx,
        'Select router profile',
        names,
        state.routerEnabled ? state.selectedProfile : undefined,
        'active',
      );
      if (interactive.handled) {
        if (!interactive.value) return;
        profileName = interactive.value;
      } else {
        ctx.ui.notify(
          `Current profile: ${state.selectedProfile ?? 'none'}. Available: ${names.join(', ')}`,
          'info',
        );
        return;
      }
    }
    const success = await actions.switchToRouterProfile(profileName, ctx);
    if (success) {
      ctx.ui.notify(
        `Switched to router profile: ${state.selectedProfile}`,
        'info',
      );
    }
  };

  const handlePin = async (args: string[], ctx: TCtx) => {
    const currentProfile = state.selectedProfile;
    if (!currentProfile) {
      ctx.ui.notify(
        'No router profile is active. Select a router model first.',
        'error',
      );
      return;
    }
    if (args.length > 1) {
      ctx.ui.notify('Usage: /router pin <high|medium|low|auto>', 'error');
      return;
    }

    let pinValue = args[0]?.toLowerCase();
    if (!pinValue) {
      const currentPin = state.pinnedTierByProfile[currentProfile] ?? 'auto';
      const interactive = await promptInteractiveChoice(
        ctx,
        `Pin router/${currentProfile} tier`,
        ROUTER_PIN_VALUES,
        currentPin,
        'current',
      );
      if (interactive.handled) {
        if (!interactive.value) return;
        pinValue = interactive.value;
      } else {
        ctx.ui.notify(
          [
            `Profile: ${currentProfile}`,
            `Pinned tier: ${currentPin}`,
            `Usage: /router pin <high|medium|low|auto>`,
          ].join('\n'),
          'info',
        );
        actions.updateStatus(ctx);
        return;
      }
    }

    if (
      !ROUTER_PIN_VALUES.includes(
        pinValue as (typeof ROUTER_PIN_VALUES)[number],
      )
    ) {
      ctx.ui.notify(
        `Invalid router pin: ${pinValue}. Use one of: ${ROUTER_PIN_VALUES.join(', ')}`,
        'error',
      );
      return;
    }

    const nextTier = pinValue === 'auto' ? undefined : (pinValue as RouterTier);
    if (nextTier) {
      state.pinnedTierByProfile[currentProfile] = nextTier;
    } else {
      delete state.pinnedTierByProfile[currentProfile];
    }
    actions.persistState();
    actions.updateStatus(ctx);
    ctx.ui.notify(
      nextTier
        ? `Router pinned to ${nextTier}`
        : `Router pin cleared; heuristic routing restored`,
      'info',
    );
  };

  const handleThinking = async (args: string[], ctx: TCtx) => {
    const currentProfile = state.selectedProfile;
    if (!currentProfile) {
      ctx.ui.notify(
        'No router profile is active. Select a router model first.',
        'error',
      );
      return;
    }
    if (args.length === 0) {
      ctx.ui.notify(
        [
          `Profile: ${currentProfile}`,
          `Thinking overrides: ${JSON.stringify(state.thinkingByProfile[currentProfile] ?? {})}`,
          'Usage: /router thinking <level|auto>           (applies to all tiers)',
          '   or: /router thinking <tier> <level|auto>    (applies to one tier)',
          'Note: not all tier models may support every thinking level.',
        ].join('\n'),
        'info',
      );
      return;
    }

    if (args.length > 2) {
      ctx.ui.notify('Too many arguments for /router thinking.', 'error');
      return;
    }

    const tierArg = args.length === 1 ? 'all' : args[0].toLowerCase();
    if (tierArg !== 'all' && !isRouterTier(tierArg)) {
      ctx.ui.notify(
        `Invalid tier: ${args[0]}. Use high, medium, or low.`,
        'error',
      );
      return;
    }
    const tier: RouterTier | 'all' = tierArg;
    const rawLevelArg = args.length === 1 ? args[0] : args[1];
    const levelValue = rawLevelArg.toLowerCase();
    if (levelValue !== 'auto' && !isThinkingLevel(levelValue)) {
      ctx.ui.notify(
        `Invalid thinking level: ${rawLevelArg}. Use auto or: ${THINKING_LEVELS.join(', ')}`,
        'error',
      );
      return;
    }

    const nextLevel = levelValue === 'auto' ? undefined : levelValue;
    applyThinkingOverride(
      state.thinkingByProfile,
      currentProfile,
      tier,
      nextLevel,
    );

    actions.registerRouterProvider?.();
    actions.persistState();
    actions.updateStatus(ctx);
    const activeDecision =
      state.lastDecision?.profile === currentProfile
        ? state.lastDecision
        : undefined;
    if (
      state.routerEnabled &&
      ctx.model?.provider === 'router' &&
      ctx.model.id === currentProfile &&
      (tier === 'all' || !activeDecision || activeDecision.tier === tier)
    ) {
      const restoredLevel = activeDecision
        ? (state.currentConfig.profiles[currentProfile]?.[activeDecision.tier]
            ?.thinking ?? activeDecision.tier)
        : undefined;
      actions.syncPiThinkingLevel(nextLevel ?? restoredLevel);
    }
    notifyUnsupportedThinking(
      ctx,
      state.currentConfig.profiles[currentProfile],
      tier,
      nextLevel,
    );
  };

  const handleDisable = async (args: string[], ctx: TCtx) => {
    if (args.length > 0) {
      ctx.ui.notify('Usage: /router disable (no arguments)', 'error');
      return;
    }
    if (!state.lastNonRouterModel) {
      ctx.ui.notify(
        'No previous non-router model recorded. Use /model to pick a concrete model.',
        'warning',
      );
      return;
    }
    const targetModel = findModelByRef(
      state.lastNonRouterModel,
      ctx.modelRegistry,
    );
    if (!targetModel) {
      ctx.ui.notify(
        `Recorded non-router model is unavailable: ${state.lastNonRouterModel}`,
        'error',
      );
      return;
    }
    const success = await pi.setModel(targetModel);
    if (!success) {
      ctx.ui.notify(`Failed to switch to ${state.lastNonRouterModel}`, 'error');
      return;
    }
    actions.syncTrailingUsage?.(ctx, { persist: false });
    state.routerEnabled = false;
    actions.persistState();
    actions.updateStatus(ctx);
    ctx.ui.notify(
      `Router disabled. Restored ${state.lastNonRouterModel}`,
      'info',
    );
  };

  const WIDGET_MODES = ['on', 'off', 'toggle'] as const;
  const DEBUG_MODES = ['on', 'off', 'toggle', 'clear', 'show'] as const;

  const handleFix = async (args: string[], ctx: TCtx) => {
    if (args.length > 1) {
      ctx.ui.notify('Usage: /router fix <high|medium|low>', 'error');
      return;
    }
    let tier = args[0]?.toLowerCase();
    if (!tier) {
      if (ctx.hasUI && ctx.ui.select) {
        if (!state.lastDecision) {
          ctx.ui.notify('No recent routing decision to fix.', 'warning');
          return;
        }
        if (
          !resolveProfileName(state.currentConfig, state.lastDecision.profile)
        ) {
          ctx.ui.notify(
            `Last routed profile "${state.lastDecision.profile}" is no longer configured.`,
            'error',
          );
          return;
        }
        const interactive = await promptInteractiveChoice(
          ctx,
          `Fix router/${state.lastDecision.profile} decision`,
          ROUTER_TIERS,
          state.lastDecision.tier,
          'last routed',
        );
        if (!interactive.handled || !interactive.value) return;
        tier = interactive.value;
      } else {
        ctx.ui.notify('Usage: /router fix <high|medium|low>', 'error');
        return;
      }
    }
    if (!isRouterTier(tier)) {
      ctx.ui.notify('Usage: /router fix <high|medium|low>', 'error');
      return;
    }
    if (!state.lastDecision) {
      ctx.ui.notify('No recent routing decision to fix.', 'warning');
      return;
    }
    if (!resolveProfileName(state.currentConfig, state.lastDecision.profile)) {
      ctx.ui.notify(
        `Last routed profile "${state.lastDecision.profile}" is no longer configured.`,
        'error',
      );
      return;
    }
    state.pinnedTierByProfile[state.lastDecision.profile] = tier;
    actions.persistState();
    actions.updateStatus(ctx);
    ctx.ui.notify(
      `Router decision corrected. ${state.lastDecision.profile} is now pinned to ${tier}.`,
      'info',
    );
  };

  const handleWidget = async (args: string[], ctx: TCtx) => {
    if (args.length > 1) {
      ctx.ui.notify('Usage: /router widget <on|off|toggle>', 'error');
      return;
    }
    const cmd = args[0]?.toLowerCase();
    if (cmd === 'on') state.widgetEnabled = true;
    else if (cmd === 'off') state.widgetEnabled = false;
    else if (cmd === undefined || cmd === 'toggle')
      state.widgetEnabled = !state.widgetEnabled;
    else {
      ctx.ui.notify('Usage: /router widget <on|off|toggle>', 'error');
      return;
    }
    actions.persistState();
    actions.updateStatus(ctx);
    ctx.ui.notify(
      `Router widget ${state.widgetEnabled ? 'enabled' : 'disabled'}.`,
      'info',
    );
  };

  const handleDebug = async (args: string[], ctx: TCtx) => {
    if (args.length > 1) {
      ctx.ui.notify('Usage: /router debug <on|off|show|clear>', 'error');
      return;
    }
    const cmd = args[0]?.toLowerCase();
    if (cmd === 'on') state.debugEnabled = true;
    else if (cmd === 'off') state.debugEnabled = false;
    else if (cmd === 'clear') state.debugHistory.length = 0;
    else if (cmd === 'show') {
      if (state.debugHistory.length === 0) {
        ctx.ui.notify('No recent routing decisions.', 'info');
      } else {
        const history = state.debugHistory
          .map(
            (d) =>
              `[${new Date(d.timestamp).toLocaleTimeString()}] ${formatDecision(d)}`,
          )
          .join('\n');
        ctx.ui.notify(`Recent Routing Decisions:\n${history}`, 'info');
      }
      return;
    } else if (cmd === undefined || cmd === 'toggle') {
      state.debugEnabled = !state.debugEnabled;
    } else {
      ctx.ui.notify('Usage: /router debug <on|off|show|clear>', 'error');
      return;
    }
    actions.persistState();
    ctx.ui.notify(
      `Router debug ${state.debugEnabled ? 'enabled' : 'disabled'}.`,
      'info',
    );
  };

  const handleReload = async (args: string[], ctx: TCtx) => {
    if (args.length > 0) {
      ctx.ui.notify('Usage: /router reload (no arguments)', 'error');
      return;
    }
    actions.syncTrailingUsage?.(ctx, { persist: false });
    actions.reloadConfig(ctx, { preserveDebug: true, updateUI: false });
    await actions.ensureValidActiveRouterProfile(ctx);
    actions.persistState();
    actions.updateStatus(ctx);
    ctx.ui.notify(
      `Router config reloaded. Profiles: ${profileNames(state.currentConfig).join(', ')}`,
      'info',
    );
  };

  pi.registerCommand('router', {
    description: 'Model router control center',
    getArgumentCompletions: (prefix) => {
      const trimmedLeft = prefix.trimStart();
      const hasTrailingSpace = /\s$/.test(prefix);
      const parts = trimmedLeft.length > 0 ? trimmedLeft.split(/\s+/) : [];

      if (parts.length === 0) {
        return getSubcommandCompletions('');
      }

      if (parts.length === 1 && !hasTrailingSpace) {
        return getSubcommandCompletions(parts[0]);
      }

      const subcommand = parts[0].toLowerCase();
      const subArgs = parts.slice(1);
      if (hasTrailingSpace && parts.length === 1) {
        subArgs.push('');
      }

      switch (subcommand) {
        case 'profile': {
          if (subArgs.length > 1) return null;
          const profilePrefix = subArgs[0] ?? '';
          const items = profileNames(state.currentConfig)
            .filter((name) => name.startsWith(profilePrefix))
            .map((name) => ({
              value: `profile ${name}`,
              label: `router/${name}`,
              description: `Switch to router profile "${name}"`,
            }));
          return items.length > 0 ? items : null;
        }
        case 'pin':
          return subArgs.length <= 1
            ? completeStaticValues(
                'pin',
                ROUTER_PIN_VALUES,
                (subArgs[0] ?? '').toLowerCase(),
                (v) =>
                  v === 'auto'
                    ? 'Restore auto-routing (clear pin) for the active profile'
                    : `Pin active profile to ${v} tier`,
              )
            : null;
        case 'thinking':
          return getThinkingCompletions(subArgs);
        case 'fix':
          return subArgs.length <= 1
            ? completeStaticValues(
                'fix',
                ROUTER_TIERS,
                (subArgs[0] ?? '').toLowerCase(),
                (t) => `Correct decision and pin to ${t} tier`,
              )
            : null;
        case 'widget':
          return subArgs.length <= 1
            ? completeStaticValues(
                'widget',
                WIDGET_MODES,
                (subArgs[0] ?? '').toLowerCase(),
                (v) => `Set widget to ${v}`,
              )
            : null;
        case 'debug':
          return subArgs.length <= 1
            ? completeStaticValues(
                'debug',
                DEBUG_MODES,
                (subArgs[0] ?? '').toLowerCase(),
                (v) => `Router debug: ${v}`,
              )
            : null;
      }

      return null;
    },
    handler: async (args, ctx) => {
      const parts = args?.trim().split(/\s+/) ?? [];
      const rawSubcommand = parts[0];
      const subcommand = rawSubcommand?.toLowerCase();
      const subArgs = parts.slice(1);

      switch (subcommand) {
        case 'profile':
          await handleProfile(subArgs, ctx);
          break;
        case 'pin':
          await handlePin(subArgs, ctx);
          break;
        case 'thinking':
          await handleThinking(subArgs, ctx);
          break;
        case 'disable':
          await handleDisable(subArgs, ctx);
          break;
        case 'fix':
          await handleFix(subArgs, ctx);
          break;
        case 'widget':
          await handleWidget(subArgs, ctx);
          break;
        case 'debug':
          await handleDebug(subArgs, ctx);
          break;
        case 'reload':
          await handleReload(subArgs, ctx);
          break;
        case 'status':
          await handleStatus(subArgs, ctx);
          break;
        case 'help':
        case '?':
          if (subArgs.length > 0) {
            ctx.ui.notify('Usage: /router help (no arguments)', 'error');
            return;
          }
          ctx.ui.notify(
            [
              'Router Subcommands:',
              '  status                      Show current status, profile, pin, cost, and last decision.',
              '  profile [name]              Switch to a profile (enables router if off). Lists available if no name.',
              '  pin [tier|auto]             Force a tier (high|medium|low) or set to auto.',
              '  thinking [tier] <level>     Override thinking level (off|minimal|...|max|auto). Not all tier models may support every level.',
              '  disable                     Disable the router and restore the last used non-router model.',
              '  fix [tier]                  Correct the last routing decision and pin that tier for the current profile.',
              '  widget <on|off|toggle>      Control the persistent status widget visibility.',
              '  debug <on|off|show|clear>   Control routing debug logging to notifications and history.',
              '  reload                      Hot-reload the configuration JSON from .pi/model-router.json.',
              '  help, ?                     Show this help message.',
            ].join('\n'),
            'info',
          );
          break;
        default:
          if (rawSubcommand) {
            // Check if subcommand is actually a profile name (backwards compatible-ish with /router-on)
            if (resolveProfileName(state.currentConfig, rawSubcommand)) {
              if (subArgs.length > 0) {
                ctx.ui.notify(
                  `Usage: /router ${rawSubcommand} (no extra arguments allowed)`,
                  'error',
                );
                return;
              }
              if (await actions.switchToRouterProfile(rawSubcommand, ctx)) {
                ctx.ui.notify(
                  `Router enabled with profile: ${state.selectedProfile}`,
                  'info',
                );
              }
            } else {
              ctx.ui.notify(
                `Unknown router subcommand: ${rawSubcommand}. Try /router help`,
                'error',
              );
            }
          } else {
            await handleStatus(subArgs, ctx);
          }
          break;
      }
    },
  });
};
