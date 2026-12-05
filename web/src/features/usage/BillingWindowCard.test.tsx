import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { formatTokenCount } from "../../lib/format";
import type { SessionMeta } from "../sessions/metadataCache";
import type { SessionRecord } from "../sessions/types";
import { BillingWindowCard } from "./BillingWindowCard";
import { billingReadoutsOf, type BillingReadouts } from "./billingReadouts";
import { getPlan, setPlan } from "./planLimits";
import type { UsageSessionInput } from "./usageAggregations";
import type { OfficialSnapshot } from "./officialLimits";
import type { OfficialLimitsState } from "./useOfficialLimits";

const T0 = new Date(2026, 9, 2, 9, 0, 0).getTime();
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

function record(at: number, input = 10_000, model?: string): SessionRecord {
  return {
    id: `r-${at}`,
    kind: "assistant",
    timestamp: at,
    model,
    usage: { inputTokens: input, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 }
  } as unknown as SessionRecord;
}

function inputsOf(records: SessionRecord[]): UsageSessionInput[] {
  return [{ records, projectLabel: "-repo-demo" }];
}

/**
 * 组件测试的读数：与页面同一份 `billingReadoutsOf`（Issue #174 之后卡是展示型
 * 组件），订阅计划取当前 `setPlan` 的那一份——周预算必须真的流进窗口数学。
 */
function readoutsAt(inputs: readonly UsageSessionInput[], now: number): BillingReadouts {
  const plan = getPlan();
  return { now, plan, ...billingReadoutsOf(inputs, now, plan.weeklyLimitTokens) };
}

/** `now` 只能经 readouts 注入：卡自身已经没有任何时钟参数。 */
function cardAt(
  inputs: readonly UsageSessionInput[],
  now: number,
  onOpenSession?: (session: SessionMeta) => void,
  officialLimits?: OfficialLimitsState
) {
  return (
    <BillingWindowCard
      inputs={inputs}
      readouts={readoutsAt(inputs, now)}
      onOpenSession={onOpenSession}
      officialLimits={officialLimits}
    />
  );
}

/** 官方快照夹具：默认 2 分钟前捕获、两个窗口都未重置。 */
function officialSnapshotAt(
  now: number,
  overrides: Partial<OfficialSnapshot> = {}
): OfficialSnapshot {
  const seconds = Math.floor(now / 1000);
  return {
    capturedAt: now - 2 * MINUTE,
    ccVersion: "2.1.310",
    sessionId: "sess-1",
    rateLimits: {
      fiveHour: { usedPercentage: 42, resetsAt: seconds + 3_600, overLimit: false },
      sevenDay: { usedPercentage: 31.5, resetsAt: seconds + 86_400, overLimit: false }
    },
    ...overrides
  };
}

function officialStateAt(
  now: number,
  overrides: Partial<OfficialSnapshot> = {}
): OfficialLimitsState {
  return {
    status: "ok",
    snapshot: officialSnapshotAt(now, overrides),
    freshness: { status: "fresh", ageMs: 2 * MINUTE }
  };
}

/** 周层的断言作用域：卡内还有 5 小时层，读数不能裸查。 */
function weeklySection() {
  return screen.getByLabelText("周用量（滚动 7 天）");
}

describe("BillingWindowCard", () => {
  afterEach(() => {
    cleanup();
    setPlan({ id: "none", limitTokens: null, weeklyLimitTokens: null });
  });

  it("无任何会话 → 整卡不渲染", () => {
    const { container } = render(cardAt([], T0));
    expect(container).toBeEmptyDOMElement();
  });

  it("读出窗口开启时刻与关闭倒计时；logged 档不再挂来源圆点", () => {
    render(cardAt(inputsOf([record(T0), record(T0 + HOUR)]), T0 + 2 * HOUR));
    const card = screen.getByLabelText("计费窗口");
    expect(within(card).getByText("09:00")).toBeInTheDocument();
    // 5h 窗口已过 2h → 还剩 3 小时
    expect(within(card).getByText("3 小时")).toBeInTheDocument();
    // Issue #339：「读自日志」是默认事实，不再渲染绿点。
    expect(within(card).queryAllByText("读自日志")).toHaveLength(0);
  });

  it("未选计划：只有消耗没有百分比，提示去设置选择", () => {
    render(cardAt(inputsOf([record(T0)]), T0 + HOUR));
    const card = screen.getByLabelText("计费窗口");
    expect(within(card).getByText("未选计划")).toBeInTheDocument();
    expect(within(card).getByText(/未选择订阅计划/)).toBeInTheDocument();
  });

  it("未选计划：紧凑档只留一行读数与设置入口，不铺开四格读数", () => {
    // 2h 时窗口还剩 3h（T0 开窗）。
    render(cardAt(inputsOf([record(T0), record(T0 + HOUR)]), T0 + 2 * HOUR));
    const card = screen.getByLabelText("计费窗口");

    expect(card.querySelector('[data-probe="billing-compact"]')).not.toBeNull();
    // 消耗只在表盘中心出现一次：紧凑读数行不再重复「本窗口消耗 N token」。
    const gauge = card.querySelector('[data-probe="gauge"]');
    expect(gauge?.textContent).toContain("20,000");
    expect(within(card).getAllByText("本窗口消耗")).toHaveLength(1);
    // 紧凑读数行不重复消耗（Top 会话行写「20,000 token」是另一块内容，不在紧凑摘要内）。
    expect(card.querySelector('[data-probe="billing-compact"]')?.textContent).not.toContain(
      "20,000 token"
    );
    expect(within(card).getByText("3 小时")).toBeInTheDocument();
    expect(within(card).getByText("09:00")).toBeInTheDocument();
    // 这是剩余时间，不是一天中的时刻：标签写「距关闭」（Issue #348）。
    expect(within(card).getByText("距关闭")).toBeInTheDocument();
    expect(within(card).queryByText("窗口关闭")).toBeNull();
    expect(within(card).getByRole("button", { name: "去设置计划" })).toBeInTheDocument();
    // 没有分母就没有「消耗速度 / 预计到达限额」这两格，正是省下来的高度。
    expect(within(card).queryByText("消耗速度")).toBeNull();
    expect(within(card).queryByText("预计到达限额")).toBeNull();
  });

  it("去设置计划：点击仍走顶栏那颗既有「设置」按钮", async () => {
    // 抽屉开关只住在 AppShell，卡不复制这份状态：入口等价于用户去点顶栏按钮。
    const topbar = document.createElement("button");
    topbar.setAttribute("aria-label", "设置");
    const clicked = vi.fn();
    topbar.addEventListener("click", clicked);
    document.body.append(topbar);
    try {
      render(cardAt(inputsOf([record(T0)]), T0 + HOUR));
      await userEvent.click(screen.getByRole("button", { name: "去设置计划" }));
      expect(clicked).toHaveBeenCalledTimes(1);
    } finally {
      topbar.remove();
    }
  });

  it("选了计划：保持完整布局，不出现紧凑档", () => {
    setPlan({ id: "pro", limitTokens: 19_000, weeklyLimitTokens: null });
    render(cardAt(inputsOf([record(T0)]), T0 + HOUR));
    const card = screen.getByLabelText("计费窗口");

    expect(card.querySelector('[data-probe="billing-compact"]')).toBeNull();
    expect(within(card).getByText("消耗速度")).toBeInTheDocument();
    expect(within(card).getByText("预计到达限额")).toBeInTheDocument();
    // 完整档的同一格也是倒计时；事实句「窗口已关闭」另在他处，不在此列。
    expect(within(card).getByText("距关闭")).toBeInTheDocument();
    expect(within(card).queryByText("窗口关闭", { exact: true })).toBeNull();
  });

  it("选了计划：仪表读出限额百分比的可访问名与估算口径说明", () => {
    setPlan({ id: "pro", limitTokens: 19_000, weeklyLimitTokens: null });
    render(cardAt(inputsOf([record(T0, 19_000)]), T0 + HOUR));
    const card = screen.getByLabelText("计费窗口");
    expect(screen.getByRole("img", { name: /已用 100%/ })).toBeInTheDocument();
    expect(within(card).getByText(/社区整理的估算值/)).toBeInTheDocument();
  });

  it("样本不足时速度与预测都说样本不足，不编数字", () => {
    setPlan({ id: "pro", limitTokens: 19_000, weeklyLimitTokens: null });
    render(cardAt(inputsOf([record(T0)]), T0 + 10 * 60_000));
    const card = screen.getByLabelText("计费窗口");
    expect(within(card).getAllByText("样本不足")).toHaveLength(2);
  });

  it("样本充足时给出推算徽章与预计到达的具体时刻", () => {
    setPlan({ id: "pro", limitTokens: 38_000, weeklyLimitTokens: null });
    // 2h 消耗 19k → 9.5k/h，剩 19k → 再过 2h 到限额
    render(cardAt(inputsOf([record(T0, 19_000)]), T0 + 2 * HOUR));
    const card = screen.getByLabelText("计费窗口");
    // 推算徽章（圆点；完整句子在可访问名上）共三枚：5h 层的速度与预测两枚，
    // 加上周层标题行的一枚（标的是「日均读数」，Issue #367 从读数行移来）。
    expect(within(card).getAllByLabelText(/数据来源：按消耗速度推算/)).toHaveLength(3);
    // T0+2h 起再 2h → 13:00（同日）
    expect(within(card).getByText("10-02 13:00")).toBeInTheDocument();
  });
});

