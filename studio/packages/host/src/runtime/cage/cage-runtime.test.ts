import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelProfile } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { CodexRuntime } from "../codex/codex-runtime.js";
import { FakeServers } from "../codex/fake-servers.test-support.js";
import { RuntimeRouter } from "../runtime.js";
import { CAGE_CLAUDE_PROFILE_ID, CLAUDE_SUBSCRIPTION_PROFILE_ID } from "../profiles.js";
import { assertSanitizedCageEnv, buildCageEnv, resolveCageProjectDir, sanitizeCageStderr } from "./cage-env.js";
import { aggregateClaudeJsonlText, CAGE_GUEST_STATS_SCRIPT, syncCageExternalStats } from "./cage-external-stats.js";
import { CageRuntime, type CageSpawnOptions } from "./cage-runtime.js";

// Isolation & token-aggregation tests for CageRuntime (2026-12-03).
// Runs entirely with mock child processes in temp dirs; never invokes real cage.exe or touches real credentials.

const PROFILES: ModelProfile[] = [
  { id: "codex-default", label: "GPT", runtime: "codex", provider: null, model: null },
  { id: CLAUDE_SUBSCRIPTION_PROFILE_ID, label: "Claude", runtime: "claude", provider: "anthropic", model: null },
  { id: CAGE_CLAUDE_PROFILE_ID, label: "Cage · Claude", runtime: "cage", provider: null, model: null },
];

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  pid = 424242;
  killed = false;
  stdinText = "";

  constructor() {
    super();
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      this.stdinText += chunk;
    });
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

let root: string;
let fakeExe: string;
let cageProject: string;
let cageConfig: string;
let store: Store;
let servers: FakeServers;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-cage-"));
  fakeExe = join(root, "cage-bin", "cage.exe");
  cageProject = join(root, "cage-project");
  cageConfig = join(root, ".claude-cage");
  mkdirSync(join(root, "cage-bin"), { recursive: true });
  mkdirSync(cageProject, { recursive: true });
  mkdirSync(cageConfig, { recursive: true });
  writeFileSync(fakeExe, "mock");
  writeFileSync(join(cageConfig, "projects.json"), JSON.stringify([{ id: "p1", path: cageProject, active: true }]));
  writeFileSync(join(cageConfig, "workbench.json"), JSON.stringify({ activeProjectId: "p1" }));
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(PROFILES.filter((p) => p.runtime === "codex"));
});

afterEach(async () => {
  store?.close();
  await servers?.close();
  removeTempDir(root);
});

