import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

// Code-enforced isolation boundary between the Windows Host and Lee-xeo/Claude-Cage (2026-12-03):
// WorkStudio only sends plain user chat text into `cage.exe claude` and never touches Cage credentials/accounts,
// nor passes Windows Claude info, language/locale, timezone, or network/proxy environment variables into Cage.

export const CAGE_MISSING_MESSAGE = "本机未找到 Cage CLI（D:\\Cage\\resources\\cage.exe）：请先通过 Lee-xeo/Claude-Cage 安装并启动 Cage";

/** Strictly minimal Windows system variables required only for `cage.exe` to locate its local VM socket/state. */
const ALLOWED_SYSTEM_ENV = new Set([
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "SYSTEMDRIVE",
  "LOCALAPPDATA",
  "APPDATA",
  "PROGRAMDATA",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "TEMP",
  "TMP",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
]);

/**
 * Explicitly forbidden host variable families (defence in depth on top of the whitelist):
 * - Windows Claude / AI / MCP / Host runtime vars
 * - Windows language / locale / encoding vars (must never override Cage's proxy-synced locale)
 * - Windows timezone vars (must never override Cage's proxy-synced timezone)
 * - Windows network / proxy / CA vars (must never interfere with Cage's isolated Mihomo egress)
 */
export const FORBIDDEN_CAGE_ENV_PATTERNS: readonly RegExp[] = [
  /^(CLAUDE|ANTHROPIC_|MCP_|OPENAI_|CODEX_|DSH_|AMO_STUDIO_|ELECTRON_RUN_AS_NODE)/i,
  /^(LANG|LANGUAGE|LC_.*|CAGE_LANGUAGE|PYTHONUTF8|PYTHONIOENCODING)$/i,
  /^TZ$/i,
  /^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|FTP_PROXY|SOCKS_PROXY|REQUESTS_CA_BUNDLE|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE)$/i,
];

export function isForbiddenCageEnvKey(key: string): boolean {
  return FORBIDDEN_CAGE_ENV_PATTERNS.some((re) => re.test(key));
}

/**
 * Builds a blank-slate environment for spawning `cage.exe`.
 * Uses a strict whitelist (never spreads `process.env`) and builds a minimal system PATH so host Claude binaries,
 * Clash/proxy vars, Windows locale (`LANG`/`LC_*`), and Windows timezone (`TZ`) can never leak into Cage.
 */
export function buildCageEnv(cageExe: string, baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined || v === "") continue;
    if (!ALLOWED_SYSTEM_ENV.has(k.toUpperCase())) continue;
    if (isForbiddenCageEnvKey(k)) continue;
    out[k] = v;
  }
  const sysRoot = out.SystemRoot ?? out.SYSTEMROOT ?? out.WINDIR ?? (process.platform === "win32" ? "C:\\Windows" : "");
  const pathParts: string[] = [];
  if (process.platform === "win32" && sysRoot) {
    pathParts.push(join(sysRoot, "System32"), sysRoot, join(sysRoot, "System32", "Wbem"), join(sysRoot, "System32", "OpenSSH"));
  } else if (process.platform !== "win32") {
    pathParts.push("/usr/local/bin", "/usr/bin", "/bin");
  }
  const exeDir = dirname(resolve(cageExe));
  if (exeDir && !pathParts.includes(exeDir)) pathParts.push(exeDir);
  out.PATH = pathParts.join(process.platform === "win32" ? ";" : ":");
  assertSanitizedCageEnv(out);
  return out;
}

/** Hard runtime guard: throws if any forbidden host env variable somehow enters the Cage spawn environment. */
export function assertSanitizedCageEnv(env: Record<string, string | undefined>): void {
  for (const key of Object.keys(env)) {
    if (isForbiddenCageEnvKey(key)) throw new Error(`安全隔离拦截：禁止向 Cage 传递宿主环境变量 ${key}`);
  }
}

/** Locates `cage.exe` read-only (never executes it). */
export function findCageExecutable(options: { executable?: string; baseEnv?: NodeJS.ProcessEnv } = {}): string | null {
  if (options.executable) return existsSync(options.executable) ? options.executable : null;
  const env = options.baseEnv ?? process.env;
  const fromEnv = env.AMO_STUDIO_CAGE_EXE?.trim();
  if (fromEnv) return existsSync(fromEnv) ? fromEnv : null;
  const candidates = [
    "D:\\Cage\\resources\\cage.exe",
    ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, "Programs", "Cage", "resources", "cage.exe")] : []),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Cage's Windows config dir (`%USERPROFILE%\.claude-cage`).
 * WorkStudio ONLY reads `workbench.json` and `projects.json` here to find the project folder already selected in Cage;
 * it NEVER reads credentials, accounts, cookies, or proxy configs.
 */
export function defaultCageConfigDir(baseEnv: NodeJS.ProcessEnv = process.env): string {
  const home = baseEnv.USERPROFILE?.trim() || baseEnv.HOME?.trim() || homedir();
  return join(home, ".claude-cage");
}

