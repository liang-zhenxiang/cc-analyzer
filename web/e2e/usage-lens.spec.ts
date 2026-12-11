import type { Page } from "@playwright/test";
import { test, expect, calendarScenario } from "./fixtures";

/**
 * Issue #481「保存的视角」的端到端覆盖（Chromium + WebKit，跑生产构建产物）。
 *
 * 数据来自 `calendarScenario()`：夹具锚定本地日历日，因此「消耗日历」与
 * 「成本热点日历」都一定有内容，两块面板的在场 / 消失是确定性断言。
 *
 * 流程：默认全量 → 新建只含「KPI + 消耗日历」→ 成本热点日历从 DOM 消失 →
 * 刷新后视角仍生效 → 退出视角恢复全部。另有 960px + 130% 字号的几何断言：
 * 页头入口与编辑区不撑宽文档，checklist 收成一列。
 */

const USAGE_TAB = "用量总览";
const READY = 30_000;

const TRIGGER = '[data-probe="usage-lens-trigger"]';
const TOGGLE = '[data-probe="usage-lens-toggle"]';
const EDITOR = '[data-probe="usage-lens-editor"]';
const NAME = '[data-probe="usage-lens-name"]';
const SECTION = '[data-probe="usage-lens-section"]';
const CREATE = '[data-probe="usage-lens-create"]';
const ACTIVE = '[data-probe="usage-lens-active"]';
const EXIT = '[data-probe="usage-lens-exit"]';
const COST_HEATMAP = '[data-probe="cost-heatmap"]';
const CALENDAR_TABLE = "消耗日历（近 12 个月）";

async function openUsage(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("tab", { name: USAGE_TAB }).click();
  await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: READY });
}

async function openEditor(page: Page): Promise<void> {
  await page.locator(TOGGLE).click();
  await expect(page.locator(EDITOR)).toBeVisible();
  await expect(page.locator(NAME)).toBeFocused();
}

test.describe("用量页 · 保存的视角", () => {
  test.use({ scenario: calendarScenario() });

  test("默认全量 → 新建只含两块 → 其他板块消失 → 刷新仍生效 → 退出恢复", async ({
    page
  }) => {
    await openUsage(page);

    // 默认：页头入口安静地存在，两块参照面板都在场。
    await expect(page.locator(TRIGGER)).toBeVisible();
    await expect(page.locator(ACTIVE)).toHaveCount(0);
    await expect(page.locator(COST_HEATMAP)).toBeVisible();
    await expect(page.getByRole("table", { name: CALENDAR_TABLE })).toBeVisible();
    await expect(page.locator('[data-probe="kpi-today"]')).toBeVisible();

    await openEditor(page);
    await page.locator(NAME).fill("只看消耗");
    const boxes = page.locator(SECTION);
    const count = await boxes.count();
    expect(count).toBeGreaterThan(5);
    const keep = new Set(["kpi", "usage-calendar"]);
    for (let index = 0; index < count; index += 1) {
      const box = boxes.nth(index);
      const section = await box.getAttribute("data-section");
      if (section && !keep.has(section)) await box.uncheck();
    }
    await page.locator(CREATE).click();

    await expect(page.locator(ACTIVE)).toHaveText("只看消耗");
    await expect(page.locator(COST_HEATMAP)).toHaveCount(0);
    await expect(page.getByRole("table", { name: CALENDAR_TABLE })).toBeVisible();
    await expect(page.locator('[data-probe="kpi-today"]')).toBeVisible();

    // 刷新：视角存在 localStorage 里，重新打开仍按它过滤。
    await page.reload();
    await page.getByRole("tab", { name: USAGE_TAB }).click();
    await expect(page.locator(ACTIVE)).toHaveText("只看消耗", { timeout: READY });
    await expect(page.getByRole("table", { name: CALENDAR_TABLE })).toBeVisible({
      timeout: READY
    });
    await expect(page.locator(COST_HEATMAP)).toHaveCount(0);

    // 退出视角：全部板块回来。
    await page.locator(EXIT).click();
    await expect(page.locator(ACTIVE)).toHaveCount(0);
    await expect(page.locator(COST_HEATMAP)).toBeVisible({ timeout: READY });
  });

  test("960px 窄窗 + 130% 字号：入口与编辑区不横向溢出，checklist 收成一列", async ({
    page
  }) => {
    await page.setViewportSize({ width: 960, height: 900 });
    await page.addInitScript(() => {
      localStorage.setItem("cca-font-scale", "1.3");
    });
    await openUsage(page);
    await openEditor(page);

    const scale = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--font-scale").trim()
    );
    expect(scale).toBe("1.3");

    const geometry = await page.evaluate(() => {
      const doc = document.documentElement;
      const trigger = document.querySelector('[data-probe="usage-lens-trigger"]') as HTMLElement;
      const editor = document.querySelector('[data-probe="usage-lens-editor"]') as HTMLElement;
      const grid = editor.querySelector('[class*="sectionGrid"]') as HTMLElement;
      return {
        doc: [doc.scrollWidth, doc.clientWidth] as const,
        trigger: [trigger.scrollWidth, trigger.clientWidth] as const,
        editor: [editor.scrollWidth, editor.clientWidth] as const,
        columns: getComputedStyle(grid).gridTemplateColumns.split(" ").length
      };
    });
    expect(geometry.doc[0]).toBeLessThanOrEqual(geometry.doc[1]);
    expect(geometry.trigger[0]).toBeLessThanOrEqual(geometry.trigger[1]);
    expect(geometry.editor[0]).toBeLessThanOrEqual(geometry.editor[1]);
    expect(geometry.columns).toBe(1);
  });
});
