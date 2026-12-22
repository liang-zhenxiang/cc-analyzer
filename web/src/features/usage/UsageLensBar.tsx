import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useBridges } from "../../api/bridges";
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
import {
  mergeUsageLenses,
  readUsageLensesFile,
  writeUsageLensesFile,
  type UsageLensSkippedEntry
} from "./usageLensTransfer";
import styles from "./UsageLensBar.module.css";

/**
 * 用量档的「视角」入口与编辑区（Issue #481）。
 *
 * 拆成两个组件是为了不占首屏：
 * - `UsageLensTrigger` 是页头行内的一枚按钮（有激活视角时旁边显示紧凑的
 *   视角名与「退出视角」），它不新增一行——1440 下页头必须保持单行，
 *   这是项目从 v0.13 起守的首屏不变量；
 * - `UsageLensEditor` 是页头之后、用量档第一个板块之前的行内卡片，页面只在
 *   `editing` 时挂载它，关闭时页面上不留任何占高度的元素。
 *
 * 编辑区不用 `position: fixed` 浮层：WKWebView 的 PDF 导出不画 fixed 元素
 * （真机门禁靠它取图），也避免再引入一层 z-index。
 */

type Message = { tone: "ok" | "error"; text: string };

const TOGGLE_PROBE = "usage-lens-toggle";

function allSectionIds(): Set<string> {
  return new Set(USAGE_SECTIONS.map((section) => section.id));
}

function activeViewOf(store: ReturnType<typeof useUsageLens>): LensView | null {
  return store.views.find((view) => view.id === store.activeId) ?? null;
}

/** 页头行内的入口：一枚「视角」按钮 + 当前视角名 + 退出。 */
export function UsageLensTrigger({
  editing,
  onEditingChange
}: {
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
}) {
  const store = useUsageLens();
  const activeView = activeViewOf(store);

  return (
    <div className={styles.trigger} data-probe="usage-lens-trigger">
      <Button
        type="button"
        variant="secondary"
        className={styles.triggerButton}
        data-probe={TOGGLE_PROBE}
        aria-expanded={editing}
        aria-controls={editing ? "usage-lens-editor" : undefined}
        title={editing ? "收起视角编辑区" : "勾选板块并保存为一个视角"}
        onClick={() => onEditingChange(!editing)}
      >
        {editing ? "收起视角" : "视角"}
      </Button>
      {activeView ? (
        <>
          <span
            className={styles.activeName}
            data-probe="usage-lens-active"
            title={activeView.name}
          >
            {activeView.name}
          </span>
          <Button
            type="button"
            variant="ghost"
            className={styles.triggerExit}
            data-probe="usage-lens-exit"
            onClick={() => applyLensStore(setActiveLens(store, null))}
          >
            退出视角
          </Button>
        </>
      ) : null}
    </div>
  );
}

