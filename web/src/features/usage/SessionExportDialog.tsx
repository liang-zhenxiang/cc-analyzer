import { useEffect, useMemo, useRef, useState } from "react";
import { useBridges } from "../../api/bridges";
import { Button, IconButton } from "../../components/Button";
import { Icon } from "../../components/Icon";
import { SegmentedControl, type SegmentedItem } from "../../components/SegmentedControl";
import type { UsageSessionInput } from "./usageAggregations";
import { useSessionNotes } from "../sessions/sessionNotes";
import {
  buildSessionExport,
  sessionExportCsvText,
  sessionExportFileName,
  sessionExportJsonText,
  toNdjson,
  type SessionExportFormat
} from "./sessionExport";
import styles from "./SessionExportDialog.module.css";

const FORMAT_ITEMS: SegmentedItem<SessionExportFormat>[] = [
  { value: "json", label: "JSON" },
  { value: "ndjson", label: "NDJSON" },
  { value: "csv", label: "CSV" }
];

const FORMAT_LABELS: Record<SessionExportFormat, string> = {
  json: "JSON",
  ndjson: "NDJSON",
  csv: "CSV"
};

function focusables(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'
    )
  );
}

/**
 * 会话数据导出浮层（Issue #425）。
 *
 * 纯函数在 `sessionExport.ts`：这里只做三件事——选格式、按保存那一刻重新
 * 构建（`generatedAt` 是点击时刻，不是打开浮层的时刻）、交给既有
 * `dialog.saveText`（`plugin:dialog|save` → `write_text`）。零新增 Tauri
 * 命令、零网络请求。
 *
 * 浮层语言与「数据体检」「对比快照」同一套：居中卡 + Esc 捕获阶段消化 +
 * Tab 回绕 + 关闭后焦点还给入口。
 */
export function SessionExportDialog({
  inputs,
  days,
  onClose,
  onSaved
}: {
  inputs: readonly UsageSessionInput[];
  days: number;
  onClose: () => void;
  onSaved: (format: SessionExportFormat) => void;
}) {
  const bridges = useBridges();
  const panelRef = useRef<HTMLElement>(null);
  const [format, setFormat] = useState<SessionExportFormat>("json");
  // 预览用的时刻：打开浮层那一刻。真正保存时会重新取一次（见 save）。
  const [openedAt] = useState(() => Date.now());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 本机备注与标签（Issue #514）只按会话 path 取文本；浮层打开期间若备注变化，
  // 订阅会让保存时拿到的始终是当前状态。
  const sessionNotes = useSessionNotes();

  const preview = useMemo(
    () => buildSessionExport(inputs, days, openedAt, sessionNotes),
    [inputs, days, openedAt, sessionNotes]
  );

  useEffect(() => {
    const returnTo = document.activeElement as HTMLElement | null;
    panelRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    return () => returnTo?.focus?.();
  }, []);

  // 与其它浮层同一套键盘契约：Esc 捕获阶段消化，Tab 在卡内回绕。
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.stopPropagation();
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const root = panelRef.current;
      if (!root) return;
      const items = focusables(root);
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement as HTMLElement | null;
      const inside = active !== null && items.includes(active);
      if (event.shiftKey) {
        if (!inside || active === first) {
          event.preventDefault();
          last.focus();
        }
      } else if (!inside || active === last) {
        event.preventDefault();
        first.focus();
      }
    }
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  async function save() {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      // 落款时刻 = 点击这一刻；窗口与预览同口径（本地自然日）。
      const generatedAt = Date.now();
      const data = buildSessionExport(inputs, days, generatedAt, sessionNotes);
      const contents =
        format === "json"
          ? sessionExportJsonText(data)
          : format === "ndjson"
            ? toNdjson(data)
            : sessionExportCsvText(data);
      const label = FORMAT_LABELS[format];
      const path = await bridges.dialog.saveText(
        sessionExportFileName(format, generatedAt),
        contents,
        {
          title: `导出会话数据（${label}）`,
          filterName: label,
          extensions: [format]
        }
      );
      // 取消不是失败：留在浮层里，不报错、不提示。
      if (path === null) return;
      onSaved(format);
    } catch (cause) {
      setError(`导出失败：${String(cause)}`);
    } finally {
      setSaving(false);
    }
  }

  const fileName = sessionExportFileName(format, openedAt);

  return (
    <div
      className={styles.backdrop}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-export-title"
        aria-describedby="session-export-summary session-export-privacy"
        className={styles.panel}
        data-probe="session-export-dialog"
      >
        <header className={styles.header}>
          <h2 id="session-export-title">导出会话数据</h2>
          <IconButton label="关闭导出会话数据" onClick={onClose}>
            <Icon name="close" size={16} />
          </IconButton>
        </header>

        <div className={styles.body}>
          <div className={styles.field}>
            <span className={styles.label}>格式</span>
            <SegmentedControl
              items={FORMAT_ITEMS}
              value={format}
              onChange={setFormat}
              ariaLabel="会话数据导出格式"
              variant="equal"
            />
            <span className={styles.hint} data-probe="session-export-format-hint">
              {format === "json"
                ? "一次性结构：schema、version、区间与 sessions 数组。"
                : format === "ndjson"
                  ? "一行一个会话，无表头；可直接交给 jq / awk 流式处理。"
                  : "一行一个会话的扁平表，source 之后是 note 与 tags 两列；可直接用 Excel 打开。"}
            </span>
          </div>

          <div className={styles.summary} role="status" id="session-export-summary">
            <b className={styles.summaryValue}>
              近 {preview.range.days} 天 · {preview.sessions.length} 个会话
            </b>
            <span className={styles.summarySource}>
              区间 {preview.range.start} 至 {preview.range.end}（本地日历日，含首末）
            </span>
          </div>

          <p className={styles.fileName} title={fileName}>
            文件名 <code>{fileName}</code>
          </p>

          <p className={styles.privacy} id="session-export-privacy" data-probe="session-export-privacy">
            不含消息原文、工具输出与文件绝对路径；项目只写目录名；备注与标签只导出文本，不导出会话正文。
            <code>costUsd: null</code> 表示无法定价，不是 0。
          </p>

          {error ? (
            <div role="alert" className={styles.error}>
              {error}
            </div>
          ) : null}
        </div>

        <footer className={styles.footer}>
          <Button type="button" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={saving}
            aria-busy={saving}
            data-probe="session-export-save"
            onClick={() => void save()}
          >
            {saving ? "正在保存…" : "保存…"}
          </Button>
        </footer>
      </section>
    </div>
  );
}
