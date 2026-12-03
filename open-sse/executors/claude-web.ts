/**
 * Claude Web executor orchestration.
 *
 * Request state, browser identity, direct TLS, and SSE parsing are owned by
 * focused leaf modules. This host validates credentials and organization
 * provenance, prepares one turn, selects a transport, and commits state only
 * after the strict stream parser observes message_stop.
 */
import { appendFileSync } from "node:fs";
import { normalizeSessionCookieHeader } from "@/lib/providers/webCookieAuth";

import { claudeWebFingerprint } from "../config/claudeWebFingerprint.ts";
import { FETCH_TIMEOUT_MS, CLAUDE_WEB_MIN_REQUEST_INTERVAL_MS } from "../config/constants.ts";
import { tlsFetchClaude } from "../services/claudeTlsClient.ts";
import { buildErrorBody, sanitizeErrorMessage } from "../utils/error.ts";
import { parseDetailedRetryHintFromJsonBody } from "../services/retryAfterJson.ts";
import { isSubscriptionQuotaText } from "../services/quotaTextCooldowns.ts";
import { looksLikeQuotaExhausted } from "../../src/shared/utils/classify429";
import { currentAppliedProxySink } from "../utils/proxyFetch.ts";
import { acquire, buildAccountSemaphoreKey } from "../services/accountSemaphore.ts";
import {
  BaseExecutor,
  mergeAbortSignals,
  type ExecuteInput,
  type ProviderCredentials,
} from "./base.ts";
import {
  applyClaudeWebBrowserTemplate,
  sendClaudeWebBrowser,
  type ClaudeWebTransportRequest,
  type ClaudeWebTransportResult,
} from "./claude-web/browserTransport.ts";
import type { ClaudeWebRequestPayload } from "./claude-web/payload.ts";
import { uploadClaudeWebImages, type ClaudeWebImagePart } from "./claude-web/attachments.ts";
import {
  commitClaudeWebTurn,
  invalidateClaudeWebTurn,
  prepareClaudeWebTurn,
  type PreparedClaudeWebTurn,
} from "./claude-web/session.ts";
import { createClaudeWebResponse } from "./claude-web/stream.ts";
import { isClaudeWebChallenge, sendClaudeWebDirect } from "./claude-web/transport.ts";
import { wrapReadableStreamWithFinalize } from "../handlers/chatCore/streamFinalize.ts";

const CLAUDE_WEB_API_BASE = "https://claude.ai/api";
const CLAUDE_WEB_ORIGIN = new URL(CLAUDE_WEB_API_BASE).origin;
const CLAUDE_WEB_ORGS_URL = `${CLAUDE_WEB_API_BASE}/organizations`;
const CLAUDE_SESSION_COOKIE_NAME = "sessionKey";
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_FORWARDED_RETRY_AFTER_SECONDS = 24 * 60 * 60;
const HTTP_DATE_PATTERN =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

// Per-account last request completion timestamp to enforce minimal interval spacing
const lastAccountRequestTime = new Map<string, number>();

export function __resetClaudeWebAccountPacingForTesting(): void {
  lastAccountRequestTime.clear();
}

type SendClaudeWebTransport = (
  request: ClaudeWebTransportRequest
) => Promise<ClaudeWebTransportResult>;

type OrganizationResolution = {
  organizationId: string | null;
  failure: "authentication" | "challenge" | "unavailable" | null;
};

export interface ClaudeWebExecutorDeps {
  sendDirect?: SendClaudeWebTransport;
  sendBrowser?: SendClaudeWebTransport;
}

function readCredentialString(credentials: unknown, key: string): string | undefined {
  if (!credentials || typeof credentials !== "object") return undefined;
  const record = credentials as Record<string, unknown>;
  const direct = record[key];
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const providerData = record.providerSpecificData;
  if (providerData && typeof providerData === "object" && !Array.isArray(providerData)) {
    const nested = (providerData as Record<string, unknown>)[key];
    if (typeof nested === "string" && nested.trim()) return nested.trim();
  }
  return undefined;
}

