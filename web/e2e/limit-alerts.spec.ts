import { test, expect, recentActivityScenario, withOfficialLimits } from "./fixtures";

/**
 * 限额越线提醒的端到端（Issue #436；修复后为应用级）。
 *
 * 这一轮最关键的新用例：**停在「会话分析」页**（默认标签页，不打开用量页）
 * 也要收到官方越线提醒。官方快照是磁盘文件，应用级 `LimitAlertWatcher` 直接
 * 读它，不依赖用量页的懒加载与扫描。
 *
 * 桩把 `window.Notification` 换成记载器（见 tauri-mock.ts）；真实系统通知
 * 是否弹出仍由真机与系统授权人工确认。
 */

const BASE = recentActivityScenario();
const SCENARIO = withOfficialLimits(BASE, { fiveHour: 85 });
const RATE_LIMITS_PATH = `${BASE.appData}/rate-limits.json`;

test.use({ scenario: SCENARIO });

function alertKeys(page: import("@playwright/test").Page): Promise<string[]> {
  return page.evaluate(() =>
    Object.keys(localStorage).filter((key) => key.startsWith("cca-limit-alerts:"))
  );
}

function notifications(page: import("@playwright/test").Page): Promise<Array<{ title: string; body?: string }>> {
  return page.evaluate(
    () =>
      (window as unknown as { __CCA_NOTIFICATIONS__?: Array<{ title: string; body?: string }> })
        .__CCA_NOTIFICATIONS__ ?? []
  );
}

test.describe("应用级官方提醒 · 非用量页", () => {
  test("停在会话分析页也提醒一次；同一窗口不重复，窗口重置后可再次提醒", async ({ page }) => {
    await page.goto("/");

    // 默认标签页就是会话分析——本用例刻意不打开用量总览。
    await expect(page.getByRole("tab", { name: "会话分析" })).toHaveAttribute(
      "aria-selected",
      "true"
    );

    await expect(
      page.getByText("5 小时窗口已用 85%（官方读数）")
    ).toBeVisible({ timeout: 15_000 });
    expect(await notifications(page)).toHaveLength(0);
    expect(await alertKeys(page)).toHaveLength(1);

    // 同一窗口：再触发一次官方重读，key 不新增、提醒时间戳不被覆盖。
    const readKeys = () =>
      page.evaluate(() => ({
        ...Object.fromEntries(
          Object.keys(localStorage)
            .filter((key) => key.startsWith("cca-limit-alerts:"))
            .map((key) => [key, localStorage.getItem(key)])
        )
      }));
    const before = await readKeys();
    await page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.waitForTimeout(600);
    expect(await readKeys()).toEqual(before);
    expect(await alertKeys(page)).toHaveLength(1);

    // 新窗口（resets_at 变了）→ 新 key → 再次提醒。
    const capturedAt = Date.now();
    const resetsAt = Math.floor(capturedAt / 1000) + 7_200;
    await page.evaluate(
      ({ path, contents }) => {
        (
          window as unknown as {
            __CCA_E2E_SET_FILE__(path: string, contents: string, mtimeMs?: number): number;
          }
        ).__CCA_E2E_SET_FILE__(path, contents);
        document.dispatchEvent(new Event("visibilitychange"));
      },
      {
        path: RATE_LIMITS_PATH,
        contents: JSON.stringify({
          captured_at: capturedAt,
          cc_version: "2.1.310",
          session_id: "limit-alerts-e2e-reset",
          rate_limits: {
            five_hour: { used_percentage: 85, resets_at: resetsAt },
            seven_day: { used_percentage: 31.5, resets_at: Math.floor(capturedAt / 1000) + 259_200 }
          }
        })
      }
    );

    await expect.poll(() => alertKeys(page), { timeout: 10_000 }).toHaveLength(2);
    expect(await notifications(page)).toHaveLength(0);
  });
});

test.describe("应用级官方提醒 · 后台", () => {
  test.beforeEach(async ({ page }) => {
    // 让页面在挂载时就认为自己在后台；官方快照的首次读取不依赖可见性。
    await page.addInitScript(() => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "hidden"
      });
    });
  });

  test("停在会话分析页且应用在后台：发系统通知而不是 toast", async ({ page }) => {
    await page.goto("/");

    await expect
      .poll(() => notifications(page).then((items) => items.length), { timeout: 15_000 })
      .toBe(1);

    expect(await notifications(page)).toEqual([
      { title: "CC Analyzer · 限额提醒", body: "5 小时窗口已用 85%（官方读数）" }
    ]);
    // 没有打开用量总览，页面仍停在会话分析。
    await expect(page.getByRole("tab", { name: "会话分析" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await expect(page.getByText("5 小时窗口已用 85%（官方读数）")).toHaveCount(0);
  });
});
