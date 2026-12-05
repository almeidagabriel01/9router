import { extractThinking, stripThinkingSuffix } from "../translator/concerns/thinkingUnified.js";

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
