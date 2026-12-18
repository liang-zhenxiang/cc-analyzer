import type { Bridges, DirEntry, FsBridge, StatInfo } from "../../api/types";
import { joinPath } from "../../lib/path";
import { archiveRootOf } from "../archive/archiveIndex";
import { METADATA_CACHE_VERSION } from "../sessions/metadataCache";
import { METADATA_CACHE_FILE } from "../sessions/sessionRepository";
import {
  CLAUDE_PROJECTION_CACHE_FILE,
  CLAUDE_PROJECTION_CACHE_VERSION,
  clearClaudeProjectionCache
} from "../usage/claudeProjectionCache";
import {
  CODEX_PARSE_CACHE_FILE,
  CODEX_PARSE_CACHE_VERSION,
  clearCodexParseCache
} from "../usage/codexParseCache";

/**
 * 本地数据管理（Issue #510）：只读统计三个可再生缓存与本地归档的占用，
 * 并允许清理三个缓存。
 *
 * 边界：
 * - 只碰这三个缓存文件，以及以只读方式递归遍历归档目录；不删除任何文件，
 *   更不会碰原始会话日志或归档副本。
 * - 所有失败（文件不存在、权限、坏 JSON、读目录失败）都降级成「无 / 0」，
 *   不抛给设置面板。
 * - 纯统计与桥接分离：`readLocalDataUsage` / `clearLocalCache` 只依赖
 *   `Bridges["fs"]`，测试用假文件系统即可覆盖全部路径。
 */

export type LocalCacheKind = "projection" | "codex" | "meta";
export type LocalCacheId = LocalCacheKind;

export type LocalCacheFile = {
  id: LocalCacheId;
  label: string;
  fileName: string;
  kind: LocalCacheKind;
};

export type LocalCacheUsage = LocalCacheFile & {
  /** 磁盘占用字节数；`null` 表示文件不存在（或已清空为空缓存）。 */
  bytes: number | null;
};

export type ArchiveUsage = {
  bytes: number;
  files: number;
  /** 归档目录是否存在；不存在时与空目录都以「尚未归档」展示。 */
  exists: boolean;
};

export type LocalDataUsage = {
  caches: LocalCacheUsage[];
  archive: ArchiveUsage;
};

export type ClearLocalCacheResult = { ok: true } | { ok: false; error: string };

/** 归档目录递归深度上限：目录布局只有 `<项目>/<会话>.jsonl`，深度保护只防异常结构。 */
const MAX_ARCHIVE_DEPTH = 16;

/**
 * 空缓存文件都是极小的 JSON（`{"version":1,"entries":{}}` 26 字节；元数据缓存
 * 带 `generatedAt` 也只有数十字节）。只有不超过这个阈值的文件才值得读出来确认
 * 「是不是空缓存」——几十 MB 的正常缓存在这里仍然只做一次 `stat`。
 */
const EMPTY_CACHE_CHECK_MAX_BYTES = 512;

const CACHE_VERSIONS: Record<LocalCacheKind, number> = {
  projection: CLAUDE_PROJECTION_CACHE_VERSION,
  codex: CODEX_PARSE_CACHE_VERSION,
  meta: METADATA_CACHE_VERSION
};

const CACHE_FILES: readonly LocalCacheFile[] = [
  {
    id: "projection",
    label: "会话投影缓存",
    fileName: CLAUDE_PROJECTION_CACHE_FILE,
    kind: "projection"
  },
  {
    id: "codex",
    label: "Codex 解析缓存",
    fileName: CODEX_PARSE_CACHE_FILE,
    kind: "codex"
  },
  {
    id: "meta",
    label: "元数据缓存",
    fileName: METADATA_CACHE_FILE,
    kind: "meta"
  }
];

/** 三个可清理的缓存文件；顺序即设置页展示顺序。 */
export function cacheFiles(): LocalCacheFile[] {
  return CACHE_FILES.map((file) => ({ ...file }));
}

/**
 * 字节格式化（中文语境：数字与单位之间留空格；B 取整，KB / MB / GB 保留一位小数）。
 * 非法 / 负数按 0 B 处理——这里不该出现假数字。
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 清理后的文件是合法的空缓存，而不是「文件不存在」；展示时把它等价于不存在，
 * 否则清理成功后仍会显示二十几字节的占用，像是没清干净。
 *
 * 只在文件很小时尝试读取并解析：大文件只 `stat`，读取失败 / 不是空缓存都按
 * 「有占用」返回，宁可显示大小也不把一次读失败说成「已经没有缓存」。
 */
async function isClearedEmptyCache(
  fs: FsBridge,
  path: string,
  size: number,
  version: number
): Promise<boolean> {
  if (size > EMPTY_CACHE_CHECK_MAX_BYTES) return false;
  try {
    const parsed: unknown = JSON.parse(await fs.readText(path));
    if (!isRecord(parsed) || parsed.version !== version || !isRecord(parsed.entries)) {
      return false;
    }
    return Object.keys(parsed.entries).length === 0;
  } catch {
    return false;
  }
}

