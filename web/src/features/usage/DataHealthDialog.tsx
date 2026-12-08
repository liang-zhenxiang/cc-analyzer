import { useEffect, useMemo, useRef } from "react";
import { Button, IconButton } from "../../components/Button";
import { Icon } from "../../components/Icon";
import {
  codexHealthReport,
  dataHealthReport,
  type HealthCheck,
  type HealthReport,
  type HealthSnapshot
} from "../sessions/dataHealth";
import styles from "./DataHealthDialog.module.css";

/**
 * H9 数据体检浮层（Round HH §4.9；来源分区见 Issue #457）：把两份
 * HealthReport 端出来。
 *
 * 分工：评级/评分/检查项全由 dataHealth 模型层算，界面只有三件事——
 * 按来源分区渲染、未通过项给建议、通过项也照样说数（「1 条 · 占 0.01%」
 * 比一个 ✓ 更能让人相信）。
 *
 * **两区不合并**：Claude 与 Codex 各有自己的分母（记录数 / token 事件数）
 * 与自己的结论。某一区没有数据时说「未检测到该来源」，绝不把另一区的
 * 评级套过去，也不给一个跨来源的总分。
 *
 * 浮层语言与「对比快照」同一套：居中卡 + Esc 捕获阶段消化 + Tab 回绕
 * + 关闭后焦点还给入口。三种「没问题」分开说：没扫过（不出报告）、
 * 全部通过（一行「N 项全过」）、有小瑕疵但占比极小（advice 由模型层给）。
 */

function focusables(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )
  );
}

/** 一区的评级行：grade 大字 + score + 全过徽标。 */
function Verdict({
  report,
  allPassLabel,
  gradeProbe
}: {
  report: HealthReport;
  allPassLabel: string;
  gradeProbe: string;
}) {
  const allPass = report.checks.filter((check) => !check.info).every((check) => check.pass);
  return (
    <div className={styles.verdict}>
      <span
        className={styles.grade}
        data-probe={gradeProbe}
        data-grade={report.grade}
      >
        {report.grade}
      </span>
      <span className={styles.score}>{report.score} 分</span>
      {allPass ? <span className={styles.allPass}>{allPassLabel}</span> : null}
    </div>
  );
}

