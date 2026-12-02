import {
  test,
  expect,
  recentActivityScenario,
  fablePlanScenario,
  fableLowSampleScenario,
  activeWindowScenario
} from "./fixtures";

/**
 * 计费窗口仪表的端到端：窗口读数、未选计划的降级、设置里选计划后的
 * 限额刻度。场景经时间平移（最新活动=昨天），因此当前窗口必然已关闭——
 * 关闭态的读数（「已关闭」）是确定可断言的。
 */

const DASHBOARD = "用量总览";

async function openUsage(page: import("@playwright/test").Page) {
  await page.goto("/");
  await page.getByRole("tab", { name: DASHBOARD }).click();
  await expect(page.getByText(/纳入统计/, { exact: false })).toBeVisible({ timeout: 15_000 });
}

/** 预置持久化的计划选择；addInitScript 在页面脚本之前跑。 */
async function seedPlan(
  page: import("@playwright/test").Page,
  plan: Record<string, unknown>
) {
  await page.addInitScript((value) => {
    localStorage.setItem("cca-billing-plan", value);
  }, JSON.stringify(plan));
}

/** 打开设置 → 选计划 → 关闭。 */
async function selectPlan(page: import("@playwright/test").Page, id: string) {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const panel = page.getByRole("region", { name: "设置" });
  await expect(panel).toBeVisible();
  await panel.getByLabel("订阅计划").selectOption(id);
  await page.getByRole("button", { name: "关闭" }).click();
}

test.use({ scenario: recentActivityScenario() });

test.describe("计费窗口", () => {
  test("当前窗口读数与来源徽章齐全；窗口已关闭时倒计时说已关闭", async ({ page }) => {
    await openUsage(page);
    const card = page.getByLabel("计费窗口", { exact: true });
    await expect(card).toBeVisible();

    await expect(card.getByText("窗口开启", { exact: true })).toBeVisible();
    // exact：关闭后底部还有一句「本窗口已关闭 · 消耗 N token」，子串匹配会撞成两个元素。
    await expect(card.getByText("已关闭", { exact: true })).toBeVisible();
    // 5h 层与周层都是读自日志的默认事实；Issue #339 起不再挂绿点。
    await expect(card.getByText("读自日志")).toHaveCount(0);
    // 关闭后没有未来：预报行整行消失，改报这个窗口已经结束（消耗只在表盘中心）。
    await expect(card.getByText("本窗口已关闭", { exact: true })).toBeVisible();
    await expect(page.locator("[data-probe='forecast-row']")).toHaveCount(0);
  });

  test("未选计划：只看消耗，不显示百分比", async ({ page }) => {
    await openUsage(page);
    const card = page.getByLabel("计费窗口", { exact: true });
    await expect(card.getByText("未选计划")).toBeVisible();
    await expect(card.getByText(/未选择订阅计划/)).toBeVisible();
  });

  test("设置里选择计划后，仪表刻度出现且口径说明可见", async ({ page }) => {
    await openUsage(page);

    await page.getByRole("button", { name: "设置", exact: true }).click();
    const panel = page.getByRole("region", { name: "设置" });
    await expect(panel).toBeVisible();
    await panel.getByLabel("订阅计划").selectOption("pro");
    await page.getByRole("button", { name: "关闭" }).click();

    await expect(page.getByRole("img", { name: /已用 \d+%/ })).toBeVisible();
    const card = page.getByLabel("计费窗口", { exact: true });
    await expect(card.getByText(/社区整理的估算值/)).toBeVisible();
  });

  test("跨多天的夹具产出历史窗口条", async ({ page }) => {
    await openUsage(page);
    const history = page.getByRole("img", { name: "历史计费窗口消耗" });
    await expect(history).toBeVisible();
  });
});

