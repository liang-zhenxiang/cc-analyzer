# 分支与 PR 成本归因（Issue #415）· UI/UX 设计规格

**一句话定位**：在一个项目内部，把**钱**从「项目」再往下拆到**分支**与**PR**——一张按成本排序的分支表，每行带上「其中多少由 PR 关联」的读数，选中后在表下给出分支或 PR 的明细；没有分支、没有 PR 的部分**显式留在表里**，不藏进某个桶。

作者：liangzhenxiang。日期：2026-12-02。本文只写视觉与交互规格，不含实现代码。所有尺寸以 **CSS px** 为单位；颜色以令牌名为准，文中出现的十六进制只是当前取值的参考，不复制进组件。

---

## 0 先对齐事实与口径

### 0.1 已核对的事实

| 事实 | 值 / 出处 |
| --- | --- |
| 卡片原语 | 表头 `min-height: 40px`、体内距 `var(--sp-3)`=12、`--r-md`、发丝边框、无阴影（`web/src/components/Panel.module.css`） |
| 用量页文档流 | 单列纵向 flex、卡间距 `var(--sp-3)`=12、内容区不限宽（`UsageOverviewPage.module.css:5-12`） |
| 「项目」档现状 | `ProjectSwitchStrip` → `ProjectHandoffPanel` → `ProjectMemoryPanel`；三块共用 `handoff.activeKey`（`UsageOverviewPage.tsx:1253-1270`） |
| 项目档切换条的标题 | `回到某个项目前该知道什么：命令、热文件、坑`（`UsageOverviewPage.tsx:181`）——本轮要扩写 |
| 现有项目读数 | `projectLabel` 是权威分组键；显示名走 `formatProjectPath`，同名追加 `（2）`（`projectHandoff.ts:525-603`） |
| 会话记录形态 | `SessionRecord` 已有 `timestamp` / `usage` / `model`，**没有**记录级 `gitBranch`（`sessions/types.ts:169-216`） |
| 现有分支字段 | `ParsedSession.gitBranch` 只保留会话级**第一个**分支（`parseJsonl.ts:361, 660`）；`SessionMetadata.gitBranch` 同样只存第一个（`metadataCache.ts:4`） |
| `pr-link` 现状 | 不在 `SKIPPED_EVENT_TYPES` 里，落进 `unknownTypeCounts`，被数据体检当作未知类型报出（`parseJsonl.ts:34-45, 404-412`） |
| 成本口径 | 全项目唯一计价口径 `estimateCost(totals, model)`；页面 KPI 按 `range.models` 汇总，逐记录计价与之等价（`pricingSnapshot.ts:78`、`UsageOverviewPage.tsx:539-552`） |
| 页面成本窗口 | `aggregateRange` 只筛 `record.timestamp >= startTs`，**不设右界**（`usageAggregations.ts:371-390`） |
| 窗口起点 | `addLocalDays(dayStartOf(now), -(days - 1))`，本地自然日、含今天（`usageAggregations.ts:377-379`） |
| 未定价表达 | 既有卡片用 `†` + 脚注，不用 `$0.00` 冒充已知（`CompareView.tsx:412-479`、`costTerrain.ts:13`） |
| 金额 / token / 时间格式 | `formatUsd`、`formatTokenCount`、`formatShortStamp`（`lib/format.ts`） |
| 字号档 | 90%–130%，只缩放字号与行高（`--fs-*` / `--lh-*`），间距与图形不缩放（`tokens.css:121-149`） |
| 宽度 | 默认 1400 × 900，最小 960 × 640；960 内容区约 636px（`src-tauri/tauri.conf.json`、既有设计规格） |
| 文案口径 | `--warning` = 非确定信息；`--danger` = 确定的错误；`--success` = 确定的正常读数；`--chart-*` / `--cat-*` 严禁互借（`tokens.css:49-99`） |
| 导出范围 | 用量快照明确「不含项目卡片」（`usageSnapshot.ts:66-74`）；JSON 快照不含项目维度（`usageSnapshotJson.ts`） |
| 截图 | `views.json` 已有 `memory` / `memory-handoff`；截图脚本按 `data-probe` 做元素截图 |

### 0.2 核心问题与结论（先给答案）

| 问题 | 结论 |
| --- | --- |
| 1. 放哪 | **「项目」档第二张卡**，在项目接续之后、项目记忆之前。沿用现成的项目切换条，不新增第二个项目选择器。理由是分支属于项目、项目档的叙事是「回到这个项目前该知道什么」；实验室是跨项目视角，放进去会逼出一套重复的项目选择。 |
| 2. 分支与 PR 怎么表达 | **一张分支表 + 行内 PR 覆盖 + 表下详情条**。分支是主维度，PR 是每行里的第二读数；选中分支看「这个分支的钱由哪些 PR 分掉」，选中 PR 看「这个 PR 跨了哪些分支」。不做两张互不相关的排行榜，也不做树——数据是多对多（会话可跨分支、PR 可跨分支），树会强迫一个假父子关系。 |
| 3. 无分支 / 无 PR | **无分支（未标分支）与 detached HEAD 都是表里的真实行**，末置但显示成本与占比；**无 PR 不是一个行，而是每行 PR 覆盖率的补集**。把它做成行会把同一笔成本算两次；做成补集既不淹没也不失真。 |
| 4. 分支名长度与隐私 | 中段截断（保前缀 + 尾部）；全名只进 `title` / `aria-label`（未隐藏时）。表头提供**「隐藏分支名」一键开关**，按成本排名替换为「分支 1」「分支 2」…，并同时清掉 `title`、`aria-label`、详情、PR 分支拆分与 `data-*` 里的原名。截图基线强制使用隐藏态 + 合成夹具名；导出物不含本卡。 |
| 5. 成本口径 | 分支成本 = **逐条记录**的 `estimateCost` 之和；同一会话切分支时按记录切开，分别计入多行。PR 成本以**会话**为单位关联（日志不提供记录级 PR 关联），一个会话多个 PR 时成本均分。分支成本之和 = 项目成本；PR 成本之和 = 有 PR 会话的成本；**两套合计不相等，且都有明确分母**。会话数是「涉及会话」，不可跨行相加。 |

### 0.3 与既有卡的区隔

| 本卡 | 已有近似物 | 区别 |
| --- | --- | --- |
| 分支与 PR | 项目接续（同档第一张） | 接续按**时间**读：上次做到哪、隔了多久；本卡按**钱**读：这个窗口的成本落在哪些分支/PR |
| 分支与 PR | 项目记忆（同档第三张） | 记忆按**对象**读：命令、热文件、坑；本卡是**成本归因**，不列命令与文件 |
| 分支与 PR | 成本树图（Lab） | 树图按会话/项目的面积读成本；本卡是**分支 → PR** 的两级归属，且只在一个项目内 |
| 分支与 PR | 项目擂台（Lab） | 擂台并排比较两个项目；本卡不横向比较项目，只拆一个项目内部 |
| 分支与 PR | 计费窗口 / 周战报 | 那两张回答「现在用了多少 / 还剩多少」；本卡回答「这些钱分别花在哪个功能上」 |

**与「项目接续」「项目记忆」的关系**：三张卡共用项目切换条，谁也不自带第二个选择器。顺序是 **接续（最近）→ 分支与 PR（钱）→ 记忆（习惯）**：先找回上下文，再看这个窗口的钱落在哪，最后看长期形状。记忆卡最长，放在最后，保持「读完短卡再读长档案」的节奏。

### 0.4 数据契约（纯函数层）

建议模块 `web/src/features/usage/branchAttribution.ts`。组件不碰时钟、不做 I/O、零新增 Tauri 命令。

```ts
// sessions/types.ts —— 解析层新增
export type PrLink = {
  number: number;                 // 正整数；日志里的 prNumber
  url: string | null;             // 仅解析层内部保留；**不进 UI 模型、不进 DOM、不导出**
  repository: string | null;      // 仅用于去重键；**不渲染**
  timestamp: number | null;       // 仅用于排序/去重，不参与归属
};

export type SessionRecord = {
  // …既有字段…
  /** 该条记录来源事件上的 gitBranch；缺失就是缺失，不按会话首分支回填。 */
  gitBranch?: string;
};

export type ParsedSession = {
  // …既有字段…
  /** 本文件里的 pr-link，按 (repository, number) 去重后按 timestamp 升序。 */
  prLinks: PrLink[];
};

// usage/usageAggregations.ts —— 扫描趟携带
export type UsageSessionInput = {
  // …既有字段…
  prLinks?: readonly PrLink[];
};

// usage/branchAttribution.ts
export type BranchAttribution = {
  window: { startTs: number; days: number };   // 与页面成本读数同窗口（只筛左界）
  project: { key: string } | null;
  total: {
    costUsd: number;              // 已定价部分
    known: boolean;               // false = 有未定价记录，costUsd 只是已定价子集
    unpricedRecords: number;
    unpricedTokens: number;
    tokens: number;
    sessions: number;             // 项目内去重会话数
    records: number;
    prLinkedCostUsd: number;      // 有 PR 会话的成本（已定价部分）
    prLinkedSessions: number;
    prCount: number;
  };
  branches: BranchRow[];          // 全部命名分支，成本降序
  special: BranchRow[];           // detached、unlabeled，固定顺序
  prs: PrRow[];                   // 全部 PR，成本降序
};

export type BranchRow = {
  key: string;                    // 原始分支名 / "HEAD" / ""；仅内存与 React key，不进 DOM
  kind: "named" | "detached" | "unlabeled";
  label: string;                  // 显示名：分支名 / "HEAD（detached）" / "未标分支"
  shortLabel: string;             // 中段截断后的显示名
  alias: string | null;           // 命名分支的稳定别名「分支 1」…；特殊行为 null
  costUsd: number;
  known: boolean;
  unpricedRecords: number;
  unpricedTokens: number;
  tokens: number;
  sessions: number;               // 有记录落在该分支的**去重会话数**（可跨行）
  records: number;
  firstTs: number | null;
  lastTs: number | null;
  prIds: string[];                // 该分支涉及的 PR，去重
  prLinkedCostUsd: number;        // 该分支中「会话有 ≥1 个 PR」的成本
  prLinkedSessions: number;
};

export type PrRow = {
  key: string;                    // 内部去重键（含 repository），不渲染
  number: number;
  label: string;                  // "#397"；编号冲突时 "#397（2）"
  costUsd: number;
  known: boolean;
  tokens: number;
  sessions: number;
  branches: {
    branchKey: string;
    costUsd: number;
    share: number;                // 本 PR 内部占比，和为 1（成本为 0 时为 0）
  }[];
};
```

