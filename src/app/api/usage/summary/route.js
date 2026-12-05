import "open-sse/index.js";
import { getProviderConnections } from "@/lib/localDb";
import { getUsageForProvider } from "open-sse/services/usage.js";
import { buildSummary } from "@/lib/usageSummary";
import { getRoutingSettings } from "@/lib/routingSettings.js";
import { getLoadSnapshot } from "@/sse/services/accountBalancer.js";
import { refreshAndUpdateCredentials } from "../[connectionId]/route.js";

export const dynamic = "force-dynamic";

// Codex has no provider-level cache and this route is polled, so cache it per
// connection with the same configurable TTL used by the routing policy.
const codexCache = new Map(); // connectionId -> { at, usage, pending }

// Claude and Codex OAuth expose the 5h/7d windows.
async function readUsage(conn, routing) {
  const maxAgeMs = routing.usageTtlSec * 1000;
  const hit = conn.provider === "codex" ? codexCache.get(conn.id) : null;
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.usage;
  if (hit?.pending) return hit.pending;

  const read = (async () => {
    const { connection } = await refreshAndUpdateCredentials(conn, false);
    return getUsageForProvider(connection, null, { maxAgeMs });
  })();

  if (conn.provider !== "codex") {
    try { return await read; } catch { return null; }
  }

  codexCache.set(conn.id, { ...hit, pending: read });
  try {
    const usage = await read;
    if (usage?.quotas) codexCache.set(conn.id, { at: Date.now(), usage, pending: null });
    else codexCache.delete(conn.id);
    return usage;
  } catch {
    codexCache.delete(conn.id);
    return null;
  }
}

// GET /api/usage/summary — auth (API key, CLI token or dashboard) is enforced in dashboardGuard.
export async function GET() {
  const routing = await getRoutingSettings();
  const connections = await getProviderConnections({ isActive: true });
  const usageById = {};
  await Promise.all(
    connections
      .filter((c) => (c.provider === "claude" || c.provider === "codex") && c.authType === "oauth")
      .map(async (c) => { usageById[c.id] = await readUsage(c, routing); }),
  );
  const summary = buildSummary({
    connections,
    usageById,
    byAccount: global._pendingRequests?.byAccount,
    loadById: getLoadSnapshot(),
    settings: routing,
  });
  return Response.json(summary);
}
