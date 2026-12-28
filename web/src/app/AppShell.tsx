import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ThemeProvider, useTheme } from "./ThemeProvider";
import { CommandPalette } from "./CommandPalette";
import { ShortcutSheet } from "./ShortcutSheet";
import type { CommandAction } from "./commandRegistry";
import type { UsageView } from "../features/usage/UsageOverviewPage";
import { loadRecentSessions } from "../features/sessions/recentSessions";
import { loadSavedSearches, type SavedSearch } from "../features/search/savedSearches";
import { formatRelativeTime } from "../lib/format";
import { KioskRoot, getKiosk, setKiosk, useKiosk } from "./KioskMode";
import { parseContrast, setContrast, useContrast } from "../features/settings/contrast";
import { NotificationProvider, useNotifications } from "./NotificationProvider";
import type { MonitorView } from "../features/monitor/MonitorPage";
import { PulseFloatHeader } from "../features/monitor/PulseFloatHeader";
import { ClaudeRootGate } from "../features/onboarding/ClaudeRootGate";
import { ThresholdsPanel } from "../features/settings/ThresholdsPanel";
import { WorkspaceTabs } from "./WorkspaceTabs";
import { Button, IconButton } from "../components/Button";
import { BrandMark } from "../components/BrandMark";
import { Icon } from "../components/Icon";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { SearchPalette } from "../features/search/SearchPalette";
import { VersionBadge } from "./VersionBadge";
import { loadAutoCheck, loadChannel } from "../features/settings/updateChannel";
import { BridgesProvider, useBridges } from "../api/bridges";
import { useTrayReadout } from "../features/usage/useTrayReadout";
import { LimitAlertWatcher } from "./LimitAlertWatcher";
import { AlertInboxButton } from "../features/usage/AlertInboxButton";
import type { Bridges } from "../api/types";
import { RouteFallback } from "./RouteFallback";
import styles from "./AppShell.module.css";

export type WorkspaceTab = "analyzer" | "usage" | "monitor";

/**
 * 三个主页面按路由拆分：只有当前标签的代码进入首屏。
 *
 * 页面是命名导出，`lazy` 需要 `default`——`.then` 只做一次形状转换，不在
 * 加载路径上加包装组件。定义写在模块级：组件引用一旦生成就固定，标签来回
 * 切换不会重新触发 import，已加载的页面也不会再闪一次骨架。
 */
const SessionAnalyzerPage = lazy(() =>
  import("../features/sessions/SessionAnalyzerPage").then((module) => ({
    default: module.SessionAnalyzerPage
  }))
);

const UsageOverviewPage = lazy(() =>
  import("../features/usage/UsageOverviewPage").then((module) => ({
    default: module.UsageOverviewPage
  }))
);

const MonitorPage = lazy(() =>
  import("../features/monitor/MonitorPage").then((module) => ({
    default: module.MonitorPage
  }))
);

const TAB_KEY = "cca-workspace-tab";
const MONITOR_VIEW_KEY = "cca-monitor-view";

/**
 * 主页面切换键（Issue #527）：⌘1/2/3（Windows / Linux 用 Ctrl+1/2/3）。
 *
 * 只认带 ⌘/Ctrl 的组合，裸数字键不触发；不要求 Shift——AZERTY 等键盘的数字
 * 本身要按 Shift，要求「无 Shift」会让这些布局用不了。排除 Alt：AltGr 在
 * 部分布局上会带 Alt，避免把它当成切页。Shift 在美式布局上把 1 变成 `!`，
 * `event.key` 不是数字，自然不会误触。
 */
const TAB_SHORTCUTS: Record<string, WorkspaceTab> = {
  "1": "analyzer",
  "2": "usage",
  "3": "monitor"
};

/**
 * `/` 聚焦请求的兜底有效期：正常情况下 SessionList 挂载后会立刻消费并清零；
 * 若页面一直没挂载（例如被引导层挡住），过期后自动丢弃，避免日后误聚焦。
 */
const SEARCH_FOCUS_REQUEST_TTL_MS = 15_000;

/** Stored values are untrusted: anything unknown falls back to the analyzer. */
function readStoredTab(): WorkspaceTab {
  try {
    const stored = localStorage.getItem(TAB_KEY);
    if (stored === "usage" || stored === "monitor") return stored;
  } catch {
    // localStorage may be unavailable; the default tab still works.
  }
  return "analyzer";
}

