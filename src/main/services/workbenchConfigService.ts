import fs from 'node:fs';
import path from 'node:path';
import type { AgentConfig, TaskExecutionSettings, WorkbenchConfig,WorkbenchSettingsInput } from '../../shared/contracts';
import { resolveTaskPermissions } from '../../shared/taskPermissions';
import { readKairoPilotConfig, saveKairoPilotConfig } from '../store/configRepository';
import { providerToModelConfig } from '../store/configModelPersistence';
import { splitAgentModel } from '../store/configModelUtils';
import { WORKBENCH_OWNER } from '../store/configWorkbench';
import {readAgentsDirectory,writeAgentsFile,instructionHash} from '../core/instructions/agents';
import { assertWorkbenchIdle } from './workbenchExecution';
import { clearSessionApprovalGrants } from '../store/approvalGrants';
import { revokePluginConnections } from '../core/plugins/connectionManager';

export function getWorkbenchConfig(): WorkbenchConfig {
 const config=readKairoPilotConfig().workbench!;const source=readAgentsDirectory(config.instructionRoot||config.managementRoot,'global');
 const instructions=source?.content||'';
 return {...config,instructions,instructionsHash:instructionHash(instructions),instructionPath:source?.path||path.join(config.instructionRoot||config.managementRoot,'AGENTS.md')};
}
export function strictTaskModel(binding: string) {
  const parsed = splitAgentModel(binding);
  const provider = parsed ? readKairoPilotConfig().models.providers[parsed.providerKey] : undefined;
  if (!parsed || !provider || !provider.model.some(item => item.id === parsed.modelId)) throw new Error('Task model is unavailable. Select a configured model.');
  return providerToModelConfig(parsed.providerKey,provider,parsed.modelId);
}
export function workbenchAgent(settings?: TaskExecutionSettings, sessionId?: string): AgentConfig {
  const config = getWorkbenchConfig();
  const permissions = resolveTaskPermissions(config, settings);
  const root = config.managementRoot;
  const instructionRoot=config.instructionRoot||config.managementRoot;
  const source=readAgentsDirectory(instructionRoot,'global');
  return {id:sessionId?`task:${sessionId}`:WORKBENCH_OWNER,name:'KairoPilot',workspace:root,model:settings?.model??config.defaultModel,permissions,instructionRoot,systemPrompt:source?.content||'',instructionSources:source?[{path:source.path,hash:source.hash,scope:source.scope}]:[]};
}
export function saveWorkbenchConfig(value: WorkbenchSettingsInput) {
  assertWorkbenchIdle();
  if (value.defaultModel) strictTaskModel(value.defaultModel);
  const config = readKairoPilotConfig(); const current = config.workbench!;
  const {instructions,...settings}=value;
  const globalRoot=current.instructionRoot||current.managementRoot;
  const source=readAgentsDirectory(globalRoot,'global');
   const name=source?.path.endsWith('AGENTS.override.md')?'AGENTS.override.md':'AGENTS.md';
  const file=path.join(globalRoot,name);const previous=fs.existsSync(file)?fs.readFileSync(file,'utf8'):undefined;
  try {
    writeAgentsFile(globalRoot,instructions,name);
    config.workbench={...current,...settings,instructions:'',version:2,
      legacyApprovalMode:current.legacyApprovalMode ?? current.permissions.policy.approvalMode};saveKairoPilotConfig(config);
    if (JSON.stringify(current.permissions)!==JSON.stringify(config.workbench.permissions)) { clearSessionApprovalGrants(); revokePluginConnections(); }

  }catch(error){if(previous!==undefined)writeAgentsFile(globalRoot,previous,name);else if(fs.existsSync(file))fs.unlinkSync(file);throw error;}
}
