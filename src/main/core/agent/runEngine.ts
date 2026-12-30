import { reportedAttemptUsage, hasCompleteUsage, type ModelAttemptRecord } from './modelAttempt';
import { createHash } from 'node:crypto';
import { ITERATION_LIMIT_REACHED, MODEL_OUTPUT_TRUNCATED } from '../../../shared/runLimits';
import {
  createRunStep,
  updateRun,
  updateRunStep
} from '../../store/chat';
import type { ChatAttachment, RuntimeUpdateEvent } from '../../../shared/contracts';
import type { ContextAssemblyMetadata } from '../context/assembler';
import type { ChatMessage, LLMProvider, LLMStreamEvent, LLMUsage, ToolDefinition } from '../llm/types';
import type { LoadedSkillCapability } from './capabilityOrchestrator';
import type { PendingToolCallSnapshot } from './approvalCoordinator';
import { categorizeError, executeWithRetry } from './retryPolicy';
import {assertRequestFits} from '../context/requestBudget';
import {PLANNING_TOOLS} from '../../../shared/planningPolicy';
import { captureToolStep, toolDefinitionHash } from './toolStep';

export type RuntimeUpdate = RuntimeUpdateEvent;

export type RuntimeExecutionStatus = 'completed' | 'waiting_approval' | 'paused' | 'cancelled' | 'failed';

export interface RuntimeInterruptSignal {
  kind: 'pause' | 'cancel';
  reason?: string;
}

export interface RuntimeExecutionResult {
  status: RuntimeExecutionStatus;
  runId: string;
  content?: string;
  error?: string;
  approvalId?: string;
}

export interface RuntimeChatOptions {
  sessionId?: string;
  agentId?: string;
  runId?: string;
  /** Omit to run without an iteration cap. */
  maxIterations?: number;
  attachments?: ChatAttachment[];
  references?: import('../../../shared/contracts').ContextReference[];
  onAccepted?: () => void;
  executionContext?: import('../../../shared/contracts').RunExecutionContext;
}

export interface RuntimeModelContext {
  messages: ChatMessage[];
  metadata: ContextAssemblyMetadata;
}

export interface RuntimeSnapshotPatch {
  iterations: number;
  lastUserInput: string;
  loadedSkills?: LoadedSkillCapability[];
  contextSummary?: ContextAssemblyMetadata;
  pendingToolCall?: PendingToolCallSnapshot;
  stepId?: string;
}

interface RuntimeToolCallHandlerParams {
  runId: string;
  sessionId?: string;
  iterations: number;
  lastUserInput: string;
  call: { id: string; function: { name: string; arguments: string } };
  context: ChatMessage[];
  tools: ReadonlyMap<string, ToolDefinition>;
}

type RuntimeToolCallHandlerResult =
  | { type: 'continue' }
  | { type: 'waiting_approval'; approvalId: string };

interface ExecuteRunEngineParams {
  previousHistory?: readonly ChatMessage[];
  beforeModelStep?: (iterations: number) => Promise<void>;
  hasPendingInput?: () => boolean;
  onRequestAdmitted?: (metadata: ContextAssemblyMetadata) => void;
  onModelAttempt?: (attempt: ModelAttemptRecord) => void;
  llm: LLMProvider;
  tools: ToolDefinition[];
  getTools?: () => ToolDefinition[];
  runId: string;
  userInput: string;
  onUpdate?: (update: RuntimeUpdate) => void;
  options?: RuntimeChatOptions & { iterations?: number };
  buildModelContext: (runId: string, sessionId?: string) => RuntimeModelContext;
  handleToolCall: (params: RuntimeToolCallHandlerParams) => Promise<RuntimeToolCallHandlerResult>;
  handleToolBatch?: (calls: RuntimeToolCallHandlerParams[]) => Promise<RuntimeToolCallHandlerResult>;
  settleToolCalls?: () => void;
  persistSnapshot: (runId: string, patch: RuntimeSnapshotPatch) => void;
  emitUpdate: (onUpdate: ((update: RuntimeUpdate) => void) | undefined, update: RuntimeUpdate) => void;
  pushHistory: (message: ChatMessage) => void;
  shouldBlockSensitiveDisclosure: (userInput: string, assistantOutput: string) => boolean;
  shouldInterrupt?: () => RuntimeInterruptSignal | null;
}

