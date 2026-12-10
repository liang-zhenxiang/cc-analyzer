//! 菜单栏 / 托盘常驻限额读数（Issue #150）。
//!
//! 边界很硬：**数字全由 web 侧算好再推过来**（与用量页同一份口径），这里只做两件事——
//! 把读数排成标题 / 提示文本，以及驱动托盘图标与菜单。任何在这里重算 5h / 周窗口的冲动
//! 都会立刻造出「第二套口径」，所以本模块不碰窗口数学。
//!
//! 文案的权威来源是设计规格 `.trellis/workspace/liangyuxiang/design-round-p-tray.md`
//! （§2 标题 / §3 提示 / §4 菜单 / §6 状态表）。改这里的任何一句都要回去逐字对表。
//!
//! 时间口径：`std::time` 拿不到本地时区，硬转「本地时间」只会得到错的钟点。所以对外文本
//! 一律走**相对时长**（「还有 2 小时 15 分关闭」「3 分钟前」）；超过 24 小时只写
//! 「超过一天前」——**不输出任何日期**，跨日就不会因时区差一天。

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use tauri::menu::MenuBuilder;
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager};

/// 托盘是否真的建起来了。真机门禁要一条**来自 Rust 的事实**（探针里的
/// `tray_created`），而不是靠人眼看截图里有没有图标——判定放脚本，事实留在这里。
static TRAY_CREATED: AtomicBool = AtomicBool::new(false);

/// 托盘图标 id：`update_tray_readout` / `set_tray_visible` 靠它找回句柄。
const TRAY_ID: &str = "cc-analyzer-tray";
const MAIN_WINDOW: &str = "main";

/// 接近限额的默认阈值（规格 §6 的 `share ≥ 0.8`，换算到 0–100 百分数域）。
///
/// Issue #436 起阈值跟随设置（70 / 80 / 90），由前端随读数传入
/// `alert_threshold`；这个常量只做两件事：老前端不传字段时的 serde 缺省值，
/// 以及收到非法值（非有限数）时的兜底。只作用于**已有分母**的层——没有预算
/// 就没有百分比，「接近」「超出」都无从谈起。
const DEFAULT_ALERT_THRESHOLD: f64 = 80.0;

/// 标题退回紧凑 token 的百分数上限（§2.4 的 `share ≥ 10`，换算到 0–100 域）：
/// 十几倍的百分比已不可读，token 数更诚实，也把标题宽度封在 5 个字符内。
const TITLE_TOKEN_FALLBACK_PERCENT: f64 = 1_000.0;

/// Windows `NOTIFYICONDATA.szTip` 的上限（§3.6，约 127 个 UTF-16 单元）。
const TOOLTIP_MAX_UTF16: usize = 127;

/// L5 估算说明（§3.4）。三处排版（Claude / 合计）共用同一句，避免措辞漂移。
const ESTIMATE_NOTE: &str = "百分比中的限额为社区估算值，非官方数字";

/// 菜单结构（§4）：`None` 是分隔线，数组顺序即显示顺序。三项恒定、不随读数状态增删。
const MENU_OPEN_LABEL: &str = "打开 CC Analyzer";
const MENU_USAGE_LABEL: &str = "用量总览";
const MENU_QUIT_LABEL: &str = "退出";
const TRAY_MENU: [Option<(&str, &str)>; 4] = [
    Some(("tray-open", MENU_OPEN_LABEL)),
    Some(("tray-usage", MENU_USAGE_LABEL)),
    None,
    Some(("tray-quit", MENU_QUIT_LABEL)),
];

/// 托盘创建成功与否，供真机探针读取。
///
/// 非 macOS 构建里没有调用方（探针代码不编译），但这是刻意保留的取证接口，
/// 不该因为当前没人调用就从编译里消失。
#[allow(dead_code)]
pub fn created() -> bool {
    TRAY_CREATED.load(Ordering::SeqCst)
}

/// 读数来源（Issue #478）。缺省 Claude；未知值一律退回 Claude——一次写坏的
/// localStorage 不该让托盘换一套口径。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TraySource {
    #[default]
    Claude,
    Codex,
    Both,
}

impl<'de> Deserialize<'de> for TraySource {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        // 用 JSON 值接住字段：字符串以外的类型（null、数字、对象）也只退回
        // Claude，不让一个写坏的 source 让整条读数反序列化失败、托盘停更。
        let raw = serde_json::Value::deserialize(deserializer)?;
        Ok(match raw.as_str() {
            Some("codex") => Self::Codex,
            Some("both") => Self::Both,
            // "claude" 与任何损坏值都退回默认，与前端 readTraySource 同口径。
            _ => Self::Claude,
        })
    }
}

/// 同一滚动窗口里的两个 token 读数（5 小时 / 7 天），不含百分比。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenPairReadout {
    pub block_tokens: u64,
    pub weekly_tokens: u64,
}

/// 与 Issue #150 契约里的 TS 类型逐字对应。`rename_all = "camelCase"` 让前端直接
/// `invoke` 传过来的对象能对上字段。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayReadout {
    /// 5 小时计费窗口；没有任何活动时为 `null`。
    pub block: Option<BlockReadout>,
    /// 滚动 7 天。
    pub weekly: WeeklyReadout,
    /// 读数生成时刻（epoch 毫秒）。
    pub computed_at: u64,
    /// 本次读数里是否含估算 / 推算（provenance 语言，与页面一致）。
    pub has_estimate: bool,
    /// 越线提醒阈值（0–100 的百分数），跟随设置由前端传入。
    ///
    /// `serde(default)` 保留旧前端兼容：字段缺失时退回 §6 的 80，而不是让整条
    /// 读数反序列化失败、托盘静默停止更新。非法值（非有限数）由
    /// `TrayReadout::alert_threshold` 收口。
    #[serde(default = "default_alert_threshold")]
    pub alert_threshold: f64,
    /// 读数来源（Issue #478）。旧前端不传时退回 Claude，标题与提示逐字不变。
    #[serde(default)]
    pub source: TraySource,
    /// Codex 的滚动近 5 小时 / 7 天；`source` 含 Codex 时由前端给出。
    #[serde(default)]
    pub codex: Option<TokenPairReadout>,
    /// Claude + Codex 在同一滚动窗口里的合计；仅合计模式出现。
    #[serde(default)]
    pub combined: Option<TokenPairReadout>,
}

fn default_alert_threshold() -> f64 {
    DEFAULT_ALERT_THRESHOLD
}

impl TrayReadout {
    /// 实际用于比较的阈值：非有限数退回默认值，其余夹到 0–100。
    /// 前端设置只有 70 / 80 / 90 三档，夹取是防御性的——宿主收到坏 JSON 时
    /// 不该让 `status_suffix` 永远不成立。
    fn alert_threshold(&self) -> f64 {
        if self.alert_threshold.is_finite() {
            self.alert_threshold.clamp(0.0, 100.0)
        } else {
            DEFAULT_ALERT_THRESHOLD
        }
    }

