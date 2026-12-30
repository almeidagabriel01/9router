import { getClaudeUsage } from "open-sse/services/usage/claude.js";
import { getCodexUsage } from "open-sse/services/usage/codex.js";
import { getRoutingSettings } from "@/lib/routingSettings.js";
import { maskLabel, hasReset } from "@/lib/usageSummary.js";
import { USAGE_STALE_MAX_MS } from "open-sse/config/runtimeConfig.js";
import { effectiveFor, normalizeRouting, BALANCEABLE_PROVIDERS } from "@/lib/routingSchema.js";

// Last rule read; lets the sync helpers (acquireLoad/getLoad) follow the panel without awaiting.
let lastRouting = normalizeRouting({});
const track = (routing) => { lastRouting = routing; return routing; };

// ---- load (active agents per connection) ----
// A connection's load = requests in flight, or (agentActiveSec > 0) the highest in-flight count
// seen in the last agentActiveSec seconds, so a short pause between an agent's calls does not
// make the account look empty.
const loadById = new Map();
const peaks = new Map(); // connectionId -> [{ t, n }]

function notePeak(id, n) {
  const list = peaks.get(id) || [];
  list.push({ t: Date.now(), n });
  peaks.set(id, list.slice(-200));
}

export function acquireLoad(connectionId) {
  if (!connectionId) return () => {};
  const next = (loadById.get(connectionId) || 0) + 1;
  loadById.set(connectionId, next);
  notePeak(connectionId, next);
  let done = false;
  const release = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    const n = (loadById.get(connectionId) || 1) - 1;
    if (n > 0) loadById.set(connectionId, n); else loadById.delete(connectionId);
    notePeak(connectionId, Math.max(n, 0));
  };
  const timer = setTimeout(release, lastRouting.agentLeakMin * 60000);
  timer.unref?.();
  return release;
}

export function getLoad(connectionId) {
  const live = Math.max(loadById.get(connectionId) || 0, sessionCount(connectionId));
  const windowMs = lastRouting.agentActiveSec * 1000;
  if (!windowMs) return live;
  const since = Date.now() - windowMs;
  return (peaks.get(connectionId) || []).reduce((m, p) => (p.t >= since ? Math.max(m, p.n) : m), live);
}
// ---- sessions (distribution on): one session = one agent, bound to an account while it keeps calling ----
const sessions = new Map(); // sessionId -> { id: connectionId, t }
const sessionWindowMs = () => (lastRouting.distribution ? lastRouting.sessionActiveSec * 1000 : 0);

function pruneSessions(now = Date.now()) {
  const w = lastRouting.sessionActiveSec * 1000;
  for (const [sid, v] of sessions) if (now - v.t > w) sessions.delete(sid);
}
export function sessionCount(connectionId, exceptSid = null) {
  if (!sessionWindowMs()) return 0;
  pruneSessions();
  let n = 0;
  for (const [sid, v] of sessions) if (v.id === connectionId && sid !== exceptSid) n++;
  return n;
}
export const __clearSessions = () => { sessions.clear(); agents.clear(); };

// ---- agents seen per account, for GET /api/orca/status (any strategy) ----
const agents = (globalThis.__9rAgents ||= new Map()); // agent key -> { sessionId, connectionId, model, effort, since, t, busy }
const agentWindowMs = () => (lastRouting.sessionActiveSec || 600) * 1000;

export function noteAgent({ key, sessionId }, { connectionId, model, effort }) {
  const prev = agents.get(key);
  const entry = { sessionId, connectionId, model, effort, since: prev?.since || new Date().toISOString(), t: Date.now(), busy: (prev?.busy || 0) + 1 };
  agents.set(key, entry);
  if (agents.size > 5000) agents.delete(agents.keys().next().value);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const now = agents.get(key);
    if (now) { now.busy = Math.max(0, now.busy - 1); now.t = Date.now(); }
  };
}

export function listAgents(connectionId) {
  for (const [key, a] of agents) {
    const idle = Date.now() - a.t;
    if (idle > (a.busy ? lastRouting.agentLeakMin * 60000 : agentWindowMs())) agents.delete(key);
  }
  return [...agents.values()].filter((a) => a.connectionId === connectionId)
    .map(({ sessionId, model, effort, since }) => ({ sessionId, model, effort, since }));
}

