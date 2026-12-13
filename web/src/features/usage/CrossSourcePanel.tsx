import { useMemo, type RefObject } from "react";
import { Button } from "../../components/Button";
import { Panel } from "../../components/Panel";
import { formatDayLabel, dayStartOf } from "./usageAggregations";
import type { UsageSessionInput } from "./usageAggregations";
import {
  formatModelId,
  formatTokenCount,
  formatUsd
} from "../../lib/format";
import { PRICING_AS_OF } from "./pricingSnapshot";
import { useCustomPricing } from "./customPricing";
import { ProvenanceBadge } from "./ProvenanceBadge";
import { sourcePercentLabel } from "./sourceProvenance";
import { cappedAxisTicks } from "./charts/BarChart";
import {
  formatAxisValue,
  GridLine,
  niceAxisMax
} from "./charts/chartPrimitives";
import {
  buildCrossSourceComparison,
  type CrossSourceComparison,
  type CrossSourceSide
} from "./crossSource";
import styles from "./CrossSourcePanel.module.css";

/**
 * 「跨来源对比」（Issue #463）：同一窗口里 Claude 与 Codex 的 token、估算
 * 成本、会话、项目、缓存命中、日趋势与模型并排读。
 *
 * 只读切面：没有回调、没有局部状态、没有 `useEffect`；唯一的交互是原生
 * `<details>`（按天精确值），展开状态由浏览器管理，天然键盘可达。
 *
 * 颜色分工（设计稿 §4.5）：Claude = `--chart-1` / `--chart-1-soft`，
 * Codex = `--chart-2` / `--chart-2-soft`。这是本图内部的系列顺序，不指代
 * 任何全局品类；不借 `--cat-*`（类别色已归「记录类别」），不用 `--accent`。
 * 来源身份永远有可见文字（列头、行标签、百分比），颜色只是第二通道。
 */

const SVG_WIDTH = 720;
/** 行标签槽 + 纵轴刻度槽——两行共用同一组横坐标。 */
const LABEL_WIDTH = 64;
const TICK_WIDTH = 40;
const PLOT_X = LABEL_WIDTH + TICK_WIDTH;
const PLOT_RIGHT = 8;
const ROW_HEIGHT = 48;
const X_AXIS_HEIGHT = 18;
const MIN_BAR_HEIGHT = 1.5;

function percentText(side: CrossSourceSide): string {
  return sourcePercentLabel(side.percent, side.share);
}

function cacheText(side: CrossSourceSide) {
  if (side.cacheHitRate === null) {
    return <span aria-label="无缓存读数">—</span>;
  }
  return `${Math.round(side.cacheHitRate * 100)}%`;
}

function ShareBand({ comparison }: { comparison: CrossSourceComparison }) {
  const { claude, codex } = comparison;
  const both = comparison.hasClaude && comparison.hasCodex;

  // 只有 Codex 时不画 100% 份额条：算术上成立，语义上没有「对比」。
  if (!both) {
    return <p className={styles.singleNote}>本窗口只有 Codex 数据，暂无可比来源。</p>;
  }

  return (
    <div className={styles.shareBand} data-probe="cross-source-share">
      <span className={styles.srOnly}>
        {`近 ${comparison.days} 天，按 token 计算，Claude 占 ${percentText(
          claude
        )}，Codex 占 ${percentText(codex)}。`}
      </span>
      <span className={styles.sharePercent}>{`Claude ${percentText(claude)}`}</span>
      <span className={styles.shareBasis}>按 token 占比</span>
      <span className={styles.sharePercent}>{`${percentText(codex)} Codex`}</span>
      <span className={styles.shareTrack} aria-hidden="true">
        <span
          className={styles.shareSegment}
          data-source="claude"
          style={{ width: `${claude.share * 100}%` }}
        />
        <span
          className={styles.shareSegment}
          data-source="codex"
          style={{ width: `${codex.share * 100}%` }}
        />
      </span>
    </div>
  );
}

function SourceSide({ side }: { side: CrossSourceSide }) {
  return (
    <div className={styles.side} data-probe="cross-source-side" data-source={side.source}>
      <h3 className={styles.sideName}>
        <span className={styles.swatch} data-source={side.source} aria-hidden="true" />
        {side.label}
      </h3>
      <p className={styles.sideTokens}>
        {formatTokenCount(side.tokens)} <span className={styles.tokensUnit}>token</span>
      </p>
      <dl className={styles.readouts}>
        <div className={styles.readout}>
          <dt className={styles.readoutLabel}>估算成本</dt>
          <dd
            className={styles.readoutValue}
            data-probe="cross-source-cost"
            data-priced={side.usd === null ? "false" : "true"}
          >
            {side.usd === null ? (
              <span className={styles.unpriced}>未定价</span>
            ) : (
              formatUsd(side.usd)
            )}
          </dd>
        </div>
        <div className={styles.readout}>
          <dt className={styles.readoutLabel}>会话</dt>
          <dd className={styles.readoutValue}>{side.sessions.toLocaleString("en-US")}</dd>
        </div>
        <div className={styles.readout}>
          <dt className={styles.readoutLabel}>项目</dt>
          <dd className={styles.readoutValue}>{side.projects.toLocaleString("en-US")}</dd>
        </div>
        <div className={styles.readout}>
          <dt className={styles.readoutLabel}>缓存命中</dt>
          <dd className={styles.readoutValue}>{cacheText(side)}</dd>
        </div>
      </dl>
    </div>
  );
}

