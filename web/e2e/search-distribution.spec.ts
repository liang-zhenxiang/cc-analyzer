import type { Page } from "@playwright/test";
import { test, expect, searchDistributionScenario, SEARCH_DIST_QUERY } from "./fixtures";

/**
 * 搜索 2.0（#408）的端到端：时间筛选、项目筛选、命中分布带与空态。
 *
 * 夹具 `searchDistributionScenario()` 固定了「总命中 71 条、跨 6 个本地日、
 * 3 个项目」——每组断言都能用可对账的整数表达，不靠「有元素就行」。
 * 断言只走 role / 可访问名 / data-probe：CSS Module 的类名带哈希。
 */
test.use({ scenario: searchDistributionScenario() });

const band = (page: Page) => page.locator('[data-probe="search-distribution"]');
const statusLine = (page: Page) => page.locator('[data-probe="search-status"]');
const bars = (page: Page) => page.locator('[data-probe="search-dist-bar"]');
const segments = (page: Page) => page.locator('[data-probe="search-dist-segment"]');
const resultRows = (page: Page) => page.locator('[data-probe="search-result"]');
const timeRadio = (page: Page, value: string) =>
  page.locator(`[data-probe="search-time"] [data-value="${value}"]`);
const modeRadio = (page: Page, value: string) =>
  page.locator(`[data-probe="search-dist-mode"] [data-value="${value}"]`);
const projectSelect = (page: Page) => page.locator('[data-probe="search-project"]');
const clearFilters = (page: Page) =>
  page.locator('[data-probe="search-clear-filters"]');

/** 今天的本地日期键（`YYYY-MM-DD`）——与组件的 `data-day` 同一口径。 */
function localIsoDay(offset = 0): string {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const dayBar = (page: Page, offset = 0) =>
  page.locator(`[data-probe="search-dist-bar"][data-day="${localIsoDay(offset)}"]`);

async function openSearch(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "全局搜索" }).click();
  const dialog = page.getByRole("dialog", { name: "全局搜索" });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function runQuery(page: Page) {
  await openSearch(page);
  await page.getByLabel("搜索会话记录").fill(SEARCH_DIST_QUERY);
  // 索引是渐进构建的：等分布带出现即代表夹具已经全部进索引（带只在有命中时渲染）。
  await expect(band(page)).toBeVisible({ timeout: 20_000 });
}

