import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { Bridges, TraySource } from "../../api/types";
import { useBridges, useTrayBridge } from "../../api/bridges";
import { SessionRepository } from "../sessions/sessionRepository";
import { sharedSessionParseCache } from "../sessions/sessionParseCache";
import { parseJsonlTextAsync } from "../sessions/parseJsonl";
import type { SessionMeta } from "../sessions/metadataCache";
import type { ParsedSession } from "../sessions/types";
import type { UsageSessionInput } from "./usageAggregations";
import { usePlan } from "./planLimits";
import { useAlertThreshold } from "./alertSettings";
import { buildTrayReadout, recentSessionsFor, TRAY_LOOKBACK_MS } from "./quotaReadout";
import { codexSessionsRoot, listCodexSessionFiles } from "../sessions/codexScanner";
import { parseCodexRolloutAsync } from "../sessions/parseCodexRollout";
import { codexParseCacheFor } from "./codexParseCache";
import { codexRolloutToUsageInput } from "./codexInput";

/** 常驻读数的刷新节奏：一分钟一次，与 Issue #150 的约定一致。 */
export const TRAY_TICK_MS = 60_000;

/** 设置开关的持久化键；缺省开（规格 Round P §5 定死这个名字）。 */
export const TRAY_ENABLED_KEY = "cca-tray-visible";

/**
 * 开关的存储读取。缺省开——只有明确的 "false" / "0" 才算关闭，空值与损坏值
 * 都退回默认，避免一次写坏 localStorage 就永久关掉读数。
 */
function readTrayEnabled(): boolean {
  try {
    const raw = localStorage.getItem(TRAY_ENABLED_KEY);
    return raw !== "false" && raw !== "0";
  } catch {
    return true;
  }
}

// 模块级订阅表：设置面板与 AppShell 的 hook 在两个组件里，靠它同步开关状态。
const trayEnabledListeners = new Set<() => void>();

export function subscribeTrayEnabled(listener: () => void): () => void {
  trayEnabledListeners.add(listener);
  return () => {
    trayEnabledListeners.delete(listener);
  };
}

/** 写入设置里的开关并向订阅者广播；持久化失败不影响本次会话内的切换。 */
export function setTrayEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(TRAY_ENABLED_KEY, enabled ? "true" : "false");
  } catch {
    // 持久化可选：本次会话内的开关仍然生效。
  }
  for (const listener of trayEnabledListeners) listener();
}

export function useTrayEnabled(): boolean {
  return useSyncExternalStore(subscribeTrayEnabled, readTrayEnabled);
}

/** 读数来源的持久化键（Issue #478）；缺省 `"claude"`，与旧行为一致。 */
export const TRAY_SOURCE_KEY = "cca-tray-source";

/**
 * 读数来源的存储读取。只有明确的 `"codex"` / `"both"` 才算切换，空值与损坏值
 * 一律退回 Claude——一次写坏 localStorage 不该让托盘换一套口径。返回类型写成
 * `TraySource` 而不是收窄成 Claude，是为了让调用方拿到完整的三态类型。
 */
function readTraySource(): TraySource {
  try {
    const raw = localStorage.getItem(TRAY_SOURCE_KEY);
    return raw === "codex" || raw === "both" ? raw : "claude";
  } catch {
    return "claude";
  }
}

// 与开关同一套模块级订阅表：设置面板与 AppShell 的 hook 靠它同步来源。
const traySourceListeners = new Set<() => void>();

export function subscribeTraySource(listener: () => void): () => void {
  traySourceListeners.add(listener);
  return () => {
    traySourceListeners.delete(listener);
  };
}

/** 写入来源并向订阅者广播；持久化失败不影响本次会话内的切换。 */
export function setTraySource(source: TraySource): void {
  try {
    localStorage.setItem(TRAY_SOURCE_KEY, source);
  } catch {
    // 持久化可选：本次会话内的来源切换仍然生效。
  }
  for (const listener of traySourceListeners) listener();
}

export function useTraySource(): TraySource {
  return useSyncExternalStore(subscribeTraySource, readTraySource);
}

/** 复用与用量页同一份解析缓存：一个文件只解析一次，旁路读数不重复付费。 */
async function parseSession(bridges: Bridges, session: SessionMeta): Promise<ParsedSession> {
  const cached = sharedSessionParseCache.get(session.path);
  if (
    cached &&
    cached.mtimeMs === session.mtimeMs &&
    cached.sizeBytes === session.sizeBytes
  ) {
    return cached.session;
  }
  const text = await bridges.fs.readText(session.path);
  const parsed = await parseJsonlTextAsync(text, session.path);
  sharedSessionParseCache.set(session.path, {
    mtimeMs: session.mtimeMs,
    sizeBytes: session.sizeBytes,
    session: parsed
  });
  return parsed;
}

async function readTrayInputs(
  bridges: Bridges,
  sessions: readonly SessionMeta[]
): Promise<UsageSessionInput[]> {
  const inputs: UsageSessionInput[] = [];
  for (const session of sessions) {
    try {
      const parsed = await parseSession(bridges, session);
      if (parsed.records.length === 0) continue;
      inputs.push({
        records: parsed.records,
        projectLabel: session.projectLabel,
        projectPath: session.cwd,
        session
      });
    } catch {
      // 一个会话读不出来不能把整份读数清空——跳过它，其余会话照常计入。
    }
  }
  return inputs;
}

