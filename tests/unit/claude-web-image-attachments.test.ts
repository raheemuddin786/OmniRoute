import test from "node:test";
import assert from "node:assert/strict";
import { extractClaudeWebImages, extractClaudeWebAttachments } from "../../open-sse/executors/claude-web/attachments.ts";
import { transformToClaude } from "../../open-sse/executors/claude-web/payload.ts";

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("extractClaudeWebImages: extracts OpenAI image_url, Anthropic image, and input_image across MIME types", () => {
  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: "Check these images" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${TINY_PNG_B64}` } },
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: TINY_PNG_B64 } },
        { type: "input_image", image_url: `data:image/webp;base64,${TINY_PNG_B64}` },
        { type: "image_url", image_url: { url: `data:image/gif;base64,${TINY_PNG_B64}` } },
      ],
    },
  ];
  const images = extractClaudeWebImages(messages);
  assert.equal(images.length, 4);
  assert.deepEqual(
    images.map((i) => i.mime_type),
    ["image/png", "image/jpeg", "image/webp", "image/gif"]
  );
  assert.ok(images.every((i) => i.byte_size > 0));
});

test("transformToClaude: populates files for image messages and leaves text-only unchanged", () => {
  const withImage = transformToClaude(
    {
      model: "claude-sonnet-5-5",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Describe" },
            { type: "image_url", image_url: { url: `data:image/png;base64,${TINY_PNG_B64}` } },
          ],
        },
      ],
    },
    "claude-sonnet-5-5"
  );
  assert.equal(withImage.files.length, 1);

  const textOnly = transformToClaude(
    {
      model: "claude-sonnet-5-5",
      messages: [{ role: "user", content: "Hello" }],
    },
    "claude-sonnet-5-5"
  );
  assert.equal(textOnly.files.length, 0);
  assert.equal(extractClaudeWebAttachments([{ role: "user", content: "Hello" }]).length, 0);
});
