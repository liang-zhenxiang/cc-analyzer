# 竞品调研 2026-12：下一轮功能候选

调研日期：2026-12-01
基线：[`2026-10-07 Round I 竞品调研`](../../.trellis/tasks/archive/2026-10/10-07-round-i-truth/research/competitors.md)
调研人：产品调研子 agent

**方法**：GitHub 公开 API（星数、release、issue 快照，均为 2026-12-01 当天）、Hacker News Algolia API（按时间过滤 2026-10-07 之后）、各仓库 raw README / docs、本机 Claude Code 2.1.310 的 JSONL 抽样、本仓库 `README.md` / `CHANGELOG.md` / 源码。

**标注约定**：
- **【确认】**：有可点开的来源 URL 或本机可复现证据。
- **【推测】**：我的判断或外推，没有直接来源。
- **【本机验证】**：在本机日志 / 源码里抽样确认的事实，不代表所有机器、所有 Claude Code 版本都成立。

**局限**：星数与 HN 分数是快照，会变；GitHub raw README 是当前版本，未必等于某条 release 当天的内容；Anthropic 定价页 2026-12-01 访问，条款可能再变；本机日志只覆盖一台机器与一个版本，JSONL 格式漂移是这类工具的结构性风险（2026-10-07 基线里 `dhorthy` 的 HN 评论已经指出过这一点）。

---

## 1. 我们现在的样子

**一句话**：v0.51 是一个**只读、只分析 Claude Code 本地日志、把一次会话和一个计费窗口讲透的桌面分析器**；强在“每个数字带来源、宁可说数据不足”的可信度，以及成本账本、上下文取证、会话重放、工作流体检这几条别人没做深的线；明显没做的是**多工具、官方限额读数、按分支 / PR / 每次请求固定开销的归因，以及任何主动干预**。

### 强在哪

- 会话级深度：成本账本（四类 token 分开计价）、上下文取证（压缩边界、丢了多少消息）、会话重放、Bleed 分档、时长树。见 `README.md` Features 段与 `CHANGELOG.md` 0.4x。
- 口径纪律：来源徽章、定价快照日期、“估算不是账单”页脚、样本不足不外推。这是 2026-10-07 基线里就识别出的差异化资产，这两个月没有被稀释。
- 本地优先：无账号、无遥测、无网络请求；归档包用口令加密，导入只写应用自己的目录。

### 明显没做

- **只支持 Claude Code**。ccusage 已经 20 个数据源，CodeBurn 宣称 42 个（见 §2.2、§2.3）。
- **没有官方限额读数**。5 小时 / 周窗口全部是“读日志 + 社区估算 + 用户自设预算”；竞品已经能从 statusline 或 OAuth 拿到官方百分比（见 §2.4、§2.6）。
- **没有分支 / PR 归因**。现在只到“项目 → 会话 → 模型”，没有“这个功能 / 这个 PR 花了多少”。
- **没有“每次请求固定携带多少”的视角**。工具普查只数调用次数，不回答“你没输入任何字之前，每次请求已经背了多少 token”。
- **没有任何主动提醒或干预**。晨报里有“预算将穿”，托盘有 `!`，但不会在你写代码时提醒，更不会拦。

### 决定成本估算的代码事实

| 事实 | 位置 | 对候选的影响 |
| --- | --- | --- |
| 计划预设仍是 `pro / max5 / max20`，`PLAN_LIMITS_AS_OF = "2026-10"` | `web/src/features/usage/planLimits.ts` | 2026-11 的平台变化没有反映，Ultra 不存在（候选 1） |
| 周窗口是滚动 7×24h，重置时刻明确“不可知” | `web/src/features/usage/weeklyWindow.ts` | 官方周窗口 / 重置日没有建模（候选 1、4） |
| 另有“自然周（周一起）”预算跑道 | `web/src/features/usage/budgetRunway.ts` | 周预测已有，不要再造一个（候选 2 的边界） |
| 解析器只保留**会话级**第一个 `gitBranch` | `web/src/features/sessions/parseJsonl.ts` | 按轮的分支切片要改解析粒度（候选 3） |
| `pr-link`、`api-request`、`api-request-shape` 目前不在 `SKIPPED_EVENT_TYPES`，会进“未知类型”桶 | `web/src/features/sessions/parseJsonl.ts` | 新版本 Claude Code 的解析覆盖率徽章可能被这些记录撑大；实现候选 2/3 会顺带修掉 |
| 有托盘读数，没有系统通知 | `src-tauri/src/tray.rs`、`src-tauri/capabilities/default.json` | 阈值通知需要新增 notification capability（候选 5） |
| 导出有 HTML / CSV / PNG / Markdown，没有稳定 JSON | `README.md` Features 段 | 机器可读导出的缺口（候选 8） |

---

## 2. 竞品这两个月的变化

### 2.1 星数快照（2026-10-07 → 2026-12-01）

