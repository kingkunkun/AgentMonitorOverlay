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

// Isolation & token-aggregation tests for CageRuntime in studio-device-usage (2026-12-03).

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
  writeFileSync(join(cageConfig, "workbench.json"), JSON.stringify({ workspace: cageProject, auto_timezone: true, auto_language: true }));
  writeFileSync(join(cageConfig, "projects.json"), JSON.stringify({ paths: [cageProject], groups: [{ workspace: cageProject, folders: [cageProject] }] }));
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
      CAGE_LANGUAGE: "zh-CN",
      PYTHONUTF8: "1",
      TZ: "Asia/Shanghai",
      HTTP_PROXY: "http://127.0.0.1:7897",
      HTTPS_PROXY: "http://127.0.0.1:7897",
      ALL_PROXY: "socks5://127.0.0.1:7897",
      NO_PROXY: "localhost",
      NODE_EXTRA_CA_CERTS: "C:\\corp-ca.pem",
      COMPUTERNAME: "MY-WIN-PC",
      USERNAME: "RealWinUser",
    };

    const clean = buildCageEnv(fakeExe, poisoned);
    expect(() => assertSanitizedCageEnv(clean)).not.toThrow();
    expect(clean.SystemRoot).toBe("C:\\Windows");
    expect(clean.PATH).not.toContain("ClashVerge");
    for (const forbidden of [
      "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR",
      "MCP_TOKEN", "AMO_STUDIO_DATA_DIR", "ELECTRON_RUN_AS_NODE",
      "LANG", "LANGUAGE", "LC_ALL", "CAGE_LANGUAGE", "PYTHONUTF8", "TZ",
      "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS", "COMPUTERNAME", "USERNAME",
    ]) {
      expect(clean[forbidden]).toBeUndefined();
    }
  });

  it("resolves Cage v0.2.3 workspace from workbench.json/projects.json without reading credentials", () => {
    expect(resolveCageProjectDir({ cageConfigDir: cageConfig })).toBe(cageProject);
    const emptyConfig = join(root, "empty-cage-cfg");
    mkdirSync(emptyConfig);
    expect(resolveCageProjectDir({ cageConfigDir: emptyConfig })).toBeNull();
  });

  it("redacts tokens, proxy URLs and emails from stderr diagnostics", () => {
    const safe = sanitizeCageStderr("failed Bearer eyJ123.abc sk-ant-api03-XYZ via socks5://user:pass@1.2.3.4:7890 for alice@example.com");
    expect(safe).not.toContain("eyJ123");
    expect(safe).not.toContain("sk-ant-");
    expect(safe).not.toContain("1.2.3.4");
    expect(safe).not.toContain("alice@example.com");
  });

  it("streams UTF-8 text, tool progress, multi-turn --resume, and blocks role updates / cross-channel continuation / fork", async () => {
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

    await host.sessions.sendMessage(session!.id, "帮我检查一下登录模块");
    expect(calls).toHaveLength(1);
    const turn1 = calls[0]!;
    expect(turn1.opts.cwd).toBe(cageProject);
    expect(turn1.opts.env.LANG).toBeUndefined();
    expect(turn1.opts.env.TZ).toBeUndefined();
    expect(turn1.opts.env.HTTPS_PROXY).toBeUndefined();
    expect(turn1.opts.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(turn1.args).not.toContain("--system-prompt");

    await expect(host.sessions.sendMessage(session!.id, "并发测试")).rejects.toThrow(/正在执行上一轮/);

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
    turn1.child.stdout.write(chineseBuf.subarray(0, 79));
    turn1.child.stdout.write(chineseBuf.subarray(79));
    turn1.child.stdout.write(toolUseLine + toolResLine + resultLine);
    turn1.child.emit("close", 0);

    await new Promise((r) => setTimeout(r, 10));
    expect(turn1.child.stdinText).toBe("帮我检查一下登录模块");

    const items = store.listItems(session!.id);
    const agent = items.find((i) => i.type === "agent");
    expect(agent && agent.type === "agent" ? agent.markdown : "").toBe("你好，已在 Cage 内检查完毕");
    expect(store.getSession(session!.id)?.runtimeRef).toBe("cage-sid-001");

    await host.sessions.sendMessage(session!.id, "继续优化");
    expect(calls[1]!.args).toContain("--resume");
    expect(calls[1]!.args).toContain("cage-sid-001");

    await host.sessions.interrupt(session!.id);
    await expect(host.sessions.sendMessage(session!.id, "立刻重发")).rejects.toThrow(/冷却/);

    await expect(host.sessions.continueWithModel(session!.id, "codex-default")).rejects.toThrow(/安全隔离限制/);
    await expect(host.sessions.fork(session!.id, { profileId: "codex-default" })).rejects.toThrow(/安全隔离限制/);
    const codexSession = await host.tasks.addSession(task.id, { profileId: "codex-default" });
    await expect(host.sessions.continueWithModel(codexSession.id, CAGE_CLAUDE_PROFILE_ID)).rejects.toThrow(/安全隔离限制/);
    await expect(host.sessions.fork(codexSession.id, { profileId: CAGE_CLAUDE_PROFILE_ID })).rejects.toThrow(/安全隔离限制/);
  });

  it("blocks local images and fails closed without falling back to host Claude", async () => {
    let hostClaudeCalls = 0;
    const fakeHostClaude = { on: () => fakeHostClaude, sendMessage: async () => { hostClaudeCalls += 1; return { mode: "start" as const }; } };
    const cage = new CageRuntime({
      store,
      profiles: PROFILES,
      executable: fakeExe,
      cageConfigDir: cageConfig,
      preflight: async () => ({ ok: false, message: "Cage 虚拟机当前未运行" }),
    });
    const router = new RuntimeRouter(store, PROFILES, { cage, claude: fakeHostClaude as never });
    const host = new HostService(store, router, PROFILES, { commonDir: join(root, "common") });
    const wsDir = join(root, "ws-fail");
    mkdirSync(wsDir, { recursive: true });
    const ws = host.projects.addWorkspace({ path: wsDir });
    const { session } = await host.tasks.createTask({ title: "失败隔离", workspaceId: ws.id, firstSession: { profileId: CAGE_CLAUDE_PROFILE_ID } });

    await expect(cage.sendMessage(session!.id, "看图", [{ id: "a1", name: "a.png", mime: "image/png", size: 10, path: "C:\\Users\\RealUser\\a.png", createdAt: new Date().toISOString() }])).rejects.toThrow(/安全隔离限制/);
    await expect(host.sessions.sendMessage(session!.id, "你好")).rejects.toThrow(/未运行/);
    expect(hostClaudeCalls).toBe(0);
  });
});

