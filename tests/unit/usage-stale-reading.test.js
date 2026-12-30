// A failed usage read must be retried, and a window past its reset must never count as full.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: fetchMock }));
vi.mock("@/lib/routingSettings.js", async () => {
  const { normalizeRouting } = await import("@/lib/routingSchema.js");
  return { getRoutingSettings: async () => normalizeRouting({ usageTtlSec: 60 }) };
});

const { getClaudeUsage } = await import("open-sse/services/usage/claude.js");
const bal = await import("@/sse/services/accountBalancer.js");
const { buildSummary } = await import("@/lib/usageSummary.js");
const { normalizeRouting } = await import("@/lib/routingSchema.js");

const NOW = Date.parse("2026-12-30T17:00:00Z");
const RESET = "2026-12-30T18:00:00Z";
const reply = (status, body) => ({ ok: status === 200, status, json: async () => body });
const usageOk = (used) => reply(200, { five_hour: { utilization: used, resets_at: RESET } });
const failing = () => fetchMock.mockResolvedValue(reply(429, {}));
const used = (u) => u?.quotas?.["session (5h)"]?.used;
const after = (ms) => vi.setSystemTime(Date.now() + ms);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  fetchMock.mockReset();
  bal.__setUsageFetcher(null);
});
afterEach(() => vi.useRealTimers());

describe("getClaudeUsage after a failed read", () => {
  it("retries and picks up the new value", async () => {
    fetchMock.mockResolvedValue(usageOk(100));
    expect(used(await getClaudeUsage("retry"))).toBe(100);

    after(301_000);
    failing();
    expect(used(await getClaudeUsage("retry"))).toBe(100); // recent good reading still served

    after(181_000); // past the OAuth 429 cooldown
    fetchMock.mockResolvedValue(usageOk(3));
    expect(used(await getClaudeUsage("retry"))).toBe(3);
  });

  it("stops serving the last good reading once it is too old", async () => {
    fetchMock.mockResolvedValue(usageOk(100));
    await getClaudeUsage("old");
    after(3_600_000);
    failing();
    expect((await getClaudeUsage("old")).quotas).toBeUndefined();
  });

  it("retries when the first read ever fails", async () => {
    failing();
    await getClaudeUsage("cold");
    after(181_000);
    fetchMock.mockResolvedValue(usageOk(3));
    expect(used(await getClaudeUsage("cold"))).toBe(3);
  });

  it("does not let a slower failed read overwrite a newer good one", async () => {
    fetchMock.mockResolvedValue(usageOk(100));
    await getClaudeUsage("race");
    let release;
    after(301_000);
    fetchMock.mockReturnValueOnce(new Promise((r) => { release = r; }));
    const slow = getClaudeUsage("race"); // fails only after the forced read below
    fetchMock.mockResolvedValue(usageOk(3));
    await getClaudeUsage("race", null, { force: true });
    fetchMock.mockResolvedValue(reply(429, {}));
    release(reply(429, {}));
    await slow;
    expect(used(await getClaudeUsage("race"))).toBe(3);
  });

  it("keeps the last good reading across a failed forced read", async () => {
    fetchMock.mockResolvedValue(usageOk(40));
    await getClaudeUsage("forced");
    failing();
    expect((await getClaudeUsage("forced", null, { force: true })).quotas).toBeUndefined();
    expect(used(await getClaudeUsage("forced"))).toBe(40);
  });
});

const conn = { id: "a", provider: "claude", authType: "oauth", accessToken: "t", isActive: true };
const reading = { "5h": 100, "7d": 20, resets: { "5h": RESET, "7d": "2027-01-03T00:00:00Z" } };
const routing = normalizeRouting({ usageTtlSec: 60 });

describe("a window past its reset", () => {
  it("is unknown to the balancer", async () => {
    bal.__setUsageFetcher(async () => reading);
    expect((await bal.getUsage(conn, routing))["5h"]).toBe(100);
    vi.setSystemTime(Date.parse(RESET) + 1000);
    const usage = await bal.getUsage(conn, routing);
    expect(usage).toMatchObject({ "5h": null, "7d": 20 });
    expect(bal.utilizationOf(usage, routing, "a")).toBe(20);
  });

  it("does not mark the account as limited in the summary", () => {
    const quotas = { "session (5h)": { used: 100, resetAt: RESET }, "weekly (7d)": { used: 20, resetAt: null } };
    const [account] = buildSummary({
      connections: [conn], usageById: { a: { quotas } }, now: Date.parse(RESET) + 1000,
    }).accounts;
    expect(account).toMatchObject({ window5h: null, window7d: { usedPercent: 20 }, status: "ok" });
  });

  it("drops a balancer reading that has been failing for too long", async () => {
    let fail = false;
    bal.__setUsageFetcher(async () => (fail ? null : { "5h": 100, "7d": 20 }));
    await bal.getUsage(conn, routing);
    fail = true;
    after(61_000);
    expect(await bal.getUsage(conn, routing)).not.toBeNull(); // a short failure keeps the reading
    after(3_600_000);
    await bal.getUsage(conn, routing); // the failing read settles here
    await vi.waitFor(async () => expect(await bal.getUsage(conn, routing)).toBeNull());
  });
});
