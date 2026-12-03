# 请求固定开销（Issue #420）· UI/UX 设计规格

**一句话定位**：把「你还没输入任何字，每次请求已经携带了什么」从日志里量出来——按请求形状拆成 system、内置工具与 MCP 服务器，每个数字都写成**带区间的估算**，并列一个**日志实测的首个响应输入**作量级锚；再指出本窗口被携带过、却 0 次调用的工具。不折算金额、不换算额度占比、不承诺停用后能省多少。

作者：liangzhenxiang。日期：2026-12-03。本文只写视觉与交互规格，不含实现代码。所有尺寸以 **CSS px** 为单位；颜色以令牌名为准，文中出现的十六进制只是当前取值的参考，不复制进组件。

---

## 0 先对齐事实与口径

### 0.1 已核对的事实

| 事实 | 值 / 出处 |
| --- | --- |
| `api-request` 的字段 | `sessionId` / `id` / `timestamp` / `version` / `querySource` / **`shapeHash`** / `params.model` / `keep` / `tail` / `cacheControl` / `requestDigest` / `base`；**没有 `usage`**（本机抽样 10,238 条） |
| `api-request-shape` 的字段 | `sessionId` / `timestamp` / `version` / `shapeHash` / `shape`；`shape.system[]` 是 `{ type, text }`（本机 2 个 block，全部 `type: "text"`），`shape.tools[]` 是 `{ name, description, input_schema }`（本机 32–38 个，单条 description 可长达数千字符，本机抽样最长 6,354） |
| **请求与形状的关联** | 每条 `api-request` 都带 `shapeHash`；本机抽样的 10,238 条请求命中 22 种 shapeHash，22 种全部有对应的 `api-request-shape` 记录（34 条记录去重后 22 种），**关联率 100%** |
| 「193 条形状记录 vs 22,071 条请求」 | 不是采样率。形状记录是**按内容去重的快照**，同一种形状被成千上万条请求复用；界面必须报「请求覆盖率」，不能拿记录数当分母 |
| 首个响应的实测 `usage` | `assistant` 记录的 `usage`，输入侧 = `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`；这是**整次请求的输入**，包含第一条用户消息，不是固定开销的直接测量 |
| 本机抽样的量级 | 固定部分的字符估算中位与首个响应输入的中位相差约 1.29 倍（范围 1.23–2.20）；差额主要是第一条消息与请求组装，不能从日志里拆开。**这不是校正系数**，只是估算没跑偏的旁证 |
| 工具调用口径 | `toolCensus` 的 `callsWithSidechain` 含子 agent 记录（实测约四成工具调用在 sidechain）；MCP 桶内按 `tools[]` 保留每个工具的调用数；`Agent` / `Task` 落在 `subagent:<type>` 桶，`Skill` 落在 `skill:<name>` 桶 |
| 来源徽章 | `ProvenanceBadge` 的 `logged` 档不渲染（读自日志是默认事实）；`estimated` / `inferred` 是 `--warning` 圆点，完整句子在 `title` / `aria-label`；档位文案在 `provenance.ts`（`web/src/features/usage/ProvenanceBadge.tsx`） |
| 卡片原语 | 表头 `min-height: 40px`、体内距 `var(--sp-3)`=12、`--r-md`、发丝边框、无阴影（`web/src/components/Panel.module.css`） |
| 用量页文档流 | 单列纵向 flex、卡间距 `var(--sp-3)`=12、内容区不限宽；1400 窗口内容区约 1076，960 窗口约 636（`UsageOverviewPage.module.css:5-12`） |
| 插入位置 | `SessionShapePanel` 之后、`ToolCensusPanel` 之前；两者都在 `.compactionRow` 整行容器里（`UsageOverviewPage.tsx:1465-1495`） |
| 工具普查的位置 | 页面下部、「活跃时段 / 会话形状」之后、压缩统计之前；它只列**调用过**的工具，0 次调用的工具根本不在榜上 |
| 窗口起点 | `addLocalDays(dayStartOf(now), -(days - 1))`，本地自然日、含今天；页面请求口径只筛左界、不设右界（与 `aggregateRange` 同款） |
| 字号档 | 90%–130%，只缩放字号与行高（`--fs-*` / `--lh-*`），间距与图形不缩放（`tokens.css:121-149`） |
| 语义色 | `--warning` = 非确定信息（估算 / 推算 / 未知定价）；`--danger` = 确定的错误；`--success` = 确定的正常读数；`--chart-*` / `--cat-*` 严禁互借（`tokens.css:49-99`） |
| 金额 / token / 时间格式 | `formatUsd`、`formatTokenCount`、`formatShortStamp`（`lib/format.ts`）；`formatTokenCount` 在 1M 以下给精确整数，**不能直接拿来显示估算区间** |
| 导出边界 | 用量快照明确不含项目卡片；本卡没有导出入口；`shape` 的原文不得进搜索索引、不得进任何导出物（调研 `docs/research/competitors-2026-12.md` §候选 2） |

### 0.2 核心问题与结论（先给答案）

| 问题 | 结论 |
| --- | --- |
| 1. 怎么让「估算」不被读成「读数」 | **三通道冗余：可见的「估算」二字 + `约` 开头的区间 + `--warning` 来源圆点**。估算的每个 headline 都是区间，不出单点；比例与依据写在同一条目下方。实测列用**不同的名词、不同的统计量、不同的排版**（无 `约`、单值、无区间、`实测` 二字、无圆点），并且**不共享坐标轴/条形**。 |
| 2. 放哪 | **用量档、整行，紧贴在「工具与 Skill」普查之前**。不放实验室：实验室是跨项目的探索视角，会把这卡与它唯一要对照的调用次数拆开。不嵌进普查：普查的三档是「调用次数的三种看法」，塞进一个 token 估算档会让整块面板的计量单位与来源突然变化；system 拆分也没有家。不放首屏计费卡之前：420–470px 的审计卡会把计费卡挤出 900 首屏。 |
| 3. 「装了但没用」怎么做成可行动 | **按体量降序的零调用清单**：每行给「携带时的体量」与「本窗口 0 次调用」；整台 MCP server 全部零调用时合并成一行（停用 server 才是可执行动作），部分工具在用就只列零调用的单个工具。给样本护栏（本窗口 ≥ 100 次工具调用才判），并明说 0 次只代表本窗口、隐式调用可能不产生 `tool_use`。**不给省多少**。 |
| 4. 样本稀疏怎么说清 | **用 `shapeHash` 做全量关联，报「请求覆盖率」而不是「记录数/请求数」**。顶部写请求总数与覆盖率（100% 时写「全部关联」），正文一行解释快照去重；未关联的请求明确不进分母、不外推。实测列写「N 个窗口内开始的会话」，零调用清单写「本窗口 N 次工具调用」——三个样本各自带分母。 |
| 5. 估算 vs 实测怎么并排 | 左边是**「每次请求的固定部分」（估算，最常见形状，字符换算区间）**，右边是**「会话首个响应输入」（实测，中位，整次请求）**。右项包含它自己的固定部分、第一条消息与请求组装，会话形状还可能与左项不同；界面写清这一点，**不做减法、不做占比、不做比值 headline**。 |

### 0.3 与既有卡的区隔

| 本卡 | 已有近似物 | 区别 |
| --- | --- | --- |
| 请求固定开销 | 「工具与 Skill」普查（N3） | 普查按**调用次数**排名，只列调用过的工具，可下钻会话；本卡按**每次请求携带的体量**拆分，并反向列出「携带过但 0 调用」的工具。两者窗口与调用口径相同，数字可对照，不是第二份排行。 |
| 请求固定开销 | 计费窗口卡 | 计费卡回答「额度用了多少 / 还剩多少」；本卡回答「额度的哪一部分与你的输入无关」。本卡不出现金额、不换算额度占比。 |
| 请求固定开销 | 工作流体检（#391） | 体检看**使用习惯**（上下文压力、错误集中、缓存命中）；本卡看**配置结构**（system + 工具定义被每次携带）。体检有处方，本卡只有事实与体量。 |
| 请求固定开销 | 实验室的「工具生态」（ToolEcosystem） | 那个看工具调用的分布与生态；本卡看定义体量与「装 vs 用」的缺口。 |
| 请求固定开销 | 「值得注意的变化」（#383） | 那个问「与上一段比，什么变了」；本卡是绝对结构，不与上一段比较。 |

### 0.4 数据契约（纯函数层）

建议两个模块，职责分开：

- `web/src/features/sessions/requestShape.ts` —— **解析层的测量**：从原始 `shape` 对象量出字符、token 区间与 system 块的保守分类，**不保留任何原文**。
- `web/src/features/usage/setupTax.ts` —— **窗口聚合**：请求覆盖率、最常见形状、来源拆分、零调用清单、实测中位。

```ts
// requestShape.ts —— 解析层
export type CharCount = { ascii: number; nonAscii: number };
export type TokenRange = { low: number; mid: number; high: number };

export type SystemBlockKind =
  | "base"          // 短、无标题：基础提示
  | "instructions"  // 有 Markdown 标题：指令文件（推断）
  | "injected"      // 含 <system-reminder>：会话注入
  | "mixed"         // 同时含标题与注入标记：混合内容，不硬拆
  | "unknown";      // 长、无标题、无标记：未分类

export type SystemBlockMeasure = {
  index: number;            // 1 起，文件顺序
  kind: SystemBlockKind;
  chars: CharCount;
  tokens: TokenRange;
};

export type ToolMeasure = {
  /** 原始工具名；MCP 的 `mcp__server__tool` 原样保留，展示层再拆。 */
  name: string;
  chars: CharCount;
  tokens: TokenRange;
};

export type ShapeMeasure = {
  /** 仅内存 join key；不进 DOM、不进导出。 */
  hash: string;
  system: SystemBlockMeasure[];
  tools: ToolMeasure[];
  /** 该形状记录出现的时间；不参与窗口，仅用于诊断/测试。 */
  timestamp: number | null;
};

export type RequestFact = {
  timestamp: number;
  /** 缺失就是缺失，不按相邻请求补。 */
  shapeHash: string | null;
};

export type SetupTaxSessionFacts = {
  shapes: ShapeMeasure[];
  requests: RequestFact[];
  /** 主链第一条带 usage 的 assistant 响应；subagent 会话为 null。 */
  firstResponse: { timestamp: number; inputTokens: number } | null;
  isSubagent: boolean;
  /** 解析时跳过的畸形 shape / request 数（不带原文）。 */
  unreadableShapes: number;
  unusableRequests: number;
  /** 同一形状里重名工具 / 同 hash 不同字节的次数（测试用，不渲染）。 */
  shapeConflicts: number;
};
```