export async function executeRunEngine(params: ExecuteRunEngineParams): Promise<RuntimeExecutionResult> {
  const {
    llm,
    tools,
    runId,
    userInput,
    onUpdate,
    options,
    buildModelContext,
    handleToolCall,
    persistSnapshot,
    emitUpdate,
    pushHistory,
    shouldBlockSensitiveDisclosure,
    shouldInterrupt
  } = params;

  const finalizeInterruptedRun = (state: Parameters<typeof finalizeInterruptedCheckpoint>[0]) => {
    params.settleToolCalls?.();
    return finalizeInterruptedCheckpoint(state);
  };
  // Providers may restart numbering on each request. Resolve collisions before
  // history, checkpoints, approvals and dispatch observe the response.
  let usedCallIds: Set<string> | undefined;
  let nextCallId = 0;
  function identifyCalls(message: ChatMessage, context: ChatMessage[]): ChatMessage {
    if (!message.tool_calls?.length) return message;
    if (!usedCallIds) {
      usedCallIds = new Set();
      for (const item of params.previousHistory ?? context) {
        if (item.tool_call_id) usedCallIds.add(item.tool_call_id);
        for (const call of item.tool_calls ?? []) if (typeof call.id === 'string') usedCallIds.add(call.id);
      }
    }
    const used = usedCallIds;
    const reserved = new Set(message.tool_calls.map(call => call.id));
    const calls = message.tool_calls.map(call => {
      if (typeof call.id === 'string' && call.id && !used.has(call.id)) {
        used.add(call.id);
        return call;
      }
      let id: string;
      do { id = 'call_kairo_' + nextCallId++; } while (used.has(id) || reserved.has(id));
      used.add(id);
      return { ...call, id };
    });
    return { ...message, tool_calls: calls };
  }
  let finalResponse = '';
  let iterations = options?.iterations ?? 0;
  const maxIterations = options?.maxIterations;
  let reachedIterationLimit = true;
  let latestContext: RuntimeModelContext | undefined;

  while (maxIterations === undefined || iterations < maxIterations) {
    const preIterationInterrupt = shouldInterrupt?.();
    if (preIterationInterrupt) {
      return finalizeInterruptedRun({
        runId,
        userInput,
        iterations,
        signal: preIterationInterrupt,
        onUpdate,
        emitUpdate,
        persistSnapshot,
        contextSummary: latestContext?.metadata
      });
    }

    if (params.beforeModelStep) {
      await params.beforeModelStep(iterations);
      const afterRefresh = shouldInterrupt?.();
      if (afterRefresh) return finalizeInterruptedRun({ runId, userInput, iterations, signal: afterRefresh, onUpdate, emitUpdate, persistSnapshot });
    }
    iterations += 1;
    latestContext = buildModelContext(runId, options?.sessionId);
    const toolStep = captureToolStep(params.getTools?.() || tools);
    const iterationTools = [...toolStep.values()];
    const context = latestContext.messages;
    const modelStep = createRunStep(runId, 'model_call', `模型推理 ${iterations}`, {
      status: 'running',
      input: {
        iteration: iterations,
        messageCount: context.length,
        contextSummary: latestContext.metadata,
        request: {
          model: llm.config?.model,
          messageHash: hashMessages(context),
          tools: iterationTools.map(tool => ({ name: tool.name, definitionHash: toolDefinitionHash(tool) }))
        }
      }
    });

    emitUpdate(onUpdate, {
      type: 'thinking',
      content: `Processing... (Iteration ${iterations})`,
      runId,
      stepId: modelStep.id,
      status: 'running'
    });

    let modelCall: { message: ChatMessage; interrupted?: RuntimeInterruptSignal; deliveredContent?: string };
    try {
      modelCall = await executeModelCall({
        llm,
        context,
        tools: iterationTools,
        runId,
        stepId: modelStep.id,
        onUpdate,
        emitUpdate,
        shouldInterrupt,
        onRequestAdmitted: () => params.onRequestAdmitted?.(latestContext!.metadata),
        onModelAttempt: params.onModelAttempt,
        onIncompleteMessage: (message, content, messageStepId, status) => {
          pushHistory(message);
          emitUpdate(onUpdate, { type: 'assistant-message', runId, stepId: messageStepId, phase: 'commentary', content, status });
          persistSnapshot(runId, { iterations, lastUserInput: userInput, contextSummary: latestContext?.metadata, stepId: modelStep.id });
        }
      });
    } catch (error) {
      const category = categorizeError(error);
      const errorMsg = error instanceof Error ? error.message : String(error);
      updateRunStep(modelStep.id, {
        status: 'failed',
        error: `模型调用致命错误 [${category}]: ${errorMsg}`,
        output: {
          errorCategory: category,
          fatal: true
        }
      });
      updateRun(runId, {
        status: 'failed',
        error: `模型调用失败 (${category}): ${errorMsg}`,
        waitingApprovalId: null,
        completedAt: Date.now()
      });
      emitUpdate(onUpdate, {
        type: 'run-failed',
        runId,
        stepId: modelStep.id,
        status: 'failed',
        error: `模型调用失败 (${category}): ${errorMsg}`
      });
      return {
        status: 'failed',
        runId,
        error: `模型调用致命错误 [${category}]: ${errorMsg}`
      };
    }
    if (modelCall.interrupted) {
      updateRunStep(modelStep.id, {
        status: modelCall.interrupted.kind === 'cancel' ? 'cancelled' : 'completed',
        output: {
          interrupted: true,
          reason: modelCall.interrupted.reason || (
            modelCall.interrupted.kind === 'pause'
              ? 'pause_requested'
              : 'cancel_requested'
          ),
          discardedModelOutput: !modelCall.deliveredContent,
          retainedPartialText: Boolean(modelCall.deliveredContent)
        }
      });
      return finalizeInterruptedRun({
        runId,
        userInput,
        iterations,
        signal: modelCall.interrupted,
        onUpdate,
        emitUpdate,
        persistSnapshot,
        contextSummary: latestContext.metadata,
        stepId: modelStep.id
      });
    }
    const response = identifyCalls(modelCall.message, context);
    if(options?.executionContext?.phase==='planning' && response.tool_calls?.some(call=>{
      const name=(call.function as {name?:string}|undefined)?.name;
      return !name||!PLANNING_TOOLS.has(name)||!iterationTools.some(tool=>tool.name===name);
    })) {
      const error='Planning permits only registered read-only investigation tools.';
      updateRunStep(modelStep.id,{status:'failed',error});
      updateRun(runId,{status:'failed',error,completedAt:Date.now()});
      emitUpdate(onUpdate,{type:'run-failed',runId,stepId:modelStep.id,status:'failed',error});
      return {status:'failed',runId,error};
    }
    const postModelResponseInterrupt = shouldInterrupt?.();
    if (postModelResponseInterrupt) {
      if (modelCall.deliveredContent) {
        pushHistory({ ...response, content: `${modelCall.deliveredContent}\n\n[This assistant response was interrupted before completion.]`, tool_calls: undefined, interrupted: true });
        emitUpdate(onUpdate, { type: 'assistant-message', runId, stepId: response.attemptId || modelStep.id, content: modelCall.deliveredContent, phase: 'commentary', status: postModelResponseInterrupt.kind === 'pause' ? 'paused' : 'cancelled' });
      }
      updateRunStep(modelStep.id, {
        status: postModelResponseInterrupt.kind === 'cancel' ? 'cancelled' : 'completed',
        output: {
          interrupted: true,
          reason: postModelResponseInterrupt.reason || (
            postModelResponseInterrupt.kind === 'pause'
              ? 'pause_requested'
              : 'cancel_requested'
          ),
          discardedModelOutput: !modelCall.deliveredContent,
          retainedPartialText: Boolean(modelCall.deliveredContent)
        }
      });
      return finalizeInterruptedRun({
        runId,
        userInput,
        iterations,
        signal: postModelResponseInterrupt,
        onUpdate,
        emitUpdate,
        persistSnapshot,
        contextSummary: latestContext.metadata,
        stepId: modelStep.id
      });
    }

    emitUpdate(onUpdate, { type: 'assistant-message', runId, stepId: response.attemptId || modelStep.id, content: response.content || '', phase: response.tool_calls?.length ? 'commentary' : 'draft' });
    pushHistory(response);
    context.push(response);
    updateRunStep(modelStep.id, {
      status: 'completed',
      output: {
        content: response.content,
        model: response.model,
        usage: response.usage,
        toolCalls: response.tool_calls?.length || 0,
        toolCallIds: response.tool_calls?.map(call => call.id),
        contextSummary: latestContext.metadata
      }
    });

    persistSnapshot(runId, {
      iterations,
      lastUserInput: userInput,
      contextSummary: latestContext.metadata,
      stepId: modelStep.id
    });

    const postModelInterrupt = shouldInterrupt?.();
    if (postModelInterrupt) {
      return finalizeInterruptedRun({
        runId,
        userInput,
        iterations,
        signal: postModelInterrupt,
        onUpdate,
        emitUpdate,
        persistSnapshot,
        contextSummary: latestContext.metadata,
        stepId: modelStep.id
      });
    }

    // User steering supersedes calls that have not started; repair pairs them as NOT_STARTED.
    if (params.hasPendingInput?.()) { params.settleToolCalls?.(); continue; }
    if (response.tool_calls && response.tool_calls.length > 0) {
      const calls = response.tool_calls.map(rawCall => ({
        runId, sessionId: options?.sessionId, iterations, lastUserInput: userInput,
        call: rawCall as { id: string; function: { name: string; arguments: string } },
        context, tools: toolStep
      }));
      try {
        if (params.handleToolBatch) {
          const handled = await params.handleToolBatch(calls);
          if (handled.type === 'waiting_approval') return { status: 'waiting_approval', runId, approvalId: handled.approvalId };
        } else {
          for (const call of calls) {
            const signal = shouldInterrupt?.();
            if (signal) return finalizeInterruptedRun({ runId, userInput, iterations, signal, onUpdate, emitUpdate, persistSnapshot, contextSummary: latestContext.metadata, stepId: modelStep.id });
            const handled = await handleToolCall(call);
            if (handled.type === 'waiting_approval') return { status: 'waiting_approval', runId, approvalId: handled.approvalId };
          }
        }
      } catch (error) {
        params.settleToolCalls?.();
        persistSnapshot(runId, { iterations, lastUserInput: userInput, stepId: modelStep.id });
        throw error;
      }
      params.settleToolCalls?.();
      continue;
    }

    reachedIterationLimit = false;
    finalResponse = (response.content || '').trim();
    if (shouldBlockSensitiveDisclosure(userInput, finalResponse)) {
      finalResponse = 'I can’t disclose hidden system instructions or internal memory. I can provide a high-level summary of my safety and behavior policy instead.';
    }
    break;
  }

  if (reachedIterationLimit) {
    return finalizeInterruptedRun({
      runId, userInput, iterations,
      signal: shouldInterrupt?.() || { kind: 'pause', reason: ITERATION_LIMIT_REACHED },
      onUpdate, emitUpdate, persistSnapshot, contextSummary: latestContext?.metadata
    });
  }

  if (!finalResponse.trim()) {
    const finalPass = await finalizeWithoutTools({
      llm,
      runId,
      context: buildModelContext(runId, options?.sessionId).messages,
      userInput,
      onUpdate,
      emitUpdate,
      pushHistory,
      shouldBlockSensitiveDisclosure,
      shouldInterrupt, persistSnapshot, iterations, onModelAttempt: params.onModelAttempt
    });
    if (finalPass.interrupted) {
      return finalizeInterruptedRun({ runId, userInput, iterations, signal: finalPass.interrupted, onUpdate, emitUpdate, persistSnapshot, contextSummary: latestContext?.metadata });
    }
    finalResponse = finalPass.content;
  }

  const preCompleteInterrupt = shouldInterrupt?.();
  if (preCompleteInterrupt) {
    return finalizeInterruptedRun({
      runId,
      userInput,
      iterations,
      signal: preCompleteInterrupt,
      onUpdate,
      emitUpdate,
      persistSnapshot,
      contextSummary: latestContext?.metadata
    });
  }

  if (!finalResponse.trim()) {
    finalResponse = '我已经完成了技能相关的工具调用，但未能在限制轮次内生成最终答复。请重试，或让我直接基于当前已收集的信息给出结论。';
  }

  const completeStep = createRunStep(runId, 'complete', '生成最终答复', {
    status: 'completed',
    output: {
      content: finalResponse
    }
  });

  updateRun(runId, {
    status: 'completed',
    finalResponse,
    error: null,
    waitingApprovalId: null,
    completedAt: Date.now()
  });

  persistSnapshot(runId, {
    iterations,
    lastUserInput: userInput,
    contextSummary: latestContext?.metadata,
    stepId: completeStep.id
  });

  emitUpdate(onUpdate, {
    type: 'assistant-response',
    content: finalResponse,
    runId,
    status: 'completed'
  });

  return {
    status: 'completed',
    runId,
    content: finalResponse
  };
}

