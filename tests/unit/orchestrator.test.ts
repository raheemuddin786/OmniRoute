import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_ORCHESTRATOR_STRATEGY } from "../../open-sse/config/constants.ts";
import {
  FileCheckpointStore,
  InMemoryCheckpointStore,
  inspectAndAdapt,
  runTaskDag,
  selectToolsAndContext,
  type TaskNode,
  type ToolSpec,
} from "../../src/lib/orchestrator/index.ts";

const TOOLS: ToolSpec[] = [
  { name: "read_file", description: "Read file", tags: ["code", "research"], estimatedTokens: 100 },
  { name: "run_test", description: "Run tests", tags: ["code"], estimatedTokens: 100 },
  { name: "web_search", description: "Search web", tags: ["research"], estimatedTokens: 100 },
];

test("selectToolsAndContext filters by intent, requiredTools, and token budget", () => {
  const task: TaskNode = {
    id: "t1",
    title: "Edit code",
    intent: "code",
    prompt: "Fix bug",
    dependencies: [],
    requiredTools: ["web_search"],
    timeoutMs: 5000,
    maxRetries: 1,
    preferredModel: DEFAULT_ORCHESTRATOR_STRATEGY,
  };

  const payload = selectToolsAndContext(
    task,
    TOOLS,
    [
      { id: "c1", text: "a".repeat(400), tags: ["code"] },
      { id: "c2", text: "b".repeat(4000), tags: ["code"] },
      { id: "c3", text: "c".repeat(200), tags: ["vision"] },
    ],
    500
  );

  assert.deepEqual(payload.tools.map((t) => t.name).sort(), [
    "read_file",
    "run_test",
    "web_search",
  ]);
  assert.equal(payload.contextSlices.length, 1);
});

test("inspectAndAdapt escalates on truncated or failing responses", () => {
  const d1 = inspectAndAdapt({ ok: true, content: "ok", modelUsed: "m1" }, 0, 2, true);
  assert.equal(d1.action, "advance");

  const d2 = inspectAndAdapt(
    { ok: true, content: "partial", truncated: true, modelUsed: "m1" },
    1,
    2,
    true
  );
  assert.equal(d2.action, "escalate_model");

  const d3 = inspectAndAdapt(
    { ok: false, content: "", error: "boom", modelUsed: "m1" },
    2,
    2,
    false
  );
  assert.equal(d3.action, "abort");
});

