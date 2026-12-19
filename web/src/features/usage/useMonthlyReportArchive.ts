import { useEffect, useRef } from "react";
import type { FsBridge } from "../../api/types";
import type { UsageSessionInput } from "./usageAggregations";
import { ensureMonthlyReportAuto } from "./monthlyReportArchive";

/**
 * 用量页的月度报告自动归档触发（Issue #512）。
 *
 * 只在扫描与正文回填都完成后运行一次：`!scanning && hydrating === null`
 * 且已有 `inputs`。用 ref 记住本轮已检查，后续 render（输入替换、30 秒
 * 读数 tick、切档）不会反复 stat / 写盘；StrictMode 的二次 effect 也会被
 * 同一个 ref 挡住。
 *
 * 失败只 `console.warn` 一次，不弹通知、不改页面状态、不阻塞渲染——
 * 自动归档是后台维护，不该影响用户正在看的数字。
 */
export function useMonthlyReportArchive<H>({
  fs,
  inputs,
  scanning,
  hydrating,
  now
}: {
  fs: FsBridge;
  inputs: readonly UsageSessionInput[];
  scanning: boolean;
  /** 正文回填进度；`null` 表示没有在回填。 */
  hydrating: H | null;
  /** 测试注入的「现在」；缺省在真正触发时取 `Date.now()`。 */
  now?: number;
}): void {
  const checkedRef = useRef(false);
  const warnedRef = useRef(false);

  useEffect(() => {
    if (checkedRef.current) return;
    if (scanning || hydrating !== null || inputs.length === 0) return;
    checkedRef.current = true;

    let cancelled = false;
    const warnOnce = (cause?: unknown) => {
      if (warnedRef.current) return;
      warnedRef.current = true;
      console.warn("月度报告自动归档失败（后续失败不再重复打印）", cause);
    };

    void ensureMonthlyReportAuto(fs, inputs, now ?? Date.now())
      .then((outcome) => {
        if (cancelled) return;
        if (outcome === "failed") {
          warnOnce();
        }
      })
      .catch((cause) => {
        if (cancelled) return;
        warnOnce(cause);
      });

    return () => {
      cancelled = true;
    };
  }, [fs, inputs, scanning, hydrating, now]);
}
