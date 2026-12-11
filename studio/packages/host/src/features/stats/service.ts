import { TOKEN_STATS_REFRESH_MS, type Id, type TokenStatsRange, type TokenSource, type TokenSourceReport, type TokenStats, type TokenStatsDay, type TokenStatsModel } from "@amo-studio/protocol";
import { Feature } from "../../core/feature.js";
import { claudeCache, claudeReceipts, codexMeters, count, localDate, meterKey, total, type ClaudeCache, type Parts } from "./meters.js";
import { reconcileClaude, reconcileCodex } from "./ledger.js";
import { HostError } from "../../core/shared.js";
import { readCachedCageExternalStats } from "../../runtime/cage/cage-external-stats.js";
import { CAGE_CLAUDE_PROFILE_ID, CLAUDE_SUBSCRIPTION_PROFILE_ID } from "../../runtime/profiles.js";
import { geminiReceipts, NATIVE_GEMINI_MODEL, readAntigravityMeter, reconcileGemini, unionGemini, type GeminiMeterRead } from "./antigravity-meter.js";

export { localDate } from "./meters.js";
const zero = { input: 0, cached: 0, output: 0 };
type Usage = TokenStatsRange["rows"][number];
type Report = Omit<TokenSourceReport, "total">;

export class StatsFeature extends Feature {
  private snapshot?: TokenStats;
  private pending?: Promise<TokenStats>;
  private geminiPending?: Promise<GeminiMeterRead>;
  private timer?: ReturnType<typeof setInterval>;

  startSampling(): void {
    if (!this.options.meterPaths || this.timer) return;
    const sample = () => { void this.tokens(true).catch(() => this.log("本机 Token 统计暂未更新")); };
    this.timer = setInterval(sample, TOKEN_STATS_REFRESH_MS);
    this.timer.unref();
    sample();
  }

  async stopSampling(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.pending?.catch(() => {});
    await this.geminiPending?.catch(() => {});
  }

