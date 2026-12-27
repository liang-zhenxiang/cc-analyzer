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
import { splitCodexFilesByRecency } from "./codexRecency";
import { YieldBudget, yieldToMain } from "../../lib/yieldToMain";

// 近期 / 历史拆分的纯函数与 90 天窗口常量对外再导出：单测既可直接测纯函数，
// 也可以从 hook 模块取到同一份口径，不必猜实现放在哪个文件。
export { CODEX_RECENT_WINDOW_MS, splitCodexFilesByRecency } from "./codexRecency";
import type { SessionMeta } from "../sessions/metadataCache";
import {
  aggregateSessionInput,
  emptyAggregate,
  mergeAggregate,
  mergeInto,
  type UsageAggregate,
  type UsageSessionInput
} from "./usageAggregations";
import {
  addCodexRolloutToHealth,
  emptyCodexHealthInput,
  emptyHealthSnapshot,
  type CodexHealthInput,
  type HealthInput,
  type HealthSnapshot
} from "../sessions/dataHealth";
import { checkClaudeRoot, type RootCheck } from "../onboarding/claudeRoot";
import {
  usageInputFromParsed,
  usageInputFromProjection,
  sessionUsageHealthOf,
  sessionUsageHealthOfProjection,
  type SessionUsageHealth
} from "./usageInput";
import { codexParseCacheFor } from "./codexParseCache";
import { claudeProjectionCacheFor } from "./claudeProjectionCache";
import { projectParsedSession } from "../sessions/parseJsonlProjection";
import { createSessionReadPrefetcher } from "../sessions/sessionReadPrefetch";

// 解析缓存与全局搜索共享同一单例（见 sessionParseCache.ts 的注释）：
// 一个文件只解析一次，消费方再多也不重复付费。
const parseCache = sharedSessionParseCache;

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
 * 第二段（Issue #455）：第一段发布之后，在后台逐会话完整解析、回填正文。
 *
 * 它**不改任何统计口径**：投影与完整解析的数值读数逐位相同，这里替换的
 * 只是“同一条会话的输入对象”（正文、工具原文、文件足迹随之回来）。因此：
 * - `scanning` 不被重新置 true，页面首屏数字始终可见；
 * - 替换按会话 `path` 进行，每个会话只替换一次，不会重复计数；
 * - 失败只记数，保留第一段已发布的投影，不推翻任何数字。
 */
