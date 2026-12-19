import type { Page } from "@playwright/test";
import { test, expect, recentActivityScenario, staleActivityScenario } from "./fixtures";

/**
 * 「用量总览 → 导出会话数据（JSON / NDJSON / CSV）」的端到端闭环（Issue #425、#451）。
 *
 * 走的是生产里同一条 `plugin:dialog|save` → `write_text` 链路：系统保存
 * 对话框在 `tauri-mock.ts` 的边界上被换成确定的返回值，所以这里断言的是
 * 真实构建产物落盘后的字节，而不是「调用了某个函数」。
 *
 * 契约口径：导出的每一行都能被脚本独立解析；项目只出目录名；消息原文、
 * 工具输出与绝对路径一个都不许出现。
 */

const SAVED_JSON = "/Users/e2e/session-export-out.json";
const SAVED_NDJSON = "/Users/e2e/session-export-out.ndjson";
const SAVED_CSV = "/Users/e2e/session-export-out.csv";
const DASHBOARD = "用量总览";
const EXPORT_BUTTON = "导出会话数据（JSON / NDJSON / CSV）";

function writtenFiles(page: Page) {
  return page.evaluate(() => {
    const log =
      (window as unknown as { __CCA_E2E_LOG__?: Array<{ op: string; args: unknown[] }> })
        .__CCA_E2E_LOG__ ?? [];
    return log
      .filter((entry) => entry.op === "write_text")
      .map((entry) => entry.args[0] as { path: string; contents: string });
  });
}

function saveDialogNames(page: Page) {
  return page.evaluate(() => {
    const log =
      (window as unknown as { __CCA_E2E_LOG__?: Array<{ op: string; args: unknown[] }> })
        .__CCA_E2E_LOG__ ?? [];
    return log
      .filter((entry) => entry.op === "plugin:dialog|save")
      .map((entry) => {
        const options = (entry.args[0] as { options?: { defaultPath?: string } }).options ?? {};
        return options.defaultPath ?? "";
      });
  });
}

async function openUsageView(page: Page) {
  await page.goto("/");
  await page.getByRole("tab", { name: DASHBOARD }).click();
  await expect(page.getByLabel(DASHBOARD)).toBeVisible();
}

