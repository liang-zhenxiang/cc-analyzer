import type { Locator, Page } from "@playwright/test";
import { test, expect, crossSourceScenario } from "./fixtures";

/**
 * Issue #551「标签中心」的端到端闭环（Chromium + WebKit，跑生产构建产物）。
 *
 * 夹具用 `crossSourceScenario()`：Claude 两个项目（claude-api 45,000 token、
 * claude-web 16,600 token，均 sonnet 可定价）与 Codex 一个项目（codex-demo
 * 30,800 token，gpt-5-codex 未定价）。在 `cca-session-notes-v1` 里预置
 * 「回归」「重要」两枚标签，验证：
 * 汇总读数（逐模型计价 / 未定价如实）→ 点选展开会话（来源徽章、不露路径）→
 * 重命名 → 合并（展示影响数）→ 删除（行内二次确认、保留备注、清理空条目）→
 * 刷新持久化；每次操作只写一次 `cca-session-notes-v1`（订阅通知由单测覆盖）。
 * 另有 960px + 130% 字号几何断言：标签卡、展开区与表单都不横向溢出。
 */

const HOME = "/Users/e2e";
const NOTE_KEY = "cca-session-notes-v1";
const CLAUDE_API_PATH = `${HOME}/.claude/projects/-repo-claude-api/cross-claude-api.jsonl`;
const CLAUDE_WEB_PATH = `${HOME}/.claude/projects/-repo-claude-web/cross-claude-web.jsonl`;
const CODEX_PATH = `${HOME}/.codex/sessions/2026/12/01/rollout-2026-12-01T10-00-00-codex-e2e-0001.jsonl`;

const READY = 30_000;

type SeedOptions = {
  key: string;
  apiPath: string;
  webPath: string;
  codexPath: string;
  fontScale?: string;
};

/**
 * 首次加载时预置备注（刷新时已有存储则不再覆盖，才能验证持久化）；
 * 同时把之后的 `cca-session-notes-v1` 写入次数记到
 * `window.__TAG_CENTER_NOTE_WRITES__`——一次批量操作应该只写一次。
 */
async function seedTagCenter(page: Page, fontScale?: string): Promise<void> {
  await page.addInitScript(
    (options: SeedOptions) => {
      if (options.fontScale) {
        window.localStorage.setItem("cca-font-scale", options.fontScale);
      }
      if (window.localStorage.getItem(options.key) === null) {
        window.localStorage.setItem(
          options.key,
          JSON.stringify({
            notes: {
              [options.apiPath]: {
                note: "排查导出",
                tags: ["回归"],
                updatedAt: 1_766_000_000_000
              },
              [options.webPath]: {
                note: "",
                tags: ["重要"],
                updatedAt: 1_766_000_000_000
              },
              [options.codexPath]: {
                note: "codex 备注",
                tags: ["回归"],
                updatedAt: 1_766_000_000_000
              }
            }
          })
        );
      }
      const original = Storage.prototype.setItem;
      let writes = 0;
      Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
        if (key === options.key) writes += 1;
        return original.call(this, key, value);
      };
      (window as unknown as { __TAG_CENTER_NOTE_WRITES__: () => number }).__TAG_CENTER_NOTE_WRITES__ =
        () => writes;
    },
    {
      key: NOTE_KEY,
      apiPath: CLAUDE_API_PATH,
      webPath: CLAUDE_WEB_PATH,
      codexPath: CODEX_PATH,
      fontScale
    }
  );
}

async function openUsage(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("tab", { name: "用量总览" }).click();
  await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: READY });
}

async function openTagCenter(page: Page) {
  const panel = page.locator('[data-probe="tag-center"]');
  await panel.scrollIntoViewIfNeeded();
  await expect(panel.getByRole("region", { name: "标签中心" })).toBeVisible({
    timeout: READY
  });
  return panel;
}

function noteWrites(page: Page): Promise<number> {
  return page.evaluate(() =>
    (window as unknown as { __TAG_CENTER_NOTE_WRITES__: () => number }).__TAG_CENTER_NOTE_WRITES__()
  );
}

function storedNotes(page: Page): Promise<{
  notes: Record<string, { note: string; tags: string[] }>;
}> {
  return page.evaluate((key) => {
    const raw = window.localStorage.getItem(key);
    return raw
      ? (JSON.parse(raw) as { notes: Record<string, { note: string; tags: string[] }> })
      : { notes: {} };
  }, NOTE_KEY);
}

