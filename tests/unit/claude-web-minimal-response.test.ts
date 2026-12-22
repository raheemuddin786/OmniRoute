import test from "node:test";
import assert from "node:assert/strict";
import { createClaudeWebResponse } from "../../open-sse/executors/claude-web/stream.ts";

function makeStreamWithMetadata(): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const events = [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1" } })}\n\n`,
    `event: ping\ndata: ${JSON.stringify({ type: "ping", latency_ms: 5 })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];
  return new ReadableStream({
    start(controller) {
      for (const e of events) controller.enqueue(encoder.encode(e));
      controller.close();
    },
  });
}

test("createClaudeWebResponse omits claude_web metadata when minimalResponse is true", async () => {
  const res = await createClaudeWebResponse(makeStreamWithMetadata(), {
    model: "claude-sonnet-4-6",
    stream: false,
    minimalResponse: true,
    responseMetadata: {
      operation: "completion",
      conversation_id: "c1",
      assistant_message_uuid: "a1",
    },
    onComplete: () => {},
    onFailure: () => {},
  });
  const json = (await res.json()) as Record<string, unknown>;
  assert.equal("claude_web" in json, false);
});
