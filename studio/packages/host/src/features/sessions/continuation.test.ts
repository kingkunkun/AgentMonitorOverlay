import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { boundedChatContext, composeChatContext, splitChatContext, splitRoleUpdate, type ModelProfile, type Session } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { Store } from "../../store/store.js";
import { CodexRuntime } from "../../runtime/codex/codex-runtime.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { RuntimeRouter, type AttachSessionInput, type SessionRuntimeApi } from "../../runtime/runtime.js";
import { HostService } from "../../service.js";

const clean: Array<() => Promise<void>> = [];
afterEach(async () => { for (const run of clean.splice(0)) await run(); });
async function setup() {
  const root = mkdtempSync(join(tmpdir(), "amo-continuation-")); mkdirSync(join(root, "project"));
  const profiles: ModelProfile[] = [{ id: "first", label: "第一个渠道", runtime: "codex", provider: "one", model: null }, { id: "second", label: "另一个渠道", runtime: "codex", provider: "two", model: null }];
  const store = new Store(join(root, "studio.db")); const servers = new FakeServers(profiles);
  const runtime = new CodexRuntime({ store, servers, profiles }); const host = new HostService(store, runtime, profiles);
  clean.push(async () => { await host.buildJob.stop(); await servers.close(); store.close(); removeTempDir(root); });
  const workspace = store.addWorkspace({ name: "项目", path: join(root, "project") });
  const { task, session } = await host.tasks.createTask({ title: "同一个聊天", workspaceId: workspace.id, firstSession: { profileId: "first" } });
  return { host, store, runtime, task, source: session! };
}

it("switches the existing session in-place without a turn and carries only this chat's user/assistant text once", async () => {
  const { host, store, runtime, task, source } = await setup();
  store.appendItem({ id: "old-u", sessionId: source.id, type: "user", text: "请记住橙色机器人", createdAt: new Date().toISOString() });
  store.appendItem({ id: "old-a", sessionId: source.id, type: "agent", markdown: "已经记住", streaming: false, createdAt: new Date().toISOString() });
  store.appendItem({ id: "old-tool", sessionId: source.id, type: "notice", message: "PRIVATE_TOOL_OUTPUT", level: "info", createdAt: new Date().toISOString() });
  const original = store.listItems(source.id);
  const send = vi.spyOn(runtime, "sendMessage").mockResolvedValue({ mode: "start" });
  const next = await host.sessions.continueWithModel(source.id, "second");
  expect(next.id).toBe(source.id);
  expect(next.runtimeRef).not.toBe(source.runtimeRef);
  expect(next).toMatchObject({ taskId: task.id, profileId: "second", workspaceId: source.workspaceId });
  expect(store.listSessions()).toHaveLength(1);
  expect(send).not.toHaveBeenCalled();
  expect(store.listItems(source.id).slice(0, original.length)).toEqual(original);
  expect(store.listItems(source.id).at(-1)).toMatchObject({ type: "notice", level: "info" });
  await host.sessions.sendMessage(next.id, "接着说");
  const first = splitChatContext(splitRoleUpdate(send.mock.calls[0]![1]).text);
  expect(first.text).toBe("接着说");
  expect(first.context?.messages).toEqual([{ role: "user", text: "请记住橙色机器人" }, { role: "assistant", text: "已经记住" }]);
  expect(send.mock.calls[0]![1]).not.toContain("PRIVATE_TOOL_OUTPUT");
  await host.sessions.sendMessage(next.id, "再继续");
  expect(splitChatContext(splitRoleUpdate(send.mock.calls[1]![1]).text).context).toBeNull();
});

it("does not duplicate messages across repeated in-place switches", async () => {
  const { host, store, runtime, source } = await setup();
  store.appendItem({ id: "u1", sessionId: source.id, type: "user", text: "第一句", createdAt: new Date().toISOString() });
  store.appendItem({ id: "a1", sessionId: source.id, type: "agent", markdown: "第一答", streaming: false, createdAt: new Date().toISOString() });
  const send = vi.spyOn(runtime, "sendMessage").mockImplementation(async (sessionId, text) => {
    store.appendItem({ id: `u-${send.mock.calls.length}`, sessionId, type: "user", text, createdAt: new Date().toISOString() });
    store.appendItem({ id: `a-${send.mock.calls.length}`, sessionId, type: "agent", markdown: "第二答", streaming: false, createdAt: new Date().toISOString() });
    return { mode: "start" };
  });
  await host.sessions.continueWithModel(source.id, "second");
  await host.sessions.continueWithModel(source.id, "first");
  await host.sessions.sendMessage(source.id, "第二句");
  const firstSend = splitChatContext(splitRoleUpdate(send.mock.calls[0]![1]).text);
  expect(firstSend.context?.messages).toEqual([{ role: "user", text: "第一句" }, { role: "assistant", text: "第一答" }]);
  await host.sessions.continueWithModel(source.id, "second");
  await host.sessions.sendMessage(source.id, "第三句");
  const secondSend = splitChatContext(splitRoleUpdate(send.mock.calls[1]![1]).text);
  expect(secondSend.context?.messages).toEqual([
    { role: "user", text: "第一句" },
    { role: "assistant", text: "第一答" },
    { role: "user", text: "第二句" },
    { role: "assistant", text: "第二答" },
  ]);
  expect(store.listSessions()).toHaveLength(1);
});

