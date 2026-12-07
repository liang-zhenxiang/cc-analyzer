import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBridges } from "../../api/bridges";
import { useSessions } from "../sessions/useSessions";
import { parseJsonlTextAsync } from "../sessions/parseJsonl";
import { sharedSessionParseCache } from "../sessions/sessionParseCache";
import {
  codexSessionsRoot,
  listCodexSessionFiles,
  type CodexSessionFile
} from "../sessions/codexScanner";
import { parseCodexRolloutAsync, type CodexRollout } from "../sessions/parseCodexRollout";
import { codexRolloutToUsageInput } from "./codexInput";
import { YieldBudget, yieldToMain } from "../../lib/yieldToMain";
import type { SessionMeta } from "../sessions/metadataCache";
import type { ParsedSession } from "../sessions/types";
import {
  aggregateSessionInput,
  emptyAggregate,
  mergeAggregate,
  mergeInto,
  type UsageAggregate,
  type UsageSessionInput
} from "./usageAggregations";
import type { HealthInput } from "../sessions/dataHealth";
import { extractErrorEvents } from "./errorStats";
import { extractToolCalls } from "./toolCensus";
import { extractFileFacts } from "./projectFootprint";
import { checkClaudeRoot, type RootCheck } from "../onboarding/claudeRoot";

// 解析缓存与全局搜索共享同一单例（见 sessionParseCache.ts 的注释）：
// 一个文件只解析一次，消费方再多也不重复付费。
const parseCache = sharedSessionParseCache;

/**
 * Codex rollout 的解析缓存（Issue #445）。与 Claude 的缓存互不相干：两者
 * 产出类型不同，混进同一个单例只会让「一个文件解析一次」的契约变得含混。
 * 键是文件路径，mtime / size 变化即失效。
 */
const codexParseCache = new Map<
  string,
  { mtimeMs: number; sizeBytes: number; rollout: CodexRollout }
>();

/**
 * Intermediate results reach the page in batches: every `setInputs` changes the
 * page's `aggregateRange` memo, which re-reads every record accumulated so far.
 * Per-session publication would turn the scan into O(sessions² × records) for
 * no visible benefit — eight sessions per paint is still "progressive" to a
 * human eye while the per-session progress counter keeps updating.
 */
const PUBLISH_EVERY = 8;

/**
 * Codex 文件读取的并发窗口（Issue #445）。
 *
 * 即使 Rust 只回传 41 MB 预筛文本，474 个文件逐个 `await` 也会把每次 IPC
 * 往返串起来；按 8 个一批并发发起读取，既重叠等待，又不会同时把 934 MB
 * 全压进内存。Rust 侧每条命令只做行过滤，天然适合并发。批内仍逐个解析 /
 * 聚合，顺序与产出不变。
 */
const CODEX_READ_CONCURRENCY = 8;

export type UsageScanProgress = { done: number; total: number };

/**
 * Progressive scan behind the usage dashboard: reuses `useSessions` for the
 * session list (metadata scan, cache, import events — all of it), then parses
 * each session once and merges it into a growing aggregate. The window filter
 * is the page's job: it re-crops `inputs` with `aggregateRange` per range, so
 * this hook only ever grows the full-history view.
 */