**解析层要点**

- **记录级分支**：`SessionRecord.gitBranch` 取该记录来源事件上的字段；缺失就是缺失，**不**用 `ParsedSession.gitBranch`（会话第一个分支）或相邻记录补齐。会话切过分支后，旧分支的记录不会因为「会话首分支」被改写。
- **`pr-link` 消费**：在 `SKIPPED_EVENT_TYPES` 过滤之前识别 `type === "pr-link"`，收进 `prLinks`，**不要**加进 `SKIPPED_EVENT_TYPES`（那只是换个地方丢）。它不再进 `unknownTypeCounts`，数据体检的未知类型列表会少这一项。字段校验：`prNumber` 是有限正整数的才收；`prUrl` / `prRepository` 缺失时分别记 `null`；同一 `(repository, number)` 只保留时间最早的一条。`pr-link.sessionId` 不改变归属——文件所属会话就是归属会话。
- **元数据缓存**：本卡读的是完整 `inputs`（`useUsageOverview` 逐会话解析），**不读磁盘 metadata cache**；因此不需要为它加 head-only 字段。若实现选择在 `metadataScanner` 里抽 `pr-link` 以省一次解析，必须读整文件（pr-link 通常出现在会话末尾），并把 `MetadataCache.version` 从 3 升到 4、清空旧条目重建——**不能只读头部再把缺字段当成「没有 PR」**。Issue 里的「缓存升版」按这条执行；只改内存里的 `sessionParseCache` 不算升版（它随进程重启自然清空）。

### 0.5 口径细节

**窗口**

- 起点与页面成本读数相同：`addLocalDays(dayStartOf(now), -(days - 1))`；**只筛 `record.timestamp >= startTs`，不设右界**——`aggregateRange` 就是这么算的，本卡的合计必须等于页面「估算成本」里这个项目的数。若日志出现未来时间戳，那是坏数据；不为了它单独造第二套窗口口径（接续卡取 `<= now` 是因为它回答「最近」，不是合计）。
- `now` 由页面传入（与成本 KPI 同一份 tick），纯函数不读 `Date.now()`。
- 没有有效 `timestamp` 的记录不进入本卡；这与页面成本读数一致。

**分支归一**

- `refs/heads/feat/x` → `feat/x`（只去这一个前缀）；分支名大小写**不改**（git ref 大小写敏感）。
- `gitBranch === "HEAD"` → `kind: "detached"`，显示 `HEAD（detached）`。
- `gitBranch` 为空 / 缺失 → `kind: "unlabeled"`，显示 `未标分支`。
- 其余非空值 → `kind: "named"`，原样作为分组键与显示名。
- 特殊行不计入「N 个分支」的计数，也不参与别名编号。

**成本**

- 逐记录：`estimateCost(totalsOf(record.usage), record.model ?? UNKNOWN_MODEL_LABEL)`。与页面 KPI 的「按模型汇总后再计价」数学等价（计价是线性的），测试用同一夹具交叉锁定。
- 一条记录只进一个分支桶；同一会话的记录落在两个分支时，会话在**两个桶的 `sessions` 里各计一次**，但成本按记录各归各的，不重复。
- `total.costUsd` = 所有已定价记录之和。有未定价记录时 `known: false`；`costUsd` 是**已定价子集**，不是 0，也不是全量。
- 未定价记录仍计入 `tokens`、`sessions`、`records` 与活跃时间窗；它们只是不参与金额。
- 金额为 0 但 token > 0 的分支，成本位写 `未定价`（见 §2.2），不写 `$0.00`。

**PR**

- PR 归属以**会话**为单位：会话日志里出现了某 `pr-link`，该会话在窗口内的全部记录都算这个 PR 的关联成本——日志没有记录级 PR 字段，不猜「这条记录是为哪个 PR 写的」。
- 一个会话有 `k` 个 PR：每条记录的已定价成本 ÷ `k`，分别加到各 PR；因此 **Σ PR 成本 = `total.prLinkedCostUsd`**，不重复、不漏。
- 一个会话跨两个分支：它的记录先按分支归属，再按 PR 数均分；所以一个 PR 的 `branches[]` 天然可以跨行，各分支部分之和 = 该 PR 的总成本。
- `prLinkedCostUsd`（分支）= 该分支中「所属会话有 ≥1 个 PR」的已定价成本。它不按 PR 数再分，因为「是否有 PR」是会话级的是非题；PR 之间的均分只发生在 `PrRow` 上。两者在数值上满足：一个分支的所有 PR 部分之和 = 该分支的 `prLinkedCostUsd`。
- **不判断合并**：日志只记录 `pr-link` 出现的事实，不知道 PR 是否合并、是否发布；界面与脚注都不写「已合并」。
- **不调 GitHub**：零网络请求、零新增权限；`prUrl` 不进 UI 模型，`prRepository` 只做去重键。

**确定性**

- 同一 `inputs / days / now / activeKey` 每次得到同一组行、同一顺序、同一别名、同一舍入。
- 排序：命名分支 `costUsd` 降序 → `tokens` 降序 → `label` 码位字典序 → `key`；特殊行固定 `detached` 在前、`unlabeled` 在后。PR `costUsd` 降序 → `sessions` 降序 → `number` 升序 → `key`。
- 同名同成本的并列永远按 key 收敛，不靠数组原序。

---

## 1 位置、版式与高度

### 1.1 位置与 DOM

```
项目切换条（沿用 #397，40px）
┌ Panel「项目接续」──────────────────────────────────────┐
│ …                                                     │
└───────────────────────────────────────────────────────┘
┌ Panel「分支与 PR」─────────────────────────────────────┐
│ 表头：分支与 PR       cc-analyzer · $48.20 · 5 个分支 · PR 62%   [隐藏分支名] │
│ 列头：分支 / 成本 / 会话 / PR·覆盖                       │
│ 分支行 × 5（+ 特殊行）                                  │
│ 详情条（选中分支 / 选中 PR）                             │
│ 脚注                                                   │
└───────────────────────────────────────────────────────┘
┌ Panel「项目记忆」──────────────────────────────────────┐
│ …                                                     │
└───────────────────────────────────────────────────────┘
```

- `data-probe="branch-attribution"`；`Panel title="分支与 PR" ariaLabel="分支与 PR" titleAs="h2"`。
- 整行宽度，`span 12` 不适用（项目档是单列）；页面 `gap: var(--sp-3)` 已有，三块之间不另写 margin。
- **不新增项目选择器**：卡片只吃 `activeKey` / `activeName`（后者用接续卡的显示名，含同名 `（2）` 后缀），与记忆卡同源。`activeKey` 在 `inputs` 里找不到 → 组件返回 `null`，**不退回第一个项目**。
- 项目档切换按钮的 `title` 改为：`回到某个项目前该知道什么：上次做到哪、钱花在哪个分支、命令与坑`（`UsageOverviewPage.tsx:181`）。

### 1.2 卡内结构与高度

| 部分 | 100% | 130% | 说明 |
| --- | --- | --- | --- |
| 表头 | 40 | 40–64 | 标题 + 读数 + 隐私开关同排；放不下时表头长高，不裁字 |
| 体内距 | 12 + 12 | 12 + 12 | `--sp-3` |
| 列头 | 20 | 25 | `calc(var(--lh-xs) + 4px)`；`aria-hidden` 的视觉列头 |
| 行 × 5 | 170 | 200 | 行高 34 / 40；PR 换行时行自己长高 |
| 特殊行 | 34–68 | 40–80 | detached / unlabeled，有才显示，总是排在命名行之后 |
| 显示全部 footer | 20 | 25 | 只有隐藏分支时出现 |
| 详情条 | 57 | 68 | 外距 8 + 顶线 1 + 内距 8 + 两行（18+4+18）/（23.4+4+23.4） |
| 脚注 | 32–64 | 42–83 | 2–4 行，条件句追加 |
| **整卡** | **约 350–400** | **约 420–480** | 不设 `max-height`、无卡内纵向滚动 |

