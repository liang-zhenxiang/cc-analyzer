import type { Bridges } from "../../api/types";
import { basename } from "../../lib/path";
import {
  CUSTOM_PRICE_KEYS,
  sanitizeCustomModelPrice,
  sanitizeCustomPricing,
  type CustomModelPrice,
  type CustomPricingState,
  type CustomPriceKey
} from "./customPricing";

/**
 * 自定义模型价格的导出 / 导入（Issue #525）。
 *
 * 文件只带 schema / version / exportedAt 与 `{ 模型 id: 四类单价 }`——不含会话
 * 数据、路径或任何其它设置。导入先整体校验文件，再逐条校验模型：文件级问题
 * （坏 JSON、schema / version 不符、models 不是对象）整份拒收；单条非法只跳过
 * 该条并给出原因，不影响其余条目。
 */

export const CUSTOM_PRICING_FILE_SCHEMA = "cc-analyzer.custom-pricing";
export const CUSTOM_PRICING_FILE_VERSION = 1;

export type CustomPricingSkippedEntry = {
  id: string;
  reason: string;
};

export type ParsedCustomPricingFile =
  | {
      ok: true;
      models: Record<string, CustomModelPrice>;
      skipped: CustomPricingSkippedEntry[];
    }
  | { ok: false; error: string };

export type CustomPricingMergeResult = {
  state: CustomPricingState;
  added: number;
  overwritten: number;
  unchanged: number;
  skipped: number;
};

export type CustomPricingExportResult = {
  path: string;
  models: number;
};

export type CustomPricingReadResult =
  | { status: "cancelled" }
  | {
      status: "ok";
      fileName: string;
      models: Record<string, CustomModelPrice>;
      skipped: CustomPricingSkippedEntry[];
    }
  | { status: "error"; fileName: string | null; error: string };

const CUSTOM_PRICE_LABELS: Record<CustomPriceKey, string> = {
  input: "输入",
  output: "输出",
  cacheCreation: "缓存写入",
  cacheRead: "缓存读取"
};

const JSON_FILTER = {
  title: "自定义模型价格",
  filterName: "JSON",
  extensions: ["json"]
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 模型 id 排序：按 UTF-16 码元稳定排序，不依赖 locale。 */
function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function toDate(now: number | Date): Date {
  return now instanceof Date ? now : new Date(now);
}

/** 默认导出文件名：`cc-analyzer-custom-pricing-YYYY-MM-DD.json`（本地日历日）。 */
export function customPricingFileName(now: number | Date = Date.now()): string {
  const date = toDate(now);
  return `cc-analyzer-custom-pricing-${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}.json`;
}

/**
 * 序列化为可交换 JSON：2 空格缩进、末尾换行、模型 id 按码元排序。
 * 只输出四类单价与三个元字段，额外属性不会混进文件。
 */
export function serializeCustomPricing(
  state: CustomPricingState,
  now: number | Date = Date.now()
): string {
  const clean = sanitizeCustomPricing(state);
  const models = Object.create(null) as Record<string, CustomModelPrice>;
  for (const id of Object.keys(clean.models).sort(compareIds)) {
    const price = clean.models[id];
    models[id] = {
      input: price.input,
      output: price.output,
      cacheCreation: price.cacheCreation,
      cacheRead: price.cacheRead
    };
  }
  const document = {
    schema: CUSTOM_PRICING_FILE_SCHEMA,
    version: CUSTOM_PRICING_FILE_VERSION,
    exportedAt: toDate(now).toISOString(),
    models
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

/** 单条非法单价的说明：给用户看的原因，而不是 `undefined` / `NaN`。 */
function describePriceProblem(value: unknown): string {
  if (!isRecord(value)) return "单价不是对象";
  for (const key of CUSTOM_PRICE_KEYS) {
    const raw = value[key];
    const label = CUSTOM_PRICE_LABELS[key];
    if (raw === undefined || raw === null) return `缺少「${label}」单价`;
    if (typeof raw !== "number") return `「${label}」单价不是数字`;
    if (!Number.isFinite(raw)) return `「${label}」单价不是有限数字`;
    if (raw < 0) return `「${label}」单价不能为负数`;
  }
  return "单价不合法";
}

/**
 * 解析一份导入文件。文件级问题整份拒收（返回 `ok: false` 与可读中文原因，
 * 不抛错）；单条非法逐条放进 `skipped`，其余合法条目照常返回。
 */
export function parseCustomPricingFile(text: string): ParsedCustomPricingFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "文件不是有效的 JSON。" };
  }

  if (!isRecord(parsed)) {
    return { ok: false, error: "文件格式不对：顶层应为对象。" };
  }

  if (parsed.schema !== CUSTOM_PRICING_FILE_SCHEMA) {
    return {
      ok: false,
      error: `文件不是自定义模型价格文件：schema 应为 ${CUSTOM_PRICING_FILE_SCHEMA}。`
    };
  }

  if (parsed.version !== CUSTOM_PRICING_FILE_VERSION) {
    const actual =
      typeof parsed.version === "number" || typeof parsed.version === "string"
        ? `（文件为 ${parsed.version}）`
        : "";
    return {
      ok: false,
      error: `不支持的文件版本${actual}：需要 version ${CUSTOM_PRICING_FILE_VERSION}。`
    };
  }

  if (!isRecord(parsed.models)) {
    return { ok: false, error: "文件缺少 models 对象。" };
  }

  const models = Object.create(null) as Record<string, CustomModelPrice>;
  const skipped: CustomPricingSkippedEntry[] = [];

  for (const [rawId, rawPrice] of Object.entries(parsed.models)) {
    const id = rawId.trim();
    if (id === "") {
      skipped.push({ id: rawId, reason: "模型 id 为空" });
      continue;
    }
    const price = sanitizeCustomModelPrice(rawPrice);
    if (price === null) {
      skipped.push({ id, reason: describePriceProblem(rawPrice) });
      continue;
    }
    models[id] = price;
  }

  return { ok: true, models, skipped };
}