it("switches across runtimes in-place, detaches the old runtime, and keeps the old session intact if attach fails", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-cross-runtime-")); mkdirSync(join(root, "project"));
  const profiles: ModelProfile[] = [
    { id: "codex-p", label: "GPT", runtime: "codex", provider: "one", model: null },
    { id: "antigravity", label: "Antigravity", runtime: "gemini", provider: null, model: null },
  ];
  const store = new Store(join(root, "studio.db"));
  const servers = new FakeServers(profiles.filter((p) => p.runtime === "codex"));
  const codex = new CodexRuntime({ store, servers, profiles });
  let failAttach = false;
  let geminiSeq = 0;
  const geminiSends: string[] = [];
  const geminiDetach = vi.fn(async () => undefined);
  const codexDetach = vi.spyOn(codex, "detachSession");
  const geminiEmitter = new EventEmitter();
  const gemini = Object.assign(geminiEmitter, {
    startSession: vi.fn(),
    choices: vi.fn(async (profileId: string) => ({
      profileId,
      models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["high"], defaultEffort: "high", isDefault: true }],
      permissions: [{ id: "yolo", label: "完全访问", description: "" }],
      defaultPermission: "yolo",
    })),
    attachSession: vi.fn(async (sessionId: string, input: AttachSessionInput): Promise<Session> => {
      if (failAttach) throw Object.assign(new Error("Antigravity 未登录"), { code: "bad_request" });
      const updated = store.updateSession(sessionId, {
        runtime: "gemini",
        profileId: input.profileId,
        runtimeRef: `gem-${++geminiSeq}`,
        options: input.options ?? {},
        status: "idle",
        wake: null,
      });
      geminiEmitter.emit("event", store.appendEvent({ type: "session.upserted", session: updated }));
      return updated;
    }),
    detachSession: geminiDetach,
    setOptions: vi.fn(async (sessionId: string, options: Session["options"]) => store.updateSession(sessionId, { options })),
    rename: vi.fn(async (sessionId: string, title: string) => store.updateSession(sessionId, { title })),
    sendMessage: vi.fn(async (sessionId: string, text: string) => {
      geminiSends.push(text);
      store.appendItem({ id: `gu-${geminiSends.length}`, sessionId, type: "user", text, createdAt: new Date().toISOString() });
      store.appendItem({ id: `ga-${geminiSends.length}`, sessionId, type: "agent", markdown: "NEON 收到", streaming: false, createdAt: new Date().toISOString() });
      return { mode: "start" as const };
    }),
    interrupt: vi.fn(async () => undefined),
    fork: vi.fn(),
    archive: vi.fn(async () => []),
    unarchive: vi.fn(async () => []),
    respondApproval: vi.fn(async () => undefined),
    answerQuestion: vi.fn(async () => undefined),
    attachInfo: vi.fn(),
    setWriter: vi.fn((sessionId: string, writer: Session["writer"]) => store.updateSession(sessionId, { writer })),
  }) as unknown as SessionRuntimeApi;
  const router = new RuntimeRouter(store, profiles, { codex, gemini });
  const host = new HostService(store, router, profiles);
  clean.push(async () => { await host.buildJob.stop(); await servers.close(); store.close(); removeTempDir(root); });
  const workspace = store.addWorkspace({ name: "项目", path: join(root, "project") });
  const { session } = await host.tasks.createTask({ title: "跨引擎", workspaceId: workspace.id, firstSession: { profileId: "codex-p" } });
  const source = session!;
  store.appendItem({ id: "cu1", sessionId: source.id, type: "user", text: "来自 GPT 的问题", createdAt: new Date().toISOString() });
  store.appendItem({ id: "ca1", sessionId: source.id, type: "agent", markdown: "GPT 的回答", streaming: false, createdAt: new Date().toISOString() });

  failAttach = true;
  await expect(host.sessions.continueWithModel(source.id, "antigravity", "gemini-4-neon")).rejects.toThrow("Antigravity 未登录");
  expect(store.getSession(source.id)).toMatchObject({ runtime: "codex", profileId: "codex-p", runtimeRef: source.runtimeRef });
  expect(codexDetach).not.toHaveBeenCalled();

  failAttach = false;
  const toNeon = await host.sessions.continueWithModel(source.id, "antigravity", "gemini-4-neon");
  expect(toNeon).toMatchObject({ id: source.id, runtime: "gemini", profileId: "antigravity", runtimeRef: "gem-1" });
  expect(codexDetach).toHaveBeenCalledWith(source.id);
  expect(store.listSessions()).toHaveLength(1);

  await host.sessions.sendMessage(source.id, "请用 NEON 继续");
  const neonPrompt = splitChatContext(splitRoleUpdate(geminiSends[0]!).text);
  expect(neonPrompt.text).toBe("请用 NEON 继续");
  expect(neonPrompt.context?.messages).toEqual([
    { role: "user", text: "来自 GPT 的问题" },
    { role: "assistant", text: "GPT 的回答" },
  ]);

  const codexSend = vi.spyOn(codex, "sendMessage").mockResolvedValue({ mode: "start" });
  const backToGpt = await host.sessions.continueWithModel(source.id, "codex-p");
  expect(backToGpt).toMatchObject({ id: source.id, runtime: "codex", profileId: "codex-p" });
  expect(geminiDetach).toHaveBeenCalledWith(source.id);
  await host.sessions.sendMessage(source.id, "切回 GPT");
  const backPrompt = splitChatContext(splitRoleUpdate(codexSend.mock.calls[0]![1]).text);
  expect(backPrompt.context?.messages).toEqual([
    { role: "user", text: "来自 GPT 的问题" },
    { role: "assistant", text: "GPT 的回答" },
    { role: "user", text: "请用 NEON 继续" },
    { role: "assistant", text: "NEON 收到" },
  ]);
});