- 上表按 1400 宽、5 个命名分支、无特殊行、无 footer、脚注 2 行算。有 footer +20；两条特殊行 +68；960 宽脚注 4 行再 +32。
- 展开「显示全部」时卡片长高，页面整体滚动；**不做卡内滚动、不设 `max-height`**，与项目档另外两张卡一致。
- 行高由内容决定：PR 单元格允许换行，`min-height: 34`（130% 下约 40），**不写死 `height`**。
- 不折叠整卡、不做手风琴。分支表是常驻读数；详情条是选中区，默认选中成本最高的命名分支（没有命名分支时选第一个特殊行），所以打开卡片就有一句可读的结论。

### 1.3 表头

- 左侧标题 `分支与 PR`（`Panel` 的 h2，`--fs-base` / 600）。
- 右侧 `actions` 槽：

```
cc-analyzer · $48.20 · 5 个分支 · PR 关联 62%       隐藏分支名
                            ↑ 数字 mono 600 / --text；标签 --text-tertiary    ↑ 行内文字按钮
```

- 项目名：`--text-secondary`，最大宽 160（130% 下 200），单行省略，`title` 放全名。它和切换条上的名字一致（`activeName`）。
- 成本：`formatUsd(total.costUsd)`；`--font-mono` / 600 / `--text`；未定价有 `†`（`--text-tertiary`）。
- 分支数：`{namedCount} 个分支`；数字 mono / 600 / `--text`，量词 `--fs-xs` / `--text-tertiary`。**这是全部命名分支数，不是可见行数。**
- PR 关联：`PR 关联 {percent}%`；百分比 = `prLinkedCostUsd / costUsd`，向下取整；`>0` 且 `<1%` 写 `<1%`；0 写 `0%`；分母是已定价成本。
- 隐私开关：`隐藏分支名` / `显示分支名`，行内文字按钮，`--fs-xs`；未隐藏 `--text-secondary`，隐藏后 `--text` / 600；`aria-pressed` 表示「已隐藏」。`title`：`隐藏分支名（截图时使用）` / `显示分支名`。
- 表头 `flex-wrap: wrap; row-gap: var(--sp-1)`；960 + 130% 下允许折成两行，表头长高，不横向溢出。
- 没有第二个窗口选择器、没有导出按钮、没有项目下拉。窗口唯一来源仍是页头。

### 1.4 列头与行几何

列（同一套 CSS Grid，列头与行共用）：

```
x: 0            2px 边 │ 8px 内距                         列尾
   [分支名 minmax(0, 1.45fr)] [成本 120px] [会话 56px] [PR minmax(0, 1fr)]
```

| 列 | 宽度 | 内容 |
| --- | --- | --- |
| 分支 | `minmax(0, 1.45fr)` | 截断后的分支名（mono / `--fs-sm` / `--text` / 500）或特殊行标签（sans / `--text-secondary` / 500） |
| 成本 | 120（固定） | 第一行 `$12.40`（mono / `--fs-sm` / 600 / `--text`）+ 右端 `26%`（mono / `--fs-xs` / `--text-tertiary`）；第二行 4px 成本条 |
| 会话 | 56（固定） | `9 次`（mono / `--fs-xs` / `--text-secondary`） |
| PR | `minmax(0, 1fr)` | `#397 #401 · PR 83%` 或 `无 PR`（mono 11px + sans 11px，可换行） |

- 行 `padding: 5px 8px 5px 10px`；`border-left: 2px solid transparent`（选中染色不改变内容盒宽）；`border-radius: var(--r-sm)`；`background: transparent`；`min-height: 34`。
- 列头 `padding: 0 8px 0 10px`，`--fs-xs` / `--text-tertiary`，`white-space: nowrap`；底部 1px `--border`；`aria-hidden="true"`（数值在行的可访问名里）。
- 分支名的可见 span：`overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0`。全名进 `title` / `aria-label`（未隐藏时）。**行本身不设 `overflow: hidden`**，否则焦点环会被裁。
- 成本条：轨道 4px 高、`--bg-active`、`--r-xs`；填充 `--text-secondary`、宽度 = `clamp(cost / maxBranchCost, 0, 1) * 100%`；`cost > 0` 时 `min-width: 1px`。轨道宽度 = 成本列宽（120），不随 `--font-scale` 缩放。它是「形」，不是字。
- 成本条的归一化是**本窗口成本最大的行**（含特殊行），不是项目总成本；百分比 `26%` 是**项目成本占比**。两个分母不同，脚注写明。这样做的好处：最大的一行总有一条满条，小于 1% 的行仍有数字。
- 会话列的 `次` 用 `--fs-xs` / `--text-tertiary`；列头写 `会话`，脚注定义「涉及会话；同一会话可出现在多行，不能相加」。
- PR 单元格：`display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px var(--sp-1); min-width: 0`。`#` 用 `--text-tertiary`，数字用 `--text-secondary`，`+N` 与 `PR 83%` 用 `--text-tertiary`。`无 PR` 用 `--text-tertiary`，**不用 `—`**——它是事实，不是缺数据。
- 特殊行：分支名列用 sans（不是 mono），标签 `HEAD（detached）` / `未标分支`；成本、会话、PR 列照常。特殊行在命名行之后，即使成本更高也不插队；成本条仍按同一 max 归一，所以「未标分支占了 40%」不会被藏起来。
- 行与行之间**不画横线**：行距 + 4px 成本条已经分隔；只有列头下方一条 1px `--border`。列头与表体之间不重复画线。特殊行组前加一条 1px `--border`，与命名分支分开。

### 1.5 详情条

表下、脚注上，默认常驻（选中最高成本分支）；`margin-top: var(--sp-2); border-top: 1px solid var(--border); padding-top: var(--sp-2)`。

**分支态**

```
feat/project-handoff    $12.40 · 2.6M token · 涉及 9 次会话 · 10-02 → 10-09
#397 $6.20 · 50%   #401 $4.10 · 33%   无 PR 的会话 5 次 · $2.10 · 17%
```

- 第一行：分支全名（`--fs-sm` / 600 / `--text`，`overflow-wrap: anywhere`）；右侧事实串（`--fs-xs` / mono / `--text-tertiary`），`flex-wrap: wrap; gap: 4px 8px`。成本 `--text` / 600，其余 tertiary。
- 活跃时间窗：`formatShortStamp(firstTs)`，`firstTs === lastTs` 时只写一个时刻；不写「0 毫秒」。
- 第二行：PR 按钮列表 + `无 PR 的会话`。每个 PR 按钮显示 `#397 $6.20 · 50%`（该 PR 在**本分支**的部分 + 占本分支已定价成本的比例）；`无 PR 的会话` 是纯文本，显示本分支中没有 PR 的**会话数**、已定价成本与占比——成本补集与「无 PR」的会话事实都要在屏幕上，不能只给钱不给会话。三者成本之和 = 100%（按已定价成本）。
- **详情条里的 PR 金额是「本分支的部分」，不是 PR 总额**：一个 PR 跨两个分支时，两行各显示自己那部分；点开 PR 态的第一行才是总额与 `分支拆分`。这一条写进脚注，避免读者把两行的 `$6.20` 相加去对 PR 总额。
- 没有 PR 时第二行写 `这个分支没有关联 PR 的会话。`（`--text-tertiary`），不画三个 0%。
- PR 按钮：行内文字按钮，`--text-secondary` / 500，下划线 `transparent`；hover `--text` + `currentColor` 下划线；选中（PR 态）`--accent` + 下划线；焦点环 `--ring`。没有背景块、没有边框。
- 分支成本为 0（有会话但无 usage）：第一行成本位写 `$0.00`，第二行写 `这个分支的记录都没有 usage，算不出成本。`；不把 0% 的 PR 条画成结论。

**PR 态**

```
PR #397    $10.30 · 占本项目 21% · 9 次会话 · 跨 2 个分支 · 日志记录，不判断是否合并    [返回分支]
分支拆分   feat/project-handoff $6.20 · 60%   feat/other $4.10 · 40%
```

- 第一行：`PR #397`（mono / 600 / `--text`），成本，项目占比（分母 = 项目已定价成本），会话数，`跨 N 个分支`；末尾一句 `日志记录，不判断是否合并`（`--text-tertiary`）。`返回分支` 是行内文字按钮（`--accent` / 500 / 下划线），`margin-left: auto`。
- 第二行：`分支拆分` 标签 + 每个分支的 `名称 $x · 占比`。占比的分母是**这个 PR 的总成本**，各项之和 = 100%。分支名在隐藏态用别名；未隐藏时用截断名 + `title` 全名，避免长名把详情撑爆。
- `跨 N 个分支` 包含 `未标分支` / `HEAD（detached）` 行（它们在拆分里显式出现）；不另造「桶」这个词。
- 选中 PR 后，表里含有这个 PR 的行加 `data-branch-related`，PR 数字文字升到 `--text` / 600；选中行自己的左缘仍是 `--accent`。这样「一个 PR 跨两行」在表上是可见的，不需要第二张排行榜。
- `返回分支` / `Escape`：回到之前选中的分支，保留表内选中；不重置滚动位置。

### 1.6 首屏预算

以 1400 × 900、页头 48、切换条 40、接续卡约 360 计：

| 段 | 高度 |
| --- | --- |
| 顶栏 | 48 |
| 页内距 + 页头 + 卡间距 | 12 + 48 + 12 |
| 项目切换条 | 40 + 12 |
| 项目接续 | 360 + 12 |
| **分支与 PR 顶边** | **约 528** |
| 分支与 PR（5 行、无 footer、脚注 2 行） | 约 350 |
| **底边** | **约 878** |
| 项目记忆顶边 | 约 890 |

