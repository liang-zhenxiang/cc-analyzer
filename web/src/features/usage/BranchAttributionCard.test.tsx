import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PrLink, SessionRecord } from "../sessions/types";
import { BranchAttributionCard } from "./BranchAttributionCard";

/**
 * 分支与 PR 卡的组件用例：钉住「一张表 + 行内 PR 覆盖 + 详情条」的版式，
 * 以及规格 §4 的隐私硬断言（隐藏态下整个 DOM 不含原始分支名）。
 *
 * 模型层（窗口、归一、成本、PR 均分、排序）已由 `branchAttribution.test.ts`
 * 覆盖；这里直接用真实输入跑一遍模型，断言界面上的读数。
 */

const NOW = new Date(2026, 11, 2, 12, 0, 0).getTime();
const PROJECT = "-repo-branches";
const PROJECT_NAME = "branches";
const SONNET = "claude-sonnet-4-5-20250929";
const UNPRICED_MODEL = "claude-unknown-model-9";

const LONG_BRANCH = "feat/acme-corp-internal-billing-migration";

let seq = 0;

function record(
  branch: string | undefined,
  patch: Partial<SessionRecord> = {}
): SessionRecord {
  seq += 1;
  return {
    id: `r-${seq}`,
    fullId: `r-${seq}`,
    kind: "assistant",
    timestamp: NOW,
    durationMs: 0,
    text: "",
    isError: false,
    raw: {},
    ...(branch === undefined ? {} : { gitBranch: branch }),
    ...patch
  };
}

/** 1M input on sonnet = $3.00——精确、可手算。 */
function priced(branch: string | undefined): SessionRecord {
  return record(branch, {
    model: SONNET,
    usage: {
      inputTokens: 1_000_000,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0
    }
  });
}

function bare(branch: string | undefined): SessionRecord {
  return record(branch, { kind: "user" });
}

function unpriced(branch: string | undefined): SessionRecord {
  return record(branch, {
    model: UNPRICED_MODEL,
    usage: {
      inputTokens: 1_000_000,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0
    }
  });
}

function link(number: number, repository = "acme/app"): PrLink {
  return { number, repository, timestamp: NOW };
}

function session(records: SessionRecord[], prLinks: PrLink[] = []) {
  return { records, projectLabel: PROJECT, prLinks };
}

/**
 * 主夹具：6 个命名分支 + HEAD + 未标分支，成本各不重复到无法排序：
 * alpha 6、beta 6、长名分支 3、delta 3、epsilon 3、gamma 0（未定价）；
 * HEAD 3、未标分支 3；合计 $27，PR 关联 15（55%）。
 *
 * - S1 一个会话跨 alpha / beta 两个分支，带 PR 397；
 * - S3 一个会话关联 PR 401 与 402（成本均分，PR 跨分支）；
 * - beta 有一半成本来自没有 PR 的会话 S2；
 * - gamma 行只用于验证「未定价」不写成 $0.00 与折叠。
 */
function mainInputs() {
  return [
    session(
      [priced("feat/alpha"), priced("feat/beta"), priced("feat/alpha")],
      [link(397)]
    ),
    session([priced("feat/beta")]),
    session([priced(LONG_BRANCH)], [link(401), link(402)]),
    session([priced("HEAD")]),
    session([priced(undefined)]),
    session([unpriced("feat/gamma")]),
    session([priced("feat/delta")], [link(397)]),
    session([priced("feat/epsilon")])
  ];
}

function renderCard(inputs = mainInputs()) {
  return render(
    <BranchAttributionCard
      inputs={inputs}
      days={7}
      now={NOW}
      activeKey={PROJECT}
      activeName={PROJECT_NAME}
    />
  );
}

function rows(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>("[data-branch-row]"));
}

function rowByAttr(container: HTMLElement, value: string): HTMLElement {
  const row = container.querySelector<HTMLElement>(`[data-branch-row='${value}']`);
  if (!row) throw new Error(`missing row ${value}`);
  return row;
}

function detail(container: HTMLElement): HTMLElement {
  const element = container.querySelector<HTMLElement>('[data-probe="branch-detail"]');
  if (!element) throw new Error("missing detail");
  return element;
}

