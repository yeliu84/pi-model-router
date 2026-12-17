import { describe, it, expect, vi, beforeEach } from 'vitest';
import type {
  AgentMessage,
  ThinkingLevel,
} from '@earendil-works/pi-agent-core';
import type { Api, Model } from '@earendil-works/pi-ai';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type {
  ContextEventResult,
  ContextWithSystemEvent,
  CustomSessionEntry,
  RouterAfterProviderResponseEvent,
  RouterExtensionAPI,
  RouterModelSelectEvent,
  RouterThinkingLevelSelectEvent,
  UsageRecord,
} from './types';
import routerExtension from './index';

const _extensionFactoryTypeCheck: ExtensionFactory = routerExtension;
void _extensionFactoryTypeCheck;

const DEFAULT_MOCK_PROFILES = () => ({
  balanced: {
    high: { model: 'openai/gpt-4o' },
    medium: { model: 'openai/gpt-4o-mini' },
  },
});

let mockClassifierModel: { model: string } | undefined;
let mockProfiles: Record<
  string,
  {
    high?: { model: string };
    medium?: { model: string };
    low?: { model: string };
  }
> = DEFAULT_MOCK_PROFILES();

vi.mock('./config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./config')>();
  return {
    ...actual,
    loadRouterConfig: () =>
      actual.normalizeConfig({
        ...(mockClassifierModel
          ? { classifierModel: mockClassifierModel }
          : {}),
        profiles: mockProfiles,
      }),
  };
});

