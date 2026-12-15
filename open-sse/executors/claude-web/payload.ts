// Pure Claude-web payload construction (types + transforms).
// Extracted verbatim from claude-web.ts. No host state, no fetch/auth.
import {
  extractClaudeWebAttachments,
  extractClaudeWebImages,
  sanitizeClaudeWebLocalImageMarkers,
} from "./attachments.ts";
import { randomUUID } from "crypto";
import { claude_webProvider } from "../../config/providers/registry/claude/web/index.ts";

// Default model when not specified
export const DEFAULT_CLAUDE_MODEL = "claude-haiku-5-5";

// Build SSOT catalog and alias lookup map directly from the provider registry definition
export const CLAUDE_WEB_MODEL_MAP = new Map<string, string>();
for (const entry of claude_webProvider.models || []) {
  if (entry.id) {
    CLAUDE_WEB_MODEL_MAP.set(entry.id.toLowerCase(), entry.id);
    for (const effort of entry.supportedThinkingEfforts || []) {
      CLAUDE_WEB_MODEL_MAP.set(`${entry.id.toLowerCase()}-${effort.toLowerCase()}`, entry.id);
    }
  }
  for (const alias of entry.aliases || []) {
    CLAUDE_WEB_MODEL_MAP.set(alias.toLowerCase(), entry.id);
    for (const effort of entry.supportedThinkingEfforts || []) {
      CLAUDE_WEB_MODEL_MAP.set(`${alias.toLowerCase()}-${effort.toLowerCase()}`, entry.id);
    }
  }
}

/**
 * Normalizes an API-format, snapshot, or legacy model identifier to a model ID
 * supported by Claude.ai's web catalog. Backed deterministically by the provider registry SSOT.
 */
export function normalizeClaudeWebModel(model: string | null | undefined): string {
  if (!model || typeof model !== "string") {
    return DEFAULT_CLAUDE_MODEL;
  }
  let trimmed = model.trim().toLowerCase();
  if (trimmed.includes("/")) {
    trimmed = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  }
  const match = CLAUDE_WEB_MODEL_MAP.get(trimmed);
  if (match) {
    return match;
  }
  const lastDash = trimmed.lastIndexOf("-");
  if (lastDash >= 0) {
    const baseCandidate = trimmed.slice(0, lastDash);
    const suffix = trimmed.slice(lastDash + 1);
    if ((CLAUDE_WEB_REASONING_EFFORTS as readonly string[]).includes(suffix)) {
      const baseMatch = CLAUDE_WEB_MODEL_MAP.get(baseCandidate);
      if (baseMatch) return baseMatch;
    }
  }
  return DEFAULT_CLAUDE_MODEL;
}

export type ClaudeWebOperation = "completion" | "retry_completion";

export interface ClaudeWebTurnFields {
  operation: ClaudeWebOperation;
  prompt: string;
  timezone: string;
  locale: string;
  parentMessageUuid?: string;
  humanMessageUuid?: string;
  assistantMessageUuid: string;
  isNewConversation: boolean;
  toolStates?: unknown[];
}

export interface ClaudeWebRequestPayload {
  prompt: string;
  model: string;
  timezone: string;
  /** Copied from a captured UI payload by the browser transport; the web client no longer sends it. */
  personalized_styles?: unknown[];
  locale: string;
  tools: Array<{
    name?: string;
    description?: string;
    input_schema?: Record<string, unknown>;
    integration_name?: string;
    is_mcp_app?: boolean;
    type?: string;
  }>;
  turn_message_uuids: {
    human_message_uuid?: string;
    assistant_message_uuid: string;
  };
  parent_message_uuid?: string;
  attachments: unknown[];
  effort: string;
  files: unknown[];
  sync_sources: unknown[];
  completion_request_id: string;
  rendering_mode: string;
  thinking_mode: string;
  tool_states?: unknown[];
  create_conversation_params?: {
    name: string;
    model: string;
    include_conversation_preferences: boolean;
    paprika_mode: unknown;
    compass_mode: unknown;
    is_temporary: boolean;
    enabled_imagine: boolean;
    tool_search_mode: string;
  };
}

/**
 * Stream chunk from Claude Web API
 */
export interface ClaudeWebStreamChunk {
  type?: string;
  index?: number;
  completion?: string;
  stop_reason?: string | null;
  model?: string;
  delta?: {
    type?: string;
    text?: string;
  };
  [key: string]: unknown;
}

