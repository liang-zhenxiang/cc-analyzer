import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent
} from "react";
import { Button, IconButton } from "../../components/Button";
import { Icon } from "../../components/Icon";
import {
  SESSION_NOTE_MAX_LENGTH,
  SESSION_TAG_MAX_COUNT,
  SESSION_TAG_MAX_LENGTH,
  clearSessionNote,
  setSessionNote,
  useSessionNote,
  validateSessionNoteInput
} from "./sessionNotes";
import styles from "./SessionNotesPanel.module.css";

/**
 * 会话备注与标签面板（Issue #514）。
 *
 * 入口在 SessionHeader 的动作行；面板本身**绝对定位**在会话头下方，盖住工作区，
 * 常态不占页面流任何高度——会话日志表与上下文视图的高度预算保持原样。
 * 打开时展示当前备注 / 标签，点「编辑」展开输入区（沿用存储层的校验与键盘操作）。
 * Esc / 点击外部 / 关闭按钮收起，焦点由父级还给头部触发按钮。
 */

function addTagValues(
  base: readonly string[],
  rawValues: readonly string[]
): { tags: string[]; error: string | null } {
  const tags = [...base];
  let error: string | null = null;
  for (const raw of rawValues) {
    const tag = raw.trim();
    if (tag === "") continue;
    if (tag.length > SESSION_TAG_MAX_LENGTH) {
      error = `标签不能超过 ${SESSION_TAG_MAX_LENGTH} 字`;
      continue;
    }
    if (tags.includes(tag)) continue;
    if (tags.length >= SESSION_TAG_MAX_COUNT) {
      error = `最多添加 ${SESSION_TAG_MAX_COUNT} 个标签`;
      break;
    }
    tags.push(tag);
  }
  return { tags, error };
}

