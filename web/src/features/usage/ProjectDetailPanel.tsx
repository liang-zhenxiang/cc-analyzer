import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "../../components/Button";
import {
  formatModelId,
  formatProjectPath,
  formatRelativeTime,
  formatShareText,
  formatShortStamp,
  formatTokenCount,
  formatUsd
} from "../../lib/format";
import type { SessionMeta } from "../sessions/metadataCache";
import { useSessionNotes } from "../sessions/sessionNotes";
import { useCustomPricing } from "./customPricing";
import {
  budgetAmountsText,
  budgetAriaText,
  budgetOverText,
  budgetPercentLabel,
  buildProjectBudgetHistory,
  buildProjectBudgetStatus,
  isBudgetFullyUnpriced,
  monthKeyOf,
  useProjectBudgets,
  type ProjectBudgetHistory,
  type ProjectBudgetMonthPoint,
  type ProjectBudgetStatus
} from "./projectBudgets";
import {
  buildProjectDetail,
  type ProjectDetail,
  type ProjectDetailDay,
  type ProjectDetailModel,
  type ProjectDetailSession
} from "./projectDetail";
import type { UsageSessionInput } from "./usageAggregations";
import styles from "./ProjectDetailPanel.module.css";

/**
 * 项目详情面板（Issue #573）：点项目卡片后在同一板块内展开的行内面板。
 *
 * - 只在打开时挂载，收起时零高度；不用 `position: fixed` 浮层（WKWebView 的
 *   PDF 导出不绘制 fixed 元素）；
 * - 纯展示：读数全部来自 `buildProjectDetail`，预算复用
 *   `buildProjectBudgetStatus` / `buildProjectBudgetHistory` 与同一套文案 helper；
 * - 诚实口径沿用：未定价不印 `$0.00`、超预算用文字 + 斜线贯穿（不着红）、
 *   无预算写「未设预算」、会话与标签不显示路径或编码目录名；
 * - 焦点：打开 / 切换项目时滚入视野并聚焦面板；Esc 收起并阻止冒泡（不触发
 *   AppShell 的「Esc 退出大屏」），关闭按钮 / 收起按钮由页面把焦点还给触发卡片。
 */

const TREND_WIDTH = 720;
const TREND_HEIGHT = 140;
const TREND_PAD_TOP = 10;
const TREND_PAD_BOTTOM = 8;

/** 金额文案：正数小于 $0.005 时写 `<$0.01`，避免把「有一点花费」印成假零。 */
function pricedUsdText(usd: number): string {
  if (usd > 0 && usd < 0.005) return "<$0.01";
  return formatUsd(usd);
}

function projectCostText(kpi: ProjectDetail["kpi"]): string {
  if (kpi.hasUnknownCost || kpi.usd === null) return "未定价";
  return pricedUsdText(kpi.usd);
}

function sessionCostText(row: ProjectDetailSession): string {
  if (row.hasUnknownCost || row.usd === null) return "未定价";
  if (row.tokens <= 0) return "—";
  return pricedUsdText(row.usd);
}

function modelCostText(model: ProjectDetailModel): string {
  if (!model.priced || model.usd === null) return "未定价";
  if (model.tokens <= 0) return "—";
  return pricedUsdText(model.usd);
}

/** `YYYY-MM-DD` → `M/D`（图表轴标签口径与 `formatDayLabel` 一致）。 */
function dateLabelOf(date: string): string {
  const parts = date.split("-");
  if (parts.length < 3) return date;
  return `${Number(parts[1])}/${Number(parts[2])}`;
}

function trendBarTitle(day: ProjectDetailDay): string {
  if (day.tokens <= 0) return `${day.date}：无 token 记录`;
  const costText = day.hasUnknownCost
    ? day.costUsd > 0
      ? `${pricedUsdText(day.costUsd)} · 含未定价`
      : "未定价"
    : pricedUsdText(day.costUsd);
  return `${day.date}：${formatTokenCount(day.tokens)} token，成本 ${costText}`;
}

