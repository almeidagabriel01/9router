// Automatic model mode and the Orca API: real SQLite (temp DATA_DIR), real handleChat -> auth ->
// chatCore -> executor and route handlers. Only the upstream network is mocked.
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "9r-auto-"));
process.env.DATA_DIR = tmp;

// classifier: a word to answer with, or "throw" / "hang" / "500"
const upstream = vi.hoisted(() => ({ calls: [], classifier: "hard" }));
vi.mock("open-sse/utils/proxyFetch.js", async (orig) => ({
  ...(await orig()),
  proxyAwareFetch: async (url, opts) => {
    const body = JSON.parse(opts.body);
    const isClassifier = JSON.stringify(body).includes("cheapest model able");
    upstream.calls.push({ body, isClassifier, token: String(opts.headers?.Authorization || opts.headers?.authorization || "").replace(/^Bearer /, "") });
    if (isClassifier) {
      if (upstream.classifier === "throw") throw new Error("boom");
      if (upstream.classifier === "hang") return new Promise(() => {});
      if (upstream.classifier === "500") return new Response("{}", { status: 500 });
      return new Response(JSON.stringify({ type: "message", content: [{ type: "text", text: upstream.classifier }] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const sse = [
      { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: body.model, content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: "message_stop" },
    ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  },
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: async (_p, c) => c, updateProviderCredentials: vi.fn() }));

const db = await import("@/lib/db/index.js");
const bal = await import("@/sse/services/accountBalancer.js");
const { updateRoutingSettings, resetRoutingSettings, getRoutingSettings } = await import("@/lib/routingSettings.js");
const { clearDecisions, __forgetMemory } = await import("@/lib/autoModelStore.js");
const { classifyByRules, taskText, isInternalRequest, withEffort } = await import("../../src/sse/services/autoModel.js");
const { handleChat } = await import("../../src/sse/handlers/chat.js");
const status = await import("../../src/app/api/orca/status/route.js");
const settingsApi = await import("../../src/app/api/orca/settings/route.js");
const accountApi = await import("../../src/app/api/orca/accounts/[id]/route.js");

const conns = {};
const usage = {};
const RESET_AT = new Date(Date.now() + 3600000).toISOString();
let key;
const TOOLS = [{ name: "Bash", description: "run", input_schema: { type: "object", properties: {} } }];

const chat = async ({ session = "s1", headers = {}, model = "claude/claude-sonnet-4-5", text = "Add a button", ...body } = {}) => {
  const res = await handleChat(new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}`, "user-agent": "claude-cli/2.1 (external, cli)", "x-claude-code-session-id": session, ...headers },
    body: JSON.stringify({ model, stream: true, max_tokens: 32000, tools: TOOLS, messages: [{ role: "user", content: text }], ...body }),
  }));
  await res.text();
  return res;
};
const sent = () => upstream.calls.filter((c) => !c.isClassifier).at(-1).body;
const asked = () => upstream.calls.filter((c) => c.isClassifier).length;

const api = (route, method, body, auth = key, params) => route[method](new Request("http://localhost/api/orca/x", {
  method, headers: auth ? { authorization: `Bearer ${auth}` } : {}, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
}), { params: Promise.resolve(params || {}) });

beforeAll(async () => {
  await db.updateSettings({ requireApiKey: false });
  conns.a = await db.createProviderConnection({ provider: "claude", authType: "oauth", name: "me@example.invalid", email: "me@example.invalid", accessToken: "tok-a", refreshToken: "r-a", isActive: true, priority: 1 });
  conns.b = await db.createProviderConnection({ provider: "claude", authType: "oauth", name: "Second", email: "two@example.invalid", accessToken: "tok-b", refreshToken: "r-b", isActive: true, priority: 2 });
  conns.other = await db.createProviderConnection({ provider: "openai", authType: "apikey", name: "k", apiKey: "tok-k", isActive: true, priority: 1 });
  usage[conns.a.id] = { "5h": 10, "7d": 20, resets: { "5h": RESET_AT, "7d": "2020-01-01T00:00:00.000Z" } }; // 7d: a stale reading
  usage[conns.b.id] = { "5h": 30, "7d": 40 };
  bal.__setUsageFetcher(async (c) => usage[c.id]);
  key = (await db.createApiKey("main", "m1")).key;
});
beforeEach(async () => {
  await resetRoutingSettings();
  await clearDecisions();
  bal.__clearSessions();
  upstream.calls.length = 0;
  upstream.classifier = "hard";
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("automatic model mode", () => {
  const on = (patch = {}) => updateRoutingSettings({ autoModel: true, ...patch });

  it("off: the client's model and thinking go through and nothing is classified", async () => {
    await chat({ thinking: { type: "enabled", budget_tokens: 2000 } });
    expect(sent().model).toBe("claude-sonnet-4-5");
    expect(sent().thinking).toEqual({ type: "enabled", budget_tokens: 2000 });
    expect(asked()).toBe(0);
  });

  it("on: picks model and effort from the task and ignores what the client asked", async () => {
    await on();
    await chat({ thinking: { type: "enabled", budget_tokens: 30000 } });
    expect(sent().model).toBe("claude-opus-5-6");
    expect(sent().output_config).toEqual({ effort: "medium" });
    expect(sent().thinking).toBeUndefined(); // Opus 5.6 is always adaptive: effort alone, no thinking switch
    expect(asked()).toBe(1);
  });

  it("keeps the choice for the whole session, even after a restart or a different request", async () => {
    await on();
    await chat();
    upstream.classifier = "simple";
    await chat({ model: "claude/claude-haiku-5-5", messages: [{ role: "user", content: "x" }, { role: "assistant", content: "y" }, { role: "user", content: "rename a" }] });
    expect(sent().model).toBe("claude-opus-5-6");
    __forgetMemory();
    await chat();
    expect(sent().model).toBe("claude-opus-5-6");
    expect(asked()).toBe(1);
  });

  it("parallel first requests share one classification", async () => {
    await on();
    await Promise.all([chat(), chat(), chat()]);
    expect(asked()).toBe(1);
  });

  it("each subagent gets its own choice; a fork takes its parent's", async () => {
    await on();
    await chat();
    upstream.classifier = "simple";
    await chat({ headers: { "x-claude-code-agent-id": "sub1" } });
    expect(sent().model).toBe("claude-haiku-5-5");
    await chat({ headers: { "x-claude-code-agent-id": "fork1", "x-claude-code-agent-type": "fork" }, messages: [{ role: "user", content: "x" }, { role: "assistant", content: "y" }, { role: "user", content: "z" }] });
    expect(sent().model).toBe("claude-opus-5-6");
  });

  it("internal requests neither set nor change the choice", async () => {
    await on();
    const title = { model: "claude/claude-haiku-4-5-20251001", tools: undefined, text: "Write a title" };
    await chat(title);
    expect(sent().model).toBe("claude-haiku-4-5-20251001");
    expect(asked()).toBe(0);
    await chat({ headers: { "x-claude-code-request-class": "auxiliary" } });
    expect(asked()).toBe(0);
    await chat();
    await chat(title);
    expect(sent().model).toBe("claude-haiku-4-5-20251001");
    await chat();
    expect(sent().model).toBe("claude-opus-5-6");
    expect(asked()).toBe(1);
  });

  it("a compaction model set by the client wins, and the session keeps its choice", async () => {
    await on();
    await chat();
    const headers = { "x-9router-compact-model": "claude/claude-haiku-5-5", "x-claude-code-compaction": "auto", "x-claude-code-request-class": "compaction" };
    await chat({ headers });
    expect(sent().model).toBe("claude-haiku-5-5");
    await chat();
    expect(sent().model).toBe("claude-opus-5-6");
    expect(asked()).toBe(1);
  });

  it("switched on mid-conversation: the session keeps the client's model", async () => {
    await on();
    await chat({ messages: [{ role: "user", content: "x" }, { role: "assistant", content: "y" }, { role: "user", content: "z" }] });
    await chat();
    expect(sent().model).toBe("claude-sonnet-4-5");
    expect(asked()).toBe(0);
  });

  it("turning it off and on again drops old choices", async () => {
    await on();
    await chat();
    await updateRoutingSettings({ autoModel: false });
    await on();
    upstream.classifier = "simple";
    await chat();
    expect(sent().model).toBe("claude-haiku-5-5");
  });

  it.each(["throw", "500", "hang", "no idea"])("classifier %s: the request still runs, on the text rules", async (mode) => {
    await on({ autoModelConfig: { classifierTimeoutMs: 200 } });
    upstream.classifier = mode;
    const t = Date.now();
    const res = await chat({ text: "Refactor the auth module across services" });
    expect(res.status).toBe(200);
    expect(sent().model).toBe("claude-opus-5-6");
    expect(Date.now() - t).toBeLessThan(3000);
  });

  it("the account ceiling still caps the chosen model and effort", async () => {
    await on({ perProvider: { claude: { maxModel: "claude-sonnet-5-6", maxEffort: "low" } } });
    await chat();
    expect(sent().model).toBe("claude-sonnet-5-6");
    expect(sent().output_config).toEqual({ effort: "low" });
  });

  it("model, effort and classifier come from the panel settings", async () => {
    await on({ autoModelConfig: { classifierModel: "", classes: { simple: { model: "claude-sonnet-4-5", effort: "high" } } } });
    await chat({ text: "list the files" });
    expect(asked()).toBe(0);
    expect(sent().model).toBe("claude-sonnet-4-5");
    expect(sent().thinking.budget_tokens).toBeGreaterThan(10000); // 4.5 takes the effort as a budget
  });

  it("does not move a non-Claude request to Claude, nor send its text to the classifier", async () => {
    await on();
    await chat({ model: "openai/gpt-4o" });
    expect(sent().model).toBe("gpt-4o");
    expect(asked()).toBe(0);
  });

  it("an account allow-list without the chosen model keeps the client's model", async () => {
    await on({ perProvider: { claude: { models: ["claude-sonnet-4-5", "claude-haiku-5-5"] } } });
    const res = await chat();
    expect(res.status).toBe(200);
    expect(sent().model).toBe("claude-sonnet-4-5");
  });

  it("drops forced tool use and keeps the budget under max_tokens on the chosen model", async () => {
    await on();
    await chat({ tool_choice: { type: "any" } });
    expect(sent().tool_choice.type).toBe("auto");
    const body = withEffort({ max_tokens: 32000 }, "xhigh", "claude", "claude-sonnet-4-5");
    expect(body.thinking.budget_tokens).toBeLessThan(32000);
  });

  it("a restricted key never sends its task to a classifier it may not call", async () => {
    await on();
    const limited = await db.createApiKey("auto-limited", "m1");
    await db.updateApiKey(limited.id, { access: { restricted: true, allow: ["claude/claude-sonnet-4-5"] } });
    const main = key;
    key = limited.key;
    const res = await chat();
    key = main;
    expect(res.status).toBe(200);
    expect(asked()).toBe(0);
    expect(sent().model).toBe("claude-sonnet-4-5");
  });

  it("the classifier follows the key's pinned account and disables thinking only on Haiku", async () => {
    const { pinned } = { pinned: { [(await db.getApiKeyByKey(key)).id]: conns.b.id } };
    await on({ pinned });
    await chat();
    const call = upstream.calls.find((c) => c.isClassifier);
    expect(call.token).toBe("tok-b");
    expect(call.body.thinking).toEqual({ type: "disabled" });
    await on({ autoModelConfig: { classifierModel: "claude-sonnet-5-6" } });
    await chat({ session: "s2" });
    const other = upstream.calls.filter((c) => c.isClassifier).at(-1).body;
    expect(other.thinking).toBeUndefined();
    expect(other.output_config).toEqual({ effort: "low" });
  });

  it("never logs the task text", async () => {
    const lines = [];
    const spies = ["log", "warn", "error", "info", "debug"].map((m) => vi.spyOn(console, m).mockImplementation((...a) => lines.push(a.join(" "))));
    await on();
    await chat({ text: "SECRET-TASK-TEXT refactor" });
    spies.forEach((s) => s.mockRestore());
    expect(lines.join("\n")).toContain("new agent");
    expect(lines.join("\n")).not.toContain("SECRET-TASK-TEXT");
  });

  it("helpers: task text skips injected blocks; rules; internal detection; effort by format", () => {
    expect(taskText({ messages: [{ role: "user", content: [{ type: "text", text: "<system-reminder>refactor all</system-reminder>" }, { type: "text", text: "fix typo" }] }] })).toBe("fix typo");
    expect(taskText({ input: [{ role: "user", content: [{ type: "input_text", text: "<environment_context>x</environment_context>" }, { type: "input_text", text: "do it" }] }] })).toBe("do it");
    expect([classifyByRules("fix typo"), classifyByRules("add a login form"), classifyByRules("migrate the database")]).toEqual(["simple", "normal", "hard"]);
    expect(classifyByRules("Find why login fails and fix it")).toBe("normal");
    expect(isInternalRequest({}, { tools: null, input: [{ type: "additional_tools", tools: [{ type: "function", name: "shell" }] }] })).toBe(false);
    expect(isInternalRequest({}, { tools: [{ type: "web_search_20250305", name: "web_search" }] })).toBe(true);
    expect(isInternalRequest({}, { tools: [{ type: "function", function: { name: "x" } }] })).toBe(false);
    expect(isInternalRequest({ "x-claude-code-request-class": "compaction" }, {})).toBe(false);
    expect(withEffort({ reasoning: { effort: "xhigh", summary: "auto" } }, "low", "openai-responses", "gpt-5").reasoning).toEqual({ effort: "low", summary: "auto" });
    expect(withEffort({ reasoning_effort: "high" }, "medium", "openai", "gpt-5").reasoning_effort).toBe("medium");
  });
});

describe("strategy", () => {
  const tokens = async (n) => {
    for (let i = 0; i < n; i++) await chat({ session: `d${i}` });
    return (await (await api(status, "GET")).json()).accounts;
  };

  it("drain uses the preferred account until its limit, then the next", async () => {
    await api(settingsApi, "PATCH", { strategy: "drain" });
    let accounts = await tokens(3);
    expect(accounts.find((a) => a.id === conns.a.id).agents).toHaveLength(3);
    const before = usage[conns.a.id];
    usage[conns.a.id] = { "5h": 100, "7d": 20 };
    bal.__setUsageFetcher(async (c) => usage[c.id]);
    bal.__clearSessions();
    accounts = await tokens(2);
    expect(accounts.find((a) => a.id === conns.b.id).agents).toHaveLength(2);
    usage[conns.a.id] = before;
    bal.__setUsageFetcher(async (c) => usage[c.id]);
  });

  it("spread is the distribution switch", async () => {
    await updateRoutingSettings({ distributionDisabledProviders: ["openai"] });
    await api(settingsApi, "PATCH", { strategy: "spread" });
    expect((await getRoutingSettings()).distribution).toBe(true);
    const accounts = await tokens(4);
    expect(accounts.filter((a) => a.provider === "claude").map((a) => a.agents.length)).toEqual([2, 2]);
  });
});

describe("Orca API", () => {
  it("status has the contract shape, with no token or email", async () => {
    await updateRoutingSettings({ autoModel: true });
    await chat({ session: "orca-1" });
    const res = await api(status, "GET");
    const j = await res.json();
    expect(res.status).toBe(200);
    expect(j).toMatchObject({ version: 1, autoModel: true, strategy: "spread" });
    const a = j.accounts.find((x) => x.id === conns.a.id);
    expect(Object.keys(a).sort()).toEqual(["active", "agents", "id", "name", "provider", "resets5h", "resets7d", "usage5h", "usage7d"]);
    expect(a).toMatchObject({ provider: "claude", active: true, usage5h: 10, usage7d: null, resets5h: RESET_AT, resets7d: null }); // 7d reset passed: unknown
    expect(a.agents).toEqual([{ sessionId: "orca-1", model: "claude-opus-5-6", effort: "medium", since: expect.any(String) }]);
    expect(new Date(a.agents[0].since).toISOString()).toBe(a.agents[0].since);
    expect(j.accounts.map((x) => x.provider)).not.toContain("openai");
    expect(JSON.stringify(j)).not.toMatch(/example\.invalid|tok-|r-a/);
  });

  it("needs a Bearer key on every route, also from localhost", async () => {
    for (const auth of [null, "nope"]) {
      expect((await api(status, "GET", undefined, auth)).status).toBe(401);
      expect((await api(settingsApi, "PATCH", { autoModel: true }, auth)).status).toBe(401);
      expect((await api(accountApi, "PATCH", { active: false }, auth, { id: conns.a.id })).status).toBe(401);
    }
    expect((await getRoutingSettings()).autoModel).toBe(false);
  });

  it("says drain only when drain was chosen", async () => {
    const strategy = async () => (await (await api(status, "GET")).json()).strategy;
    expect(await strategy()).toBe("spread");
    await api(settingsApi, "PATCH", { strategy: "drain" });
    expect(await strategy()).toBe("drain");
    await api(settingsApi, "PATCH", { strategy: "spread" });
    expect(await strategy()).toBe("spread");
    await updateRoutingSettings({ distribution: false }); // switched off on the panel
    expect(await strategy()).toBe("spread");
  });

  it("refuses to switch off a provider's last active account, also with parallel requests", async () => {
    const set = (c, active) => api(accountApi, "PATCH", { active }, key, { id: c.id });
    const both = await Promise.all([set(conns.a, false), set(conns.b, false)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const refused = both.find((r) => r.status === 409);
    expect(await refused.json()).toEqual({ error: "last_active_account" });
    const accounts = (await (await api(status, "GET")).json()).accounts.filter((a) => a.provider === "claude");
    expect(accounts.filter((a) => a.active)).toHaveLength(1);
    const off = accounts.find((a) => !a.active);
    expect(off).toMatchObject({ resets5h: null, resets7d: null });
    expect((await set(off, false)).status).toBe(200); // already off: nothing to refuse
    for (const c of [conns.a, conns.b]) expect((await set(c, true)).status).toBe(200);
  });

  it("a key restricted to some models cannot manage the router", async () => {
    const limited = await db.createApiKey("limited", "m1");
    await db.updateApiKey(limited.id, { access: { restricted: true, allow: ["claude/claude-haiku-5-5"] } });
    expect((await api(settingsApi, "PATCH", { autoModel: true }, limited.key)).status).toBe(403);
  });

  it("PATCH changes settings and accounts and rejects anything else", async () => {
    let j = await (await api(settingsApi, "PATCH", { autoModel: true, strategy: "spread" })).json();
    expect(j).toMatchObject({ autoModel: true, strategy: "spread" });
    for (const bad of [{}, { autoModel: "yes" }, { strategy: "x" }, { other: 1 }, "nope", "[]"]) {
      expect((await api(settingsApi, "PATCH", bad)).status).toBe(400);
    }
    j = await (await api(accountApi, "PATCH", { active: false }, key, { id: conns.b.id })).json();
    expect(j.accounts.find((a) => a.id === conns.b.id)).toMatchObject({ active: false, usage5h: null });
    await api(accountApi, "PATCH", { active: true }, key, { id: conns.b.id });
    expect((await api(accountApi, "PATCH", { active: "no" }, key, { id: conns.b.id })).status).toBe(400);
    expect((await api(accountApi, "PATCH", { active: false }, key, { id: "missing" })).status).toBe(404);
    expect((await api(accountApi, "PATCH", { active: false }, key, { id: conns.other.id })).status).toBe(404);
  });
});

describe("middleware", () => {
  it("lets /api/orca through to the route's own key check, and nothing that only shares the prefix", async () => {
    const { proxy } = await import("../../src/dashboardGuard.js");
    const call = (pathname) => proxy({ nextUrl: { pathname, searchParams: new URLSearchParams() }, headers: new Headers({ host: "router.example.invalid" }), cookies: { get: () => undefined }, url: `http://router.example.invalid${pathname}` });
    await db.updateSettings({ requireLogin: true });
    expect((await call("/api/orca/status")).status).toBe(200);
    expect((await call("/api/orcaX")).status).toBe(401);
  });
});
