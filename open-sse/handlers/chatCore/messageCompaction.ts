/**
 * Compact oversized message histories (>120 turns) to the last 100 turns
 * at a tool-pair-safe boundary so tool_use/tool_result and tool_calls/tool
 * alternation is preserved and the first non-system message is a user turn.
 */
export function compactOversizedMessages(
  messages: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  if (!Array.isArray(messages) || messages.length <= 120) return messages;
  const TARGET_TAIL = 100;
  let cutIdx = messages.length - TARGET_TAIL;

  for (let i = cutIdx; i < Math.min(cutIdx + 20, messages.length - 1); i++) {
    const msg = messages[i];
    const prev = messages[i - 1];
    if (msg.role === "user" && prev?.role === "assistant") {
      const assistantContent = Array.isArray(prev.content)
        ? (prev.content as Array<Record<string, unknown>>)
        : [];
      const userContent = Array.isArray(msg.content)
        ? (msg.content as Array<Record<string, unknown>>)
        : [];
      const pendingToolUseIds = assistantContent
        .filter((b) => b.type === "tool_use" && typeof b.id === "string")
        .map((b) => b.id as string);
      const resolvedToolResultIds = userContent
        .filter((b) => b.type === "tool_result" && typeof b.tool_use_id === "string")
        .map((b) => b.tool_use_id as string);
      if (pendingToolUseIds.every((id) => resolvedToolResultIds.includes(id))) {
        cutIdx = i - 1;
        break;
      }
    }
  }

  // Ensure no leading tool reply (OpenAI role:"tool" or Anthropic tool_result)
  // in the kept tail is orphaned, and that if messages[0] is system, the first
  // kept tail message is a user turn (required by Anthropic/Claude).
  while (cutIdx > 1) {
    const firstKept = messages[cutIdx];
    const isOpenAiToolReply = firstKept?.role === "tool";
    const isAnthropicToolResult =
      firstKept?.role === "user" &&
      Array.isArray(firstKept.content) &&
      (firstKept.content as Array<Record<string, unknown>>).some((b) => b.type === "tool_result");
    const isLeadingAssistantAfterSystem =
      messages[0]?.role === "system" && firstKept?.role === "assistant";
    if (!isOpenAiToolReply && !isAnthropicToolResult && !isLeadingAssistantAfterSystem) break;
    cutIdx -= 1;
  }

  return [messages[0], ...messages.slice(cutIdx)];
}
