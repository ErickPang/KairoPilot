import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ToolDefinition } from '../llm/types';

export function toolDefinitionHash(tool: ToolDefinition): string {
  const schema = tool.parametersJsonSchema ?? z.toJSONSchema(tool.parameters, { unrepresentable: 'any' });
  return createHash('sha256').update(JSON.stringify({
    name: tool.name, description: tool.description, schema, metadata: tool.metadata,
    implementation: tool.definitionHash ?? tool.execute.toString()
  })).digest('hex');
}

/** Definitions stay fixed for one inference and its dispatches. Permissions remain live. */
export function captureToolStep(tools: ToolDefinition[]): ReadonlyMap<string, ToolDefinition> {
  return new Map(tools.map(tool => [tool.name, Object.freeze({
    ...tool,
    metadata: tool.metadata ? Object.freeze({ ...tool.metadata }) : undefined,
    parametersJsonSchema: tool.parametersJsonSchema ? structuredClone(tool.parametersJsonSchema) : undefined
  })]));
}
