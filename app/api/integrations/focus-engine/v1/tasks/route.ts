import { NextRequest } from "next/server";
import { focusResponse, listFocusTasks, unsupportedMethod } from "@/lib/server/focus-engine";

export const dynamic = "force-dynamic";

export function GET(request: NextRequest) {
  return focusResponse(request, "read", (workspaceId) => listFocusTasks(request, workspaceId));
}

const unsupported = unsupportedMethod("GET, HEAD");
export { unsupported as POST, unsupported as PATCH, unsupported as PUT, unsupported as DELETE, unsupported as OPTIONS };
