"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { Card, Button } from "@/shared/components";
import { NUMBER_PARAMS, EFFORTS, WINDOW_IDS, CRITERIA, TASK_CLASSES, CLASSIFIER_TIMEOUT } from "@/lib/routingSchema.js";
import DistributionProviders from "./DistributionProviders";

const field = "px-2 py-1 rounded-md border border-border-subtle bg-surface text-sm";
const CLASS_LABEL = { simple: "Simples", normal: "Normal", hard: "Difícil" };
const CRITERIA_LABEL = { usage: "Uso (menor primeiro)", load: "Menos agentes ativos", preference: "Ordem de preferência" };
const STATUS_STYLE = { ok: "text-green-600", evitado: "text-amber-600", limitado: "text-red-600" };
const STATUS_LABEL = { ok: "ok", evitado: "evitado", limitado: "limitado" };
const EFFORT_LABEL = { low: "baixo", medium: "médio", high: "alto", xhigh: "máximo" };

function NumberField({ k, value, def, onChange, disabled }) {
  const p = NUMBER_PARAMS[k];
  const n = Number(value);
  const bad = value === "" || !Number.isFinite(n) || n < p.min || n > p.max;
  return (
    <div className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{p.label}</span>
      <div className="flex items-center gap-2">
        <input type="number" min={p.min} max={p.max} disabled={disabled} aria-label={p.label} aria-invalid={bad}
          className={`${field} w-28 ${bad ? "border-red-500" : ""}`} value={value ?? ""}
          onChange={(e) => onChange(e.target.value === "" ? "" : Number(e.target.value))} />
        <span className="text-text-muted">{p.unit}</span>
        {Number(value) !== def && <button type="button" className="text-xs text-primary underline" onClick={() => onChange(def)}>Restaurar padrão ({def})</button>}
      </div>
      <span className="text-xs text-text-muted">{p.help} Aceita {p.min} a {p.max}.</span>
      {bad && <span className="text-xs text-red-600">Use um valor entre {p.min} e {p.max} {p.unit}.</span>}
    </div>
  );
}

function Reorder({ ids, label, onChange }) {
  const drag = useRef(null);
  const move = (i, d) => {
    const next = [...ids]; const j = i + d;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j], next[i]];
    onChange(next);
  };
  const drop = (to) => {
    const from = drag.current;
    drag.current = null;
    if (from === null || from === to) return;
    const next = [...ids]; const [x] = next.splice(from, 1); next.splice(to, 0, x);
    onChange(next);
  };
  return (
    <ol className="flex flex-col gap-1 text-sm">
      {ids.map((id, i) => (
        <li key={id} draggable onDragStart={() => { drag.current = i; }} onDragOver={(e) => e.preventDefault()} onDrop={() => drop(i)}
          className="flex items-center gap-2 rounded-md border border-border-subtle bg-surface px-2 py-1 cursor-grab">
          <span className="text-text-muted select-none" aria-hidden>⠿</span>
          <span className="w-5 text-text-muted">{i + 1}</span>
          <span className="flex-1">{label(id)}</span>
          <Button size="sm" variant="ghost" onClick={() => move(i, -1)}>Subir</Button>
          <Button size="sm" variant="ghost" onClick={() => move(i, 1)}>Descer</Button>
        </li>
      ))}
    </ol>
  );
}

