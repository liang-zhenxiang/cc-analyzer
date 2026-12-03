import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { SetupTaxCard } from "./SetupTaxCard";
import type { SetupTax } from "./setupTax";

const css = readFileSync(
  resolve(process.cwd(), "src/features/usage/SetupTaxCard.module.css"),
  "utf8"
).replace(/\/\*[\s\S]*?\*\//g, "");

const SENTINEL_HASH = "shape-hash-sentinel-do-not-render";
const SENTINEL_TEXT = "SYSTEM PROMPT SENTINEL";

function makeTax(overrides: Partial<SetupTax> = {}): SetupTax {
  const base: SetupTax = {
    status: "ok",
    window: { startTs: 0, days: 30 },
    requests: {
      total: 27,
      matched: 25,
      unmatched: 1,
      noHash: 1,
      coverage: 25 / 27,
      distinctShapes: 2,
      allDistinctShapes: 3,
      shapeRecords: 4
    },
    dominant: {
      hash: SENTINEL_HASH,
      requests: 20,
      share: 0.8,
      chars: { ascii: 90000, nonAscii: 0 },
      tokens: { low: 20000, mid: 23000, high: 25800 },
      system: [
        { index: 1, kind: "base", chars: { ascii: 62, nonAscii: 0 }, tokens: { low: 16, mid: 18, high: 20 } },
        { index: 2, kind: "mixed", chars: { ascii: 5938, nonAscii: 0 }, tokens: { low: 1384, mid: 1582, high: 1780 } }
      ],
      groups: [
        {
          id: "system",
          label: "system",
          kind: "system",
          server: null,
          toolCount: 2,
          chars: { ascii: 6000, nonAscii: 0 },
          tokens: { low: 1400, mid: 1600, high: 1800 }
        },
        {
          id: "builtin",
          label: "内置工具",
          kind: "builtin",
          server: null,
          toolCount: 4,
          chars: { ascii: 50000, nonAscii: 0 },
          tokens: { low: 11100, mid: 12500, high: 14300 }
        },
        {
          id: "mcp:pencil",
          label: "MCP · pencil",
          kind: "mcp",
          server: "pencil",
          toolCount: 2,
          chars: { ascii: 17000, nonAscii: 0 },
          tokens: { low: 4000, mid: 4800, high: 5500 }
        },
        {
          id: "mcp:context7",
          label: "MCP · context7",
          kind: "mcp",
          server: "context7",
          toolCount: 2,
          chars: { ascii: 10000, nonAscii: 0 },
          tokens: { low: 3500, mid: 4100, high: 4200 }
        }
      ],
      tools: [
        {
          name: "Bash",
          groupId: "builtin",
          shortName: "Bash",
          chars: { ascii: 1200, nonAscii: 0 },
          tokens: { low: 267, mid: 343, high: 343 },
          calls: 120
        },
        {
          name: "Read",
          groupId: "builtin",
          shortName: "Read",
          chars: { ascii: 900, nonAscii: 0 },
          tokens: { low: 200, mid: 257, high: 257 },
          calls: 60
        },
        {
          name: "Monitor",
          groupId: "builtin",
          shortName: "Monitor",
          chars: { ascii: 9000, nonAscii: 0 },
          tokens: { low: 1700, mid: 2000, high: 2200 },
          calls: 0
        },
        {
          name: "mcp__pencil__get_editor_state",
          groupId: "mcp:pencil",
          shortName: "get_editor_state",
          chars: { ascii: 14000, nonAscii: 0 },
          tokens: { low: 3100, mid: 3600, high: 4000 },
          calls: 0
        },
        {
          name: "mcp__pencil__batch_design",
          groupId: "mcp:pencil",
          shortName: "batch_design",
          chars: { ascii: 3500, nonAscii: 0 },
          tokens: { low: 900, mid: 1200, high: 1500 },
          calls: 0
        },
        {
          name: "mcp__context7__resolve-library-id",
          groupId: "mcp:context7",
          shortName: "resolve-library-id",
          chars: { ascii: 6000, nonAscii: 0 },
          tokens: { low: 1300, mid: 1700, high: 2100 },
          calls: 40
        },
        {
          name: "mcp__context7__query-docs",
          groupId: "mcp:context7",
          shortName: "query-docs",
          chars: { ascii: 4000, nonAscii: 0 },
          tokens: { low: 900, mid: 1000, high: 1100 },
          calls: 0
        }
      ]
    },
    spread: { count: 2, min: 18000, max: 30000 },
    measured: { sessions: 12, medianInput: 30200, minInput: 18000, maxInput: 52000 },
    unused: {
      eligible: true,
      toolCalls: 1240,
      items: [
        {
          id: "server:pencil",
          kind: "mcp-server",
          label: "pencil（MCP）",
          server: "pencil",
          toolCount: 2,
          chars: { ascii: 17000, nonAscii: 0 },
          tokens: { low: 4000, mid: 4800, high: 5500 },
          calls: 0,
          shapes: 2
        },
        {
          id: "tool:Monitor",
          kind: "builtin",
          label: "Monitor",
          server: null,
          toolCount: 1,
          chars: { ascii: 9000, nonAscii: 0 },
          tokens: { low: 1700, mid: 2000, high: 2200 },
          calls: 0,
          shapes: 2
        },
        {
          id: "tool:mcp__context7__query-docs",
          kind: "mcp-tool",
          label: "query-docs",
          server: "context7",
          toolCount: 1,
          chars: { ascii: 4000, nonAscii: 0 },
          tokens: { low: 900, mid: 1000, high: 1100 },
          calls: 0,
          shapes: 2
        },
        {
          id: "tool:ListMcpResourcesTool",
          kind: "builtin",
          label: "ListMcpResourcesTool",
          server: null,
          toolCount: 1,
          chars: { ascii: 2000, nonAscii: 0 },
          tokens: { low: 400, mid: 500, high: 600 },
          calls: 0,
          shapes: 1
        },
        {
          id: "tool:WebFetch",
          kind: "builtin",
          label: "WebFetch",
          server: null,
          toolCount: 1,
          chars: { ascii: 1000, nonAscii: 0 },
          tokens: { low: 200, mid: 250, high: 300 },
          calls: 0,
          shapes: 1
        },
        {
          id: "tool:WebSearch",
          kind: "builtin",
          label: "WebSearch",
          server: null,
          toolCount: 1,
          chars: { ascii: 800, nonAscii: 0 },
          tokens: { low: 160, mid: 200, high: 240 },
          calls: 0,
          shapes: 1
        }
      ],
      hidden: 1
    },
    notes: { unreadableShapes: 0, unusableRequests: 0, shapeConflicts: 0 }
  };

  return {
    ...base,
    ...overrides,
    requests: { ...base.requests, ...overrides.requests },
    dominant: overrides.dominant === undefined ? base.dominant : overrides.dominant,
    measured: { ...base.measured, ...overrides.measured },
    unused: { ...base.unused, ...overrides.unused },
    notes: { ...base.notes, ...overrides.notes }
  };
}

describe("SetupTaxCard", () => {
  it("渲染 region、覆盖率读数与主导句", () => {
    render(<SetupTaxCard tax={makeTax()} />);

    const region = screen.getByRole("region", { name: "请求固定开销" });
    const coverage = region.querySelector('[data-probe="setup-tax-coverage"]')!;
    expect(coverage.textContent).toContain("27");
    expect(coverage.textContent).toContain("覆盖 92.6%");

    expect(region.textContent).toContain("本窗口 2 种形状、27 条请求，25 条（92.6%）关联");
    expect(region.textContent).toContain("未关联的 2 条未计入估算。");
    expect(region.textContent).toContain(
      "其中 1 条有 shapeHash 但缺少记录，1 条没有 shapeHash（旧日志）。"
    );
    expect(region.textContent).toContain("最常见的一种占已关联请求的 80%；下面是它。");
  });

  it("100% 关联时表头写「全部关联」，覆盖率句不列缺口", () => {
    const tax = makeTax({
      requests: {
        total: 25,
        matched: 25,
        unmatched: 0,
        noHash: 0,
        coverage: 1,
        distinctShapes: 2,
        allDistinctShapes: 3,
        shapeRecords: 4
      }
    });
    render(<SetupTaxCard tax={tax} />);

    const region = screen.getByRole("region", { name: "请求固定开销" });
    expect(region.querySelector('[data-probe="setup-tax-coverage"]')!.textContent).toContain(
      "全部关联"
    );
    expect(region.textContent).toContain("全部关联；形状记录按 shapeHash 去重");
    expect(region.textContent).not.toContain("未关联的");
  });

  it("估算：可见「约 + 区间 + 估算」，圆点带字符估算的可访问名", () => {
    render(<SetupTaxCard tax={makeTax()} />);

    const estimate = document.querySelector('[data-probe="setup-tax-estimate"]')!;
    expect(estimate.getAttribute("data-kind")).toBe("estimate");
    expect(estimate.getAttribute("aria-label")).toBe("约 20,000 到 25,800 token，估算");
    expect(estimate.textContent).toContain("约");
    expect(estimate.textContent).toContain("20.0K–25.8K");
    expect(estimate.textContent).toContain("token");
    // 可见的「估算」二字（三通道之一），不是单点 mid。
    expect(estimate.parentElement!.textContent).toContain("估算");
    expect(estimate.textContent).not.toContain("23.0K");

    expect(screen.getByTitle(/数据来源：按字符数估算/)).toBeInTheDocument();
    // 不借「按定价快照估算」的档位文案。
    expect(screen.queryByTitle(/按定价快照估算/)).toBeNull();
  });

  it("实测：单值 + 「实测」，没有约、没有区间、没有圆点", () => {
    render(<SetupTaxCard tax={makeTax()} />);

    const measured = document.querySelector('[data-probe="setup-tax-measured"]')!;
    expect(measured.getAttribute("data-kind")).toBe("measured");
    expect(measured.getAttribute("aria-label")).toBe("30,200 token，实测，中位");
    expect(measured.textContent).toContain("30,200");
    expect(measured.textContent).not.toContain("约");
    expect(measured.textContent).not.toContain("–");
    expect(measured.closest('[data-probe="setup-tax"]')!.textContent).toContain(
      "12 个窗口内开始的会话 · 中位 · 读自日志的 usage"
    );
  });

  it("并列说明常显：包含第一条消息与「不是同一件事的两种精度」", () => {
    render(<SetupTaxCard tax={makeTax()} />);

    const note = document.querySelector('[data-probe="setup-tax-note"]')!;
    expect(note.textContent).toContain("包含它自己的固定部分与第一条消息");
    expect(note.textContent).toContain("不是同一件事的两种精度");
    // 常显正文，不靠 title。
    expect(note.getAttribute("title")).toBeNull();
  });

  it("实测样本不足：右列不印数值，左列照常", () => {
    render(
      <SetupTaxCard tax={makeTax({ measured: { sessions: 3, medianInput: 12000, minInput: 1000, maxInput: 20000 } })} />
    );

    expect(document.querySelector('[data-probe="setup-tax-measured"]')).toBeNull();
    expect(screen.getByText("实测样本不足（3 个会话），不并列。")).toBeInTheDocument();
    expect(document.querySelector('[data-probe="setup-tax-estimate"]')).not.toBeNull();
  });

  it("dominant.share < 50% 时不写「最常见」，写「没有占多数的形状」", () => {
    const tax = makeTax();
    tax.dominant!.share = 0.3;
    render(<SetupTaxCard tax={tax} />);

    expect(screen.getByText(/本窗口没有占多数的形状/)).toBeInTheDocument();
    expect(screen.queryByText(/最常见的一种占已关联请求的/)).toBeNull();
  });

  it("只有一种形状时写「本窗口只有一种请求形状」", () => {
    const tax = makeTax({
      requests: {
        total: 25,
        matched: 25,
        unmatched: 0,
        noHash: 0,
        coverage: 1,
        distinctShapes: 1,
        allDistinctShapes: 1,
        shapeRecords: 1
      }
    });
    render(<SetupTaxCard tax={tax} />);

    expect(screen.getByText("本窗口只有一种请求形状。")).toBeInTheDocument();
  });

  it("来源表：组行、system 子行、data-* 与令牌区间", () => {
    render(<SetupTaxCard tax={makeTax()} />);

    const rows = screen
      .getByRole("region", { name: "请求固定开销" })
      .querySelectorAll("[data-group]");
    expect([...rows].map((row) => row.getAttribute("data-group"))).toEqual([
      "system",
      "builtin",
      "mcp:pencil",
      "mcp:context7"
    ]);

    const blocks = document.querySelectorAll("[data-system-block]");
    expect(blocks).toHaveLength(2);
    expect(blocks[0].getAttribute("data-block-kind")).toBe("base");
    expect(blocks[1].getAttribute("data-block-kind")).toBe("mixed");
    expect(blocks[1].getAttribute("data-tokens-low")).toBe("1384");
    expect(blocks[1].getAttribute("data-tokens-high")).toBe("1780");
    expect(blocks[0].textContent).toContain("块 1 · 基础提示");
    expect(blocks[1].textContent).toContain("块 2 · 混合内容（无法拆分）");

    const systemRow = screen.getByText("system · 2 块").closest("tr")!;
    expect(systemRow.getAttribute("data-tokens-low")).toBe("1400");
    expect(systemRow.getAttribute("data-tokens-high")).toBe("1800");
    // 组行之和 = headline 的 low/high。
    const summed = [...rows].reduce(
      (sum, row) => sum + Number(row.getAttribute("data-tokens-low")),
      0
    );
    expect(summed).toBe(20000);
  });

  it("窄档表头缩短为「体量 / 调用」，完整口径留在 title 与可访问名", () => {
    render(<SetupTaxCard tax={makeTax()} />);

    const section = document.querySelector('[data-probe="setup-tax-unused"]') as HTMLElement;
    // 可见文本只有短表头，完整口径在 sr-only 里（130% 下 150px 列宽放不下长表头）。
    const sizeHeader = within(section).getByRole("columnheader", {
      name: "体量（token / 次携带）"
    });
    expect(sizeHeader.firstChild!.textContent).toBe("体量");
    expect(sizeHeader).toHaveAttribute("title", "体量：携带时的定义大小（token / 次携带）");

    const callHeader = within(section).getByRole("columnheader", { name: "调用（本窗口）" });
    expect(callHeader.firstChild!.textContent).toBe("调用");
    expect(callHeader).toHaveAttribute("title", "本窗口调用次数");

    // 表头缩短后，单位与估算属性必须留在可见文字里。
    expect(section.textContent).toContain("本窗口携带过、0 次调用 · 体量为 token 估算");
  });

  it("零调用清单：前 5 行、三种 kind、0 次、隐藏项与提示行", () => {
    render(<SetupTaxCard tax={makeTax()} />);

    const section = document.querySelector('[data-probe="setup-tax-unused"]')!;
    const rows = section.querySelectorAll("[data-unused-item]");
    expect(rows).toHaveLength(5);
    expect([...rows].map((row) => row.getAttribute("data-unused-kind"))).toEqual([
      "mcp-server",
      "builtin",
      "mcp-tool",
      "builtin",
      "builtin"
    ]);
    expect(rows[0].textContent).toContain("pencil（MCP）");
    expect(rows[0].textContent).toContain("MCP · 2 个工具");
    expect(rows[2].textContent).toContain("MCP · context7");
    expect(rows[3].textContent).toContain("内置");
    // 0 次是事实，不是错误：没有语义色。
    expect(rows[0].textContent).toContain("0");
    expect(rows[0].textContent).toContain("次");
    expect(section.textContent).toContain("另有 1 项未列出");
    expect(section.textContent).toContain("0 次只代表本窗口");
    // 不给合计。
    expect(section.textContent).not.toContain("合计");
  });

  it("零调用样本不足：只写一行，不渲染表", () => {
    render(
      <SetupTaxCard
        tax={makeTax({ unused: { eligible: false, toolCalls: 40, items: [], hidden: 0 } })}
      />
    );

    const section = document.querySelector('[data-probe="setup-tax-unused"]')!;
    expect(section.textContent).toContain(
      "本窗口只有 40 次工具调用，样本不足以判断「装了但没用上」。"
    );
    expect(section.querySelectorAll("[data-unused-item]")).toHaveLength(0);
  });

  it("每一项都调用过：一行事实，不贴「健康」标签", () => {
    render(
      <SetupTaxCard
        tax={makeTax({ unused: { eligible: true, toolCalls: 1240, items: [], hidden: 0 } })}
      />
    );

    const section = document.querySelector('[data-probe="setup-tax-unused"]')!;
    expect(section.textContent).toContain("本窗口携带的每一项工具都至少调用过一次。");
    expect(section.textContent).not.toContain("健康");
  });

  it("形状里没有工具：一行事实", () => {
    const tax = makeTax();
    tax.dominant!.tools = [];
    render(<SetupTaxCard tax={tax} />);

    expect(screen.getByText("本窗口的请求形状里没有工具定义。")).toBeInTheDocument();
  });

  it("四种空态整卡返回 null", () => {
    for (const status of ["no-shape", "no-request", "no-match", "empty-shape"] as const) {
      const { container, unmount } = render(<SetupTaxCard tax={makeTax({ status })} />);
      expect(container).toBeEmptyDOMElement();
      unmount();
    }
  });

  it("全部工具：默认收起，点击展开、Escape 收起且焦点留在按钮", async () => {
    const user = userEvent.setup();
    render(<SetupTaxCard tax={makeTax()} />);

    const toggle = screen.getByRole("button", { name: "全部工具的体量（7）" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveAttribute("aria-controls", "setup-tax-tools");
    const panel = document.getElementById("setup-tax-tools")!;
    expect(panel).not.toBeNull();
    expect(panel.hidden).toBe(true);

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveTextContent("收起工具明细");
    expect(panel.hidden).toBe(false);
    expect(panel.querySelectorAll("[data-tool-row]")).toHaveLength(7);
    // 长名不进可见文本，全名留在 title / aria-label。
    const longRow = panel.querySelector(
      'th[title="mcp__context7__resolve-library-id"]'
    )!.closest("[data-tool-row]")!;
    expect(longRow.textContent).toContain("resolve-library-id");
    expect(longRow.textContent).toContain("MCP · context7");
    // 全部工具表同样把「token + 估算」写进可见表头与脚注。
    expect(panel.textContent).toContain("估算 token");
    expect(panel.textContent).toContain("体量为按字符数估算的 token");

    await user.keyboard("{Escape}");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(panel.hidden).toBe(true);
    expect(toggle).toHaveFocus();
  });

  it("表格行不可聚焦，整卡只有按钮一个 Tab 停点", () => {
    render(<SetupTaxCard tax={makeTax()} />);

    const region = screen.getByRole("region", { name: "请求固定开销" });
    expect(region.querySelectorAll("button")).toHaveLength(1);
    expect(region.querySelectorAll("tr[tabindex], td[tabindex], th[tabindex]")).toHaveLength(0);
  });

  it("脚注：跨度、去重说明与条件拼接的缺口句", () => {
    render(<SetupTaxCard tax={makeTax()} />);

    const region = screen.getByRole("region", { name: "请求固定开销" });
    expect(region.textContent).toContain("其余 1 种形状的固定开销在约 18.0K–30.0K 之间。");
    expect(region.textContent).toContain("全部日志 4 条记录 → 3 种，本窗口请求用到其中 2 种");
    expect(region.textContent).toContain("1 条请求没有对应形状，未计入。");
    expect(region.textContent).toContain("不折算金额、不估算停用后的节省");
  });

  it("跳过的形状 / 请求只在非零时进脚注", () => {
    const tax = makeTax({ notes: { unreadableShapes: 2, unusableRequests: 1, shapeConflicts: 0 } });
    render(<SetupTaxCard tax={tax} />);

    const region = screen.getByRole("region", { name: "请求固定开销" });
    expect(region.textContent).toContain("2 条形状记录无法读取，已跳过。");
    expect(region.textContent).toContain("1 条请求没有有效时间戳，未计入。");
  });

  it("模块 CSS 只用令牌：无十六进制、无语义色、无图表色、无遮罩阴影", () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/--danger|--success|--chart-|--cat-/);
    // --warning 只允许出现在 ProvenanceBadge，不允许出现在本卡模块。
    expect(css).not.toMatch(/--warning/);
    expect(css).not.toMatch(/color-mix|box-shadow|fill-opacity/);
    expect(css).not.toMatch(/\bopacity\s*:/);
    expect(css).not.toMatch(/max-height/);
    expect(css).not.toMatch(/overflow(-y)?\s*:\s*(auto|scroll)/);
  });

  it("不把 shapeHash / 原文写进 DOM", () => {
    const { container } = render(
      <SetupTaxCard tax={makeTax({ notes: { unreadableShapes: 0, unusableRequests: 0, shapeConflicts: 0 } })} />
    );
    expect(container.innerHTML).not.toContain(SENTINEL_HASH);
    expect(container.innerHTML).not.toContain(SENTINEL_TEXT);
    expect(container.innerHTML).not.toContain("requestDigest");
  });
});
