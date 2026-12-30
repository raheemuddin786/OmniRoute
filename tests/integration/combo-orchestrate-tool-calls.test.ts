import test from "node:test";
import assert from "node:assert/strict";
import { planDag } from "../../src/lib/orchestrator/dagPlanner.ts";
import { tryOrchestrateDispatch } from "../../open-sse/services/combo/dispatchPrelude.ts";
import { resolveComboSetupConfig } from "../../open-sse/services/comboConfig.ts";

test("planDag keeps interactive /v1/messages tool-use turns as a single task", () => {
  const tasks = planDag({
    endpointPath: "/v1/messages",
    messages: [
      {
        role: "user",
        content:
          "1. Read the file\n2. Check the tests\nIf it fails then fix it, and then report back.",
      },
    ],
    tools: [
      {
        name: "read_file",
        description: "Read a file",
        input_schema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    ],
  });

  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].id, "task-1");
});

test("tryOrchestrateDispatch preserves original body.tools schemas and forwards tool_calls and finish_reason", async () => {
  let capturedTools: unknown = null;

  const originalTools = [
    {
      type: "function",
      function: {
        name: "get_weather",
        description: "Get weather for a city",
        strict: true,
        parameters: {
          type: "object",
          properties: {
            city: { type: "string", description: "City name" },
          },
          required: ["city"],
          additionalProperties: false,
        },
      },
    },
  ];

  const res = await tryOrchestrateDispatch({
    body: {
      messages: [{ role: "user", content: "What is the weather in Tokyo? Use get_weather." }],
      tools: originalTools,
    },
    combo: {
      id: "combo-tools-1",
      name: "orch-tools",
      strategy: "orchestrate",
      models: ["openai/gpt-4o"],
    },
    config: resolveComboSetupConfig({}),
    strategy: "orchestrate",
    handleSingleModelWithTimeout: async (stepBody, model) => {
      capturedTools = stepBody.tools;
      return new Response(
        JSON.stringify({
          id: "resp-tool-1",
          model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_123",
                    type: "function",
                    function: {
                      name: "get_weather",
                      arguments: JSON.stringify({ city: "Tokyo" }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });

  assert.ok(res);
  assert.equal(res.status, 200);
  assert.deepEqual(capturedTools, originalTools);

  const data = await res.json();
  assert.equal(data.choices[0].finish_reason, "tool_calls");
  assert.equal(data.choices[0].message.tool_calls.length, 1);
  assert.equal(data.choices[0].message.tool_calls[0].id, "call_123");
  assert.equal(data.choices[0].message.tool_calls[0].function.name, "get_weather");
});
