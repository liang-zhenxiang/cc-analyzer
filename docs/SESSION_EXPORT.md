# 会话数据导出（JSON / NDJSON / CSV）

给脚本用的**稳定契约**。用量总览页头部的「导出会话数据」把当前时间窗内的
每个会话导成一条结构化记录，供 `jq`、`awk`、Python 或自己的数据流水线消费。

- 不联网、不上传，文件只写到用户选定的位置。
- 不含消息原文、工具输入输出、日志路径或任何文件绝对路径。
- 只导出本机备注与标签的**文本**（`note` / `tags`），不导出会话正文。
- 不含任何可还原对话内容的东西。

## 三种格式

| 格式 | 形状 | 适合 |
| --- | --- | --- |
| **JSON** | 一个对象：`schema` / `version` / `generatedAt` / `range` / `sessions[]` | 一次读入整份数据；需要知道区间与版本 |
| **NDJSON** | 一行一个会话对象，无表头、无元数据行 | `jq` / `awk` 流式处理；大窗口不必一次读进内存 |
| **CSV** | UTF-8 BOM + 一行表头 + 一行一个会话（扁平列） | Excel / Numbers / pandas；不需要写解析器 |

JSON 与 NDJSON 的**会话对象完全相同**：NDJSON 的第 N 行就是 JSON 里
`sessions[N]`，逐字段一致。CSV 是同一批会话的扁平表——字段集合相同，
只把 `tokens` 对象与 `models` 数组按下面的规则摊平成列。

## JSON 顶层结构