it("refuses running or imported-native chats and retries context after a failed initial send", async () => {
  const { host, store, runtime, source } = await setup();
  store.appendItem({ id: "seed-u", sessionId: source.id, type: "user", text: "历史问题", createdAt: new Date().toISOString() });
  store.updateSession(source.id, { status: "running" });
  await expect(host.sessions.continueWithModel(source.id, "second")).rejects.toThrow("等待");
  expect(store.listSessions()).toHaveLength(1);
  store.updateSession(source.id, { status: "idle" });
  await expect(host.sessions.continueWithModel(source.id, "second", "not-an-offered-model")).rejects.toThrow("型号");
  const privacy = vi.spyOn(host.cooperation, "taskAllowed").mockReturnValue(false);
  await expect(host.sessions.continueWithModel(source.id, "second")).rejects.toThrow("原生"); privacy.mockRestore();
  const next = await host.sessions.continueWithModel(source.id, "second");
  expect(next.id).toBe(source.id);
  const send = vi.spyOn(runtime, "sendMessage").mockRejectedValueOnce(new Error("not accepted")).mockResolvedValue({ mode: "start" });
  await expect(host.sessions.sendMessage(next.id, "hello")).rejects.toThrow("not accepted");
  await host.sessions.sendMessage(next.id, "hello again");
  expect(splitChatContext(splitRoleUpdate(send.mock.calls[1]![1]).text).context).not.toBeNull();
});

it("bounds long histories and safely round-trips code, newlines and delimiter-like content", () => {
  const context = boundedChatContext("s", "旧聊天", [{ role: "user", text: "x".repeat(70000) }, { role: "assistant", text: "<script>\n一句话\n</script>" }]);
  expect(context.truncated).toBe(true); expect(context.messages.reduce((n, m) => n + m.text.length, 0)).toBe(60000);
  expect(splitChatContext(composeChatContext("新的要求", context))).toEqual({ text: "新的要求", context });
});

it("keeps a team message pending when it arrives while the previous context send is in flight", async () => {
  const { host, runtime, task, source } = await setup();
  await host.sessions.receiveTeamInbox(task.id, "第一封来信", "同事");
  let finish!: (value: { mode: "start" }) => void;
  const send = vi.spyOn(runtime, "sendMessage").mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; })).mockResolvedValue({ mode: "start" });
  const pending = host.sessions.sendMessage(source.id, "回复第一封");
  await host.sessions.receiveTeamInbox(task.id, "第二封来信", "同事");
  finish({ mode: "start" }); await pending;
  await host.sessions.sendMessage(source.id, "继续回复");
  expect(send.mock.calls[1]![1]).toContain("第二封来信");
});
