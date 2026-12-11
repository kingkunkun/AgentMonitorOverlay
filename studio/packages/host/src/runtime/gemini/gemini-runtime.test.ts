import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { CARBON_NEON_ORCHESTRATOR, type ModelProfile } from "@amo-studio/protocol";
import { expect, it } from "vitest";
import { Store } from "../../store/store.js";
import { GeminiRuntime } from "./gemini-runtime.js";
import { ANTIGRAVITY_PROFILE } from "./install.js";
import { saveGeminiTerminalPolicy } from "./terminal-policy.js";

const profile: ModelProfile = { id: "gemini-default", label: "Gemini", runtime: "gemini", provider: null, model: null };

// Replay on load must not duplicate the conversation. The prompt checks the exact model sent to ACP.
const fixture = String.raw`
const { createInterface } = require("node:readline");
const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
const agy = process.argv[2] === "acp";
let modelId = "auto";
const sessionId = "native-session";
const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] };
const config = () => [{ id: "model-id", type: "select", category: "model", currentValue: modelId, options: [
  { value: "auto", name: "Auto" }, { group: "Gemini", options: [{ value: "gemini-3.1-pro-preview", name: "Gemini 3.1 Pro" }] }
] }];
const update = (text) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  switch (method) {
    case "initialize": return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
    case "session/load": update("old transcript"); // Deliberately falls through to the session response.
    case "session/new":
      return reply({ ...(method === "session/new" ? { sessionId } : {}), modes,
        ...(agy ? { configOptions: config() } : { models: { currentModelId: modelId, availableModels: [{ modelId: "auto", name: "Auto" }, { modelId: "gemini-3.1-pro-preview", name: "Gemini 3.1 Pro" }] } }) });
    case "session/set_config_option":
      if (!agy || params.configId !== "model-id") throw Error("wrong config method");
      modelId = params.value; return reply({ configOptions: config() });
    case "session/set_model":
      if (agy) throw Error("legacy method sent to Antigravity");
      modelId = params.modelId; return reply({});
    case "session/prompt":
      update(modelId + ": ");
      update(params.prompt[0].text);
      return reply({ stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 8, cachedReadTokens: 5, thoughtTokens: 2 } });
  }
});
`;

it.each([false, true])("discovers models, applies the ACP choice and resumes without replaying history (Antigravity: %s)", async (antigravity) => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-test-gemini-"));
  const script = join(root, "gemini.cjs");
  writeFileSync(script, fixture, "utf8");
  const store = new Store(":memory:");
  const detect = () => ({ command: process.execPath, args: [script], antigravity });
  let runtime = new GeminiRuntime(store, [profile], detect);
  try {
    const workspace = store.addWorkspace({ path: root, name: "公共", builtin: "common" });
    const task = store.createTask({ title: "Gemini test", workspaceId: workspace.id });
    const choices = await runtime.choices(profile.id);
    expect(choices.models.map((m) => m.id)).toEqual(["auto", "gemini-3.1-pro-preview"]);
    const session = await runtime.startSession({
      taskId: task.id, topicId: null, workspace, profileId: profile.id, options: { model: choices.models[1]!.id }, text: "第一轮",
    });
    await expect.poll(() => store.getSession(session.id)?.status).toBe("completed");
    expect(store.listTurnUsage()[0]).toMatchObject({ input: 20, output: 10, cached: 5 });
    await runtime.closeAll();
    runtime = new GeminiRuntime(store, [profile], detect);
    await runtime.sendMessage(session.id, "第二轮");
    await expect.poll(() => store.getSession(session.id)?.status).toBe("completed");
    expect(store.findItems(session.id, "agent").map((i) => i.type === "agent" && i.markdown)).toEqual([
      "gemini-3.1-pro-preview: 第一轮", "gemini-3.1-pro-preview: 第二轮",
    ]);
  } finally {
    await runtime.closeAll();
    store.close();
    removeTempDir(root);
  }
}, 20_000);

