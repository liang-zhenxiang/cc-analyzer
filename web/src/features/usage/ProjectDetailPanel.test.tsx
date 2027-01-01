import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionMeta } from "../sessions/metadataCache";
import {
  resetSessionNotesForTest,
  setSessionNote
} from "../sessions/sessionNotes";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import { resetCustomPricingForTest, setCustomPrice } from "./customPricing";
import { ProjectDetailPanel } from "./ProjectDetailPanel";
import {
  resetProjectBudgetsForTest,
  setProjectBudget
} from "./projectBudgets";
import type { UsageSessionInput } from "./usageAggregations";

const NOW = new Date(2026, 0, 15, 18, 0).getTime();
const ALPHA = "-work-alpha";
const BETA = "-work-beta";
const ZETA = "-work-zeta";
const SONNET = "claude-sonnet-4-5-20250929";

const panelCss = readFileSync(
  resolve(process.cwd(), "src/features/usage/ProjectDetailPanel.module.css"),
  "utf8"
).replace(/\/\*[\s\S]*?\*\//g, "");

function at(dayOffset: number, hour = 10, minute = 0): number {
  return new Date(2026, 0, 15 + dayOffset, hour, minute).getTime();
}

function recordOf(
  id: string,
  timestamp: number,
  overrides: Partial<SessionRecord> = {}
): SessionRecord {
  return {
    id,
    fullId: id,
    kind: "assistant",
    timestamp,
    durationMs: 0,
    text: "",
    isError: false,
    raw: {},
    ...overrides
  };
}

function usageOf(input: number, output = 0): SessionUsage {
  return { inputTokens: input, outputTokens: output };
}

function metaOf(path: string, overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    path,
    mtimeMs: NOW,
    sizeBytes: 100,
    projectLabel: ALPHA,
    hasRecords: true,
    ...overrides
  };
}

function inputOf(
  label: string,
  records: SessionRecord[],
  extra: Partial<UsageSessionInput> = {}
): UsageSessionInput {
  return { projectLabel: label, records, ...extra };
}

/** ALPHA：一个 Claude 会话（sonnet 1M = $3）+ 一个 Codex 会话（gpt-5-codex 未定价）。 */
function alphaInputs(): UsageSessionInput[] {
  return [
    inputOf(
      ALPHA,
      [
        recordOf("c-user", at(0, 10, 0), { kind: "user" }),
        recordOf("c-llm", at(0, 10, 1), {
          model: SONNET,
          usage: usageOf(1_000_000)
        })
      ],
      {
        projectPath: "/work/alpha",
        session: metaOf("/sessions/claude-a.jsonl", {
          sessionId: "claude-a",
          customTitle: "重构详情面板"
        })
      }
    ),
    inputOf(
      ALPHA,
      [
        recordOf("x-llm", at(0, 12, 0), {
          model: "gpt-5-codex",
          usage: usageOf(10_000)
        })
      ],
      { source: "codex", sessionPath: "/codex/a.jsonl" }
    )
  ];
}

function betaInputs(): UsageSessionInput[] {
  return [
    inputOf(
      BETA,
      [
        recordOf("b-llm", at(0, 10, 0), {
          model: SONNET,
          usage: usageOf(1_000_000)
        })
      ],
      { projectPath: "/work/beta" }
    )
  ];
}

function zetaInputs(): UsageSessionInput[] {
  return [
    inputOf(
      ZETA,
      [
        recordOf("z-llm", at(0, 10, 0), {
          model: "gpt-5-codex",
          usage: usageOf(10_000)
        })
      ],
      { projectPath: "/work/zeta" }
    )
  ];
}

function renderPanel(
  props: Partial<ComponentProps<typeof ProjectDetailPanel>> = {}
) {
  const onClose = vi.fn();
  const onOpenSession = vi.fn();
  const merged = {
    label: ALPHA,
    inputs: alphaInputs(),
    days: 30,
    now: NOW,
    onClose,
    onOpenSession,
    ...props
  };
  const result = render(<ProjectDetailPanel {...merged} />);
  return { ...result, onClose, onOpenSession, props: merged };
}

function panelRegion(): HTMLElement {
  return screen.getByRole("region", { name: /^项目详情 · / });
}

beforeEach(() => {
  localStorage.clear();
  act(() => {
    resetProjectBudgetsForTest();
    resetCustomPricingForTest();
    resetSessionNotesForTest();
  });
});

