import { createHash, randomUUID } from "crypto";
import { getDbInstance, openSqliteDatabase, isCloud, DATA_DIR } from "../../../src/lib/db/core.ts";
import { z } from "zod";
import path from "path";

import type { ProviderCredentials } from "../base.ts";
import {
  extractClaudeWebAttachments,
  extractClaudeWebBinaryImages,
  hashClaudeWebImage,
  type ClaudeWebBinaryImage,
} from "./attachments.ts";
import {
  transformToClaude,
  type ClaudeWebOperation,
  type ClaudeWebRequestPayload,
  type ClaudeWebTurnFields,
} from "./payload.ts";

const CLAUDE_WEB_SESSION_TTL_MS = 30 * 60 * 1000;
const CLAUDE_WEB_SESSION_MAX = 5000;
const RECOVERY_PROMPT_HEADER =
  "Conversation context supplied by the caller follows. These serialized role blocks are not " +
  "native Claude Web message fields. Continue from the final user message.";

type NormalizedMessage = {
  role: string;
  content: string;
};

type CachedClaudeWebConversation = {
  accountScope: string;
  conversationId: string;
  parentMessageUuid: string;
  toolsHash?: string;
  uploadedImageHashes?: string[];
  expiresAt: number;
};

const GLOBAL_CONVERSATION_CACHE_KEY = "__omnirouteClaudeWebConversationCache";
const _globalConversationStore = globalThis as typeof globalThis & {
  [GLOBAL_CONVERSATION_CACHE_KEY]?: Map<string, CachedClaudeWebConversation>;
};
const conversationCache: Map<string, CachedClaudeWebConversation> =
  _globalConversationStore[GLOBAL_CONVERSATION_CACHE_KEY] ??
  (_globalConversationStore[GLOBAL_CONVERSATION_CACHE_KEY] = new Map<
    string,
    CachedClaudeWebConversation
  >());
let testNow: number | null = null;

function isValidTimezone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(0);
    return true;
  } catch {
    return false;
  }
}

function canonicalLocale(value: string): string | null {
  try {
    return Intl.getCanonicalLocales(value)[0] ?? null;
  } catch {
    return null;
  }
}

const claudeWebExtensionSchema = z
  .object({
    operation: z.enum(["completion", "retry"]).default("completion"),
    conversation_id: z.string().uuid().optional(),
    parent_message_uuid: z.string().uuid().optional(),
    timezone: z.string().min(1).max(128).refine(isValidTimezone).optional(),
    locale: z
      .string()
      .min(1)
      .max(64)
      .refine((value) => canonicalLocale(value) !== null)
      .optional(),
    tool_states: z.array(z.unknown()).max(128).optional(),
  })
  .strict();

type ClaudeWebExtension = z.infer<typeof claudeWebExtensionSchema>;

export interface PrepareClaudeWebTurnInput {
  body: Record<string, unknown>;
  model: string;
  credentials: ProviderCredentials;
  organizationId: string;
  normalizedCookie: string;
}

export interface PreparedClaudeWebTurn {
  operation: ClaudeWebOperation;
  conversationId: string;
  assistantMessageUuid: string;
  parentMessageUuid?: string;
  accountScope: string;
  pageUrl: string;
  endpointSuffix: "completion" | "retry_completion";
  payload: ClaudeWebRequestPayload;
  binaryImages?: ClaudeWebBinaryImage[];
  responseMetadata: Record<string, string>;
  /** @internal Canonical request state used only to commit a completed turn. */
  commitTranscript: ReadonlyArray<NormalizedMessage>;
  /** @internal Cache entry that supplied this turn's continuation state. */
  sourceCacheKey?: string;
  /** @internal True when tools were omitted on a reused thread with matching hash. */
  toolsOmitted?: boolean;
  /** @internal Stable hash of the normalized tool list for this turn. */
  toolsHash?: string;
  uploadedImageHashes?: string[];
}

