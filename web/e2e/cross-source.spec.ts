import { expect, test, codexScenario, recentActivityScenario, crossSourceScenario } from "./fixtures";

/**
 * 跨来源对比面板（Issue #463）的端到端：双来源 / 纯 Claude / 只有 Codex
 * 三条状态分支。两个引擎都跑（Chromium + WebKit）：WebKit 是 macOS Tauri
 * 的真实渲染引擎，`<details>` 的键盘展开与 SVG 柱体都在这里量。
 */

const DASHBOARD = "用量总览";
const READY = 30_000;

test.describe.configure({ timeout: 90_000 });

async function openUsage(page: import("@playwright/test").Page) {
  await page.goto("/");
  await page.getByRole("tab", { name: DASHBOARD }).click();
  await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: READY });
}

test.describe("双来源", () => {
  test.use({ scenario: crossSourceScenario() });

  test("并排显示两侧读数、分开的成本与共用纵轴的趋势", async ({ page }) => {
    await openUsage(page);

    const panel = page.locator('[data-probe="cross-source-panel"]');
    await expect(panel).toBeVisible({ timeout: READY });

    // 份额：61,600 : 30,800 → 67% / 33%，合计 100。
    await expect(panel.getByText("Claude 67%", { exact: true })).toBeVisible();
    await expect(panel.getByText("33% Codex", { exact: true })).toBeVisible();
    await expect(panel.getByText("按 token 占比", { exact: true })).toBeVisible();

    // 来源名是可见文本，不是只存在于 aria-label。
    const sides = panel.locator('[data-probe="cross-source-side"]');
    await expect(sides).toHaveCount(2);
    await expect(sides.nth(0)).toContainText("Claude");
    await expect(sides.nth(0)).toContainText("61,600");
    await expect(sides.nth(1)).toContainText("Codex");
    await expect(sides.nth(1)).toContainText("30,800");

    // 成本分开：Claude 有价、Codex 未定价；没有合计金额。
    const costs = panel.locator('[data-probe="cross-source-cost"]');
    await expect(costs).toHaveCount(2);
    await expect(costs.nth(0)).toHaveAttribute("data-priced", "true");
    await expect(costs.nth(0)).toContainText("$");
    await expect(costs.nth(1)).toHaveAttribute("data-priced", "false");
    await expect(costs.nth(1)).toContainText("未定价");
    await expect(panel.getByText("合计", { exact: true })).toHaveCount(0);

    // 模型：两侧各 Top 3，未定价标记可见。
    const modelColumns = panel.locator('[data-probe="cross-source-models"] > div');
    await expect(modelColumns).toHaveCount(2);
    await expect(modelColumns.nth(0)).toContainText("Claude · 占本来源");
    await expect(modelColumns.nth(1)).toContainText("Codex · 占本来源");
    await expect(modelColumns.nth(1)).toContainText("未定价");

    // 趋势两轨共用纵轴，行标签常显。
    const chart = panel.locator('[data-probe="cross-source-trend"]');
    await expect(chart).toBeVisible();
    await expect(chart).toHaveAttribute("aria-label", /Claude 与 Codex 两条轨共用纵轴/);
    await expect(panel.getByText("两侧共用纵轴", { exact: true })).toBeVisible();
  });

  test("「查看按天读数」键盘可展开，表格行数等于窗口天数", async ({ page }) => {
    await openUsage(page);
    const panel = page.locator('[data-probe="cross-source-panel"]');
    await expect(panel).toBeVisible({ timeout: READY });

    const scope = panel.getByText(/^近 \d+ 天$/);
    await expect(scope).toBeVisible();
    const days = Number((await scope.textContent())?.match(/\d+/)?.[0] ?? "0");
    expect(days).toBeGreaterThan(0);

    const details = panel.locator('[data-probe="cross-source-day-table"]');
    await expect(details).not.toHaveAttribute("open", "");
    const summary = details.locator("summary");
    await summary.focus();
    await page.keyboard.press("Enter");
    await expect(details).toHaveAttribute("open", "");
    await expect(details.locator("caption")).toHaveText("按天 token 读数（本地日）");
    await expect(details.locator("tbody tr")).toHaveCount(days);
    await expect(details.locator("thead th")).toHaveText(["日期", "Claude", "Codex"]);
  });

  test("960px + 130% 字号不横向溢出，窄容器塌成单列", async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem("cca-font-scale", "1.3");
    });
    await page.setViewportSize({ width: 960, height: 900 });
    await openUsage(page);

    const panel = page.locator('[data-probe="cross-source-panel"]');
    await expect(panel).toBeVisible({ timeout: READY });

    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);

    // 面板宽度降到 720 以下：两栏塌成一列（容器查询，不靠 JS 断点）。
    await page.setViewportSize({ width: 700, height: 900 });
    await expect
      .poll(async () =>
        page
          .locator('[data-probe="cross-source-sides"]')
          .evaluate(
            (element) => getComputedStyle(element).gridTemplateColumns.split(" ").length
          )
      )
      .toBe(1);
    const narrowOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth
    }));
    expect(narrowOverflow.scrollWidth).toBeLessThanOrEqual(narrowOverflow.clientWidth);
  });

  test("高对比度下趋势柱加粗描边、份额条有内描边", async ({ page }) => {
    await page.addInitScript(() => {
      try {
        window.localStorage.setItem("cca-contrast", "high");
      } catch {
        // 隐私模式下 localStorage 不可用；没有它这条用例会跳过断言，不静默通过。
      }
    });
    await openUsage(page);

    const panel = page.locator('[data-probe="cross-source-panel"]');
    await expect(panel).toBeVisible({ timeout: READY });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.getAttribute("data-contrast")))
      .toBe("high");

    const stroke = await panel
      .locator("rect")
      .first()
      .evaluate((element) => getComputedStyle(element).strokeWidth);
    expect(stroke).toBe("2px");

    const trackShadow = await panel
      .locator('[data-probe="cross-source-share"] span[class*="shareTrack"]')
      .evaluate((element) => getComputedStyle(element).boxShadow);
    expect(trackShadow).not.toBe("none");
  });
});

