// The panel must not show a switch as saved when the PUT failed.
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveConnectionsActive, revertActive } from "@/shared/utils/connectionActive.js";

const conns = [{ id: "a", isActive: true }, { id: "b" }, { id: "c", isActive: true }];
afterEach(() => vi.unstubAllGlobals());

describe("account on/off switch", () => {
  it("saves every connection and reports none failed", async () => {
    const fetch = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    expect(await saveConnectionsActive(conns, false)).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls[0]).toEqual(["/api/providers/a", expect.objectContaining({ method: "PUT", body: '{"isActive":false}' })]);
  });

  it("reports an error status and a network error, and restores only those", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (url.endsWith("/b")) throw new Error("offline");
      return { ok: !url.endsWith("/a") };
    }));
    const failed = await saveConnectionsActive(conns, false);
    expect(failed.map((c) => c.id)).toEqual(["a", "b"]);
    const optimistic = conns.map((c) => ({ ...c, isActive: false }));
    expect(revertActive(optimistic, failed).map((c) => c.isActive)).toEqual([true, undefined, false]);
  });
});
