import test from "node:test";
import assert from "node:assert/strict";
import { createClaudeWebResponse } from "../../open-sse/executors/claude-web/stream.ts";

function makeStreamWithQuotaEvents(): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const events = [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1" } })}\n\n`,
    `event: cache_performance\ndata: ${JSON.stringify({ type: "cache_performance", hit: true, read_tokens: 1200, write_tokens: 300 })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_limit\ndata: ${JSON.stringify({ type: "message_limit", remaining: 42, limit: 100, reset_at: "2026-12-21T00:00:00Z" })}\n\n`,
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

test("createClaudeWebResponse logs message_limit and cache_performance via ExecutorLog", async () => {
  const logged: Array<{ tag: string; msg: string }> = [];
  const log = {
    info(tag: string, msg: string) {
      logged.push({ tag, msg });
    },
  };

  const res = await createClaudeWebResponse(makeStreamWithQuotaEvents(), {
    model: "claude-sonnet-4-6",
    stream: true,
    minimalResponse: true,
    responseMetadata: {
      operation: "completion",
      conversation_id: "c1",
      assistant_message_uuid: "a1",
    },
    onComplete: () => {},
    onFailure: () => {},
    log: log as unknown as Parameters<typeof createClaudeWebResponse>[1]["log"],
  });
  await res.text();

  const quotaLogs = logged
    .filter((l) => l.tag === "CLAUDE_WEB_QUOTA")
    .map((l) => JSON.parse(l.msg));
  assert.equal(quotaLogs.length, 2);
  assert.deepEqual(quotaLogs[0], {
    type: "cache_performance",
    hit: true,
    read_tokens: 1200,
    write_tokens: 300,
  });
  assert.deepEqual(quotaLogs[1], {
    type: "message_limit",
    remaining: 42,
    limit: 100,
    reset_at: "2026-12-21T00:00:00Z",
  });
});
