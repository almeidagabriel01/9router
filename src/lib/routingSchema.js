// Pure (no DB) definition of every routing parameter: default, limits, pt-BR labels.
// Shared by the server (normalize/validate) and the dashboard. The defaults are only the
// first-install values; whatever is saved in the settings table wins.
export const EFFORTS = ["low", "medium", "high", "xhigh"];
export const WINDOW_IDS = ["5h", "7d"];
export const BALANCEABLE_PROVIDERS = ["claude", "codex"]; // the ones with a usage reader
export const CRITERIA = ["usage", "load", "preference"];
export const TASK_CLASSES = ["simple", "normal", "hard"];
export const AUTO_MODEL_DEFAULTS = Object.freeze({
  classifierModel: "claude-haiku-5-5", // empty = text rules only
  classifierTimeoutMs: 2000,
  classes: {
    simple: { model: "claude-haiku-5-5", effort: "medium" },
    normal: { model: "claude-sonnet-5-6", effort: "medium" },
    hard: { model: "claude-opus-5-6", effort: "medium" },
  },
});
export const CLASSIFIER_TIMEOUT = { min: 200, max: 10000 };

// key -> { def, min, max, unit, label, help, perAccount }
export const NUMBER_PARAMS = {
  maxUtilization: { def: 75, min: 1, max: 100, unit: "%", perAccount: true, label: "Teto de uso", help: "Acima disso a conta é evitada enquanto outra estiver abaixo." },
  limitUtilization: { def: 100, min: 1, max: 100, unit: "%", label: "Limite (conta cheia)", help: "A partir daqui a conta é tratada como limitada: não recebe nem o mínimo de agentes." },
  minAgentsOnHot: { def: 1, min: 0, max: 1000, unit: "agentes", perAccount: true, label: "Mínimo de agentes na conta quente", help: "Agentes que uma conta acima do teto mantém para nunca ficar vazia. 0 = esvazia." },
  tieBand: { def: 5, min: 0, max: 100, unit: "pontos", label: "Faixa de empate", help: "Contas com uso dentro desta faixa empatam e passam para o próximo critério. 0 = sem empate." },
  unknownUsage: { def: 0, min: 0, max: 100, unit: "%", label: "Uso assumido sem dado", help: "Uso considerado quando o provedor não informa a janela (ou a leitura falhou)." },
  usageTtlSec: { def: 60, min: 5, max: 3600, unit: "s", label: "Cache do uso", help: "Idade máxima da leitura de uso de cada conta antes de atualizar." },
  usageColdWaitMs: { def: 2500, min: 0, max: 30000, unit: "ms", label: "Espera na primeira leitura", help: "Quanto a primeira requisição espera pelo uso antes de rotear sem ele." },
  configCacheSec: { def: 2, min: 0, max: 60, unit: "s", label: "Cache desta configuração", help: "Quanto tempo a configuração fica em memória. Salvar pelo painel vale na hora." },
  agentActiveSec: { def: 0, min: 0, max: 3600, unit: "s", label: "Agente conta como ativo por", help: "Depois de terminar, um agente ainda conta como ativo por este tempo (ocioso depois). 0 = só enquanto a requisição está aberta." },
  agentLeakMin: { def: 30, min: 1, max: 240, unit: "min", label: "Reserva de agente expira em", help: "Rede de segurança: uma reserva que nunca foi liberada some depois deste tempo." },
  sessionActiveSec: { def: 600, min: 0, max: 86400, unit: "s", label: "Agente (sessão) conta como ativo por", help: "Com a distribuição ligada, cada sessão de agente (Claude: x-claude-code-session-id, Codex: session-id) conta como um agente ativo na conta por este tempo desde o último pedido, mesmo parado entre pedidos, e fica na mesma conta. 0 = não usa sessão." },
  modelRefusalMin: { def: 30, min: 0, max: 1440, unit: "min", label: "Recusa de modelo vale por", help: "Quando uma conta responde que não atende um modelo, o pedido vai para outra conta e esta fica sem receber esse modelo por este tempo. Os outros modelos dela seguem normais. 0 = pergunta de novo a cada pedido." },
  refreshSec: { def: 30, min: 0, max: 600, unit: "s", label: "Atualização do uso no painel", help: "Intervalo com que o painel recarrega o uso das contas. 0 = só manual." },
};

