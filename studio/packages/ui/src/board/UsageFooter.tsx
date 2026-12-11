import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { AccountUsage, Session, UsageWindow } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { IconClock } from "../chat/icons.js";
import { useSettings } from "../settings/useSettings.js";
import { useProfiles } from "../lib/balance.js";
import { quotaLabel, quotaOf, shownWindows, supportsQuotaFooter } from "../lib/quota.js";
import { useDeviceTokens } from "../settings/useDeviceTokens.js";
import { fmtTokens } from "../settings/statsData.js";
import { OPEN_SETTINGS_EVENT } from "../mcp/shared.js";
import { readStored, writeStored, readStoredJson, writeStoredJson } from "../lib/stored.js";
import { useDeviceTokenVisible } from "../lib/deviceTokenVisible.js";

// Bottom of the left column: whether the Host runs and how much of the Claude subscription is used. One line folded
// (the highest use of the account in use); click for every window with what is left and when it resets.

// 左下角显示 Codex 个人、Gemini 和已登录的 Claude 订阅。
// 本机总 Token 的数值默认是 ***，设置 → 界面 里打开后才显示。

// Claude 多账号 (2026-11-03, the user): the Claude subscription shows one entry per account, each with 切换 (refused
// while a Claude session is at work). 2026-11-13 (the user, 方案 A of out/html/claude-usage-footer.html): folded, the
// account in use with what is left of it; open, every account as a card — the one in use tinted, without 切换 —, its
// windows side by side, its name at Claude and plan under the person's own name.

const OPEN_KEY = "amo.usageOpen";
const STORED_KEY = "amo.usage";
const REFRESH_MS = 5 * 60_000;

function readSavedUsage(): AccountUsage[] {
  const v = readStoredJson(STORED_KEY);
  return Array.isArray(v) ? (v as AccountUsage[]).filter((u) => Array.isArray(u?.windows) && u.windows.length > 0) : [];
}

/** Time until a reset, to the minute: "34m", "1h 34m", "3d 2h 5m"; "已重置" once past. */
export function resetIn(iso: string, now = new Date()): string {
  const mins = Math.ceil((new Date(iso).getTime() - now.getTime()) / 60_000);
  if (mins <= 0) return "已重置";
  const d = Math.floor(mins / (24 * 60));
  const h = Math.floor((mins % (24 * 60)) / 60);
  const m = mins % 60;
  return [d ? `${d}d` : "", d || h ? `${h}h` : "", `${m}m`].filter(Boolean).join(" ");
}

/** One entry of the list: a profile, or one of the Claude subscription's accounts. */
const keyOf = (u: AccountUsage) => (u.account ? `${u.profileId}|${u.account.id}` : u.profileId);

/** Whether a Claude subscription session is at work (switching accounts waits for it; the Host checks too). */
const claudeBusy = (sessions: readonly Session[]) =>
  sessions.some((s) => s.runtime === "claude" && s.profileId === "claude-subscription" && !s.archivedAt && s.kind !== "sub" && (s.status === "running" || s.status === "awaiting-approval" || s.status === "awaiting-answer"));

/** The highest known use of an account (of `windows`, default all of them); null when it told no percentages. */
export const peak = (u: AccountUsage, windows: readonly UsageWindow[] = u.windows) => {
  const known = windows.flatMap((w) => (w.usedPercent === null ? [] : [w.usedPercent]));
  return known.length ? Math.max(...known) : null;
};

/** "剩 63%"; "剩 —" when the account did not say. */
const leftText = (used: number | null) => (used === null ? "剩 —" : `剩 ${Math.max(0, 100 - used)}%`);

/** The time now, again every 30 seconds (the countdowns go to the minute). */
export function useNow(on: boolean): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!on) return;
    setNow(new Date());
    const t = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