function samePrice(a: CustomModelPrice, b: CustomModelPrice): boolean {
  return (
    a.input === b.input &&
    a.output === b.output &&
    a.cacheCreation === b.cacheCreation &&
    a.cacheRead === b.cacheRead
  );
}

/**
 * 合并导入条目到当前状态，不改动 `current` 或 `incoming`。
 * 新 id 新增；同 id 不同价覆盖；同 id 同价计入 unchanged（不算覆盖）。
 * 非法 incoming 条目在这里也会防御性跳过（正常情况下 parse 已过滤）。
 */
export function mergeCustomPricing(
  current: CustomPricingState,
  incoming: Readonly<Record<string, CustomModelPrice>>
): CustomPricingMergeResult {
  const models = Object.create(null) as Record<string, CustomModelPrice>;
  for (const [id, price] of Object.entries(current.models)) {
    models[id] = { ...price };
  }

  let added = 0;
  let overwritten = 0;
  let unchanged = 0;
  let skipped = 0;

  for (const [rawId, rawPrice] of Object.entries(incoming)) {
    const id = rawId.trim();
    if (id === "") {
      skipped += 1;
      continue;
    }
    const price = sanitizeCustomModelPrice(rawPrice);
    if (price === null) {
      skipped += 1;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(models, id)) {
      if (samePrice(models[id], price)) {
        unchanged += 1;
      } else {
        models[id] = price;
        overwritten += 1;
      }
    } else {
      models[id] = price;
      added += 1;
    }
  }

  return { state: { models }, added, overwritten, unchanged, skipped };
}

/**
 * 导出：弹系统保存对话框并写入 JSON。用户取消返回 `null`（不是失败）。
 */
export async function writeCustomPricingFile(
  bridges: Pick<Bridges, "dialog">,
  state: CustomPricingState,
  now: number | Date = Date.now()
): Promise<CustomPricingExportResult | null> {
  const clean = sanitizeCustomPricing(state);
  const contents = serializeCustomPricing(clean, now);
  const path = await bridges.dialog.saveText(customPricingFileName(now), contents, {
    ...JSON_FILTER,
    title: "导出自定义模型价格"
  });
  if (path === null) return null;
  return { path, models: Object.keys(clean.models).length };
}

/**
 * 导入读取：弹打开对话框 → 读文件 → 解析。取消返回 `status: "cancelled"`；
 * 读取或解析失败返回可读中文错误（只带文件名，不带绝对路径）。
 */
export async function readCustomPricingFile(
  bridges: Pick<Bridges, "dialog" | "fs">
): Promise<CustomPricingReadResult> {
  let path: string | null;
  try {
    path = await bridges.dialog.openFile({ ...JSON_FILTER, title: "导入自定义模型价格" });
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

  const parsed = parseCustomPricingFile(text);
  if (!parsed.ok) {
    return { status: "error", fileName, error: `「${fileName}」${parsed.error}` };
  }
  return { status: "ok", fileName, models: parsed.models, skipped: parsed.skipped };
}
