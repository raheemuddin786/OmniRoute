import test from "node:test";
import assert from "node:assert/strict";

import {
  ROUTING_STRATEGY_VALUES,
  normalizeRoutingStrategy,
} from "../../src/shared/constants/routingStrategies.ts";
import { planDag } from "../../src/lib/orchestrator/dagPlanner.ts";
import { getStrategyTraits } from "../../open-sse/services/combo/strategyRegistry.ts";
import { tryOrchestrateDispatch } from "../../open-sse/services/combo/dispatchPrelude.ts";

test("orchestrate is registered as a first-class RoutingStrategyValue", () => {
  assert.ok(
    (ROUTING_STRATEGY_VALUES as readonly string[]).includes("orchestrate"),
    "ROUTING_STRATEGY_VALUES should include orchestrate"
  );
  assert.equal(normalizeRoutingStrategy("orchestrate"), "orchestrate");
  assert.equal(getStrategyTraits("orchestrate").dispatchPrelude, "orchestrate");
});

test("planDag converts messages[] and tools[] into TaskNode[] with dependencies", () => {
  const tasks = planDag({
    messages: [
      { role: "system", content: "You are a helpful assistant." },
      {
        role: "user",
        content: "1. Search docs using search_docs\n2. Implement the fix in TypeScript",
      },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "search_docs",
          description: "Search internal documentation",
        },
      },
    ],
    preferredModel: "openai/gpt-4o",
    fallbackModel: "anthropic/claude-3-5-sonnet",
  });

  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].id, "task-1");
  assert.deepEqual(tasks[0].dependencies, []);
  assert.deepEqual(tasks[0].requiredTools, ["search_docs"]);
  assert.equal(tasks[0].intent, "research");
  assert.equal(tasks[0].preferredModel, "openai/gpt-4o");

  assert.equal(tasks[1].id, "task-2");
  assert.deepEqual(tasks[1].dependencies, ["task-1"]);
  assert.equal(tasks[1].intent, "code");
  assert.equal(tasks[1].fallbackModel, "anthropic/claude-3-5-sonnet");
});

test("tryOrchestrateDispatch ignores non-orchestrate strategies", async () => {
  const res = await tryOrchestrateDispatch({
    body: { messages: [{ role: "user", content: "Hello" }] },
    combo: { name: "test-combo", models: ["openai/gpt-4o"] },
    config: { maxComboDepth: 3 },
    strategy: "priority",
    handleSingleModelWithTimeout: async () => {
      throw new Error("Should not be called");
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });

  assert.equal(res, null);
});

test("tryOrchestrateDispatch intercepts orchestrate strategy, plans DAG, and executes end-to-end", async () => {
  const executedCalls: Array<{
    model: string;
    messages: Array<{ role: string; content: string }>;
  }> = [];

  const res = await tryOrchestrateDispatch({
    body: {
      messages: [
        { role: "system", content: "Project context: OmniRoute" },
        {
          role: "user",
          content: "1. Analyze the routing issue\n2. Propose a concise fix",
        },
      ],
      tools: [
        {
          type: "function",
          function: { name: "inspect_route", description: "Inspect route config" },
        },
      ],
    },
    combo: {
      name: "orch-combo",
      strategy: "orchestrate",
      models: ["openai/gpt-4o", "anthropic/claude-3-5-sonnet"],
    },
    config: { maxComboDepth: 3 },
    strategy: "orchestrate",
    handleSingleModelWithTimeout: async (stepBody, targetModel) => {
      const msgs = (stepBody.messages ?? []) as Array<{ role: string; content: string }>;
      executedCalls.push({ model: targetModel, messages: msgs });
      const stepNum = executedCalls.length;
      return new Response(
        JSON.stringify({
          model: targetModel,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: `Step ${stepNum} result` },
              finish_reason: "stop",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });

  assert.ok(res !== null, "Expected a Response from tryOrchestrateDispatch");
  assert.equal(res.status, 200);

  const data = (await res.json()) as {
    object: string;
    choices: Array<{ message: { role: string; content: string } }>;
  };
  assert.equal(data.object, "chat.completion");
  assert.equal(data.choices[0].message.role, "assistant");
  assert.equal(data.choices[0].message.content, "Step 2 result");
  assert.equal(executedCalls.length, 2);

  // Verify second step received prior step output in system message
  const step2System = executedCalls[1].messages.find((m) => m.role === "system")?.content ?? "";
  assert.ok(step2System.includes("Step 1 result"), "Step 2 should receive Step 1 output");
});
