import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Button, IconButton } from "../../components/Button";
import { Icon } from "../../components/Icon";
import { SegmentedControl } from "../../components/SegmentedControl";
import { TextInput } from "../../components/TextInput";
import {
  DEFAULT_THRESHOLDS,
  THRESHOLD_KEYS,
  THRESHOLD_SPECS,
  resetThresholds,
  setThreshold,
  useThresholds,
  type ThresholdKey
} from "./thresholds";
import {
  PLAN_PRESETS,
  setPlan,
  usePlan,
  type PlanId,
  type PlanSelection
} from "../usage/planLimits";
import { useArchiveBundleBridge, useBridges } from "../../api/bridges";
import { DataHealthDialog } from "../usage/DataHealthDialog";
import { useCollectHealthSnapshot } from "../sessions/sessionHealthCollect";
import { useSessions } from "../sessions/useSessions";
import { setKiosk, useKiosk } from "../../app/KioskMode";
import { useTheme, type ThemePreference } from "../../app/ThemeProvider";
import {
  CHANNEL_LABELS,
  loadAutoCheck,
  loadChannel,
  storeAutoCheck,
  storeChannel,
  type UpdateChannel
} from "./updateChannel";
import { useNotifications } from "../../app/NotificationProvider";
import {
  disable as disableArchive,
  enable as enableArchive,
  refreshAfterImport as refreshArchiveAfterImport,
  refreshStatus as refreshArchiveStatus,
  runNow as runArchiveNow,
  useArchiveTask,
  type ArchiveTaskState
} from "../archive/archiveTask";
import {
  ARCHIVE_INTERVALS,
  ARCHIVE_INTERVAL_LABELS,
  loadArchiveInterval,
  storeArchiveInterval,
  type ArchiveInterval
} from "../archive/autoArchive";
import { exportArchiveBundle, importArchiveBundle } from "../archive/bundleStore";
import type { ImportFailure } from "../archive/bundle";
import { formatBytes, formatDateTime, formatRelativeTime, formatUsd } from "../../lib/format";
import {
  getCustomPricing,
  removeCustomPrice,
  replaceCustomPricing,
  setCustomPrice,
  useCustomPricing,
  type CustomModelPrice,
  type CustomPriceKey
} from "../usage/customPricing";
import {
  mergeCustomPricing,
  readCustomPricingFile,
  writeCustomPricingFile,
  type CustomPricingSkippedEntry
} from "../usage/customPricingTransfer";
import {
  DEFAULT_FONT_SCALE,
  FONT_SCALES,
  formatFontScale,
  parseFontScale,
  setFontScale,
  useFontScale
} from "./fontScale";
import { CONTRAST_MODES, parseContrast, setContrast, useContrast } from "./contrast";
import { readAccent, setAccent, type AccentId } from "./accent";
import { AccentPicker } from "./AccentPicker";
import {
  setTrayEnabled,
  setTraySource,
  useTrayEnabled,
  useTraySource
} from "../usage/useTrayReadout";
import { useOfficialLimits, type OfficialLimitsState } from "../usage/useOfficialLimits";
import {
  ALERT_THRESHOLD_OPTIONS,
  setAlertThreshold,
  useAlertThreshold
} from "../usage/alertSettings";
import {
  MUTE_DURATION_OPTIONS,
  activeMuteOption,
  isMuted,
  muteFor,
  setAlertRule,
  setMuteUntil,
  useAlertRules,
  type AlertRuleKey,
  type MuteDurationValue
} from "../usage/alertRules";
import {
  formatOfficialPercentage,
  freshnessOf,
  officialWindowReadings,
  windowStatus
} from "../usage/officialLimits";
import {
  SUBSCRIPTION_TAG,
  isSubscriptionPersisted,
  setSubscription,
  useSubscription
} from "./subscription";
import type { Bridges, UpdateCheck } from "../../api/types";
import { LocalDataSection } from "./LocalDataSection";
import { LocalStorageSection } from "./LocalStorageSection";
import {
  setMonthlyReportAuto,
  useMonthlyReportAuto
} from "../usage/monthlyReportArchive";
import styles from "./ThresholdsPanel.module.css";

/** Disk-full / permission failures get one actionable sentence; others stay verbatim. */
function failureText(reason: string): string {
  if (/no space|space left|磁盘|空间/i.test(reason)) {
    return `${reason} 请清理磁盘空间后重试。`;
  }
  if (/permission|denied|eacces|e?perm|权限/i.test(reason)) {
    return `${reason} 请检查归档目录的读写权限后重试。`;
  }
  return reason;
}

