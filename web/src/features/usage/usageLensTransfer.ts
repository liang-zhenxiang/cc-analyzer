import type { Bridges } from "../../api/types";
import { basename } from "../../lib/path";
import {
  MAX_LENS_NAME_LENGTH,
  MAX_LENS_VIEWS,
  USAGE_SECTIONS,
  addLensView,
  type LensStore
} from "./usageLens";

/**
 * 保存的视角导出 / 导入（Issue #529）。
 *
 * 文件只带 schema / version / exportedAt 与 `views: [{ name, sections }]`——
 * 不含本机视角 id、当前激活项、路径或任何会话数据。导入先整体校验文件，
 * 再逐条校验视角：文件级问题（坏 JSON、顶层非对象、schema / version 不符、
 * views 非数组）整份拒收；单条非法只跳过该条并给出原因，不影响其余条目。
 */

export const USAGE_LENS_FILE_SCHEMA = "cc-analyzer.usage-lens";
export const USAGE_LENS_FILE_VERSION = 1;

export type UsageLensFileView = {
  name: string;
  sections: string[];
};

export type UsageLensSkippedEntry = {
  name: string;
  reason: string;
};

export type ParsedUsageLensFile =
  | { ok: true; views: UsageLensFileView[]; skipped: UsageLensSkippedEntry[] }
  | { ok: false; error: string };

export type UsageLensMergeResult = {
  store: LensStore;
  added: number;
  existing: number;
  skipped: number;
  overflow: number;
};

export type UsageLensWriteResult =
  | { status: "cancelled" }
  | { status: "ok"; path: string; views: number }
  | { status: "error"; error: string };

export type UsageLensReadResult =
  | { status: "cancelled" }
  | {
      status: "ok";
      fileName: string;
      views: UsageLensFileView[];
      skipped: UsageLensSkippedEntry[];
    }
  | { status: "error"; fileName: string | null; error: string };

const JSON_FILTER = {
  filterName: "JSON",
  extensions: ["json"]
};

/** 已知板块 id → 页面出现顺序；序列化与导入都按它输出，结果与输入顺序无关。 */
const SECTION_ORDER: ReadonlyMap<string, number> = new Map(
  USAGE_SECTIONS.map((section, index) => [section.id, index])
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function toDate(now: number | Date): Date {
  return now instanceof Date ? now : new Date(now);
}

/**
 * 过滤未知板块 id、去重，并按 `USAGE_SECTIONS` 的页面顺序排序。
 * 空数组是合法结果（视角一个板块都没勾）。
 */
function normalizeFileSections(raw: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const sections: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string" || !SECTION_ORDER.has(value) || seen.has(value)) continue;
    seen.add(value);
    sections.push(value);
  }
  sections.sort((a, b) => (SECTION_ORDER.get(a) ?? 0) - (SECTION_ORDER.get(b) ?? 0));
  return sections;
}

/** 导出视图清单：名字 trim、空名字跳过、板块只留已知 id 并按页面顺序。 */
function exportViewsOf(store: LensStore): UsageLensFileView[] {
  const views: UsageLensFileView[] = [];
  for (const view of store.views) {
    const name = view.name.trim();
    if (name === "") continue;
    views.push({ name, sections: normalizeFileSections(view.sections) });
  }
  return views;
}

/** 默认导出文件名：`cc-analyzer-usage-lenses-YYYY-MM-DD.json`（本地日历日）。 */
export function usageLensFileName(now: number | Date = Date.now()): string {
  const date = toDate(now);
  return `cc-analyzer-usage-lenses-${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}.json`;
}

/**
 * 序列化为可交换 JSON：2 空格缩进、末尾换行；视角按存储顺序、板块按页面顺序。
 * 只输出视角名与已知板块 id，本机 id / activeId / 额外属性不会混进文件。
 */