/**
 * 「实时监控」标签下的子视图（Issue #203）。状态必须住在 AppShell：浮窗时要靠
 * 它判断该不该把整条顶栏换成脉搏细头。存值不可信，未知值一律回落脉搏。
 */
function readStoredMonitorView(): MonitorView {
  try {
    const stored = localStorage.getItem(MONITOR_VIEW_KEY);
    if (stored === "console") return "console";
    if (stored === "dashboard") return "dashboard";
  } catch {
    // See readStoredTab: persistence is optional.
  }
  return "pulse";
}

function ThemeToggle() {
  const { theme, toggleTheme } = useTheme();
  // 图标画的是「点下去会切到哪」。
  return (
    <IconButton label="切换主题" onClick={toggleTheme}>
      <Icon name={theme === "light" ? "moon" : "sun"} size={16} />
    </IconButton>
  );
}

/**
 * 命令面板的接线层：动作表在 App 层构造（这里才知道「有哪些能力」），
 * `CommandPalette` 保持哑组件。
 *
 * 它必须是**子组件**：主题、对比度、大屏三个 hook 都要求 Provider 在场，
 * 而 Provider 是在 `AppShell` 的 return 里才包上去的。
 *
 * 拿不到的动作（导出快照、归档仓库）留在表里标 `disabled`：
 * 面板如实说「不可用」，比把不存在的能力藏起来或假造一个入口都诚实。
 * 用量子视图已可通过命令直达（Issue #549），不再留占位。
 */

/** 用量子视图直达命令的展示文案与别名；Record 保证 8 档一个不漏。 */
const USAGE_VIEW_COMMANDS: Record<UsageView, { label: string; keywords: string }> = {
  usage: { label: "用量", keywords: "usage overview dashboard 用量 总览 仪表盘 成本 读数" },
  compare: { label: "对照", keywords: "compare comparison 对照 对比 比较" },
  milestones: { label: "里程碑", keywords: "milestones 里程碑 第一次 最大值" },
  errors: { label: "错误", keywords: "errors error 错误 失败 报错" },
  annual: { label: "年报", keywords: "annual yearly report 年报 年度 按年" },
  lab: { label: "实验室", keywords: "lab laboratory 实验室 指纹 热力 流向 擂台" },
  chronicle: { label: "故事", keywords: "chronicle story 故事 叙事" },
  memory: { label: "项目", keywords: "memory project 项目 记忆 项目记忆" }
};

const USAGE_VIEW_ORDER: readonly UsageView[] = [
  "usage",
  "compare",
  "milestones",
  "errors",
  "annual",
  "lab",
  "chronicle",
  "memory"
];

/** 读取保存的搜索：Node / 无 localStorage 环境返回空，坏存储由 loader 兜底。 */
function loadSavedSearchesSafe(): SavedSearch[] {
  try {
    if (typeof localStorage === "undefined") return [];
    return loadSavedSearches(localStorage);
  } catch {
    return [];
  }
}

