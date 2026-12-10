import type { Locator, Page } from "@playwright/test";
import {
  test,
  expect,
  calendarScenario,
  calendarUnknownCostScenario,
  staleActivityScenario
} from "./fixtures";

/**
 * Issue #476「成本热点日历」的端到端覆盖：日 × 项目的估算成本网格，
 * 跑在生产构建产物上（Chromium + WebKit）。
 *
 * 数据来自 `calendarScenario()`（见 fixtures.ts）：时间戳按本地日历日的固定
 * 时刻锚定，所以「哪一行最贵、哪一格是 4 档、今天在哪一列」都是确定值。
 *
 * 断言口径：
 * - 网格几何：行数 × 窗口天数 = 格子数，最后一列是今天；
 * - 颜色档位：`calendar-5` 的 2M input（$6）是全窗最大成本 → 4 档；
 * - 交互：悬停写进常显读数、点格展开、点会话打开、Escape 收起并还焦点；
 * - 未定价态：斜纹格、图例与行合计都出现「未定价」，不印 $0.00；
 * - 空态：区间内没有会话时不画空网格；
 * - 960px + 130% + 90 天：横向滚动收在面板内部，文档 / main 不溢出。
 */

const USAGE_TAB = "用量总览";
const PANEL_LABEL = "成本热点日历";
const READY = 30_000;

async function openUsage(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("tab", { name: USAGE_TAB }).click();
  await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: READY });
}

function panelOf(page: Page): Locator {
  return page.locator('[data-probe="cost-heatmap"]');
}

/** 本地自然日的 `YYYY-MM-DD`（与组件里的 isoDayOf 同形）。 */
function isoDay(daysAgo: number): string {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - daysAgo);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function heatCell(page: Page, project: string, daysAgo: number): Locator {
  return page.locator(
    `[data-probe="cost-heatmap-cell"][data-project="${project}"][data-day="${isoDay(daysAgo)}"]`
  );
}

async function overflowOf(page: Page): Promise<{ doc: number[]; main: number[] }> {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const main = document.querySelector("main");
    return {
      doc: [doc.scrollWidth, doc.clientWidth],
      main: main ? [main.scrollWidth, main.clientWidth] : [0, 0]
    };
  });
}

