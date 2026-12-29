import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  FileCheckpointStore,
  InMemoryCheckpointStore,
  runTaskDag,
  TaskNodeSchema,
  ToolSpecSchema,
  type StepExecutor,
  type TaskNode,
  type ToolSpec,
} from "../../src/lib/orchestrator/index.ts";

test("orchestrator E2E: diamond DAG planning, tool selection, parallel execution, watchdog timeout & escalation", async () => {
  const availableTools: ToolSpec[] = [
    ToolSpecSchema.parse({
      name: "repo_search",
      description: "Search repository files",
      tags: ["research", "code"],
      estimatedTokens: 120,
    }),
    ToolSpecSchema.parse({
      name: "ast_refactor",
      description: "Refactor TypeScript AST",
      tags: ["code"],
      estimatedTokens: 200,
    }),
    ToolSpecSchema.parse({
      name: "vision_ocr",
      description: "Extract text from images",
      tags: ["vision"],
      estimatedTokens: 300,
    }),
  ];

  const contextChunks = [
    { id: "c1", text: "Architecture overview for research.", tags: ["research"] },
    { id: "c2", text: "Code style conventions.", tags: ["code"] },
    { id: "c3", text: "General project guidelines." },
  ];

  const tasks: TaskNode[] = [
    TaskNodeSchema.parse({
      id: "plan",
      title: "Plan architecture",
      intent: "research",
      prompt: "Analyze requirements",
      dependencies: [],
      requiredTools: ["repo_search"],
      preferredModel: "fast-model",
    }),
    TaskNodeSchema.parse({
      id: "branch-a",
      title: "Implement module A",
      intent: "code",
      prompt: "Build module A",
      dependencies: ["plan"],
      requiredTools: ["ast_refactor"],
      timeoutMs: 40,
      maxRetries: 1,
      preferredModel: "slow-model",
      fallbackModel: "reliable-model",
    }),
    TaskNodeSchema.parse({
      id: "branch-b",
      title: "Implement module B",
      intent: "code",
      prompt: "Build module B",
      dependencies: ["plan"],
      requiredTools: [],
      preferredModel: "fast-model",
    }),
    TaskNodeSchema.parse({
      id: "synthesize",
      title: "Synthesize final output",
      intent: "reasoning",
      prompt: "Combine A and B",
      dependencies: ["branch-a", "branch-b"],
      requiredTools: ["repo_search"],
      preferredModel: "reasoning-model",
    }),
  ];

  const store = new InMemoryCheckpointStore();
  const executionOrder: string[] = [];
  let activeParallel = 0;
  let maxObservedParallel = 0;

  const executor: StepExecutor = async ({ task, model, payload, priorOutputs, signal }) => {
    activeParallel++;
    maxObservedParallel = Math.max(maxObservedParallel, activeParallel);
    executionOrder.push(`${task.id}:${model}`);

    try {
      // Verify tool selection filtered out unrelated vision_ocr tool
      assert.equal(
        payload.tools.some((t) => t.name === "vision_ocr"),
        false,
        `vision_ocr should not be selected for ${task.id}`
      );

      if (task.id === "plan") {
        assert.ok(payload.tools.some((t) => t.name === "repo_search"));
        return { ok: true, content: "plan-ready", modelUsed: model };
      }

      if (task.id === "branch-a" && model === "slow-model") {
        // Simulate hang until watchdog aborts
        await new Promise((resolve) => {
          signal.addEventListener("abort", resolve, { once: true });
        });
        return { ok: false, content: "", error: "watchdog_timeout", modelUsed: model };
      }

      if (task.id === "branch-a" && model === "reliable-model") {
        assert.equal(priorOutputs["plan"]?.content, "plan-ready");
        return { ok: true, content: "module-a-done", modelUsed: model };
      }

      if (task.id === "branch-b") {
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(priorOutputs["plan"]?.content, "plan-ready");
        return { ok: true, content: "module-b-done", modelUsed: model };
      }

      if (task.id === "synthesize") {
        assert.equal(priorOutputs["branch-a"]?.content, "module-a-done");
        assert.equal(priorOutputs["branch-b"]?.content, "module-b-done");
        return { ok: true, content: "all-done", modelUsed: model };
      }

      return { ok: false, content: "", error: "unexpected_state", modelUsed: model };
    } finally {
      activeParallel--;
    }
  };

  const result = await runTaskDag({
    runId: "e2e-diamond-1",
    tasks,
    availableTools,
    contextChunks,
    checkpointStore: store,
    executor,
    maxConcurrency: 2,
  });

  assert.equal(result.status, "completed");
  assert.equal(maxObservedParallel, 2, "branch-a and branch-b should run in parallel");
  assert.equal(result.checkpoints["branch-a"]?.modelUsed, "reliable-model");
  assert.equal(result.checkpoints["synthesize"]?.output?.content, "all-done");
  assert.ok(executionOrder.includes("branch-a:slow-model"));
  assert.ok(executionOrder.includes("branch-a:reliable-model"));
});

test("orchestrator E2E: FileCheckpointStore persists and resumes interrupted DAG", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omni-orch-e2e-"));
  try {
    const store = new FileCheckpointStore(tmpDir);
    const tasks: TaskNode[] = [
      TaskNodeSchema.parse({
        id: "step-1",
        title: "Step 1",
        prompt: "First step",
        dependencies: [],
      }),
      TaskNodeSchema.parse({
        id: "step-2",
        title: "Step 2",
        prompt: "Second step",
        dependencies: ["step-1"],
      }),
    ];

    const controller = new AbortController();
    const executedFirstRun: string[] = [];

    const firstResult = await runTaskDag({
      runId: "e2e-resume-1",
      tasks,
      availableTools: [],
      contextChunks: [],
      checkpointStore: store,
      signal: controller.signal,
      executor: async ({ task, model }) => {
        executedFirstRun.push(task.id);
        if (task.id === "step-1") {
          // Abort right after step-1 finishes so step-2 is not started
          controller.abort();
          return { ok: true, content: "step-1-output", modelUsed: model };
        }
        return { ok: true, content: "step-2-output", modelUsed: model };
      },
    });

    assert.equal(firstResult.status, "cancelled");
    assert.deepEqual(executedFirstRun, ["step-1"]);

    // Resume using a fresh FileCheckpointStore instance pointing to the same directory
    const resumedStore = new FileCheckpointStore(tmpDir);
    const executedSecondRun: string[] = [];

    const secondResult = await runTaskDag({
      runId: "e2e-resume-1",
      tasks,
      availableTools: [],
      contextChunks: [],
      checkpointStore: resumedStore,
      executor: async ({ task, model, priorOutputs }) => {
        executedSecondRun.push(task.id);
        assert.equal(priorOutputs["step-1"]?.content, "step-1-output");
        return { ok: true, content: "step-2-output", modelUsed: model };
      },
    });

    assert.equal(secondResult.status, "completed");
    assert.deepEqual(executedSecondRun, ["step-2"]);
    assert.equal(secondResult.checkpoints["step-2"]?.output?.content, "step-2-output");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
