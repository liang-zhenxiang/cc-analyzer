import type { CostBasis } from "./costProvenance";
import { COST_BASIS_LABELS } from "./costProvenance";
import { SUBSCRIPTION_TAG, type SubscriptionState } from "../settings/subscription";
import styles from "./CostBasisTag.module.css";

/**
 * 成本口径标签（Issue #422 · 设计规格 §5.2）。
 *
 * 它是**纯文字**：没有底色、没有描边、没有圆点。来源（`Provenance`）与口径
 * （`CostBasis`）是两根正交的轴——来源用圆点回答「这个数字从哪来」，口径用
 * 文字回答「这个数字是什么意思」。把两者合进一个枚举会长出八档以上，而 10px
 * 的圆点也表达不了两个维度，所以这里一枚圆点都不加。
 *
 * 全屏最多出现三枚（记录 / 计算 / 无法定价），且都在成本口径块里。
 */
export function CostBasisTag({ basis }: { basis: CostBasis }) {
  return (
    <span className={styles.basis} data-basis={basis}>
      {COST_BASIS_LABELS[basis]}
    </span>
  );
}

/**
 * 订阅内修饰标签（设计规格 §3 / §5.2）。
 *
 * 它只回答「这个数字对订阅用户意味着什么」，**不改写数字**：金额本身仍是
 * 这些 token 按 API 标价的价值，`$0` 是订阅内的边际成本。标签在数字后面，
 * 字号比金额小两级，不是第二个大读数。未声明 / 无法判断时不渲染。
 */
export function SubscriptionTag({ state }: { state: SubscriptionState }) {
  if (state !== "subscribed") return null;
  return (
    <span
      className={styles.subscription}
      data-probe="cost-subscription-tag"
      data-state={state}
      aria-label="订阅内，边际成本 0 美元"
    >
      {SUBSCRIPTION_TAG}
    </span>
  );
}
