import { useEffect, useState } from "react";
import { GEMINI_TERMINAL_READERS, type GeminiTerminalPolicy } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useProfileChoices } from "../lib/choices.js";

export function GeminiSection({ link, profileId }: { link: HostLink; profileId: string }) {
  const legacy = profileId === "gemini-default";
  const cli = legacy ? "Gemini CLI" : "Antigravity CLI";
  const { choices, error } = useProfileChoices(link, profileId);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean }>();

  async function run(action: "check" | "login") {
    setBusy(true);
    setMessage(undefined);
    try {
      if (action === "login") {
        await call(link, "POST /api/gemini/login", {}, { profileId });
        setMessage({ text: `已打开 ${cli}，请在终端完成登录，再点「重新检测」。` });
      } else {
        const result = await call(link, "POST /api/gemini/check", {}, { profileId });
        setMessage({ text: `${cli} 已连接，可选 ${result.models.length} 个模型。` });
      }
    } catch (err) {
      setMessage({ text: err instanceof Error ? err.message : String(err), error: true });
    } finally {
      setBusy(false);
    }
  }

  const status = message ?? (error ? { text: error, error: true } : { text: choices ? `${cli} 已连接，可选 ${choices.models.length} 个模型。` : `正在检测 ${cli}…` });
  return <><section className="settings-section" aria-label={cli}>
    {legacy && <span className="settings-hint">个人 Google 账号请选左侧的 Gemini 渠道。此旧版入口适用于仍有权限的企业账号或付费 API。</span>}
    <div className="settings-row">
      <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void run("login")} data-testid="gemini-login">在终端登录</button>
      <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void run("check")} data-testid="gemini-recheck">重新检测</button>
    </div>
    <span className={status.error ? "form-error" : "settings-hint"} role={status.error ? "alert" : "status"} data-testid="gemini-status">{busy ? "处理中…" : status.text}</span>
  </section><GeminiTerminalSettings link={link} /></>;
}

function GeminiTerminalSettings({ link }: { link: HostLink }) {
  const [policy, setPolicy] = useState<GeminiTerminalPolicy | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let live = true;
    void call(link, "GET /api/gemini/terminal-policy").then((next) => { if (live) setPolicy(next); })
      .catch(() => { if (live) setError("暂时无法读取 Gemini 终端策略。"); });
    return () => { live = false; };
  }, [link]);

  async function save(next: GeminiTerminalPolicy) {
    setSaving(true);
    setError("");
    try { setPolicy(await call(link, "PUT /api/gemini/terminal-policy", {}, next)); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setSaving(false); }
  }

  return <section className="settings-section" aria-label="Gemini 终端执行策略">
    <label className="settings-label" htmlFor="gemini-terminal-policy">终端执行策略</label>
    <div><select id="gemini-terminal-policy" className="field" value={policy?.mode ?? "ask"} disabled={!policy || saving}
      onChange={(event) => { if (policy) void save({ ...policy, mode: event.target.value as GeminiTerminalPolicy["mode"] }); }}>
      <option value="ask">每次询问</option>
      <option value="read-only">允许只读白名单</option>
      <option value="always">始终允许（Turbo）</option>
    </select></div>
    <span className="settings-hint">Planning 和「完全访问」会自动批准工具和终端命令；其他会话按这里的策略执行。</span>
    {policy?.mode === "read-only" && <div className="settings-row" role="group" aria-label="命令白名单">
      {GEMINI_TERMINAL_READERS.map((name) => <label key={name}><input type="checkbox" disabled={saving} checked={policy.allowlist.includes(name)}
        onChange={(event) => void save({ ...policy, allowlist: event.target.checked ? [...policy.allowlist, name] : policy.allowlist.filter((item) => item !== name) })} /> {name}</label>)}
    </div>}
    {error && <span className="form-error" role="alert">{error}</span>}
  </section>;
}