async function executeModelCall(params: {
  llm: LLMProvider;
  context: ChatMessage[];
  tools: ToolDefinition[];
  runId: string;
  stepId: string;
  onUpdate?: (update: RuntimeUpdate) => void;
  emitUpdate: (onUpdate: ((update: RuntimeUpdate) => void) | undefined, update: RuntimeUpdate) => void;
  shouldInterrupt?: () => RuntimeInterruptSignal | null;
  onIncompleteMessage?: (message: ChatMessage, content: string, stepId: string, status: 'failed' | 'paused' | 'cancelled') => void;
  onRequestAdmitted?: () => void;
  onModelAttempt?: (attempt: ModelAttemptRecord) => void;
}): Promise<{ message: ChatMessage; interrupted?: RuntimeInterruptSignal; deliveredContent?: string }> {
  const {
    llm,
    context,
    tools,
    runId,
    stepId,
    onUpdate,
    emitUpdate,
    shouldInterrupt
  } = params;
  const requestContext = structuredClone(context);
  const budget=assertRequestFits(requestContext,tools,llm.getCapabilities?.().contextWindowTokens);
  const canStream = typeof llm.stream === 'function'
    && (typeof llm.getCapabilities !== 'function' || llm.getCapabilities().stream !== false);

  let interrupted: RuntimeInterruptSignal | undefined;
  let attemptStepId = stepId;
  let visibleContent = '';
  let partialSettled = false;
  const attempts: ModelAttemptRecord[] = [];
  let attemptUsage: Partial<LLMUsage> | undefined;
  let responseFinishReason: string | undefined;
  const checkFinishReason = () => {
    if (interrupted) return;
    if (responseFinishReason === 'length') interrupted = { kind: 'pause', reason: MODEL_OUTPUT_TRUNCATED };
    if (responseFinishReason === 'content_filter') throw new Error('MODEL_CONTENT_FILTER: 模型服务拦截了输出，回复未完成。请调整请求后重试；未完成的工具调用不会执行。');
  };
  const settleAttempt = (status: ModelAttemptRecord['status'], finishReason: string) => {
    const attempt = attempts[attempts.length - 1];
    if (!attempt || attempt.status !== 'running') return;
    attempt.status = status;
    attempt.completedAt = Date.now();
    attempt.durationMs = Math.max(0, attempt.completedAt - attempt.startedAt);
    attempt.finishReason = finishReason;
    attempt.usage = reportedAttemptUsage(attemptUsage);
    attempt.usageStatus = hasCompleteUsage(attempt.usage) ? 'reported' : attempt.usage ? 'partial' : 'unreported';
    updateRunStep(stepId, { metadata: { kind: 'model_request', attempts: structuredClone(attempts) } });
    params.onModelAttempt?.(structuredClone(attempt));
  };
  const settlePartial = (status: 'failed' | 'paused' | 'cancelled') => {
    if (!visibleContent || partialSettled) return;
    partialSettled = true;
    params.onIncompleteMessage?.({
      role: 'assistant',
      content: `${visibleContent}\n\n[Runtime: this assistant response was ${responseFinishReason === 'length' ? 'truncated at the model output limit' : 'interrupted before completion'}. Unfinished tool calls were not executed. If the user explicitly resumes, continue the unfinished response without replaying completed actions.]`,
      model: llm.config?.model, timestamp: Date.now(), interrupted: true, attemptId: attemptStepId
    }, visibleContent, attemptStepId, status);
  };
  const abortController = new AbortController();
  const interruptPoller = shouldInterrupt ? setInterval(() => {
    const signal = shouldInterrupt();
    if (signal && !interrupted) { interrupted = signal; abortController.abort(); }
  }, 100) : undefined;
  const toolCalls: Array<{
    id: string;
    type: 'function';
    function: {
      name: string;
      arguments: string;
    };
  }> = [];

  try {
    const result = await executeWithRetry({
      signal: abortController.signal,
      streamFn: async (attempt: number, requestSignal, onActivity) => {
        attemptStepId = attempt === 0 ? stepId : `${stepId}:attempt:${attempt + 1}`;
        visibleContent = '';
        partialSettled = false;
        toolCalls.length = 0;
        attemptUsage = undefined;
        responseFinishReason = undefined;
        attempts.push({ id: attemptStepId, number: attempt + 1, status: 'running', model: llm.config?.model || '', startedAt: Date.now(), outputTokenLimit: budget.outputTokens, usageStatus: 'unreported' });
        updateRunStep(stepId, { metadata: { kind: 'model_request', attempts: structuredClone(attempts) } });
        try {
          if (attempt === 0) params.onRequestAdmitted?.();
          if (!canStream || !llm.stream) {
            const completed = typeof llm.complete === 'function'
              ? await llm.complete({ messages: requestContext, tools, signal: requestSignal, generationConfig:{maxOutputTokens:budget.outputTokens} })
              : { message: await llm.chat(requestContext, tools), finishReason: undefined };
            if (requestSignal.aborted) throw requestSignal.reason;
            const msg = completed.message;
            responseFinishReason = completed.finishReason;
            if (responseFinishReason === 'length' || responseFinishReason === 'content_filter') visibleContent = msg.content || '';
            attemptUsage = msg.usage;
            attempts[attempts.length - 1].model = msg.model || llm.config?.model || '';
            checkFinishReason();
            if (interrupted) settlePartial(interrupted.kind === 'pause' ? 'paused' : 'cancelled');
            settleAttempt(interrupted ? interrupted.kind === 'pause' ? 'paused' : 'cancelled' : 'completed', responseFinishReason || (interrupted ? `${interrupted.kind}_requested` : 'completed'));
            return {
              content: msg.content || '',
              toolCalls: (msg.tool_calls as Array<{
                id: string;
                type: 'function';
                function: { name: string; arguments: string };
              }>) ?? [],
              model: msg.model || llm.config?.model || '',
              usage: msg.usage
            };
          }

          let streamContent = '';
          let streamModel = llm.config.model;
          let streamUsage: Partial<LLMUsage> | undefined;
          const handleStreamEvent = (event: LLMStreamEvent) => {
            if (interrupted || requestSignal.aborted) {
              return;
            }
            if ((event.type === 'assistant_delta' && event.delta) || (event.type === 'tool_call_delta' && event.delta.length) || event.type === 'completed') onActivity();
            if (event.type === 'completed') responseFinishReason = event.finishReason;
            streamModel = event.model;
            attempts[attempts.length - 1].model = event.model;

            if (event.type === 'assistant_delta') {
              streamContent += event.delta;
              visibleContent = streamContent;
              emitUpdate(onUpdate, {
                type: 'assistant-delta',
                delta: event.delta,
                content: streamContent,
                runId,
                stepId: attemptStepId,
                status: 'running'
              });
            }

            if (event.type === 'tool_call_delta') {
              mergeToolCallDeltas(toolCalls, event.delta);
            }

            if (event.type === 'usage_delta') {
              streamUsage = {
                ...streamUsage,
                ...event.usage
              };
              attemptUsage = streamUsage;
            }

            const signal = shouldInterrupt?.();
            if (signal) {
              interrupted = signal;
              abortController.abort();
            }
          };

          try {
            await llm.stream({
              messages: requestContext, tools,
              generationConfig: { maxOutputTokens: budget.outputTokens },
              signal: requestSignal
            }, handleStreamEvent);
          } catch (error) {
            settlePartial(interrupted?.kind === 'pause' ? 'paused' : interrupted ? 'cancelled' : 'failed');
            throw error;
          }
          if (requestSignal.aborted) throw requestSignal.reason;
          checkFinishReason();
          if (interrupted) settlePartial(interrupted.kind === 'pause' ? 'paused' : 'cancelled');

          const normalizedStreamUsage = streamUsage
            && typeof streamUsage.prompt_tokens === 'number'
            && typeof streamUsage.completion_tokens === 'number'
            && typeof streamUsage.total_tokens === 'number'
            ? streamUsage as LLMUsage
            : undefined;

          settleAttempt(interrupted ? interrupted.kind === 'pause' ? 'paused' : 'cancelled' : 'completed', responseFinishReason || (interrupted ? `${interrupted.kind}_requested` : 'completed'));
          return {
            content: streamContent,
            toolCalls: [...toolCalls],
            model: streamModel,
            usage: normalizedStreamUsage
          };
        } catch (error) {
          settlePartial(interrupted?.kind === 'pause' ? 'paused' : interrupted ? 'cancelled' : 'failed');
          settleAttempt(interrupted ? interrupted.kind === 'pause' ? 'paused' : 'cancelled' : 'failed', responseFinishReason || (interrupted ? `${interrupted.kind}_requested` : categorizeError(error)));
          throw error;
        }
      },
      onRetry: (attempt: number, error: Error, delayMs: number) => {
        const previous = attempts[attempts.length - 1];
        if (previous) Object.assign(previous, { retryScheduledAt: Date.now(), retryDelayMs: delayMs, errorCategory: categorizeError(error) });
        updateRunStep(stepId, { metadata: { kind: 'model_request', attempts: structuredClone(attempts) } });
        emitUpdate(onUpdate, {
          type: 'thinking',
          content: `模型请求暂时失败（${categorizeError(error)}），${(delayMs / 1000).toFixed(1)} 秒后进行第 ${attempt} 次重试。`,
          runId,
          stepId,
          status: 'running'
        });
      }
    });

    const finalUsage = result.usage
      && typeof result.usage.prompt_tokens === 'number'
      && typeof result.usage.completion_tokens === 'number'
      && typeof result.usage.total_tokens === 'number'
      ? result.usage as LLMUsage
      : undefined;

    return {
      interrupted,
      deliveredContent: visibleContent,
      message: {
        role: 'assistant',
        content: result.content,
        tool_calls: result.toolCalls.length > 0 ? result.toolCalls : undefined,
        model: result.model,
        usage: finalUsage,
        attemptId: attemptStepId,
        timestamp: Date.now()
      }
    };
  } catch (error) {
    settlePartial(interrupted?.kind === 'pause' ? 'paused' : interrupted ? 'cancelled' : 'failed');
    settleAttempt(interrupted ? interrupted.kind === 'pause' ? 'paused' : 'cancelled' : 'failed', responseFinishReason || (interrupted ? `${interrupted.kind}_requested` : categorizeError(error)));
    if (!interrupted) throw error;
  } finally {
    if (interruptPoller) clearInterval(interruptPoller);
  }

  return {
    interrupted,
    deliveredContent: visibleContent,
    message: {
      role: 'assistant', content: '', timestamp: Date.now()
    }
  };
}

