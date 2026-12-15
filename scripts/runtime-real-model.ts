import { app } from 'electron';
import fs from 'node:fs';
import { realModelConfigPath } from './realModelConfig';
import path from 'node:path';
import { ensureAppPaths } from '../src/main/services/appRuntime';
import { loadKairoPilotConfigFromDiskAsync, initializeKairoPilotConfig } from '../src/main/store/configRepository';
import { splitAgentModel } from '../src/main/store/configModelUtils';
import { DEFAULT_CONFIG } from '../src/main/store/configDefaults';
import { createDefaultAgentPermissions, createDefaultPolicyConfig } from '../src/shared/contracts';
import { createLLMProvider } from '../src/main/core/llm/provider';
import type { LLMProvider } from '../src/main/core/llm/types';
import type { RuntimeUpdateEvent } from '../src/shared/contracts';
import { AgentRuntime } from '../src/main/core/agent/runtime';
import { PermissionGuard } from '../src/main/core/security/permissions';
import { ReadFileTool, WriteFileTool } from '../src/main/core/tools/filesystem';
import { createActiveProject } from '../src/main/services/projectService';
import { createActiveAgentSession } from '../src/main/services/chatService';
import { getRunSteps } from '../src/main/store/chat';

const output = process.env.KAIROPILOT_RUNTIME_REAL_OUTPUT;
if (!output || !process.env.KAIROPILOT_TEST_ROOT) throw new Error('Use the isolated runtime real-model runner.');
app.setName('KairoPilot');
const checks: string[] = [];
let calls = 0;
let stage = 'initialization';
const assert = (condition: unknown, label: string) => { if (!condition) throw new Error(label); checks.push(label); };
const progress = (name: string) => { stage = name; process.stdout.write(JSON.stringify({ stage }) + '\n'); };

async function run() {
  await app.whenReady();
  // Read and decrypt in memory; never initialize or modify the user's real profile.
  const source = (await loadKairoPilotConfigFromDiskAsync(realModelConfigPath())).config;
  const selection = splitAgentModel(source.workbench!.defaultModel);
  const configured = selection ? source.models.providers[selection.providerKey] : undefined;
  if (!selection || !configured) throw new Error('No usable configured model.');
  const external = createLLMProvider({ provider: configured.provider, model: selection.modelId, baseUrl: configured.baseUrl, apiKey: configured.apiKey, maxRetries: 0 });
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 150000);
  const limited: LLMProvider = {
    config: external.config, adapter: external.adapter, getCapabilities: () => external.getCapabilities(),
    complete: request => {
      if (++calls > 6) throw new Error('Real-model acceptance request budget reached.');
      return external.complete({ ...request, signal: AbortSignal.any([controller.signal, ...(request.signal ? [request.signal] : [])]) });
    },
    chat: (messages, tools) => external.chat(messages, tools),
    stream: async (request, emit) => {
      if (++calls > 6) throw new Error('Real-model acceptance request budget reached.');
      await external.stream!({ ...request, signal: AbortSignal.any([controller.signal, ...(request.signal ? [request.signal] : [])]) }, emit);
    }
  };
  try {
    const paths = ensureAppPaths();
    const config = structuredClone(DEFAULT_CONFIG);
    // Only a non-secret placeholder is stored in the isolated profile.
    config.models.providers = { acceptance: { provider: 'custom', baseUrl: 'http://127.0.0.1:1/v1', apiKey: '', model: [{ id: 'isolated', name: 'Isolated acceptance' }] } };
    config.workbench!.defaultModel = 'acceptance/isolated';
    fs.writeFileSync(path.join(paths.userDataPath, 'kairopilot.json'), JSON.stringify(config), { mode: 0o600 });
    await initializeKairoPilotConfig();
    const root = path.join(paths.userDataPath, 'synthetic-workspace'); fs.mkdirSync(root);
    const input = path.join(root, 'sample.txt'); fs.writeFileSync(input, 'SYNTHETIC_RUNTIME_VALUE=cedar-17');
    const project = createActiveProject('Runtime synthetic acceptance', root);
    const session = createActiveAgentSession('Runtime real-model acceptance', project.id);
    const permissions = { ...createDefaultAgentPermissions(), executionProfile: 'approved_execution' as const,
      policy: { ...createDefaultPolicyConfig('approved_execution'), approvalMode: 'on_write' as const },
      fileSystem: { read: true, write: true, allowedPaths: [root] }, shell: { enabled: false, allowedCommands: [] }, network: { enabled: false } };
    const runtime = new AgentRuntime(limited, new PermissionGuard(permissions), root,
      'You are testing a synthetic local workspace. Use only the supplied tools on explicitly requested paths. Follow the user request exactly. Do not access other resources. Keep final answers under 50 words.');
    runtime.registerTool(ReadFileTool); runtime.registerTool(WriteFileTool);
    const options = { sessionId: session.id, maxIterations: 3 };
    progress('real model: file read and final answer');
    const read = await runtime.chat(`Use read_file to read ${input}, then report the exact SYNTHETIC_RUNTIME_VALUE.`, undefined, options);
    assert(read.status === 'completed' && read.content?.includes('cedar-17'), 'real model reads synthetic input and completes');
    assert(getRunSteps(read.runId).some(step => step.type === 'tool_result' && step.status === 'completed'), 'tool results persist');
    progress('real model: cancel delivered stream');
    let stopped = false;
    const onUpdate = (event: RuntimeUpdateEvent) => {
      if (event.type === 'assistant-delta' && event.content && !stopped) { stopped = true; void runtime.cancelRun(event.runId); }
    };
    const cancelled = await runtime.chat('Do not use tools. Write ten paragraphs about an imaginary orchard.', onUpdate, options);
    assert(cancelled.status === 'cancelled' && stopped, 'real stream cancellation terminates the run');
    assert(runtime.getHistory().some(message => message.interrupted && message.content.length), 'delivered partial text stays in model history');
    progress('real model: approval and resume');
    const target = path.join(root, 'approved.txt');
    const pending = await runtime.chat(`Use write_file to write exactly SYNTHETIC_APPROVAL_OK to ${target}.`, undefined, options);
    assert(pending.status === 'waiting_approval' && !fs.existsSync(target), 'write waits for approval without side effects');
    const resumed = await runtime.resumeRun(pending.approvalId!, true);
    assert(resumed.status === 'completed' && fs.readFileSync(target, 'utf8') === 'SYNTHETIC_APPROVAL_OK', 'approval resumes exactly the requested synthetic write');
    const attempts = getRunSteps(resumed.runId).filter(step => step.metadata?.kind === 'model_request');
    assert(attempts.length > 0, 'model attempts carry durable audit records');
  } finally { clearTimeout(deadline); }
}
run().then(() => { fs.writeFileSync(path.join(output!, 'report.json'), JSON.stringify({ success: true, checks, calls })); app.exit(0); }).catch(() => {
  // Stage and checks contain only fixed acceptance labels; do not serialize provider exceptions.
  fs.writeFileSync(path.join(output!, 'report.json'), JSON.stringify({ success: false, stage, checks, calls, error: 'Acceptance did not complete; no provider credentials or request details are logged.' })); app.exit(1);
});
