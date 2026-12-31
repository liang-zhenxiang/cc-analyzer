/**
 * 本机存储总览（Issue #563）：扫描 `localStorage` 里所有 `cca-*` 键，按分类
 * 汇总名称、用途与占用，并支持逐项重置。
 *
 * 边界：
 * - 只认 `cca-` 前缀的键；其它键（包括别的应用 / 调试遗留）完全不碰、不显示。
 * - 只读取键名与值的长度用于估算占用，**绝不把值渲染到界面**——备注、书签、
 *   搜索词、路径都可能敏感；返回值里也没有任何存储内容。
 * - 动态前缀键（`cca-limit-alerts:` / `cca-anomaly-alerts:`）按前缀聚成一行，
 *   统计匹配键的数量与合计占用；重置时删除所有匹配键。
 * - 大小口径：`localStorage` 按 UTF-16 码元保存（每个码元 2 字节），因此
 *   `bytes = (key.length + value.length) * 2`；这是对存储占用的估算，不含
 *   浏览器自身元数据，不是磁盘精确字节数。
 * - 纯函数不读时钟、不直接访问全局 `localStorage`（参数注入，Node 测试用内存
 *   mock 即可覆盖）；重置后的整页刷新由 UI 层负责。
 */

export type LocalStorageCategory = "preference" | "content" | "alert" | "other";

export type LocalStorageEntryKind = "exact" | "prefix";

export type LocalStorageEntry = {
  /** exact 键的完整键名，或 prefix 项的前缀（以 `:` 结尾）。 */
  key: string;
  /** 中文名称（主标题）。 */
  label: string;
  /** 用途说明（小字）；不得包含存储内容。 */
  description: string;
  category: LocalStorageCategory;
  kind: LocalStorageEntryKind;
};

/** 分类的固定展示顺序：偏好设置 → 用户内容 → 提醒记录 → 其他。 */
export const LOCAL_STORAGE_CATEGORY_ORDER: readonly LocalStorageCategory[] = [
  "preference",
  "content",
  "alert",
  "other"
];

export const LOCAL_STORAGE_CATEGORY_LABELS: Record<LocalStorageCategory, string> = {
  preference: "偏好设置",
  content: "用户内容",
  alert: "提醒记录",
  other: "其他"
};

/**
 * 已知的 `cca-*` 本机存储注册表（以代码里的常量为准）。
 *
 * 说明：
 * - `cca-claude-root-changed`、`cca-demo-change`、`cca-demo-enter`、`cca-demo-exit`
 *   是 `window` 事件名，不是 localStorage 键，因此不在此表；
 * - `cca-project-budgets-v1` 是旧版只读迁移键，保留列出以便用户清理；
 * - 未知的 `cca-*` 键会在扫描时归入「其他本机设置」逐条列出。
 */