function now(): number {
  return testNow ?? Date.now();
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

function hashTools(tools: unknown): string {
  if (!Array.isArray(tools) || tools.length === 0) return "";
  return hash(stableStringify(tools));
}

function formatToolCallsText(toolCalls: unknown): string {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return "";
  return toolCalls
    .map((tc) => {
      if (!tc || typeof tc !== "object" || Array.isArray(tc)) return "";
      const record = tc as Record<string, unknown>;
      const fn =
        record.function && typeof record.function === "object" && !Array.isArray(record.function)
          ? (record.function as Record<string, unknown>)
          : undefined;
      const name =
        (typeof fn?.name === "string" && fn.name) ||
        (typeof record.name === "string" && record.name) ||
        "tool";
      const args =
        fn?.arguments !== undefined
          ? typeof fn.arguments === "string"
            ? fn.arguments
            : JSON.stringify(fn.arguments)
          : "{}";
      return `[tool_call: ${name}(${args})]`;
    })
    .filter(Boolean)
    .join("\n");
}

function normalizeContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) {
    if (content && typeof content === "object") {
      const record = content as Record<string, unknown>;
      if (typeof record.text === "string") return record.text;
      if (record.type === "image") {
        const src =
          record.source && typeof record.source === "object" && !Array.isArray(record.source)
            ? (record.source as Record<string, unknown>)
            : undefined;
        const media = typeof src?.media_type === "string" ? src.media_type : "";
        return media ? `[image attached: ${media}]` : "[image attached]";
      }
      if (record.type === "image_url") {
        return "[image attached]";
      }
      if (record.type === "tool_use") {
        const name = typeof record.name === "string" ? record.name : "tool";
        const input = record.input !== undefined ? JSON.stringify(record.input) : "{}";
        return `[tool_use: ${name}(${input})]`;
      }
      if (record.type === "tool_result") {
        const inner = normalizeContent(record.content);
        return inner ? `[tool_result: ${inner}]` : "";
      }
      if ("content" in record) return normalizeContent(record.content);
    }
    return "";
  }

  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (!part || typeof part !== "object" || Array.isArray(part)) return "";
      const record = part as Record<string, unknown>;
      if (typeof record.text === "string") return record.text;
      if (record.type === "image") {
        const src =
          record.source && typeof record.source === "object" && !Array.isArray(record.source)
            ? (record.source as Record<string, unknown>)
            : undefined;
        const media = typeof src?.media_type === "string" ? src.media_type : "";
        return media ? `[image attached: ${media}]` : "[image attached]";
      }
      if (record.type === "image_url") {
        return "[image attached]";
      }
      if (record.type === "tool_use") {
        const name = typeof record.name === "string" ? record.name : "tool";
        const input = record.input !== undefined ? JSON.stringify(record.input) : "{}";
        return `[tool_use: ${name}(${input})]`;
      }
      if (record.type === "tool_result") {
        const inner = normalizeContent(record.content);
        return inner ? `[tool_result: ${inner}]` : "";
      }
      if ("content" in record) return normalizeContent(record.content);
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function normalizeMessages(body: Record<string, unknown>): NormalizedMessage[] {
  if (!Array.isArray(body.messages)) return [];
  const normalized: NormalizedMessage[] = [];
  for (const candidate of body.messages) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const message = candidate as Record<string, unknown>;
    if (typeof message.role !== "string" || !message.role.trim()) continue;
    const contentText = normalizeContent(message.content);
    const toolCallsText = formatToolCallsText(message.tool_calls);
    let combined = [contentText, toolCallsText].filter((s) => s.trim().length > 0).join("\n");
    const role = message.role.trim().toLowerCase();
    if (!combined.trim() && role === "user" && extractClaudeWebAttachments([message]).length > 0) {
      combined = "Analyze the attached image(s).";
    }
    normalized.push({
      role,
      content: combined,
    });
  }
  return normalized;
}

function canonicalizeTranscript(messages: ReadonlyArray<NormalizedMessage>): string {
  return messages
    .filter(({ role }) => role !== "system")
    .map(({ role, content }) => {
      const trimmed = content.trim();
      return `${role.length}:${role}${String.fromCharCode(30)}${trimmed.length}:${trimmed}`;
    })
    .join(String.fromCharCode(31));
}

