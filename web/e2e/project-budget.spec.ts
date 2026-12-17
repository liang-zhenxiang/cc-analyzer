import type { Locator, Page } from "@playwright/test";
import { test, expect, emptyScenario } from "./fixtures";

/**
 * 项目月度预算（Issue #503）的端到端闭环：
 * 卡片上设预算 → 卡片与成本热点行出现状态 → 刷新后保留 → 清除后消失。
 *
 * 夹具只有一个项目、一个月内的 1M input sonnet 会话：按定价快照是 $3.00，
 * 预算填 $2.00 即超预算 $1.00，数字可以逐字断言，也不受运行日期影响
 * （时间戳取「今天本地中午」，永远落在当前自然月与 30 天窗口里）。
 *
 * 双引擎（Chromium + WebKit）都跑；TZ 透传给浏览器时区，与 Node 做月份
 * 判断时保持同一时区（同 round-gg / round-cc 的教训）。
 */

const HOME = "/Users/e2e";
const PROJECT_LABEL = "-repo-budget-alpha";
const CWD = "/repo/budget-alpha";
const PROJECT_NAME = "budget-alpha";
const SESSION_ID = "project-budget-e2e";
const MODEL = "claude-sonnet-4-5-20250929";
const BUDGET_KEY = "cca-project-budgets-v1";

const tzOverride = process.env.TZ?.trim() ? process.env.TZ.trim() : undefined;

function middayToday(): number {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0).getTime();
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
      message: { role: "user", content: "项目预算验收会话。" }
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
  await expect(page.locator('[data-probe="card-item"]')).toHaveCount(1, { timeout: READY });
}

function projectCard(page: Page): Locator {
  return page.locator('[data-probe="card-item"]').filter({ hasText: PROJECT_NAME });
}

function heatRow(page: Page): Locator {
  return page.locator(
    `[data-probe="cost-heatmap-row"][data-project="${PROJECT_LABEL}"]`
  );
}

async function storedBudget(page: Page): Promise<Record<string, number>> {
  return page.evaluate((key) => {
    const raw = window.localStorage.getItem(key);
    if (!raw) return {};
    try {
      return (JSON.parse(raw) as { budgets?: Record<string, number> }).budgets ?? {};
    } catch {
      return {};
    }
  }, BUDGET_KEY);
}

test.describe("项目月度预算", () => {
  test("卡片设预算 → 卡片与热点出现超预算状态 → 刷新保留 → 清除后消失", async ({
    page
  }) => {
    await openUsage(page);

    // 初始：没有预算读数，卡片有「设预算」入口；热点行没有预算标记。
    const card = projectCard(page);
    await expect(card).toBeVisible();
    await expect(card.locator('[data-probe="card-budget"]')).toHaveCount(0);
    await expect(heatRow(page)).toBeVisible();
    await expect(heatRow(page).locator('[data-probe="heat-budget-mark"]')).toHaveCount(0);

    // 设预算 $2.00（本月已花 $3.00 → 超预算 $1.00）。
    await card.getByRole("button", { name: "设预算" }).click();
    const input = card.getByLabel(/月度预算（USD）/);
    await input.fill("2");
    await input.press("Enter");

    await expect(card.getByText("本月预算")).toBeVisible();
    await expect(card.getByText("$3.00 / $2.00")).toBeVisible();
    await expect(card.getByText("150%")).toBeVisible();
    await expect(card.getByText("超预算 · 超出 $1.00")).toBeVisible();
    await expect(card.getByRole("progressbar")).toHaveAttribute("data-over", "true");
    await expect(card.locator('[data-probe="card-budget-strike"]')).toHaveCount(1);
    await expect(card.getByRole("button", { name: "改预算" })).toBeVisible();

    const row = heatRow(page);
    await expect(row.locator('[data-probe="heat-budget-mark"]')).toHaveText("超预算");
    await expect(row.locator('[data-probe="heat-budget-mark"]')).toHaveAttribute(
      "data-over",
      "true"
    );
    await expect(row.locator('[role="rowheader"]')).toHaveAttribute(
      "title",
      `${PROJECT_NAME}；本月预算 $2.00，已花 $3.00，150%，超预算，超出 $1.00`
    );
    expect(await storedBudget(page)).toEqual({ [PROJECT_LABEL]: 2 });

    // 刷新：只存本机 localStorage，重开后预算与状态仍在。
    await page.reload();
    await openUsage(page);
    await expect(projectCard(page).getByText("超预算 · 超出 $1.00")).toBeVisible();
    await expect(heatRow(page).locator('[data-probe="heat-budget-mark"]')).toHaveText(
      "超预算"
    );

    // 清除：卡片与热点行的预算状态都消失，存储也清空。
    await projectCard(page).getByRole("button", { name: "改预算" }).click();
    await projectCard(page).getByRole("button", { name: "清除" }).click();
    await expect(projectCard(page).locator('[data-probe="card-budget"]')).toHaveCount(0);
    await expect(projectCard(page).getByRole("button", { name: "设预算" })).toBeVisible();
    await expect(heatRow(page).locator('[data-probe="heat-budget-mark"]')).toHaveCount(0);
    expect(await storedBudget(page)).toEqual({});

    // 再刷新一次确认清除已持久化。
    await page.reload();
    await openUsage(page);
    await expect(projectCard(page).locator('[data-probe="card-budget"]')).toHaveCount(0);
    await expect(heatRow(page).locator('[data-probe="heat-budget-mark"]')).toHaveCount(0);
  });
});
