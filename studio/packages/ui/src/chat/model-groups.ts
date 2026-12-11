import { compareModelVersions, type ModelOption } from "@amo-studio/protocol";

export interface ComposerModelGroup { profileId: string; label: string; models: readonly ModelOption[]; loading?: boolean; disabledReason?: string; /** How many of its models 显示模型 leaves out (for the empty-group note). */ hiddenCount?: number }

/**
 * 设置 → 模型 → 显示模型 (2026-12-01): drops the models the person hid on each profile. The one the session or the
 * draft runs on stays (its label would otherwise name a model the list does not show). `hidden` counts what went.
 */
export function visibleModelGroups(
  groups: readonly ComposerModelGroup[],
  hidden: Readonly<Record<string, readonly string[]>> | undefined,
  keep?: { profileId: string; model?: string | null },
): { groups: ComposerModelGroup[]; hidden: number } {
  if (!hidden) return { groups: [...groups], hidden: 0 };
  let count = 0;
  const out = groups.map((g) => {
    const off = hidden[g.profileId];
    if (!off?.length) return g;
    let inGroup = 0;
    const models = g.models.filter((m) => {
      if (!off.includes(m.id)) return true;
      if (keep?.profileId === g.profileId && keep.model === m.id) return true;
      count += 1;
      inGroup += 1;
      return false;
    });
    if (!inGroup) return g;
    return { ...g, models, hiddenCount: (g.hiddenCount ?? 0) + inGroup };
  });
  return { groups: out, hidden: count };
}

function rank(group: ComposerModelGroup, model?: ModelOption): number {
  if (/^gorilla(?:[-/]|$)/i.test(model?.id ?? "") || /\bgorilla\b/i.test(group.label)) return 2;
  if (group.profileId === "codex-default" && (!model || !model.id.includes("/") || model.id.startsWith("openai/"))) return 0;
  if (group.profileId === "claude-subscription" || group.profileId === "cage-claude") return 1;
  return 3;
}

/** A single Codex catalog can contain both first-party and proxied rows. Keep the original profile and model for every pick. */
export function orderedModelGroups(groups: readonly ComposerModelGroup[]) {
  return groups.flatMap(group => {
    const buckets = new Map<number, ModelOption[]>();
    for (const model of group.models) {
      const priority = rank(group, model);
      const bucket = buckets.get(priority);
      if (bucket) bucket.push(model);
      else buckets.set(priority, [model]);
    }
    if (!buckets.size) buckets.set(rank(group), []);
    return [...buckets].map(([priority, models]) => ({
      ...group, priority, models: models.sort(compareModelVersions),
      label: priority === 2 && !/\bgorilla\b/i.test(group.label) ? (group.label ? `Gorilla · ${group.label}` : "Gorilla") : group.label,
    }));
  }).sort((a, b) => a.priority - b.priority);
}
