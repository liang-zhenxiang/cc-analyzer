import type { Page } from "@playwright/test";
import { test, expect, recentActivityScenario } from "./fixtures";

/**
 * 月度报告自动归档（Issue #512）端到端：
 *
 * 1. 打开用量页并等扫描 + 正文回填完成 → 假文件系统里出现上月
 *    `reports/monthly/YYYY-MM.md`，标题 / 区间 / 页脚齐全，不含 `/Users/`；
 * 2. 年报档「月度报告」小节显示已归档，点「重新生成」成功提示不含绝对路径；
 * 3. 设置里关掉「月度报告自动归档」后换月（固定时钟）重新打开页面，不再写盘。
 */

const HOME = "/Users/e2e";
const APP_DATA = `${HOME}/Library/Application Support/io.github.liang-zhenxiang.cc-analyzer`;
const MONTHLY_DIR = `${APP_DATA}/reports/monthly`;

type WriteEntry = { path: string; contents: string };
type LogEntry = { op: string; args: unknown[] };

/** `date` 所在月的上一个本地自然月（与 `previousMonthOf` 同口径）。 */
function previousMonthKeyOf(date: Date): { key: string; year: number; month: number } {
  const currentMonth = date.getMonth() + 1;
  const year = currentMonth === 1 ? date.getFullYear() - 1 : date.getFullYear();
  const month = currentMonth === 1 ? 12 : currentMonth - 1;
  return { key: `${year}-${String(month).padStart(2, "0")}`, year, month };
}

async function writesOf(page: Page): Promise<WriteEntry[]> {
  return page.evaluate(() => {
    const log =
      (window as unknown as { __CCA_E2E_LOG__?: LogEntry[] }).__CCA_E2E_LOG__ ?? [];
    return log
      .filter(
        (entry) => entry.op === "write_text" || entry.op === "write_text_atomic"
      )
      .map((entry) => entry.args[0] as WriteEntry);
  });
}

async function monthlyWrites(page: Page): Promise<WriteEntry[]> {
  return (await writesOf(page)).filter((entry) =>
    entry.path.startsWith(`${MONTHLY_DIR}/`)
  );
}

async function openUsageAndWait(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("tab", { name: "用量总览" }).click();
  await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: 30_000 });
  // 自动归档要等第二段正文回填结束（hydrating 落回 null）。
  await expect(page.locator('[data-probe="usage-hydrating"]')).toHaveCount(0, {
    timeout: 30_000
  });
}

test.describe("月度报告自动归档", () => {
  test.use({ scenario: recentActivityScenario() });

  test("打开用量页自动落盘 → 年报档重新生成 → 设置开关可关", async ({ page }) => {
    const { key, year, month } = previousMonthKeyOf(new Date());
    const reportPath = `${MONTHLY_DIR}/${key}.md`;

    await openUsageAndWait(page);

    await expect
      .poll(
        async () =>
          (await monthlyWrites(page)).filter((entry) => entry.path === reportPath).length,
        { timeout: 15_000 }
      )
      .toBe(1);

    // 文件确实落在假文件系统里：stat 能读到大小，read_text 能读回同一份内容。
    const file = await page.evaluate(async (path) => {
      const internals = (
        window as unknown as {
          __TAURI_INTERNALS__: {
            invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown>;
          };
        }
      ).__TAURI_INTERNALS__;
      const info = (await internals.invoke("stat", { path })) as { size: number };
      const content = (await internals.invoke("read_text", { path })) as string;
      return { info, content };
    }, reportPath);

    expect(file.info.size).toBeGreaterThan(0);
    expect(file.content.startsWith(`# ${year} 年 ${month} 月月度报告\n`)).toBe(true);
    expect(file.content).toContain(`统计区间：${key}-01 至 `);
    expect(file.content).toContain("由 CC Analyzer 在本机生成 · 数据不离开本机");
    expect(file.content).not.toContain("/Users/");
    expect(file.content).not.toContain(".claude/projects");

    // 年报档：月度报告小节显示已归档，可手动重新生成。
    await page.getByRole("tab", { name: "年报", exact: true }).click();
    const section = page.getByRole("region", { name: "月度报告" });
    await expect(section).toBeVisible();
    await expect(section.locator('[data-probe="monthly-report-state"]')).toContainText(
      "已归档"
    );
    await expect(section).toContainText(`${key}.md`);

    await section.getByRole("button", { name: "重新生成" }).click();
    const notice = section.getByRole("status");
    await expect(notice).toContainText(`已生成 ${key}.md`);
    expect(await notice.textContent()).not.toContain("/Users/");
    expect(await notice.textContent()).not.toContain(APP_DATA);
    await expect
      .poll(
        async () =>
          (await monthlyWrites(page)).filter((entry) => entry.path === reportPath).length,
        { timeout: 10_000 }
      )
      .toBeGreaterThanOrEqual(2);

    // 设置里默认勾选；用户关掉后持久化为 false。
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("region", { name: "设置" });
    const toggle = settings.getByRole("checkbox", { name: "月度报告自动归档" });
    await expect(toggle).toBeChecked();
    await toggle.uncheck();
    await expect
      .poll(async () => page.evaluate(() => localStorage.getItem("cca-monthly-report-auto")))
      .toBe("false");
  });

  test("关闭开关后换月重新打开不写盘", async ({ page }) => {
    const first = previousMonthKeyOf(new Date());
    const firstPath = `${MONTHLY_DIR}/${first.key}.md`;

    await openUsageAndWait(page);
    await expect
      .poll(
        async () =>
          (await monthlyWrites(page)).filter((entry) => entry.path === firstPath).length,
        { timeout: 15_000 }
      )
      .toBe(1);

    // 界面上关闭自动归档，并确认存储落盘。
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("region", { name: "设置" });
    await settings.getByRole("checkbox", { name: "月度报告自动归档" }).uncheck();
    await expect
      .poll(async () => page.evaluate(() => localStorage.getItem("cca-monthly-report-auto")))
      .toBe("false");
    await settings.getByRole("button", { name: "关闭" }).click();

    // 换到 2030-03：上月应为 2030-02，重新打开用量页后不应出现任何新写入。
    await page.clock.setFixedTime(new Date(2030, 2, 15, 12, 0, 0).getTime());
    await openUsageAndWait(page);
    await page.waitForTimeout(500);

    // 重新打开页面后调用日志重新开始：不应出现任何月度报告写入。
    const writes = await monthlyWrites(page);
    expect(writes).toEqual([]);
    expect(writes.some((entry) => entry.path === `${MONTHLY_DIR}/2030-02.md`)).toBe(false);

    // 重新打开后设置面仍旧是关闭状态。
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await expect(
      page
        .getByRole("region", { name: "设置" })
        .getByRole("checkbox", { name: "月度报告自动归档" })
    ).not.toBeChecked();
  });
});
