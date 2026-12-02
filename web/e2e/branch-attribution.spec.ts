import type { Page } from "@playwright/test";
import {
  test,
  expect,
  branchScenario,
  branchNoBranchScenario,
  branchNoPrScenario,
  branchNeitherScenario,
  branchNoCostScenario,
  BRANCH_SCENARIO
} from "./fixtures";

/**
 * 分支与 PR 成本归因（Issue #415）端到端：真实日志夹具 + 生产构建产物。
 *
 * 断言三类东西：
 * 1. 分支表是**成本分区**：行数、行成本之和 = 表头成本、PR 覆盖 =
 *    行内 PR 部分之和 / 行成本；「无 PR」是补集而不是一行；
 * 2. PR 态的方向是反的：一个 PR 跨两行，拆分占比之和 = 100%；
 * 3. 隐私开关改的是**所有通道**（可见文字、title、aria-label、data-*、
 *    innerHTML），并且 PR URL / 仓库名从头就不在 DOM 里。
 */

async function openProjectView(page: Page) {
  await page.goto("/");
  await page.getByRole("tab", { name: "用量总览" }).click();
  await page.getByRole("tab", { name: "项目", exact: true }).click();
  const card = page.locator('[data-probe="branch-attribution"]');
  await expect(card).toBeVisible({ timeout: 15_000 });
  return card;
}

test.use({ scenario: branchScenario() });

