import { newTaskSettings } from './taskSettingsService';
import { normalizeAgentPermissions } from '../store/configPermissionUtils';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {writeAgentsFile} from '../core/instructions/agents';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {createDefaultAgentPermissions,type WorkbenchConfig} from '../../shared/contracts';
const state=vi.hoisted(()=>({read:vi.fn(),save:vi.fn(),clear:vi.fn(),revoke:vi.fn()}));
vi.mock('../store/approvalGrants',()=>({clearSessionApprovalGrants:state.clear}));
vi.mock('../core/plugins/connectionManager',()=>({revokePluginConnections:state.revoke}));
vi.mock('../store/configRepository',()=>({readKairoPilotConfig:state.read,saveKairoPilotConfig:state.save}));
vi.mock('./workbenchExecution',()=>({assertWorkbenchIdle:vi.fn()}));
import {strictTaskModel,workbenchAgent,getWorkbenchConfig,saveWorkbenchConfig} from './workbenchConfigService';
const permissions=()=>({...createDefaultAgentPermissions(),executionProfile:'trusted_automation' as const,fileSystem:{read:true,write:true,allowedPaths:[]},shell:{enabled:true,allowedCommands:['node']},network:{enabled:true,allowedDomains:['example.invalid']}});
let config:WorkbenchConfig;
beforeEach(()=>{state.save.mockReset();config={version:2,defaultModel:'fixture/valid',managementRoot:'/synthetic',permissions:permissions(),instructions:'GLOBAL_RULES'};state.read.mockImplementation(()=>({workbench:config,models:{providers:{fixture:{provider:'custom',baseUrl:'https://synthetic.invalid',apiKey:'synthetic',model:[{id:'valid',name:'valid'}]}}}}));});
describe('workbench execution limits',()=>{
 it('does not silently replace a removed task model',()=>{expect(()=>strictTaskModel('fixture/removed')).toThrow('unavailable');expect(strictTaskModel('fixture/valid').model).toBe('valid');});
 it('intersects task capabilities with current global revocations',()=>{const settings={model:'fixture/valid',permissions:permissions()};config.permissions.fileSystem.write=false;config.permissions.shell.allowedCommands=[];const agent=workbenchAgent(settings,'task-a');expect(agent.permissions.fileSystem.write).toBe(false);expect(agent.permissions.shell.allowedCommands).toEqual([]);});
 it('disjoint network lists deny network access rather than becoming unrestricted',()=>{const policy=permissions();policy.network.allowedDomains=['other.invalid'];const agent=workbenchAgent({model:'fixture/valid',permissions:policy},'task-a');expect(agent.permissions.network.enabled).toBe(false);expect(agent.permissions.network.allowedDomains).toEqual([]);});
 it('task automation cannot weaken global approval or redaction rules',()=>{const policy=permissions();policy.policy.approvalMode='never';policy.policy.redactSensitiveOutput=false;config.permissions.policy.approvalMode='always';config.permissions.policy.dataClass='sensitive';const agent=workbenchAgent({model:'fixture/valid',permissions:policy},'task-a');expect(agent.permissions.policy).toMatchObject({approvalMode:'always',redactSensitiveOutput:true,dataClass:'sensitive'});});
});

const roots:string[]=[];
afterEach(()=>{for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true});});
function fixture(){const root=fs.mkdtempSync(path.join(os.tmpdir(),'kairo-rules-'));roots.push(root);config.managementRoot=path.join(root,'workbench');config.instructionRoot=root;writeAgentsFile(root,'CURRENT_RULE');return root;}
describe('workbench rules',()=>{
 it('saves AGENTS.md and uses it for task execution',()=>{fixture();saveWorkbenchConfig({defaultModel:config.defaultModel,permissions:config.permissions,instructions:'NEW_RULE'});expect(getWorkbenchConfig().instructions).toBe('NEW_RULE');expect(workbenchAgent().systemPrompt).toBe('NEW_RULE');});
 it('restores rules when settings persistence fails',()=>{fixture();state.save.mockImplementation(()=>{throw new Error('save failed');});expect(()=>saveWorkbenchConfig({defaultModel:config.defaultModel,permissions:config.permissions,instructions:'NEW_RULE'})).toThrow('save failed');expect(getWorkbenchConfig().instructions).toBe('CURRENT_RULE');});
});

describe('task approval migration', () => {
  it('does not turn a customized automation default into unattended execution', () => {
    config.permissions.policy.approvalMode = 'always';
    expect(newTaskSettings().permissions.policy.approvalMode).toBe('always');
    config.permissions.executionProfile = 'approved_execution';
    config.permissions.policy.approvalMode = 'on_external';
    expect(newTaskSettings().permissions.policy.approvalMode).toBe('on_change');
  });

  it('keeps hard capabilities when the new task default is chat only', () => {
    config.permissions = normalizeAgentPermissions({ permissions: { ...permissions(), executionProfile: 'chat_only' } }, 'workbench');
    expect(workbenchAgent().permissions.fileSystem.write).toBe(false);
    const task = {model:'fixture/valid', permissions:permissions(), approvalPolicyVersion:2 as const};
    expect(workbenchAgent(task).permissions.fileSystem.write).toBe(true);
  });

  it('does not silently promote an old full access task, but honors an explicit selection', () => {
    config.permissions.executionProfile = 'approved_execution';
    config.permissions.policy.approvalMode = 'on_external';
    const task = permissions();
    task.policy.approvalMode = 'never';
    const settings = { model: 'fixture/valid', permissions: task };
    expect(workbenchAgent(settings).permissions.policy.approvalMode).toBe('on_external');
    const selected = { ...settings, approvalPolicyVersion: 2 as const };
    expect(workbenchAgent(selected).permissions.policy.approvalMode).toBe('never');
    config.permissions.network.enabled = false;
    config.permissions.shell.processIsolation = 'workspace_write';
    const effective = workbenchAgent(selected).permissions;
    expect(effective.network.enabled).toBe(false);
    expect(effective.shell.processIsolation).toBe('workspace_write');
    expect(task.network.enabled).toBe(true);
  });

  it('keeps prior approval requirements across a change to the default for new tasks', () => {
    fixture();
    config.permissions.policy.approvalMode = 'on_external';
    const task = permissions();
    task.policy.approvalMode = 'never';
    saveWorkbenchConfig({defaultModel:config.defaultModel,permissions:task,instructions:'GLOBAL_RULES'});
    expect(state.clear).toHaveBeenCalledOnce();
    expect(state.revoke).toHaveBeenCalledOnce();
    config = state.save.mock.calls[0][0].workbench;
    expect(workbenchAgent({model:'fixture/valid',permissions:task}).permissions.policy.approvalMode).toBe('on_external');
  });
});
