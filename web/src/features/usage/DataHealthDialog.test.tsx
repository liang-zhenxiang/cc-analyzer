import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup } from "@testing-library/react";
import { DataHealthDialog } from "./DataHealthDialog";
import { emptyCodexHealthInput, type CodexHealthInput, type HealthInput } from "../sessions/dataHealth";

const HEALTHY: HealthInput = {
  sessions: 3,
  totalRecords: 1000,
  unmatchedRecords: 0,
  truncatedLines: 0,
  parseWarnings: 0,
  missingUsage: 0
};

const TRUBL: HealthInput = {
  sessions: 3,
  totalRecords: 1000,
  unmatchedRecords: 25, // 2.5% ≥ 1% 挂
  truncatedLines: 2,
  parseWarnings: 4,
  missingUsage: 200 // 20% ≥ 5% 挂
};

const EMPTY_CLAUDE: HealthInput = {
  sessions: 0,
  totalRecords: 0,
  unmatchedRecords: 0,
  truncatedLines: 0,
  parseWarnings: 0,
  missingUsage: 0
};

const CODEX_HEALTHY: CodexHealthInput = {
  files: 2,
  inspectedFiles: 2,
  cacheHits: 1,
  tokenEvents: 30,
  invalidLines: 0,
  skippedUsageRecords: 0,
  unreadableFiles: 0,
  models: ["gpt-5-codex"]
};

/** 只有 Claude、没有 Codex 的常见场景。 */
const CLAUDE_ONLY = { claude: HEALTHY, codex: emptyCodexHealthInput() };

function renderDialog(
  health: { claude: HealthInput; codex: CodexHealthInput },
  options: { codexLoading?: boolean; onClose?: () => void } = {}
) {
  return render(
    <DataHealthDialog
      health={health}
      codexLoading={options.codexLoading}
      onClose={options.onClose ?? (() => {})}
    />
  );
}