test("runTaskDag executes parallel tasks, handles watchdog timeout + model escalation, and resumes from checkpoint", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omni-orch-"));
  try {
    const store = new FileCheckpointStore(tmpDir);
    const executed: string[] = [];

    const tasks: TaskNode[] = [
      {
        id: "plan",
        title: "Plan",
        intent: "reasoning",
        prompt: "Plan work",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 200,
        maxRetries: 1,
        preferredModel: "fast-model",
        fallbackModel: "strong-model",
      },
      {
        id: "impl",
        title: "Implement",
        intent: "code",
        prompt: "Write code",
        dependencies: ["plan"],
        requiredTools: ["read_file"],
        timeoutMs: 200,
        maxRetries: 1,
        preferredModel: DEFAULT_ORCHESTRATOR_STRATEGY,
      },
    ];

    const res1 = await runTaskDag({
      runId: "run-1",
      tasks,
      availableTools: TOOLS,
      contextChunks: [],
      checkpointStore: store,
      executor: async ({ task, model, signal }) => {
        executed.push(`${task.id}:${model}`);
        if (task.id === "plan" && model === "fast-model") {
          // Simulate hang until watchdog aborts
          await new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        }
        if (task.id === "impl") {
          return { ok: false, content: "", error: "transient", modelUsed: model };
        }
        return { ok: true, content: `done:${task.id}`, modelUsed: model };
      },
    });

    assert.equal(res1.status, "partial");
    assert.equal(res1.checkpoints["plan"]?.status, "done");
    assert.equal(res1.checkpoints["plan"]?.modelUsed, "strong-model");
    assert.equal(res1.checkpoints["impl"]?.status, "failed");

    // Resume: "plan" must NOT re-run; only "impl" runs
    executed.length = 0;
    const res2 = await runTaskDag({
      runId: "run-1",
      tasks,
      availableTools: TOOLS,
      contextChunks: [],
      checkpointStore: store,
      executor: async ({ task, model }) => {
        executed.push(`${task.id}:${model}`);
        return {
          ok: true,
          content: `done:${task.id}`,
          toolCalls:
            task.requiredTools.length > 0
              ? [{ name: task.requiredTools[0], arguments: {} }]
              : undefined,
          modelUsed: model,
        };
      },
    });

    assert.equal(res2.status, "completed");
    assert.deepEqual(executed, [`impl:${DEFAULT_ORCHESTRATOR_STRATEGY}`]);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("runTaskDag respects parent cancellation signal", async () => {
  const controller = new AbortController();
  controller.abort();
  const res = await runTaskDag({
    runId: "run-cancel",
    tasks: [
      {
        id: "t1",
        title: "T1",
        intent: "general",
        prompt: "hi",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 1000,
        maxRetries: 0,
        preferredModel: DEFAULT_ORCHESTRATOR_STRATEGY,
      },
    ],
    availableTools: [],
    contextChunks: [],
    checkpointStore: new InMemoryCheckpointStore(),
    executor: async ({ model }) => ({ ok: true, content: "ok", modelUsed: model }),
    signal: controller.signal,
  });

  assert.equal(res.status, "cancelled");
});

test("selectToolsAndContext enforces strict token budget boundaries and tag matching", () => {
  const task: TaskNode = {
    id: "t-budget",
    title: "Budget check",
    intent: "code",
    prompt: "Check budget",
    dependencies: [],
    requiredTools: [],
    timeoutMs: 1000,
    maxRetries: 0,
    preferredModel: DEFAULT_ORCHESTRATOR_STRATEGY,
  };

  // read_file (100) + run_test (100) = 200 tokens
  // Exact boundary: 200 + 100 = 300 (fits), 300 + 1 = 301 (exceeds 300)
  const exactFit = selectToolsAndContext(
    task,
    TOOLS,
    [
      { id: "fit", text: "a".repeat(400), tags: ["code"] }, // 100 tokens
      { id: "over", text: "b".repeat(4), tags: ["code"] }, // 1 token -> 301 > 300
      { id: "untagged", text: "c".repeat(40) }, // 10 tokens -> would fit if over hadn't, wait: 200+100+10=310 > 300
    ],
    300
  );
  assert.equal(exactFit.contextSlices.length, 1);
  assert.equal(exactFit.estimatedTokens, 300);

  // When tools alone exhaust the budget, zero context slices are selected
  const exhausted = selectToolsAndContext(task, TOOLS, [{ id: "any", text: "x" }], 150);
  assert.equal(exhausted.contextSlices.length, 0);
  assert.equal(exhausted.estimatedTokens, 200);

  // Zero budget with no matching tools
  const zeroBudget = selectToolsAndContext(
    { ...task, intent: "unknown" },
    TOOLS,
    [{ id: "any", text: "x" }],
    0
  );
  assert.equal(zeroBudget.tools.length, 0);
  assert.equal(zeroBudget.contextSlices.length, 0);
  assert.equal(zeroBudget.estimatedTokens, 0);
});

test("runTaskDag records timed_out when slow tool exhausts watchdog without recovery", async () => {
  const store = new InMemoryCheckpointStore();
  const res = await runTaskDag({
    runId: "run-timeout-exhaust",
    tasks: [
      {
        id: "slow-task",
        title: "Slow Task",
        intent: "code",
        prompt: "Hang",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 30,
        maxRetries: 0,
        preferredModel: "tier-1",
      },
    ],
    availableTools: [],
    contextChunks: [],
    checkpointStore: store,
    executor: async ({ signal }) => {
      await new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
      return { ok: true, content: "unreachable", modelUsed: "tier-1" };
    },
  });

  assert.equal(res.status, "partial");
  assert.equal(res.checkpoints["slow-task"]?.status, "timed_out");
  assert.equal(res.checkpoints["slow-task"]?.modelUsed, "tier-1");
});

test("runTaskDag propagates mid-flight parent cancellation to slow tool and halts dependent tasks", async () => {
  const controller = new AbortController();
  const store = new InMemoryCheckpointStore();
  const executed: string[] = [];
  let childSignalAborted = false;

  const res = await runTaskDag({
    runId: "run-midflight-cancel",
    tasks: [
      {
        id: "t1",
        title: "Slow Root",
        intent: "code",
        prompt: "Work",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 5000,
        maxRetries: 1,
        preferredModel: "tier-1",
        fallbackModel: "tier-3",
      },
      {
        id: "t2",
        title: "Dependent",
        intent: "code",
        prompt: "After t1",
        dependencies: ["t1"],
        requiredTools: [],
        timeoutMs: 5000,
        maxRetries: 0,
        preferredModel: "tier-1",
      },
    ],
    availableTools: [],
    contextChunks: [],
    checkpointStore: store,
    signal: controller.signal,
    executor: async ({ task, signal }) => {
      executed.push(task.id);
      setTimeout(() => controller.abort(), 20);
      await new Promise((_, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            childSignalAborted = true;
            reject(new Error("parent_cancelled"));
          },
          { once: true }
        );
      });
      return { ok: true, content: "unreachable", modelUsed: "tier-1" };
    },
  });

  assert.equal(childSignalAborted, true);
  assert.equal(res.status, "cancelled");
  assert.deepEqual(executed, ["t1"]);
  assert.equal(res.checkpoints["t2"], undefined);
});

test("runTaskDag iterates through all modelCandidates beyond default maxRetries", async () => {
  const { planDag } = await import("../../src/lib/orchestrator/dagPlanner.ts");
  const tasks = planDag({
    messages: [{ role: "user", content: "Solve this problem" }],
    preferredModel: "model-1",
    fallbackModel: "model-2",
    modelCandidates: ["model-1", "model-2", "model-3", "model-4"],
  });

  assert.deepEqual(tasks[0]?.modelCandidates, ["model-1", "model-2", "model-3", "model-4"]);

  const store = new InMemoryCheckpointStore();
  const attemptedModels: string[] = [];

  const res = await runTaskDag({
    runId: "run-multi-candidate",
    tasks,
    availableTools: [],
    contextChunks: [],
    checkpointStore: store,
    executor: async ({ model }) => {
      attemptedModels.push(model);
      if (model !== "model-4") {
        return {
          ok: false,
          content: "",
          error: `${model} failed`,
          modelUsed: model,
        };
      }
      return {
        ok: true,
        content: "Success on fourth model",
        modelUsed: model,
      };
    },
  });

  assert.equal(res.status, "completed");
  assert.deepEqual(attemptedModels, ["model-1", "model-1", "model-2", "model-3", "model-4"]);
  assert.equal(res.checkpoints[tasks[0].id]?.status, "done");
  assert.equal(res.checkpoints[tasks[0].id]?.modelUsed, "model-4");
  assert.equal(res.checkpoints[tasks[0].id]?.output?.content, "Success on fourth model");
});