describe("cage token stats aggregation into Claude", () => {
  it("guest script never references credential files and deduplicates by message.id", () => {
    expect(CAGE_GUEST_STATS_SCRIPT).not.toContain(".credentials.json");
    expect(CAGE_GUEST_STATS_SCRIPT).not.toContain(".claude.json");
    const jsonl = [
      JSON.stringify({ type: "assistant", timestamp: "2026-12-03T08:01:00.000Z", message: { id: "msg_1", usage: { input_tokens: 100, cache_read_input_tokens: 500, cache_creation_input_tokens: 50, output_tokens: 10 } } }),
      JSON.stringify({ type: "assistant", timestamp: "2026-12-03T08:01:05.000Z", message: { id: "msg_1", usage: { input_tokens: 100, cache_read_input_tokens: 500, cache_creation_input_tokens: 50, output_tokens: 80 } } }),
    ].join("\n");
    expect(aggregateClaudeJsonlText("ext-sid-1", jsonl)).toEqual([
      { sessionRef: "ext-sid-1", bucketUtc: "2026-12-03T08:00:00Z", input: 650, cachedInput: 500, output: 80, turns: 1 },
    ]);
  });

  it("merges WorkStudio Cage turns + external Cage Claude Code sessions into Claude without double-counting", async () => {
    const syncFn = () =>
      syncCageExternalStats(store, {
        executable: fakeExe,
        baseEnv: { SystemRoot: "C:\\Windows", TZ: "Asia/Shanghai", LANG: "zh_CN.UTF-8", HTTPS_PROXY: "http://127.0.0.1:7897", ANTHROPIC_API_KEY: "sk-ant-nope" },
        isRunning: async () => true,
        runner: async () => ({
          code: 0,
          stdout: JSON.stringify({
            entries: [
              { sessionRef: "ws-cage-sid", bucketUtc: "2026-12-03T02:00:00Z", input: 5200, cachedInput: 4000, output: 300, turns: 1 },
              { sessionRef: "cage-terminal-sid", bucketUtc: "2026-12-03T03:00:00Z", input: 3000, cachedInput: 2000, output: 200, turns: 2 },
            ],
          }),
        }),
      });

    const codex = new CodexRuntime({ store, servers, profiles: PROFILES });
    const host = new HostService(store, codex, PROFILES, { commonDir: join(root, "common"), syncCageStats: syncFn });
    const wsStats = join(root, "ws-stats");
    mkdirSync(wsStats, { recursive: true });
    const ws = host.projects.addWorkspace({ path: wsStats });
    const task = (await host.tasks.createTask({ title: "统计测试", workspaceId: ws.id })).task;

    const localClaude = store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "claude", profileId: CLAUDE_SUBSCRIPTION_PROFILE_ID, workspaceId: ws.id, title: "local", status: "idle", writer: "workbench", runtimeRef: "local-1" });
    const tAt = new Date(2026, 11, 3, 10, 0).toISOString();
    store.appendItem({ id: "t-local", sessionId: localClaude.id, type: "turn", turnId: "turn-local", state: "completed", startedAt: tAt, createdAt: tAt, usage: { input: 1000, cachedInput: 600, output: 50, reasoning: 0 } } as never);

    const wsCage = store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "cage", profileId: CAGE_CLAUDE_PROFILE_ID, workspaceId: ws.id, title: "cage", status: "idle", writer: "workbench", runtimeRef: "ws-cage-sid" });
    store.appendItem({ id: "t-cage", sessionId: wsCage.id, type: "turn", turnId: "turn-cage", state: "completed", startedAt: tAt, createdAt: tAt, usage: { input: 5200, cachedInput: 4000, output: 300, reasoning: 0 } } as never);

    const stats = await host.stats.tokens(true);
    expect(stats.models).toEqual([{ profileId: CLAUDE_SUBSCRIPTION_PROFILE_ID, label: "Claude", runtime: "claude", model: null, removed: false }]);
    expect(stats.days).toEqual([
      { source: "studio", date: "2026-12-03", profileId: CLAUDE_SUBSCRIPTION_PROFILE_ID, input: 2600, cached: 6600, output: 550, unclassified: 0, turns: 4 },
    ]);
    expect(stats.turns).toBe(4);
  });
});
