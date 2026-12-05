"use client";

import { useState, useEffect } from "react";
import { Card, Button } from "@/shared/components";

const EFFORTS = ["low", "medium", "high", "xhigh"];
const WINDOWS = ["5h", "7d"];
const field = "px-2 py-1 rounded-md border border-border-subtle bg-surface text-sm";

export default function RoutingClient() {
  const [r, setR] = useState(null);
  const [keys, setKeys] = useState([]);
  const [conns, setConns] = useState([]);
  const [status, setStatus] = useState("");

  useEffect(() => {
    (async () => {
      const [rt, k, c] = await Promise.all([
        fetch("/api/settings/routing").then((x) => x.json()),
        fetch("/api/keys").then((x) => x.json()),
        fetch("/api/providers").then((x) => x.json()),
      ]);
      setR(rt);
      setKeys(k.keys || []);
      setConns(c.connections || []);
    })().catch((e) => setStatus(`Load failed: ${e.message}`));
  }, []);

  if (!r) return <div className="text-sm text-text-muted">{status || "Loading..."}</div>;

  const set = (patch) => setR((p) => ({ ...p, ...patch }));
  const label = (c) => `${c.name || c.email || c.id} (${c.provider})`;
  const cfg = (id) => r.perConnection[id] || { models: [], effort: null };
  const setCfg = (id, patch) => set({ perConnection: { ...r.perConnection, [id]: { ...cfg(id), ...patch } } });
  const order = [...r.preference.filter((id) => conns.some((c) => c.id === id)), ...conns.map((c) => c.id).filter((id) => !r.preference.includes(id))];
  const move = (i, d) => {
    const next = [...order];
    const j = i + d;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j], next[i]];
    set({ preference: next });
  };

  const save = async () => {
    setStatus("Saving...");
    const res = await fetch("/api/settings/routing", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(r) });
    const data = await res.json();
    if (res.ok) { setR(data); setStatus("Saved. Applies to the next request, no restart."); }
    else setStatus(data.error || "Save failed");
  };

  return (
    <div className="flex flex-col gap-6 max-w-4xl">
      <Card title="Usage rule" subtitle="An account above the limit is avoided while another stays under it.">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-sm">
          <label className="flex flex-col gap-1">Limit (% of busiest window)
            <input type="number" min="1" max="100" className={field} value={r.maxUtilization} onChange={(e) => set({ maxUtilization: Number(e.target.value) })} />
          </label>
          <label className="flex flex-col gap-1">Minimum agents kept on a hot account
            <input type="number" min="0" className={field} value={r.minAgentsOnHot} onChange={(e) => set({ minAgentsOnHot: Number(e.target.value) })} />
          </label>
          <div className="flex flex-col gap-1">Windows
            <div className="flex gap-3 pt-1">
              {WINDOWS.map((w) => (
                <label key={w} className="flex items-center gap-1">
                  <input type="checkbox" checked={r.windows.includes(w)} onChange={(e) => set({ windows: e.target.checked ? [...r.windows, w] : r.windows.filter((x) => x !== w) })} />
                  {w}
                </label>
              ))}
            </div>
          </div>
        </div>
      </Card>

      <Card title="Account preference" subtitle="Tie-break order, most preferred first. Untouched = each connection's own priority.">
        <ol className="flex flex-col gap-1 text-sm">
          {order.map((id, i) => {
            const c = conns.find((x) => x.id === id);
            return (
              <li key={id} className="flex items-center gap-2">
                <span className="w-6 text-text-muted">{i + 1}</span>
                <span className="flex-1">{label(c)}</span>
                <Button size="sm" variant="ghost" onClick={() => move(i, -1)}>Up</Button>
                <Button size="sm" variant="ghost" onClick={() => move(i, 1)}>Down</Button>
              </li>
            );
          })}
        </ol>
        {r.preference.length > 0 && <Button size="sm" variant="ghost" className="mt-2" onClick={() => set({ preference: [] })}>Reset to connection priority</Button>}
      </Card>

      <Card title="Pin account per API key" subtitle="A pinned key always uses that account.">
        <div className="flex flex-col gap-2 text-sm">
          {keys.map((k) => (
            <label key={k.id} className="flex items-center gap-2">
              <span className="w-48 truncate">{k.name}</span>
              <select className={field} value={r.pinned[k.id] || ""} onChange={(e) => {
                const pinned = { ...r.pinned };
                if (e.target.value) pinned[k.id] = e.target.value; else delete pinned[k.id];
                set({ pinned });
              }}>
                <option value="">Not pinned</option>
                {conns.map((c) => <option key={c.id} value={c.id}>{label(c)}</option>)}
              </select>
            </label>
          ))}
          {keys.length === 0 && <span className="text-text-muted">No API keys.</span>}
        </div>
      </Card>

      <Card title="Models and effort per account" subtitle="Allowed models (comma-separated, empty = any) and the effort used when the client sends none.">
        <div className="flex flex-col gap-3 text-sm">
          {conns.map((c) => (
            <div key={c.id} className="grid grid-cols-1 sm:grid-cols-[1fr_2fr_8rem] gap-2 items-center">
              <span className="truncate">{label(c)}</span>
              <input className={field} placeholder="model ids, e.g. gpt-5.3-codex" value={cfg(c.id).models.join(", ")}
                onChange={(e) => setCfg(c.id, { models: e.target.value.split(",").map((m) => m.trim()).filter(Boolean) })} />
              <select className={field} value={cfg(c.id).effort || ""} onChange={(e) => setCfg(c.id, { effort: e.target.value || null })}>
                <option value="">Client default</option>
                {EFFORTS.map((x) => <option key={x} value={x}>{x}</option>)}
              </select>
            </div>
          ))}
        </div>
      </Card>

      <div className="flex items-center gap-3">
        <Button onClick={save}>Save</Button>
        <span className="text-sm text-text-muted">{status}</span>
      </div>
    </div>
  );
}