test.describe("周用量（滚动 7 天）", () => {
  test("未设预算：消耗与「不是官方重置窗口」的说明在场，无任何百分比", async ({ page }) => {
    await openUsage(page);
    const weekly = page.getByLabel("周用量（滚动 7 天）");
    await expect(weekly).toBeVisible();

    // recentActivityScenario：两个 usage 夹具（跨 4 个本地日）全部落在 7 天窗内，
    // 与 KPI 的 246,130 同源——周层的消耗必须是同一份日志算出的同一个数。
    await expect(weekly.getByText("246,130", { exact: true })).toBeVisible();
    await expect(weekly.getByText("滚动 7 天", { exact: true })).toBeVisible();
    await expect(weekly.getByText(/不是官方重置窗口/)).toBeVisible();
    await expect(weekly.getByText(/未设周预算/)).toBeVisible();
    // 夹具没有更早的活动 → 上一周期如实说 0，不造 ±100% 的「趋势」。
    await expect(weekly.getByText("上一周期 0", { exact: true })).toBeVisible();
    // 没有分母就没有比率：周层里不应出现任何百分比读数。
    await expect(weekly.getByText(/\d+%/)).toHaveCount(0);
  });

  test("设置里填周预算 → 出现对照与日均推算；清掉 → 退回只显示消耗", async ({ page }) => {
    await openUsage(page);

    await page.getByRole("button", { name: "设置", exact: true }).click();
    const panel = page.getByRole("region", { name: "设置" });
    await panel.getByLabel("周预算（可选）").fill("300000");
    await page.getByRole("button", { name: "关闭" }).click();

    const weekly = page.getByLabel("周用量（滚动 7 天）");
    await expect(weekly.getByText(/周预算已用 82%/)).toBeVisible();
    // 4 个活动日 ≥ 2 → 可推算；具体时刻随运行时间走，锁体例不锁值。
    await expect(weekly.getByText(/按日均推算 \d{2}-\d{2} \d{2}:\d{2} 触达/)).toBeVisible();

    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("region", { name: "设置" }).getByLabel("周预算（可选）").fill("");
    await page.getByRole("button", { name: "关闭" }).click();

    await expect(weekly.getByText(/未设周预算/)).toBeVisible();
    await expect(weekly.getByText(/周预算已用/)).toHaveCount(0);
    await expect(weekly.getByText(/按日均推算/)).toHaveCount(0);
    await expect(weekly.getByText(/\d+%/)).toHaveCount(0);
  });
});

/**
 * 计划档案 2026-11（Issue #413）：Ultra 没有 5 小时限制。
 * recentActivityScenario 的当前窗口已关闭，因此关闭态与 Ultra 事实块的组合
 * 是确定可断言的。
 */
test.describe("Ultra 计划档案", () => {
  test("旧 max20 静默迁移为 Ultra：保留周预算并回写 localStorage", async ({ page }) => {
    await seedPlan(page, { id: "max20", customWeeklyLimitTokens: 300_000 });
    await openUsage(page);

    // 迁移在数据层完成，界面只呈现新档位。
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const panel = page.getByRole("region", { name: "设置" });
    await expect(panel.getByLabel("订阅计划")).toHaveValue("ultra");
    await expect(panel.getByLabel("周预算（可选）")).toHaveValue("300000");
    await page.getByRole("button", { name: "关闭" }).click();

    const card = page.getByLabel("计费窗口", { exact: true });
    await expect(
      card.getByText("这个计划没有 5 小时限制。周窗口才是约束。")
    ).toBeVisible();
    await expect(page.locator('[data-probe="gauge"]')).toHaveCount(0);

    const stored = await page.evaluate(() => localStorage.getItem("cca-billing-plan"));
    expect(JSON.parse(stored ?? "{}")).toEqual({
      id: "ultra",
      customLimitTokens: null,
      customWeeklyLimitTokens: 300_000
    });
  });

  test("切到 Ultra：表盘与百分比消失，事实块与三条读数在场；切回 Pro 复原", async ({ page }) => {
    await openUsage(page);
    await selectPlan(page, "ultra");

    const card = page.getByLabel("计费窗口", { exact: true });
    await expect(page.locator('[data-probe="gauge"]')).toHaveCount(0);
    await expect(card.getByRole("img", { name: /已用 \d+%/ })).toHaveCount(0);
    await expect(page.locator('[data-probe="billing-compact"]')).toHaveCount(0);
    await expect(page.locator('[data-probe="billing-ultra"]')).toHaveCount(1);

    await expect(
      card.getByText("这个计划没有 5 小时限制。周窗口才是约束。")
    ).toHaveCount(1);
    await expect(card.getByText("本窗口消耗", { exact: true })).toHaveCount(1);
    await expect(card.getByText("窗口开启", { exact: true })).toBeVisible();
    await expect(card.getByText("窗口状态", { exact: true })).toBeVisible();
    await expect(card.getByText("已关闭", { exact: true })).toBeVisible();
    await expect(card.getByText("本窗口已关闭", { exact: true })).toBeVisible();
    await expect(card.getByText("消耗速度", { exact: true })).toHaveCount(0);
    await expect(card.getByText("预计到达限额", { exact: true })).toHaveCount(0);
    await expect(page.locator('[data-probe="forecast-row"]')).toHaveCount(0);
    await expect(card.getByText("未选计划")).toHaveCount(0);
    await expect(card.getByRole("button", { name: "去设置计划" })).toHaveCount(0);

    // 切档不刷新页面，表盘与完整布局回来。
    await selectPlan(page, "pro");
    await expect(page.locator('[data-probe="gauge"]')).toHaveCount(1);
    await expect(
      card.getByText("这个计划没有 5 小时限制。周窗口才是约束。")
    ).toHaveCount(0);
    await expect(card.getByText("消耗速度", { exact: true })).toBeVisible();
  });
});

