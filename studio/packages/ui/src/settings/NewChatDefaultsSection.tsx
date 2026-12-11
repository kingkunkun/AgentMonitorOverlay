import { useState } from "react";
import type { ModelProfile } from "@amo-studio/protocol";
import { OrchestratorEditor } from "../chat/OrchestratorEditor.js";
import type { HostLink } from "../host/client.js";
import { activeModel, effortLabel, modelName, useProfileChoices } from "../lib/choices.js";
import { pickable, profileLabel } from "../lib/profiles.js";
import { defaultChatProfile, profileChatDefaults, readChatDefaults, saveChatDefaults, type ChatDefaults, type NewChatDefaults } from "../newtask/defaults.js";

export function NewChatDefaultsSection({ link, profiles, hidden }: { link: HostLink; profiles: readonly ModelProfile[]; hidden?: Readonly<Record<string, readonly string[]>> | undefined }) {
  const [prefs, setPrefs] = useState(readChatDefaults);
  const [selected, setSelected] = useState("");
  const available = pickable(profiles);
  const initial = defaultChatProfile(profiles, prefs);
  const id = available.some((p) => p.id === selected) ? selected : initial;
  const profile = available.find((p) => p.id === id);
  const { choices, error } = useProfileChoices(link, id);
  const current = profileChatDefaults(id, prefs);
  const models = choices?.models.filter((m) => !hidden?.[id]?.includes(m.id) || m.id === current.model) ?? [];
  const model = choices ? activeModel(choices, current) : undefined;
  const runtime = profile?.runtime;
  function save(next: NewChatDefaults) { saveChatDefaults(next); setPrefs(next); }
  function change(patch: ChatDefaults) { save({ ...prefs, byProfile: { ...prefs.byProfile, [id]: { ...current, ...patch } } }); }
  const options = available.map((p) => <option key={p.id} value={p.id}>{profileLabel(p)}</option>);

  return <section className="settings-section" aria-label="新建聊天默认值">
    <span className="settings-heading">新建聊天默认值</span>
    <span className="settings-hint">这些设置保存在当前工作台。新建聊天、快速新聊天和新会话会预填这些选项；在聊天里临时修改不会改动默认值。</span>
    <label className="settings-row"><span className="settings-label">新聊天默认渠道</span>
      <select className="field" value={prefs.profileId && available.some((p) => p.id === prefs.profileId) ? prefs.profileId : ""} onChange={(e) => {
        const profileId = e.target.value;
        save(profileId ? { ...prefs, profileId } : { byProfile: prefs.byProfile });
        setSelected(profileId);
      }}>
        <option value="">自动（优先 Gemini）</option>{options}
      </select>
    </label>
    <label className="settings-row"><span className="settings-label">配置渠道</span>
      <select className="field" value={id} onChange={(e) => setSelected(e.target.value)}>{options}</select>
    </label>
    {error && <span className="form-error" role="alert">{error}</span>}
    {id && !choices && !error && <span className="settings-hint" role="status">正在读取渠道选项…</span>}
    {choices && <>
      <label className="settings-row"><span className="settings-label">默认型号</span>
        <select className="field" value={models.some((m) => m.id === current.model) ? current.model : ""} onChange={(e) => {
          const next = choices.models.find((m) => m.id === e.target.value) ?? activeModel(choices, {});
          change({ model: e.target.value || undefined, effort: next?.efforts.includes(current.effort ?? "") ? current.effort : undefined,
            fast: next?.fast ? current.fast : undefined, orchestrator: e.target.value === current.model ? current.orchestrator : undefined });
        }}>
          <option value="">跟随渠道（{modelName(activeModel(choices, {})) ?? "默认"}）</option>
          {models.map((m) => <option key={m.id} value={m.id}>{modelName(m)}</option>)}
        </select>
      </label>
      {!!model?.efforts.length && <label className="settings-row"><span className="settings-label">默认思考深度</span>
        <select className="field" value={model.efforts.includes(current.effort ?? "") ? current.effort : ""} onChange={(e) => change({ effort: e.target.value || undefined })}>
          <option value="">跟随型号{model.defaultEffort ? `（${effortLabel(model.defaultEffort)}）` : ""}</option>
          {model.efforts.map((effort) => <option key={effort} value={effort}>{effortLabel(effort)}</option>)}
        </select>
      </label>}
      {model?.orchestrator && <OrchestratorEditor model={model} models={choices.models} value={current.orchestrator}
        onSave={(orchestrator) => change({ model: model.id, orchestrator: orchestrator ?? undefined })} />}
      {!!choices.permissions.length && <label className="settings-row"><span className="settings-label">默认权限</span>
        <select className="field" value={choices.permissions.some((p) => p.id === current.permission && !p.unavailable) ? current.permission : ""} onChange={(e) => change({ permission: e.target.value || undefined })}>
          <option value="">跟随渠道（{choices.permissions.find((p) => p.id === choices.defaultPermission)?.label ?? "默认"}）</option>
          {choices.permissions.map((p) => <option key={p.id} value={p.id} disabled={!!p.unavailable}>{p.label}</option>)}
        </select>
      </label>}
      {(choices.geminiPlanning || runtime === "codex") && <label className="settings-row"><span className="settings-label">默认执行模式</span>
        <select className="field" value={current.plan ? "plan" : "execute"} onChange={(e) => change({ plan: e.target.value === "plan" })}>
          <option value="execute">{choices.geminiPlanning ? "Fast" : "执行"}</option><option value="plan">{choices.geminiPlanning ? "Planning" : "计划"}</option>
        </select>
      </label>}
      {model?.fast && <label className="settings-row"><span className="settings-label">默认推理速度</span>
        <select className="field" value={current.fast === undefined ? "" : current.fast ? "fast" : "standard"} onChange={(e) => change({ fast: e.target.value ? e.target.value === "fast" : undefined })}>
          <option value="">跟随渠道</option><option value="standard">标准</option><option value="fast">Fast</option>
        </select>
      </label>}
    </>}
    {Object.hasOwn(prefs.byProfile, id) && <div className="settings-row end"><button type="button" className="btn-ghost small" onClick={() => {
      const byProfile = { ...prefs.byProfile };
      delete byProfile[id];
      save({ ...prefs, byProfile });
    }}>恢复此渠道的初始值</button></div>}
  </section>;
}
