import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ccrEngine } from "../../open-sse/services/compression/engines/ccr/index.ts";
import { sessionDedupEngine } from "../../open-sse/services/compression/engines/session-dedup/index.ts";
import { decomposeRequestIntoLedger } from "../../open-sse/services/spb/contextPartition.ts";

describe("CCR + session-dedup + SPB-IR regression guards", () => {
  const longText = Array.from(
    { length: 40 },
    (_, i) => `Line ${i}: hospital static site rule ${"x".repeat(40)}`
  ).join("\n");

  it("never compresses any user turn (including turn 1 goal) in CCR, while still compressing assistant history", () => {
    const body = {
      tools: [{ type: "function", function: { name: "omniroute_ccr_retrieve" } }],
      messages: [
        { role: "user", content: longText },
        { role: "assistant", content: longText },
        { role: "user", content: "turn 2" },
        { role: "assistant", content: "ok" },
        { role: "user", content: longText },
      ],
    };

    const res = ccrEngine.apply(body, { stepConfig: { enabled: true, minChars: 100 } });
    assert.equal(res.compressed, true);
    const msgs = (res.body as { messages: Array<{ role: string; content: string }> }).messages;

    const userMsgs = msgs.filter((m) => m.role === "user");
    assert.equal(userMsgs[0].content, longText);
    assert.equal(userMsgs[2].content, longText);
    const assistantMsgs = msgs.filter((m) => m.role === "assistant");
    assert.equal(assistantMsgs[0].content.includes("[CCR retrieve hash="), true);
  });

  it("never injects CCR protocol or compresses when caller has no retrieve tool (S1/S2)", () => {
    const body = {
      messages: [
        { role: "user", content: longText },
        { role: "assistant", content: "ok" },
        { role: "user", content: "follow-up" },
      ],
    };

    const res = ccrEngine.apply(body, { stepConfig: { enabled: true, minChars: 100 } });
    assert.equal(res.compressed, false);
    const msgs = (res.body as { messages: Array<{ role: string; content: string }> }).messages;
    assert.equal(
      msgs.some((m) => m.content.includes("[CCR protocol]")),
      false
    );
    assert.equal(msgs[0].content, longText);
  });

  it("never replaces assistant turns or the latest user turn with [dedup:ref] in session-dedup (S3/S4)", () => {
    const body = {
      messages: [
        { role: "user", content: longText },
        { role: "assistant", content: longText },
        { role: "user", content: longText },
      ],
    };

    const res = sessionDedupEngine.apply(body, {
      stepConfig: { enabled: true, minBlockChars: 80 },
    });
    const msgs = (res.body as { messages: Array<{ role: string; content: string }> }).messages;

    assert.equal(msgs[1].content.includes("[dedup:ref sha="), false);
    assert.equal(msgs[2].content.includes("[dedup:ref sha="), false);
  });

  it("infers no DATA/API/TEST items for a plain single-item question in SPB-IR (S5)", () => {
    const items = decomposeRequestIntoLedger("Remove booking UI from the hospital static site.");
    const layers = items.map((it) => it.layer);
    assert.equal(layers.includes("data"), false);
    assert.equal(layers.includes("api"), false);
    assert.equal(layers.includes("test"), false);
  });
});
