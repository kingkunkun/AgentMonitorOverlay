import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { removeTempDir } from "@amo-studio/testkit";
import { programLaunch } from "../support/packed.js";
import { screenshot, studioRoot } from "../support/studio.js";

// AMO 便签 as a program of its own (2026-10-23): its window in the final look, its keys, its files in its home, its
// settings window, and only one running at a time.

const MAIN = join(studioRoot, "packages", "notes", "dist", "main.js");
const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");

/** The environment without anything a developer's shell or a Studio session put there. */
function cleanEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(CLAUDE|ANTHROPIC_|AMO_)/.test(k)) env[k] = v;
  // AMO_HOME too (2026-11-01, 待办): never the person's real login, device or programs.
  return { ...env, AMO_NOTES_TEST: "1", AMO_NOTES_HOME: home, AMO_HOME: join(home, "amo-home") };
}

let app: ElectronApplication | undefined;
let home = "";

test.afterEach(async () => {
  await app?.close();
  app = undefined;
  if (home) removeTempDir(home);
});

async function launch(studioTheme?: "dark"): Promise<{ app: ElectronApplication; pad: Page }> {
  home = mkdtempSync(join(tmpdir(), "amo-notes-e2e-"));
  const env = cleanEnv(home);
  if (studioTheme) {
    const studio = join(home, "studio");
    mkdirSync(studio);
    writeFileSync(join(studio, "running.json"), JSON.stringify({ pid: process.pid, dataDir: studio }));
    writeFileSync(join(studio, "shell-prefs.json"), JSON.stringify({ relayTheme: studioTheme }));
    env.AMO_STUDIO_HOME = studio;
  }
  app = await _electron.launch({ ...programLaunch("notes", MAIN), env });
  // The 便签启动中 bar comes first; the 便签 window is the one at #scratchpad.
  const pad = await windowAt(app, "#scratchpad");
  await expect(pad.locator(".pad-root")).toBeVisible();
  return { app, pad };
}

/** The program's window whose address ends with `hash`, once it exists. */
async function windowAt(a: ElectronApplication, hash: string): Promise<Page> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const w = a.windows().find((p) => p.url().endsWith(hash));
    if (w) return w;
    if (Date.now() > deadline) throw new Error(`no window at ${hash}`);
    await a.waitForEvent("window", { timeout: 2000 }).catch(() => undefined);
  }
}
const running = () => JSON.parse(readFileSync(join(home, "running.json"), "utf8")) as { url: string; token: string; pid: number };
const copied = (a: ElectronApplication) => a.evaluate(() => (globalThis as { __notesCopied?: string[] }).__notesCopied?.at(-1) ?? null);
/** How many pictures the last 复制 put on the clipboard with the text (2026-10-30). */
const copiedImages = (a: ElectronApplication) => a.evaluate(() => (globalThis as { __notesCopiedImages?: number[] }).__notesCopiedImages?.at(-1) ?? null);
const padVisible = (a: ElectronApplication) => a.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("#scratchpad"))!.isVisible());

