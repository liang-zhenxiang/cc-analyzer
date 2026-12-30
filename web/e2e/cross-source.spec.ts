import {
  expect,
  test,
  codexScenario,
  crossSourceActiveScenario,
  crossSourceScenario,
  crossSourceSharedProjectScenario,
  recentActivityScenario
} from "./fixtures";

/**
 * 跨来源对比面板（Issue #463）的端到端：双来源 / 纯 Claude / 只有 Codex
 * 三条状态分支。两个引擎都跑（Chromium + WebKit）：WebKit 是 macOS Tauri
 * 的真实渲染引擎，`<details>` 的键盘展开与 SVG 柱体都在这里量。
 */

const DASHBOARD = "用量总览";
const READY = 30_000;

test.describe.configure({ timeout: 90_000 });

async function openUsage(page: import("@playwright/test").Page) {
  await page.goto("/");
  await page.getByRole("tab", { name: DASHBOARD }).click();
  await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: READY });
}

type LogEntry = { op: string; args: unknown[] };

/** 桩把推给 Rust 的托盘读数记在 `__CCA_E2E_LOG__`，这里取最后一条。 */
function trayReadouts(page: import("@playwright/test").Page): Promise<unknown[]> {
  return page.evaluate(() =>
    (
      (window as unknown as { __CCA_E2E_LOG__?: LogEntry[] }).__CCA_E2E_LOG__ ?? []
    )
      .filter((entry) => entry.op === "update_tray_readout")
      .map((entry) => (entry.args[0] as { readout: unknown }).readout)
  );
}

