import { spawn } from "node:child_process";
import type { CageExternalStatsCache, CageExternalUsageBucket } from "@amo-studio/protocol";
import { buildCageEnv, findCageExecutable } from "./cage-env.js";

// Aggregates ALL Claude Code token usage inside Cage (Workbench terminals, Cage mobile CLI, subagents, WorkStudio)
// strictly inside the guest VM, emitting ONLY anonymized numeric buckets `{ sessionRef, bucketUtc, input, cachedInput,
// output, turns }`. Never reads `.credentials.json`, `~/.claude.json`, account info, or chat text, and never sends
// Windows timezone/locale/network/Claude env vars into Cage.

export const CAGE_EXTERNAL_STATS_KEY = "cage.external-stats";

interface KvStore {
  getKv(key: string): { value: string } | undefined;
  setKv(key: string, value: string): unknown;
}

interface JsonlLine {
  type?: unknown;
  timestamp?: unknown;
  message?: {
    id?: unknown;
    usage?: {
      input_tokens?: unknown;
      output_tokens?: unknown;
      cache_read_input_tokens?: unknown;
      cache_creation_input_tokens?: unknown;
    };
  };
}

/**
 * Pure-JS aggregator matching the in-guest script (exported for deterministic unit tests).
 * Deduplicates multi-block lines sharing a `message.id` (taking max per metric, matching subagent-log.ts),
 * buckets by UTC hour (`YYYY-MM-DDTHH:00:00Z`) so the guest never needs Windows's timezone, and drops all text.
 */