type ClaudeWebTool = ClaudeWebRequestPayload["tools"][number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function transformOpenAiTool(candidate: unknown): ClaudeWebTool | null {
  if (!isRecord(candidate) || candidate.type !== "function" || !isRecord(candidate.function)) {
    return null;
  }

  const definition = candidate.function;
  if (typeof definition.name !== "string" || !definition.name.trim()) return null;

  const description =
    typeof definition.description === "string" && definition.description.trim()
      ? definition.description
      : undefined;
  const schemaCandidate = definition.parameters ?? definition.input_schema;
  const inputSchema = isRecord(schemaCandidate) ? schemaCandidate : undefined;

  return {
    name: definition.name.trim(),
    ...(description ? { description } : {}),
    ...(inputSchema ? { input_schema: inputSchema } : {}),
  };
}

/**
 * Generate UUIDs for turn message tracking
 */
export function generateMessageUUIDs() {
  return {
    human_message_uuid: randomUUID(),
    assistant_message_uuid: randomUUID(),
  };
}

/**
 * Convert caller-provided OpenAI function tools to Claude Web tool definitions.
 *
 * Claude's own browser tools are account- and rollout-dependent. Inventing a
 * static list makes the request diverge from the authenticated UI, so only
 * explicit, structurally valid caller tools are forwarded here.
 */
export function transformOpenAiTools(tools: unknown): ClaudeWebRequestPayload["tools"] {
  if (!Array.isArray(tools)) return [];

  const transformed: ClaudeWebRequestPayload["tools"] = [];
  for (const candidate of tools) {
    const transformedTool = transformOpenAiTool(candidate);
    if (transformedTool) transformed.push(transformedTool);
  }

  return transformed;
}

/**
 * Get default personalized style with optional system prompt injection
 * System prompts are injected into the personalized style prompt field
 * to avoid being treated as user content by Claude Web
 */
export function getDefaultPersonalizedStyle(
  systemPrompt?: string
): ClaudeWebRequestPayload["personalized_styles"] {
  const basePrompt = systemPrompt ? `${systemPrompt}\n\nNormal` : "Normal\n";
  return [
    {
      type: "default",
      key: "Default",
      name: "Normal",
      nameKey: "normal_style_name",
      prompt: basePrompt,
      summary: "Default responses from Claude",
      summaryKey: "normal_style_summary",
      isDefault: true,
    },
  ];
}

/**
 * Detect whether an OpenAI-shape request body signals a desire for
 * reasoning / extended thinking — a top-level `reasoning_effort` string,
 * a Responses-API-style `reasoning.effort`, or a native Claude
 * `thinking: { type: "enabled" }` passthrough. Mirrors the same
 * effort-extraction shape used by `sanitizeReasoningEffortForProvider`
 * (open-sse/executors/base/reasoningEffort.ts) so a client already setting
 * reasoning_effort for other providers gets the same signal here.
 *
 * Before this, `transformToClaude` hardcoded `thinking_mode: "off"` —
 * Claude Web could never be asked for extended thinking, and any
 * `thinking_delta` reasoning the upstream might otherwise emit was moot
 * because it was never requested in the first place (#6662).
 */
export function wantsExtendedThinking(body: Record<string, unknown>): boolean {
  return resolveClaudeWebReasoningEffort(body) !== null;
}

const CLAUDE_WEB_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
// The effort the claude.ai picker preselects for an always-on thinking model.
const CLAUDE_WEB_DEFAULT_EFFORT = "medium";

/**
 * Resolve the caller's explicit reasoning level into the effort values
 * accepted by Claude Web. An explicit `none` disables thinking, while a
 * native `thinking: { type: "enabled" }` request uses the existing low
 * default when no graduated effort was supplied.
 */
export function resolveClaudeWebReasoningEffort(
  body: Record<string, unknown>
): (typeof CLAUDE_WEB_REASONING_EFFORTS)[number] | null {
  const reasoning =
    body.reasoning && typeof body.reasoning === "object" && !Array.isArray(body.reasoning)
      ? (body.reasoning as Record<string, unknown>)
      : null;
  const effort = body.reasoning_effort ?? reasoning?.effort;
  if (typeof effort === "string" && effort.trim()) {
    const normalized = effort.trim().toLowerCase();
    if (normalized === "none") return null;
    if ((CLAUDE_WEB_REASONING_EFFORTS as readonly string[]).includes(normalized)) {
      return normalized as (typeof CLAUDE_WEB_REASONING_EFFORTS)[number];
    }
  }
  const thinking = body.thinking;
  if (thinking && typeof thinking === "object" && !Array.isArray(thinking)) {
    if ((thinking as Record<string, unknown>).type === "enabled") return "low";
  }
  return null;
}

function contentPartText(part: unknown): string {
  if (!isRecord(part)) return "";
  if (typeof part.text === "string") return part.text;
  if (part.type === "image" || part.type === "image_url" || part.type === "input_image") {
    return "[Image]";
  }
  if ("content" in part) {
    const nested = messageText(part.content);
    if (nested.trim()) return nested;
    if (part.type === "tool_result") return "[Tool Result]";
  }
  return "";
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(contentPartText).filter(Boolean).join("\n");
}

const DEFAULT_MAX_CLAUDE_WEB_HISTORY_CHARS = 80_000;

function getMaxClaudeWebHistoryChars(): number {
  const raw = Number(process.env.OMNIROUTE_CLAUDE_WEB_MAX_HISTORY_CHARS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_MAX_CLAUDE_WEB_HISTORY_CHARS;
}

function buildPromptFromMessages(messages: unknown[]): string {
  const maxChars = getMaxClaudeWebHistoryChars();
  const entries: Array<{ role: string; text: string }> = [];
  for (const candidate of messages) {
    if (!isRecord(candidate)) continue;
    const role = candidate.role;
    if (role !== "user" && role !== "tool") continue;
    const text = messageText(candidate.content);
    if (text) entries.push({ role, text });
  }
  if (entries.length <= 1) return entries[0]?.text ?? "";

  let totalChars = entries.reduce((sum, e, idx) => sum + e.text.length + (idx > 0 ? 2 : 0), 0);
  const keep = new Array<boolean>(entries.length).fill(true);

  // Drop oldest tool-result noise first, preserving first and latest turns
  for (let i = 1; i < entries.length - 1 && totalChars > maxChars; i++) {
    if (entries[i].role === "tool") {
      keep[i] = false;
      totalChars -= entries[i].text.length + 2;
    }
  }
  // If still over cap, drop oldest middle user turns
  for (let i = 1; i < entries.length - 1 && totalChars > maxChars; i++) {
    if (keep[i]) {
      keep[i] = false;
      totalChars -= entries[i].text.length + 2;
    }
  }

  return entries
    .filter((_, idx) => keep[idx])
    .map((e) => e.text)
    .join("\n\n");
}

function latestUserPrompt(messages: unknown[]): string {
  let prompt = "";
  for (const candidate of messages) {
    if (!isRecord(candidate) || candidate.role !== "user") continue;
    prompt = messageText(candidate.content);
  }
  return prompt;
}

function defaultTurn(prompt: string): ClaudeWebTurnFields {
  const messageUuids = generateMessageUUIDs();
  return {
    operation: "completion",
    prompt,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    locale: "en-US",
    humanMessageUuid: messageUuids.human_message_uuid,
    assistantMessageUuid: messageUuids.assistant_message_uuid,
    isNewConversation: true,
  };
}

function createConversationParams(model: string, thinkingMode: string) {
  return {
    name: "",
    model,
    include_conversation_preferences: true,
    paprika_mode: thinkingMode === "off" ? null : thinkingMode,
    compass_mode: null,
    tool_search_mode: "auto",
    is_temporary: true,
    enabled_imagine: true,
  };
}

/**
 * Claude Web serves only the models its registry lists, and sends the thinking
 * mode the claude.ai picker offers for each: an always-on model has no off
 * switch, the others think only when an effort is asked for.
 */
export function findClaudeWebListedModel(model: string) {
  const id = model.trim().toLowerCase();
  return claude_webProvider.models.find((entry) => entry.id === id);
}

function resolveClaudeWebThinkingMode(
  model: string,
  reasoningEffort: ReturnType<typeof resolveClaudeWebReasoningEffort>
): { effort: string; thinkingMode: string } {
  const listed = findClaudeWebListedModel(model);
  if (!listed) throw new Error("Claude Web does not offer this model");
  if (listed.alwaysReasons) {
    return { effort: reasoningEffort ?? CLAUDE_WEB_DEFAULT_EFFORT, thinkingMode: "auto" };
  }
  if (!reasoningEffort || !listed.supportsReasoning) return { effort: "low", thinkingMode: "off" };
  return { effort: reasoningEffort, thinkingMode: "auto" };
}

function extractSystemPrompt(messages: unknown[]): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  const systemParts: string[] = [];
  for (const candidate of messages) {
    if (!isRecord(candidate)) continue;
    if (candidate.role === "system") {
      const text = messageText(candidate.content);
      if (text) systemParts.push(text);
    }
  }
  return systemParts.length > 0 ? systemParts.join("\n\n") : undefined;
}

function currentTurnMessages(messages: unknown[]): unknown[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (isRecord(m) && m.role === "assistant") {
      return messages.slice(i + 1);
    }
  }
  return messages;
}

