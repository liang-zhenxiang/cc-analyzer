import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type KeyboardEvent as ReactKeyboardEvent
} from "react";
import { Button } from "../../components/Button";
import { EmptyState } from "../../components/EmptyState";
import { ErrorState } from "../../components/ErrorState";
import { Panel } from "../../components/Panel";
import { Skeleton } from "../../components/Skeleton";
import { TextInput } from "../../components/TextInput";
import {
  formatClock,
  formatDuration,
  formatFullDate,
  formatModelId,
  formatShortStamp,
  formatTokenCount
} from "../../lib/format";
import {
  SESSION_NOTE_MAX_LENGTH,
  SESSION_TAG_MAX_COUNT,
  SESSION_TAG_MAX_LENGTH,
  addSessionTagValues,
  allSessionTags,
  clearSessionNote,
  compactSessionTags,
  sessionNoteHintTitle,
  setSessionNote,
  useSessionNote,
  useSessionNotes,
  validateSessionNoteInput,
  type SessionNote
} from "../sessions/sessionNotes";
import {
  CODEX_SESSIONS_LIMIT,
  CODEX_SESSION_WINDOW_DAYS,
  CODEX_TIMELINE_MAX_EVENTS,
  codexSessionModels,
  codexSessionProjects,
  filterCodexSessions,
  type CodexSessionSummary,
  type CodexSessionTotals
} from "./codexSessions";
import { useCodexSessions } from "./useCodexSessions";
import { axisTicks, formatAxisValue, GridLine, niceAxisMax } from "./charts/chartPrimitives";
import styles from "./CodexSessionsPanel.module.css";

/**
 * Codex 会话只读面板（Issue #489）。
 *
 * 入口挂在「跨来源对比」的 actions 区，只有该面板真的存在 Codex 数据时才
 * 渲染。展开后是同页的全宽面板，不画 `position: fixed` 浮层——macOS 的
 * WKWebView 在 `createPDF` 时不绘制 fixed 元素，截图与归档都会缺一块。
 *
 * 只读：没有打开会话分析、没有导出、没有消息正文——Codex 的解析阶段就只
 * 保留用量记录，这一点必须写在详情里，而不是让用户自己猜。Issue #541 起
 * 可为会话写本机备注与标签（复用 `sessionNotes.ts`，不写回日志）。
 */

const TIMELINE_WIDTH = 720;
const TIMELINE_HEIGHT = 168;
const TIMELINE_LEFT = 48;
const TIMELINE_RIGHT = 12;
const TIMELINE_TOP = 18;
const TIMELINE_BOTTOM = 30;
/** 6px 是数据刻度（柱体最小宽度），不是间距档位。 */
const MIN_BAR_WIDTH = 1.5;
const MAX_BAR_WIDTH = 18;

function fullStamp(ms: number): string {
  return `${formatFullDate(ms)} ${formatClock(ms)}`;
}

function modelsText(models: readonly string[]): string {
  return models.length > 0 ? models.map(formatModelId).join("、") : "未知";
}

function breakdownText(totals: CodexSessionTotals): string {
  return `输入 ${formatTokenCount(totals.input)} · 输出 ${formatTokenCount(
    totals.output
  )} · 缓存写入 ${formatTokenCount(totals.cacheCreation)} · 缓存读取 ${formatTokenCount(
    totals.cacheRead
  )}`;
}

function rowLabelOf(summary: CodexSessionSummary): string {
  return (
    `Codex 会话：${summary.projectLabel}，开始 ${fullStamp(summary.startedAt)}，` +
    `模型 ${modelsText(summary.models)}，${summary.calls} 次调用，` +
    `合计 ${formatTokenCount(summary.totals.total)} token`
  );
}

/** 当前筛选条件的中文摘要（空态描述用）：只列用户选的条件，不含路径。 */
function filterSummaryOf(filter: {
  query: string;
  project: string;
  model: string;
  tag: string;
}): string {
  const parts: string[] = [];
  const query = filter.query.trim();
  if (query !== "") parts.push(`搜索「${query}」`);
  if (filter.project !== "") parts.push(`项目「${filter.project}」`);
  if (filter.model !== "") parts.push(`模型「${filter.model}」`);
  if (filter.tag !== "") parts.push(`标签「${filter.tag}」`);
  return parts.join("、");
}

