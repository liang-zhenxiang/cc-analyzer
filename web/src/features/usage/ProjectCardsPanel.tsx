import { useId, useMemo, useRef, useState } from "react";
import { Button } from "../../components/Button";
import { Panel } from "../../components/Panel";
import { TextInput } from "../../components/TextInput";
import { ProvenanceBadge } from "./ProvenanceBadge";
import { formatRelativeTime, formatTokenCount, formatUsd } from "../../lib/format";
import { buildProjectCards, CARD_LIMIT, SPARKLINE_DAYS } from "./projectCards";
import { projectSeasons, type ProjectSeasonRow } from "./projectSeasons";
import { useCustomPricing } from "./customPricing";
import {
  budgetAmountsText,
  budgetAriaText,
  budgetOverText,
  budgetPercentLabel,
  buildProjectBudgetHistory,
  buildProjectBudgetStatus,
  clearProjectBudget,
  isBudgetFullyUnpriced,
  monthKeyOf,
  parseProjectBudgetInput,
  setProjectBudget,
  useProjectBudgets,
  type ProjectBudgetHistory,
  type ProjectBudgetMonthPoint,
  type ProjectBudgetStatus
} from "./projectBudgets";
import type { UsageSessionInput } from "./usageAggregations";
import styles from "./ProjectCardsPanel.module.css";

const SPARK_WIDTH = 120;
const SPARK_HEIGHT = 26;
const SPARK_PAD = 2;

/** 模型层的行 → 按项目名索引（卡片 label 与行的 project 同为 encoded label）。 */
function seasonIndex(rows: readonly ProjectSeasonRow[]): Map<string, ProjectSeasonRow> {
  return new Map(rows.map((row) => [row.project, row]));
}

/**
 * 一张卡的季节读数：模型行（含跨年多格）合并成 Q1–Q4 四段。
 *
 * - share 合并 = 各年同季 token 相加 ÷ 项目总 token（分母仍是项目自身，
 *   与模型层「桶内自比」口径一致——重算而非把 share 相加，share 之和
 *   恒 ≤1 但跨年直接相加不是任何合法比例）；
 * - total 0（模型层诚实保留的无 usage 行）→ null，整块不渲染；
 * - 最重季并列取更早的季（Q 序号小者），读法稳定。
 */
function seasonOf(row: ProjectSeasonRow | undefined): {
  shares: [number, number, number, number];
  total: number;
} | null {
  if (!row) return null;
  const tokens = [0, 0, 0, 0];
  for (const cell of row.quarters) tokens[cell.q - 1] += cell.tokens;
  const total = tokens.reduce((sum, n) => sum + n, 0);
  if (total <= 0) return null;
  return { shares: tokens.map((n) => n / total) as [number, number, number, number], total };
}

/**
 * 季节文字：四季占比全量可见（评审 P1-4：只写最重季等于把四段图压成一个
 * 数字）。空季照旧写「无记录」——0% 与「没有记录」在同一口径下是同一件事，
 * 但后者不会被误读成「有极少量」。
 */
function seasonText(shares: readonly number[]): string {
  return shares
    .map((share, i) =>
      share > 0 ? `Q${i + 1} ${Math.round(share * 100)}%` : `Q${i + 1} 无记录`
    )
    .join(" · ");
}

/** aria-label 末尾的全量读数：`，季节性：Q1 32%、Q2 41%、Q3 19%、Q4 8%`。 */
function seasonAria(shares: readonly number[]): string {
  return shares.map((share, i) => `Q${i + 1} ${Math.round(share * 100)}%`).join("、");
}

/**
 * 14 点走势：只画形，不画刻度。数值在同一条卡片上以文字给出，图不重复承担
 * 「读数字」的职责（`aria-hidden`，屏幕阅读器不会听到一串无标签的坐标）。
 */
