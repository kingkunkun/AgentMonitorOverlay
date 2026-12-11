import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { meterKey, total, type Parts } from "./meters.js";

export interface GeminiReceipt extends Parts {
  key: string;
  refs: string[];
  at: number;
}

export interface GeminiMeterRead {
  receipts: GeminiReceipt[];
  failed: number;
}

export const NATIVE_GEMINI_MODEL = { profileId: "meter:gemini-antigravity", label: "Gemini · Antigravity 本机回执", runtime: "gemini", model: null, removed: false } as const;

const MAX_METADATA = 1024 * 1024;
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const PROVIDER_GOOGLE_GEMINI = 24;

/** The IDE's shipped cortex.proto describes steps.metadata as CortexStepMetadata. Read only the timestamp,
 * ModelUsageStats, and the optional model name for Vertex. Skip all other bytes, including tool metadata. */
function fields(buf: Uint8Array, wanted: ReadonlySet<number>) {
  let pos = 0;
  const result = new Map<number, number | Uint8Array>();
  function varint(materialize: boolean): number {
    let n = 0;
    for (let i = 0; i < 10 && pos < buf.length; i++) {
      const b = buf[pos++]!;
      if (materialize) n += (b & 127) * 2 ** (7 * i);
      if (b < 128) {
        if (!Number.isSafeInteger(n)) throw new Error("invalid counter");
        return n;
      }
    }
    throw new Error("invalid varint");
  }
  while (pos < buf.length) {
    const tag = varint(true), field = Math.floor(tag / 8), wire = tag % 8, keep = wanted.has(field);
    if (!field || field >= 2 ** 29) throw new Error("invalid field");
    if (wire === 0) {
      const value = varint(keep);
      if (keep) result.set(field, value);
    } else if (wire === 1 || wire === 2 || wire === 5) {
      const len = wire === 2 ? varint(true) : wire === 1 ? 8 : 4;
      if (len > buf.length - pos) throw new Error("truncated field");
      if (keep && wire === 2) result.set(field, buf.subarray(pos, pos + len));
      pos += len;
    } else throw new Error("unsupported wire type");
  }
  return result;
}

const stepFields = new Set([1, 9, 24, 32]);
const usageFields = new Set([2, 3, 4, 5, 6, 7, 11, 12]);
const modelFields = new Set([8, 12, 23]);
const timeFields = new Set([1, 2]);

function parse(blob: Uint8Array, refs: string[]): GeminiReceipt | undefined {
  const step = fields(blob, stepFields);
  const usage = step.get(9);
  const time = step.get(32) ?? step.get(1);
  if (!(usage instanceof Uint8Array) || !(time instanceof Uint8Array)) return;
  const u = fields(usage, usageFields);
  const provider = u.get(6);
  if (provider !== PROVIDER_GOOGLE_GEMINI) {
    const info = step.get(24);
    if ((provider !== 3 && provider !== 30) || !(info instanceof Uint8Array)) return;
    const models = fields(info, modelFields);
    if (![...models.values()].some(v => v instanceof Uint8Array && v.length <= 160 && /^(?:models\/)?gemini[-_.]/i.test(Buffer.from(v).toString("utf8")))) return;
  }
  const id = u.get(11) ?? u.get(12) ?? u.get(7);
  if (!(id instanceof Uint8Array) || id.length < 8 || id.length > 256) return;
  const ts = fields(time, timeFields), seconds = ts.get(1), nanos = ts.get(2) ?? 0;
  if (typeof seconds !== "number" || seconds < 1_577_836_800 || seconds >= 4_102_444_800 || typeof nanos !== "number" || nanos >= 1e9) return;
  const at = seconds * 1000 + Math.floor(nanos / 1e6);
  const n = (field: number) => {
    const x = u.get(field) ?? 0;
    if (typeof x !== "number" || x > 1e9) throw new Error("invalid usage");
    return x;
  };
  // Native Google usage stores uncached input and cache reads separately. output_tokens includes thinking.
  const parts = { input: n(2) + n(4), cached: n(5), output: n(3) };
  if (total(parts) === 0) return;
  return { key: meterKey(Buffer.from(id).toString("hex")), refs, at, ...parts };
}

