import type { FsBridge } from "../../api/types";
import { joinPath } from "../../lib/path";

/**
 * 解析结果的磁盘缓存（Issue #454）。
 *
 * 两层职责分开：
 *
 * - **这一层只做「一个带版本的 JSON 文件 + LRU 上限 + 原子写」**，
 *   不关心里面放的是哪一类可再生数据；
 * - 具体条目形状与校验由 `codexParseCache.ts` 的 `normalizeValue` 决定；
 *   这一层不关心里面放的是 rollout 还是别的可再生数据。
 *
 * 正确性策略与 `metadataCache.ts` 同一套：版本不符整体丢弃、坏 JSON 当空缓存、
 * 单个条目字段不合法就丢这一条。缓存是可再生数据——一次全量重扫永远比
 * 「猜测半截数据是否还能用」安全。
 *
 * 体积策略：按 `JSON.stringify` 的字符数近似计费（缓存内容以 ASCII 数字、
 * 路径和模型名为主，字符数与字节数同量级），超限按 `lastUsedAt` 从旧到新
 * 淘汰。上限 64 MB 是**每个缓存文件**的上限。
 */

/** 单个缓存文件的体积上限（字符数近似，见文件头注释）。 */
export const PARSE_CACHE_MAX_BYTES = 64 * 1024 * 1024;

/**
 * 命中后更新 LRU 时间戳的最小间隔。频繁打开用量页不应每趟都重写几十 MB
 * 的缓存，所以**命中本身不触发落盘**：新的 lastUsedAt 只在下次因内容变化
 * 而写文件时一并带上。缓存是可再生数据，LRU 精度不值得每次启动都付一次
 * 全量写入。
 */
const LRU_TOUCH_INTERVAL_MS = 60_000;

export type PersistedEntry<T> = {
  mtimeMs: number;
  sizeBytes: number;
  /** 最近一次命中这条缓存的时刻；LRU 淘汰的唯一依据。 */
  lastUsedAt: number;
  value: T;
};

type CacheFile<T> = {
  version: number;
  entries: Record<string, PersistedEntry<T>>;
};

