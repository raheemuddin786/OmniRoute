import { handleChat } from "@/sse/handlers/chat";
import { generateRequestId } from "@/shared/utils/requestId";
import { resolveIncomingCorrelationId } from "@/shared/utils/correlationPreserve.ts";
import { initTranslators } from "@omniroute/open-sse/translator/index.ts";
import { withInjectionGuard } from "@/middleware/promptInjectionGuard";
import { withChatAdmission } from "@/shared/middleware/withChatAdmission";
import { requireJsonContentType } from "@/shared/middleware/requireJsonContentType";
import { enforceClientApiRouteAuth } from "@/shared/utils/clientApiRouteAuth";
import { toAnthropicErrorResponse } from "@/shared/utils/anthropicErrorEnvelope";
import {
  withEarlyStreamKeepalive,
  ANTHROPIC_PING_FRAME,
} from "@omniroute/open-sse/utils/earlyStreamKeepalive";
import {
  withEarlyJsonKeepalive,
  resolveJsonKeepaliveThresholdMs,
} from "@omniroute/open-sse/utils/earlyJsonKeepalive";
import { createStreamDeadlineSignal } from "@omniroute/open-sse/utils/streamDeadlineSignal";
import { resolveMessagesKeepaliveThreshold } from "@omniroute/open-sse/utils/keepaliveThreshold";
import { resolveStreamFlag } from "@omniroute/open-sse/utils/aiSdkCompat";
import {
  getBifrostRoutingConfig,
  resolveRelayRoutingBackend,
  shouldTryBifrostForRequest,
  getActiveBifrostCooldown,
  recordBifrostFailure,
  clearBifrostFailure,
  getRoutingFallbackHeader,
  getRoutingFallbackReasonHeader,
  type BifrostRoutingConfig,
  type RelayRoutingBackend,
} from "@/shared/services/bifrost/bifrostRouting.ts";
import { dispatchToBifrost } from "@/shared/services/bifrost/bifrostClient.ts";
import { gateBifrostFastPath } from "@/shared/services/bifrost/bifrostFastPathGate.ts";
import {
  InMemoryCheckpointStore,
  createChatStepExecutor,
  runTaskDag,
  type TaskNode,
  type ToolSpec,
} from "@/lib/orchestrator/index.ts";

// Bifrost's Anthropic-compatible endpoint (the Anthropic SDK integration, mounted under
// /anthropic). The Anthropic-format body of /v1/messages must go here: posting it to the
// sidecar's OpenAI /v1/chat/completions endpoint would answer Claude clients in OpenAI shape.
const BIFROST_ANTHROPIC_MESSAGES_PATH = "/anthropic/v1/messages";

// A sidecar build without the Anthropic integration answers these for the path above.
// They mean "unsupported here", not "the request is bad": serve it natively instead.
const BIFROST_UNSUPPORTED_STATUSES = new Set([404, 405, 501]);

// Cooldown key for this route: the unsupported-endpoint case must not park the sidecar's
// OpenAI endpoint used by /v1/chat/completions (that cooldown is keyed by the base URL).
function bifrostMessagesCooldownKey(config: BifrostRoutingConfig): string {
  return `${config.baseUrl}${BIFROST_ANTHROPIC_MESSAGES_PATH}`;
}

let initialized = false;

/**
 * Initialize translators once
 */
async function ensureInitialized() {
  if (!initialized) {
    await initTranslators();
    initialized = true;
    console.log("[SSE] Translators initialized for /v1/messages");
  }
}

/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

