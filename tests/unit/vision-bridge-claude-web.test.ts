import test from "node:test";
import assert from "node:assert/strict";
import { isTextOnlyChatTransport, isVisionModelId } from "../../src/shared/constants/visionModels.ts";

test("visionModels: claude-web/claude-sonnet-5-5 is vision-capable and not blacklisted as text-only", () => {
  assert.equal(isTextOnlyChatTransport("claude-web/claude-sonnet-5-5"), false);
  assert.equal(isVisionModelId("claude-web/claude-sonnet-5-5"), true);
  assert.equal(isTextOnlyChatTransport("cloudflare-playground/llama"), true);
  assert.equal(isVisionModelId("cloudflare-playground/llama"), false);
});

import { isNonChatModalityModel } from "../../src/shared/constants/visionModels.ts";

test("visionModels: identifies lc-aieng embedding and reranker models as non-chat modalities", () => {
  assert.equal(isNonChatModalityModel("lc-aieng/BAAI/bge-small-en-v1.5"), true);
  assert.equal(isNonChatModalityModel("lc-aieng/BAAI/bge-reranker-base"), true);
  assert.equal(isNonChatModalityModel("claude-web/claude-sonnet-5-5"), false);
});
