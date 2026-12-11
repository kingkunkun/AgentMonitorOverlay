import type { ApprovalRules } from "../../core/approval-rules.js";
import { randomUUID } from "node:crypto";
import { inTurn, titleFromText, type ApprovalDecision, type Attachment, type CodexModeState, type Id, type ModelOption, type ModelProfile, type ProfileChoices, type QuestionReply, type Session, type SessionOptions, type SlashCommand, type SlashCommandList, type SlashCommandResult, type UserDelivery, type Workspace, type AccountUsage, type codex, type MessageSender } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";
import { codexThreadParams, profileGone, type CodexConfig } from "../profiles.js";
import { McpIdentities } from "../../mcp/identity.js";
import { codexAutoCompactConfig } from "../compact.js";
import { CODEX_DEFAULT_PERMISSION, codexPermission, codexPermissions } from "../choices.js";
import type { CliRecord } from "../../core/purging.js";
import { RecordInUse, RuntimeBase, STOP_GRACE_MS, type AskOnceRequest, type AttachSessionInput, type ForkSpec, type RuntimeEvents, type SendOptions } from "../runtime.js";
import { withDelivery } from "../items.js";
import type { CodexServerHandle } from "./server-manager.js";
import type { CodexCommand } from "./command.js";
import { codexAskOnce } from "./ask-once.js";
import { codexUsage, isTokenExpired, reviewTarget, STANDARD_TIER, toModelOption, type CodexModel, type CodexSkill, type GetAccountRateLimitsResponse } from "./account.js";
import { CodexAsks } from "./asks.js";
import { CodexEvents } from "./events.js";
import { newSessionState, type CodexCore, type SessionState } from "./state.js";
import { mcpSkippedNotice } from "../mcp-launch.js";
import { CodexCompanyTools, companyToolsUnavailable } from "./company-tools.js";
import { RpcError } from "./rpc-client.js";
import { LOCAL_CODEX_PROXY } from "./local-proxy.js";

export { codexRetry, codexUsage, fastTier, reviewTarget } from "./account.js";
export { describePlan, describeReview, describeTool, inputQuestions } from "./describe.js";

// Drives Codex sessions through app-server and turns its events into Studio sessions and items.
// Behaviour follows studio/spikes/RESULTS.md: approvals are broadcast and first-answer-wins, forks must carry an explicit
// provider, parent/child links are only available when threads start, and subagent events arrive on the parent's
// connection.
// Stage 16 split the runtime: this file keeps the operations and the servers; what their notifications become is
// CodexEvents' (events.ts), approvals and questions CodexAsks' (asks.ts).

/** How long an unsubscribed thread is waited for to unload (thread/closed) before it is resumed anyway. */
const AMO_RELOAD_WAIT_MS = 5_000;
/** How long a resumed thread's turn waits for its client to list the AMO tools again (amoToolsListed). */
const AMO_RELIST_WAIT_MS = 5_000;

/** What the runtime needs from the server manager; CodexServerManager satisfies it, tests can fake it. */
export interface CodexServers {
  ensure(profileId: string): Promise<CodexServerHandle>;
  on(event: "ready", listener: (handle: CodexServerHandle) => void): unknown;
  /** Studio's MCP servers that are on but Codex cannot take (server-manager.ts). */
  unsupportedMcp?(): Array<{ name: string; type: string }>;
  /** The command and environment a one-off `codex exec` runs with on this computer's login (自动命名, askOnce). */
  execSetup?(): { cmd: CodexCommand; env: NodeJS.ProcessEnv };
}

export interface CodexRuntimeOptions {
  store: Store;
  servers: CodexServers;
  profiles: readonly ModelProfile[];
  now?: () => Date;
  /** 停止 not answered by the app-server this long: Studio takes the turn as stopped (default STOP_GRACE_MS). */
  stopGraceMs?: number;
  /**
   * Tests only: fixed approval policy and sandbox for every session. Otherwise each session's permission option
   * decides (choices.ts; default "ask": outside the Windows sandbox, every command except known-safe reads waits for
   * the person — user decision 2026-10-13, spikes/RESULTS.md s9-02). Applied at thread start, on resume and on every
   * turn, so older threads and switched options follow it.
   */
  approvalPolicy?: "untrusted" | "on-request" | "never";
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  /** Set when app-servers have the AMO MCP: every thread then names its session to it (spikes/RESULTS.md section j). */
  identities?: McpIdentities;
  /**
   * AMO's general part and the role card for a thread about to start (2026-10-17; the general part since R3-30), to be
   * forked or resumed: its developer instructions, so a Codex session knows its place from the first turn. `roleGiven`
   * notes what the thread was loaded with (core/role.ts, threadLoaded: what it still lacks comes with its next message).
   */
  roleInstructions?: (who: { sessionId: Id } | { taskId: Id | null; topicId: Id | null; squadId?: Id; workspaceId: Id; kind: "main" | "fork"; tools?: SessionOptions["tools"] }) => string | undefined;
  roleGiven?: (sessionId: Id, how: "started" | "resumed" | { from: Id; cut: boolean }) => void;
  /**
   * AMO MCP 瘦身 (plans/mcp-size.md, 2026-11-26): whether the thread's AMO tools should be listed anew before this turn
   * (its state changed since the app-server listed them). Asked only when the thread can be reloaded; true counts as tried.
   */
  amoToolsStale?: (sessionId: Id) => boolean;
  /** Resolves true once the session's client lists its AMO tools next, false after `ms` without (mcp/slim.ts nextListing). */
  amoToolsListed?: (sessionId: Id, ms: number) => Promise<boolean>;
  /** What an AMO tool call the person is asked to approve would change (AmoTool.approvalNote), for the card. */
  approvalNote?: (sessionId: Id, toolName: string, args: Record<string, unknown>) => string | undefined;
  /** Why the session may not ask the person now (R4-14, CodexCore.askGate). */
  askGate?: (sessionId: Id) => string | null;
  /** 审批规则 (R5-3): asked before a command goes to the person (core/approval-rules.ts). */
  approvalRules?: ApprovalRules;
}

/** Every change, already persisted (except `item.delta`, which carries the last persisted seq), and log lines. */
export type CodexRuntimeEvents = RuntimeEvents;

export class CodexRuntime extends RuntimeBase {
  private readonly state = new Map<Id, SessionState>();
  private readonly attached = new WeakSet<CodexServerHandle["client"]>();
  /** Threads a (re)connected server has still to resume, by session: runs it, or waits for it (resubscribe, threadReady). */
  private readonly toResume = new Map<Id, () => Promise<void>>();
  private readonly usageCache = new Map<Id, AccountUsage>();
  private readonly modelCache = new Map<Id, { at: number; models: ModelOption[] }>();
  private readonly listingModels = new Map<string, Promise<ModelOption[]>>();
  /** skills/list per profile and folder. */
  private readonly skillCache = new Map<string, { at: number; skills: CodexSkill[] }>();
  private readonly companyTools = new CodexCompanyTools();
  private readonly startingTurns = new Map<Id, number>();
  private readonly modeEdits = new Map<Id, Promise<void>>();
  private readonly asks: CodexAsks;
  private readonly events: CodexEvents;

