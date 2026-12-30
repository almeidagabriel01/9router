import { extractThinking, stripThinkingSuffix, parseSuffix } from "../translator/concerns/thinkingUnified.js";
import { CODEX_PERSISTENT } from "../providers/registry/codex.js";
import { getThinkingLevels } from "../providers/thinkingLevels.js";
import { effortToBudget } from "../translator/concerns/thinking.js";

export const ACCOUNT_EFFORTS = ["low", "medium", "high", "xhigh"];

const norm = (m) => stripThinkingSuffix(String(m ?? "")).trim().toLowerCase();

// Per-account model allow-list (routing.perConnection[id].models). Empty/absent = any model.
// `names` are the ids the request is known by (resolved model, requested alias, provider/model).
export function isModelAllowed(accountCfg, ...names) {
  const allowed = Array.isArray(accountCfg?.models) ? accountCfg.models.map(norm).filter(Boolean) : [];
  if (!allowed.length) return true;
  return names.some((n) => {
    const v = norm(n);
    return v && (allowed.includes(v) || allowed.includes(v.split("/").slice(1).join("/")));
  });
}

// Account default effort, applied only when the client sent no thinking/effort of its own.
// Written in the shape of the client's wire format so every path (passthrough or translated)
// reads it: Claude → output_config.effort, Responses → reasoning.effort, else reasoning_effort.
export function applyAccountEffort(body, effort, sourceFormat) {
  if (!ACCOUNT_EFFORTS.includes(effort) || extractThinking(body)) return body;
  if (sourceFormat === "claude") return { ...body, output_config: { ...body.output_config, effort } };
  if (sourceFormat === "openai-responses") return { ...body, reasoning: { ...body.reasoning, effort } };
  return { ...body, reasoning_effort: effort };
}

// ---- ceilings (routing.perConnection/perProvider maxModel + maxEffort) ----
// "ultra" and Codex "persistent" rank above "max": every ceiling must lower them.
const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
const rankOf = (e) => EFFORT_ORDER.indexOf(String(e ?? "").toLowerCase());

// Lower one effort string to the cap; none/off/auto/unknown values are left alone.
const lowered = (value, cap) => (rankOf(value) > rankOf(cap) ? cap : value);

// The translator rounds an effort the model does not offer, sometimes upwards. Capping to the
// highest offered level under the ceiling avoids that. No such level (or no list): the ceiling itself.
export function usableCap(maxEffort, provider, model) {
  if (rankOf(maxEffort) < 0) return maxEffort;
  const levels = (getThinkingLevels(provider, stripThinkingSuffix(model)) || []).filter((l) => rankOf(l) >= 0 && rankOf(l) <= rankOf(maxEffort));
  return levels.sort((a, b) => rankOf(b) - rankOf(a))[0] || maxEffort;
}

// Position of `model` among the provider's tiers (lowest to highest), or -1 if it matches none.
export function tierRank(tiers, model) {
  const m = norm(model);
  return (tiers || []).findIndex((t) => t && m.includes(String(t).toLowerCase()));
}

// Model ceiling: returns the ceiling model when `model` ranks above it, else `model` unchanged.
// A model or ceiling outside the tiers cannot be compared, so it is left alone.
export function capModel(model, maxModel, tiers) {
  if (!maxModel) return model;
  const cap = tierRank(tiers, maxModel), cur = tierRank(tiers, model);
  return cap >= 0 && cur > cap ? maxModel : model;
}

// Effort ceiling on what the client sent (any wire shape) and on a `model(level)` suffix.
// Codex writes "persistent" as effort "disabled" on the wire.
export function capEffort(body, maxEffort, provider = null) {
  if (rankOf(maxEffort) < 0 || !body || typeof body !== "object") return body;
  const next = { ...body };
  const cap = (e) => (provider === "codex" && e === CODEX_PERSISTENT.wireEffort ? maxEffort : lowered(e, maxEffort));
  const oc = body.output_config?.effort;
  if (typeof oc === "string") next.output_config = { ...body.output_config, effort: cap(oc) };
  const re = body.reasoning?.effort;
  if (typeof re === "string") next.reasoning = { ...body.reasoning, effort: cap(re) };
  if (typeof body.reasoning_effort === "string") next.reasoning_effort = cap(body.reasoning_effort);
  const budget = Number(body.thinking?.budget_tokens);
  const maxBudget = effortToBudget(maxEffort);
  if (Number.isFinite(budget) && maxBudget && budget > maxBudget) next.thinking = { ...body.thinking, budget_tokens: maxBudget };
  return next;
}

// Same ceiling for the thinking suffix of a model id: "gpt-5(xhigh)" -> "gpt-5(high)".
export function capModelSuffix(model, maxEffort) {
  const { cleanModel, override } = parseSuffix(model);
  if (!override || rankOf(maxEffort) < 0) return model;
  if (override.mode === "level" && rankOf(override.level) > rankOf(maxEffort)) return `${cleanModel}(${maxEffort})`;
  const maxBudget = effortToBudget(maxEffort);
  if (override.mode === "budget" && maxBudget && override.budget > maxBudget) return `${cleanModel}(${maxBudget})`;
  return model;
}

// Lower the account default effort to the ceiling too.
export const minEffort = (effort, maxEffort) => (rankOf(maxEffort) < 0 || !effort ? effort : lowered(effort, maxEffort));
