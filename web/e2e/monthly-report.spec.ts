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

/** 相对 `date` 往前 `delta` 个本地自然月（delta=1 即上一个自然月）。 */
function monthKeyOffset(date: Date, delta: number): { key: string; year: number; month: number } {
  const target = new Date(date.getFullYear(), date.getMonth() - delta, 1);
  const year = target.getFullYear();
  const month = target.getMonth() + 1;
  return { key: `${year}-${String(month).padStart(2, "0")}`, year, month };
}

async function setVirtualFile(page: Page, path: string, contents: string): Promise<void> {
  await page.evaluate(
    ({ target, text }) => {
      (
        window as unknown as {
          __CCA_E2E_SET_FILE__(path: string, contents: string): number;
        }
      ).__CCA_E2E_SET_FILE__(target, text);
    },
    { target: path, text: contents }
  );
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

    await section.getByRole("button", { name: "重新生成", exact: true }).click();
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

  test("近 12 个月归档列表：预览旧报告 → 关闭 → 补生成未生成月份", async ({ page }) => {
    const now = new Date();
    const previous = monthKeyOffset(now, 1);
    const older = monthKeyOffset(now, 3);
    const missing = monthKeyOffset(now, 4);
    const previousPath = `${MONTHLY_DIR}/${previous.key}.md`;
    const olderPath = `${MONTHLY_DIR}/${older.key}.md`;
    const missingPath = `${MONTHLY_DIR}/${missing.key}.md`;
    const olderMarkdown = [
      `# ${older.year} 年 ${older.month} 月月度报告`,
      "",
      `统计区间：${older.key}-01 至 ${older.key}-28`,
      "",
      "旧月报告内容 E2E_OLD_REPORT",
      ""
    ].join("\n");

    await openUsageAndWait(page);
    await expect
      .poll(
        async () =>
          (await monthlyWrites(page)).filter((entry) => entry.path === previousPath).length,
        { timeout: 15_000 }
      )
      .toBe(1);

    // 列表在切到年报档时才挂载：先把旧月份报告放进假文件系统，首次读取即可看到。
    await setVirtualFile(page, olderPath, olderMarkdown);

    await page.getByRole("tab", { name: "年报", exact: true }).click();
    const section = page.getByRole("region", { name: "月度报告" });
    await expect(section).toBeVisible();

    const rows = section.locator('[data-probe="monthly-report-row"]');
    await expect(rows).toHaveCount(12);
    const expectedMonths = Array.from(
      { length: 12 },
      (_, index) => monthKeyOffset(now, index + 1).key
    );
    expect(
      await rows.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-month")))
    ).toEqual(expectedMonths);

    const previousRow = section.locator(
      `[data-probe="monthly-report-row"][data-month="${previous.key}"]`
    );
    await expect(previousRow).toHaveAttribute("data-exists", "true");
    const olderRow = section.locator(
      `[data-probe="monthly-report-row"][data-month="${older.key}"]`
    );
    await expect(olderRow).toHaveAttribute("data-exists", "true");
    const missingRow = section.locator(
      `[data-probe="monthly-report-row"][data-month="${missing.key}"]`
    );
    await expect(missingRow).toHaveAttribute("data-exists", "false");

    // 预览旧月份：读回 seed 的 Markdown 并渲染，界面不带本机路径。
    const previewButton = olderRow.getByRole("button", {
      name: `预览 ${older.key} 月度报告`
    });
    await previewButton.click();
    const preview = section.locator('[data-probe="monthly-report-preview"]');
    await expect(preview).toBeVisible();
    await expect(preview).toHaveAttribute("aria-label", `月度报告预览 · ${older.key}`);
    await expect(
      preview.getByRole("heading", { name: `${older.year} 年 ${older.month} 月月度报告` })
    ).toBeVisible();
    await expect(preview).toContainText("E2E_OLD_REPORT");
    const previewText = await preview.textContent();
    expect(previewText).not.toContain("/Users/");
    expect(previewText).not.toContain(APP_DATA);

    await preview.getByRole("button", { name: "关闭月度报告预览" }).click();
    await expect(preview).toHaveCount(0);
    await expect(previewButton).toBeFocused();

    // 对未生成月份点补生成：写盘一次、内容脱敏、行状态变为已归档。
    await missingRow.getByRole("button", { name: `补生成 ${missing.key} 月度报告` }).click();
    await expect(missingRow).toHaveAttribute("data-exists", "true");
    await expect(
      missingRow.locator('[data-probe="monthly-report-row-state"]')
    ).toHaveText("已归档");
    const rowNotice = missingRow.getByRole("status");
    await expect(rowNotice).toContainText(`已生成 ${missing.key}.md`);
    const noticeText = await rowNotice.textContent();
    expect(noticeText).not.toContain("/Users/");
    expect(noticeText).not.toContain(APP_DATA);

    await expect
      .poll(
        async () =>
          (await monthlyWrites(page)).filter((entry) => entry.path === missingPath).length,
        { timeout: 10_000 }
      )
      .toBe(1);

    const written = await page.evaluate(async (path) => {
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
    }, missingPath);
    expect(written.info.size).toBeGreaterThan(0);
    expect(written.content.startsWith(`# ${missing.year} 年 ${missing.month} 月月度报告\n`)).toBe(
      true
    );
    expect(written.content).toContain("由 CC Analyzer 在本机生成 · 数据不离开本机");
    expect(written.content).not.toContain("/Users/");
    expect(written.content).not.toContain(".claude/projects");

    // 自动归档只写上月；本次只补生成了 missing 月，没有其它月度写入。
    const writtenPaths = (await monthlyWrites(page)).map((entry) => entry.path).sort();
    expect(writtenPaths).toEqual([previousPath, missingPath].sort());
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