| 项目 | 2026-10-07 | 2026-12-01 | 变化 | 最近推送 | 最近发布 | 形态 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| [ccusage/ccusage](https://github.com/ccusage/ccusage) | 18,897 | 19,684 | +787 | 2026-12-01 | v20.1.2（2026-11-25） | CLI |
| [getagentseal/codeburn](https://github.com/getagentseal/codeburn) | 11,344 | 11,961 | +617 | 2026-12-01 | v0.9.28（2026-11-08） | CLI / TUI / 菜单栏 / 桌面 |
| [winfunc/opcode](https://github.com/winfunc/opcode) | 22,419 | 22,479 | +60 | 2026-11-06 | v0.2.0（2025-08-31） | Tauri 桌面 GUI |
| [sirmalloc/ccstatusline](https://github.com/sirmalloc/ccstatusline) | 13,202 | 13,718 | +516 | 2026-11-30 | v2.2.34（2026-11-06） | Claude Code statusline |
| [Maciek-roboblog/Claude-Code-Usage-Monitor](https://github.com/Maciek-roboblog/Claude-Code-Usage-Monitor) | 8,733 | 8,822 | +89 | 2026-07-05 | v4.0.0（2026-06） | Python Rich TUI |
| [Iamshankhadeep/ccseva](https://github.com/Iamshankhadeep/ccseva) | 806 | 807 | +1 | 2026-08-03 | — | macOS 菜单栏 |

**【确认】** 数据来自 GitHub API 当天快照。
**【推测】** 两个信号比绝对星数更重要：
1. **老一代在停更**：CCUM 最后推送 2026-07-05，CCSeva 2026-08-03；它们代表的“5 小时表盘 + 计划预设”这一代已经不再迭代。
2. **新一代在加速**：ccusage 与 codeburn 仍在高频发版，ccstatusline 两个月 +516；增量几乎都来自“多数据源 / 官方限额 / 主动省钱”，不是“再画一张图”。

### 2.2 ccusage：从 Claude Code CLI 变成 20 源聚合器

**【确认】** 当前 README 的 Supported Sources 表列了 20 个来源：Claude Code、Codex、OpenCode、Amp、Droid、Codebuff、Cline、Hermes Agent、pi-agent、Goose、OpenClaw、Kilo、Kimi、Qwen、GitHub Copilot CLI、Gemini CLI、Antigravity、Grok Build CLI、ZCode、DeepSeek Harness。来源：<https://github.com/ccusage/ccusage>（README，2026-12-01 访问）。

**【确认】** 这两个月的新增能力：
- v20.1.0（2026-11-23）新增 Codex 原生 statusline provider、DeepSeek Harness、Junie 适配器，并开始“Measure active installations and publish aggregate usage”。来源：<https://github.com/ccusage/ccusage/releases/tag/v20.1.0>。
- v20.1.2（2026-11-25）把聚合仪表盘服务端渲染，展示平台与版本占比。来源：<https://github.com/ccusage/ccusage/releases/tag/v20.1.2>。
- v20.0.49（2026-11-10）新增 Cline 适配器、1h cache write 的 JSON 模型明细。来源：<https://github.com/ccusage/ccusage/releases/tag/v20.0.49>。
- 统一报告：`ccusage daily --all`、`--by-agent`、`--sections`；Claude 侧 `--instances` / `--project`；`--json`、`--offline`、`--compact`。来源：README。

**【确认】** ccusage 现在有遥测：官方 release 每天最多一次使用 ping（版本、OS、CPU 架构、第一个命令名、随机安装 ID），不发送日志内容，可用 `ccusage telemetry disable` 或 `DO_NOT_TRACK=1` 关闭；聚合仪表盘公开。来源：README 的 Telemetry 段。

**含义**：ccusage 选择了“数据源越多越好”的路，甚至开始做匿名聚合。它和我们不是同一个形态，但它把“用户同时用多个工具”这件事变成了默认前提。

### 2.3 CodeBurn：从“看账单”变成“改设置、拦循环、读官方限额”

**【确认】** 当前 README 的定位是 “See where your AI spend goes”，宣称 42 个集成（2026-10-07 基线写的是 37 个）。来源：<https://github.com/getagentseal/codeburn>。

**【确认】** “task” 维度的定义是：**“Task means what the agent was doing, such as coding, debugging or planning, worked out from the session itself.”** 也就是从会话内容推断的活动类别，不是用户手动打标签。来源：README “Sixty seconds” 段。

**【确认】** 这两个月新增的、对我们有参考价值的东西：
- **按 git 分支归因**：“The branch view adds up every session you ran while you were on that branch, so you get the cost of a feature.” 来源：README “Understand it” 段。
- **按 PR 归因**：“The Pull requests page matches spend against the pull requests your sessions recorded, so you can see which spend shipped.”；并且明确“CodeBurn never calls GitHub and never checks whether the PR merged”，没有 PR 的花费会被标出来而不是藏起来。来源：README 与 <https://github.com/getagentseal/codeburn/blob/main/docs/yield.md>。
- **Yield（花出去的钱有没有交付）**：`codeburn yield` 用时间窗口把会话与 git commit 关联，分成 productive / reverted / abandoned / ambiguous，并公开 `methodology: "timestamp-window"`。来源：`docs/yield.md`。
- **Optimize（设置层面的省钱）**：读最近 30 天会话与 `~/.claude/` 配置，找“每轮重复读的文件”“装了但从不调用的 MCP server”“长到每轮都跟着走的 CLAUDE.md”，给出 grade、修法和预计节省；`--apply` 可以改配置，`act undo --last` 可以撤回。来源：README “Fix it” 段。
- **Guard（运行时拦截）**：hooks 在会话超过 $5 时警告、$15 时停止，并拦重复工具调用与反复失败的命令。来源：README “Stay ahead” 段。
- **quota（官方限额）**：`codeburn quota` 用工具本机已保存的凭据向 provider 查询 5 小时与周窗口的已用百分比和重置时间。来源：README “Stay ahead” 与 “Plans and quota”。
- **costBasis（成本口径）**：v0.9.28（2026-11-08）给每次调用标注 `recorded` / `calculated` / `estimated` / `included`（订阅内按 $0 边际成本）/ `unpriced`，会话、天、菜单栏都带各口径占比。来源：<https://github.com/getagentseal/codeburn/releases/tag/v0.9.28>。
- **菜单栏预测与提醒**：用最近 1 小时（短窗口）/ 6 小时（长窗口）的节奏预测额度何时用完，80% 阈值可改 70/90，同一周期只再提醒一次。来源：同一 release。
- **本地 MCP server**：`codeburn mcp` 暴露 `get_usage` 与 `get_savings` 两个工具，agent 可以在对话里问“我这周 token 花哪了”。来源：README “Use it from inside Claude Code”。
- **局域网配对**：`codeburn share --pair` / `codeburn devices` 可以把同局域网多台机器的总量合并。来源：README FAQ。

**【确认】** CodeBurn 的遥测从 0.9.28 起**默认开启**（所有地区），发送的是分桶后的模型 / 工具 / skill / MCP 名称与计数，不发送 prompt、代码、文件内容、文件或目录名、项目名、分支名。来源：同一 release 的 Telemetry 段。

**【确认】** 它的 Optimize 已经有准确性事故：issue #1887（2026-11-05，仍开着）报告 `unused-skills` 把用户用 `/name` 跑过的 skill 标成“从未使用”，而 `--apply` 会把它归档。来源：<https://github.com/getagentseal/codeburn/issues/1887>。

**含义**：CodeBurn 的方向已经不是“报告”，而是“**测量 → 归因 → 改配置 → 拦运行时**”。这条路的商业想象力更大，但它必须读凭据、发遥测、改用户配置、装 hooks；这恰好是我们不该跟的部分。**它的归因设计（分支 / PR / costBasis）可以学，干预手段不该学。**

### 2.4 ccstatusline：statusline 变成配额、缓存、PR 的仪表盘

**【确认】** v2.2.34（2026-11-06）新增：Weekly Limit Timer、Weekly Fable Limit Timer、prompt cache miss widgets、速度窗口可到 1 小时；v2.2.33（2026-10-30）新增 Spend Limit Usage / Spend Limit Amount。来源：<https://github.com/sirmalloc/ccstatusline/releases>。

**【确认】** 当前 widget 文档里已经有一整套限额读数：Block Usage / Weekly Usage / **Weekly Sonnet Usage / Weekly Opus Usage / Weekly Fable Usage**、Extra Usage 系列（月度过量、今日过量、每日预算）、Block Timer / Block Reset Timer / Weekly Reset Timer、Block Forecast / Block Limit Timer、Weekly Limit Timer / Weekly Fable Limit Timer。来源：<https://github.com/sirmalloc/ccstatusline/blob/main/docs/USAGE.md>。

**【确认】** 它的数据来源有两条：
1. Claude Code 每次 API 响应都会带 5 小时与周百分比，statusline payload 里就有；
2. 超过 3 分钟的旧读数会通过本机保存的 OAuth 凭据访问 usage API 刷新。来源：同一文档 “Usage Credentials and Cache” 段。

**【确认】** 还有 Cache Timer / Cache Misses / Last Cache Miss / Cache Miss Tokens / Cache If Cold / Compaction Counter / Context % / Git PR / Git CI Status 等 widget。来源：同一文档。

**【确认】** 用户仍在要“已启用 MCP 列表”：issue #114，open，9 个 reaction。来源：<https://github.com/sirmalloc/ccstatusline/issues/114>。

**含义**：在终端生态里，**官方百分比 + 按模型周配额 + 预测/重置计时 + 缓存诊断**已经是标配。我们只有 5 小时 + 滚动 7 天，且都没有官方读数。

### 2.5 opcode：22k 星的真相是“GUI 指挥台”，不是分析器

**【确认】** 当前 README 的能力：项目管理与会话恢复、自定义 CC Agents、Usage Analytics Dashboard、MCP Server 管理、Timeline & Checkpoints（会话版本、分支、diff）、CLAUDE.md 编辑器。来源：<https://github.com/winfunc/opcode>。

**【确认】** 星数 22,479，但 2026-10-01 以来只有 18 个 commit，最近 release 仍是 v0.2.0（2025-08-31）。来源：GitHub API 2026-12-01。

**【推测】** 它到 22k 不是因为分析做得好，而是因为它在 2025 年 8 月抢到了“Claude Code 的图形指挥台”这个位置：会话管理、agent 创建、MCP 管理、checkpoint、CLAUDE.md 编辑，都是**控制**而不是**复盘**。它的用户要的是“替我操作”，不是“告诉我钱花哪了”。

**含义**：桌面 GUI 这条路能做大，但 opcode 的 scope 与我们的只读定位相反。它的头部需求（远程 SSH、Windows、多 agent）在 2026-10-07 基线里已经记录过，仍然不该跟。

### 2.6 老一代退潮：CCUM / CCSeva 停更

**【确认】** CCUM v4.0.0（2026-06）已经做了：`--statusline` 捕获 Claude Code 官方 `rate_limits`；官方周百分比只在有官方数据时显示；reset-aware pace；机器可读 state / export；可选本地 usage warehouse。来源：<https://github.com/Maciek-roboblog/Claude-Code-Usage-Monitor>；issue #167 于 2026-06-27 以“completed by #221 for the v4.0.0 Usage-Ops release”关闭：<https://github.com/Maciek-roboblog/Claude-Code-Usage-Monitor/issues/167>。

**【确认】** 但仓库最后推送是 2026-07-05；CCSeva 最后推送 2026-08-03。

**含义**：**“官方读数优先、估算兜底”已经是上一代工具就验证过的设计**，不是新发明。我们还没有。而且这两个项目停更，说明“只做 5 小时表盘”已经不足以维持一个项目。

### 2.7 新入场者：从“报告”转向“保护 / 瘦身 / 减少”

这两个月 HN 上出现了一批小工具，星数不大，但方向很集中：

| 工具 | 时间 / 热度 | 做什么 | 来源 |
| --- | --- | --- | --- |
| agent-usage-guard | HN 2026-10-22，28 分 / 12 评；仓库 103 星 | Claude Code hook：提交前检查缓存是否过期、上下文是否过大，建议“先 compact 再发”；80% 时阻止子 agent 扇出；有 burn rule（10 分钟烧掉 20 个百分点的 5h 窗口就警告） | <https://news.ycombinator.com/item?id=50198936>、<https://github.com/rbartoli/agent-usage-guard> |
| Deadweight | HN 2026-11-19；仓库 18 星 | 从会话历史测量“每次请求固定携带多少 token”，拆到 plugin / skill / MCP / hook，指出从未使用的部分，`fix` 可撤销地禁用 | <https://news.ycombinator.com/item?id=50557774>、<https://github.com/msertdev/deadweight> |
| Fewer | HN 2026-11-30，10 分；仓库 11 星 | 宣称同样答案下少用 86% token | <https://news.ycombinator.com/item?id=50701867>、<https://github.com/hazemdawahi/fewer> |
| Faros Desktop | HN 2026-11-17，4 分 | 本地看 AI traces，并用 “Power Ups” 做上下文优化与自动降级模型 | <https://news.ycombinator.com/item?id=50535157> |
| Peras | HN 2026-10-21 | 在烧掉周限额前暂停 Claude Code / Codex | <https://news.ycombinator.com/item?id=50180215> |
| Nekot | HN 2026-10-28 | iPhone 应用，在限额撞上之前提醒 | <https://news.ycombinator.com/item?id=50274834> |
| AI Usage Menu | HN 2026-11-24；仓库 4 星 | Claude Code + Codex 的 macOS 菜单栏限额 | <https://news.ycombinator.com/item?id=50631176>、<https://github.com/navbuildz/ai-usage-menu> |
| Agent Archive | HN 2026-10-20；仓库 13 星 | 把 Claude Code / Codex / Cursor 会话归档到自己的 S3/R2 | <https://news.ycombinator.com/item?id=50168300> |
| Clawdline | HN 2026-10-31 | 跨电脑管理 Claude Code / Codex 会话 | <https://news.ycombinator.com/item?id=50317919> |
| Agent Trace | HN 2026-11-03；仓库 2 星 | 本地 Codex / Claude Code 会话查看器，让 agent 查询历史 | <https://news.ycombinator.com/item?id=50353110> |
| Token Accounting Statement | HN 2026-11-25；仓库 6 星 | 银行流水式的 token 记账 | <https://news.ycombinator.com/item?id=50646399> |

**【推测】** 这批工具的共同点不是“再做一个 dashboard”，而是**替用户少烧一点**：拦、删、压、降级、提醒。说明用户对“知道花了多少”已经部分满足，痛点在“知道之后怎么办”。

### 2.8 平台规则变了：Ultra 取消 5 小时限制、Fable 单独占周限额一半、Codex 合并

这是本轮调研最重要的变化，直接影响我们首屏的正确性。

**【确认】** Anthropic 定价页（2026-12-01 访问，<https://www.anthropic.com/pricing>）当前写着：
- **Max（$100/月）**：“5x Pro usage every 5 hours and every week”；“Fable included, up to half your weekly limit”。
- **Ultra（$200/月）**：“Everything in Max, plus: **No 5-hour limit** ‡”；“**10x Pro usage every week**”；“Fable included, up to half your weekly limit”；“$200 a month in API credits”。
- 脚注 ‡：“**No 5-hour limit for verified accounts.**”
- FAQ：“Most accounts have a limit that resets on a rolling five-hour session window, and paid plans add weekly limits on top.”

**【确认】** HN 讨论 [ChatGPT and Codex usage limits merging](https://news.ycombinator.com/item?id=50320588)（2026-10-31，236 分 / 626 评）里，评论确认 “Claude Max 20x is becoming Ultra and the weekly limits aren’t changing”，并讨论 Ultra 取消 5 小时限制后周限额成为主约束。该讨论的标题与链接也指向 OpenAI 把 ChatGPT 与 Codex 的额度合并。

**【确认】** 另一个 HN 提问 [Does anybody also miss the status for the 5h-limit in Claude?](https://news.ycombinator.com/item?id=50314506)（2026-10-31）的评论说：Ultra 对 verified 账号没有 5 小时限制，周限额与单独的 Fable cap 仍然适用。

**【确认】** 我们的 `README.md` 开头仍写着 “Claude subscription plans meter usage in rolling five-hour windows”，`planLimits.ts` 的预设仍是 `max20`，`PLAN_LIMITS_AS_OF = "2026-10"`。**这两个说法对 Ultra 用户已经不成立。**

**含义**：
1. “5 小时表盘”不再是所有付费用户的中心；对 Ultra，**周窗口 + Fable 占比**才是。
2. **模型不只是成本维度，也是配额维度**：Fable 最多占周限额的一半，这是一个可以从本地日志复算的**比例**（不需要知道绝对周限额）。
3. 【推测】用户同时使用 Claude 与 Codex 的比例在上升；单工具看板会漏掉一半现实。多源竞品的增长与 HN 上“我同时付 Claude、Grok、Gemini”的评论都指向这一点，但没有权威比例数据。

### 2.9 HN 上这两个月的真实抱怨

| 主题 | 证据 | 对我们的含义 |
| --- | --- | --- |
| 用量异常 / 账单看不懂 | [Why your Claude Code usage can charge you 2x up to 10x normal](https://news.ycombinator.com/item?id=50530028)（2026-11-17） | 需要“这次会话为什么特别贵”的解释，而不是又一个总数 |
| 多订阅并用 | [Ask HN: Does codex, Claude $20 subscription just seem unworkable now?](https://news.ycombinator.com/item?id=50455690)（2026-11-11）评论：“I pay for Claude, Grok and Gemini, because one subscription alone can’t keep up with my usage.” | 多数据源是真实需求，不是竞品内卷 |
| 设置本身在漏钱 | [Deadweight](https://news.ycombinator.com/item?id=50557774)（2026-11-19）；CodeBurn Optimize | “每轮固定开销”是独立于会话分析的一层 |
| 缓存过期 / compact 时机 | [agent-usage-guard 讨论](https://news.ycombinator.com/item?id=50198936)（2026-10-22）：“a hook to do some checks for me and prompt me before submitting when cache had expired and content is too big, so that it can suggest me to ‘compact then send’” | 缓存与 compact 的经济学是用户主动在想的 |
| 额度来得莫名其妙 | 2026-10-07 基线 §3.1（issue #16157 👍695、#41930 👍97）仍然成立；本轮没有看到缓解 | 我们的“可验证的本地读数”仍然是核心价值 |
| 代理在等待 | [My AI coding agents spend most of their time waiting](https://news.ycombinator.com/item?id=50614258)（2026-11-23，4 分） | 样本小，暂不作为需求依据 |

---

## 3. 10 个需求候选

成本口径：**低** = 复用已有原语 + 一个模块；**中** = 新解析 / 聚合 + 新 UI + 测试；**高** = 新数据源 / 新运行时 / 打包或权限变更。
价值口径：优先看“能不能给用户一个换不掉我们的理由”，再看覆盖面。

---

### 候选 1：计划档案 2026-11（Ultra / 5 小时取消 / Fable 50% 周上限）

**一句话**：把计划预设从 `Pro / Max 5× / Max 20×` 改成 `Pro / Max / Ultra`；Ultra 下不再显示 5 小时百分比，改为突出周窗口与 **Fable 占周用量的比例**，并把“Fable 官方上限是周限额的一半”做成一条可复算的读数。

**依据**
- 【确认】Anthropic 定价页：Max 是 “5x Pro usage every 5 hours and every week”；Ultra 是 “No 5-hour limit for verified accounts”、“10x Pro usage every week”、“Fable included, up to half your weekly limit”。<https://www.anthropic.com/pricing>（2026-12-01）。
- 【确认】定价页是主证据；HN 50320588（2026-10-31，236 分）与 HN 50314506（2026-10-31）的评论进一步确认 Max 20x 改名 Ultra、周限额不变、5 小时限制对 verified 取消。
- 【确认】ccstatusline v2.2.34（2026-11-06）专门加了 Weekly Fable Limit Timer，并已有 Weekly Sonnet / Opus / Fable Usage。<https://github.com/sirmalloc/ccstatusline/releases>、<https://github.com/sirmalloc/ccstatusline/blob/main/docs/USAGE.md>。
- 【本机验证】我们的 `planLimits.ts` 仍是 `max20` + “约 22 万 / 窗口”，`PLAN_LIMITS_AS_OF = "2026-10"`；README 开头仍说订阅按 5 小时窗口计量。

**我们已有吗**：部分。5 小时 + 滚动 7 天 + 计划预设 + 用户自设周预算都有（`CHANGELOG.md` 0.4x、`planLimits.ts`、`weeklyWindow.ts`），但没有 Ultra，没有 per-model 配额，且 5 小时前提对 Ultra 不成立。这是**改进**，不是重复。

**价值**：补齐短板（准确性 / 相关性）。对 Ultra 用户，首屏的 5 小时卡是无效信息；对 Max 用户，Fable 占比是新的、官方支持的约束。

**成本**：中。改动集中在 `planLimits.ts` 的预设与 `BillingWindowCard` / `weeklyWindow` 的条件渲染；Fable 占比从现有 `model` 字段聚合即可；需要新增测试与截图门禁。**不需要新数据源。**

**与红线**：无冲突。纯本地、无遥测、无新权限。所有百分比仍走“预设是社区估算 / 官方比例只在有官方数据时显示”的既有纪律。

**风险 / 待验证**：
- “verified accounts” 的具体判定与地区差异，定价页没有展开；UI 要允许用户手动选“我有没有 5h 限制”，不要替他判断。
- 计划名称可能再变；预设必须始终可自定义。
- Fable 占比的分母：没有周预算时只能显示“Fable 占本周总用量 X%”，不能显示“占周限额的 X%”；设了预算才能算后者。这个区别要写在界面上。

---

### 候选 2：每次请求的固定开销审计（setup tax）

**一句话**：从日志里的 `api-request-shape`（system + tools）与首个请求的 `usage` 出发，显示“**你没输入任何字之前，每次请求已经携带 X token**”，并按来源拆分（Claude Code 自带 / 指令（CLAUDE.md 等）/ 工具定义 / skills / MCP / hooks），再和工具普查的“实际调用次数”对照，指出“装了但没用”的部分。

**依据**
- 【确认】Deadweight（HN 2026-11-19；仓库 18 星）：README 第一句就是 “Every plugin, skill, MCP server and hook you install adds text to *every single request* Claude Code sends, before you type a word.” 示例输出：每次请求 61.2k token，其中 ~19.4k 来自设置、~41.8k 来自 Claude Code 本身；198/214 个 skill 30 天未使用。<https://github.com/msertdev/deadweight>、<https://news.ycombinator.com/item?id=50557774>。
- 【确认】CodeBurn Optimize：找“每轮重复读的文件”“装了但从不调用的 MCP server”“长到每轮都跟着走的 CLAUDE.md”，并给预计节省。<https://github.com/getagentseal/codeburn>。
- 【确认】Faros Desktop（HN 2026-11-17）把“上下文优化 / 自动降级模型”做成 Power Ups 卖点。<https://news.ycombinator.com/item?id=50535157>。
- 【确认】ccstatusline issue #114（open，9 reactions）仍在要“已启用 MCP 列表”。<https://github.com/sirmalloc/ccstatusline/issues/114>。
- 【本机验证】Claude Code 2.1.310 的 JSONL 里有 `api-request-shape` 记录：`shape.system`（2 个 block，约 6KB）与 `shape.tools`（抽样 38 个工具，约 90KB JSON）；首个 assistant 的 `usage` 是实测值。我们的解析器目前不认这个类型，会把它计入“未知”。

**我们已有吗**：部分。工具 / skill / MCP 的**调用次数**普查已有（0.18 的“工具与 skill”面板）；工作流体检（0.47）看使用习惯；但没有“每次请求固定携带多少”与“安装 vs 使用”的对照。**新增。**

**价值**：差异化 + 获客。它回答的是用户最直觉的抱怨——“我还没开始写，额度怎么就在掉”；而且它与现有工具普查天然合流，不是另起一套。

**成本**：中。解析 `api-request-shape`（当前会进 unknown 桶）、文本长度到 token 的估算（明确标“估算”）、按来源分组的 UI、测试。v1 只读日志，**不需要新权限**；若要归因到具体 plugin / skill，需要读 `~/.claude` 配置（`settings.json`、skills 目录、`.mcp.json`），那是 v2，新增路径要单独评估。

**与红线**：无冲突，但有**数据展示边界**：`shape` 里可能包含 CLAUDE.md 与系统提示原文，**只统计尺寸、不展示原文、不进搜索索引、不导出**。这不是红线冲突，是必须写进设计的约束。

**风险 / 待验证**：
- `api-request-shape` 是否在所有版本、所有配置下都有 `system` + `tools`；没有 skills / MCP 的机器上拆分项会为空。
- 文本长度到 token 的比例因模型而异；必须用“首个请求的实测 usage”做锚，其余标估算。
- skill listing / MCP 指令 / hook 注入是否都在 `shape.system` 里，还是另有记录类型；Deadweight 说它读的是“startup 加载的内容”，要先对照真实日志。

---

### 候选 3：分支与 PR 成本归因

**一句话**：在“项目 → 会话 → 模型”之外，增加“**分支 → PR**”两个维度：每个分支的成本 / 会话数 / 活跃窗口，每个 PR 的会话成本与占比；没有分支或没有 PR 的部分明确标注，不藏。

**依据**
- 【确认】CodeBurn README：“The branch view adds up every session you ran while you were on that branch, so you get the cost of a feature.”；“The Pull requests page matches spend against the pull requests your sessions recorded, so you can see which spend shipped.”；并且明确不调 GitHub、不判断是否合并。<https://github.com/getagentseal/codeburn>。
- 【确认】CodeBurn `docs/yield.md`：用时间窗口把会话与 git commit 关联，分 productive / reverted / abandoned / ambiguous，并公开 `methodology: "timestamp-window"`。<https://github.com/getagentseal/codeburn/blob/main/docs/yield.md>。
- 【确认】ccstatusline 有 Git PR / Git CI Status widget，说明“分支 / PR”在终端生态里也是常用上下文。<https://github.com/sirmalloc/ccstatusline/blob/main/docs/USAGE.md>。
- 【本机验证】Claude Code 2.1.310 的 JSONL 在 message 记录上带 `gitBranch`（按轮），并且有独立的 `pr-link` 记录：`sessionId`、`prNumber`、`prUrl`、`prRepository`、`timestamp`。我们的解析器只保留会话级第一个 `gitBranch`，并且完全忽略 `pr-link`。

**我们已有吗**：部分。项目 / 模型 / 会话归因已有（用量总览、成本树图、成本账本），但没有分支 / PR。**新维度。**

**价值**：差异化。它把“这个月花了多少钱”变成“这个功能 / 这个 PR 花了多少钱”，是 CodeBurn 用 12k 星验证过的叙事；对维护者和团队都更有决策价值。

**成本**：中低。解析器保留 per-record `gitBranch` + `pr-link`；聚合与 UI；测试。**不需要网络**。v1 不做“是否合并 / 是否 productive”（那要读本地 git 或调 GitHub），明确写“PR 已记录，不判断是否合并”。

**与红线**：无冲突。不调 GitHub API；PR URL 只展示 / 复制，不自动打开；不上传。若未来做 Yield 式的本地 git 关联，只读 `.git`，但要新增 scope，建议另开一轮。

**风险 / 待验证**：
- `gitBranch` 的覆盖率：有的记录是 `HEAD`（detached），有的工具 / 子 agent 可能不带；要像 CodeBurn 那样把“命名分支 / 未记录分支 / 无分支”三块分开算。
- 一个会话可能切多个分支；按轮切片，不要整段归给最后一个分支。
- 一个会话可能关联多个 PR；按 CodeBurn 的做法，份额分摊而不是独占，并标出“未关联 PR”的花费。
- `pr-link` 的覆盖率取决于用户是否用 `gh pr create` 或被 Claude Code 记录；不能假设每个会话都有。

---

### 候选 4：官方限额读数接入（statusline 捕获）

**一句话**：提供一个可选的本地 statusline 捕获器，把 Claude Code 状态栏 payload 里的 `rate_limits`（5 小时 / 周 / 按模型 / 重置时间）写入本地文件；GUI 读取后把“官方百分比”与“本地估算”分开标注，没有官方数据时保持现有估算。

**依据**
- 【确认】CCUM v4.0.0 README：“`--statusline` captures Claude Code's official `rate_limits`; stale or expired captures fall back to labeled local estimates.”；“Official Weekly: Seven-day percentages render only from official statusline data.”；issue #167 于 2026-06-27 以 v4.0.0 完成关闭。<https://github.com/Maciek-roboblog/Claude-Code-Usage-Monitor>、<https://github.com/Maciek-roboblog/Claude-Code-Usage-Monitor/issues/167>。
- 【确认】ccstatusline 文档：“Claude Code sends the 5-hour and weekly percents with each of a session's API responses, and the usage widgets show those.”；并有 Weekly Fable / Sonnet / Opus、Reset Timer、Block Forecast 等 widget。<https://github.com/sirmalloc/ccstatusline/blob/main/docs/USAGE.md>。
- 【确认】CodeBurn `codeburn quota` 用本机已保存凭据查官方 5 小时 / 周窗口。<https://github.com/getagentseal/codeburn>。我们**不**走 OAuth，但这条证据说明“官方读数”是用户要的。
- 【确认】HN 50314506（2026-10-31）标题就是“有人也怀念 Claude 的 5 小时限额状态吗”。

**我们已有吗**：部分。5 小时 / 周估算、菜单栏读数、预算跑道都有；没有官方 `rate_limits`。**新集成。**

**价值**：补齐短板（准确性是竞品被投诉最多的一条；2026-10-07 基线 §3.2）+ 差异化（不读 OAuth、不联网，官方数据本地落地）。对 Ultra 用户，这是在不读 OAuth 的前提下显示官方周百分比的唯一路。

**成本**：中高。需要 statusline 命令的安装 / 文档、跨平台路径、每次重绘都要快速退出的 CLI 模式、原子写文件、应用更新后路径变化、真机验证。若复用现有 Tauri 二进制，要在 `main` 里短路 CLI 模式，避免拉起 GUI。**打包与钩子属于“只在发布时才会炸”的类别**（见 `AGENTS.md`）。

**与红线**：数据不出本机（payload 写本地文件）；无遥测；不读 OAuth 凭据；但会新增“读一个本地文件”的路径，且需要用户手动改 `~/.claude/settings.json`。建议**只给可复制的命令，不自动改设置**，并写清同意与回滚。不是红线冲突，但要单独做安全评审。

**风险 / 待验证**：
- statusline payload 的 `rate_limits` 字段在 Pro / Max / Ultra、macOS / Windows 上是否一致；`weekly_scoped` 的 per-model 结构是否稳定。
- 现有二进制作为 statusline 命令的启动耗时；必须在不初始化 Tauri 的情况下退出。
- 应用更新后路径变化（macOS `.app/Contents/MacOS/`、Windows 安装目录）；用户可能需要重设。
- payload 可能含会话 / 模型信息；只落 `rate_limits` 所需字段，不要整包保存。

---

### 候选 5：限额阈值通知（70 / 80 / 90 可调）

**一句话**：当 5 小时 / 周 / 模型分层用量越过用户设定的阈值（默认 80%，可选 70 / 90），发一条本机系统通知，并在托盘图标上持续标记；同一窗口只提醒一次，避免打扰。

**依据**
- 【确认】CodeBurn v0.9.28（2026-11-08）：“the 80% alert threshold is now a picker with 70, 80 and 90”；菜单栏预测额度何时用完，同一周期只再提醒一次。<https://github.com/getagentseal/codeburn/releases/tag/v0.9.28>。
- 【确认】Nekot（HN 2026-10-28）：“warns you before Claude Code limits hit”。<https://news.ycombinator.com/item?id=50274834>。
- 【确认】Peras（HN 2026-10-21）：“Pause Claude Code and Codex before they burn your weekly limit”。<https://news.ycombinator.com/item?id=50180215>。
- 【确认】agent-usage-guard（HN 2026-10-22，28 分 / 12 评）用 hook 在提交前警告。<https://news.ycombinator.com/item?id=50198936>。
- 【确认】CCUM 的 forecasting / 告警是上一代工具的核心卖点（2026-10-07 基线 §2.1）。

**我们已有吗**：部分。晨报里有“预算将穿”，托盘有 `!`，5 小时触达预测已有；但没有主动通知。**改进。**

**价值**：留存。应用从“你打开才说话”变成“到点提醒”，这是桌面常驻工具的自然下一步。

**成本**：低中。阈值与窗口逻辑已有；需要 Tauri notification 插件 + capability（**新增权限**）、每窗口去重、设置 UI、macOS / Windows 真机验证。

**与红线**：数据不出本机、无遥测；但**“零新增权限”会被打破**（notification capability）。两个选择：
1. v1 只做应用内提醒（托盘气泡 / 页面横幅），不新增权限；
2. 接受 notification 权限，在 PR 里写明理由与回滚。
我倾向前者先做，后者看用户反馈。

**风险 / 待验证**：
- 应用未运行 / 被系统挂起时无法提醒；菜单栏常驻是前提。
- macOS 通知权限、Windows 焦点助手 / 勿扰模式会吞通知。
- 同一窗口跨小时多次越过阈值，去重键要按窗口 ID 而不是按天。

---

### 候选 6：Codex 本地日志接入（多数据源第一步）

**一句话**：先接 Codex CLI 的本地会话日志（`~/.codex/sessions`），把 Codex 的 token / 成本纳入用量总览、日历与项目归因，并在 UI 上明确区分来源；不做网络、不做账号。

**依据**
- 【确认】ccusage 当前支持 20 个来源，包括 Codex、OpenCode、Copilot、Amp、Cline、Gemini CLI、Antigravity、Grok 等；v20.1.0（2026-11-23）新增 Codex 原生 statusline provider。<https://github.com/ccusage/ccusage>、<https://github.com/ccusage/ccusage/releases/tag/v20.1.0>。
- 【确认】CodeBurn 宣称 42 个集成，覆盖 Claude Code、Codex、Cursor 等。<https://github.com/getagentseal/codeburn>。
- 【确认】HN 50320588（2026-10-31，236 分）OpenAI 合并 ChatGPT 与 Codex 额度；HN 50455690（2026-11-11）评论“I pay for Claude, Grok and Gemini, because one subscription alone can't keep up with my usage.”
- 【推测】用户同时用 Claude Code 与 Codex 的比例在上升；只做 Claude Code 会把“总量”讲错。

**我们已有吗**：没有。README 明确是 Claude Code session logs。

**价值**：获客 + 留存。多工具是当前竞品的默认前提；单工具看板会失去一半数据，也无法回答“我这个月在所有 AI 编码工具上花了多少”。

**成本**：高。新 parser / schema、模型与价格映射、工具与子 agent 语义差异、UI 来源切换、测试夹具；还会挑战 2026-10-07 基线里“单套 schema 的漂移就是风险”的判断。建议 v1 只做 Codex 的 token / cost / session，不做工具 / 压缩 / 重放等深度分析。

**与红线**：无冲突（只读本地路径、不上传）。但会新增 `~/.codex` 读取路径，需要 capability / scope 调整；Windows 路径要真机验证。

**风险 / 待验证**：
- Codex JSONL 的字段、模型名、价格与 Claude 不同；价格快照要能同时覆盖两家。
- 工具 / 子 agent 的语义不同，混在一张“工具排行”里会误导；v1 分来源展示。
- 多源之后，“项目”如何对齐（同一个仓库在两个工具里的 cwd 可能不同）需要设计。

---

### 候选 7：成本口径分层（recorded / calculated / estimated / included / unpriced）

**一句话**：每个成本数字都标注它属于哪种口径：工具自己记录的账单、按 token×标价算出的、带 `~` 的估算、订阅内包含（$0 边际成本）、无法定价；总额给出各口径占比。

**依据**
- 【确认】CodeBurn v0.9.28（2026-11-08）：“Each call carries `costBasis`: `recorded` (the tool's own bill), `calculated` (tokens at list price), `estimated` (the calls the `~` marks), `included` (subscription usage at $0) or `unpriced`.” 会话、天、菜单栏都带各口径占比。<https://github.com/getagentseal/codeburn/releases/tag/v0.9.28>。
- 【确认】CodeBurn README 明确：“The dollar figure is what your tokens would have cost at API rates. It is not an invoice.” <https://github.com/getagentseal/codeburn>。
- 【确认】HN 50530028（2026-11-17）“Why your Claude Code usage can charge you 2x up to 10x normal”；2026-10-07 基线 §3.2 记录了大量“数字不准 / 估算被当成账单”的投诉。
- 【本机验证】Claude Code 2.1.310 的 JSONL 有 `cost-state` 记录：`totalCostUSD`、`modelUsage`、`hasUnknownModelCost`；我们的解析器目前把它当已知跳过，没有用于成本显示。

**我们已有吗**：部分。来源徽章、“估算不是账单”页脚、定价快照日期已有；但没有 per-call costBasis，也没有 `included`（订阅内 $0 边际成本）这一档。**改进。**

**价值**：差异化 / 信任。它和项目“每个数字带来源”的性格完全一致，而且能直接消解“你显示的 $2.18 是不是我账单”的误解。

**成本**：低中。解析 `cost-state`；定义口径枚举；UI 徽章 / 占比；测试。不需要新数据源。

**与红线**：无冲突。

**风险 / 待验证**：
- `cost-state` 的 `totalCostUSD` 对订阅用户也是 API 等价成本，不是账单；要标成“工具自己记录的估算”，不能叫“账单”。
- 不是所有会话都有 `cost-state`；没有时退回现有 pricing snapshot，并标明。
- `hasUnknownModelCost` 为真时，总额要显示“其中 N 次无法定价”，不能静默按 0 算。

---

### 候选 8：稳定 JSON / NDJSON 导出

**一句话**：在现有 HTML / CSV / PNG / Markdown 导出之外，提供稳定的机器可读导出（usage 与 session 两种 schema，带版本号与字段说明），支持复制到剪贴板或保存文件；不做上传。

**依据**
- 【确认】ccusage README：`--json` 输出、`--compact`、`--offline`；`--json` 是它的脚本接口。<https://github.com/ccusage/ccusage>。
- 【确认】CodeBurn v0.9.28 把 JSON 导出改成固定键：`codeburn.export.v3`，camelCase，货币在顶部声明一次；旧 v2 脚本需要改键名。<https://github.com/getagentseal/codeburn/releases/tag/v0.9.28>。
- 【确认】Deadweight 提供 `--json`；CodeBurn MCP 的 `get_usage` / `get_savings` 也是结构化输出。<https://github.com/msertdev/deadweight>、<https://github.com/getagentseal/codeburn>。
- 【推测】我们的用户里有人会把数据带进 Excel / 脚本 / 自己的 dashboard；现在只能 CSV 或 HTML，schema 不稳。

**我们已有吗**：部分。会话 HTML / CSV、usage snapshot HTML、Chronicle Markdown / PNG 都有；没有 JSON。**新增。**

**价值**：留存 / 差异化（脚本、二次分析、把数据带走）。它不是获客功能，但能提高重度用户的黏性。

**成本**：低。前端聚合已有；定义 schema + 版本 + 测试 + 导出入口。

**与红线**：无冲突。本地文件 / 剪贴板；沿用现有“导出前剔除提示、绝对路径只留 basename”的规则。

**风险 / 待验证**：
- schema 一旦发布就要兼容；版本号与字段说明必须写进文档。
- 导出内容不能包含 `shape` 原文、prompt 原文与绝对路径。

---

### 候选 9：单会话成本异常解释（“这次为什么特别贵”）

**一句话**：在会话视图里增加一档“成本异常”：把该会话与同项目 / 同模型的历史中位数比较，若显著偏高，按证据等级列出主因（长上下文、缓存未命中、压缩风暴、重复工具输出、子 agent 扇出），每条可跳到对应日志行；样本不足就说不足。

**依据**
- 【确认】HN 50530028（2026-11-17）“Why your Claude Code usage can charge you 2x up to 10x normal”。<https://news.ycombinator.com/item?id=50530028>。
- 【确认】CodeBurn README：`codeburn optimize` 会标出“成本超过本项目平均两倍”的会话，会话抽屉通常能显示原因（一个模型做了大部分工作，或一个类别占了大部分轮次）。<https://github.com/getagentseal/codeburn>。
- 【确认】CodeBurn 的 session view 有 “turns inside it, so you can see which part of the work was expensive”。<https://github.com/getagentseal/codeburn>。
- 【推测】2026-10-07 基线 §3.1 的“限额来得莫名其妙”仍然成立；用户需要的是可指认的原因，不是又一个总数。

**我们已有吗**：部分。“值得注意的变化”（0.45）是区间级；“工作流体检”（0.47）是习惯级；成本账本 / 上下文取证 / 重放是会话级，但需要用户自己看。没有“异常会话 + 归因”的合成视图。**改进。**

**价值**：留存。直接回答“额度去哪了”，并把现有几个会话级视图串起来。

**成本**：中。基线 / 阈值 / 证据分级 / UI / 测试；不需要新数据源。难点在归因准确性。

**与红线**：无冲突。必须坚持“证据等级 + 样本下限”，不给分数、不做因果断言。

**风险 / 待验证**：
- 同项目 / 同模型的中位数样本可能不足；低于下限就只说“样本不足”。
- “缓存未命中”的归因要基于日志里的 cache read / write 读数，不要推断。
- “压缩风暴”要与 `compactEvents` 对齐，不能把普通长会话误报成异常。

---

### 候选 10：归档自动化（每日 / 每周）

**一句话**：设置里给本地归档增加“每天 / 每周自动归档一次”的开关（默认关闭），在应用启动或托盘常驻时检查并增量归档。

**依据**
- 【确认】我们的 README：本地归档默认关闭，只有“立即归档”；Claude Code 约 30 天清理会话。
- 【确认】2026-10-07 基线 §4 #8 已经提出“归档自动化”，理由是“用户晚一天打开应用就永久损失一天数据”。
- 【确认】Agent Archive（HN 2026-10-20）与 Clawdline（HN 2026-10-31）说明“会话备份 / 跨机接续”有需求；但它们走 S3/R2 或跨机，我们不跟。
- 【推测】对已经开启归档的用户，自动化的边际成本很低；对没开启的用户，默认关闭 + 明确说明即可。

**我们已有吗**：没有自动化。手动 / 增量归档已有（`CHANGELOG.md` 0.12、加密归档包 0.16）。

**价值**：留存（保护所有分析功能的数据底座）。它不显眼，但一旦数据被清理，其他功能都失去意义。

**成本**：低。现有归档 API + 启动检查 / 定时器 + 设置 UI + 测试。注意不要在用户未同意时写盘。

**与红线**：无冲突。只写应用自己的归档目录，不碰 `~/.claude`；不上传。

**风险 / 待验证**：
- 后台写盘与增量判定（mtime / size）在休眠 / 时钟变化下的行为。
- 磁盘占用与清理策略；建议显示“归档占用”并允许删除。
- 默认关闭，开启时明确写“只复制到本机应用目录”。

---

## 4. 排序建议

### 4.1 机械比值（按比值降序）

价值 1–5（5 = 改变产品定位 / 解决核心痛点），成本 1–5（1 = 低）。比值只用于排序，不替代判断。

| # | 候选 | 价值 | 成本 | 价值÷成本 | 定位 |
| --- | --- | ---: | ---: | ---: | --- |
| 1 | 计划档案 2026-11 | 5 | 2 | **2.5** | 补齐短板 |
| 3 | 分支 / PR 归因 | 5 | 2.5 | **2.0** | 差异化 |
| 5 | 阈值通知 | 3 | 1.5 | **2.0** | 留存 |
| 8 | JSON 导出 | 2 | 1 | **2.0** | 留存 |
| 10 | 归档自动化 | 2 | 1 | **2.0** | 留存 |
| 7 | 成本口径分层 | 3.5 | 2 | **1.75** | 差异化 / 信任 |
| 2 | 请求固定开销审计 | 5 | 3 | **1.67** | 差异化 + 获客 |
| 9 | 单会话异常解释 | 4 | 3 | **1.33** | 留存 |
| 4 | 官方限额读数 | 4.5 | 4 | **1.13** | 补齐短板 |
| 6 | Codex 接入 | 5 | 4.5 | **1.11** | 获客 |

**说明**：纯比值会把“便宜但不影响选择”的功能排到前面（JSON、归档自动化、通知）。它们值得顺手做，但不构成下一轮的主题。

### 4.2 我建议的下一轮前三

**1. 计划档案 2026-11（候选 1）**
- 它不是“新功能”，是**事实已经变了**：Ultra 没有 5 小时限制，Fable 单独占周限额一半，而我们的预设与 README 还停在 10 月。
- 成本低、影响面大：所有用户的首屏都会读到；做完之后，周窗口与 Fable 占比才有正确的叙事。
- 它也是候选 4（官方读数）的前置：先有正确的计划模型，官方百分比接进来才有地方放。

**2. 分支 / PR 归因（候选 3）**
- 这是“钱花在哪”的下一层，而且**数据已经在日志里**：按轮的 `gitBranch` 与 `pr-link` 都不需要新权限、不需要网络。
- CodeBurn 用 12k 星验证了“分支 = 功能成本 / PR = 交付成本”的叙事；它明确不调 GitHub、不判断合并，正好符合我们的红线。
- 成本中低，收益是新的归因维度，不是又一张图。

**3. 请求固定开销审计（候选 2）**
- 它是这 10 个里最“只有我们能做”的一个：既有请求 shape 的实测数据，又有工具 / skill / MCP 的调用次数普查，合起来能回答“为什么我还没输入，额度就在掉”。
- 它把“分析”推进到“设置层”，但仍然是只读、可复算、不猜；与 CodeBurn 的 `--apply`、Deadweight 的 `fix` 形成差异化。
- 成本中，且不新增权限；v1 只做测量与对照，归因到 plugin / skill 留到 v2。

### 4.3 如果按主题打包

- **“限额的真相”**：候选 1 + 4 + 5 + 7。先修计划模型，再接官方读数，再做提醒与口径分层。适合把“5 小时表盘”升级成“计划感知的双层限额”。
- **“账单归因”**：候选 2 + 3 + 7 + 8。先做 setup tax 与分支 / PR，再统一成本口径与导出。更适合作为下一轮的主主题，因为它是新增能力，不是修事实。

**我的选择**：下一轮做“账单归因”（2 + 3），候选 1 作为 correctness 修复在归因那一轮之前先落地；候选 4 单独排一轮，因为它涉及 statusline 与打包，属于“只在发布时才会炸”的改动，不适合和归因混在一起。

### 4.4 顺手做的小项

- 候选 8（JSON 导出）：成本低，能立刻服务脚本用户。
- 候选 10（归档自动化）：成本低，保护数据底座。
- 候选 5（通知）：如果接受 notification capability，成本低；否则先做应用内提醒。

---

## 5. 不建议做的

| 不做 | 理由 |
| --- | --- |
| **云端排行榜 / 匿名聚合仪表盘**（Straude、viberank、CCWarriors、Token Battle；ccusage 的 aggregate dashboard；CodeBurn 默认遥测） | 直接违反“会话数据不出本机、无遥测”红线。ccusage 的聚合是匿名的，CodeBurn 也说不发 prompt / 代码 / 项目名，但它们仍然在收集与上传；我们不做，反而可以把“零遥测”讲成差异点。 |
| **用 OAuth 凭据查官方限额**（CodeBurn `quota`、ccstatusline usage API） | 需要读本机凭据并发网络请求，违反“凭证不碰、数据不出本机”。官方读数可以走**本地 statusline 捕获**（候选 4），不需要 OAuth。 |
| **自动修改用户配置 / 删除未用插件**（CodeBurn `optimize --apply`、Deadweight `fix`） | 我们是只读分析器；写 `~/.claude` 风险高，而且 CodeBurn 已经出现“把在用的 skill 标成未使用并准备归档”的事故（issue #1887）。可以给“建议 + 可复制命令”，不代用户执行。 |
| **运行时拦截 / 守卫 hooks**（CodeBurn Guard、agent-usage-guard、Peras） | 那是“执行器”不是“分析器”：会阻断用户的工作，需要 hooks / 进程集成，也容易误伤。我们只呈现风险与证据。 |
| **把语义任务分类（coding / debugging / planning）当作成本主维度** | CodeBurn 的 task 是“从会话推断”，而且它自己也被质疑分类准确性（2026-10-07 基线 §3.7）。更关键的是，我们的行模型里 `tool` 记录**没有 usage**（Bleed 的 `countOnly` 设计已经写明），把 token 成本按任务拆分只能靠推断，违反“每个数字带来源”的纪律。可以做“调用次数 / 活动构成”，不能做“成本归因到任务”。 |
| **多机 LAN / 云同步**（CodeBurn `share --pair` / `devices`、Agent Archive 的 S3/R2、Clawdline） | 数据离开本机，破红线。替代是现有的加密归档包：用户自己搬，应用不代传。 |
| **自动模型降级 / 路由**（Faros Power Ups、OpenRouter / 各种 router） | 改变用户的模型选择，且通常要经过外部服务；这不是分析，是代理。我们只显示“如果用更便宜的模型，按历史数据可能省多少”，不替用户切换。 |
| **毫秒级实时 tail / 后台守护** | 2026-10-07 基线已经判定成本高、收益低；我们被选择是因为“事后看清”，不是“实时盯着”。实时监控已经以“嵌入用户自建面板”的方式存在。 |
| **给用户的提问方式打分 / prompt health** | 结论不可证伪，与“宁可说数据不足”的气质冲突；2026-10-07 基线已经列过。 |
| **iPhone / 移动端推送**（Nekot） | 要么数据出本机，要么需要配对 / 云；与本地优先冲突。先把 macOS / Windows 桌面做好。 |
| **本地 MCP 查询接口（暂缓，不是永远不做）** | CodeBurn 的 `get_usage` / `get_savings` 与 Agent Trace 证明这个方向有需求，但它要新增一个本地 server（端口 / stdio）、新的攻击面与权限评审；当前阶段优先级低于归因与 setup tax。等候选 2/3 的数据层稳定后再评估。 |

---

## 6. 动手前必须验证的事

1. **`api-request-shape` 的稳定性**：在所有目标 Claude Code 版本、无 skills / MCP 的机器上，是否都有 `system` + `tools`；`shape` 里是否包含 CLAUDE.md 原文、skill listing、MCP 指令、hook 注入；文本长度到 token 的估算比例用什么锚。
2. **`pr-link` 与 `gitBranch` 的覆盖率**：一个会话多 PR、一个会话多分支、detached HEAD、子 agent 记录；没有分支 / PR 的份额要能单独标出。
3. **statusline payload 的 `rate_limits` 结构**：Pro / Max / Ultra、macOS / Windows 是否一致；`weekly_scoped` 的 per-model 字段；payload 是否含敏感信息；只落需要的字段。
4. **现有二进制作为 statusline 命令的启动耗时与更新路径**：必须在不初始化 Tauri 的情况下退出；macOS `.app` 内路径与 Windows 安装路径在更新后是否变化；真机验证。
5. **通知权限**：macOS / Windows 的权限、勿扰模式、应用未运行时的行为；如果坚持“零新增权限”，v1 只做应用内提醒。
6. **解析新记录类型后的覆盖率**：`pr-link` / `api-request` / `api-request-shape` 是否还会进未知桶；`shape` 内容不能进搜索索引、不能进导出。
7. **计划语义**：定价页的 “verified accounts” 与 “Fable up to half your weekly limit” 在实际 `/usage` 里怎么体现；Ultra 用户是否真的没有 5 小时条；不要替用户判断，给手动开关。

---

## 7. 一句话结论

**下一轮最该做的是把“钱花在哪”从项目 / 模型推进到“分支 / PR”与“每次请求的固定开销”，同时先把计划预设里“Ultra 仍有 5 小时限额”这个已经过时的事实修掉；官方限额读数与 Codex 多源是更大的机会，但前者要动 statusline / 打包，后者要新解析层，应该各排一轮，不要混进同一轮。**
