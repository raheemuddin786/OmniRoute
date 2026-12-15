import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getEmbeddingModelMaxInputTokens } from "../../open-sse/config/embeddingRegistry.ts";
import {
  chunkTextForEmbedding,
  poolAndNormalizeEmbeddings,
} from "../../open-sse/handlers/embeddings.ts";

describe("embeddingRegistry & pre-flight chunk+pool", () => {
  it("returns undefined for unknown non-local models and respects OMNIROUTE_EMBEDDING_DEFAULT_MAX_TOKENS", () => {
    const prev = process.env.OMNIROUTE_EMBEDDING_DEFAULT_MAX_TOKENS;
    try {
      delete process.env.OMNIROUTE_EMBEDDING_DEFAULT_MAX_TOKENS;
      assert.equal(getEmbeddingModelMaxInputTokens("unknown-provider", "unknown-model"), undefined);
      assert.equal(getEmbeddingModelMaxInputTokens("ollama-local", "nomic-embed-text"), 2048);

      process.env.OMNIROUTE_EMBEDDING_DEFAULT_MAX_TOKENS = "1024";
      assert.equal(getEmbeddingModelMaxInputTokens("unknown-provider", "unknown-model"), 1024);
    } finally {
      if (prev === undefined) {
        delete process.env.OMNIROUTE_EMBEDDING_DEFAULT_MAX_TOKENS;
      } else {
        process.env.OMNIROUTE_EMBEDDING_DEFAULT_MAX_TOKENS = prev;
      }
    }
  });

  it("chunks oversized input without splitting surrogate pairs", () => {
    const oversized = "😀".repeat(5000);
    const chunks = chunkTextForEmbedding(oversized, 1024);
    assert.ok(chunks.length > 1);
    assert.equal(chunks.join(""), oversized);
    for (const chunk of chunks) {
      const last = chunk.charCodeAt(chunk.length - 1);
      assert.equal(last >= 0xd800 && last <= 0xdbff, false);
    }
  });

  it("mean-pools and L2-normalizes chunk vectors to unit length", () => {
    const pooled = poolAndNormalizeEmbeddings([
      [1, 0, 0],
      [0, 1, 0],
    ]);
    assert.equal(pooled.length, 3);
    const norm = Math.sqrt(pooled.reduce((sum, v) => sum + v * v, 0));
    assert.ok(Math.abs(norm - 1) < 1e-6);
  });
});
