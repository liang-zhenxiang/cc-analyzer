import { expect, test, crossSourceScenario, recentActivityScenario } from "./fixtures";

/**
 * Codex 会话只读分析（Issue #489）的端到端。
 *
 * 入口挂在「跨来源对比」的 actions 区：有 Codex 数据才出现，点开后在同一
 * 页展开全宽面板；列表 → 详情 → 收起，两个引擎都跑（WebKit 是 macOS Tauri
 * 的真实渲染引擎）。夹具里的 30,800 token 可逐字对账。
 */

const DASHBOARD = "用量总览";
const READY = 30_000;
const NOTE_KEY = "cca-session-notes-v1";
const EXTRA_PATH =
  "/Users/e2e/.codex/sessions/2026/12/02/rollout-2026-12-02T10-00-00-codex-e2e-0002.jsonl";

/**
 * Issue #541 的标签筛选需要两个会话才能证明「只剩该会话」。
 * 在 `crossSourceScenario` 上再放一份 Codex rollout（项目 codex-extra，
 * 模型 gpt-5——与主会话的 gpt-5-codex 区分开，Issue #553 的模型筛选才有意义）；
 * `statMtimeMs = Date.now()` 让两份都落在 90 天窗口内。
 */
function codexNotesScenario() {
  const at = new Date(Date.now() - 3_600_000).toISOString();
  const content = [
    JSON.stringify({
      type: "session_meta",
      timestamp: at,
      payload: {
        id: "codex-e2e-0002",
        session_id: "codex-e2e-0002",
        timestamp: at,
        cwd: "/repo/codex-extra"
      }
    }),
    JSON.stringify({
      type: "turn_context",
      timestamp: at,
      payload: { model: "gpt-5", effort: "medium", cwd: "/repo/codex-extra" }
    }),
    JSON.stringify({
      type: "token_usage_record",
      timestamp: at,
      payload: {
        usage: {
          input_tokens: 5_000,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: 100,
          reasoning_output_tokens: 0,
          total_tokens: 5_100
        }
      }
    })
  ].join("\n");
  return crossSourceScenario({ files: { [EXTRA_PATH]: content } });
}

test.describe.configure({ timeout: 90_000 });

async function openUsage(page: import("@playwright/test").Page) {
  await page.goto("/");
  await page.getByRole("tab", { name: DASHBOARD }).click();
  await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: READY });
}

test.describe("有 Codex 数据", () => {
  test.use({ scenario: crossSourceScenario() });

  test("入口 → 列表 → 详情 → 收起", async ({ page }) => {
    await openUsage(page);

    const cross = page.locator('[data-probe="cross-source-panel"]');
    await expect(cross).toBeVisible({ timeout: READY });

    const entry = cross.locator('[data-probe="codex-sessions-entry"]');
    await expect(entry).toBeVisible();
    await expect(entry).toHaveAttribute("aria-expanded", "false");
    await entry.click();
    await expect(entry).toHaveAttribute("aria-expanded", "true");

    const panel = page.locator('[data-probe="codex-sessions-panel"]');
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("region", { name: "Codex 会话" })).toBeVisible();

    // 列表：项目取 cwd 末段，模型原样，两次调用合计 30,800。
    const rows = panel.locator('[data-probe="codex-session-row"]');
    await expect(rows).toHaveCount(1, { timeout: READY });
    const row = rows.first();
    await expect(row).toContainText("codex-demo");
    await expect(row).toContainText("gpt-5-codex");
    await expect(row).toContainText("2 次调用");
    await expect(row).toContainText("30,800 token");

    // 详情：逐次时间线 + 按天表 + 隐私说明；消息哨兵不进 DOM。
    await row.click();
    await expect(row).toHaveAttribute("aria-expanded", "true");
    const detail = panel.locator('[data-probe="codex-session-detail"]');
    await expect(detail).toBeVisible();
    await expect(detail).toContainText("没有消息正文");
    await expect(detail.locator('[data-probe="codex-session-timeline"]')).toHaveAttribute(
      "aria-label",
      /2 次调用/
    );
    await expect(detail.locator('[data-probe="codex-session-days"]')).toContainText("30,800");
    await expect(detail).toContainText("gpt-5-codex");
    await expect(page.locator("body")).not.toContainText("CODEX-E2E-MESSAGE-DO-NOT-RENDER");
    await expect(page.locator("body")).not.toContainText("CODEX-E2E-REASONING-DO-NOT-RENDER");

    // 收起：面板离场，回到跨来源对比。
    await panel.getByRole("button", { name: "收起 Codex 会话" }).click();
    await expect(panel).toHaveCount(0);
    await expect(cross).toBeVisible();
    await expect(entry).toHaveAttribute("aria-expanded", "false");
    await expect(entry).toBeFocused();
  });
});

