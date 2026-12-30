# Orca API

All routes need a 9router API key in `Authorization: Bearer <key>`, also from localhost.
A key restricted to some models gets 403. No response carries tokens or emails.

| Route | Body | Result |
| --- | --- | --- |
| `GET /api/orca/status` | | status |
| `PATCH /api/orca/settings` | `{"autoModel"?: boolean, "strategy"?: "spread" \| "drain"}` | status |
| `PATCH /api/orca/accounts/{id}` | `{"active": boolean}` | status |

```json
{"version":1,"autoModel":false,"strategy":"drain","accounts":[
  {"id":"…","provider":"claude","name":"…","active":true,"usage5h":12,"usage7d":40,
   "resets5h":"2026-01-01T05:00:00.000Z","resets7d":"2026-01-05T00:00:00.000Z",
   "agents":[{"sessionId":"…","model":"claude-sonnet-5-6","effort":"medium","since":"2026-01-01T00:00:00.000Z"}]}]}
```

- `provider`: `claude`, `codex`, `antigravity` or `github`. Other providers are not listed.
- `usage5h`, `usage7d`: percent used, or `null` when there is no reading (only Claude and Codex have one). A reading whose window has already reset, or that could not be refreshed for a long time, is `null` too.
- `resets5h`, `resets7d`: when each window resets, or `null` when the provider does not say or the last known time has passed.
- `PATCH /api/orca/accounts/{id}` with `{"active": false}` on the provider's last active account answers
  409 `{"error":"last_active_account"}` and changes nothing.
- `spread` is the panel's distribution switch. `drain` uses the first account by preference until its limit, then the next.
  `drain` is reported only after it was chosen, here or on the panel. With both switches off the router keeps its original
  usage-based pick and reports `spread`, the closer of the two values; `PATCH {"strategy":"spread"}` turns real distribution on.
- `agents`: agents seen on the account within the session window (Claude Code and Codex send a session id).
  Subagents share the `sessionId` of their session and appear as separate entries. The list is in memory and empties on restart.

## Automatic model mode

Set on the panel's Routing Rule page. On, each agent session gets a model and effort on its first request with tools,
from its task text (classifier model, else text rules), and keeps them. Account ceilings still apply.
A model id without a provider replaces only Claude requests; write `provider/model` to move other clients too.
Sessions already under way when the mode is switched on keep the model their client asked for.
A choice is kept even if the panel changes later; turning the mode off clears all choices.
A choice that no account's allow-list accepts is dropped and the client's model is used.
A request for a combo name is only moved when the class model is written as `provider/model`.
The classifier sees the first 4000 characters of the task, on the session's own provider (and pinned account) when the model has no provider.
