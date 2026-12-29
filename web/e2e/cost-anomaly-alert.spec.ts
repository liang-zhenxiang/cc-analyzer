import type { Page } from "@playwright/test";
import { test, expect, emptyScenario } from "./fixtures";

/**
 * 成本异常日主动提醒的端到端（Issue #559）。
 *
 * 夹具：7 天基线每天 40–60 万 sonnet token（成本 $1.20–$1.80，均值 $1.50，
 * 样本 sd ≈ $0.1732），昨天同样 50 万 token 但换成 opus（成本 $7.50）。
 * 总 token 没有陡升（token 异常不触发，不会抑制成本异常），成本 z ≈ +34.64
 * → 提醒「12-xx 估算成本异常（+34.6σ，$7.50）」。
 *
 * 双引擎（Chromium + WebKit）都跑；固定时钟在本地今天中午，跨午夜运行时
 * Node 侧夹具与浏览器侧 Date.now() 不会分属两天。
 */

const HOME = "/Users/e2e";
const CWD = "/repo/cost-anomaly";
const PROJECT_LABEL = "-repo-cost-anomaly";
const SESSION_ID = "cost-anomaly-e2e-0001";
const SESSION_PATH = `${HOME}/.claude/projects/${PROJECT_LABEL}/${SESSION_ID}.jsonl`;
const COST_ALERTED_KEY = "cca-cost-anomaly-alerted-v1";
const RULES_KEY = "cca-alert-rules-v1";
const USAGE_TAB = "用量总览";
const READY = 30_000;

const tzOverride = process.env.TZ?.trim() ? process.env.TZ.trim() : undefined;

const FIXED_NOW = (() => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0).getTime();
})();

function localIso(daysAgo: number, hour: number, minute = 0): string {
  const base = new Date(FIXED_NOW);
  return new Date(
    base.getFullYear(),
    base.getMonth(),
    base.getDate() - daysAgo,
    hour,
    minute,
    0
  ).toISOString();
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** 昨天（本地日）的 `YYYY-MM-DD` 与中文日期标签。 */
function yesterdayParts(): {
  day: string;
  label: string;
  fullLabel: string;
  monthDay: string;
} {
  const base = new Date(FIXED_NOW);
  const date = new Date(base.getFullYear(), base.getMonth(), base.getDate() - 1);
  const day = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  const monthDay = `${date.getMonth() + 1}月${date.getDate()}日`;
  return {
    day,
    label: monthDay,
    fullLabel: `${date.getFullYear()}年${monthDay}`,
    monthDay: day.slice(5)
  };
}

const YESTERDAY = yesterdayParts();
const MESSAGE = `${YESTERDAY.monthDay} 估算成本异常（+34.6σ，$7.50）`;

function sessionContent(): string {
  const base = {
    sessionId: SESSION_ID,
    cwd: CWD,
    gitBranch: "main",
    version: "2.1.0",
    isSidechain: false
  };
  const lines: string[] = [];
  lines.push(
    JSON.stringify({
      ...base,
      type: "user",
      timestamp: localIso(8, 11, 59),
      uuid: "cost-anomaly-user-1",
      parentUuid: null,
      message: { role: "user", content: "开始记录" }
    })
  );

  // 索引 0 → 8 天前，索引 6 → 2 天前（7 天 sonnet 基线），索引 7 → 昨天（opus）。
  const tokens = [400_000, 500_000, 600_000, 500_000, 500_000, 500_000, 500_000, 500_000];
  tokens.forEach((value, index) => {
    lines.push(
      JSON.stringify({
        ...base,
        type: "assistant",
        timestamp: localIso(8 - index, 12),
        uuid: `cost-anomaly-asst-${index}`,
        parentUuid: index === 0 ? "cost-anomaly-user-1" : `cost-anomaly-asst-${index - 1}`,
        message: {
          id: `cost-anomaly-msg-${index}`,
          role: "assistant",
          model:
            index === 7
              ? "claude-opus-4-1-20250805"
              : "claude-sonnet-4-5-20250929",
          content: [{ type: "text", text: "一轮调用。" }],
          usage: {
            input_tokens: value,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0
          }
        }
      })
    );
  });
  return lines.join("\n");
}

function costAnomalyScenario() {
  return emptyScenario({ files: { [SESSION_PATH]: sessionContent() } });
}

test.use({
  scenario: costAnomalyScenario(),
  ...(tzOverride ? { timezoneId: tzOverride } : {})
});

function costAlertedDates(page: Page): Promise<string[]> {
  return page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as { alerted?: Record<string, unknown> };
      return Object.keys(parsed.alerted ?? {});
    } catch {
      return [];
    }
  }, COST_ALERTED_KEY);
}