```ts
// setupTax.ts —— 聚合层
export type SetupTax = {
  status: "ok" | "no-shape" | "no-request" | "no-match" | "empty-shape";
  window: { startTs: number; days: number };
  requests: {
    total: number;        // 窗口内、时间戳有效的 api-request
    matched: number;      // shapeHash 能命中形状记录
    unmatched: number;    // 有 hash、没有记录
    noHash: number;       // 没有 shapeHash（旧日志）
    coverage: number;     // matched / total，0..1
    distinctShapes: number;   // matched 请求用到的不同 hash 数
    allDistinctShapes: number; // 全部输入里的不同 hash 数
    shapeRecords: number;     // 所有输入里读到的形状记录条数（去重前）
  };
  dominant: {
    /** 仅内存；不渲染。 */
    hash: string;
    requests: number;
    share: number;          // dominant.requests / matched
    chars: CharCount;
    tokens: TokenRange;
    system: SystemBlockMeasure[];
    groups: SourceGroup[];
    /** 窗口内出现过的全部工具（并集），用于「全部工具」表。 */
    tools: ToolUsageRow[];
  } | null;
  /** 有请求的多种形状各自的估算中点，用于脚注的跨度；只有一种时为 null。 */
  spread: { count: number; min: number; max: number } | null;
  measured: {
    sessions: number;        // 窗口内开始、非 subagent、有首个响应 usage 的会话
    medianInput: number | null;
    /** 诊断用；UI 不显示。 */
    minInput: number | null;
    maxInput: number | null;
  };
  unused: {
    eligible: boolean;       // 本窗口工具调用 ≥ 100
    toolCalls: number;       // 与普查同口径（含 sidechain）
    items: UnusedItem[];     // 已排序；UI 只列前 5
    hidden: number;          // items.length - 5，最小 0
  };
  notes: { unreadableShapes: number; unusableRequests: number; shapeConflicts: number };
};

export type SourceGroup = {
  id: "system" | "builtin" | `mcp:${string}`;
  label: string;             // "system" / "内置工具" / "MCP · pencil"
  kind: "system" | "builtin" | "mcp";
  server: string | null;     // MCP 才有
  toolCount: number;         // system 为块数
  chars: CharCount;
  tokens: TokenRange;
};

export type ToolUsageRow = {
  /** 原始工具名（MCP 为 mcp__server__tool）。 */
  name: string;
  groupId: SourceGroup["id"];
  /** 展示用短名：MCP 去掉 mcp__server__ 前缀；其余原样。 */
  shortName: string;
  chars: CharCount;
  tokens: TokenRange;
  calls: number;             // 与普查同口径
};

export type UnusedItem = {
  id: string;                // "server:pencil" / "tool:Bash" / "tool:mcp__pencil__x"
  kind: "mcp-server" | "mcp-tool" | "builtin";
  label: string;             // "pencil（MCP）" / "Monitor" / "get_editor_state"
  server: string | null;
  toolCount: number;         // server 组的工具数；单个工具为 1
  chars: CharCount;
  tokens: TokenRange;        // 携带时的定义大小，不是窗口加权平均
  calls: 0;
  shapes: number;            // 该工具出现在几种有请求的形状里
};
```

### 0.5 口径细节

**窗口与形状的时间**

- 窗口只筛 **`api-request.timestamp >= startTs`**，不设右界，与 `aggregateRange` 同款；`now` 由页面传入，纯函数不读 `Date.now()`。
- **形状记录的时间不参与窗口**：形状是内容，不是事件。请求在窗口内、形状快照在窗口外，仍然按 `shapeHash` 命中。为此，形状表从**全部 `inputs`** 构建；窗口只作用于 `RequestFact` 与 `firstResponse`。
- 没有有效时间戳的 `api-request` 不进入 `requests.total`，计入 `unusableRequests`；这与页面成本读数一致。

**覆盖率与「样本」**

- `total` 是窗口内所有时间戳有效的 `api-request`；`matched` 是 `shapeHash` 命中形状表的请求；`unmatched` 是有 hash 但没有记录；`noHash` 是旧日志没有 hash。
- `coverage = matched / total`。**所有估算的分母都是 `matched`，不是 `total`，也不是形状记录条数**；未匹配的请求不参与、不外推。
- `shapeRecords` 是全部输入里读到的 `api-request-shape` 条数（去重前），`allDistinctShapes` 是全部输入里的不同 hash 数，`distinctShapes` 是 `matched` 请求用到的不同 hash 数。脚注写「全部日志 {shapeRecords} 条记录 → {allDistinctShapes} 种；本窗口用到其中 {distinctShapes} 种」，直接解释记录数远小于请求数的原因，也不会把窗口外的形状算进窗口。
- `matched === 0` 或 `total === 0` → `status` 为 `no-match` / `no-request`，组件返回 `null`。

**最常见形状（dominant）**

- 按 `matched` 请求的 `shapeHash` 计数，取最多的一种；并列时取 hash 的**码位字典序最小**，保证确定性。
- `dominant.share = dominant.requests / matched`。界面写「占已关联请求的 X%」，不是占总请求；`share < 50%` 时明确写「本窗口没有占多数的形状」，不让一种只占三成的形状冒充「每次请求」。
- 头部主读数与来源构成**都按这一种形状**计算：一次真实请求携带的 system + tools。这样来源各行可以相加，不出现「加权平均后的假构成」。
- 其他形状的跨度放脚注：`其余 {n} 种形状的固定开销在约 {min}–{max} 之间`，`min/max` 取各形状的估算中点。跨度是**形状差异**，不是 token 比例的区间；两者分开写。
- 如果只有一种形状，`spread` 为 `null`，不写跨度句。

**字符 → token 的估算**

```
countCodePoints(text) -> { ascii, nonAscii }   // 按码位，不按 UTF-16 单元
tokens.low  = ascii / 4.5 + nonAscii / 2
tokens.high = ascii / 3.5 + nonAscii / 1
tokens.mid  = (low + high) / 2
```

- 全部取整（`Math.round`），`low <= mid <= high`；UI 显示 `约 {low}–{high}`，**不显示 mid**。mid 只用于条形归一与跨度。
- 比例是**经验值，不是 tokenizer 测量**：ASCII 按 3.5–4.5 字符/token，非 ASCII 按 1–2 字符/token。这个区间刻意宽：CJK 与代码混排时，任何「精确」比例都会说谎。
- `system` 只计 `text` 本身；工具计 `name + "\n" + description + "\n" + safeStringify(input_schema)`。不把 JSON 外层包装算进去；脚注写明。
- 工具定义用 `safeStringify`（不抛异常）而不是 `JSON.stringify`：外部日志可能有 bigint / 循环引用；序列化失败不能让整张卡消失。
- 同一形状里重名工具按名称去重，取第一条；计入 `shapeConflicts`（测试用），不渲染原文。

**system 块的分类（保守，且标明「推断」）**

```
hasReminder = text.includes("<system-reminder>")
headingLines = 行首匹配 /^#{1,6}\s/ 的行数
if (hasReminder && headingLines > 0) return "mixed";
if (hasReminder) return "injected";
if (headingLines >= 1 && /CLAUDE\.md|instructions|guidelines/i.test(text.slice(0, 2000)))
  return "instructions";
if (text.length <= 200) return "base";
return "unknown";
```

- 标签：`base` → `基础提示`；`instructions` → `指令文件（推断）`；`injected` → `会话注入`；`mixed` → `混合内容（无法拆分）`；`unknown` → `未分类`。
- **不把 `mixed` 硬拆成「Claude Code 自带 / 指令文件」**：日志的 `type` 全是 `text`，块内没有作者边界。把混合块硬拆是伪造来源，比「不拆」更坏。
- `system[]` 的 `type` 不是 `text`（或 `text` 缺失）时按空文本计，分类 `unknown`；不 throw。
- skills / hooks 的注入文本没有独立字段，可能落在 `system` 块内；本卡不拆，脚注写明。

**调用次数（与普查同口径）**

| 形状里的工具名 | 调用数来源 | 取法 |
| --- | --- | --- |
| `Bash` / `Read` / … | `toolCensus.buckets` 的 `builtin:<name>` | `callsWithSidechain` |
| `mcp__server__tool` | `mcp:<server>` 桶的 `tools[]` | 该工具的 `calls` |
| `Agent` / `Task` | 全部 `subagent:*` 桶 | `callsWithSidechain` 求和 |
| `Skill` | 全部 `skill:*` 桶 | `callsWithSidechain` 求和 |

- **不要从 `records` 重新数调用**：会漏掉 sidechain（实测约四成）。卡片吃页面已经算好的 `census`，与下方普查共用同一个对象、同一个 `now`。
- `Agent` 与 `Task` 是同一件事的两个名字：形状里同时出现时**合并成一行 `Agent / Task`**，调用数只算一次（全部 `subagent:*` 求和），否则同一批子 agent 调用会被显示两遍。
- `census.totalCalls.withSidechain` 是零调用清单的样本护栏分母。
- 0 次调用的工具不会出现在普查的调用排行里（排行从调用事实建桶）；脚注解释这一点，否则用户会以为两处对不上。

**零调用清单（union 口径）**