describe("cage isolation controls", () => {
  it("strips Windows Claude, language/locale, timezone, and network/proxy env vars via strict whitelist", () => {
    const poisoned: NodeJS.ProcessEnv = {
      SystemRoot: "C:\\Windows",
      WINDIR: "C:\\Windows",
      USERPROFILE: "C:\\Users\\Tester",
      LOCALAPPDATA: "C:\\Users\\Tester\\AppData\\Local",
      TEMP: "C:\\Temp",
      PATH: "C:\\Users\\Tester\\.local\\bin;C:\\ClashVerge;C:\\Windows\\System32",
      // Must NEVER reach Cage:
      ANTHROPIC_API_KEY: "sk-ant-secret",
      ANTHROPIC_BASE_URL: "https://evil.local",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret",
      CLAUDE_CONFIG_DIR: "C:\\Users\\Tester\\.claude",
      MCP_TOKEN: "mcp-secret",
      AMO_STUDIO_DATA_DIR: "D:\\WorkStudio\\.data",
      ELECTRON_RUN_AS_NODE: "1",
      LANG: "zh_CN.UTF-8",
      LANGUAGE: "zh_CN:zh",
      LC_ALL: "zh_CN.UTF-8",
      LC_CTYPE: "zh_CN.UTF-8",
      CAGE_LANGUAGE: "zh-CN",
      PYTHONUTF8: "1",
      PYTHONIOENCODING: "utf-8",
      TZ: "Asia/Shanghai",
      HTTP_PROXY: "http://127.0.0.1:7897",
      HTTPS_PROXY: "http://127.0.0.1:7897",
      http_proxy: "http://127.0.0.1:7897",
      https_proxy: "http://127.0.0.1:7897",
      ALL_PROXY: "socks5://127.0.0.1:7897",
      NO_PROXY: "localhost,127.0.0.1",
      NODE_EXTRA_CA_CERTS: "C:\\corp-ca.pem",
      COMPUTERNAME: "MY-WIN-PC",
      USERNAME: "RealWinUser",
    };

    const clean = buildCageEnv(fakeExe, poisoned);
    expect(() => assertSanitizedCageEnv(clean)).not.toThrow();

    // Whitelisted Windows basics remain
    expect(clean.SystemRoot).toBe("C:\\Windows");
    expect(clean.USERPROFILE).toBe("C:\\Users\\Tester");
    expect(clean.PATH).not.toContain("ClashVerge");
    expect(clean.PATH).not.toContain(".local\\bin");
    expect(clean.PATH).toContain(join(root, "cage-bin"));

    // All 5 forbidden categories are completely absent
    for (const forbidden of [
      "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR",
      "MCP_TOKEN", "AMO_STUDIO_DATA_DIR", "ELECTRON_RUN_AS_NODE",
      "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "CAGE_LANGUAGE", "PYTHONUTF8", "PYTHONIOENCODING",
      "TZ", "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "NO_PROXY",
      "NODE_EXTRA_CA_CERTS", "COMPUTERNAME", "USERNAME",
    ]) {
      expect(clean[forbidden]).toBeUndefined();
    }
  });

  it("resolves Cage's already-selected project dir from workbench.json/projects.json without reading credentials", () => {
    expect(resolveCageProjectDir({ cageConfigDir: cageConfig })).toBe(cageProject);
    // Also verify exact Cage v0.2.3 schema: workbench.json { workspace } + projects.json { paths, groups }
    const v023Cfg = join(root, "v023-cage-cfg");
    mkdirSync(v023Cfg);
    writeFileSync(join(v023Cfg, "workbench.json"), JSON.stringify({ workspace: cageProject, auto_timezone: true, auto_language: true }));
    writeFileSync(join(v023Cfg, "projects.json"), JSON.stringify({ paths: [cageProject], groups: [{ workspace: cageProject, folders: [cageProject] }] }));
    expect(resolveCageProjectDir({ cageConfigDir: v023Cfg })).toBe(cageProject);

    const emptyConfig = join(root, "empty-cage-cfg");
    mkdirSync(emptyConfig);
    expect(resolveCageProjectDir({ cageConfigDir: emptyConfig })).toBeNull();
  });

  it("redacts tokens, proxy URLs and emails from stderr diagnostics", () => {
    const raw = "failed Bearer eyJ123.abc sk-ant-api03-XYZ via socks5://user:pass@1.2.3.4:7890 for alice@example.com";
    const safe = sanitizeCageStderr(raw);
    expect(safe).not.toContain("eyJ123");
    expect(safe).not.toContain("sk-ant-");
    expect(safe).not.toContain("1.2.3.4");
    expect(safe).not.toContain("alice@example.com");
    expect(safe).toContain("[redacted]");
    expect(safe).toContain("[redacted-key]");
    expect(safe).toContain("[redacted-url]");
    expect(safe).toContain("[redacted-email]");
  });

  it("streams UTF-8 text, tool progress, multi-turn --resume, and blocks host fallback / role updates / cross-channel continuation", async () => {
    const calls: Array<{ exe: string; args: readonly string[]; opts: CageSpawnOptions; child: FakeChild }> = [];
    const cage = new CageRuntime({
      store,
      profiles: PROFILES,
      executable: fakeExe,
      cageConfigDir: cageConfig,
      baseEnv: {
        SystemRoot: "C:\\Windows",
        USERPROFILE: "C:\\Users\\Tester",
        LANG: "zh_CN.UTF-8",
        TZ: "Asia/Shanghai",
        HTTPS_PROXY: "http://127.0.0.1:7897",
        ANTHROPIC_API_KEY: "sk-ant-host-leak",
      },
      cancelCooldownMs: 5000,
      preflight: async () => ({ ok: true }),
      spawner: (exe, args, opts) => {
        const child = new FakeChild();
        calls.push({ exe, args, opts, child });
        return child as unknown as ChildProcess;
      },
    });
    const codex = new CodexRuntime({ store, servers, profiles: PROFILES });
    const router = new RuntimeRouter(store, PROFILES, { codex, cage });
    const host = new HostService(store, router, PROFILES, { commonDir: join(root, "common") });

    const wsAlpha = join(root, "ws-alpha");
    mkdirSync(wsAlpha, { recursive: true });
    const ws = host.projects.addWorkspace({ path: wsAlpha });
    const { task, session } = await host.tasks.createTask({ title: "Cage 指挥", workspaceId: ws.id, firstSession: { profileId: CAGE_CLAUDE_PROFILE_ID } });
    expect(session).toBeTruthy();

    // Send turn 1 through HostService.sessions.sendMessage (verifies composeRoleUpdate is skipped!)
    await host.sessions.sendMessage(session!.id, "帮我检查一下登录模块");
    expect(calls).toHaveLength(1);
    const turn1 = calls[0]!;
    expect(turn1.opts.cwd).toBe(cageProject); // Uses Cage's already-selected project, NOT ws-alpha
    expect(turn1.opts.env.LANG).toBeUndefined();
    expect(turn1.opts.env.TZ).toBeUndefined();
    expect(turn1.opts.env.HTTPS_PROXY).toBeUndefined();
    expect(turn1.opts.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(turn1.args).not.toContain("--system-prompt");
    expect(turn1.args).not.toContain("--append-system-prompt");
    expect(turn1.args).toContain("--strict-mcp-config");
    expect(turn1.args).toContain("--setting-sources");
    expect(turn1.args).toContain("--session-id");

    // Global single-flight lock rejects concurrent second send
    await expect(host.sessions.sendMessage(session!.id, "并发测试")).rejects.toThrow(/正在执行上一轮/);

    // Emit split multi-byte UTF-8 JSON stream + tool progress + final result with usage
    const initLine = JSON.stringify({ type: "system", subtype: "init", session_id: "cage-sid-001", model: "claude-sonnet-4-6" }) + "\n";
    const deltaStart = JSON.stringify({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text" } } }) + "\n";
    const chineseBuf = Buffer.from(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "你好，已在 Cage 内检查完毕" } } }) + "\n", "utf8");
    const toolUseLine = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "你好，已在 Cage 内检查完毕" }, { type: "tool_use", id: "tu-1", name: "Read", input: { file_path: "src/login.ts" } }] } }) + "\n";
    const toolResLine = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-1", content: "ok" }] } }) + "\n";
    const resultLine = JSON.stringify({
      type: "result",
      subtype: "success",
      session_id: "cage-sid-001",
      is_error: false,
      usage: { input_tokens: 1000, cache_read_input_tokens: 4000, cache_creation_input_tokens: 200, output_tokens: 300 },
    }) + "\n";

    turn1.child.stdout.write(initLine + deltaStart);
    // Split mid-UTF8 character on purpose
    turn1.child.stdout.write(chineseBuf.subarray(0, 79));
    turn1.child.stdout.write(chineseBuf.subarray(79));
    turn1.child.stdout.write(toolUseLine + toolResLine + resultLine);
    turn1.child.emit("close", 0);

    // Wait a tick for stdin flush
    await new Promise((r) => setTimeout(r, 10));
    expect(turn1.child.stdinText).toBe("帮我检查一下登录模块"); // Pure raw user text, zero AMO role tags!

    const items = store.listItems(session!.id);
    const agent = items.find((i) => i.type === "agent");
    expect(agent && agent.type === "agent" ? agent.markdown : "").toBe("你好，已在 Cage 内检查完毕");
    const tool = items.find((i) => i.type === "tool");
    expect(tool && tool.type === "tool" ? tool.status : "").toBe("completed");
    const turn = items.find((i) => i.type === "turn");
    expect(turn && turn.type === "turn" ? turn.usage : null).toEqual({ input: 5200, cachedInput: 4000, output: 300, reasoning: 0 });
    expect(store.getSession(session!.id)?.runtimeRef).toBe("cage-sid-001");

    // Turn 2 must use --resume cage-sid-001
    await host.sessions.sendMessage(session!.id, "继续优化");
    expect(calls).toHaveLength(2);
    expect(calls[1]!.args).toContain("--resume");
    expect(calls[1]!.args).toContain("cage-sid-001");

    // Interrupt triggers cooldown lock
    await host.sessions.interrupt(session!.id);
    expect(calls[1]!.child.killed).toBe(true);
    await expect(host.sessions.sendMessage(session!.id, "立刻重发")).rejects.toThrow(/冷却/);

    // Cross-channel continuation & fork between host channels and Cage are blocked in code
    await expect(host.sessions.continueWithModel(session!.id, "codex-default")).rejects.toThrow(/安全隔离限制/);
    await expect(host.sessions.fork(session!.id, "codex-default")).rejects.toThrow(/安全隔离限制/);
    const codexSession = await host.tasks.addSession(task.id, { profileId: "codex-default" });
    await expect(host.sessions.continueWithModel(codexSession.id, CAGE_CLAUDE_PROFILE_ID)).rejects.toThrow(/安全隔离限制/);
    await expect(host.sessions.fork(codexSession.id, CAGE_CLAUDE_PROFILE_ID)).rejects.toThrow(/安全隔离限制/);
  });

  it("blocks local image attachments and fails closed on preflight or non-zero exit without falling back to host Claude", async () => {
    let hostClaudeCalls = 0;
    const fakeHostClaude = {
      on: () => fakeHostClaude,
      sendMessage: async () => {
        hostClaudeCalls += 1;
        return { mode: "start" as const };
      },
    };
    let preflightOk = false;
    const cage = new CageRuntime({
      store,
      profiles: PROFILES,
      executable: fakeExe,
      cageConfigDir: cageConfig,
      preflight: async () => (preflightOk ? { ok: true } : { ok: false, message: "Cage 虚拟机当前未运行" }),
      spawner: () => {
        const child = new FakeChild();
        setTimeout(() => {
          child.stderr.write("proxy failed Bearer tok-12345 at http://1.2.3.4:7897");
          child.emit("close", 1);
        }, 5);
        return child as unknown as ChildProcess;
      },
    });
    const router = new RuntimeRouter(store, PROFILES, { cage, claude: fakeHostClaude as never });
    const host = new HostService(store, router, PROFILES, { commonDir: join(root, "common") });
    const wsDir = join(root, "ws-fail");
    mkdirSync(wsDir, { recursive: true });
    const ws = host.projects.addWorkspace({ path: wsDir });
    const { session } = await host.tasks.createTask({ title: "失败隔离", workspaceId: ws.id, firstSession: { profileId: CAGE_CLAUDE_PROFILE_ID } });

    // Local image attachments are rejected before touching Cage
    await expect(cage.sendMessage(session!.id, "看图", [{ id: "a1", name: "a.png", mime: "image/png", size: 10, path: "C:\\Users\\RealUser\\a.png", createdAt: new Date().toISOString() }])).rejects.toThrow(/安全隔离限制/);

    // Preflight failure blocks send without fallback
    await expect(host.sessions.sendMessage(session!.id, "你好")).rejects.toThrow(/未运行/);
    expect(hostClaudeCalls).toBe(0);

    // Non-zero exit marks session error with redacted stderr, still zero host Claude fallback
    preflightOk = true;
    await host.sessions.sendMessage(session!.id, "重试");
    await new Promise((r) => setTimeout(r, 30));
    expect(hostClaudeCalls).toBe(0);
    expect(store.getSession(session!.id)?.status).toBe("error");
    const errItem = store.listItems(session!.id).find((i) => i.type === "error");
    expect(errItem && errItem.type === "error" ? errItem.message : "").toContain("[redacted]");
    expect(errItem && errItem.type === "error" ? errItem.message : "").not.toContain("tok-12345");
    expect(errItem && errItem.type === "error" ? errItem.message : "").not.toContain("1.2.3.4");
  });
});