export default function RoutingClient() {
  const [r, setR] = useState(null);
  const [keys, setKeys] = useState([]);
  const [conns, setConns] = useState([]);
  const [liveModels, setLiveModels] = useState({});
  const [live, setLive] = useState({});
  const [status, setStatus] = useState("");
  const [saved, setSaved] = useState(null);

  const loadLive = useCallback(async () => {
    try {
      const res = await fetch("/api/usage/summary", { cache: "no-store" });
      if (res.ok) setLive(Object.fromEntries((await res.json()).accounts.map((a) => [a.id, a])));
    } catch { /* keeps the last reading */ }
  }, []);

  useEffect(() => {
    (async () => {
      const [rt, k, c] = await Promise.all([
        fetch("/api/settings/routing").then((x) => x.json()),
        fetch("/api/keys").then((x) => x.json()),
        fetch("/api/providers?include=models").then((x) => x.json()),
      ]);
      setR(rt); setSaved(JSON.stringify(rt));
      setKeys(k.keys || []);
      setConns(c.connections || []);
      setLiveModels(c.liveModels || {});
      loadLive();
    })().catch((e) => setStatus(`Falha ao carregar: ${e.message}`));
  }, [loadLive]);

  const refreshSec = r?.refreshSec;
  useEffect(() => {
    if (!refreshSec) return undefined;
    const t = setInterval(loadLive, refreshSec * 1000);
    return () => clearInterval(t);
  }, [refreshSec, loadLive]);

  if (!r) return <div className="text-sm text-text-muted">{status || "Carregando..."}</div>;

  const def = r._defaults;
  const set = (patch) => setR((p) => ({ ...p, ...patch }));
  const label = (c) => `${c.name || c.email || c.id} (${c.provider})`;
  const connLabel = (id) => { const c = conns.find((x) => x.id === id); return c ? label(c) : id; };
  const cfg = (id) => r.perConnection[id] || { models: [], effort: null, maxModel: null, maxEffort: null, maxUtilization: null, minAgentsOnHot: null, windows: null };
  const setCfg = (id, patch) => set({ perConnection: { ...r.perConnection, [id]: { ...cfg(id), ...patch } } });
  const pcfg = (id) => r.perProvider[id] || { models: [], effort: null, maxModel: null, maxEffort: null };
  const setPcfg = (id, patch) => set({ perProvider: { ...r.perProvider, [id]: { ...pcfg(id), ...patch } } });
  const order = [...r.preference.filter((id) => conns.some((c) => c.id === id)), ...conns.map((c) => c.id).filter((id) => !r.preference.includes(id))];
  const providers = [...new Set(conns.map((c) => c.provider))];
  const csv = (v) => (v || []).join(", ");
  const parseCsv = (t) => t.split(",").map((m) => m.trim()).filter(Boolean);
  const setMap = (k, p, text) => { const next = { ...r[k] }; const list = parseCsv(text); if (list.length) next[p] = list; else delete next[p]; set({ [k]: next }); };
  const allBalanced = r.balancedProviders.includes("*");
  const dirty = JSON.stringify(r) !== saved;
  const numBad = Object.entries(NUMBER_PARAMS).some(([k, p]) => r[k] === "" || !(Number(r[k]) >= p.min && Number(r[k]) <= p.max));
  const overBad = Object.entries(r.perConnection).some(([, c]) => ["maxUtilization", "minAgentsOnHot"].some((k) => c[k] !== null && c[k] !== "" && !(Number(c[k]) >= NUMBER_PARAMS[k].min && Number(c[k]) <= NUMBER_PARAMS[k].max)));
  const crossBad = Number(r.maxUtilization) > Number(r.limitUtilization);
  const auto = r.autoModelConfig;
  const setAuto = (patch) => set({ autoModelConfig: { ...auto, ...patch } });
  const setClass = (k, patch) => setAuto({ classes: { ...auto.classes, [k]: { ...auto.classes[k], ...patch } } });
  const autoBad = !(auto.classifierTimeoutMs >= CLASSIFIER_TIMEOUT.min && auto.classifierTimeoutMs <= CLASSIFIER_TIMEOUT.max) || TASK_CLASSES.some((k) => !auto.classes[k].model.trim());

  const send = async (body, okMsg) => {
    setStatus("Salvando...");
    try {
      const res = await fetch("/api/settings/routing", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) {
        setStatus(data.error || "Não foi possível salvar.");
        return;
      }
      const next = { ...data, _defaults: r._defaults, _limits: r._limits };
      setR(next);
      setSaved(JSON.stringify(next));
      setStatus(okMsg);
      loadLive();
    } catch {
      setStatus("Não foi possível salvar.");
    }
  };
  const save = () => {
    const { _defaults, _limits, ...body } = r;
    return send(body, "Salvo. Vale a partir da próxima requisição, sem reiniciar.");
  };
  const resetAll = () => send({ reset: true }, "Tudo voltou ao padrão de primeira instalação.");
  const num = (k, props = {}) => <NumberField k={k} value={r[k]} def={def[k]} onChange={(v) => set({ [k]: v })} {...props} />;

  return (
    <div className="flex flex-col gap-6 max-w-5xl">
      <Card title="Distribuição global" subtitle="Distribui pedidos entre as contas ativas dos provedores participantes. A seleção considera a carga, o uso e os modelos disponíveis.">
        <label className="flex items-center gap-2 text-sm font-medium">
          <input type="checkbox" role="switch" aria-label="Distribuição global" checked={r.distribution === true} onChange={(e) => set({ distribution: e.target.checked })} />
          {r.distribution ? "Ligada" : "Desligada"}
        </label>
        <label className="flex items-center gap-2 text-sm mt-3">
          <input type="checkbox" role="switch" aria-label="Uma conta por vez" disabled={r.distribution === true} checked={!r.distribution && r.drain === true} onChange={(e) => set({ drain: e.target.checked })} />
          Uma conta por vez: usa a primeira da preferência até o limite, depois a próxima (só com a distribuição desligada).
        </label>
      </Card>

      <DistributionProviders routing={r} connections={conns} liveModels={liveModels} onRoutingChange={set} onConnectionsChange={setConns} />

      <Card title="Modelo automático" subtitle="Ligado: o 9router escolhe modelo e esforço de cada agente no primeiro pedido e mantém até o fim da sessão, ignorando o modelo pedido pelo cliente. Os tetos das contas continuam valendo.">
        <div className="flex flex-col gap-3 text-sm">
          <label className="flex items-center gap-2 font-medium">
            <input type="checkbox" role="switch" aria-label="Modelo automático" checked={r.autoModel === true} onChange={(e) => set({ autoModel: e.target.checked })} />
            {r.autoModel ? "Ligado" : "Desligado"}
          </label>
          {TASK_CLASSES.map((k) => (
            <div key={k} className="flex flex-wrap items-center gap-2">
              <span className="w-20 font-medium">{CLASS_LABEL[k]}</span>
              <input className={`${field} w-64`} aria-label={`Modelo para tarefa ${CLASS_LABEL[k]}`} value={auto.classes[k].model} onChange={(e) => setClass(k, { model: e.target.value })} />
              <select className={field} aria-label={`Esforço para tarefa ${CLASS_LABEL[k]}`} value={auto.classes[k].effort} onChange={(e) => setClass(k, { effort: e.target.value })}>
                {EFFORTS.map((x) => <option key={x} value={x}>{EFFORT_LABEL[x]}</option>)}
              </select>
            </div>
          ))}
          <label className="flex flex-wrap items-center gap-2">Modelo que classifica
            <input className={`${field} w-64`} placeholder="Vazio = só regras de texto" value={auto.classifierModel} onChange={(e) => setAuto({ classifierModel: e.target.value })} />
          </label>
          <label className="flex flex-wrap items-center gap-2">Tempo máximo do classificador (ms)
            <input type="number" min={CLASSIFIER_TIMEOUT.min} max={CLASSIFIER_TIMEOUT.max} className={`${field} w-28`} value={auto.classifierTimeoutMs} onChange={(e) => setAuto({ classifierTimeoutMs: e.target.value === "" ? "" : Number(e.target.value) })} />
          </label>
          <span className="text-xs text-text-muted">Modelo sem provedor (ex.: claude-opus-5-6) vale só para agentes Claude. Para trocar também Codex ou outros, escreva provedor/modelo.</span>
        </div>
      </Card>

      <Card title="Regra de uso" subtitle="Escolhe a conta pelo uso das janelas de 5h e 7d. Os valores abaixo são editáveis e valem na próxima requisição.">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
          {num("maxUtilization")}
          {num("limitUtilization")}
          {num("minAgentsOnHot")}
          {num("tieBand")}
          {num("unknownUsage")}
        </div>
        {crossBad && <p className="text-xs text-red-600 mt-3">O teto de uso não pode passar do limite (conta cheia).</p>}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-5 mt-5 text-sm">
          <div className="flex flex-col gap-1">
            <span className="font-medium">Janelas consideradas</span>
            <div className="flex gap-3 pt-1">
              {WINDOW_IDS.map((w) => (
                <label key={w} className="flex items-center gap-1">
                  <input type="checkbox" checked={r.windows.includes(w)} onChange={(e) => {
                    const next = e.target.checked ? [...r.windows, w] : r.windows.filter((x) => x !== w);
                    if (next.length) set({ windows: next });
                  }} />
                  {w === "5h" ? "5 horas" : "7 dias"}
                </label>
              ))}
            </div>
            <span className="text-xs text-text-muted">O uso da conta é o maior entre as janelas marcadas (pelo menos uma).</span>
          </div>
          {!r.distribution && <div className="flex flex-col gap-1">
            <span className="font-medium">Provedores balanceados por uso</span>
            <div className="flex gap-3 pt-1">
              <label className="flex items-center gap-1">
                <input type="checkbox" checked={allBalanced} onChange={(e) => set({ balancedProviders: e.target.checked ? ["*"] : def.balancedProviders })} />
                Todos
              </label>
              {!allBalanced && providers.map((p) => (
                <label key={p} className="flex items-center gap-1">
                  <input type="checkbox" checked={r.balancedProviders.includes(p)} onChange={(e) => set({ balancedProviders: e.target.checked ? [...r.balancedProviders, p] : r.balancedProviders.filter((x) => x !== p) })} />
                  {p}
                </label>
              ))}
            </div>
            <span className="text-xs text-text-muted">Distribui os pedidos e agentes entre as contas. Sem leitura de uso (só Claude e Codex têm), vale a carga e depois a preferência. Os demais seguem a estratégia normal.</span>
          </div>}
        </div>
      </Card>

      <Card title="Ordem dos critérios de desempate" subtitle="Arraste ou use os botões. O primeiro critério decide; só empate passa ao seguinte.">
        <Reorder ids={r.criteria} label={(id) => CRITERIA_LABEL[id]} onChange={(criteria) => set({ criteria })} />
        {r.criteria.join() !== CRITERIA.join() && <Button size="sm" variant="ghost" className="mt-2" onClick={() => set({ criteria: def.criteria })}>Restaurar padrão</Button>}
      </Card>

      <Card title="Tempos e atualização" subtitle="Cache do uso, agentes ativos e atualização do painel.">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
          {num("usageTtlSec")}
          {num("usageColdWaitMs")}
          {num("agentActiveSec")}
          {num("sessionActiveSec")}
          {num("agentLeakMin")}
          {num("modelRefusalMin")}
          {num("configCacheSec")}
          {num("refreshSec")}
        </div>
      </Card>

      <Card title="Preferência entre contas" subtitle="Desempate: a mais preferida primeiro. Arraste para ordenar. Sem mexer, vale a prioridade de cada conexão.">
        <Reorder ids={order} label={connLabel} onChange={(preference) => set({ preference })} />
        {r.preference.length > 0 && <Button size="sm" variant="ghost" className="mt-2" onClick={() => set({ preference: [] })}>Voltar à prioridade das conexões</Button>}
      </Card>

      <Card title="Fixar conta por chave de API" subtitle="Uma chave fixada sempre usa aquela conta.">
        <div className="flex flex-col gap-2 text-sm">
          {keys.map((k) => (
            <label key={k.id} className="flex items-center gap-2">
              <span className="w-48 truncate">{k.name}</span>
              <select className={field} value={r.pinned[k.id] || ""} onChange={(e) => {
                const pinned = { ...r.pinned };
                if (e.target.value) pinned[k.id] = e.target.value; else delete pinned[k.id];
                set({ pinned });
              }}>
                <option value="">Sem conta fixa</option>
                {conns.map((c) => <option key={c.id} value={c.id}>{label(c)}</option>)}
              </select>
            </label>
          ))}
          {keys.length === 0 && <span className="text-text-muted">Nenhuma chave de API.</span>}
        </div>
      </Card>

      <Card title="Ajustes por conta" subtitle="Vazio = usa o valor global. Teto de uso, modelo e esforço máximos, mínimo de agentes, janelas, modelos permitidos e esforço padrão (quando o cliente não manda).">
        <div className="flex flex-col gap-4 text-sm">
          {conns.map((c) => {
            const o = cfg(c.id); const l = live[c.id];
            const ov = (k, max) => (
              <input type="number" min={NUMBER_PARAMS[k].min} max={max} className={`${field} w-24`} placeholder={String(r[k])} aria-label={`${NUMBER_PARAMS[k].label} de ${c.name || c.id}`}
                value={o[k] ?? ""} onChange={(e) => setCfg(c.id, { [k]: e.target.value === "" ? null : Number(e.target.value) })} />
            );
            return (
              <div key={c.id} className="rounded-md border border-border-subtle p-3 flex flex-col gap-2">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="font-medium">{label(c)}</span>
                  {l && <span className={STATUS_STYLE[l.status]}>{STATUS_LABEL[l.status]} · {l.activeAgents} agente(s) · teto efetivo {l.effective?.maxUtilization}%{l.window5h ? ` · 5h ${l.window5h.usedPercent}%` : ""}{l.window7d ? ` · 7d ${l.window7d.usedPercent}%` : ""}</span>}
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <label className="flex items-center gap-1">Teto (%) {ov("maxUtilization", 100)}</label>
                  <label className="flex items-center gap-1">Mín. agentes {ov("minAgentsOnHot", 1000)}</label>
                  <label className="flex items-center gap-1">Janelas
                    <select className={field} value={o.windows ? o.windows.join("+") : ""} onChange={(e) => setCfg(c.id, { windows: e.target.value ? e.target.value.split("+") : null })}>
                      <option value="">Global ({r.windows.join(" + ")})</option>
                      <option value="5h">Só 5h</option><option value="7d">Só 7d</option><option value="5h+7d">5h + 7d</option>
                    </select>
                  </label>
                  <label className="flex items-center gap-1">Esforço
                    <select className={field} value={o.effort || ""} onChange={(e) => setCfg(c.id, { effort: e.target.value || null })}>
                      <option value="">Padrão do cliente</option>
                      {EFFORTS.map((x) => <option key={x} value={x}>{EFFORT_LABEL[x]}</option>)}
                    </select>
                  </label>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <label className="flex items-center gap-1">Modelo máximo
                    <input className={`${field} w-56`} placeholder={`Provedor: ${r.perProvider[c.provider]?.maxModel || "sem teto"}`} aria-label={`Modelo máximo de ${c.name || c.id}`}
                      value={o.maxModel || ""} onChange={(e) => setCfg(c.id, { maxModel: e.target.value.trim() || null })} />
                  </label>
                  <label className="flex items-center gap-1">Esforço máximo
                    <select className={field} aria-label={`Esforço máximo de ${c.name || c.id}`} value={o.maxEffort || ""} onChange={(e) => setCfg(c.id, { maxEffort: e.target.value || null })}>
                      <option value="">Provedor: {EFFORT_LABEL[r.perProvider[c.provider]?.maxEffort] || "sem teto"}</option>
                      {EFFORTS.map((x) => <option key={x} value={x}>{EFFORT_LABEL[x]}</option>)}
                    </select>
                  </label>
                  {l?.ceiling && <span className="text-xs text-text-muted">Teto efetivo: {l.ceiling.model || "sem modelo"} · {EFFORT_LABEL[l.ceiling.effort] || "sem esforço"}</span>}
                </div>
                <input className={field} placeholder="Modelos permitidos, separados por vírgula (vazio = qualquer)" value={o.models.join(", ")}
                  onChange={(e) => setCfg(c.id, { models: e.target.value.split(",").map((m) => m.trim()).filter(Boolean) })} />
                {(o.maxUtilization !== null || o.minAgentsOnHot !== null || o.windows || o.effort || o.maxModel || o.maxEffort || o.models.length > 0) && (
                  <Button size="sm" variant="ghost" onClick={() => { const next = { ...r.perConnection }; delete next[c.id]; set({ perConnection: next }); }}>Restaurar padrão desta conta</Button>
                )}
              </div>
            );
          })}
          {conns.length === 0 && <span className="text-text-muted">Nenhuma conta.</span>}
        </div>
      </Card>

      <Card title="Modelo e esforço por provedor" subtitle="Vale para as contas do provedor que não têm ajuste próprio. Teto: acima dele o pedido é rebaixado; abaixo passa como veio.">
        <div className="flex flex-col gap-3 text-sm">
          {providers.map((p) => (
            <div key={p} className="grid grid-cols-1 sm:grid-cols-[6rem_minmax(0,1fr)_minmax(0,1fr)_minmax(0,9rem)_minmax(0,9rem)] gap-2 items-center">
              <span className="font-medium">{p}</span>
              <input className={field} placeholder="Modelos permitidos (vazio = qualquer)" aria-label={`Modelos permitidos de ${p}`} value={csv(pcfg(p).models)}
                onChange={(e) => setPcfg(p, { models: parseCsv(e.target.value) })} />
              <input className={field} placeholder="Modelo máximo (vazio = sem teto)" aria-label={`Modelo máximo de ${p}`} value={pcfg(p).maxModel || ""}
                onChange={(e) => setPcfg(p, { maxModel: e.target.value.trim() || null })} />
              <select className={field} aria-label={`Esforço máximo de ${p}`} value={pcfg(p).maxEffort || ""} onChange={(e) => setPcfg(p, { maxEffort: e.target.value || null })}>
                <option value="">Sem teto de esforço</option>
                {EFFORTS.map((x) => <option key={x} value={x}>Máx. {EFFORT_LABEL[x]}</option>)}
              </select>
              <select className={field} aria-label={`Esforço padrão de ${p}`} value={pcfg(p).effort || ""} onChange={(e) => setPcfg(p, { effort: e.target.value || null })}>
                <option value="">Padrão do cliente</option>
                {EFFORTS.map((x) => <option key={x} value={x}>{EFFORT_LABEL[x]}</option>)}
              </select>
            </div>
          ))}
        </div>
      </Card>

      <Card title="Teto por nome da conta" subtitle="Vale para a conta com esse nome (sem diferenciar maiúsculas, acentos e pontuação), mesmo que ainda não esteja conectada. O ajuste da própria conta tem prioridade; o provedor vem depois.">
        <div className="flex flex-col gap-3 text-sm">
          {Object.entries(r.perName).map(([n, c]) => (
            <div key={n} className="grid grid-cols-1 sm:grid-cols-[10rem_1.5fr_9rem_6rem] gap-2 items-center">
              <span className="font-medium">{n}</span>
              <input className={field} placeholder="Modelo máximo" aria-label={`Modelo máximo de ${n}`} value={c.maxModel || ""}
                onChange={(e) => set({ perName: { ...r.perName, [n]: { ...c, maxModel: e.target.value.trim() || null } } })} />
              <select className={field} aria-label={`Esforço máximo de ${n}`} value={c.maxEffort || ""} onChange={(e) => set({ perName: { ...r.perName, [n]: { ...c, maxEffort: e.target.value || null } } })}>
                <option value="">Sem teto de esforço</option>
                {EFFORTS.map((x) => <option key={x} value={x}>Máx. {EFFORT_LABEL[x]}</option>)}
              </select>
              <Button size="sm" variant="ghost" onClick={() => { const next = { ...r.perName }; delete next[n]; set({ perName: next }); }}>Remover</Button>
            </div>
          ))}
          <form className="flex items-center gap-2" onSubmit={(e) => {
            e.preventDefault();
            const n = new FormData(e.currentTarget).get("nome")?.toString().trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
            if (n && !r.perName[n]) set({ perName: { ...r.perName, [n]: { models: [], effort: null, maxModel: null, maxEffort: null } } });
            e.currentTarget.reset();
          }}>
            <input name="nome" className={field} placeholder="Nome da conta (ex.: Pessoal Claude)" aria-label="Nome da conta" />
            <Button size="sm" type="submit">Adicionar</Button>
          </form>
        </div>
      </Card>

      <Card title="Ordem dos modelos e alternativas entre provedores" subtitle="A ordem diz qual modelo é maior (para aplicar o teto). A alternativa recebe o pedido quando o provedor fica sem conta.">
        <div className="flex flex-col gap-3 text-sm">
          {providers.map((p) => (
            <div key={p} className="grid grid-cols-1 sm:grid-cols-[8rem_1fr_1fr] gap-2 items-center">
              <span className="font-medium">{p}</span>
              <input className={field} placeholder="Do menor ao maior: haiku, sonnet, opus" aria-label={`Ordem dos modelos de ${p}`} defaultValue={csv(r.modelTiers[p])}
                key={`t-${p}-${saved}`} onBlur={(e) => setMap("modelTiers", p, e.target.value)} />
              <input className={field} placeholder="Alternativas em ordem: claude/claude-sonnet-4-5" aria-label={`Alternativas de ${p}`} defaultValue={csv(r.providerAlternatives[p])}
                key={`a-${p}-${saved}`} onBlur={(e) => setMap("providerAlternatives", p, e.target.value)} />
            </div>
          ))}
        </div>
      </Card>

      <div className="flex flex-wrap items-center gap-3 sticky bottom-0 bg-bg py-3">
        <Button onClick={save} disabled={!dirty || numBad || overBad || crossBad || autoBad}>Salvar</Button>
        <Button variant="ghost" onClick={resetAll}>Restaurar tudo ao padrão</Button>
        <span className="text-sm text-text-muted" role="status">{numBad || overBad || crossBad || autoBad ? "Corrija os campos em vermelho para salvar." : status}</span>
      </div>
    </div>
  );
}