  constructor(private readonly options: CodexRuntimeOptions) {
    super(options.store, "codex", options.now, options.profiles);
    const core: CodexCore = {
      ...this.makeCore(),
      sessionState: (id) => this.sessionState(id),
      knownState: (id) => this.state.get(id),
      findByThread: (threadId) => this.findByThread(threadId),
      handleFor: (profileId) => this.handleFor(profileId),
      profile: (id) => this.profile(id),
      ...(options.approvalNote ? { approvalNote: options.approvalNote } : {}),
      ...(options.askGate ? { askGate: options.askGate } : {}),
      ...(options.approvalRules ? { approvalRules: options.approvalRules } : {}),
    };
    this.asks = new CodexAsks(core);
    this.events = new CodexEvents(
      core,
      this.asks,
      (profileId, limits) => {
        const profile = this.options.profiles.find((p) => p.id === profileId);
        if (profile && profile.provider === null) this.usageCache.set(profile.id, codexUsage(profile, limits));
      },
      (sessionId) => void this.afterTurn(sessionId),
    );
    this.asks.cancelStale();
    // Sessions not running any more (the last Host stopped mid-turn): close what that turn left open.
    for (const s of this.store.listSessions()) {
      if (s.runtime === "codex" && !inTurn(s.status)) this.settleTurn(s.id, false);
    }
    options.servers.on("ready", (handle) => {
      this.attach(handle);
      // A new app-server may list other models (Codex updated, or its model catalog changed): the next ask goes to it.
      this.dropModels(handle.profileId);
      void this.resubscribe(handle).catch((err: unknown) => this.emit("log", `resubscribe failed: ${String(err)}`));
    });
  }

  /** Approvals waiting in the session (their request ids). */
  pendingApprovals(sessionId: Id): string[] {
    return this.asks.pendingApprovals(sessionId);
  }

  // ---- operations -------------------------------------------------------------------------------------------------

  /** Creates a main session in a task and starts its Codex thread; sends `text` as the first turn when given. */
  async startSession(input: { taskId: Id | null; topicId: Id | null; squadId?: Id; profileId: Id; workspace: Workspace; title?: string; text?: string; by?: MessageSender; options?: SessionOptions }): Promise<Session> {
    const profile = this.profile(input.profileId);
    const handle = await this.handleFor(profile.id);
    const options = input.options ?? {};
    // thread/start lists the AMO tools before the thread is bound: the token stands for the session until then.
    const token = this.options.identities?.issue({ taskId: input.taskId, topicId: input.topicId, squadId: input.squadId, workspaceId: input.workspace.id, kind: "main", runtime: "codex", tools: options.tools });
    const developerInstructions = token ? this.options.roleInstructions?.({ taskId: input.taskId, topicId: input.topicId, squadId: input.squadId, workspaceId: input.workspace.id, kind: "main", tools: options.tools }) : undefined;
    const started = await handle.client.request("thread/start", {
      cwd: input.workspace.path,
      ...this.permissions(options),
      ...this.threadParams(profile, token),
      ...(options.model ? { model: options.model } : {}),
      ...(developerInstructions ? { developerInstructions } : {}),
    });
    const existing = this.findByThread(started.thread.id);
    const session = existing ?? this.createSession({
      taskId: input.taskId,
      topicId: input.topicId,
      ...(input.squadId ? { squadId: input.squadId } : {}),
      parentId: null,
      kind: "main",
      profileId: profile.id,
      workspaceId: input.workspace.id,
      title: input.title ?? "",
      runtimeRef: started.thread.id,
      options,
    });
    if (token) this.options.identities!.bind(token, session.id);
    if (developerInstructions) this.options.roleGiven?.(session.id, "started");
    // MCP servers that are on but Codex cannot take (SSE) are left out of its config: say so instead of nothing (2026-11-09).
    const skipped = existing ? [] : (this.options.servers.unsupportedMcp?.() ?? []);
    if (skipped.length) this.appendItem(session.id, { type: "notice", level: "warning", message: mcpSkippedNotice(skipped, "Codex") });
    if (input.text) await this.sendMessage(session.id, input.text, [], { by: input.by });
    return this.store.getSession(session.id)!;
  }

  /**
   * Starts a turn, or steers the running one; images go as `localImage` input (app-server reads the file). A steered
   * message shows at once as `waiting` (2026-11-02: before, it showed only once read, and a 停止 before that lost it
   * unseen); `now` (立即发送) then makes the turn give way to it.
   */
  async detachSession(sessionId: Id): Promise<void> {
    if (this.state.get(sessionId)?.activeTurnId || this.startingTurns.has(sessionId) || this.modeEdits.has(sessionId)) {
      throw Object.assign(new Error("请等待当前回复或模式切换结束后再切换渠道"), { code: "conflict" });
    }
    this.state.delete(sessionId);
  }

  async attachSession(sessionId: Id, input: AttachSessionInput): Promise<Session> {
    const current = this.requireSession(sessionId);
    const profile = this.profile(input.profileId);
    const handle = await this.handleFor(profile.id);
    const options = input.options ?? {};
    const kind = current.kind === "fork" ? "fork" : "main";
    const token = this.options.identities?.issue({ taskId: current.taskId, topicId: current.topicId, ...(current.squadId ? { squadId: current.squadId } : {}), workspaceId: input.workspace.id, kind, runtime: "codex", tools: options.tools });
    const developerInstructions = token ? this.options.roleInstructions?.({ taskId: current.taskId, topicId: current.topicId, ...(current.squadId ? { squadId: current.squadId } : {}), workspaceId: input.workspace.id, kind, tools: options.tools }) : undefined;
    const started = await handle.client.request("thread/start", {
      cwd: input.workspace.path,
      ...this.permissions(options),
      ...this.threadParams(profile, token),
      ...(options.model ? { model: options.model } : {}),
      ...(developerInstructions ? { developerInstructions } : {}),
    });
    this.state.delete(sessionId);
    const session = this.updateSession(sessionId, {
      runtime: "codex",
      profileId: profile.id,
      runtimeRef: started.thread.id,
      options,
      status: "idle",
      wake: null,
    });
    if (token) this.options.identities!.bind(token, session.id);
    if (developerInstructions) this.options.roleGiven?.(session.id, "started");
    const skipped = this.options.servers.unsupportedMcp?.() ?? [];
    if (skipped.length) this.appendItem(session.id, { type: "notice", level: "warning", message: mcpSkippedNotice(skipped, "Codex") });
    return session;
  }

  async sendMessage(sessionId: Id, text: string, images: readonly Attachment[] = [], options: SendOptions = {}): Promise<{ mode: "start" | "steer" }> {
    return this.send(sessionId, text, images, [], options);
  }

