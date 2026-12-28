import { describe, it, expect, vi } from 'vitest';
import {
  extractTextFromContent,
  getLastUserText,
  getRecentConversationText,
  formatClassifierHistory,
  hasUnresolvedPriorToolError,
  hasUserFailureFeedback,
  countWords,
  hasImageAttachment,
  extractLastUserImages,
  containsAny,
  phaseForTier,
  tierForPhase,
  resolveAvailableTier,
  buildRoutingDecision,
  decideRouting,
  runClassifier,
  runNativeClassifier,
  selectClassifierImages,
  isSyntheticSummaryMessage,
  resolveTurnUserMessage,
  normalizeClassifierUsage,
} from './routing';
import {
  createAssistantMessageEventStream,
  type AssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type ClassifierApi,
  type ClassifierModel,
  type ClassifierResult,
  type Context,
  type ImageContent,
  type Message,
  type Model,
  type ToolResultMessage,
  type Usage,
  type UserMessage,
} from '@earendil-works/pi-ai';
import type {
  RouterModelRegistry,
  RouterProfile,
  RouterTier,
  RoutingRule,
  UsageRecord,
} from './types';

const createUsage = (
  totalCost = 0,
  input = 0,
  output = 0,
  overrides: Partial<Usage> = {},
): Usage => ({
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
  ...overrides,
});

const createUserMsg = (
  content: UserMessage['content'],
  timestamp = Date.now(),
): UserMessage => ({
  role: 'user',
  content,
  timestamp,
});

const createUserCtx = (content: UserMessage['content']): Context => ({
  messages: [createUserMsg(content)],
});

const createAssistantMsg = (text: string, usage?: Usage): AssistantMessage => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  api: 'openai-completions',
  provider: 'openai',
  model: 'gpt-4o',
  usage: usage ?? createUsage(),
  stopReason: 'stop',
  timestamp: Date.now(),
});

const createToolResultMsg = (
  toolCallId: string,
  toolName: string,
  text: string,
): ToolResultMessage => ({
  role: 'toolResult',
  toolCallId,
  toolName,
  content: [{ type: 'text', text }],
  isError: false,
  timestamp: Date.now(),
});

const createNativeClassifier = <TApi extends ClassifierApi = ClassifierApi>(
  overrides: Partial<ClassifierModel<TApi>> = {},
): ClassifierModel<TApi> =>
  ({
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
  }) as ClassifierModel<TApi>;

const createClassifyResult = (
  choice: RouterTier | null,
  overrides: Partial<ClassifierResult> & {
    probabilities?: Record<RouterTier, number>;
    confidence?: number;
  } = {},
): ClassifierResult => {
  const { probabilities, confidence, ...rest } = overrides;
  return {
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
              probabilities ??
              (choice === 'high'
                ? { high: 0.9, medium: 0.08, low: 0.02 }
                : choice === 'low'
                  ? { high: 0.05, medium: 0.15, low: 0.8 }
                  : { high: 0.1, medium: 0.8, low: 0.1 }),
            confidence: confidence ?? 0.75,
          },
        }
      : {},
    ...rest,
  };
};