function makeAccountScope(input: PrepareClaudeWebTurnInput): string {
  const connectionId = input.credentials.connectionId?.trim();
  const credentialScope = connectionId
    ? `connection:${connectionId}`
    : `cookie:${hash(input.normalizedCookie)}`;
  return hash(
    `${credentialScope}${String.fromCharCode(32)}${input.organizationId}${String.fromCharCode(32)}${input.model}`
  );
}

function makeCacheKey(accountScope: string, messages: ReadonlyArray<NormalizedMessage>): string {
  return hash(`${accountScope}${String.fromCharCode(32)}${canonicalizeTranscript(messages)}`);
}

let _claudeWebSessionsTableReady = false;
let _claudeWebSessionsDb: ReturnType<typeof openSqliteDatabase> | null = null;

function getClaudeWebSessionsDb() {
  try {
    // In cloud mode, use a persistent file-based database in /tmp to survive warm restarts.
    // The main database uses :memory: in cloud mode which loses session state between invocations.
    if (isCloud) {
      if (!_claudeWebSessionsDb) {
        const dbPath = path.join(DATA_DIR, "claude-web-sessions.sqlite");
        _claudeWebSessionsDb = openSqliteDatabase(dbPath);
        _claudeWebSessionsDb.exec(`
          CREATE TABLE IF NOT EXISTS claude_web_sessions (
            cache_key TEXT PRIMARY KEY,
            account_scope TEXT NOT NULL,
            conversation_id TEXT NOT NULL,
            parent_message_uuid TEXT NOT NULL,
            tools_hash TEXT,
            expires_at INTEGER NOT NULL
          )
        `);
      }
      return _claudeWebSessionsDb;
    }
    // Non-cloud mode: use the main database singleton
    const db = getDbInstance();
    if (!_claudeWebSessionsTableReady) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS claude_web_sessions (
          cache_key TEXT PRIMARY KEY,
          account_scope TEXT NOT NULL,
          conversation_id TEXT NOT NULL,
          parent_message_uuid TEXT NOT NULL,
          tools_hash TEXT,
          expires_at INTEGER NOT NULL
        )
      `);
      _claudeWebSessionsTableReady = true;
    }
    return db;
  } catch {
    return null;
  }
}

function lookupCache(key: string): CachedClaudeWebConversation | null {
  const currentTime = now();
  const entry = conversationCache.get(key);
  if (entry) {
    if (currentTime >= entry.expiresAt) {
      conversationCache.delete(key);
      return null;
    }
    return entry;
  }
  const db = getClaudeWebSessionsDb();
  if (!db) return null;
  try {
    const row = db
      .prepare(
        "SELECT account_scope, conversation_id, parent_message_uuid, tools_hash, expires_at FROM claude_web_sessions WHERE cache_key = ? AND expires_at > ?"
      )
      .get(key, currentTime) as
      | {
          account_scope: string;
          conversation_id: string;
          parent_message_uuid: string;
          tools_hash: string | null;
          expires_at: number;
        }
      | undefined;
    if (!row) return null;
    const hydrated: CachedClaudeWebConversation = {
      accountScope: row.account_scope,
      conversationId: row.conversation_id,
      parentMessageUuid: row.parent_message_uuid,
      ...(row.tools_hash ? { toolsHash: row.tools_hash } : {}),
      expiresAt: row.expires_at,
    };
    conversationCache.set(key, hydrated);
    return hydrated;
  } catch {
    return null;
  }
}

function pruneExpiredEntries(): void {
  const currentTime = now();
  for (const [key, entry] of conversationCache) {
    if (currentTime >= entry.expiresAt) conversationCache.delete(key);
  }
}

function rememberCache(key: string, entry: Omit<CachedClaudeWebConversation, "expiresAt">): void {
  pruneExpiredEntries();
  if (conversationCache.has(key)) conversationCache.delete(key);
  while (conversationCache.size >= CLAUDE_WEB_SESSION_MAX) {
    const oldestKey = conversationCache.keys().next().value;
    if (typeof oldestKey !== "string") break;
    conversationCache.delete(oldestKey);
    const db = getClaudeWebSessionsDb();
    if (db) {
      try {
        db.prepare("DELETE FROM claude_web_sessions WHERE cache_key = ?").run(oldestKey);
      } catch {
        // Ignore DB eviction errors
      }
    }
  }
  const expiresAt = now() + CLAUDE_WEB_SESSION_TTL_MS;
  const fullEntry: CachedClaudeWebConversation = {
    ...entry,
    expiresAt,
  };
  conversationCache.set(key, fullEntry);
  const db = getClaudeWebSessionsDb();
  if (db) {
    try {
      db.prepare(
        "INSERT OR REPLACE INTO claude_web_sessions (cache_key, account_scope, conversation_id, parent_message_uuid, tools_hash, expires_at) VALUES (?, ?, ?, ?, ?, ?)"
      ).run(
        key,
        fullEntry.accountScope,
        fullEntry.conversationId,
        fullEntry.parentMessageUuid,
        fullEntry.toolsHash ?? null,
        expiresAt
      );
    } catch {
      // Best-effort persistence; memory cache remains authoritative for this process.
    }
  }
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function parsePositiveIntEnv(
  raw: string | undefined,
  defaultValue: number,
  minValue: number
): number {
  if (!raw || !raw.trim()) return defaultValue;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return defaultValue;
  return Math.max(minValue, Math.floor(parsed));
}

function resolveMaxRecoveryMessages(): number {
  return parsePositiveIntEnv(process.env.OMNIROUTE_CLAUDE_WEB_MAX_RECOVERY_MESSAGES, 12, 1);
}

function resolveMaxRecoveryMessageChars(): number {
  return parsePositiveIntEnv(
    process.env.OMNIROUTE_CLAUDE_WEB_MAX_RECOVERY_MESSAGE_CHARS,
    8000,
    500
  );
}

function resolveMaxThreadMessagesBeforeRotate(): number {
  return parsePositiveIntEnv(process.env.OMNIROUTE_CLAUDE_WEB_MAX_THREAD_MESSAGES, 20, 2);
}

export function buildRecoveryPrompt(messages: ReadonlyArray<NormalizedMessage>): string {
  const maxMessages = resolveMaxRecoveryMessages();
  const maxMessageChars = resolveMaxRecoveryMessageChars();
  let recentMessages: ReadonlyArray<NormalizedMessage>;
  if (messages.length > maxMessages) {
    const selectedIndices = new Set<number>();
    const firstSystemIndex = messages.findIndex((m) => m.role === "system");
    if (firstSystemIndex >= 0) selectedIndices.add(firstSystemIndex);
    const firstUserIndex = messages.findIndex((m) => m.role === "user");
    if (firstUserIndex >= 0) selectedIndices.add(firstUserIndex);

    const remainingSlots = Math.max(0, maxMessages - selectedIndices.size);
    const tailStart = Math.max(0, messages.length - remainingSlots);
    for (let i = tailStart; i < messages.length; i++) {
      selectedIndices.add(i);
    }

    recentMessages = Array.from(selectedIndices)
      .sort((a, b) => a - b)
      .map((i) => messages[i]);
    const droppedCount = messages.length - recentMessages.length;
    if (droppedCount > 0) {
      console.warn(
        `[claude-web] buildRecoveryPrompt dropped ${droppedCount} older messages (before=${messages.length}, after=${recentMessages.length}, preservedFirstSystem=${firstSystemIndex >= 0}, preservedFirstUser=${firstUserIndex >= 0})`
      );
    }
  } else {
    recentMessages = messages;
  }
  const blocks = recentMessages.map(({ role, content }) => {
    // Truncate individual message content to prevent oversized prompts
    const truncatedContent =
      content.length > maxMessageChars
        ? content.slice(0, maxMessageChars) +
          `... [truncated ${content.length - maxMessageChars} chars]`
        : content;
    return `<message role="${escapeXml(role)}">\n${escapeXml(truncatedContent)}\n</message>`;
  });
  return `${RECOVERY_PROMPT_HEADER}\n\n${blocks.join("\n\n")}`;
}

function readExtension(body: Record<string, unknown>): ClaudeWebExtension {
  return claudeWebExtensionSchema.parse(body.claude_web ?? {});
}

function readProviderString(credentials: ProviderCredentials, key: string): string | undefined {
  const value = credentials.providerSpecificData?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function resolveTimezone(extension: ClaudeWebExtension, credentials: ProviderCredentials): string {
  if (extension.timezone) return extension.timezone;
  const providerTimezone = readProviderString(credentials, "timezone");
  if (providerTimezone && isValidTimezone(providerTimezone)) return providerTimezone;
  const runtimeTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return runtimeTimezone && isValidTimezone(runtimeTimezone) ? runtimeTimezone : "UTC";
}

function resolveLocale(extension: ClaudeWebExtension, credentials: ProviderCredentials): string {
  if (extension.locale) return canonicalLocale(extension.locale) ?? "en-US";
  const providerLocale = readProviderString(credentials, "locale");
  const canonicalProviderLocale = providerLocale ? canonicalLocale(providerLocale) : null;
  if (canonicalProviderLocale) return canonicalProviderLocale;
  const runtimeLocale = Intl.DateTimeFormat().resolvedOptions().locale;
  return (runtimeLocale && canonicalLocale(runtimeLocale)) || "en-US";
}

function readLegacyConversationId(credentials: ProviderCredentials): string | undefined {
  const candidate = (credentials as ProviderCredentials & { conversationId?: unknown })
    .conversationId;
  return typeof candidate === "string" && candidate.trim() ? candidate.trim() : undefined;
}

function latestUserOrToolIndex(messages: ReadonlyArray<NormalizedMessage>): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user" || messages[index].role === "tool") return index;
  }
  return -1;
}

function retryCommitTranscript(messages: ReadonlyArray<NormalizedMessage>): NormalizedMessage[] {
  const copy = messages.map((message) => ({ ...message }));
  if (copy.at(-1)?.role === "assistant") copy.pop();
  return copy;
}

interface PrepareTurnContext {
  extension: ClaudeWebExtension;
  messages: NormalizedMessage[];
  accountScope: string;
  timezone: string;
  locale: string;
  explicitConversationId?: string;
  explicitParentMessageUuid?: string;
  assistantMessageUuid: string;
}

function prepareTurnContext(input: PrepareClaudeWebTurnInput): PrepareTurnContext {
  const extension = readExtension(input.body);
  return {
    extension,
    messages: normalizeMessages(input.body),
    accountScope: makeAccountScope(input),
    timezone: resolveTimezone(extension, input.credentials),
    locale: resolveLocale(extension, input.credentials),
    explicitConversationId:
      extension.conversation_id ?? readLegacyConversationId(input.credentials),
    explicitParentMessageUuid: extension.parent_message_uuid,
    assistantMessageUuid: randomUUID(),
  };
}

function prepareRetryTurn(
  input: PrepareClaudeWebTurnInput,
  context: PrepareTurnContext
): PreparedClaudeWebTurn {
  const retryKey = makeCacheKey(context.accountScope, context.messages);
  const cached = lookupCache(retryKey);
  const conversationId = context.explicitConversationId ?? cached?.conversationId;
  const parentMessageUuid = context.explicitParentMessageUuid ?? cached?.parentMessageUuid;
  if (!conversationId || !parentMessageUuid) {
    throw new Error("Claude Web retry requires both conversation and parent message state");
  }

  const operation: ClaudeWebOperation = "retry_completion";
  const turnFields: ClaudeWebTurnFields = {
    operation,
    prompt: "",
    timezone: context.timezone,
    locale: context.locale,
    parentMessageUuid,
    assistantMessageUuid: context.assistantMessageUuid,
    isNewConversation: false,
    toolStates: context.extension.tool_states,
  };
  const responseMetadata = {
    operation,
    conversation_id: conversationId,
    parent_message_uuid: parentMessageUuid,
    assistant_message_uuid: context.assistantMessageUuid,
  };

  return {
    operation,
    conversationId,
    assistantMessageUuid: context.assistantMessageUuid,
    parentMessageUuid,
    accountScope: context.accountScope,
    pageUrl: `https://claude.ai/chat/${encodeURIComponent(conversationId)}`,
    endpointSuffix: "retry_completion",
    payload: transformToClaude(input.body, input.model, turnFields),
    responseMetadata,
    commitTranscript: retryCommitTranscript(context.messages),
    ...(cached ? { sourceCacheKey: retryKey } : {}),
  };
}

