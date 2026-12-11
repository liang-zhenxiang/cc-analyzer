import type { SessionMeta } from "../sessions/metadataCache";
import type { PlanSelection } from "./planLimits";
import type { UsageSessionInput } from "./usageAggregations";
import { BudgetRunwayPanel } from "./BudgetRunwayPanel";
import { ConstellationPanel } from "./ConstellationPanel";
import { CostSandboxPanel } from "./CostSandboxPanel";
import { CostTreemapPanel } from "./CostTreemapPanel";
import { CutoffPanel } from "./CutoffPanel";
import { WeekdayWeekendPanel } from "./WeekdayWeekendPanel";
import type { HourlyTokens } from "./cutoffProjection";
import { CostTerrainPanel } from "./CostTerrainPanel";
import { EchoPanel } from "./EchoPanel";
import { FlameGraphPanel } from "./FlameGraphPanel";
import { HallOfFamePanel } from "./HallOfFamePanel";
import { HeartbeatPanel } from "./HeartbeatPanel";
import { ProjectFootprintPanel } from "./ProjectFootprintPanel";
import { ProjectFlowPanel } from "./ProjectFlowPanel";
import { MultiComparePanel } from "./MultiComparePanel";
import { PromptRhythmPanel } from "./PromptRhythmPanel";
import { PromptProfilePanel } from "./PromptProfilePanel";
import { ToolEcosystemPanel } from "./ToolEcosystemPanel";
import { Skeleton } from "../../components/Skeleton";
import styles from "./LabView.module.css";

/**
 * 数据实验室（Round FF 十种看法 + Round HH 收工推演 + Round II 三张 +
 * Issue #359 成本树图 + Issue #371 回声 + Issue #388 项目流量河流图：
 * 共十七张卡）。
 *
 * 它是用量页的第 5 个子视图，不是新页面——十七张卡吃的是同一次扫描产出的
 * `inputs`、同一个区间控件与同一个 `now`，零新增 I/O、零新增后端命令。
 *
 * 版面按阅读叙事排（设计 §1.3），不是按功能编号：
 * 星系独享整行（全景）→ 地形成对名人堂（形态 → 极值）→ 成本树图整行
 * （钱落在哪个会话）→ 回声整行（同一件事被问了几次）→ 火焰成对沙盘
 * （观察 → 假设）→ 生态成对足迹（工具结构 / 项目结构）→ 心跳整行（节奏）
 * → 跑道成对散点（前瞻 → 个人节律）。
 *
 * 每张卡外面包一层 `data-lab-card`：截图脚本按它逐卡取图，e2e 按它断言
 * 「十七张卡都在」，卡片本身不重复造定位属性。
 */
