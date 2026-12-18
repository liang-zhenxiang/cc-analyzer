import type { Bridges } from "../../api/types";
import { joinPath, pathSegments } from "../../lib/path";
import {
  normalizeMetadataCache,
  toSessionMeta,
  type MetadataCache,
  type MetadataCacheEntry,
  type SessionMeta
} from "./metadataCache";
import { extractSessionMetadata, METADATA_HEAD_BYTES } from "./metadataScanner";
import { parseJsonlTextAsync } from "./parseJsonl";
import { sessionFactsOf } from "./sessionFacts";
import { sharedSessionParseCache } from "./sessionParseCache";
import { archivedSessions, type ArchiveIndex } from "../archive/archiveIndex";
import { readArchiveIndex } from "../archive/archiveStore";
import {
  ClaudeRootError,
  isMissingPathError,
  resolveClaudeRoot
} from "../onboarding/claudeRoot";

/**
 * v4 → v5：解析层新增请求形状测量与 `pr-link` 消费（Issue #415）。
 * v5 → v6：解析层开始消费 `cost-state`（Issue #422 成本口径分层）。
 * 文件名跟着版本走——旧文件留在磁盘上不会被读，回滚版本时也还能命中旧缓存。
 */
export const METADATA_CACHE_FILE = "meta-cache-v6.json";
const CACHE_NAME = METADATA_CACHE_FILE;
const METADATA_BATCH_SIZE = 16;

export type MetadataScanProgress = {
  done: number;
  total: number;
  batch: SessionMeta[];
};

/**
 * 每个 `SessionRepository` 实例原来各有一把锁，但三个页面实例写的是**同一个**
 * metadata 缓存文件：后写覆盖先写，另一实例的 `readCache` 会看到丢条目的旧内容。
 * 锁按**缓存路径**共享（模块级 Map），同一文件的读改写在所有实例间串行。
 */
const cacheOperationQueues = new Map<string, Promise<void>>();

/** 测试专用：清掉按路径共享的锁链。 */
export function resetCacheOperationQueuesForTest(): void {
  cacheOperationQueues.clear();
}

export class SessionRepository {
  constructor(private readonly bridges: Bridges) {}

  private async withCacheOperation<T>(operation: () => Promise<T>): Promise<T> {
    const path = await this.cachePath();
    const previousOperation = cacheOperationQueues.get(path) ?? Promise.resolve();
    let releaseQueue!: () => void;
    const currentOperation = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    cacheOperationQueues.set(path, currentOperation);

    await previousOperation;
    try {
      return await operation();
    } finally {
      releaseQueue();
      if (cacheOperationQueues.get(path) === currentOperation) {
        cacheOperationQueues.delete(path);
      }
    }
  }

  private async cachePath(): Promise<string> {
    return joinPath(await this.bridges.fs.appDataDir(), CACHE_NAME);
  }

  private async readCache(): Promise<MetadataCache> {
    try {
      const parsed: unknown = JSON.parse(await this.bridges.fs.readText(await this.cachePath()));
      return normalizeMetadataCache(parsed);
    } catch {
      return normalizeMetadataCache(null);
    }
  }

  private async writeCache(cache: MetadataCache): Promise<void> {
    cache.generatedAt = Date.now();
    await this.bridges.fs.writeText(await this.cachePath(), JSON.stringify(cache, null, 2));
  }

  async listSessions(): Promise<SessionMeta[]> {
    return this.withCacheOperation(async () => {
      // 目录来源与开箱引导共用一份解析：用户在引导里改过目录后，会话列表
      // 必须立刻跟着改，而不是继续读默认的 ~/.claude/projects。
      const projectsRoot = await resolveClaudeRoot(this.bridges);
      const cache = await this.readCache();
      let projectEntries;
      try {
        projectEntries = await this.bridges.fs.readDir(projectsRoot);
      } catch (cause) {
        // 根目录读失败是「没装 / 没权限」这类可识别状态，不该以原始错误串
        // 冒到界面上：上层据此决定是引导用户，还是提示权限后重试。
        throw new ClaudeRootError(
          isMissingPathError(cause) ? "missing" : "unreadable",
          projectsRoot,
          cause
        );
      }
      const result: SessionMeta[] = [];

      for (const project of projectEntries.filter((entry) => entry.is_dir)) {
        const projectPath = joinPath(projectsRoot, project.name);
        const files = await this.bridges.fs.readDir(projectPath);

        for (const file of files.filter((entry) => entry.is_file && entry.name.endsWith(".jsonl"))) {
          const path = joinPath(projectPath, file.name);
          const stat = await this.bridges.fs.stat(path);
          const entry = cache.entries[path];

          if (entry && entry.mtimeMs === stat.mtime_ms && entry.sizeBytes === stat.size) {
            result.push(toSessionMeta(path, entry));
            continue;
          }

          result.push({
            path,
            projectLabel: project.name,
            mtimeMs: stat.mtime_ms,
            sizeBytes: stat.size,
            hasRecords: false,
            metadataStatus: "pending"
          });
        }
      }

      // 归档里的会话：Claude Code 已经清理掉的那些，从副本里补回来。
      // 仍存在于 ~/.claude 的会话以源文件为准（归档只是备份，不是第二份真相）。
      // 索引损坏时这里按空处理——它不会让扫描失败，而「归档在不在」由设置面板
      // 的就地状态行负责说清楚（readArchiveIndex 会把 corrupt 标志交回去）。
      let index: ArchiveIndex;
      try {
        index = (await readArchiveIndex(this.bridges)).index;
      } catch {
        index = { version: 1, entries: {} };
      }
      const livePaths = new Set(result.map((session) => session.path));
      const archived = archivedSessions(index, livePaths);

      return [...result, ...archived].sort((a, b) => b.mtimeMs - a.mtimeMs);
    });
  }

