import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type {
  Api,
  ClassifierApi,
  ClassifierContext,
  ClassifierModel,
  ClassifierResult,
  Message,
  Model,
} from '@earendil-works/pi-ai';
import type {
  ContextEventResult,
  ContextWithSystemEvent,
  ExtensionAPI,
  ExtensionContext,
  ExtensionUIDialogOptions,
  ModelRoute,
  ModelRouteReason,
  ModelRouteRequest,
  SystemPromptModel,
  UsageRecord,
  VirtualModelDefinition,
} from '@earendil-works/pi-coding-agent';

export type {
  ClassifierApi,
  ClassifierContext,
  ClassifierModel,
  ClassifierResult,
  ContextEventResult,
  ContextWithSystemEvent,
  ModelRoute,
  ModelRouteReason,
  ModelRouteRequest,
  SystemPromptModel,
  UsageRecord,
};

export type RouterTier = 'high' | 'medium' | 'low';
export type RouterPin = RouterTier | 'auto';
export type RouterPhase = 'planning' | 'implementation' | 'lightweight';
export type RouterPinByProfile = Partial<Record<string, RouterTier>>;
export type RouterThinkingByTier = Partial<Record<RouterTier, ThinkingLevel>>;
export type RouterThinkingByProfile = Record<string, RouterThinkingByTier>;

export interface RouterModelCapabilityLookup {
  find: (
    provider: string,
    modelId: string,
  ) =>
    | {
        contextWindow?: number;
        maxTokens?: number;
        reasoning?: boolean;
        thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
        input?: readonly string[];
      }
    | undefined;
}

export type RouterModelLookup = Pick<ExtensionContext['modelRegistry'], 'find'>;

export type RouterModelRegistry = Pick<
  ExtensionContext['modelRegistry'],
  'find'
> &
  Partial<
    Pick<
      ExtensionContext['modelRegistry'],
      | 'hasConfiguredAuth'
      | 'findOfType'
      | 'getAvailableOfType'
      | 'classify'
      | 'streamSimple'
    >
  >;

export interface ClassifierDecisionResult {
  tier: RouterTier;
  reasoning: string;
  cost?: number;
}

export interface ClassifierCallOptions {
  signal?: AbortSignal;
  sessionId?: string;
  userMessage?: Message;
  warmCacheTokens?: number;
  onUsage?: (record: UsageRecord) => void;
}

export interface WarmCacheInfo {
  model: Model<Api>;
  modelRef: string;
  prefixTokens: number;
  lastOutputTokens: number;
  ageMs: number;
  ttlMs: number;
}

export interface ModelCooldownEntry {
  until: number;
  status: number;
}

export interface RouterAfterProviderResponseEvent {
  status: number;
  headers: Record<string, string>;
}

export interface RouterUIContext {
  ui: {
    setStatus: (key: string, text: string | undefined) => void;
    setWidget: (key: string, content: string[] | undefined) => void;
    theme: {
      fg: (color: 'dim', text: string) => string;
    };
  };
}

export interface RouterCommandContext {
  hasUI?: boolean;
  ui: {
    notify: (message: string, type?: 'info' | 'warning' | 'error') => void;
    setStatus: (key: string, text: string | undefined) => void;
    setWidget: (key: string, content: string[] | undefined) => void;
    select?: (
      title: string,
      options: string[],
      opts?: ExtensionUIDialogOptions,
    ) => Promise<string | undefined>;
  };
  modelRegistry: RouterModelLookup;
  model: Pick<Model<Api>, 'provider' | 'id'> | undefined;
}

export interface RouterExtensionContext extends RouterUIContext {
  hasUI?: boolean;
  cwd: string;
  modelRegistry: RouterModelRegistry;
  model:
    | {
        provider: string;
        id: string;
        contextWindow?: number;
        maxTokens?: number;
      }
    | undefined;
  sessionManager: {
    getBranch: () => readonly CustomSessionEntry[];
    getSessionId?: () => string;
  };
  ui: RouterUIContext['ui'] & RouterCommandContext['ui'];
}

export interface RouterModelSelectEvent {
  model: {
    provider: string;
    id: string;
    contextWindow?: number;
    maxTokens?: number;
  };
}

export interface RouterThinkingLevelSelectEvent {
  level: ThinkingLevel;
}

export interface VirtualRouterState {
  phase: RouterPhase;
  tier: RouterTier;
  lastDecision: RoutingDecision;
}

export interface RouterVirtualModelDefinition<
  TState = VirtualRouterState,
  TCtx = ExtensionContext,
