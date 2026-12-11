import type { ReactNode } from "react";

/**
 * 用量页的最小「板块开关」（Issue #481）。
 *
 * `visible === null` 或集合包含 `id` 时**原样返回 children**——不新增任何
 * DOM 包裹，所以没有激活视角时页面的 DOM 与加入视角功能之前逐字节等价；
 * 否则返回 null，板块连同它自己的条件渲染一起离场（卡片内部原有的
 * `!scanning` / 空态等判断仍写在 children 里，不在这里重写）。
 */
export function LensSlot({
  id,
  visible,
  children
}: {
  id: string;
  visible: ReadonlySet<string> | null;
  children: ReactNode;
}) {
  if (visible !== null && !visible.has(id)) return null;
  return <>{children}</>;
}