test("runTaskDag skips strategy names in modelCandidates and falls back to preferredModel when needed", async () => {
  const store = new InMemoryCheckpointStore();
  const attemptedModels: string[] = [];

  const res = await runTaskDag({
    runId: "run-strategy-candidate",
    tasks: [
      {
        id: "t1",
        title: "Strategy candidate",
        intent: "code",
        prompt: "Do something",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 5000,
        maxRetries: 0,
        preferredModel: "orchestrate",
        modelCandidates: ["orchestrate", "concrete-candidate"],
      },
      {
        id: "t2",
        title: "Only strategy candidate",
        intent: "code",
        prompt: "Do something else",
        dependencies: ["t1"],
        requiredTools: [],
        timeoutMs: 5000,
        maxRetries: 0,
        preferredModel: "concrete-fallback",
        modelCandidates: ["orchestrate"],
      },
    ],
    availableTools: [],
    contextChunks: [],
    checkpointStore: store,
    executor: async ({ model }) => {
      attemptedModels.push(model);
      return {
        ok: true,
        content: `ok:${model}`,
        modelUsed: model,
      };
    },
  });

  assert.equal(res.status, "completed");
  assert.deepEqual(attemptedModels, ["concrete-candidate", "concrete-fallback"]);
  assert.equal(res.checkpoints["t1"]?.modelUsed, "concrete-candidate");
  assert.equal(res.checkpoints["t2"]?.modelUsed, "concrete-fallback");
});

test("planDag prioritizes vision over reasoning/code and detects image_url/image parts", async () => {
  const { planDag } = await import("../../src/lib/orchestrator/dagPlanner.ts");

  const diagramTasks = planDag({
    messages: [{ role: "user", content: "analyze this diagram" }],
  });
  assert.equal(diagramTasks[0].intent, "vision");

  const screenshotTasks = planDag({
    messages: [{ role: "user", content: "fix this screenshot" }],
  });
  assert.equal(screenshotTasks[0].intent, "vision");

  const imagePartTasks = planDag({
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "what is this?" },
          { type: "image_url", image_url: { url: "https://example.com/a.png" } },
        ],
      },
    ],
  });
  assert.equal(imagePartTasks[0].intent, "vision");
});

test("planDag uses tightened intent regexes without false-positive code/research matches", async () => {
  const { planDag } = await import("../../src/lib/orchestrator/dagPlanner.ts");

  const explainTasks = planDag({
    messages: [{ role: "user", content: "explain this function" }],
  });
  assert.equal(explainTasks[0].intent, "reasoning");

  const generalTasks = planDag({
    messages: [{ role: "user", content: "why is the sky blue?" }],
  });
  assert.equal(generalTasks[0].intent, "general");

  const codeFenceTasks = planDag({
    messages: [{ role: "user", content: "```ts\nconst x = 1;\n```" }],
  });
  assert.equal(codeFenceTasks[0].intent, "code");
});

test("planDag matches tools by description and tags as well as name", async () => {
  const { planDag } = await import("../../src/lib/orchestrator/dagPlanner.ts");

  const tasks = planDag({
    messages: [{ role: "user", content: "Check the weather forecast in Tokyo" }],
    tools: [
      {
        name: "get_forecast",
        description: "Fetches current weather forecast for a city",
        tags: ["weather"],
      },
      {
        name: "query_db",
        description: "Runs a SQL query",
        tags: ["database"],
      },
    ],
  });

  assert.deepEqual(tasks[0].requiredTools, ["get_forecast"]);
});

test("planDag detects stack traces as code intent", async () => {
  const { planDag } = await import("../../src/lib/orchestrator/dagPlanner.ts");

  const tasks = planDag({
    messages: [
      {
        role: "user",
        content: "TypeError: x is not a function\n    at Object.<anonymous> (app.ts:12:5)",
      },
    ],
  });

  assert.equal(tasks[0].intent, "code");
});

test("inspectAndAdapt escalates when requiresToolCall is true and model returns a short text stub without tool calls", async () => {
  const { inspectAndAdapt } = await import("../../src/lib/orchestrator/responseAdapter.ts");

  const decision = inspectAndAdapt(
    {
      ok: true,
      content: "Checking staged git changes.",
      finish_reason: "stop",
      modelUsed: "gemini-3.6-flash",
    },
    0,
    2,
    true,
    { requiresToolCall: true }
  );

  assert.equal(decision.action, "escalate_model");
  assert.equal(decision.reason, "missing_tool_call");

  const abortDecision = inspectAndAdapt(
    {
      ok: true,
      content: "Checking staged git changes.",
      finish_reason: "stop",
      modelUsed: "gemini-3.6-flash",
    },
    2,
    2,
    false,
    { requiresToolCall: true }
  );

  assert.equal(abortDecision.action, "abort");
  assert.equal(abortDecision.reason, "missing_tool_call");
});