> extends Omit<VirtualModelDefinition<TState>, 'route'> {
  route(
    request: ModelRouteRequest<TState>,
    ctx: TCtx,
  ): ModelRoute<TState> | Promise<ModelRoute<TState>>;
}

export interface RouterExtensionAPI<
  TCtx extends RouterExtensionContext = ExtensionContext,
> {
  registerVirtualModel: (
    model: RouterVirtualModelDefinition<VirtualRouterState, TCtx>,
  ) => void;
  unregisterVirtualModel?: (provider: string, id: string) => void;
  registerProvider?: ExtensionAPI['registerProvider'];
  registerCommand: (
    name: string,
    options: {
      description?: string;
      getArgumentCompletions?: (argumentPrefix: string) =>
        | Array<{ value: string; label: string; description?: string }>
        | null
        | Promise<Array<{
            value: string;
            label: string;
            description?: string;
          }> | null>;
      handler: (args: string, ctx: TCtx) => Promise<void>;
    },
  ) => void;
  setModel: ExtensionAPI['setModel'];
  setThinkingLevel: ExtensionAPI['setThinkingLevel'];
  appendEntry: ExtensionAPI['appendEntry'];
  appendUsage?: ExtensionAPI['appendUsage'];
  on(
    event:
      | 'session_start'
      | 'session_tree'
      | 'session_compact'
      | 'turn_start'
      | 'turn_end'
      | 'agent_end',
    handler: (event: unknown, ctx: TCtx) => Promise<void> | void,
  ): void;
  on(
    event: 'model_select',
    handler: (event: RouterModelSelectEvent, ctx: TCtx) => Promise<void> | void,
  ): void;
  on(
    event: 'thinking_level_select',
    handler: (
      event: RouterThinkingLevelSelectEvent,
      ctx: TCtx,
    ) => Promise<void> | void,
  ): void;
  on(
    event: 'after_provider_response',
    handler: (
      event: RouterAfterProviderResponseEvent,
      ctx: TCtx,
    ) => Promise<void> | void,
  ): void;
  on(
    event: 'context_with_system',
    handler: (
      event: ContextWithSystemEvent,
      ctx: TCtx,
    ) => Promise<ContextEventResult | void> | ContextEventResult | void,
  ): void;
}

export interface RoutingRule {
  matches: string | string[];
  tier: RouterTier;
  reason?: string;
}

export interface ModelDefinition {
  model: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  thinkingLevels?: ThinkingLevel[];
}

export interface ClassifierConfig {
  model: string;
  thinking?: ThinkingLevel;
}

export interface RoutedTierConfig {
  model: string;
  thinking?: ThinkingLevel;
  fallbacks?: string[];
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  thinkingLevels?: ThinkingLevel[];
  resolvedContextWindow?: number;
  resolvedMaxTokens?: number;
  resolvedThinkingLevels?: ThinkingLevel[];
}

export interface RouterProfile {
  high?: RoutedTierConfig;
  medium?: RoutedTierConfig;
  low?: RoutedTierConfig;
}

export interface RouterConfig {
  debug?: boolean;
  autoPinFirstTurnDecision?: boolean;
  cacheAwareSwitching?: boolean;
  classifierModel?: ClassifierConfig;
  phaseBias?: number;
  maxSessionBudget?: number;
  rules?: RoutingRule[];
  profiles: Record<string, RouterProfile>;
  models?: Record<string, ModelDefinition>;
}

export interface RoutingDecision {
  profile: string;
  tier: RouterTier;
  phase: RouterPhase;
  targetProvider: string;
  targetModelId: string;
  targetLabel: string;
  reasoning: string;
  thinking: ThinkingLevel;
  timestamp: number;
  isClassifier?: boolean;
  isFallback?: boolean;
  isBudgetForced?: boolean;
  isRuleMatched?: boolean;
}

export interface RouterPersistedState {
  enabled: boolean;
  selectedProfile: string;
  pinTier?: RouterTier;
  pinByProfile?: RouterPinByProfile;
  thinkingByProfile?: RouterThinkingByProfile;
  debugEnabled?: boolean;
  widgetEnabled?: boolean;
  debugHistory?: RoutingDecision[];
  lastPhase?: RouterPhase;
  lastDecision?: RoutingDecision;
  lastNonRouterModel?: string;
  accumulatedCost?: number;
  timestamp: number;
}

export interface ConfigLoadResult {
  config: RouterConfig;
  warnings: string[];
}

export interface ParsedConfigFile {
  config: Partial<RouterConfig>;
  warnings: string[];
}

export interface CustomSessionEntry {
  id?: string;
  type: string;
  customType?: string;
  targetId?: string;
  replacement?: unknown;
  data?: unknown;
  message?: unknown;
  usage?: unknown;
}
