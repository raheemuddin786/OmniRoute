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

function inferIntent(text: string): TaskNode["intent"] {
  const lower = text.toLowerCase();
  if (/\b(code|implement|refactor|fix|debug|function|typescript|python|sql|test)\b/.test(lower)) {
    return "code";
  }
  if (/\b(search|find|lookup|research|investigate|fetch|read|docs)\b/.test(lower)) {
    return "research";
  }
  if (/\b(analyze|reason|plan|compare|evaluate|design|explain|why)\b/.test(lower)) {
    return "reasoning";
  }
  if (/\b(image|screenshot|diagram|chart|vision|picture)\b/.test(lower)) {
    return "vision";
  }
  return "general";
}

function matchRequiredTools(prompt: string, tools: ToolSpec[]): string[] {
  const lower = prompt.toLowerCase();
  return tools.filter((tool) => lower.includes(tool.name.toLowerCase())).map((tool) => tool.name);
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

function splitIntoSubtasks(prompt: string): string[] {
  // Check for numbered list items (e.g. "1. Do A\n2. Do B")
  const numberedLines = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^\d+[.)]\s+\S/.test(line));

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

const INTENT_MODEL_PATTERNS: Record<TaskNode["intent"], RegExp[]> = {
  code: [/\b(codex|coder|code)\b/i, /\b(sonnet|opus|claude)\b/i, /\b(deepseek|qwen)\b/i],
  reasoning: [/\b(o1|o3|o4|r1|reason|thinking)\b/i, /\b(opus|pro)\b/i],
  research: [/\b(sonar|perplexity|search)\b/i, /\b(gemini|pro|claude)\b/i],
  vision: [/\b(vision|vl)\b/i, /\b(gemini|gpt-4o|claude|sonnet|opus)\b/i],
  general: [],
};

function selectModelForTask(
  intent: TaskNode["intent"],
  requiredTools: string[],
  modelCandidates: string[] | undefined,
  defaultPreferred: string,
  defaultFallback: string | undefined
): { preferredModel: string; fallbackModel?: string } {
  if (!modelCandidates || modelCandidates.length <= 1) {
    return { preferredModel: defaultPreferred, fallbackModel: defaultFallback };
  }

  const patterns =
    requiredTools.length > 0 && intent === "general"
      ? INTENT_MODEL_PATTERNS.code
      : INTENT_MODEL_PATTERNS[intent];

  if (!patterns || patterns.length === 0) {
    return { preferredModel: defaultPreferred, fallbackModel: defaultFallback };
  }

  const scored = modelCandidates.map((candidate, index) => {
    let score = 0;
    patterns.forEach((pattern, tierIdx) => {
      if (pattern.test(candidate)) {
        score += (patterns.length - tierIdx) * 10;
      }
    });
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
  } = input;
  const toolSpecs = extractToolSpecs(tools);

  let userPrompt = "";
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      userPrompt = extractTextContent(messages[i]?.content);
      if (userPrompt) break;
    }
  }

  if (!userPrompt) {
    userPrompt = messages
      .map((m) => extractTextContent(m?.content))
      .filter(Boolean)
      .join("\n")
      .trim();
  }

  if (!userPrompt) {
    userPrompt = "Respond to the user request.";
  }

  const shouldDecompose =
    input.decompose === true ||
    (!input.interactive && !isInteractiveToolTurn(messages, input.endpointPath));
  const subtasks = shouldDecompose ? splitIntoSubtasks(userPrompt) : [userPrompt];
  return subtasks.map((subtask, index) => {
    const id = `task-${index + 1}`;
    const title = subtask.length > 60 ? `${subtask.slice(0, 57)}...` : subtask;
    const intent = inferIntent(subtask);
    const requiredTools = matchRequiredTools(subtask, toolSpecs);
    const { preferredModel: taskModel, fallbackModel: taskFallback } = selectModelForTask(
      intent,
      requiredTools,
      modelCandidates,
      preferredModel,
      fallbackModel
    );
    return TaskNodeSchema.parse({
      id,
      title,
      intent,
      prompt: subtask,
      dependencies: index > 0 ? [`task-${index}`] : [],
      requiredTools,
      preferredModel: taskModel,
      ...(taskFallback ? { fallbackModel: taskFallback } : {}),
      ...(modelCandidates && modelCandidates.length > 0 ? { modelCandidates } : {}),
    });
  });
}
