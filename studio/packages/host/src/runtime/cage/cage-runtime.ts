import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ApprovalDecision, Attachment, Id, ModelProfile, ProfileChoices, QuestionReply, Session, SessionOptions, Workspace } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";
import { CLAUDE_BUILTIN_MODELS } from "../choices.js";
import { lowerAgentPriority } from "../priority.js";
import { RuntimeBase, type ForkSpec, type SendMode, type SendOptions, type SessionRuntimeApi } from "../runtime.js";
import { assertSanitizedCageEnv, buildCageEnv, CAGE_MISSING_MESSAGE, findCageExecutable, resolveCageProjectDir, sanitizeCageStderr } from "./cage-env.js";
import { CageTurnStream } from "./cage-stream.js";

// Isolated chat command bridge for Lee-xeo/Claude-Cage (2026-12-03):
// - WorkStudio only sends plain user chat messages into `cage.exe claude` and renders streamed replies/tool progress.
// - Never imports CredentialReader, ClaudeAccounts, or claude-usage.ts; zero Windows->Anthropic HTTP requests.
// - Never passes Windows Claude env, language/locale, timezone, or network/proxy env vars into Cage.
// - Never falls back to host ClaudeRuntime; enforces global single-flight execution and post-cancel cooldown.

export interface CageSpawnOptions {
  cwd: string;
  env: Record<string, string>;
}

export type CageSpawner = (exe: string, args: readonly string[], options: CageSpawnOptions) => ChildProcess;
export type CagePreflight = (exe: string, env: Record<string, string>) => Promise<{ ok: true } | { ok: false; message: string }>;

export interface CageRuntimeOptions {
  store: Store;
  profiles: readonly ModelProfile[];
  now?: () => Date;
  /** Override path to `cage.exe` (tests / custom install). */
  executable?: string;
  /** Override Cage's already-selected host project directory (tests / explicit config). */
  projectDir?: string;
  /** Override Cage's config dir (`%USERPROFILE%\.claude-cage`) for tests. */
  cageConfigDir?: string;
  /** Base environment read ONLY through the strict whitelist in `buildCageEnv`. */
  baseEnv?: NodeJS.ProcessEnv;
  /** Cooldown after clicking 停止 before another turn may hit the same Cage session (ms). */
  cancelCooldownMs?: number;
  /** Optional preflight check before launching a turn (default: read-only `cage.exe status`). */
  preflight?: CagePreflight;
  /** Optional process spawner (tests inject mock child processes without touching real Cage). */
  spawner?: CageSpawner;
}

interface ActiveTurn {
  sessionId: Id;
  child: ChildProcess;
  stream: CageTurnStream;
  interrupted: boolean;
}

const CAGE_PERMISSION_OPTIONS = [
  { id: "cage-default", label: "遵循 Cage 配置", description: "由 Cage 内已配置的工程与权限执行，WorkStudio 不覆盖权限，也不操作 Cage 凭据" },
];

export class CageRuntime extends RuntimeBase implements SessionRuntimeApi {
  /** Global single-flight lock across the entire Host: at most one `cage.exe claude` turn at a time. */
  private active: ActiveTurn | null = null;
  /** Sessions that already completed or initialized a real session inside Cage (so subsequent turns use `--resume`). */
  private readonly established = new Set<Id>();
  /** Post-cancel cooldown timestamp (ms) per session to prevent overlapping guest `claude` writes after killing host `cage.exe`. */
  private readonly cooldownUntil = new Map<Id, number>();

  constructor(private readonly options: CageRuntimeOptions) {
    super(options.store, "cage", options.now, options.profiles);
    this.recoverAfterRestart();
  }

  private recoverAfterRestart(): void {
    for (const s of this.store.listSessions()) {
      if (s.runtime !== "cage") continue;
      if (this.store.findItems(s.id, "turn", {}, { limit: 1 }).length > 0) this.established.add(s.id);
      const cut = this.settleLeftovers(s.id, { approvals: true });
      if (cut || s.status === "running") this.setStatus(s.id, cut ? "interrupted" : "idle");
    }
  }

