# 成本口径分层（Issue #422）· UI/UX 设计规格

**一句话定位**：应用里的每一个美元数字，都主动说清它是**哪种成本**——由产生它的工具自己记录的（`recorded`）、我们按定价快照折算的（`calculated`）、还是模型不在快照里因而算不出的（`unpriced`）；订阅用户额外声明后，再叠一档「订阅内 · 边际成本 $0」（`included`）。**不合并口径、不取平均、不判断哪个更准、不把任何一个数改写成 0。**

作者：liangzhenxiang。日期：2026-12-03。本文只写视觉与交互规格，不含实现代码。所有尺寸以 **CSS px** 为单位；颜色以令牌名为准，文中出现的十六进制只是当前取值的参考，不复制进组件。

---

## 0 先对齐事实与口径

### 0.1 已核对的事实

| 事实 | 值 / 出处 |
| --- | --- |
| `cost-state` 的字段 | `totalCostUSD` / `startTime` / `hasUnknownModelCost` / `modelUsage`（本机样本见 `web/tests/fixtures/changed-files-session.jsonl:24`；调研 `docs/research/competitors-2026-12.md` §候选 7） |
| 现在的处理 | `parseJsonl.ts` 把 `cost-state` 登记在 `SKIPPED_EVENT_TYPES` 里，**只计跳过数，不读字段** |
| `totalCostUSD` 的口径 | 由产生它的工具自己写入；**我们不知道它怎么算**。对订阅用户它也是 API 等价成本，不是实际支出 |
| `hasUnknownModelCost` | 工具自己的标记：总额可能没有包含未定价模型。缺失按 `false`，**不推断** |
| 一次文件里有多条 `cost-state` | 是**累计快照**，不是增量事件。后一条覆盖前一条；**相加会把成本乘成好几倍** |
| 我们的折算口径 | `estimateCost` 对 `input` / `output` / `cacheCreation` / `cacheRead` 四类分别乘 `classRate(family, key)`，未定价模型返回 `unknownModel`，**从不按 0 计**（`web/src/features/usage/pricingSnapshot.ts`） |
| 会话账单的金额格式 | `formatLedgerUsd`：`null` 印 `—`（未知），真 0 印 `$0.00`，`<$0.001` 与三位小数都有专门分支（`costLedger.ts:466-485`） |
| KPI 的金额格式 | `formatUsd`：`0` 与负数印 `$0.00`，≥1000 用千分位整数（`web/src/lib/format.ts:126-130`） |
| 来源徽章 | `Provenance` 五档：`logged` 不渲染（Issue #339）、`estimated` / `inferred` / `textEstimated` 是 `--warning` 圆点、`snapshot` 是灰点（`provenance.ts`、`ProvenanceBadge.tsx`） |
| 会话账单的宿主 | 会话分析页的「账单」标签页（`SessionAnalyzerPage.tsx:78`），中间栏 `.pane`；960 窗口下内容宽约 **640** |
| KPI 读数行 | 五列网格，`@media (max-width: 900px)` 塌成两列；脚注 `grid-column: 1 / -1`（`UsageOverviewPage.module.css:78-175`） |
| 用量页文档流 | 单列纵向 flex、卡间距 `var(--sp-3)`=12；960 窗口内容区约 636（`UsageOverviewPage.module.css:1-12`） |
| 字号档 | 90%–130%，只缩放字号与行高（`--fs-*` / `--lh-*`），间距与图形不缩放（`tokens.css:121-154`） |
| 语义色 | `--warning` = 非确定信息；`--danger` = 确定的错误；`--success` = 确定的正常读数；`--chart-*` / `--cat-*` 严禁互借（`tokens.css:49-99`） |
| 设置面板 | 分组「计费窗口」已有「订阅计划 / 5 小时窗口上限 / 周预算」（`ThresholdsPanel.tsx:826-920`）；开关型控件一律用原生 checkbox + `aria-labelledby`（同文件 `TrayReadoutSection`） |
| 订阅声明 | **日志里没有这个信息**，应用也不联网，只能由用户自己声明；默认「未声明」不等于「按量付费」 |

### 0.2 核心问题与结论（先给答案）

| 问题 | 结论 |
| --- | --- |
| 1. 两个成本数并列时说人话 | **不是并列比较，是同一段会话的两条口径登记。** 上下两行、同一个标签列、同样的字重与金额格式；两行之间 1px 发丝线，**不用竖分隔线、不做左右两栏、不画同一根条形**。措辞固定为「Claude Code 记录」与「按定价快照折算」，下方一句常显契约：「两个数字可以不同，这不是错误」。禁止出现「误差」「实际」「真实」「以哪个为准」「差 X%」。 |
| 2. 订阅开关怎么不误导 | **数字本身一个字都不改**，只在数字**后面**加一枚文字标签 `订阅内 · 边际成本 $0`，并用一句脚注说明「$0 是订阅内的边际成本，不是这些 token 的 API 标价；月费不在这里分摊」。绝不把主读数改成 `$0.00`、绝不加第二个 `$0` 大数字、绝不划掉原值。开关默认关闭 = **未声明**，不是「按量付费」。 |
| 3. 占比的基数 | **全部窗口 token（四类之和），不是已定价部分，也不是美元。** 每个 token 按会话**互斥**归属一个口径：有 `cost-state` → `recorded`；否则模型可定价 → `calculated`；否则 → `unpriced`。三者之和 = 100%。用美元做基数必然重复计数（记录金额与折算金额测的是同一批 token）；用「已定价部分」做基数则 `unpriced` 永远是 0%，问题被定义掉。 |
| 4. 徽章体系怎么扩展 | **不扩展 `Provenance` 枚举，一枚圆点都不加。** 来源（读自日志 / 估算 / 推算）与口径（记录 / 计算 / 无法定价）是**两根正交的轴**；合进一个枚举会长成 8 档以上，10px 的点也表达不了「来源 × 口径」。口径改用**纯文字标签**（`--fs-xs / 600`，无底色、无圆点、无描边），且全屏只出现在一个块里。为什么不会变成徽章墙：新增圆点数为 **0**。 |
| 5. 空态 | **没有 `cost-state` 就不渲染「记录」行**，不写 `—`、不写 `$0.00`；只保留「按定价快照折算」一行，并加一句「本会话日志没有成本记录」。整块只有一行事实，不占版面。 |
| 6. 130% / 960 | 会话账单在 960 下内容宽约 640，两列定义表放得下；数值列 `white-space: nowrap`，标签列固定 132、不随字号缩放；副行允许折行、不裁字。KPI 口径带在 960 下是整行，图例 `flex-wrap`，条形固定 4px 不缩放。 |
| 7. 深浅色 / 高对比度 | 零新增颜色令牌，`tokens.css` 零 diff。条形只用三级墨阶（`--text` / `--text-secondary` / `--text-tertiary`），轨道 `--bg-active`；不借 `--chart-*` / `--cat-*` / 语义色。高对比度下三级墨阶全部 ≥7:1。 |

### 0.3 与既有卡的区隔

| 本卡 | 已有近似物 | 区别 |
| --- | --- | --- |
| 成本口径 | 会话账单收据（Round BB） | 收据回答「四类 token × 单价 = 多少钱」；本块回答「这个金额属于哪种成本口径」。收据仍然只有一种口径（`calculated`），本块在它上面加一层**登记**。 |
| 成本口径 | 用量页 KPI「估算成本」 | KPI 是窗口级的一个数；本块给这个数补上口径占比，并说明它旁边还有一个「工具记录」的口径存在。 |
| 成本口径 | 成本沙盘（F4） | 沙盘是**假设推演**（`--chart-1-soft`，不写回设置）；本块是**事实登记**，不做推演、不给节省。 |
| 成本口径 | 来源徽章 | 徽章回答「这个数字是不是估算」；本块回答「这个数字是什么」。两者不合并（§5）。 |
| 成本口径 | 「估算，不是账单」脚注 | 脚注是一句免责；本块是**结构化的口径**：每个数字旁边都有它的口径，不靠读者记住脚注。 |

### 0.4 数据契约（纯函数层）

建议两个模块，职责分开：

- `web/src/features/sessions/costState.ts` —— **解析层的测量**：从 `cost-state` 记录里取 `totalCostUSD` / `startTime` / `hasUnknownModelCost`，做合法性校验，**不保留 `modelUsage`**。
- `web/src/features/usage/costProvenance.ts` —— **窗口聚合**：按会话判定口径、token 占比、取整、订阅状态叠加。

