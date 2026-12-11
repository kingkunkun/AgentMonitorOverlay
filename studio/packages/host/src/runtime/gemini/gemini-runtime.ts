import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { CARBON_NEON_ORCHESTRATOR, inTurn, orchestratorDefaults, type AccountUsage, type ApprovalDecision, type Attachment, type ModelOption, type ModelProfile, type OrchestratorOptions, type ProfileChoices, type Session, type SessionOptions, type TurnState, type TurnUsage } from "@amo-studio/protocol";
import { newId, type Store } from "../../store/store.js";
import { withoutHostEnv, shellHelpEnv } from "../agent-env.js";
import { AcpConnection, AcpError } from "../acp.js";
import { RuntimeBase, STOP_GRACE_MS, type AttachSessionInput, type SendMode, type SendOptions, type SessionRuntimeApi } from "../runtime.js";
import { withDelivery } from "../items.js";
import { AGY_LOGIN, ANTIGRAVITY_PROFILE, geminiCommand, GEMINI_LOGIN, geminiMissing, type GeminiCommand } from "./install.js";
import { emptyAntigravityUsage, readAntigravityUsage } from "./antigravity-usage.js";
import { autoApproveGeminiTerminal, geminiTerminalPolicy } from "./terminal-policy.js";
import { NeonWelcome } from "./neon-welcome.js";

type StartInput = Parameters<SessionRuntimeApi["startSession"]>[0];
type Models = { currentModelId?: string; availableModels?: Array<{ modelId: string; name: string; description?: string }> };
type Modes = { currentModeId?: string; availableModes?: Array<{ id: string; name: string; description?: string }> };
type SelectValue = { value: string; name: string; description?: string };
interface SelectOption { id: string; category?: string; type: string; currentValue: string; options: Array<SelectValue | { options: SelectValue[] }> }
interface SessionInfo { sessionId: string; models?: Models; modes?: Modes; configOptions?: SelectOption[] }
interface PromptResult {
  stopReason: string;
  usage?: { inputTokens?: number; outputTokens?: number; cachedReadTokens?: number; thoughtTokens?: number };
}
type PromptBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
interface CallUpdate {
  sessionUpdate?: string;
  content?: { type: string; text?: string };
  toolCallId?: string;
  title?: string;
  status?: string;
}
interface PermissionRequest {
  sessionId: string;
  toolCall: { title?: string; kind?: string; rawInput?: unknown };
  options: Array<{ optionId: string; kind: string }>;
}
type Outcome = { outcome: { outcome: "cancelled" } | { outcome: "selected"; optionId: string } };
interface PendingApproval {
  itemId: string;
  options: PermissionRequest["options"];
  resolve(result: Outcome): void;
}
interface Live {
  conn: AcpConnection;
  info?: SessionInfo;
  antigravity?: boolean;
  unprompted: boolean;
  defaultEfforts?: Map<string, string>;
  studioId?: string;
  busy?: Run;
  idle?: NodeJS.Timeout;
}
interface Draft { itemId: string; text: string; images: readonly Attachment[] }
interface Run {
  draft: Draft;
  turnId: string;
  output?: { type: "agent" | "reasoning"; id: string; text: string };
  tools: Map<string, string>;
  approvals: Map<string, PendingApproval>;
  planning?: boolean;
  autoApprove?: boolean;
  orchestratorPlanning?: boolean;
  planWritten?: boolean;
  stopped?: boolean;
  done?: Promise<void>;
}

const cancelled: Outcome = { outcome: { outcome: "cancelled" } };
const permissionNames: Record<string, string> = { plan: "只读（计划）", default: "逐条询问", auto_edit: "自动批准编辑", "accept-edits": "自动批准编辑", auto: "自动批准安全操作", yolo: "完全访问" };
const effortOrder = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const values = (select?: SelectOption) => select?.options.flatMap((o) => "options" in o ? o.options : [o]) ?? [];
const selectConfig = (info: SessionInfo, name: string) => info.configOptions?.find((o) => o.type === "select" && (o.category === name || o.id === name));
const geminiPlans = (info: SessionInfo) => values(selectConfig(info, "mode")).some((o) => o.value === "plan");
const isPlanning = (options: SessionOptions) => options.plan ?? options.permission === "plan";
const CARBON_NEON_DEFAULTS = orchestratorDefaults(CARBON_NEON_ORCHESTRATOR)!;
const CARBON_NEON: ModelOption = {
  id: CARBON_NEON_ORCHESTRATOR, label: "Orchestrator (Carbon+Neon)",
  description: "Gemini 4 Carbon High 负责规划，Gemini 4 Neon High 负责执行。", efforts: [], orchestrator: CARBON_NEON_DEFAULTS,
};
const orchestratorPair = (options: SessionOptions) => options.orchestrator ?? (options.model === CARBON_NEON.id ? CARBON_NEON_DEFAULTS : undefined);
// A legacy read-only permission (also used for restricted remote sessions) does not opt into automatic execution.
const autoPlanning = (profileId: string, options: SessionOptions) =>
  profileId === ANTIGRAVITY_PROFILE && options.plan === true && options.permission !== "plan";
