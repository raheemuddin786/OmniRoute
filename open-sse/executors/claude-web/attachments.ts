/**
 * Claude Web attachment & binary image extraction (#14742).
 *
 * Text-bearing parts are forwarded inline in `attachments`; binary images
 * (base64 `image` / `image_url` blocks, including nested `tool_result.content`)
 * are uploaded via `/api/{organizationId}/upload` and referenced in `files`.
 */

import { randomUUID, createHash } from "crypto";
import { tlsFetchClaude } from "../../services/claudeTlsClient.ts";

export interface ClaudeWebAttachment {
  file_name: string;
  file_type: string;
  file_size: number;
  extracted_content: string;
}

export interface ClaudeWebBinaryImage {
  data: Buffer;
  mediaType: string;
  fileName: string;
}

const DATA_URL_RE = /^data:([^;,]+)((?:;[^;,]+)*),(.*)$/s;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTextMime(mime: string): boolean {
  return (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/x-yaml"
  );
}

function decodeTextDataUrl(url: string): { mime: string; text: string } | null {
  const match = DATA_URL_RE.exec(url);
  if (!match) return null;
  const mime = match[1].toLowerCase();
  if (!isTextMime(mime)) return null;
  try {
    const text = /;base64/i.test(match[2])
      ? Buffer.from(match[3], "base64").toString("utf8")
      : decodeURIComponent(match[3]);
    return { mime, text };
  } catch {
    return null;
  }
}

function partDataUrl(part: Record<string, unknown>): { url: string; name: string } | null {
  if (part.type === "file" && isRecord(part.file)) {
    const data = part.file.file_data;
    if (typeof data !== "string") return null;
    const name = typeof part.file.filename === "string" ? part.file.filename : "";
    return { url: data, name };
  }
  if (part.type === "image_url" && isRecord(part.image_url)) {
    const url = part.image_url.url;
    return typeof url === "string" ? { url, name: "" } : null;
  }
  return null;
}

function partToAttachment(part: unknown, index: number): ClaudeWebAttachment | null {
  if (!isRecord(part)) return null;
  const source = partDataUrl(part);
  if (!source) return null;
  const decoded = decodeTextDataUrl(source.url);
  if (!decoded) return null;
  return {
    file_name: source.name || `attachment-${index + 1}.txt`,
    file_type: decoded.mime,
    file_size: Buffer.byteLength(decoded.text, "utf8"),
    extracted_content: decoded.text,
  };
}

/** Collect text attachments from the latest user message of an OpenAI-shape body. */
export function extractClaudeWebAttachments(messages: unknown[]): ClaudeWebAttachment[] {
  let content: unknown;
  for (const candidate of messages) {
    if (isRecord(candidate) && candidate.role === "user") content = candidate.content;
  }
  if (!Array.isArray(content)) return [];
  const out: ClaudeWebAttachment[] = [];
  content.forEach((part, i) => {
    const attachment = partToAttachment(part, i);
    if (attachment) out.push(attachment);
  });
  return out;
}

function extractImageFromBlock(part: unknown, index: number): ClaudeWebBinaryImage[] {
  if (!isRecord(part)) return [];
  if (part.type === "tool_result" && Array.isArray(part.content)) {
    const nested: ClaudeWebBinaryImage[] = [];
    for (const item of part.content) {
      nested.push(...extractImageFromBlock(item, index + nested.length));
    }
    return nested;
  }
  if (part.type === "image" && isRecord(part.source) && part.source.type === "base64") {
    const data = part.source.data;
    const mediaType =
      typeof part.source.media_type === "string" ? part.source.media_type : "image/png";
    if (typeof data === "string" && data.trim()) {
      const buf = Buffer.from(data, "base64");
      if (buf.length === 0) return [];
      const ext = (mediaType.split("/")[1] || "png").replace(/[^a-z0-9]/gi, "") || "png";
      return [
        {
          data: buf,
          mediaType,
          fileName: `image-${index + 1}.${ext}`,
        },
      ];
    }
  }
  if (part.type === "image_url" || part.type === "input_image") {
    const url =
      typeof part.image_url === "string"
        ? part.image_url
        : isRecord(part.image_url)
          ? part.image_url.url
          : undefined;
    if (typeof url === "string") {
      const match = DATA_URL_RE.exec(url);
      if (match && match[1].toLowerCase().startsWith("image/") && /;base64/i.test(match[2])) {
        const buf = Buffer.from(match[3], "base64");
        if (buf.length === 0) return [];
        const mediaType = match[1].toLowerCase();
        const ext = (mediaType.split("/")[1] || "png").replace(/[^a-z0-9]/gi, "") || "png";
        return [
          {
            data: buf,
            mediaType,
            fileName: `image-${index + 1}.${ext}`,
          },
        ];
      }
    }
  }
  return [];
}

