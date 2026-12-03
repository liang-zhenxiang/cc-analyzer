import { Fragment, useEffect, useRef, useState } from "react";
import { Panel } from "../../components/Panel";
import { ProvenanceBadge } from "./ProvenanceBadge";
import {
  MAX_SYSTEM_BLOCKS,
  MIN_MEASURED_SESSIONS,
  TOP_TOOLS,
  TOP_UNUSED,
  type SetupTax,
  type SourceGroup,
  type SystemBlockKind,
  type UnusedItem
} from "./setupTax";
import styles from "./SetupTaxCard.module.css";

/**
 * 请求固定开销（Issue #420）卡片。
 *
 * 视觉契约的核心是「估算必须看起来就是估算」：左读数 = `约` + 区间 +
 * 可见的「估算」+ 琥珀圆点；右读数 = 单值 + 可见的「实测」、无圆点。
 * 两者不做减法、不做占比、不共享坐标轴——右项包含第一条消息与请求组装，
 * 不是左项的真值（design §2 / §5）。
 */

const fmtInt = (value: number) => value.toLocaleString("en-US");

/**
 * 紧凑量级（字符与估算 token 共用）：≥1000 用 K/M 一位小数，<1000 用整数。
 * `formatTokenCount` 在 1M 以下给精确整数，那是**实测**的写法；估算不能用
 * 它，否则 `20,000` 会被读成一个测出来的数。
 */
