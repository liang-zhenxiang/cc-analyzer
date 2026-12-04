import { test, expect, costProvenanceScenario, COST_PROVENANCE } from "./fixtures";
import type { Page } from "@playwright/test";
import { sessionItems } from "./selectors";

/**
 * 成本口径分层（Issue #422）的端到端验收。
 *
 * 三个会话分别落在三种互斥口径上（记录 / 计算 / 无法定价），期望值来自
 * `COST_PROVENANCE` 与夹具本身，不读界面回填：
 * - 记录会话带两条**累计快照**（0.50 → 0.84），显示 0.84 而不是 1.34；
 * - 计算会话 2M input × $3/M = $6.00；
 * - 窗口 token 6.5M → 最大余数法 23% / 31% / 46%。
 */

async function openUsage(page: Page) {
  await page.goto("/");
  await page.getByRole("tab", { name: "用量总览" }).click();
  await expect(page.locator('[data-probe="kpi-cost-basis"]')).toBeVisible({
    timeout: 15_000
  });
}

async function openLedger(page: Page, cwd: string) {
  await page.goto("/");
  // 页面标签会持久化：上一段用例停在「用量总览」时，刷新后侧栏并不在场。
  await page.getByRole("tab", { name: "会话分析" }).click();
  await page.getByPlaceholder("搜会话 ID 或目录…").fill(cwd);
  await sessionItems(page).first().click();
  await expect(page.getByLabel("会话图状态")).toContainText("会话图已加载", {
    timeout: 15_000
  });
  await page.getByRole("tab", { name: "账单", exact: true }).click();
  await expect(page.locator("[data-probe='cost-root']")).toBeVisible();
}

async function openSettings(page: Page) {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const panel = page.getByRole("region", { name: "设置" });
  await expect(panel).toBeVisible();
  return panel;
}

function basisRow(page: Page, basis: "recorded" | "calculated" | "unpriced") {
  // 必须带 data-probe：口径标签（CostBasisTag）自己也有 `data-basis`。
  return page.locator(
    `[data-probe="cost-provenance"] [data-probe="cost-basis"][data-basis="${basis}"]`
  );
}

function percentSum(items: Array<string>): number {
  return items.reduce((sum, text) => {
    const match = /(\d+)%/.exec(text);
    return sum + (match ? Number(match[1]) : NaN);
  }, 0);
}

