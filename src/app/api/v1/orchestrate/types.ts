import { z } from "zod";
import {
  TaskNodeSchema,
  TaskStatusSchema,
  ToolSpecSchema,
} from "../../../../lib/orchestrator/types.ts";

export const ContextChunkSchema = z.object({
  id: z.string().min(1),
  text: z.string(),
  tags: z.array(z.string()).optional(),
});

export const OrchestrateOptionsSchema = z.object({
  maxConcurrency: z.number().int().min(1).max(16).default(4),
});

export const OrchestrateRequestSchema = z.object({
  runId: z.string().min(1).optional(),
  tasks: z.array(TaskNodeSchema).min(1),
  availableTools: z.array(ToolSpecSchema).default([]),
  contextChunks: z.array(ContextChunkSchema).default([]),
  options: OrchestrateOptionsSchema.optional(),
});

export type OrchestrateRequest = z.infer<typeof OrchestrateRequestSchema>;

export const StepResponseSchema = z.object({
  ok: z.boolean(),
  content: z.string(),
  toolCalls: z
    .array(
      z.object({
        name: z.string(),
        arguments: z.record(z.string(), z.unknown()),
      })
    )
    .optional(),
  truncated: z.boolean().optional(),
  error: z.string().optional(),
  modelUsed: z.string(),
});

export const CheckpointRecordSchema = z.object({
  runId: z.string(),
  taskId: z.string(),
  status: TaskStatusSchema,
  attempt: z.number().int().nonnegative(),
  modelUsed: z.string(),
  output: StepResponseSchema.optional(),
  error: z.string().optional(),
  updatedAt: z.string(),
});

export const OrchestrateResponseSchema = z.object({
  runId: z.string(),
  status: z.enum(["completed", "partial", "failed", "cancelled"]),
  checkpoints: z.record(z.string(), CheckpointRecordSchema),
});

export type OrchestrateResponse = z.infer<typeof OrchestrateResponseSchema>;
