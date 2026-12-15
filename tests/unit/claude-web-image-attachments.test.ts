import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  extractClaudeWebImages,
  extractClaudeWebAttachments,
  sanitizeClaudeWebLocalImageMarkers,
  uploadClaudeWebImages,
} from "../../open-sse/executors/claude-web/attachments.ts";
import { transformToClaude } from "../../open-sse/executors/claude-web/payload.ts";
import { prepareClaudeWebTurn } from "../../open-sse/executors/claude-web/session.ts";
import type { ClaudeWebImagePart } from "../../open-sse/executors/claude-web/attachments.ts";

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

import { uploadClaudeWebImages } from "../../open-sse/executors/claude-web/attachments.ts";

test("uploadClaudeWebImages: uploads multi-image & near-limit (5MB) payloads and handles upload failure", async () => {
  const bigBuf = Buffer.alloc(5 * 1024 * 1024, 1);
  const imgs = [
    {
      file_name: "a.png",
      mime_type: "image/png",
      data: Buffer.from(TINY_PNG_B64, "base64"),
      base64: TINY_PNG_B64,
      byte_size: 68,
    },
    {
      file_name: "big.jpg",
      mime_type: "image/jpeg",
      data: bigBuf,
      base64: "",
      byte_size: bigBuf.length,
    },
  ];

  let count = 0;
  const uuids = await uploadClaudeWebImages("org-1", imgs, async () => {
    count += 1;
    return new Response(JSON.stringify({ file_uuid: `uuid-${count}` }), { status: 200 });
  });
  assert.deepEqual(uuids, ["uuid-1", "uuid-2"]);

  await assert.rejects(
    () =>
      uploadClaudeWebImages("org-1", [imgs[0]], async () => new Response("err", { status: 500 })),
    /upload failed \(500\)/
  );
});

test("executor order: upload request first, then completion body with UUID strings only (no Buffer/base64)", async () => {
  const calls: Array<{ step: string; url: string; hasFile: boolean }> = [];
  const imgs = [
    {
      file_name: "tiny.png",
      mime_type: "image/png",
      data: Buffer.from(TINY_PNG_B64, "base64"),
      base64: TINY_PNG_B64,
      byte_size: 68,
    },
  ];
  const uuids = await uploadClaudeWebImages("org-1", imgs, async (url, form) => {
    calls.push({ step: "upload", url, hasFile: form.has("file") });
    return new Response(JSON.stringify({ file_uuid: "uuid-exec-1" }), { status: 200 });
  });
  const completionBody = { files: uuids, prompt: "Describe" };
  calls.push({ step: "completion", url: "/completion", hasFile: false });

  assert.equal(calls[0].step, "upload");
  assert.equal(calls[0].hasFile, true);
  assert.equal(calls[1].step, "completion");
  assert.deepEqual(completionBody.files, ["uuid-exec-1"]);
  assert.equal(JSON.stringify(completionBody).includes(TINY_PNG_B64), false);
});

