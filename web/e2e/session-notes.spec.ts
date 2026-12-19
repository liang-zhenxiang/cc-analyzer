import type { Page } from "@playwright/test";
import { test, expect, recentActivityScenario } from "./fixtures";
import { sessionItems } from "./selectors";

/**
 * 会话备注与标签（Issue #514）的端到端闭环。
 *
 * 双引擎都跑：读写本机 `localStorage`、会话列表搜索 / 标签筛选、会话分析页编辑区，
 * 以及用量页的 JSON / CSV 导出（字段、默认值与"不进路径 / 正文"的隐私边界）。
 * 夹具用 `recentActivityScenario`：全部会话平移到昨天，30 天窗口里都能导出。
 */

const HOME = "/Users/e2e";
// 用 usage-dashboard-models 夹具：它在 recentActivityScenario 平移后落在近 30 天窗口里，
// 导出会话数据时一定能看到它（/repo/demo 的 session-basic 较早，会在窗口外）。
const SESSION_ID = "dash-models-0002";
const SESSION_PATH = `${HOME}/.claude/projects/-repo-usage-models/3d2a5442-9c65-4b28-9c30-bb3d1a1b7a77.jsonl`;
const SESSION_CWD = "/repo/usage-models";
const NOTE_KEY = "cca-session-notes-v1";

const NOTE_TEXT = "排查导出字段";
const TAGS = ["回归", "重要"];

const SAVED_JSON = "/Users/e2e/session-notes-out.json";
const SAVED_CSV = "/Users/e2e/session-notes-out.csv";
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

async function seedNotes(page: Page) {
  await page.addInitScript(
    ({ key, path, note, tags }) => {
      window.localStorage.setItem(
        key,
        JSON.stringify({
          notes: { [path]: { note, tags, updatedAt: 1_766_000_000_000 } }
        })
      );
    },
    { key: NOTE_KEY, path: SESSION_PATH, note: NOTE_TEXT, tags: TAGS }
  );
}

function demoRow(page: Page) {
  return page
    .getByLabel("会话列表", { exact: true })
    .locator(`[role="button"][title="${SESSION_CWD}"]`);
}

async function openDemoSession(page: Page) {
  const row = demoRow(page);
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.click();
  await expect(page.locator('[data-probe="session-notes-trigger"]')).toBeVisible({ timeout: 15_000 });
}

function notesTrigger(page: Page) {
  return page.locator('[data-probe="session-notes-trigger"]');
}

async function openNotesPanel(page: Page) {
  await notesTrigger(page).click();
  const panel = page.getByRole("dialog", { name: "备注与标签" });
  await expect(panel).toBeVisible();
  return panel;
}