const createTestModel = (overrides: Partial<Model<Api>> = {}): Model<Api> => ({
  id: 'balanced',
  name: 'Balanced',
  api: 'openai-completions',
  provider: 'router',
  baseUrl: 'https://router.local',
  input: ['text', 'image'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: true,
  contextWindow: 100000,
  maxTokens: 4000,
  ...overrides,
});

const buildMockCtx = () => ({
  cwd: '/mock/cwd',
  modelRegistry: {
    find: vi
      .fn<(provider: string, modelId: string) => Model<Api> | undefined>()
      .mockReturnValue(createTestModel({ provider: 'router', id: 'balanced' })),
  },
  model: {
    provider: 'router',
    id: 'balanced',
  } as RouterModelSelectEvent['model'] | undefined,
  sessionManager: {
    getBranch: (): CustomSessionEntry[] => [],
  },
  ui: {
    setStatus: vi.fn((_key: string, _text: string | undefined) => {}),
    setWidget: vi.fn((_key: string, _content: string[] | undefined) => {}),
    theme: { fg: (_c: 'dim', text: string) => text },
    notify: vi.fn(
      (_message: string, _type?: 'info' | 'warning' | 'error') => {},
    ),
  },
});

type MockCtx = ReturnType<typeof buildMockCtx>;

type FullRouterEvent = RouterModelSelectEvent &
  RouterThinkingLevelSelectEvent &
  RouterAfterProviderResponseEvent &
  ContextWithSystemEvent & {
    reason?: string;
    message?: {
      role?: string;
      provider?: string;
      model?: string;
      stopReason?: string;
      usage?: { cost?: { total?: number } };
    };
    compactionEntry?: {
      type: string;
      usage?: { cost?: { total?: number } };
    };
    summaryEntry?: {
      type: string;
      usage?: { cost?: { total?: number } };
    };
  };

type RegisteredHandler = (
  event: FullRouterEvent,
  ctx: MockCtx,
) => Promise<ContextEventResult | void> | ContextEventResult | void;

type TriggerHandler = (
  event: Partial<FullRouterEvent>,
  ctx: MockCtx,
) => Promise<ContextEventResult | void> | ContextEventResult | void;

const createMockPi = (eventListeners: Record<string, TriggerHandler[]>) => ({
  registerVirtualModel: vi.fn<
    RouterExtensionAPI<MockCtx>['registerVirtualModel']
  >(() => {}),
  unregisterVirtualModel: vi.fn<
    NonNullable<RouterExtensionAPI<MockCtx>['unregisterVirtualModel']>
  >(() => {}),
  registerCommand: vi.fn<RouterExtensionAPI<MockCtx>['registerCommand']>(
    () => {},
  ),
  setModel: vi.fn(async () => true),
  setThinkingLevel: vi.fn((_level: ThinkingLevel) => {}),
  appendEntry: vi.fn<RouterExtensionAPI<MockCtx>['appendEntry']>(() => {}),
  appendUsage: vi.fn((_record: UsageRecord) => {}),
  on: vi.fn((event: string, handler: RegisteredHandler) => {
    (eventListeners[event] ??= []).push((partialEvent, ctx) =>
      handler(
        {
          type: 'context_with_system',
          messages: [] as AgentMessage[],
          model: { provider: 'router', id: 'balanced' },
          level: 'off',
          status: 200,
          headers: {},
          ...partialEvent,
        },
        ctx,
      ),
    );
  }),
});

describe('index.ts (orchestrator)', () => {
  let mockPi: ReturnType<typeof createMockPi> & RouterExtensionAPI<MockCtx>;
  let eventListeners: Record<string, TriggerHandler[]> = {};

  const emit = async (
    eventName: string,
    ctx: MockCtx,
    payload: Partial<FullRouterEvent> = {},
  ) => {
    let result: ContextEventResult | void = undefined;
    for (const handler of eventListeners[eventName] ?? []) {
      result = await handler(payload, ctx);
    }
    return result;
  };

  beforeEach(() => {
    mockClassifierModel = undefined;
    mockProfiles = DEFAULT_MOCK_PROFILES();
    eventListeners = {};
    mockPi = createMockPi(eventListeners);
  });

  it('should register commands, virtual models, and lifecycle hooks on init', () => {
    routerExtension(mockPi);

    expect(mockPi.registerVirtualModel).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'router', id: 'balanced' }),
    );
    expect(mockPi.registerCommand).toHaveBeenCalledWith(
      'router',
      expect.any(Object),
    );
    for (const hook of [
      'session_start',
      'session_tree',
      'model_select',
      'turn_end',
    ]) {
      expect(mockPi.on).toHaveBeenCalledWith(hook, expect.any(Function));
    }
  });

  describe('model_select event', () => {
    it('should be a no-op before session_start and track router vs non-router switches once initialized', async () => {
      routerExtension(mockPi);
      const mockCtx = buildMockCtx();

      mockPi.appendEntry.mockClear();
      await emit('model_select', mockCtx, {
        model: { provider: 'anthropic', id: 'claude-3-5-sonnet' },
      });
      expect(mockPi.appendEntry).not.toHaveBeenCalled();

      await emit('session_start', mockCtx);
      mockPi.appendEntry.mockClear();

      await emit('model_select', mockCtx, {
        model: { provider: 'anthropic', id: 'claude-3-5-sonnet' },
      });
      expect(mockPi.appendEntry).toHaveBeenCalledWith(
        'router-state',
        expect.objectContaining({
          enabled: false,
          lastNonRouterModel: 'anthropic/claude-3-5-sonnet',
        }),
      );

      await emit('model_select', mockCtx, {
        model: { provider: 'router', id: 'balanced' },
      });
      expect(mockCtx.ui.setStatus).toHaveBeenCalled();
    });
  });

  describe('thinking_level_select event', () => {
    it('should apply thinking overrides only when initialized, enabled, and active model matches profile', async () => {
      routerExtension(mockPi);
      const mockCtx = buildMockCtx();

      // Ignored before initialization
      await emit('thinking_level_select', mockCtx, { level: 'low' });
      expect(mockPi.appendEntry).not.toHaveBeenCalled();

      // Ignored when router is disabled (non-router model)
      mockCtx.model = { provider: 'openai', id: 'gpt-4o' };
      await emit('session_start', mockCtx);
      mockPi.appendEntry.mockClear();
      await emit('thinking_level_select', mockCtx, { level: 'medium' });
      expect(mockPi.appendEntry).not.toHaveBeenCalled();

      // Applied when router is enabled and ctx.model matches selected profile
      mockCtx.model = { provider: 'router', id: 'balanced' };
      await emit('session_start', mockCtx);
      mockPi.appendEntry.mockClear();
      await emit('thinking_level_select', mockCtx, { level: 'high' });
      expect(mockPi.appendEntry).toHaveBeenCalledWith(
        'router-state',
        expect.objectContaining({
          thinkingByProfile: {
            balanced: { high: 'high', medium: 'high', low: 'high' },
          },
        }),
      );

      // Ignored when ctx.model already switched away from active router profile
      mockPi.appendEntry.mockClear();
      mockCtx.model = { provider: 'anthropic', id: 'claude-3-5-sonnet' };
      await emit('thinking_level_select', mockCtx, { level: 'medium' });
      expect(mockPi.appendEntry).not.toHaveBeenCalled();
    });

    it('should ignore sync and delayed thinking_level_select echoes from setModel, model_select, and syncPiThinkingLevel', async () => {
      const mockCtx = buildMockCtx();

      // 1. Synchronous and delayed thinking_level_select inside pi.setModel via /router profile
      mockCtx.model = { provider: 'openai', id: 'gpt-4o' };
      mockPi.setModel = vi.fn(async () => {
        mockCtx.model = { provider: 'router', id: 'balanced' };
        await emit('thinking_level_select', mockCtx, { level: 'medium' });
        setTimeout(() => {
          void emit('thinking_level_select', mockCtx, { level: 'low' });
        }, 0);
        return true;
      });
      // 2. Delayed echo from syncPiThinkingLevel during routing (issue #29)
      mockPi.setThinkingLevel = vi.fn((level: ThinkingLevel) => {
        setTimeout(() => {
          void emit('thinking_level_select', mockCtx, { level });
        }, 0);
      });

      routerExtension(mockPi);
      await emit('session_start', mockCtx);
      const registeredRouterCmd = mockPi.registerCommand.mock.calls.find(
        ([name]) => name === 'router',
      )![1];
      await registeredRouterCmd.handler('profile balanced', mockCtx);
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(mockPi.appendEntry).toHaveBeenLastCalledWith(
        'router-state',
        expect.objectContaining({
          enabled: true,
          selectedProfile: 'balanced',
          thinkingByProfile: {},
        }),
      );

      // 3. Delayed echo emitted right after external model_select to router/balanced
      mockPi.appendEntry.mockClear();
      await emit('model_select', mockCtx, {
        model: { provider: 'router', id: 'balanced' },
      });
      await emit('thinking_level_select', mockCtx, { level: 'high' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(mockPi.appendEntry).not.toHaveBeenCalledWith(
        'router-state',
        expect.objectContaining({
          thinkingByProfile: {
            balanced: { high: 'high', medium: 'high', low: 'high' },
          },
        }),
      );

      // 4. Delayed echo from syncPiThinkingLevel during route()
      const vmDef = mockPi.registerVirtualModel.mock.lastCall?.[0];
      expect(vmDef).toBeDefined();
      mockPi.appendEntry.mockClear();

      await vmDef!.route(
        {
          model: createTestModel({ id: 'balanced', provider: 'router' }),
          thinkingLevel: 'high',
          reason: 'user',
          messages: [{ role: 'user', content: 'just reply yes', timestamp: 0 }],
        },
        mockCtx,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(mockPi.setThinkingLevel).toHaveBeenCalled();
      expect(mockPi.appendEntry).toHaveBeenLastCalledWith(
        'router-state',
        expect.objectContaining({ thinkingByProfile: {} }),
      );
    });
  });

  describe('restoreStateFromSession edge cases', () => {
    it('should treat ctx.model as source of truth, migrate legacy pinTier, never override non-router models, and warn on removed active profiles', async () => {
      routerExtension(mockPi);

      // 1. Fresh session with ctx.model already router/balanced skips setModel
      const freshCtx = buildMockCtx();
      await emit('session_start', freshCtx);
      expect(mockPi.setModel).not.toHaveBeenCalled();
      expect(mockPi.appendEntry).toHaveBeenCalledWith(
        'router-state',
        expect.objectContaining({
          enabled: true,
          selectedProfile: 'balanced',
          thinkingByProfile: {},
        }),
      );

      // 2. Resumed session with ctx.model = router/balanced restores saved state and migrates legacy pinTier
      const resumeRouterCtx = buildMockCtx();
      resumeRouterCtx.sessionManager.getBranch = () => [
        {
          type: 'custom',
          customType: 'router-state',
          data: {
            enabled: true,
            selectedProfile: 'balanced',
            pinTier: 'medium',
            pinByProfile: {},
            thinkingByProfile: {},
            debugEnabled: true,
            widgetEnabled: true,
            lastNonRouterModel: 'openai/gpt-4o',
            accumulatedCost: 0.012,
            timestamp: Date.now(),
          },
        },
      ];
      await emit('session_start', resumeRouterCtx);
      expect(mockPi.setModel).not.toHaveBeenCalled();
      expect(mockPi.appendEntry).toHaveBeenLastCalledWith(
        'router-state',
        expect.objectContaining({
          enabled: true,
          selectedProfile: 'balanced',
          lastNonRouterModel: 'openai/gpt-4o',
          pinByProfile: expect.objectContaining({ balanced: 'medium' }),
          accumulatedCost: 0.012,
        }),
      );

      // 3. SDK / CLI / forked session with explicit non-router ctx.model must NOT be overridden to router/*
      //    even when the branch contains router-state { enabled: true }
      const explicitNonRouterCtx = buildMockCtx();
      explicitNonRouterCtx.model = {
        provider: 'anthropic',
        id: 'claude-sonnet-5-5',
      };
      explicitNonRouterCtx.sessionManager.getBranch = () => [
        {
          type: 'custom',
          customType: 'router-state',
          data: {
            enabled: true,
            selectedProfile: 'balanced',
            pinTier: 'medium',
            pinByProfile: {},
            thinkingByProfile: { balanced: { high: 'xhigh' } },
            debugEnabled: true,
            widgetEnabled: true,
            lastNonRouterModel: 'openai/gpt-4o',
            accumulatedCost: 0.012,
            lastDecision: {
              profile: 'balanced',
              tier: 'high',
              phase: 'planning',
              targetProvider: 'openai',
              targetModelId: 'gpt-4o',
              targetLabel: 'openai/gpt-4o',
              reasoning: 'Planning',
              thinking: 'high',
              timestamp: Date.now(),
            },
            timestamp: Date.now(),
          },
        },
        // Unpersisted router-era assistant turn after snapshot still counts toward historical router spend
        {
          type: 'message',
          message: { role: 'assistant', usage: { cost: { total: 0.008 } } },
        },
      ];
      mockPi.setModel.mockClear();
      mockPi.setThinkingLevel.mockClear();
      await emit('session_start', explicitNonRouterCtx);
      expect(mockPi.setModel).not.toHaveBeenCalled();
      expect(mockPi.setThinkingLevel).not.toHaveBeenCalled();
      expect(mockPi.appendEntry).toHaveBeenLastCalledWith(
        'router-state',
        expect.objectContaining({
          enabled: false,
          selectedProfile: 'balanced',
          lastNonRouterModel: 'anthropic/claude-sonnet-5-5',
          pinByProfile: expect.objectContaining({ balanced: 'medium' }),
          thinkingByProfile: { balanced: { high: 'xhigh' } },
          accumulatedCost: expect.closeTo(0.02, 6),
        }),
      );
      expect(explicitNonRouterCtx.ui.setStatus).toHaveBeenLastCalledWith(
        'router',
        undefined,
      );

      // 4. Explicit switch to a different router profile on resume keeps active ctx.model profile
      //    and migrates legacy pinTier onto the saved profile rather than the new one
      mockProfiles = {
        ...DEFAULT_MOCK_PROFILES(),
        fast: { medium: { model: 'openai/gpt-4o-mini' } },
      };
      const switchedProfileCtx = buildMockCtx();
      switchedProfileCtx.model = { provider: 'router', id: 'fast' };
      switchedProfileCtx.sessionManager.getBranch = () => [
        {
          type: 'custom',
          customType: 'router-state',
          data: {
            enabled: true,
            selectedProfile: 'balanced',
            pinTier: 'low',
            pinByProfile: {},
            thinkingByProfile: {},
            timestamp: Date.now(),
          },
        },
      ];
      await emit('session_start', switchedProfileCtx);
      expect(mockPi.setModel).not.toHaveBeenCalled();
      expect(mockPi.appendEntry).toHaveBeenLastCalledWith(
        'router-state',
        expect.objectContaining({
          enabled: true,
          selectedProfile: 'fast',
          pinByProfile: { balanced: 'low' },
          lastNonRouterModel: undefined,
        }),
      );

      // 5. Resuming or /tree-navigating when tail router-state is already up-to-date skips duplicate appendEntry
      const persistedTail = JSON.parse(
        JSON.stringify(mockPi.appendEntry.mock.lastCall![1]),
      ) as unknown;
      switchedProfileCtx.sessionManager.getBranch = () => [
        {
          type: 'custom',
          customType: 'router-state',
          data: persistedTail,
        },
      ];
      mockPi.appendEntry.mockClear();
      await emit('session_start', switchedProfileCtx);
      await emit('session_tree', switchedProfileCtx);
      expect(mockPi.appendEntry).not.toHaveBeenCalled();

      // 6. Active router model whose profile was removed from config warns and disables router
      const removedProfileCtx = buildMockCtx();
      removedProfileCtx.model = { provider: 'router', id: 'removed' };
      await emit('session_start', removedProfileCtx);
      expect(mockPi.setModel).not.toHaveBeenCalled();
      expect(removedProfileCtx.ui.notify).toHaveBeenCalledWith(
        'Router profile "removed" is no longer configured.',
        'warning',
      );
      expect(mockPi.appendEntry).toHaveBeenLastCalledWith(
        'router-state',
        expect.objectContaining({
          enabled: false,
          selectedProfile: '',
          lastNonRouterModel: undefined,
        }),
      );

      // 7. Malformed / imported router-state values are sanitized instead of poisoning cost or pins
      const malformedCtx = buildMockCtx();
      malformedCtx.sessionManager.getBranch = () => [
        {
          type: 'custom',
          customType: 'router-state',
          data: {
            enabled: true,
            selectedProfile: 'balanced',
            pinByProfile: { balanced: 'toString' },
            thinkingByProfile: { balanced: 'corrupt' },
            accumulatedCost: -50,
            lastDecision: { tier: 'toString' },
            debugHistory: [{ tier: 'bad' }],
            timestamp: Date.now(),
          },
        },
      ];
      await emit('session_start', malformedCtx);
      expect(mockPi.appendEntry).toHaveBeenLastCalledWith(
        'router-state',
        expect.objectContaining({
          enabled: true,
          selectedProfile: 'balanced',
          pinByProfile: {},
          thinkingByProfile: {},
          accumulatedCost: 0,
          lastDecision: undefined,
          debugHistory: [],
        }),
      );
    });

    it('should restore thinking level from active profile override and ignore lastDecision from unrelated profiles', async () => {
      routerExtension(mockPi);

      // 1. Active profile has thinkingByProfile override newer than lastDecision.thinking,
      //    and later thinking_level_select mutations must not corrupt the historical branch entry.
      const savedThinkingByProfile = { balanced: { high: 'xhigh' as const } };
      const overrideCtx = buildMockCtx();
      overrideCtx.model = { provider: 'router', id: 'balanced' };
      overrideCtx.sessionManager.getBranch = () => [
        {
          type: 'custom',
          customType: 'router-state',
          data: {
            enabled: true,
            selectedProfile: 'balanced',
            thinkingByProfile: savedThinkingByProfile,
            lastDecision: {
              profile: 'balanced',
              tier: 'high',
              phase: 'planning',
              targetProvider: 'openai',
              targetModelId: 'gpt-4o',
              targetLabel: 'openai/gpt-4o',
              reasoning: 'Planning',
              thinking: 'high',
              timestamp: Date.now(),
            },
            timestamp: Date.now(),
          },
        },
      ];
      mockPi.setThinkingLevel.mockClear();
      await emit('session_start', overrideCtx);
      expect(mockPi.setThinkingLevel).toHaveBeenCalledWith('xhigh');

      // Wait for internal thinking echo release, then emit a user thinking change
      await new Promise((resolve) => setTimeout(resolve, 10));
      await emit('thinking_level_select', overrideCtx, { level: 'low' });
      expect(savedThinkingByProfile).toEqual({ balanced: { high: 'xhigh' } });

      // 2. lastDecision belongs to a different profile -> do NOT clobber Pi's thinking level
      const mismatchCtx = buildMockCtx();
      mismatchCtx.model = { provider: 'router', id: 'balanced' };
      mismatchCtx.sessionManager.getBranch = () => [
        {
          type: 'custom',
          customType: 'router-state',
          data: {
            enabled: true,
            selectedProfile: 'balanced',
            thinkingByProfile: {},
            lastDecision: {
              profile: 'deep',
              tier: 'high',
              phase: 'planning',
              targetProvider: 'anthropic',
              targetModelId: 'claude-opus-5-5',
              targetLabel: 'anthropic/claude-opus-5-5',
              reasoning: 'Deep planning',
              thinking: 'max',
              timestamp: Date.now(),
            },
            timestamp: Date.now(),
          },
        },
      ];
      mockPi.setThinkingLevel.mockClear();
      await emit('session_start', mismatchCtx);
      expect(mockPi.setThinkingLevel).not.toHaveBeenCalled();
    });
  });

  describe('lifecycle, cost accounting, and cooldown integration', () => {
    it('should deduplicate unchanged persistState snapshots, skip setModel on disabled turn_end, and guard ensureInitializedFromContext', async () => {
      routerExtension(mockPi);

      // First turn_start initializes registry/cwd; second with different cwd does not overwrite
      const mockCtx1 = buildMockCtx();
      mockCtx1.cwd = '/mock/cwd1';
      await emit('turn_start', mockCtx1);
      expect(mockCtx1.ui.setStatus).toHaveBeenCalled();

      const mockCtx2 = buildMockCtx();
      mockCtx2.cwd = '/mock/cwd2';
      await emit('turn_start', mockCtx2);
      expect(mockCtx2.ui.setStatus).not.toHaveBeenCalled();

      // Disabled turn_end updates status without calling setModel
      const disabledCtx = buildMockCtx();
      disabledCtx.model = { provider: 'openai', id: 'gpt-4o' };
      await emit('session_start', disabledCtx);
      mockPi.setModel.mockClear();
      disabledCtx.ui.setStatus.mockClear();
      await emit('turn_end', disabledCtx);
      expect(mockPi.setModel).not.toHaveBeenCalled();
      expect(disabledCtx.ui.setStatus).toHaveBeenCalled();

      // Consecutive identical turn_end calls deduplicate appendEntry
      const enabledCtx = buildMockCtx();
      await emit('session_start', enabledCtx);
      mockPi.appendEntry.mockClear();
      await emit('turn_end', enabledCtx);
      const callsAfterFirst = mockPi.appendEntry.mock.calls.length;
      await emit('turn_end', enabledCtx);
      expect(mockPi.appendEntry.mock.calls.length).toBe(callsAfterFirst);
    });

    it('should refresh virtual model registration on turn_start when dynamic models (e.g. llama.cpp) load after session_start', async () => {
      let dynamicModelState: 'unloaded' | 'text-only' | 'reasoning-vision' =
        'unloaded';
      routerExtension(mockPi);

      const mockCtx = buildMockCtx();
      mockCtx.modelRegistry.find = vi.fn(
        (provider: string, modelId: string) => {
          if (provider === 'openai' && modelId === 'gpt-4o') {
            if (dynamicModelState === 'unloaded') return undefined;
            if (dynamicModelState === 'text-only') {
              return createTestModel({
                provider,
                id: modelId,
                reasoning: false,
                input: ['text'],
              });
            }
            return createTestModel({
              provider,
              id: modelId,
              reasoning: true,
              input: ['text', 'image'],
            });
          }
          return createTestModel({
            provider,
            id: modelId,
            reasoning: false,
            input: ['text'],
          });
        },
      );

      await emit('session_start', mockCtx);
      // Before dynamic model loads, fall back to configured defaults instead of locking to 'off'
      expect(mockPi.registerVirtualModel).toHaveBeenLastCalledWith(
        expect.objectContaining({
          provider: 'router',
          id: 'balanced',
          thinkingLevels: ['off', 'low', 'medium', 'high'],
          input: ['text', 'image'],
        }),
      );

      mockPi.registerVirtualModel.mockClear();
      dynamicModelState = 'text-only';
      await emit('turn_start', mockCtx);
      expect(mockPi.registerVirtualModel).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'router',
          id: 'balanced',
          thinkingLevels: ['off'],
          input: ['text'],
        }),
      );

      mockPi.registerVirtualModel.mockClear();
      dynamicModelState = 'reasoning-vision';
      await emit('turn_start', mockCtx);
      expect(mockPi.registerVirtualModel).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'router',
          id: 'balanced',
          thinkingLevels: ['off', 'low', 'medium', 'high'],
          input: ['text', 'image'],
        }),
      );
    });

    it('should accumulate turn, compaction, branch_summary, and out-of-turn pi.appendUsage costs without leaking non-router spend', async () => {
      routerExtension(mockPi);
      const mockCtx = buildMockCtx();
      await emit('session_start', mockCtx);

      // 1. Assistant turn_end + third-party extension pi.appendUsage() (e.g. subagent) on branch
      const subagentUsage = {
        type: 'usage',
        usage: { cost: { total: 0.005 } },
      };
      mockCtx.sessionManager.getBranch = () => [subagentUsage];
      mockPi.appendEntry.mockClear();
      await emit('turn_end', mockCtx, {
        message: { role: 'assistant', usage: { cost: { total: 0.0042 } } },
      });
      expect(mockPi.appendEntry).toHaveBeenLastCalledWith(
        'router-state',
        expect.objectContaining({
          accumulatedCost: expect.closeTo(0.0092, 6),
        }),
      );

      // 2. Live compaction with preceding cache_warm UsageEntry does not bury cache_warm
      const cacheWarmUsage = {
        type: 'usage',
        usage: { cost: { total: 0.001 } },
      };
      const compactionEntry = {
        type: 'compaction',
        usage: { cost: { total: 0.003 } },
      };
      mockCtx.sessionManager.getBranch = () => [
        cacheWarmUsage,
        compactionEntry,
      ];
      mockPi.appendEntry.mockClear();
      await emit('session_compact', mockCtx, { compactionEntry });
      expect(mockPi.appendEntry).toHaveBeenLastCalledWith(
        'router-state',
        expect.objectContaining({
          accumulatedCost: expect.closeTo(0.0132, 6),
        }),
      );

      // 3. Non-router turns and non-router UsageEntry items must not leak after switching back to router
      mockCtx.model = { provider: 'openai', id: 'gpt-4o' };
      await emit('session_start', mockCtx);
      const nonRouterReply = {
        role: 'assistant' as const,
        content: [{ type: 'text' as const, text: 'hello' }],
        api: 'openai-completions',
        provider: 'openai',
        model: 'gpt-4o',
        usage: {
          input: 100,
          output: 20,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 120,
          cost: {
            input: 0.05,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0.05,
          },
        },
        stopReason: 'stop' as const,
        timestamp: Date.now(),
      };
      const nonRouterSubagentUsage = {
        type: 'usage',
        usage: { cost: { total: 0.03 } },
      };
      mockCtx.sessionManager.getBranch = () => [nonRouterSubagentUsage];
      await emit('turn_end', mockCtx, { message: nonRouterReply });

      mockCtx.model = { provider: 'router', id: 'balanced' };
      await emit('model_select', mockCtx, {
        model: { provider: 'router', id: 'balanced' },
      });

      const vmDef = mockPi.registerVirtualModel.mock.lastCall?.[0];
      mockPi.appendEntry.mockClear();
      await vmDef!.route(
        {
          model: createTestModel({ id: 'balanced', provider: 'router' }),
          thinkingLevel: 'medium',
          reason: 'user',
          messages: [
            { role: 'user', content: 'hi', timestamp: 0 },
            nonRouterReply,
            { role: 'user', content: 'next', timestamp: 1 },
          ],
        },
        mockCtx,
      );
      expect(mockPi.appendEntry).toHaveBeenLastCalledWith(
        'router-state',
        expect.objectContaining({ accumulatedCost: 0 }),
      );
    });

    it('should re-tally post-snapshot branch costs and attribute /tree branch_summary strictly by active model', async () => {
      routerExtension(mockPi);
      const mockCtx = buildMockCtx();
      await emit('session_start', mockCtx);

      // 1. In-session /tree to an earlier assistant entry re-tallies its cost cleanly
      const liveReply = {
        role: 'assistant' as const,
        usage: { cost: { total: 0.05 } },
      };
      await emit('turn_end', mockCtx, { message: liveReply });

      mockCtx.sessionManager.getBranch = () => [
        {
          type: 'custom',
          customType: 'router-state',
          data: {
            enabled: true,
            selectedProfile: 'balanced',
            accumulatedCost: 0.01,
            timestamp: Date.now(),
          },
        },
        {
          type: 'message',
          message: { role: 'user', content: 'hi', timestamp: 0 },
        },
        { type: 'message', message: liveReply },
      ];
      mockPi.appendEntry.mockClear();
      await emit('session_tree', mockCtx);
      expect(mockPi.appendEntry).toHaveBeenLastCalledWith(
        'router-state',
        expect.objectContaining({
          accumulatedCost: expect.closeTo(0.06, 6),
        }),
      );

      // Subsequent turn_end for already-counted liveReply must not double-count
      mockPi.appendEntry.mockClear();
      await emit('turn_end', mockCtx, { message: liveReply });
      expect(mockPi.appendEntry).not.toHaveBeenCalled();

      // 2. Empty root branch clears snapshot dedup and persists fresh state
      mockCtx.sessionManager.getBranch = () => [];
      mockPi.appendEntry.mockClear();
      await emit('session_tree', mockCtx);
      expect(mockPi.appendEntry).toHaveBeenCalledWith(
        'router-state',
        expect.objectContaining({
          enabled: true,
          selectedProfile: 'balanced',
          accumulatedCost: 0,
        }),
      );

      // 3. Root-level /tree branch_summary counted when active model is router, ignored when non-router
      const rootSummaryEntry = {
        type: 'branch_summary',
        usage: { cost: { total: 0.0045 } },
      };
      mockCtx.sessionManager.getBranch = () => [rootSummaryEntry];
      mockPi.appendEntry.mockClear();
      await emit('session_tree', mockCtx, { summaryEntry: rootSummaryEntry });
      expect(mockPi.appendEntry).toHaveBeenLastCalledWith(
        'router-state',
        expect.objectContaining({
          enabled: true,
          accumulatedCost: expect.closeTo(0.0045, 6),
        }),
      );

      // 4. Cross-boundary /tree onto saved enabled=false branch while active model is router/balanced
      const routerSummary = {
        type: 'branch_summary',
        usage: { cost: { total: 0.0033 } },
      };
      mockCtx.sessionManager.getBranch = () => [
        {
          type: 'custom',
          customType: 'router-state',
          data: {
            enabled: false,
            selectedProfile: 'balanced',
            accumulatedCost: 0.01,
            timestamp: Date.now(),
          },
        },
        {
          type: 'message',
          message: { role: 'assistant', usage: { cost: { total: 0.088 } } },
        },
        routerSummary,
      ];
      mockPi.appendEntry.mockClear();
      await emit('session_tree', mockCtx, { summaryEntry: routerSummary });
      expect(mockPi.appendEntry).toHaveBeenLastCalledWith(
        'router-state',
        expect.objectContaining({
          enabled: true,
          accumulatedCost: expect.closeTo(0.0133, 6),
        }),
      );

      // 5. Cross-boundary /tree onto saved enabled=true branch while active model is non-router
      mockCtx.model = { provider: 'openai', id: 'gpt-4o' };
      const nonRouterSummary = {
        type: 'branch_summary',
        usage: { cost: { total: 0.0099 } },
      };
      mockCtx.sessionManager.getBranch = () => [
        {
          type: 'custom',
          customType: 'router-state',
          data: {
            enabled: true,
            selectedProfile: 'balanced',
            accumulatedCost: 0.02,
            timestamp: Date.now(),
          },
        },
        nonRouterSummary,
      ];
      mockPi.appendEntry.mockClear();
      mockPi.setModel.mockClear();
      await emit('session_tree', mockCtx, { summaryEntry: nonRouterSummary });
      expect(mockPi.setModel).not.toHaveBeenCalled();
      expect(mockPi.appendEntry).toHaveBeenLastCalledWith(
        'router-state',
        expect.objectContaining({
          enabled: false,
          accumulatedCost: expect.closeTo(0.02, 6),
        }),
      );
    });

    it('should track rate-limit cooldowns via after_provider_response, preserve inFlightModelRef across direct compaction, and clear on recovery/agent_end', async () => {
      routerExtension(mockPi);
      const mockCtx = buildMockCtx();
      mockCtx.modelRegistry.find = vi.fn((provider: string, modelId: string) =>
        createTestModel({ provider, id: modelId }),
      );
      mockCtx.sessionManager.getBranch = () => [
        {
          type: 'custom',
          customType: 'router-state',
          data: {
            enabled: true,
            selectedProfile: 'balanced',
            widgetEnabled: true,
            timestamp: Date.now(),
          },
        },
      ];
      await emit('session_start', mockCtx);

      const vm = mockPi.registerVirtualModel.mock.calls.at(-1)![0];
      const routePlanning = () =>
        vm.route(
          {
            model: createTestModel({ provider: 'router', id: 'balanced' }),
            thinkingLevel: 'high',
            reason: 'user',
            messages: [
              {
                role: 'user',
                content: 'plan the architecture deeply',
                timestamp: Date.now(),
              },
            ],
          },
          mockCtx,
        );

      // 1. 429 sets cooldown; 200 clears cooldown
      expect((await routePlanning()).model.id).toBe('gpt-4o');
      mockCtx.ui.setWidget.mockClear();
      await emit('after_provider_response', mockCtx, {
        status: 429,
        headers: { 'retry-after': '60' },
      });
      expect(
        mockCtx.ui.setWidget.mock.calls
          .at(-1)?.[1]
          ?.some((line) => line.includes('Cooldowns: openai/gpt-4o')),
      ).toBe(true);

      mockCtx.ui.setWidget.mockClear();
      await emit('after_provider_response', mockCtx, {
        status: 200,
        headers: {},
      });
      expect(
        mockCtx.ui.setWidget.mock.calls
          .at(-1)?.[1]
          ?.some((line) => line.includes('Cooldowns:')),
      ).toBe(false);

      // 2. Successful turn_end clears cooldown even without HTTP 200 hook (e.g. Google SDK retry)
      await routePlanning();
      await emit('after_provider_response', mockCtx, {
        status: 429,
        headers: {},
      });
      mockCtx.ui.setWidget.mockClear();
      await emit('turn_end', mockCtx, {
        message: {
          role: 'assistant',
          provider: 'openai',
          model: 'gpt-4o',
          stopReason: 'stop',
        },
      });
      expect(
        mockCtx.ui.setWidget.mock.calls
          .at(-1)?.[1]
          ?.some((line) => line.includes('Cooldowns:')),
      ).toBe(false);

      // 3. Pre-request threshold auto-compaction (route(direct) + session_compact) preserves inFlightModelRef
      expect((await routePlanning()).model.id).toBe('gpt-4o');
      await vm.route(
        {
          model: createTestModel({ provider: 'router', id: 'balanced' }),
          thinkingLevel: 'medium',
          reason: 'direct',
          messages: [],
        },
        mockCtx,
      );
      await emit('session_compact', mockCtx, {
        compactionEntry: { type: 'compaction' },
      });

      mockCtx.ui.setWidget.mockClear();
      await emit('after_provider_response', mockCtx, {
        status: 429,
        headers: { 'retry-after': '45' },
      });
      expect(
        mockCtx.ui.setWidget.mock.calls
          .at(-1)?.[1]
          ?.some((line) => line.includes('Cooldowns: openai/gpt-4o (45s)')),
      ).toBe(true);

      // 4. agent_end clears stale inFlightModelRef
      await emit('agent_end', mockCtx);
      mockCtx.ui.setWidget.mockClear();
      await emit('after_provider_response', mockCtx, {
        status: 200,
        headers: {},
      });
      expect(mockCtx.ui.setWidget).not.toHaveBeenCalled();
    });

    it('should record classifier usage via pi.appendUsage without double-counting on subsequent turn_start branch sync', async () => {
      mockClassifierModel = { model: 'auto' };
      routerExtension(mockPi);

      const branch: CustomSessionEntry[] = [];
      mockPi.appendUsage = vi.fn((record: UsageRecord) => {
        branch.push({ type: 'usage', usage: record.usage });
      });

      const baseCtx = buildMockCtx();
      const mockCtx = {
        ...baseCtx,
        modelRegistry: {
          ...baseCtx.modelRegistry,
          find: vi.fn((provider: string, modelId: string) =>
            createTestModel({ provider, id: modelId }),
          ),
          getAvailableOfType: vi.fn().mockResolvedValue([
            {
              type: 'classifier' as const,
              id: 'jev-1.14',
              name: 'Jev 1.14',
              api: 'typesafe-system-one' as const,
              provider: 'opencode-go',
              baseUrl: 'https://opencode.ai/zen/go/v1',
              input: ['text', 'image'] as ('text' | 'image')[],
              contextWindow: 32768,
              cost: { input: 0.042, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ]),
          classify: vi.fn().mockResolvedValue({
            api: 'typesafe-system-one' as const,
            provider: 'opencode-go',
            model: 'jev-1.14',
            stopReason: 'stop' as const,
            timestamp: Date.now(),
            usage: {
              input: 300,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 301,
              cost: {
                input: 0.0005,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0.0005,
              },
            },
            answers: {
              tier: {
                type: 'choice' as const,
                choice: 'high',
                probabilities: { high: 0.9, medium: 0.08, low: 0.02 },
                confidence: 0.85,
              },
            },
          }),
        },
        sessionManager: {
          getBranch: () => branch,
          getSessionId: () => 'sess_usage_1',
        },
      };

      await emit('session_start', mockCtx);
      const vmDef = mockPi.registerVirtualModel.mock.lastCall![0];
      mockPi.appendEntry.mockClear();

      const route = await vmDef.route(
        {
          model: createTestModel({ provider: 'router', id: 'balanced' }),
          thinkingLevel: 'medium',
          reason: 'user',
          messages: [
            { role: 'user', content: 'analyze tradeoffs', timestamp: 1 },
          ],
        },
        mockCtx,
      );

      expect(route.model.id).toBe('gpt-4o');
      expect(mockPi.appendUsage).toHaveBeenCalledTimes(1);
      expect(mockPi.appendUsage).toHaveBeenCalledWith({
        kind: 'router-classifier',
        provider: 'opencode-go',
        model: 'jev-1.14',
        note: 'native',
        usage: expect.objectContaining({
          input: 300,
          output: 1,
          totalTokens: 301,
          cost: expect.objectContaining({ total: 0.0005 }),
        }),
      });
      expect(mockPi.appendEntry).toHaveBeenLastCalledWith(
        'router-state',
        expect.objectContaining({
          accumulatedCost: expect.closeTo(0.0005, 8),
        }),
      );

      mockPi.appendEntry.mockClear();
      await emit('turn_start', mockCtx);
      await emit('turn_end', mockCtx);
      expect(mockPi.appendEntry).not.toHaveBeenCalled();
    });

    it('should rewrite Pi 1.9.1 <model> system prompt section in context_with_system to the routed physical model and clear it on turn_end', async () => {
      routerExtension(mockPi);
      const mockCtx = buildMockCtx();
      mockCtx.modelRegistry.find = vi.fn((provider: string, modelId: string) =>
        createTestModel({
          provider,
          id: modelId,
          name:
            modelId === 'gpt-4o'
              ? 'GPT-4o'
              : modelId === 'gpt-4o-mini'
                ? 'GPT-4o Mini'
                : 'Router balanced',
        }),
      );

      await emit('session_start', mockCtx);
      const vmDef = mockPi.registerVirtualModel.mock.lastCall![0];

      const systemMsg: AgentMessage = {
        role: 'system',
        content: '',
        sections: {
          preamble: 'You are a coding assistant.',
          model:
            '<model>\nYou are powered by the model Router balanced (id: balanced, provider: router).\n</model>',
          cwd: '<cwd>\n/mock/cwd\n</cwd>',
        },
        timestamp: 1,
      };
      const userMsg: AgentMessage = {
        role: 'user',
        content: 'design the architecture',
        timestamp: 2,
      };

      // Before routing, context_with_system is a no-op
      expect(
        await emit('context_with_system', mockCtx, {
          messages: [systemMsg, userMsg],
        }),
      ).toBeUndefined();

      await emit('turn_start', mockCtx);
      await vmDef.route(
        {
          model: createTestModel({ provider: 'router', id: 'balanced' }),
          thinkingLevel: 'medium',
          reason: 'user',
          messages: [userMsg],
        },
        mockCtx,
      );

      const transformed = await emit('context_with_system', mockCtx, {
        messages: [systemMsg, userMsg],
      });
      expect(transformed).toBeDefined();
      const rewrittenHead = transformed!.messages![0];
      expect(rewrittenHead.role).toBe('system');
      if (rewrittenHead.role === 'system') {
        expect(rewrittenHead.sections?.model).toBe(
          '<model>\nYou are powered by the model GPT-4o (id: gpt-4o, provider: openai).\n</model>',
        );
      }

      // Non-router active model skips rewriting
      const nonRouterCtx = {
        ...mockCtx,
        model: { provider: 'openai', id: 'gpt-4o' },
      };
      expect(
        await emit('context_with_system', nonRouterCtx, {
          messages: [systemMsg, userMsg],
        }),
      ).toBeUndefined();

      // After turn_end clears inFlightModel, context_with_system becomes a no-op again
      await emit('turn_end', mockCtx);
      expect(
        await emit('context_with_system', mockCtx, {
          messages: [systemMsg, userMsg],
        }),
      ).toBeUndefined();
    });

    it('should not overwrite lastNonRouterModel when switchToRouterProfile fails via setModel', async () => {
      routerExtension(mockPi);
      const mockCtx = buildMockCtx();
      mockCtx.model = { provider: 'anthropic', id: 'claude-sonnet-5-5' };
      await emit('session_start', mockCtx);

      // Now try switching from a different non-router model when setModel rejects/returns false
      mockCtx.model = { provider: 'openai', id: 'gpt-6.2-sol' };
      mockPi.setModel.mockResolvedValueOnce(false);
      const registeredRouterCmd = mockPi.registerCommand.mock.calls.find(
        ([name]) => name === 'router',
      )![1];
      await registeredRouterCmd.handler('profile balanced', mockCtx);

      // lastNonRouterModel remains anthropic/claude-sonnet-5-5, not openai/gpt-6.2-sol
      mockCtx.ui.notify.mockClear();
      await registeredRouterCmd.handler('status', mockCtx);
      expect(mockCtx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining(
          'Last non-router model: anthropic/claude-sonnet-5-5',
        ),
        'info',
      );
    });

    it('should refresh virtual model registration on model_select when switching onto a router profile after catalog changes', async () => {
      routerExtension(mockPi);
      const mockCtx = buildMockCtx();
      mockCtx.model = { provider: 'openai', id: 'gpt-4o' };
      let catalogLoaded = false;
      mockCtx.modelRegistry.find = vi.fn(
        (provider: string, modelId: string) => {
          if (provider === 'router' && modelId === 'balanced') {
            return createTestModel({ provider: 'router', id: 'balanced' });
          }
          if (!catalogLoaded) return undefined;
          return createTestModel({
            provider,
            id: modelId,
            input: ['text'],
          });
        },
      );

      await emit('session_start', mockCtx);
      expect(mockPi.registerVirtualModel).toHaveBeenLastCalledWith(
        expect.objectContaining({
          provider: 'router',
          id: 'balanced',
          input: ['text', 'image'],
        }),
      );

      // Background catalog refresh completes after session_start; user selects router/balanced via /model
      catalogLoaded = true;
      mockPi.registerVirtualModel.mockClear();
      await emit('model_select', mockCtx, {
        model: { provider: 'router', id: 'balanced' },
      });

      expect(mockPi.registerVirtualModel).toHaveBeenCalledTimes(1);
      expect(mockPi.registerVirtualModel).toHaveBeenLastCalledWith(
        expect.objectContaining({
          provider: 'router',
          id: 'balanced',
          input: ['text'],
        }),
      );
    });

    it('should sync UI/state on /router reload profile removal/re-addition, clear state on unknown model_select, and unregister virtual models on reload shutdown', async () => {
      routerExtension(mockPi);
      const mockCtx = buildMockCtx();
      await emit('session_start', mockCtx);

      const registeredRouterCmd = mockPi.registerCommand.mock.calls.find(
        ([name]) => name === 'router',
      )![1];
      await registeredRouterCmd.handler('widget on', mockCtx);

      // 1. Active profile removed from config on /router reload -> warns, disables widget/status, persists state
      mockProfiles = {
        fast: { medium: { model: 'openai/gpt-4o-mini' } },
      };
      await registeredRouterCmd.handler('reload', mockCtx);
      expect(mockCtx.ui.notify).toHaveBeenCalledWith(
        'Router profile "balanced" is no longer configured.',
        'warning',
      );
      expect(mockCtx.ui.setStatus).toHaveBeenLastCalledWith(
        'router',
        undefined,
      );
      expect(mockCtx.ui.setWidget.mock.lastCall?.[1]).toContain(
        'Router: disabled',
      );
      expect(mockPi.appendEntry).toHaveBeenLastCalledWith(
        'router-state',
        expect.objectContaining({ enabled: false, selectedProfile: '' }),
      );

      // 2. Active profile re-added on /router reload -> restores active status, widget, and persisted state
      mockProfiles = {
        ...DEFAULT_MOCK_PROFILES(),
        fast: { medium: { model: 'openai/gpt-4o-mini' } },
      };
      await registeredRouterCmd.handler('reload', mockCtx);
      expect(mockCtx.ui.setStatus).toHaveBeenLastCalledWith(
        'router',
        '🚥 router:balanced -> waiting',
      );
      expect(mockCtx.ui.setWidget.mock.lastCall?.[1]).toContain(
        'Router: enabled',
      );
      expect(mockPi.appendEntry).toHaveBeenLastCalledWith(
        'router-state',
        expect.objectContaining({
          enabled: true,
          selectedProfile: 'balanced',
        }),
      );

      // 3. model_select onto an unconfigured router/* profile disables router and clears status
      await emit('model_select', mockCtx, {
        model: { provider: 'router', id: 'ghost' },
      });
      expect(mockCtx.ui.notify).toHaveBeenCalledWith(
        'Unknown router profile: ghost',
        'error',
      );
      expect(mockCtx.ui.setStatus).toHaveBeenLastCalledWith(
        'router',
        undefined,
      );
      expect(mockPi.appendEntry).toHaveBeenLastCalledWith(
        'router-state',
        expect.objectContaining({ enabled: false, selectedProfile: '' }),
      );

      // 4. session_shutdown only unregisters virtual models when reason === 'reload'
      mockPi.unregisterVirtualModel.mockClear();
      await emit('session_shutdown', mockCtx, { reason: 'quit' });
      expect(mockPi.unregisterVirtualModel).not.toHaveBeenCalled();

      await emit('session_shutdown', mockCtx, { reason: 'reload' });
      expect(mockPi.unregisterVirtualModel).toHaveBeenCalledWith(
        'router',
        'balanced',
      );
      expect(mockPi.unregisterVirtualModel).toHaveBeenCalledWith(
        'router',
        'fast',
      );
    });
  });
});