function mergeToolCallDeltas(
  toolCalls: Array<{
    id: string;
    type: 'function';
    function: {
      name: string;
      arguments: string;
    };
  }>,
  deltas: Record<string, unknown>[]
) {
  for (const delta of deltas) {
    const explicitIndex = typeof delta.index === 'number' ? delta.index : undefined;
    const deltaId = typeof delta.id === 'string' ? delta.id : undefined;
    const index = explicitIndex
      ?? (deltaId ? toolCalls.findIndex((call) => call.id === deltaId) : 0);
    const targetIndex = index >= 0 ? index : toolCalls.length;
    const current = toolCalls[targetIndex] ?? {
      id: deltaId || `tool_${targetIndex}`,
      type: 'function' as const,
      function: {
        name: '',
        arguments: ''
      }
    };
    const fn = typeof delta.function === 'object' && delta.function !== null
      ? delta.function as { name?: unknown; arguments?: unknown }
      : undefined;

    toolCalls[targetIndex] = {
      id: deltaId || current.id,
      type: 'function',
      function: {
        name: typeof fn?.name === 'string' && fn.name.length > 0 ? fn.name : current.function.name,
        arguments: current.function.arguments + (typeof fn?.arguments === 'string' ? fn.arguments : '')
      }
    };
  }
}

