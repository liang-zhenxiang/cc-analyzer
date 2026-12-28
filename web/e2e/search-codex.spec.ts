import type { Page } from "@playwright/test";
import { test, expect, crossSourceScenario } from "./fixtures";

/**
 * 全局搜索纳入 Codex 会话（Issue #555）的端到端闭环。
 *
 * 双引擎都跑：⌘K 经命令面板打开全局搜索 → 按模型 / 备注命中 Codex 会话 →
 * 来源过滤「Codex 会话」只留它 → 点击跳转到用量页、Codex 会话面板打开并展开
 * 该会话详情。第二条用例验证备注修改后旧文本不再命中。
 */

const CODEX_PATH =
  "/Users/e2e/.codex/sessions/2026/12/01/rollout-2026-12-01T10-00-00-codex-e2e-0001.jsonl";
const NOTE_KEY = "cca-session-notes-v1";

test.describe.configure({ timeout: 90_000 });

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
const codexRow = (page: Page) =>
  resultRows(page)
    .filter({ has: page.locator('[data-probe="search-source"][data-source="codex"]') })
    .first();
const chip = (page: Page, source: string) =>
  page.locator(`[data-probe="search-filter-chip"][data-source="${source}"]`);

async function seedNote(page: Page, note: string, tags: string[]) {
  await page.addInitScript(
    ({ path, noteKey, noteText, tagList }) => {
      window.localStorage.setItem(
        noteKey,
        JSON.stringify({
          notes: {
            [path]: { note: noteText, tags: tagList, updatedAt: 1 }
          }
        })
      );
    },
    { path: CODEX_PATH, noteKey: NOTE_KEY, noteText: note, tagList: tags }
  );
}

test.describe("全局搜索 · Codex 会话（Issue #555）", () => {
  test.use({ scenario: crossSourceScenario() });

  test("搜模型 / 备注命中 → 来源过滤只剩 Codex → 点击跳转并展开会话详情", async ({
    page
  }) => {
    await seedNote(page, "排查导出字段", ["回归", "重要"]);
    await page.goto("/");

    // 1. ⌘K → 命令面板 → 全局搜索；来源过滤多出「Codex 会话」一档。
    const search = await openSearchViaShortcut(page);
    await expect(chip(page, "codex")).toHaveText("Codex 会话");
    await expect(chip(page, "codex")).toHaveAttribute("aria-pressed", "true");

    // 2. 搜模型：命中来源是「Codex 会话」，片段含可读字段且不泄漏路径。
    const input = page.getByLabel("搜索会话记录");
    await input.fill("gpt-5-codex");
    const row = codexRow(page);
    await expect(row).toBeVisible({ timeout: 20_000 });
    await expect(row.locator('[data-probe="search-source"]')).toHaveText("Codex 会话");
    await expect(row).toHaveAttribute("aria-label", /^Codex 会话：/);
    await expect(row).toContainText("项目：codex-demo");
    await expect(row).toContainText("模型：gpt-5-codex");
    const rowText = await row.evaluate((node) => node.textContent ?? "");
    expect(rowText).not.toContain("/Users/");
    expect(rowText).not.toContain(".jsonl");

    // 3. 来源过滤：清空「全部」→ 零命中；只留「Codex 会话」→ 只剩 Codex 行。
    await chip(page, "all").click();
    await expect(resultRows(page)).toHaveCount(0, { timeout: 15_000 });
    await chip(page, "codex").click();
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(
      page.locator(
        '[data-probe="search-result"] [data-probe="search-source"]:not([data-source="codex"])'
      )
    ).toHaveCount(0);

    // 4. 备注 / 标签也可搜到（命中同一条 Codex 会话）。
    await input.fill("排查导出字段");
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row).toContainText("备注：排查导出字段");
    await input.fill("回归");
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row).toContainText("标签：回归、重要");

    // 5. 点击结果：关面板、切到用量页、Codex 会话面板打开并展开该会话详情。
    await input.fill("gpt-5-codex");
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.click();
    await expect(search).toBeHidden();
    await expect(page.getByRole("tab", { name: "用量总览", exact: true })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await expect(page.getByRole("region", { name: "用量总览" })).toBeVisible({
      timeout: 30_000
    });

    const panel = page.locator('[data-probe="codex-sessions-panel"]');
    await expect(panel).toBeVisible({ timeout: 30_000 });
    const codexSessionRow = panel
      .locator('[data-probe="codex-session-row"]')
      .filter({ hasText: "codex-demo" });
    await expect(codexSessionRow).toHaveAttribute("aria-expanded", "true", {
      timeout: 30_000
    });
    const detail = panel.locator('[data-probe="codex-session-detail"]');
    await expect(detail).toBeVisible();
    await expect(detail).toContainText("codex-demo");
    await expect(detail).toContainText("gpt-5-codex");
    // 预置的备注与标签仍在行内指示上。
    await expect(
      codexSessionRow.locator('[data-probe="codex-session-note-hint"]')
    ).toContainText("回归");
  });

  test("在面板修改备注后：搜索旧文本不再命中，新文本命中", async ({ page }) => {
    await seedNote(page, "旧词专属", ["旧标签"]);
    await page.goto("/");

    // 1. 旧备注文本命中 Codex 会话。
    await openSearchViaButton(page);
    const input = page.getByLabel("搜索会话记录");
    await input.fill("旧词专属");
    await expect(codexRow(page)).toBeVisible({ timeout: 20_000 });
    await page.keyboard.press("Escape");

    // 2. 用量页 → Codex 会话面板 → 展开会话 → 改备注。
    await page.getByRole("tab", { name: "用量总览", exact: true }).click();
    await expect(page.getByRole("region", { name: "用量总览" })).toBeVisible({
      timeout: 30_000
    });
    const cross = page.locator('[data-probe="cross-source-panel"]');
    await expect(cross).toBeVisible({ timeout: 30_000 });
    await cross.locator('[data-probe="codex-sessions-entry"]').click();
    const panel = page.locator('[data-probe="codex-sessions-panel"]');
    const sessionRow = panel
      .locator('[data-probe="codex-session-row"]')
      .filter({ hasText: "codex-demo" });
    await expect(sessionRow).toHaveCount(1, { timeout: 30_000 });
    await sessionRow.click();
    const detail = panel.locator('[data-probe="codex-session-detail"]');
    await detail.locator('[data-probe="codex-session-notes-toggle"]').click();
    const editor = detail.locator('[data-probe="codex-session-notes-editor"]');
    await expect(editor).toBeVisible();
    await editor.getByLabel("备注").fill("新词专属");
    await editor.locator('[data-probe="codex-session-notes-save"]').click();
    await expect(detail).toContainText("新词专属");

    // 3. 旧文本不再命中，新文本命中。
    await openSearchViaButton(page);
    const searchInput = page.getByLabel("搜索会话记录");
    await searchInput.fill("旧词专属");
    await expect(
      page.locator('[data-probe="search-status"]')
    ).toContainText("没有匹配的记录", { timeout: 20_000 });
    await expect(resultRows(page)).toHaveCount(0);
    await searchInput.fill("新词专属");
    await expect(codexRow(page)).toBeVisible({ timeout: 20_000 });
    await expect(codexRow(page)).toContainText("备注：新词专属");
  });
});