```json
{
  "schema": "cc-analyzer.sessions",
  "version": 1,
  "generatedAt": "2026-12-04T09:00:00.000Z",
  "range": { "days": 30, "start": "2026-11-05", "end": "2026-12-04" },
  "customPricingModels": ["deepseek-chat"],
  "sessions": [ { } ]
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `schema` | string | 固定为 `cc-analyzer.sessions`。认不出这个值就不是本应用导出的会话数据 |
| `version` | number | 格式版本，当前为 `1` |
| `generatedAt` | string (ISO) | 导出时刻 |
| `range.days` | number | 窗口长度（自然日） |
| `range.start` / `range.end` | string (`YYYY-MM-DD`) | 窗口首末本地日历日，**含**首末两天 |
| `customPricingModels` | string[] | 本次导出里实际出现、且命中本机自定义价的模型 id；去重、排序稳定。没有自定义价时是空数组 |
| `sessions` | array | 会话对象数组，见下 |

### 自定义价的导出口径（Issue #487）

自定义模型单价（设置 →「计费窗口 → 模型定价」）**只存本机**，不随导出离开
这台机器。导出文件只在顶层列出**模型 id**：

- 只列本次导出内容里实际出现过的模型；没有自定义价时是 `[]`，字段仍然存在；
- 排序是代码单元序（与运行环境的区域设置无关），同一个输入每次得到同一个数组；
- 该字段只含模型 id，不包含任何单价或价格来源；读方若需要金额，直接用会话
  对象里的 `costUsd`（它已经按自定义价优先、内置快照其次的口径算好）；
- CSV 的表头与列序不变，也不新增列——自定义价的线索只在 JSON / NDJSON 的
  会话对象金额与这个顶层字段里。

## 会话对象（v1 冻结）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `sessionId` | string | 会话 ID |
| `project` | string | 项目目录名（basename，**不含绝对路径**） |
| `startedAt` | string (ISO) | 窗口内首条记录的时刻 |
| `endedAt` | string (ISO) | 窗口内末条记录的时刻 |
| `durationMs` | number | null | 首末记录间隔；单记录会话量不出跨度为 `null` |
| `models` | string[] | 窗口内出现过的模型，去重、按首次出现顺序 |
| `tokens` | object | `{ input, output, cacheCreation, cacheRead }` 四类计数 |
| `costUsd` | number | null | 按单价估算（本机自定义价优先，其次离线定价快照）；`null` = 无法定价（**不是 0**） |
| `pricingAsOf` | string | 定价快照日期（`YYYY-MM-DD`） |
| `messages` | number | 用户 + 助手消息数（不含 compact summary） |
| `toolCalls` | number | 工具调用总数（含内联 sidechain） |
| `source` | string | 数据来源：`"claude"` 或 `"codex"`；旧输入缺省按 `"claude"` 写出 |
| `note` | string | 本机会话备注（Issue #514）；没有备注时是空字符串 `""`。只含用户写下的文本，不含会话正文 |
| `tags` | string[] | 本机会话标签（Issue #514）；没有标签时是空数组 `[]`，顺序与保存时一致（去重、trim 后） |

`note` 与 `tags` 是 Issue #514 在会话对象末尾追加的字段：旧读方忽略它们即可，
`version` 仍为 `1`。它们只来自本机 `localStorage`（`cca-session-notes-v1`），
不随会话日志解析产生，导出物里也不带保存这些备注所用的本机文件路径。

### 窗口口径

- 窗口与页面「近 7 / 30 / 90 天」控件同口径：**本地自然日**，今天算作最后一天，
  `start` 与 `end` 都包含在内。
- 只有窗口内至少有一条记录的会话才会出现；一个会话的统计也**只计窗口内**的记录
  （跨窗口的会话会在两侧各出现一次，各自只算自己那一段）。
- 因此 `startedAt` / `endedAt` / `durationMs` 描述的是「这段窗口里的会话」，
  不是整份日志的首末时刻。

## 来源字段

`source` 说明这条会话读自哪一份本机日志：`"claude"` 来自 `~/.claude/projects`，
`"codex"` 来自 `~/.codex/sessions`。它只回答「数据从哪来」，不改变任何 token
计数；同一项目的 Claude 会话与 Codex 会话仍是两条独立记录。旧输入没有来源
信息时按 `"claude"` 写出——字段永远存在，读方不必处理缺省值。

## CSV 形状

CSV 是同一批会话的**扁平表**：一行一个会话，列序固定，`note`、`tags` 是末尾两列
（Issue #514 追加；`source` 的位置保持不动）。它没有 JSON 那样的顶层元数据行——
第一行就是表头，读了第一行当数据会错位。

| 列 | 对应 JSON 字段 | 说明 |
| --- | --- | --- |
| `sessionId` | `sessionId` | 会话 ID |
| `project` | `project` | 项目目录名（不会出现绝对路径） |
| `startedAt` / `endedAt` | 同名字段 | ISO 时刻 |
| `durationMs` | `durationMs` | 空单元格 = `null`（量不出跨度），不是 `0` |
| `models` | `models` | 多个模型用 `;` 连接，顺序与 JSON 数组一致 |
| `tokens.input` / `tokens.output` / `tokens.cacheCreation` / `tokens.cacheRead` | `tokens` 对象 | 四类计数拆成四列 |
| `costUsd` | `costUsd` | 空单元格 = 无法定价，**不是 `0`** |
| `pricingAsOf` | `pricingAsOf` | 定价快照日期 |
| `messages` | `messages` | 用户 + 助手消息数 |
| `toolCalls` | `toolCalls` | 工具调用总数 |
| `source` | `source` | `"claude"` 或 `"codex"` |
| `note` | `note` | 本机备注文本；没有备注时空单元格 |
| `tags` | `tags` | 多个标签用 `;` 连接，顺序与 JSON 数组一致；没有标签时空单元格 |

其它口径：

- 文件带 UTF-8 BOM、行尾一律 CRLF，Windows Excel 打开中文不会乱码；
- 字段按 RFC 4180 转义：含逗号、双引号或换行的值会被引号包住；
- 防公式注入（CWE-1236）：以 `=`、`+`、`@`、制表符或回车开头的字段会前置一个
  `'`，Excel / Sheets 会把它当纯文本而不是公式求值。`-` 只在后面紧跟数字、
  `.`、`(`、`=`、`+`、`-`、`@` 时同样处理（如 `-2+3`、`-.5`），因此以 `-`
  开头的项目目录名（如 `-repo-demo`）**不会**被改写——脚本读到的仍是原值；
  `note` 与 `tags` 同样经过这条防护（用户输入的备注可能以公式字符开头）；
