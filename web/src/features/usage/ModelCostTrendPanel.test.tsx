import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import type { UsageSessionInput } from "./usageAggregations";
import { addLocalDays, isoDayOf } from "./usageAggregations";
import { ModelCostTrendPanel, axisLabelsOf } from "./ModelCostTrendPanel";
import { resetCustomPricingForTest, setCustomPrice } from "./customPricing";
import { resetFontScaleForTest } from "../settings/fontScale";

/**
 * 模型成本构成趋势面板：图表几何 / 图例 / 常显读数 / 悬停与键盘 / 未定价
 * 标注 / 空态 / 自定义价重算。数值对账由 `modelCostTrend.test.ts` 负责；这里
 * 验渲染、交互与诚实性文案。
 */

/** 本地 2026-12-31 中午：7 天窗口 = 12/25 → 12/31（跨年末）。 */
const NOW = new Date(2026, 11, 31, 12, 0, 0).getTime();

function at(dayOffset: number, hour = 10): number {
  return new Date(2026, 11, 31 + dayOffset, hour, 0, 0).getTime();
}

const SONNET = "claude-sonnet-4-5-20250929";
const OPUS = "claude-opus-4-1-20250805";
const HAIKU = "claude-haiku-4-5-20251001";
const UNPRICED = "gpt-5";

function usage(partial: Partial<SessionUsage> = {}): SessionUsage {
  return { inputTokens: 0, ...partial };
}

function record(partial: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "r",
    fullId: "r",
    kind: "assistant",
    timestamp: at(0),
    durationMs: 0,
    text: "",
    isError: false,
    raw: null,
    ...partial
  };
}

function input(records: SessionRecord[]): UsageSessionInput {
  return { records, projectLabel: "-repo-trend" };
}

const MIXED: UsageSessionInput[] = [
  input([
    record({ id: "o", timestamp: at(-1), model: OPUS, usage: usage({ inputTokens: 1_000_000 }) }),
    record({ id: "s", timestamp: at(0), model: SONNET, usage: usage({ inputTokens: 1_000_000 }) }),
    record({ id: "h", timestamp: at(-2), model: HAIKU, usage: usage({ inputTokens: 1_000_000 }) }),
    record({ id: "u", timestamp: at(0), model: UNPRICED, usage: usage({ inputTokens: 1_000_000 }) })
  ])
];

function dayRect(container: HTMLElement, dayStart: number): SVGElement {
  const rect = container.querySelector<SVGElement>(
    `[data-probe="model-cost-trend-day"][data-day="${isoDayOf(dayStart)}"]`
  );
  expect(rect, `找不到 ${isoDayOf(dayStart)} 的命中区`).not.toBeNull();
  return rect!;
}

function readoutOf(container: HTMLElement): HTMLElement {
  return container.querySelector('[data-probe="model-cost-trend-readout"]') as HTMLElement;
}

function renderPanel(inputs: readonly UsageSessionInput[], options: { days?: number; scanning?: boolean } = {}) {
  return render(
    <ModelCostTrendPanel
      inputs={inputs}
      days={options.days ?? 7}
      now={NOW}
      scanning={options.scanning ?? false}
    />
  );
}

beforeEach(() => {
  resetCustomPricingForTest();
  resetFontScaleForTest();
});

afterEach(() => {
  resetCustomPricingForTest();
  resetFontScaleForTest();
});

