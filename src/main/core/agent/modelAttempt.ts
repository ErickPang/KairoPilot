import type { LLMUsage } from '../llm/types';

export interface ModelAttemptRecord {
  id: string;
  number: number;
  status: 'running' | 'completed' | 'failed' | 'paused' | 'cancelled';
  model: string;
  startedAt: number;
  completedAt?: number;
  durationMs?: number;
  finishReason?: string;
  outputTokenLimit: number;
  usage?: Partial<LLMUsage>;
  usageStatus: 'reported' | 'partial' | 'unreported';
  retryScheduledAt?: number;
  retryDelayMs?: number;
  errorCategory?: string;
}

export function reportedAttemptUsage(usage?: Partial<LLMUsage>): Partial<LLMUsage> | undefined {
  if (!usage) return undefined;
  const known: Partial<LLMUsage> = {};
  for (const name of ['prompt_tokens', 'completion_tokens', 'total_tokens', 'reasoning_tokens'] as const) {
    const value = usage[name];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) known[name] = value;
  }
  return Object.keys(known).length ? known : undefined;
}

export function hasCompleteUsage(usage?: Partial<LLMUsage>): usage is LLMUsage {
  return ['prompt_tokens', 'completion_tokens', 'total_tokens'].every(name => {
    const value = usage?.[name as keyof LLMUsage];
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  });
}
