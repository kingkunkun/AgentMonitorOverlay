import { useEffect, useState } from "react";
import type { ModelProfile, StudioSettings } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useChoicesFor } from "../lib/choices.js";

export function VisibleModelsSection({ link, settings, profiles }: { link: HostLink; settings: StudioSettings | null; profiles: readonly ModelProfile[] }) {
  const choices = useChoicesFor(link, profiles.filter((p) => !p.unavailable).map((p) => p.id));
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [hiddenModels, setHiddenModels] = useState(settings?.hiddenModels ?? {});
  const needle = query.trim().toLowerCase();
  useEffect(() => setHiddenModels(settings?.hiddenModels ?? {}), [settings?.hiddenModels]);

  async function save(id: string, hidden: readonly string[]) {
    setBusy(true);
    setError("");
    const next = [...hidden];
    setHiddenModels({ ...hiddenModels, [id]: next });
    try {
      const updated = await call(link, "PUT /api/settings", {}, { hiddenModels: { [id]: next } });
      setHiddenModels(updated.hiddenModels ?? {});
    } catch (err) {
      setHiddenModels(hiddenModels);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return <section className="settings-section" aria-label="显示模型">
    <span className="settings-heading">显示模型</span>
    <span className="settings-hint">勾选要在聊天及新会话的模型选择器里显示的型号。当前正在使用的模型始终可见，新型号默认显示。</span>
    <input type="search" className="field" placeholder="搜索型号或渠道" aria-label="搜索型号或渠道" value={query} onChange={(e) => setQuery(e.target.value)} data-testid="visible-model-search" />
    {error && <span className="form-error" role="alert">{error}</span>}
    {profiles.map((p) => {
      const c = choices.get(p.id);
      const models = c?.models ?? [];
      const rows = models.filter((m) => `${p.label} ${m.label} ${m.id} ${m.resolvedModel ?? ""}`.toLowerCase().includes(needle));
      if (needle && !rows.length && !p.label.toLowerCase().includes(needle)) return null;
      const hidden = new Set(hiddenModels[p.id] ?? []);
      const disabled = busy || !settings;
      return <div key={p.id} className="settings-section model-visibility-group" aria-label={p.label}>
        <div className="settings-row">
          <b>{p.label}</b>
          <span className="settings-hint">{p.hidden ? "渠道已隐藏" : models.length ? `显示 ${models.filter((m) => !hidden.has(m.id)).length} / ${models.length}` : ""}</span>
          <span className="spacer" />
          {models.length > 0 && <>
            <button type="button" className="btn-ghost small" disabled={disabled || !hidden.size} data-testid="visible-models-all" onClick={() => void save(p.id, [])}>全部显示</button>
            <button type="button" className="btn-ghost small" disabled={disabled || models.every((m) => hidden.has(m.id))} data-testid="visible-models-none" onClick={() => void save(p.id, [...new Set([...hidden, ...models.map((m) => m.id)])])}>全部隐藏</button>
          </>}
        </div>
        {rows.map((m) => <label key={m.id} className="channel-hide model-visibility-row" title={m.id}>
          <input type="checkbox" disabled={disabled} checked={!hidden.has(m.id)} data-testid="visible-model-row" onChange={(e) => {
            if (e.target.checked) hidden.delete(m.id);
            else hidden.add(m.id);
            void save(p.id, [...hidden]);
          }} />
          {m.label}
        </label>)}
        {!models.length && <span className="settings-hint">{p.unavailable ?? (c === undefined ? "正在读取型号…" : "暂时无法读取型号。")}</span>}
      </div>;
    })}
  </section>;
}
