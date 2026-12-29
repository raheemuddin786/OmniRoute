import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { nvidiaProvider } from "../../open-sse/config/providers/registry/nvidia/index.ts";
import { FETCH_TIMEOUT_MS } from "../../open-sse/config/constants.ts";
import { resolveFetchStartTimeout } from "../../open-sse/utils/fetchStartTimeoutPolicy.ts";

describe("nvidiaProvider shared fetch timeout", () => {
  it("uses the shared FETCH_TIMEOUT_MS constant from open-sse/config/constants.ts", () => {
    assert.equal(nvidiaProvider.fetchStartTimeoutCapMs, FETCH_TIMEOUT_MS);
  });

  it("does not silently cap a longer global FETCH_TIMEOUT_MS for streaming requests", () => {
    const result = resolveFetchStartTimeout({
      baseTimeoutMs: FETCH_TIMEOUT_MS,
      stream: true,
      capMs: nvidiaProvider.fetchStartTimeoutCapMs,
    });
    assert.equal(result.capped, false);
    assert.equal(result.timeoutMs, FETCH_TIMEOUT_MS);
  });
});
