// Per-account usage summary for external consumers (Orca bar). Pure builder + thin loader.
import { normalizeRouting, effectiveFor, ceilingFor } from "@/lib/routingSchema.js";

const WINDOW_KEYS = {
  claude: { "5h": "session (5h)", "7d": "weekly (7d)" },
  codex: { "5h": "session", "7d": "weekly" },
};

export function maskLabel(name) {
  const s = String(name || "").trim();
  const at = s.indexOf("@");
  return at < 0 ? s : `${s.slice(0, 1)}***`;
}

// A reading taken before its window reset says nothing about the current window.
export const hasReset = (resetAt, now = Date.now()) => Date.parse(resetAt) <= now;

function windowOf(usage, provider, id, now) {
  const q = usage?.quotas?.[(WINDOW_KEYS[provider] || {})[id]];
  if (!q || typeof q.used !== "number" || hasReset(q.resetAt, now)) return null;
  return { usedPercent: Math.round(q.used * 10) / 10, resetAt: q.resetAt || null };
}

function isLocked(conn, now) {
  return Object.entries(conn).some(
    ([k, v]) => k.startsWith("modelLock_") && v && new Date(v).getTime() > now,
  );
}

// `settings` is the routing rule (getRoutingSettings()); every threshold comes from it.
// `loadById` (balancer view) wins over `byAccount` (pending-request counters) when higher.
export function buildSummary({ connections, usageById = {}, byAccount = {}, loadById = {}, settings = {}, now = Date.now() }) {
  const routing = normalizeRouting(settings);
  const accounts = connections
    .filter((c) => c.isActive !== false)
    .map((c) => {
      const usage = usageById[c.id];
      const w5h = windowOf(usage, c.provider, "5h", now);
      const w7d = windowOf(usage, c.provider, "7d", now);
      const byId = { "5h": w5h, "7d": w7d };
      const eff = effectiveFor(routing, c.id);
      const known = eff.windows.map((id) => byId[id]?.usedPercent).filter((v) => v !== undefined);
      const assumed = (routing.balancedProviders.includes("*") || routing.balancedProviders.includes(c.provider)) ? routing.unknownUsage : 0;
      const peak = known.length ? Math.max(...known) : assumed;
      let status = "ok";
      if (isLocked(c, now) || peak >= eff.limitUtilization) status = "limitado";
      else if (peak >= eff.maxUtilization) status = "evitado";
      const pending = Object.values(byAccount?.[c.id] || {}).reduce((a, n) => a + n, 0);
      return {
        id: c.id,
        provider: c.provider,
        label: maskLabel(c.name || c.displayName || c.email),
        window5h: w5h,
        window7d: w7d,
        activeAgents: Math.max(pending, loadById[c.id] || 0),
        status,
        // Consumers use this direct value to render a per-account ceiling.
        // Keep `effective` for the rest of the routing policy contract.
        maxUtilization: eff.maxUtilization,
        effective: eff,
        ceiling: ceilingFor(routing, c.id, c.provider, c.name),
      };
    });
  const providers = [...new Set(accounts.map((a) => a.provider))].map((provider) => {
    const mine = accounts.filter((a) => a.provider === provider);
    const { model, effort } = ceilingFor(routing, null, provider);
    return { provider, ceiling: { model, effort }, accounts: mine.length, activeAgents: mine.reduce((n, a) => n + a.activeAgents, 0), available: mine.some((a) => a.status !== "limitado"), alternatives: routing.providerAlternatives[provider] || [] };
  });
  const { maxUtilization, limitUtilization, minAgentsOnHot, tieBand, unknownUsage, usageTtlSec, agentActiveSec, windows, criteria, balancedProviders, distribution } = routing;
  return {
    generatedAt: new Date(now).toISOString(),
    maxUtilization,
    parameters: { maxUtilization, limitUtilization, minAgentsOnHot, tieBand, unknownUsage, usageTtlSec, agentActiveSec, windows, criteria, balancedProviders, distribution },
    accounts,
    providers,
    modelTiers: routing.modelTiers,
    providerAlternatives: routing.providerAlternatives,
  };
}
