import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import { ProjectCardsPanel } from "./ProjectCardsPanel";
import {
  PROJECT_BUDGETS_STORAGE_KEY,
  resetProjectBudgetsForTest,
  setProjectBudget
} from "./projectBudgets";
import { resetCustomPricingForTest, setCustomPrice } from "./customPricing";
import type { UsageSessionInput } from "./usageAggregations";

/**
 * F6 项目卡片：每张卡一段读数 + 一条 14 天走势。断言的是卡片上真正写出来的
 * 数字与文案（token、成本、会话/消息、相对时间），不是「渲染了 3 个 div」。
 */

const NOW = new Date(2026, 0, 15, 18, 0).getTime();
const ALPHA = "-work-alpha";
const BETA = "-work-beta";
const ZETA = "-work-zeta";

function at(dayOffset: number, hour = 10): number {
  return new Date(2026, 0, 15 + dayOffset, hour).getTime();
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

function inputOf(label: string, records: SessionRecord[], projectPath?: string): UsageSessionInput {
  const input: UsageSessionInput = { projectLabel: label, records };
  if (projectPath) input.projectPath = projectPath;
  return input;
}

function inputs(): UsageSessionInput[] {
  return [
    inputOf(
      ALPHA,
      [
        recordOf("a-user", at(0), { kind: "user" }),
        recordOf("a-llm", at(0) + 600_000, {
          model: "claude-sonnet-4-5-20250929",
          usage: usageOf(1_000_000, 100_000)
        })
      ],
      "/work/alpha"
    ),
    inputOf(
      BETA,
      [
        recordOf("b-llm", at(0), {
          model: "claude-sonnet-4-5-20250929",
          usage: usageOf(300_000)
        })
      ],
      "/work/beta"
    ),
    inputOf(ZETA, [
      recordOf("z-llm", at(0), { model: "gemini-3-pro", usage: usageOf(10_000) })
    ])
  ];
}

/** 卡可能是 `<button>`（传了 onOpenProject）或静态 `<article>`；两种容器
    都带同一份 aria-label，按它取卡，不把角色写死。 */
function cardOf(name: string): HTMLElement {
  return screen.getByLabelText(new RegExp(`^${name}：`));
}

beforeEach(() => {
  localStorage.clear();
  act(() => {
    resetProjectBudgetsForTest();
    resetCustomPricingForTest();
  });
});

afterEach(() => {
  localStorage.clear();
  act(() => {
    resetProjectBudgetsForTest();
    resetCustomPricingForTest();
  });
});

describe("ProjectCardsPanel", () => {
  it("renders one card per project with the exact readings", () => {
    render(<ProjectCardsPanel inputs={inputs()} days={30} now={NOW} />);
    expect(screen.getByRole("region", { name: "项目卡片" })).toBeInTheDocument();
    expect(document.querySelectorAll('[data-probe="card-item"]')).toHaveLength(3);

    const alpha = within(cardOf("alpha"));
    expect(alpha.getByText("alpha")).toBeInTheDocument();
    expect(alpha.getByText("1.1M")).toBeInTheDocument();
    // 单位与同屏其它读数的写法一致：完整写 token，不用缩写 tok（Issue #348）。
    expect(alpha.getByText("token")).toBeInTheDocument();
    expect(alpha.queryByText("tok")).toBeNull();
    expect(alpha.getByText("$4.50")).toBeInTheDocument();
    expect(alpha.getByText("1 个会话 · 2 条消息")).toBeInTheDocument();
    expect(alpha.getByText("最近活跃 7 小时前")).toBeInTheDocument();

    const beta = within(cardOf("beta"));
    expect(beta.getByText("300,000")).toBeInTheDocument();
    expect(beta.getByText("$0.90")).toBeInTheDocument();
    expect(beta.getByText("1 个会话 · 1 条消息")).toBeInTheDocument();
  });

  it("writes 定价未知 instead of a fake $0.00 for an unpriced model", () => {
    render(<ProjectCardsPanel inputs={inputs()} days={30} now={NOW} />);
    const zeta = within(cardOf("work-zeta"));
    expect(zeta.getByText("定价未知")).toBeInTheDocument();
    expect(zeta.queryByText("$0.00")).not.toBeInTheDocument();
  });

  it("draws a 14-point sparkline per card", () => {
    render(<ProjectCardsPanel inputs={inputs()} days={30} now={NOW} />);
    const alpha = cardOf("alpha");
    const polyline = alpha.querySelector("polyline");
    expect(polyline).not.toBeNull();
    expect(polyline?.getAttribute("points")?.split(" ")).toHaveLength(14);
    expect(alpha.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("renders static containers instead of dead buttons when no opener is provided", () => {
    render(<ProjectCardsPanel inputs={inputs()} days={30} now={NOW} />);

    // 唯一调用方没有传 onOpenProject：卡片不能以按钮语义出现，
    // 否则用户会点一次「什么都没发生」（评审 P1-4）。
    expect(screen.queryByRole("button", { name: /^alpha：/ })).toBeNull();
    const alpha = cardOf("alpha");
    expect(alpha.tagName).toBe("ARTICLE");
    expect(alpha).toHaveAttribute("data-interactive", "false");
    expect(alpha).not.toHaveAttribute("title");
    // 读数与走势不受容器变化影响。
    expect(alpha.querySelector("polyline")).not.toBeNull();
  });

  it("calls back with the encoded label and explains that the view does not exist yet", async () => {
    const user = userEvent.setup();
    const onOpenProject = vi.fn();
    render(
      <ProjectCardsPanel
        inputs={inputs()}
        days={30}
        onOpenProject={onOpenProject}
        now={NOW}
      />
    );
    const alpha = cardOf("alpha");
    expect(alpha.tagName).toBe("BUTTON");
    expect(alpha).toHaveAttribute("data-interactive", "true");
    expect(alpha).toHaveAttribute("title", "项目筛选视图将在后续版本提供");
    await user.click(alpha);
    expect(onOpenProject).toHaveBeenCalledWith(ALPHA);
  });

  it("limits the number of cards", () => {
    render(<ProjectCardsPanel inputs={inputs()} days={30} limit={1} now={NOW} />);
    expect(document.querySelectorAll('[data-probe="card-item"]')).toHaveLength(1);
    expect(cardOf("alpha")).toBeInTheDocument();
  });

  it("states an empty range in one line", () => {
    render(<ProjectCardsPanel inputs={[]} days={30} now={NOW} />);
    expect(screen.getByText("近 30 天里还没有可展示的项目。")).toBeInTheDocument();
    expect(document.querySelector('[data-probe="cards-root"]')).not.toBeInTheDocument();
  });
});

/**
 * G8 项目季节：卡内 6px 比例条 + 一句话。断言五件事——段宽按占比、
 * 有数据段同一色阶、四季占比文字与空季补注、单季不画条只留文字、
 * aria-label 全量读数、无 token 卡整块不渲染。
 */
describe("ProjectCardsPanel 季节条（G8）", () => {
  /** 记录落在指定年/月（本地时区），带 usage。 */
  function seasonRecord(id: string, year: number, month: number, tokens: number): SessionRecord {
    return recordOf(id, new Date(year, month - 1, 15, 10).getTime(), {
      usage: usageOf(tokens)
    });
  }

  function seasonInputs(): UsageSessionInput[] {
    return [
      // alpha：Q1 100+100 + Q2 400 + Q4 100（跨 2025/2026 两年——2025-Q1 与
      // 2026-Q1 合并成同一段）→ 700 总量，Q1 29%、Q2 57%、Q4 14%。
      inputOf(
        ALPHA,
        [
          seasonRecord("a-q1-old", 2025, 2, 100),
          seasonRecord("a-q1-new", 2026, 1, 100),
          seasonRecord("a-q2", 2026, 5, 400),
          seasonRecord("a-q4", 2026, 11, 100)
        ],
        "/work/alpha"
      ),
      // zeta：只有一条无 usage 的记录 → total 0 → 整块不渲染（卡本身仍在）。
      inputOf(ZETA, [recordOf("z-none", at(0), { kind: "user" })])
    ];
  }

  it("至少两季有数据：条按占比渲染，段宽与四季占比一致", () => {
    render(<ProjectCardsPanel inputs={seasonInputs()} days={400} now={NOW} />);

    const alpha = cardOf("alpha");
    const bar = alpha.querySelector('[data-probe="card-season"]');
    expect(bar).not.toBeNull();
    expect(bar).toHaveAttribute("data-quarters", "4");
    expect(bar?.getAttribute("aria-hidden")).toBe("true");

    // 0 份季不渲染段（0 宽段只会制造假缝）：Q1/Q2/Q4 三段。
    const segs = bar?.querySelectorAll("span[data-q]");
    expect(segs).toHaveLength(3);
    expect([...segs!].map((seg) => seg.getAttribute("data-q"))).toEqual(["1", "2", "4"]);
    // 段宽 = round(share×100)：29 / 57 / 14。
    expect([...segs!].map((seg) => seg.getAttribute("style"))).toEqual([
      "flex-grow: 29;",
      "flex-grow: 57;",
      "flex-grow: 14;"
    ]);

    // 有数据的段同一色阶：季度是时间序号，不是类别。CSS module 类名是
    // 构建期哈希，断言三段用同一个类即「没有按 Q 换色」。
    expect(new Set([...segs!].map((seg) => seg.className)).size).toBe(1);

    // 文字：四季占比全量可见，不只最重季；空季写「无记录」。
    expect(
      within(alpha).getByText("Q1 29% · Q2 57% · Q3 无记录 · Q4 14%")
    ).toBeInTheDocument();
  });

  it("四季都有数据：data-quarters=4，四段都渲染且 flexGrow 与占比一致", () => {
    const inputs = [
      inputOf(
        ALPHA,
        [
          seasonRecord("four-q1", 2026, 2, 100),
          seasonRecord("four-q2", 2026, 5, 200),
          seasonRecord("four-q3", 2026, 8, 300),
          seasonRecord("four-q4", 2026, 11, 400)
        ],
        "/work/alpha"
      )
    ];
    render(<ProjectCardsPanel inputs={inputs} days={400} now={NOW} />);

    const alpha = cardOf("alpha");
    const bar = alpha.querySelector('[data-probe="card-season"]');
    expect(bar).toHaveAttribute("data-quarters", "4");
    const segs = bar!.querySelectorAll("span[data-q]");
    expect([...segs].map((seg) => seg.getAttribute("data-q"))).toEqual(["1", "2", "3", "4"]);
    // 100/200/300/400 → 10% / 20% / 30% / 40%。
    expect([...segs].map((seg) => seg.getAttribute("style"))).toEqual([
      "flex-grow: 10;",
      "flex-grow: 20;",
      "flex-grow: 30;",
      "flex-grow: 40;"
    ]);
    expect(within(alpha).getByText("Q1 10% · Q2 20% · Q3 30% · Q4 40%")).toBeInTheDocument();
  });

  it("aria-label 末尾带全量季节读数（颜色与形状不是唯一编码）", () => {
    render(<ProjectCardsPanel inputs={seasonInputs()} days={400} now={NOW} />);

    const alpha = cardOf("alpha");
    // 全量读数按 700 总量四舍五入：Q1 200/700=29%、Q2 400/700=57%、
    // Q3 0%、Q4 100/700=14%（token 计数按 records 的 usage 四计数之和）。
    expect(alpha.getAttribute("aria-label")).toMatch(/，季节性：Q1 29%、Q2 57%、Q3 0%、Q4 14%$/);
  });

  it("无 token 的卡整块不渲染季节条（卡本身仍在）", () => {
    render(<ProjectCardsPanel inputs={seasonInputs()} days={400} now={NOW} />);

    const zeta = cardOf("work-zeta");
    expect(within(zeta).queryByTestId("card-season")).toBeNull();
    expect(zeta.querySelector('[data-probe="card-season"]')).toBeNull();
    expect(zeta.querySelector('[data-probe="card-season-text"]')).toBeNull();
    // 无季节的卡 aria-label 不带季节尾巴。
    expect(zeta.getAttribute("aria-label")).not.toContain("季节性");
  });

  it("单季 100%：不画条（避免读成 25%），只留四季文字", () => {
    const inputs = [
      inputOf(BETA, [seasonRecord("b-q1", 2026, 1, 300), seasonRecord("b-q1b", 2026, 3, 100)], "/work/beta")
    ];
    render(<ProjectCardsPanel inputs={inputs} days={90} now={NOW} />);

    const beta = cardOf("beta");
    // 条只表达比例；只有一季有数据时任何画法都会撒谎（一条横线像分隔线，
    // 四段等宽又像 25%）。整条不渲染，文字照旧给全量读数。
    expect(beta.querySelector('[data-probe="card-season"]')).toBeNull();
    expect(beta.querySelectorAll("span[data-q]")).toHaveLength(0);
    expect(
      within(beta).getByText("Q1 100% · Q2 无记录 · Q3 无记录 · Q4 无记录")
    ).toBeInTheDocument();
  });
});

/**
 * 项目月度预算（Issue #503）：卡内进度 / 未定价 / 超预算穿线 / 就地编辑与键盘。
 */
describe("ProjectCardsPanel 项目预算（Issue #503）", () => {
  it("设了预算的卡片显示本月进度、金额与百分比；未设预算的卡片只给入口", () => {
    setProjectBudget(ALPHA, 10);
    render(<ProjectCardsPanel inputs={inputs()} days={30} now={NOW} />);

    const alpha = within(cardOf("alpha"));
    expect(alpha.getByText("本月预算")).toBeInTheDocument();
    expect(alpha.getByText("$4.50 / $10.00")).toBeInTheDocument();
    expect(alpha.getByText("45%")).toBeInTheDocument();
    expect(alpha.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "45");
    expect(alpha.getByRole("progressbar").getAttribute("aria-label")).toContain(
      "本月预算 $10.00，已花 $4.50，45%"
    );
    const fill = alpha.getByRole("progressbar").querySelector(
      '[data-probe="card-budget-fill"]'
    ) as HTMLElement;
    expect(fill.style.width).toBe("45%");
    expect(alpha.queryByText(/超预算/)).toBeNull();
    expect(alpha.getByRole("button", { name: "改预算" })).toBeInTheDocument();
    // 卡 aria-label 带完整预算说明。
    expect(cardOf("alpha").getAttribute("aria-label")).toContain("本月预算 $10.00，已花 $4.50，45%");

    // 没有预算的项目也有入口，但不出现预算读数。
    const beta = within(cardOf("beta"));
    expect(beta.getByRole("button", { name: "设预算" })).toBeInTheDocument();
    expect(beta.queryByText("本月预算")).toBeNull();
  });

  it("超预算：文字「超预算 · 超出 $x」+ 斜线穿线，不把填充写成超过 100%", () => {
    setProjectBudget(ALPHA, 3);
    render(<ProjectCardsPanel inputs={inputs()} days={30} now={NOW} />);

    const alpha = within(cardOf("alpha"));
    expect(alpha.getByText("150%")).toBeInTheDocument();
    expect(alpha.getByText("超预算 · 超出 $1.50")).toBeInTheDocument();
    const bar = alpha.getByRole("progressbar");
    expect(bar).toHaveAttribute("data-over", "true");
    expect(bar.getAttribute("aria-valuetext")).toContain("150%，超预算");
    const fill = bar.querySelector('[data-probe="card-budget-fill"]') as HTMLElement;
    expect(fill.style.width).toBe("100%");
    expect(bar.querySelector('[data-probe="card-budget-strike"]')).not.toBeNull();
  });

  it("未定价：部分未定价标「仅计已定价部分」，全部未定价写「未定价，无法计算进度」而不是 0%", () => {
    const mixed: UsageSessionInput = inputOf(
      "-work-mixed",
      [
        recordOf("m-known", at(0), {
          model: "claude-sonnet-4-5-20250929",
          usage: usageOf(1_000_000)
        }),
        recordOf("m-unknown", at(0) + 1_000, {
          model: "gpt-5",
          usage: usageOf(500_000)
        })
      ],
      "/work/mixed"
    );
    setProjectBudget("-work-mixed", 10);
    setProjectBudget(ZETA, 10);
    render(<ProjectCardsPanel inputs={[...inputs(), mixed]} days={30} now={NOW} />);

    const mixedCard = within(cardOf("mixed"));
    expect(mixedCard.getByText("$3.00 / $10.00")).toBeInTheDocument();
    expect(mixedCard.getByText("30%")).toBeInTheDocument();
    expect(mixedCard.getByText("仅计已定价部分")).toBeInTheDocument();
    expect(mixedCard.getByRole("progressbar").getAttribute("aria-label")).toContain(
      "仅计已定价部分"
    );
    expect(mixedCard.getByRole("progressbar").getAttribute("aria-label")).toContain(
      "500,000 token"
    );

    const zeta = within(cardOf("work-zeta"));
    expect(zeta.getByText("未定价，无法计算进度")).toBeInTheDocument();
    expect(zeta.queryByText("0%")).toBeNull();
    // 全部未定价：不印 $0.00 假零，已花一格直接写「未定价」。
    expect(zeta.getByText("未定价 / $10.00")).toBeInTheDocument();
    expect(zeta.queryByText("$0.00 / $10.00")).toBeNull();
    expect(cardOf("work-zeta").textContent).not.toContain("$0.00");
    const bar = cardOf("work-zeta").querySelector(
      '[data-probe="card-budget-bar"]'
    ) as HTMLElement;
    expect(bar.getAttribute("role")).toBe("progressbar");
    expect(bar.getAttribute("aria-label")).toBe(
      "本月预算 $10.00，未定价，无法计算进度"
    );
    // 未定价时进度条是「不确定」态：不给 pretend 的 0% 数值，只给 valuetext。
    expect(bar.getAttribute("aria-valuenow")).toBeNull();
    expect(bar.getAttribute("aria-valuetext")).toBe("未定价，无法计算进度");
    expect(bar.getAttribute("aria-label")).not.toContain("$0.00");
    expect(bar.getAttribute("aria-label")).not.toContain("0%");
    const fill = bar.querySelector('[data-probe="card-budget-fill"]') as HTMLElement;
    expect(fill.style.width).toBe("0%");
    const cardAria = cardOf("work-zeta").getAttribute("aria-label") ?? "";
    expect(cardAria).toContain("未定价，无法计算进度");
    // 卡上其它读数（季节性）合法地含 Q2–Q4 0%，这里只检查预算段没有假零/假百分比。
    const budgetAriaPart = cardAria.slice(cardAria.indexOf("本月预算"));
    expect(budgetAriaPart).toBe("本月预算 $10.00，未定价，无法计算进度");
    expect(budgetAriaPart).not.toContain("$0.00");
    expect(budgetAriaPart).not.toContain("0%");
  });

  it("卡片内就地编辑：Enter 保存、改预算覆盖、清除后消失", async () => {
    const user = userEvent.setup();
    render(<ProjectCardsPanel inputs={inputs()} days={30} now={NOW} />);
    let alpha = within(cardOf("alpha"));

    await user.click(alpha.getByRole("button", { name: "设预算" }));
    const input = alpha.getByLabelText(/月度预算（USD）/);
    await user.type(input, "12.34");
    await user.keyboard("{Enter}");

    alpha = within(cardOf("alpha"));
    expect(alpha.getByText("$4.50 / $12.34")).toBeInTheDocument();
    expect(alpha.getByText("36%")).toBeInTheDocument();
    expect(
      JSON.parse(localStorage.getItem(PROJECT_BUDGETS_STORAGE_KEY) ?? "{}")
    ).toMatchObject({ budgets: { [ALPHA]: 12.34 } });

    // 改预算：输入框带出现有值，覆盖保存。
    await user.click(alpha.getByRole("button", { name: "改预算" }));
    const editInput = alpha.getByLabelText(/月度预算（USD）/) as HTMLInputElement;
    expect(editInput.value).toBe("12.34");
    await user.clear(editInput);
    await user.type(editInput, "8");
    await user.keyboard("{Enter}");
    alpha = within(cardOf("alpha"));
    expect(alpha.getByText("$4.50 / $8.00")).toBeInTheDocument();
    expect(alpha.getByText("56%")).toBeInTheDocument();

    // 清除：预算读数消失，入口回到「设预算」，存储里也去掉。
    await user.click(alpha.getByRole("button", { name: "改预算" }));
    await user.click(alpha.getByRole("button", { name: "清除" }));
    alpha = within(cardOf("alpha"));
    expect(alpha.queryByText("本月预算")).toBeNull();
    expect(alpha.getByRole("button", { name: "设预算" })).toBeInTheDocument();
    expect(
      JSON.parse(localStorage.getItem(PROJECT_BUDGETS_STORAGE_KEY) ?? "{}")
    ).toMatchObject({ budgets: {} });
  });

  it("Esc 取消编辑：不保存，焦点回到入口按钮", async () => {
    const user = userEvent.setup();
    render(<ProjectCardsPanel inputs={inputs()} days={30} now={NOW} />);
    const alpha = within(cardOf("alpha"));
    const trigger = alpha.getByRole("button", { name: "设预算" });
    await user.click(trigger);
    const input = alpha.getByLabelText(/月度预算（USD）/);
    await user.type(input, "99");
    await user.keyboard("{Escape}");

    expect(alpha.queryByLabelText(/月度预算（USD）/)).toBeNull();
    expect(alpha.queryByText("本月预算")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("非法输入就地给出可读错误，不保存；修正后保存成功", async () => {
    const user = userEvent.setup();
    render(<ProjectCardsPanel inputs={inputs()} days={30} now={NOW} />);
    const alpha = within(cardOf("alpha"));
    await user.click(alpha.getByRole("button", { name: "设预算" }));
    const input = alpha.getByLabelText(/月度预算（USD）/);
    const write = async (value: string) => {
      await user.clear(input);
      await user.type(input, value);
      await user.keyboard("{Enter}");
    };

    await write("0");
    expect(alpha.getByRole("alert")).toHaveTextContent("预算必须是大于 0 的数字");
    expect(alpha.queryByText("本月预算")).toBeNull();

    await write("12.345");
    expect(alpha.getByRole("alert")).toHaveTextContent("最多保留两位小数");

    await write("abc");
    expect(alpha.getByRole("alert")).toHaveTextContent("预算必须是大于 0 的数字");
    expect(localStorage.getItem(PROJECT_BUDGETS_STORAGE_KEY)).toBeNull();

    await write("5");
    expect(alpha.getByText("$4.50 / $5.00")).toBeInTheDocument();
    expect(alpha.getByText("90%")).toBeInTheDocument();
  });

  it("订阅自定义价：自定义价改变时本月预算立即重算", () => {
    setProjectBudget(ALPHA, 10);
    render(<ProjectCardsPanel inputs={inputs()} days={30} now={NOW} />);
    expect(within(cardOf("alpha")).getByText("$4.50 / $10.00")).toBeInTheDocument();

    act(() => {
      setCustomPrice("claude-sonnet-4-5-20250929", {
        input: 1,
        output: 0,
        cacheCreation: 0,
        cacheRead: 0
      });
    });
    expect(within(cardOf("alpha")).getByText("$1.00 / $10.00")).toBeInTheDocument();
    expect(within(cardOf("alpha")).getByText("10%")).toBeInTheDocument();
  });
});
