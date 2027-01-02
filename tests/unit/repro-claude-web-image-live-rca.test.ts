import test from "node:test";
import assert from "node:assert/strict";
import { extractClaudeWebBinaryImages } from "../../open-sse/executors/claude-web/attachments.ts";
import { claude_webProvider } from "../../open-sse/config/providers/registry/claude/web/index.ts";
import * as combosDb from "../../src/lib/db/combos.ts";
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

test("H2 repro (real resolver): combo pre-call without injected resolver keeps image blocks, then per-target step preserves binary image for claude-web models and describes for non-vision target", async () => {
  const comboName = `smart-orchestrate-${Date.now()}`;
  await combosDb.createCombo({
    name: comboName,
    models: [
      { provider: "claude-web", model: "claude-sonnet-5" },
      { provider: "deepseek", model: "deepseek-chat" },
    ],
  });

  // NO injected resolveComboVisionDecision or checkModelHasComboMapping:
  // exercises the real usesRealComboResolver + getComboVisionBridgeDecision path.
  const guardrail = new VisionBridgeGuardrail({
    enabled: true,
    deps: {
      getSettings: async () => ({
        visionBridgeEnabled: true,
        visionBridgeMode: "describe",
        visionBridgeModel: "openai/gpt-4o",
      }),
      hasUsableCredentials: async () => true,
      callVisionModel: async () => "A screenshot of a terminal.",
    },
  });

  const body = {
    model: comboName,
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
    model: comboName,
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

  // 2. Per-target step for every real claude-web model id keeps the binary image with mediaType
  for (const entry of claude_webProvider.models) {
    const claudeWebBody = await guardrail.processComboTarget(
      payloadAfterPreCall,
      `claude-web/${entry.id}`
    );
    const claudeWebImages = extractClaudeWebBinaryImages(claudeWebBody.messages as unknown[]);
    assert.equal(
      claudeWebImages.length,
      1,
      `Expected claude-web/${entry.id} to keep 1 binary image, got ${claudeWebImages.length}`
    );
    assert.equal(claudeWebImages[0].mediaType, "image/png");
  }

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