test.describe("分支与 PR 成本归因", () => {
  test("分支表：行数、成本、会话与 PR 覆盖都与夹具一致", async ({ page }) => {
    const card = await openProjectView(page);
    await expect(page.getByRole("region", { name: "分支与 PR" })).toBeVisible();
    const region = page.getByRole("region", { name: "分支与 PR" });

    await expect(card).toHaveAttribute("data-branch-hidden", "false");
    await expect(card).toHaveAttribute("data-no-branch", "false");
    await expect(card).toHaveAttribute("data-no-pr", "false");

    // 表头：成本、命名分支数（不是可见行数）、PR 关联比例。
    await expect(
      card.locator('[data-probe="branch-total-cost"]')
    ).toContainText("$27.00");
    await expect(card.locator('[data-probe="branch-count"]')).toContainText(
      `${BRANCH_SCENARIO.namedBranches} 个分支`
    );
    await expect(
      card.locator('[data-probe="branch-pr-coverage"]')
    ).toContainText(BRANCH_SCENARIO.prCoverage);

    const rows = card.locator("[data-branch-row]");
    await expect(rows).toHaveCount(7);
    expect(
      await rows.evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute("data-branch-row"))
      )
    ).toEqual([
      "branch:1",
      "branch:2",
      "branch:3",
      "branch:4",
      "branch:5",
      "special:detached",
      "special:unlabeled"
    ]);

    const costs = await rows.evaluateAll((nodes) =>
      nodes.map((node) => Number(node.getAttribute("data-branch-cost")))
    );
    expect(costs).toEqual(BRANCH_SCENARIO.rowCosts);
    // 分支成本是成本分区：各行（含特殊行）之和 = 表头成本。
    expect(costs.reduce((sum, cost) => sum + cost, 0)).toBe(
      BRANCH_SCENARIO.totalCostUsd
    );

    // 「涉及会话」可以跨行：alpha 与 beta 都包含同一个跨分支会话 S1。
    const sessions = await rows.evaluateAll((nodes) =>
      nodes.map((node) => Number(node.getAttribute("data-branch-sessions")))
    );
    expect(sessions).toEqual(BRANCH_SCENARIO.rowSessions);
    expect(sessions.reduce((sum, count) => sum + count, 0)).toBeGreaterThan(
      8
    );

    // 第一行（成本最高）：分支名、成本、PR 覆盖。
    const first = rows.nth(0);
    await expect(first).toContainText(BRANCH_SCENARIO.names.alpha);
    await expect(first).toContainText("$9.00");
    await expect(first).toContainText("#397");
    await expect(first).toContainText("#401");
    await expect(first).toContainText("PR 100%");

    // 长名分支：表格里中段截断，全名只在 title；130% 下也不撑破列宽。
    const long = card.locator("[data-branch-row='branch:3']");
    await expect(long).toContainText("…");
    expect(await long.getAttribute("title")).toContain(
      BRANCH_SCENARIO.names.long
    );

    // 没有 PR 的分支是事实，不写「—」也不是错误色。
    await expect(card.locator("[data-branch-row='branch:4']")).toContainText(
      "无 PR"
    );
    // 未定价不吞成 $0.00。
    const gamma = card.locator("[data-branch-row='branch:5']");
    await expect(gamma).toContainText("未定价");
    await expect(gamma).toContainText("†");
    await expect(gamma).not.toContainText("$0.00");

    // 特殊行：detached 先于未标分支，带各自成本。
    await expect(
      card.locator("[data-branch-row='special:detached']")
    ).toContainText("HEAD（detached）");
    await expect(
      card.locator("[data-branch-row='special:unlabeled']")
    ).toContainText("未标分支");

    // 详情条默认选中成本最高的分支：PR 各部分 + 无 PR 部分 = 100%。
    const detail = card.locator('[data-probe="branch-detail"]');
    await expect(detail).toContainText(BRANCH_SCENARIO.names.alpha);
    const prButtons = detail.locator('[data-probe="branch-detail-pr"]');
    await expect(prButtons).toHaveCount(2);
    await expect(prButtons.nth(0)).toContainText("#397 $6.00 · 67%");
    await expect(prButtons.nth(1)).toContainText("#401 $3.00 · 33%");
    await expect(
      detail.locator('[data-probe="branch-detail-nopr"]')
    ).toContainText("无 PR 的会话 0 次 · $0.00 · 0%");

    // 转发红线：页面里没有绝对路径、编码目录名、PR URL 或仓库名。
    const text = await region.innerText();
    expect(text).not.toContain("/Users");
    expect(text).not.toContain("/repo");
    expect(text).not.toContain(BRANCH_SCENARIO.projectKey);
    expect(text).not.toContain(BRANCH_SCENARIO.prUrlMarker);
    expect(text).not.toContain("example/repo");
  });

  test("点 PR → PR 态：跨分支拆分、相关行与返回", async ({ page }) => {
    const card = await openProjectView(page);
    const detail = card.locator('[data-probe="branch-detail"]');

    await detail.locator('[data-probe="branch-detail-pr"]').first().click();
    const prDetail = card.locator(
      '[role="group"][aria-label="PR 详情"]'
    );
    await expect(prDetail).toBeVisible();
    await expect(prDetail).toContainText("PR #397");
    await expect(prDetail).toContainText("$9.00");
    await expect(prDetail).toContainText("占本项目 33%");
    await expect(prDetail).toContainText("1 次会话");
    await expect(prDetail).toContainText("跨 2 个分支");
    await expect(prDetail).toContainText("日志记录，不判断是否合并");

    // 一个 PR 跨两行：表上两行都标记为相关；拆分占比之和 = 100%。
    const related = card.locator("[data-branch-related]");
    await expect(related).toHaveCount(2);
    expect(
      await related.evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute("data-branch-row"))
      )
    ).toEqual(["branch:1", "branch:2"]);
    await expect(prDetail).toContainText("分支拆分");
    await expect(prDetail).toContainText(
      `${BRANCH_SCENARIO.names.alpha} $6.00 · 67%`
    );
    await expect(prDetail).toContainText(
      `${BRANCH_SCENARIO.names.beta} $3.00 · 33%`
    );

    await card.locator('[data-probe="branch-pr-back"]').click();
    await expect(card.locator('[role="group"][aria-label="分支详情"]')).toBeVisible();
    await expect(card.locator("[data-branch-related]")).toHaveCount(0);

    // Escape 从 PR 态返回分支态（焦点在「返回分支」上也生效）。
    await card.locator('[data-probe="branch-detail-pr"]').first().click();
    await expect(prDetail).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(card.locator('[role="group"][aria-label="分支详情"]')).toBeVisible();
  });

  test("隐私开关：可见文字、title、aria-label、data-* 同时换名", async ({ page }) => {
    const card = await openProjectView(page);
    const toggle = card.locator('[data-probe="branch-privacy-toggle"]');
    await expect(toggle).toHaveText("隐藏分支名");

    const originals = Object.values(BRANCH_SCENARIO.names);
    await expect(card.locator("[data-branch-row='branch:1']")).toContainText(
      BRANCH_SCENARIO.names.alpha
    );

    await toggle.click();
    await expect(card).toHaveAttribute("data-branch-hidden", "true");
    await expect(toggle).toHaveText("显示分支名");
    await expect(toggle).toHaveAttribute("aria-pressed", "true");

    // 行身份仍是排名键，但所有名称通道换成别名。
    const first = card.locator("[data-branch-row='branch:1']");
    await expect(first).toContainText("分支 1");
    await expect(first).toHaveAttribute("aria-label", /分支 1/);
    const title = await first.getAttribute("title");
    expect(title).toContain("分支 1");

    // 详情与 PR 拆分也用别名。
    await expect(card.locator('[data-probe="branch-detail"]')).toContainText(
      "分支 1"
    );
    await card.locator('[data-probe="branch-detail-pr"]').first().click();
    await expect(
      card.locator('[role="group"][aria-label="PR 详情"]')
    ).toContainText("分支 1");

    // 最强断言：整张卡的 DOM 里没有任何原始分支名、refs/heads、PR URL。
    const html = await card.innerHTML();
    for (const original of originals) {
      expect(html).not.toContain(original);
    }
    expect(html).not.toContain("refs/heads/");
    expect(html).not.toContain(BRANCH_SCENARIO.prUrlMarker);
    expect(html).not.toContain("example/repo");

    // 再点一次恢复原名。
    await toggle.click();
    await expect(card).toHaveAttribute("data-branch-hidden", "false");
    await expect(card.locator("[data-branch-row='branch:1']")).toContainText(
      BRANCH_SCENARIO.names.alpha
    );
  });

  test("键盘：列表一个 Tab 止点，方向键 / Home / End 移动选中", async ({ page }) => {
    const card = await openProjectView(page);
    const list = card.locator('[data-probe="branch-list"]');
    await expect(list).toHaveAttribute("tabindex", "0");

    await card.locator("[data-branch-row='branch:1']").click();
    await page.keyboard.press("ArrowDown");
    await expect(card.locator("[data-branch-row='branch:2']")).toHaveAttribute(
      "data-branch-selected"
    );
    const active = await list.getAttribute("aria-activedescendant");
    const selectedId = await card
      .locator("[data-branch-row='branch:2']")
      .getAttribute("id");
    expect(active).toBe(selectedId);

    await page.keyboard.press("End");
    await expect(
      card.locator("[data-branch-row='special:unlabeled']")
    ).toHaveAttribute("data-branch-selected");
    await page.keyboard.press("Home");
    await expect(card.locator("[data-branch-row='branch:1']")).toHaveAttribute(
      "data-branch-selected"
    );
  });

  test("130% 字号 + 960 宽：无横向溢出，PR 换行，成本条仍是 4px", async ({
    page
  }) => {
    await page.addInitScript(() => {
      localStorage.setItem("cca-font-scale", "1.3");
    });
    await page.setViewportSize({ width: 960, height: 640 });
    const card = await openProjectView(page);

    const pageOverflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth
    );
    expect(pageOverflow).toBeLessThanOrEqual(0);
    expect(
      await card.evaluate((element) => element.scrollWidth - element.clientWidth)
    ).toBeLessThanOrEqual(0);

    // PR 单元格换行而不是撞出列；详情条折行不裁字。
    const prCell = card.locator("[class*='prCell']").first();
    expect(
      await prCell.evaluate((element) => element.scrollWidth - element.clientWidth)
    ).toBeLessThanOrEqual(0);
    const detail = card.locator('[data-probe="branch-detail"]');
    expect(
      await detail.evaluate((element) => element.scrollWidth - element.clientWidth)
    ).toBeLessThanOrEqual(0);

    // 成本条是「形」：130% 下仍是 4px，不随字号缩放。
    const fill = card.locator("[class*='barFill']").first();
    expect(await fill.evaluate((element) => getComputedStyle(element).height)).toBe(
      "4px"
    );
  });
});