function CommandPaletteHost({
  open,
  onClose,
  onNavigate,
  onOpenSearch,
  onOpenSettings,
  onOpenShortcuts,
  onOpenRecentSession,
  onOpenUsageView,
  onOpenSavedSearch
}: {
  open: boolean;
  onClose: () => void;
  onNavigate: (tab: WorkspaceTab) => void;
  onOpenSearch: () => void;
  onOpenSettings: () => void;
  onOpenShortcuts: () => void;
  onOpenRecentSession: (path: string) => void;
  onOpenUsageView: (view: UsageView) => void;
  onOpenSavedSearch: (query: string) => void;
}) {
  const { theme, setTheme } = useTheme();
  const contrast = useContrast();
  const kiosk = useKiosk();

  const actions = useMemo<CommandAction[]>(() => {
    // 「跟随系统」在这里只能应用一次：ThemeProvider 的持久化只认 light / dark，
    // 造一个 "system" 档会与它自己的存储格式打架，所以文案就说清楚是应用一次。
    const followSystem = () =>
      setTheme(
        typeof window.matchMedia === "function" &&
          window.matchMedia("(prefers-color-scheme: dark)").matches
          ? "dark"
          : "light"
      );

    // 最近会话与保存的搜索只在打开时读一次（Issue #549）：命令面板关闭期间
    // 它们可能被别处改写，打开这一拍读到最新值即可。
    const recentSessions = open ? loadRecentSessions() : [];
    const savedSearches = open ? loadSavedSearchesSafe() : [];

    const recentActions: CommandAction[] = recentSessions.map((entry, index) => {
      const project = entry.projectLabel || "未知项目";
      const relative = formatRelativeTime(entry.openedAt);
      return {
        // 稳定、DOM-safe 的 id：path 只作为打开参数，绝不进入 DOM。
        id: `recent-session-${index}`,
        title: entry.title || "未命名会话",
        group: "最近",
        detail: `${project} · ${relative === "-" ? "最近打开" : relative}`,
        run: () => onOpenRecentSession(entry.path)
      };
    });

    const savedSearchActions: CommandAction[] = savedSearches.map((item, index) => ({
      id: `saved-search-${index}`,
      title: `保存的搜索：${item.name}`,
      group: "搜索",
      // detail 不参与匹配，query 必须进 keywords 才能被搜到。
      keywords: `${item.query} saved search 保存的搜索`,
      detail: item.query,
      run: () => onOpenSavedSearch(item.query)
    }));

    const usageViewActions: CommandAction[] = USAGE_VIEW_ORDER.map((view) => {
      const meta = USAGE_VIEW_COMMANDS[view];
      return {
        id: `usage-view-${view}`,
        title: `用量：${meta.label}`,
        group: "用量",
        keywords: meta.keywords,
        detail: `切到用量总览的「${meta.label}」视图`,
        run: () => onOpenUsageView(view)
      };
    });

    return [
      ...recentActions,
      ...savedSearchActions,
      {
        id: "nav-analyzer",
        title: "会话分析",
        group: "视图",
        keywords: "session analyzer 会话",
        run: () => onNavigate("analyzer")
      },
      {
        id: "nav-usage",
        title: "用量总览",
        group: "视图",
        keywords: "usage 用量 成本",
        run: () => onNavigate("usage")
      },
      {
        id: "nav-monitor",
        title: "实时监控",
        group: "视图",
        keywords: "monitor pulse 监控 脉搏",
        run: () => onNavigate("monitor")
      },
      {
        id: "open-search",
        title: "全局搜索",
        group: "视图",
        keywords: "search 搜索 查找",
        detail: "搜索会话记录",
        run: onOpenSearch
      },
      {
        id: "nav-archive",
        title: "归档仓库",
        group: "视图",
        keywords: "archive 归档",
        disabled: true,
        detail: "本轮未接入：归档入口在「设置 → 本地归档」"
      },
      {
        id: "open-settings",
        title: "设置",
        group: "视图",
        keywords: "settings preferences 偏好",
        run: onOpenSettings
      },
      ...usageViewActions,
      {
        id: "theme-light",
        title: "主题：浅色",
        group: "外观",
        keywords: "theme light",
        detail: theme === "light" ? "当前" : undefined,
        run: () => setTheme("light")
      },
      {
        id: "theme-dark",
        title: "主题：深色",
        group: "外观",
        keywords: "theme dark",
        detail: theme === "dark" ? "当前" : undefined,
        run: () => setTheme("dark")
      },
      {
        id: "theme-system",
        title: "主题：跟随系统",
        group: "外观",
        keywords: "theme system auto 自动",
        detail: "按当前系统偏好应用一次",
        run: followSystem
      },
      {
        id: "toggle-contrast",
        title: contrast === "high" ? "关闭高对比度" : "开启高对比度",
        group: "外观",
        keywords: "contrast 对比度 accessibility",
        detail: `当前：${contrast === "high" ? "高对比度" : "普通"}`,
        run: () => setContrast(parseContrast(contrast === "high" ? "normal" : "high"))
      },
      {
        id: "toggle-kiosk",
        title: kiosk ? "退出大屏模式" : "进入大屏模式",
        group: "外观",
        keywords: "kiosk fullscreen 大屏 全屏",
        shortcut: kiosk ? "Esc" : undefined,
        detail: kiosk ? "收起外壳并把字号提到 130%" : "收起顶栏，字号提到 130%",
        run: () => setKiosk(!kiosk)
      },
      {
        id: "shortcut-sheet",
        title: "快捷键速查",
        group: "动作",
        keywords: "shortcut keymap keys 键位 键盘 速查",
        shortcut: "?",
        detail: "打开键盘导航地图",
        run: onOpenShortcuts
      },
      {
        id: "export-usage",
        title: "导出用量快照",
        group: "动作",
        keywords: "export snapshot html 导出",
        disabled: true,
        detail: "需在「用量总览」内导出"
      }
    ];
  }, [
    theme,
    contrast,
    kiosk,
    open,
    onNavigate,
    onOpenSearch,
    onOpenSettings,
    onOpenShortcuts,
    onOpenRecentSession,
    onOpenUsageView,
    onOpenSavedSearch,
    setTheme
  ]);

  return <CommandPalette open={open} actions={actions} onClose={onClose} />;
}

