import type { Locator, Page } from "@playwright/test";
import { test, expect, emptyScenario } from "./fixtures";

/**
 * 项目详情（Issue #573）的端到端闭环（Chromium + WebKit，跑生产构建产物）。
 *
 * 夹具全部落在「今天本地中午」（beta 落在 10 天前中午），不依赖运行时刻，
 * 也不受月初 / 月末影响：
 * - detail-alpha（Claude，/repo/detail-alpha）：1 个会话，user + assistant
 *   sonnet input 1M = $3.00，标题取自 user prompt「排查导出问题」；
 * - detail-beta（Claude，/repo/detail-beta）：10 天前 1 个会话 500k = $1.50；
 * - detail-codex（Codex，/repo/detail-codex）：gpt-5-codex 30,800 token 未定价。
 *
 * 覆盖：卡片设预算 → 点「查看项目详情」→ KPI / 趋势 / 模型 / 预算 / 会话 /
 * 标签 → 点近期 Claude 会话跳到会话分析 → 返回重开 → Esc 收起并还焦点 →
 * 切区间后空态；以及 960px + 130% 下 Codex 未定价、只读会话行与不横向溢出。
 * 全程断言面板不出现绝对路径 / 编码目录名 / 日志文件名。
 */

const HOME = "/Users/e2e";
const READY = 30_000;
const NOTE_KEY = "cca-session-notes-v1";
const ALPHA_LABEL = "-repo-detail-alpha";
const ALPHA_CWD = "/repo/detail-alpha";
const ALPHA_NAME = "detail-alpha";
const ALPHA_PATH = `${HOME}/.claude/projects/${ALPHA_LABEL}/detail-claude-alpha.jsonl`;
const BETA_LABEL = "-repo-detail-beta";
const BETA_CWD = "/repo/detail-beta";
const BETA_PATH = `${HOME}/.claude/projects/${BETA_LABEL}/detail-claude-beta.jsonl`;
const CODEX_PATH = `${HOME}/.codex/sessions/2026/12/01/rollout-2026-12-01T10-00-00-detail-codex-0001.jsonl`;
const SONNET = "claude-sonnet-4-5-20250929";

test.describe.configure({ timeout: 90_000 });

function middayToday(): number {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0).getTime();
}

function middayDaysAgo(daysAgo: number): number {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, 12, 0, 0).getTime();
}

function claudeSession(
  sessionId: string,
  cwd: string,
  at: number,
  prompt: string,
  inputTokens: number
): string {
  const iso = (ms: number) => new Date(ms).toISOString();
  return (
    [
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
        message: { role: "user", content: prompt }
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
          model: SONNET,
          content: [{ type: "text", text: "完成。" }],
          usage: {
            input_tokens: inputTokens,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0
          }
        }
      })
    ].join("\n") + "\n"
  );
}

function codexRollout(at: number): string {
  const iso = (ms: number) => new Date(ms).toISOString();
  return [
    JSON.stringify({
      type: "session_meta",
      timestamp: iso(at),
      payload: {
        id: "detail-codex-0001",
        session_id: "detail-codex-0001",
        timestamp: iso(at),
        cwd: "/repo/detail-codex"
      }
    }),
    JSON.stringify({
      type: "turn_context",
      timestamp: iso(at + 1_000),
      payload: { model: "gpt-5-codex", effort: "medium", cwd: "/repo/detail-codex" }
    }),
    JSON.stringify({
      type: "token_usage_record",
      timestamp: iso(at + 5_000),
      payload: {
        usage: {
          input_tokens: 10_000,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: 500,
          reasoning_output_tokens: 0,
          total_tokens: 10_500
        }
      }
    }),
    JSON.stringify({
      type: "token_usage_record",
      timestamp: iso(at + 10_000),
      payload: {
        usage: {
          input_tokens: 20_000,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: 300,
          reasoning_output_tokens: 0,
          total_tokens: 20_300
        }
      }
    })
  ].join("\n");
}