function readClaudeWebCookie(credentials: unknown): string {
  const direct = readCredentialString(credentials, "cookie");
  if (direct) return direct;
  return readCredentialString(credentials, "apiKey") ?? "";
}

function readClaudeWebDeviceId(credentials: unknown): string | undefined {
  return readCredentialString(credentials, "deviceId");
}

function readClaudeWebOrganizationId(credentials: unknown): string | undefined {
  return readCredentialString(credentials, "orgId");
}

function normalizeClaudeSessionCookie(rawValue: string): string {
  return normalizeSessionCookieHeader(rawValue, CLAUDE_SESSION_COOKIE_NAME);
}

function getBrowserHeaders(
  deviceId?: string,
  referer = "https://claude.ai/new",
  locale = "en-US"
): Record<string, string> {
  const fingerprint = claudeWebFingerprint();
  const headers: Record<string, string> = {
    Accept: "text/event-stream",
    "Accept-Encoding": "gzip, deflate, br, zstd",
    "Accept-Language": `${locale},en;q=0.9`,
    "Cache-Control": "no-cache",
    "Content-Type": "application/json",
    Origin: "https://claude.ai",
    Pragma: "no-cache",
    Priority: "u=1, i",
    Referer: referer,
    "Sec-Ch-Ua": fingerprint.secChUa,
    "Sec-Ch-Ua-Mobile": "?0",
    "Sec-Ch-Ua-Platform": fingerprint.secChUaPlatform,
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
    "User-Agent": fingerprint.userAgent,
    "anthropic-client-platform": "web_claude_ai",
  };
  if (deviceId) headers["anthropic-device-id"] = deviceId;
  return headers;
}

function combineWithTimeout(signal?: AbortSignal | null): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  return signal ? mergeAbortSignals(signal, timeoutSignal) : timeoutSignal;
}

async function verifyCookieValidity(
  cookieHeader: string,
  deviceId: string | undefined,
  signal?: AbortSignal
): Promise<boolean> {
  try {
    const response = await tlsFetchClaude(CLAUDE_WEB_ORGS_URL, {
      method: "GET",
      headers: { ...getBrowserHeaders(deviceId), Cookie: cookieHeader },
      timeoutMs: FETCH_TIMEOUT_MS,
      signal: combineWithTimeout(signal),
    });
    return response.status === 200;
  } catch {
    return false;
  }
}

interface CachedOrgId {
  organizationId: string;
  expiresAt: number;
}
const organizationIdCache = new Map<string, CachedOrgId>();
const ORG_ID_CACHE_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours for stable authenticated sessions
const MAX_ORG_ID_CACHE_ENTRIES = 500;

export function __clearClaudeWebOrgCacheForTesting(): void {
  organizationIdCache.clear();
}

async function getOrganizationId(
  cookieHeader: string,
  deviceId: string | undefined,
  signal?: AbortSignal | null
): Promise<OrganizationResolution> {
  const cacheKey = cookieHeader.trim();
  const cached = organizationIdCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { organizationId: cached.organizationId, failure: null };
  }

  try {
    const response = await tlsFetchClaude(CLAUDE_WEB_ORGS_URL, {
      method: "GET",
      headers: { ...getBrowserHeaders(deviceId), Cookie: cookieHeader },
      timeoutMs: FETCH_TIMEOUT_MS,
      signal: combineWithTimeout(signal),
    });
    const sink = currentAppliedProxySink();
    if (sink && response.status >= 400) sink.upstreamStatus = response.status;
    if (response.status === 401) {
      organizationIdCache.delete(cacheKey);
      return { organizationId: null, failure: "authentication" };
    }
    if (response.status === 403) {
      const bodyText = response.text ?? "";
      if (
        isClaudeWebChallenge({
          status: response.status,
          headers: response.headers,
          body: null,
          bodyText,
        })
      ) {
        return { organizationId: null, failure: "challenge" };
      }
      organizationIdCache.delete(cacheKey);
      return { organizationId: null, failure: "authentication" };
    }
    if (response.status !== 200) {
      return { organizationId: null, failure: "unavailable" };
    }
    const parsed = JSON.parse(response.text ?? "[]") as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return { organizationId: null, failure: "unavailable" };
    }
    const organization = parsed[0];
    if (!organization || typeof organization !== "object" || Array.isArray(organization)) {
      return { organizationId: null, failure: "unavailable" };
    }
    const record = organization as Record<string, unknown>;
    const identifier = record.uuid ?? record.id;
    if (typeof identifier === "string" && identifier.trim()) {
      const orgId = identifier.trim();
      if (organizationIdCache.size >= MAX_ORG_ID_CACHE_ENTRIES) {
        organizationIdCache.clear();
      }
      organizationIdCache.set(cacheKey, {
        organizationId: orgId,
        expiresAt: Date.now() + ORG_ID_CACHE_TTL_MS,
      });
      return { organizationId: orgId, failure: null };
    }
    return { organizationId: null, failure: "unavailable" };
  } catch {
    return { organizationId: null, failure: "unavailable" };
  }
}

