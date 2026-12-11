import { expect, test } from "@playwright/test";
import { CARBON_NEON_ORCHESTRATOR, orchestratorDefaults } from "@amo-studio/protocol";
import type { ModelProfile, ProfileChoices, Session, SessionItem, StateSnapshot, StudioSettings, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";
import { openTaskMenu } from "../support/task-menu.js";

test("Orchestrator picks both models and their offered effort levels, and applies new-chat defaults", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const profileId = "gemini-antigravity";
    const carbonPreset = "gemini-pro-orchestrator";
    const gemini: ModelProfile = { id: profileId, label: "Gemini", runtime: "gemini", model: null, provider: null };
    const choices: ProfileChoices = {
      profileId, source: "cli", geminiPlanning: true, defaultPermission: "default",
      permissions: [{ id: "default", label: "逐条询问", description: "" }],
      models: [
        { id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "high", "xhigh"], isDefault: true },
        { id: "gemini-4-carbon", label: "Gemini 4 Carbon", efforts: ["medium", "high"] },
        { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", efforts: ["low", "high"] },
        { id: carbonPreset, label: "Orchestrator (Carbon)", efforts: [], orchestrator: orchestratorDefaults(carbonPreset) },
        { id: CARBON_NEON_ORCHESTRATOR, label: "Orchestrator (Carbon+Neon)", efforts: [], orchestrator: orchestratorDefaults(CARBON_NEON_ORCHESTRATOR) },
      ],
    };
    await page.route("**/api/state", async (route) => {
      const response = await route.fetch();
      const state = await response.json() as StateSnapshot;
      await route.fulfill({ response, json: { ...state, profiles: [...state.profiles.filter((p) => p.id !== profileId), gemini] } });
    });
    await page.route(`**/api/profiles/${profileId}/choices`, (route) => route.fulfill({ json: choices }));
    await page.route(/\/api\/mcp\/offer\?profile=gemini-antigravity(?:&|$)/, (route) => route.fulfill({ json: { entries: [], perSession: true } }));
    await page.reload();

    const settings = page.getByRole("dialog", { name: "设置" });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await settings.getByRole("tab", { name: "模型", exact: true }).click();
    await settings.getByRole("button", { name: "新建聊天默认值", exact: true }).click();
    const defaults = settings.getByRole("region", { name: "新建聊天默认值" });
    await defaults.getByLabel("默认型号").selectOption(carbonPreset);
    await defaults.getByLabel("规划推理等级").selectOption("medium");
    await defaults.getByLabel("执行模型").selectOption("gemini-4-neon");
    await defaults.getByLabel("执行推理等级").selectOption("xhigh");
    await defaults.getByRole("button", { name: "保存配置" }).click();
    await settings.getByRole("button", { name: "关闭设置" }).click();
    await page.reload();
    await page.getByTestId("nav-new-chat").click();
    const model = page.getByTestId("switch-model");
    await expect(model).toContainText("Orchestrator (Carbon)");
    await model.click();
    const menu = page.getByTestId("model-effort-popover");
    await expect(menu.getByLabel("规划推理等级")).toHaveValue("medium");
    await expect(menu.getByLabel("执行模型")).toHaveValue("gemini-4-neon");
    await expect(menu.getByLabel("执行推理等级")).toHaveValue("xhigh");
    await screenshot(studio.app, "studio", "orchestrator-models", page);
    await menu.getByLabel("执行推理等级").selectOption("low");
    await menu.getByRole("button", { name: "保存配置" }).click();

    await page.route("**/api/tasks", (route) => route.fulfill({ status: 400, json: { error: { code: "bad_request", message: "测试已截获请求" } } }));
    await page.getByRole("textbox", { name: "第一句话" }).fill("验证 Orchestrator 配置");
    const request = page.waitForRequest((req) => req.method() === "POST" && new URL(req.url()).pathname === "/api/tasks");
    await page.getByTestId("draft-start").click();
    expect((await request).postDataJSON().firstSession.options).toMatchObject({
      model: carbonPreset, orchestrator: { planner: { model: "gemini-4-carbon", effort: "medium" }, executor: { model: "gemini-4-neon", effort: "low" } },
    });
    await model.click({ button: "right" });
    await page.getByRole("option", { name: "Orchestrator (Carbon+Neon)", exact: true }).click();
    await model.click();
    await expect(menu.getByLabel("规划模型")).toHaveValue("gemini-4-carbon");
    await expect(menu.getByLabel("执行模型")).toHaveValue("gemini-4-neon");
    await expect(menu.getByLabel("执行推理等级")).toHaveValue("high");
  } finally { await studio.close(); }
});

