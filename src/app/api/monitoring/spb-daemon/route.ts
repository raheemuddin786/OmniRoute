import { NextRequest, NextResponse } from "next/server";
import { requireManagementAuth } from "@/shared/utils/apiAuth";
import { getSpbRecoveryDaemon } from "@/lib/spbRecoveryDaemon";

export async function GET(request: NextRequest) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;
  const daemon = getSpbRecoveryDaemon();
  const status = daemon.getStatus();
  const metrics = daemon.getMetrics();
  return NextResponse.json({ status, metrics });
}
