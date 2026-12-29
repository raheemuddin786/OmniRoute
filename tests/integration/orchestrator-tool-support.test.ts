import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractToolSpecs } from "../../src/lib/orchestrator/dagPlanner.ts";
import { createChatStepExecutor } from "../../src/lib/orchestrator/chatExecutor.ts";
import { tryOrchestrateDispatch } from "../../open-sse/services/combo/dispatchPrelude.ts";
import type { TaskNode } from "../../src/lib/orchestrator/types.ts";

const COMPLEX_PARAMETERS = {
  type: "object",
  properties: {
    query: { type: "string", description: "Search query" },
    filters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["open", "closed"] },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["status"],
    },
  },
  required: ["query"],
};

describe("Orchestrator tool support", () => {
  it("extractToolSpecs preserves full parameters schema", () => {
    const specs = extractToolSpecs([
      {
        type: "function",
        function: {
          name: "search_issues",
          description: "Search issue tracker",
          parameters: COMPLEX_PARAMETERS,
        },
      },
      {
        name: "create_ticket",
        description: "Create a ticket",
        input_schema: {
          type: "object",
          properties: { title: { type: "string" } },
          required: ["title"],
        },
      },
    ]);

    assert.equal(specs.length, 2);
    assert.deepEqual(specs[0].parameters, COMPLEX_PARAMETERS);
    assert.deepEqual(specs[1].parameters, {
      type: "object",
      properties: { title: { type: "string" } },
      required: ["title"],
    });
  });

  it("createChatStepExecutor forwards full parameters and extracts tool_calls and finish_reason", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const expectedToolCalls = [
      {
        id: "call_123",
        type: "function",
        function: {
          name: "search_issues",
          arguments: JSON.stringify({ query: "auth", filters: { status: "open" } }),
        },
      },
    ];

    const executor = createChatStepExecutor({
      request: new Request("http://localhost/v1/chat/completions", { method: "POST" }),
      requestId: "req-test-1",
      chatFn: async (_req, _raw, body) => {
        capturedBody = body;
        return new Response(
          JSON.stringify({
            model: "openai/gpt-4o",
            choices: [
              {
                index: 0,
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: expectedToolCalls,
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });

    const task: TaskNode = {
      id: "task-1",
      title: "Search",
      intent: "research",
      prompt: "Find open auth issues",
      dependencies: [],
      requiredTools: ["search_issues"],
      timeoutMs: 5000,
      maxRetries: 0,
      preferredModel: "openai/gpt-4o",
    };

    const result = await executor({
      task,
      model: "openai/gpt-4o",
      payload: {
        tools: [
          {
            name: "search_issues",
            description: "Search issue tracker",
            parameters: COMPLEX_PARAMETERS,
            tags: [],
            estimatedTokens: 150,
          },
        ],
        contextSlices: [],
      },
      priorOutputs: {},
      signal: new AbortController().signal,
    });

    assert.ok(capturedBody);
    const sentTools = (capturedBody as Record<string, unknown>).tools as Array<{
      function: { parameters: unknown };
    }>;
    assert.deepEqual(sentTools[0].function.parameters, COMPLEX_PARAMETERS);

    assert.equal(result.ok, true);
    assert.equal(result.content, "");
    assert.equal(result.finish_reason, "tool_calls");
    assert.deepEqual(result.tool_calls, expectedToolCalls);
    assert.deepEqual(result.toolCalls, [
      {
        name: "search_issues",
        arguments: { query: "auth", filters: { status: "open" } },
      },
    ]);
  });

  it("tryOrchestrateDispatch passes full parameters and returns tool_calls and finish_reason", async () => {
    let capturedStepBody: Record<string, unknown> | null = null;
    const expectedToolCalls = [
      {
        id: "call_orch_1",
        type: "function",
        function: {
          name: "search_issues",
          arguments: JSON.stringify({ query: "orchestrator", filters: { status: "open" } }),
        },
      },
    ];

    const response = await tryOrchestrateDispatch({
      body: {
        model: "orch-combo",
        messages: [{ role: "user", content: "Search for orchestrator issues" }],
        tools: [
          {
            type: "function",
            function: {
              name: "search_issues",
              description: "Search issue tracker",
              parameters: COMPLEX_PARAMETERS,
            },
          },
        ],
      },
      combo: {
        name: "orch-combo",
        strategy: "orchestrate",
        models: ["openai/gpt-4o"],
      },
      config: { maxComboDepth: 2 },
      strategy: "orchestrate",
      allCombos: [],
      handleSingleModelWithTimeout: async (stepBody) => {
        capturedStepBody = stepBody;
        return new Response(
          JSON.stringify({
            model: "openai/gpt-4o",
            choices: [
              {
                index: 0,
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: expectedToolCalls,
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      hiddenModelsByProvider: undefined,
      signal: new AbortController().signal,
    } as Parameters<typeof tryOrchestrateDispatch>[0]);

    assert.ok(response);
    assert.equal(response.status, 200);

    assert.ok(capturedStepBody);
    const sentTools = (capturedStepBody as Record<string, unknown>).tools as Array<{
      function: { parameters: unknown };
    }>;
    assert.deepEqual(sentTools[0].function.parameters, COMPLEX_PARAMETERS);

    const json = (await response.json()) as {
      choices: Array<{
        finish_reason: string;
        message: { content: string; tool_calls?: unknown[] };
      }>;
    };
    assert.equal(json.choices[0].finish_reason, "tool_calls");
    assert.deepEqual(json.choices[0].message.tool_calls, expectedToolCalls);
  });
});
