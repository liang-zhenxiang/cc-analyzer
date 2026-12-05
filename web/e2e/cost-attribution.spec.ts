import type { Page } from "@playwright/test";
import { test, expect, costAttributionScenario, checkupInsufficientScenario } from "./fixtures";

/**
 * 成本归因（Issue #429）端到端：真实构建产物 + 打桩文件系统。
 *
 * 两个场景各自回答一个问题：
 * - `costAttributionScenario`：6 段同规模同项目会话 → 卡片给出四行对照与
 *   「缓存写入是同类中位数 4.0 倍」的结论，切换会话后结论跟着换；
 * - `checkupInsufficientScenario`：4 段会话 → 低于 5 个的样本门槛，显示
 *   「不做判断」而不是编一条基线。
 */

async function openAttribution(page: Page) {
  await page.goto("/");
  await page.getByRole("tab", { name: "用量总览", exact: true }).click();
  await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: 15_000 });
  const card = page.getByRole("region", { name: "成本归因" });
  await expect(card).toBeVisible();
  return card;
}

test.describe("成本归因 · 样本充足", () => {
  test.use({ scenario: costAttributionScenario() });

  test("默认选中成本最高的会话，四类科目与最离群项结论齐全", async ({ page }) => {
    const card = await openAttribution(page);

    const select = card.getByRole("combobox", { name: "会话" });
    await expect(select).toBeVisible();
    // 目标会话（缓存写入偏高）成本最高，所以排在选择器第一项并被默认选中。
    // `inputs` 的下标由扫描顺序决定（不是夹具声明顺序），这里只断言「第一项」，
    // 不写死某个下标。
    const firstOption = select.locator("option").nth(0);
    await expect(firstOption).toContainText("ca-target-0001");
    const firstValue = await firstOption.getAttribute("value");
    expect(firstValue).not.toBeNull();
    await expect(select).toHaveValue(firstValue!);

    const rows = card.locator("[data-probe='cost-attribution-row']");
    await expect(rows).toHaveCount(4);
    await expect(card.getByRole("columnheader", { name: "组中位" })).toBeVisible();
    await expect(card.getByRole("columnheader", { name: "倍数" })).toBeVisible();

    await expect(card.getByText(/5 个可比会话/)).toBeVisible();
    await expect(card.locator("[data-probe='cost-attribution-conclusion']")).toHaveText(
      "缓存写入占 52.2%，是同规模会话中位数 13.1% 的 4.0 倍。"
    );
    // 最离群项在表里也被标出来（只加字重，不改语义）。
    await expect(card.locator("[data-outlier='true']")).toHaveCount(1);
  });

  test("切换会话后结论跟着换（同类之间没有离群项）", async ({ page }) => {
    const card = await openAttribution(page);
    const select = card.getByRole("combobox", { name: "会话" });

    const options = select.locator("option");
    await expect(options).toHaveCount(6);
    const peerValue = await options.nth(1).getAttribute("value");
    expect(peerValue).not.toBeNull();

    await select.selectOption(peerValue!);
    await expect(select).toHaveValue(peerValue!);
    await expect(card.locator("[data-probe='cost-attribution-conclusion']")).toHaveText(
      "四类科目的占比与同类会话中位数接近，没有明显离群项。"
    );
    await expect(card.locator("[data-outlier='true']")).toHaveCount(0);
  });
});

test.describe("成本归因 · 样本不足", () => {
  test.use({ scenario: checkupInsufficientScenario() });

  test("可比会话不足 5 个时明确说不做判断", async ({ page }) => {
    const card = await openAttribution(page);

    await expect(card.locator("[data-probe='cost-attribution-reason']")).toHaveText(
      "可比的会话只有 3 个（需要至少 5 个），不做判断。"
    );
    await expect(card.locator("[data-probe='cost-attribution-table']")).toHaveCount(0);
    // 选择器仍在：用户仍能看到有哪些会话，只是不给基线。
    await expect(card.getByRole("combobox", { name: "会话" })).toBeVisible();
  });
});
