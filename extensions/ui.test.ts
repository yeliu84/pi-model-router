import { describe, it, expect, vi } from 'vitest';
import {
  formatDecision,
  formatPinSummary,
  formatThinkingSummary,
  formatModelRef,
  formatCooldownSummary,
  updateStatus,
} from './ui';
import type {
  RoutingDecision,
  RouterConfig,
  ModelCooldownEntry,
} from './types';

const createDecision = (
  overrides: Partial<RoutingDecision> = {},
): RoutingDecision => ({
  profile: 'balanced',
  tier: 'medium',
  phase: 'implementation',
  targetProvider: 'openai',
  targetModelId: 'gpt-4o-mini',
  targetLabel: 'openai/gpt-4o-mini',
  reasoning: 'implementation work',
  thinking: 'medium',
  timestamp: Date.now(),
  ...overrides,
});

describe('ui.ts', () => {
  it('should format decision, pins, thinking overrides, and model refs', () => {
    expect(
      formatDecision(
        createDecision({
          tier: 'high',
          phase: 'planning',
          targetProvider: 'google',
          targetModelId: 'gemini-2.5-pro',
          targetLabel: 'google/gemini-2.5-pro',
          reasoning: 'Exploratory prompts',
          thinking: 'high',
        }),
      ),
    ).toBe(
      'balanced: high -> google/gemini-2.5-pro [high] (Exploratory prompts)',
    );

    expect(formatPinSummary({ cheap: 'low', balanced: 'medium' })).toBe(
      'balanced:medium, cheap:low',
    );
    expect(formatPinSummary({})).toBe('none');

    expect(
      formatThinkingSummary({
        balanced: { high: 'xhigh', medium: 'low' },
        cheap: { low: 'off' },
      }),
    ).toBe('balanced(high:xhigh,medium:low), cheap(low:off)');
    expect(formatThinkingSummary({})).toBe('none');

    expect(formatModelRef('openai/gpt-4o')).toBe('openai/gpt-4o');
    expect(formatModelRef(undefined)).toBe('none');
  });

  describe('updateStatus', () => {
    const buildMockCtx = () => ({
      ui: {
        setStatus: vi.fn<(key: string, text: string | undefined) => void>(),
        setWidget:
          vi.fn<(key: string, content: string[] | undefined) => void>(),
        theme: {
          fg: (color: string, text: string) => `[${color}]${text}[/${color}]`,
        },
      },
    });

    const mockConfig: RouterConfig = {
      maxSessionBudget: 10.0,
      profiles: {},
    };

    it('should clear status and widget when disabled', () => {
      const ctx = buildMockCtx();
      updateStatus(
        ctx,
        false,
        'balanced',
        {},
        {},
        undefined,
        undefined,
        0,
        false,
        mockConfig,
      );

      expect(ctx.ui.setStatus).toHaveBeenCalledWith('router', undefined);
      expect(ctx.ui.setWidget).toHaveBeenCalledWith('router', undefined);
    });

    it('should show waiting status when enabled without a matching decision', () => {
      const ctx = buildMockCtx();
      updateStatus(
        ctx,
        true,
        'balanced',
        {},
        {},
        undefined,
        undefined,
        0,
        false,
        mockConfig,
      );
      expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(
        'router',
        '🚥 router:balanced -> waiting',
      );

      updateStatus(
        ctx,
        true,
        'balanced',
        {},
        {},
        createDecision({ profile: 'other-profile' }),
        undefined,
        0,
        false,
        mockConfig,
      );
      expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(
        'router',
        '🚥 router:balanced -> waiting',
      );
    });

    it('should render status and widget lines for active decisions, pins, fallback, and budget formatting', () => {
      const ctx = buildMockCtx();
      updateStatus(
        ctx,
        true,
        'balanced',
        { balanced: 'high', cheap: 'low' },
        { balanced: { high: 'xhigh' } },
        createDecision({
          tier: 'high',
          phase: 'planning',
          targetProvider: 'google',
          targetModelId: 'gemini-2.5-pro',
          targetLabel: 'google/gemini-2.5-pro',
          thinking: 'high',
        }),
        undefined,
        0.005,
        true,
        mockConfig,
      );

      expect(ctx.ui.setStatus).toHaveBeenCalledWith(
        'router',
        '🚥 router:balanced [pin:high] -> high -> google/gemini-2.5-pro (xhigh)',
      );
      const widgetLines = vi.mocked(ctx.ui.setWidget).mock.calls[0][1];
      expect(widgetLines).toContain('[dim]Router: enabled[/dim]');
      expect(widgetLines).toContain('[dim]Profile: balanced (active)[/dim]');
      expect(widgetLines).toContain('[dim]Pin: high[/dim]');
      expect(widgetLines).toContain('[dim]Cost: $0.0050 / $10.00[/dim]');
      expect(widgetLines).toContain(
        '[dim]Route: high -> google/gemini-2.5-pro (xhigh)[/dim]',
      );
      expect(widgetLines).toContain('[dim]Phase: planning[/dim]');
      expect(widgetLines).toContain(
        '[dim]Pins: balanced:high, cheap:low[/dim]',
      );

      // Disabled widget shows lastNonRouterModel as Fallback
      const disabledCtx = buildMockCtx();
      updateStatus(
        disabledCtx,
        false,
        'balanced',
        {},
        {},
        undefined,
        'anthropic/claude-3.5-sonnet',
        0.1,
        true,
        mockConfig,
      );
      expect(disabledCtx.ui.setStatus).toHaveBeenCalledWith(
        'router',
        undefined,
      );
      const disabledLines = vi.mocked(disabledCtx.ui.setWidget).mock
        .calls[0][1];
      expect(disabledLines).toContain('[dim]Router: disabled[/dim]');
      expect(disabledLines).toContain(
        '[dim]Fallback: anthropic/claude-3.5-sonnet[/dim]',
      );

      // Budget denominator omitted when maxSessionBudget is undefined or 0
      for (const maxSessionBudget of [undefined, 0]) {
        const budgetCtx = buildMockCtx();
        updateStatus(
          budgetCtx,
          true,
          'balanced',
          {},
          {},
          createDecision(),
          undefined,
          0.5,
          true,
          { maxSessionBudget, profiles: {} },
        );
        expect(vi.mocked(budgetCtx.ui.setWidget).mock.calls[0][1]).toContain(
          '[dim]Cost: $0.5000[/dim]',
        );
      }
    });

    it('should format active cooldowns in widget and ignore expired entries', () => {
      const now = Date.now();
      const cooldowns = new Map<string, ModelCooldownEntry>([
        ['openai/gpt-6.2-sol', { until: now + 29_200, status: 429 }],
        ['anthropic/claude-opus-5-5', { until: now - 1_000, status: 429 }],
      ]);

      expect(formatCooldownSummary(cooldowns, now)).toBe(
        'openai/gpt-6.2-sol (30s)',
      );

      const ctx = buildMockCtx();
      updateStatus(
        ctx,
        true,
        'balanced',
        {},
        {},
        undefined,
        undefined,
        0,
        true,
        mockConfig,
        cooldowns,
      );

      const widgetLines = vi.mocked(ctx.ui.setWidget).mock.calls[0][1]!;
      expect(
        widgetLines.some((line) =>
          line.includes('Cooldowns: openai/gpt-6.2-sol'),
        ),
      ).toBe(true);
    });

    it('should render active route status when pinned to an unconfigured tier or budget-downgraded from high, while showing waiting before re-routing', () => {
      const twoTierConfig: RouterConfig = {
        maxSessionBudget: 1.0,
        profiles: {
          cheap: {
            medium: { model: 'openai/gpt-6-luna', thinking: 'low' },
            low: { model: 'google/gemini-flash-lite-latest', thinking: 'off' },
          },
          balanced: {
            high: { model: 'anthropic/claude-opus-5-6', thinking: 'high' },
            medium: {
              model: 'anthropic/claude-sonnet-5-6',
              thinking: 'medium',
            },
          },
        },
      };

      // 1. Pinned to unconfigured 'high' on 2-tier 'cheap' resolves to 'medium' and displays routed target
      const cheapCtx = buildMockCtx();
      updateStatus(
        cheapCtx,
        true,
        'cheap',
        { cheap: 'high' },
        {},
        createDecision({
          profile: 'cheap',
          tier: 'medium',
          targetProvider: 'openai',
          targetModelId: 'gpt-6-luna',
          targetLabel: 'openai/gpt-6-luna',
          thinking: 'low',
        }),
        undefined,
        0,
        false,
        twoTierConfig,
      );
      expect(cheapCtx.ui.setStatus).toHaveBeenLastCalledWith(
        'router',
        '🚥 router:cheap [pin:high] -> medium -> openai/gpt-6-luna (low)',
      );

      // 2. Pinned to 'high' on 3-tier 'balanced' before next turn runs (normal medium decision) shows waiting
      const pendingPinCtx = buildMockCtx();
      updateStatus(
        pendingPinCtx,
        true,
        'balanced',
        { balanced: 'high' },
        {},
        createDecision({ profile: 'balanced', tier: 'medium' }),
        undefined,
        0.2,
        false,
        twoTierConfig,
      );
      expect(pendingPinCtx.ui.setStatus).toHaveBeenLastCalledWith(
        'router',
        '🚥 router:balanced [pin:high] -> waiting',
      );

      // 3. Pinned to 'high' on 'balanced' after maxSessionBudget downgraded high -> medium displays routed target
      const budgetForcedCtx = buildMockCtx();
      updateStatus(
        budgetForcedCtx,
        true,
        'balanced',
        { balanced: 'high' },
        {},
        createDecision({
          profile: 'balanced',
          tier: 'medium',
          targetProvider: 'anthropic',
          targetModelId: 'claude-sonnet-5-6',
          targetLabel: 'anthropic/claude-sonnet-5-6',
          thinking: 'medium',
          isBudgetForced: true,
        }),
        undefined,
        1.25,
        false,
        twoTierConfig,
      );
      expect(budgetForcedCtx.ui.setStatus).toHaveBeenLastCalledWith(
        'router',
        '🚥 router:balanced [pin:high] -> medium -> anthropic/claude-sonnet-5-6 (medium)',
      );
    });
  });
});