  /** `extra`: more input (a skill); `again`: the row of a message sent again (重新发送), reused instead of a new one. */
  private async send(sessionId: Id, text: string, images: readonly Attachment[], extra: readonly codex.v2.UserInput[], options: SendOptions = {}, again?: Id): Promise<{ mode: "start" | "steer" }> {
    const session = this.writable(sessionId);
    if (this.modeEdits.has(sessionId)) throw Object.assign(new Error("正在切换对话模式，请稍后再发送"), { code: "conflict" });
    const handle = await this.threadReady(session);
    const st = this.sessionState(sessionId);
    // Capability discovery may have yielded while the person started work. A company assignment must never
    // become a steer into that turn; also cover turn/start before its turn/started notification arrives.
    if (again && this.store.getItem(again)?.raw?.method === "user/company-inbox" && (st.activeTurnId || inTurn(this.store.getSession(sessionId)!.status) || this.startingTurns.has(sessionId))) throw companyToolsUnavailable("当前会话已开始另一项任务，公司群消息尚未发送，请空闲后重试。");
    const input: codex.v2.UserInput[] = [...(text ? [{ type: "text" as const, text, text_elements: [] }] : []), ...images.map((a) => ({ type: "localImage" as const, path: a.path })), ...extra];
    if (!session.title) this.updateSession(sessionId, { title: titleFromText(text) || "图片" });
    // The person's next message is the answer to request_user_input_async (the card, or typed by hand).
    this.asks.closeAsync(sessionId);
    const setDelivery = (itemId: Id, delivery: UserDelivery | undefined) => this.updateItem(itemId, (it) => (it.type === "user" ? withDelivery(it, delivery) : it));
    let row = again;
    if (st.activeTurnId) {
      // Studio's row from the start; Codex echoes the id back with the message once it read it (events.ts).
      const clientId = randomUUID();
      if (row) setDelivery(row, "waiting");
      else {
        const pictures = images.map((a) => ({ id: a.id, path: a.path }));
        row = this.appendItem(sessionId, { type: "user", text, ...(pictures.length ? { images: pictures } : {}), delivery: "waiting", ...(options.by ? { by: options.by } : {}) }, { method: "user/steer", turnId: st.activeTurnId }).id;
      }
      const entry = { itemId: row, kind: "steer" as const, input };
      st.sent.set(clientId, entry);
      try {
        await handle.client.request("turn/steer", { threadId: session.runtimeRef!, expectedTurnId: st.activeTurnId, input, clientUserMessageId: clientId });
        // An async question answered while its turn still runs: the session runs again (unless something else waits).
        if (this.store.getSession(sessionId)?.status === "awaiting-answer") this.asks.afterAnswer(sessionId);
        if (options.now) await this.sendNow(sessionId, row);
        return { mode: "steer" };
      } catch (err) {
        // The turn ended meanwhile and afterTurn took the message on to the next turn: it is on its way.
        if (st.sent.get(clientId) !== entry) return { mode: "start" };
        st.sent.delete(clientId);
        // The turn ended as the message went out (its turn/completed not handled yet): it starts the next turn instead
        // of failing (2026-10-21: "turn/steer: no active turn to steer").
        if (!/no active turn/i.test(err instanceof Error ? err.message : String(err))) {
          setDelivery(row, "unsent");
          throw err;
        }
      }
    }
    // Its AMO tools follow its state (拉进协作, a topic, 主控, mail, loads) before the turn (plans/mcp-size.md).
    await this.reloadForAmoTools(session, handle);
    // A row shown already goes with an id, so its echo settles it rather than adding another; else the echo's row says whose it is.
    const clientId = randomUUID();
    if (!row) st.by.set(clientId, options.by);
    else {
      setDelivery(row, undefined);
      st.sent.set(clientId, { itemId: row, kind: "start", input });
    }
    // Status and the active turn come from turn/started and turn/completed: a short turn can finish before this
    // response arrives, so setting them here would leave the session stuck in "running".
    this.startingTurns.set(sessionId, (this.startingTurns.get(sessionId) ?? 0) + 1);
    try {
      await handle.client.request("turn/start", { threadId: session.runtimeRef!, input, clientUserMessageId: clientId, ...this.turnOptions(session.options), ...(await this.collaborationMode(session)), ...(await this.serviceTier(session)) });
    } catch (err) {
      st.by.delete(clientId);
      if (row) {
        st.sent.delete(clientId);
        setDelivery(row, "unsent");
      }
      throw err;
    } finally {
      const remaining = (this.startingTurns.get(sessionId) ?? 1) - 1;
      if (remaining) this.startingTurns.set(sessionId, remaining);
      else this.startingTurns.delete(sessionId);
    }
    return { mode: "start" };
  }

  /**
   * 立即发送 (2026-11-02): Codex reads a steered message at its next step — while a command runs, only once it is done.
   * As the TUI's "press esc to interrupt and send immediately": the turn is interrupted, and the messages it did not
   * read go on as the next turn (afterTurn).
   */
  async sendNow(sessionId: Id, itemId: Id): Promise<void> {
    const session = this.writable(sessionId);
    const st = this.sessionState(sessionId);
    const waiting = [...st.sent.values()].some((m) => m.itemId === itemId && m.kind === "steer");
    if (!waiting || !st.activeTurnId || !session.runtimeRef) return;
    const handle = await this.threadReady(session);
    if (!st.activeTurnId) return;
    await handle.client.request("turn/interrupt", { threadId: session.runtimeRef, turnId: st.activeTurnId });
  }

  /** 重新发送 (2026-11-02): a message Codex never read goes again, as the same row; also a held one of Studio's inbox. */
  async resend(sessionId: Id, itemId: Id, images: readonly Attachment[] = [], options: SendOptions = {}): Promise<{ mode: "start" | "steer" }> {
    const session = this.writable(sessionId);
    const item = this.store.getItem(itemId);
    if (item?.type !== "user" || item.sessionId !== sessionId) throw Object.assign(new Error(`message ${itemId} not found`), { code: "not_found" });
    if (item.delivery !== "unsent" && item.delivery !== "held") return { mode: this.sessionState(sessionId).activeTurnId ? "steer" : "start" };
    if (item.raw?.method === "user/company-inbox") {
      try {
        const handle = await this.handleFor(session.profileId);
        const idle = () => { const current = this.store.getSession(sessionId); return !!current && !inTurn(current.status) && !this.sessionState(sessionId).activeTurnId && !this.startingTurns.has(sessionId); };
        const profileIdle = () => !this.store.listSessions().some((s) => s.runtime === "codex" && s.profileId === session.profileId && !s.archivedAt && (inTurn(s.status) || this.state.get(s.id)?.activeTurnId || this.startingTurns.has(s.id)));
        await this.companyTools.ensure(handle.client, session.runtimeRef!, idle, profileIdle);
      } catch (err) {
        if (err && typeof err === "object" && "deliveryNotAttempted" in err) throw err;
        throw companyToolsUnavailable("Codex 连接尚未就绪，本条公司群任务没有启动，请稍后重试。");
      }
    }
    return this.send(sessionId, item.text, images, [], options, itemId);
  }

  /**
   * A turn ended with steered messages it never read (stopped, given way to 立即发送, or ended as they came): Codex has
   * dropped them, so they go on as the next turn, as the TUI does — the first starts it, the rest are steered into it.
   * 2026-11-02, the user: a message waiting when 停止 is pressed is sent, not lost (as the Claude Code CLI does too).
   */
  private async afterTurn(sessionId: Id): Promise<void> {
    const changing = this.modeEdits.get(sessionId);
    if (changing) { await changing; return this.afterTurn(sessionId); }
    const st = this.sessionState(sessionId);
    const left = [...st.sent].filter(([, m]) => m.kind === "steer");
    if (!left.length) return;
    for (const [clientId] of left) st.sent.delete(clientId);
    const lost = (from: number) => {
      for (const [, m] of left.slice(from)) this.updateItem(m.itemId, (it) => (it.type === "user" ? withDelivery(it, "unsent") : it));
    };
    const session = this.store.getSession(sessionId);
    if (!session?.runtimeRef || session.archivedAt || session.writer !== "workbench") return lost(0);
    const [firstId, first] = left[0]!;
    // The rest stay waiting (fresh entries, so a later afterTurn taking them on is seen): steered into the new turn
    // below, or on to the one after it when that turn ends first (its afterTurn).
    const rest = left.slice(1).map(([clientId, m]) => [clientId, { ...m }] as const);
    st.sent.set(firstId, { ...first, kind: "start" });
    for (const [clientId, m] of rest) st.sent.set(clientId, m);
    this.updateItem(first.itemId, (it) => (it.type === "user" ? withDelivery(it, undefined) : it));
    let handle: CodexServerHandle;
    try {
      handle = await this.handleFor(session.profileId);
      // Its AMO tools too, as a turn send starts: a message steered as the turn that loaded a group ended went on with
      // the old list (2026-12-04, R3-9: canvas-mini-focus.spec.ts, canvas_items_post missing, 1 of 120 runs).
      await this.reloadForAmoTools(session, handle);
      await handle.client.request("turn/start", { threadId: session.runtimeRef, input: first.input, clientUserMessageId: firstId, ...this.turnOptions(session.options), ...(await this.collaborationMode(session)), ...(await this.serviceTier(session)) });
    } catch (err) {
      this.emit("log", `could not send the unread messages of ${sessionId}: ${String(err)}`);
      for (const [clientId] of left) st.sent.delete(clientId);
      return lost(0);
    }
    for (const [clientId, m] of rest) {
      if (st.sent.get(clientId) !== m) continue;
      // The new turn is over already (a short one): what is left starts the next.
      if (!st.activeTurnId) return void this.afterTurn(sessionId);
      try {
        await handle.client.request("turn/steer", { threadId: session.runtimeRef, expectedTurnId: st.activeTurnId, input: m.input, clientUserMessageId: clientId });
      } catch {
        if (!st.activeTurnId && st.sent.get(clientId) === m) void this.afterTurn(sessionId);
        return;
      }
    }
  }