export function useUsageOverview() {
  const bridges = useBridges();
  const { sessions, loading, error, refresh } = useSessions();
  const [inputs, setInputs] = useState<UsageSessionInput[]>([]);
  const [aggregate, setAggregate] = useState<UsageAggregate>(emptyAggregate);
  const [progress, setProgress] = useState<UsageScanProgress>({ done: 0, total: 0 });
  const [scanning, setScanning] = useState(true);
  // 第二段进度：null = 没有在补载。与 `scanning` 完全独立——它只驱动页头
  // 一句安静的状态，不遮挡任何已发布读数。
  const [hydrating, setHydrating] = useState<UsageScanProgress | null>(null);
  // 补载失败的会话数。只记录，不参与 `skipped`（那是第一段读不动的语义）。
  const [hydrationFailures, setHydrationFailures] = useState(0);
  // 第三段（Issue #539）：第一段之后后台补全 90 天以前的 Codex 历史。
  // null = 没有在补全（没有历史文件 / 已完成 / 已取消）。与 `scanning` /
  // `hydrating` 完全独立：不遮挡已发布读数，只驱动页头一句安静的状态。
  const [codexBackfill, setCodexBackfill] = useState<UsageScanProgress | null>(null);
  const [skipped, setSkipped] = useState(0);
  // 根目录自检结果：空态的三步引导要拿真实值判断「目录是否可用」，
  // 而不是像旧代码那样恒定报 true。与扫描共用 `claudeRoot.ts` 的口径。
  const [rootCheck, setRootCheck] = useState<RootCheck | null>(null);
  // E9：最后一次**完成**扫描的本地时刻。新鲜度徽章要区分「记录旧」与
  // 「刚扫过、目录没变」，没有这个时刻就只能猜。
  const [scannedAt, setScannedAt] = useState<number | null>(null);
  // H9 数据体检：扫描趟里顺手数的两组数字（口径见 dataHealth.ts）：
  // Claude 六项 + Codex 区（Issue #457）。与 inputs 同一趟产出——体检单
  // 读的就是「这次扫描实际读到的东西」，单独再扫一遍等于给两份数据两次
  // 说谎的机会。两组分母各自独立，绝不在这里合并成一个比率。
  const [healthStats, setHealthStats] = useState<HealthSnapshot>(emptyHealthSnapshot);
  const scanIdRef = useRef(0);
  /** 第二段的有效期令牌：新扫描 / 卸载都会让它失效。 */
  const hydrationIdRef = useRef(0);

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

  // Codex 磁盘缓存的实例身份跟着 bridges.fs 走（见 codexParseCache.ts）：
  // 同一宿主多次挂载共享内存条目，测试里各用各的假桥。
  const codexCache = useMemo(() => codexParseCacheFor(bridges.fs), [bridges.fs]);
  // Claude 纯数字投影缓存（Issue #455 第一段）：同一份实例身份规则。
  const projectionCache = useMemo(
    () => claudeProjectionCacheFor(bridges.fs),
    [bridges.fs]
  );

  type SessionRead = {
    input: UsageSessionInput | null;
    health: SessionUsageHealth;
  };

  /**
   * **第一段**：一个 Claude 会话的用量输入，优先来自纯数字投影缓存。
   *
   * 命中投影就只读数字（没有正文、没有工具原文），KPI / 趋势 / 分布可以
   * 立刻发布；未命中时按旧行为读文件完整解析，解析结果顺手折成投影写盘
   * ——下一次冷启动就快了。解析缓存（进程内）命中时也折一次投影，二次挂载
   * 同样不吃亏。
   *
   * `ParsedSession` 的完整结果仍只存在内存（见文件头隐私说明）。
   */
  const readSessionProjection = useCallback(
    async (
      session: SessionMeta,
      readText?: () => Promise<string>,
      isActive: () => boolean = () => true
    ): Promise<SessionRead> => {
      const cachedProjection = projectionCache.get(
        session.path,
        session.mtimeMs,
        session.sizeBytes
      );
      if (cachedProjection) {
        return {
          input:
            cachedProjection.records.length > 0
              ? usageInputFromProjection(cachedProjection, session)
              : null,
          health: sessionUsageHealthOfProjection(cachedProjection)
        };
      }

      const cached = parseCache.get(session.path);
      if (cached && cached.mtimeMs === session.mtimeMs && cached.sizeBytes === session.sizeBytes) {
        const projection = {
          ...projectParsedSession(cached.session),
          projectLabel: session.projectLabel
        };
        projectionCache.set(session.path, session.mtimeMs, session.sizeBytes, projection);
        return {
          input:
            projection.records.length > 0
              ? usageInputFromProjection(projection, session)
              : null,
          health: sessionUsageHealthOfProjection(projection)
        };
      }

      const text = await (readText
        ? readText()
        : bridges.fs.readText(session.path));
      if (!isActive()) throw new Error("扫描已取消");
      const parsed = await parseJsonlTextAsync(text, session.path);
      if (!isActive()) throw new Error("扫描已取消");
      parseCache.set(session.path, {
        mtimeMs: session.mtimeMs,
        sizeBytes: session.sizeBytes,
        session: parsed
      });
      const projection = {
        ...projectParsedSession(parsed),
        projectLabel: session.projectLabel
      };
      projectionCache.set(session.path, session.mtimeMs, session.sizeBytes, projection);
      return {
        input:
          projection.records.length > 0
            ? usageInputFromProjection(projection, session)
            : null,
        health: sessionUsageHealthOfProjection(projection)
      };
    },
    [bridges, projectionCache]
  );

  /**
   * **第二段**：一个 Claude 会话的完整输入。与改造前的读取路径逐字相同：
   * 进程内解析缓存命中就复用，否则读文件并完整解析。第一段未命中投影时
   * 已经把完整解析放进 `parseCache`，所以那条路径不会重复读盘。
   */
  const readFullSessionUsage = useCallback(
    async (
      session: SessionMeta,
      readText?: () => Promise<string>,
      isActive: () => boolean = () => true
    ): Promise<SessionRead> => {
      const cached = parseCache.get(session.path);
      if (cached && cached.mtimeMs === session.mtimeMs && cached.sizeBytes === session.sizeBytes) {
        return {
          input:
            cached.session.records.length > 0
              ? usageInputFromParsed(cached.session, session)
              : null,
          health: sessionUsageHealthOf(cached.session)
        };
      }

      const text = await (readText
        ? readText()
        : bridges.fs.readText(session.path));
      if (!isActive()) throw new Error("扫描已取消");
      const parsed = await parseJsonlTextAsync(text, session.path);
      if (!isActive()) throw new Error("扫描已取消");
      parseCache.set(session.path, {
        mtimeMs: session.mtimeMs,
        sizeBytes: session.sizeBytes,
        session: parsed
      });
      return {
        input: parsed.records.length > 0 ? usageInputFromParsed(parsed, session) : null,
        health: sessionUsageHealthOf(parsed)
      };
    },
    [bridges]
  );

  useEffect(() => {
    if (!scanTarget) return;
    const scanId = ++scanIdRef.current;
    // 扫描起点取一次并固定整趟：近期 / 历史按 `mtimeMs >= 起点 - 90 天`
    // 拆分（Issue #539），后台补全时墙钟继续走也不会改变边界。
    const scanStartedAt = Date.now();
    // 新扫描一开始就让上一轮的第二段失效：它手里的 inputs 已经不是当前这份。
    hydrationIdRef.current += 1;
    // 卸载 / 重扫时停止发起新的预取读取，并忽略已在途的结果（Issue #518）。
    let disposed = false;

    setScanning(true);
    setHydrating(null);
    setCodexBackfill(null);
    setHydrationFailures(0);
    setSkipped(0);
    // 总数要等 Codex 文件列完才知道（Claude 会话数 + Codex 文件数）；先按
    // Claude 侧给一个不闪烁的初值，列完立刻校正。
    setProgress({ done: 0, total: scanTarget.length });
    setInputs([]);
    setAggregate(emptyAggregate());
    setHealthStats(emptyHealthSnapshot());

    const scan = async () => {
      const collected: UsageSessionInput[] = [];
      const accumulated = emptyAggregate();
      // H9 体检的累计器：Claude 六数字 + Codex 区在扫描趟里逐项累加
      // （见上方 healthStats 注释）。两区分母各自独立。
      const healthClaude: HealthInput = {
        sessions: 0,
        totalRecords: 0,
        unmatchedRecords: 0,
        truncatedLines: 0,
        parseWarnings: 0,
        missingUsage: 0
      };
      const healthCodex: CodexHealthInput = emptyCodexHealthInput();
      let done = 0;
      let failed = 0;
      let published = 0;
      // 每会话不再无条件让出：连续处理到 8ms 才停一次。缓存命中的小会话
      // 几乎不会触发；大会话的解析内部也有同一套预算，长任务照样会被切开。
      const budget = new YieldBudget();

      // Codex / Claude 投影两份磁盘缓存都只读一次。首次运行没有文件、坏
      // JSON、权限不足都按空缓存继续——缓存是可再生数据，绝不能挡住扫描。
      await Promise.all([codexCache.load(), projectionCache.load()]);
      if (disposed || scanIdRef.current !== scanId) return;

      const publish = () => {
        published = collected.length;
        setInputs([...collected]);
        // Snapshot, not the mutable accumulator: state must stay immutable or
        // a later merge would retroactively edit the "past" render.
        setAggregate(mergeAggregate(emptyAggregate(), accumulated));
      };

      /**
       * 第二段：第一段发布完成后，逐会话完整解析并**按 path 替换**输入。
       *
       * 只在 `scanning` 落定为 false 之后启动；它从不设置 `scanning`，页面
       * 顶部已经发布的数字在整个回填过程中保持可见。每 `PUBLISH_EVERY` 个
       * 会话落一次 state（与第一段的发布节奏一致），避免每会话触发一次全量
       * 重聚合。失败保留第一段的投影输入，只累加 `hydrationFailures`。
       */
      const hydrate = async () => {
        const hydrationId = ++hydrationIdRef.current;
        if (scanTarget.length === 0) return;
        setHydrating({ done: 0, total: scanTarget.length });
        let replacedCount = 0;
        let replaceFailed = 0;
        let replacements = new Map<string, UsageSessionInput>();
        const budget = new YieldBudget();
        const hydrationActive = () =>
          !disposed && hydrationIdRef.current === hydrationId && scanIdRef.current === scanId;

        const flush = () => {
          if (replacements.size === 0) return;
          const batch = replacements;
          replacements = new Map();
          setInputs((previous) =>
            previous.map((item) => {
              const path = item.session?.path;
              return path ? batch.get(path) ?? item : item;
            })
          );
        };

        // 只有 parseCache 未命中的会话才需要读盘；投影缓存命中后的冷启动
        // 会在这里批量读原文，预取窗口让读取与完整解析重叠。
        const needsRead = scanTarget.map((session) => {
          const cached = parseCache.get(session.path);
          return !(
            cached &&
            cached.mtimeMs === session.mtimeMs &&
            cached.sizeBytes === session.sizeBytes
          );
        });
        const prefetcher = createSessionReadPrefetcher(
          scanTarget.map((session) => session.path),
          needsRead,
          (path) => bridges.fs.readText(path)
        );

        try {
          for (let index = 0; index < scanTarget.length; index += 1) {
            if (!hydrationActive()) return;
            prefetcher.ensure(index);
            const session = scanTarget[index]!;
            try {
              const { input } = await readFullSessionUsage(
                session,
                prefetcher.readerFor(index),
                hydrationActive
              );
              if (!hydrationActive()) return;
              if (input) replacements.set(session.path, input);
            } catch {
              // 取消不是失败：不再写缓存、不记 hydrationFailures。
              if (!hydrationActive()) return;
              // 第二段失败只记录：已发布的投影仍是一份正确（只是没有正文）的读数。
              replaceFailed += 1;
            } finally {
              prefetcher.release(index);
            }
            replacedCount += 1;
            if (replacedCount % PUBLISH_EVERY === 0 || replacedCount === scanTarget.length) {
              flush();
              setHydrating({ done: replacedCount, total: scanTarget.length });
            }
            if (budget.expired()) {
              await yieldToMain();
              budget.reset();
            }
          }
        } finally {
          prefetcher.stop();
        }

        if (!hydrationActive()) return;
        flush();
        setHydrating(null);
        setHydrationFailures(replaceFailed);
      };

      // Codex 是旁路来源（Issue #445）：先列文件。目录不存在 / 读不动都返回
      // 空数组，既不会让扫描报错，也不会挡住下面 Claude 侧的循环。
      let codexFiles: CodexSessionFile[] = [];
      try {
        codexFiles = await listCodexSessionFiles(bridges.fs, await codexSessionsRoot(bridges.fs));
      } catch {
        codexFiles = [];
      }
      if (disposed || scanIdRef.current !== scanId) return;
      // Issue #539：近期 / 历史拆分。第一段只扫近 90 天（`mtimeMs >=
      // scanStartedAt - 90 天`，含边界），首屏不必等几百个历史文件；更早的
      // 文件由 `backfillCodexHistory` 在后台补全，统计口径最终仍是全历史。
      const { recentFiles, historyFiles } = splitCodexFilesByRecency(
        codexFiles,
        scanStartedAt
      );
      const total = scanTarget.length + recentFiles.length;
      setProgress({ done: 0, total });

      const firstPassActive = () => !disposed && scanIdRef.current === scanId;

      type Prefetched =
        | { file: CodexSessionFile; rollout: CodexRollout }
        | { file: CodexSessionFile; text: string }
        | { file: CodexSessionFile; error: true };

      /**
       * 读取 / 解析一批 Codex rollout（最多 `CODEX_READ_CONCURRENCY` 个并发），
       * 读数计入 `healthCodex`，返回可用输入与读失败数。第一段（近期）与
       * 第三段（历史）共用这一处，缓存、预筛回退与体检口径不会漂移。
       *
       * 失效（取消 / 重扫 / 卸载）时返回 null：调用方立即收手，不再写 state。
       * 已解析的条目会留在 `codexCache` 内存里（取消后不落盘，见下方注释）。
       */
      const loadCodexBatch = async (
        batch: CodexSessionFile[],
        isActive: () => boolean
      ): Promise<{ inputs: UsageSessionInput[]; failed: number } | null> => {
        const prefetched = await Promise.all(
          batch.map(async (file): Promise<Prefetched> => {
            const cached = codexCache.get(file.path, file.mtimeMs, file.sizeBytes);
            if (cached) return { file, rollout: cached };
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
        if (!isActive()) return null;

        const inputs: UsageSessionInput[] = [];
        let failed = 0;
        for (const item of prefetched) {
          if ("error" in item) {
            // 单个 Codex 文件读不动不拖垮整个仪表盘，也不影响 Claude 数据。
            failed += 1;
            healthCodex.unreadableFiles += 1;
          } else if ("rollout" in item) {
            healthCodex.inspectedFiles += 1;
            healthCodex.cacheHits += 1;
            addCodexRolloutToHealth(healthCodex, item.rollout);
            const input = codexRolloutToUsageInput(item.rollout, item.file.path);
            if (input) inputs.push(input);
          } else {
            const rollout = await parseCodexRolloutAsync(item.text);
            if (!isActive()) return null;
            healthCodex.inspectedFiles += 1;
            addCodexRolloutToHealth(healthCodex, rollout);
            codexCache.set(item.file.path, item.file.mtimeMs, item.file.sizeBytes, rollout);
            const input = codexRolloutToUsageInput(rollout, item.file.path);
            if (input) inputs.push(input);
          }
        }
        return { inputs, failed };
      };

      /**
       * 第三段（Issue #539）：第一段发布后，在后台补全 90 天以前的 Codex 历史。
       *
       * 与 `hydrate()` 并行，两者都用函数式 state 更新，不会互相覆盖：
       * - 不重新置 `scanning`、不改 `progress`（那是第一段的分母）；
       * - 每批把新增 Codex 输入追加到 `inputs`（`hydrate` 按 path 替换 Claude
       *   项、保留 Codex 项；这里追加也不会丢 Claude 的替换结果）；
       * - 每批把该批输入聚合成 `batchAggregate` 后**只并入一次**
       *   （`setAggregate(prev => mergeAggregate(prev, batchAggregate))`），
       *   重渲染不会重复计数；
       * - 体检按批函数式发布（保留 `claude` 区），失败按批累加 `skipped` 与
       *   `healthCodex.unreadableFiles`；`healthCodex.files` 仍是全部文件数；
       * - `codexBackfill` 开始时置 `{ done: 0, total }`，每批更新，完成 / 失败
       *   时置 null；没有历史文件时从不置非 null；
       * - 取消 / 重扫 / 卸载后每个 await 后检查，失效立即返回：不再 setState、
       *   不写缓存。缓存只在正常完成时落盘一次（整份写，不写半截）；取消时
       *   内存里已解析的条目保留，下一次同实例扫描仍可命中，下一轮扫描结束
       *   会统一落盘。
       */
      const backfillCodexHistory = async () => {
        if (historyFiles.length === 0) return;
        const backfillActive = () => !disposed && scanIdRef.current === scanId;
        const backfillBudget = new YieldBudget();
        setCodexBackfill({ done: 0, total: historyFiles.length });
        let backfilled = 0;
        try {
          for (let start = 0; start < historyFiles.length; start += CODEX_READ_CONCURRENCY) {
            if (!backfillActive()) return;
            const batch = historyFiles.slice(start, start + CODEX_READ_CONCURRENCY);
            const outcome = await loadCodexBatch(batch, backfillActive);
            if (!outcome || !backfillActive()) return;

            if (outcome.inputs.length > 0) {
              const batchAggregate = emptyAggregate();
              for (const input of outcome.inputs) {
                mergeInto(batchAggregate, aggregateSessionInput(input));
              }
              // 近期 / 历史按 mtime 互斥，同一路径不会进两次；每批只并入一次。
              setInputs((previous) => [...previous, ...outcome.inputs]);
              setAggregate((previous) => mergeAggregate(previous, batchAggregate));
            }
            if (outcome.failed > 0) {
              setSkipped((previous) => previous + outcome.failed);
            }
            // 先拍快照再进函数式更新：healthCodex 是可变累计器，后续批次会继续
            // 改它；快照保证每次发布的是「这一批结束时」的体检数字。
            const codexHealth = { ...healthCodex, models: [...healthCodex.models] };
            setHealthStats((previous) => ({ claude: previous.claude, codex: codexHealth }));

            backfilled += batch.length;
            setCodexBackfill({ done: backfilled, total: historyFiles.length });
            if (backfillBudget.expired()) {
              await yieldToMain();
              backfillBudget.reset();
              if (!backfillActive()) return;
            }
          }
        } finally {
          if (backfillActive()) {
            setCodexBackfill(null);
            void codexCache.persist();
          }
        }
      };

      try {
        // Issue #518：小型读取预取窗口。只对「投影缓存未命中且进程内解析
        // 缓存也未命中」的会话预读原文；窗口最多 2 个在途读取，当前会话
        // 解析时下一个文件已经在读，顺序与缓存写入路径不变。
        const needsRead = scanTarget.map((session) => {
          if (projectionCache.get(session.path, session.mtimeMs, session.sizeBytes)) {
            return false;
          }
          const cached = parseCache.get(session.path);
          return !(
            cached &&
            cached.mtimeMs === session.mtimeMs &&
            cached.sizeBytes === session.sizeBytes
          );
        });
        const prefetcher = createSessionReadPrefetcher(
          scanTarget.map((session) => session.path),
          needsRead,
          (path) => bridges.fs.readText(path)
        );

        try {
          for (let index = 0; index < scanTarget.length; index += 1) {
            if (!firstPassActive()) return;
            prefetcher.ensure(index);
            const session = scanTarget[index]!;
            try {
              const { input, health: sessionHealth } = await readSessionProjection(
                session,
                prefetcher.readerFor(index),
                firstPassActive
              );
              if (!firstPassActive()) return;
              // H9 六数字：全会话级口径（不筛 records.length>0——空会话
              // 也是「读到了的会话」，它的截断/警告同样是事实）。
              healthClaude.sessions += 1;
              healthClaude.totalRecords += sessionHealth.records;
              healthClaude.unmatchedRecords += sessionHealth.unmatchedToolUses;
              healthClaude.parseWarnings += sessionHealth.warnings;
              healthClaude.truncatedLines += sessionHealth.unparsableLines;
              healthClaude.missingUsage += sessionHealth.missingUsage;
              if (input) {
                collected.push(input);
                mergeInto(accumulated, aggregateSessionInput(input));
              }
            } catch {
              // 取消不是失败：不记 skipped、不写缓存。
              if (!firstPassActive()) return;
              // One unreadable session must not blank the whole dashboard.
              failed += 1;
            } finally {
              prefetcher.release(index);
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
        } finally {
          prefetcher.stop();
        }

        // Codex 用量（Issue #445）：每条 token_usage_record 是一条增量读数，
        // 适配成 assistant 记录后并入同一套聚合——没有第二套求和逻辑。
        //
        // 体检按来源分区（Issue #457）：Claude 的六项不掺 Codex（工具配对、
        // 截断行是 Claude 日志口径），Codex 另累加自己的坏行 / 跳过记录 /
        // 不可读文件 / 模型与解析缓存命中；两区分母各自独立。
        //
        // 第一段只扫 `recentFiles`（Issue #539）：读取按
        // `CODEX_READ_CONCURRENCY` 成批并发，解析与聚合仍逐个进行；进度分母
        // 与 `progress.total` 只含近期文件，历史文件由第三段补全。
        // `healthCodex.files` 仍记**全部** Codex 文件数，不随两段变化。
        healthCodex.files = codexFiles.length;
        // Codex 段的分批发布（Issue #462）：只发**第一批 + 结尾**，不每 8 个
        // 文件发一次。本机 475 个文件实测：每 8 个发一次会多花约 1.16 秒
        // （60 次窗口聚合、单次最长 33.6ms 的长任务），而首屏真正需要的只是
        // 「最近的一批」尽早出现；之后的全量结果在结尾一次交付。
        // 排序是 mtime 降序，所以这第一批就是最新的 8 个文件。
        let codexDone = 0;
        let firstCodexPublished = false;

        for (let start = 0; start < recentFiles.length; start += CODEX_READ_CONCURRENCY) {
          if (!firstPassActive()) return;
          const batch = recentFiles.slice(start, start + CODEX_READ_CONCURRENCY);
          const outcome = await loadCodexBatch(batch, firstPassActive);
          if (!outcome) return;

          for (const input of outcome.inputs) {
            collected.push(input);
            mergeInto(accumulated, aggregateSessionInput(input));
          }
          failed += outcome.failed;
          done += batch.length;
          codexDone += batch.length;
          setProgress({ done, total });
          // 结尾还有一次 publish；近期文件不超过一批时直接留给结尾，
          // 避免同一批数据被发布两次。
          if (
            codexDone >= PUBLISH_EVERY &&
            codexDone < recentFiles.length &&
            !firstCodexPublished
          ) {
            publish();
            firstCodexPublished = true;
          }
          if (budget.expired()) {
            await yieldToMain();
            budget.reset();
            if (!firstPassActive()) return;
          }
        }

        if (!firstPassActive()) return;
        publish();

        setSkipped(failed);
        setHealthStats({
          claude: { ...healthClaude },
          // models 是可变数组：对外发布时复制一份，状态不随后续累加而变。
          codex: { ...healthCodex, models: [...healthCodex.models] }
        });
      } finally {
        if (!disposed && scanIdRef.current === scanId) {
          setScanning(false);
          setScannedAt(Date.now());
          // 落盘不参与「扫描完成」的等待：大文件序列化会拖慢首屏，而缓存
          // 只是下一次启动的加速器。失败由 store 自己吞掉并保留 dirty。
          void codexCache.persist();
          void projectionCache.persist();
          // 第一段已经全部发布；从现在起并行做两件后台事：补正文与补
          // Codex 历史。两者都不再改变 `scanning`。
          void hydrate();
          void backfillCodexHistory();
        }
      }
    };

    void scan();

    // 卸载 / 重扫：让进行中的第一段 / 第二段 / 第三段失效，不再发起新读取、
    // 不再向已卸载的页面写 state。
    return () => {
      disposed = true;
      hydrationIdRef.current += 1;
    };
  }, [scanTarget, readSessionProjection, readFullSessionUsage, codexCache, projectionCache]);

  // `refresh` 透出去只为一件事：错误态上的「重试」。不重试的错误提示
  // 等于让用户自己去找刷新会话列表的按钮，而那个按钮在另一个标签里。
  return {
    inputs,
    aggregate,
    progress,
    scanning,
    hydrating,
    codexBackfill,
    hydrationFailures,
    error,
    skipped,
    refresh,
    scannedAt,
    healthStats,
    rootCheck
  };
}
