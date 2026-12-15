import assert from "node:assert/strict";
import test from "node:test";

import { buildQdrantScopeFilter } from "../../src/lib/memory/qdrant.ts";
import { filterMemoriesByProject } from "../../src/lib/memory/retrieval.ts";
import type { Memory } from "../../src/lib/memory/types.ts";

function makeMemory(id: string, metadata: Record<string, unknown>): Memory {
  return {
    id,
    apiKeyId: "key-1",
    sessionId: "sess-1",
    type: "semantic",
    key: `k-${id}`,
    content: `content-${id}`,
    metadata,
    createdAt: new Date("2026-12-15T00:00:00Z"),
    updatedAt: new Date("2026-12-15T00:00:00Z"),
    expiresAt: null,
  };
}

test("buildQdrantScopeFilter includes projectId and workspaceRoot in Qdrant must filter when provided", () => {
  const scoped = buildQdrantScopeFilter({
    apiKeyId: "key-1",
    projectId: "proj-a",
    workspaceRoot: "/work/proj-a",
  });
  assert.deepEqual(scoped.must, [
    { key: "kind", match: { value: "omniroute_memory" } },
    { key: "apiKeyId", match: { value: "key-1" } },
    { key: "metadata.projectId", match: { value: "proj-a" } },
    { key: "metadata.workspaceRoot", match: { value: "/work/proj-a" } },
  ]);

  const unscoped = buildQdrantScopeFilter({ apiKeyId: "key-1" });
  assert.deepEqual(unscoped.must, [
    { key: "kind", match: { value: "omniroute_memory" } },
    { key: "apiKeyId", match: { value: "key-1" } },
  ]);
});

test("filterMemoriesByProject isolates project A from project B and unscoped memories", () => {
  const memA = makeMemory("1", { projectId: "proj-a", workspaceRoot: "/work/a" });
  const memB = makeMemory("2", { projectId: "proj-b", workspaceRoot: "/work/b" });
  const memUnscoped = makeMemory("3", {});

  const underA = filterMemoriesByProject([memA, memB, memUnscoped], "proj-a", "/work/a");
  assert.deepEqual(
    underA.map((m) => m.id),
    ["1"]
  );

  const underB = filterMemoriesByProject([memA, memB, memUnscoped], "proj-b", "/work/b");
  assert.deepEqual(
    underB.map((m) => m.id),
    ["2"]
  );

  const unscoped = filterMemoriesByProject([memA, memB, memUnscoped], null, null);
  assert.deepEqual(
    unscoped.map((m) => m.id),
    ["1", "2", "3"]
  );
});