test.describe("没有命名分支", () => {
  test.use({ scenario: branchNoBranchScenario() });

  test("特殊行成表，表上给出说明，不造 branch:1", async ({ page }) => {
    const card = await openProjectView(page);
    await expect(card).toHaveAttribute("data-no-branch", "true");
    await expect(card).toHaveAttribute("data-no-pr", "false");
    await expect(
      card.locator('[data-probe="branch-empty"]')
    ).toContainText("这个项目的记录都没有命名分支。");
    await expect(card.locator("[data-branch-row]")).toHaveCount(2);
    await expect(card.locator("[data-branch-row='branch:1']")).toHaveCount(0);
    await expect(card.locator('[data-probe="branch-count"]')).toContainText(
      "0 个分支"
    );
    // 没有命名分支时默认选中第一个特殊行。
    await expect(
      card.locator("[data-branch-row='special:detached']")
    ).toHaveAttribute("data-branch-selected");
  });
});

test.describe("没有任何 PR", () => {
  test.use({ scenario: branchNoPrScenario() });

  test("每行写「无 PR」，表头 0%，脚注说明日志里没有；不是空卡", async ({ page }) => {
    const card = await openProjectView(page);
    await expect(card).toHaveAttribute("data-no-pr", "true");
    await expect(
      card.locator('[data-probe="branch-pr-coverage"]')
    ).toContainText("PR 关联 0%");
    const rows = card.locator("[data-branch-row]");
    await expect(rows).toHaveCount(2);
    for (let index = 0; index < 2; index += 1) {
      await expect(rows.nth(index)).toContainText("无 PR");
    }
    await expect(card).toBeVisible();
    await expect(card).toContainText("本窗口没有会话记录到 pr-link");
    await expect(
      card.locator('[data-probe="branch-cost-empty"]')
    ).toHaveCount(0);
  });
});

