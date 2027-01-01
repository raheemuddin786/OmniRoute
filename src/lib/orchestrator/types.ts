import { z } from "zod";
import { DEFAULT_ORCHESTRATOR_STRATEGY } from "@omniroute/open-sse/config/constants.ts";

export const TaskStatusSchema = z.enum([
  "pending",
  "running",
  "done",
  "failed",
  "timed_out",
  "cancelled",
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const ToolSpecSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(""),
  parameters: z.record(z.string(), z.unknown()).optional(),
  tags: z.array(z.string()).default([]),
  estimatedTokens: z.number().int().nonnegative().default(150),
});
export type ToolSpec = z.infer<typeof ToolSpecSchema>;

export const TaskNodeSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  intent: z.enum(["code", "reasoning", "research", "vision", "general"]).default("general"),
  prompt: z.string().min(1),
  dependencies: z.array(z.string()).default([]),
  requiredTools: z.array(z.string()).default([]),
  timeoutMs: z.number().int().positive().default(30_000),
  maxRetries: z.number().int().nonnegative().default(2),
  preferredModel: z.string().default(DEFAULT_ORCHESTRATOR_STRATEGY),
  fallbackModel: z.string().optional(),
  modelCandidates: z.array(z.string()).optional(),
});
export type TaskNode = z.infer<typeof TaskNodeSchema>;

export interface StepResponse {
  ok: boolean;
  content: string;
  thinkingBlocks?: Array<{ type: "thinking"; thinking: string; signature?: string }>;
  toolCalls?: Array<{ name: string; arguments: Record<string, unknown> }>;
  tool_calls?: Array<{
    id?: string;
    type?: string;
    function?: { name?: string; arguments?: string | Record<string, unknown> };
  }>;
  finish_reason?: string;
  truncated?: boolean;
  error?: string;
  errorStatus?: number;
  modelUsed: string;
}

export interface CheckpointRecord {
  runId: string;
  taskId: string;
  status: TaskStatus;
  attempt: number;
  modelUsed: string;
  output?: StepResponse;
  error?: string;
  updatedAt: string;
}

export interface OrchestratorRunResult {
  runId: string;
  status: "completed" | "partial" | "failed" | "cancelled";
  checkpoints: Record<string, CheckpointRecord>;
}
