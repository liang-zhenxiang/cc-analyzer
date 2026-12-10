import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SessionMeta } from "../sessions/metadataCache";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import type { UsageSessionInput } from "./usageAggregations";
import { CostHeatmapPanel } from "./CostHeatmapPanel";

/** 本地 2026-12-09 中午：7 天窗口 = 12/03 → 12/09。 */
const NOW = new Date(2026, 11, 9, 12, 0, 0).getTime();

function at(dayOffset: number, hour = 10): number {
  return new Date(2026, 11, 9 + dayOffset, hour, 0, 0).getTime();
}

const SONNET = "claude-sonnet-4-5-20250929";
const HAIKU = "claude-haiku-4-5-20251001";
const UNPRICED = "gpt-5";

function usage(inputTokens: number): SessionUsage {
  return { inputTokens };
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

function meta(path: string, projectLabel: string, title: string): SessionMeta {
  return {
    path,
    mtimeMs: NOW,
    sizeBytes: 1,
    projectLabel,
    hasRecords: true,
    userPrompt: title
  };
}

function input(
  projectLabel: string,
  records: SessionRecord[],
  options: { path?: string; title?: string } = {}
): UsageSessionInput {
  return {
    projectLabel,
    records,
    ...(options.path
      ? { session: meta(options.path, projectLabel, options.title ?? options.path) }
      : {})
  };
}

function cellOf(container: HTMLElement, project: string, day: string): HTMLElement {
  const cell = container.querySelector<HTMLElement>(
    `[data-probe="cost-heatmap-cell"][data-project="${project}"][data-day="${day}"]`
  );
  expect(cell, `找不到 ${project} / ${day} 的格子`).not.toBeNull();
  return cell!;
}

describe("CostHeatmapPanel", () => {
  it("渲染标题、口径、网格、图例与窗口合计；行序按成本降序", () => {
    const { container } = render(
      <CostHeatmapPanel
        inputs={[
          input("-repo-a", [
            record({ id: "a", model: SONNET, usage: usage(1_000_000) })
          ]),
          input("-repo-b", [
            record({ id: "b", timestamp: at(-1), model: HAIKU, usage: usage(1_000_000) })
          ])
        ]}
        days={7}
        now={NOW}
      />
    );

    expect(screen.getByLabelText("成本热点日历")).toBeInTheDocument();
    expect(screen.getByText("日 × 项目 · 色深 = 估算成本四分位 · 斜纹 = 含未收录定价")).toBeInTheDocument();
    expect(screen.getByText("近 7 天")).toBeInTheDocument();

    expect(container.querySelectorAll('[data-probe="cost-heatmap-row"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-probe="cost-heatmap-cell"]')).toHaveLength(14);

    const rows = [...container.querySelectorAll<HTMLElement>('[data-probe="cost-heatmap-row"]')];
    expect(rows.map((row) => row.getAttribute("data-project"))).toEqual(["-repo-a", "-repo-b"]);

    const total = container.querySelector('[data-probe="cost-heatmap-total"]');
    expect(total?.textContent).toContain("$4.00");
    expect(container.querySelector('[data-probe="cost-heatmap-legend"]')).not.toBeNull();
    expect(
      container.querySelectorAll("[data-probe='cost-heatmap-legend'] [data-legend-kind='level']")
    ).toHaveLength(4);
    expect(
      container.querySelector("[data-probe='cost-heatmap-legend'] [data-legend-kind='empty']")
    ).not.toBeNull();
    expect(
      container.querySelector("[data-probe='cost-heatmap-legend'] [data-legend-kind='unpriced']")
    ).not.toBeNull();
  });

  it("悬停与聚焦都写进常显读数：日期带年、项目、成本、token、会话数", () => {
    const { container } = render(
      <CostHeatmapPanel
        inputs={[
          input("-repo-a", [
            record({ id: "a", model: SONNET, usage: usage(1_000_000) })
          ]),
          input("-repo-b", [
            record({ id: "b", timestamp: at(-1), model: HAIKU, usage: usage(500_000) })
          ])
        ]}
        days={7}
        now={NOW}
      />
    );

    const readout = container.querySelector('[data-probe="cost-heatmap-readout"]')!;
    const cellA = cellOf(container, "-repo-a", "2026-12-09");
    expect(readout.textContent).toContain("2026年12月9日，今天 · repo-a");

    fireEvent.mouseEnter(cellA);
    expect(readout.textContent).toContain("估算成本 $3.00");
    expect(readout.textContent).toContain("1.0M token");
    expect(readout.textContent).toContain("1 个会话");

    fireEvent.mouseLeave(cellA);
    const cellB = cellOf(container, "-repo-b", "2026-12-08");
    fireEvent.focus(cellB);
    expect(readout.textContent).toContain("2026年12月8日 · repo-b");
    expect(readout.textContent).toContain("估算成本 $0.50");
  });

  it("点格子展开当天该项目的会话清单；点行打开会话；再点同一格收起", () => {
    const onOpenSession = vi.fn();
    const session = meta("/repo/a/session.jsonl", "-repo-a", "会话 A");
    const { container } = render(
      <CostHeatmapPanel
        inputs={[
          input(
            "-repo-a",
            [
              record({ id: "a", timestamp: at(0, 9), model: SONNET, usage: usage(1_000_000) }),
              record({ id: "a2", timestamp: at(0, 10), model: SONNET, usage: usage(1_000_000) })
            ],
            { path: session.path, title: "会话 A" }
          )
        ]}
        days={7}
        now={NOW}
        onOpenSession={onOpenSession}
      />
    );

    const cell = cellOf(container, "-repo-a", "2026-12-09");
    fireEvent.click(cell);
    const drill = container.querySelector('[data-probe="cost-heatmap-drill"]');
    expect(drill).not.toBeNull();
    expect(within(drill as HTMLElement).getByText(/2026年12月9日 · repo-a/)).toBeInTheDocument();
    expect(within(drill as HTMLElement).getByText(/1 个会话/)).toBeInTheDocument();
    expect(within(drill as HTMLElement).getByText(/占该格 100\.0%/)).toBeInTheDocument();

    const sessionRow = within(drill as HTMLElement).getByRole("button", {
      name: /打开会话：会话 A/
    });
    fireEvent.click(sessionRow);
    expect(onOpenSession).toHaveBeenCalledWith(session);

    // 再点同一格收起。
    fireEvent.click(cell);
    expect(container.querySelector('[data-probe="cost-heatmap-drill"]')).toBeNull();
  });

  it("展开区 Escape 收起并把焦点还给格子", () => {
    const { container } = render(
      <CostHeatmapPanel
        inputs={[
          input(
            "-repo-a",
            [record({ id: "a", model: SONNET, usage: usage(1_000_000) })],
            { path: "/repo/a/session.jsonl", title: "会话 A" }
          )
        ]}
        days={7}
        now={NOW}
      />
    );

    const cell = cellOf(container, "-repo-a", "2026-12-09");
    fireEvent.click(cell);
    const drill = container.querySelector('[data-probe="cost-heatmap-drill"]')!;
    fireEvent.keyDown(drill, { key: "Escape" });
    expect(container.querySelector('[data-probe="cost-heatmap-drill"]')).toBeNull();
    expect(document.activeElement).toBe(cell);
  });

  it("键盘：整张网格一个 Tab 止点，方向键 / Home / End 移动，Enter 展开、Escape 收起", () => {
    const { container } = render(
      <CostHeatmapPanel
        inputs={[
          input("-repo-a", [
            record({ id: "a", model: SONNET, usage: usage(1_000_000) })
          ]),
          input("-repo-b", [
            record({ id: "b", timestamp: at(-1), model: HAIKU, usage: usage(1_000_000) })
          ])
        ]}
        days={7}
        now={NOW}
      />
    );

    const tabStops = container.querySelectorAll('[data-probe="cost-heatmap-cell"][tabindex="0"]');
    expect(tabStops).toHaveLength(1);
    const active = tabStops[0] as HTMLElement;
    expect(active.getAttribute("data-project")).toBe("-repo-a");
    expect(active.getAttribute("data-day")).toBe("2026-12-09");

    fireEvent.focus(active);
    fireEvent.keyDown(active, { key: "ArrowLeft" });
    expect(document.activeElement?.getAttribute("data-day")).toBe("2026-12-08");

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "End" });
    expect(document.activeElement?.getAttribute("data-day")).toBe("2026-12-09");

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Home" });
    expect(document.activeElement?.getAttribute("data-day")).toBe("2026-12-03");

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "ArrowDown" });
    expect(document.activeElement?.getAttribute("data-project")).toBe("-repo-b");
    expect(document.activeElement?.getAttribute("data-day")).toBe("2026-12-03");

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "ArrowUp" });
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "End" });
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Enter" });
    expect(container.querySelector('[data-probe="cost-heatmap-drill"]')).not.toBeNull();

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
    expect(container.querySelector('[data-probe="cost-heatmap-drill"]')).toBeNull();
  });

  it("未定价：全窗未定价时网格仍画，金额写「未定价」而不是 $0.00", () => {
    const { container } = render(
      <CostHeatmapPanel
        inputs={[
          input("-repo-a", [
            record({ id: "u", model: UNPRICED, usage: usage(1_000_000) })
          ])
        ]}
        days={7}
        now={NOW}
      />
    );

    expect(container.querySelectorAll('[data-probe="cost-heatmap-cell"]')).toHaveLength(7);
    const cell = cellOf(container, "-repo-a", "2026-12-09");
    expect(cell).toHaveAttribute("data-unpriced", "true");
    expect(cell).toHaveAttribute("data-level", "0");
    expect(cell.getAttribute("aria-label")).toContain("未收录定价，成本不可得");
    expect(container.querySelector('[data-probe="cost-heatmap-unpriced-note"]')).not.toBeNull();
    const total = container.querySelector('[data-probe="cost-heatmap-total"]');
    expect(total?.textContent).toContain("未定价");
    expect(total?.textContent).not.toContain("$0.00");
    expect(container.querySelector('[data-probe="cost-heatmap-row"]')?.textContent).not.toContain(
      "$0.00"
    );
  });

  it("部分未定价：有成本的部分照常上档，行合计单独标「未定价」", () => {
    const { container } = render(
      <CostHeatmapPanel
        inputs={[
          input("-repo-a", [
            record({ id: "known", model: SONNET, usage: usage(1_000_000) }),
            record({ id: "unknown", model: UNPRICED, usage: usage(1_000_000) })
          ])
        ]}
        days={7}
        now={NOW}
      />
    );

    const cell = cellOf(container, "-repo-a", "2026-12-09");
    expect(cell).toHaveAttribute("data-unpriced", "true");
    expect(Number(cell.getAttribute("data-level"))).toBeGreaterThan(0);
    expect(cell.getAttribute("aria-label")).toContain("部分 token 未收录定价");
    const row = container.querySelector('[data-probe="cost-heatmap-row"]')!;
    expect(row.textContent).toContain("$3.00");
    expect(row.textContent).toContain("未定价");
  });

  it("空态：无会话 / 有会话但无 token 读数，都不画空网格", () => {
    const { container, rerender } = render(
      <CostHeatmapPanel inputs={[]} days={7} now={NOW} />
    );
    expect(screen.getByText("所选区间没有会话记录")).toBeInTheDocument();
    expect(container.querySelectorAll('[data-probe="cost-heatmap-cell"]')).toHaveLength(0);

    rerender(
      <CostHeatmapPanel
        inputs={[
          input("-repo-a", [
            { ...record({ id: "u", kind: "user" }), text: "只有对话" }
          ])
        ]}
        days={7}
        now={NOW}
      />
    );
    expect(screen.getByText("所选区间没有 token 读数")).toBeInTheDocument();
    expect(container.querySelectorAll('[data-probe="cost-heatmap-cell"]')).toHaveLength(0);
  });

  it("有记录但无 usage 的格子：展开清单不编造「占该格 0.0%」", () => {
    const { container } = render(
      <CostHeatmapPanel
        inputs={[
          input(
            "-repo-a",
            [{ ...record({ id: "u", kind: "user" }), text: "只记笔记" }],
            { path: "/repo/a/u.jsonl", title: "只记笔记" }
          ),
          input("-repo-b", [
            record({ id: "b", model: SONNET, usage: usage(1_000_000) })
          ])
        ]}
        days={7}
        now={NOW}
      />
    );

    const cell = cellOf(container, "-repo-a", "2026-12-09");
    expect(cell).toHaveAttribute("data-tokens", "0");
    fireEvent.click(cell);
    const drill = container.querySelector('[data-probe="cost-heatmap-drill"]')!;
    expect(drill.textContent).toContain("无 token 读数");
    expect(drill.textContent).not.toContain("0.0%");
    expect(drill.textContent).toContain("只记笔记");
  });

  it("扫描中：沿用骨架标记，不画假 0 网格", () => {
    const { container } = render(
      <CostHeatmapPanel inputs={[]} days={7} now={NOW} scanning />
    );
    const status = screen.getByRole("status", { name: "正在读取会话，准备成本网格" });
    expect(status).toHaveAttribute("data-probe-pending");
    expect(container.querySelectorAll('[data-probe="cost-heatmap-cell"]')).toHaveLength(0);
    expect(container.textContent).not.toContain("$0.00");
  });

  it("单行项目 + 单天窗口：一格一行，日期标签带年", () => {
    const { container } = render(
      <CostHeatmapPanel
        inputs={[
          input("-repo-a", [
            record({ id: "a", model: SONNET, usage: usage(1_000_000) })
          ])
        ]}
        days={1}
        now={NOW}
      />
    );

    expect(container.querySelectorAll('[data-probe="cost-heatmap-row"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-probe="cost-heatmap-cell"]')).toHaveLength(1);
    const headers = screen.getAllByRole("columnheader");
    const todayHeader = headers.find((header) =>
      header.getAttribute("aria-label")?.includes("2026年12月9日，今天")
    );
    expect(todayHeader?.textContent).toContain("2026/12/9");
  });

  it("跨年窗口：日期标签在年变化处带年号", () => {
    const newYear = new Date(2027, 0, 3, 12).getTime();
    const day = (offset: number) => new Date(2027, 0, 3 + offset, 10).getTime();
    render(
      <CostHeatmapPanel
        inputs={[
          input("-repo-a", [
            record({ id: "r", timestamp: day(0), model: SONNET, usage: usage(1_000_000) })
          ])
        ]}
        days={7}
        now={newYear}
      />
    );

    const headerText = screen
      .getAllByRole("columnheader")
      .map((header) => header.textContent ?? "")
      .join(" ");
    expect(headerText).toContain("2026/12/28");
    expect(headerText).toContain("2027/1/1");
  });

  it("超过 8 个项目时折成「其他 N 个项目」，构成写进行标签的 title", () => {
    const inputs: UsageSessionInput[] = [];
    for (let index = 1; index <= 10; index += 1) {
      inputs.push(
        input(`-repo-p${index}`, [
          record({
            id: `p${index}`,
            model: SONNET,
            usage: usage(index * 1_000_000)
          })
        ])
      );
    }
    const { container } = render(
      <CostHeatmapPanel inputs={inputs} days={7} now={NOW} />
    );

    const rows = [...container.querySelectorAll<HTMLElement>('[data-probe="cost-heatmap-row"]')];
    expect(rows).toHaveLength(9);
    const other = rows[8]!;
    expect(other).toHaveAttribute("data-other", "true");
    expect(other.textContent).toContain("其他 2 个项目");
    const rowHeader = other.querySelector('[role="rowheader"]');
    expect(rowHeader?.getAttribute("title")).toContain("repo-p2");
    expect(rowHeader?.getAttribute("title")).toContain("repo-p1");
  });
});