test.describe("成本热点日历", () => {
  test.use({ scenario: calendarScenario() });

  test("日 × 项目网格：行序按成本、最后一列是今天、图例含未定价", async ({ page }) => {
    await openUsage(page);

    const panel = panelOf(page);
    await expect(panel).toBeVisible({ timeout: READY });
    await expect(page.getByRole("region", { name: PANEL_LABEL })).toBeVisible();
    await expect(panel.getByText("近 30 天", { exact: true })).toBeVisible();

    const rows = panel.locator('[data-probe="cost-heatmap-row"]');
    // 窗口内 19 个项目：前 8 名 + 一行「其他 11 个项目」。
    await expect(rows).toHaveCount(9);
    await expect(rows.first()).toHaveAttribute("data-project", "-repo-calendar-5");
    await expect(rows.last()).toHaveAttribute("data-other", "true");
    await expect(rows.last()).toContainText("其他 11 个项目");

    // 9 行 × 30 列。
    await expect(panel.locator('[data-probe="cost-heatmap-cell"]')).toHaveCount(270);
    // 每一行都有一个今天格；最后一列是今天，未来没有列。
    await expect(panel.locator('[data-probe="cost-heatmap-cell"][data-today="true"]')).toHaveCount(
      9
    );
    await expect(
      panel.locator(`[data-probe="cost-heatmap-cell"][data-day="${isoDay(0)}"]`)
    ).toHaveCount(9);
    const dayKeys = await panel
      .locator('[data-probe="cost-heatmap-cell"][data-day]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-day") ?? ""));
    expect(dayKeys.every((day) => day <= isoDay(0))).toBe(true);
    expect(dayKeys).toContain(isoDay(0));

    // 色深真算：calendar-5 的 2M input（$6）是全窗最大成本 → 4 档。
    const topCell = heatCell(page, "-repo-calendar-5", 8);
    await expect(topCell).toHaveAttribute("data-level", "4");
    await expect(topCell).toHaveAttribute("data-cost", "6");
    await expect(topCell).toHaveAttribute("data-tokens", "2000000");
    await expect(topCell).toHaveAttribute("data-sessions", "1");

    // 图例：四档 + 未定价 + 无消耗。
    const legend = panel.locator('[data-probe="cost-heatmap-legend"]');
    await expect(legend.locator('[data-legend-kind="level"]')).toHaveCount(4);
    await expect(legend.locator('[data-legend-kind="unpriced"]')).toHaveCount(1);
    await expect(legend.locator('[data-legend-kind="empty"]')).toHaveCount(1);
    await expect(legend).toContainText("未定价");

    // 有记录但无 usage 的格子如实说「没有 token 读数」，不编 0。
    const noUsageCell = heatCell(page, "-repo-calendar-13", 1);
    await expect(noUsageCell).toHaveAttribute("data-tokens", "0");
    await expect(noUsageCell).toHaveAttribute("aria-label", /没有 token 读数/);
  });

  test("悬停与键盘：读数常显、方向键 / Home / End 移动、Enter 展开、Escape 收起", async ({
    page
  }) => {
    await openUsage(page);
    const panel = panelOf(page);
    await expect(panel).toBeVisible({ timeout: READY });

    const readout = panel.locator('[data-probe="cost-heatmap-readout"]');
    await heatCell(page, "-repo-calendar-5", 8).hover();
    await expect(readout).toContainText("calendar-5");
    await expect(readout).toContainText("估算成本 $6.00");
    await expect(readout).toContainText("2.0M token");
    await expect(readout).toContainText("1 个会话");

    // 整张网格只有一个 Tab 止点。
    const tabStop = panel.locator('[data-probe="cost-heatmap-cell"][tabindex="0"]');
    await expect(tabStop).toHaveCount(1);

    const calendar10Today = heatCell(page, "-repo-calendar-10", 0);
    await calendar10Today.focus();
    await page.keyboard.press("ArrowLeft");
    await expect
      .poll(() =>
        page.evaluate(() => document.activeElement?.getAttribute("data-day") ?? "")
      )
      .toBe(isoDay(1));
    await page.keyboard.press("End");
    await expect
      .poll(() =>
        page.evaluate(() => document.activeElement?.getAttribute("data-day") ?? "")
      )
      .toBe(isoDay(0));
    await page.keyboard.press("Home");
    await expect
      .poll(() =>
        page.evaluate(() => document.activeElement?.getAttribute("data-day") ?? "")
      )
      .toBe(isoDay(29));
    await page.keyboard.press("End");
    await page.keyboard.press("ArrowDown");
    await expect
      .poll(() =>
        page.evaluate(() => document.activeElement?.getAttribute("data-project") ?? "")
      )
      .toBe("-repo-calendar-11");
    await page.keyboard.press("ArrowUp");

    // Enter 展开，Escape 收起且焦点留在格子上。
    await page.keyboard.press("Enter");
    const drill = panel.locator('[data-probe="cost-heatmap-drill"]');
    await expect(drill).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(drill).toHaveCount(0);
    await expect
      .poll(() =>
        page.evaluate(() => document.activeElement?.getAttribute("data-day") ?? "")
      )
      .toBe(isoDay(0));
  });

  test("点格展开当天该项目的会话，点会话直接打开", async ({ page }) => {
    await openUsage(page);
    const panel = panelOf(page);
    await expect(panel).toBeVisible({ timeout: READY });

    const cell = heatCell(page, "-repo-calendar-10", 0);
    await cell.click();
    const drill = panel.locator('[data-probe="cost-heatmap-drill"]');
    await expect(drill).toBeVisible();
    await expect(drill).toContainText("2026");
    await expect(drill).toContainText("calendar-10");
    await expect(drill).toContainText("$1.80");
    await expect(drill).toContainText("600,000 token");

    const sessionRow = drill.locator('[data-probe="cost-heatmap-drill-session"]');
    await expect(sessionRow).toHaveCount(1);
    await expect(sessionRow).toContainText("消耗日历夹具会话 10");
    await expect(sessionRow).toContainText("占该格 100.0%");

    // 再点同一格收起，再展开后点会话。
    await cell.click();
    await expect(drill).toHaveCount(0);
    await cell.click();
    await expect(drill).toBeVisible();
    await drill.locator('[data-probe="cost-heatmap-drill-session"]').first().click();
    await expect(page.getByRole("tab", { name: "会话分析", exact: true })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await expect(page.getByLabel("会话信息").locator("strong")).toHaveText(
      "消耗日历夹具会话 10"
    );
  });

  test("960px + 130% + 90 天：横向滚动收在面板内部，文档与 main 不溢出", async ({
    page
  }) => {
    await page.setViewportSize({ width: 960, height: 900 });
    await page.addInitScript(() => {
      window.localStorage.setItem("cca-font-scale", "1.3");
    });
    await openUsage(page);

    await page.getByRole("tab", { name: "近 90 天" }).click();
    const panel = panelOf(page);
    await expect(panel.getByText("近 90 天", { exact: true })).toBeVisible({ timeout: READY });

    const rowCount = await panel.locator('[data-probe="cost-heatmap-row"]').count();
    await expect(panel.locator('[data-probe="cost-heatmap-cell"]')).toHaveCount(rowCount * 90);

    const scroll = panel.locator('[data-probe="cost-heatmap-scroll"]');
    const geometry = await scroll.evaluate((element) => ({
      overflowX: getComputedStyle(element).overflowX,
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      scrollLeft: element.scrollLeft
    }));
    expect(geometry.overflowX).toBe("auto");
    expect(geometry.scrollWidth).toBeGreaterThan(geometry.clientWidth);
    // 默认滚到今天（最右端），打开面板先看见最近几天的花费。
    expect(geometry.scrollLeft).toBeGreaterThan(0);

    // 首列 / 末列 sticky：滚到右边时项目名与行合计仍在滚动口内。
    const scrollBox = await scroll.boundingBox();
    const firstRow = panel.locator('[data-probe="cost-heatmap-row"]').first();
    const labelBox = await firstRow.locator('[role="rowheader"]').boundingBox();
    const totalBox = await firstRow.locator('[role="gridcell"]').last().boundingBox();
    if (!scrollBox || !labelBox || !totalBox) throw new Error("粘性列量不到边界");
    expect(labelBox.x).toBeGreaterThanOrEqual(scrollBox.x - 1);
    expect(labelBox.x).toBeLessThan(scrollBox.x + 24);
    expect(totalBox.x + totalBox.width).toBeLessThanOrEqual(scrollBox.x + scrollBox.width + 1);
    expect(totalBox.x + totalBox.width).toBeGreaterThan(scrollBox.x + scrollBox.width - 24);

    const overflow = await overflowOf(page);
    expect(overflow.doc[0]).toBeLessThanOrEqual(overflow.doc[1] + 1);
    expect(overflow.main[0]).toBeLessThanOrEqual(overflow.main[1] + 1);
  });
});

test.describe("成本热点日历 · 未定价", () => {
  test.use({ scenario: calendarUnknownCostScenario() });

  test("斜纹格、图例与行合计都标「未定价」，金额不印 $0.00", async ({ page }) => {
    await openUsage(page);
    const panel = panelOf(page);
    await expect(panel).toBeVisible({ timeout: READY });

    const unpriced = panel.locator('[data-probe="cost-heatmap-cell"][data-unpriced="true"]');
    await expect(unpriced).toHaveCount(1);
    await expect(unpriced.first()).toHaveAttribute("data-level", "1");

    const rowProject = await unpriced
      .first()
      .evaluate((element) =>
        element.closest('[data-probe="cost-heatmap-row"]')?.getAttribute("data-project")
      );
    const row = panel.locator(
      `[data-probe="cost-heatmap-row"][data-project="${rowProject}"]`
    );
    await expect(row).toContainText("未定价");
    await expect(panel.locator('[data-probe="cost-heatmap-legend"]')).toContainText("未定价");

    const total = panel.locator('[data-probe="cost-heatmap-total"]');
    await expect(total).toContainText("$");
    await expect(total).not.toContainText("$0.00");
    await expect(row).not.toContainText("$0.00");
    await expect(panel.locator('[data-probe="cost-heatmap-footnote"]')).toContainText(
      "斜纹格含未收录定价的模型"
    );
  });
});

test.describe("成本热点日历 · 空态", () => {
  test.use({ scenario: staleActivityScenario() });

  test("区间内没有会话：一整块说明，不画空网格", async ({ page }) => {
    await openUsage(page);
    const panel = panelOf(page);
    await expect(panel).toBeVisible({ timeout: READY });

    await expect(panel.getByText("所选区间没有会话记录")).toBeVisible();
    await expect(panel.locator('[data-probe="cost-heatmap-cell"]')).toHaveCount(0);
    await expect(panel.locator('[data-probe="cost-heatmap-legend"]')).toHaveCount(0);
  });
});
