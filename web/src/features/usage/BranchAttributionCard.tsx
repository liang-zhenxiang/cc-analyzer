import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent
} from "react";
import { EmptyState } from "../../components/EmptyState";
import { Panel } from "../../components/Panel";
import { formatShortStamp, formatTokenCount, formatUsd } from "../../lib/format";
import {
  buildBranchAttribution,
  type BranchAttribution,
  type BranchRow,
  type PrRow
} from "./branchAttribution";
import { loadBranchHidden, saveBranchHidden } from "./branchPrivacy";
import { useCustomPricing } from "./customPricing";
import type { UsageSessionInput } from "./usageAggregations";
import styles from "./BranchAttributionCard.module.css";

/**
 * 分支与 PR 成本归因（Issue #415）的「项目」档第二张卡。
 *
 * 一条阅读路径：**分支是成本的分区，PR 是行内的覆盖率**。表头给项目总额与
 * PR 关联比例；每行先读「哪个分支最贵」，再读「这行的钱有多少来自 PR」；
 * 详情条在分支态给出「这个分支的钱被哪些 PR 分走」，在 PR 态给出「这个 PR
 * 跨了哪些分支」。不是两张排行榜——会话可跨分支、PR 可跨分支，两套合计不
 * 相等，也都有各自的分母。
 *
 * 几条会坏事的决定（规格 §1.7 / §4 / §10）：
 * - 无分支（`未标分支`）与 detached HEAD 是**真实行**，末置但不隐藏；
 * - 「无 PR」不做成一行：它是每行覆盖率的补集，做成行会把同一笔成本算两次；
 * - 成本按记录归属，分支成本之和 = 项目成本；未定价记录不吞成 `$0.00`，
 *   金额位写「未定价」并给 `†`；
 * - 隐私开关必须清掉**所有通道**：可见文字、`title`、`aria-label`、详情、
 *   PR 分支拆分、`data-*`、live region。PR URL 与仓库名从解析层就不进 UI。
 */
const VISIBLE_BRANCHES = 5;

const FOOTNOTE_BASE =
  "成本按定价快照逐条估算，不是账单；分支按记录归属，同一会话切过分支时会出现在多行，涉及会话数不能相加（表里每一行都是「涉及会话」）。PR 按会话关联：一个会话多个 PR 时成本均分；详情条里的 PR 金额是它在本分支的部分，点开 PR 才看总额。只读日志里的 pr-link，不判断是否合并，不调用 GitHub。没有 gitBranch 记为「未标分支」，HEAD 记为「HEAD（detached）」；没有 pr-link 记为「无 PR」，不是错误。PR 只显示编号，URL 与仓库名不展示、不导出。";

type Props = {
  inputs: readonly UsageSessionInput[];
  days: number;
  now: number;
  activeKey: string | null;
  activeName: string;
};

/** 占比格式：向下取整；`>0` 且 `<1%` 写 `<1%`，0 写 `0%`。 */
function percentOfRatio(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return "0%";
  if (ratio < 0.01) return "<1%";
  return `${Math.floor(ratio * 100)}%`;
}

function shareOf(costUsd: number, totalCostUsd: number): number {
  return totalCostUsd > 0 ? costUsd / totalCostUsd : 0;
}

/**
 * 把一组成本折成整数百分比，并保证**相加恰为 100**（最大余数法）。
 * 详情条要满足「PR 部分 + 无 PR 部分 = 100%」；逐个向下取整会出现
 * 67 + 33 = 99 这种看起来「少了一笔钱」的假象。
 */
function allocatePercentages(values: readonly number[]): number[] {
  const total = values.reduce((sum, value) => sum + Math.max(0, value), 0);
  if (total <= 0) return values.map(() => 0);
  const raw = values.map((value) => (Math.max(0, value) / total) * 100);
  const result = raw.map((value) => Math.floor(value));
  let remainder = 100 - result.reduce((sum, value) => sum + value, 0);
  const order = raw
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort(
      (a, b) => b.fraction - a.fraction || a.index - b.index
    );
  for (const entry of order) {
    if (remainder <= 0) break;
    result[entry.index] += 1;
    remainder -= 1;
  }
  return result;
}

