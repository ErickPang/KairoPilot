import { getDb } from '../store/chat';
import type {ExecutionLimits} from '../../shared/contracts';
export type {ExecutionLimits} from '../../shared/contracts';
export function getExecutionLimits(): ExecutionLimits {
  const row = getDb().prepare('SELECT value FROM app_state WHERE key=?').get('execution:limits') as { value?: string } | undefined;
  if (row?.value) { try { const value = JSON.parse(row.value); if (Number.isSafeInteger(value.maxConcurrent) && value.maxConcurrent >= 1 && value.maxConcurrent <= 16 && typeof value.serializeDirectoryWrites === 'boolean') return value; } catch { /* Retain safe defaults for an unreadable preference. */ } }
  return { maxConcurrent: 4, serializeDirectoryWrites: true };
}
export function saveExecutionLimits(value: ExecutionLimits) { getDb().prepare('INSERT OR REPLACE INTO app_state(key,value) VALUES(?,?)').run('execution:limits',JSON.stringify(value)); }
