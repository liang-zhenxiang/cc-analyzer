import type { Page } from "@playwright/test";
import { test, expect, defaultScenario } from "./fixtures";

/**
 * 本机存储总览与逐项清理（Issue #563）的端到端闭环：
 * 预置若干 `cca-*` 键与非 `cca-` 键 → 设置里看到分组 / 名称 / 占用 / 总计 →
 * 重置要二次确认（取消 / Esc 不删）→ 确认后整页刷新，该项消失、默认值生效，
 * 其他键（含非 `cca-` 与其它前缀）原样保留；prefix 项删除全部匹配键。
 *
 * `addInitScript` 会在每次 reload 时重跑，因此用 sessionStorage 守卫只在
 * 首次加载时 seed，否则刷新后刚删掉的键又会被写回来。
 */

const NOTE_KEY = "cca-session-notes-v1";
const NOTE_TEXT = "只在本机的机密备注";
const NOTE_PATH = "/Users/e2e/secret-session.jsonl";
const FONT_SCALE_KEY = "cca-font-scale";

async function seedStorage(page: Page, seed: Record<string, string>) {
  await page.addInitScript((values) => {
    if (window.sessionStorage.getItem("__cca_e2e_local_storage_seeded__")) return;
    window.sessionStorage.setItem("__cca_e2e_local_storage_seeded__", "1");
    for (const [key, value] of Object.entries(values)) {
      window.localStorage.setItem(key, value);
    }
  }, seed);
}

async function openSettings(page: Page) {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const panel = page.getByRole("region", { name: "设置" });
  await expect(panel).toBeVisible();
  return panel;
}

function section(page: Page) {
  return page.locator('[data-probe="local-storage-section"]');
}

function row(page: Page, key: string) {
  return section(page).locator(`[data-probe="local-storage-row"][data-key="${key}"]`);
}

async function scrollToSection(page: Page) {
  const heading = section(page).getByRole("heading", { name: "本机存储", level: 4 });
  await expect(heading).toBeVisible();
  await heading.scrollIntoViewIfNeeded();
  return heading;
}

