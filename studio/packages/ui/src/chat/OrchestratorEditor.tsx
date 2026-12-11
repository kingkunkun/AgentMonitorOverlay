import { useState } from "react";
import { CARBON_NEON_ORCHESTRATOR, type ModelOption, type OrchestratorOptions } from "@amo-studio/protocol";
import { effortLabel } from "../lib/choices.js";

const roles = [["planner", "规划"], ["executor", "执行"]] as const;

export function OrchestratorEditor({ model, models, value, disabled, onSave }: {
  model: ModelOption;
  models: readonly ModelOption[];
  value: OrchestratorOptions | undefined;
  disabled?: boolean;
  onSave(value: OrchestratorOptions | null): void;
}) {
  if (!model.orchestrator) return null;
  const initial = value ?? model.orchestrator;
  return <OrchestratorFields key={JSON.stringify([model.id, initial])} initial={initial} value={value} fixedModels={model.id === CARBON_NEON_ORCHESTRATOR} models={models} disabled={disabled} onSave={onSave} />;
}

function OrchestratorFields({ initial, value, fixedModels, models, disabled, onSave }: {
  initial: OrchestratorOptions;
  value: OrchestratorOptions | undefined;
  fixedModels: boolean;
  models: readonly ModelOption[];
  disabled?: boolean;
  onSave(value: OrchestratorOptions | null): void;
}) {
  const [draft, setDraft] = useState(initial);
  const choices = models.filter((m) => m.efforts.length > 0 && !m.orchestrator);
  const valid = roles.every(([key]) => choices.some((m) => m.id === draft[key].model && m.efforts.includes(draft[key].effort)));

  return <div className="orchestrator-fields" role="group" aria-label="Orchestrator 配置">
    {roles.map(([key, label]) => {
      const role = draft[key];
      const choicesForRole = fixedModels ? choices.filter((m) => m.id === initial[key].model) : choices;
      const selected = choicesForRole.find((m) => m.id === role.model);
      return <div className="orchestrator-role" key={key}>
        <label><span>{label}模型</span>
          <select className="field" value={role.model} disabled={disabled || fixedModels} onChange={(e) => {
            const next = choicesForRole.find((m) => m.id === e.target.value);
            if (!next) return;
            const effort = next.efforts.includes(role.effort) ? role.effort : next.defaultEffort ?? (next.efforts.includes("high") ? "high" : next.efforts[0]!);
            setDraft({ ...draft, [key]: { model: next.id, effort } });
          }}>
            {!selected && <option value={role.model} disabled>{role.model}（不可用）</option>}
            {choicesForRole.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          </select>
        </label>
        <label><span>{label}推理等级</span>
          <select className="field" value={role.effort} disabled={disabled || !selected} onChange={(e) => setDraft({ ...draft, [key]: { ...role, effort: e.target.value } })}>
            {!selected?.efforts.includes(role.effort) && <option value={role.effort} disabled>{effortLabel(role.effort)}（不可用）</option>}
            {selected?.efforts.map((effort) => <option key={effort} value={effort}>{effortLabel(effort)}</option>)}
          </select>
        </label>
      </div>;
    })}
    {!value && !fixedModels && <p className="composer-popover-note">当前使用 Antigravity 预设。保存后使用上面选定的模型和档位。</p>}
    <div className="settings-row end">
      {value && <button type="button" className="btn-ghost small" disabled={disabled} onClick={() => onSave(null)}>恢复预设</button>}
      <button type="button" className="btn-primary small" disabled={disabled || !valid} onClick={() => onSave(draft)}>保存配置</button>
    </div>
  </div>;
}