afterEach(() => {
  localStorage.clear();
  act(() => {
    resetProjectBudgetsForTest();
    resetCustomPricingForTest();
    resetSessionNotesForTest();
  });
});

describe("ProjectDetailPanel 基础与 KPI", () => {
  it("渲染头部、KPI 与各区块；不渲染路径或编码目录名", () => {
    renderPanel();
    const region = panelRegion();
    expect(region).toHaveAttribute("tabindex", "-1");
    expect(within(region).getByRole("heading", { name: "alpha" })).toBeInTheDocument();
    expect(within(region).getByText("近 30 天 · 项目详情")).toBeInTheDocument();

    const kpi = region.querySelector('[data-probe="detail-kpi"]') as HTMLElement;
    expect(within(kpi).getByText("Tokens")).toBeInTheDocument();
    expect(within(kpi).getByText("1.0M")).toBeInTheDocument();
    expect(within(kpi).getByText("2 个")).toBeInTheDocument();
    expect(within(kpi).getByText("3 条")).toBeInTheDocument();
    expect(within(kpi).getByText("1 天")).toBeInTheDocument();
    expect(within(kpi).getByText("6 小时前")).toBeInTheDocument();

    // 混合定价：成本写「未定价」+「含未定价」，title 列出未定价模型，不印 $0.00。
    const costTile = kpi.querySelector('[data-kpi="cost"]') as HTMLElement;
    expect(within(costTile).getByText("未定价")).toBeInTheDocument();
    expect(within(costTile).getByText("含未定价")).toBeInTheDocument();
    expect(costTile.getAttribute("title")).toContain("未定价模型：gpt-5-codex");
    expect(region.textContent).not.toContain("$0.00");

    // 各区块都在。
    expect(region.querySelector('[data-probe="detail-trend-section"]')).not.toBeNull();
    expect(region.querySelector('[data-probe="detail-models"]')).not.toBeNull();
    expect(region.querySelector('[data-probe="detail-budget"]')).not.toBeNull();
    expect(region.querySelector('[data-probe="detail-sessions"]')).not.toBeNull();
    expect(region.querySelector('[data-probe="detail-tags"]')).not.toBeNull();

    // 隐私：面板 DOM 不含绝对路径 / 编码目录名 / 日志文件名。
    const html = region.innerHTML;
    expect(html).not.toContain("/work/alpha");
    expect(html).not.toContain("-work-alpha");
    expect(html).not.toContain("/sessions/");
    expect(html).not.toContain("/codex/");
    expect(html).not.toContain(".jsonl");
    // 内部 label 也不在可读文本里。
    expect(region.textContent).not.toContain("-work-alpha");
  });

  it("全部未定价：KPI 只写「未定价」不标含未定价；预算全部未定价不写 0%", () => {
    setProjectBudget(ZETA, 10, NOW);
    renderPanel({ label: ZETA, inputs: zetaInputs() });
    const region = panelRegion();
    const costTile = region.querySelector('[data-kpi="cost"]') as HTMLElement;
    expect(within(costTile).getByText("未定价")).toBeInTheDocument();
    expect(within(costTile).queryByText("含未定价")).toBeNull();
    expect(costTile.getAttribute("title")).toContain("gpt-5-codex");
    expect(region.textContent).not.toContain("$0.00");

    const budget = region.querySelector('[data-probe="detail-budget-current"]') as HTMLElement;
    expect(within(budget).getByText("未定价 / $10.00")).toBeInTheDocument();
    expect(within(budget).getByText("未定价，无法计算进度")).toBeInTheDocument();
    expect(within(budget).queryByText("0%")).toBeNull();
    const bar = within(budget).getByRole("progressbar");
    expect(bar).toHaveAttribute("aria-label", "本月预算 $10.00，未定价，无法计算进度");
    expect(bar).toHaveAttribute("aria-valuetext", "未定价，无法计算进度");
    expect(bar.getAttribute("aria-valuenow")).toBeNull();
  });

  it("订阅自定义价：设置后成本与每日趋势立即重算", () => {
    renderPanel();
    expect(panelRegion().querySelector('[data-kpi="cost"]')?.textContent).toContain("未定价");

    act(() => {
      setCustomPrice("gpt-5-codex", {
        input: 1,
        output: 0,
        cacheCreation: 0,
        cacheRead: 0
      });
    });
    const costTile = panelRegion().querySelector('[data-kpi="cost"]') as HTMLElement;
    // sonnet 1M × $3 = $3；gpt-5-codex 10k × $1/M = $0.01 → $3.01。
    expect(within(costTile).getByText("$3.01")).toBeInTheDocument();
    expect(within(costTile).queryByText("未定价")).toBeNull();
  });
});