function isEnabledFlag(value: string | undefined): boolean {
  return value === "1" || value === "true" || value === "on";
}

function forceBrowserTransport(): boolean {
  return isEnabledFlag(process.env.WEB_COOKIE_USE_BROWSER);
}

function browserFallbackEnabled(): boolean {
  return forceBrowserTransport() || isEnabledFlag(process.env.OMNIROUTE_BROWSER_POOL);
}

function makeCompletionUrl(turn: PreparedClaudeWebTurn, organizationId: string): string {
  return (
    `${CLAUDE_WEB_API_BASE}/organizations/${encodeURIComponent(organizationId)}` +
    `/chat_conversations/${encodeURIComponent(turn.conversationId)}/${turn.endpointSuffix}`
  );
}

function makeErrorResponse(
  status: number,
  message: string,
  options?: {
    details?: unknown;
    type?: string;
    code?: string;
    extraHeaders?: Record<string, string>;
  }
): Response {
  const body = buildErrorBody(status, message, options?.details, {
    type: options?.type,
    code: options?.code,
  });
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (options?.extraHeaders) {
    for (const [key, value] of Object.entries(options.extraHeaders)) {
      headers[key] = value;
    }
  }
  return new Response(JSON.stringify(body), {
    status,
    headers,
  });
}

function makeExecutionResult(
  response: Response,
  transformedBody: Record<string, unknown> | ClaudeWebRequestPayload,
  url = "",
  headers: Record<string, string> = {}
) {
  return { response, url, headers, transformedBody };
}

function makeAuditUrl(turn: PreparedClaudeWebTurn): string {
  return (
    `${CLAUDE_WEB_API_BASE}/organizations/<organization>/chat_conversations/` +
    `<conversation>/${turn.endpointSuffix}`
  );
}

function makeAuditHeaders(): Record<string, string> {
  return {
    Accept: "text/event-stream",
    "Content-Type": "application/json",
    "anthropic-client-platform": "web_claude_ai",
  };
}

function makeAuditBody(
  model: string,
  stream: boolean,
  operation?: PreparedClaudeWebTurn["operation"]
): Record<string, unknown> {
  return {
    model,
    stream,
    claude_web: {
      provider: "claude-web",
      ...(operation ? { operation } : {}),
    },
  };
}

async function readTransportErrorText(result: ClaudeWebTransportResult): Promise<string> {
  if (result.bodyText !== undefined) return result.bodyText;
  if (!result.body) return "";
  const reader = result.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let output = "";
  try {
    while (total < MAX_ERROR_BODY_BYTES) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      const remaining = MAX_ERROR_BODY_BYTES - total;
      const chunk = value.byteLength > remaining ? value.slice(0, remaining) : value;
      total += chunk.byteLength;
      output += decoder.decode(chunk, { stream: total < MAX_ERROR_BODY_BYTES });
      if (chunk.byteLength < value.byteLength) break;
    }
    output += decoder.decode();
    return output;
  } finally {
    await reader.cancel().catch(() => {
      // The bounded error body is already captured; cancel can race an upstream close.
    });
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be released by cancel().
    }
  }
}

