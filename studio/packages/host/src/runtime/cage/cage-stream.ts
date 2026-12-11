import { StringDecoder } from "node:string_decoder";
import type { Id, TurnState, TurnUsage } from "@amo-studio/protocol";
import { tail } from "../items.js";
import type { RuntimeCore } from "../runtime.js";
import { describeToolUse, firstLine, retryReason, toolResultText } from "../claude/tool-use.js";

// Parses newline-delimited `stream-json` events emitted by `cage.exe claude -p --output-format stream-json --verbose`.
// Purely passive stdout consumer: never writes to Cage credentials/config or injects host metadata.

export interface CageTurnUsageRaw {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

export interface CageStreamCallbacks {
  onSessionId(sessionId: string): void;
  onModel?(model: string): void;
  onRateLimit?(info: { rateLimitType?: string; utilization?: number; resetsAt?: number }): void;
}

export class CageTurnStream {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  private readonly blocks = new Map<number, Id>();
  private readonly streaming: Id[] = [];
  private readonly thinking: Array<{ itemId: Id; startedAt: number }> = [];
  private readonly text = new Map<Id, string>();
  private readonly tools = new Map<string, Id>();
  private readonly toolStarted = new Map<string, number>();
  private call: { firstAt: number | null; tokens: number } | null = null;
  private context = 0;
  private settled = false;
  private lastResultError: string | null = null;
  private parseWarnings = 0;

  constructor(
    private readonly core: RuntimeCore,
    private readonly sessionId: Id,
    private readonly turnItemId: Id,
    private readonly callbacks: CageStreamCallbacks,
  ) {}

  get isSettled(): boolean {
    return this.settled;
  }

  get resultError(): string | null {
    return this.lastResultError;
  }

  get malformedLines(): number {
    return this.parseWarnings;
  }

  push(chunk: Buffer | string): void {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    let idx = this.buffer.indexOf("\n");
    while (idx >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, "");
      this.buffer = this.buffer.slice(idx + 1);
      this.handleLine(line);
      idx = this.buffer.indexOf("\n");
    }
  }

  end(): void {
    this.buffer += this.decoder.end();
    const rest = this.buffer.replace(/\r$/, "");
    this.buffer = "";
    if (rest.trim()) this.handleLine(rest);
  }

  /** Settles any streaming rows if the subprocess exited before emitting a final `result` event. */
  finishFallback(state: TurnState, errorMessage?: string): void {
    if (this.settled) return;
    this.settled = true;
    this.flushOpenStreams();
    this.settleOpenTools(state === "completed" ? "completed" : "failed");
    this.core.updateItem(this.turnItemId, (it) =>
      it.type === "turn"
        ? { ...it, state, endedAt: this.core.now().toISOString(), ...(errorMessage ? { error: errorMessage } : {}) }
        : it,
    );
  }

