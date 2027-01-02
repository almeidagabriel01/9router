import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getSettings: vi.fn(), updateSettings: vi.fn() }));
vi.mock("@/lib/localDb", () => ({ getSettings: mocks.getSettings, updateSettings: mocks.updateSettings }));

const { validateRoutingPatch, normalizeRouting, effectiveFor, policyFor, ROUTING_DEFAULTS, NUMBER_PARAMS } = await import("@/lib/routingSchema.js");
const rs = await import("@/lib/routingSettings.js");
const bal = await import("@/sse/services/accountBalancer.js");
const { buildSummary } = await import("@/lib/usageSummary.js");

const R = (o = {}) => normalizeRouting(o);
const c = (id, priority = 1, provider = "claude") => ({ id, priority, provider, authType: "oauth", accessToken: `t${id}`, isActive: true });
const w = (a, b) => ({ "5h": a, "7d": b });
const noLoad = () => 0;

beforeEach(() => { vi.clearAllMocks(); mocks.getSettings.mockResolvedValue({}); rs.resetRoutingCache(); });

describe("schema", () => {
  it("every number has default within limits and pt-BR text", () => {
    for (const [k, p] of Object.entries(NUMBER_PARAMS)) {
      expect(ROUTING_DEFAULTS[k]).toBe(p.def);
      expect(p.def).toBeGreaterThanOrEqual(p.min);
      expect(p.def).toBeLessThanOrEqual(p.max);
      expect(p.label && p.help).toBeTruthy();
    }
  });
  it("rejects out-of-range numbers with pt-BR messages, keeps valid ones", () => {
    const { patch, errors } = validateRoutingPatch({ maxUtilization: 150, tieBand: "x", minAgentsOnHot: 0, windows: [] });
    expect(patch).toEqual({ minAgentsOnHot: 0 });
    expect(errors.join(" ")).toMatch(/Teto de uso: use um valor entre 1 e 100/);
    expect(errors.join(" ")).toMatch(/Faixa de empate: informe um número/);
    expect(errors.join(" ")).toMatch(/Janelas: marque pelo menos uma/);
  });
  it("keeps the model refusal time between 0 and 1440 minutes", () => {
    for (const modelRefusalMin of [0, 1440]) expect(validateRoutingPatch({ modelRefusalMin })).toEqual({ patch: { modelRefusalMin }, errors: [] });
    for (const modelRefusalMin of [-1, 1441, "x", ""]) expect(validateRoutingPatch({ modelRefusalMin }).errors.join(" ")).toMatch(/Recusa de modelo/);
  });
  it("rejects a ceiling above the limit and bad criteria", () => {
    expect(validateRoutingPatch({ maxUtilization: 90, limitUtilization: 80 }).errors.join(" ")).toMatch(/não pode passar/);
    expect(validateRoutingPatch({ criteria: ["usage", "usage", "load"] }).errors.join(" ")).toMatch(/critérios/);
    expect(validateRoutingPatch({ criteria: ["load", "preference", "usage"] }).patch.criteria).toEqual(["load", "preference", "usage"]);
  });
  it("per-account overrides: null falls back to global", () => {
    const r = R({ maxUtilization: 80, minAgentsOnHot: 2, perConnection: { a: { maxUtilization: 50, windows: ["7d"] }, b: {} } });
    expect(effectiveFor(r, "a")).toMatchObject({ maxUtilization: 50, minAgentsOnHot: 2, windows: ["7d"] });
    expect(effectiveFor(r, "b")).toMatchObject({ maxUtilization: 80, windows: ["5h", "7d"] });
    expect(effectiveFor(r, "zzz").maxUtilization).toBe(80);
  });
  it("per-provider model/effort is the fallback of the account's own", () => {
    const r = R({ perProvider: { claude: { models: ["haiku"], effort: "low" } }, perConnection: { a: { effort: "high" } } });
    expect(policyFor(r, "a", "claude")).toMatchObject({ models: ["haiku"], effort: "high" });
    expect(policyFor(r, "b", "claude")).toMatchObject({ models: ["haiku"], effort: "low" });
    expect(policyFor(r, "b", "codex")).toMatchObject({ models: [], effort: null });
  });
});

describe("saved values take effect on the next read (no restart)", () => {
  it("update → next getRoutingSettings sees it; reset restores defaults", async () => {
    let stored = {};
    mocks.getSettings.mockImplementation(async () => ({ routing: stored }));
    mocks.updateSettings.mockImplementation(async (p) => { stored = p.routing; });
    expect((await rs.getRoutingSettings()).maxUtilization).toBe(75);
    await rs.updateRoutingSettings({ maxUtilization: 50, minAgentsOnHot: 0 });
    const r = await rs.getRoutingSettings();
    expect(r).toMatchObject({ maxUtilization: 50, minAgentsOnHot: 0 });
    await rs.resetRoutingSettings();
    expect((await rs.getRoutingSettings()).maxUtilization).toBe(75);
  });
});