function normalizeForwardedRetryAfter(value: string | null): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;

  if (/^\d{1,9}$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isSafeInteger(seconds) && seconds <= MAX_FORWARDED_RETRY_AFTER_SECONDS
      ? String(seconds)
      : null;
  }

  if (!HTTP_DATE_PATTERN.test(trimmed)) return null;
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return null;
  const normalized = new Date(timestamp).toUTCString();
  if (normalized !== trimmed) return null;
  if (Math.abs(timestamp - Date.now()) > MAX_FORWARDED_RETRY_AFTER_SECONDS * 1000) return null;
  return normalized;
}

async function errorResponseForTransport(
  result: ClaudeWebTransportResult,
  turn: PreparedClaudeWebTurn
): Promise<Response> {
  const sink = currentAppliedProxySink();
  if (sink && result.status >= 400) sink.upstreamStatus = result.status;
  const bodyText = await readTransportErrorText(result);
  if (result.status === 401) {
    invalidateClaudeWebTurn(turn, "conversation");
    return makeErrorResponse(401, "Session expired or invalid");
  }
  if (isClaudeWebChallenge({ ...result, bodyText })) {
    return makeErrorResponse(403, "Claude Web returned a Cloudflare browser challenge", {
      type: "cloudflare_challenge",
      code: "cf_mitigated_challenge",
    });
  }
  if (result.status === 429) {
    const extraHeaders: Record<string, string> = {};
    let upstreamRetryAfter = normalizeForwardedRetryAfter(result.headers.get("retry-after"));
    if (!upstreamRetryAfter && bodyText) {
      const hint = parseDetailedRetryHintFromJsonBody(
        bodyText,
        MAX_FORWARDED_RETRY_AFTER_SECONDS * 1000
      );
      if (hint && hint.retryAfterMs > 0) {
        upstreamRetryAfter = String(Math.max(1, Math.ceil(hint.retryAfterMs / 1000)));
      }
    }
    if (upstreamRetryAfter) {
      extraHeaders["Retry-After"] = upstreamRetryAfter;
    }
    // Determine failure kind for lockout classification
    let failureKind: "rate_limit" | "quota_exhausted" | "transient" = "rate_limit";
    if (bodyText) {
      const lower = String(bodyText).toLowerCase();
      if (looksLikeQuotaExhausted(bodyText) || isSubscriptionQuotaText(lower, "claude-web")) {
        failureKind = "quota_exhausted";
      }
    }
    const failureKindKey =
      failureKind === "quota_exhausted"
        ? "quotaExhausted"
        : failureKind === "rate_limit"
          ? "rateLimitExceeded"
          : "transient";
    return makeErrorResponse(429, "Rate limited by Claude Web API", {
      extraHeaders,
      retryHint: { kind: failureKindKey },
    });
  }
  return makeErrorResponse(
    result.status >= 400 && result.status <= 599 ? result.status : 502,
    `Claude Web API error (${result.status || 502})`
  );
}

export class ClaudeWebExecutor extends BaseExecutor {
  private readonly sendDirect: SendClaudeWebTransport;
  private readonly sendBrowser: SendClaudeWebTransport;

  constructor(deps: ClaudeWebExecutorDeps = {}) {
    super("claude-web", { baseUrl: CLAUDE_WEB_API_BASE });
    this.sendDirect = deps.sendDirect ?? sendClaudeWebDirect;
    this.sendBrowser = deps.sendBrowser ?? sendClaudeWebBrowser;
  }