test.describe("Fable 占周用量", () => {
  test.use({ scenario: fablePlanScenario() });

  test("Max 5× 与 Ultra 显示比例，Pro 不显示（不是显示 0）", async ({ page }) => {
    await seedPlan(page, { id: "max5" });
    await openUsage(page);

    const weekly = page.getByLabel("周用量（滚动 7 天）");
    const fableReading = weekly.locator('[data-probe="fable-share"] span').first();
    await expect(weekly.locator('[data-probe="fable-share"]')).toBeVisible();
    await expect(fableReading).toHaveText("Fable 占周用量 75.0%");
    await expect(
      weekly
        .locator('[data-probe="fable-share"]')
        .getByText("官方上限为周限额的 50%", { exact: true })
    ).toBeVisible();

    await selectPlan(page, "ultra");
    await expect(weekly.locator('[data-probe="fable-share"]')).toBeVisible();
    await expect(fableReading).toHaveText("Fable 占周用量 75.0%");

    await selectPlan(page, "pro");
    await expect(weekly.locator('[data-probe="fable-share"]')).toHaveCount(0);
  });
});

test.describe("Fable 占周用量 · 样本不足", () => {
  test.use({ scenario: fableLowSampleScenario() });

  test("周用量低于 100 万：写原文案，行内没有百分比", async ({ page }) => {
    await seedPlan(page, { id: "max5" });
    await openUsage(page);

    const weekly = page.getByLabel("周用量（滚动 7 天）");
    const row = weekly.locator('[data-probe="fable-share"]');
    await expect(row).toBeVisible();
    await expect(row.locator("span").first()).toHaveText("Fable 占比样本不足");
    // 读数行没有百分比；事实行的「50%」是官方事实。
    await expect(row.locator("span").first()).not.toContainText("%");
    // 官方事实不随样本消失。
    await expect(row.getByText("官方上限为周限额的 50%", { exact: true })).toBeVisible();
  });
});

/**
 * Issue #413：Ultra 的三条读数在 130% 字号下仍是两列、不横向溢出；
 * 「距关闭 + 「·」+ 结束时刻」是一个整体，不会被拆到两列里。
 */
test.describe("Ultra 事实档 · 130% 字号", () => {
  test.use({ scenario: activeWindowScenario() });

  test("两列对齐不溢出，距关闭与结束时刻保持同一值组", async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("cca-billing-plan", JSON.stringify({ id: "ultra" }));
      localStorage.setItem("cca-font-scale", "1.3");
    });
    await openUsage(page);

    const card = page.getByLabel("计费窗口", { exact: true });
    await expect(
      card.getByText("这个计划没有 5 小时限制。周窗口才是约束。")
    ).toBeVisible();
    await expect(card.getByText("本窗口消耗", { exact: true })).toBeVisible();
    await expect(card.getByText("窗口开启", { exact: true })).toBeVisible();
    await expect(card.getByText("距关闭", { exact: true })).toBeVisible();

    // 组合值仍是「倒计时 · 时刻」：分隔符与结束时刻没有被拆开。
    await expect(card).toContainText(/距关闭.*· \d{2}:\d{2}/);

    const noOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth
    );
    expect(noOverflow).toBe(true);
  });
});