test.describe("纯 Claude", () => {
  test.use({ scenario: recentActivityScenario() });

  test("没有 Codex 数据时入口整块不出现", async ({ page }) => {
    await openUsage(page);
    await expect(page.locator('[data-probe="cross-source-panel"]')).toHaveCount(0);
    await expect(page.locator('[data-probe="codex-sessions-entry"]')).toHaveCount(0);
    await expect(page.locator('[data-probe="codex-sessions-panel"]')).toHaveCount(0);
  });
});

test.describe("Codex 会话备注与标签（Issue #541）", () => {
  test.use({ scenario: codexNotesScenario() });

  test("写备注与标签 → 行内指示 → 标签筛选 → 刷新保留", async ({ page }) => {
    await openUsage(page);
    const cross = page.locator('[data-probe="cross-source-panel"]');
    await expect(cross).toBeVisible({ timeout: READY });
    await cross.locator('[data-probe="codex-sessions-entry"]').click();

    const panel = page.locator('[data-probe="codex-sessions-panel"]');
    await expect(panel).toBeVisible();
    const rows = panel.locator('[data-probe="codex-session-row"]');
    await expect(rows).toHaveCount(2, { timeout: READY });

    // 没有标签时筛选控件不渲染。
    await expect(panel.locator('[data-probe="codex-tag-filter"]')).toHaveCount(0);

    const row = rows.filter({ hasText: "codex-extra" });
    await expect(row).toHaveCount(1);
    await row.click();
    const detail = panel.locator('[data-probe="codex-session-detail"]');
    await expect(detail).toBeVisible();

    await detail.locator('[data-probe="codex-session-notes-toggle"]').click();
    const editor = detail.locator('[data-probe="codex-session-notes-editor"]');
    await expect(editor).toBeVisible();
    await expect(editor.getByLabel("备注")).toBeFocused();
    await editor.getByLabel("备注").fill("排查导出字段");
    const tagInput = editor.getByLabel("添加标签");
    for (const tag of ["回归", "重要"]) {
      await tagInput.fill(tag);
      await tagInput.press("Enter");
    }
    await editor.locator('[data-probe="codex-session-notes-save"]').click();

    // 保存后行内指示即时更新；完整内容进 title。
    const hint = row.locator('[data-probe="codex-session-note-hint"]');
    await expect(hint).toBeVisible();
    await expect(hint).toContainText("回归");
    await expect(hint).toContainText("重要");
    await expect(hint.locator('[aria-label="有备注"]')).toHaveCount(1);
    await expect(hint).toHaveAttribute("title", "标签：回归、重要\n备注：排查导出字段");
    await expect(detail).toContainText("排查导出字段");

    // 存储键仍是 cca-session-notes-v1，按 rollout 路径存。
    const stored = await page.evaluate((key) => {
      const raw = window.localStorage.getItem(key);
      return raw
        ? (JSON.parse(raw) as { notes: Record<string, { note: string; tags: string[] }> })
        : null;
    }, NOTE_KEY);
    expect(stored?.notes[EXTRA_PATH]).toMatchObject({
      note: "排查导出字段",
      tags: ["回归", "重要"]
    });

    // 隐私：rollout 路径不进入 DOM（文本或属性）。
    const html = await panel.evaluate((element) => element.innerHTML);
    expect(html).not.toContain("/Users/");
    expect(html).not.toContain(".jsonl");

    // 按标签筛选：只剩带该标签的会话，清除筛选后恢复全部。
    const tagSelect = panel.getByRole("combobox", { name: "按标签筛选 Codex 会话" });
    await expect(tagSelect).toBeVisible();
    await expect(tagSelect.locator("option")).toHaveText(["全部标签", "回归", "重要"]);
    await tagSelect.selectOption("回归");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("codex-extra");
    await tagSelect.selectOption("重要");
    await expect(rows).toHaveCount(1);
    await tagSelect.selectOption("");
    await expect(rows).toHaveCount(2);

    // 刷新后持久化保留（同一个存储键）。
    await page.reload();
    await openUsage(page);
    const reloadedCross = page.locator('[data-probe="cross-source-panel"]');
    await expect(reloadedCross).toBeVisible({ timeout: READY });
    await reloadedCross.locator('[data-probe="codex-sessions-entry"]').click();

    const reloadedPanel = page.locator('[data-probe="codex-sessions-panel"]');
    const reloadedRows = reloadedPanel.locator('[data-probe="codex-session-row"]');
    await expect(reloadedRows).toHaveCount(2, { timeout: READY });
    const reloadedHint = reloadedRows
      .filter({ hasText: "codex-extra" })
      .locator('[data-probe="codex-session-note-hint"]');
    await expect(reloadedHint).toContainText("回归");
    await expect(reloadedHint.locator('[aria-label="有备注"]')).toHaveCount(1);

    const reloadedSelect = reloadedPanel.getByRole("combobox", {
      name: "按标签筛选 Codex 会话"
    });
    await expect(reloadedSelect).toBeVisible();
    await reloadedSelect.selectOption("回归");
    await expect(reloadedRows).toHaveCount(1);
    await expect(reloadedRows.first()).toContainText("codex-extra");
    expect(await page.evaluate((key) => window.localStorage.getItem(key) !== null, NOTE_KEY)).toBe(
      true
    );
  });
});

