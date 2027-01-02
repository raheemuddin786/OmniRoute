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

test("H2 repro: vision-bridge pre-call on bare combo smart-orchestrate strips image blocks before claude-web", async () => {
  const guardrail = new VisionBridgeGuardrail({
    enabled: true,
    getSettings: async () => ({
      visionBridgeEnabled: true,
      visionBridgeMode: "describe",
      visionBridgeModel: "openai/gpt-4o",
    }),
    resolveComboVisionDecision: async () => "not-combo",
    checkModelHasComboMapping: async () => false,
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

  const result = await guardrail.preCall(body, {
    model: "smart-orchestrate",
    endpoint: "/v1/messages",
    method: "POST",
    headers: new Headers(),
    stream: false,
  });

  assert.equal(result.block, false);
  const modifiedMessages =
    (result.modifiedPayload as { messages: unknown[] })?.messages ?? body.messages;
  const imagesAfterBridge = extractClaudeWebBinaryImages(modifiedMessages);

  // Current behavior: vision-bridge replaces the image block with text, so claude-web gets 0 images.
  assert.equal(
    imagesAfterBridge.length,
    1,
    `Expected 1 image for claude-web after vision-bridge, got ${imagesAfterBridge.length} (H2 confirmed: vision-bridge stripped image blocks)`
  );
});