function coverageRatio(row: BranchRow): number {
  return row.costUsd > 0 ? row.prLinkedCostUsd / row.costUsd : 0;
}

/** 成本位：未定价但仍有 token 时写「未定价」，不拿 `$0.00` 冒充已知。 */
function costText(row: BranchRow): string {
  if (row.costUsd <= 0 && row.tokens > 0 && !row.known) return "未定价";
  return formatUsd(row.costUsd);
}

/** PR 单元格的覆盖读数；`—` 只在没有可分摊成本时出现。 */
function coverageText(row: BranchRow): string {
  if (row.costUsd <= 0) return "—";
  if (row.prLinkedCostUsd <= 0) return "无 PR";
  return `PR ${percentOfRatio(coverageRatio(row))}`;
}

function coverageData(row: BranchRow): string {
  if (row.costUsd <= 0) return "none";
  return String(Math.floor(coverageRatio(row) * 100));
}

/** 表格里的名字：命名分支中段截断（隐藏时用别名）；特殊行短，不截断。 */
function displayName(row: BranchRow, hidden: boolean): string {
  if (row.kind !== "named") return row.label;
  return hidden ? row.alias ?? row.label : row.shortLabel;
}

/** 详情 / aria-label 里的全名（隐藏时是别名，**绝不**退回原名）。 */
function fullName(row: BranchRow, hidden: boolean): string {
  if (row.kind !== "named") return row.label;
  return hidden ? row.alias ?? row.label : row.label;
}

/** 未隐藏时 `title` 放全名；隐藏时不留任何原名通道。 */
function nameTitle(row: BranchRow, hidden: boolean): string | undefined {
  return row.kind === "named" && !hidden ? row.label : undefined;
}

/** 行在 DOM 里的稳定身份：命名分支按成本排名，特殊行用 kind，不含原名。 */
function rowIdentity(row: BranchRow, namedIndex: number | undefined): string {
  if (row.kind === "named") return `branch:${(namedIndex ?? 0) + 1}`;
  return `special:${row.kind}`;
}

