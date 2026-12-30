import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

/**
 * 会话书签（Issue #561）的端到端闭环。
 *
 * 双引擎都跑：记录详情加书签 → 头部计数 → 书签面板列表 / 编辑标签 / 跳转定位 /
 * 删除，以及本机 `localStorage`（`cca-session-bookmarks-v1`）持久化。
 * 夹具用默认场景里的 `/repo/demo`（session-basic.jsonl）：第一条日志行的主记录
 * 是 assistant-1，摘要「我先读取示例文件。」。
 */

const SESSION_CWD = "/repo/demo";
const SESSION_PATH =
  "/Users/e2e/.claude/projects/-repo-demo/3d2a5442-9c65-4b28-9c30-bb3d1a1b1a11.jsonl";
const RECORD_ID = "assistant-1";
const BOOKMARK_KEY = "cca-session-bookmarks-v1";

function demoRow(page: Page) {
  return page
    .getByLabel("会话列表", { exact: true })
    .locator(`[role="button"][title="${SESSION_CWD}"]`);
}

function logRows(page: Page) {
  return page.getByRole("main").locator("table tbody tr");
}

function bookmarkTrigger(page: Page) {
  return page.locator('[data-probe="session-bookmarks-toggle"]');
}

async function openDemoSession(page: Page) {
  const row = demoRow(page);
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.click();
  await expect(bookmarkTrigger(page)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByLabel("会话图状态")).toContainText("会话图已加载", { timeout: 15_000 });
}

