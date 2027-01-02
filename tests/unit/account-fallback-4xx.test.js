// Regression: an unmatched 4xx (a request-scoped failure) used to hit the
// transient-cooldown default, which locked the account for 30s and — with a
// single connection — answered every other request in that window with a copy of
// the first error. A 400 "maximum context length" from one session therefore
// looked like the same failure in unrelated sessions.
import { describe, expect, it } from "vitest";
import { checkFallbackError, isModelRefusal } from "../../open-sse/services/accountFallback.js";

describe("checkFallbackError — request-scoped vs account-scoped failures", () => {
  it("does not cool the account down for a 400 caused by the request", () => {
    const result = checkFallbackError(400, JSON.stringify({
      error: {
        message: "This model's maximum context length is 1048576 tokens. However, you requested 1186139 tokens",
        type: "invalid_request_error",
      },
    }));

    expect(result).toEqual({ shouldFallback: false, cooldownMs: 0, requestScoped: true });
  });

  it("still falls back for account-scoped statuses", () => {
    for (const status of [401, 402, 403, 404, 429]) {
      expect(checkFallbackError(status, "nope").shouldFallback).toBe(true);
    }
  });

  it("still honours rate-limit / quota wording on any 4xx", () => {
    expect(checkFallbackError(400, "rate limit reached").shouldFallback).toBe(true);
    expect(checkFallbackError(422, "quota exceeded").shouldFallback).toBe(true);
  });

  it.each([
    "You have insufficient credits to make this request. Please purchase more credits to continue using the service.",
    "INSUFFICIENT CREDITS",
    "Insufficient credit balance",
    "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
    "CREDIT BALANCE IS TOO LOW",
  ])("falls back with backoff for a 400 credit error: %s", (message) => {
    expect(checkFallbackError(400, message)).toEqual({
      shouldFallback: true, cooldownMs: 2000, newBackoffLevel: 1,
    });
    expect(checkFallbackError(400, message, 1)).toEqual({
      shouldFallback: true, cooldownMs: 4000, newBackoffLevel: 2,
    });
  });

  it("does not fall back for an ordinary bad request", () => {
    expect(checkFallbackError(400, "Bad request")).toEqual({
      shouldFallback: false, cooldownMs: 0, requestScoped: true,
    });
  });

  it("keeps the transient cooldown for unmatched server errors", () => {
    const result = checkFallbackError(503, "upstream exploded");

    expect(result.shouldFallback).toBe(true);
    expect(result.cooldownMs).toBeGreaterThan(0);
  });
});

describe("isModelRefusal", () => {
  it.each([
    [400, '[400]: {"error":{"message":"The requested model is not supported.","code":"model_not_supported"}}'],
    [400, "The requested model is not supported."],
    [400, '{"detail":"The \'gpt-6-sol\' model is not supported when using Codex with a ChatGPT account."}'],
    [403, '{"error": {"code": "model_not_supported"}}'],
    [400, '{"error":{"message":"model gpt-x does not support Responses API.","code":"unsupported_api_for_model"}}'],
    [404, '{"error":{"message":"The model `x` does not exist or you do not have access to it.","code":"model_not_found"}}'],
    [404, '{"error":{"code":404,"message":"models/gemini-x is not found for API version v1beta","status":"NOT_FOUND"}}'],
    [404, '[404]: {"type":"error","error":{"type":"not_found_error","message":"model: claude-x"}}'],
  ])("%i %s", (status, text) => expect(isModelRefusal(status, text)).toBe(true));

  it.each([
    [400, '{"error":{"message":"Unsupported parameter: temperature is not supported with this model.","code":"unsupported_parameter"}}'],
    [400, '{"error":{"message":"messages: at least one message is required","code":"invalid_request_body"}}'],
    [400, '{"error":{"message":"invalid value model_not_supported in metadata","code":"invalid_value"}}'],
    [400, '{"error":{"message":"Invalid metadata: the requested model is not supported","code":"invalid_value"}}'],
    [404, "Not Found"],
    [401, '{"error":{"code":"model_not_supported"}}'],
    [429, '{"error":{"code":"model_not_supported"}}'],
    [500, '{"error":{"code":"model_not_supported"}}'],
    [400, null],
  ])("not %i %s", (status, text) => expect(isModelRefusal(status, text)).toBe(false));
});