function compactNumber(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}K`;
  return String(Math.round(value));
}

/** 字符量（ascii + nonAscii）→ 表内紧凑写法。 */
function formatChars(chars: { ascii: number; nonAscii: number }): string {
  return compactNumber(chars.ascii + chars.nonAscii);
}

/**
 * 估算区间的可见写法：`20.0K–25.8K`。取整后相等时退回单值，
 * 不打印 `20.0K–20.0K`（设计规格 §12 的最后一跳）。
 */
function formatEstimateRange(low: number, high: number): string {
  const lo = Math.max(0, Math.round(low));
  const hi = Math.max(lo, Math.round(high));
  return lo === hi ? compactNumber(lo) : `${compactNumber(lo)}–${compactNumber(hi)}`;
}

const BLOCK_KIND_LABELS: Record<SystemBlockKind, string> = {
  base: "基础提示",
  instructions: "指令文件（推断）",
  injected: "会话注入",
  mixed: "混合内容（无法拆分）",
  unknown: "未分类"
};

function groupLabel(group: SourceGroup): string {
  const unit = group.kind === "system" ? "块" : "个";
  return `${group.label} · ${group.toolCount} ${unit}`;
}

function unusedTag(item: UnusedItem): string {
  if (item.kind === "mcp-server") return `MCP · ${item.toolCount} 个工具`;
  if (item.kind === "mcp-tool") return `MCP · ${item.server ?? "unknown"}`;
  return "内置";
}

function unusedTitle(item: UnusedItem): string {
  // id 的 `tool:` 后面是原始工具名；MCP 全名太长不进可见文本，但 title 与
  // aria-label 保留它（design §4.2）。
  if (item.kind !== "mcp-server" && item.id.startsWith("tool:")) {
    return item.id.slice("tool:".length);
  }
  return item.label;
}

function toolTag(groupId: string): string {
  if (groupId.startsWith("mcp:")) return `MCP · ${groupId.slice("mcp:".length)}`;
  return "内置";
}

function coverageGapText(unmatched: number, noHash: number): string {
  const parts: string[] = [];
  if (unmatched > 0) parts.push(`${fmtInt(unmatched)} 条有 shapeHash 但缺少记录`);
  if (noHash > 0) parts.push(`${fmtInt(noHash)} 条没有 shapeHash（旧日志）`);
  return parts.length > 0 ? `其中 ${parts.join("，")}。` : "";
}

function dominantSentence(tax: SetupTax): string {
  const dominant = tax.dominant!;
  if (tax.requests.distinctShapes === 1) return "本窗口只有一种请求形状。";
  const share = `${Math.round(dominant.share * 100)}%`;
  if (dominant.share >= 0.5) {
    return `最常见的一种占已关联请求的 ${share}；下面是它。`;
  }
  return `本窗口没有占多数的形状；下面是请求最多的一种（占 ${share}），其余形状见脚注。`;
}

/** 估算与样本脚注：零值条件不写（design §0.7 最后一条）。 */
function estimateFootnote(tax: SetupTax): string {
  const spread = tax.spread
    ? `其余 ${tax.spread.count - 1} 种形状的固定开销在约 ${formatEstimateRange(
        tax.spread.min,
        tax.spread.max
      )} 之间。`
    : "";
  const dedupe =
    `形状记录按 shapeHash 去重：全部日志 ${fmtInt(tax.requests.shapeRecords)} 条记录 → ` +
    `${fmtInt(tax.requests.allDistinctShapes)} 种，本窗口请求用到其中 ` +
    `${fmtInt(tax.requests.distinctShapes)} 种`;
  const gap =
    tax.requests.unmatched > 0
      ? `；${fmtInt(tax.requests.unmatched)} 条请求没有对应形状，未计入。`
      : "。";
  const notes = [
    tax.notes.unreadableShapes > 0
      ? `${fmtInt(tax.notes.unreadableShapes)} 条形状记录无法读取，已跳过。`
      : "",
    tax.notes.unusableRequests > 0
      ? `${fmtInt(tax.notes.unusableRequests)} 条请求没有有效时间戳，未计入。`
      : ""
  ]
    .filter(Boolean)
    .join(" ");

  return (
    "token 数按字符数估算：ASCII 3.5–4.5 字符/token，非 ASCII 1–2 字符/token；" +
    "不是 tokenizer 测量。体量按本窗口最常见的请求形状；" +
    spread +
    dedupe +
    gap +
    (notes ? ` ${notes}` : "")
  );
}

const BOUNDARY_FOOTNOTE =
  "调用次数与下方「工具与 Skill」同一口径（含子 agent 记录）；0 次调用的工具不会出现在那" +
  "里的调用排行中。请求含子 agent 会话的 api-request；实测中位只取非 subagent 会话。" +
  "system 的块级标签按文本特征推断，混合块不硬拆；skills / hooks 的注入文本没有独立字段，" +
  "可能落在 system 块内，本卡不拆。只统计尺寸，不读取或展示 system / 工具定义的原文；" +
  "不折算金额、不估算停用后的节省。";

const UNUSED_FOOTNOTE =
  "0 次只代表本窗口；由客户端隐式调用、不产生 tool_use 的工具也可能显示为 0。" +
  "是否停用取决于它是否还会被用到；停用方式取决于工具来源（内置 / MCP / plugin），" +
  "本卡不代改配置，也不估算节省。";

function Readouts({ tax }: { tax: SetupTax }) {
  const dominant = tax.dominant!;
  const low = dominant.tokens.low;
  const high = dominant.tokens.high;
  const measured = tax.measured;
  const hasMeasured = measured.sessions >= MIN_MEASURED_SESSIONS && measured.medianInput !== null;

  return (
    <>
      <div className={styles.readouts}>
        <div className={styles.readout}>
          <div className={styles.readoutLabelRow}>
            <span className={styles.readoutLabel}>每次请求的固定部分</span>
            <span className={styles.estimateWord} aria-hidden="true">
              估算
            </span>
            <ProvenanceBadge
              provenance="textEstimated"
              detail="ASCII 3.5–4.5 · 非 ASCII 1–2 字符/token"
            />
          </div>
          <div
            className={styles.valueRow}
            data-probe="setup-tax-estimate"
            data-kind="estimate"
            aria-label={`约 ${fmtInt(low)} 到 ${fmtInt(high)} token，估算`}
          >
            <span className={styles.approx}>约</span>
            <span className={styles.value}>{formatEstimateRange(low, high)}</span>
            <span className={styles.unit}>token</span>
          </div>
          <p className={styles.readoutSub}>
            {`最常见形状 · ${formatChars(dominant.chars)} 字符 · 按字符数换算`}
          </p>
        </div>

        <div className={`${styles.readout} ${styles.readoutRight}`}>
          <div className={styles.readoutLabelRow}>
            <span className={styles.readoutLabel}>会话首个响应输入</span>
            <span className={styles.measuredWord} aria-hidden="true">
              实测
            </span>
          </div>
          {hasMeasured ? (
            <>
              <div
                className={styles.valueRow}
                data-probe="setup-tax-measured"
                data-kind="measured"
                aria-label={`${fmtInt(measured.medianInput!)} token，实测，中位`}
              >
                <span className={styles.value}>{fmtInt(measured.medianInput!)}</span>
                <span className={styles.unit}>token</span>
              </div>
              <p className={styles.readoutSub}>
                {`${fmtInt(measured.sessions)} 个窗口内开始的会话 · 中位 · 读自日志的 usage`}
              </p>
            </>
          ) : (
            <p className={styles.measuredInsufficient}>
              {`实测样本不足（${fmtInt(measured.sessions)} 个会话），不并列。`}
            </p>
          )}
        </div>
      </div>
      <p className={styles.parallelNote} data-probe="setup-tax-note">
        右项是整次请求的实测输入，包含它自己的固定部分与第一条消息；会话形状也可能不同。
        两项不是同一件事的两种精度，差额不能精确拆开。
      </p>
    </>
  );
}

function SourcesTable({ tax }: { tax: SetupTax }) {
  const groups = tax.dominant!.groups;
  const maxMid = groups.reduce((max, group) => Math.max(max, group.tokens.mid), 0);
  const systemBlocks = tax.dominant!.system;
  const hiddenBlocks = Math.max(0, systemBlocks.length - MAX_SYSTEM_BLOCKS);

  return (
    <div data-probe="setup-tax-breakdown">
      <table className={styles.table}>
        <caption className={styles.srOnly}>
          来源构成：按最常见形状的一次请求，条形只用于比较
        </caption>
        <thead>
          <tr>
            <th scope="col">来源</th>
            <th scope="col" className={styles.numCol}>
              字符
            </th>
            <th scope="col" className={styles.tokenCol}>
              估算 token
            </th>
            <th scope="col" className={styles.barCol}>
              体量
            </th>
          </tr>
        </thead>
        <tbody>
          {groups.map((group) => (
            <Fragment key={group.id}>
              <tr
                data-group={group.id}
                data-tokens-low={group.tokens.low}
                data-tokens-high={group.tokens.high}
              >
                <th scope="row" className={styles.rowName}>
                  {groupLabel(group)}
                </th>
                <td className={styles.num}>{formatChars(group.chars)}</td>
                <td className={styles.token}>{`约 ${formatEstimateRange(group.tokens.low, group.tokens.high)}`}</td>
                <td className={styles.barCell}>
                  <span className={styles.barTrack} aria-hidden="true">
                    <span
                      className={styles.barFill}
                      style={{
                        width: maxMid > 0 ? `${(group.tokens.mid / maxMid) * 100}%` : "0%",
                        // 有量时至少留 1px，让极小的来源仍然看得见（design §3.2）。
                        minWidth: group.tokens.mid > 0 && maxMid > 0 ? "1px" : undefined
                      }}
                    />
                  </span>
                </td>
              </tr>
              {group.id === "system"
                ? systemBlocks.slice(0, MAX_SYSTEM_BLOCKS).map((block) => (
                    <tr
                      key={`block-${block.index}`}
                      className={styles.blockRow}
                      data-system-block
                      data-block-kind={block.kind}
                      data-tokens-low={block.tokens.low}
                      data-tokens-high={block.tokens.high}
                    >
                      <th scope="row" className={styles.rowName}>
                        {`块 ${block.index} · ${BLOCK_KIND_LABELS[block.kind]}`}
                      </th>
                      <td className={styles.num}>{formatChars(block.chars)}</td>
                      <td className={styles.token}>
                        {`约 ${formatEstimateRange(block.tokens.low, block.tokens.high)}`}
                      </td>
                      <td className={styles.barCell} />
                    </tr>
                  ))
                : null}
              {group.id === "system" && hiddenBlocks > 0 ? (
                <tr className={styles.blockRow}>
                  <th scope="row" className={styles.rowName} colSpan={4}>
                    {`另有 ${hiddenBlocks} 块未列出`}
                  </th>
                </tr>
              ) : null}
            </Fragment>
          ))}
        </tbody>
      </table>
      <p className={styles.tableNote}>
        各行独立取整，合计可能与总读数差 0.1K；条长按最大的来源归一。
      </p>
    </div>
  );
}

function UnusedSection({ tax }: { tax: SetupTax }) {
  const { eligible, toolCalls, items, hidden } = tax.unused;
  const hasTools = tax.dominant!.tools.length > 0;
  const shown = items.slice(0, TOP_UNUSED);

  return (
    <section className={`${styles.section} ${styles.unusedColumn}`} data-probe="setup-tax-unused">
      <h3 className={styles.sectionTitle}>装了但没用上</h3>
      {/* 表头缩短为「体量」后，单位与估算属性必须留在可见文字里：
          不悬停的读者不能只看到「约 318–409」而无从判断它是 token 还是字符。 */}
      <p className={styles.sectionSub}>本窗口携带过、0 次调用 · 体量为 token 估算</p>
      {!hasTools ? (
        <p className={styles.emptyLine}>本窗口的请求形状里没有工具定义。</p>
      ) : !eligible ? (
        <p className={styles.emptyLine}>
          {`本窗口只有 ${fmtInt(toolCalls)} 次工具调用，样本不足以判断「装了但没用上」。`}
        </p>
      ) : shown.length === 0 ? (
        <p className={styles.emptyLine}>本窗口携带的每一项工具都至少调用过一次。</p>
      ) : (
        <>
          <table className={styles.table}>
            <caption className={styles.srOnly}>
              本窗口携带过、0 次调用的工具，按体量降序
            </caption>
            <thead>
              <tr>
                <th scope="col">项</th>
                <th
                  scope="col"
                  className={styles.unusedSizeCol}
                  title="体量：携带时的定义大小（token / 次携带）"
                >
                  体量<span className={styles.srOnly}>（token / 次携带）</span>
                </th>
                <th scope="col" className={styles.callCol} title="本窗口调用次数">
                  调用<span className={styles.srOnly}>（本窗口）</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((item) => (
                <tr
                  key={item.id}
                  data-unused-item
                  data-unused-kind={item.kind}
                  data-calls={item.calls}
                >
                  <th scope="row" className={styles.rowName} title={unusedTitle(item)}>
                    <span className={item.kind === "mcp-server" ? styles.serverName : styles.toolName}>
                      {item.label}
                    </span>
                    <span className={styles.tag}>{unusedTag(item)}</span>
                  </th>
                  <td className={styles.token}>
                    {`约 ${formatEstimateRange(item.tokens.low, item.tokens.high)}`}
                  </td>
                  <td className={styles.calls}>
                    <span className={styles.callZero}>{item.calls}</span>
                    <span className={styles.callUnit}>次</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {hidden > 0 ? (
            <p className={styles.tableNote}>{`另有 ${fmtInt(hidden)} 项未列出`}</p>
          ) : null}
        </>
      )}
      <p className={styles.hintLine}>{UNUSED_FOOTNOTE}</p>
    </section>
  );
}

function AllTools({ tax }: { tax: SetupTax }) {
  const [expanded, setExpanded] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const tools = tax.dominant!.tools;
  const shown = tools.slice(0, TOP_TOOLS);
  const rest = tools.slice(TOP_TOOLS);
  const restChars = rest.reduce((sum, tool) => sum + tool.chars.ascii + tool.chars.nonAscii, 0);

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setExpanded(false);
      toggleRef.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [expanded]);

  return (
    <>
      <button
        type="button"
        className={styles.toggle}
        ref={toggleRef}
        data-probe="setup-tax-tools-toggle"
        aria-expanded={expanded}
        aria-controls="setup-tax-tools"
        onClick={(event) => {
          // WKWebView 的鼠标点击不一定给焦点：显式聚焦，Escape 收起后焦点
          // 才能留在按钮上（design §9.1）。
          event.currentTarget.focus();
          setExpanded((value) => !value);
        }}
      >
        {expanded ? "收起工具明细" : `全部工具的体量（${tools.length}）`}
      </button>
      <div id="setup-tax-tools" data-probe="setup-tax-tools" hidden={!expanded}>
        <table className={styles.table}>
          <caption className={styles.srOnly}>
            本窗口请求形状里出现过的全部工具，按携带时的定义体量降序
          </caption>
          <thead>
            <tr>
              <th scope="col">工具</th>
              <th scope="col" className={styles.numCol}>
                字符
              </th>
              <th scope="col" className={styles.tokenCol}>
                估算 token
              </th>
              <th scope="col" className={styles.callCol} title="本窗口调用次数">
                调用<span className={styles.srOnly}>（本窗口）</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((tool) => (
              <tr key={tool.name} data-tool-row data-calls={tool.calls}>
                <th scope="row" className={styles.rowName} title={tool.name} aria-label={tool.name}>
                  <span className={styles.toolName}>{tool.shortName}</span>
                  <span className={styles.tag}>{toolTag(tool.groupId)}</span>
                </th>
                <td className={styles.num}>{formatChars(tool.chars)}</td>
                <td className={styles.token}>
                  {`约 ${formatEstimateRange(tool.tokens.low, tool.tokens.high)}`}
                </td>
                <td className={styles.calls}>
                  <span className={tool.calls === 0 ? styles.callZero : styles.callValue}>
                    {fmtInt(tool.calls)}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {rest.length > 0 ? (
          <p className={styles.tableNote}>
            {`另有 ${fmtInt(rest.length)} 个工具，合计 ${compactNumber(restChars)} 字符`}
          </p>
        ) : null}
        <p className={styles.tableNote}>
          体量为按字符数估算的 token，取各自携带时的定义大小；与上面「最常见形状」的合计不要求相等。
        </p>
      </div>
    </>
  );
}

export function SetupTaxCard({ tax }: { tax: SetupTax }) {
  // 四种空态整卡消失（design §6）：没有形状记录时这张卡一句实质内容都给不出，
  // 占版面只会让人以为功能坏了。页面也不会留下空的 .compactionRow。
  if (tax.status !== "ok" || !tax.dominant) return null;

  const requests = tax.requests;
  const allMatched = requests.matched === requests.total;
  const coverageText = allMatched
    ? "全部关联"
    : `覆盖 ${(requests.coverage * 100).toFixed(1)}%`;
  const gap = requests.total - requests.matched;
  const gapDetail = coverageGapText(requests.unmatched, requests.noHash);

  return (
    <div data-probe="setup-tax">
      <Panel
        title="请求固定开销"
        ariaLabel="请求固定开销"
        actions={
          <span className={styles.coverage} data-probe="setup-tax-coverage">
            <span className={styles.coverageCount}>{fmtInt(requests.total)}</span>
            <span className={styles.coverageText}>{` 条请求 · ${coverageText}`}</span>
          </span>
        }
      >
        <p className={styles.coverageLine}>
          {allMatched
            ? `本窗口 ${fmtInt(requests.distinctShapes)} 种形状、${fmtInt(
                requests.total
              )} 条请求全部关联；形状记录按 shapeHash 去重，同一种形状被多条请求复用。`
            : `本窗口 ${fmtInt(requests.distinctShapes)} 种形状、${fmtInt(
                requests.total
              )} 条请求，${fmtInt(requests.matched)} 条（${(requests.coverage * 100).toFixed(
                1
              )}%）关联；未关联的 ${fmtInt(gap)} 条未计入估算。`}
        </p>
        {gapDetail ? <p className={styles.coverageGap}>{gapDetail}</p> : null}
        <p className={styles.dominantLine}>{dominantSentence(tax)}</p>

        <Readouts tax={tax} />

        <div className={styles.columns}>
          <section className={styles.section}>
            <h3 className={styles.sectionTitle}>来源构成</h3>
            <p className={styles.sectionSub}>按最常见形状的一次请求</p>
            <SourcesTable tax={tax} />
          </section>
          <UnusedSection tax={tax} />
        </div>

        <AllTools tax={tax} />

        <div className={styles.footnotes}>
          <p className={styles.footnote}>{estimateFootnote(tax)}</p>
          <p className={styles.footnote}>{BOUNDARY_FOOTNOTE}</p>
        </div>
      </Panel>
    </div>
  );
}