    /// 实际排版用的来源：新字段缺失时退回 Claude（旧前端 / 半截 payload）。
    /// 这条兜底比「渲染一个空标题」更接近旧行为，也不会让托盘停更。
    fn effective_source(&self) -> TraySource {
        match self.source {
            TraySource::Codex if self.codex.is_none() => TraySource::Claude,
            TraySource::Both if self.combined.is_none() => TraySource::Claude,
            other => other,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockReadout {
    pub used_tokens: u64,
    /// **0–100 的百分数**（不是 0–1 的小数），与用量页 `BillingWindowCard` 同单位
    /// （`consumed / limit * 100`）。文本用 `f64::round` 取整后拼 `%`。
    /// `null` = 没设预算（沿用「没有分母就没有比率」的立场，绝不填 0）。
    pub percent: Option<f64>,
    /// 窗口开启时刻。文本不渲染它，但它是契约的一部分（web 侧会传），
    /// 保留字段以免将来补「窗口从几点开始」时又要动契约。
    #[allow(dead_code)]
    pub starts_at: u64,
    pub ends_at: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeeklyReadout {
    pub used_tokens: u64,
    /// 同 `BlockReadout::percent`：**0–100 的百分数**。
    pub percent: Option<f64>,
    pub days: u32,
}

/// 当前 epoch 毫秒。命令入口统一用它，纯函数则显式接收 `now_ms`（便于单测）。
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// 菜单栏标题（§2）。**只放一个读数**：主层是 5 小时窗口，`block === null` 时退回滚动
/// 7 天，两层都无 → 空标题（只留图标）。标题不含汉字、数字与单位无空格、≤5 个字符。
///
/// 这是纯排版，不含平台门——Windows 的「标题恒为空」在 `platform_title` 里处理，
/// 好让 §6 状态表在任意平台的 CI 上都能逐字断言。
///
/// Issue #478：按来源分支。Claude 走原逻辑（逐字不变）；Codex / 合计只放 token，
/// **没有百分比、没有 `!`**——它们没有套餐分母。
pub fn title_text(readout: Option<&TrayReadout>) -> String {
    let Some(readout) = readout else {
        // 无读数：空标题，不写「尚未计算」——菜单栏没有放这句话的地方（§6 ①）。
        return String::new();
    };
    match readout.effective_source() {
        TraySource::Claude => claude_title(readout),
        TraySource::Codex => pair_title(readout.codex.as_ref()),
        TraySource::Both => pair_title(readout.combined.as_ref()),
    }
}

/// Claude 模式的标题：§6 状态表的原逻辑，一个字符都不改。
fn claude_title(readout: &TrayReadout) -> String {
    let alert_threshold = readout.alert_threshold();
    match readout.block.as_ref() {
        Some(block) => match block.percent {
            // 极端比率退回 token（§2.4）。
            Some(percent) if percent >= TITLE_TOKEN_FALLBACK_PERCENT => {
                format!("!{}", format_tray_tokens(block.used_tokens))
            }
            Some(percent) => {
                let text = percent_text(percent);
                // 接近限额 / 超预算：前置半角 `!`，与数字之间不留空格（§2.5）。
                if percent >= alert_threshold {
                    format!("!{text}")
                } else {
                    text
                }
            }
            // 没设预算：只给 token，不编一个百分比出来（§2.2）。
            None => format_tray_tokens(block.used_tokens),
        },
        // 本窗口无活动：退回周 token；周也没有量 → 空标题（§2.2 / §6 ⑥）。
        None => {
            if readout.weekly.used_tokens > 0 {
                format_tray_tokens(readout.weekly.used_tokens)
            } else {
                String::new()
            }
        }
    }
}

/// Codex / 合计模式的标题：滚动 5 小时优先，退到滚动 7 天；没有活动就是空标题。
/// 沿用既有的紧凑 token 写法，不新增单位，也不挂 `!`（没有分母）。
fn pair_title(pair: Option<&TokenPairReadout>) -> String {
    let Some(pair) = pair else {
        return String::new();
    };
    if pair.block_tokens > 0 {
        format_tray_tokens(pair.block_tokens)
    } else if pair.weekly_tokens > 0 {
        format_tray_tokens(pair.weekly_tokens)
    } else {
        String::new()
    }
}

/// 平台标题：Windows 的托盘图标没有旁注文字（§2.1），标题**恒为空字符串**，不靠
/// `set_title` 在 Windows 上静默失败来兜。
fn platform_title(readout: Option<&TrayReadout>) -> String {
    if cfg!(target_os = "windows") {
        String::new()
    } else {
        title_text(readout)
    }
}

/// 悬停提示（§3）。行序固定：5 小时窗口 → 倒计时 → 滚动 7 天 → 数据时间·来源 →
/// （条件）估算标注。时间一律相对。
///
/// 这是 **Windows 语义**的包装（保留给既有测试与老调用方）；生产路径改用
/// `platform_tooltip_text`，免得 macOS 也被 127 单元的上限误伤。
///
/// 非测试构建里没有调用方，但它是既有契约的一部分，不该因为生产路径迁移就从
/// 编译里消失（与 `created()` 同一条理由）。
#[allow(dead_code)]
pub fn tooltip_text(readout: Option<&TrayReadout>, now_ms: u64) -> String {
    platform_tooltip_text(readout, now_ms, true)
}

/// 平台感知的悬停提示。Windows 的 `NOTIFYICONDATA.szTip` 有 127 个 UTF-16
/// 单元的上限，超限时走 `fit_tooltip` 的降级；macOS 没有这个限制，直接返回
/// 完整正文——合计模式的「（接近限额）」不会被白白吞掉。
pub fn platform_tooltip_text(readout: Option<&TrayReadout>, now_ms: u64, windows: bool) -> String {
    let Some(readout) = readout else {
        // 无读数：三行如实说明，第二行是唯一的动作指路（§3.2）。不显示 0。
        return "尚未计算\n打开应用并切到「用量总览」生成读数\n读自本地日志".to_string();
    };
    if windows {
        fit_tooltip(
            tooltip_body(readout, now_ms, true),
            tooltip_body(readout, now_ms, false),
        )
    } else {
        tooltip_body(readout, now_ms, true)
    }
}

/// 拼出提示正文。按来源分支；`include_l1_status` 为假时省掉阈值括注
/// （§3.6 的降级位；数字本身已自明）。Windows 降级仍然**只删 Claude 状态括注**，
/// 来源 / 时间 / 估算 / 构成行一行都不许删。
fn tooltip_body(readout: &TrayReadout, now_ms: u64, include_l1_status: bool) -> String {
    match readout.effective_source() {
        TraySource::Claude => claude_tooltip_body(readout, now_ms, include_l1_status),
        TraySource::Codex => codex_tooltip_body(readout, now_ms),
        TraySource::Both => combined_tooltip_body(readout, now_ms, include_l1_status),
    }
}

/// Claude 模式的提示正文（§3 原逻辑，逐字不变）。
fn claude_tooltip_body(readout: &TrayReadout, now_ms: u64, include_l1_status: bool) -> String {
    let mut lines: Vec<String> = Vec::new();
    let alert_threshold = readout.alert_threshold();

    // L1 5 小时窗口行 + L2 倒计时行。block 为 null 时没有窗口可倒计时，L2 整行省掉——
    // 造一句规格里没有的占位文案，不如不写（§3.1 的词表里没有它）。
    match readout.block.as_ref() {
        Some(block) => {
            let tokens = format_tray_tokens(block.used_tokens);
            match block.percent {
                Some(percent) => {
                    let mut line = format!("5 小时窗口 {tokens} · 已用 {}", percent_text(percent));
                    if include_l1_status {
                        if let Some(suffix) = status_suffix(percent, alert_threshold) {
                            line.push_str(suffix);
                        }
                    }
                    lines.push(line);
                }
                None => lines.push(format!("5 小时窗口 {tokens}")),
            }
            lines.push(countdown_text(now_ms, block.ends_at));
        }
        None => lines.push("5 小时窗口内暂无活动".to_string()),
    }

    // L3：滚动 7 天行。越线标记对周层同样生效（Issue #436 的验收项）——
    // 阈值是同一枚设置，两层不能只在 5 小时层显示「接近限额」。
    let weekly_tokens = format_tray_tokens(readout.weekly.used_tokens);
    let days = readout.weekly.days;
    match readout.weekly.percent {
        Some(percent) => {
            let mut line = format!(
                "滚动 {days} 天 {weekly_tokens} · 已用 {}",
                percent_text(percent)
            );
            if include_l1_status {
                if let Some(suffix) = status_suffix(percent, alert_threshold) {
                    line.push_str(suffix);
                }
            }
            lines.push(line);
        }
        None => lines.push(format!("滚动 {days} 天 {weekly_tokens}（未设周预算）")),
    }

    // L4：数据时间 · 来源。来源如实（读自本地日志），时间必须每次写出（§3.3 / §3.4）。
    lines.push(provenance_line(readout, now_ms));

    // L5：仅含估算时出现——百分比的**分母**是社区估算值（§3.4）。
    if readout.has_estimate {
        lines.push(ESTIMATE_NOTE.to_string());
    }

    lines.join("\n")
}

/// Codex 模式的提示：只有滚动近 5 小时 / 滚动 7 天两行——没有百分比、
/// 没有 `!`、没有倒计时（Codex 没有 Claude 那种计费块）。
fn codex_tooltip_body(readout: &TrayReadout, now_ms: u64) -> String {
    let pair = readout.codex.as_ref();
    let block = pair.map(|pair| pair.block_tokens).unwrap_or(0);
    let weekly = pair.map(|pair| pair.weekly_tokens).unwrap_or(0);
    [
        format!("Codex 近 5 小时 {}", format_tray_tokens(block)),
        format!("Codex 滚动 7 天 {}", format_tray_tokens(weekly)),
        provenance_line(readout, now_ms),
    ]
    .join("\n")
}

/// 合计模式的提示：先把构成讲清楚（合计 / Claude / Codex 各一行），再单独给
/// Claude 的套餐百分比。阈值括注**只挂在百分比那一行**——挂在「合计 token」
/// 旁边会被误读成合计接近限额。
fn combined_tooltip_body(readout: &TrayReadout, now_ms: u64, include_l1_status: bool) -> String {
    let combined = readout.combined.as_ref();
    let total_block = combined.map(|pair| pair.block_tokens).unwrap_or(0);
    let total_weekly = combined.map(|pair| pair.weekly_tokens).unwrap_or(0);
    let codex_block = readout
        .codex
        .as_ref()
        .map(|pair| pair.block_tokens)
        .unwrap_or(0);
    let codex_weekly = readout
        .codex
        .as_ref()
        .map(|pair| pair.weekly_tokens)
        .unwrap_or(0);
    // 前端保证 `combined ≥ codex`；饱和减法只是防御坏 payload，不让某一行变成负数。
    let claude_block = total_block.saturating_sub(codex_block);
    let claude_weekly = total_weekly.saturating_sub(codex_weekly);

    let mut lines = vec![
        format!(
            "合计 近 5 小时 {} · 滚动 7 天 {}",
            format_tray_tokens(total_block),
            format_tray_tokens(total_weekly)
        ),
        format!(
            "Claude 近 5 小时 {} · 滚动 7 天 {}",
            format_tray_tokens(claude_block),
            format_tray_tokens(claude_weekly)
        ),
        format!(
            "Codex 近 5 小时 {} · 滚动 7 天 {}",
            format_tray_tokens(codex_block),
            format_tray_tokens(codex_weekly)
        ),
    ];

    if let Some(line) = claude_percent_line(readout, include_l1_status) {
        lines.push(line);
    }
    lines.push(provenance_line(readout, now_ms));
    if readout.has_estimate {
        lines.push(ESTIMATE_NOTE.to_string());
    }
    lines.join("\n")
}

/// 合计模式里 Claude 的套餐百分比行。两层百分比都在时合并成一行；阈值取两层
/// 的较大值——与 Claude 模式「两层同源」的立场一致，但括注只出现一次。
fn claude_percent_line(readout: &TrayReadout, include_l1_status: bool) -> Option<String> {
    let block_percent = readout.block.as_ref().and_then(|block| block.percent);
    let weekly_percent = readout.weekly.percent;
    let mut parts: Vec<String> = Vec::new();
    if let Some(percent) = block_percent {
        parts.push(format!("5 小时窗口 {}", percent_text(percent)));
    }
    if let Some(percent) = weekly_percent {
        parts.push(format!(
            "滚动 {} 天 {}",
            readout.weekly.days,
            percent_text(percent)
        ));
    }
    if parts.is_empty() {
        return None;
    }

    let mut line = format!("Claude 套餐：{}", parts.join(" · "));
    if include_l1_status {
        let highest = block_percent
            .into_iter()
            .chain(weekly_percent)
            .fold(f64::NEG_INFINITY, f64::max);
        if let Some(suffix) = status_suffix(highest, readout.alert_threshold()) {
            line.push_str(suffix);
        }
    }
    Some(line)
}

/// L4 的统一文案：数据时间 · 来源（§3.3 / §3.4）。
fn provenance_line(readout: &TrayReadout, now_ms: u64) -> String {
    format!(
        "读数生成于 {} · 读自本地日志",
        relative_time(now_ms, readout.computed_at)
    )
}

/// §3.6：Windows 提示超过 127 个 UTF-16 单元时，先删 L1 的括注（数字本身已自明），
/// **绝不删 L4 / L5**（来源与估算不许藏）。抽成纯函数是为了让这条降级也能单测。
fn fit_tooltip(with_status: String, without_status: String) -> String {
    if utf16_len(&with_status) <= TOOLTIP_MAX_UTF16 {
        with_status
    } else {
        without_status
    }
}

/// Windows 计数用的是 UTF-16 单元，不是 Unicode 标量数（BMP 内两者相同，本模块全是 BMP）。
fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// 状态后缀（§3.1）：近 / 超预算并入 L1 以括号表达。入参是 0–100 的百分数，
/// 阈值由设置传入（Issue #436），不再写死 80。
fn status_suffix(percent: f64, threshold: f64) -> Option<&'static str> {
    if percent >= 100.0 {
        Some("（已超预算）")
    } else if percent >= threshold {
        Some("（接近限额）")
    } else {
        None
    }
}

/// 百分比文本。契约字段是 **0–100 的百分数**，取整规则用 `f64::round`
/// （四舍五入、`.5` 远离 0；对正数与前端 `Math.round` 一致）。**照实、不封顶**
/// （§2.4）——`112.0 → 112%`，绝不写 `100%` / `100%+`。
fn percent_text(percent: f64) -> String {
    format!("{}%", percent.round() as i64)
}

/// 紧凑 token（§2.3 的 `format_tray_tokens`）。无千分位、数字与单位无空格。
fn format_tray_tokens(tokens: u64) -> String {
    const THOUSAND: u64 = 1_000;
    const MILLION: u64 = 1_000_000;
    const BILLION: u64 = 1_000_000_000;

    if tokens < THOUSAND {
        return tokens.to_string();
    }
    if tokens < MILLION {
        let thousands = (tokens + 500) / THOUSAND;
        // 边界：999_500 四舍五入成 1000k → 规范化成 1M，绝不允许出现 1000k（§2.3）。
        if thousands >= THOUSAND {
            return "1M".to_string();
        }
        return format!("{thousands}k");
    }
    if tokens < 10_000_000 {
        return format!("{:.1}M", tokens as f64 / MILLION as f64);
    }
    if tokens < BILLION {
        return format!("{}M", (tokens + 500_000) / MILLION);
    }
    format!("{:.1}B", tokens as f64 / BILLION as f64)
}

/// 倒计时成句（§3.1 L2 / §3.3）：`还有 2 小时 15 分关闭` / `还有 45 分钟关闭` /
/// `还有 2 小时关闭`；`now > endsAt` → `已关闭`。
fn countdown_text(now_ms: u64, ends_at: u64) -> String {
    if now_ms > ends_at {
        return "已关闭".to_string();
    }
    let total_minutes = (ends_at - now_ms) / 60_000;
    let hours = total_minutes / 60;
    let minutes = total_minutes % 60;
    if hours > 0 {
        if minutes > 0 {
            format!("还有 {hours} 小时 {minutes} 分关闭")
        } else {
            format!("还有 {hours} 小时关闭")
        }
    } else {
        format!("还有 {minutes} 分钟关闭")
    }
}

/// 数据时间的相对档位（§3.3）：`刚刚` / `N 分钟前` / `N 小时前`；超过 24 小时写
/// 「超过一天前」——**不落任何日期**，免得靠 UTC 猜本地日期差一天。中文量词留空格
/// （`3 分钟前`）。时钟回拨时不显示负数，退回「刚刚」。
fn relative_time(now_ms: u64, ts_ms: u64) -> String {
    if ts_ms >= now_ms {
        return "刚刚".to_string();
    }
    let diff = now_ms - ts_ms;
    let minutes = diff / 60_000;
    if minutes < 1 {
        return "刚刚".to_string();
    }
    if minutes < 60 {
        return format!("{minutes} 分钟前");
    }
    let hours = diff / 3_600_000;
    if hours < 24 {
        return format!("{hours} 小时前");
    }
    "超过一天前".to_string()
}

/// 显示并聚焦主窗口。菜单里的「打开」与「用量总览」都要真的把窗口亮出来，
/// 不能只 emit 事件——应用可能整个被别的窗口盖住。
fn focus_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// 创建托盘图标与菜单。失败不外抛给整个应用——托盘建不起来（例如 Linux 桌面没有
/// StatusNotifier 宿主）只意味着少了常驻读数，应用本身照常可用。
///
/// **不按 `target_os` 门控**：门控会让非 macOS 的 CI 连这段都编译不到，重蹈 #160。
pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let mut menu = MenuBuilder::new(app);
    for entry in TRAY_MENU {
        menu = match entry {
            Some((id, label)) => menu.text(id, label),
            None => menu.separator(),
        };
    }
    let menu = menu.build()?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        // 左键点图标也弹菜单：菜单里两项都带「显示 + 聚焦」，行为一致。
        .show_menu_on_left_click(true)
        .tooltip(platform_tooltip_text(
            None,
            now_ms(),
            cfg!(target_os = "windows"),
        ))
        .title(platform_title(None))
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray-open" => focus_main(app),
            "tray-usage" => {
                focus_main(app);
                // 切到用量标签页这件事归 web 侧；Rust 只发信号。
                let _ = app.emit("tray:navigate", "usage");
            }
            "tray-quit" => app.exit(0),
            _ => {}
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    // 没有图标时不设 icon，退化成纯标题（Linux 上标题还需配菜单才可见，菜单已给）。

    match builder.build(app) {
        Ok(_) => {
            TRAY_CREATED.store(true, Ordering::SeqCst);
            println!("tray: 已创建");
            Ok(())
        }
        Err(err) => {
            eprintln!("tray: 创建失败（{err}）");
            Err(err)
        }
    }
}

/// 前端把新读数推过来（`null` = 还没有读数）。
#[tauri::command]
pub fn update_tray_readout(app: AppHandle, readout: Option<TrayReadout>) -> Result<(), String> {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        // 开关关掉 / 平台不支持时托盘不存在，静默忽略即可：前端仍按契约推送。
        return Ok(());
    };
    let now = now_ms();
    tray.set_tooltip(Some(platform_tooltip_text(
        readout.as_ref(),
        now,
        cfg!(target_os = "windows"),
    )))
    .map_err(|err| err.to_string())?;
    // Windows 上标题恒为空（platform_title 已处理），set_title 的失败也一并忽略。
    let _ = tray.set_title(Some(platform_title(readout.as_ref())));
    Ok(())
}

/// 设置里的开关：显示 / 隐藏常驻读数。
#[tauri::command]
pub fn set_tray_visible(app: AppHandle, visible: bool) -> Result<(), String> {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        tray.set_visible(visible).map_err(|err| err.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 固定「现在」，让相对时长可断言。
    const NOW: u64 = 1_700_000_000_000;
    const MINUTE: u64 = 60_000;
    const HOUR: u64 = 3_600_000;

    fn readout(
        block: Option<BlockReadout>,
        weekly: WeeklyReadout,
        has_estimate: bool,
    ) -> TrayReadout {
        TrayReadout {
            block,
            weekly,
            computed_at: NOW - 3 * MINUTE,
            has_estimate,
            alert_threshold: DEFAULT_ALERT_THRESHOLD,
            source: TraySource::Claude,
            codex: None,
            combined: None,
        }
    }

    /// Issue #478：按来源构造读数；Claude 字段由调用方按需给出。
    fn sourced_readout(
        source: TraySource,
        codex: Option<TokenPairReadout>,
        combined: Option<TokenPairReadout>,
        block: Option<BlockReadout>,
        weekly: WeeklyReadout,
        has_estimate: bool,
    ) -> TrayReadout {
        TrayReadout {
            source,
            codex,
            combined,
            ..readout(block, weekly, has_estimate)
        }
    }

    /// 自定义越线阈值：标题与提示（5 小时 + 周两层）都跟随它。
    fn readout_with_threshold(
        block: Option<BlockReadout>,
        weekly: WeeklyReadout,
        threshold: f64,
    ) -> TrayReadout {
        TrayReadout {
            alert_threshold: threshold,
            ..readout(block, weekly, false)
        }
    }

    /// 窗口在 `NOW + ends_in_ms` 关闭。
    fn block(used_tokens: u64, percent: Option<f64>, ends_in_ms: u64) -> BlockReadout {
        block_at(used_tokens, percent, NOW + ends_in_ms)
    }

    /// 窗口在绝对时刻 `ends_at` 关闭（`ends_at < NOW` 用来测「已关闭」）。
    fn block_at(used_tokens: u64, percent: Option<f64>, ends_at: u64) -> BlockReadout {
        BlockReadout {
            used_tokens,
            percent,
            starts_at: NOW - HOUR,
            ends_at,
        }
    }

    fn weekly(used_tokens: u64, percent: Option<f64>) -> WeeklyReadout {
        WeeklyReadout {
            used_tokens,
            percent,
            days: 7,
        }
    }

    fn first_line(text: &str) -> &str {
        text.lines().next().unwrap_or("")
    }

    fn has_cjk(text: &str) -> bool {
        text.chars().any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c))
    }