function Sparkline({ values }: { values: number[] }) {
  const max = Math.max(...values, 1);
  const span = values.length > 1 ? SPARK_WIDTH - SPARK_PAD * 2 : 0;
  const points = values
    .map((value, index) => {
      const x = SPARK_PAD + index * (span / Math.max(1, values.length - 1));
      const y = SPARK_HEIGHT - SPARK_PAD - (value / max) * (SPARK_HEIGHT - SPARK_PAD * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  return (
    <svg
      className={styles.spark}
      viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`}
      aria-hidden="true"
      focusable="false"
      preserveAspectRatio="none"
    >
      <polyline className={styles.sparkLine} points={points} />
    </svg>
  );
}

/**
 * 卡内预算读数（Issue #503）：进度条用 --accent 填充 + 中性轨道；超预算
 * 不着红——用「超预算 · 超出 $x」文字 + 斜线贯穿进度条表达。未定价模型参与
 * 时不假装读得懂进度：部分未定价标「仅计已定价部分」，全部未定价写
 * 「未定价，无法计算进度」而不写 0%。
 */
function CardBudgetReadout({ status }: { status: ProjectBudgetStatus }) {
  const fullyUnpriced = isBudgetFullyUnpriced(status);
  const fillPercent = fullyUnpriced
    ? 0
    : Math.min(100, Math.max(0, status.ratio * 100));
  const percent = budgetPercentLabel(status);
  const over = status.over;
  const aria = budgetAriaText(status);
  return (
    <div className={styles.budget} data-probe="card-budget">
      <div className={styles.budgetHead}>
        <span className={styles.budgetLabel}>本月预算</span>
        <span className={styles.budgetAmounts}>{budgetAmountsText(status)}</span>
      </div>
      <div
        className={styles.budgetBar}
        data-probe="card-budget-bar"
        data-over={over ? "true" : "false"}
        role="progressbar"
        aria-label={aria}
        {...(fullyUnpriced
          ? { "aria-valuetext": "未定价，无法计算进度" }
          : {
              "aria-valuemin": 0,
              "aria-valuemax": 100,
              "aria-valuenow": Math.round(Math.max(0, Math.min(100, status.ratio * 100))),
              "aria-valuetext": `${percent}${over ? "，超预算" : ""}${
                status.hasUnknownCost ? "，仅计已定价部分" : ""
              }`
            })}
      >
        <span
          className={styles.budgetFill}
          data-probe="card-budget-fill"
          style={{ width: `${fillPercent}%` }}
        />
        {over ? (
          <span
            className={styles.budgetStrike}
            data-probe="card-budget-strike"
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
  );
}

/**
 * 预算入口 + 就地编辑（Issue #503）：设预算 / 改预算 → 展开输入框，Enter 提交、
 * Esc 取消，保存 / 清除 / 取消三个动作都在卡片内完成。输入非法时就地给出
 * 可读错误，不关闭编辑态。
 */
function CardBudgetControls({
  label,
  displayName,
  status,
  now
}: {
  label: string;
  displayName: string;
  status: ProjectBudgetStatus | undefined;
  now: number;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const errorId = useId();
  const hasBudget = status !== undefined;

  const openEditor = (): void => {
    if (editing) return;
    setDraft(status ? String(status.budgetUsd) : "");
    setError(null);
    setEditing(true);
  };

  const closeEditor = (): void => {
    setEditing(false);
    setError(null);
    triggerRef.current?.focus();
  };

  const submit = (): void => {
    const parsed = parseProjectBudgetInput(draft);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    if (!setProjectBudget(label, parsed.usd, now)) {
      setError("保存失败，请检查预算金额");
      return;
    }
    closeEditor();
  };

  const clear = (): void => {
    clearProjectBudget(label, now);
    setDraft("");
    closeEditor();
  };

  return (
    <div className={styles.budgetControls} data-probe="card-budget-controls">
      <Button
        ref={triggerRef}
        type="button"
        variant="ghost"
        className={styles.budgetEditButton}
        data-probe="card-budget-edit"
        aria-expanded={editing}
        onClick={openEditor}
      >
        {hasBudget ? "改预算" : "设预算"}
      </Button>
      {editing ? (
        <form
          className={styles.budgetForm}
          data-probe="card-budget-form"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            closeEditor();
          }}
        >
          <TextInput
            aria-label={`${displayName} 的月度预算（USD）`}
            aria-invalid={error !== null ? true : undefined}
            aria-describedby={error ? errorId : undefined}
            inputMode="decimal"
            placeholder="月度预算（USD）"
            value={draft}
            autoFocus
            onChange={(event) => {
              setDraft(event.target.value);
              if (error) setError(null);
            }}
          />
          <div className={styles.budgetFormActions}>
            <Button type="submit" variant="primary">
              保存
            </Button>
            <Button type="button" variant="secondary" onClick={clear}>
              清除
            </Button>
            <Button type="button" variant="secondary" onClick={closeEditor}>
              取消
            </Button>
          </div>
          {error ? (
            <p className={styles.budgetError} id={errorId} role="alert">
              {error}
            </p>
          ) : null}
          <p className={styles.budgetHint} data-probe="card-budget-hint">
            从本月起生效，过去月份不变；清除后当月及以后无预算，历史仍可查看。
          </p>
        </form>
      ) : null}
    </div>
  );
}

/**
 * 预算历史（Issue #531）：默认收起的展开按钮（`aria-expanded` + 条件渲染，
 * 收起时不往 DOM 塞隐藏行，避免与本月读数重复），展开后按「最近月份在前」
 * 列出近 6 个本地自然月的预算 / 已花 / 状态。超预算沿用「超预算 · 超出 $x」
 * 文字 + 斜线贯穿（不着红）；未定价月标「仅计已定价部分」或「未定价」；
 * 无预算月份写「无预算」并只给已花（若有）或「—」，不印 $0.00 假零。
 */
function CardBudgetHistory({
  history,
  currentMonthKey
}: {
  history: ProjectBudgetHistory;
  currentMonthKey: string;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  return (
    <div className={styles.history} data-probe="card-budget-history">
      <button
        type="button"
        className={styles.historySummary}
        data-probe="card-budget-history-toggle"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        预算历史（近 {history.months.length} 个月）{" "}
        <span aria-hidden="true">{open ? "▴" : "▾"}</span>
      </button>
      {open ? (
        <ul
          id={listId}
          className={styles.historyList}
          data-probe="card-budget-history-list"
        >
          {history.months.map((month) => (
            <BudgetHistoryRow
              key={month.monthKey}
              month={month}
              isCurrent={month.monthKey === currentMonthKey}
            />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function BudgetHistoryRow({
  month,
  isCurrent
}: {
  month: ProjectBudgetMonthPoint;
  isCurrent: boolean;
}) {
  const monthLabel = isCurrent ? `${month.monthKey} · 本月` : month.monthKey;
  const over = month.over;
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
        data-probe="card-budget-history-row"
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

  // 复用本月读数的同一套文案 helper：当月行与卡片读数逐字一致。
  const statusLike = {
    budgetUsd: month.budgetUsd,
    spentUsd: month.spentUsd,
    hasUnknownCost: month.hasUnknownCost,
    ratio: month.ratio ?? 0,
    over: month.over,
    remainingUsd: month.remainingUsd ?? 0
  };
  const fullyUnpriced = isBudgetFullyUnpriced(statusLike);
  const amounts = budgetAmountsText(statusLike);
  const percent = budgetPercentLabel(statusLike);
  return (
    <li
      className={styles.historyRow}
      data-probe="card-budget-history-row"
      data-month={month.monthKey}
      data-budget="set"
      data-over={over ? "true" : "false"}
    >
      {over ? (
        <span
          className={styles.historyStrike}
          data-probe="card-budget-history-strike"
          aria-hidden="true"
        />
      ) : null}
      <span className={styles.historyMonth}>{monthLabel}</span>
      <span className={styles.historyBody}>
        <span className={styles.historyAmounts}>{amounts}</span>
        {fullyUnpriced ? (
          <span className={styles.historyDetail}>未定价，无法计算进度</span>
        ) : (
          <span className={styles.historyDetail}>{percent}</span>
        )}
        {over ? (
          <span className={styles.historyOver}>{budgetOverText(statusLike)}</span>
        ) : null}
        {month.hasUnknownCost && !fullyUnpriced ? (
          <span className={styles.historyDetail}>仅计已定价部分</span>
        ) : null}
      </span>
    </li>
  );
}

/**
 * 项目卡片（Round CC / F6）：整行网格，一张卡一个项目。
 *
 * 卡片是否可点由 `onOpenProject` 决定（Issue #573 起为「查看项目详情」）：
 * 传了回调时卡头正文是 `<button>`（`title="查看项目详情"`，可访问名带项目名），
 * 外层仍是 `<article>`——卡内还有预算表单 / 历史展开按钮，它们必须是正文按钮的
 * 兄弟节点，不能嵌进 `<button>` 里；整卡 aria-label 留在 `<article>` 上，e2e 与
 * 读屏读到的仍是同一段完整读数。缺省时渲染静态 `<article>`，去掉 hover / 指针 /
 * 焦点语义——不能造一个点了没反应的按钮（评审 P1-4）。
 *
 * 卡内不再套一层有底色的卡片：Panel 体里只有网格 gap 这一层语言（见
 * MilestonesPanel 的同款裁决），每格用一条上发丝线与上一行分开。
 *
 * G8 季节条（Round GG）挂在每张卡 meta 两行之后：模型层 `projectSeasons`
 * 的行按项目名对回卡片；条按**日历季**（Q1–Q4）合并——跨年窗口里 2025-Q1 与
 * 2026-Q1 同段呈现，季节形状关心的是「一年里的节律」而非年份（四段配色是
 * 时间序号，不是年份类别）。
 */
export function ProjectCardsPanel({
  inputs,
  days,
  limit = CARD_LIMIT,
  onOpenProject,
  now
}: {
  inputs: readonly UsageSessionInput[];
  days: number;
  limit?: number;
  /** 打开项目详情的回调；缺省时卡片退成静态 `<article>`（不可点）。 */
  onOpenProject?: (label: string) => void;
  /** 挂载时刻的固定时钟（测试注入；缺省取挂载那一刻）。 */
  now?: number;
}) {
  const [mountedNow] = useState(() => Date.now());
  const stamp = now ?? mountedNow;
  const customPricing = useCustomPricing();
  const projectBudgets = useProjectBudgets();
  const budgetByLabel = useMemo(() => {
    const map = new Map<string, ProjectBudgetStatus>();
    for (const status of buildProjectBudgetStatus(inputs, projectBudgets, stamp)) {
      map.set(status.projectLabel, status);
    }
    return map;
    // 自定义价改变时，本月预算的已花金额也要立刻重算。
  }, [inputs, projectBudgets, stamp, customPricing]);
  const cards = useMemo(
    () => buildProjectCards(inputs, days, limit, stamp),
    // 自定义价改变时项目卡里的成本读数要立刻重算。
    [inputs, days, limit, stamp, customPricing]
  );
  const budgetHistoryByLabel = useMemo(() => {
    const map = new Map<string, ProjectBudgetHistory>();
    for (const history of buildProjectBudgetHistory(inputs, projectBudgets, stamp, 6)) {
      map.set(history.projectLabel, history);
    }
    return map;
    // 自定义价改变时，历史各月的已花金额也要立刻重算。
  }, [inputs, projectBudgets, stamp, customPricing]);
  const currentMonthKey = monthKeyOf(stamp);
  // G8 季节：模型口径是 monthSpanOf 全历史窗口（与 G4/G6 同一条月几何），
  // 与卡片 30/90 天窗口正交——季节是项目的生命周期，不该跟着区间选择伸缩。
  const seasons = useMemo(
    () => seasonIndex(projectSeasons(inputs, stamp)),
    [inputs, stamp, customPricing]
  );

  return (
    <Panel
      title="项目卡片"
      ariaLabel="项目卡片"
      actions={<ProvenanceBadge provenance="estimated" />}
    >
      {cards.length === 0 ? (
        <p className={styles.empty}>近 {days} 天里还没有可展示的项目。</p>
      ) : (
        <div className={styles.grid} data-probe="cards-root">
          {cards.map((card) => {
            const costText = card.usd === null ? "定价未知" : formatUsd(card.usd);
            const activeText = formatRelativeTime(card.lastActive, stamp);
            // G8 季节条：模型行按项目名对回卡片；total 0 → null 整块不渲染。
            // 图形 aria-hidden（季节条是装饰，不是可聚焦控件），文字以两个
            // 通道补读：可见的 seasonText + 卡 aria-label 末尾全量。
            const season = seasonOf(seasons.get(card.label));
            const budget = budgetByLabel.get(card.label);
            const budgetHistory = budgetHistoryByLabel.get(card.label);
            const ariaLabel = `${card.displayName}：${card.sessions} 个会话，${formatTokenCount(
              card.tokens
            )} token，成本 ${costText}，最近活跃 ${activeText}${season ? `，季节性：${seasonAria(season.shares)}` : ""}${budget ? `，${budgetAriaText(budget)}` : ""}`;
            const body = (
              <>
                <span className={styles.name} title={card.path ?? card.label}>
                  {card.displayName}
                </span>
                <Sparkline values={card.sparkline} />
                <span className={styles.headline}>
                  <span className={styles.tokens}>{formatTokenCount(card.tokens)}</span>
                  <span className={styles.unit}>token</span>
                  <span className={card.usd === null ? styles.unknownCost : styles.cost}>
                    {costText}
                  </span>
                </span>
                <span className={styles.meta}>
                  {card.sessions} 个会话 · {card.messages} 条消息
                </span>
                <span className={styles.meta}>最近活跃 {activeText}</span>
                {season ? (
                  <>
                    {/* 条只负责表达比例（Issue #348）：段宽 = round(share×100)，
                        0 份季不渲染段（0 宽段只会制造假缝）。
                        只有一季有数据时整条不画——单季 100% 若画成四段等宽，
                        会读成 25%，与下方的「Q4 100%」自相矛盾；0 宽段又会
                        让整条退化成分辨不出的 1px 横线。此时只留 seasonText。
                        四段同色（评审 P1-4）：季度是时间序号，不是类别，图表
                        分类色板严禁借给日期维度；顺序由位置和文字承载。 */}
                    {season.shares.filter((share) => share > 0).length >= 2 ? (
                      <span
                        className={styles.season}
                        data-probe="card-season"
                        data-quarters="4"
                        aria-hidden="true"
                      >
                        {season.shares.map((share, i) =>
                          share > 0 ? (
                            <span
                              key={i}
                              className={styles.seg}
                              data-q={i + 1}
                              style={{ flexGrow: Math.round(share * 100) }}
                            />
                          ) : null
                        )}
                      </span>
                    ) : null}
                    <span className={styles.seasonText} data-probe="card-season-text">
                      {seasonText(season.shares)}
                    </span>
                  </>
                ) : null}
              </>
            );
            const budgetReadout = budget ? <CardBudgetReadout status={budget} /> : null;
            const budgetControls = (
              <CardBudgetControls
                label={card.label}
                displayName={card.displayName}
                status={budget}
                now={stamp}
              />
            );
            const budgetHistoryBlock = budgetHistory ? (
              <CardBudgetHistory
                history={budgetHistory}
                currentMonthKey={currentMonthKey}
              />
            ) : null;
            return onOpenProject ? (
              <article
                key={card.label}
                className={styles.card}
                data-probe="card-item"
                data-project-label={card.label}
                data-interactive="true"
                aria-label={ariaLabel}
              >
                <button
                  type="button"
                  className={styles.cardButton}
                  data-interactive="true"
                  title="查看项目详情"
                  aria-label={`查看项目详情：${card.displayName}`}
                  onClick={() => onOpenProject(card.label)}
                >
                  {body}
                </button>
                {budgetReadout}
                {budgetControls}
                {budgetHistoryBlock}
              </article>
            ) : (
              <article
                key={card.label}
                className={styles.card}
                data-probe="card-item"
                data-project-label={card.label}
                data-interactive="false"
                aria-label={ariaLabel}
              >
                {body}
                {budgetReadout}
                {budgetControls}
                {budgetHistoryBlock}
              </article>
            );
          })}
        </div>
      )}
      {cards.length > 0 ? (
        <p className={styles.footnote}>
          每张卡的走势是最近 {SPARKLINE_DAYS} 天的每日 token；会话数与成本只算所选时间范围。
        </p>
      ) : null}
    </Panel>
  );
}
