import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveClaudeWebToolName } from "../../open-sse/executors/claude-web/stream.ts";

test("resolveClaudeWebToolName maps bash_tool to client's declared Bash tool", () => {
  assert.equal(resolveClaudeWebToolName("bash_tool", ["Read", "Edit", "Bash"]), "Bash");
  assert.equal(
    resolveClaudeWebToolName("bash_tool", ["mcp__workspace__bash", "read_file"]),
    "mcp__workspace__bash"
  );
  assert.equal(resolveClaudeWebToolName("bash_tool", ["bash_tool", "Bash"]), "bash_tool");
  assert.equal(resolveClaudeWebToolName("Read", ["Read", "Bash"]), "Read");
  assert.equal(resolveClaudeWebToolName("bash_tool", undefined), "bash_tool");
});
