# Routing rule panel and per-account model/effort

Dashboard page: **Routing Rule** (`/dashboard/routing`). API: `GET`/`PUT /api/settings/routing`
(under `/api/settings`, so it needs a dashboard login like the rest of the panel).

The rule lives in the settings JSON under the key `routing` and is read through
`getRoutingSettings()` (`src/lib/routingSettings.js`). Saving takes effect on the next request, no
restart. Nothing is hardcoded: every number comes from this object; defaults, limits and pt-BR labels
are in `src/lib/routingSchema.js`. The full parameter table is in `docs/account-routing.md`.

The panel (pt-BR) edits all of it: global numbers with a "Restaurar padrão" per field and
"Restaurar tudo ao padrão", windows, balanced providers, criteria order and account preference
(drag or Subir/Descer), pinned keys, per-account overrides (ceiling, minimum agents, windows, models,
effort, with the live status/usage of the account) and per-provider model/effort. Invalid values are
blocked in the form and rejected by the API (400, pt-BR message). Choosing the account is done by
`src/sse/services/auth.js`; this page only writes the numbers.

## Model and effort per account

What already existed: provider-wide thinking override (`providerThinking`), model aliases and
combos. None of them was per account, so two additions:

- **Allowed models** (`perConnection[id].models`, empty = any). In `src/sse/handlers/chat.js`,
  after an account is picked, a model outside its list excludes that account and the loop moves
  to the next one. If no account allows it the client gets 404 `No account allows model ...`.
  Matching ignores case, a `provider/` prefix and a `(thinking)` suffix
  (`open-sse/services/accountPolicy.js`).
- **Default effort** (`perConnection[id].effort`, else `perProvider[provider].effort`: low, medium, high, xhigh, or null). Applied in
  `chatCore` only when the client sent no effort/thinking, written in the client's wire shape:
  Claude Messages -> `output_config.effort`; Responses -> `reasoning.effort`; Chat ->
  `reasoning_effort`, which the translators turn into Claude `thinking` (budget) or Codex
  `reasoning.effort`. A client effort always wins; the account effort beats the provider-wide one.

Tests: `tests/unit/account-model-effort.test.js` mocks the upstream (undici fetch) and checks
the body sent to Codex and Claude carries the account effort, and that a client effort is kept.
