import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBridges } from "../../api/bridges";
import { useNotifications } from "../../app/NotificationProvider";
import { Button } from "../../components/Button";
import { CsvExportButton } from "../../components/CsvExportButton";
import { EmptyState } from "../../components/EmptyState";
import { ErrorState } from "../../components/ErrorState";
import { Panel } from "../../components/Panel";
import { SegmentedControl, type SegmentedItem } from "../../components/SegmentedControl";
import { formatModelId, formatProjectPath, formatTokenCount, formatUsd } from "../../lib/format";
import type { SessionMeta } from "../sessions/metadataCache";
import { useBillingReadouts } from "./billingReadouts";
import { useOfficialLimits } from "./useOfficialLimits";
import { useLimitAlerts } from "./useLimitAlerts";
import { useAnomalyAlerts } from "./useAnomalyAlerts";
import { useCostAnomalyAlerts } from "./useCostAnomalyAlerts";
import { useMonthlyBudgetAlerts } from "./useMonthlyBudgetAlerts";
import { PRICING_AS_OF, estimateCost } from "./pricingSnapshot";
import { isCustomPriced, useCustomPricing } from "./customPricing";
import { csvFileName } from "./csvExport";
import { ProvenanceBadge } from "./ProvenanceBadge";
import { useUsageOverview } from "./useUsageOverview";
import { BillingWindowCard } from "./BillingWindowCard";
import { BriefingStrip } from "./BriefingStrip";
import { briefingOf } from "./dailyBriefing";
import { buildLimitForecast } from "./limitForecast";
import { buildWeeklyDigest, weekStartOf } from "./weeklyDigest";
import { cacheHealthOf } from "./cacheHealth";
import { CompactionStatsPanel } from "./CompactionStatsPanel";
import { compactionStats } from "./compactionStats";
import { mergeErrorStats } from "./errorStats";
import { ActivityClockPanel } from "./ActivityClockPanel";
import { buildActivityClock } from "./activityClock";
import { buildFlowDiagram } from "./flowDiagram";
import { FlowDiagramPanel } from "./FlowDiagramPanel";
import { ModelSeesawPanel } from "./ModelSeesawPanel";
import { ChroniclePanel } from "./ChroniclePanel";
import { buildChronicle, buildChronicleMarkdown } from "./chronicle";
import { MonthlyReportSection } from "./MonthlyReportSection";
import { useMonthlyReportArchive } from "./useMonthlyReportArchive";
import {
  chronicleCardFileName,
  chronicleCardLayout,
  drawChronicleCard
} from "./chronicleCard";
import type { PosterPalette } from "./posterCanvas";
import { ProjectMemoryPanel } from "./ProjectMemoryPanel";
import { buildProjectMemories } from "./projectMemory";
import { ProjectHandoffPanel } from "./ProjectHandoffPanel";
import { BranchAttributionCard } from "./BranchAttributionCard";
import { ProjectSwitchStrip } from "./ProjectSwitchStrip";
import { buildProjectHandoff } from "./projectHandoff";
import { TimeCapsuleCard } from "./TimeCapsuleCard";
import { buildTimeCapsule } from "./timeCapsule";
import { InsightsCard } from "./InsightsCard";
import { buildInsights } from "./insights";
import { WorkflowCheckupCard } from "./WorkflowCheckupCard";
import { buildWorkflowCheckup } from "./workflowCheckup";
import { MilestonesPanel } from "./MilestonesPanel";
import { milestonesOf } from "./milestones";
import {
  CompareView,
  COMPARE_A_OPTIONS,
  COMPARE_B_OPTIONS,
  type CompareAPreset,
  type CompareBPreset
} from "./CompareView";
import { previousRange, rangeLabel, type CompareRange } from "./compareRanges";
import { toolCensus } from "./toolCensus";
import { ToolCensusPanel } from "./ToolCensusPanel";
import { SetupTaxCard } from "./SetupTaxCard";
import { buildSetupTax } from "./setupTax";
import { SessionShapePanel } from "./SessionShapePanel";
import { UsageCalendarPanel } from "./UsageCalendarPanel";
import { CostHeatmapPanel } from "./CostHeatmapPanel";
import { ModelCostTrendPanel } from "./ModelCostTrendPanel";
import {
  addLocalDays,
  aggregateRange,
  dayStartOf,
  formatDayLabel,
  isoDayOf,
  OTHER_LABEL,
  totalsSum,
  type UsageTotals
} from "./usageAggregations";
import { buildAnomalyDays } from "./anomalyDays";
import { buildTrendChannel } from "./trendChannel";
import { modelTimeline } from "./modelTimeline";
import { toolCalendar } from "./toolCalendar";
import { contextQuantiles } from "./contextQuantiles";
import { DailyTrendChart } from "./DailyTrendChart";
import { StackedBar } from "./charts/StackedBar";
import { Heatmap } from "./charts/Heatmap";
import { usageSnapshotFileName, usageSnapshotHtml } from "./usageSnapshot";
import { SnapshotCompareDialog } from "./SnapshotCompareDialog";
import { SessionExportDialog } from "./SessionExportDialog";
import type { SessionExportFormat } from "./sessionExport";
import { buildSnapshotJson, snapshotJsonFileName, snapshotJsonText } from "./usageSnapshotJson";
import { StoryLogPanel } from "./StoryLogPanel";
import { storyLog } from "./storyLog";
import { todayReadingOf } from "./todayReading";
import { WeeklyDigestPanel } from "./WeeklyDigestPanel";
import { CrossSourcePanel } from "./CrossSourcePanel";
import { CrossTimelinePanel } from "./CrossTimelinePanel";
import { CodexSessionsPanel } from "./CodexSessionsPanel";
import { SessionComparePanel } from "./SessionComparePanel";
import { CostAttributionPanel } from "./CostAttributionPanel";
import { EquivalentsToggle } from "./EquivalentsToggle";
import { ModelSwapTable } from "./ModelSwapTable";
import { ModelMigrationBars } from "./ModelMigrationBars";
import { FreshnessBadge } from "./FreshnessBadge";
import { Sparkline } from "./Sparkline";
import { FingerprintPanel } from "./FingerprintPanel";
import { usePlan } from "./planLimits";
import {
  buildCostProvenance,
  COST_BASIS_LABELS,
  COST_BASIS_ORDER,
  sharePercentLabel
} from "./costProvenance";
import {
  buildSourceProvenance,
  projectSourceSplit,
  SOURCE_LABELS,
  SOURCE_ORDER,
  sourcePercentLabel,
  type ProjectSourceSplit
} from "./sourceProvenance";
import { SubscriptionTag } from "./CostBasisTag";
import { useSubscription } from "../settings/subscription";
import { WorkHabitsPanel } from "./WorkHabitsPanel";
import { SessionGanttPanel } from "./SessionGanttPanel";
import { PosterPanel } from "./PosterPanel";
import { ProjectArenaPanel } from "./ProjectArenaPanel";
import { ProjectCardsPanel } from "./ProjectCardsPanel";
import { ProjectDetailPanel } from "./ProjectDetailPanel";
import { TagCenterPanel } from "./TagCenterPanel";
import { Skeleton } from "../../components/Skeleton";
import { LensSlot } from "./LensSlot";
import { UsageLensEditor, UsageLensTrigger } from "./UsageLensBar";
import { resolveVisibleSections, useUsageLens } from "./usageLens";
import styles from "./UsageOverviewPage.module.css";

/**
 * 非缺省档按需加载。
 *
 * 「用量」档是页面的常态视图，它的面板全部留在本 chunk；错误 / 年报 /
 * 实验室只在用户显式切过去时才需要——尤其实验室一档要拉十七张卡，把它的
 * 代码留在用量档会白白压住每一次进入。里程碑只多一块排版（逻辑层照旧在
 * 本 chunk 里算，页头也要用它的读数），拆出去收益不足，保持静态。
 *
 * 引用写在模块级：加载一次即缓存，切回已访问档位不会再出现骨架。
 */
const ErrorOverviewSection = lazy(() =>
  import("./ErrorOverviewSection").then((module) => ({
    default: module.ErrorOverviewSection
  }))
);

const AnnualReportPanel = lazy(() =>
  import("./AnnualReportPanel").then((module) => ({ default: module.AnnualReportPanel }))
);

const LabView = lazy(() =>
  import("./LabView").then((module) => ({ default: module.LabView }))
);

/**
 * 切档占位：页头保持不动，只有档位主体在等代码。`min-height` 与一张通栏
 * 面板同档，避免骨架出现/撤走时整页高度跳两次。
 */
function ViewFallback() {
  return (
    <div className={styles.viewFallback} data-probe-pending>
      <Skeleton variant="table" rows={5} label="正在加载视图" />
    </div>
  );
}

/**
 * 第二段（Issue #455）尚未回填正文时的等待态。
 *
 * 只用于**依赖正文或工具路径**的视图（错误预览/档案、故事、项目记忆、
 * 实验室里的提问画像与文件足迹）。首屏「用量」档全部读数都由纯数字投影
 * 喂饱，不使用这个占位；它出现的地方若拿空正文直接算，会把「还没读到」
 * 说成「没有内容」，那比多等几秒更糟。
 */
function HydratingPlaceholder() {
  return (
    <div className={styles.viewFallback} data-probe="usage-content-pending">
      <Skeleton variant="table" rows={4} label="正在补载正文" />
    </div>
  );
}

const RANGE_KEY = "cca-usage-range";
const RANGE_OPTIONS = [7, 30, 90] as const;
type UsageRange = (typeof RANGE_OPTIONS)[number];

/**
 * 页内子视图（N1 / Round Y）：缺省仍是「用量」——错误分析与里程碑都是显式选择，
 * 首屏不被垄断。四档共用同一次扫描（里程碑与年报都吃同一份全历史 `inputs`，
 * 零新增 I/O）。
 */
const VIEW_KEY = "cca-usage-view";
export type UsageView =
  | "usage"
  | "compare"
  | "milestones"
  | "errors"
  | "annual"
  | "lab"
  | "chronicle"
  | "memory";

/**
 * 每一档的 `title` 回答「切过去能看什么」（Issue #354）——七个名字本身只说明
 * 了分档，新用户读不出「实验室」「故事」「项目」各自在回答什么问题。文案必须
 * 是一句「看什么」，不是功能清单；`aria-label="总览视图"` 与分档结构都不动。
 */
const VIEW_ITEMS: SegmentedItem<UsageView>[] = [
  { value: "usage", label: "用量", title: "这段时间用了多少：读数、趋势与分布" },
  // 「对照」紧挨「用量」：它比的就是用量档的读数，只是换成两段区间并排。
  { value: "compare", label: "对照", title: "并排比较两个时间段：读数、分布与日趋势" },
  { value: "milestones", label: "里程碑", title: "全历史里值得记住的第一次与最大值" },
  { value: "errors", label: "错误", title: "工具失败的时间线与聚类档案" },
  // 年报排最后：前两档都是「这一年/这一窗口的读数」，年报是「回看整段」，
  // 它需要一个年度的上下文才读得懂，所以不插在中间。
  { value: "annual", label: "年报", title: "按年回看：逐月卡与全年排行" },
  // 实验室（Round FF）排在最末：前四档是「一种读法」，实验室是「十几种读法
  // 的集合」——它是读法的容器，理应最后。
  { value: "lab", label: "实验室", title: "十几种额外的读法：指纹、热力、流向、擂台…" },
  // 故事（Chronicle）排在实验室之后：它不是一种「读数档」，而是一篇把
  // 前几档的数字串起来的叙事——读者看完读数再来读它，顺序才对。
  { value: "chronicle", label: "故事", title: "把窗口内的数字写成一篇可读的叙事" },
  // 项目记忆（Project Memory）：按项目收口的可检索档案，是「回到某个项目
  // 前该知道什么」的入口，放在最后与故事相邻。
  {
    value: "memory",
    label: "项目",
    title: "回到某个项目前该知道什么：上次做到哪、钱花在哪个分支、命令与坑"
  }
];

const RANGE_ITEMS: SegmentedItem<string>[] = RANGE_OPTIONS.map((option) => ({
  value: String(option),
  label: `近 ${option} 天`
}));

/** 分段控件的值是字符串，这里把它窄化回数字档位（不用类型断言）。 */
function toRange(value: string): UsageRange {
  return value === "7" ? 7 : value === "90" ? 90 : 30;
}

function readStoredRange(): UsageRange {
  try {
    const stored = localStorage.getItem(RANGE_KEY);
    for (const option of RANGE_OPTIONS) {
      if (stored === String(option)) return option;
    }
  } catch {
    // localStorage may be unavailable; the default range still works.
  }
  return 30;
}

/**
 * 「对照」的 A / B 预设各自独立持久化（Issue #377）。A 只有 7/30/90，B 多
 * 一个「上一个等长区间」；默认 A=近 7 天、B=上一个等长区间——这是「这周和
 * 上周比」最自然的起点。存储值不可信，认不出的一律回退默认。
 */
const COMPARE_A_KEY = "cca-usage-compare-a";
const COMPARE_B_KEY = "cca-usage-compare-b";