  /** Switches model, effort or permissions; Codex applies them from the next turn (a running turn keeps its own). */
  /** Options go with the next turn; 完全访问 also accepts what the running turn is waiting for (asks.ts). */
  async setOptions(sessionId: Id, options: SessionOptions): Promise<Session> {
    this.requireSession(sessionId);
    const updated = this.updateSession(sessionId, { options });
    if (options.permission === "full-auto") await this.asks.acceptAll(sessionId);
    return updated;
  }

  /**
   * This app-server RPC reads the local ChatGPT login even when the built-in profile routes model requests to OpenCodex.
   * A plain read uses the cache and never starts an app-server.
   */
  async usage(profileId: Id, refresh: boolean): Promise<AccountUsage | null> {
    const profile = this.profile(profileId);
    const localProxy = profile.id === "codex-default" && profile.provider === LOCAL_CODEX_PROXY;
    if (profile.provider !== null && !localProxy) return null;
    if (refresh) {
      try {
        const handle = await this.handleFor(profileId);
        const read = async () => {
          try {
            return await handle.client.request("account/rateLimits/read", { excludeResetCreditDetails: true }) as GetAccountRateLimitsResponse;
          } catch (err) {
            if (!(err instanceof RpcError) || !/expected unit/i.test(err.message)) throw err;
            return await handle.client.request("account/rateLimits/read", undefined) as GetAccountRateLimitsResponse;
          }
        };
        let r: GetAccountRateLimitsResponse;
        try {
          r = await read();
        } catch (err) {
          // 问题 #18 (2026-11-09): a long-running app-server answers the quota read with 401 token_expired instead of
          // renewing the ChatGPT token first. `account/read` with refreshToken renews it (Codex's own login, as its
          // protocol says), then the quota is read once more; another failure shows as before.
          if (!isTokenExpired(err)) throw err;
          await handle.client.request("account/read", { refreshToken: true });
          r = await read();
        }
        this.usageCache.set(profileId, codexUsage(profile, r.rateLimits));
      } catch (err) {
        const previous = this.usageCache.get(profileId);
        this.usageCache.set(profileId, { profileId, label: profile.label, windows: previous?.windows ?? [], note: "暂时无法读取 Codex 额度，请确认本机 Codex 已登录 ChatGPT 后刷新。", updatedAt: previous?.updatedAt ?? null });
      }
    }
    return this.usageCache.get(profileId) ?? { profileId, label: profile.label, windows: [], note: "展开刷新后显示", updatedAt: null };
  }

  /** 远程额度 (2026-11-06): only what was read before (account/rateLimits/updated, or a refresh). */
  cachedUsage(profileId: Id): AccountUsage | null {
    if (profileId === "codex-default" && this.options.profiles.some((p) => p.id === profileId && p.provider === LOCAL_CODEX_PROXY)) return null;
    return this.usageCache.get(profileId) ?? null;
  }

  /** `thread/name/set`: the name the TUI and `codex resume` show as well. */
  async rename(sessionId: Id, title: string): Promise<Session> {
    const session = this.requireSession(sessionId);
    if (session.runtimeRef) {
      const handle = await this.handleFor(session.profileId);
      await handle.client.request("thread/name/set", { threadId: session.runtimeRef, name: title });
    }
    return this.updateSession(sessionId, { title });
  }

  /** Models (from the profile's app-server, `model/list`) and permission settings. */
  /**
   * 自动命名 on this computer's login (AUTO_TITLE_LOCAL.codex): one `codex exec` (ask-once.ts). No model given: the first
   * mini one of the login's list (a name is a short answer; the default model takes far longer).
   */
  async askOnce(_runtime: "claude" | "codex", req: AskOnceRequest): Promise<string> {
    const setup = this.options.servers.execSetup?.();
    if (!setup) throw Object.assign(new Error("这个 Studio 的 Codex 不能单独提问"), { code: "conflict" });
    let model = req.model;
    const local = this.options.profiles.find((p) => p.runtime === "codex" && !p.provider);
    if (!model && local) {
      try {
        model = (await this.choices(local.id)).models.find((m) => /mini/i.test(m.id))?.id ?? null;
      } catch {
        // its own default then
      }
    }
    return codexAskOnce(setup.cmd, setup.env, { ...req, model });
  }

  async choices(profileId: Id): Promise<ProfileChoices> {
    const profile = this.profile(profileId);
    // Keyed by the profile's own model too: a channel's model changed in 设置 → 模型 is the default at once.
    const cacheKey = `${profileId}|${profile.model ?? ""}`;
    const cached = this.modelCache.get(cacheKey);
    // An older list is answered at once and asked again behind it (2026-10-23: 开始 and 新会话 waited for it).
    if (cached && Date.now() - cached.at >= 10 * 60_000) this.listModels(profile, cacheKey).catch((err: unknown) => this.emit("log", `could not list the models of ${profileId}: ${String(err)}`));
    const models = cached ? cached.models : await this.listModels(profile, cacheKey);
    return { profileId, models, permissions: codexPermissions(), defaultPermission: CODEX_DEFAULT_PERMISSION, source: "cli" };
  }

  /** The profile's models from its app-server (`model/list`) into the cache; one ask at a time per key. */
  private listModels(profile: ModelProfile, cacheKey: string): Promise<ModelOption[]> {
    let asking = this.listingModels.get(cacheKey);
    if (!asking) {
      asking = (async () => {
        const handle = await this.handleFor(profile.id);
        const r = (await handle.client.request("model/list", { includeHidden: false })) as unknown as { data: CodexModel[] };
        const models = r.data.map((m) => toModelOption(m, profile));
        // A profile pinned to a model the list does not show (hidden, or a custom catalog) still offers it.
        if (profile.model && !models.some((m) => m.id === profile.model)) models.unshift({ id: profile.model, label: profile.model, efforts: [], isDefault: true });
        this.modelCache.set(cacheKey, { at: Date.now(), models });
        return models;
      })().finally(() => this.listingModels.delete(cacheKey));
      this.listingModels.set(cacheKey, asking);
    }
    return asking;
  }

  /** Forgets the profile's model lists, whatever its pinned model. */
  private dropModels(profileId: Id): void {
    for (const key of [...this.modelCache.keys()]) if (key.startsWith(`${profileId}|`)) this.modelCache.delete(key);
  }

