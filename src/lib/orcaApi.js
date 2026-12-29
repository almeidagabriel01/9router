// Contract with the Orca client (docs/ORCA_API.md). Always a Bearer API key, also from localhost.
// The response is built field by field: never tokens, never emails.
import { NextResponse } from "next/server";
import { getProviderConnections, getApiKeyByKey, validateApiKey } from "@/lib/localDb";
import { getRoutingSettings } from "@/lib/routingSettings.js";
import { getUsage, listAgents } from "@/sse/services/accountBalancer.js";

export const ORCA_PROVIDERS = ["claude", "codex", "antigravity", "github"];
const NO_STORE = { "Cache-Control": "no-store" };

export const reply = (body, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });

// Null when allowed. A restricted key may only call its listed models, so it cannot manage the router.
export async function denied(request) {
  const auth = request.headers.get("Authorization");
  const key = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
  if (!key || !(await validateApiKey(key))) return reply({ error: "API key required" }, 401);
  if ((await getApiKeyByKey(key))?.access?.restricted) return reply({ error: "This API key cannot manage the router" }, 403);
  return null;
}

// The only body accepted by the PATCH routes: a plain object with known keys and at least one.
export async function patchBody(request, allowed) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  return keys.length && keys.every((k) => allowed.includes(k)) ? body : null;
}

// OAuth connections are often named by the account email.
const safeName = (c) => [c.displayName, c.name].find((n) => typeof n === "string" && n.trim() && !n.includes("@"))?.trim()
  || `${c.provider} ${String(c.id).slice(0, 8)}`;

// A reading can be older than its own reset (idle router, failed refresh): a past time says nothing.
const upcoming = (iso) => (Date.parse(iso) > Date.now() ? iso : null);

export async function orcaStatus() {
  const routing = await getRoutingSettings();
  const connections = (await getProviderConnections()).filter((c) => ORCA_PROVIDERS.includes(c.provider));
  const accounts = await Promise.all(connections.map(async (c) => {
    const active = c.isActive !== false;
    const usage = active ? await getUsage(c, routing) : null;
    return {
      id: c.id,
      provider: c.provider,
      name: safeName(c),
      active,
      usage5h: usage?.["5h"] ?? null,
      usage7d: usage?.["7d"] ?? null,
      resets5h: upcoming(usage?.resets?.["5h"]),
      resets7d: upcoming(usage?.resets?.["7d"]),
      agents: listAgents(c.id),
    };
  }));
  // "drain" only when it was chosen. The original usage-based pick has no value of its own in the
  // contract and is reported as "spread": it moves work to the least used account.
  return { version: 1, autoModel: routing.autoModel, strategy: routing.drain ? "drain" : "spread", accounts };
}
