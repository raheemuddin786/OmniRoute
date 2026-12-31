import fs from "node:fs/promises";
import path from "node:path";
import type { CheckpointRecord } from "./types.ts";

export interface CheckpointStore {
  get(runId: string, taskId: string): Promise<CheckpointRecord | undefined>;
  set(record: CheckpointRecord): Promise<void>;
  getAll(runId: string): Promise<Record<string, CheckpointRecord>>;
}

export class InMemoryCheckpointStore implements CheckpointStore {
  private readonly store = new Map<string, Map<string, CheckpointRecord>>();

  async get(runId: string, taskId: string): Promise<CheckpointRecord | undefined> {
    return this.store.get(runId)?.get(taskId);
  }

  async set(record: CheckpointRecord): Promise<void> {
    let runMap = this.store.get(record.runId);
    if (!runMap) {
      runMap = new Map();
      this.store.set(record.runId, runMap);
    }
    runMap.set(record.taskId, record);
  }

  async getAll(runId: string): Promise<Record<string, CheckpointRecord>> {
    const runMap = this.store.get(runId);
    if (!runMap) return {};
    return Object.fromEntries(runMap.entries());
  }
}

export class FileCheckpointStore implements CheckpointStore {
  private readonly baseDir: string;
  private readonly locks = new Map<string, Promise<void>>();

  constructor(baseDir: string) {
    this.baseDir = baseDir;
  }

  private runFile(runId: string): string {
    const safeId = runId.replace(/[^a-zA-Z0-9_-]/g, "_");
    return path.join(this.baseDir, `${safeId}.json`);
  }

  async getAll(runId: string): Promise<Record<string, CheckpointRecord>> {
    try {
      const raw = await fs.readFile(this.runFile(runId), "utf8");
      return JSON.parse(raw) as Record<string, CheckpointRecord>;
    } catch {
      return {};
    }
  }

  async get(runId: string, taskId: string): Promise<CheckpointRecord | undefined> {
    const all = await this.getAll(runId);
    return all[taskId];
  }

  async set(record: CheckpointRecord): Promise<void> {
    const prev = this.locks.get(record.runId) ?? Promise.resolve();
    const next = prev.then(async () => {
      await fs.mkdir(this.baseDir, { recursive: true });
      const all = await this.getAll(record.runId);
      all[record.taskId] = record;
      const targetPath = this.runFile(record.runId);
      const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
      await fs.writeFile(tempPath, JSON.stringify(all, null, 2), "utf8");
      await fs.rename(tempPath, targetPath);
    });
    const settled = next.catch(() => {});
    this.locks.set(record.runId, settled);
    try {
      await next;
    } finally {
      if (this.locks.get(record.runId) === settled) {
        this.locks.delete(record.runId);
      }
    }
  }
}