    /// §7.4：标题形状 `/^!?\d+(\.\d+)?(k|M|B|%)$/`，不引 regex 依赖，手写等价判定。
    fn looks_like_title_shape(text: &str) -> bool {
        let mut chars = text.chars().peekable();
        if chars.peek() == Some(&'!') {
            chars.next();
        }
        let mut digits = 0;
        while matches!(chars.peek(), Some(c) if c.is_ascii_digit()) {
            chars.next();
            digits += 1;
        }
        if digits == 0 {
            return false;
        }
        if chars.peek() == Some(&'.') {
            chars.next();
            let mut fraction = 0;
            while matches!(chars.peek(), Some(c) if c.is_ascii_digit()) {
                chars.next();
                fraction += 1;
            }
            if fraction == 0 {
                return false;
            }
        }
        matches!(chars.next(), Some('k' | 'M' | 'B' | '%')) && chars.next().is_none()
    }

    // --- §6 状态表：六个状态各一个夹具，标题与提示首行逐字对照 ---

    #[test]
    fn the_six_states_match_the_design_table() {
        let cases: [(&str, Option<TrayReadout>, &str, &str); 6] = [
            ("① 无读数", None, "", "尚未计算"),
            (
                "② 有读数 · 无预算",
                Some(readout(
                    Some(block(88_000, None, 2 * HOUR + 15 * MINUTE)),
                    weekly(246_000, None),
                    false,
                )),
                "88k",
                "5 小时窗口 88k",
            ),
            (
                "③ 有预算 · 正常",
                Some(readout(
                    Some(block(88_000, Some(42.0), 2 * HOUR + 15 * MINUTE)),
                    weekly(246_000, Some(42.0)),
                    false,
                )),
                "42%",
                "5 小时窗口 88k · 已用 42%",
            ),
            (
                "④ 接近限额",
                Some(readout(
                    Some(block(88_000, Some(91.0), 2 * HOUR + 15 * MINUTE)),
                    weekly(246_000, Some(42.0)),
                    false,
                )),
                "!91%",
                "5 小时窗口 88k · 已用 91%（接近限额）",
            ),
            (
                "⑤ 超预算",
                Some(readout(
                    Some(block(88_000, Some(112.0), 2 * HOUR + 15 * MINUTE)),
                    weekly(246_000, Some(42.0)),
                    false,
                )),
                "!112%",
                "5 小时窗口 88k · 已用 112%（已超预算）",
            ),
            (
                "⑥ 有读数 · 本窗口无活动",
                Some(readout(None, weekly(620_000, None), false)),
                "620k",
                "5 小时窗口内暂无活动",
            ),
        ];

        for (name, fixture, expected_title, expected_first_line) in cases {
            let readout_ref = fixture.as_ref();
            assert_eq!(
                title_text(readout_ref),
                expected_title,
                "{name}：标题与 §6 状态表不符"
            );
            let tooltip = tooltip_text(readout_ref, NOW);
            assert_eq!(
                first_line(&tooltip),
                expected_first_line,
                "{name}：提示首行与 §6 状态表不符（{tooltip}）"
            );
        }
    }