```ts
// costState.ts —— 解析层
export type CostStateRecord = {
  /** 文件顺序里**最后一条有效快照**的 totalCostUSD（USD）。不是求和。 */
  totalCostUSD: number;
  /** 该快照的 startTime（ms）；缺失 / 非法为 null。仅诊断用，不渲染。 */
  startTime: number | null;
  /** 工具自己的标记：总额可能没有包含未定价模型。缺失按 false。 */
  hasUnknownModelCost: boolean;
  /** 读到几条有效快照（诊断 / 测试用，不渲染）。 */
  snapshots: number;
  /** 读到但不可用的记录数（缺总额 / 非有限 / 负数）。 */
  unreadable: number;
};

/** 解析一条 cost-state；不可用时返回 null，并让调用方累加 unreadable。 */
export function parseCostState(value: unknown, timestamp: number | null): CostStateRecord | null;
```

```ts
// costProvenance.ts —— 聚合层
export type CostBasis = "recorded" | "calculated" | "unpriced";

/** 订阅声明：未声明 / 已声明订阅 / 无法判断（本机设置读取失败）。 */
export type SubscriptionState = "undeclared" | "subscribed" | "unknown";

export type CostSessionFact = {
  /** 解析层的结果；没有 cost-state 时为 null。 */
  recorded: CostStateRecord | null;
  /** 四类 token 之和（input + output + cacheWrite + cacheRead）。 */
  tokens: number;
  /** 模型在快照里的 token 之和。 */
  pricedTokens: number;
  /** 模型不在快照里的 token 之和。 */
  unpricedTokens: number;
  /** 按定价快照折算的美元（只含 pricedTokens）。 */
  calculatedUsd: number;
  /** 无法定价的调用次数（与 `CostLedger.unpricedCalls` 同口径）。 */
  unpricedCalls: number;
  /** 该会话的计价截止日期；直接透传 `PRICING_AS_OF`。 */
  pricingAsOf: string;
};

export type CostProvenance = {
  status: "ok" | "no-usage";
  window: { startTs: number; days: number };
  /** 每个口径的 token 与会话数；三者互斥，合计 = totalTokens / 参与会话数。 */
  basis: Record<CostBasis, { tokens: number; sessions: number }>;
  /** 原始占比 0..1，三者之和为 1（totalTokens > 0 时）。 */
  shares: Record<CostBasis, number>;
  /** 显示用整数百分比，最大余数法取整，三者之和恒为 100。 */
  sharePercents: Record<CostBasis, number>;
  totalTokens: number;
  recorded: { sessions: number; unknownModelSessions: number } | null;
  calculated: { usd: number; sessions: number; pricingAsOf: string };
  unpriced: { tokens: number; calls: number; sessions: number };
  subscription: SubscriptionState;
  caveats: {
    unreadableCostStates: number;
    /** 文件里出现过多条 cost-state 的会话数（诊断用，不渲染）。 */
    sessionsWithMultipleSnapshots: number;
  };
};
```

### 0.5 口径细节

**解析 `cost-state`**

- 从 `SKIPPED_EVENT_TYPES` 移出，在跳过过滤器**之前**消费（与 `pr-link` / `api-request` 同一位置）。既不进 `skippedCounts`，也不进 `unknownTypeCounts`。
- `totalCostUSD` 必须是有限、`>= 0` 的数字；缺失、`NaN`、`Infinity`、负数都视为不可用，`unreadable += 1`，该条不产生口径。
- **多条记录取文件顺序里最后一条有效的**，不求和。若最后一条不可用、更早的一条有效，仍取更早那条有效值（「最后一条有效」不是「最后一条」）。
- `startTime` 接受数字（ms）或可被 `Date.parse` 的字符串；非法为 `null`。**只用于诊断与测试，不渲染**——界面上「写入于」用的是记录自身的 `timestamp`，不是 `startTime`。
- `hasUnknownModelCost` 只认严格布尔值；缺失按 `false`，不从 `modelUsage` 推断。
- `modelUsage` **不解析**（Issue 明确：先只报总额）。它里面是模型 id 与明细，属于会话内容，不进任何 UI 模型、DOM、`title`、`aria-label` 或导出。

**会话级口径判定（互斥，有优先级）**

```
if (recorded !== null)            basis = "recorded"    // 工具给了总额，就按记录口径登记
else if (pricedTokens > 0)        basis = "calculated"  // 没有记录，但有可定价 token
else if (tokens > 0)              basis = "unpriced"    // 有 token，但模型都不可定价
else                              不计入占比分母
```

- **一个会话只进一个桶。** 有 `cost-state` 的会话即使同时有可定价 token，也只算 `recorded`，不重复算 `calculated`。这正是「口径」与「算法」的区别：我们不是在给同一批 token 算两遍钱，而是在说这段会话属于哪种记录方式。
- `recorded === null` 且 `pricedTokens > 0` 且 `unpricedTokens > 0` 的混合会话归 `calculated`；未定价部分不摊进任何地方，只在会话卡的「无法定价」行里如实出现。
- 有 `cost-state` 但 `tokens === 0` 的会话：计入 `recorded.sessions`，对 token 占比贡献 0。占比按 token，会话数是另一个独立事实，两者不要求相等。
- 没有 `cost-state`、也没有任何 usage 的会话：不进分母、也不进任何会话数。

**占比的基数（正面回答 Issue 的问题）**

- 基数是 **`totalTokens`（窗口内全部会话的四类 token 之和）**，不是「已定价部分」。
- 理由：若用已定价部分做分母，`unpriced` 的定义就是「不在分母里」，它只能恒等于 0%——问题被定义掉了。用全部 token 做分母，`无法定价 K%` 才是一个真实、可行动的读数。
- 百分比**不是金额占比**，卡面必须写出来。记录金额与折算金额是同一批 token 的两种测法，**不能相加、不能相除**。
- 显示取整用**最大余数法（Hamilton）**：先 `floor`，再把剩余名额按小数部分从大到小补，保证三个整数之和恒为 100。**禁止各自四舍五入**——那会得到 99% 或 101%，而一块写着「合计 100%」的读数出现 99% 会让整块失去可信度。
- 某个口径 `share > 0` 但取整为 0 时，显示 `<1%`，不显示 `0%`（`0%` 会被读成「没有」）。

**汇总级为什么不加总记录金额**

- 单个会话的 `totalCostUSD` 是工具给这一段会话的总额，会话卡里可以如实显示。
- 但**跨会话相加有重复计数的风险**：子 agent 会话的成本是否已滚进父会话，由工具决定，日志里看不出来。我们不知道，就不加。
- 因此汇总级**只给 token 占比与会话数**，不给「记录合计 $X」。单个会话的记录金额在会话账单里给。这条要在脚注里写出来，否则用户会问「为什么没有总额」。

**订阅声明**

- 住在设置里，是一个全局声明（`web/src/features/settings/subscription.ts`，localStorage 键 `cca-subscription`），不是每个会话一个。
- 三态：
  - `undeclared`（默认，键不存在）：不渲染任何标签。脚注写「未声明付费方式；日志里没有订阅信息」。
  - `subscribed`：两个口径的金额后都挂 `订阅内 · 边际成本 $0`。**金额不变。**
  - `unknown`（读取失败 / 值非法）：不渲染标签；脚注写「本机设置读取失败，无法判断付费方式」。
- **`undeclared` 不等于「按量付费」**：没声明就是不知道，界面不能替用户下结论。
- 写入失败时保留内存态（本次会话内有效），并在设置里说明「仅本次会话有效」；不静默回退成 `undeclared`。

### 0.6 阈值与常量

| 常量 | 值 | 理由 |
| --- | --- | --- |
| `COST_BASIS_ORDER` | `["recorded", "calculated", "unpriced"]` | 行序固定：记录 → 计算 → 无法定价。不随数据重排——顺序是「从最具体到最不具体」的语义。 |
| `SHARE_PERCENT_TOTAL` | `100` | 最大余数法的目标总和；测试逐条钉死。 |
| `SUBSCRIPTION_TAG` | `订阅内 · 边际成本 $0` | 全站唯一文案，组件与测试共用常量。 |
| `COST_BASIS_LABELS` | `{ recorded: "记录", calculated: "计算", unpriced: "无法定价" }` | 标签只此一份；不在两处各写一遍。 |