async function executeBifrostAttempt(
  request: Request,
  body: Record<string, unknown>,
  bifrostConfig: BifrostRoutingConfig
): Promise<{ response?: Response; fallbackHeader?: string }> {
  const cooldownKey = bifrostMessagesCooldownKey(bifrostConfig);
  try {
    const bifrostResult = await dispatchToBifrost({
      request,
      body,
      config: bifrostConfig,
      targetPath: BIFROST_ANTHROPIC_MESSAGES_PATH,
    });

    if (
      bifrostResult.statusCode < 500 &&
      !BIFROST_UNSUPPORTED_STATUSES.has(bifrostResult.statusCode)
    ) {
      clearBifrostFailure(cooldownKey);
      return { response: bifrostResult.response };
    }

    recordBifrostFailure(cooldownKey, `http_${bifrostResult.statusCode}`);
    return { fallbackHeader: "bifrost-error" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordBifrostFailure(cooldownKey, message);
    return { fallbackHeader: "bifrost-error" };
  }
}

async function tryBifrostFastPath(
  request: Request,
  body: Record<string, unknown> | null,
  bifrostConfig: BifrostRoutingConfig | null,
  relayBackend: RelayRoutingBackend
): Promise<{ response?: Response; fallbackHeader?: string }> {
  if (!body || typeof body !== "object" || Array.isArray(body) || !bifrostConfig) return {};
  const bifrostDecision = shouldTryBifrostForRequest(relayBackend, bifrostConfig, body);
  if (!bifrostDecision.tryBifrost) return {};

  const cooldown =
    relayBackend === "auto"
      ? getActiveBifrostCooldown(bifrostMessagesCooldownKey(bifrostConfig))
      : null;
  if (cooldown) {
    return { fallbackHeader: `bifrost-cooldown; remaining=${cooldown.remainingMs}` };
  }

  // The sidecar answers before handleChat(), which owns the API-key policy: gate it
  // first (a rejection is returned as-is), and leave pinned/X-Route-Model requests to
  // the native pipeline.
  const gate = await gateBifrostFastPath(request, body);
  if (gate.rejection) return { response: gate.rejection };
  if (!gate.allow) return { fallbackHeader: "bifrost-ineligible" };

  return executeBifrostAttempt(request, body, bifrostConfig);
}

function applyBifrostHeaders(
  res: Response,
  bifrostConfig: BifrostRoutingConfig | null,
  relayBackend: RelayRoutingBackend,
  fallbackHeaderValue?: string
): Response {
  if (!bifrostConfig) return res;
  const fallbackHeader = getRoutingFallbackHeader(relayBackend, bifrostConfig);
  if (fallbackHeader || fallbackHeaderValue) {
    res.headers.set("X-Routing-Fallback", fallbackHeaderValue || fallbackHeader || "bifrost");
    const reasonCode = getRoutingFallbackReasonHeader(fallbackHeaderValue);
    if (reasonCode) {
      res.headers.set("X-Routing-Fallback-Reason", reasonCode);
    }
  }
  return res;
}

function extractTextFromAnthropicContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (block): block is { type?: string; text?: string } =>
        Boolean(block) && typeof block === "object"
    )
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text!)
    .join("\n");
}

function buildAnthropicMessagesPrompt(body: Record<string, unknown>): string {
  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  const parts: string[] = [];
  for (const msg of rawMessages) {
    if (!msg || typeof msg !== "object") continue;
    const role =
      typeof (msg as { role?: unknown }).role === "string"
        ? (msg as { role: string }).role
        : "user";
    const text = extractTextFromAnthropicContent((msg as { content?: unknown }).content);
    if (text) {
      parts.push(rawMessages.length === 1 && role === "user" ? text : `${role}: ${text}`);
    }
  }
  return parts.join("\n\n") || "Hello";
}

function buildAnthropicResponsePayload(
  correlationId: string,
  content: string,
  toolCalls?: Array<{ name: string; arguments: Record<string, unknown> }>
): Record<string, unknown> {
  const contentBlocks: Array<Record<string, unknown>> = [];
  if (content) {
    contentBlocks.push({ type: "text", text: content });
  }
  if (toolCalls && toolCalls.length > 0) {
    for (let i = 0; i < toolCalls.length; i++) {
      const tc = toolCalls[i];
      contentBlocks.push({
        type: "tool_use",
        id: `toolu_${correlationId}_${i}`,
        name: tc.name,
        input: tc.arguments,
      });
    }
  }
  if (contentBlocks.length === 0) {
    contentBlocks.push({ type: "text", text: "" });
  }
  return {
    id: `msg_${correlationId}`,
    type: "message",
    role: "assistant",
    model: "smart-auto-decision",
    content: contentBlocks,
    stop_reason: toolCalls && toolCalls.length > 0 ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  };
}

function formatAnthropicSseFromPayload(payload: Record<string, unknown>): string {
  const events: string[] = [];
  const pushEvent = (event: string, data: unknown) => {
    events.push(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  pushEvent("message_start", {
    type: "message_start",
    message: { ...payload, content: [], stop_reason: null, stop_sequence: null },
  });

  const blocks = Array.isArray(payload.content) ? payload.content : [];
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i] as Record<string, unknown>;
    if (block.type === "text") {
      pushEvent("content_block_start", {
        type: "content_block_start",
        index: i,
        content_block: { type: "text", text: "" },
      });
      if (typeof block.text === "string" && block.text.length > 0) {
        pushEvent("content_block_delta", {
          type: "content_block_delta",
          index: i,
          delta: { type: "text_delta", text: block.text },
        });
      }
      pushEvent("content_block_stop", { type: "content_block_stop", index: i });
    } else if (block.type === "tool_use") {
      pushEvent("content_block_start", {
        type: "content_block_start",
        index: i,
        content_block: {
          type: "tool_use",
          id: block.id,
          name: block.name,
          input: {},
        },
      });
      pushEvent("content_block_delta", {
        type: "content_block_delta",
        index: i,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input ?? {}) },
      });
      pushEvent("content_block_stop", { type: "content_block_stop", index: i });
    }
  }

  pushEvent("message_delta", {
    type: "message_delta",
    delta: { stop_reason: payload.stop_reason ?? "end_turn", stop_sequence: null },
    usage: { output_tokens: 0 },
  });
  pushEvent("message_stop", { type: "message_stop" });
  return events.join("");
}