function detailScenario() {
  return emptyScenario({
    statMtimeMs: Date.now(),
    files: {
      [ALPHA_PATH]: claudeSession(
        "detail-claude-alpha",
        ALPHA_CWD,
        middayToday(),
        "排查导出问题",
        1_000_000
      ),
      [BETA_PATH]: claudeSession(
        "detail-claude-beta",
        BETA_CWD,
        middayDaysAgo(10),
        "十天前的会话",
        500_000
      ),
      [CODEX_PATH]: codexRollout(middayToday())
    }
  });
}

test.use({ scenario: detailScenario() });

async function seedStorage(page: Page, fontScale?: string): Promise<void> {
  await page.addInitScript(
    (options: { key: string; alphaPath: string; codexPath: string; fontScale?: string }) => {
      if (options.fontScale) {
        window.localStorage.setItem("cca-font-scale", options.fontScale);
      }
      if (window.localStorage.getItem(options.key) === null) {
        window.localStorage.setItem(
          options.key,
          JSON.stringify({
            notes: {
              [options.alphaPath]: {
                note: "排查导出",
                tags: ["回归", "重要"],
                updatedAt: 1_766_000_000_000
              },
              [options.codexPath]: {
                note: "codex 备注",
                tags: ["回归"],
                updatedAt: 1_766_000_000_000
              }
            }
          })
        );
      }
    },
    {
      key: NOTE_KEY,
      alphaPath: ALPHA_PATH,
      codexPath: CODEX_PATH,
      fontScale
    }
  );
}

async function openUsage(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("tab", { name: "用量总览" }).click();
  await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: READY });
  await expect(page.locator('[data-probe="card-item"]')).toHaveCount(3, {
    timeout: READY
  });
}

function projectCard(page: Page, name: string): Locator {
  return page.locator('[data-probe="card-item"]').filter({ hasText: name });
}

