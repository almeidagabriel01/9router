# GET /api/usage/summary

Per-account usage and load, for external clients (the Orca status bar).

**Auth:** a valid 9router API key (`Authorization: Bearer <key>` or `x-api-key`). The dashboard session and the local CLI token also work. This is the only `/api/usage/*` path that accepts an API key.

**Cost:** Claude usage comes from `open-sse/services/usage/claude.js`, cached 5 min per token, so polling every 30–60 s does not hit Anthropic each time.

## Response

```json
{
  "generatedAt": "2026-12-05T12:00:00.000Z",
  "maxUtilization": 75,
  "accounts": [
    {
      "id": "<connectionId>",
      "provider": "claude",
      "label": "Conta B",
      "window5h": { "usedPercent": 20, "resetAt": "2026-12-05T15:00:00.000Z" },
      "window7d": { "usedPercent": 10, "resetAt": "2026-12-10T00:00:00.000Z" },
      "activeAgents": 3,
      "status": "ok"
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `label` | Connection name. If it contains `@`, only the first character is kept (`g***`); never the full e-mail. |
| `window5h` / `window7d` | `usedPercent` (0–100, used, not remaining) and `resetAt` (ISO or `null`). `null` when the provider exposes no such window (today only Claude OAuth does). |
| `activeAgents` | Requests in flight on this connection now (in-memory pending counter). |
| `status` | `limitado`: model lock active or a checked window at 100%. `evitado`: highest checked window ≥ `maxUtilization`. `ok`: otherwise. |
| `maxUtilization` | From `getRoutingSettings()` (settings id `routing`); falls back to 75 if unavailable. Windows checked come from `routing.windows`. |

Inactive connections are omitted. Errors fetching usage for an account yield null windows, never a 5xx.