export const LOCAL_STORAGE_ENTRIES: readonly LocalStorageEntry[] = [
  // ---------------- 偏好设置 ----------------
  {
    key: "cca-theme",
    label: "主题",
    description: "浅色、深色或跟随系统主题。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-accent",
    label: "强调色",
    description: "焦点环、链接与选中态使用的强调色。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-contrast",
    label: "界面对比度",
    description: "普通或高对比度档位。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-font-scale",
    label: "界面字号",
    description: "90%–130% 的字号缩放档位。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-kiosk",
    label: "大屏模式",
    description: "是否启用大屏模式（收起顶栏并把字号提到 130%）。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-kiosk-scale",
    label: "大屏前字号",
    description: "进入大屏模式前记录的字号档位，退出时还原。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-workspace-tab",
    label: "工作区标签",
    description: "上次停留的主页面：会话分析 / 用量总览 / 实时监控。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-monitor-view",
    label: "监控台视图",
    description: "实时监控下的子视图：脉搏 / 监控台 / 仪表盘。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-analyzer-view",
    label: "会话分析页视图",
    description: "会话分析页上次选择的视图标签（日志 / 树 / 上下文 / 改动 / 出血点 / 重放 / 时间轴 / 账单）。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-session-view",
    label: "会话列表视图",
    description: "侧栏会话列表按时间线或按项目分组显示。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-session-sort",
    label: "会话列表排序",
    description: "侧栏会话列表的排序键：最近时间 / Token / 时长 / 消息 / 工具调用 / 错误。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-session-collapsed",
    label: "会话列表折叠状态",
    description: "侧栏会话列表里已折叠的分组。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-usage-range",
    label: "用量时间范围",
    description: "用量页统计窗口：近 7 / 30 / 90 天。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-usage-view",
    label: "用量页视图",
    description: "用量页上次停留的子视图（用量 / 对照 / 里程碑 / 错误 / 年报 / 实验室 / 故事 / 项目）。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-usage-activity",
    label: "活跃时段视图",
    description: "活跃时段画成热力图还是时钟。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-usage-compare-a",
    label: "对照区间 A",
    description: "用量页对照视图的 A 区间预设。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-usage-compare-b",
    label: "对照区间 B",
    description: "用量页对照视图的 B 区间预设。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-billing-plan",
    label: "订阅计划与预算",
    description: "订阅计划档位、自定义 5 小时上限与周预算。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-subscription",
    label: "订阅声明",
    description: "是否声明使用订阅套餐；只影响成本数字旁的标签，不改金额。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-thresholds",
    label: "统计阈值",
    description: "记录明细行数、最慢工具条数等六项统计阈值。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-budget-calendar-on",
    label: "消耗日历月预算叠加层",
    description: "是否在消耗日历上显示月预算线。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-archive-enabled",
    label: "本地归档开关",
    description: "是否启用本地归档（只读统计与复制，不改动原始日志）。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-archive-interval",
    label: "自动归档间隔",
    description: "应用启动时自动归档的间隔：关闭 / 每天 / 每周。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-monthly-report-auto",
    label: "月度报告自动归档",
    description: "是否每月首次打开用量页时自动生成上月 Markdown 报告。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-branch-names-hidden",
    label: "隐藏分支名",
    description: "成本归因里隐藏分支名称的隐私开关。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-tray-visible",
    label: "常驻读数开关",
    description: "是否在 macOS 菜单栏 / Windows 托盘显示用量读数。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-tray-source",
    label: "常驻读数来源",
    description: "托盘读数取 Claude、Codex 还是合计。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-update-channel",
    label: "更新渠道",
    description: "软件更新使用稳定版还是 Beta 渠道。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-update-autocheck",
    label: "启动自动检查更新",
    description: "是否在启动时自动检查软件更新。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-claude-root",
    label: "自定义 Claude 目录",
    description: "开箱引导里选择的自定义 Claude 会话根目录（只存路径，此处不显示内容）。",
    category: "preference",
    kind: "exact"
  },
  {
    key: "cca-demo-mode",
    label: "演示模式",
    description: "是否处于演示模式；重置并刷新页面后会退出演示。",
    category: "preference",
    kind: "exact"
  },

  // ---------------- 用户内容 ----------------
  {
    key: "cca-session-notes-v1",
    label: "会话备注与标签",
    description: "你为会话写的备注与标签（按会话路径索引，内容不在此显示）。",
    category: "content",
    kind: "exact"
  },
  {
    key: "cca-session-bookmarks-v1",
    label: "会话书签",
    description: "记录级书签与标签（按会话路径索引，内容不在此显示）。",
    category: "content",
    kind: "exact"
  },
  {
    key: "cca-saved-searches",
    label: "保存的搜索",
    description: "命令面板里保存的命名搜索词（含你输入的查询文本）。",
    category: "content",
    kind: "exact"
  },
  {
    key: "cca-search-history-v1",
    label: "搜索历史",
    description: "最近搜索过的关键词（最多 10 条），只存本机。",
    category: "content",
    kind: "exact"
  },
  {
    key: "cca-recent-sessions-v1",
    label: "最近打开的会话",
    description: "最近打开过的会话（标题与项目显示名，不在此显示路径）。",
    category: "content",
    kind: "exact"
  },
  {
    key: "cca-recent-commands-v1",
    label: "最近使用的命令",
    description: "命令面板里最近执行过的命令。",
    category: "content",
    kind: "exact"
  },
  {
    key: "cca-pinned-sessions",
    label: "置顶会话",
    description: "置顶在侧栏顶部的会话（只存本机路径，不在此显示）。",
    category: "content",
    kind: "exact"
  },
  {
    key: "cca-custom-pricing-v1",
    label: "自定义模型价格",
    description: "为内置价格快照未覆盖的模型填写的单价。",
    category: "content",
    kind: "exact"
  },
  {
    key: "cca-project-budgets-v2",
    label: "项目月度预算",
    description: "各项目的月度预算默认值与按月覆盖记录。",
    category: "content",
    kind: "exact"
  },
  {
    key: "cca-project-budgets-v1",
    label: "旧版项目预算（只读迁移）",
    description: "旧版项目预算数据，只用于读取迁移；重置不影响新版预算。",
    category: "content",
    kind: "exact"
  },
  {
    key: "cca-monthly-budget-usd-v1",
    label: "月预算金额",
    description: "消耗日历里设置的每月预算（USD）。",
    category: "content",
    kind: "exact"
  },
  {
    key: "cca-usage-lens-v1",
    label: "用量视角",
    description: "用量页保存的视角（自命名的板块清单与当前激活项）。",
    category: "content",
    kind: "exact"
  },

  // ---------------- 提醒记录 ----------------
  {
    key: "cca-limit-alert-threshold",
    label: "越线提醒阈值",
    description: "用量达到所选百分比时提醒：70% / 80% / 90%，默认 80%。",
    category: "alert",
    kind: "exact"
  },
  {
    key: "cca-alert-rules-v1",
    label: "提醒规则与静音",
    description: "各提醒类型的开关与静音截止时间。",
    category: "alert",
    kind: "exact"
  },
  {
    key: "cca-alert-inbox-v1",
    label: "提醒中心记录",
    description: "提醒中心里的历史提醒（最多 50 条）。",
    category: "alert",
    kind: "exact"
  },
  {
    key: "cca-limit-alerts:",
    label: "越线提醒去重记录",
    description: "已提醒过的限额窗口时间戳，按窗口分条存储，避免同一窗口重复提醒。",
    category: "alert",
    kind: "prefix"
  },
  {
    key: "cca-anomaly-alerts:",
    label: "异常日提醒去重记录",
    description: "已提醒过的用量异常日时间戳，按日期分条存储，避免同一天重复提醒。",
    category: "alert",
    kind: "prefix"
  },
  {
    key: "cca-cost-anomaly-alerted-v1",
    label: "成本异常日提醒去重记录",
    description: "已提醒过的成本异常日时间戳，避免同一天重复提醒。",
    category: "alert",
    kind: "exact"
  },
  {
    key: "cca-monthly-budget-alerted-v1",
    label: "月预算提醒去重记录",
    description: "已提醒过的月预算档位时间戳，避免同一档位重复提醒。",
    category: "alert",
    kind: "exact"
  }
];

