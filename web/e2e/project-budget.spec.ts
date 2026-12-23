import type { Locator, Page } from "@playwright/test";
import { test, expect, emptyScenario } from "./fixtures";

/**
 * 项目月度预算（Issue #503 / #531）的端到端闭环：
 * 卡片上设预算 → 卡片与成本热点行出现状态 → 刷新后保留 → 清除后消失；
 * 按月历史另测旧 v1 迁移、展开 6 个月历史、改预算保留过去月份与清除后历史仍在。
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
const BUDGET_KEY = "cca-project-budgets-v2";
const LEGACY_BUDGET_KEY = "cca-project-budgets-v1";

const tzOverride = process.env.TZ?.trim() ? process.env.TZ.trim() : undefined;

function middayToday(): number {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0).getTime();
}

function sessionFile(
  at: number = middayToday(),
  sessionId: string = SESSION_ID,
  cwd: string = CWD
): string {
  const iso = (ms: number) => new Date(ms).toISOString();
  return [
    JSON.stringify({
      type: "user",
      sessionId,
      cwd,
      gitBranch: "main",
      version: "2.1.0",
      timestamp: iso(at),
      uuid: `${sessionId}-u`,
      parentUuid: null,
      isSidechain: false,
      message: { role: "user", content: "项目预算验收会话。" }
    }),
    JSON.stringify({
      type: "assistant",
      sessionId,
      cwd,
      gitBranch: "main",
      version: "2.1.0",
      timestamp: iso(at + 5_000),
      uuid: `${sessionId}-a`,
      parentUuid: `${sessionId}-u`,
      isSidechain: false,
      message: {
        id: `${sessionId}-msg`,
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

function projectCard(page: Page, name: string = PROJECT_NAME): Locator {
  return page.locator('[data-probe="card-item"]').filter({ hasText: name });
}

function heatRow(page: Page): Locator {
  return page.locator(
    `[data-probe="cost-heatmap-row"][data-project="${PROJECT_LABEL}"]`
  );
}

type StoredBudgetState = {
  version?: number;
  defaults?: Record<string, number>;
  months?: Record<string, Record<string, number | null>>;
};

async function storedBudget(page: Page): Promise<StoredBudgetState> {
  return page.evaluate((key) => {
    const raw = window.localStorage.getItem(key);
    if (!raw) return {};
    try {
      return JSON.parse(raw) as StoredBudgetState;
    } catch {
      return {};
    }
  }, BUDGET_KEY);
}

function monthKeyOf(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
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
    const currentMonth = monthKeyOf(new Date());
    expect(await storedBudget(page)).toEqual({
      version: 2,
      defaults: {},
      months: { [currentMonth]: { [PROJECT_LABEL]: 2 } }
    });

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
    expect(await storedBudget(page)).toEqual({
      version: 2,
      defaults: {},
      months: { [currentMonth]: { [PROJECT_LABEL]: null } }
    });

    // 再刷新一次确认清除已持久化。
    await page.reload();
    await openUsage(page);
    await expect(projectCard(page).locator('[data-probe="card-budget"]')).toHaveCount(0);
    await expect(heatRow(page).locator('[data-probe="heat-budget-mark"]')).toHaveCount(0);
  });
});

/**
 * 项目预算按月历史（Issue #531）：
 * 旧版 v1 数据迁移后本月读数不变 → 展开历史看到过去月份 → 改预算只影响本月
 * 及以后（过去月份仍用旧预算）→ 清除后当月无预算、历史保留。
 *
 * 夹具在同一个项目下放「上月 10 日」与「今天」各一条 sonnet input 1M = $3.00
 * 的记录：当前月卡片必在窗口内，历史里上月也有可断言的已花金额。
 */
const HISTORY_PROJECT_LABEL = "-repo-budget-history";
const HISTORY_CWD = "/repo/budget-history";

function historyScenario() {
  const now = new Date();
  const prev = new Date(now.getFullYear(), now.getMonth() - 1, 10, 12, 0, 0);
  const dir = `${HOME}/.claude/projects/${HISTORY_PROJECT_LABEL}`;
  return emptyScenario({
    files: {
      [`${dir}/${SESSION_ID}.jsonl`]: sessionFile(
        middayToday(),
        SESSION_ID,
        HISTORY_CWD
      ),
      [`${dir}/prev-${SESSION_ID}.jsonl`]: sessionFile(
        prev.getTime(),
        `${SESSION_ID}-prev`,
        HISTORY_CWD
      )
    }
  });
}

