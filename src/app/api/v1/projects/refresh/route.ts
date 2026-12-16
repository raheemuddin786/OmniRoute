import { NextResponse } from "next/server";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { ensureWorkspacesDerived } from "@/lib/projects/workspaceDerivation";
import { backfillProjectCallLogs, listProjects } from "@/lib/db/projectRegistry";

// POST /api/v1/projects/refresh — Dedicated endpoint for the UI refresh button
export async function POST(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  try {
    ensureWorkspacesDerived();
    const { backfilled, totalLinked } = backfillProjectCallLogs();
    const projects = listProjects();
    return NextResponse.json({
      success: true,
      projects,
      total: projects.length,
      backfilled,
      totalLinked,
      message: `Workspace discovery complete; ${backfilled} call_logs rows backfilled, ${totalLinked} linked to a project`,
    });
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : "Failed to refresh projects",
      },
      { status: 500 }
    );
  }
}