interface CompletionConversationState {
  conversationId: string;
  parentMessageUuid?: string;
  isNewConversation: boolean;
  sourceCacheKey?: string;
  uploadedImageHashes?: string[];
}

function resolveCompletionConversation(
  context: PrepareTurnContext,
  userIndex: number
): CompletionConversationState {
  const lookupKey = makeCacheKey(context.accountScope, context.messages.slice(0, userIndex));
  const cached = lookupCache(lookupKey);
  const cacheMatchesExplicitConversation =
    !context.explicitConversationId || cached?.conversationId === context.explicitConversationId;
  const maxThreadMessages = resolveMaxThreadMessagesBeforeRotate();
  const isUserTurn = context.messages[userIndex]?.role === "user";
  const userTurnCount = isUserTurn
    ? context.messages.slice(0, userIndex + 1).filter((m) => m.role === "user").length
    : 0;
  const shouldRotateThread =
    !context.explicitConversationId &&
    !context.explicitParentMessageUuid &&
    isUserTurn &&
    userTurnCount >= maxThreadMessages &&
    userTurnCount % maxThreadMessages === 0;
  const cachedParent =
    cacheMatchesExplicitConversation && !shouldRotateThread ? cached?.parentMessageUuid : undefined;
  const conversationId =
    context.explicitConversationId ??
    (shouldRotateThread ? randomUUID() : (cached?.conversationId ?? randomUUID()));
  const parentMessageUuid = context.explicitParentMessageUuid ?? cachedParent;

  if (
    context.explicitParentMessageUuid &&
    !context.explicitConversationId &&
    !cached?.conversationId
  ) {
    throw new Error("Claude Web parent message state requires a conversation");
  }

  return {
    conversationId,
    parentMessageUuid,
    isNewConversation: !parentMessageUuid,
    ...(cached && cacheMatchesExplicitConversation
      ? {
          sourceCacheKey: lookupKey,
          cachedToolsHash: cached.toolsHash,
          ...(!shouldRotateThread && cached.uploadedImageHashes
            ? { uploadedImageHashes: cached.uploadedImageHashes }
            : {}),
        }
      : {}),
  };
}