test("new chats use the Neon defaults and remember separate defaults for each channel", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const gemini: ModelProfile = { id: "gemini-antigravity", label: "Gemini", runtime: "gemini", model: null, provider: null };
    const choices: ProfileChoices = {
      profileId: gemini.id, source: "cli", geminiPlanning: true, defaultPermission: "default",
      models: [{ id: "gemini-4-carbon", label: "Gemini 4 Carbon", efforts: ["medium", "high"], isDefault: true },
        { id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["medium", "high"] }],
      permissions: [{ id: "default", label: "逐条询问", description: "" }, { id: "yolo", label: "完全访问", description: "" }],
    };
    const withGemini = (profiles: ModelProfile[]) => [...profiles.filter((p) => p.id !== gemini.id), gemini];
    await page.route("**/api/state", async (route) => {
      const response = await route.fetch();
      const state = await response.json() as StateSnapshot;
      await route.fulfill({ response, json: { ...state, profiles: withGemini(state.profiles) } });
    });
    await page.route(`**/api/profiles/${gemini.id}/choices`, (route) => route.fulfill({ json: choices }));
    await page.reload();

    const newChat = page.getByTestId("nav-new-chat");
    const model = page.getByTestId("switch-model");
    const permission = page.getByTestId("switch-permission");
    await newChat.click();
    await expect(model).toContainText("Gemini 4 Neon");
    await expect(page.getByTestId("effort-label")).toHaveText("高");
    await expect(permission).toHaveText("完全访问");
    await expect(page.getByRole("button", { name: "切换模式：Fast" })).toBeVisible();

    const settings = page.getByRole("dialog", { name: "设置" });
    async function openDefaults() {
      await page.getByRole("button", { name: "设置", exact: true }).click();
      await settings.getByRole("tab", { name: "模型", exact: true }).click();
      await settings.getByRole("button", { name: "新建聊天默认值", exact: true }).click();
      return settings.getByRole("region", { name: "新建聊天默认值" });
    }
    let defaults = await openDefaults();
    await defaults.getByLabel("默认型号").selectOption("gemini-4-carbon");
    await defaults.getByLabel("默认思考深度").selectOption("medium");
    await defaults.getByLabel("默认权限").selectOption("default");
    await defaults.getByLabel("默认执行模式").selectOption("plan");
    await defaults.getByLabel("配置渠道").selectOption("claude-mock");
    await defaults.getByLabel("默认型号").selectOption("mock-claude-b");
    await defaults.getByLabel("新聊天默认渠道").selectOption("codex-mock");
    await defaults.getByLabel("默认执行模式").selectOption("plan");
    await settings.getByRole("button", { name: "关闭设置" }).click();
    await page.reload();
    await newChat.click();
    await expect(model).toContainText("Mock Model");
    await expect(page.getByRole("button", { name: "切换模式：计划模式" })).toBeVisible();
    // Change only this chat. Opening another one should return to the chosen default channel.
    await model.click({ button: "right" });
    await page.getByRole("option", { name: "Gemini 4 Carbon", exact: true }).click();
    await expect(page.getByRole("button", { name: "切换模式：Planning" })).toBeVisible();
    await expect(page.getByTestId("effort-label")).toHaveText("中");
    await newChat.click();
    await expect(model).toContainText("Mock Model");

    defaults = await openDefaults();
    await defaults.getByLabel("新聊天默认渠道").selectOption("claude-mock");
    await settings.getByRole("button", { name: "关闭设置" }).click();
    await newChat.click();
    await expect(model).toContainText("mock-claude-b");
    await page.getByRole("textbox", { name: "第一句话" }).fill("验证新会话默认型号");
    const sent = page.waitForRequest((req) => req.method() === "POST" && new URL(req.url()).pathname === "/api/tasks");
    await page.getByTestId("draft-start").click();
    expect((await sent).postDataJSON().firstSession).toMatchObject({ profileId: "claude-mock", options: { model: "mock-claude-b" } });
    await expect(page.getByTestId("task-title")).toHaveText("验证新会话默认型号");
    await page.keyboard.press("Control+n");
    const quick = page.getByRole("dialog", { name: "快速新聊天" });
    await expect(quick.locator('[data-testid="model-tile"][aria-pressed="true"]')).toContainText("mock-claude-b");
    await quick.getByRole("textbox").press("Escape");
    await openTaskMenu(page);
    await page.getByTestId("new-session-toggle").click();
    await expect(page.getByTestId("new-session-dialog").locator('[data-testid="model-tile"][aria-pressed="true"]')).toContainText("mock-claude-b");
  } finally { await studio.close(); }
});

