# 搜索 2.0（Issue #408）· UI/UX 设计规格

**一句话定位**：在不改变「⌘K 能搜到一切」的前提下，给搜索浮层补上三件东西——**什么时候**（时间范围）、**哪个项目**（项目筛选）、**命中散在哪**（分布带）。筛选是收窄结果的旋钮，分布带是让人一眼看出形状的仪表；两者都不许把结果区挤没。

作者：liangzhenxiang。日期：2026-11-30。本文只写视觉与交互规格，不含实现代码。所有尺寸以 **CSS px** 为单位；颜色以令牌名为准，十六进制只是当前取值的参考，不复制进组件。

---

## 0 先对齐事实与口径

### 0.1 已核对的事实

| 事实 | 值 / 出处 |
| --- | --- |
| 浮层几何 | 宽 `min(640px, 100%)`、`max-height: 70vh`、`--r-lg`、`--shadow-md`、`--bg-elevated`（`SearchPalette.module.css:13-23`） |
| 浮层内边距 | 遮罩 `padding: 12vh var(--sp-4) var(--sp-4)`，面板顶对齐（`SearchPalette.module.css:2-11`） |
| 输入框 | `--fs-base / --lh-base`、内距 `8 12`、下边框 1px（`SearchPalette.module.css:25-34`） |
| 来源 chips 行 | 6 枚、chip 高 24（`--control-h-sm`）、`--fs-xs`、内距 `4 12`、`gap 6`、横向滚动（`SearchPalette.module.css:44-81`） |
| 状态行 | `--fs-xs / --lh-xs`、内距 `4 12`、下边框（`SearchPalette.module.css:83-90`） |
| 结果区 | 唯一的纵向滚动容器、`padding: var(--sp-1)`（`SearchPalette.module.css:92-95`） |
| 结果上限 | `searchEntries(entries, query, limit = 50, filter)`，命中累计到 50 条即 `break`（`searchIndex.ts:127-173`） |
| 判重顺序 | 先按来源 `continue`、再 `indexOf`、再按 `${sessionPath}\u0000${recordId}` 判重（`searchIndex.ts:144-152`） |
| 状态文案现状 | `{flat.length} 条命中 · 已索引 {entryCount} 条`（`SearchPalette.tsx:163-171`） |
| 项目显示名 | `formatProjectPath(label, cwd)`：有 cwd 取 basename，否则去掉编码前导 `-`（`lib/format.ts:222-227`） |
| 时间窗口径 | 用量页 `近 N 天` = `[今天零点-(N-1)天, 明天零点)`，本地自然日、含今天（`usageAggregations.ts:377-378`） |
| 日期算术 | `dayStartOf` / `addLocalDays` 用日期分量，DST 安全；禁止 `+86_400_000`（`usageAggregations.ts:147-160`） |
| 日期短标签 | `formatDayLabel` = `M/D`（图表轴刻度口径，`usageAggregations.ts:163-166`） |
| 分段控件 | 支持 `role="radiogroup"`、roving tabindex、方向键自动激活、每项带 `data-value`（`SegmentedControl.tsx:1-140`） |
| 字号档 | 90%–130%，只缩放字号与行高（`--fs-*` / `--lh-*`），间距与图形不缩放（`tokens.css:121-149`） |
| 最小窗口 | 960 × 640（`src-tauri/tauri.conf.json`） |
| 颜色纪律 | `--chart-*` 与 `--cat-*` 严禁互借；大面积填充只允许 `-soft`；强调色只做焦点环、链接、选中底（`tokens.css:65-99`） |
| 语义色 | `--danger` = 确定的错误；`--warning` = 非确定信息；`--success` = 确定的正常读数（`tokens.css:55-63`） |

### 0.2 既有的三条边界（本轮明确不做）

- 不做模糊匹配 / 拼音 / 正则——本轮解决「找得准」，不解决「找得快」。
- 不做服务端搜索——索引仍是纯内存、不落盘、不上传。
- 不做搜索历史——已有「保存的搜索」，同一需求不建第二套。

### 0.3 四个核心设计问题的正面回答

**1. 空间：再塞两行控件与一条分布带，怎么不把结果区压没？**

- 面板从 `70vh` 提高到 `min(78vh, 720px)`。最小窗口 640 高时，面板从 448 → 499（+51）。
- 新增的固定高度只有两处：时间 + 项目行 **33**，分布带 **51**（130% 下 56）。状态行因放口径切换从 25 → 33（+8）。总计 +92，面板涨 51，**结果区净损失约 41px**：640 高、有查询、带分布时仍有 **312px**（100% 每行 26px，约 12 行；130% 每行约 31px，约 10 行）；最坏情况（同时展开「保存」按钮）**280px**（约 11 行 / 130% 下约 9 行）。
- 分布带只在「有查询且有命中」时出现；无查询、零命中、索引中都不占高度。**它不是一个常驻区域，是有数据时才付的 51px。**
- 结论：不折叠、不设第二根滚动条、不缩字号；结果区仍可滚动，首屏结果条数从约 14 行降到约 12 行（130% 下约 11 → 10）——这是密度优先下可接受的一档。

**2. 两种筛选的形态：5 个来源 chips、4 档时间、N 个项目，放一起会不会变成控件墙？**

- **两行，按「判断什么」分组**：第一行是来源（内容的**种类**，多选集合）；第二行是时间 + 项目（结果的**范围**，各选一个）。
- **一种控件物种**：离散、可数的选择一律是 24px 高的 chip 语法；只有「N 个」是下拉。具体形态由语义决定，而不是三套皮肤：
  - 来源 = 多选 chips（`aria-pressed`），保持现状；
  - 时间 = 单选分段控件（`role="radiogroup"`，roving tabindex，方向键自动激活），复用 `SegmentedControl`；
  - 项目 = 原生 `<select>`（N 无上界，且要保留平台键盘与读屏行为）；
  - 分布口径 = 两项分段控件（`role="radiogroup"`），放在状态行右端，紧贴它控制的分布带。
- 不做折叠、不做手风琴：这是每天用几十次的面板，任何「点开才看见」的筛选都会多一次摩擦；两行 33px 是它的上限。
- 命名上刻意消除歧义：来源的「全部」叫 **全部**；时间的「全部」叫 **全部时间**；项目的「全部」叫 **全部项目**。三者都叫「全部」时，读屏用户听到的与肉眼看到的都会混；虽然现有 `chipOf` 按 `role="button"` 定位、不会误匹配到 radio，但新测试若用 `getByText` / `getAllByRole` 就会一次命中两个。命名上消除歧义比依赖 role 区分更稳。

**3. 分布带：按天 / 按项目怎么切换？90 根柱怎么办？点柱之后时间档怎么显示？**

- 口径切换是状态行右端的两枚 chip（按天 / 按项目），默认按天；切换不改变任何筛选，只换画法。
- **按天最多 56 根柱**，不是 90 根。窗口超过 56 个槽位时**把相邻的本地自然日合并成等宽桶**：90 天 → 45 根「每柱 2 天」；30 天 → 30 根；7 天 → 7 根；「全部时间」跨 201 天 → 51 根「每柱 4 天」。桶宽印在分布带下方的说明行里，柱的悬停与可访问名带**精确日期范围与命中数**。不丢天、不重排、不插值。
- 点柱 = 把时间范围收窄到**这根柱覆盖的日期区间**（单日柱就是那一天）。收窄后分布带按同一 filter 重新计算——单日柱收窄后带上只剩这一根，再点它（或点时间档里的「全部时间」/原范围）取消；多日桶收窄后带上会展开成桶内逐日的小柱，可以继续点细。取消回到**这次收窄前的档位**（近 7/30/90 天或全部时间），这一步由时间档新增的第 5 枚 chip 明示（`11/28` 或 `11/27–11/28`）。
- 按项目是**一根 100% 堆叠横条**：每个有命中的项目一段，段长 = 命中占比，段内印项目名（够宽时），点段把项目筛选设为该项，再点取消。不做多行横条列表——56px 高、130% 字号下最多塞 2 行，塞 4 行就必然裁字或超高；一根堆叠条在任何字号档下都是同一行。