export function SessionNotesPanel({
  path,
  onClose,
  returnFocusTo
}: {
  path: string;
  onClose: () => void;
  /** 触发按钮；点击它不算「点击外部」，让按钮自己切换开关。 */
  returnFocusTo?: HTMLElement | null;
}) {
  const stored = useSessionNote(path);
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const wasEditingRef = useRef(false);

  const storedNote = stored?.note ?? "";
  const storedTags = stored?.tags ?? [];
  const hasContent = storedNote !== "" || storedTags.length > 0;
  const noteLength = note.trim().length;

  // 打开时把焦点收进面板（屏幕阅读器读到 dialog 名称）；关闭由父级还回触发按钮。
  useEffect(() => {
    panelRef.current?.focus();
  }, []);

  // 切换会话时丢弃编辑态（面板通常也会随父级关闭，这里兜底）。
  useEffect(() => {
    setEditing(false);
    setNote("");
    setTags([]);
    setTagInput("");
    setError(null);
  }, [path]);

  useEffect(() => {
    if (editing) {
      wasEditingRef.current = true;
      noteRef.current?.focus();
      return;
    }
    if (wasEditingRef.current) {
      wasEditingRef.current = false;
      editButtonRef.current?.focus();
    }
  }, [editing]);

  // Esc 收起整个面板（编辑中的草稿一并丢弃）。
  useEffect(() => {
    function onKey(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onClose]);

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

  function startEdit() {
    setNote(storedNote);
    setTags([...storedTags]);
    setTagInput("");
    setError(null);
    setEditing(true);
  }

  function cancelEdit() {
    setError(null);
    setEditing(false);
  }

  function handleTagChange(value: string) {
    if (!/[,，]/.test(value)) {
      setTagInput(value);
      return;
    }
    // 逗号（半角 / 全角）即提交：把逗号前的内容转成 chip，保留末尾未输完的一段。
    const parts = value.split(/[,，]/);
    const trailing = parts.pop() ?? "";
    const result = addTagValues(tags, parts);
    setTags(result.tags);
    setTagInput(trailing);
    setError(result.error);
  }

  function commitTagInput() {
    const raw = tagInput.trim();
    if (raw === "") return true;
    const result = addTagValues(tags, [raw]);
    if (result.error) {
      setError(result.error);
      return false;
    }
    setTags(result.tags);
    setTagInput("");
    setError(null);
    return true;
  }

  function removeTag(tag: string) {
    setTags((current) => current.filter((item) => item !== tag));
    setError(null);
  }

  function handleTagKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      // 回车只添加标签，不提交整张表单。
      event.preventDefault();
      commitTagInput();
      return;
    }
    if (event.key === "Backspace" && tagInput === "" && tags.length > 0) {
      event.preventDefault();
      setTags((current) => current.slice(0, -1));
      setError(null);
    }
  }

  function handleSave(event?: FormEvent) {
    event?.preventDefault();
    const pending = tagInput.trim();
    const merged = addTagValues(tags, pending === "" ? [] : [pending]);
    if (merged.error) {
      setError(merged.error);
      return;
    }
    const validated = validateSessionNoteInput({ note, tags: merged.tags });
    if (!validated.ok) {
      setError(validated.errors.join("；"));
      return;
    }
    if (validated.note === "" && validated.tags.length === 0) {
      clearSessionNote(path);
    } else {
      setSessionNote(path, { note: validated.note, tags: validated.tags });
    }
    setTags(merged.tags);
    setTagInput("");
    setError(null);
    setEditing(false);
  }

  function handleClear() {
    clearSessionNote(path);
    setNote("");
    setTags([]);
    setTagInput("");
    setError(null);
    setEditing(false);
  }

  return (
    <section
      ref={panelRef}
      className={styles.panel}
      role="dialog"
      aria-labelledby="session-notes-panel-title"
      data-probe="session-notes"
      tabIndex={-1}
    >
      <header className={styles.header}>
        <h2 id="session-notes-panel-title" className={styles.title}>
          备注与标签
        </h2>
        <IconButton label="关闭备注与标签" onClick={onClose}>
          <Icon name="close" size={16} />
        </IconButton>
      </header>

      <div className={styles.body}>
        {!editing ? (
          <>
            {hasContent ? (
              <div className={styles.view}>
                {storedTags.length > 0 ? (
                  <div className={styles.tags} title={storedTags.join("、")}>
                    {storedTags.map((tag) => (
                      <span key={tag} className={styles.tag}>
                        {tag}
                      </span>
                    ))}
                  </div>
                ) : null}
                {storedNote !== "" ? (
                  <p className={styles.noteText} data-probe="session-notes-preview">
                    {storedNote}
                  </p>
                ) : null}
              </div>
            ) : (
              <p className={styles.empty}>暂无备注与标签</p>
            )}
            <div className={styles.actions}>
              <Button
                ref={editButtonRef}
                type="button"
                variant="secondary"
                className={styles.action}
                data-probe="session-notes-edit-trigger"
                title="编辑本会话的备注与标签"
                onClick={startEdit}
              >
                编辑
              </Button>
              {hasContent ? (
                <Button
                  type="button"
                  variant="ghost"
                  className={styles.action}
                  data-probe="session-notes-clear"
                  title="清除本会话的备注与标签"
                  onClick={handleClear}
                >
                  清除
                </Button>
              ) : null}
            </div>
          </>
        ) : (
          <form
            className={styles.editor}
            aria-label="编辑备注与标签"
            data-probe="session-notes-editor"
            onSubmit={handleSave}
          >
            <label className={styles.field}>
              <span className={styles.label}>备注</span>
              <textarea
                ref={noteRef}
                className={styles.noteInput}
                aria-label="备注"
                value={note}
                rows={4}
                placeholder={`写点备注…（最多 ${SESSION_NOTE_MAX_LENGTH} 字）`}
                onChange={(event) => setNote(event.target.value)}
              />
            </label>
            <span
              className={noteLength > SESSION_NOTE_MAX_LENGTH ? styles.counterOver : styles.counter}
              data-probe="session-notes-counter"
            >
              {noteLength}/{SESSION_NOTE_MAX_LENGTH}
            </span>
            <div className={styles.field}>
              <span className={styles.label}>标签</span>
              <div className={styles.tagEditor}>
                {tags.map((tag) => (
                  <span key={tag} className={styles.chip}>
                    <span>{tag}</span>
                    <button
                      type="button"
                      className={styles.chipRemove}
                      aria-label={`移除标签 ${tag}`}
                      title={`移除标签 ${tag}`}
                      onClick={() => removeTag(tag)}
                    >
                      ×
                    </button>
                  </span>
                ))}
                <input
                  className={styles.tagInput}
                  aria-label="添加标签"
                  value={tagInput}
                  placeholder={
                    tags.length >= SESSION_TAG_MAX_COUNT
                      ? `最多 ${SESSION_TAG_MAX_COUNT} 个标签`
                      : "回车或逗号添加标签…"
                  }
                  onChange={(event) => handleTagChange(event.target.value)}
                  onKeyDown={handleTagKeyDown}
                />
              </div>
              <span className={styles.hint}>
                {`单个标签 ≤ ${SESSION_TAG_MAX_LENGTH} 字，最多 ${SESSION_TAG_MAX_COUNT} 个（${tags.length}/${SESSION_TAG_MAX_COUNT}）`}
              </span>
            </div>
            {error ? (
              <div className={styles.error} role="alert" data-probe="session-notes-error">
                {error}
              </div>
            ) : null}
            <div className={styles.actions}>
              <Button
                type="button"
                variant="primary"
                className={styles.action}
                data-probe="session-notes-save"
                onClick={() => handleSave()}
              >
                保存
              </Button>
              <Button
                type="button"
                variant="secondary"
                className={styles.action}
                data-probe="session-notes-cancel"
                onClick={cancelEdit}
              >
                取消
              </Button>
              {hasContent ? (
                <Button
                  type="button"
                  variant="ghost"
                  className={styles.action}
                  data-probe="session-notes-clear-editor"
                  title="清除本会话的备注与标签"
                  onClick={handleClear}
                >
                  清除
                </Button>
              ) : null}
            </div>
          </form>
        )}
      </div>
    </section>
  );
}