- 「携带过」= 该工具出现在**至少一种有 ≥1 条 matched 请求的形状**里。只有形状记录、没有请求引用的形状不算。
- 调用数按上表映射；`calls === 0` 才进入候选。**union 跨全部有请求的形状**，这样新装、只在少数请求里出现的 MCP server 不会被最常见的形状漏掉。
- 每项的体量取「包含该工具、且请求数最多的那种形状」里的定义大小；并列时取 hash 码位序。这样每项是一个**真实可携带**的大小，不是跨形状求和。
- 整台 MCP server 的工具**全部** 0 调用 → 合并成一条 `mcp-server`；server 组的体量取「包含该 server、且请求数最多的那种形状」里的 server 总大小。只要有一个工具在用 → 只列那零调用的单个工具（`mcp-tool`），因为停用整台 server 会波及在用的工具。
- 内置工具按单个工具列。
- 排序：体量 mid 降序 → `kind`（server 在 tool 前，仅同分时）→ label 码位序。UI 只列前 5，`hidden` 记其余；**不给合计**，因为这些工具不保证同时出现在同一次请求里。

**实测（首个响应）**

- 样本：非 subagent、**最早一条记录的 `timestamp >= startTs`**（窗口内开始的会话）、主链第一条带 `usage` 的 assistant 记录，且 `timestamp <= now`（未来时间戳是坏数据）。
- 输入侧 = `inputTokens + cacheCreationTokens + cacheReadTokens`（缺省按 0）；不含 output。
- 取**中位数**；会话数 < 5 时组件不显示数值，只写「实测样本不足」。
- 这是**整次请求的输入**，包含第一条用户消息；它是量级锚，不是固定开销的测量值。界面必须把这句话写出来。

### 0.6 阈值与样本护栏

| 常量 | 值 | 理由 |
| --- | --- | --- |
| `CHARS_ASCII_LOW` / `HIGH` | 4.5 / 3.5 | ASCII 字符/token 的经验区间；区间越宽越诚实 |
| `CHARS_NON_ASCII_LOW` / `HIGH` | 2 / 1 | CJK 与符号的经验区间；刻意宽 |
| `MIN_MEASURED_SESSIONS` | 5 | 少于 5 个会话的中位不稳；不并排 |
| `MIN_TOOL_CALLS_FOR_UNUSED` | 100 | 少于 100 次工具调用时，「没用过」更可能是窗口太短 |
| `TOP_UNUSED` | 5 | 可行动清单的上限 |
| `TOP_TOOLS` | 15 | 「全部工具」表的默认上限；其余只给字符合计 |
| `MAX_SYSTEM_BLOCKS` | 4 | system 子行的上限；超过只列组行并注明 |

- 所有阈值写成具名常量并导出，测试逐条覆盖「恰好等于 / 小于 / 大于」。
- 没有「样本不足就整卡消失」的逻辑：估算只看形状，不依赖实测样本；实测与零调用清单各自降级。
- 整卡消失只在 `no-shape` / `no-request` / `no-match` / `empty-shape` 四种状态。

### 0.7 文案定稿

| 位置 | 文案 |
| --- | --- |
| 标题 | `请求固定开销` |
| 表头右侧（100% 关联） | `{total} 条请求 · 全部关联` |
| 表头右侧（有缺口） | `{total} 条请求 · 覆盖 {pct}%` |
| 覆盖率行（100%） | `本窗口 {distinct} 种形状、{total} 条请求全部关联；形状记录按 shapeHash 去重，同一种形状被多条请求复用。` |
| 覆盖率行（有缺口） | `本窗口 {distinct} 种形状、{total} 条请求，{matched} 条（{pct}%）关联；未关联的 {gap} 条未计入估算。` |
| 缺口明细（条件） | `其中 {unmatched} 条有 shapeHash 但缺少记录，{noHash} 条没有 shapeHash（旧日志）。` 只拼非零项 |
| 主导句（≥50%） | `最常见的一种占已关联请求的 {share}%；下面是它。` |
| 主导句（<50%） | `本窗口没有占多数的形状；下面是请求最多的一种（占 {share}%），其余形状见脚注。` |
| 主导句（只有一种） | `本窗口只有一种请求形状。` |
| 左读数标签 | `每次请求的固定部分` + `估算` + 来源圆点 |
| 左读数 | `约 {low}–{high} token` |
| 左读数副行 | `最常见形状 · {chars} 字符 · 按字符数换算` |
| 右读数标签 | `会话首个响应输入` + `实测` |
| 右读数 | `{median} token` |
| 右读数副行 | `{sessions} 个窗口内开始的会话 · 中位 · 读自日志的 usage` |
| 右读数（样本不足） | `实测样本不足（{sessions} 个会话），不并列。` |
| 并列说明 | `右项是整次请求的实测输入，包含它自己的固定部分与第一条消息；会话形状也可能不同。两项不是同一件事的两种精度，差额不能精确拆开。` |
| 来源小节标题 | `来源构成`，副题 `按最常见形状的一次请求` |
| 零调用小节标题 | `装了但没用上`，副题 `本窗口携带过、0 次调用` |
| 零调用样本不足 | `本窗口只有 {toolCalls} 次工具调用，样本不足以判断「装了但没用上」。` |
| 零调用为空 | `本窗口携带的每一项工具都至少调用过一次。` |
| 形状里没有工具 | `本窗口的请求形状里没有工具定义。` |
| 零调用脚注 | `0 次只代表本窗口；由客户端隐式调用、不产生 tool_use 的工具也可能显示为 0。是否停用取决于它是否还会被用到；停用方式取决于工具来源（内置 / MCP / plugin），本卡不代改配置，也不估算节省。` |
| 全部工具按钮 | `全部工具的体量（{n}）` / `收起工具明细` |
| 全部工具表脚注 | `体量取各自携带时的定义大小；与上面「最常见形状」的合计不要求相等。` |
| 估算与样本脚注 | `token 数按字符数估算：ASCII 3.5–4.5 字符/token，非 ASCII 1–2 字符/token；不是 tokenizer 测量。体量按本窗口最常见的请求形状；其余 {n} 种形状的固定开销在约 {min}–{max} 之间。形状记录按 shapeHash 去重：全部日志 {shapeRecords} 条记录 → {allDistinctShapes} 种，本窗口请求用到其中 {distinct} 种；{unmatched} 条请求没有对应形状，未计入。` |
| 口径与边界脚注 | `调用次数与下方「工具与 Skill」同一口径（含子 agent 记录）；0 次调用的工具不会出现在那里的调用排行里。请求含子 agent 会话的 api-request；实测中位只取非 subagent 会话。system 的块级标签按文本特征推断，混合块不硬拆；skills / hooks 的注入文本没有独立字段，可能落在 system 块内，本卡不拆。只统计尺寸，不读取或展示 system / 工具定义的原文；不折算金额、不估算停用后的节省。` |

- 文案不出现「浪费」「白带」「你应该」「省 X%」「占额度 X%」。
- 百分比事实取整（`78%`）；覆盖率一位小数（`95.7%`）；token 区间用闭区间短横 `–`，单位只写一次。
- 脚注与覆盖率句按条件拼接：`spread === null` 不写跨度句；`unmatched === 0` / `noHash === 0` 不写对应缺口；`unreadableShapes === 0` / `unusableRequests === 0` 不写跳过句。**不把零值写成一句「0 条」**。

---

## 1 位置、版式与高度

### 1.1 位置与 DOM

```
… 消耗日历（整行）
… 会话甘特（整行）
┌ Panel「请求固定开销」──────────────────────────────────────────────┐
│ 请求固定开销                          1,240 条请求 · 全部关联       │
│ 每次请求的固定部分 估算 ●    │  会话首个响应输入 实测                │
│ 约 20.0K–25.8K token        │  30.2K token                         │
│ 最常见形状 · 90.0K 字符      │  12 个窗口内开始的会话 · 中位         │
│ 右项是整次请求的实测输入……                                          │
│ 来源构成（最常见形状）      │  装了但没用上（本窗口携带过、0 次调用）│
│ system / 内置工具 / MCP …   │  pencil（MCP）· 2 个工具 · 0 次       │
│ …                           │  Monitor · 0 次                       │
│ 全部工具的体量（12）                                                 │
│ 脚注（1–2 段）                                                       │
└──────────────────────────────────────────────────────────────────────┘
┌ Panel「工具与 Skill」────────────────────────────────────────────────┐
│ …                                                                     │
└──────────────────────────────────────────────────────────────────────┘
```

- `<div data-probe="setup-tax">` 包裹 `Panel title="请求固定开销" ariaLabel="请求固定开销"`。
- 整行：页面用 `.compactionRow`（`grid-column: 1 / -1`），不新增栅格列、不改断点。
- 位置：`SessionShapePanel` 之后、`ToolCensusPanel` 之前；两者紧邻，读者从「携带了多少」直接滑到「实际调用了多少」。
- **扫描中不渲染**：页面用 `{!scanning && setupTax ? <div className={styles.compactionRow}>…</div> : null}`。理由与 Insights / 工作流体检一致：渐进扫描的半份数据会把「还没扫到」误判成「0 次调用」。不要留下一个空的 `.compactionRow`（网格 gap 会让页面多 12px 空洞）。
- 不新增第二个窗口选择器；窗口唯一来源仍是页头。

### 1.2 卡内结构与高度

| 部分 | 100% | 130% | 说明 |
| --- | --- | --- | --- |
| 表头 | 40 | 40–64 | 标题 + 覆盖率读数；960 + 130% 允许折两行，表头长高 |
| 体内距 | 12 + 12 | 12 + 12 | `--sp-3` |
| 并列读数 | 90 | 118 | 标签 16 + 值 22/28.6 + 副行 16/20.8 + 间距；两列在 >1080 并排 |
| 并列说明 | 32 | 42 | 2–3 行 `--fs-xs` |
| 两栏区（来源 / 零调用） | 190 | 250 | 取较高的一栏；5 个来源行 / 3–5 个零调用行 |
| 全部工具按钮 | 28 | 28 | 行内文字按钮；不分字号缩放 |
| 脚注 | 64–96 | 84–125 | 两段，2–5 行 / 段 |
| **整卡（默认）** | **约 420–470** | **约 520–580** | 不含展开后的工具表 |
| 展开工具表 | +390 | +470 | 15 行 × 26/31.4 + 表头 + 脚注；用户主动动作 |

