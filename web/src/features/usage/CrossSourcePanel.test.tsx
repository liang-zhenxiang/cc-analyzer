import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import type { UsageSessionInput } from "./usageAggregations";
import { CrossSourcePanel } from "./CrossSourcePanel";
import styles from "./CrossSourcePanel.module.css";

/**
 * 跨来源对比面板：双来源 / 单来源 / 纯 Claude 三条状态分支，以及按天表
 * 的键盘展开。数值本身由 `crossSource.test.ts` 对账，这里只验渲染口径：
 * 来源名可见、成本分开、无「合计」、表格行数 == days。
 */

const NOW = new Date(2026, 0, 15, 18, 0).getTime();

function at(dayOffset: number, hour = 12): number {
  return new Date(2026, 0, 15 + dayOffset, hour).getTime();
}

function record(
  id: string,
  timestamp: number,
  model: string | undefined,
  reading?: SessionUsage
): SessionRecord {
  return {
    id,
    fullId: id,
    kind: "assistant",
    timestamp,
    durationMs: 0,
    model,
    text: "",
    isError: false,
    raw: {},
    ...(reading ? { usage: reading } : {})
  };
}

function input(
  records: SessionRecord[],
  projectLabel: string,
  source?: "claude" | "codex"
): UsageSessionInput {
  return source ? { records, projectLabel, source } : { records, projectLabel };
}

const CLAUDE_ONLY: UsageSessionInput[] = [
  input([record("a1", at(0), "claude-sonnet-4-5-20250929", { inputTokens: 1_000 })], "-work-a")
];

const BOTH: UsageSessionInput[] = [
  input(
    [
      record("a1", at(0), "claude-sonnet-4-5-20250929", { inputTokens: 1_000_000 }),
      record("a2", at(-1), "claude-opus-4-1-20250805", { inputTokens: 500_000 })
    ],
    "-work-a"
  ),
  input(
    [record("c1", at(0), "gpt-5-codex", { inputTokens: 500_000 })],
    "-work-codex",
    "codex"
  )
];

const CODEX_ONLY: UsageSessionInput[] = [
  input(
    [record("c1", at(0), "gpt-5-codex", { inputTokens: 30_000 })],
    "-work-codex",
    "codex"
  )
];

