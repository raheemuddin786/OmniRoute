import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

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
const LOCAL_IMAGE_SOURCE_RE = /\[Image:\s*source:\s*([^\]]+?)\s*\]/g;

export function sanitizeClaudeWebLocalImageMarkers(prompt: string): string {
  return prompt.replace(LOCAL_IMAGE_SOURCE_RE, "[Image]");
}

function getAllowedLocalImageRoots(): string[] {
  const envRoots = process.env.OMNIROUTE_CLAUDE_WEB_ALLOWED_ROOTS
    ? process.env.OMNIROUTE_CLAUDE_WEB_ALLOWED_ROOTS.split(path.delimiter)
    : [];

  const dynamicRoots = [os.tmpdir(), process.cwd(), ...envRoots];

  const resolved: string[] = [];
  for (const root of dynamicRoots) {
    if (!root || typeof root !== "string") continue;
    try {
      resolved.push(fs.realpathSync(root));
    } catch {
      resolved.push(path.resolve(root));
    }
  }
  return [...new Set(resolved)];
}

function isInsideAllowedRoot(realPath: string, allowedRoots: string[]): boolean {
  return allowedRoots.some((root) => {
    const normalizedRoot = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    return realPath.startsWith(normalizedRoot);
  });
}

function detectImageMimeFromMagicBytes(buf: Buffer): string | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (buf.length >= 4 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return "image/gif";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function loadLocalImageFromPath(rawPath: string): ClaudeWebImagePart | null {
  try {
    const resolved = path.resolve(rawPath);
    const realPath = fs.realpathSync(resolved);
    const allowedRoots = getAllowedLocalImageRoots();
    if (!isInsideAllowedRoot(realPath, allowedRoots)) {
      console.warn(`[claude-web] Rejected local image path outside allowed roots: ${rawPath}`);
      return null;
    }
    const stat = fs.statSync(realPath);
    if (!stat.isFile() || stat.size <= 0) {
      console.warn(`[claude-web] Local image path is not a non-empty file: ${rawPath}`);
      return null;
    }
    const maxBytes = getMaxClaudeWebTotalBytes();
    if (stat.size > maxBytes) {
      console.warn(
        `[claude-web] Local image exceeds size limit (${stat.size} > ${maxBytes}): ${rawPath}`
      );
      return null;
    }
    const data = fs.readFileSync(realPath);
    const mime = detectImageMimeFromMagicBytes(data);
    if (!mime) {
      console.warn(`[claude-web] Local file is not a supported image (magic bytes): ${rawPath}`);
      return null;
    }
    return {
      file_name: path.basename(realPath),
      mime_type: mime,
      data,
      base64: data.toString("base64"),
      byte_size: data.length,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[claude-web] Failed to load local image ${rawPath}: ${msg}`);
    return null;
  }
}

function extractLocalImagesFromText(text: string, out: ClaudeWebImagePart[]): void {
  LOCAL_IMAGE_SOURCE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = LOCAL_IMAGE_SOURCE_RE.exec(text)) !== null) {
    const img = loadLocalImageFromPath(match[1]);
    if (img) out.push(img);
  }
}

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
  if (part.type === "document" && isRecord(part.source)) {
    const name = typeof part.title === "string" ? part.title : "";
    if (part.source.type === "text" && typeof part.source.data === "string") {
      const mediaType =
        typeof part.source.media_type === "string" ? part.source.media_type : "text/plain";
      return {
        url: `data:${mediaType};base64,${Buffer.from(part.source.data, "utf8").toString("base64")}`,
        name,
      };
    }
    if (part.source.type === "base64" && typeof part.source.data === "string") {
      const mediaType =
        typeof part.source.media_type === "string" ? part.source.media_type : "text/plain";
      return { url: `data:${mediaType};base64,${part.source.data}`, name };
    }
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

function decodeBinaryDataUrl(
  url: string,
  allowNonImage = false
): { mime: string; base64: string; data: Buffer } | null {
  const match = DATA_URL_RE.exec(url);
  if (!match) return null;
  const mime = match[1].toLowerCase();
  if (!allowNonImage && !mime.startsWith("image/")) return null;
  if (allowNonImage && isTextMime(mime)) return null;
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
  if (part.type === "text" && typeof part.text === "string") {
    extractLocalImagesFromText(part.text, out);
    return;
  }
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
  } else if (
    part.type === "document" &&
    isRecord(part.source) &&
    part.source.type === "base64" &&
    typeof part.source.data === "string"
  ) {
    const mediaType =
      typeof part.source.media_type === "string"
        ? part.source.media_type.toLowerCase()
        : "application/pdf";
    url = `data:${mediaType};base64,${part.source.data}`;
    if (typeof part.title === "string") name = part.title;
  }

  if (!url) return;
  const allowNonImage = part.type === "file" || part.type === "document";
  const decoded = decodeBinaryDataUrl(url, allowNonImage);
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
    if (typeof candidate.content === "string") {
      extractLocalImagesFromText(candidate.content, out);
      continue;
    }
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