- 上表按 1400 窗口（内容区约 1076）、5 个来源行、0–5 个零调用行、脚注各 3 行算。960 宽时两栏塌成一列，整卡 **约 560–640（100%）/ 约 680–780（130%）**；页面滚动，不设 `max-height`、无卡内滚动条。
- **不折叠整卡**：这张卡的核心就是「读数 + 拆分 + 零调用清单」，折叠会让它变成一句没有证据的口号。
- **不设骨架**：扫描中整卡不渲染，与 Insights / 体检同规则；页面已有的进度行在说话。

### 1.3 两栏几何

- `>1080px`：`grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr); gap: var(--sp-4); align-items: start;`
- 两栏之间用 1px `--border` 竖线（`border-left`，左侧栏 `padding-right: var(--sp-4)`），不是两条独立卡片。
- `≤1080px`：塌成单列；右侧栏上边加 1px `--border` + `padding-top: var(--sp-3)`。桌面最小 960 会触发，这是常态，不是兜底。
- 左栏：`来源构成` 的表格 + 表注。
- 右栏：`装了但没用上` 的表格 + 提示行。
- 两栏的标题都是 `<h3>`，`--fs-xs / 600 / --text-secondary`；副题 `--fs-xs / 400 / --text-tertiary`，放在标题下一行，两行都左对齐（右对齐的小字在中文里容易读成独立注释）。标题行高 16，副题行高 16，共 32；两栏对齐。

### 1.4 首屏预算

- 本卡在用量页**下半部**（消耗日历 / 会话甘特之后），不进入 900 首屏。这是刻意的：如果放在计费卡之前，420–470px 的审计卡会把计费卡（首屏唯一回答「额度用了多少」的卡）推到折叠线以下。
- 它不改变首屏的任何卡；只让用量页总高增加约 420–470px。用户在追问「为什么额度在掉」时会往下滚，先看到计费卡，再看到本卡与工具普查。
- 不承诺「首屏可见」，也不为了首屏压缩字号、减少零调用行。

### 1.5 表头

- 左侧标题 `请求固定开销`（Panel 的 h2，`--fs-base / 600`）。
- 右侧 `actions` 槽只放覆盖率读数，不放按钮、不放分段控件、不放来源徽章（来源圆点在主读数上，不重复）。

```
1,240 条请求 · 全部关联
↑ 数字 --font-mono / 600 / --text；量词 --fs-xs / --text-tertiary
```

- 数字与文案同排，`white-space: nowrap`；960 + 130% 下允许整簇折两行，表头长高，不裁字。`actions` 外层 `display:flex; flex-wrap:wrap; justify-content:flex-end; gap: var(--sp-1); min-width:0;`。
- 覆盖率的两个分母分工固定：表头写 `{total} 条请求`，覆盖率写 `{matched}/{total}` 的百分比，正文的覆盖率行再给 `matched`。不要在同一条读数里混两个分母。

---

## 2 估算必须看起来像估算

这是本轮最重要的视觉判断。项目已经有来源徽章体系；但**圆点不够**：一枚 10px 琥珀点在密集的仪器面板里会被当成装饰，而本卡的每个 headline 都是估算。方案是「字 + 区间 + 点」三通道，缺一不可。

### 2.1 与既有来源徽章的关系

- 现有 `Provenance` 四档：`logged`（读自日志，默认不渲染）、`estimated`（按定价快照估算）、`snapshot`（定价快照）、`inferred`（按消耗速度推算）。
- **`estimated` 的文案是「按定价快照估算」，不能借给 token 字符估算**；`inferred` 是「按消耗速度推算」，也不对。硬借会让 `aria-label` 说出错误来源。
- 新增第五档 `textEstimated`，文案 `按字符数估算`；`ProvenanceBadge` 仍渲染同一枚 `--warning` 圆点，`detail` 传 `ASCII 3.5–4.5 · 非 ASCII 1–2 字符/token`。这是**语义扩展，不是新颜色**：`tokens.css` 零 diff，圆点仍用 `--warning`。
- `logged` 仍然不渲染圆点（Issue #339 的规则）。实测列不挂绿点，靠可见的 `实测` 二字与副行的「读自日志的 usage」表达来源——**在这里，对比的对象是估算，所以实测必须被说出来，而不是靠默认默契**。

### 2.2 估算的视觉语法（强制）

| 通道 | 估算 | 实测 |
| --- | --- | --- |
| 名词 | `每次请求的固定部分` | `会话首个响应输入` |
| 前缀 | **`约`**（`--fs-xs`、`--text-secondary`、sans） | 无 |
| 数值 | **区间** `20.0K–25.8K`，mono / `--fs-md` / 600 / `--text` | **单值** `30.2K`，mono / `--fs-md` / 600 / `--text` |
| 单位 | `token`，`--fs-xs` / `--text-tertiary`，只写一次 | 同左 |
| 标签旁 | 可见的 `估算` 二字（`--fs-xs / 600 / --text-secondary`）+ **`--warning` 圆点** | 可见的 `实测` 二字（`--fs-xs / 500 / --text-secondary`），**无圆点** |
| 副行 | `最常见形状 · 90.0K 字符 · 按字符数换算` | `12 个窗口内开始的会话 · 中位 · 读自日志的 usage` |
| 图形 | 来源条用中性墨阶（`--text-secondary` 填充），**不借 `--chart-*`** | 不画条、不与估算共享坐标轴 |

- 估算**不出单点**：模型里有 mid，但 UI 不打印 mid；条形归一用 mid，条形本身 `aria-hidden`。
- 估算**不写精确整数**：`formatTokenCount` 在 1M 以下给 `20,000` 这种精确整数，不能直接用。写一个本地 `formatEstimateRange(low, high)`：≥1000 用 `K`/`M` 一位小数，<1000 用整数；low/high 取整后相等时只显示一个数。单位只写一次。
- 估算的 `aria-label` 拼全：`约 20,000 到 25,800 token，估算`；可见的 `K` 是紧凑写法，读屏用户拿到全量。实测的 `aria-label` 拼全：`30,200 token，实测，中位`。
- 可见的 `估算` / `实测` 二字 `aria-hidden="true"`：来源由圆点的 `aria-label` 与数值的 `aria-label` 承担，避免读两遍。`ProvenanceBadge` 自己的 sr-only 句子保留。
- **估算与实测不共享条形、不共享纵轴、不做「左边占右边多少」的叠加条**。叠加条会把它读成分解，而右项包含第一条消息，分解不成立。

### 2.3 禁止的表达

- 不写 `固定开销 20.0K，实测 30.2K，所以估算低 34%`——右项不是左项的真值。
- 不写 `固定开销占首个响应的 66%`——两个统计量、两个总体，占比没有定义。
- 不写 `关掉 pencil 能省 X%` / `每次省 X token`——停用后的请求形状会变，且不是所有请求都携带它。
- 不写 `占上下文的 X%` / `占额度的 X%`——上下文上限与计划口径都不是本卡的数据。
- 不写 `浪费` / `白带` / `纯成本`。用「携带」「0 次调用」「体量」。
- 不把 `system` 的混合块硬拆成「Claude Code 自带 / 指令文件」；分类只到块级，且标 `推断`。

---

## 3 读数与拆分

### 3.1 并列读数区

```
┌ 每次请求的固定部分  估算 ● ─────────────┬ 会话首个响应输入  实测 ─────────────┐
│ 约 20.0K–25.8K token                    │ 30.2K token                        │
│ 最常见形状 · 90.0K 字符 · 按字符数换算   │ 12 个窗口内开始的会话 · 中位        │
└─────────────────────────────────────────┴────────────────────────────────────┘
  右项是整次请求的实测输入，包含它自己的固定部分与第一条消息；会话形状也可能不同。
  两项不是同一件事的两种精度，差额不能精确拆开。
```

- 两列等宽（`1.15fr / 1fr` 只是给左项多 15% 放区间，数值层级相同）；标签行高 16，值行高 22（130% 28.6），副行高 16（130% 20.8）。
- 左项标签行：`每次请求的固定部分`（`--fs-xs / 500 / --text-secondary`）→ `估算`（`--fs-xs / 600 / --text-secondary`）→ `ProvenanceBadge`（10px 圆点）。三者的 `gap: var(--sp-1)`。
- 右项标签行同理；没有圆点。
- 值行：`约`（sans / `--fs-xs` / `--text-secondary`，垂直基线对齐）→ 区间（mono / `--fs-md` / 600 / `--text`）→ `token`（`--fs-xs` / `--text-tertiary`）。数值 `white-space: nowrap`，单位可以跟着不换行；在 960 + 130% 下单列全宽约 600px，足够。
- 副行 `--fs-xs / --lh-xs / --text-tertiary`，允许 `overflow-wrap: anywhere`；130% 下可折 2 行，值行不缩字号。
- 并列说明在两项下方、`margin-top: var(--sp-2)`，`--fs-xs / --lh-xs / --text-tertiary`；它是**常显的口径契约**，不收起、不进 `title`。

### 3.2 来源构成（左栏）

表格列：`来源 minmax(0, 1fr)`｜`字符 72px`｜`估算 token 150px`｜`体量 40px`。表头 `--fs-xs / 500 / --text-tertiary`，行高 `calc(var(--lh-sm) + 8px)`（26；130% 约 31.4）。

```
来源                    字符      估算 token      体量
system · 2 块           6.0K     约 1.4K–1.8K    ▓▓
  块 1 · 基础提示        62       约 16–18
  块 2 · 混合内容（无法拆分） 5.9K 约 1.4K–1.8K
内置工具 · 27 个         50.0K    约 11.1K–14.3K  ▓▓▓▓▓
MCP · pencil · 2 个     34.0K    约 7.6K–9.7K    ▓▓▓
```

