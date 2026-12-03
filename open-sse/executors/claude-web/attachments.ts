import { createHash } from "node:crypto";

/**
 * Claude Web attachment extraction (#14742).
 *
 * claude.ai's completion endpoint takes text attachments inline as
 * `{ file_name, file_type, file_size, extracted_content }`. Binary/image
 * attachments need an upload round-trip (file uuid) that is not implemented
 * yet, so only text-bearing parts are forwarded here.
 */

export interface ClaudeWebAttachment {
  file_name: string;
  file_type: string;
  file_size: number;
  extracted_content: string;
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

export interface ClaudeWebImagePart {
  file_name: string;
  mime_type: string;
  data: Buffer;
  base64: string;
  byte_size: number;
}

const IMAGE_MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

function decodeImageDataUrl(url: string): { mime: string; base64: string; data: Buffer } | null {
  const match = DATA_URL_RE.exec(url);
  if (!match) return null;
  const mime = match[1].toLowerCase();
  if (!mime.startsWith("image/")) return null;
  if (!/;base64/i.test(match[2])) return null;
  try {
    const data = Buffer.from(match[3], "base64");
    if (data.length === 0) return null;
    return { mime, base64: match[3], data };
  } catch {
    return null;
  }
}

function extractImageFromPart(part: unknown, index: number, out: ClaudeWebImagePart[]): void {
  if (!isRecord(part)) return;
  if (part.type === "tool_result" && Array.isArray(part.content)) {
    part.content.forEach((nested, j) => extractImageFromPart(nested, index * 100 + j, out));
    return;
  }

  let url: string | null = null;
  let name = "";

  if (
    part.type === "image_url" &&
    isRecord(part.image_url) &&
    typeof part.image_url.url === "string"
  ) {
    url = part.image_url.url;
  } else if (part.type === "input_image" && typeof part.image_url === "string") {
    url = part.image_url;
  } else if (part.type === "image" && isRecord(part.source) && part.source.type === "base64") {
    const mediaType =
      typeof part.source.media_type === "string" ? part.source.media_type.toLowerCase() : "";
    const b64 = typeof part.source.data === "string" ? part.source.data : "";
    if (mediaType.startsWith("image/") && b64) {
      url = `data:${mediaType};base64,${b64}`;
    }
  } else if (
    part.type === "file" &&
    isRecord(part.file) &&
    typeof part.file.file_data === "string"
  ) {
    url = part.file.file_data;
    if (typeof part.file.filename === "string") name = part.file.filename;
  }

  if (!url) return;
  const decoded = decodeImageDataUrl(url);
  if (!decoded) return;
  const ext = IMAGE_MIME_EXT[decoded.mime] || "bin";
  out.push({
    file_name: name || `image-${index + 1}.${ext}`,
    mime_type: decoded.mime,
    data: decoded.data,
    base64: decoded.base64,
    byte_size: decoded.data.length,
  });
}

/**
 * Extract binary image parts from the current turn (latest user message,
 * Anthropic `tool_result` blocks, and OpenAI `role: "tool"` messages).
 */
export function extractClaudeWebImages(messages: unknown[]): ClaudeWebImagePart[] {
  let turnStart = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const candidate = messages[i];
    if (isRecord(candidate) && candidate.role === "assistant") {
      turnStart = i + 1;
      break;
    }
  }

  const out: ClaudeWebImagePart[] = [];
  for (let i = turnStart; i < messages.length; i++) {
    const candidate = messages[i];
    if (!isRecord(candidate)) continue;
    if (candidate.role !== "user" && candidate.role !== "tool") continue;
    if (!Array.isArray(candidate.content)) continue;
    candidate.content.forEach((part, j) => extractImageFromPart(part, j, out));
  }
  return out;
}

const DEFAULT_MAX_CLAUDE_WEB_IMAGES = 10;
const DEFAULT_MAX_CLAUDE_WEB_TOTAL_BYTES = 20 * 1024 * 1024;

function getMaxClaudeWebImages(): number {
  const raw = Number(process.env.OMNIROUTE_CLAUDE_WEB_MAX_IMAGES);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_MAX_CLAUDE_WEB_IMAGES;
}

function getMaxClaudeWebTotalBytes(): number {
  const raw = Number(process.env.OMNIROUTE_CLAUDE_WEB_MAX_IMAGE_BYTES);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_MAX_CLAUDE_WEB_TOTAL_BYTES;
}

export async function uploadClaudeWebImages(
  organizationId: string,
  images: ClaudeWebImagePart[],
  uploadFn: (url: string, formData: FormData) => Promise<Response>
): Promise<string[]> {
  if (images.length === 0) return [];
  const maxImages = getMaxClaudeWebImages();
  if (images.length > maxImages) {
    throw new Error(
      `Claude Web image upload limit exceeded: ${images.length} images (max ${maxImages})`
    );
  }
  const maxTotalBytes = getMaxClaudeWebTotalBytes();
  const totalBytes = images.reduce((sum, img) => sum + (img.byte_size || img.data.length), 0);
  if (totalBytes > maxTotalBytes) {
    throw new Error(
      `Claude Web image upload size limit exceeded: ${totalBytes} bytes (max ${maxTotalBytes})`
    );
  }

  const uploadUrl = `https://claude.ai/api/${encodeURIComponent(organizationId)}/upload`;
  const uuids: string[] = [];
  const seenBySha = new Map<string, string>();
  for (const img of images) {
    const sha = createHash("sha256").update(img.data).digest("hex");
    const cachedUuid = seenBySha.get(sha);
    if (cachedUuid) {
      uuids.push(cachedUuid);
      continue;
    }
    const form = new FormData();
    const blob = new Blob([new Uint8Array(img.data)], { type: img.mime_type });
    form.append("file", blob, img.file_name);
    const res = await uploadFn(uploadUrl, form);
    if (!res.ok) {
      throw new Error(`Claude Web image upload failed (${res.status}) for ${img.file_name}`);
    }
    const json = (await res.json()) as { file_uuid?: string };
    if (!json?.file_uuid) {
      throw new Error(`Claude Web image upload returned no file_uuid for ${img.file_name}`);
    }
    seenBySha.set(sha, json.file_uuid);
    uuids.push(json.file_uuid);
  }
  return uuids;
}
