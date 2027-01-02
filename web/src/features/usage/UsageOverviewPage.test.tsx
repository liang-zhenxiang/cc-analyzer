import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgesProvider } from "../../api/bridges";
import type { Bridges } from "../../api/types";
import { NotificationProvider } from "../../app/NotificationProvider";
import type { SessionMeta } from "../sessions/metadataCache";
import {
  resetSessionNotesForTest,
  setSessionNote
} from "../sessions/sessionNotes";
import { setSubscription } from "../settings/subscription";
import { UsageOverviewPage, type UsageView } from "./UsageOverviewPage";
import { getAlertInbox, resetAlertInboxForTest } from "./alertInbox";
import { resetAlertRulesForTest } from "./alertRules";
import { resetBudgetCalendarForTest, setMonthlyBudget } from "./budgetCalendar";
import { readAnomalyAlertedDates } from "./anomalyAlerts";
import { resetCostAnomalyAlertsForTest, readCostAnomalyAlertedDates } from "./costAnomaly";
import { resetCustomPricingForTest, setCustomPrice } from "./customPricing";
import { resetLimitAlertDeliveryForTest } from "./limitAlertDelivery";
import {
  readMonthlyBudgetAlertedKeys,
  resetMonthlyBudgetAlertsForTest
} from "./monthlyBudgetAlerts";
import {
  USAGE_SECTIONS,
  applyLensStore,
  createLensView,
  emptyLensStore,
  resetUsageLensForTest
} from "./usageLens";

/**
 * 长图排版由 `chronicleCard.test.ts` 自己覆盖；页面用例只关心「接线」——
 * canvas 在 jsdom 里没有真实实现，这里把 layout / draw 换成确定性桩，
 * 断言落在页面真正负责的那几步：读令牌、取值、交给 `fs.writeBinary`。
 */
vi.mock("./chronicleCard", () => ({
  CHRONICLE_CARD_WIDTH: 1080,
  chronicleCardLayout: vi.fn(() => ({ width: 1080, height: 1920, items: [] })),
  chronicleCardSvg: vi.fn(() => "<svg/>"),
  drawChronicleCard: vi.fn(),
  chronicleCardFileName: vi.fn(() => "故事长图-light.png")
}));

/**
 * The page is tested through the whole hook + aggregation stack on a fake
 * `~/.claude/projects` tree, with session timestamps placed a few hours before
 * `Date.now()` so they always land inside the 7-day window regardless of when
 * the test runs (the window follows the local calendar day by design).
 */

const PROJECTS_ROOT = "/home/tester/.claude/projects";

const pageSource = readFileSync(
  resolve(process.cwd(), "src/features/usage/UsageOverviewPage.tsx"),
  "utf8"
);

