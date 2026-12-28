import { NextResponse } from "next/server";
import { logoutRequestAllowed } from "@/lib/request-origin";
import { clearSession } from "@/lib/session";
import { enforceRoute } from "@/lib/enforce-action";

export async function POST(request: Request) {
  if (!logoutRequestAllowed(request)) {
    return NextResponse.json({ error: "No autorizado" }, { status: 403 });
  }
  const denied = enforceRoute("authLogout", null);
  if (denied) return denied;
  await clearSession();
  return NextResponse.json({ ok: true });
}