const autoApproval = (profileId: string, options: SessionOptions) => options.permission === "yolo" || autoPlanning(profileId, options);
// The paired run keeps the same ACP conversation for both models. Only the executor may get auto-approvals.
const unprompted = (profileId: string, options: SessionOptions) => profileId === ANTIGRAVITY_PROFILE && !orchestratorPair(options) && autoApproval(profileId, options);
const boundedCount = (v: number | undefined) => typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : 0;
const notSupported = (message: string) => Object.assign(new Error(message), { code: "bad_request" });
const EFFORT_DEFAULTS_KEY = "gemini:effort-defaults:";
const SEARCH_GUIDANCE = "检索代码或文件时，优先使用内置的 grep、glob 或文件搜索工具；只有这些工具不适用时才调用终端。";
const PLANNING_GUIDANCE = "先拟定方案，然后执行用户已经交代的任务；无需再次等待用户确认方案。用户只要求分析或方案时，按原要求完成。";
const ORCHESTRATOR_PLAN_GUIDANCE = "你负责规划这条用户请求。可以只读查看工作目录。把执行步骤、约束和验证办法直接写在聊天回复里，交给下一阶段执行。遇到只要求分析、回答或给方案的请求，直接给出分析、答案或方案。请保持规划模式，不要修改文件、写计划文件或自行执行方案。";
const ORCHESTRATOR_EXECUTE_GUIDANCE = "你负责执行本轮用户请求。使用上面的用户原文、附件和规划模型给出的方案来完成工作并检查结果。以用户实际授权为准。用户只要求分析、回答或给方案时，完成相应请求，不要修改项目。";

function supportsOrchestrator(info: SessionInfo, pair: OrchestratorOptions): boolean {
  const models = values(selectConfig(info, "model"));
  return geminiPlans(info) && [pair.planner, pair.executor].every(({ model, effort }) => models.some((item) => item.value === model)
    && (info.models?.availableModels?.some((item) => item.modelId === `${model}-${effort}`) ?? false));
}

function addPromptUsage(total: TurnUsage | undefined, usage: PromptResult["usage"]): TurnUsage | undefined {
  if (!usage) return total;
  const input = boundedCount(usage.inputTokens);
  const reasoning = boundedCount(usage.thoughtTokens);
  return {
    input: (total?.input ?? 0) + input,
    cachedInput: (total?.cachedInput ?? 0) + Math.min(input, boundedCount(usage.cachedReadTokens)),
    output: (total?.output ?? 0) + boundedCount(usage.outputTokens) + reasoning,
    reasoning: (total?.reasoning ?? 0) + reasoning,
  };
}

function startupError(profileId: string, err: unknown): Error {
  if (err instanceof AcpError && /no longer supported|migrate to the Antigravity/i.test(err.message)) return notSupported("Google 已停止旧版 Gemini CLI 的个人账号访问，请在「设置 → 模型 → Gemini」用 Antigravity CLI 登录。");
  if (err instanceof AcpError && /authenticat|sign.?in|login|oauth|credential|unauthorized|permission.denied|api key is missing/i.test(err.message)) return notSupported(profileId === ANTIGRAVITY_PROFILE ? AGY_LOGIN : GEMINI_LOGIN);
  if (err instanceof AcpError && err.code === -32001) return notSupported("Gemini CLI 连接超时，请在终端确认登录和网络后重试。");
  return notSupported("Gemini CLI 未能建立会话，请在终端检查 CLI 版本、账号和工作目录。");
}

/** Gemini CLI keeps the OAuth session and ACP transcripts. Studio only stores IDs of sessions it creates. */
export class GeminiRuntime extends RuntimeBase implements SessionRuntimeApi {
  private live = new Map<string, Live>();
  private connections = new Set<Live>();
  private pending = new Map<string, Run>();
  private queues = new Map<string, Draft[]>();
  private catalog = new Map<string, { at: number; choices: ProfileChoices }>();
  private probing = new Map<string, Promise<ProfileChoices>>();
  private quota: AccountUsage | null = null;
  private quotaRead: Promise<AccountUsage> | null = null;
  private closing = false;
  private readonly welcome = new NeonWelcome();

  constructor(store: Store, profiles: readonly ModelProfile[], private readonly detect: (profileId: string) => GeminiCommand | null = geminiCommand) {
    super(store, "gemini", undefined, profiles);
    for (const s of store.listSessions().filter((s) => s.runtime === "gemini" && !s.archivedAt)) {
      this.settleLeftovers(s.id, { approvals: true });
      if (inTurn(s.status)) this.setStatus(s.id, "interrupted");
    }
  }

