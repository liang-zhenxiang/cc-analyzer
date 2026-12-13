import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import type { UsageSessionInput } from "./usageAggregations";
import { CrossTimelinePanel } from "./CrossTimelinePanel";

/**
 * 跨来源时间轴面板：双泳道 / 单泳道降级 / 日期切换 / 悬停读数 / 键盘 / 空态。
 * 数值本身由 `crossTimeline.test.ts` 对账；这里只验渲染与交互口径。
 */

const NOW = new Date(2026, 0, 15, 18, 0).getTime();

function at(dayOffset: number, hour = 12, minute = 0): number {
  return new Date(2026, 0, 15 + dayOffset, hour, minute).getTime();
}

function record(
  id: string,
  timestamp: number,
  reading?: SessionUsage
): SessionRecord {
  return {
    id,
    fullId: id,
    kind: "assistant",
    timestamp,
    durationMs: 0,
    model: "claude-sonnet-4-5-20250929",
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

const BOTH: UsageSessionInput[] = [
  input(
    [
      record("a1", at(0, 9, 0), { inputTokens: 1_000 }),
      record("a2", at(0, 9, 15), { inputTokens: 3_000 }),
      record("a3", at(-1, 10, 0), { inputTokens: 5_000 })
    ],
    "-work-a"
  ),
  input(
    [
      record("c1", at(0, 11, 0), { inputTokens: 2_000 }),
      record("c2", at(0, 11, 20), { inputTokens: 5_000 }),
      record("c3", at(-1, 12, 0), { inputTokens: 7_000 })
    ],
    "-work-codex",
    "codex"
  )
];

const CLAUDE_ONLY: UsageSessionInput[] = [
  input([record("a1", at(0, 9, 0), { inputTokens: 1_000 })], "-work-a")
];

const CODEX_ONLY: UsageSessionInput[] = [
  input([record("c1", at(0, 9, 0), { inputTokens: 1_000 })], "-work-codex", "codex")
];

function renderPanel(inputs: readonly UsageSessionInput[], scanning = false) {
  return render(
    <CrossTimelinePanel inputs={inputs} days={7} now={NOW} scanning={scanning} />
  );
}

describe("CrossTimelinePanel", () => {
  it("双来源：日期带 N 格、两条泳道、常显读数与图例", () => {
    const { container } = renderPanel(BOTH);

    const region = screen.getByRole("region", { name: "跨来源时间轴" });
    expect(region).toBeInTheDocument();
    expect(
      within(region).getByRole("heading", { name: "跨来源时间轴" })
    ).toBeInTheDocument();

    const days = container.querySelectorAll('[data-probe="cross-timeline-day"]');
    expect(days).toHaveLength(7);
    expect(days[6]).toHaveAttribute("aria-selected", "true");

    const chart = container.querySelector(
      '[data-probe="cross-timeline-chart"]'
    ) as SVGSVGElement;
    expect(chart).not.toBeNull();
    expect(chart.getAttribute("aria-label")).toContain("上半泳道 Claude 实色");
    expect(chart.getAttribute("aria-label")).toContain("下半泳道 Codex 斜纹");
    expect(chart.getAttribute("aria-label")).toContain("共用同一刻度");

    // 数据柱：两个来源都有，颜色与形状之外还有可见文字。
    expect(
      container.querySelectorAll('[data-probe="cross-timeline-bar"][data-source="claude"]')
        .length
    ).toBeGreaterThan(0);
    expect(
      container.querySelectorAll('[data-probe="cross-timeline-bar"][data-source="codex"]')
        .length
    ).toBeGreaterThan(0);
    expect(within(region).getByText("Claude · 实色")).toBeInTheDocument();
    expect(within(region).getByText("Codex · 斜纹")).toBeInTheDocument();
    expect(within(region).getByText("10 分钟 / 柱 · 两条泳道共用左侧刻度")).toBeInTheDocument();

    // 常显读数：两个来源各自的名字、token 与会话数。
    const readout = container.querySelector(
      '[data-probe="cross-timeline-readout"]'
    ) as HTMLElement;
    expect(readout).not.toBeNull();
    expect(readout.textContent).toContain("Claude");
    expect(readout.textContent).toContain("Codex");
    expect(readout.textContent).toContain("token");
    expect(readout.textContent).toContain("个会话");
    const sources = container.querySelectorAll(
      '[data-probe="cross-timeline-readout-source"]'
    );
    expect(sources).toHaveLength(2);
    expect(sources[0]).toHaveAttribute("data-source", "claude");
    expect(sources[1]).toHaveAttribute("data-source", "codex");
  });

  it("日期带 aria-label 是完整句：日期、星期、两来源读数、合计", () => {
    const { container } = renderPanel(BOTH);
    const todayCell = container.querySelector(
      '[data-probe="cross-timeline-day"][data-day-index="6"]'
    ) as HTMLElement;
    const label = todayCell.getAttribute("aria-label") ?? "";
    expect(label).toMatch(/^2026-01-15（周四）/);
    expect(label).toContain("Claude 4,000 token、1 个会话");
    expect(label).toContain("Codex 7,000 token、1 个会话");
    expect(label).toContain("合计 11,000 token");
    expect(label).toContain("已选中");
  });

  it("点选日期后读数跟着换；切日会回到那一天的峰值", async () => {
    const user = userEvent.setup();
    const { container } = renderPanel(BOTH);
    const readout = () =>
      container.querySelector('[data-probe="cross-timeline-readout"]') as HTMLElement;

    const days = container.querySelectorAll<HTMLElement>(
      '[data-probe="cross-timeline-day"]'
    );
    // 默认选中今天：峰值是 Codex 11:20 的 5,000。
    expect(days[6]).toHaveAttribute("aria-selected", "true");
    expect(readout().textContent).toContain("11:20–11:30");
    expect(readout().textContent).toContain("5,000");

    // 切到昨天：峰值是 Codex 12:00 的 7,000。
    await user.click(days[5]);
    expect(days[5]).toHaveAttribute("aria-selected", "true");
    expect(days[6]).toHaveAttribute("aria-selected", "false");
    expect(readout().textContent).toContain("1/14");
    expect(readout().textContent).toContain("12:00–12:10");
    expect(readout().textContent).toContain("7,000");

    // 切到没有数据的第一天：如实显示 0，不藏起读数行。
    await user.click(days[0]);
    expect(readout().textContent).toContain("1/9");
    expect(readout().textContent).toContain("0");
  });

  it("悬停桶把该时段的两个来源写进常显读数", () => {
    const { container } = renderPanel(BOTH);
    const readout = () =>
      container.querySelector('[data-probe="cross-timeline-readout"]') as HTMLElement;

    // 09:00–09:10：Claude 1,000、Codex 0。
    const bucket = container.querySelector(
      '[data-probe="cross-timeline-bucket"][data-bucket-index="54"]'
    ) as SVGRectElement;
    expect(bucket).not.toBeNull();
    fireEvent.pointerOver(bucket);

    expect(readout().textContent).toContain("09:00–09:10");
    expect(readout().textContent).toContain("1,000");
    expect(readout().textContent).toContain("所选时段");
    const claude = container.querySelector(
      '[data-probe="cross-timeline-readout-source"][data-source="claude"]'
    ) as HTMLElement;
    expect(claude.textContent).toContain("1,000");
    expect(claude.textContent).toContain("1 个会话");
  });

  it("键盘：Home / End / 左右方向键移动游标，读数随之变化", async () => {
    const user = userEvent.setup();
    const { container } = renderPanel(BOTH);
    const readout = () =>
      container.querySelector('[data-probe="cross-timeline-readout"]') as HTMLElement;
    const chart = screen.getByRole("img", { name: /24 小时 token 时间轴/ });

    chart.focus();
    expect(chart).toHaveFocus();

    await user.keyboard("{Home}");
    expect(readout().textContent).toContain("00:00–00:10");
    expect(readout().textContent).toContain("所选时段");

    await user.keyboard("{ArrowRight}");
    expect(readout().textContent).toContain("00:10–00:20");

    await user.keyboard("{End}");
    expect(readout().textContent).toContain("23:50–24:00");
  });

  it("日期带键盘：左右移动与 Home / End，焦点跟着选中格", async () => {
    const user = userEvent.setup();
    const { container } = renderPanel(BOTH);
    const tabs = () =>
      container.querySelectorAll<HTMLElement>('[data-probe="cross-timeline-day"]');

    // 默认选中今天（最后一格），焦点落在它上面。
    tabs()[6].focus();
    expect(tabs()[6]).toHaveFocus();

    await user.keyboard("{ArrowLeft}");
    expect(tabs()[5]).toHaveAttribute("aria-selected", "true");
    expect(tabs()[5]).toHaveFocus();

    await user.keyboard("{Home}");
    expect(tabs()[0]).toHaveAttribute("aria-selected", "true");
    expect(tabs()[0]).toHaveFocus();

    await user.keyboard("{End}");
    expect(tabs()[6]).toHaveAttribute("aria-selected", "true");
    expect(tabs()[6]).toHaveFocus();
  });

  it("只有 Claude：单泳道 +「暂无可比来源」，图里不出现 Codex 泳道", () => {
    const { container } = renderPanel(CLAUDE_ONLY);

    expect(
      screen.getByText("本窗口只有 Claude 数据，暂无可比来源。")
    ).toBeInTheDocument();
    const chart = container.querySelector(
      '[data-probe="cross-timeline-chart"]'
    ) as SVGSVGElement;
    expect(chart.getAttribute("aria-label")).toContain("只有 Claude 一条泳道");
    expect(chart.textContent).not.toContain("Codex");
    expect(
      container.querySelectorAll('[data-probe="cross-timeline-readout-source"]')
    ).toHaveLength(1);
    expect(container.querySelector('[data-source="codex"]')).toBeNull();
    expect(container.querySelector('[data-probe="cross-timeline-single-note"]')).not.toBeNull();
  });

  it("只有 Codex：单泳道并说明", () => {
    const { container } = renderPanel(CODEX_ONLY);

    expect(
      screen.getByText("本窗口只有 Codex 数据，暂无可比来源。")
    ).toBeInTheDocument();
    const chart = container.querySelector(
      '[data-probe="cross-timeline-chart"]'
    ) as SVGSVGElement;
    expect(chart.getAttribute("aria-label")).toContain("只有 Codex 一条泳道");
    expect(chart.textContent).toContain("Codex");
    expect(chart.textContent).not.toContain("Claude");
    expect(
      container.querySelectorAll('[data-probe="cross-timeline-readout-source"]')
    ).toHaveLength(1);
    expect(
      container.querySelector(
        '[data-probe="cross-timeline-readout-source"][data-source="codex"]'
      )
    ).not.toBeNull();
  });

  it("空态：没有记录与只有对话没有 usage 是两件事", () => {
    const empty = renderPanel([]);
    expect(screen.getByText("所选区间没有会话记录")).toBeInTheDocument();
    expect(empty.container.querySelector('[data-probe="cross-timeline-chart"]')).toBeNull();
    empty.unmount();

    renderPanel([input([record("a1", at(0, 9, 0))], "-work-a")]);
    expect(screen.getByText("所选区间没有 token 读数")).toBeInTheDocument();
    expect(screen.queryByText("所选区间没有会话记录")).toBeNull();
  });

  it("扫描中沿用页面骨架，不画半份时间轴", () => {
    const { container } = renderPanel(BOTH, true);
    expect(
      screen.getByRole("status", { name: "正在读取会话，准备跨来源时间轴" })
    ).toBeInTheDocument();
    expect(container.querySelector('[data-probe="cross-timeline-chart"]')).toBeNull();
    expect(screen.getByRole("region", { name: "跨来源时间轴" })).toBeInTheDocument();
  });
});
