import { describe, expect, it } from "vitest";
import { capModel, capEffort, capModelSuffix, minEffort, usableCap } from "../../open-sse/services/accountPolicy.js";
import { normalizeRouting, validateRoutingPatch, ceilingFor } from "../../src/lib/routingSchema.js";
import { buildSummary } from "../../src/lib/usageSummary.js";
import { pickByUsage } from "../../src/sse/services/accountBalancer.js";

const tiers = ["haiku", "sonnet", "opus"];

describe("model ceiling", () => {
  it("lowers above, keeps at or below", () => {
    expect(capModel("claude-opus-5-5", "claude-sonnet-5-5", tiers)).toBe("claude-sonnet-5-5");
    expect(capModel("claude-sonnet-5-5", "claude-sonnet-5-5", tiers)).toBe("claude-sonnet-5-5");
    expect(capModel("claude-haiku-5-5", "claude-sonnet-5-5", tiers)).toBe("claude-haiku-5-5");
  });
  it("leaves alone when there is no ceiling or no order to compare", () => {
    expect(capModel("claude-opus-5-5", null, tiers)).toBe("claude-opus-5-5");
    expect(capModel("gpt-5", "gpt-4", [])).toBe("gpt-5");
    expect(capModel("mystery", "claude-sonnet-5-5", tiers)).toBe("mystery");
  });
});

describe("effort ceiling", () => {
  it("lowers every wire shape above the cap, keeps the rest", () => {
    expect(capEffort({ output_config: { effort: "xhigh" } }, "medium").output_config.effort).toBe("medium");
    expect(capEffort({ reasoning: { effort: "high" } }, "medium").reasoning.effort).toBe("medium");
    expect(capEffort({ reasoning_effort: "high" }, "medium").reasoning_effort).toBe("medium");
    expect(capEffort({ reasoning_effort: "low" }, "medium").reasoning_effort).toBe("low");
    expect(capEffort({ reasoning_effort: "none" }, "low").reasoning_effort).toBe("none");
    expect(capEffort({ thinking: { type: "enabled", budget_tokens: 30000 } }, "medium").thinking.budget_tokens).toBe(8192);
    expect(capEffort({ thinking: { type: "enabled", budget_tokens: 2000 } }, "medium").thinking.budget_tokens).toBe(2000);
  });
  it("does not invent effort and ignores a bad cap", () => {
    expect(capEffort({ a: 1 }, "low")).toEqual({ a: 1 });
    expect(capEffort({ reasoning_effort: "high" }, "bogus").reasoning_effort).toBe("high");
  });
  it("uses the highest level the model accepts under the ceiling, so rounding never goes above it", () => {
    expect(usableCap("medium", "opencode-go", "qwen4-max")).toBe("low"); // none, low, high, xhigh
    expect(usableCap("medium", "opencode-go", "qwen4-max(xhigh)")).toBe("low");
    expect(usableCap("xhigh", "opencode-go", "kimi-k3.1-pro")).toBe("high"); // low, medium, high, max
    expect(usableCap("medium", "claude", "claude-opus-5-6")).toBe("medium");
    expect(usableCap("medium", "x", "unknown-model")).toBe("medium");
    expect(usableCap(null, "claude", "claude-opus-5-6")).toBe(null);
  });
  it("caps the model suffix and the account default", () => {
    expect(capModelSuffix("gpt-5(xhigh)", "medium")).toBe("gpt-5(medium)");
    expect(capModelSuffix("gpt-5(low)", "medium")).toBe("gpt-5(low)");
    expect(capModelSuffix("gpt-5", "medium")).toBe("gpt-5");
    // Levels above "max" (Codex ultra/persistent) must not slip past a ceiling.
    expect(capEffort({ reasoning: { effort: "disabled" } }, "high", "codex").reasoning.effort).toBe("high");
    expect(capEffort({ reasoning_effort: "disabled" }, "high", "codex").reasoning_effort).toBe("high");
    expect(capEffort({ output_config: { effort: "disabled" } }, "high", "codex").output_config.effort).toBe("high");
    expect(capEffort({ reasoning: { effort: "disabled" } }, "high").reasoning.effort).toBe("disabled");
    for (const level of ["ultra", "persistent"]) {
      expect(capModelSuffix(`gpt-6.3-astra(${level})`, "high")).toBe("gpt-6.3-astra(high)");
      expect(capEffort({ reasoning: { effort: level } }, "high").reasoning.effort).toBe("high");
    }
    expect(minEffort("high", "medium")).toBe("medium");
    expect(minEffort(null, "medium")).toBe(null);
  });
});

describe("settings", () => {
  const r = normalizeRouting({
    perProvider: { claude: { maxModel: "claude-sonnet-5-5", maxEffort: "medium" } },
    perConnection: { a: { maxModel: " claude-opus-5-5 ", maxEffort: "bogus" } },
    providerAlternatives: { codex: ["claude/claude-sonnet-5-5", 3, ""], empty: [] },
  });
  it("connection wins over provider, provider wins over none", () => {
    expect(ceilingFor(r, "a", "claude")).toEqual({ model: "claude-opus-5-5", effort: "medium", source: "connection" });
    expect(ceilingFor(r, "b", "claude").source).toBe("provider");
    expect(ceilingFor(r, "b", "codex")).toEqual({ model: null, effort: null, source: "none" });
  });
  it("has first-install tiers and drops junk alternatives", () => {
    expect(r.modelTiers.claude).toEqual(tiers);
    expect(r.providerAlternatives).toEqual({ codex: ["claude/claude-sonnet-5-5"] });
  });
  it("validates the panel payload", () => {
    const bad = validateRoutingPatch({ perProvider: { claude: { maxEffort: "ultra" } }, modelTiers: [] });
    expect(bad.errors.length).toBe(2);
    const ok = validateRoutingPatch({ balancedProviders: ["*"], modelTiers: { codex: ["a", "b"] } });
    expect(ok.errors).toEqual([]);
    expect(ok.patch.balancedProviders).toEqual(["*"]);
  });
});

describe("summary and balancing", () => {
  it("exposes ceilings per account and provider without secrets", () => {
    const settings = { perProvider: { claude: { maxModel: "claude-sonnet-5-5", maxEffort: "medium" } }, providerAlternatives: { codex: ["claude/x"] } };
    const s = buildSummary({ connections: [{ id: "a", provider: "claude", name: "me@x.com" }, { id: "b", provider: "codex", name: "c" }], settings });
    expect(s.accounts[0].ceiling.source).toBe("provider");
    expect(s.providers.find((p) => p.provider === "codex").alternatives).toEqual(["claude/x"]);
    expect(s.providers.find((p) => p.provider === "claude").ceiling).toEqual({ model: "claude-sonnet-5-5", effort: "medium" });
    expect(JSON.stringify(s)).not.toContain("me@x.com");
  });
  it("spreads by load across accounts with no usage reading", () => {
    const routing = normalizeRouting({});
    const conns = [{ id: "a" }, { id: "b" }, { id: "c" }];
    const load = { a: 2, b: 0, c: 1 };
    expect(pickByUsage(conns, { windows: {}, load: (id) => load[id], routing }).id).toBe("b");
  });
});
