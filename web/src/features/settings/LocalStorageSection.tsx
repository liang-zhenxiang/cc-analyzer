import { useEffect, useId, useRef, useState } from "react";
import { Button } from "../../components/Button";
import { formatBytes } from "./localData";
import {
  collectLocalStorageUsage,
  resetLocalStorageEntry,
  type LocalStorageLike,
  type LocalStorageUsage,
  type LocalStorageUsageEntry
} from "./localStorageOverview";
import styles from "./LocalStorageSection.module.css";

/**
 * 设置 →「数据与阈值」→ 本机存储（Issue #563）。
 *
 * 只列出 `cca-*` 前缀的本机设置与内容，按分类分组显示名称、用途与占用；
 * 只显示名称与占用，**绝不显示存储内容**，也不涉及原始日志与本地归档。
 *
 * 重置语义：点「重置」先进入行内二次确认，确认后只删除这一项（prefix 项删除
 * 所有匹配键），然后整页刷新让各模块重新读取默认值；`reload` 可注入，单测用
 * mock 验证而不真的刷新页面。
 */
type ScanState = { usage: LocalStorageUsage | null; error: string | null };

function resolveStorage(provided?: LocalStorageLike | null): LocalStorageLike | null {
  if (provided !== undefined) return provided;
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function scan(store: LocalStorageLike | null): ScanState {
  if (!store) return { usage: null, error: "无法读取本机存储：本机存储不可用。" };
  try {
    return { usage: collectLocalStorageUsage(store), error: null };
  } catch {
    return { usage: null, error: "无法读取本机存储：读取失败。" };
  }
}

export function LocalStorageSection({
  storage,
  reload = () => window.location.reload()
}: {
  /** 可注入的存储；`undefined` 用 `window.localStorage`，`null` 表示不可用。 */
  storage?: LocalStorageLike | null;
  /** 重置后的刷新动作；单测注入 mock，生产默认整页刷新。 */
  reload?: () => void;
} = {}) {
  const titleId = useId();
  const [state, setState] = useState<ScanState>(() => scan(resolveStorage(storage)));
  const [confirming, setConfirming] = useState<string | null>(null);
  const [resetting, setResetting] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [resetError, setResetError] = useState<string | null>(null);

  const error = state.error ?? resetError;

  function recount() {
    if (resetting !== null) return;
    setConfirming(null);
    setNotice(null);
    setResetError(null);
    setState(scan(resolveStorage(storage)));
  }

  function confirmReset(entry: LocalStorageUsageEntry) {
    if (resetting !== null) return;
    const store = resolveStorage(storage);
    if (!store) {
      setConfirming(null);
      setNotice(null);
      setResetError("重置失败：本机存储不可用。");
      return;
    }
    setResetting(entry.key);
    setNotice(null);
    setResetError(null);
    try {
      resetLocalStorageEntry(entry.key, store);
    } catch {
      setConfirming(null);
      setResetting(null);
      setResetError(`重置「${entry.label}」失败：无法写入本机存储。`);
      return;
    }
    // 先就地重扫，再触发刷新：真实页面马上重载；测试里的 reload 是 mock，
    // 界面也能立即反映「该项已删除」。
    setState(scan(store));
    setConfirming(null);
    setResetting(null);
    setNotice(`已重置「${entry.label}」，正在刷新页面…`);
    try {
      reload();
    } catch {
      // 刷新失败不影响已完成的删除：界面已就地重扫，读数是最新的。
    }
  }

  const usage = state.usage;

  return (
    <section
      className={styles.section}
      aria-labelledby={titleId}
      data-probe="local-storage-section"
    >
      <div className={styles.sectionHead}>
        <h4 id={titleId} className={styles.sectionTitle}>
          本机存储
        </h4>
        <Button
          type="button"
          className={styles.smallButton}
          data-probe="local-storage-recount"
          disabled={resetting !== null}
          onClick={recount}
        >
          重新统计
        </Button>
      </div>
      <p className={styles.note}>
        这里只列出 <code>cca-*</code> 前缀的本机设置与内容，不包含原始日志与本地归档；
        只显示名称与占用，不显示内容。
      </p>
      {usage ? (
        <p className={styles.total} data-probe="local-storage-total">
          共 {usage.itemCount} 项 · {formatBytes(usage.totalBytes)}
        </p>
      ) : null}
      {usage && usage.groups.length > 0
        ? usage.groups.map((group) => (
            <details
              key={group.category}
              className={styles.group}
              data-probe="local-storage-group"
              data-category={group.category}
              open
            >
              <summary className={styles.groupSummary}>
                <span className={styles.groupLabel}>{group.label}</span>
                <span className={styles.groupMeta}>
                  {group.entries.length} 项 · {formatBytes(group.bytes)}
                </span>
              </summary>
              <ul className={styles.list}>
                {group.entries.map((entry) => (
                  <StorageRow
                    key={entry.key}
                    entry={entry}
                    confirming={confirming === entry.key}
                    busy={resetting !== null}
                    resetting={resetting === entry.key}
                    onAsk={() => {
                      setNotice(null);
                      setResetError(null);
                      setConfirming(entry.key);
                    }}
                    onCancel={() => setConfirming(null)}
                    onConfirm={() => confirmReset(entry)}
                  />
                ))}
              </ul>
            </details>
          ))
        : null}
      {usage && usage.itemCount === 0 ? (
        <p className={styles.empty} data-probe="local-storage-empty">
          本机还没有保存任何设置
        </p>
      ) : null}
      {notice ? (
        <p
          className={styles.status}
          role="status"
          aria-live="polite"
          data-probe="local-storage-status"
        >
          {notice}
        </p>
      ) : null}
      {error ? (
        <p className={styles.alert} role="alert" data-probe="local-storage-error">
          {error}
        </p>
      ) : null}
    </section>
  );
}

function StorageRow({
  entry,
  confirming,
  busy,
  resetting,
  onAsk,
  onCancel,
  onConfirm
}: {
  entry: LocalStorageUsageEntry;
  confirming: boolean;
  busy: boolean;
  resetting: boolean;
  onAsk: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const nameId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(confirming);

  // 进入确认时把焦点放到「确认」，取消 / 结束后还给「重置」——与本地数据
  // 小节的键盘语言一致，焦点不会因为按钮被替换而掉回 body。
  useEffect(() => {
    if (confirming) {
      confirmRef.current?.focus();
    } else if (wasConfirming.current) {
      triggerRef.current?.focus();
    }
    wasConfirming.current = confirming;
  }, [confirming]);

  const keyText = entry.kind === "prefix" ? `${entry.key}*` : entry.key;
  const usageText =
    entry.kind === "prefix"
      ? `${entry.matches ?? 0} 条 · ${formatBytes(entry.bytes)}`
      : formatBytes(entry.bytes);

  return (
    <li className={styles.row} data-probe="local-storage-row" data-key={entry.key}>
      <div className={styles.rowMain}>
        <div className={styles.info}>
          <span className={styles.name} id={nameId}>
            {entry.label}
          </span>
          <span className={styles.keyName}>{keyText}</span>
          <span className={styles.description} title={entry.description}>
            {entry.description}
          </span>
        </div>
        <div className={styles.aside}>
          <span className={styles.usage}>{usageText}</span>
          {confirming ? null : (
            <Button
              ref={triggerRef}
              type="button"
              className={styles.smallButton}
              data-probe="local-storage-reset"
              disabled={busy}
              aria-describedby={nameId}
              onClick={onAsk}
            >
              重置
            </Button>
          )}
        </div>
      </div>
      {confirming ? (
        <div
          className={styles.confirmRow}
          role="group"
          aria-label={`确认重置${entry.label}`}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !resetting) {
              event.preventDefault();
              event.stopPropagation();
              onCancel();
            }
          }}
        >
          <span className={styles.confirmText}>
            {entry.kind === "prefix"
              ? "确认重置？ 重置后刷新页面（仅删除这一组匹配键）"
              : "确认重置？ 重置后刷新页面（仅删除这一项）"}
          </span>
          <div className={styles.confirmActions}>
            <Button
              ref={confirmRef}
              type="button"
              variant="danger"
              className={styles.smallButton}
              data-probe="local-storage-confirm"
              disabled={resetting}
              aria-busy={resetting || undefined}
              onClick={onConfirm}
            >
              {resetting ? "重置中…" : "确认"}
            </Button>
            <Button
              type="button"
              className={styles.smallButton}
              data-probe="local-storage-cancel"
              disabled={resetting}
              onClick={onCancel}
            >
              取消
            </Button>
          </div>
        </div>
      ) : null}
    </li>
  );
}