async function handleSmartAutoDecision(
  request: Request,
  body: Record<string, unknown>,
  wantsStreaming: boolean
): Promise<Response> {
  const correlationId =
    resolveIncomingCorrelationId(request.headers.get("x-correlation-id")) ?? generateRequestId();

  const prompt = buildAnthropicMessagesPrompt(body);
  const rawTools = Array.isArray(body.tools) ? body.tools : [];
  const availableTools: ToolSpec[] = rawTools
    .filter((t): t is { name: string; description?: string } =>
      Boolean(t && typeof t === "object" && typeof (t as { name?: unknown }).name === "string")
    )
    .map((t) => ({
      name: t.name,
      description: typeof t.description === "string" ? t.description : "",
      tags: [],
      estimatedTokens: 150,
    }));

  const systemText = extractTextFromAnthropicContent(body.system);
  const contextChunks = systemText ? [{ id: "system", text: systemText, tags: [] }] : [];

  const task: TaskNode = {
    id: "step-1",
    title: "Smart Auto Decision",
    intent: "general",
    prompt,
    dependencies: [],
    requiredTools: [],
    timeoutMs: 30_000,
    maxRetries: 2,
    preferredModel: "smart-auto-decision",
  };

  const checkpointStore = new InMemoryCheckpointStore();
  const executor = createChatStepExecutor({ request, requestId: correlationId });

  const result = await runTaskDag({
    runId: correlationId,
    tasks: [task],
    availableTools,
    contextChunks,
    checkpointStore,
    executor,
    signal: request.signal,
  });

  const stepCheckpoint = result.checkpoints[task.id];
  if (result.status !== "completed" || !stepCheckpoint?.output?.ok) {
    return Response.json(
      {
        error: {
          type: "api_error",
          message:
            stepCheckpoint?.error ||
            stepCheckpoint?.output?.error ||
            `Orchestrator finished with status: ${result.status}`,
        },
      },
      {
        status: 502,
        headers: { "X-Correlation-Id": correlationId },
      }
    );
  }

  const payload = buildAnthropicResponsePayload(
    correlationId,
    stepCheckpoint.output.content,
    stepCheckpoint.output.toolCalls
  );

  if (wantsStreaming) {
    return new Response(formatAnthropicSseFromPayload(payload), {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Correlation-Id": correlationId,
      },
    });
  }

  return Response.json(payload, {
    status: 200,
    headers: { "X-Correlation-Id": correlationId },
  });
}

/**
 * POST /v1/messages - Claude format (auto convert via handleChat)
 *
 * `preParsedBody` is threaded from withInjectionGuard (#4041) so the body is
 * parsed at most once per request.
 */
