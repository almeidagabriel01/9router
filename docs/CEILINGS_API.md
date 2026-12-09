# Model/effort ceilings, provider alternatives and the Orca read API (contract)

Everything is edited in **/dashboard/routing** (or `PUT /api/settings/routing`) and stored in the settings JSON key `routing`. Nothing is fixed in code: the only defaults are first-install ones in `src/lib/routingSchema.js`.

## Distribution switch

`distribution` (boolean, panel: "Distribuição entre contas e provedores", default `false`).

- **Off** = the original flow, unchanged: usage decides first, only `claude`/`codex` are balanced, no provider alternatives.
- **On**: agents and subagents spread evenly (fewest active agents decides first; a hot account still keeps only `minAgentsOnHot`), any provider listed in `balancedProviders` (or `"*"`) is balanced by load, and `providerAlternatives` apply. Ceilings are always on, in both states.

**Sessions.** With distribution on, each agent is one session: the `x-claude-code-session-id` header (Claude) or `session-id` (Codex). A session counts as one active agent on its account for `sessionActiveSec` seconds after its last request (editable in the panel, default 600, 0 = ignore sessions), even while idle between requests, and it stays on that account until it expires, the account reaches `limitUtilization` or becomes unavailable. A new session goes to the enabled account with the fewest active agents. `activeAgents` in the read API includes these sessions. Requests without a session id keep the in-flight count. Sessions live in memory (per process, lost on restart).

Switching takes effect on the next request; requests already running are not touched.

## Ceiling (teto)

`perProvider[provider]` and `perConnection[connectionId]` accept two new fields:

| Field | Values | Meaning |
|---|---|---|
| `maxModel` | model id string or `null` | Highest model the account/provider may run. |
| `maxEffort` | `low` `medium` `high` `xhigh` or `null` | Highest reasoning effort. |

`perName` = `{ "pessoal claude": { maxModel, maxEffort } }` holds a ceiling by connection name (lower case, no accents or punctuation), valid before the account is connected. Order: the connection's own value, then `perName`, then the provider. The first non-null wins; `null` = no ceiling. Below or at the ceiling the request is untouched; above it, it is lowered to the ceiling.

- **Model order** comes from `modelTiers` = `{ provider: ["haiku", "sonnet", "opus"] }` (substrings, lowest to highest, matched case-insensitively against the model id). A model matching no tier, or a provider with no tiers, is never changed (cannot be compared). First-install default: `claude: ["haiku","sonnet","opus"]`.
- **Effort** is lowered on whatever the client sent: `output_config.effort`, `reasoning.effort`, `reasoning_effort`, `thinking.budget_tokens` (lowered to the budget of the ceiling level) and a `model(level)` suffix. Effort the client did not send is not invented, except the account default effort (`effort`), which is itself capped.
- The model ceiling is applied after the account is chosen and before the model allow-list check.

## Provider alternatives

`providerAlternatives` = `{ "codex": ["claude/claude-sonnet-4-5", ...] }` (ordered `provider/model`). When every account of the requested provider is unavailable (rate limited, locked, none allows the model), the request is retried on the next alternative instead of returning 503. Each alternative still goes through ceilings and balancing. No alternatives = old behavior. A chain never revisits a provider.

## Balancing

`balancedProviders` accepts any provider id, or `"*"` for all. Providers without a usage reader are balanced by load (active agents), then preference. Default stays `["claude","codex"]`.

## Read API for Orca: `GET /api/usage/summary`

Auth: 9router API key (`Authorization: Bearer` or `x-api-key`); otherwise 401. No e-mail, token or key is ever returned. Existing fields are unchanged (see `USAGE_SUMMARY_API.md`); added:

```json
{
  "accounts": [{ "id": "…", "provider": "claude", "label": "…", "activeAgents": 2, "status": "ok",
    "ceiling": { "model": "claude-sonnet-4-5", "effort": "medium", "source": "connection" } }],
  "providers": [{ "provider": "claude", "ceiling": { "model": null, "effort": null }, "accounts": 3, "activeAgents": 5,
    "available": true, "alternatives": ["codex/gpt-5"] }],
  "modelTiers": { "claude": ["haiku", "sonnet", "opus"] },
  "providerAlternatives": {}
}
```

`ceiling.source` is `connection`, `name`, `provider` or `none`. `parameters.distribution` carries the switch. `available` is false when every account of the provider is `limitado`.

## First-install seed (data, not code)

Send once from the logged-in panel session (`PUT /api/settings/routing`); the model ids are the ones in the 9router Claude registry:

```json
{ "distribution": true, "balancedProviders": ["*"],
  "perName": {
    "gapsgames": { "maxModel": "claude-sonnet-5-5", "maxEffort": "medium" },
    "proops": { "maxModel": "claude-sonnet-5-5", "maxEffort": "medium" },
    "pessoal claude": { "maxModel": "claude-sonnet-5-5", "maxEffort": "medium" },
    "beyond": { "maxModel": "claude-opus-5-5", "maxEffort": "medium" } },
  "providerAlternatives": { "codex": ["claude/claude-sonnet-5-5"] } }
```

Not sent by this change: nothing was applied to the running service. ProOps stays deactivated (the ceiling waits for it). Codex and Antigravity have no ceiling until chosen.
