import { useEffect, useId, useRef, useState } from "react";
import { Button } from "../../components/Button";
import { Panel } from "../../components/Panel";
import type { Bridges } from "../../api/types";
import { ReportMarkdown } from "../sessions/ReportMarkdown";
import type { UsageSessionInput } from "./usageAggregations";
import {
  previousMonthOf,
  readMonthlyReportMarkdown,
  readMonthlyReportStatus,
  recentMonthlyMonths,
  writeMonthlyReport,
  type MonthlyMonthInfo,
  type MonthlyReportStatus
} from "./monthlyReportArchive";
import styles from "./MonthlyReportSection.module.css";

/** 文件大小的展示口径（与本地数据面板一致：B 取整，KB/MB 保留一位小数）。 */
function formatReportSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

type RowFeedback = { kind: "notice" | "error"; text: string };

/**
 * 年报档下方的「月度报告」小节（Issue #512 / #535）。
 *
 * 顶部保留上月归档摘要与手动生成；下方是近 12 个已完成自然月的归档列表，
 * 最近月份在前，可对任意月份补生成 / 重新生成，也可就地只读预览已归档的
 * Markdown。预览不是 fixed 浮层——在列表下方展开，WKWebView 导出长图时不会
 * 消失；内容复用 `ReportMarkdown`（原始 HTML 不解析），界面只显示月份与
 * 文件名，不显示任何本机绝对路径。状态读取与写盘都走 `monthlyReportArchive`
 * 的纯逻辑 / 桥接，不在组件里另算统计口径。
 */