- 5 行 + 无 footer 时整卡基本落在 900 首屏内，记忆卡露出一条边；有 footer 或两条特殊行时底边越线约 20–70px，页面滚动。
- 960 × 640：接续卡已占满首屏，本卡在首屏之外，随页面滚动。这是项目档既有的现实；**不为了首屏把分支行压成 3 行**——5 行是「看得到排名」的下限，更多用「显示全部」。
- 130%：整卡约 420–480，960 下更靠下；页面滚动，不压缩字号、不裁字。

### 1.7 脚注定稿

基础句（`--fs-xs / --lh-xs` / `--text-tertiary`，1400 宽约 3 行、960 宽约 4 行；不收起、不进 `title`）：

> 成本按定价快照逐条估算，不是账单；分支按记录归属，同一会话切过分支时会出现在多行，会话数不能相加。PR 按会话关联：一个会话多个 PR 时成本均分；详情条里的 PR 金额是它在本分支的部分，点开 PR 才看总额。只读日志里的 pr-link，不判断是否合并，不调用 GitHub。没有 gitBranch 记为「未标分支」，HEAD 记为「HEAD（detached）」；没有 pr-link 记为「无 PR」，不是错误。PR 只显示编号，URL 与仓库名不展示、不导出。

条件追加（按顺序拼在基础句之后）：

- 隐藏分支名 → `分支名已隐藏，显示为「分支 1」「分支 2」…（按成本从高到低编号）。`
- 有隐藏分支 → `另有 {N} 个命名分支未显示，点「显示全部」展开。`
- 有未定价记录 → `† {N} 条记录因模型未定价，未计入成本（{M} token）；占比分母是已定价成本。`
- 有「无 PR」会话 → `本窗口 {noPrSessions} 次会话没有 pr-link（共 {sessions} 次）。`
- 无命名分支时，`这个项目的记录都没有命名分支。` 放在表上方（§3），不在脚注重复。

- 金额、占比、token 的格式全部来自 `formatUsd` / `formatTokenCount`；脚注不重算，只排版模型给的文本。
- 脚注里的数字（未显示分支数、未定价记录数、无 PR 会话数）都来自模型，不在组件里数行。

---

## 2 分支与 PR 的关系（本卡的核心）

### 2.1 一张表，不是两张排行榜

| 方案 | 2 小时能读懂吗 | 关系还在吗 | 结论 |
| --- | --- | --- | --- |
| 两张排行榜（分支 Top N / PR Top N） | 能 | **不能**：读者无法知道某个 PR 落在哪一行分支，也无法把两套成本对上 | 拒绝 |
| 树（分支 → PR → 会话） | 勉强 | **假关系**：会话可跨分支、PR 可跨分支，树必须选一个父节点，另一个关系被藏掉 | 拒绝 |
| 桑基/二分图 | 难 | 在，但分支名长、边多，读数只能靠浮层；与「仪器面板」的表格语言不符 | v1 不做 |
| **分支表 + 行内 PR 覆盖 + 详情条** | 能 | **在**：分支是主维度，PR 是行内的第二读数；详情条给出两个方向 | **采用** |

- 分支维度是**成本的分区**：所有命名分支 + 特殊行的成本之和 = 项目成本（已定价部分）。所以它适合做行。
- PR 维度不是分区：PR 成本是「有 PR 的会话」的子集，同一个会话的多个 PR 还要均分。所以它不适合做第二张表，适合做**每行的覆盖率 + 详情**。
- 一张表让两个维度共享同一行；读者先看「哪个分支最贵」，再看「这行的钱有多少是 PR 带来的」，最后点开详情看「哪个 PR 分走了多少」。这条阅读路径不需要在两个列表之间来回找。

### 2.2 行里的三个读数

| 读数 | 值 | 分母 | 形态 |
| --- | --- | --- | --- |
| 成本 | `formatUsd(costUsd)` | 无（绝对值） | 600 mono `--text` |
| 占比 | `costUsd / total.costUsd` | 项目已定价成本 | `26%` / `<1%` / `0%` |
| PR 覆盖 | `prLinkedCostUsd / costUsd` | **本行**已定价成本 | `PR 83%` / `无 PR` / `—` |

- 成本条的长度 = `costUsd / maxBranchCost`（**行间比较**）；占比 = `costUsd / total.costUsd`（**项目内份额**）；PR 覆盖 = `prLinkedCostUsd / costUsd`（**行内构成**）。三个分母各司其职，脚注逐条写明。
- 不把「PR 覆盖」画成第二根条：一根条已经承担「行间比较」，第二根条会让人以为有两套成本。PR 覆盖用文字，精确且不抢。
- `无 PR` 是 `prLinkedCostUsd === 0` 且 `costUsd > 0` 时的写法；`—` 只在 `costUsd === 0`（没有可分摊的成本）时出现。两者都不是错误，不用语义色。

### 2.3 为什么「无 PR」不做成一行

如果把「无 PR 的会话」做成表里的一行：

- 它的成本已经在所属分支行里计过；再做一行，合计会大于项目成本，读者会以为发现了第二笔钱。
- 它没有分支名，放在分支表里会与「未标分支」混淆。
- 它会诱导读者把它和分支行比较，但它不是同一个维度的分区。

正确表达是**补集**：每行的 `PR 83%` 已经说明剩下 17% 没有 PR；表头 `PR 关联 62%` 是项目级补集；详情条把它写成 `无 PR 的会话 5 次 · $2.10 · 17%`。三处都能复算，且没有一笔钱被算两次。没有 PR 的**会话数** = `total.sessions - total.prLinkedSessions`（一个会话只要有一个 PR，它在所有分支上的记录都算 PR 关联，所以这个差值是准确的，不会把「有 PR 会话」重复减）。

### 2.4 跨分支、跨 PR 的文案

| 事实 | 文案 / 处理 |
| --- | --- |
| 一个会话切过两个分支 | 两行都计入「涉及会话」；成本按记录各归各的。脚注：`同一会话切过分支时会出现在多行，会话数不能相加。` |
| 一个分支有多个 PR | 行内最多显示 3 个 `#N` + `+N`；详情条列出全部，按成本降序。 |
| 一个 PR 跨两个分支 | PR 详情第二行 `分支拆分` 列出各部分与占比；表里两行都显示这个 `#N`，选中 PR 时两行都加 `data-branch-related`。 |
| 一个会话关联多个 PR | 成本在 PR 之间均分；PR 详情不写「独占」。脚注：`一个会话多个 PR 时成本均分。` |
| PR 只关联部分会话 | 表头 `PR 关联 62%` 与每行的 `PR 83%` 就是剩余部分；不把「没有 PR」说成「没有交付」。 |
| PR 是否合并 | **不判断**。PR 详情写 `日志记录，不判断是否合并`；脚注同义。 |

---

## 3 无分支、无 PR 与空态

| 状态 | 条件 | 渲染 | 文案 |
| --- | --- | --- | --- |
| 没有项目 | `activeKey` 为 null 或 inputs 为空 | **组件返回 null** | 不渲染第三张卡；接续卡/记忆卡各自的空态已经在说话 |
| 没有命名分支 | 命名分支 0 个，特殊行 > 0 | 卡照渲染；表里只有存在的特殊行（`未标分支` / `HEAD（detached）`，有哪个显示哪个） | 表上方一句 `这个项目的记录都没有命名分支。`（`data-probe="branch-empty" data-branch-empty="no-branch"`） |
| 有 detached HEAD | `gitBranch === "HEAD"` 且 >0 | 独立行，排在命名行之后、`未标分支` 之前 | 行标签 `HEAD（detached）`；脚注定义 |
| 无 PR | 没有任何会话记录到 `pr-link` | 卡照渲染；每行 PR 位 `无 PR`；表头 `PR 关联 0%` | 脚注：`本窗口没有会话记录到 pr-link；这不代表没有提过 PR，只代表日志里没有。` |
| 无分支且无 PR | 上面两条同时成立 | 卡照渲染；只有存在的特殊行 + `无 PR` | 表上方的 no-branch 句 + 脚注的 no-PR 句；不是空卡 |
| 没有可计算成本 | 没有 usage，或所有 usage 的模型都未定价 | 卡照渲染；表与详情不画 | `EmptyState size="inline"`：`这个项目在窗口内没有可计算的成本`；描述见下 |
| 没有成本但 token 有 | 全部未定价 | 同上 | 描述：`{N} 次会话有 usage，但模型都没有定价；成本不可归因。` |
| 完全没有 usage | 有记录、无 usage | 同上 | 描述：`{N} 次会话有记录，但没有 usage 字段。` |
| 扫描中 | inputs 还不完整 | 卡照常随 inputs 增长；不造骨架 | 与接续卡同源，页面进度行已经在说话 |

- **无分支不是空态**：`未标分支` 行有成本、会话、PR，是这张卡要回答的一部分。把它藏起来会让占比失真。
- **无 PR 不是空态**：它是每行覆盖率的补集，表照常渲染。只有整卡没有成本时才用 `EmptyState`。
- 特殊行（detached / unlabeled）**永远排在命名行之后**，不参与「显示全部」的 5 行上限，也不参与别名编号；它们有就显示。
- 无成本态不渲染表，因此也没有隐私开关（没有分支名可隐藏）；表头读数写 `成本不可计算`，不写 `$0.00`。

