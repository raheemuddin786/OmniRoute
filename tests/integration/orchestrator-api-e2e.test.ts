import test from "node:test";
import assert from "node:assert/strict";
import { createOrchestrateHandler } from "../../src/app/api/v1/orchestrate/handler.ts";
import { OrchestrateResponseSchema } from "../../src/app/api/v1/orchestrate/types.ts";
import { createChatStepExecutor } from "../../src/lib/orchestrator/chatExecutor.ts";
import { InMemoryCheckpointStore } from "../../src/lib/orchestrator/checkpointStore.ts";
import { tryOrchestrateDispatch } from "../../open-sse/services/combo/dispatchPrelude.ts";

test("POST /api/v1/orchestrate executes DAG, propagates prior outputs & tool calls, and returns valid response", async () => {
  const store = new InMemoryCheckpointStore();
  const seenModels: string[] = [];

  const handler = createOrchestrateHandler({
    checkpointStore: store,
    createExecutor: ({ request, requestId }) =>
      createChatStepExecutor({
        request,
        requestId,
        chatFn: async (_req, _raw, body) => {
          const model = String(body.model);
          seenModels.push(model);
          const messages = body.messages as Array<{ role: string; content: string }>;
          const userMsg = messages.find((m) => m.role === "user")?.content ?? "";

          return Response.json({
            id: "chatcmpl-test",
            model,
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: `done:${userMsg}`,
                  tool_calls:
                    Array.isArray(body.tools) && body.tools.length > 0
                      ? [
                          {
                            function: {
                              name: "search_docs",
                              arguments: JSON.stringify({ q: "omniroute" }),
                            },
                          },
                        ]
                      : undefined,
                },
              },
            ],
          });
        },
      }),
  });

  const req = new Request("http://localhost/api/v1/orchestrate", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Correlation-Id": "corr-orch-123",
    },
    body: JSON.stringify({
      runId: "run-e2e-1",
      availableTools: [
        {
          name: "search_docs",
          description: "Search docs",
          tags: ["research"],
          estimatedTokens: 100,
        },
      ],
      contextChunks: [{ id: "ctx-1", text: "OmniRoute docs context", tags: ["research"] }],
      tasks: [
        {
          id: "step-1",
          title: "Research",
          intent: "research",
          prompt: "find info",
          dependencies: [],
          requiredTools: ["search_docs"],
          preferredModel: "fast-model",
        },
        {
          id: "step-2",
          title: "Synthesize",
          intent: "general",
          prompt: "summarize",
          dependencies: ["step-1"],
          preferredModel: "smart-model",
        },
      ],
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("X-Correlation-Id"), "corr-orch-123");

  const json = await res.json();
  const parsed = OrchestrateResponseSchema.parse(json);
  assert.equal(parsed.runId, "run-e2e-1");
  assert.equal(parsed.status, "completed");
  assert.equal(parsed.checkpoints["step-1"].status, "done");
  assert.equal(parsed.checkpoints["step-1"].output?.toolCalls?.[0]?.name, "search_docs");
  assert.equal(parsed.checkpoints["step-2"].status, "done");
  assert.deepEqual(seenModels, ["fast-model", "smart-model"]);
});

test("POST /api/v1/orchestrate escalates to fallbackModel on watchdog timeout", async () => {
  const store = new InMemoryCheckpointStore();

  const handler = createOrchestrateHandler({
    checkpointStore: store,
    createExecutor: ({ request, requestId }) =>
      createChatStepExecutor({
        request,
        requestId,
        chatFn: async (_req, _raw, body, _id, signal) => {
          const model = String(body.model);
          if (model === "slow-model") {
            await new Promise((_resolve, reject) => {
              signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            });
          }
          return Response.json({
            model,
            choices: [
              {
                finish_reason: "stop",
                message: { role: "assistant", content: `recovered:${model}` },
              },
            ],
          });
        },
      }),
  });

  const req = new Request("http://localhost/api/v1/orchestrate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      runId: "run-e2e-timeout",
      tasks: [
        {
          id: "t1",
          title: "Slow task",
          prompt: "hello",
          timeoutMs: 50,
          maxRetries: 2,
          preferredModel: "slow-model",
          fallbackModel: "fast-fallback",
        },
      ],
    }),
  });

  const res = await handler(req);
  assert.equal(res.status, 200);
  const parsed = OrchestrateResponseSchema.parse(await res.json());
  assert.equal(parsed.status, "completed");
  assert.equal(parsed.checkpoints.t1.modelUsed, "fast-fallback");
  assert.equal(parsed.checkpoints.t1.output?.content, "recovered:fast-fallback");
});