describe("pickByUsage with the new parameters", () => {
  const A = c("a", 1), B = c("b", 2);
  it("ceiling 75 -> 50 changes the choice", () => {
    const windows = { a: w(60, 10), b: w(70, 10) };
    // both under 75: usage decides (a is lower, same band? 60/5=12, 70/5=14) -> a
    expect(bal.pickByUsage([A, B], { windows, load: noLoad, routing: R({ maxUtilization: 75 }) }).id).toBe("a");
    // ceiling 50: both hot, no agents -> keep-alive (min 1) → least loaded then usage order -> a still; load makes b win
    const load = (id) => ({ a: 3, b: 0 })[id];
    expect(bal.pickByUsage([A, B], { windows, load, routing: R({ maxUtilization: 50 }) }).id).toBe("b");
    expect(bal.pickByUsage([A, B], { windows, load, routing: R({ maxUtilization: 75 }) }).id).toBe("a");
  });
  it("minAgentsOnHot 1 -> 0 stops feeding the hot account", () => {
    const windows = { a: w(80, 10), b: w(20, 20) };
    expect(bal.pickByUsage([A, B], { windows, load: noLoad, routing: R({ minAgentsOnHot: 1 }) }).id).toBe("a");
    expect(bal.pickByUsage([A, B], { windows, load: noLoad, routing: R({ minAgentsOnHot: 0 }) }).id).toBe("b");
  });
  it("per-account ceiling beats the global one", () => {
    const windows = { a: w(60, 10), b: w(70, 10) };
    const r = R({ maxUtilization: 75, minAgentsOnHot: 0, perConnection: { a: { maxUtilization: 40 } } });
    expect(bal.pickByUsage([A, B], { windows, load: noLoad, routing: r }).id).toBe("b");
  });
  it("limit makes an account get nothing, not even the minimum", () => {
    const windows = { a: w(90, 10), b: w(95, 10) };
    const r = R({ limitUtilization: 92 });
    expect(bal.pickByUsage([A, B], { windows, load: noLoad, routing: r }).id).toBe("a");
  });
  it("criteria order and tie band", () => {
    const windows = { a: w(10, 10), b: w(30, 10) };
    const load = (id) => ({ a: 5, b: 0 })[id];
    expect(bal.pickByUsage([A, B], { windows, load, routing: R() }).id).toBe("a");
    expect(bal.pickByUsage([A, B], { windows, load, routing: R({ criteria: ["load", "usage", "preference"] }) }).id).toBe("b");
    expect(bal.pickByUsage([A, B], { windows: { a: w(11, 0), b: w(14, 0) }, load, routing: R({ tieBand: 5 }) }).id).toBe("b");
    expect(bal.pickByUsage([A, B], { windows: { a: w(11, 0), b: w(14, 0) }, load, routing: R({ tieBand: 0 }) }).id).toBe("a");
  });
  it("account with no window data uses unknownUsage", () => {
    const windows = { a: null, b: w(40, 10) };
    expect(bal.pickByUsage([A, B], { windows, load: noLoad, routing: R() }).id).toBe("a");
    expect(bal.pickByUsage([A, B], { windows, load: noLoad, routing: R({ unknownUsage: 90, minAgentsOnHot: 0 }) }).id).toBe("b");
  });
});

describe("selectConnection reads the rule each call", () => {
  it("pinned, balanced providers and a changed ceiling", async () => {
    const A = c("a", 1), B = c("b", 2);
    bal.__setUsageFetcher(async (cn) => ({ a: w(60, 0), b: w(20, 0) })[cn.id]);
    let stored = { maxUtilization: 75 };
    mocks.getSettings.mockImplementation(async () => ({ routing: stored }));
    expect((await bal.selectConnection("claude", [A, B])).connection.id).toBe("b");
    stored = { balancedProviders: [] };
    rs.resetRoutingCache();
    expect((await bal.selectConnection("claude", [A, B])).connection).toBeNull();
    stored = { pinned: { k1: "a" } };
    rs.resetRoutingCache();
    expect((await bal.selectConnection("claude", [A, B], { apiKeyId: "k1" })).connection.id).toBe("a");
  });
  it("agentActiveSec keeps a finished agent counted", async () => {
    mocks.getSettings.mockResolvedValue({ routing: { agentActiveSec: 60 } });
    rs.resetRoutingCache();
    bal.__setUsageFetcher(async () => w(1, 1));
    await bal.selectConnection("claude", [c("x9")]);
    const rel = bal.acquireLoad("peak1");
    rel();
    expect(bal.getLoad("peak1")).toBe(1);
    mocks.getSettings.mockResolvedValue({ routing: { agentActiveSec: 0 } });
    rs.resetRoutingCache();
    await bal.selectConnection("claude", [c("x9")]);
    expect(bal.getLoad("peak1")).toBe(0);
  });
});

describe("summary exposes effective parameters", () => {
  it("per-account ceiling drives status and is reported", () => {
    const q = (u) => ({ quotas: { "session (5h)": { used: u, resetAt: null }, "weekly (7d)": { used: 5, resetAt: null } } });
    const out = buildSummary({
      connections: [{ id: "a", provider: "claude", name: "A" }, { id: "b", provider: "claude", name: "B" }],
      usageById: { a: q(60), b: q(60) },
      settings: { maxUtilization: 75, perConnection: { a: { maxUtilization: 50 } } },
    });
    const by = Object.fromEntries(out.accounts.map((x) => [x.id, x]));
    expect(by.a.status).toBe("evitado");
    expect(by.b.status).toBe("ok");
    expect(by.a.effective).toMatchObject({ maxUtilization: 50, minAgentsOnHot: 1 });
    expect(out.parameters).toMatchObject({ maxUtilization: 75, limitUtilization: 100, tieBand: 5 });
    expect(by.a.window5h).toEqual({ usedPercent: 60, resetAt: null });
  });
});
