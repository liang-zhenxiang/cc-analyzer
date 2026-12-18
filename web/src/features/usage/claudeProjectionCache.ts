import type { FsBridge } from "../../api/types";
import { PersistedParseCache } from "../sessions/persistedParseCache";
import {
  normalizeClaudeProjection,
  type ClaudeProjection
} from "../sessions/parseJsonlProjection";

/**
 * Claude 会话**纯数字投影**的磁盘缓存（Issue #455 第一段）。
 *
 * 与 Codex（Issue #454）不同，`ParsedSession` 含消息正文，整份落盘等于复制
 * 对话内容；这里落的是 `parseJsonlProjection.ts` 的投影——只有数字、分类
 * 与标识符，没有 `text` / `raw` / 工具输入输出 / 压缩摘要正文。
 *
 * 版本号跟着投影口径走：投影字段、派生分类或聚合语义一旦变化，必须同时
 * 把 `CLAUDE_PROJECTION_CACHE_VERSION` 进位，否则旧缓存会以「新代码 + 旧
 * 口径」的方式静默沿用。
 */
export const CLAUDE_PROJECTION_CACHE_FILE = "claude-projection-cache-v1.json";
export const CLAUDE_PROJECTION_CACHE_VERSION = 1;

export function createClaudeProjectionCache(
  fs: FsBridge
): PersistedParseCache<ClaudeProjection> {
  return new PersistedParseCache(fs, {
    fileName: CLAUDE_PROJECTION_CACHE_FILE,
    version: CLAUDE_PROJECTION_CACHE_VERSION,
    normalizeValue: normalizeClaudeProjection
  });
}

/**
 * 按 `bridges.fs` 的实例身份复用同一个缓存：生产里只有一个桥，测试里每个
 * 用例构造自己的假桥——后者不会看到前者的条目。同一宿主上的多次挂载共享
 * 内存条目，不必每次重新读磁盘。
 */
const registry = new WeakMap<FsBridge, PersistedParseCache<ClaudeProjection>>();

export function claudeProjectionCacheFor(
  fs: FsBridge
): PersistedParseCache<ClaudeProjection> {
  const existing = registry.get(fs);
  if (existing) return existing;
  const created = createClaudeProjectionCache(fs);
  registry.set(fs, created);
  return created;
}

/**
 * 清空 Claude 投影缓存（Issue #510）：内存与磁盘一起清。
 *
 * 总是通过 registry 取实例——即使缓存从没被加载过（用户只在设置里点了清理），
 * `PersistedParseCache.clear()` 也会直接把磁盘写回合法空结构，而不是假装
 * 内存为空就完事。返回值表示磁盘是否真的写成功。
 */
export async function clearClaudeProjectionCache(fs: FsBridge): Promise<boolean> {
  return claudeProjectionCacheFor(fs).clear();
}