test("runTaskDag skips same-provider candidates on 503 circuit breaker and switches provider", async () => {
  const { runTaskDag } = await import("../../src/lib/orchestrator/orchestratorRunner.ts");
  const { InMemoryCheckpointStore } = await import("../../src/lib/orchestrator/checkpointStore.ts");

  const tried: string[] = [];
  const res = await runTaskDag({
    runId: "run-cb-diverse",
    tasks: [
      {
        id: "t1",
        title: "Tool task",
        intent: "code",
        prompt: "Check weather",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 5000,
        maxRetries: 0,
        preferredModel: "gemini/gemini-3.8-flash",
        fallbackModel: "gemini/gemini-3.6-flash",
        modelCandidates: [
          "gemini/gemini-3.8-flash",
          "gemini/gemini-3.6-flash",
          "cohere/command-a-reasoning-08-2025",
        ],
      },
    ],
    availableTools: [],
    contextChunks: [],
    checkpointStore: new InMemoryCheckpointStore(),
    executor: async ({ model }) => {
      tried.push(model);
      if (model.startsWith("gemini/")) {
        return {
          ok: false,
          content: "",
          error: "Provider gemini circuit breaker is open",
          errorStatus: 503,
          modelUsed: model,
        };
      }
      return { ok: true, content: "recovered", modelUsed: model };
    },
  });

  assert.equal(res.status, "completed");
  assert.equal(tried.includes("gemini/gemini-3.6-flash"), false);
  assert.equal(tried[tried.length - 1], "cohere/command-a-reasoning-08-2025");
});

test("runTaskDag tries next same-provider model on 429 rate limit", async () => {
  const { runTaskDag } = await import("../../src/lib/orchestrator/orchestratorRunner.ts");
  const { InMemoryCheckpointStore } = await import("../../src/lib/orchestrator/checkpointStore.ts");

  const tried: string[] = [];
  const res = await runTaskDag({
    runId: "run-429-same-provider",
    tasks: [
      {
        id: "t1",
        title: "Basic task",
        intent: "general",
        prompt: "Hello",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 5000,
        maxRetries: 2,
        preferredModel: "gemini/gemini-3.8-flash",
        fallbackModel: "gemini/gemini-3.6-flash",
        modelCandidates: [
          "gemini/gemini-3.8-flash",
          "gemini/gemini-3.6-flash",
          "cohere/command-a-reasoning-08-2025",
        ],
      },
    ],
    availableTools: [],
    contextChunks: [],
    checkpointStore: new InMemoryCheckpointStore(),
    executor: async ({ model }) => {
      tried.push(model);
      if (model === "gemini/gemini-3.8-flash") {
        return {
          ok: false,
          content: "",
          error: "Rate limit exceeded",
          errorStatus: 429,
          modelUsed: model,
        };
      }
      return { ok: true, content: "ok", modelUsed: model };
    },
  });

  assert.equal(res.status, "completed");
  assert.deepEqual(tried, ["gemini/gemini-3.8-flash", "gemini/gemini-3.6-flash"]);
});

test("shouldSkipIntraRetryFor429 skips daily quota and no-hint 429s, allows short Retry-After", async () => {
  const { shouldSkipIntraRetryFor429 } =
    await import("../../open-sse/executors/rateLimitIntraRetry.ts");

  const dailyQuotaRes = new Response(
    JSON.stringify({ error: { message: "Rate limit exceeded: free-models-per-day" } }),
    { status: 429 }
  );
  assert.equal(await shouldSkipIntraRetryFor429(dailyQuotaRes), true);

  const noHintRes = new Response(JSON.stringify({ error: { message: "Too Many Requests" } }), {
    status: 429,
  });
  assert.equal(await shouldSkipIntraRetryFor429(noHintRes), true);

  const shortHintRes = new Response(JSON.stringify({ error: { message: "Slow down" } }), {
    status: 429,
    headers: { "Retry-After": "1" },
  });
  assert.equal(await shouldSkipIntraRetryFor429(shortHintRes), false);
});

test("model-level circuit breaker trips after threshold distinct accounts fail, ignores quota 429s, and resets on success", async () => {
  const { recordModelCircuitFailure, isModelCircuitOpen, recordModelCircuitSuccess } =
    await import("../../open-sse/services/modelCircuitBreaker.ts");

  const provider = "openrouter";
  const model = "prime-intellect/intellect-4:free";
  recordModelCircuitSuccess(provider, model);

  // Quota 429s must not trip the model breaker
  assert.equal(recordModelCircuitFailure(provider, model, "acct-1", true), false);
  assert.equal(recordModelCircuitFailure(provider, model, "acct-2", true), false);
  assert.equal(isModelCircuitOpen(provider, model), false);

  // Default threshold is 3 distinct accounts
  assert.equal(recordModelCircuitFailure(provider, model, "acct-1", false), false);
  assert.equal(recordModelCircuitFailure(provider, model, "acct-2", false), false);
  assert.equal(isModelCircuitOpen(provider, model), false);
  assert.equal(recordModelCircuitFailure(provider, model, "acct-3", false), true);
  assert.equal(isModelCircuitOpen(provider, model), true);

  // Success resets the breaker
  recordModelCircuitSuccess(provider, model);
  assert.equal(isModelCircuitOpen(provider, model), false);
});