**4. 空态：零命中时分布带渲不渲染？两种零命中怎么分开？**

- 零命中一律**不渲染分布带**，也不渲染口径切换（它没有可控制的对象），只留状态行。
- 三种状态文案分开（见 §4）：
  - **没有输入查询**：既有引导句，保留「保存的搜索」区块；
  - **有查询、筛选是默认值、零命中**：`没有匹配的记录 · 已索引 N 条`；
  - **有查询、任一筛选非默认、零命中**：`当前筛选下没有命中` + 行内「清除筛选」按钮。
- 「索引构建中」优先于以上三种：数据还没到齐时，先说进度，不把「还没扫到」说成「没有」。

### 0.4 数据契约（纯函数层）

建议仍放在 `web/src/features/search/searchIndex.ts`。组件不碰时钟、不做 I/O、零新增 Tauri 命令。

```
SearchFilter = {
  sources?: ReadonlySet<SearchSource>;
  sinceMs?: number;        // 含
  untilMs?: number;        // 不含——单日/区间必须有上界，见 §0.5
  projectLabels?: ReadonlySet<string>;
}

scanHits(entries, query, filter) -> SearchHit[]   // 全部命中，已过滤、已判重，不受 limit
groupHits(hits, limit = 50) -> SearchGroup[]      // 现有 searchEntries 的分组逻辑
searchEntries(entries, query, limit, filter) -> SearchGroup[]  // = groupHits(scanHits(...), limit)

searchDistribution(entries, query, filter) -> {
  total: number
  byDay: Array<{ startMs: number; endMs: number; count: number }>   // 本地日零点；含首含尾
  byProject: Array<{ projectLabel: string; name: string; count: number }>
  projectOptions: Array<{ projectLabel: string; name: string; count: number }>
  dayDomain: { startMs: number; endMs: number; bucketDays: number } | null
}
```

- **分布与分组必须来自同一次扫描**：`scanHits` 一次产出全部命中；`groupHits` 只截 50，`searchDistribution` 不截。两者共用同一个 `hits` 数组，计数不可能对不上。
- `scanHits` 的判重顺序与现有 `searchEntries` 逐字一致：来源过滤 → `haystack.indexOf` → 记录键判重。**先过滤再判重**，否则「只看文件路径」时被消息顶掉的记录会从分布里消失。
- `searchDistribution` 必须能在**空查询**下返回 `projectOptions`（计数全 0），项目下拉在输入前就能选。
- `byDay` 的每个柱含零命中的槽位（否则柱的位置会漂移），`sum(byDay.count) === total`；`byProject` 只含有命中的项目，`sum(byProject.count) === total`。
- `name` 是显示名：`formatProjectPath(projectLabel)`；两个不同 label 恰好同名时，按 `projectLabel` 字典序追加 `（2）`、`（3）`，**不显示编码目录名**。
- `projectOptions` 的计数口径是「当前查询 + 来源 + 时间，但**不含项目筛选**」；否则选中一个项目后其它项目全变 0，下拉就失去了切换能力。排序：`count` 降序 → 显示名字典序 → `projectLabel` 字典序。
- **一次扫描同时产出两件事**：遍历每条命中时，先把它记入「不含项目筛选」的 `projectOptions` 计数，再按 `projectLabels` 决定是否进 `byDay`/`byProject`/`total`。不要为了项目下拉再扫一遍。
- 选项全集来自索引里**出现过的全部 projectLabel**（含当前查询下零命中的项目），不是只来自命中集合；索引在 `add` 时维护这个集合（或由索引暴露 `projectLabels()`）。零命中项目计数为 0，仍可选，选中后走「筛选后零命中」空态。
- 同输入、同 `now` 每次得到同一组值、同一顺序。

### 0.5 口径细节

**时间**

- `近 N 天` = `[addLocalDays(todayStart, -(N-1)), addLocalDays(todayStart, 1))`，`todayStart = dayStartOf(now)`。**含今天、不含明天**——与用量页同一段；这同时保证未来时间戳不会出现「总数算进去了、柱里没有」的偏差。
- `全部时间` 不带上下界，能搜到索引里的一切（既有承诺不变）。它的分布域取**命中集合的最早日至最晚日**，不把今天硬拉到右端；将来时间戳会落在它自己的日期桶里。
- 单日与自定义区间：`sinceMs = 当天零点`、`untilMs = 次日零点`（半开区间）。**Issue 的接口草图只写了 `sinceMs`，但「收窄到某一天」必须有上界**；请补 `untilMs`，不要用一个 `sinceMs` + 组件层二次过滤去凑——那会让结果、状态、分布三处各算各的。
- 跨夏令时：日键一律用 `addLocalDays` / `dayStartOf`，日差用本地日键相减取整；不要 `+86_400_000`。

**项目**

- 分组键是 `projectLabel`，显示名只用于展示。单选（`projectLabels` 传一个元素的集合或 `undefined`），因为「点一个项目条 → 只看它」和「分布高亮一项」都只有一个值。
- 下拉选项 = `projectOptions` ∪ 当前选中项。索引刷新后选中项目消失时，保留这一项（计数 0），显示空态让用户自己清，不静默切回第一个项目。
- 项目筛选与来源、时间是**交集**。

**分布**

- 桶宽：`slotLimit = 56`；`dayCount = endMs - startMs` 的本地日数 + 1；`bucketDays = max(1, ceil(dayCount / 56))`；桶数 `= ceil(dayCount / bucketDays)`。桶从域的左界起连续切，最后一个桶可取不满。
- 柱高归一化：`maxCount = max(byDay.count)`；`h = count === 0 ? 0 : max(2, round(29 * count / maxCount))`。29 是柱区的最大像素高（留 1px 基线）。
- 按项目：段长 = `count / total`；占比取整到百分数，`count > 0` 且取整为 0 时显示 `<1%`。段宽 < 12% 不印可见名字（aria 里仍有）。
- 分布不读 `flat.length`、不读 50 条上限、不读会话数；它只数判重后的命中条数。

**确定性**

- 项目、桶、柱的顺序全部固定；同一输入两次渲染 DOM 顺序一致。
- 组件不自己拼日期/计数句：`byDay`/`byProject` 的文案由模型或一个纯格式化模块给出，测试断言整句。

**隐私（红线）**

- 分布带的可见文案、`title` 与 `aria-label` 只出现项目**显示名**与日期/计数，**不出现编码目录名、绝对路径、查询原文、消息内容**。
- `data-project` 这类测试锚点可以带 `projectLabel`（结果分组标题的 `title` 早已如此），但不进任何用户可见文本。
- 零新增网络请求、Tauri 命令、权限；索引仍是纯内存。

### 0.6 与现有测试的冲突（实现时先改这里）

- 现有 `SearchPalette.test.tsx` 的 `chipOf("全部")` 用 `getByRole("button", { name: "全部" })`。时间档是 `role="radio"`，不会误匹配；但若时间档的叫法也是「全部」，新测试用文本定位、或未来把时间档换成普通 button 时就会撞。**时间的第四档统一叫「全部时间」**；它是 radio，不是 button，语义与命名双重区分。
- 现有状态文案断言 `5 条命中 · 已索引 5 条` 在总命中 ≤ 50 时必须逐字不变；新增的只是数字片段的等宽样式。
- 时间档/口径是 `role="radio"`，新测试用 `getByRole("radio", { name })` 或 `data-value`，不要沿用 `getByRole("button")`。

---

## 1 版式与尺寸

### 1.1 面板结构

