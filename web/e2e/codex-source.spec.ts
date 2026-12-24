import {
  test,
  expect,
  codexScenario,
  codexProgressiveScenario,
  recentActivityScenario
} from "./fixtures";

/**
 * Codex 本地日志接入（Issue #445 第一步）。
 *
 * 场景只装一份 Codex rollout（无 Claude 会话）：用量页的读数因此全部来自
 * Codex，且可以逐字对账——两次增量记录的 `total_tokens` 之和是 30,800。
 *
 * 两个引擎都跑（Chromium + WebKit）：Codex 扫描走的是同一套 bridge 调用，
 * 但 WebKit 是 macOS Tauri 的真实渲染引擎，值得覆盖。
 */

test.use({ scenario: codexScenario() });

const DASHBOARD = "用量总览";
/** WebKit 在本机冷启动 + 并行跑多个项目时明显更慢；就绪类断言给足时间。 */
const READY = 30_000;

test.describe.configure({ timeout: 90_000 });

test.describe("Codex 本地日志", () => {
  test("用量页把 Codex rollout 计入 token、会话与项目", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("tab", { name: DASHBOARD }).click();
    await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: READY });

    const dashboard = page.getByLabel(DASHBOARD);
    await expect(dashboard).toBeVisible();

    // 30,800 = 10,500 + 20,300（两次 usage 的 total_tokens）。若把
    // cached_input_tokens 既算进 input 又单独算 cacheRead，这里会变成 47,800。
    const tokensTile = dashboard
      .locator("div[class*='kpiRow']")
      .getByText("Tokens 总量", { exact: true })
      .locator("..");
    await expect(tokensTile.getByText("30,800", { exact: true })).toBeVisible({ timeout: READY });

    // 会话数 1：一份 rollout 就是一个会话；消息数 2：两条用量记录。
    const sessionsTile = dashboard
      .locator("div[class*='kpiRow']")
      .getByText("会话数", { exact: true })
      .locator("..");
    await expect(sessionsTile.getByText("1", { exact: true })).toBeVisible({ timeout: READY });

    // 项目标签取 cwd 末段（/repo/codex-demo → codex-demo）。
    const projects = page.getByRole("img", { name: "按项目分布" });
    await expect(projects).toBeVisible({ timeout: READY });
    await expect(projects).toContainText("codex-demo", { timeout: READY });
    // Issue #447：项目行标明来源；窗口来源口径带给出 Codex 占比。
    await expect(projects).toContainText("含 Codex 100%", { timeout: READY });
    await expect(page.locator('[data-probe="project-source-note"]')).toContainText(
      "全部来自 Codex",
      { timeout: READY }
    );
    await expect(page.locator('[data-probe="kpi-source-basis"]')).toBeVisible({ timeout: READY });
    await expect(page.getByText(/本窗口 100% token 来自 Codex/)).toBeVisible({ timeout: READY });

    // 模型名原样展示（非 Claude 家族不猜版本）。
    await expect(
      page.locator("span[class*='modelName']", { hasText: "gpt-5-codex" })
    ).toBeVisible({ timeout: READY });
  });

  test("消息与 reasoning 原文不进入 DOM", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("tab", { name: DASHBOARD }).click();
    await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: READY });

    const body = page.locator("body");
    await expect(body).not.toContainText("CODEX-E2E-MESSAGE-DO-NOT-RENDER");
    await expect(body).not.toContainText("CODEX-E2E-REASONING-DO-NOT-RENDER");
  });

  test("Codex 走 Rust 预筛命令，而不是整文件 read_text", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("tab", { name: DASHBOARD }).click();
    await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: READY });

    const log = await page.evaluate(
      () =>
        (window as unknown as { __CCA_E2E_LOG__?: Array<{ op: string; args: unknown[] }> })
          .__CCA_E2E_LOG__ ?? []
    );
    expect(log.filter((entry) => entry.op === "read_codex_token_lines").length).toBeGreaterThan(0);
    // 整文件读取带 `.codex/` 路径的一次都不该出现。
    expect(
      log.filter(
        (entry) => entry.op === "read_text" && JSON.stringify(entry.args).includes(".codex/")
      )
    ).toEqual([]);
  });
});

