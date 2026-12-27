import "server-only";

import type { InteractiveInterfaceActor } from "@/lib/bridge";

export function actorFromRequest(request: Request): InteractiveInterfaceActor {
  const subject = request.headers.get("x-mao-subject")?.trim() || "interactive-interface-user";
  const roleHeader = request.headers.get("x-mao-role")?.trim();
  const role = roleHeader === "admin" || roleHeader === "foreman" || roleHeader === "operator" || roleHeader === "viewer"
    ? roleHeader : "viewer";
  const systems = request.headers.get("x-mao-business-systems")
    ?.split(",").map(value => value.trim()).filter(Boolean);
  return { subject, role, ...(systems?.length ? { businessSystemIds: systems } : {}) };
}