function readStoredCompareA(): CompareAPreset {
  try {
    const stored = localStorage.getItem(COMPARE_A_KEY);
    for (const option of COMPARE_A_OPTIONS) {
      if (stored === option) return option;
    }
  } catch {
    // See readStoredRange: persistence is optional.
  }
  return "7";
}

function readStoredCompareB(): CompareBPreset {
  try {
    const stored = localStorage.getItem(COMPARE_B_KEY);
    for (const option of COMPARE_B_OPTIONS) {
      if (stored === option) return option;
    }
  } catch {
    // See readStoredRange: persistence is optional.
  }
  return "previous";
}

/** Stored values are untrusted: anything unknown falls back to the usage view. */
function readStoredView(): UsageView {
  try {
    const stored = localStorage.getItem(VIEW_KEY);
    if (stored === "errors") return "errors";
    if (stored === "compare") return "compare";
    if (stored === "milestones") return "milestones";
    if (stored === "annual") return "annual";
    if (stored === "lab") return "lab";
    if (stored === "chronicle") return "chronicle";
    if (stored === "memory") return "memory";
  } catch {
    // See readStoredRange: persistence is optional.
  }
  return "usage";
}

/**
 * 活跃时段的两种画法（F4）：热力图是 7×24 的网格，时钟把同一份数据折成
 * 24 个小时的极坐标。两者共用 `range.hourly`，切换不改变任何一个数字；
 * 默认仍是热力图，旧会话的行为不变。
 */
const ACTIVITY_KEY = "cca-usage-activity";
type ActivityView = "heatmap" | "clock";

const ACTIVITY_ITEMS: SegmentedItem<ActivityView>[] = [
  { value: "heatmap", label: "热力图" },
  { value: "clock", label: "时钟" }
];

function readStoredActivityView(): ActivityView {
  try {
    return localStorage.getItem(ACTIVITY_KEY) === "clock" ? "clock" : "heatmap";
  } catch {
    // See readStoredRange: persistence is optional.
    return "heatmap";
  }
}

/**
 * 长图调色板：从根元素的令牌现值取色，长图因此跟随主题（含强调色预设），
 * 这一层不出现任何颜色字面量。与海报的 `readPalette` 同一做法；这里用
 * `--text-tertiary` 作为次要文字色——故事正文的层级低于海报标题，长图里
 * 注释 / 脚注也应是这一档。
 */
function readChroniclePalette(): PosterPalette {
  if (typeof window === "undefined") {
    return { bg: "", text: "", muted: "", accent: "", border: "" };
  }
  const computed = getComputedStyle(document.documentElement);
  const read = (name: string) => computed.getPropertyValue(name).trim();
  return {
    bg: read("--bg"),
    text: read("--text"),
    muted: read("--text-tertiary"),
    accent: read("--accent"),
    border: read("--border")
  };
}

/**
 * The trend's token selector. "全部" is the four counters summed — the KPI
 * headline figure — while the other four isolate one counter, because a day
 * dominated by cache reads and a day dominated by output look identical under
 * a single merged number.
 */
const TOKEN_CLASSES = [
  { key: "total", label: "全部" },
  { key: "input", label: "输入" },
  { key: "output", label: "输出" },
  { key: "cacheCreation", label: "缓存写入" },
  { key: "cacheRead", label: "缓存读取" }
] as const;
type TokenClass = (typeof TOKEN_CLASSES)[number]["key"];

const CLASS_ITEMS: SegmentedItem<TokenClass>[] = TOKEN_CLASSES.map((option) => ({
  value: option.key,
  label: option.label
}));

function tokenClassValue(totals: UsageTotals, tokenClass: TokenClass): number {
  return tokenClass === "total" ? totalsSum(totals) : totals[tokenClass];
}