    #[test]
    fn null_readout_title_is_empty_and_has_no_zero() {
        assert_eq!(title_text(None), "");
        let tooltip = tooltip_text(None, NOW);
        assert!(tooltip.contains("尚未计算"), "{tooltip}");
        assert!(!tooltip.contains('0'), "无读数不该出现 0：{tooltip}");
    }

    #[test]
    fn both_layers_empty_gives_an_empty_title() {
        // block 为 null 且周窗口没有量 → 空标题（不是「尚未计算」）。
        let fixture = readout(None, weekly(0, None), false);
        assert_eq!(title_text(Some(&fixture)), "");
    }

    #[test]
    fn alert_threshold_follows_the_setting_on_both_layers() {
        // 85% 在默认 80 下越线；把阈值抬到 90 后，标题与提示都不再标「接近限额」。
        let fixture = readout_with_threshold(
            Some(block(88_000, Some(85.0), 2 * HOUR)),
            weekly(246_000, Some(85.0)),
            90.0,
        );
        assert_eq!(title_text(Some(&fixture)), "85%");
        let tooltip = tooltip_text(Some(&fixture), NOW);
        assert!(!tooltip.contains("接近限额"), "{tooltip}");

        // 降到 70 后 5 小时与周两层都带标记——阈值是一枚设置，两层同源。
        let fixture = readout_with_threshold(
            Some(block(88_000, Some(85.0), 2 * HOUR)),
            weekly(246_000, Some(85.0)),
            70.0,
        );
        assert_eq!(title_text(Some(&fixture)), "!85%");
        let tooltip = tooltip_text(Some(&fixture), NOW);
        assert_eq!(tooltip.matches("（接近限额）").count(), 2, "{tooltip}");
    }