describe("BillingWindowCard · 滚动 7 天层", () => {
  afterEach(() => {
    cleanup();
    setPlan({ id: "none", limitTokens: null, weeklyLimitTokens: null });
  });

  it("推算圆点在层标题行，日均读数行保持连续（Issue #367）", () => {
    render(cardAt(inputsOf([record(T0), record(T0 + HOUR)]), T0 + 2 * HOUR));
    const weekly = weeklySection();

    // 圆点住在「滚动 7 天」标题行末尾：与卡片右上的来源圆点同一套位置语言。
    const title = within(weekly).getByText("滚动 7 天", { exact: true });
    const titleRow = title.parentElement!;
    expect(within(titleRow).getByLabelText(/数据来源：按消耗速度推算/)).toBeInTheDocument();

    // 读数行不再夹圆点：读起来是连续的「日均 2,857/日」。
    const dailyRow = Array.from(weekly.querySelectorAll("span")).find(
      (node) => node.textContent?.trim() === "日均 2,857/日"
    );
    expect(dailyRow).not.toBeUndefined();
    expect(within(dailyRow!).queryByLabelText(/数据来源：按消耗速度推算/)).toBeNull();
  });

  it("滚动 7 天读数与「不是官方重置窗口」的说明同时在场", () => {
    render(cardAt(inputsOf([record(T0), record(T0 + HOUR)]), T0 + 2 * HOUR));
    const weekly = weeklySection();
    expect(within(weekly).getByText("滚动 7 天", { exact: true })).toBeInTheDocument();
    // 两条记录都在 7 天窗内 → 20,000
    expect(within(weekly).getByText("20,000")).toBeInTheDocument();
    expect(within(weekly).getByText(/不是官方重置窗口/)).toBeInTheDocument();
  });

  it("两个限额层各有层名，5 小时层不因为新增周层而失语", () => {
    render(cardAt(inputsOf([record(T0)]), T0 + HOUR));
    const card = screen.getByLabelText("计费窗口");
    expect(within(card).getByText("5 小时窗口", { exact: true })).toBeInTheDocument();
    expect(within(card).getByText("滚动 7 天", { exact: true })).toBeInTheDocument();
  });

  it("未设周预算：只显示消耗与对照信息，不渲染任何百分比字符串", () => {
    // 即使 5h 层选了计划，周层没预算也不给百分比——分母缺一档就少一档比率。
    setPlan({ id: "pro", limitTokens: 19_000, weeklyLimitTokens: null });
    render(cardAt(inputsOf([record(T0)]), T0 + HOUR));
    const weekly = weeklySection();
    expect(within(weekly).getByText(/未设周预算/)).toBeInTheDocument();
    expect(within(weekly).queryByText(/\d+\s*%/)).toBeNull();
    // 上一周期没有数据时如实说 0，不造一个 ±100% 的「趋势」。
    expect(within(weekly).getByText("上一周期 0")).toBeInTheDocument();
  });

  it("两边都有数据时给出较上一周期的百分比", () => {
    render(cardAt(inputsOf([record(T0 - 8 * DAY), record(T0)]), T0 + HOUR));
    const weekly = weeklySection();
    expect(within(weekly).getByText("较上一周期 0%")).toBeInTheDocument();
  });

  it("设了周预算：出现预算百分比、日均推算与推算徽章", () => {
    setPlan({ id: "none", limitTokens: null, weeklyLimitTokens: 100_000 });
    // 两个不同本地日 → activeDays 2，可推算；消耗 30k → 30%。
    render(cardAt(inputsOf([record(T0 - 3 * DAY), record(T0, 20_000)]), T0 + HOUR));
    const weekly = weeklySection();
    expect(within(weekly).getByText(/周预算已用 30%/)).toBeInTheDocument();
    expect(within(weekly).getByText(/按日均推算 .* 触达/)).toBeInTheDocument();
    expect(within(weekly).getAllByLabelText(/按近 7 天日均外推/)).toHaveLength(1);
  });

  it("活动日不足 → 推算位明说样本不足，不编日期", () => {
    setPlan({ id: "none", limitTokens: null, weeklyLimitTokens: 100_000 });
    // 全部记录都在同一个本地日 → activeDays 1。
    render(cardAt(inputsOf([record(T0), record(T0 + HOUR)]), T0 + 2 * HOUR));
    const weekly = weeklySection();
    expect(within(weekly).getByText("样本不足，不外推")).toBeInTheDocument();
    expect(within(weekly).queryByText(/按日均推算/)).toBeNull();
  });

  it("已超周预算 → 说已达预算，不给出过去的触达时刻", () => {
    setPlan({ id: "none", limitTokens: null, weeklyLimitTokens: 15_000 });
    render(cardAt(inputsOf([record(T0 - 3 * DAY), record(T0)]), T0 + HOUR));
    const weekly = weeklySection();
    expect(within(weekly).getByText("已达预算")).toBeInTheDocument();
  });
});

/**
 * 「本窗口消耗 Top 会话」（Issue #151）的组件用例。夹具里的会话语料与
 * `quotaAttribution.test.ts` 同形状：归因靠元数据合并、靠记录算 token；
 * 期望值全部由夹具算出（窗口总量 = 各会话 token 之和 = 表盘那个数）。
 */
function meta(path: string, patch: Partial<SessionMeta> = {}): SessionMeta {
  return { path, projectLabel: "-repo-demo", hasRecords: true, mtimeMs: 0, sizeBytes: 0, ...patch };
}

