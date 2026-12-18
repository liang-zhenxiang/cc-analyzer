import { test, expect, defaultScenario } from "./fixtures";

/**
 * 本地数据管理（Issue #510）的端到端闭环：
 * 假文件系统里预置投影缓存与归档副本 → 设置里显示占用 → 清理要二次确认 →
 * 确认后投影变为「不存在」、归档仍在 → 刷新页面后保持。
 *
 * 夹具刻意让投影文件恰好 2048 字节（2.0 KB）、归档两份共 1536 字节（1.5 KB），
 * 界面读数可以逐字断言，不靠反推。
 */

const HOME = "/Users/e2e";
const APP_DATA = `${HOME}/Library/Application Support/io.github.liang-zhenxiang.cc-analyzer`;
const PROJECTION_PATH = `${APP_DATA}/claude-projection-cache-v1.json`;
const ARCHIVE_A = `${APP_DATA}/archive/-repo-demo/a.jsonl`;
const ARCHIVE_B = `${APP_DATA}/archive/-repo-demo/b.jsonl`;

const PROJECTION_PREFIX =
  '{"version":1,"entries":{"/e2e/session.jsonl":{"mtimeMs":1,"sizeBytes":2,"lastUsedAt":3,"value":{"pad":"';
const PROJECTION_SUFFIX = '"}}}}';
const PROJECTION_CONTENT =
  PROJECTION_PREFIX +
  "x".repeat(2048 - PROJECTION_PREFIX.length - PROJECTION_SUFFIX.length) +
  PROJECTION_SUFFIX;

function localDataScenario() {
  const base = defaultScenario();
  return {
    ...base,
    files: {
      ...base.files,
      // 2048 字节的非空缓存：不会被「空缓存等价于不存在」的判据吞掉。
      [PROJECTION_PATH]: PROJECTION_CONTENT,
      [ARCHIVE_A]: "a".repeat(1024),
      [ARCHIVE_B]: "b".repeat(512)
    }
  };
}

test.describe("本地数据", () => {
  test.use({ scenario: localDataScenario() });

  test("显示占用 → 二次确认清理投影 → 归档仍在；刷新后保持", async ({ page }) => {
    const dialogs: string[] = [];
    page.on("dialog", async (dialog) => {
      dialogs.push(dialog.message());
      await dialog.dismiss();
    });

    await page.goto("/");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const panel = page.getByRole("region", { name: "设置" });
    await expect(panel.getByRole("heading", { name: "本地数据", level: 4 })).toBeVisible();

    const projectionRow = panel.locator('[data-probe="local-data-cache-projection"]');
    const archiveRow = panel.locator('[data-probe="local-data-archive"]');
    await expect(projectionRow).toContainText("2.0 KB");
    await expect(archiveRow).toContainText("2 个文件 · 1.5 KB");
    // 归档行只有占用，没有任何删除 / 清理按钮。
    await expect(archiveRow.getByRole("button")).toHaveCount(0);
    await expect(panel.getByText(/归档副本不会在这里删除/)).toBeVisible();

    // 第一下只进入行内确认，不弹原生 confirm，也不写盘。
    await projectionRow.getByRole("button", { name: "清理" }).click();
    await expect(projectionRow.getByText("确认清理？")).toBeVisible();
    await expect(projectionRow.getByRole("button", { name: "确认" })).toBeVisible();
    await expect(projectionRow.getByRole("button", { name: "取消" })).toBeVisible();
    await expect(projectionRow).toContainText("2.0 KB");

    await projectionRow.getByRole("button", { name: "确认" }).click();
    await expect(projectionRow).toContainText("不存在");
    await expect(panel.locator('[data-probe="local-data-status"]')).toContainText(
      "已清理「会话投影缓存」"
    );
    await expect(archiveRow).toContainText("2 个文件 · 1.5 KB");
    expect(dialogs).toEqual([]);

    // 写盘只碰投影缓存文件，写回合法空结构；归档一个字节都没动。
    const writes = await page.evaluate(() => {
      const log =
        (window as unknown as { __CCA_E2E_LOG__?: Array<{ op: string; args: unknown[] }> })
          .__CCA_E2E_LOG__ ?? [];
      return log
        .filter((entry) => entry.op === "write_text" || entry.op === "write_text_atomic")
        .map((entry) => {
          const args = entry.args[0] as { path: string; contents: string };
          return { op: entry.op, path: args.path, contents: args.contents };
        });
    });
    const projectionWrites = writes.filter((entry) => entry.path === PROJECTION_PATH);
    expect(projectionWrites.length).toBeGreaterThan(0);
    expect(JSON.parse(projectionWrites.at(-1)?.contents ?? "{}")).toEqual({
      version: 1,
      entries: {}
    });
    expect(writes.some((entry) => entry.path.startsWith(`${APP_DATA}/archive/`))).toBe(false);

    // 刷新后磁盘状态保留：投影仍是不存在，归档仍在。
    await page.reload();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const panelAfterReload = page.getByRole("region", { name: "设置" });
    await expect(
      panelAfterReload.getByRole("heading", { name: "本地数据", level: 4 })
    ).toBeVisible();
    await expect(panelAfterReload.locator('[data-probe="local-data-cache-projection"]')).toContainText(
      "不存在"
    );
    await expect(panelAfterReload.locator('[data-probe="local-data-archive"]')).toContainText(
      "2 个文件 · 1.5 KB"
    );
    await expect(
      panelAfterReload.locator('[data-probe="local-data-archive"]').getByRole("button")
    ).toHaveCount(0);
  });
});

test.describe("本地数据 · 空态", () => {
  test.use({ scenario: defaultScenario() });

  test("没有任何缓存与归档时如实显示不存在 / 尚未归档", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const panel = page.getByRole("region", { name: "设置" });
    await expect(panel.getByRole("heading", { name: "本地数据", level: 4 })).toBeVisible();

    await expect(panel.locator('[data-probe="local-data-cache-projection"]')).toContainText(
      "不存在",
      { timeout: 15_000 }
    );
    await expect(panel.locator('[data-probe="local-data-cache-codex"]')).toContainText("不存在");
    await expect(panel.locator('[data-probe="local-data-archive"]')).toContainText("尚未归档");
  });
});
