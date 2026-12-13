import { useState, type KeyboardEvent } from "react";
import { Button } from "../../components/Button";
import { EmptyState } from "../../components/EmptyState";
import { ErrorState } from "../../components/ErrorState";
import { Panel } from "../../components/Panel";
import { Skeleton } from "../../components/Skeleton";
import {
  formatClock,
  formatDuration,
  formatFullDate,
  formatModelId,
  formatShortStamp,
  formatTokenCount
} from "../../lib/format";
import {
  CODEX_SESSIONS_LIMIT,
  CODEX_SESSION_WINDOW_DAYS,
  CODEX_TIMELINE_MAX_EVENTS,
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
 * 保留用量记录，这一点必须写在详情里，而不是让用户自己猜。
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
  now
}: {
  /** 收起按钮：由页面把焦点还给「Codex 会话」入口。 */
  onClose?: () => void;
  /** 测试注入的窗口锚点；生产缺省为扫描开始时刻。 */
  now?: number;
}) {
  const { sessions, scanning, done, total, error, retry } = useCodexSessions({ now });
  const [openPath, setOpenPath] = useState<string | null>(null);

  // 重新扫描后已展开的路径可能消失：直接按「不存在就不展开」渲染，
  // 不额外写 state 去跟随数据变化。
  const openSummary =
    sessions.find((summary) => summary.path === openPath) ?? null;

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

          {!error && !scanning && sessions.length === 0 ? (
            <EmptyState
              title={`近 ${CODEX_SESSION_WINDOW_DAYS} 天没有 Codex 会话`}
              description="Codex 日志目录里没有落在窗口内的用量记录。最近没用过 Codex 时这是正常状态。"
            />
          ) : null}

          {sessions.length > 0 ? (
            <ul className={styles.list} data-probe="codex-sessions-list">
              {sessions.map((summary, index) => {
                const open = openSummary?.path === summary.path;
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
                      onClick={() =>
                        setOpenPath((current) =>
                          current === summary.path ? null : summary.path
                        )
                      }
                      onKeyDown={(event) => handleRowKeyDown(event, summary)}
                    >
                      <span className={styles.rowProject}>
                        {summary.projectLabel}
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
            只读视图：不提供打开会话分析、导出或任何写操作；cwd 只显示末段。扫描按文件修改时间收窄到窗口内，读不动的单个 rollout 会被跳过。
          </p>
        </div>
      </Panel>
    </div>
  );
}
