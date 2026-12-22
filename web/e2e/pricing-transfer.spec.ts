import type { Locator, Page } from "@playwright/test";
import { test, expect, emptyScenario } from "./fixtures";

/**
 * 自定义模型价格的导出与导入（Issue #525）端到端闭环：
 * 设两个模型 → 导出并断言写入文件只含 schema / version / exportedAt / models
 * → 清空 → 导入恢复 → 再导入非法文件报错且现有价格不变。
 *
 * 保存与打开对话框都指向同一个虚拟路径：导出写进桩的文件系统，清空后导入
 * 再从同一路径读回来，测的就是用户「先备份、删掉、再恢复」的真实路径。
 */

const HOME = "/Users/e2e";
const PRICING_FILE = `${HOME}/custom-pricing-transfer.json`;

function scenario() {
  return emptyScenario({
    savePath: PRICING_FILE,
    openPath: PRICING_FILE,
    files: {}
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

async function openPricingPanel(page: Page): Promise<Locator> {
  await page.goto("/");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const panel = page.getByRole("region", { name: "设置" });
  await expect(panel.getByRole("heading", { name: "模型定价", level: 4 })).toBeVisible();
  return panel;
}

async function addModel(
  panel: Locator,
  model: string,
  values: { input: string; output: string; cacheCreation: string; cacheRead: string }
) {
  await panel.getByLabel("模型 id").fill(model);
  await panel.getByLabel("输入单价").fill(values.input);
  await panel.getByLabel("输出单价").fill(values.output);
  await panel.getByLabel("缓存写入单价").fill(values.cacheCreation);
  await panel.getByLabel("缓存读取单价").fill(values.cacheRead);
  await panel.getByRole("button", { name: "保存单价" }).click();
  await expect(panel.getByText(`已保存 ${model} 的自定义价。`)).toBeVisible();
}

test.describe("自定义模型价格 · 导出与导入", () => {
  test.use({ scenario: scenario() });

  test("导出两个模型 → 清空 → 导入恢复 → 非法文件报错且价格不变", async ({ page }) => {
    const panel = await openPricingPanel(page);

    // 先设 glm-4 再设 deepseek-chat：导出文件里的模型 id 仍应稳定排序。
    await addModel(panel, "glm-4", {
      input: "0.14",
      output: "0.28",
      cacheCreation: "0.014",
      cacheRead: "0.0028"
    });
    await addModel(panel, "deepseek-chat", {
      input: "1",
      output: "2",
      cacheCreation: "3",
      cacheRead: "0.5"
    });
    const rows = panel.locator('[data-probe="custom-price-row"]');
    await expect(rows).toHaveCount(2);

    // 导出：默认文件名、JSON 过滤、只写模型 id 与四类单价。
    await panel.getByRole("button", { name: "导出价格…" }).click();
    await expect(panel.getByText("已导出自定义价格（2 个模型）")).toBeVisible();

    const log = await logOf(page);
    const saveCall = log.filter((entry) => entry.op === "plugin:dialog|save").at(-1);
    const saveArgs = saveCall?.args[0] as {
      options?: {
        defaultPath?: string;
        filters?: Array<{ name: string; extensions: string[] }>;
      };
    };
    expect(saveArgs?.options?.defaultPath).toMatch(
      /^cc-analyzer-custom-pricing-\d{4}-\d{2}-\d{2}\.json$/
    );
    expect(saveArgs?.options?.filters).toEqual([{ name: "JSON", extensions: ["json"] }]);

    const writeCall = log.filter((entry) => entry.op === "write_text").at(-1);
    const written = writeCall?.args[0] as { path: string; contents: string };
    expect(written.path).toBe(PRICING_FILE);
    expect(written.contents.endsWith("\n")).toBe(true);

    const data = JSON.parse(written.contents) as {
      schema: string;
      version: number;
      exportedAt: string;
      models: Record<string, Record<string, number>>;
    };
    expect(Object.keys(data)).toEqual(["schema", "version", "exportedAt", "models"]);
    expect(data.schema).toBe("cc-analyzer.custom-pricing");
    expect(data.version).toBe(1);
    expect(Number.isNaN(Date.parse(data.exportedAt))).toBe(false);
    expect(Object.keys(data.models)).toEqual(["deepseek-chat", "glm-4"]);
    expect(data.models["deepseek-chat"]).toEqual({
      input: 1,
      output: 2,
      cacheCreation: 3,
      cacheRead: 0.5
    });
    expect(data.models["glm-4"]).toEqual({
      input: 0.14,
      output: 0.28,
      cacheCreation: 0.014,
      cacheRead: 0.0028
    });
    // 导出物不含会话数据、路径或模型以外的内容。
    expect(written.contents).not.toContain("/Users/");
    expect(written.contents).not.toContain(".jsonl");
    expect(written.contents).not.toContain("session");

    // 清空本机自定义价：导出按钮随之禁用。
    while ((await rows.count()) > 0) {
      await panel.getByRole("button", { name: "删除" }).first().click();
    }
    await expect(rows).toHaveCount(0);
    await expect(panel.getByRole("button", { name: "导出价格…" })).toBeDisabled();

    // 导入刚才导出的文件：两个模型恢复，读数如实给出。
    await panel.getByRole("button", { name: "导入价格…" }).click();
    const readout = panel.locator('[data-probe="custom-pricing-import-readout"]');
    await expect(readout).toHaveText("新增 2 · 覆盖 0 · 未变 0 · 跳过 0");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("deepseek-chat");
    await expect(rows.nth(1)).toContainText("glm-4");
    await expect(panel.getByRole("button", { name: "导出价格…" })).toBeEnabled();

    // 再导入同一份文件：全部未变，不算覆盖。
    await panel.getByRole("button", { name: "导入价格…" }).click();
    await expect(readout).toHaveText("新增 0 · 覆盖 0 · 未变 2 · 跳过 0");

    // 换一份非法文件：整体拒收、报错且价格保持不变。
    await setVirtualFile(
      page,
      PRICING_FILE,
      JSON.stringify({ schema: "not-our-pricing", version: 1, models: {} })
    );
    await panel.getByRole("button", { name: "导入价格…" }).click();
    const alert = panel.locator('[data-probe="custom-pricing-transfer-error"]');
    await expect(alert).toBeVisible();
    await expect(alert).toContainText("导入失败");
    await expect(alert).toContainText("schema");
    await expect(alert).not.toContainText("/Users/");

    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("deepseek-chat");
    await expect(rows.nth(1)).toContainText("glm-4");
    const stored = await page.evaluate(() => {
      const raw = window.localStorage.getItem("cca-custom-pricing-v1");
      return raw ? (JSON.parse(raw) as { models: Record<string, unknown> }) : null;
    });
    expect(stored?.models).toEqual({
      "deepseek-chat": { input: 1, output: 2, cacheCreation: 3, cacheRead: 0.5 },
      "glm-4": { input: 0.14, output: 0.28, cacheCreation: 0.014, cacheRead: 0.0028 }
    });
  });
});

test.describe("自定义模型价格 · 960px + 130% 字号", () => {
  test.use({ scenario: scenario() });

  test("导出导入按钮与跳过原因不横向溢出、不裁字", async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 640 });
    await page.addInitScript(() => {
      window.localStorage.setItem("cca-font-scale", "1.3");
    });
    const panel = await openPricingPanel(page);

    const longId = "very-long-model-id-with-many-characters-for-layout-check";
    await setVirtualFile(
      page,
      PRICING_FILE,
      JSON.stringify({
        schema: "cc-analyzer.custom-pricing",
        version: 1,
        exportedAt: "2026-12-22T08:09:10.000Z",
        models: {
          "deepseek-chat": { input: 1, output: 2, cacheCreation: 3, cacheRead: 0.5 },
          [longId]: { input: 1, output: 2, cacheCreation: 3, cacheRead: 0.5 },
          "bad-model-id-with-a-long-name": {
            input: -1,
            output: 0,
            cacheCreation: 0,
            cacheRead: 0
          }
        }
      })
    );
    await panel.getByRole("button", { name: "导入价格…" }).click();
    await expect(panel.locator('[data-probe="custom-pricing-import-readout"]')).toHaveText(
      "新增 2 · 覆盖 0 · 未变 0 · 跳过 1"
    );
    await panel.locator('[data-probe="custom-pricing-skipped"] summary').click();
    await expect(panel.locator('[data-probe="custom-pricing-skipped"]')).toContainText(
      "不能为负数"
    );

    const metrics = await page.evaluate(() => {
      const settings = document.querySelector<HTMLElement>('section[aria-label="设置"]');
      const transfer = document.querySelector<HTMLElement>('[data-probe="custom-pricing-transfer"]');
      const result = document.querySelector<HTMLElement>(
        '[data-probe="custom-pricing-import-result"]'
      );
      const panelRect = settings?.getBoundingClientRect();
      const buttons = Array.from(
        document.querySelectorAll<HTMLElement>('[data-probe="custom-pricing-transfer"] button')
      ).map((button) => {
        const rect = button.getBoundingClientRect();
        return {
          left: rect.left,
          right: rect.right,
          scrollWidth: button.scrollWidth,
          clientWidth: button.clientWidth
        };
      });
      return {
        docScroll: document.documentElement.scrollWidth,
        docClient: document.documentElement.clientWidth,
        panelScroll: settings?.scrollWidth ?? 0,
        panelClient: settings?.clientWidth ?? 0,
        panelLeft: panelRect?.left ?? 0,
        panelRight: panelRect?.right ?? 0,
        transferScroll: transfer?.scrollWidth ?? 0,
        transferClient: transfer?.clientWidth ?? 0,
        resultScroll: result?.scrollWidth ?? 0,
        resultClient: result?.clientWidth ?? 0,
        buttons
      };
    });

    expect(metrics.docScroll).toBeLessThanOrEqual(metrics.docClient + 1);
    expect(metrics.panelScroll).toBeLessThanOrEqual(metrics.panelClient + 1);
    expect(metrics.transferScroll).toBeLessThanOrEqual(metrics.transferClient + 1);
    expect(metrics.resultScroll).toBeLessThanOrEqual(metrics.resultClient + 1);
    expect(metrics.buttons).toHaveLength(2);
    for (const button of metrics.buttons) {
      expect(button.left).toBeGreaterThanOrEqual(metrics.panelLeft - 1);
      expect(button.right).toBeLessThanOrEqual(metrics.panelRight + 1);
      expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth + 1);
    }
  });
});
