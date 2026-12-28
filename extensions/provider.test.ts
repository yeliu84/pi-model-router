import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  registerRouterProvider,
  extractUncountedMessageCost,
  markMessageCostCounted,
  parseRetryAfterMs,
  applyProviderResponseCooldown,
  getActiveCooldownRemainingMs,
  renderSystemPromptModelSection,
  rewriteRoutedModelSection,
  isMidRunSteering,
  detectWarmCache,
  evaluateWarmCacheSwitchCost,
  supportsCacheSafeEffortChange,
  type RouterProviderState,
  type RouterProviderActions,
} from './provider';
import { normalizeConfig } from './config';
import type {
  Api,
  AssistantMessage,
  ClassifierApi,
  ClassifierModel,
  ClassifierResult,
  Model,
  ModelType,
  ModelTypeMap,
  SystemMessage,
  Usage,
  UserMessage,
} from '@earendil-works/pi-ai';
import type {
  AgentMessage,
  ThinkingLevel,
} from '@earendil-works/pi-agent-core';
import type {
  RouterConfig,
  RouterModelRegistry,
  RouterVirtualModelDefinition,
  RoutingDecision,
  VirtualRouterState,
  ModelRouteRequest,
  ModelCooldownEntry,
  CustomSessionEntry,
  UsageRecord,
} from './types';

const createTestModel = (overrides: Partial<Model<Api>> = {}): Model<Api> => ({
  id: 'gpt-4o',
  name: 'GPT-4o',
  api: 'openai-completions',
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  input: ['text', 'image'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 128000,
  maxTokens: 4096,
  ...overrides,
});

const createUsage = (totalCost = 0, input = 0, output = 0): Usage => ({
  input,
  output,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: input + output,
  cost: {
    input: totalCost,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: totalCost,
  },
});

const createUserMsg = (content: UserMessage['content']): UserMessage => ({
  role: 'user',
  content,
  timestamp: Date.now(),
});

const createAssistantMsg = (text: string, totalCost = 0): AssistantMessage => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  api: 'openai-completions',
  provider: 'openai',
  model: 'gpt-4o',
  usage: createUsage(totalCost),
  stopReason: 'stop',
  timestamp: Date.now(),
});

const createDecision = (
  overrides: Partial<RoutingDecision> = {},
): RoutingDecision => ({
  profile: 'balanced',
  tier: 'high',
  phase: 'planning',
  targetProvider: 'openai',
  targetModelId: 'gpt-4o',
  targetLabel: 'openai/gpt-4o',
  thinking: 'high',
  reasoning: 'Initial planning decision',
  timestamp: Date.now(),
  ...overrides,
});

const createMediumDecision = (
  overrides: Partial<RoutingDecision> = {},
): RoutingDecision =>
  createDecision({
    tier: 'medium',
    phase: 'implementation',
    targetProvider: 'openai',
    targetModelId: 'gpt-4o-mini',
    targetLabel: 'openai/gpt-4o-mini',
    thinking: 'medium',
    reasoning: 'Pinned medium',
    ...overrides,
  });

const createFailedAttempt = (
  provider: string,
  id: string,
  errorMessage: string,
  modelOverrides: Partial<Model<Api>> = {},
) => ({
  model: createTestModel({ provider, id, ...modelOverrides }),
  thinkingLevel: 'medium' as ThinkingLevel,
  message: {
    ...createAssistantMsg('', 0),
    provider,
    model: id,
    stopReason: 'error' as const,
    errorMessage,
  },
});

const createNativeClassifier = (
  overrides: Partial<ClassifierModel<ClassifierApi>> = {},
): ClassifierModel<ClassifierApi> => ({
  type: 'classifier',
  id: 'jev-latest',
  name: 'Jev Latest',
  api: 'typesafe-system-one',
  provider: 'typesafe',
  baseUrl: 'https://api.typesafe.ai',
  input: ['text'],
  contextWindow: 32000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  ...overrides,
});

const createClassifyResult = (
  choice: 'high' | 'medium' | 'low' | null,
  overrides: Partial<ClassifierResult> = {},
): ClassifierResult => ({
  api: 'typesafe-system-one',
  provider: 'typesafe',
  model: 'jev-latest',
  stopReason: choice ? 'stop' : 'error',
  timestamp: Date.now(),
  answers: choice
    ? {
        tier: {
          type: 'choice',
          choice,
          probabilities:
            choice === 'high'
              ? { high: 0.9, medium: 0.08, low: 0.02 }
              : choice === 'low'
                ? { high: 0.05, medium: 0.05, low: 0.9 }
                : { high: 0.1, medium: 0.8, low: 0.1 },
          confidence: 0.85,
        },
      }
    : {},
  ...overrides,
});

interface TestExtensionContext {
  modelRegistry?: RouterModelRegistry;
  sessionManager?: {
    getBranch: () => readonly CustomSessionEntry[];
    getSessionId?: () => string;
  };
}

interface TestProviderState extends RouterProviderState<TestExtensionContext> {
  currentConfig: RouterConfig;
  currentModelRegistry: RouterModelRegistry | undefined;
  lastExtensionContext: TestExtensionContext | undefined;
}