test.describe("用量页 · 标签中心", () => {
  test.use({ scenario: crossSourceScenario() });

  test("汇总读数 → 展开会话 → 重命名 → 合并 → 删除 → 刷新持久化", async ({
    page
  }) => {
    await seedTagCenter(page);
    await openUsage(page);
    const panel = await openTagCenter(page);

    const cards = panel.locator('[data-probe="tag-center-card"]');
    await expect(cards).toHaveCount(2);

    const regression = panel.locator('[data-probe="tag-center-card"][data-tag="回归"]');
    await expect(regression).toContainText("2 个会话");
    // Claude 45,000 + Codex 30,800；成本只有 Claude 的 $0.12，并标注含未定价。
    await expect(regression).toContainText("75,800 token");
    await expect(regression).toContainText("$0.12");
    await expect(regression).toContainText("含未定价");

    const important = panel.locator('[data-probe="tag-center-card"][data-tag="重要"]');
    await expect(important).toContainText("1 个会话");
    await expect(important).toContainText("16,600 token");
    await expect(important).toContainText("$0.05");
    await expect(important).not.toContainText("未定价");
    await expect(panel).not.toContainText("$0.00");

    // 点选标签展开会话列表：Claude 行可点（button），Codex 行只读（div）。
    await regression.locator('[data-probe="tag-center-tag"]').click();
    await expect(regression.locator('[data-probe="tag-center-tag"]')).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    const sessions = panel.getByRole("region", { name: "标签「回归」的会话" });
    await expect(sessions).toBeVisible();
    await expect(sessions).toContainText("「回归」的会话（2）");
    const rows = sessions.locator('[data-probe="tag-center-session-row"]');
    await expect(rows).toHaveCount(2);
    const claudeRow = sessions.locator('[data-probe="tag-center-session-row"][data-source="claude"]');
    const codexRow = sessions.locator('[data-probe="tag-center-session-row"][data-source="codex"]');
    await expect(claudeRow).toContainText("Claude");
    await expect(claudeRow).toContainText("claude-api");
    expect(await claudeRow.evaluate((element) => element.tagName)).toBe("BUTTON");
    await expect(codexRow).toContainText("Codex");
    await expect(codexRow).toContainText("codex-demo");
    await expect(codexRow).toContainText("未定价");
    await expect(codexRow).toHaveAttribute("title", "在用量页的 Codex 会话面板查看");
    expect(await codexRow.evaluate((element) => element.tagName)).toBe("DIV");
    // 隐私：DOM 不出现路径或日志文件名。
    const panelText = await panel.innerText();
    expect(panelText).not.toContain("/Users/");
    expect(panelText).not.toContain(".jsonl");
    expect(panelText).not.toContain("-repo-");
    expect(await noteWrites(page)).toBe(0);

    // 重命名「重要」→「关键」：一次写入、状态行反馈、存储更新。
    await panel.getByRole("button", { name: "重命名标签「重要」" }).click();
    await panel.getByLabel("重命名「重要」为").fill("关键");
    await panel.getByRole("button", { name: "确认重命名" }).click();
    await expect(panel.getByRole("status")).toContainText(
      "已把「重要」重命名为「关键」，1 个会话受影响"
    );
    await expect(panel.locator('[data-probe="tag-center-card"][data-tag="重要"]')).toHaveCount(0);
    await expect(panel.locator('[data-probe="tag-center-card"][data-tag="关键"]')).toBeVisible();
    expect(await noteWrites(page)).toBe(1);
    expect((await storedNotes(page)).notes[CLAUDE_WEB_PATH]?.tags).toEqual(["关键"]);

    // 合并「关键」→「回归」：提示影响数、一次写入、去重后 3 个会话。
    await panel.getByRole("button", { name: "合并标签「关键」" }).click();
    const mergeInput = panel.getByLabel("把「关键」合并到");
    await mergeInput.fill("回归");
    await expect(panel.getByText(/会把「关键」合并到「回归」，1 个会话受影响/)).toBeVisible();
    await panel.getByRole("button", { name: "确认合并" }).click();
    await expect(panel.getByRole("status")).toContainText(
      "已把「关键」合并到「回归」，1 个会话受影响"
    );
    await expect(panel.locator('[data-probe="tag-center-card"]')).toHaveCount(1);
    await expect(regression).toContainText("3 个会话");
    await expect(regression).toContainText("92,400 token");
    await expect(regression).toContainText("$0.17");
    await expect(regression).toContainText("含未定价");
    expect(await noteWrites(page)).toBe(2);
    const merged = await storedNotes(page);
    expect(merged.notes[CLAUDE_API_PATH]?.tags).toEqual(["回归"]);
    expect(merged.notes[CLAUDE_WEB_PATH]?.tags).toEqual(["回归"]);
    expect(merged.notes[CODEX_PATH]?.tags).toEqual(["回归"]);
    // 选中的标签仍在，会话列表跟随到 3 个会话。
    await expect(sessions).toContainText("「回归」的会话（3）");

    // 删除「回归」：行内二次确认，说明影响数，保留备注并清理空条目。
    await panel.getByRole("button", { name: "删除标签「回归」" }).click();
    const confirm = panel.getByRole("group", { name: "删除标签「回归」确认" });
    await expect(confirm).toContainText("从 3 个会话移除该标签，备注保留。");
    await confirm.getByRole("button", { name: "确认删除" }).click();
    await expect(panel.getByRole("status")).toContainText(
      "已删除标签「回归」，3 个会话受影响，备注保留"
    );
    await expect(panel.getByText("还没有标签")).toBeVisible();
    await expect(panel.locator('[data-probe="tag-center-card"]')).toHaveCount(0);
    expect(await noteWrites(page)).toBe(3);

    const deleted = await storedNotes(page);
    expect(deleted.notes[CLAUDE_API_PATH]).toMatchObject({ note: "排查导出", tags: [] });
    expect(deleted.notes[CODEX_PATH]).toMatchObject({ note: "codex 备注", tags: [] });
    // claude-web 的备注为空且标签已删 → 条目被清理。
    expect(deleted.notes[CLAUDE_WEB_PATH]).toBeUndefined();

    // 刷新：存储持久化、不重新 seed；标签中心仍为空态。
    await page.reload();
    await openUsage(page);
    const reloaded = await openTagCenter(page);
    await expect(reloaded.getByText("还没有标签")).toBeVisible();
    const afterReload = await storedNotes(page);
    expect(afterReload.notes[CLAUDE_API_PATH]).toMatchObject({ note: "排查导出", tags: [] });
    expect(afterReload.notes[CODEX_PATH]).toMatchObject({ note: "codex 备注", tags: [] });
    expect(afterReload.notes[CLAUDE_WEB_PATH]).toBeUndefined();
  });

  test("960px 窄窗 + 130% 字号：标签卡、展开会话与操作表单不横向溢出", async ({
    page
  }) => {
    await page.setViewportSize({ width: 960, height: 900 });
    await seedTagCenter(page, "1.3");
    await openUsage(page);
    const panel = await openTagCenter(page);

    const scale = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--font-scale").trim()
    );
    expect(scale).toBe("1.3");

    const regression = panel.locator('[data-probe="tag-center-card"][data-tag="回归"]');
    await regression.locator('[data-probe="tag-center-tag"]').click();
    await expect(panel.getByRole("region", { name: "标签「回归」的会话" })).toBeVisible();

    // 打开重命名表单与合并表单，两个表单都不撑宽。
    await panel.getByRole("button", { name: "重命名标签「回归」" }).click();
    await expect(panel.getByLabel("重命名「回归」为")).toBeVisible();
    await measureNoOverflow(page, panel, "rename");
    await panel.getByRole("button", { name: "取消" }).click();

    await panel.getByRole("button", { name: "合并标签「回归」" }).click();
    await panel.getByLabel("把「回归」合并到").fill("关键");
    await expect(panel.getByText(/会把「回归」合并到「关键」，2 个会话受影响/)).toBeVisible();
    await measureNoOverflow(page, panel, "merge");
  });
});