test.describe("既无分支也无 PR", () => {
  test.use({ scenario: branchNeitherScenario() });

  test("两句话同时出现，卡片照常可读", async ({ page }) => {
    const card = await openProjectView(page);
    await expect(card).toHaveAttribute("data-no-branch", "true");
    await expect(card).toHaveAttribute("data-no-pr", "true");
    await expect(card.locator("[data-branch-row]")).toHaveCount(2);
    await expect(card).toContainText("这个项目的记录都没有命名分支。");
    await expect(card).toContainText("本窗口没有会话记录到 pr-link");
  });
});

test.describe("没有可计算成本", () => {
  test.use({ scenario: branchNoCostScenario() });

  test("整卡走空态：没有表、没有隐私开关，也不写 $0.00", async ({ page }) => {
    const card = await openProjectView(page);
    await expect(
      card.locator('[data-probe="branch-cost-empty"]')
    ).toHaveAttribute("data-branch-empty", "no-cost");
    await expect(
      card.locator('[data-probe="branch-total-cost"]')
    ).toContainText("成本不可计算");
    await expect(card.locator('[data-probe="branch-list"]')).toHaveCount(0);
    await expect(
      card.locator('[data-probe="branch-privacy-toggle"]')
    ).toHaveCount(0);
    await expect(card).toContainText("没有 usage 字段");
    await expect(card).not.toContainText("$0.00");
  });
});
