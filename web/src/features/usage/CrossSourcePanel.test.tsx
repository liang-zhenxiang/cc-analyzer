import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import type { UsageSessionInput } from "./usageAggregations";
import { CrossSourcePanel, ProjectComparison } from "./CrossSourcePanel";
import styles from "./CrossSourcePanel.module.css";

const PANEL_CSS = readFileSync(
  resolve(process.cwd(), "src/features/usage/CrossSourcePanel.module.css"),
  "utf8"
);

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
  source?: "claude" | "codex",
  projectPath?: string
): UsageSessionInput {
  const base = source ? { records, projectLabel, source } : { records, projectLabel };
  return projectPath ? { ...base, projectPath } : base;
}

const SONNET = "claude-sonnet-4-5-20250929";
const CODEX = "gpt-5-codex";

/** 按项目对照夹具：shared 两侧都有（Claude 500k / Codex 400k），claude-only 只有 Claude 100k。 */
const PROJECTS: UsageSessionInput[] = [
  input(
    [
      record("s1", at(0), SONNET, { inputTokens: 300_000 }),
      record("s2", at(-1), SONNET, { inputTokens: 200_000 })
    ],
    "-Users-me-shared",
    "claude",
    "/Users/me/shared"
  ),
  input(
    [record("s3", at(0), CODEX, { inputTokens: 400_000 })],
    "-Users-me-shared",
    "codex",
    "/Users/me/shared"
  ),
  input(
    [record("s4", at(0), SONNET, { inputTokens: 100_000 })],
    "-Users-me-claude-only",
    "claude",
    "/Users/me/claude-only"
  )
];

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

