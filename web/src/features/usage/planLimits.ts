import { useSyncExternalStore } from "react";

/**
 * Subscription plan presets for the billing-window gauge.
 *
 * The 5h numbers are **community estimates compiled from public sources**
 * (primarily Claude-Code-Usage-Monitor's plan model) — Anthropic does not
 * publish per-window token limits, so these are `estimated`, never presented
 * as official figures, and a custom value is always one click away.
 *
 * Ultra is the exception: its pricing page states there is **no 5-hour
 * limit** (for verified accounts), so it carries no 5h denominator at all —
 * `limitTokens === null` there means "this plan has none", not "not filled
 * in". The weekly window is its main constraint. No Ultra weekly token figure
 * is invented here.
 *
 * No plan selected means no denominator, and without a denominator the UI
 * shows consumption only — never a made-up percentage.
 */
export const PLAN_LIMITS_AS_OF = "2026-12";

export type PlanId = "none" | "pro" | "max5" | "ultra" | "team" | "custom";

export type PlanSelection = {
  id: PlanId;
  /** Tokens per 5h billing window; `null` when unknown, "none", or Ultra (no 5h limit). */
  limitTokens: number | null;
  /** Tokens per rolling 7 days; `null` when unset — which is always the case for presets. */
  weeklyLimitTokens: number | null;
};

/** 预设上的档位标记；Ultra 为 true，其余为 false。 */
export type PlanPreset = {
  id: PlanId;
  label: string;
  limitTokens: number | null;
  /**
   * Presets never carry a weekly figure: the 5h numbers at least have a
   * community compilation behind them, but no reliable source exists for the
   * weekly tier — an invented "plausible" number is worse than none. The
   * weekly denominator is therefore always the user's own (settings input).
   */
  weeklyLimitTokens: null;
  /** 官方定价页写明「没有 5 小时限制」；只有 Ultra 为 true。 */
  noFiveHourLimit: boolean;
};

export const PLAN_PRESETS: ReadonlyArray<PlanPreset> = [
  {
    id: "none",
    label: "不选（只看消耗）",
    limitTokens: null,
    weeklyLimitTokens: null,
    noFiveHourLimit: false
  },
  {
    id: "pro",
    label: "Pro（约 1.9 万 / 5 小时窗口）",
    limitTokens: 19_000,
    weeklyLimitTokens: null,
    noFiveHourLimit: false
  },
  {
    id: "max5",
    label: "Max 5×（约 8.8 万 / 5 小时窗口）",
    limitTokens: 88_000,
    weeklyLimitTokens: null,
    noFiveHourLimit: false
  },
  {
    id: "ultra",
    label: "Ultra（无 5 小时限制）",
    limitTokens: null,
    weeklyLimitTokens: null,
    noFiveHourLimit: true
  },
  {
    id: "team",
    label: "Team（自定上限）",
    limitTokens: null,
    weeklyLimitTokens: null,
    noFiveHourLimit: false
  },
  {
    id: "custom",
    label: "自定义",
    limitTokens: null,
    weeklyLimitTokens: null,
    noFiveHourLimit: false
  }
];

/**
 * 唯一读法：某档有没有 5 小时分母。未知 id 返回 `false`（防御性，不抛错）。
 * `PlanSelection` 不新增必填字段——39 处 `setPlan({ ... })` 与测试夹具不值得
 * 为此全改；档位标记住在预设表里。
 */
export function noFiveHourLimitOf(id: string): boolean {
  return PLAN_PRESETS.find((preset) => preset.id === id)?.noFiveHourLimit ?? false;
}

const STORAGE_KEY = "cca-billing-plan";

const VALID_IDS: ReadonlySet<string> = new Set([
  ...PLAN_PRESETS.map((preset) => preset.id),
  "custom"
]);

/** `max20` 是已移除的旧档位；读到它时静默迁移为 Ultra。 */
const MIGRATED_ID = "max20";

