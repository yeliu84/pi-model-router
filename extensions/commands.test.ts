import { describe, it, expect, vi } from 'vitest';
import type { Api, Model } from '@earendil-works/pi-ai';
import type { AutocompleteItem } from '@earendil-works/pi-tui';
import type { ExtensionUIDialogOptions } from '@earendil-works/pi-coding-agent';
import { registerCommands } from './commands';
import type {
  RouterConfig,
  RoutingDecision,
  RouterPinByProfile,
  RouterThinkingByProfile,
  RouterCommandContext,
  ModelCooldownEntry,
} from './types';

interface RegisteredRouterCommand {
  description?: string;
  getArgumentCompletions?: (
    prefix: string,
  ) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;
  handler: (args: string, ctx: RouterCommandContext) => Promise<void>;
}

const createTestModel = (provider: string, id: string): Model<Api> => ({
  id,
  name: id,
  api: 'openai-completions',
  provider,
  baseUrl: 'https://api.openai.com/v1',
  input: ['text', 'image'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 128000,
  maxTokens: 4096,
});

const setupCommand = (
  options: {
    cooldowns?: Map<string, ModelCooldownEntry>;
    syncTrailingUsage?: (ctx: RouterCommandContext) => void;
    select?: (
      title: string,
      options: string[],
      opts?: ExtensionUIDialogOptions,
    ) => Promise<string | undefined>;
  } = {},
) => {
  const captured: { command: RegisteredRouterCommand | null } = {
    command: null,
  };
  const pi = {
    registerCommand: (name: string, cmd: RegisteredRouterCommand) => {
      if (name === 'router') captured.command = cmd;
    },
    setModel: vi
      .fn<(model: Model<Api>) => Promise<boolean>>()
      .mockResolvedValue(true),
  };

  const config: RouterConfig = {
    phaseBias: 0.5,
    profiles: {
      balanced: {
        high: { model: 'openai/gpt-4o', thinking: 'high' },
        medium: { model: 'openai/gpt-4o-mini', thinking: 'medium' },
      },
      cheap: {
        low: { model: 'openai/gpt-4o-micro', thinking: 'low' },
      },
    },
  };

  const lastDecision: RoutingDecision = {
    profile: 'balanced',
    tier: 'medium',
    phase: 'implementation',
    targetProvider: 'openai',
    targetModelId: 'gpt-4o-mini',
    targetLabel: 'openai/gpt-4o-mini',
    reasoning: 'Default reasoning',
    thinking: 'medium',
    timestamp: Date.now(),
  };

  const state = {
    currentConfig: config,
    routerEnabled: true,
    selectedProfile: 'balanced' as string | undefined,
    pinnedTierByProfile: {} as RouterPinByProfile,
    thinkingByProfile: {} as RouterThinkingByProfile,
    lastDecision: lastDecision as RoutingDecision | undefined,
    lastNonRouterModel: 'openai/gpt-4o' as string | undefined,
    accumulatedCost: 0.05,
    debugEnabled: false,
    widgetEnabled: false,
    debugHistory: [lastDecision],
    lastConfigWarnings: [] as string[],
    ...(options.cooldowns ? { modelCooldowns: options.cooldowns } : {}),
  };

  const actions = {
    persistState: vi.fn(),
    updateStatus: vi.fn(),
    reloadConfig: vi.fn(),
    ensureValidActiveRouterProfile: vi.fn(),
    switchToRouterProfile: vi.fn().mockResolvedValue(true),
    syncPiThinkingLevel: vi.fn(),
    registerRouterProvider: vi.fn(),
    ...(options.syncTrailingUsage
      ? { syncTrailingUsage: options.syncTrailingUsage }
      : {}),
  };

  const ctx = {
    ...(options.select ? { hasUI: true } : {}),
    ui: {
      notify:
        vi.fn<(message: string, type?: 'info' | 'warning' | 'error') => void>(),
      setStatus: vi.fn<(key: string, text: string | undefined) => void>(),
      setWidget: vi.fn<(key: string, content: string[] | undefined) => void>(),
      ...(options.select ? { select: options.select } : {}),
    },
    modelRegistry: {
      find: vi
        .fn<(provider: string, modelId: string) => Model<Api> | undefined>()
        .mockImplementation((provider: string, modelId: string) =>
          provider === 'router' || provider === 'openai'
            ? createTestModel(provider, modelId)
            : undefined,
        ),
    },
    model: { provider: 'router', id: 'balanced' },
  };

  registerCommands(pi, state, actions);
  const registered = captured.command;
  if (!registered || !registered.getArgumentCompletions) {
    throw new Error('Command router was not registered');
  }
  const cmd = {
    ...registered,
    getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
      const res = registered.getArgumentCompletions!(prefix);
      return res instanceof Promise ? null : res;
    },
  };

  return { pi, state, actions, ctx, cmd };
};