  async startSession(input: { taskId: Id | null; topicId: Id | null; profileId: Id; workspace: Workspace; title?: string; text?: string; options?: SessionOptions; resumeFrom?: string }): Promise<Session> {
    const profile = this.requireProfile(input.profileId);
    if (input.resumeFrom) throw Object.assign(new Error("安全隔离限制：禁止将本机原生对话导入 Cage 会话"), { code: "bad_request" });
    this.requireCageExe();
    const session = this.createSession({
      taskId: input.taskId,
      topicId: input.topicId,
      parentId: null,
      kind: "main",
      profileId: profile.id,
      workspaceId: input.workspace.id,
      title: input.title ?? "",
      runtimeRef: randomUUID(),
      options: input.options ?? {},
    });
    if (input.text) await this.sendMessage(session.id, input.text);
    return this.store.getSession(session.id)!;
  }

  async choices(profileId: Id): Promise<ProfileChoices> {
    this.requireProfile(profileId);
    return {
      profileId,
      models: CLAUDE_BUILTIN_MODELS,
      permissions: CAGE_PERMISSION_OPTIONS,
      defaultPermission: "cage-default",
      source: "builtin",
    };
  }

  async setOptions(sessionId: Id, options: SessionOptions): Promise<Session> {
    this.writable(sessionId);
    return this.updateSession(sessionId, { options });
  }

  async rename(sessionId: Id, title: string): Promise<Session> {
    const s = this.requireSession(sessionId);
    if (s.archivedAt) throw Object.assign(new Error("archived sessions cannot be renamed"), { code: "read_only" });
    return this.updateSession(sessionId, { title });
  }

