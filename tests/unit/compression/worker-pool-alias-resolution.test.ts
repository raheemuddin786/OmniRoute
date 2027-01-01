import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

describe("CompressionWorkerPool dev .ts alias resolution", () => {
  it("spawns the dev .ts worker from plain Node without @/ MODULE_NOT_FOUND", async () => {
    const script = `
      import { CompressionWorkerPool } from "./open-sse/services/compression/compressionWorkerPool.ts";
      const pool = new CompressionWorkerPool({ size: 1, timeoutMs: 10000, idleMs: 5000 });
      try {
        const res = await pool.run(
          {
            model: "gpt-4o",
            messages: [
              { role: "user", content: "Hello world ".repeat(50) },
            ],
          },
          "caveman",
          {
            config: {
              enabled: true,
              mode: "caveman",
            },
          }
        );
        if (!res || typeof res !== "object") {
          throw new Error("Expected compression result object");
        }
        console.log("POOL_OK");
      } finally {
        await pool.close();
      }
    `;

    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", script],
      {
        cwd: process.cwd(),
        timeout: 20000,
      }
    );

    assert.match(stdout, /POOL_OK/);
    assert.doesNotMatch(stderr, /Cannot find package '@\//);
  });
});
