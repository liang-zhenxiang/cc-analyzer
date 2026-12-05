import { useMemo } from "react";
import {
  formatClock,
  formatDuration,
  formatProjectPath,
  formatRate,
  formatRelativeTime,
  formatShareText,
  formatTokenCount
} from "../../lib/format";
import type { SessionMeta } from "../sessions/metadataCache";
import { totalsSum, type UsageSessionInput } from "./usageAggregations";
import { burnRateOf, isWindowClosed, predictLimitReach } from "./billingWindow";
import { buildLimitForecast, isHotBurn } from "./limitForecast";
import { predictWeeklyLimitReach } from "./weeklyWindow";
import { noFiveHourLimitOf, PLAN_LIMITS_AS_OF } from "./planLimits";
import { ProvenanceBadge } from "./ProvenanceBadge";
import { Gauge } from "./charts/Gauge";
import { BarChart } from "./charts/BarChart";
import type { QuotaAttribution, QuotaAttributionRow } from "./quotaAttribution";
import type { BillingReadouts } from "./billingReadouts";
import type { FableShare } from "./fableShare";
import styles from "./BillingWindowCard.module.css";
import { BurnGaugeDial, GAUGE_BAND_LABEL } from "./BurnGaugeDial";
import { gaugeBand } from "./burnGauge";
import {
  formatOfficialPercentage,
  freshnessOf,
  officialWindowReadings,
  windowStatus
} from "./officialLimits";
import type { OfficialLimitsState } from "./useOfficialLimits";

/**
 * 距关闭的倒计时读数。`ms <= 0` 是倒计时特有的语义（窗口已关），
 * 其余交给 `formatDuration`——中文时长全站只有这一把尺（Issue #394）。
 */
function formatCountdown(ms: number): string {
  if (ms <= 0) return "已关闭";
  return formatDuration(ms);
}