function currentMonthKey(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

const PRIVATE_NEEDLES = ["/Users/", "/repo/", "-repo-", ".jsonl"];

async function expectNoPrivatePaths(panel: Locator): Promise<void> {
  const html = await panel.innerHTML();
  for (const needle of PRIVATE_NEEDLES) {
    expect(html, `详情面板 DOM 不应出现 ${needle}`).not.toContain(needle);
  }
  const text = await panel.innerText();
  for (const needle of PRIVATE_NEEDLES) {
    expect(text, `详情面板文本不应出现 ${needle}`).not.toContain(needle);
  }
}

test.describe("项目详情", () => {
  test("设预算 → 打开详情 → 各区块 → 点会话跳转 → 返回重开 → Esc 收起 → 切区间空态", async ({
    page
  }) => {
    await seedStorage(page);
    await openUsage(page);

    // 卡片上设预算 $2：$3.00 / $2.00 → 超预算 $1.00。
    const alphaCard = projectCard(page, ALPHA_NAME);
    await alphaCard.scrollIntoViewIfNeeded();
    await alphaCard.getByRole("button", { name: "设预算" }).click();
    const budgetInput = alphaCard.getByLabel(/月度预算（USD）/);
    await budgetInput.fill("2");
    await budgetInput.press("Enter");
    await expect(alphaCard.getByText("$3.00 / $2.00")).toBeVisible();
    await expect(alphaCard.getByText("超预算 · 超出 $1.00")).toBeVisible();

    // 点「查看项目详情」：面板在同一板块内展开并聚焦。
    await alphaCard.getByRole("button", { name: `查看项目详情：${ALPHA_NAME}` }).click();
    const panel = page.locator('[data-probe="project-detail-panel"]');
    await expect(panel).toBeVisible();
    await expect(page.getByRole("region", { name: `项目详情 · ${ALPHA_NAME}` })).toBeVisible();
    await expect(panel).toContainText("近 30 天 · 项目详情");
    await expect(panel).toBeFocused();

    // KPI。
    const kpi = panel.locator('[data-probe="detail-kpi"]');
    await expect(kpi.locator('[data-kpi="tokens"]')).toContainText("1.0M");
    await expect(kpi.locator('[data-kpi="sessions"]')).toContainText("1 个");
    await expect(kpi.locator('[data-kpi="messages"]')).toContainText("2 条");
    await expect(kpi.locator('[data-kpi="cost"]')).toContainText("$3.00");
    await expect(kpi.locator('[data-kpi="active-days"]')).toContainText("1 天");

    // 每日趋势：30 根柱、29 个 0 值短桩，带 aria 说明。
    const bars = panel.locator('[data-probe="detail-trend-bar"]');
    await expect(bars).toHaveCount(30);
    await expect(
      panel.locator('[data-probe="detail-trend-bar"][data-zero="true"]')
    ).toHaveCount(29);
    await expect(panel.getByRole("img", { name: /每日 token 趋势/ })).toBeVisible();

    // 模型构成。
    const modelRow = panel.locator('[data-probe="detail-model-row"]');
    await expect(modelRow).toHaveCount(1);
    await expect(modelRow).toContainText("Sonnet 4.5");
    await expect(modelRow).toContainText("1.0M token");
    await expect(modelRow).toContainText("$3.00");

    // 预算：本月超预算文字 + 斜线贯穿；近 6 个月历史。
    const budgetCurrent = panel.locator('[data-probe="detail-budget-current"]');
    await expect(budgetCurrent).toContainText("$3.00 / $2.00");
    await expect(budgetCurrent).toContainText("150%");
    await expect(budgetCurrent).toContainText("超预算 · 超出 $1.00");
    await expect(
      budgetCurrent.locator('[data-probe="detail-budget-strike"]')
    ).toHaveCount(1);
    await expect(panel.locator('[data-probe="detail-budget-history-row"]')).toHaveCount(6);
    const monthKey = currentMonthKey();
    const currentRow = panel.locator(
      `[data-probe="detail-budget-history-row"][data-month="${monthKey}"]`
    );
    await expect(currentRow).toContainText(`${monthKey} · 本月`);
    await expect(currentRow).toContainText("$3.00 / $2.00");
    await expect(currentRow).toContainText("超预算 · 超出 $1.00");

    // 近期会话：标题、读数与来源徽章；不显示路径。
    const sessionRow = panel.locator('[data-probe="detail-session-row"]');
    await expect(sessionRow).toHaveCount(1);
    await expect(sessionRow).toHaveAttribute("data-source", "claude");
    await expect(sessionRow).toContainText("Claude");
    await expect(sessionRow).toContainText("排查导出问题");
    await expect(sessionRow).toContainText("1.0M token");
    await expect(sessionRow).toContainText("$3.00");

    // 标签概览：chips + 会话数 + 备注数。
    await expect(panel).toContainText("近 30 天内 1 个会话有备注或标签");
    await expect(
      panel.locator('[data-probe="detail-tag-row"][data-tag="回归"]')
    ).toContainText("1 个会话");
    await expect(
      panel.locator('[data-probe="detail-tag-row"][data-tag="重要"]')
    ).toContainText("1 个会话");

    await expectNoPrivatePaths(panel);

    // 点近期 Claude 会话 → 跳到会话分析并打开该会话。
    await sessionRow.click();
    await expect(page.getByRole("tab", { name: "会话分析", exact: true })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await expect(page.getByLabel("会话图状态")).toContainText("会话图已加载", {
      timeout: 15_000
    });

    // 返回用量页、再次打开：Esc 收起并把焦点还给触发卡片。
    await page.getByRole("tab", { name: "用量总览" }).click();
    await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: READY });
    const reopenedCard = projectCard(page, ALPHA_NAME);
    await expect(reopenedCard).toBeVisible({ timeout: READY });
    await reopenedCard.scrollIntoViewIfNeeded();
    const reopenTrigger = reopenedCard.getByRole("button", {
      name: `查看项目详情：${ALPHA_NAME}`
    });
    await reopenTrigger.click();
    await expect(panel).toBeVisible();
    await expect(panel).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(reopenTrigger).toBeFocused();

    // 切换区间：beta 在 7 天窗口内没有记录 → 详情保留并如实显示空态；切回恢复。
    const betaCard = projectCard(page, "detail-beta");
    await betaCard.scrollIntoViewIfNeeded();
    await betaCard.getByRole("button", { name: "查看项目详情：detail-beta" }).click();
    await expect(panel).toContainText("十天前的会话");
    await page.getByRole("tab", { name: "近 7 天" }).click();
    await expect(panel).toContainText("近 7 天里没有该项目的数据。");
    await page.getByRole("tab", { name: "近 30 天" }).click();
    await expect(panel).toContainText("十天前的会话");
    await panel.getByRole("button", { name: "收起项目详情" }).click();
    await expect(panel).toHaveCount(0);
  });

  test("960px + 130% 字号：Codex 未定价、只读会话行、单列布局且不横向溢出", async ({
    page
  }) => {
    await page.setViewportSize({ width: 960, height: 900 });
    await seedStorage(page, "1.3");
    await openUsage(page);

    const codexCard = projectCard(page, "detail-codex");
    await codexCard.scrollIntoViewIfNeeded();
    await codexCard
      .getByRole("button", { name: "查看项目详情：detail-codex" })
      .click();

    const panel = page.locator('[data-probe="project-detail-panel"]');
    await expect(panel).toBeVisible();
    await expect(
      page.getByRole("region", { name: "项目详情 · detail-codex" })
    ).toBeVisible();

    // 全部未定价：KPI 写「未定价」不标「含未定价」，不出现 $0.00 假零。
    const costTile = panel.locator('[data-kpi="cost"]');
    await expect(costTile).toContainText("未定价");
    await expect(costTile).not.toContainText("含未定价");
    await expect(panel).not.toContainText("$0.00");

    // 模型构成：gpt-5-codex 未定价。
    const modelRow = panel.locator('[data-probe="detail-model-row"]');
    await expect(modelRow).toHaveCount(1);
    await expect(modelRow).toContainText("gpt-5-codex");
    await expect(modelRow).toContainText("未定价");
    await expect(modelRow).toHaveAttribute("data-priced", "false");

    // 近期会话：Codex 行静态（div），标题带模型，未定价；不显示路径。
    const codexRow = panel.locator(
      '[data-probe="detail-session-row"][data-source="codex"]'
    );
    await expect(codexRow).toHaveCount(1);
    await expect(codexRow).toContainText("Codex");
    await expect(codexRow).toContainText("Codex 会话 · gpt-5-codex");
    await expect(codexRow).toContainText("未定价");
    expect(await codexRow.evaluate((element) => element.tagName)).toBe("DIV");

    // 标签概览：Codex 会话路径同样能关联到本机备注标签。
    await expect(
      panel.locator('[data-probe="detail-tag-row"][data-tag="回归"]')
    ).toContainText("1 个会话");

    await expectNoPrivatePaths(panel);

    // 130% 字号真的生效；960 窄窗下不横向溢出，详情分区塌成单列。
    const scale = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--font-scale").trim()
    );
    expect(scale).toBe("1.3");
    const geometry = await page.evaluate(() => {
      const doc = document.documentElement;
      const root = document.querySelector<HTMLElement>('[data-probe="project-detail-panel"]')!;
      const sections = root.querySelector<HTMLElement>(
        '[data-probe="detail-trend-section"]'
      )!.parentElement!;
      const columns = getComputedStyle(sections).gridTemplateColumns
        .split(" ")
        .filter(Boolean).length;
      return {
        docScroll: doc.scrollWidth,
        docClient: doc.clientWidth,
        panelScroll: root.scrollWidth,
        panelClient: root.clientWidth,
        columns
      };
    });
    expect(geometry.docScroll).toBeLessThanOrEqual(geometry.docClient + 1);
    expect(geometry.panelScroll).toBeLessThanOrEqual(geometry.panelClient + 1);
    expect(geometry.columns).toBe(1);
  });
});
