import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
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
    preferredModel: "smart-auto-decision",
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
        preferredModel: "smart-auto-decision",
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
        return { ok: true, content: `done:${task.id}`, modelUsed: model };
      },
    });

    assert.equal(res2.status, "completed");
    assert.deepEqual(executed, ["impl:smart-auto-decision"]);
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
        preferredModel: "smart-auto-decision",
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