  async interrupt(sessionId: Id): Promise<void> {
    const session = this.requireSession(sessionId);
    const st = this.sessionState(sessionId);
    if (!st.activeTurnId || !session.runtimeRef) return;
    this.asks.cancelQuestionsOf(sessionId);
    // 停止's fallback (2026-11-04, plans/done/message-delivery.md): the app-server is shared by the channel's sessions, so it
    // is not closed; the turn is taken as stopped here, and what the turn had not read becomes 没送到.
    const turnId = st.activeTurnId;
    const grace = this.options.stopGraceMs ?? STOP_GRACE_MS;
    this.armStopGrace(sessionId, grace, () => this.state.get(sessionId)?.activeTurnId === turnId, () => {
      st.activeTurnId = null;
      this.settleTurn(sessionId, false);
      this.appendItem(sessionId, { type: "notice", level: "warning", message: `点了停止 ${Math.round(grace / 1000)} 秒后 Codex 还没停下，Studio 不再等它，把这一轮记成已停止。发一条消息即可接着对话；还不行的话重启 Studio。` });
      this.setStatus(sessionId, "idle");
    }, "taking it as stopped");
    const handle = await this.threadReady(session);
    // Resumed on an app-server that came back without the turn: it is over, and settled there.
    if (st.activeTurnId !== turnId) return;
    await handle.client.request("turn/interrupt", { threadId: session.runtimeRef, turnId });
  }

  /**
   * Forks with an explicit provider so the fork never falls back to the server default. `through`: only up to that turn
   * (thread/fork's lastTurnId, 2026-11-10).
   */
  async fork(sessionId: Id, spec: ForkSpec = {}): Promise<Session> {
    const parent = this.requireSession(sessionId);
    if (!parent.runtimeRef) throw new Error(`session ${sessionId} has no thread yet`);
    const profile = this.profile(spec.profileId ?? parent.profileId);
    const handle = await this.handleFor(parent.profileId);
    const token = this.options.identities?.issue({ taskId: parent.taskId, topicId: parent.topicId, workspaceId: parent.workspaceId, kind: spec.peer ? "main" : "fork", runtime: "codex", tools: (spec.options ?? parent.options).tools });
    // Its own card for when it is compacted; until then its conversation has the other's (core/role.ts, threadLoaded).
    const developerInstructions = token ? this.options.roleInstructions?.({ taskId: parent.taskId, topicId: parent.topicId, workspaceId: parent.workspaceId, kind: spec.peer ? "main" : "fork", tools: (spec.options ?? parent.options).tools }) : undefined;
    const r = await handle.client.request("thread/fork", { threadId: parent.runtimeRef, ...(spec.through ? { lastTurnId: spec.through.turnId } : {}), ...this.threadParams(profile, token), ...(developerInstructions ? { developerInstructions } : {}) });
    // thread/started for the fork may already have created the session (as a fork under the parent).
    let fork = this.findByThread(r.thread.id) ?? this.events.adoptThread(r.thread, parent, "fork", parent.profileId, spec.title);
    if (token) this.options.identities!.bind(token, fork.id);
    if (spec.peer) fork = this.store.setSessionPlacement(fork.id, "main", null);
    if (developerInstructions) this.options.roleGiven?.(fork.id, { from: parent.id, cut: !!spec.through });
    if (spec.options) fork = this.updateSession(fork.id, { options: spec.options });
    if (spec.title && fork.title !== spec.title) fork = await this.rename(fork.id, spec.title);
    return fork;
  }

  /** Archives the session with its forks and subagents, and archives their threads. */
  async archive(sessionId: Id): Promise<Session[]> {
    const changed = this.archiveTree(sessionId);
    await this.putAway(changed);
    return changed;
  }

  async putAway(sessions: readonly Session[]): Promise<void> {
    for (const s of sessions) {
      if (!s.runtimeRef || s.kind === "sub") continue;
      try {
        const handle = await this.handleFor(s.profileId);
        await handle.client.request("thread/archive", { threadId: s.runtimeRef });
      } catch (err) {
        this.emit("log", `thread/archive failed for ${s.id}: ${String(err)}`);
      }
    }
  }

  async unarchive(sessionId: Id): Promise<Session[]> {
    const changed = this.unarchiveTree(sessionId);
    await this.takeBack(changed);
    return changed;
  }

  async takeBack(sessions: readonly Session[]): Promise<void> {
    for (const s of sessions) {
      if (!s.runtimeRef || s.kind === "sub") continue;
      try {
        const handle = await this.handleFor(s.profileId);
        await handle.client.request("thread/unarchive", { threadId: s.runtimeRef });
        await this.resumeThread(handle, s, this.loadedThreads(handle));
      } catch (err) {
        this.emit("log", `thread/unarchive failed for ${s.id}: ${String(err)}`);
      }
    }
  }

  async forget({ ref, profileId }: CliRecord): Promise<void> {
    // Any Codex server will do when the profile is gone: they share one Codex home.
    const profile = this.options.profiles.find((p) => p.id === profileId && p.runtime === "codex") ?? this.options.profiles.find((p) => p.runtime === "codex");
    if (!profile) throw new Error("no Codex profile");
    const handle = await this.handleFor(profile.id);
    try {
      await handle.client.request("thread/delete", { threadId: ref });
    } catch (err) {
      const message = String(err);
      if (/still references/i.test(message)) throw new RecordInUse(message);
      if (!/not found|no rollout/i.test(message)) throw err;
    }
  }

  /** Answers a pending approval. Throws if it was already answered here or elsewhere. */
  respondApproval(sessionId: Id, approvalId: string, decision: ApprovalDecision): Promise<void> {
    return this.asks.respondApproval(sessionId, approvalId, decision);
  }

  /** Answers request_user_input or an MCP form (see CodexAsks). */
  answerQuestion(sessionId: Id, itemId: Id, reply: QuestionReply): Promise<void> {
    return this.asks.answerQuestion(sessionId, itemId, reply);
  }

  // ---- CLI features (stage 12, S12-E) -------------------------------------------------------------------------------

  private async readGoal(session: Session) {
    const handle = await this.handleFor(session.profileId);
    return (await handle.client.request("thread/goal/get", { threadId: session.runtimeRef! }, { timeoutMs: 8000 })).goal;
  }

  private async changeMode(session: Session, name: string, args: string): Promise<SlashCommandResult> {
    const id = session.id, threadId = session.runtimeRef!;
    const conflict = (message: string) => Object.assign(new Error(message), { code: "conflict" });
    const invalid = (message: string) => Object.assign(new Error(message), { code: "bad_request" });
    const idle = () => {
      if (this.sessionState(id).activeTurnId || inTurn(this.writable(id).status) || this.startingTurns.has(id)) throw conflict("请等待当前回复或审批结束后更改目标");
    };
    if (this.modeEdits.has(id)) throw conflict("另一次模式切换尚未完成");
    let unlock!: () => void;
    this.modeEdits.set(id, new Promise<void>(resolve => { unlock = resolve; }));
    try {
      let plan = session.options.plan;
      let goal: CodexModeState["goal"];
      if (name === "plan") {
        if (args && args !== "on" && args !== "off") throw invalid("计划模式参数只能是 on 或 off");
        plan = args ? args === "on" : !plan;
        // Old servers without goals can still switch collaboration modes. A transient read failure, however, is
        // not proof that a goal is absent: don't report a successful exit while it might still be driving work.
        try { goal = await this.readGoal(session); }
        catch (err) {
          if (!(err instanceof RpcError && (err.code === -32601 || /goals? (?:feature )?(?:is |are )?(?:disabled|not enabled)/i.test(err.message)))) throw err;
        }
        if (goal?.status === "active") {
          const { client } = await this.handleFor(session.profileId);
          idle();
          goal = (await client.request("thread/goal/set", { threadId, origin: "user", status: "paused" })).goal;
        }
      } else {
        idle();
        const { client } = await this.handleFor(session.profileId);
        idle();
        if (name === "goal-clear") {
          await client.request("thread/goal/clear", { threadId });
          goal = null;
        } else {
          const activating = name !== "goal-pause";
          const params: codex.v2.ThreadGoalSetParams = { threadId, origin: "user", status: activating ? "active" : "paused" };
          if (name === "goal" || name === "goal-set") {
            let value: { objective?: unknown; tokenBudget?: unknown };
            try { value = name === "goal-set" ? JSON.parse(args) : { objective: args }; } catch { throw invalid("目标格式无效"); }
            if (typeof value?.objective !== "string" || !value.objective.trim() || value.objective.length > 4000) throw invalid("请输入 1–4000 字的目标");
            params.objective = value.objective.trim();
            if (value.tokenBudget !== undefined) {
              if (!Number.isSafeInteger(value.tokenBudget) || Number(value.tokenBudget) <= 0) throw invalid("Token 预算必须是正整数");
              params.tokenBudget = Number(value.tokenBudget);
            }
          }
          goal = (await client.request("thread/goal/set", params)).goal;
          if (activating) plan = false;
        }
      }
      // Change the local next-turn setting only after the native mutation succeeds; keep concurrent model/permission edits.
      const current = this.requireSession(id);
      if (current.options.plan !== plan) this.updateSession(id, { options: { ...current.options, plan } });
      return { mode: "done", codexMode: { plan: plan === true, ...(goal !== undefined ? { goal } : {}) } };
    } finally { this.modeEdits.delete(id); unlock(); }
  }