- 没有「样本不足就整块消失」的阈值：口径是事实，不依赖样本量。只有 `totalTokens === 0` 时整块不渲染（见 §6）。
- 不引入百分比小数位：整数 + `<1%`，不用 `12.4%`。口径块不是精确账单，多一位小数只会造出「精确」的错觉。

### 0.7 文案定稿

**会话账单（成本口径块）**

| 位置 | 文案 |
| --- | --- |
| 小节标题 | `成本口径` |
| 小节副题 | `同一段会话的两种成本口径` |
| 记录行标签 | `Claude Code 记录` |
| 记录行口径标签 | `记录` |
| 记录行副行 | `由产生它的工具写入 · 读自日志的 cost-state · 写入于 {HH:mm}` |
| 记录行（含未定价） | 副行追加 ` · 工具标记了未定价模型，这笔总额可能没有包含它们` |
| 计算行标签 | `按定价快照折算` |
| 计算行口径标签 | `计算` |
| 计算行副行 | `四类 token × 单价 · 定价快照 {PRICING_AS_OF}` |
| 无法定价行标签 | `无法定价` |
| 无法定价行口径标签 | `无法定价` |
| 无法定价行副行 | `{n} 次调用 · 约 {tokens} token · 模型不在快照里，金额未知（未计入上面的折算）` |
| 并列契约（常显） | `两个数字可以不同，这不是错误：一个由产生它的工具写入，一个按价目表折算。我们不合并、不取平均，也不判断哪个更准——因为不知道前者怎么算。两个数字都不是账单。` |
| 无 cost-state | `本会话日志没有成本记录（cost-state），因此只有「按定价快照折算」一种口径。` |
| 只有记录 | `这段会话只有工具记录的成本；没有可定价的 token 可以按快照折算。` |
| 只有无法定价 | `这段会话的模型都不在定价快照里；没有可折算的金额，也没有成本记录。` |
| 订阅标签 | `订阅内 · 边际成本 $0` |
| 订阅脚注（已声明） | `已声明订阅计划：「订阅内 · 边际成本 $0」是你在订阅内为这些 token 额外支付的成本；数字本身仍是按 API 标价的价值，月费不在这里分摊。` |
| 订阅脚注（未声明） | `未声明付费方式。日志里没有订阅信息；如果使用订阅计划，可在「设置 → 计费窗口」声明。` |
| 订阅脚注（无法判断） | `无法判断付费方式：本机设置读取失败。声明后才能标注订阅读数。` |

**用量总览（KPI 口径带）**

| 位置 | 文案 |
| --- | --- |
| 带标题 | `成本口径` |
| 带右侧说明 | `按 token 占比 · 不是金额占比` |
| 图例（记录） | `记录 {N}%` + `· {sessions} 个会话` |
| 图例（计算） | `计算 {M}%` + `· {sessions} 个会话` |
| 图例（无法定价） | `无法定价 {K}%` + `· {sessions} 个会话 · 约 {tokens} token` |
| 常显句 | `百分比按 token 计算：每个 token 只归一个口径，三项合计 100%。记录金额与折算金额测的是同一批 token，不能相加；单个会话的记录金额见「会话账单」。` |
| 全不可定价 | `本窗口的模型都不在定价快照里；没有可折算的金额。` |
| 无任何记录 | `本窗口没有任何会话带成本记录；下面是按定价快照折算的口径。` |

- 文案不出现「误差」「实际」「真实」「准确」「以哪个为准」「差 X%」「浪费」。
- 百分比整数（`12%`），小于 1% 写 `<1%`；token 用 `formatTokenCount`（`12.0K`）；金额沿用各自卡片的既有格式（KPI 用 `formatUsd`，会话卡用 `formatLedgerUsd`）。
- 脚注按条件拼接：`unpriced === 0` 不写无法定价句；`recorded === null` 不写记录句；`unreadableCostStates === 0` 不写跳过句。**不把零值写成一句「0 个」。**

---

## 1 位置、版式与高度

### 1.1 会话账单：成本口径块

```
┌ Panel「会话账单」──────────────────────────────────────────────────────┐
│ 会话账单                                          [导出 CSV] ● 快照日期 │
│ ┌ 成本口径 ──────────────────────────────────────────────────────────┐ │
│ │ Claude Code 记录  记录        $0.84                                │ │
│ │ 由产生它的工具写入 · 读自日志的 cost-state · 写入于 14:03           │ │
│ │ ─────────────────────────────────────────────────────────────────  │ │
│ │ 按定价快照折算    计算        $2.18                                │ │
│ │ 四类 token × 单价 · 定价快照 2026-10-01                            │ │
│ │ ─────────────────────────────────────────────────────────────────  │ │
│ │ 无法定价          无法定价    3 次调用 · 约 12.0K token             │ │
│ │ 模型不在快照里，金额未知（未计入上面的折算）                        │ │
│ │                                                                    │ │
│ │ 两个数字可以不同，这不是错误：……两个数字都不是账单。                │ │
│ └────────────────────────────────────────────────────────────────────┘ │
│ ┌ 费用收据（四类科目 + 合计）─────────────────────────────────────────┐ │
│ │ 科目         Token      单价 / 百万      占比         小计           │ │
│ │ 输入         …          …                …            …              │ │
│ │ 合计         …          …                100.0%       $2.18         │ │
│ └────────────────────────────────────────────────────────────────────┘ │
│ 估算，不是账单 · 定价快照 2026-10-01                                    │
└────────────────────────────────────────────────────────────────────────┘
```

- 位置：`CostLedgerView` 的滚动容器内、`<section aria-label="费用收据">` **之前**。理由与既有卡一致：口径先说，明细后给；读者先知道「这两个数是什么」，再看「四类科目怎么算的」。
- 包裹：`<section className={styles.provenance} aria-label="成本口径" data-probe="cost-provenance">`。
- 不新增 Panel、不新增滚动容器：它住在账单卡已有的滚动区里。常驻脚注（`估算，不是账单 · 定价快照 …`）仍在滚动区外，滚到最贵五次时仍可见。
- **只有一行数据时也渲染**（见 §6），但整块高度降到约 56px；**没有任何数据时不渲染**（收据自己的空态已经在说话）。

### 1.2 卡内结构与高度

| 部分 | 100% | 130% | 说明 |
| --- | --- | --- | --- |
| 标题行 | 20 | 26 | `成本口径` + 副题，同行 |
| 记录行（标签 + 值） | 22 | 28.6 | `--fs-base` / `--lh-base`；金额 mono 600 |
| 记录副行 | 16 | 20.8 | `--fs-xs`；允许折行 |
| 行间距 | 8 | 8 | `--sp-2`，不随字号缩放 |
| 计算行 | 22 | 28.6 | 同上 |
| 计算副行 | 16 | 20.8 | 同上 |
| 无法定价行（条件） | 22 + 16 | 28.6 + 20.8 | 只有 `unpricedCalls > 0` 时渲染 |
| 并列契约 | 32–48 | 42–62 | 常显，2–3 行 `--fs-xs` |
| **整块（默认两行）** | **约 150–170** | **约 190–215** | 不含无法定价行 |
| **整块（三行）** | **约 190–215** | **约 240–270** | 含无法定价行 |

- 上表按 960 窗口、中间栏约 640 宽、副行 1–2 行算。页面不设 `max-height`、无卡内第二条滚动条；大字号下整块长高，由已有滚动区消化。
- 不折叠：折叠会让它变成一句没有数字的口号，而这块的全部价值就是「每个数字旁边有口径」。
- 不设骨架：会话账单是同步渲染的，没有加载态。

### 1.3 两行几何

- `.provenanceRow`：`display: grid; grid-template-columns: 132px minmax(0, 1fr); column-gap: var(--sp-3); align-items: baseline;`
  - **132 是固定 px，不随 `--font-scale` 缩放**：标签列是「形」不是「字」，130% 下让值列自己变宽，不把标签挤成两行。
  - 960 下值列约 640 − 132 − 12 − 2×16（卡内距）≈ 464，足够放 `$2.18` 与订阅标签。