export const getLoadSnapshot = () => Object.fromEntries([...new Set([...loadById.keys(), ...peaks.keys(), ...[...sessions.values()].map((v) => v.id)])].map((id) => [id, getLoad(id)]).filter(([, n]) => n > 0));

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
const usageCache = new Map(); // connectionId -> { value, at, goodAt, pending }
let usageFetcher = defaultUsageFetcher;
export const __setUsageFetcher = (fn) => { usageFetcher = fn || defaultUsageFetcher; usageCache.clear(); };

const pct = (q) => (q && Number.isFinite(q.used) ? q.used : null);

export function windowsFromQuotas(provider, quotas) {
  if (!quotas) return null;
  const q5 = provider === "claude" ? quotas["session (5h)"] : quotas.session;
  const q7 = provider === "claude" ? quotas["weekly (7d)"] : quotas.weekly;
  const five = pct(q5), seven = pct(q7);
  if (five === null && seven === null) return null;
  const resets = { "5h": q5?.resetAt || null, "7d": q7?.resetAt || null };
  return { "5h": five, "7d": seven, ...(resets["5h"] || resets["7d"] ? { resets } : {}) };
}

async function defaultUsageFetcher(conn, routing) {
  if (!["claude", "codex"].includes(conn.provider) || !conn.accessToken || conn.authType === "apikey") return null; // only these have a usage reader
  const usage = conn.provider === "codex"
    ? await getCodexUsage(conn.accessToken)
    : await getClaudeUsage(conn.accessToken, null, { maxAgeMs: (routing?.usageTtlSec ?? 60) * 1000 });
  return windowsFromQuotas(conn.provider, usage?.quotas);
}

function refresh(conn, entry, routing) {
  const ttl = routing.usageTtlSec * 1000;
  // A failed read is retried after half the TTL, and forgets a value that is already too old.
  const failed = () => {
    entry.at = Date.now() - ttl / 2;
    // Two TTLs at least, so a long configured TTL does not drop the reading on its first failure.
    if (Date.now() - entry.goodAt >= Math.max(USAGE_STALE_MAX_MS, ttl * 2)) entry.value = null;
  };
  entry.pending = usageFetcher(conn, routing)
    .then((v) => { if (v) { entry.value = v; entry.at = entry.goodAt = Date.now(); } else failed(); })
    .catch(failed)
    .finally(() => { entry.pending = null; });
  return entry.pending;
}

// Windows whose reset time has passed become unknown (null).
function current(value) {
  if (!value?.resets) return value;
  const out = { ...value };
  for (const w of ["5h", "7d"]) if (hasReset(value.resets[w])) out[w] = null;
  return out;
}

// Stale-while-revalidate: never blocks on a connection that already has a reading.
export async function getUsage(conn, routing = lastRouting) {
  let entry = usageCache.get(conn.id);
  if (!entry) { entry = { value: null, at: 0, pending: null }; usageCache.set(conn.id, entry); }
  if (!entry.pending && Date.now() - entry.at >= routing.usageTtlSec * 1000) refresh(conn, entry, routing);
  if (!entry.value && entry.pending && routing.usageColdWaitMs > 0) {
    await Promise.race([entry.pending, new Promise((r) => setTimeout(r, routing.usageColdWaitMs).unref?.())]);
  }
  return current(entry.value);
}

// ---- the rule (pure) ----
// Busiest of the checked windows (the account's own list, else the global one). No reading
// at all -> routing.unknownUsage.
export function utilizationOf(windows, routing, connectionId) {
  const checked = effectiveFor(routing, connectionId).windows;
  const vals = windows ? checked.map((w) => windows[w]).filter((v) => Number.isFinite(v)) : [];
  return vals.length ? Math.max(...vals) : routing.unknownUsage;
}

function prefRank(conn, routing) {
  const i = routing.preference.indexOf(conn.id);
  return i >= 0 ? i : routing.preference.length + (conn.priority || 999);
}

/**
 * Pick a connection by usage. Criteria (routing.criteria, default usage > load > preference):
 * usage ascending in tieBand steps, fewest active agents, preference. An account at or above its
 * ceiling (maxUtilization, global or its own) is skipped, except to keep minAgentsOnHot agents
 * on it; at its limit (limitUtilization) it gets nothing; if every account is hot and full the
 * least used wins.
 * @param {object[]} conns candidates
 * @param {{ windows: Map|object, load: (id)=>number, routing: object }} ctx
 */
