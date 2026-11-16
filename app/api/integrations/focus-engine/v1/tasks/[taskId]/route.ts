import { NextRequest } from "next/server";
import { focusResponse, getFocusTask, unsupportedMethod, updateFocusTask } from "@/lib/server/focus-engine";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ taskId: string }> };

export function GET(request: NextRequest, context: Context) {
  return focusResponse(request, "read", async (workspaceId) => {
    const { taskId } = await context.params;
    return getFocusTask(request, workspaceId, taskId);
  });
}

export function PATCH(request: NextRequest, context: Context) {
  return focusResponse(request, "write", async (workspaceId) => {
    const { taskId } = await context.params;
    return updateFocusTask(request, workspaceId, taskId);
  });
}

const unsupported = unsupportedMethod("GET, HEAD, PATCH");
export { unsupported as POST, unsupported as PUT, unsupported as DELETE, unsupported as OPTIONS };