const pageCss = readFileSync(
  resolve(process.cwd(), "src/features/usage/UsageOverviewPage.module.css"),
  "utf8"
).replace(/\/\*[\s\S]*?\*\//g, "");

function cssRuleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^{}]*)\\}`).exec(pageCss);
  expect(match, `样式表里找不到 ${selector}`).not.toBeNull();
  return match![1];
}

/** 一条会话的两条记录，时间戳为绝对本地毫秒（Issue #342 的「今天」用例用）。 */
function sessionJsonlAt(assistantId: string, model: string, timestamp: number): string {
  return (
    JSON.stringify({
      type: "user",
      timestamp: new Date(timestamp).toISOString(),
      uuid: `${assistantId}-u`,
      message: { role: "user", content: "hi" }
    }) +
    "\n" +
    JSON.stringify({
      type: "assistant",
      timestamp: new Date(timestamp + 5_000).toISOString(),
      uuid: assistantId,
      message: {
        id: `msg-${assistantId}`,
        role: "assistant",
        model,
        content: [{ type: "text", text: "ok" }],
        usage: {
          input_tokens: 1000,
          output_tokens: 200,
          cache_creation_input_tokens: 3000,
          cache_read_input_tokens: 40000
        }
      }
    })
  );
}

function sessionJsonl(assistantId: string, model: string, msAgo: number): string {
  return sessionJsonlAt(assistantId, model, Date.now() - msAgo);
}

/** 指定 input token 数的会话（Issue #557 月预算提醒：1M sonnet input = $3.00）。 */
function sessionJsonlWithInputTokens(
  assistantId: string,
  timestamp: number,
  inputTokens: number,
  model = "claude-sonnet-4-5-20250929"
): string {
  return (
    JSON.stringify({
      type: "user",
      timestamp: new Date(timestamp).toISOString(),
      uuid: `${assistantId}-u`,
      message: { role: "user", content: "hi" }
    }) +
    "\n" +
    JSON.stringify({
      type: "assistant",
      timestamp: new Date(timestamp + 5_000).toISOString(),
      uuid: assistantId,
      message: {
        id: `msg-${assistantId}`,
        role: "assistant",
        model,
        content: [{ type: "text", text: "ok" }],
        usage: {
          input_tokens: inputTokens,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0
        }
      }
    })
  );
}

/** 追加一条 `cost-state`：用于「有工具记录的成本」这一分支的页面测试。 */
function sessionJsonlWithCostState(
  assistantId: string,
  model: string,
  msAgo: number,
  totalCostUSD: number
): string {
  const at = Date.now() - msAgo + 5_000;
  return (
    sessionJsonl(assistantId, model, msAgo) +
    "\n" +
    JSON.stringify({
      type: "cost-state",
      sessionId: assistantId,
      timestamp: new Date(at).toISOString(),
      totalCostUSD,
      startTime: at - 60_000,
      hasUnknownModelCost: false
    })
  );
}

/**
 * 一份带 `api-request` / `api-request-shape` 的会话：请求固定开销卡（#420）
 * 只在能关联到形状时出现。原文只在这里生成，解析层量完即丢。
 */
function sessionJsonlWithSetupTax(assistantId: string, timestamp: number): string {
  const iso = (ms: number) => new Date(ms).toISOString();
  return (
    [
      JSON.stringify({
        type: "api-request-shape",
        sessionId: assistantId,
        timestamp: iso(timestamp - 2_000),
        shapeHash: "shape-ui-test",
        shape: {
          system: [{ type: "text", text: "You are Claude Code." }],
          tools: [{ name: "Bash", description: "Runs a command.", input_schema: {} }]
        }
      }),
      JSON.stringify({
        type: "api-request",
        sessionId: assistantId,
        timestamp: iso(timestamp - 1_000),
        shapeHash: "shape-ui-test"
      }),
      JSON.stringify({
        type: "user",
        timestamp: iso(timestamp),
        uuid: `${assistantId}-u`,
        message: { role: "user", content: "hi" }
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: iso(timestamp + 5_000),
        uuid: `${assistantId}-a`,
        message: {
          id: `msg-${assistantId}`,
          role: "assistant",
          model: "claude-sonnet-4-5-20250929",
          content: [{ type: "text", text: "ok" }],
          usage: {
            input_tokens: 1000,
            output_tokens: 200,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0
          }
        }
      })
    ].join("\n") + "\n"
  );
}

/** 本地某天的正午（daysAgo=0 即今天）：无论测试在几点跑，都不会跨自然日。 */
function localNoon(daysAgo = 0): number {
  const date = new Date();
  date.setDate(date.getDate() - daysAgo);
  date.setHours(12, 0, 0, 0);
  return date.getTime();
}

function createUsageBridges(
  files: Record<string, string>,
  opts: { mtimes?: Record<string, number> } = {}
): Bridges {
  const byDir = new Map<string, string[]>();
  for (const path of Object.keys(files)) {
    const segments = path.split("/");
    const dir = segments.slice(0, -1).join("/");
    byDir.set(dir, [...(byDir.get(dir) ?? []), segments[segments.length - 1]]);
  }
  const projectDirs = [...byDir.keys()].filter((dir) => dir.startsWith(`${PROJECTS_ROOT}/`));

  // 快照导出走的正是生产里那条路：`dialog.savePath` 拿路径 → `fs.writeText` 写内容。
  // 默认一路成功；取消 / 写入失败由各用例按需覆写。
  const savePath = vi.fn(async () => "/tmp/cc-analyzer-usage.html");
  const writeText = vi.fn(async (path: string, contents: string) => {
    files[path] = contents;
  });
  // 长图导出走「savePath 拿路径 → writeBinary 写 base64」，与海报同一条路；
  // 这里只记账，不解码——用例断言的是交给宿主的那段 base64。
  const writeBinary = vi.fn(async (path: string, contentsBase64: string) => {
    files[path] = `base64:${contentsBase64}`;
  });

  return {
    fs: {
      homeDir: vi.fn(async () => "/home/tester"),
      appDataDir: vi.fn(async () => "/app-data"),
      readDir: vi.fn(async (path: string) =>
        path === PROJECTS_ROOT
          ? projectDirs.map((dir) => ({
              name: dir.slice(PROJECTS_ROOT.length + 1),
              is_dir: true,
              is_file: false
            }))
          : (byDir.get(path) ?? []).map((name) => ({ name, is_dir: false, is_file: true }))
      ),
      readText: vi.fn(async (path: string) => {
        const content = files[path];
        if (content === undefined) throw new Error(`文件不存在 ${path}`);
        return content;
      }),
      readHead: vi.fn(async (path: string) => files[path] ?? ""),
      writeText,
      writeBinary,
      stat: vi.fn(async (path: string) => ({
        is_file: true,
        size: (files[path] ?? "").length,
        mtime_ms: opts.mtimes?.[path] ?? 1_700_000_000_000
      }))
    },
    dialog: {
      saveText: vi.fn(async () => null),
      saveMarkdown: vi.fn(async () => null),
      savePath,
      openFile: vi.fn(async () => null)
    },
    updater: { appVersion: vi.fn(async () => "0.18.0") },
    events: { onSessionImport: vi.fn(async () => () => undefined) }
  } as unknown as Bridges;
}

function renderPage(
  bridges: Bridges,
  props: {
    onOpenSession?: (session: SessionMeta) => void;
    viewRequest?: { view: UsageView; nonce: number } | null;
    onViewRequestHandled?: () => void;
    codexRequest?: { path: string; nonce: number } | null;
    onCodexRequestHandled?: () => void;
  } = {}
) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <NotificationProvider>
      <BridgesProvider bridges={bridges}>{children}</BridgesProvider>
    </NotificationProvider>
  );
  return render(<UsageOverviewPage {...props} />, { wrapper });
}

function chartByName(name: string): HTMLElement {
  return screen.getByRole("img", { name });
}

/** The KPI tile that owns this label — numeric readouts are scoped to it.
 *  Round CC 起「周战报」的行头也叫「会话数 / 消息数」，限定 span（KPI 标签
 *  是瓦片里的 span，战报行头是 th），两块面板不会互抢。 */
function kpiTile(label: string): HTMLElement {
  return screen.getByText(label, { selector: "span" }).parentElement!;
}

afterEach(() => {
  vi.restoreAllMocks();
  setSubscription(false);
  resetCustomPricingForTest();
  resetBudgetCalendarForTest();
  resetAlertRulesForTest();
  resetAlertInboxForTest();
  resetLimitAlertDeliveryForTest();
  resetMonthlyBudgetAlertsForTest();
  resetCostAnomalyAlertsForTest();
  resetSessionNotesForTest();
  window.localStorage.clear();
  // 模块级视角缓存必须一起清：只清 localStorage 会让下一个用例继续
  // 读到上一个用例激活的视角，页面看起来「少了几个板块」。
  resetUsageLensForTest();
});

describe("UsageOverviewPage", () => {
  it("页头扫描进度使用 --text-secondary，不在浅底上掉到 4.5 以下", () => {
    expect(cssRuleBody(".progress")).toContain("color: var(--text-secondary)");
  });

  it("Issue #342：KPI 五列、今天副行与控件分隔线的样式", () => {
    // 五列固定（四格 + 今天）；今天没有记录也不能隐藏整格，否则会塌成四列。
    expect(cssRuleBody(".kpiRow")).toContain("repeat(5, minmax(0, 1fr))");
    // 副行与标签同档字号、更轻颜色，但独占数值下一行。
    expect(cssRuleBody(".kpiSub")).toContain("color: var(--text-tertiary)");
    expect(cssRuleBody(".kpiSub")).toContain("font-size: var(--fs-xs)");
    expect(cssRuleBody(".kpiSub")).toContain("grid-column: 1 / -1");
    // 分隔线：1px 竖线、20px 高、--border；两侧 12px gap 合计 24px。
    expect(cssRuleBody(".controlDivider")).toContain("width: 1px");
    expect(cssRuleBody(".controlDivider")).toContain("height: 20px");
    expect(cssRuleBody(".controlDivider")).toContain("background: var(--border)");
    expect(cssRuleBody(".headerControls")).toContain("gap: var(--sp-3)");
  });

  // 渲染整页 + 渐进扫描的集成用例：单跑 1–2s，全量并行（276 个文件、jsdom
  // 建立 276 次）时 5s 默认超时不够。显式放宽只作用于本用例，不动全局。
  it(
    "Issue #342：今天格读今天的会话/消息，后四格仍按所选范围",
    async () => {
    const bridges = createUsageBridges({
      // 今天正午：永远落在本地今天（不依赖测试运行的时刻）。
      // 路径/会话 id 必须独一份：解析缓存以 path+size+mtime 为键，复用别的
      // 用例的 path 会让缓存把「今天」的时间戳喂给那条用例（实测踩过）。
      [`${PROJECTS_ROOT}/-repo-today-kpi/today.jsonl`]: sessionJsonlAt(
        "today-kpi",
        "claude-sonnet-4-5-20250929",
        localNoon()
      ),
      // 三天前正午：在 30 天窗口内，但不属于今天。
      [`${PROJECTS_ROOT}/-repo-today-kpi/three-days-ago.jsonl`]: sessionJsonlAt(
        "three-days-ago",
        "claude-sonnet-4-5-20250929",
        localNoon(3)
      )
    });

    renderPage(bridges);
    const dashboard = await screen.findByRole("region", { name: "用量总览" });

    const kpiRow = dashboard.querySelector("div[class*='kpiRow']") as HTMLElement;
    // 五格：今天 + 原四格；脚注是 p，不是格。成本口径带（Issue #422）是
    // 第 6 个直接子 div，但它是整行注释、不是 KPI 格，按探针排除。
    expect(
      kpiRow.querySelectorAll(':scope > div:not([data-probe="kpi-cost-basis"])')
    ).toHaveLength(5);

    await waitFor(() =>
      expect(within(kpiTile("今天")).getByText("44,200")).toBeInTheDocument()
    );
    expect(within(kpiTile("今天")).getByText("1 个会话 · 2 条消息")).toBeInTheDocument();
    // 后四格口径不变：30 天窗口把两段都算进去。
    await waitFor(() =>
      expect(within(kpiTile("Tokens 总量")).getByText("88,400")).toBeInTheDocument()
    );
    expect(within(kpiTile("会话数")).getByText("2", { exact: true })).toBeInTheDocument();
    },
    15_000
  );

  it("Issue #342：今天没有记录时第一格显示 0，而不是空白或隐藏", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-today-kpi/yesterday.jsonl`]: sessionJsonlAt(
        "yesterday-only",
        "claude-sonnet-4-5-20250929",
        localNoon(1)
      )
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });

    // 窗口总量有数（昨天那段），但今天格必须是诚实的 0。
    await waitFor(() =>
      expect(within(kpiTile("Tokens 总量")).getByText("44,200")).toBeInTheDocument()
    );
    const today = kpiTile("今天");
    expect(within(today).getByText("0", { exact: true })).toBeInTheDocument();
    expect(within(today).getByText("0 个会话 · 0 条消息")).toBeInTheDocument();
  });

  it("Issue #342：视图组与范围组之间是 aria-hidden 的纯装饰分隔线", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl(
        "a2",
        "claude-sonnet-4-5-20250929",
        6 * 3_600_000
      )
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });

    const divider = document.querySelector('[data-probe="usage-controls-divider"]');
    expect(divider).not.toBeNull();
    expect(divider!.tagName).toBe("SPAN");
    expect(divider!.getAttribute("aria-hidden")).toBe("true");
    // 纯装饰不可聚焦，也不新增 Tab 停靠点。
    expect(divider!.hasAttribute("tabindex")).toBe(false);

    const viewGroup = screen.getByRole("tablist", { name: "总览视图" });
    const rangeGroup = screen.getByRole("tablist", { name: "时间范围" });
    expect(
      viewGroup.compareDocumentPosition(divider!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      divider!.compareDocumentPosition(rangeGroup) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("renders the KPI readouts with provenance badges and the snapshot date", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 6 * 3_600_000),
      [`${PROJECTS_ROOT}/-repo-beta/bbb.jsonl`]: sessionJsonl("b2", "claude-opus-4-1-20250805", 5 * 3_600_000)
    });

    renderPage(bridges);

    const dashboard = await screen.findByRole("region", { name: "用量总览" });
    // Two sessions × (1000 + 200 + 3000 + 40000) tokens, 2 sessions, 4 messages.
    await waitFor(() => expect(within(kpiTile("Tokens 总量")).getByText("88,400")).toBeInTheDocument());
    expect(within(kpiTile("会话数")).getByText("2")).toBeInTheDocument();
    expect(within(kpiTile("消息数")).getByText("4")).toBeInTheDocument();

    // 读自日志是默认事实：Issue #339 起 KPI 行不再挂三枚同义绿点。
    const kpiRow = dashboard.querySelector("div[class*='kpiRow']");
    expect(kpiRow).not.toBeNull();
    expect(within(kpiRow as HTMLElement).queryAllByText("读自日志")).toHaveLength(0);
    // 唯一保留的估算圆点必须钉在第一行右列（`.kpiSource`），不能落到第三行。
    expect(
      (kpiRow as HTMLElement).querySelector('[class*="kpiSource"] [aria-label^="数据来源：按定价快照估算"]')
    ).not.toBeNull();
    // 「按定价快照估算」的徽章至少一枚（KPI 的估算成本）；消耗日历的色深
    // 口径也是估算（Round V），面板 actions 上会再多一枚——这里只锁「在场」。
    expect((await within(dashboard).findAllByText("按定价快照估算")).length).toBeGreaterThanOrEqual(1);
    // 免责说明收在 KPI 卡底部的跨列脚注里，日期仍是看得见的正文。
    // Issue #429 的成本归因卡也带一条同口径的定价说明，所以这里收进 KPI 行，
    // 避免两处（各自合法）的脚注在整页范围内撞成「同名多元素」。
    expect(within(kpiRow as HTMLElement).getByText(/定价快照（\d{4}-\d{2}-\d{2}）/)).toBeInTheDocument();
    expect(within(kpiRow as HTMLElement).getByText(/不是账单/)).toBeInTheDocument();
  });

  it("请求固定开销卡插在「工具与 Skill」之前，报告请求覆盖率", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-setup-tax/ui.jsonl`]: sessionJsonlWithSetupTax(
        "setup-tax-ui",
        Date.now() - 3_600_000
      )
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });

    const card = await screen.findByRole(
      "region",
      { name: "请求固定开销" },
      { timeout: 15_000 }
    );
    expect(document.querySelector('[data-probe="setup-tax"]')).not.toBeNull();
    // 一条请求、一种形状 → 100% 关联。
    expect(card.textContent).toContain("1 条请求 · 全部关联");
    // 估算永远带「约」与区间写法；这里只有一种形状，low/high 由字符量决定。
    expect(card.querySelector('[data-probe="setup-tax-estimate"]')!.getAttribute("aria-label")).toMatch(
      /^约 [\d,]+ 到 [\d,]+ token，估算$/
    );
    // 实测样本只有 1 个会话：不并列。
    expect(card.textContent).toContain("实测样本不足（1 个会话），不并列。");

    const census = screen.getByRole("region", { name: "工具与 Skill" });
    expect(
      card.compareDocumentPosition(census) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("switches the trend between 30 and 7 days", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 6 * 3_600_000)
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });

    const trend = chartByName("每日 Token 消耗趋势");
    // The persisted default is 30 days; zero-filled days still draw their
    // flat bar, so the range is exactly N points.
    await waitFor(() => expect(trend.querySelectorAll("rect")).toHaveLength(30));

    await userEvent.click(screen.getByRole("tab", { name: "近 7 天" }));
    await waitFor(() => expect(trend.querySelectorAll("rect")).toHaveLength(7));
  });

  it("isolates one token class in the trend", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 6 * 3_600_000)
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });

    const trend = chartByName("每日 Token 消耗趋势");
    await waitFor(() => expect(trend.querySelectorAll("rect").length).toBeGreaterThan(0));

    await userEvent.click(screen.getByRole("tab", { name: "缓存读取" }));
    // Only the cache-read counter: one assistant record → the lone day's bar
    // tooltip reads 40,000 (the whole-session figure would be 44,200).
    await waitFor(() => expect(trend.textContent).toContain("40,000"));
    expect(trend.textContent).not.toContain("44,200");
    expect(screen.getByRole("tab", { name: "缓存读取" })).toHaveAttribute("aria-selected", "true");
  });

  it("shows distributions and the hourly heatmap", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 6 * 3_600_000),
      [`${PROJECTS_ROOT}/-repo-beta/bbb.jsonl`]: sessionJsonl("b2", "claude-haiku-4-5-20251001", 5 * 3_600_000)
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });

    // Distributions and the heatmap render EmptyState until the progressive
    // scan publishes, so wait for their data ink rather than asserting at once.
    await waitFor(() =>
      expect(chartByName("按项目分布").querySelectorAll("rect").length).toBeGreaterThan(0)
    );
    expect(chartByName("按模型分布")).toBeInTheDocument();
    expect(chartByName("活跃时段热力图")).toBeInTheDocument();

    const projects = chartByName("按项目分布");
    // 标签是会话真实 cwd 的末段（夹具里没有 cwd，退回目录名本身）。
    expect(projects.textContent).toContain("-repo-alpha");
    expect(projects.textContent).toContain("-repo-beta");
    // Issue #447：纯 Claude 窗口不出现来源标注或来源口径带，行为不变。
    expect(projects.textContent).not.toContain("含 Codex");
    expect(document.querySelector('[data-probe="kpi-source-basis"]')).toBeNull();
    expect(document.querySelector('[data-probe="project-source-note"]')).toBeNull();

    // The stacked bar's legend prints the model family and version as readable
    // text; the raw id stays in the tooltip so nothing is lost. Scope to the
    // 「按模型分布」panel: other panels (F1 flow's SVG tspans, the model cost
    // trend legend) print the same model names.
    const modelPanel = screen
      .getByRole("heading", { name: "按模型分布" })
      .closest("section")!;
    expect(within(modelPanel).getByText("Sonnet 4.5", { selector: "span" })).toBeInTheDocument();
    expect(within(modelPanel).getByText("Haiku 4.5", { selector: "span" })).toBeInTheDocument();
    // select 的 option 也带同名 title（Round HH 后页面里多了模型下拉），
    // getByTitle 不认 selector——用 querySelector 直接锚图例 span。
    expect(
      modelPanel.querySelector('span[title="claude-sonnet-4-5-20250929"]')
    ).not.toBeNull();
  });

  it("renders the F1 flow diagram with the project → model → counter layers", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 6 * 3_600_000),
      [`${PROJECTS_ROOT}/-repo-beta/bbb.jsonl`]: sessionJsonl("b2", "claude-haiku-4-5-20251001", 5 * 3_600_000)
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });

    expect(screen.getByRole("heading", { name: "Token 流向" })).toBeInTheDocument();
    const flow = await screen.findByRole("img", { name: /^Token 从 2 个项目流向 2 个模型/ });
    await waitFor(() => expect(flow.querySelectorAll("[data-flow-link]").length).toBeGreaterThan(0));
  });

  it("switches the activity panel between the heatmap and the clock", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 6 * 3_600_000),
      [`${PROJECTS_ROOT}/-repo-beta/bbb.jsonl`]: sessionJsonl("b2", "claude-haiku-4-5-20251001", 5 * 3_600_000)
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });
    await waitFor(() => expect(chartByName("活跃时段热力图")).toBeInTheDocument());

    await userEvent.click(screen.getByRole("tab", { name: "时钟" }));
    expect(screen.queryByRole("img", { name: "活跃时段热力图" })).toBeNull();
    expect(screen.getByRole("img", { name: /活跃时段时钟/ })).toBeInTheDocument();
    // Switching views keeps the same hourly source: the peak keeps its hour.
    expect(screen.getByText("峰值")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("tab", { name: "热力图" }));
    await waitFor(() => expect(chartByName("活跃时段热力图")).toBeInTheDocument());
    expect(screen.queryByRole("img", { name: /活跃时段时钟/ })).toBeNull();
  });

  it("flags unknown models instead of pricing them at zero", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 6 * 3_600_000),
      [`${PROJECTS_ROOT}/-repo-beta/bbb.jsonl`]: sessionJsonl("b2", "gpt-unknown-9", 5 * 3_600_000)
    });

    renderPage(bridges);

    const dashboard = await screen.findByRole("region", { name: "用量总览" });
    // The note's text is interpolated around the token figure, so match a regex.
    await waitFor(() =>
      expect(within(dashboard).getByText(/部分会话未知价/)).toBeInTheDocument()
    );
    // The known model is still priced; the unknown one's tokens are named.
    expect(within(dashboard).getByText(/约 44,200 token 未计入/)).toBeInTheDocument();
  });

  it("自定义价改变 KPI 成本并挂出「含自定义价」（Issue #487）", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-custom-pricing/aaa.jsonl`]: sessionJsonl(
        "custom-2",
        "deepseek-chat",
        6 * 3_600_000
      )
    });

    renderPage(bridges);
    const dashboard = await screen.findByRole("region", { name: "用量总览" });
    // 还没填价：成本不把未知模型算成 0，脚注明说「部分会话未知价」。
    await waitFor(() =>
      expect(within(dashboard).getByText(/部分会话未知价/)).toBeInTheDocument()
    );
    expect(within(kpiTile("估算成本")).getByText("$0.00")).toBeInTheDocument();
    expect(document.querySelector('[data-probe="kpi-custom-pricing"]')).toBeNull();

    // 在设置里保存一个单价（这里直接写同一个 store，等价于设置面板的保存）。
    // 1,000 input token × $100 / 百万 = $0.10。
    act(() => {
      setCustomPrice("deepseek-chat", {
        input: 100,
        output: 0,
        cacheCreation: 0,
        cacheRead: 0
      });
    });

    await waitFor(() =>
      expect(within(kpiTile("估算成本")).getByText("$0.10")).toBeInTheDocument()
    );
    expect(document.querySelector('[data-probe="kpi-custom-pricing"]')).toHaveTextContent(
      "含自定义价"
    );
    expect(
      within(dashboard).getByText(/含自定义价模型：deepseek-chat/)
    ).toBeInTheDocument();
  });

  it("只有计算口径时不渲染成本口径带：与 KPI 脚注重复的信息不占首屏", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl(
        "a2",
        "claude-sonnet-4-5-20250929",
        6 * 3_600_000
      )
    });

    renderPage(bridges);

    const dashboard = await screen.findByRole("region", { name: "用量总览" });
    // 等扫描发布：有数据且全部可定价，此时不能出现口径带。
    await waitFor(() =>
      expect(within(kpiTile("Tokens 总量")).getByText("44,200")).toBeInTheDocument()
    );
    expect(dashboard.querySelector('[data-probe="kpi-cost-basis"]')).toBeNull();
    expect(within(dashboard).queryByRole("group", { name: /成本口径/ })).toBeNull();
  });

  it("有工具记录的成本时渲染成本口径带", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonlWithCostState(
        "a2",
        "claude-sonnet-4-5-20250929",
        6 * 3_600_000,
        0.84
      )
    });

    renderPage(bridges);

    const band = await screen.findByRole("group", { name: /成本口径/ }, { timeout: 15_000 });
    expect(band).toHaveAttribute("data-probe", "kpi-cost-basis");
    expect(within(band).getByText("记录 100%")).toBeInTheDocument();
  });

  it("成本口径带：三类占比按 token 相加为 100%，主读数一个字都不改", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl(
        "a2",
        "claude-sonnet-4-5-20250929",
        6 * 3_600_000
      ),
      [`${PROJECTS_ROOT}/-repo-beta/bbb.jsonl`]: sessionJsonl("b2", "gpt-unknown-9", 5 * 3_600_000)
    });

    renderPage(bridges);

    const dashboard = await screen.findByRole("region", { name: "用量总览" });
    const band = await within(dashboard).findByRole("group", { name: /成本口径/ });
    expect(band).toHaveAttribute("data-probe", "kpi-cost-basis");
    expect(within(band).getByText("按 token 占比 · 不是金额占比")).toBeInTheDocument();

    const items = [...band.querySelectorAll<HTMLElement>('[data-probe="kpi-cost-basis-item"]')];
    expect(items.map((item) => item.getAttribute("data-basis"))).toEqual([
      "recorded",
      "calculated",
      "unpriced"
    ]);
    // 原始占比（0..1）三项相加为 1；显示整数之和恒为 100（最大余数法）。
    const shares = items.map((item) => Number(item.getAttribute("data-share")));
    expect(shares.reduce((sum, share) => sum + share, 0)).toBeCloseTo(1, 10);
    const percents = items.map((item) => {
      const match = /(\d+)%/.exec(item.textContent ?? "");
      return match ? Number(match[1]) : NaN;
    });
    expect(percents.reduce((sum, percent) => sum + percent, 0)).toBe(100);

    // 零值不写成一句「0 个会话」。
    expect(items[0].textContent).toContain("记录 0%");
    expect(items[0].textContent).not.toContain("0 个会话");
    // 分隔符带空格：`% ·` 而不是 `%·`（视觉间距与读到的字符串是同一份文本）。
    expect(items[1].textContent).toContain("计算 50% · 1 个会话");
    expect(items[2].textContent).toContain("无法定价 50% · 1 个会话 · 约 44,200 token");
    expect(band.textContent).toContain("本窗口没有任何会话带成本记录");

    // 条形只是装饰，读数在图例里。
    expect(band.querySelector('[data-probe="kpi-cost-basis-bar"]')).toHaveAttribute(
      "aria-hidden",
      "true"
    );
    // KPI 主数字与标签不动：仍叫「估算成本」，仍是原来的金额。
    expect(within(kpiTile("估算成本")).getByText("$0.03")).toBeInTheDocument();
  });

  it("订阅声明只给 KPI 金额挂一枚文字标签，数字不变成 $0.00", async () => {
    setSubscription(true);
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl(
        "a2",
        "claude-sonnet-4-5-20250929",
        6 * 3_600_000
      )
    });

    renderPage(bridges);

    await screen.findByRole("region", { name: "用量总览" });
    await waitFor(() => expect(within(kpiTile("估算成本")).getByText("$0.03")).toBeInTheDocument());
    const tag = within(kpiTile("估算成本")).getByText("订阅内 · 边际成本 $0");
    expect(tag).toHaveAttribute("data-probe", "cost-subscription-tag");
    // 金额仍是 API 标价，不是订阅边际成本。
    expect(within(kpiTile("估算成本")).queryByText("$0.00")).toBeNull();
  });

  it("guides to the analyzer when there is nothing to scan", async () => {
    const bridges = createUsageBridges({});
    // No project directories at all: readDir of the projects root is empty.
    bridges.fs.readDir = vi.fn(async () => []) as typeof bridges.fs.readDir;

    renderPage(bridges);

    expect(await screen.findByText("还没有可统计的会话")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "用量总览" })).not.toBeInTheDocument();
  });

  it("Claude 目录读取失败但 Codex 有数据：展示 Codex 用量而不是错误态（Issue #445）", async () => {
    const at = Date.now() - 3_600_000;
    const iso = (ms: number) => new Date(ms).toISOString();
    const codexPath = "/home/tester/.codex/sessions/rollout-page-1.jsonl";
    const scripts = [
      JSON.stringify({
        type: "session_meta",
        timestamp: iso(at),
        payload: { session_id: "codex-page-1", cwd: "/repo/codex-page", git: { branch: "main" } }
      }),
      JSON.stringify({
        type: "turn_context",
        timestamp: iso(at + 1_000),
        payload: { model: "gpt-5-codex", cwd: "/repo/codex-page" }
      }),
      JSON.stringify({
        type: "token_usage_record",
        timestamp: iso(at + 5_000),
        payload: {
          usage: {
            input_tokens: 10_000,
            cached_input_tokens: 2_000,
            cache_write_input_tokens: 0,
            output_tokens: 500,
            reasoning_output_tokens: 200,
            total_tokens: 10_500
          }
        }
      })
    ].join("\n");
    const bridges = createUsageBridges(
      { [codexPath]: scripts },
      // 近期 Codex 文件（Issue #539）：第一段就发布，不必等后台补全。
      { mtimes: { [codexPath]: Date.now() } }
    );
    const baseReadDir = bridges.fs.readDir;
    bridges.fs.readDir = vi.fn(async (path: string) => {
      if (path === PROJECTS_ROOT) throw new Error("ENOENT: no such file or directory");
      return baseReadDir(path);
    }) as typeof bridges.fs.readDir;

    renderPage(bridges);

    // Claude 侧失败不该把独立来源的数据一起藏掉。
    expect(await screen.findByRole("region", { name: "用量总览" })).toBeInTheDocument();
    expect(await screen.findByRole("img", { name: "按项目分布" })).toHaveTextContent("codex-page");
    expect(screen.queryByRole("alert")).toBeNull();

    // Issue #447：来源可见。项目行标明「含 Codex」，KPI 下方给出窗口占比。
    expect(screen.getByRole("img", { name: "按项目分布" })).toHaveTextContent("含 Codex 100%");
    expect(document.querySelector('[data-probe="project-source-note"]')).toHaveTextContent(
      "来源拆分：codex-page 全部来自 Codex。"
    );
    expect(document.querySelector('[data-probe="kpi-source-basis"]')).not.toBeNull();
    expect(screen.getByText(/本窗口 100% token 来自 Codex/)).toBeInTheDocument();
  });

  it("报错时给出可重试的错误态，而不是把原始错误串当正文", async () => {
    const bridges = createUsageBridges({});
    const raw =
      "扫描会话列表失败: Error: E2E 虚拟文件系统: readDir 遇到未声明的路径 " +
      "/Users/e2e/.claude/projects。请在夹具里声明它——静默返回空数组会把夹具错误伪装成成功缺陷。";
    bridges.fs.readDir = vi.fn(async () => {
      throw new Error(raw);
    }) as typeof bridges.fs.readDir;

    renderPage(bridges);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("会话列表读取失败");
    // 正文里没有绝对路径，也没有写给维护者的话。
    expect(alert.textContent).not.toContain("/Users/");
    expect(alert.textContent).not.toContain("夹具");
    expect(alert.innerHTML).not.toContain("/Users/");
    // 无重试的错误提示等于让用户自己去找刷新按钮，而那个按钮在另一个标签里。
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
  });

  it("错误态的重试真的重新扫描一次", async () => {
    const user = userEvent.setup();
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 3_600_000)
    });
    let fail = true;
    const readDir = bridges.fs.readDir;
    bridges.fs.readDir = vi.fn(async (path: string) => {
      if (fail && path === PROJECTS_ROOT) throw new Error("扫描失败");
      return readDir(path);
    }) as typeof bridges.fs.readDir;

    renderPage(bridges);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("会话列表读取失败");

    fail = false;
    await user.click(screen.getByRole("button", { name: "重试" }));

    // 重试成功后回到仪表盘本体——错误态与数据不该同屏。
    expect(await screen.findByRole("region", { name: "用量总览" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("导出快照按钮只在用量档出现，锚点与进度行同处页头", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 3_600_000)
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });

    const button = await screen.findByRole("button", { name: "导出用量快照（单文件 HTML）" });
    expect(button).toHaveTextContent("导出快照");
    // 真机门禁靠这两个锚点判「按钮在进度文本右侧且不重叠」。
    expect(button).toHaveAttribute("data-probe", "usage-snapshot-export");
    const progress = document.querySelector('[data-probe="usage-progress"]');
    expect(progress).not.toBeNull();
    await waitFor(() => expect(button).not.toBeDisabled());

    // 错误档描述的不是同一个视图，快照入口不该在那里出现。
    await userEvent.click(screen.getByRole("tab", { name: "错误" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "导出用量快照（单文件 HTML）" })).toBeNull()
    );
    expect(document.querySelector('[data-probe="usage-progress"]')).not.toBeNull();
  });

  it("扫描中途禁用导出，并用 title 说明原因", async () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 8; index += 1) {
      files[`${PROJECTS_ROOT}/-repo-alpha/session-${index}.jsonl`] = sessionJsonl(
        `s${index}`,
        "claude-sonnet-4-5-20250929",
        (index + 1) * 3_600_000
      );
    }
    // 第 9 个会话永远读不完：扫描停在「已发布 8 条、还剩 1 条」。页面已经能渲染
    // 仪表盘，但扫描态仍在——那正是按钮必须禁用、且必须说明原因的那一刻。
    files[`${PROJECTS_ROOT}/-repo-alpha/hangs.jsonl`] = sessionJsonl(
      "hang",
      "claude-sonnet-4-5-20250929",
      3_600_000
    );
    const bridges = createUsageBridges(files);
    const readText = bridges.fs.readText;
    bridges.fs.readText = vi.fn(async (path: string) => {
      if (path.endsWith("hangs.jsonl")) return new Promise<string>(() => undefined);
      return readText(path);
    }) as typeof bridges.fs.readText;

    renderPage(bridges);

    const button = await screen.findByRole("button", { name: "导出用量快照（单文件 HTML）" });
    await waitFor(() => expect(button).toBeDisabled());
    expect(button).toHaveAttribute("title", "正在扫描会话，扫描完成后可导出");
    expect(screen.getByText(/正在读取 \d+\/9 个会话/)).toBeInTheDocument();
  });

  it("导出快照：文件名与扩展名交给保存对话框，产物写入那个路径", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 6 * 3_600_000)
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });
    const button = await screen.findByRole("button", { name: "导出用量快照（单文件 HTML）" });
    await waitFor(() => expect(button).not.toBeDisabled());

    await userEvent.click(button);

    const savePath = vi.mocked(bridges.dialog.savePath);
    await waitFor(() => expect(savePath).toHaveBeenCalledTimes(1));
    const [defaultName, options] = savePath.mock.calls[0];
    expect(defaultName).toMatch(/^cc-analyzer-usage-\d{4}-\d{2}-\d{2}\.html$/);
    expect(options.extensions).toEqual(["html"]);
    expect(options.title).toContain("用量快照");

    const writeText = vi.mocked(bridges.fs.writeText);
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    const written = writeText.mock.calls.filter(([path]) => path.endsWith(".html"));
    expect(written).toHaveLength(1);
    const [path, contents] = written[0];
    expect(path).toBe("/tmp/cc-analyzer-usage.html");
    // 自包含的单文件文档：KPI 正文在场，且没有完整路径漏出来（隐私红线）。
    expect(contents).toContain("<!doctype html>");
    expect(contents).toContain("Tokens 总量");
    expect(contents).not.toContain("/home/tester");
    expect(contents).not.toContain(".jsonl");
    // 成功给一条与按钮同名的 toast。
    expect(await screen.findByText("已导出用量快照")).toBeInTheDocument();
  });

  it("用户取消保存时不写文件、不报错、不提示", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 3_600_000)
    });
    vi.mocked(bridges.dialog.savePath).mockResolvedValue(null);

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });
    const button = await screen.findByRole("button", { name: "导出用量快照（单文件 HTML）" });
    await waitFor(() => expect(button).not.toBeDisabled());

    await userEvent.click(button);

    const savePath = vi.mocked(bridges.dialog.savePath);
    await waitFor(() => expect(savePath).toHaveBeenCalledTimes(1));
    // 元数据缓存那条 writeText 不算数：只数写进 .html 的那一次。
    const writeText = vi.mocked(bridges.fs.writeText);
    expect(writeText.mock.calls.filter(([path]) => path.endsWith(".html"))).toHaveLength(0);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/导出失败/)).toBeNull();
    expect(screen.queryByText("已导出用量快照")).toBeNull();
    expect(button).not.toBeDisabled();
  });

  it("写入失败时就地给出可见错误，并放出错误 toast", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 3_600_000)
    });
    bridges.fs.writeText = vi.fn(async (path: string) => {
      if (path.endsWith(".html")) throw new Error("磁盘只读");
    }) as typeof bridges.fs.writeText;

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });
    const button = await screen.findByRole("button", { name: "导出用量快照（单文件 HTML）" });
    await waitFor(() => expect(button).not.toBeDisabled());

    await userEvent.click(button);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("导出失败：Error: 磁盘只读");
    // 失败不是卡死：按钮要复原，用户可以换一个路径再试。
    await waitFor(() => expect(button).not.toBeDisabled());
  });

  it("区间内 0 会话不禁用：导出的是「这个区间没有记录」这份正确产物", async () => {
    // 默认档位是近 30 天；这条会话在 40 天前——本机有数据，所选区间没有。
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/old.jsonl`]: sessionJsonl(
        "old",
        "claude-sonnet-4-5-20250929",
        40 * 24 * 3_600_000
      )
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });
    const button = await screen.findByRole("button", { name: "导出用量快照（单文件 HTML）" });
    // 扫描结束、区间为空，都不是禁用的理由：空态文档是一份正确产物。
    await waitFor(() => expect(button).not.toBeDisabled());
    expect(screen.getByText("近 30 天内 0 个会话纳入统计")).toBeInTheDocument();

    await userEvent.click(button);

    const writeText = vi.mocked(bridges.fs.writeText);
    await waitFor(() =>
      expect(writeText.mock.calls.filter(([path]) => path.endsWith(".html"))).toHaveLength(1)
    );
    const [, contents] = writeText.mock.calls.find(([path]) => path.endsWith(".html"))!;
    expect(contents).toContain("所选区间内没有会话记录");
    // 没有记录时成本是「未知」，不是 $0.00。
    expect(contents).not.toContain("$0.0000");
  });

  it("快照的「本窗口消耗」与屏幕上表盘读数逐字一致（同源证明）", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl(
        "a2",
        "claude-sonnet-4-5-20250929",
        6 * 3_600_000
      )
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });
    const button = await screen.findByRole("button", { name: "导出用量快照（单文件 HTML）" });
    await waitFor(() => expect(button).not.toBeDisabled());

    // 屏幕上表盘中心那个数（1000 + 200 + 3000 + 40000 = 44,200）。
    const gauge = document.querySelector('[data-probe="gauge"]');
    expect(gauge).not.toBeNull();
    const centerValue = gauge!.querySelector("text")!.textContent;
    expect(centerValue).toBe("44,200");

    await userEvent.click(button);

    const writeText = vi.mocked(bridges.fs.writeText);
    await waitFor(() =>
      expect(writeText.mock.calls.filter(([path]) => path.endsWith(".html"))).toHaveLength(1)
    );
    const [, contents] = writeText.mock.calls.find(([path]) => path.endsWith(".html"))!;
    // 同一条 readouts 既喂表盘也喂快照：文件里的读数必须与屏幕上逐字相同。
    expect(contents).toContain(`<dt>本窗口消耗</dt><dd>${centerValue} token</dd>`);
  });

  it("页面只装一处计费读数：useBillingReadouts 只调用一次（结构性守卫）", () => {
    // 同一份 readouts 同时喂计费卡与「导出快照」——再冒出一处就是第二套窗口数学。
    expect(pageSource.match(/useBillingReadouts\(/g) ?? []).toHaveLength(1);
    // 卡是展示型组件：页面把 readouts 传下去，不再自己切窗口。
    expect(pageSource).toContain("<BillingWindowCard");
    expect(pageSource).toContain("readouts={readouts}");
    // 官方快照同样由页面读一次再传下去：卡不新开 I/O。
    expect(pageSource).toContain("officialLimits={officialLimits}");
  });

  it("页面不自己算归因：源码里没有 attributeQuota 调用（结构性守卫）", () => {
    // 归因与窗口数学一样只有一份，住在 `billingReadoutsOf`；页面只能经 readouts 拿。
    expect(pageSource).not.toMatch(/\battributeQuota\s*\(/);
  });

  it("分段项是「用量 | 对照 | 里程碑 | 错误 | 年报 | 实验室」；里程碑档吃同一份扫描、且不渲染时间范围控件", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 6 * 3_600_000),
      [`${PROJECTS_ROOT}/-repo-alpha/bbb.jsonl`]: sessionJsonl("b2", "claude-sonnet-4-5-20250929", 5 * 3_600_000)
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });

    // 顺序即契约（R1）：视图身份在前，其余档并列；实验室是「读法的集合」，
    // 故事是把读数串起来的叙事，两者依次排在最后。
    const viewTabs = within(screen.getByRole("tablist", { name: "总览视图" })).getAllByRole("tab");
    expect(viewTabs.map((tab) => tab.textContent)).toEqual([
      "用量",
      "对照",
      "里程碑",
      "错误",
      "年报",
      "实验室",
      "故事",
      "项目"
    ]);
    // 区间控件与扫描进度行两档共用；里程碑档把它撤掉（摆一个不起作用的控件更坏）。
    expect(screen.getByRole("tablist", { name: "时间范围" })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("tab", { name: "里程碑" }));

    expect(await screen.findByText(/全部已扫描的会话纳入统计/)).toBeInTheDocument();
    // 里程碑吃的是同一份全历史 inputs：两条会话，一个不少、也不重算。
    expect(screen.getByText(/共 2 个/)).toBeInTheDocument();
    expect(document.querySelectorAll('[data-probe="milestones-group"]')).toHaveLength(3);
    expect(screen.queryByRole("tablist", { name: "时间范围" })).toBeNull();
    // 进度行按档分叉（右簇位置不动）。
    expect(screen.getByText("全部 2 个已扫描会话纳入统计")).toBeInTheDocument();
  });

  it("八个视图 tab 各带一句 title，说明「切过去看什么」；控件名与分档结构不变（Issue #354）", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 3_600_000)
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });

    // 控件名仍是「总览视图」：title 只是补充说明，不替换无障碍名。
    const group = screen.getByRole("tablist", { name: "总览视图" });
    const tabs = within(group).getAllByRole("tab");
    expect(tabs.map((tab) => tab.getAttribute("title"))).toEqual([
      "这段时间用了多少：读数、趋势与分布",
      "并排比较两个时间段：读数、分布与日趋势",
      "全历史里值得记住的第一次与最大值",
      "工具失败的时间线与聚类档案",
      "按年回看：逐月卡与全年排行",
      "十几种额外的读法：指纹、热力、流向、擂台…",
      "把窗口内的数字写成一篇可读的叙事",
      "回到某个项目前该知道什么：上次做到哪、钱花在哪个分支、命令与坑"
    ]);
    // 分档本身没动：仍是 8 个，名字就是可见标签。
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      "用量",
      "对照",
      "里程碑",
      "错误",
      "年报",
      "实验室",
      "故事",
      "项目"
    ]);
  });

  it("年报档（E4）：第 4 档渲染整年卡片、隐藏时间范围控件、不新增 I/O", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 3_600_000)
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });
    const readDir = vi.mocked(bridges.fs.readDir);
    await waitFor(() => expect(readDir).toHaveBeenCalled());
    const before = readDir.mock.calls.length;

    await userEvent.click(screen.getByRole("tab", { name: "年报" }));

    // 年度探针 = 整档的落点；六张卡在场（数据来自同一份全历史 inputs）。
    const report = await waitFor(() => {
      const node = document.querySelector('[data-probe="year-report"]');
      if (node === null) throw new Error("年报还没渲染");
      return node as HTMLElement;
    });
    expect(within(report).getAllByRole("region")).toHaveLength(6);
    // 「近 N 天」对年报不生效——控件撤掉，而不是摆着不管用。
    expect(screen.queryByRole("tablist", { name: "时间范围" })).toBeNull();
    // 进度行按档分叉，说清是全历史口径。
    expect(screen.getByText("全部 1 个已扫描会话纳入年度统计")).toBeInTheDocument();
    // 年报不导出（规格 §10.3）：快照按钮只在用量档。
    expect(screen.queryByRole("button", { name: /导出用量快照/ })).toBeNull();
    // 切档不触发重扫（R1）。
    expect(readDir.mock.calls.length).toBe(before);
  });

  it("故事档（Chronicle）：章节与导出入口在场，区间控件保留", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("c1", "claude-sonnet-4-5-20250929", 3 * 86_400_000),
      [`${PROJECTS_ROOT}/-repo-beta/bbb.jsonl`]: sessionJsonl("c2", "claude-sonnet-4-5-20250929", 2 * 86_400_000),
      [`${PROJECTS_ROOT}/-repo-alpha/ccc.jsonl`]: sessionJsonl("c3", "claude-opus-4-1", 86_400_000)
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });

    await userEvent.click(screen.getByRole("tab", { name: "故事" }));

    const story = await screen.findByRole("region", { name: "数据故事" });
    // 三个会话跨两天、两个项目、两种模型：足够撑起一篇文章（<3 章会走空态）。
    expect(story.querySelectorAll("[data-chapter-id]").length).toBeGreaterThanOrEqual(3);
    expect(within(story).getAllByRole("heading", { level: 3 }).length).toBeGreaterThanOrEqual(3);
    // 故事吃「近 N 天」，区间控件保留；导出入口在结尾。
    expect(screen.getByRole("tablist", { name: "时间范围" })).toBeInTheDocument();
    expect(document.querySelector('[data-probe="chronicle-export"]')).not.toBeNull();
    // 长图出口与 Markdown 并列（按钮禁用与否取决于桥接能力，不在这一条断言）。
    expect(document.querySelector('[data-probe="chronicle-export-card"]')).not.toBeNull();
  });

  it("故事档：导出长图把 PNG base64 交给 writeBinary", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("d1", "claude-sonnet-4-5-20250929", 3 * 86_400_000),
      [`${PROJECTS_ROOT}/-repo-beta/bbb.jsonl`]: sessionJsonl("d2", "claude-sonnet-4-5-20250929", 2 * 86_400_000),
      [`${PROJECTS_ROOT}/-repo-alpha/ccc.jsonl`]: sessionJsonl("d3", "claude-opus-4-1", 86_400_000)
    });
    // jsdom 没有真实 canvas：桩住「取上下文」与「导出 dataURL」，让页面走过
    // 与生产一致的那几步（创建画布 → draw → toDataURL → savePath → writeBinary）。
    const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      {} as unknown as CanvasRenderingContext2D
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      `data:image/png;base64,${PNG_BASE64}`
    );
    vi.mocked(bridges.dialog.savePath).mockResolvedValueOnce("/tmp/story-light.png");

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });
    await userEvent.click(screen.getByRole("tab", { name: "故事" }));
    await screen.findByRole("region", { name: "数据故事" });

    await userEvent.click(screen.getByRole("button", { name: "导出长图（PNG）" }));

    await waitFor(() => expect(bridges.fs.writeBinary).toHaveBeenCalledTimes(1));
    const [path, base64] = vi.mocked(bridges.fs.writeBinary!).mock.calls[0];
    expect(path).toBe("/tmp/story-light.png");
    // PNG 魔数：交给宿主的必须是图片，不是一段文本。
    expect(base64.startsWith("iVBORw0KGgo")).toBe(true);
    expect(await screen.findByText("已导出故事长图")).toBeInTheDocument();
    // 对话框拿到的是 PNG 过滤项与文件名（主题后缀由 chronicleCardFileName 决定）。
    expect(vi.mocked(bridges.dialog.savePath)).toHaveBeenCalledWith(
      "故事长图-light.png",
      { title: "导出故事长图（PNG）", filterName: "PNG 图片", extensions: ["png"] }
    );
  });

  it("故事档：取消保存不是失败——不写文件、不报错", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("e1", "claude-sonnet-4-5-20250929", 3 * 86_400_000),
      [`${PROJECTS_ROOT}/-repo-beta/bbb.jsonl`]: sessionJsonl("e2", "claude-sonnet-4-5-20250929", 2 * 86_400_000),
      [`${PROJECTS_ROOT}/-repo-alpha/ccc.jsonl`]: sessionJsonl("e3", "claude-opus-4-1", 86_400_000)
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      {} as unknown as CanvasRenderingContext2D
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      "data:image/png;base64,iVBORw0KGgo="
    );
    vi.mocked(bridges.dialog.savePath).mockResolvedValueOnce(null);

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });
    await userEvent.click(screen.getByRole("tab", { name: "故事" }));
    await screen.findByRole("region", { name: "数据故事" });

    await userEvent.click(screen.getByRole("button", { name: "导出长图（PNG）" }));

    await waitFor(() => expect(bridges.dialog.savePath).toHaveBeenCalled());
    // 给异步链路一个落点：取消后不应留下写入或错误提示。
    await waitFor(() => expect(bridges.fs.writeBinary).not.toHaveBeenCalled());
    expect(screen.queryByText(/导出失败/)).toBeNull();
    expect(screen.queryByText("已导出故事长图")).toBeNull();
  });

  it("故事档：宿主没有 writeBinary 时给出可读错误，不静默", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("f1", "claude-sonnet-4-5-20250929", 3 * 86_400_000),
      [`${PROJECTS_ROOT}/-repo-beta/bbb.jsonl`]: sessionJsonl("f2", "claude-sonnet-4-5-20250929", 2 * 86_400_000),
      [`${PROJECTS_ROOT}/-repo-alpha/ccc.jsonl`]: sessionJsonl("f3", "claude-opus-4-1", 86_400_000)
    });
    delete (bridges.fs as { writeBinary?: unknown }).writeBinary;

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });
    await userEvent.click(screen.getByRole("tab", { name: "故事" }));
    await screen.findByRole("region", { name: "数据故事" });

    await userEvent.click(screen.getByRole("button", { name: "导出长图（PNG）" }));

    // 就地那行 role="alert" 与 toast 都会出现同一句话：两处都要在。
    expect((await screen.findAllByText(/当前版本不支持导出长图/)).length).toBeGreaterThan(0);
    expect(screen.getByRole("alert")).toHaveTextContent("当前版本不支持导出长图");
    expect(bridges.dialog.savePath).not.toHaveBeenCalled();
  });

  it("项目档（Project Memory）：接续与记忆共用一条切换条，搜索框在场", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("m1", "claude-sonnet-4-5-20250929", 3 * 86_400_000),
      [`${PROJECTS_ROOT}/-repo-beta/bbb.jsonl`]: sessionJsonl("m2", "claude-sonnet-4-5-20250929", 2 * 86_400_000)
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });

    await userEvent.click(screen.getByRole("tab", { name: "项目" }));

    const memory = await screen.findByRole("region", { name: "项目记忆" });
    expect(memory).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: "项目接续" })).toBeInTheDocument();
    // 分支与 PR 卡在接续与记忆之间，同样吃切换条的 activeKey。
    expect(
      await screen.findByRole("region", { name: "分支与 PR" })
    ).toBeInTheDocument();
    // 两个项目 → 切换条有 2 个 chip；卡片之上只有这一条选择器。
    const toolbar = document.querySelector('[data-probe="handoff-toolbar"]');
    expect(toolbar?.querySelectorAll("[data-handoff-project]").length).toBe(2);
    expect(document.querySelectorAll("[data-handoff-project]").length).toBe(2);
    expect(document.querySelector('[data-probe="memory-search"]')).not.toBeNull();
  });

  it("时间胶囊：有 100 天前的记录时渲染胶囊卡", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/cap.jsonl`]: sessionJsonl(
        "cap1",
        "claude-sonnet-4-5-20250929",
        100 * 86_400_000
      )
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });

    // 胶囊吃全历史：这条记录在 30 天窗口之外，仍然可以回看到。
    const capsule = await screen.findByRole("region", { name: "时间胶囊" });
    expect(capsule).toBeInTheDocument();
    expect(capsule.textContent).toContain("100 天前");
  });

  // 渲染整页 + 切到实验室档（17 张卡）：单跑 1–2s，全量并行下默认 5s 不够。
  // 实验室是路由级懒加载，`findByRole` 自身的 1s 等待也要放宽，否则 CPU 争用
  // 时会报「找不到数据实验室」，而不是用例超时。
  it(
    "实验室档（Round II + #359 + #371 + #388）：十七张卡都在、区间控件保留、进度行写明 17 个视角",
    async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 3_600_000)
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });

    await userEvent.click(screen.getByRole("tab", { name: "实验室" }));

    // 第 5 档、排最后；实验室自己承担页头（h2 + 口径），十七张卡各带截图定位属性。
    expect(
      await screen.findByRole("region", { name: "数据实验室" }, { timeout: 5_000 })
    ).toBeInTheDocument();
    expect(document.querySelectorAll("[data-lab-card]")).toHaveLength(17);
    // Round II 的三张：多选对照、工作日对照、提问画像各占一行。
    for (const card of ["multi", "weekend", "profile"]) {
      expect(document.querySelector(`[data-lab-card="${card}"]`)).not.toBeNull();
    }
    // Round HH 的收工推演独占一行，挂在沙盘之后。
    const cutoff = document.querySelector('[data-lab-card="cutoff"]');
    expect(cutoff).not.toBeNull();
    expect(within(cutoff as HTMLElement).getByRole("region", { name: "收工推演" })).toBeInTheDocument();
    // 12 张卡吃「近 N 天」，所以区间控件必须留着（不是里程碑那种全历史档）。
    expect(screen.getByRole("tablist", { name: "时间范围" })).toBeInTheDocument();
    expect(screen.getByText(/纳入统计 · 17 个视角/)).toBeInTheDocument();
    // Round HH H1：这份夹具里模型没有值得说的事，整条带子不出现（0 条不打扰）。
    // 非空的排序/前缀/跳转由 BriefingStrip.test.tsx 逐条钉住。
    expect(document.querySelector('[data-probe="briefing"]')).toBeNull();
    // 快照只描述「用量」那一档，实验室不导出。
    expect(screen.queryByRole("button", { name: /导出用量快照/ })).toBeNull();
    expect(localStorage.getItem("cca-usage-view")).toBe("lab");
    },
    15_000
  );

  it("readStoredView 认得 lab：刷新后仍停在实验室档", async () => {
    window.localStorage.setItem("cca-usage-view", "lab");
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 3_600_000)
    });

    renderPage(bridges);

    expect(
      await screen.findByRole("region", { name: "数据实验室" }, { timeout: 5_000 })
    ).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "实验室" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
  });

  it("里程碑档不新增 I/O：切档前后扫描次数不变（R1）", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 3_600_000)
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });
    const readDir = vi.mocked(bridges.fs.readDir);
    await waitFor(() => expect(readDir).toHaveBeenCalled());
    const before = readDir.mock.calls.length;

    await userEvent.click(screen.getByRole("tab", { name: "里程碑" }));
    await screen.findByText(/全部已扫描的会话纳入统计/);

    expect(readDir.mock.calls.length).toBe(before);
  });

  it("readStoredView 认得 milestones：刷新后仍停在里程碑档", async () => {
    window.localStorage.setItem("cca-usage-view", "milestones");
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 3_600_000)
    });

    renderPage(bridges);

    expect(await screen.findByText(/全部已扫描的会话纳入统计/)).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "里程碑" })).toHaveAttribute("aria-selected", "true");
    // 未知值仍回落「用量」——这一条由既有用例与这里的正例一起锁住。
    expect(localStorage.getItem("cca-usage-view")).toBe("milestones");
  });

  it("里程碑档自己承担空态：扫到 0 个会话时是一条事实行，不是用量档那句", async () => {
    window.localStorage.setItem("cca-usage-view", "milestones");
    const bridges = createUsageBridges({});
    bridges.fs.readDir = vi.fn(async () => []) as typeof bridges.fs.readDir;

    renderPage(bridges);

    expect(await screen.findByText("还没有可以回顾的里程碑")).toBeInTheDocument();
    expect(document.querySelector('[data-probe="milestones-empty"]')).not.toBeNull();
    expect(document.querySelectorAll('[data-probe="milestone-card"]')).toHaveLength(0);
    // 用量档那条空态文案一字未动，只是不再拦在里程碑档前面。
    expect(screen.queryByText("还没有可统计的会话")).toBeNull();
  });

  it("里程碑的会话入口把完整 SessionMeta 交回页面（与压缩 top3 同一条握手）", async () => {
    const user = userEvent.setup();
    const onOpenSession = vi.fn();
    const filePath = `${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`;
    const bridges = createUsageBridges({
      [filePath]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 3_600_000)
    });

    renderPage(bridges, { onOpenSession });
    await screen.findByRole("region", { name: "用量总览" });
    await userEvent.click(screen.getByRole("tab", { name: "里程碑" }));

    const card = (await screen.findByText("第一次会话")).closest("[data-milestone]");
    expect(card).not.toBeNull();
    const entry = card!.querySelector('[data-probe="milestone-entry"]') as HTMLButtonElement;
    expect(entry).not.toBeNull();
    await user.click(entry);

    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(onOpenSession.mock.calls[0][0]).toMatchObject({ path: filePath });
  });

  it("里程碑的日期入口：切回用量档并展开到那一天（受控下钻，R5）", async () => {
    const user = userEvent.setup();
    const filePath = `${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`;
    const bridges = createUsageBridges({
      [filePath]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 6 * 3_600_000)
    });

    // 不传 onOpenSession：里程碑的证据行退成「那一天」入口——这是它在页面上的
    // 一条真实形态（有会话元数据时证据行优先打开会话，日期则走记录类的日期入口）。
    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });
    await userEvent.click(screen.getByRole("tab", { name: "里程碑" }));

    const card = (await screen.findByText("第一次会话")).closest("[data-milestone]");
    expect(card).not.toBeNull();
    const entry = card!.querySelector('[data-probe="milestone-entry"]') as HTMLButtonElement;
    expect(entry).not.toBeNull();
    expect(entry.getAttribute("aria-label")).toMatch(/^打开 .+ 的一日回望$/);
    await user.click(entry);

    // ① 切回用量档（日历就住在这一档）。
    expect(screen.getByRole("tab", { name: "用量" })).toHaveAttribute("aria-selected", "true");

    // ② 日历真的展开到**那一天**：展开区在场，且头部写的就是那一天的会话数。
    const day = new Date(Date.now() - 6 * 3_600_000);
    day.setHours(0, 0, 0, 0);
    const dayLabel = `${day.getMonth() + 1}月${day.getDate()}日`;
    const detail = document.querySelector("[data-calendar-sessions]") as HTMLElement;
    expect(detail).not.toBeNull();
    expect(detail.textContent).toContain(`${dayLabel} · 1 个会话`);
    // 对应格子的展开态也跟着亮起来（受控下钻走的是格子点击那条内部逻辑）。
    expect(
      document.querySelector('[data-probe="calendar-day"][aria-expanded="true"]')
    ).not.toBeNull();
  });
  it("会话甘特只画区间内的会话：区间外的旧会话不进横轴（Issue #365）", async () => {
    const bridges = createUsageBridges({
      // 默认区间 30 天：一条 6 小时前（窗内），一条 45 天前（窗外）。
      [`${PROJECTS_ROOT}/-repo-alpha/recent.jsonl`]: sessionJsonl(
        "a2",
        "claude-sonnet-4-5-20250929",
        6 * 3_600_000
      ),
      [`${PROJECTS_ROOT}/-repo-alpha/stale.jsonl`]: sessionJsonl(
        "s2",
        "claude-sonnet-4-5-20250929",
        45 * 24 * 3_600_000
      )
    });
    renderPage(bridges);

    const dashboard = await screen.findByRole("region", { name: "用量总览" });
    const gantt = await within(dashboard).findByRole("region", { name: "会话甘特" });
    // 甘特吃窗口化 inputs：横轴刻度按 30 天档选，窗外会话必须离场。
    // 修复前这里画两行，10/12、10/19、10/26 这样的周刻度还会贴成
    // 「10/1210/1910/26」——这条断言把「喂的是 shapeInputs」钉住。
    expect(await within(gantt).findAllByRole("button", { name: /token/ })).toHaveLength(1);
    expect(within(gantt).getByText("1 个会话")).toBeInTheDocument();
  });

  // 渲染整页 + 多档切换 + 扫描落定：单跑 1–2s，全量并行下默认 5s 不够。
  it(
    "Round DD：十块新内容都挂在用量档 / 里程碑档的正确位置上",
    async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 6 * 3_600_000),
      [`${PROJECTS_ROOT}/-repo-beta/bbb.jsonl`]: sessionJsonl("b2", "claude-opus-4-1-20250805", 5 * 3_600_000)
    });
    const user = userEvent.setup();
    renderPage(bridges);

    const dashboard = await screen.findByRole("region", { name: "用量总览" });
    // D1 会话对比 / D4 指纹雷达 / D8 工作习惯 / D7 会话甘特 / F6 项目卡片。
    expect(await within(dashboard).findByRole("region", { name: "会话对比" })).toBeInTheDocument();
    expect(within(dashboard).getByRole("region", { name: "指纹雷达" })).toBeInTheDocument();
    expect(within(dashboard).getByRole("region", { name: "工作习惯" })).toBeInTheDocument();
    expect(within(dashboard).getByRole("region", { name: "会话甘特" })).toBeInTheDocument();
    expect(within(dashboard).getByRole("region", { name: "项目卡片" })).toBeInTheDocument();
    // D9 峰值时刻在周战报里、D10 换算按钮在 KPI 脚注里。峰值行随扫描完成出现，
    // 在扫描态下断言会变成「谁先跑完」的竞态——等它到场再断言。
    await waitFor(() =>
      expect(document.querySelector('[data-probe="peak-minute"]')).not.toBeNull()
    );
    expect(screen.getByRole("button", { name: /换算成日常事物/ })).toBeEnabled();
    // D6 微表只挂在 forecast 行里；该行要有限额才有，单测夹具没有配限额，
    // 所以这里只保证没有把它误挂到别处（由 BurnGaugeDial.test 覆盖画法）。

    // D3 换模是「按模型分布」的第二个视图，切换后表头换成实际/三族。
    await user.click(screen.getByRole("tab", { name: "换模" }));
    expect(await screen.findByText("实际（按各会话模型）")).toBeInTheDocument();
    expect(screen.getByText("全部换成 Haiku")).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "占比" }));

    // D5 海报挂在里程碑档尾。
    await user.click(screen.getByRole("tab", { name: "里程碑" }));
    expect(await screen.findByRole("region", { name: "开发者海报" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "导出 SVG" })).toBeEnabled();
    },
    15_000
  );

  // 渲染整页 + 11 个会话的渐进扫描 + 多段 waitFor：单跑 1–2s，全量并行下
  // 5s 默认超时不够。显式放宽只作用于本用例，不动全局。
  it(
    "Round EE：趋势叠层、异常角标、新鲜度、迁移 tab 与 KPI sparkline 都在位",
    async () => {
    // 8 天各有一次会话，第 6 天再加三次 → 那一天是明确的突增（z 远大于 2）。
    // 两个模型交替出现，迁移图因此有两行。
    const DAY = 24 * 3_600_000;
    const files: Record<string, string> = {};
    for (let index = 1; index <= 8; index += 1) {
      const model =
        index % 2 === 0 ? "claude-sonnet-4-5-20250929" : "claude-opus-4-1-20250805";
      files[`${PROJECTS_ROOT}/-repo-alpha/day-${index}.jsonl`] = sessionJsonl(
        `e${index}`,
        model,
        index * DAY
      );
    }
    for (let extra = 0; extra < 3; extra += 1) {
      files[`${PROJECTS_ROOT}/-repo-alpha/spike-${extra}.jsonl`] = sessionJsonl(
        `spike-${extra}`,
        "claude-sonnet-4-5-20250929",
        6 * DAY + 6_000 + extra * 1_000
      );
    }

    const user = userEvent.setup();
    renderPage(createUsageBridges(files));

    const dashboard = await screen.findByRole("region", { name: "用量总览" });
    expect(await within(dashboard).findByText("每日 Token 消耗")).toBeInTheDocument();

    // E9 新鲜度：页头右侧，说的是「最近一条记录有多旧」，不编造扫描时刻。
    const freshness = document.querySelector('[data-probe="data-freshness"]');
    expect(freshness).not.toBeNull();
    // 扫描期间徽章写「刷新中…（上次 HH:MM）」；扫描结束才报「数据截至」。
    // waitFor 内部重试到扫描落定，两种文案都合法终态。
    // 全量并行跑单测时，11 个会话的渐进扫描可能超过 waitFor 的默认 1 秒；
    // 这里明确等到扫描落定，避免把 CPU 争用误报成「文案不对」。
    await waitFor(
      () =>
        // 相对时刻已分档（分钟 / 小时 / 昨天 / 天 / 日期）：这里锁形状，不锁
        // 某一档。「昨天」必须单列：夹具里最新一条记录恰好是 24 小时前，
        // 高负载下 `readouts.now` 只要比夹具晚 5 秒，diff 就越过 24h，
        // formatRelativeTime 会从「23 小时前」翻成「昨天」。
        expect(freshness?.textContent).toMatch(
          /^(数据截至 \d{2}:\d{2}（(?:\d+ 分钟前|\d+ 小时前|昨天|\d+ 天前|\d{4}-\d{2}-\d{2}|\d{1,2}-\d{1,2})）|刷新中…（上次 \d{2}:\d{2}）|暂无数据)$/
        ),
      { timeout: 5_000 }
    );

    // E1 叠层：默认 30 天窗口 → 均线与外推都够数据（判定按窗口天数，
    // 与 aggregateRange 补零后的序列一致）。叠层、外推与图例属于同一件事，
    // 必须放在同一个 waitFor 里——「等 A 到了就断 B」在并行负载下是时序缝隙。
    await waitFor(() => {
      expect(document.querySelector('[data-probe="trend-ma"]')).not.toBeNull();
      expect(document.querySelector('[data-probe="trend-forecast"]')).not.toBeNull();
      expect(screen.getByText(/实线＝7 天移动平均/)).toBeInTheDocument();
      expect(screen.getByText(/虚线＝按最近 14 天外推/)).toBeInTheDocument();
    });

    // E2 异常：图上的 ▲ 与日历角标是同一个判定。
    const marks = document.querySelectorAll('[data-probe="anomaly-marks"] > span');
    expect(marks.length).toBeGreaterThanOrEqual(1);
    const dotted = document.querySelectorAll('[data-probe="calendar-day"][aria-label$="，异常"]');
    expect(dotted.length).toBeGreaterThanOrEqual(1);

    // E10：只有 token 与消息两张卡有按天序列，所以恰好两条 sparkline。
    expect(document.querySelectorAll('[data-probe="kpi-sparkline"]')).toHaveLength(2);
    // 数值行用 flex 把线贴到右端；14px 的线不改变 28px 数值行/76px 卡高。
    expect(cssRuleBody(".kpiValue")).toContain("display: flex");
    expect(cssRuleBody(".kpiSpark")).toContain("margin-left: auto");
    // Issue #339：来源圆点显式占第一行右列，而不是被跨列数值挤到第三行。
    expect(cssRuleBody(".kpiSource")).toContain("grid-row: 1");
    expect(cssRuleBody(".kpiSource")).toContain("grid-column: 2");

    // E6 迁移：两个模型 → 两行起止条。
    await user.click(screen.getByRole("tab", { name: "迁移" }));
    // 迁移档行文的 span 与模型下拉 option 同名——锚定迁移条容器内 span。
    expect(
      await screen.findByText("Sonnet 4.5", { selector: 'div[data-probe="model-migration"] span' })
    ).toBeInTheDocument();
    expect(
      screen.getByText("Opus 4.1", { selector: 'div[data-probe="model-migration"] span' })
    ).toBeInTheDocument();
    expect(document.querySelectorAll('[data-probe="migration-bar"]')).toHaveLength(2);
    expect(document.querySelector('[data-probe="model-migration"]')).not.toBeNull();
    },
    15_000
  );

  it("用量档渲染 story-log 容器（G1 挂载点：KPI 之后、周战报之前）", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl("a2", "claude-sonnet-4-5-20250929", 6 * 3_600_000)
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });

    // 探针在场 = G1 真挂进了用量档（组件自己另有 5 条行为测试，这里只钉挂载）。
    const storyLog = await waitFor(() => {
      const node = document.querySelector('[data-probe="story-log"]');
      if (node === null) throw new Error("story-log 还没渲染");
      return node as HTMLElement;
    });
    expect(storyLog).toBeInTheDocument();
    // 挂载次序：story-log 必须出现在周战报之前（「先量级、再日子、再方向」）。
    const digest = document.querySelector("section[aria-label='周战报'], [data-probe='weekly-digest']");
    if (digest !== null) {
      expect(storyLog.compareDocumentPosition(digest) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it("P0-1：工作日志按页面区间裁剪，窗口外的开工日不进日行", async () => {
    const DAY_MS = 24 * 3_600_000;
    const bridges = createUsageBridges({
      // 100 天前的老会话：它在 `inputs` 里，但不该出现在 30 天档的工作日志里。
      [`${PROJECTS_ROOT}/-repo-alpha/old.jsonl`]: sessionJsonl(
        "old",
        "claude-sonnet-4-5-20250929",
        100 * DAY_MS
      ),
      // 窗口内的一段：工作日志唯一应该讲的日子。
      [`${PROJECTS_ROOT}/-repo-alpha/new.jsonl`]: sessionJsonl(
        "new",
        "claude-sonnet-4-5-20250929",
        6 * 3_600_000
      )
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });
    // 扫描落定的锚：进度行收口时两个会话都已读完，下面的断言不是「扫到一半」。
    await screen.findByText(/近 30 天内 1 个会话纳入统计/);

    // 全量 inputs 会让这里出现两天（含 100 天前那一天），与 KPI 的「1 个会话」
    // 直接矛盾——这正是评审的 P0。
    expect(document.querySelectorAll('[data-probe="story-day"]')).toHaveLength(1);
  });

  it("P1-3：活跃时段与会话形状并排在同一 board 行（窄窗再由 halfPanel 收整行）", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl(
        "a2",
        "claude-sonnet-4-5-20250929",
        6 * 3_600_000
      )
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });

    const heatmap = await screen.findByRole("img", { name: "活跃时段热力图" });
    const activityPanel = heatmap.closest("section");
    const shape = document.querySelector('[data-probe="session-shape"]');
    const shapePanel = shape?.closest("section");
    expect(activityPanel).not.toBeNull();
    expect(shapePanel).not.toBeNull();

    // 两个面板各自装在一格 `.halfPanel` 里，且两格是同一父级（.board）下的
    // 紧邻兄弟——同一行的两列；≤1080px 时 `.halfPanel` 的 grid-column: 1/-1
    // 把它们各自收回整行（样式表规则在下一行断言里钉住）。
    const activityCell = activityPanel!.parentElement;
    const shapeCell = shapePanel!.parentElement;
    expect(activityCell?.className).toMatch(/halfPanel/);
    expect(shapeCell?.className).toMatch(/halfPanel/);
    expect(activityCell?.parentElement).toBe(shapeCell?.parentElement);
    expect(activityCell?.nextElementSibling).toBe(shapeCell);
    expect(pageCss).toMatch(/@media \(max-width: 1080px\)[\s\S]*\.halfPanel\s*\{[^}]*grid-column: 1 \/ -1/);
  });

  it("对照档（Issue #377）：隐藏页头时间范围、A/B 区间独立持久化、B 跟随 A 长度", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl(
        "a2",
        "claude-sonnet-4-5-20250929",
        6 * 3_600_000
      )
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });

    await userEvent.click(screen.getByRole("tab", { name: "对照" }));
    await screen.findByRole("region", { name: "对照区间" });

    // 页头的「近 N 天」对对照档不生效，撤掉——摆一个不起作用的控件更坏。
    expect(screen.queryByRole("tablist", { name: "时间范围" })).toBeNull();
    expect(screen.getByRole("radiogroup", { name: "区间 A 的预设" })).toBeInTheDocument();
    expect(screen.getByRole("radiogroup", { name: "区间 B 的预设" })).toBeInTheDocument();

    const results = () =>
      [
        ...document.querySelectorAll(
          '[data-probe="compare-ranges"] [class*="rangeResult"]'
        )
      ].map((node) => node.textContent ?? "");
    expect(results()[0]).toMatch(/· 7 天$/);
    expect(results()[1]).toMatch(/· 7 天$/);

    // 切 A 到近 30 天：B 默认是「上一个等长区间」，长度跟着变。
    await userEvent.click(
      within(screen.getByRole("radiogroup", { name: "区间 A 的预设" })).getByRole("radio", {
        name: "近 30 天"
      })
    );
    expect(results()[0]).toMatch(/· 30 天$/);
    expect(results()[1]).toMatch(/· 30 天$/);

    // 两段各自持久化；进度行按档分叉。
    expect(window.localStorage.getItem("cca-usage-compare-a")).toBe("30");
    expect(window.localStorage.getItem("cca-usage-compare-b")).toBe("previous");
    expect(screen.getByText(/对照 · A /)).toBeInTheDocument();
  });

  it("对照档：两段都选近 7 天时完全重合，出重叠提示而不是表格与图", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl(
        "a2",
        "claude-sonnet-4-5-20250929",
        6 * 3_600_000
      )
    });

    renderPage(bridges);
    await screen.findByRole("region", { name: "用量总览" });
    await userEvent.click(screen.getByRole("tab", { name: "对照" }));
    await screen.findByRole("region", { name: "对照区间" });

    // 默认 B 是「上一个等长区间」（不重叠）；切到近 7 天就与 A 完全重合。
    await userEvent.click(
      within(screen.getByRole("radiogroup", { name: "区间 B 的预设" })).getByRole("radio", {
        name: "近 7 天"
      })
    );

    expect(await screen.findByText("两段区间重叠，无法对照")).toBeInTheDocument();
    expect(document.querySelector('[data-probe="compare-overlap"]')).not.toBeNull();
    expect(document.querySelector('[data-probe="compare-readouts"]')).toBeNull();
    expect(document.querySelector('[data-probe="compare-trend"]')).toBeNull();
  });

  it("对照档自己承担空态：没有会话时出 panel 空态，而不是拦在前面", async () => {
    window.localStorage.setItem("cca-usage-view", "compare");
    const bridges = createUsageBridges({});
    bridges.fs.readDir = vi.fn(async () => []) as typeof bridges.fs.readDir;

    renderPage(bridges);

    expect(await screen.findByText("这两个区间都没有记录")).toBeInTheDocument();
    // 用量档那条整页空态一字未动，只是不再拦在对照档前面。
    expect(screen.queryByText("还没有可统计的会话")).toBeNull();
    expect(screen.getByRole("radiogroup", { name: "区间 A 的预设" })).toBeInTheDocument();
  });

  it("readStoredView 认得 compare：刷新后仍停在对照档", async () => {
    window.localStorage.setItem("cca-usage-view", "compare");
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl(
        "a2",
        "claude-sonnet-4-5-20250929",
        6 * 3_600_000
      )
    });

    renderPage(bridges);

    expect(await screen.findByRole("region", { name: "对照区间" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "对照" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
  });
});