test("POST /api/v1/orchestrate resumes from checkpoint with same runId", async () => {
  const store = new InMemoryCheckpointStore();
  let failSecond = true;
  const executed: string[] = [];

  const handler = createOrchestrateHandler({
    checkpointStore: store,
    createExecutor: ({ request, requestId }) =>
      createChatStepExecutor({
        request,
        requestId,
        chatFn: async (_req, _raw, body) => {
          const messages = body.messages as Array<{ role: string; content: string }>;
          const prompt = messages.find((m) => m.role === "user")?.content ?? "";
          executed.push(prompt);
          if (prompt === "step2" && failSecond) {
            return Response.json({ error: { message: "transient failure" } }, { status: 503 });
          }
          return Response.json({
            model: String(body.model),
            choices: [{ finish_reason: "stop", message: { role: "assistant", content: prompt } }],
          });
        },
      }),
  });

  const payload = {
    runId: "run-e2e-resume",
    tasks: [
      { id: "s1", title: "S1", prompt: "step1", maxRetries: 0 },
      { id: "s2", title: "S2", prompt: "step2", dependencies: ["s1"], maxRetries: 0 },
    ],
  };

  const res1 = await handler(
    new Request("http://localhost/api/v1/orchestrate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
  );
  const parsed1 = OrchestrateResponseSchema.parse(await res1.json());
  assert.equal(parsed1.status, "partial");
  assert.equal(parsed1.checkpoints.s1.status, "done");
  assert.equal(parsed1.checkpoints.s2.status, "failed");

  // Resume with same runId
  failSecond = false;
  executed.length = 0;
  const res2 = await handler(
    new Request("http://localhost/api/v1/orchestrate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
  );
  const parsed2 = OrchestrateResponseSchema.parse(await res2.json());
  assert.equal(parsed2.status, "completed");
  assert.deepEqual(executed, ["step2"]);
});

test("POST /api/v1/orchestrate returns 400 on invalid request body", async () => {
  const handler = createOrchestrateHandler({ checkpointStore: new InMemoryCheckpointStore() });
  const res = await handler(
    new Request("http://localhost/api/v1/orchestrate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tasks: [] }),
    })
  );
  assert.equal(res.status, 400);
});

test("tryOrchestrateDispatch maps Claude Code /api/v1/messages requests to Anthropic message and SSE stream", async () => {
  const combo = {
    name: "orch-claude",
    strategy: "orchestrate",
    models: ["claude-sonnet-4-6"],
    config: {
      orchestrator: {
        plannerModel: "claude-sonnet-4-6",
        executorModel: "claude-sonnet-4-6",
      },
    },
  };
  const handleSingleModelWithTimeout = async () =>
    Response.json({
      id: "chatcmpl-mock",
      model: "claude-sonnet-4-6",
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: { role: "assistant", content: "Hello from orchestrator" },
        },
      ],
    });
  const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

  // 1. Non-streaming with sourceFormat: "claude" and /api/v1/messages
  const jsonRes = await tryOrchestrateDispatch({
    sourceFormat: "claude",
    clientRawRequest: { endpoint: "/api/v1/messages" },
    body: {
      model: "orch-claude",
      messages: [{ role: "user", content: "Say hi" }],
      stream: false,
    },
    combo,
    config: {},
    strategy: "orchestrate",
    handleSingleModelWithTimeout,
    log,
  });
  assert.ok(jsonRes, "Expected orchestrate dispatch response");
  assert.equal(jsonRes.status, 200);
  const jsonBody = (await jsonRes.json()) as Record<string, unknown>;
  assert.equal(jsonBody.type, "message");
  assert.equal(jsonBody.role, "assistant");
  assert.ok(typeof jsonBody.id === "string" && jsonBody.id.startsWith("msg_"));
  assert.equal(jsonBody.choices, undefined);
  assert.deepEqual(jsonBody.content, [{ type: "text", text: "Hello from orchestrator" }]);

  // 2. Streaming with /api/v1/messages endpoint suffix (without sourceFormat)
  const sseRes = await tryOrchestrateDispatch({
    clientRawRequest: { endpoint: "/api/v1/messages" },
    body: {
      model: "orch-claude",
      messages: [{ role: "user", content: "Say hi" }],
      stream: true,
    },
    combo,
    config: {},
    strategy: "orchestrate",
    handleSingleModelWithTimeout,
    log,
  });
  assert.ok(sseRes, "Expected orchestrate streaming response");
  assert.equal(sseRes.status, 200);
  assert.equal(sseRes.headers.get("Content-Type"), "text/event-stream");
  const sseText = await sseRes.text();
  const blocks = sseText.trim().split("\n\n");
  assert.ok(blocks.length >= 5, "Expected multiple Anthropic SSE event blocks");
  for (const block of blocks) {
    assert.match(block, /^event: [a-z_]+\ndata: \{/);
  }
  const firstData = JSON.parse(blocks[0].split("\ndata: ")[1]);
  assert.equal(firstData.type, "message_start");
  assert.ok(
    typeof firstData.message?.id === "string" && firstData.message.id.startsWith("msg_"),
    "Expected message_start.message.id to start with msg_"
  );
  assert.match(sseText, /event: message_stop\ndata: \{"type":"message_stop"\}/);
});