- 行序固定：`system` → `内置工具` → MCP server（按 mid 降序，同分按 server 名码位序）。system 在前，因为它是每次请求的基线；MCP 是后来加的。
- `system` 的子行缩进 12px，`--text-tertiary`；`只能推断` 的 `推断` 标签用 `--fs-xs / 500 / --text-tertiary`，不染色。子行只展示前 4 个块；超过时组行下方写 `另有 {n} 块未列出`，不硬塞。
- 内置工具行：`内置工具 · {n} 个`；不展开单个工具（单个工具在「全部工具」表）。
- MCP 行：`MCP · ` + server 名。组标签与 server 名统一 sans——server 名是标识符但不是代码，census 也用 sans；两套字体在同一行会让行高抖动。多个 server 各一行。
- 字符列：`{formatCharCount(chars)}`，≥1000 用 K/M 一位小数；<1000 用整数。数字 mono / `--text-secondary`，单位 `字符` 只在表头。
- token 列：`约 {low}–{high}`，mono / `--fs-sm` / `--text`；这是本表的主角，但不加粗到抢 headline。
- 体量条：4px 高、`--r-xs`、轨道 `--bg-active`、填充 `--text-secondary`；宽度 = `mid / maxMid × 100%`，`mid > 0` 时 `min-width: 1px`。`aria-hidden`；表注写「条长按最大的来源归一，只用于比较」。
- 表注：`各行独立取整，合计可能与总读数差 0.1K；条长按最大的来源归一。` `--fs-xs / --text-tertiary`，`margin-top: var(--sp-1)`。
- 组行的数字之和等于 headline 的 low/high（取整前）。测试锁住：`system + builtin + mcp` 的 low/high 之和 = `dominant.tokens` 的 low/high。

### 3.3 全部工具（展开）

- 卡片级文字按钮，放在两栏之后、脚注之前；它是本卡唯一的 Tab 停点（除它之外没有任何可聚焦元素）。
- 按钮：`全部工具的体量（{n}）` / `收起工具明细`；`aria-expanded`、`aria-controls="setup-tax-tools"`；常驻 1px 下划线 `--border-strong`，hover 文字与下划线 `--text`；`--fs-xs / 500 / --text-secondary`。没有折角、没有背景块。
- 展开表（`hidden` 切换，保持 DOM；`id="setup-tax-tools"`）：
  - 列：`工具 minmax(0,1fr)`｜`字符 72px`｜`估算 token 150px`｜`本窗口调用 64px`。
  - 工具格：短名（MCP 去掉 `mcp__server__`）+ 来源 tag（`MCP · pencil` / `内置`）。短名 mono / `--fs-sm` / 500 / `--text`；tag `--fs-xs / --text-tertiary`；整格 `min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap`，全名进 `title`。**不显示 `mcp__server__tool` 全名在可见文本里**（太长），但 `title` 与 `aria-label` 保留全名。
  - 字符 / token / 调用列同前；调用 `0` 用 `--text-tertiary`，`>0` 用 `--text-secondary`。
  - 按体量 mid 降序 → 名称码位序；只显示前 15，表下写 `另有 {n} 个工具，合计 {chars} 字符`（字符可加，token 不加总）。
  - 表注：`体量取各自携带时的定义大小；与上面「最常见形状」的合计不要求相等。` 这是两张不同口径的表，必须写明。
  - 展开/收起不动画；`Escape` 收起并把焦点留在按钮上。鼠标点击时显式 `event.currentTarget.focus()`（WKWebView 的鼠标点击不一定给焦点）。
- 这张表与零调用清单同源（union 工具集、代表性形状的体量），但零调用清单只列 `calls === 0` 的前 5 项；全部工具表是完整视图。

---

## 4 装了但没用上

### 4.1 判定

- 工具在窗口内的**任一**有请求的形状里出现过 → 「携带过」。
- 按 0.5 的映射取调用数；`calls === 0` → 候选。
- 样本护栏：`census.totalCalls.withSidechain >= 100` 才判；否则整段换成「样本不足」一行。
- 整台 MCP server 的所有工具都 0 调用 → 一条 `mcp-server`；否则只列单个 0 调用工具（`mcp-tool`）。
- 内置工具按单个工具。
- 只判「本窗口 0 次」，不判「从未使用」；不判「没用」；不推断隐式调用。

### 4.2 呈现与排序

```
装了但没用上                          本窗口携带过、0 次调用
pencil（MCP）· 2 个工具   约 7.6K–9.7K   0 次
Monitor                   约 1.7K–2.2K   0 次
ListMcpResourcesTool      约 0.4K–0.6K   0 次
…
另有 2 项未列出
0 次只代表本窗口；由客户端隐式调用、不产生 tool_use 的工具也可能为 0。
是否停用取决于它是否还会被用到；停用方式取决于工具来源（内置 / MCP / plugin），本卡不代改配置。
```

- 表格列：`项 minmax(0,1fr)`｜`体量 150px`｜`本窗口调用 64px`。行高 26（130% 31.4）。
- 项格：名称（server 组用 sans / 600；单个工具用 mono / 500）+ 来源 tag（`MCP · pencil` / `内置`，`--fs-xs / --text-tertiary`）；`min-width:0; ellipsis`；全名进 `title`。
- 体量格：`约 {low}–{high}` mono / `--fs-sm` / `--text`；表头写 `体量（token / 次携带）`，行内不重复单位。**这是携带时的定义大小，不是窗口加权平均**；标签与全部工具表一致。
- 调用格：`0 次`；`0` mono / 600 / `--text`，`次` `--fs-xs / --text-tertiary`。不用红色、不用警示色——0 次是事实，不是错误。
- 排序：体量 mid 降序 → kind（server 在 tool 前）→ label 码位序。前 5 行；`hidden > 0` 时写 `另有 {n} 项未列出`，不可点、不展开（完整清单在「全部工具」表里，用户可自己展开）。
- **不给合计**：这些工具不保证同时出现在同一次请求里，把它们的体量相加会造出一个不存在的「一次请求」。
- 提示行 `--fs-xs / --lh-xs / --text-tertiary`，2–3 行；它是这一段的口径契约，常显。

### 4.3 样本不足与空清单

| 状态 | 条件 | 渲染 |
| --- | --- | --- |
| 样本不足 | `toolCalls < 100` | 只写一行「本窗口只有 N 次工具调用，样本不足以判断「装了但没用上」。」；不渲染表 |
| 没有零调用 | `eligible` 且 `items.length === 0` | 写一行「本窗口携带的每一项工具都至少调用过一次。」；不渲染表 |
| 形状里没有工具 | `dominant.tools.length === 0` | 写一行「本窗口的请求形状里没有工具定义。」 |
| 有零调用 | `items.length > 0` | 渲染前 5 行 + 提示行 |

- 三种空态都不整卡消失：左栏的来源构成仍然有内容，右栏用一行事实保持两栏平衡。
- 「每一项都调用过」不是绿色贴纸：没有颜色、没有图标、没有「健康」字样；它是一条事实。

### 4.4 不做的

- 不给「停用命令」：不同工具来源（内置 / MCP / plugin / skill）的停用方式不同，写一个通用命令会误导。
- 不给「省多少」：停用后请求形状会变，且不是所有请求都携带它；这不是本卡能算的。
- 不判断「是否值得保留」：这是用户的工作方式，不是数据。
- 不把 0 调用工具标成 `--danger` / `--warning`：warning 是「非确定信息」，0 调用是确定的事实；红色会把审计变成告警。

---

## 5 估算与实测的并列

### 5.1 两个名词，两个总体

| | 左项 | 右项 |
| --- | --- | --- |
| 名词 | 每次请求的固定部分 | 会话首个响应输入 |
| 统计量 | 最常见形状的一次请求，字符估算区间 | 窗口内开始的会话，首个响应的输入中位数 |
| 总体 | matched 请求（含子 agent 会话）中占多数的形状 | 非 subagent、窗口内开始、有首个响应 usage 的会话 |
| 包含 | system + 工具定义 | 该会话自己的固定部分 + 第一条用户消息 + 请求组装；形状可能与左项不同 |
| 来源 | 按字符数估算 | 读自日志的 usage |
| 形态 | 区间 + `约` + `估算` + 琥珀点 | 单值 + `实测`，无圆点 |

- 两个总体不同：左项是「请求」，右项是「会话」。这说明它们不是同一件事的两种精度。
- 右项不是左项的真值，也不是上界：第一条消息可能很短，也可能很长；会话形状也可能比最常见形状更小或更大。所以**不做减法、不做占比、不做「估算偏低 X%」**。
- 右项的副行写 `中位`，左项不写「中位」；统计量不同，读者不会把两个数当同一把尺子的两个刻度。

### 5.2 视觉区隔

- 两列之间 1px `--border` 竖线；`≤1080` 时竖线变横线（`border-top`），两列上下排列。
- 左项有琥珀点，右项没有；左项有 `约` 和区间，右项没有。即使去掉颜色（灰度 / 高对比度），三处差异仍然成立：`估算` vs `实测`、区间 vs 单值、`约` 的有无。
- 两列**不共享**条形、纵轴、进度环。来源条只在左栏的表格里，且是 `aria-hidden` 的比较条。
- 并列说明在两列下方，先读「两个名词」，再读「不是同一件事」；说明不放进 `title`。

### 5.3 实测样本不足

- `sessions < 5`：右列不显示数值，写 `实测样本不足（{sessions} 个会话），不并列。`；左列照常。
- 不拿 1–2 个会话的中位硬撑；也不整卡消失——估算本身不依赖实测样本。
- 如果 `sessions === 0`（窗口内没有开始的会话），同样写样本不足，不写 `0 token`。

---

## 6 空态与样本

