import type { Locator, Page } from "@playwright/test";
import {
  test,
  expect,
  modelCostTrendScenario,
  modelCostTrendAllUnpricedScenario,
  staleActivityScenario
} from "./fixtures";

/**
 * Issue #575「模型成本构成趋势」的端到端覆盖（Chromium + WebKit，跑生产构建
 * 产物）：每日按模型的估算成本堆叠面积图。
 *
 * 数据来自 `modelCostTrendScenario()`（见 fixtures.ts）：时间戳锚定本地自然日
 * 的 `daysAgo`，不写死绝对日期，跨月 / 跨年都成立。账目可复算：
 *   今天 opus $15 + sonnet $3 = $18；昨天 sonnet $6 + gpt-5 1M 未定价 token；
 *   前天 haiku $1 + sonnet $3 = $4；窗口合计 $28（opus 53.6% / sonnet 42.9% /
 *   haiku 3.6%）。
 *
 * 断言口径：图表与图例渲染、未定价单独一行与轴下斜纹标记、悬停 / 键盘读数、
 * 空态与全未定价态、960px + 130% + 90 天不横向溢出。
 */

const USAGE_TAB = "用量总览";
const PANEL = '[data-probe="model-cost-trend"]';
const CHART = '[data-probe="model-cost-trend-chart"]';
const READOUT = '[data-probe="model-cost-trend-readout"]';
const AREA = '[data-probe="model-cost-trend-area"]';
const LEGEND_ITEM = '[data-probe="model-cost-trend-legend-item"]';
const UNPRICED_MODEL = '[data-probe="model-cost-trend-unpriced-model"]';
const UNPRICED_DAY = '[data-probe="model-cost-trend-unpriced-day"]';
const DAY_HIT = '[data-probe="model-cost-trend-day"]';
const READOUT_MODEL = '[data-probe="model-cost-trend-readout-model"]';
const READY = 30_000;

async function openUsage(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("tab", { name: USAGE_TAB }).click();
  await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: READY });
}

