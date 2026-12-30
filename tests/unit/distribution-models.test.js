import { describe, expect, it } from "vitest";
import {
  capDistributionModel,
  getDistributionModelMapping,
  getDistributionModels,
} from "@/lib/distributionModels.js";
import { normalizeRouting, validateRoutingPatch } from "@/lib/routingSchema.js";

describe("distribution model mapping", () => {
  it("uses installed model families across providers and carries over thinking intent", () => {
    const routing = normalizeRouting({ distribution: true });
    const providers = ["claude", "codex", "github", "custom"];
    const models = getDistributionModels(routing, "claude", "claude-sonnet-5-6(xhigh)", providers);

    expect([...models.keys()]).toEqual(["claude", "codex", "github"]);
    expect(models.get("codex")).toMatch(/^gpt-.*-terra\(xhigh\)$/);
    expect(models.get("github")).toMatch(/^claude-sonnet-.*\(xhigh\)$/);
  });

  it("uses the live catalog and does not infer mapped tiers from non-chat models", () => {
    const routing = normalizeRouting({ distribution: true });
    const live = [
      { id: "claude-haiku-5.5", kind: "embedding" },
      { id: "claude-sonnet-5" },
    ];

    expect(getDistributionModelMapping(routing, "github", live)).toEqual({
      simple: null,
      normal: "claude-sonnet-5",
      hard: null,
    });
  });

  it("uses custom tiers and overrides and honors a disabled provider", () => {
    const { patch, errors } = validateRoutingPatch({
      distributionModels: { internal: { normal: " my/chat " } },
      distributionDisabledProviders: ["github", "github"],
      modelTiers: { custom: ["lite", "steady", "deep"] },
    });
    expect(errors).toEqual([]);

    const routing = normalizeRouting(patch);
    const live = { custom: [{ id: "steady" }, { id: "deep" }] };
    const models = getDistributionModels(routing, "custom", "steady", ["github", "codex", "internal"], live);
    expect([...models.keys()]).toEqual(["codex", "internal"]);
    expect(models.get("internal")).toBe("my/chat");
    expect(getDistributionModelMapping(routing, "custom", live.custom)).toEqual({
      simple: null,
      normal: "steady",
      hard: "deep",
    });
  });

  it("carries the effort suffix through a model ceiling", () => {
    const routing = normalizeRouting({});
    expect(capDistributionModel(routing, "codex", "gpt-6.2-sol(xhigh)", "gpt-6.1-terra"))
      .toBe("gpt-6.1-terra(xhigh)");
    expect(capDistributionModel(routing, "codex", "gpt-6-luna", "gpt-6.1-terra")).toBe("gpt-6-luna");
  });
});
