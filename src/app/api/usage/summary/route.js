import "open-sse/index.js";
import { getProviderConnections } from "@/lib/localDb";
import { getUsageForProvider } from "open-sse/services/usage.js";
import { buildSummary } from "@/lib/usageSummary";
import { getRoutingSettings } from "@/lib/routingSettings.js";
import { getLoadSnapshot } from "@/sse/services/accountBalancer.js";
import { refreshAndUpdateCredentials } from "../[connectionId]/route.js";

export const dynamic = "force-dynamic";

// The Codex usage reader has no cache of its own (the Claude one does), and this route is polled.
const codexCache = new Map(); // connectionId -> { at, usage }

// Claude and Codex expose the 5h/7d windows; each read is cached for routing.usageTtlSec.
async function readUsage(conn, routing) {
  const maxAgeMs = routing.usageTtlSec * 1000;
  const hit = codexCache.get(conn.id);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.usage;
  try {
    const { connection } = await refreshAndUpdateCredentials(conn, false);
    const usage = await getUsageForProvider(connection, null, { maxAgeMs });
    if (conn.provider === "codex" && usage?.quotas) codexCache.set(conn.id, { at: Date.now(), usage });
    return usage;
  } catch {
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
