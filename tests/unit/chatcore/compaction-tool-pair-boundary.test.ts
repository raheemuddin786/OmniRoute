import test from "node:test";
import assert from "node:assert/strict";
import { compactOversizedMessages } from "../../../open-sse/handlers/chatCore/messageCompaction.ts";

function assertBidirectionalToolPairs(compacted: Array<Record<string, unknown>>) {
  const toolUseIds = new Set<string>();
  const toolResultIds = new Set<string>();
  const callIds = new Set<string>();
  const toolReplyIds = new Set<string>();

  for (const m of compacted) {
    if (Array.isArray(m.content)) {
      for (const b of m.content as Array<Record<string, unknown>>) {
        if (b.type === "tool_use" && typeof b.id === "string") toolUseIds.add(b.id);
        if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
          assert.ok(toolUseIds.has(b.tool_use_id), `Orphaned tool_result: ${b.tool_use_id}`);
          toolResultIds.add(b.tool_use_id);
        }
      }
    }
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls as Array<{ id?: string }>) {
        if (typeof tc.id === "string") callIds.add(tc.id);
      }
    }
    if (m.role === "tool" && typeof m.tool_call_id === "string") {
      assert.ok(callIds.has(m.tool_call_id), `Orphaned tool reply: ${m.tool_call_id}`);
      toolReplyIds.add(m.tool_call_id);
    }
  }

  for (const id of toolUseIds) {
    assert.ok(toolResultIds.has(id), `Unmatched tool_use: ${id}`);
  }
  for (const id of callIds) {
    assert.ok(toolReplyIds.has(id), `Unmatched tool_call: ${id}`);
  }
}

test("compaction cutIdx = i - 1 keeps assistant tool_use paired with user tool_result", () => {
  const msgs: Array<Record<string, unknown>> = [
    { role: "system", content: "sys" },
    { role: "user", content: "start" },
  ];
  for (let i = 0; i < 65; i++) {
    msgs.push({ role: "assistant", content: [{ type: "tool_use", id: `t_${i}` }] });
    msgs.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t_${i}` }] });
  }
  const compacted = compactOversizedMessages(msgs);
  assert.equal(compacted[1].role, "user");
  assert.deepEqual(compacted[compacted.length - 1], msgs[msgs.length - 1]);
  assertBidirectionalToolPairs(compacted);
});

test("compaction with no clean boundary in 20-message search does not orphan tool_result", () => {
  const msgs: Array<Record<string, unknown>> = [{ role: "system", content: "sys" }];
  for (let i = 0; i < 130; i++) {
    msgs.push({ role: i % 2 === 0 ? "user" : "assistant", content: `msg ${i}` });
  }
  const compacted = compactOversizedMessages(msgs);
  assert.ok(compacted.length > 0);
  assert.deepEqual(compacted[compacted.length - 1], msgs[msgs.length - 1]);
  assertBidirectionalToolPairs(compacted);
});

test("compaction preserves assistant tool_calls for long OpenAI role:tool loop crossing search window", () => {
  const msgs: Array<Record<string, unknown>> = [
    { role: "system", content: "sys" },
    { role: "user", content: "run tools" },
  ];
  const toolCalls = Array.from({ length: 125 }, (_, i) => ({
    id: `call_${i}`,
    type: "function",
    function: { name: "fn", arguments: "{}" },
  }));
  msgs.push({ role: "assistant", content: null, tool_calls: toolCalls });
  for (let i = 0; i < 125; i++) {
    msgs.push({ role: "tool", tool_call_id: `call_${i}`, content: `res_${i}` });
  }

  const compacted = compactOversizedMessages(msgs);
  assert.equal(compacted[1].role, "user");
  assert.deepEqual(compacted[compacted.length - 1], msgs[msgs.length - 1]);
  assertBidirectionalToolPairs(compacted);
});

test("compaction preserves assistant tool_use for long Anthropic tool_result loop crossing search window", () => {
  const msgs: Array<Record<string, unknown>> = [
    { role: "system", content: "sys" },
    { role: "user", content: "run tools" },
  ];
  const toolUses = Array.from({ length: 125 }, (_, i) => ({
    type: "tool_use",
    id: `tu_${i}`,
    name: "fn",
    input: {},
  }));
  msgs.push({ role: "assistant", content: toolUses });
  for (let i = 0; i < 125; i++) {
    msgs.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: `tu_${i}`, content: `res_${i}` }],
    });
  }

  const compacted = compactOversizedMessages(msgs);
  assert.equal(compacted[1].role, "user");
  assert.deepEqual(compacted[compacted.length - 1], msgs[msgs.length - 1]);
  assertBidirectionalToolPairs(compacted);
});