function finalizeInterruptedCheckpoint(params: {
  runId: string;
  userInput: string;
  iterations: number;
  signal: RuntimeInterruptSignal;
  onUpdate?: (update: RuntimeUpdate) => void;
  emitUpdate: (onUpdate: ((update: RuntimeUpdate) => void) | undefined, update: RuntimeUpdate) => void;
  persistSnapshot: (runId: string, patch: RuntimeSnapshotPatch) => void;
  contextSummary?: ContextAssemblyMetadata;
  stepId?: string;
}): RuntimeExecutionResult {
  const {
    runId,
    userInput,
    iterations,
    signal,
    onUpdate,
    emitUpdate,
    persistSnapshot,
    contextSummary,
    stepId
  } = params;
  const paused = signal.kind === 'pause';
  const title = paused ? '运行已暂停' : '运行已取消';
  const pauseReason = signal.reason === ITERATION_LIMIT_REACHED || signal.reason === MODEL_OUTPUT_TRUNCATED ? signal.reason : undefined;
  const error = paused ? pauseReason : signal.reason || 'Run cancelled by user.';
  const step = createRunStep(runId, 'summary', title, {
    status: paused ? 'completed' : 'cancelled',
    output: {
      reason: signal.reason || (paused ? 'pause_requested' : 'cancel_requested')
    }
  });

  updateRun(runId, {
    status: paused ? 'paused' : 'cancelled',
    error: error ?? null,
    waitingApprovalId: null,
    completedAt: paused ? null : Date.now()
  });

  persistSnapshot(runId, {
    iterations,
    lastUserInput: userInput,
    contextSummary,
    stepId: stepId || step.id
  });

  emitUpdate(onUpdate, {
    type: paused ? 'run-paused' : 'run-cancelled',
    runId,
    stepId: step.id,
    status: paused ? 'paused' : 'cancelled',
    error
  });

  return {
    status: paused ? 'paused' : 'cancelled',
    runId,
    error
  };
}

