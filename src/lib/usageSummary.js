// Per-account usage summary for external consumers (Orca bar). Pure builder + thin loader.
const DEFAULT_MAX_UTILIZATION = 75; // only used when routing settings are unavailable
const WINDOW_KEYS = { "5h": "session (5h)", "7d": "weekly (7d)" };

export function maskLabel(name) {
  const s = String(name || "").trim();
  const at = s.indexOf("@");
  return at < 0 ? s : `${s.slice(0, 1)}***`;
}

function windowOf(usage, id) {
  const q = usage?.quotas?.[WINDOW_KEYS[id]];
  if (!q || typeof q.used !== "number") return null;
  return { usedPercent: Math.round(q.used * 10) / 10, resetAt: q.resetAt || null };
}

function activeCount(byAccount, id) {
  return Object.values(byAccount?.[id] || {}).reduce((a, n) => a + n, 0);
}

function isLocked(conn, now) {
  return Object.entries(conn).some(
    ([k, v]) => k.startsWith("modelLock_") && v && new Date(v).getTime() > now,
  );
}

export function buildSummary({ connections, usageById = {}, byAccount = {}, settings = {}, now = Date.now() }) {
  const max = Number.isFinite(settings.maxUtilization) ? settings.maxUtilization : DEFAULT_MAX_UTILIZATION;
  const windows = Array.isArray(settings.windows) && settings.windows.length ? settings.windows : ["5h", "7d"];
  const accounts = connections
    .filter((c) => c.isActive !== false)
    .map((c) => {
      const usage = usageById[c.id];
      const w5h = windowOf(usage, "5h");
      const w7d = windowOf(usage, "7d");
      const byId = { "5h": w5h, "7d": w7d };
      const peak = Math.max(0, ...windows.map((id) => byId[id]?.usedPercent ?? 0));
      let status = "ok";
      if (isLocked(c, now) || peak >= 100) status = "limitado";
      else if (peak >= max) status = "evitado";
      return {
        id: c.id,
        provider: c.provider,
        label: maskLabel(c.name || c.displayName || c.email),
        window5h: w5h,
        window7d: w7d,
        activeAgents: activeCount(byAccount, c.id),
        status,
      };
    });
  return { generatedAt: new Date(now).toISOString(), maxUtilization: max, accounts };
}
