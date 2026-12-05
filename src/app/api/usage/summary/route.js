import "open-sse/index.js";
import { getProviderConnections } from "@/lib/localDb";
import { getUsageForProvider } from "open-sse/services/usage.js";
import { buildSummary } from "@/lib/usageSummary";
import { refreshAndUpdateCredentials } from "../[connectionId]/route.js";

export const dynamic = "force-dynamic";

async function loadSettings() {
  try {
    const mod = await import("@/lib/routingSettings.js");
    return await mod.getRoutingSettings();
  } catch {
    return {}; // routingSettings not available: builder defaults apply
  }
}

// Only Claude exposes the 5h/7d windows; getClaudeUsage caches per token (5 min).
async function claudeUsage(conn) {
  try {
    const { connection } = await refreshAndUpdateCredentials(conn, false);
    return await getUsageForProvider(connection);
  } catch {
    return null;
  }
}

// GET /api/usage/summary — auth (API key, CLI token or dashboard) is enforced in dashboardGuard.
export async function GET() {
  const connections = await getProviderConnections({ isActive: true });
  const usageById = {};
  await Promise.all(
    connections
      .filter((c) => c.provider === "claude" && c.authType === "oauth")
      .map(async (c) => { usageById[c.id] = await claudeUsage(c); }),
  );
  const summary = buildSummary({
    connections,
    usageById,
    byAccount: global._pendingRequests?.byAccount,
    settings: await loadSettings(),
  });
  return Response.json(summary);
}
