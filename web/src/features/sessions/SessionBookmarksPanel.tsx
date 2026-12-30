import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button, IconButton } from "../../components/Button";
import { Icon } from "../../components/Icon";
import { formatDateTime, formatShortStamp } from "../../lib/format";
import { recordLogDisplay } from "./logRows";
import type { SessionRecord } from "./types";
import {
  BOOKMARK_LABEL_MAX_LENGTH,
  removeSessionBookmark,
  updateSessionBookmarkLabel,
  useSessionBookmarkList,
  validateBookmarkLabel
} from "./sessionBookmarks";
import styles from "./SessionBookmarksPanel.module.css";

/**
 * 会话书签面板（Issue #561）。
 *
 * 入口在 SessionHeader 的动作行；面板本身**绝对定位**在会话头下方，盖住工作区，
 * 常态不占页面流任何高度——会话日志表与上下文视图的高度预算保持原样。
 *
 * 每条书签展示「时间 · 类型徽章 · 动作 · 摘要」（摘要与日志表同口径，见
 * `recordLogDisplay`）与可选标签。点整条主按钮跳到日志视图并定位选中该记录；
 * 「编辑标签」行内展开输入框（Enter / 保存提交、Esc 取消，超 24 字就地报错）；
 * 「删除」立即移除（不二次确认，按钮带明确 `aria-label`）。
 * 记录在 parsed.records（或压缩边界）里已找不到时如实显示「记录已不存在」，
 * 不可点击跳转，但仍可编辑标签 / 删除。
 *
 * Esc（编辑标签时先取消编辑，再按一次关闭面板）/ 点击外部 / 关闭按钮收起；
 * 焦点由父级还给头部触发按钮。
 */
