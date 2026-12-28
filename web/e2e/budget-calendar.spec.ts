import type { Page } from "@playwright/test";
import { test, expect, emptyScenario } from "./fixtures";

/**
 * 预算日历叠加层（Issue #505）的端到端闭环：
 * 开预算叠加 → 设预算 → 出现每日额度线与月度读数 → 刷新保留 → 关闭后叠加层
 * 消失（365 天网格仍在）。
 *
 * 夹具只有一份「今天本地中午」的会话：sonnet input 1M = $3.00。预算填
 * 当月天数 × $2.00，于是每日额度恒为 $2.00，今天 $3.00 必超额度；预算金额与
 * 剩余读数按当月天数现算，任何运行日期都可逐字断言。
 *
 * 双引擎（Chromium + WebKit）都跑；TZ 透传给浏览器时区，与 Node 做月份判断
 * 保持同一时区（同 project-budget / round-gg 的教训）。
 */

const HOME = "/Users/e2e";
const PROJECT_LABEL = "-repo-budget-calendar";
const CWD = "/repo/budget-calendar";
const SESSION_ID = "budget-calendar-e2e";
const MODEL = "claude-sonnet-4-5-20250929";
const BUDGET_KEY = "cca-monthly-budget-usd-v1";
const TOGGLE_KEY = "cca-budget-calendar-on";
const ALERTED_KEY = "cca-monthly-budget-alerted-v1";
const OVER_MESSAGE = "本月预算已超出 $1.00（$3.00 / $2.00）";

const tzOverride = process.env.TZ?.trim() ? process.env.TZ.trim() : undefined;

/**
 * 夹具与浏览器时钟共用同一个「今天本地中午」：用例跨午夜运行时，Node 侧生成
 * 的时间戳与浏览器侧的 Date.now() 不会分属两天（否则「今天超额度」会假红）。
 */
const FIXED_NOW = (() => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0).getTime();
})();

function nowParts(): { year: number; month: number; daysInMonth: number } {
  const now = new Date(FIXED_NOW);
  return {
    year: now.getFullYear(),
    month: now.getMonth() + 1,
    daysInMonth: new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate()
  };
}

function middayToday(): number {
  return FIXED_NOW;
}

function sessionFile(): string {
  const at = middayToday();
  const iso = (ms: number) => new Date(ms).toISOString();
  return [
    JSON.stringify({
      type: "user",
      sessionId: SESSION_ID,
      cwd: CWD,
      gitBranch: "main",
      version: "2.1.0",
      timestamp: iso(at),
      uuid: `${SESSION_ID}-u`,
      parentUuid: null,
      isSidechain: false,
      message: { role: "user", content: "预算日历验收会话。" }
    }),
    JSON.stringify({
      type: "assistant",
      sessionId: SESSION_ID,
      cwd: CWD,
      gitBranch: "main",
      version: "2.1.0",
      timestamp: iso(at + 5_000),
      uuid: `${SESSION_ID}-a`,
      parentUuid: `${SESSION_ID}-u`,
      isSidechain: false,
      message: {
        id: `${SESSION_ID}-msg`,
        role: "assistant",
        model: MODEL,
        content: [{ type: "text", text: "完成。" }],
        usage: {
          input_tokens: 1_000_000,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0
        }
      }
    })
  ].join("\n");
}

function scenario() {
  return emptyScenario({
    files: {
      [`${HOME}/.claude/projects/${PROJECT_LABEL}/${SESSION_ID}.jsonl`]: sessionFile()
    }
  });
}

test.use({
  scenario: scenario(),
  ...(tzOverride ? { timezoneId: tzOverride } : {})
});

const USAGE_TAB = "用量总览";
const READY = 30_000;

async function openUsage(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("tab", { name: USAGE_TAB }).click();
  await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: READY });
}

/** 预置月预算（addInitScript 在页面脚本之前跑）。 */
async function seedMonthlyBudget(page: Page, monthlyUsd: number): Promise<void> {
  await page.addInitScript(
    ({ key, usd }) => {
      localStorage.setItem(key, JSON.stringify({ monthlyUsd: usd }));
    },
    { key: BUDGET_KEY, usd: monthlyUsd }
  );
}

async function storedAlertedKeys(page: Page): Promise<string[]> {
  return page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as { alerted?: Record<string, number> };
      return Object.keys(parsed.alerted ?? {});
    } catch {
      return [];
    }
  }, ALERTED_KEY);
}