export function UsageFooter({ link, live, sessions = [] }: { link: HostLink; live: boolean; sessions?: readonly Session[] }) {
  const [open, setOpen] = useState(() => readStored(OPEN_KEY) === "1");
  const [usage, setUsage] = useState<AccountUsage[]>(readSavedUsage);
  const [loading, setLoading] = useState(false);
  const now = useNow(open);
  const device = useDeviceTokens(link);
  const tokenOn = useDeviceTokenVisible();
  const settings = useSettings(link);
  const profiles = useProfiles(link);
  const shown = usage.filter((u) => supportsQuotaFooter(u.profileId, profiles?.find((p) => p.id === u.profileId)?.runtime) && quotaOf(settings, u.profileId).footer)
    .map((u) => ({ ...u, label: quotaLabel(u.profileId, u.label), windows: shownWindows(settings, u) }));
  const geminiIds = new Set(device.stats?.models.filter((m) => m.runtime === "gemini").map((m) => m.profileId));
  const geminiDays = device.stats?.days.filter((d) => d.source === "gemini-antigravity" || geminiIds.has(d.profileId)) ?? [];
  const geminiTokens = geminiDays.reduce((sum, d) => sum + d.input + d.cached + d.output + d.unclassified, 0);
  const accounts = shown.filter((u) => u.account);
  const [switching, setSwitching] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const busy = claudeBusy(sessions);

  const load = useCallback(
    (refresh: boolean) => {
      if (!link.url) return;
      setLoading(refresh);
      call(link, "GET /api/usage", {}, undefined, refresh ? { refresh: "1" } : {})
        .then((list) => {
          // A plain read without numbers keeps the numbers known from before.
          setUsage((cur) => list.map((u) => (u.windows.length || refresh || u.profileId === "gemini-antigravity" ? u : { ...(cur.find((c) => keyOf(c) === keyOf(u)) ?? u), ...(u.account ? { account: u.account } : {}) })));
          if (refresh) writeStoredJson(STORED_KEY, list);
        })
        .catch(() => undefined)
        .finally(() => setLoading(false));
    },
    [link],
  );

  useEffect(() => load(false), [load]);
  // Open: read the accounts now and every few minutes.
  useEffect(() => {
    if (!open) return;
    load(true);
    const t = setInterval(() => load(true), REFRESH_MS);
    return () => clearInterval(t);
  }, [open, load]);

  async function switchTo(u: AccountUsage) {
    if (!u.account) return;
    setSwitching(u.account.id);
    setSwitchError(null);
    try {
      await call(link, "PUT /api/claude-accounts/current", {}, { id: u.account.id });
      load(false);
    } catch (err) {
      setSwitchError(err instanceof HostApiError ? err.message : String(err));
    } finally {
      setSwitching(null);
    }
  }

  const toggle = () =>
    setOpen((v) => {
      writeStored(OPEN_KEY, v ? "0" : "1");
      return !v;
    });

  return (
    <div className={open ? "nav-footer open" : "nav-footer"}>
      <button type="button" className="device-token-total" data-testid="device-token-total"
        title={!tokenOn ? "数值已隐藏，在 设置 → 界面 里打开。点击查看来源。" : device.error ?? `本机可计量的累计 Token · 每 30 分钟更新${device.stats ? " · " + new Date(device.stats.generatedAt).toLocaleString() : ""}。点击查看来源。`}
        onClick={() => window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT, { detail: "stats" }))}>
        <span>本机总 Token 用量</span><b data-testid="device-token-value">{!tokenOn ? "***" : device.stats ? fmtTokens(device.stats.total) : device.error ? "未能读取" : "读取中…"}</b><span aria-hidden="true">›</span>
      </button>
      {open && (
        <div className="usage-list" data-testid="usage-list">
          {shown.length === 0 && <span className="usage-note">没有要显示的额度。在 设置 → 额度 里选。</span>}
          {shown.map((u) =>
            u.account ? (
              <AccountCard
                key={keyOf(u)}
                usage={u}
                now={now}
                action={
                  <button
                    type="button"
                    className="btn-ghost small usage-switch"
                    disabled={!!switching || busy}
                    title={busy ? "有 Claude 会话正在进行，等它结束（或停止）后再切换" : `切换到「${u.account.label}」：之后 Claude 订阅的会话都用这个账号`}
                    onClick={() => void switchTo(u)}
                    data-testid="usage-switch"
                  >
                    {switching === u.account.id ? "切换中…" : "切换"}
                  </button>
                }
              />
            ) : (
              <UsageAccount key={keyOf(u)} usage={u} now={now}>
                {u.profileId === "gemini-antigravity" && <div className="usage-win-line" data-testid="gemini-token-usage" title="AG 与本机 Antigravity 已记录的 Gemini Token，含换号前保存的用量；与 Google 账号额度分开。">
                  <span>本机 Gemini Token</span><b className="usage-left">{geminiDays.length ? (tokenOn ? fmtTokens(geminiTokens) : "***") : device.error ?? (device.stats ? "暂无记录" : "读取中…")}</b>
                </div>}
              </UsageAccount>
            ),
          )}
          {accounts.length > 1 && busy && <span className="usage-note">有 Claude 会话正在进行，结束（或停止）后才能切换。</span>}
          {switchError && (
            <span className="usage-note error" role="alert">
              {switchError}
            </span>
          )}
          <button type="button" className="link-btn" onClick={() => load(true)} disabled={loading}>
            {loading ? "正在读取…" : "刷新"}
          </button>
        </div>
      )}
      <button type="button" className="usage-toggle" aria-expanded={open} onClick={toggle} title={open ? "收起额度与用量" : "展开额度与用量"}>
        <span className={live ? "dot live" : "dot"} aria-hidden="true" />
        <span data-testid="host-status">{live ? "Host 运行中" : "Host 重新连接中…"}</span>
        <span className="usage-peaks">
          {shown.filter((u) => !u.account || u.account.current).map((u) => {
            // What is left of the tightest window (2026-11-13, the user: 折叠后显示当前账号余量); every window in the tip.
            const p = peak(u);
            const tip = [u.account ? `${u.label} · ${u.account.label}` : u.label, ...u.windows.map((w) => `${w.label} ${leftText(w.usedPercent)}${w.resetsAt ? ` · ${resetIn(w.resetsAt)} 后重置` : ""}`)].join("\n");
            return (
              <span key={keyOf(u)} className={p !== null && p >= 80 ? "hot" : undefined} title={tip} data-testid="usage-peak">
                {u.label} {p === null ? "—" : `${p >= 80 ? "! " : ""}${leftText(p)}`}
              </span>
            );
          })}
        </span>
      </button>
    </div>
  );
}