function buildClaudeWebPayload(
  body: Record<string, unknown>,
  model: string,
  reasoningEffort: ReturnType<typeof resolveClaudeWebReasoningEffort>,
  turn: ClaudeWebTurnFields
): ClaudeWebRequestPayload {
  const thinking = resolveClaudeWebThinkingMode(model, reasoningEffort);
  const allMessages = Array.isArray(body.messages) ? body.messages : [];
  const systemPrompt = extractSystemPrompt(allMessages);
  // Continuing an existing claude.ai conversation already has prior turns'
  // attachments and uploaded files on the server; only attach current-turn items.
  const attachmentSource = turn.isNewConversation ? allMessages : currentTurnMessages(allMessages);
  // Field order follows the request the claude.ai web client sends.
  return {
    prompt: sanitizeClaudeWebLocalImageMarkers(turn.prompt),
    ...(turn.parentMessageUuid ? { parent_message_uuid: turn.parentMessageUuid } : {}),
    timezone: turn.timezone,
    personalized_styles: getDefaultPersonalizedStyle(systemPrompt),
    locale: turn.locale,
    model,
    effort: thinking.effort,
    thinking_mode: thinking.thinkingMode,
    turn_message_uuids: {
      ...(turn.humanMessageUuid ? { human_message_uuid: turn.humanMessageUuid } : {}),
      assistant_message_uuid: turn.assistantMessageUuid,
    },
    attachments: extractClaudeWebAttachments(attachmentSource),
    files: extractClaudeWebImages(attachmentSource),
    sync_sources: [],
    completion_request_id: randomUUID(),
    rendering_mode: "messages",
    ...(turn.isNewConversation
      ? { create_conversation_params: createConversationParams(model, thinking.thinkingMode) }
      : {}),
    tools: transformOpenAiTools(body.tools),
    ...(turn.toolStates ? { tool_states: turn.toolStates } : {}),
  };
}