const agyFixture = String.raw`
const fs = require("node:fs");
const { createInterface } = require("node:readline");
const stateFile = require("node:path").join(process.cwd(), "state.json");
let [model, effort, mode] = ["neon", "high", "default"];
let approvalTurn;
const levels = {
  neon: ["low", "medium", "high", "xhigh"], hydrogen: ["low", "medium", "high", "xhigh"], carbon: ["low", "medium", "high"], "orchestrator-neon": [],
  "gemini-4-neon": ["low", "medium", "high", "xhigh"], "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"], "gemini-4-carbon": ["low", "medium", "high"],
  "gemini-pro-orchestrator": [], "gemini-pro-orchestrator-neon": [],
};
const choices = Object.entries(levels).flatMap(([id, efforts]) => efforts.length ? efforts.map(effort => ({ modelId: id + "-" + effort, name: id })) : [{ modelId: id, name: id }]);
const option = (id, currentValue, values) => ({ id, type: "select", currentValue, options: values.map(value => ({ value, name: value })) });
const configs = () => [
  option("model", model, Object.keys(levels)),
  ...(levels[model].length ? [option("thought_level", effort, levels[model])] : []),
  option("mode", mode, ["default", "accept-edits", "auto", "plan"]),
];
const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params, result } = JSON.parse(line);
  const reply = result => send({ id, result });
  if (id === "acp-approval" && !method) {
    fs.writeFileSync(stateFile + ".approval", JSON.stringify(result?.outcome));
    send({ id: approvalTurn, result: { stopReason: "end_turn" } });
    return;
  }
  if (method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (method === "session/new" || method === "session/load") {
    if (method === "session/load") [model, effort, mode] = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    return reply({ sessionId: "agy", models: { currentModelId: model + "-" + effort, availableModels: choices }, configOptions: configs() });
  }
  if (method === "session/set_config_option") {
    if (!configs().find(c => c.id === params.configId)?.options.some(o => o.value === params.value)) throw Error("unsupported ACP value");
    if (params.configId === "model") {
      model = params.value;
      if (!levels[model].includes(effort)) effort = "medium";
    }
    if (params.configId === "thought_level") effort = params.value;
    if (params.configId === "mode") mode = params.value;
    return reply({ configOptions: configs() });
  }
  if (method === "session/prompt") {
    fs.writeFileSync(stateFile, JSON.stringify([model, effort, mode]));
    fs.writeFileSync(stateFile + ".permissions", process.argv.includes("--dangerously-skip-permissions") ? "full" : "prompt");
    const request = /^审批(仅长期|仅拒绝)?:(.*)$/.exec(params.prompt[0].text);
    if (request) {
      approvalTurn = id;
      const command = request[2];
      const options = [{ kind: "reject_once", optionId: "reject" }];
      if (request[1] !== "仅拒绝") options.push({ kind: "allow_always", optionId: "always" });
      if (!request[1]) options.push({ kind: "allow_once", optionId: "once" });
      return send({ id: "acp-approval", method: "session/request_permission", params: { sessionId: "agy", toolCall: { kind: "execute", title: command, rawInput: { command } }, options } });
    }
    if (params.prompt[0].text !== "空方案") send({ method: "session/update", params: { sessionId: "agy", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: [model, effort, mode].join("/") } } } });
    return reply({ stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 8, cachedReadTokens: 5, thoughtTokens: 2 } });
  }
  throw Error("unexpected method: " + method);
});
`;

