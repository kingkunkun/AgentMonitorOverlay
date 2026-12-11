import { GEMINI_TERMINAL_READERS, type GeminiTerminalPolicy } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";

const KEY = "gemini:terminal-policy";
type Reader = GeminiTerminalPolicy["allowlist"][number];
const validReader = (value: unknown): value is Reader => typeof value === "string" && GEMINI_TERMINAL_READERS.some((name) => name === value);

function parse(value: unknown): GeminiTerminalPolicy | undefined {
  if (!value || typeof value !== "object") return;
  const { mode, allowlist } = value as Record<string, unknown>;
  if ((mode !== "ask" && mode !== "read-only" && mode !== "always") || !Array.isArray(allowlist) || !allowlist.every(validReader)) return;
  return { mode, allowlist: [...new Set(allowlist)] };
}

export function geminiTerminalPolicy(store: Pick<Store, "getKv">): GeminiTerminalPolicy {
  try {
    const policy = parse(JSON.parse(store.getKv(KEY)?.value ?? "null"));
    if (policy) return policy;
  } catch { /* Treat unreadable local settings as manual approval. */ }
  return { mode: "ask", allowlist: [...GEMINI_TERMINAL_READERS] };
}

export function saveGeminiTerminalPolicy(store: Pick<Store, "setKv">, input: unknown): GeminiTerminalPolicy {
  const value = parse(input);
  if (!value) throw Object.assign(new Error("终端执行策略或白名单无效。"), { code: "bad_request" });
  store.setKv(KEY, JSON.stringify(value));
  return value;
}

/** ACP's structured command field. A display title is not evidence of what will execute. */
function commandOf(rawInput: unknown): string | undefined {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return;
  const raw = rawInput as Record<string, unknown>;
  const values = ["command", "commandLine", "command_line", "CommandLine"].flatMap((key) => Object.hasOwn(raw, key) ? [raw[key]] : []);
  if (values.length && typeof values[0] === "string" && values.every((v) => v === values[0])) return values[0];
}

// The only script block allowed is the exact line-number projection used by PowerShell code search.
const LINE_PROJECTION = /^ForEach-Object\s*\{\s*"\$\(\$_\.Path\.Replace\(\(Get-Location\)\.Path\s*\+\s*'\\{1,2}'\s*,\s*''\)\):\$\(\$_\.LineNumber\):\$\(\$_\.Line\.Trim\(\)\)"\s*\}$/i;
const GET_CHILD_ITEM_ARGS = { path: "path", literalpath: "path", filter: "text", recurse: "flag", file: "flag", directory: "flag", name: "flag", force: "flag", depth: "number" } as const;
const SELECT_STRING_ARGS = { path: "path", literalpath: "path", pattern: "text", simplematch: "flag", casesensitive: "flag", list: "flag", quiet: "flag", allmatches: "flag" } as const;
type ArgKind = "path" | "text" | "flag" | "number";

function stagesOf(command: string): string[] {
  if (!command || command.length > 16_000 || /[\x00-\x08\x0a-\x1f\x7f-\x9f\u2018-\u201f\u2028\u2029`;&<>%!]/.test(command)) return [];
  const stages: string[] = [];
  let quote = "", start = 0;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) { if (c === quote) quote = ""; continue; }
    if (c === "'" || c === '"') quote = c;
    else if (c === "|") { stages.push(command.slice(start, i).trim()); start = i + 1; }
  }
  if (quote) return [];
  return [...stages, command.slice(start).trim()];
}

function safeArguments(rest: string, keys: Readonly<Partial<Record<string, ArgKind>>>, positional: "path" | "text"): boolean {
  const token = /\s+(?:"([^"$]*)"|'([^']*)'|([\p{L}\p{N}._:/\\+*,?\[\]-]+))/uy;
  const args: Array<{ text: string; quoted: boolean }> = [];
  while (token.lastIndex < rest.length) {
    const match = token.exec(rest);
    if (!match) return false;
    args.push({ text: match[1] ?? match[2] ?? match[3]!, quoted: match[3] === undefined });
  }
  let usedPositional = false;
  const valid = (text: string, kind: ArgKind) => kind === "number" ? /^\d+$/.test(text)
    : kind === "path" ? !!text && !/^(?:[\\/]{2}|[a-z][a-z0-9+.-]+:)/i.test(text) && !text.includes("::") : true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.quoted && arg.text.startsWith("-")) {
      const key = arg.text.slice(1).toLowerCase();
      if (!Object.hasOwn(keys, key)) return false;
      const kind = keys[key]!;
      if (kind === "flag") continue;
      const value = args[++i];
      if (!value || (!value.quoted && value.text.startsWith("-")) || !valid(value.text, kind)) return false;
    } else {
      if (usedPositional || !valid(arg.text, positional)) return false;
      usedPositional = true;
    }
  }
  return true;
}

export function isAllowlistedGeminiCommand(command: string, allowlist: readonly Reader[]): boolean {
  const stages = stagesOf(command.trim());
  if (stages.length < 1 || stages.length > 3) return false;
  return stages.every((stage, i) => {
    if (i === 2) return /^Get-ChildItem\b/i.test(stages[0]!) && /^Select-String\b/i.test(stages[1]!) && LINE_PROJECTION.test(stage);
    const m = /^(Get-ChildItem|Select-String)(?=\s|$)(.*)$/i.exec(stage);
    if (!m) return false;
    const name = m[1]!.toLowerCase();
    if (!allowlist.some((item) => item.toLowerCase() === name)) return false;
    return name === "get-childitem" ? safeArguments(m[2]!, GET_CHILD_ITEM_ARGS, "path") : safeArguments(m[2]!, SELECT_STRING_ARGS, "text");
  });
}

export function autoApproveGeminiTerminal(policy: GeminiTerminalPolicy, rawInput: unknown, planning: boolean): boolean {
  if (policy.mode === "always" && !planning) return true;
  if (policy.mode !== "read-only") return false;
  const command = commandOf(rawInput);
  return command !== undefined && isAllowlistedGeminiCommand(command, policy.allowlist);
}
