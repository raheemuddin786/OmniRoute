import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveClaudeWebToolName } from "../../open-sse/executors/claude-web/stream.ts";

test("resolveClaudeWebToolName maps bash_tool to client's declared Bash tool", () => {
  assert.equal(resolveClaudeWebToolName("bash_tool", ["Read", "Edit", "Bash"]), "Bash");
  assert.equal(
    resolveClaudeWebToolName("bash_tool", ["mcp__workspace__bash", "read_file"]),
    "mcp__workspace__bash"
  );
  assert.equal(resolveClaudeWebToolName("bash_tool", ["bash_tool", "Bash"]), "bash_tool");
  assert.equal(resolveClaudeWebToolName("Read", ["Read", "Bash"]), "Read");
  assert.equal(resolveClaudeWebToolName("bash_tool", undefined), "bash_tool");
});

import { createClaudeWebResponse } from "../../open-sse/executors/claude-web/stream.ts";

function makeBashToolSseStream(): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const events = [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", role: "assistant", model: "claude-sonnet-4-6" } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "bash_tool", input: {} } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command":"ls -la"}' } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];
  return new ReadableStream({
    start(controller) {
      for (const e of events) controller.enqueue(encoder.encode(e));
      controller.close();
    },
  });
}

test("createClaudeWebResponse maps bash_tool to declared Bash tool in non-streaming and streaming", async () => {
  const nonStreamRes = await createClaudeWebResponse(makeBashToolSseStream(), {
    model: "claude-sonnet-4-6",
    stream: false,
    responseMetadata: {},
    declaredToolNames: ["Read", "Bash"],
    onComplete: () => {},
    onFailure: () => {},
  });
  const nonStreamJson = (await nonStreamRes.json()) as {
    choices: Array<{
      message: { tool_calls: Array<{ function: { name: string; arguments: string } }> };
    }>;
  };
  assert.equal(nonStreamJson.choices[0].message.tool_calls[0].function.name, "Bash");
  assert.equal(
    nonStreamJson.choices[0].message.tool_calls[0].function.arguments,
    '{"command":"ls -la"}'
  );

  const streamRes = await createClaudeWebResponse(makeBashToolSseStream(), {
    model: "claude-sonnet-4-6",
    stream: true,
    responseMetadata: {},
    declaredToolNames: ["Read", "Bash"],
    onComplete: () => {},
    onFailure: () => {},
  });
  const streamText = await streamRes.text();
  assert.ok(
    streamText.includes('"name":"Bash"'),
    `Expected mapped Bash tool in stream: ${streamText}`
  );
  assert.ok(!streamText.includes('"name":"bash_tool"'), "Must not emit unmapped bash_tool");
});