/** 按需展开的编辑区。只在页面决定 `editing` 时挂载。 */
export function UsageLensEditor({ onClose }: { onClose: () => void }) {
  const bridges = useBridges();
  const store = useUsageLens();
  const activeView = activeViewOf(store);
  const [draftName, setDraftName] = useState("");
  const [draftSections, setDraftSections] = useState<Set<string>>(allSectionIds);
  const [message, setMessage] = useState<Message | null>(null);
  const [transferBusy, setTransferBusy] = useState<"export" | "import" | null>(null);
  const [transferNotice, setTransferNotice] = useState<string | null>(null);
  const [transferError, setTransferError] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<{
    added: number;
    existing: number;
    skipped: number;
    overflow: number;
    skippedEntries: UsageLensSkippedEntry[];
  } | null>(null);
  const editorRef = useRef<HTMLDivElement>(null);

  function clearTransferFeedback() {
    setTransferNotice(null);
    setTransferError(null);
    setImportResult(null);
  }

  /**
   * 挂载即起稿：
   * - 有激活视角 → 名称与勾选都填它（「更新当前视角」的起点）；
   * - 没有视角 → 名称留空、板块全选（从「全部」里划掉不想要的，符合
   *   「页面太长、我只想看几块」的实际动机）。
   *
   * 只跑一次：编辑期间保存 / 切换引发的 store 变化不应把用户正在输入的
   * 名字冲掉——那些路径会自己把草稿同步成刚保存的结果。
   */
  useEffect(() => {
    const current = getLensStore();
    const active = activeViewOf(current);
    setDraftName(active?.name ?? "");
    setDraftSections(active ? new Set(active.sections) : allSectionIds());
    setMessage(null);
    setTransferNotice(null);
    setTransferError(null);
    setImportResult(null);
    const frame = requestAnimationFrame(() => {
      editorRef.current
        ?.querySelector<HTMLInputElement>('[data-probe="usage-lens-name"]')
        ?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  function closeEditor() {
    onClose();
    // 编辑区收起后焦点不能掉回 <body>：Esc 是键盘用户唯一的退出口。
    requestAnimationFrame(() => {
      document.querySelector<HTMLButtonElement>(`[data-probe="${TOGGLE_PROBE}"]`)?.focus();
    });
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
    clearTransferFeedback();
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
    clearTransferFeedback();
  }

  /** 「全部板块」与页头的「退出视角」是同一件事，两处文案按上下文各自说清楚。 */
  function showAllSections() {
    applyLensStore(setActiveLens(store, null));
    setDraftName("");
    setDraftSections(allSectionIds());
    setMessage({ tone: "ok", text: "已退出视角，显示全部板块" });
    clearTransferFeedback();
  }

  async function exportLenses() {
    if (transferBusy !== null) return;
    setMessage(null);
    clearTransferFeedback();
    setTransferBusy("export");
    try {
      const result = await writeUsageLensesFile(bridges, getLensStore(), Date.now());
      // 取消系统保存对话框不是失败：不报错、不提示。
      if (result.status === "cancelled") return;
      if (result.status === "error") {
        setTransferError(`导出失败：${result.error}`);
        return;
      }
      setTransferNotice(`已导出 ${result.views} 个视角`);
    } catch {
      // 不把可能含绝对路径的宿主错误原样丢到界面上。
      setTransferError("导出失败：无法写入所选文件，请检查保存位置是否可写。");
    } finally {
      setTransferBusy(null);
    }
  }

  async function importLenses() {
    if (transferBusy !== null) return;
    setMessage(null);
    clearTransferFeedback();
    setTransferBusy("import");
    try {
      const read = await readUsageLensesFile(bridges);
      if (read.status === "cancelled") return;
      if (read.status === "error") {
        setTransferError(`导入失败：${read.error}`);
        return;
      }
      const merged = mergeUsageLenses(getLensStore(), read.views);
      // 只在真有新增时提交：一次 applyLensStore、订阅者只收到一次通知，
      // activeId 保持原样（导入不会替用户切换当前视角）。
      if (merged.added > 0) applyLensStore(merged.store);
      const skippedEntries = [...read.skipped];
      if (merged.skipped > 0) {
        skippedEntries.push({
          name: "",
          reason: `另有 ${merged.skipped} 个视角不合法`
        });
      }
      setImportResult({
        added: merged.added,
        existing: merged.existing,
        skipped: read.skipped.length + merged.skipped,
        overflow: merged.overflow,
        skippedEntries
      });
    } catch {
      setTransferError("导入失败：无法读取所选文件。");
    } finally {
      setTransferBusy(null);
    }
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
    clearTransferFeedback();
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
    clearTransferFeedback();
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
                    <span className={styles.viewCount}>{view.sections.length} 个板块</span>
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
        <Button type="button" variant="ghost" data-probe="usage-lens-all" onClick={showAllSections}>
          全部板块
        </Button>
        <span className={styles.actionSpacer} aria-hidden="true" />
        <Button type="button" variant="ghost" onClick={closeEditor}>
          收起
        </Button>
      </div>

      <div className={styles.transferRow} data-probe="usage-lens-transfer">
        <Button
          type="button"
          variant="secondary"
          data-probe="usage-lens-export"
          onClick={() => void exportLenses()}
          disabled={store.views.length === 0 || transferBusy !== null}
          title={store.views.length === 0 ? "还没有保存的视角" : undefined}
          aria-busy={transferBusy === "export" || undefined}
        >
          {transferBusy === "export" ? "正在导出…" : "导出视角…"}
        </Button>
        <Button
          type="button"
          variant="secondary"
          data-probe="usage-lens-import"
          onClick={() => void importLenses()}
          disabled={transferBusy !== null}
          aria-busy={transferBusy === "import" || undefined}
        >
          {transferBusy === "import" ? "正在导入…" : "导入视角…"}
        </Button>
      </div>

      {transferNotice ? (
        <p className={styles.status} role="status" data-probe="usage-lens-transfer-status">
          {transferNotice}
        </p>
      ) : null}

      {importResult ? (
        <div className={styles.transferResult} data-probe="usage-lens-import-result">
          <p className={styles.status} role="status" data-probe="usage-lens-import-readout">
            新增 <span className={styles.number}>{importResult.added}</span> · 已存在{" "}
            <span className={styles.number}>{importResult.existing}</span> · 跳过{" "}
            <span className={styles.number}>{importResult.skipped}</span>
          </p>
          {importResult.overflow > 0 ? (
            <p className={styles.hint} data-probe="usage-lens-import-overflow">
              已达 {MAX_LENS_VIEWS} 个上限，另有 {importResult.overflow} 个未导入
            </p>
          ) : null}
          {importResult.skipped > 0 ? (
            <details className={styles.transferDetails} data-probe="usage-lens-import-skipped">
              <summary>查看跳过原因（{importResult.skipped}）</summary>
              <ul className={styles.transferSkippedList}>
                {importResult.skippedEntries.slice(0, 5).map((entry, index) => (
                  <li key={`${entry.name}-${index}`}>
                    <span className={styles.transferSkippedName}>
                      {entry.name || "（无名称）"}
                    </span>
                    ：{entry.reason}
                  </li>
                ))}
              </ul>
              {importResult.skippedEntries.length > 5 ? (
                <p className={styles.hint}>
                  另有 {importResult.skippedEntries.length - 5} 条未列出。
                </p>
              ) : null}
            </details>
          ) : null}
        </div>
      ) : null}

      {transferError ? (
        <p className={styles.error} role="alert" data-probe="usage-lens-transfer-error">
          {transferError}
        </p>
      ) : null}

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
  );
}