/** 本地自然日的 `YYYY-MM-DD`（与组件里的 isoDayOf 同形，不写死日期）。 */
function isoDay(daysAgo: number): string {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - daysAgo);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function panelOf(page: Page): Locator {
  return page.locator(PANEL);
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

test.describe("模型成本构成趋势", () => {
  test.use({ scenario: modelCostTrendScenario() });

  test("堆叠面积、图例、未定价标注与默认读数", async ({ page }) => {
    await openUsage(page);

    const panel = panelOf(page);
    await expect(panel).toBeVisible({ timeout: READY });
    await expect(page.getByRole("region", { name: "模型成本构成趋势" })).toBeVisible();
    await expect(panel.getByText("近 30 天", { exact: true })).toBeVisible();
    await expect(
      panel.getByText("每日 × 模型 · 堆叠高度 = 已定价估算成本 · 斜纹 = 含未定价 token")
    ).toBeVisible();

    // 窗口合计 $28，并标「未定价」。
    const total = panel.locator('[data-probe="model-cost-trend-total"]');
    await expect(total).toContainText("$28.00");
    await expect(total).toContainText("未定价");

    // 图表：30 天、4 个模型（3 个已定价 + 1 个未定价）；只画 3 层面积。
    const chart = panel.locator(CHART);
    await expect(chart).toBeVisible();
    await expect(chart).toHaveAttribute("data-days", "30");
    await expect(chart).toHaveAttribute("data-models", "4");
    const chartLabel = (await chart.getAttribute("aria-label")) ?? "";
    expect(chartLabel).toContain("近 30 天每日按模型的估算成本堆叠面积图");
    expect(chartLabel).toContain("合计 $28.00");
    expect(chartLabel).toContain("3 个已定价模型");
    expect(chartLabel).toContain("另有 1 个未定价模型");
    expect(chartLabel).toContain("1.0M token 未计入金额");

    const areas = panel.locator(AREA);
    await expect(areas).toHaveCount(3);
    expect(await areas.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-model")))).toEqual([
      "claude-opus-4-1-20250805",
      "claude-sonnet-4-5-20250929",
      "claude-haiku-4-5-20251001"
    ]);
    expect(
      await areas.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-color-index")))
    ).toEqual(["0", "1", "2"]);

    // 图例：显示名、金额、占比按成本降序；未定价单独一行。
    const items = panel.locator(LEGEND_ITEM);
    await expect(items).toHaveCount(3);
    await expect(items.nth(0)).toContainText("Opus 4.1");
    await expect(items.nth(0)).toContainText("$15.00");
    await expect(items.nth(0)).toContainText("53.6%");
    await expect(items.nth(1)).toContainText("Sonnet 4.5");
    await expect(items.nth(1)).toContainText("$12.00");
    await expect(items.nth(1)).toContainText("42.9%");
    await expect(items.nth(2)).toContainText("Haiku 4.5");
    await expect(items.nth(2)).toContainText("$1.00");
    await expect(items.nth(2)).toContainText("3.6%");

    const unpriced = panel.locator(UNPRICED_MODEL);
    await expect(unpriced).toHaveCount(1);
    await expect(unpriced).toContainText("gpt-5");
    await expect(unpriced).toContainText("未定价 · 不计入金额");
    await expect(unpriced).toContainText("1.0M token");

    // 未定价只标在昨天：轴下斜纹短条 1 个，没有 gpt-5 的面积。
    const markers = panel.locator(UNPRICED_DAY);
    await expect(markers).toHaveCount(1);
    await expect(markers.first()).toHaveAttribute("data-day", isoDay(1));
    await expect(panel.locator(`${AREA}[data-model="gpt-5"]`)).toHaveCount(0);

    // 补零日不伪造高度：10 天前成本与 token 都是 0。
    const zeroDay = panel.locator(`${DAY_HIT}[data-day="${isoDay(10)}"]`);
    await expect(zeroDay).toHaveAttribute("data-cost", "0");
    await expect(zeroDay).toHaveAttribute("data-tokens", "0");

    // 默认读数：今天（$18 = opus $15 + sonnet $3）。
    const readout = panel.locator(READOUT);
    await expect(readout).toHaveAttribute("data-cursor", "default");
    await expect(readout).toHaveAttribute("data-day", isoDay(0));
    await expect(readout).toContainText("最近有消耗的一天");
    await expect(readout).toContainText("当日合计 $18.00");
    await expect(readout.locator(READOUT_MODEL)).toHaveCount(2);
    await expect(readout).toContainText("Opus 4.1");
    await expect(readout).toContainText("$15.00");
    await expect(readout).toContainText("Sonnet 4.5");
    await expect(readout).toContainText("$3.00");
    await expect(readout).not.toContainText("含未定价");

    // 未定价绝不按 $0 计：面板里不出现 $0.00。
    await expect(panel).not.toContainText("$0.00");
  });

  test("悬停与键盘：读数常显、←/→ 移动、Home / End 首尾、Esc 清除", async ({ page }) => {
    await openUsage(page);
    const panel = panelOf(page);
    await expect(panel.locator(CHART)).toBeVisible({ timeout: READY });
    const readout = panel.locator(READOUT);

    // 悬停昨天：$6（含未定价）+ 未定价 token 说明。
    await panel.locator(`${DAY_HIT}[data-day="${isoDay(1)}"]`).hover();
    await expect(readout).toHaveAttribute("data-cursor", "selected");
    await expect(readout).toHaveAttribute("data-day", isoDay(1));
    await expect(readout).toContainText("所选日期");
    await expect(readout).toContainText("当日合计 $6.00（含未定价）");
    await expect(readout).toContainText("Sonnet 4.5");
    await expect(readout).toContainText("$6.00");
    await expect(readout).toContainText("gpt-5");
    await expect(readout).toContainText("未定价");
    await expect(readout).toContainText("未定价 token：约 1.0M，未计入金额");
    await expect(readout).not.toContainText("$0.00");

    // 移出命中区：回到默认日（今天）。
    await panel.locator('[data-probe="model-cost-trend-legend"]').hover();
    await expect(readout).toHaveAttribute("data-cursor", "default");
    await expect(readout).toHaveAttribute("data-day", isoDay(0));

    // 键盘：整张图一个 Tab 停点。
    const chart = panel.locator(CHART);
    await chart.focus();
    await expect(chart).toBeFocused();

    await page.keyboard.press("Home");
    await expect(readout).toHaveAttribute("data-day", isoDay(29));
    await expect(readout).toContainText("当日无消耗");

    await page.keyboard.press("ArrowRight");
    await expect(readout).toHaveAttribute("data-day", isoDay(28));

    await page.keyboard.press("End");
    await expect(readout).toHaveAttribute("data-day", isoDay(0));

    await page.keyboard.press("ArrowLeft");
    await expect(readout).toHaveAttribute("data-day", isoDay(1));
    await expect(readout).toContainText("当日合计 $6.00（含未定价）");

    await page.keyboard.press("Escape");
    await expect(readout).toHaveAttribute("data-cursor", "default");
    await expect(readout).toHaveAttribute("data-day", isoDay(0));
    await expect(readout).toContainText("最近有消耗的一天");
  });

  test("960px + 130% + 90 天：图表随容器缩放，文档与 main 不横向溢出", async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 900 });
    await page.addInitScript(() => {
      window.localStorage.setItem("cca-font-scale", "1.3");
    });
    await openUsage(page);
    await page.getByRole("tab", { name: "近 90 天" }).click();

    const panel = panelOf(page);
    await expect(panel.getByText("近 90 天", { exact: true })).toBeVisible({ timeout: READY });
    const chart = panel.locator(CHART);
    await expect(chart).toHaveAttribute("data-days", "90");

    const box = await chart.boundingBox();
    if (!box) throw new Error("量不到图表边界");
    expect(box.width).toBeLessThanOrEqual(960);

    const panelOverflow = await panel.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth
    }));
    expect(panelOverflow.scrollWidth).toBeLessThanOrEqual(panelOverflow.clientWidth + 1);

    const overflow = await overflowOf(page);
    expect(overflow.doc[0]).toBeLessThanOrEqual(overflow.doc[1] + 1);
    expect(overflow.main[0]).toBeLessThanOrEqual(overflow.main[1] + 1);
  });
});