  async sendMessage(sessionId: Id, text: string, images: readonly Attachment[] = [], _options: SendOptions = {}): Promise<{ mode: SendMode }> {
    const session = this.writable(sessionId);
    if (images.length > 0) {
      throw Object.assign(new Error("安全隔离限制：Cage 模式不支持直接传本机图片路径，避免泄露 Windows 路径信息"), { code: "bad_request" });
    }
    if (!text.trim()) throw Object.assign(new Error("消息内容不能为空"), { code: "bad_request" });

    if (this.active) {
      throw Object.assign(new Error("Cage 正在执行上一轮对话，请等待回复完成或先点击停止后再发送"), { code: "conflict" });
    }
    const until = this.cooldownUntil.get(sessionId) ?? 0;
    const nowMs = this.now().getTime();
    if (until > nowMs) {
      const waitSec = Math.max(1, Math.ceil((until - nowMs) / 1000));
      throw Object.assign(new Error(`上一轮刚停止，等待 Cage 内进程退出冷却中（约 ${waitSec} 秒后再发）`), { code: "conflict" });
    }

    const exe = this.requireCageExe();
    const projectDir = resolveCageProjectDir({
      ...(this.options.projectDir ? { projectDir: this.options.projectDir } : {}),
      ...(this.options.cageConfigDir ? { cageConfigDir: this.options.cageConfigDir } : {}),
      ...(this.options.baseEnv ? { baseEnv: this.options.baseEnv } : {}),
    });
    if (!projectDir) {
      throw Object.assign(new Error("未在 Cage 中检测到已选好的工程目录：请先在 Cage 工作台打开对应工程后再发送"), { code: "bad_request" });
    }

    const env = buildCageEnv(exe, this.options.baseEnv);
    assertSanitizedCageEnv(env);

    // Read-only pre-flight check: verify Cage VM is already running; never auto-login or fall back to host Claude.
    const check = this.options.preflight ? await this.options.preflight(exe, env) : await defaultPreflight(exe, env);
    if (!check.ok) {
      throw Object.assign(new Error(check.message), { code: "runtime_error" });
    }

    if (!session.title) this.updateSession(sessionId, { title: text.trim().slice(0, 60) });
    this.appendItem(sessionId, { type: "user", text }, { method: "user" });

    const turnId = randomUUID();
    const turnItem = this.appendItem(sessionId, { type: "turn", turnId, state: "running", startedAt: this.now().toISOString() }, { method: "turn/start", turnId });
    this.setStatus(sessionId, "running");

    const args = this.buildArgs(session);
    const spawner = this.options.spawner ?? defaultSpawner;
    let child: ChildProcess;
    try {
      child = spawner(exe, args, { cwd: projectDir, env });
    } catch (err) {
      const msg = sanitizeCageStderr(err instanceof Error ? err.message : String(err));
      this.updateItem(turnItem.id, (it) => (it.type === "turn" ? { ...it, state: "failed", endedAt: this.now().toISOString(), error: msg } : it));
      this.appendItem(sessionId, { type: "error", message: `无法启动 Cage CLI：${msg}` }, { method: "spawn_error" });
      this.setStatus(sessionId, "error");
      throw Object.assign(new Error(`无法启动 Cage CLI：${msg}`), { code: "runtime_error" });
    }

    const stream = new CageTurnStream(this.makeCore(), sessionId, turnItem.id, {
      onSessionId: (cageSid) => {
        this.established.add(sessionId);
        const cur = this.store.getSession(sessionId);
        if (cur && cur.runtimeRef !== cageSid) this.updateSession(sessionId, { runtimeRef: cageSid });
      },
    });

    const active: ActiveTurn = { sessionId, child, stream, interrupted: false };
    this.active = active;

    let stderrTail = "";
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (this.active !== active) return;
      stream.push(chunk);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-4000);
    });

    const finish = (code: number | null, spawnErr?: Error) => {
      if (this.active === active) this.active = null;
      stream.end();

      if (active.interrupted) {
        stream.finishFallback("interrupted");
        this.setStatus(sessionId, "idle");
        return;
      }

      if (spawnErr) {
        const msg = sanitizeCageStderr(spawnErr.message);
        stream.finishFallback("failed", msg);
        this.appendItem(sessionId, { type: "error", message: `Cage 通信异常：${msg}` }, { method: "error" });
        this.setStatus(sessionId, "error");
        return;
      }

      if (stream.isSettled) {
        this.established.add(sessionId);
        this.setStatus(sessionId, stream.resultError ? "error" : "idle");
        return;
      }

      const cleanedErr = sanitizeCageStderr(stderrTail);
      if (code === 0) {
        this.established.add(sessionId);
        stream.finishFallback("completed");
        this.setStatus(sessionId, "idle");
      } else {
        const msg = cleanedErr || `Cage CLI 异常退出（退出码 ${code ?? "未知"}），未回退到本机 Claude`;
        stream.finishFallback("failed", msg);
        this.appendItem(sessionId, { type: "error", message: msg }, { method: "exit" });
        this.setStatus(sessionId, "error");
      }
    };

    child.once("error", (err) => finish(null, err));
    child.once("close", (code) => finish(code));

    // Send ONLY the user's raw text via stdin; never append Windows timestamps, host paths, or AMO role cards.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(text, "utf8");

    return { mode: "start" };
  }

  async interrupt(sessionId: Id): Promise<void> {
    this.requireSession(sessionId);
    const active = this.active;
    if (!active || active.sessionId !== sessionId) return;
    active.interrupted = true;
    const cooldownMs = this.options.cancelCooldownMs ?? 3_000;
    if (cooldownMs > 0) this.cooldownUntil.set(sessionId, this.now().getTime() + cooldownMs);
    killProcessTree(active.child);
    active.stream.finishFallback("interrupted");
    this.active = null;
    this.setStatus(sessionId, "idle");
  }

  async fork(_sessionId: Id, _spec?: ForkSpec): Promise<Session> {
    throw Object.assign(new Error("安全隔离限制：Cage 会话不支持分支，请直接新建 Cage 对话"), { code: "read_only" });
  }

  async archive(sessionId: Id): Promise<Session[]> {
    const changed = this.archiveTree(sessionId);
    await this.putAway(changed);
    return changed;
  }

  async putAway(sessions: readonly Session[]): Promise<void> {
    for (const s of sessions) {
      if (this.active?.sessionId === s.id) await this.interrupt(s.id);
    }
  }

  async takeBack(): Promise<void> {}
  async unarchive(sessionId: Id): Promise<Session[]> {
    return this.unarchiveTree(sessionId);
  }

  async respondApproval(_sessionId: Id, _approvalId: string, _decision: ApprovalDecision): Promise<void> {
    throw Object.assign(new Error("Cage 模式下由 Cage 内部执行，WorkStudio 不代理工具审批"), { code: "bad_request" });
  }

  async answerQuestion(_sessionId: Id, _itemId: Id, _reply: QuestionReply): Promise<void> {
    throw Object.assign(new Error("Cage 模式下请直接在聊天框回复消息"), { code: "bad_request" });
  }

  async attachInfo(_sessionId: Id): Promise<{ url: string; token: string; threadId: string }> {
    throw Object.assign(new Error("Cage 会话请在 Cage 工作台内查看，不支持在 Windows 终端接管"), { code: "bad_request" });
  }

  setWriter(sessionId: Id, writer: Session["writer"]): Session {
    return this.updateSession(sessionId, { writer });
  }

  async closeAll(): Promise<void> {
    if (this.active) await this.interrupt(this.active.sessionId);
  }

  /**
   * Builds CLI arguments for `cage.exe claude`:
   * - Never passes `--system-prompt` / `--append-system-prompt` (no third-party harness spoofing)
   * - Locks `--strict-mcp-config` and `--setting-sources user` so host MCP/project hooks cannot contaminate Cage
   * - Uses `--session-id` on first turn and `--resume` on subsequent turns for session continuity inside Cage
   */
  private buildArgs(session: Session): string[] {
    const args = ["claude", "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--strict-mcp-config", "--setting-sources", "user"];
    const model = session.options.model?.trim();
    if (model && model !== "default") args.push("--model", model);
    const effort = session.options.effort?.trim();
    if (effort) args.push("--effort", effort);
    if (session.runtimeRef) {
      if (this.established.has(session.id)) args.push("--resume", session.runtimeRef);
      else args.push("--session-id", session.runtimeRef);
    }
    return args;
  }

  private requireProfile(profileId: Id): ModelProfile {
    const p = this.options.profiles.find((x) => x.id === profileId && x.runtime === "cage");
    if (!p) throw Object.assign(new Error(`未知的 Cage 渠道 ${profileId}`), { code: "bad_request" });
    return p;
  }

  private requireCageExe(): string {
    const exe = findCageExecutable({
      ...(this.options.executable ? { executable: this.options.executable } : {}),
      ...(this.options.baseEnv ? { baseEnv: this.options.baseEnv } : {}),
    });
    if (!exe) throw Object.assign(new Error(CAGE_MISSING_MESSAGE), { code: "runtime_error" });
    return exe;
  }
}