export function MonthlyReportSection({
  bridges,
  inputs,
  now
}: {
  bridges: Bridges;
  inputs: readonly UsageSessionInput[];
  /** 测试注入的「现在」；缺省取挂载时刻。 */
  now?: number;
}) {
  const titleId = useId();
  const previewRegionId = useId();
  const [monthInfo] = useState<MonthlyMonthInfo>(() =>
    previousMonthOf(now ?? Date.now())
  );
  const [months] = useState<MonthlyMonthInfo[]>(() =>
    recentMonthlyMonths(now ?? Date.now())
  );
  const [status, setStatus] = useState<MonthlyReportStatus | null>(null);
  const [rowStatuses, setRowStatuses] = useState<Record<string, MonthlyReportStatus>>({});
  const [listLoading, setListLoading] = useState(true);
  const [busyKeys, setBusyKeys] = useState<Record<string, boolean>>({});
  const busyKeysRef = useRef<Set<string>>(new Set());
  // 手动写盘刷新过的月份：初次列表读取若在写盘之后才返回，不得用旧读数覆盖它。
  const freshKeysRef = useRef<Set<string>>(new Set());
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rowFeedback, setRowFeedback] = useState<Record<string, RowFeedback | undefined>>({});
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const previewKeyRef = useRef<string | null>(null);
  const [previewMarkdown, setPreviewMarkdown] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const previewSeq = useRef(0);
  const previewButtonRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  // 挂载时的状态读取与手动生成可能交错：用序号保证旧读取不会覆盖新状态。
  const readSeq = useRef(0);
  const listSeq = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const seq = readSeq.current + 1;
    readSeq.current = seq;
    void readMonthlyReportStatus(bridges.fs, monthInfo).then((next) => {
      if (!cancelled && readSeq.current === seq) setStatus(next);
    });
    return () => {
      cancelled = true;
    };
  }, [bridges, monthInfo]);

  useEffect(() => {
    let cancelled = false;
    const seq = listSeq.current + 1;
    listSeq.current = seq;
    setListLoading(true);
    void Promise.all(
      months.map((month) => readMonthlyReportStatus(bridges.fs, month))
    ).then((statuses) => {
      if (cancelled || listSeq.current !== seq) return;
      setRowStatuses((prev) => {
        const next = { ...prev };
        for (const item of statuses) {
          if (!freshKeysRef.current.has(item.key)) next[item.key] = item;
        }
        return next;
      });
      setListLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [bridges, months]);

  // 预览展开期间 Esc 关闭并把焦点还给该行的预览按钮；用 window 监听是因为
  // 焦点可能还在行按钮上，尚未进入预览区。
  useEffect(() => {
    if (previewKey === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closePreview(previewKey);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [previewKey]);

  function loadPreview(month: MonthlyMonthInfo) {
    const seq = previewSeq.current + 1;
    previewSeq.current = seq;
    setPreviewLoading(true);
    setPreviewMarkdown(null);
    setPreviewError(null);
    void readMonthlyReportMarkdown(bridges.fs, month).then((result) => {
      if (previewSeq.current !== seq) return;
      setPreviewLoading(false);
      if (result.ok) setPreviewMarkdown(result.markdown);
      else setPreviewError(result.error);
    });
  }

  function openPreview(month: MonthlyMonthInfo) {
    previewKeyRef.current = month.key;
    setPreviewKey(month.key);
    loadPreview(month);
  }

  function closePreview(key: string | null = previewKeyRef.current) {
    previewSeq.current += 1;
    previewKeyRef.current = null;
    setPreviewKey(null);
    setPreviewMarkdown(null);
    setPreviewError(null);
    setPreviewLoading(false);
    if (key) previewButtonRefs.current.get(key)?.focus();
  }

  function togglePreview(month: MonthlyMonthInfo) {
    if (previewKeyRef.current === month.key) closePreview(month.key);
    else openPreview(month);
  }

  function markBusy(key: string, busy: boolean) {
    if (busy) busyKeysRef.current.add(key);
    else busyKeysRef.current.delete(key);
    setBusyKeys((prev) => {
      if (busy) return { ...prev, [key]: true };
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  async function generateMonth(month: MonthlyMonthInfo, scope: "top" | "row") {
    if (busyKeysRef.current.has(month.key)) return;
    markBusy(month.key, true);
    setRowFeedback((prev) => {
      if (prev[month.key] === undefined) return prev;
      const next = { ...prev };
      delete next[month.key];
      return next;
    });
    if (scope === "top") {
      setNotice(null);
      setError(null);
    }
    let seq = 0;
    if (month.key === monthInfo.key) {
      // 任何针对上月的生成尝试都让旧的上月提示 / 错误失效。
      setNotice(null);
      setError(null);
      seq = readSeq.current + 1;
      readSeq.current = seq;
    }
    const result = await writeMonthlyReport(bridges.fs, inputs, month);
    if (!result.ok) {
      markBusy(month.key, false);
      if (scope === "top") {
        setError(result.error);
      } else {
        setRowFeedback((prev) => ({
          ...prev,
          [month.key]: { kind: "error", text: result.error }
        }));
      }
      return;
    }
    const next = await readMonthlyReportStatus(bridges.fs, month);
    freshKeysRef.current.add(month.key);
    setRowStatuses((prev) => ({ ...prev, [month.key]: next }));
    if (month.key === monthInfo.key && readSeq.current === seq) setStatus(next);
    markBusy(month.key, false);
    const detail = next.exists
      ? `${next.fileName}${next.size !== null ? ` · ${formatReportSize(next.size)}` : ""}`
      : `${month.key}.md`;
    const message = `已生成 ${detail}`;
    if (scope === "top") setNotice(message);
    else {
      setRowFeedback((prev) => ({
        ...prev,
        [month.key]: { kind: "notice", text: message }
      }));
    }
    // 预览正停在刚写过的月份：重新读回，避免看到旧内容。
    if (previewKeyRef.current === month.key) loadPreview(month);
  }

  const busy = Boolean(busyKeys[monthInfo.key]);
  const stateText =
    status === null ? "读取中…" : status.exists ? "已归档" : "尚未生成";
  const buttonLabel = busy
    ? "正在生成…"
    : status?.exists
      ? "重新生成"
      : "生成上月报告";

  return (
    <Panel
      title="月度报告"
      ariaLabel="月度报告"
      actions={
        <span className={styles.titleNote} id={titleId}>
          {monthInfo.key}
        </span>
      }
    >
      <div className={styles.section}>
        <div className={styles.row}>
          <p className={styles.state} data-probe="monthly-report-state">
            上月（{monthInfo.key}）· {stateText}
          </p>
          <Button
            type="button"
            variant="secondary"
            data-probe="monthly-report-generate"
            className={styles.button}
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={() => void generateMonth(monthInfo, "top")}
          >
            {buttonLabel}
          </Button>
        </div>
        {status?.exists ? (
          <p className={styles.meta} data-probe="monthly-report-file">
            {status.fileName}
            {status.size !== null ? ` · ${formatReportSize(status.size)}` : ""}
          </p>
        ) : null}
        <p className={styles.note}>
          存档位置在应用数据目录的 <code>reports/monthly/</code>，不联网、不上传、不弹通知；内容复用 Chronicle
          脱敏字段，不含消息正文与绝对路径，也不会删除旧报告。
        </p>
        {notice ? (
          <p
            className={styles.status}
            role="status"
            aria-live="polite"
            data-probe="monthly-report-notice"
          >
            {notice}
          </p>
        ) : null}
        {error ? (
          <p
            className={styles.alert}
            role="alert"
            data-probe="monthly-report-error"
          >
            {error}
          </p>
        ) : null}

        <div className={styles.archive}>
          <div className={styles.archiveHead}>
            <h3 className={styles.archiveTitle}>近 12 个月归档</h3>
            <span className={styles.archiveNote}>最近月份在前 · 只读本机文件</span>
          </div>
          <ul
            className={styles.list}
            data-probe="monthly-report-list"
            aria-label="近 12 个月月度报告"
          >
            {months.map((month) => {
              const rowStatus = rowStatuses[month.key];
              const loadingRow = listLoading && rowStatus === undefined;
              const exists = rowStatus?.exists ?? false;
              const isBusy = Boolean(busyKeys[month.key]);
              const feedback = rowFeedback[month.key];
              const previewOpen = previewKey === month.key;
              return (
                <li
                  key={month.key}
                  className={styles.listRow}
                  data-probe="monthly-report-row"
                  data-month={month.key}
                  data-exists={exists ? "true" : "false"}
                  aria-busy={isBusy || undefined}
                >
                  <div className={styles.rowMain}>
                    <span className={styles.month}>{month.key}</span>
                    <span className={styles.rowState} data-probe="monthly-report-row-state">
                      {loadingRow ? "读取中…" : exists ? "已归档" : "尚未生成"}
                    </span>
                    {exists && rowStatus ? (
                      <span className={styles.rowMeta} data-probe="monthly-report-row-file">
                        {rowStatus.fileName}
                        {rowStatus.size !== null
                          ? `（${formatReportSize(rowStatus.size)}）`
                          : ""}
                      </span>
                    ) : null}
                  </div>
                  {!loadingRow ? (
                    <div className={styles.rowActions}>
                      {exists ? (
                        <>
                          <Button
                            type="button"
                            variant="secondary"
                            data-probe="monthly-report-row-regenerate"
                            className={styles.rowButton}
                            disabled={isBusy}
                            aria-busy={isBusy || undefined}
                            aria-label={`重新生成 ${month.key} 月度报告`}
                            onClick={() => void generateMonth(month, "row")}
                          >
                            {isBusy ? "生成中…" : "重新生成"}
                          </Button>
                          <Button
                            type="button"
                            variant="secondary"
                            data-probe="monthly-report-row-preview"
                            className={styles.rowButton}
                            disabled={isBusy}
                            aria-busy={isBusy || undefined}
                            aria-label={`预览 ${month.key} 月度报告`}
                            aria-expanded={previewOpen}
                            aria-controls={previewOpen ? previewRegionId : undefined}
                            ref={(node) => {
                              if (node) previewButtonRefs.current.set(month.key, node);
                              else previewButtonRefs.current.delete(month.key);
                            }}
                            onClick={() => togglePreview(month)}
                          >
                            {previewOpen ? "收起预览" : "预览"}
                          </Button>
                        </>
                      ) : (
                        <Button
                          type="button"
                          variant="secondary"
                          data-probe="monthly-report-row-generate"
                          className={styles.rowButton}
                          disabled={isBusy}
                          aria-busy={isBusy || undefined}
                          aria-label={`补生成 ${month.key} 月度报告`}
                          onClick={() => void generateMonth(month, "row")}
                        >
                          {isBusy ? "生成中…" : "补生成"}
                        </Button>
                      )}
                    </div>
                  ) : null}
                  {feedback ? (
                    <p
                      className={feedback.kind === "error" ? styles.alert : styles.status}
                      role={feedback.kind === "error" ? "alert" : "status"}
                      aria-live={feedback.kind === "error" ? undefined : "polite"}
                      data-probe={
                        feedback.kind === "error"
                          ? "monthly-report-row-error"
                          : "monthly-report-row-notice"
                      }
                    >
                      {feedback.text}
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>

        {previewKey ? (
          <section
            id={previewRegionId}
            className={styles.preview}
            data-probe="monthly-report-preview"
            role="region"
            aria-label={`月度报告预览 · ${previewKey}`}
          >
            <div className={styles.previewHead}>
              <h3 className={styles.previewTitle}>月度报告预览 · {previewKey}</h3>
              <Button
                type="button"
                variant="ghost"
                className={styles.rowButton}
                aria-label="关闭月度报告预览"
                onClick={() => closePreview(previewKey)}
              >
                关闭
              </Button>
            </div>
            {previewLoading ? (
              <p className={styles.previewNote} role="status" aria-live="polite">
                读取中…
              </p>
            ) : null}
            {previewError ? (
              <p
                className={styles.alert}
                role="alert"
                data-probe="monthly-report-preview-error"
              >
                {previewError}
              </p>
            ) : null}
            {previewMarkdown !== null && !previewLoading ? (
              <ReportMarkdown text={previewMarkdown} />
            ) : null}
          </section>
        ) : null}
      </div>
    </Panel>
  );
}
