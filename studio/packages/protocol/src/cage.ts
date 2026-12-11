import type { Timestamp } from "./entities.js";

// Cage (Lee-xeo/Claude-Cage) isolated chat runtime types (2026-12-03).
// WorkStudio never reads Cage credentials, accounts or chat text from external Cage sessions: only aggregated numeric
// token buckets are cached for merging Cage's total Claude Code usage into 设置 → 统计's Claude bucket.

export interface CageExternalUsageBucket {
  /** Session UUID from ~/.claude/projects/<slug>/<sessionRef>.jsonl inside Cage (used only to deduplicate Studio's own Cage sessions). */
  sessionRef: string;
  /** UTC hour bucket (`YYYY-MM-DDTHH:00:00Z`) produced inside Cage without exposing Windows timezone; converted to local date on the Host. */
  bucketUtc: string;
  /** Total input tokens including cachedInput (same convention as TurnUsage.input). */
  input: number;
  cachedInput: number;
  output: number;
  turns: number;
}

export interface CageExternalStatsCache {
  updatedAt: Timestamp;
  entries: CageExternalUsageBucket[];
}