test("FileCheckpointStore handles concurrent writes atomically without lost updates or leftover temp files", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { FileCheckpointStore } = await import("../../src/lib/orchestrator/checkpointStore.ts");

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "orch-ckpt-"));
  try {
    const store = new FileCheckpointStore(tmpDir);
    const runId = "run-concurrent-1";

    // Fire 12 concurrent set() calls for the same runId
    await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        store.set({
          runId,
          taskId: `task-${idx}`,
          status: "done",
          attempts: 1,
          updatedAt: Date.now(),
          output: { text: `ok-${idx}` },
        })
      )
    );

    const all = await store.getAll(runId);
    assert.equal(Object.keys(all).length, 12);
    for (let idx = 0; idx < 12; idx++) {
      assert.equal(all[`task-${idx}`]?.status, "done");
      assert.equal(all[`task-${idx}`]?.output?.text, `ok-${idx}`);
    }

    const files = await fs.readdir(tmpDir);
    assert.deepEqual(files, [`${runId}.json`]);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("orchestrator fails over on 503 then succeeds on next model", async () => {
  const { runTaskDag } = await import("../../src/lib/orchestrator/orchestratorRunner.ts");
  const { InMemoryCheckpointStore } = await import("../../src/lib/orchestrator/checkpointStore.ts");

  const tried: string[] = [];
  const res = await runTaskDag({
    runId: "run-503-failover",
    tasks: [
      {
        id: "t1",
        title: "Basic task",
        intent: "general",
        prompt: "Hello",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 5000,
        maxRetries: 2,
        preferredModel: "model-a",
        fallbackModel: "model-b",
        modelCandidates: ["model-a", "model-b", "model-c"],
      },
    ],
    availableTools: [],
    contextChunks: [],
    checkpointStore: new InMemoryCheckpointStore(),
    executor: async ({ model }) => {
      tried.push(model);
      if (model === "model-a") {
        return {
          ok: false,
          content: "",
          error: "Service unavailable",
          errorStatus: 503,
          modelUsed: model,
        };
      }
      return { ok: true, content: "ok", modelUsed: model };
    },
  });

  assert.equal(res.status, "completed");
  assert.deepEqual(tried, ["model-a", "model-b"]);
  assert.equal(res.checkpoints["t1"]?.status, "done");
  assert.equal(res.checkpoints["t1"]?.modelUsed, "model-b");
});

test("orchestrator fails over on hung call then succeeds on next model", async () => {
  const { runTaskDag } = await import("../../src/lib/orchestrator/orchestratorRunner.ts");
  const { InMemoryCheckpointStore } = await import("../../src/lib/orchestrator/checkpointStore.ts");

  const tried: string[] = [];
  let firstCall = true;
  const res = await runTaskDag({
    runId: "run-hung-failover",
    tasks: [
      {
        id: "t1",
        title: "Basic task",
        intent: "general",
        prompt: "Hello",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 5000,
        maxRetries: 2,
        preferredModel: "model-a",
        fallbackModel: "model-b",
        modelCandidates: ["model-a", "model-b", "model-c"],
      },
    ],
    availableTools: [],
    contextChunks: [],
    checkpointStore: new InMemoryCheckpointStore(),
    executor: async ({ model, signal }) => {
      tried.push(model);
      if (model === "model-a" && firstCall) {
        firstCall = false;
        // Simulate hang until watchdog aborts
        await new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
        return { ok: true, content: "unreachable", modelUsed: model };
      }
      return { ok: true, content: "ok", modelUsed: model };
    },
  });

  assert.equal(res.status, "completed");
  assert.deepEqual(tried, ["model-a", "model-b"]);
  assert.equal(res.checkpoints["t1"]?.status, "done");
  assert.equal(res.checkpoints["t1"]?.modelUsed, "model-b");
});

test("orchestrator does not fan out on 400 request error", async () => {
  const { runTaskDag } = await import("../../src/lib/orchestrator/orchestratorRunner.ts");
  const { InMemoryCheckpointStore } = await import("../../src/lib/orchestrator/checkpointStore.ts");

  const tried: string[] = [];
  const res = await runTaskDag({
    runId: "run-400-no-fanout",
    tasks: [
      {
        id: "t1",
        title: "Basic task",
        intent: "general",
        prompt: "Hello",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 5000,
        maxRetries: 2,
        preferredModel: "model-a",
        fallbackModel: "model-b",
        modelCandidates: ["model-a", "model-b", "model-c"],
      },
    ],
    availableTools: [],
    contextChunks: [],
    checkpointStore: new InMemoryCheckpointStore(),
    executor: async ({ model }) => {
      tried.push(model);
      if (model === "model-a") {
        return {
          ok: false,
          content: "",
          error: "Bad request",
          errorStatus: 400,
          modelUsed: model,
        };
      }
      return { ok: true, content: "ok", modelUsed: model };
    },
  });

  assert.equal(res.status, "partial");
  assert.deepEqual(tried, ["model-a"]);
  assert.equal(res.checkpoints["t1"]?.status, "failed");
  assert.equal(res.checkpoints["t1"]?.modelUsed, "model-a");
});

