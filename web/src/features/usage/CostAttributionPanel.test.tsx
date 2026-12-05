import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import type { UsageSessionInput } from "./usageAggregations";
import { CostAttributionPanel } from "./CostAttributionPanel";

const SONNET = "claude-sonnet-4-5-20250929";
const UNPRICED = "gpt-5";
const NOW = new Date(2026, 0, 15, 12, 0, 0).getTime();

let seq = 0;
function record(usage: SessionUsage, model: string = SONNET): SessionRecord {
  seq += 1;
  return {
    id: `r-${seq}`,
    fullId: `r-${seq}`,
    kind: "assistant",
    timestamp: NOW + seq,
    durationMs: 0,
    text: "",
    isError: false,
    raw: {},
    model,
    usage
  };
}

function inputOf(label: string, usage: SessionUsage, model: string = SONNET): UsageSessionInput {
  return {
    projectLabel: label,
    records: [record(usage, model)]
  };
}

/** 目标缓存写入偏高；五个同类会话的占比一致。 */
function comparableInputs(): UsageSessionInput[] {
  const target = inputOf("-repo-alpha", {
    inputTokens: 1_000,
    outputTokens: 100,
    cacheCreationTokens: 900,
    cacheReadTokens: 100
  });
  const peers = Array.from({ length: 5 }, () =>
    inputOf("-repo-alpha", {
      inputTokens: 1_000,
      outputTokens: 100,
      cacheCreationTokens: 100,
      cacheReadTokens: 100
    })
  );
  return [target, ...peers];
}

describe("CostAttributionPanel（成本归因）", () => {
  it("渲染四类科目、组中位与最离群项结论", () => {
    const { container } = render(<CostAttributionPanel inputs={comparableInputs()} />);

    const panel = screen.getByRole("region", { name: "成本归因" });
    expect(panel).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "会话" })).toBeInTheDocument();

    // 固定四行：输入 / 输出 / 缓存写入 / 缓存读取。
    const rows = container.querySelectorAll("[data-probe='cost-attribution-row']");
    expect(rows).toHaveLength(4);
    expect(within(panel).getByText("缓存写入")).toBeInTheDocument();
    expect(within(panel).getByText("组中位")).toBeInTheDocument();
    expect(within(panel).getByText("倍数")).toBeInTheDocument();

    // 默认选中成本最高的目标会话；结论点名缓存写入。
    const select = screen.getByRole("combobox", { name: "会话" }) as HTMLSelectElement;
    expect(select.value).toBe("0");
    expect(
      within(panel).getByText(/缓存写入占 .+，是同规模会话中位数 .+ 的 .+ 倍。/)
    ).toBeInTheDocument();
    expect(within(panel).getByText(/5 个可比会话/)).toBeInTheDocument();
  });

  it("样本不足时显示原因，不渲染对照表，也不编造基线", () => {
    const inputs = [
      inputOf("-repo-alpha", { inputTokens: 1_000 }),
      inputOf("-repo-alpha", { inputTokens: 1_000 })
    ];
    const { container } = render(<CostAttributionPanel inputs={inputs} />);

    expect(
      screen.getByText("可比的会话只有 1 个（需要至少 5 个），不做判断。")
    ).toBeInTheDocument();
    expect(container.querySelector("[data-probe='cost-attribution-table']")).toBeNull();
    expect(container.querySelector("[data-probe='cost-attribution-conclusion']")).toBeNull();
  });

  it("切换会话后读数与结论跟着换", async () => {
    const user = userEvent.setup();
    const { container } = render(<CostAttributionPanel inputs={comparableInputs()} />);

    expect(
      screen.getByText(/缓存写入占 .+，是同规模会话中位数 .+ 的 .+ 倍。/)
    ).toBeInTheDocument();

    await user.selectOptions(screen.getByRole("combobox", { name: "会话" }), "1");

    // 同类会话之间四项占比完全相同，倍数全是 1 → 没有离群项。
    expect(
      screen.getByText("四类科目的占比与同类会话中位数接近，没有明显离群项。")
    ).toBeInTheDocument();
    expect(container.querySelector("[data-outlier='true']")).toBeNull();
  });

  it("目标会话算不出金额时说明「没有可定价的调用」", () => {
    render(
      <CostAttributionPanel inputs={[inputOf("-repo-alpha", { inputTokens: 10_000 }, UNPRICED)]} />
    );

    expect(
      screen.getByText("这个会话没有可定价的调用，算不出占比，不做判断。")
    ).toBeInTheDocument();
  });

  it("没有任何会话时渲染空态", () => {
    render(<CostAttributionPanel inputs={[]} />);
    expect(screen.getByText("本窗口还没有可用于归因的会话")).toBeInTheDocument();
  });
});
