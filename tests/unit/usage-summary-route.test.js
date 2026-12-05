import { describe, it, expect, vi } from "vitest";

const usage = vi.fn(async (c) => ({ quotas: c.provider === "codex" ? { session: { used: 1 }, weekly: { used: 88 } } : {} }));
vi.mock("open-sse/index.js", () => ({}));
vi.mock("open-sse/services/usage.js", () => ({ getUsageForProvider: usage }));
vi.mock("@/lib/localDb", () => ({ getProviderConnections: async () => [{ id: "x", provider: "codex", authType: "oauth", name: "Codex" }] }));
vi.mock("@/lib/routingSettings.js", () => ({ getRoutingSettings: async () => ({ usageTtlSec: 60, perConnection: { x: { maxUtilization: 80 } } }) }));
vi.mock("@/sse/services/accountBalancer.js", () => ({ getLoadSnapshot: () => ({}) }));
vi.mock("../../src/app/api/usage/[connectionId]/route.js", () => ({ refreshAndUpdateCredentials: async (connection) => ({ connection }) }));

describe("GET /api/usage/summary", () => {
  it("reports Codex windows and the effective ceiling, caching the provider read", async () => {
    const { GET } = await import("../../src/app/api/usage/summary/route.js");
    const [account] = (await (await GET()).json()).accounts;
    expect(account).toMatchObject({ window5h: { usedPercent: 1 }, window7d: { usedPercent: 88 }, status: "evitado", maxUtilization: 80 });
    await GET();
    expect(usage).toHaveBeenCalledTimes(1);
  });

  it("deduplicates concurrent Codex reads", async () => {
    usage.mockClear();
    vi.resetModules();
    const { GET } = await import("../../src/app/api/usage/summary/route.js");
    await Promise.all([GET(), GET()]);
    expect(usage).toHaveBeenCalledTimes(1);
  });
});