test("tryOrchestrateDispatch extracts content from streaming (text/event-stream) upstream response", async () => {
  const combo = {
    name: "orch-sse-upstream",
    strategy: "orchestrate",
    models: ["claude-sonnet-4-6"],
    config: {
      orchestrator: {
        plannerModel: "claude-sonnet-4-6",
        executorModel: "claude-sonnet-4-6",
      },
    },
  };
  const sseChunks = [
    `data: ${JSON.stringify({ id: "chatcmpl-1", model: "claude-sonnet-4-6", choices: [{ index: 0, delta: { role: "assistant", content: "Hello " } }] })}\n\n`,
    `data: ${JSON.stringify({ id: "chatcmpl-1", model: "claude-sonnet-4-6", choices: [{ index: 0, delta: { content: "from SSE!" }, finish_reason: "stop" }] })}\n\n`,
    `data: [DONE]\n\n`,
  ].join("");

  const handleSingleModelWithTimeout = async (stepBody: Record<string, unknown>) => {
    assert.equal(stepBody.stream, false);
    return new Response(sseChunks, {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    });
  };
  const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

  const res = await tryOrchestrateDispatch({
    sourceFormat: "claude",
    clientRawRequest: { endpoint: "/api/v1/messages" },
    body: {
      model: "orch-sse-upstream",
      messages: [{ role: "user", content: "Say hi" }],
      stream: false,
    },
    combo,
    config: {},
    strategy: "orchestrate",
    handleSingleModelWithTimeout,
    log,
  });

  assert.ok(res, "Expected orchestrate dispatch response");
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.type, "message");
  assert.equal(body.role, "assistant");
  assert.deepEqual(body.content, [{ type: "text", text: "Hello from SSE!" }]);
});

