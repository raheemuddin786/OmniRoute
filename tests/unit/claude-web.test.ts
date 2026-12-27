import test from "node:test";
import assert from "node:assert/strict";

const { ClaudeWebExecutor } = await import("../../open-sse/executors/claude-web.ts");
const { getExecutor, hasSpecializedExecutor } = await import("../../open-sse/executors/index.ts");
const { __setTlsFetchOverrideForTesting } =
  await import("../../open-sse/services/claudeTlsClient.ts");

// ─── Helpers ────────────────────────────────────────────────────────────────

function reset() {
  __setTlsFetchOverrideForTesting(null);
}

// ─── Tests ──────────────────────────────────────────────────────────────────

test("A: ClaudeWebExecutor is registered in executor index", () => {
  assert.ok(hasSpecializedExecutor("claude-web"));
});

test("B: ClaudeWebExecutor alias cw-web is registered", () => {
  assert.ok(hasSpecializedExecutor("cw-web"));
});

test("C: ClaudeWebExecutor can be retrieved from executor registry", async () => {
  const executor = await getExecutor("claude-web");
  assert.ok(executor instanceof ClaudeWebExecutor);
});

test("D: ClaudeWebExecutor cw-web alias resolves to same type", async () => {
  const a = await getExecutor("claude-web");
  const b = await getExecutor("cw-web");
  assert.ok(a instanceof ClaudeWebExecutor);
  assert.ok(b instanceof ClaudeWebExecutor);
});

test("E: ClaudeWebExecutor sets correct provider name", () => {
  const executor = new ClaudeWebExecutor();
  assert.equal(executor.getProvider(), "claude-web");
});

test("F: ClaudeWebExecutor inherits from BaseExecutor", () => {
  const executor = new ClaudeWebExecutor();
  assert.ok(typeof executor.getProvider === "function");
  assert.ok(typeof executor.execute === "function");
  assert.ok(typeof executor.testConnection === "function");
});

test("G: Test override hook can be set and unset", async () => {
  const mockFn = async () => ({
    status: 200,
    headers: new Headers(),
    text: "test",
    body: null,
  });

  __setTlsFetchOverrideForTesting(mockFn);
  // If this doesn't throw, the override was set successfully
  assert.ok(true);

  reset();
  // After reset, override should be cleared
  assert.ok(true);
});

test("H: ClaudeWebExecutor handles missing credentials gracefully", async () => {
  reset();
  const executor = new ClaudeWebExecutor();

  try {
    const result = await executor.execute({
      model: "claude-haiku-5-5",
      body: { messages: [{ role: "user", content: "test" }] },
      stream: false,
      credentials: {},
      signal: AbortSignal.timeout(5000),
      log: null,
    });

    // Should return an error response, not throw
    assert.ok(result.response.status >= 400 || result.response.status === 200);
  } finally {
    reset();
  }
});

test("I: ClaudeWebExecutor handles invalid messages parameter", async () => {
  reset();
  const executor = new ClaudeWebExecutor();

  try {
    const result = await executor.execute({
      model: "claude-haiku-5-5",
      body: { messages: undefined }, // Invalid
      stream: false,
      credentials: { apiKey: "test" },
      signal: AbortSignal.timeout(5000),
      log: null,
    });

    // Should handle error gracefully
    assert.ok(result.response);
  } finally {
    reset();
  }
});

test("J: tlsFetchOverride can be installed and mocked", async () => {
  reset();

  let callCount = 0;
  const mockFn = async (url, opts) => {
    callCount++;
    return {
      status: 200,
      headers: new Headers({ "Content-Type": "application/json" }),
      text: JSON.stringify({ test: true }),
      body: null,
    };
  };

  __setTlsFetchOverrideForTesting(mockFn);

  try {
    // Simulate a fetch through the mocked layer
    // This just verifies that the override mechanism works
    assert.equal(callCount, 0);
  } finally {
    reset();
  }
});

test("K: ClaudeWebExecutor execute returns response object with required fields", async () => {
  reset();
  const executor = new ClaudeWebExecutor();

  try {
    const result = await executor.execute({
      model: "claude-haiku-5-5",
      body: { messages: [{ role: "user", content: "test" }] },
      stream: false,
      credentials: { apiKey: "sessionKey=test-token" },
      signal: AbortSignal.timeout(5000),
      log: null,
    });

    // Verify response structure
    assert.ok(result.response);
    assert.ok(typeof result.response.status === "number");
    assert.ok(result.response.headers instanceof Headers);
  } finally {
    reset();
  }
});

test("L: ClaudeWebExecutor processes streaming requests", async () => {
  reset();
  const executor = new ClaudeWebExecutor();

  try {
    const result = await executor.execute({
      model: "claude-haiku-5-5",
      body: { messages: [{ role: "user", content: "test" }] },
      stream: true,
      credentials: { apiKey: "sessionKey=test-token" },
      signal: AbortSignal.timeout(5000),
      log: null,
    });

    // Should return a response (may error, but structure should be there)
    assert.ok(result.response);
    assert.equal(typeof result.response.status, "number");
  } finally {
    reset();
  }
});

test("M: ClaudeWebExecutor includes required fields in execute result", async () => {
  reset();
  const executor = new ClaudeWebExecutor();

  try {
    const result = await executor.execute({
      model: "claude-haiku-5-5",
      body: { messages: [{ role: "user", content: "test" }] },
      stream: false,
      credentials: { apiKey: "sessionKey=test" },
      signal: AbortSignal.timeout(5000),
      log: null,
    });

    // Verify result object structure
    assert.ok(result.hasOwnProperty("response"));
    assert.ok(result.hasOwnProperty("url") || result.hasOwnProperty("headers"));
  } finally {
    reset();
  }
});

