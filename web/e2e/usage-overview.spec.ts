import type { Page } from "@playwright/test";
import { test, expect, emptyScenario, recentActivityScenario } from "./fixtures";

/**
 * 用量总览的端到端覆盖：切标签、KPI 读数、provenance 徽章、
 * 时间范围切换改变柱数、分布与热力图渲染、空场景引导。
 *
 * 场景经过 `recentActivityScenario` 时间平移（见 fixtures.ts 的注释）：
 * 窗内只有两个 usage 夹具，所有计数都是确定值——
 * 10 + 6 条消息、246,130 tokens（四类合计）、2 个会话。
 */

const DASHBOARD = "用量总览";

test.use({ scenario: recentActivityScenario() });

function trendBars(page: Page) {
  return page
    .getByRole("img", { name: "每日 Token 消耗趋势" })
    .locator("rect");
}

/** KPI 数值断言的作用域：裸数字会撞上热力图的时刻刻度，先圈进读数瓦片；
 * Round CC 起周战报表也有「消息数」等行标签，所以先收进 KPI 行再找瓦片。 */
function kpiTile(page: Page, label: string) {
  return page
    .getByLabel(DASHBOARD)
    .locator("div[class*='kpiRow']")
    .getByText(label, { exact: true })
    .locator("..");
}