/** 一个会话输入：`tokens` 里每一项是窗口内第 i 分钟的一条记录。 */
function sessionInput(
  path: string,
  title: string,
  tokens: number[],
  extra: { projectLabel?: string; projectPath?: string; withMeta?: boolean } = {}
): UsageSessionInput {
  const projectLabel = extra.projectLabel ?? "-repo-demo";
  return {
    records: tokens.map((value, index) => record(T0 + index * MINUTE, value)),
    projectLabel,
    projectPath: extra.projectPath,
    session:
      extra.withMeta === false ? undefined : meta(path, { customTitle: title, projectLabel })
  };
}

function renderCard(inputs: UsageSessionInput[], onOpenSession?: (session: SessionMeta) => void) {
  const view = render(cardAt(inputs, T0 + HOUR, onOpenSession));
  return { ...view, card: screen.getByLabelText("计费窗口") };
}

function panelOf(container: HTMLElement): HTMLElement {
  const panel = container.querySelector<HTMLElement>('[data-probe="attribution-panel"]');
  expect(panel).not.toBeNull();
  return panel!;
}

function attributionList(): HTMLElement {
  // 列表名还带上了分母口径（Issue #354），这里按前缀取。
  return screen.getByRole("list", { name: /^本窗口消耗最多的会话/ });
}