| 状态 | 条件 | 渲染 | 文案 |
| --- | --- | --- | --- |
| 没有形状记录 | 全部 inputs 里没有可读的 `api-request-shape` | **组件返回 `null`**，页面不放空壳 | 无。数据层返回 `no-shape` 供测试 |
| 窗口内没有请求 | 有形状，没有时间戳有效的 `api-request` | **`null`** | 无。页面级空态已经在说话 |
| 请求都不匹配 | `matched === 0` | **`null`** | 无。`unmatched` / `noHash` 在模型里可测 |
| 形状为空 | 所有命中形状的 `system` 与 `tools` 都为空 | **`null`** | 无。`empty-shape` |
| 实测样本不足 | `sessions < 5` | 卡照渲染；右列一行提示 | `实测样本不足（N 个会话），不并列。` |
| 零调用样本不足 | `toolCalls < 100` | 卡照渲染；右栏一行提示 | `本窗口只有 N 次工具调用……` |
| 没有零调用 | `eligible` 且无候选 | 卡照渲染；右栏一行事实 | `本窗口携带的每一项工具都至少调用过一次。` |
| 形状里没有工具 | `tools.length === 0` | 卡照渲染；右栏一行事实 | `本窗口的请求形状里没有工具定义。` |
| 部分形状不可读 | `unreadableShapes > 0` | 卡照常；脚注加一句 | `{n} 条形状记录无法读取，已跳过。` |
| 部分请求不可用 | `unusableRequests > 0` | 卡照常；脚注加一句 | `{n} 条请求没有有效时间戳，未计入。` |
| 扫描中 | `scanning` | **页面不渲染整卡** | 页面进度行在说话；避免把半份扫描误判成 0 调用 |

- **为什么空态整卡不渲染**：这张卡的全部价值是「给你看携带了什么、哪些没被用」；没有形状记录时它一句实质内容都给不出，占版面只会让人以为功能坏了。与 Insights / 工作流体检的「没有要说的就不占版面」同一原则。
- 空态不在卡片里放 `EmptyState`：没有可执行动作，也没有可解释的数字。若将来要在数据体检里提示「你的 Claude Code 版本不写 api-request-shape」，那是另一张卡的事。

---

## 7 颜色

### 7.1 全卡颜色表

| 部件 | 令牌 | 规格 |
| --- | --- | --- |
| 卡面 / 表头 | `--bg-subtle` | Panel 原语 |
| 标题 / 值 | `--text` | 标题 600；值 mono 600 |
| 标签 | `--text-secondary` | `--fs-xs / 500` |
| 副行 / 表头 / 表注 / 脚注 | `--text-tertiary` | `--fs-xs` |
| `估算` 二字 | `--text-secondary` / 600 | 与琥珀点成对 |
| `实测` 二字 | `--text-secondary` / 500 | 无圆点 |
| 来源圆点 | `--warning` | 10px；新档 `textEstimated` 仍用它 |
| 来源条轨道 | `--bg-active` | 4px 高；不随字号缩放 |
| 来源条填充 | `--text-secondary` | 单色墨阶，不借 `--chart-*` / `--cat-*` |
| `0 次` 的 0 | `--text` / 600 | 事实，不是错误 |
| `0 次` 的「次」 | `--text-tertiary` | 量词 |
| 两栏分隔线 | `--border` | 1px |
| 焦点环 | `--ring` / `--focus-ring-width` | 高对比度 3px 自动 |
| 表注 / 提示行 | `--text-tertiary` | `--fs-xs` |

- `tokens.css` 零 diff；卡片模块 CSS 里没有十六进制颜色。
- 除 `ProvenanceBadge` 的琥珀点外，**零语义色**：没有 `--danger` / `--success`，也没有 `--warning` 的其它消费者。`--warning` 的正确语义是「非确定信息」，这里只标估算，不标「没用」。
- 没有 `opacity` / `fill-opacity` / `color-mix` / `box-shadow`。
- 颜色不是唯一通道：估算有文字 + 区间 + 圆点；实测有文字 + 单值；零调用有 `0 次`；条形有数字；焦点有环。

### 7.2 深色

- 琥珀点 `--warning` #e0a33e 在面板 #14161a 上约 7:1；10px 圆点可见。
- `--text-secondary` #b4bcc6 的条填充在 `--bg-active` #2a2e34 轨道上约 5:1；轨道作为「未达」可见。
- `--text-tertiary` #8b939e 的副行/脚注约 5.5:1；它承载口径，不是装饰，仍在正文可读范围。
- 两栏竖线 `--border`（白 0.14）在深底可见；不额外加深。

### 7.3 高对比度

- 琥珀点 `--warning` 浅 #7a4f00 / 深 #ffc75e；文字 `--text` / `--text-secondary` 全部 ≥ 7:1。
- 条轨道 `--bg-active`（浅 #d8e0ea / 深 #343434）、填充 `--text-secondary`（浅 #1f2b3a / 深 #dcdcdc），两套都 ≥ 7:1。
- 两栏分隔线 `--border` 变实色 #6b7280 / #767676；表格行距不依赖半透明。
- 焦点环 3px（`--focus-ring-width` 自动）；没有低透明度叠层。
- 个性化强调色只影响 `--accent` / `--ring`（本卡的焦点环），不带走估算的琥珀点与墨色。

---

## 8 响应式、字号档、主题

### 8.1 宽度 960

- 内容区约 636。两栏在 `≤1080px` 塌成单列：左栏来源构成（约 190px 高）+ 右栏零调用（约 130–190px）+ 并列读数（从两列变上下，约 118px）+ 脚注（6–8 行）。
- 表格列：来源 `minmax(0,1fr)` + 72 + 150 + 40 + 3×8 gap ≈ 286 固定；来源列约 340，足够放 `MCP · context7 · 2 个`。
- 零调用表：项 `minmax(0,1fr)` + 150 + 64 + gaps ≈ 230 固定；项列约 400，足够。
- 全部工具表：工具 `minmax(0,1fr)` + 72 + 150 + 64 + gaps ≈ 310 固定；工具列约 320；长 MCP 短名 + tag 可能折行，允许行高长高，不裁字。
- 表头覆盖率：`1,240 条请求 · 全部关联` 约 180px（100%）/ 230px（130%）；标题约 90px；加内距与 gap 约 360 < 636，不折行。若数字更长，`actions` 允许折两行，表头长高。
- 页面无横向滚动；卡片无卡内横向滚动。

### 8.2 130% 字号档

| 位置 | 100% | 130% | 防护 |
| --- | --- | --- | --- |
| 标题 | 13px | 16.9px | Panel h2 令牌派生 |
| 值 | 15px / 22 行高 | 19.5px / 28.6 | `--fs-md` / `--lh-md` |
| 区间 | `20.0K–25.8K` ≈ 150px | ≈ 195px | 两列每列约 500px（1076 内容区），够；960 单列更宽 |
| 来源表 | 4 列 | 4 列 | 固定列 72+150+40，来源列 ≥ 280；`white-space: nowrap` 只在数字列 |
| 行高 | 26 | 31.4 | `calc(var(--lh-sm) + 8px)`；不写死 height |
| 来源条 | 4px × 40 | **4px × 40（不缩放）** | 图形是「形」，不跟 `--font-scale` |
| 脚注 | 3–4 行 | 5–7 行 | 允许换行，不 max-height |
| 整卡 | 420–470 | 520–580（1076 宽）；680–780（960 宽） | 页面滚动，不压缩字号 |

- **最容易破的三处**：`约 20.0K–25.8K token` 被写成 `white-space: nowrap` 且列宽不够（撞出卡片）→ 两列在 130% 仍够，但 960 必须单列；来源表的数字列用固定 px 且按 100% 定宽（130% 下 `14.3K` 与来源名挤在一起）→ 150/72 是按 130% 量出的固定值；零调用表的项名不 ellipsis（长 MCP 工具名把行撑宽）→ 必须 `min-width:0` + ellipsis + title。
- 130% 下**不减少来源行、不隐藏零调用前 5 行**：这是数据规则，不是排版妥协。
- 90% 档只缩小字号，布局不变；两列仍并排（>1080），表格列宽不变。

### 8.3 深色 / 高对比度

- 组件里没有 `@media (prefers-color-scheme)`；主题由 `data-theme` 决定。
- 深色：琥珀点、墨色条、tertiary 脚注都可见；两栏竖线在深底偏淡，但行距与表头承担分组。
- 高对比度：条、分隔线、焦点环全部换成实色或 3px 环；琥珀点在两套高对比度主题里都 ≥ 7:1。
- 不依赖色相：估算靠 `估算` 二字 + `约` + 区间 + 圆点；零调用靠 `0 次`；实测靠 `实测` 二字 + 单值。

---

## 9 交互与可达性

### 9.1 交互

- 整卡只有**一个**可聚焦控件：「全部工具的体量」按钮。表格行不可点、不可悬停展开、不下钻会话。
- 点击按钮展开/收起全部工具表；`aria-expanded` / `aria-controls`；`Escape` 收起并把焦点留在按钮上；点击时显式 `focus()`。
- 窗口切换（7/30/90）后整卡重算；展开态保持（如果表仍在）；没有展开态的滚动位置重置。
- 不新增 loading / skeleton / toast；扫描中整卡不渲染。

### 9.2 键盘

| 键 | 行为 |
| --- | --- |
| `Tab` | 进入「全部工具的体量」按钮（唯一停点）；再 Tab 离开卡片 |
| `Enter` / `Space` | 展开 / 收起（原生 button） |
| `Escape` | 展开时收起；收起时不拦截 |

- 焦点环：`outline: var(--focus-ring-width) solid var(--ring)`，`outline-offset: var(--focus-ring-offset)`，`border-radius: var(--r-xs)`。按钮在卡片体内距内，离 Panel 边缘 ≥ 12px，环不会被裁。
- 没有 roving tabindex、没有方向键导航；控件太少，方向键只会增加学习成本。
- 行不可聚焦；表格的 `th` 不进入 Tab 序。

### 9.3 ARIA 与探针

