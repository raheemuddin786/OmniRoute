import type { RegistryEntry } from "../../../shared.ts";

const CLAUDE_WEB_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

// The only models Claude Web serves: what a free claude.ai account can pick, in its
// picker order, with the limits, effort levels and thinking the picker reports
// (claude.ai bootstrap, 2026-12-07). Sonnet 5.5 and Haiku 5.5 have no thinking off switch. Opus 3 needs a
// paid plan and has no thinking; it is listed because Claude Code does not offer it.
export const claude_webProvider: RegistryEntry = {
  id: "claude-web",
  alias: "cw",
  format: "openai",
  executor: "claude-web",
  baseUrl: "https://claude.ai/api/organizations",
  authType: "apikey",
  authHeader: "cookie",
  // Claude Web has higher latency; give it a 300s provider-level timeout
  // (global FETCH_TIMEOUT_MS is 600s, but combo per-target default is 120s)
  timeoutMs: 300_000,
  models: [
    {
      id: "claude-sonnet-5-5",
      name: "Claude Sonnet 5.5 (web)",
      toolCalling: false,
      supportsReasoning: true,
      alwaysReasons: true,
      supportedThinkingEfforts: CLAUDE_WEB_EFFORTS,
      supportsXHighEffort: true,
      supportsVision: true,
      contextLength: 950000,
    },
    {
      id: "claude-haiku-5-5",
      name: "Claude Haiku 5.5 (web)",
      toolCalling: false,
      supportsReasoning: true,
      alwaysReasons: true,
      supportedThinkingEfforts: CLAUDE_WEB_EFFORTS,
      supportsXHighEffort: true,
      supportsVision: true,
      contextLength: 950000,
    },
    {
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5 (web)",
      toolCalling: false,
      supportsReasoning: true,
      supportedThinkingEfforts: ["low", "medium", "high", "xhigh", "max"],
      supportsXHighEffort: true,
      supportsVision: true,
      contextLength: 1000000,
      maxOutputTokens: 128000,
    },
    {
      id: "claude-opus-4-8",
      name: "Claude Opus 4.8 (web)",
      aliases: ["claude-3-opus", "claude-3-opus-20240229"],
      toolCalling: false,
    },
    { id: "claude-opus-4-7", name: "Claude Opus 4.7 (web)", toolCalling: false },
    { id: "claude-opus-4-6", name: "Claude Opus 4.6 (web)", toolCalling: false },
    {
      id: "claude-sonnet-5",
      name: "Claude Sonnet 5 (web)",
      aliases: ["claude-sonnet-5-web"],
      toolCalling: true,
    },
    {
      id: "claude-sonnet-5-5",
      name: "Claude Sonnet 5.5 (web)",
      aliases: ["claude-sonnet-5-web-5"],
      toolCalling: true,
      supportsReasoning: true,
      supportedThinkingEfforts: ["low", "medium", "high", "xhigh", "max"],
      supportsVision: true,
      contextLength: 1000000,
      maxOutputTokens: 128000,
    },
    {
      id: "claude-sonnet-4-6",
      name: "Claude Sonnet 4.6 (web)",
      aliases: [
        "claude-3-5-sonnet",
        "claude-3-5-sonnet-20241022",
        "claude-3-5-sonnet-20240620",
        "claude-3-5-sonnet-latest",
        "claude-3-7-sonnet",
        "claude-3-7-sonnet-20250219",
      ],
      toolCalling: true,
    },
    {
      id: "claude-haiku-4-5-20251001",
      name: "Claude Haiku 4.5 (web)",
      aliases: [
        "claude-3-haiku",
        "claude-3-haiku-20240307",
        "claude-3-5-haiku",
        "claude-3-5-haiku-20241022",
        "claude-3-5-haiku-latest",
        "claude-haiku-5",
        "claude-haiku-5-5",
      ],
      toolCalling: false,
      supportsReasoning: true,
      supportedThinkingEfforts: CLAUDE_WEB_EFFORTS,
      supportsXHighEffort: true,
      supportsVision: true,
      contextLength: 950000,
    },
    {
      id: "claude-3-opus-20240229",
      name: "Claude Opus 3 (web)",
      toolCalling: false,
      supportsReasoning: false,
      contextLength: 190000,
    },
  ],
};