  async codexMode(sessionId: Id): Promise<CodexModeState> {
    const session = this.requireSession(sessionId);
    try {
      const goal = await this.readGoal(session);
      return { plan: this.requireSession(sessionId).options.plan === true, goal };
    } catch (err) {
      return { plan: this.requireSession(sessionId).options.plan === true, goalError: `目标暂不可用：${err instanceof Error ? err.message : String(err)}` };
    }
  }

  /**
   * Codex has no command line in app-server: its `/` commands are requests. Offered: review mode (review/start) and the
   * project's skills (skills/list); `compact` is Studio's own and maps to thread/compact/start.
   */
  async listCommands(sessionId: Id): Promise<SlashCommandList> {
    const session = this.requireSession(sessionId);
    const handle = await this.handleFor(session.profileId);
    const [goal, apps] = await Promise.allSettled([
      this.readGoal(session),
      handle.client.request("app/installed", { threadId: session.runtimeRef! }, { timeoutMs: 8000 }),
    ]);
    const native: NonNullable<SlashCommandList["codex"]> = { plan: this.requireSession(sessionId).options.plan === true, apps: [], unavailable: [] };
    if (goal.status === "fulfilled") native.goal = goal.value;
    else native.unavailable.push(`目标暂不可用：${String(goal.reason)}`);
    if (apps.status === "fulfilled") native.apps = (apps.value as codex.v2.AppsInstalledResponse).apps.filter((a) => a.enabled && a.callable).map((a) => ({ id: a.id, name: a.runtimeName || a.id }));
    else native.unavailable.push(`应用暂不可用：${String(apps.reason)}`);
    const commands: SlashCommand[] = [
      { name: "plan", description: "切换 Codex 原生计划模式", argumentHint: "[on | off]", group: "runtime" },
      ...(native.goal !== undefined ? [{ name: "goal", description: "设置 Codex 持续追求的目标", argumentHint: "<目标>", group: "runtime" as const }] : []),
      {
        name: "code-review",
        description: "让 Codex 审查改动：默认审查未提交的改动，也可以写 base <分支>、commit <提交> 或你的审查要求",
        argumentHint: "[base <分支> | commit <提交> | 要求]",
        group: "runtime",
      },
    ];
    try {
      for (const skill of await this.skills(session)) {
        commands.push({ name: skill.name, ...(skill.interface?.displayName ? { displayName: skill.interface.displayName } : {}), ...(skill.pluginId ? { pluginId: skill.pluginId } : {}), description: (skill.interface?.shortDescription || skill.shortDescription || skill.description).replace(/\s+/g, " ").trim(), group: "skill" });
      }
      return { commands, codex: native };
    } catch (err) {
      this.emit("log", `skills/list failed for ${sessionId}: ${String(err)}`);
      return { commands, codex: native, note: `读不到 Codex 的 skills：${String((err as Error).message ?? err)}` };
    }
  }

  private async skills(session: Session): Promise<CodexSkill[]> {
    const cwd = this.store.getWorkspace(session.workspaceId)?.path;
    if (!cwd) return [];
    const key = `${session.profileId}|${cwd}`;
    const cached = this.skillCache.get(key);
    if (cached && Date.now() - cached.at < 60_000) return cached.skills;
    const handle = await this.handleFor(session.profileId);
    const r = (await handle.client.request("skills/list", { cwds: [cwd] })) as unknown as { data: Array<{ skills: CodexSkill[] }> };
    const skills = r.data.flatMap((e) => e.skills).filter((s) => s.enabled !== false);
    this.skillCache.set(key, { at: Date.now(), skills });
    return skills;
  }

  /**
   * `compact` → thread/compact/start, `code-review` → review/start (inline), a skill → a turn with the `skill` input
   * (the text says `$name args`, as the Codex TUI writes it). Compaction and review start turns of their own, so they
   * wait for the running turn to end.
   */
  async runCommand(sessionId: Id, name: string, args: string, options: SendOptions = {}): Promise<SlashCommandResult> {
    const session = this.writable(sessionId);
    const st = this.sessionState(sessionId);
    if (["plan", "goal", "goal-set", "goal-pause", "goal-resume", "goal-clear"].includes(name)) return this.changeMode(session, name, args);
    if (name === "app") {
      const { id, text } = JSON.parse(args) as { id: string; text: string };
      if (typeof id !== "string" || typeof text !== "string" || !text.trim()) throw Object.assign(new Error("请选择应用并填写要求"), { code: "bad_request" });
      const handle = await this.handleFor(session.profileId);
      const installed = await handle.client.request("app/installed", { threadId: session.runtimeRef! }) as codex.v2.AppsInstalledResponse;
      const app = installed.apps.find((a) => a.id === id && a.enabled && a.callable);
      if (!app) throw Object.assign(new Error("这个应用当前不可用"), { code: "bad_request" });
      return this.send(sessionId, text, [], [{ type: "mention", name: app.runtimeName || id, path: `app://${id}` }]);
    }
    if (name === "compact" || name === "code-review") {
      if (st.activeTurnId) throw Object.assign(new Error("回复还在生成，这一轮结束后再运行这个命令"), { code: "conflict" });
      const handle = await this.threadReady(session);
      // The person's command opens the turn in the conversation (Codex writes no message of its own for it).
      this.appendItem(sessionId, { type: "user", text: `/${name}${args ? ` ${args}` : ""}`, ...(options.by ? { by: options.by } : {}) }, { method: "command" });
      if (name === "compact") {
        await handle.client.request("thread/compact/start", { threadId: session.runtimeRef! });
      } else {
        const r = (await handle.client.request("review/start", { threadId: session.runtimeRef!, target: reviewTarget(args), delivery: "inline" })) as unknown as { turn: { id: string } };
        st.reviewTurns.add(r.turn.id);
      }
      return { mode: "start" };
    }
    const skill = (await this.skills(session)).find((s) => s.name === name);
    if (!skill) throw Object.assign(new Error(`Codex 没有 /${name} 这个命令`), { code: "bad_request" });
    const sent = await this.send(sessionId, `$${skill.name}${args ? ` ${args}` : ""}`, [], [{ type: "skill", name: skill.name, path: skill.path }], { by: options.by });
    return { mode: sent.mode };
  }

