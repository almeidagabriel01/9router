"use client";

import { useState } from "react";
import { Card, Toggle } from "@/shared/components";
import { AI_PROVIDERS } from "@/shared/constants/providers";
import { TASK_CLASSES } from "@/lib/routingSchema.js";
import { getDistributionCatalog, getDistributionModelMapping } from "@/lib/distributionModels.js";

const TIER_LABEL = { simple: "Simples", normal: "Normal", hard: "Difícil" };

export default function DistributionProviders({
  routing,
  connections,
  liveModels,
  onRoutingChange,
  onConnectionsChange,
}) {
  const [accountUpdates, setAccountUpdates] = useState({});
  const providers = new Map();
  for (const connection of connections) {
    if (!providers.has(connection.provider)) providers.set(connection.provider, []);
    providers.get(connection.provider).push(connection);
  }
  const disabledProviders = routing.distributionDisabledProviders;

  const setAccountUpdate = (id, update) =>
    setAccountUpdates((prev) => ({ ...prev, [id]: update }));

  const toggleAccount = async (id, isActive) => {
    setAccountUpdate(id, { pending: true });
    try {
      const res = await fetch(`/api/providers/${encodeURIComponent(id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive }),
      });
      if (!res.ok) throw new Error();
      const { connection } = await res.json();
      onConnectionsChange((prev) =>
        prev.map((account) => account.id === id ? { ...account, isActive: connection.isActive } : account));
      setAccountUpdate(id, null);
    } catch {
      setAccountUpdate(id, { error: "Não foi possível atualizar a conta." });
    }
  };

  const toggleProvider = (provider, active) => {
    const next = active ? disabledProviders.filter((id) => id !== provider) : [...disabledProviders, provider];
    onRoutingChange({ distributionDisabledProviders: next });
  };

  const changeModel = (provider, tier, model) => {
    onRoutingChange({
      distributionModels: {
        ...routing.distributionModels,
        [provider]: { ...routing.distributionModels[provider], [tier]: model },
      },
    });
  };

  return (
    <Card
      title="Provedores da distribuição global"
      subtitle="Use Salvar para aplicar a participação dos provedores e os mapeamentos. Ativar ou inativar uma conta vale na hora."
    >
      <div className="flex flex-col gap-3">
        {[...providers].map(([provider, accounts]) => {
          const name = AI_PROVIDERS[provider]?.name || provider;
          const enabled = !disabledProviders.includes(provider);
          const hasActiveAccounts = accounts.some((account) => account.isActive !== false);
          const effective = getDistributionModelMapping(routing, provider, liveModels[provider]);
          const automatic = getDistributionModelMapping({ ...routing, distributionModels: {} }, provider, liveModels[provider]);
          const models = getDistributionCatalog(provider, liveModels[provider]);
          const listId = `distribution-models-${provider}`;
          return (
            <Card.Section key={provider}>
              <Toggle
                label={name}
                description={enabled ? "Participação habilitada" : "Participação desabilitada"}
                checked={enabled}
                onChange={(active) => toggleProvider(provider, active)}
              />
              <ul className="mt-4 flex flex-col gap-3">
                {accounts.map((account) => (
                  <li key={account.id}>
                    <Toggle
                      label={account.name || account.email || account.id}
                      description={account.isActive !== false ? "Conta ativa" : "Conta inativa"}
                      checked={account.isActive !== false}
                      disabled={accountUpdates[account.id]?.pending}
                      onChange={(active) => toggleAccount(account.id, active)}
                      size="sm"
                    />
                    {accountUpdates[account.id]?.error && (
                      <p className="mt-1 text-xs text-red-600" role="status">{accountUpdates[account.id].error}</p>
                    )}
                  </li>
                ))}
              </ul>
              <fieldset className="mt-4">
                <legend className="text-sm font-medium">Modelos por nível</legend>
                <p className="text-xs text-text-muted">Deixe o campo vazio para usar a sugestão do catálogo, quando houver.</p>
                <div className="mt-2 grid gap-3 sm:grid-cols-3">
                  {TASK_CLASSES.map((tier) => (
                    <label key={tier} className="flex min-w-0 flex-col gap-1 text-sm">
                      <span>{TIER_LABEL[tier]}</span>
                      <input
                        className="min-w-0 rounded-md border border-border-subtle bg-surface px-2 py-1"
                        aria-label={`Modelo de nível ${TIER_LABEL[tier]} em ${name}`}
                        list={models.length ? listId : undefined}
                        maxLength={200}
                        placeholder={automatic[tier] || "ID do modelo"}
                        value={routing.distributionModels[provider]?.[tier] || ""}
                        onChange={(e) => changeModel(provider, tier, e.target.value)}
                      />
                      {enabled && hasActiveAccounts && !effective[tier] && (
                        <span className="text-xs text-amber-600">Falta mapear um modelo equivalente para este nível.</span>
                      )}
                    </label>
                  ))}
                </div>
                {models.length > 0 && (
                  <datalist id={listId}>
                    {models.map((model) => <option key={model.id} value={model.id} />)}
                  </datalist>
                )}
              </fieldset>
            </Card.Section>
          );
        })}
        {providers.size === 0 && <p className="text-sm text-text-muted">Nenhuma conta conectada.</p>}
      </div>
    </Card>
  );
}
