import test from "node:test";
import assert from "node:assert/strict";
import { extractClaudeWebBinaryImages } from "../../open-sse/executors/claude-web/attachments.ts";
import { VisionBridgeGuardrail } from "../../src/lib/guardrails/visionBridge.ts";

// 1x1 transparent PNG base64
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

test("H1 repro: image in earlier user turn is missed when last user turn has only tool_result", () => {
  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: "Look at /private/tmp/claude-501/images/3.png" },
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: PNG_BASE64 },
        },
      ],
    },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "a.ts" } }],
    },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "file contents" }],
    },
  ];

  const images = extractClaudeWebBinaryImages(messages);
  // Current behavior: returns 0 because only lastUserIndex (2) is inspected.
  // Expected for live claude-web session: should still find the earlier image or fail reproduction.
  assert.equal(
    images.length,
    1,
    `Expected 1 image from earlier user turn, got ${images.length} (H1 confirmed: last-user-only extraction drops earlier-turn images)`
  );
});

test("H3 check: image nested inside tool_result.content in last user turn IS extracted", () => {
  const messages = [
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_1",
          content: [
            { type: "text", text: "Screenshot from /private/tmp/claude-501/images/4.png" },
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: PNG_BASE64 },
            },
          ],
        },
      ],
    },
  ];

  const images = extractClaudeWebBinaryImages(messages);
  assert.equal(images.length, 1);
  assert.equal(images[0].mediaType, "image/png");
});

test("H2 repro: combo pre-call keeps image blocks, then per-target step preserves binary image for claude-web and describes for non-vision target", async () => {
  const guardrail = new VisionBridgeGuardrail({
    enabled: true,
    getSettings: async () => ({
      visionBridgeEnabled: true,
      visionBridgeMode: "describe",
      visionBridgeModel: "openai/gpt-4o",
    }),
    resolveComboVisionDecision: async () => "skip",
    checkModelHasComboMapping: async () => true,
    hasUsableCredentials: async () => true,
    callVision: async () => "A screenshot of a terminal.",
  });

  const body = {
    model: "smart-orchestrate",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Check /private/tmp/claude-501/images/3.png" },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: PNG_BASE64 },
          },
        ],
      },
    ],
  };

  const preCallResult = await guardrail.preCall(body, {
    model: "smart-orchestrate",
    endpoint: "/v1/messages",
    method: "POST",
    headers: new Headers(),
    stream: false,
  });

  assert.equal(preCallResult.block, false);
  const payloadAfterPreCall = (preCallResult.modifiedPayload as Record<string, unknown>) ?? body;

  // 1. Pre-call for a combo must keep the original image blocks
  const imagesAfterPreCall = extractClaudeWebBinaryImages(
    payloadAfterPreCall.messages as unknown[]
  );
  assert.equal(
    imagesAfterPreCall.length,
    1,
    `Expected 1 image after combo pre-call, got ${imagesAfterPreCall.length}`
  );

  // 2. Per-target step for a vision-capable target (claude-web) keeps the binary image with mediaType
  const claudeWebBody = await guardrail.processComboTarget(
    payloadAfterPreCall,
    "claude-web/claude-sonnet-4-6"
  );
  const claudeWebImages = extractClaudeWebBinaryImages(claudeWebBody.messages as unknown[]);
  assert.equal(claudeWebImages.length, 1);
  assert.equal(claudeWebImages[0].mediaType, "image/png");

  // 3. Per-target step for a non-vision target replaces image with text description and no image block
  const nonVisionBody = await guardrail.processComboTarget(
    payloadAfterPreCall,
    "deepseek/deepseek-chat"
  );
  const nonVisionImages = extractClaudeWebBinaryImages(nonVisionBody.messages as unknown[]);
  assert.equal(nonVisionImages.length, 0);
  const nonVisionText = JSON.stringify(nonVisionBody.messages);
  assert.ok(
    nonVisionText.includes("A screenshot of a terminal."),
    "Expected non-vision target to receive text description"
  );
});