```
┌ 浮层 640 × min(78vh, 720) ─────────────────────────────────────────────┐
│ [搜索消息、工具输出、文件路径…（Esc 关闭）………………………………………]        │ 37
│ [保存]  ← 仅在有查询时出现（现状，独立一行）                            │ 32*
│ [全部][我][助手][工具输出][文件路径][错误]                              │ 33
│ [近 7 天|近 30 天|近 90 天|全部时间]   [全部项目 ▾]                           │ 33
│ 128 条命中（显示前 50 条）· 已索引 12,345 条            [按天|按项目]   │ 33
│ ┌ 分布带 ─────────────────────────────────────────────────────────────┐ │
│ │  ▁▂▃▅█▅▃▂▁▁▂▃▅▃▂▁ …（30px 柱区，底 1px 基线）                       │ │
│ │  11/1                                        每柱 2 天        11/30  │ │ 51
│ └─────────────────────────────────────────────────────────────────────┘ │
│ 结果分组 / 空态（唯一纵向滚动）                                         │ rest
└─────────────────────────────────────────────────────────────────────────┘
```

- 面板宽度**不变**（`min(640px, 100%)`）；只把 `max-height` 从 `70vh` 改为 `min(78vh, 720px)`。
- 遮罩顶部仍是 `12vh`；78vh + 12vh + 16px 底距在 640 高窗口 = 592 < 640，在 900 高 = 826 < 900，不会顶出视口。
- 新控件全部是面板内的固定子元素，**分布带不进结果滚动容器**：滚结果时它不动，方便边看边筛。

### 1.2 高度表与结果区预算

| 段 | 100% | 130% | 说明 |
| --- | --- | --- | --- |
| 输入框 | 37 | 43 | `--fs-base/--lh-base` + 上下 8 + 下边框 1 |
| 「保存」按钮（有查询时） | 32 | 32 | 上距 4 + 高 28 |
| 来源 chips 行 | 33 | 33 | chip 24 + 上下 4 + 下边框 1 |
| 时间 + 项目行 | 33 | 33 | 分段控件 28 + 上下 2 + 下边框 1 |
| 状态 + 口径行 | 33 | 33 | 分段控件 28 + 上下 2 + 下边框 1 |
| **分布带** | **51** | **56** | 上下各 2 + 柱区 30 + 说明行 16/20.8 + 下边框 1 |
| 结果区（640 窗，有查询 + 带） | 312 | 301 | 面板 499 − 187/198 |
| 结果区（再开「保存」） | 280 | 269 | 最坏固定态 |
| 结果区（无查询 / 零命中，无带） | 363 | 357 | 面板 499 − 136/142 |

- 现状（70vh，640 窗，有查询）：448 − 95 = **353**。本轮最坏固定态 312 → 净损失 **41px**，100% 下约 1.6 行、130% 下约 1.3 行。
- 900 高窗口：面板 702，结果区 515（100%）/ 504（130%）；分布带只占面板的 7.3%，不构成「压没」。
- 分布带高度 **100% 51px、130% 56px**，两档都不超过 Issue 的 56px 上限。上表按无「保存」行、无保存表单算；保存表单是用户主动进入的短暂状态，不承诺结果行数。

### 1.3 控件几何

**来源 chips 行（不变）**

- `display:flex; flex-wrap:nowrap; gap:var(--sp-15); overflow-x:auto; padding:var(--sp-1) var(--sp-3); border-bottom:1px solid var(--border)`。
- chip：高 `--control-h-sm`(24)、内距 `0 var(--sp-2)`、`--fs-xs/--lh-xs`、`--r-sm`、未选中透明底 + `--text-secondary`；选中 `--accent` 边框 + `--accent-soft` 底 + `--accent` 字。

**时间 + 项目行（新）**

- 行：`display:flex; align-items:center; gap:var(--sp-2); padding:var(--sp-05) var(--sp-3); border-bottom:1px solid var(--border); overflow-x:auto; flex-wrap:nowrap`。
- 时间分段控件：复用 `SegmentedControl`，`role="radiogroup"`、`aria-label="时间范围"`、`flex:none`。根 28（内距 2 + 项 24）、`--bg-inset` 槽、项 `--fs-sm`、选中 `--bg-subtle` + `--shadow-sm` + 600。每项带 `data-value="7|30|90|all|span"`。
  - 档位顺序：`近 7 天`、`近 30 天`、`近 90 天`、`全部时间`；自定义区间激活时，在「全部时间」之前插入一枚 `span` 项（见 §2.2）。
- 项目选择器：`position:relative` 包裹的原生 `<select>`，`flex:0 1 168px; min-width:96px`；高 `--control-h`(28)、`--fs-sm`、内距 `0 var(--sp-5) 0 var(--sp-2)`（右侧 24 给箭头）、边框 1px `--border`、`--r-sm`、透明底、`--text-secondary`、`appearance:none`。
  - 右侧 CSS 箭头：5×5、右边与下边 1.5px `--text-tertiary`、`rotate(45deg)`、`right:var(--sp-2)`、垂直居中、`pointer-events:none`。
  - 选中项目（非「全部项目」）时：边框 `--accent`、底 `--accent-soft`、字 `--accent`、箭头 `--accent`，与 chip 选中态同一套语言。
  - `title` = 选中项显示名（含同名后缀），不出现编码目录名。

**状态 + 口径行（新）**

- 行：`display:flex; align-items:center; gap:var(--sp-2); padding:var(--sp-05) var(--sp-3); border-bottom:1px solid var(--border)`。
- **行高固定 33（含边框），不随口径控件出现/消失而塌**：`min-height: 33px`。否则输入第一个字符时分布带出现、状态行从 21 长到 33，结果区会先跳一下再跳一下。
- 状态文本：`<p role="status" data-probe="search-status" data-state="idle|indexing|hits|zero|filtered-zero">`，`flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap`，`--fs-xs/--lh-xs`、`--text-tertiary`；数字片段 `--font-mono` + `tabular-nums` + `--text-secondary`。截断时 `title` 给全文——**命中总数放在最前**，截断先丢索引读数，不丢命中数。
- 分布口径：`SegmentedControl`，`role="radiogroup"`、`aria-label="分布口径"`、`flex:none`，两项 `按天` / `按项目`（`data-value="day|project"`）。分布带不渲染时整枚控件不渲染，状态行回到全宽。

### 1.4 分布带几何

```
分布带根：padding: var(--sp-05) var(--sp-3); border-bottom: 1px solid var(--border);
  柱区：height: 30px; position: relative; display:flex; gap:2px; align-items:stretch;
        底基线：::after / 1px --border-strong，仅在按天模式；
  说明行：height: var(--lh-xs); display:grid; grid-template-columns: 1fr auto 1fr;
          gap: var(--sp-2); align-items:baseline; padding-top: 0;
```

| 常量 | 值 | 说明 |
| --- | --- | --- |
| `SLOT_LIMIT` | 56 | 柱区最多 56 个槽位；超过就按天合并 |
| `SLOT_GAP` | 2 | 槽间距；描边级宽度，不受间距档约束 |
| `PLOT_H` | 30 | 柱区高；不随字号缩放 |
| `BAR_MAX_H` | 29 | 柱最大高，留 1px 给基线 |
| `BAR_MIN_H` | 2 | 非零命中的最小可见高；零命中为 0 |
| `PROJECT_BAR_H` | 24 | 按项目的堆叠条高，垂直居中于柱区 |
| `LABEL_MIN_SHARE` | 0.12 | 项目段内文字的最小占比门槛（不够宽就只留 aria） |
| `BAND_H` | 51 / 56 | 100% / 130% 总高 |

- 柱区宽 = 640 − 2×12 = **592**。56 个槽位时柱宽 `(592 − 55×2)/56 ≈ 8.6`；45 个槽位时 ≈ 11.2；30 个时 ≈ 17.8；7 个时 ≈ 82.9。
- 槽位用 `flex:1 1 0; min-width:0`，保证总宽恰好铺满；不出现横向滚动。
- 按天：柱底对齐柱区底边；零命中的槽位只有基线，没有柱、不是按钮。
- 按项目：无基线；一根 24px 高的 100% 堆叠条垂直居中；段间 1px 缝隙（父底透出），整条外包 1px `--chart-1` 描边、`--r-xs` 圆角、`overflow:hidden`。

### 1.5 最小窗口的结论