/** 一区的检查清单。信息项用「i」记号，不参与通过/未通过的颜色语义。 */
function CheckList({
  checks,
  listProbe,
  rowProbe
}: {
  checks: HealthCheck[];
  listProbe: string;
  rowProbe: string;
}) {
  return (
    <ul className={styles.checks} data-probe={listProbe}>
      {checks.map((check) => (
        <li
          key={check.id}
          data-probe={rowProbe}
          data-check={check.id}
          data-pass={check.pass}
          data-info={check.info ? "true" : undefined}
        >
          <span className={styles.mark} aria-hidden="true">
            {check.info ? "i" : check.pass ? "✓" : "!"}
          </span>
          <span className={styles.checkText}>
            <span className={styles.checkLabel}>{check.label}</span>
            <span className={styles.checkActual}>{check.actual}</span>
            {check.pass || check.info ? null : (
              <span className={styles.checkAdvice}>{check.advice}</span>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function DataHealthDialog({
  health,
  codexLoading = false,
  onClose
}: {
  /** 两区各自的扫描读数（来源分区，互不混算）。 */
  health: HealthSnapshot;
  /** Codex 区仍在列文件 / 查缓存。 */
  codexLoading?: boolean;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLElement>(null);

  const claudeReport = useMemo(() => dataHealthReport(health.claude), [health.claude]);
  const codexReport = useMemo(() => codexHealthReport(health.codex), [health.codex]);
  const codexUnreadable = health.codex.unreadableFiles;

  useEffect(() => {
    const returnTo = document.activeElement as HTMLElement | null;
    panelRef.current?.querySelector<HTMLElement>("button")?.focus();
    return () => returnTo?.focus?.();
  }, []);

  // 与对比快照同一套键盘契约：Esc 捕获阶段消化，Tab 在卡内回绕。
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.stopPropagation();
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const root = panelRef.current;
      if (!root) return;
      const items = focusables(root);
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement as HTMLElement | null;
      const inside = active !== null && items.includes(active);
      if (event.shiftKey) {
        if (!inside || active === first) {
          event.preventDefault();
          last.focus();
        }
      } else if (!inside || active === last) {
        event.preventDefault();
        first.focus();
      }
    }
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  return (
    <div
      className={styles.backdrop}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="data-health-title"
        className={styles.panel}
        data-probe="health-dialog"
      >
        <header className={styles.header}>
          <h2 id="data-health-title">数据体检</h2>
          <IconButton label="关闭数据体检" onClick={onClose}>
            <Icon name="close" size={16} />
          </IconButton>
        </header>

        <div className={styles.body}>
          <div className={styles.sources}>
            <section
              className={styles.sourceSection}
              data-probe="health-claude-section"
              aria-labelledby="health-claude-heading"
            >
              <header className={styles.sourceHeader}>
                <h3 id="health-claude-heading">Claude</h3>
                <span className={styles.sourceMeta}>按会话记录数判定</span>
              </header>
              {/* 没扫过就不出报告——空数据没有体检可言，亮一个「优」是说谎。 */}
              {health.claude.sessions === 0 ? (
                <p className={styles.noScan} data-probe="health-empty">
                  未检测到该来源：还没有扫描过任何 Claude 会话。
                </p>
              ) : (
                <>
                  <Verdict report={claudeReport} allPassLabel="五项全过" gradeProbe="health-grade" />
                  <CheckList
                    checks={claudeReport.checks}
                    listProbe="health-checks"
                    rowProbe="health-check-row"
                  />
                </>
              )}
            </section>

            <section
              className={styles.sourceSection}
              data-probe="health-codex-section"
              aria-labelledby="health-codex-heading"
            >
              <header className={styles.sourceHeader}>
                <h3 id="health-codex-heading">Codex</h3>
                <span className={styles.sourceMeta}>按 token 事件数判定</span>
              </header>
              {codexLoading ? (
                <p className={styles.noScan} data-probe="health-codex-loading">
                  正在清点 Codex 会话…
                </p>
              ) : health.codex.files === 0 ? (
                <p className={styles.noScan} data-probe="health-codex-empty">
                  未检测到该来源：本机没有 Codex 会话文件。
                </p>
              ) : health.codex.inspectedFiles === 0 && health.codex.unreadableFiles > 0 ? (
                <p className={styles.noScan} data-probe="health-codex-unreadable">
                  检测到 {health.codex.files} 个 Codex 会话文件，但都读不动（权限不足或文件被占用），没有可判定的读数。
                </p>
              ) : health.codex.inspectedFiles === 0 ? (
                <p className={styles.noScan} data-probe="health-codex-unscanned">
                  检测到 {health.codex.files} 个 Codex 会话文件，但本次还没有解析读数；先打开一次「用量总览」完成扫描。
                </p>
              ) : (
                <>
                  <Verdict
                    report={codexReport}
                    allPassLabel="三项全过"
                    gradeProbe="health-codex-grade"
                  />
                  <CheckList
                    checks={codexReport.checks}
                    listProbe="health-codex-checks"
                    rowProbe="health-codex-check-row"
                  />
                  <p className={styles.sourceMeta} data-probe="health-codex-cache">
                    本次扫描命中 {health.codex.cacheHits} 个解析缓存文件
                    {codexUnreadable > 0
                      ? `；另有 ${codexUnreadable} 个文件读不动，未计入结论`
                      : ""}
                    。
                  </p>
                </>
              )}
            </section>
          </div>
          <p className={styles.note}>
            Claude 区按会话记录数、Codex 区按 token 事件数各自计算分母，两区不合并成单一评分；未通过项给出建议，不自动修数据。
          </p>
        </div>

        <footer className={styles.footer}>
          <Button type="button" variant="primary" onClick={onClose} data-probe="health-close">
            知道了
          </Button>
        </footer>
      </section>
    </div>
  );
}
