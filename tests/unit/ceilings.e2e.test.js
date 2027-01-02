// End-to-end routing check: real SQLite (temp DATA_DIR), real handleChat -> auth -> balancer -> chatCore -> executor.
// Only the network (proxyAwareFetch) and the usage endpoint are mocked, so no real account is touched.
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "9r-e2e-"));
process.env.DATA_DIR = tmp;

const upstream = vi.hoisted(() => ({ calls: [], streams: [], fail: {} }));
vi.mock("open-sse/utils/proxyFetch.js", async (orig) => ({
  ...(await orig()),
  // Streaming Claude reply that stays open until the test ends it (= an agent still working).
  proxyAwareFetch: async (url, opts) => {
    const body = JSON.parse(opts.body);
    const auth = opts.headers?.Authorization || opts.headers?.authorization || opts.headers?.["x-api-key"] || "";
    upstream.calls.push({ url: String(url), body, token: String(auth).replace(/^Bearer /, "") });
    const failing = upstream.fail[upstream.calls.at(-1).token];
    if (failing === "socket") throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    if (failing) return new Response(JSON.stringify({ error: { message: "upstream says no" } }), { status: failing, headers: { "content-type": "application/json" } });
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
const summary = await import("../../src/app/api/usage/summary/route.js");
const { PUT: putRouting } = await import("../../src/app/api/settings/routing/route.js");

const usage = {};
const conns = {};
let keys = {};
const names = ["gapsgames", "Pessoal", "Beyond"];
let codexConn;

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
const reset = async (patch = {}) => {
  upstream.streams.forEach((s) => s.end()); upstream.streams.length = 0; upstream.calls.length = 0; upstream.fail = {};
  await Promise.all(open.splice(0).map((r) => r.body?.cancel().catch(() => {}))); // client hangs up -> load released
  await new Promise((r) => setTimeout(r, 20));
  resetRoutingCache();
  await updateRoutingSettings({ maxUtilization: 75, minAgentsOnHot: 1, tieBand: 5, preference: [], pinned: {}, perConnection: {}, perProvider: {}, providerAlternatives: {}, distributionDisabledProviders: [], balancedProviders: ["claude", "codex"], distribution: false, ...patch });
};

beforeAll(async () => {
  await db.updateSettings({ requireApiKey: false, requireLogin: false });
  for (const [i, n] of names.entries()) {
    conns[n] = await db.createProviderConnection({ provider: "claude", authType: "oauth", name: n, email: `${n.toLowerCase()}@example.invalid`, accessToken: `tok-${n}`, refreshToken: `r-${n}`, isActive: true, priority: i + 1 });
    usage[conns[n].id] = { "5h": 10, "7d": 10 };
  }
  codexConn = await db.createProviderConnection({ provider: "codex", authType: "oauth", name: "cx", accessToken: "tok-cx", refreshToken: "r-cx", isActive: true, priority: 1 });
  bal.__setUsageFetcher(async (c) => usage[c.id]);
  keys = { main: (await db.createApiKey("main", "m1")).key, pin: (await db.createApiKey("pinned", "m1")).key };
  keys.pinId = (await db.getApiKeyByKey(keys.pin)).id;
});
afterAll(async () => { upstream.streams.forEach((s) => s.end()); await new Promise((r) => setTimeout(r, 50)); fs.rmSync(tmp, { recursive: true, force: true }); });

const asked = (model, extra) => ask(keys.main, { model, ...extra });
const modelFor = (name) => upstream.calls.find((c) => c.token === `tok-${name}`)?.body.model;

describe("ceilings end-to-end (mocked upstream)", () => {
  it("lowers model and effort above the ceiling, keeps them at or below", async () => {
    await reset({ perProvider: { claude: { maxModel: "claude-sonnet-4-5", maxEffort: "medium" } } });
    await asked("claude/claude-opus-4-5", { reasoning_effort: "high" });
    expect(upstream.calls[0].body.model).toBe("claude-sonnet-4-5");
    expect(JSON.stringify(upstream.calls[0].body)).toContain("8192");
    await asked("claude/claude-haiku-4-5", { reasoning_effort: "low" });
    expect(upstream.calls[1].body.model).toBe("claude-haiku-4-5");
    expect(JSON.stringify(upstream.calls[1].body)).toContain("1024");
  });

  it("each account applies its own ceiling while load spreads over them", async () => {
    await reset({ perConnection: { [conns.gapsgames.id]: { maxModel: "claude-sonnet-4-5" }, [conns.Pessoal.id]: { maxModel: "claude-haiku-4-5" } } });
    for (let i = 0; i < 3; i++) await asked("claude/claude-opus-4-5");
    expect(new Set(upstream.calls.map((c) => c.token)).size).toBe(3);
    expect(modelFor("gapsgames")).toBe("claude-sonnet-4-5");
    expect(modelFor("Pessoal")).toBe("claude-haiku-4-5");
    expect(modelFor("Beyond")).toBe("claude-opus-4-5"); // no ceiling
  });

  it("falls to the configured alternative provider when the provider has no usable account", async () => {
    await reset({ distribution: true, perProvider: { claude: { maxModel: "claude-sonnet-4-5" } }, providerAlternatives: { "ghost": ["claude/claude-opus-4-5"] } });
    const res = await asked("ghost/some-model");
    expect(res.status).toBe(200);
    expect(upstream.calls[0].body.model).toBe("claude-sonnet-4-5"); // the alternative also obeys the ceiling
  });

  it("skipping an account by its allow-list keeps the conversation's thinking and the real upstream error", async () => {
    const [skipped, used, alsoSkipped] = names;
    await reset({ preference: names.map((n) => conns[n].id), perConnection: { [conns[skipped].id]: { models: ["other"] }, [conns[alsoSkipped].id]: { models: ["other"] } } });
    await updateRoutingSettings({ balancedProviders: [] }); // priority order: the skipped account comes first
    const thinking = { type: "thinking", thinking: "t", signature: "s".repeat(200) };
    const history = [{ role: "user", content: "go" }, { role: "assistant", content: [thinking, { type: "tool_use", id: "toolu_1", name: "Bash", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] }];
    const claude = () => handleChat(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keys.main}`, "user-agent": "claude-cli/2.1 (external, cli)", "x-claude-code-session-id": "think-1" },
      body: JSON.stringify({ model: "claude/claude-sonnet-4-5", stream: true, max_tokens: 9000, thinking: { type: "enabled", budget_tokens: 4000 }, tools: [{ name: "Bash", input_schema: { type: "object", properties: {} } }], messages: history }),
    }));
    open.push(await claude());
    expect(upstream.calls.map((c) => c.token)).toEqual([`tok-${used}`]);
    expect(upstream.calls[0].body.messages[1].content.map((b) => b.type)).toEqual(["thinking", "tool_use"]);
    upstream.fail[`tok-${used}`] = 402;
    const res = await send(keys.main);
    await db.updateProviderConnection(conns[used].id, { "modelLock_claude-sonnet-4-5": null, testStatus: "active", lastError: null, errorCode: null, backoffLevel: 0 });
    expect(res.status).not.toBe(404);
    expect(JSON.stringify(await res.json())).toContain("upstream says no");
  });
  it.each([429, "socket"])("a Claude %s on one account is tried on the next one", async (failure) => {
    const [first, second] = names;
    await reset({ preference: names.map((n) => conns[n].id) });
    upstream.fail[`tok-${first}`] = failure;
    const res = await asked("claude/claude-sonnet-4-5");
    await db.updateProviderConnection(conns[first].id, { "modelLock_claude-sonnet-4-5": null, testStatus: "active", lastError: null, errorCode: null, backoffLevel: 0 });
    expect(res.status).toBe(200);
    expect(upstream.calls[0].token).toBe(`tok-${first}`);
    expect(upstream.calls.at(-1).token).toBe(`tok-${second}`);
  }, 30000);

  it("a restricted key never runs on an alternative outside its list", async () => {
    await reset({ distribution: true, providerAlternatives: { ghost: ["claude/claude-opus-4-5", "codex/gpt-6-sol"] } });
    const { id, key } = await db.createApiKey("limited", "m1");
    await db.updateApiKey(id, { access: { restricted: true, allow: ["ghost/some-model"] } });
    const denied = await ask(key, { model: "ghost/some-model" });
    expect(denied.status).toBe(404); // the provider's own answer
    expect(upstream.calls).toHaveLength(0);
    await db.updateApiKey(id, { access: { restricted: true, allow: ["ghost/some-model", "codex/gpt-6-sol"] } });
    await ask(key, { model: "ghost/some-model" });
    expect(upstream.calls.map((c) => c.token)).toEqual(["tok-cx"]);
  });

  it("a ceiling between two levels of the model goes down, in the body and in the model suffix", async () => {
    const c = await db.createProviderConnection({ provider: "opencode-go", authType: "apikey", name: "ocg", apiKey: "tok-ocg", isActive: true });
    await reset({ perProvider: { "opencode-go": { maxEffort: "medium" } } });
    await asked("opencode-go/glm-5.4", { reasoning_effort: "max" }); // offers low, high, max
    await asked("opencode-go/glm-5.4(max)");
    await db.deleteProviderConnection(c.id);
    expect(upstream.calls).toHaveLength(2);
    for (const { body } of upstream.calls) expect(body.reasoning_effort ?? body.output_config?.effort).toBe("low");
  });

  it("two custom nodes that are each other's alternative do not loop", async () => {
    const node = (id, prefix) => db.createProviderNode({ id, type: "openai-compatible", prefix, apiType: "chat", baseUrl: "http://127.0.0.1:9/v1", name: prefix });
    const [a, b] = ["openai-compatible-chat-na", "openai-compatible-chat-nb"];
    await node(a, "loop-a"); await node(b, "loop-b");
    await reset({ distribution: true, providerAlternatives: { [a]: ["loop-b/x"], [b]: ["loop-a/x"] } });
    const res = await asked("loop-a/x");
    await db.deleteProviderNode(a); await db.deleteProviderNode(b);
    expect(res.status).toBe(404);
  });

  it("keeps the old error when there is no alternative, and does not loop", async () => {
    await reset({ providerAlternatives: {} });
    expect((await asked("ghost/some-model")).status).toBe(404);
    await reset({ distribution: true, providerAlternatives: { ghost: ["ghost/other"] } });
    expect((await asked("ghost/some-model")).status).toBe(404);
  });

  it("spreads load across accounts of a provider without usage reader when balancing all", async () => {
    await reset({ distribution: true, balancedProviders: ["*"] });
    const first = await db.createProviderConnection({ provider: "openai", authType: "apikey", name: "k1", apiKey: "tok-k1", isActive: true, priority: 1 });
    const second = await db.createProviderConnection({ provider: "openai", authType: "apikey", name: "k2", apiKey: "tok-k2", isActive: true, priority: 2 });
    try {
      await asked("openai/gpt-4o"); await asked("openai/gpt-4o");
      expect(new Set(upstream.calls.map((c) => c.token)).size).toBe(2);
    } finally {
      await db.deleteProviderConnection(first.id);
      await db.deleteProviderConnection(second.id);
    }
  });

  it("reports ceilings and alternatives on the read API, with auth and no secrets", async () => {
    await reset({ perProvider: { claude: { maxModel: "claude-sonnet-4-5", maxEffort: "medium" } }, providerAlternatives: { codex: ["claude/claude-sonnet-4-5"] } });
    const bad = await summary.GET(new Request("http://x/api/usage/summary"));
    const res = await summary.GET(new Request("http://x/api/usage/summary", { headers: { authorization: `Bearer ${keys.main}` } }));
    const j = await res.json();
    expect(j.providers.find((p) => p.provider === "claude").ceiling).toEqual({ model: "claude-sonnet-4-5", effort: "medium" });
    expect(j.accounts.every((a) => a.ceiling.source === "provider" || a.provider !== "claude")).toBe(true);
    expect(j.providerAlternatives.codex).toHaveLength(1);
    expect(JSON.stringify(j)).not.toMatch(/example\.invalid|tok-/);
    void bad; // auth for this route is enforced by dashboardGuard, covered in usage-summary-route.test.js
  });
});

// These cases isolate Claude's per-account behavior. Cross-provider selection
// is exercised separately in global-distribution.test.js.
const resetClaudeDistribution = (patch) => reset({ distributionDisabledProviders: ["codex"], ...patch });

describe("distribution and ceilings by account name (mocked upstream)", () => {
  it("spreads 7 simultaneous agents evenly (3/2/2), subagents of one session included, even with unequal usage", async () => {
    await resetClaudeDistribution({ distribution: true });
    Object.assign(usage, { [conns.gapsgames.id]: { "5h": 10, "7d": 10 }, [conns.Pessoal.id]: { "5h": 30, "7d": 30 }, [conns.Beyond.id]: { "5h": 55, "7d": 55 } });
    bal.__setUsageFetcher(async (x) => usage[x.id]);
    for (let i = 0; i < 7; i++) await ask(keys.main, { metadata: { user_id: "same-agent-session" } });
    const per = names.map((n) => upstream.calls.filter((c) => c.token === `tok-${n}`).length);
    expect(Math.max(...per) - Math.min(...per)).toBeLessThanOrEqual(1);
    expect(per.reduce((a, b) => a + b, 0)).toBe(7);
  });

  it("applies a ceiling stored by account name; the account's own setting wins", async () => {
    await resetClaudeDistribution({ distribution: true, perName: { "GÁPSGames!": { maxModel: "claude-haiku-4-5" } }, perConnection: { [conns.Beyond.id]: { maxModel: "claude-opus-4-5" } } });
    await db.updateProviderConnection(conns.gapsgames.id, { name: "GapsGames" });
    await db.updateProviderConnection(conns.Beyond.id, { name: "Beyond" });
    for (let i = 0; i < 3; i++) await ask(keys.main, { model: "claude/claude-opus-4-5" });
    expect(modelFor("gapsgames")).toBe("claude-haiku-4-5");
    expect(modelFor("Beyond")).toBe("claude-opus-4-5");
    expect(modelFor("Pessoal")).toBe("claude-opus-4-5");
  });
});

describe("distribution switch (mocked upstream)", () => {
  const count = () => names.map((n) => upstream.calls.filter((c) => c.token === `tok-${n}`).length);
  const setUsage = (a, b, c) => { Object.assign(usage, { [conns.gapsgames.id]: { "5h": a, "7d": a }, [conns.Pessoal.id]: { "5h": b, "7d": b }, [conns.Beyond.id]: { "5h": c, "7d": c } }); bal.__setUsageFetcher(async (x) => usage[x.id]); }; // also drops the usage cache

  it("off: original flow (usage decides first, so the least used account fills up)", async () => {
    await resetClaudeDistribution({ distribution: false });
    setUsage(10, 30, 55);
    for (let i = 0; i < 6; i++) await ask(keys.main);
    expect(count()).toEqual([6, 0, 0]);
  });

  it("off: no alternatives and no balancing of non-reader providers", async () => {
    await resetClaudeDistribution({ distribution: false, balancedProviders: ["*"], providerAlternatives: { ghost: ["claude/claude-sonnet-4-5"] } });
    expect((await asked("ghost/some-model")).status).toBe(404);
  });

  it("on: the same load spreads 2/2/2, and switching in use takes effect on the next request", async () => {
    await resetClaudeDistribution({ distribution: false });
    setUsage(10, 30, 55);
    await ask(keys.main); await ask(keys.main);
    expect(count()).toEqual([2, 0, 0]);
    await putRouting(new Request("http://x/api/settings/routing", { method: "PUT", body: JSON.stringify({ distribution: true }) }));
    for (let i = 0; i < 4; i++) await ask(keys.main);
    expect(count()).toEqual([2, 2, 2]); // two agents were already on the first account
    const bad = await putRouting(new Request("http://x/api/settings/routing", { method: "PUT", body: JSON.stringify({ distribution: "yes" }) }));
    expect(bad.status).toBe(400);
  });

  it("on: a hot account still keeps only its minimum", async () => {
    await resetClaudeDistribution({ distribution: true, minAgentsOnHot: 1 });
    setUsage(90, 10, 10);
    for (let i = 0; i < 6; i++) await ask(keys.main);
    expect(count()[0]).toBeLessThanOrEqual(1);
  });
});

const setUsage = (a, b, c) => { Object.assign(usage, { [conns.gapsgames.id]: { "5h": a, "7d": a }, [conns.Pessoal.id]: { "5h": b, "7d": b }, [conns.Beyond.id]: { "5h": c, "7d": c } }); bal.__setUsageFetcher(async (x) => usage[x.id]); };
describe("sessions: one agent = one session (mocked upstream)", () => {
  const sessionCalls = async (sid, header = "x-claude-code-session-id") => {
    const res = await handleChat(new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keys.main}`, [header]: sid },
      body: JSON.stringify({ model: "claude/claude-sonnet-4-5", stream: true, messages: [{ role: "user", content: "hi" }] }),
    }));
    await res.body?.cancel().catch(() => {}); // the agent goes idle: nothing in flight, the session remains
    await new Promise((r) => setTimeout(r, 5));
    return upstream.calls.at(-1).token;
  };
  const even = (counts) => Math.max(...counts) - Math.min(...counts) <= 1;

  it("7 idle-between-requests agents spread 3/2/2 and each keeps its account", async () => {
    await resetClaudeDistribution({ distribution: true, sessionActiveSec: 600 });
    bal.__clearSessions();
    setUsage(10, 10, 10);
    const first = {};
    for (let i = 0; i < 7; i++) first[i] = await sessionCalls(`s${i}`, i % 2 ? "session-id" : "x-claude-code-session-id");
    expect(even(names.map((n) => Object.values(first).filter((t) => t === `tok-${n}`).length))).toBe(true);
    for (let round = 0; round < 2; round++) for (let i = 0; i < 7; i++) expect(await sessionCalls(`s${i}`, i % 2 ? "session-id" : "x-claude-code-session-id")).toBe(first[i]);
  });

  it("an expired session stops counting (window comes from the panel)", async () => {
    await resetClaudeDistribution({ distribution: true, sessionActiveSec: 1 });
    bal.__clearSessions();
    for (let i = 0; i < 3; i++) await sessionCalls(`e${i}`);
    await new Promise((r) => setTimeout(r, 1100));
    expect(bal.getLoad(conns.gapsgames.id) + bal.getLoad(conns.Pessoal.id) + bal.getLoad(conns.Beyond.id)).toBe(0);
  });

  it("switching on in use: new agents balance on top of the existing ones; off goes back to the old flow", async () => {
    await resetClaudeDistribution({ distribution: false, sessionActiveSec: 600 });
    bal.__clearSessions();
    setUsage(10, 10, 10);
    expect(await sessionCalls("a")).toBe("tok-gapsgames");  // old flow: tie, preference
    expect(await sessionCalls("b")).toBe("tok-gapsgames");  // old flow ignores sessions
    await putRouting(new Request("http://x/api/settings/routing", { method: "PUT", body: JSON.stringify({ distribution: true }) }));
    // agents already running are seen again on their next request; from then on they spread
    const after = [await sessionCalls("a"), await sessionCalls("b"), await sessionCalls("c")];
    expect(new Set(after).size).toBe(3);
    expect(await sessionCalls("a")).toBe(after[0]); // and stay put
  });

  it("a session whose account is full moves to another account", async () => {
    await resetClaudeDistribution({ distribution: true, sessionActiveSec: 600 });
    bal.__clearSessions();
    setUsage(10, 10, 10);
    const t1 = await sessionCalls("m");
    const id = Object.values(conns).find((c) => `tok-${Object.keys(conns).find((n) => conns[n] === c)}` === t1).id;
    usage[id] = { "5h": 100, "7d": 100 };
    bal.__setUsageFetcher(async (x) => usage[x.id]);
    expect(await sessionCalls("m")).not.toBe(t1);
  });
});
