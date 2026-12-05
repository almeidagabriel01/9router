# Account routing by usage (Claude and Codex)

For `claude` and `codex` subscription (OAuth) accounts, 9router picks the account itself, by usage and load. No external script.

## The rule

1. Usage of an account = the larger of its 5h and weekly windows (`windows`).
2. Accounts under `maxUtilization` (default 75%) compete. Order: usage (in `tieBand` steps of 5 points), then fewest active agents, then preference.
3. An account at or above `maxUtilization` is skipped, except to keep `minAgentsOnHot` agents (default 1) on it, so it is never emptied.
4. If every account is hot and full, the least used one wins.
5. An API key can be pinned to one account (below). Pinning wins over usage; if the pinned account is rate-limited, the normal fallback takes over.

Other providers keep their usual strategy (fill-first / round-robin). Usage is read from the provider (5 min cache for Claude, 1 min for Codex, stale value used while it refreshes), so selection never hammers the usage endpoints.

## Settings

Stored in the settings JSON under `routing`; read through `getRoutingSettings()` (`src/lib/routingSettings.js`), changes apply within seconds, no restart.

```json
{
  "maxUtilization": 75,
  "minAgentsOnHot": 1,
  "windows": ["5h", "7d"],
  "tieBand": 5,
  "preference": ["<connectionId gapsgames>", "<connectionId Pessoal>", "<connectionId Beyond>"],
  "pinned": { "<apiKeyId>": "<connectionId>" },
  "perConnection": {}
}
```

- **Priority:** `preference` lists connection ids, most preferred first. Empty, or for ids not listed, the connection `priority` field (dashboard order of the provider's connections) is used.
- **Pin a key:** `pinned[apiKeyId] = connectionId`. Remove the entry to go back to balancing. Ids come from the dashboard (keys and connections pages) or `GET /api/keys`.
- `perConnection` (models/effort) is owned by the model-restriction feature; the balancer ignores it.

From code: `updateRoutingSettings({ pinned: { ... } })`.

## Load

`GET /api/accounts/load` with an API key (`Authorization: Bearer <key>` or `x-api-key`). Without a valid key it returns 401, even from localhost.

```json
{ "accounts": [{ "connectionId": "…", "provider": "claude", "name": "…", "activeAgents": 2,
  "utilization": { "5h": 41, "7d": 63, "max": 63 }, "hot": false }] }
```

`activeAgents` = chat requests in flight on that account (a streamed response counts until the stream ends). It is per process and resets on restart. No tokens or e-mails are returned.