/**
 * One of the Claude subscription's accounts in the open list (方案 A, 2026-11-13): the person's name for it and, under
 * it, its name and plan at Claude; its windows side by side — the bar, what is left, when it resets. The one in use is
 * tinted and says so instead of `action` (切换).
 */
function AccountCard({ usage: u, now, action }: { usage: AccountUsage; now: Date; action: ReactNode }) {
  const a = u.account!;
  const who = [a.name && a.name !== a.label ? a.name : null, a.plan].filter(Boolean).join(" · ");
  return (
    <div className={a.current ? "usage-card current" : "usage-card"} data-testid="usage-account" data-account={a.id} data-current={a.current ? "1" : "0"}>
      <div className="usage-card-head">
        <b className="usage-card-name" title={a.email ? `${a.label} · ${a.email}` : a.label}>
          {a.label}
        </b>
        {a.current ? <span className="usage-card-tag">✓ 正在使用</span> : action}
      </div>
      {who && (
        <span className="usage-card-who" title={[a.name, a.email, a.plan].filter(Boolean).join(" · ")} data-testid="usage-account-who">
          {who}
        </span>
      )}
      {u.windows.length > 0 && (
        <div className="usage-card-grid" style={{ gridTemplateColumns: `repeat(${u.windows.length}, minmax(0, 1fr))` }}>
          {u.windows.map((w) => {
            const used = w.usedPercent;
            const hot = used !== null && used >= 80;
            return (
              <div key={w.label} className="usage-cell" data-testid="usage-window">
                <span className="usage-cell-label" title={w.label}>
                  {w.label}
                </span>
                <div className="usage-bar" aria-label={used === null ? `${w.label} 用量未知` : `${w.label} 已用 ${used}%`}>
                  {used !== null && <span className={hot ? "hot" : undefined} style={{ width: `${Math.min(100, used)}%` }} />}
                </div>
                <span className={hot ? "usage-cell-left hot" : "usage-cell-left"} title={used === null ? "账号没有告诉用了多少" : `已用 ${used}%`}>
                  {hot ? "! " : ""}
                  {leftText(used)}
                </span>
                {w.resetsAt && (
                  <span className="usage-cell-reset" title={`${new Date(w.resetsAt).toLocaleString()} 重置`} data-testid="usage-reset">
                    {resetIn(w.resetsAt, now)}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
      {u.note && <span className="usage-note">{u.note}</span>}
    </div>
  );
}

/** One subscription account in the open list: its windows (what is left, when it resets); `action`: 切换. Also the 远程 line's (RemoteBanner). */
export function UsageAccount({ usage: u, now, action, children }: { usage: AccountUsage; now: Date; action?: ReactNode; children?: ReactNode }) {
  const other = !!u.account && !u.account.current;
  return (
    <div className={other ? "usage-acct other" : "usage-acct"} data-testid="usage-account" data-account={u.account?.id} data-current={u.account ? (u.account.current ? "1" : "0") : undefined}>
      <b className="usage-acct-name" title={u.account ? `${u.label} · ${u.account.label}` : u.label}>
        {other ? u.account!.label : u.label}
      </b>
      <div className="usage-acct-body">
        {u.account && (
          <div className="usage-win-line usage-acct-who">
            <span className="usage-acct-label" title={u.account.label}>
              {u.account.current ? `✓ 正在使用 · ${u.account.label}` : "○ 未使用"}
            </span>
            {action}
          </div>
        )}
        {u.windows.map((w) => {
          const used = w.usedPercent;
          return (
            <div key={w.label} className="usage-win" data-testid="usage-window">
              <div className="usage-win-line">
                <span>{w.label}</span>
                <span className="usage-left" title={used === null ? "账号没有告诉用了多少" : `已用 ${used}%`}>
                  {used === null ? "剩 —" : `剩 ${Math.max(0, 100 - used)}%`}
                </span>
                {w.resetsAt && (
                  <span className="usage-reset" title={`${new Date(w.resetsAt).toLocaleString()} 重置`} data-testid="usage-reset">
                    <IconClock />
                    {resetIn(w.resetsAt, now)}
                  </span>
                )}
              </div>
              <div className="usage-bar" aria-label={used === null ? `${w.label} 用量未知` : `${w.label} 已用 ${used}%`}>
                {used !== null && <span className={used >= 80 ? "hot" : undefined} style={{ width: `${Math.min(100, used)}%` }} />}
              </div>
            </div>
          );
        })}
        {u.note && <span className="usage-note">{u.note}</span>}
        {children}
      </div>
    </div>
  );
}
