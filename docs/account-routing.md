# Account routing by usage (Claude and Codex)

For `claude` and `codex` subscription (OAuth) accounts, 9router picks the account itself, by usage and load. No external script.

## The rule

1. Usage of an account = the larger of the checked windows (`windows`, global or per account). No reading at all = `unknownUsage`.
2. Accounts under their ceiling (`maxUtilization`, global or per account) compete. Order by `criteria` (default: usage in `tieBand` steps, then fewest active agents, then preference).
3. An account at or above its ceiling is skipped, except to keep `minAgentsOnHot` agents on it (so it is never emptied). At `limitUtilization` it gets nothing.
4. If every account is hot and full, the least used one wins.
5. An API key can be pinned to one account. Pinning wins over usage; if the pinned account is rate-limited, the normal fallback takes over.

Other providers keep their usual strategy (fill-first / round-robin). Usage is cached per connection for `usageTtlSec` (stale value used while it refreshes), so selection never hammers the usage endpoints.

## Settings (nothing is hardcoded)

Stored in the settings table under `routing`; read through `getRoutingSettings()` (`src/lib/routingSettings.js`). Edit them in **/dashboard/routing** or `PUT /api/settings/routing`; the next request uses the new values, no restart. Out-of-range values are rejected with a pt-BR message (400). `PUT {"reset": true}` restores every default. The values below are only the first-install defaults; limits and labels live in `src/lib/routingSchema.js` and come back in `GET` as `_defaults` / `_limits`.

| Key | Default | Limits | Meaning |
|---|---|---|---|
| `maxUtilization` | 75 | 1–100 % | Ceiling: above it the account is avoided. Per-account override. |
| `limitUtilization` | 100 | 1–100 % | Account is "full" (status `limitado`, not even the minimum). Never below the ceiling. |
| `minAgentsOnHot` | 1 | 0–1000 | Agents a hot account keeps. Per-account override. |
| `tieBand` | 5 | 0–100 pts | Usage within this band ties. 0 = no ties. |
| `unknownUsage` | 0 | 0–100 % | Usage assumed with no window data (fallback). |
| `windows` | `["5h","7d"]` | 5h, 7d (≥1) | Windows considered. Per-account override. |
| `balancedProviders` | claude, codex | subset | Providers balanced by usage. |
| `criteria` | usage, load, preference | permutation | Order of the criteria. |
| `preference` | `[]` | connection ids | Tie-break order (drag in the panel); empty = connection `priority`. |
| `usageTtlSec` | 60 | 5–3600 s | Max age of a usage reading (also passed to the Claude usage cache). |
| `usageColdWaitMs` | 2500 | 0–30000 ms | First read waits this long, then routes without it. |
| `configCacheSec` | 2 | 0–60 s | In-memory cache of this rule (saving from the panel clears it at once). |
| `agentActiveSec` | 0 | 0–3600 s | An agent still counts as active this long after its request ends (idle after). 0 = only while the request is open. |
| `agentLeakMin` | 30 | 1–240 min | Safety net: an unreleased reservation expires. |
| `modelRefusalMin` | 30 | 0–1440 min | How long an account is skipped for a model it refused (see below). 0 = ask again on every request. |
| `refreshSec` | 30 | 0–600 s | Panel refresh of the usage. 0 = manual. |
| `pinned` | `{}` | `{apiKeyId: connectionId}` | Pin a key to an account. |
| `perConnection` | `{}` | see below | Per-account overrides. |
| `perProvider` | `{}` | `{provider: {models, effort}}` | Models/effort for accounts without their own. |

`perConnection[id]` = `{ maxUtilization, minAgentsOnHot, windows, models, effort }`; `null`/empty = use the global value. `models` (allow-list, empty = any) and `effort` (low, medium, high, xhigh) fall back to `perProvider[provider]`.

From code: `updateRoutingSettings({ pinned: { ... } })`.

## Model refused by an account

When an account answers that it does not serve the model (for example Copilot's 400 `model_not_supported`), the request goes to the next eligible account. Accounts that are off, ceilings, allowed models and key restrictions still apply. The account is not locked and keeps no error: only that model is skipped on it, for `modelRefusalMin`. If no other account can serve the model, the accounts that refused it are asked again, and the client gets their answer. Other 400s go straight back to the client. Refusals are kept in memory and a restart clears them.

## Load

`GET /api/accounts/load` with an API key (`Authorization: Bearer <key>` or `x-api-key`). Without a valid key it returns 401, even from localhost.

```json
{ "accounts": [{ "connectionId": "…", "provider": "claude", "name": "…", "activeAgents": 2,
  "utilization": { "5h": 41, "7d": 63, "max": 63 }, "hot": false,
  "effective": { "maxUtilization": 75, "minAgentsOnHot": 1, "windows": ["5h","7d"], "limitUtilization": 100 } }] }
```

`activeAgents` = chat requests in flight on that account (a streamed response counts until the stream ends), or the peak seen in the last `agentActiveSec` seconds when that is set. It is per process and resets on restart. No tokens or e-mails are returned: an account named by its e-mail shows as `m***`.