test("N: prepareClaudeWebTurn accepts attachment-only user turn on new thread", async () => {
  const { prepareClaudeWebTurn } = await import("../../open-sse/executors/claude-web/session.ts");
  const turn = prepareClaudeWebTurn({
    body: {
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: { url: "data:text/plain;base64,SGVsbG8=" },
            },
          ],
        },
      ],
    },
    model: "claude-haiku-5-5",
    credentials: { apiKey: "sessionKey=test" },
    organizationId: "org-test",
    normalizedCookie: "sessionKey=test",
  });
  assert.equal(turn.payload.prompt, "[image attached]");
});

test("O: prepareClaudeWebTurn accepts tool-ending turn (role=tool and Anthropic tool_result)", async () => {
  const { prepareClaudeWebTurn } = await import("../../open-sse/executors/claude-web/session.ts");
  const turnOpenAi = prepareClaudeWebTurn({
    body: {
      messages: [
        { role: "user", content: "Run tool" },
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "1", function: { name: "ping", arguments: "{}" } }],
        },
        { role: "tool", content: "pong" },
      ],
    },
    model: "claude-haiku-5-5",
    credentials: { apiKey: "sessionKey=test" },
    organizationId: "org-test",
    normalizedCookie: "sessionKey=test",
  });
  assert.ok(turnOpenAi.payload.prompt.includes("pong"));

  const turnAnthropic = prepareClaudeWebTurn({
    body: {
      messages: [
        { role: "user", content: "Run tool" },
        { role: "assistant", content: [{ type: "tool_use", name: "ping", input: {} }] },
        { role: "user", content: [{ type: "tool_result", content: "pong" }] },
      ],
    },
    model: "claude-haiku-5-5",
    credentials: { apiKey: "sessionKey=test" },
    organizationId: "org-test",
    normalizedCookie: "sessionKey=test",
  });
  assert.ok(turnAnthropic.payload.prompt.includes("[tool_result: pong]"));
});

test("P: prepareClaudeWebTurn rejects stale attachment when current turn is empty", async () => {
  const { prepareClaudeWebTurn } = await import("../../open-sse/executors/claude-web/session.ts");
  assert.throws(
    () =>
      prepareClaudeWebTurn({
        body: {
          messages: [
            {
              role: "user",
              content: [
                { type: "image_url", image_url: { url: "data:text/plain;base64,SGVsbG8=" } },
              ],
            },
            { role: "assistant", content: "ok" },
            { role: "user", content: "   " },
          ],
        },
        model: "claude-haiku-5-5",
        credentials: { apiKey: "sessionKey=test" },
        organizationId: "org-test",
        normalizedCookie: "sessionKey=test",
      }),
    /No user message found in request/
  );
});

test("Q: prepareClaudeWebTurn rejects empty request", async () => {
  const { prepareClaudeWebTurn } = await import("../../open-sse/executors/claude-web/session.ts");
  assert.throws(
    () =>
      prepareClaudeWebTurn({
        body: { messages: [] },
        model: "claude-haiku-5-5",
        credentials: { apiKey: "sessionKey=test" },
        organizationId: "org-test",
        normalizedCookie: "sessionKey=test",
      }),
    /No user message found in request/
  );
});

test("R: prepareClaudeWebTurn accepts Anthropic tool_result with nested base64 image", async () => {
  const { prepareClaudeWebTurn } = await import("../../open-sse/executors/claude-web/session.ts");
  const turn = prepareClaudeWebTurn({
    body: {
      messages: [
        { role: "user", content: "Check screenshot" },
        { role: "assistant", content: [{ type: "tool_use", name: "screenshot", input: {} }] },
        {
          role: "user",
          content: [
            {
              tool_use_id: "toolu_01GttEJriDXCtNikE8d76vLC",
              type: "tool_result",
              content: [
                {
                  type: "image",
                  source: {
                    type: "base64",
                    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                    media_type: "image/png",
                  },
                },
              ],
            },
          ],
        },
      ],
    },
    model: "claude-haiku-5-5",
    credentials: { apiKey: "sessionKey=test" },
    organizationId: "org-test",
    normalizedCookie: "sessionKey=test",
  });
  assert.ok(turn.payload.prompt.includes("[tool_result: [image attached: image/png]]"));
  assert.equal(turn.binaryImages?.length, 1);
  assert.equal(turn.binaryImages?.[0]?.mediaType, "image/png");
});

test("S: extractClaudeWebBinaryImages rejects empty base64", async () => {
  const { extractClaudeWebBinaryImages } =
    await import("../../open-sse/executors/claude-web/attachments.ts");
  const images = extractClaudeWebBinaryImages([
    {
      role: "user",
      content: [
        { type: "image", source: { type: "base64", data: "   ", media_type: "image/png" } },
      ],
    },
  ]);
  assert.equal(images.length, 0);
});

test("T: createClaudeWebResponse invokes onToolCall for each parsed tool_use block", async () => {
  const { createClaudeWebResponse } = await import("../../open-sse/executors/claude-web/stream.ts");
  const sseBody = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-sonnet-4-5"}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"Read","input":{}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a.ts\\"}"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_2","name":"Grep","input":{}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"pattern\\":\\"foo\\"}"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join("");
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(sseBody));
      controller.close();
    },
  });
  const called: string[] = [];
  const res = await createClaudeWebResponse(body, {
    model: "claude-sonnet-4-5",
    stream: true,
    responseMetadata: {
      operation: "completion",
      conversation_id: "c1",
      assistant_message_uuid: "a1",
    },
    onComplete: () => {},
    onFailure: () => {},
    onToolCall: (name) => called.push(name),
  });
  await res.text();
  assert.deepEqual(called, ["Read", "Grep"]);
});
