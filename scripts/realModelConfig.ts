import os from 'node:os';
import path from 'node:path';

export function realModelConfigPath() {
  const configured = process.env.KAIROPILOT_REAL_MODEL_CONFIG;
  if (configured === undefined) return path.join(os.homedir(), '.kairopilot', 'kairopilot.json');
  if (!configured.trim()) throw new Error('KAIROPILOT_REAL_MODEL_CONFIG cannot be empty.');
  return path.resolve(configured);
}