async function postHandler(request: any, context: any, preParsedBody: any = null) {
  // Defense-in-depth: the authz proxy (src/proxy.ts) is the primary gate, but
  // its matcher can miss path variants (e.g. uppercase /V1/ aliases), so the
  // handler enforces authentication independently.
  const authRejection = await enforceClientApiRouteAuth(request);
  if (authRejection) return authRejection;

  // Reject non-JSON Content-Type with 415 before touching the body — mirrors OpenAI's
  // reference API and matches /v1/chat/completions (#6414).
  const ctRejection = requireJsonContentType(request);
  if (ctRejection) return ctRejection;

  await ensureInitialized();
  // Streaming Anthropic clients (Claude Code, the Anthropic SDK) drop the connection
  // when no bytes arrive while a large prompt is processed before the first token — a
  // big context can exceed the client's stream/first-token watchdog. OmniRoute holds
  // the response until the first useful upstream byte (ensureStreamReadiness), so keep
  // the connection warm with early keepalives during that gap — same wrapper used by
  // /v1/responses (#2544). Anthropic clients ignore SSE comments for their watchdog, so
  // emit a real `event: ping` (ANTHROPIC_PING_FRAME). Non-streaming callers get the
  // JSON keepalive below.
  let body = preParsedBody;
  if (body == null) {
    try {
      body = await request
        .clone()
        .json()
        .catch(() => null);
    } catch {
      // body unavailable / non-JSON — handleChat will return its normal validation error
    }
  }
  const accept = String(request.headers?.get?.("accept") || "");
  const wantsStreaming = resolveStreamFlag(body?.stream, accept, "claude");

  if (body?.model === "smart-auto-decision") {
    return handleSmartAutoDecision(request, body, wantsStreaming);
  }

  // Bifrost sidecar fast-path (falls back to the native pipeline below on 5xx / error).
  const relayBackend = resolveRelayRoutingBackend();
  const bifrostConfig = getBifrostRoutingConfig();
  if (wantsStreaming) {
    const fastPathResult = await tryBifrostFastPath(request, body, bifrostConfig, relayBackend);
    if (fastPathResult.response) {
      return fastPathResult.response;
    }
    // Single id for handler + keepalive bytes + deadline warn (matches the
    // chat/completions convention: caller id preserved, generated when absent).
    const correlationId =
      resolveIncomingCorrelationId(request.headers.get("x-correlation-id")) ?? generateRequestId();
    const { signal: streamSignal, deadlineController } = createStreamDeadlineSignal(request.signal);
    return applyBifrostHeaders(
      await withEarlyStreamKeepalive(
        handleChat(request, null, body, correlationId, streamSignal).then(toAnthropicErrorResponse),
        {
          signal: streamSignal,
          thresholdMs: resolveMessagesKeepaliveThreshold(body?.model, request.headers),
          keepaliveFrame: ANTHROPIC_PING_FRAME,
          correlationId,
          extraHeaders: { "X-Correlation-Id": correlationId },
          deadlineController,
        }
      ),
      bifrostConfig,
      relayBackend,
      fastPathResult.fallbackHeader
    );
  }
  return respondNonStreaming(request, body, bifrostConfig, relayBackend);
}

/**
 * Non-streaming: a proxy with an idle-read timeout (Cloudflare 524 at ~100-120 s) cuts a
 * slow answer before its first byte. Claude Code retries a failed stream this way. The
 * keepalive covers the Bifrost attempt and the native fallback together, so a slow
 * sidecar cannot hold back the first byte either.
 */
async function respondNonStreaming(
  request: Request,
  body: Record<string, unknown> | null,
  bifrostConfig: BifrostRoutingConfig | null,
  relayBackend: RelayRoutingBackend
): Promise<Response> {
  const correlationId =
    resolveIncomingCorrelationId(request.headers.get("x-correlation-id")) ?? generateRequestId();
  // nativeFallback is set once the Bifrost attempt hands the request to the native pipeline.
  const state: { nativeFallback?: { header?: string }; dispatched?: Response } = {};
  const dispatch = async (): Promise<Response> => {
    const fastPath = await tryBifrostFastPath(request, body, bifrostConfig, relayBackend);
    // A sidecar success is relayed as it is, unread; only its error statuses get the envelope.
    if (fastPath.response) return toAnthropicErrorResponse(fastPath.response);
    state.nativeFallback = { header: fastPath.fallbackHeader };
    const native = await toAnthropicErrorResponse(
      await handleChat(request, null, body, correlationId)
    );
    return applyBifrostHeaders(native, bifrostConfig, relayBackend, fastPath.fallbackHeader);
  };
  const response = await withEarlyJsonKeepalive(
    dispatch().then((res) => (state.dispatched = res)),
    {
      thresholdMs: resolveJsonKeepaliveThresholdMs(),
      extraHeaders: { "X-Correlation-Id": correlationId },
    }
  );
  // Returned before the threshold: the sidecar or native response, unchanged.
  if (response === state.dispatched) return response;
  // Keepalive committed early. The routing headers are known only when the Bifrost
  // attempt had already handed over; while it is still running, the sidecar may answer.
  const fallback = state.nativeFallback;
  return fallback
    ? applyBifrostHeaders(response, bifrostConfig, relayBackend, fallback.header)
    : response;
}

// `logger: null` — the guardrail registry re-evaluates this request inside
// handleChat with the pino logger (#11936 dedupe).
// The outer admission wrapper still owns the route-level lease. On a stream deadline,
// the synthetic SSE body closes, so its response lifecycle releases that lease while
// handleChat receives the explicit streamSignal and tears provider work down directly.
const guardedPost = withChatAdmission(withInjectionGuard(postHandler, { logger: null }));

// Every error that leaves the route gets the Anthropic envelope here, including the
// rejections made before the handler runs (Content-Type 415, auth, injection guard,
// admission). Only error statuses are read: a 200 committed by the JSON or stream
// keepalive passes through unread and keeps flowing.
export const POST = async (request: Request, context: unknown): Promise<Response> =>
  toAnthropicErrorResponse(await guardedPost(request, context));
