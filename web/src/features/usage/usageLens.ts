import { useSyncExternalStore } from "react";

/**
 * 用量页「保存的视角」（Issue #481）。
 *
 * 用量页的板块越叠越多，但每个人真正关心的通常只有其中几块。视角就是一份
 * **本机的显示清单**：勾住若干板块并起个名字，激活后页面只渲染这些板块
 * （按页面原有顺序），其余不渲染；没有激活视角时行为与从前完全一致。
 *
 * 三条边界：
 * - 只影响「哪些板块显示」，不改任何面板的 props、口径与数据；
 * - 只写 `localStorage`，不上传、不联网、不新增 Tauri 命令；
 * - 板块清单只有 `USAGE_SECTIONS` 这一份，页面里的 `<LensSlot>` 必须与它
 *   一一对应（名字是给人读的，id 是给存储用的稳定键）。
 */

export type UsageSection = { id: string; name: string };

/**
 * 用量档的顶层板块，**按页面出现顺序**排列——编辑区的 checklist 直接照这个
 * 顺序渲染，用户读到的顺序就是页面上滚动的顺序。
 *
 * 「按行钉」的板块只登记一行：它们对应页面上并排的多个面板（例如指纹雷达 +
 * 工作习惯），这些面板共用同一个 id。这样隐藏时整行一起离场，不会在网格里
 * 留下半格空洞。
 */
export const USAGE_SECTIONS: readonly UsageSection[] = [
  { id: "briefing", name: "晨报" },
  { id: "time-capsule", name: "时间胶囊" },
  { id: "insights", name: "值得注意的变化" },
  { id: "workflow-checkup", name: "工作流体检" },
  { id: "billing", name: "计费卡" },
  { id: "kpi", name: "KPI 读数" },
  { id: "story-log", name: "故事线" },
  { id: "weekly-digest", name: "周战报" },
  { id: "cross-source", name: "跨来源对比" },
  { id: "cross-timeline", name: "跨来源时间轴" },
  { id: "session-compare", name: "会话对比" },
  { id: "cost-attribution", name: "成本归因" },
  { id: "distribution-row", name: "每日消耗 · 项目分布" },
  { id: "cost-composition", name: "模型成本趋势" },
  { id: "project-cards", name: "项目卡片" },
  { id: "tag-center", name: "标签中心" },
  { id: "fingerprint-habits", name: "指纹雷达 · 工作习惯" },
  { id: "usage-calendar", name: "消耗日历" },
  { id: "cost-heatmap", name: "成本热点日历" },
  { id: "session-gantt", name: "会话甘特" },
  { id: "model-row", name: "按模型分布 · 模型跷跷板" },
  { id: "flow", name: "Token 流向" },
  { id: "activity-shape", name: "活跃时段 · 会话形状" },
  { id: "setup-tax", name: "请求固定开销" },
  { id: "tool-census", name: "工具与 Skill 普查" },
  { id: "compaction", name: "压缩统计" }
] as const;

/** 已知板块 id 的集合——读存储时用它过滤掉改版后不存在的旧 id。 */
const SECTION_IDS: ReadonlySet<string> = new Set(USAGE_SECTIONS.map((section) => section.id));

export type LensView = {
  id: string;
  name: string;
  /** 只保存已知板块 id；顺序无关，页面按自己的顺序渲染。 */
  sections: string[];
};

export type LensStore = {
  views: LensView[];
  activeId: string | null;
};

export const LENS_STORAGE_KEY = "cca-usage-lens-v1";
export const MAX_LENS_VIEWS = 8;
export const MAX_LENS_NAME_LENGTH = 24;

export function emptyLensStore(): LensStore {
  return { views: [], activeId: null };
}

/** 板块 id 去重 + 过滤未知项。存储里的旧 id 直接丢弃，不报错、不占位。 */
function normalizeSections(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const sections: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string" || !SECTION_IDS.has(value) || seen.has(value)) continue;
    seen.add(value);
    sections.push(value);
  }
  return sections;
}

/**
 * 读存储时的名字归一：trim 后截到 24 字。
 *
 * 与创建时的处理**有意不同**：创建时超过 24 字直接拒绝（用户在界面里改短即
 * 可）；读存储时截断而不是丢弃，因为那是旧版本或手工改坏的存量数据，为一个
 * 超长名字丢掉整个视角（连同勾好的板块）代价太大。
 */
function normalizeStoredName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().slice(0, MAX_LENS_NAME_LENGTH);
}

/**
 * 校验任意值并折成合法 store。坏 JSON 的解析失败由 `readLensStore` 兜住，
 * 这里只处理「JSON 合法但形状不对」：未知字段忽略，坏条目逐条丢弃。
 */
export function parseLensStore(raw: unknown): LensStore {
  if (typeof raw !== "object" || raw === null) return emptyLensStore();
  const record = raw as Record<string, unknown>;
  const views: LensView[] = [];
  const ids = new Set<string>();
  if (Array.isArray(record.views)) {
    for (const item of record.views) {
      if (views.length >= MAX_LENS_VIEWS) break;
      if (typeof item !== "object" || item === null) continue;
      const candidate = item as Record<string, unknown>;
      const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
      const name = normalizeStoredName(candidate.name);
      if (!id || !name || ids.has(id)) continue;
      ids.add(id);
      views.push({ id, name, sections: normalizeSections(candidate.sections) });
    }
  }
  const activeId =
    typeof record.activeId === "string" && ids.has(record.activeId) ? record.activeId : null;
  return { views, activeId };
}

