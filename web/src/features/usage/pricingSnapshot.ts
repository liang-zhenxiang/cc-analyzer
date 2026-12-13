import type { UsageTotals } from "./usageAggregations";
import { getCustomPrice } from "./customPricing";

/**
 * Offline pricing snapshot, in USD per million tokens. The whole table is
 * replaced as one unit on upgrade (new prices + new `PRICING_AS_OF` together) —
 * no partial synthesis, and never a network request from the app.
 */
export const PRICING_AS_OF = "2026-10-01";

export type ModelFamily = "opus" | "sonnet" | "haiku";

/** USD / MTok, one price per counter class. */
export type FamilyPricing = {
  input: number;
  output: number;
  /** Priced as a cache write (`cache_creation_input_tokens`). */
  cacheWrite: number;
  cacheRead: number;
};

export const MODEL_PRICING: Record<ModelFamily, FamilyPricing> = {
  opus: { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 },
  sonnet: { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  haiku: { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 }
};

/**
 * The four counter classes the price table is keyed by — the same four keys as
 * `FamilyPricing`, spelled out so other modules can name the union without
 * depending on `FamilyPricing`'s shape (and so a missing key breaks the build
 * here, at the one place that indexes the table).
 */
export type PricingRateKey = "input" | "output" | "cacheWrite" | "cacheRead";

/**
 * Unit price of one counter class of one family, in USD per million tokens.
 *
 * This is the **single** source of truth for money in the app: `estimateCost`
 * is now a sum over these four rates, and the session cost ledger reads its
 * per-class subtotals from them. Nothing else may keep its own copy of the
 * table — a second copy would drift from `PRICING_AS_OF` without any test
 * noticing, which is exactly the failure this table exists to prevent.
 */
export function classRate(family: ModelFamily, key: PricingRateKey): number {
  return MODEL_PRICING[family][key];
}

const FAMILY_PREFIXES: ReadonlyArray<readonly [ModelFamily, string]> = [
  ["opus", "claude-opus"],
  ["sonnet", "claude-sonnet"],
  ["haiku", "claude-haiku"]
];

/**
 * Family-prefix match: `claude-sonnet-4-5-20250929` lands in the sonnet tier.
 * Anything else (including other vendors' models) is unknown — the caller
 * must surface that, never price it at zero.
 */
export function pricingFamilyFor(model: string): ModelFamily | null {
  for (const [family, prefix] of FAMILY_PREFIXES) {
    if (model.startsWith(prefix)) return family;
  }
  return null;
}

/**
 * `Σ(tokens / 1M × price)` per counter class — each model priced at its own
 * family's rates, no "average model price" blending.
 *
 * 优先级（Issue #487）：先查本机自定义价（模型 id 精确匹配），命中就用它；
 * 否则回退内置快照的族价；两者都没有仍返回 `unknownModel`，绝不按 0 计。
 * 自定义价只影响这个入口与 `priceForModel` 的消费者（会话账单、成本口径），
 * 不改变内置价目表本身。
 *
 * Implemented on top of `classRate` for the snapshot path so the four rates come
 * from the snapshot table and nowhere else. The per-class products are formed in
 * the same order as before the extraction, so every existing caller's number is
 * bit-for-bit unchanged (proved by `pricingSnapshot.test.ts`, and a real guard:
 * `usageCalendar`, `usageSnapshot`, `UsageOverviewPage` and `exportHtml` all read
 * this).
 */
export type CostEstimate = { usd: number } | { unknownModel: true };

/**
 * 一次计价解析的结果。`family` 对自定义价可能是 null（第三方模型没有内置族），
 * 但 `source` 为 `"custom"` 时价格仍然完整。
 */
export type ModelPrice = {
  source: "custom" | "snapshot";
  /** 内置族；自定义的第三方模型为 null，覆盖内置模型 id 时仍保留原族名。 */
  family: ModelFamily | null;
  /** 与 `FamilyPricing` 同形（`cacheWrite` = `cache_creation_input_tokens`）。 */
  rates: FamilyPricing;
};

/**
 * 为模型解析出四类单价：自定义价（精确 id）优先于内置快照族价。
 * 两者都没有时返回 null——调用方必须把它显示成「未定价」，绝不能当成 0。
 */
export function priceForModel(model: string): ModelPrice | null {
  const custom = getCustomPrice(model);
  const family = pricingFamilyFor(model);
  if (custom) {
    return {
      source: "custom",
      family,
      rates: {
        input: custom.input,
        output: custom.output,
        cacheWrite: custom.cacheCreation,
        cacheRead: custom.cacheRead
      }
    };
  }
  if (family) {
    return {
      source: "snapshot",
      family,
      rates: {
        input: classRate(family, "input"),
        output: classRate(family, "output"),
        cacheWrite: classRate(family, "cacheWrite"),
        cacheRead: classRate(family, "cacheRead")
      }
    };
  }
  return null;
}

export function estimateCost(totals: UsageTotals, model: string): CostEstimate {
  const price = priceForModel(model);
  if (!price) return { unknownModel: true };
  const usd =
    (totals.input / 1_000_000) * price.rates.input +
    (totals.output / 1_000_000) * price.rates.output +
    (totals.cacheCreation / 1_000_000) * price.rates.cacheWrite +
    (totals.cacheRead / 1_000_000) * price.rates.cacheRead;
  return { usd };
}