test.describe("双来源", () => {
  test.use({ scenario: crossSourceScenario() });

  test("并排显示两侧读数、分开的成本与共用纵轴的趋势", async ({ page }) => {
    await openUsage(page);

    const panel = page.locator('[data-probe="cross-source-panel"]');
    await expect(panel).toBeVisible({ timeout: READY });

    // 份额：61,600 : 30,800 → 67% / 33%，合计 100。
    await expect(panel.getByText("Claude 67%", { exact: true })).toBeVisible();
    await expect(panel.getByText("33% Codex", { exact: true })).toBeVisible();
    await expect(panel.getByText("按 token 占比", { exact: true })).toBeVisible();

    // 来源名是可见文本，不是只存在于 aria-label。
    const sides = panel.locator('[data-probe="cross-source-side"]');
    await expect(sides).toHaveCount(2);
    await expect(sides.nth(0)).toContainText("Claude");
    await expect(sides.nth(0)).toContainText("61,600");
    await expect(sides.nth(1)).toContainText("Codex");
    await expect(sides.nth(1)).toContainText("30,800");

    // 成本分开：Claude 有价、Codex 未定价；没有合计金额。
    const costs = panel.locator('[data-probe="cross-source-cost"]');
    await expect(costs).toHaveCount(2);
    await expect(costs.nth(0)).toHaveAttribute("data-priced", "true");
    await expect(costs.nth(0)).toContainText("$");
    await expect(costs.nth(1)).toHaveAttribute("data-priced", "false");
    await expect(costs.nth(1)).toContainText("未定价");
    await expect(panel.getByText("合计", { exact: true })).toHaveCount(0);

    // 模型：两侧各 Top 3，未定价标记可见。
    const modelColumns = panel.locator('[data-probe="cross-source-models"] > div');
    await expect(modelColumns).toHaveCount(2);
    await expect(modelColumns.nth(0)).toContainText("Claude · 占本来源");
    await expect(modelColumns.nth(1)).toContainText("Codex · 占本来源");
    await expect(modelColumns.nth(1)).toContainText("未定价");

    // 趋势两轨共用纵轴，行标签常显。
    const chart = panel.locator('[data-probe="cross-source-trend"]');
    await expect(chart).toBeVisible();
    await expect(chart).toHaveAttribute("aria-label", /Claude 与 Codex 两条轨共用纵轴/);
    await expect(panel.getByText("两侧共用纵轴", { exact: true })).toBeVisible();
  });

  test("按项目对照：同项目两侧并排、共用全表最大刻度、未定价如实标注", async ({ page }) => {
    await openUsage(page);
    const panel = page.locator('[data-probe="cross-source-panel"]');
    await expect(panel).toBeVisible({ timeout: READY });

    const projects = panel.locator('[data-probe="cross-source-projects"]');
    await expect(projects).toBeVisible();
    await expect(projects.getByRole("heading", { name: "按项目对照" })).toBeVisible();
    await expect(projects).toContainText("条宽共用全表最大刻度，不各自归一化");
    await expect(projects).toContainText("两侧成本分开估算、永不合计");

    const rows = projects.locator('[data-probe="cross-source-project"]');
    await expect(rows).toHaveCount(3);
    // totalTokens 降序：45,000 / 30,800 / 16,600。
    await expect(rows.nth(0)).toContainText("claude-api");
    await expect(rows.nth(1)).toContainText("codex-demo");
    await expect(rows.nth(2)).toContainText("claude-web");

    // claude-api：Claude 45,000 / Codex 0 → 另一侧成本是「—」而不是 $0.00。
    const apiSides = rows.nth(0).locator('[data-probe="cross-source-project-side"]');
    await expect(apiSides.nth(0)).toContainText("Claude");
    await expect(apiSides.nth(0)).toContainText("45,000 token");
    await expect(apiSides.nth(0)).toContainText("1 会话");
    await expect(
      apiSides.nth(0).locator('[data-probe="cross-source-project-cost"]')
    ).toHaveAttribute("data-priced", "true");
    await expect(apiSides.nth(1)).toContainText("0 token");
    await expect(apiSides.nth(1).locator('[data-probe="cross-source-project-cost"]')).toHaveText(
      "—"
    );
    await expect(rows.nth(0)).toContainText("两侧合计 45,000 token");

    // codex-demo：Codex 30,800、gpt-5-codex 未定价；Claude 侧为 0。
    const codexSides = rows.nth(1).locator('[data-probe="cross-source-project-side"]');
    await expect(codexSides.nth(0)).toContainText("0 token");
    await expect(codexSides.nth(1)).toContainText("30,800 token");
    await expect(codexSides.nth(1)).toContainText("1 会话");
    const codexCost = codexSides.nth(1).locator('[data-probe="cross-source-project-cost"]');
    await expect(codexCost).toHaveAttribute("data-priced", "false");
    await expect(codexCost).toHaveText("未定价");
    await expect(rows.nth(1)).toContainText("两侧合计 30,800 token");

    // claude-web：16,600。
    await expect(rows.nth(2)).toContainText("16,600 token");
    await expect(rows.nth(2)).toContainText("两侧合计 16,600 token");

    // 共用全表最大刻度 = 45,000：45,000→100%，30,800→68.44%，16,600→36.89%，0→0。
    const widthOf = async (row: number, side: number) =>
      parseFloat(
        await rows
          .nth(row)
          .locator('[data-probe="cross-source-project-side"]')
          .nth(side)
          .locator('span[class*="projectBar"]')
          .evaluate((element) => (element as HTMLElement).style.width)
      );
    expect(await widthOf(0, 0)).toBeCloseTo(100, 3);
    expect(await widthOf(1, 1)).toBeCloseTo((30_800 / 45_000) * 100, 3);
    expect(await widthOf(2, 0)).toBeCloseTo((16_600 / 45_000) * 100, 3);
    expect(await widthOf(0, 1)).toBe(0);

    // 显示名用 formatProjectPath：不渲染绝对路径，也不显示编码目录名。
    const text = (await projects.textContent()) ?? "";
    expect(text).not.toContain("/repo/");
    expect(text).not.toContain("-repo-");
  });

  test("「查看按天读数」键盘可展开，表格行数等于窗口天数", async ({ page }) => {
    await openUsage(page);
    const panel = page.locator('[data-probe="cross-source-panel"]');
    await expect(panel).toBeVisible({ timeout: READY });

    const scope = panel.getByText(/^近 \d+ 天$/);
    await expect(scope).toBeVisible();
    const days = Number((await scope.textContent())?.match(/\d+/)?.[0] ?? "0");
    expect(days).toBeGreaterThan(0);

    const details = panel.locator('[data-probe="cross-source-day-table"]');
    await expect(details).not.toHaveAttribute("open", "");
    const summary = details.locator("summary");
    await summary.focus();
    await page.keyboard.press("Enter");
    await expect(details).toHaveAttribute("open", "");
    await expect(details.locator("caption")).toHaveText("按天 token 读数（本地日）");
    await expect(details.locator("tbody tr")).toHaveCount(days);
    await expect(details.locator("thead th")).toHaveText(["日期", "Claude", "Codex"]);
  });

  test("960px + 130% 字号不横向溢出，窄容器塌成单列", async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem("cca-font-scale", "1.3");
    });
    await page.setViewportSize({ width: 960, height: 900 });
    await openUsage(page);

    const panel = page.locator('[data-probe="cross-source-panel"]');
    await expect(panel).toBeVisible({ timeout: READY });

    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);

    // 面板宽度降到 720 以下：两栏塌成一列（容器查询，不靠 JS 断点）。
    await page.setViewportSize({ width: 700, height: 900 });
    await expect
      .poll(async () =>
        page
          .locator('[data-probe="cross-source-sides"]')
          .evaluate(
            (element) => getComputedStyle(element).gridTemplateColumns.split(" ").length
          )
      )
      .toBe(1);
    const narrowOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth
    }));
    expect(narrowOverflow.scrollWidth).toBeLessThanOrEqual(narrowOverflow.clientWidth);
  });

  test("高对比度下趋势柱加粗描边、份额条有内描边", async ({ page }) => {
    await page.addInitScript(() => {
      try {
        window.localStorage.setItem("cca-contrast", "high");
      } catch {
        // 隐私模式下 localStorage 不可用；没有它这条用例会跳过断言，不静默通过。
      }
    });
    await openUsage(page);

    const panel = page.locator('[data-probe="cross-source-panel"]');
    await expect(panel).toBeVisible({ timeout: READY });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.getAttribute("data-contrast")))
      .toBe("high");

    const stroke = await panel
      .locator("rect")
      .first()
      .evaluate((element) => getComputedStyle(element).strokeWidth);
    expect(stroke).toBe("2px");

    const trackShadow = await panel
      .locator('[data-probe="cross-source-share"] span[class*="shareTrack"]')
      .evaluate((element) => getComputedStyle(element).boxShadow);
    expect(trackShadow).not.toBe("none");
  });
});