test.describe("搜索 2.0 · 分布带", () => {
  test("有命中才出现分布带；data-total 与状态一致，结果行 = min(total, 50)", async ({
    page
  }) => {
    await runQuery(page);
    await expect(band(page)).toHaveAttribute("data-mode", "day");
    await expect(band(page)).toHaveAttribute("data-total", "71");
    await expect(statusLine(page)).toHaveText("71 条命中（显示前 50 条） · 已索引 71 条");
    await expect(resultRows(page)).toHaveCount(50);
    await expect(bars(page).first()).toBeVisible();
  });

  test("近 7 / 30 / 90 天的柱数为 7 / 30 / 45，90 天说明行写「每柱 2 天」", async ({
    page
  }) => {
    await runQuery(page);
    await expect(band(page)).toHaveAttribute("data-buckets", "51");

    await timeRadio(page, "7").click();
    await expect(band(page)).toHaveAttribute("data-buckets", "7");
    await expect(statusLine(page)).toContainText("64 条命中");

    await timeRadio(page, "30").click();
    await expect(band(page)).toHaveAttribute("data-buckets", "30");
    await expect(statusLine(page)).toContainText("67 条命中");

    await timeRadio(page, "90").click();
    await expect(band(page)).toHaveAttribute("data-buckets", "45");
    await expect(page.locator('[data-probe="search-dist-caption"]')).toContainText("每柱 2 天");
    await expect(statusLine(page)).toContainText("68 条命中");
  });

  test("点今天那根柱收窄 → span 时间档；再点同一根恢复", async ({ page }) => {
    await runQuery(page);
    await timeRadio(page, "7").click();
    await expect(band(page)).toHaveAttribute("data-buckets", "7");

    await dayBar(page, 0).click();
    await expect(timeRadio(page, "span")).toHaveAttribute("aria-checked", "true");
    await expect(dayBar(page, 0)).toHaveAttribute("data-selected", "true");
    await expect(band(page)).toHaveAttribute("data-total", "60");
    // 60 > 50：状态说明仍然带「显示前 50 条」，结果行 50 条。
    await expect(statusLine(page)).toHaveText("60 条命中（显示前 50 条） · 已索引 71 条");
    await expect(resultRows(page)).toHaveCount(50);

    await dayBar(page, 0).click();
    await expect(timeRadio(page, "span")).toHaveCount(0);
    await expect(timeRadio(page, "7")).toHaveAttribute("aria-checked", "true");
    await expect(band(page)).toHaveAttribute("data-buckets", "7");
  });

  test("按项目：3 段；点 alpha 段只剩该项目，再点恢复", async ({ page }) => {
    await runQuery(page);
    await modeRadio(page, "project").click();
    await expect(segments(page)).toHaveCount(3);
    await expect(segments(page).first()).toHaveAttribute("data-project", "-repo-sdist-alpha");

    await segments(page).first().click();
    await expect(projectSelect(page)).toHaveValue("-repo-sdist-alpha");
    await expect(page.getByRole("heading", { name: "sdist-alpha" })).toBeVisible();
    await expect(segments(page)).toHaveCount(1);
    await expect(segments(page).first()).toHaveAttribute("data-selected", "true");
    await expect(band(page)).toHaveAttribute("data-total", "65");

    await segments(page).first().click();
    await expect(segments(page)).toHaveCount(3);
    await expect(projectSelect(page)).toHaveValue("");
  });

  test("来源 + 时间 + 项目三者交集：错误档 + 近 7 天 + alpha", async ({ page }) => {
    await runQuery(page);
    await page.locator('[data-probe="search-filter-chip"][data-source="all"]').click();
    await page.locator('[data-probe="search-filter-chip"][data-source="error"]').click();
    await timeRadio(page, "7").click();
    await projectSelect(page).selectOption("-repo-sdist-alpha");

    await expect(band(page)).toHaveAttribute("data-total", "1");
    await expect(statusLine(page)).toHaveText("1 条命中 · 已索引 71 条");
    const rows = page.locator('[data-probe="search-result"]');
    await expect(rows).toHaveCount(1);
    await expect(
      page.locator('[data-probe="search-result"] [data-probe="search-source"]:not([data-source="error"])')
    ).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "sdist-alpha" })).toBeVisible();
  });

  test("键盘：带内一个 Tab 止点，→ 只移动焦点、Enter 才应用", async ({ page }) => {
    await runQuery(page);
    await timeRadio(page, "7").click();
    await expect(band(page)).toHaveAttribute("data-buckets", "7");

    // 只有一个 Tab 停点：roving tabindex 只落在一根柱上。
    const focusable = page.locator('[data-probe="search-dist-bar"][tabindex="0"]');
    await expect(focusable).toHaveCount(1);
    await focusable.focus();
    const before = await statusLine(page).textContent();

    await page.keyboard.press("ArrowLeft");
    await expect(statusLine(page)).toHaveText(before ?? "");
    await page.keyboard.press("Home");
    // 焦点在带内：可见焦点环（outline 宽度 > 0）。
    const outline = await page.evaluate(() => {
      const active = document.activeElement;
      return active instanceof HTMLElement ? getComputedStyle(active).outlineWidth : "";
    });
    expect(outline).not.toBe("0px");

    // End 落在最近那根柱（今天）；Enter 收窄到这一天。
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await expect(timeRadio(page, "span")).toHaveAttribute("aria-checked", "true");
    await expect(band(page)).toHaveAttribute("data-total", "60");
    await expect(band(page)).toHaveAttribute("data-buckets", "1");
  });

  test("空态三档：无查询 idle / 默认零命中 zero / 筛选后 filtered-zero 并清除", async ({
    page
  }) => {
    await openSearch(page);
    await expect(statusLine(page)).toHaveAttribute("data-state", "idle");
    await expect(band(page)).toHaveCount(0);

    const input = page.getByLabel("搜索会话记录");
    await input.fill("绝对不存在的词xyz");
    await expect(statusLine(page)).toHaveAttribute("data-state", "zero", { timeout: 20_000 });
    await expect(band(page)).toHaveCount(0);
    await expect(clearFilters(page)).toHaveCount(0);

    await input.fill(SEARCH_DIST_QUERY);
    await expect(band(page)).toBeVisible({ timeout: 20_000 });
    await timeRadio(page, "7").click();
    await projectSelect(page).selectOption("-repo-sdist-gamma");
    await expect(statusLine(page)).toHaveAttribute("data-state", "filtered-zero");
    await expect(band(page)).toHaveCount(0);

    await clearFilters(page).click();
    await expect(input).toBeFocused();
    await expect(projectSelect(page)).toHaveValue("");
    await expect(timeRadio(page, "all")).toHaveAttribute("aria-checked", "true");
    await expect(statusLine(page)).toHaveAttribute("data-state", "hits");
    await expect(band(page)).toBeVisible();
  });

  test("滚动结果时分布带不动", async ({ page }) => {
    await runQuery(page);
    const before = await band(page).boundingBox();
    await page.locator('[data-probe="search-results"]').evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    const after = await band(page).boundingBox();
    expect(after?.y).toBe(before?.y);
  });
});

test.describe("搜索 2.0 · 130% 字号", () => {
  test("分布带高度 ≤ 56 且浮层不横向溢出", async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem("cca-font-scale", "1.3");
    });
    await page.goto("/");
    await expect
      .poll(() =>
        page.evaluate(() =>
          getComputedStyle(document.documentElement)
            .getPropertyValue("--font-scale")
            .trim()
        )
      )
      .toBe("1.3");

    await page.getByRole("button", { name: "全局搜索" }).click();
    await page.getByLabel("搜索会话记录").fill(SEARCH_DIST_QUERY);
    await expect(band(page)).toBeVisible({ timeout: 20_000 });

    const box = await band(page).boundingBox();
    expect(box?.height ?? 0).toBeLessThanOrEqual(56.5);

    const overflow = await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"][aria-label="全局搜索"]');
      return dialog === null
        ? null
        : { scrollWidth: dialog.scrollWidth, clientWidth: dialog.clientWidth };
    });
    expect(overflow).not.toBeNull();
    expect(overflow!.scrollWidth).toBeLessThanOrEqual(overflow!.clientWidth + 1);
  });
});
