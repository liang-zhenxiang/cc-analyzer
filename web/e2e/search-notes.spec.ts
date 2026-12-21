import type { Page } from "@playwright/test";
import { test, expect, recentActivityScenario } from "./fixtures";

/**
 * 全局搜索纳入会话备注与标签（Issue #523）的端到端闭环。
 *
 * 双引擎都跑：会话页写备注与标签 → ⌘K 经命令面板打开全局搜索 → 命中
 * 「备注与标签」来源 → 点击只落到会话（不定位记录）→ 清除后搜索不再命中。
 */

const SESSION_CWD = "/repo/usage-models";
// 与 session-notes.spec 同一个会话：recentActivityScenario 平移后仍在列表里。
const NOTE_TEXT = "备注专属词排查导出";
const TAGS = ["回归", "导出验收"];

function demoRow(page: Page) {
  return page
    .getByLabel("会话列表", { exact: true })
    .locator(`[role="button"][title="${SESSION_CWD}"]`);
}

async function openDemoSession(page: Page) {
  const row = demoRow(page);
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.click();
  await expect(page.locator('[data-probe="session-notes-trigger"]')).toBeVisible({ timeout: 15_000 });
}

function notesTrigger(page: Page) {
  return page.locator('[data-probe="session-notes-trigger"]');
}

async function openNotesPanel(page: Page) {
  await notesTrigger(page).click();
  const panel = page.getByRole("dialog", { name: "备注与标签" });
  await expect(panel).toBeVisible();
  return panel;
}

/** ⌘K 唤起命令面板，再执行其中的「全局搜索」命令。 */
async function openSearchViaShortcut(page: Page) {
  const search = page.getByRole("dialog", { name: "全局搜索" });
  const command = page.getByRole("dialog", { name: "命令面板" });
  await expect(async () => {
    await page.keyboard.press("Meta+K");
    await expect(command).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  await page.keyboard.type("全局搜索");
  await expect(command.getByRole("option").first()).toContainText("全局搜索");
  await page.keyboard.press("Enter");
  await expect(search).toBeVisible({ timeout: 10_000 });
  await expect(page.getByLabel("搜索会话记录")).toBeFocused();
  return search;
}

async function openSearchViaButton(page: Page) {
  await page.getByRole("button", { name: "全局搜索" }).click();
  const search = page.getByRole("dialog", { name: "全局搜索" });
  await expect(search).toBeVisible();
  return search;
}

const resultRows = (page: Page) => page.locator('[data-probe="search-result"]');
const statusLine = (page: Page) => page.locator('[data-probe="search-status"]');
const noteRow = (page: Page) =>
  resultRows(page)
    .filter({ has: page.locator('[data-probe="search-source"][data-source="note"]') })
    .first();

test.describe("全局搜索 · 备注与标签（Issue #523）", () => {
  test.use({ scenario: recentActivityScenario() });

  test("写备注与标签 → ⌘K 搜到并点击打开会话 → 清除后不再命中", async ({ page }) => {
    await page.goto("/");
    await openDemoSession(page);

    // 1. 在会话页写备注与标签。
    const panel = await openNotesPanel(page);
    await panel.getByRole("button", { name: "编辑" }).click();
    const editor = page.locator('[data-probe="session-notes-editor"]');
    await editor.getByLabel("备注").fill(NOTE_TEXT);
    const tagInput = editor.getByLabel("添加标签");
    for (const tag of TAGS) {
      await tagInput.fill(tag);
      await tagInput.press("Enter");
    }
    await editor.getByRole("button", { name: "保存" }).click();
    await expect(page.locator('[data-probe="session-notes-editor"]')).toHaveCount(0);
    await expect(notesTrigger(page)).toHaveAccessibleName("备注与标签 · 3");
    await page.keyboard.press("Escape");
    await expect(page.locator('[data-probe="session-notes"]')).toHaveCount(0);

    // 2. ⌘K → 命令面板 → 全局搜索；来源过滤条多出「备注与标签」一档。
    const search = await openSearchViaShortcut(page);
    await expect(
      search.locator('[data-probe="search-filter-chip"][data-source="note"]')
    ).toHaveText("备注与标签");
    await expect(
      search.locator('[data-probe="search-filter-chip"][data-source="note"]')
    ).toHaveAttribute("aria-pressed", "true");

    // 3. 搜备注文本：命中来源是「备注与标签」，片段带命中文本。
    const input = page.getByLabel("搜索会话记录");
    await input.fill("备注专属词");
    const row = noteRow(page);
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row.locator('[data-probe="search-source"]')).toHaveText("备注与标签");
    await expect(row).toHaveAttribute("aria-label", /^备注与标签：/);
    await expect(row).toContainText(NOTE_TEXT);
    await expect(page.getByRole("heading", { name: "usage-models" })).toBeVisible();

    // 4. 输入糖 `备注:` 同时匹配标签名，前缀不参与匹配。
    await input.fill("备注:导出验收");
    await expect(input).toHaveValue("导出验收");
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row).toContainText("标签：回归、导出验收");
    await expect(
      search.locator('[data-probe="search-filter-chip"][data-source="note"]')
    ).toHaveAttribute("aria-pressed", "true");
    await expect(
      search.locator('[data-probe="search-filter-chip"][data-source="assistant"]')
    ).toHaveAttribute("aria-pressed", "false");

    // 5. 点击结果：关面板、会话保持打开、备注指示仍在（只落到会话，不定位记录）。
    await row.click();
    await expect(search).toBeHidden();
    await expect(page.getByRole("tab", { name: "会话分析", exact: true })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await expect(page.getByLabel("会话图状态")).toContainText("会话图已加载", { timeout: 15_000 });
    await expect(notesTrigger(page)).toHaveAccessibleName("备注与标签 · 3");

    // 6. 清除备注与标签：搜索旧文本与旧标签都不再命中。
    const reopenedPanel = await openNotesPanel(page);
    await reopenedPanel.locator('[data-probe="session-notes-clear"]').click();
    await expect(reopenedPanel).toContainText("暂无备注与标签");
    await page.keyboard.press("Escape");

    const searchAgain = await openSearchViaButton(page);
    await page.getByLabel("搜索会话记录").fill("备注专属词");
    await expect(statusLine(page)).toContainText("没有匹配的记录", { timeout: 15_000 });
    await expect(resultRows(page)).toHaveCount(0);
    await page.getByLabel("搜索会话记录").fill("导出验收");
    await expect(statusLine(page)).toContainText("没有匹配的记录", { timeout: 15_000 });
    await expect(resultRows(page)).toHaveCount(0);
    await expect(searchAgain).toBeVisible();
  });
});