test.describe("成本口径分层", () => {
  test.use({ scenario: costProvenanceScenario() });

  test("KPI 口径带：记录 / 计算 / 无法定价按 token 合计 100%，整行且无横向溢出", async ({
    page
  }) => {
    await openUsage(page);

    const band = page.locator('[data-probe="kpi-cost-basis"]');
    await expect(band).toBeVisible();
    await expect(band).toContainText("按 token 占比 · 不是金额占比");

    const items = band.locator('[data-probe="kpi-cost-basis-item"]');
    await expect(items).toHaveCount(3);
    const texts = await items.allInnerTexts();
    expect(percentSum(texts)).toBe(100);

    await expect(items.nth(0)).toContainText(`记录 ${COST_PROVENANCE.percents.recorded}%`);
    await expect(items.nth(1)).toContainText(`计算 ${COST_PROVENANCE.percents.calculated}%`);
    await expect(items.nth(2)).toContainText(`无法定价 ${COST_PROVENANCE.percents.unpriced}%`);
    // 分隔符本身带空格：`23% · 1 个会话`，不是 `23%· 1 个会话`。
    await expect(items.nth(0)).toContainText(
      `记录 ${COST_PROVENANCE.percents.recorded}% · 1 个会话`
    );
    await expect(items.nth(2)).toContainText("3.0M token");

    await expect(band.locator('[data-probe="kpi-cost-basis-bar"]')).toHaveAttribute(
      "aria-hidden",
      "true"
    );
    const noOverflow = await page.evaluate(() => {
      const doc = document.scrollingElement as HTMLElement;
      return doc.scrollWidth <= doc.clientWidth + 1;
    });
    expect(noOverflow).toBe(true);
  });

  test("会话账单：记录与计算两行并列、常显契约，快照不求和也不泄漏明细", async ({ page }) => {
    await openLedger(page, COST_PROVENANCE.recorded.cwd);

    const block = page.locator('[data-probe="cost-provenance"]');
    await expect(block).toBeVisible();
    await expect(block).toContainText("同一段会话的两种成本口径");
    await expect(block).toContainText("两个数字可以不同，这不是错误");
    await expect(block).toContainText("两个数字都不是账单");

    const recorded = basisRow(page, "recorded");
    await expect(recorded).toBeVisible();
    await expect(recorded).toContainText("Claude Code 记录");
    await expect(recorded).toContainText(COST_PROVENANCE.recorded.amount);
    // 写入时刻来自 cost-state 记录自身的事件时间戳（不是 startTime）。
    await expect(recorded).toContainText(/写入于 \d{2}:\d{2}/);
    // 两条累计快照不是增量：0.5 + 0.84 = 1.34 不得出现。
    await expect(recorded).not.toContainText("$1.34");
    await expect(recorded).toContainText("工具标记了未定价模型");

    const calculated = basisRow(page, "calculated");
    await expect(calculated).toContainText("按定价快照折算");
    await expect(calculated).toContainText("$3.00");

    const unpriced = basisRow(page, "unpriced");
    await expect(unpriced).toContainText(
      `${COST_PROVENANCE.recordedUnpricedCalls} 次调用`
    );
    await expect(unpriced).toContainText("500,000 token");
    await expect(unpriced).toContainText("未计入上面的折算");

    // 会话内容（modelUsage / startTime / 合成哨兵）不得进入 DOM。
    const html = await block.innerHTML();
    expect(html).not.toContain("modelUsage");
    expect(html).not.toContain("startTime");
    expect(html).not.toContain("cost-prov-sentinel-model");
  });

  test("无 cost-state：只有计算行，不写 — 或 $0.00 冒充记录", async ({ page }) => {
    await openLedger(page, COST_PROVENANCE.calculated.cwd);

    const block = page.locator('[data-probe="cost-provenance"]');
    await expect(block).toContainText("本会话日志没有成本记录（cost-state）");
    await expect(basisRow(page, "recorded")).toHaveCount(0);
    const calculated = basisRow(page, "calculated");
    await expect(calculated).toBeVisible();
    await expect(calculated).toContainText(COST_PROVENANCE.calculated.amount);
    await expect(block).not.toContainText("$0.00");
  });

  test("订阅开关：只挂文字标签，金额与勾选前逐字相同；取消后标签消失", async ({ page }) => {
    await openUsage(page);
    const kpi = page.locator('[data-probe="kpi-cost"]');
    const before = (await kpi.locator("span").nth(1).innerText()).trim();
    expect(before).toMatch(/^\$\d/);

    const panel = await openSettings(page);
    const toggle = panel.locator('[data-probe="subscription-toggle"]');
    await expect(toggle).not.toBeChecked();
    await toggle.check();
    await expect(toggle).toBeChecked();
    await page.getByRole("button", { name: "关闭" }).click();

    // KPI：金额一字不改，只多一枚标签。
    const afterRaw = (await kpi.locator("span").nth(1).innerText()).trim();
    const after = afterRaw.replace(/\s*订阅内 · 边际成本 \$0\s*/, "").trim();
    expect(after).toBe(before);
    const kpiTags = page.locator('[data-probe="cost-subscription-tag"]');
    await expect(kpiTags).toHaveCount(1);
    await expect(kpiTags.first()).toHaveText("订阅内 · 边际成本 $0");
    await expect(kpi).not.toContainText("$0.00");

    // 会话账单：记录行与计算行各一枚；金额仍按 API 标价。
    await openLedger(page, COST_PROVENANCE.recorded.cwd);
    await expect(page.locator('[data-probe="cost-subscription-tag"]')).toHaveCount(2);
    await expect(basisRow(page, "recorded")).toContainText(COST_PROVENANCE.recorded.amount);
    await expect(basisRow(page, "calculated")).toContainText("$3.00");
    await expect(basisRow(page, "recorded")).toContainText("订阅内 · 边际成本 $0");

    // 取消勾选 → 标签消失（设置浮层从会话页打开也可以）。
    const panelAgain = await openSettings(page);
    await panelAgain.locator('[data-probe="subscription-toggle"]').uncheck();
    await page.getByRole("button", { name: "关闭" }).click();
    await expect(page.locator('[data-probe="cost-subscription-tag"]')).toHaveCount(0);
  });

  test("切 7 / 30 / 90 天窗口：口径带重算且百分比之和恒为 100", async ({ page }) => {
    await openUsage(page);
    for (const label of ["近 7 天", "近 90 天", "近 30 天"]) {
      await page.getByRole("tab", { name: label }).click();
      const items = page.locator('[data-probe="kpi-cost-basis-item"]');
      await expect(items).toHaveCount(3);
      expect(percentSum(await items.allInnerTexts())).toBe(100);
    }
  });
});