async function readCacheUsage(
  fs: FsBridge,
  appDataDir: string,
  file: LocalCacheFile
): Promise<LocalCacheUsage> {
  const path = joinPath(appDataDir, file.fileName);
  try {
    const info: StatInfo = await fs.stat(path);
    const size =
      info && typeof info.size === "number" && Number.isFinite(info.size) && info.size >= 0
        ? info.size
        : null;
    if (size === null) return { ...file, bytes: null };
    if (await isClearedEmptyCache(fs, path, size, CACHE_VERSIONS[file.kind])) {
      return { ...file, bytes: null };
    }
    return { ...file, bytes: size };
  } catch {
    return { ...file, bytes: null };
  }
}

function safeEntryName(entry: DirEntry): string | null {
  if (!isRecord(entry)) return null;
  const name = entry.name;
  if (typeof name !== "string" || name.length === 0) return null;
  // 真实 readDir 返回的只是单个文件名；带路径分隔符或 . / .. 的名字一律跳过，
  // 避免把统计遍历带出归档目录。
  if (name === "." || name === ".." || /[\\/]/.test(name)) return null;
  return name;
}

async function walkArchiveEntries(
  fs: FsBridge,
  directory: string,
  entries: readonly DirEntry[],
  depth: number,
  totals: { bytes: number; files: number }
): Promise<void> {
  if (depth > MAX_ARCHIVE_DEPTH) return;
  for (const entry of entries) {
    const name = safeEntryName(entry);
    if (name === null) continue;
    const child = joinPath(directory, name);

    if (entry.is_file) {
      try {
        const info: StatInfo = await fs.stat(child);
        if (
          !info ||
          typeof info.size !== "number" ||
          !Number.isFinite(info.size) ||
          info.size < 0
        ) {
          continue;
        }
        totals.bytes += info.size;
        totals.files += 1;
      } catch {
        // 读不动的条目跳过；不放一个假 0 字节文件进总数。
      }
      continue;
    }

    if (entry.is_dir) {
      let children: DirEntry[];
      try {
        children = await fs.readDir(child);
      } catch {
        continue;
      }
      if (!Array.isArray(children)) continue;
      await walkArchiveEntries(fs, child, children, depth + 1, totals);
    }
  }
}

async function readArchiveUsage(fs: FsBridge, appDataDir: string): Promise<ArchiveUsage> {
  const root = archiveRootOf(appDataDir);
  let entries: DirEntry[];
  try {
    entries = await fs.readDir(root);
  } catch {
    return { bytes: 0, files: 0, exists: false };
  }
  if (!Array.isArray(entries)) {
    return { bytes: 0, files: 0, exists: false };
  }
  const totals = { bytes: 0, files: 0 };
  await walkArchiveEntries(fs, root, entries, 0, totals);
  return { ...totals, exists: true };
}

/**
 * 读取三个缓存文件与归档目录的占用。任何单项失败都只影响该项并降级为
 * 「不存在 / 0」，整体永不 reject。
 */
export async function readLocalDataUsage(
  bridges: Pick<Bridges, "fs">
): Promise<LocalDataUsage> {
  let appDataDir: string;
  try {
    appDataDir = await bridges.fs.appDataDir();
  } catch {
    return {
      caches: cacheFiles().map((file) => ({ ...file, bytes: null })),
      archive: { bytes: 0, files: 0, exists: false }
    };
  }

  const caches: LocalCacheUsage[] = [];
  for (const file of cacheFiles()) {
    caches.push(await readCacheUsage(bridges.fs, appDataDir, file));
  }
  const archive = await readArchiveUsage(bridges.fs, appDataDir);
  return { caches, archive };
}

function writeFailureText(file: LocalCacheFile): string {
  return `清理「${file.label}」失败：无法写入 ${file.fileName}，请检查应用数据目录的读写权限。`;
}

/**
 * 清理单个可再生缓存。返回可读错误而不是抛异常——设置面板据此就地提示。
 *
 * 三个缓存都只写回合法空结构，不删除文件、更不碰其它路径：
 * - projection / codex：通过各自的 registry 取实例并调用 `clear()`，未加载过
 *   的实例也会写盘；
 * - meta：`{ version: 6, generatedAt: <ISO 时间>, entries: {} }`，`normalizeMetadataCache`
 *   会把它当作空缓存接受（它只校验 version 与 entries）。
 */
export async function clearLocalCache(
  bridges: Pick<Bridges, "fs">,
  id: LocalCacheId
): Promise<ClearLocalCacheResult> {
  const file = CACHE_FILES.find((item) => item.id === id);
  if (!file) return { ok: false, error: "清理失败：未知的缓存项。" };

  try {
    if (file.kind === "projection") {
      const ok = await clearClaudeProjectionCache(bridges.fs);
      return ok ? { ok: true } : { ok: false, error: writeFailureText(file) };
    }
    if (file.kind === "codex") {
      const ok = await clearCodexParseCache(bridges.fs);
      return ok ? { ok: true } : { ok: false, error: writeFailureText(file) };
    }

    const appDataDir = await bridges.fs.appDataDir();
    const path = joinPath(appDataDir, file.fileName);
    const contents = JSON.stringify({
      version: METADATA_CACHE_VERSION,
      generatedAt: new Date().toISOString(),
      entries: {}
    });
    if (bridges.fs.writeTextAtomic) {
      await bridges.fs.writeTextAtomic(path, contents);
    } else {
      await bridges.fs.writeText(path, contents);
    }
    return { ok: true };
  } catch {
    return { ok: false, error: writeFailureText(file) };
  }
}