  tokens(refresh = false): Promise<TokenStats> {
    if (this.pending) return this.pending;
    if (!refresh && this.snapshot && Date.now() - Date.parse(this.snapshot.generatedAt) < TOKEN_STATS_REFRESH_MS) return Promise.resolve(this.snapshot);
    this.pending = this.collect().then(result => this.snapshot = result).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  /** The settings login action can switch the active account. Save this machine's receipts first. */
  async checkpointGemini(): Promise<void> {
    if (!this.options.meterPaths?.antigravity) return;
    await this.captureGemini();
    this.snapshot = undefined;
  }

  private captureGemini(): Promise<GeminiMeterRead> {
    if (this.geminiPending) return this.geminiPending;
    const paths = this.options.meterPaths?.antigravity;
    if (!paths) return Promise.resolve({ receipts: geminiReceipts(this.store.db), failed: 0 });
    this.geminiPending = readAntigravityMeter(paths).then(({ receipts, failed }) => ({
      receipts: this.store.transaction(() => reconcileGemini(this.store.db, receipts)), failed,
    })).finally(() => { this.geminiPending = undefined; });
    return this.geminiPending;
  }

  private async collect(): Promise<TokenStats> {
    const start = performance.now();
    const paths = this.options.meterPaths;
    const refs = (runtime: string) => new Set(this.store.db.prepare("SELECT runtime_ref FROM sessions WHERE runtime=? AND runtime_ref IS NOT NULL").all(runtime).map(r => String(r.runtime_ref)));
    const codex = refs("codex"), claude = refs("claude");
    const digest = (refs: Set<string>) => new Set([...refs].map(meterKey));
    const codexKeys = digest(codex), claudeKeys = digest(claude);
    // Read native snapshots BEFORE Studio turns: a new Studio turn counted during I/O can only reduce the difference.
    const [cm, cr, cc, gm] = await Promise.allSettled([
      paths ? codexMeters(paths.codex, codex) : Promise.reject(),
      paths ? claudeReceipts(paths.claudeConfig) : Promise.reject(),
      paths ? claudeCache(paths.claude) : Promise.reject(),
      this.captureGemini(),
    ]);
    if (this.options.syncCageStats) await this.options.syncCageStats().catch(() => undefined);
    const now = Date.now();
    const days = new Map<string, TokenStatsDay>(), models = new Map<string, TokenStatsModel>();
    const byRef = new Map<string, number>();
    const reports: Report[] = [];
    const add = (source: TokenSource, profileId: string, date: string, parts: Parts, unclassified = 0, turns = 0) => {
      if (!(total(parts) + unclassified)) return;
      const key = JSON.stringify([source, profileId, date]);
      const row = days.get(key) ?? { source, date, profileId, ...zero, unclassified: 0, turns: 0 };
      row.input += parts.input; row.cached += parts.cached; row.output += parts.output; row.unclassified += unclassified; row.turns += turns;
      days.set(key, row);
    };
    const nativeModel = (id: string, label: string, runtime: "claude" | "codex") => {
      models.set(id, { profileId: id, label, runtime, removed: false, model: null });
      return id;
    };
    // These are the live/archived turns executed here; remote task copies cannot contribute local traffic.
    const claudeKnown: Array<{ date: string; tokens: number }> = [];
    const countedCageRefs = new Set<string>();
    const turns = this.store.listTurnUsage();
    const nativeGemini = gm.status === "fulfilled" ? gm.value.receipts : geminiReceipts(this.store.db);
    const gemini = unionGemini(turns, nativeGemini);
    models.set(NATIVE_GEMINI_MODEL.profileId, NATIVE_GEMINI_MODEL);
    for (const [receipt, turnCount] of gemini.receipts) {
      add("gemini-antigravity", NATIVE_GEMINI_MODEL.profileId, localDate(receipt.at) ?? "", receipt, 0, turnCount);
    }
    const geminiReport: Report = { source: "gemini-antigravity", status: nativeGemini.length ? "partial" : "unavailable", note: nativeGemini.length
      ? `本机 Antigravity IDE 和 CLI 留存的 Gemini 请求，按响应去重，与 AG 回合核对后计入；换号或原文件清理不会移除已采集的数据。Google 的额度查询不提供跨设备 Token 明细。${gm.status !== "fulfilled" || gm.value.failed ? "本次有记录读不到，已保留历史。" : ""}`
      : "尚未读到本机 Antigravity 的 Gemini 用量回执。账号额度不等于 Token，也不能用来补算其他设备或未落盘的请求。" };
    for (const t of turns) {
      if (gemini.replacedTurns.has(t)) continue;
      const date = localDate(t.startedAt) ?? "", input = count(t.input), cached = Math.min(input, count(t.cached)), output = count(t.output);
      if (!input && !output) continue;
      if (t.runtime === "cage" && t.ref) countedCageRefs.add(t.ref);
      const profileId = t.profileId === CAGE_CLAUDE_PROFILE_ID ? CLAUDE_SUBSCRIPTION_PROFILE_ID : t.profileId;
      add("studio", profileId, date, { input: input - cached, cached, output }, 0, 1);
      if (t.ref) {
        // Studio's Claude subagent refs share the parent CLI process and its project receipt.
        const ref = t.runtime === "claude" ? t.ref.split("/agent/", 1)[0]! : t.ref;
        const key = t.runtime + ":" + meterKey(ref);
        byRef.set(key, (byRef.get(key) ?? 0) + input + output);
      }
      // A shared Claude cache has no request IDs. Subtract potential overlaps conservatively, even if the profile
      // has since been removed. Known Studio-private provider directories need not be subtracted.
      if (t.runtime === "claude" && (t.profileId === "claude-subscription" || !this.profiles.some(p => p.id === t.profileId))) claudeKnown.push({ date, tokens: input + output });
    }
    // Fold all other Claude Code usage inside Cage (Workbench terminals, mobile CLI, subagents) into Claude,
    // deduplicating any Cage sessionRef already recorded in studio.db above.
    const cachedCage = readCachedCageExternalStats(this.store);
    if (cachedCage) {
      for (const entry of cachedCage.entries) {
        if (countedCageRefs.has(entry.sessionRef)) continue;
        const date = localDate(entry.bucketUtc) ?? "";
        if (!date || entry.input + entry.output <= 0) continue;
        const input = count(entry.input), cached = Math.min(input, count(entry.cachedInput)), output = count(entry.output);
        add("studio", CLAUDE_SUBSCRIPTION_PROFILE_ID, date, { input: input - cached, cached, output }, 0, Math.max(1, entry.turns));
      }
    }
    for (const r of this.store.db.prepare("SELECT day,model,input,cached,output FROM studio_request_usage").all()) {
      const model = String(r.model), id = nativeModel("meter:translation:" + model, model + " · 翻译", "codex");
      add("studio", id, String(r.day), { input: count(r.input), cached: count(r.cached), output: count(r.output) });
    }
    reports.push({ source: "studio", status: "available", note: "本机回合及有用量回执的翻译。排除在其他设备执行的任务副本。" });

    const [codexSaved, claudeSaved] = this.store.transaction(() => [
      reconcileCodex(this.store.db, cm.status === "fulfilled" ? cm.value : [], codexKeys, now),
      reconcileClaude(this.store.db, cr.status === "fulfilled" ? cr.value : [], claudeKeys),
    ] as const);
    const cid = nativeModel("meter:codex", "Codex · 原生计数", "codex");
    for (const [key, m] of codexSaved) {
      if (m.studio || codexKeys.has(key) || byRef.has("codex:" + key)) {
        const rest = Math.max(0, m.tokens - (byRef.get("codex:" + key) ?? 0));
        add("studio", cid, Object.keys(m.days).length === 1 ? Object.keys(m.days)[0]! : "", zero, rest);
      } else {
        for (const [date, n] of Object.entries(m.days)) add("codex", cid, date, zero, n);
      }
    }
    reports.push({ source: "codex", status: cm.status === "fulfilled" ? "available" : codexSaved.size ? "partial" : "unavailable",
      note: cm.status === "fulfilled" ? "Codex 本地索引的累计 Token；匹配 WorkStudio 的会话及其子 Agent 后去重。原生索引没有输入、输出明细。" : codexSaved.size ? "本次未读到 Codex 索引，保留上次已记录的计数。" : "未读到兼容的 Codex 本地用量索引。" });

    const aid = nativeModel("meter:claude", "Claude Code · 本机回执", "claude");
    for (const [key, m] of claudeSaved) {
      if (m.studio || claudeKeys.has(key) || byRef.has("claude:" + key)) {
        const rest = Math.max(0, total(m) - (byRef.get("claude:" + key) ?? 0));
        add("studio", aid, m.date, zero, rest);
        if (rest) claudeKnown.push({ date: m.date, tokens: rest });
      } else {
        add("claude", aid, m.date, m);
        claudeKnown.push({ date: m.date, tokens: total(m) });
      }
    }
    reports.push({ source: "claude", status: claudeSaved.size ? "partial" : "unavailable", note: claudeSaved.size ? "各项目已留存的独立 Claude Code 用量回执；两次采集之间被覆盖的回执可能缺失。" : "未发现独立 Claude Code 的会话用量回执；这不代表没有使用。" });

    // /stats caches are lifetime snapshots, not increments. Do not add them to the receipt ledger. Only its
    // uncovered remainder is additive; without identities it is never presented as proven standalone use.
    const cacheRow = this.store.db.prepare("SELECT body FROM device_token_meters WHERE kind='claude-cache' AND meter='local'").get();
    let cache: ClaudeCache | undefined = cacheRow ? JSON.parse(String(cacheRow.body)) : undefined;
    if (cc.status === "fulfilled" && (!cache || (cc.value.through >= cache.through && total(cc.value.parts) >= total(cache.parts)))) {
      cache = cc.value;
      this.store.db.prepare("INSERT OR REPLACE INTO device_token_meters(kind,meter,body) VALUES ('claude-cache','local',?)").run(JSON.stringify(cache));
    }
    if (cache) {
      const through = cache.through;
      const overlap = claudeKnown.reduce((sum, x) => sum + (!x.date || x.date <= through ? x.tokens : 0), 0);
      const id = nativeModel("meter:claude-shared", "Claude Code · 本地汇总", "claude");
      if (overlap) add("claude-shared", id, "", zero, Math.max(0, total(cache.parts) - overlap));
      else add("claude-shared", id, "", cache.parts);
    }
    reports.push({ source: "claude-shared", status: cache ? "partial" : "unavailable", note: cache ?
      `Claude Code /stats 的本机缓存截至 ${cache.through}；扣除可能重叠的已知用量，仅将差额计入累计。无法确认启动客户端。${cc.status === "fulfilled" ? "" : " 本次未读到新缓存。"}` :
      "没有可用的本机汇总。可在 Claude Code 中打开 /stats，让它生成缓存后重新统计。" });
    const rows = [...days.values()].sort((a,b) => a.date.localeCompare(b.date) || a.profileId.localeCompare(b.profileId));
    const used = new Set(rows.map(r => r.profileId));
    for (const id of used) if (!models.has(id)) {
      const p = this.profiles.find(x => x.id === id);
      models.set(id, p ? { profileId: id, label: p.label, runtime: p.runtime, model: p.model, removed: false } : id === CLAUDE_SUBSCRIPTION_PROFILE_ID ? { profileId: id, label: "Claude", runtime: "claude", model: null, removed: false } : { profileId: id, label: id, runtime: null, model: null, removed: true });
    }
    reports.push(geminiReport);
    const sources = reports.map(r => ({ ...r, total: rows.reduce((n,x) => n + (x.source === r.source ? total(x) + x.unclassified : 0), 0) }));
    return { generatedAt: new Date(now).toISOString(), ms: Math.round(performance.now() - start), total: sources.reduce((s,r) => s+r.total,0),
      turns: rows.reduce((s,d) => s+d.turns,0), days: rows, models: [...models.values()].filter(m => used.has(m.profileId)), sources };
  }

  /**
   * 按时间段查: Studio turns and native Gemini request receipts in [from, to), per model.
   */
  tokensBetween(from: unknown, to: unknown): TokenStatsRange {
    const started = performance.now();
    const a = typeof from === "string" ? new Date(from) : null;
    const b = typeof to === "string" ? new Date(to) : null;
    if (!a || !b || Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) throw new HostError("bad_request", "from 和 to 要写成时间，例如 2026-11-10T08:00:00+08:00");
    if (a.getTime() >= b.getTime()) throw new HostError("bad_request", "开始时间要早于结束时间");
    const rows = new Map<Id, Usage>();
    let turns = 0;
    const countedCageRefs = new Set<string>();
    const studioTurns = this.store.listTurnUsage();
    const gemini = unionGemini(studioTurns, geminiReceipts(this.store.db));
    for (const t of studioTurns) {
      if (gemini.replacedTurns.has(t)) continue;
      if (t.runtime === "cage" && t.ref) countedCageRefs.add(t.ref);
      const at = Date.parse(t.startedAt);
      const input = count(t.input), cached = count(t.cached), output = count(t.output);
      if (!Number.isFinite(at) || at < a.getTime() || at >= b.getTime() || input + output <= 0) continue;
      const pid = t.profileId === CAGE_CLAUDE_PROFILE_ID ? CLAUDE_SUBSCRIPTION_PROFILE_ID : t.profileId;
      let row = rows.get(pid);
      if (!row) rows.set(pid, (row = empty(pid)));
      add(row, { input, cached, output });
      turns += 1;
    }
    for (const [receipt, turnCount] of gemini.receipts) {
      if (receipt.at < a.getTime() || receipt.at >= b.getTime()) continue;
      const pid = NATIVE_GEMINI_MODEL.profileId;
      let row = rows.get(pid);
      if (!row) rows.set(pid, (row = empty(pid)));
      row.input += receipt.input;
      row.cached += receipt.cached;
      row.output += receipt.output;
      row.turns += turnCount;
      turns += turnCount;
    }
    const cachedCage = readCachedCageExternalStats(this.store);
    if (cachedCage) {
      for (const entry of cachedCage.entries) {
        if (countedCageRefs.has(entry.sessionRef)) continue;
        const at = Date.parse(entry.bucketUtc);
        if (!Number.isFinite(at) || at < a.getTime() || at >= b.getTime() || entry.input + entry.output <= 0) continue;
        let row = rows.get(CLAUDE_SUBSCRIPTION_PROFILE_ID);
        if (!row) rows.set(CLAUDE_SUBSCRIPTION_PROFILE_ID, (row = empty(CLAUDE_SUBSCRIPTION_PROFILE_ID)));
        row.input += Math.max(0, entry.input - entry.cachedInput);
        row.cached += Math.min(entry.cachedInput, entry.input);
        row.output += entry.output;
        const tc = Math.max(1, entry.turns);
        row.turns += tc;
        turns += tc;
      }
    }
    const list = [...rows.values()].sort((x, y) => y.input + y.cached + y.output - (x.input + x.cached + x.output));
    return { from: a.toISOString(), to: b.toISOString(), generatedAt: new Date().toISOString(), ms: Math.round(performance.now() - started), turns, rows: list, models: this.modelsOf(list) };
  }

  private modelsOf(rows: Iterable<{ profileId: Id }>): TokenStatsModel[] {
    const used = new Set([...rows].map((d) => d.profileId));
    return [...used].map((id) => {
      if (id === NATIVE_GEMINI_MODEL.profileId) return NATIVE_GEMINI_MODEL;
      const p = this.profiles.find((x) => x.id === id);
      if (p) return { profileId: id, label: p.label, runtime: p.runtime, model: p.model, removed: false };
      if (id === CLAUDE_SUBSCRIPTION_PROFILE_ID) return { profileId: id, label: "Claude", runtime: "claude", model: null, removed: false };
      return { profileId: id, label: id, runtime: null, model: null, removed: true };
    });
  }
}

const empty = (profileId: Id): Usage => ({ profileId, input: 0, cached: 0, output: 0, turns: 0 });

function add(u: Usage, t: { input: number; cached: number; output: number }): void {
  // The runtimes' input includes what came from the cache.
  u.input += Math.max(0, t.input - t.cached);
  u.cached += Math.min(t.cached, t.input);
  u.output += t.output;
  u.turns += 1;
}
