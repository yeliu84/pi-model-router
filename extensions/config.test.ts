import { describe, it, expect, vi } from 'vitest';
import {
  parseConfigFile,
  resolveModelRef,
  mergeConfig,
  parseCanonicalModelRef,
  normalizeModelsMap,
  normalizeTierConfig,
  normalizeConfig,
  loadRouterConfig,
  profileNames,
  resolveProfileName,
  resolveContextWindow,
  resolveMaxTokens,
  resolveThinkingLevels,
  collectProfileThinkingLevels,
  getUnsupportedTiers,
  applyThinkingOverride,
  clampThinkingLevel,
  isObjectRecord,
  isThinkingLevel,
  isRouterTier,
} from './config';
import type {
  RouterConfig,
  RouterProfile,
  ModelDefinition,
  RoutedTierConfig,
  RouterModelCapabilityLookup,
} from './types';

vi.mock('@earendil-works/pi-coding-agent', () => ({
  getAgentDir: () => '/mock/agent/dir',
}));

vi.mock('node:fs', () => ({
  existsSync: (path: string) =>
    path.includes('exists') || path.includes('model-router.json'),
  readFileSync: (path: string) => {
    if (path.includes('invalid-json')) {
      return '{invalid';
    }
    if (path.includes('not-object')) {
      return '123';
    }
    if (
      path.includes('global') ||
      (path.endsWith('model-router.json') && !path.includes('.pi'))
    ) {
      return JSON.stringify({
        debug: true,
        profiles: {
          globalProfile: {
            medium: { model: 'openai/gpt-4o' },
          },
        },
      });
    }
    if (
      path.includes('project') ||
      path.includes('.pi/model-router.json') ||
      path.includes('.pi\\model-router.json')
    ) {
      return JSON.stringify({
        profiles: {
          projectProfile: {
            high: { model: 'google/gemini-1.5-pro' },
          },
        },
      });
    }
    return '{}';
  },
}));