describe("ProjectDetailPanel 每日趋势与模型", () => {
  it("趋势画 30 根柱、0 值有短桩，带 aria 与 title；模型按 token 降序与共用刻度", () => {
    renderPanel();
    const region = panelRegion();
    const svg = within(region).getByRole("img", { name: /每日 token 趋势/ });
    expect(svg).toHaveAttribute("aria-label", expect.stringContaining("近 30 天"));
    const bars = svg.querySelectorAll<SVGRectElement>('[data-probe="detail-trend-bar"]');
    expect(bars).toHaveLength(30);
    const zeroBars = [...bars].filter((bar) => bar.getAttribute("data-zero") === "true");
    expect(zeroBars).toHaveLength(29);
    // 0 值日仍有 2px 短桩（不是空白）。
    for (const bar of zeroBars) expect(Number(bar.getAttribute("height"))).toBe(2);
    const today = bars[29]!;
    expect(today.getAttribute("data-date")).toBe("2026-01-15");
    expect(today.getAttribute("data-tokens")).toBe("1010000");
    expect(today.getAttribute("data-unknown-cost")).toBe("true");
    expect(today.getAttribute("height")).toBe("122");
    expect(today.parentElement?.querySelector("title")?.textContent).toContain(
      "2026-01-15"
    );
    expect(within(region).getByText("峰值 1.0M token（1/15）")).toBeInTheDocument();
    expect(within(region).getByText("合计 1.0M token")).toBeInTheDocument();
    expect(within(region).getByText("1/15")).toBeInTheDocument();
    expect(within(region).getByText("12/17")).toBeInTheDocument();

    const modelRows = region.querySelectorAll<HTMLElement>('[data-probe="detail-model-row"]');
    expect(modelRows).toHaveLength(2);
    expect(modelRows[0]).toHaveAttribute("data-model", SONNET);
    expect(modelRows[0]).toHaveAttribute("data-priced", "true");
    expect(within(modelRows[0]!).getByText("Sonnet 4.5")).toBeInTheDocument();
    expect(within(modelRows[0]!).getByText("1.0M token")).toBeInTheDocument();
    expect(within(modelRows[0]!).getByText("$3.00")).toBeInTheDocument();
    expect(
      parseFloat(modelRows[0]!.querySelector<HTMLElement>("[style]")?.style.width ?? "0")
    ).toBeCloseTo(99.01, 1);
    expect(modelRows[1]).toHaveAttribute("data-priced", "false");
    expect(within(modelRows[1]!).getByText("gpt-5-codex")).toBeInTheDocument();
    expect(within(modelRows[1]!).getByText("未定价")).toBeInTheDocument();
    expect(within(modelRows[1]!).getByText("1.0%")).toBeInTheDocument();
  });

  it("窗口内没有 token 时趋势给如实空态", () => {
    const inputs = [
      inputOf(ALPHA, [recordOf("only-user", at(0), { kind: "user" })], {
        projectPath: "/work/alpha"
      })
    ];
    renderPanel({ inputs });
    const region = panelRegion();
    expect(
      within(region).getByText("近 30 天没有 token 读数。")
    ).toBeInTheDocument();
    expect(within(region).queryByRole("img", { name: /每日 token 趋势/ })).toBeNull();
    expect(within(region).getByText("窗口内没有 usage 记录。")).toBeInTheDocument();
  });
});