const EXACT_ENTRIES = new Map<string, LocalStorageEntry>();
const PREFIX_ENTRIES: LocalStorageEntry[] = [];
for (const entry of LOCAL_STORAGE_ENTRIES) {
  if (entry.kind === "prefix") PREFIX_ENTRIES.push(entry);
  else EXACT_ENTRIES.set(entry.key, entry);
}

const UNKNOWN_ENTRY = {
  label: "其他本机设置",
  description: "未登记的本机设置项（可能来自新版本或手动写入）。"
} as const;

export type LocalStorageReader = Pick<Storage, "length" | "key" | "getItem">;
export type LocalStorageResetter = Pick<Storage, "length" | "key" | "removeItem">;
export type LocalStorageLike = LocalStorageReader & LocalStorageResetter;

export type LocalStorageUsageEntry = {
  /** exact 键的完整键名，或 prefix 项的前缀（以 `:` 结尾）。 */
  key: string;
  label: string;
  description: string;
  kind: LocalStorageEntryKind;
  /** UTF-16 码元占用估算：`(key.length + value.length) * 2`（prefix 为合计）。 */
  bytes: number;
  /** prefix 项匹配到的实际键数；exact 项不设置。 */
  matches?: number;
};

export type LocalStorageUsageGroup = {
  category: LocalStorageCategory;
  label: string;
  entries: LocalStorageUsageEntry[];
  bytes: number;
};

export type LocalStorageUsage = {
  totalBytes: number;
  /** 列表行数（prefix 项聚合成一行）。 */
  itemCount: number;
  /** 实际匹配到的 `cca-*` 键数（prefix 展开计数）。 */
  keyCount: number;
  /** 只包含非空分类，顺序固定为偏好设置 → 用户内容 → 提醒记录 → 其他。 */
  groups: LocalStorageUsageGroup[];
};

/** 单个键的 UTF-16 占用估算（键 + 值，每码元 2 字节）。 */
export function estimateLocalStorageBytes(key: string, value: string): number {
  return (key.length + value.length) * 2;
}

type Bucket = {
  key: string;
  label: string;
  description: string;
  kind: LocalStorageEntryKind;
  category: LocalStorageCategory;
  bytes: number;
  matches: number;
};

/**
 * 扫描 storage 里所有 `cca-*` 键并汇总。
 *
 * - 已知 exact 键：存在才列出；
 * - prefix 项：聚合所有以该前缀开头的键，只有匹配到才列出，`matches` 为键数；
 * - 未知的 `cca-*` 键：归入「其他本机设置」逐条列出（按 key 字典序稳定排序）；
 * - 非 `cca-` 键完全忽略。
 *
 * storage 的读取异常（隐私模式 / 被禁用）会抛给调用方，由 UI 转成可读错误。
 */
