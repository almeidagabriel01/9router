import { getSettings, updateSettings } from "@/lib/localDb";
import { normalizeRouting, ROUTING_DEFAULTS } from "@/lib/routingSchema.js";

// Rule for picking a Claude/Codex account by usage. Stored in the settings JSON under the
// key "routing". Every number lives in routingSchema.js (defaults = first install only).
export { ROUTING_DEFAULTS, normalizeRouting };

let cache = null;

export const resetRoutingCache = () => { cache = null; };

export async function getRoutingSettings() {
  if (cache && cache.expiresAt > Date.now()) return cache.value;
  const settings = await getSettings();
  const value = normalizeRouting(settings?.routing);
  cache = { value, expiresAt: Date.now() + value.configCacheSec * 1000 };
  return value;
}

// Shallow-merge a patch into the stored rule; takes effect on the next request.
export async function updateRoutingSettings(patch) {
  const settings = await getSettings();
  const next = normalizeRouting({ ...(settings?.routing || {}), ...patch });
  await updateSettings({ routing: next });
  cache = null;
  return next;
}

// Back to the first-install values (keeps nothing of the old rule).
export async function resetRoutingSettings() {
  const next = normalizeRouting({});
  await updateSettings({ routing: next });
  cache = null;
  return next;
}