describe("BillingWindowCard · 本窗口消耗 Top 会话", () => {
  afterEach(() => {
    cleanup();
    setPlan({ id: "none", limitTokens: null, weeklyLimitTokens: null });
  });

  it("多会话：标题、列表名、来源、百分比与占比条都在，分母是表盘那个数", () => {
    const { container, card } = renderCard([
      sessionInput("/sessions/a.jsonl", "会话 A", [3_000]),
      sessionInput("/sessions/b.jsonl", "会话 B", [1_000])
    ]);
    const panel = panelOf(container);
    expect(within(card).getByRole("heading", { name: "本窗口消耗 Top 会话" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "本窗口消耗 Top 会话" })).toBe(panel);

    const list = attributionList();
    expect(within(list).getAllByRole("button")).toHaveLength(2);
    // 窗口总量 3,000 + 1,000 = 4,000（表盘中心那个数）→ 75.0% / 25.0%
    expect(within(list).getByText("75.0%")).toBeInTheDocument();
    expect(within(list).getByText("25.0%")).toBeInTheDocument();
    expect(within(list).getByText("3,000 token")).toBeInTheDocument();
    expect(within(list).getByText("1,000 token")).toBeInTheDocument();

    const bars = panel.querySelectorAll<HTMLElement>('[data-probe="attribution-row-bar"]');
    expect(bars).toHaveLength(2);
    expect(bars[0].style.width).toBe("75%");
    expect(bars[1].style.width).toBe("25%");
    // 分母是读自日志的默认事实：Issue #339 起整块不再挂来源圆点。
    expect(within(panel).queryByLabelText("数据来源：读自日志")).toBeNull();
  });

  it("分母脚注不再占屏幕一行；完整口径仍留在列表的 title 与 aria-label（Issue #354）", () => {
    const { container } = renderCard([sessionInput("/sessions/a.jsonl", "会话 A", [1_000])]);
    // 屏幕上没有脚注元素——它不是「不读就会误解数字」的那一类。
    expect(container.querySelector('[data-probe="attribution-footnote"]')).toBeNull();
    expect(screen.queryByText(/占比分母 = 本窗口总消耗/)).toBeNull();

    // 信息没丢：列表容器同时带 title（悬停可读）与 aria-label（读屏可读）。
    const list = attributionList();
    expect(list.getAttribute("title")).toBe(
      "占比分母 = 本窗口总消耗（与「本窗口消耗」读数同一个数）。精确占比之和恒为 100%；行内按 0.1% 四舍五入显示，合计可能与 100% 相差 0.1 到 0.3 个百分点。"
    );
    expect(list.getAttribute("aria-label")).toContain("本窗口消耗最多的会话");
    expect(list.getAttribute("aria-label")).toContain("占比分母 = 本窗口总消耗");
    expect(list.getAttribute("aria-label")).toContain("四舍五入");
  });

  it("屏幕上的口径说明收敛为两条：滚动 7 天原样保留，未选计划提示去掉解释性从句", () => {
    const { card } = renderCard([sessionInput("/sessions/a.jsonl", "会话 A", [1_000])]);
    // 会改变数值理解的口径：一字不动。
    expect(
      within(card).getByText("滚动 7 天累计，不是官方重置窗口，两者不逐分钟吻合")
    ).toBeInTheDocument();
    // 行动入口：保留，但不再解释「没有分母就没有比率」。
    expect(
      within(card).getByText("未选择订阅计划：只显示消耗，不显示百分比。去「设置 → 计费窗口」选择。")
    ).toBeInTheDocument();
    expect(within(card).queryByText(/没有分母就没有比率/)).toBeNull();
  });

  it("历史条 caption 只留「每个柱是什么」，完整说明进 title（Issue #354）", () => {
    const earlier = sessionInput("/sessions/a.jsonl", "会话 A", [1_000]);
    // 第二条记录落在下一个窗口：历史条因此有内容可画。
    const later: UsageSessionInput = {
      records: [record(T0 + 7 * HOUR, 2_000)],
      projectLabel: "-repo-demo",
      session: meta("/sessions/b.jsonl", { customTitle: "会话 B" })
    };
    renderCard([earlier, later]);

    const caption = screen.getByText("每个柱 = 一个 5 小时窗口");
    expect(caption.getAttribute("title")).toBe(
      "每个柱 = 一个 5 小时计费窗口；横轴按窗口开始时刻等距排布，柱间距不代表真实间隔"
    );
    // 完整说明不再出现在屏幕文本里，只在 title 上。
    expect(screen.queryByText(/柱间距不代表真实间隔/)).toBeNull();
  });

  it("窗口内 6 个会话：5 行真实会话 + 「其余 1 个会话」，余项不是按钮", async () => {
    const onOpen = vi.fn();
    const inputs = [6_000, 5_000, 4_000, 3_000, 2_000, 1_000].map((tokens, index) =>
      sessionInput(`/sessions/s${index}.jsonl`, `会话 ${index}`, [tokens])
    );
    const { container } = renderCard(inputs, onOpen);

    expect(within(attributionList()).getAllByRole("button")).toHaveLength(5);
    const rest = container.querySelector<HTMLElement>('[data-probe="attribution-rest"]')!;
    expect(rest.tagName).toBe("LI");
    expect(rest.textContent).toContain("其余 1 个会话");
    // 余项是把尾部并起来的合并值：1,000 / 21,000 = 4.8%
    expect(rest.textContent).toContain("1,000 token");
    expect(rest.textContent).toContain("4.8%");
    // 余项没有按钮语义、不进 Tab 顺序、点了也不打开会话
    expect(within(rest).queryByRole("button")).toBeNull();
    await userEvent.click(rest);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("窗口内恰好 5 个会话：5 行、没有余项，也不生成「其余 0 个会话」", () => {
    const inputs = [5_000, 4_000, 3_000, 2_000, 1_000].map((tokens, index) =>
      sessionInput(`/sessions/s${index}.jsonl`, `会话 ${index}`, [tokens])
    );
    const { container } = renderCard(inputs);
    const list = attributionList();
    expect(within(list).getAllByRole("button")).toHaveLength(5);
    expect(container.querySelector('[data-probe="attribution-rest"]')).toBeNull();
    expect(within(list).queryByText(/其余/)).toBeNull();
  });

  it("没有 onOpenSession：行仍列出但原生禁用，点击不触达任何回调", async () => {
    const { container } = renderCard([sessionInput("/sessions/a.jsonl", "会话 A", [1_000])]);
    const row = container.querySelector<HTMLButtonElement>('[data-probe="attribution-row"]')!;
    expect(row).toBeDisabled();
    expect(row.getAttribute("aria-label")).toMatch(/当前不可打开$/);
    expect(row.getAttribute("aria-label")).toMatch(/^会话 A（项目：repo-demo）/);
    expect(row.getAttribute("title")).toMatch(/当前不可打开$/);
    await userEvent.click(row);
    expect(row).toBeDisabled();
  });

  it("没有 SessionMeta 的输入：即使传了回调也禁用，标题回退项目标签", async () => {
    const onOpen = vi.fn();
    const { container } = renderCard(
      [sessionInput("/sessions/a.jsonl", "会话 A", [1_000], { withMeta: false })],
      onOpen
    );
    const row = container.querySelector<HTMLButtonElement>('[data-probe="attribution-row"]')!;
    expect(row).toBeDisabled();
    expect(row.textContent).toContain("-repo-demo");
    await userEvent.click(row);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("点行把被点会话的 SessionMeta 交回 onOpenSession", async () => {
    const onOpen = vi.fn();
    const { container } = renderCard(
      [
        sessionInput("/sessions/a.jsonl", "会话 A", [3_000]),
        sessionInput("/sessions/b.jsonl", "会话 B", [1_000])
      ],
      onOpen
    );
    const rows = container.querySelectorAll<HTMLButtonElement>('[data-probe="attribution-row"]');
    expect(rows).toHaveLength(2);
    expect(rows[0].getAttribute("aria-label")).toMatch(/^打开会话：会话 A/);
    expect(rows[0]).not.toBeDisabled();

    await userEvent.click(rows[1]);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen.mock.calls[0][0].path).toBe("/sessions/b.jsonl");
    expect(onOpen.mock.calls[0][0].customTitle).toBe("会话 B");
  });

  it("窗口消耗为 0：整块不渲染，不画 0 行空列表", () => {
    const { container } = renderCard([sessionInput("/sessions/a.jsonl", "会话 A", [0])]);
    expect(container.querySelector('[data-probe="attribution-panel"]')).toBeNull();
    expect(screen.queryByText("本窗口消耗 Top 会话")).toBeNull();
  });

  it("归因面板与历史条同处右侧一列，DOM 顺序是归因在前、历史条在后", () => {
    const earlier = sessionInput("/sessions/a.jsonl", "会话 A", [1_000]);
    // 第二条记录落在下一个窗口：历史条因此有内容可画。
    const later: UsageSessionInput = {
      records: [record(T0 + 7 * HOUR, 2_000)],
      projectLabel: "-repo-demo",
      session: meta("/sessions/b.jsonl", { customTitle: "会话 B" })
    };
    const { container } = renderCard([earlier, later]);
    const panel = panelOf(container);
    const stack = panel.parentElement!;
    const historyLabel = within(stack).getByText("近几个窗口");

    expect(stack.children[0].contains(panel)).toBe(true);
    expect(stack.lastElementChild!.contains(historyLabel)).toBe(true);
  });

  it("0 token 的会话保留在地板位：0 token / 0.0% / 空条；极小占比显示 <0.1%", () => {
    const { container } = renderCard([
      sessionInput("/sessions/a.jsonl", "会话 A", [100_000]),
      sessionInput("/sessions/tiny.jsonl", "很小的会话", [1]),
      sessionInput("/sessions/z.jsonl", "闲着的会话", [0])
    ]);
    const rows = Array.from(
      container.querySelectorAll<HTMLElement>('[data-probe="attribution-row"]')
    );
    expect(rows).toHaveLength(3);

    const idle = rows.find((row) => row.textContent?.includes("闲着的会话"))!;
    expect(idle.textContent).toContain("0 token");
    expect(idle.textContent).toContain("0.0%");
    // 0 token 只有轨道，没有填充（填充在内联 style 上没有宽度）
    expect(idle.querySelector('[data-probe="attribution-row-bar"]')!.getAttribute("style")).toBeNull();

    const tiny = rows.find((row) => row.textContent?.includes("很小的会话"))!;
    expect(tiny.textContent).toContain("<0.1%");
    // 非零就保底有一根 2px 的条（min-width 写在 .attributionBarFill 上）
    expect(tiny.querySelector('[data-probe="attribution-row-bar"]')).not.toBeNull();
  });

  it("隐私：可见文本、title、aria-label 都不出现完整路径与 cwd", () => {
    const { container } = renderCard([
      sessionInput("/Users/tester/.claude/projects/-repo-demo/s.jsonl", "会话 A", [1_000], {
        projectLabel: "-Users-tester-dev-demo",
        projectPath: "/Users/tester/dev/demo"
      })
    ]);
    const panel = panelOf(container);
    const surfaces: string[] = [panel.textContent ?? "", panel.innerHTML];
    for (const el of panel.querySelectorAll("[title], [aria-label]")) {
      surfaces.push(el.getAttribute("title") ?? "", el.getAttribute("aria-label") ?? "");
    }
    for (const text of surfaces) {
      expect(text).not.toContain("/Users/");
      expect(text).not.toContain("~/.claude");
    }
    // 项目名走 formatProjectPath：取 cwd 的 basename，不显示完整路径
    expect(
      panel.querySelector('[data-probe="attribution-row"]')!.getAttribute("aria-label")
    ).toContain("（项目：demo）");
  });
});

/**
 * 版面纪律读样式表：jsdom 不做布局，这里钉「规则写了没有」；真机由 GUI 门禁按
 * 行数 × 行高对账容器高度。判法照 ErrorState.test.tsx 的 rulesOf。
 */
const cardSource = readFileSync(
  resolve(process.cwd(), "src/features/usage/BillingWindowCard.tsx"),
  "utf8"
);

const attributionCss = readFileSync(
  resolve(process.cwd(), "src/features/usage/BillingWindowCard.module.css"),
  "utf8"
).replace(/\/\*[\s\S]*?\*\//g, "");

function cssRulesOf(source: string): Array<{ selectors: string[]; body: string }> {
  const out: Array<{ selectors: string[]; body: string }> = [];
  const pattern = /([^{}]+)\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    out.push({ selectors: match[1].split(",").map((item) => item.trim()), body: match[2] });
  }
  return out;
}

function cssBodyOf(selector: string): string {
  // 一个选择器可能出现在多条规则里（共享网格的一条 + 自己的修饰一条）：全并起来看。
  const bodies = cssRulesOf(attributionCss)
    .filter((item) => item.selectors.includes(selector))
    .map((item) => item.body);
  expect(bodies.length, `样式表里找不到 ${selector}`).toBeGreaterThan(0);
  return bodies.join("\n");
}

function exactCssBodyOf(selector: string): string {
  const bodies = cssRulesOf(attributionCss)
    .filter((item) => item.selectors.includes(selector))
    .map((item) => item.body);
  expect(bodies, `样式表里应当恰好有一条 ${selector}`).toHaveLength(1);
  return bodies[0];
}

describe("BillingWindowCard · 归因面板样式纪律", () => {
  it("行高由令牌组成，列表 gap 为 0（真机按行数 × 行高对账容器高度）", () => {
    expect(cssBodyOf(".attributionRow")).toMatch(
      /height:\s*calc\(var\(--row-pad-y-tight\) \* 2 \+ var\(--lh-xs\)\)/
    );
    expect(cssBodyOf(".attributionRow")).toContain("grid-template-columns: minmax(0, 1fr) auto 56px 56px");
    expect(cssBodyOf(".attributionList")).toMatch(/gap:\s*0/);
  });

  it("标题单行省略；占比条复刻日志表那一档（56 × 6、非零最小 2px）", () => {
    const title = cssBodyOf(".attributionRowTitle");
    expect(title).toContain("overflow: hidden");
    expect(title).toContain("text-overflow: ellipsis");
    expect(title).toContain("white-space: nowrap");

    const track = cssBodyOf(".attributionBarTrack");
    expect(track).toContain("width: 56px");
    expect(track).toContain("height: var(--sp-15)");
    expect(track).toContain("background: var(--border-strong)");
    expect(cssBodyOf(".attributionBarFill")).toContain("min-width: var(--sp-05)");
    expect(cssBodyOf(".attributionBarFill")).toContain("background: var(--chart-1)");
    // 余项是合并值，降一档颜色提示「不是单个会话」
    expect(cssBodyOf(".attributionRestFill")).toContain("background: var(--chart-1-soft)");
  });

  it("右侧一列承接弹性尺寸：归因与历史条都不再各自拉伸成整行", () => {
    expect(cssBodyOf(".sideStack")).toContain("flex: 2 1 520px");
    // 历史图独占整行会被 SVG 的 width:100% + viewBox 放大到约 1.9 倍，
    // 纵轴标签互相压住——两块都不许自己带 flex。
    expect(cssBodyOf(".history")).not.toContain("flex:");
    expect(cssBodyOf(".attribution")).not.toContain("flex:");
  });

  it("悬停台阶用 --bg-active（--bg-hover 与面板底同色会看不见）；不可点的行无指针", () => {
    expect(cssBodyOf(".attributionRow:not(:disabled):hover")).toContain("background: var(--bg-active)");
    expect(cssBodyOf(".attributionRow:disabled")).toContain("opacity: 1");
    expect(cssBodyOf(".attributionRow:disabled")).toContain("cursor: default");
    // 余项行的分隔线用内阴影画，不占布局高度
    expect(cssBodyOf(".attributionRest")).toContain("box-shadow: inset 0 1px 0 var(--border)");
  });

  it("归因面板不含字面量颜色", () => {
    const panelCss = attributionCss.slice(attributionCss.indexOf(".attribution {"));
    expect(panelCss).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(panelCss).not.toMatch(/\brgba?\(/);
  });

  it("高对比度：两条轨道换内嵌底并补 1px --border-strong 外描边", () => {
    for (const track of [".weeklyBarTrack", ".attributionBarTrack"]) {
      const highContrast = exactCssBodyOf(`:global([data-contrast="high"]) ${track}`);
      expect(highContrast).toContain("background: var(--bg-inset)");
      expect(highContrast).toContain("box-shadow: 0 0 0 1px var(--border-strong)");
      expect(highContrast).not.toContain("outline");
    }
  });

  it("高对比度：归因余项填充补 1px --border-strong 内描边", () => {
    const highContrast = exactCssBodyOf(
      ':global([data-contrast="high"]) .attributionRestFill'
    );
    expect(highContrast).toContain("box-shadow: inset 0 0 0 1px var(--border-strong)");
  });
});

/**
 * 结构性守卫（Issue #174）：卡是展示型组件，窗口数学只有一份、住在
 * `billingReadouts`。判据读的是卡自己的 import 面——谁把 interleave / 切窗口 /
 * 周窗口搬回卡里，这条立刻红（不是靠「有没有 now 传参」这类间接线索）。
 */
describe("BillingWindowCard · 结构性守卫", () => {
  function importedBindings(): { names: string[]; specs: string[] } {
    const names: string[] = [];
    const specs: string[] = [];
    const pattern = /^\s*import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*"([^"]+)"/gm;
    for (const match of cardSource.matchAll(pattern)) {
      specs.push(match[2]);
      for (const part of match[1].split(",")) {
        const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
        if (name) names.push(name);
      }
    }
    return { names, specs };
  }

  it("import 面里没有任何窗口数学，读数来自 billingReadouts", () => {
    const { names, specs } = importedBindings();
    expect(names).not.toContain("clusterBillingBlocks");
    expect(names).not.toContain("currentBlock");
    expect(names).not.toContain("weeklyWindow");
    // 归因同样收口了：卡只展示 `readouts.attribution`，不再自己调 `attributeQuota`。
    expect(names).not.toContain("attributeQuota");
    // 正面的那半条：唯一的读数入口是新模块，卡里不再有第二份窗口数学。
    expect(specs).toContain("./billingReadouts");
  });
});

describe("BillingWindowCard · 限额预报（F5）", () => {
  const HOUR_MS = 3_600_000;

  function forecastRow(): HTMLElement | null {
    return document.querySelector('[data-probe="forecast-row"]');
  }

  it("不渲染预报行：没有自设限额就没有分母", () => {
    // `afterEach` 会把计划重置成 none，这里显式再确认一次这层口径。
    const records = [record(T0)];
    render(cardAt(inputsOf(records), T0 + 2 * HOUR_MS));
    expect(forecastRow()).toBeNull();
  });

  it("窗口结束时预计用量：一句推测，带「若保持此速率」", () => {
    setPlan({ id: "pro", limitTokens: 19_000, weeklyLimitTokens: null });
    // 窗口从首条记录起（不是整点起）：T0 那条开窗，T0+2h 时已过 2 小时、烧了 9.5k
    // → 4.75k/时；剩 3 小时再烧 14.25k → 23.75k，对 19k 是 125%。
    const records = [record(T0, 9_500)];
    render(cardAt(inputsOf(records), T0 + 2 * HOUR_MS));

    const row = forecastRow();
    expect(row).not.toBeNull();
    expect(row!.textContent).toContain("若保持此速率");
    expect(row!.textContent).toContain("预计用到限额的 125%");
    // 还差 9.5k，按 4.75k/时 → 13:00，窗口 14:00 才关。
    expect(row!.textContent).toContain("13:00 触顶");
  });

  it("触顶落在窗口关闭之后：只报百分比，不给时刻", () => {
    setPlan({ id: "pro", limitTokens: 19_000, weeklyLimitTokens: null });
    // 2 小时烧 1k → 500/时；还差 18k 要 36 小时，窗口只剩 3 小时。
    const records = [record(T0, 1_000)];
    render(cardAt(inputsOf(records), T0 + 2 * HOUR_MS));

    const row = forecastRow();
    expect(row!.textContent).toContain("预计用到限额的 13%");
    expect(row!.textContent).not.toContain("触顶");
  });

  it("已经超了限额：写「已触顶」，速率满额一小时时整行换 warning", () => {
    setPlan({ id: "pro", limitTokens: 19_000, weeklyLimitTokens: null });
    // 2 小时烧 40k → 20k/时 ≥ 19k/时（满额一小时）。
    const records = [record(T0, 40_000)];
    render(cardAt(inputsOf(records), T0 + 2 * HOUR_MS));

    const row = forecastRow()!;
    expect(row.textContent).toContain("已触顶");
    expect(row.className).toContain("forecastHot");
  });
});

/**
 * Issue #301 / P1-6：`currentBlock` 在 `now >= end` 时仍返回最后一个窗口
 * （「这个窗口用了多少」是事实），但预测不能跟着一起活下来——否则同一张卡
 * 一边写「已关闭」，一边写「22:19 触顶」。
 */
describe("BillingWindowCard · 已关闭窗口不再预测", () => {
  /** 窗口 T0..T0+5h 的关闭时刻之后 1 小时。 */
  const AFTER_CLOSE = T0 + 6 * HOUR;

  afterEach(() => {
    cleanup();
    setPlan({ id: "none", limitTokens: null, weeklyLimitTokens: null });
  });

  it("已关闭：不显示触顶时刻与「若保持此速率」，改成一句事实", () => {
    setPlan({ id: "pro", limitTokens: 38_000, weeklyLimitTokens: null });
    render(cardAt(inputsOf([record(T0, 19_000)]), AFTER_CLOSE));
    const card = screen.getByLabelText("计费窗口");

    expect(document.querySelector('[data-probe="forecast-row"]')).toBeNull();
    expect(card.textContent).not.toContain("若保持此速率");
    expect(card.textContent).not.toContain("触顶");

    const note = document.querySelector<HTMLElement>('[data-probe="closed-window-note"]')!;
    // 消耗数字已由表盘中心承担：事实句只说状态，不再报第二遍数字。
    expect(note.textContent).toBe("本窗口已关闭");
    // 「预计到达限额」那格收口成状态词，不再给未来时刻，也不挂外推徽章。
    const cardWithin = within(card);
    // 倒计时格同样换成状态标签；值仍是「已关闭」。
    expect(cardWithin.getByText("窗口状态")).toBeInTheDocument();
    expect(cardWithin.queryByText("距关闭")).toBeNull();
    expect(cardWithin.getByText("窗口已关闭")).toBeInTheDocument();
    expect(cardWithin.queryByText(/^\d{2}-\d{2} \d{2}:\d{2}$/)).toBeNull();
    expect(cardWithin.queryByLabelText(/线性外推/)).toBeNull();
  });

  it("已关闭但已达预算：事实照常显示，只是不再外推", () => {
    setPlan({ id: "pro", limitTokens: 19_000, weeklyLimitTokens: null });
    render(cardAt(inputsOf([record(T0, 19_000)]), AFTER_CLOSE));
    const card = screen.getByLabelText("计费窗口");

    // 「已达预算」是读出来的事实，不是预测——关闭后仍应显示。
    expect(within(card).getByText("已达预算")).toBeInTheDocument();
    expect(document.querySelector('[data-probe="forecast-row"]')).toBeNull();
    expect(card.textContent).not.toContain("若保持此速率");
  });

  it("紧凑档（未选计划）已关闭：状态句只说事实，消耗只留在表盘中心", () => {
    render(cardAt(inputsOf([record(T0, 19_000)]), AFTER_CLOSE));
    const card = screen.getByLabelText("计费窗口");

    expect(card.querySelector('[data-probe="billing-compact"]')).not.toBeNull();
    // 关闭后不再是倒计时：标签换成状态，避免「距关闭 已关闭」。
    expect(within(card).getByText("窗口状态")).toBeInTheDocument();
    expect(within(card).queryByText("距关闭")).toBeNull();
    const note = document.querySelector<HTMLElement>('[data-probe="closed-window-note"]')!;
    expect(note.textContent).toBe("本窗口已关闭");
    // 表盘中心一次 + 任何读数行都不该再写 token 数。
    expect(card.querySelector('[data-probe="gauge"]')?.textContent).toContain("19,000");
    expect(card.querySelector('[data-probe="billing-compact"]')?.textContent).not.toContain(
      "19,000 token"
    );
  });

  it("窗口仍开着：预报行照常出现，不出现关闭事实句", () => {
    setPlan({ id: "pro", limitTokens: 19_000, weeklyLimitTokens: null });
    render(cardAt(inputsOf([record(T0, 9_500)]), T0 + 2 * HOUR));

    expect(document.querySelector('[data-probe="closed-window-note"]')).toBeNull();
    expect(document.querySelector('[data-probe="forecast-row"]')).not.toBeNull();
  });

  it("历史图 72px 高：最多 3 个纵轴刻度，130% 字号下行距不重叠", () => {
    const inputs = inputsOf([
      record(T0, 1_000_000),
      record(T0 + 6 * HOUR, 500_000),
      record(T0 + 12 * HOUR, 100_000)
    ]);
    render(cardAt(inputs, T0 + 13 * HOUR));

    const svg = screen.getByRole("img", { name: "历史计费窗口消耗" });
    const lines = Array.from(svg.querySelectorAll("line"));
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines.length).toBeLessThanOrEqual(3);

    const ys = lines
      .map((line) => Number(line.getAttribute("y1")))
      .sort((left, right) => left - right);
    const gaps = ys.slice(1).map((y, index) => y - ys[index]);
    // 72px 高、上下留白 8/22 → 42px 绘图区。--fs-xs 在 130% 下是 14.3px
    // （tokens.css），两刻度间距必须大于它；21px 是 3 刻度的实测行距。
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(18);
  });
});

/**
 * Issue #413：Ultra 没有 5 小时限制。它是**第三个分支**，不是紧凑档——两者
 * 的 `limitTokens` 都是 null，但「没选计划」与「这个计划没有分母」是两件事。
 */
describe("BillingWindowCard · Ultra 事实档", () => {
  const HOUR_MS = 3_600_000;

  afterEach(() => {
    cleanup();
    setPlan({ id: "none", limitTokens: null, weeklyLimitTokens: null });
  });

  function renderUltra(records: SessionRecord[], now: number, weeklyLimitTokens: number | null = null) {
    setPlan({ id: "ultra", limitTokens: null, weeklyLimitTokens });
    const view = render(cardAt(inputsOf(records), now));
    return { ...view, card: screen.getByLabelText("计费窗口") };
  }

  it("不渲染表盘与百分比，渲染 Ultra 事实块与三条日志事实", () => {
    const { card } = renderUltra([record(T0)], T0 + HOUR_MS);
    const ultra = card.querySelector<HTMLElement>('[data-probe="billing-ultra"]')!;

    expect(card.querySelector('[data-probe="gauge"]')).toBeNull();
    expect(screen.queryByRole("img", { name: /已用 \d+%/ })).toBeNull();
    expect(card.querySelector('[data-probe="billing-compact"]')).toBeNull();
    expect(ultra).not.toBeNull();

    // 事实句是 <p>，只出现一次（不是 <b>：真机探针把 <b> 当限额读数）。
    const fact = screen.getByText("这个计划没有 5 小时限制。周窗口才是约束。");
    expect(fact.tagName).toBe("P");
    expect(screen.getAllByText("这个计划没有 5 小时限制。周窗口才是约束。")).toHaveLength(1);

    // 原表盘中心的那个数必须恰好有替代落点。
    expect(within(card).getAllByText("本窗口消耗")).toHaveLength(1);
    expect(within(ultra).getByText(formatTokenCount(10_000))).toBeInTheDocument();
    expect(within(card).getByText("窗口开启")).toBeInTheDocument();
    expect(within(card).getByText("距关闭")).toBeInTheDocument();
    expect(within(card).getByText("4 小时")).toBeInTheDocument();
    // 倒计时与结束时刻之间有明确分隔（「· 」），不是一个粘连的数。
    expect(within(ultra).getByText("· 14:00")).toBeInTheDocument();
  });

  it("去掉速度、预计触顶、预报行与「未选计划 / 去设置计划」", () => {
    const { card } = renderUltra([record(T0)], T0 + HOUR_MS);

    expect(within(card).queryByText("消耗速度")).toBeNull();
    expect(within(card).queryByText("预计到达限额")).toBeNull();
    expect(card.querySelector('[data-probe="forecast-row"]')).toBeNull();
    expect(within(card).queryByText("未选计划")).toBeNull();
    expect(within(card).queryByRole("button", { name: "去设置计划" })).toBeNull();
    // 脚注解释的是计划事实，不是「未选择订阅计划」。
    expect(within(card).getByText(/官方说明，限定已验证账户/)).toBeInTheDocument();
    expect(within(card).queryByText(/未选择订阅计划/)).toBeNull();
  });

  it("关闭态照常渲染：窗口状态 / 已关闭 / 关闭事实句，且没有未来时刻", () => {
    const afterClose = T0 + 6 * HOUR_MS;
    const { card } = renderUltra([record(T0)], afterClose);
    const ultra = card.querySelector<HTMLElement>('[data-probe="billing-ultra"]')!;

    expect(within(card).getByText("窗口状态")).toBeInTheDocument();
    expect(within(ultra).getByText("已关闭")).toBeInTheDocument();
    expect(within(card).queryByText("距关闭")).toBeNull();
    expect(card.querySelector('[data-probe="forecast-row"]')).toBeNull();
    expect(document.querySelector('[data-probe="closed-window-note"]')?.textContent).toBe(
      "本窗口已关闭"
    );
    expect(card.textContent).not.toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/);
  });

  it("周层升为主读数：数值用 weeklyValueUltra，面板用 weeklyUltra", () => {
    renderUltra([record(T0)], T0 + HOUR_MS);
    const weekly = weeklySection();

    expect(weekly.className).toContain("weeklyUltra");
    const value = within(weekly).getByText(formatTokenCount(10_000));
    expect(value.className).toContain("weeklyValueUltra");
    expect(within(weekly).getByText("滚动 7 天", { exact: true })).toBeInTheDocument();
  });

  it("周预算与归因照常：两层分母互不借用", () => {
    const { card } = renderUltra(
      [record(T0 - 3 * DAY, 20_000), record(T0, 30_000)],
      T0 + HOUR_MS,
      100_000
    );

    expect(within(weeklySection()).getByText(/周预算已用 50%/)).toBeInTheDocument();
    expect(card.querySelector('[data-probe="attribution-panel"]')).not.toBeNull();
    // 5 小时层没有借用周预算的百分比。
    expect(card.querySelector('[data-probe="billing-ultra"]')?.textContent).not.toContain("%");
  });
});