/**
 * 双轨日趋势。两行**共用纵轴**（`niceAxisMax` 取两侧日峰值的最大值）：
 * 各自归一化会把 1/10 的用量画成满格，是本面板最危险的误导。每行各自画
 * 刻度，但不画跨两行的网格线——那会把两条基线混成一个。
 */
function SourceTrendChart({
  comparison,
  sides
}: {
  comparison: CrossSourceComparison;
  sides: readonly CrossSourceSide[];
}) {
  const days = comparison.dayStarts.length;
  const maxValue = niceAxisMax(
    Math.max(0, ...sides.flatMap((side) => side.daily))
  );
  const ticks = cappedAxisTicks(maxValue, 3);
  const slot = (SVG_WIDTH - PLOT_X - PLOT_RIGHT) / days;
  const barWidth = Math.max(1, Math.min(slot * 0.72, 36));
  const labelStride = Math.max(1, Math.ceil(days / 12));
  const height = sides.length * ROW_HEIGHT + X_AXIS_HEIGHT;

  return (
    <svg
      viewBox={`0 0 ${SVG_WIDTH} ${height}`}
      role="img"
      aria-label={
        sides.length > 1
          ? `近 ${comparison.days} 天每日 token，Claude 与 Codex 两条轨共用纵轴`
          : `近 ${comparison.days} 天每日 token，本窗口只有 Codex`
      }
      className={styles.trendChart}
      data-probe="cross-source-trend"
    >
      {sides.map((side, rowIndex) => {
        const top = rowIndex * ROW_HEIGHT;
        const baseline = top + ROW_HEIGHT - 6;
        const plotHeight = ROW_HEIGHT - 12;
        const barClass = side.source === "claude" ? styles.barClaude : styles.barCodex;
        return (
          <g key={side.source} data-source={side.source}>
            <text x={0} y={top + ROW_HEIGHT / 2 + 4} className={styles.trendRowLabel}>
              {side.label}
            </text>
            {ticks.map((tick) => (
              <GridLine
                key={tick}
                x1={PLOT_X}
                x2={SVG_WIDTH - PLOT_RIGHT}
                y={baseline - (tick / maxValue) * plotHeight}
                label={formatAxisValue(tick)}
                strong={tick === 0}
              />
            ))}
            {side.daily.map((value, index) => {
              // 零值的日子不画柱：30 / 90 天档下，1.5px 的「底盘」会连成一排
              // 虚线噪声，而这条轨要回答的是「哪天有量」。非零小值仍保留
              // 最小高度，避免低用量被画成不存在。
              if (value <= 0) return null;
              const barHeight = Math.max((value / maxValue) * plotHeight, MIN_BAR_HEIGHT);
              return (
                <rect
                  key={comparison.dayStarts[index]}
                  x={PLOT_X + index * slot + (slot - barWidth) / 2}
                  y={baseline - barHeight}
                  width={barWidth}
                  height={barHeight}
                  className={barClass}
                >
                  <title>
                    {`${formatDayLabel(comparison.dayStarts[index])} · ${side.label} ${formatTokenCount(
                      value
                    )} token`}
                  </title>
                </rect>
              );
            })}
          </g>
        );
      })}
      {comparison.dayStarts.map((day, index) =>
        index % labelStride === 0 ? (
          <text
            key={`axis-${day}`}
            x={PLOT_X + index * slot + slot / 2}
            y={sides.length * ROW_HEIGHT + 12}
            textAnchor="middle"
            className={styles.trendAxisLabel}
          >
            {formatDayLabel(day)}
          </text>
        ) : null
      )}
    </svg>
  );
}

