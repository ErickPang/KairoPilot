import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { realModelConfigPath } from './realModelConfig';

afterEach(() => vi.unstubAllEnvs());

it('resolves explicit real-model profiles and never falls back for an empty override', () => {
  vi.stubEnv('KAIROPILOT_REAL_MODEL_CONFIG', undefined);
  expect(realModelConfigPath()).toBe(path.join(os.homedir(), '.kairopilot', 'kairopilot.json'));
  vi.stubEnv('KAIROPILOT_REAL_MODEL_CONFIG', 'fixture/config.json');
  expect(realModelConfigPath()).toBe(path.resolve('fixture/config.json'));
  vi.stubEnv('KAIROPILOT_REAL_MODEL_CONFIG', ' ');
  expect(realModelConfigPath).toThrow(/cannot be empty/);
});