test("Gemini Planning shows auto approval and choosing full access preserves the workflow", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("gemini-planning") });
    const created = await studio.api<{ session: Session }>("POST", "/api/tasks", { title: "Gemini 权限和模式", workspaceId: ws.id, firstSession: { profileId: "claude-mock" } });
    const profileId = "gemini-antigravity";
    const session = { ...created.session, runtime: "gemini" as const, profileId, options: { model: "gemini-fixture", permission: "default", plan: true } };
    const choices: ProfileChoices = {
      profileId, source: "cli", geminiPlanning: true, defaultPermission: "default",
      models: [{ id: "gemini-fixture", label: "Gemini 测试模型", efforts: [] }],
      permissions: [{ id: "default", label: "逐条询问", description: "" }, { id: "yolo", label: "完全访问", description: "工具和终端命令自动批准" }],
    };
    await page.route("**/api/state", async (route) => {
      const response = await route.fetch();
      const state = await response.json() as StateSnapshot;
      await route.fulfill({ response, json: { ...state, sessions: state.sessions.map((s) => s.id === session.id ? session : s), profiles: [...state.profiles, { id: profileId, label: "Gemini", runtime: "gemini", model: null, provider: null }] } });
    });
    await page.route(`**/api/profiles/${profileId}/choices`, (route) => route.fulfill({ json: choices }));
    await page.route(`**/api/sessions/${session.id}/options`, (route) => route.fulfill({ json: { ...session, options: { ...session.options, permission: "yolo" } } }));
    await page.reload();
    await page.getByTestId("task-card").filter({ hasText: "Gemini 权限和模式" }).click();
    await expect(page.getByRole("button", { name: "切换模式：Planning" })).toBeVisible();
    const permission = page.getByTestId("switch-permission");
    await expect(permission).toHaveText("自动批准");
    await permission.click();
    const patch = page.waitForRequest((request) => request.method() === "PATCH" && request.url().endsWith(`/api/sessions/${session.id}/options`));
    await page.getByRole("dialog", { name: "权限", exact: true }).getByRole("button", { name: /完全访问/ }).click();
    const options = (await patch).postDataJSON();
    expect(options).toMatchObject({ permission: "yolo" });
    expect(options).not.toHaveProperty("plan");
    await expect(page.getByRole("button", { name: "切换模式：Planning" })).toBeVisible();
  } finally { await studio.close(); }
});

test("model picker opens display settings and remembers the user's choices", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("visibility") });
    await studio.api("POST", "/api/tasks", { title: "模型显示设置", workspaceId: ws.id, firstSession: { profileId: "claude-mock", text: "hello" } });
    await page.getByTestId("task-card").first().click();
    await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: hello", { timeout: 30000 });
    const showList = () => page.getByTestId("switch-model").click({ button: "right" });
    const option = page.getByRole("option", { name: "Mock Model", exact: true });
    await showList();
    await expect(option).toBeVisible();
    await page.getByRole("button", { name: "管理显示的模型", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    const toggle = settings.getByRole("checkbox", { name: "Mock Model", exact: true });
    await expect(settings.getByTestId("models-nav-visible")).toHaveAttribute("aria-current", "page");
    await expect(toggle).toBeChecked();
    await toggle.uncheck();
    await expect.poll(async () => (await studio.api<StudioSettings>("GET", "/api/settings")).hiddenModels?.["codex-mock"]).toEqual(["mock-model"]);
    await screenshot(app, "settings", "visible-models", page);
    await settings.getByRole("button", { name: "关闭设置" }).click();
    await showList();
    await expect(option).toHaveCount(0);
    await screenshot(app, "settings", "model-picker-manage", page);
    await page.getByRole("button", { name: "管理显示的模型", exact: true }).click();
    await expect(toggle).not.toBeChecked();
    await toggle.check();
    await expect.poll(async () => (await studio.api<StudioSettings>("GET", "/api/settings")).hiddenModels?.["codex-mock"] ?? []).toEqual([]);
    await settings.getByRole("button", { name: "关闭设置" }).click();
    await showList();
    await expect(option).toBeVisible();
  } finally { await studio.close(); }
});