describe("ProjectDetailPanel 预算", () => {
  it("无预算：写「未设预算」与近 6 个月暂无记录，不出现进度条", () => {
    renderPanel();
    const region = panelRegion();
    expect(within(region).getByText("未设预算")).toBeInTheDocument();
    expect(within(region).getByText("近 6 个月暂无预算记录。")).toBeInTheDocument();
    expect(within(region).queryByRole("progressbar")).toBeNull();
    expect(region.textContent).not.toContain("$0.00");
  });

  it("有预算：本月读数与 6 个月历史；超预算用文字 + 斜线，不着红", () => {
    setProjectBudget(BETA, 2, NOW);
    renderPanel({ label: BETA, inputs: betaInputs() });
    const region = panelRegion();
    const current = region.querySelector('[data-probe="detail-budget-current"]') as HTMLElement;
    expect(within(current).getByText("$3.00 / $2.00")).toBeInTheDocument();
    expect(within(current).getByText("150%")).toBeInTheDocument();
    expect(within(current).getByText("超预算 · 超出 $1.00")).toBeInTheDocument();
    const bar = within(current).getByRole("progressbar");
    expect(bar).toHaveAttribute("data-over", "true");
    expect(bar.getAttribute("aria-valuetext")).toContain("150%，超预算");
    expect(
      current.querySelector<HTMLElement>('[data-probe="detail-budget-fill"]')?.style.width
    ).toBe("100%");
    expect(
      current.querySelector('[data-probe="detail-budget-strike"]')
    ).not.toBeNull();

    const rows = region.querySelectorAll<HTMLElement>(
      '[data-probe="detail-budget-history-row"]'
    );
    expect(rows).toHaveLength(6);
    expect([...rows].map((row) => row.getAttribute("data-month"))).toEqual([
      "2026-01",
      "2025-12",
      "2025-11",
      "2025-10",
      "2025-09",
      "2025-08"
    ]);
    const jan = within(rows[0]!);
    expect(jan.getByText("2026-01 · 本月")).toBeInTheDocument();
    expect(jan.getByText("$3.00 / $2.00")).toBeInTheDocument();
    expect(jan.getByText("超预算 · 超出 $1.00")).toBeInTheDocument();
    expect(rows[0]!.querySelector('[data-probe="detail-budget-history-strike"]')).not.toBeNull();
    // 过去月份无预算：写「无预算」+「—」，不印 $0.00。
    const dec = within(rows[1]!);
    expect(dec.getByText("无预算")).toBeInTheDocument();
    expect(dec.getByText("—")).toBeInTheDocument();
    expect(region.textContent).not.toContain("$0.00");
  });

  it("部分未定价的预算标「仅计已定价部分」，金额只算已定价部分", () => {
    setProjectBudget(ALPHA, 10, NOW);
    renderPanel();
    const current = panelRegion().querySelector(
      '[data-probe="detail-budget-current"]'
    ) as HTMLElement;
    expect(within(current).getByText("$3.00 / $10.00")).toBeInTheDocument();
    expect(within(current).getByText("30%")).toBeInTheDocument();
    expect(within(current).getByText("仅计已定价部分")).toBeInTheDocument();
    expect(within(current).getByRole("progressbar").getAttribute("aria-label")).toContain(
      "10,000 token"
    );
  });
});