async function openExportDialog(page: Page) {
  await page.getByRole("button", { name: EXPORT_BUTTON }).click();
  const dialog = page.getByRole("dialog", { name: "导出会话数据" });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** 与 `sessionExport.ts` 的 `SESSION_EXPORT_FIELDS_V1` 同序；写死以让契约变更显式。 */
const SESSION_FIELDS = [
  "sessionId",
  "project",
  "startedAt",
  "endedAt",
  "durationMs",
  "models",
  "tokens",
  "costUsd",
  "pricingAsOf",
  "messages",
  "toolCalls",
  "source",
  "note",
  "tags"
];

/** 与 `SESSION_EXPORT_CSV_COLUMNS` 同序；同样写死。 */
const SESSION_CSV_COLUMNS = [
  "sessionId",
  "project",
  "startedAt",
  "endedAt",
  "durationMs",
  "models",
  "tokens.input",
  "tokens.output",
  "tokens.cacheCreation",
  "tokens.cacheRead",
  "costUsd",
  "pricingAsOf",
  "messages",
  "toolCalls",
  "source",
  "note",
  "tags"
];

test.describe("会话数据导出 · JSON", () => {
  test.use({ scenario: recentActivityScenario({ savePath: SAVED_JSON }) });

  test("保存后落盘一份可解析、字段完整、不含路径与原文的 JSON", async ({ page }) => {
    await openUsageView(page);
    await openExportDialog(page);

    // 浮层里先看到区间与会话数（与页面同一份窗口）。
    await expect(page.getByText(/近 \d+ 天 · \d+ 个会话/)).toBeVisible();

    await page.getByRole("button", { name: "保存…" }).click();
    await expect(page.getByText("已导出会话数据（JSON）")).toBeVisible();

    const saved = (await writtenFiles(page)).at(-1);
    expect(saved?.path).toBe(SAVED_JSON);
    const text = saved?.contents ?? "";

    // 文件名由应用建议：日期随运行日走，只锁形状。
    expect((await saveDialogNames(page)).at(-1)).toMatch(
      /^cc-analyzer-sessions-\d{4}-\d{2}-\d{2}\.json$/
    );

    const data = JSON.parse(text) as {
      schema: string;
      version: number;
      generatedAt: string;
      range: { days: number; start: string; end: string };
      sessions: unknown[];
    };

    expect(data.schema).toBe("cc-analyzer.sessions");
    expect(data.version).toBe(1);
    expect(Number.isNaN(Date.parse(data.generatedAt))).toBe(false);
    expect(data.range.days).toBe(30);
    expect(data.range.start).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(data.range.end).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(data.sessions.length).toBeGreaterThan(0);

    for (const session of data.sessions as Record<string, unknown>[]) {
      expect(Object.keys(session)).toEqual(SESSION_FIELDS);
      expect(typeof session.sessionId).toBe("string");
      expect(typeof session.project).toBe("string");
      expect(session.tokens).toEqual({
        input: expect.any(Number),
        output: expect.any(Number),
        cacheCreation: expect.any(Number),
        cacheRead: expect.any(Number)
      });
      // 无法定价必须是 null，或者一个有限的数字——绝不是 NaN / 字符串。
      expect(
        session.costUsd === null ||
          (typeof session.costUsd === "number" && Number.isFinite(session.costUsd))
      ).toBe(true);
      expect(session.pricingAsOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      // 来源字段（Issue #447）：只允许这两个值，旧输入按 claude 写出。
      expect(["claude", "codex"]).toContain(session.source);
      // 备注与标签（Issue #514）：字段永远存在，无备注时为默认值。
      expect(typeof session.note).toBe("string");
      expect(Array.isArray(session.tags)).toBe(true);
    }

    // 隐私：不出现本机绝对路径、日志文件名或工作目录。
    expect(text).not.toContain("/Users/");
    expect(text).not.toContain("/home/");
    expect(text).not.toContain(".jsonl");
    expect(text).not.toContain(".claude/projects");
  });
});

test.describe("会话数据导出 · NDJSON", () => {
  test.use({ scenario: recentActivityScenario({ savePath: SAVED_NDJSON }) });

  test("每行一个会话、每行可独立解析，且不含元数据行与绝对路径", async ({ page }) => {
    await openUsageView(page);
    await openExportDialog(page);

    await page.getByRole("tab", { name: "NDJSON" }).click();
    await page.getByRole("button", { name: "保存…" }).click();
    await expect(page.getByText("已导出会话数据（NDJSON）")).toBeVisible();

    const saved = (await writtenFiles(page)).at(-1);
    expect(saved?.path).toBe(SAVED_NDJSON);
    const text = saved?.contents ?? "";

    expect((await saveDialogNames(page)).at(-1)).toMatch(
      /^cc-analyzer-sessions-\d{4}-\d{2}-\d{2}\.ndjson$/
    );

    const lines = text.split("\n").filter((line) => line.length > 0);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      expect(Object.keys(parsed)).toEqual(SESSION_FIELDS);
    }

    // NDJSON 不带元数据行：行数与会话数一致由单元测试钉住，这里补一遍
    // 「没有 schema 表头混进来」的结构守卫。
    expect(text).not.toContain('"schema"');
    expect(text).not.toContain("/Users/");
    expect(text).not.toContain(".jsonl");
  });
});

test.describe("会话数据导出 · CSV", () => {
  test.use({ scenario: recentActivityScenario({ savePath: SAVED_CSV }) });

  test("保存后落盘一份带 BOM、固定表头与末尾 note/tags 列的 CSV", async ({ page }) => {
    await openUsageView(page);
    await openExportDialog(page);

    await page.getByRole("tab", { name: "CSV" }).click();
    await page.getByRole("button", { name: "保存…" }).click();
    await expect(page.getByText("已导出会话数据（CSV）")).toBeVisible();

    const saved = (await writtenFiles(page)).at(-1);
    expect(saved?.path).toBe(SAVED_CSV);
    const text = saved?.contents ?? "";

    expect((await saveDialogNames(page)).at(-1)).toMatch(
      /^cc-analyzer-sessions-\d{4}-\d{2}-\d{2}\.csv$/
    );

    // BOM 必须在最前面：Windows Excel 靠它认 UTF-8。
    expect(text.startsWith("\uFEFF")).toBe(true);
    // 没有 schema/version 元数据行；第一行就是表头，最后一行也带 CRLF。
    expect(text.endsWith("\r\n")).toBe(true);
    const lines = text.slice(1).split("\r\n").filter((line) => line.length > 0);
    expect(lines[0]).toBe(SESSION_CSV_COLUMNS.join(","));
    expect(lines.length).toBeGreaterThan(1);

    for (const line of lines.slice(1)) {
      // 列数不漂移；来源只允许 claude / codex；末尾 note/tags 无值时是空单元格。
      expect(line.split(",")).toHaveLength(SESSION_CSV_COLUMNS.length);
      expect(line).toMatch(/,(claude|codex),,$/);
    }

    // 隐私：与实际来源无关，绝对路径与日志文件名一个都不许出现。
    expect(text).not.toContain("/Users/");
    expect(text).not.toContain("/home/");
    expect(text).not.toContain(".jsonl");
    expect(text).not.toContain(".claude/projects");
  });
});

test.describe("会话数据导出 · 空窗口", () => {
  test.use({ scenario: staleActivityScenario({ savePath: SAVED_JSON }) });

  test("区间内 0 个会话也导出合法空数组", async ({ page }) => {
    await openUsageView(page);
    await expect(page.getByText("近 30 天内 0 个会话纳入统计")).toBeVisible();

    const button = page.getByRole("button", { name: EXPORT_BUTTON });
    await expect(button).toBeEnabled();
    await button.click();
    await expect(page.getByRole("dialog", { name: "导出会话数据" })).toBeVisible();
    await expect(page.getByText("近 30 天 · 0 个会话")).toBeVisible();

    await page.getByRole("button", { name: "保存…" }).click();
    await expect(page.getByText("已导出会话数据（JSON）")).toBeVisible();

    const data = JSON.parse((await writtenFiles(page)).at(-1)?.contents ?? "{}") as {
      sessions: unknown[];
    };
    expect(data.sessions).toEqual([]);
  });
});

test.describe("会话数据导出 · 用户取消", () => {
  test.use({ scenario: recentActivityScenario({ savePath: null }) });

  test("系统保存对话框返回 null 时留在浮层里，不报错也不写文件", async ({ page }) => {
    await openUsageView(page);
    await openExportDialog(page);

    await page.getByRole("button", { name: "保存…" }).click();

    await expect.poll(async () => (await saveDialogNames(page)).length).toBe(1);
    // 取消不是失败：浮层还在、没有 alert、没有成功 toast。
    await expect(page.getByRole("dialog", { name: "导出会话数据" })).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByText("已导出会话数据（JSON）")).toHaveCount(0);

    const sessionFiles = (await writtenFiles(page)).filter(
      (file) => file.path === SAVED_JSON || file.contents.includes('"cc-analyzer.sessions"')
    );
    expect(sessionFiles).toHaveLength(0);
  });
});