test.describe("纯 Claude", () => {
  test.use({ scenario: recentActivityScenario() });

  test("面板整块不存在，页面不留空槽", async ({ page }) => {
    await openUsage(page);
    await expect(page.locator('[data-probe="cross-source-panel"]')).toHaveCount(0);
    await expect(page.getByLabel("跨来源对比")).toHaveCount(0);
    await expect(page.getByText("跨来源对比", { exact: true })).toHaveCount(0);
  });
});

test.describe("只有 Codex", () => {
  test.use({ scenario: codexScenario() });

  test("单列单轨 + 说明句，不画 100% 份额条", async ({ page }) => {
    await openUsage(page);

    const panel = page.locator('[data-probe="cross-source-panel"]');
    await expect(panel).toBeVisible({ timeout: READY });
    await expect(
      panel.getByText("本窗口只有 Codex 数据，暂无可比来源。", { exact: true })
    ).toBeVisible();
    await expect(panel.locator('[data-probe="cross-source-share"]')).toHaveCount(0);

    const sides = panel.locator('[data-probe="cross-source-side"]');
    await expect(sides).toHaveCount(1);
    await expect(sides.nth(0)).toContainText("Codex");
    await expect(sides.nth(0)).not.toContainText("Claude");
    await expect(panel.locator('[data-probe="cross-source-trend"]')).not.toContainText("Claude");

    // 按天表只有「日期 + Codex」两列。
    const details = panel.locator('[data-probe="cross-source-day-table"]');
    await details.locator("summary").click();
    await expect(details.locator("thead th")).toHaveText(["日期", "Codex"]);
  });
});
