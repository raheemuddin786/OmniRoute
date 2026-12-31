import crypto from "node:crypto";

export interface OrchestratorToolCall {
  id?: string;
  name: string;
  arguments: unknown;
}

export interface OrchestratorOpenAIToolCall {
  id?: string;
  type?: string;
  function?: {
    name?: string;
    arguments?: unknown;
  };
}

export interface OrchestratorThinkingBlock {
  type: "thinking";
  thinking: string;
  signature?: string;
}

export interface OrchestratorFinalOutput {
  content?: string;
  modelUsed?: string;
  finish_reason?: string;
  thinkingBlocks?: OrchestratorThinkingBlock[];
  toolCalls?: OrchestratorToolCall[];
  tool_calls?: OrchestratorOpenAIToolCall[];
}

export interface OrchestratorFormatParams {
  finalOutput: OrchestratorFinalOutput;
  modelName: string;
  runId: string;
  hasToolCalls: boolean;
}

function isTruncatedReason(upstreamReason?: string): boolean {
  return upstreamReason === "length" || upstreamReason === "max_tokens";
}

function resolveAnthropicStopReason(hasToolCalls: boolean, upstreamReason?: string): string {
  if (hasToolCalls) return "tool_use";
  if (isTruncatedReason(upstreamReason)) return "max_tokens";
  return "end_turn";
}

function resolveOpenAIFinishReason(hasToolCalls: boolean, upstreamReason?: string): string {
  if (hasToolCalls) return "tool_calls";
  if (isTruncatedReason(upstreamReason)) return "length";
  if (upstreamReason === "content_filter") return "content_filter";
  return "stop";
}

function buildAnthropicContentBlocks(
  finalOutput: OrchestratorFinalOutput
): Array<Record<string, unknown>> {
  const contentBlocks: Array<Record<string, unknown>> = [];
  if (finalOutput.thinkingBlocks?.length) {
    for (const tb of finalOutput.thinkingBlocks) {
      contentBlocks.push({
        type: "thinking",
        thinking: tb.thinking,
        ...(typeof tb.signature === "string" ? { signature: tb.signature } : {}),
      });
    }
  }
  if (finalOutput.content) {
    contentBlocks.push({ type: "text", text: finalOutput.content });
  }
  if (finalOutput.toolCalls?.length) {
    for (const tc of finalOutput.toolCalls) {
      contentBlocks.push({
        type: "tool_use",
        id: tc.id || `toolu_${crypto.randomUUID().slice(0, 12)}`,
        name: tc.name,
        input: tc.arguments,
      });
    }
  }
  if (contentBlocks.length === 0) {
    contentBlocks.push({ type: "text", text: "" });
  }
  return contentBlocks;
}

function buildOpenAIToolCalls(finalOutput: OrchestratorFinalOutput): Array<{
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}> {
  return (finalOutput.tool_calls ?? [])
    .filter(
      (
        tc
      ): tc is OrchestratorOpenAIToolCall & { function: { name: string; arguments?: unknown } } =>
        typeof tc?.function?.name === "string"
    )
    .map((tc) => ({
      id: tc.id || `call_${crypto.randomUUID().slice(0, 12)}`,
      type: "function",
      function: {
        name: tc.function.name,
        arguments:
          typeof tc.function.arguments === "string"
            ? tc.function.arguments
            : JSON.stringify(tc.function.arguments ?? {}),
      },
    }));
}

export function formatAnthropicMessage(params: OrchestratorFormatParams): Response {
  const { finalOutput, modelName, runId, hasToolCalls } = params;
  const anthropicMessageId = runId.startsWith("msg_") ? runId : `msg_${runId}`;
  const contentBlocks = buildAnthropicContentBlocks(finalOutput);
  const stopReason = resolveAnthropicStopReason(hasToolCalls, finalOutput.finish_reason);

  return new Response(
    JSON.stringify({
      id: anthropicMessageId,
      type: "message",
      role: "assistant",
      model: modelName,
      content: contentBlocks,
      stop_reason: stopReason,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

export function formatAnthropicSSE(params: OrchestratorFormatParams): Response {
  const { finalOutput, modelName, runId, hasToolCalls } = params;
  const anthropicMessageId = runId.startsWith("msg_") ? runId : `msg_${runId}`;
  const contentBlocks = buildAnthropicContentBlocks(finalOutput);
  const stopReason = resolveAnthropicStopReason(hasToolCalls, finalOutput.finish_reason);

  const sseLines: string[] = [];
  const pushEvent = (event: string, data: Record<string, unknown>) => {
    sseLines.push(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  pushEvent("message_start", {
    type: "message_start",
    message: {
      id: anthropicMessageId,
      type: "message",
      role: "assistant",
      model: modelName,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  });

  contentBlocks.forEach((block, index) => {
    if (block.type === "thinking") {
      pushEvent("content_block_start", {
        type: "content_block_start",
        index,
        content_block: { type: "thinking", thinking: "" },
      });
      if (typeof block.thinking === "string" && block.thinking.length > 0) {
        pushEvent("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "thinking_delta", thinking: block.thinking },
        });
      }
      if (typeof block.signature === "string" && block.signature.length > 0) {
        pushEvent("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "signature_delta", signature: block.signature },
        });
      }
      pushEvent("content_block_stop", { type: "content_block_stop", index });
    } else if (block.type === "text") {
      pushEvent("content_block_start", {
        type: "content_block_start",
        index,
        content_block: { type: "text", text: "" },
      });
      if (typeof block.text === "string" && block.text.length > 0) {
        pushEvent("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "text_delta", text: block.text },
        });
      }
      pushEvent("content_block_stop", { type: "content_block_stop", index });
    } else {
      pushEvent("content_block_start", {
        type: "content_block_start",
        index,
        content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
      });
      pushEvent("content_block_delta", {
        type: "content_block_delta",
        index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input ?? {}) },
      });
      pushEvent("content_block_stop", { type: "content_block_stop", index });
    }
  });

  pushEvent("message_delta", {
    type: "message_delta",
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: 0 },
  });
  pushEvent("message_stop", { type: "message_stop" });

  return new Response(sseLines.join(""), {
    status: 200,
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
  });
}

export function formatOpenAIChatCompletion(params: OrchestratorFormatParams): Response {
  const { finalOutput, modelName, runId, hasToolCalls } = params;
  const openAiToolCalls = buildOpenAIToolCalls(finalOutput);
  const openAiFinishReason = resolveOpenAIFinishReason(hasToolCalls, finalOutput.finish_reason);

  return new Response(
    JSON.stringify({
      id: runId,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: modelName,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: finalOutput.content,
            ...(openAiToolCalls.length > 0 ? { tool_calls: openAiToolCalls } : {}),
          },
          finish_reason: openAiFinishReason,
        },
      ],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

export function formatOpenAIChatCompletionChunk(params: OrchestratorFormatParams): Response {
  const { finalOutput, modelName, runId, hasToolCalls } = params;
  const openAiToolCalls = buildOpenAIToolCalls(finalOutput);
  const openAiFinishReason = resolveOpenAIFinishReason(hasToolCalls, finalOutput.finish_reason);

  const chunk = {
    id: runId,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: modelName,
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          content: finalOutput.content,
          ...(hasToolCalls
            ? {
                tool_calls: openAiToolCalls.map((tc, index) => ({ index, ...tc })),
              }
            : {}),
        },
        finish_reason: openAiFinishReason,
      },
    ],
  };

  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
  });
}