    #[test]
    fn missing_alert_threshold_falls_back_to_eighty() {
        // 老前端不传字段：serde 缺省 80，行为与 Issue #150 契约逐字相同。
        let legacy: TrayReadout = serde_json::from_value(serde_json::json!({
            "block": null,
            "weekly": { "usedTokens": 0, "percent": null, "days": 7 },
            "computedAt": NOW,
            "hasEstimate": false
        }))
        .expect("缺 alert_threshold 的旧读数必须仍能反序列化");
        assert_eq!(legacy.alert_threshold(), DEFAULT_ALERT_THRESHOLD);
    }

    #[test]
    fn camel_case_alert_threshold_is_accepted_from_the_frontend() {
        // 前端按 camelCase 传 `alertThreshold`；这里锁住 serde 的字段映射，
        // 免得契约名对不上时托盘静默退回 80。
        let parsed: TrayReadout = serde_json::from_value(serde_json::json!({
            "block": null,
            "weekly": { "usedTokens": 0, "percent": null, "days": 7 },
            "computedAt": NOW,
            "hasEstimate": false,
            "alertThreshold": 70.0
        }))
        .expect("带 alertThreshold 的读数必须能反序列化");
        assert_eq!(parsed.alert_threshold(), 70.0);
    }

    // --- §7.1 / §7.2 / §7.3 ---

    #[test]
    fn without_a_budget_no_percent_appears_anywhere() {
        let fixture = readout(
            Some(block(88_000, None, 2 * HOUR)),
            weekly(246_000, None),
            false,
        );
        let title = title_text(Some(&fixture));
        let tooltip = tooltip_text(Some(&fixture), NOW);
        assert!(!title.contains('%'), "无预算的标题不该有 %：{title}");
        assert!(!tooltip.contains('%'), "无预算的提示不该有 %：{tooltip}");
    }

    #[test]
    fn percent_is_shown_verbatim_and_never_clamped() {
        assert_eq!(
            title_text(Some(&readout(
                Some(block(88_000, Some(42.0), HOUR)),
                weekly(1, None),
                false
            ))),
            "42%"
        );
        assert_eq!(
            title_text(Some(&readout(
                Some(block(88_000, Some(112.0), HOUR)),
                weekly(1, None),
                false
            ))),
            "!112%"
        );
        let tooltip = tooltip_text(
            Some(&readout(
                Some(block(88_000, Some(112.0), HOUR)),
                weekly(246_000, Some(112.0)),
                false,
            )),
            NOW,
        );
        assert!(tooltip.contains("已用 112%"));
        for banned in ["100%+", "≥", "+"] {
            assert!(!tooltip.contains(banned), "不该出现 {banned}：{tooltip}");
        }
    }

    #[test]
    fn percent_field_is_a_zero_to_one_hundred_scale() {
        // 钉死单位：`percent` 是 0–100 的百分数（不是 0–1 的小数）。用整数夹具，
        // 这样一旦有人把它当小数，42.0 会变成 `0%`、91.0 会变成 `1%`，立刻红。
        let title = |percent: f64| {
            title_text(Some(&readout(
                Some(block(88_000, Some(percent), HOUR)),
                weekly(1, None),
                false,
            )))
        };
        assert_eq!(title(42.0), "42%");
        assert_eq!(title(91.0), "!91%");
        assert_eq!(title(112.0), "!112%");
    }

