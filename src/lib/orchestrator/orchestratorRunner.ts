import { ROUTING_STRATEGY_VALUES } from "../../shared/constants/routingStrategies.ts";
import { inspectAndAdapt } from "./responseAdapter.ts";
import { selectToolsAndContext, type SelectedPayload } from "./toolContextSelector.ts";
import type { CheckpointStore } from "./checkpointStore.ts";
import type {
  CheckpointRecord,
  OrchestratorRunResult,
  StepResponse,
  TaskNode,
  ToolSpec,
} from "./types.ts";

export type StepExecutor = (params: {
  task: TaskNode;
  model: string;
  payload: SelectedPayload;
  priorOutputs: Record<string, StepResponse>;
  signal: AbortSignal;
}) => Promise<StepResponse>;

export interface RunDagOptions {
  runId: string;
  tasks: TaskNode[];
  availableTools: ToolSpec[];
  contextChunks: Array<{ id: string; text: string; tags?: string[] }>;
  checkpointStore: CheckpointStore;
  executor: StepExecutor;
  maxConcurrency?: number;
  signal?: AbortSignal;
}

/**
 * Executes a task DAG in parallel respecting dependencies, watchdog timeouts,
 * mid-task model escalation, cancellation, and checkpoint/resume.
 */
export async function runTaskDag(options: RunDagOptions): Promise<OrchestratorRunResult> {
  const {
    runId,
    tasks,
    availableTools,
    contextChunks,
    checkpointStore,
    executor,
    maxConcurrency = 4,
    signal,
  } = options;

  const existing = await checkpointStore.getAll(runId);
  const completedOutputs: Record<string, StepResponse> = {};
  const doneSet = new Set<string>();
  const failedSet = new Set<string>();

  for (const [taskId, rec] of Object.entries(existing)) {
    if (rec.status === "done" && rec.output) {
      doneSet.add(taskId);
      completedOutputs[taskId] = rec.output;
    }
  }

  const remaining = new Map(tasks.filter((t) => !doneSet.has(t.id)).map((t) => [t.id, t]));

  while (remaining.size > 0) {
    if (signal?.aborted) {
      return {
        runId,
        status: "cancelled",
        checkpoints: await checkpointStore.getAll(runId),
      };
    }

    const ready = Array.from(remaining.values()).filter((t) =>
      t.dependencies.every((dep) => doneSet.has(dep))
    );

    if (ready.length === 0) {
      // Either a dependency failed or there is a cycle
      return {
        runId,
        status: failedSet.size > 0 ? "partial" : "failed",
        checkpoints: await checkpointStore.getAll(runId),
      };
    }

    const batch = ready.slice(0, maxConcurrency);
    await Promise.all(
      batch.map(async (task) => {
        remaining.delete(task.id);
        const result = await executeTaskWithWatchdog({
          runId,
          task,
          availableTools,
          contextChunks,
          completedOutputs,
          checkpointStore,
          executor,
          parentSignal: signal,
        });

        if (result.status === "done" && result.output) {
          doneSet.add(task.id);
          completedOutputs[task.id] = result.output;
        } else {
          failedSet.add(task.id);
        }
      })
    );
  }

  return {
    runId,
    status: failedSet.size > 0 ? "partial" : "completed",
    checkpoints: await checkpointStore.getAll(runId),
  };
}

const STRATEGY_NAMES = new Set<string>(ROUTING_STRATEGY_VALUES);