/**
 * Codex 侧的托盘输入（Issue #478）。复用用量页同一条链路与磁盘缓存：
 * 列目录（按 `mtime ≥ now − 14d` 收窄）→ 只对 `mtime + size` 变化的文件读取
 * 并解析 → 适配成 `UsageSessionInput`。
 *
 * **Codex 是旁路来源**：目录不存在、单个文件读不动、缓存落盘失败都静默跳过，
 * 绝不把异常抛给调用方，也不影响 Claude 读数。每跳只做「列目录 + stat」，
 * 命中缓存的文件连一次 `readText` 都不会发生——这条成本约定不能被破。
 */
async function readCodexTrayInputs(
  bridges: Bridges,
  now: number
): Promise<UsageSessionInput[]> {
  try {
    const root = await codexSessionsRoot(bridges.fs);
    const files = await listCodexSessionFiles(bridges.fs, root);
    const cutoff = now - TRAY_LOOKBACK_MS;
    const recent = files.filter((file) => file.mtimeMs >= cutoff);
    if (recent.length === 0) return [];

    const cache = codexParseCacheFor(bridges.fs);
    await cache.load();

    const inputs: UsageSessionInput[] = [];
    for (const file of recent) {
      try {
        let rollout = cache.get(file.path, file.mtimeMs, file.sizeBytes);
        if (!rollout) {
          // 与用量页同一优先序：Rust 预筛行优先，老宿主回退整文件读取。
          const text = bridges.fs.readCodexTokenLines
            ? await bridges.fs.readCodexTokenLines(file.path)
            : await bridges.fs.readText(file.path);
          rollout = await parseCodexRolloutAsync(text);
          cache.set(file.path, file.mtimeMs, file.sizeBytes, rollout);
        }
        const input = codexRolloutToUsageInput(rollout, file.path);
        if (input) inputs.push(input);
      } catch {
        // 单个文件读不动只丢这一份；其余文件与 Claude 侧照常。
      }
    }
    // 落盘只为下一次启动省一次重扫；失败由缓存层自己吞掉，这里不等待它。
    void cache.persist();
    return inputs;
  } catch {
    // 没有 Codex 目录 / 读到一半权限不足：这一来源就是空的，不冒泡。
    return [];
  }
}

/**
 * 驱动菜单栏/托盘读数：列会话（mtime 收窄）→ 解析 → 算读数 → 推给 Rust。
 *
 * 成本约定（改动前先读这条）：**每一跳只做「列目录 + 每文件一次 stat」**，
 * stat 命中 metadata 缓存，**只有 mtime/size 变过的文件才真正解析**（解析缓存
 * 已按这两项校验）。「常驻读数」最容易被骂的就是它偷偷全量扫描，这条不能被破。
 *
 * 触发时机：挂载、每 60 秒、计划（预算分母）变化。开关关闭时连计算也停掉——
 * 不显示就不该继续付扫描的账。
 */
export function useTrayReadout(): void {
  const bridges = useBridges();
  const tray = useTrayBridge();
  const plan = usePlan();
  const alertThreshold = useAlertThreshold();
  const enabled = useTrayEnabled();
  const source = useTraySource();
  const repository = useMemo(() => new SessionRepository(bridges), [bridges]);
  const warnedRef = useRef(false);

  // 托盘是旁路：失败只提示一次，绝不冒泡打断界面（同仓库其它旁路代码的态度）。
  const warnOnce = useCallback((cause: unknown) => {
    if (warnedRef.current) return;
    warnedRef.current = true;
    console.warn("托盘读数推送失败（后续失败不再重复打印）", cause);
  }, []);

  // 开关：挂载时先推一次当前值，之后每次变化都推。
  useEffect(() => {
    try {
      void tray?.setVisible(enabled).catch(warnOnce);
    } catch (cause) {
      warnOnce(cause);
    }
  }, [tray, enabled, warnOnce]);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;

    const push = async () => {
      try {
        const now = Date.now();
        // 只计算当前模式需要的来源：codex 模式连 Claude 会话都不列，
        // claude 模式也不会碰 ~/.codex。
        let claudeInputs: UsageSessionInput[] = [];
        if (source !== "codex") {
          const sessions = await repository.listSessions();
          if (cancelled) return;
          claudeInputs = await readTrayInputs(
            bridges,
            recentSessionsFor(sessions, now)
          );
          if (cancelled) return;
        }
        const codexInputs =
          source === "claude" ? [] : await readCodexTrayInputs(bridges, now);
        if (cancelled) return;
        await tray?.updateReadout(
          buildTrayReadout(
            claudeInputs,
            plan,
            now,
            alertThreshold,
            source,
            codexInputs
          )
        );
      } catch (cause) {
        warnOnce(cause);
      }
    };

    void push();
    const timer = window.setInterval(() => void push(), TRAY_TICK_MS);
    // 卸载必须清掉定时器：常驻读数不能给已经离开的页面继续打点。
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [repository, bridges, tray, enabled, source, plan, alertThreshold, warnOnce]);
}