export type PersistedParseCacheOptions<T> = {
  /** 应用数据目录下的文件名，例如 `codex-parse-cache-v1.json`。 */
  fileName: string;
  /** 缓存格式版本；与文件内 `version` 不符时整体丢弃。 */
  version: number;
  /**
   * 把磁盘上的 `unknown` 收窄成一条合法条目；返回 null 表示这条不可用。
   * 必须像 `normalizeMetadataCache` 一样**绝不抛错**。
   */
  normalizeValue(value: unknown): T | null;
  maxBytes?: number;
  /** 测试注入用；默认 `Date.now`。 */
  now?: () => number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * 把一个未知的磁盘 JSON 收窄成缓存文件。版本不符 / 结构不对 / 条目非法
 * 都只丢掉对应部分，最终总能返回一个完整的空或部分缓存。
 */
function normalizeCacheFile<T>(
  raw: unknown,
  options: PersistedParseCacheOptions<T>
): Map<string, PersistedEntry<T>> {
  const entries = new Map<string, PersistedEntry<T>>();
  if (!isRecord(raw) || raw.version !== options.version || !isRecord(raw.entries)) {
    return entries;
  }

  for (const [path, rawEntry] of Object.entries(raw.entries)) {
    if (!isRecord(rawEntry)) continue;
    const mtimeMs = nonNegativeNumber(rawEntry.mtimeMs);
    const sizeBytes = nonNegativeNumber(rawEntry.sizeBytes);
    if (mtimeMs === undefined || sizeBytes === undefined) continue;
    const value = options.normalizeValue(rawEntry.value);
    if (value === null) continue;
    entries.set(path, {
      mtimeMs,
      sizeBytes,
      lastUsedAt: nonNegativeNumber(rawEntry.lastUsedAt) ?? 0,
      value
    });
  }

  return entries;
}

function entrySize<T>(path: string, entry: PersistedEntry<T>): number {
  return JSON.stringify([path, entry]).length;
}

export class PersistedParseCache<T> {
  private entries = new Map<string, PersistedEntry<T>>();
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private dirty = false;
  private persistChain: Promise<void> = Promise.resolve();
  private readonly maxBytes: number;
  private readonly now: () => number;

  constructor(
    private readonly fs: FsBridge,
    private readonly options: PersistedParseCacheOptions<T>
  ) {
    this.maxBytes = options.maxBytes ?? PARSE_CACHE_MAX_BYTES;
    this.now = options.now ?? Date.now;
  }

  /**
   * 只读磁盘一次。并发调用共享同一个 Promise；失败（文件不存在、权限、
   * 坏 JSON）都按空缓存继续，扫描本身不受影响。
   */
  async load(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;

    this.loadPromise = (async () => {
      try {
        const path = joinPath(await this.fs.appDataDir(), this.options.fileName);
        const raw: unknown = JSON.parse(await this.fs.readText(path));
        this.entries = normalizeCacheFile(raw, this.options);
        if (this.trimToBudget()) this.dirty = true;
      } catch {
        // 首次运行没有文件；坏 JSON / 读不动都等价于「没有缓存」。
        this.entries = new Map();
      } finally {
        this.loaded = true;
        this.loadPromise = null;
      }
    })();

    return this.loadPromise;
  }

  /** 命中返回条目值；mtime 或 size 任一不符都视为未命中。 */
  get(path: string, mtimeMs: number, sizeBytes: number): T | undefined {
    const entry = this.entries.get(path);
    if (!entry || entry.mtimeMs !== mtimeMs || entry.sizeBytes !== sizeBytes) {
      return undefined;
    }
    const now = this.now();
    if (now - entry.lastUsedAt >= LRU_TOUCH_INTERVAL_MS) {
      entry.lastUsedAt = now;
    }
    return entry.value;
  }

  /** 写入 / 覆盖一条。只有内容变化才标记为待落盘；命中不重写文件。 */
  set(path: string, mtimeMs: number, sizeBytes: number, value: T): void {
    this.entries.set(path, {
      mtimeMs,
      sizeBytes,
      lastUsedAt: this.now(),
      value
    });
    this.dirty = true;
  }

  /**
   * 把当前内容写到磁盘。写失败不会抛给扫描：保留 dirty 标记，下一次扫描
   * 再试一次。多次调用按顺序串行，后一次写的是调用时刻的快照。
   */
  async persist(): Promise<void> {
    if (!this.dirty) return this.persistChain;
    this.dirty = false;

    let contents: string;
    try {
      contents = JSON.stringify(this.snapshot());
    } catch {
      // 条目里只有数字、字符串与普通对象；万一出现无法序列化的值，
      // 也不能让一次缓存写入把扫描流程带崩。
      this.dirty = true;
      return this.persistChain;
    }

    this.persistChain = this.persistChain.then(async () => {
      try {
        const path = joinPath(await this.fs.appDataDir(), this.options.fileName);
        if (this.fs.writeTextAtomic) {
          await this.fs.writeTextAtomic(path, contents);
        } else {
          // 老宿主 / 测试假桥：退化为普通写。正确性不受影响，只是失去
          // 「进程中断不留下半截文件」这一层保护。
          await this.fs.writeText(path, contents);
        }
      } catch {
        this.dirty = true;
      }
    });

    return this.persistChain;
  }

  /**
   * 清空内存条目并把磁盘上的文件写回合法的空缓存（Issue #510）。
   *
   * 与 `persist()` 不同，这里**即使内存里没有标记 dirty 也会写盘**：设置页可能
   * 在缓存从未被加载过的情况下清理它（例如只打开过设置、没打开过用量页），
   * 此时磁盘上仍可能有上一次运行留下的旧文件。写盘同样优先走原子写。
   *
   * 写失败不抛给调用方，而是返回 `false`——清理是旁路操作，不能把设置面板
   * 带崩；调用方据此展示可读的错误提示。先等待正在进行的落盘链，确保旧的
   * 快照不会在清空之后才落到磁盘上。
   */
  async clear(): Promise<boolean> {
    if (this.loadPromise) {
      try {
        await this.loadPromise;
      } catch {
        // load() 自己已经吞过错误；这里只是保证清空发生在读取之后。
      }
    }
    this.entries = new Map();
    this.dirty = false;
    const contents = JSON.stringify({
      version: this.options.version,
      entries: {}
    });

    let ok = false;
    const previous = this.persistChain;
    this.persistChain = previous.then(async () => {
      try {
        const path = joinPath(await this.fs.appDataDir(), this.options.fileName);
        if (this.fs.writeTextAtomic) {
          await this.fs.writeTextAtomic(path, contents);
        } else {
          await this.fs.writeText(path, contents);
        }
        // 如果清空之后扫描又写入了新条目，保留 dirty，让下一次 persist 把它们落盘。
        if (this.entries.size === 0) this.dirty = false;
        ok = true;
      } catch {
        ok = false;
      }
    });
    await this.persistChain;
    return ok;
  }

  /** 测试与诊断用：当前内存条目数。 */
  size(): number {
    return this.entries.size;
  }

  /** 测试与诊断用：当前条目的近似体积（字符数）。 */
  estimatedBytes(): number {
    let total = 0;
    for (const [path, entry] of this.entries) total += entrySize(path, entry);
    return total;
  }

  /** 淘汰到上限内并折成可序列化的文件对象。 */
  private snapshot(): CacheFile<T> {
    this.trimToBudget();
    return {
      version: this.options.version,
      entries: Object.fromEntries(this.entries)
    };
  }

  /**
   * 按 LRU 淘汰到上限内：从最旧的条目开始移除，直到总量回到上限以内。
   * 单条就超过上限的条目也会被移除——留一条「永远放不下的」只会让下一次
   * 写入重复做同样的淘汰。
   */
  private trimToBudget(): boolean {
    if (this.entries.size === 0) return false;
    const sorted = [...this.entries.entries()].sort(
      (a, b) => a[1].lastUsedAt - b[1].lastUsedAt
    );
    let total = 0;
    const sizes = sorted.map(([path, entry]) => {
      const size = entrySize(path, entry);
      total += size;
      return size;
    });

    let firstKept = 0;
    while (total > this.maxBytes && firstKept < sorted.length) {
      total -= sizes[firstKept];
      firstKept += 1;
    }

    const changed = firstKept > 0;
    if (changed) this.entries = new Map(sorted.slice(firstKept));
    return changed;
  }
}