describe("ProjectDetailPanel 近期会话与标签", () => {
  it("Claude 行可点并回调 onOpenSession；Codex 行静态；标题 / 时间 / 成本如实", async () => {
    const user = userEvent.setup();
    const { onOpenSession } = renderPanel();
    const region = panelRegion();
    const rows = region.querySelectorAll<HTMLElement>('[data-probe="detail-session-row"]');
    expect(rows).toHaveLength(2);

    // 最近活跃倒序：Codex（12:00）在 Claude（10:01）之前。
    expect(rows[0]).toHaveAttribute("data-source", "codex");
    expect(rows[0]!.tagName).toBe("DIV");
    expect(rows[0]).toHaveTextContent("Codex 会话 · gpt-5-codex");
    expect(rows[0]).toHaveTextContent("未定价");
    expect(rows[0]).toHaveTextContent("6 小时前");

    expect(rows[1]).toHaveAttribute("data-source", "claude");
    expect(rows[1]!.tagName).toBe("BUTTON");
    expect(rows[1]).toHaveTextContent("重构详情面板");
    expect(rows[1]).toHaveTextContent("alpha");
    expect(rows[1]).toHaveTextContent("1.0M token");
    expect(rows[1]).toHaveTextContent("$3.00");
    // 可访问名不含路径。
    expect(rows[1]!.getAttribute("aria-label")).not.toContain("/sessions/");

    await user.click(rows[1]!);
    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(onOpenSession.mock.calls[0][0]).toMatchObject({
      path: "/sessions/claude-a.jsonl",
      sessionId: "claude-a"
    });
  });

  it("未传 onOpenSession 时 Claude 行退成静态 div（不造空按钮）", () => {
    renderPanel({ onOpenSession: undefined });
    const rows = panelRegion().querySelectorAll<HTMLElement>(
      '[data-probe="detail-session-row"]'
    );
    for (const row of rows) expect(row.tagName).toBe("DIV");
    expect(panelRegion().querySelector("button[data-probe='detail-session-row']")).toBeNull();
  });

  it("超过 10 个会话时显示「另有 N 个会话」", () => {
    const inputs: UsageSessionInput[] = Array.from({ length: 12 }, (_, index) =>
      inputOf(
        ALPHA,
        [
          recordOf(`s-${index}`, at(0, 0, index), {
            model: SONNET,
            usage: usageOf(1000)
          })
        ],
        {
          sessionPath: `/sessions/s-${index}.jsonl`,
          session: metaOf(`/sessions/s-${index}.jsonl`, {
            sessionId: `s-${index}`,
            customTitle: `会话 ${index}`
          })
        }
      )
    );
    renderPanel({ inputs });
    const region = panelRegion();
    expect(
      region.querySelectorAll('[data-probe="detail-session-row"]')
    ).toHaveLength(10);
    expect(within(region).getByText("另有 2 个会话")).toBeInTheDocument();
    expect(within(region).getByText("共 12 个会话")).toBeInTheDocument();
  });

  it("标签 chips 按会话数降序，备注数如实；无备注标签写「该项目暂无备注与标签」", () => {
    setSessionNote("/sessions/claude-a.jsonl", {
      note: "排查导出",
      tags: ["回归", "重要"]
    });
    setSessionNote("/codex/a.jsonl", { note: "", tags: ["回归"] });
    const first = renderPanel();
    const region = panelRegion();
    expect(within(region).getByText("近 30 天内 2 个会话有备注或标签")).toBeInTheDocument();
    const tagRows = region.querySelectorAll<HTMLElement>('[data-probe="detail-tag-row"]');
    expect([...tagRows].map((row) => row.getAttribute("data-tag"))).toEqual([
      "回归",
      "重要"
    ]);
    expect(within(tagRows[0]!).getByText("2 个会话")).toBeInTheDocument();
    expect(within(tagRows[1]!).getByText("1 个会话")).toBeInTheDocument();
    first.unmount();

    // 只有备注、没有标签：如实显示备注数 + 暂无标签，不谎称「暂无备注与标签」。
    setSessionNote("/codex/a.jsonl", { note: "", tags: [] });
    setSessionNote("/sessions/claude-a.jsonl", { note: "只有备注", tags: [] });
    const second = renderPanel();
    const secondRegion = panelRegion();
    expect(
      within(secondRegion).getByText("近 30 天内 1 个会话有备注或标签")
    ).toBeInTheDocument();
    expect(within(secondRegion).getByText("暂无标签。")).toBeInTheDocument();
    second.unmount();

    // 无备注无标签：写「该项目暂无备注与标签」。
    act(() => resetSessionNotesForTest());
    renderPanel();
    expect(
      within(panelRegion()).getByText("该项目暂无备注与标签。")
    ).toBeInTheDocument();
  });
});

describe("ProjectDetailPanel 空态与收起", () => {
  it("项目在窗口内没有数据时如实显示空态；关闭按钮仍可用", async () => {
    const user = userEvent.setup();
    const { onClose } = renderPanel({ label: "-no-such" });
    const region = panelRegion();
    expect(within(region).getByText("近 30 天里没有该项目的数据。")).toBeInTheDocument();
    await user.click(within(region).getByRole("button", { name: "收起项目详情" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Esc 收起并阻止冒泡（不与 AppShell 的 Esc 抢按键）", () => {
    const { onClose } = renderPanel();
    const windowListener = vi.fn();
    window.addEventListener("keydown", windowListener);
    try {
      fireEvent.keyDown(panelRegion(), { key: "Escape" });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(windowListener).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", windowListener);
    }
  });

  it("打开时聚焦面板本体", () => {
    renderPanel();
    expect(document.activeElement).toBe(panelRegion());
  });
});

describe("ProjectDetailPanel 样式守卫（960 + 130% 单列）", () => {
  it("无硬编码颜色、无 fixed 浮层；容器查询在窄容器塌成单列", () => {
    expect(panelCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(panelCss).not.toMatch(/\brgba?\(/);
    expect(panelCss).not.toContain("position: fixed");
    expect(panelCss).toContain("container-type: inline-size");
    expect(panelCss).toContain("@container (max-width: 960px)");
    expect(panelCss).toContain("grid-template-columns: minmax(0, 1fr)");
    // 图形颜色只走既有图表令牌。
    expect(panelCss).toContain("var(--chart-1)");
    expect(panelCss).toContain("var(--chart-1-soft)");
    // 未定价用 --warning（不着红）。
    expect(panelCss).toContain("color: var(--warning)");
  });
});
