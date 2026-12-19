import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Bridges } from "../../api/types";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import type { UsageSessionInput } from "./usageAggregations";
import { MonthlyReportSection } from "./MonthlyReportSection";

const APP_DATA = "/Users/tester/Library/Application Support/cc-analyzer";
const NOW = new Date(2026, 10, 15, 12, 0).getTime();
const REPORT_PATH = `${APP_DATA}/reports/monthly/2026-10.md`;

let seq = 0;
function record(timestamp: number, tokenCount: number): SessionRecord {
  seq += 1;
  const usage: SessionUsage = { inputTokens: tokenCount };
  return {
    id: `r${seq}`,
    fullId: `r${seq}`,
    kind: "assistant",
    timestamp,
    durationMs: 0,
    text: "",
    isError: false,
    raw: {},
    model: "claude-sonnet-4-5-20250929",
    usage
  };
}

function octoberInputs(): UsageSessionInput[] {
  return [
    {
      projectLabel: "-Users-tester-secret-project",
      projectPath: "/Users/tester/secret-project",
      records: [
        record(new Date(2026, 9, 10, 10).getTime(), 1200),
        record(new Date(2026, 9, 12, 10).getTime(), 800)
      ]
    }
  ];
}

function createFakeFs(options: { files?: Record<string, string>; writeFails?: Error } = {}) {
  const files: Record<string, string> = { ...(options.files ?? {}) };
  const writes: Array<{ path: string; contents: string }> = [];
  const write = vi.fn(async (path: string, contents: string) => {
    if (options.writeFails) throw options.writeFails;
    files[path] = contents;
    writes.push({ path, contents });
  });
  const fs = {
    appDataDir: vi.fn(async () => APP_DATA),
    stat: vi.fn(async (path: string) => {
      const content = files[path];
      if (content === undefined) throw new Error(`ENOENT: ${path}`);
      return { is_file: true, size: content.length, mtime_ms: 1_700_000_000_000 };
    }),
    readDir: vi.fn(async () => []),
    readText: vi.fn(async (path: string) => files[path] ?? ""),
    readHead: vi.fn(async () => ""),
    writeText: write,
    writeTextAtomic: write,
    homeDir: vi.fn(async () => "/Users/tester")
  };
  const bridges = { fs } as unknown as Bridges;
  return { bridges, fs, files, writes };
}

function renderSection(bridges: Bridges, inputs = octoberInputs()) {
  return render(
    <MonthlyReportSection bridges={bridges} inputs={inputs} now={NOW} />
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("MonthlyReportSection", () => {
  it("初始显示尚未生成；键盘触发可生成，成功后显示文件名与大小且不泄露绝对路径", async () => {
    const user = userEvent.setup();
    const { bridges, files, writes } = createFakeFs();
    renderSection(bridges);

    const region = screen.getByRole("region", { name: "月度报告" });
    expect(region).toBeInTheDocument();
    expect(
      await screen.findByText("上月（2026-10）· 尚未生成")
    ).toBeInTheDocument();

    const button = screen.getByRole("button", { name: "生成上月报告" });
    // 键盘可达：Tab 进入按钮，Enter 触发。
    await user.tab();
    expect(button).toHaveFocus();
    await user.keyboard("{Enter}");

    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent(/已生成 2026-10\.md/);
    expect(notice).toHaveTextContent(/\d+(\.\d+)? (B|KB|MB)/);
    expect(notice.textContent).not.toContain(APP_DATA);
    expect(notice.textContent).not.toContain("/Users/");

    expect(await screen.findByText("上月（2026-10）· 已归档")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新生成" })).toBeInTheDocument();
    expect(screen.getByText(/存档位置在应用数据目录/)).toBeInTheDocument();
    expect(screen.getByText(/不含消息正文与绝对路径/)).toBeInTheDocument();

    expect(writes).toHaveLength(1);
    expect(writes[0]!.path).toBe(REPORT_PATH);
    expect(files[REPORT_PATH]).toContain("# 2026 年 10 月月度报告");
    expect(files[REPORT_PATH]).toContain("**2,000 token**");
    expect(files[REPORT_PATH]).not.toContain("/Users/");
  });

  it("已归档时显示重新生成入口，点击后覆盖写入并刷新状态", async () => {
    const user = userEvent.setup();
    const { bridges, files, writes } = createFakeFs({
      files: { [REPORT_PATH]: "# 旧报告\n" }
    });
    renderSection(bridges);

    expect(
      await screen.findByText("上月（2026-10）· 已归档")
    ).toBeInTheDocument();
    expect(screen.getByText(/2026-10\.md · 6 B/)).toBeInTheDocument();

    const button = screen.getByRole("button", { name: "重新生成" });
    await user.click(button);

    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent(/已生成 2026-10\.md/);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.path).toBe(REPORT_PATH);
    expect(files[REPORT_PATH]).toContain("# 2026 年 10 月月度报告");
    expect(files[REPORT_PATH]).not.toBe("# 旧报告\n");
  });

  it("写入失败时就地 role=alert 报错、状态保持尚未生成、按钮恢复可用", async () => {
    const user = userEvent.setup();
    const { bridges, writes } = createFakeFs({ writeFails: new Error("EACCES") });
    renderSection(bridges);

    await screen.findByText("上月（2026-10）· 尚未生成");
    await user.click(screen.getByRole("button", { name: "生成上月报告" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("写入月度报告失败");
    expect(alert.textContent).not.toContain(APP_DATA);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("上月（2026-10）· 尚未生成")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "生成上月报告" })).toBeEnabled()
    );
    expect(writes).toHaveLength(0);
  });
});
