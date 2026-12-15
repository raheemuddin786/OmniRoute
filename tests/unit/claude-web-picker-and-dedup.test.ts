import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  extractClaudeWebAttachments,
  extractClaudeWebImages,
} from "../../open-sse/executors/claude-web/attachments.ts";
import { prepareClaudeWebTurn } from "../../open-sse/executors/claude-web/session.ts";
import { sessionDedupEngine } from "../../open-sse/services/compression/engines/session-dedup/index.ts";

describe("claude-web picker attachments & session-dedup resolution", () => {
  it("extracts Anthropic document (base64 PDF) and non-image file blocks for upload", () => {
    const pdfBase64 = Buffer.from("%PDF-1.4\nhello\n").toString("base64");
    const messages = [
      {
        role: "user",
        content: [
          { type: "text", text: "Please read this PDF" },
          {
            type: "document",
            title: "report.pdf",
            source: {
              type: "base64",
              media_type: "application/pdf",
              data: pdfBase64,
            },
          },
          {
            type: "file",
            file: {
              filename: "notes.pdf",
              file_data: `data:application/pdf;base64,${pdfBase64}`,
            },
          },
        ],
      },
    ];

    const files = extractClaudeWebImages(messages);
    assert.equal(files.length, 2);
    assert.equal(files[0].file_name, "report.pdf");
    assert.equal(files[0].mime_type, "application/pdf");
    assert.equal(files[1].file_name, "notes.pdf");
    assert.equal(files[1].mime_type, "application/pdf");
  });

  it("extracts Anthropic document (text) blocks as inline text attachments", () => {
    const messages = [
      {
        role: "user",
        content: [
          {
            type: "document",
            title: "spec.txt",
            source: {
              type: "text",
              media_type: "text/plain",
              data: "Hello from text document",
            },
          },
        ],
      },
    ];

    const attachments = extractClaudeWebAttachments(messages);
    assert.equal(attachments.length, 1);
    assert.equal(attachments[0].file_name, "spec.txt");
    assert.equal(attachments[0].file_type, "text/plain");
    assert.equal(attachments[0].extracted_content, "Hello from text document");
  });

  it("resolves [dedup:ref sha=...] markers before building fresh-session recovery prompt", () => {
    const repeatedBlock =
      "Line 1: important context\nLine 2: more details\nLine 3: end of block\nLine 4: extra padding to exceed 80 chars";
    const body = {
      model: "claude-sonnet-4-6",
      messages: [
        { role: "user", content: `First:\n${repeatedBlock}` },
        { role: "assistant", content: "Got it." },
        { role: "user", content: `Second:\n${repeatedBlock}` },
        { role: "assistant", content: "Understood." },
        { role: "user", content: "Now summarize." },
      ],
    };

    const compressed = sessionDedupEngine.apply(body, { stepConfig: { minBlockChars: 80 } });
    assert.equal(compressed.compressed, true);
    assert.ok(compressed.body.__sessionDedupMap__ instanceof Map);
    assert.equal(JSON.stringify(compressed.body).includes("__sessionDedupMap__"), false);

    const turn = prepareClaudeWebTurn({
      body: compressed.body,
      model: "claude-sonnet-4-6",
      credentials: { apiKey: "sk-ant-sid01-test" },
      organizationId: "org-test",
      normalizedCookie: "sessionKey=sk-ant-sid01-test",
    });

    assert.equal(turn.payload.prompt.includes("[dedup:ref"), false);
    assert.equal(turn.payload.prompt.includes("Line 1: important context"), true);
  });
});