function DayReadingsTable({
  comparison,
  sides
}: {
  comparison: CrossSourceComparison;
  sides: readonly CrossSourceSide[];
}) {
  return (
    <details className={styles.dayTable} data-probe="cross-source-day-table">
      <summary>查看按天读数</summary>
      <div className={styles.dayTableBody}>
        <table className={styles.dayTableTable}>
          <caption className={styles.dayTableCaption}>按天 token 读数（本地日）</caption>
          <thead>
            <tr>
              <th scope="col">日期</th>
              {sides.map((side) => (
                <th key={side.source} scope="col">
                  {side.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {comparison.dayStarts.map((day, index) => (
              <tr key={day}>
                <th scope="row">{formatDayLabel(day)}</th>
                {sides.map((side) => (
                  <td key={side.source}>{formatTokenCount(side.daily[index])}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function ModelColumns({ sides }: { sides: readonly CrossSourceSide[] }) {
  return (
    <div
      className={`${styles.models} ${sides.length === 1 ? styles.modelsSingle : ""}`}
      data-probe="cross-source-models"
    >
      {sides.map((side) => (
        <div key={side.source} className={styles.modelColumn} data-source={side.source}>
          <h4 className={styles.modelHead}>{`${side.label} · 占本来源`}</h4>
          <ul className={styles.modelList}>
            {side.models.slice(0, 3).map((model) => (
              <li className={styles.modelRow} key={model.id} data-probe="cross-source-model">
                <span className={styles.modelId} title={model.id}>
                  {formatModelId(model.id)}
                </span>
                <span className={styles.modelMeta}>
                  <span className={styles.modelShare}>
                    {sourcePercentLabel(Math.round(model.share * 100), model.share)}
                  </span>
                  {model.priced ? null : <span className={styles.modelUnpriced}>未定价</span>}
                </span>
              </li>
            ))}
          </ul>
          {side.modelCount > 3 ? (
            <p className={styles.modelMore}>{`等 ${side.modelCount - 3} 个模型`}</p>
          ) : null}
        </div>
      ))}
    </div>
  );
}

export function CrossSourcePanel({
  inputs,
  days,
  now,
  codexSessionsOpen = false,
  onToggleCodexSessions,
  codexSessionsEntryRef
}: {
  inputs: readonly UsageSessionInput[];
  days: number;
  /** 页面唯一的读数时钟，与周战报、计费卡同源。 */
  now: number;
  /** 「Codex 会话」入口的展开态；只影响 aria-expanded，不改变读数。 */
  codexSessionsOpen?: boolean;
  /** 入口回调。缺省（单测 / 纯 Claude）时不渲染入口。 */
  onToggleCodexSessions?: () => void;
  /** 收起面板后由页面把焦点还回这里。 */
  codexSessionsEntryRef?: RefObject<HTMLButtonElement | null>;
}) {
  // 只按本地日取整：读数时钟每 30 秒跳动时，面板只在跨日时重算。
  const today = dayStartOf(now);
  const customPricing = useCustomPricing();
  const comparison = useMemo(
    () => buildCrossSourceComparison(inputs, days, today),
    [inputs, days, today, customPricing]
  );

  // 纯 Claude 用户看不到这张面板：没有 region、没有空态、没有 0% 条。
  if (comparison === null) return null;

  const sides: readonly CrossSourceSide[] = comparison.hasClaude
    ? [comparison.claude, comparison.codex]
    : [comparison.codex];
  const anyPriced = sides.some((side) => side.usd !== null);

  return (
    <div className={styles.root} data-probe="cross-source-panel">
      <Panel
        title="跨来源对比"
        ariaLabel="跨来源对比"
        actions={
          <span className={styles.actions}>
            {/* Codex 会话入口（Issue #489）：只在面板真的存在 Codex 数据时
                出现。纯 Claude 用户看不到这枚按钮，也不会多出一个空入口。 */}
            {comparison.hasCodex && onToggleCodexSessions ? (
              <Button
                ref={codexSessionsEntryRef}
                type="button"
                variant="secondary"
                data-probe="codex-sessions-entry"
                aria-expanded={codexSessionsOpen}
                aria-controls="codex-sessions-panel"
                onClick={onToggleCodexSessions}
              >
                Codex 会话
              </Button>
            ) : null}
            <span className={styles.scope}>{`近 ${comparison.days} 天`}</span>
            {/* 估算口径圆点只在至少一侧有金额时出现；两侧都未定价时没有
                可解释的金额，「按定价快照估算」会变成一句空话。 */}
            {anyPriced ? <ProvenanceBadge provenance="estimated" /> : null}
          </span>
        }
      >
        <div className={styles.content}>
          <ShareBand comparison={comparison} />
          <div
            className={`${styles.sides} ${sides.length === 1 ? styles.sidesSingle : ""}`}
            data-probe="cross-source-sides"
          >
            {sides.map((side) => (
              <SourceSide key={side.source} side={side} />
            ))}
          </div>

          <div className={styles.trend}>
            <div className={styles.trendHead}>
              <span className={styles.trendTitle}>每日 token</span>
              <span className={styles.trendMeta}>
                {sides.length > 1 ? "两侧共用纵轴" : "本窗口只有 Codex"}
              </span>
            </div>
            <SourceTrendChart comparison={comparison} sides={sides} />
            <DayReadingsTable comparison={comparison} sides={sides} />
          </div>

          <ModelColumns sides={sides} />

          <p className={styles.footnote}>
            {"两侧 token 的分类与缓存映射不同：占比只作并排参照，金额分开估算、不合计。未收录定价的模型写「未定价」。会话与项目各自计数，同一项目可能同时出现在两侧。"}
          </p>
          <p className={styles.footnote}>
            {`缓存命中率 = 读缓存 ÷（输入 + 缓存写入 + 读缓存），按各来源自身字段计算；估算成本按定价快照（${PRICING_AS_OF}）折算，不是账单。`}
          </p>
        </div>
      </Panel>
    </div>
  );
}
