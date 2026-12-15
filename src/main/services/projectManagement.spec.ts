import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  authorized: vi.fn(), rename: vi.fn(), authorize: vi.fn(), insert: vi.fn(), project: vi.fn(), rules: vi.fn(),
  deleteProject: vi.fn(), cleanup: vi.fn(), revoke: vi.fn(), stopMemory: vi.fn(), managementRoot: '',
  sessions: [] as Array<{ id: string; projectId?: string; executionRoot: string }>,
  runs: [] as Array<{ id: string; sessionId: string; status: string }>
}));
vi.mock('../store/workbench', () => ({
  isProjectAuthorized: state.authorized, renameProject: state.rename, authorizeProject: state.authorize,
  insertProject: state.insert, getProject: state.project, updateProjectMemory: state.rules,
  deleteProject: state.deleteProject, cleanupDeletedProjectUploads: state.cleanup
}));
vi.mock('../store/chat', () => ({
  getDb: () => ({
    prepare: (sql: string) => ({
      all: (projectId?: string) => sql.includes('WHERE project_id')
        ? state.sessions.filter(session => session.projectId === projectId)
        : state.sessions,
      get: (sessionId: string, exceptRunId: string) => state.runs.find(run =>
        run.sessionId === sessionId && run.id !== exceptRunId && ['running', 'paused', 'waiting_approval'].includes(run.status))
    })
  })
}));
vi.mock('./workbenchConfigService', () => ({ getWorkbenchConfig: () => ({ managementRoot: state.managementRoot }) }));
vi.mock('./projectMemoryService', () => ({ stopProjectMemoryJobs: state.stopMemory }));
vi.mock('../core/plugins/connectionManager', () => ({ revokePluginConnections: state.revoke }));

import {
  bindActiveProject, continueActiveProject, createActiveProject, deleteActiveProject,
  detachActiveProject, renameActiveProject, updateProjectRules
} from './projectService';
import { withTaskExecution } from './workbenchExecution';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-project-boundaries-')));
const next = path.join(root, 'next');
const other = path.join(root, 'other');
fs.mkdirSync(next);
fs.mkdirSync(other);
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  vi.resetAllMocks();
  state.authorized.mockReturnValue(true);
  state.project.mockImplementation((projectId: string) => ({ id: projectId, rootPath: projectId === 'other' ? other : next }));
  state.deleteProject.mockReturnValue(['target-task']);
  state.cleanup.mockResolvedValue(true);
  state.managementRoot = root;
  state.sessions = [
    { id: 'target-task', projectId: 'project', executionRoot: next },
    { id: 'other-task', projectId: 'other', executionRoot: other }
  ];
  state.runs = [];
});

describe('workbench project boundaries', () => {
  it('creates, renames, binds and deletes an idle project while another project initializes', async () => {
    await withTaskExecution('other-task', async () => {
      createActiveProject('new', root);
      renameActiveProject('project', 'renamed');
      bindActiveProject('project');
      await expect(deleteActiveProject('project')).resolves.toEqual({ sessionIds: ['target-task'], uploadsCleaned: true });
    });
    expect(state.insert).toHaveBeenCalledWith('new', root, 'workbench');
    expect(state.rename).toHaveBeenCalledWith('project', 'renamed');
    expect(state.deleteProject).toHaveBeenCalledWith('project', root);
    expect(state.revoke).toHaveBeenCalledExactlyOnceWith('target-task');
  });

  it('blocks changes to a project while its runtime initializes before a run is persisted', async () => {
    await withTaskExecution('target-task', async () => {
      expect(() => renameActiveProject('project', 'new')).toThrow('pending tasks');
      expect(() => bindActiveProject('project')).toThrow('pending tasks');
      expect(() => updateProjectRules('project', 'rules', 'memory')).toThrow('pending tasks');
      expect(() => detachActiveProject('project')).toThrow('active tasks');
      await expect(deleteActiveProject('project')).rejects.toThrow('pending tasks');
    });
    expect(state.rename).not.toHaveBeenCalled();
    expect(state.deleteProject).not.toHaveBeenCalled();
    expect(state.authorize).not.toHaveBeenCalled();
  });

  it.each(['running', 'paused', 'waiting_approval'])('protects a target project with a persisted %s run', async status => {
    state.runs = [{ id: 'pending', sessionId: 'target-task', status }];
    expect(() => renameActiveProject('project', 'new')).toThrow('pending tasks');
    expect(() => updateProjectRules('project', 'rules', 'memory')).toThrow('pending tasks');
    await expect(deleteActiveProject('project')).rejects.toThrow('pending tasks');
    expect(state.deleteProject).not.toHaveBeenCalled();
  });

  it('allows idle project operations when another project is paused for approval', async () => {
    state.runs = [{ id: 'approval', sessionId: 'other-task', status: 'waiting_approval' }];
    renameActiveProject('project', 'new');
    updateProjectRules('project', 'ONLY_PROJECT', 'PROJECT_MEMORY');
    await deleteActiveProject('project');
    expect(state.rename).toHaveBeenCalledWith('project', 'new');
    expect(state.rules).toHaveBeenCalledWith('project', 'PROJECT_MEMORY');
  });

  it('requires explicit project authorization before editing rules or creating a successor', () => {
    state.authorized.mockReturnValue(false);
    expect(() => updateProjectRules('project', 'rules', 'memory')).toThrow('Authorize');
    expect(() => continueActiveProject('project', 'next', other)).toThrow('Authorize');
    expect(state.rules).not.toHaveBeenCalled();
  });

  it('revokes suspended project access and only disconnects its own session connections', async () => {
    state.runs = [{ id: 'approval', sessionId: 'target-task', status: 'waiting_approval' }];
    await withTaskExecution('other-task', async () => detachActiveProject('project'));
    expect(state.authorize).toHaveBeenCalledWith('project', false);
    expect(state.stopMemory).toHaveBeenCalledWith('project');
    expect(state.revoke).toHaveBeenCalledExactlyOnceWith('target-task');
    expect(state.deleteProject).not.toHaveBeenCalled();
  });

  it('creates a successor with its own root while the source is executing', async () => {
    await withTaskExecution('target-task', async () => continueActiveProject('project', 'next', other));
    expect(state.insert).toHaveBeenCalledWith('next', other, 'workbench', 'project');
    expect(state.project('project')).toMatchObject({ rootPath: next });
    expect(() => continueActiveProject('project', 'same', next)).toThrow('another');
  });

  it('protects rules used by another task in the same directory or a descendant', async () => {
    for (const executionRoot of [next, path.join(next, 'nested')]) {
      state.sessions[1].executionRoot = executionRoot;
      await withTaskExecution('other-task', async () => {
        expect(() => updateProjectRules('project', 'replacement', '')).toThrow('instruction directory');
      });
    }
    expect(state.rules).not.toHaveBeenCalled();
  });

  it('stores rules in the selected project without modifying unrelated project rules', () => {
    updateProjectRules('project', 'ONLY_PROJECT', 'PROJECT_MEMORY');
    expect(state.rules).toHaveBeenCalledWith('project', 'PROJECT_MEMORY');
    expect(fs.readFileSync(path.join(next, 'AGENTS.md'), 'utf8')).toBe('ONLY_PROJECT');
    expect(fs.existsSync(path.join(other, 'AGENTS.md'))).toBe(false);
  });
});