- 标签格：`display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--sp-1);`，内含「标签 + 口径文字」。
- 值格：`display: flex; flex-wrap: wrap; align-items: baseline; justify-content: flex-end; gap: var(--sp-2);`；金额 `white-space: nowrap`。
- 副行：`grid-column: 1 / -1;`，`--fs-xs / --lh-xs / --text-tertiary`，`overflow-wrap: anywhere;`。
- 行之间 1px `--border`（`border-top`），**不用竖线**：竖线会把两行读成「左栏 vs 右栏」；横线读成「同一本登记册的两条」。
- 两行的字重、字号、金额格式完全一致——**任何一行更粗、更大、更靠上，都会被读成「主读数」，另一行就成了脚注**。

### 1.4 用量总览：KPI 口径带

```
┌ KPI 读数行（五列）──────────────────────────────────────────────────────┐
│ 今天   │ Tokens 总量 │ 会话数 │ 消息数 │ 估算成本 ●                     │
│ …      │ …           │ …      │ …      │ $2.18                          │
├────────────────────────────────────────────────────────────────────────┤
│ 成本口径                                    按 token 占比 · 不是金额占比 │
│ ▓▓▓▓▓▓▓▓ 12% ░░░░░░░░░░░░░░░ 83% ▒▒▒ 5%          （4px，满宽）        │
│ ■ 记录 12% · 4 个会话   ■ 计算 83% · 31 个会话   ■ 无法定价 5% · 3 个会话 │
│ 百分比按 token 计算：每个 token 只归一个口径，三项合计 100%。……          │
├────────────────────────────────────────────────────────────────────────┤
│ 第一格固定为今天，其余为所选时间范围……（既有脚注，不动）                 │
└────────────────────────────────────────────────────────────────────────┘
```

- 位置：`.kpiRow` 网格内、五个 `.kpi` 之后、`.kpiFootnote` 之前；`grid-column: 1 / -1;`。960 下网格塌成两列，它仍整行。
- 结构：`<div className={styles.costBasis} role="group" aria-label="成本口径" data-probe="kpi-cost-basis">`，内部三段：标题行、条形、图例、常显句。
- 条形：4px 高、`--r-xs`、轨道 `--bg-active`，三段用三级墨阶；`aria-hidden="true"`（图例已经是文字）。**不画纵轴、不标刻度、不与任何其它图共享比例尺。**
- 图例：`display: flex; flex-wrap: wrap; gap: var(--sp-2) var(--sp-4);`；每项一个 6×6 色块 + 文字。色块 `aria-hidden`。
- 常显句：`--fs-xs / --lh-xs / --text-tertiary`，2 行左右；960 + 130% 下可 3 行，允许换行，不裁。
- **KPI 的主数字与标签一个字都不改**（仍叫「估算成本」、仍是 `formatUsd(cost.usd)`、仍挂那枚 `estimated` 圆点）。口径带是它的**注释**，不是第二个读数。

### 1.5 首屏预算

- 会话账单在标签页里，不占用量页首屏；这块只让账单卡在滚动区内长高约 150–215px，不改变任何首屏卡。
- 用量页 KPI 口径带让 KPI 卡长高约 **64–84px**（标题 20 + 条 4 + 图例 16–32 + 句 16–48 + 内距 16）。这是刻意的：KPI 卡是「额度用了多少」的第一块卡，口径是它的诚实性成本。
- 不为了首屏压缩字号、不把常显句收进 `title`。

---

## 2 两个成本数并列：怎么排、怎么说

### 2.1 核心判断

这两个数**不是同一个量在两种精度下的测量**。它们是同一段会话的两种**记账方式**：

- `recorded` 是产生这段会话的工具自己写下的一个总额。我们不知道它怎么算的。
- `calculated` 是我们拿四类 token 乘价目表算出来的。我们知道它怎么算的，但它不是账单。

因此：

- **不做减法**（`$2.18 − $0.84` 没有定义）。
- **不做占比**（「记录占折算的 38%」没有定义）。
- **不做「误差」**（差 61% 不是误差，是两把不同的尺）。
- **不判断哪个更准**（我们连前者怎么算都不知道）。
- **不取平均**（平均既不是前者也不是后者）。

### 2.2 版式的三条硬规则

| 规则 | 做法 | 为什么 |
| --- | --- | --- |
| 上下，不左右 | 两行堆叠，共用标签列 | 左右两栏会造出「A vs B」的比较暗示；上下两行读成「同一本登记册的两条」。 |
| 同权，不主次 | 同字号、同字重、同金额格式 | 任何一行更粗更大，另一行就自动降级成脚注，读者会以为它不重要。 |
| 有契约，不靠默契 | 两行下方一句常显的「两个数字可以不同，这不是错误」 | 不写这句，读者会自己补一句「那哪个是对的」。 |

### 2.3 视觉语法

| 通道 | 记录 | 计算 | 无法定价 |
| --- | --- | --- | --- |
| 名词 | `Claude Code 记录` | `按定价快照折算` | `无法定价` |
| 口径标签 | `记录`（`--fs-xs / 600 / --text-secondary`） | `计算`（同上） | `无法定价`（`--fs-xs / 600 / --text-secondary`） |
| 金额 | `$0.84`（mono / `--fs-base` / 600 / `--text`） | `$2.18`（同上） | **无金额**，写 `{n} 次调用 · 约 {tokens} token` |
| 副行 | `由产生它的工具写入 · 读自日志的 cost-state · 写入于 14:03` | `四类 token × 单价 · 定价快照 2026-10-01` | `模型不在快照里，金额未知（未计入上面的折算）` |
| 圆点 | **无**（`logged` 不渲染，Issue #339） | **无**（卡头已有一枚 `estimated`，不重复） | **无**（没有数字，圆点会暗示有一个读数） |
| 条形 | 不画 | 不画 | 不画 |

- 口径标签是**纯文字**：没有底色、没有描边、没有圆角胶囊。它在视觉上比金额轻，但比副行重（600 vs 400）。
- 记录行的 `写入于 {HH:mm}` 用记录的 `timestamp`，不用 `startTime`；`startTime` 只是模型里的诊断字段。
- `hasUnknownModelCost === true` 时，记录行副行追加 ` · 工具标记了未定价模型，这笔总额可能没有包含它们`。这是**工具自己的标记**，不是我们对两个数高低的判断。
- 无法定价行**必须**写「未计入上面的折算」，否则读者会以为 `$2.18` 已经包含了它。

### 2.4 禁止的表达

- 不写 `记录 $0.84，计算 $2.18，差 61%`。
- 不写 `计算比记录高 $1.34` / `记录偏低` / `折算偏高`。
- 不写 `实际成本` / `真实成本` / `准确成本` / `以记录为准` / `以折算为准`。
- 不写 `误差` / `偏差` / `校准`。
- 不写 `账单 $2.18`（两个都不是账单；卡名「会话账单」是既有标签，见 §2.5）。
- 不把两个数画进同一根条形、同一个纵轴、同一个进度环。
- 不用红/绿/琥珀表示哪个更高：颜色在这里只会被读成「好/坏」，而我们没有这个判断。
- 不把 `recorded` 叫「官方成本」：它是工具记录的估算，不是官方账单。

### 2.5 关于卡名

「账单」这个标签是既有信息架构（`SessionAnalyzerPage.tsx:78`），本轮**不改名**——改名会牵动标签、测试与截图，收益只是措辞。作为补偿，成本口径块的常显句末尾必须写 `两个数字都不是账单。`，把「账单」这个词的误导性在它出现的地方就地消解。如果将来要改名，是另一张卡的事。

---

## 3 订阅开关

### 3.1 位置与形态

- 位置：**设置 → 计费窗口**，紧跟「订阅计划」之后。两者都在回答「你按什么方式付费」，放在一起用户不必找。
- 形态：**原生 checkbox**（与「启用本地归档」「显示用量读数」同一套控件语言），`aria-labelledby` 锁住可见标题，说明放在 `hint` 里。
- 标题：`我使用订阅计划（成本为订阅内包含）`
- 说明：`打开后，成本数字旁会标「订阅内 · 边际成本 $0」；数字本身不变，它仍是这些 token 按 API 标价的价值。日志里没有你的付费方式，只能由你声明。默认关闭＝未声明，不代表按量付费。`
- 默认：关闭（`undeclared`）。不预勾选、不从「订阅计划」下拉框推断——`plan.id` 是「限额刻度」，不是付费方式，两者不能互相代替。

### 3.2 三种状态