---

## 4 分支名截断与隐私

### 4.1 截断规则

分支名是**可能长、可能含客户信息**的数据；截断要保留「类型前缀 + 末段」，不能只砍尾巴。

`formatBranchLabel(name)`（纯函数，码位截断）：

| 条件 | 结果 | 例 |
| --- | --- | --- |
| 码位数 ≤ 32 | 原样 | `feat/add-project-handoff` |
| 有 `/` 且前缀 ≤ 12 | 前缀（含 `/`）+ `…` + 最后 18 个码位 | `feat/acme-corp-internal-billing-migration` → `feat/…billing-migration` |
| 无短前缀 | 前 12 个码位 + `…` + 最后 18 个码位 | `release-2026-12-customer-acme` → `release-202…customer-acme` |

- 表格里的名字列还有 CSS `text-overflow: ellipsis` 作为第二道保险（130% 下 32 个字符可能仍超列宽）；两道截断都不改变数据。
- 完整名字（未隐藏时）进 `title`、`aria-label`、详情第一行；详情允许换行，不截断。
- 特殊行标签（`未标分支`、`HEAD（detached）`）不截断；它们短且不是敏感分支名。
- 不显示 commit SHA、仓库路径或 `refs/heads/` 前缀。

### 4.2 「隐藏分支名」开关

- 位置：表头右侧，`隐藏分支名` / `显示分支名` 的行内文字按钮；`aria-pressed` = 已隐藏；`data-probe="branch-privacy-toggle"`。
- 默认关闭（用户平时要看到分支名）。选择写入 `localStorage`（键 `cca-branch-names-hidden`，值 `"on"` / 缺省），与 `cca-theme` / `cca-accent` 同一种本地设置；`localStorage` 不可用时按关闭处理，不报错。
- 开启后，**所有命名分支**（表格、详情、PR 分支拆分、live region、`title`、`aria-label`）替换为稳定别名：
  - `分支 1`、`分支 2`…按**全部命名分支的成本降序**编号（并列按 `label` 码位序）；特殊行不编号。
  - 别名基于**完整**命名分支列表，不是当前可见的 5 行；展开「显示全部」不会重新编号。
  - 切换窗口导致成本顺序变化时，别名可以变；别名不是持久身份，只是这一次展示的代号。
- **无分支名泄漏**：隐藏时不能只在可见文本里替换。必须同时保证：
  - 行 / 详情 / PR 拆分的可见文本；
  - `title` 属性；
  - `aria-label`；
  - `data-branch-row` 等 `data-*`（用 `branch:1` 这种排名键，不用原名）；
  - live region 的播报；
  - 脚注与空态文案（不能为了说明而举真实分支名）。
  组件测试要断言 `container.innerHTML` 不含夹具里的原始分支名。
- 特殊行（`未标分支` / `HEAD（detached）`）不隐藏：它们不是客户分支名，隐藏反而让「无分支」失真。
- 隐藏状态下，PR 编号仍显示（`#397`）；PR URL 与仓库名本来就不渲染，见 §4.3。

### 4.3 导出与截图：本轮的选择

**结论：分支名不进入任何导出物；本卡不加入现有快照。**

- `usageSnapshot.ts`（HTML 快照）明确「不含项目卡片」；本卡属于项目卡片，沿用这句话，不新增一段。`usageSnapshotJson.ts` 本来就只有六个数字，更没有分支维度。因此**分支名与 PR URL 没有导出出口**，不是靠开关去补救。
- 如果将来要把本卡加入快照，必须先复用本节的隐私开关，并在导出时**强制**使用别名（默认隐藏），不能沿用用户屏幕上的「显示」状态；否则一次导出就把客户分支名写进了文件。
- 截图基线：
  - `docs/screenshots` 里的**所有**分支卡截图（含整页 `memory`）必须在**隐藏态**拍摄；截图脚本先点 `data-probe="branch-privacy-toggle"` 或预置 `cca-branch-names-hidden=on`。
  - 截图夹具的分支名用合成名字（`feat/example-checkout`、`fix/example-timeout`），即使开关失效也不会把真实客户名写进仓库。
  - 需要审阅「显示态」的视觉时，只在本地用合成夹具截图，不提交；或者用组件测试的 DOM 断言代替。
- PR URL：解析层可保留 `url` 供未来「复制链接」使用，但 `BranchAttributionPanel` 的 props 与模型里**没有** URL；界面上没有任何 `<a href>`、没有复制按钮。`prRepository` 只做去重键，不渲染。脚注写明：`PR 只显示编号，URL 与仓库名不展示、不导出。`

### 4.4 隐私验收的硬断言

- 隐藏态下 `container.innerHTML` 不含原始分支名（用长且唯一的夹具名验证），也不含 `refs/heads/`。
- 隐藏态下每个行的 `title`、`aria-label`、`data-branch-row` 都不含原名；详情与 PR 拆分的文本用别名。
- 截图脚本产出的 PNG 不包含原始分支名；`views.json` 的 `memory` / `memory-branches` 都是隐藏态。
- 任何导出路径（HTML / JSON / Markdown / CSV）都不出现分支名、PR URL、仓库名。CSV 导出当前不含项目维度；如果未来加，按本节同一条规则。

---

## 5 交互与可达性

### 5.1 悬停

- 行：`background: var(--bg-hover)`；指针 `pointer`；原生 `title` = `{全名或别名} · $12.40 · 26% · 涉及 9 次会话 · PR #397 #401（覆盖 83%）`。**不改变**详情条，避免指针扫过时下方文字闪烁。
- 成本条：无独立交互；`title` 由行承担。
- PR 单元格里的 `#397` 是文字，不是按钮；hover 不单独变色（整行已经变色）。详情条里的 PR 按钮才有独立的 hover。
- 表头 / 列头 / 脚注：无交互。

### 5.2 点击与选中

- 点击行：选中该分支，详情条切回分支态；**列表获得键盘焦点**（调用 `focus({ preventScroll: true })`），方向键立即可用；不把焦点移到详情。
- 点击已选中的行：保持选中，不取消；始终有一行被选中，详情条不会空。
- 点击详情条里的 PR：详情条切到 PR 态；该 PR 触达的所有行加 `data-branch-related`，PR 数字文字升到 `--text` / 600；选中的分支行左缘仍是 `--accent`。
- 点击 `返回分支` 或按 `Escape`（PR 态）：回到之前的选中分支；保留列表的滚动位置。
- 点击「显示全部」：显示全部命名分支；若当前选中的命名分支被折叠隐藏，选中回落到**可见的最高成本命名分支**（没有命名分支时回落第一个特殊行）。再点「只看成本最高的 5 个」同理。
- 点击隐私开关：只换名称，不改变选中、排序、详情结构、滚动位置；live region 播报一次。
- 切换项目 / 窗口 / 数据：重置为成本最高的命名分支（或第一个特殊行）；折叠回 5 行；关闭 PR 态；隐私开关保留（它是全局视图设置，不随项目变）。

### 5.3 键盘

**整个分支列表一个 Tab 止点**（与接续轨道同款，避免 8 行 × 每行多个可聚焦元素）。

| 键 | 行为 |
| --- | --- |
| `ArrowUp` / `ArrowDown` | 上一 / 下一行；选中、详情条、live region 一起更新；`preventDefault` |
| `Home` / `End` | 跳到第一行 / 最后一行（含特殊行） |
| `Tab` | 不拦截；下一个停点是「显示全部」footer（若有），再下一个是详情条的 PR 按钮 / `返回分支` |
| `Escape` | PR 态下返回分支态；分支态下不拦截（本卡没有可取消的浮层） |
| `Enter` / `Space` | 不接管：列表没有「打开」动作，避免与页面滚动冲突 |

- 方向键移动后 `scrollIntoView({ block: "nearest" })`；不做平滑动画。
- 行点击与方向键共用同一个 `selectedId`；不存在「键盘游标」与「选中」两套状态。
- 隐私开关、「显示全部」footer、详情条的 PR 按钮 / `返回分支` 都是独立的 Tab 停点，使用原生 `<button>`。
- 列头不进 Tab 序（`aria-hidden`）；行内没有嵌套按钮（PR 数字是文字），所以列表只有一个焦点。

### 5.4 焦点环

- 列表 `:focus-visible` 时，选中行画 `outline: var(--focus-ring-width) solid var(--ring)`，`outline-offset: var(--focus-ring-offset)`，圆角 `--r-sm`。
- 列表外层 `:focus { outline: none }`，避免浏览器默认 outline 与行环重复。
- 行内文字截断不影响环：环画在行盒上，行高 ≥ 34，左右有 8–10px 内距，上下有 5px；卡片体内距 12，不会裁切。
- 隐私开关、footer、PR 按钮、`返回分支` 的环同全站控件。
- 焦点离开列表：环消失，选中与详情保留。

### 5.5 ARIA 与探针

