import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 焦点环几何的收口守卫（Round U / Issue #73）。
 *
 * 高对比度档不改任何选择器，只覆盖 `--focus-ring-width` / `--focus-ring-offset` /
 * `--focus-ring-inset` 三个令牌（见 tokens.css）。于是每个画焦点环的规则都必须
 * 消费令牌——谁留一个 `2px` / `-2px` 字面量，那一处就永远不会跟着高对比度加粗，
 * 而它在普通档下与令牌默认值逐字相同，肉眼、截图与真机门禁都看不出来。
 *
 * 断言读的是注释剥离后的 CSS 源码（不依赖 CSS Modules 的哈希类名）。
 */
const SRC = resolve(process.cwd(), "src");

type CssFile = { file: string; source: string };
type Rule = { file: string; selector: string; body: string };

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "");
}

function cssFiles(dir: string = SRC): CssFile[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) return cssFiles(full);
    if (!entry.isFile() || !entry.name.endsWith(".css")) return [];
    return [{ file: full.slice(SRC.length + 1), source: stripComments(readFileSync(full, "utf8")) }];
  });
}

/**
 * 极简规则解析：取每一对 `selector { body }`。`@media` 这类外层块会在第一次
 * 尝试时因为体里还有 `{` 而失败，正则随后从内层规则重新起匹配——所以拿到的
 * 是真正带声明的规则，而不是整段媒体查询。
 */
function rulesOf({ file, source }: CssFile): Rule[] {
  return [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({
    file,
    selector: selector.trim(),
    body
  }));
}

const ALL_RULES = cssFiles().flatMap(rulesOf);
const ALL_SOURCE = cssFiles()
  .map((item) => item.source)
  .join("\n");

const LITERAL_RING = /outline(?:-width)?:\s*-?\d+(?:\.\d+)?px/;
const LITERAL_OFFSET = /outline-offset:\s*-?\d+(?:\.\d+)?px/;
const LITERAL_BAR = /inset\s+\d+(?:\.\d+)?px\s+0\s+0/;

