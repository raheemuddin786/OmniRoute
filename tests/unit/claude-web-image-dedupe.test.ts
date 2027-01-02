import test from "node:test";
import assert from "node:assert/strict";
import { extractClaudeWebBinaryImages } from "../../open-sse/executors/claude-web/attachments.ts";
import {
  prepareClaudeWebTurn,
  commitClaudeWebTurn,
} from "../../open-sse/executors/claude-web/session.ts";

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const baseInput = (messages: unknown[], sessionId = "sess-dedupe-1") => ({
  body: {
    model: "claude-sonnet-5",
    messages,
  },
  model: "claude-sonnet-5",
  credentials: {
    connectionId: "conn-1",
    providerSpecificData: { organizationId: "org-1" },
  },
  sessionId,
});

test("same image across 3 turns is uploaded only once in the same conversation", () => {
  const imgBlock = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: PNG_BASE64 },
  };

  // Turn 1: new conversation -> uploads 1 image
  const msg1 = [{ role: "user", content: [{ type: "text", text: "Turn 1" }, imgBlock] }];
  const turn1 = prepareClaudeWebTurn(baseInput(msg1, "sess-3turns"));
  assert.equal(turn1.binaryImages.length, 1);
  commitClaudeWebTurn(turn1, "Reply 1");

  // Turn 2: same conversation, same image in history -> 0 new uploads
  const msg2 = [
    ...msg1,
    { role: "assistant", content: "Reply 1" },
    { role: "user", content: [{ type: "text", text: "Turn 2" }] },
  ];
  const turn2 = prepareClaudeWebTurn(baseInput(msg2, "sess-3turns"));
  assert.equal(turn2.binaryImages.length, 0);
  commitClaudeWebTurn(turn2, "Reply 2");

  // Turn 3: same conversation, same image repeated -> 0 new uploads
  const msg3 = [
    ...msg2,
    { role: "assistant", content: "Reply 2" },
    { role: "user", content: [{ type: "text", text: "Turn 3" }, imgBlock] },
  ];
  const turn3 = prepareClaudeWebTurn(baseInput(msg3, "sess-3turns"));
  assert.equal(turn3.binaryImages.length, 0);
});

test("new conversation uploads the same image again", () => {
  const imgBlock = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: PNG_BASE64 },
  };
  const msg = [{ role: "user", content: [{ type: "text", text: "Hello" }, imgBlock] }];

  const turnA = prepareClaudeWebTurn(baseInput(msg, "sess-new-a"));
  assert.equal(turnA.binaryImages.length, 1);
  commitClaudeWebTurn(turnA, "Reply A");

  // Different session / new conversation
  const turnB = prepareClaudeWebTurn({
    ...baseInput(msg, "sess-new-b"),
    credentials: {
      connectionId: "conn-2",
      providerSpecificData: { organizationId: "org-2" },
    },
  });
  assert.equal(turnB.binaryImages.length, 1);
});

test("image only inside tool_result is extracted", () => {
  const messages = [
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_1",
          content: [
            { type: "text", text: "Tool output" },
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

test("image only in an earlier user turn is extracted when last user turn has only text", () => {
  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: "Earlier turn" },
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: PNG_BASE64 },
        },
      ],
    },
    { role: "assistant", content: "I see it." },
    { role: "user", content: [{ type: "text", text: "Follow-up question" }] },
  ];
  const images = extractClaudeWebBinaryImages(messages);
  assert.equal(images.length, 1);
  assert.equal(images[0].mediaType, "image/png");
});

test("two identical images in one turn give binaryImages length 1 and uploadedImageHashes length 1", () => {
  const imgBlock = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: PNG_BASE64 },
  };
  const messages = [
    {
      role: "user",
      content: [{ type: "text", text: "Compare these two" }, imgBlock, imgBlock],
    },
  ];
  const turn = prepareClaudeWebTurn(baseInput(messages, "sess-dup-same-turn"));
  assert.equal(turn.binaryImages.length, 1);
  assert.equal(turn.uploadedImageHashes.length, 1);
});