/**
 * Issue #413：Fable 占周用量。两行纯文字，比例是「构成」不是「完成度」；
 * 只在 max5 / ultra 出现。样本门槛 100 万 token。
 */
describe("BillingWindowCard · Fable 占周用量", () => {
  const HOUR_MS = 3_600_000;

  afterEach(() => {
    cleanup();
    setPlan({ id: "none", limitTokens: null, weeklyLimitTokens: null });
  });

  function weeklyFable(): HTMLElement | null {
    return weeklySection().querySelector('[data-probe="fable-share"]');
  }

  /** 读数行由多个 span 拼成，按整行文本断言（空白归一）。 */
  function fableReadingText(): string {
    return weeklyFable()!.querySelector("span")!.textContent?.replace(/\s+/g, " ").trim() ?? "";
  }

  it("max5 与 ultra 下出现在周层内部；pro / none / team / custom 下不存在", () => {
    const records = [
      record(T0 - 2 * DAY, 750_000, "claude-fable-5-1"),
      record(T0 - DAY, 250_000, "claude-opus-4-1")
    ];
    for (const plan of [
      { id: "max5" as const, limitTokens: 88_000 },
      { id: "ultra" as const, limitTokens: null }
    ]) {
      setPlan({ ...plan, weeklyLimitTokens: null });
      const view = render(cardAt(inputsOf(records), T0 + HOUR_MS));
      expect(weeklyFable()).not.toBeNull();
      expect(fableReadingText()).toBe("Fable 占周用量 75.0%");
      view.unmount();
    }

    for (const plan of [
      { id: "pro" as const, limitTokens: 19_000 },
      { id: "none" as const, limitTokens: null },
      { id: "team" as const, limitTokens: 19_000 },
      { id: "custom" as const, limitTokens: 19_000 }
    ]) {
      setPlan({ ...plan, weeklyLimitTokens: null });
      const view = render(cardAt(inputsOf(records), T0 + HOUR_MS));
      expect(weeklyFable()).toBeNull();
      view.unmount();
    }
  });

  it("样本不足：写「Fable 占比样本不足」，行内没有任何百分比", () => {
    setPlan({ id: "max5", limitTokens: 88_000, weeklyLimitTokens: null });
    render(cardAt(inputsOf([record(T0 - DAY, 999_999, "claude-fable-5-1")]), T0 + HOUR_MS));

    const row = weeklyFable()!;
    expect(fableReadingText()).toBe("Fable 占比样本不足");
    // 读数行没有任何百分比；事实行的「50%」是官方事实，不是这份比例。
    const reading = Array.from(row.querySelectorAll("span")).find((node) =>
      node.textContent?.includes("占比样本不足")
    )!;
    expect(reading.textContent).not.toMatch(/\d+(\.\d+)?%/);
    // 官方事实不随样本消失。
    expect(row.textContent).toContain("官方上限为周限额的 50%");
  });

  it("Fable = 0 且样本足够写 0.0%；非零但极小写 <0.1%", () => {
    setPlan({ id: "max5", limitTokens: 88_000, weeklyLimitTokens: null });
    const zeroView = render(
      cardAt(inputsOf([record(T0 - DAY, 2_000_000, "claude-opus-4-1")]), T0 + HOUR_MS)
    );
    expect(fableReadingText()).toBe("Fable 占周用量 0.0%");
    zeroView.unmount();
    const tinyView = render(
      cardAt(
        inputsOf([
          record(T0 - DAY, 1, "claude-fable-5-1"),
          record(T0 - DAY + 1, 1_999_999, "claude-opus-4-1")
        ]),
        T0 + HOUR_MS
      )
    );
    expect(fableReadingText()).toBe("Fable 占周用量 <0.1%");
    tinyView.unmount();
  });

  it("没有条、没有语义色：行内没有进度条或宽度样式", () => {
    setPlan({ id: "max5", limitTokens: 88_000, weeklyLimitTokens: null });
    render(
      cardAt(
        inputsOf([
          record(T0 - 2 * DAY, 750_000, "claude-fable-5-1"),
          record(T0 - DAY, 250_000, "claude-opus-4-1")
        ]),
        T0 + HOUR_MS
      )
    );
    const row = weeklyFable()!;
    expect(row.querySelector('[data-probe*="bar"]')).toBeNull();
    expect(row.innerHTML).not.toContain("style=");
  });
});