- 960 × 640：浮层仍是 640 宽，左右各 160 的遮罩；没有页面级横向溢出。
- 640 高、130%、有查询 + 分布：结果区 301；再开「保存」269。按 130% 的行高（`--lh-sm` 23.4 + 内距 8 ≈ 31.4），仍有约 9–10 行。这不是「压没」，但也确实比现状少约 1.5 行——若未来还要往浮层里加东西，先砍「保存」按钮的行，而不是压分布带或字号。

---

## 2 筛选控件

### 2.1 为什么是这三种形态

| 语义 | 形态 | 理由 |
| --- | --- | --- |
| 来源：5 个中的任意子集 | 多选 chips（现状） | 集合运算（「不要工具输出」）用单选/分段表达不了 |
| 时间：4 档 + 一个自定义区间 | 单选分段控件 | 互斥、可数；roving tabindex 让整组只占一个 Tab 止点 |
| 项目：N 个中的 1 个 | 原生 select | N 无上界，chip 条会变成第二条滚动带；select 自带平台键盘/读屏 |
| 分布口径：2 选 1 | 两项分段控件 | 互斥、低频、紧贴被控对象 |

- 四种控件共享同一套「24/28 高、1px 发丝边框、`--r-sm`、选中用强调色」的语言，没有第四套皮肤。
- 来源行在时间行**上方**：先选「看什么内容」，再选「看哪段时间/哪个项目」；Tab 序与视觉序一致。

### 2.2 时间范围

- 四档默认：`近 7 天` / `近 30 天` / `近 90 天` / `全部时间`；默认 **全部时间**（既有承诺：一打开能搜到一切）。
- 「全部时间」的可见文案比 Issue 的「全部」多两个字，是为了与来源的「全部」区分（见 §0.6）；语义不变。
- 档位切换只改 `sinceMs/untilMs`，不重扫索引；结果、分布、状态同一帧更新。
- **自定义区间（span）**：点分布柱后，分段控件在「全部时间」前插入一枚选中项：
  - 单日：`11/28`
  - 多日桶：`11/27–11/28`（≤ 31 天）或 `11/27 起 45 天`（> 31 天，避免宽度失控）
  - `title`：`当前只看 11/27–11/28（基于近 90 天）；再点选中的柱或选其他时间档取消。`
  - 它是 `role="radio"`，选中即当前生效；再点它不会取消（radio 语义）。取消走两条明确路径：再点选中的柱；或点「全部时间」/任一固定档。
- 取消自定义区间后回到**本次收窄前的固定档**（记作 `baseRange`），不是无条件回「全部时间」：从近 90 天点进 11/27–11/28，取消就回到近 90 天。`baseRange` 在面板关闭时重置为「全部时间」。
- 键盘：整组一个 Tab 止点；←/→/↑/↓ 移动并自动激活；Home/End 到首末项。`SegmentedControl` 已实现，不要另写一套。

### 2.3 项目选择器

- 单选，选项：`全部项目` + `projectOptions` 的显示名（同名追加 `（2）`）。
- 排序：当前查询下命中数降序 → 显示名字典序 → `projectLabel` 字典序。输入查询时选项顺序会变，但值稳定；用户选中后不因排序变化被重置。
- 项目筛选生效时：控件着色（accent 边框/底/字），与来源 chip 的选中态同款；`title` 给显示名。
- 空查询下也可用：选项来自整个索引（计数 0），先选项目再打字是合法工作流。
- 原生 select 的键盘：↑/↓ 在候选项间移动、Enter 确认。**浮层根节点的 keydown 现在只排除 `HTMLButtonElement`；必须同时排除 `select`（或 `closest("select")`），否则按 ↑/↓ 会被浮层当成「移动结果选中行」而 `preventDefault`，原生下拉打不开。** 这是本轮最容易漏的一处联动。

### 2.4 分布口径

- 两枚 chip：`按天`（默认）/ `按项目`；`role="radiogroup"`、`aria-label="分布口径"`。
- 放在状态行右端，而不是分布带内部：它不占带高，且与带只隔一条发丝线。
- 切换只改画法，不改筛选；焦点留在当前 chip 上。
- 分布带不渲染（无查询 / 零命中）时整组隐藏；状态重新出现时恢复上次口径（面板关闭时重置为按天）。

### 2.5 Tab 序

输入框 → 保存按钮/保存表单（若在）→ 来源 chips（6 个独立停点）→ 时间档（1 个停点，内部方向键）→ 项目（1）→ 分布口径（1，带可见时）→ 分布带（1 个停点，内部 ←/→）→ 结果行。

- 新增控件只增加 **3 个 Tab 停点**（时间、项目、口径）+ 1 个分布带停点，而不是 4 档 + N 项目 + 2 口径 + 每根柱都各停一次。
- 结果行仍是每行一个原生 button（现状），不改成 roving。

---

## 3 命中分布带

### 3.1 显示条件

- 显示：`query.trim() !== "" && total > 0`。
- 不显示：无查询；有查询但零命中；索引构建中且零命中。不显示时口径控件同隐，状态行独占整宽。
- 分布带的根：`data-probe="search-distribution" data-mode="day|project" data-total={total}`，`aria-label` 由纯函数给出（见 §5.4）。
- 带的高度固定 51/56，不因柱数、项目数变化；**结果滚动时它不滚**。

### 3.2 按天

**域**

| 当前时间 | 分布域 |
| --- | --- |
| 近 7 / 30 / 90 天 | 整个窗口 `[今天−(N−1), 今天]`，含零命中的日 |
| 自定义区间 | 区间本身（半开 `[since, until)` 转成含首含尾的日域） |
| 全部时间 | 命中的最早日至最晚日（不硬拉到今天） |

- 域包含零命中日：柱的位置因此稳定，空白就是「那几天没有命中」，不是数据缺失。
- 域变化只在时间档/查询/来源/项目变化时发生；同一筛选下柱的位置不动。
- 「全部时间」的域随来源/项目筛选收窄——这是「分布与结果同一 filter」的必然结果。说明行的首末日期会跟着变，不是 bug；要固定横轴就选近 7/30/90 天。

**分桶**

- `dayCount` 为域内本地日数；`bucketDays = max(1, ceil(dayCount / 56))`。
- 90 天 → 2 天/桶 × 45；30 天 → 1 × 30；7 天 → 1 × 7；201 天 → 4 天/桶 × 51（最后一桶 1 天）。
- 桶从域左界起连续切；桶内计数 = 桶内各日命中数之和。
- 说明行：左 = 域首日，右 = 域末日，中 = `每柱 N 天`（N > 1 时才印）。首末同日时只印一次，不印 `11/28–11/28`。
- 年份：域跨年或不在当前年时，首末日期改 `YYYY/M/D`；否则 `M/D`（复用 `formatDayLabel` 的 `M/D` 口径）。

**柱**

- 每个槽位的整列都是命中区（不是只有柱身可点）；柱本身宽 100% 槽宽、底对齐、高按 §0.5 归一化。
- 零命中：槽内无柱、无按钮，只有基线；键盘与指针都跳过它（点一个空日会得到零结果并把分布带弄消失，形成死路）。
- 悬停：槽底 `--bg-hover`；原生 `title` = `11/28 · 3 条命中` / `11/27–11/28 · 5 条命中` / `11/27 起 4 天 · 9 条命中`。
- 选中：柱的 **1px 顶边变 2px `--accent`**，槽底 `--accent-soft`，并加 `box-shadow: inset 0 0 0 1px var(--accent)`（整列一圈 accent 内描边）。选中态与结果行的 `--accent-soft + 2px` 选中语言同源，但用「整列」而不是「左竖条」——竖条在 8.6px 宽的柱上会看不见。
- 「当前筛选对应」的判定：**柱的 `[startMs,endMs]` 与当前 span 完全相等**时高亮。多日桶收窄后带上会展开成逐日柱，此时没有任何一根柱「等于」整个 span，故不高亮——范围和动作由时间档 chip 与说明行承担；再点某一天才出现高亮。

### 3.3 按项目

