import { describe, expect, it } from "vitest";
import { capabilitiesOf, RUNTIME_CAPABILITIES, type RuntimeCapabilities } from "./runtime-capabilities.js";
import type { SessionRuntime } from "./entities.js";

// 各模型能做什么 (R4-35): written out a second time on purpose. A changed cell changes what the person can click on that
// runtime, so it has to be changed here too.
const ROWS: Array<[keyof RuntimeCapabilities, codex: unknown, claude: unknown, dsh: unknown, agy: unknown, gemini: unknown, cage: unknown, remote: unknown]> = [
  ["noFork", null, null, "DeepSeek 会话不能分支：DSH 不支持", "Gemini 会话不能分支：Antigravity 不支持", "Gemini CLI 会话暂不支持分支", "安全隔离限制：Cage 会话不支持分支", null],
  ["forkNeedsPoint", false, true, false, false, false, false, false],
  ["whileRunning", "steer", "step", "turn", "turn", "turn", "turn", null],
  ["withdraw", false, true, true, true, false, false, true],
  ["subagentsTalk", true, false, false, false, false, false, true],
  ["terminal", "shared", "handoff", null, null, null, null, null],
  ["compact", true, true, false, false, false, false, false],
  ["fast", true, true, false, false, false, false, false],
  ["resumeOutside", false, true, false, false, false, false, false],
];
const ORDER: SessionRuntime[] = ["codex", "claude", "dsh", "agy", "gemini", "cage", "remote"];

describe("各模型能做什么 (R4-35)", () => {
  it.each(ROWS)("%s", (key, ...cells) => {
    expect(ORDER.map((r) => capabilitiesOf(r)[key])).toEqual(cells);
  });

  it("the rows above are all there is", () => {
    expect(Object.keys(RUNTIME_CAPABILITIES).sort()).toEqual([...ORDER].sort());
    for (const r of ORDER) expect(Object.keys(RUNTIME_CAPABILITIES[r]).sort()).toEqual(ROWS.map(([key]) => key).sort());
  });

  it("a runtime this version does not know, or none: as a copy's", () => {
    expect(capabilitiesOf(undefined)).toBe(RUNTIME_CAPABILITIES.remote);
    expect(capabilitiesOf("later" as SessionRuntime)).toBe(RUNTIME_CAPABILITIES.remote);
  });
});
