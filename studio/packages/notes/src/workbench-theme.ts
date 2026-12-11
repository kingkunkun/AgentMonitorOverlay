import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export type WorkbenchTheme = "codex" | "dark" | "light" | "system";

/** WorkStudio already mirrors its appearance to shell-prefs.json for the bundled relay. */
export function workbenchTheme(env = process.env): WorkbenchTheme | null {
  const home = env.AMO_STUDIO_HOME ?? (!env.AMO_NOTES_TEST && env.APPDATA ? join(env.APPDATA, "AMO Studio") : null);
  if (!home) return null;
  try {
    const { dataDir, pid } = JSON.parse(readFileSync(join(home, "running.json"), "utf8")) as { dataDir?: unknown; pid?: unknown };
    if (typeof dataDir !== "string" || !isAbsolute(dataDir) || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return null;
    process.kill(pid, 0);
    const theme = (JSON.parse(readFileSync(join(dataDir, "shell-prefs.json"), "utf8")) as { relayTheme?: unknown }).relayTheme;
    return theme === "codex" || theme === "dark" || theme === "light" || theme === "system" ? theme : null;
  } catch {
    return null;
  }
}