test.describe("只有 Codex、没有 Claude 目录", () => {
  // 不给 `~/.claude/projects` 声明任何目录（`emptyDirs: []`）：e2e 桩会对
  // 未声明路径抛 ENOENT，开箱门因此看到 `missing`。这是本功能的真实目标用户。
  test.use({ scenario: codexScenario({ emptyDirs: [] }) });

  test("开箱门放行，用量页直接显示 Codex 数据", async ({ page }) => {
    await page.goto("/");

    // 项目等异步自检落地后，不能停在「还没有找到会话目录」。
    await expect(page.getByText("还没有找到会话目录")).toHaveCount(0);
    await page.getByRole("tab", { name: DASHBOARD }).click();
    await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: READY });
    await expect(page.getByLabel(DASHBOARD)).toBeVisible({ timeout: READY });
    await expect(page.getByRole("img", { name: "按项目分布" })).toContainText(
      "codex-demo",
      { timeout: READY }
    );
    await expect(page.getByRole("img", { name: "按项目分布" })).toContainText("含 Codex 100%", {
      timeout: READY
    });
  });
});

test.describe("纯 Claude 场景 · 来源标注不出现", () => {
  // 需求的反向验收：没有 Codex 数据时，页面与 #445 之前一致——没有
  // 「含 Codex」小字，也没有来源口径带。
  test.use({ scenario: recentActivityScenario() });

  test("项目榜与 KPI 区都不显示 Codex 来源", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("tab", { name: DASHBOARD }).click();
    await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: READY });

    await expect(page.getByRole("img", { name: "按项目分布" })).toBeVisible({ timeout: READY });
    await expect(page.getByText(/含 Codex/)).toHaveCount(0);
    await expect(page.locator('[data-probe="project-source-note"]')).toHaveCount(0);
    await expect(page.locator('[data-probe="kpi-source-basis"]')).toHaveCount(0);
    await expect(page.getByText(/token 来自 Codex/)).toHaveCount(0);
  });
});

test.describe("数据体检按来源分区（Issue #457）", () => {
  test.use({ scenario: codexScenario() });

  test("Codex 夹具：Claude 与 Codex 两区都在，Codex 区单独判定", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "设置" }).click();
    await page.locator("[data-probe='health-check-open']").click();

    const dialog = page.locator("[data-probe='health-dialog']");
    await expect(dialog).toBeVisible();

    // 两区标题都在；Codex 场景没有 Claude 会话，Claude 区如实说未检测到。
    await expect(page.locator("[data-probe='health-claude-section']")).toBeVisible();
    await expect(page.locator("[data-probe='health-codex-section']")).toBeVisible();
    await expect(page.locator("[data-probe='health-empty']")).toBeVisible();
    await expect(page.locator("[data-probe='health-codex-empty']")).toHaveCount(0);

    // Codex 区：三条判定 + 一条定价信息项，评级独立于 Claude。
    const rows = page.locator("[data-probe='health-codex-check-row']");
    await expect(rows).toHaveCount(4, { timeout: READY });
    await expect(page.locator("[data-probe='health-codex-grade']")).toHaveText("优", {
      timeout: READY
    });
    const info = rows.filter({ hasText: "未收录定价" });
    await expect(info).toContainText("gpt-5-codex");
    await expect(info).toHaveAttribute("data-info", "true");
    // 缓存说明如实写「本次扫描命中」的数量（首次打开是 0）。
    await expect(page.locator("[data-probe='health-codex-cache']")).toContainText(
      "命中 0 个解析缓存文件",
      { timeout: READY }
    );
  });
});

test.describe("Codex 渐进扫描（Issue #539）", () => {
  test.use({ scenario: codexProgressiveScenario() });

  test("先发布近 90 天，后台补全历史后全量并入", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("tab", { name: DASHBOARD }).click();
    const dashboard = page.getByLabel(DASHBOARD);
    const tokensTile = dashboard
      .locator("div[class*='kpiRow']")
      .getByText("Tokens 总量", { exact: true })
      .locator("..");
    const sessionsTile = dashboard
      .locator("div[class*='kpiRow']")
      .getByText("会话数", { exact: true })
      .locator("..");
    const backfill = page.locator('[data-probe="usage-codex-backfill"]');

    // 历史读取被桩挂住 5s：第一段不等它，近期 30,800 先出现。
    await expect(backfill).toBeVisible({ timeout: READY });
    await expect(backfill).toContainText("正在补全 Codex 历史 0/1");
    await expect(tokensTile.getByText("30,800", { exact: true })).toBeVisible();
    await expect(sessionsTile.getByText("1", { exact: true })).toBeVisible();
    const projects = page.getByRole("img", { name: "按项目分布" });
    await expect(projects).toContainText("codex-demo");
    await expect(projects).not.toContainText("codex-history");

    // 补全结束：提示收起，历史并入全量（30,800 + 10,500 = 41,300）。
    await expect(backfill).toHaveCount(0, { timeout: READY });
    await expect(tokensTile.getByText("41,300", { exact: true })).toBeVisible();
    await expect(sessionsTile.getByText("2", { exact: true })).toBeVisible();
    await expect(projects).toContainText("codex-history");
    await expect(projects).toContainText("含 Codex 100%");
  });
});