describe("CrossSourcePanel", () => {
  it("renders nothing at all for a Claude-only window", () => {
    const { container } = render(<CrossSourcePanel inputs={CLAUDE_ONLY} days={7} now={NOW} />);
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByLabelText("跨来源对比")).toBeNull();
    expect(screen.queryByText("跨来源对比")).toBeNull();
  });

  it("renders both sides with visible source names and shares summing to 100", () => {
    render(<CrossSourcePanel inputs={BOTH} days={7} now={NOW} />);

    const region = screen.getByLabelText("跨来源对比");
    expect(region).toBeInTheDocument();
    expect(within(region).getByRole("heading", { name: "跨来源对比" })).toBeInTheDocument();

    // 来源名是可见文本，不是只存在于 aria-label。
    const sides = region.querySelectorAll("[data-probe='cross-source-side']");
    expect(sides).toHaveLength(2);
    expect(sides[0].textContent).toContain("Claude");
    expect(sides[1].textContent).toContain("Codex");

    // 份额：1.5M : 0.5M = 75% : 25%，合计 100。
    expect(within(region).getByText("Claude 75%")).toBeInTheDocument();
    expect(within(region).getByText("25% Codex")).toBeInTheDocument();
    expect(within(region).getByText("按 token 占比")).toBeInTheDocument();

    // 成本分开：Claude 有价、Codex 未定价；没有合计金额。
    const costs = region.querySelectorAll("[data-probe='cross-source-cost']");
    expect(costs).toHaveLength(2);
    expect(costs[0]).toHaveAttribute("data-priced", "true");
    expect(costs[0].textContent).toContain("$");
    expect(costs[1]).toHaveAttribute("data-priced", "false");
    expect(costs[1].textContent).toContain("未定价");
    // 「不合计」出现在脚注里（设计稿 §9 的定稿文案），所以这里断言的是
    // **没有「合计」读数**：既没有独立的「合计」文本节点，也没有把两侧
    // 金额合成一个数的元素。字面「合计」二字不等于一个合计数字。
    expect(within(region).queryByText("合计", { exact: true })).toBeNull();
    expect(costs[0].textContent).not.toContain("合计");
    expect(costs[1].textContent).not.toContain("合计");

    // 趋势两行标签常显、共用纵轴。
    expect(within(region).getByText("每日 token")).toBeInTheDocument();
    expect(within(region).getByText("两侧共用纵轴")).toBeInTheDocument();
    const chart = region.querySelector("[data-probe='cross-source-trend']");
    expect(chart?.textContent).toContain("Claude");
    expect(chart?.textContent).toContain("Codex");

    // 模型：份额按本来源计算，未定价模型挂可见标记。
    const modelColumns = region.querySelectorAll("[data-probe='cross-source-models'] > div");
    expect(modelColumns).toHaveLength(2);
    expect(modelColumns[0].textContent).toContain("Claude · 占本来源");
    expect(modelColumns[1].textContent).toContain("Codex · 占本来源");
    expect(modelColumns[1].textContent).toContain("未定价");
  });

  it("renders a single column and a note for a Codex-only window", () => {
    render(<CrossSourcePanel inputs={CODEX_ONLY} days={7} now={NOW} />);

    const region = screen.getByLabelText("跨来源对比");
    expect(within(region).getByText("本窗口只有 Codex 数据，暂无可比来源。")).toBeInTheDocument();

    // 不画 100% 份额条，也不保留空的 Claude 列。
    expect(region.querySelector("[data-probe='cross-source-share']")).toBeNull();
    const sides = region.querySelectorAll("[data-probe='cross-source-side']");
    expect(sides).toHaveLength(1);
    expect(sides[0].textContent).toContain("Codex");
    expect(sides[0].textContent).not.toContain("Claude");

    // 单轨趋势 + 单列模型；按天表也只有 Codex 一列。
    expect(region.querySelector("[data-probe='cross-source-trend']")?.textContent).not.toContain(
      "Claude"
    );
    const table = region.querySelector("table");
    expect(table?.querySelectorAll("thead th")).toHaveLength(2);
  });

  it("expands the day readings table with real rows equal to days", () => {
    render(<CrossSourcePanel inputs={BOTH} days={7} now={NOW} />);

    const details = screen
      .getByLabelText("跨来源对比")
      .querySelector("[data-probe='cross-source-day-table']") as HTMLDetailsElement;
    expect(details).not.toBeNull();
    expect(details.open).toBe(false);

    const summary = details.querySelector("summary") as HTMLElement;
    expect(summary.textContent).toBe("查看按天读数");
    // summary 默认可聚焦（原生 details 语义），Enter/Space 由浏览器展开。
    fireEvent.click(summary);
    expect(details.open).toBe(true);

    const table = within(details).getByRole("table");
    expect(within(table).getByText("按天 token 读数（本地日）")).toBeInTheDocument();
    expect(table.querySelectorAll("tbody tr")).toHaveLength(7);
    // 表头：日期 + 两个来源。
    const headers = within(table).getAllByRole("columnheader");
    expect(headers.map((header) => header.textContent)).toEqual(["日期", "Claude", "Codex"]);
  });

  it("uses the CSS module classes that carry the source palette", () => {
    // 防止令牌类名被误删成字面量十六进制：组件里的柱/份额段都走模块类。
    const { container } = render(<CrossSourcePanel inputs={BOTH} days={7} now={NOW} />);
    // 零值的日子不画柱：夹具只有今天 / 昨天 / 前天有量，柱数因此不等于天数。
    expect(container.querySelectorAll(`.${styles.barClaude}`)).toHaveLength(2);
    expect(container.querySelectorAll(`.${styles.barCodex}`)).toHaveLength(1);
    expect(container.querySelectorAll(`.${styles.shareSegment}`)).toHaveLength(2);
  });
});
