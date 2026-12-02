import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import type { AccountUsage, UsageWindow } from "@amo-studio/protocol";
import { withoutHostEnv } from "../agent-env.js";
import { ANTIGRAVITY_PROFILE, type GeminiCommand } from "./install.js";

export const emptyAntigravityUsage = (note: string): AccountUsage => ({
  profileId: ANTIGRAVITY_PROFILE, label: "Gemini", windows: [], note, updatedAt: null,
});

const object = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const text = (v: unknown): string => typeof v === "string" ? v.trim() : "";
const windowNames = {
  daily: "每日额度", weekly: "每周额度", short: "5 小时额度",
} as const;
type Period = keyof typeof windowNames;

function periodOf(v: string): Period | undefined {
  const label = v.toLowerCase().replace(/[_-]/g, " ");
  if (/\b(?:daily|24\s*(?:h(?:ours?)?)|1\s*d(?:ay)?)\b/.test(label)) return "daily";
  if (/\b(?:weekly|7\s*d(?:ays?)?|1\s*w(?:eek)?|168\s*h(?:ours?)?)\b/.test(label)) return "weekly";
  if (/\b5\s*h(?:ours?)?\b/.test(label)) return "short";
  return undefined;
}

/** Only the CLI quota command is a source of account quotas. Prompt token usage never enters these windows. */
export function parseAntigravityUsage(out: string, at = new Date()): AccountUsage {
  const empty = () => emptyAntigravityUsage("Antigravity CLI 未返回可读取的 Gemini 账号额度。");
  let root: Record<string, unknown> | undefined;
  try { root = object(JSON.parse(out)); }
  catch { return empty(); }
  const payload = object(object(root?.command)?.data) ?? root;
  const data = object(payload?.quota) ?? payload;
  if (!Array.isArray(data?.groups)) return empty();

  const windows: Array<{ group: string; period: Period; window: UsageWindow }> = [];
  for (const entry of data.groups) {
    const group = object(entry);
    const name = text(group?.name);
    // Antigravity also reports a shared Claude/GPT pool. The Gemini card only reports Gemini groups.
    if (!/^gemini(?:[\s-]|$)/i.test(name) || !Array.isArray(group?.buckets)) continue;
    const groupLabel = /^[\w .()+/-]{1,65}$/.test(name) ? name : "Gemini";
    for (const entry of group.buckets) {
      const bucket = object(entry);
      if (!bucket || bucket.disabled === true) continue;
      const period = periodOf(text(bucket.window)) ?? periodOf(text(bucket.name));
      if (!period) continue;
      const fraction = bucket.remaining_fraction;
      const usedPercent = typeof fraction === "number" && fraction >= 0 && fraction <= 1 ? Math.round((1 - fraction) * 100) : null;
      const date = text(bucket.reset_time);
      const reset = /^\d{4}-\d{2}-\d{2}T/.test(date) ? Date.parse(date) : NaN;
      windows.push({ group: groupLabel, period, window: {
        label: windowNames[period], usedPercent, resetsAt: Number.isFinite(reset) ? new Date(reset).toISOString() : null,
      } });
    }
  }
  if (!windows.length) return empty();
  const missing = (["daily", "weekly"] as const).filter((p) => !windows.some((w) => w.period === p));
  const note = missing.length ? `Google 未提供${missing.map((p) => windowNames[p]).join("、")}。` : null;
  const unique = new Map<string, UsageWindow>();
  for (const { group, period, window } of windows) {
    if (windows.some((w) => w.group !== group && w.period === period)) window.label += ` · ${group}`;
    const old = unique.get(window.label);
    if (!old || (window.usedPercent ?? -1) > (old.usedPercent ?? -1)) unique.set(window.label, window);
  }
  const order = Object.values(windowNames);
  return { ...emptyAntigravityUsage(""), windows: [...unique.values()].sort((a, b) =>
    order.findIndex((p) => a.label.startsWith(p)) - order.findIndex((p) => b.label.startsWith(p))),
  note, updatedAt: at.toISOString() };
}

export function readAntigravityUsage(cli: GeminiCommand): Promise<AccountUsage> {
  return new Promise((resolve) => {
    const env = { ...withoutHostEnv(process.env), NO_BROWSER: "true" };
    const child = execFile(cli.command, [...cli.args, "usage", "--json"], {
      cwd: tmpdir(), env, windowsHide: true, timeout: 8_000, maxBuffer: 256 * 1024,
    }, (err, stdout, stderr) => {
      if (!err) return resolve(parseAntigravityUsage(stdout));
      // Do not expose raw CLI output; it can contain account information.
      const diagnostic = stdout + stderr;
      const note = /not currently available in your location/i.test(diagnostic)
        ? "Google 当前不在此地区提供 Antigravity，无法读取每日或每周额度。"
        : /sign.?in|log.?in|authenticat|unauthorized/i.test(diagnostic)
          ? "请在「设置 → 模型 → Gemini」登录 Google 账号后刷新额度。"
          : /unknown (?:command|flag)/i.test(diagnostic)
            ? "此版本的 Antigravity CLI 不支持额度查询，请更新后重试。"
            : "无法读取 Gemini 账号额度，请检查 Antigravity CLI 登录状态与网络后刷新。";
      resolve(emptyAntigravityUsage(note));
    });
    child.stdin?.end();
  });
}
