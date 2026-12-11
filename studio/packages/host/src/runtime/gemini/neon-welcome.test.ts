import { describe, expect, it } from "vitest";
import { parseWelcomeTip } from "./neon-welcome.js";

const sample = (permission_mode: string, response: string, steps: unknown[] = [], model = "gemini-4-neon") => [
  { event: "init", init: { model, permission_mode } },
  ...steps.map(step_update => ({ event: "step_update", step_update })),
  { event: "result", result: { status: "SUCCESS", response } },
].map(line => JSON.stringify(line)).join("\n");

describe("NEON welcome tip", () => {
  it("keeps only one short line from the requested model with strict permissions", () => {
    const tip = "先活动五分钟，再打开今天的待办。";
    expect(parseWelcomeTip(sample("strict", tip))).toBe(tip);
    expect(parseWelcomeTip(sample("always-proceed", tip))).toBeNull();
    expect(parseWelcomeTip(sample("strict", tip, [], "gemini-4-flash"))).toBeNull();
    expect(parseWelcomeTip(sample("strict", `${tip}\n详细解释：先看这条。`))).toBeNull();
    expect(parseWelcomeTip(sample("strict", tip, [{ step_type: "tool", tool_name: "run_command" }]))).toBeNull();
    expect(parseWelcomeTip("unavailable")).toBeNull();
  });
});
