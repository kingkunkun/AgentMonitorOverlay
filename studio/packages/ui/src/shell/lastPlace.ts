import type { Scope } from "../board/Board.js";
import type { View } from "./views.js";
import { readStoredJson, writeStoredJson } from "../lib/stored.js";

// Where the workbench was left (2026-10-15): the page (board, canvas, new task, or a task) and the left column's scope,
// and per task the session last looked at. A restart or reload comes back there. Kept in this window profile's storage.

const PLACE_KEY = "amo.lastPlace";
const SESSIONS_KEY = "amo.lastSessions";
const MAX_SESSIONS = 100;

type CompanySaved = { kind: "company"; tab: "rooms" | "agents" | "work" | "org"; roomId?: string; agentId?: string };
type Back = { kind: "list" } | { kind: "board" } | { kind: "canvas" } | { kind: "panorama" } | { kind: "desk" } | CompanySaved;
type SavedView = Back | { kind: "new" } | { kind: "squad"; squadId: string } | { kind: "task"; taskId: string; back?: Back };

const COMPANY_TABS = new Set(["rooms", "agents", "work", "org"]);
function companyOf(v: unknown): CompanySaved | null {
  if (!v || typeof v !== "object") return null;
  const c = v as { kind?: unknown; tab?: unknown; roomId?: unknown; agentId?: unknown };
  if (c.kind !== "company" || typeof c.tab !== "string" || !COMPANY_TABS.has(c.tab)) return null;
  return {
    kind: "company",
    tab: c.tab as CompanySaved["tab"],
    ...(typeof c.roomId === "string" ? { roomId: c.roomId } : {}),
    ...(typeof c.agentId === "string" ? { agentId: c.agentId } : {}),
  };
}
const backOf = (v: unknown): Back | null => {
  if (!v || typeof v !== "object") return null;
  const kind = (v as { kind?: unknown }).kind;
  if (kind === "list" || kind === "board" || kind === "canvas" || kind === "panorama" || kind === "desk") return { kind };
  return companyOf(v);
};

const readJson = readStoredJson;
const writeJson = writeStoredJson;

function scopeOf(v: unknown): Scope {
  const s = v as { kind?: unknown; id?: unknown } | null;
  if (s && (s.kind === "topic" || s.kind === "workspace") && typeof s.id === "string") return { kind: s.kind, id: s.id };
  return { kind: "all" };
}

function lastSessions(): Record<string, string> {
  const v = readJson(SESSIONS_KEY);
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, string>) : {};
}

/** The place to open at: the page last left (a task with the session last looked at in it) and the scope. */
export function readPlace(): { view: View; scope: Scope } {
  const p = readJson(PLACE_KEY) as { view?: SavedView; scope?: unknown } | null | undefined;
  const scope = scopeOf(p?.scope);
  const v = p?.view;
  if (v?.kind === "task" && typeof v.taskId === "string") {
    const sessionId = lastSessions()[v.taskId];
    const back = backOf(v.back);
    return { view: { kind: "task", taskId: v.taskId, ...(typeof sessionId === "string" ? { sessionId } : {}), ...(back ? { back } : {}) }, scope };
  }
  const company = companyOf(v);
  if (company) return { view: company, scope };
  if (v?.kind === "list" || v?.kind === "board" || v?.kind === "canvas" || v?.kind === "panorama" || v?.kind === "desk" || v?.kind === "new") return { view: { kind: v.kind }, scope };
  if (v?.kind === "squad" && typeof v.squadId === "string") return { view: { kind: "squad", squadId: v.squadId }, scope };
  return { view: { kind: "board" }, scope };
}

/** Keeps the page and scope in front (other pages come back as the board). */
export function savePlace(view: View, scope: Scope): void {
  const back = view.kind === "task" ? backOf(view.back) : null;
  const company = companyOf(view);
  const saved: SavedView =
    view.kind === "task"
      ? { kind: "task", taskId: view.taskId, ...(back ? { back } : {}) }
      : company
        ? company
        : view.kind === "list" || view.kind === "board" || view.kind === "canvas" || view.kind === "panorama" || view.kind === "desk" || view.kind === "new"
          ? { kind: view.kind }
          : view.kind === "squad"
            ? { kind: "squad", squadId: view.squadId }
            : { kind: "board" };
  writeJson(PLACE_KEY, { view: saved, scope });
}

/** The session looked at in a task; the most recent tasks only. */
/** The session last looked at in a task, when remembered. */
export function rememberedSession(taskId: string): string | undefined {
  const id = lastSessions()[taskId];
  return typeof id === "string" ? id : undefined;
}

export function rememberSession(taskId: string, sessionId: string): void {
  const all = lastSessions();
  if (all[taskId] === sessionId) return;
  delete all[taskId];
  const kept = Object.entries(all).slice(-(MAX_SESSIONS - 1));
  writeJson(SESSIONS_KEY, Object.fromEntries([...kept, [taskId, sessionId]]));
}