export function useUsageOverview() {
  const bridges = useBridges();
  const { sessions, loading, error, refresh } = useSessions();
  const [inputs, setInputs] = useState<UsageSessionInput[]>([]);
  const [aggregate, setAggregate] = useState<UsageAggregate>(emptyAggregate);
  const [progress, setProgress] = useState<UsageScanProgress>({ done: 0, total: 0 });
  const [scanning, setScanning] = useState(true);
  const [skipped, setSkipped] = useState(0);
  // 根目录自检结果：空态的三步引导要拿真实值判断「目录是否可用」，
  // 而不是像旧代码那样恒定报 true。与扫描共用 `claudeRoot.ts` 的口径。
  const [rootCheck, setRootCheck] = useState<RootCheck | null>(null);
  // E9：最后一次**完成**扫描的本地时刻。新鲜度徽章要区分「记录旧」与
  // 「刚扫过、目录没变」，没有这个时刻就只能猜。
  const [scannedAt, setScannedAt] = useState<number | null>(null);
  // H9 数据体检：扫描趟里顺手数的六个数字（口径见 dataHealth.ts）。
  // 与 inputs 同一趟产出——体检单读的就是「这次扫描实际读到的东西」，
  // 单独再扫一遍等于给两份数据两次说谎的机会。
  const [healthStats, setHealthStats] = useState<HealthInput>({
    sessions: 0,
    totalRecords: 0,
    unmatchedRecords: 0,
    truncatedLines: 0,
    parseWarnings: 0,
    missingUsage: 0
  });
  const scanIdRef = useRef(0);

  // 自检独立于扫描：它只回答「目录在不在、是不是空的」，不做解析。
  // 跟着 bridges / refresh 走，重试扫描时也重查一次目录。
  useEffect(() => {
    let cancelled = false;
    void checkClaudeRoot(bridges)
      .then((next) => {
        if (!cancelled) setRootCheck(next);
      })
      .catch(() => {
        // checkClaudeRoot 自己兜住读目录错误；这里只防意外，保持旧值。
      });
    return () => {
      cancelled = true;
    };
  }, [bridges, refresh]);

  // `loading` gates the target to the final list: metadata batches replace the
  // `sessions` array while loading, and none of those identities should start a
  // scan. After loading, only a refresh or an import changes the array — both
  // legitimately restart the scan (with warm parse cache).
  const scanTarget = useMemo(() => (loading ? null : sessions), [loading, sessions]);

  const readSession = useCallback(
    async (session: SessionMeta): Promise<ParsedSession> => {
      const cached = parseCache.get(session.path);
      if (cached && cached.mtimeMs === session.mtimeMs && cached.sizeBytes === session.sizeBytes) {
        return cached.session;
      }
      const text = await bridges.fs.readText(session.path);
      const parsed = await parseJsonlTextAsync(text, session.path);
      parseCache.set(session.path, {
        mtimeMs: session.mtimeMs,
        sizeBytes: session.sizeBytes,
        session: parsed
      });
      return parsed;
    },
    [bridges]
  );

  useEffect(() => {
    if (!scanTarget) return;
    const scanId = ++scanIdRef.current;

    setScanning(true);
    setSkipped(0);
    // 总数要等 Codex 文件列完才知道（Claude 会话数 + Codex 文件数）；先按
    // Claude 侧给一个不闪烁的初值，列完立刻校正。
    setProgress({ done: 0, total: scanTarget.length });
    setInputs([]);
    setAggregate(emptyAggregate());
    setHealthStats({
      sessions: 0,
      totalRecords: 0,
      unmatchedRecords: 0,
      truncatedLines: 0,
      parseWarnings: 0,
      missingUsage: 0
    });

    const scan = async () => {
      const collected: UsageSessionInput[] = [];
      const accumulated = emptyAggregate();
      // H9 体检的累计器：六数字在扫描趟里逐会话累加（见上方 healthStats 注释）。
      const health: HealthInput = {
        sessions: 0,
        totalRecords: 0,
        unmatchedRecords: 0,
        truncatedLines: 0,
        parseWarnings: 0,
        missingUsage: 0
      };
      let done = 0;
      let failed = 0;
      let published = 0;
      // 每会话不再无条件让出：连续处理到 8ms 才停一次。缓存命中的小会话
      // 几乎不会触发；大会话的解析内部也有同一套预算，长任务照样会被切开。
      const budget = new YieldBudget();

      const publish = () => {
        published = collected.length;
        setInputs([...collected]);
        // Snapshot, not the mutable accumulator: state must stay immutable or
        // a later merge would retroactively edit the "past" render.
        setAggregate(mergeAggregate(emptyAggregate(), accumulated));
      };

      // Codex 是旁路来源（Issue #445）：先列文件。目录不存在 / 读不动都返回
      // 空数组，既不会让扫描报错，也不会挡住下面 Claude 侧的循环。
      let codexFiles: CodexSessionFile[] = [];
      try {
        codexFiles = await listCodexSessionFiles(bridges.fs, await codexSessionsRoot(bridges.fs));
      } catch {
        codexFiles = [];
      }
      if (scanIdRef.current !== scanId) return;
      const total = scanTarget.length + codexFiles.length;
      setProgress({ done: 0, total });

      try {
        for (const session of scanTarget) {
          if (scanIdRef.current !== scanId) return;
          try {
            const parsed = await readSession(session);
            if (scanIdRef.current !== scanId) return;
            // H9 六数字：全会话级口径（不筛 records.length>0——空会话
            // 也是「读到了的会话」，它的截断/警告同样是事实）。
            health.sessions += 1;
            health.totalRecords += parsed.records.length;
            health.unmatchedRecords += parsed.unmatchedToolUses.length;
            health.parseWarnings += parsed.warnings.length;
            // 截断行的既有口径：parseCoverage.unparsableLines（读不进来
            // 的行 = 文件被外接截断/写坏的那部分）。coverage 缺省（旧缓存）
            // 时按 0——拿不到证据不给读者定罪。
            health.truncatedLines += parsed.parseCoverage?.unparsableLines ?? 0;
            health.missingUsage += parsed.records.filter(
              (record) =>
                record.kind === "assistant" && record.usage === undefined
            ).length;
            if (parsed.records.length > 0) {
              const input: UsageSessionInput = {
                records: parsed.records,
                projectLabel: session.projectLabel,
                projectPath: session.cwd,
                // 压缩面板（J3）逐会话读事件；SessionMeta 让 top3 行能重开会话。
                compactEvents: parsed.compactEvents ?? [],
                // 错误聚合（N1）同趟提取：事件 + 逐日分母，纯函数无 IO；
                // 在这里产出（而不是解析层），缓存命中的会话同样携带。
                errorExtract: extractErrorEvents(parsed, session),
                // 工具普查（N3）同趟提取（含 sidechain 行），同上不进解析缓存。
                toolCalls: extractToolCalls(parsed),
                // 文件足迹（F7）复用「改动文件」的提取口径，同样在扫描里做，
                // 缓存命中的会话也照样携带。
                fileFacts: extractFileFacts(parsed),
                // 分支与 PR 成本归因（Issue #415）：pr-link 在解析层消费，
                // 这里只把结果带进扫描输入；既有聚合不读它。
                prLinks: parsed.prLinks ?? [],
                // 请求固定开销（Issue #420）：解析层已把形状原文量完丢弃，
                // 这里只带走计数、分类、工具名与 hash。
                setupTax: parsed.setupTax,
                // 成本口径分层（Issue #422）：解析层取文件顺序里最后一条有效
                // 快照，既有聚合不读它；窗口级聚合单独消费。
                costState: parsed.costState,
                costStateUnreadable: parsed.costStateUnreadable,
                session
              };
              collected.push(input);
              mergeInto(accumulated, aggregateSessionInput(input));
            }
          } catch {
            // One unreadable session must not blank the whole dashboard.
            failed += 1;
          }
          done += 1;
          setProgress({ done, total });
          if (collected.length - published >= PUBLISH_EVERY) publish();
          // Yield between sessions: `parseJsonlTextAsync` already yields inside
          // a session, but a run of tiny sessions would otherwise hog the loop.
          // 旧实现每会话一次 `setTimeout(0)`，后台窗口里被 WebKit 节流成约 1 秒；
          // `yieldToMain` 走任务队列，且只在预算用满时才让出。
          if (budget.expired()) {
            await yieldToMain();
            budget.reset();
          }
        }

        // Codex 用量（Issue #445）：每条 token_usage_record 是一条增量读数，
        // 适配成 assistant 记录后并入同一套聚合——没有第二套求和逻辑。
        // 体检（health）仍只统计 Claude 会话：它的六个数字是 Claude 日志的
        // 口径（工具配对、截断行），把 Codex 掺进去会得到没有意义的读数。
        //
        // 读取按 `CODEX_READ_CONCURRENCY` 成批并发，解析与聚合仍逐个进行：
        // 进度与顺序不变，只是把 IPC 往返的等待重叠起来。
        type Prefetched =
          | { file: CodexSessionFile; rollout: CodexRollout }
          | { file: CodexSessionFile; text: string }
          | { file: CodexSessionFile; error: true };

        for (let start = 0; start < codexFiles.length; start += CODEX_READ_CONCURRENCY) {
          if (scanIdRef.current !== scanId) return;
          const batch = codexFiles.slice(start, start + CODEX_READ_CONCURRENCY);

          const prefetched = await Promise.all(
            batch.map(async (file): Promise<Prefetched> => {
              const cached = codexParseCache.get(file.path);
              if (
                cached &&
                cached.mtimeMs === file.mtimeMs &&
                cached.sizeBytes === file.sizeBytes
              ) {
                return { file, rollout: cached.rollout };
              }
              try {
                // 优先走 Rust 侧流式预筛：934 MB 的消息原文留在原生进程里，
                // 只把三类记录行过 IPC。老宿主没有这个命令时回退整文件读取
                // ——解析逻辑与产出完全一致，只是慢。
                const text = bridges.fs.readCodexTokenLines
                  ? await bridges.fs.readCodexTokenLines(file.path)
                  : await bridges.fs.readText(file.path);
                return { file, text };
              } catch {
                return { file, error: true };
              }
            })
          );
          if (scanIdRef.current !== scanId) return;

          for (const item of prefetched) {
            if ("error" in item) {
              // 单个 Codex 文件读不动不拖垮整个仪表盘，也不影响 Claude 数据。
              failed += 1;
            } else if ("rollout" in item) {
              const input = codexRolloutToUsageInput(item.rollout);
              if (input) {
                collected.push(input);
                mergeInto(accumulated, aggregateSessionInput(input));
              }
            } else {
              const rollout = await parseCodexRolloutAsync(item.text);
              if (scanIdRef.current !== scanId) return;
              codexParseCache.set(item.file.path, {
                mtimeMs: item.file.mtimeMs,
                sizeBytes: item.file.sizeBytes,
                rollout
              });
              const input = codexRolloutToUsageInput(rollout);
              if (input) {
                collected.push(input);
                mergeInto(accumulated, aggregateSessionInput(input));
              }
            }
            done += 1;
            setProgress({ done, total });
            // Codex 逐条发布会让页面在扫描期间反复重算整个区间（30k 条记录
            // × 数十次 publish）。Claude 侧每 8 个会话发布一次是合理的，
            // Codex 因为有几百个文件、上万条记录，只在整段扫描结束后发布一次；
            // 中间的进度仍由 setProgress 逐条更新。
          }
          if (budget.expired()) {
            await yieldToMain();
            budget.reset();
          }
        }

        publish();

        setSkipped(failed);
        setHealthStats({ ...health });
      } finally {
        if (scanIdRef.current === scanId) {
          setScanning(false);
          setScannedAt(Date.now());
        }
      }
    };

    void scan();
  }, [scanTarget, readSession]);

  // `refresh` 透出去只为一件事：错误态上的「重试」。不重试的错误提示
  // 等于让用户自己去找刷新会话列表的按钮，而那个按钮在另一个标签里。
  return {
    inputs,
    aggregate,
    progress,
    scanning,
    error,
    skipped,
    refresh,
    scannedAt,
    healthStats,
    rootCheck
  };
}