function isDir(p: unknown): p is string {
  if (typeof p !== "string" || !p.trim()) return false;
  try {
    return existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readJsonQuiet(file: string): unknown {
  try {
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as unknown;
  } catch {
    return null;
  }
}

function extractProjectPaths(raw: unknown): Array<{ id?: string; path: string; active?: boolean }> {
  const out: Array<{ id?: string; path: string; active?: boolean }> = [];
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as { paths?: unknown; groups?: unknown; projects?: unknown; items?: unknown };
    // Cage v0.2.3 projects.json shape: { paths: string[], groups: [{ workspace, folders }] }
    if (Array.isArray(obj.paths)) {
      for (const p of obj.paths) if (isDir(p)) out.push({ path: p });
    }
    if (Array.isArray(obj.groups)) {
      for (const g of obj.groups) {
        if (!g || typeof g !== "object") continue;
        const go = g as { workspace?: unknown; folders?: unknown };
        if (isDir(go.workspace) && !out.some((x) => x.path === go.workspace)) out.push({ path: go.workspace });
        if (Array.isArray(go.folders)) {
          for (const f of go.folders) if (isDir(f) && !out.some((x) => x.path === f)) out.push({ path: f });
        }
      }
    }
  }
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { projects?: unknown }).projects)
      ? ((raw as { projects: unknown[] }).projects)
      : raw && typeof raw === "object" && Array.isArray((raw as { items?: unknown }).items)
        ? ((raw as { items: unknown[] }).items)
        : [];
  for (const entry of list) {
    if (typeof entry === "string" && isDir(entry)) {
      out.push({ path: entry });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const o = entry as Record<string, unknown>;
    const p = [o.path, o.hostPath, o.host_path, o.dir, o.directory, o.root, o.folder, o.workspace].find(isDir);
    if (!p) continue;
    const id = typeof o.id === "string" ? o.id : typeof o.name === "string" ? o.name : undefined;
    const active = o.active === true || o.current === true || o.isDefault === true;
    out.push({ ...(id ? { id } : {}), path: p, ...(active ? { active } : {}) });
  }
  return out;
}

/**
 * Resolves the host project directory that the user has ALREADY selected/shared inside Cage.
 * Never passes an unshared host directory to `cage.exe claude` (which would trigger automatic host folder sharing).
 */
export function resolveCageProjectDir(options: { projectDir?: string; cageConfigDir?: string; baseEnv?: NodeJS.ProcessEnv } = {}): string | null {
  if (options.projectDir && isDir(options.projectDir)) return resolve(options.projectDir);
  const env = options.baseEnv ?? process.env;
  const fromEnv = env.AMO_STUDIO_CAGE_PROJECT_DIR?.trim();
  if (fromEnv && isDir(fromEnv)) return resolve(fromEnv);

  const configDir = options.cageConfigDir ?? defaultCageConfigDir(env);
  const projects = extractProjectPaths(readJsonQuiet(join(configDir, "projects.json")));
  const wb = readJsonQuiet(join(configDir, "workbench.json"));
  if (wb && typeof wb === "object") {
    const o = wb as Record<string, unknown>;
    const direct = [
      o.workspace,
      o.activeProjectPath,
      o.active_project_path,
      o.currentProjectPath,
      o.current_project_path,
      o.projectPath,
      o.project_path,
      o.defaultProjectPath,
      o.default_project_path,
      o.cwd,
      typeof o.activeProject === "string" ? o.activeProject : (o.activeProject as { path?: unknown; hostPath?: unknown } | undefined)?.path ?? (o.activeProject as { hostPath?: unknown } | undefined)?.hostPath,
      typeof o.currentProject === "string" ? o.currentProject : (o.currentProject as { path?: unknown; hostPath?: unknown } | undefined)?.path ?? (o.currentProject as { hostPath?: unknown } | undefined)?.hostPath,
    ].find(isDir);
    if (direct) return resolve(direct);

    const activeId = [o.activeProjectId, o.active_project_id, o.currentProjectId, o.current_project_id, o.projectId, o.project_id].find((v): v is string => typeof v === "string" && !!v.trim());
    if (activeId) {
      const matched = projects.find((p) => p.id === activeId);
      if (matched) return resolve(matched.path);
    }
  }
  const activeEntry = projects.find((p) => p.active);
  if (activeEntry) return resolve(activeEntry.path);
  if (projects.length === 1) return resolve(projects[0]!.path);
  return null;
}

/** Scrubs tokens, proxy URLs and emails from Cage CLI stderr before logging or showing in UI. */
export function sanitizeCageStderr(raw: string, maxChars = 600): string {
  const cleaned = raw
    .replace(/\bBearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [redacted]")
    .replace(/\bsk-ant-[A-Za-z0-9_\-]+/gi, "[redacted-key]")
    .replace(/\b(?:https?|socks5h?):\/\/[^\s"'<>]+/gi, "[redacted-url]")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[redacted-email]")
    .trim();
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}…` : cleaned;
}