/** Parses persisted state; anything malformed falls back to "none". */
export function parsePlanSelection(raw: unknown): PlanSelection {
  const source = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const id = source.id;
  const custom = Number(source.customLimitTokens);
  // 周预算与计划档位正交（预设一律没有周数字），任何档位下都只认使用者自设的值；
  // 旧持久化里没有这个字段 → Number(undefined) = NaN → null，界面退回只显示消耗。
  const weekly = Number(source.customWeeklyLimitTokens);
  const weeklyLimitTokens =
    Number.isFinite(weekly) && weekly > 0 ? Math.round(weekly) : null;
  // **必须在白名单校验之前迁移**：max20 已从 PlanId 中移除，先跑 VALID_IDS
  // 判断会把旧用户打进 "none"——计划选择丢失，卡片退回「未选计划」。
  // 迁移保留周预算，丢弃旧的 5 小时自设值（max20 是预设档，那个值本就不参与
  // 解析；Ultra 没有 5 小时分母，更不能把旧字段搬过来造一个假的）。
  if (id === MIGRATED_ID) {
    return { id: "ultra", limitTokens: null, weeklyLimitTokens };
  }
  // has() 不做类型收窄：字符串过了白名单后显式当作 PlanId（集合就是全集）。
  if (typeof id !== "string" || !VALID_IDS.has(id)) {
    // 非法输入整体回退：连周预算也不信任（旧格式未知 id 一律当没填过）。
    return { id: "none", limitTokens: null, weeklyLimitTokens: null };
  }
  const planId = id as PlanId;
  if (id === "custom") {
    return {
      id: planId,
      limitTokens: Number.isFinite(custom) && custom > 0 ? Math.round(custom) : null,
      weeklyLimitTokens
    };
  }
  if (id === "team") {
    return {
      id: planId,
      limitTokens: Number.isFinite(custom) && custom > 0 ? Math.round(custom) : null,
      weeklyLimitTokens
    };
  }
  const preset = PLAN_PRESETS.find((item) => item.id === planId);
  return { id: planId, limitTokens: preset ? preset.limitTokens : null, weeklyLimitTokens };
}

function loadPlan(): PlanSelection {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { id: "none", limitTokens: null, weeklyLimitTokens: null };
    const parsed: unknown = JSON.parse(raw);
    const selection = parsePlanSelection(parsed);
    // 读到旧档位时 best-effort 回写一次规范化 JSON，下次启动不必再迁移。
    // 写失败不影响内存状态（下次启动再迁移一次即可）。
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as Record<string, unknown>).id === MIGRATED_ID
    ) {
      try {
        localStorage.setItem(
          STORAGE_KEY,
          JSON.stringify({
            id: selection.id,
            customLimitTokens: selection.limitTokens,
            customWeeklyLimitTokens: selection.weeklyLimitTokens
          })
        );
      } catch {
        // 回写是可选优化；读到的 selection 已经是迁移后的值。
      }
    }
    return selection;
  } catch {
    return { id: "none", limitTokens: null, weeklyLimitTokens: null };
  }
}

let current: PlanSelection | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function getPlan(): PlanSelection {
  current ??= loadPlan();
  return current;
}

export function setPlan(next: PlanSelection): void {
  current = next;
  try {
    // 持久化按解析契约写「custom*」字段（解析只认这两个名字）。
    // 此前直接序列化 selection 本身，自设的 5h 数字重启后读不回来——
    // 周预算沿用同一份 JSON，必须先把这条往返修通。
    const raw = JSON.stringify({
      id: next.id,
      customLimitTokens: next.limitTokens,
      customWeeklyLimitTokens: next.weeklyLimitTokens
    });
    localStorage.setItem(STORAGE_KEY, raw);
  } catch {
    // Persistence is optional; the in-memory selection still works.
  }
  notify();
}

export function subscribePlan(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePlan(): PlanSelection {
  return useSyncExternalStore(subscribePlan, getPlan);
}