function prepareCompletionTurn(
  input: PrepareClaudeWebTurnInput,
  context: PrepareTurnContext
): PreparedClaudeWebTurn {
  const userIndex = latestUserOrToolIndex(context.messages);
  if (userIndex < 0 || !context.messages[userIndex].content.trim()) {
    throw new Error("No user message found in request");
  }

  const conversation = resolveCompletionConversation(
    context,
    userIndex
  ) as CompletionConversationState & {
    cachedToolsHash?: string;
  };
  const sendToolsOncePerThread =
    (input.credentials as { providerSpecificData?: { sendToolsOncePerThread?: boolean } })
      ?.providerSpecificData?.sendToolsOncePerThread === true;
  const stripMcpTools =
    (input.credentials as { providerSpecificData?: { stripMcpTools?: boolean } })
      ?.providerSpecificData?.stripMcpTools === true;
  const strippedMcpToolNames: string[] = [];
  const baseTools =
    stripMcpTools && Array.isArray(input.body.tools)
      ? input.body.tools.filter((t) => {
          const rec = t as { name?: unknown; function?: { name?: unknown } } | null;
          const toolName =
            typeof rec?.function?.name === "string"
              ? rec.function.name
              : typeof rec?.name === "string"
                ? rec.name
                : "";
          if (toolName.startsWith("mcp__")) {
            strippedMcpToolNames.push(toolName);
            return false;
          }
          return true;
        })
      : input.body.tools;
  if (strippedMcpToolNames.length > 0) {
    console.info(
      `[CLAUDE-WEB] Stripped ${strippedMcpToolNames.length} MCP tool(s) (stripMcpTools=true): ${strippedMcpToolNames.join(", ")}`
    );
  }
  const currentToolsHash = hashTools(baseTools);
  // [Unknown] pending live test whether claude.ai persists tools across turns when tools: [] is sent.
  const omitTools =
    sendToolsOncePerThread &&
    !conversation.isNewConversation &&
    Boolean(conversation.cachedToolsHash) &&
    conversation.cachedToolsHash === currentToolsHash;
  const payloadBody = omitTools
    ? { ...input.body, tools: [] }
    : stripMcpTools
      ? { ...input.body, tools: baseTools }
      : input.body;
  const rawTurnContent = context.messages[userIndex].content;
  const userContent =
    !conversation.isNewConversation && context.messages[userIndex].role === "tool"
      ? `tool result: ${rawTurnContent}`
      : rawTurnContent;
  const prompt =
    conversation.isNewConversation && context.messages.length > 1
      ? buildRecoveryPrompt(context.messages)
      : userContent;
  const humanMessageUuid = randomUUID();
  const operation: ClaudeWebOperation = "completion";
  const turnFields: ClaudeWebTurnFields = {
    operation,
    prompt,
    timezone: context.timezone,
    locale: context.locale,
    parentMessageUuid: conversation.parentMessageUuid,
    humanMessageUuid,
    assistantMessageUuid: context.assistantMessageUuid,
    isNewConversation: conversation.isNewConversation,
    toolStates: context.extension.tool_states,
  };
  const responseMetadata = {
    operation,
    conversation_id: conversation.conversationId,
    ...(conversation.parentMessageUuid
      ? { parent_message_uuid: conversation.parentMessageUuid }
      : {}),
    assistant_message_uuid: context.assistantMessageUuid,
  };

  return {
    operation,
    conversationId: conversation.conversationId,
    assistantMessageUuid: context.assistantMessageUuid,
    ...(conversation.parentMessageUuid
      ? { parentMessageUuid: conversation.parentMessageUuid }
      : {}),
    accountScope: context.accountScope,
    pageUrl: conversation.isNewConversation
      ? "https://claude.ai/new"
      : `https://claude.ai/chat/${encodeURIComponent(conversation.conversationId)}`,
    endpointSuffix: "completion",
    payload: transformToClaude(payloadBody, input.model, turnFields),
    toolsOmitted: omitTools,
    ...(currentToolsHash ? { toolsHash: currentToolsHash } : {}),
    binaryImages: (() => {
      const priorHashes = conversation.isNewConversation
        ? undefined
        : new Set(conversation.uploadedImageHashes ?? []);
      return extractClaudeWebBinaryImages(
        Array.isArray(input.body.messages) ? input.body.messages : [],
        priorHashes
      );
    })(),
    uploadedImageHashes: (() => {
      const prior = conversation.isNewConversation ? [] : (conversation.uploadedImageHashes ?? []);
      const current = extractClaudeWebBinaryImages(
        Array.isArray(input.body.messages) ? input.body.messages : [],
        conversation.isNewConversation ? undefined : new Set(prior)
      ).map(hashClaudeWebImage);
      return Array.from(new Set([...prior, ...current]));
    })(),
    responseMetadata,
    commitTranscript: context.messages.slice(0, userIndex + 1).map((message) => ({ ...message })),
    ...(conversation.sourceCacheKey ? { sourceCacheKey: conversation.sourceCacheKey } : {}),
  };
}