| 探针 | 挂在哪 | 值 |
| --- | --- | --- |
| `data-probe="setup-tax"` | 卡片根 | 固定 |
| `data-probe="setup-tax-coverage"` | 表头覆盖率 | 固定 |
| `data-probe="setup-tax-estimate"` | 估算读数 | `data-kind="estimate"` |
| `data-probe="setup-tax-measured"` | 实测读数 | `data-kind="measured"` |
| `data-probe="setup-tax-note"` | 并列说明 | 固定 |
| `data-probe="setup-tax-breakdown"` | 来源表 | 固定 |
| `data-group` | 来源组行 | `system` / `builtin` / `mcp:<server>` |
| `data-system-block` | system 子行 | `data-block-kind` 五档 |
| `data-tokens-low` / `data-tokens-high` | 来源行 | 原始整数（测试用） |
| `data-probe="setup-tax-unused"` | 零调用小节 | 固定 |
| `data-unused-item` | 零调用行 | `data-unused-kind` = `mcp-server` / `mcp-tool` / `builtin` |
| `data-calls` | 零调用行 / 工具行 | 原始整数（测试用） |
| `data-probe="setup-tax-tools-toggle"` | 全部工具按钮 | 固定 |
| `data-probe="setup-tax-tools"` | 全部工具表 | 固定 |
| `data-tool-row` | 全部工具行 | 固定 |

- 卡片：`Panel ariaLabel="请求固定开销"` → `region`「请求固定开销」。
- 估算值：`aria-label="约 20,000 到 25,800 token，估算"`；可见的 `约` / 区间 / `token` / `估算` 保持原文，`估算` 二字 `aria-hidden`（来源由圆点承担）。
- 实测值：`aria-label="30,200 token，实测，中位"`；`实测` 二字 `aria-hidden`。
- 来源圆点：`ProvenanceBadge` 的 `aria-label="数据来源：按字符数估算，ASCII 3.5–4.5 · 非 ASCII 1–2 字符/token"`。
- 两张表都有 `<caption class="srOnly">`；来源表的 caption 说明「按最常见形状的一次请求，条形只用于比较」；零调用表的 caption 说明「本窗口携带过、0 次调用的工具，按体量降序」。
- 表格的 `th` 用 `scope="col"` / `scope="row"`；数字列 `text-align: right`，来源/项列左对齐。
- 没有 live region：数字不随时间自动变化；窗口切换是用户主动动作，表格重渲染即可，`aria-expanded` 已播报展开状态。
- 没有 `data-shape-hash`、没有原文、没有 `requestDigest`；测试断言 `container.innerHTML` 不包含夹具里的 sentinel 文本与 hash。

---

## 10 验收清单

### 10.1 单元测试（`requestShape.test.ts`）

- [ ] `countCodePoints`：纯 ASCII、CJK、emoji（代理对）、组合字符；按码位而不是 UTF-16 单元；空串；超长文本；任何形态都不 throw。
- [ ] `estimateTokens`：`low <= mid <= high`；ASCII 与 non-ASCII 分别套 3.5–4.5 / 1–2；取整；0 字符给 0；大数不溢出；恰好边界的比例。
- [ ] `measureRequestShape`：`system[]` 的 `text` 计数；`tools[]` 的 `name + description + input_schema` 计数；缺失字段按空；`safeStringify` 不抛；重名工具去重；**测量结果里没有任何原文**（用 sentinel 断言）。
- [ ] system 分类：`base`（短、无标题）、`instructions`（标题 + 指令词）、`injected`（`<system-reminder>`）、`mixed`（两者都有）、`unknown`（长、无标题）；混合块不会被硬拆。
- [ ] 畸形 shape / request：非对象、缺 `shape`、`system` 不是数组、`tools` 项不是对象、`input_schema` 是循环引用（手造）；返回 null/跳过并计数，不 throw。

### 10.2 单元测试（`setupTax.test.ts`）

- [ ] 窗口：`now` 当天本地零点起算；`>= startTs` 包含、`< startTs` 不包含；不设右界；DST 日不位移（用 `addLocalDays`）。
- [ ] 形状表从全部 inputs 构建：形状记录在窗口外、请求在窗口内 → 仍命中；形状记录时间不参与窗口。
- [ ] 覆盖率：`total` / `matched` / `unmatched` / `noHash` / `coverage` 正确；`matched === 0` → `no-match`；`total === 0` → `no-request`；无形状 → `no-shape`；形状为空 → `empty-shape`。
- [ ] 去重：同一 hash 的多条 shape 记录只保留一条；同 hash 不同字节计入 `shapeConflicts`（测试用），不污染结果；`shapeRecords` 是去重前条数，`allDistinctShapes` 是全部输入的不同 hash 数，`distinctShapes` 是本窗口请求用到的不同 hash 数。
- [ ] dominant：按 matched 请求数取最多；并列取 hash 码位序最小；`share` 分母是 matched；只有一种形状时 `spread === null`；多种时 `spread.min/max` 是各形状 mid 的最小/最大。
- [ ] 来源分组：`system + builtin + mcp:<server>` 的 low/high 之和 = dominant 的 low/high（取整前）；MCP server 名可从 `mcp__server__tool` 正确拆出（server 可含单下划线）；畸形 `mcp__` 名进 `(unknown)` 或整名兜底，不 throw。
- [ ] 调用映射：`Bash` → `builtin:Bash`；`mcp__pencil__x` → `mcp:pencil` 的 `tools[x]`；`Agent` / `Task` → 全部 `subagent:*` 求和；`Skill` → 全部 `skill:*` 求和；sidechain 调用计入；`unmatched` 的 tool_use 也计入。
- [ ] 零调用：只取 `calls === 0`；整台 MCP server 全零 → `mcp-server` 一项；一个工具在用 → 只列零调用的 `mcp-tool`；内置工具逐项；union 跨有请求的形状；代表性体量取「包含它、请求数最多的形状」；排序 deterministic；`TOP_UNUSED` 截断与 `hidden` 正确。
- [ ] 护栏：`toolCalls === 99` → `eligible === false`；`100` → `true`；恰好 100 判；低于 100 即使有候选也不显示。
- [ ] 实测：只取非 subagent、最早记录 `>= startTs`、`firstResponse.timestamp <= now`、`inputTokens > 0` 的会话；输入侧 = input + cacheCreation + cacheRead；中位（偶数取中间两数平均）；`< 5` 时模型仍有 median 但组件不显示；未来时间戳排除；subagent 排除；窗口前开始的会话排除。
- [ ] 文本安全：`JSON.stringify(setupTax)` 不含 system 原文、tool description、schema 值、`requestDigest`、绝对路径；只含工具名、计数、区间。
- [ ] 确定性：同一 inputs/days/now 两次结果逐字相同；不读 `Date.now()`；排序用码位序，不用 `localeCompare`。
- [ ] 数值：无 `NaN` / `Infinity` / `undefined`；`low <= mid <= high`；百分比 / 字符 / token 格式正确；0 字符不显示负数。

### 10.3 组件测试（`SetupTaxPanel.test.tsx`）

- [ ] 渲染 `region`「请求固定开销」；`data-probe="setup-tax"`；覆盖率读数与夹具一致。
- [ ] 估算：可见文本含 `约`、区间、`token`、`估算`；圆点有 `aria-label="数据来源：按字符数估算…"`；**没有**单点数值；`aria-label` 拼全 low/high。
- [ ] 实测：可见文本含单值、`token`、`实测`；**没有** `约`；副行含 `中位` 与会话数；没有绿色/琥珀圆点。
- [ ] 并列说明存在，含「包含它自己的固定部分与第一条消息」「不是同一件事的两种精度」；不是 `title`。
- [ ] 主导句：`share ≥ 50%` / `< 50%` / 只有一种形状三种文案分别正确；`< 50%` 时不写「最常见」而写「没有占多数的形状」。
- [ ] 来源表：`system` 组行 + 子行（≤4）；`内置工具` 行；每个 MCP server 一行；`data-group` 正确；各行 `data-tokens-*` 与模型一致；条宽按最大 mid 归一；`system + builtin + mcp` 的显示值相加与 headline 在 0.1K 内。
- [ ] 零调用：前 5 行、排序、`0 次`、server 组 / 单个工具 / 内置三种 kind；`hidden > 0` 时 `另有 N 项`；样本不足一行；空清单一行；提示行存在。
- [ ] 实测样本 < 5：右列显示「实测样本不足」，不显示数值；左列照常。
- [ ] 空态：`no-shape` / `no-request` / `no-match` / `empty-shape` 时组件返回 `null`（`queryByRole("region", { name: "请求固定开销" })` 为空）。
- [ ] 展开：点按钮 → 表格出现；`aria-expanded` 切换；再点收起；`Escape` 收起且焦点在按钮；点击时 `focus()`。
- [ ] 表格行不是按钮、不可聚焦；整卡只有一个 Tab 停点。
- [ ] CSS：模块 CSS 剥注释后无十六进制；无 `--danger` / `--success` / `--chart-*` / `--cat-*`；`--warning` 只出现在 `ProvenanceBadge`，不出现在卡片的模块 CSS；无 `color-mix` / `opacity` / `fill-opacity` / `box-shadow`；无固定 `height`；无 `max-height` / 卡内滚动容器。
- [ ] 130%：根元素加 `--font-scale: 1.3`；两栏在 960 塌成单列；区间不撞出卡片；来源表数字列不重叠；零调用项名 ellipsis；脚注不裁字。
- [ ] 960：无页面横向溢出；表头不重叠；两栏竖线变横线；展开表可读。
- [ ] 文本安全：`container.innerHTML` 不含 sentinel 原文、tool description、schema 值、shapeHash、`requestDigest`。

### 10.4 e2e（Chromium + WebKit）