export function collectLocalStorageUsage(storage: LocalStorageReader): LocalStorageUsage {
  const exactBuckets = new Map<string, Bucket>();
  const prefixBuckets = new Map<string, Bucket>();
  const unknownBuckets = new Map<string, Bucket>();
  let keyCount = 0;

  const length = storage.length;
  for (let index = 0; index < length; index += 1) {
    const name = storage.key(index);
    if (name === null || !name.startsWith("cca-")) continue;
    const value = storage.getItem(name) ?? "";
    const bytes = estimateLocalStorageBytes(name, value);
    keyCount += 1;

    const exact = EXACT_ENTRIES.get(name);
    if (exact) {
      const existing = exactBuckets.get(name);
      if (existing) existing.bytes += bytes;
      else {
        exactBuckets.set(name, {
          key: name,
          label: exact.label,
          description: exact.description,
          kind: "exact",
          category: exact.category,
          bytes,
          matches: 1
        });
      }
      continue;
    }

    const prefix = PREFIX_ENTRIES.find((entry) => name.startsWith(entry.key));
    if (prefix) {
      const existing = prefixBuckets.get(prefix.key);
      if (existing) {
        existing.bytes += bytes;
        existing.matches += 1;
      } else {
        prefixBuckets.set(prefix.key, {
          key: prefix.key,
          label: prefix.label,
          description: prefix.description,
          kind: "prefix",
          category: prefix.category,
          bytes,
          matches: 1
        });
      }
      continue;
    }

    const existingUnknown = unknownBuckets.get(name);
    if (existingUnknown) existingUnknown.bytes += bytes;
    else {
      unknownBuckets.set(name, {
        key: name,
        label: UNKNOWN_ENTRY.label,
        description: UNKNOWN_ENTRY.description,
        kind: "exact",
        category: "other",
        bytes,
        matches: 1
      });
    }
  }

  const byCategory = new Map<LocalStorageCategory, LocalStorageUsageEntry[]>();
  for (const category of LOCAL_STORAGE_CATEGORY_ORDER) byCategory.set(category, []);

  // 已知条目按注册表顺序输出；未知条目按 key 字典序排在「其他」末尾。
  for (const entry of LOCAL_STORAGE_ENTRIES) {
    const bucket =
      entry.kind === "prefix" ? prefixBuckets.get(entry.key) : exactBuckets.get(entry.key);
    if (!bucket) continue;
    byCategory.get(entry.category)?.push(toUsageEntry(bucket));
  }
  for (const key of [...unknownBuckets.keys()].sort()) {
    const bucket = unknownBuckets.get(key);
    if (bucket) byCategory.get("other")?.push(toUsageEntry(bucket));
  }

  const groups: LocalStorageUsageGroup[] = [];
  let totalBytes = 0;
  let itemCount = 0;
  for (const category of LOCAL_STORAGE_CATEGORY_ORDER) {
    const entries = byCategory.get(category) ?? [];
    if (entries.length === 0) continue;
    const bytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    totalBytes += bytes;
    itemCount += entries.length;
    groups.push({
      category,
      label: LOCAL_STORAGE_CATEGORY_LABELS[category],
      entries,
      bytes
    });
  }

  return { totalBytes, itemCount, keyCount, groups };
}

function toUsageEntry(bucket: Bucket): LocalStorageUsageEntry {
  if (bucket.kind === "prefix") {
    return {
      key: bucket.key,
      label: bucket.label,
      description: bucket.description,
      kind: bucket.kind,
      bytes: bucket.bytes,
      matches: bucket.matches
    };
  }
  return {
    key: bucket.key,
    label: bucket.label,
    description: bucket.description,
    kind: bucket.kind,
    bytes: bucket.bytes
  };
}

/** 目标是否按前缀匹配（注册表里的 prefix 项，或任何以 `:` 结尾的键）。 */
export function isPrefixStorageTarget(target: string): boolean {
  return (
    target.endsWith(":") ||
    LOCAL_STORAGE_ENTRIES.some((entry) => entry.kind === "prefix" && entry.key === target)
  );
}

/**
 * 重置一个 exact 键，或删除所有以 prefix 开头的键。
 *
 * - 只处理 `cca-*` 键：其它键（`not-cca` 之类）即使传进来也绝不会被删除；
 * - 先收集匹配键再删除，避免边遍历边删导致下标前移漏删；
 * - 返回实际删除的键数（不存在时为 0）。
 *
 * 删除失败（storage 不可用 / removeItem 抛错）会抛给调用方，由 UI 提示。
 */
export function resetLocalStorageEntry(target: string, storage: LocalStorageResetter): number {
  if (!target.startsWith("cca-")) return 0;
  const prefix = isPrefixStorageTarget(target);
  const matches: string[] = [];
  const length = storage.length;
  for (let index = 0; index < length; index += 1) {
    const name = storage.key(index);
    if (name === null || !name.startsWith("cca-")) continue;
    if (prefix ? name.startsWith(target) : name === target) matches.push(name);
  }
  for (const name of matches) storage.removeItem(name);
  return matches.length;
}