function formatPredictionTime(at: number): string {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 打开设置抽屉（P2-1 的「去设置计划」入口）。
 *
 * 抽屉的开关状态住在 `AppShell`，`UsageOverviewPage` 没有把回调传下来，而本轮
 * 只改计费卡——不为了一个入口新造全局状态或事件总线。顶栏那颗「设置」按钮就是
 * 现成的唯一开关，点它等价于用户自己去点：既不复制状态，也不会出现两个抽屉。
 * 找不到按钮（例如浮窗脉搏模式换了顶栏）时静默不动，脚注里仍写着设置路径。
 */
function openSettingsDrawer(): void {
  document.querySelector<HTMLButtonElement>('button[aria-label="设置"]')?.click();
}

/**
 * 分母口径：Issue #354 起不再单独占一行屏幕文字——它解释的是「怎么读」而不是
 * 「数是多少」，首屏只留会改变数值理解的句子。完整口径挂到归因列表容器的
 * `title` / `aria-label` 上，鼠标悬停与屏幕阅读器都仍拿得到。
 *
 * Issue #413：Ultra 下没有表盘，旧句「与表盘中心同一个数」会指向一个不存在的
 * 对象——参照点改成「本窗口消耗」读数，三种形态（完整档 / 紧凑档 / Ultra）
 * 都成立。
 */
const ATTRIBUTION_FOOTNOTE_DETAIL =
  "占比分母 = 本窗口总消耗（与「本窗口消耗」读数同一个数）。精确占比之和恒为 100%；行内按 0.1% 四舍五入显示，合计可能与 100% 相差 0.1 到 0.3 个百分点。";

/**
 * 一个真实会话行：整行是按钮，四件套为「标题 / 消耗 / 占比条 / 占比」。
 * 无元数据（`path` 为空或输入里找不到 `SessionMeta`）时按钮禁用——行照列，
 * 只是不冒充一条能跳转的会话（design §4.5）。
 */
function AttributionSessionRow({
  row,
  session,
  onOpenSession
}: {
  row: QuotaAttributionRow;
  session: SessionMeta | undefined;
  onOpenSession?: (session: SessionMeta) => void;
}) {
  const canOpen = session !== undefined && onOpenSession !== undefined;
  // 项目名只走 formatProjectPath：拿不到 cwd 时退回去掉前导 `-` 的编码名，
  // 完整绝对路径不出现在可见文本、title 或 aria-label 里。
  const project = formatProjectPath(row.projectLabel, row.projectPath);
  const pctText = formatShareText(row);
  // 可见读数与朗读文本用同一个单位（Issue #348 起全站统一为 token）。
  const reading = `${row.title}（项目：${project}）· 本窗口消耗 ${row.tokens.toLocaleString("en-US")} token · 占本窗口 ${pctText}`;
  const label = canOpen ? `打开会话：${reading}` : `${reading} · 当前不可打开`;

  return (
    <li className={styles.attributionItem}>
      <button
        type="button"
        className={styles.attributionRow}
        data-probe="attribution-row"
        title={label}
        aria-label={label}
        disabled={!canOpen}
        onClick={canOpen ? () => onOpenSession(session) : undefined}
      >
        <span className={styles.attributionRowTitle} data-probe="attribution-row-title">
          {row.title}
        </span>
        <span className={styles.attributionToken} data-probe="attribution-row-token">
          {`${formatTokenCount(row.tokens)} token`}
        </span>
        <span className={styles.attributionBarTrack} aria-hidden="true">
          {row.tokens > 0 ? (
            <span
              className={styles.attributionBarFill}
              data-probe="attribution-row-bar"
              style={{ width: `${row.share * 100}%` }}
            />
          ) : (
            <span className={styles.attributionBarEmpty} data-probe="attribution-row-bar" />
          )}
        </span>
        <span className={styles.attributionPct} data-probe="attribution-row-pct">
          {pctText}
        </span>
      </button>
    </li>
  );
}

/**
 * 「本窗口消耗 Top 会话」面板（Issue #151）：表盘中心那个数摊到会话上是谁在烧。
 *
 * 数据只有一条来源——页面那份 `readouts.attribution`（Issue #174 起，
 * `billingReadoutsOf` 用同一个 `active` 调一次 `attributeQuota`，面板与快照导出
 * 共用它）。面板**只展示**：不重算窗口、不另加总，因此百分比与表盘不可能对不上。
 * 没有归因、空窗口或分母为 0 时整块不渲染：没有分母就没有比率，不画 0 行空列表。
 */
function QuotaAttributionPanel({
  inputs,
  attribution,
  onOpenSession
}: {
  inputs: readonly UsageSessionInput[];
  /** 页面唯一那份读数算好的归因；没有窗口时为 `null`。 */
  attribution: QuotaAttribution | null;
  onOpenSession?: (session: SessionMeta) => void;
}) {
  // 行只带 path；点行要交回完整 SessionMeta（与压缩统计 top3 同一条握手协议）。
  const sessionsByPath = useMemo(() => {
    const map = new Map<string, SessionMeta>();
    for (const input of inputs) {
      const session = input.session;
      if (session && !map.has(session.path)) map.set(session.path, session);
    }
    return map;
  }, [inputs]);

  if (!attribution || attribution.sessionsInWindow === 0 || attribution.windowTokens <= 0) {
    return null;
  }

  return (
    <section
      className={styles.attribution}
      aria-labelledby="attribution-title"
      data-probe="attribution-panel"
    >
      <div className={styles.attributionHead}>
        <h3 id="attribution-title" className={styles.attributionTitle} data-probe="attribution-title">
          本窗口消耗 Top 会话
        </h3>
        {/* 归因只读日志，不推算：这一枚圆点说明整块的口径。 */}
        <ProvenanceBadge provenance="logged" />
      </div>
      <ol
        className={styles.attributionList}
        data-probe="attribution-list"
        /* 屏幕上的分母脚注已收走（Issue #354），完整口径留在这里：列表名让
           屏幕阅读器在进入列表时读到，title 让鼠标用户悬停可查。 */
        aria-label={`本窗口消耗最多的会话。${ATTRIBUTION_FOOTNOTE_DETAIL}`}
        title={ATTRIBUTION_FOOTNOTE_DETAIL}
      >
        {attribution.rows.map((row, index) => (
          <AttributionSessionRow
            key={row.path === "" ? `anonymous:${index}` : row.path}
            row={row}
            session={row.path === "" ? undefined : sessionsByPath.get(row.path)}
            onOpenSession={onOpenSession}
          />
        ))}
        {attribution.remainder ? (
          <li className={styles.attributionRest} data-probe="attribution-rest">
            <span className={styles.attributionRestTitle}>
              {`其余 ${attribution.remainder.sessions} 个会话`}
            </span>
            <span className={styles.attributionToken}>
              {`${formatTokenCount(attribution.remainder.tokens)} token`}
            </span>
            <span className={styles.attributionBarTrack} aria-hidden="true">
              {attribution.remainder.tokens > 0 ? (
                <span
                  className={styles.attributionRestFill}
                  style={{ width: `${attribution.remainder.share * 100}%` }}
                />
              ) : null}
            </span>
            <span className={styles.attributionPct}>
              {formatShareText(attribution.remainder)}
            </span>
          </li>
        ) : null}
      </ol>
    </section>
  );
}

/**
 * Fable 占周用量的两行纯文字（Issue #413）：比例 + 官方事实。
 *
 * 它不是第二个完成度：50% 是「官方周限额的 50%」，不是「周用量的 50%」。
 * 我们不知道周限额的绝对值，所以不画条、不按比例变色、不拿自设周预算换算。
 * 完整算式进 `title` 与视觉隐藏片段，可见文本只留会改变理解的部分。
 */
function FableShareRow({ fable }: { fable: FableShare }) {
  const shareLabel =
    fable.kind === "share"
      ? formatShareText({ tokens: fable.fableTokens, share: fable.share })
      : null;
  const detail =
    fable.kind === "share"
      ? `Fable 系列模型 ${fable.fableTokens.toLocaleString("en-US")} token ÷ 本滚动 7 天全部 ${fable.windowTokens.toLocaleString("en-US")} token = ${shareLabel}。官方上限为周限额的 50%；这里的「周限额」指官方周限额，不是你在设置里填的自设周预算。周限额的绝对值没有公开数字，因此不换算成完成度。`
      : "本滚动 7 天总消耗低于 100 万 token，比例会被少数几次调用左右，暂不给出占比。官方上限为周限额的 50%。";

  return (
    <div className={styles.fableRow} data-probe="fable-share" title={detail}>
      {shareLabel === null ? (
        <span className={styles.fableReading}>
          <span className={styles.fableName}>Fable</span>{" "}
          <span className={styles.fableCapLabel}>占比样本不足</span>
        </span>
      ) : (
        <span className={styles.fableReading}>
          <span className={styles.fableName}>Fable</span>{" "}
          <span className={styles.fableCapLabel}>占周用量</span>{" "}
          <span className={styles.fableValue}>{shareLabel}</span>
        </span>
      )}
      <span className={styles.fableCap}>官方上限为周限额的 50%</span>
      {/* 视觉隐藏片段：让读屏与鼠标悬停拿到同样的口径。 */}
      <span className={styles.srOnly}>{detail}</span>
    </div>
  );
}

/**
 * 卡片顶部的「官方读数」一行（Issue #432 第二步）。
 *
 * 它**并列**在本地估算之上，不是替换：官方数字来自 Claude Code 的
 * `rate_limits`，本地表盘读的是本机日志，两者口径不同，合并成一个数会让
 * 「这个 42% 到底是谁说的」永远说不清。三档布局（完整 / 紧凑 / Ultra）共用
 * 这一行，因为它回答的是「有没有第二来源」，与本地有没有分母无关。
 *
 * 没有快照、读坏了、或快照里没有任何可展示窗口时整行不渲染——设置面板有
 * 配置说明，卡内不拿占位行污染首屏。
 */
function OfficialLimitsRow({
  state,
  now
}: {
  state?: OfficialLimitsState;
  now: number;
}) {
  if (state === undefined || state.status !== "ok") return null;

  const freshness = freshnessOf(state.snapshot, now);
  const detail =
    "官方读数来自 Claude Code 通过 cc-analyzer statusline 写入本机的快照；卡内其余数字读自本地日志，两者不是同一来源，不合并。";
  const captured = formatRelativeTime(state.snapshot.capturedAt, now);
  const capturedText = captured === "-" ? "捕获时间未知" : `${captured}捕获`;

  if (freshness.status === "stale") {
    const label = `官方读数已过期（${capturedText}），已回退估算`;
    return (
      <p
        className={styles.officialRow}
        data-probe="official-limits"
        title={detail}
        data-official-status="stale"
        aria-label={label}
      >
        {label}
      </p>
    );
  }

  if (freshness.status === "expired") {
    return (
      <p
        className={styles.officialRow}
        data-probe="official-limits"
        title={detail}
        data-official-status="expired"
        aria-label="官方窗口已重置，等待下一次捕获"
      >
        官方窗口已重置，等待下一次捕获
      </p>
    );
  }

  // 单窗口过期只藏那一个窗口：另一个仍是官方事实，整块作废会把还能用的读数
  // 一起丢掉。未知重置时刻不判过期——不知道什么时候重置不等于已经重置。
  const windows = officialWindowReadings(state.snapshot).filter(
    ({ window }) =>
      window.usedPercentage !== null && windowStatus(window, now) !== "expired"
  );
  if (windows.length === 0) return null;

  const readings = windows
    .map(({ label, window }) => `${label} ${formatOfficialPercentage(window)}`)
    .join(" · ");
  const resetTimes = windows
    .map(({ window }) => window.resetsAt)
    .filter((seconds): seconds is number => seconds !== null && Number.isFinite(seconds))
    .map((seconds) => seconds * 1000);
  const nextReset = resetTimes.length > 0 ? Math.min(...resetTimes) : null;
  // 视觉上的分隔靠 flex gap，DOM 文本流里各 span 是连着的；读屏与复制走
  // `aria-label` 的完整句子，`· ` 分隔与屏幕上的分组一一对应。
  const labelFacts = [readings];
  if (captured !== "-") labelFacts.push(capturedText);
  if (nextReset !== null) labelFacts.push(`最近重置 ${formatPredictionTime(nextReset)}`);
  const label = `官方读数 ${labelFacts.join(" · ")}`;

  return (
    <p
      className={styles.officialRow}
      data-probe="official-limits"
      title={detail}
      data-official-status="fresh"
      aria-label={label}
    >
      <span className={styles.officialLabel}>官方读数</span>
      <span className={styles.officialValue}>{readings}</span>
      {captured === "-" ? null : (
        <span className={styles.officialMeta}>{`${captured}捕获`}</span>
      )}
      {nextReset === null ? null : (
        <span className={styles.officialMeta}>
          {`最近重置 ${formatPredictionTime(nextReset)}`}
        </span>
      )}
    </p>
  );
}

/**
 * The billing-window instrument at the top of the usage page: what the current
 * 5h window consumed, how long until it closes, and — only when a plan limit
 * exists — when that limit will be reached at the current burn rate. Numbers
 * read from the log carry "读自日志"; the extrapolated ETA carries "推算";
 * plan limits themselves are community estimates, labelled as such.
 *
 * The card also carries the subscription's second limit layer, the rolling
 * 7-day window: consumption read from the log, an optional self-set budget to
 * compare against, and — the honest sentence this layer must always show —
 * the note that it is a rolling window, not Anthropic's official weekly reset.
 *
 * 从 Issue #174 起这是一块**展示型**组件：窗口数学、`now` 与订阅计划都来自
 * 页面传进来的 `readouts`（`useBillingReadouts` 的唯一实例），卡自身不取时钟、
 * 不取计划、不 import 任何窗口函数——同屏所有数字因此必然同源。
 */
export function BillingWindowCard({
  inputs,
  readouts,
  onOpenSession,
  officialLimits
}: {
  inputs: readonly UsageSessionInput[];
  /** 页面唯一一份计费读数：窗口数学、`now` 与订阅计划都已算好。 */
  readouts: BillingReadouts;
  /** 归因行点击 → 打开会话分析并落到该会话（与压缩统计 top3 同一条握手）。 */
  onOpenSession?: (session: SessionMeta) => void;
  /**
   * 官方限额快照的读取结果（Issue #432 第二步）。卡本身不取 I/O：由页面调用
   * `useOfficialLimits` 后传进来，与「卡不取时钟、不取计划」同一条纪律。
   */
  officialLimits?: OfficialLimitsState;
}) {
  const { now, plan, blocks, active, week, fable, attribution } = readouts;

  const history = blocks.slice(-8, -1).map((block) => ({
    label: formatClock(block.start),
    value: totalsSum(block.totals)
  }));

  if (!active) {
    return null;
  }

  const consumed = totalsSum(active.totals);
  const closesIn = active.end - now;
  // 窗口已关闭时 `currentBlock` 仍返回它（「这个窗口用了多少」仍是事实），
  // 但未来已经不存在：任何触顶时刻 / 百分比外推都必须收口。
  const closed = isWindowClosed(active, now);
  const atCap = plan.limitTokens !== null && plan.limitTokens > 0 && consumed >= plan.limitTokens;
  const progress =
    plan.limitTokens && plan.limitTokens > 0 ? consumed / plan.limitTokens : null;
  const prediction = predictLimitReach(active, plan.limitTokens, now);
  const rate = burnRateOf(active, now);
  // 预报（F5）与上面那格「预计到达限额」是两件事：那格回答会不会触顶，
  // 这行回答「按现在的速度，窗口关的时候会走到限额的百分之几」。没选计划时
  // 它是 `null`，整行不渲染——没有分母就没有百分比；窗口关闭时模型层同样返回
  // `null`（见 limitForecast），因为「保持此速率走到窗口结束」已经不成立。
  const forecast = buildLimitForecast(active, plan.limitTokens, now);
  const forecastHot = forecast !== null && isHotBurn(forecast, plan.limitTokens ?? 0);
  // Two judgments, both labelled: `forecastHot` is about the current *rate*,
  // `forecastWarning` adds "already at the cap". Neither implies the other.
  const gaugeBandOfForecast =
    forecast === null ? null : gaugeBand(forecast.burnPerHour, plan.limitTokens ?? 0);
  const forecastWarning =
    forecastHot || (forecast !== null && forecast.projectedPct >= 100 && forecast.hitTime !== null);

  const weeklyConsumed = totalsSum(week.consumed);
  const previousConsumed = totalsSum(week.previousConsumed);
  const weeklyShare =
    week.limitTokens && week.limitTokens > 0 ? weeklyConsumed / week.limitTokens : null;
  const weeklyPrediction = predictWeeklyLimitReach(week, now);
  // 上一周期的对照只在两边都有数据时给百分比；一边为 0 的「+100%/−100%」
  // 说的不是趋势，是「那时候还没开始用」。
  const weeklyDeltaPct =
    previousConsumed > 0 && weeklyConsumed > 0
      ? Math.round(((weeklyConsumed - previousConsumed) / previousConsumed) * 100)
      : null;
  // 触达文案与徽章分开：徽章只标真正的外推（未来的那一刻）；
  // 「已达预算」是读出来的事实，不挂「推算」的牌子。
  const weeklyEta: { text: string; extrapolated: boolean } =
    week.limitTokens === null || week.limitTokens <= 0
      ? { text: "", extrapolated: false }
      : weeklyConsumed >= week.limitTokens
        ? { text: "已达预算", extrapolated: false }
        : "reachAt" in weeklyPrediction
          ? {
              text: `按日均推算 ${formatPredictionTime(weeklyPrediction.reachAt)} 触达`,
              extrapolated: true
            }
          : { text: "样本不足，不外推", extrapolated: false };
  const shareText =
    progress !== null ? `当前窗口已用 ${(progress * 100).toFixed(0)}%（估算限额）` : "当前窗口消耗";
  // 三种形态，不是两种：Ultra 的 `limitTokens` 也是 `null`，但它不是「没选
  // 计划」——那是「这个计划没有 5 小时分母」。若沿用 `compact = limitTokens
  // === null`，Ultra 会吃到紧凑档：空环还在、读数写「未选计划」、入口写
  // 「去设置计划」，三处全错。先把 Ultra 摘出来，再判断紧凑档。
  const noFiveHourLimit = noFiveHourLimitOf(plan.id);
  // 未选计划 / team·custom 未填上限时没有分母：表盘只剩空环、四格读数里三格
  // 是「未选计划 / 未设预算」的重复占位。紧凑档把这半张卡压成一行读数 + 设置
  // 入口，把首屏让给 KPI 与趋势（P2-1）；有计划的完整布局逐字不动。
  const compact = !noFiveHourLimit && plan.limitTokens === null;
  // Fable 比例只出现在 Max 5× 与 Ultra：Pro 没有公开的 Fable 上限，
  // Team / Custom / None 无法确定——整行不渲染（不是显示 0）。
  const showFableShare = plan.id === "max5" || plan.id === "ultra";
  // 脚注按 plan.id 分支：`limitTokens === null` 有三种含义（没选计划 /
  // Ultra 没有 5 小时分母 / team·custom 没填上限），不能共用一句「未选计划」。
  let planNote: string;
  if (noFiveHourLimit) {
    planNote =
      "Ultra 的「无 5 小时限制」为官方说明，限定已验证账户；周预算为自设数字，不是官方周限额。";
  } else if (plan.id === "none") {
    planNote = "未选择订阅计划：只显示消耗，不显示百分比。去「设置 → 计费窗口」选择。";
  } else if (plan.id === "team" || plan.id === "custom") {
    planNote =
      plan.limitTokens !== null && plan.limitTokens > 0
        ? "5 小时上限为你自己填写的数字，不是官方限额；估算与预测都不是账单。"
        : "已选 Team / 自定义，但未填 5 小时上限：只显示消耗，不显示百分比。去「设置 → 计费窗口」填写。";
  } else {
    planNote = `5 小时限额为社区整理的估算值（整理于 ${PLAN_LIMITS_AS_OF}，非官方数字），仅供参照；估算与预测都不是账单。`;
  }

  return (
    <section className={styles.card} aria-label="计费窗口">
      {/* 官方读数与三档布局正交：它回答「有没有第二来源」，不是某一档的读数。 */}
      <OfficialLimitsRow state={officialLimits} now={now} />
      <div className={styles.gaugeArea}>
        {noFiveHourLimit ? (
          /* Ultra 事实档：没有 5 小时分母，就没有表盘、百分比、速度与触顶
             时刻。保留三条日志事实——本窗口消耗（原表盘中心那个数）、窗口
             开启、距关闭/窗口状态。层名与事实句用一句常驻说明替代仪表。 */
          <div className={styles.ultraBlock} data-probe="billing-ultra">
            <div className={styles.ultraHead}>
              <span className={styles.layerTitle}>5 小时窗口</span>
              {/* 事实句是 <p> 不是 <b>：真机探针把卡内所有 <b> 当限额读数检查。 */}
              <p className={styles.ultraFact}>这个计划没有 5 小时限制。周窗口才是约束。</p>
            </div>
            <div className={styles.ultraReadings}>
              <span className={styles.ultraReading}>
                <span className={styles.label}>本窗口消耗</span>
                <span className={styles.ultraValueGroup}>
                  <b className={styles.value}>{formatTokenCount(consumed)}</b>
                  <span className={styles.ultraUnit}>token</span>
                </span>
              </span>
              <span className={styles.ultraReading}>
                <span className={styles.label}>窗口开启</span>
                <span className={styles.ultraValueGroup}>
                  <b className={styles.value}>{formatClock(active.start)}</b>
                  <ProvenanceBadge provenance="logged" />
                </span>
              </span>
              <span className={styles.ultraReading}>
                <span className={styles.label}>{closed ? "窗口状态" : "距关闭"}</span>
                {/* 值组整体落在第二列：倒计时、「·」分隔与结束时刻不会被拆到
                    两列里。关闭后这格不再是倒计时，而是状态事实（Issue #348）。 */}
                <span className={styles.ultraValueGroup}>
                  <b className={styles.value}>
                    {closed ? "已关闭" : formatCountdown(closesIn)}
                  </b>
                  {closed ? null : (
                    <span className={styles.sub}>{`· ${formatClock(active.end)}`}</span>
                  )}
                </span>
              </span>
            </div>
            {closed ? (
              <p className={styles.closedNote} data-probe="closed-window-note">
                本窗口已关闭
              </p>
            ) : null}
          </div>
        ) : (
          <>
            {/* 表盘不能整个拿掉：façade 真机门禁按这张 img 断言尺寸与「当前窗口」
                可访问名。紧凑档把它缩成辅助尺寸——没有刻度仍是这个窗口的读数。 */}
            <div className={compact ? styles.gaugeCompact : styles.gaugeBox}>
              <Gauge
                progress={progress}
                centerValue={formatTokenCount(consumed)}
                centerLabel="本窗口消耗"
                ariaLabel={shareText}
              />
            </div>
        {compact ? (
          <div className={styles.compactSummary} data-probe="billing-compact">
            {/* 紧凑档也保留层名：下面还有「滚动 7 天」一层，读数不能靠位置
                区分属于哪个窗口。 */}
            <span className={styles.layerTitle}>5 小时窗口</span>
            {/* 消耗读数只由表盘中心承担：同一张 200px 宽的卡里再写一行
                「本窗口消耗 N token」是第三次出现同一个数（Issue #339）。 */}
            <span className={styles.compactReading}>
              {/* 关闭后这格不再是倒计时，而是状态事实——换一个标签，避免
                  「距关闭 已关闭」这种自相矛盾的读数（Issue #348）。 */}
              <span className={styles.label}>{closed ? "窗口状态" : "距关闭"}</span>
              <b className={styles.compactStatus}>
                {closed ? "已关闭" : formatCountdown(closesIn)}
              </b>
            </span>
            <span className={styles.compactReading}>
              <span className={styles.label}>窗口开启</span>
              <span className={styles.sub}>{formatClock(active.start)}</span>
              <ProvenanceBadge provenance="logged" />
            </span>
            <span className={styles.compactReading}>
              <span className={styles.valueMuted}>未选计划</span>
              <button type="button" className={styles.settingsEntry} onClick={openSettingsDrawer}>
                去设置计划
              </button>
            </span>
            {/* 关闭后的事实句与完整版同一句：e2e 与用户都按这句话确认这段窗口
                已经结束，不能因为卡片变紧凑就消失。 */}
            {closed ? (
              <p className={styles.closedNote} data-probe="closed-window-note">
                本窗口已关闭
              </p>
            ) : null}
          </div>
        ) : (
          <div className={styles.readouts}>
          {/* 两层限额并排后，「窗口」这个词只指 5 小时层——层名让两组读数
              不靠位置也能分清归属。 */}
          <span className={styles.layerTitle}>5 小时窗口</span>
          <span className={styles.readout}>
            <span className={styles.labelRow}>
              <span className={styles.label}>窗口开启</span>
              <ProvenanceBadge provenance="logged" />
            </span>
            <b className={styles.value}>{formatClock(active.start)}</b>
          </span>
          <span className={styles.readout}>
            <span className={styles.labelRow}>
              {/* 同上：关闭后值变成「已关闭」，标签跟着从倒计时换成状态。 */}
              <span className={styles.label}>{closed ? "窗口状态" : "距关闭"}</span>
            </span>
            <b className={styles.value}>{formatCountdown(closesIn)}</b>
            <span className={styles.sub}>{formatClock(active.end)}</span>
          </span>
          <span className={styles.readout}>
            <span className={styles.labelRow}>
              <span className={styles.label}>消耗速度</span>
              {"insufficientSample" in rate ? null : <ProvenanceBadge provenance="inferred" />}
            </span>
            <b className={styles.value}>
              {"insufficientSample" in rate ? "样本不足" : formatRate(rate.tokensPerHour)}
            </b>
          </span>
          <span className={styles.readout}>
            <span className={styles.labelRow}>
              <span className={styles.label}>预计到达限额</span>
              {plan.limitTokens !== null && !closed && !("insufficientSample" in prediction) ? (
                <ProvenanceBadge provenance="inferred" detail="线性外推" />
              ) : null}
            </span>
            <b className={styles.value}>
              {plan.limitTokens === null ? (
                /* 缺数据的占位不跟真值同权重。 */
                <span className={styles.valueMuted}>未选计划</span>
              ) : closed ? (
                /* 窗口已关闭：不再给未来的触顶时刻。已达预算是读出来的事实，
                   仍照常显示；「窗口已关闭」只是状态，降一档权重。 */
                atCap ? "已达预算" : <span className={styles.valueMuted}>窗口已关闭</span>
              ) : "insufficientSample" in prediction ? (
                "样本不足"
              ) : "reachAt" in prediction ? (
                formatPredictionTime(prediction.reachAt)
              ) : (
                "—"
              )}
            </b>
          </span>

          {/* 窗口关闭后预言句换成事实句：这个窗口用了多少，表盘中心已经写着，
              这里只保留「已关闭」这个状态事实（Issue #339）。 */}
          {closed ? (
            <p className={styles.closedNote} data-probe="closed-window-note">
              本窗口已关闭
            </p>
          ) : forecast === null || gaugeBandOfForecast === null ? null : (
            /* 预报行（F5）：**必须**带「若保持此速率」——这是线性外推，不是事实。
               满额一小时烧完时整行切 warning，不另画图标：这一行是句子，
               颜色就是它的强调手段。 */
            <p
              className={`${styles.forecast} ${forecastWarning ? styles.forecastHot : ""}`}
              data-probe="forecast-row"
            >
              <BurnGaugeDial projectedPct={forecast.projectedPct} band={gaugeBandOfForecast} />
              <span className={styles.forecastText}>
                {`若保持此速率：预计用到限额的 ${Math.round(forecast.projectedPct)}%`}
                {forecast.hitTime === null
                  ? ""
                  : forecast.hitTime <= now
                    ? " · 已触顶"
                    : ` · ${formatClock(forecast.hitTime)} 触顶`}
                {` · ${GAUGE_BAND_LABEL[gaugeBandOfForecast]}`}
              </span>
            </p>
          )}
          </div>
        )}
          </>
        )}
        <section
          className={`${styles.weekly} ${noFiveHourLimit ? styles.weeklyUltra : ""}`}
          aria-label="周用量（滚动 7 天）"
        >
          <span className={styles.labelRow}>
            <span className={styles.label}>滚动 7 天</span>
            {/* 日均读数是按消耗速度外推的（Issue #367）：圆点住在层标题行末尾，
                不再夹在「日均 N/日」与「上一周期」之间冒充分隔符。detail 说明
                它修饰的是日均读数，悬停与读屏都能读到。 */}
            <ProvenanceBadge provenance="inferred" detail="日均读数" />
          </span>
          {/* Ultra 下周窗口才是主约束：这个数是卡里唯一的大数字，接住表盘
              让出的视觉重量（只是字号与行高升权，不改结构）。 */}
          <b className={`${styles.value} ${noFiveHourLimit ? styles.weeklyValueUltra : ""}`}>
            {formatTokenCount(weeklyConsumed)}
          </b>
          <div className={styles.weeklyMeta}>
            <span className={styles.weeklyStat}>
              日均 {formatTokenCount(Math.round(weeklyConsumed / 7))}/日
            </span>
            <span className={styles.weeklyStat}>
              {weeklyDeltaPct !== null
                ? `较上一周期 ${weeklyDeltaPct > 0 ? "+" : ""}${weeklyDeltaPct}%`
                : "上一周期 0"}
            </span>
          </div>
          {weeklyShare === null ? (
            <span className={styles.weeklyMuted}>未设周预算——只显示消耗</span>
          ) : (
            <div className={styles.weeklyBudget}>
              {/* 窄条走描边档语言（同日志表占比条）；宽度是数据，只能在行内给。 */}
              <div className={styles.weeklyBarTrack} aria-hidden="true">
                <div
                  className={styles.weeklyBarFill}
                  style={{ width: `${Math.min(100, weeklyShare * 100)}%` }}
                />
              </div>
              <span className={styles.weeklyBudgetText}>
                周预算已用 {Math.round(weeklyShare * 100)}%（预算为自设数字）
              </span>
              <span className={styles.weeklyStat}>
                {weeklyEta.text}
                {weeklyEta.extrapolated ? (
                  <ProvenanceBadge provenance="inferred" detail="按近 7 天日均外推" />
                ) : null}
              </span>
            </div>
          )}
          {/* Fable 只住在周层里：它是「周窗口的构成」，不是第三个限额层；
              放在预算对照之后、口径脚注之前（读数 → 对照 → 构成 → 口径）。 */}
          {showFableShare ? <FableShareRow fable={fable} /> : null}
          {/* 必须随行的一句话：本机日志推不出官方周重置时刻，这个层给的是
              滚动值，不能让用户把它当成官方窗口读数。 */}
          <span className={styles.weeklyNote}>滚动 7 天累计，不是官方重置窗口，两者不逐分钟吻合</span>
        </section>
        {/* 归因与历史条共用右侧一列：归因来自同一份 readouts（窗口与分母各只有
            一份），DOM 顺序也保持「归因在前、历史条在后」。
            历史图不能独占整行——它的 SVG 是 width:100% + viewBox，被拉到 1390px
            宽会把整张图放大到约 1.9 倍，纵轴标签当场互相压住。 */}
        <div className={styles.sideStack}>
          <QuotaAttributionPanel
            inputs={inputs}
            attribution={attribution}
            onOpenSession={onOpenSession}
          />
          {history.length > 0 ? (
            <div className={styles.history}>
              <span className={styles.historyLabel}>近几个窗口</span>
              <BarChart
                data={history}
                ariaLabel="历史计费窗口消耗"
                emptyText="暂无历史窗口"
                /* 90 个单位的图在这张卡里会被拉到 750px 宽、130px 高，把卡片
                   顶成首屏的三分之一；它是一条辅助趋势，不是主角。 */
                height={72}
                /* 72px 只有 42px 绘图区。默认的 3 档提示在 1M 轴上会落到 6 个
                   标签（每 8.4px 一个），而 --fs-xs 在 130% 下是 14.3px——
                   短图必须把标签数钉死：0 / 中间值 / 最大值三个，行距 21px。 */
                yTickCount={3}
                /* 横轴标签是窗口开始时刻、按柱位等距排布，真实间隔并不相等
                   （相邻窗口可以差 5 分钟，也可以差 7 小时）——轴上必须说明这件事，
                   否则等距的柱让人误以为时间也等距。屏幕只留「一个柱是什么」，
                   完整说明进 title（Issue #354）。 */
                caption="每个柱 = 一个 5 小时窗口"
                captionTitle="每个柱 = 一个 5 小时计费窗口；横轴按窗口开始时刻等距排布，柱间距不代表真实间隔"
              />
            </div>
          ) : null}
        </div>
      </div>
      <p className={styles.planNote}>{planNote}</p>
    </section>
  );
}
