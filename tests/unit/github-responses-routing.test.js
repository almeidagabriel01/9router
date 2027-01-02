/**
 * Regression test for #1062:
 * GitHub Copilot's /responses endpoint only serves OpenAI (gpt/codex) models.
 * Gemini/Claude models must never be routed/escalated there, otherwise they
 * fail with a misleading 400 "does not support Responses API".
 */

import { afterEach, describe, it, expect, vi } from "vitest";
import { GithubExecutor } from "../../open-sse/executors/github.js";

describe("GithubExecutor.supportsResponsesEndpoint", () => {
  const exec = new GithubExecutor();

  it("excludes Gemini models from the /responses endpoint", () => {
    expect(exec.supportsResponsesEndpoint("gemini-3.1-pro-preview")).toBe(false);
    expect(exec.supportsResponsesEndpoint("gemini-3.1-pro-low")).toBe(false);
  });

  it("excludes Claude models from the /responses endpoint", () => {
    expect(exec.supportsResponsesEndpoint("claude-sonnet-4.6")).toBe(false);
    expect(exec.supportsResponsesEndpoint("claude-opus-4.7")).toBe(false);
  });

  it("allows OpenAI/codex models on the /responses endpoint", () => {
    expect(exec.supportsResponsesEndpoint("gpt-5.5-codex")).toBe(true);
    expect(exec.supportsResponsesEndpoint("o4-mini")).toBe(true);
    expect(exec.supportsResponsesEndpoint("gpt-4.1")).toBe(true);
  });

  it("is null-safe", () => {
    expect(exec.supportsResponsesEndpoint(undefined)).toBe(true);
    expect(exec.supportsResponsesEndpoint("")).toBe(true);
  });
});

describe("GithubExecutor.execute cached-route guard (#1062)", () => {
  it("does NOT use /responses for a Gemini model even if it was wrongly cached as codex", async () => {
    const exec = new GithubExecutor();
    // Simulate a prior misclassification that cached the Gemini model.
    exec.knownCodexModels.add("gemini-3.1-pro-preview");

    const respSpy = vi
      .spyOn(exec, "executeWithResponsesEndpoint")
      .mockResolvedValue({ via: "responses" });
    // Short-circuit the /chat/completions path (BaseExecutor.execute).
    const baseSpy = vi
      .spyOn(Object.getPrototypeOf(Object.getPrototypeOf(exec)), "execute")
      .mockResolvedValue({ response: { status: 200 }, via: "chat" });

    const result = await exec.execute({ model: "gemini-3.1-pro-preview", body: { messages: [] }, log: null });

    expect(respSpy).not.toHaveBeenCalled();
    expect(baseSpy).toHaveBeenCalled();
    expect(result.via).toBe("chat");
  });
});

describe("a model one Copilot account does not serve", () => {
  const unsupported = () => new Response(JSON.stringify({ error: { message: "The requested model is not supported.", code: "model_not_supported" } }), { status: 400 });
  const noResponsesApi = () => new Response(JSON.stringify({ error: { message: "model gpt-x does not support Responses API.", code: "unsupported_api_for_model" } }), { status: 400 });

  const run = async (responsesAnswer) => {
    const exec = new GithubExecutor();
    vi.spyOn(Object.getPrototypeOf(Object.getPrototypeOf(exec)), "execute").mockResolvedValue({ response: unsupported() });
    const responses = vi.spyOn(exec, "executeWithResponsesEndpoint").mockResolvedValue({ response: responsesAnswer });
    const result = await exec.execute({ model: "gpt-x", body: { messages: [] }, log: null });
    return { exec, responses, result };
  };
  afterEach(() => vi.restoreAllMocks());

  it("keeps the refusal and does not send the other accounts to /responses", async () => {
    const { exec, responses, result } = await run(noResponsesApi());
    expect(responses).toHaveBeenCalledTimes(1);
    expect(await result.response.text()).toContain("model_not_supported");
    expect(exec.knownCodexModels.has("gpt-x")).toBe(false);
  });

  it("remembers /responses once it worked", async () => {
    const { exec, result } = await run(new Response("ok"));
    expect(result.response.status).toBe(200);
    expect(exec.knownCodexModels.has("gpt-x")).toBe(true);
  });

  it("returns another /responses error as it is", async () => {
    const { result } = await run(new Response("slow down", { status: 429 }));
    expect(result.response.status).toBe(429);
    expect(await result.response.text()).toBe("slow down");
  });
});