  private handleLine(raw: string): void {
    const trimmed = raw.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== "object") {
        this.parseWarnings += 1;
        return;
      }
      msg = parsed as Record<string, unknown>;
    } catch {
      this.parseWarnings += 1;
      return;
    }

    const sid = typeof msg.session_id === "string" ? msg.session_id.trim() : "";
    if (sid) this.callbacks.onSessionId(sid);

    switch (msg.type) {
      case "system":
        this.onSystem(msg);
        return;
      case "rate_limit_event": {
        const info = msg.rate_limit_info as { rateLimitType?: string; utilization?: number; resetsAt?: number } | undefined;
        if (info && typeof info === "object") this.callbacks.onRateLimit?.(info);
        return;
      }
      case "stream_event":
        this.onStreamEvent(msg.event as Record<string, unknown> | undefined);
        return;
      case "assistant":
        this.onAssistant(msg);
        return;
      case "user":
        this.onUser(msg);
        return;
      case "result":
        this.onResult(msg);
        return;
      default:
        return;
    }
  }

  private onSystem(msg: Record<string, unknown>): void {
    const subtype = typeof msg.subtype === "string" ? msg.subtype : "";
    if (subtype === "init") {
      if (typeof msg.model === "string" && msg.model.trim()) this.callbacks.onModel?.(msg.model.trim());
      return;
    }
    if (subtype === "api_retry") {
      const reason = retryReason(typeof msg.error === "string" ? msg.error : "", typeof msg.error_status === "number" ? msg.error_status : null);
      this.core.updateItem(this.turnItemId, (it) =>
        it.type === "turn" ? { ...it, retry: { attempt: Number(msg.attempt) || 1, ...(typeof msg.max_retries === "number" ? { max: msg.max_retries } : {}), reason } } : it,
      );
      return;
    }
    if (subtype === "permission_denied") {
      const toolName = typeof msg.tool_name === "string" ? msg.tool_name : "工具";
      const detail = typeof msg.message === "string" ? msg.message : typeof msg.decision_reason === "string" ? msg.decision_reason : "";
      this.core.appendItem(this.sessionId, { type: "notice", level: "warning", message: `Cage 内 ${toolName} 未获允许${detail ? `：${firstLine(detail)}` : "。"}` }, { method: "permission_denied" });
    }
  }

  private onStreamEvent(e: Record<string, unknown> | undefined): void {
    if (!e || typeof e !== "object") return;
    const type = typeof e.type === "string" ? e.type : "";
    const index = typeof e.index === "number" ? e.index : 0;

    if (type === "message_start") {
      this.call = { firstAt: null, tokens: 0 };
      this.clearRetry();
      this.blocks.clear();
      return;
    }
    if (this.call && this.call.firstAt === null && (type === "content_block_start" || type === "content_block_delta")) {
      this.call.firstAt = this.core.now().getTime();
    }
    if (this.call && type === "message_delta") {
      const out = (e.usage as { output_tokens?: unknown } | undefined)?.output_tokens;
      if (typeof out === "number") this.call.tokens = out;
    }
    if (this.call && type === "message_stop") {
      const done = this.call;
      this.call = null;
      if (done.firstAt !== null && done.tokens > 0) {
        const ms = Math.max(0, this.core.now().getTime() - done.firstAt);
        this.core.updateItem(this.turnItemId, (it) =>
          it.type === "turn" ? { ...it, decode: { ms: (it.decode?.ms ?? 0) + ms, tokens: (it.decode?.tokens ?? 0) + done.tokens } } : it,
        );
      }
      return;
    }

    if (type === "content_block_start") {
      const block = e.content_block as { type?: unknown } | undefined;
      if (block?.type === "text") {
        const item = this.core.appendItem(this.sessionId, { type: "agent", markdown: "", streaming: true }, { method: "stream/text" });
        this.blocks.set(index, item.id);
        this.streaming.push(item.id);
      } else if (block?.type === "thinking") {
        const item = this.core.appendItem(this.sessionId, { type: "reasoning", text: "", streaming: true }, { method: "stream/thinking" });
        this.blocks.set(index, item.id);
        this.thinking.push({ itemId: item.id, startedAt: this.core.now().getTime() });
      }
      return;
    }

    if (type === "content_block_delta") {
      const delta = e.delta as { type?: unknown; text?: unknown; thinking?: unknown } | undefined;
      const itemId = this.blocks.get(index);
      if (!itemId) return;
      if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text) {
        this.text.set(itemId, (this.text.get(itemId) ?? "") + delta.text);
        this.core.emitTransient({ type: "item.delta", sessionId: this.sessionId, itemId, append: delta.text });
      } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
        this.text.set(itemId, (this.text.get(itemId) ?? "") + delta.thinking);
        this.core.emitTransient({ type: "item.delta", sessionId: this.sessionId, itemId, append: delta.thinking });
      }
    }
  }

  private onAssistant(msg: Record<string, unknown>): void {
    this.clearRetry();
    const message = msg.message as { content?: unknown; usage?: CageTurnUsageRaw; model?: unknown } | undefined;
    if (typeof message?.model === "string" && message.model.trim()) this.callbacks.onModel?.(message.model.trim());
    if (message?.usage) {
      const u = message.usage;
      this.context = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);
    }
    const content = Array.isArray(message?.content) ? (message.content as Array<Record<string, unknown>>) : [];
    for (const block of content) {
      if (block.type === "thinking" && typeof block.thinking === "string") {
        const t = this.thinking.shift();
        if (t) {
          this.text.delete(t.itemId);
          this.core.updateItem(t.itemId, (it) => (it.type === "reasoning" ? { ...it, text: block.thinking as string, streaming: false, durationMs: this.core.now().getTime() - t.startedAt } : it));
        } else if (block.thinking.trim()) {
          this.core.appendItem(this.sessionId, { type: "reasoning", text: block.thinking, streaming: false }, { method: "assistant" });
        }
      } else if (block.type === "text" && typeof block.text === "string") {
        const itemId = this.streaming.shift();
        if (itemId) {
          this.text.delete(itemId);
          this.core.updateItem(itemId, (it) => (it.type === "agent" ? { ...it, markdown: block.text as string, streaming: false } : it));
        } else if (block.text) {
          this.core.appendItem(this.sessionId, { type: "agent", markdown: block.text, streaming: false }, { method: "assistant" });
        }
      } else if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
        const input = block.input && typeof block.input === "object" ? (block.input as Record<string, unknown>) : {};
        const created = this.core.appendItem(this.sessionId, { type: "tool", ...describeToolUse(block.name, input), status: "running" }, { method: "tool_use", itemId: block.id });
        this.tools.set(block.id, created.id);
        this.toolStarted.set(block.id, this.core.now().getTime());
      }
    }
  }

  private onUser(msg: Record<string, unknown>): void {
    const content = (msg.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) return;
    for (const block of content as Array<Record<string, unknown>>) {
      if (block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
      const itemId = this.tools.get(block.tool_use_id);
      if (!itemId) continue;
      this.tools.delete(block.tool_use_id);
      const started = this.toolStarted.get(block.tool_use_id);
      this.toolStarted.delete(block.tool_use_id);
      const detail = toolResultText(block.content);
      const isError = block.is_error === true;
      this.core.updateItem(itemId, (it) =>
        it.type === "tool"
          ? { ...it, status: isError ? "failed" : "completed", ...(detail ? { detail: tail(detail) } : {}), ...(started ? { durationMs: this.core.now().getTime() - started } : {}) }
          : it,
      );
    }
  }

  private onResult(msg: Record<string, unknown>): void {
    this.settled = true;
    this.clearRetry();
    this.flushOpenStreams();
    const isError = msg.is_error === true;
    this.settleOpenTools(isError ? "failed" : "completed");

    const rawUsage = msg.usage as CageTurnUsageRaw | undefined;
    const modelUsage = msg.modelUsage as Record<string, { contextWindow?: number }> | undefined;
    const windows = Object.values(modelUsage ?? {}).map((u) => u.contextWindow ?? 0);
    const contextWindow = windows.length ? Math.max(...windows) : 0;

    let usage: TurnUsage | undefined;
    if (rawUsage && typeof rawUsage === "object") {
      const read = rawUsage.cache_read_input_tokens ?? 0;
      const input = (rawUsage.input_tokens ?? 0) + read + (rawUsage.cache_creation_input_tokens ?? 0);
      usage = {
        input,
        cachedInput: read,
        output: rawUsage.output_tokens ?? 0,
        reasoning: 0,
        ...(this.context ? { context: this.context } : {}),
        ...(contextWindow ? { contextWindow } : {}),
      };
    }

    const resultText = typeof msg.result === "string" ? msg.result : "";
    if (!isError && resultText && !this.hasAgentTextInTurn()) {
      this.core.appendItem(this.sessionId, { type: "agent", markdown: resultText, streaming: false }, { method: "result" });
    }

    const errors = Array.isArray(msg.errors) ? (msg.errors as unknown[]).filter((x): x is string => typeof x === "string" && !!x.trim()) : [];
    const errText = isError ? errors.join("\n") || resultText || `Cage 回合出错（${String(msg.subtype ?? "error")}）` : undefined;
    if (errText) {
      this.lastResultError = errText;
      this.core.appendItem(this.sessionId, { type: "error", message: errText }, { method: "result" });
    }

    this.core.updateItem(this.turnItemId, (it) =>
      it.type === "turn"
        ? { ...it, state: isError ? "failed" : "completed", endedAt: this.core.now().toISOString(), ...(usage ? { usage } : {}), ...(errText ? { error: errText } : {}) }
        : it,
    );
  }

  private hasAgentTextInTurn(): boolean {
    const items = this.core.store.listItems(this.sessionId);
    const turnIdx = items.findIndex((i) => i.id === this.turnItemId);
    return items.slice(Math.max(0, turnIdx)).some((i) => i.type === "agent" && !!i.markdown.trim());
  }

  private clearRetry(): void {
    this.core.updateItem(this.turnItemId, (it) => {
      if (it.type !== "turn" || !it.retry) return it;
      const { retry: _gone, ...rest } = it;
      return rest;
    });
  }

  private flushOpenStreams(): void {
    for (const id of this.streaming.splice(0)) {
      const text = this.text.get(id) ?? "";
      this.text.delete(id);
      this.core.updateItem(id, (it) => (it.type === "agent" ? { ...it, markdown: it.markdown || text, streaming: false } : it));
    }
    for (const t of this.thinking.splice(0)) {
      const text = this.text.get(t.itemId) ?? "";
      this.text.delete(t.itemId);
      this.core.updateItem(t.itemId, (it) => (it.type === "reasoning" ? { ...it, text: it.text || text, streaming: false } : it));
    }
  }

  private settleOpenTools(status: "completed" | "failed"): void {
    for (const [, itemId] of this.tools.entries()) {
      this.core.updateItem(itemId, (it) => (it.type === "tool" && it.status === "running" ? { ...it, status } : it));
    }
    this.tools.clear();
    this.toolStarted.clear();
  }
}
