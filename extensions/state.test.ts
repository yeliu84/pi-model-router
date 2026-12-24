import { describe, it, expect } from 'vitest';
import {
  isRouterPersistedState,
  isRoutingDecision,
  buildPersistedState,
  cloneThinkingByProfile,
  sanitizePinByProfile,
  serializePersistedStateSnapshot,
  isSameVirtualRouterState,
} from './state';
import type { RoutingDecision, VirtualRouterState } from './types';

describe('state.ts', () => {
  describe('isRouterPersistedState', () => {
    it('should return false for non-objects or null', () => {
      expect(isRouterPersistedState(null)).toBe(false);
      expect(isRouterPersistedState('string')).toBe(false);
      expect(isRouterPersistedState(123)).toBe(false);
    });

    it('should return false if required properties are missing or wrong type', () => {
      expect(isRouterPersistedState({ enabled: true })).toBe(false);
      expect(
        isRouterPersistedState({
          enabled: 'yes',
          selectedProfile: 'p',
          timestamp: 123,
        }),
      ).toBe(false);
    });

    it('should return true for valid persisted state objects', () => {
      const state = {
        enabled: true,
        selectedProfile: 'balanced',
        timestamp: Date.now(),
      };
      expect(isRouterPersistedState(state)).toBe(true);
    });
  });

  describe('buildPersistedState', () => {
    it('should build a state object matching the interface requirements', () => {
      const decision: RoutingDecision = {
        profile: 'balanced',
        tier: 'high',
        phase: 'planning',
        targetProvider: 'google',
        targetModelId: 'gemini-2.5-pro',
        targetLabel: 'google/gemini-2.5-pro',
        reasoning: 'Rules matched',
        thinking: 'high',
        timestamp: Date.now(),
      };

      const state = buildPersistedState(
        true,
        'balanced',
        { balanced: 'high' },
        { balanced: { high: 'xhigh' } },
        true,
        false,
        [decision],
        decision,
        'openai/gpt-4o',
        0.0045,
      );

      expect(state.enabled).toBe(true);
      expect(state.selectedProfile).toBe('balanced');
      expect(state.pinTier).toBe('high');
      expect(state.pinByProfile).toEqual({ balanced: 'high' });
      expect(state.thinkingByProfile).toEqual({ balanced: { high: 'xhigh' } });
      expect(state.debugEnabled).toBe(true);
      expect(state.widgetEnabled).toBe(false);
      expect(state.debugHistory).toEqual([decision]);
      expect(state.lastPhase).toBe('planning');
      expect(state.lastDecision).toEqual(decision);
      expect(state.lastNonRouterModel).toBe('openai/gpt-4o');
      expect(state.accumulatedCost).toBe(0.0045);
      expect(state.timestamp).toBeGreaterThan(0);
    });

    it('should handle undefined selectedProfile', () => {
      const state = buildPersistedState(
        false,
        undefined,
        {},
        {},
        false,
        false,
        [],
        undefined,
        undefined,
        0,
      );
      expect(state.selectedProfile).toBe('');
      expect(state.pinTier).toBeUndefined();
    });

    it('should isolate nested thinkingByProfile maps and debugHistory from later in-place mutations', () => {
      const thinkingByProfile: {
        balanced?: { high?: 'high' | 'xhigh' };
      } = { balanced: { high: 'high' } };
      const debugHistory: RoutingDecision[] = [
        {
          profile: 'balanced',
          tier: 'high',
          phase: 'planning',
          targetProvider: 'openai',
          targetModelId: 'gpt-6.2-astra',
          targetLabel: 'openai/gpt-6.2-astra',
          reasoning: 'Planning',
          thinking: 'high',
          timestamp: 1000,
        },
      ];

      const persisted = buildPersistedState(
        true,
        'balanced',
        {},
        thinkingByProfile,
        false,
        false,
        debugHistory,
        debugHistory[0],
        undefined,
        0,
      );

      thinkingByProfile.balanced!.high = 'xhigh';
      debugHistory.length = 0;

      expect(persisted.thinkingByProfile).toEqual({
        balanced: { high: 'high' },
      });
      expect(persisted.debugHistory).toHaveLength(1);
    });
  });

  describe('serializePersistedStateSnapshot & isSameVirtualRouterState', () => {
    const baseDecision: RoutingDecision = {
      profile: 'balanced',
      tier: 'medium',
      phase: 'implementation',
      targetProvider: 'openai',
      targetModelId: 'gpt-6.2-sol',
      targetLabel: 'openai/gpt-6.2-sol',
      reasoning: 'Preserved openai/gpt-6.2-sol for continuation.',
      thinking: 'medium',
      timestamp: 1000,
    };

    it('should serialize identical snapshots regardless of timestamps or omitted false flags', () => {
      const stateA = {
        ...buildPersistedState(
          true,
          'balanced',
          {},
          {},
          false,
          false,
          [baseDecision],
          baseDecision,
          undefined,
          0.01,
        ),
        timestamp: 1000,
      };
      const decisionWithFalseFlags: RoutingDecision = {
        ...baseDecision,
        isFallback: false,
        isClassifier: false,
        isBudgetForced: false,
        isRuleMatched: false,
        timestamp: 2000,
      };
      const stateB = {
        ...buildPersistedState(
          true,
          'balanced',
          {},
          {},
          false,
          false,
          [decisionWithFalseFlags],
          decisionWithFalseFlags,
          undefined,
          0.01,
        ),
        timestamp: 2000,
      };

      expect(serializePersistedStateSnapshot(stateA)).toBe(
        serializePersistedStateSnapshot(stateB),
      );
    });

    it('should detect equivalent and differing VirtualRouterState objects', () => {
      const prev: VirtualRouterState = {
        phase: 'implementation',
        tier: 'medium',
        lastDecision: baseDecision,
      };
      const sameNext: VirtualRouterState = {
        phase: 'implementation',
        tier: 'medium',
        lastDecision: {
          ...baseDecision,
          timestamp: 9999,
          isFallback: false,
        },
      };
      const changedNext: VirtualRouterState = {
        ...sameNext,
        lastDecision: {
          ...sameNext.lastDecision,
          isFallback: true,
        },
      };

      expect(isSameVirtualRouterState(undefined, prev)).toBe(false);
      expect(
        isSameVirtualRouterState(
          {
            phase: 'implementation',
            tier: 'medium',
          } as VirtualRouterState,
          prev,
        ),
      ).toBe(false);
      expect(isSameVirtualRouterState(prev, sameNext)).toBe(true);
      expect(isSameVirtualRouterState(prev, changedNext)).toBe(false);
    });

    it('should sanitize malformed persisted pins, thinking maps, and decisions', () => {
      const malformedPins = JSON.parse(
        '{"__proto__":"high","balanced":"medium","bad":"toString"}',
      ) as unknown;
      expect(sanitizePinByProfile(malformedPins)).toEqual({
        balanced: 'medium',
      });

      const malformedThinking = JSON.parse(
        '{"__proto__":{"high":"high"},"balanced":{"high":"xhigh","bad":"low","low":"invalid"},"corrupt":"string","empty":{}}',
      ) as unknown;
      expect(cloneThinkingByProfile(malformedThinking)).toEqual({
        balanced: { high: 'xhigh' },
      });

      expect(isRoutingDecision(baseDecision)).toBe(true);
      expect(isRoutingDecision({ ...baseDecision, tier: 'toString' })).toBe(
        false,
      );
      expect(isRoutingDecision({ ...baseDecision, profile: '__proto__' })).toBe(
        false,
      );
      expect(isRoutingDecision({ ...baseDecision, profile: 'toString' })).toBe(
        false,
      );
      expect(isRoutingDecision({ ...baseDecision, targetProvider: '  ' })).toBe(
        false,
      );
      expect(isRoutingDecision({ ...baseDecision, targetModelId: '' })).toBe(
        false,
      );
      expect(
        isRouterPersistedState({
          enabled: true,
          selectedProfile: 'balanced',
          timestamp: Number.NaN,
        }),
      ).toBe(false);
    });
  });
});