| 探针 | 挂在哪 | 值 |
| --- | --- | --- |
| `data-probe="branch-attribution"` | 卡片根 | 固定 |
| `data-branch-hidden` | 卡片根 | `"true"` / `"false"` |
| `data-no-branch` | 卡片根 | `"true"` 当命名分支为 0 |
| `data-no-pr` | 卡片根 | `"true"` 当没有 pr-link |
| `data-probe="branch-total-cost"` | 表头成本 | 固定 |
| `data-probe="branch-pr-coverage"` | 表头 PR 关联 | 固定 |
| `data-probe="branch-count"` | 表头分支数 | 固定 |
| `data-probe="branch-privacy-toggle"` | 隐私开关 | 固定 |
| `data-probe="branch-list"` | listbox | 固定 |
| `data-branch-row` | 每个行 | `branch:1` / `branch:2` … / `special:detached` / `special:unlabeled`（**不含原名**） |
| `data-branch-selected` | 选中行 | 存在即选中 |
| `data-branch-related` | 被选中 PR 触达的行 | 存在即相关 |
| `data-branch-cost` | 每行 | 原始 USD 数值（测试用） |
| `data-branch-sessions` | 每行 | 涉及会话数 |
| `data-branch-pr-coverage` | 每行 | 整数百分比或 `none` |
| `data-probe="branch-detail"` | 详情条 | 固定 |
| `data-probe="branch-detail-pr"` | 详情里的每个 PR 按钮 | 固定 |
| `data-probe="branch-detail-nopr"` | 无 PR 会话行 | 固定 |
| `data-probe="branch-pr-back"` | 返回分支 | 固定 |
| `data-probe="branch-toggle"` | 显示全部 / 收起 | 固定 |
| `data-probe="branch-empty"` | 无分支说明 | `data-branch-empty="no-branch"` |
| `data-probe="branch-cost-empty"` | 无成本空态 | `data-branch-empty="no-cost"` |
| `data-probe="branch-live-region"` | 视觉隐藏的 live region | 固定 |

- 卡片：`Panel ariaLabel="分支与 PR"` → `region`「分支与 PR」。
- 列表：`role="listbox" aria-label="分支成本（可交互）" tabIndex={0}`、`aria-activedescendant={选中行 id}`、`aria-describedby={键盘说明}`。
- 行：`role="option"`、`id`、`aria-selected`、`aria-label` =
  - 命名分支：`{全名或别名}，成本 $12.40，占 26%，涉及 9 次会话，2 个 PR，PR 覆盖 83%`；
  - 无 PR：`…，没有关联 PR`；
  - 未定价：`…，含未定价记录`；
  - 特殊行：`未标分支，…` / `HEAD（detached），…`。
- 详情：`role="group" aria-label="分支详情"` / `"PR 详情"`；PR 按钮的可访问名包含可见的 `#397`、成本、占比（Label in Name）。
- 隐私开关：`<button type="button" aria-pressed={hidden}>`，可见文字即动作（`隐藏分支名` / `显示分支名`）。
- 列头 `aria-hidden="true"`：读屏靠行的 `aria-label`，不重复念列头。
- 没有额外 landmark；一个 `region` 足够。

### 5.6 live region

视觉隐藏的 `role="status" aria-live="polite"`，只在**选中变化、展开/收起、隐私切换**时播报：

- 分支：`已选分支 {别名或全名}：成本 $12.40，占 26%，涉及 9 次会话，2 个 PR，PR 覆盖 83%。`
- 无 PR：`已选分支 …：成本 …，占 …，涉及 9 次会话，没有关联 PR。`
- PR：`已选 PR #397：成本 $10.30，占本项目 21%，9 次会话，涉及 2 个分支；不判断是否合并。`
- 展开：`已显示全部 8 个分支。` / 收起：`只看成本最高的 5 个分支。`
- 隐私：`已隐藏分支名，分支显示为「分支 1」「分支 2」…` / `已显示分支名。`
- 悬停不播报；点击行后焦点在列表，方向键移动才播报。

---

## 6 颜色

### 6.1 全卡颜色表

| 部件 | 令牌 | 规格 |
| --- | --- | --- |
| 卡面 / 表头 | `--bg-subtle` | `Panel` 原语 |
| 列头 | `--text-tertiary` | `--fs-xs` |
| 分支名（命名） | `--text` / 500 | mono；hover/选中不变 |
| 特殊行标签 | `--text-secondary` / 500 | sans，与真分支名区分 |
| 成本 | `--text` / 600 | mono / tabular-nums |
| 占比、PR 覆盖 | `--text-tertiary` | mono 11px |
| 成本条轨道 | `--bg-active` | 4px 高；不随字号缩放 |
| 成本条填充 | `--text-secondary` | 单色墨阶，**不借 `--chart-*` / `--cat-*`** |
| 会话数 | `--text-secondary` | mono |
| PR 数字 | `--text-secondary`；`#` / `+N` `--text-tertiary` | mono |
| `无 PR` / `—` | `--text-tertiary` | 事实，不是错误；不用 `--warning` / `--danger` |
| 选中行底 | `--bg-hover` | 与列表 hover 同款 |
| 选中行左缘 | `--accent` 2px | 与接续节点同款 |
| PR 相关行 | `--border-strong` 2px 左缘 | 与选中行的 `--accent` 区分 |
| 焦点环 | `--ring` / `--focus-ring-width` | 高对比度 3px 自动 |
| 隐私开关 / 显示全部 | `--text-secondary` / `--accent` | 行内文字按钮 |
| 脚注 | `--text-tertiary` | `--fs-xs` |
| `†` | `--text-tertiary` | 只染符号，不染整行 |

- `tokens.css` 零 diff；模块 CSS 里没有十六进制颜色。
- 没有 `--warning` / `--danger` / `--success` / `--chart-*` / `--cat-*`。理由见 §6.4。
- 没有 `opacity` / `fill-opacity` / `color-mix` / `box-shadow`。
- 颜色不是唯一通道：选中还有左缘 + 底色；PR 覆盖有文字；无 PR 有文字；未定价有 `†` + 脚注；焦点有环。

### 6.2 深色

- 成本条轨道 `--bg-active` #2a2e34、填充 `--text-secondary` #b4bcc6 在面板 #14161a 上；填充约 8:1，轨道作为「未达」可见。
- 特殊行标签 `--text-secondary` 8:1；`无 PR` / 占比 `--text-tertiary` 约 5.5:1。
- 选中行 `--bg-hover` #212429 与面板 #14161a 形成一档台阶；左缘 `--accent` #7fa8ff 可见。
- 表头与列头的发丝线 `--border` 在深底偏淡，但列头文字与行距承担分组；不额外加深边框。
- 没有 `@media (prefers-color-scheme)`：主题由 `data-theme` 决定。

### 6.3 高对比度

- 成本条轨道 `--bg-active`（浅 #d8e0ea / 深 #343434）、填充 `--text-secondary`（浅 #1f2b3a / 深 #dcdcdc），两套主题下都 ≥ 7:1。
- 选中行左缘 `--accent`（浅 #0b3f9c / 深 #8ab4ff），相关行 `--border-strong` 实色（#3f4854 / #9e9e9e）。
- 焦点环 3px（由 `--focus-ring-width` 自动给），`--focus-ring-offset` 2px。
- `无 PR` / `†` / 占比 `--text-tertiary`（浅 #33414f / 深 #c4c4c4）仍 ≥ 7:1。
- 不依赖色相：选中靠左缘 + 底色；PR 相关靠左缘 + 字重；未定价靠 `†` + 脚注；焦点靠环。

### 6.4 为什么整卡零语义色

- **成本不是「确定的正常读数」**，所以不用 `--success` 给绿条；它也不是错误或非确定信息，所以不用 `--danger` / `--warning`。成本条是**数据**，用墨阶。
- **无 PR 不是「非确定信息」**：日志明确没有 `pr-link`，这是确定的事实；用 `--warning` 会把它说成「数据可疑」。
- **未定价是唯一接近 `--warning` 的东西**，但本卡选择 `†` + 脚注而不是染色：金额位已经有「部分已知」的文字，再染琥珀会让整个分支行读成警报，而这一行可能只是用了一个新模型。
- **PR 未合并不是本卡能判断的事**：不写「未合并」、不给红/绿，避免把「日志没记」说成「没交付」。
- 结果：整卡只有墨色、`--accent`（选中/链接/焦点）和 `--ring`。颜色仍然只出现在数据上，且不在数据上做判断。

---

## 7 响应式与字号档

### 7.1 宽度 960

- 内容区约 636。四列：分支 `minmax(0, 1.45fr)` + 成本 120 + 会话 56 + PR `minmax(0, 1fr)`；列距 8×3 = 24；左右内距 18；固定部分 218，剩余约 418 分给分支与 PR。
- 960 下分支名可用约 210–230px（100%），中段截断 + CSS ellipsis 双重保险；PR 单元格可换行，行高从 34 长到 40–50，不裁字。
- 表头读数 + 隐私开关：项目名最大 160、成本约 60、分支数约 60、PR 约 90、开关约 70，加 gap 与内距约 500 < 636；仍放不下时表头折两行，长高。
- 详情条：分支全名 + 事实串允许换行；两行变三行时整卡长高，不压缩字号。
- 不出现页面级横向滚动；列表不横向滚动。分支名与 PR 单元格各自 `min-width: 0`。
- 极窄（浏览器 e2e < 900px）：行改成两行栅格——

  ```
  feat/project-handoff                         $12.40
  ▓▓▓▓▓▓▓░░ 26% · 9 次 · #397 #401 · PR 83%
  ```

  列变成 `minmax(0, 1fr) auto`，会话与 PR 并到第二行；详情条同样折行。桌面最小 960 不触发，这是给浏览器测试与未来尺寸的兜底。