it("Round II：会话形状卡挂用量档，四档切换改的是同一张卡", async () => {
  const bridges = createUsageBridges({
    [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: sessionJsonl(
      "a2",
      "claude-sonnet-4-5-20250929",
      3_600_000
    )
  });

  renderPage(bridges);
  await screen.findByRole("region", { name: "用量总览" });

  const shape = document.querySelector('[data-probe="session-shape"]');
  expect(shape).not.toBeNull();
  expect(shape).toHaveAttribute("data-shape", "duration");

  await userEvent.click(screen.getByRole("tab", { name: "间隔" }));
  expect(document.querySelector('[data-probe="session-shape"]')).toHaveAttribute(
    "data-shape",
    "gap"
  );

  await userEvent.click(screen.getByRole("tab", { name: "配方" }));
  expect(document.querySelector('[data-probe="session-shape"]')).toHaveAttribute(
    "data-shape",
    "signature"
  );
});

describe("UsageOverviewPage · 保存的视角（Issue #481）", () => {
  /** 每次用独一份 path / 会话 id：解析缓存以 path+size+mtime 为键，复用会让
   *  上一条用例的时间戳漏进下一条。 */
  function lensBridges(slot: string) {
    return createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-lens-${slot}/lens-${slot}.jsonl`]: sessionJsonl(
        `lens-${slot}`,
        "claude-sonnet-4-5-20250929",
        3_600_000
      )
    });
  }

  it("没有激活视角：页头入口在场，全部板块照常渲染，空态不出现", async () => {
    renderPage(lensBridges("default"));
    await screen.findByRole("region", { name: "用量总览" });

    expect(document.querySelector('[data-probe="usage-lens-trigger"]')).not.toBeNull();
    expect(document.querySelector('[data-probe="usage-lens-active"]')).toBeNull();
    expect(document.querySelector('[data-probe="usage-lens-editor"]')).toBeNull();
    expect(document.querySelector('[data-probe="kpi-today"]')).not.toBeNull();
    expect(document.querySelector('[data-probe="cost-heatmap"]')).not.toBeNull();
    expect(
      screen.getByRole("table", { name: "消耗日历（近 12 个月）" })
    ).toBeInTheDocument();
    expect(document.querySelector('[data-probe="usage-lens-empty"]')).toBeNull();
  });

  it("激活视角后只渲染钉住的板块，其余从 DOM 消失", async () => {
    applyLensStore(
      createLensView(emptyLensStore(), {
        name: "只看 KPI 与日历",
        sections: ["kpi", "usage-calendar"]
      })
    );
    renderPage(lensBridges("filtered"));
    await screen.findByRole("region", { name: "用量总览" });

    expect(screen.getByText("只看 KPI 与日历")).toBeInTheDocument();
    expect(document.querySelector('[data-probe="kpi-today"]')).not.toBeNull();
    expect(
      screen.getByRole("table", { name: "消耗日历（近 12 个月）" })
    ).toBeInTheDocument();
    expect(document.querySelector('[data-probe="cost-heatmap"]')).toBeNull();
    expect(document.querySelector('[data-probe="usage-lens-empty"]')).toBeNull();
  });

  it("通过页头入口新建视角后，页面立即按勾选过滤", async () => {
    renderPage(lensBridges("create"));
    await screen.findByRole("region", { name: "用量总览" });
    expect(document.querySelector('[data-probe="cost-heatmap"]')).not.toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "视角" }));
    await userEvent.type(screen.getByLabelText("视角名称"), "两块就够");

    const keep = new Set(["kpi", "usage-calendar"]);
    for (const box of document.querySelectorAll<HTMLInputElement>(
      '[data-probe="usage-lens-section"]'
    )) {
      if (!keep.has(box.dataset.section ?? "")) await userEvent.click(box);
    }
    await userEvent.click(screen.getByRole("button", { name: "保存为新视角" }));

    await waitFor(() =>
      expect(document.querySelector('[data-probe="cost-heatmap"]')).toBeNull()
    );
    expect(document.querySelector('[data-probe="kpi-today"]')).not.toBeNull();
    expect(
      screen.getByRole("table", { name: "消耗日历（近 12 个月）" })
    ).toBeInTheDocument();
    expect(document.querySelector('[data-probe="usage-lens-active"]')).toHaveTextContent(
      "两块就够"
    );
  }, 15_000);

  it("空视角给如实空态，编辑入口能把编辑区展开", async () => {
    applyLensStore(createLensView(emptyLensStore(), { name: "空的", sections: [] }));
    renderPage(lensBridges("empty"));
    await screen.findByRole("region", { name: "用量总览" });

    expect(await screen.findByText("这个视角没有可显示的板块")).toBeInTheDocument();
    expect(document.querySelector('[data-probe="usage-lens-empty"]')).not.toBeNull();
    expect(document.querySelector('[data-probe="kpi-today"]')).toBeNull();
    expect(document.querySelector('[data-probe="cost-heatmap"]')).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "编辑视角" }));
    expect(document.querySelector('[data-probe="usage-lens-editor"]')).not.toBeNull();
    await waitFor(() => expect(screen.getByLabelText("视角名称")).toHaveFocus());
  });

  it("「退出视角」恢复全部板块", async () => {
    applyLensStore(
      createLensView(emptyLensStore(), { name: "只剩 KPI", sections: ["kpi"] })
    );
    renderPage(lensBridges("exit"));
    await screen.findByRole("region", { name: "用量总览" });
    expect(document.querySelector('[data-probe="cost-heatmap"]')).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "退出视角" }));
    await waitFor(() =>
      expect(document.querySelector('[data-probe="cost-heatmap"]')).not.toBeNull()
    );
    expect(document.querySelector('[data-probe="usage-lens-active"]')).toBeNull();
  });

  it("每个 LensSlot 的 id 都在 USAGE_SECTIONS 清单里（页面与清单不漂移）", () => {
    const source = readFileSync(
      resolve(process.cwd(), "src/features/usage/UsageOverviewPage.tsx"),
      "utf8"
    );
    const ids = [...source.matchAll(/<LensSlot id="([^"]+)"/g)].map((match) => match[1]);
    const known = new Set(USAGE_SECTIONS.map((section) => section.id));
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(known.has(id), `未知板块 id：${id}`).toBe(true);
    // 每个清单项至少被页面用一次；重复出现的 id 只允许是「按行钉」的
    // 多面板行（这里不锁具体次数，只锁「没有只存在于清单里的空项」）。
    expect([...new Set(ids)].sort()).toEqual([...known].sort());
  });

  it(
    "viewRequest 直达指定子视图并回调收口；nonce 防重复消费（Issue #549）",
    async () => {
      const bridges = createUsageBridges({
        [`${PROJECTS_ROOT}/-repo-view-request/session.jsonl`]: sessionJsonl(
          "view-request",
          "claude-sonnet-4-5-20250929",
          3_600_000
        )
      });
      const onViewRequestHandled = vi.fn();
      const request = { view: "errors" as const, nonce: 1 };
      const wrapper = ({ children }: { children: ReactNode }) => (
        <NotificationProvider>
          <BridgesProvider bridges={bridges}>{children}</BridgesProvider>
        </NotificationProvider>
      );
      const { rerender } = render(
        <UsageOverviewPage
          viewRequest={request}
          onViewRequestHandled={onViewRequestHandled}
        />,
        { wrapper }
      );

      await screen.findByRole("region", { name: "用量总览" });
      await waitFor(() =>
        expect(screen.getByRole("tab", { name: "错误" })).toHaveAttribute(
          "aria-selected",
          "true"
        )
      );
      expect(await screen.findByRole("region", { name: "跨会话错误分析" })).toBeInTheDocument();
      expect(onViewRequestHandled).toHaveBeenCalledTimes(1);
      expect(localStorage.getItem("cca-usage-view")).toBe("errors");

      // 用户切回用量档后，同一个 nonce 再次到达不应把视图拽回错误。
      await userEvent.click(screen.getByRole("tab", { name: "用量" }));
      await waitFor(() =>
        expect(screen.getByRole("tab", { name: "用量" })).toHaveAttribute(
          "aria-selected",
          "true"
        )
      );
      rerender(
        <UsageOverviewPage
          viewRequest={{ ...request }}
          onViewRequestHandled={onViewRequestHandled}
        />
      );
      expect(screen.getByRole("tab", { name: "用量" })).toHaveAttribute("aria-selected", "true");
      expect(onViewRequestHandled).toHaveBeenCalledTimes(1);

      // 新 nonce 的请求照常切档。
      rerender(
        <UsageOverviewPage
          viewRequest={{ view: "milestones", nonce: 2 }}
          onViewRequestHandled={onViewRequestHandled}
        />
      );
      await waitFor(() =>
        expect(screen.getByRole("tab", { name: "里程碑" })).toHaveAttribute(
          "aria-selected",
          "true"
        )
      );
      expect(onViewRequestHandled).toHaveBeenCalledTimes(2);
    },
    15_000
  );

  it(
    "codexRequest 切到用量档、打开 Codex 面板并转发请求；nonce 防重复消费（Issue #555）",
    async () => {
      // 初始停在错误档：请求必须把视图拽回「用量」，面板住在该档。
      window.localStorage.setItem("cca-usage-view", "errors");
      const bridges = createUsageBridges({
        [`${PROJECTS_ROOT}/-repo-codex-request/session.jsonl`]: sessionJsonl(
          "codex-request",
          "claude-sonnet-4-5-20250929",
          3_600_000
        )
      });
      const onCodexRequestHandled = vi.fn();
      const wrapper = ({ children }: { children: ReactNode }) => (
        <NotificationProvider>
          <BridgesProvider bridges={bridges}>{children}</BridgesProvider>
        </NotificationProvider>
      );
      const request = {
        path: "/home/tester/.codex/sessions/2026/12/01/missing.jsonl",
        nonce: 1
      };
      const { rerender } = render(
        <UsageOverviewPage
          codexRequest={request}
          onCodexRequestHandled={onCodexRequestHandled}
        />,
        { wrapper }
      );

      await screen.findByRole("region", { name: "用量总览" });
      await waitFor(() =>
        expect(screen.getByRole("tab", { name: "用量" })).toHaveAttribute(
          "aria-selected",
          "true"
        )
      );
      expect(
        await screen.findByRole("region", { name: "Codex 会话" }, { timeout: 15_000 })
      ).toBeInTheDocument();
      // 面板收到了请求路径：扫描结束找不到时给出如实提示（证明转发成功）。
      expect(
        await screen.findByText("未在近 90 天的 Codex 会话中找到该会话")
      ).toBeVisible();
      expect(onCodexRequestHandled).toHaveBeenCalledTimes(1);

      // 用户收起面板后，同一 nonce 再次到达不应重新打开。
      await userEvent.click(screen.getByRole("button", { name: "收起 Codex 会话" }));
      expect(screen.queryByRole("region", { name: "Codex 会话" })).toBeNull();
      rerender(
        <UsageOverviewPage
          codexRequest={{ ...request }}
          onCodexRequestHandled={onCodexRequestHandled}
        />
      );
      expect(screen.queryByRole("region", { name: "Codex 会话" })).toBeNull();
      expect(onCodexRequestHandled).toHaveBeenCalledTimes(1);

      // 新 nonce 的请求照常重新打开面板。
      rerender(
        <UsageOverviewPage
          codexRequest={{ ...request, nonce: 2 }}
          onCodexRequestHandled={onCodexRequestHandled}
        />
      );
      expect(await screen.findByRole("region", { name: "Codex 会话" })).toBeInTheDocument();
      expect(onCodexRequestHandled).toHaveBeenCalledTimes(2);
    },
    30_000
  );

  it(
    "Issue #557：挂载后当月累计超出预算，投递提醒并留档一条月预算提醒",
    async () => {
      setMonthlyBudget(2);
      const bridges = createUsageBridges({
        [`${PROJECTS_ROOT}/-repo-alpha/budget.jsonl`]: sessionJsonlWithInputTokens(
          "budget-over",
          localNoon(0),
          1_000_000
        )
      });
      renderPage(bridges);

      const message = "本月预算已超出 $1.00（$3.00 / $2.00）";
      expect(await screen.findByText(message)).toBeInTheDocument();

      const now = Date.now();
      const monthKey = `${new Date(now).getFullYear()}-${String(
        new Date(now).getMonth() + 1
      ).padStart(2, "0")}`;
      expect(readMonthlyBudgetAlertedKeys(now)).toEqual(new Set([`${monthKey}:over`]));
      const inbox = getAlertInbox();
      expect(inbox.alerts).toHaveLength(1);
      expect(inbox.alerts[0]).toMatchObject({
        id: `monthly-budget:${monthKey}:over`,
        kind: "monthly-budget",
        title: "CC Analyzer · 月预算提醒",
        message,
        target: { type: "usage" }
      });
    },
    15_000
  );

  it(
    "Issue #559：挂载后昨天估算成本陡升，投递提醒并留档一条成本异常日提醒",
    async () => {
      // 7 天基线每天 40–60 万 sonnet token，昨天同样 50 万 token 但换成 opus：
      // 总 token 不陡升（token 异常不触发），成本从均值 $1.50 跳到 $7.50。
      const tokens = [400_000, 500_000, 600_000, 500_000, 500_000, 500_000, 500_000];
      const files: Record<string, string> = {};
      tokens.forEach((value, index) => {
        const daysAgo = tokens.length + 1 - index;
        files[`${PROJECTS_ROOT}/-repo-cost-anomaly/day-${daysAgo}.jsonl`] =
          sessionJsonlWithInputTokens(`cost-baseline-${index}`, localNoon(daysAgo), value);
      });
      files[`${PROJECTS_ROOT}/-repo-cost-anomaly/yesterday.jsonl`] =
        sessionJsonlWithInputTokens(
          "cost-yesterday",
          localNoon(1),
          500_000,
          "claude-opus-4-1-20250805"
        );
      renderPage(createUsageBridges(files));

      const yesterdayDate = new Date(localNoon(1));
      const yesterdayLabel = `${yesterdayDate.getFullYear()}-${String(
        yesterdayDate.getMonth() + 1
      ).padStart(2, "0")}-${String(yesterdayDate.getDate()).padStart(2, "0")}`;
      const message = `${yesterdayLabel.slice(5)} 估算成本异常（+34.6σ，$7.50）`;
      expect(await screen.findByText(message, {}, { timeout: 15_000 })).toBeInTheDocument();

      expect(readCostAnomalyAlertedDates(Date.now())).toEqual(new Set([yesterdayLabel]));
      expect(readAnomalyAlertedDates()).toEqual(new Set());
      const inbox = getAlertInbox();
      expect(inbox.alerts).toHaveLength(1);
      expect(inbox.alerts[0]).toMatchObject({
        id: `cost-anomaly:${yesterdayLabel}`,
        kind: "cost-anomaly",
        title: "CC Analyzer · 成本异常提醒",
        message,
        target: {
          type: "day",
          dayStart: new Date(
            yesterdayDate.getFullYear(),
            yesterdayDate.getMonth(),
            yesterdayDate.getDate()
          ).getTime()
        }
      });
    },
    15_000
  );

  it(
    "Issue #559：token 异常与成本异常同日命中时只提醒 token 异常，成本异常被抑制",
    async () => {
      // 昨天 1M sonnet：token 与成本同时 +8.7σ。页面先挂 token 异常 hook，
      // 它 mark 日期后成本异常 hook 读到抑制集合，不再重复打扰。
      const tokens = [400_000, 500_000, 600_000, 500_000, 500_000, 500_000, 500_000];
      const files: Record<string, string> = {};
      tokens.forEach((value, index) => {
        const daysAgo = tokens.length + 1 - index;
        files[`${PROJECTS_ROOT}/-repo-both-anomalies/day-${daysAgo}.jsonl`] =
          sessionJsonlWithInputTokens(`both-baseline-${index}`, localNoon(daysAgo), value);
      });
      files[`${PROJECTS_ROOT}/-repo-both-anomalies/yesterday.jsonl`] =
        sessionJsonlWithInputTokens("both-yesterday", localNoon(1), 1_000_000);
      renderPage(createUsageBridges(files));

      const yesterdayDate = new Date(localNoon(1));
      const yesterdayLabel = `${yesterdayDate.getFullYear()}-${String(
        yesterdayDate.getMonth() + 1
      ).padStart(2, "0")}-${String(yesterdayDate.getDate()).padStart(2, "0")}`;
      const message = `${yesterdayLabel.slice(5)} 用量异常（+8.7σ）`;
      expect(await screen.findByText(message, {}, { timeout: 15_000 })).toBeInTheDocument();

      expect(readAnomalyAlertedDates()).toEqual(new Set([yesterdayLabel]));
      expect(readCostAnomalyAlertedDates(Date.now()).size).toBe(0);
      const inbox = getAlertInbox();
      expect(inbox.alerts).toHaveLength(1);
      expect(inbox.alerts[0]).toMatchObject({
        id: `anomaly:${yesterdayLabel}`,
        kind: "anomaly",
        message
      });
    },
    15_000
  );
});

/**
 * 项目详情（Issue #573）：点项目卡 → 板块内展开详情 → 点会话回调 →
 * 关闭 / Esc 收起并还焦点；切换区间后项目不在窗口内时如实显示空态。
 */
describe("UsageOverviewPage 项目详情（Issue #573）", () => {
  function detailSession(id: string, timestamp: number, cwd: string, prompt: string): string {
    return (
      [
        JSON.stringify({
          type: "user",
          sessionId: id,
          cwd,
          timestamp: new Date(timestamp).toISOString(),
          uuid: `${id}-u`,
          message: { role: "user", content: prompt }
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: id,
          cwd,
          timestamp: new Date(timestamp + 5_000).toISOString(),
          uuid: `${id}-a`,
          parentUuid: `${id}-u`,
          message: {
            id: `msg-${id}`,
            role: "assistant",
            model: "claude-sonnet-4-5-20250929",
            content: [{ type: "text", text: "ok" }],
            usage: {
              input_tokens: 1_000_000,
              output_tokens: 0,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0
            }
          }
        })
      ].join("\n") + "\n"
    );
  }

  function projectFiles(): Record<string, string> {
    const now = Date.now();
    return {
      [`${PROJECTS_ROOT}/-repo-alpha/alpha-1.jsonl`]: detailSession(
        "alpha-1",
        now - 6 * 3_600_000,
        "/repo/alpha",
        "排查导出问题"
      ),
      [`${PROJECTS_ROOT}/-repo-gamma/gamma-1.jsonl`]: detailSession(
        "gamma-1",
        now - 10 * 86_400_000,
        "/repo/gamma",
        "十天前的会话"
      )
    };
  }

  it(
    "点项目卡打开详情；会话行回调 onOpenSession；关闭 / Esc 收起并还焦点",
    async () => {
      const user = userEvent.setup();
      const bridges = createUsageBridges(projectFiles());
      const onOpenSession = vi.fn();
      setSessionNote(`${PROJECTS_ROOT}/-repo-alpha/alpha-1.jsonl`, {
        note: "排查导出",
        tags: ["回归", "重要"]
      });
      renderPage(bridges, { onOpenSession });

      const trigger = await screen.findByRole(
        "button",
        { name: "查看项目详情：alpha" },
        { timeout: 15_000 }
      );
      // 未打开时详情面板不挂载（收起零高度）。
      expect(screen.queryByRole("region", { name: /^项目详情 · / })).toBeNull();

      await user.click(trigger);
      const region = await screen.findByRole("region", { name: "项目详情 · alpha" });
      expect(within(region).getByText("近 30 天 · 项目详情")).toBeInTheDocument();
      const tokensTile = region.querySelector('[data-kpi="tokens"]') as HTMLElement;
      expect(within(tokensTile).getByText("1.0M")).toBeInTheDocument();
      const costTile = region.querySelector('[data-kpi="cost"]') as HTMLElement;
      expect(within(costTile).getByText("$3.00")).toBeInTheDocument();
      expect(within(region).getByText("Sonnet 4.5")).toBeInTheDocument();
      expect(within(region).getByText("回归")).toBeInTheDocument();
      expect(within(region).getByText("重要")).toBeInTheDocument();
      // 面板 DOM 不含路径 / 编码目录名。
      expect(region.innerHTML).not.toContain("/repo/alpha");
      expect(region.innerHTML).not.toContain("-repo-alpha");
      expect(region.innerHTML).not.toContain(".jsonl");
      // 打开后焦点在面板本体。
      expect(document.activeElement).toBe(region);

      const sessionRow = within(region).getByRole("button", {
        name: /^打开会话：排查导出问题/
      });
      await user.click(sessionRow);
      expect(onOpenSession).toHaveBeenCalledTimes(1);
      expect(onOpenSession.mock.calls[0][0]).toMatchObject({
        path: `${PROJECTS_ROOT}/-repo-alpha/alpha-1.jsonl`
      });

      // 收起按钮：面板离场，焦点还给触发卡片按钮。
      await user.click(within(region).getByRole("button", { name: "收起项目详情" }));
      expect(screen.queryByRole("region", { name: /^项目详情 · / })).toBeNull();
      expect(document.activeElement).toBe(trigger);

      // 再次打开后按 Esc：同样收起并还焦点。
      await user.click(trigger);
      const reopened = await screen.findByRole("region", { name: "项目详情 · alpha" });
      expect(reopened).toBeInTheDocument();
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("region", { name: /^项目详情 · / })).toBeNull();
      expect(document.activeElement).toBe(trigger);
    },
    20_000
  );

  it(
    "切换时间范围后项目不在窗口内：详情保留并如实显示空态，切回恢复",
    async () => {
      const user = userEvent.setup();
      const bridges = createUsageBridges(projectFiles());
      renderPage(bridges);

      const trigger = await screen.findByRole(
        "button",
        { name: "查看项目详情：gamma" },
        { timeout: 15_000 }
      );
      await user.click(trigger);
      const region = await screen.findByRole("region", { name: "项目详情 · gamma" });
      expect(within(region).getByText("十天前的会话")).toBeInTheDocument();

      await user.click(screen.getByRole("tab", { name: "近 7 天" }));
      expect(
        await within(region).findByText("近 7 天里没有该项目的数据。")
      ).toBeInTheDocument();

      await user.click(screen.getByRole("tab", { name: "近 30 天" }));
      expect(await within(region).findByText("十天前的会话")).toBeInTheDocument();
    },
    20_000
  );
});
