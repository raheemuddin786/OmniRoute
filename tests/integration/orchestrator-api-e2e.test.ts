import test from "node:test";
import assert from "node:assert/strict";
import { createOrchestrateHandler } from "../../src/app/api/v1/orchestrate/handler.ts";
import { OrchestrateResponseSchema } from "../../src/app/api/v1/orchestrate/types.ts";
import { createChatStepExecutor } from "../../src/lib/orchestrator/chatExecutor.ts";
import { InMemoryCheckpointStore } from "../../src/lib/orchestrator/checkpointStore.ts";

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