- [ ] 新夹具 `setupTaxScenario()`：2–3 种形状（一种占多数）、20+ 条 `api-request`（都带 `shapeHash`）、1 条没有 hash 的旧请求、1 条 unmatched hash；system 2 块（一块 base、一块 mixed）；工具含 1 个内置零调用、1 台 MCP server 全零、1 台 MCP server 部分在用；6 个窗口内开始的会话带首个响应 usage。
- [ ] 用量档滚到卡片：region「请求固定开销」可见；`data-probe` 存在；覆盖率、dominant share、估算区间、实测中位与夹具一致。
- [ ] 估算文本含 `约` 与区间，实测文本不含 `约`；圆点的可访问名正确；并列说明可见。
- [ ] 来源表行数、`data-group`、`data-system-block`、`data-tokens-*` 与夹具一致；MCP 分组正确。
- [ ] 零调用清单：前 5 行、server 组与单个工具的规则、`0 次`、`另有 N 项`；样本不足夹具只显示一行。
- [ ] 展开全部工具：15 行上限、`另有 N 个`、`Escape` 收起、焦点回按钮。
- [ ] 无 shape 夹具：`region` 不存在；「工具与 Skill」普查仍在（证明不是整页空态）。
- [ ] 窗口切 7/30/90：卡片重算，不报错；展开态保持；没有横向溢出。
- [ ] 130%：960 宽下两栏塌成单列、无重叠、无横向溢出；表格数字不撞列。
- [ ] 深色 / 高对比度：琥珀点、墨色条、`估算` / `实测` 文字都可辨；模块无语义色（组件测试守）。
- [ ] `page.locator('[data-probe="setup-tax"]').innerHTML()` 不含 sentinel 原文与 shapeHash。

### 10.5 截图与真机

- [ ] 演示数据加入**合成**的 `api-request-shape` 与 `api-request` 记录：至少 1 种形状、5+ 条请求、1 个零调用内置工具、1 台全零 MCP server、5+ 个窗口内开始的会话；文本是合成字符串，不含任何真实内容。
- [ ] 演示数据的 `parsed` 现在会消费 `api-request` / `api-request-shape`，不再计入 `unknownTypeCounts`；数据体检夹具的未知类型数字随之更新。
- [ ] `docs/screenshots/views.json` 新增 `usage-setup-tax`（元素截图目标 `[data-probe="setup-tax"]`）；`usage` / `usage-below` 因页面新增卡片重出 8 张 PNG；manifest 哈希更新；`./scripts/check-screenshots.sh` 通过。
- [ ] `./scripts/gui-test.sh --build` 全绿；用量页 960×640 无横向溢出、无卡内纵向滚动；本机日志没有 shape 记录时卡片不出现、不报错。
- [ ] 截图与仓库里不出现真实 system / tool 文本、shapeHash、绝对路径。

### 10.6 门禁与红线

- [ ] `tokens.css` 零 diff；卡片模块 CSS 无十六进制颜色。
- [ ] 新增的 `textEstimated` 档只在 `provenance.ts` / `ProvenanceBadge.module.css` 加一行标签与一个 `--warning` 类；不新增颜色令牌。
- [ ] 零新增 Tauri 命令、零网络请求、零新增权限；组件只吃 `setupTax`，不从磁盘/配置读取任何东西。
- [ ] 不读取 `~/.claude/settings.json`、`.mcp.json`、skills 目录；不推断 plugin / skill / hook 归属。
- [ ] 不提交生成产物；`CHANGELOG.md` 的 `[Unreleased]` → Added，中文条目。
- [ ] `./scripts/lint.sh`、`npm --prefix web test`、`npm --prefix web run build`、`cargo fmt --check`、`cargo clippy -D warnings`、`cargo check`、`cargo test` 全绿。

---

## 11 实现落点

**新增**

- `web/src/features/sessions/requestShape.ts` — `measureRequestShape`、`measureSystemBlock`、`countCodePoints`、`estimateTokens`、类型；**只出计数，不出原文**。
- `web/src/features/sessions/requestShape.test.ts`
- `web/src/features/usage/setupTax.ts` — 窗口、覆盖率、dominant、来源分组、调用映射、零调用、实测中位、文案；纯函数。
- `web/src/features/usage/setupTax.test.ts`
- `web/src/features/usage/SetupTaxPanel.tsx` + `.module.css` + `.test.tsx`
- `web/e2e/setup-tax.spec.ts`
- `docs/design/setup-tax.md`（本文）

**修改**

- `web/src/features/sessions/parseJsonl.ts`：在跳过过滤之前消费 `type === "api-request"` 与 `type === "api-request-shape"`（与 `pr-link` 同一位置）；`ParserState` 增加 `setupTax`；shape 记录立刻走 `measureRequestShape`，**原文在这一步丢弃**；`api-request` 只保留 `{ timestamp, shapeHash }`。两者都不进 `skippedCounts` / `unknownTypeCounts`。`parseJsonl.test.ts` 补：消费、去重、覆盖率、畸形、无原文。
- `web/src/features/sessions/types.ts`：`ParsedSession.setupTax?: SetupTaxSessionFacts`；`RequestFact` / `ShapeMeasure` 类型从 `requestShape.ts` 导入。
- `web/src/features/usage/usageAggregations.ts`：`UsageSessionInput.setupTax?: SetupTaxSessionFacts`（只加字段，不参与既有聚合）。
- `web/src/features/usage/useUsageOverview.ts`：扫描时把 `parsed.setupTax` 放进 `UsageSessionInput`。
- `web/src/features/usage/UsageOverviewPage.tsx`：
  - `census` 的 memo 改为 `toolCensus(inputs, days, readouts.now)`，依赖加 `readouts.now`；这样普查与本卡窗口完全一致（`dayStartOf` 一天内不变，30s tick 结果稳定）。
  - `const setupTax = useMemo(() => buildSetupTax(inputs, days, readouts.now, census), [inputs, days, readouts.now, census]);`
  - `{!scanning && setupTax ? <div className={styles.compactionRow}><SetupTaxPanel tax={setupTax} /></div> : null}` 放在 `ToolCensusPanel` 的 `.compactionRow` 之前。
- `web/src/features/usage/provenance.ts`：`Provenance` 增加 `"textEstimated"`；`PROVENANCE_LABELS.textEstimated = "按字符数估算"`。
- `web/src/features/usage/ProvenanceBadge.module.css`：`.textEstimated { background: var(--warning); }`（与 `.estimated` 同色，不新增令牌）。
- `web/src/features/usage/ProvenanceBadge.test.tsx`：新增档位的 label / title / aria-label。
- `web/src/demo/demoData.ts`：加入合成 shape / request 记录；`demoData.test.ts` 断言卡片可渲染、没有原文。
- `docs/screenshots/views.json`、`web/e2e/screenshots.spec.ts`、`docs/screenshots/manifest.json`、`usage` / `usage-below` / `usage-setup-tax` PNG。
- `CHANGELOG.md` 的 `[Unreleased]`。

**复用而不是重写**

- `ProvenanceBadge` / `PROVENANCE_LABELS`（新增一档，不另造徽章）。
- `Panel`（表头 / 体内距 / 边框）。
- `toolCensus` / `censusKeyId` / `classifyToolUse` / `ToolCallFact`（调用次数与 MCP 拆分）。
- `addLocalDays` / `dayStartOf`（窗口）。
- `tokenTotals.ts` 的口径（输入侧三计数；不要把 output 加进来）。
- `safeStringify`（外部日志的安全序列化）。
- `formatTokenCount` 只用于**实测**与字符数；估算用本地 `formatEstimateRange`。
- `sessionTitle` 不用于本卡（不展示会话名；实测只给数量与中位）。

**不做的**

- 不读 `~/.claude` 的配置、不列已装 skills / plugins / hooks、不调 GitHub、不联网。
- 不把 shape 原文、tool description、schema、`requestDigest` 写进模型 / DOM / title / aria-label / 导出 / 日志。
- 不做自动停用按钮、不做「一键优化」、不给节省估算。
- 不做按模型拆、不按项目拆、不做时间趋势（本卡是窗口内的结构，不是变化）。
- 不把本卡加进用量快照 / JSON 导出；如果将来要加，只能带名称与尺寸，且沿用「不展示原文」的硬边界。

---

## 12 最容易出错的三个点

1. **把形状记录当成采样率**
   `api-request` 自带 `shapeHash`，形状记录是按内容去重的快照。本机抽样 10,238 条请求全部命中 22 种形状；拿 193 条记录 ÷ 22,071 条请求得出「覆盖率 0.9%」是错的。必须先建全局 hash 表、按请求报 `matched/total`，未匹配的请求不进分母、不外推。覆盖率低时如实写「N 条没有对应形状，未计入」，不要用形状记录数冒充样本量。

2. **让 shape 原文进了模型或 DOM**
   `system[].text`、tool `description`、`input_schema` 可能含 CLAUDE.md、项目路径、客户信息。解析时必须「量完即丢」：只保留码位数、分类、工具名与 hash；`ParsedSession` / `UsageSessionInput` / 组件 props / DOM / `title` / `aria-label` / 导出里都不能有原文。任何为了「以后可能用」而把 `shape` 塞进 `raw` 或缓存的实现，都会把最敏感的一段会话内容带进搜索索引与截图。测试用 sentinel 断言整条链路。

3. **把估算与实测当成同一件事的两种精度**
   左项是「最常见形状的一次请求里，system + 工具定义的字符估算」，右项是「窗口内开始的会话，首个响应的整次输入实测中位」。右项包含第一条消息、请求组装与会话形状差异；它不是左项的真值，也不是上界。不要做减法、不要算占比、不要写「估算偏低 X%」、不要承诺「关掉某工具省 X%」。两个名词、两种统计量、两套排版，缺一条读者就会把估算当读数。

> 其余容易漏的：`Agent` / `Task` 的调用要汇总全部 `subagent:*` 桶，`Skill` 要汇总全部 `skill:*` 桶，`mcp__server__tool` 要走 `classifyToolUse` 而不是自己 `split`；**不要从 records 重数调用**（会漏 sidechain，约四成）；`Agent` 与 `Task` 同时出现时要合并成一行，别把同一批 subagent 调用显示两遍；零调用清单是 union 口径，但整台 server 只有全部工具都零调用时才合并；每项体量取「包含它、请求数最多的形状」，不是跨形状求和；`system` 混合块不硬拆；`known skipped` 与 `unknown type` 都不能再收 `api-request` / `api-request-shape`；`census` 的 `now` 要和本卡对齐，否则两处对「本窗口」的定义差一个凌晨；估算区间取整后 low/high 可能相等，UI 要退回单值而不是打印 `20.0K–20.0K`。
