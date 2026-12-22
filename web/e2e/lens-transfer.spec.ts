import type { Page } from "@playwright/test";
import { test, expect, calendarScenario } from "./fixtures";

/**
 * 保存的视角导出与导入（Issue #529）端到端闭环（Chromium + WebKit）：
 * 两个视角 → 导出并断言文件只含 schema / version / exportedAt / views
 * → 清空 → 建同名视角 → 导入（新增 1、已存在 1、不覆盖、不激活）
 * → 坏文件报错且现有视角不变。
 *
 * 保存与打开对话框指向同一个虚拟路径：导出写进桩的文件系统，清空后导入
 * 再从同一路径读回来，测的就是用户「先备份、删掉、再恢复」的真实路径。
 */

const HOME = "/Users/e2e";
const LENS_FILE = `${HOME}/usage-lenses-transfer.json`;
const USAGE_TAB = "用量总览";
const READY = 30_000;

const TRIGGER_TOGGLE = '[data-probe="usage-lens-toggle"]';
const EDITOR = '[data-probe="usage-lens-editor"]';
const NAME = '[data-probe="usage-lens-name"]';
const SECTION = '[data-probe="usage-lens-section"]';
const CREATE = '[data-probe="usage-lens-create"]';
const VIEW = '[data-probe="usage-lens-view"]';
const DELETE = '[data-probe="usage-lens-delete"]';
const ACTIVE = '[data-probe="usage-lens-active"]';
const EXPORT = '[data-probe="usage-lens-export"]';
const IMPORT = '[data-probe="usage-lens-import"]';

function scenario() {
  return calendarScenario({
    savePath: LENS_FILE,
    openPath: LENS_FILE
  });
}

type E2ELogEntry = { op: string; args: unknown[] };

async function logOf(page: Page): Promise<E2ELogEntry[]> {
  return page.evaluate(
    () =>
      (window as unknown as { __CCA_E2E_LOG__?: E2ELogEntry[] }).__CCA_E2E_LOG__ ?? []
  );
}

async function setVirtualFile(page: Page, path: string, contents: string) {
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

async function openUsage(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("tab", { name: USAGE_TAB }).click();
  await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: READY });
}

async function openEditor(page: Page): Promise<void> {
  await page.locator(TRIGGER_TOGGLE).click();
  await expect(page.locator(EDITOR)).toBeVisible();
  await expect(page.locator(NAME)).toBeFocused();
}