describe('provider.ts (virtual models)', () => {
  let registeredVirtualModels: Map<
    string,
    RouterVirtualModelDefinition<VirtualRouterState, TestExtensionContext>
  >;
  let unregisteredVirtualModels: Array<{ provider: string; id: string }>;
  let mockPi: {
    registerVirtualModel: (
      model: RouterVirtualModelDefinition<
        VirtualRouterState,
        TestExtensionContext
      >,
    ) => void;
    unregisterVirtualModel: (provider: string, id: string) => void;
  };
  let mockState: TestProviderState;
  let mockActions: RouterProviderActions<TestExtensionContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    registeredVirtualModels = new Map();
    unregisteredVirtualModels = [];

    mockPi = {
      registerVirtualModel: (definition) => {
        registeredVirtualModels.set(
          `${definition.provider}/${definition.id}`,
          definition,
        );
      },
      unregisterVirtualModel: (provider, id) => {
        unregisteredVirtualModels.push({ provider, id });
        registeredVirtualModels.delete(`${provider}/${id}`);
      },
    };

    const config: RouterConfig = {
      profiles: {
        balanced: {
          high: {
            model: 'openai/gpt-4o',
            thinking: 'high',
            resolvedContextWindow: 10000,
            resolvedThinkingLevels: ['low', 'medium', 'high'],
          },
          medium: {
            model: 'openai/gpt-4o-mini',
            thinking: 'medium',
            resolvedContextWindow: 5000,
            fallbacks: ['google/gemini-1.5-flash'],
            resolvedThinkingLevels: ['low', 'medium', 'high'],
          },
        },
      },
    };

    const mockRegistry: RouterModelRegistry = {
      find: (provider: string, modelId: string) => {
        if (provider === 'openai' || provider === 'google') {
          return createTestModel({
            provider,
            id: modelId,
            input: ['text', 'image'],
            reasoning: true,
            contextWindow: modelId === 'gpt-4o-mini' ? 5000 : 10000,
          });
        }
        return undefined;
      },
      hasConfiguredAuth: () => true,
    };

    mockState = {
      lastRegisteredModels: '',
      currentConfig: config,
      currentModelRegistry: mockRegistry,
      lastExtensionContext: {
        modelRegistry: mockRegistry,
      },
      selectedProfile: undefined,
      routerEnabled: false,
      lastDecision: undefined,
      thinkingByProfile: {},
      pinnedTierByProfile: {},
      accumulatedCost: 0,
    };

    mockActions = {
      persistState: vi.fn(),
      recordDebugDecision: vi.fn(),
      getThinkingOverride: vi.fn().mockReturnValue(undefined),
      updateStatus: vi.fn(),
      syncPiThinkingLevel: vi.fn(),
    };
  });

  const buildRequest = (
    overrides: Partial<ModelRouteRequest<VirtualRouterState>> = {},
  ): ModelRouteRequest<VirtualRouterState> => ({
    model: createTestModel({
      id: 'balanced',
      provider: 'router',
      api: 'pi-virtual' as Api,
    }),
    thinkingLevel: 'medium',
    reason: 'user',
    messages: [createUserMsg('hello')],
    ...overrides,
  });

  const registerBalancedVm = () => {
    registerRouterProvider(mockPi, mockState, mockActions);
    return registeredVirtualModels.get('router/balanced')!;
  };

  describe('registerRouterProvider', () => {
    it('should register each profile as a virtual model under router provider', () => {
      const vm = registerBalancedVm();

      expect(vm).toBeDefined();
      expect(vm.provider).toBe('router');
      expect(vm.id).toBe('balanced');
      expect(vm.name).toBe('Router balanced');
      expect(vm.thinkingLevels).toEqual(['off', 'low', 'medium', 'high']);
    });

    it('should register configured thinkingLevels on initial load before currentModelRegistry is bound', () => {
      mockState.currentModelRegistry = undefined;
      const vm = registerBalancedVm();

      expect(vm).toBeDefined();
      expect(vm.thinkingLevels).toEqual(['off', 'low', 'medium', 'high']);
    });

    it('should unregister removed profiles when config is reloaded', () => {
      mockState.currentConfig.profiles.cheap = {
        low: { model: 'openai/gpt-4o-mini' },
      };
      registerRouterProvider(mockPi, mockState, mockActions);
      expect(registeredVirtualModels.has('router/balanced')).toBe(true);
      expect(registeredVirtualModels.has('router/cheap')).toBe(true);

      delete mockState.currentConfig.profiles.cheap;
      registerRouterProvider(mockPi, mockState, mockActions);

      expect(unregisteredVirtualModels).toEqual([
        { provider: 'router', id: 'cheap' },
      ]);
      expect(registeredVirtualModels.has('router/cheap')).toBe(false);
    });

    it('should omit "off" from virtual model thinkingLevels when all tiers disallow it (e.g. gpt-6.2-astra / gpt-6.2-sol) and clamp up on route', async () => {
      const noOffThinkingMap: Model<Api>['thinkingLevelMap'] = {
        off: null,
        minimal: null,
        low: 'low',
        medium: 'medium',
        high: 'high',
        xhigh: 'xhigh',
      };
      mockState.currentConfig = {
        profiles: {
          balanced: {
            high: { model: 'openai/gpt-6.2-astra', thinking: 'high' },
            medium: { model: 'openai/gpt-6.2-sol', thinking: 'off' },
          },
        },
      };
      mockState.currentModelRegistry = {
        find: (provider: string, modelId: string) =>
          createTestModel({
            provider,
            id: modelId,
            reasoning: true,
            thinkingLevelMap: noOffThinkingMap,
          }),
        hasConfiguredAuth: () => true,
      };
      mockState.lastExtensionContext = {
        modelRegistry: mockState.currentModelRegistry,
      };

      const vm = registerBalancedVm();
      expect(vm.thinkingLevels).toEqual(['low', 'medium', 'high', 'xhigh']);

      const route = await vm.route(
        buildRequest({ messages: [createUserMsg('fix this bug')] }),
        mockState.lastExtensionContext,
      );
      expect(route.model.id).toBe('gpt-6.2-sol');
      expect(route.thinkingLevel).toBe('low');

      // When at least one tier allows 'off', the virtual model keeps 'off' selectable
      mockState.lastRegisteredModels = '';
      mockState.currentConfig.profiles.balanced.low = {
        model: 'openai/gpt-6-luna',
        thinking: 'off',
      };
      mockState.currentModelRegistry = {
        find: (provider: string, modelId: string) =>
          createTestModel({
            provider,
            id: modelId,
            reasoning: true,
            thinkingLevelMap:
              modelId === 'gpt-6-luna'
                ? {
                    off: 'none',
                    minimal: null,
                    low: 'low',
                    medium: 'medium',
                    high: 'high',
                  }
                : noOffThinkingMap,
          }),
        hasConfiguredAuth: () => true,
      };

      expect(registerBalancedVm().thinkingLevels).toEqual([
        'off',
        'low',
        'medium',
        'high',
        'xhigh',
      ]);
    });

    it('should update virtual model thinkingLevels and clamp routes when a llama.cpp model loads with Pi 1.10.0 chat_template_caps effort levels', async () => {
      let llamaLoaded = false;
      mockState.currentConfig.profiles.balanced = {
        high: { model: 'llama.cpp/Qwen3.8-35B', thinking: 'xhigh' },
        medium: { model: 'llama.cpp/Qwen3.8-35B', thinking: 'medium' },
        low: { model: 'llama.cpp/Qwen3.8-35B', thinking: 'low' },
      };
      mockState.currentModelRegistry = {
        find: (provider: string, modelId: string) =>
          provider === 'llama.cpp' && modelId === 'Qwen3.8-35B'
            ? createTestModel({
                provider,
                id: modelId,
                reasoning: llamaLoaded,
                ...(llamaLoaded
                  ? {
                      thinkingLevelMap: {
                        minimal: null,
                        low: 'low',
                        medium: 'medium',
                        high: null,
                        xhigh: 'xhigh',
                        max: null,
                      },
                    }
                  : {}),
              })
            : undefined,
        hasConfiguredAuth: () => true,
      };
      mockState.lastExtensionContext = {
        modelRegistry: mockState.currentModelRegistry,
      };

      expect(registerBalancedVm().thinkingLevels).toEqual(['off']);

      llamaLoaded = true;
      const vm = registerBalancedVm();
      expect(vm.thinkingLevels).toEqual(['off', 'low', 'medium', 'xhigh']);

      const xhighRoute = await vm.route(
        buildRequest({
          thinkingLevel: 'xhigh',
          messages: [createUserMsg('architect the subsystem')],
        }),
        mockState.lastExtensionContext,
      );
      expect(xhighRoute.thinkingLevel).toBe('xhigh');

      (
        mockActions.getThinkingOverride as ReturnType<typeof vi.fn>
      ).mockReturnValueOnce('high');
      const clampedRoute = await vm.route(
        buildRequest({
          thinkingLevel: 'high',
          messages: [createUserMsg('architect the subsystem again')],
        }),
        mockState.lastExtensionContext,
      );
      expect(clampedRoute.thinkingLevel).toBe('medium');
    });

    it('should route user requests and return physical model, clamped thinkingLevel, and branch state', async () => {
      const vm = registerBalancedVm();

      const route = await vm.route(
        buildRequest({
          messages: [
            createAssistantMsg('Previous turn', 0.0025),
            createUserMsg('fix this bug'),
          ],
        }),
        mockState.lastExtensionContext!,
      );

      expect(route.model.provider).toBe('openai');
      expect(route.model.id).toBe('gpt-4o-mini');
      expect(route.thinkingLevel).toBe('medium');
      expect(route.state?.tier).toBe('medium');
      expect(route.state?.phase).toBe('implementation');
      expect(mockState.selectedProfile).toBe('balanced');
      expect(mockState.routerEnabled).toBe(true);
      expect(mockState.accumulatedCost).toBe(0.0025);
      expect(mockActions.persistState).toHaveBeenCalled();
    });

    it('should route direct requests (e.g. compaction summaries) using active model without mutating session routing state', async () => {
      const vm = registerBalancedVm();

      // 1. Without active decision: falls back to medium tier default
      const defaultRoute = await vm.route(
        buildRequest({ reason: 'direct' }),
        mockState.lastExtensionContext!,
      );
      expect(defaultRoute.model.provider).toBe('openai');
      expect(defaultRoute.model.id).toBe('gpt-4o-mini');
      expect(defaultRoute.state).toBeUndefined();
      expect(mockState.lastDecision).toBeUndefined();
      expect(mockActions.recordDebugDecision).not.toHaveBeenCalled();

      // 2. With active high-tier decision: reuses the active model to preserve prompt cache
      mockState.lastDecision = createDecision({
        reasoning: 'Active planning turn',
      });
      const activeRoute = await vm.route(
        buildRequest({ reason: 'direct' }),
        mockState.lastExtensionContext!,
      );
      expect(activeRoute.model.provider).toBe('openai');
      expect(activeRoute.model.id).toBe('gpt-4o');
      expect(activeRoute.thinkingLevel).toBe('high');
      expect(activeRoute.state).toBeUndefined();
    });

    it('should preserve previous model on tool-result continuation across any provider', async () => {
      const vm = registerBalancedVm();
      mockState.lastDecision = createDecision();

      const route = await vm.route(
        buildRequest({
          reason: 'continuation',
          messages: [
            createUserMsg('plan the architecture'),
            {
              role: 'toolResult',
              toolCallId: 'c1',
              toolName: 'read',
              content: [{ type: 'text', text: 'file contents' }],
              isError: false,
              timestamp: Date.now(),
            },
          ],
        }),
        mockState.lastExtensionContext!,
      );

      expect(route.model.id).toBe('gpt-4o');
      expect(route.thinkingLevel).toBe('high');
      expect(mockState.lastDecision!.targetModelId).toBe('gpt-4o');
      expect(mockState.lastDecision!.reasoning).toContain(
        'Preserved openai/gpt-4o for tool-result continuation',
      );
    });

    it('should advance to fallback model on retry when primary model failed', async () => {
      const vm = registerBalancedVm();
      mockState.pinnedTierByProfile.balanced = 'medium';
      mockState.lastDecision = createMediumDecision();

      const route = await vm.route(
        buildRequest({
          reason: 'retry',
          failed: createFailedAttempt(
            'openai',
            'gpt-4o-mini',
            '429 Too Many Requests',
          ),
        }),
        mockState.lastExtensionContext!,
      );

      expect(route.model.provider).toBe('google');
      expect(route.model.id).toBe('gemini-1.5-flash');
      expect(mockState.lastDecision!.isFallback).toBe(true);
      expect(mockState.lastDecision!.reasoning).toContain(
        'Fallback to google/gemini-1.5-flash after openai/gpt-4o-mini failed (429 Too Many Requests)',
      );
    });

    it('should fall back immediately when primary model is missing from registry or lacks credentials', async () => {
      mockState.currentModelRegistry!.hasConfiguredAuth = (model: Model<Api>) =>
        model.id !== 'gpt-4o-mini';

      const vm = registerBalancedVm();
      mockState.pinnedTierByProfile.balanced = 'medium';

      const route = await vm.route(
        buildRequest(),
        mockState.lastExtensionContext!,
      );

      expect(route.model.provider).toBe('google');
      expect(route.model.id).toBe('gemini-1.5-flash');
      expect(mockState.lastDecision!.isFallback).toBe(true);
    });

    it('should force higher tier if current tier does not support image attachments', async () => {
      mockState.currentModelRegistry!.find = (
        provider: string,
        modelId: string,
      ) =>
        createTestModel({
          provider,
          id: modelId,
          input: modelId === 'gpt-4o' ? ['text', 'image'] : ['text'],
          reasoning: true,
        });

      const vm = registerBalancedVm();
      mockState.pinnedTierByProfile.balanced = 'medium';

      const route = await vm.route(
        buildRequest({
          messages: [
            createUserMsg([
              { type: 'image', mimeType: 'image/png', data: 'data' },
            ]),
          ],
        }),
        mockState.lastExtensionContext!,
      );

      expect(route.model.id).toBe('gpt-4o');
      expect(mockState.lastDecision!.tier).toBe('high');
      expect(mockState.lastDecision!.reasoning).toContain(
        'Forced high tier because the originally routed medium tier does not support image attachments',
      );
    });

    it('should throw when registry is unavailable', async () => {
      mockState.currentModelRegistry = undefined;
      mockState.lastExtensionContext = {};

      const vm = registerBalancedVm();

      await expect(
        vm.route(buildRequest(), mockState.lastExtensionContext),
      ).rejects.toThrow('unavailable');
      expect(mockActions.persistState).toHaveBeenCalled();
    });

    it('should throw when profile is unknown', async () => {
      const vm = registerBalancedVm();

      await expect(
        vm.route(
          buildRequest({
            model: createTestModel({ id: 'nonexistent', provider: 'router' }),
          }),
          mockState.lastExtensionContext!,
        ),
      ).rejects.toThrow('Unknown router profile');
    });

    it('should clamp thinkingLevel to off when target model does not support reasoning', async () => {
      mockState.currentModelRegistry!.find = (
        provider: string,
        modelId: string,
      ) => createTestModel({ provider, id: modelId, reasoning: false });

      const vm = registerBalancedVm();
      mockState.pinnedTierByProfile.balanced = 'high';

      const route = await vm.route(
        buildRequest({ thinkingLevel: 'high' as ThinkingLevel }),
        mockState.lastExtensionContext!,
      );

      expect(route.thinkingLevel).toBe('off');
    });

    it('should invoke native classifier when classifierModel is configured and accumulate classifier cost', async () => {
      mockState.currentConfig.classifierModel = { model: 'auto' };
      mockState.currentModelRegistry!.getAvailableOfType = vi
        .fn()
        .mockResolvedValue([createNativeClassifier()]);
      mockState.currentModelRegistry!.classify = vi
        .fn()
        .mockResolvedValue(
          createClassifyResult('high', { usage: createUsage(0.0003, 50, 1) }),
        );

      const vm = registerBalancedVm();
      const route = await vm.route(
        buildRequest(),
        mockState.lastExtensionContext!,
      );

      expect(route.model.id).toBe('gpt-4o');
      expect(mockState.lastDecision?.tier).toBe('high');
      expect(mockState.lastDecision?.isClassifier).toBe(true);
      expect(mockState.accumulatedCost).toBeCloseTo(0.0003);
    });

    it('should downgrade high tier to medium on continuation when session budget is exceeded', async () => {
      mockState.currentConfig.maxSessionBudget = 0.01;
      mockState.accumulatedCost = 0.02;

      const vm = registerBalancedVm();
      const route = await vm.route(
        buildRequest({
          reason: 'continuation',
          state: {
            phase: 'planning',
            tier: 'high',
            lastDecision: createDecision({ reasoning: 'Planning turn' }),
          },
        }),
        mockState.lastExtensionContext!,
      );

      expect(route.model.id).toBe('gpt-4o-mini');
      expect(mockState.lastDecision?.tier).toBe('medium');
      expect(mockState.lastDecision?.isBudgetForced).toBe(true);
    });

    it('should infer previous decision from request.previous when branch state is absent', async () => {
      const vm = registerBalancedVm();

      const directRoute = await vm.route(
        buildRequest({
          reason: 'direct',
          previous: {
            model: createTestModel({
              provider: 'openai',
              id: 'gpt-4o',
              reasoning: true,
            }),
            thinkingLevel: 'high',
          },
        }),
        mockState.lastExtensionContext!,
      );

      expect(directRoute.model.id).toBe('gpt-4o');
      expect(directRoute.thinkingLevel).toBe('high');
    });

    it('should rotate through multiple fallbacks in order on consecutive retries and preserve fallback across same-tier user turns', async () => {
      mockState.currentConfig.profiles.balanced.medium!.fallbacks = [
        'google/gemini-1.5-flash',
        'openai/gpt-4o-fallback-2',
      ];
      const vm = registerBalancedVm();

      const initialRoute = await vm.route(
        buildRequest({ messages: [createUserMsg('fix this bug')] }),
        mockState.lastExtensionContext!,
      );
      expect(initialRoute.model.id).toBe('gpt-4o-mini');

      const retry1 = await vm.route(
        buildRequest({
          reason: 'retry',
          state: initialRoute.state,
          failed: createFailedAttempt(
            'openai',
            'gpt-4o-mini',
            '429 Too Many Requests',
          ),
        }),
        mockState.lastExtensionContext!,
      );
      expect(retry1.model.provider).toBe('google');
      expect(retry1.model.id).toBe('gemini-1.5-flash');

      // Turn 2 user request on same tier (medium, unpinned) sticks to working fallback
      const turn2Route = await vm.route(
        buildRequest({
          reason: 'user',
          state: retry1.state,
          messages: [
            createUserMsg('fix this bug'),
            createAssistantMsg('fixed', 0.001),
            createUserMsg('also update the test'),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(turn2Route.model.provider).toBe('google');
      expect(turn2Route.model.id).toBe('gemini-1.5-flash');
      expect(mockState.lastDecision?.isFallback).toBe(true);
      expect(mockState.lastDecision?.reasoning).toContain(
        'Preserved fallback google/gemini-1.5-flash for medium tier.',
      );

      // Failing gemini-1.5-flash advances to 2nd fallback, NOT back to broken primary
      const retry2 = await vm.route(
        buildRequest({
          reason: 'retry',
          state: turn2Route.state,
          failed: createFailedAttempt(
            'google',
            'gemini-1.5-flash',
            '503 Service Unavailable',
          ),
        }),
        mockState.lastExtensionContext!,
      );
      expect(retry2.model.provider).toBe('openai');
      expect(retry2.model.id).toBe('gpt-4o-fallback-2');
    });

    it('should auto-pin on first turn when autoPinFirstTurnDecision is enabled and allow unpinning back to dynamic routing', async () => {
      mockState.currentConfig.autoPinFirstTurnDecision = true;
      mockState.currentConfig.profiles.balanced.low = {
        model: 'openai/gpt-4o-nano',
        thinking: 'low',
        resolvedContextWindow: 5000,
        resolvedThinkingLevels: ['low', 'medium', 'high'],
      };
      mockState.currentConfig.classifierModel = { model: 'auto' };
      const classifySpy = vi
        .fn()
        .mockResolvedValue(createClassifyResult('low'));
      mockState.currentModelRegistry!.getAvailableOfType = vi
        .fn()
        .mockResolvedValue([createNativeClassifier()]);
      mockState.currentModelRegistry!.classify = classifySpy;

      const vm = registerBalancedVm();

      // Turn 1: classifier selects low -> auto-pins balanced to low
      const turn1 = await vm.route(
        buildRequest({ messages: [createUserMsg('summarize this file')] }),
        mockState.lastExtensionContext!,
      );
      expect(turn1.model.id).toBe('gpt-4o-nano');
      expect(mockState.pinnedTierByProfile.balanced).toBe('low');
      expect(mockState.lastDecision?.reasoning).toContain(
        '(Auto-pinned to low tier from first turn.)',
      );
      expect(classifySpy).toHaveBeenCalledTimes(1);

      // Turn 2: stays pinned to low without invoking classifier again
      const turn2 = await vm.route(
        buildRequest({
          state: turn1.state,
          messages: [
            createUserMsg('summarize this file'),
            createAssistantMsg('summary'),
            createUserMsg(
              'design a comprehensive multi-region architecture migration plan',
            ),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(turn2.model.id).toBe('gpt-4o-nano');
      expect(mockState.pinnedTierByProfile.balanced).toBe('low');
      expect(classifySpy).toHaveBeenCalledTimes(1);

      // User unpins -> Turn 3 dynamically routes to high and does NOT re-auto-pin
      delete mockState.pinnedTierByProfile.balanced;
      classifySpy.mockResolvedValueOnce(createClassifyResult('high'));

      const turn3 = await vm.route(
        buildRequest({
          state: turn2.state,
          messages: [
            createUserMsg('summarize this file'),
            createAssistantMsg('summary'),
            createUserMsg(
              'design a comprehensive multi-region architecture migration plan',
            ),
            createAssistantMsg('draft'),
            createUserMsg('now analyze the deep architectural tradeoffs'),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(turn3.model.id).toBe('gpt-4o');
      expect(mockState.pinnedTierByProfile.balanced).toBeUndefined();
      expect(classifySpy).toHaveBeenCalledTimes(2);
    });

    it('should preserve request.state reference when VirtualRouterState does not change across continuations', async () => {
      const vm = registerBalancedVm();

      const turn1 = await vm.route(
        buildRequest({ messages: [createUserMsg('fix this bug')] }),
        mockState.lastExtensionContext!,
      );
      expect(turn1.state).toBeDefined();

      const cont1 = await vm.route(
        buildRequest({ reason: 'continuation', state: turn1.state }),
        mockState.lastExtensionContext!,
      );
      expect(cont1.state).toBeDefined();
      expect(cont1.state).not.toBe(turn1.state);

      // Subsequent continuation returns exact same state reference
      const cont2 = await vm.route(
        buildRequest({ reason: 'continuation', state: cont1.state }),
        mockState.lastExtensionContext!,
      );
      expect(cont2.state).toBe(cont1.state);
    });

    it('should omit "image" from virtual model input when all configured tier and fallback models are text-only', () => {
      mockState.currentModelRegistry = {
        find: (provider: string, modelId: string) =>
          createTestModel({
            provider,
            id: modelId,
            input: ['text'],
            reasoning: true,
          }),
        hasConfiguredAuth: () => true,
      };
      expect(registerBalancedVm().input).toEqual(['text']);

      // Once at least one fallback or tier supports image, virtual model re-registers with ['text', 'image']
      mockState.currentModelRegistry = {
        find: (provider: string, modelId: string) =>
          createTestModel({
            provider,
            id: modelId,
            input:
              modelId === 'gemini-1.5-flash' ? ['text', 'image'] : ['text'],
            reasoning: true,
          }),
        hasConfiguredAuth: () => true,
      };
      expect(registerBalancedVm().input).toEqual(['text', 'image']);
    });

    it('should fall down to a lower vision-capable tier when high tier is text-only and an image is attached', async () => {
      mockState.currentModelRegistry!.find = (
        provider: string,
        modelId: string,
      ) =>
        createTestModel({
          provider,
          id: modelId,
          input: modelId === 'gpt-4o-mini' ? ['text', 'image'] : ['text'],
          reasoning: true,
        });

      const vm = registerBalancedVm();
      mockState.pinnedTierByProfile.balanced = 'high';

      const route = await vm.route(
        buildRequest({
          messages: [
            createUserMsg([
              { type: 'image', mimeType: 'image/png', data: 'png' },
            ]),
          ],
        }),
        mockState.lastExtensionContext!,
      );

      expect(route.model.id).toBe('gpt-4o-mini');
      expect(mockState.lastDecision!.tier).toBe('medium');
    });

    it('should preserve active primary model on context-overflow or length recovery retries when compacted history fits', async () => {
      const vm = registerBalancedVm();
      mockState.pinnedTierByProfile.balanced = 'medium';
      mockState.lastDecision = createMediumDecision();

      const overflowError =
        "This model's maximum context length is 128000 tokens. However, your messages resulted in 135000 tokens. This exceeds the context window.";

      const compactedRetry = await vm.route(
        buildRequest({
          reason: 'retry',
          messages: [
            createUserMsg(
              'The conversation history before this point was compacted into the following summary:\n\n<summary>\nShort summary\n</summary>',
            ),
            createUserMsg('continue'),
          ],
          failed: createFailedAttempt('openai', 'gpt-4o-mini', overflowError, {
            contextWindow: 128000,
          }),
        }),
        mockState.lastExtensionContext!,
      );
      expect(compactedRetry.model.provider).toBe('openai');
      expect(compactedRetry.model.id).toBe('gpt-4o-mini');
      expect(mockState.lastDecision?.isFallback).toBeUndefined();
      expect(mockState.lastDecision?.reasoning).toContain(
        'Retrying openai/gpt-4o-mini after context compaction recovery.',
      );

      // If messages STILL exceed failedModel.contextWindow, rotate to larger-window fallback
      const uncompactedGiantRetry = await vm.route(
        buildRequest({
          reason: 'retry',
          messages: [createUserMsg('x'.repeat(2000))],
          failed: createFailedAttempt('openai', 'gpt-4o-mini', overflowError, {
            contextWindow: 100,
          }),
        }),
        mockState.lastExtensionContext!,
      );
      expect(uncompactedGiantRetry.model.provider).toBe('google');
      expect(uncompactedGiantRetry.model.id).toBe('gemini-1.5-flash');
      expect(mockState.lastDecision?.isFallback).toBe(true);
    });

    it('should route around rate-limited models during active Retry-After cooldowns on user and direct requests', async () => {
      mockState.modelCooldowns = new Map<string, ModelCooldownEntry>([
        ['openai/gpt-4o-mini', { until: Date.now() + 45_000, status: 429 }],
      ]);
      const vm = registerBalancedVm();

      const directRoute = await vm.route(
        buildRequest({ reason: 'direct' }),
        mockState.lastExtensionContext!,
      );
      expect(directRoute.model.provider).toBe('google');
      expect(directRoute.model.id).toBe('gemini-1.5-flash');

      const userRoute = await vm.route(
        buildRequest({ messages: [createUserMsg('fix this bug')] }),
        mockState.lastExtensionContext!,
      );
      expect(userRoute.model.provider).toBe('google');
      expect(userRoute.model.id).toBe('gemini-1.5-flash');
      expect(mockState.lastDecision?.isFallback).toBe(true);
      expect(mockState.lastDecision?.reasoning).toContain(
        'while openai/gpt-4o-mini is cooling down',
      );

      // Continuations must NOT switch models mid-turn due to a transient cooldown
      mockState.currentModelRegistry!.hasConfiguredAuth = () => true;
      const continuationRoute = await vm.route(
        buildRequest({
          reason: 'continuation',
          state: {
            phase: 'implementation',
            tier: 'medium',
            lastDecision: createMediumDecision({ reasoning: 'Initial turn' }),
          },
        }),
        mockState.lastExtensionContext!,
      );
      expect(continuationRoute.model.id).toBe('gpt-4o-mini');
      expect(mockState.lastDecision?.isFallback).toBeUndefined();

      // When fallback lacks credentials, uses primary as last resort without marking isFallback
      mockState.currentModelRegistry!.hasConfiguredAuth = (model: Model<Api>) =>
        model.provider !== 'google';
      const lastResortRoute = await vm.route(
        buildRequest({ messages: [createUserMsg('fix this bug')] }),
        mockState.lastExtensionContext!,
      );
      expect(lastResortRoute.model.id).toBe('gpt-4o-mini');
      expect(mockState.lastDecision?.isFallback).toBeUndefined();
    });

    it('should extract authoritative user prompt from sessionManager branch when custom_message follows user prompt', async () => {
      mockState.currentConfig.profiles.balanced.low = {
        model: 'openai/gpt-4o-nano',
        thinking: 'low',
      };
      const realUserMsg = createUserMsg('fast summary');
      const ctxWithBranch: TestExtensionContext = {
        modelRegistry: mockState.currentModelRegistry,
        sessionManager: {
          getSessionId: () => 'sess_abc',
          getBranch: () => [
            { type: 'message', message: realUserMsg },
            { type: 'custom_message', customType: 'plan-mode-context' },
          ],
        },
      };

      const vm = registerBalancedVm();
      const route = await vm.route(
        buildRequest({
          messages: [
            realUserMsg,
            createUserMsg(
              'think hard step by step\narchitecture\ndesign\ntradeoff\nmultiline injected instructions',
            ),
          ],
        }),
        ctxWithBranch,
      );

      expect(route.model.id).toBe('gpt-4o-nano');
      expect(mockState.lastDecision?.tier).toBe('low');
    });
  });

  describe('rate-limit cooldown helpers', () => {
    it('should parse Retry-After seconds, milliseconds, and HTTP dates and update/clear model cooldowns', () => {
      const now = 1_700_000_000_000;
      expect(parseRetryAfterMs({ 'Retry-After': '30' }, now)).toBe(30_000);
      expect(parseRetryAfterMs({ 'retry-after-ms': '2500' }, now)).toBe(2_500);
      expect(
        parseRetryAfterMs(
          { 'retry-after': new Date(now + 12_000).toUTCString() },
          now,
        ),
      ).toBe(12_000);
      expect(
        parseRetryAfterMs(
          { 'retry-after': new Date(now + 18_000).toISOString() },
          now,
        ),
      ).toBe(18_000);
      expect(parseRetryAfterMs({ 'retry-after': '999999' }, now)).toBe(900_000);

      const cooldowns = new Map<string, ModelCooldownEntry>();
      expect(
        applyProviderResponseCooldown(
          cooldowns,
          'openai/gpt-6.2-sol',
          429,
          { 'retry-after': '25' },
          now,
        ),
      ).toBe(true);
      expect(
        getActiveCooldownRemainingMs(cooldowns, 'openai/gpt-6.2-sol', now),
      ).toBe(25_000);

      // Headerless 429 applies default 15s cooldown; headerless 503 does not
      expect(
        applyProviderResponseCooldown(
          cooldowns,
          'google/gemini-4-argon',
          429,
          {},
          now,
        ),
      ).toBe(true);
      expect(
        getActiveCooldownRemainingMs(cooldowns, 'google/gemini-4-argon', now),
      ).toBe(15_000);
      expect(
        applyProviderResponseCooldown(
          cooldowns,
          'anthropic/claude-sonnet-5-5',
          503,
          {},
          now,
        ),
      ).toBe(false);

      // Subsequent 200 OK clears cooldown immediately
      expect(
        applyProviderResponseCooldown(
          cooldowns,
          'openai/gpt-6.2-sol',
          200,
          {},
          now + 1_000,
        ),
      ).toBe(true);
      expect(
        getActiveCooldownRemainingMs(
          cooldowns,
          'openai/gpt-6.2-sol',
          now + 1_000,
        ),
      ).toBe(0);
    });
  });

  describe('cost tracking helpers', () => {
    it('should count each assistant and toolResult message object only once, including turn_end events', () => {
      const msg = createAssistantMsg('resp', 0.012);
      expect(extractUncountedMessageCost(msg)).toBe(0.012);
      expect(extractUncountedMessageCost(msg)).toBe(0);

      const preCounted = createAssistantMsg('old', 0.05);
      markMessageCostCounted(preCounted);
      expect(extractUncountedMessageCost(preCounted)).toBe(0);

      const toolResultWithUsage = {
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'codemode',
        content: [{ type: 'text', text: 'classified' }],
        isError: false,
        usage: createUsage(0.004, 1000, 10),
        timestamp: Date.now(),
      };
      const turnEndMsg = createAssistantMsg('turn-end', 0.01);
      expect(
        extractUncountedMessageCost({
          message: turnEndMsg,
          toolResults: [toolResultWithUsage],
        }),
      ).toBeCloseTo(0.014);
      expect(extractUncountedMessageCost(turnEndMsg)).toBe(0);
      expect(extractUncountedMessageCost(toolResultWithUsage)).toBe(0);
    });

    it('should count compaction, branch_summary, and usage session entries once without double-counting', () => {
      const compactionEntry = {
        type: 'compaction',
        summary: 'Compacted history',
        usage: { cost: { total: 0.0035 } },
      };
      expect(
        extractUncountedMessageCost({
          type: 'session_compact',
          compactionEntry,
        }),
      ).toBeCloseTo(0.0035);
      expect(extractUncountedMessageCost(compactionEntry)).toBe(0);

      const summaryEntry = {
        type: 'branch_summary',
        summary: 'Summarized abandoned branch',
        usage: { cost: { total: 0.0025 } },
      };
      expect(
        extractUncountedMessageCost({ type: 'session_tree', summaryEntry }),
      ).toBeCloseTo(0.0025);
      expect(extractUncountedMessageCost(summaryEntry)).toBe(0);

      const usageEntry = {
        type: 'usage',
        kind: 'cache_warm',
        usage: { cost: { total: 0.0012 } },
      };
      expect(extractUncountedMessageCost(usageEntry)).toBeCloseTo(0.0012);
      expect(extractUncountedMessageCost(usageEntry)).toBe(0);

      const preCountedMessageEntry = {
        type: 'message',
        message: createAssistantMsg('already-saved', 0.02),
      };
      markMessageCostCounted(preCountedMessageEntry);
      expect(extractUncountedMessageCost(preCountedMessageEntry)).toBe(0);
      expect(extractUncountedMessageCost(preCountedMessageEntry.message)).toBe(
        0,
      );

      // Shallow-cloned projected messages share usage object and must not be double-counted
      const originalAssistant = createAssistantMsg('with secret', 0.045);
      expect(extractUncountedMessageCost(originalAssistant)).toBe(0.045);
      expect(
        extractUncountedMessageCost({
          ...originalAssistant,
          content: [{ type: 'text' as const, text: '[REDACTED]' }],
        }),
      ).toBe(0);
    });
  });

  describe('direct isolation, virtual target guard, abort handling, and reasoning unwrapping', () => {
    it('should not mutate inFlightModelRef on direct requests, reject virtual targets, abort cleanly during classification, and keep continuation state flat', async () => {
      // 1. Direct requests preserve existing inFlightModelRef
      mockState.inFlightModelRef = 'openai/gpt-4o';
      const vm = registerBalancedVm();

      const directRoute = await vm.route(
        buildRequest({ reason: 'direct' }),
        mockState.lastExtensionContext!,
      );
      expect(directRoute.model.id).toBe('gpt-4o-mini');
      expect(mockState.inFlightModelRef).toBe('openai/gpt-4o');

      // 2. Rejects virtual targets (api === 'pi-virtual') under non-router providers and falls back
      mockState.currentConfig.profiles.balanced.medium = {
        model: 'jev/auto',
        fallbacks: ['openai/gpt-4o-mini'],
      };
      const baseRegistry = mockState.currentModelRegistry!;
      mockState.currentModelRegistry = {
        ...baseRegistry,
        find: (provider: string, modelId: string) =>
          provider === 'jev' && modelId === 'auto'
            ? createTestModel({
                provider: 'jev',
                id: 'auto',
                api: 'pi-virtual' as Api,
              })
            : baseRegistry.find(provider, modelId),
      };
      mockState.lastExtensionContext = {
        modelRegistry: mockState.currentModelRegistry,
      };
      const fallbackFromVirtual = await vm.route(
        buildRequest({ messages: [createUserMsg('fix bug')] }),
        mockState.lastExtensionContext,
      );
      expect(fallbackFromVirtual.model.provider).toBe('openai');
      expect(fallbackFromVirtual.model.id).toBe('gpt-4o-mini');

      // Consecutive continuations after fallback produce identical state without nested "(Original: ...)"
      const cont1 = await vm.route(
        buildRequest({
          reason: 'continuation',
          state: fallbackFromVirtual.state,
        }),
        mockState.lastExtensionContext,
      );
      const cont2 = await vm.route(
        buildRequest({ reason: 'continuation', state: cont1.state }),
        mockState.lastExtensionContext,
      );
      expect(cont2.state).toBe(cont1.state);
      expect(cont2.state?.lastDecision.reasoning.match(/\(Original:/g)).toEqual(
        ['(Original:'],
      );

      // 3. Aborting during async classifier does not auto-pin first turn or update lastDecision
      const abortController = new AbortController();
      mockState.currentConfig.autoPinFirstTurnDecision = true;
      mockState.currentConfig.classifierModel = { model: 'auto' };
      delete mockState.pinnedTierByProfile.balanced;
      mockState.lastDecision = undefined;
      mockState.currentModelRegistry = {
        ...baseRegistry,
        getAvailableOfType: vi.fn().mockImplementation(async () => {
          abortController.abort(new Error('User pressed Escape'));
          return [];
        }),
        classify: vi.fn(),
      };
      mockState.lastExtensionContext = {
        modelRegistry: mockState.currentModelRegistry,
      };

      await expect(
        vm.route(
          buildRequest({
            signal: abortController.signal,
            messages: [createUserMsg('plan architecture')],
          }),
          mockState.lastExtensionContext,
        ),
      ).rejects.toThrow('User pressed Escape');
      expect(mockState.pinnedTierByProfile.balanced).toBeUndefined();
      expect(mockState.lastDecision).toBeUndefined();
    });

    it('should emit classifier usage via recordClassifierUsage without double-counting cost, including failed billed attempts', async () => {
      const recorded: UsageRecord[] = [];
      mockActions.recordClassifierUsage = vi.fn((record: UsageRecord) => {
        recorded.push(record);
        mockState.accumulatedCost += extractUncountedMessageCost({
          type: 'usage',
          usage: record.usage,
        });
      });

      mockState.currentConfig.classifierModel = { model: 'auto' };
      mockState.currentModelRegistry!.getAvailableOfType = vi
        .fn()
        .mockResolvedValue([
          createNativeClassifier({
            id: 'jev-1.14',
            name: 'Jev 1.14',
            provider: 'opencode-go',
            baseUrl: 'https://opencode.ai/zen/go/v1',
            input: ['text', 'image'],
            contextWindow: 32768,
            cost: { input: 0.042, output: 0, cacheRead: 0, cacheWrite: 0 },
          }),
        ]);
      // Classifier returns error after being billed -> router falls back to heuristics, still recording usage once
      mockState.currentModelRegistry!.classify = vi.fn().mockResolvedValue(
        createClassifyResult(null, {
          provider: 'opencode-go',
          model: 'jev-1.14',
          errorMessage: 'Malformed answers',
          usage: createUsage(0.0004, 200, 1),
        }),
      );

      const vm = registerBalancedVm();
      const route = await vm.route(
        buildRequest({ messages: [createUserMsg('fix this bug')] }),
        mockState.lastExtensionContext!,
      );

      expect(route.model.id).toBe('gpt-4o-mini');
      expect(mockActions.recordClassifierUsage).toHaveBeenCalledTimes(1);
      expect(recorded[0]).toMatchObject({
        kind: 'router-classifier',
        provider: 'opencode-go',
        model: 'jev-1.14',
        note: 'native',
      });
      expect(mockState.accumulatedCost).toBeCloseTo(0.0004, 8);

      // Non-finite usage cost must be ignored rather than corrupting accumulatedCost
      expect(
        extractUncountedMessageCost({
          type: 'usage',
          usage: { cost: { total: Number.POSITIVE_INFINITY } },
        }),
      ).toBe(0);

      // Classifier spend pushing accumulatedCost over maxSessionBudget immediately downgrades high -> medium
      mockState.currentConfig.maxSessionBudget = 0.001;
      mockState.accumulatedCost = 0.0008;
      mockState.currentModelRegistry!.classify = vi.fn().mockResolvedValue(
        createClassifyResult('high', {
          provider: 'opencode-go',
          model: 'jev-1.14',
          usage: createUsage(0.0003, 200, 1),
        }),
      );

      const budgetRoute = await vm.route(
        buildRequest({ messages: [createUserMsg('design the system')] }),
        mockState.lastExtensionContext!,
      );
      expect(budgetRoute.model.id).toBe('gpt-4o-mini');
      expect(mockState.lastDecision?.tier).toBe('medium');
      expect(mockState.lastDecision?.isBudgetForced).toBe(true);
      expect(mockState.accumulatedCost).toBeCloseTo(0.0011, 8);
    });

    it('should keep just-failed model behind cooled-down fallbacks on non-recovery retry, enforce mid-turn branch UsageEntry budget on continuation, and report intra-tier vision fallback cleanly', async () => {
      // 1. Non-recovery retry: primary failed (HTTP 500, no cooldown), fallback has an older cooldown.
      mockState.modelCooldowns = new Map<string, ModelCooldownEntry>([
        [
          'google/gemini-1.5-flash',
          { until: Date.now() + 30_000, status: 429 },
        ],
      ]);
      mockState.pinnedTierByProfile.balanced = 'medium';
      mockState.lastDecision = createMediumDecision();
      const vm = registerBalancedVm();

      const retryRoute = await vm.route(
        buildRequest({
          reason: 'retry',
          failed: createFailedAttempt(
            'openai',
            'gpt-4o-mini',
            '500 Internal Server Error',
          ),
        }),
        mockState.lastExtensionContext!,
      );
      expect(retryRoute.model.provider).toBe('google');
      expect(retryRoute.model.id).toBe('gemini-1.5-flash');

      // 2. Mid-turn pi.appendUsage() UsageEntry on branch triggers budget downgrade on continuation
      mockState.modelCooldowns.clear();
      delete mockState.pinnedTierByProfile.balanced;
      mockState.currentConfig.maxSessionBudget = 0.05;
      mockState.accumulatedCost = 0.01;
      const continuationCtx: TestExtensionContext = {
        modelRegistry: mockState.currentModelRegistry,
        sessionManager: {
          getBranch: () => [
            { type: 'usage', usage: { cost: { total: 0.045 } } },
          ],
        },
      };
      const contRoute = await vm.route(
        buildRequest({
          reason: 'continuation',
          state: {
            phase: 'planning',
            tier: 'high',
            lastDecision: createDecision({ reasoning: 'Initial planning' }),
          },
        }),
        continuationCtx,
      );
      expect(contRoute.model.id).toBe('gpt-4o-mini');
      expect(mockState.lastDecision?.tier).toBe('medium');
      expect(mockState.lastDecision?.isBudgetForced).toBe(true);
      expect(mockState.accumulatedCost).toBeCloseTo(0.055, 6);

      // 3. Intra-tier vision fallback reports accurate reasoning
      mockState.currentConfig.maxSessionBudget = undefined;
      mockState.lastDecision = undefined;
      mockState.pinnedTierByProfile.balanced = 'medium';
      mockState.currentModelRegistry!.find = (
        provider: string,
        modelId: string,
      ) =>
        createTestModel({
          provider,
          id: modelId,
          input: modelId === 'gemini-1.5-flash' ? ['text', 'image'] : ['text'],
          reasoning: true,
        });

      const visionRoute = await vm.route(
        buildRequest({
          messages: [
            createUserMsg([
              { type: 'image', mimeType: 'image/png', data: 'png' },
            ]),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(visionRoute.model.id).toBe('gemini-1.5-flash');
      expect(visionRoute.state?.lastDecision.reasoning).toContain(
        'because openai/gpt-4o-mini does not support image attachments',
      );
    });

    it('should not persist state on direct requests, report true small-context virtual limits, and handle Pi 1.9.0 google-ai-ultra thinking constraints', async () => {
      // 1. direct request never calls persistState
      const vm = registerBalancedVm();
      vi.mocked(mockActions.persistState).mockClear();
      const directRoute = await vm.route(
        buildRequest({ reason: 'direct', messages: [] }),
        mockState.lastExtensionContext!,
      );
      expect(directRoute.model.id).toBe('gpt-4o-mini');
      expect(mockActions.persistState).not.toHaveBeenCalled();

      // 2. Small-context profile (e.g. local llama.cpp) reports true max contextWindow/maxTokens instead of 128K/16K defaults
      mockState.currentConfig.profiles.local = {
        high: { model: 'llama.cpp/qwen-32k', thinking: 'high' },
        medium: { model: 'llama.cpp/qwen-16k', thinking: 'medium' },
      };
      mockState.currentModelRegistry!.find = (
        provider: string,
        modelId: string,
      ) =>
        provider === 'llama.cpp'
          ? createTestModel({
              provider,
              id: modelId,
              contextWindow: modelId === 'qwen-32k' ? 32_768 : 16_384,
              maxTokens: modelId === 'qwen-32k' ? 8_192 : 4_096,
              reasoning: true,
            })
          : createTestModel({ provider, id: modelId });

      registerRouterProvider(mockPi, mockState, mockActions);
      const localDef = registeredVirtualModels.get('router/local');
      expect(localDef?.contextWindow).toBe(32_768);
      expect(localDef?.maxTokens).toBe(8_192);

      // 3. Pi 1.9.0 google-ai-ultra profile omits 'off' and clamps 'off' requests to 'low'
      mockState.currentConfig.profiles.ultra = {
        high: {
          model: 'google-ai-ultra/gemini-4-hydrogen',
          thinking: 'high',
        },
        medium: {
          model: 'google-ai-ultra/gemini-4-carbon',
          thinking: 'off',
        },
      };
      mockState.currentModelRegistry!.find = (
        provider: string,
        modelId: string,
      ) =>
        provider === 'google-ai-ultra'
          ? createTestModel({
              provider,
              id: modelId,
              api: 'google-interactions',
              reasoning: true,
              thinkingLevelMap: {
                off: null,
                minimal: null,
                low: 'low',
                medium: 'medium',
                high: 'high',
                xhigh: modelId === 'gemini-4-hydrogen' ? 'xhigh' : null,
                max: null,
              },
            })
          : createTestModel({ provider, id: modelId });

      registerRouterProvider(mockPi, mockState, mockActions);
      const ultraDef = registeredVirtualModels.get('router/ultra');
      expect(ultraDef?.thinkingLevels).toEqual([
        'low',
        'medium',
        'high',
        'xhigh',
      ]);
      const ultraRoute = await ultraDef!.route(
        buildRequest({
          model: createTestModel({ id: 'ultra', provider: 'router' }),
          messages: [createUserMsg('implement helper')],
        }),
        mockState.lastExtensionContext!,
      );
      expect(ultraRoute.model.provider).toBe('google-ai-ultra');
      expect(ultraRoute.model.id).toBe('gemini-4-carbon');
      expect(ultraRoute.thinkingLevel).toBe('low');
    });

    it('should check vision model auth availability, preserve fallbacks when no vision model is available, and prefer lower vision tiers when budget is exceeded', async () => {
      mockState.currentConfig.profiles.balanced = {
        high: { model: 'openai/gpt-4o', thinking: 'high' },
        medium: {
          model: 'deepseek/text-only',
          thinking: 'medium',
          fallbacks: ['anthropic/unauthed-vision'],
        },
        low: { model: 'google/gemini-flash', thinking: 'low' },
      };
      mockState.currentModelRegistry!.find = (
        provider: string,
        modelId: string,
      ) =>
        createTestModel({
          provider,
          id: modelId,
          input: modelId === 'text-only' ? ['text'] : ['text', 'image'],
          reasoning: true,
        });
      mockState.currentModelRegistry!.hasConfiguredAuth = (model: Model<Api>) =>
        model.id !== 'unauthed-vision';

      const vm = registerBalancedVm();
      const imageMsg = createUserMsg([
        { type: 'text', text: 'design this architecture from the diagram' },
        { type: 'image', mimeType: 'image/png', data: 'png' },
      ]);

      // 1. Budget exceeded: high -> medium (no authed vision model) -> prefers low (authed vision) instead of re-escalating to high
      mockState.currentConfig.maxSessionBudget = 0.05;
      mockState.accumulatedCost = 0.1;
      const budgetVisionRoute = await vm.route(
        buildRequest({ messages: [imageMsg] }),
        mockState.lastExtensionContext!,
      );
      expect(budgetVisionRoute.model.provider).toBe('google');
      expect(budgetVisionRoute.model.id).toBe('gemini-flash');
      expect(budgetVisionRoute.state?.lastDecision.tier).toBe('low');
      expect(budgetVisionRoute.state?.lastDecision.isBudgetForced).toBe(true);

      // 2. Within budget: medium tier ignores unauthed vision fallback and escalates to high
      mockState.currentConfig.maxSessionBudget = undefined;
      mockState.accumulatedCost = 0;
      mockState.lastDecision = undefined;
      mockState.pinnedTierByProfile.balanced = 'medium';
      const authedEscalation = await vm.route(
        buildRequest({ messages: [imageMsg] }),
        mockState.lastExtensionContext!,
      );
      expect(authedEscalation.model.provider).toBe('openai');
      expect(authedEscalation.model.id).toBe('gpt-4o');
      expect(authedEscalation.state?.lastDecision.tier).toBe('high');

      // 3. When NO tier has an available vision model, preserve the tier's fallback chain instead of collapsing to unavailable primary
      mockState.currentConfig.profiles.balanced = {
        medium: {
          model: 'deepseek/unauthed-primary',
          thinking: 'medium',
          fallbacks: ['deepseek/authed-fallback'],
        },
      };
      mockState.currentModelRegistry!.find = (
        provider: string,
        modelId: string,
      ) =>
        createTestModel({
          provider,
          id: modelId,
          input: ['text'],
          reasoning: true,
        });
      mockState.currentModelRegistry!.hasConfiguredAuth = (model: Model<Api>) =>
        model.id === 'authed-fallback';

      mockState.lastDecision = undefined;
      const noVisionFallback = await vm.route(
        buildRequest({ messages: [imageMsg] }),
        mockState.lastExtensionContext!,
      );
      expect(noVisionFallback.model.id).toBe('authed-fallback');

      // 4. Primary vision model lacking credentials falls back to authed vision fallback with "was unavailable" reasoning
      mockState.currentConfig.profiles.balanced = {
        medium: {
          model: 'anthropic/unauthed-vision',
          thinking: 'medium',
          fallbacks: ['google/gemini-flash'],
        },
      };
      mockState.currentModelRegistry!.find = (
        provider: string,
        modelId: string,
      ) =>
        createTestModel({
          provider,
          id: modelId,
          input: ['text', 'image'],
          reasoning: true,
        });
      mockState.currentModelRegistry!.hasConfiguredAuth = (model: Model<Api>) =>
        model.id === 'gemini-flash';

      mockState.lastDecision = undefined;
      const unauthedPrimaryVision = await vm.route(
        buildRequest({ messages: [imageMsg] }),
        mockState.lastExtensionContext!,
      );
      expect(unauthedPrimaryVision.model.id).toBe('gemini-flash');
      expect(unauthedPrimaryVision.state?.lastDecision.reasoning).toContain(
        'because anthropic/unauthed-vision was unavailable',
      );
    });

    it('should fall back to tier and alias reasoning config when currentModelRegistry is bound but models are not yet in catalog', () => {
      mockState.currentConfig = normalizeConfig({
        models: {
          fast: { model: 'llama.cpp/qwen4-4b', reasoning: false },
        },
        profiles: {
          local: {
            high: { model: 'llama.cpp/qwen4-35b-a3b', thinking: 'high' },
          },
          nonReasoning: {
            low: { model: 'fast' },
          },
        },
      }).config;
      mockState.currentModelRegistry = {
        find: () => undefined,
        hasConfiguredAuth: () => true,
      };
      mockState.lastRegisteredModels = '';

      registerRouterProvider(mockPi, mockState, mockActions);

      expect(
        registeredVirtualModels.get('router/local')?.thinkingLevels,
      ).toEqual(['off', 'low', 'medium', 'high']);
      expect(
        registeredVirtualModels.get('router/nonReasoning')?.thinkingLevels,
      ).toEqual(['off']);
    });

    it('should fall back to summing component costs when legacy usage entries omit cost.total while honoring explicit zero totals', () => {
      const legacyAssistant = {
        role: 'assistant',
        usage: {
          cost: {
            input: 0.01,
            output: 0.025,
            cacheRead: 0.002,
            cacheWrite: 0.003,
          },
        },
      };
      expect(extractUncountedMessageCost(legacyAssistant)).toBeCloseTo(0.04, 8);
      expect(extractUncountedMessageCost(legacyAssistant)).toBe(0);

      const nonFiniteTotal = {
        type: 'usage',
        usage: {
          cost: {
            input: 0.005,
            output: 0.01,
            cacheRead: 0,
            cacheWrite: 0,
            total: Number.NaN,
          },
        },
      };
      expect(extractUncountedMessageCost(nonFiniteTotal)).toBeCloseTo(0.015, 8);

      const explicitZeroTotal = {
        type: 'usage',
        usage: {
          cost: {
            input: 0.5,
            output: 0.5,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0,
          },
        },
      };
      expect(extractUncountedMessageCost(explicitZeroTotal)).toBe(0);
    });

    it('should track inFlightModel across routed turns, preserve it across direct compaction calls, and clear it on routing errors', async () => {
      const vm = registerBalancedVm();
      const route = await vm.route(
        buildRequest({
          messages: [createUserMsg('architect the caching layer')],
        }),
        mockState.lastExtensionContext!,
      );
      expect(route.model.id).toBe('gpt-4o');
      expect(mockState.inFlightModel).toEqual({
        id: 'gpt-4o',
        name: 'GPT-4o',
        provider: 'openai',
      });

      // Direct compaction call must not overwrite inFlightModel
      await vm.route(
        buildRequest({
          reason: 'direct',
          messages: [createUserMsg('summarize conversation')],
        }),
        mockState.lastExtensionContext!,
      );
      expect(mockState.inFlightModel).toEqual({
        id: 'gpt-4o',
        name: 'GPT-4o',
        provider: 'openai',
      });

      // Already-aborted non-direct route clears stale inFlightModel / inFlightModelRef immediately
      const aborted = new AbortController();
      aborted.abort();
      await expect(
        vm.route(
          buildRequest({
            signal: aborted.signal,
            messages: [createUserMsg('aborted before routing')],
          }),
          mockState.lastExtensionContext!,
        ),
      ).rejects.toThrow();
      expect(mockState.inFlightModel).toBeUndefined();
      expect(mockState.inFlightModelRef).toBeUndefined();

      // Failing route also leaves inFlightModel / inFlightModelRef cleared
      mockState.currentModelRegistry!.hasConfiguredAuth = () => false;
      await expect(
        vm.route(
          buildRequest({
            messages: [createUserMsg('next request with no auth')],
          }),
          mockState.lastExtensionContext!,
        ),
      ).rejects.toThrow('No configured credentials');
      expect(mockState.inFlightModel).toBeUndefined();
      expect(mockState.inFlightModelRef).toBeUndefined();
    });
  });

  describe('Pi 1.9.1 system prompt <model> section rewriting', () => {
    const createSystemMsg = (
      sections?: SystemMessage['sections'],
      extra: Partial<SystemMessage> = {},
    ): SystemMessage => ({
      role: 'system',
      content: '',
      ...(sections ? { sections } : {}),
      timestamp: 1,
      ...extra,
    });

    it('should render Pi-compatible <model> sections when name differs from or equals id', () => {
      expect(
        renderSystemPromptModelSection({
          id: 'qwen/qwen4-35b-a3b',
          name: 'Qwen4 35B A3B',
          provider: 'openrouter',
        }),
      ).toBe(
        '<model>\nYou are powered by the model Qwen4 35B A3B (id: qwen/qwen4-35b-a3b, provider: openrouter).\n</model>',
      );
      expect(
        renderSystemPromptModelSection({
          id: 'qwen4-35b',
          name: 'qwen4-35b',
          provider: 'llama.cpp',
        }),
      ).toBe(
        '<model>\nYou are powered by the model qwen4-35b (provider: llama.cpp).\n</model>',
      );
    });

    it('should rewrite leading router virtual <model> section to the routed physical model while preserving section order', () => {
      const sys0 = createSystemMsg({
        preamble: 'You are a coding assistant.',
        model:
          '<model>\nYou are powered by the model Router auto (id: auto, provider: router).\n</model>',
        cwd: '<cwd>\n/repo\n</cwd>',
      });
      const user1 = createUserMsg('fix bug');
      const messages: AgentMessage[] = [sys0, user1];

      const rewritten = rewriteRoutedModelSection(messages, {
        id: 'qwen/qwen4-35b-a3b',
        name: 'Qwen4 35B A3B',
        provider: 'openrouter',
      });

      expect(rewritten).toBeDefined();
      expect(rewritten).toHaveLength(2);
      const updatedHead = rewritten![0] as SystemMessage;
      expect(Object.keys(updatedHead.sections!)).toEqual([
        'preamble',
        'model',
        'cwd',
      ]);
      expect(updatedHead.sections!.model).toBe(
        '<model>\nYou are powered by the model Qwen4 35B A3B (id: qwen/qwen4-35b-a3b, provider: openrouter).\n</model>',
      );
      // Original message object is not mutated
      expect(sys0.sections!.model).toContain('provider: router');
    });

    it('should leave non-router, custom, or missing <model> sections untouched', () => {
      const physicalMessages: AgentMessage[] = [
        createSystemMsg({
          preamble: 'You are a coding assistant.',
          model:
            '<model>\nYou are powered by the model Claude Opus 5.5 (id: claude-opus-5-5, provider: anthropic).\n</model>',
        }),
      ];
      expect(
        rewriteRoutedModelSection(physicalMessages, {
          id: 'gpt-6.2-sol',
          name: 'GPT-6.2 Sol',
          provider: 'openai',
        }),
      ).toBeUndefined();

      const customMessages: AgentMessage[] = [
        createSystemMsg({
          model: '<model>\nCustom identity override.\n</model>',
        }),
      ];
      expect(
        rewriteRoutedModelSection(customMessages, {
          id: 'gpt-6.2-sol',
          name: 'GPT-6.2 Sol',
          provider: 'openai',
        }),
      ).toBeUndefined();

      const noModelSection: AgentMessage[] = [
        createSystemMsg({ preamble: 'Base prompt' }),
      ];
      expect(
        rewriteRoutedModelSection(noModelSection, {
          id: 'gpt-6.2-sol',
          name: 'GPT-6.2 Sol',
          provider: 'openai',
        }),
      ).toBeUndefined();
    });

    it('should collapse consecutive virtual profile switches cleanly and keep non-empty tool patches', () => {
      const messages: AgentMessage[] = [
        createSystemMsg({
          preamble: 'Base',
          model:
            '<model>\nYou are powered by the model Router auto (id: auto, provider: router).\n</model>',
        }),
        createUserMsg('turn 1'),
        createSystemMsg({
          model:
            '<model>\nYou are powered by the model Router deep (id: deep, provider: router).\n</model>',
        }),
        createUserMsg('turn 2'),
        createSystemMsg(
          {
            model:
              '<model>\nYou are powered by the model Router cheap (id: cheap, provider: router).\n</model>',
            rules: '<rules>\n- Extra rule\n</rules>',
          },
          { toolsRemoved: [{ name: 'bash' }] },
        ),
      ];

      const rewritten = rewriteRoutedModelSection(messages, {
        id: 'claude-opus-5-5',
        name: 'Claude Opus 5.5',
        provider: 'anthropic',
      })!;

      // Empty virtual-only patch at index 2 is dropped; non-empty patch at index 4 keeps rules & toolsRemoved
      expect(rewritten).toHaveLength(4);
      expect((rewritten[0] as SystemMessage).sections!.model).toBe(
        '<model>\nYou are powered by the model Claude Opus 5.5 (id: claude-opus-5-5, provider: anthropic).\n</model>',
      );
      const keptPatch = rewritten[3] as SystemMessage;
      expect(keptPatch.sections).toEqual({
        rules: '<rules>\n- Extra rule\n</rules>',
      });
      expect(keptPatch.toolsRemoved).toEqual([{ name: 'bash' }]);
    });

    it('should omit redundant router patch when switching from a physical model to a router profile that selects the same physical model', () => {
      const sonnetSection =
        '<model>\nYou are powered by the model Claude Sonnet 5.5 (id: claude-sonnet-5-5, provider: anthropic).\n</model>';
      const messages: AgentMessage[] = [
        createSystemMsg({
          preamble: 'Base',
          model: sonnetSection,
        }),
        createUserMsg('turn 1'),
        createSystemMsg({
          model:
            '<model>\nYou are powered by the model Router auto (id: auto, provider: router).\n</model>',
        }),
        createUserMsg('turn 2'),
      ];

      // Same physical model: drops the empty virtual patch to keep prompt cache intact
      const sameModel = rewriteRoutedModelSection(messages, {
        id: 'claude-sonnet-5-5',
        name: 'Claude Sonnet 5.5',
        provider: 'anthropic',
      })!;
      expect(sameModel).toHaveLength(3);
      expect((sameModel[0] as SystemMessage).sections!.model).toBe(
        sonnetSection,
      );

      // Different physical model: keeps sys0 untouched and updates the mid-convo patch
      const differentModel = rewriteRoutedModelSection(messages, {
        id: 'gpt-6.2-sol',
        name: 'GPT-6.2 Sol',
        provider: 'openai',
      })!;
      expect(differentModel).toHaveLength(4);
      expect((differentModel[0] as SystemMessage).sections!.model).toBe(
        sonnetSection,
      );
      expect((differentModel[2] as SystemMessage).sections!.model).toBe(
        '<model>\nYou are powered by the model GPT-6.2 Sol (id: gpt-6.2-sol, provider: openai).\n</model>',
      );
    });

    it('should respect an explicit null model-section removal before a trailing virtual patch', () => {
      const messages: AgentMessage[] = [
        createSystemMsg({
          preamble: 'Base',
          model:
            '<model>\nYou are powered by the model Router auto (id: auto, provider: router).\n</model>',
        }),
        createSystemMsg({ model: null }),
        createSystemMsg({
          model:
            '<model>\nYou are powered by the model Router deep (id: deep, provider: router).\n</model>',
        }),
      ];

      const rewritten = rewriteRoutedModelSection(messages, {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        provider: 'google-ai-ultra',
      })!;

      expect(rewritten).toHaveLength(3);
      expect((rewritten[0] as SystemMessage).sections!.model).toContain(
        'Router auto',
      );
      expect((rewritten[1] as SystemMessage).sections!.model).toBeNull();
      expect((rewritten[2] as SystemMessage).sections!.model).toBe(
        '<model>\nYou are powered by the model Gemini 4 Neon (id: gemini-4-neon, provider: google-ai-ultra).\n</model>',
      );
    });
  });

  describe('cache-aware routing improvements', () => {
    const createPricedModel = (
      provider: string,
      id: string,
      cost: Model<Api>['cost'],
      extra: Partial<Model<Api>> = {},
    ): Model<Api> =>
      createTestModel({
        provider,
        id,
        cost,
        reasoning: true,
        contextWindow: 200_000,
        maxTokens: 16_384,
        ...extra,
      });

    const createRichAssistantMsg = (
      provider: string,
      model: string,
      usage: Partial<Usage>,
      timestamp = Date.now() - 30_000,
    ): AssistantMessage => ({
      role: 'assistant',
      content: [{ type: 'text', text: 'Done.' }],
      api: 'openai-completions',
      provider,
      model,
      usage: {
        input: 0,
        output: 800,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        ...usage,
      },
      stopReason: 'stop',
      timestamp,
    });

    it('should detect mid-run steering via trailing toolResult -> user messages without trapping post-reply follow-ups', async () => {
      const toolResult = {
        role: 'toolResult' as const,
        toolCallId: 'c1',
        toolName: 'read',
        content: [{ type: 'text' as const, text: 'file contents' }],
        isError: false,
        timestamp: Date.now(),
      };
      const assistantReply = createAssistantMsg('All done');
      const systemPatch: SystemMessage = {
        role: 'system',
        content: '',
        timestamp: Date.now(),
      };

      expect(
        isMidRunSteering([
          createUserMsg('plan'),
          toolResult,
          createUserMsg('also check line 42'),
        ]),
      ).toBe(true);
      expect(
        isMidRunSteering([
          createUserMsg('plan'),
          toolResult,
          systemPatch,
          createUserMsg('steer 1'),
          createUserMsg('steer 2'),
        ]),
      ).toBe(true);
      expect(
        isMidRunSteering([
          createUserMsg('plan'),
          toolResult,
          assistantReply,
          createUserMsg('now do something else'),
        ]),
      ).toBe(false);
      expect(isMidRunSteering([createUserMsg('fresh turn')])).toBe(false);

      // End-to-end: mid-run steering preserves warm high tier and skips classifier
      mockState.currentConfig.classifierModel = { model: 'auto' };
      const classifyFn = vi.fn().mockResolvedValue(createClassifyResult('low'));
      mockState.currentModelRegistry!.getAvailableOfType = vi
        .fn()
        .mockResolvedValue([createNativeClassifier()]);
      mockState.currentModelRegistry!.classify = classifyFn;
      mockState.lastDecision = createDecision();

      const vm = registerBalancedVm();
      const steerRoute = await vm.route(
        buildRequest({
          reason: 'user',
          messages: [
            createUserMsg('design the architecture'),
            toolResult,
            createUserMsg('wait, also check line 42'),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(steerRoute.model.id).toBe('gpt-4o');
      expect(classifyFn).not.toHaveBeenCalled();
      expect(mockState.lastDecision?.reasoning).toContain(
        'Preserved openai/gpt-4o for mid-run steering',
      );

      // Explicit low hint or custom rule overrides steering stickiness
      mockState.currentConfig.rules = [
        { matches: 'changelog', tier: 'low', reason: 'Changelog rule' },
      ];
      mockState.currentConfig.profiles.balanced.low = {
        model: 'openai/gpt-4o-nano',
        thinking: 'off',
      };
      const ruleSteerRoute = await vm.route(
        buildRequest({
          reason: 'user',
          messages: [
            createUserMsg('design the architecture'),
            toolResult,
            createUserMsg('write the changelog entry'),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(ruleSteerRoute.model.id).toBe('gpt-4o-nano');
      expect(mockState.lastDecision?.isRuleMatched).toBe(true);

      // Post-reply follow-up (after assistant reply) routes normally via classifier
      mockState.lastDecision = createDecision();
      const followUpRoute = await vm.route(
        buildRequest({
          reason: 'user',
          messages: [
            createUserMsg('design the architecture'),
            toolResult,
            assistantReply,
            createUserMsg('summarize the result'),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(classifyFn).toHaveBeenCalledTimes(1);
      expect(followUpRoute.model.id).toBe('gpt-4o-nano');
    });

    it('should detect warm caches accurately across explicit TTLs, 5m fallback, expiry, PI_CACHE_RETENTION=none, and post-compaction', () => {
      const now = 1_700_000_000_000;
      const claudeOpus = createPricedModel(
        'anthropic',
        'claude-fable-5-1',
        { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
        { promptCache: { short: 300, long: 3600 } },
      );
      const gpt4o = createPricedModel('openai', 'gpt-4o', {
        input: 2.5,
        output: 10,
        cacheRead: 1.25,
        cacheWrite: 0,
      });
      const registry: RouterModelRegistry = {
        find: (p, id) =>
          p === 'anthropic' && id === 'claude-fable-5-1'
            ? claudeOpus
            : p === 'openai' && id === 'gpt-4o'
              ? gpt4o
              : undefined,
      };

      const recentClaude = createRichAssistantMsg(
        'anthropic',
        'claude-fable-5-1',
        { cacheRead: 100_000, output: 1_000 },
        now - 60_000,
      );
      const warmClaude = detectWarmCache(
        [createUserMsg('hi'), recentClaude, createUserMsg('next')],
        undefined,
        'anthropic/claude-fable-5-1',
        registry,
        now,
      );
      expect(warmClaude?.prefixTokens).toBe(100_000);
      expect(warmClaude?.ttlMs).toBe(300_000);

      // 5m fallback for models without explicit promptCache metadata (e.g. OpenAI)
      const recentOpenai = createRichAssistantMsg(
        'openai',
        'gpt-4o',
        { input: 80_000, output: 600 },
        now - 120_000,
      );
      const warmOpenai = detectWarmCache(
        [createUserMsg('hi'), recentOpenai, createUserMsg('next')],
        undefined,
        'openai/gpt-4o',
        registry,
        now,
      );
      expect(warmOpenai?.prefixTokens).toBe(80_000);
      expect(warmOpenai?.ttlMs).toBe(300_000);

      // Expired cache returns undefined
      const expiredClaude = createRichAssistantMsg(
        'anthropic',
        'claude-fable-5-1',
        { cacheRead: 100_000 },
        now - 301_000,
      );
      expect(
        detectWarmCache(
          [createUserMsg('hi'), expiredClaude, createUserMsg('next')],
          undefined,
          'anthropic/claude-fable-5-1',
          registry,
          now,
        ),
      ).toBeUndefined();

      // Compaction or context_edit entry after last assistant message marks cache as cold
      const postCompactionBranch: CustomSessionEntry[] = [
        { type: 'message', message: recentClaude },
        { type: 'compaction' },
      ];
      expect(
        detectWarmCache(
          [createUserMsg('hi'), recentClaude, createUserMsg('next')],
          postCompactionBranch,
          'anthropic/claude-fable-5-1',
          registry,
          now,
        ),
      ).toBeUndefined();

      expect(
        detectWarmCache(
          [createUserMsg('hi'), recentClaude, createUserMsg('next')],
          [
            { type: 'message', message: recentClaude },
            { type: 'context_edit', targetId: 'msg-1', replacement: null },
          ],
          'anthropic/claude-fable-5-1',
          registry,
          now,
        ),
      ).toBeUndefined();

      // Write-billed provider reporting 0 cacheRead and 0 cacheWrite (below cache threshold) is NOT warm
      const uncachedClaude = createRichAssistantMsg(
        'anthropic',
        'claude-fable-5-1',
        { input: 900, cacheRead: 0, cacheWrite: 0 },
        now - 30_000,
      );
      expect(
        detectWarmCache(
          [createUserMsg('hi'), uncachedClaude, createUserMsg('next')],
          undefined,
          'anthropic/claude-fable-5-1',
          registry,
          now,
        ),
      ).toBeUndefined();

      // Assistant message AFTER compaction restores warm cache detection
      const freshPostCompactionBranch: CustomSessionEntry[] = [
        { type: 'compaction' },
        { type: 'message', message: recentClaude },
      ];
      expect(
        detectWarmCache(
          [createUserMsg('hi'), recentClaude, createUserMsg('next')],
          freshPostCompactionBranch,
          'anthropic/claude-fable-5-1',
          registry,
          now,
        ),
      ).toBeDefined();

      // Pi CacheWarmer `cache_warm` UsageEntry extends prompt-cache freshness (including responseModel alias)
      const servedClaude: AssistantMessage = {
        ...expiredClaude,
        responseModel: 'claude-fable-5.1',
      };
      expect(
        detectWarmCache(
          [createUserMsg('hi'), servedClaude, createUserMsg('next')],
          [
            { type: 'message', message: servedClaude },
            {
              type: 'usage',
              kind: 'cache_warm',
              provider: 'anthropic',
              model: 'claude-fable-5.1',
              timestamp: new Date(now - 60_000).toISOString(),
            },
          ],
          'anthropic/claude-fable-5-1',
          registry,
          now,
        )?.prefixTokens,
      ).toBe(100_000);

      // OpenAI GPT-6 (openai-responses with catalog cacheWrite > 0) uses silent caching under default short retention
      const gpt6Astra = createPricedModel(
        'openai',
        'gpt-6.3-astra',
        { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
        { api: 'openai-responses' },
      );
      const gpt6Registry: RouterModelRegistry = {
        find: (p, id) =>
          p === 'openai' && id === 'gpt-6.3-astra' ? gpt6Astra : undefined,
      };
      const turn1Astra = createRichAssistantMsg(
        'openai',
        'gpt-6.3-astra',
        { input: 50_000, cacheRead: 0, cacheWrite: 0, output: 800 },
        now - 30_000,
      );
      expect(
        detectWarmCache(
          [createUserMsg('plan'), turn1Astra, createUserMsg('next')],
          undefined,
          'openai/gpt-6.3-astra',
          gpt6Registry,
          now,
        )?.prefixTokens,
      ).toBe(50_000);
      // Sub-1024-token prompt is not treated as cached on silent-caching models
      const tinyAstra = createRichAssistantMsg(
        'openai',
        'gpt-6.3-astra',
        { input: 200, cacheRead: 0, cacheWrite: 0 },
        now - 10_000,
      );
      expect(
        detectWarmCache(
          [createUserMsg('hi'), tinyAstra, createUserMsg('next')],
          undefined,
          'openai/gpt-6.3-astra',
          gpt6Registry,
          now,
        ),
      ).toBeUndefined();

      // PI_CACHE_RETENTION=none disables warm cache detection
      const prevEnv = process.env.PI_CACHE_RETENTION;
      try {
        process.env.PI_CACHE_RETENTION = 'none';
        expect(
          detectWarmCache(
            [createUserMsg('hi'), recentClaude, createUserMsg('next')],
            undefined,
            'anthropic/claude-fable-5-1',
            registry,
            now,
          ),
        ).toBeUndefined();
      } finally {
        if (prevEnv === undefined) delete process.env.PI_CACHE_RETENTION;
        else process.env.PI_CACHE_RETENTION = prevEnv;
      }
    });

    it('should block money-losing warm-cache downgrades while allowing cost-effective switches, upgrades, explicit hints, and cold switches', async () => {
      const claudeOpus = createPricedModel(
        'anthropic',
        'claude-fable-5-1',
        { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
        { promptCache: { short: 300, long: 3600 } },
      );
      const claudeHaiku = createPricedModel(
        'anthropic',
        'claude-haiku-4-5',
        { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
        { promptCache: { short: 300, long: 3600 } },
      );
      const gpt4o = createPricedModel('openai', 'gpt-4o', {
        input: 2.5,
        output: 10,
        cacheRead: 1.25,
        cacheWrite: 0,
      });
      const gpt4oMini = createPricedModel('openai', 'gpt-4o-mini', {
        input: 0.15,
        output: 0.6,
        cacheRead: 0.075,
        cacheWrite: 0,
      });

      // Unit check: 100k warm Opus ($0.075 stay) vs Haiku cold rebuild ($0.130 switch) -> stay
      const opusEval = evaluateWarmCacheSwitchCost(
        {
          model: claudeOpus,
          modelRef: 'anthropic/claude-fable-5-1',
          prefixTokens: 100_000,
          lastOutputTokens: 1_000,
          ttlMs: 300_000,
        },
        claudeHaiku,
        200,
      );
      expect(opusEval.shouldStay).toBe(true);
      expect(opusEval.stayCost).toBeLessThan(opusEval.switchCost);

      // Unit check: 100k warm gpt-4o ($1.25/M cacheRead) vs gpt-4o-mini ($0.15/M input) -> switch IS cheaper
      const openaiEval = evaluateWarmCacheSwitchCost(
        {
          model: gpt4o,
          modelRef: 'openai/gpt-4o',
          prefixTokens: 100_000,
          lastOutputTokens: 1_000,
          ttlMs: 300_000,
        },
        gpt4oMini,
        200,
      );
      expect(openaiEval.shouldStay).toBe(false);

      // End-to-end route(): 100k warm Opus stays on Opus when heuristics propose low (summarize)
      const catalog: Record<string, Model<Api>> = {
        'anthropic/claude-fable-5-1': claudeOpus,
        'anthropic/claude-haiku-4-5': claudeHaiku,
      };
      mockState.currentModelRegistry = {
        find: (p, id) => catalog[`${p}/${id}`],
      };
      mockState.lastExtensionContext = {
        modelRegistry: mockState.currentModelRegistry,
      };
      mockState.currentConfig = normalizeConfig({
        profiles: {
          balanced: {
            high: { model: 'anthropic/claude-fable-5-1', thinking: 'high' },
            medium: { model: 'anthropic/claude-haiku-4-5', thinking: 'medium' },
            low: { model: 'anthropic/claude-haiku-4-5', thinking: 'low' },
          },
        },
      }).config;
      const opusPrevDecision: RoutingDecision = {
        profile: 'balanced',
        tier: 'high',
        phase: 'planning',
        targetProvider: 'anthropic',
        targetModelId: 'claude-fable-5-1',
        targetLabel: 'anthropic/claude-fable-5-1',
        reasoning: 'Initial planning',
        thinking: 'high',
        isRuleMatched: true,
        timestamp: Date.now() - 30_000,
      };
      const warmAssistant = createRichAssistantMsg(
        'anthropic',
        'claude-fable-5-1',
        { cacheRead: 100_000, output: 800 },
        Date.now() - 30_000,
      );

      const vm = registerBalancedVm();
      mockState.lastDecision = opusPrevDecision;
      const keptRoute = await vm.route(
        buildRequest({
          messages: [
            createUserMsg('design the cache strategy'),
            warmAssistant,
            createUserMsg('summarize what we decided'),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(keptRoute.model.id).toBe('claude-fable-5-1');
      expect(mockState.lastDecision?.tier).toBe('high');
      expect(mockState.lastDecision?.isRuleMatched).toBeUndefined();
      expect(mockState.lastDecision?.reasoning).toContain(
        'Kept warm anthropic/claude-fable-5-1 (100k cached;',
      );

      // Explicit low hint ("fast summary") bypasses cache-cost guard
      mockState.lastDecision = opusPrevDecision;
      const explicitLowRoute = await vm.route(
        buildRequest({
          messages: [
            createUserMsg('design the cache strategy'),
            warmAssistant,
            createUserMsg('fast summary'),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(explicitLowRoute.model.id).toBe('claude-haiku-4-5');

      // Cold cache (expired >5m) switches freely
      mockState.lastDecision = opusPrevDecision;
      const coldAssistant = createRichAssistantMsg(
        'anthropic',
        'claude-fable-5-1',
        { cacheRead: 100_000, output: 800 },
        Date.now() - 400_000,
      );
      const coldSwitchRoute = await vm.route(
        buildRequest({
          messages: [
            createUserMsg('design the cache strategy'),
            coldAssistant,
            createUserMsg('summarize what we decided'),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(coldSwitchRoute.model.id).toBe('claude-haiku-4-5');

      // Budget-exceeded downgrade bypasses warm-cache guard
      mockState.currentConfig.maxSessionBudget = 0.01;
      mockState.accumulatedCost = 0.02;
      mockState.lastDecision = opusPrevDecision;
      const budgetSwitchRoute = await vm.route(
        buildRequest({
          messages: [
            createUserMsg('design the cache strategy'),
            warmAssistant,
            createUserMsg('design another deep architecture'),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(budgetSwitchRoute.model.id).toBe('claude-haiku-4-5');
      expect(mockState.lastDecision?.isBudgetForced).toBe(true);
      mockState.currentConfig.maxSessionBudget = undefined;
      mockState.accumulatedCost = 0;

      // Cooled-down warm model is NOT kept by the cache-cost guard
      mockState.modelCooldowns = new Map([
        [
          'anthropic/claude-fable-5-1',
          { until: Date.now() + 60_000, status: 429 },
        ],
      ]);
      mockState.lastDecision = opusPrevDecision;
      const cooledDownSwitchRoute = await vm.route(
        buildRequest({
          messages: [
            createUserMsg('design the cache strategy'),
            warmAssistant,
            createUserMsg('summarize what we decided'),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(cooledDownSwitchRoute.model.id).toBe('claude-haiku-4-5');
      mockState.modelCooldowns = new Map();
    });

    it('should apply cross-tier fallback affinity on warm non-upgrades without blocking upgrades or budget downgrades', async () => {
      const claudeOpus = createPricedModel(
        'anthropic',
        'claude-fable-5-1',
        { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
        { promptCache: { short: 300, long: 3600 } },
      );
      const claudeSonnet = createPricedModel(
        'anthropic',
        'claude-sonnet-5-5',
        { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        { promptCache: { short: 300, long: 3600 } },
      );
      const gptSol = createPricedModel('openai-codex', 'gpt-6.2-sol', {
        input: 4,
        output: 20,
        cacheRead: 0.4,
        cacheWrite: 5,
      });

      const catalog: Record<string, Model<Api>> = {
        'anthropic/claude-fable-5-1': claudeOpus,
        'anthropic/claude-sonnet-5-5': claudeSonnet,
        'openai-codex/gpt-6.2-sol': gptSol,
      };
      mockState.currentModelRegistry = {
        find: (p, id) => catalog[`${p}/${id}`],
      };
      mockState.lastExtensionContext = {
        modelRegistry: mockState.currentModelRegistry,
      };
      mockState.currentConfig = normalizeConfig({
        profiles: {
          balanced: {
            high: {
              model: 'anthropic/claude-fable-5-1',
              thinking: 'high',
              fallbacks: ['openai-codex/gpt-6.2-sol'],
            },
            medium: {
              model: 'anthropic/claude-sonnet-5-5',
              thinking: 'medium',
              fallbacks: ['openai-codex/gpt-6.2-sol'],
            },
          },
        },
      }).config;

      const vm = registerBalancedVm();

      // 1. High fell back to gpt-6.2-sol (warm 80k cache); next turn routes to medium ->
      //    prefers warm fallback gpt-6.2-sol (also in medium.fallbacks) instead of rebuilding cache on sonnet!
      mockState.lastDecision = {
        profile: 'balanced',
        tier: 'high',
        phase: 'planning',
        targetProvider: 'openai-codex',
        targetModelId: 'gpt-6.2-sol',
        targetLabel: 'openai-codex/gpt-6.2-sol',
        reasoning: 'Fallback to gpt-6.2-sol',
        thinking: 'high',
        isFallback: true,
        timestamp: Date.now() - 30_000,
      };
      const warmSolReply = createRichAssistantMsg(
        'openai-codex',
        'gpt-6.2-sol',
        { cacheRead: 80_000, output: 800 },
        Date.now() - 30_000,
      );
      const affinityRoute = await vm.route(
        buildRequest({
          messages: [
            createUserMsg('design the API'),
            warmSolReply,
            createUserMsg('implement the changes now'),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(affinityRoute.model.id).toBe('gpt-6.2-sol');
      expect(mockState.lastDecision?.tier).toBe('medium');
      expect(mockState.lastDecision?.isFallback).toBe(true);

      // 2. Explicit pin to medium uses medium's primary rather than warm cross-tier fallback
      mockState.pinnedTierByProfile.balanced = 'medium';
      mockState.lastDecision = {
        profile: 'balanced',
        tier: 'high',
        phase: 'planning',
        targetProvider: 'openai-codex',
        targetModelId: 'gpt-6.2-sol',
        targetLabel: 'openai-codex/gpt-6.2-sol',
        reasoning: 'Fallback to gpt-6.2-sol',
        thinking: 'high',
        isFallback: true,
        timestamp: Date.now() - 30_000,
      };
      const pinnedMediumRoute = await vm.route(
        buildRequest({
          messages: [
            createUserMsg('design the API'),
            warmSolReply,
            createUserMsg('implement the changes now'),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(pinnedMediumRoute.model.id).toBe('claude-sonnet-5-5');
      delete mockState.pinnedTierByProfile.balanced;

      // 3. Upgrade (medium -> high) must NEVER stay stuck on medium's warm model even if listed in high.fallbacks
      mockState.lastDecision = {
        profile: 'balanced',
        tier: 'medium',
        phase: 'implementation',
        targetProvider: 'openai-codex',
        targetModelId: 'gpt-6.2-sol',
        targetLabel: 'openai-codex/gpt-6.2-sol',
        reasoning: 'Implementation on sol',
        thinking: 'medium',
        isFallback: true,
        timestamp: Date.now() - 30_000,
      };
      const upgradeRoute = await vm.route(
        buildRequest({
          messages: [
            createUserMsg('fix typo'),
            warmSolReply,
            createUserMsg('think hard about the distributed architecture'),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(upgradeRoute.model.id).toBe('claude-fable-5-1');
      expect(mockState.lastDecision?.tier).toBe('high');
      expect(mockState.lastDecision?.isFallback).toBeUndefined();

      // 4. Reloaded config removing the previously routed physical model must not stay stuck on it,
      //    and Turn 1 of a fresh agent run (activeRunTurns === 1) after a toolResult must run full routing
      mockState.currentConfig = normalizeConfig({
        profiles: {
          balanced: {
            high: {
              model: 'anthropic/claude-sonnet-5-5',
              thinking: 'medium',
            },
            medium: {
              model: 'anthropic/claude-sonnet-5-5',
              thinking: 'medium',
            },
          },
        },
      }).config;
      mockState.lastDecision = {
        profile: 'balanced',
        tier: 'high',
        phase: 'planning',
        targetProvider: 'anthropic',
        targetModelId: 'claude-fable-5-1',
        targetLabel: 'anthropic/claude-fable-5-1',
        reasoning: 'Old config model',
        thinking: 'high',
        timestamp: Date.now() - 10_000,
      };
      mockState.activeRunTurns = 1;
      const postReloadRoute = await vm.route(
        buildRequest({
          messages: [
            createUserMsg('run script'),
            {
              role: 'toolResult',
              toolCallId: 'c1',
              toolName: 'codemode',
              content: [{ type: 'text', text: 'exited' }],
              isError: false,
              timestamp: Date.now() - 5_000,
            },
            createUserMsg('design the new architecture'),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(postReloadRoute.model.id).toBe('claude-sonnet-5-5');
      expect(mockState.lastDecision?.thinking).toBe('medium');
      mockState.activeRunTurns = undefined;
    });

    it('should dial thinking down cache-safely on warm holds when supportsMidConvoEffort is enabled and skip hysteresis on shared-model profiles', async () => {
      const claudeMidEffort = createPricedModel(
        'anthropic',
        'claude-opus-5-5',
        { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
        {
          api: 'anthropic-messages',
          promptCache: { short: 300, long: 3600 },
          compat: {
            forceAdaptiveThinking: true,
            supportsMidConvoEffort: true,
          },
        },
      );
      const claudeLegacy = createPricedModel(
        'anthropic',
        'claude-opus-4-8',
        { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
        {
          api: 'anthropic-messages',
          promptCache: { short: 300, long: 3600 },
          compat: { forceAdaptiveThinking: true },
        },
      );
      const gptMidEffort = createPricedModel(
        'openai',
        'gpt-6.2-astra',
        { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
        {
          api: 'openai-responses',
          compat: { supportsMidConvoEffort: true },
        },
      );
      const claudeHaiku = createPricedModel(
        'anthropic',
        'claude-haiku-4-5',
        { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
        {
          api: 'anthropic-messages',
          promptCache: { short: 300, long: 3600 },
        },
      );

      // 1. Unit checks for supportsCacheSafeEffortChange across APIs and ChatGPT OAuth
      expect(supportsCacheSafeEffortChange(claudeMidEffort)).toBe(true);
      expect(supportsCacheSafeEffortChange(claudeLegacy)).toBe(false);
      expect(supportsCacheSafeEffortChange(gptMidEffort)).toBe(true);
      expect(
        supportsCacheSafeEffortChange(gptMidEffort, {
          isUsingOAuth: () => true,
        }),
      ).toBe(false);

      // 2. End-to-end warm-cache hold on Anthropic supportsMidConvoEffort:
      //    low tier wants thinking 'off', which clamps to 'low' on anthropic-messages
      //    so adaptive inline effort markers preserve the cached prefix!
      const catalog: Record<string, Model<Api>> = {
        'anthropic/claude-opus-5-5': claudeMidEffort,
        'anthropic/claude-haiku-4-5': claudeHaiku,
        'openai/gpt-6.2-astra': gptMidEffort,
      };
      let oauthActive = false;
      const classifyFn = vi.fn();
      const nativeJev: ClassifierModel<'typesafe-system-one'> = {
        type: 'classifier',
        id: 'jev-latest',
        name: 'Jev',
        api: 'typesafe-system-one',
        provider: 'typesafe',
        baseUrl: 'https://api.typesafe.ai',
        input: ['text'],
        contextWindow: 32_000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
      mockState.currentModelRegistry = {
        find: (p, id) => catalog[`${p}/${id}`],
        isUsingOAuth: () => oauthActive,
        findOfType: <TType extends ModelType>(
          type: TType,
        ): ModelTypeMap[TType] | undefined =>
          type === 'classifier'
            ? (nativeJev as ModelTypeMap[TType])
            : undefined,
        classify: classifyFn,
      };
      mockState.lastExtensionContext = {
        modelRegistry: mockState.currentModelRegistry,
      };
      mockState.currentConfig = normalizeConfig({
        profiles: {
          balanced: {
            high: { model: 'anthropic/claude-opus-5-5', thinking: 'high' },
            medium: { model: 'anthropic/claude-haiku-4-5', thinking: 'medium' },
            low: { model: 'anthropic/claude-haiku-4-5', thinking: 'off' },
          },
        },
      }).config;

      const vm = registerBalancedVm();
      const warmOpusReply = createRichAssistantMsg(
        'anthropic',
        'claude-opus-5-5',
        { cacheRead: 100_000, output: 800 },
        Date.now() - 20_000,
      );
      mockState.lastDecision = {
        profile: 'balanced',
        tier: 'high',
        phase: 'planning',
        targetProvider: 'anthropic',
        targetModelId: 'claude-opus-5-5',
        targetLabel: 'anthropic/claude-opus-5-5',
        reasoning: 'Initial planning',
        thinking: 'high',
        timestamp: Date.now() - 20_000,
      };

      const dialedRoute = await vm.route(
        buildRequest({
          messages: [
            createUserMsg('design the system'),
            warmOpusReply,
            createUserMsg('summarize what we decided'),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(dialedRoute.model.id).toBe('claude-opus-5-5');
      expect(dialedRoute.thinkingLevel).toBe('low');
      expect(mockState.lastDecision?.thinking).toBe('low');
      expect(mockState.lastDecision?.reasoning).toContain(
        'dialed thinking to low',
      );

      // Next high-complexity turn restores 'high' thinking
      const restoredHighRoute = await vm.route(
        buildRequest({
          messages: [
            createUserMsg('design the system'),
            warmOpusReply,
            createUserMsg('think hard about multi-region failover tradeoffs'),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(restoredHighRoute.model.id).toBe('claude-opus-5-5');
      expect(restoredHighRoute.thinkingLevel).toBe('high');

      // 3. OpenAI Responses under ChatGPT OAuth does NOT dial thinking down on warm holds
      mockState.currentConfig = normalizeConfig({
        profiles: {
          balanced: {
            high: { model: 'openai/gpt-6.2-astra', thinking: 'high' },
            medium: { model: 'anthropic/claude-haiku-4-5', thinking: 'medium' },
            low: { model: 'anthropic/claude-haiku-4-5', thinking: 'low' },
          },
        },
      }).config;
      const warmAstraReply = createRichAssistantMsg(
        'openai',
        'gpt-6.2-astra',
        { cacheRead: 100_000, output: 800 },
        Date.now() - 20_000,
      );
      const astraPrev: RoutingDecision = {
        profile: 'balanced',
        tier: 'high',
        phase: 'planning',
        targetProvider: 'openai',
        targetModelId: 'gpt-6.2-astra',
        targetLabel: 'openai/gpt-6.2-astra',
        reasoning: 'Initial planning',
        thinking: 'high',
        timestamp: Date.now() - 20_000,
      };

      oauthActive = false;
      mockState.lastDecision = astraPrev;
      const apiKeyAstraRoute = await vm.route(
        buildRequest({
          messages: [
            createUserMsg('design the system'),
            warmAstraReply,
            createUserMsg('summarize what we decided'),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(apiKeyAstraRoute.model.id).toBe('gpt-6.2-astra');
      expect(apiKeyAstraRoute.thinkingLevel).toBe('low');

      oauthActive = true;
      mockState.lastDecision = astraPrev;
      const oauthAstraRoute = await vm.route(
        buildRequest({
          messages: [
            createUserMsg('design the system'),
            warmAstraReply,
            createUserMsg('summarize what we decided'),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(oauthAstraRoute.model.id).toBe('gpt-6.2-astra');
      expect(oauthAstraRoute.thinkingLevel).toBe('high');
      oauthActive = false;

      // 4. Single-model Auto-Effort profile (all tiers share claude-opus-5-5 with supportsMidConvoEffort):
      //    downgrading tiers never loses the prompt cache, so warmCacheTokens hysteresis is skipped!
      mockState.currentConfig = normalizeConfig({
        classifierModel: 'typesafe/jev-latest',
        profiles: {
          balanced: {
            high: { model: 'anthropic/claude-opus-5-5', thinking: 'xhigh' },
            medium: { model: 'anthropic/claude-opus-5-5', thinking: 'medium' },
            low: { model: 'anthropic/claude-opus-5-5', thinking: 'low' },
          },
        },
      }).config;
      classifyFn.mockResolvedValueOnce({
        api: 'typesafe-system-one',
        provider: 'typesafe',
        model: 'jev-latest',
        stopReason: 'stop',
        timestamp: Date.now(),
        answers: {
          tier: {
            type: 'choice',
            choice: 'medium',
            probabilities: { high: 0.38, medium: 0.52, low: 0.1 },
            confidence: 0.45,
          },
        },
      } satisfies ClassifierResult);
      mockState.lastDecision = {
        profile: 'balanced',
        tier: 'high',
        phase: 'planning',
        targetProvider: 'anthropic',
        targetModelId: 'claude-opus-5-5',
        targetLabel: 'anthropic/claude-opus-5-5',
        reasoning: 'Initial planning',
        thinking: 'xhigh',
        timestamp: Date.now() - 20_000,
      };
      const sameModelRoute = await vm.route(
        buildRequest({
          messages: [
            createUserMsg('design the system'),
            warmOpusReply,
            createUserMsg('now implement step 1'),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(sameModelRoute.model.id).toBe('claude-opus-5-5');
      expect(mockState.lastDecision?.tier).toBe('medium');
      expect(sameModelRoute.thinkingLevel).toBe('medium');

      // When a lower tier on an Anthropic model that permits 'off' crosses high -> off,
      // warmCacheTokens hysteresis IS preserved because disabling thinking changes top-level thinking.type
      mockState.currentConfig = normalizeConfig({
        classifierModel: 'typesafe/jev-latest',
        profiles: {
          balanced: {
            high: { model: 'anthropic/claude-opus-5-5', thinking: 'xhigh' },
            medium: { model: 'anthropic/claude-opus-5-5', thinking: 'medium' },
            low: { model: 'anthropic/claude-opus-5-5', thinking: 'off' },
          },
        },
      }).config;
      classifyFn.mockResolvedValueOnce({
        api: 'typesafe-system-one',
        provider: 'typesafe',
        model: 'jev-latest',
        stopReason: 'stop',
        timestamp: Date.now(),
        answers: {
          tier: {
            type: 'choice',
            choice: 'medium',
            probabilities: { high: 0.38, medium: 0.52, low: 0.1 },
            confidence: 0.45,
          },
        },
      } satisfies ClassifierResult);
      mockState.lastDecision = {
        profile: 'balanced',
        tier: 'high',
        phase: 'planning',
        targetProvider: 'anthropic',
        targetModelId: 'claude-opus-5-5',
        targetLabel: 'anthropic/claude-opus-5-5',
        reasoning: 'Initial planning',
        thinking: 'xhigh',
        timestamp: Date.now() - 20_000,
      };
      const crossingOffRoute = await vm.route(
        buildRequest({
          messages: [
            createUserMsg('design the system'),
            warmOpusReply,
            createUserMsg('now implement step 1'),
          ],
        }),
        mockState.lastExtensionContext!,
      );
      expect(crossingOffRoute.model.id).toBe('claude-opus-5-5');
      expect(mockState.lastDecision?.tier).toBe('high');
    });

    it('should preserve Claude 5.6 on Pi 1.11.0 schema_enforcement_failed strict-tool fallback retry, and rotate if a subsequent attempt still fails', async () => {
      mockState.currentConfig = normalizeConfig({
        profiles: {
          balanced: {
            high: {
              model: 'anthropic/claude-opus-5-6',
              thinking: 'high',
              fallbacks: ['openai/gpt-6.3-astra'],
            },
          },
        },
      }).config;
      mockState.currentModelRegistry = {
        find: (provider, id) =>
          createTestModel({
            provider,
            id,
            api:
              provider === 'anthropic'
                ? 'anthropic-messages'
                : 'openai-responses',
            reasoning: true,
            contextWindow: 1_000_000,
          }),
        hasConfiguredAuth: () => true,
      };
      mockState.lastExtensionContext = {
        modelRegistry: mockState.currentModelRegistry,
      };

      const vm = registerBalancedVm();
      const firstRoute = await vm.route(
        buildRequest({
          messages: [createUserMsg('design the migration plan')],
        }),
        mockState.lastExtensionContext,
      );
      expect(firstRoute.model.id).toBe('claude-opus-5-6');

      // Attempt 1 fails with schema_enforcement_failed while hasPreferredStrictTools was true:
      // Pi 1.11.0 records anthropic_strict_tools_fallback and disables strict tools for the session.
      const strictToolsFailed = createFailedAttempt(
        'anthropic',
        'claude-opus-5-6',
        "Claude's output did not match a strict schema (schema_enforcement_failed); the request can be sent again",
      );
      strictToolsFailed.message.rawStopReason = 'schema_enforcement_failed';
      strictToolsFailed.message.diagnostics = [
        {
          type: 'anthropic_strict_tools_fallback',
          timestamp: Date.now(),
          details: { reason: 'schema_enforcement_failed' },
        },
      ];

      const selfHealingRetry = await vm.route(
        buildRequest({
          reason: 'retry',
          state: firstRoute.state,
          failed: strictToolsFailed,
          messages: [createUserMsg('design the migration plan')],
        }),
        mockState.lastExtensionContext,
      );
      expect(selfHealingRetry.model.provider).toBe('anthropic');
      expect(selfHealingRetry.model.id).toBe('claude-opus-5-6');
      expect(mockState.lastDecision?.isFallback).toBeUndefined();
      expect(mockState.lastDecision?.reasoning).toContain(
        'Retrying anthropic/claude-opus-5-6 with non-strict tools after strict schema enforcement failure.',
      );

      // If Attempt 2 still fails without anthropic_strict_tools_fallback, Attempt 3 rotates to fallback
      const unrecoverableStrictFailure = createFailedAttempt(
        'anthropic',
        'claude-opus-5-6',
        "Claude's output did not match a strict schema (schema_enforcement_failed); the request can be sent again",
      );
      const fallbackRetry = await vm.route(
        buildRequest({
          reason: 'retry',
          state: selfHealingRetry.state,
          failed: unrecoverableStrictFailure,
          messages: [createUserMsg('design the migration plan')],
        }),
        mockState.lastExtensionContext,
      );
      expect(fallbackRetry.model.provider).toBe('openai');
      expect(fallbackRetry.model.id).toBe('gpt-6.3-astra');
      expect(mockState.lastDecision?.isFallback).toBe(true);
    });

    it('should protect the off thinking cache boundary on openai-responses while allowing off on openai-codex-responses and handling off=null & explicit overrides', async () => {
      const openaiLuna = createPricedModel(
        'openai',
        'gpt-6-luna',
        { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
        {
          api: 'openai-responses',
          thinkingLevelMap: {
            off: 'none',
            minimal: null,
            low: 'low',
            medium: 'medium',
            high: 'high',
            xhigh: 'xhigh',
            max: 'max',
          },
          compat: { supportsMidConvoEffort: true },
        },
      );
      const codexLuna = createPricedModel(
        'openai-codex',
        'gpt-6-luna',
        { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
        {
          api: 'openai-codex-responses',
          thinkingLevelMap: {
            off: 'none',
            minimal: null,
            low: 'low',
            medium: 'medium',
            high: 'high',
            xhigh: 'xhigh',
            max: 'max',
          },
          compat: { supportsMidConvoEffort: true },
        },
      );
      const claudeOpus56 = createPricedModel(
        'anthropic',
        'claude-opus-5-6',
        { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
        {
          api: 'anthropic-messages',
          promptCache: { short: 300, long: 3600 },
          thinkingLevelMap: {
            off: null,
            minimal: null,
            low: 'low',
            medium: 'medium',
            high: 'high',
            xhigh: 'xhigh',
            max: 'max',
          },
          compat: {
            forceAdaptiveThinking: true,
            supportsMidConvoEffort: true,
          },
        },
      );
      const claudeOpus55 = createPricedModel(
        'anthropic',
        'claude-opus-5-5',
        { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
        {
          api: 'anthropic-messages',
          promptCache: { short: 300, long: 3600 },
          compat: {
            forceAdaptiveThinking: true,
            supportsMidConvoEffort: true,
          },
        },
      );
      const cheapAlt = createPricedModel(
        'anthropic',
        'claude-haiku-4-5',
        { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
        {
          api: 'anthropic-messages',
          promptCache: { short: 300, long: 3600 },
        },
      );

      const classifyFn = vi.fn();
      const nativeJev: ClassifierModel<'typesafe-system-one'> = {
        type: 'classifier',
        id: 'jev-latest',
        name: 'Jev',
        api: 'typesafe-system-one',
        provider: 'typesafe',
        baseUrl: 'https://api.typesafe.ai',
        input: ['text'],
        contextWindow: 32_000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };

      const catalog: Record<string, Model<Api>> = {
        'openai/gpt-6-luna': openaiLuna,
        'openai-codex/gpt-6-luna': codexLuna,
        'anthropic/claude-opus-5-6': claudeOpus56,
        'anthropic/claude-opus-5-5': claudeOpus55,
        'anthropic/claude-haiku-4-5': cheapAlt,
      };
      mockState.currentModelRegistry = {
        find: (p, id) => catalog[`${p}/${id}`],
        isUsingOAuth: () => false,
        findOfType: <TType extends ModelType>(
          type: TType,
        ): ModelTypeMap[TType] | undefined =>
          type === 'classifier'
            ? (nativeJev as ModelTypeMap[TType])
            : undefined,
        classify: classifyFn,
      };
      mockState.lastExtensionContext = {
        modelRegistry: mockState.currentModelRegistry,
      };

      // 1. Cross-model warm hold on openai-responses floors desired 'off' to 'low' so
      //    configuration_update items remain in-band, whereas openai-codex-responses allows 'off'.
      mockState.currentConfig = normalizeConfig({
        profiles: {
          balanced: {
            high: { model: 'openai/gpt-6-luna', thinking: 'high' },
            low: { model: 'anthropic/claude-haiku-4-5', thinking: 'off' },
          },
        },
      }).config;
      const vm = registerBalancedVm();
      const warmOpenaiReply = createRichAssistantMsg(
        'openai',
        'gpt-6-luna',
        { cacheRead: 100_000, output: 800 },
        Date.now() - 20_000,
      );
      mockState.lastDecision = {
        profile: 'balanced',
        tier: 'high',
        phase: 'planning',
        targetProvider: 'openai',
        targetModelId: 'gpt-6-luna',
        targetLabel: 'openai/gpt-6-luna',
        reasoning: 'Initial planning',
        thinking: 'high',
        timestamp: Date.now() - 20_000,
      };
      const openaiHoldRoute = await vm.route(
        buildRequest({
          messages: [
            createUserMsg('design the system'),
            warmOpenaiReply,
            createUserMsg('summarize what we decided'),
          ],
        }),
        mockState.lastExtensionContext,
      );
      expect(openaiHoldRoute.model.provider).toBe('openai');
      expect(openaiHoldRoute.thinkingLevel).toBe('low');

      mockState.currentConfig = normalizeConfig({
        profiles: {
          balanced: {
            high: { model: 'openai-codex/gpt-6-luna', thinking: 'high' },
            low: { model: 'anthropic/claude-haiku-4-5', thinking: 'off' },
          },
        },
      }).config;
      const warmCodexReply = createRichAssistantMsg(
        'openai-codex',
        'gpt-6-luna',
        { cacheRead: 100_000, output: 800 },
        Date.now() - 20_000,
      );
      mockState.lastDecision = {
        profile: 'balanced',
        tier: 'high',
        phase: 'planning',
        targetProvider: 'openai-codex',
        targetModelId: 'gpt-6-luna',
        targetLabel: 'openai-codex/gpt-6-luna',
        reasoning: 'Initial planning',
        thinking: 'high',
        timestamp: Date.now() - 20_000,
      };
      const codexHoldRoute = await vm.route(
        buildRequest({
          messages: [
            createUserMsg('design the system'),
            warmCodexReply,
            createUserMsg('summarize what we decided'),
          ],
        }),
        mockState.lastExtensionContext,
      );
      expect(codexHoldRoute.model.provider).toBe('openai-codex');
      expect(codexHoldRoute.thinkingLevel).toBe('off');

      // 2. Shared-model openai-responses profile with low: 'off' preserves warmCacheTokens hysteresis
      //    AND floors direct low-tier downgrades from 'off' to 'low' while the cache is warm
      mockState.currentConfig = normalizeConfig({
        classifierModel: 'typesafe/jev-latest',
        profiles: {
          balanced: {
            high: { model: 'openai/gpt-6-luna', thinking: 'high' },
            medium: { model: 'openai/gpt-6-luna', thinking: 'medium' },
            low: { model: 'openai/gpt-6-luna', thinking: 'off' },
          },
        },
      }).config;
      classifyFn.mockResolvedValueOnce({
        api: 'typesafe-system-one',
        provider: 'typesafe',
        model: 'jev-latest',
        stopReason: 'stop',
        timestamp: Date.now(),
        answers: {
          tier: {
            type: 'choice',
            choice: 'medium',
            probabilities: { high: 0.38, medium: 0.52, low: 0.1 },
            confidence: 0.45,
          },
        },
      } satisfies ClassifierResult);
      mockState.lastDecision = {
        profile: 'balanced',
        tier: 'high',
        phase: 'planning',
        targetProvider: 'openai',
        targetModelId: 'gpt-6-luna',
        targetLabel: 'openai/gpt-6-luna',
        reasoning: 'Initial planning',
        thinking: 'high',
        timestamp: Date.now() - 20_000,
      };
      const openaiHysteresisRoute = await vm.route(
        buildRequest({
          messages: [
            createUserMsg('design the system'),
            warmOpenaiReply,
            createUserMsg('now implement step 1'),
          ],
        }),
        mockState.lastExtensionContext,
      );
      expect(mockState.lastDecision?.tier).toBe('high');
      expect(openaiHysteresisRoute.thinkingLevel).toBe('high');

      // High-confidence low decision on shared openai/gpt-6-luna keeps tier 'low' but floors thinking to 'low'
      classifyFn.mockResolvedValueOnce({
        api: 'typesafe-system-one',
        provider: 'typesafe',
        model: 'jev-latest',
        stopReason: 'stop',
        timestamp: Date.now(),
        answers: {
          tier: {
            type: 'choice',
            choice: 'low',
            probabilities: { high: 0.05, medium: 0.1, low: 0.85 },
            confidence: 0.85,
          },
        },
      } satisfies ClassifierResult);
      const openaiSharedLowRoute = await vm.route(
        buildRequest({
          messages: [
            createUserMsg('design the system'),
            warmOpenaiReply,
            createUserMsg('summarize what we decided'),
          ],
        }),
        mockState.lastExtensionContext,
      );
      expect(mockState.lastDecision?.tier).toBe('low');
      expect(openaiSharedLowRoute.thinkingLevel).toBe('low');

      // 3. Claude 5.6 (thinkingLevelMap.off === null): a prior decision with thinking 'off'
      //    actually executed at 'low', so warm-cache holds still dial down cleanly to 'medium'
      mockState.currentConfig = normalizeConfig({
        profiles: {
          balanced: {
            high: { model: 'anthropic/claude-opus-5-6', thinking: 'xhigh' },
            medium: { model: 'anthropic/claude-haiku-4-5', thinking: 'medium' },
          },
        },
      }).config;
      const warmOpus56Reply = createRichAssistantMsg(
        'anthropic',
        'claude-opus-5-6',
        { cacheRead: 100_000, output: 800 },
        Date.now() - 20_000,
      );
      // Include a toolCall with undefined arguments to verify token estimation safety
      warmOpus56Reply.content.push({
        type: 'toolCall',
        id: 'tc-undef',
        name: 'noop',
        arguments: undefined as unknown as never,
      });
      mockState.lastDecision = {
        profile: 'balanced',
        tier: 'high',
        phase: 'planning',
        targetProvider: 'anthropic',
        targetModelId: 'claude-opus-5-6',
        targetLabel: 'anthropic/claude-opus-5-6',
        reasoning: 'Initial planning with cleared off override',
        thinking: 'off',
        timestamp: Date.now() - 20_000,
      };
      const opus56HoldRoute = await vm.route(
        buildRequest({
          previous: { model: claudeOpus56, thinkingLevel: 'low' },
          messages: [
            createUserMsg('design the system'),
            warmOpus56Reply,
            createUserMsg('implement the changes'),
          ],
        }),
        mockState.lastExtensionContext,
      );
      expect(opus56HoldRoute.model.id).toBe('claude-opus-5-6');
      expect(opus56HoldRoute.thinkingLevel).toBe('medium');

      // 4. Explicit '/router thinking off' override on warm claude-opus-5-5 invalidates its cache
      //    anyway, so the warm-cache guard must not block switching to cheaper claude-haiku-4-5
      mockState.currentConfig = normalizeConfig({
        profiles: {
          balanced: {
            high: { model: 'anthropic/claude-opus-5-5', thinking: 'high' },
            low: { model: 'anthropic/claude-haiku-4-5', thinking: 'off' },
          },
        },
      }).config;
      mockState.thinkingByProfile.balanced = { high: 'off', low: 'off' };
      vi.mocked(mockActions.getThinkingOverride).mockImplementation(
        (p, t) => mockState.thinkingByProfile[p]?.[t],
      );
      const warmOpus55Reply = createRichAssistantMsg(
        'anthropic',
        'claude-opus-5-5',
        { cacheRead: 100_000, output: 800 },
        Date.now() - 20_000,
      );
      mockState.lastDecision = {
        profile: 'balanced',
        tier: 'high',
        phase: 'planning',
        targetProvider: 'anthropic',
        targetModelId: 'claude-opus-5-5',
        targetLabel: 'anthropic/claude-opus-5-5',
        reasoning: 'Initial planning',
        thinking: 'high',
        timestamp: Date.now() - 20_000,
      };
      const explicitOffOverrideRoute = await vm.route(
        buildRequest({
          previous: { model: claudeOpus55, thinkingLevel: 'high' },
          messages: [
            createUserMsg('design the system'),
            warmOpus55Reply,
            createUserMsg('summarize what we decided'),
          ],
        }),
        mockState.lastExtensionContext,
      );
      expect(explicitOffOverrideRoute.model.id).toBe('claude-haiku-4-5');
      delete mockState.thinkingByProfile.balanced;
    });
  });
});