/**
 * Issue #565：同一物理项目（Claude 编码标签 `-repo-claude-api` + Codex 标签
 * `claude-api`，projectPath 同为 `/repo/claude-api`）必须合并成一行。
 */
test.describe("同项目跨来源合并", () => {
  test.use({ scenario: crossSourceSharedProjectScenario() });

  test("同一 projectPath 的 Claude 与 Codex 合并为一行", async ({ page }) => {
    await openUsage(page);
    const panel = page.locator('[data-probe="cross-source-panel"]');
    await expect(panel).toBeVisible({ timeout: READY });

    const rows = panel.locator(
      '[data-probe="cross-source-projects"] [data-probe="cross-source-project"]'
    );
    await expect(rows).toHaveCount(3);

    // claude-api 行同时有 Claude 45,000 与 Codex 10,000，合计 55,000。
    const shared = rows.filter({ hasText: "claude-api" });
    await expect(shared).toHaveCount(1);
    const sides = shared.locator('[data-probe="cross-source-project-side"]');
    await expect(sides.nth(0)).toContainText("Claude");
    await expect(sides.nth(0)).toContainText("45,000 token");
    await expect(sides.nth(1)).toContainText("Codex");
    await expect(sides.nth(1)).toContainText("10,000 token");
    await expect(sides.nth(1)).toContainText("未定价");
    await expect(shared).toContainText("两侧合计 55,000 token");

    // 排序：55,000 / 30,800 / 16,600。
    await expect(rows.nth(0)).toContainText("claude-api");
    await expect(rows.nth(1)).toContainText("codex-demo");
    await expect(rows.nth(2)).toContainText("claude-web");

    // 不重复成行，也不渲染绝对路径 / 编码目录名。
    const text = (await rows.allTextContents()).join("\n");
    expect(text.match(/claude-api/g)?.length).toBe(1);
    expect(text).not.toContain("/repo/");
    expect(text).not.toContain("-repo-");
  });
});