test.describe("会话备注与标签 · 编辑、搜索、筛选与持久化", () => {
  test.use({ scenario: recentActivityScenario() });

  test("写备注与标签 → 列表显示紧凑指示且可搜可筛 → 刷新保留", async ({ page }) => {
    await page.goto("/");
    await openDemoSession(page);
    // 常态不占页面流高度：头部按钮存在，面板未打开。
    await expect(notesTrigger(page)).toHaveAccessibleName("备注与标签");
    await expect(page.locator('[data-probe="session-notes"]')).toHaveCount(0);

    const panel = await openNotesPanel(page);
    await expect(panel).toContainText("暂无备注与标签");
    await panel.getByRole("button", { name: "编辑" }).click();

    const editor = page.locator('[data-probe="session-notes-editor"]');
    await expect(editor).toBeVisible();
    await expect(editor.getByLabel("备注")).toBeFocused();
    await editor.getByLabel("备注").fill(NOTE_TEXT);

    const tagInput = editor.getByLabel("添加标签");
    for (const tag of TAGS) {
      await tagInput.fill(tag);
      await tagInput.press("Enter");
    }
    await editor.getByRole("button", { name: "保存" }).click();

    // 保存后展示态立刻反映；头部按钮带计数；存储形状正确。
    await expect(page.locator('[data-probe="session-notes-editor"]')).toHaveCount(0);
    await expect(panel).toContainText(NOTE_TEXT);
    for (const tag of TAGS) await expect(panel).toContainText(tag);
    await expect(notesTrigger(page)).toHaveAccessibleName("备注与标签 · 3");

    const stored = await page.evaluate((key) => {
      const raw = window.localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as { notes: Record<string, { note: string; tags: string[] }> }) : null;
    }, NOTE_KEY);
    expect(stored?.notes[SESSION_PATH]).toMatchObject({ note: NOTE_TEXT, tags: TAGS });

    // 关闭面板后焦点回到头部触发按钮；面板不再在场。
    await page.keyboard.press("Escape");
    await expect(page.locator('[data-probe="session-notes"]')).toHaveCount(0);
    await expect(notesTrigger(page)).toBeFocused();

    // 列表行内指示：最多 2 枚标签 + 「有备注」标记；完整内容进 title。
    const row = demoRow(page);
    const hint = row.locator('[data-probe="session-note-hint"]');
    await expect(hint).toBeVisible();
    await expect(hint).toContainText("回归");
    await expect(hint).toContainText("重要");
    await expect(hint.locator('[aria-label="有备注"]')).toHaveCount(1);
    await expect(hint).toHaveAttribute("title", `标签：回归、重要\n备注：${NOTE_TEXT}`);

    // 行高仍为 72px，不裁字、不新增 grid 行。
    const box = await row.evaluate((element) => {
      const wrapper = element.parentElement!;
      return {
        clientHeight: wrapper.clientHeight,
        scrollHeight: wrapper.scrollHeight,
        rectHeight: wrapper.getBoundingClientRect().height
      };
    });
    expect(Math.round(box.rectHeight)).toBe(72);
    expect(box.scrollHeight).toBeLessThanOrEqual(box.clientHeight + 1);

    // 搜索框同时匹配备注文本与标签（大小写不敏感）。
    const search = page.getByPlaceholder("搜会话 ID 或目录…");
    await search.fill("排查导出");
    await expect(sessionItems(page)).toHaveCount(1);
    await expect(sessionItems(page).first()).toHaveAttribute("title", SESSION_CWD);
    await search.fill("回归");
    await expect(sessionItems(page)).toHaveCount(1);
    await search.fill("");

    // 按标签筛选：下拉列出当前会话里出现过的标签，与搜索取交集。
    const tagSelect = page.getByRole("combobox", { name: "标签" });
    await expect(tagSelect).toBeVisible();
    await expect(tagSelect.locator("option")).toHaveText(["全部标签", "回归", "重要"]);
    await tagSelect.selectOption("回归");
    await expect(sessionItems(page)).toHaveCount(1);
    await expect(sessionItems(page).first()).toHaveAttribute("title", SESSION_CWD);
    await tagSelect.selectOption("重要");
    await expect(sessionItems(page)).toHaveCount(1);
    await search.fill("不存在的会话");
    await expect(sessionItems(page)).toHaveCount(0);
    await search.fill("");
    await tagSelect.selectOption("");
    await expect(sessionItems(page)).toHaveCount(8);

    // 刷新：备注与标签仍在；头部按钮带计数回填；编辑区能回填；Esc 关闭面板并还焦点。
    await page.reload();
    await expect(demoRow(page)).toBeVisible({ timeout: 30_000 });
    await expect(demoRow(page).locator('[data-probe="session-note-hint"]')).toContainText("回归");
    await demoRow(page).click();
    await expect(notesTrigger(page)).toHaveAccessibleName("备注与标签 · 3");
    const reloadedPanel = await openNotesPanel(page);
    await expect(reloadedPanel).toContainText(NOTE_TEXT);
    await reloadedPanel.getByRole("button", { name: "编辑" }).click();
    const reloadedEditor = page.locator('[data-probe="session-notes-editor"]');
    await expect(reloadedEditor.getByLabel("备注")).toHaveValue(NOTE_TEXT);
    for (const tag of TAGS) {
      await expect(reloadedEditor.getByRole("button", { name: `移除标签 ${tag}` })).toBeVisible();
    }
    await page.keyboard.press("Escape");
    await expect(page.locator('[data-probe="session-notes"]')).toHaveCount(0);
    await expect(notesTrigger(page)).toBeFocused();
  });
});

