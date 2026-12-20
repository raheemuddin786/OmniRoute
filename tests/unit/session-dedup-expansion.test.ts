import test from "node:test";
import assert from "node:assert/strict";
import {
  expandSessionDedupMarkers,
  sessionDedupEngine,
} from "../../open-sse/services/compression/engines/session-dedup/index.ts";

test("expandSessionDedupMarkers leaves no [dedup:ref in outgoing body even when target was trimmed", () => {
  const dedupMap = new Map<string, string>([["deadbeef", "restored block content"]]);
  const messages = [
    { role: "user", content: "Here is [dedup:ref sha=deadbeef]" },
    { role: "assistant", content: "And missing [dedup:ref sha=cafebabe]" },
  ];

  const expanded = expandSessionDedupMarkers(messages, dedupMap);
  const serialized = JSON.stringify(expanded);
  assert.ok(!serialized.includes("[dedup:ref"), "outgoing body must never contain [dedup:ref");
  assert.ok(serialized.includes("restored block content"));
  assert.ok(serialized.includes("[earlier content omitted: sha=cafebabe]"));
});

test("sessionDedupEngine skips non-claude-web providers and runs for claude-web", () => {
  const block = "line1\nline2\nline3\nline4\n" + "x".repeat(90);
  const body = {
    messages: [
      { role: "user", content: block },
      { role: "assistant", content: "ok" },
      { role: "user", content: block },
      { role: "assistant", content: "ok" },
      { role: "user", content: "latest" },
    ],
  };

  const skipped = sessionDedupEngine.compress(body, { provider: "openai-compatible-chat-x" });
  assert.equal(skipped.compressed, false);

  const claudeWeb = sessionDedupEngine.compress(body, { provider: "claude-web" });
  assert.equal(typeof claudeWeb.compressed, "boolean");
});
