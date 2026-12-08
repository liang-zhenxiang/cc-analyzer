import { useEffect, useMemo, useState } from "react";
import { useBridges } from "../../api/bridges";
import type { FsBridge } from "../../api/types";
import {
  addCodexRolloutToHealth,
  emptyCodexHealthInput,
  type CodexHealthInput,
  type HealthInput,
  type HealthSnapshot
} from "./dataHealth";
import type { ParsedSession } from "./types";
import { sharedSessionParseCache } from "./sessionParseCache";
import { codexSessionsRoot, listCodexSessionFiles, type CodexSessionFile } from "./codexScanner";
import { parseCodexRolloutAsync } from "./parseCodexRollout";
import { codexParseCacheFor } from "../usage/codexParseCache";

/**
 * H9 数据体检的取数器：点开体检时**现算**，不做常驻轮询。
 *
 * 两个来源各自取数、各自判定（Issue #457）：
 *
 * - **Claude**：数据源是 sharedSessionParseCache——用量页扫描趟已经把每个
 *   会话解析过并留在进程级缓存里（见 sessionParseCache.ts 的注释：one parse
 *   per file, however many consumers）。体检读的就是「这次会话实际读到的
 *   东西」，与用量页同一份解析结果，不产生第二次 IO 或解析。
 * - **Codex**：数据源优先是 Issue #454 的磁盘解析缓存。体检打开时列出
 *   `~/.codex/sessions` 下的 rollout，命中缓存就直接计数；未命中的文件
 *   才按扫描同款的预筛路径解析一次（只读 token 记录行）并回填缓存。
 *   这样首次打开也能给出「不可读文件」的真实读数，而日常打开（扫描已
 *   落盘）仍然只付一次列表 + 查缓存的成本。
 *
 * 缓存里没有的会话（从未扫描过）按「没读到」处理：不猜、不补扫——体检单
 * 宁可说「0 个会话」（模型层会给「先扫描」的建议），也不给一个基于半份
 * 证据的「优」。Codex 是例外的一点：rollout 的解析结果**不含消息正文**，
 * 且解析只消费 token 行，所以未命中缓存时补读一次不会把对话内容带进内存。
 *
 * Claude 六数字口径（与 dataHealth.ts 的 HealthInput 一一对应）：
 * - sessions：缓存里能看到的会话数；
 * - totalRecords：records 总数；
 * - unmatchedRecords：unmatchedToolUses 长度合计；
 * - truncatedLines：parseCoverage.unparsableLines 合计（读不进来的行
 *   = 文件被外接截断/写坏的部分；coverage 缺省按 0——没证据不定罪）；
 * - parseWarnings：warnings 长度合计；
 * - missingUsage：kind=assistant 且 usage===undefined 的记录数
 *   （eventsWithoutUsage 同思想：缺读数不折零，数出来示警）。
 *
 * Codex 口径见 dataHealth.ts 的 CodexHealthInput；两区分母各自独立，
 * 这里不产出任何跨来源的合并数字。
 *
 * 命名注意：本文件叫 sessionHealthCollect（「这批会话整体的健康取数」），
 * 与既有的单会话状态点模块 sessionHealth.ts（三档状态灯）是两件事。
 */

const EMPTY_CLAUDE: HealthInput = {
  sessions: 0,
  totalRecords: 0,
  unmatchedRecords: 0,
  truncatedLines: 0,
  parseWarnings: 0,
  missingUsage: 0
};

/** 从共享解析缓存现算 Claude 六数字。 */
export function collectHealthInput(sessions: readonly { path: string }[]): HealthInput {
  const health: HealthInput = { ...EMPTY_CLAUDE };
  for (const session of sessions) {
    const cached = sharedSessionParseCache.get(session.path);
    const parsed: ParsedSession | undefined = cached?.session;
    if (!parsed) continue;
    health.sessions += 1;
    health.totalRecords += parsed.records.length;
    health.unmatchedRecords += parsed.unmatchedToolUses.length;
    health.truncatedLines += parsed.parseCoverage?.unparsableLines ?? 0;
    health.parseWarnings += parsed.warnings.length;
    health.missingUsage += parsed.records.filter(
      (record) => record.kind === "assistant" && record.usage === undefined
    ).length;
  }
  return health;
}