export const ROUTING_DEFAULTS = Object.freeze({
  ...Object.fromEntries(Object.entries(NUMBER_PARAMS).map(([k, p]) => [k, p.def])),
  windows: ["5h", "7d"],
  balancedProviders: [...BALANCEABLE_PROVIDERS],
  criteria: [...CRITERIA],
  preference: [],
  pinned: {},
  perConnection: {},
  autoModel: false, // on: 9router picks model and effort once per agent session (src/sse/services/autoModel.js)
  autoModelConfig: AUTO_MODEL_DEFAULTS,
  drain: false, // with distribution off: one account at a time, preference order, until its limit
  distribution: false, // on: spread agents across enabled providers; off: the original flow
  distributionModels: {}, // provider -> explicit model IDs for each task class
  distributionDisabledProviders: [],
  perProvider: {},
  perName: {}, // normalized connection name -> { maxModel, maxEffort }; holds a ceiling for an account not connected yet
  modelTiers: { claude: ["haiku", "sonnet", "opus"] }, // provider -> name fragments, lowest to highest
  providerAlternatives: {}, // provider -> ["provider/model", ...] tried when the provider has no account left
});

const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const strings = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()) : []);
const clamp = (v, d, min, max) => { const n = Number(v); return v !== null && v !== "" && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
// lower case, no accents or punctuation: "Pessoal Claude" == "pessoal-claude"
export const normName = (n) => String(n ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const mapOfLists = (m) => Object.fromEntries(Object.entries(obj(m)).map(([k, v]) => [k, strings(v)]).filter(([k, v]) => k && v.length));
const pick = (a, allowed) => [...new Set(strings(a).filter((x) => allowed.includes(x)))];

function normPolicy(c, perAccount) {
  const x = obj(c);
  const out = {
    models: strings(x.models),
    effort: EFFORTS.includes(x.effort) ? x.effort : null,
    maxModel: typeof x.maxModel === "string" && x.maxModel.trim() ? x.maxModel.trim() : null,
    maxEffort: EFFORTS.includes(x.maxEffort) ? x.maxEffort : null,
  };
  if (perAccount) {
    for (const k of ["maxUtilization", "minAgentsOnHot"]) {
      const p = NUMBER_PARAMS[k];
      out[k] = x[k] === null || x[k] === undefined || x[k] === "" ? null : clamp(x[k], null, p.min, p.max);
    }
    const w = pick(x.windows, WINDOW_IDS);
    out.windows = w.length ? w : null;
  }
  return out;
}

const modelName = (v) => (typeof v === "string" ? v.trim().slice(0, 200) : "");
const normalizeDistributionModels = (raw) => Object.fromEntries(
  Object.entries(obj(raw)).flatMap(([provider, config]) => {
    const models = TASK_CLASSES.flatMap((tier) => {
      const model = modelName(obj(config)[tier]);
      return model ? [[tier, model]] : [];
    });
    return provider.trim() && models.length ? [[provider.trim(), Object.fromEntries(models)]] : [];
  }),
);
export function normalizeAutoModel(raw) {
  const r = obj(raw);
  const d = AUTO_MODEL_DEFAULTS;
  return {
    classifierModel: typeof r.classifierModel === "string" ? modelName(r.classifierModel) : d.classifierModel,
    classifierTimeoutMs: clamp(r.classifierTimeoutMs, d.classifierTimeoutMs, CLASSIFIER_TIMEOUT.min, CLASSIFIER_TIMEOUT.max),
    classes: Object.fromEntries(TASK_CLASSES.map((k) => {
      const c = obj(obj(r.classes)[k]);
      return [k, { model: modelName(c.model) || d.classes[k].model, effort: EFFORTS.includes(c.effort) ? c.effort : d.classes[k].effort }];
    })),
  };
}

// Tolerant read: anything invalid falls back to the default, numbers are clamped.
export function normalizeRouting(raw) {
  const r = obj(raw);
  const out = {};
  for (const [k, p] of Object.entries(NUMBER_PARAMS)) out[k] = clamp(r[k], p.def, p.min, p.max);
  if (out.limitUtilization < out.maxUtilization) out.limitUtilization = out.maxUtilization;
  const w = pick(r.windows, WINDOW_IDS);
  out.windows = w.length ? w : [...ROUTING_DEFAULTS.windows];
  out.balancedProviders = Array.isArray(r.balancedProviders) ? [...new Set(strings(r.balancedProviders))] : [...BALANCEABLE_PROVIDERS];
  const cr = pick(r.criteria, CRITERIA);
  out.criteria = [...cr, ...CRITERIA.filter((c) => !cr.includes(c))];
  out.preference = strings(r.preference);
  out.pinned = Object.fromEntries(Object.entries(obj(r.pinned)).filter(([k, v]) => k && typeof v === "string" && v));
  out.perConnection = Object.fromEntries(Object.entries(obj(r.perConnection)).map(([id, c]) => [id, normPolicy(c, true)]));
  out.perProvider = Object.fromEntries(Object.entries(obj(r.perProvider)).map(([id, c]) => [id, normPolicy(c, false)]));
  out.distribution = r.distribution === true;
  out.distributionModels = normalizeDistributionModels(r.distributionModels);
  out.distributionDisabledProviders = [...new Set(strings(r.distributionDisabledProviders))];
  out.drain = r.drain === true && !out.distribution;
  out.autoModel = r.autoModel === true;
  out.autoModelConfig = normalizeAutoModel(r.autoModelConfig);
  out.perName = Object.fromEntries(Object.entries(obj(r.perName)).map(([n, c]) => [normName(n), normPolicy(c, false)]).filter(([n]) => n));
  out.modelTiers = "modelTiers" in r ? mapOfLists(r.modelTiers) : structuredClone(ROUTING_DEFAULTS.modelTiers);
  out.providerAlternatives = mapOfLists(r.providerAlternatives);
  return out;
}

// Strict check of a PUT body: returns { patch, errors } with pt-BR messages (nothing is clamped silently).
export function validateRoutingPatch(body) {
  const errors = [];
  const patch = {};
  const num = (label, v, p) => {
    const n = Number(v);
    if (v === "" || v === null || !Number.isFinite(n)) { errors.push(`${label}: informe um número.`); return undefined; }
    if (n < p.min || n > p.max) { errors.push(`${label}: use um valor entre ${p.min} e ${p.max} ${p.unit}.`); return undefined; }
    return n;
  };
  for (const [k, p] of Object.entries(NUMBER_PARAMS)) {
    if (!(k in body)) continue;
    const n = num(p.label, body[k], p);
    if (n !== undefined) patch[k] = n;
  }
  const checkList = (key, label, allowed) => {
    if (!(key in body)) return;
    const list = pick(body[key], allowed);
    if (!Array.isArray(body[key]) || list.length !== strings(body[key]).length) errors.push(`${label}: valores aceitos: ${allowed.join(", ")}.`);
    else patch[key] = list;
  };
  checkList("windows", "Janelas", WINDOW_IDS);
  if (Array.isArray(patch.windows) && !patch.windows.length) { errors.push("Janelas: marque pelo menos uma."); delete patch.windows; }
  for (const [key, label] of [["distribution", "Distribuição"], ["drain", "Uma conta por vez"], ["autoModel", "Modelo automático"]]) {
    if (!(key in body)) continue;
    if (typeof body[key] !== "boolean") errors.push(`${label}: use ligado ou desligado.`);
    else patch[key] = body[key];
  }
  if ("distributionDisabledProviders" in body) {
    const disabled = body.distributionDisabledProviders;
    if (!Array.isArray(disabled) || strings(disabled).length !== disabled.length) errors.push("Participação na distribuição: informe uma lista de provedores.");
    else patch.distributionDisabledProviders = [...new Set(strings(disabled))];
  }
  if ("distributionModels" in body) {
    const mappings = body.distributionModels;
    if (obj(mappings) !== mappings || Object.entries(mappings).some(([provider, config]) =>
      !provider.trim() || obj(config) !== config || Object.entries(config).some(([tier, value]) =>
        !TASK_CLASSES.includes(tier) || typeof value !== "string" || value.trim().length > 200))) {
      errors.push("Mapeamentos da distribuição: informe o ID do modelo para cada categoria.");
    } else patch.distributionModels = normalizeDistributionModels(mappings);
  }
  if ("autoModelConfig" in body) {
    const c = body.autoModelConfig;
    const t = Number(c?.classifierTimeoutMs);
    if (!c || typeof c !== "object" || Array.isArray(c)) errors.push("Modelo automático: formato inválido.");
    else if (!(t >= CLASSIFIER_TIMEOUT.min && t <= CLASSIFIER_TIMEOUT.max)) errors.push(`Tempo do classificador: use um valor entre ${CLASSIFIER_TIMEOUT.min} e ${CLASSIFIER_TIMEOUT.max} ms.`);
    else if (TASK_CLASSES.some((k) => !modelName(c.classes?.[k]?.model) || !EFFORTS.includes(c.classes?.[k]?.effort))) errors.push(`Modelo automático: informe modelo e esforço (${EFFORTS.join(", ")}) de cada classe.`);
    else patch.autoModelConfig = normalizeAutoModel(c);
  }
  if ("balancedProviders" in body) {
    if (!Array.isArray(body.balancedProviders)) errors.push("Provedores balanceados: envie uma lista (use \"*\" para todos).");
    else patch.balancedProviders = [...new Set(strings(body.balancedProviders))];
  }
  for (const key of ["modelTiers", "providerAlternatives"]) {
    if (!(key in body)) continue;
    if (!body[key] || typeof body[key] !== "object" || Array.isArray(body[key])) errors.push(`${key}: formato inválido.`);
    else patch[key] = mapOfLists(body[key]);
  }
  if ("criteria" in body) {
    const c = strings(body.criteria);
    if (c.length !== CRITERIA.length || CRITERIA.some((x) => !c.includes(x))) errors.push(`Ordem dos critérios: use ${CRITERIA.join(", ")} sem repetir.`);
    else patch.criteria = c;
  }
  if ("preference" in body) patch.preference = strings(body.preference);
  if ("pinned" in body) {
    if (!obj(body.pinned) || Array.isArray(body.pinned)) errors.push("Chaves fixadas: formato inválido.");
    else patch.pinned = Object.fromEntries(Object.entries(body.pinned).filter(([k, v]) => k && typeof v === "string" && v));
  }
  const policies = (key, perAccount) => {
    if (!(key in body)) return;
    if (!body[key] || typeof body[key] !== "object" || Array.isArray(body[key])) { errors.push(`${key}: formato inválido.`); return; }
    patch[key] = {};
    for (const [id, c] of Object.entries(body[key])) {
      if (!c || typeof c !== "object") continue;
      if (c.effort && !EFFORTS.includes(c.effort)) errors.push(`Esforço de ${id}: use ${EFFORTS.join(", ")}.`);
      if (c.maxEffort && !EFFORTS.includes(c.maxEffort)) errors.push(`Esforço máximo de ${id}: use ${EFFORTS.join(", ")}.`);
      const entry = {
        models: strings(c.models),
        effort: EFFORTS.includes(c.effort) ? c.effort : null,
        maxModel: typeof c.maxModel === "string" && c.maxModel.trim() ? c.maxModel.trim() : null,
        maxEffort: EFFORTS.includes(c.maxEffort) ? c.maxEffort : null,
      };
      if (perAccount) {
        for (const k of ["maxUtilization", "minAgentsOnHot"]) {
          if (c[k] === null || c[k] === undefined || c[k] === "") { entry[k] = null; continue; }
          const n = num(`${NUMBER_PARAMS[k].label} (${id.slice(0, 8)})`, c[k], NUMBER_PARAMS[k]);
          entry[k] = n === undefined ? null : n;
        }
        if (c.windows === null || c.windows === undefined) entry.windows = null;
        else {
          const w = pick(c.windows, WINDOW_IDS);
          entry.windows = w.length ? w : null;
        }
      }
      patch[key][id] = entry;
    }
  };
  policies("perConnection", true);
  policies("perProvider", false);
  policies("perName", false);
  if (patch.perName) patch.perName = Object.fromEntries(Object.entries(patch.perName).map(([n, c]) => [normName(n), c]).filter(([n]) => n));
  const mx = patch.maxUtilization, lm = patch.limitUtilization;
  if (mx !== undefined && lm !== undefined && mx > lm) errors.push("Teto de uso não pode passar do limite (conta cheia).");
  return { patch, errors };
}

// Effective numbers for one connection: its own override, else the global value.
export function effectiveFor(routing, connectionId) {
  const o = routing.perConnection?.[connectionId] || {};
  const maxUtilization = o.maxUtilization ?? routing.maxUtilization;
  return {
    maxUtilization,
    minAgentsOnHot: o.minAgentsOnHot ?? routing.minAgentsOnHot,
    windows: o.windows?.length ? o.windows : routing.windows,
    limitUtilization: Math.max(routing.limitUtilization, maxUtilization),
  };
}

// Allowed models / default effort for a connection: its own, else its provider's.
// Ceilings: connection id, then connection name (perName), then provider.
export function policyFor(routing, connectionId, provider, name = null) {
  const c = { ...(routing.perName?.[normName(name)] || {}), ...Object.fromEntries(Object.entries(routing.perConnection?.[connectionId] || {}).filter(([, v]) => v !== null && !(Array.isArray(v) && !v.length))) };
  const p = routing.perProvider?.[provider] || {};
  return {
    models: c.models?.length ? c.models : p.models || [],
    effort: c.effort || p.effort || null,
    maxModel: c.maxModel || p.maxModel || null,
    maxEffort: c.maxEffort || p.maxEffort || null,
  };
}

// Where the effective ceiling comes from, for the panel and the read API.
export function ceilingFor(routing, connectionId, provider, name = null) {
  const c = { ...(routing.perName?.[normName(name)] || {}), ...Object.fromEntries(Object.entries(routing.perConnection?.[connectionId] || {}).filter(([, v]) => v !== null)) };
  const p = routing.perProvider?.[provider] || {};
  const { maxModel, maxEffort } = policyFor(routing, connectionId, provider, name);
  const source = connectionId && (routing.perConnection?.[connectionId]?.maxModel || routing.perConnection?.[connectionId]?.maxEffort) ? "connection" : c.maxModel || c.maxEffort ? "name" : p.maxModel || p.maxEffort ? "provider" : "none";
  return { model: maxModel, effort: maxEffort, source };
}
