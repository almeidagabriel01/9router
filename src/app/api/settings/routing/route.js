import { NextResponse } from "next/server";
import { requireDashboardApiAccess } from "@/dashboardGuard";
import { getRoutingSettings, updateRoutingSettings, resetRoutingSettings } from "@/lib/routingSettings.js";
import { validateRoutingPatch, ROUTING_DEFAULTS, NUMBER_PARAMS } from "@/lib/routingSchema.js";

export const dynamic = "force-dynamic";

// Same login rule as /api/settings: checked by dashboardGuard and again here.
const NO_STORE = { "Cache-Control": "no-store" };
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

// GET returns the rule plus the first-install defaults and limits (the panel's "restore default" and validation).
export async function GET(request) {
  try {
    const denied = await requireDashboardApiAccess(request, NO_STORE);
    if (denied) return denied;
    const body = { ...(await getRoutingSettings()), _defaults: ROUTING_DEFAULTS, _limits: NUMBER_PARAMS };
    return NextResponse.json(body, { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// PUT merges a partial patch. Out-of-range values are rejected (400) with pt-BR messages.
// PUT { "reset": true } restores every default.
export async function PUT(request) {
  try {
    const denied = await requireDashboardApiAccess(request, NO_STORE);
    if (denied) return denied;
    const body = await request.json();
    if (!isObj(body)) return NextResponse.json({ error: "Corpo inválido." }, { status: 400 });
    if (body.reset === true) return NextResponse.json(await resetRoutingSettings(), { headers: NO_STORE });
    const { patch, errors } = validateRoutingPatch(body);
    if (errors.length) return NextResponse.json({ error: errors.join(" "), errors }, { status: 400, headers: NO_STORE });
    return NextResponse.json(await updateRoutingSettings(patch), { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