| 状态 | 触发 | 设置里的控件 | 数字旁 | 脚注 |
| --- | --- | --- | --- | --- |
| `undeclared` | 默认 / 用户取消勾选 | 未勾选，可用 | **无标签** | `未声明付费方式。日志里没有订阅信息；如果使用订阅计划，可在「设置 → 计费窗口」声明。` |
| `subscribed` | 用户勾选 | 已勾选，可用 | `订阅内 · 边际成本 $0`（记录行与计算行**各一枚**） | `已声明订阅计划：「订阅内 · 边际成本 $0」是你在订阅内为这些 token 额外支付的成本；数字本身仍是按 API 标价的价值，月费不在这里分摊。` |
| `unknown` | 读取失败 / 非法持久化值 | 禁用，标题下显示 `无法判断` | **无标签** | `无法判断付费方式：本机设置读取失败。声明后才能标注订阅读数。` |

- `unknown` 不是用户选项，是系统状态：读到坏数据时不能假装「未声明」，也不能假装「已声明」。
- 写入失败（localStorage 不可写）时仍是 `subscribed`，但设置里追加一句 `仅本次会话有效（本机设置不可写）`。

### 3.3 为什么这样不会误导

1. **数字不变。** `$2.18` 还是 `$2.18`，不是 `$0.00`。标签在数字**后面**，不替换、不划掉、不加删除线。
2. **没有第二个大数字。** 不出现「订阅内省了 $2.18」这种头条；`$0` 只作为标签的一部分出现，字号比金额小两级。
3. **口径写清。** 脚注明说 `$0` 是**边际成本**，不是这些 token 的 API 标价；月费不在这里分摊。
4. **默认不替用户下结论。** 关闭 = 未声明，不是「按量付费」。界面在任何时候都不说「你是订阅用户」或「你在按量付费」。
5. **标签是文字，不是颜色。** 即使去掉颜色（灰度、高对比度），`订阅内 · 边际成本 $0` 仍然读得出来。

### 3.4 状态与数据的交互

- 订阅声明**不改变任何计算**：占比、金额、token 数全部不变；它只增删一枚文字标签。
- 没有成本可标注时（记录行与计算行都不渲染），标签也不渲染；不出现一个孤零零的「$0」。
- 切换开关后，用量页与会话账单立即重渲染（`useSubscription` 订阅 store）；不重新扫描、不重新解析。

---

## 4 占比怎么表达

### 4.1 基数（再确认一次）

> **基数是窗口内全部 token（四类之和），不是已定价部分，不是美元。**

| 口径 | 分子 | 分母 |
| --- | --- | --- |
| 记录 | 有 `cost-state` 的会话的 token 之和 | 窗口全部 token |
| 计算 | 无 `cost-state`、且模型可定价的会话的 token 之和 | 窗口全部 token |
| 无法定价 | 无 `cost-state`、且模型都不可定价的会话的 token 之和 | 窗口全部 token |

- 三者**互斥**：每个 token 只进一个桶，合计 = 100%。
- 混合会话（部分 token 可定价、部分不可）归 `calculated`；未定价部分只在会话卡的「无法定价」行里出现，不在窗口占比里拆开——窗口级没有逐 token 的模型价目，硬拆是伪造精度。
- 会话数与会话的 token 数**不要求成比例**：`记录 12% · 4 个会话` 与 `计算 83% · 31 个会话` 可以同时成立，因为会话大小不同。图例把两个数并排写出来，就是在提示这一点。

### 4.2 为什么不用美元

- 记录金额与折算金额是同一批 token 的两种测法。相加 = 把同一段用量算两遍；相除 = 一个没有定义的比率。
- 汇总级不加总记录金额（§0.5），所以更不存在「美元分母」。
- 卡面右侧固定写 `按 token 占比 · 不是金额占比`，常显句再解释一次。这不是啰嗦：这是整块最容易被误读的地方。

### 4.3 取整

- 原始占比是 `0..1` 的浮点数；显示前用**最大余数法**转成三个整数，和恒为 100。
- 伪代码（实现时照抄，不要各自 `Math.round`）：

```
raw[i] = tokens[i] / total
floor[i] = Math.floor(raw[i] * 100)
remainder[i] = raw[i] * 100 - floor[i]
// 把 100 - Σfloor 个名额按 remainder 降序补；并列按 COST_BASIS_ORDER
```

- `raw[i] > 0 && floor[i] === 0` 时显示 `<1%`；`raw[i] === 0` 时显示 `0%`。两者不能混。
- 测试逐条覆盖：`33.33/33.33/33.34`、`99.5/0.5/0`、`0/0/100`、单个桶占满、`<1%` 的边界。

---

## 5 徽章体系怎么扩展（不变成徽章墙）

### 5.1 两根正交的轴

| 轴 | 问题 | 取值 | 现有消费者 |
| --- | --- | --- | --- |
| 来源（`Provenance`） | 这个数字**从哪来**？ | 读自日志 / 按定价快照估算 / 定价快照 / 按消耗速度推算 / 按字符数估算 | 每张卡的表头、KPI、计费卡 |
| 口径（`CostBasis`） | 这个数字**是什么意思**？ | 记录 / 计算 / 无法定价 | 本轮新增，只出现在成本口径块 |

- 一个数字可以同时是「读自日志」（来源）和「记录」（口径）；也可以是「按定价快照估算」和「计算」。把两轴塞进一个枚举，组合数是 5×3，徽章会立刻失控。
- 10px 的圆点也表达不了「来源 × 口径」：它只有颜色一个通道。

### 5.2 扩展方案：不扩展枚举，加一枚文字标签

- **`Provenance` 类型不动、`PROVENANCE_LABELS` 不动、`ProvenanceBadge` 不动、`ProvenanceBadge.module.css` 不动。**
- 新增 `CostBasisTag`（纯展示组件）：
  - 渲染 `<span className={styles.basis} data-basis={basis}>{COST_BASIS_LABELS[basis]}</span>`；
  - 样式：`--fs-xs / 600 / --text-secondary`；无底色、无描边、无圆角、无圆点；
  - 不加 `aria-label`（可见文字就是它的名字）；不用 `title` 藏信息。
- 全屏最多出现 **3 枚**（记录 / 计算 / 无法定价），全部在同一个块里；会话卡与 KPI 带各一处，不重复。
- `included` **不是第四种口径**，是叠加在记录/计算行上的**修饰标签**：`订阅内 · 边际成本 $0`，`--fs-xs / 500 / --text-tertiary`，同样无圆点。

### 5.3 为什么不会变成徽章墙

| 检查项 | 结果 |
| --- | --- |
| 新增圆点数 | **0** |
| 新增胶囊/底色块 | **0** |
| 一屏最多新增标签数 | 会话卡 3 枚；KPI 带 3 枚（不同时出现） |
| 标签是否都带完整句子 | 否——句子在行副行与脚注里，标签只承担「这是什么」 |
| 是否与既有圆点重复 | 否——圆点只回答「是不是估算」，标签只回答「是什么」 |

- 规则一句话：**一枚圆点只回答一个问题。** 来源用圆点，口径用文字。两者不互相冒充。
- `unpriced` 不挂 `--warning` 圆点：它是「没有数字」，不是「有一个不确定的数字」。给它圆点会让人以为那边有个读数。
- `recorded` 不挂绿点：`logged` 本来就不渲染（Issue #339），这里延续同一条规则。

---

## 6 空态与样本

| 状态 | 条件 | 会话卡 | 用量页 KPI 带 | 文案 |
| --- | --- | --- | --- | --- |
| 没有 token | `totalTokens === 0` | — | **整块不渲染** | KPI 自身空态已经在说话 |
| 全窗口无记录 | `recorded.sessions === 0` | 无记录行 | 照常渲染（计算 + 无法定价） | `本窗口没有任何会话带成本记录；下面是按定价快照折算的口径。` |
| 全窗口无可定价 | `calculated.sessions === 0` | 无计算行 | 照常渲染（记录 + 无法定价） | `本窗口的模型都不在定价快照里；没有可折算的金额。` |
| 全不可定价 | 两个会话数都是 0 | 只有无法定价行 | 100% 无法定价 | 同上 |
| 会话无 `cost-state` | `recorded === null` | 只有计算行（+ 可能的无法定价行） | — | `本会话日志没有成本记录（cost-state），因此只有「按定价快照折算」一种口径。` |
| 会话只有记录 | `pricedTokens === 0 && recorded !== null` | 只有记录行 | — | `这段会话只有工具记录的成本；没有可定价的 token 可以按快照折算。` |
| 会话只有无法定价 | 无记录、无定价 token | 只有无法定价行 | — | `这段会话的模型都不在定价快照里；没有可折算的金额，也没有成本记录。` |
| 会话完全无 usage | `CostLedgerView` 的既有空态 | **整块不渲染** | — | 既有 `EmptyState`「本会话没有模型调用」 |
| 订阅未声明 | `undeclared` | 无标签 | 无标签 | §0.7 未声明脚注 |
| 订阅无法判断 | `unknown` | 无标签 | 无标签 | §0.7 无法判断脚注 |
| 部分 `cost-state` 不可读 | `unreadableCostStates > 0` | 照常 | 照常 | 脚注追加 `{n} 条成本记录无法读取，已跳过。` |

