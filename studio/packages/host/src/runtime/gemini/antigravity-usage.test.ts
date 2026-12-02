import { describe, expect, it } from "vitest";
import { parseAntigravityUsage, readAntigravityUsage } from "./antigravity-usage.js";

describe("Antigravity account quota", () => {
  const at = new Date("2026-12-02T08:00:00Z");
  const reset = "2026-12-03T18:00:00Z";
  const group = (name: string, buckets: object[]) => ({ name, buckets });

  it("uses the Google account windows, including an exhausted quota, and excludes other providers", () => {
    const quota = parseAntigravityUsage(JSON.stringify({ command: { data: { groups: [
      group("Claude and GPT Models", [{ window: "daily", remaining_fraction: 0.1 }]),
      group("Gemini Models", [
        { window: "7d", remaining_fraction: 0, reset_time: reset },
        { window: "5-hour", remaining_fraction: 0.75 },
      ]),
    ] } } }), at);
    expect(quota.windows).toEqual([
      { label: "每周额度", usedPercent: 100, resetsAt: new Date(reset).toISOString() },
      { label: "5 小时额度", usedPercent: 25, resetsAt: null },
    ]);
    expect(quota.note).toBe("Google 未提供每日额度。");
    expect(quota.updatedAt).toBe(at.toISOString());
  });

  it("keeps distinct Gemini groups and does not fabricate limits or reset times", () => {
    const quota = parseAntigravityUsage(JSON.stringify({ groups: [
      group("Gemini Pro", [{ window: "24h", remaining_fraction: 1 }, { window: "weekly", disabled: true, remaining_fraction: 1 }]),
      group("Gemini Flash", [{ window: "Daily", reset_time: "tomorrow" }, { window: "weekly", remaining_fraction: 0.9 }]),
    ] }), at);
    expect(quota.windows).toEqual([
      { label: "每日额度 · Gemini Pro", usedPercent: 0, resetsAt: null },
      { label: "每日额度 · Gemini Flash", usedPercent: null, resetsAt: null },
      { label: "每周额度", usedPercent: 10, resetsAt: null },
    ]);
    expect(quota.note).toBeNull();
    expect(parseAntigravityUsage(JSON.stringify({ usage: { total_tokens: 30 } }), at).updatedAt).toBeNull();
  });

  it("reports the CLI's geographic restriction without relaying its raw output", async () => {
    const result = await readAntigravityUsage({
      command: process.execPath, antigravity: true,
      args: ["-e", "console.error('private@example.com: Antigravity is not currently available in your location'); process.exit(1)", "--"],
    });
    expect(result).toMatchObject({ windows: [], updatedAt: null, note: "Google 当前不在此地区提供 Antigravity，无法读取每日或每周额度。" });
  });
});
