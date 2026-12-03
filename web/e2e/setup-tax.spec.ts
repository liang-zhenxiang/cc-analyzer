import type { Page } from "@playwright/test";
import {
  expect,
  recentActivityScenario,
  SETUP_TAX_EXPECT,
  setupTaxScenario,
  test
} from "./fixtures";

/**
 * 请求固定开销（Issue #420）的端到端回归。
 *
 * 夹具里有 2 种被请求引用的形状、27 条 api-request（1 条缺记录、1 条旧日志
 * 无 hash）、6 个带首个响应 usage 的会话、110 次工具调用。断言落在用户真正
 * 看到的三处：主读数（估算 vs 实测）、覆盖率、零调用清单。
 */

const DASHBOARD = "用量总览";
const CARD = "请求固定开销";

async function openUsageWithTax(page: Page) {
  await page.goto("/");
  await page.getByRole("tab", { name: DASHBOARD }).click();
  const card = page.getByRole("region", { name: CARD });
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.scrollIntoViewIfNeeded();
  return card;
}

test.describe("请求固定开销", () => {
  test.use({ scenario: setupTaxScenario() });

  test("主读数：估算带区间与圆点，实测是单值", async ({ page }) => {
    await openUsageWithTax(page);
    // data-probe 在 region 外层的包裹 div 上（页面用它做截图与探针锚点）。
    await expect(page.locator('[data-probe="setup-tax"]')).toHaveCount(1);

    // 表头覆盖率：27 条请求、92.6% 关联（25/27）。
    const coverage = page.locator('[data-probe="setup-tax-coverage"]');
    await expect(coverage).toContainText(`${SETUP_TAX_EXPECT.totalRequests}`);
    await expect(coverage).toContainText("覆盖 92.6%");

    // 估算：区间 + 约 + 可见「估算」+ 琥珀圆点；aria-label 拼全 low/high。
    const estimate = page.locator('[data-probe="setup-tax-estimate"]');
    const low = SETUP_TAX_EXPECT.estimateLow.toLocaleString("en-US");
    const high = SETUP_TAX_EXPECT.estimateHigh.toLocaleString("en-US");
    await expect(estimate).toHaveAttribute("data-kind", "estimate");
    await expect(estimate).toHaveAttribute("aria-label", `约 ${low} 到 ${high} token，估算`);
    await expect(estimate).toContainText("约");
    await expect(estimate).toContainText("token");
    await expect(
      page.locator('[aria-label^="数据来源：按字符数估算"]')
    ).toHaveCount(1);

    // 实测：单值、无约、无区间。
    const measured = page.locator('[data-probe="setup-tax-measured"]');
    await expect(measured).toHaveAttribute("data-kind", "measured");
    await expect(measured).toHaveAttribute(
      "aria-label",
      `${SETUP_TAX_EXPECT.measuredMedian.toLocaleString("en-US")} token，实测，中位`
    );
    await expect(measured).toContainText(
      SETUP_TAX_EXPECT.measuredMedian.toLocaleString("en-US")
    );
    await expect(measured).not.toContainText("约");

    // 并列口径契约常显。
    await expect(page.locator('[data-probe="setup-tax-note"]')).toContainText(
      "包含它自己的固定部分与第一条消息"
    );
  });

  test("来源构成与零调用清单来自真实夹具", async ({ page }) => {
    const card = await openUsageWithTax(page);

    const groups = card.locator("[data-group]");
    await expect(groups).toHaveCount(SETUP_TAX_EXPECT.groups.length);
    for (let index = 0; index < SETUP_TAX_EXPECT.groups.length; index += 1) {
      await expect(groups.nth(index)).toHaveAttribute(
        "data-group",
        SETUP_TAX_EXPECT.groups[index]
      );
    }

    // system 两块：base + mixed。
    await expect(card.locator("[data-system-block]")).toHaveCount(
      SETUP_TAX_EXPECT.systemBlocks
    );
    await expect(card.locator('[data-block-kind="base"]')).toHaveCount(1);
    await expect(card.locator('[data-block-kind="mixed"]')).toHaveCount(1);

    // 零调用：整台 pencil server 合并成一行，context7 只列零调用的单个工具。
    const unused = card.locator('[data-probe="setup-tax-unused"]');
    await expect(unused.locator("[data-unused-item]")).toHaveCount(
      SETUP_TAX_EXPECT.unusedRows
    );
    await expect(unused.locator('[data-unused-kind="mcp-server"]')).toHaveCount(1);
    await expect(unused.locator("[data-unused-item]").first()).toContainText("pencil（MCP）");
    await expect(unused).toContainText("query-docs");
    await expect(unused).toContainText("0 次");
    await expect(unused).toContainText(`另有 ${SETUP_TAX_EXPECT.hiddenUnused} 项未列出`);
  });

  test("全部工具：展开、上限内、Escape 收起且焦点回按钮", async ({ page }) => {
    await openUsageWithTax(page);

    const toggle = page.locator('[data-probe="setup-tax-tools-toggle"]');
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");

    const table = page.locator('[data-probe="setup-tax-tools"]');
    await expect(table).toBeVisible();
    await expect(table.locator("[data-tool-row]")).toHaveCount(10);
    // 长 MCP 全名不进可见文本，但 title 保留。
    await expect(
      table.locator('[data-tool-row] th[title="mcp__context7__resolve-library-id"]')
    ).toHaveCount(1);

    await page.keyboard.press("Escape");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(table).toBeHidden();
    await expect(toggle).toBeFocused();
  });

  test("窗口切 7 / 90 天重算，不报错", async ({ page }) => {
    const card = await openUsageWithTax(page);
    await page.getByRole("tab", { name: "近 7 天" }).click();
    await expect(card).toBeVisible();
    await expect(page.locator('[data-probe="setup-tax-coverage"]')).toContainText("覆盖 92.6%");

    await page.getByRole("tab", { name: "近 90 天" }).click();
    await expect(card).toBeVisible();
    await expect(page.locator('[data-probe="setup-tax-coverage"]')).toContainText("覆盖 92.6%");
  });

  test("DOM 不含形状原文与 shapeHash", async ({ page }) => {
    await openUsageWithTax(page);
    const html = await page.locator('[data-probe="setup-tax"]').innerHTML();
    expect(html).not.toContain(SETUP_TAX_EXPECT.sentinel);
    for (const hash of SETUP_TAX_EXPECT.hashes) {
      expect(html).not.toContain(hash);
    }
  });

  test("130% 字号 + 960 宽：两栏塌成单列，无横向溢出", async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem("cca-font-scale", "1.3");
    });
    await page.setViewportSize({ width: 960, height: 640 });
    const card = await openUsageWithTax(page);

    const readoutsColumns = await card
      .locator('[class*="readouts"]')
      .first()
      .evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length);
    expect(readoutsColumns).toBe(1);

    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);

    const box = await card.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x + box!.width).toBeLessThanOrEqual(960);
  });
});

test.describe("没有形状记录", () => {
  // 默认用量夹具里没有 api-request-shape：整卡不出现，但工具普查仍在——
  // 证明这是本卡的空态，不是整页空态。
  test.use({ scenario: recentActivityScenario() });

  test("卡片不存在，「工具与 Skill」照常渲染", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("tab", { name: DASHBOARD }).click();
    await expect(page.getByRole("region", { name: "工具与 Skill" })).toBeVisible({
      timeout: 15_000
    });
    await expect(page.getByRole("region", { name: CARD })).toHaveCount(0);
  });
});