it("auto-approves explicit Planning and full access, and restores Fast's selected approval policy", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-agy-options-"));
  const script = join(root, "agy.cjs");
  writeFileSync(script, agyFixture, "utf8");
  const store = new Store(":memory:");
  const agy = { ...profile, id: ANTIGRAVITY_PROFILE };
  const detect = () => ({ command: process.execPath, args: [script], antigravity: true });
  let runtime = new GeminiRuntime(store, [agy], detect);
  try {
    const workspace = store.addWorkspace({ path: root, name: "公共", builtin: "common" });
    const task = store.createTask({ title: "Agent settings", workspaceId: workspace.id });
    const choices = await runtime.choices(agy.id);
    expect(choices.geminiPlanning).toBe(true);
    expect(choices.permissions.map((p) => p.id)).toEqual(["default", "accept-edits", "auto", "yolo"]);
    expect(Object.fromEntries(choices.models.map((m) => [m.id, m.efforts]))).toMatchObject({
      neon: ["low", "medium", "high", "xhigh"], hydrogen: ["low", "medium", "high", "xhigh"],
      carbon: ["low", "medium", "high"], "orchestrator-neon": [],
    });
    const input = { taskId: task.id, topicId: null, workspace, profileId: agy.id };
    await expect(runtime.startSession({ ...input, options: { model: "carbon", effort: "xhigh" } })).rejects.toThrow("当前模型不支持所选推理深度");
    const session = await runtime.startSession({ ...input, options: { model: "hydrogen", effort: "low", plan: true, permission: "accept-edits" }, text: "第一轮" });
    const output = () => store.findItems(session.id, "agent").map((i) => i.type === "agent" && i.markdown);
    await expect.poll(() => store.getSession(session.id)?.status).toBe("completed");
    expect(output()).toEqual(["hydrogen/low/plan"]);
    await runtime.closeAll();
    runtime = new GeminiRuntime(store, [agy], detect);
    await runtime.setOptions(session.id, { ...session.options, plan: false });
    await runtime.sendMessage(session.id, "第二轮");
    await expect.poll(() => store.getSession(session.id)?.status).toBe("completed");
    expect(output()).toEqual(["hydrogen/low/plan", "hydrogen/low/accept-edits"]);
    await runtime.setOptions(session.id, { model: "hydrogen", plan: false, permission: "accept-edits" });
    await runtime.sendMessage(session.id, "恢复默认强度");
    await expect.poll(() => store.getSession(session.id)?.status).toBe("completed");
    expect(output().at(-1)).toBe("hydrogen/high/accept-edits");

    const permissions = () => readFileSync(join(root, "state.json.permissions"), "utf8");
    await runtime.setOptions(session.id, { model: "hydrogen", plan: false, permission: "yolo" });
    await runtime.sendMessage(session.id, "审批:Get-ChildItem .");
    await expect.poll(() => store.getSession(session.id)?.status).toBe("completed");
    expect(permissions()).toBe("full");
    expect(store.getSession(session.id)?.runtimeRef).toBe(session.runtimeRef);
    const approvalResult = () => JSON.parse(readFileSync(join(root, "state.json.approval"), "utf8"));
    expect(approvalResult()).toEqual({ outcome: "selected", optionId: "once" });
    expect(store.findItems(session.id, "approval")).toHaveLength(0);

    await runtime.sendMessage(session.id, "审批仅长期:Get-ChildItem .");
    await expect.poll(() => store.getSession(session.id)?.status).toBe("completed");
    expect(approvalResult()).toEqual({ outcome: "selected", optionId: "always" });

    await runtime.setOptions(session.id, { model: "hydrogen", plan: true, permission: "default" });
    await runtime.sendMessage(session.id, "规划模式");
    await expect.poll(() => store.getSession(session.id)?.status).toBe("completed");
    expect(output().at(-1)).toBe("hydrogen/high/plan");
    expect(permissions()).toBe("full");
    await runtime.sendMessage(session.id, "审批:Set-Content -LiteralPath fixture.txt -Value ok");
    await expect.poll(() => store.getSession(session.id)?.status).toBe("completed");
    expect(approvalResult()).toEqual({ outcome: "selected", optionId: "once" });
    await runtime.sendMessage(session.id, "审批仅拒绝:Get-ChildItem .");
    await expect.poll(() => store.getSession(session.id)?.status).toBe("completed");
    expect(approvalResult()).toEqual({ outcome: "cancelled" });
    expect(store.findItems(session.id, "approval")).toHaveLength(0);

    saveGeminiTerminalPolicy(store, { mode: "read-only", allowlist: ["Get-ChildItem", "Select-String"] });
    await runtime.setOptions(session.id, { model: "hydrogen", plan: false, permission: "default" });
    await runtime.sendMessage(session.id, "审批:Get-ChildItem . | Select-String -Pattern model");
    await expect.poll(() => store.getSession(session.id)?.status).toBe("completed");
    expect(permissions()).toBe("prompt");
    expect(approvalResult()).toEqual({ outcome: "selected", optionId: "once" });
    expect(store.findItems(session.id, "approval")).toHaveLength(0);

    await runtime.sendMessage(session.id, "审批:Remove-Item example.txt");
    await expect.poll(() => store.getSession(session.id)?.status).toBe("awaiting-approval");
    const pending = store.findItems(session.id, "approval").find((entry) => entry.type === "approval" && entry.state === "pending");
    if (pending?.type !== "approval") throw Error("Expected a user approval");
    await runtime.respondApproval(session.id, pending.approvalId, "decline");
    await expect.poll(() => store.getSession(session.id)?.status).toBe("completed");
    expect(approvalResult()).toEqual({ outcome: "selected", optionId: "reject" });

    await runtime.setOptions(session.id, { model: "hydrogen", permission: "plan" });
    await runtime.sendMessage(session.id, "审批:Set-Content -LiteralPath fixture.txt -Value ok");
    await expect.poll(() => store.getSession(session.id)?.status).toBe("awaiting-approval");
    expect(permissions()).toBe("prompt");
  } finally {
    await runtime.closeAll();
    store.close();
    removeTempDir(root);
  }
}, 20_000);

