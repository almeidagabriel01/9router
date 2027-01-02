import { stripThinkingSuffix } from "open-sse/translator/concerns/thinkingUnified.js";

// Models an account said it does not serve. Kept apart from modelLock_* on purpose: the account
// is healthy, so it must not show as limited or broken. Stores when it happened, so a new
// routing.modelRefusalMin applies to what is already stored.
// ponytail: in memory, a restart costs one repeated refusal per account and model; move to the DB if that matters.
const MAX_ENTRIES = 5000;
const refusals = (globalThis.__9rModelRefusals ||= new Map());
const keyOf = (connectionId, model) => `${connectionId}|${stripThinkingSuffix(model)}`;

export function noteModelRefusal(connectionId, model) {
  refusals.set(keyOf(connectionId, model), Date.now());
  if (refusals.size > MAX_ENTRIES) refusals.delete(refusals.keys().next().value);
}

export const clearModelRefusal = (connectionId, model) => refusals.delete(keyOf(connectionId, model));
export const clearModelRefusals = () => refusals.clear();

export function isModelRefused(connectionId, model, routing) {
  const at = refusals.get(keyOf(connectionId, model));
  return at !== undefined && Date.now() - at < routing.modelRefusalMin * 60_000;
}