function defaultSpawner(exe: string, args: readonly string[], options: CageSpawnOptions): ChildProcess {
  const child = spawn(exe, [...args], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  lowerAgentPriority(child.pid, options.env);
  return child;
}

async function defaultPreflight(exe: string, env: Record<string, string>): Promise<{ ok: true } | { ok: false; message: string }> {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let done = false;
    const finish = (res: { ok: true } | { ok: false; message: string }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(res);
    };
    const child = spawn(exe, ["status"], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (s: string) => (out += s));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (s: string) => (err += s));
    child.once("error", (e) => finish({ ok: false, message: `无法检查 Cage 状态：${sanitizeCageStderr(e.message)}` }));
    child.once("close", (code) => {
      const combined = `${out}\n${err}`.toLowerCase();
      if (code === 0 && !/\bstopped\b|未启动|已停止|not running/.test(combined)) {
        finish({ ok: true });
      } else {
        finish({ ok: false, message: "Cage 虚拟机当前未运行或未就绪：请先在 Cage 工作台启动环境并确认代理出口绿灯后再发消息" });
      }
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // already exited
      }
      finish({ ok: false, message: "检查 Cage 运行状态超时：请先确认 Cage 工作台已正常启动" });
    }, 5_000);
    timer.unref?.();
  });
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  try {
    if (process.platform === "win32" && pid) {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      killer.on("error", () => undefined);
    }
    child.kill();
  } catch {
    // already exited
  }
}