- 只含有命中的项目；顺序：计数降序 → 显示名字典序 → `projectLabel` 字典序。
- 一根 100% 堆叠横条：段宽 = `count/total`；段间 1px 缝隙；外包 1px `--chart-1` 描边。
- 段内文字：项目显示名，`--fs-xs/--lh-xs`、`--text`、单行省略；只在占比 ≥ 12% 时渲染（不够宽时名字只在 `title`/aria 里）。
- 悬停：段底加 `box-shadow: inset 0 -2px 0 var(--chart-1)`；原生 `title` = `alpha · 30 条命中（23%）`。
- 选中：段底 `--accent-soft`、`inset 0 0 0 1px var(--accent)`、名字 600。
- 点击：把项目筛选设为该项；再点选中的段取消（回到全部项目）。与按天的「再点取消」同一动作语义。
- 选中项目后，按项目口径只剩一段（100%）。**这不是 bug**：分布与结果同一 filter；要跳回多项目对比，再点该段取消，或切「按天」看这个项目的时间形状。
- 说明行：左 `{n} 个项目`，中空，右 `条块长度 = 命中占比`（`--text-tertiary`）。

### 3.4 颜色与可访问性

- 按天柱：填充 `--chart-1-soft`，1px 顶边 `--chart-1`。**只有这一个色相**——所有柱是「同一序列的不同时间点」，不是不同类别；绝不能把日期或项目映射到 `--chart-1..6`，也不能借 `--cat-*`。
- 按项目段：所有段同一填充 `--chart-1-soft`，外包 1px `--chart-1`；项目身份由段内名字、悬停与可访问名承担，不由颜色承担。选中才引入 `--accent`（强调色的合法用途是选中底/描边）。
- 基线：`--border-strong` 1px；高对比度下自动变实色。
- 焦点环：柱/段用 `outline: var(--focus-ring-width) solid var(--ring); outline-offset: var(--focus-ring-inset)`（环画在控件内部，避免 2px 带内距把它裁掉）。
- 颜色不是唯一通道：选中还有 2px 顶边 + accent 内描边 + `aria-pressed`；零命中还有基线；范围还有说明行与时间 chip。

---

## 4 状态与空态

### 4.1 状态行语法

| 状态 | `data-state` | 文案 | 分布带 / 口径 |
| --- | --- | --- | --- |
| 无查询 | `idle` | `搜索会话消息、工具输出与文件路径（⌘K 关闭）` | 不渲染 |
| 索引中、零命中 | `indexing` | `索引构建中 {indexed} / {total} 会话 · 已索引 {entryCount} 条 · 稍后再试或先用已索引部分`（现状） | 不渲染 |
| 有命中 | `hits` | `{total} 条命中{（显示前 50 条）} · 已索引 {entryCount} 条` | 渲染 |
| 有查询、默认筛选、零命中 | `zero` | `没有匹配的记录 · 已索引 {entryCount} 条` | 不渲染 |
| 有查询、任一筛选非默认、零命中 | `filtered-zero` | `当前筛选下没有命中` + 行内按钮 `清除筛选` | 不渲染 |

- **命中总数必须来自 `searchDistribution.total`，不是 `flat.length`**。`flat.length` 被 50 截断，会让状态说「50 条命中」而分布带画 128 根——这正是 Issue 要避免的对不上。
- `total > 50` 时追加 `（显示前 50 条）`；`total ≤ 50` 时保持现状 `N 条命中 · 已索引 M 条`，现有断言不用改。
- 「筛选非默认」= 来源不是 5 个全选，或时间不是全部时间，或项目不是全部项目。分布口径不改结果，不算筛选。
- 索引中但已有命中：状态用 `hits` 文案（现状），分布带按已索引部分画；索引增长要触发重算（见 §9）。
- 命中数、总数、索引数用 `--font-mono` + `tabular-nums`，不要把任何一档语义色用到数字上——命中数是数据，不是警告，也不是成功。

### 4.2 空态的三种写法

```
（1）无查询      搜索会话消息、工具输出与文件路径（⌘K 关闭）
（2）默认筛选    没有匹配的记录 · 已索引 12,345 条
（3）筛选后      当前筛选下没有命中   清除筛选
```

- 第三种只在 `total === 0` 且存在非默认筛选时出现；它不是错误，`--danger` / `--warning` 都不使用，文字保持 `--text-tertiary`，「清除筛选」用 `--accent`。
- `清除筛选`：重置来源为 5 个全选、时间为全部时间、项目为全部项目、span 为 null；保留查询、保留分布口径；点击后**焦点显式移到输入框**（按钮随后消失，WKWebView 不显式聚焦会掉到 `<body>`）。
- 分布带在三种空态下都不渲染；空态不占分布带的 51px。

---

## 5 交互与可达性

### 5.1 指针

- 点柱：设置时间 span 为该柱的日期区间；若该柱正好等于当前 span，则清除 span、回到 `baseRange`。
- 点项目段：设置项目筛选为该段；再点选中的段清除项目筛选。
- 悬停只出原生 `title`，不改变结果、不弹浮层、不移动焦点；指针离开恢复。
- 空槽位不可点（不是 button）；点它不会出现空态死路。
- 柱与段的点击**不移动 DOM 焦点**（`onMouseDown` 阻止默认聚焦，与轨道/河流图同一约定）；键盘焦点由 Tab 进入。

### 5.2 键盘

- 分布带：`role="toolbar"`、`aria-orientation="horizontal"`、`aria-label` 含口径与总数；**整条带一个 Tab 止点**，柱是原生 `<button>`，roving `tabIndex`。
- 进入时焦点落在：当前选中的柱；否则最后一根有命中的柱（最近）；否则第一根。
- 键位：

| 键 | 行为 |
| --- | --- |
| `←` / `→` | 在**有命中的**柱/段之间移动焦点；跳过零命中槽位；不应用筛选 |
| `Home` / `End` | 第一 / 最后一根有命中的柱 |
| `Enter` / `Space` | 应用/取消当前柱对应的筛选（原生 button 行为） |
| `Tab` | 离开带，进入结果行 |

- 多日桶的柱：Enter 收窄到该桶的日期区间；单日柱的 Enter 同样收窄；已选中且完全相等的柱再 Enter 取消。
- 时间/口径分段控件：整组一个 Tab 停点，方向键移动并自动激活（`SegmentedControl` 现状）。
- 项目 select：原生键盘；浮层根 keydown 必须排除 select（§2.3）。
- 不从分布带拦截 `Escape`——它属于浮层，关闭面板；也不拦截 ↑/↓。

### 5.3 焦点管理（WKWebView 必做）

- 应用分布筛选后，被点的柱仍然存在（柱计数 > 0，收窄后至少有一根），焦点留在柱上；桶收窄导致柱集合变化时，用稳定的 `key={startMs}` 保住原 DOM 节点。
- 若收窄后当前焦点柱确实消失（理论上只会在域整体替换时发生），把焦点移到分布带里第一根有命中的柱；带根加 `tabIndex={-1}` 作为兜底落点，绝不掉到 `<body>`。
- 点项目段不改变口径，只改筛选；焦点留在段上（按项目的段集合会从 N 段变成 1 段，选中段用稳定的 `key={projectLabel}` 保住）。
- 清除筛选、保存搜索等按钮消失时，显式把焦点移到输入框。
- 当前结果行 `onMouseEnter` 会改 `activeIndex`；分布带悬停**不要**碰 `activeIndex`，否则鼠标扫过柱时下方结果高亮乱跳。

### 5.4 ARIA 与读屏

- 分布带根：`role="toolbar"`、`aria-label="命中分布（按天）：11/1 至 11/30，每柱 2 天，共 128 条命中"`（按项目：`命中分布（按项目）：3 个项目，共 128 条命中`）、`aria-describedby` 指向说明行。
- 说明行：可见版本；`aria-label` 是同一事实的朗读版本。两者必须由同一组模型值生成（日期、桶宽、总数），不各拼一次，避免漂移。
- 柱：`<button aria-pressed={selected}>`，`aria-label`：
  - `11/28，3 条命中，按 Enter 只看这一天`；
  - `11/27 至 11/28，5 条命中，按 Enter 只看这两天`；
  - 选中：`…，当前已选中，按 Enter 取消`。
