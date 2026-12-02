import test from "node:test";
import assert from "node:assert/strict";
import {
  isTextOnlyChatTransport,
  isVisionModelId,
} from "../../src/shared/constants/visionModels.ts";

test("visionModels: claude-web/claude-sonnet-5-5 is vision-capable and not blacklisted as text-only", () => {
  assert.equal(isTextOnlyChatTransport("claude-web/claude-sonnet-5-5"), false);
  assert.equal(isVisionModelId("claude-web/claude-sonnet-5-5"), true);
  assert.equal(isTextOnlyChatTransport("cloudflare-playground/llama"), true);
  assert.equal(isVisionModelId("cloudflare-playground/llama"), false);
});

import { isNonChatModalityModel } from "../../src/shared/constants/visionModels.ts";

test("visionModels: identifies registered embedding and reranker models as non-chat modalities, not arbitrary chat names", () => {
  assert.equal(isNonChatModalityModel("lc-aieng/BAAI/bge-reranker-v2-m3"), true);
  assert.equal(isNonChatModalityModel("BAAI/bge-reranker-v2-m3"), true);
  assert.equal(isNonChatModalityModel("my-chat-embed-assistant"), false);
  assert.equal(isNonChatModalityModel("claude-web/claude-sonnet-5-5"), false);
});

test("P3: claude-opus-5, claude-sonnet-5, and claude-haiku-5 are recognized as vision-capable", () => {
  assert.equal(isVisionModelId("claude-opus-5"), true);
  assert.equal(isVisionModelId("claude-sonnet-5"), true);
  assert.equal(isVisionModelId("claude-haiku-5"), true);
});

test("P4: VisionBridgeGuardrail.preCall skips non-chat modality models (embedding/reranker)", async () => {
  const { VisionBridgeGuardrail } = await import("../../src/lib/guardrails/visionBridge.ts");
  const guardrail = new VisionBridgeGuardrail();
  const res = await guardrail.preCall(
    {
      model: "lc-aieng/BAAI/bge-reranker-v2-m3",
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }],
        },
      ],
    },
    {} as Parameters<typeof guardrail.preCall>[1]
  );
  assert.equal(res, undefined);
});

test("P2: VisionBridgeGuardrail.preCall emits meta.gatewayWarning when an image is stubbed", async () => {
  const { VisionBridgeGuardrail } = await import("../../src/lib/guardrails/visionBridge.ts");
  const guardrail = new VisionBridgeGuardrail({
    resolveComboVisionDecision: async () => "no-vision",
  });
  const res = await guardrail.preCall(
    {
      model: "cloudflare-playground/llama",
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }],
        },
      ],
    },
    {} as Parameters<typeof guardrail.preCall>[1]
  );
  assert.ok(res);
  assert.equal((res.meta as Record<string, unknown>)?.stubbedImageCount, 1);
  assert.match(
    String((res.meta as Record<string, unknown>)?.gatewayWarning ?? ""),
    /unavailable placeholder/i
  );
});

test("P4-safe: normal chat model with image and chat model containing 'embed' still reach the bridge", async () => {
  const { VisionBridgeGuardrail } = await import("../../src/lib/guardrails/visionBridge.ts");
  const guardrail = new VisionBridgeGuardrail({
    resolveComboVisionDecision: async () => "skip",
  });
  const res = await guardrail.preCall(
    {
      model: "claude-web/claude-sonnet-5-5",
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }],
        },
      ],
    },
    {} as Parameters<typeof guardrail.preCall>[1]
  );
  // Vision-capable claude-5 model passes images untouched ({ block: false })
  assert.deepEqual(res, { block: false });
  assert.equal(isNonChatModalityModel("my-chat-embed-assistant"), false);
});
