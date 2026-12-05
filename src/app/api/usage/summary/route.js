import "open-sse/index.js";
import { getProviderConnections } from "@/lib/localDb";
import { getUsageForProvider } from "open-sse/services/usage.js";
import { buildSummary } from "@/lib/usageSummary";
import { getRoutingSettings } from "@/lib/routingSettings.js";
import { getLoadSnapshot } from "@/sse/services/accountBalancer.js";
import { refreshAndUpdateCredentials } from "../[connectionId]/route.js";

export const dynamic = "force-dynamic";

// Only Claude exposes the 5h/7d windows here (Codex has no usage cache); the read is cached for routing.usageTtlSec.
async function readUsage(conn, routing) {
  try {
    const { connection } = await refreshAndUpdateCredentials(conn, false);
    return await getUsageForProvider(connection, null, { maxAgeMs: routing.usageTtlSec * 1000 });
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
      .filter((c) => c.provider === "claude" && c.authType === "oauth")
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