function readoutTitle(state: ArchiveTaskState): string | undefined {
  const parts: string[] = [];
  if (state.footprint.lastArchivedAt) parts.push(formatDateTime(state.footprint.lastArchivedAt));
  if (state.archiveDir) parts.push(state.archiveDir);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function ArchiveSection({ bridges }: { bridges: Bridges }) {
  const archive = useArchiveTask();
  const { notify } = useNotifications();
  const titleId = useId();
  const [flash, setFlash] = useState<"copied" | "uptodate" | null>(null);
  // 间隔只决定「启动时要不要自动跑」，不参与归档本身的增量/幂等判断。
  const [interval, setInterval] = useState<ArchiveInterval>(() => loadArchiveInterval());
  const previousStatus = useRef(archive.status);
  const notifiedError = useRef(archive.status === "error" ? archive.error : null);

  // Show what is already on disk as soon as the panel is opened.
  useEffect(() => {
    void refreshArchiveStatus(bridges);
  }, [bridges]);

  // The button lingers on「已是最新」for a beat after a no-op run, then resets.
  useEffect(() => {
    const previous = previousStatus.current;
    previousStatus.current = archive.status;
    if (archive.status !== "done" || previous === "done") return undefined;
    const run = archive.lastRun;
    setFlash(run && run.copied === 0 && run.failures.length === 0 ? "uptodate" : "copied");
    const timer = window.setTimeout(() => setFlash(null), 2000);
    return () => window.clearTimeout(timer);
  }, [archive.status, archive.lastRun]);

  // Failure is surfaced in place (below) and once as a toast; the panel has no
  // modal. The ref keeps reopening the panel from re-announcing an old failure.
  useEffect(() => {
    if (archive.status === "error" && archive.error) {
      if (notifiedError.current !== archive.error) {
        notifiedError.current = archive.error;
        notify(`归档失败：${failureText(archive.error)}`, "error");
      }
    } else if (archive.status !== "error") {
      notifiedError.current = null;
    }
  }, [archive.status, archive.error, notify]);

  const running = archive.status === "running";
  const progress = archive.progress;
  const footprint = archive.footprint;

  let readout: ReactNode;
  if (running && progress) {
    readout = (
      <>
        正在归档 <span className={styles.number}>{progress.done}</span>/
        <span className={styles.number}>{progress.total}</span> …
      </>
    );
  } else if (flash === "uptodate") {
    readout = <>已是最新，无需归档</>;
  } else if (flash === "copied" && archive.lastRun) {
    readout = <>本次归档 {archive.lastRun.copied} 个会话</>;
  } else if (footprint.count === 0) {
    readout = <>尚未归档任何会话</>;
  } else {
    readout = (
      <>
        已归档 <span className={styles.number}>{footprint.count.toLocaleString("en-US")}</span> 个会话 ·{" "}
        上次归档{" "}
        <span className={styles.number}>
          {footprint.lastArchivedAt ? formatRelativeTime(footprint.lastArchivedAt) : "-"}
        </span>{" "}
        · 占用 <span className={styles.number}>{formatBytes(footprint.bytes)}</span>
      </>
    );
  }

  const disabled = !archive.enabled || running;
  const buttonLabel = running ? "正在归档…" : flash === "uptodate" ? "已是最新" : "立即归档";

  return (
    <>
      <h4 className={styles.sectionTitle}>本地归档</h4>
      <p className={styles.note}>
        Claude Code 会清理约 30 天前的会话；归档把副本留在本机，让更早的记录仍能统计。
      </p>
      <div className={styles.grid}>
        {/* aria-labelledby keeps the checkbox's name exactly the visible title,
            even though the trust hints sit inside the same label. */}
        <label className={`${styles.field} ${styles.fieldCheck}`}>
          <span className={styles.label} id={titleId}>
            启用本地归档
          </span>
          <span className={styles.control}>
            <input
              type="checkbox"
              aria-labelledby={titleId}
              checked={archive.enabled}
              onChange={(event) => {
                if (event.target.checked) enableArchive(bridges);
                else disableArchive();
              }}
            />
          </span>
          <span className={styles.hint}>在本机复制，不联网，不改动 ~/.claude 的原始文件。</span>
          {archive.enabled ? null : (
            <span className={styles.hint}>关闭只停止后续归档，已归档的副本会保留。</span>
          )}
        </label>
        {/* 间隔选「禁用」而不是「隐藏」：总开关关着时它仍在原位，用户能先看到
            有这回事、知道自己选的是哪一档；隐藏会让面板在开启前后跳一下，
            也让人以为没有自动归档这个能力。禁用时补一句原因。 */}
        <label className={styles.field}>
          <span className={styles.label}>自动归档间隔</span>
          <span className={styles.control}>
            <select
              aria-label="自动归档间隔"
              className={styles.select}
              data-probe="archive-interval"
              value={interval}
              disabled={!archive.enabled}
              onChange={(event) => {
                const next = event.target.value as ArchiveInterval;
                setInterval(next);
                storeArchiveInterval(next);
              }}
            >
              {ARCHIVE_INTERVALS.map((option) => (
                <option key={option} value={option}>
                  {ARCHIVE_INTERVAL_LABELS[option]}
                </option>
              ))}
            </select>
          </span>
          {/* 禁用态只留一条：它已经把「开启后才生效」说全，再并一条通用说明
              只会重复。enabled 态回到通用说明，不重复「开启后」这半句。 */}
          <span className={styles.hint}>
            {archive.enabled
              ? "应用启动时检查一次：距上次归档超过间隔就自动复制一轮。"
              : "开启本地归档后，应用启动时检查一次；距上次归档超过间隔就自动复制一轮。"}
          </span>
        </label>
      </div>
      <p className={styles.readout} role="status" aria-live="polite" title={readoutTitle(archive)}>
        {readout}
      </p>
      {archive.indexCorrupt ? (
        <p className={styles.hint}>归档索引已损坏，下次归档会重建。</p>
      ) : null}
      {archive.status === "error" && archive.error ? (
        <p className={styles.alert} role="alert">
          归档失败：{failureText(archive.error)}
        </p>
      ) : null}
      <div className={styles.archiveRow}>
        <Button
          type="button"
          onClick={() => void runArchiveNow(bridges)}
          disabled={disabled}
          aria-busy={running || undefined}
          title={archive.enabled ? undefined : "先开启本地归档"}
        >
          {buttonLabel}
        </Button>
        {running && progress && progress.total > 0 ? (
          <progress
            className={styles.archiveProgress}
            value={progress.done}
            max={progress.total}
          />
        ) : null}
      </div>
      <BundleActions bridges={bridges} />
    </>
  );
}

type BundleMode = "export" | "import";

/**
 * 「导出归档包…」/「导入归档包…」两个入口与它们的口令弹层（Issue #152）。
 *
 * 口令**只活在组件 state 里**：不进 localStorage、不进日志、不回显（input 是
 * password 类型，提交后立刻清空）。「忘了口令 = 数据永远打不开」这句话要成立，
 * 前提就是应用这边不替用户留任何副本。
 */
function BundleActions({ bridges }: { bridges: Bridges }) {
  const bundle = useArchiveBundleBridge();
  const titleId = useId();
  const [mode, setMode] = useState<BundleMode | null>(null);
  const [password, setPassword] = useState("");
  const [confirmText, setConfirmText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [readout, setReadout] = useState<string | null>(null);
  const [failures, setFailures] = useState<ImportFailure[]>([]);
  const opener = useRef<HTMLElement | null>(null);

  // Esc 关掉弹层：与「导出会话报告」浮层是同一套键盘语言。捕获阶段拦下，
  // 免得 Esc 又去触发背后的全局快捷键；跑动中的操作不响应，避免半途收摊。
  useEffect(() => {
    if (!mode) return undefined;
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape" || busy) return;
      event.stopPropagation();
      setMode(null);
      setPassword("");
      setConfirmText("");
      opener.current?.focus?.();
    }
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [mode, busy]);

  // 桥是可选的：老宿主 / 老测试没有它。禁用并说明，而不是让面板崩掉。
  if (!bundle) {
    return (
      <div className={styles.bundleRow}>
        <Button type="button" disabled>
          导出归档包…
        </Button>
        <Button type="button" disabled>
          导入归档包…
        </Button>
        <span className={styles.hint}>当前宿主不支持加密归档包</span>
      </div>
    );
  }

  function open(next: BundleMode, element: HTMLElement) {
    opener.current = element;
    setMode(next);
    setPassword("");
    setConfirmText("");
    setError(null);
    setReadout(null);
    setFailures([]);
  }

  function close() {
    setMode(null);
    setPassword("");
    setConfirmText("");
    setBusy(false);
    // 焦点还给触发它的按钮：WebKit 点按钮不给焦点，只能自己记。
    opener.current?.focus?.();
  }

  const mismatch = mode === "export" && confirmText.length > 0 && confirmText !== password;
  const canConfirm = password.length > 0 && (mode === "import" || password === confirmText);
  const finished = readout !== null;

  async function run() {
    if (mode === null || !canConfirm) return;
    setBusy(true);
    setError(null);
    try {
      if (mode === "export") {
        const outcome = await exportArchiveBundle(bridges, password);
        // 取消系统保存对话框不是失败：直接收起弹层，什么都不说。
        if (outcome === null) {
          close();
          return;
        }
        setReadout(`已导出 ${outcome.entries} 条会话 · ${formatBytes(outcome.bytes)}`);
      } else {
        const outcome = await importArchiveBundle(bridges, password);
        if (outcome === null) {
          close();
          return;
        }
        setReadout(outcome.readout.text);
        setFailures(outcome.failures);
        try {
          // 导入改写了索引：让面板读数与会话列表跟上（running/importing → done 的
          // 跃迁正是列表重跑发现的触发点）。
          await refreshArchiveAfterImport(bridges);
        } catch {
          // 读数刷新失败不改变导入结论：条目已经落盘、索引已经写回。
        }
      }
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
      // 口令用完即弃：不留在内存里等下一次误用。
      setPassword("");
      setConfirmText("");
    }
  }

  return (
    <>
      <div className={styles.bundleRow}>
        <Button type="button" onClick={(event) => open("export", event.currentTarget)}>
          导出归档包…
        </Button>
        <Button type="button" onClick={(event) => open("import", event.currentTarget)}>
          导入归档包…
        </Button>
      </div>
      {mode ? (
        <div
          className={styles.bundleBackdrop}
          onClick={(event) => {
            if (event.target === event.currentTarget) close();
          }}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            className={styles.bundlePanel}
          >
            <h2 id={titleId} className={styles.bundleTitle}>
              {mode === "export" ? "导出归档包" : "导入归档包"}
            </h2>
            <p className={styles.note}>
              {mode === "export"
                ? "把本机归档的会话打成一个口令加密的单文件包（.ccabundle），换到别的机器用同一个口令导入。"
                : "选一个归档包，用导出时设的口令解开；包里的会话并进本机归档，已存在的跳过，不同版本并列保留。"}
            </p>
            <p className={styles.bundleWarning}>
              口令无法找回：忘记口令，这个包里的数据就永远打不开。应用不留后门，也不上传任何东西。
            </p>
            <label className={styles.field}>
              <span className={styles.label}>口令</span>
              <TextInput
                className={styles.bundleInput}
                type="password"
                autoComplete="new-password"
                autoFocus
                disabled={busy}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </label>
            {mode === "export" ? (
              <label className={styles.field}>
                <span className={styles.label}>再输一次</span>
                <TextInput
                  className={styles.bundleInput}
                  type="password"
                  autoComplete="new-password"
                  disabled={busy}
                  value={confirmText}
                  onChange={(event) => setConfirmText(event.target.value)}
                />
                {mismatch ? <span className={styles.hint}>两次输入不一致</span> : null}
              </label>
            ) : null}
            {error ? (
              <p className={styles.alert} role="alert">
                {error}
              </p>
            ) : null}
            {finished ? (
              <div className={styles.bundleResult}>
                <p className={styles.readout} role="status">
                  {readout}
                </p>
                {failures.map((failure) => (
                  <p key={failure.sourcePath} className={styles.alert}>
                    {failure.sourcePath}：{failure.reason}
                  </p>
                ))}
              </div>
            ) : null}
            <div className={styles.bundleActions}>
              <Button type="button" onClick={close} disabled={busy}>
                {finished || error ? "关闭" : "取消"}
              </Button>
              <Button
                type="button"
                variant="primary"
                aria-busy={busy || undefined}
                disabled={busy || (!finished && !canConfirm)}
                onClick={() => void run()}
              >
                {busy
                  ? mode === "export"
                    ? "正在导出…"
                    : "正在导入…"
                  : finished
                    ? "完成"
                    : "确认"}
              </Button>
            </div>
          </section>
        </div>
      ) : null}
    </>
  );
}

/**
 * 「主题」一节（Issue #569）：浅色 / 深色 / 跟随系统三档。
 *
 * 放在「显示」组最前：它是这组里最上层的观看偏好，字号 / 对比度都在它之下。
 * `cca-theme` 存的是偏好，跟随系统时由 ThemeProvider 监听 prefers-color-scheme
 * 实时解析；下方 hint 跟着解析值走，系统一变就更新。
 */
function ThemeSection() {
  const { theme, preference, setTheme } = useTheme();
  const items: Array<{ value: ThemePreference; label: string }> = [
    { value: "light", label: "浅色" },
    { value: "dark", label: "深色" },
    { value: "system", label: "跟随系统" }
  ];
  return (
    <div className={styles.preferenceSection}>
      <h4 className={styles.sectionTitle}>主题</h4>
      <p className={styles.note}>浅色、深色或跟随系统；选择保存在本机。</p>
      <div className={styles.preferenceControl} data-probe="theme-group">
        <SegmentedControl
          role="radiogroup"
          ariaLabel="主题"
          variant="equal"
          items={items}
          value={preference}
          onChange={(next) => setTheme(next)}
        />
      </div>
      {preference === "system" ? (
        <p className={styles.hint} data-probe="theme-system-hint">
          当前系统为{theme === "dark" ? "深色" : "浅色"}，随系统变化自动切换。
        </p>
      ) : null}
    </div>
  );
}

/**
 * 「界面字号」一节：五档 90–130%，即时生效并持久化。
 *
 * 紧跟「主题」：需要放大的是看不清屏幕的人，把开关埋在几段读不清的说明之后是
 * 自相矛盾的。切档只改 `--font-scale`，预览行用同一批 token 自动跟着缩放，
 * 所以这里不需要第二套样式，也不加 live region / 确认框 / 滑杆（见规格 §2、§4）。
 */
function FontScaleSection() {
  const fontScale = useFontScale();
  const items = FONT_SCALES.map((scale) => ({
    value: String(scale),
    // 100% 是默认档：给它一段视觉隐藏的「（默认）」，让屏幕阅读器也听得见默认位，
    // 可见文字仍是「100%」，与其它档位的百分比同形。
    label:
      scale === DEFAULT_FONT_SCALE ? (
        <>
          {formatFontScale(scale)}
          <span className={styles.srOnly}>（默认）</span>
        </>
      ) : (
        formatFontScale(scale)
      )
  }));

  return (
    <div className={styles.preferenceSection}>
      <h4 className={styles.sectionTitle}>界面字号</h4>
      <p className={styles.note}>默认 100%，随时可改回。</p>
      <SegmentedControl
        role="radiogroup"
        ariaLabel="界面字号"
        variant="equal"
        items={items}
        value={String(fontScale)}
        onChange={(next) => setFontScale(parseFontScale(next))}
      />
      {/* 一行固定示例读数（真实字段形状，非真实数据）：给五档一个稳定的密度参照。
          必须有「字号预览」标签：没有它，这两行等宽数字会被读成设置面板里
          漏进来的日志行（审计 P2-8）。标签只有 11px，不会和控件抢位置。 */}
      <div className={styles.previewBlock}>
        <span className={styles.previewLabel}>字号预览</span>
        <p className={styles.preview}>12:04:08 · LLM · claude-sonnet-4 · 3.00s</p>
        <p className={styles.previewSub}>提示词 17 / 输出 34 · 2.7% · 正常</p>
      </div>
    </div>
  );
}

/**
 * 「大屏模式」一节：挂在第二块屏幕上时收起应用外壳、把字号提到最高档。
 *
 * 紧挨「界面对比度」，与「界面字号」一起构成一组**观看偏好**——三节都在回答
 * 「这块屏幕我要怎么看」。这里用复选框而不是分段控件：它只有开 / 关两态，
 * 分段控件会为它凭空造出一个空的中间档。
 *
 * 开关本身不改任何样式：状态写进 `data-kiosk`，规则住在 `AppShell.module.css`
 * （收起顶栏）与 `fontScale`（字号档），组件层一行 CSS 都不用动。
 */
function KioskSection() {
  const kiosk = useKiosk();
  const titleId = useId();
  return (
    <div className={styles.preferenceSection}>
      <h4 className={styles.sectionTitle}>大屏模式</h4>
      <p className={styles.note}>
        收起顶栏并把界面字号提到 130%，适合把窗口挂在第二块屏幕上看；Esc 退出。
      </p>
      <div className={styles.grid} data-probe="kiosk-toggle">
        <label className={`${styles.field} ${styles.fieldCheck}`}>
          <span className={styles.label} id={titleId}>
            启用大屏模式
          </span>
          <span className={styles.control}>
            <input
              type="checkbox"
              aria-labelledby={titleId}
              checked={kiosk}
              onChange={(event) => setKiosk(event.target.checked)}
            />
          </span>
          <span className={styles.hint}>
            只收起应用外壳，页面照常滚动与交互；进入前的字号档位会在退出时还回去。
          </span>
        </label>
      </div>
    </div>
  );
}

/**
 * 「界面对比度」一节：普通 / 高对比度两档，即时生效并持久化。
 *
 * 紧挨「界面字号」，两节构成一组「看得清」偏好：需要它的人不该先滚过几段读不清的
 * 文字。本节只写 `data-contrast`，颜色全部由 `tokens.css` 的两块色板承担——
 * 不改字号与间距，所以没有预览行（对比度是全局即时效果，做一行样例只会造出
 * 「样例 vs 实际」两处真相），也不加确认框与 live region。
 */
function ContrastSection() {
  const contrast = useContrast();
  // 档位文案与顺序跟着 CONTRAST_MODES 走：加档位时这里只改文案表。
  const labels: Record<(typeof CONTRAST_MODES)[number], string> = {
    normal: "普通",
    high: "高对比度"
  };
  const items = CONTRAST_MODES.map((mode) => ({ value: mode, label: labels[mode] }));

  return (
    <div className={styles.preferenceSection}>
      <h4 className={styles.sectionTitle}>界面对比度</h4>
      <p className={styles.note}>
        提高文字、边框与图形的对比度，不改字号与间距。默认跟随系统设置。
      </p>
      {/* 真机门禁按这个锚点收窄 radiogroup：设置浮层里现在有两个 radiogroup
          （界面字号 / 界面对比度），全文档扫 radio 会按 DOM 顺序撞上另一档。 */}
      <div className={styles.preferenceControl} data-probe="contrast-group">
        <SegmentedControl
          role="radiogroup"
          ariaLabel="界面对比度"
          variant="equal"
          items={items}
          value={contrast}
          onChange={(next) => setContrast(parseContrast(next))}
        />
      </div>
    </div>
  );
}

/**
 * 「强调色」一节：六种预设，只写根元素上的 `data-accent`，颜色由 `tokens.css`
 * 按属性选择器接管——组件 CSS 一行都不用改（与对比度同一套约定）。
 *
 * 高对比度档仍显示选择器但不禁用：高对比度色板固定使用最高对比色，此时
 * 强调色不生效；用户随时可以切回普通档，所选的强调色立刻恢复，不该为此
 * 强迫他先改档再回来选颜色。
 */
function AccentSection() {
  const [accent, setAccentState] = useState<AccentId>(() => readAccent());
  const contrast = useContrast();
  return (
    <div className={styles.preferenceSection}>
      <h4 className={styles.sectionTitle}>强调色</h4>
      <p className={styles.note}>用于焦点环、链接与选中态；只保存在本机。</p>
      <AccentPicker
        value={accent}
        onChange={(id) => {
          setAccent(id);
          setAccentState(id);
        }}
      />
      {contrast === "high" ? (
        <p className={styles.hint}>
          高对比度档固定使用最高对比色；切回普通档后所选强调色生效。
        </p>
      ) : null}
    </div>
  );
}

/**
 * 「常驻读数」小节：托盘 / 菜单栏读数的开关。紧挨产生读数的「计费窗口」，
 * 用户为「从哪来 / 怎么关」而来时顺手就能找到。关掉只隐藏读数，统计口径不变。
 * 默认开（见 useTrayReadout.ts 的 TRAY_ENABLED_KEY）。
 */
function TrayReadoutSection() {
  const enabled = useTrayEnabled();
  const source = useTraySource();
  const titleId = useId();
  const sourceItems = [
    { value: "claude" as const, label: "Claude" },
    { value: "codex" as const, label: "Codex" },
    { value: "both" as const, label: "合计" }
  ];
  return (
    <>
      <h4 className={styles.sectionTitle}>常驻读数</h4>
      <div className={styles.grid}>
        {/* aria-labelledby 锁住可见标题本身（照「启用本地归档」）：包一层 label 时
            说明文字会一起进可访问名，视觉名与朗读名就此分叉。 */}
        <label className={`${styles.field} ${styles.fieldCheck}`}>
          <span className={styles.label} id={titleId}>
            显示用量读数
          </span>
          <span className={styles.control}>
            <input
              type="checkbox"
              aria-labelledby={titleId}
              checked={enabled}
              onChange={(event) => setTrayEnabled(event.target.checked)}
            />
          </span>
          <span className={styles.hint}>
            在 macOS 菜单栏与 Windows 托盘常驻显示，读自本机日志；关掉只隐藏读数，统计不受影响。
          </span>
          {enabled ? null : (
            <span className={styles.hint}>
              关掉只是不显示读数；「用量总览」与统计照常，随时可再打开。
            </span>
          )}
        </label>
        {/* 来源只改托盘显示的口径，不影响任何页面的统计。合计用两个工具在
            同一滚动窗口里的 token 之和；Codex 没有套餐分母，所以没有百分比。 */}
        <div className={styles.preferenceSection}>
          <span className={styles.label}>读数来源</span>
          <div className={styles.preferenceControl} data-probe="tray-source-group">
            <SegmentedControl
              role="radiogroup"
              ariaLabel="读数来源"
              variant="equal"
              items={sourceItems}
              value={source}
              onChange={(next) => setTraySource(next)}
            />
          </div>
          <span className={styles.hint}>
            Claude 保留套餐百分比与越线标记；Codex / 合计用滚动
            <span className={styles.nowrap}>近 5 小时 / 7 天</span>，不含百分比。
          </span>
          <span className={styles.hint}>
            合计 = 两个工具同一滚动窗口的 token 之和（不含百分比）。
          </span>
        </div>
      </div>
    </>
  );
}

/**
 * 付费方式声明（Issue #422 · 设计规格 §3）。
 *
 * 日志里没有订阅信息，应用也不联网，所以这件事只能由用户自己声明。开关默认
 * 关闭 = **未声明**，不是「按量付费」；打开后只在成本数字后面挂一枚文字标签
 * 「订阅内 · 边际成本 $0」，金额本身一个字都不改。
 *
 * 读到坏数据（`unknown`）时禁用开关并明说「无法判断」，不能假装未声明、
 * 也不能假装已声明。
 */
function SubscriptionField() {
  const subscription = useSubscription();
  const persisted = isSubscriptionPersisted();
  const titleId = useId();
  const unknown = subscription === "unknown";
  return (
    <label className={`${styles.field} ${styles.fieldCheck}`}>
      <span className={styles.label} id={titleId}>
        我使用的是订阅套餐（成本为订阅内包含）
      </span>
      <span className={styles.control}>
        <input
          type="checkbox"
          aria-labelledby={titleId}
          data-probe="subscription-toggle"
          checked={subscription === "subscribed"}
          disabled={unknown}
          onChange={(event) => {
            setSubscription(event.target.checked);
          }}
        />
      </span>
      <span className={styles.hint}>
        打开后，成本数字旁会标「{SUBSCRIPTION_TAG}」；数字本身不变，它仍是这些
        token 按 API 标价的价值。日志里没有你的付费方式，只能由你声明。默认关闭＝未声明，不代表按量付费。
      </span>
      {unknown ? (
        <span className={styles.hint}>无法判断：本机设置读取失败。</span>
      ) : null}
      {!unknown && subscription === "subscribed" && !persisted ? (
        <span className={styles.hint}>仅本次会话有效（本机设置不可写）。</span>
      ) : null}
    </label>
  );
}

function ThresholdField({ thresholdKey }: { thresholdKey: ThresholdKey }) {
  const thresholds = useThresholds();
  const spec = THRESHOLD_SPECS[thresholdKey];
  const stored = spec.toInput(thresholds[thresholdKey]);
  const [draft, setDraft] = useState(String(stored));
  const [focused, setFocused] = useState(false);

  // Keep the box in sync with the store, but never rewrite what is being typed.
  useEffect(() => {
    if (!focused) setDraft(String(stored));
  }, [focused, stored]);

  return (
    <label className={styles.field}>
      <span className={styles.label}>{spec.label}</span>
      <span className={styles.control}>
        <TextInput
          type="number"
          aria-label={spec.label}
          min={spec.toInput(spec.min)}
          max={spec.toInput(spec.max)}
          step={spec.toInput(spec.step)}
          value={draft}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false);
            setDraft(String(stored));
          }}
          onChange={(event) => {
            const text = event.target.value;
            setDraft(text);
            if (text === "") return;
            const value = spec.fromInput(Number(text));
            if (Number.isFinite(value)) setThreshold(thresholdKey, value);
          }}
        />
        <span className={styles.unit}>{spec.unit}</span>
      </span>
      <span className={styles.hint}>{spec.hint}</span>
    </label>
  );
}

