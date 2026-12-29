// Sticky auto-model choice per agent session: memory first, kv table so a restart keeps it.
// Holds only the chosen class/model/effort, never prompt text.
import { makeKv } from "@/lib/db/helpers/kvStore.js";

const kv = makeKv("autoModel");
const MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const MAX_MEMORY = 5000;
// On globalThis: route handlers may load separate copies of this module.
const memory = (globalThis.__9rAutoModel ||= new Map()); // key -> Promise<decision>

export const peekDecision = async (key) => (await memory.get(key)) || kv.get(key);

// Stores the promise, so parallel first requests share one decision.
export function decideOnce(key, decide) {
  let pending = memory.get(key);
  if (pending) return pending;
  pending = (async () => {
    const saved = await kv.get(key);
    if (saved) return saved;
    const decision = { ...(await decide()), t: Date.now() };
    await kv.set(key, decision);
    pruneOld().catch(() => {});
    return decision;
  })();
  if (memory.size >= MAX_MEMORY) memory.delete(memory.keys().next().value);
  memory.set(key, pending);
  pending.catch(() => memory.delete(key));
  return pending;
}

async function pruneOld() {
  const all = await kv.getAll();
  for (const [k, v] of Object.entries(all)) if (!(Date.now() - v?.t < MAX_AGE_MS)) await kv.remove(k);
}

export async function clearDecisions() {
  memory.clear();
  await kv.clear();
}

export const __forgetMemory = () => memory.clear(); // tests: simulates a restart