  /** Where an attached terminal should connect. The token must only travel through an env var. */
  async attachInfo(sessionId: Id): Promise<{ url: string; token: string; threadId: string }> {
    const s = this.requireSession(sessionId);
    if (!s.runtimeRef) throw new Error(`session ${sessionId} has no thread yet`);
    const handle = await this.handleFor(s.profileId);
    // Make sure the thread is loaded on this server so `codex --remote … resume` finds it.
    await this.resumeThread(handle, s, this.loadedThreads(handle)).catch(() => undefined);
    return { url: handle.url, token: handle.token, threadId: s.runtimeRef };
  }

  /** Records who may write; used by terminal attach and reclaim. */
  setWriter(sessionId: Id, writer: Session["writer"]): Session {
    return this.updateSession(sessionId, { writer });
  }

  /**
   * The thread is not running (any more): a turn the last Host saw start, and its streaming text and running tools,
   * are over. `notify` adds a line saying the reply was cut off.
   */
  private settleTurn(sessionId: Id, notify: boolean): void {
    // Approvals are not settled here: the app-server replays the ones still wanted after resubscribing (asks.ts).
    const cut = this.settleLeftovers(sessionId);
    // Steered and never read (now unsent): the turn (and Codex's copy of it) is gone.
    this.state.get(sessionId)?.sent.clear();
    if (cut && notify) this.appendItem(sessionId, { type: "notice", level: "warning", message: "这一轮回复被中断了（Host 或 Codex 重启）。发一条消息即可接着对话。" });
  }

  // ---- server events ----------------------------------------------------------------------------------------------

  private attach(handle: CodexServerHandle): void {
    if (this.attached.has(handle.client)) return;
    this.attached.add(handle.client);
    // One message Studio cannot handle stays a line in its session (and the log); the server and other sessions go on.
    handle.client.on("notification", (n) => {
      try {
        if (n.method === "mcpServer/startupStatus/updated" && n.params.name === "amo") this.companyTools.invalidate(handle.client, n.params.threadId);
        if (n.method === "thread/closed") this.companyTools.invalidate(handle.client, n.params.threadId);
        this.events.onNotification(handle, n);
      } catch (err) {
        this.events.handlerFailed(n.method, (n.params as { threadId?: string } | undefined)?.threadId, err);
      }
    });
    handle.client.on("request", (r) => {
      try {
        this.asks.onServerRequest(handle, r);
      } catch (err) {
        this.events.handlerFailed(r.method, (r.params as { threadId?: string } | undefined)?.threadId, err);
        // Unanswered, the turn would wait for ever.
        handle.client.respondError(r.id, -32603, `WorkStudio could not handle ${r.method}`);
      }
    });
    handle.client.once("close", () => {
      this.asks.onConnectionLost(handle.profileId);
      // Steered messages the app-server had not read went with it (2026-11-02).
      for (const [id, st] of this.state) {
        if (!st.sent.size || this.store.getSession(id)?.profileId !== handle.profileId) continue;
        for (const m of st.sent.values()) this.updateItem(m.itemId, (it) => (it.type === "user" && it.delivery === "waiting" ? withDelivery(it, "unsent") : it));
        st.sent.clear();
      }
    });
  }

  /**
   * After a (re)connect, subscribe again to every live thread served by this profile's server: one after another, but one
   * something is to be done in at once goes first (threadReady).
   */
  private async resubscribe(handle: CodexServerHandle): Promise<void> {
    const loaded = this.loadedThreads(handle);
    const all = this.store.listSessions().filter((s) => s.profileId === handle.profileId && s.runtimeRef && !s.archivedAt && s.kind !== "sub");
    const turns = all.map((s) => {
      let going: Promise<void> | null = null;
      const resume = () =>
        (going ??= this.resubscribeOne(handle, s, loaded).finally(() => {
          // A later connection has put its own there.
          if (this.toResume.get(s.id) === resume) this.toResume.delete(s.id);
        }));
      this.toResume.set(s.id, resume);
      return resume;
    });
    for (const resume of turns) await resume();
  }

  /** One thread of resubscribe; a failure is a line in the log (what is done in the session then says so itself). */
  private async resubscribeOne(handle: CodexServerHandle, s: Session, loaded: Promise<ReadonlySet<string> | null>): Promise<void> {
    try {
      // A restarted app-server loads the thread again; only then does the identity header need setting again. Without
      // its turns (R3-11, 2026-12-04): every live thread's whole history came back, to be parsed on the Host's event
      // loop right after it started, and only its status is read here (Studio keeps the items itself).
      const r = await this.resumeThread(handle, s, loaded);
      // Turn events may have been missed while disconnected; take the status from the server's view.
      const active = (r.thread as { status?: { type?: string } }).status?.type === "active";
      const st = this.sessionState(s.id);
      if (!active) {
        st.activeTurnId = null;
        this.settleTurn(s.id, true);
      }
      const current = this.store.getSession(s.id)!.status;
      if (active && !inTurn(current)) this.setStatus(s.id, "running");
      // Cut off from outside (the Host or the app-server went down mid-turn): red until a message carries it on.
      if (!active && inTurn(current)) this.setStatus(s.id, "interrupted");
    } catch (err) {
      this.emit("log", `thread/resume failed for ${s.id}: ${String(err)}`);
    }
  }

  // ---- helpers ----------------------------------------------------------------------------------------------------

  /**
   * thread/resume without its turns, with the session's AMO identity, its permissions and — for when it is compacted —
   * what AMO tells it (R3-30: a compaction wrote the developer instructions anew from a resume that had none, and the
   * card was gone). `loaded`: the threads the server had loaded before; one of those keeps what it was loaded with. null:
   * not known. Asked for before, waited for after: a message sent as the server came up starts its turn right behind the
   * resume.
   */
  private async resumeThread(handle: CodexServerHandle, s: Session, loaded: Promise<ReadonlySet<string> | null>): Promise<codex.v2.ThreadResumeResponse> {
    const threadId = s.runtimeRef!;
    const developerInstructions = this.options.identities ? this.options.roleInstructions?.({ sessionId: s.id }) : undefined;
    const r = await handle.client.request("thread/resume", { threadId, excludeTurns: true, ...this.identityConfig(s.id), ...this.permissions(s.options), ...(developerInstructions ? { developerInstructions } : {}) });
    const before = developerInstructions ? await loaded : null;
    if (before && !before.has(threadId)) this.options.roleGiven?.(s.id, "resumed");
    return r;
  }

  /** The threads the server has loaded, for resumeThread. */
  private async loadedThreads(handle: CodexServerHandle): Promise<ReadonlySet<string> | null> {
    if (!this.options.identities) return null;
    try {
      const all = new Set<string>();
      let cursor: string | null = null;
      do {
        const page: codex.v2.ThreadLoadedListResponse = await handle.client.request("thread/loaded/list", cursor ? { cursor } : {});
        for (const id of page.data) all.add(id);
        cursor = page.nextCursor;
      } while (cursor);
      return all;
    } catch {
      return null;
    }
  }

  /**
   * Who answers approvals and how commands run, for thread/start and thread/resume. Approvals always go to the person,
   * whatever `approvals_reviewer` their own Codex config sets (an automatic reviewer would answer instead).
   */
  private permissions(options: SessionOptions) {
    const p = this.permissionOf(options);
    return { approvalPolicy: p.approvalPolicy, approvalsReviewer: p.reviewer, sandbox: p.sandbox };
  }

