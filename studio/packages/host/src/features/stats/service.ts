import type { Id, TokenStats, TokenStatsDay, TokenStatsModel } from "@amo-studio/protocol";
import { Feature } from "../../core/feature.js";
import { readCachedCageExternalStats } from "../../runtime/cage/cage-external-stats.js";
import { CAGE_CLAUDE_PROFILE_ID, CLAUDE_SUBSCRIPTION_PROFILE_ID } from "../../runtime/profiles.js";

/** YYYY-MM-DD of a time in the Host's time zone (the person's: Studio runs on their machine). */
export function localDate(at: string): string | null {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * 设置 → 统计 (2026-10-27): tokens per day and model, counted from scratch each time the page opens (or 重新统计). Every
 * turn of every session counts once — subagents and delegated sessions have their own turns, under their own model —
 * and nothing is stored: the turns are the record.
 *
 * 2026-12-03: Cage Claude Code usage (both WorkStudio Cage turns and anonymized in-guest JSONL aggregates from Cage
 * terminals/mobile, deduplicated by sessionRef) folds into the built-in `Claude` (`claude-subscription`) bucket.
 */
export class StatsFeature extends Feature {
  /** Refreshes Cage-wide anonymized numeric stats (when Cage is already running) before counting tokens. */
  async tokensWithRefresh(): Promise<TokenStats> {
    if (this.options.syncCageStats) {
      await this.options.syncCageStats().catch(() => undefined);
    }
    return this.tokens();
  }

  tokens(): TokenStats {
    const started = performance.now();
    const sessions = this.store.listSessions();
    const profileOf = new Map<Id, string>();
    const cageRefOf = new Map<Id, string>();
    for (const s of sessions) {
      profileOf.set(s.id, s.profileId);
      if (s.runtime === "cage" && s.runtimeRef) cageRefOf.set(s.id, s.runtimeRef);
    }

    const days = new Map<string, TokenStatsDay>();
    let turns = 0;
    const countedCageRefs = new Set<string>();

    const addBucket = (date: string, profileId: string, input: number, cached: number, output: number, turnCount: number): void => {
      const key = `${date}|${profileId}`;
      let day = days.get(key);
      if (!day) days.set(key, (day = { date, profileId, input: 0, cached: 0, output: 0, turns: 0 }));
      // The runtimes' input includes what came from the cache.
      day.input += Math.max(0, input - cached);
      day.cached += Math.min(cached, input);
      day.output += output;
      day.turns += turnCount;
      turns += turnCount;
    };

    for (const t of this.store.listTurnUsage()) {
      const rawProfileId = profileOf.get(t.sessionId);
      const date = localDate(t.startedAt);
      const input = Number(t.input) || 0, cached = Number(t.cached) || 0, output = Number(t.output) || 0;
      if (!rawProfileId || !date || input + output <= 0) continue;
      // Fold WorkStudio's Cage Claude chats into the Claude bucket and remember their Cage session UUID for dedup.
      const cageRef = cageRefOf.get(t.sessionId);
      if (cageRef) countedCageRefs.add(cageRef);
      const profileId = rawProfileId === CAGE_CLAUDE_PROFILE_ID ? CLAUDE_SUBSCRIPTION_PROFILE_ID : rawProfileId;
      addBucket(date, profileId, input, cached, output, 1);
    }

    // Fold all other Claude Code usage inside Cage (Workbench terminals, mobile CLI, subagents) into Claude,
    // skipping sessions already counted from studio.db turns above.
    const cachedCage = readCachedCageExternalStats(this.store);
    if (cachedCage) {
      for (const entry of cachedCage.entries) {
        if (countedCageRefs.has(entry.sessionRef)) continue;
        const date = localDate(entry.bucketUtc);
        if (!date || entry.input + entry.output <= 0) continue;
        addBucket(date, CLAUDE_SUBSCRIPTION_PROFILE_ID, entry.input, entry.cachedInput, entry.output, Math.max(1, entry.turns));
      }
    }

    const used = new Set([...days.values()].map((d) => d.profileId));
    const models: TokenStatsModel[] = [...used].map((id) => {
      const p = this.profiles.find((x) => x.id === id);
      if (p) return { profileId: id, label: p.label, runtime: p.runtime, model: p.model, removed: false };
      if (id === CLAUDE_SUBSCRIPTION_PROFILE_ID) return { profileId: id, label: "Claude", runtime: "claude", model: null, removed: false };
      return { profileId: id, label: id, runtime: null, model: null, removed: true };
    });
    return {
      generatedAt: new Date().toISOString(),
      ms: Math.round(performance.now() - started),
      turns,
      days: [...days.values()].sort((a, b) => (a.date === b.date ? a.profileId.localeCompare(b.profileId) : a.date < b.date ? -1 : 1)),
      models,
    };
  }
}