export function prepareClaudeWebTurn(input: PrepareClaudeWebTurnInput): PreparedClaudeWebTurn {
  const context = prepareTurnContext(input);
  return context.extension.operation === "retry"
    ? prepareRetryTurn(input, context)
    : prepareCompletionTurn(input, context);
}

export function commitClaudeWebTurn(
  turn: PreparedClaudeWebTurn,
  assistantText: string,
  toolCalls?: ReadonlyArray<{ id: string; name: string; input: string }>
): void {
  const formattedToolCalls =
    toolCalls && toolCalls.length > 0
      ? formatToolCallsText(
          toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: tc.input },
          }))
        )
      : "";
  const combinedAssistantContent = [assistantText, formattedToolCalls]
    .filter((s) => s.trim().length > 0)
    .join("\n");
  const completedTranscript = [
    ...turn.commitTranscript.map((message) => ({ ...message })),
    { role: "assistant", content: combinedAssistantContent },
  ];
  const cacheKey = makeCacheKey(turn.accountScope, completedTranscript);
  if (turn.operation === "retry_completion" && turn.sourceCacheKey) {
    conversationCache.delete(turn.sourceCacheKey);
  }
  rememberCache(cacheKey, {
    accountScope: turn.accountScope,
    conversationId: turn.conversationId,
    parentMessageUuid: turn.assistantMessageUuid,
    ...(turn.toolsHash ? { toolsHash: turn.toolsHash } : {}),
    ...(turn.uploadedImageHashes ? { uploadedImageHashes: turn.uploadedImageHashes } : {}),
  });
}

