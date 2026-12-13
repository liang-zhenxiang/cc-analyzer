import { expect, test, codexScenario, crossSourceScenario, recentActivityScenario } from "./fixtures";

/**
 * 跨来源统一时间轴（Issue #491）的端到端：双来源 / 纯 Claude 单泳道 /
 * 只有 Codex 单泳道，以及 960px + 130% 字号下的横向溢出。两个引擎都跑
 * （Chromium + WebKit）：WebKit 是 macOS Tauri 的真实渲染引擎，日期带的
 * 横向滚动与 SVG 柱体都在这里量。
 */

const DASHBOARD = "用量总览";
const READY = 30_000;
const PANEL = '[data-probe="cross-timeline-panel"]';
const DAY = '[data-probe="cross-timeline-day"]';
const CHART = '[data-probe="cross-timeline-chart"]';
const READOUT = '[data-probe="cross-timeline-readout"]';

test.describe.configure({ timeout: 90_000 });

async function openUsage(page: import("@playwright/test").Page) {
  await page.goto("/");
  await page.getByRole("tab", { name: DASHBOARD }).click();
  await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: READY });
}

test.describe("双来源", () => {
  test.use({ scenario: crossSourceScenario() });

  test("两条泳道、日期带切换后读数换成 Codex 当天的量", async ({ page }) => {
    await openUsage(page);

    const panel = page.locator(PANEL);
    await expect(panel).toBeVisible({ timeout: READY });

    const chart = panel.locator(CHART);
    await expect(chart).toBeVisible();
    await expect(chart).toHaveAttribute("aria-label", /上半泳道 Claude 实色/);
    await expect(chart).toHaveAttribute("aria-label", /下半泳道 Codex 斜纹/);
    await expect(chart).toHaveAttribute("aria-label", /共用同一刻度/);

    // 图例把「实色 / 斜纹」写成文字，颜色不是唯一载体。
    await expect(panel.getByText("Claude · 实色", { exact: true })).toBeVisible();
    await expect(panel.getByText("Codex · 斜纹", { exact: true })).toBeVisible();
    await expect(panel.getByText("10 分钟 / 柱 · 两条泳道共用左侧刻度")).toBeVisible();

    const days = panel.locator(DAY);
    const dayCount = await days.count();
    expect(dayCount).toBeGreaterThan(1);
    // 默认选中窗口里最近一个有 token 的日子；夹具的相对时间戳在跨午夜运行
    // 时可能落在昨天，所以不断言「一定是今天」，只断言恰好选中一格。
    await expect(panel.locator(`${DAY}[aria-selected="true"]`)).toHaveCount(1);
    // 默认日的上半泳道必须有 Claude 柱（夹具的 Claude 记录落在最近两天）。
    await expect(
      chart.locator('[data-probe="cross-timeline-bar"][data-source="claude"]')
    ).not.toHaveCount(0);

    // 默认日的 Codex 可能是 0（夹具的 Codex 在另一天），但读数行必须有两个来源。
    const readout = panel.locator(READOUT);
    await expect(readout).toBeVisible();
    const defaultCodex = readout.locator(
      '[data-probe="cross-timeline-readout-source"][data-source="codex"]'
    );
    await expect(defaultCodex).toContainText("Codex");

    // 找到 Codex 真正有量的那一天：日期带的完整 aria-label 里带非零 Codex
    // token。不假设「昨天」——夹具的 UTC 平移在极端时区可能落到另一天。
    let codexDayIndex = -1;
    for (let index = 0; index < dayCount; index += 1) {
      const label = (await days.nth(index).getAttribute("aria-label")) ?? "";
      if (/Codex [1-9][\d,]* token/.test(label)) {
        codexDayIndex = index;
        break;
      }
    }
    expect(codexDayIndex).toBeGreaterThanOrEqual(0);

    // 切到 Codex 有量的那天：下半泳道的读数必须变成非零。
    await days.nth(codexDayIndex).click();
    await expect(days.nth(codexDayIndex)).toHaveAttribute("aria-selected", "true");
    const codexReadout = readout.locator(
      '[data-probe="cross-timeline-readout-source"][data-source="codex"]'
    );
    await expect(codexReadout).toContainText(/[1-9][\d,]*token/);
    await expect(
      chart.locator('[data-probe="cross-timeline-bar"][data-source="codex"]')
    ).not.toHaveCount(0);

    // 键盘：聚焦图表后 Home 把读数带到当天第一桶。
    await chart.focus();
    await page.keyboard.press("Home");
    await expect(readout).toContainText("00:00–00:10");
    await page.keyboard.press("End");
    await expect(readout).toContainText("23:50–24:00");

    // 日期带键盘：选中格左右移动。
    const selected = panel.locator(`${DAY}[aria-selected="true"]`);
    await selected.focus();
    const before = await selected.getAttribute("data-day-index");
    await page.keyboard.press("Home");
    await expect(panel.locator(`${DAY}[data-day-index="0"]`)).toHaveAttribute(
      "aria-selected",
      "true"
    );
    expect(before).not.toBe("0");
  });

  test("960px + 130% 字号不横向溢出，日期带的滚动收在面板内部", async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem("cca-font-scale", "1.3");
    });
    await page.setViewportSize({ width: 960, height: 900 });
    await openUsage(page);

    const panel = page.locator(PANEL);
    await expect(panel).toBeVisible({ timeout: READY });
    await expect(page.locator(CHART)).toBeVisible();

    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);

    // 30 天 × 每格约 78px 必然超过面板宽度：滚动发生在日期带自己身上。
    const band = await panel
      .locator(DAY)
      .first()
      .evaluate((cell) => {
        const container = cell.parentElement as HTMLElement;
        const style = getComputedStyle(container);
        return {
          scrollWidth: container.scrollWidth,
          clientWidth: container.clientWidth,
          overflowX: style.overflowX
        };
      });
    expect(band.overflowX).toBe("auto");
    expect(band.scrollWidth).toBeGreaterThan(band.clientWidth);

    // 90 天档：日期带更长，仍然只在面板内部横向滚动，并默认滚到最近有读数的
    // 那一天（选中日）；文档本身不因 90 格而横向溢出。
    await page.getByRole("tab", { name: "近 90 天" }).click();
    await expect(panel.locator(DAY)).toHaveCount(90);
    await expect
      .poll(
        async () =>
          panel
            .locator(DAY)
            .first()
            .evaluate((cell) => (cell.parentElement as HTMLElement).scrollLeft)
      )
      .toBeGreaterThan(0);
    const ninetyOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth
    }));
    expect(ninetyOverflow.scrollWidth).toBeLessThanOrEqual(ninetyOverflow.clientWidth);

    // 面板本身不撑宽文档。
    const panelBox = await panel.boundingBox();
    expect(panelBox).not.toBeNull();
    expect(panelBox!.width).toBeLessThanOrEqual(960);
  });
});