/** Return the index of the last message with role "user", or -1 if none exists. */
export function findLastUserMessageIndex(messages: unknown[]): number {
  if (!Array.isArray(messages)) return -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (isRecord(msg) && msg.role === "user") {
      return i;
    }
  }
  return -1;
}

/** Compute a stable SHA-256 content hash for a binary image. */
export function hashClaudeWebImage(image: ClaudeWebBinaryImage): string {
  return createHash("sha256").update(image.data).digest("hex");
}

/**
 * Collect binary images from all user messages (including nested tool_result.content),
 * deduplicating by content hash against images already uploaded in this conversation.
 */
export function extractClaudeWebBinaryImages(
  messages: unknown[],
  uploadedHashes?: ReadonlySet<string>
): ClaudeWebBinaryImage[] {
  if (!Array.isArray(messages)) return [];
  const seen = new Set<string>(uploadedHashes);
  const images: ClaudeWebBinaryImage[] = [];
  for (const msg of messages) {
    if (!isRecord(msg) || msg.role !== "user" || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      for (const img of extractImageFromBlock(part, images.length)) {
        const hash = hashClaudeWebImage(img);
        if (seen.has(hash)) continue;
        seen.add(hash);
        images.push(img);
      }
    }
  }
  return images;
}

export async function uploadClaudeWebImage(params: {
  organizationId: string;
  conversationId: string;
  image: ClaudeWebBinaryImage;
  cookieHeader: string;
  headers: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
  fetchFn?: typeof tlsFetchClaude;
}): Promise<string> {
  const boundary = `----OmniRouteFormBoundary${randomUUID().replace(/-/g, "")}`;
  const chunks: Buffer[] = [];
  const pushField = (name: string, value: string) => {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        "utf8"
      )
    );
  };

  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${params.image.fileName}"\r\nContent-Type: ${params.image.mediaType}\r\n\r\n`,
      "utf8"
    )
  );
  chunks.push(params.image.data);
  chunks.push(Buffer.from("\r\n", "utf8"));

  pushField("client_upload_id", randomUUID());
  pushField("reuse_first_upload", "true");
  pushField("announce_upload", "true");
  chunks.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));

  const body = Buffer.concat(chunks);
  const uploadUrl = `https://claude.ai/api/organizations/${params.organizationId}/conversations/${params.conversationId}/wiggle/upload-file`;
  const cleanHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(params.headers)) {
    if (k.toLowerCase() !== "content-type") cleanHeaders[k] = v;
  }
  const fetchImpl = params.fetchFn ?? tlsFetchClaude;
  const resp = await fetchImpl(uploadUrl, {
    method: "POST",
    headers: {
      ...cleanHeaders,
      Accept: "*/*",
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
      Cookie: params.cookieHeader,
    },
    body,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
  });

  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`Claude Web image upload failed (${resp.status})`);
  }

  const parsed = JSON.parse(resp.text ?? "{}") as { file_uuid?: string; uuid?: string };
  const fileUuid = parsed.file_uuid || parsed.uuid;
  if (!fileUuid) {
    throw new Error("Claude Web image upload returned no file_uuid");
  }
  return fileUuid;
}