### 7.2 130% 字号档

| 位置 | 100% | 130% | 防护 |
| --- | --- | --- | --- |
| 分支名 | 12px，约 30 个拉丁字符 | 15.6px，约 23 个 | 中段截断 32 + CSS ellipsis；全名在 title/aria |
| 成本 | 12px mono，`$12.40` 约 42 | 15.6px，约 55 | 成本列 120 固定；`$` 与数字不拆行 |
| 占比 / 覆盖 | 11px，`26%` 约 22 | 14.3px，约 29 | 右对齐，与成本同一行 |
| 会话 | 11px，`9 次` 约 22 | 14.3px，约 29 | 列宽 56 固定 |
| PR | 11px，`#397 #401 · PR 83%` 约 145 | 14.3px，约 189 | PR 列可换行，行高自己长；不裁字 |
| 行高 | 34 | 40 | `min-height`，不写死 height |
| 成本条 | 4px | **4px（不缩放）** | 图形是「形」，不跟 `--font-scale` |
| 详情条 | 57 | 68 | 两行 → 三行时继续长高 |
| 整卡 | 约 350–400 | 约 420–480 | 不设 max-height，页面滚动 |
| 表头 | 40 | 40–64 | 读数与开关可折行 |

- **最容易破的三处**：分支名列写死宽度（130% 下裁字）→ 必须 `minmax(0, 1fr)`；PR 单元格不换行（`#397 #401 · PR 83%` 撞出卡片）→ 必须 `flex-wrap`；成本列按 100% 定宽（130% 下 `$123.45` 与 `26%` 挤在一起）→ 120 是按 130% 量出来的固定值，不再随字号缩。
- 130% 下**不减少可见行数**：5 行是数据/密度规则，不是字号妥协；要更多用「显示全部」。
- 130% 下中段截断 + CSS ellipsis 更早发生，但全名仍在 `title` / `aria-label`（未隐藏时）与详情条，信息不丢。

### 7.3 深色 / 高对比度

- 组件里没有主题分支，全部由令牌承担。
- 深色：轨道与填充同一墨阶的两档，选中行靠 `--bg-hover` + `--accent` 左缘；`无 PR` / `†` 的 tertiary 仍可读。
- 高对比度：轨道 / 填充 / 选中左缘 / 相关左缘 / 焦点环全部换成实色或 3px 环；不依赖半透明。
- 个性化强调色只影响 `--accent` / `--ring`（选中左缘、链接、焦点环），不会带走墨色与成本条。

---

## 8 验收清单

### 8.1 单元测试（`branchAttribution.test.ts`）

- [ ] 归一：`refs/heads/feat/x` → `feat/x`；大小写不改；`HEAD` → `detached`；空 / 缺失 → `unlabeled`；三者分组不混。
- [ ] 窗口：起点 `addLocalDays(dayStartOf(now), -(days - 1))`；`>= startTs` 含、`< startTs` 不含；**不另设右界**，与 `aggregateRange` 同口径；DST 日不位移（用 `addLocalDays`）。
- [ ] 记录级归属：同一会话的记录落在 A/B 两分支 → 两行成本分别等于各自记录之和；两行 `sessions` 都包含该会话；分支成本之和 = 项目成本；分支会话数之和 ≥ 项目会话数（不相等是预期）。
- [ ] 缺失记录级分支不回填：会话首分支是 `feat/x`，某条记录没有 `gitBranch` → 该记录进 `unlabeled`，不进 `feat/x`。
- [ ] 成本：逐记录 `estimateCost`；与「按模型汇总后计价」的页面夹具逐分相等；`token` 四计数之和；`records` / `sessions` 不受 usage 缺失影响。
- [ ] 未定价：部分记录未定价 → `known=false`、`unpricedRecords` / `unpricedTokens` 正确、`costUsd` 只是已定价子集；全未定价 → 无成本态（不产出带 `$0.00` 的排行）；有 token 无 usage → 成本 0、`known=true`。
- [ ] PR 关联：会话有 1 个 PR → 其全部记录成本归该 PR；有 2 个 PR → 每 PR 各得一半；Σ PR 成本 = `prLinkedCostUsd`（浮点用 `toBeCloseTo`）；PR 跨两分支 → `branches[]` 两部分之和 = PR 总成本。
- [ ] PR 去重：同 `(repository, number)` 的重复 `pr-link` 只留一条；同 number 不同 repository → 两条，标签 `#397` / `#397（2）`；无 `prNumber` 的链接不进。
- [ ] PR 与窗口：只有窗口内记录的会话才把 PR 计入；会话不在窗口内 → PR 不出现；PR 的 `sessions` 去重。
- [ ] 排序：命名分支成本降序 → token 降序 → label → key；特殊行 `detached` 在 `unlabeled` 前；PR 成本降序 → 会话降序 → number；同一输入两次完全一致。
- [ ] 别名：按全部命名分支的成本降序编号；并列按 label；展开/收起不改变编号；特殊行无别名；隐藏态文本中不出现原名（模型层可断言 alias 表）。
- [ ] 截断：≤32 原样；长名保留前缀 + `…` + 最后 18 码位；码位截断不切断代理对；`HEAD（detached）` / `未标分支` 不截断。
- [ ] 空态：0 命名分支 + unlabeled >0 → 表有 special 行、`no-branch` 标记；无 PR → `data-no-pr` 可从模型推出；无 usage / 全未定价 → no-cost。
- [ ] 文本：无 `NaN` / `Infinity` / `undefined`；无绝对路径；无 PR URL；无仓库名；无 `refs/heads/`；金额 / 百分比 / token 格式走既有 `format*`。
- [ ] 解析：记录级 `gitBranch` 逐条保留（同一会话切分支时两条记录值不同）；`pr-link` 进 `prLinks` 且**不再出现在 `unknownTypeCounts`**；同 `(repository, number)` 去重；缺 `prNumber` 的不收；`refs/heads/` 只在显示层剥掉。
- [ ] 缓存：若改磁盘 metadata cache，`version` 3→4、旧条目清空重建，不把 head-only 的缺字段当「没有 PR」；若不改，PR 的完整解析路径有测试覆盖。内存 `sessionParseCache` 的旧条目按 mtime/size 失效，不额外升版。
- [ ] 确定性：不读 `Date.now()`；`now` 只参与窗口起点。

### 8.2 组件测试（`BranchAttributionPanel.test.tsx`）

- [ ] 渲染 `region`「分支与 PR」；`data-probe="branch-attribution"`；行数 = 可见命名分支（默认 5）+ 特殊行；`data-branch-row` 是 `branch:1…` / `special:*`，**不含原名**。
- [ ] 默认选中成本最高的命名分支；没有命名分支时选中第一个特殊行；详情条显示成本、token、涉及会话、时间窗、PR 列表 / `无 PR`。
- [ ] 成本 / 占比 / 会话 / PR 覆盖的文案与夹具一致；`PR 关联 62%` 的分子分母可在表头与详情复算。
- [ ] 行内最多 3 个 PR + `+N`；详情列出全部；PR 按钮显示 `#397 $6.20 · 50%`。
- [ ] 点 PR → PR 态：`PR #397`、项目占比、会话数、分支拆分；相关行有 `data-branch-related`；`返回分支` / `Escape` 返回，焦点仍在列表 / 之前的按钮。
- [ ] `显示全部` → 全部命名分支；`只看成本最高的 5 个` → 回到 5；被折叠的选中项回落到最高成本可见行；footer 的 `另有 N 个` 数字正确。
- [ ] 键盘：列表只有一个 `tabIndex=0`；`ArrowUp/Down`、`Home/End` 移动；`aria-activedescendant` 跟随；`Enter` / `Space` 不拦截；`Escape` 只在 PR 态生效。
- [ ] 隐私开关：点击后 `data-branch-hidden="true"`；表格、详情、PR 拆分、`title`、`aria-label`、live region 全部用别名；`container.innerHTML` 不含原始夹具分支名；再点恢复原名。
- [ ] 无分支夹具：`data-no-branch="true"`，表里有 `未标分支`，没有 `branch:1`；表上方有 no-branch 句。
- [ ] 无 PR 夹具：每行 `无 PR`，表头 `PR 关联 0%`，脚注有 no-PR 句；**不**渲染 `branch-cost-empty`。
- [ ] 无成本夹具：`data-probe="branch-cost-empty"`，没有列表、没有隐私开关；描述区分「没有 usage」与「全未定价」。
- [ ] 未定价夹具：行成本位有 `†`，脚注有 `N 条记录`；没有 `--warning` 颜色。
- [ ] CSS：模块 CSS 剥注释后无十六进制、无 `--warning` / `--danger` / `--success` / `--chart-` / `--cat-` / `color-mix` / `opacity` / `box-shadow`；行无固定 `height`；没有卡内纵向滚动容器。
- [ ] 130%：根元素加 `--font-scale: 1.3`，分支名不撑出列、PR 换行、表头不横向溢出、成本列不挤行；成本条仍是 4px。
- [ ] 960：无页面横向溢出；详情条折行不裁字。

### 8.3 e2e（Chromium + WebKit）