test("tryOrchestrateDispatch switches models based on task intent and context", async () => {
  const combo = {
    name: "orch-multi",
    strategy: "orchestrate",
    models: ["gemini-flash", "deepseek-coder", "o3-mini"],
  };
  const selectedModels: string[] = [];
  const handleSingleModelWithTimeout = async (
    _stepBody: Record<string, unknown>,
    model: string
  ) => {
    selectedModels.push(model);
    return Response.json({
      id: "chatcmpl-mock",
      model,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
    });
  };
  const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

  // Coding prompt -> should select deepseek-coder
  await tryOrchestrateDispatch({
    sourceFormat: "claude",
    clientRawRequest: { endpoint: "/api/v1/messages" },
    body: {
      model: "orch-multi",
      messages: [{ role: "user", content: "Write a TypeScript function to sort an array" }],
      stream: false,
    },
    combo,
    config: {},
    strategy: "orchestrate",
    handleSingleModelWithTimeout,
    log,
  });

  // Reasoning prompt -> should select o3-mini
  await tryOrchestrateDispatch({
    sourceFormat: "claude",
    clientRawRequest: { endpoint: "/api/v1/messages" },
    body: {
      model: "orch-multi",
      messages: [{ role: "user", content: "Analyze and explain why the algorithm is O(n)" }],
      stream: false,
    },
    combo,
    config: {},
    strategy: "orchestrate",
    handleSingleModelWithTimeout,
    log,
  });

  // General prompt -> should select gemini-flash (first candidate)
  await tryOrchestrateDispatch({
    sourceFormat: "claude",
    clientRawRequest: { endpoint: "/api/v1/messages" },
    body: {
      model: "orch-multi",
      messages: [{ role: "user", content: "Hello there" }],
      stream: false,
    },
    combo,
    config: {},
    strategy: "orchestrate",
    handleSingleModelWithTimeout,
    log,
  });

  assert.deepEqual(selectedModels, ["deepseek-coder", "o3-mini", "gemini-flash"]);
});

test("POST /api/v1/orchestrate checkpoints completed steps and skips them on resume", async () => {
  const store = new InMemoryCheckpointStore();
  const executedPrompts: string[] = [];
  let failStep2 = true;

  const handler = createOrchestrateHandler({
    checkpointStore: store,
    createExecutor: ({ request, requestId }) =>
      createChatStepExecutor({
        request,
        requestId,
        chatFn: async (_req, _raw, body) => {
          const model = String(body.model);
          const messages = body.messages as Array<{ role: string; content: string }>;
          const userMsg = messages.find((m) => m.role === "user")?.content ?? "";
          executedPrompts.push(userMsg);

          if (userMsg.includes("step-two-prompt") && failStep2) {
            return new Response(JSON.stringify({ error: { message: "transient failure" } }), {
              status: 500,
              headers: { "Content-Type": "application/json" },
            });
          }

          return Response.json({
            id: "chatcmpl-resume",
            model,
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: `ok:${userMsg}`,
                },
              },
            ],
          });
        },
      }),
  });

  const payload = {
    runId: "run-resume-e2e-1",
    tasks: [
      {
        id: "step-1",
        title: "First step",
        intent: "general",
        prompt: "step-one-prompt",
        dependencies: [],
        preferredModel: "fast-model",
      },
      {
        id: "step-2",
        title: "Second step",
        intent: "general",
        prompt: "step-two-prompt",
        dependencies: ["step-1"],
        preferredModel: "fast-model",
      },
    ],
  };

  // First run: step-1 succeeds, step-2 fails
  const res1 = await handler(
    new Request("http://localhost/api/v1/orchestrate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
  );
  assert.equal(res1.status, 200);
  const parsed1 = OrchestrateResponseSchema.parse(await res1.json());
  assert.equal(parsed1.checkpoints["step-1"].status, "done");
  assert.notEqual(parsed1.checkpoints["step-2"].status, "done");
  const callsAfterFirstRun = executedPrompts.length;
  assert.ok(executedPrompts.some((p) => p.includes("step-one-prompt")));

  // Resume run: step-1 must be skipped, step-2 must execute and complete
  failStep2 = false;
  const res2 = await handler(
    new Request("http://localhost/api/v1/orchestrate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
  );
  assert.equal(res2.status, 200);
  const parsed2 = OrchestrateResponseSchema.parse(await res2.json());
  assert.equal(parsed2.status, "completed");
  assert.equal(parsed2.checkpoints["step-1"].status, "done");
  assert.equal(parsed2.checkpoints["step-2"].status, "done");

  const resumedCalls = executedPrompts.slice(callsAfterFirstRun);
  assert.equal(
    resumedCalls.some((p) => p.includes("step-one-prompt")),
    false,
    "step-1 should be skipped on resume"
  );
  assert.equal(
    resumedCalls.some((p) => p.includes("step-two-prompt")),
    true,
    "step-2 should execute on resume"
  );
});