export function SessionBookmarksPanel({
  path,
  resolveRecord,
  onJump,
  onClose,
  returnFocusTo
}: {
  path: string;
  /** 把 recordId 解析回当前会话里的记录；找不到返回 undefined。 */
  resolveRecord: (recordId: string) => SessionRecord | undefined;
  /** 跳到日志视图并定位选中该记录（页面负责切视图 / 高亮 / 选中）。 */
  onJump: (recordId: string) => void;
  onClose: () => void;
  /** 触发按钮；点击它不算「点击外部」，让按钮自己切换开关。 */
  returnFocusTo?: HTMLElement | null;
}) {
  const bookmarks = useSessionBookmarkList(path);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const editButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const lastEditingIdRef = useRef<string | null>(null);
  const wasEditingRef = useRef(false);

  const draftLength = draft.trim().length;

  // 打开时把焦点收进面板（屏幕阅读器读到 dialog 名称）；关闭由父级还回触发按钮。
  useEffect(() => {
    panelRef.current?.focus();
  }, []);

  // 切换会话时丢弃编辑态（面板通常也会随父级关闭，这里兜底）。
  useEffect(() => {
    setEditingId(null);
    setDraft("");
    setError(null);
  }, [path]);

  useEffect(() => {
    if (editingId !== null) {
      wasEditingRef.current = true;
      inputRef.current?.focus();
      return;
    }
    if (wasEditingRef.current) {
      wasEditingRef.current = false;
      const previousId = lastEditingIdRef.current;
      lastEditingIdRef.current = null;
      if (previousId !== null) editButtonRefs.current.get(previousId)?.focus();
    }
  }, [editingId]);

  function startEdit(recordId: string, label: string) {
    lastEditingIdRef.current = recordId;
    setEditingId(recordId);
    setDraft(label);
    setError(null);
  }

  function cancelEdit() {
    setError(null);
    setDraft("");
    setEditingId(null);
  }

  function handleSaveLabel(event?: FormEvent) {
    event?.preventDefault();
    if (editingId === null) return;
    const validation = validateBookmarkLabel(draft);
    if (!validation.ok) {
      setError(validation.error);
      return;
    }
    updateSessionBookmarkLabel(path, editingId, validation.label);
    setError(null);
    setDraft("");
    setEditingId(null);
  }

  function handleRemove(recordId: string) {
    removeSessionBookmark(path, recordId);
    if (editingId === recordId) {
      setEditingId(null);
      setDraft("");
      setError(null);
    }
  }

  // Esc：编辑标签时先取消编辑（不收起面板）；否则收起整个面板。
  useEffect(() => {
    function onKey(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (editingId !== null) {
        cancelEdit();
        return;
      }
      onClose();
    }
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [editingId, onClose]);

  // 点击面板外部收起；触发按钮自己的点击交给按钮切换，不在这里抢着关。
  useEffect(() => {
    function onPointerDown(event: MouseEvent) {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target)) return;
      if (returnFocusTo && returnFocusTo.contains(target)) return;
      onClose();
    }
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [onClose, returnFocusTo]);

  return (
    <section
      ref={panelRef}
      className={styles.panel}
      role="dialog"
      aria-labelledby="session-bookmarks-panel-title"
      data-probe="session-bookmarks-panel"
      tabIndex={-1}
    >
      <header className={styles.header}>
        <h2 id="session-bookmarks-panel-title" className={styles.title}>
          会话书签
        </h2>
        <IconButton label="关闭会话书签" onClick={onClose}>
          <Icon name="close" size={16} />
        </IconButton>
      </header>

      <div className={styles.body}>
        {bookmarks.length === 0 ? (
          <p className={styles.empty} data-probe="session-bookmarks-empty">
            还没有书签：选中任意记录后在右侧详情里点「加书签」
          </p>
        ) : (
          <ul className={styles.list}>
            {bookmarks.map((bookmark) => {
              const record = resolveRecord(bookmark.recordId);
              const display = record ? recordLogDisplay(record) : null;
              const summary = display?.summary ?? "";
              const action = display?.action ?? "";
              const contextLabel = summary || action || bookmark.recordId;
              const editing = editingId === bookmark.recordId;
              return (
                <li
                  key={bookmark.recordId}
                  className={styles.item}
                  data-probe="bookmark-item"
                  data-missing={record ? undefined : "true"}
                >
                  <div className={styles.itemRow}>
                    {record && display ? (
                      <button
                        type="button"
                        className={styles.jump}
                        data-probe="bookmark-jump"
                        aria-label={`定位到记录：${contextLabel}`}
                        title={summary ? `${action} · ${summary}` : action}
                        onClick={() => onJump(bookmark.recordId)}
                      >
                        <span className={styles.meta}>
                          <time
                            className={styles.time}
                            dateTime={new Date(record.timestamp).toISOString()}
                            title={formatDateTime(record.timestamp)}
                          >
                            {formatShortStamp(record.timestamp)}
                          </time>
                          <span className={styles.kind}>{display.kindLabel}</span>
                          {action ? <span className={styles.action}>{action}</span> : null}
                        </span>
                        <span className={styles.summary}>{summary || "（无摘要）"}</span>
                        {bookmark.label ? (
                          <span className={styles.labelChip} data-probe="bookmark-label">
                            {`标签：${bookmark.label}`}
                          </span>
                        ) : null}
                      </button>
                    ) : (
                      <div className={styles.missing} data-probe="bookmark-missing">
                        <span className={styles.missingTitle}>记录已不存在</span>
                        <code className={styles.missingId} title={bookmark.recordId}>
                          {bookmark.recordId}
                        </code>
                        {bookmark.label ? (
                          <span className={styles.labelChip} data-probe="bookmark-label">
                            {`标签：${bookmark.label}`}
                          </span>
                        ) : null}
                      </div>
                    )}
                    <div className={styles.itemActions}>
                      <Button
                        ref={(element) => {
                          if (element) editButtonRefs.current.set(bookmark.recordId, element);
                          else editButtonRefs.current.delete(bookmark.recordId);
                        }}
                        type="button"
                        variant="ghost"
                        className={styles.smallAction}
                        data-probe="bookmark-edit-label"
                        aria-label={`编辑标签：${contextLabel}`}
                        title="编辑这条书签的标签"
                        onClick={() => startEdit(bookmark.recordId, bookmark.label)}
                      >
                        编辑标签
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        className={styles.smallAction}
                        data-probe="bookmark-remove"
                        aria-label={`删除书签：${contextLabel}`}
                        title="删除这条书签"
                        onClick={() => handleRemove(bookmark.recordId)}
                      >
                        删除
                      </Button>
                    </div>
                  </div>

                  {editing ? (
                    <form
                      className={styles.labelForm}
                      aria-label="编辑书签标签"
                      data-probe="bookmark-label-form"
                      onSubmit={handleSaveLabel}
                    >
                      <div className={styles.labelField}>
                        <input
                          ref={inputRef}
                          className={styles.labelInput}
                          aria-label="书签标签"
                          data-probe="bookmark-label-input"
                          value={draft}
                          placeholder={`标签（最多 ${BOOKMARK_LABEL_MAX_LENGTH} 字）`}
                          onChange={(event) => {
                            setDraft(event.target.value);
                            setError(null);
                          }}
                        />
                        <span
                          className={
                            draftLength > BOOKMARK_LABEL_MAX_LENGTH
                              ? styles.counterOver
                              : styles.counter
                          }
                          data-probe="bookmark-label-counter"
                        >
                          {draftLength}/{BOOKMARK_LABEL_MAX_LENGTH}
                        </span>
                      </div>
                      {error ? (
                        <div
                          className={styles.error}
                          role="alert"
                          data-probe="bookmark-label-error"
                        >
                          {error}
                        </div>
                      ) : null}
                      <div className={styles.formActions}>
                        <Button
                          type="submit"
                          variant="primary"
                          className={styles.smallAction}
                          data-probe="bookmark-label-save"
                        >
                          保存
                        </Button>
                        <Button
                          type="button"
                          variant="secondary"
                          className={styles.smallAction}
                          data-probe="bookmark-label-cancel"
                          onClick={cancelEdit}
                        >
                          取消
                        </Button>
                      </div>
                    </form>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