export function UsageOverviewPage({
  onOpenSession,
  onRevealRecord,
  dayRequest,
  onDayRequestHandled,
  viewRequest,
  onViewRequestHandled,
  codexRequest,
  onCodexRequestHandled
}: {
  /** 压缩统计 top3 行的「打开会话」回调；缺省（单测）时行不可点。 */
  onOpenSession?: (session: SessionMeta) => void;
  /** 错误事件行的「跳回会话分析定位」回调（N1，与全局搜索的 onReveal 同款）。 */
  onRevealRecord?: (path: string, recordId: string | null) => void;
  /**
   * 外部请求展开日历某天（Issue #501 的提醒中心）：与页面内部的里程碑下钻
   * 共用 `dayDrill` 通道，日历面板仍自持展开状态。
   */
  dayRequest?: { dayStart: number; nonce: number } | null;
  /** 请求已消费的信号（AppShell 据此把 `dayRequest` 置回 null）。 */
  onDayRequestHandled?: () => void;
  /**
   * 命令面板直达某个用量子视图（Issue #549）：与 `dayRequest` 同款握手，
   * 页面挂载后才消费（懒加载），`nonce` 防同一请求重复消费。
   */
  viewRequest?: { view: UsageView; nonce: number } | null;
  /** 请求已消费的信号（AppShell 据此把 `viewRequest` 置回 null）。 */
  onViewRequestHandled?: () => void;
  /**
   * 全局搜索的 Codex 命中（Issue #555）：切到「用量」档、打开 Codex 会话
   * 面板，并把路径交给面板展开对应会话。与 `viewRequest` 同款请求 + nonce 握手。
   */
  codexRequest?: { path: string; nonce: number } | null;
  /** 请求已消费的信号（AppShell 据此把 `codexRequest` 置回 null）。 */
  onCodexRequestHandled?: () => void;
} = {}) {
  const {
    inputs,
    progress,
    scanning,
    hydrating,
    codexBackfill,
    error,
    skipped,
    refresh,
    scannedAt,
    rootCheck
  } = useUsageOverview();
  const [days, setDays] = useState<UsageRange>(readStoredRange);
  // 对照的两段区间各自独立（Issue #377）：A 只有 7/30/90，B 多一个
  // 「上一个等长区间」。now 取挂载时刻并保持稳定（与 calendarNow 同款取舍），
  // 否则每 30 秒 tick 一次会让两张分布图同时重算。
  const [compareA, setCompareA] = useState<CompareAPreset>(readStoredCompareA);
  const [compareB, setCompareB] = useState<CompareBPreset>(readStoredCompareB);
  const [compareNow] = useState(() => Date.now());
  const [tokenClass, setTokenClass] = useState<TokenClass>("total");
  const [modelView, setModelView] = useState<"share" | "swap" | "migration">("share");
  const [view, setView] = useState<UsageView>(readStoredView);
  // 保存的视角（Issue #481）：只决定「哪些板块显示」，不参与任何数据计算。
  // 展开状态住在页面：空视角的空态也要能把编辑区打开。
  const lens = useUsageLens();
  const lensVisible = resolveVisibleSections(lens);
  const [lensEditing, setLensEditing] = useState(false);
  // 项目档的当前项目（Issue #397）：切换条是两张卡之上唯一的选择器，
  // `null` = 还没手动选过，交给 `buildProjectHandoff` 回退到最近有会话的项目。
  const [activeProjectKey, setActiveProjectKey] = useState<string | null>(null);
  const [activityView, setActivityView] = useState<ActivityView>(readStoredActivityView);
  const [exporting, setExporting] = useState(false);
  // 长图导出与 Markdown 导出是两件事（一个走文本落盘、一个走二进制），
  // 各自的状态避免一边忙碌时把另一边的按钮文案改成「正在导出」；
  // 两个处理函数互相在入口处挡一次，按钮也交叉禁用——不会双触发。
  const [exportingCard, setExportingCard] = useState(false);
  // G10：对比浮层是纯前端产物，开关状态住页面（浮层本身无状态可存）。
  const [compareOpen, setCompareOpen] = useState(false);
  // Codex 会话只读面板（Issue #489）：入口在「跨来源对比」的 actions 区。
  // 状态住页面，是为了让面板与入口变兄弟节点（全宽展开，不套进对比面板）。
  // 与 `compareOpen` 的浮层不同——面板在文档流里，WKWebView 的 createPDF
  // 不会漏画 `position: fixed` 之外的普通块。
  const [codexSessionsOpen, setCodexSessionsOpen] = useState(false);
  const codexSessionsEntryRef = useRef<HTMLButtonElement>(null);
  // 项目详情（Issue #573）：点项目卡后在「项目卡片」板块内展开；null = 收起。
  // 面板只在打开时挂载（收起零高度），切换区间后若项目不在窗口内则显示如实空态。
  const [detailProject, setDetailProject] = useState<string | null>(null);
  // 全局搜索 → Codex 会话展开（Issue #555）：页面先消费外部请求，再把
  // `path` 转成面板的 `openRequest`，面板消费后回调收口。
  const [codexPanelRequest, setCodexPanelRequest] = useState<{
    path: string;
    nonce: number;
  } | null>(null);
  const closeCodexPanelRequest = useCallback(() => setCodexPanelRequest(null), []);
  const toggleCodexSessions = useCallback(() => {
    setCodexSessionsOpen((open) => !open);
    // 手动开合面板时不沿用未消费的搜索跳转请求。
    setCodexPanelRequest(null);
  }, []);
  const closeCodexSessions = useCallback(() => {
    setCodexSessionsOpen(false);
    setCodexPanelRequest(null);
    // 收起后把焦点还回入口：入口一直挂载着，不需要等下一帧。
    codexSessionsEntryRef.current?.focus();
  }, []);
  // Issue #425：会话数据导出浮层。与「导出快照」并列的第二个出口——前者给
  // 人看（HTML），这里给脚本（JSON / NDJSON / CSV 契约）。
  const [sessionExportOpen, setSessionExportOpen] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  // 里程碑 → 日历的下钻请求（Round Y #214）：与 `AppShell` 的 `revealRequest`
  // 同款——请求带一个自增 nonce（不用 `Date.now()`：同毫秒的两次点击是两次
  // 独立请求，第二次要能收起），面板消费后回调把它清掉。
  const [dayDrill, setDayDrill] = useState<{ dayStart: number; nonce: number } | null>(null);
  const dayDrillSeq = useRef(0);
  // 外部（提醒中心）请求展开某天：切回「用量」档后把请求转进页面自己的
  // `dayDrill`，再回调收口。不另造第二份下钻状态——日历面板只认一条通道。
  // 等扫描落定再转交：从其它标签页点进来时页面刚挂载，日历还没有当天会话，
  // 提前消费请求会被日历当成「0 会话日」丢掉。
  useEffect(() => {
    if (!dayRequest) return;
    setView("usage");
    if (scanning) return;
    dayDrillSeq.current += 1;
    setDayDrill({ dayStart: dayRequest.dayStart, nonce: dayDrillSeq.current });
    onDayRequestHandled?.();
  }, [dayRequest, scanning, onDayRequestHandled]);
  // 命令面板 → 用量子视图直达（Issue #549）：与 dayRequest 同一套「请求 + nonce +
  // 消费后回调收口」握手。nonce 已消费就忽略，避免父层没清请求时反复把用户
  // 从刚切走的档位拽回来。
  const consumedViewRequestRef = useRef<number | null>(null);
  useEffect(() => {
    if (!viewRequest) return;
    if (consumedViewRequestRef.current === viewRequest.nonce) return;
    consumedViewRequestRef.current = viewRequest.nonce;
    setView(viewRequest.view);
    onViewRequestHandled?.();
  }, [viewRequest, onViewRequestHandled]);
  // 全局搜索 → Codex 会话（Issue #555）：切到「用量」档（面板住在该档的
  // 跨来源板块里）、打开 Codex 面板，把路径转成面板的 openRequest；同一
  // nonce 不重复消费，页面懒加载挂载后照样生效。
  const consumedCodexRequestRef = useRef<number | null>(null);
  useEffect(() => {
    if (!codexRequest) return;
    if (consumedCodexRequestRef.current === codexRequest.nonce) return;
    consumedCodexRequestRef.current = codexRequest.nonce;
    setView("usage");
    setCodexSessionsOpen(true);
    setCodexPanelRequest({ path: codexRequest.path, nonce: codexRequest.nonce });
    onCodexRequestHandled?.();
  }, [codexRequest, onCodexRequestHandled]);
  // 报告落款要写版本号；取不到就留空（宁可少一行信息，也不写一个假版本）。
  const [appVersion, setAppVersion] = useState("");
  const bridges = useBridges();
  // 月度报告自动归档（Issue #512）：扫描与正文回填都完成后运行一次，
  // 每月只自动写一次（文件已存在跳过），失败静默、不阻塞任何页面状态。
  useMonthlyReportArchive({
    fs: bridges.fs,
    inputs,
    scanning,
    hydrating
  });
  const { notify } = useNotifications();
  // 计费读数的唯一实例：计费卡与「导出快照」共用同一份 `now` 与同一批窗口
  // 数学（Issue #174），同屏与文件里不可能各算一套。
  const readouts = useBillingReadouts(inputs);
  // 官方限额快照（Issue #432 第二步）：与本地计费读数并列的第二来源。
  // 页面读一次并传给卡，卡继续只做展示——不在渲染里新开 I/O。
  const officialLimits = useOfficialLimits();
  // 页面级本地兜底提醒（Issue #436）：官方层由应用级 LimitAlertWatcher 负责；
  // 本页只补官方不可用时的本地估算，并随 30 秒读数 tick 评估，不另起定时器。
  useLimitAlerts({ official: officialLimits, readouts });
  // 消耗日历的窗口终点（Issue #187）：readouts 之外另取一个时钟实例——日历
  // 不参与计费对账，滚动 365 天窗口不需要 30 秒 tick；取挂载那一刻并保持
  // 稳定，memo 才不会每帧失效（跨天挂机不重算，与其它面板同一取舍）。
  const [calendarNow] = useState(() => Date.now());
  // 里程碑的 `now`（Round Y §5）：与 calendarNow 同一条取舍——取挂载那一刻并
  // 保持稳定。报告里的每条事实都是历史的，它只盖 `generatedAt`。
  const [milestonesNow] = useState(() => Date.now());
  // 值得注意的变化（Issue #383）：与时间胶囊同一条取舍——`now` 取挂载时刻并
  // 保持稳定。它只影响「近 N 天」的本地日边界，30 秒 tick 重算一遍六条规则
  // 没有意义。
  const [insightsNow] = useState(() => Date.now());
  // 实验室的 `now`（Round FF §0.3）：十张卡共用挂载时刻并保持稳定，否则每 30
  // 秒 tick 一次会让十张图同时重算；与 calendarNow / milestonesNow 同一取舍。
  const [labNow] = useState(() => Date.now());
  // 周预算取自设置里的自设数字（不自己解析 localStorage）；没有预算的跑道
  // 只画实际线与预测线，不给不存在的百分比。
  const plan = usePlan();
  // 付费方式是用户在本机的声明（日志里没有），只影响「是否挂一枚订阅标签」，
  // 不参与任何金额或占比计算。
  const subscription = useSubscription();
  // 自定义模型价格（Issue #487）：订阅只为让本页的读数在设置改动后立刻
  // 重算；价格本身仍只通过 `estimateCost` / `priceForModel` 读取。
  const customPricing = useCustomPricing();

  useEffect(() => {
    try {
      localStorage.setItem(RANGE_KEY, String(days));
    } catch {
      // See readStoredRange: persistence is optional.
    }
  }, [days]);

  useEffect(() => {
    try {
      localStorage.setItem(COMPARE_A_KEY, compareA);
    } catch {
      // See readStoredRange: persistence is optional.
    }
  }, [compareA]);

  useEffect(() => {
    try {
      localStorage.setItem(COMPARE_B_KEY, compareB);
    } catch {
      // See readStoredRange: persistence is optional.
    }
  }, [compareB]);

  useEffect(() => {
    try {
      localStorage.setItem(VIEW_KEY, view);
    } catch {
      // See readStoredView: persistence is optional.
    }
  }, [view]);

  useEffect(() => {
    try {
      localStorage.setItem(ACTIVITY_KEY, activityView);
    } catch {
      // See readStoredActivityView: persistence is optional.
    }
  }, [activityView]);

  // 视角编辑区只属于「用量」档：切走时收起，回来时不会突然展开一个
  // 用户已经不记得打开过的编辑器。视角本身仍然保持激活。
  useEffect(() => {
    if (view !== "usage") setLensEditing(false);
  }, [view]);

  useEffect(() => {
    let cancelled = false;
    const pending = bridges.updater?.appVersion();
    pending
      ?.then((value) => {
        if (!cancelled) setAppVersion(value);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [bridges]);

  const range = useMemo(() => aggregateRange(inputs, days), [inputs, days]);
  // 对照的两段区间：A 由预设档位决定；B 可以在预设之外选「上一个等长区间」，
  // 此时长度跟随 A、终点紧贴 A 之前（首尾相接因此不重叠）。
  const compareRangeA = useMemo<CompareRange>(() => {
    const startDay = addLocalDays(dayStartOf(compareNow), -(Number(compareA) - 1));
    return { startDay, days: Number(compareA) };
  }, [compareA, compareNow]);
  const compareRangeB = useMemo<CompareRange>(() => {
    if (compareB === "previous") return previousRange(compareRangeA);
    const startDay = addLocalDays(dayStartOf(compareNow), -(Number(compareB) - 1));
    return { startDay, days: Number(compareB) };
  }, [compareB, compareNow, compareRangeA]);
  // 压缩统计与 aggregateRange 同一口径的时间窗（周期口径与页面控件一致）。
  const compaction = useMemo(() => compactionStats(inputs, days), [inputs, days]);
  // 错误聚合同位（design §8）：与压缩统计一样独立 memo，不进既有聚合桶。
  const errorStats = useMemo(() => mergeErrorStats(inputs, days), [inputs, days]);
  // 工具普查（N3）同位：窗口化口径与上两者一致，不进既有聚合桶。
  // `now` 显式传入（Issue #420）：请求固定开销卡要报「已关联 / 总请求」，
  // 它与普查必须对「本窗口」用同一个凌晨边界，否则两处的覆盖率会差一天。
  const census = useMemo(
    () => toolCensus(inputs, days, readouts.now),
    [inputs, days, readouts.now]
  );
  // 请求固定开销（Issue #420）：纯函数只吃窗口输入与同一份普查，不做 IO。
  const setupTax = useMemo(
    () => buildSetupTax(inputs, days, readouts.now, census),
    [inputs, days, readouts.now, census]
  );
  const toolFacts = useMemo(
    () => inputs.flatMap((input) => input.toolCalls ?? []),
    [inputs]
  );
  // 工具月历（G6）同位：吃**全历史** inputs（回归/弃用周期要看长趋势，窗口
  // 只截到近 90 天会把「弃用了半年的工具」直接截没），now 用模块缺省
  // Date.now()——月粒度下重扫的分钟级抖动无感，不占 30s tick。
  const calendarRows = useMemo(() => toolCalendar(inputs), [inputs]);
  // 窗口化输入（会话形状卡 Round II + 工作日志 P0-1）：两者都只谈「窗口内的
  // 会话」，所以按页面时间控件先把 inputs 截到窗口再喂——与 aggregateRange
  // 的 startTs 同款口径。**工作日志必须吃这一份**，否则 30 天档会讲出窗口外
  // 的日子（评审 P0-1：与 KPI 数字互相矛盾）。
  const shapeInputs = useMemo(() => {
    const startTs = addLocalDays(dayStartOf(readouts.now), -(days - 1));
    return inputs.map((input) => ({
      ...input,
      records: input.records.filter((record) => record.timestamp >= startTs)
    }));
  }, [inputs, days, readouts.now]);
  // 工作日志与首屏「今天」共用同一份日行（Issue #342）：在这里算一次，
  // 往下传给面板，避免 StoryLogPanel 内部再遍历一遍全量记录。
  const storyDays = useMemo(() => storyLog(shapeInputs), [shapeInputs]);
  // 「今天」格固定本地今天，不受区间档位影响；今天没有记录时显示 0 而不是隐藏。
  const today = useMemo(
    () => todayReadingOf(storyDays, readouts.now),
    [storyDays, readouts.now]
  );
  // 会话上下文峰值分位（G7）：contextQuantiles 是纯函数（无窗口概念），这里
  // 按页面控件的时间窗先截 inputs 再喂它——窗口口径与 aggregateRange 同款
  //（usageAggregations.ts：startTs = dayStartOf(now) - (days-1) 天）。now 与
  // 里程碑一样取挂载时刻：分位是「这一窗读数」，30s tick 会让 P99 在两行
  // 之间跳动，没有必要。
  const contextQuantilesWindow = useMemo(() => {
    const startTs = addLocalDays(dayStartOf(milestonesNow), -(days - 1));
    const windowed = inputs.map((input) => ({
      ...input,
      records: input.records.filter((record) => record.timestamp >= startTs)
    }));
    return contextQuantiles(windowed);
  }, [inputs, days, milestonesNow]);

  // H7 缓存命中率：按自然周把窗口内的记录折成 CacheWeek[]。
  // 模型的口径是 hitRate = cacheRead / (cacheRead + input)，所以这里喂的
  // `inputTokens` 必须是「分母里除 cacheRead 之外的部分」= input + cacheCreation；
  // 直接传 inputTokens 会把缓存写入漏出分母，命中率虚高。
  const cacheHealth = useMemo(() => {
    const startTs = addLocalDays(dayStartOf(readouts.now), -(days - 1));
    const buckets = new Map<number, { cacheReadTokens: number; inputTokens: number }>();
    for (const input of inputs) {
      for (const record of input.records) {
        if (record.timestamp < startTs) continue;
        const usage = record.usage;
        if (!usage) continue;
        const weekStart = weekStartOf(record.timestamp);
        const bucket = buckets.get(weekStart) ?? { cacheReadTokens: 0, inputTokens: 0 };
        bucket.cacheReadTokens += usage.cacheReadTokens ?? 0;
        bucket.inputTokens += (usage.inputTokens ?? 0) + (usage.cacheCreationTokens ?? 0);
        buckets.set(weekStart, bucket);
      }
    }
    return cacheHealthOf(
      [...buckets.entries()].map(([weekStart, bucket]) => ({ weekStart, ...bucket }))
    );
  }, [inputs, days, readouts.now]);
  // 里程碑（Round Y #214）同位：吃同一份**全历史** inputs，一次遍历折成三层
  // 清单。它与 7/30/90 区间正交（全历史口径），所以不依赖 `days`；R9 要求只在
  // `inputs` 变化时重算，这里靠 memo 的依赖保证。
  const milestoneReport = useMemo(
    () => milestonesOf(inputs, milestonesNow),
    [inputs, milestonesNow]
  );

  const cost = useMemo(() => {
    let usd = 0;
    let hasUnknown = false;
    let unknownTokens = 0;
    for (const [model, totals] of range.models) {
      const estimate = estimateCost(totals, model);
      if ("unknownModel" in estimate) {
        hasUnknown = true;
        unknownTokens += totalsSum(totals);
      } else {
        usd += estimate.usd;
      }
    }
    return { usd, hasUnknown, unknownTokens };
  }, [range, customPricing]);
  // 本窗口实际命中自定义价的模型 id（去重、排序稳定）。只用于读数旁的
  // 口径标注，不改变任何金额计算。
  const customPricedModels = useMemo(
    () => [...range.models.keys()].filter(isCustomPriced).sort(),
    [range, customPricing]
  );

  // 成本口径带（Issue #422）：与 KPI 的「估算成本」同一窗口、同一份 inputs。
  // 基数是 token，不是美元——记录金额与折算金额测的是同一批 token，不能
  // 相加或相除。订阅状态只是透传，不改变任何数值。
  const costProvenance = useMemo(
    () => buildCostProvenance(inputs, days, readouts.now, subscription),
    [inputs, days, readouts.now, subscription, customPricing]
  );
  const costBasisNote = useMemo(() => {
    const base =
      "百分比按 token 计算：每个 token 只归一个口径，三项合计 100%。记录金额与折算金额测的是同一批 token，不能相加；单个会话的记录金额见「会话账单」。";
    const windowNote =
      costProvenance.calculated.sessions === 0
        ? " 本窗口的模型都不在定价快照里；没有可折算的金额。"
        : costProvenance.recorded === null
          ? " 本窗口没有任何会话带成本记录；下面是按定价快照折算的口径。"
          : "";
    const skipped =
      costProvenance.caveats.unreadableCostStates > 0
        ? ` 另有 ${costProvenance.caveats.unreadableCostStates} 条成本记录无法读取，已跳过。`
        : "";
    return `${base}${windowNote}${skipped}`;
  }, [costProvenance]);
  const costBasisAria = useMemo(() => {
    const parts = COST_BASIS_ORDER.map((basis) => {
      const percent = sharePercentLabel(
        costProvenance.sharePercents[basis],
        costProvenance.shares[basis]
      );
      return `${COST_BASIS_LABELS[basis]} ${percent}`;
    });
    return `成本口径：${parts.join("，")}；按 token 计算，三项合计 100%`;
  }, [costProvenance]);
  // 只有「需要说明的差异」才占版面（Issue #422 · 方案 C）：
  // - 有工具记录的成本（recorded），或
  // - 有无法定价的 token（unpriced）。
  // 若全部都是 calculated，这块只会写「计算 100%」，与 KPI 脚注的
  // 「估算成本按定价快照折算」完全重复——没有要说的就不占首屏。
  const showsCostBasis =
    costProvenance.status === "ok" &&
    (costProvenance.recorded !== null || costProvenance.unpriced.tokens > 0);

  // 来源口径带（Issue #447）：与 KPI 同一窗口、同一份 `aggregateRange` 结果。
  // 没有 Codex token 时返回 null，整块不渲染——纯 Claude 用户看不到一行
  // 「Codex 0%」的噪音。取整与成本口径带共用最大余数法。
  const sourceProvenance = useMemo(
    () => buildSourceProvenance(range.sourceTotals),
    [range.sourceTotals]
  );
  const sourceAria = useMemo(() => {
    if (!sourceProvenance) return "";
    const parts = SOURCE_ORDER.map((source) => {
      const percent = sourcePercentLabel(
        sourceProvenance.percents[source],
        sourceProvenance.shares[source]
      );
      return `${SOURCE_LABELS[source]} ${percent}`;
    });
    return `来源口径：${parts.join("，")}；按 token 计算，两项合计 100%`;
  }, [sourceProvenance]);

  const trendData = useMemo(
    () =>
      range.dailySeries.map((point) => ({
        label: formatDayLabel(point.dayStart),
        value: tokenClassValue(point, tokenClass)
      })),
    [range, tokenClass]
  );

  // E1/E2 (Round EE)：趋势与异常共用同一份「按天」序列——就是这张图正在画
  // 的那一列（tokenClass 切换时两者一起换口径）。补零由 aggregateRange 的
  // dailySeries 保证，模型层只做 MA / 斜率 / z 分数。
  const trendDays = useMemo(
    () =>
      range.dailySeries.map((point) => ({
        date: isoDayOf(point.dayStart),
        tokens: tokenClassValue(point, tokenClass)
      })),
    [range, tokenClass]
  );
  const trend = useMemo(() => buildTrendChannel(trendDays), [trendDays]);
  const anomalyDays = useMemo(() => buildAnomalyDays(trendDays), [trendDays]);
  // 图按位置对齐（与 trendData 同长），日历按 dayStart 查表。
  const anomalyByIndex = useMemo(
    () => anomalyDays.map((day) => (day.kind === "-" && day.z === null ? null : day)),
    [anomalyDays]
  );
  const anomalyByDay = useMemo(() => {
    const map = new Map<number, (typeof anomalyDays)[number]>();
    range.dailySeries.forEach((point, index) => {
      const day = anomalyByIndex[index];
      if (day) map.set(point.dayStart, day);
    });
    return map;
  }, [range.dailySeries, anomalyByIndex]);

  // E10 (Round EE)：KPI 卡里的走势只画最后 7 天。只有「按天有序列」的两张卡
  // 能画——会话数与成本没有按天的模型输出，宁可留白也不编一条线。
  const sparkTokens = useMemo(
    () => range.dailySeries.slice(-7).map((point) => totalsSum(point)),
    [range.dailySeries]
  );
  const sparkMessages = useMemo(
    () => range.dailySeries.slice(-7).map((point) => point.messages),
    [range.dailySeries]
  );

  // H1 晨报（Round HH）：候选池、阈值与中文短句全在 dailyBriefing.ts，页面只
  // 负责把对齐给它的输入凑齐——不重算任何阈值，也不复核「预算是否真到 85%」。
  // 异常序列取「全部 token」：晨报说的是「昨天不对劲」，那是总量的事，不该跟
  // 日图当前选中的 token 口径（输入/输出/缓存…）走。
  const totalTrendDays = useMemo(
    () =>
      range.dailySeries.map((point) => ({
        date: isoDayOf(point.dayStart),
        tokens: totalsSum(point)
      })),
    [range.dailySeries]
  );
  const briefingAnomalies = useMemo(
    () => buildAnomalyDays(totalTrendDays),
    [totalTrendDays]
  );
  // 异常日主动提醒（Issue #471）：与晨报共用同一份异常序列与同一句文案，
  // 但只在用量页挂载时评估——每日 token 依赖会话扫描，应用级通道拿不到。
  // 等 `scanning` 落定再判断，避免把「还没读到」当成「那天没用」。
  useAnomalyAlerts({
    anomalies: briefingAnomalies,
    now: readouts.now,
    ready: !scanning
  });
  // 成本异常日提醒（Issue #559）：必须排在 token 异常日之后——同日两条都命中时
  // token 异常先投递并 mark，本 hook 以它作为 suppressedDates 跳过同一天。
  useCostAnomalyAlerts({
    inputs,
    now: readouts.now,
    ready: !scanning
  });
  // 月预算越线提醒（Issue #557）：与消耗日历同一口径（当月累计只算到今天、
  // 只计已定价部分）。与异常日提醒同一取舍用 `!scanning`：第一段投影已含
  // 数值，当月累计不受后台正文回填 / Codex 历史补全影响。
  useMonthlyBudgetAlerts({
    inputs,
    now: readouts.now,
    ready: !scanning
  });
  // 周战报卡自己会再算一遍（同一份 inputs、同一个 now）；这里按同一口径重算，
  // 不把面板的内部 memo 提成跨组件状态——两处都纯函数，重复的只是 O(记录数)。
  const briefingDigest = useMemo(
    () => buildWeeklyDigest(inputs, readouts.now),
    [inputs, readouts.now]
  );
  const briefing = useMemo(() => {
    const todayStart = dayStartOf(readouts.now);
    const byDay = new Map(range.dailySeries.map((point) => [point.dayStart, point]));
    const dayAt = (offset: number) => byDay.get(addLocalDays(todayStart, offset));
    // 「安静」从昨天往前数：今天还没过完，把「今天还没有消息」算成一天会让
    // 一句提醒在早饭前就冒出来。
    let quietDays = 0;
    for (let offset = -1; offset >= -range.dailySeries.length; offset -= 1) {
      const day = dayAt(offset);
      if (!day || day.messages > 0) break;
      quietDays += 1;
    }
    const yesterday = dayAt(-1);
    const previous = dayAt(-2);
    return briefingOf(
      {
        weekly: briefingDigest,
        anomalies: briefingAnomalies,
        forecast: readouts.active
          ? buildLimitForecast(readouts.active, readouts.plan.limitTokens, readouts.now)
          : null,
        errorStats: { total: errorStats.total.api + errorStats.total.tool },
        yesterdayTokens: yesterday ? totalsSum(yesterday) : 0,
        prevTokens: previous ? totalsSum(previous) : 0,
        quietDays
      },
      readouts.now
    );
  }, [range.dailySeries, briefingAnomalies, briefingDigest, readouts, errorStats]);

  // H2 的样本天数：窗口里有 token 读数的天数（aggregateRange 已补零，所以
  // 「有读数」= 当天 token 合计 > 0）。少于 3 天时推演卡不给滑杆。
  const sampleDays = useMemo(
    () => range.dailySeries.filter((point) => totalsSum(point) > 0).length,
    [range.dailySeries]
  );

  // 新鲜度只关心「最后一条记录」与「最后一次扫描」两个时刻；相对时间由
  // `readouts.now`（30 秒 tick）驱动，不用 `Date.now()`——否则同一屏里两个
  // 「N 分钟前」会各说各的。
  const lastRecordAt = useMemo(() => {
    let latest = Number.NEGATIVE_INFINITY;
    for (const input of inputs) {
      for (const record of input.records) {
        if (record.timestamp > latest) latest = record.timestamp;
      }
    }
    return Number.isFinite(latest) ? latest : null;
  }, [inputs]);

  // E6：迁移只画所选窗口。模型层按会话收口、不认 days，所以这里做一次
  // 「时间戳筛选」——不重算任何聚合，只把窗口外的记录挡在输入之外。
  // windowed 同时喂 H6 跷跷板（同一窗口、同一份记录，两个面板不各筛一遍）。
  const migration = useMemo(() => {
    const windowStart = addLocalDays(dayStartOf(readouts.now), -(days - 1));
    const windowEnd = addLocalDays(dayStartOf(readouts.now), 1);
    const windowed = inputs.map((input) => ({
      ...input,
      records: input.records.filter(
        (record) => record.timestamp >= windowStart && record.timestamp < windowEnd
      )
    }));
    return { ...modelTimeline(windowed), start: windowStart, end: windowEnd, windowed };
  }, [inputs, days, readouts.now]);

  // Chronicle（故事）：与工作日志、会话形状吃**同一份窗口化输入**，保证
  // 故事里的数字和同屏 KPI 是同一段区间；模型层还会按 days 再裁一次。
  const chronicle = useMemo(
    () => buildChronicle(shapeInputs, days, readouts.now),
    [shapeInputs, days, readouts.now]
  );

  // 项目记忆：同一份窗口化输入按项目收口；模型层自己再按 days 裁一次。
  const projectMemories = useMemo(
    () => buildProjectMemories(shapeInputs, days, readouts.now),
    [shapeInputs, days, readouts.now]
  );

  // 项目接续（Issue #397）：吃**全历史 inputs**，由模型层自己裁窗口——
  // 「时间未知」的判定要看到窗口外的记录（有记录但窗口内没有可用时间戳，
  // 且 mtime 落在窗口内才算），先按 startTs 过滤会把这些会话误删。窗口口径
  // 与项目记忆相同（左界最近 N 个本地日，右界 `now`），两张卡的会话数不会
  // 因为窗口口径不同而对不上。`activeProjectKey` 由切换条写入；传入的 key
  // 不在窗口内时模型层回退到最近有会话的项目。
  const handoff = useMemo(
    () => buildProjectHandoff(inputs, days, readouts.now, activeProjectKey),
    [inputs, days, readouts.now, activeProjectKey]
  );

  // 时间胶囊吃**全历史** inputs（不是页面区间）：它回看的是去年/上月/100 天前
  // 的同一天，跟着区间控件伸缩就失去了「看看过去」的意义。
  const timeCapsule = useMemo(
    () => buildTimeCapsule(inputs, readouts.now),
    [inputs, readouts.now]
  );
  // 值得注意的变化（Issue #383）：扫描中不产出——半份数据可能造出假洞察。
  // 扫描完成后才跑六条规则；`insightsNow` 稳定，区间控件变化时才重算。
  const insights = useMemo(
    () => (scanning ? [] : buildInsights(inputs, days, insightsNow)),
    [inputs, days, insightsNow, scanning]
  );
  // 工作流体检（Issue #391）：与 insights 共用同一个 `insightsNow`——两张卡
  // 在同一屏里说话，窗口标签必须同源。扫描中页面不渲染它，这里也不必省。
  const workflowCheckup = useMemo(
    () => buildWorkflowCheckup(inputs, days, insightsNow),
    [inputs, days, insightsNow]
  );
  // 与占比图共用同一个索引：图例第 N 个模型在这里也是 --chart-N。
  const modelColors = useMemo(
    () => new Map(range.topModels.map((slice, index) => [slice.label, (index % 6) + 1])),
    [range.topModels]
  );

  // H6 跷跷板吃与迁移同一个窗口化输入（migration 的 windowed 记录序列）；
  // 月数 = 窗口覆盖的自然月（含空月）——<2 个月整块不渲染（一根条不成画）。
  // monthSpanOf 在模型层是全历史的，这里按窗口首末时间自己数月差 +1。
  const seesawMonthCount = useMemo(() => {
    const windowStart = addLocalDays(dayStartOf(readouts.now), -(days - 1));
    const windowEnd = addLocalDays(dayStartOf(readouts.now), 1);
    const start = new Date(windowStart);
    const end = new Date(windowEnd - 1);
    const monthDiff =
      (end.getFullYear() - start.getFullYear()) * 12 + (end.getMonth() - start.getMonth());
    return monthDiff + 1;
  }, [days, readouts.now]);

  // Buckets are keyed by the encoded project directory name; the sessions'
  // real paths come from the scan. First path wins — a project bucket can hold
  // sessions from several archive roots, and any of them names it truthfully.
  const projectPaths = useMemo(() => {
    const paths = new Map<string, string>();
    for (const input of inputs) {
      if (input.projectPath && !paths.has(input.projectLabel)) {
        paths.set(input.projectLabel, input.projectPath);
      }
    }
    return paths;
  }, [inputs]);

  // F1：项目 × 模型 × 四类计数器的交叉表已经在 aggregateRange 的同一次窗口
  // 遍历里建好，这里只做「折尾 + 排序 + 图」的纯计算，不新增 I/O。
  const flow = useMemo(() => buildFlowDiagram(range, projectPaths), [range, projectPaths]);
  // F4：与热力图吃同一份 `range.hourly`（7×24），折成 24 个小时合计；数字不变。
  const clock = useMemo(() => buildActivityClock(range.hourly), [range.hourly]);

  // 项目榜的来源拆分（Issue #447）：只给榜上的项目算，且只保留真的含
  // Codex 的——Claude-only 的行不出现第二行小字，行为与 #445 之前一致。
  const projectSources = useMemo(() => {
    const sources = new Map<string, ProjectSourceSplit>();
    for (const slice of range.topProjects) {
      if (slice.label === OTHER_LABEL) continue;
      const bucket = range.projects.get(slice.label);
      if (!bucket) continue;
      const split = projectSourceSplit(bucket);
      if (split) sources.set(slice.label, split);
    }
    return sources;
  }, [range.projects, range.topProjects]);

  const projectData = useMemo(
    () =>
      range.topProjects.map((slice) => {
        const path = projectPaths.get(slice.label);
        const split = projectSources.get(slice.label);
        return {
          value: slice.value,
          label: formatProjectPath(slice.label, path),
          hint: path ?? slice.label,
          ...(split ? { note: split.note } : {})
        };
      }),
    [range.topProjects, projectPaths, projectSources]
  );

  // Model ids are raw API identifiers; the legend and the bar share this one
  // mapping so the two never disagree, and the untouched id stays in the tooltip.
  const modelData = useMemo(
    () =>
      range.topModels.map((slice) => ({
        value: slice.value,
        label: formatModelId(slice.label),
        hint: slice.label
      })),
    [range.topModels]
  );

  // E5「按模型分布」的 CSV：与图例同一份 `modelData`，不另算一遍份额。
  // 份额分母为 0 时整列留空，不写 0%——「没有消耗」和「占 0%」不是一件事。
  const modelCsvRows = useMemo(() => {
    const total = modelData.reduce((sum, slice) => sum + slice.value, 0);
    return modelData.map((slice) => [
      slice.label,
      slice.value,
      total > 0 ? `${((slice.value / total) * 100).toFixed(1)}%` : null
    ]);
  }, [modelData]);

  // 里程碑的会话入口交回的是 **path**（纯逻辑层手上只有 path）；页面把它换回
  // 完整的 `SessionMeta` 再走既有的「打开会话」握手——与压缩 top3 / 日历同一路。
  const sessionsByPath = useMemo(() => {
    const map = new Map<string, SessionMeta>();
    for (const input of inputs) {
      const session = input.session;
      if (session && !map.has(session.path)) map.set(session.path, session);
    }
    return map;
  }, [inputs]);

  function openSessionByPath(path: string) {
    const session = sessionsByPath.get(path);
    if (session && onOpenSession) onOpenSession(session);
  }

  /**
   * 收起项目详情并把焦点还给触发它的卡片按钮（Issue #573）。卡片一直挂载着，
   * 同步归还即可；若项目在所选区间内已不在场（卡片消失），不强行聚焦。
   */
  function closeProjectDetail() {
    const current = detailProject;
    if (current !== null) {
      const card = Array.from(
        document.querySelectorAll<HTMLElement>('[data-probe="card-item"]')
      ).find((element) => element.dataset.projectLabel === current);
      card?.querySelector<HTMLElement>("button")?.focus();
    }
    setDetailProject(null);
  }

  /**
   * 「打开某天」：切回「用量」档（日历就在那一档），再发一次下钻请求让日历
   * 展开到那一天并把格子滚进视野。
   *
   * 展开状态（`selected`）仍住在 `UsageCalendarPanel` 内部——页面只发「请求 +
   * nonce」，面板消费后回调收口（design §4：不把 `selected` 整体上提，也不在
   * 页面另造第二份下钻状态）。
   */
  function openDay(dayStart: number) {
    setView("usage");
    dayDrillSeq.current += 1;
    setDayDrill({ dayStart, nonce: dayDrillSeq.current });
  }

  /**
   * 工作流体检 → 错误档（Issue #391）：切档后把焦点移到「总览视图」里「错误」
   * 那一枚，避免焦点掉回 `<body>`。分段控件是 roving tabindex，下一帧按
   * `data-value` 直接定位即可——不为这一处跳转另造 ref 或第二套键盘模型。
   */
  function openErrorsFromCheckup() {
    setView("errors");
    requestAnimationFrame(() => {
      document
        .querySelector<HTMLButtonElement>('[aria-label="总览视图"] [data-value="errors"]')
        ?.focus();
    });
  }

  /**
   * 年报逐月卡下钻（G4）：切到「用量」档并选中该月最活跃的一天。
   *
   * 「最活跃」按当日 token 量（四计数之和）取最大，并列取更早——与年报
   * 「最活跃的月份」同一套裁决口味。月内一天记录都没有（空月卡）时不动
   * 日历选区：只切档，不编一个「1 号」出来。
   */
  function handleDrillMonth(year: number, month: number) {
    const monthStart = new Date(year, month - 1, 1).getTime();
    const monthEnd = new Date(year, month, 1).getTime();
    let best: { dayStart: number; tokens: number } | null = null;
    for (const point of range.dailySeries) {
      if (point.dayStart < monthStart || point.dayStart >= monthEnd) continue;
      const tokens = totalsSum(point);
      if (!best || tokens > best.tokens) best = { dayStart: point.dayStart, tokens };
    }
    if (best) openDay(best.dayStart);
    else setView("usage");
  }

  /**
   * 用量总览 → 单文件 HTML 快照（Issue #149）。
   *
   * 窗口与归因直接吃页面那一份 `readouts`（`useBillingReadouts`，Issue #174）——
   * 归因也已经在 `billingReadoutsOf` 里算好，这里不再自己调 `attributeQuota`。
   * 生成器只负责排版：它不重算边界、不重新加总（`usageSnapshot.ts` 的契约）。
   * 区间口径与 KPI 取自页面上那份 `range`，所以文件里的数与屏幕上不可能对不上。
   */
  async function handleExportSnapshot() {
    // 扫描是渐进的：中途导出会得到一份看不出缺口的半份统计。禁用在按钮上，
    // 这里再挡一次（快速双击 / 键盘回车都走这条路）。
    if (scanning || exporting) return;
    setExporting(true);
    setExportError(null);
    try {
      // 窗口数学与文件名用 readouts.now（= 屏幕上那组读数用的 tick 值，两者
      // 必须逐字一致）；文档落款用点击这一刻——「生成于」不该写在 30 秒前。
      const generatedAt = Date.now();
      const html = usageSnapshotHtml({
        days,
        now: readouts.now,
        generatedAt,
        appVersion,
        range,
        projectPaths,
        billing: {
          block: readouts.active,
          weekly: readouts.week,
          planLimitTokens: readouts.plan.limitTokens,
          planId: readouts.plan.id,
          fable: readouts.fable
        },
        attribution: readouts.attribution
      });
      const path = await bridges.dialog.savePath(usageSnapshotFileName(readouts.now), {
        title: "导出用量快照（单文件 HTML）",
        filterName: "HTML",
        extensions: ["html"]
      });
      // 取消不是失败：不写文件、不报错、不提示。
      if (path === null) return;
      await bridges.fs.writeText(path, html);
      notify("已导出用量快照", "success");
    } catch (cause) {
      // toast 会消失，错误不该跟着消失：就地那行 `role="alert"` 才是主声明。
      const message = `导出失败：${String(cause)}`;
      setExportError(message);
      notify(message, "error");
    } finally {
      setExporting(false);
    }
  }

  /**
   * 同一份窗口的**数据版**快照（G10）：只写数字，供两份快照对比。
   *
   * 与 HTML 快照共用 `range` / `readouts.now` / `exporting` 三个来源——两枚
   * 按钮导出的必须是同一段窗口，否则「对比」比的是两个用户以为相同的区间。
   * 落盘走 `dialog.saveText`（一段文本），与其它单文件导出同一条路径。
   */
  /**
   * 导出「数据故事」Markdown。
   *
   * 内容由 `buildChronicleMarkdown` 生成——它只拼模型层算好的字段（项目名
   * 是 basename、错误签名已归一），不读原文，所以导出物出不了本机也不会
   * 带出绝对路径或消息内容。取消保存（null）不是失败。
   */
  async function handleExportChronicle() {
    // 长图导出进行中时同样不接：两种出口只是格式不同，同时在跑只会互相覆盖
    // 用户对「刚才那次点击」的预期（按钮已交叉禁用，这里再挡一次）。
    if (exporting || exportingCard || chronicle.empty) return;
    setExporting(true);
    setExportError(null);
    try {
      const path = await bridges.dialog.saveMarkdown(
        `数据故事-近${days}天.md`,
        buildChronicleMarkdown(chronicle, days)
      );
      if (path === null) return;
      notify("已导出数据故事", "success");
    } catch (cause) {
      const message = `导出失败：${String(cause)}`;
      setExportError(message);
      notify(message, "error");
    } finally {
      setExporting(false);
    }
  }

  /**
   * 导出「数据故事」长图（PNG）。
   *
   * 排版在 `chronicleCard.ts`（纯函数给出图元列表，SVG 与 canvas 共用同一份
   * layout），页面只负责：读主题令牌 → 画到离屏 canvas → 转 base64 → 让宿主
   * 写二进制。canvas 上限与 draw 细节都不在这一层，避免页面又长出一套图元坐标。
   *
   * 取消保存（`savePath` 返回 null）不是失败：不写文件、不报错、不提示——
   * 用户按下「取消」就是他的意图，把它算成错误会让一次正常操作弹出红字。
   */
  async function handleExportChronicleCard() {
    if (exportingCard || exporting || chronicle.empty) return;
    // 老宿主没有 writeBinary：先给可读说明，不做一次白费功夫的离屏渲染。
    const writeBinary = bridges.fs.writeBinary;
    if (typeof writeBinary !== "function") {
      const message = "当前版本不支持导出长图（缺少二进制写入）";
      setExportError(message);
      notify(message, "error");
      return;
    }
    setExportingCard(true);
    setExportError(null);
    try {
      const palette = readChroniclePalette();
      const layout = chronicleCardLayout(chronicle, days, palette);
      const canvas = document.createElement("canvas");
      canvas.width = layout.width;
      canvas.height = layout.height;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("当前环境不支持画布，无法导出长图");
      drawChronicleCard(ctx, layout);
      const base64 = canvas.toDataURL("image/png").split(",")[1];
      if (!base64) throw new Error("画布没有产出图像数据");
      const theme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
      const path = await bridges.dialog.savePath(chronicleCardFileName(new Date(), theme), {
        title: "导出故事长图（PNG）",
        filterName: "PNG 图片",
        extensions: ["png"]
      });
      // 取消不是失败：不写文件、不报错、不提示。
      if (path === null) return;
      await writeBinary(path, base64);
      notify("已导出故事长图", "success");
    } catch (cause) {
      const message = `导出失败：${String(cause)}`;
      setExportError(message);
      notify(message, "error");
    } finally {
      setExportingCard(false);
    }
  }

  async function handleExportSnapshotJson() {
    if (scanning || exporting) return;
    setExporting(true);
    setExportError(null);
    try {
      const generatedAt = Date.now();
      const first = range.dailySeries[0]?.dayStart ?? dayStartOf(readouts.now);
      const last = range.dailySeries[range.dailySeries.length - 1]?.dayStart ?? dayStartOf(readouts.now);
      const json = buildSnapshotJson({
        totals: range.totals,
        messages: range.kpi.messages,
        sessions: range.kpi.sessions,
        startMs: first,
        endMs: last,
        generatedAt
      });
      const path = await bridges.dialog.saveText(
        snapshotJsonFileName(generatedAt),
        snapshotJsonText(json),
        { title: "导出用量快照数据（JSON）", filterName: "JSON", extensions: ["json"] }
      );
      // 取消不是失败：不写文件、不报错、不提示。
      if (path === null) return;
      notify("已导出快照数据（JSON）", "success");
    } catch (cause) {
      const message = `导出失败：${String(cause)}`;
      setExportError(message);
      notify(message, "error");
    } finally {
      setExporting(false);
    }
  }

  /**
   * 会话数据导出保存成功（Issue #425）。浮层已经负责落盘（走 `dialog.saveText`
   * → `write_text`），页面只关浮层并按格式给一条提示——toast 属于「浮层已经
   * 关了之后」的反馈，与其它导出同一位置。
   */
  function handleSessionExportSaved(format: SessionExportFormat) {
    setSessionExportOpen(false);
    const label = format === "json" ? "JSON" : format === "ndjson" ? "NDJSON" : "CSV";
    notify(`已导出会话数据（${label}）`, "success");
  }

  // 加载 / 空 / 出错共用同一块舞台（`stage` 把内容压在主区中线上）：
  // 三者是同一件事的三个阶段，位置不该跟着语义跳。
  //
  // Claude 目录读失败不再无条件整页替换（Issue #445）：Codex 是独立来源，
  // 扫描仍会产出 Codex 数据。只有「扫描结束、且一条可展示的数据都没有」时，
  // 错误态才是用户真正需要的那块内容；扫描中先让主内容带着进度跑完。
  if (error && !scanning && inputs.length === 0) {
    return (
      <div className={`${styles.page} ${styles.stage}`}>
        <ErrorState
          size="page"
          title="会话列表读取失败"
          hint="本机 ~/.claude/projects 里的会话没能读出来。确认目录可读后重试。"
          detail={error}
          onRetry={() => void refresh()}
        />
      </div>
    );
  }

  // 三步引导的「选择目录」必须用真实自检结果：`ok`（有会话）与 `empty`
  // （目录在、只是空）都算目录可用；自检尚未回来时按「没有读取错误」兜底，
  // 避免 false → true 的闪烁。`missing` / `unreadable` 会先走上面的错误态。
  const hasDirectory = rootCheck
    ? rootCheck.state === "ok" || rootCheck.state === "empty"
    : !error;

  // 里程碑与实验室各自承担空态（§4.1 第 3 条 / §7）：那句「还没有可统计的会话」
  // 是用量档的语言；实验室的十张卡各有自己的空态说明，不能被整页空态盖掉。
  if (
    !scanning &&
    inputs.length === 0 &&
    progress.total === 0 &&
    view !== "compare" &&
    view !== "milestones" &&
    view !== "lab" &&
    view !== "chronicle" &&
    view !== "memory"
  ) {
    return (
      <div className={`${styles.page} ${styles.stage}`}>
        <EmptyState
          size="page"
          title="还没有可统计的会话"
          description="本机 ~/.claude/projects 下没有发现会话记录。切到「会话分析」标签确认扫描结果，产生新会话后再回到本页。"
          /* H10 三步引导：用量档的「整块没有数据」空态挂引导。
             hasDirectory 来自根目录自检（见上方 hasDirectory）；
             scanComplete 用 !scanning；sessionCount 即 inputs 数（0）。 */
          guide={{ hasDirectory, scanComplete: !scanning, sessionCount: inputs.length }}
          /* 目录存在但没有会话（多半还没跑过 Claude Code）的人，也应该能
             先看到产品长什么样——入口与欢迎层同一个事件，不重复实现。 */
          action={
            <Button
              type="button"
              variant="secondary"
              onClick={() => window.dispatchEvent(new Event("cca-demo-enter"))}
            >
              先看演示数据
            </Button>
          }
        />
      </div>
    );
  }

  if (scanning && progress.total === 0) {
    return (
      /* data-probe-pending：真机取图前会等这个标记消失，免得拍到「还没算完」的一帧。 */
      <div className={`${styles.page} ${styles.stage}`} data-probe-pending>
        <EmptyState size="page" title="正在扫描会话列表…" />
      </div>
    );
  }

  return (
    <section className={styles.page} aria-label="用量总览" data-probe="usage-page">
      <div className={styles.header}>
        {/* 视图分段放最左：视图身份先于时间范围（design §2.1）。区间控件与
            扫描进度行两档共用——不另造第二套窗口状态。 */}
        <div className={styles.headerControls}>
          <SegmentedControl
            items={VIEW_ITEMS}
            value={view}
            onChange={setView}
            ariaLabel="总览视图"
          />
          {/* 里程碑（R2）与年报（E4）的口径都是**全历史**，「近 N 天」对它们没有
              任何作用；对照档有自己的 A/B 区间控件，页头的「近 N 天」同样不生效。
              摆一个不起作用的控件比缺一个控件更坏——用户会以为数字受它影响。 */}
          {view !== "milestones" && view !== "annual" && view !== "compare" ? (
            <>
              {/* 两组分段控件同一视觉语言，单靠间距分不清「去哪一档 / 看多长」
                  （Issue #342）：中间放一条纯装饰竖线，两侧各 12px gap 合计 24px。
                  分隔线 aria-hidden、不可聚焦，不新增 keyboard 停靠点。 */}
              <span
                className={styles.controlDivider}
                data-probe="usage-controls-divider"
                aria-hidden="true"
              />
              <SegmentedControl
                items={RANGE_ITEMS}
                value={String(days)}
                onChange={(next) => setDays(toRange(next))}
                ariaLabel="时间范围"
              />
              {/* 视角入口紧跟时间范围之后（Issue #481）：它只占页头行内
                  一小段，不能在 1440 下把页头挤成两行。编辑区在页头之后
                  按需挂载，关闭时页面上不留任何占高度的元素。 */}
              {view === "usage" ? (
                <UsageLensTrigger
                  editing={lensEditing}
                  onEditingChange={setLensEditing}
                />
              ) : null}
            </>
          ) : null}
        </div>
        {/* 右簇：进度文本在前、导出按钮在后——右簇贴右，进度变长时向左生长，
            按钮的右边缘固定不动。快照描述的就是「用量」这个视图，所以按钮
            只在用量档渲染。 */}
        <div className={styles.headerActions}>
          <FreshnessBadge
            lastRecordAt={lastRecordAt}
            lastScanAt={scannedAt}
            scanning={scanning}
            now={readouts.now}
          />
          <span
            className={styles.progress}
            data-probe="usage-progress"
            data-hydrating={hydrating ? "true" : "false"}
            {...(scanning ? { "data-probe-pending": true } : {})}
          >
            {scanning ? (
              `正在读取 ${progress.done}/${progress.total} 个会话`
            ) : hydrating ? (
              /* 第二段只加一句安静的状态：第一段的数字已经在页面上，不被遮挡。 */
              <span data-probe="usage-hydrating">
                正在补载正文 {hydrating.done}/{hydrating.total}
              </span>
            ) : view === "compare" ? (
              `对照 · A ${rangeLabel(compareRangeA)} · B ${rangeLabel(compareRangeB)}`
            ) : view === "milestones" ? (
              `全部 ${milestoneReport.facts.sessionCount} 个已扫描会话纳入统计`
            ) : view === "annual" ? (
              `全部 ${milestoneReport.facts.sessionCount} 个已扫描会话纳入年度统计`
            ) : view === "lab" ? (
              `近 ${days} 天内 ${range.kpi.sessions} 个会话纳入统计 · 17 个视角`
            ) : (
              `近 ${days} 天内 ${range.kpi.sessions} 个会话纳入统计`
            )}
            {/* 第三段（Issue #539）：后台补全 Codex 历史时加一句安静的状态，
                放在既有状态文本行内，不遮挡读数；与 hydrating 并存时都显示。 */}
            {!scanning && codexBackfill ? (
              <>
                {" · "}
                <span data-probe="usage-codex-backfill">
                  正在补全 Codex 历史 {codexBackfill.done}/{codexBackfill.total}
                </span>
              </>
            ) : null}
            {skipped > 0 ? ` · ${skipped} 个会话读取失败已跳过` : ""}
          </span>
          {view === "usage" ? (
            <Button
              type="button"
              variant="secondary"
              data-probe="usage-snapshot-export"
              aria-label="导出用量快照（单文件 HTML）"
              /* 真机探针在按钮禁用时要能说出「是扫描还是导出」；两个状态都只读，
                 不放宽 disabled 的产品语义。 */
              data-scanning={scanning ? "true" : "false"}
              data-exporting={exporting ? "true" : "false"}
              title={scanning ? "正在扫描会话，扫描完成后可导出" : "导出用量快照（单文件 HTML）"}
              disabled={scanning || exporting}
              onClick={() => void handleExportSnapshot()}
            >
              导出快照
            </Button>
          ) : null}
          {view === "usage" ? (
            <Button
              type="button"
              variant="secondary"
              data-probe="session-data-export"
              aria-label="导出会话数据（JSON / NDJSON / CSV）"
              title={
                scanning
                  ? "正在扫描会话，扫描完成后可导出"
                  : hydrating
                    ? "正在补载正文，完成后可导出完整会话数据"
                    : "把区间内每个会话导成 JSON、NDJSON 或 CSV（给脚本的稳定契约）"
              }
              disabled={scanning || hydrating !== null || exporting}
              onClick={() => setSessionExportOpen(true)}
            >
              导出会话数据
            </Button>
          ) : null}
          {/* G10：对比是「读两份已有文件」，与导出是两件事，因此是并列的第二个
              按钮而不是导出按钮的菜单项——菜单项会让「我要对比」多点一次。 */}
          {view === "usage" ? (
            <Button
              type="button"
              variant="secondary"
              data-probe="snapshot-compare-open"
              aria-label="对比两份用量快照（JSON）"
              title="读两份用「导出快照数据」得到的 JSON，比六项合计"
              onClick={() => setCompareOpen(true)}
            >
              对比快照
            </Button>
          ) : null}
        </div>
      </div>

      {exportError ? (
        <p className={styles.actionError} role="alert">
          {exportError}
        </p>
      ) : null}

      {/* 视角编辑区只在展开时存在：页头之后、用量档第一块之前。样式是
          行内卡片，不是 fixed 浮层（WKWebView 的 PDF 不画 fixed）。 */}
      {view === "usage" && lensEditing ? (
        <UsageLensEditor onClose={() => setLensEditing(false)} />
      ) : null}

      {view === "errors" ? (
        /* 档位主体才需要等代码：页头、进度与导出按钮已在 Suspense 外面，
           切档时它们不会跟着消失。错误预览与档案聚类的输入是正文，第二段
           回填前整体保持等待态——半份空 preview 的档案会比空态更误导。 */
        hydrating ? (
          <HydratingPlaceholder />
        ) : (
          <Suspense fallback={<ViewFallback />}>
            <ErrorOverviewSection
              stats={errorStats}
              days={days}
              sessionsInWindow={range.kpi.sessions}
              projectPaths={projectPaths}
              onRevealRecord={onRevealRecord}
            />
          </Suspense>
        )
      ) : view === "annual" ? (
        /* 用量年报（E4）：吃同一份全历史 inputs、同一次扫描，零新增 I/O。
           窗口控件在这一档隐藏——年报的窗口是「那一年」，页头的「近 N 天」
           对它不生效，摆一个不起作用的控件比缺一个控件更坏。 */
        <Suspense fallback={<ViewFallback />}>
          <AnnualReportPanel inputs={inputs} onDrillMonth={handleDrillMonth} />
          <MonthlyReportSection bridges={bridges} inputs={inputs} />
        </Suspense>
      ) : view === "lab" ? (
        /* 数据实验室（Round FF）：同一份窗口化 inputs 的十种看法。区间控件在这
           一档保留（9 张卡吃「近 N 天」，跑道在卡内声明自然周口径）；导出按钮
           仍只在用量档出现——本轮不为实验室做快照。 */
        <Suspense fallback={<ViewFallback />}>
          <LabView
            inputs={inputs}
            days={days}
            now={labNow}
            plan={plan}
            onOpenSession={onOpenSession}
            hourlyTokens={range.hourlyTokens}
            sampleDays={sampleDays}
            scanning={scanning}
            hydrating={hydrating !== null}
          />
        </Suspense>
      ) : view === "chronicle" ? (
        /* 数据故事（Chronicle）：不是读数档，是把前几档的数字串成一篇叙事。
           组件只排版，数字全部来自 `buildChronicle`；导出走 Markdown。
           错误预览、首末消息预览都要正文，第二段回填前保持等待态。 */
        hydrating ? (
          <HydratingPlaceholder />
        ) : (
          <ChroniclePanel
            chronicle={chronicle}
            onExport={() => void handleExportChronicle()}
            exporting={exporting}
            onExportCard={() => void handleExportChronicleCard()}
            exportingCard={exportingCard}
          />
        )
      ) : view === "memory" ? (
        /* 项目档（Issue #397 / #415）：切换条 → 接续（时间）→ 分支与 PR（钱）
           → 记忆（习惯）。四块共用同一个 `activeKey`，谁也不自带第二个项目
           选择器；顺序是「先找回上下文，再看这个窗口的钱落在哪，最后看长期
           形状」。 */
        <>
          {handoff.projects.length > 0 ? (
            <ProjectSwitchStrip
              projects={handoff.projects}
              activeKey={handoff.activeKey}
              onSelect={setActiveProjectKey}
            />
          ) : null}
          {hydrating ? (
            <HydratingPlaceholder />
          ) : (
            <ProjectHandoffPanel handoff={handoff} onOpenSession={onOpenSession} />
          )}
          <BranchAttributionCard
            inputs={inputs}
            days={days}
            now={readouts.now}
            activeKey={handoff.activeKey}
            activeName={handoff.track?.project?.name ?? ""}
          />
          {hydrating ? (
            <HydratingPlaceholder />
          ) : (
            <ProjectMemoryPanel
              memories={projectMemories}
              activeKey={handoff.activeKey}
              activeName={handoff.track?.project?.name ?? ""}
            />
          )}
        </>
      ) : view === "compare" ? (
        /* 对照（Issue #377）：两段本地自然日区间并排。A/B 状态住在页面（独立
           持久化），视图只负责把同一份全历史 inputs 折成两组读数与分布。 */
        <CompareView
          inputs={inputs}
          now={compareNow}
          rangeA={compareRangeA}
          rangeB={compareRangeB}
          presetA={compareA}
          presetB={compareB}
          onChangeA={setCompareA}
          onChangeB={setCompareB}
          projectPaths={projectPaths}
        />
      ) : view === "milestones" ? (
        /* 里程碑（Round Y）：同一份全历史 inputs、同一次扫描，零新增 I/O。
           `onOpenSession` 缺省（单测直挂页面）时不传，入口退成静态行而不是空按钮。 */
        <>
          <MilestonesPanel
            report={milestoneReport}
            onOpenSession={onOpenSession ? openSessionByPath : undefined}
            onOpenDay={openDay}
          />
          {/* D5 开发者海报（Round DD）：里程碑档尾——这一档是「回顾」，海报是
              回顾的出口。只用全历史 inputs 的聚合数。 */}
          <div className={styles.posterRow}>
            <PosterPanel inputs={inputs} now={milestonesNow} />
          </div>
        </>
      ) : (
        <>
          {/* H1 晨报（Round HH）：页头与第一张卡之间的一条带子。扫描中不渲染——
              先闪一句「昨日 +0%」比晚半秒出现更糟；没有值得说的事时整条消失。 */}
          <LensSlot id="briefing" visible={lensVisible}>
            {!scanning && briefing.items.length > 0 ? (
              <BriefingStrip items={briefing.items} onNavigate={(target) => setView(target)} />
            ) : null}
          </LensSlot>
          {/* 时间胶囊（Issue #325）：晨报之后的一张小卡——「去年的今天你在做什么」。
              没有可比的历史日时整卡不渲染，不拿空壳占版面。 */}
          <LensSlot id="time-capsule" visible={lensVisible}>
            {!scanning && timeCapsule ? <TimeCapsuleCard capsule={timeCapsule} /> : null}
          </LensSlot>
          {/* 值得注意的变化（Issue #383）：时间胶囊之后、计费卡之前。扫描中
              整卡不渲染（晨报同规则）；没有达到阈值的项时仍渲染空态，不整卡
              消失——「最近没变」也是一条事实。 */}
          <LensSlot id="insights" visible={lensVisible}>
            {!scanning ? (
              <InsightsCard
                insights={insights}
                inputs={inputs}
                days={days}
                now={insightsNow}
              />
            ) : null}
          </LensSlot>
          {/* 工作流体检（Issue #391）：紧随「值得注意的变化」、计费卡之前。
              quiet / empty 时组件自己返回 null，页面不为它加条件；唯一的出口
              （打开错误档）由 `openErrorsFromCheckup` 收口。 */}
          <LensSlot id="workflow-checkup" visible={lensVisible}>
            {!scanning ? (
              <WorkflowCheckupCard
                checkup={workflowCheckup}
                onOpenErrors={openErrorsFromCheckup}
              />
            ) : null}
          </LensSlot>
          {/* 归因行与压缩统计 top3 共用同一个「打开会话」握手，不新开跳转路径。 */}
          <LensSlot id="billing" visible={lensVisible}>
            <BillingWindowCard
              inputs={inputs}
              readouts={readouts}
              officialLimits={officialLimits}
              onOpenSession={onOpenSession}
            />
          </LensSlot>

          <LensSlot id="kpi" visible={lensVisible}>
          <div className={styles.kpiRow}>
            {/* 首格「今天」（Issue #342）：打开应用最想知道的是「我今天用了
                多少」。它固定为本地今天，不随区间档位变化；今天没有记录时
                显示 0 而不是隐藏——隐藏会让 5 列塌成 4 列、布局跳动。
                口径复用工作日志（storyLog），所以与下方第一行逐字一致。 */}
            <div className={styles.kpi} data-probe="kpi-today">
              <span className={styles.kpiLabel}>今天</span>
              <span className={styles.kpiValue}>{formatTokenCount(today.tokens)}</span>
              <span className={styles.kpiSub}>
                {today.sessions} 个会话 · {today.messages} 条消息
              </span>
            </div>
            {/* 来源圆点只标「非确定信息」：读自日志是默认事实，三张日志读数
                瓦片不再各挂一枚同义绿点（Issue #339）。剩下的估算圆点由
                `.kpiSource` 钉在第一行右列，不再被自动排到第三行。 */}
            <div className={styles.kpi}>
              <span className={styles.kpiLabel}>Tokens 总量</span>
              <span className={styles.kpiValue}>
                {formatTokenCount(range.kpi.tokens)}
                <span className={styles.kpiSpark} aria-hidden="true">
                  <Sparkline values={sparkTokens} />
                </span>
              </span>
            </div>
            <div className={styles.kpi}>
              <span className={styles.kpiLabel}>会话数</span>
              <span className={styles.kpiValue}>{range.kpi.sessions.toLocaleString("en-US")}</span>
            </div>
            <div className={styles.kpi}>
              <span className={styles.kpiLabel}>消息数</span>
              <span className={styles.kpiValue}>
                {range.kpi.messages.toLocaleString("en-US")}
                <span className={styles.kpiSpark} aria-hidden="true">
                  <Sparkline values={sparkMessages} />
                </span>
              </span>
            </div>
            <div className={styles.kpi} data-probe="kpi-cost">
              <span className={styles.kpiLabel}>估算成本</span>
              <span className={styles.kpiValue}>
                {formatUsd(cost.usd)}
                {/* 订阅声明只加一枚文字标签，数字一个字都不改（Issue #422 §3）。 */}
                <SubscriptionTag state={subscription} />
              </span>
              <span className={styles.kpiSource}>
                <ProvenanceBadge provenance="estimated" detail={`快照日期 ${PRICING_AS_OF}`} />
              </span>
            </div>
            {/* 成本口径带（Issue #422 · §1.4）：KPI 主数字的注释，不是第二个读数。
                基数是 token（四类之和），不是金额；只有整窗一个 token 都没有时
                才整块不渲染。 */}
            {showsCostBasis ? (
              <div
                className={styles.costBasis}
                role="group"
                aria-label={costBasisAria}
                data-probe="kpi-cost-basis"
              >
                <div className={styles.costBasisHead}>
                  <span className={styles.costBasisTitle}>成本口径</span>
                  <span className={styles.costBasisMeta}>按 token 占比 · 不是金额占比</span>
                </div>
                <div
                  className={styles.costBasisBar}
                  data-probe="kpi-cost-basis-bar"
                  aria-hidden="true"
                >
                  {COST_BASIS_ORDER.map((basis) => (
                    <span
                      key={basis}
                      className={styles.costBasisSegment}
                      data-basis={basis}
                      style={{ width: `${costProvenance.shares[basis] * 100}%` }}
                    />
                  ))}
                </div>
                <ul className={styles.costBasisLegend}>
                  {COST_BASIS_ORDER.map((basis) => {
                    const entry = costProvenance.basis[basis];
                    const percent = sharePercentLabel(
                      costProvenance.sharePercents[basis],
                      costProvenance.shares[basis]
                    );
                    // 分隔符写进同一段文本，而不是靠 flex gap：gap 只产生视觉
                    // 间距，复制 / 读屏得到的字符串会变成「23%· 1 个会话」。
                    const clauses: string[] = [];
                    if (entry.sessions > 0) clauses.push(`${entry.sessions} 个会话`);
                    if (basis === "unpriced" && costProvenance.unpriced.tokens > 0) {
                      clauses.push(`约 ${formatTokenCount(costProvenance.unpriced.tokens)} token`);
                    }
                    return (
                      <li
                        key={basis}
                        data-probe="kpi-cost-basis-item"
                        data-basis={basis}
                        data-share={costProvenance.shares[basis]}
                      >
                        <span
                          className={styles.costBasisSwatch}
                          data-basis={basis}
                          aria-hidden="true"
                        />
                        <span className={styles.costBasisLabel}>
                          <span className={styles.costBasisName}>
                            {`${COST_BASIS_LABELS[basis]} ${percent}`}
                          </span>
                          {clauses.length > 0 ? ` · ${clauses.join(" · ")}` : null}
                        </span>
                      </li>
                    );
                  })}
                </ul>
                <p className={styles.costBasisNote} data-probe="kpi-cost-basis-note">
                  {costBasisNote}
                </p>
              </div>
            ) : null}
            {/* 来源口径带（Issue #447）：解释「总量里有多少来自 Codex」，
                仍是注释而不是第二个读数。没有 Codex 数据时整块不渲染。 */}
            {sourceProvenance ? (
              <div
                className={styles.sourceBasis}
                role="group"
                aria-label={sourceAria}
                data-probe="kpi-source-basis"
              >
                <div className={styles.sourceBasisHead}>
                  <span className={styles.sourceBasisTitle}>来源口径</span>
                  <span className={styles.sourceBasisMeta}>按 token 占比 · 不是会话占比</span>
                </div>
                <div
                  className={styles.sourceBasisBar}
                  data-probe="kpi-source-basis-bar"
                  aria-hidden="true"
                >
                  {SOURCE_ORDER.map((source) => (
                    <span
                      key={source}
                      className={styles.sourceBasisSegment}
                      data-source={source}
                      style={{ width: `${sourceProvenance.shares[source] * 100}%` }}
                    />
                  ))}
                </div>
                <ul className={styles.sourceBasisLegend}>
                  {SOURCE_ORDER.map((source) => {
                    const percent = sourcePercentLabel(
                      sourceProvenance.percents[source],
                      sourceProvenance.shares[source]
                    );
                    const sessions = sourceProvenance.sessions[source];
                    return (
                      <li
                        key={source}
                        data-probe="kpi-source-basis-item"
                        data-source={source}
                        data-share={sourceProvenance.shares[source]}
                      >
                        <span
                          className={styles.sourceBasisSwatch}
                          data-source={source}
                          aria-hidden="true"
                        />
                        <span className={styles.sourceBasisLabel}>
                          <span className={styles.sourceBasisName}>
                            {`${SOURCE_LABELS[source]} ${percent}`}
                          </span>
                          {sessions > 0 ? ` · ${sessions} 个会话` : null}
                        </span>
                      </li>
                    );
                  })}
                </ul>
                <p className={styles.sourceBasisNote} data-probe="kpi-source-basis-note">
                  {`本窗口 ${sourceProvenance.codexPercentLabel} token 来自 Codex；两项按 token 合计 100%，与上方的 Tokens 总量同口径。`}
                </p>
              </div>
            ) : null}
            {/* 免责说明跨列收在卡片底部：它此前是成本那一列的第三层（列头「非账单」
            + chip「估算」+「快照日期」），把整张卡撑高、另外三列各留 60px 死白。 */}
            <p className={styles.kpiFootnote}>
              第一格固定为今天，其余为所选时间范围（近 {days} 天）。Tokens 总量、会话数、
              消息数读自本机日志{sourceProvenance ? "（Claude Code 与 Codex）" : ""}；
              估算成本按定价快照（{PRICING_AS_OF}）折算，不是账单。
              {customPricedModels.length > 0 ? (
                <span data-probe="kpi-custom-pricing">
                  {` 含自定义价模型：${customPricedModels.join("、")}。`}
                </span>
              ) : null}
              {cost.hasUnknown
                ? ` 部分会话未知价 · 约 ${formatTokenCount(cost.unknownTokens)} token 未计入`
                : ""}{" "}
              <EquivalentsToggle tokens={range.kpi.tokens} />
            </p>
          </div>
          </LensSlot>

          {/* 空视角的空态（Issue #481）：不白屏、不悄悄回退到全部板块——
              如实说明「这个视角没有可显示的板块」，并就地给编辑入口。 */}
          {lensVisible !== null && lensVisible.size === 0 ? (
            <div className={styles.lensEmpty} data-probe="usage-lens-empty">
              <EmptyState
                title="这个视角没有可显示的板块"
                description="给它勾选几个板块，或者退出视角回到全部板块。"
                action={
                  <Button type="button" variant="secondary" onClick={() => setLensEditing(true)}>
                    编辑视角
                  </Button>
                }
              />
            </div>
          ) : null}

          {/* G1 故事线（Round GG）：按日期倒序的日行，收起时首屏只占一列高。
              住在 KPI 与周战报之间——KPI 是量级、故事线是「这些量级落在哪些
              日子」，读者从「多大」滑到「什么时候」再进「这周 vs 上周」。
              吃窗口化 `shapeInputs`（P0-1）：工作日志与 KPI 必须是同一段区间，
              面板内再默认只列 5 天、按需增量展开。 */}
          <LensSlot id="story-log" visible={lensVisible}>
            <StoryLogPanel inputs={shapeInputs} days={days} storyDays={storyDays} />
          </LensSlot>

          {/* F3 周战报（Round CC）：本周 vs 上周的四行读数住在 KPI 与两列网格
              之间——KPI 是「这 N 天」的量级，战报是「这周比上周」的方向，
              先量级后方向。自然周口径（周一起始）与下方计费卡的滚动 7 天
              是两个问题，面板脚注各自声明。 */}
          <LensSlot id="weekly-digest" visible={lensVisible}>
            <WeeklyDigestPanel inputs={inputs} now={readouts.now} />
          </LensSlot>

          {/* 跨来源对比（Issue #463）：周战报回答「本周比上周」，这张面板回答
              「这些量落在哪个工具」——它是全宽面板（双轨与双栏在半宽下会挤），
              纯 Claude 用户看不到它（组件内部整块返回 null）。 */}
          <LensSlot id="cross-source" visible={lensVisible}>
            <CrossSourcePanel
              inputs={inputs}
              days={days}
              now={readouts.now}
              codexSessionsOpen={codexSessionsOpen}
              onToggleCodexSessions={toggleCodexSessions}
              codexSessionsEntryRef={codexSessionsEntryRef}
            />
            {codexSessionsOpen ? (
              <CodexSessionsPanel
                onClose={closeCodexSessions}
                openRequest={codexPanelRequest}
                onOpenRequestHandled={closeCodexPanelRequest}
              />
            ) : null}
          </LensSlot>

          {/* 跨来源统一时间轴（Issue #491）：紧接「跨来源对比」。对比回答
              「这些量落在哪个工具」，时间轴回答「同一天里两个工具怎么交替」。
              它也是全宽面板（144 个时间桶 × 两条泳道在半宽列里会挤成噪点），
              纯 Claude / 纯 Codex 时由组件自己降级成单泳道并说明。 */}
          <LensSlot id="cross-timeline" visible={lensVisible}>
            <CrossTimelinePanel
              inputs={inputs}
              days={days}
              now={readouts.now}
              scanning={scanning}
            />
          </LensSlot>

          {/* D1 会话对比（Round DD）：token 前两名的并排读数。整行、在周战报之后
              ——它是「两段会话」的粒度，跟下面按天/按项目的网格不是同一层。 */}
          <LensSlot id="session-compare" visible={lensVisible}>
            <SessionComparePanel inputs={inputs} />
          </LensSlot>

          {/* 成本归因（Issue #429）：会话对比回答「两段会话差多少」，这张卡
              回答「这一段为什么贵」——先比量级，再解释贵的来源，顺序读得通。
              与对比面板同一层粒度（单个会话），所以紧挨着它。 */}
          <LensSlot id="cost-attribution" visible={lensVisible}>
            <CostAttributionPanel inputs={inputs} />
          </LensSlot>

          {/* 两列网格：单列文档流下仪表盘比视口高 43%，「按项目分布」「按模型分布」
          「活跃时段」三块因此从来没进过首屏，也没进过任何一张归档截图。 */}
          <div className={styles.board}>
            <LensSlot id="distribution-row" visible={lensVisible}>
            <Panel
              title="每日 Token 消耗"
              actions={
                <SegmentedControl
                  items={CLASS_ITEMS}
                  value={tokenClass}
                  onChange={setTokenClass}
                  ariaLabel="Token 类别"
                />
              }
            >
              <DailyTrendChart
                data={trendData}
                trend={trend}
                anomalies={anomalyByIndex}
                ariaLabel="每日 Token 消耗趋势"
                height={170}
              />
            </Panel>
            </LensSlot>

            {/* F2 擂台（Round CC）：「按项目分布」升级为可切换面板——默认仍是
                原来的横向条形图，点「对比」整块换成左右镜像的对垒视图。标题与
                actions 是同一视觉单元，切换必须连标题一起换，所以整块面板由
                ProjectArenaPanel 渲染。 */}
            <LensSlot id="distribution-row" visible={lensVisible}>
            <ProjectArenaPanel
              inputs={inputs}
              days={days}
              data={projectData}
              projects={range.topProjects}
              projectSources={projectSources}
            />
            </LensSlot>

            {/* 模型成本构成趋势（Issue #575）：紧接「每日 Token 消耗」所在行
                之后，回答「每天的钱花在哪个模型上、构成怎么变」。整行——堆叠
                面积图在半宽列里会挤成噪点；窗口跟随上方区间选择器。未定价模型
                只标 token、不按 $0 计，自定义价改动后随 `useCustomPricing` 重算。 */}
            <LensSlot id="cost-composition" visible={lensVisible}>
              <div className={styles.compactionRow}>
                <ModelCostTrendPanel
                  inputs={inputs}
                  days={days}
                  now={readouts.now}
                  scanning={scanning}
                />
              </div>
            </LensSlot>

            {/* F6 项目卡片（Round CC）：一张卡一段读数 + 14 天走势，半宽列读不全；
                整行插在分布与日历之间——「先看分布、再挑一个项目看细读数」。 */}
            <LensSlot id="project-cards" visible={lensVisible}>
              <div className={styles.compactionRow}>
                <div className={styles.projectCardsStack}>
                  <ProjectCardsPanel
                    inputs={inputs}
                    days={days}
                    onOpenProject={(label) => setDetailProject(label)}
                  />
                  {detailProject !== null ? (
                    <ProjectDetailPanel
                      label={detailProject}
                      inputs={inputs}
                      days={days}
                      now={readouts.now}
                      onClose={closeProjectDetail}
                      onOpenSession={onOpenSession}
                    />
                  ) : null}
                </div>
              </div>
            </LensSlot>

            {/* 标签中心（Issue #551）：汇总 Claude 与 Codex 的本机备注标签，
                支持重命名 / 合并 / 删除与按标签展开会话。整行住在项目卡片之后、
                指纹与工作习惯之前——它是「跨会话的整理入口」，半宽列放不下标签行
                与会话行。全历史已扫描输入；会话行不显示路径。 */}
            <LensSlot id="tag-center" visible={lensVisible}>
              <div className={styles.compactionRow}>
                <TagCenterPanel
                  inputs={inputs}
                  onRevealRecord={onRevealRecord}
                  scanning={scanning}
                />
              </div>
            </LensSlot>

            {/* D4 指纹雷达｜D8 工作习惯（Round DD）：两张半宽卡并排。
                窄窗（<=1080px）各自整行——雷达 176px + 右侧读数在单列里放不下。 */}
            <LensSlot id="fingerprint-habits" visible={lensVisible}>
              <div className={styles.halfPanel}>
                <FingerprintPanel inputs={inputs} />
              </div>
            </LensSlot>
            <LensSlot id="fingerprint-habits" visible={lensVisible}>
              <div className={styles.halfPanel}>
                <WorkHabitsPanel inputs={inputs} now={readouts.now} />
              </div>
            </LensSlot>

            {/* 消耗日历（Issue #187）：53 列的网格不可能塞进半宽列。它是全应用
                最具传播力的一张图，占住整行；聚合依赖只有 `inputs`——7/30/90
                区间选择器与它正交（面板脚注声明）。 */}
            <LensSlot id="usage-calendar" visible={lensVisible}>
              <div className={styles.compactionRow}>
                <UsageCalendarPanel
                  inputs={inputs}
                  now={calendarNow}
                  anomalyDays={anomalyByDay}
                  onOpenSession={onOpenSession}
                  drillRequest={dayDrill}
                  onDrillHandled={() => setDayDrill(null)}
                />
              </div>
            </LensSlot>

            {/* 成本热点日历（Issue #476）：消耗日历回答「哪天贵」，这张网格回答
                「钱在哪几天、集中在哪个项目」。紧随消耗日历、整行——日 × 项目
                的二维网格需要宽度，半宽列会退回成看不清的色点阵。窗口跟随上方
                区间选择器（与消耗日历固定 365 天不同），口径写在面板脚注里。 */}
            <LensSlot id="cost-heatmap" visible={lensVisible}>
              <div className={styles.compactionRow}>
                <CostHeatmapPanel
                  inputs={inputs}
                  days={days}
                  now={readouts.now}
                  scanning={scanning}
                  onOpenSession={onOpenSession}
                />
              </div>
            </LensSlot>

            {/* D7 会话甘特（Round DD）：一行一会话，重叠看得见。整行。
                吃窗口化 `shapeInputs`（Issue #365）：横轴刻度密度按区间档位
                选（`days`），若喂全历史 `inputs`，30 天档会给 300 天的数据
                排出 43 个周刻度、标签互相压字；按区间裁剪后区间外的会话也
                自然离场。 */}
            <LensSlot id="session-gantt" visible={lensVisible}>
              <div className={styles.compactionRow}>
                <SessionGanttPanel
                  inputs={shapeInputs}
                  days={days}
                  now={readouts.now}
                  onOpenSession={onOpenSession}
                />
              </div>
            </LensSlot>

            <LensSlot id="model-row" visible={lensVisible}>
            <Panel
              title="按模型分布"
              actions={
                <>
                  <SegmentedControl
                    items={[
                      { value: "share", label: "占比" },
                      { value: "swap", label: "换模" },
                      { value: "migration", label: "迁移" }
                    ]}
                    value={modelView}
                    onChange={setModelView}
                    ariaLabel="按模型分布视图"
                  />
                  <CsvExportButton
                    filename={csvFileName("models", Date.now())}
                    headers={["模型", "token", "占比"]}
                    rows={modelCsvRows}
                    probe="csv-export-models"
                  />
                </>
              }
            >
              {modelView === "migration" ? (
                <ModelMigrationBars
                  entries={migration.entries}
                  gapFlags={migration.gapFlags}
                  colors={modelColors}
                  start={migration.start}
                  end={migration.end}
                />
              ) : modelView === "swap" ? (
                <ModelSwapTable sessions={inputs} />
              ) : (
                <>
              <StackedBar data={modelData} ariaLabel="按模型分布" emptyText="所选范围内暂无模型消耗" />
              {modelData.length > 0 ? (
                <ul className={styles.modelLegend}>
                  {modelData.map((slice, index) => (
                    <li key={slice.hint}>
                      {/* 与 StackedBar 同一索引规则：module class 无法按索引计算，
                          内联 token 引用是该组件已认可的唯一例外。 */}
                      <span
                        className={styles.swatch}
                        style={{ background: `var(--chart-${(index % 6) + 1}, var(--accent))` }}
                      />
                      {/* 标签是缩短后的名字，原始 id 进 title——两个快照不是同一样东西。 */}
                      <span className={styles.modelName} title={slice.hint}>
                        {slice.label}
                      </span>
                      <span className={styles.modelValue}>{formatTokenCount(slice.value)}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {/* Issue #447：Codex 的模型通常不在 Claude 定价快照里。只在
                  本窗口真有 Codex 数据时说明，纯 Claude 页面不多一行噪音。 */}
              {sourceProvenance ? (
                <p className={styles.modelSourceNote} data-probe="model-source-note">
                  未收录定价的模型来自 Codex 或新模型；它们的 token 仍计入总量，但不计入折算金额。
                </p>
              ) : null}
                </>
              )}
            </Panel>
            </LensSlot>

            {/* H6 模型跷跷板：紧贴「按模型分布」——占比看「总量在谁那」，
                跷跷板看「逐月此消彼长」。窗口覆盖 ≥2 个自然月才渲染
                （一根条不成画）。数据与迁移共用 migration.windowed（同窗口
                只筛一遍）。 */}
            <LensSlot id="model-row" visible={lensVisible}>
              {seesawMonthCount >= 2 ? (
                <Panel
                  title="模型跷跷板"
                  actions={<ProvenanceBadge provenance="logged" />}
                >
                  <ModelSeesawPanel
                    sessions={migration.windowed}
                    months={seesawMonthCount}
                    now={readouts.now}
                  />
                </Panel>
              ) : null}
            </LensSlot>

            {/* F1 Token 流向（三层 Sankey）紧贴「按模型分布」：先看模型占比，再看
                「哪个项目把 token 喂给了哪个模型、哪类计数器」。整行同
                compactionRow 形态——三层图在单列里会挤扁，44px 的行容不下它。 */}
            <LensSlot id="flow" visible={lensVisible}>
              <div className={styles.compactionRow}>
                <FlowDiagramPanel diagram={flow} />
              </div>
            </LensSlot>

            {/* P1-3：活跃时段与会话形状并排——两者都是「活动 / 会话的形状」，
                半宽各一格；窄窗（≤1080px）由 `.halfPanel` 收回整行。此前活跃
                时段独占半行、右侧整块空白，形状却整行，白白多一行高度。 */}
            <LensSlot id="activity-shape" visible={lensVisible}>
              <div className={styles.halfPanel}>
                <Panel
                  title="活跃时段（周 × 小时）"
                  actions={
                    <SegmentedControl
                      items={ACTIVITY_ITEMS}
                      value={activityView}
                      onChange={setActivityView}
                      ariaLabel="活跃时段视图"
                    />
                  }
                >
                  {activityView === "clock" ? (
                    <ActivityClockPanel clock={clock} />
                  ) : (
                    <Heatmap counts={range.hourly} ariaLabel="活跃时段热力图" />
                  )}
                </Panel>
              </div>
            </LensSlot>

            {/* I1/I3/I9/I10 会话形状卡（Round II）：与活跃时段同一行（P1-3）；
                四档里最后一档就是工具配方，与下方工具普查相邻最顺。本组件
                内部实现不改（标签 / 柱宽由另一项修复负责），这里只调整挂载
                位置与容器 class。 */}
            <LensSlot id="activity-shape" visible={lensVisible}>
              <div className={styles.halfPanel}>
                <SessionShapePanel inputs={shapeInputs} />
              </div>
            </LensSlot>

            {/* 请求固定开销（Issue #420）：紧贴「工具与 Skill」之前——读者从
                「每次请求携带了多少」直接滑到「实际调用了多少」。扫描中整卡
                不渲染（渐进扫描的半份数据会把「还没扫到」误判成 0 次调用），
                也不要留下空的 .compactionRow（网格 gap 会多出 12px 空洞）。 */}
            <LensSlot id="setup-tax" visible={lensVisible}>
              {!scanning && setupTax.status === "ok" ? (
                <div className={styles.compactionRow}>
                  <SetupTaxCard tax={setupTax} />
                </div>
              ) : null}
            </LensSlot>

            {/* 工具与 skill（N3）住活跃时段之后、压缩统计之前（design 裁决 10）：
                「量级主体 → 配置清单 → 现场（会话）」是一条横向叙事，整行同
                compactionRow 形态（复用同一个类——两处整行容器不该有两个名字）。 */}
            <LensSlot id="tool-census" visible={lensVisible}>
              <div className={styles.compactionRow}>
                <ToolCensusPanel
                  census={census}
                  days={days}
                  sessionsInWindow={range.kpi.sessions}
                  toolFacts={toolFacts}
                  calendarRows={calendarRows}
                  onOpenSession={onOpenSession}
                />
              </div>
            </LensSlot>

            {/* 压缩统计住满第三行整行（design §4）：两列网格里塞半宽会留空洞，
                这块面板本来就是一条横向叙事。G7 上下文峰值分位挂它底部（页面在
                memo 里按窗口算好 ContextQuantiles 传进来，组件保持哑组件）。 */}
            <LensSlot id="compaction" visible={lensVisible}>
              <div className={styles.compactionRow}>
                <CompactionStatsPanel
                  stats={compaction}
                  days={days}
                  quantiles={contextQuantilesWindow}
                  cacheHealth={cacheHealth}
                  onOpenSession={onOpenSession}
                />
              </div>
            </LensSlot>
          </div>
        </>
      )}

      {/* 浮层挂在页面根部：position: fixed 脱离文档流，而 .page → .board 链路上
          没有 transform/filter，不会被拉进某个包含块。z-index 与速查卡同层。 */}
      {compareOpen ? (
        <SnapshotCompareDialog
          onClose={() => setCompareOpen(false)}
          onExportCurrent={() => void handleExportSnapshotJson()}
        />
      ) : null}
      {sessionExportOpen ? (
        <SessionExportDialog
          inputs={inputs}
          days={days}
          onClose={() => setSessionExportOpen(false)}
          onSaved={handleSessionExportSaved}
        />
      ) : null}
    </section>
  );
}