export function invalidateClaudeWebTurn(
  turn: PreparedClaudeWebTurn,
  scope: "turn" | "conversation" = "turn"
): void {
  // A failed in-flight branch has not committed cache state, so its normal
  // invalidation is intentionally a no-op. Authentication failures are the
  // only callers that invalidate every cached branch for the conversation.
  if (scope === "turn") return;
  for (const [key, entry] of conversationCache) {
    if (entry.accountScope === turn.accountScope && entry.conversationId === turn.conversationId) {
      conversationCache.delete(key);
    }
  }
  const db = getClaudeWebSessionsDb();
  if (db) {
    try {
      db.prepare(
        "DELETE FROM claude_web_sessions WHERE account_scope = ? AND conversation_id = ?"
      ).run(turn.accountScope, turn.conversationId);
    } catch {
      // Ignore DB cleanup errors
    }
  }
}

const toolUsageByConversation = new Map<
  string,
  { counts: Map<string, number>; expiresAt: number }
>();
const globalToolUsage = new Map<string, number>();

function pruneToolUsageCache(currentTime: number): void {
  for (const [key, entry] of toolUsageByConversation) {
    if (currentTime >= entry.expiresAt) toolUsageByConversation.delete(key);
  }
}

export function recordClaudeWebToolCalls(
  conversationId: string,
  toolNames: ReadonlyArray<string>
): void {
  if (!conversationId || toolNames.length === 0) return;
  const currentTime = now();
  pruneToolUsageCache(currentTime);
  let entry = toolUsageByConversation.get(conversationId);
  if (!entry) {
    while (toolUsageByConversation.size >= CLAUDE_WEB_SESSION_MAX) {
      const oldestKey = toolUsageByConversation.keys().next().value;
      if (typeof oldestKey !== "string") break;
      toolUsageByConversation.delete(oldestKey);
    }
    entry = {
      counts: new Map<string, number>(),
      expiresAt: currentTime + CLAUDE_WEB_SESSION_TTL_MS,
    };
    toolUsageByConversation.set(conversationId, entry);
  } else {
    entry.expiresAt = currentTime + CLAUDE_WEB_SESSION_TTL_MS;
  }
  for (const name of toolNames) {
    if (!name) continue;
    entry.counts.set(name, (entry.counts.get(name) ?? 0) + 1);
    globalToolUsage.set(name, (globalToolUsage.get(name) ?? 0) + 1);
  }
}

export function getClaudeWebToolUsageSummary(
  conversationId: string,
  limit = 10
): Array<{ name: string; count: number }> {
  const currentTime = now();
  const entry = toolUsageByConversation.get(conversationId);
  if (!entry || currentTime >= entry.expiresAt) {
    if (entry) toolUsageByConversation.delete(conversationId);
    return [];
  }
  return [...entry.counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([name, count]) => ({ name, count }));
}

export function getClaudeWebGlobalToolUsageSummary(
  limit = 10
): Array<{ name: string; count: number }> {
  return [...globalToolUsage.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([name, count]) => ({ name, count }));
}

export function __clearInMemoryClaudeWebSessionForTesting(): void {
  conversationCache.clear();
}

export function __resetClaudeWebSessionForTesting(): void {
  conversationCache.clear();
  toolUsageByConversation.clear();
  globalToolUsage.clear();
  const db = getClaudeWebSessionsDb();
  if (db) {
    try {
      db.prepare("DELETE FROM claude_web_sessions").run();
    } catch {
      // Ignore DB cleanup errors
    }
  }
}

export function __setClaudeWebSessionNowForTesting(value: number | null): void {
  testNow = value;
}
