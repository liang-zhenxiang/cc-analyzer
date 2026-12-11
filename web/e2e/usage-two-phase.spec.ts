import type { Page } from "@playwright/test";
import { test, expect, recentActivityScenario } from "./fixtures";

/**
 * Claude 冷启动两段式加载（Issue #455）。
 *
 * 场景故意把每次 `.jsonl` 原文读取拖慢：第一段命中投影缓存、不读原文，
 * 数字立即出现；第二段补载正文时才走 `read_text`，于是「先数字、后正文」
 * 可以被稳定观察，而不是靠测试机有多快。
 *
 * 第一次进入负责把投影缓存写进虚拟磁盘（桩用 sessionStorage 跨刷新保留），
 * 刷新后才是真正的冷启动路径。
 */

const DASHBOARD = "用量总览";
const USAGE_VIEW = "用量";
const HYDRATING = '[data-probe="usage-hydrating"]';
const CONTENT_PENDING = '[data-probe="usage-content-pending"]';
/** usage-dashboard-* 两份夹具在 30 天窗内的合计（与 usage-overview 同口径）。 */
const WINDOW_TOKENS = "246,130";

test.use({ scenario: recentActivityScenario({ readDelayMs: 500 }) });

function viewTab(page: Page, name: string) {
  return page.getByRole("tablist", { name: "总览视图" }).getByRole("tab", { name });
}

function kpiTile(page: Page, label: string) {
  return page
    .getByLabel(DASHBOARD)
    .locator("div[class*='kpiRow']")
    .getByText(label, { exact: true })
    .locator("..");
}

test.describe("Claude 两段式加载", () => {
  test("刷新后先出数字，正文面板在回填后恢复", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("tab", { name: DASHBOARD }).click();
    await expect(page.getByLabel(DASHBOARD)).toBeVisible();
    // 第一次扫描：等两段都结束（进度行收口为「纳入统计」），投影缓存已落盘。
    await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: 60_000 });
    await expect(page.locator(HYDRATING)).toHaveCount(0);

    // 刷新 = 冷启动：第一段只读投影缓存。
    await page.reload();
    await page.getByRole("tab", { name: DASHBOARD }).click();

    // 数字先出现（纯数字投影），且第二段仍在场。
    await expect(kpiTile(page, "Tokens 总量").getByText(WINDOW_TOKENS)).toBeVisible({
      timeout: 15_000
    });
    await expect(page.locator(HYDRATING)).toBeVisible({ timeout: 10_000 });

    // 正文尚未回填：项目接续面板保持等待态——它连读数的挂载点都没有，
    // 而不是把空正文渲染成「这个项目没有会话」。
    await viewTab(page, "项目").click();
    await expect(page.locator(CONTENT_PENDING).first()).toBeVisible();
    await expect(page.locator('[data-probe="handoff-opening"]')).toHaveCount(0);

    // 回到用量档：第一段的数字始终可见，第二段结束（scanning 不被重新置 true）。
    await viewTab(page, USAGE_VIEW).click();
    await expect(kpiTile(page, "Tokens 总量").getByText(WINDOW_TOKENS)).toBeVisible();
    await expect(page.locator(HYDRATING)).toHaveCount(0, { timeout: 30_000 });

    // 回填完成：正文面板自动恢复，窗口数字不变。提问画像的读数（长度中位）
    // 完全由用户消息正文推导；第二段结束前它是骨架，结束后才有真实读数。
    await viewTab(page, "实验室").click();
    const profileCard = page.locator('[data-lab-card="profile"]');
    await expect(profileCard.locator("[data-probe-pending]")).toHaveCount(0, {
      timeout: 15_000
    });
    await expect(profileCard.getByText(/提问长度中位/)).toBeVisible();
    await viewTab(page, "项目").click();
    await expect(page.locator(CONTENT_PENDING)).toHaveCount(0);
    await viewTab(page, USAGE_VIEW).click();
    await expect(kpiTile(page, "Tokens 总量").getByText(WINDOW_TOKENS)).toBeVisible();
  });
});