test.describe("本机存储总览", () => {
  test.use({ scenario: defaultScenario() });

  test("分组 / 占用 / 总计与隐私边界；取消与 Esc 不删；确认后刷新并只删该项", async ({
    page
  }) => {
    const dialogs: string[] = [];
    page.on("dialog", async (dialog) => {
      dialogs.push(dialog.message());
      await dialog.dismiss();
    });

    await seedStorage(page, {
      [FONT_SCALE_KEY]: "1.3",
      [NOTE_KEY]: JSON.stringify({
        notes: { [NOTE_PATH]: { note: NOTE_TEXT, tags: ["秘密"], updatedAt: 1 } }
      }),
      "cca-unknown-thing": "abc",
      "cca-limit-alerts:test-a": "111",
      "cca-limit-alerts:test-b": "222",
      "not-cca": "keep"
    });

    await page.goto("/");
    await openSettings(page);
    await scrollToSection(page);

    const panel = section(page);
    const total = panel.locator('[data-probe="local-storage-total"]');
    await expect(total).toContainText(/共 \d+ 项 · [\d.]+ (B|KB|MB)/);
    const rows = panel.locator('[data-probe="local-storage-row"]');
    const rowCount = await rows.count();
    await expect(total).toContainText(`共 ${rowCount} 项`);

    // 分类按固定顺序出现：偏好设置 → 用户内容 → 提醒记录 → 其他。
    const categories = await panel
      .locator('[data-probe="local-storage-group"]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-category")));
    expect(categories).toEqual(["preference", "content", "alert", "other"]);

    // 已知键：中文名称 + 键名 + 占用。
    await expect(row(page, FONT_SCALE_KEY)).toContainText("界面字号");
    await expect(row(page, FONT_SCALE_KEY)).toContainText("cca-font-scale");
    await expect(row(page, FONT_SCALE_KEY)).toContainText("34 B");

    // 用户内容：只显示名称与占用，不显示备注 / 路径等值。
    const notesRow = row(page, NOTE_KEY);
    await expect(notesRow).toContainText("会话备注与标签");
    await expect(notesRow).not.toContainText(NOTE_TEXT);
    await expect(panel).not.toContainText(NOTE_PATH);
    await expect(panel).not.toContainText("秘密");

    // 未知 cca-* 归入「其他本机设置」；非 cca- 键不出现。
    await expect(row(page, "cca-unknown-thing")).toContainText("其他本机设置");
    await expect(row(page, "cca-unknown-thing")).toContainText("40 B");
    await expect(panel).not.toContainText("not-cca");

    // prefix 项聚合两个匹配键。
    const prefixRow = row(page, "cca-limit-alerts:");
    await expect(prefixRow).toContainText("越线提醒去重记录");
    await expect(prefixRow).toContainText("2 条 · 104 B");

    // 取消：进入行内确认后点取消，不删、不弹原生对话框。
    const fontRow = row(page, FONT_SCALE_KEY);
    await fontRow.getByRole("button", { name: "重置" }).click();
    await expect(fontRow).toContainText("确认重置？ 重置后刷新页面（仅删除这一项）");
    await fontRow.getByRole("button", { name: "取消" }).click();
    await expect(fontRow).not.toContainText("确认重置？");
    expect(await page.evaluate((key) => localStorage.getItem(key), FONT_SCALE_KEY)).toBe("1.3");

    // Esc 也取消，且不会关掉设置面板。
    await fontRow.getByRole("button", { name: "重置" }).click();
    await page.keyboard.press("Escape");
    await expect(fontRow).not.toContainText("确认重置？");
    await expect(page.getByRole("region", { name: "设置" })).toBeVisible();
    expect(await page.evaluate((key) => localStorage.getItem(key), FONT_SCALE_KEY)).toBe("1.3");
    expect(dialogs).toEqual([]);

    // 确认：只删字体档位 → 整页刷新 → 默认 100% 生效，其他键原样保留。
    await fontRow.getByRole("button", { name: "重置" }).click();
    await Promise.all([
      page.waitForEvent("load"),
      fontRow.getByRole("button", { name: "确认" }).click()
    ]);

    const after = await page.evaluate(
      ({ fontKey, noteKey }) => ({
        font: localStorage.getItem(fontKey),
        notes: localStorage.getItem(noteKey),
        unknown: localStorage.getItem("cca-unknown-thing"),
        notCca: localStorage.getItem("not-cca"),
        limitA: localStorage.getItem("cca-limit-alerts:test-a"),
        limitB: localStorage.getItem("cca-limit-alerts:test-b"),
        rootScale: document.documentElement.style.getPropertyValue("--font-scale")
      }),
      { fontKey: FONT_SCALE_KEY, noteKey: NOTE_KEY }
    );
    expect(after.font).toBeNull();
    expect(after.rootScale).toBe("1");
    expect(after.notes).not.toBeNull();
    expect(after.unknown).toBe("abc");
    expect(after.notCca).toBe("keep");
    expect(after.limitA).toBe("111");
    expect(after.limitB).toBe("222");
    expect(dialogs).toEqual([]);

    // 重开设置：字体档位那一行已消失，其他项仍在。
    await openSettings(page);
    await scrollToSection(page);
    await expect(row(page, FONT_SCALE_KEY)).toHaveCount(0);
    await expect(row(page, NOTE_KEY)).toBeVisible();
    await expect(row(page, "cca-unknown-thing")).toBeVisible();
    await expect(row(page, "cca-limit-alerts:")).toContainText("2 条");
  });
});

test.describe("本机存储 · 主题重置后恢复默认", () => {
  test.use({ scenario: defaultScenario(), colorScheme: "light" });

  test("重置主题并刷新后回落到默认跟随系统（浅色）", async ({ page }) => {
    await seedStorage(page, {
      "cca-theme": "dark",
      "cca-unknown-thing": "abc",
      "not-cca": "keep"
    });
    await page.goto("/");
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");

    await openSettings(page);
    await scrollToSection(page);
    const themeRow = row(page, "cca-theme");
    await themeRow.getByRole("button", { name: "重置" }).click();
    await Promise.all([
      page.waitForEvent("load"),
      themeRow.getByRole("button", { name: "确认" }).click()
    ]);

    // ThemeProvider 挂载后按默认偏好 system 重写该键，并按系统（浅色）解析根元素。
    const after = await page.evaluate(() => ({
      theme: document.documentElement.dataset.theme,
      stored: localStorage.getItem("cca-theme"),
      unknown: localStorage.getItem("cca-unknown-thing"),
      notCca: localStorage.getItem("not-cca")
    }));
    expect(after.theme).toBe("light");
    expect(after.stored).toBe("system");
    expect(after.unknown).toBe("abc");
    expect(after.notCca).toBe("keep");
  });
});

test.describe("本机存储 · 前缀项清理", () => {
  test.use({ scenario: defaultScenario() });

  test("重置前缀项删除全部匹配键，不碰其它前缀与普通键", async ({ page }) => {
    await seedStorage(page, {
      "cca-limit-alerts:test-a": "111",
      "cca-limit-alerts:test-b": "222",
      "cca-anomaly-alerts:2026-01-01": "1",
      [FONT_SCALE_KEY]: "1.3",
      "not-cca": "keep"
    });
    await page.goto("/");
    await openSettings(page);
    await scrollToSection(page);

    const prefixRow = row(page, "cca-limit-alerts:");
    await expect(prefixRow).toContainText("2 条 · 104 B");
    await prefixRow.getByRole("button", { name: "重置" }).click();
    await expect(prefixRow).toContainText("仅删除这一组匹配键");
    await Promise.all([
      page.waitForEvent("load"),
      prefixRow.getByRole("button", { name: "确认" }).click()
    ]);

    const after = await page.evaluate(() => ({
      limitA: localStorage.getItem("cca-limit-alerts:test-a"),
      limitB: localStorage.getItem("cca-limit-alerts:test-b"),
      anomaly: localStorage.getItem("cca-anomaly-alerts:2026-01-01"),
      font: localStorage.getItem("cca-font-scale"),
      notCca: localStorage.getItem("not-cca")
    }));
    expect(after).toEqual({
      limitA: null,
      limitB: null,
      anomaly: "1",
      font: "1.3",
      notCca: "keep"
    });

    await openSettings(page);
    await scrollToSection(page);
    await expect(row(page, "cca-limit-alerts:")).toHaveCount(0);
    await expect(row(page, "cca-anomaly-alerts:")).toContainText("1 条");
  });
});

test.describe("本机存储 · 空态", () => {
  test.use({ scenario: defaultScenario() });

  test("没有任何 cca-* 键时显示空态", async ({ page }) => {
    await page.goto("/");
    await openSettings(page);
    await scrollToSection(page);
    // 启动与挂载过程会写入主题 / 工作区标签等默认键；清空后再点「重新统计」。
    await page.evaluate(() => {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith("cca-")) localStorage.removeItem(key);
      }
    });
    await section(page).getByRole("button", { name: "重新统计" }).click();

    await expect(section(page).locator('[data-probe="local-storage-total"]')).toHaveText(
      "共 0 项 · 0 B"
    );
    await expect(section(page).locator('[data-probe="local-storage-empty"]')).toHaveText(
      "本机还没有保存任何设置"
    );
    await expect(section(page).locator('[data-probe="local-storage-row"]')).toHaveCount(0);
  });
});