test("orchestrator does not fan out on 401 auth error", async () => {
  const { runTaskDag } = await import("../../src/lib/orchestrator/orchestratorRunner.ts");
  const { InMemoryCheckpointStore } = await import("../../src/lib/orchestrator/checkpointStore.ts");

  const tried: string[] = [];
  const res = await runTaskDag({
    runId: "run-401-no-fanout",
    tasks: [
      {
        id: "t1",
        title: "Basic task",
        intent: "general",
        prompt: "Hello",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 5000,
        maxRetries: 2,
        preferredModel: "model-a",
        fallbackModel: "model-b",
        modelCandidates: ["model-a", "model-b", "model-c"],
      },
    ],
    availableTools: [],
    contextChunks: [],
    checkpointStore: new InMemoryCheckpointStore(),
    executor: async ({ model }) => {
      tried.push(model);
      if (model === "model-a") {
        return {
          ok: false,
          content: "",
          error: "Invalid request payload",
          errorStatus: 401,
          modelUsed: model,
        };
      }
      return { ok: true, content: "ok", modelUsed: model };
    },
  });

  assert.equal(res.status, "partial");
  assert.deepEqual(tried, ["model-a"]);
  assert.equal(res.checkpoints["t1"]?.status, "failed");
  assert.equal(res.checkpoints["t1"]?.modelUsed, "model-a");
});

test("orchestrator returns real upstream status when all candidates fail", async () => {
  const { runTaskDag } = await import("../../src/lib/orchestrator/orchestratorRunner.ts");
  const { InMemoryCheckpointStore } = await import("../../src/lib/orchestrator/checkpointStore.ts");

  const tried: string[] = [];
  const res = await runTaskDag({
    runId: "run-all-fail",
    tasks: [
      {
        id: "t1",
        title: "Basic task",
        intent: "general",
        prompt: "Hello",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 5000,
        maxRetries: 2,
        preferredModel: "model-a",
        fallbackModel: "model-b",
        modelCandidates: ["model-a", "model-b", "model-c"],
      },
    ],
    availableTools: [],
    contextChunks: [],
    checkpointStore: new InMemoryCheckpointStore(),
    executor: async ({ model }) => {
      tried.push(model);
      return {
        ok: false,
        content: "",
        error: `${model} failed`,
        errorStatus: 503,
        modelUsed: model,
      };
    },
  });

  assert.equal(res.status, "partial");
  assert.deepEqual(tried, ["model-a", "model-b", "model-c"]);
  assert.equal(res.checkpoints["t1"]?.status, "failed");
  assert.equal(res.checkpoints["t1"]?.output?.errorStatus, 503);
  assert.equal(res.checkpoints["t1"]?.output?.error?.includes("model-c failed"), true);
});

test("tier mode tries only the selected model (no fallback)", async () => {
  const { planDag } = await import("../../src/lib/orchestrator/dagPlanner.ts");
  const { runTaskDag } = await import("../../src/lib/orchestrator/orchestratorRunner.ts");
  const { InMemoryCheckpointStore } = await import("../../src/lib/orchestrator/checkpointStore.ts");

  const tiers = { basic: "tier-model-a", coding: "tier-model-b", reasoning: "tier-model-c" };
  const tasks = planDag({
    messages: [{ role: "user", content: "short plain request" }],
    tiers,
    modelCandidates: ["tier-model-a", "tier-model-b", "tier-model-c"],
    knownModels: ["tier-model-a", "tier-model-b", "tier-model-c"],
  });

  // Tier mode should only have the selected model in modelCandidates
  assert.deepEqual(tasks[0].modelCandidates, ["tier-model-a"]);
  const taskId = tasks[0].id; // "task-1"

  const tried: string[] = [];
  const res = await runTaskDag({
    runId: "run-tier-mode",
    tasks,
    availableTools: [],
    contextChunks: [],
    checkpointStore: new InMemoryCheckpointStore(),
    executor: async ({ model }) => {
      tried.push(model);
      if (model === "tier-model-a") {
        return {
          ok: false,
          content: "",
          error: "Service unavailable",
          errorStatus: 503,
          modelUsed: model,
        };
      }
      return { ok: true, content: "ok", modelUsed: model };
    },
  });

  // Should only try the tier model once (abort on 503 with no fallback)
  assert.deepEqual(tried, ["tier-model-a"]);
  assert.equal(res.status, "partial");
  assert.equal(res.checkpoints[taskId]?.status, "failed");
  assert.equal(res.checkpoints[taskId]?.modelUsed, "tier-model-a");
});

test("500 error fails over to next model immediately (no same-model retry)", async () => {
  const tried: string[] = [];
  const res = await runTaskDag({
    runId: "run-500-failover",
    tasks: [
      {
        id: "t1",
        title: "Basic task",
        intent: "general",
        prompt: "Hello",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 5000,
        maxRetries: 2,
        preferredModel: "model-a",
        fallbackModel: "model-b",
        modelCandidates: ["model-a", "model-b"],
      },
    ],
    availableTools: [],
    contextChunks: [],
    checkpointStore: new InMemoryCheckpointStore(),
    executor: async ({ model }) => {
      tried.push(model);
      if (model === "model-a") {
        return {
          ok: false,
          content: "",
          error: "Internal server error",
          errorStatus: 500,
          modelUsed: model,
        };
      }
      return { ok: true, content: "recovered", modelUsed: model };
    },
  });

  assert.equal(res.status, "completed");
  assert.deepEqual(tried, ["model-a", "model-b"]);
  assert.equal(res.checkpoints["t1"]?.modelUsed, "model-b");
});