describe("ModelCostTrendPanel", () => {
  it("渲染标题、口径、堆叠面积、图例与未定价单独一行", () => {
    const { container } = renderPanel(MIXED);

    const region = screen.getByRole("region", { name: "模型成本构成趋势" });
    expect(region).toBeInTheDocument();
    expect(
      within(region).getByRole("heading", { name: "模型成本构成趋势" })
    ).toBeInTheDocument();
    expect(within(region).getByText("近 7 天")).toBeInTheDocument();
    expect(
      within(region).getByText("每日 × 模型 · 堆叠高度 = 已定价估算成本 · 斜纹 = 含未定价 token")
    ).toBeInTheDocument();

    const total = container.querySelector('[data-probe="model-cost-trend-total"]');
    expect(total?.textContent).toContain("窗口合计");
    expect(total?.textContent).toContain("$19.00");
    expect(total?.textContent).toContain("未定价");

    const chart = container.querySelector(
      '[data-probe="model-cost-trend-chart"]'
    ) as SVGSVGElement;
    expect(chart).not.toBeNull();
    expect(chart).toHaveAttribute("role", "img");
    expect(chart).toHaveAttribute("tabindex", "0");
    expect(chart).toHaveAttribute("data-days", "7");
    expect(chart).toHaveAttribute("data-models", "4");
    const label = chart.getAttribute("aria-label") ?? "";
    expect(label).toContain("近 7 天每日按模型的估算成本堆叠面积图");
    expect(label).toContain("合计 $19.00");
    expect(label).toContain("定价快照");
    expect(label).toContain("3 个已定价模型");
    expect(label).toContain("另有 1 个未定价模型");
    expect(label).toContain("1.0M token 未计入金额");
    expect(label).toContain("左右方向键查看各日读数");

    // 三个已定价模型各一层面积；未定价模型不画面积。
    const areas = [
      ...container.querySelectorAll<SVGPathElement>('[data-probe="model-cost-trend-area"]')
    ];
    expect(areas.map((area) => area.getAttribute("data-model"))).toEqual([
      OPUS,
      SONNET,
      HAIKU
    ]);
    expect(areas.map((area) => area.getAttribute("data-color-index"))).toEqual([
      "0",
      "1",
      "2"
    ]);
    expect(areas[0]!.getAttribute("style")).toContain("--chart-1-soft");
    expect(areas[1]!.getAttribute("style")).toContain("--chart-2-soft");
    expect(areas[2]!.getAttribute("style")).toContain("--chart-3-soft");
    // 未定价模型没有面积路径。
    expect(
      container.querySelector(
        `[data-probe="model-cost-trend-area"][data-model="${UNPRICED}"]`
      )
    ).toBeNull();

    // 图例：显示名（formatModelId）+ 金额 + 占比；按窗口成本降序。
    const legend = container.querySelector('[data-probe="model-cost-trend-legend"]')!;
    const items = [...legend.querySelectorAll<HTMLElement>('[data-probe="model-cost-trend-legend-item"]')];
    expect(items.map((item) => item.getAttribute("data-model"))).toEqual([
      OPUS,
      SONNET,
      HAIKU
    ]);
    expect(items[0]!.textContent).toContain("Opus 4.1");
    expect(items[0]!.textContent).toContain("$15.00");
    expect(items[0]!.textContent).toContain("78.9%");
    expect(items[1]!.textContent).toContain("Sonnet 4.5");
    expect(items[1]!.textContent).toContain("$3.00");
    expect(items[1]!.textContent).toContain("15.8%");
    expect(items[2]!.textContent).toContain("Haiku 4.5");
    expect(items[2]!.textContent).toContain("$1.00");
    expect(items[2]!.textContent).toContain("5.3%");

    // 未定价模型单独一行，写「未定价 · 不计入金额」，不印 $0.00。
    const unpriced = [...legend.querySelectorAll<HTMLElement>('[data-probe="model-cost-trend-unpriced-model"]')];
    expect(unpriced).toHaveLength(1);
    expect(unpriced[0]!.getAttribute("data-model")).toBe(UNPRICED);
    expect(unpriced[0]!.textContent).toContain("gpt-5");
    expect(unpriced[0]!.textContent).toContain("未定价 · 不计入金额");
    expect(unpriced[0]!.textContent).toContain("1.0M token");

    // 轴下斜纹标记只标在含未定价 token 的那一天。
    const markers = [
      ...container.querySelectorAll<SVGRectElement>(
        '[data-probe="model-cost-trend-unpriced-day"]'
      )
    ];
    expect(markers).toHaveLength(1);
    expect(markers[0]!.getAttribute("data-day")).toBe(isoDayOf(at(0)));

    // 脚注：估算口径与零值不伪造高度；斜纹说明单列在未定价提示里。
    const footnote = container.querySelector('[data-probe="model-cost-trend-footnote"]')!;
    expect(footnote.textContent).toContain("定价快照");
    expect(footnote.textContent).toContain("0 值日不伪造高度");
    const unpricedNote = container.querySelector('[data-probe="model-cost-trend-unpriced-note"]')!;
    expect(unpricedNote.textContent).toContain("斜纹短条");
    expect(unpricedNote.textContent).toContain("不计入金额");

    // 全面板不出现 $0.00。
    expect(container.textContent).not.toContain("$0.00");
  });

  it("默认读数是最新有消耗的一天；悬停切日，移出回到默认", () => {
    const { container } = renderPanel(MIXED);
    const readout = readoutOf(container);
    const today = new Date(2026, 11, 31);
    const weekday = ["日", "一", "二", "三", "四", "五", "六"][today.getDay()];

    // 默认今天：sonnet $3 + 未定价 gpt-5。
    expect(readout).toHaveAttribute("data-cursor", "default");
    expect(readout).toHaveAttribute("data-day", isoDayOf(at(0)));
    expect(readout.textContent).toContain("2026年12月31日");
    expect(readout.textContent).toContain(`周${weekday}`);
    expect(readout.textContent).toContain("今天");
    expect(readout.textContent).toContain("最近有消耗的一天");
    expect(readout.textContent).toContain("当日合计 $3.00（含未定价）");
    const todayModels = [...readout.querySelectorAll<HTMLElement>('[data-probe="model-cost-trend-readout-model"]')];
    expect(todayModels.map((item) => item.getAttribute("data-model"))).toEqual([
      SONNET,
      UNPRICED
    ]);
    expect(todayModels[0]!.textContent).toContain("Sonnet 4.5");
    expect(todayModels[0]!.textContent).toContain("$3.00");
    expect(todayModels[1]!.textContent).toContain("gpt-5");
    expect(todayModels[1]!.textContent).toContain("未定价");
    expect(readout.textContent).toContain("未定价 token：约 1.0M，未计入金额");

    // 悬停昨天（只有 opus）：读数跟着换。
    const yesterday = dayRect(container, at(-1));
    fireEvent.pointerOver(yesterday);
    expect(readout).toHaveAttribute("data-cursor", "selected");
    expect(readout).toHaveAttribute("data-day", isoDayOf(at(-1)));
    expect(readout.textContent).toContain("2026年12月30日");
    expect(readout.textContent).toContain("所选日期");
    expect(readout.textContent).toContain("当日合计 $15.00");
    expect(readout.textContent).not.toContain("含未定价");
    expect(readout.textContent).toContain("Opus 4.1");
    expect(readout.textContent).not.toContain("未定价 token：");
    expect(
      readout.querySelector('[data-probe="model-cost-trend-readout-unpriced"]')
    ).toBeNull();

    // 移出命中区：回到默认日（今天）。
    fireEvent.pointerLeave(yesterday.parentElement!);
    expect(readout).toHaveAttribute("data-cursor", "default");
    expect(readout).toHaveAttribute("data-day", isoDayOf(at(0)));
  });

  it("键盘：整图一个 Tab 停点，←/→ 移动，Home/End 首尾，Esc 清除", async () => {
    const user = userEvent.setup();
    const { container } = renderPanel(MIXED);
    const readout = readoutOf(container);
    const chart = screen.getByRole("img", { name: /模型成本构成趋势/ });

    // 整张图只有一个可聚焦元素（svg）。
    const tabStops = container.querySelectorAll('[tabindex="0"]');
    expect(tabStops).toHaveLength(1);
    chart.focus();
    expect(chart).toHaveFocus();

    await user.keyboard("{Home}");
    expect(readout).toHaveAttribute("data-day", isoDayOf(at(-6)));
    expect(readout.textContent).toContain("2026年12月25日");
    expect(readout.textContent).toContain("当日无消耗");
    expect(readout).toHaveAttribute("data-cursor", "selected");

    await user.keyboard("{ArrowRight}");
    expect(readout).toHaveAttribute("data-day", isoDayOf(at(-5)));

    await user.keyboard("{End}");
    expect(readout).toHaveAttribute("data-day", isoDayOf(at(0)));

    await user.keyboard("{ArrowLeft}");
    expect(readout).toHaveAttribute("data-day", isoDayOf(at(-1)));
    expect(readout.textContent).toContain("当日合计 $15.00");

    await user.keyboard("{Escape}");
    expect(readout).toHaveAttribute("data-cursor", "default");
    expect(readout).toHaveAttribute("data-day", isoDayOf(at(0)));
    expect(readout.textContent).toContain("最近有消耗的一天");
  });

  it("日期轴稀疏标注：首列带年号、末列是今天", () => {
    const { container } = renderPanel(MIXED);
    const chart = container.querySelector('[data-probe="model-cost-trend-chart"]')!;
    const texts = [...chart.querySelectorAll("text")].map((node) => node.textContent ?? "");
    expect(texts).toContain("2026/12/25");
    expect(texts).toContain("12/31");
  });

  it("130% 字号：90 天窗口标签两两间距 ≥ 4 且保留首尾；7/30 天也不贴连", () => {
    const end = new Date(2026, 11, 31).getTime();
    const daysOf = (count: number, last = end) =>
      Array.from({ length: count }, (_, index) =>
        addLocalDays(last, -(count - 1 - index))
      );
    const indicesOf = (labels: ReturnType<typeof axisLabelsOf>) =>
      labels.map((entry) => entry.index);
    const gapsOf = (indices: number[]) =>
      indices.slice(1).map((index, position) => index - indices[position]!);

    // 960px 窗口：绘图区约 880px。
    const ninety = indicesOf(axisLabelsOf(daysOf(90), 1.3, 880 / 90));
    expect(ninety[0]).toBe(0);
    expect(ninety[ninety.length - 1]).toBe(89);
    expect(gapsOf(ninety).every((gap) => gap >= 4)).toBe(true);

    // 跨年（10/5 → 1/2）：月首 12/1 与步长 12/4 不再粘在一起，首尾仍保留。
    const crossYear = indicesOf(
      axisLabelsOf(daysOf(90, new Date(2027, 0, 2).getTime()), 1.3, 880 / 90)
    );
    expect(crossYear[0]).toBe(0);
    expect(crossYear[crossYear.length - 1]).toBe(89);
    expect(gapsOf(crossYear).every((gap) => gap >= 4)).toBe(true);

    const thirty = indicesOf(axisLabelsOf(daysOf(30), 1.3, 880 / 30));
    expect(thirty[0]).toBe(0);
    expect(thirty[thirty.length - 1]).toBe(29);
    expect(gapsOf(thirty).every((gap) => gap >= 2)).toBe(true);

    const seven = indicesOf(axisLabelsOf(daysOf(7), 1.3, 880 / 7));
    expect(seven).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it("130% 字号渲染 90 天：轴标签索引两两间距 ≥ 4，首尾都在", () => {
    resetFontScaleForTest(1.3);
    const { container } = renderPanel(MIXED, { days: 90 });
    const indices = [
      ...container.querySelectorAll<SVGTextElement>(
        '[data-probe="model-cost-trend-axis-label"]'
      )
    ].map((node) => Number(node.getAttribute("data-day-index")));
    expect(indices[0]).toBe(0);
    expect(indices[indices.length - 1]).toBe(89);
    for (let position = 1; position < indices.length; position += 1) {
      expect(indices[position]! - indices[position - 1]!).toBeGreaterThanOrEqual(4);
    }
  });

  it("单模型：只有一层面积，图例占比 100.0%", () => {
    const { container } = renderPanel([
      input([
        record({ id: "s", timestamp: at(0), model: SONNET, usage: usage({ inputTokens: 1_000_000 }) })
      ])
    ]);
    expect(
      container.querySelectorAll('[data-probe="model-cost-trend-area"]')
    ).toHaveLength(1);
    const item = container.querySelector('[data-probe="model-cost-trend-legend-item"]')!;
    expect(item.textContent).toContain("Sonnet 4.5");
    expect(item.textContent).toContain("$3.00");
    expect(item.textContent).toContain("100.0%");
    expect(container.querySelector('[data-probe="model-cost-trend-unpriced-note"]')).toBeNull();
  });

  it("空态：没有记录 / 没有 usage / 全部未定价三件事分开说", () => {
    const empty = renderPanel([]);
    expect(screen.getByText("所选区间没有会话记录")).toBeInTheDocument();
    expect(empty.container.querySelector('[data-probe="model-cost-trend-chart"]')).toBeNull();
    expect(empty.container.querySelector('[data-probe="model-cost-trend-legend"]')).toBeNull();
    expect(
      empty.container.querySelector('[data-probe="model-cost-trend-empty"]')
    ).toHaveAttribute("data-reason", "no-records");
    empty.unmount();

    const noUsage = renderPanel([input([record({ id: "u", kind: "user", timestamp: at(0) })])]);
    expect(screen.getByText("所选区间没有 token 读数")).toBeInTheDocument();
    expect(noUsage.container.querySelector('[data-probe="model-cost-trend-chart"]')).toBeNull();
    expect(
      noUsage.container.querySelector('[data-probe="model-cost-trend-empty"]')
    ).toHaveAttribute("data-reason", "no-tokens");
    noUsage.unmount();

    const allUnpriced = renderPanel([
      input([
        record({ id: "u", timestamp: at(0), model: UNPRICED, usage: usage({ inputTokens: 2_000_000 }) })
      ])
    ]);
    expect(screen.getByText("全部模型未定价，无法计算成本趋势")).toBeInTheDocument();
    expect(allUnpriced.container.querySelector('[data-probe="model-cost-trend-chart"]')).toBeNull();
    const emptyBox = allUnpriced.container.querySelector('[data-probe="model-cost-trend-empty"]')!;
    expect(emptyBox).toHaveAttribute("data-reason", "all-unpriced");
    expect(emptyBox.textContent).toContain("2.0M token");
    expect(emptyBox.textContent).toContain("gpt-5");
    // 不印 $0.00 假零。
    expect(allUnpriced.container.textContent).not.toContain("$0.00");
  });

  it("自定义价改变后立即重算：未定价模型变成已定价并出现在面积与图例里", () => {
    const inputs = [
      input([
        record({ id: "u", timestamp: at(0), model: UNPRICED, usage: usage({ inputTokens: 1_000_000 }) })
      ])
    ];
    const { container } = renderPanel(inputs);
    expect(screen.getByText("全部模型未定价，无法计算成本趋势")).toBeInTheDocument();

    act(() => {
      setCustomPrice(UNPRICED, { input: 4, output: 0, cacheCreation: 0, cacheRead: 0 });
    });

    expect(screen.queryByText("全部模型未定价，无法计算成本趋势")).toBeNull();
    const area = container.querySelector('[data-probe="model-cost-trend-area"]');
    expect(area).not.toBeNull();
    expect(area!.getAttribute("data-model")).toBe(UNPRICED);
    expect(area!.getAttribute("data-cost")).toBe("4");
    const item = container.querySelector('[data-probe="model-cost-trend-legend-item"]')!;
    expect(item.textContent).toContain("gpt-5");
    expect(item.textContent).toContain("$4.00");
    expect(item.textContent).toContain("100.0%");
    expect(container.textContent).not.toContain("$0.00");
  });

  it("扫描中沿用页面骨架，不画半份图表", () => {
    const { container } = renderPanel(MIXED, { scanning: true });
    expect(
      screen.getByRole("status", { name: "正在读取会话，准备模型成本趋势" })
    ).toBeInTheDocument();
    expect(container.querySelector('[data-probe="model-cost-trend-chart"]')).toBeNull();
    expect(screen.getByRole("region", { name: "模型成本构成趋势" })).toBeInTheDocument();
  });

  it("视觉纪律：CSS 无字面量颜色、不借 --cat-*、无过渡动画，焦点环走令牌", () => {
    const css = readFileSync(
      resolve(process.cwd(), "src/features/usage/ModelCostTrendPanel.module.css"),
      "utf8"
    ).replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/--cat-/);
    expect(css).not.toMatch(/\btransition\s*:/);
    expect(css).not.toMatch(/\banimation\s*:/);
    const focusRule = /\.chart:focus-visible\s*\{([^}]*)\}/.exec(css);
    expect(focusRule).not.toBeNull();
    expect(focusRule![1]).toContain("var(--focus-ring-width)");
    expect(focusRule![1]).toContain("var(--focus-ring-offset)");
  });
});