beforeEach(() => {
  localStorage.clear();
  seq = 0;
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("结构、读数与排序", () => {
  it("渲染 region、表头读数与默认 5 行 + 特殊行，行身份不含原名", () => {
    const { container } = renderCard();

    expect(screen.getByRole("region", { name: "分支与 PR" })).toBeInTheDocument();
    const root = container.querySelector<HTMLElement>('[data-probe="branch-attribution"]');
    expect(root).not.toBeNull();
    expect(root).toHaveAttribute("data-branch-hidden", "false");
    expect(root).toHaveAttribute("data-no-branch", "false");
    expect(root).toHaveAttribute("data-no-pr", "false");

    expect(
      container.querySelector('[data-probe="branch-total-cost"]')
    ).toHaveTextContent("$27.00");
    expect(container.querySelector('[data-probe="branch-count"]')).toHaveTextContent(
      "6 个分支"
    );
    expect(
      container.querySelector('[data-probe="branch-pr-coverage"]')
    ).toHaveTextContent("PR 关联 55%");

    // 默认 5 个命名分支 + detached + unlabeled；gamma 被折叠。
    const all = rows(container);
    expect(all.map((row) => row.dataset.branchRow)).toEqual([
      "branch:1",
      "branch:2",
      "branch:3",
      "branch:4",
      "branch:5",
      "special:detached",
      "special:unlabeled"
    ]);
    expect(all.map((row) => row.dataset.branchCost)).toEqual([
      "6",
      "6",
      "3",
      "3",
      "3",
      "3",
      "3"
    ]);
    // 会话数不可跨行相加：beta 与 alpha 都包含 S1。
    expect(rowByAttr(container, "branch:1").dataset.branchSessions).toBe("1");
    expect(rowByAttr(container, "branch:2").dataset.branchSessions).toBe("2");
  });

  it("长分支名中段截断，全名只在 title；成本 / 占比 / PR 覆盖按三个分母各自显示", () => {
    const { container } = renderCard();
    const long = rowByAttr(container, "branch:3");

    expect(long.getAttribute("title")).toContain(LONG_BRANCH);
    const name = long.querySelector<HTMLElement>("[class*='branchName']");
    expect(name?.textContent).toContain("…");
    expect(name?.textContent).not.toBe(LONG_BRANCH);
    expect(name?.getAttribute("title")).toBe(LONG_BRANCH);

    const alpha = rowByAttr(container, "branch:1");
    expect(alpha).toHaveTextContent("$6.00");
    expect(alpha).toHaveTextContent("PR 100%");
    expect(alpha.dataset.branchPrCoverage).toBe("100");

    const beta = rowByAttr(container, "branch:2");
    expect(beta).toHaveTextContent("PR 50%");
    expect(beta.dataset.branchPrCoverage).toBe("50");

    const epsilon = rowByAttr(container, "branch:5");
    expect(within(epsilon).getByText("无 PR")).toBeInTheDocument();
    expect(epsilon.dataset.branchPrCoverage).toBe("0");

    const unlabeled = rowByAttr(container, "special:unlabeled");
    expect(within(unlabeled).getByText("未标分支")).toBeInTheDocument();
  });

  it("默认选中最高成本的命名分支，详情给出 PR 部分与「无 PR 的会话」补集", () => {
    const { container } = renderCard();
    expect(rowByAttr(container, "branch:1")).toHaveAttribute(
      "data-branch-selected"
    );
    const branchDetail = detail(container);
    expect(branchDetail).toHaveAttribute("role", "group");
    expect(branchDetail).toHaveAccessibleName("分支详情");
    expect(branchDetail).toHaveTextContent("feat/alpha");
    expect(branchDetail).toHaveTextContent("$6.00");
    expect(branchDetail).toHaveTextContent("2.0M token");
    // PR 金额是「本分支的部分」，不是 PR 总额（397 总额 $12）。
    expect(
      within(branchDetail).getByRole("button", { name: /#397/ })
    ).toHaveTextContent("#397 $6.00 · 100%");
    expect(
      branchDetail.querySelector('[data-probe="branch-detail-nopr"]')
    ).toHaveTextContent("无 PR 的会话 0 次 · $0.00 · 0%");
  });

  it("显示全部 / 只看成本最高的 5 个：行数、脚注与未定价标记", async () => {
    const { container } = renderCard();
    expect(
      container.querySelector(".footnote, [class*='footnote']")
    ).toBeTruthy();

    await userEvent.click(
      container.querySelector('[data-probe="branch-toggle"]') as HTMLElement
    );
    expect(rows(container)).toHaveLength(8);
    const gamma = rowByAttr(container, "branch:6");
    expect(gamma).toHaveTextContent("未定价");
    expect(within(gamma).getByText("†")).toBeInTheDocument();
    // 未定价不能吞成 $0.00。
    expect(gamma).not.toHaveTextContent("$0.00");
    expect(
      container.querySelector('[class*="footnote"]')
    ).toHaveTextContent("1 条记录因模型未定价");

    await userEvent.click(
      container.querySelector('[data-probe="branch-toggle"]') as HTMLElement
    );
    expect(rows(container)).toHaveLength(7);
    expect(
      container.querySelector('[class*="footnote"]')
    ).toHaveTextContent("另有 1 个命名分支未显示");
  });
});

describe("PR 态与键盘", () => {
  it("点详情里的 PR 进入 PR 态：相关行、跨分支拆分与返回", async () => {
    const { container } = renderCard();
    const prButton = container.querySelector<HTMLElement>(
      '[data-probe="branch-detail-pr"]'
    );
    if (!prButton) throw new Error("missing PR button");
    expect(prButton).toHaveTextContent("#397 $6.00 · 100%");

    await userEvent.click(prButton);
    const prDetail = detail(container);
    expect(prDetail).toHaveAccessibleName("PR 详情");
    expect(prDetail).toHaveTextContent("PR #397");
    expect(prDetail).toHaveTextContent("$12.00");
    expect(prDetail).toHaveTextContent("占本项目 44%");
    expect(prDetail).toHaveTextContent("2 次会话");
    expect(prDetail).toHaveTextContent("跨 3 个分支");
    expect(prDetail).toHaveTextContent("日志记录，不判断是否合并");
    expect(prDetail).toHaveTextContent("分支拆分");

    // 一个 PR 跨 alpha / beta / delta 三行，表上直接可见。
    expect(
      container.querySelectorAll("[data-branch-related]")
    ).toHaveLength(3);

    await userEvent.click(
      container.querySelector('[data-probe="branch-pr-back"]') as HTMLElement
    );
    expect(detail(container)).toHaveAccessibleName("分支详情");
    expect(
      container.querySelectorAll("[data-branch-related]")
    ).toHaveLength(0);
  });

  it("PR 态按 Escape 返回分支态", async () => {
    const { container } = renderCard();
    await userEvent.click(
      container.querySelector('[data-probe="branch-detail-pr"]') as HTMLElement
    );
    const back = container.querySelector<HTMLElement>(
      '[data-probe="branch-pr-back"]'
    );
    if (!back) throw new Error("missing back button");
    // 进入 PR 态后焦点在「返回分支」；Escape 从卡片根处理。
    fireEvent.keyDown(back, { key: "Escape" });
    expect(detail(container)).toHaveAccessibleName("分支详情");
  });

  it("列表只有一个 Tab 止点；方向键 / Home / End 移动选中", async () => {
    const { container } = renderCard();
    const list = container.querySelector<HTMLElement>(
      '[data-probe="branch-list"]'
    );
    if (!list) throw new Error("missing list");
    expect(list).toHaveAttribute("tabindex", "0");
    expect(list).toHaveAttribute("aria-activedescendant");

    await userEvent.click(rowByAttr(container, "branch:1"));
    await userEvent.keyboard("{ArrowDown}");
    expect(rowByAttr(container, "branch:2")).toHaveAttribute(
      "data-branch-selected"
    );
    expect(list.getAttribute("aria-activedescendant")).toMatch(
      new RegExp(`${rowByAttr(container, "branch:2").id}$`)
    );

    await userEvent.keyboard("{End}");
    expect(rowByAttr(container, "special:unlabeled")).toHaveAttribute(
      "data-branch-selected"
    );
    await userEvent.keyboard("{Home}");
    expect(rowByAttr(container, "branch:1")).toHaveAttribute(
      "data-branch-selected"
    );
  });
});

describe("隐私开关", () => {
  it("隐藏后所有通道换成别名：可见文字、title、aria-label、详情、data-* 都不含原名", async () => {
    const { container } = renderCard();
    const toggle = container.querySelector<HTMLElement>(
      '[data-probe="branch-privacy-toggle"]'
    );
    if (!toggle) throw new Error("missing privacy toggle");
    expect(toggle).toHaveTextContent("隐藏分支名");

    await userEvent.click(toggle);
    expect(toggle).toHaveTextContent("显示分支名");
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    const root = container.querySelector<HTMLElement>(
      '[data-probe="branch-attribution"]'
    );
    expect(root).toHaveAttribute("data-branch-hidden", "true");
    expect(localStorage.getItem("cca-branch-names-hidden")).toBe("on");

    const html = container.innerHTML;
    for (const name of [
      "feat/alpha",
      "feat/beta",
      LONG_BRANCH,
      "feat/delta",
      "feat/epsilon",
      "feat/gamma"
    ]) {
      expect(html).not.toContain(name);
    }
    expect(html).not.toContain("refs/heads/");

    const first = rowByAttr(container, "branch:1");
    expect(first).toHaveTextContent("分支 1");
    expect(first.getAttribute("title")).not.toContain("feat/alpha");
    expect(first.getAttribute("aria-label")).toContain("分支 1");
    expect(first.getAttribute("aria-label")).not.toContain("feat/alpha");
    expect(first.getAttribute("data-branch-row")).toBe("branch:1");

    // 详情与 PR 拆分同样只出现别名。
    expect(detail(container)).toHaveTextContent("分支 1");
    await userEvent.click(
      container.querySelector('[data-probe="branch-detail-pr"]') as HTMLElement
    );
    expect(detail(container)).toHaveTextContent("分支 1");
    expect(detail(container).textContent).not.toContain("feat/alpha");

    await userEvent.click(
      container.querySelector('[data-probe="branch-privacy-toggle"]') as HTMLElement
    );
    expect(rowByAttr(container, "branch:1")).toHaveTextContent("feat/alpha");
    expect(localStorage.getItem("cca-branch-names-hidden")).toBeNull();
  });

  it("隐私选择跨项目保留（本地设置，不在换项目时重置）", () => {
    const first = renderCard();
    const toggle = first.container.querySelector<HTMLElement>(
      '[data-probe="branch-privacy-toggle"]'
    );
    if (!toggle) throw new Error("missing privacy toggle");
    fireEvent.click(toggle);
    first.unmount();

    const second = renderCard();
    expect(second.container.querySelector('[data-probe="branch-attribution"]')).toHaveAttribute(
      "data-branch-hidden",
      "true"
    );
  });
});

describe("空态与特殊状态", () => {
  it("没有命名分支：特殊行成表、表上给出说明，不造 branch:1", () => {
    const { container } = renderCard([
      session([priced("HEAD"), priced(undefined)], [link(500)])
    ]);
    const root = container.querySelector<HTMLElement>(
      '[data-probe="branch-attribution"]'
    );
    expect(root).toHaveAttribute("data-no-branch", "true");
    expect(root).toHaveAttribute("data-no-pr", "false");
    expect(
      container.querySelector('[data-probe="branch-empty"]')
    ).toHaveTextContent("这个项目的记录都没有命名分支。");
    expect(rows(container).map((row) => row.dataset.branchRow)).toEqual([
      "special:detached",
      "special:unlabeled"
    ]);
    expect(container.querySelector('[data-branch-row="branch:1"]')).toBeNull();
    // 没有命名分支时默认选中第一个特殊行。
    expect(rowByAttr(container, "special:detached")).toHaveAttribute(
      "data-branch-selected"
    );
    expect(container.querySelector('[data-probe="branch-count"]')).toHaveTextContent(
      "0 个分支"
    );
  });

  it("没有 PR：每行写「无 PR」，表头 0%，脚注说明日志里没有；不是空卡", () => {
    const { container } = renderCard([
      session([priced("feat/alpha"), priced("feat/beta")])
    ]);
    const root = container.querySelector<HTMLElement>(
      '[data-probe="branch-attribution"]'
    );
    expect(root).toHaveAttribute("data-no-pr", "true");
    expect(
      container.querySelector('[data-probe="branch-pr-coverage"]')
    ).toHaveTextContent("PR 关联 0%");
    for (const row of rows(container)) {
      expect(within(row).getByText("无 PR")).toBeInTheDocument();
    }
    expect(
      container.querySelector('[class*="footnote"]')
    ).toHaveTextContent("本窗口没有会话记录到 pr-link");
    expect(
      container.querySelector('[data-probe="branch-cost-empty"]')
    ).toBeNull();
  });

  it("既无命名分支也无 PR：两句话同时出现，仍是可读的卡", () => {
    const { container } = renderCard([
      session([priced("HEAD"), priced(undefined)])
    ]);
    const root = container.querySelector<HTMLElement>(
      '[data-probe="branch-attribution"]'
    );
    expect(root).toHaveAttribute("data-no-branch", "true");
    expect(root).toHaveAttribute("data-no-pr", "true");
    expect(rows(container)).toHaveLength(2);
    expect(
      container.querySelector('[class*="footnote"]')
    ).toHaveTextContent("本窗口没有会话记录到 pr-link");
  });

  it("没有 usage：整卡走无成本态，没有表、没有隐私开关，也不写 $0.00", () => {
    const { container } = renderCard([
      session([bare("feat/alpha"), bare("feat/beta")])
    ]);
    expect(
      container.querySelector('[data-probe="branch-cost-empty"]')
    ).toHaveAttribute("data-branch-empty", "no-cost");
    expect(
      container.querySelector('[data-probe="branch-total-cost"]')
    ).toHaveTextContent("成本不可计算");
    expect(
      container.querySelector('[data-probe="branch-privacy-toggle"]')
    ).toBeNull();
    expect(container).toHaveTextContent(
      "1 次会话有记录，但没有 usage 字段。"
    );
    expect(container).not.toHaveTextContent("$0.00");
  });

  it("全部未定价：无成本态的描述说「模型都没有定价」", () => {
    const { container } = renderCard([
      session([unpriced("feat/alpha"), unpriced(undefined)])
    ]);
    expect(
      container.querySelector('[data-probe="branch-cost-empty"]')
    ).toBeInTheDocument();
    expect(container).toHaveTextContent(
      "1 次会话有 usage，但模型都没有定价；成本不可归因。"
    );
  });
});
