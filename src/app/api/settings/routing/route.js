import { NextResponse } from "next/server";
import { getRoutingSettings, updateRoutingSettings } from "@/lib/routingSettings.js";
import { ACCOUNT_EFFORTS } from "open-sse/services/accountPolicy.js";

export const dynamic = "force-dynamic";

// /api/settings is a protected prefix in dashboardGuard, so this route needs a login like the rest of the panel.
const NO_STORE = { "Cache-Control": "no-store" };
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const strings = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()) : []);

// Clean the editable fields; unknown keys are dropped. Numbers/windows are clamped by normalizeRouting.
export function sanitizeRoutingPatch(body) {
  const out = {};
  for (const k of ["maxUtilization", "minAgentsOnHot", "tieBand"]) if (k in body) out[k] = body[k];
  if ("windows" in body) out.windows = strings(body.windows);
  if ("preference" in body) out.preference = strings(body.preference);
  if ("pinned" in body && isObj(body.pinned)) {
    out.pinned = Object.fromEntries(Object.entries(body.pinned).filter(([k, v]) => k && typeof v === "string" && v));
  }
  if ("perConnection" in body && isObj(body.perConnection)) {
    out.perConnection = {};
    for (const [id, c] of Object.entries(body.perConnection)) {
      if (!isObj(c)) continue;
      const effort = ACCOUNT_EFFORTS.includes(c.effort) ? c.effort : null;
      out.perConnection[id] = { models: strings(c.models), effort };
    }
  }
  return out;
}

export async function GET() {
  try {
    return NextResponse.json(await getRoutingSettings(), { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function PUT(request) {
  try {
    const body = await request.json();
    if (!isObj(body)) return NextResponse.json({ error: "Invalid body" }, { status: 400 });
    return NextResponse.json(await updateRoutingSettings(sanitizeRoutingPatch(body)), { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
