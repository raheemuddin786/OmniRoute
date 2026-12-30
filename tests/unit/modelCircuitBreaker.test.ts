import test from "node:test";
import assert from "node:assert/strict";
import * as b from "../../open-sse/services/modelCircuitBreaker.ts";

const P = "openrouter",
  A = "vendor/a:free",
  B = "vendor/b:free",
  T = 1_000_000;
const h = new Headers();
const hit = (m: string, id: string, body = "rate limited", now = T) =>
  b.recordUpstreamOutcome(P, m, id, 429, h, body, now);

test("threshold accounts open the model circuit; another model stays usable", () => {
  b.resetModelCircuitState();
  hit(A, "1");
  assert.equal(b.blockedDispatchResponse(P, A, "2", T), null);
  hit(A, "2");
  assert.equal(b.blockedDispatchResponse(P, A, "3", T), null);
  hit(A, "3");
  assert.equal(b.blockedDispatchResponse(P, A, "4", T)?.status, 429);
  assert.equal(b.blockedDispatchResponse(P, B, "1", T), null);
});

test("filtering does not consume the probe; only one dispatch gets it", () => {
  b.resetModelCircuitState();
  hit(A, "1");
  hit(A, "2");
  hit(A, "3");
  const later = T + 31_000;
  assert.equal(b.isModelCircuitOpen(P, A, later), false);
  assert.equal(b.isModelCircuitOpen(P, A, later), false);
  assert.equal(b.tryAcquireModelDispatch(P, A, later), true);
  assert.equal(b.tryAcquireModelDispatch(P, A, later), false);
  assert.equal(b.tryAcquireModelDispatch(P, A, later + 31_000), true); // lost probe expires
  hit(A, "4", "rate limited", later + 32_000); // one failed probe reopens
  assert.equal(b.isModelCircuitOpen(P, A, later + 33_000), true);
});

test("daily quota blocks that account's :free models until reset only", () => {
  b.resetModelCircuitState();
  const headers = new Headers({ "x-ratelimit-reset": String(T + 500_000) });
  b.recordUpstreamOutcome(P, A, "1", 429, headers, "free-models-per-day", T);
  assert.equal(b.blockedDispatchResponse(P, B, "1", T)?.headers.get("retry-after"), "500");
  assert.equal(b.blockedDispatchResponse(P, "vendor/paid", "1", T), null);
  assert.equal(b.blockedDispatchResponse(P, B, "2", T), null);
  assert.equal(b.blockedDispatchResponse(P, B, "1", T + 500_001), null);
  assert.equal(b.isModelCircuitOpen(P, A, T), false);
});

test("mocked upstream: call counts", () => {
  b.resetModelCircuitState();
  let calls = 0;
  const send = (m: string, id: string) => {
    if (b.blockedDispatchResponse(P, m, id, T)) return;
    calls++;
    hit(m, id);
  };
  for (const id of ["1", "2", "3", "4", "1", "2", "3"]) send(A, id);
  assert.equal(calls, 3);
});
