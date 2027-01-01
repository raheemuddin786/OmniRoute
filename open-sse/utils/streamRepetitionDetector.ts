/**
 * Streaming Repetition-Loop Detector
 *
 * Detects degenerate LLM repetition loops in raw SSE chunks (e.g. a model
 * repeating "I will stop. I will output. " dozens of times until hitting
 * max_tokens) so the stream can be aborted early instead of burning tokens
 * and minutes of latency.
 */

export class StreamRepetitionError extends Error {
  readonly phrase: string;
  constructor(phrase: string) {
    super(`stream repetition loop detected: ${JSON.stringify(phrase.slice(0, 80))}`);
    this.name = "StreamRepetitionError";
    this.phrase = phrase;
  }
}

export interface StreamRepetitionDetector {
  /** Feed a decoded SSE chunk string. Returns the repeated phrase if a loop is detected, else null. */
  note(sseText: string): string | null;
}

const DEFAULT_MIN_REPEATS = 20;
const MIN_PHRASE_LEN = 8;
const MAX_PHRASE_LEN = 120;
const MAX_TAIL_LEN = 2400;

function readMinRepeats(): number {
  const raw = Number(process.env.OMNIROUTE_STREAM_REPETITION_MIN_REPEATS);
  return Number.isFinite(raw) && raw >= 5 ? Math.floor(raw) : DEFAULT_MIN_REPEATS;
}

/**
 * Extract text deltas from SSE `data: {...}` lines without failing on partial
 * or non-JSON frames.
 */
function extractSseTextDeltas(sseText: string): string {
  let out = "";
  const lines = sseText.split("\n");
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      // OpenAI Chat Completions: choices[0].delta.content
      const choices = parsed.choices as Array<{ delta?: { content?: unknown } }> | undefined;
      if (Array.isArray(choices) && typeof choices[0]?.delta?.content === "string") {
        out += choices[0].delta.content;
        continue;
      }
      // Claude Messages API: delta.type === "text_delta" && delta.text
      const delta = parsed.delta as { type?: unknown; text?: unknown } | undefined;
      if (delta && typeof delta.text === "string") {
        out += delta.text;
        continue;
      }
      // OpenAI Responses API: delta (string) on response.output_text.delta
      if (typeof parsed.delta === "string") {
        out += parsed.delta;
      }
    } catch {
      // Partial JSON frame across chunk boundaries; ignore.
    }
  }
  return out;
}

/**
 * Check if `tail` ends with a phrase of length `MIN_PHRASE_LEN..MAX_PHRASE_LEN`
 * repeated consecutively at least `minRepeats` times.
 */
function findTrailingRepetition(tail: string, minRepeats: number): string | null {
  const len = tail.length;
  const maxUnit = Math.min(MAX_PHRASE_LEN, Math.floor(len / minRepeats));
  if (maxUnit < MIN_PHRASE_LEN) return null;

  for (let unitLen = MIN_PHRASE_LEN; unitLen <= maxUnit; unitLen++) {
    const unit = tail.slice(len - unitLen);
    // Skip whitespace-only or single-character padding
    if (!unit.trim() || new Set(unit).size <= 1) continue;

    let count = 1;
    let pos = len - unitLen;
    while (pos >= unitLen && count < minRepeats) {
      if (tail.slice(pos - unitLen, pos) !== unit) break;
      count++;
      pos -= unitLen;
    }
    if (count >= minRepeats) {
      return unit;
    }
  }
  return null;
}

export function createStreamRepetitionDetector(
  minRepeats: number = readMinRepeats()
): StreamRepetitionDetector {
  let tail = "";
  let tripped = false;

  return {
    note(sseText: string): string | null {
      if (tripped || !sseText) return null;
      const text = extractSseTextDeltas(sseText);
      if (!text) return null;
      tail = (tail + text).slice(-MAX_TAIL_LEN);
      const repeated = findTrailingRepetition(tail, minRepeats);
      if (repeated) {
        tripped = true;
        return repeated;
      }
      return null;
    },
  };
}
