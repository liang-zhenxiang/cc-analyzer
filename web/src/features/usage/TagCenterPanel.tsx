import { useMemo, useState, type FormEvent } from "react";
import { Button } from "../../components/Button";
import { EmptyState } from "../../components/EmptyState";
import { Panel } from "../../components/Panel";
import { SegmentedControl, type SegmentedItem } from "../../components/SegmentedControl";
import { formatRelativeTime, formatTokenCount, formatUsd } from "../../lib/format";
import {
  SESSION_TAG_MAX_LENGTH,
  applySessionNotes,
  deleteSessionTag,
  getSessionNotes,
  mergeSessionTags,
  renameSessionTag,
  useSessionNotes
} from "../sessions/sessionNotes";
import { useCustomPricing } from "./customPricing";
import {
  buildTagSessions,
  buildTagSummaries,
  sortTagSummaries,
  type TagSessionRow,
  type TagSortMode,
  type TagSummary
} from "./tagCenter";
import type { UsageSessionInput } from "./usageAggregations";
import styles from "./TagCenterPanel.module.css";

/**
 * 标签中心（Issue #551）：汇总 Claude 与 Codex 会话的本机备注标签，支持
 * 重命名 / 合并 / 删除与按标签展开会话列表。
 *
 * - 复用 `sessionNotes.ts` 的同一份存储与校验（`cca-session-notes-v1`，
 *   单标签 ≤ 24 字、每会话 ≤ 10 个）；批量操作走纯函数算出新状态后只调用
 *   一次 `applySessionNotes`——一次写入、只通知一次订阅者；
 * - 用量读数由 `tagCenter.ts` 按全历史已扫描输入逐模型计价，未定价模型
 *   如实标注「未定价 / 含未定价」，不印 `$0.00` 假零；
 * - 行里绝不渲染会话文件路径；Claude 行可点开会话分析（调用用量页的
 *   `onRevealRecord(path, null)`），Codex 行只读；
 * - 删除 / 合并都走行内二次确认（不使用原生弹窗）。
 */

const SORT_ITEMS: SegmentedItem<TagSortMode>[] = [
  { value: "sessions", label: "按会话数" },
  { value: "cost", label: "按成本" }
];

type TagActionKind = "rename" | "merge" | "delete";

type TagAction = { kind: TagActionKind; tag: string };

function sourceLabelOf(source: TagSessionRow["source"]): string {
  if (source === "claude") return "Claude";
  if (source === "codex") return "Codex";
  return "未知来源";
}

/** 可读成本文本（aria-label 与测试用）：全部未定价写「未定价」，部分未定价标「含未定价」。 */
function costTextOf(value: { costUsd: number; hasUnknownCost: boolean }): string {
  if (value.hasUnknownCost) {
    if (value.costUsd > 0) {
      const usd = value.costUsd < 0.005 ? "<$0.01" : formatUsd(value.costUsd);
      return `${usd} · 含未定价`;
    }
    return "未定价";
  }
  if (value.costUsd > 0) return value.costUsd < 0.005 ? "<$0.01" : formatUsd(value.costUsd);
  return "—";
}

/** 成本读数：未定价沿用 `--warning` 文字（不着红），绝不把未知价印成 `$0.00`。 */
function CostValue({
  costUsd,
  hasUnknownCost
}: {
  costUsd: number;
  hasUnknownCost: boolean;
}) {
  if (hasUnknownCost && costUsd <= 0) {
    return <span className={styles.unpriced}>未定价</span>;
  }
  if (costUsd > 0) {
    return (
      <>
        <span className={styles.metricValue}>
          {costUsd < 0.005 ? "<$0.01" : formatUsd(costUsd)}
        </span>
        {hasUnknownCost ? <span className={styles.unpriced}>含未定价</span> : null}
      </>
    );
  }
  return <span className={styles.mutedValue}>—</span>;
}

function lastActiveTextOf(lastActiveAt: number | null, now: number): string {
  if (lastActiveAt === null || !Number.isFinite(lastActiveAt) || lastActiveAt <= 0) return "—";
  return formatRelativeTime(lastActiveAt, now);
}

function summaryAriaLabel(summary: TagSummary, now: number): string {
  return (
    `选择标签「${summary.tag}」，${summary.sessionCount} 个会话，` +
    `${formatTokenCount(summary.tokens)} token，成本 ${costTextOf(summary)}，` +
    `最近活跃 ${lastActiveTextOf(summary.lastActiveAt, now)}`
  );
}

