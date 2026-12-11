import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Button, IconButton } from "../../components/Button";
import { TextInput } from "../../components/TextInput";
import {
  MAX_LENS_NAME_LENGTH,
  MAX_LENS_VIEWS,
  USAGE_SECTIONS,
  applyLensStore,
  createLensView,
  deleteLensView,
  getLensStore,
  setActiveLens,
  updateLensView,
  useUsageLens,
  type LensView
} from "./usageLens";
import styles from "./UsageLensBar.module.css";

/**
 * 用量档顶部的「视角」工具条（Issue #481）。
 *
 * 常态是一条安静的行：一枚「视角」按钮 + 当前视角名（若有）+「退出视角」。
 * 点开后是**行内**展开的编辑区——不用 `position: fixed` 浮层：WKWebView 的
 * PDF 导出不画 fixed 元素（真机门禁靠它取图），也避免再引入一层 z-index。
 *
 * 展开状态由页面持有（`editing` / `onEditingChange`），因为空视角的空态也要
 * 能把这里打开；组件自己仍然负责草稿、校验与焦点。
 */

type Message = { tone: "ok" | "error"; text: string };

const TOGGLE_PROBE = "usage-lens-toggle";

function allSectionIds(): Set<string> {
  return new Set(USAGE_SECTIONS.map((section) => section.id));
}

