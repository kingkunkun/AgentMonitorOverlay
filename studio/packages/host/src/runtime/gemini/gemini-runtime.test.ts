import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import type { ModelProfile } from "@amo-studio/protocol";
import { expect, it } from "vitest";
import { Store } from "../../store/store.js";
import { GeminiRuntime } from "./gemini-runtime.js";
import { ANTIGRAVITY_PROFILE } from "./install.js";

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

it("applies native Planning, then restores execution approvals with the chosen model and effort", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-agy-options-"));
  const script = join(root, "agy.cjs");
  writeFileSync(script, String.raw`
const fs = require("node:fs");
const { createInterface } = require("node:readline");
const stateFile = require("node:path").join(process.cwd(), "state.json");
let [model, effort, mode] = ["neon", "high", "default"];
const levels = { neon: ["low", "medium", "high", "xhigh"], hydrogen: ["low", "medium", "high", "xhigh"], carbon: ["low", "medium", "high"], "orchestrator-neon": [] };
const choices = Object.entries(levels).flatMap(([id, efforts]) => efforts.length ? efforts.map(effort => ({ modelId: id + "-" + effort, name: id })) : [{ modelId: id, name: id }]);
const option = (id, currentValue, values) => ({ id, type: "select", currentValue, options: values.map(value => ({ value, name: value })) });
const configs = () => [
  option("model", model, Object.keys(levels)),
  ...(levels[model].length ? [option("thought_level", effort, levels[model])] : []),
  option("mode", mode, ["default", "accept-edits", "auto", "plan"]),
];
const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => send({ id, result });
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
    send({ method: "session/update", params: { sessionId: "agy", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: [model, effort, mode].join("/") } } } });
    return reply({ stopReason: "end_turn" });
  }
  throw Error("unexpected method: " + method);
});
`, "utf8");
  const store = new Store(":memory:");
  const agy = { ...profile, id: ANTIGRAVITY_PROFILE };
  const detect = () => ({ command: process.execPath, args: [script], antigravity: true });
  let runtime = new GeminiRuntime(store, [agy], detect);
  try {
    const workspace = store.addWorkspace({ path: root, name: "公共", builtin: "common" });
    const task = store.createTask({ title: "Agent settings", workspaceId: workspace.id });
    const choices = await runtime.choices(agy.id);
    expect(choices.geminiPlanning).toBe(true);
    expect(choices.permissions.map((p) => p.id)).toEqual(["default", "accept-edits", "auto"]);
    expect(Object.fromEntries(choices.models.map((m) => [m.id, m.efforts]))).toEqual({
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
  } finally {
    await runtime.closeAll();
    store.close();
    removeTempDir(root);
  }
}, 20_000);
