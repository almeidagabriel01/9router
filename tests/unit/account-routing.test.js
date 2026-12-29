import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getSettings: vi.fn(),
  getApiKeyByKey: vi.fn(),
  updateSettings: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getSettings: mocks.getSettings,
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
  updateProviderConnection: vi.fn(),
  getApiKeyByKey: mocks.getApiKeyByKey,
  updateSettings: mocks.updateSettings,
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn().mockResolvedValue({}),
  pickProxyPoolId: vi.fn(),
}));
vi.mock("@/shared/constants/providers.js", () => ({ FREE_PROVIDERS: {}, resolveProviderId: (p) => p }));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

const bal = await import("@/sse/services/accountBalancer.js");
const { normalizeRouting, resetRoutingCache } = await import("@/lib/routingSettings.js");
const { getProviderCredentials } = await import("@/sse/services/auth.js");

const routing = (o = {}) => normalizeRouting(o);
const conn = (id, priority) => ({ id, priority, provider: "claude", authType: "oauth", accessToken: `t-${id}`, isActive: true });
const A = conn("a", 1), B = conn("b", 2), C = conn("c", 3);
const w = (five, seven) => ({ "5h": five, "7d": seven });
const noLoad = () => 0;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSettings.mockResolvedValue({});
  bal.__setUsageFetcher(null);
  resetRoutingCache();
});

describe("pickByUsage", () => {
  it("orders by the busiest of the 5h and weekly windows", () => {
    const windows = { a: w(10, 60), b: w(30, 30), c: w(20, 20) };
    // a max=60, b max=30, c max=20 -> c
    expect(bal.pickByUsage([A, B, C], { windows, load: noLoad, routing: routing() }).id).toBe("c");
  });

  it("uses preference (then priority) when usage ties", () => {
    const windows = { a: w(10, 10), b: w(10, 10), c: w(10, 10) };
    expect(bal.pickByUsage([A, B, C], { windows, load: noLoad, routing: routing() }).id).toBe("a");
    expect(bal.pickByUsage([A, B, C], { windows, load: noLoad, routing: routing({ preference: ["c", "b"] }) }).id).toBe("c");
  });

  it("skips accounts above maxUtilization but keeps minAgentsOnHot agents on them", () => {
    const windows = { a: w(80, 10), b: w(20, 20) };
    const r = routing({ maxUtilization: 75, minAgentsOnHot: 2 });
    const load = { a: 0, b: 5 };
    // hot a has < 2 agents -> keeps getting them even though b is cooler
    expect(bal.pickByUsage([A, B], { windows, load: (id) => load[id], routing: r }).id).toBe("a");
    load.a = 2;
    expect(bal.pickByUsage([A, B], { windows, load: (id) => load[id], routing: r }).id).toBe("b");
  });

  it("falls back to the least used account when all are hot and full", () => {
    const windows = { a: w(90, 90), b: w(80, 80) };
    const r = routing({ minAgentsOnHot: 0 });
    expect(bal.pickByUsage([A, B], { windows, load: noLoad, routing: r }).id).toBe("b");
  });

  it("spreads agents over 3 equal accounts by load", () => {
    const windows = { a: w(10, 10), b: w(10, 10), c: w(10, 10) };
    const load = { a: 0, b: 0, c: 0 };
    const picks = [];
    for (let i = 0; i < 6; i++) {
      const p = bal.pickByUsage([A, B, C], { windows, load: (id) => load[id], routing: routing() });
      load[p.id]++;
      picks.push(p.id);
    }
    expect(picks).toEqual(["a", "b", "c", "a", "b", "c"]);
  });

  it("ignores a window that is not in routing.windows", () => {
    const windows = { a: w(5, 90), b: w(50, 5) };
    expect(bal.pickByUsage([A, B], { windows, load: noLoad, routing: routing({ windows: ["5h"] }) }).id).toBe("a");
  });
});

describe("load tracking", () => {
  it("counts acquires and releases once", () => {
    const r1 = bal.acquireLoad("x1");
    const r2 = bal.acquireLoad("x1");
    expect(bal.getLoad("x1")).toBe(2);
    r1(); r1();
    expect(bal.getLoad("x1")).toBe(1);
    r2();
    expect(bal.getLoad("x1")).toBe(0);
  });

  it("releases when a streamed body ends", async () => {
    const release = bal.acquireLoad("x2");
    const res = bal.releaseWhenDone(new Response("hello"), release);
    expect(bal.getLoad("x2")).toBe(1);
    expect(await res.text()).toBe("hello");
    expect(bal.getLoad("x2")).toBe(0);
  });
});

describe("getProviderCredentials", () => {
  const usage = { a: w(80, 10), b: w(20, 20), c: w(40, 40) };
  beforeEach(() => {
    mocks.getProviderConnections.mockResolvedValue([A, B, C]);
    bal.__setUsageFetcher(async (c) => usage[c.id]);
  });

  it("balances claude accounts by usage and reserves load", async () => {
    mocks.getSettings.mockResolvedValue({ routing: { minAgentsOnHot: 0 } });
    const cred = await getProviderCredentials("claude", null, "m", { trackLoad: true });
    expect(cred.connectionId).toBe("b");
    expect(bal.getLoad("b")).toBe(1);
    cred.releaseLoad();
    expect(bal.getLoad("b")).toBe(0);
  });

  it("pins an API key to its connection, ignoring usage", async () => {
    mocks.getSettings.mockResolvedValue({ routing: { pinned: { "key-1": "a" } } });
    mocks.getApiKeyByKey.mockResolvedValue({ id: "key-1" });
    const cred = await getProviderCredentials("claude", null, "m", { apiKey: "sk-x" });
    expect(cred.connectionId).toBe("a");
  });

  it("drops the pin when the pinned account is excluded (fallback)", async () => {
    mocks.getSettings.mockResolvedValue({ routing: { pinned: { "key-1": "a" }, minAgentsOnHot: 0 } });
    mocks.getApiKeyByKey.mockResolvedValue({ id: "key-1" });
    const cred = await getProviderCredentials("claude", new Set(["a"]), "m", { apiKey: "sk-x" });
    expect(cred.connectionId).toBe("b");
  });
});

describe("windowsFromQuotas", () => {
  it("reads claude and codex quota names", () => {
    expect(bal.windowsFromQuotas("claude", { "session (5h)": { used: 12 }, "weekly (7d)": { used: 40 } })).toEqual(w(12, 40));
    expect(bal.windowsFromQuotas("codex", { session: { used: 3 }, weekly: { used: 70 } })).toEqual(w(3, 70));
    expect(bal.windowsFromQuotas("claude", {})).toBeNull();
    const at = "2026-01-01T05:00:00.000Z";
    expect(bal.windowsFromQuotas("claude", { "session (5h)": { used: 1, resetAt: at }, "weekly (7d)": { used: 2 } }).resets).toEqual({ "5h": at, "7d": null });
    expect(bal.windowsFromQuotas("codex", { session: { used: 1 }, weekly: { used: 2, resetAt: at } }).resets).toEqual({ "5h": null, "7d": at });
  });
});