- 项目段：`<button aria-pressed>`，`aria-label`：`alpha，30 条命中，占 23%，按 Enter 只看这个项目`；选中追加 `当前已选中，按 Enter 取消`。
- 时间档：`role="radiogroup"` + `role="radio"` + `aria-checked`；自定义 span 项在可见日期前加一段视觉隐藏的 `当前自定义区间：` 前缀（`SegmentedControl` 的 label 支持 ReactNode）。
- 状态行：`<p role="status">` 是唯一的 live region；应用柱/段后命中总数变化会被播报。`清除筛选` 按钮是状态行的**兄弟节点**，不放进 live region，避免整行按钮被反复朗读。
- 视觉 `title` 是增强，读屏走 `aria-label`；不把同一句同时放进可见文本与 aria（项目段例外：段内名字是可见文本，aria-label 必须包含它，满足 Label in Name）。

### 5.5 与结果列表的联动

- 结果、分布、状态同一帧更新，来自同一个 `scanHits` 结果；不允许「先更新结果、下一帧再更新柱」。
- 应用筛选后结果可能变少；**时间/项目/来源变化时把 `activeIndex` 复位到 0**（与来源 chips 现有行为一致），现有 `useEffect` 再夹到合法范围；分布口径切换不复位（它不改结果）。
- 结果仍按项目 → 会话分组，Enter 仍跳到记录详情；筛选不改变揭示路径。
- 项目筛选后结果里只剩一个组；取消后回到多组。组标题的 `title` 仍是编码名（现状），分布带不碰它。

---

## 6 颜色映射与主题

### 6.1 全表

| 部件 | 令牌 | 规格 |
| --- | --- | --- |
| 面板 / 浮层 | `--bg-elevated` + `--border-strong` + `--shadow-md` | 现状 |
| 时间/口径分段槽 | `--bg-inset` | 复用 `SegmentedControl` |
| 分段选中项 | `--bg-subtle` + `--shadow-sm` + `--text` 600 | 复用 |
| 项目 select | 透明底 + `--border` + `--text-secondary` | 选中：`--accent-soft` 底、`--accent` 边框/字 |
| 状态文字 | `--text-tertiary`；数字 `--text-secondary` / mono | 数据不上语义色 |
| 说明行 | `--text-tertiary`；日期 mono | `每柱 N 天` 同色 |
| 柱填充 | `--chart-1-soft` | 大面积填充只许 soft |
| 柱顶边 | `--chart-1` 1px | 选中 2px `--accent` |
| 柱选中列 | 底 `--accent-soft` + `inset 0 0 0 1px --accent` | 整列 |
| 柱悬停列 | `--bg-hover` | 中性 |
| 基线 | `--border-strong` 1px | 高对比度实色 |
| 项目条外框 | 1px `--chart-1` | 段间 1px 缝隙 |
| 项目段 | `--chart-1-soft`；文字 `--text` | 选中 `--accent-soft` + `inset 1px --accent` |
| 项目段悬停 | `inset 0 -2px 0 --chart-1` | 不改变底色 |
| 焦点环 | `--ring` / `--focus-ring-*` | 带内用 `--focus-ring-inset` |
| 清除筛选 | `--accent` 500 + 下划线 | hover `--accent-hover` |

- **本模块只出现一个图表色相：`--chart-1` / `--chart-1-soft`。** 不出现 `--chart-2..6`，不出现 `--cat-*`，不出现 `--danger` / `--success` / `--warning`，不出现十六进制颜色、`color-mix`、`opacity` 叠层。
- 强调色只出现在：选中柱/段的底与描边、select 的激活态、清除筛选链接、焦点环。它不承担「命中多/少」的编码。

### 6.2 深色

- 面板 `--bg-elevated #1a1d21`；柱 `--chart-1-soft`（0.30 的 `#82b5e8`）在深底上是被压暗的蓝灰，顶边 `--chart-1 #82b5e8` 保持亮度；基线 `--border-strong`（白 0.14）可见。
- 选中列 `--accent-soft`（0.16 的 `#7fa8ff`）+ `1px --accent` 在深底上足够区分；说明行 `--text-tertiary #8b939e` 在 `#1a1d21` 上约 5.5:1。
- 没有 `@media (prefers-color-scheme)`：主题由 `data-theme` 决定。

### 6.3 高对比度

- `--chart-1-soft` 变为不透明实色（浅 `#d2dde5` / 深 `#394c5d`），柱顶边 `--chart-1`（`#1c567f` / `#7cb8f0`）承担轮廓；选中列 `--accent-soft`（`#d7e2fb` / `#16264a`）+ `--accent`（`#0b3f9c` / `#8ab4ff`）内描边。
- 基线 `--border-strong` 是实色灰（`#3f4854` / `#9e9e9e`），不再依赖低透明度。
- 焦点环 3px（由 `--focus-ring-width` 自动给）；柱的环仍用 inset 偏移，避免被带的 2px 内距裁掉。
- 颜色不是唯一通道：选中还有 2px 顶边、1px 内描边、`aria-pressed`、说明行与时间 chip；高对比度下这些都不依赖色相。

---

## 7 响应式、字号档、主题

### 7.1 宽度

- 浮层宽度不变（`min(640px, 100%)`）；960 窗口下内容区仍是 640，左右遮罩各 160。
- 时间+项目行的可用宽 = 640 − 2×12 = **616**（别与分布带的柱区 592 混：带内还有自己的 12 左右内距）。
- 130% 时，时间控件（4 档 + span 共 5 项）约 **435** + 项目 select 上限 **168** + gap 8 ≈ **611 < 616**；select 是 `flex:0 1 168px; min-width:96px`，最后几像素由它收缩兜住。100% 时约 366 + 168 + 8 = 542。若字体度量更宽（如更宽的 CJK 回退字体），整行 `overflow-x:auto`，沿用来源行的横向滚动语言，不折行。
- 分布带永不横向滚动：柱宽由槽位均分，56 根时 8.6px，仍可辨形；指针点选在 30/90 天档是精确操作，**键盘是等价且更稳的路径**，主要筛选入口仍是时间档与项目下拉。

### 7.2 130% 字号档

| 位置 | 100% | 130% | 防护 |
| --- | --- | --- | --- |
| 输入框 | 37 | 43 | 随 `--fs-base` 长高，行高成对缩放 |
| 时间/口径控件 | 28 | 28 | 项 24 固定；`--fs-sm` 行高 23.4 仍在 24 内 |
| 项目 select | 28 | 28 | 行高 23.4 < 28；名字过长省略，全文在 `title` |
| span chip | `11/27–11/28` ≈ 82 | ≈ 103 | 行内还有 50+ 余量；> 31 天改 `11/27 起 45 天` |
| 状态文字 | 16 | 20.8 | 行高 28；过长省略，`title` 全文 |
| 分布带 | 51 | 56 | 柱区 30 不缩放；说明行随 `--lh-xs` 长到 20.8 |
| 柱宽 | 8.6–82.9 | 不变 | 几何不随字号缩放 |
| 项目段内文字 | 11/16 | 14.3/20.8 | 段高 24，行高 20.8 放得下；不够宽时省略 |
| 说明行 | 16 | 20.8 | 三列 grid；日期 mono 不换行 |

- 最容易破的三处：把柱区高度跟着字号放大（分布带超过 56）；给 span chip 写死宽度（130% 下裁掉日期）；状态行不省略（把「按天/按项目」挤出面板）。
- 130% 下**不减少柱数、不隐藏说明行、不缩字号**：56 是数据/密度规则，不是排版妥协。

### 7.3 极窄（浏览器 e2e）

- < 640：浮层宽度收缩，柱区变窄；时间+项目行横向滚动；状态文字省略；说明行中间标签可省略（`display:none` 在容器 < 520 时），左右日期保留。
- 不出现页面级横向滚动；浮层内部各行各自处理溢出。

---

