import {
  listProjects,
  insertProject,
  getProjectByBasePath,
  deleteProject,
  backfillProjectCallLogs,
} from "@/lib/db/projectRegistry";
import {
  scanProjectDirectory,
  autoDiscoverWorkspaces,
  isValidWorkspaceRoot,
} from "@/lib/projectScanner";
import { getDbInstance } from "@/lib/db/core";
import { randomUUID } from "crypto";

// Auto-seed current project and auto-derive workspaces from request logs and worktrees
export function ensureWorkspacesDerived() {
  const db = getDbInstance();
  const logSnippets: string[] = [];

  // Prune any legacy or invalid entries that are not genuine workspace roots (e.g. ~/.nvm/... or system dirs)
  try {
    const existingProjects = listProjects();
    for (const proj of existingProjects) {
      if (!isValidWorkspaceRoot(proj.basePath)) {
        deleteProject(proj.id);
      }
    }
  } catch {
    // Graceful fallback
  }

  // 1. Direct workspace roots already observed in call_logs (migration 219)
  try {
    const tableInfo = db.prepare("PRAGMA table_info(call_logs)").all() as Array<{ name?: string }>;
    const hasWorkspaceCol = tableInfo.some((r) => r.name === "workspace_root");
    const hasProjectCol = tableInfo.some((r) => r.name === "project_id");
    if (hasWorkspaceCol) {
      const distinctRoots = db
        .prepare(
          `SELECT DISTINCT workspace_root
           FROM call_logs
           WHERE workspace_root IS NOT NULL AND length(trim(workspace_root)) > 0
           LIMIT 100`
        )
        .all() as Array<{ workspace_root: string }>;

      for (const row of distinctRoots) {
        const rootPath = row.workspace_root?.trim();
        if (rootPath && isValidWorkspaceRoot(rootPath)) {
          let project = getProjectByBasePath(rootPath);
          if (!project) {
            const scan = scanProjectDirectory(rootPath, "derived");
            const id = `proj_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
            project = insertProject(
              id,
              scan.name,
              scan.basePath,
              scan.description,
              scan.techStack,
              scan.cloudStack,
              scan.features,
              scan.filesCount,
              scan.docsCount,
              "active",
              scan.provenance,
              scan.memoryLocations
            );
          }
        }
      }

      if (hasProjectCol) {
        backfillProjectCallLogs();
      }
    }
  } catch {
    // Graceful fallback if call_logs schema or query fails
  }

  // 2. Discover candidate workspaces from unstructured log snippets, current working directory, and worktrees
  try {
    const logs = db
      .prepare(
        `SELECT request_summary, session_tag, model
         FROM call_logs
         ORDER BY id DESC
         LIMIT 50`
      )
      .all() as Array<{ request_summary?: string; session_tag?: string }>;

    for (const row of logs) {
      if (row.request_summary) logSnippets.push(row.request_summary);
      if (row.session_tag) logSnippets.push(row.session_tag);
    }
  } catch {
    // Graceful fallback if call_logs table doesn't exist yet
  }

  const discovered = autoDiscoverWorkspaces(logSnippets);
  for (const scan of discovered) {
    if (!isValidWorkspaceRoot(scan.basePath)) continue;
    const existing = getProjectByBasePath(scan.basePath);
    if (!existing) {
      const id = `proj_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      insertProject(
        id,
        scan.name,
        scan.basePath,
        scan.description,
        scan.techStack,
        scan.cloudStack,
        scan.features,
        scan.filesCount,
        scan.docsCount,
        "active",
        scan.provenance,
        scan.memoryLocations
      );
    }
  }
}
