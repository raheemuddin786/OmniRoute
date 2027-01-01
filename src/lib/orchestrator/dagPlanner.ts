import { DEFAULT_ORCHESTRATOR_STRATEGY } from "@omniroute/open-sse/config/constants.ts";
import { TaskNodeSchema, ToolSpecSchema, type TaskNode, type ToolSpec } from "./types.ts";

export interface RawChatMessage {
  role?: string;
  content?: unknown;
}

export interface RawToolDefinition {
  type?: string;
  function?: {
    name?: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
  name?: string;
  description?: string;
  parameters?: Record<string, unknown>;
  input_schema?: Record<string, unknown>;
  tags?: string[];
  estimatedTokens?: number;
}

export interface DagPlannerInput {
  messages: RawChatMessage[];
  tools?: RawToolDefinition[];
  preferredModel?: string;
  fallbackModel?: string;
  modelCandidates?: string[];
  interactive?: boolean;
  endpointPath?: string | null;
  decompose?: boolean;
  /** When set, tier routing replaces the model-name heuristics. */
  tiers?: RouteTiers;
  /** Every model in the combo, healthy or not; used to word tier errors. */
  knownModels?: string[];
  onRoute?: (decision: RouteDecision) => void;
  /** Dynamic mode: returns models best first. Throw TierUnavailableError if none fits. */
  pick?: (tier: RouteTier, struggling: boolean, hasImages: boolean) => string[];
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part && typeof part.text === "string") {
          return part.text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  return "";
}

/**
 * Extract only the user's original prompt, filtering out vision bridge descriptions.
 * Vision bridge adds descriptions like: "[Image 1]: The image is... reads: 'USER_PROMPT'. The assistant's reply..."
 * We want to extract just the USER_PROMPT part.
 */
function extractUserPrompt(content: unknown): string {
  const text = extractTextContent(content);
  if (!text) return "";

  // Vision bridge descriptions contain: "reads: \"USER_PROMPT\"" or similar patterns
  // Extract the user's actual prompt from vision bridge descriptions
  const readsMatch = text.match(/reads:\s*["']([^"']+)["']/);
  if (readsMatch) {
    return readsMatch[1].trim();
  }

  // Also check for patterns like: "reads: USER_PROMPT" (without quotes)
  const readsUnquotedMatch = text.match(/reads:\s*([^.]+)/);
  if (readsUnquotedMatch) {
    return readsUnquotedMatch[1].trim();
  }

  // If no vision bridge pattern detected, return the original text
  return text;
}

function hasImageContent(messages: RawChatMessage[]): boolean {
  return messages.some((msg) => {
    if (!Array.isArray(msg?.content)) return false;
    return msg.content.some(
      (part) =>
        part &&
        typeof part === "object" &&
        "type" in part &&
        (part.type === "image_url" || part.type === "image")
    );
  });
}

function inferIntent(text: string, hasImages = false): TaskNode["intent"] {
  const lower = text.toLowerCase();
  if (hasImages || /\b(image|screenshot|diagram|chart|vision|picture)\b/.test(lower)) {
    return "vision";
  }
  if (
    /```/.test(text) ||
    /at\s+\S+\s+\([^)]+:\d+:\d+\)|Traceback \(most recent call last\)/.test(text) ||
    /\b(code|implement|refactor|debug|typescript|python|sql|unit test|stack trace)\b/.test(lower)
  ) {
    return "code";
  }
  if (/\b(search|lookup|research|investigate|fetch|documentation)\b/.test(lower)) {
    return "research";
  }
  if (/\b(analyze|reason|plan|compare|evaluate|design|explain)\b/.test(lower)) {
    return "reasoning";
  }
  return "general";
}

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "your",
  "what",
  "when",
  "where",
  "how",
  "can",
  "you",
  "please",
]);

function matchRequiredTools(prompt: string, tools: ToolSpec[]): string[] {
  const lower = prompt.toLowerCase();
  const promptTokens = lower
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));

  return tools
    .filter((tool) => {
      if (lower.includes(tool.name.toLowerCase())) return true;
      const descLower = (tool.description ?? "").toLowerCase();
      const tagsLower = tool.tags.map((t) => t.toLowerCase());
      return promptTokens.some(
        (tok) => descLower.includes(tok) || tagsLower.some((tag) => tag.includes(tok))
      );
    })
    .map((tool) => tool.name);
}

function isInteractiveToolTurn(messages: RawChatMessage[], endpointPath?: string | null): boolean {
  if (endpointPath === "/v1/messages") return true;
  return messages.some((msg) => {
    if (msg?.role === "assistant" || msg?.role === "tool") return true;
    if (Array.isArray(msg?.content)) {
      return msg.content.some(
        (part) =>
          part &&
          typeof part === "object" &&
          "type" in part &&
          (part.type === "tool_use" || part.type === "tool_result")
      );
    }
    return false;
  });
}

const MAX_SUBTASKS = 8;

export function splitIntoSubtasks(prompt: string): string[] {
  // Check for top-level numbered list items (e.g. "1. Do A\n2. Do B") with no leading whitespace
  const numberedLines = prompt
    .split(/\r?\n/)
    .filter((line) => /^\d+[.)]\s+\S/.test(line))
    .slice(0, MAX_SUBTASKS);

  if (numberedLines.length >= 2) {
    return numberedLines.map((line) => line.replace(/^\d+[.)]\s+/, "").trim());
  }

  return [prompt];
}

/**
 * Normalizes raw OpenAI/Anthropic-style tool definitions into `ToolSpec[]`.
 */
export function extractToolSpecs(tools: RawToolDefinition[] = []): ToolSpec[] {
  const specs: ToolSpec[] = [];
  for (const raw of tools) {
    const name = raw.function?.name ?? raw.name;
    if (!name || typeof name !== "string") continue;
    const description = raw.function?.description ?? raw.description ?? "";
    const parameters = raw.function?.parameters ?? raw.parameters ?? raw.input_schema;
    specs.push(
      ToolSpecSchema.parse({
        name,
        description,
        ...(parameters && typeof parameters === "object" ? { parameters } : {}),
        tags: Array.isArray(raw.tags) ? raw.tags : [],
        estimatedTokens: typeof raw.estimatedTokens === "number" ? raw.estimatedTokens : 150,
      })
    );
  }
  return specs;
}

/**
 * Extracts system and prior conversation messages as context chunks for the DAG runner.
 */
export function extractContextChunks(
  messages: RawChatMessage[]
): Array<{ id: string; text: string; tags?: string[] }> {
  const chunks: Array<{ id: string; text: string; tags?: string[] }> = [];
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }

  messages.forEach((msg, idx) => {
    if (idx === lastUserIdx) return;
    const text = extractTextContent(msg?.content);
    if (!text) return;
    const role = msg?.role ?? "context";
    chunks.push({
      id: `msg-${idx}`,
      text: `[${role}]: ${text}`,
      tags: [role],
    });
  });

  return chunks;
}

function estimateContextLength(messages: RawChatMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += extractTextContent(m?.content).length;
  }
  return total;
}

function isLightweightModel(candidate: string): boolean {
  return /\b(mini|flash|haiku|nano|lite|8b|7b|3b|1b)\b/i.test(candidate);
}

function isHighCapabilityModel(candidate: string): boolean {
  return /\b(opus|sonnet|pro|o1|o3|o4|r1|codex|coder|deepseek|gpt-4|gpt-5|claude)\b/i.test(
    candidate
  );
}

function selectModelForTask(
  intent: TaskNode["intent"],
  requiredTools: string[],
  contextLength: number,
  modelCandidates: string[] | undefined,
  defaultPreferred: string,
  defaultFallback: string | undefined
): { preferredModel: string; fallbackModel?: string } {
  if (!modelCandidates || modelCandidates.length === 0) {
    // Even with one candidate, proceed to scoring to get potential fallback
    return { preferredModel: defaultPreferred, fallbackModel: defaultFallback };
  }

  const isHighStakes = intent !== "general" || requiredTools.length > 0 || contextLength > 12000;

  const scored = modelCandidates.map((candidate, index) => {
    let score = 0;
    const lightweight = isLightweightModel(candidate);
    const highCap = isHighCapabilityModel(candidate);

    if (isHighStakes) {
      if (highCap) score += 20;
      if (!lightweight) score += 10;
    } else {
      // Short, general turns prefer fast/lightweight models
      if (lightweight) score += 15;
    }

    // Bonus for explicit specialization when present
    if (intent === "code" && /\b(codex|coder|code|sonnet|deepseek)\b/i.test(candidate)) {
      score += 15;
    } else if (
      intent === "reasoning" &&
      /\b(o1|o3|o4|r1|reason|thinking|opus)\b/i.test(candidate)
    ) {
      score += 15;
    } else if (
      intent === "research" &&
      /\b(sonar|perplexity|search|gemini|pro)\b/i.test(candidate)
    ) {
      score += 15;
    } else if (intent === "vision" && /\b(vision|vl|gemini|gpt-4o|claude)\b/i.test(candidate)) {
      score += 15;
    }

    return { candidate, score, index };
  });

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const selected = scored[0].candidate;
  const nextBest = scored.find((s) => s.candidate !== selected)?.candidate ?? defaultFallback;
  return {
    preferredModel: selected,
    ...(nextBest && nextBest !== selected ? { fallbackModel: nextBest } : {}),
  };
}

export type RouteTier = "basic" | "coding" | "reasoning";

/** Operator-configured model string(s) per tier, in order of preference. */
export type RouteTiers = Partial<Record<RouteTier, string | string[]>>;

/** Tier routing has no usable model. There is deliberately no fallback to another tier. */
export class TierUnavailableError extends Error {}

export interface RouteDecision {
  tier: RouteTier;
  reason: string;
  model: string;
}

type LooseRecord = Record<string, unknown>;

function asRecords(value: unknown): LooseRecord[] {
  return Array.isArray(value)
    ? value.filter((v): v is LooseRecord => Boolean(v) && typeof v === "object")
    : [];
}

/**
 * Evidence that the current model is struggling, read from the turns since the latest
 * user text message. Stateless: it stays true for the rest of that tool loop.
 */
export function findStruggle(messages: RawChatMessage[]): string | null {
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user" && extractTextContent(messages[i]?.content)) {
      start = i + 1;
      break;
    }
  }

  let toolErrors = 0;
  const calls = new Map<string, number>();
  const countCall = (name: unknown, args: unknown) => {
    const key = `${String(name)}:${typeof args === "string" ? args : JSON.stringify(args ?? {})}`;
    calls.set(key, (calls.get(key) ?? 0) + 1);
  };

  for (const msg of messages.slice(start)) {
    for (const part of asRecords(msg?.content)) {
      if (part.type === "tool_result" && part.is_error === true) toolErrors++;
      if (part.type === "tool_use") countCall(part.name, part.input);
    }
    if (msg?.role === "tool" && /^\s*(error\b|traceback)/i.test(extractTextContent(msg.content))) {
      toolErrors++;
    }
    for (const call of asRecords((msg as LooseRecord)?.tool_calls)) {
      const fn = call.function as LooseRecord | undefined;
      countCall(fn?.name, fn?.arguments);
    }
  }

  if (toolErrors >= 2) return `${toolErrors} tool errors`;
  if ([...calls.values()].some((n) => n >= 3)) return "same tool call repeated 3 times";
  return null;
}

/** Cheap rules. Anything doubtful goes to a stronger tier, never to basic. */
export function chooseTier(
  intent: TaskNode["intent"],
  prompt: string,
  hasTools: boolean,
  hasImages: boolean,
  contextLength: number,
  struggle: string | null
): { tier: RouteTier; reason: string } {
  if (struggle) return { tier: "reasoning", reason: `escalated: ${struggle}` };
  if (hasImages || prompt.length > 400 || contextLength > 12000) {
    return { tier: "reasoning", reason: "images or large input" };
  }
  if (intent === "reasoning" || intent === "research") {
    return { tier: "reasoning", reason: `${intent} request` };
  }
  if (intent === "code" || /\b(fix|bug|error|failing|crash)\b/i.test(prompt)) {
    return { tier: "coding", reason: "coding request" };
  }
  if (hasTools) return { tier: "coding", reason: "tools available" };
  return { tier: "basic", reason: "short plain request" };
}

/** First healthy model of the tier, or an error saying exactly why there is none. */
function pickTierModel(
  tier: RouteTier,
  tiers: RouteTiers,
  healthy: string[],
  known: string[]
): string {
  const configured = [tiers[tier] ?? []].flat().filter(Boolean);
  if (configured.length === 0) {
    throw new TierUnavailableError(`No models configured for the "${tier}" tier`);
  }
  const model = configured.find((m) => healthy.includes(m));
  if (model) return model;
  if (!configured.some((m) => known.includes(m))) {
    throw new TierUnavailableError(
      `The "${tier}" tier models are not active targets of this combo: ${configured.join(", ")}`
    );
  }
  throw new TierUnavailableError(
    `All "${tier}" tier models are exhausted or unavailable for this request: ${configured.join(", ")}`
  );
}

/**
 * Converts chat `messages[]` + `tools[]` into an ordered `TaskNode[]` DAG.
 */
export function planDag(input: DagPlannerInput): TaskNode[] {
  const {
    messages,
    tools = [],
    preferredModel = DEFAULT_ORCHESTRATOR_STRATEGY,
    fallbackModel,
    modelCandidates,
    tiers,
    onRoute,
    knownModels,
    pick,
  } = input;
  const toolSpecs = extractToolSpecs(tools);

  let userPrompt = "";
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      userPrompt = extractUserPrompt(messages[i]?.content);
      if (userPrompt) break;
    }
  }

  if (!userPrompt) {
    userPrompt = messages
      .map((m) => extractUserPrompt(m?.content))
      .filter(Boolean)
      .join("\n")
      .trim();
  }

  if (!userPrompt) {
    userPrompt = "Respond to the user request.";
  }

  const contextLength = estimateContextLength(messages);
  const hasImages = hasImageContent(messages);
  const shouldDecompose =
    input.decompose === true ||
    (!input.interactive && !isInteractiveToolTurn(messages, input.endpointPath));
  const subtasks = shouldDecompose ? splitIntoSubtasks(userPrompt) : [userPrompt];
  const struggle = tiers || pick ? findStruggle(messages) : null;
  return subtasks.map((subtask, index) => {
    const id = `task-${index + 1}`;
    const title = subtask.length > 60 ? `${subtask.slice(0, 57)}...` : subtask;
    const intent = inferIntent(subtask, hasImages);
    const requiredTools = matchRequiredTools(subtask, toolSpecs);
    let rankedModels: string[] | undefined;
    let selection: { preferredModel: string; fallbackModel?: string };
    if (tiers || pick) {
      const { tier, reason } = chooseTier(
        inferIntent(subtask),
        subtask,
        toolSpecs.length > 0,
        hasImages,
        contextLength,
        struggle
      );
      const healthy = modelCandidates ?? [];
      const ranked = pick
        ? pick(tier, struggle !== null, hasImages)
        : [pickTierModel(tier, tiers as RouteTiers, healthy, knownModels ?? healthy)];
      const [model, next] = ranked;
      rankedModels = ranked;
      selection = { preferredModel: model, ...(next ? { fallbackModel: next } : {}) };
      onRoute?.({ tier, reason, model });
    } else {
      selection = selectModelForTask(
        intent,
        requiredTools,
        contextLength,
        modelCandidates,
        preferredModel,
        fallbackModel
      );
    }
    const { preferredModel: taskModel, fallbackModel: taskFallback } = selection;
    return TaskNodeSchema.parse({
      id,
      title,
      intent,
      prompt: subtask,
      dependencies: index > 0 ? [`task-${index}`] : [],
      requiredTools,
      preferredModel: taskModel,
      ...(taskFallback ? { fallbackModel: taskFallback } : {}),
      // Tier mode pins the runner to the chosen model; dynamic mode (`pick`) keeps top 10 + 1 per distinct provider.
      ...(pick && rankedModels
        ? {
            modelCandidates: Array.from(
              new Set([
                ...rankedModels.slice(0, 10),
                ...(() => {
                  const seenProviders = new Set<string>();
                  const diverse: string[] = [];
                  for (const m of rankedModels) {
                    const p = m.includes("/") ? m.split("/")[0] : m;
                    if (!seenProviders.has(p)) {
                      seenProviders.add(p);
                      diverse.push(m);
                    }
                  }
                  return diverse;
                })(),
              ])
            ),
          }
        : tiers
          ? { modelCandidates: [taskModel] }
          : modelCandidates && modelCandidates.length > 0
            ? { modelCandidates }
            : {}),
    });
  });
}