## 8 验收清单

### 8.1 单元测试（`searchIndex.test.ts` 扩展）

- [ ] `sinceMs` 含、`untilMs` 不含；近 N 天右界是明天零点；未来时间戳在近 N 天下不进结果也不进分布。
- [ ] 跨 DST：用 `addLocalDays` / `dayStartOf`，7 天窗口始终 7 个日键，不出现 6/8 天。
- [ ] `scanHits` 判重顺序与 `searchEntries` 逐字一致：来源过滤在匹配前、记录键判重、消息优先于工具类；同一记录不会因分布扫描而多算一次。
- [ ] 分布 total 不受 limit 影响：60 条命中 → `searchEntries(..., 50)` 50 条、`searchDistribution.total === 60`、`sum(byDay) === 60`、`sum(byProject) === 60`。
- [ ] 三个筛选的交集：来源 + 时间 + 项目同时生效时，结果分组与分布计数一致。
- [ ] 分桶：90 天 → 45×2 天；30 天 → 30×1；7 天 → 7×1；201 天 → 51 桶（`bucketDays=4`，末桶 1 天）；桶首尾相接、无重叠、无遗漏；`sum` 恒等于 total。
- [ ] 边界：空查询 → total 0、`byDay` 空、`dayDomain` null、`projectOptions` 仍完整；零命中；单日全部命中 → 1 桶、count = total；全部时间跨 3 年 → 桶数 ≤ 56。
- [ ] `projectOptions`：含索引中全部项目；计数口径不含项目筛选；选中项目恒在；同名项目追加 `（2）`；排序确定。
- [ ] 文本：无 `NaN` / `Infinity` / `undefined`；所有 date/count 文案可整句断言；不出现编码目录名与绝对路径。

### 8.2 组件测试（`SearchPalette.test.tsx` + `SearchDistribution.test.tsx`）

探针契约（组件 / e2e / GUI 共用）：

| 探针 | 挂在哪 | 值 |
| --- | --- | --- |
| `data-probe="search-time"` | 时间分段控件根 | 固定 |
| `data-value` | 每个时间项 | `7` / `30` / `90` / `all` / `span` |
| `data-probe="search-project"` | 项目 select | 固定；`data-project` = 当前 label |
| `data-probe="search-dist-mode"` | 口径分段控件根 | 固定；每项 `data-value="day\|project"` |
| `data-probe="search-distribution"` | 分布带根 | `data-mode`、`data-total` |
| `data-probe="search-dist-bar"` | 每根天柱按钮 | `data-day`（`YYYY-MM-DD`）、`data-day-end`、`data-count`、`data-selected` |
| `data-probe="search-dist-segment"` | 每个项目段按钮 | `data-project`（label）、`data-count`、`data-selected` |
| `data-probe="search-dist-caption"` | 说明行 | 固定 |
| `data-probe="search-status"` | 状态行 | `data-state="idle\|indexing\|hits\|zero\|filtered-zero"` |
| `data-probe="search-clear-filters"` | 清除筛选按钮 | 固定 |
| `data-probe="search-results"` | 结果滚动容器 | 固定（e2e 滚动/几何用） |

- [ ] 默认：打开面板 → 时间「全部时间」选中、项目「全部项目」、口径「按天」、无分布带（查询为空）。
- [ ] 输入查询且有命中 → 分布带出现；天柱数 = 桶数（≤56，90 天档为 45 而不是 90）；`data-total` = 状态里的命中总数。
- [ ] 切近 7 / 30 / 90 天 → 天柱数分别为 7 / 30 / 45；结果条数按夹具变化；`data-state` 正确。
- [ ] 切近 30 天（每柱 1 天）；点今天那根柱 → 时间控件出现 `span` 选中项、文案为 `M/D`；该柱 `data-selected="true"`；状态 total = 该柱 `data-count`（≤50 时结果行数等于它）；再点该柱 → span 消失、回到 `baseRange`、分布带恢复原柱数。
- [ ] 多日桶：切近 90 天（每柱 2 天），点一根桶 → 时间 chip 变为 `11/27–11/28`；带上展开成 2 根逐日柱、**没有任何柱 `data-selected`**；再点其中一天 → 该天柱选中、chip 变为单日；再点 → 回到近 90 天。
- [ ] 点空日槽位 → 不触发任何变化（它不是 button）。
- [ ] 切「按项目」→ 段数 = 有命中的项目数；段宽比例与计数一致（在容差内）；点一段 → 项目 select 值变化、结果只剩该项目、该段 `data-selected="true"`、段数变 1；再点该段 → 回全部项目、段数恢复。
- [ ] 项目筛选 + 按天：天柱的总和 = 状态 total；分布只统计该项目。
- [ ] 来源 + 时间 + 项目三者交集：结果行来源标签全部符合、分组只剩一个项目、状态 total = 分布 total。
- [ ] 键盘：分布带只有一个 Tab 止点；←/→ 移动焦点但不改变状态 total；Enter 改变；Home/End 到首末非空柱；零命中柱被跳过；CSS 断言柱的 `:focus-visible` 使用 `--ring` + `--focus-ring-inset`。
- [ ] 空态三种：无查询 → `idle`、无带；默认筛选零命中 → `zero`、无带、无清除按钮；筛选后零命中 → `filtered-zero`、无带、清除筛选按钮；点清除 → 来源/时间/项目全部复位、输入框获焦。
- [ ] 状态：50 条上限夹具 → `128 条命中（显示前 50 条）· 已索引 …`，结果行 50 条，分布 total 128。
- [ ] 分布口径不改变结果：切按天/按项目时结果行数不变。
- [ ] CSS（剥注释）：模块内无 `--danger` / `--success` / `--warning` / `--cat-` / `--chart-2..6` / 十六进制 / `color-mix` / `opacity`；只出现 `--chart-1` 与 `--chart-1-soft`；柱区固定 30、带高 ≤56；基线 `--border-strong`；柱没有固定 `height`（数据驱动内联高度除外）。
- [ ] 130%：根加 `--font-scale: 1.3`；时间+项目行不溢出（或可横向滚动）；分布带高 ≤56；状态行不把口径控件挤出；span chip 不裁日期。

### 8.3 e2e（Chromium + WebKit）

- [ ] 新夹具 `searchDistributionScenario()`：3 个项目、命中跨 6 个本地日（今天、-1、-3、-10、-40、-200），其中一个查询 > 50 条命中，覆盖五类来源；时间戳放在本地正午，避免日界抖动。
- [ ] 打开「全局搜索」、输入查询 → `[data-probe="search-distribution"]` 可见；`data-mode="day"`；`data-total` 与状态一致；`[data-probe="search-result"]` 数 = min(total, 50)。
- [ ] 近 7 / 30 / 90 天：天柱数 7 / 30 / 45；说明行含 `每柱 2 天`（90 天）；全部时间下若域 > 56 天，柱数 ≤ 56 且说明行含 `每柱 N 天`。
- [ ] 切近 7 天（每柱 1 天）；点今天那根柱 → 时间控件 `data-value="span"`；状态 total 等于柱的 `data-count`（>50 时仍显示「显示前 50 条」）；结果行全部落在今天（用夹具已知记录断言）；再点同一根 → 恢复。
- [ ] 按项目 → 段数 3；点 `alpha` 段 → select 值 `alpha`、结果分组只剩 alpha、段数 1 且选中；再点 → 段数 3、select 回「全部项目」。
- [ ] 三者交集：点「错误」来源 + 近 30 天 + 项目 alpha → 结果行来源标签全是 `error`、分组只有 alpha、状态 total = 分布 total。
- [ ] 键盘：Tab 到分布带 → 焦点在第一根非空柱；→ 移动焦点、状态 total 不变；Enter 后才变；Home/End；焦点柱有可见焦点环；空槽位不会被聚焦。
- [ ] 空态：无查询 → `data-state="idle"`、无带；默认零命中 → `zero`；筛选后零命中 → `filtered-zero`，点清除 → 输入框获焦、筛选复位。
- [ ] 130%：分布带高 ≤57（取整容差）；浮层无横向溢出；时间/项目行 `scrollWidth ≤ clientWidth + 1` 或可滚动；说明行不裁字。
- [ ] 深色 / 高对比度：柱与非零基线可辨；选中列有 accent 内描边；焦点环可见；模块没有语义色（组件测试守）。
- [ ] 结果滚动时分布带不动（对带做 `boundingBox`，滚动 `[data-probe="search-results"]` 后再比对 y）。