test.describe("预算日历叠加层", () => {
  test("开预算叠加 → 设预算 → 出现额度线与读数 → 刷新保留 → 关闭后叠加层消失", async ({
    page
  }) => {
    const { year, month, daysInMonth } = nowParts();
    const budgetUsd = daysInMonth * 2; // 每日额度恒为 $2.00；今天 $3.00 必超
    const budgetText = `$${budgetUsd.toFixed(2)}`;
    const remainingText = `$${(budgetUsd - 3).toFixed(2)}`;
    // 月底预测（Issue #533）：已过天数取今天本地日期（含今天）；今天恰为 1 号时
    // 样本不足分支不显示金额，其余日子可逐字算出日均与月底金额。
    const elapsedDays = new Date(FIXED_NOW).getDate();
    const projectedUsd = (3 / elapsedDays) * daysInMonth;
    const dailyAvgText = `$${(3 / elapsedDays).toFixed(2)}`;
    const projectedText = `$${projectedUsd.toFixed(2)}`;
    const projectedRemainingText = `$${(budgetUsd - projectedUsd).toFixed(2)}`;

    await page.clock.setFixedTime(FIXED_NOW);
    await openUsage(page);

    const panel = page.getByRole("region", { name: "消耗日历（近 12 个月）" });
    await expect(panel).toBeVisible();
    const toggle = page.locator('[data-probe="budget-calendar-toggle"]');
    const overlay = page.locator('[data-probe="budget-calendar-overlay"]');
    const gridDays = page.locator('[data-probe="calendar-day"]');

    // 默认关闭：按钮未按下、不渲染叠加层、365 天网格完整。
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expect(overlay).toHaveCount(0);
    await expect(gridDays).toHaveCount(365);

    // 打开：当月图 + 空预算提示。
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(overlay).toBeVisible();
    await expect(overlay.locator('[data-probe="budget-calendar-month"]')).toHaveText(
      `${year}年${month}月`
    );
    await expect(overlay.locator('[data-probe="budget-calendar-day"]')).toHaveCount(daysInMonth);
    await expect(overlay.locator('[data-probe="budget-calendar-hint"]')).toHaveText(
      "设一个月度预算后显示每日额度线与超支日"
    );
    const forecast = overlay.locator('[data-probe="budget-calendar-forecast"]');
    await expect(forecast).toBeVisible();
    if (elapsedDays < 2) {
      await expect(forecast).toHaveText("月底预测 · 已过不足 2 天，暂不推算");
      await expect(forecast).toHaveAttribute("data-forecast-state", "insufficient");
    } else {
      await expect(forecast).toHaveText(
        `月底预测（推算） · 按已过 ${elapsedDays} 天日均 ${dailyAvgText} 推算，月底约 ${projectedText} · 未设月预算`
      );
      await expect(forecast).toHaveAttribute("data-forecast-state", "projected");
      await expect(forecast).toHaveAttribute("data-elapsed-days", String(elapsedDays));
    }
    await expect(forecast).toHaveAttribute("aria-label", /推算/);
    await expect(
      overlay.locator('[data-probe="budget-calendar-allowance-label"]')
    ).toHaveCount(0);

    // 设预算：当月天数 × $2.00。
    await overlay.getByRole("button", { name: "设预算" }).click();
    const input = overlay.getByLabel("月度预算（USD）");
    await input.fill(String(budgetUsd));
    await input.press("Enter");

    // 额度线、读数与超额度标记都出现。
    await expect(
      overlay.locator('[data-probe="budget-calendar-allowance-label"]')
    ).toHaveText("每日额度 $2.00");
    const readout = overlay.locator('[data-probe="budget-calendar-readout"]');
    await expect(readout).toContainText("本月累计 $3.00");
    await expect(readout).toContainText(`预算 ${budgetText}`);
    await expect(overlay.locator('[data-probe="budget-calendar-delta"]')).toHaveText(
      `剩余 ${remainingText}`
    );
    // 有预算：预测行给出预计结余（与月累计 $3 / 已过天数 × 当月天数一致）。
    if (elapsedDays >= 2) {
      await expect(forecast).toHaveText(
        `月底预测（推算） · 按已过 ${elapsedDays} 天日均 ${dailyAvgText} 推算，月底约 ${projectedText} · 预计剩余 ${projectedRemainingText}`
      );
    } else {
      await expect(forecast).toHaveText("月底预测 · 已过不足 2 天，暂不推算");
    }
    const todayDay = overlay.locator('[data-probe="budget-calendar-day"][data-today="true"]');
    await expect(todayDay).toHaveAttribute("data-over", "true");
    await expect(
      overlay.locator('[data-probe="budget-calendar-day"][data-over="true"]')
    ).toHaveCount(1);

    // 本机存储：预算与开关都持久化。
    expect(
      await page.evaluate((key) => {
        const raw = window.localStorage.getItem(key);
        return raw ? JSON.parse(raw) : null;
      }, BUDGET_KEY)
    ).toEqual({ monthlyUsd: budgetUsd });
    expect(await page.evaluate((key) => window.localStorage.getItem(key), TOGGLE_KEY)).toBe(
      "true"
    );

    // 刷新：开关与预算都在，叠加层与读数仍在。
    await page.reload();
    await openUsage(page);
    await expect(page.locator('[data-probe="budget-calendar-toggle"]')).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    const overlayAfter = page.locator('[data-probe="budget-calendar-overlay"]');
    await expect(overlayAfter).toBeVisible();
    await expect(
      overlayAfter.locator('[data-probe="budget-calendar-allowance-label"]')
    ).toHaveText("每日额度 $2.00");
    await expect(overlayAfter.locator('[data-probe="budget-calendar-readout"]')).toContainText(
      "本月累计 $3.00"
    );
    await expect(
      overlayAfter.locator('[data-probe="budget-calendar-day"][data-today="true"]')
    ).toHaveAttribute("data-over", "true");
    await expect(overlayAfter.locator('[data-probe="budget-calendar-forecast"]')).toBeVisible();

    // 过去月不渲染月底预测（不留空壳）；切回当月后预测行回来。
    await overlayAfter.locator('[data-probe="budget-calendar-prev"]').click();
    await expect(overlayAfter.locator('[data-probe="budget-calendar-forecast"]')).toHaveCount(0);
    await overlayAfter.locator('[data-probe="budget-calendar-next"]').click();
    await expect(overlayAfter.locator('[data-probe="budget-calendar-forecast"]')).toBeVisible();

    // 关闭：叠加层消失，365 天网格仍在。
    await page.locator('[data-probe="budget-calendar-toggle"]').click();
    await expect(page.locator('[data-probe="budget-calendar-toggle"]')).toHaveAttribute(
      "aria-pressed",
      "false"
    );
    await expect(page.locator('[data-probe="budget-calendar-overlay"]')).toHaveCount(0);
    await expect(page.locator('[data-probe="calendar-day"]')).toHaveCount(365);
  });
});

