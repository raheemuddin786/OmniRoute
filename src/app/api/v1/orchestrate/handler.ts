import os from "node:os";
import path from "node:path";
import {
  FileCheckpointStore,
  runTaskDag,
  createChatStepExecutor,
  type CheckpointStore,
  type StepExecutor,
} from "../../../../lib/orchestrator/index.ts";
import { OrchestrateRequestSchema } from "./types.ts";

const DEFAULT_CHECKPOINT_DIR = path.join(
  process.env.DATA_DIR || os.tmpdir(),
  "omniroute-orchestrator-checkpoints"
);

const defaultCheckpointStore = new FileCheckpointStore(DEFAULT_CHECKPOINT_DIR);

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Correlation-Id",
};

function resolveCorrelationId(headerValue: string | null): string {
  const raw = (headerValue ?? "").trim().replace(/[\r\n]/g, "");
  if (raw.length > 0 && raw.length <= 256) return raw;
  return `req_${crypto.randomUUID()}`;
}

export interface OrchestrateHandlerDeps {
  checkpointStore?: CheckpointStore;
  createExecutor?: (params: { request: Request; requestId: string }) => StepExecutor;
}

export function createOrchestrateHandler(deps: OrchestrateHandlerDeps = {}) {
  const checkpointStore = deps.checkpointStore ?? defaultCheckpointStore;
  const createExecutor =
    deps.createExecutor ??
    (({ request, requestId }) => createChatStepExecutor({ request, requestId }));

  return async function postHandler(request: Request, preParsedBody?: unknown): Promise<Response> {
    const reqId = resolveCorrelationId(request.headers.get("x-correlation-id"));

    let rawBody: unknown = preParsedBody;
    if (rawBody === undefined) {
      try {
        rawBody = await request.json();
      } catch {
        return Response.json(
          { error: { message: "Invalid JSON request body", type: "invalid_request_error" } },
          { status: 400, headers: CORS_HEADERS }
        );
      }
    }

    const parsed = OrchestrateRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const msg = issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid request";
      return Response.json(
        { error: { message: msg, type: "invalid_request_error" } },
        { status: 400, headers: CORS_HEADERS }
      );
    }

    const { runId: requestedRunId, tasks, availableTools, contextChunks, options } = parsed.data;
    const runId = requestedRunId ?? `run_${reqId}`;

    try {
      const executor = createExecutor({ request, requestId: reqId });
      const result = await runTaskDag({
        runId,
        tasks,
        availableTools,
        contextChunks,
        checkpointStore,
        executor,
        maxConcurrency: options?.maxConcurrency ?? 4,
        signal: request.signal,
      });

      return Response.json(result, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "X-Correlation-Id": reqId,
        },
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return Response.json(
        { error: { message: msg.slice(0, 500), type: "server_error" } },
        { status: 500, headers: CORS_HEADERS }
      );
    }
  };
}
