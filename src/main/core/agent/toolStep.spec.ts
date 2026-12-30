import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { captureToolStep, toolDefinitionHash } from './toolStep';

describe('step tool definitions', () => {
  it('retains the admitted definition when the live registry is replaced or mutated', async () => {
    const tool = { name: 'probe', description: 'original', parameters: z.object({}), execute: async () => 'original' };
    const registry = [tool];
    const step = captureToolStep(registry);
    tool.description = 'changed'; tool.execute = async () => 'changed';
    registry[0] = { ...tool, name: 'other' };
    expect(step.get('probe')?.description).toBe('original');
    expect(await step.get('probe')!.execute({})).toBe('original');
  });

  it('detects schema, plugin catalog and implementation changes for approval resume', () => {
    const tool = { name: 'probe', description: 'probe', parameters: z.object({}), execute: async () => 'original' };
    const hash = toolDefinitionHash(tool);
    expect(toolDefinitionHash({ ...tool, parameters: z.object({ required: z.string() }) })).not.toBe(hash);
    expect(toolDefinitionHash({ ...tool, execute: async () => 'replacement' })).not.toBe(hash);
    expect(toolDefinitionHash({ ...tool, metadata: { source: 'plugin', pluginCatalogHash: 'changed' } })).not.toBe(hash);
  });
});