test.describe("会话书签 · 加书签、面板、跳转与持久化", () => {
  test("详情加书签 → 面板列表与编辑标签 → 刷新保留 → 跳转定位 → 删除", async ({ page }) => {
    await page.goto("/");
    await openDemoSession(page);

    const detail = page.getByRole("complementary", { name: "记录详情" });
    await expect(detail).toHaveCount(0);
    await logRows(page).first().click();
    await expect(detail).toBeVisible();
    await expect(detail.locator("code")).toHaveText(RECORD_ID);

    const toggle = detail.locator('[data-probe="bookmark-toggle"]');
    await expect(toggle).toHaveAccessibleName("加书签");
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await toggle.click();
    await expect(toggle).toHaveAccessibleName("已加书签");
    await expect(toggle).toHaveAttribute("aria-pressed", "true");

    const trigger = bookmarkTrigger(page);
    await expect(trigger).toHaveAccessibleName("书签 · 1");
    await expect(trigger).toHaveAttribute("aria-expanded", "false");

    // 打开面板：焦点进入面板，列表展示时间 / 类型 / 摘要，存储形状正确。
    await trigger.click();
    const panel = page.getByRole("dialog", { name: "会话书签" });
    await expect(panel).toBeVisible();
    await expect(panel).toBeFocused();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await expect(panel).toContainText("LLM");
    await expect(panel).toContainText("我先读取示例文件。");
    await expect(panel.locator("time")).toHaveCount(1);

    const stored = await page.evaluate((key) => {
      const raw = window.localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as { bookmarks: Record<string, unknown[]> }) : null;
    }, BOOKMARK_KEY);
    expect(stored?.bookmarks[SESSION_PATH]).toHaveLength(1);
    expect(stored?.bookmarks[SESSION_PATH][0]).toMatchObject({ recordId: RECORD_ID, label: "" });
    expect(typeof (stored?.bookmarks[SESSION_PATH][0] as { createdAt: unknown }).createdAt).toBe(
      "number"
    );

    // 编辑标签：超长就地报错，合法值回车提交。
    await panel.locator('[data-probe="bookmark-edit-label"]').click();
    const input = panel.getByRole("textbox", { name: "书签标签" });
    await expect(input).toBeFocused();
    await input.fill("长".repeat(25));
    await panel.getByRole("button", { name: "保存" }).click();
    await expect(panel.getByRole("alert")).toContainText("标签不能超过 24 字");
    await input.fill("关键步骤");
    await input.press("Enter");
    await expect(panel.locator('[data-probe="bookmark-label"]')).toHaveText("标签：关键步骤");
    await expect(panel.getByRole("textbox", { name: "书签标签" })).toHaveCount(0);

    // Esc 收起面板，焦点回到头部触发按钮。
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(trigger).toBeFocused();

    // 刷新后持久化保留（书签与标签都在）。
    await page.reload();
    await openDemoSession(page);
    const reloadedTrigger = bookmarkTrigger(page);
    await expect(reloadedTrigger).toHaveAccessibleName("书签 · 1");
    await reloadedTrigger.click();
    const reloadedPanel = page.getByRole("dialog", { name: "会话书签" });
    await expect(reloadedPanel).toContainText("标签：关键步骤");
    await expect(reloadedPanel).toContainText("我先读取示例文件。");
    await reloadedPanel.getByRole("button", { name: "关闭会话书签" }).click();
    await expect(reloadedPanel).toHaveCount(0);
    await expect(reloadedTrigger).toBeFocused();

    // 切到树视图，再从书签面板跳回日志视图并定位选中该记录。
    await page.getByRole("tab", { name: "树视图" }).click();
    await expect(page.getByRole("tree", { name: "耗时树" })).toBeVisible();
    await reloadedTrigger.click();
    const jumpPanel = page.getByRole("dialog", { name: "会话书签" });
    await jumpPanel.locator('[data-probe="bookmark-jump"]').click();
    await expect(page.getByRole("tab", { name: "日志视图" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await expect(jumpPanel).toHaveCount(0);
    const detailAgain = page.getByRole("complementary", { name: "记录详情" });
    await expect(detailAgain).toBeVisible();
    await expect(detailAgain.locator("code")).toHaveText(RECORD_ID);
    await expect(detailAgain.locator('[data-probe="bookmark-toggle"]')).toHaveAccessibleName(
      "已加书签"
    );
    await expect(
      page.locator('[data-probe="record-table"]').getByText("我先读取示例文件。")
    ).toBeVisible();
    await expect(page.locator('[data-probe="record-table"] tbody tr').first()).toHaveClass(
      /selected/
    );

    // 收起详情后日志表仍吸收剩余高度并在内部滚动，页面本身不出现滚动条。
    await detailAgain.getByRole("button", { name: "收起详情" }).click();
    await expect(detailAgain).toHaveCount(0);
    const scrollBox = await page
      .getByRole("main")
      .locator("table")
      .first()
      .locator("xpath=..")
      .boundingBox();
    expect(scrollBox).not.toBeNull();
    expect(scrollBox!.height).toBeGreaterThan(240);
    expect(scrollBox!.y + scrollBox!.height).toBeLessThanOrEqual(900);
    const overflow = await page.evaluate(() => {
      const content = document.querySelector("main");
      return {
        document: document.documentElement.scrollHeight - window.innerHeight,
        content: content ? content.scrollHeight - content.clientHeight : 0
      };
    });
    expect(overflow.document).toBeLessThanOrEqual(1);
    expect(overflow.content).toBeLessThanOrEqual(1);

    // 删除书签：空态、计数消失、该会话键从存储移除。
    await reloadedTrigger.click();
    const deletePanel = page.getByRole("dialog", { name: "会话书签" });
    await deletePanel.locator('[data-probe="bookmark-remove"]').click();
    await expect(deletePanel).toContainText("还没有书签");
    await expect(reloadedTrigger).toHaveAccessibleName("书签");
    const afterDelete = await page.evaluate((key) => {
      const raw = window.localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as { bookmarks: Record<string, unknown> }) : null;
    }, BOOKMARK_KEY);
    expect(afterDelete?.bookmarks[SESSION_PATH]).toBeUndefined();
  });
});

test.describe("会话书签 · 960px + 130% 字号", () => {
  test("书签面板与详情开关不横向溢出，不破坏日志表 / 上下文视图高度", async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 640 });
    await page.addInitScript(
      ({ key, path, recordId }) => {
        window.localStorage.setItem("cca-font-scale", "1.3");
        window.localStorage.setItem(
          key,
          JSON.stringify({
            bookmarks: {
              [path]: [{ recordId, label: "关键步骤", createdAt: 1_766_000_000_000 }]
            }
          })
        );
      },
      { key: BOOKMARK_KEY, path: SESSION_PATH, recordId: RECORD_ID }
    );
    await page.goto("/");
    await openDemoSession(page);

    const trigger = bookmarkTrigger(page);
    await expect(trigger).toHaveAccessibleName("书签 · 1");

    // 日志视图 + 打开的书签面板：不横向溢出，面板完整落在视口内。
    await trigger.click();
    const panel = page.getByRole("dialog", { name: "会话书签" });
    await expect(panel).toBeVisible();
    const logWidths = await page.evaluate(() => {
      const doc = document.documentElement;
      const node = document.querySelector<HTMLElement>('[data-probe="session-bookmarks-panel"]');
      const rect = node?.getBoundingClientRect();
      return {
        docScroll: doc.scrollWidth,
        docClient: doc.clientWidth,
        panelScroll: node?.scrollWidth ?? 0,
        panelClient: node?.clientWidth ?? 0,
        panelBottom: rect?.bottom ?? 0,
        viewportHeight: window.innerHeight
      };
    });
    expect(logWidths.docScroll).toBeLessThanOrEqual(logWidths.docClient + 1);
    expect(logWidths.panelScroll).toBeLessThanOrEqual(logWidths.panelClient + 1);
    expect(logWidths.panelBottom).toBeLessThanOrEqual(logWidths.viewportHeight);

    // 关闭面板后选中记录：详情面板的书签开关可见且不撑破详情列。
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await logRows(page).first().click();
    const detail = page.getByRole("complementary", { name: "记录详情" });
    await expect(detail).toBeVisible();
    await expect(detail.locator('[data-probe="bookmark-toggle"]')).toHaveAccessibleName(
      "已加书签"
    );
    const detailWidths = await detail.evaluate((element) => ({
      scroll: element.scrollWidth,
      client: element.clientWidth
    }));
    expect(detailWidths.scroll).toBeLessThanOrEqual(detailWidths.client + 1);

    // 收起详情后再切上下文视图：面板仍绝对定位盖在工作区上，不把页面撑出横向 / 纵向滚动条。
    await detail.getByRole("button", { name: "收起详情" }).click();
    await expect(detail).toHaveCount(0);
    await page.getByRole("tab", { name: "上下文" }).click();
    await expect(page.getByRole("img", { name: /上下文压力/ })).toBeVisible();
    await trigger.click();
    await expect(panel).toBeVisible();
    const contextWidths = await page.evaluate(() => {
      const doc = document.documentElement;
      const node = document.querySelector<HTMLElement>('[data-probe="session-bookmarks-panel"]');
      const rect = node?.getBoundingClientRect();
      const main = document.querySelector("main");
      return {
        docScroll: doc.scrollWidth,
        docClient: doc.clientWidth,
        docHeight: doc.scrollHeight,
        docClientHeight: doc.clientHeight,
        mainOverflow: main ? main.scrollHeight - main.clientHeight : 0,
        panelBottom: rect?.bottom ?? 0,
        viewportHeight: window.innerHeight
      };
    });
    expect(contextWidths.docScroll).toBeLessThanOrEqual(contextWidths.docClient + 1);
    expect(contextWidths.docHeight).toBeLessThanOrEqual(contextWidths.docClientHeight + 1);
    expect(contextWidths.mainOverflow).toBeLessThanOrEqual(1);
    expect(contextWidths.panelBottom).toBeLessThanOrEqual(contextWidths.viewportHeight);
  });
});
