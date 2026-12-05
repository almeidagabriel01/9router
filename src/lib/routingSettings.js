import { getSettings, updateSettings } from "@/lib/localDb";

// Rule for picking a Claude/Codex account by usage. Stored in the settings JSON
// under the key "routing" (the settings table only has the row id=1).
export const ROUTING_DEFAULTS = Object.freeze({
  maxUtilization: 75,   // % of the busiest window above which an account is "hot"
  minAgentsOnHot: 1,    // agents a hot account keeps so it is never emptied
  windows: ["5h", "7d"],
  tieBand: 5,           // utilization points treated as a tie (then load, then preference)
  preference: [],       // connectionIds, most preferred first; empty = connection.priority
  pinned: {},           // { apiKeyId: connectionId }
  perConnection: {},    // { connectionId: { models: [], effort: null } }
});

const CACHE_MS = 2000;
let cache = null;

const num = (v, d, min, max) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
};
const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});

export function normalizeRouting(raw) {
  const r = obj(raw);
  const windows = Array.isArray(r.windows) ? r.windows.filter((w) => w === "5h" || w === "7d") : [];
  return {
    maxUtilization: num(r.maxUtilization, ROUTING_DEFAULTS.maxUtilization, 1, 100),
    minAgentsOnHot: num(r.minAgentsOnHot, ROUTING_DEFAULTS.minAgentsOnHot, 0, 1000),
    windows: windows.length ? windows : [...ROUTING_DEFAULTS.windows],
    tieBand: num(r.tieBand, ROUTING_DEFAULTS.tieBand, 0, 100),
    preference: Array.isArray(r.preference) ? r.preference.filter((x) => typeof x === "string") : [],
    pinned: obj(r.pinned),
    perConnection: obj(r.perConnection),
  };
}

export const resetRoutingCache = () => { cache = null; };

export async function getRoutingSettings() {
  if (cache && cache.expiresAt > Date.now()) return cache.value;
  const settings = await getSettings();
  const value = normalizeRouting(settings?.routing);
  cache = { value, expiresAt: Date.now() + CACHE_MS };
  return value;
}

// Shallow-merge a patch into the stored rule; takes effect on the next request.
export async function updateRoutingSettings(patch) {
  const settings = await getSettings();
  const next = normalizeRouting({ ...obj(settings?.routing), ...obj(patch) });
  await updateSettings({ routing: next });
  cache = null;
  return next;
}
