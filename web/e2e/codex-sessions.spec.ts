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