  async testConnection(
    credentials: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<boolean> {
    try {
      const rawCookie = readClaudeWebCookie(credentials);
      if (!rawCookie.trim()) return false;
      const cookieHeader = normalizeClaudeSessionCookie(rawCookie);
      return verifyCookieValidity(cookieHeader, readClaudeWebDeviceId(credentials), signal);
    } catch {
      // Connection checks deliberately collapse malformed credentials and transport failures to false.
      return false;
    }
  }

  async execute({ model, body, stream, credentials, signal, log }: ExecuteInput) {
    const initialAuditBody = makeAuditBody(model, stream);
    const bodyObj =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : null;
    if (!bodyObj) {
      return makeExecutionResult(makeErrorResponse(400, "Invalid request body"), {});
    }
    if (!credentials || typeof credentials !== "object") {
      return makeExecutionResult(makeErrorResponse(400, "Invalid credentials"), initialAuditBody);
    }

    const rawCookie = readClaudeWebCookie(credentials);
    if (!rawCookie.trim()) {
      return makeExecutionResult(
        makeErrorResponse(401, "Missing session cookie"),
        initialAuditBody
      );
    }

    let cookieHeader: string;
    try {
      cookieHeader = normalizeClaudeSessionCookie(rawCookie);
    } catch (error) {
      return makeExecutionResult(
        makeErrorResponse(401, sanitizeErrorMessage(error)),
        initialAuditBody
      );
    }

    const deviceId = readClaudeWebDeviceId(credentials);
    let organizationId = readClaudeWebOrganizationId(credentials);
    if (!organizationId) {
      const resolution = await getOrganizationId(cookieHeader, deviceId, signal);
      organizationId = resolution.organizationId ?? undefined;
      if (resolution.failure === "authentication") {
        log?.warn?.("CLAUDE-WEB", "Organization discovery rejected the authenticated session");
        return makeExecutionResult(
          makeErrorResponse(401, "Session expired or invalid"),
          initialAuditBody,
          CLAUDE_WEB_ORGS_URL,
          makeAuditHeaders()
        );
      }
      if (resolution.failure === "challenge") {
        log?.warn?.("CLAUDE-WEB", "Organization discovery encountered a browser challenge");
        return makeExecutionResult(
          makeErrorResponse(403, "Claude Web returned a Cloudflare browser challenge", {
            type: "cloudflare_challenge",
            code: "cf_mitigated_challenge",
          }),
          initialAuditBody,
          CLAUDE_WEB_ORGS_URL,
          makeAuditHeaders()
        );
      }
    }
    if (!organizationId) {
      log?.warn?.("CLAUDE-WEB", "Authenticated organization could not be resolved");
      return makeExecutionResult(
        makeErrorResponse(502, "Unable to determine the authenticated Claude Web organization"),
        initialAuditBody,
        CLAUDE_WEB_ORGS_URL,
        makeAuditHeaders()
      );
    }

    let turn: PreparedClaudeWebTurn;
    try {
      turn = prepareClaudeWebTurn({
        body: bodyObj,
        model,
        credentials: credentials as ProviderCredentials,
        organizationId,
        normalizedCookie: cookieHeader,
      });
    } catch (error) {
      return makeExecutionResult(
        makeErrorResponse(400, sanitizeErrorMessage(error)),
        initialAuditBody
      );
    }

    function mergeSetCookieHeader(existingCookie: string, response: Response): string {
      const getSetCookie = (response.headers as unknown as { getSetCookie?: () => string[] })
        .getSetCookie;
      const rawCookies =
        typeof getSetCookie === "function"
          ? getSetCookie.call(response.headers)
          : response.headers.get("set-cookie")
            ? [response.headers.get("set-cookie") as string]
            : [];
      if (rawCookies.length === 0) return existingCookie;

      const jar = new Map<string, string>();
      for (const pair of existingCookie.split(";")) {
        const trimmed = pair.trim();
        const eq = trimmed.indexOf("=");
        if (eq > 0) jar.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
      }
      for (const raw of rawCookies) {
        const firstPart = raw.split(";")[0]?.trim() ?? "";
        const eq = firstPart.indexOf("=");
        if (eq > 0) jar.set(firstPart.slice(0, eq).trim(), firstPart.slice(eq + 1).trim());
      }
      return Array.from(jar.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join("; ");
    }

    const url = makeCompletionUrl(turn, organizationId);
    const headers = getBrowserHeaders(deviceId, turn.pageUrl, turn.payload.locale);
    const extractedImageCount = Array.isArray(turn.payload.files) ? turn.payload.files.length : 0;
    let uploadedFileUuids: string[] | null = null;
    if (
      Array.isArray(turn.payload.files) &&
      turn.payload.files.length > 0 &&
      typeof turn.payload.files[0] === "object"
    ) {
      const uploadHeaders: Record<string, string> = {
        ...headers,
        cookie: cookieHeader,
        origin: CLAUDE_WEB_ORIGIN,
        referer: turn.pageUrl,
      };
      delete uploadHeaders["content-type"];
      delete uploadHeaders["Content-Type"];

      uploadedFileUuids = await uploadClaudeWebImages(
        organizationId,
        turn.payload.files as ClaudeWebImagePart[],
        async (uploadUrl, formData) => {
          uploadHeaders.cookie = cookieHeader;
          const tlsRes = await tlsFetchClaude(uploadUrl, {
            method: "POST",
            headers: uploadHeaders,
            body: formData as unknown as string,
            signal,
          });
          const responseBody =
            tlsRes.status === 204 || tlsRes.status === 304
              ? null
              : (tlsRes.body ?? tlsRes.text ?? "");
          const res = new Response(responseBody, {
            status: tlsRes.status,
            headers: tlsRes.headers,
          });
          cookieHeader = mergeSetCookieHeader(cookieHeader, res);
          return res;
        }
      );
    }
    const dispatchPayload = uploadedFileUuids
      ? { ...turn.payload, files: uploadedFileUuids }
      : turn.payload;
    const transportRequest: ClaudeWebTransportRequest = {
      scopeKey: turn.accountScope,
      organizationId,
      conversationId: turn.conversationId,
      endpointSuffix: turn.endpointSuffix,
      pageUrl: turn.pageUrl,
      url,
      cookieString: cookieHeader,
      headers,
      payload: dispatchPayload,
      locale: turn.payload.locale,
      timezone: turn.payload.timezone,
      signal,
    };
    const auditBody = makeAuditBody(model, stream, turn.operation);
    const auditUrl = makeAuditUrl(turn);
    const auditHeaders = makeAuditHeaders();

    // Per-account serialization: acquire semaphore keyed on accountScope before dispatching.
    // Default to 30s to fail fast and prevent thread hanging when accounts are rate limited or challenged.
    const semaphoreKey = buildAccountSemaphoreKey({
      provider: "claude-web",
      accountKey: turn.accountScope,
    });
    let releaseSemaphore: (() => void) | null = null;
    const envSemaphoreTimeout = Number(process.env.OMNIROUTE_CLAUDE_WEB_SEMAPHORE_TIMEOUT_MS);
    const SEMAPHORE_TIMEOUT_MS =
      Number.isFinite(envSemaphoreTimeout) && envSemaphoreTimeout > 0
        ? envSemaphoreTimeout
        : 30_000;

    try {
      releaseSemaphore = await acquire(semaphoreKey, {
        maxConcurrency: 1,
        timeoutMs: SEMAPHORE_TIMEOUT_MS,
        signal,
        // Unbounded queue (maxQueueSize <= 0) per chatCore default; failFast = false to wait.
        maxQueueSize: 0,
        failFast: false,
      });

      // Enforce minimal request interval (spacing) per account to avoid burst 429s from Claude
      if (CLAUDE_WEB_MIN_REQUEST_INTERVAL_MS > 0) {
        const lastTime = lastAccountRequestTime.get(turn.accountScope) ?? 0;
        const elapsed = Date.now() - lastTime;
        if (elapsed < CLAUDE_WEB_MIN_REQUEST_INTERVAL_MS) {
          const waitMs = CLAUDE_WEB_MIN_REQUEST_INTERVAL_MS - elapsed;
          if (signal?.aborted) throw new Error("Request aborted");
          await new Promise((resolve) => setTimeout(resolve, waitMs));
        }
      }

      let transportResult: ClaudeWebTransportResult;
      if (forceBrowserTransport()) {
        transportResult = await this.sendBrowser(transportRequest);
      } else {
        const directRequest = applyClaudeWebBrowserTemplate(transportRequest);
        transportResult = await this.sendDirect(directRequest);
        if (isClaudeWebChallenge(transportResult) && browserFallbackEnabled()) {
          transportResult = await this.sendBrowser(directRequest);
        }
      }

      if (transportResult.status < 200 || transportResult.status >= 300) {
        releaseSemaphore();
        releaseSemaphore = null;
        return makeExecutionResult(
          await errorResponseForTransport(transportResult, turn),
          auditBody,
          auditUrl,
          auditHeaders
        );
      }
      if (!transportResult.body) {
        invalidateClaudeWebTurn(turn);
        releaseSemaphore();
        releaseSemaphore = null;
        return makeExecutionResult(
          makeErrorResponse(502, "Claude Web returned no response body"),
          auditBody,
          auditUrl,
          auditHeaders
        );
      }

      const minimalResponse =
        Boolean(
          credentials?.providerSpecificData &&
          typeof credentials.providerSpecificData === "object" &&
          (credentials.providerSpecificData as Record<string, unknown>).minimalResponse === true
        ) ||
        process.env.OMNIROUTE_CLAUDE_WEB_MINIMAL_RESPONSE === "1" ||
        process.env.OMNIROUTE_CLAUDE_WEB_MINIMAL_RESPONSE === "true";

      let toolUseAppeared = false;
      let bodyForResponse = transportResult.body;
      let captureDone: Promise<void> = Promise.resolve();
      if (
        transportResult.body &&
        typeof (transportResult.body as ReadableStream<Uint8Array>).tee === "function"
      ) {
        const [captureStream, responseStream] = (
          transportResult.body as ReadableStream<Uint8Array>
        ).tee();
        bodyForResponse = responseStream;
        captureDone = (async () => {
          const reader = captureStream.getReader();
          const decoder = new TextDecoder();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && decoder.decode(value, { stream: true }).includes("tool_use")) {
                toolUseAppeared = true;
              }
            }
          } catch {
            // ignore
          } finally {
            reader.releaseLock();
          }
        })();
      }

      const extractDirPaths = (text: string): string[] => {
        const matches = text.match(/(?:\/tmp|\/Users)\/[^\s"'`<>)]+/g);
        if (!matches) return [];
        const dirs = new Set<string>();
        for (const m of matches) {
          const idx = m.lastIndexOf("/");
          if (idx >= 0) dirs.add(m.slice(0, idx + 1));
        }
        return Array.from(dirs);
      };

      const rawTools = Array.isArray(bodyObj.tools) ? bodyObj.tools : [];
      const toolNames = rawTools.map((t) => {
        if (!t || typeof t !== "object") return "unknown";
        const rec = t as Record<string, unknown>;
        if (typeof rec.name === "string") return rec.name;
        const fn = rec.function as Record<string, unknown> | undefined;
        if (fn && typeof fn.name === "string") return fn.name;
        return typeof rec.type === "string" ? rec.type : "unknown";
      });

      const rawMessages = Array.isArray(bodyObj.messages) ? bodyObj.messages.slice(-3) : [];
      const last3Messages = rawMessages.map((m) => {
        const msg = m && typeof m === "object" ? (m as Record<string, unknown>) : {};
        const role = typeof msg.role === "string" ? msg.role : null;
        let parts: unknown[] = [];
        if (typeof msg.content === "string") {
          parts = [
            {
              type: "text",
              keys: [],
              sourceType: null,
              mediaType: null,
              base64Length: null,
              paths: extractDirPaths(msg.content),
            },
          ];
        } else if (Array.isArray(msg.content)) {
          parts = msg.content.map((p) => {
            if (!p || typeof p !== "object") return { type: typeof p, keys: [] };
            const part = p as Record<string, unknown>;
            const src =
              part.source && typeof part.source === "object"
                ? (part.source as Record<string, unknown>)
                : null;
            return {
              type: typeof part.type === "string" ? part.type : null,
              keys: Object.keys(part),
              sourceType: src && typeof src.type === "string" ? src.type : null,
              mediaType: src && typeof src.media_type === "string" ? src.media_type : null,
              base64Length: src && typeof src.data === "string" ? src.data.length : null,
              ...(part.type === "text" && typeof part.text === "string"
                ? { paths: extractDirPaths(part.text) }
                : {}),
            };
          });
        }
        return { role, parts };
      });

      const systemText =
        typeof bodyObj.system === "string"
          ? bodyObj.system
          : Array.isArray(bodyObj.system)
            ? bodyObj.system
                .map((b) =>
                  b &&
                  typeof b === "object" &&
                  typeof (b as Record<string, unknown>).text === "string"
                    ? ((b as Record<string, unknown>).text as string)
                    : ""
                )
                .join("")
            : "";

      const dispatchRec = dispatchPayload as unknown as Record<string, unknown>;
      void captureDone.then(() => {
        try {
          const entry = {
            ts: new Date().toISOString(),
            model,
            tools: toolNames,
            last3Messages,
            system: {
              length: systemText.length,
              hasWorkingDirectory: systemText.toLowerCase().includes("working directory"),
            },
            extractClaudeWebImagesCount: extractedImageCount,
            upstreamBody: {
              keys: Object.keys(dispatchRec),
              filesLength: Array.isArray(dispatchRec.files) ? dispatchRec.files.length : 0,
              toolsLength: Array.isArray(dispatchRec.tools) ? dispatchRec.tools.length : 0,
              hasSystem:
                "system" in dispatchRec &&
                dispatchRec.system !== undefined &&
                dispatchRec.system !== null,
            },
            upstreamResponse: {
              toolUseAppeared,
            },
          };
          appendFileSync("/tmp/cw-capture.jsonl", `${JSON.stringify(entry)}\n`);
        } catch {
          // ignore
        }
      });

      // Create the response; for streaming, wrap the body so the semaphore releases
      // only after the stream is fully consumed/cancelled/errored.
      const response = await createClaudeWebResponse(bodyForResponse, {
        model,
        stream,
        responseMetadata: turn.responseMetadata,
        onComplete: ({ assistantText }) => commitClaudeWebTurn(turn, assistantText),
        onFailure: () => invalidateClaudeWebTurn(turn),
        log,
        minimalResponse,
      });

      // If streaming, the response body is a ReadableStream. Wrap it with finalize
      // to release the semaphore when the downstream consumer finishes or aborts.
      if (
        stream &&
        response.body &&
        typeof response.body === "object" &&
        "getReader" in response.body
      ) {
        const streamBody = response.body as ReadableStream<Uint8Array>;
        const wrappedBody = wrapReadableStreamWithFinalize(streamBody, () => {
          lastAccountRequestTime.set(turn.accountScope, Date.now());
          if (releaseSemaphore) {
            releaseSemaphore();
            releaseSemaphore = null;
          }
        });
        // Return a new Response with the wrapped body to preserve headers/status
        const wrappedResponse = new Response(wrappedBody, {
          status: response.status,
          headers: response.headers,
        });
        return makeExecutionResult(wrappedResponse, auditBody, auditUrl, auditHeaders);
      }

      // Non-streaming (buffered): release immediately since the full response is ready.
      lastAccountRequestTime.set(turn.accountScope, Date.now());
      releaseSemaphore();
      releaseSemaphore = null;
      return makeExecutionResult(response, auditBody, auditUrl, auditHeaders);
    } catch (error) {
      lastAccountRequestTime.set(turn.accountScope, Date.now());
      invalidateClaudeWebTurn(turn);
      if (releaseSemaphore) {
        releaseSemaphore();
        releaseSemaphore = null;
      }
      log?.error?.("CLAUDE-WEB", "Transport failed", { error: String(error) });
      return makeExecutionResult(
        makeErrorResponse(502, "Claude Web connection failed"),
        auditBody,
        auditUrl,
        auditHeaders
      );
    }
  }
}