describe('commands.ts', () => {
  describe('Autocomplete completions', () => {
    it('should autocomplete subcommands, profiles, pins, fix, widget, and debug arguments', () => {
      const { cmd } = setupCommand();

      const subNames = cmd.getArgumentCompletions('')!.map((c) => c.value);
      expect(subNames).toEqual(
        expect.arrayContaining(['status', 'profile', 'pin', 'thinking', 'fix']),
      );

      const filtered = cmd.getArgumentCompletions('st')!.map((c) => c.value);
      expect(filtered).toEqual(['status']);

      expect(
        cmd.getArgumentCompletions('profile ')!.map((c) => c.value),
      ).toEqual(['profile balanced', 'profile cheap']);
      expect(cmd.getArgumentCompletions('profile balanced ')).toBeNull();

      const pinValues = cmd.getArgumentCompletions('pin ')!.map((c) => c.value);
      expect(pinValues).toEqual([
        'pin auto',
        'pin high',
        'pin medium',
        'pin low',
      ]);
      expect(cmd.getArgumentCompletions('pin high ')).toBeNull();

      expect(cmd.getArgumentCompletions('fix ')!.map((c) => c.value)).toEqual([
        'fix high',
        'fix medium',
        'fix low',
      ]);
      expect(cmd.getArgumentCompletions('fix high ')).toBeNull();

      expect(
        cmd.getArgumentCompletions('widget ')!.map((c) => c.value),
      ).toEqual(['widget on', 'widget off', 'widget toggle']);

      expect(cmd.getArgumentCompletions('debug ')!.map((c) => c.value)).toEqual(
        ['debug on', 'debug off', 'debug toggle', 'debug clear', 'debug show'],
      );

      expect(cmd.getArgumentCompletions('unknown ')).toBeNull();
    });

    it('should autocomplete thinking levels without duplicates and complete tier-scoped levels', () => {
      const { cmd } = setupCommand();

      const firstArg = cmd
        .getArgumentCompletions('thinking ')!
        .map((c) => c.value);
      expect(new Set(firstArg).size).toBe(firstArg.length);
      expect(firstArg).toContain('thinking auto');
      expect(firstArg).toContain('thinking high');

      // Tier first arg (high/medium/low/all) followed by space completes <level|auto>
      const highTierCompletions = cmd
        .getArgumentCompletions('thinking high a')!
        .map((c) => c.value);
      expect(highTierCompletions).toEqual(['thinking high auto']);

      const lowTierCompletions = cmd
        .getArgumentCompletions('thinking low o')!
        .map((c) => c.value);
      expect(lowTierCompletions).toEqual(['thinking low off']);

      // Non-tier level args (auto, xhigh, etc.) accept no second argument
      expect(cmd.getArgumentCompletions('thinking auto ')).toBeNull();
      expect(cmd.getArgumentCompletions('thinking xhigh ')).toBeNull();
    });
  });

  describe('Status, help, reload, and profile shortcuts', () => {
    it('should render status with budget, auto-pin, warnings, cooldowns, and empty-args fallback', async () => {
      const syncTrailingUsage = vi.fn();
      const cooldowns = new Map<string, ModelCooldownEntry>([
        ['openai/gpt-6.2-sol', { until: Date.now() + 19_500, status: 429 }],
      ]);
      const { state, actions, ctx, cmd } = setupCommand({
        cooldowns,
        syncTrailingUsage,
      });
      state.currentConfig.autoPinFirstTurnDecision = true;
      state.currentConfig.maxSessionBudget = 10.0;
      state.lastConfigWarnings = ['Warning 1', 'Warning 2'];

      await cmd.handler('status', ctx);
      expect(syncTrailingUsage).toHaveBeenCalledWith(ctx);
      expect(actions.updateStatus).toHaveBeenCalledWith(ctx);
      const message = ctx.ui.notify.mock.calls[0][0];
      expect(message).toContain('Model Router Status:');
      expect(message).toContain('Selected profile: balanced');
      expect(message).toContain('Auto-pin first turn: on');
      expect(message).toContain('$10.00');
      expect(message).toContain('Model cooldowns: openai/gpt-6.2-sol');
      expect(message).toContain('⚠️ Configuration Warnings:');
      expect(message).toContain('Warning 1');

      // Empty args delegates to status; missing lastDecision omits Last routed tier
      state.lastDecision = undefined;
      ctx.ui.notify.mockClear();
      await cmd.handler('', ctx);
      const emptyMsg = ctx.ui.notify.mock.calls[0][0];
      expect(emptyMsg).toContain('Model Router Status:');
      expect(emptyMsg).not.toContain('Last routed tier:');
    });

    it('should handle help, ?, reload, profile switches, and backward-compatible profile shortcuts', async () => {
      const { state, actions, ctx, cmd } = setupCommand();

      await cmd.handler('help', ctx);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining('Router Subcommands:'),
        'info',
      );
      await cmd.handler('?', ctx);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining('Router Subcommands:'),
        'info',
      );

      await cmd.handler('reload', ctx);
      expect(actions.reloadConfig).toHaveBeenCalledWith(ctx, {
        preserveDebug: true,
        updateUI: false,
      });
      expect(actions.ensureValidActiveRouterProfile).toHaveBeenCalledWith(ctx);
      expect(actions.persistState).toHaveBeenCalled();
      expect(actions.updateStatus).toHaveBeenCalledWith(ctx);

      await cmd.handler('profile cheap', ctx);
      expect(actions.switchToRouterProfile).toHaveBeenCalledWith('cheap', ctx);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining('Switched to router profile'),
        'info',
      );

      // Direct profile shortcut succeeds and skips success notification when switch fails
      await cmd.handler('cheap', ctx);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining('Router enabled with profile'),
        'info',
      );

      actions.switchToRouterProfile.mockResolvedValue(false);
      ctx.ui.notify.mockClear();
      await cmd.handler('profile nonexistent', ctx);
      await cmd.handler('cheap', ctx);
      expect(ctx.ui.notify).not.toHaveBeenCalled();

      // Non-UI profile without args lists available profiles (and renders "none" when unset)
      await cmd.handler('profile', ctx);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining('Current profile: balanced'),
        'info',
      );
      state.selectedProfile = undefined;
      await cmd.handler('profile', ctx);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining('Current profile: none'),
        'info',
      );
    });
  });

  describe('Pin, fix, thinking, disable, widget, and debug handlers', () => {
    it('should handle /router pin including case-insensitivity and non-UI info view', async () => {
      const { state, actions, ctx, cmd } = setupCommand();

      await cmd.handler('pin', ctx);
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining('Pinned tier: auto'),
        'info',
      );

      await cmd.handler('pin HIGH', ctx);
      expect(state.pinnedTierByProfile.balanced).toBe('high');
      expect(actions.persistState).toHaveBeenCalled();
      expect(actions.updateStatus).toHaveBeenCalledWith(ctx);

      await cmd.handler('pin auto', ctx);
      expect(state.pinnedTierByProfile.balanced).toBeUndefined();

      state.selectedProfile = undefined;
      await cmd.handler('pin high', ctx);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        'No router profile is active. Select a router model first.',
        'error',
      );
    });

    it('should handle /router thinking overrides, accurate Pi sync, unsupported warnings, and auto reset', async () => {
      const { state, actions, ctx, cmd } = setupCommand();
      state.currentConfig.profiles.balanced = {
        high: {
          model: 'openai/gpt-4o',
          thinking: 'high',
          resolvedThinkingLevels: ['high', 'medium', 'low'],
        },
        medium: {
          model: 'openai/gpt-4o-mini',
          thinking: 'medium',
          resolvedThinkingLevels: ['high', 'medium', 'low'],
        },
      };

      await cmd.handler('thinking', ctx);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining('Thinking overrides:'),
        'info',
      );

      // All-tier override syncs Pi thinking level and warns for unsupported level
      await cmd.handler('thinking xhigh', ctx);
      expect(state.thinkingByProfile.balanced).toEqual({
        high: 'xhigh',
        medium: 'xhigh',
        low: 'xhigh',
      });
      expect(actions.syncPiThinkingLevel).toHaveBeenLastCalledWith('xhigh');
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("may not support 'xhigh'"),
        'warning',
      );

      // Single-tier override for non-active tier (lastDecision.tier === 'medium') does NOT clobber Pi thinking level
      actions.syncPiThinkingLevel.mockClear();
      await cmd.handler('thinking high low', ctx);
      expect(state.thinkingByProfile.balanced?.high).toBe('low');
      expect(actions.syncPiThinkingLevel).not.toHaveBeenCalled();

      // Resetting with auto restores configured tier default ('medium'), NOT stale overridden lastDecision.thinking ('xhigh')
      state.lastDecision!.thinking = 'xhigh';
      await cmd.handler('thinking auto', ctx);
      expect(state.thinkingByProfile.balanced).toBeUndefined();
      expect(actions.syncPiThinkingLevel).toHaveBeenLastCalledWith('medium');

      // Explicit 'all' tier and non-warning 'off' level
      ctx.ui.notify.mockClear();
      await cmd.handler('thinking all off', ctx);
      expect(state.thinkingByProfile.balanced).toEqual({
        high: 'off',
        medium: 'off',
        low: 'off',
      });
      expect(
        ctx.ui.notify.mock.calls.filter((c) => c[1] === 'warning'),
      ).toHaveLength(0);

      // Single-tier thinking override only checks that tier (no false warnings for unrelated tiers)
      state.currentConfig.profiles.balanced = {
        high: { model: 'openai/gpt-6.2-astra', thinking: 'high' },
        low: { model: 'openai/gpt-6-luna', thinking: 'low' },
      };
      ctx.modelRegistry.find = vi.fn((provider: string, modelId: string) => ({
        ...createTestModel(provider, modelId),
        reasoning: true,
        thinkingLevelMap:
          modelId === 'gpt-6.2-astra'
            ? { off: null, xhigh: 'xhigh' }
            : { off: 'none', xhigh: null },
      }));
      ctx.ui.notify.mockClear();
      await cmd.handler('thinking low off', ctx);
      await cmd.handler('thinking high xhigh', ctx);
      expect(
        ctx.ui.notify.mock.calls.filter((c) => c[1] === 'warning'),
      ).toHaveLength(0);

      await cmd.handler('thinking low xhigh', ctx);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        "Router thinking (low) set to xhigh. low tier may not support 'xhigh'.",
        'warning',
      );

      // Clearing single remaining tier removes empty profile map
      state.thinkingByProfile.balanced = { high: 'high' };
      await cmd.handler('thinking high auto', ctx);
      expect(state.thinkingByProfile.balanced).toBeUndefined();

      state.selectedProfile = undefined;
      await cmd.handler('thinking high', ctx);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        'No router profile is active. Select a router model first.',
        'error',
      );
    });

    it('should handle /router disable success and failure guards', async () => {
      const syncTrailingUsage = vi.fn();
      const { pi, state, actions, ctx, cmd } = setupCommand({
        syncTrailingUsage,
      });

      await cmd.handler('disable', ctx);
      expect(pi.setModel).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'openai', id: 'gpt-4o' }),
      );
      expect(syncTrailingUsage).toHaveBeenCalledWith(ctx, { persist: false });
      expect(state.routerEnabled).toBe(false);
      expect(actions.persistState).toHaveBeenCalled();

      // Failure leaves state unchanged
      state.routerEnabled = true;
      pi.setModel.mockResolvedValueOnce(false);
      await cmd.handler('disable', ctx);
      expect(state.routerEnabled).toBe(true);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining('Failed to switch to'),
        'error',
      );

      // Missing registry model
      state.lastNonRouterModel = 'unknown/model-x';
      ctx.modelRegistry.find.mockReturnValueOnce(undefined);
      await cmd.handler('disable', ctx);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining('Recorded non-router model is unavailable'),
        'error',
      );

      // Missing lastNonRouterModel
      state.lastNonRouterModel = undefined;
      await cmd.handler('disable', ctx);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining('No previous non-router model recorded'),
        'warning',
      );
    });

    it('should handle /router fix, widget, and debug commands and reject invalid modes', async () => {
      const { state, ctx, cmd } = setupCommand();

      await cmd.handler('fix low', ctx);
      expect(state.pinnedTierByProfile.balanced).toBe('low');

      state.lastDecision = undefined;
      await cmd.handler('fix high', ctx);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        'No recent routing decision to fix.',
        'warning',
      );

      await cmd.handler('widget on', ctx);
      expect(state.widgetEnabled).toBe(true);
      await cmd.handler('widget off', ctx);
      expect(state.widgetEnabled).toBe(false);
      await cmd.handler('widget', ctx);
      expect(state.widgetEnabled).toBe(true);
      await cmd.handler('widget bogus', ctx);
      expect(state.widgetEnabled).toBe(true);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        'Usage: /router widget <on|off|toggle>',
        'error',
      );

      await cmd.handler('debug show', ctx);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining('Recent Routing Decisions'),
        'info',
      );
      await cmd.handler('debug clear', ctx);
      expect(state.debugHistory).toHaveLength(0);
      await cmd.handler('debug show', ctx);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        'No recent routing decisions.',
        'info',
      );
      await cmd.handler('debug on', ctx);
      expect(state.debugEnabled).toBe(true);
      await cmd.handler('debug off', ctx);
      expect(state.debugEnabled).toBe(false);
      await cmd.handler('debug', ctx);
      expect(state.debugEnabled).toBe(true);
      await cmd.handler('debug bogus', ctx);
      expect(state.debugEnabled).toBe(true);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        'Usage: /router debug <on|off|show|clear>',
        'error',
      );
    });

    it.each([
      ['status extra', 'Usage: /router status (no arguments)'],
      ['profile one two', 'Usage: /router profile [name]'],
      ['pin high extra', 'Usage: /router pin <high|medium|low|auto>'],
      ['pin invalid', 'Invalid router pin: invalid'],
      ['thinking high medium low', 'Too many arguments for /router thinking.'],
      ['thinking badtier high', 'Invalid tier: badtier'],
      ['thinking badlevel', 'Invalid thinking level: badlevel'],
      ['disable extra', 'Usage: /router disable (no arguments)'],
      ['fix', 'Usage: /router fix <high|medium|low>'],
      ['fix high extra', 'Usage: /router fix <high|medium|low>'],
      ['fix badtier', 'Usage: /router fix <high|medium|low>'],
      ['widget on extra', 'Usage: /router widget <on|off|toggle>'],
      ['debug on extra', 'Usage: /router debug <on|off|show|clear>'],
      ['reload extra', 'Usage: /router reload (no arguments)'],
      ['help extra', 'Usage: /router help (no arguments)'],
      ['balanced extra', 'no extra arguments allowed'],
      ['nonexistent', 'Unknown router subcommand: nonexistent'],
      ['toString', 'Unknown router subcommand: toString'],
    ])(
      'should report error for invalid invocation %j',
      async (input, expected) => {
        const { ctx, cmd } = setupCommand();
        await cmd.handler(input, ctx);
        expect(ctx.ui.notify).toHaveBeenCalledWith(
          expect.stringContaining(expected),
          'error',
        );
      },
    );
  });

  describe('Interactive UI pickers', () => {
    it('should open blockedKind="question" pickers for /router profile, pin, and fix when hasUI is true', async () => {
      const selectMock =
        vi.fn<
          (
            title: string,
            options: string[],
            opts?: ExtensionUIDialogOptions,
          ) => Promise<string | undefined>
        >();
      const { state, actions, ctx, cmd } = setupCommand({ select: selectMock });

      selectMock.mockResolvedValueOnce('balanced (active)');
      await cmd.handler('profile', ctx);
      expect(selectMock).toHaveBeenCalledWith(
        'Select router profile',
        ['balanced (active)', 'cheap'],
        { blockedKind: 'question' },
      );
      expect(actions.switchToRouterProfile).toHaveBeenCalledWith(
        'balanced',
        ctx,
      );

      actions.switchToRouterProfile.mockClear();
      ctx.ui.notify.mockClear();
      selectMock.mockResolvedValueOnce(undefined);
      await cmd.handler('profile', ctx);
      expect(actions.switchToRouterProfile).not.toHaveBeenCalled();
      expect(ctx.ui.notify).not.toHaveBeenCalled();

      selectMock.mockResolvedValueOnce('high');
      await cmd.handler('pin', ctx);
      expect(selectMock).toHaveBeenCalledWith(
        'Pin router/balanced tier',
        ['auto (current)', 'high', 'medium', 'low'],
        { blockedKind: 'question' },
      );
      expect(state.pinnedTierByProfile.balanced).toBe('high');

      selectMock.mockResolvedValueOnce('auto');
      await cmd.handler('pin', ctx);
      expect(state.pinnedTierByProfile.balanced).toBeUndefined();

      selectMock.mockResolvedValueOnce('high');
      await cmd.handler('fix', ctx);
      expect(selectMock).toHaveBeenCalledWith(
        'Fix router/balanced decision',
        ['high', 'medium (last routed)', 'low'],
        { blockedKind: 'question' },
      );
      expect(state.pinnedTierByProfile.balanced).toBe('high');

      selectMock.mockResolvedValueOnce(undefined);
      await cmd.handler('fix', ctx);
      expect(state.pinnedTierByProfile.balanced).toBe('high');

      state.lastDecision = undefined;
      await cmd.handler('fix', ctx);
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        'No recent routing decision to fix.',
        'warning',
      );
    });

    it('should refresh virtual model registration before syncing thinking level in /router thinking and on /router status, and skip Pi sync when router is inactive', async () => {
      const { state, actions, ctx, cmd } = setupCommand();
      const order: string[] = [];
      actions.registerRouterProvider.mockImplementation(() => {
        order.push('register');
      });
      actions.syncPiThinkingLevel.mockImplementation(() => {
        order.push('syncThinking');
      });

      await cmd.handler('thinking xhigh', ctx);
      expect(order).toEqual(['register', 'syncThinking']);

      actions.registerRouterProvider.mockClear();
      await cmd.handler('status', ctx);
      expect(actions.registerRouterProvider).toHaveBeenCalledTimes(1);

      // When router is disabled / on a physical model, /router thinking updates profile config without mutating Pi's active model thinking level
      state.routerEnabled = false;
      ctx.model = { provider: 'anthropic', id: 'claude-opus-5-5' };
      actions.syncPiThinkingLevel.mockClear();
      await cmd.handler('thinking off', ctx);
      expect(state.thinkingByProfile.balanced).toEqual({
        high: 'off',
        medium: 'off',
        low: 'off',
      });
      expect(actions.syncPiThinkingLevel).not.toHaveBeenCalled();
    });

    it('should reject /router fix for removed profiles and handle case-insensitive subcommands/completions while preserving mixed-case profile shorthand', async () => {
      const selectMock =
        vi.fn<
          (
            title: string,
            options: string[],
            opts?: ExtensionUIDialogOptions,
          ) => Promise<string | undefined>
        >();
      const { state, actions, ctx, cmd } = setupCommand({ select: selectMock });
      state.currentConfig.profiles.MyMixedProfile = {
        medium: { model: 'openai/gpt-6.2-sol' },
      };

      // Case-insensitive built-in subcommands & argument completions
      expect(cmd.getArgumentCompletions!('PI')?.map((c) => c.value)).toEqual([
        'pin',
      ]);
      expect(
        cmd.getArgumentCompletions!('thinking HIGH x')?.map((c) => c.value),
      ).toEqual(['thinking high xhigh']);
      await cmd.handler('PIN low', ctx);
      expect(state.pinnedTierByProfile.balanced).toBe('low');

      // Mixed-case profile shorthand still resolves verbatim
      await cmd.handler('MyMixedProfile', ctx);
      expect(actions.switchToRouterProfile).toHaveBeenCalledWith(
        'MyMixedProfile',
        ctx,
      );

      // /router fix rejects when lastDecision.profile is no longer configured
      state.lastDecision = {
        profile: 'deletedProfile',
        tier: 'medium',
        phase: 'implementation',
        targetProvider: 'openai',
        targetModelId: 'gpt-6.2-sol',
        targetLabel: 'openai/gpt-6.2-sol',
        reasoning: 'Old profile',
        thinking: 'medium',
        timestamp: Date.now(),
      };
      await cmd.handler('fix high', ctx);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        'Last routed profile "deletedProfile" is no longer configured.',
        'error',
      );
      expect(state.pinnedTierByProfile.deletedProfile).toBeUndefined();

      await cmd.handler('fix', ctx);
      expect(selectMock).not.toHaveBeenCalled();
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        'Last routed profile "deletedProfile" is no longer configured.',
        'error',
      );
    });
  });
});
