import { useState } from "react";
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
  return <section className="settings-section" aria-label={cli}>
    {legacy && <span className="settings-hint">个人 Google 账号请选左侧的 Gemini 渠道。此旧版入口适用于仍有权限的企业账号或付费 API。</span>}
    <div className="settings-row">
      <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void run("login")} data-testid="gemini-login">在终端登录</button>
      <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void run("check")} data-testid="gemini-recheck">重新检测</button>
    </div>
    <span className={status.error ? "form-error" : "settings-hint"} role={status.error ? "alert" : "status"} data-testid="gemini-status">{busy ? "处理中…" : status.text}</span>
  </section>;
}
