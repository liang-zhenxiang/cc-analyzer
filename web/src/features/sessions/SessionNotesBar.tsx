import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Button } from "../../components/Button";
import {
  SESSION_NOTE_MAX_LENGTH,
  SESSION_TAG_MAX_COUNT,
  SESSION_TAG_MAX_LENGTH,
  clearSessionNote,
  setSessionNote,
  useSessionNote,
  validateSessionNoteInput
} from "./sessionNotes";
import styles from "./SessionNotesBar.module.css";

/**
 * 会话分析页头部下方的一条「备注与标签」区（Issue #514）。
 *
 * 默认收起成一行：已有标签以中性 chip 展示，备注压成单行省略（全文在 title）。
 * 点「编辑」才展开输入区——安静、不抢首屏，也不改动 SessionHeader 的既有断言。
 * 上限与存储层的校验同源（`sessionNotes.ts`），这里只负责可读错误与键盘操作。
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

export function SessionNotesBar({ path }: { path: string }) {
  const stored = useSessionNote(path);
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const wasEditingRef = useRef(false);

  const storedNote = stored?.note ?? "";
  const storedTags = stored?.tags ?? [];
  const hasContent = storedNote !== "" || storedTags.length > 0;
  const noteLength = note.trim().length;

  // 切换会话时收起编辑态并丢弃草稿，避免把 A 会话的草稿带到 B。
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

  function handleTagKeyDown(event: KeyboardEvent<HTMLInputElement>) {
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

  if (!editing) {
    const notePreview = storedNote.replace(/\s+/g, " ").trim();
    return (
      <section className={styles.bar} aria-label="会话备注与标签" data-probe="session-notes">
        <span className={styles.label}>备注与标签</span>
        {hasContent ? (
          <span className={styles.summary}>
            {storedTags.length > 0 ? (
              <span className={styles.tags} title={storedTags.join("、")}>
                {storedTags.map((tag) => (
                  <span key={tag} className={styles.tag}>
                    {tag}
                  </span>
                ))}
              </span>
            ) : null}
            {notePreview !== "" ? (
              <span className={styles.noteText} title={storedNote} data-probe="session-notes-preview">
                {notePreview}
              </span>
            ) : null}
          </span>
        ) : (
          <span className={styles.empty}>暂无备注与标签</span>
        )}
        <span className={styles.actions}>
          <Button
            ref={editButtonRef}
            type="button"
            variant="ghost"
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
        </span>
      </section>
    );
  }

  return (
    <form
      className={`${styles.bar} ${styles.editing}`}
      aria-label="编辑备注与标签"
      data-probe="session-notes-editor"
      onSubmit={handleSave}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          cancelEdit();
        }
      }}
    >
      <div className={styles.fields}>
        <label className={styles.field}>
          <span className={styles.label}>备注</span>
          <textarea
            ref={noteRef}
            className={styles.noteInput}
            aria-label="备注"
            value={note}
            rows={3}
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
  );
}
