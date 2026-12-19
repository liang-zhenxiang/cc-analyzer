import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";
import type { SessionRecord } from "../sessions/types";
import type { UsageSessionInput } from "./usageAggregations";
import { setMonthlyReportAuto } from "./monthlyReportArchive";
import { useMonthlyReportArchive } from "./useMonthlyReportArchive";

const APP_DATA = "/app-data";
const REPORT_PATH = `${APP_DATA}/reports/monthly/2026-10.md`;
const NOW = new Date(2026, 10, 15, 12, 0).getTime();

let seq = 0;
function input(at = new Date(2026, 9, 10, 10).getTime()): UsageSessionInput {
  seq += 1;
  const record: SessionRecord = {
    id: `r${seq}`,
    fullId: `r${seq}`,
    kind: "assistant",
    timestamp: at,
    durationMs: 0,
    text: "",
    isError: false,
    raw: {},
    model: "claude-sonnet-4-5-20250929",
    usage: { inputTokens: 100 }
  };
  return { projectLabel: "alpha", records: [record] };
}

function createFakeFs(options: { writeFails?: Error } = {}) {
  const files: Record<string, string> = {};
  const stats: string[] = [];
  const writes: Array<{ path: string; contents: string }> = [];
  const write = vi.fn(async (path: string, contents: string) => {
    if (options.writeFails) throw options.writeFails;
    files[path] = contents;
    writes.push({ path, contents });
  });
  const fs = {
    appDataDir: vi.fn(async () => APP_DATA),
    stat: vi.fn(async (path: string) => {
      stats.push(path);
      const content = files[path];
      if (content === undefined) throw new Error(`ENOENT: ${path}`);
      return { is_file: true, size: content.length, mtime_ms: 1 };
    }),
    writeText: write,
    writeTextAtomic: write
  };
  return { fs, files, stats, writes };
}

type HarnessProps = {
  fs: ReturnType<typeof createFakeFs>["fs"];
  inputs: UsageSessionInput[];
  scanning: boolean;
  hydrating: { done: number; total: number } | null;
};

function Harness({ fs, inputs, scanning, hydrating }: HarnessProps) {
  useMonthlyReportArchive({
    fs: fs as never,
    inputs,
    scanning,
    hydrating,
    now: NOW
  });
  return null;
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("useMonthlyReportArchive", () => {
  it("扫描中或正文回填中不写；两者完成后写一次；后续重渲染不再重复", async () => {
    const { fs, writes, stats } = createFakeFs();
    const first = input();
    const { rerender } = render(
      <Harness fs={fs} inputs={[first]} scanning hydrating={null} />
    );
    await Promise.resolve();
    expect(stats).toHaveLength(0);
    expect(writes).toHaveLength(0);

    // 扫描完成但正文仍在回填：不写。
    rerender(
      <Harness fs={fs} inputs={[first]} scanning={false} hydrating={{ done: 0, total: 1 }} />
    );
    await Promise.resolve();
    expect(stats).toHaveLength(0);
    expect(writes).toHaveLength(0);

    // 回填完成：写一次。
    rerender(<Harness fs={fs} inputs={[first]} scanning={false} hydrating={null} />);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.path).toBe(REPORT_PATH);
    expect(writes[0]!.contents).toContain("# 2026 年 10 月月度报告");

    // 后续输入替换 / 价格 tick 等重渲染：ref 已记住本轮检查，不再 stat 或写。
    const statsAfterWrite = stats.length;
    rerender(
      <Harness
        fs={fs}
        inputs={[input(new Date(2026, 9, 12, 10).getTime())]}
        scanning={false}
        hydrating={null}
      />
    );
    rerender(<Harness fs={fs} inputs={[first]} scanning={false} hydrating={null} />);
    await Promise.resolve();
    expect(writes).toHaveLength(1);
    expect(stats).toHaveLength(statsAfterWrite);
  });

  it("inputs 为空时不写；后来有输入才触发一次", async () => {
    const { fs, writes } = createFakeFs();
    const { rerender } = render(
      <Harness fs={fs} inputs={[]} scanning={false} hydrating={null} />
    );
    await Promise.resolve();
    expect(writes).toHaveLength(0);

    rerender(<Harness fs={fs} inputs={[input()]} scanning={false} hydrating={null} />);
    await waitFor(() => expect(writes).toHaveLength(1));
  });

  it("开关关闭时不写", async () => {
    setMonthlyReportAuto(false);
    const { fs, writes, stats } = createFakeFs();
    render(<Harness fs={fs} inputs={[input()]} scanning={false} hydrating={null} />);
    await Promise.resolve();
    await Promise.resolve();
    expect(writes).toHaveLength(0);
    expect(stats).toHaveLength(0);
  });

  it("文件已存在时不重复写", async () => {
    const { fs, writes } = createFakeFs();
    // 先让第一轮写入成功。
    const first = render(
      <Harness fs={fs} inputs={[input()]} scanning={false} hydrating={null} />
    );
    await waitFor(() => expect(writes).toHaveLength(1));
    first.unmount();

    // 新挂载模拟重新打开页面：文件已存在，不再写。
    render(<Harness fs={fs} inputs={[input()]} scanning={false} hydrating={null} />);
    await waitFor(() => expect(fs.stat).toHaveBeenCalledTimes(2));
    expect(writes).toHaveLength(1);
  });

  it("写失败静默：console.warn 只打一次，不抛出", async () => {
    const { fs, writes } = createFakeFs({ writeFails: new Error("disk full") });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    render(<Harness fs={fs} inputs={[input()]} scanning={false} hydrating={null} />);

    await waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    expect(warn.mock.calls[0]![0]).toContain("月度报告自动归档失败");
    expect(writes).toHaveLength(0);
  });
});