test.describe("成本口径分层 · 960 窄窗与 130% 字号", () => {
  test.use({ scenario: costProvenanceScenario(), viewport: { width: 960, height: 640 } });

  test("KPI 带整行、图例换行；会话口径块标签列不挤压，订阅标签不撞出卡片", async ({
    page
  }) => {
    await openUsage(page);
    await page.evaluate(() => {
      document.documentElement.style.setProperty("--font-scale", "1.3");
    });
    await page.waitForTimeout(200);

    const band = page.locator('[data-probe="kpi-cost-basis"]');
    await expect(band).toBeVisible();
    expect(percentSum(await band.locator('[data-probe="kpi-cost-basis-item"]').allInnerTexts())).toBe(
      100
    );
    expect(
      await page.evaluate(() => {
        const doc = document.scrollingElement as HTMLElement;
        return doc.scrollWidth <= doc.clientWidth + 1;
      })
    ).toBe(true);

    await openLedger(page, COST_PROVENANCE.recorded.cwd);
    await page.evaluate(() => {
      document.documentElement.style.setProperty("--font-scale", "1.3");
    });
    // 订阅标签是「不撞出卡片」的最坏情况：两枚同时挂在金额后面。
    const panel = await openSettings(page);
    await panel.locator('[data-probe="subscription-toggle"]').check();
    await page.getByRole("button", { name: "关闭" }).click();
    await page.waitForTimeout(200);

    const block = page.locator('[data-probe="cost-provenance"]');
    await expect(block).toBeVisible();
    await expect(block.locator('[data-probe="cost-subscription-tag"]')).toHaveCount(2);

    // 标签列固定 132px（不随字号缩放）：130% 下金额不会掉到第二行。
    // 记录会话有记录 / 计算 / 无法定价三行；标签列在 130% 下仍是 132px。
    const labelWidths = await block
      .locator('[data-probe="cost-basis"] > dt')
      .evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().width));
    expect(labelWidths.length).toBe(3);
    for (const width of labelWidths) expect(Math.abs(width - 132)).toBeLessThanOrEqual(1);

    // 块内没有横向溢出，订阅标签的右沿不出卡片。
    const fits = await block.evaluate((node) => {
      const scroller = node as HTMLElement;
      const card = scroller.closest("[class*='root']") as HTMLElement | null;
      const cardRight = (card ?? scroller).getBoundingClientRect().right;
      const tags = [...scroller.querySelectorAll('[data-probe="cost-subscription-tag"]')];
      return (
        scroller.scrollWidth <= scroller.clientWidth + 1 &&
        tags.every((tag) => tag.getBoundingClientRect().right <= cardRight + 1)
      );
    });
    expect(fits).toBe(true);
  });
});