  private permissionOf(options: SessionOptions) {
    const p = codexPermission(options.permission);
    return { approvalPolicy: this.options.approvalPolicy ?? p.approvalPolicy, sandbox: this.options.sandbox ?? p.sandbox, reviewer: p.reviewer };
  }

  /**
   * turn/start overrides: permissions (a turn takes a sandbox policy object rather than a mode), the chosen model and
   * effort (they stick for later turns too), and reasoning summaries — models that keep their thinking private (GPT)
   * still show what they thought about.
   */
  private async collaborationMode(session: Session) {
    if (session.options.plan === undefined) return {};
    const profile = this.profile(session.profileId);
    let id = session.options.model || profile.model;
    let effort = session.options.effort ?? (id === profile.model ? profile.reasoningEffort : undefined);
    // Never switch a picked model to some other catalog entry just to leave plan mode.
    if (!id) {
      const { models } = await this.choices(session.profileId);
      const m = models.find(m => m.isDefault) ?? models[0];
      if (!m) throw new Error("读不到此会话的 Codex 模型，请在输入框选择模型后再发送。");
      id = m.id; effort ??= m.defaultEffort;
    }
    // Experimental field omitted by the stable protocol generator; passed through as a typed object spread.
    return { collaborationMode: { mode: session.options.plan ? "plan" : "default", settings: { model: id, reasoning_effort: effort ?? null, developer_instructions: null } } };
  }

  private turnOptions(options: SessionOptions) {
    const { approvalPolicy, sandbox, reviewer } = this.permissionOf(options);
    const sandboxPolicy: codex.v2.SandboxPolicy =
      sandbox === "danger-full-access"
        ? { type: "dangerFullAccess" }
        : sandbox === "read-only"
          ? { type: "readOnly", networkAccess: false }
          : { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
    return {
      approvalPolicy,
      approvalsReviewer: reviewer,
      sandboxPolicy,
      summary: "auto" as const,
      ...(options.model ? { model: options.model } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
    };
  }

  /**
   * The `serviceTier` for turn/start (stage 13, 「Fast」): the model's fast tier when the session asks for it and the
   * model has one; "default" (standard speed) when Fast was turned off, or the model has none. Nothing when Fast was
   * never chosen (the person's own Codex config, `service_tier`, applies), and nothing on a profile with no fast tier
   * at all (DeepSeek and other providers never hear of speed tiers).
   */
  private async serviceTier(session: Session): Promise<{ serviceTier?: string }> {
    if (session.options.fast === undefined) return {};
    let models: ModelOption[];
    try {
      models = (await this.choices(session.profileId)).models;
    } catch {
      return {};
    }
    if (!models.some((m) => m.fast)) return {};
    const model = models.find((m) => m.id === session.options.model) ?? models.find((m) => m.isDefault);
    return { serviceTier: (session.options.fast && model?.fast?.tier) || STANDARD_TIER };
  }

  /**
   * thread/start and thread/fork parameters: explicit provider and model, the AMO MCP identity header, and the
   * 自动压缩点 (设置 → 模型).
   */
  private threadParams(profile: ModelProfile, token: string | undefined) {
    const base = codexThreadParams(profile);
    return { ...base, config: { ...(base.config ?? {}), ...codexAutoCompactConfig(this.store, profile.id), ...(token ? McpIdentities.threadConfig(token) : {}) } };
  }

  /** For thread/resume: the session's identity header (takes effect when the server loads the thread again). */
  /** thread/resume's config: the AMO MCP identity header and the 自动压缩点. */
  private identityConfig(sessionId: Id): { modelProvider?: string; config: CodexConfig } {
    const ids = this.options.identities;
    const session = this.store.getSession(sessionId);
    const provider = session ? codexThreadParams(this.profile(session.profileId)).modelProvider : undefined;
    return { ...(provider ? { modelProvider: provider } : {}), config: { ...codexAutoCompactConfig(this.store, session?.profileId), ...(ids ? McpIdentities.threadConfig(ids.tokenFor(sessionId)) : {}) } };
  }

  /**
   * AMO MCP 瘦身 (plans/mcp-size.md「清单怎么跟上」, 2026-11-26): an app-server lists a thread's MCP tools when it loads the
   * thread, and not again (config/mcpServer/reload did nothing, 11-25). Unloaded — its last subscriber gone, thread/closed
   * — and resumed, it lists them anew (tried 11-25 with gpt6.2sol, codex-cli 0.172: tools added and taken away). Only
   * between turns, for a thread Studio writes (a terminal attached is another subscriber) that has a turn (one without
   * cannot be resumed: no rollout yet).
   */
  private async reloadForAmoTools(session: Session, handle: CodexServerHandle): Promise<void> {
    const threadId = session.runtimeRef;
    if (!threadId || session.writer !== "workbench" || !this.store.findItems(session.id, "turn", {}, { limit: 1 }).length) return;
    if (!this.options.amoToolsStale?.(session.id)) return;
    let stop = (): void => undefined;
    const closed = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), AMO_RELOAD_WAIT_MS);
      timer.unref?.();
      const on = (n: { method: string; params?: unknown }) => {
        if (n.method === "thread/closed" && (n.params as { threadId?: string } | undefined)?.threadId === threadId) resolve(true);
      };
      handle.client.on("notification", on);
      stop = () => {
        clearTimeout(timer);
        handle.client.off("notification", on);
      };
    });
    try {
      const gone = (await handle.client.request("thread/unsubscribe", { threadId })) as { status?: string } | undefined;
      // notSubscribed / notLoaded: resumed all the same (it subscribes this client again, or loads it).
      const unloaded = gone?.status === "unsubscribed" ? await closed : gone?.status === "notLoaded";
      // The turn waits for the new list too: resume can answer before the app-server has listed the tools again, and
      // a turn started at once then went out on the old one (2026-12-04, R3-9; more often since resume skips the turns,
      // R3-11: canvas-mini-focus.spec.ts 5 of 24 with 4 workers, 0 of 24 before).
      const listed = this.options.amoToolsListed?.(session.id, AMO_RELIST_WAIT_MS);
      await this.resumeThread(handle, session, Promise.resolve(unloaded ? new Set<string>() : null));
      if (listed && !(await listed)) this.emit("log", `AMO tools of ${session.id}: not listed again within ${AMO_RELIST_WAIT_MS} ms of thread/resume`);
    } catch (err) {
      this.emit("log", `AMO tools of ${session.id} not listed anew: ${String(err)}`);
    } finally {
      stop();
    }
  }

  /**
   * The session's server, with its thread loaded: one resubscribe has not come to yet is resumed now (R3-31: a message or
   * /compact as the first thing after a restart failed with "thread not found"). thread/fork and thread/name/set do not
   * need it: they read the thread from disk.
   */
  private async threadReady(session: Session): Promise<CodexServerHandle> {
    const handle = await this.handleFor(session.profileId);
    await this.toResume.get(session.id)?.();
    return handle;
  }

  private async handleFor(profileId: Id): Promise<CodexServerHandle> {
    const handle = await this.options.servers.ensure(profileId);
    this.attach(handle);
    return handle;
  }

  private profile(id: Id): ModelProfile {
    const p = this.options.profiles.find((x) => x.id === id);
    if (!p) throw profileGone(id);
    if (p.runtime !== "codex") throw new Error(`unknown Codex profile ${id}`);
    return p;
  }

  private findByThread(threadId: string): Session | undefined {
    return this.store.findSessionByRuntimeRef("codex", threadId);
  }

  private sessionState(id: Id): SessionState {
    let st = this.state.get(id);
    if (!st) {
      st = newSessionState();
      this.state.set(id, st);
    }
    return st;
  }

}


