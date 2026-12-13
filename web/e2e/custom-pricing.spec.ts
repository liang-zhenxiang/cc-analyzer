import type { Page } from "@playwright/test";
import { test, expect, emptyScenario } from "./fixtures";

/**
 * 自定义模型价格（Issue #487）的端到端闭环：
 * 设置里给第三方模型填一个单价 → KPI 从不计价变成具体金额 → 刷新后仍生效
 * → 会话数据 JSON 顶层列出实际命中的模型 id。
 *
 * 夹具刻意只放一份 `deepseek-chat` 会话：1,000,000 input token 没有任何内置
 * 快照覆盖，未填价时 KPI 必须保持 $0.00 +「未知价」；填入输入单价 $1/百万后
 * 成本恰好是 $1.00，数字可以逐字断言，不需要按比例估算。
 */

const HOME = "/Users/e2e";
const SESSION_ID = "custom-pricing-e2e";
const MODEL = "deepseek-chat";
const SAVED_JSON = `${HOME}/custom-pricing-sessions.json`;
const AT = Date.now() - 60 * 60 * 1000;

function sessionFile(): string {
  const iso = (ms: number) => new Date(ms).toISOString();
  return [
    JSON.stringify({
      type: "user",
      sessionId: SESSION_ID,
      cwd: "/repo/custom-pricing",
      gitBranch: "main",
      version: "2.1.0",
      timestamp: iso(AT),
      uuid: `${SESSION_ID}-u`,
      parentUuid: null,
      isSidechain: false,
      message: { role: "user", content: "第三方模型的一次调用。" }
    }),
    JSON.stringify({
      type: "assistant",
      sessionId: SESSION_ID,
      cwd: "/repo/custom-pricing",
      gitBranch: "main",
      version: "2.1.0",
      timestamp: iso(AT + 5_000),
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
    savePath: SAVED_JSON,
    files: {
      [`${HOME}/.claude/projects/-repo-custom-pricing/${SESSION_ID}.jsonl`]: sessionFile()
    }
  });
}

async function openUsage(page: Page) {
  await page.goto("/");
  await page.getByRole("tab", { name: "用量总览" }).click();
  await expect(page.getByLabel("用量总览")).toBeVisible();
  await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: 15_000 });
}

function costTile(page: Page) {
  return page
    .getByLabel("用量总览")
    .locator("div[class*='kpiRow']")
    .getByText("估算成本", { exact: true })
    .locator("..");
}

async function writtenFiles(page: Page) {
  return page.evaluate(() => {
    const log =
      (window as unknown as { __CCA_E2E_LOG__?: Array<{ op: string; args: unknown[] }> })
        .__CCA_E2E_LOG__ ?? [];
    return log
      .filter((entry) => entry.op === "write_text")
      .map((entry) => entry.args[0] as { path: string; contents: string });
  });
}

test.use({ scenario: scenario() });

test.describe("自定义模型价格", () => {
  test("设置里填价 → KPI 变化 → 刷新仍生效 → 导出 JSON 标注模型", async ({ page }) => {
    await openUsage(page);

    // 未填价：未知模型不进金额，脚注如实说是「未知价」，而不是 $0。
    await expect(costTile(page).getByText("$0.00")).toBeVisible();
    await expect(page.getByText(/部分会话未知价/)).toBeVisible();
    await expect(page.locator('[data-probe="kpi-custom-pricing"]')).toHaveCount(0);

    // 打开设置 →「计费窗口 → 模型定价」新增一个模型。
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const panel = page.getByRole("region", { name: "设置" });
    await expect(panel.getByRole("heading", { name: "模型定价", level: 4 })).toBeVisible();
    await panel.getByLabel("模型 id").fill(MODEL);
    await panel.getByLabel("输入单价").fill("1");
    await panel.getByLabel("输出单价").fill("0");
    await panel.getByLabel("缓存写入单价").fill("0");
    await panel.getByLabel("缓存读取单价").fill("0");
    await panel.getByRole("button", { name: "保存单价" }).click();

    // 保存成功的可见证据：列表行 + 状态提示。
    await expect(panel.getByText(/已保存 deepseek-chat/)).toBeVisible();
    const row = panel.locator('[data-probe="custom-price-row"]');
    await expect(row).toContainText(MODEL);
    await expect(row).toContainText("$1.00");

    await panel.getByRole("button", { name: "关闭" }).click();

    // 1,000,000 input × $1 / 百万 = $1.00；金额与标注同时出现。
    await expect(costTile(page).getByText("$1.00")).toBeVisible();
    await expect(page.locator('[data-probe="kpi-custom-pricing"]')).toContainText(
      "含自定义价"
    );
    await expect(page.getByText(/含自定义价模型：deepseek-chat/)).toBeVisible();
    await expect(page.getByText(/部分会话未知价/)).toHaveCount(0);

    // 刷新：自定义价只存本机 localStorage，重开后仍在。
    await openUsage(page);
    await expect(costTile(page).getByText("$1.00")).toBeVisible();
    await expect(page.locator('[data-probe="kpi-custom-pricing"]')).toBeVisible();

    // 导出 JSON：顶层列出实际命中的模型 id，会话金额按自定义价算。
    await page.getByRole("button", { name: "导出会话数据（JSON / NDJSON / CSV）" }).click();
    const dialog = page.getByRole("dialog", { name: "导出会话数据" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "保存…" }).click();
    await expect(page.getByText("已导出会话数据（JSON）")).toBeVisible();

    const saved = (await writtenFiles(page)).at(-1);
    expect(saved?.path).toBe(SAVED_JSON);
    const data = JSON.parse(saved?.contents ?? "{}") as {
      version: number;
      customPricingModels: string[];
      sessions: Array<{ costUsd: number | null }>;
    };
    expect(data.version).toBe(1);
    expect(data.customPricingModels).toEqual([MODEL]);
    expect(data.sessions).toHaveLength(1);
    expect(data.sessions[0]!.costUsd).toBeCloseTo(1, 6);
  });
});
