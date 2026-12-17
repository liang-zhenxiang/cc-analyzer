import { EmptyState } from "../../../components/EmptyState";
import { formatTokenCount } from "../../../lib/format";
import primitiveStyles from "./chartPrimitives.module.css";
import styles from "./HBarChart.module.css";

/**
 * Horizontal bars for the per-project Top-N; lengths normalise to the max.
 *
 * `hint` is the untruncated identity behind a shortened `label` (the full path
 * behind a project's last segment, say). It goes into the tooltip so nothing is
 * lost when the axis has to abbreviate.
 *
 * `note` is a visible second line under the label (Issue #447: 「含 Codex」
 * provenance). It is rendered as real text, not a `title`: WebKit's tooltip is
 * unreliable and screen readers cannot reach `<title>` inside a `role="img"`.
 */
export function HBarChart({
  data,
  formatValue = formatTokenCount,
  ariaLabel,
  emptyText = "暂无数据",
  labelWidth = 170
}: {
  data: { label: string; value: number; hint?: string; note?: string }[];
  formatValue?: (value: number) => string;
  ariaLabel: string;
  emptyText?: string;
  /** 标签列宽度（缺省 170）；带预算读数的项目榜需要更宽的第二行。 */
  labelWidth?: number;
}) {
  if (data.length === 0) {
    return <EmptyState size="panel" title={emptyText} />;
  }

  const width = 720;
  const valueWidth = 76;
  // 有第二行时整行加高；没有来源标注的图（模型、纯 Claude 项目）保持原高度。
  const hasNotes = data.some((point) => point.note !== undefined);
  const rowHeight = hasNotes ? 38 : 26;
  const barHeight = rowHeight - 12;
  const padTop = 4;
  const padBottom = 4;
  const plotWidth = width - labelWidth - valueWidth;
  const height = padTop + data.length * rowHeight + padBottom;
  const maxValue = Math.max(...data.map((point) => point.value), 1);

  return (
    <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={ariaLabel} className={primitiveStyles.chart}>
      {data.map((point, index) => {
        const y = padTop + index * rowHeight;
        const barWidth = (point.value / maxValue) * plotWidth;
        const labelBaseline = hasNotes ? y + 15 : y + rowHeight / 2 + 4;
        const valueBaseline = y + rowHeight / 2 + 4;
        return (
          <g key={`${point.label}-${index}`}>
            <text
              x={labelWidth - 8}
              y={labelBaseline}
              textAnchor="end"
              className={primitiveStyles.tickText}
            >
              {point.label}
            </text>
            {hasNotes && point.note !== undefined ? (
              <text
                x={labelWidth - 8}
                y={y + 29}
                textAnchor="end"
                className={styles.noteText}
                data-probe="bar-note"
              >
                {point.note}
              </text>
            ) : null}
            <rect
              x={labelWidth}
              y={y + 6}
              width={barWidth}
              height={barHeight}
              className={styles.bar}
            >
              <title>{`${point.hint ?? point.label}：${formatValue(point.value)}`}</title>
            </rect>
            <text
              x={labelWidth + barWidth + 8}
              y={valueBaseline}
              className={`${primitiveStyles.tickText} ${primitiveStyles.numeric}`}
            >
              {formatValue(point.value)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