test.describe("纯 Claude", () => {
  test.use({ scenario: recentActivityScenario() });

  test("单泳道 +「暂无可比来源」，不画空的 Codex 泳道", async ({ page }) => {
    await openUsage(page);

    const panel = page.locator(PANEL);
    await expect(panel).toBeVisible({ timeout: READY });
    await expect(
      panel.getByText("本窗口只有 Claude 数据，暂无可比来源。", { exact: true })
    ).toBeVisible();

    const chart = panel.locator(CHART);
    await expect(chart).toHaveAttribute("aria-label", /只有 Claude 一条泳道/);
    await expect(chart).not.toContainText("Codex");
    await expect(
      chart.locator('[data-probe="cross-timeline-bar"][data-source="codex"]')
    ).toHaveCount(0);
    await expect(
      panel.locator('[data-probe="cross-timeline-readout-source"][data-source="codex"]')
    ).toHaveCount(0);
    await expect(panel.getByText("Claude · 实色", { exact: true })).toBeVisible();
    await expect(panel.getByText("Codex · 斜纹", { exact: true })).toHaveCount(0);
  });
});

test.describe("只有 Codex", () => {
  test.use({ scenario: codexScenario() });

  test("单泳道并说明，不画空的 Claude 泳道", async ({ page }) => {
    await openUsage(page);

    const panel = page.locator(PANEL);
    await expect(panel).toBeVisible({ timeout: READY });
    await expect(
      panel.getByText("本窗口只有 Codex 数据，暂无可比来源。", { exact: true })
    ).toBeVisible();

    const chart = panel.locator(CHART);
    await expect(chart).toHaveAttribute("aria-label", /只有 Codex 一条泳道/);
    await expect(chart).not.toContainText("Claude");
    await expect(
      chart.locator('[data-probe="cross-timeline-bar"][data-source="claude"]')
    ).toHaveCount(0);
    await expect(
      panel.locator('[data-probe="cross-timeline-readout-source"][data-source="claude"]')
    ).toHaveCount(0);
  });
});
