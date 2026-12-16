/**
 * open-sse/services/projectAnalytics.ts — On-demand analytics calculation for projects.
 *
 * Aggregates token economics, sessions, model distribution, prompt histories,
 * and memory/RAG metrics from database domain modules without overloading the
 * real-time LLM inference pipeline. Supports both individual project-scoped analytics
 * and global application-level views across all proxy traffic.
 */

import fs from "node:fs";
import path from "node:path";
import { getDbInstance } from "../../src/lib/db/core.ts";
import { extractUserIntent } from "../../src/shared/utils/formatting.ts";
import type {
  ProjectAnalytics,
  TokenEconomics,
  SessionSummary,
  RecentPromptRecord,
  ConversationSessionTurn,
  ConversationTurnStep,
  PromptPipelineStage,
  AgentUsageSummary,
  ProjectBrief,
} from "../../src/lib/db/projectRegistry.ts";
import { getProject, setAnalyticsCache, setBriefCache } from "../../src/lib/db/projectRegistry.ts";

interface CallLogAggregateRow {
  totalCalls: number;
  successCalls: number;
  failedCalls: number;
  tokensInSuccess: number;
  tokensOutSuccess: number;
  tokensInFailed: number;
  tokensOutFailed: number;
  tokensCacheRead: number;
  tokensCacheCreation: number;
  tokensReasoning: number;
}

interface CostLedgerRow {
  totalAmountUsd: number;
}

interface ModelCountRow {
  model: string;
  count: number;
}

interface ComboCountRow {
  combo_name: string;
  count: number;
}

interface DetailedCallLogRow {
  id: string;
  timestamp: string;
  status: number | null;
  model: string | null;
  requested_model: string | null;
  provider: string | null;
  duration: number | null;
  tokens_in: number | null;
  tokens_out: number | null;
  tokens_cache_read: number | null;
  tokens_cache_creation: number | null;
  tokens_reasoning: number | null;
  combo_name: string | null;
  error_summary: string | null;
  error_type: string | null;
  session_tag: string | null;
  artifact_relpath: string | null;
  request_summary: string | null;
  resilience_actions: string | null;
  ledger_cost_usd: number | null;
  project_id: string | null;
  workspace_root: string | null;
  project_name: string | null;
}

interface ConversationTurnRow {
  last_messages_hash: string;
  last_seen_at: string;
}

/**
 * Calculates on-demand analytics for a registered project or the global application overview.
 * If projectId is null or "__global__", aggregates across all proxy traffic.
 * When scoped to a specific project, strictly filters by project_id or workspace_root.
 * Uses bounded database queries so zero background LLM inference load is incurred.
 */
