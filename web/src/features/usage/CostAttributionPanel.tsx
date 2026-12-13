import { useMemo, useState } from "react";
import { Panel } from "../../components/Panel";
import { formatProjectPath, formatTokenCount } from "../../lib/format";
import { formatLedgerUsd, formatSharePercent } from "../sessions/costLedger";
import {
  attributionConclusion,
  buildCostAttribution,
  costSessionOptions,
  formatMultiple,
  noJudgementReason,
  type CostAttributionRow
} from "./costAttribution";
import { ProvenanceBadge } from "./ProvenanceBadge";
import { useCustomPricing } from "./customPricing";
import type { UsageSessionInput } from "./usageAggregations";
import styles from "./CostAttributionPanel.module.css";

/**
 * 「成本归因」（Issue #429）：这次会话为什么特别贵。
 *
 * 面板只做三件事：选一个会话、把四个计费科目与同类会话中位数并排、指出
 * 最离群的一项。所有分组、中位数、倍数都在 `costAttribution.ts` 里算好；
 * 这一层不重新求和、不重新定价、不猜任务语义。默认选中本窗口可定价总额
 * 最高的会话——「特别贵」的问题通常从最贵的那一段开始问。
 *
 * 依赖形状与 `SessionComparePanel` 一致：只吃父页面已经扫描好的 `inputs`，
 * 自己不读文件、不扫描、不产生新的 I/O。
 */

/** 表格列序固定：科目 → 金额 → 占比 → 组中位 → 倍数。 */
function Row({ row, outlier }: { row: CostAttributionRow; outlier: boolean }) {
  return (
    <tr
      data-probe="cost-attribution-row"
      data-class={row.key}
      data-outlier={outlier ? "true" : undefined}
    >
      <th scope="row">{row.label}</th>
      <td className={styles.num}>{formatLedgerUsd(row.usd)}</td>
      <td>
        <span className={styles.shareCell}>
          <span className={styles.barTrack} aria-hidden="true">
            <span
              className={styles.barFill}
              data-class={row.key}
              style={{ width: `${Math.min(100, Math.max(0, row.share * 100))}%` }}
            />
          </span>
          <span className={styles.shareText} data-probe="cost-attribution-share">
            {formatSharePercent(row.share, row.tokens)}
          </span>
        </span>
      </td>
      <td className={styles.num}>
        {formatSharePercent(row.medianShare, row.medianShare > 0 ? 1 : 0)}
      </td>
      <td
        className={`${styles.num} ${outlier ? styles.multipleOutlier : ""}`}
        data-probe="cost-attribution-multiple"
      >
        {formatMultiple(row.multiple)}
      </td>
    </tr>
  );
}

export function CostAttributionPanel({ inputs }: { inputs: readonly UsageSessionInput[] }) {
  const customPricing = useCustomPricing();
  const options = useMemo(
    () => costSessionOptions(inputs),
    [inputs, customPricing]
  );
  // 存储用户的选择（inputs 下标）；区间或扫描进度变化后，下标可能失效，
  // 由下面的 safe 逻辑回退到默认会话，不需要 effect 同步。
  const [chosenIndex, setChosenIndex] = useState<number | null>(null);

  const defaultIndex = options.length > 0 ? options[0].index : -1;
  const selectedIndex =
    chosenIndex !== null && options.some((option) => option.index === chosenIndex)
      ? chosenIndex
      : defaultIndex;

  const attribution = useMemo(
    () => buildCostAttribution(inputs, selectedIndex),
    [inputs, selectedIndex, customPricing]
  );

  if (options.length === 0) {
    return (
      <Panel
        title="成本归因"
        ariaLabel="成本归因"
        actions={<ProvenanceBadge provenance="estimated" />}
      >
        <p className={styles.empty}>本窗口还没有可用于归因的会话</p>
      </Panel>
    );
  }

  const target = attribution.target;
  const targetPath =
    selectedIndex >= 0 ? inputs[selectedIndex]?.projectPath : undefined;
  const projectName = target ? formatProjectPath(target.projectLabel, targetPath) : "";
  const isComparison = attribution.status === "ok";
  const conclusion = isComparison ? attributionConclusion(attribution.outlier) : null;

  return (
    <Panel
      title="成本归因"
      ariaLabel="成本归因"
      actions={
        <span className={styles.actions}>
          <span className={styles.scope}>按定价快照估算 · 不是账单</span>
          <ProvenanceBadge provenance="estimated" />
        </span>
      }
    >
      <div className={styles.toolbar}>
        <label className={styles.picker}>
          <span className={styles.pickerLabel}>会话</span>
          <select
            className={styles.select}
            value={selectedIndex}
            data-probe="cost-attribution-session"
            onChange={(event) => setChosenIndex(Number(event.target.value))}
          >
            {options.map((option) => (
              <option key={option.index} value={option.index}>
                {option.label} ·{" "}
                {option.totalUsd === null ? "未定价" : formatLedgerUsd(option.totalUsd)}
              </option>
            ))}
          </select>
        </label>
        {target ? (
          <span className={styles.targetMeta} data-probe="cost-attribution-scope">
            {`同类：${projectName} · token 总量 ${formatTokenCount(target.totalTokens)}`}
            {isComparison ? ` · ${attribution.sampleCount} 个可比会话` : ""}
          </span>
        ) : null}
      </div>

      {isComparison ? (
        <>
          <table className={styles.table} data-probe="cost-attribution-table">
            <caption className={styles.caption}>
              目标会话的四个计费科目与同类会话组中位数
            </caption>
            <thead>
              <tr>
                <th scope="col">科目</th>
                <th scope="col">金额</th>
                <th scope="col">占比</th>
                <th scope="col">组中位</th>
                <th scope="col">倍数</th>
              </tr>
            </thead>
            <tbody>
              {attribution.rows.map((row) => (
                <Row
                  key={row.key}
                  row={row}
                  outlier={attribution.outlier?.key === row.key}
                />
              ))}
            </tbody>
          </table>

          <p className={styles.conclusion} data-probe="cost-attribution-conclusion">
            {conclusion ?? "四类科目的占比与同类会话中位数接近，没有明显离群项。"}
          </p>
        </>
      ) : (
        <p className={styles.reason} data-probe="cost-attribution-reason">
          {noJudgementReason(attribution)}
        </p>
      )}

      <p className={styles.footnote}>
        同类组：同项目、token 总量在目标的 0.5×～2× 之间、排除自身；占比分母是该会话的
        可定价总额，未定价模型不参与占比。金额按定价快照（
        {attribution.pricingAsOf}）折算，不是账单。
        {attribution.unpricedCalls > 0
          ? ` 另有 ${attribution.unpricedCalls} 次调用未计入${
              attribution.unpricedModels.length > 0
                ? `（${attribution.unpricedModels.join("、")}）`
                : ""
            }。`
          : ""}
      </p>
    </Panel>
  );
}