- `null` 一律写成**空单元格**。CSV 没有 `null` 类型，空是唯一不撒谎的写法
  ——读方应把 `durationMs` / `costUsd` 的空单元格理解为「不知道」；
- 列序是契约的一部分。脚本可以按表头名取列，也可以按下标取列。

## `null` 语义

`null` 表示**不知道**，不是数值上的零。两类字段各自说明：

- `costUsd: null`：该会话里至少一个模型不在定价快照里，整会话成本无法定价。
  读方**不得**把 `null` 当成 `0`——那会把「算不出来」伪装成「没花钱」。
  完全没有 usage 记录的会话是 `costUsd: 0`，这与 `null` 是两件事。
- `durationMs: null`：窗口内只有一条记录，量不出时间跨度。它也不是 `0`。

## 兼容承诺

1. **`version` 只增不减。** 当前是 `1`。
2. **新增字段不升版本。** 读方应忽略不认识的字段；未来版本可能在会话对象或
   顶层追加字段。
3. **删除字段、重命名字段或改变字段语义才升版本。**
4. **字段名一旦发布不再改。** CSV 的列名与列序同样如此；新增列只允许追加在
   末尾（Issue #514 起末尾是 `note`、`tags`），既有列（含 `source`）的位置不得挪动。
5. **永远不把「无法定价」写成 `0`。** `costUsd: null` 与 `costUsd: 0` 是两件事。
   CSV 里无法定价写成空单元格，读方不得把空单元格当成 `0`。

实现侧的守卫：`web/src/features/usage/sessionExport.ts` 的
`SESSION_EXPORT_FIELDS_V1` 是 JSON / NDJSON 的字段顺序白名单，
`SESSION_EXPORT_CSV_COLUMNS` 是 CSV 的列顺序白名单；`sessionExport.test.ts`
逐键比对实际输出、并检查本文档覆盖了每个字段与列。加字段或列会同时触发
这两处与文档检查——兼容承诺不可能被悄悄改掉。

## 例子

统计每个项目的成本：

```bash
# NDJSON：一行一个会话，直接流式聚合
jq -s 'group_by(.project) | map({
  project: .[0].project,
  sessions: length,
  costUsd: (map(.costUsd) | add)
})' sessions.ndjson
```

注意 `costUsd` 可能是 `null`（无法定价）。上面的 `add` 会把 `null` 当 0；
若要严格区分，先过滤：

```bash
jq -s '[.[] | select(.costUsd != null)] | group_by(.project)
  | map({ project: .[0].project, costUsd: (map(.costUsd) | add) })' sessions.ndjson
```

按天统计 token：

```bash
jq -r '[.startedAt[0:10], .tokens.input, .tokens.output] | @tsv' sessions.ndjson
```

按来源统计会话数（CSV，直接读表头）：

```bash
python3 - <<'PY'
import csv
from collections import Counter

with open("sessions.csv", newline="", encoding="utf-8-sig") as f:
    rows = list(csv.DictReader(f))
print(Counter(row["source"] for row in rows))
PY
```

## 不包含什么

- 消息原文、助手回复正文、thinking；
- 工具输入 / 工具输出 / 报错正文；
- 日志文件路径、项目绝对路径、用户名目录；
- 任何能还原对话内容或本机目录结构的信息。

项目字段只有目录名；`sessionId` 是会话标识，不是路径。`note` / `tags` 只导出
用户在本机为会话写下的备注与标签文本，不包含会话正文，也不携带本地存储键
（会话文件路径）。