/**
 * 启动时静默检查一次更新。挂在 NotificationProvider 内部（AppShell 本体
 * 在自己的 return 里才渲染 Provider，体内拿不到 notify）。
 */
function StartupUpdateCheck({ bridges }: { bridges: Bridges }) {
  const { notify } = useNotifications();
  useEffect(() => {
    if (!loadAutoCheck() || !bridges.updater) return;
    let cancelled = false;
    bridges.updater
      .checkUpdates(loadChannel())
      .then((result) => {
        if (!cancelled && result.available) {
          notify(`发现新版本 ${result.version}，可在「设置 → 软件更新」安装。`);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [bridges, notify]);
  return null;
}

/**
 * 托盘宿主：驱动常驻读数，并消费 Rust 的 `tray:navigate`（菜单点「用量总览」）。
 * 放在 BridgesProvider 内部——两个 hook 都要拿 bridges。
 */
function TrayHost({ onNavigate }: { onNavigate: (tab: WorkspaceTab) => void }) {
  const bridges = useBridges();
  useTrayReadout();

  useEffect(() => {
    // 老宿主 / 老测试的 bridges 可能没有这条订阅；缺了只是少了跳转能力。
    const subscribe = bridges.events.onTrayNavigate;
    if (!subscribe) return undefined;
    let dispose: (() => void) | undefined;
    let active = true;
    void subscribe((target) => {
      if (target === "usage") onNavigate("usage");
    }).then((unlisten) => {
      if (active) dispose = unlisten;
      else unlisten();
    });
    return () => {
      active = false;
      dispose?.();
    };
  }, [bridges.events, onNavigate]);

  return null;
}

export function AppShell({ bridges }: { bridges: Bridges }) {
  const [tab, setTab] = useState<WorkspaceTab>(readStoredTab);
  const [monitorView, setMonitorView] = useState<MonitorView>(readStoredMonitorView);
  const [floating, setFloating] = useState(false);
  const floatTransitionPending = useRef(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [inboxOpen, setInboxOpen] = useState(false);
  // `/` 聚焦侧栏搜索框（Issue #527）：递增的 nonce 透传给 SessionList。
  const [searchFocusRequest, setSearchFocusRequest] = useState(0);
  // 提醒 → 日历某天的握手：与 `revealRequest` 同款（请求 + nonce，页面消费后
  // 回调收口）。`UsageOverviewPage` 的展开状态仍住在日历面板内部。
  const [usageDayRequest, setUsageDayRequest] = useState<{
    dayStart: number;
    nonce: number;
  } | null>(null);
  const usageDaySeq = useRef(0);
  // 命令面板 → 用量子视图直达（Issue #549）：与 dayRequest 同款握手。
  const [usageViewRequest, setUsageViewRequest] = useState<{
    view: UsageView;
    nonce: number;
  } | null>(null);
  const usageViewSeq = useRef(0);
  // 全局搜索的 Codex 命中 → 用量页展开对应 Codex 会话（Issue #555）：
  // 请求带 nonce，页面 / 面板消费后回调收口。
  const [usageCodexRequest, setUsageCodexRequest] = useState<{
    path: string;
    nonce: number;
  } | null>(null);
  const usageCodexSeq = useRef(0);
  // 命令面板「保存的搜索」→ 全局搜索预填（Issue #549）：请求 + nonce，搜索
  // 面板消费后回调收口。
  const [searchSeed, setSearchSeed] = useState<{
    query: string;
    nonce: number;
  } | null>(null);
  const searchSeedSeq = useRef(0);
  const [revealRequest, setRevealRequest] = useState<{
    path: string;
    recordId: string | null;
    nonce: number;
  } | null>(null);

  // ⌘K / Ctrl+K 唤起命令面板。监听挂在 window：这是**全局**快捷键，焦点在输入框、
  // 下拉框里也要能开（R2 的硬约束），所以不做 target 过滤，只 preventDefault。
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
        // 命令行里的「全局搜索」是搜索面板的入口；两层浮层叠着没有意义。
        setSearchOpen(false);
        setInboxOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /**
   * ⌘1/2/3（Ctrl+1/2/3）切三个主页面（Issue #527）。
   *
   * 与 ⌘K 同款全局语义：输入框里也生效，且一律 `preventDefault`（Chrome 的
   * Ctrl+1/2/3 会切浏览器标签页）。切页前先收起全部浮层——否则命令面板 /
   * 设置 / 速查卡会盖住刚切过去的页面。大屏模式不拦，侧栏与主区都还在。
   */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      const target = TAB_SHORTCUTS[event.key];
      if (!target) return;
      event.preventDefault();
      setPaletteOpen(false);
      setSearchOpen(false);
      setSettingsOpen(false);
      setSheetOpen(false);
      setInboxOpen(false);
      setTab(target);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /**
   * `/` 聚焦会话分析页侧栏的搜索框（Issue #527）。
   *
   * 边界：输入框 / 下拉框 / 可编辑区里不抢（打得出 `/`）；带 Ctrl / ⌘ / Alt
   * 时不抢（浏览器快捷键）；任何浮层开着时不抢（`/` 属于那个浮层）。不在
   * 会话分析页时先切页，再通过 nonce 让懒加载后的 SessionList 在挂载时聚焦
   * 并 `select()`。大屏模式允许——侧栏还在，搜索照样有用。
   */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "/") return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (searchOpen || settingsOpen || paletteOpen || sheetOpen || inboxOpen) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.closest("input, textarea, select, [contenteditable='true']")
      ) {
        return;
      }
      event.preventDefault();
      if (tab !== "analyzer") setTab("analyzer");
      setSearchFocusRequest((current) => current + 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tab, searchOpen, settingsOpen, paletteOpen, sheetOpen, inboxOpen]);

  // 请求被消费（或页面迟迟没挂载）后清零，避免下次挂载 SessionList 时误聚焦。
  useEffect(() => {
    if (searchFocusRequest === 0) return undefined;
    const timer = window.setTimeout(() => setSearchFocusRequest(0), SEARCH_FOCUS_REQUEST_TTL_MS);
    return () => window.clearTimeout(timer);
  }, [searchFocusRequest]);

  // 离开会话分析页时作废未兑现的聚焦请求。
  useEffect(() => {
    if (tab !== "analyzer") setSearchFocusRequest(0);
  }, [tab]);

  /**
   * `?`（Shift+/）唤起键盘速查卡。
   *
   * 三条边界：输入框 / 下拉框 / 可编辑区里不抢键（否则打不出问号）；任何一层
   * 浮层开着时也不抢（那时 `?` 属于那个浮层的输入框）；已经开着就关掉——
   * 同一个键进来出去，比「再按一次没反应」好。
   */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "?") return;
      // 另一层浮层开着时不抢：那时 `?` 是那个浮层的事（多数情况下正落在它的输入框里，
      // 但焦点也可能不在输入框上——两种都要挡住，否则速查卡会盖在设置面板上面）。
      if (searchOpen || settingsOpen || paletteOpen || inboxOpen) return;
      // `event.target` 可能是 `window`（脚本派发的键盘事件）或文档本身，
      // 那种情况下没有 `closest`——只对真正的元素做「是否在输入框里」判断。
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.closest("input, textarea, select, [contenteditable='true']")
      ) {
        return;
      }
      event.preventDefault();
      setInboxOpen(false);
      setSheetOpen((open) => !open);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [paletteOpen, searchOpen, settingsOpen, inboxOpen]);

  /**
   * 进入大屏时收起两层浮层。
   *
   * 不是为了好看：外壳（顶栏里唯一那个「设置」按钮）马上要被收起来，浮层留着
   * 就出现「开着的面板挡在收起的界面上、却找不到按钮关」的死角；而且 Esc 的第一
   * 下会先关浮层，退出大屏要多按一次。
   */
  const kioskOn = useKiosk();
  useEffect(() => {
    if (!kioskOn) return;
    setSettingsOpen(false);
    setSearchOpen(false);
    setPaletteOpen(false);
    setSheetOpen(false);
    setInboxOpen(false);
  }, [kioskOn]);

  /**
   * Esc 的归属：面板开着时归面板（它们各自处理），全都关着时才退大屏。
   * 这个先后顺序就是「Esc 不被两个功能同时抢走」的全部实现。
   */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (searchOpen || settingsOpen || paletteOpen || sheetOpen || inboxOpen) return;
      if (!getKiosk()) return;
      event.preventDefault();
      setKiosk(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [searchOpen, settingsOpen, paletteOpen, sheetOpen, inboxOpen]);

  useEffect(() => {
    try {
      localStorage.setItem(TAB_KEY, tab);
    } catch {
      // See readStoredTab: persistence is optional.
    }
  }, [tab]);

  useEffect(() => {
    try {
      localStorage.setItem(MONITOR_VIEW_KEY, monitorView);
    } catch {
      // See readStoredMonitorView: persistence is optional.
    }
  }, [monitorView]);

  // 切标签时收起提醒面板：它属于顶栏，不属于任何一页；留着会让「已经换了
  // 页面、面板还悬在新页面上」看起来像没加载完。
  useEffect(() => {
    setInboxOpen(false);
  }, [tab]);

  const exitFloatMode = useCallback(async () => {
    if (floatTransitionPending.current) return;
    const exit = bridges.custom?.exitFloatMode;
    if (!exit) return;

    floatTransitionPending.current = true;
    try {
      await exit();
      setFloating(false);
    } catch {
      // 窗口仍是浮窗时保留细头，用户可以重试；先退版式会变成「细窗 + 常规顶栏」。
    } finally {
      floatTransitionPending.current = false;
    }
  }, [bridges]);

  /**
   * 进浮窗是**窗口级**状态：Rust 的 `float` 插件负责把窗口改成 420×620、
   * 置顶、无边框（`set_decorations(false)`），`floating` 只决定这一层画什么。
   * 两者必须成对出现——只切布局不调窗口命令，会得到一个「版式是浮窗、窗口
   * 还是 1400×872」的四不像（2026-10-15 的真机门禁抓到过这一条）。这条与
   * 下面的 `exitFloatMode` 是对称的：进出浮窗都归这一层管。
   */
  const enterFloatMode = useCallback(async () => {
    if (floatTransitionPending.current) return;
    const enter = bridges.custom?.enterFloatMode;
    if (!enter) return;

    // 尺寸必须在切版式之前、命令发出之前取：它代表进入前的主窗内容区。
    const size = { width: window.innerWidth, height: window.innerHeight };
    floatTransitionPending.current = true;
    try {
      await enter(size);
      setFloating(true);
    } catch {
      // 窗口命令失败时保持常规版式；只有窗口和界面都切成功才算进入浮窗。
    } finally {
      floatTransitionPending.current = false;
    }
  }, [bridges]);
  const canExitFloatMode = floating && typeof bridges.custom?.exitFloatMode === "function";
  // 浮窗 + 监控标签 + 脉搏档：整条顶栏换成脉搏细头（R7）。其余标签、以及
  // iframe 触发浮窗时（仪表盘档）保持现状。
  const floatPulse = floating && tab === "monitor" && monitorView === "pulse";

  // 命令面板要的回调必须是稳定引用：动作表按它们记忆，每次渲染换个函数会让
  // useMemo 每帧失效，键盘高亮跟着被重置。
  const closePalette = useCallback(() => setPaletteOpen(false), []);
  const openSearchFromPalette = useCallback(() => {
    setPaletteOpen(false);
    setSearchOpen(true);
  }, []);
  const openSettingsFromPalette = useCallback(() => {
    setPaletteOpen(false);
    setSettingsOpen(true);
  }, []);
  const openShortcutsFromPalette = useCallback(() => {
    setPaletteOpen(false);
    setSheetOpen(true);
  }, []);
  const openRecentSessionFromPalette = useCallback((path: string) => {
    setPaletteOpen(false);
    setTab("analyzer");
    // recordId 为 null = 只落到会话本身；nonce 让同一 path 的再次请求也能被消费。
    setRevealRequest({ path, recordId: null, nonce: Date.now() });
  }, []);
  const openUsageViewFromPalette = useCallback((view: UsageView) => {
    setPaletteOpen(false);
    setTab("usage");
    usageViewSeq.current += 1;
    setUsageViewRequest({ view, nonce: usageViewSeq.current });
  }, []);
  const openSavedSearchFromPalette = useCallback((query: string) => {
    setPaletteOpen(false);
    setSearchOpen(true);
    searchSeedSeq.current += 1;
    setSearchSeed({ query, nonce: searchSeedSeq.current });
  }, []);

  /**
   * 铃铛面板与其他浮层互斥：两层同时开着会互相盖住，而且 Esc 的归属会变模糊。
   * 打开提醒面板时收起其它层；关闭时只关自己。
   */
  const setInboxOpenExclusive = useCallback((next: boolean) => {
    setInboxOpen(next);
    if (!next) return;
    setSearchOpen(false);
    setSettingsOpen(false);
    setPaletteOpen(false);
    setSheetOpen(false);
  }, []);

  const closeUsageDayRequest = useCallback(() => setUsageDayRequest(null), []);
  const closeUsageViewRequest = useCallback(() => setUsageViewRequest(null), []);
  const closeUsageCodexRequest = useCallback(() => setUsageCodexRequest(null), []);
  const closeSearchSeed = useCallback(() => setSearchSeed(null), []);
  const clearSearchFocus = useCallback((nonce: number) => {
    setSearchFocusRequest((current) => (current === nonce ? 0 : current));
  }, []);

  return (
    <ThemeProvider>
      <BridgesProvider bridges={bridges}>
        <NotificationProvider>
          <StartupUpdateCheck bridges={bridges} />
          <TrayHost onNavigate={setTab} />
          {/* 应用级官方越线提醒：不依赖当前标签页，停在会话分析 / 监控也生效。 */}
          <LimitAlertWatcher />
          {/* 大屏容器：`data-kiosk` 的落点，也是真机探针的锚点。外壳的收起规则在
              AppShell.module.css——只有那里选得到顶栏自己的类名。 */}
          <KioskRoot>
            <div className={styles.shell}>
              {floatPulse ? (
                <PulseFloatHeader onExit={() => void exitFloatMode()} />
              ) : (
                <header className={styles.topbar}>
                  <span className={styles.brand}>
                    <BrandMark size={18} />
                    <strong>CC Analyzer</strong>
                    {/* 版本徽章紧挨字标：升级是否生效，第一眼就能读到。 */}
                    <VersionBadge />
                  </span>
                  <WorkspaceTabs value={tab} onChange={setTab} />
                  <div className={styles.topbarActions}>
                    {canExitFloatMode ? (
                      <Button type="button" variant="primary" onClick={() => void exitFloatMode()}>
                        退出浮窗
                      </Button>
                    ) : null}
                    <AlertInboxButton
                      open={inboxOpen}
                      onOpenChange={setInboxOpenExclusive}
                      onOpenUsage={() => setTab("usage")}
                      onOpenDay={(dayStart) => {
                        usageDaySeq.current += 1;
                        setTab("usage");
                        setUsageDayRequest({
                          dayStart,
                          nonce: usageDaySeq.current
                        });
                      }}
                    />
                    <IconButton
                      label="全局搜索"
                      aria-expanded={searchOpen}
                      onClick={() => {
                        setInboxOpen(false);
                        setSearchOpen((open) => !open);
                      }}
                    >
                      <Icon name="search" size={16} />
                    </IconButton>
                    <IconButton
                      label="设置"
                      aria-expanded={settingsOpen}
                      onClick={() => {
                        setInboxOpen(false);
                        setSettingsOpen((open) => !open);
                      }}
                    >
                      <Icon name="settings" size={16} />
                    </IconButton>
                    <ThemeToggle />
                  </div>
                </header>
              )}
              {settingsOpen ? <ThresholdsPanel onClose={() => setSettingsOpen(false)} /> : null}
              <main className={styles.content}>
                <ErrorBoundary>
                  {/* 目录自检只包住主内容：顶栏、设置抽屉与浮层在「还没有数据」
                      时仍然可用。自检 ok 时原样渲染当前标签页，不改变布局。 */}
                  <ClaudeRootGate>
                    {/* Suspense 只包住当前标签页：顶栏与标签始终在它外面，
                        首次打开时外壳先出来，页面到达是「内容补上」而不是整屏
                        替换。三个 lazy 引用是模块级的，切回已访问标签同步完成。 */}
                    <Suspense
                      fallback={<RouteFallback variant={tab === "usage" ? "table" : "list"} />}
                    >
                      {tab === "analyzer" ? (
                        <SessionAnalyzerPage
                          revealRequest={revealRequest}
                          onRevealHandled={() => setRevealRequest(null)}
                          searchFocusRequest={searchFocusRequest}
                          onSearchFocusHandled={clearSearchFocus}
                        />
                      ) : tab === "usage" ? (
                        <UsageOverviewPage
                          // 提醒 → 日历某天的握手（Issue #501）：与页面内部
                          // 「里程碑 → 日历」同一条下钻通道，面板消费后收口。
                          dayRequest={usageDayRequest}
                          onDayRequestHandled={closeUsageDayRequest}
                          // 命令面板 → 用量子视图直达（Issue #549）。
                          viewRequest={usageViewRequest}
                          onViewRequestHandled={closeUsageViewRequest}
                          // 全局搜索的 Codex 命中 → 打开用量页的 Codex 会话面板
                          // 并展开该会话（Issue #555）。
                          codexRequest={usageCodexRequest}
                          onCodexRequestHandled={closeUsageCodexRequest}
                          // 压缩统计 top3 行的握手：切回会话分析并打开该会话
                          // （recordId 为 null = 只落到会话，不定位记录）。
                          onOpenSession={(session) => {
                            setTab("analyzer");
                            setRevealRequest({ path: session.path, recordId: null, nonce: Date.now() });
                          }}
                          // 错误事件行的握手（N1）：与全局搜索的 onReveal 同款——sidechain
                          // 事件 recordId=null，reveal 的既有语义就是「只落到会话」。
                          onRevealRecord={(path, recordId) => {
                            setTab("analyzer");
                            setRevealRequest({ path, recordId, nonce: Date.now() });
                          }}
                        />
                      ) : (
                        <MonitorPage
                          view={monitorView}
                          onViewChange={setMonitorView}
                          compact={floating}
                          onEnterFloat={enterFloatMode}
                          // 脉搏会话行的「打开会话」握手：与压缩统计 top3 行逐字同款。
                          onOpenSession={(path) => {
                            setTab("analyzer");
                            setRevealRequest({ path, recordId: null, nonce: Date.now() });
                          }}
                        />
                      )}
                    </Suspense>
                  </ClaudeRootGate>
                </ErrorBoundary>
              </main>
              {/* 浮层在 shell 之外顶层渲染；跳转先切回会话分析页再发请求。 */}
              <SearchPalette
                open={searchOpen}
                onClose={() => setSearchOpen(false)}
                onReveal={(path, recordId) => {
                  setTab("analyzer");
                  setRevealRequest({ path, recordId, nonce: Date.now() });
                }}
                onRevealCodex={(path) => {
                  setTab("usage");
                  usageCodexSeq.current += 1;
                  setUsageCodexRequest({ path, nonce: usageCodexSeq.current });
                }}
                initialQuery={searchSeed}
                onInitialQueryHandled={closeSearchSeed}
              />
              {/* 命令面板压在搜索之上：它会开搜索，反过来不会。 */}
              <CommandPaletteHost
                open={paletteOpen}
                onClose={closePalette}
                onNavigate={setTab}
                onOpenSearch={openSearchFromPalette}
                onOpenSettings={openSettingsFromPalette}
                onOpenShortcuts={openShortcutsFromPalette}
                onOpenRecentSession={openRecentSessionFromPalette}
                onOpenUsageView={openUsageViewFromPalette}
                onOpenSavedSearch={openSavedSearchFromPalette}
              />
              {/* 速查卡压在命令面板之上（130）：在面板里想不起某个键时正是它登场的时候。 */}
              <ShortcutSheet open={sheetOpen} onClose={() => setSheetOpen(false)} />
            </div>
          </KioskRoot>
        </NotificationProvider>
      </BridgesProvider>
    </ThemeProvider>
  );
}