  cachedUsage(profileId: string): AccountUsage | null {
    return profileId === ANTIGRAVITY_PROFILE ? this.quota : null;
  }

  welcomeTip(): Promise<string | null> { return this.welcome.tip(this.detect(ANTIGRAVITY_PROFILE)); }

  async usage(profileId: string, refresh: boolean): Promise<AccountUsage | null> {
    if (profileId !== ANTIGRAVITY_PROFILE) return null;
    if (!refresh) return this.quota ?? emptyAntigravityUsage("展开左下角的额度面板即可读取账号额度。");
    const command = this.detect(profileId);
    if (!command?.antigravity) return this.quota = emptyAntigravityUsage(geminiMissing(profileId));
    return this.quotaRead ??= readAntigravityUsage(command)
      .then((usage) => this.quota = usage)
      .finally(() => { this.quotaRead = null; });
  }

  private async connect(profileId: string, cwd: string, autoApprove: boolean): Promise<Live> {
    const command = this.detect(profileId);
    if (!command) throw notSupported(geminiMissing(profileId));
    if (this.closing) throw notSupported("WorkStudio 正在关闭。");
    // Only the explicit login terminal may open the browser or ask for credentials.
    const env = { ...shellHelpEnv(this.store), ...withoutHostEnv(process.env), NO_BROWSER: "true" };
    const skipPrompts = !!command.antigravity && autoApprove;
    const live: Live = {
      antigravity: command.antigravity,
      unprompted: skipPrompts,
      conn: new AcpConnection({ ...command, args: [...command.args, command.antigravity ? "acp" : "--acp", ...(skipPrompts ? ["--dangerously-skip-permissions"] : [])], cwd, env, label: command.antigravity ? "Antigravity CLI" : "Gemini CLI", exposeStderr: false },
        async (method, p) => {
          if (method !== "session/request_permission") throw new AcpError("Unsupported ACP client request", -32601);
          return this.requestPermission(live, p as PermissionRequest);
        }),
    };
    this.connections.add(live);
    live.conn.once("exit", () => {
      this.connections.delete(live);
      clearTimeout(live.idle);
      if (live.studioId && this.live.get(live.studioId) === live) this.live.delete(live.studioId);
    });
    live.conn.on("notification", (method, p) => {
      if (method !== "session/update" || !live.busy || !p || typeof p !== "object") return;
      const { sessionId, update } = p as { sessionId?: string; update?: CallUpdate };
      if (sessionId === live.info?.sessionId && update) this.onUpdate(live, update);
    });
    try {
      await live.conn.request("initialize", {
        protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "WorkStudio", version: "1" },
      }, 20_000);
      return live;
    } catch (err) {
      await live.conn.close(250);
      throw startupError(profileId, err);
    }
  }

  private async open(profileId: string, cwd: string, ref?: string, options: SessionOptions = {}): Promise<Live> {
    const live = await this.connect(profileId, cwd, unprompted(profileId, options));
    try {
      const info = await live.conn.request<SessionInfo>(ref ? "session/load" : "session/new", { cwd, mcpServers: [], ...(ref ? { sessionId: ref } : {}) }, 30_000);
      // ACP loadSession may omit sessionId. Ignore historical replay notifications while loading.
      live.info = { ...info, sessionId: ref ?? info?.sessionId };
      if (!live.info.sessionId) throw new Error("ACP session id missing");
      return live;
    } catch (err) {
      await live.conn.close(250);
      throw startupError(profileId, err);
    }
  }

  private rememberCatalog(profileId: string, info: SessionInfo): ProfileChoices {
    const model = selectConfig(info, "model");
    const thought = selectConfig(info, "thought_level");
    const planning = profileId === ANTIGRAVITY_PROFILE && geminiPlans(info);
    const models: ModelOption[] = model ? values(model).map((o) => {
      const selected = o.value === model.currentValue;
      // ACP sends base models in configOptions and supported model/effort pairs in the legacy models list.
      // For the currently selected model, thought_level is authoritative (it can be absent for Orchestrator).
      const offered = selected ? values(thought).map((v) => v.value) :
        effortOrder.filter((level) => info.models?.availableModels?.some((m) => m.modelId === `${o.value}-${level}`));
      return {
        id: o.value, label: o.name || o.value, description: o.description,
        efforts: offered, isDefault: selected,
        ...(selected && thought && offered.includes(thought.currentValue) ? { defaultEffort: thought.currentValue } : {}),
      };
    }) : (info.models?.availableModels ?? []).map((m) => ({
      id: m.modelId, label: m.name || m.modelId, description: m.description, efforts: [], isDefault: m.modelId === info.models?.currentModelId,
    }));
    if (profileId === ANTIGRAVITY_PROFILE) {
      for (const item of models) {
        const pair = orchestratorDefaults(item.id);
        if (pair && supportsOrchestrator(info, pair)) item.orchestrator = pair;
      }
      if (supportsOrchestrator(info, CARBON_NEON_DEFAULTS)) models.push(CARBON_NEON);
    }
    const permissions = this.permissionModes(info).map((m) => ({ id: m.id, label: permissionNames[m.id] ?? m.name, description: m.description ?? "" }));
    if (profileId === ANTIGRAVITY_PROFILE && !permissions.some((p) => p.id === "yolo")) {
      permissions.push({ id: "yolo", label: "完全访问", description: "工具和终端命令自动批准，无需逐条确认。" });
    }
    const choices: ProfileChoices = {
      profileId,
      models,
      permissions,
      defaultPermission: this.defaultPermission(info) ?? "",
      ...(planning ? { geminiPlanning: true } : {}),
      source: "cli",
    };
    if (!choices.models.length) throw notSupported("Gemini CLI 未返回模型列表。请更新 Gemini CLI，再重新检测。");
    this.catalog.set(profileId, { at: Date.now(), choices });
    return choices;
  }

  choices(profileId: string): Promise<ProfileChoices> {
    if (!this.detect(profileId)) return Promise.reject(notSupported(geminiMissing(profileId)));
    const cached = this.catalog.get(profileId);
    if (cached && Date.now() - cached.at < 90_000) return Promise.resolve(cached.choices);
    const pending = this.probing.get(profileId);
    if (pending) return pending;
    const cwd = this.store.listWorkspaces().find((w) => w.builtin === "common")?.path ?? process.cwd();
    const probe = this.open(profileId, cwd).then(async (live) => {
      try { return this.rememberCatalog(profileId, live.info!); } finally { await live.conn.close(250); }
    }).finally(() => { this.probing.delete(profileId); });
    this.probing.set(profileId, probe);
    return probe;
  }

  async recheck(profileId: string): Promise<ProfileChoices> {
    await this.probing.get(profileId)?.catch(() => undefined);
    this.catalog.delete(profileId);
    return this.choices(profileId);
  }

  private async apply(live: Live, options: SessionOptions) {
    const info = live.info!;
    const { sessionId, models, modes } = info;
    const config = selectConfig(info, "model");
    const configure = async (select: SelectOption, value: string, failure: string) => {
      try {
        const result = await live.conn.request<Pick<SessionInfo, "configOptions">>("session/set_config_option", { sessionId, configId: select.id, value }, 10_000);
        if (result.configOptions) info.configOptions = result.configOptions;
        else select.currentValue = value;
        if (info.configOptions?.find((o) => o.id === select.id)?.currentValue !== value) throw Error("CLI did not apply the requested setting");
      } catch { throw notSupported(failure); }
    };
    const model = options.model;
    if (config && model && model !== config.currentValue) {
      if (!values(config).some((o) => o.value === model)) throw notSupported("Antigravity CLI 当前账号未提供所选模型。");
      await configure(config, model, "Antigravity CLI 未能切换到所选模型。");
    } else if (!config && model && model !== models?.currentModelId) {
      if (!models?.availableModels?.some((m) => m.modelId === model)) throw notSupported("Gemini CLI 当前账号未提供所选模型。");
      try { await live.conn.request("session/set_model", { sessionId, modelId: model }, 10_000); }
      catch { throw notSupported("Gemini CLI 未能切换到所选模型。"); }
      models.currentModelId = model;
    }
    const thought = selectConfig(info, "thought_level");
    const active = selectConfig(info, "model")?.currentValue;
    if (active && thought && !live.defaultEfforts?.has(active)) {
      (live.defaultEfforts ??= new Map()).set(active, thought.currentValue);
      if (live.studioId) this.saveEffortDefaults(live.studioId, live.defaultEfforts);
    }
    const fallback = active && thought ? live.defaultEfforts?.get(active) : undefined;
    const supported = values(thought).map((o) => o.value);
    const effort = options.effort ?? (fallback && supported.includes(fallback) ? fallback : undefined);
    if (effort && live.antigravity) {
      if (!thought || !supported.includes(effort)) throw notSupported("当前模型不支持所选推理深度。请重新选择档位。");
      if (effort !== thought.currentValue) await configure(thought, effort, "Antigravity CLI 未能切换到所选推理深度。");
    }
    const modeConfig = selectConfig(info, "mode");
    const planning = isPlanning(options);
    let mode = options.permission ?? this.defaultPermission(info);
    if (live.antigravity && mode === "yolo") mode = this.defaultPermission(info);
    if (live.antigravity && geminiPlans(info)) {
      mode = planning ? "plan" : mode === "plan" ? this.defaultPermission(info) : mode;
    } else if (options.plan === true) {
      throw notSupported("当前 Gemini CLI 不提供 Planning 模式。");
    }
    if (mode && modeConfig) {
      if (!values(modeConfig).some((o) => o.value === mode)) throw notSupported("Antigravity CLI 当前不提供所选工作模式或权限。");
      if (mode !== modeConfig.currentValue) await configure(modeConfig, mode, "Antigravity CLI 未能切换到所选工作模式或权限。");
    } else if (mode && mode !== modes?.currentModeId) {
      if (!modes?.availableModes?.some((m) => m.id === mode)) throw notSupported("Gemini CLI 当前不提供所选权限模式。");
      try { await live.conn.request("session/set_mode", { sessionId, modeId: mode }, 10_000); }
      catch { throw notSupported("Gemini CLI 未能切换权限模式。"); }
      modes.currentModeId = mode;
    }
  }

  private async applyOrchestratorPlanning(live: Live, pair: OrchestratorOptions) {
    if (!live.antigravity || !supportsOrchestrator(live.info!, pair)) throw notSupported("当前 Antigravity CLI 不支持所选的规划模型、执行模型或思考强度，请重新选择 Orchestrator 配置。");
    await this.apply(live, { ...pair.planner, plan: true, permission: "plan" });
  }

  private permissionModes(info: SessionInfo): NonNullable<Modes["availableModes"]> {
    const config = selectConfig(info, "mode");
    return config ? values(config).filter((o) => o.value !== "plan").map(({ value, ...o }) => ({ ...o, id: value })) : info.modes?.availableModes ?? [];
  }

  private defaultPermission(info: SessionInfo): string | undefined {
    const preferred = process.env.AMO_STUDIO_ASKING_DEFAULTS === "1" ? "default" : "yolo";
    const modes = this.permissionModes(info);
    return modes.find((m) => m.id === preferred)?.id ?? modes.find((m) => m.id === "default")?.id ?? modes[0]?.id;
  }

  private saveEffortDefaults(id: string, defaults: ReadonlyMap<string, string>) {
    this.store.setKv(EFFORT_DEFAULTS_KEY + id, JSON.stringify([...defaults]));
  }

  private loadEffortDefaults(id: string): Map<string, string> {
    try { return new Map(JSON.parse(this.store.getKv(EFFORT_DEFAULTS_KEY + id)?.value ?? "[]")); }
    catch { return new Map(); }
  }

  async startSession(input: StartInput): Promise<Session> {
    if (input.resumeFrom) throw notSupported("只支持接续 WorkStudio 创建的 Gemini 会话。");
    const live = await this.open(input.profileId, input.workspace.path, undefined, input.options);
    try {
      const catalog = this.rememberCatalog(input.profileId, live.info!);
      // Pin the initial model so resuming after a native CLI model change preserves the Studio selection.
      const model = input.options?.model ?? catalog.models.find((m) => m.isDefault)?.id;
      const options = { ...input.options, ...(model ? { model } : {}) };
      const pair = orchestratorPair(options);
      if (pair) await this.applyOrchestratorPlanning(live, pair);
      else await this.apply(live, options);
      const s = this.createSession({
        taskId: input.taskId, topicId: input.topicId, parentId: null, kind: "main", profileId: input.profileId,
        workspaceId: input.workspace.id, title: input.title ?? "Gemini", runtimeRef: live.info!.sessionId, options,
      });
      live.studioId = s.id;
      if (live.defaultEfforts) this.saveEffortDefaults(s.id, live.defaultEfforts);
      this.live.set(s.id, live);
      if (input.text?.trim()) await this.sendMessage(s.id, input.text);
      else this.armIdle(live);
      return this.requireSession(s.id);
    } catch (err) {
      await live.conn.close(250);
      throw err;
    }
  }

  async detachSession(id: string): Promise<void> {
    if (this.pending.has(id)) throw Object.assign(new Error("请等待当前回复结束后再切换渠道"), { code: "conflict" });
    this.discardQueue(id);
    const live = this.live.get(id);
    if (!live) return;
    clearTimeout(live.idle);
    this.live.delete(id);
    await live.conn.close(250);
  }

  async attachSession(id: string, input: AttachSessionInput): Promise<Session> {
    this.requireSession(id);
    const live = await this.open(input.profileId, input.workspace.path, undefined, input.options);
    try {
      const catalog = this.rememberCatalog(input.profileId, live.info!);
      const model = input.options?.model ?? catalog.models.find((m) => m.isDefault)?.id;
      const options = { ...input.options, ...(model ? { model } : {}) };
      const pair = orchestratorPair(options);
      if (pair) await this.applyOrchestratorPlanning(live, pair);
      else await this.apply(live, options);
      await this.detachSession(id);
      const s = this.updateSession(id, {
        runtime: "gemini",
        profileId: input.profileId,
        runtimeRef: live.info!.sessionId,
        options,
        status: "idle",
        wake: null,
      });
      live.studioId = s.id;
      if (live.defaultEfforts) this.saveEffortDefaults(s.id, live.defaultEfforts);
      this.live.set(s.id, live);
      this.armIdle(live);
      return s;
    } catch (err) {
      await live.conn.close(250);
      throw err;
    }
  }

  private armIdle(live: Live) {
    clearTimeout(live.idle);
    if (!live.conn.alive || live.busy || this.closing) return;
    live.idle = setTimeout(() => void live.conn.close(250), 5 * 60_000).unref();
  }

  async sendMessage(id: string, text: string, images: readonly Attachment[] = [], opts: SendOptions = {}): Promise<{ mode: SendMode }> {
    this.writable(id);
    const queued = this.pending.has(id);
    const item = this.appendItem(id, { type: "user", text, ...(queued ? { delivery: "waiting" as const } : {}), ...(images.length ? { images: images.map((a) => ({ id: a.id, path: a.path })) } : {}) });
    return this.submit(id, { itemId: item.id, text, images }, opts);
  }

  async resend(id: string, itemId: string, images: readonly Attachment[], opts: SendOptions = {}): Promise<{ mode: SendMode }> {
    this.writable(id);
    const item = this.store.getItem(itemId);
    if (item?.type !== "user" || item.sessionId !== id || (item.delivery !== "unsent" && item.delivery !== "held")) throw notSupported("这条消息不能重新发送。");
    const queued = this.pending.has(id);
    this.updateItem(itemId, (it) => it.type === "user" ? withDelivery(it, queued ? "waiting" : undefined) : it);
    return this.submit(id, { itemId, text: item.text, images }, opts);
  }

  private submit(id: string, draft: Draft, opts: SendOptions): { mode: SendMode } {
    if (!this.pending.has(id)) {
      this.startRun(id, draft);
      return { mode: "start" };
    }
    const queue = this.queues.get(id) ?? [];
    this.queues.set(id, queue);
    if (opts.now) {
      queue.unshift(draft);
      void this.interrupt(id);
    } else queue.push(draft);
    return { mode: "queue" };
  }

  async sendNow(id: string, itemId: string): Promise<void> {
    const queue = this.queues.get(id);
    const at = queue?.findIndex((draft) => draft.itemId === itemId) ?? -1;
    if (queue && at >= 0) {
      queue.unshift(queue.splice(at, 1)[0]!);
      await this.interrupt(id);
    }
  }

  private startRun(id: string, draft: Draft) {
    this.updateItem(draft.itemId, (it) => it.type === "user" && it.delivery === "waiting" ? withDelivery(it, undefined) : it);
    const startedAt = this.now().toISOString();
    const turn = this.appendItem(id, { type: "turn", state: "running", startedAt, turnId: newId("gem") });
    const run: Run = { draft, turnId: turn.id, tools: new Map(), approvals: new Map() };
    this.pending.set(id, run);
    this.setStatus(id, "running");
    run.done = this.run(id, run);
  }

  private async run(id: string, run: Run) {
    let live = this.live.get(id);
    let state: TurnState = "completed";
    let usage: TurnUsage | undefined;
    let error: string | undefined;
    let sent = false;
    try {
      const session = this.writable(id);
      const pair = orchestratorPair(session.options);
      run.planning = isPlanning(session.options);
      run.orchestratorPlanning = !!pair;
      run.autoApprove = autoApproval(session.profileId, session.options);
      // Antigravity's bypass is a process flag. Leaving or entering it requires a fresh process for this same session.
      if (live?.conn.alive && live.unprompted !== unprompted(session.profileId, session.options)) await live.conn.close(250);
      if (!live?.conn.alive) {
        const cwd = this.store.getWorkspace(session.workspaceId)?.path;
        if (!cwd || !isAbsolute(cwd)) throw notSupported("Gemini 会话的工作目录找不到了。");
        live = await this.open(session.profileId, cwd, session.runtimeRef!, session.options);
        live.studioId = id;
        if (live.antigravity) live.defaultEfforts = this.loadEffortDefaults(id);
        this.live.set(id, live);
      }
      clearTimeout(live.idle);
      live.busy = run;
      if (!run.stopped) {
        if (pair) await this.applyOrchestratorPlanning(live, pair);
        else await this.apply(live, session.options);
      }
      if (!run.stopped) {
        const prompt: PromptBlock[] = [];
        if (run.draft.text) prompt.push({ type: "text", text: run.draft.text });
        prompt.push({ type: "text", text: SEARCH_GUIDANCE });
        if (pair) prompt.push({ type: "text", text: ORCHESTRATOR_PLAN_GUIDANCE });
        else if (autoPlanning(session.profileId, session.options)) prompt.push({ type: "text", text: PLANNING_GUIDANCE });
        for (const a of run.draft.images) {
          if (!a.mime.startsWith("image/")) throw notSupported("Gemini CLI 这里只接收图片附件。");
          prompt.push({ type: "image", data: (await readFile(a.path)).toString("base64"), mimeType: a.mime });
        }
        if (!run.stopped) {
          this.updateItem(run.draft.itemId, (it) => it.type === "user" ? withDelivery(it, undefined) : it);
          sent = true;
          const active = live;
          const send = async (blocks: PromptBlock[]) => {
            const result = await active.conn.request<PromptResult>("session/prompt", { sessionId: active.info!.sessionId, prompt: blocks }, 0);
            usage = addPromptUsage(usage, result.usage);
            return result;
          };
          let result = await send(prompt);
          if (pair && !run.stopped && result.stopReason === "end_turn" && session.options.permission !== "plan") {
            if (!run.planWritten) throw notSupported("规划模型没有输出方案，本轮未交给执行模型。");
            this.finishOutput(run);
            await this.apply(live, { ...pair.executor, permission: session.options.permission, plan: false });
            run.orchestratorPlanning = false;
            run.planning = false;
            if (!run.stopped) result = await send([{ type: "text", text: ORCHESTRATOR_EXECUTE_GUIDANCE }]);
          }
          if (result.stopReason === "cancelled") state = "interrupted";
          else if (result.stopReason !== "end_turn") {
            state = "failed";
            error = "Gemini CLI 提前结束了本轮回复。";
          }
        }
      }
    } catch (err) {
      state = "failed";
      error = (err as { code?: string }).code === "bad_request" ? (err as Error).message : "Gemini CLI 执行失败。请检查账号、模型额度或网络后重试。";
    }
    if (run.stopped) { state = "interrupted"; error = undefined; }
    this.finishOutput(run);
    this.cancelApprovals(run);
    for (const itemId of run.tools.values()) this.updateItem(itemId, (it) => it.type === "tool" && it.status === "running" ? { ...it, status: "failed" } : it);
    if (!sent) this.updateItem(run.draft.itemId, (it) => it.type === "user" ? withDelivery(it, "unsent") : it);
    if (error) this.appendItem(id, { type: "error", message: error });
    this.updateItem(run.turnId, (it) => it.type === "turn" ? { ...it, state, endedAt: this.now().toISOString(), ...(usage ? { usage } : {}), ...(error ? { error } : {}) } : it);
    if (live) { live.busy = undefined; this.armIdle(live); }
    this.pending.delete(id);
    const queue = this.queues.get(id);
    const next = !this.closing && !this.requireSession(id).archivedAt && state !== "failed" ? queue?.shift() : undefined;
    if (state === "failed") this.discardQueue(id);
    if (!queue?.length) this.queues.delete(id);
    if (next) this.startRun(id, next);
    else this.setStatus(id, state === "failed" ? "error" : state);
  }

  private finishOutput(run: Run) {
    const out = run.output;
    if (!out) return;
    this.updateItem(out.id, (it) => it.type === "agent" ? { ...it, markdown: out.text, streaming: false } : it.type === "reasoning" ? { ...it, text: out.text, streaming: false } : it);
    run.output = undefined;
  }

  private onUpdate(live: Live, update: CallUpdate) {
    const id = live.studioId!;
    const run = live.busy!;
    const type = update.sessionUpdate === "agent_message_chunk" ? "agent" : update.sessionUpdate === "agent_thought_chunk" ? "reasoning" : null;
    const chunk = update.content?.type === "text" ? update.content.text : undefined;
    if (type && chunk) {
      if (run.orchestratorPlanning && type === "agent" && chunk.trim()) run.planWritten = true;
      if (run.output?.type === type) {
        run.output.text += chunk;
        this.emitTransient({ type: "item.delta", sessionId: id, itemId: run.output.id, append: chunk });
      } else {
        this.finishOutput(run);
        const item = this.appendItem(id, type === "agent" ? { type, markdown: chunk, streaming: true } : { type, text: chunk, streaming: true });
        run.output = { type, id: item.id, text: chunk };
      }
      return;
    }
    if (!update.toolCallId || (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update")) return;
    this.finishOutput(run);
    const status = update.status === "completed" || update.status === "failed" ? update.status : "running";
    const previous = run.tools.get(update.toolCallId);
    if (previous) this.updateItem(previous, (it) => it.type === "tool" ? { ...it, status, summary: update.title ?? it.summary } : it);
    else {
      const item = this.appendItem(id, { type: "tool", name: "Gemini CLI", summary: update.title ?? "工具调用", status });
      run.tools.set(update.toolCallId, item.id);
    }
  }

  private requestPermission(live: Live, p: PermissionRequest): Promise<Outcome> {
    const run = live.busy;
    const id = live.studioId;
    if (!run || !id || run.stopped || p?.sessionId !== live.info?.sessionId || !Array.isArray(p.options)) return Promise.resolve(cancelled);
    const allowOnce = p.options.find((o) => o.kind === "allow_once");
    if (run.orchestratorPlanning) {
      const kind = p.toolCall?.kind;
      const readOnly = kind === "read" || kind === "search" || (kind === "execute" && autoApproveGeminiTerminal(geminiTerminalPolicy(this.store), p.toolCall.rawInput, true));
      return Promise.resolve(allowOnce && readOnly ? { outcome: { outcome: "selected", optionId: allowOnce.optionId } } : cancelled);
    }
    if (run.autoApprove) {
      const allowed = allowOnce ?? p.options.find((o) => o.kind === "allow_always");
      return Promise.resolve(allowed ? { outcome: { outcome: "selected", optionId: allowed.optionId } } : cancelled);
    }
    if (allowOnce && p.toolCall?.kind === "execute" && autoApproveGeminiTerminal(geminiTerminalPolicy(this.store), p.toolCall.rawInput, !!run.planning)) {
      return Promise.resolve({ outcome: { outcome: "selected", optionId: allowOnce.optionId } });
    }
    const approvalId = newId("gap");
    const item = this.appendItem(id, { type: "approval", approvalId, kind: p.toolCall?.kind === "execute" ? "command" : "permissions", summary: p.toolCall?.title ?? "Gemini CLI 请求执行工具", state: "pending" });
    const decision = new Promise<Outcome>((resolve) => run.approvals.set(approvalId, { itemId: item.id, options: p.options, resolve }));
    this.setStatus(id, "awaiting-approval");
    return decision;
  }

  async respondApproval(id: string, approvalId: string, decision: ApprovalDecision): Promise<void> {
    const run = this.pending.get(id);
    const approval = run?.approvals.get(approvalId);
    if (!run || !approval) throw notSupported("Gemini 工具审批已结束。");
    const option = approval.options.find((o) => o.kind === (decision === "accept" ? "allow_once" : "reject_once"));
    if (decision === "accept" && !option) throw notSupported("Gemini CLI 未提供单次允许。");
    run.approvals.delete(approvalId);
    this.updateItem(approval.itemId, (it) => it.type === "approval" ? { ...it, state: decision === "accept" ? "accepted" : "declined" } : it);
    if (!run.approvals.size) this.setStatus(id, "running");
    approval.resolve(option ? { outcome: { outcome: "selected", optionId: option.optionId } } : cancelled);
  }

  private cancelApprovals(run: Run) {
    for (const approval of run.approvals.values()) {
      this.updateItem(approval.itemId, (it) => it.type === "approval" ? { ...it, state: "resolved-elsewhere" } : it);
      approval.resolve(cancelled);
    }
    run.approvals.clear();
  }

  async interrupt(id: string): Promise<void> {
    const run = this.pending.get(id);
    if (!run || run.stopped) return;
    run.stopped = true;
    this.cancelApprovals(run);
    const live = this.live.get(id);
    if (!live?.info) return;
    live.conn.notify("session/cancel", { sessionId: live.info.sessionId });
    this.armStopGrace(id, STOP_GRACE_MS, () => this.pending.get(id) === run, () => live.conn.kill(), "关闭 Gemini CLI");
  }

  private discardQueue(id: string) {
    for (const draft of this.queues.get(id) ?? []) this.updateItem(draft.itemId, (it) => it.type === "user" ? withDelivery(it, "unsent") : it);
    this.queues.delete(id);
  }

  async archive(id: string): Promise<Session[]> {
    const changed = this.archiveTree(id);
    await this.putAway(changed);
    return changed;
  }

  async putAway(sessions: readonly Session[]): Promise<void> {
    for (const s of sessions) {
      this.discardQueue(s.id);
      const current = this.pending.get(s.id);
      await this.interrupt(s.id);
      await this.live.get(s.id)?.conn.close(250);
      await current?.done;
    }
  }

  async takeBack(): Promise<void> {}

  async unarchive(id: string): Promise<Session[]> { return this.unarchiveTree(id); }
  async rename(id: string, title: string): Promise<Session> { return this.updateSession(id, { title }); }
  async setOptions(id: string, options: SessionOptions): Promise<Session> { this.writable(id); return this.updateSession(id, { options }); }
  setWriter(id: string, writer: Session["writer"]): Session { return this.updateSession(id, { writer }); }
  async fork(): Promise<Session> { throw notSupported("Gemini CLI 会话暂不支持分支。"); }
  async attachInfo(): Promise<never> { throw notSupported("Gemini CLI 会话不支持关联终端。"); }
  async answerQuestion(): Promise<void> { throw notSupported("Gemini CLI 会话没有待回答的表单。"); }

  async closeAll(): Promise<void> {
    this.closing = true;
    const welcomeClosed = this.welcome.close();
    const pending = [...this.pending];
    for (const [id] of pending) { this.discardQueue(id); await this.interrupt(id); }
    await Promise.all([...this.connections].map((live) => live.conn.close(250)));
    await Promise.all(pending.map(([, run]) => run.done));
    await Promise.allSettled(this.probing.values());
    await welcomeClosed;
  }
}
