import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";

const dataDir = mkdtempSync(join(tmpdir(), "9r-distribution-"));
process.env.DATA_DIR = dataDir;
process.env.ENABLE_REQUEST_LOGS = "false";

const upstream = vi.hoisted(() => ({ calls: [], finish: [], errors: {} }));
const refresh = vi.hoisted(() => vi.fn(async (_provider, credentials) => credentials));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: refresh,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("open-sse/utils/proxyFetch.js", async (original) => ({
  ...(await original()),
  proxyAwareFetch: async (url, options) => {
    if (options.method !== "POST") throw new Error("Unexpected network request");
    const body = JSON.parse(options.body);
    const headers = new Headers(options.headers);
    const token = (headers.get("authorization") || headers.get("x-api-key")).replace(/^Bearer /, "");
    upstream.calls.push({ url: String(url), body, token });
    const failure = upstream.errors[token];
    if (failure) return new Response(JSON.stringify(failure.body), { status: failure.status, headers: { "content-type": "application/json" } });
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        const write = (data) => controller.enqueue(encoder.encode(data));
        const event = (type, data) => write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        let end;
        if (body.input) {
          const response = { id: "resp_test", model: body.model, output: [] };
          event("response.created", { response });
          event("response.output_text.delta", { item_id: "msg_test", output_index: 0, content_index: 0, delta: "hello" });
          end = () => event("response.completed", { response: { ...response, status: "completed" } });
        } else if (new URL(url).pathname.endsWith("/messages")) {
          event("message_start", { message: { id: "msg_test", type: "message", role: "assistant", model: body.model, content: [], usage: { input_tokens: 1, output_tokens: 0 } } });
          event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
          event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "hello" } });
          end = () => {
            event("content_block_stop", { index: 0 });
            event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } });
            event("message_stop", {});
          };
        } else {
          write(`data: ${JSON.stringify({ id: "chatcmpl_test", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: null }] })}\n\n`);
          end = () => write("data: [DONE]\n\n");
        }
        upstream.finish.push(() => { end(); controller.close(); });
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  },
}));

const db = await import("@/lib/db/index.js");
const { createDashboardAuthToken } = await import("@/lib/auth/dashboardSession");
const { __setUsageFetcher, getLoadSnapshot } = await import("@/sse/services/accountBalancer.js");
const { getModelLockKey } = await import("open-sse/services/accountFallback.js");
const { clearModelRefusals } = await import("@/sse/services/modelRefusals.js");
const { handleChat } = await import("../../src/sse/handlers/chat.js");
const { PUT: putConnection } = await import("../../src/app/api/providers/[id]/route.js");
const { GET: getRouting, PUT: putRouting } = await import("../../src/app/api/settings/routing/route.js");

const sonnet = "claude-sonnet-5-6";
const terra = "gpt-5.6-terra";
const luna = "gpt-5.6-luna";
const providers = ["claude", "codex", "github", "openai-compatible-unmapped"];
const accounts = {};
const responses = [];
let usage;

const panelRequest = async (path, body) => new NextRequest(`http://localhost${path}`, {
  method: "PUT",
  headers: { cookie: `auth_token=${await createDashboardAuthToken()}` },
  body: JSON.stringify(body),
});

const configure = async (patch) => {
  const response = await putRouting(await panelRequest("/api/settings/routing", patch));
  expect(response.status, await response.text()).toBe(200);
};

async function setActive(provider, isActive) {
  const { id } = accounts[provider];
  const response = await putConnection(await panelRequest(`/api/providers/${id}`, { isActive }), { params: { id } });
  expect(response.status, await response.text()).toBe(200);
}