/**
 * 逐次调用的 token 时间线。
 *
 * 横轴是窗内首末调用时刻；柱高是该次调用的四类 token 合计（共用纵轴，不按
 * 会话内最大值归一化）。模型切换点用竖线 + 圆点标在顶部，完整切换清单在
 * 图下列出——只靠颜色或只靠 tooltip 都不算「标注」。
 *
 * 超长会话只画最近 `CODEX_TIMELINE_MAX_EVENTS` 次调用（按天表仍覆盖全部），
 * 并在图下如实说明截断，不假装画全了。
 */
function TokenTimeline({ summary }: { summary: CodexSessionSummary }) {
  const truncated = summary.events.length > CODEX_TIMELINE_MAX_EVENTS;
  const events = truncated
    ? summary.events.slice(-CODEX_TIMELINE_MAX_EVENTS)
    : summary.events;
  const visibleSwitches = truncated
    ? summary.modelSwitches.filter(
        (entry) => entry.timestamp >= events[0]!.timestamp
      )
    : summary.modelSwitches;

  const maxTokens = niceAxisMax(
    Math.max(0, ...events.map((event) => event.totalTokens))
  );
  const ticks = axisTicks(maxTokens, 3);
  const plotWidth = TIMELINE_WIDTH - TIMELINE_LEFT - TIMELINE_RIGHT;
  const plotHeight = TIMELINE_HEIGHT - TIMELINE_TOP - TIMELINE_BOTTOM;
  const baseline = TIMELINE_TOP + plotHeight;
  const span = Math.max(1, summary.endedAt - summary.startedAt);
  const xOf = (timestamp: number) =>
    TIMELINE_LEFT + ((timestamp - summary.startedAt) / span) * plotWidth;

  const xs = events.map((event) => xOf(event.timestamp));
  const minGap =
    xs.length > 1
      ? Math.min(...xs.slice(1).map((x, index) => Math.abs(x - xs[index]!)))
      : plotWidth;
  const barWidth = Math.max(
    MIN_BAR_WIDTH,
    Math.min(MAX_BAR_WIDTH, minGap * 0.72)
  );
  // 横轴上标 3 个时刻：起点、中点、终点。同一刻（单次调用）只标一个起点，
  // 避免三段文字叠在一起。
  const axisMarks =
    span <= 1
      ? [{ timestamp: summary.startedAt, anchor: "start" as const }]
      : [
          { timestamp: summary.startedAt, anchor: "start" as const },
          { timestamp: summary.startedAt + span / 2, anchor: "middle" as const },
          { timestamp: summary.endedAt, anchor: "end" as const }
        ];

  const highest = events.reduce(
    (max, event) => Math.max(max, event.totalTokens),
    0
  );

  return (
    <div className={styles.timelineWrap}>
      <svg
        viewBox={`0 0 ${TIMELINE_WIDTH} ${TIMELINE_HEIGHT}`}
        className={styles.timeline}
        role="img"
        aria-label={`逐次调用 token 时间线：${summary.calls} 次调用，最高一次 ${formatTokenCount(
          highest
        )} token，${summary.modelSwitches.length} 次模型切换`}
        data-probe="codex-session-timeline"
      >
        {ticks.map((tick) => (
          <GridLine
            key={tick}
            x1={TIMELINE_LEFT}
            x2={TIMELINE_WIDTH - TIMELINE_RIGHT}
            y={baseline - (tick / maxTokens) * plotHeight}
            label={formatAxisValue(tick)}
            strong={tick === 0}
          />
        ))}
        {events.map((event, index) => {
          const height = Math.max(
            (event.totalTokens / maxTokens) * plotHeight,
            event.totalTokens > 0 ? MIN_BAR_WIDTH : 0
          );
          return (
            <rect
              key={`${event.timestamp}-${index}`}
              x={xs[index]! - barWidth / 2}
              y={baseline - height}
              width={barWidth}
              height={height}
              className={styles.timelineBar}
              data-probe="codex-timeline-bar"
            >
              <title>
                {`${fullStamp(event.timestamp)} · ${
                  event.model ? formatModelId(event.model) : "模型未知"
                } · ${formatTokenCount(event.totalTokens)} token`}
              </title>
            </rect>
          );
        })}
        {visibleSwitches.map((entry) => (
          <g key={`${entry.timestamp}-${entry.to}`} data-probe="codex-timeline-switch">
            <line
              x1={xOf(entry.timestamp)}
              x2={xOf(entry.timestamp)}
              y1={TIMELINE_TOP}
              y2={baseline}
              className={styles.switchLine}
            />
            <circle
              cx={xOf(entry.timestamp)}
              cy={TIMELINE_TOP - 6}
              r={3}
              className={styles.switchDot}
            >
              <title>
                {`模型切换：${formatModelId(entry.from)} → ${formatModelId(
                  entry.to
                )}（${fullStamp(entry.timestamp)}）`}
              </title>
            </circle>
          </g>
        ))}
        {axisMarks.map((mark) => (
          <text
            key={`${mark.timestamp}-${mark.anchor}`}
            x={xOf(mark.timestamp)}
            y={TIMELINE_HEIGHT - 8}
            textAnchor={mark.anchor}
            className={styles.timelineAxis}
          >
            {formatShortStamp(mark.timestamp)}
          </text>
        ))}
      </svg>
      {truncated ? (
        <p className={styles.truncatedNote}>
          {`时间线只画最近 ${CODEX_TIMELINE_MAX_EVENTS} 次调用；下方按天汇总覆盖全部 ${summary.calls} 次。`}
        </p>
      ) : null}
    </div>
  );
}