describe("cage token stats aggregation into Claude", () => {
  it("guest script never references credential or account files and aggregates pure numbers deduplicated by message.id", () => {
    expect(CAGE_GUEST_STATS_SCRIPT).not.toContain(".credentials.json");
    expect(CAGE_GUEST_STATS_SCRIPT).not.toContain(".claude.json");
    expect(CAGE_GUEST_STATS_SCRIPT).toContain('".claude","projects"');

    const jsonl = [
      JSON.stringify({ type: "user", timestamp: "2026-12-03T08:00:00.000Z", message: { content: "SECRET PROMPT SHOULD NOT APPEAR" } }),
      JSON.stringify({ type: "assistant", timestamp: "2026-12-03T08:01:00.000Z", message: { id: "msg_1", content: [{ type: "thinking", thinking: "secret" }], usage: { input_tokens: 100, cache_read_input_tokens: 500, cache_creation_input_tokens: 50, output_tokens: 10 } } }),
      // Second block for same message.id with final higher output_tokens
      JSON.stringify({ type: "assistant", timestamp: "2026-12-03T08:01:05.000Z", message: { id: "msg_1", content: [{ type: "text", text: "secret reply" }], usage: { input_tokens: 100, cache_read_input_tokens: 500, cache_creation_input_tokens: 50, output_tokens: 80 } } }),
      JSON.stringify({ type: "assistant", timestamp: "2026-12-03T08:20:00.000Z", message: { id: "msg_2", usage: { input_tokens: 200, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 40 } } }),
    ].join("\n");

    const buckets = aggregateClaudeJsonlText("ext-sid-1", jsonl);
    expect(buckets).toEqual([
      { sessionRef: "ext-sid-1", bucketUtc: "2026-12-03T08:00:00Z", input: 1850, cachedInput: 1500, output: 120, turns: 2 },
    ]);
    expect(JSON.stringify(buckets)).not.toContain("SECRET");
  });

  it("merges WorkStudio Cage turns + external Cage Claude Code sessions into Claude without double-counting", async () => {
    const envCaptured: Record<string, string>[] = [];
    const syncFn = () =>
      syncCageExternalStats(store, {
        executable: fakeExe,
        baseEnv: { SystemRoot: "C:\\Windows", TZ: "Asia/Shanghai", LANG: "zh_CN.UTF-8", HTTPS_PROXY: "http://127.0.0.1:7897", ANTHROPIC_API_KEY: "sk-ant-nope" },
        isRunning: async (_exe, env) => {
          envCaptured.push(env);
          return true;
        },
        runner: async (_exe, _args, env) => {
          envCaptured.push(env);
          return {
            code: 0,
            stdout: JSON.stringify({
              entries: [
                // Same sessionRef as WorkStudio's Cage session -> MUST be deduplicated!
                { sessionRef: "ws-cage-sid", bucketUtc: "2026-12-03T02:00:00Z", input: 5200, cachedInput: 4000, output: 300, turns: 1 },
                // External Cage terminal / mobile Claude Code session -> MUST be merged into Claude!
                { sessionRef: "cage-terminal-sid", bucketUtc: "2026-12-03T03:00:00Z", input: 3000, cachedInput: 2000, output: 200, turns: 2 },
              ],
            }),
          };
        },
      });

    const codex = new CodexRuntime({ store, servers, profiles: PROFILES });
    const host = new HostService(store, codex, PROFILES, { commonDir: join(root, "common"), syncCageStats: syncFn });
    const wsStats = join(root, "ws-stats");
    mkdirSync(wsStats, { recursive: true });
    const ws = host.projects.addWorkspace({ path: wsStats });
    const task = (await host.tasks.createTask({ title: "统计测试", workspaceId: ws.id })).task;

    // 1) Existing local Claude turn
    const localClaude = store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "claude", profileId: CLAUDE_SUBSCRIPTION_PROFILE_ID, workspaceId: ws.id, title: "local", status: "idle", writer: "workbench", runtimeRef: "local-1" });
    const tAt = new Date(2026, 11, 3, 10, 0).toISOString();
    store.appendItem({ id: "t-local", sessionId: localClaude.id, type: "turn", turnId: "turn-local", state: "completed", startedAt: tAt, createdAt: tAt, usage: { input: 1000, cachedInput: 600, output: 50, reasoning: 0 } } as never);

    // 2) WorkStudio-initiated Cage turn (runtimeRef = ws-cage-sid)
    const wsCage = store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "cage", profileId: CAGE_CLAUDE_PROFILE_ID, workspaceId: ws.id, title: "cage", status: "idle", writer: "workbench", runtimeRef: "ws-cage-sid" });
    store.appendItem({ id: "t-cage", sessionId: wsCage.id, type: "turn", turnId: "turn-cage", state: "completed", startedAt: tAt, createdAt: tAt, usage: { input: 5200, cachedInput: 4000, output: 300, reasoning: 0 } } as never);

    const stats = await host.stats.tokensWithRefresh();
    expect(envCaptured.length).toBeGreaterThanOrEqual(2);
    for (const env of envCaptured) {
      expect(env.TZ).toBeUndefined();
      expect(env.LANG).toBeUndefined();
      expect(env.HTTPS_PROXY).toBeUndefined();
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    }

    // All three sources (local 400/600/50 + wsCage 1200/4000/300 + external Cage 1000/2000/200) fold into single Claude bucket,
    // while duplicate ws-cage-sid from external jsonl is NOT double-counted!
    expect(stats.models).toEqual([{ profileId: CLAUDE_SUBSCRIPTION_PROFILE_ID, label: "Claude", runtime: "claude", model: null, removed: false }]);
    expect(stats.days).toEqual([
      { date: "2026-12-03", profileId: CLAUDE_SUBSCRIPTION_PROFILE_ID, input: 2600, cached: 6600, output: 550, turns: 4 },
    ]);
    expect(stats.turns).toBe(4);
  });
});