describe("DataHealthDialog（H9 数据体检浮层）", () => {
  afterEach(() => cleanup());

  it("Claude 五项全过：评级优 + 「五项全过」徽标 + 通过项照样说数", () => {
    renderDialog(CLAUDE_ONLY);
    const grade = document.querySelector('[data-probe="health-grade"]');
    expect(grade?.getAttribute("data-grade")).toBe("优");
    expect(grade?.textContent).toBe("优");
    expect(screen.getByText("五项全过")).toBeInTheDocument();
    expect(screen.getByText("100 分")).toBeInTheDocument();
    // 通过项也展示 actual（「无截断行」比一个 ✓ 更可信）。
    const rows = Array.from(document.querySelectorAll('[data-probe="health-check-row"]'));
    expect(rows).toHaveLength(5);
    expect(rows.every((row) => row.getAttribute("data-pass") === "true")).toBe(true);
    // 「无截断行」同时是 label 与 actual——断言至少一处即可。
    expect(screen.getAllByText("无截断行").length).toBeGreaterThan(0);
  });

  it("Claude 多项未过：每行 ! + advice 在场，评级关注", () => {
    renderDialog({ claude: TRUBL, codex: emptyCodexHealthInput() });
    const rows = Array.from(document.querySelectorAll('[data-probe="health-check-row"]'));
    const failed = rows.filter((row) => row.getAttribute("data-pass") === "false");
    expect(failed).toHaveLength(4);
    // 未过行的 advice 都是中文一句话。
    for (const row of failed) {
      expect(row.textContent).toMatch(/[。；]/);
    }
    expect(document.querySelector('[data-probe="health-grade"]')?.getAttribute("data-grade")).toBe("关注");
    expect(screen.getByText("20 分")).toBeInTheDocument();
  });

  it("零会话（没扫过）：Claude 区不出报告，只说未检测到该来源", () => {
    renderDialog({ claude: EMPTY_CLAUDE, codex: emptyCodexHealthInput() });
    expect(screen.getByText(/未检测到该来源：还没有扫描过任何 Claude 会话/)).toBeInTheDocument();
    // 不出 grade、不出检查表。
    expect(document.querySelector('[data-probe="health-grade"]')).toBeNull();
    expect(document.querySelector('[data-probe="health-checks"]')).toBeNull();
  });

  it("只有 Claude：Codex 区显示「未检测到」，不套用 Claude 的评级", () => {
    renderDialog(CLAUDE_ONLY);
    expect(document.querySelector('[data-probe="health-claude-section"]')).toBeInTheDocument();
    expect(document.querySelector('[data-probe="health-codex-section"]')).toBeInTheDocument();
    expect(document.querySelector('[data-probe="health-codex-empty"]')?.textContent).toContain(
      "未检测到该来源"
    );
    // Codex 区没有评级、没有检查行。
    expect(document.querySelector('[data-probe="health-codex-grade"]')).toBeNull();
    expect(document.querySelectorAll('[data-probe="health-codex-check-row"]')).toHaveLength(0);
  });

  it("两区都在：Codex 三项判定 + 模型信息项 + 缓存命中说明", () => {
    renderDialog({ claude: HEALTHY, codex: CODEX_HEALTHY });

    expect(document.querySelector('[data-probe="health-grade"]')).toBeInTheDocument();
    expect(document.querySelector('[data-probe="health-codex-grade"]')?.textContent).toBe("优");

    const rows = Array.from(
      document.querySelectorAll('[data-probe="health-codex-check-row"]')
    );
    expect(rows).toHaveLength(4);
    expect(rows.filter((row) => row.getAttribute("data-info") === "true")).toHaveLength(1);
    expect(rows.every((row) => row.getAttribute("data-pass") === "true")).toBe(true);
    // 模型清单是信息项，不进「三项全过」的计数。
    expect(screen.getByText("三项全过")).toBeInTheDocument();
    expect(screen.getByText(/1 个未收录定价/)).toBeInTheDocument();
    expect(document.querySelector('[data-probe="health-codex-cache"]')?.textContent).toContain(
      "命中 1 个解析缓存文件"
    );
  });

  it("Claude 无数据而 Codex 有数据：Codex 照常判定，Claude 不套用 Codex 的结论", () => {
    renderDialog({ claude: EMPTY_CLAUDE, codex: CODEX_HEALTHY });
    expect(document.querySelector('[data-probe="health-empty"]')).toBeInTheDocument();
    expect(document.querySelector('[data-probe="health-codex-grade"]')?.textContent).toBe("优");
  });

  it("检测到 Codex 文件但尚无解析读数：说明先扫描，不出评级", () => {
    renderDialog({
      claude: HEALTHY,
      codex: { ...emptyCodexHealthInput(), files: 3 }
    });
    expect(document.querySelector('[data-probe="health-codex-unscanned"]')?.textContent).toContain(
      "3 个 Codex 会话文件"
    );
    expect(document.querySelector('[data-probe="health-codex-grade"]')).toBeNull();
  });

  it("Codex 区取数中：显示清点提示而不是空数据结论", () => {
    renderDialog({ claude: HEALTHY, codex: emptyCodexHealthInput() }, { codexLoading: true });
    expect(document.querySelector('[data-probe="health-codex-loading"]')).toBeInTheDocument();
    expect(document.querySelector('[data-probe="health-codex-empty"]')).toBeNull();
  });

  it("Esc 在捕获阶段关闭并消化（不穿透到背后页面）", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderDialog(CLAUDE_ONLY, { onClose });
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("点「知道了」关闭浮层", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderDialog(CLAUDE_ONLY, { onClose });
    await user.click(screen.getByRole("button", { name: "知道了" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("role=dialog + aria-modal，读屏按浮层语义进入", () => {
    renderDialog(CLAUDE_ONLY);
    expect(screen.getByRole("dialog", { name: "数据体检" })).toHaveAttribute("aria-modal", "true");
  });
});