- **不写 `—` 冒充「记录未知」**：没有记录行就是不渲染那一行；`—` 在收据里已经表示「定价未知」，两处含义不同，不能复用。
- **不写 `$0.00` 冒充「没有记录」**：`$0.00` 是「真的花了 0 元」，与「不知道花了多少」是两件事。
- **不把零值写成一句「0 个会话」**：条件拼接，零值直接不写。
- 空态不整卡消失：会话卡仍有收据与按模型明细；KPI 带仍有计算口径。只有「连 token 都没有」时才不渲染口径带。

---

## 7 颜色

### 7.1 全卡颜色表

| 部件 | 令牌 | 规格 |
| --- | --- | --- |
| 卡面 / 表头 | `--bg-subtle` | 既有 Panel，不改 |
| 标题 / 金额 | `--text` | 标题 `--fs-base / 600`；金额 mono 600 |
| 副题 / 行标签 | `--text-secondary` | `--fs-xs / 500` |
| 口径标签 | `--text-secondary` | `--fs-xs / 600`；无底色 |
| 订阅标签 | `--text-tertiary` | `--fs-xs / 500`；`white-space: nowrap` |
| 副行 / 图例 / 常显句 | `--text-tertiary` | `--fs-xs` |
| 条形轨道 | `--bg-active` | 4px 高；不随字号缩放 |
| 条形 · 记录 | `--text` | 单色墨阶，不借 `--chart-*` / `--cat-*` |
| 条形 · 计算 | `--text-secondary` | 同上 |
| 条形 · 无法定价 | `--text-tertiary` | 同上；不是「空轨道」，是第三段填充 |
| 图例色块 | 与条形三段同值 | 6×6，`--r-xs` |
| 行分隔线 | `--border` | 1px |
| 焦点环 | `--ring` / `--focus-ring-width` | 仅设置里的 checkbox 用；卡内无可聚焦元素 |

- **`tokens.css` 零 diff**；卡片模块 CSS 里没有十六进制颜色。
- **零语义色**：没有 `--danger` / `--success` / `--warning` 的新消费者。`--warning` 的既有消费者（`ProvenanceBadge`）不因本卡变化。
- 没有 `opacity` / `fill-opacity` / `color-mix` / `box-shadow`。
- 颜色不是唯一通道：记录/计算/无法定价都有文字标签；占比都有数字；条形有图例。

### 7.2 深色

- `--text` #f0f2f5、`--text-secondary` #b4bcc6、`--text-tertiary` #8b939e 在 `--bg-subtle` #14161a 上分别约 15.7:1 / 9.4:1 / 5.5:1；三段条形在 `--bg-active` #2a2e34 轨道上都 ≥4.5:1，边界可辨。
- 行分隔线 `--border`（白 0.07）在深底偏淡，但行距与左侧对齐承担分组；不额外加深。
- 订阅标签 `--text-tertiary` 在深底仍 ≥5:1；它是口径说明，不是装饰。

### 7.3 高对比度

- 浅色高对比度：`--text` #000、`--text-secondary` #1f2b3a、`--text-tertiary` #33414f，在 `--bg-subtle` #ffffff 上全部 ≥7:1。
- 深色高对比度：`--text` #ffffff、`--text-secondary` #dcdcdc、`--text-tertiary` #c4c4c4，在 `--bg-subtle` #121212 上全部 ≥7:1。
- 条形轨道 `--bg-active`（浅 #d8e0ea / 深 #343434）、三段填充同三级墨阶，两套都 ≥4.5:1；条形不是唯一通道，读数在图例里。
- 行分隔线 `--border` 变实色 #6b7280 / #767676；不依赖半透明。
- 没有低透明度叠层、没有 `color-mix`；焦点环 3px（`--focus-ring-width` 自动），本卡内只有设置里的 checkbox 可聚焦。

---

## 8 响应式、字号档、主题

### 8.1 宽度 960

- 会话账单在中间栏，960 内容宽约 640（`@media (max-width: 1100px)` 后侧栏 260、详情栏换行）。
- 成本口径块的两列：`132px + minmax(0, 1fr)` + `--sp-3` 间距；值列约 464，`$0.84`、`$2.18`、`订阅内 · 边际成本 $0` 都放得下。
- 无法定价行的 `3 次调用 · 约 12.0K token` 约 180px，值列足够；副行整行宽度约 600，`模型不在快照里，金额未知（未计入上面的折算）` 一行放得下，130% 下折两行。
- KPI 口径带：960 > 900，KPI 仍是五列；口径带 `grid-column: 1 / -1`，整行约 936 宽。图例三项约 3×180 + 2×16 = 572，放得下；常显句约 2 行。
- 页面无横向滚动；卡片无卡内横向滚动。

### 8.2 130% 字号档

| 位置 | 100% | 130% | 防护 |
| --- | --- | --- | --- |
| 卡标题 | 13px | 16.9px | `--fs-base` 令牌派生 |
| 金额 | 13px / 20 行高 | 16.9px / 26 | `--fs-base` / `--lh-base` |
| 标签列 | 132px 固定 | **132px 固定** | 列宽是「形」不缩放；标签 `flex-wrap` |
| 口径标签 | 11px | 14.3px | `--fs-xs`；`white-space: nowrap` |
| 订阅标签 | 11px | 14.3px | 值格 `flex-wrap`，放不下就换到下一行 |
| 副行 | 16 行高 | 20.8 | `--lh-xs`；`overflow-wrap: anywhere` |
| 条形 | 4px 高 | **4px 高（不缩放）** | 图形是「形」，不跟 `--font-scale` |
| 整块 | 150–170 | 190–215 | 页面滚动，不压缩字号 |

- **最容易破的三处**：
  1. 把标签列写成 `1fr` → 130% 下标签变长，把金额挤到第二行，两行的金额不再左对齐。必须固定 132px。
  2. 值格不给 `flex-wrap` → 订阅标签把金额挤出卡片。必须 `flex-wrap: wrap`，并让标签 `white-space: nowrap`。
  3. 条形跟着 `--font-scale` 缩放 → 4px 变 5.2px，仪器比例漂移。条形高度写死 4px。
- 130% 下**不减少任何一行**：无法定价行是数据，不是排版妥协。放不下就长高。
- 90% 档只缩小字号，布局不变。

### 8.3 深色 / 高对比度

- 组件里没有 `@media (prefers-color-scheme)`；主题由 `data-theme` 决定。
- 深色：三级墨阶、轨道、分隔线都可见；条形三段在深底上靠明度差区分，图例承担文字。
- 高对比度：三级墨阶全部变成实色高对比值；条形与轨道对比度 ≥4.5:1；数字与标签承担全部语义。
- 不依赖色相：记录/计算/无法定价靠文字标签；占比靠数字；条形 `aria-hidden`。

---

## 9 交互与可达性

### 9.1 交互

- 成本口径块**没有可聚焦元素**：不可点、不可展开、不可下钻。它是登记，不是控件。
- KPI 口径带同样没有可聚焦元素；不提供「查看明细」入口——明细在会话账单里，不从汇总级跳。
- 设置里的订阅 checkbox 是唯一的交互点：点击切换、立即重渲染、持久化到本机。
- 窗口切换（7/30/90）后 KPI 口径带重算；会话卡不随窗口变化（它是单会话的账）。
- 不新增 loading / skeleton / toast / 动画。

### 9.2 键盘

| 键 | 行为 |
| --- | --- |
| `Tab` | 成本口径块**不是**停点；KPI 口径带**不是**停点 |
| `Tab` | 设置里进入「我使用订阅计划」checkbox；`Space` 切换 |
| `Escape` | 不拦截 |

- 焦点环只出现在设置 checkbox 上：`outline: var(--focus-ring-width) solid var(--ring)`，`outline-offset: var(--focus-ring-offset)`。
- 没有 roving tabindex、没有方向键导航。