/** 读不到（无存储 / 坏 JSON / 隐私模式）一律当作「没有视角」。 */
export function readLensStore(): LensStore {
  try {
    if (typeof localStorage === "undefined") return emptyLensStore();
    const raw = localStorage.getItem(LENS_STORAGE_KEY);
    if (raw === null) return emptyLensStore();
    return parseLensStore(JSON.parse(raw));
  } catch {
    return emptyLensStore();
  }
}

/** 写失败不抛：视角是便利功能，存储不可用不该让页面崩掉。 */
export function writeLensStore(store: LensStore): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(LENS_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // 持久化可选：本次会话内的视角仍然生效。
  }
}

/** 创建时的名字校验：trim 后必须 1–24 字；不合格返回 null（不落盘）。 */
function normalizeNewName(raw: string): string | null {
  const name = raw.trim();
  if (name.length === 0 || name.length > MAX_LENS_NAME_LENGTH) return null;
  return name;
}

/**
 * 视角 id 只在本机存储里使用，不暴露给用户。重名允许，id 必须唯一——
 * 用自增序号 + 冲突检查，避免同一毫秒连续保存两次（`Date.now()` 会撞）。
 */
let idSequence = 0;

function nextViewId(views: readonly LensView[]): string {
  const used = new Set(views.map((view) => view.id));
  let id = "";
  do {
    idSequence += 1;
    id = `lens-${idSequence}`;
  } while (used.has(id));
  return id;
}

/**
 * 追加一个视角但不改变当前激活项——导入合并（Issue #529）用它，保证 id
 * 生成与名字 / 板块校验只有一份实现。名字非法 / 视角已满时原样返回。
 */
export function addLensView(
  store: LensStore,
  input: { name: string; sections: readonly string[] }
): LensStore {
  const name = normalizeNewName(input.name);
  if (name === null || store.views.length >= MAX_LENS_VIEWS) return store;
  const view: LensView = {
    id: nextViewId(store.views),
    name,
    sections: normalizeSections(input.sections)
  };
  return { views: [...store.views, view], activeId: store.activeId };
}

/**
 * 保存一个新视角并立即激活它——「保存了却看不到变化」会让人以为没保存成功。
 * 名字非法 / 视角已满时原样返回（引用相等，调用方据此提示错误）。
 */
export function createLensView(
  store: LensStore,
  input: { name: string; sections: readonly string[] }
): LensStore {
  const next = addLensView(store, input);
  if (next === store) return store;
  const created = next.views[next.views.length - 1];
  return { views: next.views, activeId: created.id };
}

/**
 * 更新当前视角的名称 / 板块。只改传入的字段，未传的保持原值。
 * 名字非法或 id 不存在时原样返回。
 */
export function updateLensView(
  store: LensStore,
  id: string,
  patch: { name?: string; sections?: readonly string[] }
): LensStore {
  const index = store.views.findIndex((view) => view.id === id);
  if (index === -1) return store;
  let name = store.views[index].name;
  if (patch.name !== undefined) {
    const normalized = normalizeNewName(patch.name);
    if (normalized === null) return store;
    name = normalized;
  }
  const sections =
    patch.sections === undefined ? store.views[index].sections : normalizeSections(patch.sections);
  const views = store.views.slice();
  views[index] = { ...store.views[index], name, sections };
  return { ...store, views };
}

/** 删除视角；删的正好是激活中的那个时，回到「全部板块」。 */
export function deleteLensView(store: LensStore, id: string): LensStore {
  const views = store.views.filter((view) => view.id !== id);
  if (views.length === store.views.length) return store;
  return { views, activeId: store.activeId === id ? null : store.activeId };
}

/** 激活一个已存在的视角；`null` = 退出视角，显示全部板块。 */
export function setActiveLens(store: LensStore, id: string | null): LensStore {
  if (id === null) {
    return store.activeId === null ? store : { ...store, activeId: null };
  }
  if (!store.views.some((view) => view.id === id)) return store;
  return store.activeId === id ? store : { ...store, activeId: id };
}

/**
 * 页面渲染用的可见集合：`null` = 没有激活视角（显示全部）；否则只显示集合里
 * 的板块。空集是合法结果（视角一个板块都没勾），页面据此显示如实空态。
 */
export function resolveVisibleSections(store: LensStore): Set<string> | null {
  if (store.activeId === null) return null;
  const active = store.views.find((view) => view.id === store.activeId);
  // 正常读取路径已经把失效的 activeId 折成 null；这里再挡一次，防止手工
  // 构造的 store 让页面变成「什么都看不见」。
  if (!active) return null;
  return new Set(active.sections);
}

// ---- 模块级订阅（页面、页头入口与编辑区共用同一份状态） ----

let currentLens: LensStore | null = null;
const listeners = new Set<() => void>();

export function getLensStore(): LensStore {
  currentLens ??= readLensStore();
  return currentLens;
}

/**
 * 应用一次变更：更新内存 → 落盘 → 广播。传入未变化的引用（非法操作原样
 * 返回）时什么都不做。
 */
export function applyLensStore(next: LensStore): void {
  if (next === currentLens) return;
  currentLens = next;
  writeLensStore(next);
  for (const listener of listeners) listener();
}

export function subscribeLens(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 页面、页头入口与编辑区共用的响应式读数。 */
export function useUsageLens(): LensStore {
  return useSyncExternalStore(subscribeLens, getLensStore, getLensStore);
}

/** 测试专用：清掉模块级缓存，让每个用例重新从 localStorage 起步。 */
export function resetUsageLensForTest(): void {
  currentLens = null;
}
