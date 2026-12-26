import { test, expect } from "./fixtures";
import { sessionItems } from "./selectors";

/**
 * 键盘快捷键（Issue #527）的端到端闭环：
 * - ⌘/Ctrl + 1/2/3 切换三个主页面，浮层开着时先关浮层；
 * - `/` 聚焦会话搜索框（非会话分析页先切页），输入框内 `/` 正常输入；
 * - 浮层（命令面板）开着时 `/` 不抢键。
 *
 * 修饰键按运行平台取：macOS 用 Meta，Linux CI 用 Control——两条路径对应
 * 真实用户的键盘习惯，单测里则两种修饰键都覆盖。
 */

const MOD = process.platform === "darwin" ? "Meta" : "Control";

const sessionSearch = (page: import("@playwright/test").Page) =>
  page.locator('[data-probe="session-search"]');

test.describe("键盘快捷键（Issue #527）", () => {
  test("⌘/Ctrl + 1/2/3 切换主页面，浮层开着时先关浮层", async ({ page }) => {
    await page.goto("/");
    await expect(sessionSearch(page)).toBeVisible({ timeout: 30_000 });

    // 2 → 用量总览（监听挂载可能晚于首帧，WebKit 下用 toPass 消除偶发丢键）
    await expect(async () => {
      await page.keyboard.press(`${MOD}+2`);
      await expect(page.getByRole("tab", { name: "用量总览" })).toHaveAttribute(
        "aria-selected",
        "true",
        { timeout: 1_000 }
      );
    }).toPass({ timeout: 10_000 });
    await expect(page.getByRole("region", { name: "用量总览" })).toBeVisible({
      timeout: 15_000
    });

    // 浮层开着时按 3：命令面板先关，再切到实时监控。
    await page.keyboard.press(`${MOD}+k`);
    const palette = page.getByRole("dialog", { name: "命令面板" });
    await expect(palette).toBeVisible();
    await page.keyboard.press(`${MOD}+3`);
    await expect(palette).toBeHidden();
    await expect(page.getByRole("tab", { name: "实时监控" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await expect(page.locator('[data-probe="pulse-page"]')).toBeVisible({ timeout: 15_000 });

    // 1 → 会话分析
    await page.keyboard.press(`${MOD}+1`);
    await expect(page.getByRole("tab", { name: "会话分析", exact: true })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await expect(sessionSearch(page)).toBeVisible({ timeout: 15_000 });
    expect(await page.evaluate(() => localStorage.getItem("cca-workspace-tab"))).toBe("analyzer");
  });

  test("按 / 聚焦会话搜索框，输入框内 / 正常输入且不重复触发", async ({ page }) => {
    await page.goto("/");
    const input = sessionSearch(page);
    await expect(input).toBeVisible({ timeout: 30_000 });

    // 先把焦点放到顶栏标签上，确保 `/` 不是从输入框里触发的。
    await page.getByRole("tab", { name: "会话分析", exact: true }).click();
    await expect(async () => {
      await page.keyboard.press("/");
      await expect(input).toBeFocused({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    // 斜杠被 preventDefault，没有被打进输入框。
    await expect(input).toHaveValue("");

    // 焦点已在搜索框内：`/` 正常输入，不重复触发（不选中、不清空）。
    await page.keyboard.type("a/b");
    await expect(input).toHaveValue("a/b");
  });

  test("浮层开着时 / 不抢键：命令面板输入框里正常输入斜杠", async ({ page }) => {
    await page.goto("/");
    await expect(sessionSearch(page)).toBeVisible({ timeout: 30_000 });

    await expect(async () => {
      await page.keyboard.press(`${MOD}+k`);
      await expect(page.getByRole("dialog", { name: "命令面板" })).toBeVisible({
        timeout: 1_000
      });
    }).toPass({ timeout: 10_000 });

    const commandInput = page.getByLabel("搜索命令");
    await expect(commandInput).toBeFocused();
    await page.keyboard.press("/");
    await expect(commandInput).toHaveValue("/");
    await expect(commandInput).toBeFocused();
    await expect(page.getByRole("dialog", { name: "命令面板" })).toBeVisible();
  });

  test("非会话分析页按 /：先切回会话分析再聚焦搜索框", async ({ page }) => {
    await page.goto("/");
    await expect(sessionSearch(page)).toBeVisible({ timeout: 30_000 });

    await expect(async () => {
      await page.keyboard.press(`${MOD}+2`);
      await expect(page.getByRole("tab", { name: "用量总览" })).toHaveAttribute(
        "aria-selected",
        "true",
        { timeout: 1_000 }
      );
    }).toPass({ timeout: 10_000 });

    await expect(async () => {
      await page.keyboard.press("/");
      await expect(page.getByRole("tab", { name: "会话分析", exact: true })).toHaveAttribute(
        "aria-selected",
        "true",
        { timeout: 1_000 }
      );
      await expect(sessionSearch(page)).toBeFocused({ timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
  });
});

test.describe("会话列表键盘导航（Issue #547）", () => {
  test("搜索框 ↓ 进入列表，↑↓ / Home / End 移动，Enter 打开，Esc 清空搜索", async ({
    page
  }) => {
    await page.goto("/");
    const input = sessionSearch(page);
    await expect(input).toBeVisible({ timeout: 30_000 });
    const rows = sessionItems(page);
    await expect(rows).toHaveCount(8);

    // `/` 聚焦搜索框，输入一个能匹配全部夹具会话的词（所有 cwd 都在 /repo 下）。
    await expect(async () => {
      await page.keyboard.press("/");
      await expect(input).toBeFocused({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await page.keyboard.type("repo");
    await expect(input).toHaveValue("repo");
    await expect(rows).toHaveCount(8);

    // ↓ 从搜索框进入第一个会话行：只移焦点，不选中。
    await page.keyboard.press("ArrowDown");
    const firstRow = rows.nth(0);
    await expect(firstRow).toBeFocused();
    await expect(firstRow).toHaveAttribute("aria-current", "false");

    // ↓ 移到第二行，Enter 打开它。
    await page.keyboard.press("ArrowDown");
    const secondRow = rows.nth(1);
    await expect(secondRow).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(secondRow).toHaveAttribute("aria-current", "true");
    await expect(page.getByLabel("会话图状态")).toContainText("会话图已加载", {
      timeout: 15_000
    });

    // 行上 Esc：搜索词非空 → 清空搜索并把焦点还给搜索框。
    await page.keyboard.press("Escape");
    await expect(input).toHaveValue("");
    await expect(input).toBeFocused();

    // 再 ↓ 进入列表，Home / End 到首尾（两端钳住）。
    await page.keyboard.press("ArrowDown");
    await expect(rows.nth(2)).toBeFocused();
    await page.keyboard.press("End");
    await expect(rows.nth(7)).toBeFocused();
    await page.keyboard.press("End");
    await expect(rows.nth(7)).toBeFocused();
    await page.keyboard.press("Home");
    await expect(rows.nth(0)).toBeFocused();
  });
});
