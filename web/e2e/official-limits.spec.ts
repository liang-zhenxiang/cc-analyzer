import { test, expect, recentActivityScenario, withOfficialLimits } from "./fixtures";

/**
 * 官方限额读数的端到端（Issue #432 第二步）。
 *
 * 虚拟文件系统里放一份 `rate-limits.json`，断言：
 * - 用量页的计费卡出现「官方读数」一行，且与本地表盘并存；
 * - 设置面板能说明当前状态与来源；
 * - 没有快照时卡内不渲染占位行，设置面板给配置指引。
 *
 * Chromium 与 WebKit 都跑：这条链路最终渲染在 macOS 的 WKWebView 里。
 */

const DASHBOARD = "用量总览";

async function openUsage(page: import("@playwright/test").Page) {
  await page.goto("/");
  await page.getByRole("tab", { name: DASHBOARD }).click();
  await expect(page.getByText(/纳入统计/, { exact: false })).toBeVisible({ timeout: 15_000 });
}

test.describe("官方限额读数 · 有快照", () => {
  test.use({ scenario: withOfficialLimits(recentActivityScenario()) });

  test("计费卡出现官方读数，与本地表盘并列", async ({ page }) => {
    await openUsage(page);
    const card = page.getByLabel("计费窗口", { exact: true });
    await expect(card).toBeVisible();

    const row = card.locator("[data-probe='official-limits']");
    await expect(row).toBeVisible();
    await expect(row).toHaveAttribute("data-official-status", "fresh");
    await expect(row).toContainText("官方读数");
    await expect(row).toContainText("5h 42%");
    await expect(row).toContainText("周 31.5%");
    await expect(row).toContainText("捕获");
    await expect(row).toContainText("最近重置");

    // 官方数字是「第二来源」，不替换本地表盘。
    await expect(card.locator("[data-probe='gauge']")).toBeVisible();
  });

  test("设置面板的官方限额读数小节说明当前读数与来源", async ({ page }) => {
    await openUsage(page);
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const panel = page.getByRole("region", { name: "设置" });
    await expect(panel).toBeVisible();

    await expect(
      panel.getByRole("heading", { name: "官方限额读数", level: 4 })
    ).toBeVisible();
    await expect(panel.getByText(/当前读数：5h 42% · 周 31\.5%/)).toBeVisible();
    await expect(panel.getByText(/由 Claude Code 调用 cc-analyzer statusline/)).toBeVisible();
    await expect(panel.getByText(/捕获于/)).toBeVisible();
  });
});

test.describe("官方限额读数 · stale", () => {
  test.use({
    scenario: withOfficialLimits(recentActivityScenario(), {
      capturedAt: Date.now() - 6 * 3_600_000
    })
  });

  test("超过 5 小时：不显示百分比，明说已回退估算", async ({ page }) => {
    await openUsage(page);
    const row = page
      .getByLabel("计费窗口", { exact: true })
      .locator("[data-probe='official-limits']");
    await expect(row).toBeVisible();
    await expect(row).toHaveAttribute("data-official-status", "stale");
    await expect(row).toContainText("官方读数已过期");
    await expect(row).toContainText("已回退估算");
    await expect(row).not.toContainText("42%");
  });
});

test.describe("官方限额读数 · 无快照", () => {
  test.use({ scenario: recentActivityScenario() });

  test("卡片不渲染官方读数行；设置面板给配置指引", async ({ page }) => {
    await openUsage(page);
    const card = page.getByLabel("计费窗口", { exact: true });
    await expect(card).toBeVisible();
    await expect(card.locator("[data-probe='official-limits']")).toHaveCount(0);

    await page.getByRole("button", { name: "设置", exact: true }).click();
    const panel = page.getByRole("region", { name: "设置" });
    await expect(panel.getByText(/尚未收到官方读数/)).toBeVisible();
    await expect(panel.getByText(/--forward/)).toBeVisible();
    // 指引是占位符，不暴露任何本机绝对路径。
    await expect(panel.getByText(/\/Users\//)).toHaveCount(0);
  });
});
