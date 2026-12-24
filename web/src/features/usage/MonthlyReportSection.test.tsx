import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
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

function createFakeFs(
  options: { files?: Record<string, string>; writeFails?: Error; readFails?: Error } = {}
) {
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
    readText: vi.fn(async (path: string) => {
      if (options.readFails) throw options.readFails;
      const content = files[path];
      if (content === undefined) throw new Error(`ENOENT: ${path}`);
      return content;
    }),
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

const RECENT_MONTH_KEYS = [
  "2026-10",
  "2026-09",
  "2026-08",
  "2026-07",
  "2026-06",
  "2026-05",
  "2026-04",
  "2026-03",
  "2026-02",
  "2026-01",
  "2025-12",
  "2025-11"
];

const JULY_PATH = `${APP_DATA}/reports/monthly/2026-07.md`;
const JULY_MD =
  "# 2026 年 7 月月度报告\n\n**预览哨兵**\n\n[链接](https://example.com)\n";
const JUNE_PATH = `${APP_DATA}/reports/monthly/2026-06.md`;
const JUNE_MD = "# 2026 年 6 月月度报告\n\n六月预览内容\n";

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

  it("列表显示近 12 个已完成月份（最近在前）与已归档 / 尚未生成状态", async () => {
    const { bridges } = createFakeFs({
      files: { [REPORT_PATH]: "# 旧报告\n" }
    });
    const { container } = renderSection(bridges);

    await waitFor(() => {
      const rows = container.querySelectorAll('[data-probe="monthly-report-row"]');
      expect(rows).toHaveLength(12);
      expect(rows[0]!.getAttribute("data-exists")).toBe("true");
      expect(
        within(rows[0] as HTMLElement).getByRole("button", {
          name: "预览 2026-10 月度报告"
        })
      ).toBeInTheDocument();
    });

    const rows = [
      ...container.querySelectorAll<HTMLElement>('[data-probe="monthly-report-row"]')
    ];
    expect(rows.map((row) => row.getAttribute("data-month"))).toEqual(RECENT_MONTH_KEYS);
    expect(rows[0]!.getAttribute("data-exists")).toBe("true");
    expect(within(rows[0]!).getByText("已归档")).toBeInTheDocument();
    expect(rows[0]!.textContent).toContain("2026-10.md（6 B）");
    expect(
      within(rows[0]!).getByRole("button", { name: "重新生成 2026-10 月度报告" })
    ).toBeInTheDocument();
    expect(
      within(rows[0]!).getByRole("button", { name: "预览 2026-10 月度报告" })
    ).toBeInTheDocument();

    for (const row of rows.slice(1)) {
      const key = row.getAttribute("data-month");
      expect(row.getAttribute("data-exists")).toBe("false");
      expect(within(row).getByText("尚未生成")).toBeInTheDocument();
      expect(
        within(row).getByRole("button", { name: `补生成 ${key} 月度报告` })
      ).toBeInTheDocument();
    }
  });

  it("对未生成月份点补生成：只写该月并刷新该行状态与读数", async () => {
    const user = userEvent.setup();
    const { bridges, files, writes } = createFakeFs({
      files: { [REPORT_PATH]: "# 旧报告\n" }
    });
    const { container } = renderSection(bridges);

    await user.click(
      await screen.findByRole("button", { name: "补生成 2026-09 月度报告" })
    );
    const row = container.querySelector<HTMLElement>(
      '[data-probe="monthly-report-row"][data-month="2026-09"]'
    )!;
    const notice = await within(row).findByRole("status");
    expect(notice).toHaveTextContent(/已生成 2026-09\.md/);
    expect(notice).toHaveTextContent(/\d+(\.\d+)? (B|KB|MB)/);
    expect(notice.textContent).not.toContain(APP_DATA);
    expect(notice.textContent).not.toContain("/Users/");

    expect(row.getAttribute("data-exists")).toBe("true");
    expect(within(row).getByText("已归档")).toBeInTheDocument();
    expect(
      within(row).getByRole("button", { name: "预览 2026-09 月度报告" })
    ).toBeInTheDocument();
    expect(writes).toHaveLength(1);
    expect(writes[0]!.path).toBe(`${APP_DATA}/reports/monthly/2026-09.md`);
    expect(files[writes[0]!.path]).toContain("# 2026 年 9 月月度报告");
    expect(files[REPORT_PATH]).toBe("# 旧报告\n");
    expect(screen.getByText("上月（2026-10）· 已归档")).toBeInTheDocument();
  });

  it("行内补生成失败：role=alert 不带路径，状态保持尚未生成且按钮恢复可用", async () => {
    const user = userEvent.setup();
    const { bridges, writes } = createFakeFs({
      files: { [REPORT_PATH]: "# 旧报告\n" },
      writeFails: new Error(`EACCES ${APP_DATA}`)
    });
    const { container } = renderSection(bridges);

    await user.click(
      await screen.findByRole("button", { name: "补生成 2026-09 月度报告" })
    );
    const row = container.querySelector<HTMLElement>(
      '[data-probe="monthly-report-row"][data-month="2026-09"]'
    )!;
    const alert = await within(row).findByRole("alert");
    expect(alert).toHaveTextContent("写入月度报告失败");
    expect(alert.textContent).not.toContain(APP_DATA);
    expect(alert.textContent).not.toContain("/Users/");
    expect(row.getAttribute("data-exists")).toBe("false");
    expect(within(row).getByText("尚未生成")).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "补生成 2026-09 月度报告" })
      ).toBeEnabled()
    );
    expect(writes).toHaveLength(0);
  });

  it("点预览读回并渲染 Markdown，再点同一行或关闭按钮收起且焦点归还", async () => {
    const user = userEvent.setup();
    const { bridges, fs } = createFakeFs({ files: { [JULY_PATH]: JULY_MD } });
    renderSection(bridges);

    const previewButton = await screen.findByRole("button", {
      name: "预览 2026-07 月度报告"
    });
    await user.click(previewButton);
    const preview = await screen.findByRole("region", {
      name: "月度报告预览 · 2026-07"
    });
    expect(preview).toHaveAttribute("data-probe", "monthly-report-preview");
    expect(
      await within(preview).findByRole("heading", { name: "2026 年 7 月月度报告" })
    ).toBeInTheDocument();
    expect(within(preview).getByText("预览哨兵")).toBeInTheDocument();
    const link = within(preview).getByRole("link", { name: "链接" });
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noreferrer");
    expect(fs.readText).toHaveBeenCalledWith(JULY_PATH);
    expect(preview.textContent).not.toContain(APP_DATA);
    expect(preview.textContent).not.toContain("/Users/");

    // 再点同一行预览收起，焦点回到预览按钮。
    await user.click(previewButton);
    expect(
      screen.queryByRole("region", { name: "月度报告预览 · 2026-07" })
    ).toBeNull();
    expect(previewButton).toHaveFocus();

    // 重新打开后点关闭按钮收起。
    await user.click(previewButton);
    const reopened = await screen.findByRole("region", {
      name: "月度报告预览 · 2026-07"
    });
    await within(reopened).findByRole("heading", { name: "2026 年 7 月月度报告" });
    await user.click(
      within(reopened).getByRole("button", { name: "关闭月度报告预览" })
    );
    expect(
      screen.queryByRole("region", { name: "月度报告预览 · 2026-07" })
    ).toBeNull();
    expect(previewButton).toHaveFocus();
  });

  it("预览打开时按 Esc 收起并把焦点还给预览按钮", async () => {
    const user = userEvent.setup();
    const { bridges } = createFakeFs({ files: { [JULY_PATH]: JULY_MD } });
    renderSection(bridges);

    const previewButton = await screen.findByRole("button", {
      name: "预览 2026-07 月度报告"
    });
    await user.click(previewButton);
    const preview = await screen.findByRole("region", {
      name: "月度报告预览 · 2026-07"
    });
    within(preview).getByRole("button", { name: "关闭月度报告预览" }).focus();
    await user.keyboard("{Escape}");
    expect(
      screen.queryByRole("region", { name: "月度报告预览 · 2026-07" })
    ).toBeNull();
    expect(previewButton).toHaveFocus();
  });

  it("切换预览到另一月会替换内容并重新读取", async () => {
    const user = userEvent.setup();
    const { bridges, fs } = createFakeFs({
      files: { [JULY_PATH]: JULY_MD, [JUNE_PATH]: JUNE_MD }
    });
    renderSection(bridges);

    await user.click(
      await screen.findByRole("button", { name: "预览 2026-07 月度报告" })
    );
    const july = await screen.findByRole("region", {
      name: "月度报告预览 · 2026-07"
    });
    expect(
      await within(july).findByRole("heading", { name: "2026 年 7 月月度报告" })
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "预览 2026-06 月度报告" }));
    const june = await screen.findByRole("region", {
      name: "月度报告预览 · 2026-06"
    });
    expect(
      await within(june).findByRole("heading", { name: "2026 年 6 月月度报告" })
    ).toBeInTheDocument();
    expect(within(june).getByText("六月预览内容")).toBeInTheDocument();
    expect(
      screen.queryByRole("region", { name: "月度报告预览 · 2026-07" })
    ).toBeNull();
    expect(fs.readText).toHaveBeenCalledWith(JULY_PATH);
    expect(fs.readText).toHaveBeenCalledWith(JUNE_PATH);
  });

  it("预览读取失败：就地 role=alert，只带文件名不带绝对路径", async () => {
    const user = userEvent.setup();
    const { bridges } = createFakeFs({
      files: { [JULY_PATH]: JULY_MD },
      readFails: new Error(`EACCES ${JULY_PATH}`)
    });
    renderSection(bridges);

    await user.click(
      await screen.findByRole("button", { name: "预览 2026-07 月度报告" })
    );
    const preview = await screen.findByRole("region", {
      name: "月度报告预览 · 2026-07"
    });
    const alert = await within(preview).findByRole("alert");
    expect(alert).toHaveTextContent("读取 2026-07.md 失败");
    expect(alert.textContent).not.toContain(APP_DATA);
    expect(alert.textContent).not.toContain("/Users/");
    expect(
      within(preview).queryByRole("heading", { name: "2026 年 7 月月度报告" })
    ).toBeNull();
  });

  it("生成中禁用该行按钮并标记 aria-busy，完成后恢复且只写一次", async () => {
    const user = userEvent.setup();
    const { bridges, fs, files, writes } = createFakeFs({
      files: { [REPORT_PATH]: "# 旧报告\n" }
    });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deferredWrite = vi.fn(async (path: string, contents: string) => {
      await gate;
      files[path] = contents;
      writes.push({ path, contents });
    });
    fs.writeText = deferredWrite;
    fs.writeTextAtomic = deferredWrite;
    renderSection(bridges);

    const regenerate = await screen.findByRole("button", {
      name: "重新生成 2026-10 月度报告"
    });
    const row = regenerate.closest<HTMLElement>('[data-probe="monthly-report-row"]')!;
    const preview = within(row).getByRole("button", {
      name: "预览 2026-10 月度报告"
    });
    await user.click(regenerate);
    expect(row).toHaveAttribute("aria-busy", "true");
    expect(regenerate).toBeDisabled();
    expect(regenerate).toHaveAttribute("aria-busy", "true");
    expect(preview).toBeDisabled();
    // 生成中再点同一行不会重复写。
    await user.click(regenerate);
    expect(deferredWrite).toHaveBeenCalledTimes(1);

    release();
    const notice = await within(row).findByRole("status");
    expect(notice).toHaveTextContent(/已生成 2026-10\.md/);
    await waitFor(() => expect(regenerate).toBeEnabled());
    expect(preview).toBeEnabled();
    expect(row).not.toHaveAttribute("aria-busy");
    expect(deferredWrite).toHaveBeenCalledTimes(1);
  });
});