test.describe("会话数据导出 · 带备注与标签（JSON）", () => {
  test.use({ scenario: recentActivityScenario({ savePath: SAVED_JSON }) });

  test("JSON 会话对象末尾追加 note / tags，且不含会话正文与路径", async ({ page }) => {
    await seedNotes(page);
    await page.goto("/");
    await page.getByRole("tab", { name: "用量总览" }).click();
    await page.getByRole("button", { name: EXPORT_BUTTON }).click();
    const dialog = page.getByRole("dialog", { name: "导出会话数据" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(/近 30 天 · [1-9]\d* 个会话/)).toBeVisible({ timeout: 30_000 });

    await dialog.getByRole("button", { name: "保存…" }).click();
    await expect(page.getByText("已导出会话数据（JSON）")).toBeVisible();

    const saved = (await writtenFiles(page)).at(-1);
    expect(saved?.path).toBe(SAVED_JSON);
    const text = saved?.contents ?? "";
    const data = JSON.parse(text) as {
      version: number;
      sessions: Array<Record<string, unknown>>;
    };
    expect(data.version).toBe(1);

    const target = data.sessions.find((session) => session.sessionId === SESSION_ID);
    expect(target).toBeDefined();
    expect(Object.keys(target!)).toEqual([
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
    ]);
    expect(target!.note).toBe(NOTE_TEXT);
    expect(target!.tags).toEqual(TAGS);
    // 其他没有备注的会话是默认值，不是缺省键。
    for (const session of data.sessions) {
      expect(typeof session.note).toBe("string");
      expect(Array.isArray(session.tags)).toBe(true);
    }

    // 隐私：只导出备注与标签文本，不导出会话正文、绝对路径或日志文件名。
    expect(text).not.toContain("用默认模型跑主流程");
    expect(text).not.toContain("sonnet 跑主流程");
    expect(text).not.toContain("/Users/");
    expect(text).not.toContain(".jsonl");
  });
});

test.describe("会话数据导出 · 带备注与标签（CSV）", () => {
  test.use({ scenario: recentActivityScenario({ savePath: SAVED_CSV }) });

  test("CSV 末尾追加 note / tags 两列，标签分号连接，空值为空单元格", async ({ page }) => {
    await seedNotes(page);
    await page.goto("/");
    await page.getByRole("tab", { name: "用量总览" }).click();
    await page.getByRole("button", { name: EXPORT_BUTTON }).click();
    const dialog = page.getByRole("dialog", { name: "导出会话数据" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("tab", { name: "CSV" }).click();
    await dialog.getByRole("button", { name: "保存…" }).click();
    await expect(page.getByText("已导出会话数据（CSV）")).toBeVisible();

    const saved = (await writtenFiles(page)).at(-1);
    expect(saved?.path).toBe(SAVED_CSV);
    const text = saved?.contents ?? "";
    expect(text.startsWith("﻿")).toBe(true);

    const lines = text.slice(1).split("\r\n").filter((line) => line.length > 0);
    expect(lines[0]!.endsWith(",source,note,tags")).toBe(true);
    const target = lines.find((line) => line.startsWith(`${SESSION_ID},`));
    expect(target).toBeDefined();
    expect(target!.split(",")).toHaveLength(17);
    // 末尾两列就是备注与用 ; 连接的标签（夹具文本不含逗号，列数稳定）。
    expect(target!.endsWith(`,${NOTE_TEXT},${TAGS.join(";")}`)).toBe(true);
    // 其他会话没有备注：末尾两列是空单元格。
    const others = lines.slice(1).filter((line) => !line.startsWith(`${SESSION_ID},`));
    expect(others.length).toBeGreaterThan(0);
    for (const line of others) {
      expect(line).toMatch(/,(claude|codex),,$/);
    }

    expect(text).not.toContain("用默认模型跑主流程");
    expect(text).not.toContain("sonnet 跑主流程");
    expect(text).not.toContain("/Users/");
    expect(text).not.toContain(".jsonl");
  });
});

test.describe("会话备注 · 960px + 130% 字号", () => {
  test.use({ scenario: recentActivityScenario() });

  test("编辑区与列表指示不横向溢出，会话行随档位且不裁字", async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 640 });
    await page.addInitScript(
      ({ key, path, note, tags }) => {
        window.localStorage.setItem("cca-font-scale", "1.3");
        window.localStorage.setItem(
          key,
          JSON.stringify({ notes: { [path]: { note, tags, updatedAt: 1_766_000_000_000 } } })
        );
      },
      {
        key: NOTE_KEY,
        path: SESSION_PATH,
        note: "窄窗与放大字号下备注也不能把页面撑出横向滚动条",
        tags: ["回归", "重要", "导出", "长标签验收"]
      }
    );
    await page.goto("/");

    const row = demoRow(page);
    await expect(row).toBeVisible({ timeout: 30_000 });
    const box = await row.evaluate((element) => {
      const wrapper = element.parentElement!;
      return {
        clientHeight: wrapper.clientHeight,
        scrollHeight: wrapper.scrollHeight,
        rectHeight: wrapper.getBoundingClientRect().height
      };
    });
    // 72 × 1.3 = 93.6 → 94px；内容仍装得下。
    expect(Math.round(box.rectHeight)).toBe(94);
    expect(box.scrollHeight).toBeLessThanOrEqual(box.clientHeight + 1);

    await row.click();
    await expect(notesTrigger(page)).toHaveAccessibleName("备注与标签 · 5");
    const panel = await openNotesPanel(page);
    await panel.getByRole("button", { name: "编辑" }).click();
    const editor = page.locator('[data-probe="session-notes-editor"]');
    await expect(editor).toBeVisible();

    const widths = await page.evaluate(() => {
      const doc = document.documentElement;
      const notes = document.querySelector<HTMLElement>('[data-probe="session-notes"]');
      const editor = document.querySelector<HTMLElement>('[data-probe="session-notes-editor"]');
      const rect = notes?.getBoundingClientRect();
      return {
        docScroll: doc.scrollWidth,
        docClient: doc.clientWidth,
        notesScroll: notes?.scrollWidth ?? 0,
        notesClient: notes?.clientWidth ?? 0,
        editorScroll: editor?.scrollWidth ?? 0,
        editorClient: editor?.clientWidth ?? 0,
        panelBottom: rect?.bottom ?? 0,
        viewportHeight: window.innerHeight
      };
    });
    expect(widths.docScroll).toBeLessThanOrEqual(widths.docClient + 1);
    expect(widths.notesScroll).toBeLessThanOrEqual(widths.notesClient + 1);
    expect(widths.editorScroll).toBeLessThanOrEqual(widths.editorClient + 1);
    // 面板有界：完整落在视口高度内。
    expect(widths.panelBottom).toBeLessThanOrEqual(widths.viewportHeight);
  });
});
