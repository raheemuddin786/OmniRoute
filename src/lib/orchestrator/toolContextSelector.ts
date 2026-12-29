import type { TaskNode, ToolSpec } from "./types.ts";

export interface SelectedPayload {
  tools: ToolSpec[];
  contextSlices: string[];
  estimatedTokens: number;
}

/**
 * Selects only the tools and context slices relevant to a task node,
 * respecting the target token budget so small/free models are not overloaded.
 */
export function selectToolsAndContext(
  task: TaskNode,
  availableTools: ToolSpec[],
  contextChunks: Array<{ id: string; text: string; tags?: string[] }>,
  maxContextTokens = 8000
): SelectedPayload {
  const requiredSet = new Set(task.requiredTools);
  const selectedTools = availableTools.filter(
    (t) => requiredSet.has(t.name) || t.tags.includes(task.intent)
  );

  let usedTokens = selectedTools.reduce((sum, t) => sum + t.estimatedTokens, 0);
  const contextSlices: string[] = [];

  for (const chunk of contextChunks) {
    const chunkTokens = Math.ceil(chunk.text.length / 4);
    const matchesIntent = !chunk.tags?.length || chunk.tags.includes(task.intent);
    if (!matchesIntent) continue;
    if (usedTokens + chunkTokens > maxContextTokens) continue;
    contextSlices.push(chunk.text);
    usedTokens += chunkTokens;
  }

  return { tools: selectedTools, contextSlices, estimatedTokens: usedTokens };
}