### 8.4 截图与真机

- [ ] `docs/screenshots/views.json` 新增 `search`。
- [ ] `web/e2e/screenshots.spec.ts` 新增 `V_SEARCH = declareView("search")`；用 `searchDistributionScenario()`，打开搜索、输入查询、等分布带可见，对 `[role="dialog"][aria-label="全局搜索"]` 做**元素截图**（light/dark × Chromium/WebKit，4 张）。
- [ ] `docs/screenshots/manifest.json` 与 PNG 由截图脚本重出；`./scripts/check-screenshots.sh` 通过。
- [ ] `./scripts/gui-test.sh --build` 全绿；真机里分布带高度、浮层无横向溢出、结果区可滚动。

### 8.5 门禁与红线

- [ ] `tokens.css` 零 diff；没有新增颜色令牌。
- [ ] 模块 CSS（剥注释）零 `--danger` / `--success` / `--warning` / `--cat-*`；图表色只出现 `--chart-1` / `--chart-1-soft`；零十六进制、零 `color-mix`、零 `opacity` 叠层。
- [ ] 零新增 Tauri 命令、零网络请求、零新增权限；索引仍纯内存、筛选不重扫。
- [ ] 状态 total = 分布 total = 50 条上限前的命中数；`data-total` 可对账。
- [ ] 可见文案与 title 不含编码目录名、绝对路径、查询原文、消息内容。
- [ ] `./scripts/lint.sh`、`npm --prefix web test`、`npm --prefix web run build`、`cargo fmt --check`、`cargo clippy -D warnings`、`cargo check`、`cargo test` 全绿。
- [ ] `CHANGELOG.md` 的 `[Unreleased]` → Added，中文条目。

---

## 9 实现落点

**新增**

- `web/src/features/search/SearchDistribution.tsx` + `.module.css` + `.test.tsx` — 纯展示：接收 `distribution`、`mode`、`span`、`onPickDay`、`onPickProject`；不含扫描逻辑。
- `web/src/features/search/searchDistribution.test.ts`（或并入 `searchIndex.test.ts`）— 分桶、聚合、项目选项、边界。
- `web/e2e/search-distribution.spec.ts` — 本轮端到端。
- `web/e2e/screenshots.spec.ts` 的 `V_SEARCH` 与 4 张 PNG。

**修改**

- `searchIndex.ts`：`SearchFilter` 加 `sinceMs/untilMs/projectLabels`；抽出 `scanHits`；`searchEntries = groupHits(scanHits(...))`；新增 `searchDistribution`、`projectOptions`、`MAX_DAY_SLOTS = 56`；索引维护出现过的 `projectLabel` 集合。
- `SearchPalette.tsx`：`baseRange / span / project / mode` 四个状态；打开时复位；`filter` 与 `scanHits` 的 memo（依赖 `[open, query, filter, indexed, nowDay]`）；渲染时间行、状态行、分布带；状态文案改用 `distribution.total`；浮层 keydown 排除 `select`；结果容器加 `data-probe="search-results"`。
- `SearchPalette.module.css`：面板 `max-height: min(78vh, 720px)`；新增 `.rangeRow`、`.statusRow`、`.projectSelect/.projectActive/.chevron`、`.statusNumber`、`.clearFilters`；保留现有类名与几何。
- `SearchPalette.test.tsx`：新增 §8.2 的断言；现有「全部」选择器改用 `全部时间` / role 区分。
- `web/e2e/fixtures.ts`：`searchDistributionScenario()`。
- `docs/screenshots/views.json`、`docs/screenshots/manifest.json`。
- `CHANGELOG.md` 的 `[Unreleased]`。

**性能**

- 为了分布与结果同源，查询时必须**全量扫一遍**（`scanHits` 不提前 break），这是正确性的前提。索引是纯内存的短文本，10 万条量级的 `indexOf` 在毫秒到几十毫秒级；不要为了省这点时间把分布改回 50 条截断——那会直接违背「42 条命中与图示对不上」这条要求。
- 扫描只在查询、筛选、索引进度、本地日（`nowDay`）变化时重跑；不做每秒 tick。

**复用而不是重写**

- `SegmentedControl`（时间、口径，`role="radiogroup"`，已带 roving + `data-value`）。
- `dayStartOf`、`addLocalDays`、`formatDayLabel`（`usageAggregations.ts`）；不要另写日期算术。
- `formatProjectPath`（`lib/format.ts`）；同名后缀沿用项目记忆的 `（2）` 规则。
- `SourceLabels` / `SOURCE_ORDER`（搜索面板内既有表）；不要复制第五种来源写法。
- 现有的结果分组、`snippetOf`、`formatRelativeTime`、保存的搜索、`scrollIntoView` 键盘跟随。

**实现顺序建议**

1. 数据层：`scanHits` + `searchDistribution` + 单测（先红后绿）。
2. 面板骨架：时间/项目/口径控件 + 状态 total 换源（不加分布带）。
3. 分布带按天 + 点柱收窄 + 空态。
4. 按项目 + 悬停/键盘/aria。
5. e2e 夹具、截图、CHANGELOG。

---

## 10 最容易出错的三个点

1. **时间边界只用 `sinceMs`，或把「近 N 天」的右界算成今天 24:00 之外**
   「收窄到某一天」必须有上界：补 `untilMs`（半开区间），近 N 天右界是**明天零点**。只用 `sinceMs` 时，未来时间戳会进结果却不进柱，`sum(byDay) ≠ total`；用组件层二次过滤凑上界，则结果、状态、分布各有一套边界，必然漂移。日期算术一律 `dayStartOf` / `addLocalDays`，不要 `+86_400_000`（DST 日会错一天）。顺带：时间的「全部」必须叫「全部时间」，否则面板里同时有两个「全部」，读屏与文本定位都会混（现有按 role 定位的测试不会红，别因此以为没问题）。

2. **分布与结果不是同一次扫描，或分布被 50 条上限截断**
   必须先 `scanHits` 产出全部命中（来源过滤 → 匹配 → 记录键判重，顺序与 `searchEntries` 逐字一致），再 `groupHits(…, 50)` 与 `searchDistribution` 各取所需。状态里的「N 条命中」必须用 `total`，不能用 `flat.length`；否则 128 条命中会显示成 50 条，与柱状图对不上。另有两个死路：空日槽位若做成可点，点了会零命中并让分布带消失，用户被困住；索引渐进增长时若 memo 不依赖 `indexed`，分布带会停在半份索引上。

3. **把柱画成类别色，或让选中态承担「数据」语义**
   所有天柱是**同一序列的不同时间点**，只用一个色相：`--chart-1-soft` 填充 + 1px `--chart-1` 顶边。绝不把日期或项目映射到 `--chart-1..6`，也绝不借 `--cat-*`；项目身份由段内名字、悬停与 aria 承担。选中才引入 `--accent`（整列 accent-soft + 1px 内描边 + 2px 顶边），零命中不染 `--warning`——零命中是事实，不是不确定信息。按项目只有一根 100% 堆叠条，是 56px 上限与 130% 字号下的唯一稳妥形态；不要改回多行横条列表。

> 其余容易漏的：浮层根 keydown 只排除 `HTMLButtonElement`，原生 select 的 ↑/↓ 会被它吞掉；柱的焦点环用 `--focus-ring-inset`，否则被带的 2px 内距裁掉；`onMouseEnter` 不要更新结果的 `activeIndex`；span chip 是 radio，不能靠「再点它」取消，取消路径必须在 title 与文档里写清；选中项目后按项目只剩一段是 filter 语义的结果，不是 bug。