it("uses both Orchestrator models and their own efforts in one session, including after reopening", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-agy-orchestrator-"));
  const script = join(root, "agy.cjs");
  writeFileSync(script, agyFixture, "utf8");
  const store = new Store(":memory:");
  const agy = { ...profile, id: ANTIGRAVITY_PROFILE };
  const detect = () => ({ command: process.execPath, args: [script], antigravity: true });
  let runtime = new GeminiRuntime(store, [agy], detect);
  try {
    const workspace = store.addWorkspace({ path: root, name: "公共", builtin: "common" });
    const task = store.createTask({ title: "Orchestrator", workspaceId: workspace.id });
    const choices = await runtime.choices(agy.id);
    expect(choices.models.filter((m) => m.orchestrator).map((m) => m.id)).toEqual([
      "gemini-pro-orchestrator", "gemini-pro-orchestrator-neon", CARBON_NEON_ORCHESTRATOR,
    ]);
    const session = await runtime.startSession({
      taskId: task.id, topicId: null, workspace, profileId: agy.id, text: "第一轮",
      options: { model: CARBON_NEON_ORCHESTRATOR, permission: "accept-edits" },
    });
    const output = () => store.findItems(session.id, "agent").map((i) => i.type === "agent" && i.markdown);
    const status = () => store.getSession(session.id)?.status;
    await expect.poll(status).toBe("completed");
    expect(output()).toEqual(["gemini-4-carbon/high/plan", "gemini-4-neon/high/accept-edits"]);
    expect(store.listTurnUsage()[0]).toMatchObject({ input: 40, output: 20, cached: 10 });

    const orchestrator = { planner: { model: "gemini-4-neon", effort: "xhigh" }, executor: { model: "gemini-4-carbon", effort: "low" } };
    await runtime.setOptions(session.id, { model: "gemini-pro-orchestrator-neon", permission: "default", orchestrator });
    await runtime.closeAll();
    runtime = new GeminiRuntime(store, [agy], detect);
    await runtime.sendMessage(session.id, "自定义组合");
    await expect.poll(status).toBe("completed");
    expect(store.getSession(session.id)).toMatchObject({ runtimeRef: session.runtimeRef, options: { orchestrator } });
    expect(output().slice(-2)).toEqual(["gemini-4-neon/xhigh/plan", "gemini-4-carbon/low/default"]);

    const count = output().length;
    await runtime.sendMessage(session.id, "空方案");
    await expect.poll(status).toBe("error");
    expect(output()).toHaveLength(count);

    await runtime.setOptions(session.id, { model: "gemini-pro-orchestrator", permission: "default" });
    await runtime.sendMessage(session.id, "用原生预设");
    await expect.poll(status).toBe("completed");
    expect(output().slice(count)).toEqual(["gemini-pro-orchestrator/medium/default"]);
  } finally {
    await runtime.closeAll();
    store.close();
    removeTempDir(root);
  }
}, 20_000);

it("does not mark an idle Gemini send as waiting, and only marks queued sends while a turn runs", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-gemini-delivery-"));
  const workdir = join(root, "project");
  mkdirSync(workdir);
  const store = new Store(join(root, "studio.db"));
  const workspace = store.addWorkspace({ name: "项目", path: workdir });
  const task = store.createTask({ title: "送达状态", workspaceId: workspace.id });
  const script = join(root, "fake-slow-agy.mjs");
  writeFileSync(script, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let n = 0;
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
  if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "g-1", models: { currentModelId: "gemini-4-neon", availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }] } } });
  if (m.method === "session/prompt") {
    n++;
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "g-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok-" + n } } } });
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }, 150);
  }
});
`);
  const runtime = new GeminiRuntime(store, [profile], () => ({ command: process.execPath, args: [script], version: "1.0.0", antigravity: false }));
  try {
    const session = await runtime.startSession({ taskId: task.id, topicId: null, workspace, profileId: profile.id });
    const first = await runtime.sendMessage(session.id, "第一条");
    expect(first.mode).toBe("start");
    const firstItem = store.findItems(session.id, "user").at(-1);
    expect(firstItem?.type === "user" && firstItem.delivery).toBeUndefined();

    const second = await runtime.sendMessage(session.id, "第二条排队");
    expect(second.mode).toBe("queue");
    const secondItem = store.findItems(session.id, "user").at(-1);
    expect(secondItem?.type === "user" && secondItem.delivery).toBe("waiting");

    await expect.poll(() => store.findItems(session.id, "agent").length).toBe(2);
    const settled = store.getItem(secondItem!.id);
    expect(settled?.type === "user" && settled.delivery).toBeUndefined();
  } finally {
    await runtime.closeAll();
    store.close();
    removeTempDir(root);
  }
}, 20_000);
