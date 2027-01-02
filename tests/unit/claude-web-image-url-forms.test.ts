import test from "node:test";
import assert from "node:assert/strict";

import { extractClaudeWebBinaryImages } from "../../open-sse/executors/claude-web/attachments.ts";

const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test("extracts binary image from plain-string image_url", () => {
  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: "Describe this image" },
        {
          type: "image_url",
          image_url: `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}`,
        },
      ],
    },
  ];

  const images = extractClaudeWebBinaryImages(messages);
  assert.equal(images.length, 1);
  assert.equal(images[0].mediaType, "image/png");
});

test("extracts binary image from input_image with string image_url", () => {
  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: "Describe this image" },
        {
          type: "input_image",
          image_url: `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}`,
        },
      ],
    },
  ];

  const images = extractClaudeWebBinaryImages(messages);
  assert.equal(images.length, 1);
  assert.equal(images[0].mediaType, "image/png");
});

test("extracts binary image from input_image with object image_url", () => {
  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: "Describe this image" },
        {
          type: "input_image",
          image_url: { url: `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}` },
        },
      ],
    },
  ];

  const images = extractClaudeWebBinaryImages(messages);
  assert.equal(images.length, 1);
  assert.equal(images[0].mediaType, "image/png");
});

test("ignores non-data string image_url and yields 0 images", () => {
  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: "Describe this image" },
        {
          type: "image_url",
          image_url: "https://example.com/image.png",
        },
      ],
    },
  ];

  const images = extractClaudeWebBinaryImages(messages);
  assert.equal(images.length, 0);
});