test.describe("项目预算按月历史", () => {
  test.use({
    scenario: historyScenario(),
    ...(tzOverride ? { timezoneId: tzOverride } : {})
  });

  test("旧 v1 迁移 → 展开历史 → 改预算保留过去月份 → 清除后历史仍在", async ({
    page
  }) => {
    await page.addInitScript(
      ({ key, value }) => {
        try {
          window.localStorage.setItem(key, value);
        } catch {
          // about:blank 等无存储上下文时忽略；真实页面加载时会再次执行。
        }
      },
      {
        key: LEGACY_BUDGET_KEY,
        value: JSON.stringify({ budgets: { [HISTORY_PROJECT_LABEL]: 10 } })
      }
    );
    await openUsage(page);

    const card = projectCard(page, "budget-history");
    const now = new Date();
    const currentMonth = monthKeyOf(now);
    const prevMonth = monthKeyOf(
      new Date(now.getFullYear(), now.getMonth() - 1, 10, 12, 0, 0)
    );

    // 旧数据迁移为 defaults：本月预算 $10 生效，已花 $3 → 30%。
    const readout = card.locator('[data-probe="card-budget"]');
    await expect(readout).toContainText("$3.00 / $10.00");
    await expect(readout).toContainText("30%");
    // 历史默认收起。
    const toggle = card.getByRole("button", { name: /预算历史（近 6 个月）/ });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(card.locator('[data-probe="card-budget-history-row"]')).toHaveCount(0);

    // 展开历史：最近 6 个月，当月在前；过去月份也继承 defaults 的 $10。
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(card.locator('[data-probe="card-budget-history-row"]')).toHaveCount(6);
    const curRow = card.locator(
      `[data-probe="card-budget-history-row"][data-month="${currentMonth}"]`
    );
    const prevRow = card.locator(
      `[data-probe="card-budget-history-row"][data-month="${prevMonth}"]`
    );
    await expect(curRow).toContainText(`${currentMonth} · 本月`);
    await expect(curRow).toContainText("$3.00 / $10.00");
    await expect(curRow).toContainText("30%");
    await expect(prevRow).toContainText("$3.00 / $10.00");
    await expect(prevRow).toContainText("30%");

    // 改预算为 $2：只写当月，过去月份历史仍用旧预算 $10。
    await card.getByRole("button", { name: "改预算" }).click();
    await expect(
      card.getByText(/从本月起生效，过去月份不变/)
    ).toBeVisible();
    const input = card.getByLabel(/月度预算（USD）/);
    await input.fill("2");
    await input.press("Enter");

    await expect(readout).toContainText("$3.00 / $2.00");
    await expect(readout).toContainText("超预算 · 超出 $1.00");
    await expect(curRow).toContainText("$3.00 / $2.00");
    await expect(curRow).toContainText("超预算 · 超出 $1.00");
    await expect(
      curRow.locator('[data-probe="card-budget-history-strike"]')
    ).toHaveCount(1);
    await expect(prevRow).toContainText("$3.00 / $10.00");
    await expect(prevRow).not.toContainText("超预算");

    // 存储：v2 写当月覆盖、defaults 保留迁移值；旧 v1 键仍保留。
    expect(await storedBudget(page)).toMatchObject({
      version: 2,
      defaults: { [HISTORY_PROJECT_LABEL]: 10 },
      months: { [currentMonth]: { [HISTORY_PROJECT_LABEL]: 2 } }
    });
    expect(
      await page.evaluate((key) => window.localStorage.getItem(key), LEGACY_BUDGET_KEY)
    ).not.toBeNull();

    // 清除：当月及以后无预算，本月读数消失；历史仍保留过去月份的旧预算。
    await card.getByRole("button", { name: "改预算" }).click();
    await card.getByRole("button", { name: "清除" }).click();
    await expect(readout).toHaveCount(0);
    await expect(card.getByRole("button", { name: "设预算" })).toBeVisible();
    await expect(curRow).toContainText("无预算");
    await expect(curRow).toContainText("已花 $3.00");
    await expect(curRow).not.toContainText("$0.00");
    await expect(prevRow).toContainText("$3.00 / $10.00");
    await expect(prevRow).toContainText("30%");
  });
});
