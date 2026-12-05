import { getClaudeUsage } from "open-sse/services/usage/claude.js";
import { getCodexUsage } from "open-sse/services/usage/codex.js";
import { getRoutingSettings } from "@/lib/routingSettings.js";

// Providers whose subscription (OAuth) accounts are picked by usage.
export const USAGE_BALANCED_PROVIDERS = new Set(["claude", "codex"]);

const USAGE_TTL_MS = 60000;        // refresh a connection's usage at most this often
const USAGE_COLD_WAIT_MS = 2500;   // first read waits this long, then routes without it
const LOAD_LEAK_MS = 30 * 60000;   // safety net: a leaked reservation expires

// ---- load (active agents per connection) ----
const loadById = new Map();

export function acquireLoad(connectionId) {
  if (!connectionId) return () => {};
  loadById.set(connectionId, (loadById.get(connectionId) || 0) + 1);
  let done = false;
  const release = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    const n = (loadById.get(connectionId) || 1) - 1;
    if (n > 0) loadById.set(connectionId, n); else loadById.delete(connectionId);
  };
  const timer = setTimeout(release, LOAD_LEAK_MS);
  timer.unref?.();
  return release;
}

export const getLoad = (connectionId) => loadById.get(connectionId) || 0;
export const getLoadSnapshot = () => Object.fromEntries(loadById);

// Release when the response body finishes, errors or is cancelled by the client.
export function releaseWhenDone(response, release) {
  if (!response?.body) { release(); return response; }
  const reader = response.body.getReader();
  const stream = new ReadableStream({
    async pull(ctrl) {
      try {
        const { done, value } = await reader.read();
        if (done) { release(); ctrl.close(); } else ctrl.enqueue(value);
      } catch (e) { release(); ctrl.error(e); }
    },
    cancel(reason) { release(); return reader.cancel(reason); },
  });
  return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
}

// ---- usage (% used per window) ----
const usageCache = new Map(); // connectionId -> { value, at, pending }
let usageFetcher = defaultUsageFetcher;
export const __setUsageFetcher = (fn) => { usageFetcher = fn || defaultUsageFetcher; usageCache.clear(); };

const pct = (q) => (q && Number.isFinite(q.used) ? q.used : null);

export function windowsFromQuotas(provider, quotas) {
  if (!quotas) return null;
  const five = provider === "claude" ? pct(quotas["session (5h)"]) : pct(quotas.session);
  const seven = provider === "claude" ? pct(quotas["weekly (7d)"]) : pct(quotas.weekly);
  return five === null && seven === null ? null : { "5h": five, "7d": seven };
}

async function defaultUsageFetcher(conn) {
  if (!conn.accessToken || conn.authType === "apikey") return null;
  const usage = conn.provider === "codex" ? await getCodexUsage(conn.accessToken) : await getClaudeUsage(conn.accessToken);
  return windowsFromQuotas(conn.provider, usage?.quotas);
}

function refresh(conn, entry) {
  entry.pending = usageFetcher(conn)
    .then((v) => { if (v) { entry.value = v; entry.at = Date.now(); } else entry.at = Date.now() - USAGE_TTL_MS / 2; })
    .catch(() => { entry.at = Date.now() - USAGE_TTL_MS / 2; })
    .finally(() => { entry.pending = null; });
  return entry.pending;
}

// Stale-while-revalidate: never blocks on a connection that already has a reading.
export async function getUsage(conn) {
  let entry = usageCache.get(conn.id);
  if (!entry) { entry = { value: null, at: 0, pending: null }; usageCache.set(conn.id, entry); }
  if (!entry.pending && Date.now() - entry.at >= USAGE_TTL_MS) refresh(conn, entry);
  if (!entry.value && entry.pending) {
    await Promise.race([entry.pending, new Promise((r) => setTimeout(r, USAGE_COLD_WAIT_MS).unref?.())]);
  }
  return entry.value;
}

// ---- the rule (pure) ----
export function utilizationOf(windows, routing) {
  if (!windows) return 0;
  const vals = routing.windows.map((w) => windows[w]).filter((v) => Number.isFinite(v));
  return vals.length ? Math.max(...vals) : 0;
}

function prefRank(conn, routing) {
  const i = routing.preference.indexOf(conn.id);
  return i >= 0 ? i : routing.preference.length + (conn.priority || 999);
}

/**
 * Pick a connection by usage. Order: busiest window ascending (in tieBand steps),
 * then fewest active agents, then preference. Hot accounts (>= maxUtilization) are
 * skipped except to keep minAgentsOnHot agents on them; if every account is hot
 * and full, the least used wins.
 * @param {object[]} conns candidates
 * @param {{ windows: Map|object, load: (id)=>number, routing: object }} ctx
 */
export function pickByUsage(conns, { windows, load, routing }) {
  const get = (id) => (windows instanceof Map ? windows.get(id) : windows?.[id]);
  const band = (r) => (routing.tieBand > 0 ? Math.floor(r.u / routing.tieBand) : r.u);
  const rows = conns.map((c) => {
    const u = utilizationOf(get(c.id), routing);
    return { c, u, load: load(c.id), rank: prefRank(c, routing), hot: u >= routing.maxUtilization };
  });
  const cmp = (a, b) => band(a) - band(b) || a.load - b.load || a.rank - b.rank || a.u - b.u;
  const keepAlive = rows.filter((r) => r.hot && r.u < 100 && r.load < routing.minAgentsOnHot);
  const cool = rows.filter((r) => !r.hot);
  const best = keepAlive.sort(cmp)[0] || cool.sort(cmp)[0]
    || rows.sort((a, b) => a.u - b.u || a.load - b.load || a.rank - b.rank)[0];
  return best?.c || null;
}

// ---- entry point used by auth.js ----
export async function selectConnection(providerId, available, { apiKeyId = null } = {}) {
  const routing = await getRoutingSettings();
  const pinnedId = apiKeyId ? routing.pinned[apiKeyId] : null;
  const pinned = pinnedId && available.find((c) => c.id === pinnedId);
  if (pinned) return { connection: pinned, reason: "pinned" };
  if (!USAGE_BALANCED_PROVIDERS.has(providerId)) return { connection: null };
  const windows = new Map();
  await Promise.all(available.map(async (c) => windows.set(c.id, await getUsage(c))));
  return { connection: pickByUsage(available, { windows, load: getLoad, routing }), reason: "usage" };
}

// Snapshot for GET /api/accounts/load (no secrets).
export async function describeLoad(connections) {
  const routing = await getRoutingSettings();
  return Promise.all(connections.map(async (c) => {
    const w = USAGE_BALANCED_PROVIDERS.has(c.provider) ? await getUsage(c) : null;
    return {
      connectionId: c.id,
      provider: c.provider,
      name: c.displayName || c.name || null,
      activeAgents: getLoad(c.id),
      utilization: w ? { "5h": w["5h"], "7d": w["7d"], max: utilizationOf(w, routing) } : null,
      hot: w ? utilizationOf(w, routing) >= routing.maxUtilization : false,
    };
  }));
}
