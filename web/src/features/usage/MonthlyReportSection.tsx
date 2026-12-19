import { useEffect, useId, useRef, useState } from "react";
import { Button } from "../../components/Button";
import { Panel } from "../../components/Panel";
import type { Bridges } from "../../api/types";
import type { UsageSessionInput } from "./usageAggregations";
import {
  previousMonthOf,
  readMonthlyReportStatus,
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

/**
 * 年报档下方的「月度报告」小节（Issue #512）。
 *
 * 显示上月归档状态（已归档 / 尚未生成），并提供手动补生成 / 重新生成。
 * 成功后只在就地 `role="status"` 里给文件名与大小，不显示任何绝对路径；
 * 失败用 `role="alert"` 就地说明。状态读取与写盘都走 `monthlyReportArchive`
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
  const [monthInfo] = useState<MonthlyMonthInfo>(() =>
    previousMonthOf(now ?? Date.now())
  );
  const [status, setStatus] = useState<MonthlyReportStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 挂载时的状态读取与手动生成可能交错：用序号保证旧读取不会覆盖新状态。
  const readSeq = useRef(0);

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

  async function generate() {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    setError(null);
    const seq = readSeq.current + 1;
    readSeq.current = seq;
    const result = await writeMonthlyReport(bridges.fs, inputs, monthInfo);
    if (!result.ok) {
      setBusy(false);
      setError(result.error);
      return;
    }
    const next = await readMonthlyReportStatus(bridges.fs, monthInfo);
    if (readSeq.current === seq) setStatus(next);
    setBusy(false);
    const detail = next.exists
      ? `${next.fileName}${next.size !== null ? ` · ${formatReportSize(next.size)}` : ""}`
      : `${monthInfo.key}.md`;
    setNotice(`已生成 ${detail}`);
  }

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
            onClick={() => void generate()}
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
      </div>
    </Panel>
  );
}
