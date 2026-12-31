import type { Page } from "@playwright/test";
import { test, expect, defaultScenario } from "./fixtures";

/**
 * 全局搜索历史（Issue #571）的端到端闭环（Chromium + WebKit）。
 *
 * 打开搜索 → 空查询关闭不记录 → 输入查询并选择结果（记录）→ 重新打开看到
 * 「最近搜索」→ 点击回填并出结果 → 再搜一条后 Esc 关闭（记录第二条）→
 * 删除单条 → 清空二次确认（取消不删 / 确认清空）→ 刷新后为空。
 * 同时验证 localStorage 键 `cca-search-history-v1` 的形状与隐私（只存查询词，
 * 不出现本机路径）。
 */

const HISTORY_KEY = "cca-search-history-v1";

async function openPalette(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "全局搜索" }).click();
  const dialog = page.getByRole("dialog", { name: "全局搜索" });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function openPaletteFromCurrentPage(page: Page) {
  await page.getByRole("button", { name: "全局搜索" }).click();
  const dialog = page.getByRole("dialog", { name: "全局搜索" });
  await expect(dialog).toBeVisible();
  return dialog;
}

const historyBlock = (page: Page) => page.locator('[data-probe="search-history"]');
const historyItems = (page: Page) => page.locator('[data-probe="search-history-item"]');
const storedHistory = (page: Page) =>
  page.evaluate((key) => {
    const raw = window.localStorage.getItem(key);
    return raw === null ? null : JSON.parse(raw);
  }, HISTORY_KEY);

test.describe("全局搜索 · 搜索历史（Issue #571）", () => {
  test.use({ scenario: defaultScenario() });

  test("记录 / 回填 / 删除 / 清空二次确认 / 刷新后为空，且只存查询词", async ({ page }) => {
    // 1. 空查询关闭不记录。
    await openPalette(page);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "全局搜索" })).toBeHidden();
    expect(await storedHistory(page)).toBeNull();

    // 2. 输入查询（未关闭前不记录）并选择结果 → 记录一条。
    await openPaletteFromCurrentPage(page);
    const input = page.getByLabel("搜索会话记录");
    await input.fill("分析解析器");
    expect(await storedHistory(page)).toBeNull();
    const firstItem = page.locator("[data-item-index='0']");
    await expect(firstItem).toBeVisible({ timeout: 15_000 });
    await firstItem.click();
    await expect(page.getByRole("dialog", { name: "全局搜索" })).toBeHidden();

    const afterSelect = await storedHistory(page);
    expect(afterSelect).toHaveLength(1);
    expect(afterSelect[0].query).toBe("分析解析器");
    expect(typeof afterSelect[0].at).toBe("number");
    expect(afterSelect[0].at).toBeGreaterThan(0);
    expect(Object.keys(afterSelect[0]).sort()).toEqual(["at", "query"]);
    // 隐私：历史只存查询词，不含本机路径。
    expect(JSON.stringify(afterSelect)).not.toContain("/Users");
    expect(JSON.stringify(afterSelect)).not.toContain(".jsonl");

    // 3. 重新打开：空查询看到「最近搜索」与刚才的词；点击回填并出结果。
    await openPaletteFromCurrentPage(page);
    await expect(historyBlock(page)).toBeVisible();
    await expect(historyItems(page)).toHaveCount(1);
    const item = historyItems(page).first();
    await expect(item).toHaveAttribute("data-query", "分析解析器");
    await expect(item).toHaveAttribute("title", "分析解析器");
    await expect(historyBlock(page)).not.toContainText("/Users");

    await item.click();
    await expect(page.getByLabel("搜索会话记录")).toHaveValue("分析解析器");
    await expect(page.locator("[data-item-index='0']")).toBeVisible({ timeout: 15_000 });

    // 4. 再搜一条并 Esc 关闭 → 记录第二条，最新在前。
    const inputAgain = page.getByLabel("搜索会话记录");
    await inputAgain.fill("构建失败");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "全局搜索" })).toBeHidden();
    expect((await storedHistory(page)).map((entry: { query: string }) => entry.query)).toEqual([
      "构建失败",
      "分析解析器"
    ]);

    await openPaletteFromCurrentPage(page);
    await expect(historyItems(page)).toHaveCount(2);
    await expect(historyItems(page).first()).toHaveAttribute("data-query", "构建失败");

    // 5. 删除单条：只删该条，不触发回填。
    await page.getByRole("button", { name: "删除搜索历史 构建失败" }).click();
    await expect(historyItems(page)).toHaveCount(1);
    await expect(historyItems(page).first()).toHaveAttribute("data-query", "分析解析器");
    await expect(page.getByLabel("搜索会话记录")).toHaveValue("");
    expect((await storedHistory(page)).map((entry: { query: string }) => entry.query)).toEqual([
      "分析解析器"
    ]);

    // 6. 清空二次确认：取消不删，确认后清空。
    const clearButton = page.locator('[data-probe="search-history-clear"]');
    await expect(clearButton).toHaveText("清空");
    await clearButton.click();
    await expect(clearButton).toHaveText("确认清空");
    await expect(page.getByRole("button", { name: "取消" })).toBeVisible();
    await expect(historyItems(page)).toHaveCount(1);
    await page.getByRole("button", { name: "取消" }).click();
    await expect(clearButton).toHaveText("清空");
    await expect(historyItems(page)).toHaveCount(1);

    await clearButton.click();
    await clearButton.click();
    await expect(historyBlock(page)).toHaveCount(0);
    expect(await storedHistory(page)).toEqual([]);
    await page.keyboard.press("Escape");

    // 7. 刷新后仍为空。
    await page.reload();
    await openPaletteFromCurrentPage(page);
    await expect(historyBlock(page)).toHaveCount(0);
    expect(await storedHistory(page)).toEqual([]);
  });
});