export function LabView({
  inputs,
  days,
  now,
  plan,
  onOpenSession,
  hourlyTokens,
  sampleDays,
  scanning,
  hydrating
}: {
  inputs: readonly UsageSessionInput[];
  days: number;
  now: number;
  plan: PlanSelection;
  onOpenSession?: (session: SessionMeta) => void;
  /** H2 的输入：窗口内按本地小时聚合的 token（`RangeAggregate.hourlyTokens`）。 */
  hourlyTokens?: readonly HourlyTokens[];
  /** 窗口内有逐小时读数的天数——少于 3 天时推演卡不给滑杆。 */
  sampleDays: number;
  scanning: boolean;
  /**
   * 第二段（Issue #455）正在补载正文。提问画像 / 提示节奏读消息正文，
   * 文件足迹读工具输入里的路径——投影里都没有，回填前保持等待态，
   * 不把「还没读到」显示成「没有内容」。
   */
  hydrating: boolean;
}) {
  return (
    <section className={styles.lab} aria-label="数据实验室" data-probe="lab-view">
      <header className={styles.intro}>
        <div className={styles.introText}>
          <h2 className={styles.title}>数据实验室</h2>
          <p className={styles.description}>
            十七个视角读同一份本机日志：形状、密度、极端值、钱的落点、重复的话题、项目之间的流动、前瞻与「如果早点收工」——全部现算，不出本机。
          </p>
        </div>
        {/* 口径声明，不是第二个区间控件：窗口的唯一实例仍在页头第一行。 */}
        <span className={styles.scope}>{`近 ${days} 天 · 全量扫描`}</span>
      </header>

      <div className={styles.grid}>
        <div className={`${styles.card} ${styles.galaxy}`} data-lab-card="galaxy">
          <ConstellationPanel
            inputs={inputs}
            days={days}
            now={now}
            onOpenSession={onOpenSession}
          />
        </div>

        <div className={`${styles.card} ${styles.terrain}`} data-lab-card="terrain">
          <CostTerrainPanel inputs={inputs} days={days} now={now} />
        </div>

        <div className={`${styles.card} ${styles.hall}`} data-lab-card="hall">
          <HallOfFamePanel inputs={inputs} days={days} now={now} onOpenSession={onOpenSession} />
        </div>

        {/* Issue #359 成本树图：接在「成本地形」之后、成本沙盘之前，把成本主题
            聚在一起；整行（会话块需要宽度来放标签，半宽会挤成碎片）。 */}
        <div className={`${styles.card} ${styles.treemap}`} data-lab-card="treemap">
          <CostTreemapPanel
            inputs={inputs}
            days={days}
            now={now}
            onOpenSession={onOpenSession}
          />
        </div>

        {/* Issue #371 回声：接在成本树图之后（钱 → 重复），整行——每组要放
            标题、三个读数与一条频率条，半宽会把两行标题挤成碎片。 */}
        <div className={`${styles.card} ${styles.echo}`} data-lab-card="echo">
          <EchoPanel
            inputs={inputs}
            days={days}
            now={now}
            onOpenSession={onOpenSession}
          />
        </div>

        {/* Issue #388 项目流量河流图：接在回声之后（重复 → 流动），整行——
            90 天 × 7 条河需要宽度，半宽会把时间轴压成碎片。 */}
        <div className={`${styles.card} ${styles.ribbon}`} data-lab-card="ribbon">
          <ProjectFlowPanel inputs={inputs} days={days} now={now} />
        </div>

        <div className={`${styles.card} ${styles.flame}`} data-lab-card="flame">
          <FlameGraphPanel inputs={inputs} days={days} now={now} onOpenSession={onOpenSession} />
        </div>

        <div className={`${styles.card} ${styles.sandbox}`} data-lab-card="sandbox">
          <CostSandboxPanel inputs={inputs} days={days} now={now} plan={plan} />
        </div>

        {/* H2 收工推演（Round HH）：沙盘之后——同一个「如果……会怎样」的
            反事实区，不混进用量主档的实测读数。span 12 独占一行。 */}
        <div className={`${styles.card} ${styles.cutoff}`} data-lab-card="cutoff">
          <CutoffPanel
            hourlyTokens={hourlyTokens}
            days={days}
            sampleDays={sampleDays}
            scanning={scanning}
          />
        </div>

        {/* I2 工作日 vs 周末：沙盘 → 收工推演 → 工作日对照，三张都在问
            「时间怎么用掉的」。整行，四列表格不挤。 */}
        <div className={`${styles.card} ${styles.weekend}`} data-lab-card="weekend">
          <WeekdayWeekendPanel inputs={inputs} days={days} now={now} />
        </div>

        <div className={`${styles.card} ${styles.network}`} data-lab-card="network">
          <ToolEcosystemPanel inputs={inputs} days={days} now={now} plan={plan} />
        </div>

        <div className={`${styles.card} ${styles.footprint}`} data-lab-card="footprint">
          {hydrating ? (
            <Skeleton variant="table" rows={4} label="正在补载正文" />
          ) : (
            <ProjectFootprintPanel inputs={inputs} days={days} now={now} plan={plan} />
          )}
        </div>

        {/* I4 多选对照：与工具生态同一维度叙事（讲其中几个），但表格要 4 列
            实体列，塞半宽会挤——span 12 独占一行，接在「工具生态 + 文件足迹」
            这一对之后，避免把 6+6 的一行拆出空位。 */}
        <div className={`${styles.card} ${styles.multi}`} data-lab-card="multi">
          <MultiComparePanel inputs={inputs} days={days} now={now} />
        </div>

        <div className={`${styles.card} ${styles.heartbeat}`} data-lab-card="heartbeat">
          <HeartbeatPanel inputs={inputs} days={days} now={now} onOpenSession={onOpenSession} />
        </div>

        <div className={`${styles.card} ${styles.runway}`} data-lab-card="runway">
          <BudgetRunwayPanel inputs={inputs} days={days} now={now} plan={plan} />
        </div>

        <div className={`${styles.card} ${styles.scatter}`} data-lab-card="scatter">
          {hydrating ? (
            <Skeleton variant="table" rows={4} label="正在补载正文" />
          ) : (
            <PromptRhythmPanel inputs={inputs} days={days} now={now} onOpenSession={onOpenSession} />
          )}
        </div>

        {/* I5 提问画像：实验室档末尾——提示节奏讲「多久问一次」，这里讲
            「问的是什么形状」。整行，五档标签才排得开。 */}
        <div className={`${styles.card} ${styles.profile}`} data-lab-card="profile">
          {hydrating ? (
            <Skeleton variant="table" rows={4} label="正在补载正文" />
          ) : (
            <PromptProfilePanel inputs={inputs} days={days} now={now} />
          )}
        </div>
      </div>
    </section>
  );
}