/**
 * 「官方限额读数」小节（Issue #432 第二步）。
 *
 * 计费卡里那一行回答「现在是多少」；这里回答「这份读数从哪来、何时来的、
 * 没有时怎么接上」。两者共用 `useOfficialLimits` 与同一套纯函数，措辞不会
 * 一边说「已过期」另一边还说「当前」。
 */
function OfficialLimitsSection({ official }: { official: OfficialLimitsState }) {
  const now = Date.now();

  let status: ReactNode;
  let capturedAt: number | null = null;

  if (official.status === "loading") {
    status = <>正在读取本机快照…</>;
  } else if (official.status === "absent") {
    status = <>尚未收到官方读数。</>;
  } else if (official.status === "error") {
    status = <>读取官方读数失败；本地估算不受影响。</>;
  } else {
    const { snapshot } = official;
    // 用渲染这一刻重算：hook 里的 freshness 是读到那一刻的判断，面板开着
    // 跨过 5 小时边界时不该继续把过期快照称作「当前读数」。
    const freshness = freshnessOf(snapshot, now);
    capturedAt = snapshot.capturedAt;
    if (freshness.status === "stale") {
      status = <>快照已过期（{formatRelativeTime(snapshot.capturedAt, now)}捕获），已回退本地估算。</>;
    } else if (freshness.status === "expired") {
      status = <>官方窗口已重置，等待下一次捕获。</>;
    } else {
      const windows = officialWindowReadings(snapshot).filter(
        ({ window }) =>
          window.usedPercentage !== null && windowStatus(window, now) !== "expired"
      );
      status =
        windows.length === 0 ? (
          <>本次捕获没有可用限额（非订阅账户，或两个窗口都已结束）。</>
        ) : (
          <>
            当前读数：
            {windows
              .map(({ label, window }) => `${label} ${formatOfficialPercentage(window)}`)
              .join(" · ")}
            。
          </>
        );
    }
  }

  return (
    <>
      <h4 className={styles.sectionTitle}>官方限额读数</h4>
      <div className={styles.grid}>
        <p
          className={styles.readout}
          data-probe="settings-official-limits"
          role="status"
          aria-live="polite"
        >
          {status}
        </p>
        {capturedAt === null ? null : (
          <span className={styles.hint}>
            捕获于 {formatDateTime(capturedAt)}（{formatRelativeTime(capturedAt, now)}）。
          </span>
        )}
        <span className={styles.hint}>
          由 Claude Code 调用 cc-analyzer statusline 写入本机，不上传。
        </span>
        {official.status === "absent" ? (
          <span className={styles.hint}>
            在 Claude Code 的 statusline 配置里把命令设为
            {" "}
            <code>&lt;cc-analyzer 可执行文件路径&gt; statusline</code>
            ；要保留原有状态行，用
            {" "}
            <code>&lt;cc-analyzer 可执行文件路径&gt; statusline --forward "&lt;原命令&gt;"</code>
            。
          </span>
        ) : null}
      </div>
    </>
  );
}