export function BranchAttributionCard({
  inputs,
  days,
  now,
  activeKey,
  activeName
}: Props) {
  const baseId = useId();
  const helpId = `${baseId}-keys`;
  const listRef = useRef<HTMLDivElement | null>(null);
  const backRef = useRef<HTMLButtonElement | null>(null);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());

  const customPricing = useCustomPricing();
  const model: BranchAttribution = useMemo(
    () => buildBranchAttribution(inputs, days, now, activeKey),
    [inputs, days, now, activeKey, customPricing]
  );

  const [hidden, setHidden] = useState<boolean>(loadBranchHidden);
  const [expanded, setExpanded] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedPrKey, setSelectedPrKey] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState<string | null>(null);

  // 换项目 / 换窗口：折叠回 5 行、回到最高成本分支、关闭 PR 态。隐私开关是
  // 全局视图设置，不随项目重置（规格 §5.2）。
  useEffect(() => {
    setExpanded(false);
    setSelectedId(null);
    setSelectedPrKey(null);
  }, [activeKey, model.window.startTs]);

  // 进入 PR 态时把焦点送到「返回分支」：详情按钮在这一步被替换掉，不接管
  // 焦点就会掉回 body。
  useEffect(() => {
    if (selectedPrKey !== null) backRef.current?.focus({ preventScroll: true });
  }, [selectedPrKey]);

  const prByKey = useMemo(
    () => new Map(model.prs.map((pr) => [pr.key, pr])),
    [model.prs]
  );
  const allRows = useMemo(
    () => [...model.branches, ...model.special],
    [model.branches, model.special]
  );
  const rowByKey = useMemo(
    () => new Map(allRows.map((row) => [row.key, row])),
    [allRows]
  );
  const namedIndex = useMemo(
    () => new Map(model.branches.map((row, index) => [row.key, index])),
    [model.branches]
  );

  if (model.project === null) return null;

  const namedCount = model.branches.length;
  const visibleNamedCount = expanded
    ? namedCount
    : Math.min(VISIBLE_BRANCHES, namedCount);
  const hiddenNamedCount = namedCount - visibleNamedCount;
  const visibleRows = allRows.slice(0, visibleNamedCount).concat(model.special);
  const visibleIndexByKey = new Map(visibleRows.map((row, index) => [row.key, index]));

  // 选中的行总是可见的：被折叠或换项目裁掉时回落到第一个可见行（命名分支
  // 成本降序的头部；没有命名分支时就是第一个特殊行）。
  const selectedRow: BranchRow | null =
    visibleRows.find((row) => row.key === selectedId) ?? visibleRows[0] ?? null;
  const selectedPr: PrRow | null =
    selectedPrKey === null ? null : prByKey.get(selectedPrKey) ?? null;
  const selectedIndex =
    selectedRow === null ? -1 : visibleIndexByKey.get(selectedRow.key) ?? -1;

  const maxBranchCost = allRows.reduce((max, row) => Math.max(max, row.costUsd), 0);
  const noPrSessions = Math.max(
    0,
    model.total.sessions - model.total.prLinkedSessions
  );
  const noCost =
    model.total.records === 0 || model.total.costUsd <= 0;

  function prLabelsOf(row: BranchRow): string[] {
    return row.prIds
      .map((key) => prByKey.get(key)?.label)
      .filter((label): label is string => label !== undefined);
  }

  function branchSentence(row: BranchRow): string {
    const head = `已选分支 ${fullName(row, hidden)}：成本 ${costText(row)}，占 ${percentOfRatio(
      shareOf(row.costUsd, model.total.costUsd)
    )}，涉及 ${row.sessions} 次会话，${
      row.prIds.length === 0
        ? "没有关联 PR"
        : `${row.prIds.length} 个 PR，PR 覆盖 ${percentOfRatio(coverageRatio(row))}`
    }。`;
    return head;
  }

  function prSentence(pr: PrRow): string {
    return `已选 PR ${pr.label}：成本 ${formatUsd(pr.costUsd)}，占本项目 ${percentOfRatio(
      shareOf(pr.costUsd, model.total.costUsd)
    )}，${pr.sessions} 次会话，涉及 ${pr.branches.length} 个分支；不判断是否合并。`;
  }

  function selectRow(row: BranchRow) {
    setSelectedId(row.key);
    setSelectedPrKey(null);
    setAnnouncement(branchSentence(row));
    listRef.current?.focus({ preventScroll: true });
  }

  function moveTo(row: BranchRow) {
    setSelectedId(row.key);
    setSelectedPrKey(null);
    setAnnouncement(branchSentence(row));
    rowRefs.current.get(row.key)?.scrollIntoView?.({ block: "nearest" });
  }

  function selectPr(pr: PrRow) {
    setSelectedPrKey(pr.key);
    setAnnouncement(prSentence(pr));
  }

  function backToBranch() {
    setSelectedPrKey(null);
    setAnnouncement(null);
    listRef.current?.focus({ preventScroll: true });
  }

  function handleToggle() {
    const next = !expanded;
    const nextRows =
      next
        ? [...model.branches, ...model.special]
        : [
            ...model.branches.slice(0, VISIBLE_BRANCHES),
            ...model.special
          ];
    setSelectedPrKey(null);
    if (selectedRow !== null && !nextRows.some((row) => row.key === selectedRow.key)) {
      setSelectedId(nextRows[0]?.key ?? null);
    }
    setExpanded(next);
    setAnnouncement(
      next
        ? `已显示全部 ${namedCount} 个分支。`
        : `只看成本最高的 ${VISIBLE_BRANCHES} 个分支。`
    );
  }

  function handlePrivacy() {
    const next = !hidden;
    saveBranchHidden(next);
    setHidden(next);
    setAnnouncement(
      next
        ? "已隐藏分支名，分支显示为「分支 1」「分支 2」…"
        : "已显示分支名。"
    );
  }

  function handleListKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (selectedRow === null) return;
    const last = visibleRows.length - 1;
    switch (event.key) {
      case "ArrowUp":
        event.preventDefault();
        moveTo(visibleRows[Math.max(0, selectedIndex - 1)]);
        return;
      case "ArrowDown":
        event.preventDefault();
        moveTo(visibleRows[Math.min(last, selectedIndex + 1)]);
        return;
      case "Home":
        event.preventDefault();
        moveTo(visibleRows[0]);
        return;
      case "End":
        event.preventDefault();
        moveTo(visibleRows[last]);
        return;
      default:
        return;
    }
  }

  function handleRootKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" && selectedPr !== null) {
      event.preventDefault();
      backToBranch();
    }
  }

  const headerCoverage = percentOfRatio(
    shareOf(model.total.prLinkedCostUsd, model.total.costUsd)
  );

  const headerMeta = (
    <div className={styles.headerMeta}>
      <span
        className={styles.headerProject}
        title={activeName.length > 0 ? activeName : undefined}
      >
        {activeName.length > 0 ? activeName : "未命名项目"}
      </span>
      <span aria-hidden="true">·</span>
      {noCost ? (
        <span className={styles.headerUncomputable} data-probe="branch-total-cost">
          成本不可计算
        </span>
      ) : (
        <>
          <span className={styles.headerCost} data-probe="branch-total-cost">
            <span className={styles.headerValue}>
              {formatUsd(model.total.costUsd)}
            </span>
            {model.total.known ? null : (
              <span className={styles.dagger} aria-hidden="true">
                †
              </span>
            )}
          </span>
          <span aria-hidden="true">·</span>
          <span data-probe="branch-count">
            <span className={styles.headerValue}>{namedCount}</span> 个分支
          </span>
          <span aria-hidden="true">·</span>
          <span data-probe="branch-pr-coverage">
            PR 关联 <span className={styles.headerValue}>{headerCoverage}</span>
          </span>
          <button
            type="button"
            className={styles.privacyToggle}
            aria-pressed={hidden}
            aria-label={hidden ? "显示分支名" : "隐藏分支名"}
            title={hidden ? "显示分支名" : "隐藏分支名（截图时使用）"}
            data-probe="branch-privacy-toggle"
            onClick={handlePrivacy}
          >
            {hidden ? "显示分支名" : "隐藏分支名"}
          </button>
        </>
      )}
    </div>
  );

  const noCostDescription =
    model.total.records === 0
      ? "这个项目在窗口内没有会话记录。"
      : model.total.tokens > 0 && model.total.unpricedRecords > 0
        ? `${model.total.sessions} 次会话有 usage，但模型都没有定价；成本不可归因。`
        : `${model.total.sessions} 次会话有记录，但没有 usage 字段。`;

  let footnote = FOOTNOTE_BASE;
  if (hidden) {
    footnote +=
      "分支名已隐藏，显示为「分支 1」「分支 2」…（按成本从高到低编号）。";
  }
  if (hiddenNamedCount > 0) {
    footnote += `另有 ${hiddenNamedCount} 个命名分支未显示，点「显示全部」展开。`;
  }
  if (model.total.unpricedRecords > 0) {
    footnote += `† ${model.total.unpricedRecords} 条记录因模型未定价，未计入成本（${formatTokenCount(
      model.total.unpricedTokens
    )} token）；占比分母是已定价成本。`;
  }
  if (model.total.prCount === 0) {
    footnote +=
      "本窗口没有会话记录到 pr-link；这不代表没有提过 PR，只代表日志里没有。";
  } else if (noPrSessions > 0) {
    footnote += `本窗口 ${noPrSessions} 次会话没有 pr-link（共 ${model.total.sessions} 次）。`;
  }

  function renderRow(row: BranchRow) {
    const index = visibleIndexByKey.get(row.key) ?? 0;
    const isSelected = selectedRow !== null && row.key === selectedRow.key;
    const related =
      selectedPr !== null && row.prIds.includes(selectedPr.key);
    const share = shareOf(row.costUsd, model.total.costUsd);
    const barWidth =
      maxBranchCost > 0
        ? Math.min(1, row.costUsd / maxBranchCost) * 100
        : 0;
    const labels = prLabelsOf(row);
    const shown = labels.slice(0, 3);
    const extra = labels.length - shown.length;
    const coverage = coverageText(row);
    const aria = `${fullName(row, hidden)}，成本 ${costText(row)}${
      row.known ? "" : "，含未定价记录"
    }，占 ${percentOfRatio(share)}，涉及 ${row.sessions} 次会话，${
      row.prIds.length === 0
        ? "没有关联 PR"
        : `${row.prIds.length} 个 PR，PR 覆盖 ${percentOfRatio(coverageRatio(row))}`
    }`;
    const title = [
      fullName(row, hidden),
      costText(row),
      percentOfRatio(share),
      `涉及 ${row.sessions} 次会话`,
      labels.length === 0
        ? "无 PR"
        : `PR ${labels.join(" ")}（覆盖 ${percentOfRatio(coverageRatio(row))}）`
    ].join(" · ");
    const className = [
      styles.row,
      row.kind === "named" ? "" : styles.rowSpecial,
      isSelected ? styles.rowSelected : "",
      related ? styles.rowRelated : ""
    ]
      .filter(Boolean)
      .join(" ");

    return (
      <div
        key={row.key}
        ref={(element) => {
          if (element) rowRefs.current.set(row.key, element);
          else rowRefs.current.delete(row.key);
        }}
        id={`${baseId}-row-${index}`}
        role="option"
        aria-selected={isSelected}
        aria-label={aria}
        title={title}
        className={className}
        data-branch-row={rowIdentity(row, namedIndex.get(row.key))}
        data-branch-cost={String(row.costUsd)}
        data-branch-sessions={String(row.sessions)}
        data-branch-pr-coverage={coverageData(row)}
        {...(isSelected ? { "data-branch-selected": "" } : {})}
        {...(related ? { "data-branch-related": "" } : {})}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => selectRow(row)}
      >
        <span className={styles.branchCell}>
          <span
            className={
              row.kind === "named"
                ? styles.branchName
                : `${styles.branchName} ${styles.branchSpecial}`
            }
            title={nameTitle(row, hidden)}
          >
            {displayName(row, hidden)}
          </span>
        </span>

        <span className={styles.costCell}>
          <span className={styles.costLine}>
            <span
              className={styles.costValue}
              title={
                row.known
                  ? undefined
                  : `${row.unpricedRecords} 条记录因模型未定价未计入成本`
              }
            >
              {costText(row)}
              {row.known ? null : (
                <span className={styles.dagger} aria-hidden="true">
                  †
                </span>
              )}
            </span>
            <span className={styles.share}>{percentOfRatio(share)}</span>
          </span>
          <span className={styles.barTrack} aria-hidden="true">
            <span
              className={styles.barFill}
              style={{
                width: `${barWidth}%`,
                minWidth: row.costUsd > 0 ? "1px" : 0
              }}
            />
          </span>
        </span>

        <span className={styles.sessions}>
          {row.sessions} <span className={styles.unit}>次</span>
        </span>

        <span className={styles.prCell}>
          {shown.map((label) => (
            <span key={label} className={styles.prNumber}>
              <span className={styles.hash}>#</span>
              {label.slice(1)}
            </span>
          ))}
          {extra > 0 ? (
            <span className={styles.prMore}>+{extra}</span>
          ) : null}
          <span
            className={
              coverage === "无 PR"
                ? styles.prNone
                : coverage === "—"
                  ? styles.prDash
                  : styles.prCoverage
            }
          >
            {coverage}
          </span>
        </span>
      </div>
    );
  }

  function renderBranchDetail(row: BranchRow) {
    const share = shareOf(row.costUsd, model.total.costUsd);
    const range =
      row.firstTs === null
        ? null
        : row.lastTs !== null && row.lastTs !== row.firstTs
          ? `${formatShortStamp(row.firstTs)} → ${formatShortStamp(row.lastTs)}`
          : formatShortStamp(row.firstTs);
    const splits = row.prIds
      .map((key) => {
        const pr = prByKey.get(key);
        if (!pr) return null;
        const part = pr.branches.find((branch) => branch.branchKey === row.key);
        return { pr, costUsd: part?.costUsd ?? 0 };
      })
      .filter(
        (split): split is { pr: PrRow; costUsd: number } => split !== null
      )
      .sort((a, b) => b.costUsd - a.costUsd || a.pr.number - b.pr.number);
    const noPrCost = Math.max(0, row.costUsd - row.prLinkedCostUsd);
    const noPrSessionCount = Math.max(0, row.sessions - row.prLinkedSessions);
    // PR 部分 + 无 PR 部分恰好 100%，避免读者把 67 + 33 看成少了一笔。
    const percentages = allocatePercentages([
      ...splits.map((split) => split.costUsd),
      noPrCost
    ]);
    const noPrPercent = percentages[splits.length] ?? 0;

    return (
      <div
        className={styles.detail}
        role="group"
        aria-label="分支详情"
        data-probe="branch-detail"
      >
        <div className={styles.detailHead}>
          <span
            className={styles.detailName}
            title={nameTitle(row, hidden)}
          >
            {fullName(row, hidden)}
          </span>
          <span className={styles.detailFacts}>
            <span className={styles.detailCost}>{costText(row)}</span>
            <span>· {formatTokenCount(row.tokens)} token</span>
            <span>· 涉及 {row.sessions} 次会话</span>
            {range === null ? null : <span>· {range}</span>}
            <span>· 占 {percentOfRatio(share)}</span>
          </span>
        </div>

        <div className={styles.detailPrs}>
          {row.costUsd <= 0 ? (
            <span className={styles.detailNote}>
              {row.tokens > 0
                ? "这个分支的记录模型未定价，算不出金额。"
                : "这个分支的记录都没有 usage，算不出成本。"}
            </span>
          ) : splits.length === 0 ? (
            <span className={styles.detailNote}>
              这个分支没有关联 PR 的会话。
            </span>
          ) : (
            <>
              {splits.map(({ pr, costUsd }, index) => (
                <button
                  key={pr.key}
                  type="button"
                  className={styles.prButton}
                  data-probe="branch-detail-pr"
                  onClick={() => selectPr(pr)}
                >
                  {pr.label} {formatUsd(costUsd)} · {percentages[index] ?? 0}%
                </button>
              ))}
              <span className={styles.noPr} data-probe="branch-detail-nopr">
                无 PR 的会话 {noPrSessionCount} 次 · {formatUsd(noPrCost)} ·{" "}
                {noPrPercent}%
              </span>
            </>
          )}
        </div>
      </div>
    );
  }

  function renderPrDetail(pr: PrRow) {
    // 拆分各项之和 = 100%（最大余数法），与「PR 成本 = 各分支部分之和」一致。
    const percentages = allocatePercentages(
      pr.branches.map((split) => split.costUsd)
    );
    return (
      <div
        className={styles.detail}
        role="group"
        aria-label="PR 详情"
        data-probe="branch-detail"
      >
        <div className={styles.detailHead}>
          <span className={styles.detailPrLabel}>PR {pr.label}</span>
          <span className={styles.detailFacts}>
            <span className={styles.detailCost}>{formatUsd(pr.costUsd)}</span>
            <span>
              · 占本项目{" "}
              {percentOfRatio(shareOf(pr.costUsd, model.total.costUsd))}
            </span>
            <span>· {pr.sessions} 次会话</span>
            <span>· 跨 {pr.branches.length} 个分支</span>
            <span>· 日志记录，不判断是否合并</span>
          </span>
          <button
            ref={backRef}
            type="button"
            className={styles.linkButton}
            data-probe="branch-pr-back"
            onClick={backToBranch}
          >
            返回分支
          </button>
        </div>
        <div className={styles.splitRow}>
          <span className={styles.splitLabel}>分支拆分</span>
          {pr.branches.map((split, index) => {
            const row = rowByKey.get(split.branchKey);
            return (
              <span
                key={split.branchKey}
                className={styles.splitItem}
                title={row ? nameTitle(row, hidden) : undefined}
              >
                {row ? fullName(row, hidden) : "—"} {formatUsd(split.costUsd)}{" "}
                · {percentages[index] ?? 0}%
              </span>
            );
          })}
        </div>
      </div>
    );
  }

  const visibleNamed = model.branches.slice(0, visibleNamedCount);

  return (
    <div
      data-probe="branch-attribution"
      data-branch-hidden={hidden ? "true" : "false"}
      data-no-branch={namedCount === 0 ? "true" : "false"}
      data-no-pr={model.total.prCount === 0 ? "true" : "false"}
      onKeyDown={handleRootKeyDown}
    >
      <Panel
        title="分支与 PR"
        ariaLabel="分支与 PR"
        titleAs="h2"
        actions={headerMeta}
      >
        {noCost ? (
          <div data-probe="branch-cost-empty" data-branch-empty="no-cost">
            <EmptyState
              size="inline"
              title="这个项目在窗口内没有可计算的成本"
            />
            <p className={styles.emptyDescription}>{noCostDescription}</p>
          </div>
        ) : (
          <>
            {namedCount === 0 ? (
              <p
                className={styles.notice}
                data-probe="branch-empty"
                data-branch-empty="no-branch"
              >
                这个项目的记录都没有命名分支。
              </p>
            ) : null}

            <div className={styles.columns} aria-hidden="true">
              <span>分支</span>
              <span>成本</span>
              <span>涉及会话</span>
              <span>PR · 覆盖</span>
            </div>

            <div
              ref={listRef}
              className={styles.list}
              role="listbox"
              tabIndex={0}
              aria-label="分支成本（可交互）"
              aria-activedescendant={
                selectedRow === null
                  ? undefined
                  : `${baseId}-row-${selectedIndex}`
              }
              aria-describedby={helpId}
              data-probe="branch-list"
              onKeyDown={handleListKeyDown}
            >
              {visibleNamed.map(renderRow)}
              {model.special.length === 0 ? null : (
                <div
                  className={styles.specialGroup}
                  role="group"
                  aria-label="未标分支与 detached HEAD"
                >
                  {model.special.map(renderRow)}
                </div>
              )}
            </div>

            {namedCount > VISIBLE_BRANCHES ? (
              <button
                type="button"
                className={styles.toggle}
                aria-pressed={expanded}
                data-probe="branch-toggle"
                onClick={handleToggle}
              >
                {expanded
                  ? `只看成本最高的 ${VISIBLE_BRANCHES} 个`
                  : "显示全部"}
              </button>
            ) : null}

            {selectedPr !== null
              ? renderPrDetail(selectedPr)
              : selectedRow !== null
                ? renderBranchDetail(selectedRow)
                : null}

            <p className={styles.footnote}>{footnote}</p>

            <p className={styles.srOnly} id={helpId}>
              上下方向键在分支行之间移动，Home / End 跳到第一行 / 最后一行。
              Escape 从 PR 详情返回分支详情。
            </p>
            <p
              className={styles.srOnly}
              role="status"
              aria-live="polite"
              data-probe="branch-live-region"
            >
              {announcement ?? ""}
            </p>
          </>
        )}
      </Panel>
    </div>
  );
}