async function chat(model = `claude/${sonnet}`, extra = {}, endpoint = "messages", apiKey = null) {
  const request = new Request(`http://localhost/v1/${endpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify({
      model,
      stream: true,
      ...(endpoint === "responses"
        ? { input: [{ role: "user", content: "hi" }] }
        : { max_tokens: 256, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }),
      ...extra,
    }),
  });
  const response = await handleChat(request);
  responses.push(response);
  return response;
}

async function finishResponses() {
  upstream.finish.splice(0).forEach((finish) => finish());
  return Promise.all(responses.splice(0).map((response) => response.text()));
}

beforeAll(async () => {
  await db.updateSettings({ requireApiKey: false });
  for (const [index, provider] of providers.entries()) {
    accounts[provider] = await db.createProviderConnection({
      provider,
      name: `Test ${index}`,
      authType: "oauth",
      accessToken: provider,
      priority: index + 1,
      isActive: true,
    });
  }
});

beforeEach(async () => {
  upstream.calls.length = 0;
  upstream.errors = {};
  clearModelRefusals();
  refresh.mockClear();
  usage = Object.fromEntries(providers.map((provider) => [provider, 10]));
  __setUsageFetcher(async (connection) => ({ "5h": usage[connection.provider] }));
  await Promise.all(Object.values(accounts).map(({ id }) => db.updateProviderConnection(id, {
    isActive: true,
    [getModelLockKey(luna)]: null,
  })));
  await configure({
    distribution: true,
    distributionModels: {},
    distributionDisabledProviders: [],
    perConnection: {},
    minAgentsOnHot: 0,
    sessionActiveSec: 0,
    modelRefusalMin: 30,
  });
});

afterEach(async () => {
  await finishResponses();
  expect(getLoadSnapshot()).toEqual({});
});

afterAll(() => {
  __setUsageFetcher(null);
  rmSync(dataDir, { recursive: true, force: true });
});

describe("global chat distribution", () => {
  it("refuses to read or change the routing rule without a login", async () => {
    const url = "http://localhost/api/settings/routing";
    expect((await getRouting(new NextRequest(url))).status).toBe(401);
    expect((await putRouting(new NextRequest(url, { method: "PUT", body: JSON.stringify({ distribution: false }) }))).status).toBe(401);
  });

  it("uses catalog defaults and spreads concurrent Claude requests before any upstream failure", async () => {
    // GitHub wins the usage tie-break even though Claude has the higher configured priority.
    usage.github = 0;
    expect((await chat()).status).toBe(200);
    expect(upstream.calls[0].token).toBe("github");

    const concurrent = await Promise.all([chat(), chat()]);
    expect(concurrent.map((response) => response.status)).toEqual([200, 200]);
    expect(upstream.calls.map((call) => call.token).sort()).toEqual(["claude", "codex", "github"]);
    expect(getLoadSnapshot()).toEqual(Object.fromEntries(
      ["claude", "codex", "github"].map((provider) => [accounts[provider].id, 1]),
    ));
    expect(upstream.calls.find((call) => call.token === "codex").body.input).toEqual(
      expect.arrayContaining([expect.objectContaining({ role: "user" })]),
    );
    expect(refresh.mock.calls.map(([provider]) => provider).sort()).toEqual(["claude", "codex", "github"]);
    for (const body of await finishResponses()) {
      expect(body).toContain("event: content_block_delta");
      expect(body).toContain("hello");
    }
  });

  it("removes disabled accounts and providers immediately and safely skips an unmapped provider", async () => {
    await setActive("codex", false);
    await configure({ distributionDisabledProviders: ["github"] });

    expect((await chat()).status).toBe(200);
    expect(upstream.calls.map((call) => call.token)).toEqual(["claude"]);
    await setActive("claude", false);
    expect((await chat()).status).toBe(404);
    expect(upstream.calls.map((call) => call.token)).toEqual(["claude"]);

    await configure({ distribution: false, distributionDisabledProviders: [] });
    expect((await chat()).status).toBe(404);
    await configure({ distribution: true });
    expect((await chat()).status).toBe(200);
    expect(upstream.calls.map((call) => call.token)).toEqual(["claude", "github"]);
  });

  it("keeps a restricted API key on its allowed provider model", async () => {
    const { id, key } = await db.createApiKey("Restricted", "test-machine");
    await db.updateApiKey(id, { access: { restricted: true, allow: [`claude/${sonnet}`] } });
    usage.claude = 90;
    const results = await Promise.all([chat(undefined, {}, "messages", key), chat(undefined, {}, "messages", key)]);
    expect(results.map((response) => response.status)).toEqual([200, 200]);
    expect(upstream.calls.map((call) => call.token)).toEqual(["claude", "claude"]);
  });

  it("checks the actual capped target's lock and translates to and from Codex Responses", async () => {
    await configure({
      distributionDisabledProviders: ["github"],
      distributionModels: { codex: { normal: terra } },
      perConnection: { [accounts.codex.id]: { maxModel: luna, maxEffort: "low" } },
    });
    const lockedUntil = new Date(Date.now() + 60_000).toISOString();
    await db.updateProviderConnection(accounts.codex.id, { [getModelLockKey(luna)]: lockedUntil });

    expect((await chat()).status).toBe(200);
    expect(upstream.calls.map((call) => call.token)).toEqual(["claude"]);

    await db.updateProviderConnection(accounts.codex.id, { [getModelLockKey(luna)]: null });
    expect((await chat(undefined, { output_config: { effort: "high" } })).status).toBe(200);
    expect(upstream.calls[1]).toMatchObject({ token: "codex", body: { model: luna, reasoning: { effort: "low" } } });
    expect((await finishResponses())[1]).toContain("event: content_block_delta");

    await setActive("codex", false);
    const response = await chat(`codex/${terra}`, {}, "responses");
    expect(response.status).toBe(200);
    expect(upstream.calls[2]).toMatchObject({
      token: "claude",
      body: { model: expect.stringMatching(/^claude-sonnet/), messages: expect.any(Array) },
    });
    expect((await finishResponses())[0]).toContain("response.output_text.delta");
  });
});

describe("an account that refuses the model", () => {
  const refused = {
    status: 400,
    body: { error: { message: "The requested model is not supported.", code: "model_not_supported", param: "model", type: "invalid_request_error" } },
  };
  const tokens = () => upstream.calls.map((call) => call.token);
  const inTurn = async (...args) => { const response = await chat(...args); await finishResponses(); return response; };

  beforeEach(() => {
    usage.github = 0; // GitHub is picked first
    usage.claude = 5;
    upstream.errors.github = refused;
  });
  afterEach(() => vi.restoreAllMocks());

  it("sends the request to another account and leaves the first one healthy", async () => {
    expect((await inTurn()).status).toBe(200);
    expect(tokens()).toEqual(["github", "claude"]);

    const connection = await db.getProviderConnectionById(accounts.github.id);
    expect(connection.testStatus).not.toBe("unavailable");
    expect(connection.lastError ?? null).toBeNull();
    expect(connection.backoffLevel || 0).toBe(0);
    expect(Object.entries(connection).filter(([key, value]) => key.startsWith("modelLock_") && value)).toEqual([]);
  });

  it("skips that account for that model only", async () => {
    await inTurn();
    await inTurn();
    expect(tokens()).toEqual(["github", "claude", "claude"]);

    upstream.errors = {};
    expect((await inTurn("claude/claude-opus-5-6")).status).toBe(200);
    expect(tokens().at(-1)).toBe("github");
  });

  it("asks the account again after the configured time", async () => {
    await configure({ modelRefusalMin: 10 });
    await inTurn();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 9 * 60_000);
    await inTurn();
    clock.mockReturnValue(now + 11 * 60_000);
    upstream.errors = {};
    await inTurn();
    expect(tokens()).toEqual(["github", "claude", "claude", "github"]);
  });

  it("still changes account when the refusal is not kept (0 minutes)", async () => {
    await configure({ modelRefusalMin: 0 });
    expect((await inTurn()).status).toBe(200);
    expect((await inTurn()).status).toBe(200);
    expect(tokens()).toEqual(["github", "claude", "github", "claude"]);
  });

  it("returns a malformed request's 400 without trying another account", async () => {
    upstream.errors.github = { status: 400, body: { error: { message: "messages: at least one message is required", type: "invalid_request_error", code: "invalid_request_body" } } };
    const response = await chat();
    expect(response.status).toBe(400);
    expect(await response.clone().text()).toContain("at least one message is required");
    expect(tokens()).toEqual(["github"]);
  });

  it("returns the refusal when every account refuses, and keeps asking while nobody else can serve", async () => {
    upstream.errors = { github: refused, claude: refused, codex: refused };
    for (const round of [1, 2]) {
      const response = await chat();
      expect(response.status).toBe(400);
      expect(await response.clone().text()).toContain("requested model is not supported");
      expect(tokens().sort()).toEqual(Array(round).fill(["claude", "codex", "github"]).flat().sort());
    }
  });

  it("does not use an account that is off or does not allow the model", async () => {
    await setActive("codex", false);
    await configure({ perConnection: { [accounts.claude.id]: { models: ["claude-haiku-5-5"] } } });
    expect((await chat()).status).toBe(400);
    expect(tokens()).toEqual(["github"]);
  });

  it("keeps the ceiling of the account that takes over", async () => {
    await setActive("claude", false);
    await configure({
      distributionModels: { codex: { normal: terra } },
      perConnection: { [accounts.codex.id]: { maxModel: luna, maxEffort: "low" } },
    });
    expect((await chat(undefined, { output_config: { effort: "high" } })).status).toBe(200);
    expect(upstream.calls[1]).toMatchObject({ token: "codex", body: { model: luna, reasoning: { effort: "low" } } });
  });

  it("asks the client to wait when the other account is only on cooldown", async () => {
    await setActive("codex", false);
    await db.updateProviderConnection(accounts.claude.id, { [getModelLockKey(sonnet)]: new Date(Date.now() + 60_000).toISOString() });
    try {
      for (let round = 0; round < 2; round++) {
        const response = await chat();
        expect(response.status).toBe(503);
        expect(response.headers.get("retry-after")).toBeTruthy();
        expect(await response.clone().text()).not.toContain("not supported");
      }
      expect(tokens()).toEqual(["github"]);
    } finally {
      await db.updateProviderConnection(accounts.claude.id, { [getModelLockKey(sonnet)]: null });
    }
  });

  it("does not wait for an account that may not run the model (distribution off)", async () => {
    await configure({ distribution: false });
    const second = await db.createProviderConnection({ provider: "github", name: "Second", authType: "oauth", accessToken: "github-2", priority: 99, isActive: true });
    try {
      const model = "claude-sonnet-4.6";
      await configure({ perConnection: { [second.id]: { models: ["gpt-5.5"] } } });
      await db.updateProviderConnection(second.id, { [getModelLockKey(model)]: new Date(Date.now() + 60_000).toISOString() });
      for (let round = 0; round < 2; round++) expect((await inTurn(`github/${model}`)).status).toBe(400);
      expect(tokens()).toEqual(["github", "github"]);
    } finally {
      await db.deleteProviderConnection(second.id);
    }
  });

  it("keeps a restricted API key on its own list", async () => {
    const { id, key } = await db.createApiKey("Restricted refusal", "test-machine");
    await db.updateApiKey(id, { access: { restricted: true, allow: [`claude/${sonnet}`] } });
    upstream.errors.claude = refused;
    expect((await chat(undefined, {}, "messages", key)).status).toBe(400);
    expect(tokens()).toEqual(["claude"]);
  });

  it("moves to another account of the same provider with distribution off", async () => {
    await configure({ distribution: false });
    const second = await db.createProviderConnection({ provider: "github", name: "Second", authType: "oauth", accessToken: "github-2", priority: 99, isActive: true });
    try {
      const model = "github/claude-sonnet-4.6";
      expect((await inTurn(model)).status).toBe(200);
      expect((await inTurn(model)).status).toBe(200);
      expect(tokens()).toEqual(["github", "github-2", "github-2"]);
      upstream.errors["github-2"] = refused;
      expect((await inTurn(model)).status).toBe(400);
    } finally {
      await db.deleteProviderConnection(second.id);
    }
  });
});