test.describe("用量总览", () => {
  test("切到标签后 KPI 读数与 provenance 徽章齐全", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("tab", { name: DASHBOARD }).click();
    await expect(page.getByRole("tab", { name: DASHBOARD })).toHaveAttribute("aria-selected", "true");

    const dashboard = page.getByLabel(DASHBOARD);
    await expect(dashboard).toBeVisible();

    // 首格固定是「今天」（Issue #342），今天没有记录时也是 0 而不是空白。
    const todayTile = kpiTile(page, "今天");
    await expect(todayTile).toBeVisible();
    await expect(todayTile.getByText(/\d+ 个会话 · \d+ 条消息/)).toBeVisible();
    await expect(
      dashboard.locator("div[class*='kpiRow']").locator(":scope > div").first()
    ).toHaveText(/今天/);

    // KPI：tokens / 会话 / 消息读自日志，成本按快照估算并带快照日期。
    // 246,130 同时是周层「滚动 7 天」的消耗（同一份日志），圈进 KPI 瓦片再断言。
    await expect(kpiTile(page, "Tokens 总量").getByText("246,130")).toBeVisible();
    await expect(kpiTile(page, "消息数").getByText("16", { exact: true })).toBeVisible();
    await expect(kpiTile(page, "会话数").getByText("2", { exact: true })).toBeVisible();
    // 读自日志是默认事实：Issue #339 起 KPI 行不再挂三枚同义绿点。
    await expect(dashboard.locator("div[class*='kpiRow']").getByText("读自日志")).toHaveCount(0);
    // 「按定价快照估算」七枚：KPI 的估算成本瓦片、消耗日历的色深口径徽章，
    // 加上 Round CC 的周战报与项目卡片两个面板头、Issue #429 的成本归因卡
    // （整块面板共一枚，不是每行/每卡一枚）、Issue #476 的成本热点日历
    // （面板头一枚），以及 Issue #575 的模型成本构成趋势（面板头一枚）。
    // exact 只数档位本身；周战报那枚的 detail 是另一段文字（「成本按定价快照估算」），
    // 不该被算成第二枚徽章。
    await expect(dashboard.getByText("按定价快照估算", { exact: true })).toHaveCount(7);
    await expect(dashboard.getByText(/快照日期 \d{4}-\d{2}-\d{2}/)).toBeVisible();
    // 金额读数：KPI 瓦片与（Round V3 起）一年洞察句都带 $ 金额，first() 恒落在
    // KPI 的那一枚（KPI 行在 DOM 中先于日历面板）。
    await expect(dashboard.getByText(/\$\d+\.\d{2}/).first()).toBeVisible();
  });

  test("时间范围切换改变趋势柱数", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("tab", { name: DASHBOARD }).click();

    // 默认 30 天（零填充的天也有柱），切 7 天后是 7 根。
    await expect(trendBars(page)).toHaveCount(30);
    await page.getByRole("tab", { name: "近 7 天" }).click();
    await expect(trendBars(page)).toHaveCount(7);
    await expect(page.getByRole("tab", { name: "近 7 天" })).toHaveAttribute("aria-selected", "true");
  });

  test("Token 类别切换后趋势图仍在且徽章语义不变", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("tab", { name: DASHBOARD }).click();
    await expect(trendBars(page)).toHaveCount(30);

    await page.getByRole("tab", { name: "缓存读取" }).click();
    await expect(page.getByRole("tab", { name: "缓存读取" })).toHaveAttribute("aria-selected", "true");
    await expect(trendBars(page)).toHaveCount(30);
  });

  test("按项目与按模型分布、活跃时段热力图都有内容", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("tab", { name: DASHBOARD }).click();
    const dashboard = page.getByLabel(DASHBOARD);

    const projects = page.getByRole("img", { name: "按项目分布" });
    await expect(projects).toBeVisible();
    // 坐标轴上印的是会话真实 cwd 的末段，不是编码过的目录名。
    await expect(projects).toContainText("usage-days");
    await expect(projects).toContainText("usage-models");
    await expect(projects).not.toContainText("-repo-usage-days");

    await expect(page.getByRole("img", { name: "按模型分布" })).toBeVisible();
    // 图例印「家族 + 版本」，原始 model id 收进 title（exact：svg 的 title 里也带着它）。
    // Round HH 起跷跷板的模型 A/B 下拉也有同名 option——把查询收进图例的
    // span（className 带 modelName），不再撞 strict mode。
    const modelLegend = page.locator("span[class*='modelName']", { hasText: "Opus 4.1" }).first();
    await expect(modelLegend).toBeVisible();
    await expect(dashboard.getByTitle("claude-opus-4-1-20250805").first()).toBeVisible();

    await expect(page.getByRole("img", { name: "活跃时段热力图" })).toBeVisible();
  });

  test("扫描完成后进度行收口为统计口径", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("tab", { name: DASHBOARD }).click();

    await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/已分析/)).toHaveCount(0);
  });

  test("1440×900 首屏有周战报，后续面板滚动可达", async ({ page }) => {
    // Round DD 起用量页在 KPI 之后插入了「周战报」与「会话对比」两行；实测
    // 1440×900 首屏（main 高 852）完整可见的是这两块——「按项目分布」被推到
    // 1012px、项目卡片 1249px，都要滚一次才可达，所以首屏断言改成这两块，
    // 项目卡片仍断「滚到后整块可见」。
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");
    await page.getByRole("tab", { name: DASHBOARD }).click();
    await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: 15_000 });

    // 本场景没有 cost-state、也没有未定价模型：所有成本都按定价快照折算，
    // 成本口径带与 KPI 脚注完全重复。按 Issue #422 方案 C 不渲染它，
    // 首屏承诺因此保持原样（周战报仍完整可见）。
    await expect(page.locator('[data-probe="kpi-cost-basis"]')).toHaveCount(0);

    // 「不滚动」要成立：主区必须还在顶端（内容区在自己的滚动容器里）。
    const main = page.locator("main");
    expect(await main.evaluate((element) => element.scrollTop)).toBe(0);

    await expect(page.getByRole("heading", { name: "周战报" })).toBeInViewport({ ratio: 1 });

    // Round GG 在 KPI 后插入了「工作日志」，会话对比也被推到首屏之外；
    // 首屏只断周战报，其余面板一律「滚一次可达」。
    const compare = page.getByRole("heading", { name: "会话对比" });
    await compare.scrollIntoViewIfNeeded();
    await expect(compare).toBeInViewport({ ratio: 1 });

    const arena = page.getByRole("heading", { name: "按项目分布" });
    await arena.scrollIntoViewIfNeeded();
    expect(await main.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await expect(arena).toBeInViewport({ ratio: 1 });

    const cards = page.getByRole("heading", { name: "项目卡片" });
    await cards.scrollIntoViewIfNeeded();
    await expect(cards).toBeInViewport({ ratio: 1 });
  });

  test("滚到下半屏后各面板的标题仍然可达", async ({ page }) => {
    // 截图脚本负责「把下半屏拍下来」（usage-below 视图），这条负责「有人断言过」：
    // 标题滚一次就能进视口 = 面板内容离首屏不超过一屏。面板被懒加载吞掉、或
    // 页面重新长过一屏（标题滚到底也回不来）都会在这里红。
    // 「按项目分布」在首屏（上一条已断言）；页面变长后滚到底，第一行会越过
    // 视口上缘（途中已见过），这里断言的是第二屏以下的面板。
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");
    await page.getByRole("tab", { name: DASHBOARD }).click();
    await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: 15_000 });

    const main = page.locator("main");
    await main.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    // 断言「滚到位」本身：滚不动了才算到底，否则后面的是非判断建立在过渡态上。
    const settled = await main.evaluate((element) => ({
      top: element.scrollTop,
      height: element.scrollHeight,
      view: element.clientHeight
    }));
    expect(settled.top + settled.view).toBeGreaterThanOrEqual(settled.height - 1);

    // Round CC 加了三块整行面板：日历被项目卡片推到第二屏，流向图在模型分布之后，
    // 周战报在页面顶部。这里逐个滚到它面前再断言整块可见——「滚一次可达」比
    // 「滚到底时还在视口里」更贴合产品承诺，也不因页面变长而误红。
    for (const title of [
      "按模型分布",
      "活跃时段（周 × 小时）",
      "工具与 Skill",
      "消耗日历（近 12 个月）",
      "Token 流向",
      "周战报"
    ]) {
      const heading = page.getByRole("heading", { name: title });
      await heading.scrollIntoViewIfNeeded();
      await expect(heading).toBeInViewport({ ratio: 1 });
    }
  });

  test("切到用量页再切回分析页，内容左缘不变", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("tab", { name: DASHBOARD }).click();
    await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: 15_000 });
    const usage = await page.getByLabel(DASHBOARD).evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, width: rect.width };
    });

    await page.getByRole("tab", { name: "会话分析", exact: true }).click();
    // 分析页的根是 <div class="page">，用量页的根是 <section>——两者都直接挂在
    // 主区下，比的正是「页面容器的左缘与宽度」。
    const analyzer = await page.locator("main > *").first().evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left, width: rect.width };
    });

    expect(Math.abs(usage.left - analyzer.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(usage.width - analyzer.width)).toBeLessThanOrEqual(1);
  });

  test("周战报是内容宽度的紧凑表：行名贴左、数字列紧邻（Issue #339 / #342）", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("tab", { name: DASHBOARD }).click();
    await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: 15_000 });

    const table = page.locator("[data-probe='digest-root'] table");
    await expect(table).toBeVisible();

    // 行名（th）左对齐、数字（td）右对齐——真实计算样式，不是类名。
    const labelCell = table.locator("tbody th").first();
    expect(await labelCell.evaluate((element) => getComputedStyle(element).textAlign)).toBe("left");
    expect(
      await table.locator("tbody td").first().evaluate((element) => getComputedStyle(element).textAlign)
    ).toBe("right");

    const { rows } = await table.evaluate((element) => {
      const cells = (row: Element) => {
        const label = row.querySelector("th")!.getBoundingClientRect();
        const firstValue = row.querySelector("td")!.getBoundingClientRect();
        return { labelLeft: label.left, labelRight: label.right, firstValueRight: firstValue.right };
      };
      return {
        rows: Array.from(element.querySelectorAll("tbody tr")).map(cells)
      };
    });
    const panelLeft = await page
      .locator("[data-probe='digest-root']")
      .evaluate((element) => element.getBoundingClientRect().left);
    // 面板边框 1px + 卡片内边距 12px：行名格左缘距面板左缘约 13px。
    for (const row of rows) {
      expect(row.labelLeft - panelLeft).toBeLessThanOrEqual(16);
    }

    // Issue #342：表格按内容收窄（标签列 120px、数字列各 140px），不再追着
    // KPI 的列数做百分比对齐。行名右缘到第一个数字右缘约 140px——上限 220px
    // 防的是将来又把首列撑宽、把空白从左边挪到中间。
    for (const row of rows) {
      expect(row.firstValueRight - row.labelRight).toBeLessThanOrEqual(220);
    }
  });

  test("Issue #342：视图组与范围组之间有一条 aria-hidden 的分隔线", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("tab", { name: DASHBOARD }).click();
    await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: 15_000 });

    const viewGroup = page.getByRole("tablist", { name: "总览视图" });
    const rangeGroup = page.getByRole("tablist", { name: "时间范围" });
    const divider = page.locator("[data-probe='usage-controls-divider']");
    await expect(divider).toHaveAttribute("aria-hidden", "true");

    // 1440 与 1100 两档都验：窄窗下页头会重新排布，分隔关系不能丢。
    for (const width of [1440, 1100]) {
      await page.setViewportSize({ width, height: 900 });

      const [view, range, line] = await Promise.all([
        viewGroup.boundingBox(),
        rangeGroup.boundingBox(),
        divider.boundingBox()
      ]);
      expect(view, `${width}px 下找不到视图组`).not.toBeNull();
      expect(range, `${width}px 下找不到范围组`).not.toBeNull();
      expect(line, `${width}px 下找不到分隔线`).not.toBeNull();

      // 分隔线在两组之间，且是一条 1px 宽、约 20px 高的竖线。
      expect(line!.x).toBeGreaterThanOrEqual(view!.x + view!.width);
      expect(line!.x + line!.width).toBeLessThanOrEqual(range!.x);
      expect(line!.height).toBeGreaterThanOrEqual(18);
      expect(line!.height).toBeLessThanOrEqual(22);
      expect(line!.width).toBeLessThanOrEqual(2);
      // 两组之间留出约 24px（12px gap × 2 + 1px 线），一眼能看出是两件事。
      expect(range!.x - (view!.x + view!.width)).toBeGreaterThanOrEqual(20);
    }
  });
});

test.describe("用量总览 · 空场景", () => {
  test.use({ scenario: emptyScenario() });

  test("没有会话时给出指向会话扫描的引导", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("tab", { name: DASHBOARD }).click();

    await expect(page.getByText("还没有可统计的会话")).toBeVisible();
    await expect(page.getByLabel(DASHBOARD)).toHaveCount(0);
  });
});