async function executeTaskWithWatchdog(params: {
  runId: string;
  task: TaskNode;
  availableTools: ToolSpec[];
  contextChunks: Array<{ id: string; text: string; tags?: string[] }>;
  completedOutputs: Record<string, StepResponse>;
  checkpointStore: CheckpointStore;
  executor: StepExecutor;
  parentSignal?: AbortSignal;
}): Promise<CheckpointRecord> {
  const {
    runId,
    task,
    availableTools,
    contextChunks,
    completedOutputs,
    checkpointStore,
    executor,
    parentSignal,
  } = params;

  const payload = selectToolsAndContext(task, availableTools, contextChunks);
  const ordered = [
    task.preferredModel,
    ...(task.fallbackModel ? [task.fallbackModel] : []),
    ...(task.modelCandidates ?? []),
  ];
  // Filter out strategy names, but always keep at least the preferredModel as a fallback.
  const filtered = Array.from(new Set(ordered)).filter((c) => Boolean(c) && !STRATEGY_NAMES.has(c));
  const candidates = filtered.length > 0 ? filtered : [task.preferredModel].filter(Boolean);
  let candidateIndex = 0;
  let currentModel = candidates[0];
  // Max total attempts: try each candidate once (candidates.length), plus maxRetries
  // for same-model retries on non-escalating errors. Cap at candidates.length + maxRetries.
  const maxAttempts = candidates.length + task.maxRetries;
  let attempt = 0;
  let lastOutput: StepResponse | undefined;
  // Per-attempt timeout: divide total task timeout by number of candidates (capped at 3),
  // leaving room for multiple attempts within the 30s budget.
  const maxCandidates = Math.min(3, Math.max(1, candidates.length));
  const perAttemptTimeoutMs = Math.max(5000, Math.floor(task.timeoutMs / maxCandidates));

  while (attempt < maxAttempts && candidateIndex < candidates.length) {
    if (parentSignal?.aborted) {
      break;
    }
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), perAttemptTimeoutMs);

    let response: StepResponse;
    try {
      response = await executor({
        task,
        model: currentModel,
        payload,
        priorOutputs: completedOutputs,
        signal: controller.signal,
      });
      lastOutput = response;
    } catch (err) {
      const timedOut = controller.signal.aborted && !parentSignal?.aborted;
      response = {
        ok: false,
        content: "",
        error: timedOut ? "watchdog_timeout" : err instanceof Error ? err.message : String(err),
        modelUsed: currentModel,
      };
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    }

    const hasNextCandidate = candidateIndex + 1 < candidates.length;
    const decision = inspectAndAdapt(response, attempt, task.maxRetries, hasNextCandidate, {
      requiresToolCall: task.requiredTools.length > 0,
    });
    if (decision.action === "advance") {
      const record: CheckpointRecord = {
        runId,
        taskId: task.id,
        status: "done",
        attempt,
        modelUsed: currentModel,
        output: response,
        updatedAt: new Date().toISOString(),
      };
      await checkpointStore.set(record);
      return record;
    }

    if (parentSignal?.aborted) {
      const record: CheckpointRecord = {
        runId,
        taskId: task.id,
        status: "cancelled",
        attempt,
        modelUsed: currentModel,
        error: "parent_cancelled",
        updatedAt: new Date().toISOString(),
      };
      await checkpointStore.set(record);
      return record;
    }

    if (decision.action === "escalate_model" && hasNextCandidate) {
      const isProviderCircuitOpen = /circuit breaker/i.test(response.error ?? "");
      const failedProvider = currentModel.includes("/") ? currentModel.split("/")[0] : "";
      let nextIndex = candidateIndex + 1;
      if (isProviderCircuitOpen && failedProvider) {
        const diverseIndex = candidates.findIndex(
          (c, idx) => idx > candidateIndex && !c.startsWith(`${failedProvider}/`)
        );
        if (diverseIndex !== -1) {
          nextIndex = diverseIndex;
        }
      }
      candidateIndex = nextIndex;
      currentModel = candidates[candidateIndex];
    } else if (decision.action === "abort") {
      const record: CheckpointRecord = {
        runId,
        taskId: task.id,
        status: response.error === "watchdog_timeout" ? "timed_out" : "failed",
        attempt,
        modelUsed: currentModel,
        output: response,
        error: decision.reason,
        updatedAt: new Date().toISOString(),
      };
      await checkpointStore.set(record);
      return record;
    }

    attempt += 1;
  }

  const fallbackRecord: CheckpointRecord = {
    runId,
    taskId: task.id,
    status: "failed",
    attempt,
    modelUsed: currentModel,
    ...(lastOutput ? { output: lastOutput } : {}),
    error: lastOutput?.error || "retries_exhausted",
    updatedAt: new Date().toISOString(),
  };
  await checkpointStore.set(fallbackRecord);
  return fallbackRecord;
}