test.describe("月预算越线提醒（Issue #557）", () => {
  test("超出预算：打开用量页提醒一次，提醒中心留档并可跳回用量页，刷新不重复", async ({
    page
  }) => {
    await page.clock.setFixedTime(FIXED_NOW);
    await seedMonthlyBudget(page, 2);
    await openUsage(page);

    // 当月夹具花费 $3.00 > 预算 $2.00：直接报 over 档。
    await expect(page.getByRole("status").getByText(OVER_MESSAGE)).toBeVisible({
      timeout: 15_000
    });
    const now = new Date(FIXED_NOW);
    const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    expect(await storedAlertedKeys(page)).toEqual([`${monthKey}:over`]);

    // 切到会话分析页：提醒中心保留未读，点条目跳回用量总览并标记已读。
    await page.getByRole("tab", { name: "会话分析" }).click();
    const bell = page.getByRole("button", { name: /提醒中心/ });
    await expect(bell).toHaveAccessibleName("提醒中心，1 条未读");
    await bell.click();
    const panel = page.getByRole("dialog", { name: "提醒中心" });
    await expect(panel.getByText("月预算", { exact: true })).toBeVisible();
    await expect(panel.getByText(OVER_MESSAGE)).toBeVisible();
    await panel.getByRole("button", { name: /本月预算已超出/ }).click();
    await expect(page.getByRole("tab", { name: USAGE_TAB })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await expect(panel).toHaveCount(0);

    // 刷新：去重键仍在，不再弹提醒、也不新增条目。
    await page.reload();
    await openUsage(page);
    await page.waitForTimeout(1_000);
    await expect(page.getByRole("status").getByText(OVER_MESSAGE)).toHaveCount(0);
    expect(await storedAlertedKeys(page)).toEqual([`${monthKey}:over`]);

    const readBell = page.getByRole("button", { name: "提醒中心" });
    await expect(readBell).toHaveAccessibleName("提醒中心");
    await readBell.click();
    const reopened = page.getByRole("dialog", { name: "提醒中心" });
    await expect(reopened.getByText("月预算", { exact: true })).toHaveCount(1);
    await expect(reopened.getByText(OVER_MESSAGE)).toHaveCount(1);
  });

  test("关闭月预算提醒：新场景不提醒、不 mark、不留档", async ({ page }) => {
    await page.clock.setFixedTime(FIXED_NOW);
    await seedMonthlyBudget(page, 2);
    await page.goto("/");

    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("region", { name: "设置" });
    const toggle = settings.getByRole("checkbox", { name: "月预算提醒" });
    await expect(toggle).toBeChecked();
    await toggle.uncheck();
    await expect(toggle).not.toBeChecked();
    await settings.getByRole("button", { name: "关闭" }).click();

    expect(
      await page.evaluate(() =>
        JSON.parse(localStorage.getItem("cca-alert-rules-v1") ?? "{}")
      )
    ).toMatchObject({ monthlyBudget: false });

    await page.getByRole("tab", { name: USAGE_TAB }).click();
    await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: READY });
    await page.waitForTimeout(1_000);

    await expect(page.getByRole("status").getByText(OVER_MESSAGE)).toHaveCount(0);
    expect(await storedAlertedKeys(page)).toEqual([]);

    await page.getByRole("button", { name: /提醒中心/ }).click();
    const inbox = page.getByRole("dialog", { name: "提醒中心" });
    await expect(
      inbox.getByText("还没有提醒。达到阈值或出现异常日时，会在这里留一条。")
    ).toBeVisible();
  });
});