### 9.3 ARIA 与探针

| 探针 | 挂在哪 | 值 |
| --- | --- | --- |
| `data-probe="cost-provenance"` | 会话卡口径块根 | 固定 |
| `data-probe="cost-basis"` | 每条口径行 | `data-basis="recorded" \| "calculated" \| "unpriced"` |
| `data-basis-amount` | 金额格 | 原始数字（测试用） |
| `data-probe="cost-subscription-tag"` | 订阅标签 | `data-state="subscribed" \| "undeclared" \| "unknown"` |
| `data-probe="kpi-cost-basis"` | KPI 口径带根 | 固定 |
| `data-probe="kpi-cost-basis-bar"` | 条形 | 固定 |
| `data-probe="kpi-cost-basis-item"` | 图例项 | `data-basis` + `data-share`（原始 0..1） |
| `data-probe="subscription-toggle"` | 设置 checkbox | 固定 |

- 会话卡：`<section aria-label="成本口径">` → `region`「成本口径」。
- 口径块用 `<dl>`：`<dt>` 是标签 + 口径文字，`<dd>` 是金额与副行。读屏按「名词 → 值」读。
- 金额的 `aria-label` 拼全：
  - 记录：`Claude Code 记录，0.84 美元，口径：记录，由产生它的工具写入`
  - 计算：`按定价快照折算，2.18 美元，口径：计算，定价快照 2026-10-01`
  - 无法定价：`无法定价，3 次调用，约 12000 token，金额未知`
  - 订阅：`订阅内，边际成本 0 美元`
- KPI 口径带：`role="group" aria-label="成本口径"`；条形 `aria-hidden="true"`；图例每项是文字；整组的可访问名拼全：`成本口径：记录 12%，计算 83%，无法定价 5%；按 token 计算，三项合计 100%`。
- 口径标签的 `·` 分隔符 `aria-hidden="true"`，不读成「点」。
- 没有 live region：数字不随时间自动变化；窗口切换与开关切换都是用户主动动作。
- 测试断言：`container.innerHTML` 不含 `modelUsage`、模型 id 明细、`startTime`、任何日志原文。

---

## 10 验收清单

### 10.1 单元测试（`costState.test.ts`）

- [ ] `parseCostState`：合法数字；`totalCostUSD` 缺失 / 字符串 / `NaN` / `Infinity` / 负数 → `null` + `unreadable`。
- [ ] 多条记录：**取最后一条有效值，不求和**；最后一条不可用、更早一条有效 → 取更早那条。
- [ ] `startTime`：数字 / ISO 字符串 / 非法 / 缺失 → `null`，不 throw。
- [ ] `hasUnknownModelCost`：`true` / `false` / 缺失 / 非布尔 → 只有严格 `true` 才为真。
- [ ] `modelUsage` 不被保留：`JSON.stringify(record)` 不含模型明细。
- [ ] 畸形输入（`null`、数组、字符串、空对象）不 throw。

### 10.2 单元测试（`costProvenance.test.ts`）

- [ ] 会话口径优先级：有记录 + 有定价 token → `recorded`；无记录 + 有定价 → `calculated`；无记录 + 只有未定价 → `unpriced`；无 token → 不进分母。
- [ ] 混合会话（部分可定价、部分不可）：归 `calculated`，未定价 token 不摊进任何桶。
- [ ] 有记录但 0 token 的会话：进 `recorded.sessions`，token 占比贡献 0。
- [ ] 占比：三桶互斥、合计 = 1；分母是全部 token，不是已定价部分。
- [ ] 取整：最大余数法；`33.33/33.33/33.34`、`99.5/0.5/0`、`0/0/100`、单桶占满、`<1%` 边界；三个整数之和恒为 100。
- [ ] 汇总级不计算记录金额总和（模型里没有 `recorded.usd`；测试断言不出现该字段）。
- [ ] 订阅：`undeclared` / `subscribed` / `unknown` 三态透传；声明不改变任何数值。
- [ ] 空态：`totalTokens === 0` → `no-usage`；无记录 / 无可定价 / 全不可定价各自的 `status` 与字段。
- [ ] 确定性：同一输入两次结果逐字相同；不读 `Date.now()`；排序用固定 `COST_BASIS_ORDER`。
- [ ] 数值：无 `NaN` / `Infinity` / `undefined`；`recorded === null` 时 `unknownModelSessions` 不出现。

### 10.3 组件测试（`CostLedgerView.test.tsx` 增补 + `CostBasisTag.test.tsx`）

- [ ] 成本口径块渲染 `region`「成本口径」；`data-probe` 存在。
- [ ] 两行：`Claude Code 记录` + `记录` + `$0.84`；`按定价快照折算` + `计算` + `$2.18`；金额格式与收据一致。
- [ ] 常显句存在，含「两个数字可以不同」「不判断哪个更准」「两个数字都不是账单」；不是 `title`。
- [ ] `hasUnknownModelCost === true`：记录行副行含「工具标记了未定价模型」。
- [ ] 无法定价行：`unpricedCalls > 0` 时出现，含调用数与 token 数；`0` 时不出现。
- [ ] 无 `cost-state`：只有计算行 + 指定句子；**不出现** `—` 与 `$0.00` 作为记录金额。
- [ ] 订阅三态：未声明无标签；已声明两行各一枚 `订阅内 · 边际成本 $0`；无法判断无标签 + 指定脚注。**金额不变**。
- [ ] 口径标签是纯文字：无 `--warning` / `--success` 圆点；`ProvenanceBadge` 的渲染数不因本块增加。
- [ ] KPI 口径带：三项目录、百分比、会话数、token 数；百分比之和为 100；条形 `aria-hidden`。
- [ ] KPI 主数字与标签不变（仍「估算成本」+ `formatUsd` + 既有圆点）。
- [ ] CSS：模块 CSS 剥注释后无十六进制；无 `--danger` / `--success` / `--chart-*` / `--cat-*`；无 `color-mix` / `opacity` / `fill-opacity` / `box-shadow`；无固定 `height`；无 `max-height` / 卡内滚动容器。
- [ ] 130%：根元素 `--font-scale: 1.3`；标签列不挤压；订阅标签换行不撞出卡片；副行不裁字。
- [ ] 960：无横向溢出；KPI 带整行；图例换行。
- [ ] 文本安全：`container.innerHTML` 不含 `modelUsage`、模型明细、`startTime`、日志原文。

### 10.4 e2e（Chromium + WebKit）

- [ ] 新夹具 `costProvenanceScenario()`：3 个会话（一个有 `cost-state` 且含未定价模型、一个无 `cost-state` 但可定价、一个只有未定价模型），`cost-state` 在文件里出现两条（验证取最后一条）。
- [ ] 会话账单：滚到成本口径块，`region` 可见；两行金额与夹具一致；口径标签正确；常显句可见。
- [ ] 无 `cost-state` 夹具：只有计算行；不出现记录行；句子正确。
- [ ] 订阅：打开设置勾选 → 回用量页，KPI 与会话卡出现 `订阅内 · 边际成本 $0`，**金额与勾选前逐字相同**；取消勾选 → 标签消失。
- [ ] 用量页：KPI 口径带可见；三个百分比之和为 100；条形存在；无横向溢出。
- [ ] 窗口切 7/30/90：口径带重算，不报错；百分比之和仍为 100。
- [ ] 960 宽 + 130%：KPI 带整行、图例换行；会话卡标签列不挤压、订阅标签不撞出卡片。
- [ ] 深色 / 高对比度：三级墨阶与文字可辨；模块无语义色（组件测试守）。
- [ ] `page.locator('[data-probe="cost-provenance"]').innerHTML()` 不含 `modelUsage` 与日志原文。

### 10.5 截图与真机

- [ ] 演示数据加入**合成** `cost-state`（两条累计快照、一个 `hasUnknownModelCost: true`、一个有、一个无），文本是合成字符串，不含任何真实内容。
- [ ] 演示数据的 `parsed` 不再把 `cost-state` 计入 `skippedCounts` / `unknownTypeCounts`；数据体检夹具的未知类型数字随之更新。
- [ ] `docs/screenshots/views.json` 新增 `session-cost-provenance`（元素截图目标 `[data-probe="cost-provenance"]`）与 `usage-cost-basis`（`[data-probe="kpi-cost-basis"]`）；`session-cost` / `usage` 因卡片长高重出；manifest 哈希更新；`./scripts/check-screenshots.sh` 通过。
- [ ] `./scripts/gui-test.sh --build` 全绿；960×640 无横向溢出、无卡内纵向滚动；本机日志没有 `cost-state` 时会话卡仍可打开、不报错。
- [ ] 截图与仓库里不出现真实模型 id 明细、`startTime`、绝对路径。

