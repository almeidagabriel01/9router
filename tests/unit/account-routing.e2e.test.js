// End-to-end routing check: real SQLite (temp DATA_DIR), real handleChat -> auth -> balancer -> chatCore -> executor.
// Only the network (proxyAwareFetch) and the usage endpoint are mocked, so no real account is touched.
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "9r-e2e-"));
process.env.DATA_DIR = tmp;

const upstream = vi.hoisted(() => ({ calls: [], streams: [] }));
vi.mock("open-sse/utils/proxyFetch.js", async (orig) => ({
  ...(await orig()),
  // Streaming Claude reply that stays open until the test ends it (= an agent still working).
  proxyAwareFetch: async (url, opts) => {
    const body = JSON.parse(opts.body);
    const auth = opts.headers?.Authorization || opts.headers?.authorization || opts.headers?.["x-api-key"] || "";
    upstream.calls.push({ url: String(url), body, token: String(auth).replace(/^Bearer /, "") });
    let ctrl;
    const enc = new TextEncoder();
    const stream = new ReadableStream({ start(c) { ctrl = c; c.enqueue(enc.encode(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m", type: "message", role: "assistant", model: body.model, content: [], usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`)); } });
    upstream.streams.push({ end: () => { try { ctrl.enqueue(enc.encode(`event: message_stop\ndata: {"type":"message_stop"}\n\n`)); ctrl.close(); } catch {} } });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  },
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: async (_p, c) => c, updateProviderCredentials: vi.fn() }));

const db = await import("@/lib/db/index.js");
const bal = await import("@/sse/services/accountBalancer.js");
const { updateRoutingSettings, resetRoutingCache } = await import("@/lib/routingSettings.js");
const { getLoadSnapshot } = await import("../../src/sse/services/accountBalancer.js");
const { handleChat } = await import("../../src/sse/handlers/chat.js");
const loadRoute = await import("../../src/app/api/accounts/load/route.js");
const { PUT: putRouting } = await import("../../src/app/api/settings/routing/route.js");

const usage = {};
const conns = {};
let keys = {};
const names = ["gapsgames", "Pessoal", "Beyond"];

const open = [];
const ask = async (key, extra = {}) => { const r = await send(key, extra); open.push(r); return r; };
const send = (key, extra = {}) => handleChat(new Request("http://localhost/v1/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
  body: JSON.stringify({ model: "claude/claude-sonnet-4-5", stream: true, messages: [{ role: "user", content: "hi" }], ...extra }),
}));
const tokenOf = (i) => upstream.calls[i].token;
const idByToken = (t) => Object.values(conns).find((c) => c.accessToken === t)?.id;
const nameById = (id) => Object.keys(conns).find((n) => conns[n].id === id);
const loadNow = async () => {
  const res = await loadRoute.GET(new Request("http://localhost/api/accounts/load", { headers: { authorization: `Bearer ${keys.main}` } }));
  return Object.fromEntries((await res.json()).accounts.map((a) => [nameById(a.connectionId), a]));
};
const reset = async (patch = {}) => {
  upstream.streams.forEach((s) => s.end()); upstream.streams.length = 0; upstream.calls.length = 0;
  await Promise.all(open.splice(0).map((r) => r.body?.cancel().catch(() => {}))); // client hangs up -> load released
  await new Promise((r) => setTimeout(r, 20));
  resetRoutingCache();
  await updateRoutingSettings({ maxUtilization: 75, minAgentsOnHot: 1, tieBand: 5, preference: [], pinned: {}, perConnection: {}, ...patch });
};

beforeAll(async () => {
  await db.updateSettings({ requireApiKey: false, requireLogin: false });
  for (const [i, n] of names.entries()) {
    conns[n] = await db.createProviderConnection({ provider: "claude", authType: "oauth", name: n, email: `${n.toLowerCase()}@example.invalid`, accessToken: `tok-${n}`, refreshToken: `r-${n}`, isActive: true, priority: i + 1 });
    usage[conns[n].id] = { "5h": 10, "7d": 10 };
  }
  bal.__setUsageFetcher(async (c) => usage[c.id]);
  keys = { main: (await db.createApiKey("main", "m1")).key, pin: (await db.createApiKey("pinned", "m1")).key };
  keys.pinId = (await db.getApiKeyByKey(keys.pin)).id;
});
afterAll(async () => { upstream.streams.forEach((s) => s.end()); await new Promise((r) => setTimeout(r, 50)); fs.rmSync(tmp, { recursive: true, force: true }); });

describe("routing end-to-end (mocked upstream)", () => {
  it("spreads 3 simulated agents across the 3 accounts and reports the load", async () => {
    await reset();
    for (let i = 0; i < 3; i++) await ask(keys.main);
    expect(new Set(upstream.calls.map((c) => c.token)).size).toBe(3);
    const l = await loadNow();
    expect(names.map((n) => l[n].activeAgents)).toEqual([1, 1, 1]);
  });

  it("never shows an account e-mail in the load report", async () => {
    const mail = "someone@example.invalid";
    const c = await db.createProviderConnection({ provider: "codex", authType: "oauth", email: mail, accessToken: "tok-m", refreshToken: "r-m", isActive: true });
    const res = await loadRoute.GET(new Request("http://localhost/api/accounts/load", { headers: { authorization: `Bearer ${keys.main}` } }));
    const text = await res.text();
    await db.deleteProviderConnection(c.id);
    expect(JSON.parse(text).accounts.find((a) => a.connectionId === c.id).name).toBe("s***");
    expect(text).not.toContain("@");
  });

  it("releases the load when the agent's stream ends", async () => {
    await reset();
    const res = await ask(keys.main);
    expect(Object.values(await loadNow()).reduce((s, a) => s + a.activeAgents, 0)).toBe(1);
    upstream.streams[0].end();
    await res.text();
    expect(Object.values(await loadNow()).reduce((s, a) => s + a.activeAgents, 0)).toBe(0);
  });

  it("avoids an account above the limit but keeps minAgentsOnHot agents on it", async () => {
    await reset({ minAgentsOnHot: 2 });
    usage[conns.gapsgames.id] = { "5h": 90, "7d": 20 };
    bal.__setUsageFetcher(async (c) => usage[c.id]);
    for (let i = 0; i < 6; i++) await ask(keys.main);
    const l = await loadNow();
    expect(l.gapsgames.hot).toBe(true);
    expect(l.gapsgames.activeAgents).toBe(2);               // kept alive, never emptied, capped at 2
    expect(l.Pessoal.activeAgents + l.Beyond.activeAgents).toBe(4); // the rest went to the cool ones
    usage[conns.gapsgames.id] = { "5h": 10, "7d": 10 };
    bal.__setUsageFetcher(async (c) => usage[c.id]);
  });

  it("a pinned API key always uses its account (set through the panel's PUT)", async () => {
    await reset();
    const res = await putRouting(new Request("http://x/api/settings/routing", { method: "PUT", body: JSON.stringify({ pinned: { [keys.pinId]: conns.Beyond.id } }) }));
    expect(res.status).toBe(200);
    for (let i = 0; i < 3; i++) await ask(keys.pin);
    expect(upstream.calls.map((c) => idByToken(c.token))).toEqual(Array(3).fill(conns.Beyond.id));
    await ask(keys.main); // other keys are still balanced (Beyond now busy)
    expect(idByToken(tokenOf(3))).not.toBe(conns.Beyond.id);
  });

  it("per-account model allow-list and default effort reach the upstream request", async () => {
    await reset();
    await putRouting(new Request("http://x/api/settings/routing", { method: "PUT", body: JSON.stringify({
      perConnection: {
        [conns.gapsgames.id]: { models: ["claude-opus-4-5"], effort: "high" },   // not allowed for sonnet
        [conns.Pessoal.id]: { models: [], effort: "low" },
        [conns.Beyond.id]: { models: [], effort: null },
      } }) }));
    await ask(keys.main);                      // lands on Pessoal (gapsgames filtered out)
    expect(idByToken(tokenOf(0))).toBe(conns.Pessoal.id);
    expect(upstream.calls[0].body.thinking?.budget_tokens).toBe(1024);     // account effort "low"
    expect(upstream.calls.every((c) => idByToken(c.token) !== conns.gapsgames.id)).toBe(true);
    await ask(keys.main, { reasoning_effort: "high" }); // client's own effort wins
    expect(upstream.calls[1].body.thinking?.budget_tokens).toBeGreaterThan(1024);
  });

  it("a model no account allows leaves no agent slot reserved", async () => {
    await reset();
    await putRouting(new Request("http://x/api/settings/routing", { method: "PUT", body: JSON.stringify({
      perConnection: {}, perProvider: { claude: { models: ["claude-opus-4-5"] } },
    }) }));
    const res = await ask(keys.main);
    expect(res.status).toBe(404);
    expect(getLoadSnapshot()).toEqual({});
  });
});