async function measureNoOverflow(
  page: Page,
  panel: Locator,
  label: string
): Promise<void> {
  const geometry = await page.evaluate(() => {
    const doc = document.documentElement;
    const root = document.querySelector<HTMLElement>('[data-probe="tag-center"]')!;
    const content = root.querySelector<HTMLElement>('[data-probe="tag-center-content"]')!;
    const card = root.querySelector<HTMLElement>('[data-probe="tag-center-card"]')!;
    const sessions = root.querySelector<HTMLElement>('[data-probe="tag-center-sessions"]')!;
    const form = root.querySelector<HTMLElement>('[data-probe="tag-center-action"]')!;
    const width = (element: HTMLElement) =>
      [element.scrollWidth, element.clientWidth] as const;
    return {
      doc: width(doc as unknown as HTMLElement),
      root: width(root),
      content: width(content),
      card: width(card),
      sessions: width(sessions),
      form: width(form)
    };
  });
  expect(geometry.doc[0], `${label}: 文档横向溢出`).toBeLessThanOrEqual(geometry.doc[1]);
  for (const key of ["root", "content", "card", "sessions", "form"] as const) {
    const [scroll, client] = geometry[key];
    expect(scroll, `${label}: ${key} 横向溢出`).toBeLessThanOrEqual(client + 1);
  }
  await expect(panel).toBeVisible();
}