describe('config.ts', () => {
  describe('type guards', () => {
    it('isObjectRecord should validate objects', () => {
      expect(isObjectRecord({})).toBe(true);
      expect(isObjectRecord({ a: 1 })).toBe(true);
      expect(isObjectRecord(null)).toBe(false);
      expect(isObjectRecord('string')).toBe(false);
      expect(isObjectRecord([])).toBe(false);
    });

    it('isThinkingLevel should validate thinking levels', () => {
      expect(isThinkingLevel('off')).toBe(true);
      expect(isThinkingLevel('high')).toBe(true);
      expect(isThinkingLevel('xhigh')).toBe(true);
      expect(isThinkingLevel('invalid')).toBe(false);
      expect(isThinkingLevel(123)).toBe(false);
    });

    it('isRouterTier should validate tiers', () => {
      expect(isRouterTier('high')).toBe(true);
      expect(isRouterTier('medium')).toBe(true);
      expect(isRouterTier('low')).toBe(true);
      expect(isRouterTier('auto')).toBe(false);
      expect(isRouterTier('invalid')).toBe(false);
    });
  });

  describe('parseConfigFile', () => {
    it('should return empty config and no warnings for non-existent file', () => {
      const result = parseConfigFile('/path/does-not-exist');
      expect(result.config).toEqual({});
      expect(result.warnings).toEqual([]);
    });

    it('should return warnings on json syntax errors', () => {
      const result = parseConfigFile('/path/exists-invalid-json');
      expect(result.config).toEqual({});
      expect(result.warnings.length).toBeGreaterThan(0);
      expect(result.warnings[0]).toContain('Failed to parse router config');
    });

    it('should return warnings if root is not an object', () => {
      const result = parseConfigFile('/path/exists-not-object');
      expect(result.config).toEqual({});
      expect(result.warnings.length).toBeGreaterThan(0);
      expect(result.warnings[0]).toContain('expected a JSON object');
    });

    it('should parse valid json object', () => {
      const result = parseConfigFile('/path/exists-global');
      expect(result.config).toHaveProperty('debug', true);
      expect(result.warnings).toEqual([]);
    });
  });

  describe('resolveModelRef', () => {
    const models: Record<string, ModelDefinition> = {
      gpt4: { model: 'openai/gpt-4o', contextWindow: 128000 },
    };

    it('should resolve defined alias', () => {
      const resolved = resolveModelRef('gpt4', models);
      expect(resolved.canonicalRef).toBe('openai/gpt-4o');
      expect(resolved.definition).toBe(models.gpt4);
    });

    it('should return canonical ref if not an alias', () => {
      const resolved = resolveModelRef('anthropic/claude-3-opus', models);
      expect(resolved.canonicalRef).toBe('anthropic/claude-3-opus');
      expect(resolved.definition).toBeUndefined();
    });
  });

  describe('mergeConfig', () => {
    it('should merge profiles and models override', () => {
      const base: RouterConfig = {
        debug: false,
        autoPinFirstTurnDecision: false,
        profiles: {
          balanced: {
            medium: { model: 'openai/gpt-4o-mini' },
          },
        },
        models: {
          gpt4: { model: 'openai/gpt-4o' },
        },
      };

      const override: Partial<RouterConfig> = {
        debug: true,
        autoPinFirstTurnDecision: true,
        profiles: {
          balanced: {
            high: { model: 'openai/gpt-4o' },
          },
          cheap: {
            low: { model: 'openai/gpt-4o-mini' },
          },
        },
        models: {
          claude: { model: 'anthropic/claude-3.5-sonnet' },
        },
      };

      const merged = mergeConfig(base, override);
      expect(merged.debug).toBe(true);
      expect(merged.autoPinFirstTurnDecision).toBe(true);
      expect(merged.profiles.balanced.medium?.model).toBe('openai/gpt-4o-mini');
      expect(merged.profiles.balanced.high?.model).toBe('openai/gpt-4o');
      expect(merged.profiles.cheap?.low?.model).toBe('openai/gpt-4o-mini');
      expect(merged.models?.gpt4.model).toBe('openai/gpt-4o');
      expect(merged.models?.claude.model).toBe('anthropic/claude-3.5-sonnet');
    });
  });

  describe('parseCanonicalModelRef', () => {
    it('should parse correct references', () => {
      const parsed = parseCanonicalModelRef('openai/gpt-4o');
      expect(parsed).toEqual({ provider: 'openai', modelId: 'gpt-4o' });
    });

    it('should throw on missing slash', () => {
      expect(() => parseCanonicalModelRef('gpt-4o')).toThrow(
        'Invalid model reference',
      );
    });

    it('should throw on empty provider or modelId', () => {
      expect(() => parseCanonicalModelRef('/gpt-4o')).toThrow(
        'Invalid model reference',
      );
      expect(() => parseCanonicalModelRef('openai/')).toThrow(
        'Invalid model reference',
      );
      expect(() => parseCanonicalModelRef('   /gpt-4o')).toThrow(
        'Invalid model reference',
      );
    });
  });

  describe('normalizeModelsMap', () => {
    it('should extract valid models and log warnings', () => {
      const warnings: string[] = [];
      const raw: Record<string, unknown> = {
        valid: { model: 'openai/gpt-4o', contextWindow: 100000 },
        invalidType: 'not-an-object',
        missingModel: { contextWindow: 100 },
        invalidRef: { model: 'gpt4' },
      };
      const result = normalizeModelsMap(raw, warnings);
      expect(result.valid).toEqual({
        model: 'openai/gpt-4o',
        contextWindow: 100000,
        maxTokens: undefined,
      });
      expect(warnings.length).toBe(3);
    });
  });

  describe('normalizeTierConfig', () => {
    const models = {
      gpt4: { model: 'openai/gpt-4o', contextWindow: 80000 },
    };

    it('should return undefined if input is not object', () => {
      const warnings: string[] = [];
      expect(
        normalizeTierConfig('string', 'p', 'high', warnings),
      ).toBeUndefined();
    });

    it('should return undefined and warning if missing model', () => {
      const warnings: string[] = [];
      const result = normalizeTierConfig({}, 'p', 'high', warnings);
      expect(result).toBeUndefined();
      expect(warnings[0]).toContain('missing a model');
    });

    it('should resolve and normalize details', () => {
      const warnings: string[] = [];
      const raw = {
        model: 'gpt4',
        thinking: 'high',
        fallbacks: ['google/gemini-1.5-flash', 'invalid-fallback'],
        contextWindow: 50000,
        maxTokens: 2000,
      };
      const result = normalizeTierConfig(raw, 'p', 'high', warnings, models);
      expect(result).toBeDefined();
      expect(result?.model).toBe('openai/gpt-4o');
      expect(result?.thinking).toBe('high');
      expect(result?.fallbacks).toEqual(['google/gemini-1.5-flash']);
      expect(result?.resolvedContextWindow).toBe(50000);
      expect(result?.resolvedMaxTokens).toBe(2000);
      expect(warnings.length).toBe(1);
      expect(warnings[0]).toContain('Invalid fallback model');
    });
  });

  describe('normalizeConfig', () => {
    it('should normalize rules, profiles, phaseBias, budget, classifierModel', () => {
      const raw = {
        debug: true,
        autoPinFirstTurnDecision: true,
        phaseBias: 0.8,
        maxSessionBudget: 5.5,
        classifierModel: 'gpt4',
        rules: [
          { matches: 'test', tier: 'high', reason: 'Rule reason' },
          { matches: ['foo', 'bar'], tier: 'low' },
        ],
        profiles: {
          balanced: {
            high: { model: 'google/gemini-2.5-pro' },
          },
        },
        models: {
          gpt4: { model: 'openai/gpt-4o' },
        },
      };

      const { config, warnings } = normalizeConfig(raw);
      expect(warnings).toEqual([]);
      expect(config.debug).toBe(true);
      expect(config.autoPinFirstTurnDecision).toBe(true);
      expect(config.phaseBias).toBe(0.8);
      expect(config.maxSessionBudget).toBe(5.5);
      expect(config.classifierModel?.model).toBe('openai/gpt-4o');
      expect(config.rules?.length).toBe(2);
      expect(config.profiles.balanced?.high?.model).toBe(
        'google/gemini-2.5-pro',
      );
    });
  });

  describe('loadRouterConfig', () => {
    it('should merge and normalize global and project config files', () => {
      const { config } = loadRouterConfig('/path/exists');
      expect(config.debug).toBe(true);
      expect(config.profiles.globalProfile?.medium?.model).toBe(
        'openai/gpt-4o',
      );
      expect(config.profiles.projectProfile?.high?.model).toBe(
        'google/gemini-1.5-pro',
      );
    });
  });

  describe('profileNames', () => {
    it('should return sorted profile names', () => {
      const config: RouterConfig = {
        profiles: {
          zebra: {},
          apple: {},
          banana: {},
        },
      };
      expect(profileNames(config)).toEqual(['apple', 'banana', 'zebra']);
    });
  });

  describe('resolveProfileName', () => {
    const config: RouterConfig = {
      profiles: {
        balanced: {},
        cheap: {},
      },
    };

    it('should return requested if valid', () => {
      expect(resolveProfileName(config, 'balanced')).toBe('balanced');
    });

    it('should return undefined if invalid or missing', () => {
      expect(resolveProfileName(config, 'unknown')).toBeUndefined();
      expect(resolveProfileName(config)).toBeUndefined();
    });
  });

  describe('resolveContextWindow and resolveMaxTokens', () => {
    const profile: RouterProfile = {
      high: {
        model: 'openai/gpt-4o',
        resolvedContextWindow: 60000,
        resolvedMaxTokens: 4000,
      },
    };

    const mockRegistry: RouterModelCapabilityLookup = {
      find: (provider: string, modelId: string) => {
        if (provider === 'openai' && modelId === 'gpt-4o') {
          return { contextWindow: 99999, maxTokens: 8888 };
        }
        return undefined;
      },
    };

    it('should resolve using registry if available', () => {
      const cw = resolveContextWindow('high', profile, mockRegistry);
      const mot = resolveMaxTokens('high', profile, mockRegistry);
      expect(cw).toBe(99999);
      expect(mot).toBe(8888);
    });

    it('should fall back to pre-resolved config values if registry lookup fails or is missing', () => {
      const cw = resolveContextWindow('high', profile, undefined);
      const mot = resolveMaxTokens('high', profile, undefined);
      expect(cw).toBe(60000);
      expect(mot).toBe(4000);
    });

    it('should handle missing tiers, empty registry entries, and unparseable model refs', () => {
      expect(resolveContextWindow('low', profile, undefined)).toBe(128_000);
      expect(resolveMaxTokens('low', profile, undefined)).toBe(16_384);

      const registryNoValues: RouterModelCapabilityLookup = {
        find: () => ({}),
      };
      expect(resolveContextWindow('high', profile, registryNoValues)).toBe(
        60000,
      );
      expect(resolveMaxTokens('high', profile, registryNoValues)).toBe(4000);

      const invalidRefProfile: RouterProfile = {
        high: {
          model: 'invalid-no-slash',
          resolvedContextWindow: 50000,
          resolvedMaxTokens: 3000,
        },
      };
      expect(
        resolveContextWindow('high', invalidRefProfile, {
          find: () => ({ contextWindow: 99999, maxTokens: 8888 }),
        }),
      ).toBe(50000);
      expect(
        resolveMaxTokens('high', invalidRefProfile, {
          find: () => ({ contextWindow: 99999, maxTokens: 8888 }),
        }),
      ).toBe(3000);
    });
  });

  describe('collectProfileThinkingLevels', () => {
    it('should collect thinking levels from all tiers', () => {
      const profile: RouterProfile = {
        high: {
          model: 'openai/gpt-4o',
          resolvedThinkingLevels: ['high', 'xhigh'],
        },
        medium: {
          model: 'openai/gpt-4o-mini',
          resolvedThinkingLevels: ['medium', 'low'],
        },
      };
      const levels = collectProfileThinkingLevels(profile);
      expect(levels.has('high')).toBe(true);
      expect(levels.has('xhigh')).toBe(true);
      expect(levels.has('medium')).toBe(true);
      expect(levels.has('low')).toBe(true);
      expect(levels.size).toBe(4);
    });

    it('should return empty set for profile with no tiers', () => {
      const profile: RouterProfile = {};
      const levels = collectProfileThinkingLevels(profile);
      expect(levels.size).toBe(0);
    });

    it('should skip tiers without resolvedThinkingLevels', () => {
      const profile: RouterProfile = {
        high: { model: 'openai/gpt-4o', resolvedThinkingLevels: ['high'] },
        medium: { model: 'openai/gpt-4o-mini' },
      };
      const levels = collectProfileThinkingLevels(profile);
      expect(levels.size).toBe(1);
      expect(levels.has('high')).toBe(true);
    });

    it('should include max and xhigh from modelRegistry thinkingLevelMap', () => {
      const profile: RouterProfile = {
        high: {
          model: 'openai/gpt-6',
          resolvedThinkingLevels: ['minimal', 'low', 'medium', 'high'],
        },
      };
      const registry: RouterModelCapabilityLookup = {
        find: (provider, modelId) =>
          provider === 'openai' && modelId === 'gpt-6'
            ? {
                reasoning: true,
                thinkingLevelMap: {
                  minimal: 'low',
                  xhigh: 'xhigh',
                  max: 'max',
                },
              }
            : undefined,
      };
      const levels = collectProfileThinkingLevels(profile, registry);
      expect(levels.has('max')).toBe(true);
      expect(levels.has('xhigh')).toBe(true);
      expect(levels.has('high')).toBe(true);
    });
  });

  describe('resolveThinkingLevels', () => {
    it('should derive supported levels from registry thinkingLevelMap including max and excluding null levels', () => {
      const profile: RouterProfile = {
        high: {
          model: 'openai/gpt-6',
          resolvedThinkingLevels: ['minimal', 'low', 'medium', 'high'],
        },
      };
      const registry: RouterModelCapabilityLookup = {
        find: () => ({
          reasoning: true,
          thinkingLevelMap: { minimal: null, xhigh: 'xhigh', max: 'max' },
        }),
      };
      expect(resolveThinkingLevels('high', profile, registry)).toEqual([
        'low',
        'medium',
        'high',
        'xhigh',
        'max',
      ]);
    });

    it('should return empty array when registry model has reasoning=false', () => {
      const profile: RouterProfile = {
        low: {
          model: 'openai/gpt-4o-mini',
          resolvedThinkingLevels: ['low', 'medium'],
        },
      };
      const registry: RouterModelCapabilityLookup = {
        find: () => ({ reasoning: false }),
      };
      expect(resolveThinkingLevels('low', profile, registry)).toEqual([]);
    });

    it('should fall back to resolvedThinkingLevels when registry model has no thinkingLevelMap', () => {
      const profile: RouterProfile = {
        high: {
          model: 'anthropic/claude-sonnet-4-5',
          resolvedThinkingLevels: ['low', 'medium', 'high'],
        },
      };
      const registry: RouterModelCapabilityLookup = {
        find: () => ({ reasoning: true }),
      };
      expect(resolveThinkingLevels('high', profile, registry)).toEqual([
        'low',
        'medium',
        'high',
      ]);
    });

    it('should not inherit primary model thinkingLevelMap or tier overrides onto a fallback targetModel without thinkingLevelMap', () => {
      const profile: RouterProfile = {
        high: {
          model: 'openai/gpt-6.2-astra',
          resolvedThinkingLevels: ['xhigh', 'max'],
        },
      };
      const registry: RouterModelCapabilityLookup = {
        find: (provider, modelId) =>
          provider === 'openai' && modelId === 'gpt-6.2-astra'
            ? {
                reasoning: true,
                thinkingLevelMap: {
                  off: null,
                  minimal: null,
                  low: 'low',
                  medium: 'medium',
                  high: 'high',
                  xhigh: 'xhigh',
                  max: 'max',
                },
              }
            : undefined,
      };
      const fallbackTarget = {
        provider: 'custom',
        id: 'reasoner-v1',
        reasoning: true,
      };
      expect(
        resolveThinkingLevels('high', profile, registry, fallbackTarget),
      ).toEqual(['minimal', 'low', 'medium', 'high']);
    });
  });

  describe('getUnsupportedTiers', () => {
    it('should return tiers that do not include the requested thinking level', () => {
      const profile: RouterProfile = {
        high: {
          model: 'openai/gpt-4o',
          resolvedThinkingLevels: ['high', 'xhigh'],
        },
        medium: {
          model: 'openai/gpt-4o-mini',
          resolvedThinkingLevels: ['medium', 'low'],
        },
        low: { model: 'openai/gpt-4o-micro', resolvedThinkingLevels: ['low'] },
      };
      const unsupported = getUnsupportedTiers(profile, 'xhigh');
      expect(unsupported).toEqual(['medium', 'low']);
    });

    it('should return empty array if all tiers support the level', () => {
      const profile: RouterProfile = {
        high: {
          model: 'openai/gpt-4o',
          resolvedThinkingLevels: ['high', 'medium'],
        },
        medium: {
          model: 'openai/gpt-4o-mini',
          resolvedThinkingLevels: ['medium'],
        },
      };
      const unsupported = getUnsupportedTiers(profile, 'medium');
      expect(unsupported).toEqual([]);
    });

    it('should skip missing tiers (undefined tier config)', () => {
      const profile: RouterProfile = {
        high: { model: 'openai/gpt-4o', resolvedThinkingLevels: ['high'] },
      };
      const unsupported = getUnsupportedTiers(profile, 'low');
      expect(unsupported).toEqual(['high']);
    });

    it('should treat tiers with undefined resolvedThinkingLevels as unsupported', () => {
      const profile: RouterProfile = {
        high: { model: 'openai/gpt-4o' },
        medium: {
          model: 'openai/gpt-4o-mini',
          resolvedThinkingLevels: ['medium'],
        },
      };
      const unsupported = getUnsupportedTiers(profile, 'medium');
      expect(unsupported).toEqual(['high']);
    });

    it('should consult modelRegistry thinkingLevelMap when checking max support', () => {
      const profile: RouterProfile = {
        high: {
          model: 'openai/gpt-6',
          resolvedThinkingLevels: ['minimal', 'low', 'medium', 'high'],
        },
        medium: {
          model: 'openai/gpt-5',
          resolvedThinkingLevels: ['minimal', 'low', 'medium', 'high'],
        },
      };
      const registry: RouterModelCapabilityLookup = {
        find: (_provider, modelId) =>
          modelId === 'gpt-6'
            ? {
                reasoning: true,
                thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
              }
            : { reasoning: true },
      };
      expect(getUnsupportedTiers(profile, 'max', registry)).toEqual(['medium']);
    });

    it('should report tiers whose model disallows off via thinkingLevelMap.off === null', () => {
      const profile: RouterProfile = {
        high: { model: 'openai/gpt-6.1-sol' },
        medium: { model: 'anthropic/claude-haiku-5-5' },
      };
      const registry: RouterModelCapabilityLookup = {
        find: (_provider, modelId) =>
          modelId === 'gpt-6.1-sol'
            ? {
                reasoning: true,
                thinkingLevelMap: {
                  off: null,
                  minimal: null,
                  low: 'low',
                  medium: 'medium',
                  high: 'high',
                },
              }
            : {
                reasoning: true,
                thinkingLevelMap: {
                  minimal: null,
                  low: 'low',
                  medium: 'medium',
                  high: 'high',
                },
              },
      };
      expect(getUnsupportedTiers(profile, 'off', registry)).toEqual(['high']);
      expect(getUnsupportedTiers(profile, 'off', registry, ['medium'])).toEqual(
        [],
      );
      expect(getUnsupportedTiers(profile, 'off', registry, ['high'])).toEqual([
        'high',
      ]);
    });
  });

  describe('clampThinkingLevel', () => {
    it('should preserve max when supported and clamp down to xhigh or high when unsupported', () => {
      expect(
        clampThinkingLevel('max', ['low', 'medium', 'high', 'xhigh', 'max']),
      ).toBe('max');
      expect(
        clampThinkingLevel('max', ['low', 'medium', 'high', 'xhigh']),
      ).toBe('xhigh');
      expect(clampThinkingLevel('max', ['low', 'medium', 'high'])).toBe('high');
    });

    it('should clamp upwards when requested level is below minimum supported reasoning level (e.g. Xiaomi MiMo or Claude 5.5)', () => {
      expect(clampThinkingLevel('minimal', ['low', 'medium', 'high'])).toBe(
        'low',
      );
      expect(clampThinkingLevel('medium', ['high'])).toBe('high');
    });

    it('should clamp off to lowest supported level when allowOff is false', () => {
      expect(clampThinkingLevel('off', ['low', 'medium', 'high'], false)).toBe(
        'low',
      );
      expect(clampThinkingLevel('off', ['low', 'medium', 'high'], true)).toBe(
        'off',
      );
    });

    it('should never clamp a non-off request down to off when supported explicitly includes off alongside reasoning levels', () => {
      expect(
        clampThinkingLevel('minimal', ['off', 'low', 'medium', 'xhigh'], true),
      ).toBe('low');
      expect(
        clampThinkingLevel('minimal', ['off', 'low', 'medium', 'xhigh'], false),
      ).toBe('low');
      expect(clampThinkingLevel('medium', ['off'], true)).toBe('off');
    });
  });

  describe('normalizeConfig – classifier config variants', () => {
    it('should normalize classifierModel as object with valid thinking', () => {
      const raw = {
        profiles: {
          balanced: { high: { model: 'openai/gpt-4o' } },
        },
        classifierModel: { model: 'openai/gpt-4o', thinking: 'low' },
      };
      const { config, warnings } = normalizeConfig(raw);
      expect(config.classifierModel?.model).toBe('openai/gpt-4o');
      expect(config.classifierModel?.thinking).toBe('low');
      expect(warnings).toEqual([]);
    });

    it('should warn and ignore invalid thinking on classifierModel object', () => {
      const raw = {
        profiles: {
          balanced: { high: { model: 'openai/gpt-4o' } },
        },
        classifierModel: { model: 'openai/gpt-4o', thinking: 'super-invalid' },
      };
      const { config, warnings } = normalizeConfig(raw);
      expect(config.classifierModel?.model).toBe('openai/gpt-4o');
      expect(config.classifierModel?.thinking).toBeUndefined();
      expect(warnings.length).toBe(1);
      expect(warnings[0]).toContain('invalid thinking level');
    });

    it('should warn when classifierModel object is missing model field', () => {
      const raw = {
        profiles: {
          balanced: { high: { model: 'openai/gpt-4o' } },
        },
        classifierModel: { thinking: 'high' },
      };
      const { config, warnings } = normalizeConfig(raw);
      expect(config.classifierModel).toBeUndefined();
      expect(warnings.length).toBe(1);
      expect(warnings[0]).toContain('missing the "model" field');
    });

    it('should normalize classifierModel as "auto" string or object', () => {
      const rawString = {
        profiles: {
          balanced: { high: { model: 'openai/gpt-4o' } },
        },
        classifierModel: 'auto',
      };
      const resString = normalizeConfig(rawString);
      expect(resString.config.classifierModel).toEqual({ model: 'auto' });
      expect(resString.warnings).toEqual([]);

      const rawObj = {
        profiles: {
          balanced: { high: { model: 'openai/gpt-4o' } },
        },
        classifierModel: { model: 'auto', thinking: 'low' },
      };
      const resObj = normalizeConfig(rawObj);
      expect(resObj.config.classifierModel).toEqual({
        model: 'auto',
        thinking: 'low',
      });
      expect(resObj.warnings).toEqual([]);
    });

    it('should reject non-finite numbers for phaseBias, maxSessionBudget, contextWindow, and maxTokens', () => {
      const { config, warnings } = normalizeConfig({
        phaseBias: Number.NaN,
        maxSessionBudget: Number.POSITIVE_INFINITY,
        models: {
          alias: {
            model: 'openai/gpt-4o',
            contextWindow: Number.POSITIVE_INFINITY,
            maxTokens: Number.NaN,
          },
        },
        profiles: {
          balanced: {
            high: {
              model: 'alias',
              contextWindow: Number.POSITIVE_INFINITY,
              maxTokens: Number.NaN,
            },
          },
        },
      });
      expect(config.phaseBias).toBe(0.5);
      expect(config.maxSessionBudget).toBeUndefined();
      expect(config.models?.alias.contextWindow).toBeUndefined();
      expect(config.models?.alias.maxTokens).toBeUndefined();
      expect(config.profiles.balanced?.high?.contextWindow).toBeUndefined();
      expect(config.profiles.balanced?.high?.maxTokens).toBeUndefined();
      expect(warnings.length).toBeGreaterThanOrEqual(2);
    });

    it('should inherit reasoning=false from model aliases and keep resolvedThinkingLevels empty even when thinking is omitted', () => {
      const { config, warnings } = normalizeConfig({
        models: {
          fast: { model: 'llama.cpp/qwen4-4b', reasoning: false },
        },
        profiles: {
          nonReasoning: {
            low: { model: 'fast' },
          },
        },
      });
      expect(warnings).toEqual([]);
      expect(config.profiles.nonReasoning?.low?.reasoning).toBe(false);
      expect(config.profiles.nonReasoning?.low?.resolvedThinkingLevels).toEqual(
        [],
      );
    });

    it('should reject Object.prototype keys, blank names, and malformed routing rules', () => {
      const models: Record<string, ModelDefinition> = {
        fast: { model: 'openai/gpt-4o-mini' },
      };
      expect(resolveModelRef('toString', models)).toEqual({
        canonicalRef: 'toString',
      });

      const raw = JSON.parse(
        '{"models":{"__proto__":{"model":"openai/gpt-4o"},"toString":{"model":"openai/gpt-4o"}," ":{"model":"openai/gpt-4o"},"fast":{"model":"openai/gpt-4o-mini"}},"profiles":{"__proto__":{"low":{"model":"openai/gpt-4o-mini"}},"toString":{"low":{"model":"openai/gpt-4o-mini"}},"":{"low":{"model":"openai/gpt-4o-mini"}},"balanced":{"low":{"model":"fast"}}},"rules":["bad",{"matches":"","tier":"high"},{"matches":[],"tier":"high"},{"matches":["ok",123],"tier":"high"},{"matches":"deploy","tier":"high"}]}',
      ) as Record<string, unknown>;
      const { config, warnings } = normalizeConfig(raw);
      expect(Object.keys(config.profiles)).toEqual(['balanced']);
      expect(Object.keys(config.models ?? {})).toEqual(['fast']);
      expect(config.rules).toEqual([{ matches: 'deploy', tier: 'high' }]);
      expect(warnings.length).toBeGreaterThanOrEqual(7);
      expect(resolveProfileName(config, 'toString')).toBeUndefined();
      expect(resolveProfileName(config, 'constructor')).toBeUndefined();
      expect(resolveProfileName(config, '__proto__')).toBeUndefined();

      // applyThinkingOverride must never mutate Object.prototype methods
      const overrides = {};
      applyThinkingOverride(overrides, 'toString', 'all', 'high');
      expect(Object.keys(overrides)).toEqual([]);
      expect('high' in Object.prototype.toString).toBe(false);
    });

    it('should safely merge null/non-object profiles, tiers, and models, canonicalize padded model refs, and warn on malformed values', () => {
      const base: RouterConfig = {
        profiles: {
          auto: {
            high: { model: 'openai/gpt-6.3-astra', thinking: 'high' },
            medium: { model: 'openai/gpt-6.2-sol' },
          },
        },
        models: {
          sol: { model: 'openai/gpt-6.2-sol' },
        },
      };
      const malformedOverride = {
        profiles: {
          auto: {
            high: 'openai/gpt-6-luna',
          },
          nulled: null,
        },
        models: 'not-a-map',
      } as unknown as Partial<RouterConfig>;

      const merged = mergeConfig(base, malformedOverride);
      expect(merged.models).toEqual({ sol: { model: 'openai/gpt-6.2-sol' } });

      const { config, warnings } = normalizeConfig({
        ...merged,
        classifierModel: false,
        profiles: {
          ...merged.profiles,
          padded: {
            high: {
              model: ' anthropic / claude-opus-5-6 ',
              fallbacks: [' sol ', ' openai / gpt-6.3-astra ', 123],
            },
          },
        },
      } as unknown as Record<string, unknown>);

      // Non-object high override disabled high tier with a warning instead of spreading string chars over base.high
      expect(config.profiles.auto?.high).toBeUndefined();
      expect(config.profiles.auto?.medium?.model).toBe('openai/gpt-6.2-sol');
      expect(config.profiles.nulled).toBeUndefined();
      expect(config.profiles.padded?.high?.model).toBe(
        'anthropic/claude-opus-5-6',
      );
      expect(config.profiles.padded?.high?.fallbacks).toEqual([
        'openai/gpt-6.2-sol',
        'openai/gpt-6.3-astra',
      ]);
      expect(config.classifierModel).toBeUndefined();
      expect(
        warnings.some((w) =>
          w.includes('Profile "auto" high tier must be an object'),
        ),
      ).toBe(true);
      expect(
        warnings.some((w) => w.includes('Profile "nulled" has no valid tiers')),
      ).toBe(true);
      expect(warnings.some((w) => w.includes('expected a model string'))).toBe(
        true,
      );
      expect(warnings.some((w) => w.includes('Invalid classifierModel'))).toBe(
        true,
      );
    });

    it('should deduplicate repeated thinkingLevels in model definitions and tier configs', () => {
      const { config, warnings } = normalizeConfig({
        models: {
          astra: {
            model: 'openai/gpt-6.3-astra',
            thinkingLevels: ['high', 'high', 'medium', 'low', 'medium'],
          },
        },
        profiles: {
          auto: {
            high: { model: 'astra', thinking: 'high' },
            medium: {
              model: 'openai/gpt-6.2-sol',
              thinking: 'medium',
              thinkingLevels: ['medium', 'low', 'medium'],
            },
          },
        },
      });
      expect(warnings).toEqual([]);
      expect(config.models?.astra?.thinkingLevels).toEqual([
        'high',
        'medium',
        'low',
      ]);
      expect(config.profiles.auto?.high?.resolvedThinkingLevels).toEqual([
        'high',
        'medium',
        'low',
      ]);
      expect(config.profiles.auto?.medium?.resolvedThinkingLevels).toEqual([
        'medium',
        'low',
      ]);
    });
  });
});