function DailyTrend({
  daily,
  days
}: {
  daily: readonly ProjectDetailDay[];
  days: number;
}) {
  const totalTokens = daily.reduce((sum, day) => sum + day.tokens, 0);
  if (totalTokens <= 0) {
    return (
      <p className={styles.sectionEmpty} data-probe="detail-trend-empty">
        近 {days} 天没有 token 读数。
      </p>
    );
  }

  const maxTokens = Math.max(...daily.map((day) => day.tokens), 1);
  let peak = daily[0]!;
  for (const day of daily) {
    if (day.tokens > peak.tokens) peak = day;
  }
  const slot = TREND_WIDTH / Math.max(1, daily.length);
  const barWidth = Math.max(2, Math.min(18, slot * 0.62));
  const plotHeight = TREND_HEIGHT - TREND_PAD_TOP - TREND_PAD_BOTTOM;
  const baselineY = TREND_HEIGHT - TREND_PAD_BOTTOM;

  return (
    <>
      <div className={styles.trendMeta} data-probe="detail-trend-meta">
        <span>
          峰值 {formatTokenCount(peak.tokens)} token（{dateLabelOf(peak.date)}）
        </span>
        <span>合计 {formatTokenCount(totalTokens)} token</span>
      </div>
      <svg
        className={styles.trendSvg}
        viewBox={`0 0 ${TREND_WIDTH} ${TREND_HEIGHT}`}
        role="img"
        aria-label={`每日 token 趋势：近 ${days} 天，合计 ${formatTokenCount(
          totalTokens
        )} token，峰值 ${formatTokenCount(peak.tokens)} token（${peak.date}）`}
        preserveAspectRatio="none"
      >
        <line
          className={styles.trendBaseline}
          x1={0}
          y1={baselineY}
          x2={TREND_WIDTH}
          y2={baselineY}
        />
        {daily.map((day, index) => {
          const height =
            day.tokens > 0
              ? Math.max(2, (day.tokens / maxTokens) * plotHeight)
              : 2;
          const x = index * slot + (slot - barWidth) / 2;
          const y = baselineY - height;
          return (
            <g key={day.date}>
              <title>{trendBarTitle(day)}</title>
              <rect
                className={day.tokens > 0 ? styles.trendBar : styles.trendBarZero}
                x={x}
                y={y}
                width={barWidth}
                height={height}
                data-probe="detail-trend-bar"
                data-date={day.date}
                data-tokens={day.tokens}
                data-zero={day.tokens === 0 ? "true" : "false"}
                data-unknown-cost={day.hasUnknownCost ? "true" : "false"}
              />
            </g>
          );
        })}
      </svg>
      <div className={styles.trendAxis} aria-hidden="true">
        <span>{dateLabelOf(daily[0]!.date)}</span>
        <span>{dateLabelOf(daily[daily.length - 1]!.date)}</span>
      </div>
      <p className={styles.sectionNote}>
        柱高 = 当日 token；0 值以短桩标出。
        {daily.some((day) => day.hasUnknownCost)
          ? "部分日期含未定价模型，成本未计入。"
          : ""}
      </p>
    </>
  );
}