### 10.6 门禁与红线

- [ ] `tokens.css` 零 diff；卡片模块 CSS 无十六进制颜色。
- [ ] `provenance.ts` / `ProvenanceBadge.tsx` / `ProvenanceBadge.module.css` 零 diff（不新增档位）。
- [ ] 零新增 Tauri 命令、零网络请求、零新增权限；组件只吃已算好的 facts。
- [ ] 不读取 `~/.claude/settings.json`；不推断用户是否订阅；不把订阅状态写进导出物。
- [ ] 不提交生成产物；`CHANGELOG.md` 的 `[Unreleased]` → Added / Changed，中文条目。
- [ ] `./scripts/lint.sh`、`npm --prefix web test`、`npm --prefix web run build`、`cargo fmt --check`、`cargo clippy -D warnings`、`cargo check`、`cargo test` 全绿。

---

## 11 实现落点

**新增**

- `web/src/features/sessions/costState.ts` — `parseCostState`、`CostStateRecord`；只取三个字段，丢弃 `modelUsage`。
- `web/src/features/sessions/costState.test.ts`
- `web/src/features/usage/costProvenance.ts` — `buildCostProvenance`、`CostBasis`、`CostSessionFact`、最大余数取整、文案常量；纯函数。
- `web/src/features/usage/costProvenance.test.ts`
- `web/src/features/usage/CostBasisTag.tsx` + `.module.css` + `.test.tsx` — 纯文字口径标签。
- `web/src/features/settings/subscription.ts` + `.test.ts` — `useSubscription` / `setSubscription` / `parseSubscription`，localStorage 键 `cca-subscription`。
- `web/e2e/cost-provenance.spec.ts`
- `docs/design/cost-provenance.md`（本文）

**修改**

- `web/src/features/sessions/parseJsonl.ts`：
  - 从 `SKIPPED_EVENT_TYPES` 移除 `"cost-state"`；
  - 在 `pr-link` / `api-request` 同一位置消费 `cost-state`（跳过过滤器之前），**最后一条有效快照覆盖前一条**；
  - `ParserState` 增加 `costState: CostStateRecord | null` 与 `costStateUnreadable: number`；
  - 两者都不进 `skippedCounts` / `unknownTypeCounts`。
- `web/src/features/sessions/types.ts`：`ParsedSession.costState?: CostStateRecord`（可选，兼容测试字面量）。
- `web/src/features/usage/usageAggregations.ts`：`UsageSessionInput.costState?: CostStateRecord`（只加字段，不参与既有聚合）。
- `web/src/features/usage/useUsageOverview.ts`：扫描时把 `parsed.costState` 放进 `UsageSessionInput`。
- `web/src/features/usage/UsageOverviewPage.tsx`：
  - `const costProvenance = useMemo(() => buildCostProvenance(inputs, days, readouts.now), [inputs, days, readouts.now]);`
  - 在 `.kpiRow` 的五个 `.kpi` 之后、`.kpiFootnote` 之前渲染口径带；
  - `useSubscription()` 取声明状态并透传。
- `web/src/features/usage/UsageOverviewPage.module.css`：`.costBasis`、`.costBasisHead`、`.costBasisBar`、`.costBasisSegment`、`.costBasisLegend`、`.costBasisNote`。
- `web/src/features/sessions/CostLedgerView.tsx`：在费用收据之前渲染成本口径块；`useSubscription()`。
- `web/src/features/sessions/CostLedgerView.module.css`：`.provenance`、`.provenanceRow`、`.provenanceLabel`、`.provenanceValue`、`.provenanceSub`、`.provenanceContract`。
- `web/src/features/settings/ThresholdsPanel.tsx`：在「计费窗口」组内、订阅计划之后加 `SubscriptionSection`（原生 checkbox）。
- `web/src/features/settings/ThresholdsPanel.module.css`：仅在需要时加一行；优先复用既有 `.field` / `.fieldCheck` / `.hint`。
- `web/src/demo/demoData.ts`：加入合成 `cost-state`；`demoData.test.ts` 断言口径块可渲染、没有 `modelUsage` 原文。
- `docs/screenshots/views.json`、`web/e2e/screenshots.spec.ts`、`docs/screenshots/manifest.json`、相关 PNG。
- `CHANGELOG.md` 的 `[Unreleased]`。

**复用而不是重写**

- `estimateCost` / `classRate` / `PRICING_AS_OF`（折算口径，唯一价目表）。
- `formatLedgerUsd`（会话卡金额）、`formatUsd`（KPI 金额）、`formatTokenCount`（token）。
- `ProvenanceBadge`（卡头那一枚，**不加档**）。
- `Panel`（表头 / 体内距 / 边框）。
- `ThresholdsPanel` 的 `.field` / `.fieldCheck` / `.hint`（设置开关）。
- `useSyncExternalStore` 的 store 模式（照 `planLimits.ts` / `trayReadout`）。

**不做的**

- 不合并口径、不取平均、不判断哪个更准、不计算「记录 vs 计算的差异」。
- 不把记录金额跨会话相加（子 agent 是否已滚进父会话，日志里看不出来）。
- 不把订阅状态写进导出物、不联网、不读取任何配置文件。
- 不改 KPI 主数字、不改卡名「会话账单」、不改收据的四类科目。
- 不新增 `Provenance` 档位、不新增颜色令牌、不新增 Tauri 命令。
- 不做 per-call `costBasis`（本轮只到会话级与窗口级；per-call 是另一张卡）。

---

## 12 最容易出错的三个点

1. **把 `cost-state` 的快照相加**
   Claude Code 在一个文件里写多条 `cost-state`，每一条都是**累计总额**，不是增量。任何「遍历所有记录求和」的实现都会把成本乘成好几倍，而且因为数值看起来「更大更合理」，测试不盯这个字段根本发现不了。必须**取文件顺序里最后一条有效记录**；最后一条不可用时退回更早的有效值，而不是退回 0。同时：`recorded` 是**会话级**事实，跨会话相加还有子 agent 重复计数的风险，所以汇总级根本不给记录总额。

2. **用美元做占比分母**
   记录金额与折算金额是同一批 token 的两种测法。把它们相加 = 同一段用量算两遍；把它们相除 = 一个没有定义的比率；用「已定价部分」做分母 = 让 `无法定价` 恒等于 0%，问题被定义掉。基数是**窗口全部 token**，每个 token 按会话**互斥**归属一个口径（有记录 → 记录；否则可定价 → 计算；否则 → 无法定价），三项之和 = 100%。显示取整必须用**最大余数法**，不能各自 `Math.round`——否则会出现 99% / 101%，而一块写着「合计 100%」的读数出现 99% 会让整块失去可信度。

3. **让「订阅内 · 边际成本 $0」变成数字本身**
   这是**数字后面的一枚文字标签**，不是对数字的改写。任何把主读数替换成 `$0.00`、加一个并列的 `$0` 大数字、给原值加删除线、或写「订阅内省了 $X」的实现，都会把「这些 token 按 API 标价值多少」这个有用信息抹掉，并让用户以为订阅是免费的（月费不在这里分摊）。同时：开关关闭 = **未声明**，不是「按量付费」——界面在任何时候都不替用户下这个结论；`unknown`（设置读取失败）也不能假装成 `undeclared`。

> 其余容易漏的：`hasUnknownModelCost` 只认严格 `true`，缺失按 `false`，不从 `modelUsage` 推断；`startTime` 只做诊断、不渲染（界面上的「写入于」用记录自身的 `timestamp`）；`modelUsage` 里是模型 id 明细，属于会话内容，不得进任何 UI 模型 / DOM / `title` / `aria-label` / 导出；混合会话（部分可定价、部分不可）归 `calculated`，未定价 token 不摊进任何桶；有记录但 0 token 的会话进 `recorded.sessions`，对 token 占比贡献 0；空态不写 `—`、不写 `$0.00`、不写「0 个」；`Provenance` 枚举与 `tokens.css` 必须零 diff，新增圆点数必须为 0。