export function pickByUsage(conns, { windows, load, routing }) {
  const get = (id) => (windows instanceof Map ? windows.get(id) : windows?.[id]);
  const band = (r) => (routing.tieBand > 0 ? Math.floor(r.u / routing.tieBand) : r.u);
  const rows = conns.map((c) => {
    const eff = effectiveFor(routing, c.id);
    const u = utilizationOf(get(c.id), routing, c.id);
    return { c, u, eff, load: load(c.id), rank: prefRank(c, routing), hot: u >= eff.maxUtilization };
  });
  const key = { usage: band, load: (r) => r.load, preference: (r) => r.rank };
  // Distribution on: fewest active agents decides first, so agents spread evenly; usage still skips hot accounts.
  const criteria = routing.distribution ? ["load", ...routing.criteria.filter((k) => k !== "load")] : routing.criteria;
  const cmp = (a, b) => {
    for (const k of criteria) { const d = key[k](a) - key[k](b); if (d) return d; }
    return a.u - b.u;
  };
  const keepAlive = rows.filter((r) => r.hot && r.u < r.eff.limitUtilization && r.load < r.eff.minAgentsOnHot);
  const cool = rows.filter((r) => !r.hot);
  const best = keepAlive.sort(cmp)[0] || cool.sort(cmp)[0]
    || rows.sort((a, b) => a.u - b.u || a.load - b.load || a.rank - b.rank)[0];
  return best?.c || null;
}

// Drain: the first account by preference that is under its limit; all at the limit -> least used.
export function pickDrain(conns, { windows, routing }) {
  const used = (c) => utilizationOf(windows.get(c.id), routing, c.id);
  const ordered = [...conns].sort((a, b) => prefRank(a, routing) - prefRank(b, routing));
  return ordered.find((c) => used(c) < effectiveFor(routing, c.id).limitUtilization)
    || ordered.sort((a, b) => used(a) - used(b))[0] || null;
}

// Distribution off = the original flow (only the providers with a usage reader, as listed).
export const isBalanced = (routing, providerId) => routing.balancedProviders.includes(providerId)
  || (routing.distribution && routing.balancedProviders.includes("*"))
  || (routing.balancedProviders.includes("*") && BALANCEABLE_PROVIDERS.includes(providerId));

// ---- entry point used by auth.js ----
export async function selectConnection(providerId, available, { apiKeyId = null, sessionId = null, globalPool = false, routing: snapshot } = {}) {
  const routing = track(snapshot || await getRoutingSettings());
  const pinnedId = apiKeyId ? routing.pinned[apiKeyId] : null;
  const pinned = pinnedId && available.find((c) => c.id === pinnedId);
  if (pinned) return { connection: pinned, reason: "pinned" };
  if (routing.drain) {
    const windows = new Map();
    await Promise.all(available.map(async (c) => windows.set(c.id, await getUsage(c, routing))));
    return { connection: pickDrain(available, { windows, routing }), reason: "drain" };
  }
  if (!globalPool && !isBalanced(routing, providerId)) return { connection: null };
  const windows = new Map();
  await Promise.all(available.map(async (c) => windows.set(c.id, await getUsage(c, routing))));
  const sid = routing.distribution && routing.sessionActiveSec > 0 ? sessionId : null;
  if (!sid) return { connection: pickByUsage(available, { windows, load: getLoad, routing }), reason: "usage" };
  // Same agent keeps its account while it is under the limit; a new agent goes to the account with fewest agents.
  pruneSessions();
  const bound = sessions.get(sid);
  const mine = bound && available.find((c) => c.id === bound.id);
  const full = mine && utilizationOf(windows.get(mine.id), routing, mine.id) >= effectiveFor(routing, mine.id).limitUtilization;
  const load = (id) => Math.max(loadById.get(id) || 0, sessionCount(id, sid));
  const connection = mine && !full ? mine : pickByUsage(available, { windows, load, routing });
  if (connection) sessions.set(sid, { id: connection.id, t: Date.now() });
  return { connection, reason: "session" };
}

// Snapshot for GET /api/accounts/load (no secrets).
export async function describeLoad(connections) {
  const routing = track(await getRoutingSettings());
  return Promise.all(connections.map(async (c) => {
    const w = (routing.distribution || isBalanced(routing, c.provider)) ? await getUsage(c, routing) : null;
    const eff = effectiveFor(routing, c.id);
    const max = w ? utilizationOf(w, routing, c.id) : null;
    return {
      connectionId: c.id,
      provider: c.provider,
      name: maskLabel(c.displayName || c.name) || null, // OAuth accounts are often named by their e-mail
      activeAgents: getLoad(c.id),
      utilization: w ? { "5h": w["5h"], "7d": w["7d"], max } : null,
      hot: w ? max >= eff.maxUtilization : false,
      effective: eff,
    };
  }));
}
