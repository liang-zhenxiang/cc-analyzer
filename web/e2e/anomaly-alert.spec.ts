import type { Page } from "@playwright/test";
import { test, expect, defaultScenario } from "./fixtures";

/**
 * 异常日主动提醒的端到端（Issue #471）。
 *
 * 场景只放一个会话：前 7 天每天 900–1100 token，昨天 1500 token。样本均值
 * 1000、样本标准差 64.55，于是昨天的 z = 7.75 → spike（+7.7σ）。打开用量
 * 总览时应当收到一次提醒；刷新后同一个本地日已经在 localStorage 里，不再出现。
 *
 * 两种引擎都跑：macOS Tauri 渲染在 WKWebView，toast 与 localStorage 的行为
 * 必须在 Chromium 与 WebKit 上一致。
 */

const CWD = "/repo/anomaly";
const BASE_SCENARIO = defaultScenario();
const SESSION_PATH = `${BASE_SCENARIO.home}/.claude/projects/-repo-anomaly/anomaly-e2e-0001.jsonl`;

/** 昨天（本地日）的 `MM-DD`，与页面自己的本地日口径一致。 */
function yesterdayLabel(): string {
  const date = new Date();
  date.setDate(date.getDate() - 1);
  return `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

const MESSAGE = `${yesterdayLabel()} 用量异常（+7.7σ）`;

/** 过去 8 个本地日各一条 assistant 记录；最后一条（昨天）是陡升。 */
function sessionContent(): string {
  const sessionId = "anomaly-e2e-0001";
  const base = {
    sessionId,
    cwd: CWD,
    gitBranch: "main",
    version: "2.1.0",
    isSidechain: false
  };
  const lines: string[] = [];
  const lastDay = new Date();
  lastDay.setDate(lastDay.getDate() - 8);
  lines.push(
    JSON.stringify({
      ...base,
      type: "user",
      timestamp: new Date(
        lastDay.getFullYear(),
        lastDay.getMonth(),
        lastDay.getDate(),
        11,
        59,
        0
      ).toISOString(),
      uuid: "anomaly-user-1",
      parentUuid: null,
      message: { role: "user", content: "开始记录" }
    })
  );

  // 索引 0 → 8 天前，索引 7 → 昨天。7 个基线日的样本 sd ≈ 64.55，
  // 昨天 1500 对均值 1000 → z = 7.75。
  const tokens = [1000, 1050, 950, 1000, 1100, 900, 1000, 1500];
  tokens.forEach((value, index) => {
    const day = new Date();
    day.setDate(day.getDate() - (tokens.length - index));
    lines.push(
      JSON.stringify({
        ...base,
        type: "assistant",
        timestamp: new Date(
          day.getFullYear(),
          day.getMonth(),
          day.getDate(),
          12,
          0,
          0
        ).toISOString(),
        uuid: `anomaly-asst-${index}`,
        parentUuid: index === 0 ? "anomaly-user-1" : `anomaly-asst-${index - 1}`,
        message: {
          id: `anomaly-msg-${index}`,
          role: "assistant",
          model: "claude-sonnet-4-5-20250929",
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

function anomalyScenario() {
  return defaultScenario({ files: { [SESSION_PATH]: sessionContent() } });
}

test.use({ scenario: anomalyScenario() });

function alertedKeys(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    Object.keys(localStorage).filter((key) => key.startsWith("cca-anomaly-alerts:"))
  );
}

test.describe("异常日主动提醒", () => {
  test("昨天异常：打开用量页提醒一次，刷新后不再出现", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("tab", { name: "用量总览" }).click();

    await expect(page.getByRole("status").getByText(MESSAGE)).toBeVisible({ timeout: 15_000 });

    const keys = await alertedKeys(page);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toContain(yesterdayLabel());

    await page.reload();
    await page.getByRole("tab", { name: "用量总览" }).click();
    // 扫描完成后的确定性读数是 8 天 token 合计 8,500；先等它出现，再给评估
    // effect 一拍时间，然后确认同一日期没有再次提醒。
    await expect(page.getByText("8,500", { exact: true }).first()).toBeVisible({
      timeout: 15_000
    });
    await page.waitForTimeout(1_000);
    // 晨报里也会显示同一句异常文案，所以这里只看 toast 容器（role=status）。
    await expect(page.getByRole("status").getByText(MESSAGE)).toHaveCount(0);
    expect(await alertedKeys(page)).toHaveLength(1);
  });

  test("关闭异常日提醒：打开用量页也不提醒、不 mark、不留档（Issue #537）", async ({ page }) => {
    await page.goto("/");
    // 默认停在会话分析页：异常日提醒只在用量页评估，先关开关再进用量页。
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("region", { name: "设置" });
    const toggle = settings.getByRole("checkbox", { name: "异常日提醒", exact: true });
    await expect(toggle).toBeChecked();
    await toggle.uncheck();
    await expect(toggle).not.toBeChecked();
    await settings.getByRole("button", { name: "关闭" }).click();

    expect(
      await page.evaluate(() =>
        JSON.parse(localStorage.getItem("cca-alert-rules-v1") ?? "{}")
      )
    ).toMatchObject({ anomaly: false });

    await page.getByRole("tab", { name: "用量总览" }).click();
    // 等扫描与读数落定，再给评估 effect 一拍时间。
    await expect(page.getByText("8,500", { exact: true }).first()).toBeVisible({
      timeout: 15_000
    });
    await page.waitForTimeout(1_000);

    await expect(page.getByRole("status").getByText(MESSAGE)).toHaveCount(0);
    expect(await alertedKeys(page)).toHaveLength(0);

    await page.getByRole("button", { name: /提醒中心/ }).click();
    const inbox = page.getByRole("dialog", { name: "提醒中心" });
    // 关的是 token 异常日提醒：同一夹具在成本口径下也会陡升（成本异常日是
    // 独立规则，Issue #559），这里只确认 token 异常没有留档。
    await expect(inbox.getByText(MESSAGE)).toHaveCount(0);
    await expect(inbox.getByText(/用量异常/)).toHaveCount(0);
  });
});