export function serializeUsageLenses(store: LensStore, now: number | Date = Date.now()): string {
  const document = {
    schema: USAGE_LENS_FILE_SCHEMA,
    version: USAGE_LENS_FILE_VERSION,
    exportedAt: toDate(now).toISOString(),
    views: exportViewsOf(store)
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

/**
 * 解析一份导入文件。文件级问题整份拒收（返回 `ok: false` 与可读中文原因，
 * 不抛错）；单条非法逐条放进 `skipped`，其余合法视角照常返回。
 */
export function parseUsageLensFile(text: string): ParsedUsageLensFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "文件不是有效的 JSON。" };
  }

  if (!isRecord(parsed)) {
    return { ok: false, error: "文件格式不对：顶层应为对象。" };
  }

  if (parsed.schema !== USAGE_LENS_FILE_SCHEMA) {
    return {
      ok: false,
      error: `文件不是保存的视角文件：schema 应为 ${USAGE_LENS_FILE_SCHEMA}。`
    };
  }

  if (parsed.version !== USAGE_LENS_FILE_VERSION) {
    const actual =
      typeof parsed.version === "number" || typeof parsed.version === "string"
        ? `（文件为 ${parsed.version}）`
        : "";
    return {
      ok: false,
      error: `不支持的文件版本${actual}：需要 version ${USAGE_LENS_FILE_VERSION}。`
    };
  }

  if (!Array.isArray(parsed.views)) {
    return { ok: false, error: "文件格式不对：views 应为数组。" };
  }

  const views: UsageLensFileView[] = [];
  const skipped: UsageLensSkippedEntry[] = [];
  const seenNames = new Set<string>();

  for (const item of parsed.views) {
    if (!isRecord(item)) {
      skipped.push({ name: "", reason: "条目不是对象" });
      continue;
    }
    if (typeof item.name !== "string") {
      skipped.push({ name: "", reason: "视角名不是字符串" });
      continue;
    }
    const name = item.name.trim();
    if (name === "") {
      skipped.push({ name: "", reason: "视角名为空" });
      continue;
    }
    if (name.length > MAX_LENS_NAME_LENGTH) {
      skipped.push({ name, reason: `视角名超过 ${MAX_LENS_NAME_LENGTH} 字` });
      continue;
    }
    if (!Array.isArray(item.sections)) {
      skipped.push({ name, reason: "sections 不是数组" });
      continue;
    }
    const sections = normalizeFileSections(item.sections);
    // 空数组是合法视角（用户可能真的一个板块都没勾）；但原本列了板块却一个
    // 都不认识，多半是别的版本 / 改坏的文件——如实跳过，别静默变成空视角。
    if (item.sections.length > 0 && sections.length === 0) {
      skipped.push({ name, reason: "没有可识别的板块" });
      continue;
    }
    if (seenNames.has(name)) {
      skipped.push({ name, reason: "与文件内前面的视角重名" });
      continue;
    }
    seenNames.add(name);
    views.push({ name, sections });
  }

  return { ok: true, views, skipped };
}

/**
 * 合并导入条目到当前 store，不覆盖已有视角（同名 trim 后区分大小写）。
 * 新视角沿用 `addLensView` 的 id 生成与校验；达到上限后其余计入 `overflow`。
 * `activeId` 保持不变；不改动 `store` 或 `incoming`。没有新增时返回原 store。
 */
export function mergeUsageLenses(
  store: LensStore,
  incoming: readonly UsageLensFileView[]
): UsageLensMergeResult {
  const names = new Set(store.views.map((view) => view.name.trim()));
  let next = store;
  let added = 0;
  let existing = 0;
  let skipped = 0;
  let overflow = 0;

  for (const item of incoming as readonly unknown[]) {
    if (!isRecord(item)) {
      skipped += 1;
      continue;
    }
    if (typeof item.name !== "string" || !Array.isArray(item.sections)) {
      skipped += 1;
      continue;
    }
    const name = item.name.trim();
    if (name === "" || name.length > MAX_LENS_NAME_LENGTH) {
      skipped += 1;
      continue;
    }
    if (names.has(name)) {
      existing += 1;
      continue;
    }
    const sections = normalizeFileSections(item.sections);
    if (item.sections.length > 0 && sections.length === 0) {
      skipped += 1;
      continue;
    }
    if (next.views.length >= MAX_LENS_VIEWS) {
      overflow += 1;
      continue;
    }
    const candidate = addLensView(next, { name, sections });
    if (candidate === next) {
      skipped += 1;
      continue;
    }
    next = candidate;
    names.add(name);
    added += 1;
  }

  return { store: added > 0 ? next : store, added, existing, skipped, overflow };
}

/**
 * 导出：弹系统保存对话框并写入 JSON。用户取消返回 `cancelled`（不是失败）；
 * 写失败只给可读原因，不把可能含绝对路径的宿主错误原样交出去。
 */
export async function writeUsageLensesFile(
  bridges: Pick<Bridges, "dialog">,
  store: LensStore,
  now: number | Date = Date.now()
): Promise<UsageLensWriteResult> {
  const contents = serializeUsageLenses(store, now);
  const views = exportViewsOf(store).length;
  let path: string | null;
  try {
    path = await bridges.dialog.saveText(usageLensFileName(now), contents, {
      title: "导出保存的视角",
      ...JSON_FILTER
    });
  } catch {
    return { status: "error", error: "无法写入所选文件，请检查保存位置是否可写。" };
  }
  if (path === null) return { status: "cancelled" };
  return { status: "ok", path, views };
}

/**
 * 导入读取：弹打开对话框 → 读文件 → 解析。取消返回 `status: "cancelled"`；
 * 读取或解析失败返回可读中文错误（只带文件名，不带绝对路径）。
 */
export async function readUsageLensesFile(
  bridges: Pick<Bridges, "dialog" | "fs">
): Promise<UsageLensReadResult> {
  let path: string | null;
  try {
    path = await bridges.dialog.openFile({ title: "导入保存的视角", ...JSON_FILTER });
  } catch {
    return { status: "error", fileName: null, error: "无法打开文件选择对话框。" };
  }
  if (path === null) return { status: "cancelled" };

  const fileName = basename(path) || "所选文件";
  let text: string;
  try {
    text = await bridges.fs.readText(path);
  } catch {
    return {
      status: "error",
      fileName,
      error: `读取「${fileName}」失败：文件不存在或无法读取。`
    };
  }

  const parsed = parseUsageLensFile(text);
  if (!parsed.ok) {
    return { status: "error", fileName, error: `「${fileName}」${parsed.error}` };
  }
  return { status: "ok", fileName, views: parsed.views, skipped: parsed.skipped };
}