function ModelsSection({ models }: { models: readonly ProjectDetailModel[] }) {
  if (models.length === 0) {
    return (
      <p className={styles.sectionEmpty} data-probe="detail-models-empty">
        窗口内没有 usage 记录。
      </p>
    );
  }
  const totalTokens = models.reduce((sum, model) => sum + model.tokens, 0);
  return (
    <ul className={styles.modelList} data-probe="detail-models-list">
      {models.map((model) => {
        const share = totalTokens > 0 ? model.tokens / totalTokens : 0;
        const width = Math.max(0, Math.min(100, share * 100));
        return (
          <li
            key={model.id}
            className={styles.modelRow}
            data-probe="detail-model-row"
            data-model={model.id}
            data-priced={model.priced ? "true" : "false"}
          >
            <div className={styles.modelHead}>
              <span className={styles.modelName} title={model.id}>
                {formatModelId(model.id)}
              </span>
              <span className={styles.modelTokens}>
                {formatTokenCount(model.tokens)} token
              </span>
              <span className={model.priced ? styles.modelCost : styles.unpriced}>
                {modelCostText(model)}
              </span>
            </div>
            <div className={styles.shareRow}>
              <span className={styles.shareTrack} aria-hidden="true">
                <span className={styles.shareFill} style={{ width: `${width}%` }} />
              </span>
              <span className={styles.modelShare}>
                {formatShareText({ tokens: model.tokens, share })}
              </span>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function DetailBudgetHistoryRow({
  month,
  isCurrent
}: {
  month: ProjectBudgetMonthPoint;
  isCurrent: boolean;
}) {
  const monthLabel = isCurrent ? `${month.monthKey} · 本月` : month.monthKey;
  if (month.budgetUsd === null) {
    // 无预算月不印 $0.00 假零：有已花给已花，有未定价给未定价，否则「—」。
    const spentText =
      month.hasUnknownCost && month.spentUsd <= 0
        ? "未定价"
        : month.spentUsd > 0
          ? `已花 ${formatUsd(month.spentUsd)}`
          : "—";
    return (
      <li
        className={styles.historyRow}
        data-probe="detail-budget-history-row"
        data-month={month.monthKey}
        data-budget="none"
      >
        <span className={styles.historyMonth}>{monthLabel}</span>
        <span className={styles.historyBody}>
          <span className={styles.historyAmounts}>无预算</span>
          <span className={styles.historyDetail}>{spentText}</span>
          {month.hasUnknownCost && month.spentUsd > 0 ? (
            <span className={styles.historyDetail}>仅计已定价部分</span>
          ) : null}
        </span>
      </li>
    );
  }

  const statusLike = {
    budgetUsd: month.budgetUsd,
    spentUsd: month.spentUsd,
    hasUnknownCost: month.hasUnknownCost,
    ratio: month.ratio ?? 0,
    over: month.over,
    remainingUsd: month.remainingUsd ?? 0
  };
  const fullyUnpriced = isBudgetFullyUnpriced(statusLike);
  return (
    <li
      className={styles.historyRow}
      data-probe="detail-budget-history-row"
      data-month={month.monthKey}
      data-budget="set"
      data-over={month.over ? "true" : "false"}
    >
      {month.over ? (
        <span
          className={styles.historyStrike}
          data-probe="detail-budget-history-strike"
          aria-hidden="true"
        />
      ) : null}
      <span className={styles.historyMonth}>{monthLabel}</span>
      <span className={styles.historyBody}>
        <span className={styles.historyAmounts}>{budgetAmountsText(statusLike)}</span>
        <span className={styles.historyDetail}>
          {fullyUnpriced ? "未定价，无法计算进度" : budgetPercentLabel(statusLike)}
        </span>
        {month.over ? (
          <span className={styles.historyOver}>{budgetOverText(statusLike)}</span>
        ) : null}
        {month.hasUnknownCost && !fullyUnpriced ? (
          <span className={styles.historyDetail}>仅计已定价部分</span>
        ) : null}
      </span>
    </li>
  );
}

function BudgetSection({
  status,
  history,
  currentMonthKey
}: {
  status: ProjectBudgetStatus | null;
  history: ProjectBudgetHistory | null;
  currentMonthKey: string;
}) {
  const fullyUnpriced = status !== null && isBudgetFullyUnpriced(status);
  const fillPercent =
    status !== null && !fullyUnpriced
      ? Math.min(100, Math.max(0, status.ratio * 100))
      : 0;
  const percent = status !== null ? budgetPercentLabel(status) : "";
  const over = status?.over ?? false;

  return (
    <>
      {status !== null ? (
        <div
          className={styles.budget}
          data-probe="detail-budget-current"
          data-over={over ? "true" : "false"}
        >
          <div className={styles.budgetHead}>
            <span className={styles.budgetLabel}>本月预算</span>
            <span className={styles.budgetAmounts}>{budgetAmountsText(status)}</span>
          </div>
          <div
            className={styles.budgetBar}
            data-probe="detail-budget-bar"
            data-over={over ? "true" : "false"}
            role="progressbar"
            aria-label={budgetAriaText(status)}
            {...(fullyUnpriced
              ? { "aria-valuetext": "未定价，无法计算进度" }
              : {
                  "aria-valuemin": 0,
                  "aria-valuemax": 100,
                  "aria-valuenow": Math.round(
                    Math.max(0, Math.min(100, status.ratio * 100))
                  ),
                  "aria-valuetext": `${percent}${over ? "，超预算" : ""}${
                    status.hasUnknownCost ? "，仅计已定价部分" : ""
                  }`
                })}
          >
            <span
              className={styles.budgetFill}
              data-probe="detail-budget-fill"
              style={{ width: `${fillPercent}%` }}
            />
            {over ? (
              <span
                className={styles.budgetStrike}
                data-probe="detail-budget-strike"
                aria-hidden="true"
              />
            ) : null}
          </div>
          <div className={styles.budgetFoot}>
            {fullyUnpriced ? (
              <span className={styles.budgetNote}>未定价，无法计算进度</span>
            ) : (
              <span className={styles.budgetPct}>{percent}</span>
            )}
            {over ? <span className={styles.budgetOver}>{budgetOverText(status)}</span> : null}
            {status.hasUnknownCost && !fullyUnpriced ? (
              <span className={styles.budgetNote}>仅计已定价部分</span>
            ) : null}
          </div>
        </div>
      ) : (
        <p className={styles.budgetNone} data-probe="detail-budget-none">
          <span className={styles.budgetNoneLabel}>未设预算</span>
          <span className={styles.sectionNote}>可在上方项目卡片中设置月度预算。</span>
        </p>
      )}
      {history !== null ? (
        <ul className={styles.historyList} data-probe="detail-budget-history">
          {history.months.map((month) => (
            <DetailBudgetHistoryRow
              key={month.monthKey}
              month={month}
              isCurrent={month.monthKey === currentMonthKey}
            />
          ))}
        </ul>
      ) : (
        <p
          className={styles.sectionEmpty}
          data-probe="detail-budget-history-empty"
        >
          近 6 个月暂无预算记录。
        </p>
      )}
    </>
  );
}

function SessionsSection({
  detail,
  displayName,
  stamp,
  onOpenSession
}: {
  detail: ProjectDetail;
  displayName: string;
  stamp: number;
  onOpenSession?: (session: SessionMeta) => void;
}) {
  if (detail.sessions.length === 0) {
    return (
      <p className={styles.sectionEmpty} data-probe="detail-sessions-empty">
        窗口内没有会话记录。
      </p>
    );
  }
  const remainder = detail.totalSessions - detail.sessions.length;
  return (
    <>
      <ul className={styles.sessionList} data-probe="detail-sessions-list">
        {detail.sessions.map((row, index) => {
          const timeText = formatRelativeTime(row.lastActiveAt, stamp);
          const costText = sessionCostText(row);
          const content = (
            <>
              <span className={styles.sourceBadge} data-source={row.source}>
                {row.source === "codex" ? "Codex" : "Claude"}
              </span>
              <span className={styles.sessionIdentity}>
                <span className={styles.sessionTitle}>{row.title}</span>
                <span className={styles.sessionProject}>{displayName}</span>
              </span>
              <span className={styles.sessionMetrics}>
                <span className={styles.metric}>
                  <span className={styles.metricValue}>
                    {formatTokenCount(row.tokens)}
                  </span>
                  <span> token</span>
                </span>
                <span className={styles.metric}>
                  <span className={styles.metricLabel}>成本</span>
                  <span className={row.hasUnknownCost ? styles.unpriced : undefined}>
                    {costText}
                  </span>
                </span>
                <span className={styles.metric}>
                  <span className={styles.metricLabel}>最近活跃</span>
                  <span title={formatShortStamp(row.lastActiveAt)}>{timeText}</span>
                </span>
              </span>
            </>
          );
          const key = row.path ?? `${row.source}-${row.title}-${row.startedAt}-${index}`;
          if (row.source === "claude" && row.session && onOpenSession) {
            const session = row.session;
            return (
              <li key={key} className={styles.sessionItem}>
                <button
                  type="button"
                  className={styles.sessionRowButton}
                  data-probe="detail-session-row"
                  data-source={row.source}
                  aria-label={`打开会话：${row.title}，${formatTokenCount(
                    row.tokens
                  )} token，成本 ${costText}，最近活跃 ${timeText}`}
                  onClick={() => onOpenSession(session)}
                >
                  {content}
                </button>
              </li>
            );
          }
          return (
            <li key={key} className={styles.sessionItem}>
              <div
                className={styles.sessionRowStatic}
                data-probe="detail-session-row"
                data-source={row.source}
                title={
                  row.source === "codex"
                    ? "Codex 会话只读，可在 Codex 会话面板查看"
                    : undefined
                }
              >
                {content}
              </div>
            </li>
          );
        })}
      </ul>
      {remainder > 0 ? (
        <p className={styles.remainder} data-probe="detail-sessions-remainder">
          另有 {remainder} 个会话
        </p>
      ) : null}
    </>
  );
}

function TagsSection({
  detail,
  days
}: {
  detail: ProjectDetail;
  days: number;
}) {
  if (detail.tags.length === 0 && detail.notedSessions === 0) {
    return (
      <p className={styles.sectionEmpty} data-probe="detail-tags-empty">
        该项目暂无备注与标签。
      </p>
    );
  }
  return (
    <>
      <p className={styles.tagsSummary} data-probe="detail-tags-summary">
        近 {days} 天内 {detail.notedSessions} 个会话有备注或标签
      </p>
      {detail.tags.length > 0 ? (
        <ul className={styles.tagList} data-probe="detail-tags-list">
          {detail.tags.map((tag) => (
            <li
              key={tag.tag}
              className={styles.tagChip}
              data-probe="detail-tag-row"
              data-tag={tag.tag}
            >
              <span className={styles.tagName}>{tag.tag}</span>
              <span className={styles.tagCount}>{tag.sessions} 个会话</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className={styles.sectionEmpty} data-probe="detail-tags-no-tags">
          暂无标签。
        </p>
      )}
    </>
  );
}

export function ProjectDetailPanel({
  label,
  inputs,
  days,
  now,
  onClose,
  onOpenSession
}: {
  /** 编码项目目录名——只作聚合键，不渲染。 */
  label: string;
  inputs: readonly UsageSessionInput[];
  days: number;
  /** 时钟锚点（测试注入）；缺省取挂载时刻（与项目卡片同款）。 */
  now?: number;
  onClose: () => void;
  /** 打开 Claude 会话分析；缺省或会话无元数据时行退成静态。 */
  onOpenSession?: (session: SessionMeta) => void;
}) {
  const [mountedNow] = useState(() => Date.now());
  const stamp = now ?? mountedNow;
  const customPricing = useCustomPricing();
  const notes = useSessionNotes();
  const projectBudgets = useProjectBudgets();
  const panelRef = useRef<HTMLElement>(null);

  const detail = useMemo(
    () => buildProjectDetail(inputs, label, days, stamp, notes),
    [inputs, label, days, stamp, notes, customPricing]
  );
  const budgetStatus = useMemo(
    () =>
      buildProjectBudgetStatus(inputs, projectBudgets, stamp).find(
        (status) => status.projectLabel === label
      ) ?? null,
    [inputs, projectBudgets, stamp, label, customPricing]
  );
  const budgetHistory = useMemo(
    () =>
      buildProjectBudgetHistory(inputs, projectBudgets, stamp, 6).find(
        (history) => history.projectLabel === label
      ) ?? null,
    [inputs, projectBudgets, stamp, label, customPricing]
  );
  const currentMonthKey = monthKeyOf(stamp);

  const displayName = useMemo(() => {
    if (detail) return detail.displayName;
    const path = inputs.find(
      (input) => input.projectLabel === label && input.projectPath
    )?.projectPath;
    return formatProjectPath(label, path);
  }, [detail, inputs, label]);

  // 打开或切换项目时：滚入视野并把焦点移到面板本身（role=region + tabIndex=-1）。
  useEffect(() => {
    const node = panelRef.current;
    if (!node) return;
    if (typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ block: "nearest" });
    }
    node.focus();
  }, [label]);

  function handleKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== "Escape") return;
    // Esc 归面板：阻止冒泡到 window，避免与 AppShell 的「Esc 退出大屏」抢按键。
    event.preventDefault();
    event.stopPropagation();
    onClose();
  }

  const hasPricedModel = detail?.models.some((model) => model.priced) ?? false;
  const unpricedTitle =
    detail && detail.kpi.hasUnknownCost
      ? `未定价模型：${detail.kpi.unpricedModels
          .map(formatModelId)
          .join("、")}；项目成本不合计`
      : undefined;

  return (
    <section
      ref={panelRef}
      className={styles.panel}
      role="region"
      aria-label={`项目详情 · ${displayName}`}
      tabIndex={-1}
      data-probe="project-detail-panel"
      onKeyDown={handleKeyDown}
    >
      <header className={styles.header}>
        <div className={styles.heading}>
          <h2 className={styles.title}>{displayName}</h2>
          <span className={styles.scope}>近 {days} 天 · 项目详情</span>
        </div>
        <Button
          type="button"
          variant="ghost"
          className={styles.closeButton}
          aria-label="收起项目详情"
          onClick={onClose}
        >
          收起
        </Button>
      </header>

      <div className={styles.body}>
        {detail === null ? (
          <p className={styles.empty} data-probe="detail-empty">
            近 {days} 天里没有该项目的数据。
          </p>
        ) : (
          <>
            <dl className={styles.kpiGrid} data-probe="detail-kpi">
              <div className={styles.kpiTile} data-probe="detail-kpi-tile" data-kpi="tokens">
                <dt className={styles.kpiLabel}>Tokens</dt>
                <dd className={styles.kpiValue}>{formatTokenCount(detail.kpi.tokens)}</dd>
              </div>
              <div className={styles.kpiTile} data-probe="detail-kpi-tile" data-kpi="sessions">
                <dt className={styles.kpiLabel}>会话</dt>
                <dd className={styles.kpiValue}>{detail.kpi.sessions} 个</dd>
              </div>
              <div className={styles.kpiTile} data-probe="detail-kpi-tile" data-kpi="messages">
                <dt className={styles.kpiLabel}>消息</dt>
                <dd className={styles.kpiValue}>{detail.kpi.messages} 条</dd>
              </div>
              <div
                className={styles.kpiTile}
                data-probe="detail-kpi-tile"
                data-kpi="cost"
                title={unpricedTitle}
              >
                <dt className={styles.kpiLabel}>估算成本</dt>
                <dd className={styles.kpiValue}>
                  {detail.kpi.hasUnknownCost || detail.kpi.usd === null ? (
                    <>
                      <span className={styles.unpriced} data-probe="detail-kpi-unpriced">
                        未定价
                      </span>
                      {hasPricedModel ? (
                        <span className={styles.kpiNote}>含未定价</span>
                      ) : null}
                    </>
                  ) : (
                    <span data-probe="detail-kpi-cost">{projectCostText(detail.kpi)}</span>
                  )}
                </dd>
              </div>
              <div className={styles.kpiTile} data-probe="detail-kpi-tile" data-kpi="active-days">
                <dt className={styles.kpiLabel}>活跃天数</dt>
                <dd className={styles.kpiValue}>{detail.kpi.activeDays} 天</dd>
              </div>
              <div className={styles.kpiTile} data-probe="detail-kpi-tile" data-kpi="last-active">
                <dt className={styles.kpiLabel}>最近活跃</dt>
                <dd
                  className={styles.kpiValue}
                  title={formatShortStamp(detail.kpi.lastActive)}
                >
                  {formatRelativeTime(detail.kpi.lastActive, stamp)}
                </dd>
              </div>
            </dl>

            <div className={styles.sections}>
              <section
                className={`${styles.section} ${styles.wide}`}
                aria-label="每日趋势"
                data-probe="detail-trend-section"
              >
                <header className={styles.sectionHead}>
                  <h3 className={styles.sectionTitle}>每日趋势</h3>
                  <span className={styles.sectionScope}>近 {days} 天 · token</span>
                </header>
                <DailyTrend daily={detail.daily} days={days} />
              </section>

              <section
                className={styles.section}
                aria-label="模型构成"
                data-probe="detail-models"
              >
                <header className={styles.sectionHead}>
                  <h3 className={styles.sectionTitle}>模型构成</h3>
                  <span className={styles.sectionScope}>
                    {detail.models.length} 个模型
                  </span>
                </header>
                <ModelsSection models={detail.models} />
              </section>

              <section
                className={styles.section}
                aria-label="项目预算"
                data-probe="detail-budget"
              >
                <header className={styles.sectionHead}>
                  <h3 className={styles.sectionTitle}>预算</h3>
                  <span className={styles.sectionScope}>本月 · 近 6 个月</span>
                </header>
                <BudgetSection
                  status={budgetStatus}
                  history={budgetHistory}
                  currentMonthKey={currentMonthKey}
                />
              </section>

              <section
                className={`${styles.section} ${styles.wide}`}
                aria-label="近期会话"
                data-probe="detail-sessions"
              >
                <header className={styles.sectionHead}>
                  <h3 className={styles.sectionTitle}>近期会话</h3>
                  <span className={styles.sectionScope}>
                    共 {detail.totalSessions} 个会话
                  </span>
                </header>
                <SessionsSection
                  detail={detail}
                  displayName={detail.displayName}
                  stamp={stamp}
                  onOpenSession={onOpenSession}
                />
              </section>

              <section
                className={`${styles.section} ${styles.wide}`}
                aria-label="标签概览"
                data-probe="detail-tags"
              >
                <header className={styles.sectionHead}>
                  <h3 className={styles.sectionTitle}>标签概览</h3>
                  <span className={styles.sectionScope}>近 {days} 天</span>
                </header>
                <TagsSection detail={detail} days={days} />
              </section>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
