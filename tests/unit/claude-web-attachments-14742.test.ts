import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { transformToClaude } from "../../open-sse/executors/claude-web/payload.ts";
import { uploadClaudeWebImage } from "../../open-sse/executors/claude-web/attachments.ts";
import type { TlsFetchResult } from "../../open-sse/services/tlsClientBase.ts";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

function makeTlsFetchResult(status: number, text: string): TlsFetchResult {
  return {
    status,
    headers: new Headers(),
    text,
    body: null,
  };
}

describe("Claude Web attachment forwarding (#14742)", () => {
  it("forwards a text file part as a claude.ai attachment", () => {
    const payload = transformToClaude(
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Please review this file" },
              {
                type: "file",
                file: {
                  filename: "notes.txt",
                  file_data: `data:text/plain;base64,${b64("hello world")}`,
                },
              },
            ],
          },
        ],
      },
      "claude-haiku-5-5"
    );
    assert.deepEqual(payload.attachments, [
      {
        file_name: "notes.txt",
        file_type: "text/plain",
        file_size: 11,
        extracted_content: "hello world",
      },
    ]);
  });

  it("forwards a text/* data URL carried in image_url", () => {
    const payload = transformToClaude(
      {
        messages: [
          {
            role: "user",
            content: [{ type: "image_url", image_url: { url: "data:text/markdown,%23%20hi" } }],
          },
        ],
      },
      "claude-haiku-5-5",
      {
        ...{
          operation: "completion",
          prompt: "p",
          timezone: "UTC",
          locale: "en-US",
          assistantMessageUuid: "a",
          isNewConversation: true,
        },
      } as never
    );
    assert.equal(payload.attachments.length, 1);
    assert.equal(
      (payload.attachments[0] as { extracted_content: string }).extracted_content,
      "# hi"
    );
  });

  it("keeps empty arrays for plain-text and binary-image turns", () => {
    const plain = transformToClaude(
      { messages: [{ role: "user", content: "hi" }] },
      "claude-haiku-5-5"
    );
    assert.deepEqual(plain.attachments, []);
    assert.deepEqual(plain.files, []);
    const img = transformToClaude(
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "see" },
              { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
            ],
          },
        ],
      },
      "claude-haiku-5-5"
    );
    assert.deepEqual(img.attachments, []);
  });

  it("uploads binary images to /api/{organizationId}/upload and surfaces 404 errors", async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    const fileUuid = await uploadClaudeWebImage({
      organizationId: "org-123",
      conversationId: "conv-456",
      image: {
        data: Buffer.from("png-bytes"),
        mediaType: "image/png",
        fileName: "test.png",
      },
      cookieHeader: "sessionKey=abc",
      headers: { "Content-Type": "application/json", "User-Agent": "test" },
      timeoutMs: 5000,
      fetchFn: async (url, init) => {
        calls.push({ url, method: init?.method });
        return makeTlsFetchResult(200, JSON.stringify({ file_uuid: "file-uuid-789" }));
      },
    });

    assert.equal(fileUuid, "file-uuid-789");
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].url,
      "https://claude.ai/api/organizations/org-123/conversations/conv-456/wiggle/upload-file"
    );
    assert.equal(calls[0].method, "POST");

    await assert.rejects(
      () =>
        uploadClaudeWebImage({
          organizationId: "org-123",
          conversationId: "conv-456",
          image: {
            data: Buffer.from("png-bytes"),
            mediaType: "image/png",
            fileName: "test.png",
          },
          cookieHeader: "sessionKey=abc",
          headers: {},
          timeoutMs: 5000,
          fetchFn: async () => makeTlsFetchResult(404, "Not Found"),
        }),
      /Claude Web image upload failed \(404\)/
    );
  });
});