describe('routing.ts', () => {
  describe('extractTextFromContent', () => {
    it('should return string directly if content is string', () => {
      expect(extractTextFromContent('hello world')).toBe('hello world');
    });

    it('should extract text and toolCall parts from message structure', () => {
      const parts: Message['content'] = [
        { type: 'text', text: 'some text' },
        { type: 'thinking', thinking: 'some thought' },
        {
          type: 'toolCall',
          id: 'call_1',
          name: 'write_file',
          arguments: { path: 'file.txt' },
        },
      ];
      const result = extractTextFromContent(parts);
      expect(result).toContain('some text');
      expect(result).toContain('some thought');
      expect(result).toContain('write_file {"path":"file.txt"}');
    });

    it('should ignore redacted thinking blocks', () => {
      const parts: Message['content'] = [
        { type: 'text', text: 'visible answer' },
        {
          type: 'thinking',
          thinking: '[Reasoning redacted]',
          redacted: true,
        },
      ];
      expect(extractTextFromContent(parts)).toBe('visible answer');
    });
  });

  describe('message & heuristic helpers', () => {
    it('should extract last user text and combine recent non-system conversation text', () => {
      expect(getLastUserText({ messages: [] })).toBe('');
      expect(
        getLastUserText({
          messages: [
            createUserMsg('first user'),
            createAssistantMsg('assistant response'),
            createUserMsg('second user'),
            createAssistantMsg('another assistant'),
          ],
        }),
      ).toBe('second user');

      const recent = getRecentConversationText(
        {
          messages: [
            {
              role: 'system',
              content: 'System prompt with Plan: instructions',
              timestamp: Date.now(),
            },
            createUserMsg('First'),
            createUserMsg('Second'),
            createUserMsg('Third'),
          ],
        },
        4,
      );
      expect(recent).toBe('first\nsecond\nthird');
      expect(recent).not.toContain('plan:');
    });

    it('should count words, check keywords, detect images, and map phases/tiers', () => {
      expect(countWords('   one two   three\nfour ')).toBe(4);
      expect(countWords('')).toBe(0);
      expect(containsAny('hello world', ['earth', 'world'])).toBe(true);
      expect(containsAny('hello world', ['mars'])).toBe(false);

      expect(
        hasImageAttachment(
          createUserCtx([
            { type: 'image', data: 'base64data', mimeType: 'image/png' },
          ]),
        ),
      ).toBe(true);
      expect(hasImageAttachment(createUserCtx('text message'))).toBe(false);

      expect(phaseForTier('high')).toBe('planning');
      expect(phaseForTier('medium')).toBe('implementation');
      expect(phaseForTier('low')).toBe('lightweight');
      expect(tierForPhase('planning')).toBe('high');
      expect(tierForPhase('implementation')).toBe('medium');
      expect(tierForPhase('lightweight')).toBe('low');
    });

    it('should resolve available tier preferring exact match, then falling up, then down', () => {
      expect(
        resolveAvailableTier(
          { high: { model: 'a' }, medium: { model: 'b' } },
          'high',
        ),
      ).toBe('high');
      expect(resolveAvailableTier({ high: { model: 'a' } }, 'low')).toBe(
        'high',
      );
      expect(resolveAvailableTier({ low: { model: 'a' } }, 'medium')).toBe(
        'low',
      );
    });

    it('should construct routing decision and throw when tier is absent from profile', () => {
      const profile: RouterProfile = {
        high: { model: 'openai/gpt-4o-pro', thinking: 'high' },
      };
      const decision = buildRoutingDecision(
        'balanced',
        profile,
        'high',
        'planning',
        'Reasoning string',
      );
      expect(decision).toMatchObject({
        profile: 'balanced',
        tier: 'high',
        phase: 'planning',
        targetProvider: 'openai',
        targetModelId: 'gpt-4o-pro',
        targetLabel: 'openai/gpt-4o-pro',
        thinking: 'high',
        reasoning: 'Reasoning string',
      });
      expect(() =>
        buildRoutingDecision(
          'balanced',
          profile,
          'medium',
          'implementation',
          'Reason',
        ),
      ).toThrow();
    });
  });

  describe('decideRouting', () => {
    const profile: RouterProfile = {
      high: { model: 'openai/gpt-4o', resolvedContextWindow: 100 },
      medium: { model: 'openai/gpt-4o-mini', resolvedContextWindow: 100 },
      low: { model: 'openai/gpt-4o-micro', resolvedContextWindow: 100 },
    };

    const rules: RoutingRule[] = [
      { matches: 'force-high', tier: 'high', reason: 'High rule' },
    ];

    it('should respect manual pinned tier', () => {
      const decision = decideRouting(
        createUserCtx('hello'),
        'p',
        profile,
        undefined,
        'high',
      );
      expect(decision.tier).toBe('high');
      expect(decision.reasoning).toContain('Pinned to high tier');
    });

    it('should match custom rules case-insensitively and pick the highest matching tier', () => {
      const matched = decideRouting(
        createUserCtx('Please force-high model'),
        'p',
        profile,
        undefined,
        undefined,
        undefined,
        0.5,
        rules,
      );
      expect(matched.tier).toBe('high');
      expect(matched.isRuleMatched).toBe(true);
      expect(matched.reasoning).toBe('High rule');

      const caseInsensitive = decideRouting(
        createUserCtx('Please force-high model'),
        'p',
        profile,
        undefined,
        undefined,
        undefined,
        0.5,
        [{ matches: 'Force-High', tier: 'high', reason: 'High rule' }],
      );
      expect(caseInsensitive.tier).toBe('high');
      expect(caseInsensitive.isRuleMatched).toBe(true);

      const multiMatch = decideRouting(
        createUserCtx('Please summarize the refactor'),
        'p',
        profile,
        undefined,
        undefined,
        undefined,
        0.5,
        [
          { matches: 'summary', tier: 'low', reason: 'Low rule' },
          { matches: 'refactor', tier: 'high', reason: 'High rule' },
        ],
      );
      expect(multiMatch.tier).toBe('high');
      expect(multiMatch.isRuleMatched).toBe(true);
      expect(multiMatch.reasoning).toBe('High rule');
    });

    it('should route explicit high/low hints and downgrade high to medium when budget is exceeded', () => {
      expect(
        decideRouting(
          createUserCtx('think hard step by step'),
          'p',
          profile,
          undefined,
        ).tier,
      ).toBe('high');
      expect(
        decideRouting(createUserCtx('fast summary'), 'p', profile, undefined)
          .tier,
      ).toBe('low');

      const budgeted = decideRouting(
        createUserCtx('think hard'),
        'p',
        profile,
        undefined,
        undefined,
        undefined,
        0.5,
        undefined,
        true,
      );
      expect(budgeted.tier).toBe('medium');
      expect(budgeted.isBudgetForced).toBe(true);
    });

    it('should maintain planning phase bias across exploratory follow-ups', () => {
      const previous = buildRoutingDecision(
        'p',
        profile,
        'high',
        'planning',
        'Initial plan',
      );

      const sticky = decideRouting(
        {
          messages: [
            createUserMsg('how to design this'),
            createUserMsg('we should design X'),
            createUserMsg('why X?'),
          ],
        },
        'p',
        profile,
        previous,
      );
      expect(sticky.tier).toBe('high');
      expect(sticky.phase).toBe('planning');

      const biased = decideRouting(
        createUserCtx(
          'what about this particular scenario that we discussed earlier today',
        ),
        'p',
        profile,
        previous,
        undefined,
        undefined,
        0.5,
      );
      expect(biased.tier).toBe('high');
      expect(biased.phase).toBe('planning');
      expect(biased.reasoning).toContain('planning-phase bias');

      // Short exploratory follow-ups in planning stay on high instead of falling through to low
      const shortExploratory = decideRouting(
        createUserCtx('what about retries?'),
        'p',
        profile,
        previous,
        undefined,
        undefined,
        0.5,
      );
      expect(shortExploratory.tier).toBe('high');
      expect(shortExploratory.phase).toBe('planning');

      const shortAffirmative = decideRouting(
        createUserCtx('yes, sounds good'),
        'p',
        profile,
        previous,
        undefined,
        undefined,
        0.5,
      );
      expect(shortAffirmative.tier).toBe('high');
      expect(shortAffirmative.phase).toBe('planning');

      // Once assistant emitted a plan, a short confirmation transitions to medium (not low)
      const afterPlan = decideRouting(
        {
          messages: [
            createAssistantMsg('Plan:\n1. Add cache guard\n2. Add tests'),
            createUserMsg('sounds good'),
          ],
        },
        'p',
        profile,
        previous,
        undefined,
        undefined,
        0.5,
      );
      expect(afterPlan.tier).toBe('medium');
      expect(afterPlan.phase).toBe('implementation');

      // Explicit low hints, summary keywords, and phaseBias=0 still route to low
      expect(
        decideRouting(
          createUserCtx('fast answer'),
          'p',
          profile,
          previous,
          undefined,
          undefined,
          0.5,
        ).tier,
      ).toBe('low');
      expect(
        decideRouting(
          createUserCtx('ok'),
          'p',
          profile,
          previous,
          undefined,
          undefined,
          0,
        ).tier,
      ).toBe('low');
    });

    it('should detect implementation from previous phase, tool results, or recent plan:, and default moderate prompts to medium', () => {
      const prevImpl = buildRoutingDecision(
        'p',
        profile,
        'medium',
        'implementation',
        'Previous impl',
      );
      const fromPhase = decideRouting(
        createUserCtx('ok next step'),
        'p',
        profile,
        prevImpl,
      );
      expect(fromPhase.tier).toBe('medium');
      expect(fromPhase.phase).toBe('implementation');
      expect(fromPhase.reasoning).toContain('implementation');

      const fromTools = decideRouting(
        {
          messages: [
            createUserMsg('ok next step'),
            createToolResultMsg('1', 'read_file', 'file contents'),
            createUserMsg('looks good proceed'),
          ],
        },
        'p',
        profile,
        undefined,
      );
      expect(fromTools.tier).toBe('medium');
      expect(fromTools.phase).toBe('implementation');
      expect(fromTools.reasoning).toContain('implementation');

      const fromPlan = decideRouting(
        {
          messages: [
            createAssistantMsg('Plan:\n1. Do X\n2. Do Y'),
            createUserMsg('sounds good lets go'),
          ],
        },
        'p',
        profile,
        undefined,
      );
      expect(fromPlan.tier).toBe('medium');
      expect(fromPlan.phase).toBe('implementation');
      expect(fromPlan.reasoning).toContain('implementation');

      const fallback = decideRouting(
        createUserCtx(
          'i wonder about some random topic that doesnt match any particular keyword category here today now',
        ),
        'p',
        profile,
        undefined,
      );
      expect(fallback.tier).toBe('medium');
      expect(fallback.reasoning).toContain('Defaulted to medium');
    });
  });

  describe('runClassifier', () => {
    const createClassifierModel = (
      provider: string,
      id: string,
    ): Model<Api> => ({
      id,
      name: id,
      api: 'openai-completions',
      provider,
      baseUrl: 'https://api.openai.com/v1',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: true,
      contextWindow: 128000,
      maxTokens: 4096,
    });

    const createTextDeltaStream = (
      deltas: string[],
      usage?: Usage,
    ): { stream: AssistantMessageEventStream; message: AssistantMessage } => {
      const stream = createAssistantMessageEventStream();
      const message = createAssistantMsg(deltas.join(''), usage);
      for (const delta of deltas) {
        stream.push({
          type: 'text_delta',
          contentIndex: 0,
          delta,
          partial: message,
        });
      }
      if (usage) {
        stream.push({ type: 'done', reason: 'stop', message });
      }
      stream.end(message);
      return { stream, message };
    };

    const mockRegistry: RouterModelRegistry = {
      find: (provider: string, modelId: string) =>
        provider === 'openai' && modelId === 'gpt-4o'
          ? createClassifierModel(provider, modelId)
          : undefined,
      streamSimple: vi.fn(),
    };

    const context = createUserCtx('hello');

    it('should parse chat-LLM classification deltas, preserve colons/markdown, and return undefined on invalid format', async () => {
      const { stream } = createTextDeltaStream([
        'Tier: high\n',
        'Reasoning: Needs deep reasoner.',
      ]);
      const registryStreamSimple = vi.fn().mockReturnValue(stream);

      const result = await runClassifier(
        'openai/gpt-4o',
        { ...mockRegistry, streamSimple: registryStreamSimple },
        context,
        'planning',
        'high',
      );
      expect(result).toEqual({
        tier: 'high',
        reasoning: 'Needs deep reasoner.',
      });
      expect(registryStreamSimple).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'openai', id: 'gpt-4o' }),
        expect.anything(),
        expect.objectContaining({
          reasoning: 'high',
          disableContinuation: true,
          cacheRetention: 'none',
        }),
      );

      const { stream: markdownStream } = createTextDeltaStream([
        '**Tier**: **high**\n',
        '**Reasoning**: Architecture review: requires cross-module schema migration.',
      ]);
      expect(
        await runClassifier(
          'openai/gpt-4o',
          {
            ...mockRegistry,
            streamSimple: vi.fn().mockReturnValue(markdownStream),
          },
          context,
        ),
      ).toEqual({
        tier: 'high',
        reasoning:
          'Architecture review: requires cross-module schema migration.',
      });

      const { stream: invalidStream } = createTextDeltaStream([
        'Invalid response format',
      ]);
      expect(
        await runClassifier(
          'openai/gpt-4o',
          {
            ...mockRegistry,
            streamSimple: vi.fn().mockReturnValue(invalidStream),
          },
          context,
        ),
      ).toBeUndefined();
    });

    it('should classify using Pi native classifier model via findOfType and classify()', async () => {
      const nativeClassifier = createNativeClassifier();
      const classifyFn = vi.fn().mockResolvedValue(
        createClassifyResult('high', {
          usage: createUsage(0.0001, 100, 1),
          probabilities: { high: 0.82, medium: 0.14, low: 0.04 },
          confidence: 0.73,
        }),
      );

      const result = await runClassifier(
        'typesafe/jev-latest',
        {
          ...mockRegistry,
          findOfType: vi.fn().mockReturnValue(nativeClassifier),
          classify: classifyFn,
        },
        context,
        'planning',
      );

      expect(classifyFn).toHaveBeenCalled();
      expect(result).toEqual({
        tier: 'high',
        reasoning: 'typesafe/jev-latest selected high (p=82%, conf=73%).',
        cost: 0.0001,
      });
    });

    it('should support "auto" classifierModel via getAvailableOfType("classifier")', async () => {
      const lunaClassifier = createNativeClassifier({
        id: 'gpt-6-luna',
        name: 'GPT-6 Luna',
        api: 'openai-decisions',
        provider: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        input: ['text', 'image'],
        contextWindow: 922000,
      });
      const classifyFn = vi.fn().mockResolvedValue(
        createClassifyResult('low', {
          api: 'openai-decisions',
          provider: 'openai',
          model: 'gpt-6-luna',
          probabilities: { high: 0.05, medium: 0.15, low: 0.8 },
          confidence: 0.7,
        }),
      );

      const imageContext = createUserCtx([
        { type: 'text', text: 'What is in this screenshot?' },
        { type: 'image', data: 'base64img', mimeType: 'image/png' },
      ]);

      const result = await runClassifier(
        'auto',
        {
          ...mockRegistry,
          getAvailableOfType: vi.fn().mockResolvedValue([lunaClassifier]),
          classify: classifyFn,
        },
        imageContext,
      );
      expect(result).toEqual({
        tier: 'low',
        reasoning: 'openai/gpt-6-luna selected low (p=80%, conf=70%).',
      });
      expect(classifyFn).toHaveBeenCalledWith(
        lunaClassifier,
        expect.objectContaining({
          images: [{ type: 'image', data: 'base64img', mimeType: 'image/png' }],
        }),
        undefined,
      );
    });

    it('should apply phaseBias to borderline low-confidence native classifier probabilities', async () => {
      const nativeClassifier = createNativeClassifier();
      const classifyFn = vi.fn().mockResolvedValue(
        createClassifyResult('medium', {
          probabilities: { high: 0.44, medium: 0.46, low: 0.1 },
          confidence: 0.19,
        }),
      );

      const result = await runNativeClassifier(
        'typesafe/jev-latest',
        {
          ...mockRegistry,
          findOfType: vi.fn().mockReturnValue(nativeClassifier),
          classify: classifyFn,
        },
        context,
        'planning',
        0.5,
      );

      expect(result).toEqual({
        tier: 'high',
        reasoning:
          'typesafe/jev-latest selected high (p=44%, conf=19%) [phase-biased from medium].',
      });
    });

    it('should filter unsupported image MIME types, cap at 4 images, and retry text-only if image classification fails', async () => {
      const jevClassifier = createNativeClassifier<'typesafe-system-one'>({
        input: ['text', 'image'],
      });
      const clefClassifier =
        createNativeClassifier<'cloudflare-workers-ai-system-one'>({
          id: '@cf/cloudflare/clef-omni',
          name: 'Clef Omni',
          api: 'cloudflare-workers-ai-system-one',
          provider: 'cloudflare-workers-ai',
          baseUrl: 'https://api.cloudflare.com/client/v4/accounts/acc/ai',
          input: ['text', 'image'],
          contextWindow: 65536,
          compat: { imageInput: 'images' },
        });

      const sampleImages: ImageContent[] = [
        { type: 'image', data: '1', mimeType: 'image/png' },
        { type: 'image', data: '2', mimeType: 'image/webp' },
        { type: 'image', data: '3', mimeType: 'image/gif' },
        { type: 'image', data: '4', mimeType: 'image/jpeg' },
        { type: 'image', data: '5', mimeType: 'image/png' },
        { type: 'image', data: '6', mimeType: 'image/jpeg' },
      ];

      expect(
        selectClassifierImages(jevClassifier, sampleImages).map(
          (i) => i.mimeType,
        ),
      ).toEqual(['image/png', 'image/jpeg', 'image/png', 'image/jpeg']);
      expect(
        selectClassifierImages(clefClassifier, sampleImages).map((i) => i.data),
      ).toEqual(['1', '2', '4', '5']);

      const classifyFn = vi
        .fn()
        .mockResolvedValueOnce(
          createClassifyResult(null, {
            errorMessage: 'Experimental image input failed',
          }),
        )
        .mockResolvedValueOnce(createClassifyResult('medium'));

      const imageCtx = createUserCtx([
        { type: 'text', text: 'Implement the button layout' },
        { type: 'image', data: 'pngdata', mimeType: 'image/png' },
      ]);

      const result = await runNativeClassifier(
        'typesafe/jev-latest',
        {
          ...mockRegistry,
          findOfType: vi.fn().mockReturnValue(jevClassifier),
          classify: classifyFn,
        },
        imageCtx,
      );

      expect(classifyFn).toHaveBeenCalledTimes(2);
      expect(classifyFn.mock.calls[0][1]).toHaveProperty('images');
      expect(classifyFn.mock.calls[1][1]).not.toHaveProperty('images');
      expect(result?.tier).toBe('medium');

      expect(
        extractLastUserImages(
          createUserCtx([
            { type: 'image', data: 'abc', mimeType: 'image/jpeg' },
          ]),
        ),
      ).toHaveLength(1);
      expect(extractLastUserImages(context)).toEqual([]);
    });

    it('should classify with GitHub Copilot microsoft-decision-1, gpt-6-luna-decisions (with images), and Radius pi-decision (with sessionId)', async () => {
      const copilotTextOnly = createNativeClassifier<'typesafe-system-one'>({
        id: 'microsoft-decision-1',
        name: 'Microsoft Decision 1',
        provider: 'github-copilot',
        baseUrl: 'https://api.individual.githubcopilot.com',
        input: ['text'],
        contextWindow: 32768,
        cost: { input: 0.042, output: 0, cacheRead: 0, cacheWrite: 0 },
      });
      const textOnlyClassifyFn = vi.fn().mockResolvedValue(
        createClassifyResult('medium', {
          provider: 'github-copilot',
          model: 'microsoft-decision-1',
          usage: createUsage(0.0000105, 250, 1),
          probabilities: { high: 0.12, medium: 0.78, low: 0.1 },
          confidence: 0.68,
        }),
      );
      const copilotTextRes = await runClassifier(
        'github-copilot/microsoft-decision-1',
        {
          ...mockRegistry,
          findOfType: vi.fn().mockReturnValue(copilotTextOnly),
          classify: textOnlyClassifyFn,
        },
        createUserCtx([
          { type: 'text', text: 'Update the button padding in header.tsx' },
          { type: 'image', data: 'pngdata', mimeType: 'image/png' },
        ]),
      );
      expect(copilotTextRes).toEqual({
        tier: 'medium',
        reasoning:
          'github-copilot/microsoft-decision-1 selected medium (p=78%, conf=68%).',
        cost: 0.0000105,
      });
      expect(textOnlyClassifyFn).toHaveBeenCalledTimes(1);
      expect(textOnlyClassifyFn.mock.calls[0][1]).not.toHaveProperty('images');

      const copilotLuna = createNativeClassifier<'openai-decisions'>({
        id: 'gpt-6-luna-decisions',
        name: 'GPT-6 Luna Decisions',
        api: 'openai-decisions',
        provider: 'github-copilot',
        baseUrl: 'https://api.individual.githubcopilot.com',
        input: ['text', 'image'],
        contextWindow: 922000,
      });
      const radiusDecision = createNativeClassifier<'pi-decision'>({
        id: 'decision-fast',
        name: 'Radius Decision Fast',
        api: 'pi-decision',
        provider: 'radius',
        baseUrl: 'https://radius.pi.dev',
        input: ['text', 'image'],
        contextWindow: 131072,
      });
      const imageCtx = createUserCtx([
        { type: 'text', text: 'Analyze this architecture diagram' },
        { type: 'image', data: 'webpdata', mimeType: 'image/webp' },
        { type: 'image', data: 'gifdata', mimeType: 'image/gif' },
      ]);

      const copilotClassifyFn = vi.fn().mockResolvedValue(
        createClassifyResult('high', {
          api: 'openai-decisions',
          provider: 'github-copilot',
          model: 'gpt-6-luna-decisions',
          responseId: 'resp_copilot_1',
          probabilities: { high: 0.91, medium: 0.07, low: 0.02 },
          confidence: 0.86,
        }),
      );
      const copilotRes = await runClassifier(
        'github-copilot/gpt-6-luna-decisions',
        {
          ...mockRegistry,
          findOfType: vi.fn().mockReturnValue(copilotLuna),
          classify: copilotClassifyFn,
        },
        imageCtx,
      );
      expect(copilotRes).toEqual({
        tier: 'high',
        reasoning:
          'github-copilot/gpt-6-luna-decisions selected high (p=91%, conf=86%).',
      });
      expect(copilotClassifyFn).toHaveBeenCalledWith(
        copilotLuna,
        expect.objectContaining({
          images: [{ type: 'image', data: 'webpdata', mimeType: 'image/webp' }],
        }),
        undefined,
      );

      const radiusClassifyFn = vi.fn().mockResolvedValue(
        createClassifyResult('low', {
          api: 'pi-decision',
          provider: 'radius',
          model: 'decision-fast',
          responseId: 'rad_dec_1',
          usage: createUsage(0.00001, 200, 0, {
            cost: {
              input: 0.00001,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0.00001,
              totalFromProvider: true,
            },
          }),
          probabilities: { high: 0.03, medium: 0.12, low: 0.85 },
          confidence: 0.78,
        }),
      );
      const radiusRes = await runClassifier(
        'radius/decision-fast',
        {
          ...mockRegistry,
          findOfType: vi.fn().mockReturnValue(radiusDecision),
          classify: radiusClassifyFn,
        },
        imageCtx,
        'implementation',
        undefined,
        0.5,
        { sessionId: 'sess_radius_123' },
      );
      expect(radiusRes).toEqual({
        tier: 'low',
        reasoning: 'radius/decision-fast selected low (p=85%, conf=78%).',
        cost: 0.00001,
      });
      expect(radiusClassifyFn).toHaveBeenCalledWith(
        radiusDecision,
        expect.objectContaining({
          images: [{ type: 'image', data: 'webpdata', mimeType: 'image/webp' }],
        }),
        { sessionId: 'sess_radius_123' },
      );
    });

    it('should ignore synthetic compaction/branch summaries and resolve projected user messages across custom_message and bash injections', () => {
      const compactionUserMsg = createUserMsg(
        [
          {
            type: 'text',
            text: 'The conversation history before this point was compacted into the following summary:\n\n<summary>\nPlan:\n1. Big architecture plan\n</summary>',
          },
        ],
        1,
      );
      const rawUnredactedUserMsg = createUserMsg(
        [
          { type: 'text', text: 'quick typo fix sk-secret-123' },
          { type: 'image', data: 'realpng', mimeType: 'image/png' },
        ],
        2,
      );
      const projectedRedactedUserMsg = createUserMsg(
        [
          { type: 'text', text: 'quick typo fix [REDACTED]' },
          { type: 'image', data: 'realpng', mimeType: 'image/png' },
        ],
        2,
      );
      const injectedCustomMsgConvertedToUser = createUserMsg(
        [
          {
            type: 'text',
            text: '[PLAN MODE ACTIVE]\nArchitecture guidelines:\n1. Think deeply\n2. Analyze tradeoffs\n3. Multi-line instructions\n4. Plan: ...',
          },
        ],
        3,
      );

      expect(isSyntheticSummaryMessage(compactionUserMsg)).toBe(true);
      expect(isSyntheticSummaryMessage(projectedRedactedUserMsg)).toBe(false);

      const ctxWithSummariesAndInjection: Context = {
        messages: [
          compactionUserMsg,
          projectedRedactedUserMsg,
          injectedCustomMsgConvertedToUser,
        ],
      };

      expect(
        getRecentConversationText(ctxWithSummariesAndInjection, 6),
      ).not.toContain('the conversation history before this point');

      const turnUser = resolveTurnUserMessage(ctxWithSummariesAndInjection, [
        { type: 'compaction' },
        { type: 'message', message: rawUnredactedUserMsg },
        { type: 'custom_message', customType: 'plan-mode-context' },
      ]);
      expect(turnUser).toBe(projectedRedactedUserMsg);
      expect(getLastUserText(ctxWithSummariesAndInjection, turnUser)).toBe(
        'quick typo fix [REDACTED]',
      );
      expect(
        extractLastUserImages(ctxWithSummariesAndInjection, turnUser),
      ).toEqual([{ type: 'image', data: 'realpng', mimeType: 'image/png' }]);
    });

    it('should respect context_edit omissions (replacement: null) and non-omitted error assistants when resolving turn user messages', () => {
      const bashMsgConverted = createUserMsg(
        [{ type: 'text', text: 'Ran `ls`\n```\nREADME.md\n```' }],
        1,
      );
      const realUserMsg = createUserMsg(
        [{ type: 'text', text: 'summarize the repo' }],
        2,
      );

      // Case 1: trailing custom_message omitted via context_edit (replacement: null)
      expect(
        resolveTurnUserMessage({ messages: [bashMsgConverted, realUserMsg] }, [
          {
            id: 'b1',
            type: 'message',
            message: { role: 'bashExecution', excludeFromContext: false },
          },
          { id: 'u1', type: 'message', message: realUserMsg },
          { id: 'c1', type: 'custom_message', customType: 'injected' },
          {
            id: 'e1',
            type: 'context_edit',
            targetId: 'c1',
            replacement: null,
          },
        ]),
      ).toBe(realUserMsg);

      // Case 2: previous turn ended with non-omitted error assistant followed by two custom_messages
      const failedAssistant: AssistantMessage = {
        ...createAssistantMsg(''),
        stopReason: 'error',
        errorMessage: '400 Bad Request',
      };
      const custom1 = createUserMsg('earlier custom context', 3);
      const custom2 = createUserMsg('plan the architecture', 4);
      expect(
        resolveTurnUserMessage(
          { messages: [realUserMsg, failedAssistant, custom1, custom2] },
          [
            { id: 'u1', type: 'message', message: realUserMsg },
            { id: 'a1', type: 'message', message: failedAssistant },
            { id: 'c1', type: 'custom_message', customType: 'ctx' },
            { id: 'c2', type: 'custom_message', customType: 'trigger' },
          ],
        ),
      ).toBe(custom2);

      // Case 3: retry/overflow recovery omitted the failed assistant via context_edit
      const injectedAfterUser = createUserMsg('injected system reminder', 5);
      expect(
        resolveTurnUserMessage({ messages: [realUserMsg, injectedAfterUser] }, [
          { id: 'u1', type: 'message', message: realUserMsg },
          { id: 'c1', type: 'custom_message', customType: 'reminder' },
          { id: 'a1', type: 'message', message: failedAssistant },
          {
            id: 'e1',
            type: 'context_edit',
            targetId: 'a1',
            replacement: null,
          },
        ]),
      ).toBe(realUserMsg);
    });

    it('should prefer image-capable classifier on auto with images, fall back across providers on error, and respect abort signals', async () => {
      const textOnlyFree = createNativeClassifier<'typesafe-system-one'>({
        id: 'antdigital/lingdt-decision-fast-1.0:free',
        name: 'LingDT Decision Fast',
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        input: ['text'],
        contextWindow: 32768,
      });
      const radiusVision = createNativeClassifier<'pi-decision'>({
        id: 'decision-1',
        name: 'Radius Decision 1',
        api: 'pi-decision',
        provider: 'radius',
        baseUrl: 'https://radius.pi.dev/v1',
        input: ['text', 'image'],
        contextWindow: 131072,
      });
      const imageCtx = createUserCtx([
        { type: 'text', text: 'Inspect this screenshot' },
        { type: 'image', data: 'pngdata', mimeType: 'image/png' },
      ]);

      const classifyFn = vi
        .fn()
        .mockResolvedValueOnce(
          createClassifyResult(null, {
            api: 'pi-decision',
            provider: 'radius',
            model: 'decision-1',
            errorMessage: 'Radius 503',
          }),
        )
        .mockResolvedValueOnce(
          createClassifyResult(null, {
            api: 'pi-decision',
            provider: 'radius',
            model: 'decision-1',
            errorMessage: 'Radius text retry 503',
          }),
        )
        .mockResolvedValueOnce(
          createClassifyResult('medium', {
            provider: 'openrouter',
            model: 'antdigital/lingdt-decision-fast-1.0:free',
            usage: createUsage(0.00002, 120, 5, { reasoning: 3 }),
            confidence: 0.7,
          }),
        );

      const fallbackRes = await runNativeClassifier(
        'auto',
        {
          ...mockRegistry,
          getAvailableOfType: vi
            .fn()
            .mockResolvedValue([textOnlyFree, radiusVision]),
          classify: classifyFn,
        },
        imageCtx,
      );
      expect(classifyFn.mock.calls[0][0]).toBe(radiusVision);
      expect(classifyFn.mock.calls[2][0]).toBe(textOnlyFree);
      expect(fallbackRes).toEqual({
        tier: 'medium',
        reasoning:
          'openrouter/antdigital/lingdt-decision-fast-1.0:free selected medium (p=80%, conf=70%).',
        cost: 0.00002,
      });

      // Aborted signal short-circuits without calling classify or streamSimple
      const abortController = new AbortController();
      abortController.abort();
      const abortedClassify = vi.fn();
      const abortedStream = vi.fn();
      expect(
        await runClassifier(
          'openai/gpt-4o',
          {
            ...mockRegistry,
            classify: abortedClassify,
            streamSimple: abortedStream,
          },
          imageCtx,
          undefined,
          undefined,
          0.5,
          abortController.signal,
        ),
      ).toBeUndefined();
      expect(abortedClassify).not.toHaveBeenCalled();
      expect(abortedStream).not.toHaveBeenCalled();
    });

    it('should normalize partial classifier usage, omit zero-usage payloads, and preserve optional token splits', () => {
      expect(normalizeClassifierUsage(undefined)).toBeUndefined();
      expect(normalizeClassifierUsage(createUsage(0))).toBeUndefined();

      expect(normalizeClassifierUsage({ cost: { total: 0.0005 } })).toEqual(
        createUsage(0.0005, 0, 0, {
          cost: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0.0005,
          },
        }),
      );

      expect(
        normalizeClassifierUsage({
          input: 120,
          output: 4,
          reasoning: 2,
          cacheWrite1h: 10,
          imageOutput: 0,
          cost: {
            input: 0.0001,
            output: 0.00002,
            totalFromProvider: true,
          },
        }),
      ).toEqual({
        input: 120,
        output: 4,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWrite1h: 10,
        reasoning: 2,
        imageOutput: 0,
        totalTokens: 124,
        cost: {
          input: 0.0001,
          output: 0.00002,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0.00012,
          totalFromProvider: true,
        },
      });
    });

    it('should prefer vision-capable cross-provider fallback on auto, forward sessionId to OpenCode/Baseten classifiers, and report onUsage for billed attempts', async () => {
      const basetenVision = createNativeClassifier<'typesafe-system-one'>({
        id: 'decision-models/baseten-bison-latest',
        name: 'Baseten Bison 1',
        provider: 'baseten',
        baseUrl: 'https://inference.baseten.co/v1',
        input: ['text', 'image'],
        contextWindow: 32768,
        compat: { imageInput: 'state-image-urls', sendImageOptInHeader: false },
      });
      const vercelTextOnly = createNativeClassifier<'typesafe-system-one'>({
        id: 'typesafe-ai/jev',
        name: 'Vercel Jev',
        provider: 'vercel-ai-gateway',
        baseUrl: 'https://ai-gateway.vercel.sh/v1',
        input: ['text'],
        contextWindow: 32768,
      });
      const opencodeGoVision = createNativeClassifier<'typesafe-system-one'>({
        id: 'jev-1.14',
        name: 'Jev 1.14',
        provider: 'opencode-go',
        baseUrl: 'https://opencode.ai/zen/go/v1',
        input: ['text', 'image'],
        contextWindow: 32768,
        compat: { imageInput: 'state-image-urls', sendImageOptInHeader: false },
      });
      const imageCtx = createUserCtx([
        { type: 'text', text: 'Inspect this diagram' },
        { type: 'image', data: 'webpdata', mimeType: 'image/webp' },
      ]);

      const classifyFn = vi
        .fn()
        .mockResolvedValueOnce(
          createClassifyResult(null, {
            provider: 'baseten',
            model: 'decision-models/baseten-bison-latest',
            errorMessage: 'Malformed answers',
            usage: createUsage(0.00003, 300, 1),
          }),
        )
        .mockResolvedValueOnce(
          createClassifyResult(null, {
            provider: 'baseten',
            model: 'decision-models/baseten-bison-latest',
            errorMessage: 'Text retry failed',
          }),
        )
        .mockResolvedValueOnce(
          createClassifyResult('high', {
            provider: 'opencode-go',
            model: 'jev-1.14',
            usage: createUsage(0.0000105, 250, 1),
            confidence: 0.85,
          }),
        );

      const recordedUsages: UsageRecord[] = [];
      const res = await runNativeClassifier(
        'auto',
        {
          ...mockRegistry,
          getAvailableOfType: vi
            .fn()
            .mockResolvedValue([
              vercelTextOnly,
              basetenVision,
              opencodeGoVision,
            ]),
          classify: classifyFn,
        },
        imageCtx,
        undefined,
        0.5,
        {
          sessionId: 'sess_oc_1',
          onUsage: (record) => recordedUsages.push(record),
        },
      );

      expect(classifyFn.mock.calls[0][0]).toBe(basetenVision);
      expect(classifyFn.mock.calls[2][0]).toBe(opencodeGoVision);
      expect(classifyFn.mock.calls[2][2]).toEqual({ sessionId: 'sess_oc_1' });
      expect(classifyFn.mock.calls[2][1]).toHaveProperty('images', [
        { type: 'image', data: 'webpdata', mimeType: 'image/webp' },
      ]);
      expect(res).toEqual({
        tier: 'high',
        reasoning: 'opencode-go/jev-1.14 selected high (p=90%, conf=85%).',
        cost: 0.0000405,
      });
      expect(recordedUsages).toHaveLength(2);
      expect(recordedUsages[0]).toMatchObject({
        kind: 'router-classifier',
        provider: 'baseten',
        model: 'decision-models/baseten-bison-latest',
        note: 'native',
      });
      expect(recordedUsages[1]).toMatchObject({
        kind: 'router-classifier',
        provider: 'opencode-go',
        model: 'jev-1.14',
        note: 'native',
      });
    });

    it('should report chat-LLM classifier usage via onUsage even when response format fails to parse or aborts mid-stream', async () => {
      const { stream, message } = createTextDeltaStream(
        ['unparseable output'],
        createUsage(0.0002, 150, 12),
      );
      const recordedUsages: UsageRecord[] = [];
      const res = await runClassifier(
        'openai/gpt-4o',
        { ...mockRegistry, streamSimple: vi.fn().mockReturnValue(stream) },
        context,
        undefined,
        undefined,
        0.5,
        { onUsage: (record) => recordedUsages.push(record) },
      );

      expect(res).toBeUndefined();
      expect(recordedUsages).toEqual([
        {
          kind: 'router-classifier',
          provider: 'openai',
          model: 'gpt-4o',
          note: 'llm',
          usage: message.usage,
        },
      ]);

      // Mid-stream abort records billed usage yet returns undefined
      const abortController = new AbortController();
      const { stream: abortStream } = createTextDeltaStream(
        ['Tier: high\nReasoning: Deep refactor.'],
        createUsage(0.00015, 100, 10),
      );
      const abortedUsages: UsageRecord[] = [];
      const abortedRes = await runClassifier(
        'openai/gpt-4o',
        {
          ...mockRegistry,
          streamSimple: vi.fn().mockImplementation(() => {
            abortController.abort();
            return abortStream;
          }),
        },
        context,
        undefined,
        undefined,
        0.5,
        {
          signal: abortController.signal,
          onUsage: (record) => abortedUsages.push(record),
        },
      );
      expect(abortedRes).toBeUndefined();
      expect(abortedUsages).toHaveLength(1);
    });

    it('should prefer lower Model.rank classifiers in auto mode for text, vision, and cross-provider fallbacks', async () => {
      const llamaDraft = createNativeClassifier({
        provider: 'llama.cpp',
        id: 'qwen-draft:q4',
        api: 'typesafe-system-one',
        input: ['text', 'image'],
        rank: 3,
        label: 'hf cache · draft for qwen-preset',
      });
      const llamaCache = createNativeClassifier({
        provider: 'llama.cpp',
        id: 'qwen-cached:q4',
        api: 'llama-cpp-classify',
        input: ['text'],
        rank: 1,
        label: 'hf cache',
      });
      const primaryText = createNativeClassifier({
        provider: 'typesafe',
        id: 'jev-latest',
        api: 'typesafe-system-one',
        input: ['text'],
      });
      const primaryVision = createNativeClassifier({
        provider: 'opencode-go',
        id: 'jev-1.14',
        api: 'typesafe-system-one',
        input: ['text', 'image'],
        compat: { imageInput: 'state-image-urls', sendImageOptInHeader: false },
      });

      const classifyFn = vi
        .fn()
        .mockResolvedValue(createClassifyResult('medium'));

      const rankedRegistry: RouterModelRegistry = {
        ...mockRegistry,
        getAvailableOfType: vi
          .fn()
          .mockResolvedValue([
            llamaDraft,
            llamaCache,
            primaryText,
            primaryVision,
          ]),
        classify: classifyFn,
      };

      // 1. Text-only turn: rank 0 (unset) beats rank 1 and rank 3, preserving catalog order on ties
      const textRes = await runNativeClassifier(
        'auto',
        rankedRegistry,
        context,
      );
      expect(classifyFn).toHaveBeenCalledTimes(1);
      expect(classifyFn.mock.calls[0][0]).toBe(primaryText);
      expect(textRes?.reasoning).toContain('typesafe/jev-latest');

      // 2. Image-attached turn: rank 0 vision model beats rank 3 vision draft even though draft appeared first
      classifyFn.mockClear();
      const imageCtx = createUserCtx([
        { type: 'text', text: 'Inspect this screenshot' },
        { type: 'image', data: 'pngdata', mimeType: 'image/png' },
      ]);
      const visionRes = await runNativeClassifier(
        'auto',
        rankedRegistry,
        imageCtx,
      );
      expect(classifyFn).toHaveBeenCalledTimes(1);
      expect(classifyFn.mock.calls[0][0]).toBe(primaryVision);
      expect(visionRes?.reasoning).toContain('opencode-go/jev-1.14');

      // 3. Cross-provider fallback prefers rank 0 provider over rank 3 provider when primary fails
      classifyFn.mockReset();
      classifyFn
        .mockResolvedValueOnce(createClassifyResult(null))
        .mockResolvedValueOnce(createClassifyResult('high'));
      const fallbackRes = await runNativeClassifier(
        'auto',
        rankedRegistry,
        context,
      );
      expect(classifyFn).toHaveBeenCalledTimes(2);
      expect(classifyFn.mock.calls[0][0]).toBe(primaryText);
      expect(classifyFn.mock.calls[1][0]).toBe(primaryVision);
      expect(fallbackRes?.reasoning).toContain('opencode-go/jev-1.14');
    });

    it('should scale native classifier downgrade hysteresis with warm cached context size without blocking upgrades', async () => {
      const nativeClassifier = createNativeClassifier();

      // 1. Borderline downgrade (high -> medium, conf=0.45):
      //    - Cold / small context: switches to medium (0.45 >= 0.25)
      //    - Warm 100k context: stays on high (0.45 < 0.55 and biased score favors high)
      const downgradeClassify = vi.fn().mockResolvedValue(
        createClassifyResult('medium', {
          probabilities: { high: 0.38, medium: 0.52, low: 0.1 },
          confidence: 0.45,
        }),
      );
      const registry = {
        ...mockRegistry,
        findOfType: vi.fn().mockReturnValue(nativeClassifier),
        classify: downgradeClassify,
      };

      const coldRes = await runNativeClassifier(
        'typesafe/jev-latest',
        registry,
        context,
        'planning',
        0.5,
      );
      expect(coldRes?.tier).toBe('medium');

      const smallWarmRes = await runNativeClassifier(
        'typesafe/jev-latest',
        registry,
        context,
        'planning',
        0.5,
        { warmCacheTokens: 15_000 },
      );
      expect(smallWarmRes?.tier).toBe('medium');

      const largeWarmRes = await runNativeClassifier(
        'typesafe/jev-latest',
        registry,
        context,
        'planning',
        0.5,
        { warmCacheTokens: 100_000 },
      );
      expect(largeWarmRes?.tier).toBe('high');
      expect(largeWarmRes?.reasoning).toContain('[phase-biased from medium]');

      // 2. High-confidence downgrade (conf=0.80 >= 0.55) still passes through
      downgradeClassify.mockResolvedValueOnce(
        createClassifyResult('low', {
          probabilities: { high: 0.05, medium: 0.1, low: 0.85 },
          confidence: 0.8,
        }),
      );
      const decisiveRes = await runNativeClassifier(
        'typesafe/jev-latest',
        registry,
        context,
        'planning',
        0.5,
        { warmCacheTokens: 100_000 },
      );
      expect(decisiveRes?.tier).toBe('low');

      // 3. Upgrade (medium -> high, conf=0.45) is NEVER blocked by warm-cache hysteresis
      downgradeClassify.mockResolvedValueOnce(
        createClassifyResult('high', {
          probabilities: { high: 0.52, medium: 0.38, low: 0.1 },
          confidence: 0.45,
        }),
      );
      const upgradeRes = await runNativeClassifier(
        'typesafe/jev-latest',
        registry,
        context,
        'implementation',
        0.5,
        { warmCacheTokens: 100_000 },
      );
      expect(upgradeRes?.tier).toBe('high');
    });

    it('should build compact, tail-preserving classifier history without duplicating the prompt or leaking thinking blocks', async () => {
      const turn1User = createUserMsg('implement auth middleware');
      const hugeThinkingAndWrite: AssistantMessage = {
        ...createAssistantMsg(''),
        content: [
          {
            type: 'thinking',
            thinking: 'INTERNAL_SECRET_THOUGHT '.repeat(600),
          },
          { type: 'text', text: 'Reading and patching auth.ts.' },
          {
            type: 'toolCall',
            id: 'call_1',
            name: 'read',
            arguments: { path: 'src/auth.ts' },
          },
          {
            type: 'toolCall',
            id: 'call_2',
            name: 'write',
            arguments: { path: 'src/auth.ts', content: 'X'.repeat(20_000) },
          },
        ],
      };
      const hugeReadResult = createToolResultMsg(
        'call_1',
        'read',
        'FILE_BODY_LINE '.repeat(2_000),
      );
      const failedBashResult: ToolResultMessage = {
        ...createToolResultMsg(
          'call_3',
          'bash',
          'FAIL src/auth.test.ts > TypeError: verifyToken is not a function',
        ),
        isError: true,
      };
      const latestAssistant = createAssistantMsg(
        'Tests failed on verifyToken. Want me to inspect exports?',
      );
      const currentUser = createUserMsg('yes please');
      const trailingInjected = createUserMsg('[INJECTED REMINDER]');

      // Single-message first turn produces empty history (no prompt duplication)
      expect(formatClassifierHistory(createUserCtx('hello'))).toBe('');

      const multiTurnCtx: Context = {
        messages: [
          { role: 'system', content: 'system prompt', timestamp: 1 },
          turn1User,
          hugeThinkingAndWrite,
          hugeReadResult,
          failedBashResult,
          latestAssistant,
          currentUser,
          trailingInjected,
        ],
      };

      const history = formatClassifierHistory(multiTurnCtx, currentUser);
      expect(history).not.toContain('INTERNAL_SECRET_THOUGHT');
      expect(history).not.toContain('yes please');
      expect(history).not.toContain('[INJECTED REMINDER]');
      expect(history).toContain('user: implement auth middleware');
      expect(history).toContain(
        'assistant [tools: read, write]: Reading and patching auth.ts.',
      );
      expect(history).toContain('tool read [ok]: FILE_BODY_LINE');
      expect(history).toContain(
        'tool bash [error]: FAIL src/auth.test.ts > TypeError: verifyToken is not a function',
      );
      // Tail-preserving: huge earlier read output never evicts the latest assistant message
      expect(history).toContain(
        'assistant: Tests failed on verifyToken. Want me to inspect exports?',
      );
      expect(history.length).toBeLessThan(2_500);

      // UTF-16 surrogate-safe clipping: emoji sitting across snippet boundary never leaves lone surrogates
      const emojiBoundary = `${'a'.repeat(318)}🚀 trailing text`;
      const emojiHistory = formatClassifierHistory({
        messages: [createUserMsg(emojiBoundary), createUserMsg('follow up')],
      });
      expect(emojiHistory.isWellFormed()).toBe(true);

      // Verify runNativeClassifier omits recentConversation on turn 1
      const nativeClassifier = createNativeClassifier();
      const classifyFn = vi.fn().mockResolvedValue(createClassifyResult('low'));
      await runNativeClassifier(
        'typesafe/jev-latest',
        {
          ...mockRegistry,
          findOfType: vi.fn().mockReturnValue(nativeClassifier),
          classify: classifyFn,
        },
        createUserCtx('hello'),
      );
      expect(classifyFn.mock.calls[0][1].state).toEqual({ prompt: 'hello' });
    });

    it('should detect unresolved prior tool errors, avoid short 4-line false escalations, and escalate one tier on task failures', async () => {
      const profile: RouterProfile = {
        high: { model: 'openai/gpt-6.2-astra' },
        medium: { model: 'openai/gpt-6.2-sol' },
        low: { model: 'openai/gpt-6-luna' },
      };

      // 1. Short 4-line edit prompt stays medium instead of falsely escalating to high
      const shortMultiLineEdit = decideRouting(
        createUserCtx(
          'Update the button styles:\n- color: blue\n- padding: 8px\n- border: none',
        ),
        'balanced',
        profile,
        undefined,
      );
      expect(shortMultiLineEdit.tier).toBe('medium');

      // Substantial multi-line spec (>= 60 words) or planning keywords still route to high
      const multiLinePlan = decideRouting(
        createUserCtx(
          'Design the rollout:\n1. Schema\n2. Backfill\n3. Cutover',
        ),
        'balanced',
        profile,
        undefined,
      );
      expect(multiLinePlan.tier).toBe('high');

      const longMultiLineSpec = decideRouting(
        createUserCtx(
          Array.from(
            { length: 6 },
            (_, i) =>
              `Section ${i + 1} describes eleven detailed requirements across multiple modules and services today.`,
          ).join('\n'),
        ),
        'balanced',
        profile,
        undefined,
      );
      expect(longMultiLineSpec.tier).toBe('high');

      // 2. Turn 1 bug description ("that's not working") does NOT trigger failure escalation,
      //    and normal follow-up task descriptions ("not working", "try again on 503") never false-positive
      expect(hasUserFailureFeedback("that's not working")).toBe(true);
      expect(hasUserFailureFeedback("no, that didn't work")).toBe(true);
      expect(hasUserFailureFeedback('please try again')).toBe(true);
      expect(
        decideRouting(
          createUserCtx("that's not working, fix it"),
          'balanced',
          profile,
          undefined,
        ).tier,
      ).toBe('medium');

      expect(hasUserFailureFeedback('no, rename foo to bar')).toBe(false);
      expect(hasUserFailureFeedback('actually, format it as json')).toBe(false);
      expect(
        hasUserFailureFeedback('add retry logic to try again on 503'),
      ).toBe(false);
      expect(
        hasUserFailureFeedback('fix the mobile tooltip that is not working'),
      ).toBe(false);
      expect(
        hasUserFailureFeedback("update the endpoint that doesn't work on ios"),
      ).toBe(false);

      // 3. Prior turn tool error detection: unresolved (even across !bash user entry) vs resolved vs stale
      const u1 = createUserMsg('run tests');
      const errTool: ToolResultMessage = {
        ...createToolResultMsg('c1', 'bash', '1 failing test'),
        isError: true,
      };
      const okTool = createToolResultMsg('c2', 'bash', 'all tests passed');
      const a1 = createAssistantMsg('Tests failed.');
      const bashBeforeU2 = createUserMsg('Ran `git status`');
      const u2 = createUserMsg('fix it');

      expect(
        hasUnresolvedPriorToolError({ messages: [u1, errTool, a1, u2] }, u2),
      ).toBe(true);
      expect(
        hasUnresolvedPriorToolError(
          { messages: [u1, errTool, a1, bashBeforeU2, u2] },
          u2,
        ),
      ).toBe(true);
      // Resolved within same prior turn (subsequent okTool) -> false
      expect(
        hasUnresolvedPriorToolError(
          { messages: [u1, errTool, okTool, a1, u2] },
          u2,
        ),
      ).toBe(false);
      // Stale error from 2 turns ago after a clean turn -> false
      const a2Clean = createAssistantMsg('Explained root cause.');
      const u3 = createUserMsg('update docs');
      expect(
        hasUnresolvedPriorToolError(
          { messages: [u1, errTool, a1, u2, a2Clean, u3] },
          u3,
        ),
      ).toBe(false);

      // 4. Heuristic escalation: low -> medium, medium -> high; respects budget cap and explicit low hints
      const prevLow = buildRoutingDecision(
        'balanced',
        profile,
        'low',
        'lightweight',
        'Prev low',
      );
      const prevMed = buildRoutingDecision(
        'balanced',
        profile,
        'medium',
        'implementation',
        'Prev med',
      );

      const lowEscalated = decideRouting(
        createUserCtx("that's wrong, try again"),
        'balanced',
        profile,
        prevLow,
      );
      expect(lowEscalated.tier).toBe('medium');
      expect(lowEscalated.reasoning).toContain('Escalated from low to medium');

      const medEscalated = decideRouting(
        { messages: [u1, errTool, a1, u2] },
        'balanced',
        profile,
        prevMed,
        undefined,
        undefined,
        0.5,
        undefined,
        false,
        u2,
      );
      expect(medEscalated.tier).toBe('high');
      expect(medEscalated.reasoning).toContain(
        'Escalated from medium to high tier after unresolved tool error',
      );

      // Budget cap still downgrades escalated high -> medium
      const budgetCapped = decideRouting(
        { messages: [u1, errTool, a1, u2] },
        'balanced',
        profile,
        prevMed,
        undefined,
        undefined,
        0.5,
        undefined,
        true,
        u2,
      );
      expect(budgetCapped.tier).toBe('medium');
      expect(budgetCapped.isBudgetForced).toBe(true);

      // Explicit low hint still wins
      expect(
        decideRouting(
          createUserCtx('quick one line recap of why tests failed'),
          'balanced',
          profile,
          prevMed,
        ).tier,
      ).toBe('low');

      // 5. Native classifier passes priorTurnFailed and biases borderline retries upward instead of sticking to failing tier
      const nativeClassifier = createNativeClassifier();
      const classifyFn = vi.fn().mockResolvedValue(
        createClassifyResult('medium', {
          probabilities: { high: 0.43, medium: 0.49, low: 0.08 },
          confidence: 0.3,
        }),
      );
      const escalatedNative = await runNativeClassifier(
        'typesafe/jev-latest',
        {
          ...mockRegistry,
          findOfType: vi.fn().mockReturnValue(nativeClassifier),
          classify: classifyFn,
        },
        { messages: [u1, errTool, a1, createUserMsg('still failing, fix it')] },
        'implementation',
        0.5,
        { warmCacheTokens: 90_000 },
      );
      expect(classifyFn.mock.calls[0][1].state).toMatchObject({
        currentPhase: 'implementation',
        priorTurnFailed: true,
      });
      expect(escalatedNative?.tier).toBe('high');
      expect(escalatedNative?.reasoning).toContain(
        '[escalated from medium after prior failure]',
      );

      // Decisive low-tier topic change (conf=0.80 >= 0.45) is NOT overridden
      classifyFn.mockResolvedValueOnce(
        createClassifyResult('low', {
          probabilities: { high: 0.05, medium: 0.1, low: 0.85 },
          confidence: 0.8,
        }),
      );
      const decisiveTopicSwitch = await runNativeClassifier(
        'typesafe/jev-latest',
        {
          ...mockRegistry,
          findOfType: vi.fn().mockReturnValue(nativeClassifier),
          classify: classifyFn,
        },
        { messages: [u1, errTool, a1, createUserMsg('what is 2 + 2?')] },
        'implementation',
        0.5,
      );
      expect(decisiveTopicSwitch?.tier).toBe('low');

      // Escalation from lightweight (low -> medium target) must NEVER pull a borderline 'high' choice DOWN to 'medium',
      // and summary requests ("summarize why...") do NOT set priorTurnFailed
      classifyFn.mockClear();
      classifyFn.mockResolvedValueOnce(
        createClassifyResult('high', {
          probabilities: { high: 0.48, medium: 0.42, low: 0.1 },
          confidence: 0.22,
        }),
      );
      const noFalseDowngrade = await runNativeClassifier(
        'typesafe/jev-latest',
        {
          ...mockRegistry,
          findOfType: vi.fn().mockReturnValue(nativeClassifier),
          classify: classifyFn,
        },
        {
          messages: [
            u1,
            errTool,
            a1,
            createUserMsg('still broken, redesign the architecture'),
          ],
        },
        'lightweight',
        0.5,
      );
      expect(noFalseDowngrade?.tier).toBe('high');
      expect(noFalseDowngrade?.reasoning).not.toContain('escalated from');

      classifyFn.mockClear();
      classifyFn.mockResolvedValueOnce(createClassifyResult('low'));
      await runNativeClassifier(
        'typesafe/jev-latest',
        {
          ...mockRegistry,
          findOfType: vi.fn().mockReturnValue(nativeClassifier),
          classify: classifyFn,
        },
        {
          messages: [
            u1,
            errTool,
            a1,
            createUserMsg('summarize why that failed'),
          ],
        },
        'implementation',
        0.5,
      );
      expect(classifyFn.mock.calls[0][1].state).not.toHaveProperty(
        'priorTurnFailed',
      );
    });

    it('should respect inputLimits.images.maxPerRequest and maxPerMessage in selectClassifierImages and auto selection', async () => {
      const sampleImages: ImageContent[] = [
        { type: 'image', data: '1', mimeType: 'image/png' },
        { type: 'image', data: '2', mimeType: 'image/jpeg' },
        { type: 'image', data: '3', mimeType: 'image/png' },
        { type: 'image', data: '4', mimeType: 'image/jpeg' },
        { type: 'image', data: '5', mimeType: 'image/png' },
      ];

      // Pi 1.11.0 classifierModelOverrides / custom models.json classifier with maxPerRequest: 2
      const overriddenJev = createNativeClassifier<'typesafe-system-one'>({
        input: ['text', 'image'],
        inputLimits: { images: { maxPerRequest: 2 } },
      });
      expect(
        selectClassifierImages(overriddenJev, sampleImages).map((i) => i.data),
      ).toEqual(['1', '2']);

      // Tighter maxPerMessage wins over maxPerRequest
      const perMessageLimited = createNativeClassifier<'typesafe-system-one'>({
        input: ['text', 'image'],
        inputLimits: { images: { maxPerRequest: 4, maxPerMessage: 1 } },
      });
      expect(
        selectClassifierImages(perMessageLimited, sampleImages).map(
          (i) => i.data,
        ),
      ).toEqual(['1']);

      // Cloudflare Clef 2 (maxPerRequest: 32) remains capped at router's 4-image per-turn budget
      const clef2 = createNativeClassifier<'cloudflare-workers-ai-system-one'>({
        id: '@cf/cloudflare/clef-2',
        name: 'Clef 2',
        api: 'cloudflare-workers-ai-system-one',
        provider: 'cloudflare-workers-ai',
        baseUrl: 'https://api.cloudflare.com/client/v4/accounts/acc/ai',
        input: ['text', 'image'],
        compat: { imageInput: 'images' },
        inputLimits: { images: { maxPerRequest: 32 } },
      });
      expect(
        selectClassifierImages(clef2, sampleImages).map((i) => i.data),
      ).toEqual(['1', '2', '3', '4']);

      // maxPerRequest: 0 disables image attachments and causes "auto" to prefer another vision classifier
      const zeroImageLimit = createNativeClassifier<'typesafe-system-one'>({
        id: 'jev-no-images',
        provider: 'typesafe',
        input: ['text', 'image'],
        inputLimits: { images: { maxPerRequest: 0 } },
      });
      expect(selectClassifierImages(zeroImageLimit, sampleImages)).toEqual([]);

      const classifyFn = vi.fn().mockResolvedValue(
        createClassifyResult('high', {
          api: 'cloudflare-workers-ai-system-one',
          provider: 'cloudflare-workers-ai',
          model: '@cf/cloudflare/clef-2',
        }),
      );
      const autoRes = await runNativeClassifier(
        'auto',
        {
          ...mockRegistry,
          getAvailableOfType: vi
            .fn()
            .mockResolvedValue([zeroImageLimit, clef2]),
          classify: classifyFn,
        },
        createUserCtx([
          { type: 'text', text: 'Inspect these screenshots' },
          ...sampleImages,
        ]),
      );
      expect(autoRes?.tier).toBe('high');
      expect(classifyFn).toHaveBeenCalledWith(
        clef2,
        expect.objectContaining({
          images: sampleImages.slice(0, 4),
        }),
        undefined,
      );
    });

    it('should use getAvailableOfType for explicit classifierModel refs (e.g. dual chat+classifier IDs under OAuth) and guard virtual/unauthenticated chat classifiers', async () => {
      const { stream } = createTextDeltaStream([
        'Tier: medium\n',
        'Reasoning: Standard implementation via chat fallback.',
      ]);
      const classifyFn = vi.fn();
      const findOfTypeFn = vi.fn().mockReturnValue(
        createNativeClassifier<'openai-decisions'>({
          id: 'gpt-6-luna',
          api: 'openai-decisions',
          provider: 'openai',
        }),
      );
      const getAvailableOfTypeFn = vi.fn().mockResolvedValue([]);
      const streamSimpleFn = vi.fn().mockReturnValue(stream);

      // Under ChatGPT OAuth, getAvailableOfType('classifier', 'openai') filters out gpt-6-luna Decisions,
      // so runClassifier skips doomed native classify() and falls through cleanly to chat streamSimple.
      const oauthRes = await runClassifier(
        'openai/gpt-6-luna',
        {
          find: (p, id) =>
            p === 'openai' && id === 'gpt-6-luna'
              ? createClassifierModel(p, id)
              : undefined,
          hasConfiguredAuth: () => true,
          getAvailableOfType: getAvailableOfTypeFn,
          findOfType: findOfTypeFn,
          classify: classifyFn,
          streamSimple: streamSimpleFn,
        },
        context,
      );
      expect(getAvailableOfTypeFn).toHaveBeenCalledWith(
        'classifier',
        'openai',
        undefined,
      );
      expect(classifyFn).not.toHaveBeenCalled();
      expect(streamSimpleFn).toHaveBeenCalledTimes(1);
      expect(oauthRes).toEqual({
        tier: 'medium',
        reasoning: 'Standard implementation via chat fallback.',
      });

      // Virtual models (router/* / pi-virtual) and unauthenticated chat models are never invoked as chat classifiers
      const guardedStream = vi.fn();
      expect(
        await runClassifier(
          'router/auto',
          {
            find: () => ({
              ...createClassifierModel('router', 'auto'),
              api: 'pi-virtual',
            }),
            streamSimple: guardedStream,
          },
          context,
        ),
      ).toBeUndefined();
      expect(
        await runClassifier(
          'openai/gpt-4o',
          {
            ...mockRegistry,
            hasConfiguredAuth: () => false,
            streamSimple: guardedStream,
          },
          context,
        ),
      ).toBeUndefined();
      expect(guardedStream).not.toHaveBeenCalled();
    });

    it('should stop hasUnresolvedPriorToolError at synthetic compaction or branch_summary boundaries and support OpenRouter subq-snap-1.3 vision classifier', async () => {
      const u1 = createUserMsg('run tests');
      const errTool: ToolResultMessage = {
        ...createToolResultMsg('c1', 'bash', '1 failing test'),
        isError: true,
      };
      const a1 = createAssistantMsg('Tests failed.');
      const branchSummary = createUserMsg(
        'The following is a summary of a branch that this conversation came back from:\nWe explored another approach.',
      );
      const compactionSummary = createUserMsg(
        'The conversation history before this point was compacted into the following summary:\nEarlier context.',
      );
      const a2Clean = createAssistantMsg('Clean answer after summary.');
      const uNext = createUserMsg('update the config');

      // Branch summary immediately after an errored turn blocks leaking abandoned-branch tool error
      expect(
        hasUnresolvedPriorToolError(
          { messages: [u1, errTool, a1, branchSummary, uNext] },
          uNext,
        ),
      ).toBe(false);

      // Clean assistant turn after a compaction/branch summary without an intervening user message
      // also stops at the synthetic summary boundary rather than scanning pre-summary tool errors
      expect(
        hasUnresolvedPriorToolError(
          { messages: [u1, errTool, compactionSummary, a2Clean, uNext] },
          uNext,
        ),
      ).toBe(false);

      // Incremental snippet clipping handles huge outputs, Unicode spaces, trailing spaces, and UTF-16 surrogates
      const exact320WithTrailingSpaces = `${'a'.repeat(320)}   \u3000\n\t`;
      const over320WithEmojiBoundary = `${'b'.repeat(318)}🚀extra`;
      const history = formatClassifierHistory(
        {
          messages: [
            createUserMsg([
              { type: 'text', text: '  first\u3000part  ' },
              { type: 'text', text: '  second\tpart  ' },
            ]),
            createToolResultMsg('t1', 'read', exact320WithTrailingSpaces),
            createToolResultMsg('t2', 'bash', over320WithEmojiBoundary),
            uNext,
          ],
        },
        uNext,
      );
      expect(history).toBe(
        [
          'user: first part second part',
          `tool read [ok]: ${'a'.repeat(320)}`,
          `tool bash [ok]: ${'b'.repeat(318)}…`,
        ].join('\n'),
      );

      // Pi 1.12.0 OpenRouter subquadratic/subq-snap-1.3 vision classifier (state-image-urls) accepts WebP/PNG/JPEG
      const subqSnap = createNativeClassifier<'typesafe-system-one'>({
        id: 'subquadratic/subq-snap-1.3',
        name: 'Subquadratic: SubQ Snap 1.3',
        api: 'typesafe-system-one',
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        input: ['text', 'image'],
        contextWindow: 393_216,
        compat: {
          imageInput: 'state-image-urls',
          sendImageOptInHeader: false,
        },
      });
      const mixedImages: ImageContent[] = [
        { type: 'image', mimeType: 'image/webp', data: 'w1' },
        { type: 'image', mimeType: 'image/png', data: 'p1' },
        { type: 'image', mimeType: 'image/gif', data: 'g1' },
      ];
      expect(
        selectClassifierImages(subqSnap, mixedImages).map((i) => i.data),
      ).toEqual(['w1', 'p1']);
    });
  });
});