export function UsageLensBar({
  editing,
  onEditingChange
}: {
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
}) {
  const store = useUsageLens();
  const activeView = store.views.find((view) => view.id === store.activeId) ?? null;
  const [draftName, setDraftName] = useState("");
  const [draftSections, setDraftSections] = useState<Set<string>>(allSectionIds);
  const [message, setMessage] = useState<Message | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);

  function focusToggle() {
    barRef.current
      ?.querySelector<HTMLButtonElement>(`[data-probe="${TOGGLE_PROBE}"]`)
      ?.focus();
  }

  /**
   * 每次展开都从「当前视角」重新起稿：
   * - 有激活视角 → 名称与勾选都填它（「更新当前视角」的起点）；
   * - 没有视角 → 名称留空、板块全选（从「全部」里划掉不想要的，符合
   *   「页面太长、我只想看几块」的实际动机）。
   *
   * 依赖只写 `editing`：编辑期间保存 / 切换引发的 store 变化不应把用户正在
   * 输入的名字冲掉——那些路径会自己把草稿同步成刚保存的结果。
   */
  useEffect(() => {
    if (!editing) return;
    const current = getLensStore();
    const active = current.views.find((view) => view.id === current.activeId) ?? null;
    setDraftName(active?.name ?? "");
    setDraftSections(active ? new Set(active.sections) : allSectionIds());
    setMessage(null);
    const frame = requestAnimationFrame(() => {
      editorRef.current
        ?.querySelector<HTMLInputElement>('[data-probe="usage-lens-name"]')
        ?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [editing]);

  function closeEditor() {
    onEditingChange(false);
    // 编辑区收起后焦点不能掉回 <body>：Esc 是键盘用户唯一的退出口。
    requestAnimationFrame(focusToggle);
  }

  function handleToggle() {
    if (editing) closeEditor();
    else onEditingChange(true);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    closeEditor();
  }

  function selectView(view: LensView) {
    applyLensStore(setActiveLens(store, view.id));
    setDraftName(view.name);
    setDraftSections(new Set(view.sections));
    setMessage(null);
  }

  function removeView(view: LensView) {
    const next = deleteLensView(store, view.id);
    if (next === store) return;
    applyLensStore(next);
    if (store.activeId === view.id) {
      setDraftName("");
      setDraftSections(allSectionIds());
    }
    setMessage({ tone: "ok", text: `已删除视角「${view.name}」` });
  }

  function exitLens() {
    applyLensStore(setActiveLens(store, null));
    setMessage(null);
  }

  /** 「全部板块」与「退出视角」是同一件事，两处文案按上下文各自说清楚。 */
  function showAllSections() {
    applyLensStore(setActiveLens(store, null));
    setDraftName("");
    setDraftSections(allSectionIds());
    setMessage({ tone: "ok", text: "已退出视角，显示全部板块" });
  }

  function validateName(): string | null {
    const name = draftName.trim();
    if (name.length === 0 || name.length > MAX_LENS_NAME_LENGTH) {
      setMessage({
        tone: "error",
        text: `视角名需要 1–${MAX_LENS_NAME_LENGTH} 个字（首尾空格不算）`
      });
      return null;
    }
    return name;
  }

  function saveAsNew() {
    const name = validateName();
    if (name === null) return;
    if (store.views.length >= MAX_LENS_VIEWS) {
      setMessage({ tone: "error", text: `最多保存 ${MAX_LENS_VIEWS} 个视角` });
      return;
    }
    const next = createLensView(store, { name, sections: [...draftSections] });
    if (next === store) {
      setMessage({ tone: "error", text: "没能保存这个视角，请重试" });
      return;
    }
    applyLensStore(next);
    const created = next.views[next.views.length - 1];
    setDraftName(created.name);
    setDraftSections(new Set(created.sections));
    setMessage({ tone: "ok", text: `已保存视角「${created.name}」` });
  }

  function updateCurrent() {
    if (!activeView) return;
    const name = validateName();
    if (name === null) return;
    const next = updateLensView(store, activeView.id, {
      name,
      sections: [...draftSections]
    });
    if (next === store) {
      setMessage({ tone: "error", text: "没能更新这个视角，请重试" });
      return;
    }
    applyLensStore(next);
    setDraftName(name);
    setMessage({ tone: "ok", text: `已更新视角「${name}」` });
  }

  function toggleSection(id: string) {
    setDraftSections((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <div
      className={styles.bar}
      data-probe="usage-lens-bar"
      ref={barRef}
      role="group"
      aria-label="用量视角"
    >
      <div className={styles.main}>
        <Button
          type="button"
          variant="secondary"
          data-probe={TOGGLE_PROBE}
          aria-expanded={editing}
          aria-controls={editing ? "usage-lens-editor" : undefined}
          title={editing ? "收起视角编辑区" : "勾选板块并保存为一个视角"}
          onClick={handleToggle}
        >
          {editing ? "收起视角" : "视角"}
        </Button>
        {activeView ? (
          <span className={styles.activeName} data-probe="usage-lens-active">
            {activeView.name}
          </span>
        ) : (
          <span className={styles.hint}>全部板块</span>
        )}
        {activeView ? (
          <Button
            type="button"
            variant="ghost"
            data-probe="usage-lens-exit"
            onClick={exitLens}
          >
            退出视角
          </Button>
        ) : null}
      </div>

      {editing ? (
        <div
          className={styles.editor}
          id="usage-lens-editor"
          data-probe="usage-lens-editor"
          role="group"
          aria-label="视角设置"
          ref={editorRef}
          onKeyDown={handleKeyDown}
        >
          <div className={styles.group}>
            <span className={styles.groupLabel}>已保存的视角</span>
            {store.views.length === 0 ? (
              <p className={styles.emptyList}>还没有。勾选板块、起个名字就能存一个。</p>
            ) : (
              <ul className={styles.viewList}>
                {store.views.map((view) => {
                  const isActive = view.id === store.activeId;
                  return (
                    <li
                      key={view.id}
                      className={styles.viewRow}
                      data-active={isActive ? "true" : "false"}
                      data-view-id={view.id}
                    >
                      <Button
                        type="button"
                        variant="ghost"
                        className={styles.viewButton}
                        aria-pressed={isActive}
                        data-probe="usage-lens-view"
                        onClick={() => selectView(view)}
                      >
                        <span className={styles.viewName}>{view.name}</span>
                        <span className={styles.viewCount}>
                          {view.sections.length} 个板块
                        </span>
                      </Button>
                      <IconButton
                        type="button"
                        label={`删除视角「${view.name}」`}
                        data-probe="usage-lens-delete"
                        onClick={() => removeView(view)}
                      >
                        ×
                      </IconButton>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <label className={styles.nameField}>
            <span>视角名称</span>
            <TextInput
              data-probe="usage-lens-name"
              type="text"
              maxLength={MAX_LENS_NAME_LENGTH}
              placeholder="例如「只看成本」"
              value={draftName}
              onChange={(event) => setDraftName(event.target.value)}
            />
          </label>

          <fieldset className={styles.sectionField}>
            <legend className={styles.legend}>显示板块（未勾选的不渲染）</legend>
            <div className={styles.sectionGrid}>
              {USAGE_SECTIONS.map((section) => (
                <label key={section.id} className={styles.sectionItem}>
                  <input
                    type="checkbox"
                    data-probe="usage-lens-section"
                    data-section={section.id}
                    checked={draftSections.has(section.id)}
                    onChange={() => toggleSection(section.id)}
                  />
                  <span>{section.name}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <div className={styles.actions}>
            <Button type="button" variant="primary" data-probe="usage-lens-create" onClick={saveAsNew}>
              保存为新视角
            </Button>
            {activeView ? (
              <Button
                type="button"
                variant="secondary"
                data-probe="usage-lens-update"
                onClick={updateCurrent}
              >
                更新当前视角
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              data-probe="usage-lens-all"
              onClick={showAllSections}
            >
              全部板块
            </Button>
            <span className={styles.actionSpacer} aria-hidden="true" />
            <Button type="button" variant="ghost" onClick={closeEditor}>
              收起
            </Button>
          </div>

          {message ? (
            <p
              className={message.tone === "error" ? styles.error : styles.status}
              role={message.tone === "error" ? "alert" : "status"}
              data-probe="usage-lens-message"
            >
              {message.text}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