export function aggregateClaudeJsonlText(sessionRef: string, text: string): CageExternalUsageBucket[] {
  const calls = new Map<string, { ts: number; input: number; cached: number; output: number }>();
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let line: JsonlLine;
    try {
      line = JSON.parse(raw) as JsonlLine;
    } catch {
      continue;
    }
    if (line.type !== "assistant") continue;
    const id = typeof line.message?.id === "string" ? line.message.id : "";
    const u = line.message?.usage;
    const ts = typeof line.timestamp === "string" ? Date.parse(line.timestamp) : NaN;
    if (!id || !u || !Number.isFinite(ts)) continue;
    const cached = Number(u.cache_read_input_tokens) || 0;
    const input = (Number(u.input_tokens) || 0) + cached + (Number(u.cache_creation_input_tokens) || 0);
    const output = Number(u.output_tokens) || 0;
    const prev = calls.get(id);
    if (prev) {
      prev.ts = Math.min(prev.ts, ts);
      prev.input = Math.max(prev.input, input);
      prev.cached = Math.max(prev.cached, cached);
      prev.output = Math.max(prev.output, output);
    } else {
      calls.set(id, { ts, input, cached, output });
    }
  }
  const buckets = new Map<string, CageExternalUsageBucket>();
  for (const c of calls.values()) {
    if (c.input + c.output <= 0) continue;
    const d = new Date(c.ts);
    const bucketUtc = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}T${String(d.getUTCHours()).padStart(2, "0")}:00:00Z`;
    const prev = buckets.get(bucketUtc);
    if (prev) {
      prev.input += c.input;
      prev.cachedInput += c.cached;
      prev.output += c.output;
      prev.turns += 1;
    } else {
      buckets.set(bucketUtc, { sessionRef, bucketUtc, input: c.input, cachedInput: c.cached, output: c.output, turns: 1 });
    }
  }
  return [...buckets.values()];
}

/**
 * Read-only Node script executed inside Cage VM (`~/.claude/projects/` ONLY).
 * Explicitly never opens `.credentials.json`, `~/.claude.json`, or any non-project file, and outputs only numeric JSON.
 */
export const CAGE_GUEST_STATS_SCRIPT = [
  'const fs=require("fs"),path=require("path"),os=require("os");',
  'const root=path.join(os.homedir(),".claude","projects");',
  'const out=[];',
  'function walk(dir,sid){',
  '  let ents=[];try{ents=fs.readdirSync(dir,{withFileTypes:true})}catch{return}',
  '  for(const e of ents){',
  '    const full=path.join(dir,e.name);',
  '    if(e.isDirectory()){walk(full,sid||(/^[0-9a-f-]{8,}$/i.test(e.name)?e.name:""));continue}',
  '    if(!e.name.endsWith(".jsonl"))continue;',
  '    const ref=sid||e.name.slice(0,-6);',
  '    let raw="";try{raw=fs.readFileSync(full,"utf8")}catch{continue}',
  '    const calls=new Map();',
  '    for(const line of raw.split("\\n")){',
  '      if(!line.includes("\\"assistant\\"")||!line.includes("\\"usage\\""))continue;',
  '      let j;try{j=JSON.parse(line)}catch{continue}',
  '      if(j.type!=="assistant"||!j.message||!j.message.id||!j.message.usage)continue;',
  '      const ts=Date.parse(j.timestamp||"");if(!Number.isFinite(ts))continue;',
  '      const u=j.message.usage;',
  '      const cached=Number(u.cache_read_input_tokens)||0;',
  '      const input=(Number(u.input_tokens)||0)+cached+(Number(u.cache_creation_input_tokens)||0);',
  '      const output=Number(u.output_tokens)||0;',
  '      const p=calls.get(j.message.id);',
  '      if(p){p.ts=Math.min(p.ts,ts);p.input=Math.max(p.input,input);p.cached=Math.max(p.cached,cached);p.output=Math.max(p.output,output)}',
  '      else calls.set(j.message.id,{ts,input,cached,output});',
  '    }',
  '    const buckets=new Map();',
  '    for(const c of calls.values()){',
  '      if(c.input+c.output<=0)continue;',
  '      const d=new Date(c.ts);',
  '      const b=d.toISOString().slice(0,13)+":00:00Z";',
  '      const p=buckets.get(b);',
  '      if(p){p.input+=c.input;p.cachedInput+=c.cached;p.output+=c.output;p.turns+=1}',
  '      else buckets.set(b,{sessionRef:ref,bucketUtc:b,input:c.input,cachedInput:c.cached,output:c.output,turns:1});',
  '    }',
  '    for(const v of buckets.values())out.push(v);',
  '  }',
  '}',
  'walk(root,"");',
  'process.stdout.write(JSON.stringify({entries:out}));',
].join("");

export function readCachedCageExternalStats(kv: KvStore): CageExternalStatsCache | null {
  try {
    const raw = kv.getKv(CAGE_EXTERNAL_STATS_KEY)?.value;
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CageExternalStatsCache>;
    if (!Array.isArray(parsed.entries)) return null;
    return { updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "", entries: sanitizeBuckets(parsed.entries) };
  } catch {
    return null;
  }
}

export function writeCachedCageExternalStats(kv: KvStore, cache: CageExternalStatsCache): void {
  kv.setKv(CAGE_EXTERNAL_STATS_KEY, JSON.stringify({ updatedAt: cache.updatedAt, entries: sanitizeBuckets(cache.entries) }));
}

function sanitizeBuckets(raw: unknown): CageExternalUsageBucket[] {
  if (!Array.isArray(raw)) return [];
  const merged = new Map<string, CageExternalUsageBucket>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const sessionRef = typeof o.sessionRef === "string" ? o.sessionRef.trim() : "";
    const bucketUtc = typeof o.bucketUtc === "string" ? o.bucketUtc.trim() : "";
    const input = Math.max(0, Math.floor(Number(o.input) || 0));
    const cachedInput = Math.max(0, Math.min(input, Math.floor(Number(o.cachedInput) || 0)));
    const output = Math.max(0, Math.floor(Number(o.output) || 0));
    const turns = Math.max(0, Math.floor(Number(o.turns) || 0));
    if (!sessionRef || !bucketUtc || !Number.isFinite(Date.parse(bucketUtc)) || input + output <= 0) continue;
    const key = `${sessionRef}|${bucketUtc}`;
    const prev = merged.get(key);
    if (prev) {
      prev.input += input;
      prev.cachedInput += cachedInput;
      prev.output += output;
      prev.turns += turns || 1;
    } else {
      merged.set(key, { sessionRef, bucketUtc, input, cachedInput, output, turns: turns || 1 });
    }
  }
  return [...merged.values()];
}

export type CageStatsRunner = (exe: string, args: readonly string[], env: Record<string, string>, timeoutMs: number) => Promise<{ code: number; stdout: string }>;

function defaultRunner(exe: string, args: readonly string[], env: Record<string, string>, timeoutMs: number): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    let stdout = "";
    let done = false;
    const finish = (code: number) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout });
    };
    const child = spawn(exe, [...args], { env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (s: string) => {
      if (stdout.length < 4 * 1024 * 1024) stdout += s;
    });
    child.once("error", () => finish(1));
    child.once("close", (code) => finish(code ?? 1));
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // already exited
      }
      finish(124);
    }, timeoutMs);
    timer.unref?.();
  });
}

/**
 * Refreshes anonymized Cage-wide Claude Code token usage when Cage is already running.
 * Never starts Cage if stopped, never throws on failure (keeps last cached snapshot), and never passes host locale/TZ/proxy/Claude env.
 */
export async function syncCageExternalStats(
  kv: KvStore,
  options: {
    executable?: string;
    baseEnv?: NodeJS.ProcessEnv;
    runner?: CageStatsRunner;
    isRunning?: (exe: string, env: Record<string, string>) => Promise<boolean>;
    timeoutMs?: number;
    now?: () => Date;
  } = {},
): Promise<CageExternalStatsCache | null> {
  const exe = findCageExecutable({ ...(options.executable ? { executable: options.executable } : {}), ...(options.baseEnv ? { baseEnv: options.baseEnv } : {}) });
  if (!exe) return readCachedCageExternalStats(kv);

  const env = buildCageEnv(exe, options.baseEnv);
  const run = options.runner ?? defaultRunner;
  const timeoutMs = options.timeoutMs ?? 8_000;

  // Check Cage is already running first so opening 设置 → 统计 never boots a stopped VM.
  const running = options.isRunning
    ? await options.isRunning(exe, env).catch(() => false)
    : await defaultCageRunningCheck(exe, env, run, Math.min(timeoutMs, 4_000));
  if (!running) return readCachedCageExternalStats(kv);

  const res = await run(exe, ["shell", "--", "node", "-e", CAGE_GUEST_STATS_SCRIPT], env, timeoutMs).catch(() => ({ code: 1, stdout: "" }));
  if (res.code !== 0 || !res.stdout.trim()) return readCachedCageExternalStats(kv);

  try {
    const start = res.stdout.indexOf("{");
    const end = res.stdout.lastIndexOf("}");
    if (start < 0 || end <= start) return readCachedCageExternalStats(kv);
    const parsed = JSON.parse(res.stdout.slice(start, end + 1)) as { entries?: unknown };
    const entries = sanitizeBuckets(parsed.entries);
    const cache: CageExternalStatsCache = { updatedAt: (options.now ?? (() => new Date()))().toISOString(), entries };
    writeCachedCageExternalStats(kv, cache);
    return cache;
  } catch {
    return readCachedCageExternalStats(kv);
  }
}

async function defaultCageRunningCheck(exe: string, env: Record<string, string>, run: CageStatsRunner, timeoutMs: number): Promise<boolean> {
  const status = await run(exe, ["status"], env, timeoutMs).catch(() => ({ code: 1, stdout: "" }));
  if (status.code !== 0) return false;
  const text = status.stdout.toLowerCase();
  return /\brunning\b|运行中|已启动|ready|就绪/.test(text) && !/\bstopped\b|未启动|已停止/.test(text);
}
