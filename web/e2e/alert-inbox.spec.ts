import { test, expect, recentActivityScenario, withOfficialLimits } from "./fixtures";

/**
 * 提醒中心（Issue #501）的端到端。
 *
 * 用可控的官方限额快照触发一条真实的越线提醒（85% ≥ 默认 80%）：先经过
 * `LimitAlertWatcher` → 投递层 → 收件箱，再验证铃铛未读、打开、点条跳转，
 * 以及刷新后已读状态仍在。不直接写 localStorage 造数据——那样只测到面板
 * 本身，测不到「投递层确实入库」这条本轮最关键的接线。
 *
 * 两种引擎都跑：macOS Tauri 渲染在 WKWebView，localStorage 与下拉面板的
 * 行为必须与 Chromium 一致。
 */

const BASE = recentActivityScenario();
const SCENARIO = withOfficialLimits(BASE, { fiveHour: 85 });

test.use({ scenario: SCENARIO });

const MESSAGE = "5 小时窗口已用 85%（官方读数）";

test("官方越线 → 铃铛未读 → 打开 → 点条切到用量总览；刷新后已读保留", async ({ page }) => {
  await page.goto("/");

  // 默认停在会话分析页也会收到官方提醒（应用级 watcher）。
  await expect(page.getByRole("tab", { name: "会话分析" })).toHaveAttribute(
    "aria-selected",
    "true"
  );
  await expect(page.getByText(MESSAGE)).toBeVisible({ timeout: 15_000 });

  const bell = page.getByRole("button", { name: /提醒中心/ });
  await expect(bell).toHaveAccessibleName("提醒中心，1 条未读");

  await bell.click();
  const panel = page.getByRole("dialog", { name: "提醒中心" });
  await expect(panel).toBeVisible();
  await expect(panel.getByText("1 条未读")).toBeVisible();

  // 打开面板不自动已读：角标还在。
  await expect(bell).toHaveAccessibleName("提醒中心，1 条未读");

  await panel.getByRole("button", { name: /5 小时窗口已用 85%/ }).click();

  // 限额提醒的目标是「用量总览」。
  await expect(page.getByRole("tab", { name: "用量总览" })).toHaveAttribute(
    "aria-selected",
    "true"
  );
  await expect(panel).toHaveCount(0);

  // 刷新后：已读状态从 localStorage 恢复，铃铛不再有未读角标。
  await page.reload();
  await expect(page.getByRole("tab", { name: "用量总览" })).toHaveAttribute(
    "aria-selected",
    "true"
  );
  const readBell = page.getByRole("button", { name: "提醒中心" });
  await expect(readBell).toHaveAccessibleName("提醒中心");
  await readBell.click();

  const reopened = page.getByRole("dialog", { name: "提醒中心" });
  await expect(reopened.getByText(MESSAGE)).toBeVisible();
  // 没有未读：计数显示「全部已读」，对应按钮禁用。
  await expect(reopened.getByText("全部已读", { exact: true }).first()).toBeVisible();
  await expect(reopened.getByRole("button", { name: "全部已读" })).toBeDisabled();
});
