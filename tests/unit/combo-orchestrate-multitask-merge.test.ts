import test from "node:test";
import assert from "node:assert/strict";
import { tryOrchestrateDispatch } from "../../open-sse/services/combo/dispatchPrelude.ts";

const noopLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
} as never;

test("tryOrchestrateDispatch: merges outputs from all successful subtasks in a multi-task DAG", async () => {
  let callIndex = 0;
  const combo = {
    name: "orch-multitask",
    strategy: "orchestrate",
    models: ["openai/gpt-4o-mini"],
  };

  const response = await tryOrchestrateDispatch({
    body: {
      model: "orch-multitask",
      messages: [
        {
          role: "user",
          content: "1. Explain caching strategies.\n2. Explain database indexing.",
        },
      ],
    },
    combo,
    config: { maxComboDepth: 3 } as never,
    strategy: "orchestrate",
    allCombos: [combo],
    handleSingleModelWithTimeout: async () => {
      callIndex += 1;
      const marker = `SUBTASK_${callIndex}_MARKER`;
      return new Response(
        JSON.stringify({
          id: `chatcmpl-${callIndex}`,
          object: "chat.completion",
          choices: [
            { index: 0, message: { role: "assistant", content: marker }, finish_reason: "stop" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    },
    log: noopLog,
    hiddenModelsByProvider: new Map(),
  });

  assert.ok(response, "expected a Response from tryOrchestrateDispatch");
  assert.equal(response.status, 200);
  assert.ok(callIndex >= 2, `expected at least 2 subtask calls, got ${callIndex}`);

  const payload = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = payload.choices?.[0]?.message?.content ?? "";
  for (let i = 1; i <= callIndex; i += 1) {
    assert.ok(
      content.includes(`SUBTASK_${i}_MARKER`),
      `expected merged output to include SUBTASK_${i}_MARKER, got: ${content}`
    );
  }
});

test("tryOrchestrateDispatch: preserves successful subtask output when another subtask fails", async () => {
  let callIndex = 0;
  const combo = {
    name: "orch-multitask-partial",
    strategy: "orchestrate",
    models: ["openai/gpt-4o-mini"],
  };

  const response = await tryOrchestrateDispatch({
    body: {
      model: "orch-multitask-partial",
      messages: [
        {
          role: "user",
          content: "1. Explain caching strategies.\n2. Explain database indexing.",
        },
      ],
    },
    combo,
    config: { maxComboDepth: 3 } as never,
    strategy: "orchestrate",
    allCombos: [combo],
    handleSingleModelWithTimeout: async () => {
      callIndex += 1;
      if (callIndex === 2) {
        return new Response(JSON.stringify({ error: { message: "upstream failure" } }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          id: `chatcmpl-${callIndex}`,
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: `SURVIVING_TASK_${callIndex}` },
              finish_reason: "stop",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    },
    log: noopLog,
    hiddenModelsByProvider: new Map(),
  });

  assert.ok(response, "expected a Response from tryOrchestrateDispatch");
  assert.equal(response.status, 200);
  const payload = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = payload.choices?.[0]?.message?.content ?? "";
  assert.ok(
    content.includes("SURVIVING_TASK_1"),
    `expected surviving subtask output, got: ${content}`
  );
});
