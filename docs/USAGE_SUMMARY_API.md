# GET /api/usage/summary

Per-account usage and load, for external clients (the Orca status bar).

**Auth:** a valid 9router API key (`Authorization: Bearer <key>` or `x-api-key`). The dashboard session and the local CLI token also work. This is the only `/api/usage/*` path that accepts an API key.

**Cost:** Claude usage comes from `open-sse/services/usage/claude.js`; Codex usage comes from `open-sse/services/usage/codex.js`. Both are cached for `usageTtlSec` (default 60 s, editable in /dashboard/routing), so polling every 30–60 s does not hit Anthropic or OpenAI each time.

## Response

```json
{
  "generatedAt": "2026-12-05T12:00:00.000Z",
  "maxUtilization": 75,
  "parameters": {
    "maxUtilization": 75, "limitUtilization": 100, "minAgentsOnHot": 1, "tieBand": 5,
    "unknownUsage": 0, "usageTtlSec": 60, "agentActiveSec": 0,
    "windows": ["5h", "7d"], "criteria": ["usage", "load", "preference"], "balancedProviders": ["claude", "codex"]
  },
  "accounts": [
    {
      "id": "<connectionId>",
      "provider": "claude",
      "label": "Conta B",
      "window5h": { "usedPercent": 20, "resetAt": "2026-12-05T15:00:00.000Z" },
      "window7d": { "usedPercent": 10, "resetAt": "2026-12-10T00:00:00.000Z" },
      "activeAgents": 3,
      "status": "ok",
      "maxUtilization": 75,
      "effective": { "maxUtilization": 75, "limitUtilization": 100, "minAgentsOnHot": 1, "windows": ["5h", "7d"] }
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `label` | Connection name. If it contains `@`, only the first character is kept (`g***`); never the full e-mail. |
| `window5h` / `window7d` | `usedPercent` (0–100, used, not remaining) and `resetAt` (ISO or `null`). `null` when the provider exposes no such window (today Claude and Codex OAuth do). |
| `activeAgents` | Requests in flight on this connection now (higher of the pending counter and the balancer load; with `agentActiveSec` > 0, the peak of the last N seconds). |
| `status` | `limitado`: model lock active or a checked window ≥ `limitUtilization`. `evitado`: highest checked window ≥ the account's ceiling. `ok`: otherwise. No window data counts as `unknownUsage`. |
| `effective` | Numbers actually used for this account: its own override or the global value. |
| `accounts[].maxUtilization` | The account's effective ceiling (same as `effective.maxUtilization`); the Orca bar reads it here. |
| `maxUtilization` / `parameters` | The global rule from `getRoutingSettings()`; every threshold above comes from it, none is hardcoded. |

Inactive connections are omitted. Errors fetching usage for an account yield null windows, never a 5xx.