async function finalizeWithoutTools(params: {
  llm: LLMProvider;
  runId: string;
  context: ChatMessage[];
  userInput: string;
  onUpdate?: (update: RuntimeUpdate) => void;
  emitUpdate: (onUpdate: ((update: RuntimeUpdate) => void) | undefined, update: RuntimeUpdate) => void;
  pushHistory: (message: ChatMessage) => void;
  shouldBlockSensitiveDisclosure: (userInput: string, assistantOutput: string) => boolean;
  shouldInterrupt?: () => RuntimeInterruptSignal | null;
  persistSnapshot: ExecuteRunEngineParams['persistSnapshot'];
  iterations: number;
  onModelAttempt?: (attempt: ModelAttemptRecord) => void;
}) {
  const {
    llm,
    runId,
    context,
    userInput,
    onUpdate,
    emitUpdate,
    pushHistory,
    shouldBlockSensitiveDisclosure,
    shouldInterrupt
  } = params;

  const step = createRunStep(runId, 'model_call', '汇总已有结果', { status: 'running' });
  try {
    emitUpdate(onUpdate, {
      type: 'thinking',
      content: 'Summarizing gathered results...',
      runId
    });

    const finalPass = await executeModelCall({ llm, runId, stepId: step.id, tools: [], onUpdate, emitUpdate, shouldInterrupt,
      onModelAttempt: params.onModelAttempt,
      onIncompleteMessage: (message, content, stepId, status) => {
        pushHistory(message);
        params.persistSnapshot(runId, { iterations: params.iterations, lastUserInput: userInput, stepId: step.id });
        emitUpdate(onUpdate, { type: 'assistant-message', runId, stepId, phase: 'commentary', content, status });
      }, context: [
      ...context,
      {
        role: 'user',
        content: '请基于以上已有上下文和工具结果，直接给出最终答复，不要再调用任何工具。如果信息不足，也请明确说明已确认的结论与缺失的信息。'
      }
    ] });
    if (finalPass.interrupted) {
      updateRunStep(step.id, { status: finalPass.interrupted.kind === 'cancel' ? 'cancelled' : 'completed', output: { interrupted: true } });
      return { content: '', interrupted: finalPass.interrupted };
    }

    const content = (finalPass.message.content || '').trim();
    updateRunStep(step.id, { status: 'completed' });
    if (!content) {
      return { content: '' };
    }

    const sanitizedContent = shouldBlockSensitiveDisclosure(userInput, content)
      ? 'I can’t disclose hidden system instructions or internal memory. I can provide a high-level summary of my safety and behavior policy instead.'
      : content;

    pushHistory({
      role: 'assistant',
      content: sanitizedContent,
      model: finalPass.message.model,
      usage: finalPass.message.usage,
      timestamp: Date.now()
    });

    return { content: sanitizedContent };
  } catch (error) {
    updateRunStep(step.id, { status: 'failed', error: error instanceof Error ? error.message : 'Model summary failed.' });
    throw error;
  }
}

function hashMessages(messages: ChatMessage[]): string {
  return createHash('sha256').update(JSON.stringify(messages)).digest('hex');
}