test("502 error fails over to next model immediately", async () => {
  const tried: string[] = [];
  const res = await runTaskDag({
    runId: "run-502-failover",
    tasks: [
      {
        id: "t1",
        title: "Basic task",
        intent: "general",
        prompt: "Hello",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 5000,
        maxRetries: 2,
        preferredModel: "model-a",
        fallbackModel: "model-b",
        modelCandidates: ["model-a", "model-b"],
      },
    ],
    availableTools: [],
    contextChunks: [],
    checkpointStore: new InMemoryCheckpointStore(),
    executor: async ({ model }) => {
      tried.push(model);
      if (model === "model-a") {
        return {
          ok: false,
          content: "",
          error: "Bad gateway",
          errorStatus: 502,
          modelUsed: model,
        };
      }
      return { ok: true, content: "recovered", modelUsed: model };
    },
  });

  assert.equal(res.status, "completed");
  assert.deepEqual(tried, ["model-a", "model-b"]);
  assert.equal(res.checkpoints["t1"]?.modelUsed, "model-b");
});

test("504 error fails over to next model immediately", async () => {
  const tried: string[] = [];
  const res = await runTaskDag({
    runId: "run-504-failover",
    tasks: [
      {
        id: "t1",
        title: "Basic task",
        intent: "general",
        prompt: "Hello",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 5000,
        maxRetries: 2,
        preferredModel: "model-a",
        fallbackModel: "model-b",
        modelCandidates: ["model-a", "model-b"],
      },
    ],
    availableTools: [],
    contextChunks: [],
    checkpointStore: new InMemoryCheckpointStore(),
    executor: async ({ model }) => {
      tried.push(model);
      if (model === "model-a") {
        return {
          ok: false,
          content: "",
          error: "Gateway timeout",
          errorStatus: 504,
          modelUsed: model,
        };
      }
      return { ok: true, content: "recovered", modelUsed: model };
    },
  });

  assert.equal(res.status, "completed");
  assert.deepEqual(tried, ["model-a", "model-b"]);
  assert.equal(res.checkpoints["t1"]?.modelUsed, "model-b");
});

test("model-locked error fails over to next model immediately", async () => {
  const tried: string[] = [];
  const res = await runTaskDag({
    runId: "run-model-locked",
    tasks: [
      {
        id: "t1",
        title: "Basic task",
        intent: "general",
        prompt: "Hello",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 5000,
        maxRetries: 2,
        preferredModel: "model-a",
        fallbackModel: "model-b",
        modelCandidates: ["model-a", "model-b"],
      },
    ],
    availableTools: [],
    contextChunks: [],
    checkpointStore: new InMemoryCheckpointStore(),
    executor: async ({ model }) => {
      tried.push(model);
      if (model === "model-a") {
        return {
          ok: false,
          content: "",
          error: "model-locked: temporary lockout",
          modelUsed: model,
        };
      }
      return { ok: true, content: "recovered", modelUsed: model };
    },
  });

  assert.equal(res.status, "completed");
  assert.deepEqual(tried, ["model-a", "model-b"]);
  assert.equal(res.checkpoints["t1"]?.modelUsed, "model-b");
});

test("provider diversity: second candidate is from different provider when top 2 share provider", async () => {
  const tried: string[] = [];
  const res = await runTaskDag({
    runId: "run-provider-diversity",
    tasks: [
      {
        id: "t1",
        title: "Basic task",
        intent: "general",
        prompt: "Hello",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 5000,
        maxRetries: 2,
        preferredModel: "gemini/a",
        fallbackModel: "cohere/c",
        modelCandidates: ["gemini/a", "gemini/b", "cohere/c"],
      },
    ],
    availableTools: [],
    contextChunks: [],
    checkpointStore: new InMemoryCheckpointStore(),
    executor: async ({ model }) => {
      tried.push(model);
      if (model === "gemini/a") {
        return {
          ok: false,
          content: "",
          error: "Service unavailable",
          errorStatus: 503,
          modelUsed: model,
        };
      }
      return { ok: true, content: "ok", modelUsed: model };
    },
  });

  assert.equal(res.status, "completed");
  assert.deepEqual(tried, ["gemini/a", "cohere/c"]);
  assert.equal(res.checkpoints["t1"]?.modelUsed, "cohere/c");
});

test("slow healthy response (streaming, producing data) survives per-attempt timeout", async () => {
  let aborted = false;
  const res = await runTaskDag({
    runId: "run-slow-healthy-stream",
    tasks: [
      {
        id: "t1",
        title: "Streaming task",
        intent: "general",
        prompt: "Stream response",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 5000,
        maxRetries: 1,
        preferredModel: "model-a",
        modelCandidates: ["model-a"],
      },
    ],
    availableTools: [],
    contextChunks: [],
    checkpointStore: new InMemoryCheckpointStore(),
    executor: async ({ model, signal }) => {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const encoder = new TextEncoder();
          for (const chunk of ["chunk1 ", "chunk2 ", "chunk3"]) {
            await new Promise((r) => setTimeout(r, 25));
            controller.enqueue(encoder.encode(chunk));
          }
          controller.close();
        },
      });
      const response = new Response(stream, { status: 200 });
      const text = await response.text();
      return { ok: true, content: text, modelUsed: model };
    },
  });

  assert.equal(aborted, false);
  assert.equal(res.status, "completed");
  assert.equal(res.checkpoints["t1"]?.output?.content, "chunk1 chunk2 chunk3");
});

