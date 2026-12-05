import { describe, it, expect } from "vitest";
import { buildSummary, maskLabel } from "../../src/lib/usageSummary.js";

const now = Date.parse("2026-12-05T12:00:00Z");
const q = (used) => ({ quotas: { "session (5h)": { used, resetAt: "2026-12-05T15:00:00Z" }, "weekly (7d)": { used: 10, resetAt: "2026-12-10T00:00:00Z" } } });
const conns = [
  { id: "a", provider: "claude", name: "gabriel@example.com" },
  { id: "b", provider: "claude", name: "Conta B" },
  { id: "c", provider: "claude", name: "Conta C" },
  { id: "d", provider: "claude", name: "Off", isActive: false },
  { id: "e", provider: "claude", name: "Locked", modelLock___all: "2026-12-05T13:00:00Z" },
];

describe("buildSummary", () => {
  const out = buildSummary({
    connections: conns,
    usageById: { a: q(20), b: q(80), c: q(100) },
    byAccount: { a: { "m (claude)": 2, "n (claude)": 1 } },
    settings: { maxUtilization: 75, windows: ["5h", "7d"] },
    now,
  });
  const by = Object.fromEntries(out.accounts.map((a) => [a.id, a]));

  it("maps status, windows and active agents", () => {
    expect(by.a).toMatchObject({ status: "ok", activeAgents: 3, window5h: { usedPercent: 20, resetAt: "2026-12-05T15:00:00Z" } });
    expect(by.b.status).toBe("evitado");
    expect(by.c.status).toBe("limitado");
    expect(by.e.status).toBe("limitado");
    expect(by.e.window5h).toBeNull();
  });
  it("skips inactive connections and masks emails", () => {
    expect(by.d).toBeUndefined();
    expect(by.a.label).toBe("g***");
    expect(JSON.stringify(out)).not.toContain("@");
    expect(maskLabel("Conta B")).toBe("Conta B");
  });
  it("honours the threshold and windows from settings", () => {
    const r = buildSummary({ connections: conns, usageById: { b: q(80) }, settings: { maxUtilization: 90, windows: ["7d"] }, now });
    expect(r.accounts.find((a) => a.id === "b").status).toBe("ok");
  });
  it("exposes each account's effective ceiling", () => {
    const r = buildSummary({
      connections: conns,
      settings: { maxUtilization: 75, perConnection: { b: { maxUtilization: 50 } } },
      now,
    });
    expect(r.accounts.find((a) => a.id === "a").maxUtilization).toBe(75);
    expect(r.accounts.find((a) => a.id === "b").maxUtilization).toBe(50);
  });
});
