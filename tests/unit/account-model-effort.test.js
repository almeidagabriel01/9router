import { afterEach, describe, expect, it, vi } from "vitest";
import { isModelAllowed, applyAccountEffort } from "../../open-sse/services/accountPolicy.js";
import { validateRoutingPatch } from "../../src/lib/routingSchema.js";
import { handleChatCore } from "../../open-sse/handlers/chatCore.js";

// Executors fetch through undici directly (proxyFetch.js), so mock that, not globalThis.fetch.
const upstream = vi.hoisted(() => {
  // Keep the test off the real ~/.9router database (must run before the imports are evaluated).
  process.env.DATA_DIR ||= `${process.env.TMPDIR || "/tmp"}/9router-test-${process.pid}`;
  return { fetch: null };
});
vi.mock("undici", async (orig) => ({ ...(await orig()), fetch: (...a) => upstream.fetch(...a) }));
afterEach(() => vi.unstubAllGlobals());

describe("account policy", () => {
  it("allows any model when the list is empty", () => {
    expect(isModelAllowed(undefined, "x")).toBe(true);
    expect(isModelAllowed({ models: [] }, "x")).toBe(true);
  });
  it("matches resolved id, alias, provider/model and thinking suffix", () => {
    const cfg = { models: ["gpt-5.3-codex"] };
    expect(isModelAllowed(cfg, "gpt-5.3-codex")).toBe(true);
    expect(isModelAllowed(cfg, "gpt-5.3-codex(high)")).toBe(true);
    expect(isModelAllowed(cfg, "other", "cx/gpt-5.3-codex")).toBe(true);
    expect(isModelAllowed(cfg, "gpt-5.5")).toBe(false);
  });
  it("applies effort only when the client sent none, in the client's shape", () => {
    expect(applyAccountEffort({}, "high", "claude").output_config).toEqual({ effort: "high" });
    expect(applyAccountEffort({}, "low", "openai-responses").reasoning).toEqual({ effort: "low" });
    expect(applyAccountEffort({}, "medium", "openai").reasoning_effort).toBe("medium");
    const own = { reasoning_effort: "low" };
    expect(applyAccountEffort(own, "high", "openai")).toBe(own);
    expect(applyAccountEffort({}, "bogus", "openai")).toEqual({});
  });
  it("sanitizes the panel payload", () => {
    const { patch } = validateRoutingPatch({ evil: 1, perConnection: { a: { models: [" m ", 3, ""], effort: null }, b: "x" }, pinned: { k: "a", z: 1 } });
    expect(patch).toEqual({ perConnection: { a: { models: ["m"], effort: null, maxModel: null, maxEffort: null, maxUtilization: null, minAgentsOnHot: null, windows: null } }, pinned: { k: "a" } });
  });
});

const sse = () => new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });

async function sent(provider, model, body, accountEffort, creds, clientRawRequest) {
  const fetchMock = vi.fn().mockImplementation(async () => sse());
  upstream.fetch = fetchMock;
  await handleChatCore({
    body: { ...body, model: `${provider}/${model}`, stream: true },
    modelInfo: { provider, model },
    credentials: creds,
    connectionId: "c1",
    accountEffort,
    clientRawRequest,
    sourceFormatOverride: clientRawRequest ? "claude" : undefined, // /v1/messages route detects this by endpoint
  });
  const call = fetchMock.mock.calls.find(([, o]) => o?.body);
  return JSON.parse(call[1].body);
}

describe("effort reaches the upstream request", () => {
  it("codex: account effort becomes reasoning.effort; client effort wins", async () => {
    const creds = { accessToken: "t", providerSpecificData: { chatgptAccountId: "a" } };
    const msgs = { messages: [{ role: "user", content: "hi" }] };
    expect((await sent("codex", "gpt-5.3-codex", msgs, "high", creds)).reasoning.effort).toBe("high");
    expect((await sent("codex", "gpt-5.3-codex", { ...msgs, reasoning_effort: "low" }, "high", creds)).reasoning.effort).toBe("low");
  });
  it("claude: account effort reaches the Messages request", async () => {
    const creds = { accessToken: "t" };
    const req = await sent("claude", "claude-sonnet-4-5", { messages: [{ role: "user", content: "hi" }], max_tokens: 100 }, "high", creds);
    expect(req.model).toBe("claude-sonnet-4-5");
    expect(req.thinking).toMatchObject({ type: "enabled" });
    const none = await sent("claude", "claude-sonnet-4-5", { messages: [{ role: "user", content: "hi" }], max_tokens: 100 }, null, creds);
    expect(none.thinking).toBeUndefined();
  });
  it("claude passthrough (Claude Code client): account effort becomes output_config.effort", async () => {
    const headers = { "user-agent": "claude-cli/2.1.0 (external, cli)", "anthropic-version": "2023-06-01" };
    const req = await sent("claude", "claude-opus-4-5", { messages: [{ role: "user", content: "hi" }], max_tokens: 100 }, "high", { accessToken: "t" }, { endpoint: "/v1/messages", headers, body: {} });
    expect(req.output_config).toEqual({ effort: "high" });
  });
});