    #[test]
    fn percent_of_a_thousand_or_more_falls_back_to_tokens() {
        // §2.4 的 `share ≥ 10` 换算到百分数域 = `percent ≥ 1000`：标题改成 `!` + 紧凑 token。
        let fixture = readout(
            Some(block(1_200_000, Some(1_200.0), HOUR)),
            weekly(1, None),
            false,
        );
        assert_eq!(title_text(Some(&fixture)), "!1.2M");
    }

    // --- §7.4 / §7.5：标题形状、无汉字、≤5 字符 ---

    #[test]
    fn titles_are_compact_ascii_without_spaces() {
        let titles = [
            title_text(None),
            title_text(Some(&readout(
                Some(block(88_000, None, HOUR)),
                weekly(1, None),
                false,
            ))),
            title_text(Some(&readout(
                Some(block(88_000, Some(42.0), HOUR)),
                weekly(1, None),
                false,
            ))),
            title_text(Some(&readout(
                Some(block(88_000, Some(91.0), HOUR)),
                weekly(1, None),
                false,
            ))),
            title_text(Some(&readout(
                Some(block(88_000, Some(112.0), HOUR)),
                weekly(1, None),
                false,
            ))),
            title_text(Some(&readout(
                Some(block(1_200_000, Some(1_200.0), HOUR)),
                weekly(1, None),
                false,
            ))),
            title_text(Some(&readout(None, weekly(620_000, None), false))),
        ];
        for title in &titles {
            if title.is_empty() {
                continue; // 空标题在 §6 ① 单独断言。
            }
            assert!(
                looks_like_title_shape(title),
                "标题形状不符 §7.4：{title:?}"
            );
            assert!(!has_cjk(title), "标题不该含汉字（§2.6）：{title:?}");
            assert!(
                title.chars().count() <= 5,
                "标题超过 5 个字符（§2.6）：{title:?}"
            );
        }
    }

    // --- §7.6：提示行序与条件 L5 ---

    #[test]
    fn tooltip_line_order_is_fixed_and_estimate_line_is_conditional() {
        let with_estimate = tooltip_text(
            Some(&readout(
                Some(block(88_000, Some(42.0), 2 * HOUR + 15 * MINUTE)),
                weekly(246_000, Some(42.0)),
                true,
            )),
            NOW,
        );
        let lines: Vec<&str> = with_estimate.lines().collect();
        assert_eq!(lines.len(), 5, "{with_estimate}");
        assert_eq!(lines[0], "5 小时窗口 88k · 已用 42%");
        assert_eq!(lines[1], "还有 2 小时 15 分关闭");
        assert_eq!(lines[2], "滚动 7 天 246k · 已用 42%");
        assert_eq!(lines[3], "读数生成于 3 分钟前 · 读自本地日志");
        assert_eq!(lines[4], "百分比中的限额为社区估算值，非官方数字");

        let without_estimate = tooltip_text(
            Some(&readout(
                Some(block(88_000, Some(42.0), 2 * HOUR + 15 * MINUTE)),
                weekly(246_000, Some(42.0)),
                false,
            )),
            NOW,
        );
        assert_eq!(without_estimate.lines().count(), 4, "{without_estimate}");
        assert!(
            !without_estimate.contains("社区估算值"),
            "hasEstimate 为假时 L5 不得出现：{without_estimate}"
        );
    }

    #[test]
    fn weekly_without_budget_uses_the_budget_note() {
        let fixture = readout(
            Some(block(88_000, Some(42.0), HOUR)),
            weekly(246_000, None),
            false,
        );
        let tooltip = tooltip_text(Some(&fixture), NOW);
        let lines: Vec<&str> = tooltip.lines().collect();
        assert_eq!(lines[2], "滚动 7 天 246k（未设周预算）");
    }

    // --- §7.7：隐私红线 ---