test.describe("模型成本构成趋势 · 全部未定价", () => {
  test.use({ scenario: modelCostTrendAllUnpricedScenario() });

  test("说明全部模型未定价并给出 token 事实，不画图、不印 $0.00", async ({ page }) => {
    await openUsage(page);
    const panel = panelOf(page);
    await expect(panel).toBeVisible({ timeout: READY });

    await expect(panel.getByText("全部模型未定价，无法计算成本趋势")).toBeVisible();
    const empty = panel.locator('[data-probe="model-cost-trend-empty"]');
    await expect(empty).toHaveAttribute("data-reason", "all-unpriced");
    await expect(empty).toContainText("2.0M token");
    await expect(empty).toContainText("gpt-5");
    await expect(panel.locator(CHART)).toHaveCount(0);
    await expect(panel.locator(AREA)).toHaveCount(0);
    await expect(panel.locator(LEGEND_ITEM)).toHaveCount(0);
    await expect(panel).not.toContainText("$0.00");
  });
});

test.describe("模型成本构成趋势 · 空态", () => {
  test.use({ scenario: staleActivityScenario() });

  test("区间内没有会话：一整块说明，不画空图", async ({ page }) => {
    await openUsage(page);
    const panel = panelOf(page);
    await expect(panel).toBeVisible({ timeout: READY });

    await expect(panel.getByText("所选区间没有会话记录")).toBeVisible();
    await expect(panel.locator('[data-probe="model-cost-trend-empty"]')).toHaveAttribute(
      "data-reason",
      "no-records"
    );
    await expect(panel.locator(CHART)).toHaveCount(0);
    await expect(panel.locator(LEGEND_ITEM)).toHaveCount(0);
  });
});
