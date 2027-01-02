import test from "node:test";
import assert from "node:assert/strict";

import {
  extractClaudeWebBinaryImages,
  hashClaudeWebImage,
} from "../../open-sse/executors/claude-web/attachments.ts";
import { buildRecoveryPrompt } from "../../open-sse/executors/claude-web/session.ts";

const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test("(a) user turn followed by trailing system message extracts images and keeps image marker", () => {
  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: "Describe this image" },
        {
          type: "image_url",
          image_url: { url: `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}` },
        },
      ],
    },
    {
      role: "system",
      content: "Trailing system instruction",
    },
  ];

  const images = extractClaudeWebBinaryImages(messages);
  assert.equal(images.length, 1);
  const deduped = extractClaudeWebBinaryImages(messages, new Set([hashClaudeWebImage(images[0])]));
  assert.equal(deduped.length, 0);
  assert.equal(images[0].mediaType, "image/png");

  const recovery = buildRecoveryPrompt([
    { role: "user", content: "Describe this\n[image attached: a.png]" },
    { role: "system", content: "Trailing instruction" },
  ]);
  assert.match(recovery, /\[image attached: a\.png\]/);
  assert.doesNotMatch(recovery, /\[earlier image, not available\]/);
});

test("(b) image in older user turn followed by newer text-only user turn is not extracted and is marked earlier", () => {
  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: "First turn with image" },
        {
          type: "image_url",
          image_url: { url: `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}` },
        },
      ],
    },
    { role: "assistant", content: "I see the image." },
    { role: "user", content: "Follow-up text-only question" },
  ];

  const images = extractClaudeWebBinaryImages(messages);
  assert.equal(images.length, 1);
  const deduped = extractClaudeWebBinaryImages(messages, new Set([hashClaudeWebImage(images[0])]));
  assert.equal(deduped.length, 0);

  const recovery = buildRecoveryPrompt([
    { role: "user", content: "First turn with image\n[image attached: image/png]" },
    { role: "assistant", content: "I see the image." },
    { role: "user", content: "Follow-up text-only question" },
  ]);
  assert.doesNotMatch(recovery, /\[earlier image, not available\]/);
  assert.match(recovery, /\[image attached: image\/png\]/);
});

test("(c) user message last preserves existing extraction and recovery behavior", () => {
  const messages = [
    { role: "system", content: "System prompt" },
    {
      role: "user",
      content: [
        { type: "text", text: "Check this" },
        {
          type: "image_url",
          image_url: { url: `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}` },
        },
      ],
    },
  ];

  const images = extractClaudeWebBinaryImages(messages);
  assert.equal(images.length, 1);
  const deduped = extractClaudeWebBinaryImages(messages, new Set([hashClaudeWebImage(images[0])]));
  assert.equal(deduped.length, 0);

  const recovery = buildRecoveryPrompt([
    { role: "system", content: "System prompt" },
    { role: "user", content: "Check this\n[image attached: image/png]" },
  ]);
  assert.match(recovery, /\[image attached: image\/png\]/);
  assert.doesNotMatch(recovery, /\[earlier image, not available\]/);
});

test("(d) ~170 messages with trailing system message extracts current-turn image and preserves marker", () => {
  const messages: Array<Record<string, unknown>> = [{ role: "system", content: "Initial system" }];
  const recoveryMessages: Array<{ role: string; content: string }> = [
    { role: "system", content: "Initial system" },
  ];

  for (let i = 0; i < 84; i++) {
    messages.push({ role: "user", content: `Turn ${i}` });
    messages.push({ role: "assistant", content: `Reply ${i}` });
    recoveryMessages.push({ role: "user", content: `Turn ${i}` });
    recoveryMessages.push({ role: "assistant", content: `Reply ${i}` });
  }

  messages.push({
    role: "user",
    content: [
      { type: "text", text: "Final user turn with image" },
      {
        type: "image_url",
        image_url: { url: `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}` },
      },
    ],
  });
  messages.push({ role: "system", content: "Trailing system" });

  recoveryMessages.push({
    role: "user",
    content: "Final user turn with image\n[image attached: image/png]",
  });
  recoveryMessages.push({ role: "system", content: "Trailing system" });

  assert.equal(messages.length, 171);

  const images = extractClaudeWebBinaryImages(messages);
  assert.equal(images.length, 1);
  const deduped = extractClaudeWebBinaryImages(messages, new Set([hashClaudeWebImage(images[0])]));
  assert.equal(deduped.length, 0);

  const recovery = buildRecoveryPrompt(recoveryMessages);
  assert.match(recovery, /\[image attached: image\/png\]/);
  assert.doesNotMatch(recovery, /\[earlier image, not available\]/);
});