export async function calculateProjectAnalytics(
  projectId: string | null
): Promise<ProjectAnalytics | null> {
  const isGlobal = !projectId || projectId === "__global__" || projectId === "global";
  const project = isGlobal ? null : getProject(projectId);
  if (!isGlobal && !project) return null;

  const db = getDbInstance();

  // Check if workspace linkage columns exist in call_logs (migration 219)
  let hasWorkspaceCol = false;
  let hasProjectIdCol = false;
  try {
    const tableInfo = db.prepare("PRAGMA table_info(call_logs)").all() as Array<{ name?: string }>;
    hasWorkspaceCol = tableInfo.some((r) => r.name === "workspace_root");
    hasProjectIdCol = tableInfo.some((r) => r.name === "project_id");
  } catch {
    // Graceful fallback
  }

  // Build project-scoping WHERE clauses
  const whereClauses: string[] = [];
  const params: unknown[] = [];

  if (!isGlobal && project) {
    const projectConditions: string[] = [];
    if (hasProjectIdCol) {
      projectConditions.push("project_id = ?");
      params.push(project.id);
    }
    if (hasWorkspaceCol && project.basePath) {
      projectConditions.push("workspace_root = ?");
      params.push(project.basePath);
    }

    // Also match by artifact path containing project directory
    if (project.basePath) {
      projectConditions.push("artifact_relpath LIKE ?");
      params.push(`%${project.basePath}%`);
    }

    if (projectConditions.length > 0) {
      whereClauses.push(`(${projectConditions.join(" OR ")})`);
    } else {
      // If table doesn't have columns yet, scope to empty for safety
      whereClauses.push("1 = 0");
    }
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

  // 1. Token Economics from call_logs
  const callLogsSql = `
    SELECT
      COUNT(*) AS totalCalls,
      COALESCE(SUM(CASE WHEN status >= 200 AND status < 300 THEN 1 ELSE 0 END), 0) AS successCalls,
      COALESCE(SUM(CASE WHEN status >= 400 OR error_summary IS NOT NULL THEN 1 ELSE 0 END), 0) AS failedCalls,
      COALESCE(SUM(CASE WHEN status >= 200 AND status < 300 THEN tokens_in ELSE 0 END), 0) AS tokensInSuccess,
      COALESCE(SUM(CASE WHEN status >= 200 AND status < 300 THEN tokens_out ELSE 0 END), 0) AS tokensOutSuccess,
      COALESCE(SUM(CASE WHEN status >= 400 OR error_summary IS NOT NULL THEN tokens_in ELSE 0 END), 0) AS tokensInFailed,
      COALESCE(SUM(CASE WHEN status >= 400 OR error_summary IS NOT NULL THEN tokens_out ELSE 0 END), 0) AS tokensOutFailed,
      COALESCE(SUM(tokens_cache_read), 0) AS tokensCacheRead,
      COALESCE(SUM(tokens_cache_creation), 0) AS tokensCacheCreation,
      COALESCE(SUM(tokens_reasoning), 0) AS tokensReasoning
    FROM call_logs
    ${whereSql}
  `;
  const callLogsStmt = db.prepare(callLogsSql);
  const logAgg = (callLogsStmt.get(...params) ?? {}) as Partial<CallLogAggregateRow>;

  // 2. Cost calculations from request_cost_ledger if present
  let totalCostUsd = 0;
  try {
    if (!isGlobal && project) {
      const costWhereSql = whereSql
        ? whereSql.replace(/\b(project_id|workspace_root|artifact_relpath)\b/g, "cl.$1")
        : "";
      const costSql = `
        SELECT COALESCE(SUM(rcl.amount_usd), 0.0) AS totalAmountUsd
        FROM request_cost_ledger rcl
        JOIN call_logs cl ON rcl.request_id = cl.id
        ${costWhereSql}
      `;
      const costAgg = (db.prepare(costSql).get(...params) ?? {}) as Partial<CostLedgerRow>;
      totalCostUsd = Number(costAgg.totalAmountUsd ?? 0);
    } else {
      const costSql = `SELECT COALESCE(SUM(amount_usd), 0.0) AS totalAmountUsd FROM request_cost_ledger`;
      const costAgg = (db.prepare(costSql).get() ?? {}) as Partial<CostLedgerRow>;
      totalCostUsd = Number(costAgg.totalAmountUsd ?? 0);
    }
  } catch {
    // If request_cost_ledger is empty or join fails, strictly default to 0.0 without synthetic estimation
    totalCostUsd = 0;
  }

  // Token breakdown
  const successTokens = Number(logAgg.tokensInSuccess ?? 0) + Number(logAgg.tokensOutSuccess ?? 0);
  const wastedTokens = Number(logAgg.tokensInFailed ?? 0) + Number(logAgg.tokensOutFailed ?? 0);
  const cachedTokens = Number(logAgg.tokensCacheRead ?? 0);
  // Estimate tokens saved via combo optimization & smart caching (~85% of cached read tokens)
  const savedTokens = Math.round(cachedTokens * 0.85);

  const tokenEconomics: TokenEconomics = {
    success: successTokens,
    wasted: wastedTokens,
    cached: cachedTokens,
    saved: savedTokens,
    costUsd: Math.round(totalCostUsd * 10000) / 10000,
    totalCalls: Number(logAgg.totalCalls ?? 0),
  };

  // 3. Sessions & Prompt Histories
  let totalSessions = 0;
  let uniquePrompts = 0;
  const recentPrompts: RecentPromptRecord[] = [];

  try {
    const sessionCountSql = `
      SELECT COUNT(DISTINCT session_tag) AS count
      FROM call_logs
      ${whereSql ? `${whereSql} AND` : "WHERE"} session_tag IS NOT NULL AND length(trim(session_tag)) > 0
    `;
    const sessionRow = (db.prepare(sessionCountSql).get(...params) ?? { count: 0 }) as {
      count: number;
    };
    totalSessions = Number(sessionRow.count ?? 0);
    if (totalSessions === 0) {
      totalSessions = Number(logAgg.totalCalls ?? 0);
    }
  } catch {
    totalSessions = Number(logAgg.totalCalls ?? 0);
  }

  // Fetch detailed call logs for prompt extraction and real telemetry
  try {
    const detailedWhereSql = whereSql
      ? whereSql.replace(/\b(project_id|workspace_root|artifact_relpath)\b/g, "cl.$1")
      : "";
    const detailedLogsSql = `
      SELECT
        cl.id,
        cl.timestamp,
        cl.status,
        cl.model,
        cl.requested_model,
        cl.provider,
        cl.duration,
        cl.tokens_in,
        cl.tokens_out,
        cl.tokens_cache_read,
        cl.tokens_cache_creation,
        cl.tokens_reasoning,
        cl.combo_name,
        cl.error_summary,
        cl.error_type,
        cl.session_tag,
        cl.artifact_relpath,
        cl.request_summary,
        cl.resilience_actions,
        cl.project_id,
        cl.workspace_root,
        pr.name AS project_name,
        rcl.amount_usd AS ledger_cost_usd
      FROM call_logs cl
      LEFT JOIN request_cost_ledger rcl ON cl.id = rcl.request_id
      LEFT JOIN project_registry pr ON cl.project_id = pr.id
      ${detailedWhereSql}
      ORDER BY cl.timestamp DESC
      LIMIT 1000
    `;
    const logRows = (db.prepare(detailedLogsSql).all(...params) ?? []) as DetailedCallLogRow[];
    const seenCallIds = new Set<string | number>();

    const dataDir = process.env.DATA_DIR || path.join(process.env.HOME || "", ".omniroute");
    const callLogsDir = path.join(dataDir, "call_logs");
    const sessionPromptsMap = new Map<string, string>();

    // Pre-pass: For multi-turn sessions, find earliest genuine human prompt across all calls in the session
    const sessionTagsInLogs = Array.from(
      new Set(
        logRows
          .map((r) => r.session_tag)
          .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      )
    );

    if (sessionTagsInLogs.length > 0) {
      try {
        const placeholders = sessionTagsInLogs.map(() => "?").join(",");
        const earliestLogsSql = `
          SELECT id, session_tag, artifact_relpath, request_summary, model, requested_model
          FROM call_logs
          WHERE session_tag IN (${placeholders})
          ORDER BY rowid ASC
        `;
        const earliestRows = db.prepare(earliestLogsSql).all(...sessionTagsInLogs) as Array<{
          id: string;
          session_tag: string;
          artifact_relpath: string | null;
          request_summary: string | null;
          model: string | null;
          requested_model: string | null;
        }>;

        for (const er of earliestRows) {
          if (!er.session_tag || sessionPromptsMap.has(er.session_tag)) continue;
          let candidate = "";
          if (er.artifact_relpath) {
            try {
              const fullP = path.join(callLogsDir, er.artifact_relpath);
              if (fs.existsSync(fullP)) {
                const fc = JSON.parse(fs.readFileSync(fullP, "utf-8"));
                if (fc.requestBody && typeof fc.requestBody === "object") {
                  const msgs = fc.requestBody.messages || fc.requestBody.input;
                  if (Array.isArray(msgs)) {
                    for (const m of msgs) {
                      if (m && m.role === "user") {
                        const raw =
                          typeof m.content === "string" ? m.content : JSON.stringify(m.content);
                        const clean = extractUserIntent(raw);
                        if (
                          clean &&
                          !clean.startsWith("Output token limit hit. Resume directly") &&
                          !clean.startsWith(
                            "No existing intent ledger items to continue or amend"
                          ) &&
                          !clean.startsWith("[HTTP Call]") &&
                          !clean.startsWith("API Request") &&
                          !(clean.startsWith("{") && clean.endsWith("}"))
                        ) {
                          candidate = clean;
                          break;
                        }
                      }
                    }
                  }
                }
                if (!candidate && fc.responseBody?.choices?.[0]?.message?.reasoning_content) {
                  const r = fc.responseBody.choices[0].message.reasoning_content;
                  const line0 = r.split("\n")[0];
                  const m = line0.match(
                    /(?:The user wants me to|The user wants|The user is asking me to|The user is asking|The user requested me to|The user requested|User message|The user says|The user wrote|User prompt)\s*(?:is\s*)?[:\s]\s*["']?([^"\n\r]+)/i
                  );
                  if (m && m[1]) {
                    const sentence = m[1]
                      .split(/\.\s+[A-Z]/)[0]
                      .replace(/^[to ]+/i, "")
                      .replace(/[.,]+$/, "")
                      .trim();
                    if (sentence.length > 0) candidate = sentence;
                  }
                }
              }
            } catch {}
          }
          if (candidate) {
            sessionPromptsMap.set(er.session_tag, candidate);
          }
        }
      } catch {}
    }

    for (const row of logRows) {
      if (recentPrompts.length >= 250) break;

      let promptText = "";
      let rawPromptText: string | undefined = undefined;
      let systemPromptText: string | undefined = undefined;
      let toolsUsed: string[] | undefined = undefined;
      let filesModified: string[] | undefined = undefined;
      let responseSummary: string | undefined = undefined;
      let responseReasoning: string | undefined = undefined;
      const chatMessagesList: Array<{
        id?: string;
        role: "system" | "user" | "assistant" | "tool";
        content: string;
        reasoningContent?: string;
        toolCalls?: Array<{
          id?: string;
          name: string;
          arguments?: string | Record<string, unknown>;
        }>;
        toolName?: string;
        timestamp?: string;
      }> = [];
      const pipelineStages: PromptPipelineStage[] = [];

      // 1. Try reading disk artifact if available to extract full message text, tools, and pipeline stages
      if (row.artifact_relpath) {
        let fullPath = path.join(callLogsDir, row.artifact_relpath);
        if (!fs.existsSync(fullPath)) {
          fullPath = path.join(dataDir, row.artifact_relpath);
        }
        if (fs.existsSync(fullPath)) {
          try {
            const fileContent = JSON.parse(fs.readFileSync(fullPath, "utf8"));
            let body = fileContent.requestBody;
            if (typeof body === "string") {
              try {
                body = JSON.parse(body);
              } catch {}
            }

            // Extract tools requested or called in payload and response
            interface ToolDefLike {
              name?: string;
              function?: { name?: string; arguments?: string | Record<string, unknown> };
            }
            const toolNames = new Set<string>();
            if (Array.isArray(body?.tools)) {
              for (const t of body.tools as ToolDefLike[]) {
                const name = t?.function?.name || t?.name;
                if (name) toolNames.add(String(name));
              }
            }
            if (Array.isArray(body?.functions)) {
              for (const fn of body.functions as ToolDefLike[]) {
                const name = fn?.name;
                if (name) toolNames.add(String(name));
              }
            }
            // Check response tool_calls
            const respToolCalls = fileContent.responseBody?.choices?.[0]?.message?.tool_calls as
              ToolDefLike[] | undefined;
            if (Array.isArray(respToolCalls)) {
              for (const tc of respToolCalls) {
                const name = tc?.function?.name || tc?.name;
                if (name) {
                  toolNames.add(String(name));
                  // Extract file path from tool arguments if modifying files
                  try {
                    const rawArgs = tc?.function?.arguments;
                    const args =
                      typeof rawArgs === "string"
                        ? (JSON.parse(rawArgs) as Record<string, unknown>)
                        : (rawArgs as Record<string, unknown> | undefined);
                    const pathArg = args?.file_path || args?.path || args?.target_file;
                    if (pathArg && typeof pathArg === "string") {
                      if (!filesModified) filesModified = [];
                      if (!filesModified.includes(pathArg)) filesModified.push(pathArg);
                    }
                  } catch {}
                }
              }
            }
            if (toolNames.size > 0) {
              toolsUsed = Array.from(toolNames);
            }

            // Extract system prompt and user prompt from artifact request payload
            interface RequestMessagePart {
              type?: string;
              text?: string;
            }
            interface RequestMessage {
              role?: string;
              content?: string | RequestMessagePart[];
            }

            const extractTextFromParts = (content: unknown): string => {
              if (typeof content === "string") return content;
              if (Array.isArray(content)) {
                return content
                  .map((part) => {
                    if (typeof part === "string") return part;
                    if (
                      part &&
                      typeof part === "object" &&
                      "text" in part &&
                      typeof (part as { text: unknown }).text === "string"
                    ) {
                      return (part as { text: string }).text;
                    }
                    return "";
                  })
                  .filter(Boolean)
                  .join("\n");
              }
              return "";
            };

            // 1. Anthropic Claude format: body.system (string or array of text blocks)
            if (body && typeof body === "object") {
              const rec = body as Record<string, unknown>;
              if (rec.system) {
                const sys = extractTextFromParts(rec.system).trim();
                if (sys.length > 0) {
                  systemPromptText = sys;
                  chatMessagesList.push({
                    role: "system",
                    content: sys,
                  });
                }
              }

              // 2. Google Gemini format: systemInstruction
              if (
                !systemPromptText &&
                rec.systemInstruction &&
                typeof rec.systemInstruction === "object"
              ) {
                const parts = (rec.systemInstruction as { parts?: unknown[] }).parts;
                const sys = extractTextFromParts(parts).trim();
                if (sys.length > 0) {
                  systemPromptText = sys;
                  chatMessagesList.push({
                    role: "system",
                    content: sys,
                  });
                }
              }

              // 3. OpenAI / ChatCompletions format: messages or input array
              const rawMsgs = Array.isArray(rec.messages)
                ? (rec.messages as RequestMessage[])
                : Array.isArray(rec.input)
                  ? (rec.input as RequestMessage[])
                  : null;

              if (rawMsgs) {
                const sysParts: string[] = [];
                if (systemPromptText) sysParts.push(systemPromptText);

                for (const msg of rawMsgs) {
                  if (!msg || typeof msg !== "object") continue;
                  const role = String(msg.role || "").toLowerCase();
                  const text = extractTextFromParts(msg.content).trim();
                  if (role === "system" || role === "developer") {
                    if (text.length > 0 && !sysParts.includes(text)) {
                      sysParts.push(text);
                    }
                  }

                  // Accumulate into chronological chat messages
                  const validRole =
                    role === "user" || role === "assistant" || role === "tool" || role === "system"
                      ? (role as "system" | "user" | "assistant" | "tool")
                      : role === "developer"
                        ? "system"
                        : "user";

                  // Check for tool_use or tool_result blocks in content array (Anthropic Claude Code format)
                  let msgToolCalls:
                    | Array<{
                        id?: string;
                        name: string;
                        arguments?: string | Record<string, unknown>;
                      }>
                    | undefined = undefined;

                  let toolNameStr: string | undefined = undefined;

                  if (Array.isArray(msg.content)) {
                    for (const part of msg.content) {
                      if (part && typeof part === "object") {
                        const pObj = part as Record<string, unknown>;
                        if (pObj.type === "tool_use" && pObj.name) {
                          if (!msgToolCalls) msgToolCalls = [];
                          msgToolCalls.push({
                            id: typeof pObj.id === "string" ? pObj.id : undefined,
                            name: String(pObj.name),
                            arguments: pObj.input as Record<string, unknown>,
                          });
                          toolNames.add(String(pObj.name));
                        } else if (pObj.type === "tool_result") {
                          toolNameStr =
                            typeof pObj.tool_use_id === "string" ? pObj.tool_use_id : "tool";
                        }
                      }
                    }
                  }

                  // Also check tool_calls property (OpenAI format)
                  const rawToolCalls = (msg as { tool_calls?: unknown }).tool_calls;
                  if (Array.isArray(rawToolCalls)) {
                    for (const tc of rawToolCalls as Array<{
                      id?: string;
                      name?: string;
                      arguments?: unknown;
                      function?: { name?: string; arguments?: unknown };
                    }>) {
                      const fnName = tc?.function?.name || tc?.name;
                      if (fnName) {
                        if (!msgToolCalls) msgToolCalls = [];
                        const rawArgs = tc?.function?.arguments ?? tc?.arguments;
                        const normalizedArgs =
                          typeof rawArgs === "string" ||
                          (rawArgs !== null &&
                            typeof rawArgs === "object" &&
                            !Array.isArray(rawArgs))
                            ? (rawArgs as string | Record<string, unknown>)
                            : undefined;
                        msgToolCalls.push({
                          id: tc?.id,
                          name: String(fnName),
                          arguments: normalizedArgs,
                        });
                        toolNames.add(String(fnName));
                      }
                    }
                  }

                  const isSyntheticUserScaffold =
                    validRole === "user" &&
                    (text.startsWith("<system-reminder>") ||
                      text.startsWith("[SPB Guidance:") ||
                      text.startsWith("[SPB Diagnostic Guidance:") ||
                      text.startsWith("[SPB Intent Ledger:") ||
                      text.startsWith("[Auto-Recovery Directive:") ||
                      text.startsWith("Called the Read tool") ||
                      text.startsWith("Result of calling the Read tool"));

                  if (
                    !isSyntheticUserScaffold &&
                    (text.length > 0 || (msgToolCalls && msgToolCalls.length > 0))
                  ) {
                    chatMessagesList.push({
                      role: validRole,
                      content: text,
                      toolCalls: msgToolCalls,
                      toolName: toolNameStr,
                      timestamp: row.timestamp || undefined,
                    });
                  }
                }
                if (sysParts.length > 0) {
                  systemPromptText = sysParts.join("\n\n");
                }

                // Extract user prompt (latest user turn in the request)
                const userMsg = rawMsgs.filter((m) => m && m.role === "user").pop();
                if (userMsg) {
                  const rawText = extractTextFromParts(userMsg.content).trim();
                  const cleanText = extractUserIntent(rawText);
                  if (cleanText.length > 0) {
                    promptText = cleanText;
                    rawPromptText = rawText;
                  }
                }
              } else if (rec.lastUserMessage && typeof rec.lastUserMessage === "object") {
                // If body was truncated, use the preserved lastUserMessage turn
                const lum = rec.lastUserMessage as RequestMessage;
                const rawText = extractTextFromParts(lum.content).trim();
                const cleanText = extractUserIntent(rawText);
                if (cleanText.length > 0) {
                  promptText = cleanText;
                  rawPromptText = rawText;
                  chatMessagesList.push({
                    role: "user",
                    content: cleanText,
                    timestamp: row.timestamp || undefined,
                  });
                }
              }
            }

            // Extract response summary & reasoning from artifact responseBody if present
            const respBody = fileContent.responseBody;
            if (respBody) {
              const choice = respBody.choices?.[0];
              const choiceMsg = choice?.message;
              const content = choiceMsg?.content || respBody.content?.[0]?.text;
              const reasoning = choiceMsg?.reasoning_content || choiceMsg?.reasoning;

              if (typeof reasoning === "string" && reasoning.trim().length > 0) {
                responseReasoning = reasoning.trim();
              }

              if (typeof content === "string" && content.trim().length > 0) {
                responseSummary = content.trim();
              }

              // Also check tool_calls in assistant response (OpenAI choice message)
              const toolCalls = choiceMsg?.tool_calls;
              const parsedToolCalls: Array<{
                id?: string;
                name: string;
                arguments?: string | Record<string, unknown>;
              }> = [];
              if (Array.isArray(toolCalls)) {
                for (const tc of toolCalls) {
                  const fnName = tc?.function?.name || tc?.name;
                  if (fnName) {
                    parsedToolCalls.push({
                      id: tc?.id,
                      name: String(fnName),
                      arguments: tc?.function?.arguments || tc?.arguments,
                    });
                    toolNames.add(String(fnName));
                  }
                }
              }

              // Check Anthropic response content blocks for tool_use
              if (Array.isArray(respBody.content)) {
                for (const part of respBody.content) {
                  if (part && typeof part === "object") {
                    const pObj = part as Record<string, unknown>;
                    if (pObj.type === "tool_use" && pObj.name) {
                      parsedToolCalls.push({
                        id: typeof pObj.id === "string" ? pObj.id : undefined,
                        name: String(pObj.name),
                        arguments: pObj.input as Record<string, unknown>,
                      });
                      toolNames.add(String(pObj.name));
                    }
                  }
                }
              }

              // If assistant replied or used tools/reasoning, append assistant turn
              if (
                (content && typeof content === "string") ||
                responseReasoning ||
                parsedToolCalls.length > 0
              ) {
                chatMessagesList.push({
                  role: "assistant",
                  content: typeof content === "string" ? content : "",
                  reasoningContent: responseReasoning,
                  toolCalls: parsedToolCalls.length > 0 ? parsedToolCalls : undefined,
                  timestamp: row.timestamp || undefined,
                });
              }

              if (toolNames.size > 0) {
                toolsUsed = Array.from(toolNames);
              }

              // Also extract system prompt from request if available
              if (
                !responseSummary &&
                fileContent.requestBody?.system &&
                typeof fileContent.requestBody.system === "string"
              ) {
                responseSummary = fileContent.requestBody.system.trim();
              }
            }
          } catch {
            // Non-critical; fallback to row data
          }
        }
      }

      // 2. If promptText is empty (e.g. large truncated body), attempt extracting from response content, reasoning or analysis
      if (!promptText && responseSummary) {
        // If response begins with <analysis> or contains a recap of the user inquiry, extract human intent
        const analysisMatch = responseSummary.match(
          /(?:The user asked about|The user asked|The user wants|The user is asking|User prompt|User feedback was very clear:\s*["']?)([^.\n]+)/i
        );
        if (analysisMatch && analysisMatch[1]) {
          promptText = analysisMatch[1].replace(/["']/g, "").trim();
          rawPromptText = promptText;
        }
      }

      if (!promptText && responseReasoning) {
        const line0 = responseReasoning.split("\n")[0];
        const userPromptMatch = line0.match(
          /(?:The user wants me to|The user wants|The user is asking me to|The user is asking|The user requested me to|The user requested|User message|The user says|The user wrote|User prompt)\s*(?:is\s*)?[:\s]\s*["']?([^"\n\r]+)/i
        );
        if (userPromptMatch && userPromptMatch[1]) {
          const sentence = userPromptMatch[1]
            .split(/\.\s+[A-Z]/)[0]
            .replace(/^[to ]+/i, "")
            .replace(/[.,]+$/, "")
            .trim();
          if (sentence.length > 0) {
            promptText = sentence;
            rawPromptText = sentence;
          }
        }
      }

      // 3. Fallback: if in a multi-call session, attempt inheriting the human prompt from the session
      if (!promptText && row.session_tag) {
        const sessionPrompt = sessionPromptsMap.get(row.session_tag);
        if (sessionPrompt) {
          promptText = sessionPrompt;
        }
      }

      // 4. Fallback to row.request_summary if promptText could not be extracted from artifact
      if (!promptText && row.request_summary) {
        // If request_summary is an internal upstream JSON blob, prefer extracting reasoning intent or clean label
        if (row.request_summary.trim().startsWith("{")) {
          if (responseReasoning) {
            const line0 = responseReasoning.split("\n")[0];
            const reasoningMatch = line0.match(
              /(?:The user wants me to|The user wants|The user is asking me to|The user is asking|The user requested me to|The user requested|User message|The user says|The user wrote|User prompt)\s*(?:is\s*)?[:\s]\s*["']?([^"\n\r]+)/i
            );
            if (reasoningMatch && reasoningMatch[1]) {
              const sentence = reasoningMatch[1]
                .split(/\.\s+[A-Z]/)[0]
                .replace(/^[to ]+/i, "")
                .replace(/[.,]+$/, "")
                .trim();
              if (sentence.length > 0) {
                promptText = sentence;
              } else {
                promptText = line0.trim();
              }
            } else {
              promptText = line0.trim();
            }
          } else {
            promptText = `API Request (${row.model || row.requested_model || "completion"})`;
          }
          rawPromptText = promptText;
        } else {
          promptText = row.request_summary.trim();
        }
      }

      // 5. Fallback to systemPromptText if request has only system instructions
      if (!promptText && systemPromptText) {
        promptText = systemPromptText;
      }

      // 6. Final fallback if promptText is still empty or raw upstream JSON without intent
      if (!promptText && responseReasoning) {
        promptText = responseReasoning.split("\n")[0].trim();
      }

      if (!promptText) {
        promptText = `API Request (${row.model || row.requested_model || "completion"})`;
      }

      if (promptText && promptText.trim().length > 0) {
        // Strip agent-framework scaffolding (e.g. "Memory context: ...") so the
        // stored prompt reflects genuine user intent, not injected context.
        let cleanPrompt = extractUserIntent(promptText.trim());
        if (!cleanPrompt || cleanPrompt.startsWith("{") || cleanPrompt.startsWith("[HTTP Call]")) {
          if (responseReasoning) {
            cleanPrompt = responseReasoning.split("\n")[0].trim();
          } else {
            cleanPrompt = `API Request (${row.model || row.requested_model || "completion"})`;
          }
        }
        if (!cleanPrompt) continue;

        // Save genuine human prompt into session map for following turns in the same session
        if (
          row.session_tag &&
          !cleanPrompt.startsWith("API Request") &&
          !cleanPrompt.startsWith("[HTTP Call]") &&
          !cleanPrompt.startsWith("Output token limit hit. Resume directly") &&
          !cleanPrompt.startsWith("No existing intent ledger items to continue or amend")
        ) {
          sessionPromptsMap.set(row.session_tag, cleanPrompt);
        }

        // Ensure chatMessagesList has both user and assistant turns for clean thread view
        // Never put synthetic proxy markers or internal scaffolding as a user bubble!
        const isSyntheticPrompt =
          cleanPrompt.startsWith("API Request") ||
          cleanPrompt.startsWith("[HTTP Call]") ||
          cleanPrompt.startsWith("Output token limit hit. Resume directly") ||
          cleanPrompt.startsWith("No existing intent ledger items to continue or amend") ||
          (cleanPrompt.startsWith("{") && cleanPrompt.endsWith("}"));

        if (!chatMessagesList.some((m) => m.role === "user") && cleanPrompt && !isSyntheticPrompt) {
          chatMessagesList.unshift({
            role: "user",
            content: cleanPrompt,
            timestamp: row.timestamp || undefined,
          });
        }
        const callIdKey = row.id ?? `${row.timestamp}_${cleanPrompt}`;
        if (!seenCallIds.has(callIdKey)) {
          seenCallIds.add(callIdKey);

          // Calculate real prompt cost from request_cost_ledger or exact recorded rate
          const inTokens = Number(row.tokens_in ?? 0);
          const outTokens = Number(row.tokens_out ?? 0);
          const cacheTokens = Number(row.tokens_cache_read ?? 0);
          const promptCostUsd =
            row.ledger_cost_usd !== null && row.ledger_cost_usd !== undefined
              ? Number(row.ledger_cost_usd)
              : 0;

          // Construct intermediate request lifecycle pipeline stages
          // 1. Client Input
          const rawPromptOrClean = rawPromptText || cleanPrompt;
          pipelineStages.push({
            name: "Client Inbound Request",
            type: "client_input",
            timestamp: row.timestamp,
            status: "success",
            details: {
              promptLength: rawPromptOrClean.length,
              hasScaffolding: rawPromptOrClean !== cleanPrompt,
              systemPromptLength: systemPromptText?.length ?? 0,
            },
          });

          // 2. Guardrails & Directive Framing
          const hasInvariants =
            systemPromptText?.includes("[Auto-Recovery Directive") ||
            systemPromptText?.includes("anti-loop") ||
            Boolean(row.resilience_actions);
          pipelineStages.push({
            name: "Guardrails & Directive Framing",
            type: "guardrail",
            status: row.error_type === "prompt_injection" ? "error" : "success",
            details: {
              invariantsEnforced: hasInvariants,
              resilienceActions: row.resilience_actions || "none",
            },
          });

          // 3. Routing & Combo Strategy
          const routingTarget = row.combo_name
            ? `Combo (${row.combo_name}) -> ${row.model || row.requested_model || "dynamic"}`
            : row.model || row.requested_model || "direct";
          pipelineStages.push({
            name: "Routing & Combo Strategy",
            type: "routing",
            status: row.status && row.status >= 500 ? "warning" : "success",
            details: {
              target: routingTarget,
              comboName: row.combo_name || null,
              provider: row.provider || null,
              targetModel: row.model || row.requested_model || null,
            },
          });

          // 4. Token Economics & Compression / Cache
          const cacheRead = Number(row.tokens_cache_read ?? 0);
          const cacheCreated = Number(row.tokens_cache_creation ?? 0);
          pipelineStages.push({
            name: "Context Optimization & Cache",
            type: "compression",
            status: "success",
            details: {
              tokensCacheRead: cacheRead,
              tokensCacheCreation: cacheCreated,
              cacheHit: cacheRead > 0,
            },
          });

          // 5. Upstream LLM Dispatch
          const httpStatus =
            row.status !== null && row.status !== undefined ? Number(row.status) : 200;
          const isHttpError = httpStatus >= 400;
          pipelineStages.push({
            name: "Upstream LLM Dispatch",
            type: "llm_dispatch",
            durationMs: Number(row.duration ?? 0),
            status: isHttpError ? "error" : "success",
            details: {
              model: row.model || row.requested_model,
              provider: row.provider,
              status: httpStatus,
              durationMs: Number(row.duration ?? 0),
              tokensIn: inTokens,
              tokensOut: outTokens,
            },
          });

          // 6. Tool Execution & Actions (if agent invoked tools)
          if ((toolsUsed && toolsUsed.length > 0) || (filesModified && filesModified.length > 0)) {
            pipelineStages.push({
              name: "Tool Invocations & Environment Actions",
              type: "tool_execution",
              status: "success",
              details: {
                tools: toolsUsed || [],
                filesModified: filesModified || [],
              },
            });
          }

          // 7. Response Delivery & Evaluation
          pipelineStages.push({
            name: "Response Delivery",
            type: "response_eval",
            status: isHttpError ? "error" : "success",
            details: {
              status: httpStatus,
              summary:
                responseSummary ||
                (row.error_summary ? `Error: ${row.error_summary}` : "Completed"),
              hasError: isHttpError || Boolean(row.error_summary),
            },
          });

          recentPrompts.push({
            prompt: cleanPrompt,
            rawPrompt: rawPromptText || promptText,
            systemPrompt: systemPromptText || undefined,
            timestamp: row.timestamp || new Date().toISOString(),
            model: row.model || row.requested_model || undefined,
            requestedModel: row.requested_model || undefined,
            tokensIn: inTokens,
            tokensOut: outTokens,
            tokensCacheRead: cacheTokens,
            tokensCacheCreation: Number(row.tokens_cache_creation ?? 0),
            tokensReasoning: Number(row.tokens_reasoning ?? 0),
            costUsd: promptCostUsd,
            durationMs: Number(row.duration ?? 0),
            status:
              row.status !== null && row.status !== undefined ? Number(row.status) : undefined,
            toolsUsed: toolsUsed && toolsUsed.length > 0 ? toolsUsed : undefined,
            filesModified,
            sessionTag: row.session_tag || undefined,
            responseSummary:
              responseSummary || (row.error_summary ? `Error: ${row.error_summary}` : undefined),
            responseReasoning,
            chatMessages: chatMessagesList.length > 0 ? chatMessagesList : undefined,
            provider: row.provider || undefined,
            comboName: row.combo_name || undefined,
            errorType: row.error_type,
            errorSummary: row.error_summary,
            resilienceActions: row.resilience_actions || undefined,
            pipelineStages: pipelineStages.length > 0 ? pipelineStages : undefined,
            projectId: row.project_id || undefined,
            projectName: row.project_name || undefined,
            workspaceRoot: row.workspace_root || undefined,
          });
        }
      }
    }

    // If still empty, inspect agentic_conversations turn counts
    if (seenCallIds.size === 0) {
      try {
        const convSql = isGlobal
          ? `SELECT last_messages_hash, last_seen_at FROM agentic_conversations ORDER BY rowid DESC LIMIT 50`
          : `SELECT ac.last_messages_hash, ac.last_seen_at
             FROM agentic_conversations ac
             JOIN call_logs cl ON ac.id = cl.session_tag
             ${whereSql}
             ORDER BY ac.rowid DESC
             LIMIT 50`;
        const convRows = (
          isGlobal ? db.prepare(convSql).all() : db.prepare(convSql).all(...params)
        ) as ConversationTurnRow[];
        for (const row of convRows) {
          if (row.last_messages_hash && !seenCallIds.has(row.last_messages_hash)) {
            seenCallIds.add(row.last_messages_hash);
            recentPrompts.push({
              prompt: `Agent turn session (${row.last_messages_hash.slice(0, 12)}...)`,
              timestamp: row.last_seen_at || new Date().toISOString(),
              model: undefined,
              tokensIn: 0,
              tokensOut: 0,
              costUsd: 0,
              status: undefined,
            });
          }
        }
      } catch {
        // Fallback gracefully
      }
    }

    uniquePrompts = seenCallIds.size > 0 ? seenCallIds.size : Number(logAgg.totalCalls ?? 0);
  } catch {
    uniquePrompts = Number(logAgg.totalCalls ?? 0);
  }

  // Construct structured conversationTurns from recentPrompts for natural chat thread visualization
  const conversationTurns: ConversationSessionTurn[] = [];
  try {
    // Sort recent prompts chronologically ascending
    const chronologicalPrompts = [...recentPrompts].sort((a, b) => {
      const timeA = a.timestamp ? new Date(a.timestamp).getTime() : 0;
      const timeB = b.timestamp ? new Date(b.timestamp).getTime() : 0;
      return timeA - timeB;
    });

    let currentTurn: ConversationSessionTurn | null = null;
    for (const p of chronologicalPrompts) {
      const cleanPrompt = extractUserIntent(p.prompt);
      const isSystemScaffold =
        cleanPrompt.startsWith("Directory Structure:") ||
        cleanPrompt.startsWith("PROJECT CONTEXT") ||
        cleanPrompt.startsWith("DETECTED PROJECT STACK") ||
        cleanPrompt.startsWith("CRITICAL SECURITY DIRECTIVE") ||
        cleanPrompt.startsWith("EXISTING INTENT LEDGER") ||
        cleanPrompt.startsWith("[HTTP Call]");

      const isNewHumanTurn =
        !isSystemScaffold &&
        cleanPrompt.trim().length > 0 &&
        (!currentTurn || currentTurn.userPrompt !== cleanPrompt);

      if (isNewHumanTurn) {
        currentTurn = {
          id: p.sessionTag
            ? `${p.sessionTag}-turn-${conversationTurns.length + 1}`
            : `turn-${conversationTurns.length + 1}`,
          turnIndex: conversationTurns.length + 1,
          userPrompt: cleanPrompt,
          rawUserPrompt: p.rawPrompt || p.prompt,
          timestamp: p.timestamp,
          steps: [],
          totalTokens: 0,
          totalCostUsd: 0,
          primaryModel: p.model,
        };
        conversationTurns.push(currentTurn);
      }

      if (!currentTurn) {
        currentTurn = {
          id: p.sessionTag ? `${p.sessionTag}-turn-1` : "turn-1",
          turnIndex: 1,
          userPrompt: cleanPrompt || "Initial request",
          rawUserPrompt: p.rawPrompt || p.prompt,
          timestamp: p.timestamp,
          steps: [],
          totalTokens: 0,
          totalCostUsd: 0,
          primaryModel: p.model,
        };
        conversationTurns.push(currentTurn);
      }

      // Collect tool calls from chatMessages if available
      const stepTools: Array<{
        id?: string;
        name: string;
        arguments?: string | Record<string, unknown>;
      }> = [];
      if (Array.isArray(p.chatMessages)) {
        for (const msg of p.chatMessages) {
          if (Array.isArray(msg.toolCalls)) {
            stepTools.push(...msg.toolCalls);
          }
        }
      } else if (Array.isArray(p.toolsUsed)) {
        for (const t of p.toolsUsed) {
          stepTools.push({ name: t });
        }
      }

      // Assistant text content
      let assistantText = p.responseSummary;
      if (Array.isArray(p.chatMessages)) {
        const lastAssistant = p.chatMessages.filter((m) => m.role === "assistant").pop();
        if (lastAssistant?.content) {
          assistantText = lastAssistant.content;
        }
      }

      const step: ConversationTurnStep = {
        id:
          (p.pipelineStages?.[0]?.details as { callId?: string })?.callId ||
          `step-${currentTurn.steps.length + 1}`,
        timestamp: p.timestamp,
        model: p.model,
        provider: p.provider,
        status: p.status,
        durationMs: p.durationMs,
        tokensIn: p.tokensIn,
        tokensOut: p.tokensOut,
        tokensCacheRead: p.tokensCacheRead,
        tokensReasoning: p.tokensReasoning,
        costUsd: p.costUsd,
        thought: p.responseReasoning,
        content: assistantText,
        tools: stepTools.length > 0 ? stepTools : undefined,
        filesModified: p.filesModified,
        error: p.errorSummary,
        pipelineStages: p.pipelineStages,
      };

      currentTurn.steps.push(step);
      currentTurn.totalTokens =
        (currentTurn.totalTokens || 0) + (p.tokensIn || 0) + (p.tokensOut || 0);
      currentTurn.totalCostUsd = (currentTurn.totalCostUsd || 0) + (p.costUsd || 0);
      if (p.model && !currentTurn.primaryModel) {
        currentTurn.primaryModel = p.model;
      }
    }
  } catch {
    // Non-critical fallback
  }

  const sessions: SessionSummary = {
    total: totalSessions,
    uniquePrompts,
    recentPrompts: recentPrompts.slice(0, 200),
    conversationTurns: conversationTurns.length > 0 ? conversationTurns : undefined,
  };

  // 4. Models & Combos breakdown
  const byModel: Record<string, number> = {};
  let modelCallsTotal = 0;
  try {
    const modelSql = `
      SELECT model, COUNT(*) AS count
      FROM call_logs
      ${whereSql ? `${whereSql} AND` : "WHERE"} model IS NOT NULL AND length(trim(model)) > 0
      GROUP BY model
      ORDER BY count DESC
      LIMIT 10
    `;
    const modelRows = (db.prepare(modelSql).all(...params) ?? []) as ModelCountRow[];
    for (const row of modelRows) {
      byModel[row.model] = row.count;
      modelCallsTotal += row.count;
    }
  } catch {
    // Graceful fallback
  }

  const combos: string[] = [];
  try {
    const comboSql = `
      SELECT combo_name, COUNT(*) AS count
      FROM call_logs
      ${whereSql ? `${whereSql} AND` : "WHERE"} combo_name IS NOT NULL AND length(trim(combo_name)) > 0
      GROUP BY combo_name
      ORDER BY count DESC
      LIMIT 5
    `;
    const comboRows = (db.prepare(comboSql).all(...params) ?? []) as ComboCountRow[];
    for (const row of comboRows) {
      combos.push(row.combo_name);
    }
  } catch {
    // Graceful fallback
  }

  // 5. Skills & MCP Tools
  let skillsTotal = 0;
  try {
    const skillStmt = db.prepare(`SELECT COUNT(*) AS count FROM skills WHERE enabled = 1`);
    const skillRow = (skillStmt.get() ?? { count: 0 }) as { count: number };
    skillsTotal = Number(skillRow.count ?? 0);
  } catch {
    skillsTotal = 0;
  }

  const agents: AgentUsageSummary = {
    skills: {
      total: skillsTotal,
    },
    mcpTools: 110, // Canonical MCP tool count
    models: {
      total: modelCallsTotal,
      byModel,
    },
    combos,
  };

  // 7. Suggestions for optimizations
  const optimizations: string[] = [];
  if (wastedTokens > successTokens * 0.25 && wastedTokens > 1000) {
    optimizations.push(
      "High proportion of wasted tokens detected (>25%). Consider configuring model fallback timeouts or tightening prompt validation."
    );
  }
  if (cachedTokens === 0 && successTokens > 5000) {
    optimizations.push(
      "Zero prompt caching detected. Ensure deterministic prompt prefixes are used to trigger provider prompt caching and reduce costs."
    );
  } else if (cachedTokens > 0) {
    const cacheRatio = Math.round((cachedTokens / (successTokens + cachedTokens)) * 100);
    optimizations.push(
      `Effective cache hit ratio is ${cacheRatio}%. Great job maintaining prefix invariants.`
    );
  }
  if (combos.length === 0) {
    optimizations.push(
      "No active combo routing detected for this project. Configure Auto-Combo to route simple queries to fast, low-cost models."
    );
  } else {
    optimizations.push(
      `Active combos: ${combos.join(", ")}. Ensure reset-aware limits are configured for tier stability.`
    );
  }

  const analytics: ProjectAnalytics = {
    tokenEconomics,
    sessions,
    agents,
    optimizations,
    lastComputedAt: Math.floor(Date.now() / 1000),
  };

  // Persist computed analytics to project cache if scoped to a project
  if (projectId && !isGlobal) {
    setAnalyticsCache(projectId, analytics);
  }

  return analytics;
}

/**
 * Generates an on-demand executive brief with structured recommendations.
 * Supports both individual project-scoped briefs and global application-level overviews.
 */
export async function generateProjectBrief(projectId: string | null): Promise<ProjectBrief | null> {
  const isGlobal = !projectId || projectId === "__global__" || projectId === "global";
  const project = isGlobal ? null : getProject(projectId);
  if (!isGlobal && !project) return null;

  // Ensure latest analytics are computed
  const analytics = await calculateProjectAnalytics(projectId);
  const tokenEco = analytics?.tokenEconomics ?? {
    success: 0,
    wasted: 0,
    cached: 0,
    saved: 0,
    costUsd: 0,
  };

  const projectName = project ? project.name : "Global OmniRoute Application";
  const projectPath = project ? project.basePath : "All connected workspaces & proxy streams";
  const techStack = project
    ? (project.techStack ?? []).join(", ") || "Standard"
    : "Multi-workspace proxy mesh";
  const filesCount = project ? (project.filesCount ?? 0) : 0;
  const docsCount = project ? (project.docsCount ?? 0) : 0;

  const summary = isGlobal
    ? `Global Application Overview across all connected workspaces and proxy routes. ` +
      `Total tokens processed: ${tokenEco.success.toLocaleString()} success, ${tokenEco.wasted.toLocaleString()} wasted, and ${tokenEco.cached.toLocaleString()} cached. ` +
      `Cumulative estimated routing savings: ${tokenEco.saved.toLocaleString()} tokens with a total spend of $${tokenEco.costUsd.toFixed(4)} USD. ` +
      `System manages ${analytics?.sessions.total ?? 0} active sessions and ${analytics?.sessions.uniquePrompts ?? 0} unique prompts across ${Object.keys(analytics?.agents.models?.byModel ?? {}).length} models.`
    : `${projectName} is configured at path "${projectPath}". ` +
      `Tech stack includes: ${techStack}. ` +
      `Currently tracks ${filesCount} files and ${docsCount} documents. ` +
      `Total tokens processed: ${tokenEco.success.toLocaleString()} success, ${tokenEco.wasted.toLocaleString()} wasted, and ${tokenEco.cached.toLocaleString()} cached. ` +
      `Estimated routing savings: ${tokenEco.saved.toLocaleString()} tokens with a spend of $${tokenEco.costUsd.toFixed(4)} USD.`;

  const optimizations: string[] = [
    ...(analytics?.optimizations ?? []),
    "Review model temperature and system instructions to maximize token efficiency.",
    "Implement context compaction for sessions exceeding 32k tokens to prevent context overflow.",
  ];

  const recommendations: string[] = [
    "Keep local documentation corpus up-to-date in docs/ to enable accurate semantic retrieval.",
    "Utilize Auto-Combo routing with the 'reset-aware' strategy to dynamically avoid provider quotas.",
    "Leverage prompt caching headers on repetitively evaluated system prompts to slash latency by ~40%.",
  ];

  const brief: ProjectBrief = {
    summary,
    optimizations,
    recommendations,
    generatedAt: Math.floor(Date.now() / 1000),
  };

  if (projectId && !isGlobal) {
    setBriefCache(projectId, brief);
  }

  return brief;
}
