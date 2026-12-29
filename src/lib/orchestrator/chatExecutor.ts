import type { StepExecutor } from "./orchestratorRunner.ts";
import type { StepResponse } from "./types.ts";

export type ChatHandlerFn = (
  request: Request,
  clientRawRequest: null,
  body: Record<string, unknown>,
  reqId: string,
  signal?: AbortSignal
) => Promise<Response>;

export interface ChatExecutorOptions {
  request: Request;
  requestId: string;
  chatFn?: ChatHandlerFn;
}

/**
 * Creates a StepExecutor that bridges TaskNode execution to OmniRoute's
 * existing chat pipeline (`handleChat` -> `handleChatCore`), preserving
 * routing, circuit breakers, combo logic, caching, and rate limiting.
 */
export function createChatStepExecutor(options: ChatExecutorOptions): StepExecutor {
  const { request, requestId, chatFn } = options;

  return async ({ task, model, payload, priorOutputs, signal }): Promise<StepResponse> => {
    const messages: Array<{ role: string; content: string }> = [];

    const systemParts: string[] = [];
    if (payload.contextSlices.length > 0) {
      systemParts.push(`Context:\n${payload.contextSlices.join("\n\n")}`);
    }

    const depEntries = task.dependencies
      .map((depId) => ({ depId, output: priorOutputs[depId] }))
      .filter((entry) => entry.output?.ok && entry.output.content);

    if (depEntries.length > 0) {
      const depText = depEntries.map((e) => `[${e.depId}]: ${e.output.content}`).join("\n\n");
      systemParts.push(`Prior step outputs:\n${depText}`);
    }

    if (systemParts.length > 0) {
      messages.push({ role: "system", content: systemParts.join("\n\n") });
    }

    messages.push({ role: "user", content: task.prompt });

    const chatBody: Record<string, unknown> = {
      model,
      messages,
      stream: false,
    };

    if (payload.tools.length > 0) {
      chatBody.tools = payload.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters ?? { type: "object", properties: {} },
        },
      }));
    }

    try {
      const resolvedChatFn =
        chatFn ?? ((await import("../../sse/handlers/chat.ts")).handleChat as ChatHandlerFn);
      const response = await resolvedChatFn(request, null, chatBody, requestId, signal);

      if (!response.ok) {
        const errBody = await response.json().catch(() => null);
        const rawMsg =
          (errBody as { error?: { message?: string }; message?: string } | null)?.error?.message ||
          (errBody as { message?: string } | null)?.message ||
          `HTTP ${response.status}`;
        return {
          ok: false,
          content: "",
          error: rawMsg.slice(0, 500),
          modelUsed: model,
        };
      }

      const data = (await response.json()) as {
        model?: string;
        choices?: Array<{
          finish_reason?: string;
          message?: {
            content?: string | null;
            tool_calls?: Array<{
              id?: string;
              type?: string;
              function?: { name?: string; arguments?: string | Record<string, unknown> };
            }>;
          };
        }>;
      };

      const choice = data?.choices?.[0];
      const message = choice?.message;
      const content = typeof message?.content === "string" ? message.content : "";
      const truncated = choice?.finish_reason === "length";

      const rawToolCalls = message?.tool_calls;
      const toolCalls = Array.isArray(rawToolCalls)
        ? rawToolCalls
            .filter((tc) => typeof tc?.function?.name === "string")
            .map((tc) => {
              let parsedArgs: Record<string, unknown> = {};
              const rawArgs = tc.function?.arguments;
              if (typeof rawArgs === "string" && rawArgs.trim()) {
                try {
                  parsedArgs = JSON.parse(rawArgs) as Record<string, unknown>;
                } catch {
                  parsedArgs = { _raw: rawArgs };
                }
              } else if (rawArgs && typeof rawArgs === "object") {
                parsedArgs = rawArgs;
              }
              return {
                name: tc.function!.name!,
                arguments: parsedArgs,
              };
            })
        : undefined;

      return {
        ok: true,
        content,
        ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
        ...(rawToolCalls && rawToolCalls.length > 0 ? { tool_calls: rawToolCalls } : {}),
        ...(choice?.finish_reason ? { finish_reason: choice.finish_reason } : {}),
        ...(truncated ? { truncated } : {}),
        modelUsed: data?.model || model,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        content: "",
        error: msg.slice(0, 500),
        modelUsed: model,
      };
    }
  };
}
