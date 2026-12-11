import { readOrchestratorOptions, type ModelProfile, type ProfileChoices, type SessionOptions } from "@amo-studio/protocol";
import { activeModel } from "../lib/choices.js";
import { defaultProfile, pickable } from "../lib/profiles.js";
import type { ModelPick } from "../lib/recents.js";
import { readStoredJson, writeStoredJson } from "../lib/stored.js";

const KEY = "amo.newChatDefaults";
export const NEW_CHAT_DEFAULTS_CHANGED = "amo:new-chat-defaults-changed";
export const GEMINI_PROFILE = "gemini-antigravity";
export type ChatDefaults = Pick<SessionOptions, "model" | "effort" | "permission" | "plan" | "fast" | "orchestrator">;
export interface NewChatDefaults {
  profileId?: string;
  byProfile: Record<string, ChatDefaults>;
}

export function readChatDefaults(): NewChatDefaults {
  const raw = readStoredJson(KEY) as Partial<NewChatDefaults> | null | undefined;
  const byProfile: Record<string, ChatDefaults> = Object.create(null);
  if (raw?.byProfile && typeof raw.byProfile === "object" && !Array.isArray(raw.byProfile)) {
    for (const [id, prefs] of Object.entries(raw.byProfile)) {
      if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) continue;
      const { model, effort, permission, plan, fast } = prefs;
      const orchestrator = readOrchestratorOptions(prefs.orchestrator, model);
      byProfile[id] = {
        ...(typeof model === "string" && model ? { model } : {}),
        ...(typeof effort === "string" && effort ? { effort } : {}),
        ...(typeof permission === "string" && permission ? { permission } : {}),
        ...(typeof plan === "boolean" ? { plan } : {}),
        ...(typeof fast === "boolean" ? { fast } : {}),
        ...(orchestrator ? { orchestrator } : {}),
      };
    }
  }
  return { ...(typeof raw?.profileId === "string" && raw.profileId ? { profileId: raw.profileId } : {}), byProfile };
}

export function saveChatDefaults(defaults: NewChatDefaults): void {
  writeStoredJson(KEY, defaults);
  window.dispatchEvent(new Event(NEW_CHAT_DEFAULTS_CHANGED));
}

export function defaultChatProfile(profiles: readonly ModelProfile[], prefs = readChatDefaults()): string {
  const available = pickable(profiles);
  return available.find((p) => p.id === prefs.profileId)?.id ?? available.find((p) => p.id === GEMINI_PROFILE)?.id ?? defaultProfile(available)?.id ?? "";
}

export function profileChatDefaults(id: string, prefs = readChatDefaults()): ChatDefaults {
  if (Object.hasOwn(prefs.byProfile, id)) return prefs.byProfile[id]!;
  return id === GEMINI_PROFILE ? { model: "gemini-4-neon", effort: "high", permission: "yolo", plan: false } : {};
}

export function newChatSetup(profiles: readonly ModelProfile[], selection?: ModelPick): { pick: ModelPick; options: Omit<SessionOptions, "model"> } {
  const profileId = selection?.profileId ?? defaultChatProfile(profiles);
  const { model, ...options } = profileChatDefaults(profileId);
  const selected = selection?.model ?? model ?? null;
  if (selected !== model) delete options.orchestrator;
  return { pick: { profileId, model: selected }, options };
}

/** Capabilities may change with the channel or model. Only send options the current catalog supports. */
export function supportedChatSetup<T extends Omit<SessionOptions, "model">>(pick: ModelPick, options: T, choices: ProfileChoices | null, runtime: ModelProfile["runtime"] | undefined) {
  if (!choices) return { pick, options };
  const next = { ...options };
  const offered = pick.model ? choices.models.find((m) => m.id === pick.model) : undefined;
  const model = offered ?? activeModel(choices, {});
  if (!model?.efforts.includes(next.effort ?? "")) delete next.effort;
  if (!model?.fast) delete next.fast;
  if (!offered?.orchestrator) delete next.orchestrator;
  if (!choices.permissions.some((p) => p.id === next.permission && !p.unavailable)) delete next.permission;
  if (!choices.geminiPlanning && runtime !== "codex") delete next.plan;
  return { pick: offered ? pick : { ...pick, model: null }, options: next };
}