describe("CrossSourcePanel 按项目对照（Issue #565）", () => {
  it("renders one row per project with both source sides, token totals and honest costs", () => {
    render(<CrossSourcePanel inputs={PROJECTS} days={7} now={NOW} />);

    const section = screen
      .getByLabelText("跨来源对比")
      .querySelector("[data-probe='cross-source-projects']") as HTMLElement;
    expect(section).not.toBeNull();
    expect(within(section).getByRole("heading", { name: "按项目对照" })).toBeInTheDocument();
    expect(
      within(section).getByText(
        "同一项目下两个来源并排；条宽共用全表最大刻度，不各自归一化；两侧成本分开估算、永不合计；未定价模型标「未定价」。"
      )
    ).toBeInTheDocument();

    const rows = section.querySelectorAll("[data-probe='cross-source-project']");
    expect(rows).toHaveLength(2);

    // 第一行：shared（两侧都有，按 totalTokens 降序在前）。
    expect(rows[0].textContent).toContain("shared");
    expect(rows[0].querySelector("[data-probe='cross-source-project-total']")?.textContent).toBe(
      "两侧合计 900,000 token"
    );
    const sharedSides = rows[0].querySelectorAll("[data-probe='cross-source-project-side']");
    expect(sharedSides).toHaveLength(2);

    expect(sharedSides[0].textContent).toContain("Claude");
    expect(sharedSides[0].querySelector("[data-probe='cross-source-project-tokens']")?.textContent).toBe(
      "500,000 token"
    );
    expect(
      sharedSides[0].querySelector("[data-probe='cross-source-project-sessions']")?.textContent
    ).toBe("1 会话");
    const claudeCost = sharedSides[0].querySelector("[data-probe='cross-source-project-cost']");
    expect(claudeCost?.getAttribute("data-priced")).toBe("true");
    expect(claudeCost?.textContent).toMatch(/^\$/);

    expect(sharedSides[1].textContent).toContain("Codex");
    expect(sharedSides[1].querySelector("[data-probe='cross-source-project-tokens']")?.textContent).toBe(
      "400,000 token"
    );
    const codexCost = sharedSides[1].querySelector("[data-probe='cross-source-project-cost']");
    expect(codexCost?.getAttribute("data-priced")).toBe("false");
    expect(codexCost?.textContent).toBe("未定价");
    expect(codexCost?.getAttribute("title")).toContain(CODEX);

    // 第二行：claude-only，Codex 侧 tokens 为 0 → 成本「—」，不印 $0.00 假零。
    expect(rows[1].textContent).toContain("claude-only");
    const onlySides = rows[1].querySelectorAll("[data-probe='cross-source-project-side']");
    expect(onlySides[0].querySelector("[data-probe='cross-source-project-cost']")?.textContent).toMatch(
      /^\$/
    );
    expect(onlySides[1].querySelector("[data-probe='cross-source-project-tokens']")?.textContent).toBe(
      "0 token"
    );
    expect(onlySides[1].querySelector("[data-probe='cross-source-project-sessions']")?.textContent).toBe(
      "0 会话"
    );
    const zeroCost = onlySides[1].querySelector("[data-probe='cross-source-project-cost']");
    expect(zeroCost?.getAttribute("data-priced")).toBe("none");
    expect(zeroCost?.textContent).toBe("—");
    expect(rows[1].textContent).not.toContain("$0.00");

    // 成本永不合计：区块里没有「合计 $」或 totalUsd 读数。
    expect(section.textContent).not.toMatch(/合计\s*\$/);
    expect(section.querySelector("[data-probe='cross-source-project-total-usd']")).toBeNull();
  });

  it("uses one shared scale across every project side (width = tokens / global max)", () => {
    render(<CrossSourcePanel inputs={PROJECTS} days={7} now={NOW} />);
    const section = screen
      .getByLabelText("跨来源对比")
      .querySelector("[data-probe='cross-source-projects']") as HTMLElement;
    const rows = section.querySelectorAll("[data-probe='cross-source-project']");

    const widths = [...rows].map((row) =>
      [...row.querySelectorAll(`.${styles.projectBar}`)].map((bar) =>
        parseFloat((bar as HTMLElement).style.width)
      )
    );
    // 全表单侧最大值 = 500,000（shared 的 Claude）。
    expect(widths[0]).toEqual([100, 80]);
    expect(widths[1][0]).toBeCloseTo(20, 6);
    expect(widths[1][1]).toBe(0);
  });

  it("shows the display name via formatProjectPath and never renders absolute paths or encoded labels", () => {
    render(<CrossSourcePanel inputs={PROJECTS} days={7} now={NOW} />);
    const region = screen.getByLabelText("跨来源对比");
    const html = region.innerHTML;

    expect(region.textContent).toContain("shared");
    expect(region.textContent).toContain("claude-only");
    expect(region.textContent).not.toContain("/Users/me");
    expect(region.textContent).not.toContain("-Users-me-");
    expect(html).not.toContain("/Users/me");
    expect(html).not.toContain("-Users-me-");
  });

  it("merges the same physical project across sources by projectPath and hides the key", () => {
    const inputs: UsageSessionInput[] = [
      input(
        [record("m1", at(0), SONNET, { inputTokens: 45_000 })],
        "-repo-claude-api",
        "claude",
        "/repo/claude-api"
      ),
      input(
        [record("m2", at(0), CODEX, { inputTokens: 10_000 })],
        "claude-api",
        "codex",
        "/repo/claude-api"
      )
    ];
    render(<CrossSourcePanel inputs={inputs} days={7} now={NOW} />);
    const section = screen
      .getByLabelText("跨来源对比")
      .querySelector("[data-probe='cross-source-projects']") as HTMLElement;

    const rows = section.querySelectorAll("[data-probe='cross-source-project']");
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain("claude-api");
    const sides = rows[0].querySelectorAll("[data-probe='cross-source-project-side']");
    expect(sides).toHaveLength(2);
    expect(sides[0].textContent).toContain("Claude");
    expect(sides[0].textContent).toContain("45,000 token");
    expect(sides[1].textContent).toContain("Codex");
    expect(sides[1].textContent).toContain("10,000 token");
    expect(sides[1].textContent).toContain("未定价");
    expect(rows[0].textContent).toContain("两侧合计 55,000 token");
    // 内部 key（可能是绝对路径）与编码目录名都不渲染。
    expect(section.innerHTML).not.toContain("/repo/claude-api");
    expect(section.innerHTML).not.toContain("-repo-claude-api");
    expect(section.textContent).not.toContain("projectKey");
  });

  it("renders an empty projectLabel bucket as 未归属项目", () => {
    const inputs: UsageSessionInput[] = [
      input([record("u1", at(0), SONNET, { inputTokens: 1_000 })], ""),
      input([record("u2", at(0), CODEX, { inputTokens: 500 })], "", "codex")
    ];
    render(<CrossSourcePanel inputs={inputs} days={7} now={NOW} />);
    const section = screen
      .getByLabelText("跨来源对比")
      .querySelector("[data-probe='cross-source-projects']") as HTMLElement;
    expect(section.querySelector("[data-probe='cross-source-project']")?.textContent).toContain(
      "未归属项目"
    );
  });

  it("caps visible rows at 8 and summarizes the rest without adding a tab stop", () => {
    const inputs: UsageSessionInput[] = [];
    for (let index = 0; index < 10; index += 1) {
      const label = `-Users-me-p${String(index).padStart(2, "0")}`;
      inputs.push(
        input(
          [record(`a${index}`, at(0), SONNET, { inputTokens: 10_000 - index * 100 })],
          label,
          "claude",
          `/Users/me/p${String(index).padStart(2, "0")}`
        )
      );
    }
    // 让 comparison 非 null：给第一个项目补一条 Codex 用量。
    inputs.push(
      input(
        [record("c0", at(0), CODEX, { inputTokens: 50 })],
        "-Users-me-p00",
        "codex",
        "/Users/me/p00"
      )
    );
    render(<CrossSourcePanel inputs={inputs} days={7} now={NOW} />);

    const section = screen
      .getByLabelText("跨来源对比")
      .querySelector("[data-probe='cross-source-projects']") as HTMLElement;
    expect(section.querySelectorAll("[data-probe='cross-source-project']")).toHaveLength(8);

    const more = section.querySelector("[data-probe='cross-source-projects-more']") as HTMLElement;
    expect(more).not.toBeNull();
    // p08 + p09 的 token：9,200 + 9,100 = 18,300。
    expect(more.textContent).toBe("另有 2 个项目（共 18,300 token）");
    expect(more.getAttribute("title")).toContain("p08");
    expect(more.getAttribute("title")).toContain("p09");
    // 折叠说明是纯文本，不是按钮 / details：不新增键盘停点。
    expect(section.querySelector("button, details, summary")).toBeNull();
  });

  it("renders nothing when there are no project rows", () => {
    const { container } = render(<ProjectComparison projects={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("keeps project styles on tokens with ellipsis / wrap guards for long names and narrow viewports", () => {
    // 不硬编码颜色：去掉注释（里面有 Issue #编号）后只用 --chart-* 令牌。
    const css = PANEL_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).toMatch(/\.projectBar\[data-source="claude"\][^{]*\{[^}]*var\(--chart-1\)/);
    expect(css).toMatch(
      /\.projectBar\[data-source="codex"\][^{]*\{[^}]*var\(--chart-2\)[\s\S]*?var\(--chart-2-soft\)/
    );

    // 长项目名省略号 + 可收缩；行内换行，960 + 130% 不横向溢出。
    const nameBlock = /\.projectName\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(nameBlock).toContain("text-overflow: ellipsis");
    expect(nameBlock).toContain("min-width: 0");
    // 三列固定（标签 / 轨道 / 定宽读数）：所有行轨道等长，共用刻度不被读数宽度带偏。
    const sideBlock = /\.projectSide\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(sideBlock).toContain("grid-template-columns: 4.5em minmax(0, 1fr) 17em");
    expect(sideBlock).toContain("min-width: 0");
    // 窄容器（<=720px）读数落到下一行，仍然不横向溢出。
    const containerBlock = /@container \(max-width: 720px\) \{([\s\S]*)\}\s*$/.exec(css)?.[1] ?? "";
    expect(containerBlock).toContain(".projectReadout");
    expect(containerBlock).toContain("grid-column: 1 / -1");
    expect(css).toMatch(/@container \(max-width: 720px\)/);
  });
});