export function TagCenterPanel({
  inputs,
  onRevealRecord,
  scanning = false
}: {
  inputs: readonly UsageSessionInput[];
  /** 用量页传入的打开会话回调；`recordId` 为 null 只打开会话。缺省时 Claude 行只读。 */
  onRevealRecord?: (path: string, recordId: string | null) => void;
  /** 扫描中时提示用量读数还会补全（不隐藏已有标签）。 */
  scanning?: boolean;
}) {
  const notes = useSessionNotes();
  // 自定义价变化会触发重渲染；把它放进 memo 依赖，成本读数随之重算。
  const customPricing = useCustomPricing();
  const [now] = useState(() => Date.now());
  const [sortBy, setSortBy] = useState<TagSortMode>("sessions");
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [action, setAction] = useState<TagAction | null>(null);
  const [actionValue, setActionValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const summaries = useMemo(
    () => sortTagSummaries(buildTagSummaries(inputs, notes), sortBy),
    [inputs, notes, sortBy, customPricing]
  );
  const activeTag =
    selectedTag !== null && summaries.some((summary) => summary.tag === selectedTag)
      ? selectedTag
      : null;
  const rows = useMemo(
    () => (activeTag ? buildTagSessions(inputs, notes, activeTag) : []),
    [inputs, notes, activeTag, customPricing]
  );
  const otherTags = useMemo(
    () =>
      summaries
        .filter((summary) => summary.tag !== action?.tag)
        .map((summary) => summary.tag),
    [summaries, action?.tag]
  );

  function closeAction(): void {
    setAction(null);
    setActionValue("");
    setError(null);
  }

  function startAction(kind: TagActionKind, tag: string): void {
    setAction({ kind, tag });
    setActionValue(kind === "rename" ? tag : "");
    setError(null);
    setStatus(null);
  }

  function toggleTag(tag: string): void {
    setSelectedTag((previous) => (previous === tag ? null : tag));
  }

  function submitRename(event: FormEvent<HTMLFormElement>, tag: string): void {
    event.preventDefault();
    const target = actionValue.trim();
    const result = renameSessionTag(getSessionNotes(), tag, actionValue);
    if (result.error) {
      setError(result.error);
      setStatus(null);
      return;
    }
    if (result.changed === 0) {
      setError(null);
      setStatus(`标签「${tag}」没有变化`);
      closeAction();
      return;
    }
    applySessionNotes(result.state);
    setError(null);
    setStatus(`已把「${tag}」重命名为「${target}」，${result.changed} 个会话受影响`);
    if (selectedTag === tag) setSelectedTag(target);
    closeAction();
  }

  function submitMerge(event: FormEvent<HTMLFormElement>, tag: string): void {
    event.preventDefault();
    const target = actionValue.trim();
    if (target === "") {
      setError("请输入目标标签名");
      setStatus(null);
      return;
    }
    if (target === tag) {
      setError("不能把标签合并到自身");
      setStatus(null);
      return;
    }
    const result = mergeSessionTags(getSessionNotes(), tag, actionValue);
    if (result.error) {
      setError(result.error);
      setStatus(null);
      return;
    }
    if (result.changed === 0) {
      setError(null);
      setStatus(`标签「${tag}」没有变化`);
      closeAction();
      return;
    }
    applySessionNotes(result.state);
    setError(null);
    setStatus(`已把「${tag}」合并到「${target}」，${result.changed} 个会话受影响`);
    if (selectedTag === tag) setSelectedTag(target);
    closeAction();
  }

  function confirmDelete(tag: string): void {
    const result = deleteSessionTag(getSessionNotes(), tag);
    if (result.changed > 0) applySessionNotes(result.state);
    setError(null);
    setStatus(`已删除标签「${tag}」，${result.changed} 个会话受影响，备注保留`);
    if (selectedTag === tag) setSelectedTag(null);
    closeAction();
  }

  function renderSessionRow(row: TagSessionRow) {
    const content = (
      <>
        <span className={styles.sourceBadge} data-source={row.source}>
          {sourceLabelOf(row.source)}
        </span>
        <span className={styles.sessionIdentity}>
          <span className={styles.sessionTitle}>{row.title ?? row.projectLabel}</span>
          {row.title !== undefined && row.title !== row.projectLabel ? (
            <span className={styles.sessionProject}>{row.projectLabel}</span>
          ) : null}
        </span>
        <span className={styles.sessionMetrics}>
          <span className={styles.metric}>
            <span className={styles.metricValue}>{formatTokenCount(row.tokens)}</span>
            <span> token</span>
          </span>
          <span className={styles.metric}>
            <span className={styles.metricLabel}>成本</span>
            <CostValue costUsd={row.costUsd} hasUnknownCost={row.hasUnknownCost} />
          </span>
          <span className={styles.metric}>
            <span className={styles.metricLabel}>最近活跃</span>
            <span>{lastActiveTextOf(row.lastActiveAt, now)}</span>
          </span>
        </span>
      </>
    );

    if (row.source === "claude" && onRevealRecord) {
      return (
        <li key={row.path} className={styles.sessionItem}>
          <button
            type="button"
            className={styles.sessionRowButton}
            data-probe="tag-center-session-row"
            data-source={row.source}
            onClick={() => onRevealRecord(row.path, null)}
          >
            {content}
          </button>
        </li>
      );
    }

    return (
      <li key={row.path} className={styles.sessionItem}>
        <div
          className={styles.sessionRowStatic}
          data-probe="tag-center-session-row"
          data-source={row.source}
          title={row.source === "codex" ? "在用量页的 Codex 会话面板查看" : undefined}
        >
          {content}
        </div>
      </li>
    );
  }

  return (
    <div className={styles.root} data-probe="tag-center">
      <Panel
        title="标签中心"
        ariaLabel="标签中心"
        actions={
          summaries.length > 0 ? (
            <SegmentedControl
              items={SORT_ITEMS}
              value={sortBy}
              onChange={setSortBy}
              ariaLabel="标签排序"
              role="radiogroup"
            />
          ) : undefined
        }
      >
        <div className={styles.content} data-probe="tag-center-content">
          <p className={styles.intro}>汇总 Claude 与 Codex 会话的本机备注标签，全部已扫描会话。</p>
          {scanning && summaries.length > 0 ? (
            <p className={styles.scanningNote}>正在扫描会话，用量读数会随扫描完成更新。</p>
          ) : null}
          {status ? (
            <p className={styles.status} role="status" data-probe="tag-center-status">
              {status}
            </p>
          ) : null}
          {error ? (
            <p className={styles.error} role="alert" data-probe="tag-center-error">
              {error}
            </p>
          ) : null}

          {summaries.length === 0 ? (
            <div data-probe="tag-center-empty">
              <EmptyState
                title="还没有标签"
                description="去会话分析页或 Codex 会话面板给会话加上标签，这里会汇总全部已扫描会话的标签。"
              />
            </div>
          ) : (
            <>
              <ul className={styles.tagList} aria-label="标签列表">
                {summaries.map((summary) => {
                  const selected = summary.tag === activeTag;
                  const lastActiveText = lastActiveTextOf(summary.lastActiveAt, now);
                  const openAction = action?.tag === summary.tag ? action : null;
                  return (
                    <li
                      key={summary.tag}
                      className={styles.tagCard}
                      data-probe="tag-center-card"
                      data-tag={summary.tag}
                    >
                      <div className={styles.tagRow}>
                        <button
                          type="button"
                          className={styles.tagSelect}
                          aria-pressed={selected}
                          aria-label={summaryAriaLabel(summary, now)}
                          data-probe="tag-center-tag"
                          data-tag={summary.tag}
                          onClick={() => toggleTag(summary.tag)}
                        >
                          <span className={styles.tagChip} title={summary.tag}>
                            {summary.tag}
                          </span>
                          <span className={styles.metric}>
                            <span className={styles.metricValue}>{summary.sessionCount}</span>
                            <span> 个会话</span>
                          </span>
                          <span className={styles.metric}>
                            <span className={styles.metricValue}>
                              {formatTokenCount(summary.tokens)}
                            </span>
                            <span> token</span>
                          </span>
                          <span className={styles.metric}>
                            <span className={styles.metricLabel}>成本</span>
                            <CostValue
                              costUsd={summary.costUsd}
                              hasUnknownCost={summary.hasUnknownCost}
                            />
                          </span>
                          <span className={styles.metric}>
                            <span className={styles.metricLabel}>最近活跃</span>
                            <span>{lastActiveText}</span>
                          </span>
                        </button>
                        <div className={styles.tagActions}>
                          <Button
                            type="button"
                            className={styles.actionButton}
                            aria-label={`重命名标签「${summary.tag}」`}
                            onClick={() => startAction("rename", summary.tag)}
                          >
                            重命名
                          </Button>
                          <Button
                            type="button"
                            className={styles.actionButton}
                            aria-label={`合并标签「${summary.tag}」`}
                            onClick={() => startAction("merge", summary.tag)}
                          >
                            合并
                          </Button>
                          <Button
                            type="button"
                            variant="danger"
                            className={styles.actionButton}
                            aria-label={`删除标签「${summary.tag}」`}
                            onClick={() => startAction("delete", summary.tag)}
                          >
                            删除
                          </Button>
                        </div>
                      </div>

                      {openAction?.kind === "rename" ? (
                        <form
                          className={styles.actionForm}
                          data-probe="tag-center-action"
                          onSubmit={(event) => submitRename(event, summary.tag)}
                        >
                          <label
                            className={styles.fieldLabel}
                            htmlFor="tag-center-rename-input"
                          >
                            {`重命名「${summary.tag}」为`}
                          </label>
                          <input
                            id="tag-center-rename-input"
                            className={styles.fieldInput}
                            value={actionValue}
                            onChange={(event) => setActionValue(event.target.value)}
                            autoFocus
                            aria-invalid={error !== null}
                            aria-describedby="tag-center-rename-hint"
                          />
                          <p className={styles.hint} id="tag-center-rename-hint">
                            {`最多 ${SESSION_TAG_MAX_LENGTH} 字；已有同名标签时请改用合并。`}
                          </p>
                          <div className={styles.formActions}>
                            <Button type="submit" variant="primary">
                              确认重命名
                            </Button>
                            <Button type="button" variant="ghost" onClick={closeAction}>
                              取消
                            </Button>
                          </div>
                        </form>
                      ) : null}

                      {openAction?.kind === "merge" ? (
                        <form
                          className={styles.actionForm}
                          data-probe="tag-center-action"
                          onSubmit={(event) => submitMerge(event, summary.tag)}
                        >
                          <label
                            className={styles.fieldLabel}
                            htmlFor="tag-center-merge-input"
                          >
                            {`把「${summary.tag}」合并到`}
                          </label>
                          <input
                            id="tag-center-merge-input"
                            className={styles.fieldInput}
                            list="tag-center-merge-options"
                            value={actionValue}
                            onChange={(event) => setActionValue(event.target.value)}
                            autoFocus
                            placeholder="选择已有标签或输入新标签名"
                            aria-invalid={error !== null}
                            aria-describedby="tag-center-merge-hint"
                          />
                          <datalist id="tag-center-merge-options">
                            {otherTags.map((tag) => (
                              <option key={tag} value={tag} />
                            ))}
                          </datalist>
                          <p className={styles.hint} id="tag-center-merge-hint">
                            {`会把「${summary.tag}」合并到「${actionValue.trim() || "…"}」，${summary.sessionCount} 个会话受影响；目标标签不存在时会新建。`}
                          </p>
                          <div className={styles.formActions}>
                            <Button type="submit" variant="primary">
                              确认合并
                            </Button>
                            <Button type="button" variant="ghost" onClick={closeAction}>
                              取消
                            </Button>
                          </div>
                        </form>
                      ) : null}

                      {openAction?.kind === "delete" ? (
                        <div
                          className={styles.confirmBox}
                          role="group"
                          aria-label={`删除标签「${summary.tag}」确认`}
                          data-probe="tag-center-action"
                        >
                          <p className={styles.confirmText}>
                            {`从 ${summary.sessionCount} 个会话移除该标签，备注保留。`}
                          </p>
                          <div className={styles.formActions}>
                            <Button
                              type="button"
                              variant="danger"
                              onClick={() => confirmDelete(summary.tag)}
                            >
                              确认删除
                            </Button>
                            <Button type="button" variant="ghost" onClick={closeAction}>
                              取消
                            </Button>
                          </div>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>

              {activeTag ? (
                <section
                  className={styles.sessions}
                  aria-label={`标签「${activeTag}」的会话`}
                  data-probe="tag-center-sessions"
                >
                  <h3 className={styles.sessionsTitle}>
                    {`「${activeTag}」的会话（${rows.length}）`}
                  </h3>
                  {rows.length === 0 ? (
                    <p className={styles.emptySessions}>这个标签下没有会话。</p>
                  ) : (
                    <ul className={styles.sessionList}>
                      {rows.map((row) => renderSessionRow(row))}
                    </ul>
                  )}
                </section>
              ) : null}
            </>
          )}

          <p className={styles.footnote}>
            token 与成本按全历史已扫描会话逐模型折算；未定价模型不计入金额，另行标注。备注与标签只存本机，不显示会话路径。
          </p>
        </div>
      </Panel>
    </div>
  );
}
