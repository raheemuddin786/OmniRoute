import { handleCorsOptions } from "@/shared/utils/cors";
import { withChatAdmission } from "@/shared/middleware/withChatAdmission";
import { withInjectionGuard } from "@/middleware/promptInjectionGuard";
import { createOrchestrateHandler } from "./handler";

export async function OPTIONS() {
  return handleCorsOptions();
}

const postHandler = createOrchestrateHandler();

export const POST = withChatAdmission(withInjectionGuard(postHandler, { logger: null }));
