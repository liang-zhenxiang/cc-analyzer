/**
 * 「隐藏分支名」的本地设置（Issue #415，设计规格 §4.2）。
 *
 * 与 `cca-theme` / `cca-accent` 同一种本机设置：只写 `localStorage`，不上传、
 * 不进导出物。存储值不可信，只认 `"on"`；不可用（隐私模式、测试环境被禁）
 * 时按「显示」处理，不抛错——一个截图开关不该让卡片渲染失败。
 */
const BRANCH_HIDDEN_KEY = "cca-branch-names-hidden";

export function loadBranchHidden(): boolean {
  try {
    return localStorage.getItem(BRANCH_HIDDEN_KEY) === "on";
  } catch {
    // localStorage may be unavailable; the default (show names) still works.
    return false;
  }
}

export function saveBranchHidden(hidden: boolean): void {
  try {
    if (hidden) localStorage.setItem(BRANCH_HIDDEN_KEY, "on");
    else localStorage.removeItem(BRANCH_HIDDEN_KEY);
  } catch {
    // Persistence is optional; the current session still reflects the choice.
  }
}