test.describe("纯 Claude", () => {
  test.use({ scenario: recentActivityScenario() });

  test("面板整块不存在，页面不留空槽", async ({ page }) => {
    await openUsage(page);
    await expect(page.locator('[data-probe="cross-source-panel"]')).toHaveCount(0);
    await expect(page.getByLabel("跨来源对比")).toHaveCount(0);
    await expect(page.getByText("跨来源对比", { exact: true })).toHaveCount(0);
  });
});

test.describe("只有 Codex", () => {
  test.use({ scenario: codexScenario() });

  test("单列单轨 + 说明句，不画 100% 份额条", async ({ page }) => {
    await openUsage(page);

    const panel = page.locator('[data-probe="cross-source-panel"]');
    await expect(panel).toBeVisible({ timeout: READY });
    await expect(
      panel.getByText("本窗口只有 Codex 数据，暂无可比来源。", { exact: true })
    ).toBeVisible();
    await expect(panel.locator('[data-probe="cross-source-share"]')).toHaveCount(0);

    const sides = panel.locator('[data-probe="cross-source-side"]');
    await expect(sides).toHaveCount(1);
    await expect(sides.nth(0)).toContainText("Codex");
    await expect(sides.nth(0)).not.toContainText("Claude");
    await expect(panel.locator('[data-probe="cross-source-trend"]')).not.toContainText("Claude");

    // 按天表只有「日期 + Codex」两列。
    const details = panel.locator('[data-probe="cross-source-day-table"]');
    await details.locator("summary").click();
    await expect(details.locator("thead th")).toHaveText(["日期", "Codex"]);
  });
});

/**
 * Issue #466：Claude 套餐窗口只算 Claude。夹具把一份 500,000 token 的 Codex
 * 用量放进当前 5 小时窗口——过滤失效时表盘会是 547%、周层会是 654,000，两条
 * 断言都会红。跨来源面板本身仍显示两个来源（总量口径不过滤）。
 */
test.describe("Claude 套餐窗口只算 Claude", () => {
  test.use({ scenario: crossSourceActiveScenario({ statMtimeMs: Date.now() }) });

  test("表盘与滚动 7 天按 Claude-only 计算；托盘读数与页面同源", async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem(
        "cca-billing-plan",
        JSON.stringify({
          id: "custom",
          customLimitTokens: 100_000,
          customWeeklyLimitTokens: 100_000
        })
      );
    });
    await openUsage(page);

    // 5 小时窗口内 Claude 只有 30,000 + 16,600 = 46,600 → 47%。
    // Codex 的 500,000 若混进来，这里会是 547%。
    await expect(
      page.getByRole("img", { name: "当前窗口已用 47%（估算限额）" })
    ).toBeVisible();

    const weekly = page.getByLabel("周用量（滚动 7 天）");
    await expect(weekly.getByText("61,600", { exact: true })).toBeVisible();
    await expect(weekly.getByText("周预算已用 62%")).toBeVisible();
    // 92,400 是 Claude + Codex 的合计；套餐口径里它不该出现。
    await expect(weekly.getByText("92,400", { exact: true })).toHaveCount(0);

    // 跨来源面板仍是两个来源、合计 592,400：过滤只发生在套餐读数，不在总量口径。
    // 61,600 / 592,400 ≈ 10.4% → 最大余数法给出 Claude 10% / Codex 90%。
    const panel = page.locator('[data-probe="cross-source-panel"]');
    await expect(panel).toBeVisible({ timeout: READY });
    await expect(panel.getByText("Claude 10%", { exact: true })).toBeVisible();
    await expect(panel.getByText("90% Codex", { exact: true })).toBeVisible();

    // 托盘读数走同一批纯函数：周层也是 Claude-only 的 61,600。
    await expect
      .poll(async () => (await trayReadouts(page)).length, { timeout: 15_000 })
      .toBeGreaterThan(0);
    const readout = (await trayReadouts(page)).at(-1) as {
      weekly: { usedTokens: number };
    };
    expect(readout.weekly.usedTokens).toBe(61_600);
  });
});