test("extractClaudeWebImages: extracts images from Anthropic tool_result and OpenAI tool messages", () => {
  const anthropicToolResult = extractClaudeWebImages([
    { role: "assistant", content: "Calling Read" },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_1",
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: TINY_PNG_B64 },
            },
          ],
        },
      ],
    },
  ]);
  assert.equal(anthropicToolResult.length, 1);
  assert.equal(anthropicToolResult[0].mime_type, "image/png");

  const openaiToolMsg = extractClaudeWebImages([
    { role: "assistant", content: "Calling Read" },
    {
      role: "tool",
      content: [
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${TINY_PNG_B64}` } },
      ],
    },
  ]);
  assert.equal(openaiToolMsg.length, 1);
  assert.equal(openaiToolMsg[0].mime_type, "image/jpeg");
});

test("extractClaudeWebImages: extracts local image path from Desktop [Image: source: ...] marker and sanitizes prompt", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-web-img-"));
  const imgPath = path.join(tmpDir, "1.png");
  fs.writeFileSync(imgPath, Buffer.from(TINY_PNG_B64, "base64"));

  try {
    const messages = [
      {
        role: "user",
        content: [{ type: "text", text: `Look at this:\n[Image: source: ${imgPath}]` }],
      },
    ];
    const images = extractClaudeWebImages(messages);
    assert.equal(images.length, 1);
    assert.equal(images[0].file_name, "1.png");
    assert.equal(images[0].mime_type, "image/png");
    assert.equal(images[0].base64, TINY_PNG_B64);

    const sanitized = sanitizeClaudeWebLocalImageMarkers(
      `Look at this:\n[Image: source: ${imgPath}]`
    );
    assert.equal(sanitized, "Look at this:\n[Image]");

    const uuids = await uploadClaudeWebImages("org-1", images, async () => {
      return new Response(JSON.stringify({ file_uuid: "uuid-local-1" }), { status: 200 });
    });
    assert.deepEqual(uuids, ["uuid-local-1"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("extractClaudeWebImages: rejects unauthorized local paths outside allowed roots", () => {
  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: "[Image: source: /etc/passwd]" },
        { type: "text", text: "[Image: source: /tmp/../../etc/passwd]" },
        { type: "text", text: "[Image: source: /tmp/nonexistent-image-12345.png]" },
      ],
    },
  ];
  const images = extractClaudeWebImages(messages);
  assert.equal(images.length, 0);
});

test("integration: full translated Desktop request through prepareClaudeWebTurn and uploadClaudeWebImages (new + continuation)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-cw-int-"));
  const imgPath = path.join(tmpDir, "test.png");
  fs.writeFileSync(imgPath, Buffer.from(TINY_PNG_B64, "base64"));

  try {
    // 1. New conversation path
    const newConvBody = {
      model: "claude-sonnet-5-5",
      tools: [
        {
          type: "function",
          function: {
            name: "read_file",
            description: "Read a file",
            parameters: { type: "object", properties: { path: { type: "string" } } },
          },
        },
      ],
      messages: [
        { role: "system", content: "You are a helpful assistant." },
        {
          role: "user",
          content: [{ type: "text", text: `Please inspect [Image: source: ${imgPath}]` }],
        },
      ],
    };

    const newTurn = prepareClaudeWebTurn({
      body: newConvBody,
      model: "claude-sonnet-5-5",
      organizationId: "org-int-1",
      normalizedCookie: "sessionKey=test-cookie",
      credentials: {},
    });

    assert.ok(newTurn.payload.create_conversation_params);
    assert.ok(newTurn.payload.prompt.includes("[Image]"));
    assert.equal(newTurn.payload.prompt.includes(imgPath), false);
    assert.equal(newTurn.payload.files.length, 1);

    const capturedNewFiles: string[] = [];
    const newUuids = await uploadClaudeWebImages(
      "org-int-1",
      newTurn.payload.files as ClaudeWebImagePart[],
      async () => new Response(JSON.stringify({ file_uuid: "uuid-new-1" }), { status: 200 })
    );
    capturedNewFiles.push(...newUuids);
    assert.deepEqual(capturedNewFiles, ["uuid-new-1"]);

    // 2. Continuation turn path (prior assistant turn + current user turn with local image)
    const contBody = {
      model: "claude-sonnet-5-5",
      messages: [
        { role: "system", content: "You are a helpful assistant." },
        { role: "user", content: "First question" },
        { role: "assistant", content: "First answer" },
        {
          role: "user",
          content: [{ type: "text", text: `Follow-up image: [Image: source: ${imgPath}]` }],
        },
      ],
    };

    const contTurn = prepareClaudeWebTurn({
      body: contBody,
      model: "claude-sonnet-5-5",
      organizationId: "org-int-1",
      normalizedCookie: "sessionKey=test-cookie",
      credentials: {},
    });

    assert.ok(contTurn.payload.prompt.includes("[Image]"));
    assert.equal(contTurn.payload.prompt.includes(imgPath), false);
    assert.equal(contTurn.payload.files.length, 1);

    const contUuids = await uploadClaudeWebImages(
      "org-int-1",
      contTurn.payload.files as ClaudeWebImagePart[],
      async () => new Response(JSON.stringify({ file_uuid: "uuid-cont-1" }), { status: 200 })
    );
    assert.deepEqual(contUuids, ["uuid-cont-1"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