- [ ] 新夹具 `branchScenario()`：一个项目、5 个命名分支（含一个 >32 字符的长名、一个无 PR、一个 2 PR）；一个会话跨两分支；一个 PR 跨两分支；一个会话关联 2 个 PR；一条 `HEAD` 记录；一条无 `gitBranch` 记录；一条未定价模型记录；成本各不相同。
- [ ] `memory` 档选中该项目：`[data-probe="branch-attribution"]` 可见；行数、`data-branch-row`、成本、`PR 关联` 与夹具一致；`无 PR` 出现在正确的行。
- [ ] 成本可复算：表头成本 = 各行已定价成本之和；表头 `PR 关联` 的百分比 = 详情里 PR 部分之和 / 表头成本；行内 PR 覆盖 = 详情 PR 部分之和 / 行成本。
- [ ] 点 PR → PR 态；`跨 N 个分支` 与拆分列表一致；相关行高亮；`Escape` / `返回分支` 返回。
- [ ] 隐私开关：关闭时原始分支名可见；开启后所有可见文本、`title`、`aria-label`、详情、拆分、`data-*` 都没有原名；用 `page.locator('[data-probe="branch-attribution"]').innerHTML()` 断言不含夹具分支名。
- [ ] 键盘：Tab 进入列表；方向键 / Home / End；焦点环在选中行；PR 按钮与 `返回分支` 可 Tab 到达。
- [ ] 无分支 / 无 PR / 两者皆无 / 无成本四个夹具分别走对应态，不抛错。
- [ ] 130%：行、表头、详情不重叠；PR 换行；无横向溢出；成本条仍是 4px。
- [ ] 深色 / 高对比度：切主题后成本条、选中左缘、相关左缘、`无 PR`、`†` 都可辨；模块无语义色（组件测试守）。
- [ ] 窗口切 7 / 30 / 90：卡片重算；选中的分支若消失，回落到最高成本行；隐私开关状态保留。

### 8.4 截图与真机

- [ ] `docs/screenshots/views.json` 新增 `memory-branches`（表格 + 详情）与 `memory-branches-pr`（PR 态），**都拍隐藏态**；`memory` 整页截图也先开隐藏。
- [ ] `web/e2e/screenshots.spec.ts` 增加两个 `declareView`，用 `branchScenario()`；截图前点 `[data-probe="branch-privacy-toggle"]`；元素截图目标 `[data-probe="branch-attribution"]`；light/dark × Chromium/WebKit。
- [ ] `memory` 整页 4 张 PNG 因新增卡片重出；`memory-handoff` 元素截图若卡片本身不变可保留，但要在 PR 里说明。
- [ ] `docs/screenshots/manifest.json` 哈希更新；`./scripts/check-screenshots.sh` 通过。
- [ ] `./scripts/gui-test.sh --build` 全绿；用量页「项目」档 960×640 无横向溢出、无卡内纵向滚动条；本机日志没有分支/PR 时走 no-branch / no-PR 态，不报错。
- [ ] 截图产物与仓库里不出现真实分支名、PR URL、仓库名。

### 8.5 门禁与红线

- [ ] `tokens.css` 零 diff；`BranchAttributionPanel.module.css` 无十六进制颜色。
- [ ] 没有引用 `--chart-*`、`--cat-*`、`--warning`、`--danger`、`--success`；整卡零语义色。
- [ ] 没有 `color-mix`、`opacity` / `fill-opacity` 叠层、`box-shadow`。
- [ ] 零新增 Tauri 命令、零网络请求、零新增权限；组件只吃 `inputs` / `days` / `now` / `activeKey` / `activeName`，隐私状态走本地设置。
- [ ] 任何可见文案与 DOM 不含绝对路径、编码目录名、PR URL、仓库名；未隐藏时才允许分支全名。
- [ ] `./scripts/lint.sh`、`npm --prefix web test`、`npm --prefix web run build`、`cargo fmt --check`、`cargo clippy -D warnings`、`cargo check`、`cargo test` 全绿。
- [ ] `CHANGELOG.md` 的 `[Unreleased]` → Added，中文条目；PR 描述写明「分支名不导出、截图隐藏态」这一选择。

---

## 9 实现落点

**新增**

- `web/src/features/usage/branchAttribution.ts` — 窗口裁剪、分支归一、逐记录成本、PR 去重/均分/跨分支拆分、排序、别名、截断、空态判定（纯函数）。
- `web/src/features/usage/branchAttribution.test.ts`
- `web/src/features/usage/BranchAttributionPanel.tsx` + `.module.css` + `.test.tsx`
- `web/src/features/usage/branchPrivacy.ts` — `loadBranchHidden()` / `saveBranchHidden()` / 事件（可注入 storage，供测试与截图预置）。
- `web/e2e/branch-attribution.spec.ts`
- `docs/design/branch-attribution.md`（本文）

**修改**

- `web/src/features/sessions/parseJsonl.ts`：`ParserState` 增加 `prLinks`；在跳过过滤前消费 `type === "pr-link"`；记录上写入 `gitBranch`；`ParsedSession.prLinks` 返回去重排序后的数组；`pr-link` 不再进 `unknownTypeCounts`。`parseJsonl.test.ts` 补记录级分支切换、`pr-link`、去重、缺字段。
- `web/src/features/sessions/types.ts`：`PrLink`、`SessionRecord.gitBranch?`、`ParsedSession.prLinks`。
- `web/src/features/usage/usageAggregations.ts`：`UsageSessionInput.prLinks?`（只加字段，不参与既有聚合）。
- `web/src/features/usage/useUsageOverview.ts`：扫描时把 `parsed.prLinks ?? []` 放进 `UsageSessionInput`。
- `web/src/features/usage/UsageOverviewPage.tsx`：`view === "memory"` 时在接续卡后、记忆卡前渲染 `<BranchAttributionPanel inputs={inputs} days={days} now={readouts.now} activeKey={handoff.activeKey} activeName={handoff.track?.project?.name ?? ""} />`；更新分段控件的 `title`。
- `docs/screenshots/views.json`、`web/e2e/screenshots.spec.ts`、`docs/screenshots/manifest.json`、`memory` / `memory-branches` / `memory-branches-pr` PNG。
- `README.md` / 本地开发文档：若列出项目档能力，补一句「分支与 PR 成本归因」。
- `CHANGELOG.md` 的 `[Unreleased]`。

**复用而不是重写**

- `estimateCost`（唯一计价口径）、`UNKNOWN_MODEL_LABEL`、`totalsOf` / `totalsSum`（四计数）。
- `addLocalDays` / `dayStartOf`（窗口）。
- `formatUsd` / `formatTokenCount` / `formatShortStamp`（`lib/format.ts`）。
- `projectNameOf` / `formatProjectPath`（显示名；后缀由页面传 `activeName`，卡片不重算）。
- `Panel`、`EmptyState`。
- 项目切换条（#397）：不复制第二套项目选择器，不复制 chip 样式。

**不做的**

- 不判断 PR 是否合并 / 是否 productive；不读 `.git`；不调 GitHub API。
- 不做分支/PR 的全局排行榜（那是 Lab 的另一张卡，不是本卡）。
- 不做「按分支看会话列表」的跳转；本卡只做成本归因。
- 不把分支名写进 HTML / JSON / Markdown / CSV 导出。

---

## 10 最容易出错的三个点

1. **做成两张排行榜，或把会话数当成可加**
   分支和 PR 是多对多：会话可跨分支，PR 可跨分支，PR 还可能是会话的子集。做成「分支 Top N」+「PR Top N」时，读者无法把两套成本对上，也无法知道某个 PR 落在哪一行；把每行的「涉及会话」相加，会得到一个大于项目会话数的假总数。必须是一张分支表 + 行内 PR 覆盖 + 详情条；表头写「涉及会话」，脚注写「同一会话可出现在多行，不能相加」；PR 成本在多个 PR 之间均分，Σ PR 成本 = 有 PR 会话成本。

2. **成本口径与页面 KPI 不一致，或把未定价吞成 0**
   分支成本必须逐记录走 `estimateCost`，窗口与 `aggregateRange` 同口径（只筛左界）；否则卡片合计与页头「估算成本」差一分钱，整张卡就不可信。未定价记录不能当 0：有就标 `†`、给 `unpricedRecords` / `unpricedTokens`，全未定价时整卡走 no-cost，而不是排出一串 `$0.00`。PR 成本的分母、占比的分母、成本条的分母是三个不同的数，脚注要逐一写明。

3. **隐私开关只改了表格文字**
   分支名会从 `title`、`aria-label`、详情条、PR 分支拆分、live region、`data-*` 里漏出去；只在可见单元格里替换等于没隐藏。隐藏态必须把原名从整个 DOM 里清掉，`data-branch-row` 用排名键（`branch:1`），截图基线强制隐藏 + 合成夹具名；PR URL 与仓库名从一开始就不进 UI 模型。另：中段截断不是隐私措施，只是版式；真正的隐私手段是开关与导出边界。

> 其余容易漏的：`HEAD` 要单独成行，不能并进 `未标分支` 让人以为「没有分支」；特殊行即使成本最高也排在命名行之后，但成本条仍按同一 max 归一，不能被藏；`pr-link` 要从未知类型桶移出且不进 `SKIPPED_EVENT_TYPES`；元数据缓存若要加字段必须升版清空，不能拿 head-only 的缺失当「没有 PR」；别名按完整分支列表编号，展开不能重排；130% 下成本列按 130% 定宽、PR 单元格必须换行；成本条 4px 不随字号缩放。