/**
 * 提醒规则开关（Issue #537）：checkbox 与项目既有开关风格一致。
 * 可访问名锁在可见标题上（aria-labelledby），说明文字不混进名字。
 */
function AlertRuleToggle({
  ruleKey,
  label,
  hint,
  probe
}: {
  ruleKey: AlertRuleKey;
  label: string;
  hint: string;
  probe: string;
}) {
  const rules = useAlertRules();
  const titleId = useId();
  return (
    <label className={`${styles.field} ${styles.fieldCheck}`}>
      <span className={styles.label} id={titleId}>
        {label}
      </span>
      <span className={styles.control}>
        <input
          type="checkbox"
          aria-labelledby={titleId}
          data-probe={probe}
          checked={rules[ruleKey]}
          onChange={(event) => setAlertRule(ruleKey, event.target.checked)}
        />
      </span>
      <span className={styles.hint}>{hint}</span>
    </label>
  );
}

function formatMuteClock(ts: number): string {
  const date = new Date(ts);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** 剩余时长按分钟向上取整，避免 59 分 59 秒被显示成 0 小时 59 分后跳变。 */
function formatMuteRemaining(remainingMs: number): string {
  const totalMinutes = Math.max(1, Math.ceil(remainingMs / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours} 小时 ${minutes} 分`;
}

/**
 * 「越线提醒」小节（Issue #436；Issue #537 新增提醒规则与静音）。
 *
 * 三档固定阈值，默认 80 保持托盘 Issue #150 的既有行为。它决定「什么时候
 * 告诉使用者」，不改变任何数字口径；窗口重置后 key 变化，会自然再提醒一次。
 *
 * 没有分母时如实说明：未选计划、未填周预算、也没有官方读数 → 百分比无从
 * 谈起，提醒永远不会触发。与其让用户以为开关坏了，不如把原因写在这里。
 *
 * 静音选中态语义：未静音选中「关闭」；静音中按**剩余时长**归入最近一档
 * （> 4 小时 → 24 小时，> 1 小时 → 4 小时，否则 1 小时），到期自动回到「关闭」。
 * 这样时间流逝后高亮仍反映「当前还剩多少」，不会一直停在用户最初点的那档。
 */
function LimitAlertSection({
  official,
  plan
}: {
  official: OfficialLimitsState;
  plan: PlanSelection;
}) {
  const threshold = useAlertThreshold();
  const rules = useAlertRules();
  const [, setClockTick] = useState(0);
  const now = Date.now();
  const items = ALERT_THRESHOLD_OPTIONS.map((value) => ({
    value: String(value),
    label: `${value}%`
  }));
  const muteItems = MUTE_DURATION_OPTIONS.map((option) => ({
    value: option.value,
    label: option.label
  }));

  // 静音中每 30 秒刷新一次剩余时间；到期后停止计时并显示「已恢复」。
  useEffect(() => {
    if (rules.mutedUntil === null || rules.mutedUntil <= Date.now()) return undefined;
    const timer = window.setInterval(() => {
      setClockTick((value) => value + 1);
      if (rules.mutedUntil !== null && Date.now() >= rules.mutedUntil) {
        window.clearInterval(timer);
      }
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [rules.mutedUntil]);

  const muted = isMuted(rules, now);
  const activeMute = activeMuteOption(rules, now);
  const muteStatus =
    muted && rules.mutedUntil !== null
      ? `静音中 · 还剩 ${formatMuteRemaining(rules.mutedUntil - now)}（至 ${formatMuteClock(rules.mutedUntil)}）`
      : rules.mutedUntil !== null
        ? "静音已结束，提醒已恢复。"
        : "未静音";

  function changeMute(value: MuteDurationValue) {
    const option = MUTE_DURATION_OPTIONS.find((item) => item.value === value);
    if (option === undefined || option.ms === null) {
      setMuteUntil(null);
      return;
    }
    muteFor(option.ms);
  }

  const officialHasPercent =
    official.status === "ok" &&
    freshnessOf(official.snapshot, now).status === "fresh" &&
    official.snapshot.rateLimits !== null &&
    [official.snapshot.rateLimits.fiveHour, official.snapshot.rateLimits.sevenDay].some(
      (window) =>
        window !== null &&
        window.usedPercentage !== null &&
        windowStatus(window, now) === "active"
    );
  const hasDenominator =
    plan.limitTokens !== null ||
    plan.weeklyLimitTokens !== null ||
    officialHasPercent;

  return (
    <>
      <h4 className={styles.sectionTitle}>越线提醒</h4>
      <p className={styles.note}>
        用量达到所选比例时提醒一次：应用在前台用应用内提示，切到后台用系统通知
        （可在下方关闭）。接入官方读数后，任何页面都会提醒；未接入时在「用量总览」
        页随读数刷新提醒。应用运行时生效，窗口重置后会再提醒一次（不装后台常驻进程）。
      </p>
      <div className={styles.preferenceControl} data-probe="limit-alert-threshold">
        <SegmentedControl
          role="radiogroup"
          ariaLabel="越线提醒阈值"
          variant="equal"
          items={items}
          value={String(threshold)}
          onChange={(next) => setAlertThreshold(Number(next))}
        />
      </div>
      <span className={styles.hint}>默认 80%；只提醒 5 小时窗口与滚动 7 天两层。</span>
      <span className={styles.hint}>
        开启后台系统通知时，首次后台提醒会请求权限；拒绝后需在系统设置的「通知」中手动开启。
      </span>
      {hasDenominator ? null : (
        <p className={styles.hint}>
          没有分母，不会提醒：先选择订阅计划或填写周预算，或让 Claude Code
          写入官方读数。
        </p>
      )}
      <h5 className={styles.subSectionTitle}>提醒规则与静音</h5>
      <div className={styles.grid} data-probe="alert-rules">
        <AlertRuleToggle
          ruleKey="limit"
          label="越线提醒"
          probe="alert-rule-limit"
          hint="官方读数与本地估算达到阈值时提醒；关闭只停提醒，不改阈值、读数与托盘标记。"
        />
        <AlertRuleToggle
          ruleKey="anomaly"
          label="异常日提醒"
          probe="alert-rule-anomaly"
          hint="用量页发现陡升日时提醒一次；关闭后不评估、不投递，也不留档。"
        />
        <AlertRuleToggle
          ruleKey="monthlyBudget"
          label="月预算提醒"
          probe="alert-rule-monthly-budget"
          hint="消耗日历设了月预算后，达到越线阈值与超出时各提醒一次；关闭后不评估、不投递，也不留档。"
        />
        <AlertRuleToggle
          ruleKey="costAnomaly"
          label="成本异常日提醒"
          probe="alert-rule-cost-anomaly"
          hint="用量页发现单日估算成本陡升时提醒一次；含未定价模型的日期不参与判定；关闭后不评估、不投递，也不留档。"
        />
        <AlertRuleToggle
          ruleKey="systemNotification"
          label="后台系统通知"
          probe="alert-rule-system"
          hint="关闭后切到后台也只用应用内提示，不请求系统通知权限。"
        />
        <div className={styles.field}>
          <span className={styles.label}>静音</span>
          <div className={styles.preferenceControl} data-probe="alert-mute-duration">
            <SegmentedControl
              role="radiogroup"
              ariaLabel="静音时长"
              variant="equal"
              items={muteItems}
              value={activeMute}
              onChange={changeMute}
            />
          </div>
          <div className={styles.muteRow}>
            <p className={styles.muteStatus} data-probe="alert-mute-status">
              {muteStatus}
            </p>
            {muted ? (
              <Button type="button" onClick={() => setMuteUntil(null)}>
                取消静音
              </Button>
            ) : null}
          </div>
          <span className={styles.hint}>
            静音期间提醒仍会进入提醒中心，只是不弹应用内提示与系统通知；到期自动恢复。
          </span>
        </div>
      </div>
    </>
  );
}

type PriceDraft = {
  model: string;
  input: string;
  output: string;
  cacheCreation: string;
  cacheRead: string;
};

const CUSTOM_PRICE_FIELDS: ReadonlyArray<{ key: CustomPriceKey; label: string }> = [
  { key: "input", label: "输入" },
  { key: "output", label: "输出" },
  { key: "cacheCreation", label: "缓存写入" },
  { key: "cacheRead", label: "缓存读取" }
];

function emptyPriceDraft(): PriceDraft {
  return { model: "", input: "", output: "", cacheCreation: "", cacheRead: "" };
}

function draftOf(model: string, price: CustomModelPrice): PriceDraft {
  return {
    model,
    input: String(price.input),
    output: String(price.output),
    cacheCreation: String(price.cacheCreation),
    cacheRead: String(price.cacheRead)
  };
}

/**
 * 单价显示：常规金额沿用 `formatUsd`，但 0 < 单价 < $0.01 时保留 4 位小数。
 * `formatUsd` 会把 $0.0028 印成 `$0.00` —— 那是一个「看起来免费」的假零，
 * 而用户明明填了非零价。只有这一窄档偏离既有格式。
 */
function formatPriceRate(value: number): string {
  if (Number.isFinite(value) && value > 0 && value < 0.01) {
    return `$${value.toFixed(4)}`;
  }
  return formatUsd(value);
}

/**
 * 表单 → 单价的校验。错误用一句可读中文说明，不把 `NaN` 或「非法值」
 * 原样丢给用户。小数最多 4 位，多出的部分四舍五入——金额显示仍走 `formatUsd`。
 */
function parsePriceDraft(
  draft: PriceDraft
): { model: string; price: CustomModelPrice } | { error: string } {
  const model = draft.model.trim();
  if (model === "") return { error: "请填写模型 id（例如 deepseek-chat）。" };
  const price: Partial<CustomModelPrice> = {};
  for (const field of CUSTOM_PRICE_FIELDS) {
    const text = draft[field.key].trim();
    if (text === "") return { error: `请填写「${field.label}」单价。` };
    const value = Number(text);
    if (!Number.isFinite(value)) return { error: `「${field.label}」必须是数字。` };
    if (value < 0) return { error: `「${field.label}」不能为负数。` };
    price[field.key] = Math.round(value * 10_000) / 10_000;
  }
  return { model, price: price as CustomModelPrice };
}

/**
 * 「模型定价」小节（Issue #487）。
 *
 * 住在「计费窗口」组内、紧挨订阅计划与预算：这几项都在回答「这些 token
 * 按什么价格折算」。列表负责查看 / 编辑 / 删除，下方表单负责新增；同一
 * 模型再次保存就是覆盖，按钮与提示会明确说出来。
 *
 * 只写本机 localStorage；未填的模型仍是「未定价」，绝不在这里替用户猜价。
 */
function CustomPricingSection({ bridges }: { bridges: Bridges }) {
  const customPricing = useCustomPricing();
  const models = Object.entries(customPricing.models).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  const existing = new Set(models.map(([model]) => model));
  const [addDraft, setAddDraft] = useState<PriceDraft>(emptyPriceDraft);
  const [addError, setAddError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<PriceDraft>(emptyPriceDraft);
  const [editError, setEditError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [transferBusy, setTransferBusy] = useState<"export" | "import" | null>(null);
  const [transferNotice, setTransferNotice] = useState<string | null>(null);
  const [transferError, setTransferError] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<{
    added: number;
    overwritten: number;
    unchanged: number;
    skipped: number;
    skippedEntries: CustomPricingSkippedEntry[];
  } | null>(null);

  const pendingId = addDraft.model.trim();
  const willOverwrite = pendingId !== "" && existing.has(pendingId);

  function clearTransferFeedback() {
    setTransferNotice(null);
    setTransferError(null);
    setImportResult(null);
  }

  async function exportPrices() {
    if (transferBusy !== null) return;
    setNotice(null);
    clearTransferFeedback();
    setTransferBusy("export");
    try {
      const result = await writeCustomPricingFile(bridges, getCustomPricing(), Date.now());
      // 取消系统保存对话框不是失败：不报错、不提示。
      if (result === null) return;
      setTransferNotice(`已导出自定义价格（${result.models} 个模型）`);
    } catch {
      // 不把可能含绝对路径的宿主错误原样丢到界面上。
      setTransferError("导出失败：无法写入所选文件，请检查保存位置是否可写。");
    } finally {
      setTransferBusy(null);
    }
  }

  async function importPrices() {
    if (transferBusy !== null) return;
    setNotice(null);
    clearTransferFeedback();
    setTransferBusy("import");
    try {
      const read = await readCustomPricingFile(bridges);
      if (read.status === "cancelled") return;
      if (read.status === "error") {
        setTransferError(`导入失败：${read.error}`);
        return;
      }
      const merged = mergeCustomPricing(getCustomPricing(), read.models);
      // 只在真有新增 / 覆盖时提交：一次批量替换、订阅者只收到一次通知。
      if (merged.added > 0 || merged.overwritten > 0) {
        replaceCustomPricing(merged.state);
      }
      const skippedEntries = [...read.skipped];
      if (merged.skipped > 0) {
        skippedEntries.push({
          id: "",
          reason: `另有 ${merged.skipped} 条单价不合法`
        });
      }
      setImportResult({
        added: merged.added,
        overwritten: merged.overwritten,
        unchanged: merged.unchanged,
        skipped: read.skipped.length + merged.skipped,
        skippedEntries
      });
    } catch {
      setTransferError("导入失败：无法读取所选文件。");
    } finally {
      setTransferBusy(null);
    }
  }

  function submitAdd(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = parsePriceDraft(addDraft);
    if ("error" in parsed) {
      setAddError(parsed.error);
      return;
    }
    const overwrote = existing.has(parsed.model);
    if (!setCustomPrice(parsed.model, parsed.price)) {
      setAddError("保存失败：单价不合法。");
      return;
    }
    setAddDraft(emptyPriceDraft());
    setAddError(null);
    clearTransferFeedback();
    setNotice(
      overwrote
        ? `已覆盖 ${parsed.model} 的自定义价。`
        : `已保存 ${parsed.model} 的自定义价。`
    );
  }

  function startEdit(model: string, price: CustomModelPrice) {
    setEditing(model);
    setEditDraft(draftOf(model, price));
    setEditError(null);
    setNotice(null);
    clearTransferFeedback();
  }

  function submitEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (editing === null) return;
    const parsed = parsePriceDraft(editDraft);
    if ("error" in parsed) {
      setEditError(parsed.error);
      return;
    }
    if (!setCustomPrice(parsed.model, parsed.price)) {
      setEditError("保存失败：单价不合法。");
      return;
    }
    setEditing(null);
    setEditError(null);
    clearTransferFeedback();
    setNotice(`已更新 ${parsed.model} 的自定义价。`);
  }

  function deletePrice(model: string) {
    removeCustomPrice(model);
    if (editing === model) setEditing(null);
    setEditError(null);
    clearTransferFeedback();
    setNotice(`已删除 ${model} 的自定义价。`);
  }

  function priceFields(draft: PriceDraft, prefix: string, onChange: (key: CustomPriceKey, value: string) => void) {
    return (
      <div className={styles.priceGrid}>
        {CUSTOM_PRICE_FIELDS.map((field) => (
          <label className={styles.priceField} key={field.key}>
            <span className={styles.priceFieldLabel}>{field.label}</span>
            <TextInput
              type="number"
              min={0}
              step="0.0001"
              inputMode="decimal"
              aria-label={`${prefix}${field.label}单价`}
              value={draft[field.key]}
              onChange={(event) => onChange(field.key, event.target.value)}
            />
          </label>
        ))}
      </div>
    );
  }

  return (
    <>
      <h4 className={styles.sectionTitle}>模型定价</h4>
      <p className={styles.note}>
        为内置快照没有覆盖的模型填写单价（USD / 百万 token，四类 token 分开计价）。
        只存本机；未填的模型仍显示「未定价」，不会按 0 计。
      </p>
      {models.length === 0 ? (
        <p className={styles.hint} data-probe="custom-pricing-empty">
          还没有自定义价。未填的模型仍显示「未定价」。
        </p>
      ) : (
        <ul className={styles.priceList} data-probe="custom-pricing-list">
          {models.map(([model, price]) =>
            editing === model ? (
              <li className={styles.priceItem} key={model}>
                <form
                  className={styles.priceForm}
                  data-probe="custom-price-edit"
                  noValidate
                  onSubmit={submitEdit}
                >
                  <span className={styles.priceModel} title={model}>
                    {model}
                  </span>
                  {priceFields(editDraft, `${model} `, (key, value) =>
                    setEditDraft((draft) => ({ ...draft, [key]: value }))
                  )}
                  {editError ? (
                    <p className={styles.alert} role="alert">
                      {editError}
                    </p>
                  ) : null}
                  <div className={styles.priceActions}>
                    <Button type="submit" variant="primary">
                      保存
                    </Button>
                    <Button type="button" onClick={() => setEditing(null)}>
                      取消
                    </Button>
                  </div>
                </form>
              </li>
            ) : (
              <li className={styles.priceItem} key={model} data-probe="custom-price-row">
                <div className={styles.priceHead}>
                  <span className={styles.priceModel} title={model}>
                    {model}
                  </span>
                  <span className={styles.priceTag}>自定义价</span>
                </div>
                <dl className={styles.priceRates}>
                  {CUSTOM_PRICE_FIELDS.map((field) => (
                    <div key={field.key}>
                      <dt>{field.label}</dt>
                      <dd>{formatPriceRate(price[field.key])}</dd>
                    </div>
                  ))}
                </dl>
                <div className={styles.priceActions}>
                  <Button type="button" onClick={() => startEdit(model, price)}>
                    编辑
                  </Button>
                  <Button type="button" variant="danger" onClick={() => deletePrice(model)}>
                    删除
                  </Button>
                </div>
              </li>
            )
          )}
        </ul>
      )}

      <form
        className={styles.priceForm}
        data-probe="custom-price-add"
        noValidate
        onSubmit={submitAdd}
      >
        <span className={styles.priceAddTitle}>新增模型</span>
        <label className={styles.priceField}>
          <span className={styles.priceFieldLabel}>模型 id</span>
          <TextInput
            type="text"
            aria-label="模型 id"
            placeholder="例如 deepseek-chat"
            autoComplete="off"
            spellCheck={false}
            value={addDraft.model}
            onChange={(event) =>
              setAddDraft((draft) => ({ ...draft, model: event.target.value }))
            }
          />
        </label>
        {priceFields(addDraft, "", (key, value) =>
          setAddDraft((draft) => ({ ...draft, [key]: value }))
        )}
        {addError ? (
          <p className={styles.alert} role="alert">
            {addError}
          </p>
        ) : null}
        {willOverwrite ? (
          <p className={styles.hint}>该模型已有自定义价，保存会覆盖原有单价。</p>
        ) : null}
        <div className={styles.priceActions}>
          <Button type="submit" variant="primary">
            {willOverwrite ? "覆盖单价" : "保存单价"}
          </Button>
        </div>
      </form>
      {notice ? (
        <p className={styles.readout} role="status" data-probe="custom-pricing-notice">
          {notice}
        </p>
      ) : null}
      <span className={styles.hint}>
        同名模型再次保存即覆盖；删除后该模型回到「未定价」。单价只存本机，不联网、不上传。
      </span>
      <div className={styles.transferRow} data-probe="custom-pricing-transfer">
        <Button
          type="button"
          data-probe="custom-pricing-export"
          onClick={() => void exportPrices()}
          disabled={models.length === 0 || transferBusy !== null}
          title={models.length === 0 ? "还没有自定义模型价格" : undefined}
          aria-busy={transferBusy === "export" || undefined}
        >
          {transferBusy === "export" ? "正在导出…" : "导出价格…"}
        </Button>
        <Button
          type="button"
          data-probe="custom-pricing-import"
          onClick={() => void importPrices()}
          disabled={transferBusy !== null}
          aria-busy={transferBusy === "import" || undefined}
        >
          {transferBusy === "import" ? "正在导入…" : "导入价格…"}
        </Button>
      </div>
      {transferNotice ? (
        <p className={styles.readout} role="status" data-probe="custom-pricing-transfer-status">
          {transferNotice}
        </p>
      ) : null}
      {importResult ? (
        <div className={styles.transferResult} data-probe="custom-pricing-import-result">
          <p className={styles.readout} role="status" data-probe="custom-pricing-import-readout">
            新增 <span className={styles.number}>{importResult.added}</span> · 覆盖{" "}
            <span className={styles.number}>{importResult.overwritten}</span> · 未变{" "}
            <span className={styles.number}>{importResult.unchanged}</span> · 跳过{" "}
            <span className={styles.number}>{importResult.skipped}</span>
          </p>
          {importResult.skipped > 0 ? (
            <details className={styles.transferDetails} data-probe="custom-pricing-skipped">
              <summary>查看跳过原因（{importResult.skipped}）</summary>
              <ul className={styles.transferSkippedList}>
                {importResult.skippedEntries.slice(0, 5).map((entry, index) => (
                  <li key={`${entry.id}-${index}`}>
                    <span className={styles.transferSkippedId}>
                      {entry.id || "（无 id）"}
                    </span>
                    ：{entry.reason}
                  </li>
                ))}
              </ul>
              {importResult.skippedEntries.length > 5 ? (
                <p className={styles.hint}>
                  另有 {importResult.skippedEntries.length - 5} 条未列出。
                </p>
              ) : null}
            </details>
          ) : null}
        </div>
      ) : null}
      {transferError ? (
        <p className={styles.alert} role="alert" data-probe="custom-pricing-transfer-error">
          {transferError}
        </p>
      ) : null}
    </>
  );
}

/**
 * 月度报告自动归档开关（Issue #512）。默认开；关掉后不再自动写盘，
 * 已生成的报告保留（这个开关不提供删除）。
 */
function MonthlyReportAutoSection() {
  const titleId = useId();
  const enabled = useMonthlyReportAuto();

  return (
    <>
      <h4 className={styles.sectionTitle}>月度报告归档</h4>
      <div className={styles.grid}>
        <label className={`${styles.field} ${styles.fieldCheck}`}>
          <span className={styles.label} id={titleId}>
            月度报告自动归档
          </span>
          <span className={styles.control}>
            <input
              type="checkbox"
              aria-labelledby={titleId}
              data-probe="monthly-report-auto-toggle"
              checked={enabled}
              onChange={(event) => setMonthlyReportAuto(event.target.checked)}
            />
          </span>
          <span className={styles.hint}>
            每月首次打开用量页时为上月生成 Markdown 报告，存应用数据目录的{" "}
            <code>reports/monthly/</code>；不上传、不弹通知，也不会删除旧报告。
          </span>
        </label>
      </div>
    </>
  );
}

export function ThresholdsPanel({ onClose }: { onClose: () => void }) {
  // H9 数据体检：入口在本面板 footer，报告在独立浮层（§2-⑥ 侧栏装不下
  // 逐项明细）。取数在点开时现算（useCollectHealthSnapshot），不做轮询；
  // Claude 与 Codex 两区各自取数、各自判定（Issue #457）。
  const { sessions } = useSessions();
  const [healthOpen, setHealthOpen] = useState(false);
  const { snapshot: healthSnapshot, codexLoading } = useCollectHealthSnapshot(
    sessions,
    healthOpen
  );
  const thresholds = useThresholds();
  const plan = usePlan();
  // 官方读数只读一次，越线提醒与「官方限额读数」小节共用同一份状态——
  // 两处各自调用会让同一个静态文件被读两遍，状态还可能短暂不一致。
  const officialLimits = useOfficialLimits();
  const isDefault = THRESHOLD_KEYS.every((key) => thresholds[key] === DEFAULT_THRESHOLDS[key]);
  const [customDraft, setCustomDraft] = useState(String(plan.limitTokens ?? ""));
  const [customFocused, setCustomFocused] = useState(false);
  const [weeklyDraft, setWeeklyDraft] = useState(String(plan.weeklyLimitTokens ?? ""));
  const [weeklyFocused, setWeeklyFocused] = useState(false);

  useEffect(() => {
    if (!customFocused) setCustomDraft(String(plan.limitTokens ?? ""));
  }, [customFocused, plan.limitTokens]);

  useEffect(() => {
    if (!weeklyFocused) setWeeklyDraft(String(plan.weeklyLimitTokens ?? ""));
  }, [weeklyFocused, plan.weeklyLimitTokens]);
  const bridges = useBridges();
  const [channel, setChannel] = useState<UpdateChannel>(() => loadChannel());
  const [autoCheck, setAutoCheck] = useState(() => loadAutoCheck());
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const [checkResult, setCheckResult] = useState<UpdateCheck | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);

  useEffect(() => {
    void bridges.updater?.appVersion().then(setAppVersion, () => setAppVersion("未知"));
  }, [bridges]);

  async function runCheck() {
    setChecking(true);
    setCheckError(null);
    try {
      setCheckResult(await bridges.updater.checkUpdates(channel));
    } catch (cause) {
      setCheckResult(null);
      setCheckError(`检查失败：${String(cause)}`);
    } finally {
      setChecking(false);
    }
  }

  async function installAndRelaunch() {
    if (!checkResult?.available) return;
    setInstalling(true);
    try {
      await checkResult.install();
      await bridges.updater.relaunch();
    } catch (cause) {
      setCheckError(`安装失败：${String(cause)}`);
      setInstalling(false);
    }
  }

  return (
    <section className={styles.panel} aria-label="设置">
      <header className={styles.header}>
        <h2>设置</h2>
        <IconButton label="关闭" onClick={onClose}>
          <Icon name="close" size={16} />
        </IconButton>
      </header>
      <p className={styles.note}>
        显示、数据阈值与计费窗口的偏好，改动立即生效并保存在本机。
      </p>

      {/* 三组依次回答「看得清」「统计口径」「花了多少」——标题用「设置」之后，
          面板里不再只有阈值，分组是让第一屏的字号/对比度不再是「跑题的顶部」。
          组标题用 h3，组内的既有小节降为 h4：层级与视觉都由标题承载。 */}
      <h3 className={styles.groupTitle}>显示</h3>
      <ThemeSection />
      <FontScaleSection />
      <ContrastSection />
      <AccentSection />
      <KioskSection />
      <TrayReadoutSection />

      <h3 className={styles.groupTitle}>数据与阈值</h3>
      <div className={styles.grid}>
        {THRESHOLD_KEYS.map((key) => (
          <ThresholdField key={key} thresholdKey={key} />
        ))}
      </div>
      <h4 className={styles.sectionTitle}>本机数据来源</h4>
      <p className={styles.note} data-probe="data-sources-note">
        Claude Code 会话读自 <code>~/.claude/projects</code>，Codex 会话读自{" "}
        <code>~/.codex/sessions</code>。两个目录都只读、不上传；没有 Codex
        目录时自动跳过，不影响 Claude 数据。
      </p>
      <h4 className={styles.sectionTitle}>软件更新</h4>
      <p className={styles.note}>
        更新检查只是读取 GitHub 发布页的一次下载请求，不上传任何数据。稳定版
        由维护者人工验证后发布；Beta 是每轮功能自动构建的先行版。
      </p>
      <div className={styles.grid}>
        <label className={styles.field}>
          <span className={styles.label}>更新渠道</span>
          <span className={styles.control}>
            <select
              aria-label="更新渠道"
              className={styles.select}
              value={channel}
              onChange={(event) => {
                const next = event.target.value as UpdateChannel;
                setChannel(next);
                storeChannel(next);
              }}
            >
              <option value="stable">{CHANNEL_LABELS.stable}</option>
              <option value="beta">{CHANNEL_LABELS.beta}</option>
            </select>
          </span>
          <span className={styles.hint}>当前版本 {appVersion ?? "…"}</span>
        </label>
        <label className={`${styles.field} ${styles.fieldCheck}`}>
          <span className={styles.label}>启动时自动检查</span>
          <span className={styles.control}>
            <input
              type="checkbox"
              aria-label="启动时自动检查更新"
              checked={autoCheck}
              onChange={(event) => {
                setAutoCheck(event.target.checked);
                storeAutoCheck(event.target.checked);
              }}
            />
          </span>
          <span className={styles.hint}>关闭后仍可随时手动检查。</span>
        </label>
      </div>
      <div className={styles.updateRow}>
        <Button type="button" onClick={() => void runCheck()} disabled={checking}>
          {checking ? "检查中…" : "立即检查更新"}
        </Button>
        {checkResult ? (
          checkResult.available ? (
            <span className={styles.updateResult}>
              发现新版本 {checkResult.version}{" "}
              <Button
                type="button"
                variant="primary"
                onClick={() => void installAndRelaunch()}
                disabled={installing}
              >
                {installing ? "安装中…" : "安装并重启"}
              </Button>
            </span>
          ) : (
            <span className={styles.updateResult}>已是最新（{checkResult.currentVersion}）</span>
          )
        ) : checkError ? (
          <span className={styles.updateError}>{checkError}</span>
        ) : null}
      </div>
      <ArchiveSection bridges={bridges} />
      <LocalDataSection bridges={bridges} />
      <LocalStorageSection />
      <MonthlyReportAutoSection />

      {/* 计费窗口放最后：它只影响「用量总览」的读数刻度，不改任何统计口径；
          放在阈值之后，先口径、后换算，和用量页的阅读顺序一致。 */}
      <h3 className={styles.groupTitle}>计费窗口</h3>
      <p className={styles.note}>
        订阅计划决定「用量总览」里 5 小时窗口的限额刻度。Pro / Max 的数字是
        社区整理的估算值（非官方）；Ultra 没有 5 小时限制（官方说明限定已验证
        账户），周窗口是主约束；选「不选」则只看消耗、不显示百分比。周预算与
        计划无关，需要对照再填。
      </p>
      <div className={styles.grid}>
        <label className={styles.field}>
          <span className={styles.label}>订阅计划</span>
          <span className={styles.control}>
            <select
              aria-label="订阅计划"
              className={styles.select}
              value={plan.id}
              onChange={(event) => {
                const id = event.target.value as PlanId;
                const preset = PLAN_PRESETS.find((item) => item.id === id);
                // 保留周预算：两层限额正交，切计划不该把使用者填的周数字丢掉。
                setPlan({ ...plan, id, limitTokens: preset ? preset.limitTokens : null });
              }}
            >
              {PLAN_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                </option>
              ))}
            </select>
          </span>
          <span className={styles.hint}>Team 与自定义在下一栏填 5 小时窗口上限。</span>
        </label>
        {/* 紧跟「订阅计划」：两者都在回答「你按什么方式付费」，放在一起
            用户不必找。它不参与任何金额或占比计算，只决定是否挂标签。 */}
        <SubscriptionField />
        {(plan.id === "team" || plan.id === "custom") ? (
          <label className={styles.field}>
            <span className={styles.label}>5 小时窗口上限（tokens）</span>
            <span className={styles.control}>
              <TextInput
                type="number"
                aria-label="5 小时窗口上限（tokens）"
                min={1000}
                step={1000}
                value={customDraft}
                onFocus={() => setCustomFocused(true)}
                onBlur={() => {
                  setCustomFocused(false);
                  setCustomDraft(String(plan.limitTokens ?? ""));
                }}
                onChange={(event) => {
                  const text = event.target.value;
                  setCustomDraft(text);
                  const value = Number(text);
                  if (text !== "" && Number.isFinite(value) && value > 0) {
                    setPlan({ ...plan, limitTokens: Math.round(value) });
                  }
                }}
              />
              <span className={styles.unit}>token/5h</span>
            </span>
            <span className={styles.hint}>四舍五入到整数；留空表示不设上限。</span>
          </label>
        ) : null}
        <label className={styles.field}>
          <span className={styles.label}>周预算（可选）</span>
          <span className={styles.control}>
            <TextInput
              type="number"
              aria-label="周预算（可选）"
              min={1000}
              step={1000}
              value={weeklyDraft}
              onFocus={() => setWeeklyFocused(true)}
              onBlur={() => {
                setWeeklyFocused(false);
                setWeeklyDraft(String(plan.weeklyLimitTokens ?? ""));
              }}
              onChange={(event) => {
                const text = event.target.value;
                setWeeklyDraft(text);
                if (text === "") {
                  // 清空即撤销预算：周档没有预设可退，必须能一路退回「只显示消耗」。
                  setPlan({ ...plan, weeklyLimitTokens: null });
                  return;
                }
                const value = Number(text);
                if (Number.isFinite(value) && value > 0) {
                  setPlan({ ...plan, weeklyLimitTokens: Math.round(value) });
                }
              }}
            />
            <span className={styles.unit}>token/7d</span>
          </span>
          <span className={styles.hint}>
            周限额没有可靠的社区估算值，需要对照就自己填；清空则只显示消耗。
          </span>
        </label>
      </div>
      {/* 模型定价紧挨计费窗口的预算：两者都在回答「这些 token 按什么价格
          折算」。它只影响估算成本，不改任何 token 统计口径。 */}
      <CustomPricingSection bridges={bridges} />
      {/* 越线提醒紧跟预算：它决定「什么时候告知」，而预算决定「有没有百分比」。
          官方读数其后，解释这个百分比从哪来。 */}
      <LimitAlertSection official={officialLimits} plan={plan} />
      {/* 官方读数住在计费窗口组末尾：它不改任何阈值，只解释「卡里那行数字
          从哪来」。放在这一组里，用户找「限额」时不必跨组。 */}
      <OfficialLimitsSection official={officialLimits} />
      <footer className={styles.footer}>
        <Button
          type="button"
          data-probe="health-check-open"
          onClick={() => setHealthOpen(true)}
        >
          数据体检
        </Button>
        <Button type="button" onClick={() => resetThresholds()} disabled={isDefault}>
          恢复默认
        </Button>
      </footer>
      {healthOpen ? (
        <DataHealthDialog
          health={healthSnapshot}
          codexLoading={codexLoading}
          onClose={() => setHealthOpen(false)}
        />
      ) : null}
    </section>
  );
}