test.describe("用量页 · 保存的视角导出与导入", () => {
  test.use({ scenario: scenario() });

  test("导出 → 清空 → 导入恢复（不激活、同名不覆盖）→ 坏文件报错且视角不变", async ({
    page
  }) => {
    // 预置两个视角：导出走真实页面状态，无需逐个勾选 24 个板块。
    await page.addInitScript(() => {
      localStorage.setItem(
        "cca-usage-lens-v1",
        JSON.stringify({
          views: [
            { id: "lens-a", name: "只看成本", sections: ["usage-calendar", "kpi"] },
            { id: "lens-b", name: "只看账单", sections: ["billing"] }
          ],
          activeId: null
        })
      );
    });

    await openUsage(page);
    await openEditor(page);

    const views = page.locator(VIEW);
    await expect(views).toHaveCount(2);
    const exportButton = page.locator(EXPORT);
    await expect(exportButton).toBeEnabled();

    // 导出：默认文件名、JSON 过滤、只写视角名与页面顺序的已知板块。
    await exportButton.click();
    await expect(page.locator('[data-probe="usage-lens-transfer-status"]')).toHaveText(
      "已导出 2 个视角"
    );

    const log = await logOf(page);
    const saveCall = log.filter((entry) => entry.op === "plugin:dialog|save").at(-1);
    const saveArgs = saveCall?.args[0] as {
      options?: {
        defaultPath?: string;
        filters?: Array<{ name: string; extensions: string[] }>;
      };
    };
    expect(saveArgs?.options?.defaultPath).toMatch(
      /^cc-analyzer-usage-lenses-\d{4}-\d{2}-\d{2}\.json$/
    );
    expect(saveArgs?.options?.filters).toEqual([{ name: "JSON", extensions: ["json"] }]);

    const writeCall = log.filter((entry) => entry.op === "write_text").at(-1);
    const written = writeCall?.args[0] as { path: string; contents: string };
    expect(written.path).toBe(LENS_FILE);
    expect(written.contents.endsWith("\n")).toBe(true);

    const data = JSON.parse(written.contents) as {
      schema: string;
      version: number;
      exportedAt: string;
      views: Array<{ name: string; sections: string[] }>;
    };
    expect(Object.keys(data)).toEqual(["schema", "version", "exportedAt", "views"]);
    expect(data.schema).toBe("cc-analyzer.usage-lens");
    expect(data.version).toBe(1);
    expect(Number.isNaN(Date.parse(data.exportedAt))).toBe(false);
    expect(data.views).toEqual([
      { name: "只看成本", sections: ["kpi", "usage-calendar"] },
      { name: "只看账单", sections: ["billing"] }
    ]);
    for (const view of data.views) {
      expect(Object.keys(view)).toEqual(["name", "sections"]);
    }
    // 导出物不含本机 id、激活项、路径或会话数据。
    expect(written.contents).not.toContain("lens-a");
    expect(written.contents).not.toContain("activeId");
    expect(written.contents).not.toContain("/Users/");
    expect(written.contents).not.toContain(".jsonl");
    expect(written.contents).not.toContain("session");

    // 清空本机视角：导出按钮随之禁用并说明原因。
    while ((await views.count()) > 0) {
      await page.locator(DELETE).first().click();
    }
    await expect(views).toHaveCount(0);
    await expect(exportButton).toBeDisabled();
    await expect(exportButton).toHaveAttribute("title", "还没有保存的视角");

    // 先建一个同名但板块不同的视角：导入时不能被覆盖，也不能被替换激活项。
    await page.locator(NAME).fill("只看成本");
    const boxes = page.locator(SECTION);
    const count = await boxes.count();
    expect(count).toBeGreaterThan(5);
    for (let index = 0; index < count; index += 1) {
      const box = boxes.nth(index);
      const section = await box.getAttribute("data-section");
      if (section !== "billing") await box.uncheck();
    }
    await page.locator(CREATE).click();
    await expect(page.locator(ACTIVE)).toHaveText("只看成本");
    await expect(views).toHaveCount(1);

    // 导入：新增「只看账单」、已存在「只看成本」；导入不激活新视角。
    await page.locator(IMPORT).click();
    await expect(page.locator('[data-probe="usage-lens-import-readout"]')).toHaveText(
      "新增 1 · 已存在 1 · 跳过 0"
    );
    await expect(views).toHaveCount(2);
    await expect(page.locator(ACTIVE)).toHaveText("只看成本");
    await expect(page.getByRole("button", { name: /^只看成本/ })).toContainText("1 个板块");
    await expect(page.getByRole("button", { name: /^只看账单/ })).toContainText("1 个板块");

    const stored = await page.evaluate(() => {
      const raw = localStorage.getItem("cca-usage-lens-v1");
      return raw
        ? (JSON.parse(raw) as {
            views: Array<{ id: string; name: string; sections: string[] }>;
            activeId: string | null;
          })
        : null;
    });
    expect(stored?.views.find((view) => view.name === "只看成本")?.sections).toEqual([
      "billing"
    ]);
    expect(stored?.views.some((view) => view.name === "只看账单")).toBe(true);
    expect(stored?.activeId).toBe(
      stored?.views.find((view) => view.name === "只看成本")?.id
    );

    // 坏文件：整份拒收、报错且现有视角保持不变。
    await setVirtualFile(
      page,
      LENS_FILE,
      JSON.stringify({ schema: "not-our-lens", version: 1, views: [] })
    );
    await page.locator(IMPORT).click();
    const alert = page.locator('[data-probe="usage-lens-transfer-error"]');
    await expect(alert).toBeVisible();
    await expect(alert).toContainText("导入失败");
    await expect(alert).toContainText("schema");
    await expect(alert).not.toContainText("/Users/");
    await expect(views).toHaveCount(2);
    const afterBad = await page.evaluate(() => localStorage.getItem("cca-usage-lens-v1"));
    expect(afterBad).toBe(JSON.stringify(stored));
  });
});