test("Fast is visible with honest quota information and the shell uses chat/Focus labels without history arrows", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("project") });
    await studio.api("POST", "/api/tasks", { title: "Fast 提示", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "hello", options: { fast: true } } });
    await page.getByTestId("task-card").first().click();
    await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: hello", { timeout: 30000 });
    await expect(page.getByTestId("fast-active")).toBeVisible();
    await page.getByTestId("switch-model").click();
    await expect(page.getByTestId("fast-usage-hint")).toContainText("Fast 用量提示");
    await expect(page.getByTestId("fast-usage-hint")).toContainText("未提供独立");
    await screenshot(app, "studio", "fast-quota-hint", page);
    await page.keyboard.press("Escape");
    await page.getByTestId("fast-active").click();
    await expect(page.getByTestId("fast-active")).toHaveCount(0);
    await expect(page.getByTestId("scope-all")).toContainText("全部聊天");
    await expect(page.getByRole("combobox", { name: "搜索聊天记录", exact: true })).toBeVisible();
    await page.getByTestId("session-more").click();
    await expect(page.getByRole("menuitemcheckbox", { name: "在 Focus 中置顶", exact: true })).toBeVisible();
    await expect(page.getByTestId("nav-back")).toHaveCount(0);
    await expect(page.getByTestId("nav-forward")).toHaveCount(0);
  } finally { await studio.close(); }
});

test("a finished Claude chat can switch to Codex in-place, carry its WorkStudio text and draft, and stay in the same session across board navigation", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("cross-channel") });
    const original = await studio.api<{ session: Session }>("POST", "/api/tasks", { title: "跨渠道接续", workspaceId: ws.id, firstSession: { profileId: "claude-mock", text: "Remember the orange robot." } });
    await page.getByTestId("task-card").first().click();
    await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: Remember the orange robot.", { timeout: 30000 });
    const before = await studio.api<SessionItem[]>("GET", `/api/sessions/${original.session.id}/items`);
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    await input.fill("Continue with the robot.");
    await page.getByTestId("switch-model").click();
    await page.getByRole("button", { name: "选择模型", exact: true }).click();
    await expect(page.getByRole("option", { name: "Mock Model", exact: true })).toBeVisible();
    await screenshot(app, "studio", "all-channel-models", page);
    await page.getByRole("option", { name: "Mock Model", exact: true }).click();
    await expect(page.getByTestId("switch-model")).toContainText("Mock Model");
    await expect(input).toHaveValue("Continue with the robot.");
    expect(studio.mock!.requests).toHaveLength(0);
    const state = await studio.api<StateSnapshot>("GET", "/api/state");
    expect(state.tasks).toHaveLength(1);
    expect(state.sessions).toHaveLength(1);
    const next = state.sessions[0]!;
    expect(next).toMatchObject({ id: original.session.id, runtime: "codex", profileId: "codex-mock", taskId: original.session.taskId });
    await input.press("Enter");
    await expect(page.getByTestId("msg-user").last()).toContainText("Continue with the robot.");
    await expect(page.getByTestId("carried-context")).toContainText("已携带此前聊天文本");
    await expect.poll(() => studio.mock!.requests.some((r) => r.lastUserText.includes("Continue with the robot.") && r.lastUserText.includes("Remember the orange robot."))).toBe(true);
    const after = await studio.api<SessionItem[]>("GET", `/api/sessions/${original.session.id}/items`);
    for (const item of before.filter((i) => i.type === "user" || i.type === "agent")) expect(after).toContainEqual(item);
    await page.getByTestId("back").click();
    await page.getByTestId("task-card").first().click();
    await expect(page.getByTestId("switch-model")).toContainText("Mock Model");
    await expect(page.getByTestId("msg-user").last()).toContainText("Continue with the robot.");
    await screenshot(app, "studio", "continued-chat-context", page);
  } finally { await studio.close(); }
});