function DayTable({ summary }: { summary: CodexSessionSummary }) {
  return (
    <div className={styles.dayTableWrap}>
      <table className={styles.dayTable} data-probe="codex-session-days">
        <caption className={styles.dayCaption}>
          {`按本地日汇总（覆盖全部 ${summary.calls} 次调用）`}
        </caption>
        <thead>
          <tr>
            <th scope="col">日期</th>
            <th scope="col">调用</th>
            <th scope="col">输入</th>
            <th scope="col">输出</th>
            <th scope="col">缓存写入</th>
            <th scope="col">缓存读取</th>
            <th scope="col">合计</th>
          </tr>
        </thead>
        <tbody>
          {summary.days.map((day) => (
            <tr key={day.dayStart}>
              <th scope="row">{formatFullDate(day.dayStart)}</th>
              <td>{day.calls.toLocaleString("en-US")}</td>
              <td>{formatTokenCount(day.inputTokens)}</td>
              <td>{formatTokenCount(day.outputTokens)}</td>
              <td>{formatTokenCount(day.cacheCreationTokens)}</td>
              <td>{formatTokenCount(day.cacheReadTokens)}</td>
              <td>{formatTokenCount(day.tokens)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * 行内备注指示（Issue #541）：与 Claude 会话列表同款——最多两枚标签
 * （超过两枚时只留首枚 + 准确余数 `+N`）与「有备注」小标记，完整内容进
 * `title`。高度取 --lh-xs，内联在项目名旁，不新增行高、不显示路径。
 */
function NoteHint({ note }: { note: SessionNote }) {
  const { visible, hiddenCount } = compactSessionTags(note.tags);
  return (
    <span
      className={styles.noteHint}
      data-probe="codex-session-note-hint"
      title={sessionNoteHintTitle(note)}
    >
      {note.note !== "" ? (
        <span className={styles.noteMark} role="img" aria-label="有备注" title="有备注">
          <svg viewBox="0 0 12 12" aria-hidden="true" focusable="false">
            <path
              d="M8.4 1.6 10.4 3.6 4.2 9.8 1.8 10.2 2.2 7.8 8.4 1.6Z"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.2"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      ) : null}
      {visible.map((tag) => (
        <span key={tag} className={styles.noteTag}>
          {tag}
        </span>
      ))}
      {hiddenCount > 0 ? (
        <span className={styles.noteMore}>{`+${hiddenCount}`}</span>
      ) : null}
    </span>
  );
}

/**
 * Codex 会话的备注与标签编辑区（Issue #541）。
 *
 * 复用 `sessionNotes.ts` 的同一份存储（`cca-session-notes-v1`）、上限与
 * 校验函数，与 Claude 侧表单行为一致；内联在展开详情里，不套浮层。
 * `path` 只作订阅 / 存储键，绝不进入 DOM。
 */
function CodexSessionNotes({ path }: { path: string }) {
  const stored = useSessionNote(path);
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const wasEditingRef = useRef(false);

  const storedNote = stored?.note ?? "";
  const storedTags = stored?.tags ?? [];
  const hasContent = storedNote !== "" || storedTags.length > 0;
  const noteLength = note.trim().length;

  // 切换会话时丢弃草稿（详情通常也会卸载，这里兜底）。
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
      toggleRef.current?.focus();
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
    const result = addSessionTagValues(tags, parts);
    setTags(result.tags);
    setTagInput(trailing);
    setError(result.error);
  }

  function commitTagInput() {
    const raw = tagInput.trim();
    if (raw === "") return;
    const result = addSessionTagValues(tags, [raw]);
    if (result.error) {
      setError(result.error);
      return;
    }
    setTags(result.tags);
    setTagInput("");
    setError(null);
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
    const merged = addSessionTagValues(tags, pending === "" ? [] : [pending]);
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
    // 展示态里「清除」按钮会随内容一起消失：焦点还给「添加备注与标签」。
    // 编辑态由 editing 副作用在表单卸载后还焦点。
    if (!editing) toggleRef.current?.focus();
  }

  function handleFormKeyDown(event: ReactKeyboardEvent<HTMLFormElement>) {
    if (event.key !== "Escape") return;
    // Esc 只取消编辑，不收起详情；焦点由 editing 副作用还给触发按钮。
    event.preventDefault();
    event.stopPropagation();
    cancelEdit();
  }

  return (
    <section
      className={styles.notes}
      aria-label="备注与标签"
      data-probe="codex-session-notes"
    >
      <h3 className={styles.sectionTitle}>备注与标签</h3>
      {!editing ? (
        <>
          {hasContent ? (
            <div className={styles.notesView}>
              {storedTags.length > 0 ? (
                <div className={styles.notesTags} title={storedTags.join("、")}>
                  {storedTags.map((tag) => (
                    <span key={tag} className={styles.notesTag}>
                      {tag}
                    </span>
                  ))}
                </div>
              ) : null}
              {storedNote !== "" ? (
                <p
                  className={styles.notesText}
                  data-probe="codex-session-notes-preview"
                >
                  {storedNote}
                </p>
              ) : null}
            </div>
          ) : (
            <p className={styles.notesEmpty}>暂无备注与标签</p>
          )}
          <div className={styles.notesActions}>
            <Button
              ref={toggleRef}
              type="button"
              variant="secondary"
              className={styles.notesAction}
              data-probe="codex-session-notes-toggle"
              title="编辑本会话的备注与标签"
              onClick={startEdit}
            >
              {hasContent ? "编辑" : "添加备注与标签"}
            </Button>
            {hasContent ? (
              <Button
                type="button"
                variant="ghost"
                className={styles.notesAction}
                data-probe="codex-session-notes-clear"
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
          className={styles.notesEditor}
          aria-label="编辑备注与标签"
          data-probe="codex-session-notes-editor"
          onSubmit={handleSave}
          onKeyDown={handleFormKeyDown}
        >
          <label className={styles.notesField}>
            <span className={styles.notesLabel}>备注</span>
            <textarea
              ref={noteRef}
              className={styles.noteInput}
              aria-label="备注"
              data-probe="codex-session-note-input"
              value={note}
              rows={3}
              placeholder={`写点备注…（最多 ${SESSION_NOTE_MAX_LENGTH} 字）`}
              onChange={(event) => setNote(event.target.value)}
            />
          </label>
          <span
            className={noteLength > SESSION_NOTE_MAX_LENGTH ? styles.counterOver : styles.counter}
            data-probe="codex-session-notes-counter"
          >
            {noteLength}/{SESSION_NOTE_MAX_LENGTH}
          </span>
          <div className={styles.notesField}>
            <span className={styles.notesLabel}>标签</span>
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
                data-probe="codex-session-tag-input"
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
            <span className={styles.notesHint}>
              {`单个标签 ≤ ${SESSION_TAG_MAX_LENGTH} 字，最多 ${SESSION_TAG_MAX_COUNT} 个（${tags.length}/${SESSION_TAG_MAX_COUNT}）`}
            </span>
          </div>
          {error ? (
            <div
              className={styles.notesError}
              role="alert"
              data-probe="codex-session-notes-error"
            >
              {error}
            </div>
          ) : null}
          <div className={styles.notesActions}>
            <Button
              type="button"
              variant="primary"
              className={styles.notesAction}
              data-probe="codex-session-notes-save"
              onClick={() => handleSave()}
            >
              保存
            </Button>
            <Button
              type="button"
              variant="secondary"
              className={styles.notesAction}
              data-probe="codex-session-notes-cancel"
              onClick={cancelEdit}
            >
              取消
            </Button>
            {hasContent ? (
              <Button
                type="button"
                variant="ghost"
                className={styles.notesAction}
                data-probe="codex-session-notes-clear-editor"
                title="清除本会话的备注与标签"
                onClick={handleClear}
              >
                清除
              </Button>
            ) : null}
          </div>
        </form>
      )}
    </section>
  );
}

function SessionDetail({
  id,
  summary
}: {
  id: string;
  summary: CodexSessionSummary;
}) {
  const span = summary.endedAt - summary.startedAt;
  return (
    <div
      id={id}
      className={styles.detail}
      role="region"
      aria-label={`${summary.projectLabel} 的 Codex 会话详情`}
      data-probe="codex-session-detail"
    >
      <dl className={styles.meta}>
        <div className={styles.metaItem}>
          <dt>项目</dt>
          <dd title={summary.projectLabel}>{summary.projectLabel}</dd>
        </div>
        <div className={styles.metaItem}>
          <dt>开始</dt>
          <dd title={fullStamp(summary.startedAt)}>
            {fullStamp(summary.startedAt)}
          </dd>
        </div>
        <div className={styles.metaItem}>
          <dt>结束</dt>
          <dd title={fullStamp(summary.endedAt)}>
            {fullStamp(summary.endedAt)}
          </dd>
        </div>
        <div className={styles.metaItem}>
          <dt>模型</dt>
          <dd title={modelsText(summary.models)}>{modelsText(summary.models)}</dd>
        </div>
        <div className={styles.metaItem}>
          <dt>调用</dt>
          <dd>{`${summary.calls} 次`}</dd>
        </div>
        {span > 0 ? (
          <div className={styles.metaItem}>
            <dt>跨度</dt>
            <dd>{formatDuration(span)}</dd>
          </div>
        ) : null}
      </dl>

      <p className={styles.privacy} data-probe="codex-session-privacy">
        Codex 日志在解析阶段只保留用量记录，没有消息正文可看；这里只读展示会话元数据、逐次调用的 token 时间线、模型切换与按天汇总。
      </p>

      <CodexSessionNotes path={summary.path} />

      <section className={styles.section} aria-label="四类 token 合计">
        <h3 className={styles.sectionTitle}>四类 token 合计</h3>
        <dl className={styles.totals}>
          <div>
            <dt>输入</dt>
            <dd>{formatTokenCount(summary.totals.input)}</dd>
          </div>
          <div>
            <dt>输出</dt>
            <dd>{formatTokenCount(summary.totals.output)}</dd>
          </div>
          <div>
            <dt>缓存写入</dt>
            <dd>{formatTokenCount(summary.totals.cacheCreation)}</dd>
          </div>
          <div>
            <dt>缓存读取</dt>
            <dd>{formatTokenCount(summary.totals.cacheRead)}</dd>
          </div>
          <div className={styles.totalCell}>
            <dt>合计</dt>
            <dd>{formatTokenCount(summary.totals.total)}</dd>
          </div>
        </dl>
      </section>

      <section className={styles.section} aria-label="逐次调用 token 时间线">
        <h3 className={styles.sectionTitle}>逐次调用 token</h3>
        <TokenTimeline summary={summary} />
        {summary.modelSwitches.length > 0 ? (
          <ol className={styles.switches} data-probe="codex-model-switches">
            {summary.modelSwitches.map((entry) => (
              <li
                key={`${entry.timestamp}-${entry.from}-${entry.to}`}
                className={styles.switchItem}
              >
                <span className={styles.switchTime}>
                  {formatShortStamp(entry.timestamp)}
                </span>
                <span className={styles.switchModels}>
                  {`${formatModelId(entry.from)} → ${formatModelId(entry.to)}`}
                </span>
              </li>
            ))}
          </ol>
        ) : (
          <p className={styles.noSwitch}>本会话没有模型切换。</p>
        )}
      </section>

      <section className={styles.section} aria-label="按天汇总">
        <h3 className={styles.sectionTitle}>按天汇总</h3>
        <DayTable summary={summary} />
      </section>
    </div>
  );
}

export function CodexSessionsPanel({
  onClose,
  now,
  openRequest = null,
  onOpenRequestHandled
}: {
  /** 收起按钮：由页面把焦点还给「Codex 会话」入口。 */
  onClose?: () => void;
  /** 测试注入的窗口锚点；生产缺省为扫描开始时刻。 */
  now?: number;
  /**
   * 全局搜索跳转握手（Issue #555）：扫描结束后展开 `path` 对应的会话。
   * nonce 标识一次新请求；同一 nonce 只应用一次。
   */
  openRequest?: { path: string; nonce: number } | null;
  /** 请求已消费（已展开或如实提示找不到）的信号。 */
  onOpenRequestHandled?: () => void;
}) {
  const { sessions, scanning, done, total, error, retry } = useCodexSessions({ now });
  const [openPath, setOpenPath] = useState<string | null>(null);
  // 搜索跳转找不到会话时的如实提示（不静默失败）。
  const [openRequestNotice, setOpenRequestNotice] = useState<string | null>(null);
  const handledOpenRequestRef = useRef<number | null>(null);
  // 待聚焦的行路径：等筛选清空 + 展开渲染完成后再滚入视野并聚焦。
  const [pendingFocusPath, setPendingFocusPath] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const { notes: notesByPath } = useSessionNotes();
  // 筛选只在本次打开内有效（与 Claude 会话列表同款）；标签无可用项时控件不渲染。
  const [query, setQuery] = useState("");
  const [projectFilter, setProjectFilter] = useState("");
  const [modelFilter, setModelFilter] = useState("");
  const [tagFilter, setTagFilter] = useState("");

  // 当前窗口内会话出现过的项目 / 模型 / 标签（只统计列表内路径，残留项不进下拉）。
  const availableProjects = useMemo(() => codexSessionProjects(sessions), [sessions]);
  const availableModels = useMemo(() => codexSessionModels(sessions), [sessions]);
  const availableTags = useMemo(
    () => allSessionTags(notesByPath, sessions.map((summary) => summary.path)),
    [notesByPath, sessions]
  );

  // 重新扫描（sessions 更新）后选中的项目 / 模型 / 标签可能已不存在：回退到「全部」。
  // 备注编辑导致的标签消失不回退——保留选中并给出如实空态，让用户能看清
  // 「为什么这个会话不见了」再点「清除筛选」。
  const lastSessionsRef = useRef(sessions);
  useEffect(() => {
    if (lastSessionsRef.current === sessions) return;
    lastSessionsRef.current = sessions;
    if (tagFilter !== "" && !availableTags.includes(tagFilter)) setTagFilter("");
    if (projectFilter !== "" && !availableProjects.includes(projectFilter)) {
      setProjectFilter("");
    }
    if (modelFilter !== "" && !availableModels.includes(modelFilter)) {
      setModelFilter("");
    }
  }, [
    sessions,
    availableTags,
    availableProjects,
    availableModels,
    tagFilter,
    projectFilter,
    modelFilter
  ]);

  // 选中的标签若因备注编辑已不在当前标签里，仍保留为选项，避免下拉显示成空值。
  const tagOptions = useMemo(
    () =>
      tagFilter !== "" && !availableTags.includes(tagFilter)
        ? [...availableTags, tagFilter]
        : availableTags,
    [availableTags, tagFilter]
  );

  const filteredSessions = useMemo(
    () =>
      filterCodexSessions(sessions, notesByPath, {
        query,
        project: projectFilter,
        model: modelFilter,
        tag: tagFilter
      }),
    [sessions, notesByPath, query, projectFilter, modelFilter, tagFilter]
  );

  const activeFilterSummary = useMemo(
    () =>
      filterSummaryOf({
        query,
        project: projectFilter,
        model: modelFilter,
        tag: tagFilter
      }),
    [query, projectFilter, modelFilter, tagFilter]
  );
  const hasActiveFilter = activeFilterSummary !== "";

  function clearFilters() {
    setQuery("");
    setProjectFilter("");
    setModelFilter("");
    setTagFilter("");
  }

  // 筛选只影响展示：被筛掉的已展开会话收起，清空筛选后不会自己又弹开。
  useEffect(() => {
    if (openPath === null) return;
    if (filteredSessions.some((summary) => summary.path === openPath)) return;
    setOpenPath(null);
  }, [filteredSessions, openPath]);

  // 重新扫描后已展开的路径可能消失：直接按「不存在就不展开」渲染，
  // 不额外写 state 去跟随数据变化。
  const openSummary =
    filteredSessions.find((summary) => summary.path === openPath) ?? null;

  // 全局搜索跳转（Issue #555）：等扫描结束再应用；扫描中先等待、不报错。
  // 找到就清空筛选（否则当前筛选可能把目标行筛掉）、展开并安排聚焦；找不到
  // 给一条如实提示并收口。nonce 保证同一请求只应用一次。
  useEffect(() => {
    if (!openRequest) return;
    if (scanning) return;
    if (handledOpenRequestRef.current === openRequest.nonce) return;
    handledOpenRequestRef.current = openRequest.nonce;
    const found = sessions.some((summary) => summary.path === openRequest.path);
    if (found) {
      clearFilters();
      setOpenPath(openRequest.path);
      setPendingFocusPath(openRequest.path);
      setOpenRequestNotice(null);
    } else {
      setOpenRequestNotice(
        `未在近 ${CODEX_SESSION_WINDOW_DAYS} 天的 Codex 会话中找到该会话`
      );
    }
    onOpenRequestHandled?.();
  }, [openRequest, scanning, sessions, onOpenRequestHandled]);

  // 展开与筛选清空渲染完成后：按列表顺序取第 n 行（不用路径作 DOM 选择器），
  // 滚入视野并聚焦。
  useEffect(() => {
    if (pendingFocusPath === null) return;
    if (openSummary?.path !== pendingFocusPath) return;
    const index = filteredSessions.findIndex(
      (summary) => summary.path === pendingFocusPath
    );
    if (index < 0) return;
    const row = listRef.current?.querySelectorAll<HTMLButtonElement>(
      '[data-probe="codex-session-row"]'
    )[index];
    if (!row) return;
    setPendingFocusPath(null);
    row.scrollIntoView({ block: "nearest" });
    row.focus();
  }, [pendingFocusPath, openSummary, filteredSessions]);

  const handleRowKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    summary: CodexSessionSummary
  ) => {
    if (event.key !== "Escape" || openPath !== summary.path) return;
    // 收起但焦点留在这一行：与消耗日历的展开区同一条语言。
    event.preventDefault();
    setOpenPath(null);
  };

  return (
    <div
      id="codex-sessions-panel"
      className={styles.root}
      data-probe="codex-sessions-panel"
    >
      <Panel
        title="Codex 会话"
        ariaLabel="Codex 会话"
        actions={
          <span className={styles.actions}>
            <span className={styles.scope}>
              {`近 ${CODEX_SESSION_WINDOW_DAYS} 天 · 最多 ${CODEX_SESSIONS_LIMIT} 个 · 只读`}
            </span>
            {onClose ? (
              <Button
                type="button"
                variant="ghost"
                onClick={onClose}
                aria-label="收起 Codex 会话"
              >
                收起
              </Button>
            ) : null}
          </span>
        }
      >
        <div className={styles.content}>
          <p className={styles.intro}>
            每条 Codex rollout 一行，按最近一次调用倒序；所有读数只包含窗口内的调用。Codex 日志只保留用量记录，没有消息正文。
          </p>

          {openRequestNotice !== null ? (
            <p
              className={styles.openRequestNotice}
              role="status"
              data-probe="codex-open-request-missing"
            >
              {openRequestNotice}
            </p>
          ) : null}

          {sessions.length > 0 ? (
            <div className={styles.filters} data-probe="codex-filters">
              <div className={`${styles.filterField} ${styles.searchField}`}>
                <label className={styles.filterLabel} htmlFor="codex-session-search-input">
                  搜索
                </label>
                <div className={styles.searchControl}>
                  <TextInput
                    id="codex-session-search-input"
                    className={styles.searchInput}
                    aria-label="搜索 Codex 会话"
                    data-probe="codex-session-search"
                    placeholder="搜项目、模型、会话 ID、备注或标签…"
                    value={query}
                    autoComplete="off"
                    onChange={(event) => setQuery(event.target.value)}
                  />
                  {query !== "" ? (
                    <Button
                      type="button"
                      variant="ghost"
                      className={styles.searchClear}
                      aria-label="清除搜索"
                      data-probe="codex-session-search-clear"
                      onClick={() => setQuery("")}
                    >
                      清除
                    </Button>
                  ) : null}
                </div>
              </div>
              <div className={styles.filterField}>
                <label className={styles.filterLabel} htmlFor="codex-project-filter-select">
                  项目
                </label>
                <select
                  id="codex-project-filter-select"
                  className={styles.filterSelect}
                  aria-label="按项目筛选 Codex 会话"
                  data-probe="codex-project-filter"
                  value={projectFilter}
                  onChange={(event) => setProjectFilter(event.target.value)}
                >
                  <option value="">全部项目</option>
                  {availableProjects.map((project) => (
                    <option key={project} value={project}>
                      {project}
                    </option>
                  ))}
                </select>
              </div>
              <div className={styles.filterField}>
                <label className={styles.filterLabel} htmlFor="codex-model-filter-select">
                  模型
                </label>
                <select
                  id="codex-model-filter-select"
                  className={styles.filterSelect}
                  aria-label="按模型筛选 Codex 会话"
                  data-probe="codex-model-filter"
                  value={modelFilter}
                  onChange={(event) => setModelFilter(event.target.value)}
                >
                  <option value="">全部模型</option>
                  {availableModels.map((model) => (
                    <option key={model} value={model}>
                      {model}
                    </option>
                  ))}
                </select>
              </div>
              {availableTags.length > 0 ? (
                <div className={styles.filterField} data-probe="codex-tag-filter">
                  <label className={styles.filterLabel} htmlFor="codex-tag-filter-select">
                    标签
                  </label>
                  <select
                    id="codex-tag-filter-select"
                    className={styles.filterSelect}
                    aria-label="按标签筛选 Codex 会话"
                    data-probe="codex-tag-filter-select"
                    value={tagFilter}
                    onChange={(event) => setTagFilter(event.target.value)}
                  >
                    <option value="">全部标签</option>
                    {tagOptions.map((tag) => (
                      <option key={tag} value={tag}>
                        {tag}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}
            </div>
          ) : null}

          {error ? (
            <ErrorState
              title="没能读取 Codex 会话"
              hint="读取 Codex 日志时出错了。这不影响 Claude 的数据；可以重试一次。"
              onRetry={retry}
            />
          ) : null}

          {!error && scanning ? (
            <div className={styles.progressWrap}>
              <p className={styles.progress} role="status">
                {total > 0
                  ? `正在读取 ${done}/${total} 个会话`
                  : "正在查找 Codex 会话"}
              </p>
              {sessions.length === 0 ? (
                <Skeleton variant="list" rows={4} label="正在读取 Codex 会话" />
              ) : null}
            </div>
          ) : null}

          {!error && sessions.length > 0 ? (
            <p className={styles.count} data-probe="codex-session-count">
              {hasActiveFilter
                ? `${filteredSessions.length} / ${sessions.length} 个会话`
                : `${sessions.length} 个会话`}
            </p>
          ) : null}

          {!error && !scanning && sessions.length === 0 ? (
            <EmptyState
              title={`近 ${CODEX_SESSION_WINDOW_DAYS} 天没有 Codex 会话`}
              description="Codex 日志目录里没有落在窗口内的用量记录。最近没用过 Codex 时这是正常状态。"
            />
          ) : null}

          {!error && !scanning && sessions.length > 0 && filteredSessions.length === 0 ? (
            <EmptyState
              title="没有符合条件的 Codex 会话"
              description={
                hasActiveFilter
                  ? `当前条件：${activeFilterSummary}。清除筛选后查看全部会话。`
                  : "当前筛选条件下没有匹配的 Codex 会话。"
              }
              action={
                <Button
                  type="button"
                  variant="secondary"
                  data-probe="codex-clear-filters"
                  onClick={clearFilters}
                >
                  清除筛选
                </Button>
              }
            />
          ) : null}

          {filteredSessions.length > 0 ? (
            <ul className={styles.list} data-probe="codex-sessions-list" ref={listRef}>
              {filteredSessions.map((summary, index) => {
                const open = openSummary?.path === summary.path;
                const note = notesByPath[summary.path];
                const showNote = note !== undefined && (note.tags.length > 0 || note.note !== "");
                // id 只用序号：rollout 路径不进入 DOM（隐私边界，哪怕是属性）。
                const detailId = `codex-session-detail-${index}`;
                const label = rowLabelOf(summary);
                return (
                  <li key={summary.path} className={styles.listItem}>
                    <button
                      type="button"
                      className={styles.row}
                      data-probe="codex-session-row"
                      aria-expanded={open}
                      aria-controls={open ? detailId : undefined}
                      aria-label={label}
                      title={label}
                      onClick={() => {
                        setOpenRequestNotice(null);
                        setOpenPath((current) =>
                          current === summary.path ? null : summary.path
                        );
                      }}
                      onKeyDown={(event) => handleRowKeyDown(event, summary)}
                    >
                      <span className={styles.rowProject}>
                        <span className={styles.rowProjectName}>
                          {summary.projectLabel}
                        </span>
                        {showNote ? <NoteHint note={note} /> : null}
                      </span>
                      <span className={styles.rowDetails}>
                        <span
                          className={styles.rowStart}
                          title={fullStamp(summary.startedAt)}
                        >
                          {formatShortStamp(summary.startedAt)}
                        </span>
                        <span
                          className={styles.rowModels}
                          title={modelsText(summary.models)}
                        >
                          {modelsText(summary.models)}
                        </span>
                        <span className={styles.rowCalls}>
                          {`${summary.calls} 次调用`}
                        </span>
                      </span>
                      <span
                        className={styles.rowTokens}
                        title={breakdownText(summary.totals)}
                      >
                        {`${formatTokenCount(summary.totals.total)} token`}
                      </span>
                    </button>
                    {open ? (
                      <SessionDetail id={detailId} summary={summary} />
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}

          <p className={styles.footnote}>
            只读视图：不提供打开会话分析或导出，也不写回 Codex 日志；备注与标签只存在本机 localStorage。cwd 只显示末段。扫描按文件修改时间收窄到窗口内，读不动的单个 rollout 会被跳过。
          </p>
        </div>
      </Panel>
    </div>
  );
}