/**
 * 从 Codex 解析缓存现算 Codex 区读数（未命中才解析）。
 *
 * 缓存命中是常规路径：用量页扫描完成后，结果已在内存并向磁盘落盘。
 * 未命中的文件走与扫描完全相同的读取顺序（Rust 预筛优先、老宿主回退
 * 整文件），解析后回填缓存——下次打开或下次扫描都能直接命中。
 *
 * 失败一律按「没有该来源」处理（目录不存在、权限不足、坏缓存）：Codex 是
 * 旁路来源，不能挡住 Claude 区与体检浮层本身。单个文件读不动只计入
 * `unreadableFiles`，其余文件照常清点。
 */
export async function collectCodexHealthInput(fs: FsBridge): Promise<CodexHealthInput> {
  const health = emptyCodexHealthInput();
  let files: CodexSessionFile[] = [];
  try {
    files = await listCodexSessionFiles(fs, await codexSessionsRoot(fs));
  } catch {
    return health;
  }
  health.files = files.length;
  if (files.length === 0) return health;

  const cache = codexParseCacheFor(fs);
  // 缓存文件不存在 / 损坏 / 读不动都按空缓存继续（见 PersistedParseCache）。
  await cache.load();

  for (const file of files) {
    const cached = cache.get(file.path, file.mtimeMs, file.sizeBytes);
    if (cached) {
      health.inspectedFiles += 1;
      health.cacheHits += 1;
      addCodexRolloutToHealth(health, cached);
      continue;
    }

    try {
      const text = fs.readCodexTokenLines
        ? await fs.readCodexTokenLines(file.path)
        : await fs.readText(file.path);
      const rollout = await parseCodexRolloutAsync(text);
      cache.set(file.path, file.mtimeMs, file.sizeBytes, rollout);
      health.inspectedFiles += 1;
      addCodexRolloutToHealth(health, rollout);
    } catch {
      health.unreadableFiles += 1;
    }
  }
  return health;
}

/**
 * 点开体检时现算一次：Claude 同步取缓存，Codex 异步列文件 + 查缓存。
 * `open=false` 时不做任何工作——关闭的浮层不该读磁盘。
 */
export function useCollectHealthSnapshot(
  sessions: readonly { path: string }[],
  open: boolean
): { snapshot: HealthSnapshot; codexLoading: boolean } {
  const bridges = useBridges();
  const claude = useMemo(
    () => (open ? collectHealthInput(sessions) : EMPTY_CLAUDE),
    [sessions, open]
  );
  // null = 本次打开还没有 Codex 读数。用它而不是独立的 loading 布尔：
  // 打开后的第一帧就能显示「正在清点」，不会先闪一下「未检测到该来源」。
  const [codex, setCodex] = useState<CodexHealthInput | null>(null);

  useEffect(() => {
    if (!open) {
      setCodex(null);
      return;
    }

    let cancelled = false;
    void collectCodexHealthInput(bridges.fs)
      .then((next) => {
        if (!cancelled) setCodex(next);
      })
      .catch(() => {
        // 旁路来源：取数失败按「没有 Codex 数据」展示，不打断浮层。
        if (!cancelled) setCodex(emptyCodexHealthInput());
      });

    return () => {
      cancelled = true;
    };
  }, [bridges.fs, open]);

  const snapshot = useMemo<HealthSnapshot>(
    () => ({ claude, codex: codex ?? emptyCodexHealthInput() }),
    [claude, codex]
  );
  return { snapshot, codexLoading: open && codex === null };
}
