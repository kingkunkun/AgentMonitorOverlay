import { execFile } from "node:child_process";
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GeminiCommand } from "./install.js";

const NEON = "gemini-4-neon";
const TOPICS = ["今天如何多走几分钟", "工作间隙活动身体", "把健康留在日程里", "安排一次轻松的户外活动", "休息一下再做最重要的事", "把难事拆成一个小动作"];
const SETUP = JSON.stringify({
  toolPermission: "strict",
  allowNonWorkspaceAccess: false,
  permissions: { deny: ["read_file(*)", "write_file(*)", "command(*)", "unsandboxed(*)", "read_url(*)", "execute_url(*)", "download_url(*)", "mcp(*)"] },
});
const ENV = /^(PATH|PATHEXT|TEMP|TMP|TMPDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|COMSPEC|LANG|LC_ALL)$/i;
const object = (v: unknown): Record<string, unknown> | undefined => v !== null && typeof v === "object" ? v as Record<string, unknown> : undefined;

/** The CLI documents the init/step_update/result events. Only a clean text run under strict permissions may surface. */
export function parseWelcomeTip(stdout: string): string | null {
  let strict = false, reply: unknown;
  try {
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const e = object(JSON.parse(line));
      if (e?.event === "init") {
        const init = object(e.init);
        strict = init?.permission_mode === "strict" && init.model === NEON;
      }
      if (e?.event === "step_update") {
        const step = object(e.step_update);
        if (step?.step_type === "tool" || step?.tool_name || step?.tool_info || step?.subagent_info) return null;
      }
      if (e?.event === "result") {
        const result = object(e.result);
        if (result?.status === "SUCCESS") reply = result.response;
      }
    }
  } catch { return null; }
  if (!strict || typeof reply !== "string") return null;
  const clean = reply.trim().replace(/^[「“"]|[」”"]$/g, "").trim();
  return /[\u3400-\u9fff]/.test(clean) && !/[\r\n\p{Cc}\p{Cf}<>`*#]|https?:\/\//u.test(clean) && [...clean].length >= 6 && [...clean].length <= 48 ? clean : null;
}

async function generate(cli: GeminiCommand, topic: string, signal: AbortSignal): Promise<string | null> {
  const cwd = await mkdtemp(join(tmpdir(), "ag-welcome-"));
  try {
    // This request has its own empty workspace and per-run permissions. It receives no composer, profile settings or MCP.
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => ENV.test(k))), NO_BROWSER: "true" };
    const prompt = `写一句给新聊天页看的简短中文建议，主题：${topic}。侧重健康、运动或可立即开始的小行动，语气自然具体，12 到 32 字。不要医疗判断、标题、列表、Markdown 或解释；不要使用任何工具。只输出建议。`;
    return await new Promise<string | null>((resolve) => {
      const child = execFile(cli.command, [...cli.args, "--model", NEON, "--effort", "low", "--mode", "plan", "--sandbox", "--settings", SETUP,
        "--disable-slash-commands", "--output-format", "stream-json", "--print-timeout", "12s", "-p", prompt],
      { cwd, env, signal, encoding: "utf8", windowsHide: true, timeout: 14_000, maxBuffer: 128 * 1024 }, (err, stdout) => {
        resolve(err ? null : parseWelcomeTip(stdout));
      });
      child.stdin?.end();
    });
  } finally { await rmdir(cwd).catch(() => undefined); }
}

export class NeonWelcome {
  private readonly stop = new AbortController();
  private pending?: Promise<string | null>;
  private lastAttempt = 0;
  private lastTip: string | null = null;
  private nextTopic = Math.floor(Math.random() * TOPICS.length);

  tip(cli: GeminiCommand | null): Promise<string | null> {
    if (!cli?.antigravity || this.stop.signal.aborted) return Promise.resolve(null);
    if (this.pending) return this.pending;
    if (Date.now() - this.lastAttempt < 2000) return Promise.resolve(null);
    this.lastAttempt = Date.now();
    const topic = TOPICS[this.nextTopic++ % TOPICS.length]!;
    this.pending = generate(cli, topic, this.stop.signal).then(text => {
      if (!text || text === this.lastTip) return null;
      return this.lastTip = text;
    }).catch(() => null).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  async close(): Promise<void> { this.stop.abort(); await this.pending; }
}