/** Read local IDE/CLI databases read-only. Never open credentials, summaries, or step_payload. */
export async function readAntigravityMeter(roots: readonly string[]): Promise<GeminiMeterRead> {
  const receipts: GeminiReceipt[] = [];
  let failed = 0;
  let files = 0;
  for (const root of roots) {
    const entries = await readdir(root, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") failed++;
      return [];
    });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".db") || !UUID.test(entry.name.slice(0, -3))) continue;
      if (++files % 16 === 0) await setImmediate();
      try {
        const db = new DatabaseSync(join(root, entry.name), { readOnly: true });
        try {
          db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=50;");
          const row = db.prepare("SELECT cascade_id, trajectory_id FROM trajectory_meta LIMIT 1").get();
          if (!row) { failed++; continue; }
          const refs = [...new Set([row.cascade_id, row.trajectory_id].flatMap(v => typeof v === "string" && UUID.test(v) ? [meterKey(v.toLowerCase())] : []))];
          if (!refs.length) { failed++; continue; }
          const steps = db.prepare("SELECT metadata FROM steps WHERE typeof(metadata)='blob' AND length(metadata) BETWEEN 1 AND ?");
          for (const { metadata } of steps.iterate(MAX_METADATA)) {
            if (!(metadata instanceof Uint8Array)) continue;
            try { const usage = parse(metadata, refs); if (usage) receipts.push(usage); } catch { failed++; }
          }
        } finally { db.close(); }
      } catch { failed++; }
    }
  }
  return { receipts, failed };
}

export function geminiReceipts(db: DatabaseSync): GeminiReceipt[] {
  return db.prepare("SELECT body FROM device_token_meters WHERE kind='gemini-native'").all()
    .map(r => JSON.parse(String(r.body)) as GeminiReceipt);
}

/** A response may be copied across IDE/CLI stores or forks. Keep one row even if old files vanish. */
export function reconcileGemini(db: DatabaseSync, incoming: GeminiReceipt[]): GeminiReceipt[] {
  const saved = new Map(geminiReceipts(db).map(r => [r.key, r]));
  const put = db.prepare(`INSERT INTO device_token_meters(kind,meter,body) VALUES ('gemini-native',?,?)
    ON CONFLICT(kind,meter) DO UPDATE SET body=excluded.body`);
  for (const next of incoming) {
    const old = saved.get(next.key);
    const best = old && total(old) >= total(next) ? old : next;
    const refs = [...new Set([...(old?.refs ?? []), ...next.refs])];
    if (best === old && refs.length === old.refs.length) continue;
    const row = { ...best, refs };
    saved.set(row.key, row);
    put.run(row.key, JSON.stringify(row));
  }
  return [...saved.values()];
}

interface StudioGeminiTurn {
  runtime: string;
  ref: string | null;
  startedAt: string;
  endedAt: string | null;
  input: number;
  output: number;
}

/** ACP can report less than a full turn; the native ledger can likewise lack a step. Compare only the
 * same session and completed turn's interval, and use the larger tally once, never add the two. */
export function unionGemini<T extends StudioGeminiTurn>(turns: T[], native: GeminiReceipt[]) {
  const byRef = new Map<string, Array<{ turn: T; start: number; end: number }>>();
  for (const turn of turns) {
    if (turn.runtime !== "gemini" || !turn.ref || !turn.endedAt || !(turn.input + turn.output > 0)) continue;
    const start = Date.parse(turn.startedAt), end = Date.parse(turn.endedAt);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    const ref = meterKey(turn.ref.toLowerCase()), entries = byRef.get(ref) ?? [];
    entries.push({ turn, start, end });
    byRef.set(ref, entries);
  }
  for (const entries of byRef.values()) entries.sort((a, b) => a.start - b.start);
  const matched = new Map<T, GeminiReceipt[]>();
  const receipts = new Map<GeminiReceipt, 0 | 1>();
  for (const receipt of native) {
    let found: T | undefined;
    for (const ref of receipt.refs) {
      const entries = byRef.get(ref);
      if (!entries) continue;
      let low = 0, high = entries.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (entries[mid]!.start <= receipt.at) low = mid + 1; else high = mid;
      }
      const candidate = entries[low - 1];
      if (candidate && receipt.at <= candidate.end) { found = candidate.turn; break; }
    }
    if (found) {
      const group = matched.get(found) ?? [];
      group.push(receipt);
      matched.set(found, group);
    } else receipts.set(receipt, 0);
  }
  const replacedTurns = new Set<T>();
  for (const [turn, group] of matched) {
    if (group.reduce((sum, r) => sum + total(r), 0) < turn.input + turn.output) continue;
    replacedTurns.add(turn);
    group.sort((a, b) => a.at - b.at);
    for (const [index, receipt] of group.entries()) receipts.set(receipt, index === 0 ? 1 : 0);
  }
  return { replacedTurns, receipts };
}