  async completeMetadata(
    sessions: SessionMeta[],
    onProgress?: (progress: MetadataScanProgress) => void
  ): Promise<SessionMeta[]> {
    return this.withCacheOperation(async () => {
      const cache = await this.readCache();
      const result = [...sessions];
      let batch: SessionMeta[] = [];
      let done = 0;
      const total = result.filter((session) => session.metadataStatus !== "complete").length;

      for (const [index, session] of result.entries()) {
        if (session.metadataStatus === "complete") continue;

        try {
          const stat = await this.bridges.fs.stat(session.path);
          const head = await this.bridges.fs.readHead(session.path, METADATA_HEAD_BYTES);
          const meta = extractSessionMetadata(head, session.projectLabel);
          const entry: MetadataCacheEntry = {
            mtimeMs: stat.mtime_ms,
            sizeBytes: stat.size,
            meta
          };
          cache.entries[session.path] = entry;
          // `archived` 是**出处**不是元数据（元数据缓存里不存它），但补全这一步
          // 会拿缓存里的字段重建对象，得把它带过去——否则会话在列表里丢掉
          // 「来自归档副本」的标记（端到端抓到的回归）。
          const completed = toSessionMeta(session.path, entry);
          result[index] = session.archived ? { ...completed, archived: true } : completed;
        } catch {
          result[index] = { ...session, metadataStatus: "failed" };
        }

        done += 1;
        batch.push(result[index]);
        if (batch.length < METADATA_BATCH_SIZE) continue;

        onProgress?.({ done, total, batch });
        batch = [];
        await this.writeCache(cache);
      }

      if (batch.length > 0) onProgress?.({ done, total, batch });
      await this.writeCache(cache);
      return result;
    });
  }

  /**
   * 第二阶段：补筛选事实（G2）。
   *
   * 刻意**不**塞进 `completeMetadata`：事实要读全量文本，而元数据只用前
   * 256KB。混在一起会让「一个文件读不动」卡住整个列表的首屏——索引建立
   * 不能阻塞渲染，已扫到的会话必须先出现（端到端门禁用一条永不 resolve 的
   * `readText` 抓着这条不变量）。这一阶段在 `loading=false` 之后跑，逐批
   * 发布；读失败的会话保持无事实，由筛选栏的「已索引 N/M」如实交代。
   */
  async enrichFacts(
    sessions: SessionMeta[],
    onProgress?: (progress: MetadataScanProgress) => void
  ): Promise<SessionMeta[]> {
    return this.withCacheOperation(async () => {
      const cache = await this.readCache();
      const result = [...sessions];
      const indexes = new Map(result.map((session, index) => [session.path, index]));
      const targets = result.filter(
        (session) => session.metadataStatus === "complete" && session.facts === undefined
      );
      const total = targets.length;
      let done = 0;
      let batch: SessionMeta[] = [];

      for (const session of targets) {
        const index = indexes.get(session.path);
        if (index === undefined) continue;
        try {
          // 与用量页/全局搜索共用同一份解析缓存：这里读过，下一趟扫描零 IO。
          const cached = sharedSessionParseCache.get(session.path);
          const parsed =
            cached && cached.mtimeMs === session.mtimeMs && cached.sizeBytes === session.sizeBytes
              ? cached.session
              : await this.bridges.fs
                  .readText(session.path)
                  .then((text) => parseJsonlTextAsync(text, session.path));
          if (parsed !== cached?.session) {
            sharedSessionParseCache.set(session.path, {
              mtimeMs: session.mtimeMs,
              sizeBytes: session.sizeBytes,
              session: parsed
            });
          }
          const facts = sessionFactsOf(parsed, session);
          const entry = cache.entries[session.path];
          if (entry) cache.entries[session.path] = { ...entry, facts };
          result[index] = { ...session, facts };
        } catch {
          // 留空事实：不筛它、也不谎报它「不匹配」。
        }
        done += 1;
        batch.push(result[index]);
        if (batch.length < METADATA_BATCH_SIZE) continue;
        onProgress?.({ done, total, batch });
        batch = [];
        await this.writeCache(cache);
      }

      if (batch.length > 0) onProgress?.({ done, total, batch });
      await this.writeCache(cache);
      return result;
    });
  }

  async importSession(path: string): Promise<SessionMeta> {
    return this.withCacheOperation(async () => {
      const stat = await this.bridges.fs.stat(path);
      const projectLabel = pathSegments(path).at(-2) ?? "导入会话";
      const cache = await this.readCache();

      try {
        const head = await this.bridges.fs.readHead(path, METADATA_HEAD_BYTES);
        const meta = extractSessionMetadata(head, projectLabel);
        const entry: MetadataCacheEntry = {
          mtimeMs: stat.mtime_ms,
          sizeBytes: stat.size,
          meta
        };
        cache.entries[path] = entry;
        await this.writeCache(cache);
        return toSessionMeta(path, entry);
      } catch {
        return {
          path,
          projectLabel,
          mtimeMs: stat.mtime_ms,
          sizeBytes: stat.size,
          hasRecords: true,
          metadataStatus: "failed"
        };
      }
    });
  }
}

export function createSessionRepository(bridges: Bridges): SessionRepository {
  return new SessionRepository(bridges);
}