async function openUsage(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("tab", { name: USAGE_TAB }).click();
  await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: READY });
}

test.describe("成本异常日主动提醒", () => {
  test("昨天成本陡升：打开用量页提醒一次、提醒中心留档，点条目展开当天回望，刷新不重复", async ({
    page
  }) => {
    await page.clock.setFixedTime(FIXED_NOW);
    await openUsage(page);

    await expect(page.getByRole("status").getByText(MESSAGE)).toBeVisible({
      timeout: 15_000
    });
    expect(await costAlertedDates(page)).toEqual([YESTERDAY.day]);
    // 总 token 没有陡升：token 异常不触发，两条提醒的去重键彼此独立。
    expect(
      await page.evaluate(() =>
        Object.keys(localStorage).filter((key) => key.startsWith("cca-anomaly-alerts:"))
      )
    ).toEqual([]);

    // 切到会话分析页：提醒中心保留未读，点条目跳回用量总览并展开昨天。
    await page.getByRole("tab", { name: "会话分析" }).click();
    const bell = page.getByRole("button", { name: /提醒中心/ });
    await expect(bell).toHaveAccessibleName("提醒中心，1 条未读");
    await bell.click();
    const panel = page.getByRole("dialog", { name: "提醒中心" });
    await expect(panel.getByText("成本异常日", { exact: true })).toBeVisible();
    await expect(panel.getByText(MESSAGE)).toBeVisible();
    await panel.getByRole("button", { name: /估算成本异常/ }).click();

    await expect(page.getByRole("tab", { name: USAGE_TAB })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await expect(panel).toHaveCount(0);
    const detail = page.locator("[data-calendar-sessions]");
    await expect(detail).toBeVisible();
    await expect(detail).toContainText(`${YESTERDAY.label} · 1 个会话`);
    await expect(page.locator("[data-probe='day-timeline']")).toBeVisible();
    await expect(
      page.locator(
        `[data-probe='calendar-day'][aria-expanded='true'][aria-label^='${YESTERDAY.fullLabel}']`
      )
    ).toHaveCount(1);

    // 刷新：去重键仍在，不再弹提醒、也不新增条目。
    await page.reload();
    await page.getByRole("tab", { name: USAGE_TAB }).click();
    await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: READY });
    await page.waitForTimeout(1_000);
    await expect(page.getByRole("status").getByText(MESSAGE)).toHaveCount(0);
    expect(await costAlertedDates(page)).toEqual([YESTERDAY.day]);

    const readBell = page.getByRole("button", { name: "提醒中心" });
    await expect(readBell).toHaveAccessibleName("提醒中心");
    await readBell.click();
    const reopened = page.getByRole("dialog", { name: "提醒中心" });
    await expect(reopened.getByText("成本异常日", { exact: true })).toHaveCount(1);
    await expect(reopened.getByText(MESSAGE)).toHaveCount(1);
  });

  test("关闭成本异常日提醒：不提醒、不 mark、不留档（Issue #537 规则）", async ({
    page
  }) => {
    await page.clock.setFixedTime(FIXED_NOW);
    await page.goto("/");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("region", { name: "设置" });
    const toggle = settings.getByRole("checkbox", { name: "成本异常日提醒", exact: true });
    await expect(toggle).toBeChecked();
    await toggle.uncheck();
    await expect(toggle).not.toBeChecked();
    await settings.getByRole("button", { name: "关闭" }).click();

    expect(
      await page.evaluate(
        (key) => JSON.parse(localStorage.getItem(key) ?? "{}"),
        RULES_KEY
      )
    ).toMatchObject({ costAnomaly: false });

    await page.getByRole("tab", { name: USAGE_TAB }).click();
    await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: READY });
    await page.waitForTimeout(1_000);

    await expect(page.getByRole("status").getByText(MESSAGE)).toHaveCount(0);
    expect(await costAlertedDates(page)).toEqual([]);

    await page.getByRole("button", { name: /提醒中心/ }).click();
    const inbox = page.getByRole("dialog", { name: "提醒中心" });
    await expect(
      inbox.getByText("还没有提醒。达到阈值或出现异常日时，会在这里留一条。")
    ).toBeVisible();
  });
});
