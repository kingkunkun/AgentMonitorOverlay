import { GEMINI_TERMINAL_READERS } from "@amo-studio/protocol";
import { expect, it } from "vitest";
import { autoApproveGeminiTerminal, isAllowlistedGeminiCommand } from "./terminal-policy.js";

const search = String.raw`Get-ChildItem -Path "UnityProject\Assets\HotFix" -Recurse -Filter "*.cs" | Select-String -Pattern "MainHomeH5Overlay|MainHomeH5Data" | ForEach-Object { "$($_.Path.Replace((Get-Location).Path + '\','')):$($_.LineNumber):$($_.Line.Trim())" }`;
const readers = GEMINI_TERMINAL_READERS;

it("auto-approves the read-only search pipeline only if both readers are allowlisted", () => {
  expect(isAllowlistedGeminiCommand(search, readers)).toBe(true);
  expect(isAllowlistedGeminiCommand(search, ["Get-ChildItem"])).toBe(false);
  expect(autoApproveGeminiTerminal({ mode: "read-only", allowlist: [...readers] }, { CommandLine: search }, true)).toBe(true);
  expect(autoApproveGeminiTerminal({ mode: "read-only", allowlist: [...readers] }, { title: search }, false)).toBe(false);
});

it.each([
  "Remove-Item anything",
  "Get-ChildItem | Remove-Item",
  "Get-ChildItem ; winget install anything",
  'Get-ChildItem -Path "$(Remove-Item anything)"',
  'Get-ChildItem -Path "x” | Remove-Item "',
  "Get-ChildItem | Select-String -Pattern x | ForEach-Object { Remove-Item $_ }",
  "Get-ChildItem -Path Registry::Dangerous",
  String.raw`Get-ChildItem -Path \\remote\share`,
  "Get-ChildItem -OutVariable auto",
])("does not auto-approve %s", (command) => {
  expect(isAllowlistedGeminiCommand(command, readers)).toBe(false);
});

it("Turbo approves terminal operations in Fast but does not grant them in Planning", () => {
  expect(autoApproveGeminiTerminal({ mode: "always", allowlist: [] }, {}, false)).toBe(true);
  expect(autoApproveGeminiTerminal({ mode: "always", allowlist: [] }, {}, true)).toBe(false);
  expect(autoApproveGeminiTerminal({ mode: "ask", allowlist: [...readers] }, { command: search }, false)).toBe(false);
});
