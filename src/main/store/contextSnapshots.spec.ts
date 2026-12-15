import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getDb, getLatestContextSnapshot, getLatestContextSnapshotByStep, saveContextSnapshot } from './chat';

const state = vi.hoisted(() => ({ root: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.root } }));
beforeAll(() => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-snapshot-order-'));
  getDb().exec("INSERT INTO sessions(id,title,created_at,updated_at) VALUES('session','fixture',1,1); INSERT INTO runs(id,session_id,agent_id,goal,user_input,status,created_at,updated_at) VALUES('run','session','workbench','','','running',1,1); INSERT INTO run_steps(id,run_id,step_index,type,status,title,created_at,updated_at) VALUES('same-step','run',1,'model_call','running','fixture',1,1),('next-step','run',2,'model_call','running','fixture',1,1)");
});
afterAll(() => { vi.restoreAllMocks(); getDb().close(); fs.rmSync(state.root, { recursive: true, force: true }); });

describe('latest snapshot ordering on the real database', () => {
  it('returns the last write when timestamps tie, including within a step', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    saveContextSnapshot('run', { state: 'before-tool' }, 'same-step');
    saveContextSnapshot('run', { state: 'after-tool' }, 'same-step');
    expect(getLatestContextSnapshot('run')).toEqual({ state: 'after-tool' });
    expect(getLatestContextSnapshotByStep('run', 'same-step')).toEqual({ state: 'after-tool' });
    saveContextSnapshot('run', { state: 'next-step' }, 'next-step');
    expect(getLatestContextSnapshot('run')).toEqual({ state: 'next-step' });
    expect(getLatestContextSnapshotByStep('run', 'same-step')).toEqual({ state: 'after-tool' });
    expect(getLatestContextSnapshot('other-run')).toBeNull();
    expect(getLatestContextSnapshotByStep('run', 'missing-step')).toBeNull();
  });
});
