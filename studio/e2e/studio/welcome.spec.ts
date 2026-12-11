import { expect, test } from "@playwright/test";
import type { StateSnapshot } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

test("new chat welcome rotates the avatar and gets a fresh optional tip without opening a task", async () => {
  const studio = await launchStudio({ mockModel: false });
  try {
    const { page } = studio;
    let requestCount = 0;
    const tip = page.getByTestId("draft-welcome-tip");
    const avatar = page.getByTestId("draft-welcome-avatar");
    await page.route("**/api/new-chat/welcome-tip", async route => {
      expect(route.request().method()).toBe("POST");
      expect(route.request().postData()).toBeNull();
      const text = ++requestCount === 1 ? "午后走一小圈，再回来挑件重要的事。" : null;
      await route.fulfill({ json: { text } });
    });
    await page.getByTestId("nav-new-chat").click();
    await expect(page.getByRole("heading", { name: "今天想做些什么？" })).toBeVisible();
    await expect(tip).toContainText("午后走一小圈，再回来挑件重要的事。");
    await expect(tip).toContainText("NEON 建议");
    await expect(avatar).toHaveJSProperty("complete", true);
    const first = await avatar.getAttribute("src");
    await expect(avatar).not.toHaveAttribute("src", first!, { timeout: 8_000 });
    await screenshot(studio.app, "studio", "neon-welcome", page);

    await page.getByRole("button", { name: "返回看板" }).click();
    const fallback = page.waitForResponse("**/api/new-chat/welcome-tip");
    await page.getByTestId("nav-new-chat").click();
    await fallback;
    await expect(tip).toContainText("今日小建议");
    expect(requestCount).toBe(2);
    const state = await studio.api<StateSnapshot>("GET", "/api/state");
    expect(state.tasks).toEqual([]);
  } finally { await studio.close(); }
});
