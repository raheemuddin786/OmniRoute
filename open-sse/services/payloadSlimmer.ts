export interface SlimPayloadMetrics {
  beforeBytes: number;
  afterBytes: number;
  beforeEstTokens: number;
  afterEstTokens: number;
  savedBytes: number;
  savedEstTokens: number;
  removedFields: string[];
  dedupedSystemMessages: number;
}

const DEBUG_KEYS = new Set([
  "_debug",
  "debug",
  "trace",
  "internal_metadata",
  "client_trace",
  "__omniroute_debug",
]);

export function slimOutgoingPayload<T extends Record<string, unknown>>(
  payload: T
): { slimmed: T; metrics: SlimPayloadMetrics } {
  const beforeStr = JSON.stringify(payload);
  const beforeBytes = Buffer.byteLength(beforeStr, "utf8");
  const removedFields: string[] = [];
  let dedupedSystemMessages = 0;

  const clone: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (DEBUG_KEYS.has(k)) {
      removedFields.push(k);
      continue;
    }
    if (v === undefined || v === null) {
      removedFields.push(k);
      continue;
    }
    clone[k] = v;
  }

  if (Array.isArray(clone.messages)) {
    const seenSystem = new Set<string>();
    const deduped: unknown[] = [];
    for (const msg of clone.messages) {
      if (
        msg &&
        typeof msg === "object" &&
        (msg as Record<string, unknown>).role === "system" &&
        typeof (msg as Record<string, unknown>).content === "string"
      ) {
        const content = ((msg as Record<string, unknown>).content as string).trim();
        if (seenSystem.has(content)) {
          dedupedSystemMessages += 1;
          continue;
        }
        seenSystem.add(content);
      }
      deduped.push(msg);
    }
    clone.messages = deduped;
  }

  const afterStr = JSON.stringify(clone);
  const afterBytes = Buffer.byteLength(afterStr, "utf8");

  return {
    slimmed: clone as T,
    metrics: {
      beforeBytes,
      afterBytes,
      beforeEstTokens: Math.ceil(beforeBytes / 4),
      afterEstTokens: Math.ceil(afterBytes / 4),
      savedBytes: Math.max(0, beforeBytes - afterBytes),
      savedEstTokens: Math.max(0, Math.ceil(beforeBytes / 4) - Math.ceil(afterBytes / 4)),
      removedFields,
      dedupedSystemMessages,
    },
  };
}