describe("焦点环的几何只走令牌", () => {
  /**
   * 唯一允许保留字面量偏移的三处（Round U 设计规格 §4.4）：它们本就是「环与控件
   * 之间有间隙」的宽档，且两处是图表容器——偏移再加一档会撞到相邻区块。高对比
   * 度下它们拿 3px 宽 + 2px 偏移，间隙照旧成立，所以偏移**不**跟着换挡。
   */
  const ALLOWED_OFFSET_LITERALS = new Map<string, string>([
    ["features/sessions/ContextView.module.css", "outline-offset: 2px"],
    ["features/sessions/ParseCoverageChip.module.css", "outline-offset: 2px"],
    ["features/usage/ErrorTrendChart.module.css", "outline-offset: 2px"]
  ]);

  const focusRules = ALL_RULES.filter((rule) => rule.selector.includes(":focus-visible"));

  it("任何 :focus-visible 规则里都不再出现环宽度与竖条宽度的字面量", () => {
    const offenders: string[] = [];
    for (const rule of focusRules) {
      for (const pattern of [LITERAL_RING, LITERAL_BAR]) {
        const hit = pattern.exec(rule.body)?.[0];
        if (hit) offenders.push(`${rule.file} → ${rule.selector}: ${hit}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("环偏移的字面量只剩白名单里那三处，且值仍是 2px", () => {
    const found = focusRules
      .map((rule) => ({ rule, hit: LITERAL_OFFSET.exec(rule.body)?.[0] }))
      .filter((item): item is { rule: Rule; hit: string } => Boolean(item.hit));
    const seen = found.map(({ rule, hit }) => {
      expect(hit, `${rule.file} 的偏移字面量不在白名单值上`).toBe(
        ALLOWED_OFFSET_LITERALS.get(rule.file)
      );
      return rule.file;
    });
    // 双向：多一处字面量会在这里红，白名单里那三处被改成令牌同样会红。
    expect(seen.sort()).toEqual([...ALLOWED_OFFSET_LITERALS.keys()].sort());
  });

  /**
   * 条数写死，来源是 Round U 设计规格 §4.1 的逐条清单，改完后再用 grep 数过一遍：
   * - `outline: var(--focus-ring-width)` 27 条 = 3 条 `--ring` 环（global / Button /
   *   TextInput）+ 23 条 `--accent` 环（其中 3 条带 2px 偏移，5 条是内嵌负偏移；
   *   Round V 的消耗日历补 3 条：格子按钮 / 清除按钮 / 会话行）；
   *   Round V2 把消耗日历的展开区换成「一日回望」，那 3 条变成格子按钮 / 清除按钮 /
   *   时间线整行按钮（数量不变，但整行按钮用负偏移，见下一行）；
   *   Round V3 的一年洞察补 1 条：句内日期按钮（accent 链接语义位）；
   *   Round W 的实时脉搏补 1 条：活跃会话整行按钮（全宽控件，负偏移）；
   *   Round X 的出血点补 2 条：会话行本体（`.sessionButton`——行从 `<button>` 改成
   *   `role="button"` 的 div，因为出血点徽章是真按钮而按钮不能嵌按钮，改完得自带焦点环）
   *   + 行内出血点徽章（真按钮，正偏移）；
   *   Round Y 的里程碑补 1 条：首次 / 记录类的证据行（整行按钮，全宽控件，负偏移）；
   *   Round Z 的监控台补 1 条：项目行与事件行共用一个 `:focus-visible` 规则
   *   （同一套全宽控件画法，负偏移）；
   * - `outline-offset: var(--focus-ring-offset)` 24 条；
   * - `outline-offset: var(--focus-ring-inset)` 19 条（Round EE 的时间轴手柄与
   *   轨道、CSV 导出按钮、键盘速查卡的滚动区都在这批里）；
   * - 焦点竖条 7 条 = 4 条纯竖条 + 3 条与环并存的竖条。
   * Round EE 合入后统一重数（工作区并行改动全部落定）：环宽度 46、偏移 24 + 19、
   * 消费规则 50。注：`grep -ro ... | wc -l` 会把多规则文件按行累计出 48/25/20，
   * 那是行数不是规则数——重数以本测试的口径（注释剥离后的规则体匹配）为准。
   * Round FF 的实验室再加 6 条环规则：星系行、火焰行、名人堂领奖台列 + 榜单行
   * 各一条（内嵌负偏移），提示词图例、生态「清除筛选」各一条（正偏移）。
   * 重数后：环宽度 52、偏移 26 + 23、消费规则 56。
   * Round GG 再加 12 条环规则：工作日志日行（内嵌负偏移）与展开明细行、年报
   * 逐月卡（内嵌负偏移）、错误档案的开关与会话链接、筛选栏头部与多选块
   * （calc 内嵌负偏移 ×2）、工具普查按月视图的桶按钮 ×3（正偏移）、压缩统计
   * 分位行、快照对比对话框、会话对比的相似会话行、晨报条的三件事（Round HH）、
   * 收工推演的滑杆。
   * 重数后：环宽度 63、偏移 33 + 27（含 2 处 calc 内嵌）、消费规则 67。
   * Round II 再加 5 条环规则：搜索浮层的「保存」与命名表单（保存/存/取消/输入框
   * 共用一条规则、四处方环）、空态的保存卡片、卡片的删除按钮（内嵌负偏移）、
   * 以及会话分析页日志档的「只看决策点」开关。
   * 重数后：环宽度 69、偏移 37 + 29（含 2 处 calc 内嵌）、消费规则 73。视觉审计新增的工作日志「再显示 5 天」按钮各加 1。
   * 视觉审计 P2-1 再增加 1 条：计费卡紧凑档的「去设置计划」描边按钮（正偏移）。
   * 重数后：环宽度 70、偏移 38 + 29（含 2 处 calc 内嵌）、消费规则 74。
   * 演示模式再增加 1 条：常驻徽章的「退出演示」按钮（正偏移）。
   * 重数后：环宽度 71、偏移 39 + 29（含 2 处 calc 内嵌）、消费规则 75。
   * 项目记忆再增加 1 条：左侧项目切换 chip（正偏移）。
   * 重数后：环宽度 72、偏移 40 + 29（含 2 处 calc 内嵌）、消费规则 76。
   * 个性化强调色（Issue #322）再增加 1 条：强调色选择器的六个色块选项
   * 共用一个 `:focus-visible` 规则（正偏移）。选中态的色块描边是 2px 的
   * `--ring` 选择信号，不属于焦点环，不在本台账里。
   * 重数后：环宽度 73、偏移 41 + 29（含 2 处 calc 内嵌）、消费规则 77。
   * 成本树图（Issue #359）再加 1 条：SVG 焦点块用 `stroke-width:
   * var(--focus-ring-width)` 叠独立描边矩形（SVG 没有 outline）。它消费令牌，
   * 但不进 `outline` 的环宽度计数。
   * 回声（Issue #371）再加 2 条：整组头按钮与会话行按钮各一条（正偏移）。
   * 重数后：环宽度 75、偏移 43 + 29、消费规则 80。
   * 值得注意的变化（Issue #383）再加 1 条：整行展开按钮（全宽控件，内嵌负偏移）。
   * 重数后：环宽度 76、偏移 43 + 30、消费规则 81。
   * 项目流量河流图（Issue #388）再加 1 条：SVG 焦点环用 `stroke-width:
   * var(--focus-ring-width)` 画在河道整行 band 上（SVG 没有 outline），与成本
   * 树图同款，消费令牌但不进 `outline` 的环宽度计数。
   * 工作流体检（Issue #391）再加 2 条：行内「证据」按钮与「打开错误档」链接
   * （各正偏移）。
   * 项目接续（Issue #397）把记忆卡的左栏 chip 提升为切换条，并新增接续卡的
   * 三个止点：切换条 chip（正偏移）、轨道选中节点（正偏移）、显示全部开关
   * （正偏移）、打开会话（正偏移）——净 +3。
   * 搜索 2.0（Issue #408）再加 4 条：分布带的柱槽与项目段（各内嵌负偏移）、
   * 项目下拉与「清除筛选」链接（各正偏移）。
   * 分支与 PR 成本归因（Issue #415）再加 2 条：分支列表的选中行（列表整体一个
   * Tab 止点，环画在选中行上）与表头 / 详情里的四个行内文字按钮（隐私开关、
   * 显示全部、PR 按钮、返回分支，共用一条规则）。两条都消费正偏移。
   * 请求固定开销（Issue #420）再加 1 条：卡片里唯一的可聚焦控件「全部工具的
   * 体量」文字按钮（正偏移）。
   * 成本归因（Issue #429）再加 1 条：会话选择器的原生 select（正偏移）。
   * 跨来源对比（Issue #463）再加 1 条：按天读数 `<details>` 的 summary（正偏移）。
   * 成本热点日历（Issue #476）再加 3 条：格子按钮、展开区「× 收起」（两条正偏移）
   * 与展开区会话行（全宽控件，内嵌负偏移）。
   * Codex 会话（Issue #489）再加 1 条：列表行按钮（全宽控件，内嵌负偏移）。
   * 跨来源时间轴（Issue #491）再加 2 条：日期带格子按钮与可聚焦的 SVG 图表
   * （两条都消费正偏移）。
   * 提醒中心（Issue #501）再加 3 条：下拉面板本身（内嵌负偏移）、面板头部动作
   * 按钮（正偏移）与提醒行按钮（全宽控件，内嵌负偏移）。
   * 重数后：环宽度 99、偏移 60 + 36、消费规则 105。
   * 项目月度预算（Issue #503）再加 1 条：可点卡片的内层按钮（全宽控件，内嵌负偏移）。
   * 重数后：环宽度 100、偏移 60 + 37、消费规则 106。
   * 预算日历叠加层（Issue #505）再加 4 条：面板头部的叠加层开关、月份切换按钮、
   * 月预算输入框与整块图表容器（都是正偏移）。
   * 会话备注与标签（Issue #514）再加 3 条：备注输入框（正偏移）、标签输入容器
   * `:focus-within`（正偏移）与标签移除按钮（内嵌负偏移）。
   * 重数后：环宽度 107、偏移 66 + 38、消费规则 113。
   * 项目预算按月历史（Issue #531）再加 1 条：卡片内「预算历史」展开按钮（正偏移）。
   * 重数后：环宽度 108、偏移 67 + 38、消费规则 114。
   * Codex 会话备注与标签（Issue #541）再加 4 条：标签筛选下拉与备注输入框
   * （正偏移）、标签输入容器 `:focus-within`（正偏移）与标签移除按钮（内嵌负偏移）。
   * 重数后：环宽度 112、偏移 70 + 39、消费规则 118。
   * 标签中心（Issue #551）再加 3 条：标签整行选择按钮与会话行按钮（全宽控件，
   * 内嵌负偏移）、重命名 / 合并输入框（正偏移）。
   * 重数后：环宽度 115、偏移 71 + 41、消费规则 121。
   * 会话书签（Issue #561）再加 2 条：书签面板的行主按钮与标签输入框（都正偏移）。
   * 重数后：环宽度 117、偏移 73 + 41、消费规则 123。
   * 搜索历史（Issue #571）再加 3 条：区块头的清空 / 确认清空 / 取消（共用一条
   * 规则，正偏移）、历史词条按钮（正偏移）与行内删除按钮（内嵌负偏移）。
   * 项目详情（Issue #573）再加 2 条：面板本体（打开时聚焦，内嵌负偏移）与
   * 近期会话行按钮（全宽控件，内嵌负偏移）。
   * 重数后：环宽度 122、偏移 75 + 44、消费规则 128。
   * 模型成本构成趋势（Issue #575）再加 1 条：可聚焦的 SVG 图表（正偏移）。
   * 重数后：环宽度 123、偏移 76 + 44、消费规则 129。
   */
  it("令牌被 129 条规则消费，环宽度 123 处、偏移 76 + 44 处、焦点竖条 7 处", () => {
    const count = (pattern: RegExp) => ALL_SOURCE.match(pattern)?.length ?? 0;
    // 只数「消费」的规则：tokens.css 里那几块是**声明**（`--focus-ring-width: 2px;`），
    // 不含 `var(...)`，不能被算进消费方。
    const consumingRules = ALL_RULES.filter((rule) => /var\(--focus-ring-/.test(rule.body));

    expect(count(/outline(?:-width)?:\s*var\(--focus-ring-width\)/g)).toBe(123);
    expect(count(/outline-offset:\s*var\(--focus-ring-offset\)/g)).toBe(76);
    // 内嵌负偏移有两种写法：直接令牌，与 calc(-1 * 令牌)（Round GG 筛选栏）。
    const insetDirect = count(/outline-offset:\s*var\(--focus-ring-inset\)/g);
    const insetCalc = count(/outline-offset:\s*calc\(-1 \* var\(--focus-ring-inset\)\)/g);
    expect(insetDirect + insetCalc).toBe(44);
    expect(count(/inset\s+var\(--focus-ring-width\)\s+0\s+0\s+var\(--accent\)/g)).toBe(7);
    expect(consumingRules.length).toBe(129);
  });
});

/**
 * 7 处同款竖条属于「选中态」（`.selected` / 展开行 / `aria-current`），不是焦点
 * 指示。它们是「选中」语义的既定信号，宽度不跟着高对比度换挡——这条守卫把两
 * 组竖条分开锁死，防止有人扫一遍 `inset 2px 0 0 var(--accent)` 就把它们一起换掉。
 */
const SELECTED_BAR_SELECTORS: Record<string, RegExp> = {
  "features/search/SearchPalette.module.css": /^\.itemActive$/,
  "features/sessions/ChangedFilesView.module.css": /^\.rowOpen$/,
  "features/sessions/FilterBar.module.css": /^\.chip\[aria-pressed="true"\]$/,
  "features/sessions/SessionList.module.css":
    /^\.groups \.sessionRow \.sessionButton\[aria-current="true"\],\n\.groups \.sessionRowWithStatus \.sessionButton\[aria-current="true"\]$/,
  "features/sessions/TreeView.module.css": /^\.nodeSelected$/,
  "features/usage/ErrorRankList.module.css": /^\.selected$/,
  "features/usage/ToolCensusPanel.module.css": /^\.selected$/
};

describe("选中态竖条与焦点竖条互不串门", () => {
  const withLiteralBar = ALL_RULES.filter((rule) => LITERAL_BAR.test(rule.body));
  const withTokenBar = ALL_RULES.filter((rule) =>
    /inset\s+var\(--focus-ring-width\)\s+0\s+0\s+var\(--accent\)/.test(rule.body)
  );

  it("全仓库恰好 7 处选中态竖条仍是字面量 2px，且一条都不在 :focus-visible 里", () => {
    expect(withLiteralBar).toHaveLength(7);
    expect(withLiteralBar.filter((rule) => rule.selector.includes(":focus-visible"))).toEqual([]);
    expect(withLiteralBar.map((rule) => rule.file).sort()).toEqual(
      Object.keys(SELECTED_BAR_SELECTORS).sort()
    );
    for (const rule of withLiteralBar) {
      expect(
        SELECTED_BAR_SELECTORS[rule.file]?.test(rule.selector),
        `${rule.file} 里字面量竖条的选择器变成了 ${rule.selector}`
      ).toBe(true);
      // 正面断言：选中态竖条不得消费任何焦点环令牌。
      expect(rule.body, `${rule.file} 的选中态竖条被换成了焦点环令牌`).not.toMatch(/--focus-ring-/);
    }
  });

  it("另外 7 处焦点竖条全部消费了 --focus-ring-width，且都在 :focus-visible 规则里", () => {
    expect(withTokenBar).toHaveLength(7);
    for (const rule of withTokenBar) {
      expect(rule.selector, `${rule.file} 的令牌竖条不在 :focus-visible 里`).toContain(
        ":focus-visible"
      );
    }
  });
});
