import { statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export const GEMINI_MISSING = "没有找到 Gemini CLI。请在终端运行 npm install -g @google/gemini-cli，装好后点「重新检测」。";
export const GEMINI_LOGIN = "请在 Gemini CLI 中完成登录，再点「重新检测」。账号是否可用以 Google 为准。";
export const ANTIGRAVITY_PROFILE = "gemini-antigravity";
export const AGY_MISSING = "没有找到 Antigravity CLI。请从 Google 安装 agy，再点「重新检测」。";
export const AGY_LOGIN = "请在 Antigravity CLI 中用 Google 账号登录，再点「重新检测」。";

export interface GeminiCommand { command: string; args: string[]; antigravity?: boolean }

function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

/** npm's Windows shim is a batch file. Launch its installed JS with a real node.exe, without a command shell. */
export function findGemini(env = process.env): GeminiCommand | null {
  const win = process.platform === "win32";
  const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).map((p) => p.replace(/^"|"$/g, "")).filter(isAbsolute);
  if (win && env.APPDATA) dirs.push(join(env.APPDATA, "npm"));
  const node = win ? dirs.map((p) => join(p, "node.exe")).find(isFile) : undefined;
  for (const dir of dirs) {
    const command = join(dir, win ? "gemini.exe" : "gemini");
    if (isFile(command)) return { command, args: [] };
    if (!win || !node || !isFile(join(dir, "gemini.cmd"))) continue;
    const root = join(dir, "node_modules", "@google", "gemini-cli");
    const entry = ["bundle/gemini.js", "dist/index.js"].map((f) => join(root, f)).find(isFile);
    if (entry) return { command: node, args: [entry] };
  }
  return null;
}

export function geminiCommand(profileId: string, env = process.env): GeminiCommand | null {
  if (profileId !== ANTIGRAVITY_PROFILE) return findGemini(env);
  const win = process.platform === "win32";
  const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).map((p) => p.replace(/^"|"$/g, "")).filter(isAbsolute);
  if (win && env.LOCALAPPDATA) dirs.push(join(env.LOCALAPPDATA, "agy", "bin"));
  else if (!win && env.HOME) dirs.push(join(env.HOME, ".local", "bin"));
  const command = dirs.map((dir) => join(dir, win ? "agy.exe" : "agy")).find(isFile);
  return command ? { command, args: [], antigravity: true } : null;
}

export const geminiMissing = (profileId: string) => profileId === ANTIGRAVITY_PROFILE ? AGY_MISSING : GEMINI_MISSING;