/** Pastes a small drawn PNG into the page, the way a screenshot from the clipboard arrives. */
async function pasteImage(pad: Page, label: string) {
  await pad.getByRole("textbox", { name: "记录内容" }).evaluate(async (el, text) => {
    const canvas = document.createElement("canvas");
    canvas.width = 160;
    canvas.height = 100;
    const g = canvas.getContext("2d")!;
    g.fillStyle = "#e4d6b8";
    g.fillRect(0, 0, 160, 100);
    g.fillStyle = "#22201c";
    g.font = "20px sans-serif";
    g.fillText(text, 16, 56);
    const blob = await new Promise<Blob>((r) => canvas.toBlob((b) => r(b!), "image/png"));
    const data = new DataTransfer();
    data.items.add(new File([blob], "shot.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, label);
}
async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const { url, token } = running();
  const res = await fetch(`${url}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return (await res.json()) as T;
}

async function addRecord(pad: Page, content: string) {
  await pad.getByRole("button", { name: /新增记录/ }).click();
  await pad.getByRole("textbox", { name: "记录内容" }).fill(content);
  await pad.getByRole("button", { name: "保存", exact: true }).click();
  await expect(pad.getByRole("list", { name: "记录列表" })).toContainText(content.split("\n")[0]!);
}

test("records are listed newest first and can be selected, cancelled and removed together", async () => {
  const { app, pad } = await launch();
  await expect(pad.getByText("还没有记录")).toBeVisible();
  await addRecord(pad, "回复要点：\n- 掉落表按权重\n- 周五发版");
  await addRecord(pad, "上午跟进");
  await addRecord(pad, "下午更新");
  const rows = pad.getByRole("list", { name: "记录列表" }).getByRole("listitem");
  await expect(rows.nth(0)).toContainText("下午更新");
  await expect(rows.nth(1)).toContainText("上午跟进");
  await expect(rows.nth(2)).toContainText("回复要点");
  await expect(rows.nth(0).locator("time")).toHaveAttribute("datetime", /^\d{4}-/);
  await screenshot(app, "notes", "N-record-list", pad, "scratchpad");

  await pad.getByRole("button", { name: "多选", exact: true }).click();
  await pad.getByRole("checkbox", { name: "选择 下午更新" }).check();
  await pad.getByRole("button", { name: "取消多选" }).click();
  await expect(pad.getByRole("checkbox")).toHaveCount(0);
  await expect(rows).toHaveCount(3);
  await pad.getByRole("button", { name: "多选", exact: true }).click();
  await expect(pad.getByRole("checkbox", { name: "选择 下午更新" })).not.toBeChecked();
  await pad.getByRole("checkbox", { name: "选择 下午更新" }).check();
  await pad.getByRole("checkbox", { name: "选择 上午跟进" }).check();
  await pad.getByRole("button", { name: "移除所选" }).click();
  await pad.getByRole("button", { name: "确认移除" }).click();
  await expect(rows).toHaveCount(1);
  await pad.reload();
  await expect(rows).toHaveCount(1);
  await rows.first().getByRole("button").click();

  await pad.getByLabel("记录内容").press("Control+Enter");
  await expect.poll(() => copied(app)).toBe("回复要点：\r\n- 掉落表按权重\r\n- 周五发版");
  await expect.poll(() => padVisible(app)).toBe(false);
  await app.evaluate(() => (globalThis as { __notesToggle?: () => void }).__notesToggle?.());
  await expect.poll(() => padVisible(app)).toBe(true);
  expect(await app.evaluate(() => (globalThis as { __notesShortcut?: string }).__notesShortcut)).toBe("Ctrl+Shift+F12");
  await api("PATCH", "/api/notes/settings", { uiScale: 1.1 });
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("#scratchpad"))!.webContents.getZoomFactor())).toBeCloseTo(1.1);
});

test("starting shows 便签启动中 until the window is ready; the tray menu is AMO's, and opens the settings", async () => {
  const { app } = await launch();
  // The bar was shown while it started, and is gone now the window is there.
  expect(await app.evaluate(() => (globalThis as { __notesSplashes?: number }).__notesSplashes)).toBe(1);
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.webContents.getURL().startsWith("data:")).length)).toBe(0);
  // Shown again: at once, no bar.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("#scratchpad"))!.hide());
  await app.evaluate(() => (globalThis as { __notesToggle?: () => void }).__notesToggle?.());
  await expect.poll(() => padVisible(app)).toBe(true);
  expect(await app.evaluate(() => (globalThis as { __notesSplashes?: number }).__notesSplashes)).toBe(1);

  // The tray menu: its own small window in AMO's look, with the shortcut beside 显示记录.
  await app.evaluate(() => (globalThis as { __notesTrayMenu?: () => void }).__notesTrayMenu?.());
  const menu = await windowAt(app, "#notes-tray-menu");
  await expect(menu.getByRole("menuitem", { name: /显示记录/ })).toContainText("Ctrl+Shift+F12");
  await screenshot(app, "notes", "N5-tray-menu", menu, "main");
  const opened = app.waitForEvent("window");
  await menu.getByRole("menuitem", { name: "设置…" }).click();
  const settings = await opened;
  expect(settings.url()).toContain("#notes-settings");
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("#notes-tray-menu"))!.isVisible())).toBe(false);
});

test("one at a time: starting it again shows the running one and the second ends", async () => {
  const { app } = await launch();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("#scratchpad"))!.hide());
  const { executablePath, args } = programLaunch("notes", MAIN);
  const second = spawn(executablePath, args, { env: cleanEnv(home), stdio: "ignore", windowsHide: true });
  const code = await new Promise<number | null>((done) => second.on("exit", done));
  expect(code).toBe(0);
  await expect.poll(() => padVisible(app)).toBe(true);
  // Still the first one's server.
  expect(running().pid).toBe(await app.evaluate(() => process.pid));
});

test("the settings window: shortcut, start with Windows, the work folder, its size and cache", async () => {
  const { app, pad } = await launch();
  await addRecord(pad, "有一张图");
  // An image a page no longer holds is cache.
  const img = await fetch(`${running().url}/api/attachments?type=image/png&name=a.png`, { method: "POST", headers: { authorization: `Bearer ${running().token}`, "content-type": "image/png" }, body: PNG }).then((r) => r.json() as Promise<{ id: string }>);
  await api("PUT", "/api/scratchpad/pages/2", { attachments: [img.id] });
  await api("PUT", "/api/scratchpad/pages/2", { attachments: [] });

  const opened = app.waitForEvent("window");
  await app.evaluate(() => (globalThis as { __notesOpenSettings?: () => void }).__notesOpenSettings?.());
  const settings = await opened;
  await expect(settings.getByTestId("ns-folder")).toHaveText(join(home, "data"));
  await expect(settings.getByTestId("ns-cache")).not.toHaveText("0 B");
  await expect(settings.getByTestId("ns-shortcut-status")).toContainText("已生效：Ctrl + Shift + F12");
  await screenshot(app, "notes", "N3-settings", settings, "main");

  // A new shortcut, pressed in the field.
  await settings.getByTestId("ns-shortcut").focus();
  await settings.getByTestId("ns-shortcut").press("Control+Alt+KeyN");
  await expect(settings.getByTestId("ns-shortcut-status")).toContainText("已生效：Ctrl + Alt + N");
  expect(await app.evaluate(() => (globalThis as { __notesShortcut?: string }).__notesShortcut)).toBe("Ctrl+Alt+N");
  // 界面大小 is set here, for the 便签 alone.
  await settings.getByTestId("ns-scale-1.25").click();
  await expect(settings.getByTestId("ns-scale-1.25")).toHaveAttribute("aria-checked", "true");
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("#scratchpad"))!.webContents.getZoomFactor())).toBeCloseTo(1.25);
  await settings.getByTestId("ns-scale-1").click();
  await expect(settings.getByTestId("ns-scale-1")).toHaveAttribute("aria-checked", "true");

  // 主题 (2026-10-29): its own, 浅色 unless chosen; 深色 turns the system colours of its windows dark (Playwright's
  // pretend-light system switched off, so the pages see the one 便签 sets).
  await expect(settings.getByTestId("ns-theme-light")).toHaveAttribute("aria-checked", "true");
  await settings.emulateMedia({ colorScheme: null });
  const settingsBg = () => settings.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const lightBg = await settingsBg();
  await settings.getByTestId("ns-theme-dark").click();
  await expect.poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe("dark");
  await expect.poll(settingsBg).not.toBe(lightBg);
  expect(JSON.parse(readFileSync(join(home, "settings.json"), "utf8"))).toMatchObject({ theme: "dark" });
  await screenshot(app, "notes", "N3-settings-dark", settings, "main");
  await settings.getByTestId("ns-theme-light").click();
  await expect.poll(settingsBg).toBe(lightBg);

  // The box shows what the 便签 program saved, so it turns on once its answer is back (check() looks at once after the click).
  await settings.getByTestId("ns-login").click();
  await expect(settings.getByTestId("ns-login")).toBeChecked();
  await expect.poll(() => app.evaluate(() => (globalThis as { __notesOpenAtLogin?: boolean }).__notesOpenAtLogin)).toBe(true);
  expect(JSON.parse(readFileSync(join(home, "settings.json"), "utf8"))).toMatchObject({ openAtLogin: true, shortcut: "Ctrl+Alt+N" });

  await settings.getByTestId("ns-clear-cache").click();
  await expect(settings.getByTestId("ns-cache")).toHaveText("0 B");
  await expect(settings.getByText(/清理了 /)).toBeVisible();

  // Moving the work folder (the picker is the system's; the route behind it here).
  const target = join(home, "elsewhere");
  mkdirSync(target);
  await api("POST", "/api/notes/folder", { path: target, move: true });
  await settings.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(settings.getByTestId("ns-folder")).toHaveText(target);
  expect(existsSync(join(target, "records.json"))).toBe(true);
  await expect(pad.getByRole("list", { name: "记录列表" })).toContainText("有一张图");
  expect(JSON.parse(readFileSync(join(home, "settings.json"), "utf8")).workFolder).toBe(target);
});

test("pages from Studio come over once, with a notice in the window until it is closed", async () => {
  const { pad } = await launch();
  const imgPath = join(home, "from-studio.png");
  writeFileSync(imgPath, PNG);
  const id = "att-22222222-2222-4222-8222-222222222222";
  const r = await api<{ pages: number; images: number }>("POST", "/api/notes/import", { pages: [{ text: "Studio 的第一页", attachments: [id] }, { text: "", attachments: [] }, { text: "", attachments: [] }], pageCount: 3, activePage: 0, images: [{ id, name: "x.png", mime: "image/png", path: imgPath }] });
  expect(r).toEqual({ pages: 1, images: 1 });
  await pad.reload();
  await pad.getByRole("button", { name: /Studio 的第一页/ }).click();
  await expect(pad.getByLabel("记录内容")).toHaveValue("Studio 的第一页");
  await expect(pad.getByTestId("pad-imported")).toContainText("已从合流工作台搬过来");
  await expect(pad.getByTestId("pad-image")).toHaveCount(1);
  await pad.getByTestId("pad-imported").getByRole("button", { name: "知道了" }).click();
  await expect(pad.getByTestId("pad-imported")).toHaveCount(0);
  await pad.reload();
  await pad.getByRole("button", { name: /Studio 的第一页/ }).click();
  await expect(pad.getByLabel("记录内容")).toHaveValue("Studio 的第一页");
  await expect(pad.getByTestId("pad-imported")).toHaveCount(0);
});

test("records preserve pasted images, copying and safe line breaks", async () => {
  const { app, pad } = await launch();
  await pad.getByRole("button", { name: /新增记录/ }).click();
  const text = pad.getByRole("textbox", { name: "记录内容" });
  await text.fill("回复要点：  \n- 掉落表按权重\n- 周五发版\n\n");

  // Pasted images join the page as thumbnails; the large view closes on Esc, not the window; × takes one off.
  await pasteImage(pad, "截图 1");
  await expect(pad.getByTestId("pad-image")).toHaveCount(1);
  await pasteImage(pad, "截图 2");
  await expect(pad.getByTestId("pad-image")).toHaveCount(2);
  await expect.poll(() => pad.getByTestId("pad-image").first().locator("img").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(160);
  await screenshot(app, "notes", "N4-images", pad, "scratchpad");
  await pad.getByRole("button", { name: "看大图 1" }).click();
  await expect(pad.getByTestId("pad-viewer")).toBeVisible();
  await pad.keyboard.press("Escape");
  await expect(pad.getByTestId("pad-viewer")).toHaveCount(0);
  expect(await padVisible(app)).toBe(true);
  await pad.getByTestId("pad-image").nth(1).hover();
  await pad.getByRole("button", { name: "移除图片 2" }).click();
  await expect(pad.getByTestId("pad-image")).toHaveCount(1);
  // One picture alone (for WeChat, which takes the text when a paste has both); the window stays.
  await pad.getByTestId("pad-image").first().hover();
  await pad.getByRole("button", { name: "复制图片 1" }).click();
  await expect.poll(() => copiedImages(app)).toBe(1);
  expect(await copied(app)).toBe("");
  expect(await padVisible(app)).toBe(true);
  await screenshot(app, "notes", "N-copy-image", pad, "scratchpad");

  // 关于便签 (2026-10-30): the title bar's right-click menu; its version; Esc puts it away, not the window.
  await app.evaluate(() => (globalThis as { __notesAbout?: () => void }).__notesAbout?.());
  const version = JSON.parse(readFileSync(join(studioRoot, "packages", "notes", "package.json"), "utf8")).version as string;
  await expect(pad.getByTestId("pad-about")).toContainText(`AMO 记录 版本 ${version}`);
  await screenshot(app, "notes", "N-about", pad, "scratchpad");
  await pad.keyboard.press("Escape");
  await expect(pad.getByTestId("pad-about")).toHaveCount(0);
  expect(await padVisible(app)).toBe(true);

  await pad.getByRole("button", { name: "保存", exact: true }).click();
  await pad.getByRole("button", { name: /回复要点/ }).click();
  await expect(pad.getByTestId("pad-image")).toHaveCount(1);

  // 复制 keeps the lines by default (Windows line breaks, trailing spaces and blank lines dropped) and hides; the page's
  // picture goes along (2026-10-30).
  await pad.getByRole("button", { name: "复制", exact: true }).click();
  await expect.poll(() => copied(app)).toBe("回复要点：\r\n- 掉落表按权重\r\n- 周五发版");
  await expect.poll(() => copiedImages(app)).toBe(1);
  await expect.poll(() => padVisible(app)).toBe(false);

  const opened = app.waitForEvent("window");
  await app.evaluate(() => (globalThis as { __notesOpenSettings?: () => void }).__notesOpenSettings?.());
  const settings = await opened;
  await settings.getByTestId("ns-newlines-safe").click();
  await expect(settings.getByTestId("ns-newlines-safe")).toHaveAttribute("aria-checked", "true");
  await app.evaluate(() => (globalThis as { __notesToggle?: () => void }).__notesToggle?.());
  await expect.poll(() => padVisible(app)).toBe(true);
  await pad.getByRole("button", { name: "复制", exact: true }).click();
  await expect.poll(() => copied(app)).toBe("回复要点： - 掉落表按权重 - 周五发版");
});

test("records follow the workbench background and keep only the files that were saved", async () => {
  const { pad } = await launch("dark");
  await expect(pad.locator(".records")).toHaveCSS("background-color", "rgb(17, 19, 22)");
  writeFileSync(join(home, "studio", "shell-prefs.json"), JSON.stringify({ relayTheme: "codex" }));
  await expect(pad.locator(".records")).toHaveCSS("background-color", "rgb(250, 249, 247)");
  await pad.getByRole("button", { name: /新增记录/ }).click();
  await pad.locator('input[type="file"]').setInputFiles([
    { name: "计划.txt", mimeType: "text/plain", buffer: Buffer.from("notes") },
    { name: "清单.csv", mimeType: "text/csv", buffer: Buffer.from("a,b") },
  ]);
  const files = pad.getByRole("list", { name: "文件附件" });
  await expect(files.getByRole("listitem")).toHaveCount(2);
  await pad.getByRole("button", { name: "保存", exact: true }).click();
  const records = pad.getByRole("list", { name: "记录列表" });
  await records.getByRole("button", { name: /计划\.txt/ }).click();
  const url = await files.getByRole("link", { name: "下载 计划.txt" }).getAttribute("href");
  const download = await fetch(url!);
  expect(download.headers.get("content-disposition")).toContain("attachment;");
  expect(await download.text()).toBe("notes");
  await files.getByRole("button", { name: "移除 计划.txt" }).click();
  await pad.getByRole("button", { name: "保存", exact: true }).click();
  await records.getByRole("button", { name: /清单\.csv/ }).click();
  await expect(files.getByRole("listitem")).toHaveCount(1);
  await expect(files.getByRole("link", { name: "下载 清单.csv" })).toBeVisible();
});

test("record attachments open Review while preserving the draft and download", async () => {
  const { app, pad } = await launch();
  const remote = `${running().url}/preview-check.png`;
  const requested: string[] = [];
  let downloads = 0;
  pad.on("download", () => downloads++);
  await pad.getByRole("button", { name: /新增记录/ }).click();
  const draft = pad.getByRole("textbox", { name: "记录内容" });
  await draft.fill("尚未保存的修改");
  const html = `<style>h1 { color: rgb(10, 20, 30); }</style><h1>HTML 标题</h1><img src="${remote}"><script>document.querySelector('h1').textContent = 'script ran'</script>`;
  await pad.locator('input[type="file"]').setInputFiles([
    { name: "重构.md", mimeType: "text/markdown", buffer: Buffer.from("# 重构计划\n\n- 检查调用") },
    { name: "重构.html", mimeType: "text/html", buffer: Buffer.from(html) },
    { name: "归档.zip", mimeType: "application/zip", buffer: Buffer.from("PK") },
  ]);

  async function openReview(name: string) {
    const opened = app.waitForEvent("window");
    await pad.getByRole("button", { name: `预览 ${name}`, exact: true }).click();
    const review = await opened;
    await expect(review).toHaveURL(/\/notes-reviewer\.html#record-attachment\?/);
    await expect(review.getByTestId("record-attachment-review")).toBeVisible();
    return review;
  }

  const md = await openReview("重构.md");
  await expect(md.locator(".md-h1")).toHaveText("重构计划");
  await expect(md.getByRole("listitem")).toHaveText("检查调用");
  const mdClosed = md.waitForEvent("close");
  await md.keyboard.down("Escape").catch((err: unknown) => { if (!md.isClosed()) throw err; });
  await mdClosed;
  await expect(draft).toHaveValue("尚未保存的修改");
  expect(await padVisible(app)).toBe(true);

  const created = app.waitForEvent("window").then((w) => {
    w.on("request", (req) => { if (req.url() === remote) requested.push(req.url()); });
  });
  const htmlReview = await openReview("重构.html");
  await created;
  const heading = htmlReview.frameLocator("iframe").getByRole("heading", { name: "HTML 标题" });
  await expect(heading).toHaveCSS("color", "rgb(10, 20, 30)");
  expect(requested).toEqual([]);
  const url = await htmlReview.getByRole("link", { name: "下载 重构.html" }).getAttribute("href");
  const original = await fetch(url!);
  expect(original.headers.get("content-disposition")).toContain("attachment;");
  expect(await original.text()).toBe(html);
  await htmlReview.getByRole("button", { name: "关闭预览" }).click();
  await expect(draft).toHaveValue("尚未保存的修改");

  const zip = await openReview("归档.zip");
  await expect(zip.getByRole("status")).toContainText("暂不支持预览");
  await expect(zip.getByRole("link", { name: "下载 归档.zip" })).toBeVisible();
  await zip.getByRole("button", { name: "关闭预览" }).click();
  await pad.getByRole("button", { name: "保存", exact: true }).click();
  await pad.reload();
  await pad.getByRole("button", { name: /尚未保存的修改/ }).click();
  const saved = await openReview("重构.md");
  await expect(saved.locator(".md-h1")).toHaveText("重构计划");
  expect(downloads).toBe(0);
});