/** 给 codex-extra 会话预置备注与标签（在应用启动前写入同一份本机存储）。 */
async function seedExtraNote(page: import("@playwright/test").Page) {
  await page.addInitScript(
    ({ path, noteKey }) => {
      window.localStorage.setItem(
        noteKey,
        JSON.stringify({
          notes: {
            [path]: { note: "排查导出字段", tags: ["回归", "重要"], updatedAt: 1 }
          }
        })
      );
    },
    { path: EXTRA_PATH, noteKey: NOTE_KEY }
  );
}

test.describe("Codex 会话搜索与多维筛选（Issue #553）", () => {
  test.use({ scenario: codexNotesScenario() });

  test("搜索 / 项目 / 模型 / 标签取交集 → 计数 → 空态 → 清除筛选", async ({ page }) => {
    await seedExtraNote(page);
    await openUsage(page);
    const cross = page.locator('[data-probe="cross-source-panel"]');
    await expect(cross).toBeVisible({ timeout: READY });
    await cross.locator('[data-probe="codex-sessions-entry"]').click();

    const panel = page.locator('[data-probe="codex-sessions-panel"]');
    await expect(panel).toBeVisible();
    const rows = panel.locator('[data-probe="codex-session-row"]');
    await expect(rows).toHaveCount(2, { timeout: READY });
    const count = panel.locator('[data-probe="codex-session-count"]');
    await expect(count).toHaveText("2 个会话");

    const search = panel.getByRole("textbox", { name: "搜索 Codex 会话" });
    await expect(search).toHaveAttribute("data-probe", "codex-session-search");
    const projectSelect = panel.getByRole("combobox", { name: "按项目筛选 Codex 会话" });
    const modelSelect = panel.getByRole("combobox", { name: "按模型筛选 Codex 会话" });
    const tagSelect = panel.getByRole("combobox", { name: "按标签筛选 Codex 会话" });
    await expect(projectSelect).toHaveAttribute("data-probe", "codex-project-filter");
    await expect(modelSelect).toHaveAttribute("data-probe", "codex-model-filter");
    await expect(projectSelect.locator("option")).toHaveText([
      "全部项目",
      "codex-demo",
      "codex-extra"
    ]);
    await expect(modelSelect.locator("option")).toHaveText([
      "全部模型",
      "gpt-5",
      "gpt-5-codex"
    ]);
    await expect(tagSelect.locator("option")).toHaveText(["全部标签", "回归", "重要"]);

    // 搜索：备注 / 标签 / 模型 / 项目 / 会话 ID 都命中；大小写不敏感。
    await search.fill("导出");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("codex-extra");
    await expect(count).toHaveText("1 / 2 个会话");
    await search.fill("回归");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("codex-extra");
    await search.fill("GPT-5-CODEX");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("codex-demo");
    await search.fill("0002");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("codex-extra");
    await search.fill("codex-demo");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("codex-demo");

    // 路径不进匹配面：搜路径片段得到如实空态与计数。
    await search.fill("/Users/");
    await expect(rows).toHaveCount(0);
    await expect(count).toHaveText("0 / 2 个会话");
    await expect(panel.getByText("没有符合条件的 Codex 会话")).toBeVisible();
    await expect(panel.locator('[data-probe="codex-clear-filters"]')).toBeVisible();

    // 清除筛选：清空搜索 + 项目 + 模型 + 标签，恢复两行。
    await panel.locator('[data-probe="codex-clear-filters"]').click();
    await expect(rows).toHaveCount(2);
    await expect(count).toHaveText("2 个会话");
    await expect(search).toHaveValue("");
    await expect(projectSelect).toHaveValue("");
    await expect(modelSelect).toHaveValue("");
    await expect(tagSelect).toHaveValue("");

    // 交集：标签 + 项目 + 模型同时生效，再加搜索落到空态。
    await tagSelect.selectOption("回归");
    await projectSelect.selectOption("codex-extra");
    await modelSelect.selectOption("gpt-5");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("codex-extra");
    await expect(count).toHaveText("1 / 2 个会话");
    await search.fill("demo");
    await expect(rows).toHaveCount(0);
    await expect(count).toHaveText("0 / 2 个会话");
    await expect(panel.getByText("没有符合条件的 Codex 会话")).toBeVisible();
    await expect(panel).toContainText("搜索「demo」");
    await expect(panel).toContainText("项目「codex-extra」");
    await expect(panel).toContainText("模型「gpt-5」");
    await expect(panel).toContainText("标签「回归」");

    // 隐私：任何筛选状态下列表与空态都不显示路径。
    const html = await panel.evaluate((element) => element.innerHTML);
    expect(html).not.toContain("/Users/");
    expect(html).not.toContain(".jsonl");

    await panel.locator('[data-probe="codex-clear-filters"]').click();
    await expect(rows).toHaveCount(2);
    await expect(count).toHaveText("2 个会话");
  });

  test("筛选后展开的会话收起，清除筛选不自动重新展开", async ({ page }) => {
    await openUsage(page);
    const cross = page.locator('[data-probe="cross-source-panel"]');
    await expect(cross).toBeVisible({ timeout: READY });
    await cross.locator('[data-probe="codex-sessions-entry"]').click();

    const panel = page.locator('[data-probe="codex-sessions-panel"]');
    const rows = panel.locator('[data-probe="codex-session-row"]');
    await expect(rows).toHaveCount(2, { timeout: READY });

    const demoRow = rows.filter({ hasText: "codex-demo" });
    await demoRow.click();
    await expect(panel.locator('[data-probe="codex-session-detail"]')).toBeVisible();

    const search = panel.getByRole("textbox", { name: "搜索 Codex 会话" });
    await search.fill("codex-extra");
    await expect(rows).toHaveCount(1);
    await expect(panel.locator('[data-probe="codex-session-detail"]')).toHaveCount(0);

    await search.fill("no-such-session");
    await expect(panel.getByText("没有符合条件的 Codex 会话")).toBeVisible();
    await panel.locator('[data-probe="codex-clear-filters"]').click();
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: "codex-demo" })).toHaveAttribute(
      "aria-expanded",
      "false"
    );
    await expect(panel.locator('[data-probe="codex-session-detail"]')).toHaveCount(0);
  });

  test("960px + 130% 字号：筛选控制条折行且不横向溢出", async ({ page }) => {
    await seedExtraNote(page);
    await page.addInitScript(() => {
      window.localStorage.setItem("cca-font-scale", "1.3");
    });
    await page.setViewportSize({ width: 960, height: 900 });
    await openUsage(page);
    const cross = page.locator('[data-probe="cross-source-panel"]');
    await expect(cross).toBeVisible({ timeout: READY });
    await cross.locator('[data-probe="codex-sessions-entry"]').click();

    const panel = page.locator('[data-probe="codex-sessions-panel"]');
    await expect(panel.locator('[data-probe="codex-session-row"]')).toHaveCount(2, {
      timeout: READY
    });
    const filters = panel.locator('[data-probe="codex-filters"]');
    await expect(filters).toBeVisible();

    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);

    const panelBox = await panel.boundingBox();
    const filtersBox = await filters.boundingBox();
    expect(panelBox).not.toBeNull();
    expect(filtersBox).not.toBeNull();
    expect(filtersBox!.x + filtersBox!.width).toBeLessThanOrEqual(
      panelBox!.x + panelBox!.width + 1
    );

    for (const control of [
      panel.getByRole("textbox", { name: "搜索 Codex 会话" }),
      panel.getByRole("combobox", { name: "按项目筛选 Codex 会话" }),
      panel.getByRole("combobox", { name: "按模型筛选 Codex 会话" }),
      panel.getByRole("combobox", { name: "按标签筛选 Codex 会话" })
    ]) {
      const box = await control.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(960);
    }
  });
});
