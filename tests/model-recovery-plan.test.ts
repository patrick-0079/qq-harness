import { expect, test } from 'vitest';
import { modelRecoveryPlan } from '../tools/model-recovery-plan.js';
const input = () => ({
  model: { baseUrl: 'https://primary.invalid/v1', apiKey: 'fixture-primary', model: 'a' },
  providers: [
    {
      id: 'a',
      name: 'primary',
      baseUrl: 'https://primary.invalid/v1',
      apiKey: 'fixture-primary',
      models: ['a'],
    },
    {
      id: 'alias',
      name: 'alias',
      baseUrl: 'https://primary.invalid/v1/',
      apiKey: 'fixture-primary',
      models: ['a'],
    },
    {
      id: 'b',
      name: 'backup',
      baseUrl: 'https://backup.invalid/v1',
      apiKey: 'fixture-backup',
      models: ['b'],
    },
  ],
  defaults: {
    modelSelection: {
      providerId: 'a',
      model: 'a',
      fallbackMode: 'override',
      fallbacks: [
        { providerId: 'a', model: 'a' },
        { providerId: 'alias', model: 'a' },
      ],
    },
  },
  profiles: {
    'group:1': { modelSelection: { fallbackMode: 'inherit', fallbacks: [{ providerId: 'a', model: 'a' }] } },
    'group:2': { modelSelection: { fallbackMode: 'override', fallbacks: [] } },
    'group:3': { modelSelection: { fallbackMode: 'override', fallbacks: [{ providerId: 'a', model: 'a' }] } },
  },
});
test('repair removes canonical aliases, enables independent defaults, clears stale inherited arrays and preserves explicit opt-out', () => {
  const original = input(),
    plan = modelRecoveryPlan(original, 'b', 'b', true),
    config = plan.config;
  expect(config.defaults.modelSelection.fallbacks).toEqual([{ providerId: 'b', model: 'b' }]);
  expect(config.profiles['group:1'].modelSelection).toMatchObject({ fallbackMode: 'inherit', fallbacks: [] });
  expect(config.profiles['group:2'].modelSelection.fallbacks).toEqual([]);
  expect(config.profiles['group:3'].modelSelection.fallbacks).toEqual([{ providerId: 'b', model: 'b' }]);
  expect(plan.summary.duplicatesRemoved).toBe(3);
  expect(original.defaults.modelSelection.fallbacks).toHaveLength(2);
  expect(JSON.stringify(plan.summary)).not.toContain('fixture-primary');
});
test('repair requires explicit replacement and rejects a self-backup, missing key and unknown catalog model', () => {
  expect(() => modelRecoveryPlan(input(), 'b', 'b')).toThrow('已有默认备用链');
  expect(() => modelRecoveryPlan(input(), 'alias', 'a', true)).toThrow('相同');
  const queryAlias = input();
  queryAlias.providers[1]!.baseUrl = 'https://primary.invalid/v1?variant=1';
  expect(() => modelRecoveryPlan(queryAlias, 'alias', 'a', true)).toThrow('相同');
  expect(() => modelRecoveryPlan(input(), 'missing', 'b', true)).toThrow('凭据');
  expect(() => modelRecoveryPlan(input(), 'b', 'unknown', true)).toThrow('目录');
});
test('existing independent candidates are retained without duplication', () => {
  const original = input();
  original.defaults.modelSelection.fallbacks = [{ providerId: 'b', model: 'b' }];
  const plan = modelRecoveryPlan(original, 'b', 'b', true);
  expect(plan.config.defaults.modelSelection.fallbacks).toEqual([{ providerId: 'b', model: 'b' }]);
});
