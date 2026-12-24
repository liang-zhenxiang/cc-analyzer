import type { Page } from "@playwright/test";
import { test, expect, recentActivityScenario, withOfficialLimits } from "./fixtures";

/**
 * 提醒中心（Issue #501）的端到端。
 *
 * 用可控的官方限额快照触发一条真实的越线提醒（85% ≥ 默认 80%）：先经过
 * `LimitAlertWatcher` → 投递层 → 收件箱，再验证铃铛未读、打开、点条跳转，
 * 以及刷新后已读状态仍在。不直接写 localStorage 造数据——那样只测到面板
 * 本身，测不到「投递层确实入库」这条本轮最关键的接线。
 *
 * Issue #537 补充：静音期间仍入库但不弹提示、后台系统通知关闭后走 toast、
 * 越线提醒关闭后不提醒也不留档。
 *
 * 两种引擎都跑：macOS Tauri 渲染在 WKWebView，localStorage 与下拉面板的
 * 行为必须与 Chromium 一致。
 */

const BASE = recentActivityScenario();
const SCENARIO = withOfficialLimits(BASE, { fiveHour: 85 });
const BELOW_THRESHOLD = withOfficialLimits(BASE, { fiveHour: 42 });
const RATE_LIMITS_PATH = `${BASE.appData}/rate-limits.json`;

test.use({ scenario: SCENARIO });

const MESSAGE = "5 小时窗口已用 85%（官方读数）";

function alertKeys(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    Object.keys(localStorage).filter((key) => key.startsWith("cca-limit-alerts:"))
  );
}

function notifications(
  page: Page
): Promise<Array<{ title: string; body?: string }>> {
  return page.evaluate(
    () =>
      (
        window as unknown as {
          __CCA_NOTIFICATIONS__?: Array<{ title: string; body?: string }>;
        }
      ).__CCA_NOTIFICATIONS__ ?? []
  );
}

function readLimitsCount(page: Page): Promise<number> {
  return page.evaluate((path) => {
    const log =
      (window as unknown as {
        __CCA_E2E_LOG__?: Array<{ op: string; args: unknown[] }>;
      }).__CCA_E2E_LOG__ ?? [];
    return log.filter(
      (entry) =>
        entry.op === "read_text" &&
        (entry.args[0] as { path?: string } | undefined)?.path === path
    ).length;
  }, RATE_LIMITS_PATH);
}

/**
 * 把官方快照改成越线读数并触发一次可见性重读。
 * `hideAfterDispatch` 在 dispatch 之后同步把页面标成后台：读请求已经在途，
 * 落定后的投递会走后台分支（用于验证静音 / 系统通知开关）。
 */
async function writeOfficialSnapshot(
  page: Page,
  percent: number,
  options: { hideAfterDispatch?: boolean } = {}
): Promise<void> {
  const capturedAt = Date.now();
  const resetsAt = Math.floor(capturedAt / 1000) + 7_200;
  await page.evaluate(
    ({ path, contents, hide }) => {
      (
        window as unknown as {
          __CCA_E2E_SET_FILE__(path: string, contents: string, mtimeMs?: number): number;
        }
      ).__CCA_E2E_SET_FILE__(path, contents);
      document.dispatchEvent(new Event("visibilitychange"));
      if (hide) {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => "hidden"
        });
      }
    },
    {
      path: RATE_LIMITS_PATH,
      hide: options.hideAfterDispatch === true,
      contents: JSON.stringify({
        captured_at: capturedAt,
        cc_version: "2.1.310",
        session_id: "alert-rules-e2e",
        rate_limits: {
          five_hour: { used_percentage: percent, resets_at: resetsAt },
          seven_day: {
            used_percentage: 31.5,
            resets_at: Math.floor(capturedAt / 1000) + 259_200
          }
        }
      })
    }
  );
}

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

test.describe("提醒规则与静音（Issue #537）", () => {
  test.use({ scenario: BELOW_THRESHOLD });

  test("静音 1 小时：后台越线仍入提醒中心，但不弹 toast、不调系统通知", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("tab", { name: "会话分析" })).toHaveAttribute(
      "aria-selected",
      "true"
    );

    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("region", { name: "设置" });
    await expect(settings).toBeVisible();
    const muteGroup = settings.getByRole("radiogroup", { name: "静音时长" });
    await muteGroup.getByRole("radio", { name: "1 小时" }).click();
    await expect(muteGroup.getByRole("radio", { name: "1 小时" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    await expect(settings.locator('[data-probe="alert-mute-status"]')).toContainText("静音中");
    await settings.getByRole("button", { name: "关闭" }).click();
    await expect(page.getByRole("region", { name: "设置" })).toHaveCount(0);

    await writeOfficialSnapshot(page, 85, { hideAfterDispatch: true });

    // 静音不丢档：仍入库并 mark，铃铛出现未读；但两个提示通道都不触发。
    await expect(page.getByRole("button", { name: "提醒中心，1 条未读" })).toBeVisible({
      timeout: 15_000
    });
    await expect(page.getByRole("status").getByText(MESSAGE)).toHaveCount(0);
    expect(await notifications(page)).toHaveLength(0);
    expect(await alertKeys(page)).toHaveLength(1);

    await page.getByRole("button", { name: /提醒中心/ }).click();
    const inbox = page.getByRole("dialog", { name: "提醒中心" });
    await expect(inbox.getByText(MESSAGE)).toBeVisible();
    await expect(inbox.locator('[data-probe="alert-inbox-muted"]')).toHaveText("静音中");
  });

  test("关闭后台系统通知：后台越线改用应用内提示，不调系统通知", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("region", { name: "设置" });
    const toggle = settings.getByRole("checkbox", { name: "后台系统通知" });
    await expect(toggle).toBeChecked();
    await toggle.uncheck();
    await expect(toggle).not.toBeChecked();
    await settings.getByRole("button", { name: "关闭" }).click();

    await writeOfficialSnapshot(page, 85, { hideAfterDispatch: true });

    await expect(page.getByRole("status").getByText(MESSAGE)).toBeVisible({
      timeout: 15_000
    });
    expect(await notifications(page)).toHaveLength(0);
    expect(await alertKeys(page)).toHaveLength(1);
  });

  test("关闭越线提醒：官方读数越线也不提醒、不留档", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("region", { name: "设置" });
    const toggle = settings.getByRole("checkbox", { name: "越线提醒" });
    await expect(toggle).toBeChecked();
    await toggle.uncheck();
    await expect(toggle).not.toBeChecked();
    await settings.getByRole("button", { name: "关闭" }).click();

    expect(
      await page.evaluate(() =>
        JSON.parse(localStorage.getItem("cca-alert-rules-v1") ?? "{}")
      )
    ).toMatchObject({ limit: false });

    const readsBefore = await readLimitsCount(page);
    await writeOfficialSnapshot(page, 85);
    // 等 watcher 真的重读了新快照，再给评估 effect 一拍时间。
    await expect
      .poll(() => readLimitsCount(page), { timeout: 10_000 })
      .toBeGreaterThan(readsBefore);
    await page.waitForTimeout(800);

    expect(await alertKeys(page)).toHaveLength(0);
    await expect(page.getByRole("status").getByText(MESSAGE)).toHaveCount(0);
    expect(await notifications(page)).toHaveLength(0);

    await page.getByRole("button", { name: /提醒中心/ }).click();
    const inbox = page.getByRole("dialog", { name: "提醒中心" });
    await expect(
      inbox.getByText("还没有提醒。达到阈值或出现异常日时，会在这里留一条。")
    ).toBeVisible();
  });
});