/**
 * Transform OpenAI format to Claude Web format
 */
export function transformToClaude(
  body: Record<string, unknown>,
  model: string,
  turn?: ClaudeWebTurnFields
): ClaudeWebRequestPayload {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  let reasoningEffort = resolveClaudeWebReasoningEffort(body);
  if (!reasoningEffort && typeof model === "string") {
    const trimmed = model.trim().toLowerCase();
    const lastDash = trimmed.lastIndexOf("-");
    if (lastDash >= 0) {
      const suffix = trimmed.slice(lastDash + 1);
      if ((CLAUDE_WEB_REASONING_EFFORTS as readonly string[]).includes(suffix)) {
        reasoningEffort = suffix as (typeof CLAUDE_WEB_REASONING_EFFORTS)[number];
      }
    }
  }
  const resolvedModel = normalizeClaudeWebModel(model);
  const prompt = turn?.prompt ?? (buildPromptFromMessages(messages) || latestUserPrompt(messages));
  const resolvedTurn = turn ?? defaultTurn(prompt);

  if (resolvedTurn.operation === "completion" && !resolvedTurn.prompt.trim()) {
    throw new Error("No user message found in request");
  }

  return buildClaudeWebPayload(body, resolvedModel, reasoningEffort, resolvedTurn);
}

/**
 * Transform Claude Web response to OpenAI format.
 *
 * `kind` selects which delta field carries `claudeContent`: `"content"`
 * (default, preserves the original call sites) or `"reasoning"` — the
 * latter maps Claude's `thinking_delta` text onto `delta.reasoning_content`,
 * the same field the real-Anthropic-API translator uses
 * (open-sse/translator/response/claude-to-openai.ts) so downstream clients
 * (Claude Code, Cursor, etc.) render it as the thinking panel instead of
 * silently dropping it (#6662).
 */
export function transformFromClaude(
  claudeContent: string,
  model: string,
  stopReason?: string,
  kind: "content" | "reasoning" = "content"
): Record<string, unknown> {
  const delta: Record<string, string> =
    kind === "reasoning" ? { reasoning_content: claudeContent } : { content: claudeContent };
  return {
    id: `chatcmpl-${Date.now()}`,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        delta,
        finish_reason: stopReason === "end_turn" ? "stop" : null,
        logprobs: null,
      },
    ],
  };
}
