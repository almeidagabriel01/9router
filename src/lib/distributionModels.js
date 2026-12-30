import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { modelKind, modelQuotaFamily, normalizeModelId } from "open-sse/providers/models/schema.js";
import { resolveProviderAlias } from "open-sse/services/model.js";
import { tierRank } from "open-sse/services/accountPolicy.js";
import { parseSuffix } from "open-sse/translator/concerns/thinkingUnified.js";
import { TASK_CLASSES } from "./routingSchema.js";

// Classify models with a known family regardless of who serves them. Other families
// can take part through explicit mappings or an exact model present in their catalog.
const MODEL_FAMILIES = [
  ["simple", /(?:^|[./])claude-haiku-/],
  ["normal", /(?:^|[./])claude-sonnet-/],
  ["hard", /(?:^|[./])claude-opus-/],
  ["hard", /(?:^|[./])claude-fable-/],
  ["simple", /(?:^|\/)gpt-\d+(?:\.\d+)?-(?:luna|mini)(?=$|[-\[])/],
  ["normal", /(?:^|\/)gpt-\d+(?:\.\d+)?-terra(?=$|[-\[])/],
  ["hard", /(?:^|\/)gpt-\d+(?:\.\d+)?-astra(?=$|[-\[])/],
  ["hard", /(?:^|\/)gpt-\d+(?:\.\d+)?-sol(?=$|[-\[])/],
  ["normal", /(?:^|\/)gpt-\d+(?:\.\d+)?(?:-codex)?$/],
  ["simple", /(?:^|\/)gemini-\d+(?:\.\d+)?-flash-lite(?:$|-)/],
  ["normal", /(?:^|\/)gemini-\d+(?:\.\d+)?-flash(?!-lite)(?:$|-)/],
  ["hard", /(?:^|\/)gemini-\d+(?:\.\d+)?-pro(?:$|-)/],
];

const versionOrder = new Intl.Collator("en", { numeric: true });
const baseModel = (id) => parseSuffix(id).cleanModel;
const familyOf = (id) => MODEL_FAMILIES.findIndex(([, pattern]) => pattern.test(baseModel(id)?.toLowerCase() || ""));
const modelKey = (id) => {
  const base = baseModel(id)?.toLowerCase();
  return base?.includes("claude-") ? normalizeModelId(base) : base;
};
const sameModel = (a, b) => modelKey(a) === modelKey(b);
const entryFor = (catalog, id) => catalog.find((model) => sameModel(model.id, id));

function fullCatalog(provider, liveModels) {
  return liveModels?.length ? liveModels : getModelsByProviderId(resolveProviderAlias(provider));
}

export function getDistributionCatalog(provider, liveModels) {
  return fullCatalog(provider, liveModels).filter((model) => model.id && modelKind(model) === "llm");
}

function inferredTier(routing, provider, model) {
  const tiers = routing.modelTiers?.[provider];
  // A three-entry order defines the same lowest-to-highest scale as the pool.
  const rank = tiers?.length === TASK_CLASSES.length ? tierRank(tiers, model) : -1;
  return TASK_CLASSES[rank] || MODEL_FAMILIES[familyOf(model)]?.[0] || null;
}

function overrideFor(routing, provider, tier, liveModels) {
  const model = routing.distributionModels?.[provider]?.[tier];
  if (!model) return null;
  const entry = entryFor(fullCatalog(provider, liveModels), model) || entryFor(getModelsByProviderId(provider), model);
  return !entry || modelKind(entry) === "llm" ? model : null;
}

export function getDistributionModelMapping(routing, provider, liveModels) {
  const catalog = getDistributionCatalog(provider, liveModels).filter((model) =>
    !model.upstreamModelId && modelQuotaFamily(model) === "normal" && !/(?:\[[^\]]+\]|-review|-fast)$/.test(model.id),
  );
  const candidates = catalog
    .map(({ id }) => ({ id, family: familyOf(id), tier: inferredTier(routing, provider, id) }))
    .filter(({ tier }) => tier)
    .sort((a, b) => a.family - b.family || versionOrder.compare(b.id, a.id));
  return Object.fromEntries(TASK_CLASSES.map((tier) => [
    tier,
    overrideFor(routing, provider, tier, liveModels) ??
      candidates.find((candidate) => candidate.tier === tier)?.id ?? null,
  ]));
}

function requestedTier(routing, provider, model) {
  const explicit = TASK_CLASSES.find((tier) => sameModel(routing.distributionModels?.[provider]?.[tier], model));
  return explicit || inferredTier(routing, provider, model);
}

function withThinkingSuffix(from, to) {
  const parsed = parseSuffix(from);
  return parsed.override && !parseSuffix(to).override ? to + from.slice(parsed.cleanModel.length) : to;
}

export function getDistributionModels(routing, sourceProvider, sourceModel, providerIds, liveModels = {}) {
  const origin = resolveProviderAlias(sourceProvider);
  const tier = requestedTier(routing, origin, sourceModel);
  const disabled = new Set((routing.distributionDisabledProviders || []).map(resolveProviderAlias));
  const results = new Map();
  for (const id of providerIds) {
    const provider = resolveProviderAlias(id);
    if (disabled.has(provider)) continue;
    if (provider === origin) {
      results.set(provider, sourceModel);
      continue;
    }
    const catalog = getDistributionCatalog(provider, liveModels[provider]);
    const exact = entryFor(catalog, sourceModel)?.id;
    const mapped = tier && getDistributionModelMapping(routing, provider, liveModels[provider])[tier];
    const target = overrideFor(routing, provider, tier, liveModels[provider]) || exact || mapped;
    if (target) results.set(provider, withThinkingSuffix(sourceModel, target));
  }
  return results;
}

export function capDistributionModel(routing, provider, model, maxModel) {
  if (!maxModel || sameModel(model, maxModel)) return model;

  const tiers = routing.modelTiers?.[provider];
  const requested = tierRank(tiers, model);
  const ceiling = tierRank(tiers, maxModel);
  if (requested >= 0 && ceiling >= 0) {
    return requested > ceiling ? withThinkingSuffix(model, maxModel) : model;
  }

  const requestTier = TASK_CLASSES.indexOf(requestedTier(routing, provider, model));
  const ceilingTier = TASK_CLASSES.indexOf(requestedTier(routing, provider, maxModel));
  return requestTier < 0 || ceilingTier < 0 || requestTier > ceilingTier
    ? withThinkingSuffix(model, maxModel)
    : model;
}