describe("BillingWindowCard · Ultra / Fable 样式纪律", () => {
  it("事实句不设固定高度、不裁剪；读数行允许换行", () => {
    for (const selector of [".ultraFact", ".fableReading"]) {
      expect(cssBodyOf(selector)).not.toMatch(/line-clamp/);
      expect(cssBodyOf(selector)).not.toMatch(/height:\s*\d/);
    }
    // 三条读数各占一行、两列对齐：标签列 max-content，数值列共享左边缘。
    expect(cssBodyOf(".ultraReadings")).toContain("display: grid");
    expect(cssBodyOf(".ultraReadings")).toContain(
      "grid-template-columns: max-content minmax(0, 1fr)"
    );
    expect(cssBodyOf(".ultraReadings")).toContain("row-gap: var(--sp-1)");
    // 每条读数把标签 / 值组交给父网格，列宽才能跨行共享。
    expect(cssBodyOf(".ultraReading")).toContain("display: contents");
    // 值组是第二列的整体，130% 下只在本列内折行。
    expect(cssBodyOf(".ultraValueGroup")).toContain("flex-wrap: wrap");
    expect(cssBodyOf(".weeklyUltra")).toContain("flex: 1 1 340px");
    expect(cssBodyOf(".weeklyValueUltra")).toContain("font-size: var(--fs-lg)");
  });

  it("新的 Ultra / Fable 样式不含字面量颜色，也不借语义色或图表色", () => {
    const start = attributionCss.indexOf(".ultraBlock {");
    expect(start).toBeGreaterThan(0);
    const ultraCss = attributionCss.slice(start);
    expect(ultraCss).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(ultraCss).not.toMatch(/\brgba?\(/);
    for (const forbidden of ["--danger", "--warning", "--success", "--chart-", "--cat-"]) {
      expect(ultraCss).not.toContain(forbidden);
    }
  });
});

describe("BillingWindowCard · 官方读数", () => {
  const NOW = T0 + HOUR;

  afterEach(() => {
    cleanup();
    setPlan({ id: "none", limitTokens: null, weeklyLimitTokens: null });
  });

  it("fresh：官方读数与本地估算并列，带捕获时间与最近重置时刻", () => {
    setPlan({ id: "pro", limitTokens: 19_000, weeklyLimitTokens: null });
    const inputs = inputsOf([record(T0)]);
    render(cardAt(inputs, NOW, undefined, officialStateAt(NOW)));

    const row = screen.getByLabelText("计费窗口").querySelector('[data-probe="official-limits"]');
    expect(row).not.toBeNull();
    expect(row?.getAttribute("data-official-status")).toBe("fresh");
    expect(row?.textContent).toContain("官方读数");
    expect(row?.textContent).toContain("5h 42%");
    expect(row?.textContent).toContain("周 31.5%");
    expect(row?.textContent).toContain("2 分钟前捕获");
    expect(row?.textContent).toContain("最近重置");
    // 两个来源并存：本地表盘还在，没有被官方数字替换。
    expect(screen.getByLabelText("计费窗口").querySelector('[data-probe="gauge"]')).not.toBeNull();
  });

  it("aria-label 是带空格与分隔符的完整句子，不随 span 连写", () => {
    const inputs = inputsOf([record(T0)]);
    const rowOf = () =>
      screen.getByLabelText("计费窗口").querySelector('[data-probe="official-limits"]');

    render(cardAt(inputs, NOW, undefined, officialStateAt(NOW)));
    // 视觉上的分隔来自 flex gap，文本流里没有空格；读屏与复制拿的是这句话。
    expect(rowOf()?.getAttribute("aria-label")).toBe(
      "官方读数 5h 42% · 周 31.5% · 2 分钟前捕获 · 最近重置 10-02 11:00"
    );
    cleanup();

    const stale = officialStateAt(NOW, { capturedAt: NOW - 6 * HOUR });
    render(cardAt(inputs, NOW, undefined, stale));
    expect(rowOf()?.getAttribute("aria-label")).toBe(
      "官方读数已过期（6 小时前捕获），已回退估算"
    );
    cleanup();

    const seconds = Math.floor(NOW / 1000);
    const expired = officialStateAt(NOW, {
      rateLimits: {
        fiveHour: { usedPercentage: 42, resetsAt: seconds - 60, overLimit: false },
        sevenDay: { usedPercentage: 31.5, resetsAt: seconds - 30, overLimit: false }
      }
    });
    render(cardAt(inputs, NOW, undefined, expired));
    expect(rowOf()?.getAttribute("aria-label")).toBe(
      "官方窗口已重置，等待下一次捕获"
    );
  });

  it("紧凑档与 Ultra 共用同一行，不因布局换挡而消失", () => {
    const inputs = inputsOf([record(T0)]);
    setPlan({ id: "none", limitTokens: null, weeklyLimitTokens: null });

    render(cardAt(inputs, NOW, undefined, officialStateAt(NOW)));
    const compact = screen.getByLabelText("计费窗口");
    expect(compact.querySelector('[data-probe="billing-compact"]')).not.toBeNull();
    expect(compact.querySelector('[data-probe="official-limits"]')?.textContent).toContain(
      "官方读数"
    );
    cleanup();

    setPlan({ id: "ultra", limitTokens: null, weeklyLimitTokens: null });
    render(cardAt(inputs, NOW, undefined, officialStateAt(NOW)));
    const ultra = screen.getByLabelText("计费窗口");
    expect(ultra.querySelector('[data-probe="billing-ultra"]')).not.toBeNull();
    expect(ultra.querySelector('[data-probe="official-limits"]')?.textContent).toContain(
      "官方读数"
    );
  });

  it("stale：不显示百分比，明说已回退估算", () => {
    const inputs = inputsOf([record(T0)]);
    const state = officialStateAt(NOW, { capturedAt: NOW - 6 * HOUR });
    render(cardAt(inputs, NOW, undefined, state));

    const row = screen.getByLabelText("计费窗口").querySelector('[data-probe="official-limits"]');
    expect(row?.getAttribute("data-official-status")).toBe("stale");
    expect(row?.textContent).toContain("官方读数已过期");
    expect(row?.textContent).toContain("已回退估算");
    expect(row?.textContent).not.toContain("42%");
  });

  it("expired：两个窗口都重置后只报状态，数字全部收起", () => {
    const inputs = inputsOf([record(T0)]);
    const seconds = Math.floor(NOW / 1000);
    const state = officialStateAt(NOW, {
      rateLimits: {
        fiveHour: { usedPercentage: 42, resetsAt: seconds - 60, overLimit: false },
        sevenDay: { usedPercentage: 31.5, resetsAt: seconds - 30, overLimit: false }
      }
    });
    render(cardAt(inputs, NOW, undefined, state));

    const row = screen.getByLabelText("计费窗口").querySelector('[data-probe="official-limits"]');
    expect(row?.getAttribute("data-official-status")).toBe("expired");
    expect(row?.textContent).toBe("官方窗口已重置，等待下一次捕获");
  });

  it("单窗口过期只藏该窗口，另一个仍显示", () => {
    const inputs = inputsOf([record(T0)]);
    const seconds = Math.floor(NOW / 1000);
    const state = officialStateAt(NOW, {
      rateLimits: {
        fiveHour: { usedPercentage: 42, resetsAt: seconds - 60, overLimit: false },
        sevenDay: { usedPercentage: 31.5, resetsAt: seconds + 3_600, overLimit: false }
      }
    });
    render(cardAt(inputs, NOW, undefined, state));

    const row = screen.getByLabelText("计费窗口").querySelector('[data-probe="official-limits"]');
    expect(row?.textContent).toContain("周 31.5%");
    expect(row?.textContent).not.toContain("5h 42%");
  });

  it("超过 100 的官方读数原样显示并标记", () => {
    const inputs = inputsOf([record(T0)]);
    const state = officialStateAt(NOW, {
      rateLimits: {
        fiveHour: { usedPercentage: 108, resetsAt: Math.floor(NOW / 1000) + 3_600, overLimit: true },
        sevenDay: null
      }
    });
    render(cardAt(inputs, NOW, undefined, state));

    const row = screen.getByLabelText("计费窗口").querySelector('[data-probe="official-limits"]');
    expect(row?.textContent).toContain("108%（超过 100%）");
  });

  it("absent / error / 未传状态时不渲染这一行", () => {
    const inputs = inputsOf([record(T0)]);
    for (const state of [
      undefined,
      { status: "absent" } as const,
      { status: "error" } as const,
      { status: "loading" } as const
    ]) {
      render(cardAt(inputs, NOW, undefined, state));
      expect(
        screen.getByLabelText("计费窗口").querySelector('[data-probe="official-limits"]')
      ).toBeNull();
      cleanup();
    }
  });

  it("rate_limits 为 null 时不渲染占位行", () => {
    const inputs = inputsOf([record(T0)]);
    render(cardAt(inputs, NOW, undefined, officialStateAt(NOW, { rateLimits: null })));
    expect(
      screen.getByLabelText("计费窗口").querySelector('[data-probe="official-limits"]')
    ).toBeNull();
  });
});