test("hung call (no output) fails over to next model", async () => {
  const tried: string[] = [];
  const res = await runTaskDag({
    runId: "run-hung-failover",
    tasks: [
      {
        id: "t1",
        title: "Hung task",
        intent: "general",
        prompt: "Hello",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 5000,
        maxRetries: 1,
        preferredModel: "model-a",
        fallbackModel: "model-b",
        modelCandidates: ["model-a", "model-b"],
      },
    ],
    availableTools: [],
    contextChunks: [],
    checkpointStore: new InMemoryCheckpointStore(),
    executor: async ({ model, signal }) => {
      tried.push(model);
      if (model === "model-a") {
        await new Promise<void>((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return { ok: true, content: "recovered", modelUsed: model };
    },
  });

  assert.equal(res.status, "completed");
  assert.deepEqual(tried, ["model-a", "model-b"]);
  assert.equal(res.checkpoints["t1"]?.modelUsed, "model-b");
});

test("provider 401 (credential error) escalates to next provider; request 400 aborts", async () => {
  const tried401: string[] = [];
  const res401 = await runTaskDag({
    runId: "run-401-credential",
    tasks: [
      {
        id: "t1",
        title: "Auth task",
        intent: "general",
        prompt: "Hello",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 5000,
        maxRetries: 1,
        preferredModel: "gemini/a",
        fallbackModel: "cohere/c",
        modelCandidates: ["gemini/a", "cohere/c"],
      },
    ],
    availableTools: [],
    contextChunks: [],
    checkpointStore: new InMemoryCheckpointStore(),
    executor: async ({ model }) => {
      tried401.push(model);
      if (model === "gemini/a") {
        return {
          ok: false,
          content: "",
          error: "invalid api key",
          errorStatus: 401,
          modelUsed: model,
        };
      }
      return { ok: true, content: "ok", modelUsed: model };
    },
  });

  assert.equal(res401.status, "completed");
  assert.deepEqual(tried401, ["gemini/a", "cohere/c"]);

  const tried400: string[] = [];
  const res400 = await runTaskDag({
    runId: "run-400-abort",
    tasks: [
      {
        id: "t1",
        title: "Bad request task",
        intent: "general",
        prompt: "Hello",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 5000,
        maxRetries: 1,
        preferredModel: "gemini/a",
        fallbackModel: "cohere/c",
        modelCandidates: ["gemini/a", "cohere/c"],
      },
    ],
    availableTools: [],
    contextChunks: [],
    checkpointStore: new InMemoryCheckpointStore(),
    executor: async ({ model }) => {
      tried400.push(model);
      return {
        ok: false,
        content: "",
        error: "bad request",
        errorStatus: 400,
        modelUsed: model,
      };
    },
  });

  assert.equal(res400.status, "partial");
  assert.deepEqual(tried400, ["gemini/a"]);
});

test("tier mode tries only the selected model (no fallback) on 500", async () => {
  const { planDag } = await import("../../src/lib/orchestrator/dagPlanner.ts");
  const tiers = { basic: "tier-a", coding: "tier-b", reasoning: "tier-c" };
  const tasks = planDag({
    messages: [{ role: "user", content: "short plain request" }],
    tiers,
    modelCandidates: ["tier-a", "tier-b", "tier-c"],
    knownModels: ["tier-a", "tier-b", "tier-c"],
  });

  assert.deepEqual(tasks[0].modelCandidates, ["tier-a"]);
  const tried: string[] = [];
  const res = await runTaskDag({
    runId: "run-tier-mode-500",
    tasks,
    availableTools: [],
    contextChunks: [],
    checkpointStore: new InMemoryCheckpointStore(),
    executor: async ({ model }) => {
      tried.push(model);
      return {
        ok: false,
        content: "",
        error: "Internal server error",
        errorStatus: 500,
        modelUsed: model,
      };
    },
  });

  assert.deepEqual(tried, ["tier-a"]);
  assert.equal(res.status, "partial");
  assert.equal(res.checkpoints[tasks[0].id]?.status, "failed");
});

test("all candidates fail: real upstream status and message returned", async () => {
  const tried: string[] = [];
  const res = await runTaskDag({
    runId: "run-all-fail-502",
    tasks: [
      {
        id: "t1",
        title: "All fail task",
        intent: "general",
        prompt: "Hello",
        dependencies: [],
        requiredTools: [],
        timeoutMs: 5000,
        maxRetries: 1,
        preferredModel: "model-a",
        fallbackModel: "model-b",
        modelCandidates: ["model-a", "model-b"],
      },
    ],
    availableTools: [],
    contextChunks: [],
    checkpointStore: new InMemoryCheckpointStore(),
    executor: async ({ model }) => {
      tried.push(model);
      return {
        ok: false,
        content: "",
        error: `Bad Gateway from upstream (${model})`,
        errorStatus: 502,
        modelUsed: model,
      };
    },
  });

  assert.equal(res.status, "partial");
  assert.deepEqual(tried, ["model-a", "model-b"]);
  assert.equal(res.checkpoints["t1"]?.status, "failed");
  assert.equal(res.checkpoints["t1"]?.output?.errorStatus, 502);
  assert.equal(
    res.checkpoints["t1"]?.output?.error?.includes("Bad Gateway from upstream (model-b)"),
    true
  );
});