    #[test]
    fn privacy_fixture_leaks_no_paths_projects_or_titles() {
        // 读数里本不该有这些字段；用带多余字段的 JSON 证明：即便 web 多传，排版也不会
        // 把它们带进标题 / 提示（serde 默认忽略未知字段，只认数字与布尔）。
        let json = r#"{
            "block": {
                "usedTokens": 88000,
                "percent": 91.0,
                "startsAt": 1,
                "endsAt": 1700007200000,
                "path": "~/.claude/projects/-Users-alice-secret/app.jsonl",
                "cwd": "/Users/alice/secret-project",
                "sessionTitle": "重构 billingWindow 的排查记录"
            },
            "weekly": { "usedTokens": 246000, "percent": 42.0, "days": 7 },
            "computedAt": 1700000000000,
            "hasEstimate": true,
            "projectName": "secret-project"
        }"#;
        let fixture: TrayReadout = serde_json::from_str(json).expect("含多余字段也能解析");
        let title = title_text(Some(&fixture));
        let tooltip = tooltip_text(Some(&fixture), NOW);
        for secret in [
            "~/.claude/projects",
            "/Users/alice",
            "secret-project",
            "app.jsonl",
            "重构",
            "sessionTitle",
            "cwd",
        ] {
            assert!(!title.contains(secret), "标题泄漏了 {secret}：{title}");
            assert!(!tooltip.contains(secret), "提示泄漏了 {secret}：{tooltip}");
        }
    }

    // --- §7.8：倒计时口径逐字 ---

    #[test]
    fn countdown_wording_matches_the_spec() {
        let make = |ends_at: u64| {
            let fixture = readout(
                Some(block_at(88_000, Some(42.0), ends_at)),
                weekly(1, None),
                false,
            );
            let lines: Vec<String> = tooltip_text(Some(&fixture), NOW)
                .lines()
                .map(str::to_string)
                .collect();
            lines[1].clone()
        };
        assert_eq!(make(NOW + 2 * HOUR + 15 * MINUTE), "还有 2 小时 15 分关闭");
        assert_eq!(make(NOW + 45 * MINUTE), "还有 45 分钟关闭");
        assert_eq!(make(NOW + 2 * HOUR), "还有 2 小时关闭");
        assert_eq!(make(NOW - 1), "已关闭");
    }

    // --- §7.9：菜单三项恒定、顺序固定 ---

    #[test]
    fn menu_items_are_exact_and_ordered() {
        assert_eq!(
            TRAY_MENU,
            [
                Some(("tray-open", "打开 CC Analyzer")),
                Some(("tray-usage", "用量总览")),
                None,
                Some(("tray-quit", "退出")),
            ]
        );
    }

    // --- §3.6：Windows 长度上限 ---

    #[test]
    fn the_longest_tooltip_stays_within_the_windows_limit() {
        // 最长组合：超预算 + 含估算 + 百万级数字 + 最长的倒计时。
        let fixture = readout(
            Some(block(220_000_000, Some(4_200.0), 23 * HOUR + 59 * MINUTE)),
            weekly(999_000_000, Some(4_200.0)),
            true,
        );
        let tooltip = tooltip_text(Some(&fixture), NOW);
        let len = utf16_len(&tooltip);
        assert!(
            len <= TOOLTIP_MAX_UTF16,
            "最长提示 {len} 个 UTF-16 单元，超过上限 {TOOLTIP_MAX_UTF16}：{tooltip}"
        );
        // 未触发降级：L1 的括注仍在。
        assert!(tooltip.contains("（已超预算）"), "{tooltip}");
    }

    #[test]
    fn an_overlong_tooltip_drops_only_the_l1_note() {
        // 合成两个超 / 不超限的正文，验证降级只挑「无 L1 括注」的版本。
        let long = format!(
            "{}\n{}",
            "5 小时窗口 88k · 已用 91%（接近限额）",
            "x".repeat(200)
        );
        let short = "5 小时窗口 88k · 已用 91%\n读数生成于 3 分钟前 · 读自本地日志";
        assert_eq!(fit_tooltip(long, short.to_string()), short);
        // 未超限时原样保留。
        assert_eq!(fit_tooltip(short.to_string(), "别的".to_string()), short);
    }

    // --- 排版的零件 ---

    #[test]
    fn format_tray_tokens_matches_the_spec_table() {
        assert_eq!(format_tray_tokens(0), "0");
        assert_eq!(format_tray_tokens(980), "980");
        assert_eq!(format_tray_tokens(1_000), "1k");
        assert_eq!(format_tray_tokens(88_000), "88k");
        assert_eq!(format_tray_tokens(980_000), "980k");
        assert_eq!(format_tray_tokens(1_200_000), "1.2M");
        assert_eq!(format_tray_tokens(22_000_000), "22M");
        assert_eq!(format_tray_tokens(220_000_000), "220M");
        assert_eq!(format_tray_tokens(1_100_000_000), "1.1B");
    }

    #[test]
    fn format_tray_tokens_never_emits_1000k() {
        // §2.3 边界：999_500 四舍五入成 1000k → 规范化为 1M。
        assert_eq!(format_tray_tokens(999_500), "1M");
        assert_eq!(format_tray_tokens(999_499), "999k");
    }

    #[test]
    fn relative_time_uses_the_spec_tiers() {
        assert_eq!(relative_time(NOW, NOW), "刚刚");
        assert_eq!(relative_time(NOW, NOW + 5_000), "刚刚");
        assert_eq!(relative_time(NOW, NOW - 30_000), "刚刚");
        assert_eq!(relative_time(NOW, NOW - 3 * MINUTE), "3 分钟前");
        assert_eq!(relative_time(NOW, NOW - 5 * HOUR), "5 小时前");
        // 超过 24 小时不落日期（本模块没有时区，UTC 会在临近午夜差一天）。
        assert_eq!(relative_time(NOW, NOW - 30 * HOUR), "超过一天前");
    }

    // --- 契约：camelCase 字段对齐 ---

    #[test]
    fn readout_deserializes_the_frontend_camel_case_shape() {
        let json = r#"{
            "block": { "usedTokens": 1200000, "percent": 62.0, "startsAt": 1000, "endsAt": 2000 },
            "weekly": { "usedTokens": 12000000, "percent": null, "days": 7 },
            "computedAt": 3000,
            "hasEstimate": true
        }"#;
        let parsed: TrayReadout = serde_json::from_str(json).expect("camelCase 契约应能解析");
        let block = parsed.block.expect("block 存在");
        assert_eq!(block.used_tokens, 1_200_000);
        assert_eq!(block.percent, Some(62.0));
        assert_eq!(block.starts_at, 1000);
        assert_eq!(block.ends_at, 2000);
        assert_eq!(parsed.weekly.used_tokens, 12_000_000);
        assert_eq!(parsed.weekly.percent, None);
        assert_eq!(parsed.weekly.days, 7);
        assert_eq!(parsed.computed_at, 3000);
        assert!(parsed.has_estimate);
    }

    #[test]
    fn a_null_block_is_accepted() {
        let json = r#"{
            "block": null,
            "weekly": { "usedTokens": 0, "percent": null, "days": 7 },
            "computedAt": 3000,
            "hasEstimate": false
        }"#;
        let parsed: TrayReadout = serde_json::from_str(json).expect("block 可为 null");
        assert!(parsed.block.is_none());
    }

    // --- Issue #478：读数来源（Claude / Codex / 合计） ---

    fn pair(block_tokens: u64, weekly_tokens: u64) -> TokenPairReadout {
        TokenPairReadout {
            block_tokens,
            weekly_tokens,
        }
    }

    #[test]
    fn a_legacy_payload_without_source_stays_verbatim_claude() {
        // 旧前端不传 source / codex / combined：serde 缺省退回 Claude，输出与
        // 用旧夹具构造的读数逐字相同。
        let json = r#"{
            "block": {
                "usedTokens": 88000,
                "percent": 42.0,
                "startsAt": 1699996400000,
                "endsAt": 1700008100000
            },
            "weekly": { "usedTokens": 246000, "percent": 42.0, "days": 7 },
            "computedAt": 1699999820000,
            "hasEstimate": false
        }"#;
        let parsed: TrayReadout = serde_json::from_str(json).expect("旧读数仍能反序列化");
        assert_eq!(parsed.source, TraySource::Claude);
        assert!(parsed.codex.is_none());
        assert!(parsed.combined.is_none());

        let legacy_fixture = readout(
            Some(block_at(88_000, Some(42.0), NOW + 2 * HOUR + 15 * MINUTE)),
            weekly(246_000, Some(42.0)),
            false,
        );
        assert_eq!(title_text(Some(&parsed)), title_text(Some(&legacy_fixture)));
        assert_eq!(
            tooltip_text(Some(&parsed), NOW),
            tooltip_text(Some(&legacy_fixture), NOW)
        );
    }

    #[test]
    fn unknown_source_values_fall_back_to_claude() {
        for source in [
            serde_json::json!("gemini"),
            serde_json::json!(null),
            serde_json::json!(42),
            serde_json::json!({ "kind": "codex" }),
        ] {
            let parsed: TrayReadout = serde_json::from_value(serde_json::json!({
                "block": null,
                "weekly": { "usedTokens": 0, "percent": null, "days": 7 },
                "computedAt": NOW,
                "hasEstimate": false,
                "source": source
            }))
            .expect("损坏的 source 不该让整条读数失败");
            assert_eq!(parsed.source, TraySource::Claude, "source = {source}");
        }
    }

    #[test]
    fn a_source_without_its_payload_falls_back_to_claude() {
        // 半截 payload：声明了 codex 却没给 codex 字段。与其渲染空标题，不如
        // 退回 Claude 的旧行为。
        let fixture = sourced_readout(
            TraySource::Codex,
            None,
            None,
            Some(block(88_000, Some(42.0), HOUR)),
            weekly(246_000, Some(42.0)),
            false,
        );
        assert_eq!(title_text(Some(&fixture)), "42%");
        assert!(tooltip_text(Some(&fixture), NOW).contains("5 小时窗口"));
    }

    #[test]
    fn codex_source_reports_rolling_windows_without_percent_mark_or_countdown() {
        let fixture = sourced_readout(
            TraySource::Codex,
            Some(pair(88_000, 246_000)),
            None,
            None,
            weekly(0, None),
            false,
        );
        assert_eq!(title_text(Some(&fixture)), "88k");

        let tooltip = tooltip_text(Some(&fixture), NOW);
        let lines: Vec<&str> = tooltip.lines().collect();
        assert_eq!(lines[0], "Codex 近 5 小时 88k");
        assert_eq!(lines[1], "Codex 滚动 7 天 246k");
        assert_eq!(lines[2], "读数生成于 3 分钟前 · 读自本地日志");
        assert_eq!(lines.len(), 3, "{tooltip}");
        for banned in ["%", "!", "关闭", "5 小时窗口", "估算"] {
            assert!(
                !tooltip.contains(banned),
                "Codex 模式不该出现 {banned}：{tooltip}"
            );
        }
    }

    #[test]
    fn codex_title_falls_back_to_weekly_then_empty() {
        let weekly_only = sourced_readout(
            TraySource::Codex,
            Some(pair(0, 246_000)),
            None,
            None,
            weekly(0, None),
            false,
        );
        assert_eq!(title_text(Some(&weekly_only)), "246k");

        let empty = sourced_readout(
            TraySource::Codex,
            Some(pair(0, 0)),
            None,
            None,
            weekly(0, None),
            false,
        );
        assert_eq!(title_text(Some(&empty)), "");
    }

    #[test]
    fn combined_title_uses_only_the_total_and_never_a_mark() {
        let fixture = sourced_readout(
            TraySource::Both,
            Some(pair(12_000, 80_000)),
            Some(pair(100_000, 300_000)),
            Some(block(88_000, Some(112.0), HOUR)),
            weekly(246_000, Some(112.0)),
            true,
        );
        let title = title_text(Some(&fixture));
        assert_eq!(title, "100k");
        assert!(!title.contains('!'), "合计标题不挂阈值标记：{title}");
        assert!(!title.contains('%'), "合计标题只放 token：{title}");
    }

    #[test]
    fn combined_tooltip_shows_the_composition_and_marks_only_the_claude_percent_line() {
        let fixture = sourced_readout(
            TraySource::Both,
            Some(pair(12_000, 80_000)),
            Some(pair(100_000, 300_000)),
            Some(block(88_000, Some(91.0), 2 * HOUR + 15 * MINUTE)),
            weekly(246_000, Some(42.0)),
            true,
        );

        // `fit_tooltip` 在 Windows 上限下会先删掉状态括注；这里直接读降级前的
        // 正文，锁住「阈值只挂在 Claude 百分比行」这条排版规则。
        let tooltip = tooltip_body(&fixture, NOW, true);
        let lines: Vec<&str> = tooltip.lines().collect();
        assert_eq!(lines[0], "合计 近 5 小时 100k · 滚动 7 天 300k");
        assert_eq!(lines[1], "Claude 近 5 小时 88k · 滚动 7 天 220k");
        assert_eq!(lines[2], "Codex 近 5 小时 12k · 滚动 7 天 80k");
        assert_eq!(
            lines[3],
            "Claude 套餐：5 小时窗口 91% · 滚动 7 天 42%（接近限额）"
        );
        assert_eq!(lines[4], "读数生成于 3 分钟前 · 读自本地日志");
        assert_eq!(lines[5], ESTIMATE_NOTE);
        assert_eq!(tooltip.matches("（接近限额）").count(), 1, "{tooltip}");
        assert!(
            !tooltip.contains('!'),
            "合计模式没有倒计时 / 标题标记：{tooltip}"
        );
        assert!(!tooltip.contains("关闭"), "合计模式没有倒计时：{tooltip}");
    }

    #[test]
    fn combined_windows_degradation_only_drops_the_claude_status_note() {
        let fixture = sourced_readout(
            TraySource::Both,
            Some(pair(12_000, 80_000)),
            Some(pair(100_000, 300_000)),
            Some(block(88_000, Some(91.0), HOUR)),
            weekly(246_000, Some(42.0)),
            true,
        );
        // Windows 行为：正文超过 127 个 UTF-16 单元，降级先删阈值括注。
        let degraded = platform_tooltip_text(Some(&fixture), NOW, true);
        assert!(!degraded.contains("（接近限额）"), "{degraded}");
        // 构成、数据时间、估算说明一行都不许被删。
        for kept in [
            "合计 近 5 小时 100k · 滚动 7 天 300k",
            "Claude 近 5 小时 88k · 滚动 7 天 220k",
            "Codex 近 5 小时 12k · 滚动 7 天 80k",
            "Claude 套餐：5 小时窗口 91% · 滚动 7 天 42%",
            "读数生成于 3 分钟前 · 读自本地日志",
            ESTIMATE_NOTE,
        ] {
            assert!(
                degraded.contains(kept),
                "降级删掉了不该删的「{kept}」：{degraded}"
            );
        }
    }

    #[test]
    fn combined_full_tooltip_on_macos_keeps_the_claude_status_note() {
        let fixture = sourced_readout(
            TraySource::Both,
            Some(pair(12_000, 80_000)),
            Some(pair(100_000, 300_000)),
            Some(block(88_000, Some(91.0), HOUR)),
            weekly(246_000, Some(42.0)),
            true,
        );

        // macOS 没有 NOTIFYICONDATA 的 127 单元上限：完整正文照发，不降级。
        let tooltip = platform_tooltip_text(Some(&fixture), NOW, false);
        assert!(
            utf16_len(&tooltip) > TOOLTIP_MAX_UTF16,
            "这条夹具本就超过 Windows 上限，才需要平台分支：{tooltip}"
        );
        assert_eq!(tooltip.matches("（接近限额）").count(), 1, "{tooltip}");
        let marked = tooltip
            .lines()
            .find(|line| line.contains("（接近限额）"))
            .expect("macOS 正文里括注必须仍在");
        assert!(
            marked.starts_with("Claude 套餐"),
            "阈值括注只能出现在 Claude 套餐行：{marked}"
        );
        // 来源、时间、估算与三行构成都在。
        for kept in [
            "合计 近 5 小时 100k · 滚动 7 天 300k",
            "Claude 近 5 小时 88k · 滚动 7 天 220k",
            "Codex 近 5 小时 12k · 滚动 7 天 80k",
            "读数生成于 3 分钟前 · 读自本地日志",
            ESTIMATE_NOTE,
        ] {
            assert!(
                tooltip.contains(kept),
                "macOS 正文少了「{kept}」：{tooltip}"
            );
        }
    }

    #[test]
    fn combined_without_a_claude_percent_omits_the_percent_line() {
        let fixture = sourced_readout(
            TraySource::Both,
            Some(pair(1_000, 2_000)),
            Some(pair(3_000, 4_000)),
            None,
            weekly(0, None),
            false,
        );
        let tooltip = tooltip_text(Some(&fixture), NOW);
        let lines: Vec<&str> = tooltip.lines().collect();
        assert_eq!(lines.len(), 4, "{tooltip}");
        assert!(!tooltip.contains('%'), "{tooltip}");
        assert!(!tooltip.contains("套餐"), "{tooltip}");
        assert!(!tooltip.contains("接近限额"), "{tooltip}");
    }

    #[test]
    fn a_short_combined_tooltip_keeps_the_mark_on_the_percent_line() {
        // 极短数字 + 只有 5 小时层百分比 + 不含估算说明：正文仍在 127 单元内，
        // 因此 `tooltip_text`（Windows 语义的包装）不会触发降级，阈值括注留在
        // Claude 百分比行。
        let fixture = sourced_readout(
            TraySource::Both,
            Some(pair(1, 1)),
            Some(pair(2, 2)),
            Some(block(1, Some(91.0), HOUR)),
            weekly(1, None),
            false,
        );
        let tooltip = tooltip_text(Some(&fixture), NOW);
        assert_eq!(tooltip.matches("（接近限额）").count(), 1, "{tooltip}");
        let marked = tooltip
            .lines()
            .find(|line| line.contains("（接近限额）"))
            .expect("括注仍在");
        assert!(marked.starts_with("Claude 套餐"), "{marked}");
        assert!(
            utf16_len(&tooltip) <= TOOLTIP_MAX_UTF16,
            "这条夹具本就不该触发降级：{tooltip}"
        );
    }
}
