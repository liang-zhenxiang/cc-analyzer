import { act } from "react";
import type { ReactNode } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgesProvider } from "../../api/bridges";
import type { Bridges, TrayReadout } from "../../api/types";
import { sharedSessionParseCache } from "../sessions/sessionParseCache";
import { setPlan } from "./planLimits";
import { setAlertThreshold } from "./alertSettings";
import {
  setTrayEnabled,
  setTraySource,
  TRAY_ENABLED_KEY,
  TRAY_SOURCE_KEY,
  TRAY_TICK_MS,
  useTrayReadout
} from "./useTrayReadout";

const PROJECTS_ROOT = "/home/tester/.claude/projects";
const PROJECT_DIR = `${PROJECTS_ROOT}/-repo-demo`;
const RECENT_PATH = `${PROJECT_DIR}/recent.jsonl`;
const OLD_PATH = `${PROJECT_DIR}/old.jsonl`;
const CODEX_ROOT = "/home/tester/.codex/sessions";
const CODEX_PATH = `${CODEX_ROOT}/rollout-1.jsonl`;

const NOW = Date.now();

/** 一份最小会话：一条 assistant 记录带 usage（110 tokens）。 */
function sessionJsonl(at: number): string {
  const iso = (ms: number) => new Date(ms).toISOString();
  return (
    [
      JSON.stringify({
        type: "user",
        sessionId: "s-recent",
        cwd: "/repo/demo",
        timestamp: iso(at - 10_000),
        uuid: "u1",
        parentUuid: null,
        isSidechain: false,
        message: { role: "user", content: "解释这段代码" }
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "s-recent",
        cwd: "/repo/demo",
        timestamp: iso(at),
        uuid: "a1",
        parentUuid: "u1",
        isSidechain: false,
        message: {
          id: "m1",
          role: "assistant",
          model: "claude-sonnet-4",
          content: [{ type: "text", text: "这是示例。" }],
          usage: { input_tokens: 100, output_tokens: 10 }
        }
      })
    ].join("\n") + "\n"
  );
}

/** 一份最小 Codex rollout：一条 token_usage_record（默认 1,000 input tokens）。 */
function codexJsonl(at: number, inputTokens = 1_000): string {
  const iso = new Date(at).toISOString();
  return [
    JSON.stringify({
      type: "session_meta",
      timestamp: iso,
      payload: { session_id: "codex-1", cwd: "/repo/codex" }
    }),
    JSON.stringify({
      type: "token_usage_record",
      timestamp: iso,
      payload: { usage: { input_tokens: inputTokens, output_tokens: 0 } }
    })
  ].join("\n");
}

type FakeFile = { content: string; mtimeMs: number };

type FakeOptions = {
  /** `~/.codex/sessions` 下的 rollout（扁平一层即可，扫描器也接受）。 */
  codexFiles?: Record<string, FakeFile>;
  /** 让某个 Codex 文件的读取失败（验证旁路来源不冒泡）。 */
  codexReadError?: Error;
};

function createBridges(files: Record<string, FakeFile> = {}, options: FakeOptions = {}) {
  const codexFiles = options.codexFiles ?? {};
  const written: Record<string, string> = {};
  const updateReadout = vi.fn(
    async (_readout: TrayReadout | null): Promise<void> => undefined
  );
  const setVisible = vi.fn(async (_visible: boolean): Promise<void> => undefined);

  const lookup = (path: string): FakeFile | undefined => files[path] ?? codexFiles[path];

  const bridges = {
    fs: {
      homeDir: vi.fn(async () => "/home/tester"),
      appDataDir: vi.fn(async () => "/app-data"),
      readDir: vi.fn(async (path: string) => {
        if (path === PROJECTS_ROOT) return [{ name: "-repo-demo", is_dir: true, is_file: false }];
        if (path === PROJECT_DIR) {
          return Object.keys(files).map((name) => ({
            name: name.split("/").pop() ?? name,
            is_dir: false,
            is_file: true
          }));
        }
        if (path === CODEX_ROOT) {
          return Object.keys(codexFiles).map((name) => ({
            name: name.split("/").pop() ?? name,
            is_dir: false,
            is_file: true
          }));
        }
        return [];
      }),
      readText: vi.fn(async (path: string) => {
        if (options.codexReadError && path in codexFiles) throw options.codexReadError;
        const file = lookup(path);
        if (file) return file.content;
        if (path in written) return written[path];
        throw new Error(`文件不存在 ${path}`);
      }),
      readHead: vi.fn(async () => ""),
      stat: vi.fn(async (path: string) => {
        const file = lookup(path);
        if (!file) throw new Error(`文件不存在 ${path}`);
        return { is_file: true, size: file.content.length, mtime_ms: file.mtimeMs };
      }),
      writeText: vi.fn(async (path: string, contents: string) => {
        written[path] = contents;
      })
    },
    events: { onSessionImport: vi.fn(async () => () => undefined) },
    tray: { updateReadout, setVisible }
  } as unknown as Bridges;

  return { bridges, updateReadout, setVisible, codexFiles };
}

function wrapperFor(bridges: Bridges) {
  return ({ children }: { children: ReactNode }) => (
    <BridgesProvider bridges={bridges}>{children}</BridgesProvider>
  );
}

beforeEach(() => {
  localStorage.clear();
  sharedSessionParseCache.clear();
  // 计划存储是模块级的：每个用例都从「没有预算」起步。
  setPlan({ id: "none", limitTokens: null, weeklyLimitTokens: null });
  setAlertThreshold(80);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useTrayReadout", () => {
  it("按 mtime 收窄：近期会话解析出读数，过期会话连读都不读", async () => {
    const { bridges, updateReadout } = createBridges({
      [RECENT_PATH]: { content: sessionJsonl(NOW - 60_000), mtimeMs: NOW },
      [OLD_PATH]: { content: sessionJsonl(NOW - 30 * 86_400_000), mtimeMs: NOW - 30 * 86_400_000 }
    });

    renderHook(() => useTrayReadout(), { wrapper: wrapperFor(bridges) });

    await waitFor(() => expect(updateReadout).toHaveBeenCalledTimes(1));
    const readout = updateReadout.mock.calls[0][0] as TrayReadout;
    expect(readout.weekly.usedTokens).toBe(110);
    expect(readout.weekly.days).toBe(7);
    // 没设预算 → 不造 0 百分比。
    expect(readout.weekly.percent).toBeNull();
    expect(readout.block?.usedTokens).toBe(110);
    expect(readout.block?.percent).toBeNull();

    // 收窄生效：过期会话的文件内容一个字节都没读过。
    expect(bridges.fs.readText).not.toHaveBeenCalledWith(OLD_PATH);
    expect(bridges.fs.readText).toHaveBeenCalledWith(RECENT_PATH);
    // 挂载时把开关的当前值（默认开）推给 Rust。
    expect(bridges.tray?.setVisible).toHaveBeenCalledWith(true);
  });

  it("推送的读数携带设置里的越线阈值", async () => {
    setAlertThreshold(90);
    const { bridges, updateReadout } = createBridges({
      [RECENT_PATH]: { content: sessionJsonl(NOW - 60_000), mtimeMs: NOW }
    });

    renderHook(() => useTrayReadout(), { wrapper: wrapperFor(bridges) });

    await waitFor(() => expect(updateReadout).toHaveBeenCalledTimes(1));
    const readout = updateReadout.mock.calls[0][0] as TrayReadout;
    expect(readout.alertThreshold).toBe(90);
  });

  it("每 60 秒重推一次；卸载后定时器不再触发（不泄漏）", async () => {
    vi.useFakeTimers();
    const { bridges, updateReadout } = createBridges({
      [RECENT_PATH]: { content: sessionJsonl(NOW - 60_000), mtimeMs: NOW }
    });

    const { unmount } = renderHook(() => useTrayReadout(), { wrapper: wrapperFor(bridges) });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(updateReadout).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(TRAY_TICK_MS);
    });
    expect(updateReadout).toHaveBeenCalledTimes(2);

    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TRAY_TICK_MS * 3);
    });
    expect(updateReadout).toHaveBeenCalledTimes(2);
  });

  it("开关：挂载推当前值，关掉推 false 并停止计算，重新打开立刻重算", async () => {
    vi.useFakeTimers();
    const { bridges, updateReadout, setVisible } = createBridges({
      [RECENT_PATH]: { content: sessionJsonl(NOW - 60_000), mtimeMs: NOW }
    });

    const { unmount } = renderHook(() => useTrayReadout(), { wrapper: wrapperFor(bridges) });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(setVisible).toHaveBeenCalledWith(true);
    expect(updateReadout).toHaveBeenCalledTimes(1);

    act(() => setTrayEnabled(false));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(setVisible).toHaveBeenLastCalledWith(false);
    expect(localStorage.getItem(TRAY_ENABLED_KEY)).toBe("false");

    // 关掉之后连扫描都不做——不显示就不继续付常驻读数的账。
    updateReadout.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TRAY_TICK_MS * 2);
    });
    expect(updateReadout).not.toHaveBeenCalled();

    act(() => setTrayEnabled(true));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(setVisible).toHaveBeenLastCalledWith(true);
    expect(updateReadout).toHaveBeenCalledTimes(1);

    unmount();
  });

  it("推送失败被吞掉，并且只记一次日志", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { bridges, updateReadout } = createBridges({
      [RECENT_PATH]: { content: sessionJsonl(NOW - 60_000), mtimeMs: NOW }
    });
    updateReadout.mockRejectedValue(new Error("托盘不可用"));

    const { unmount } = renderHook(() => useTrayReadout(), { wrapper: wrapperFor(bridges) });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TRAY_TICK_MS);
    });

    expect(updateReadout).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);

    unmount();
    warn.mockRestore();
  });

  // --- Issue #478：读数来源 ---

  it("默认 Claude：不列 ~/.codex，也不读其中的文件", async () => {
    const { bridges, updateReadout } = createBridges(
      { [RECENT_PATH]: { content: sessionJsonl(NOW - 60_000), mtimeMs: NOW } },
      { codexFiles: { [CODEX_PATH]: { content: codexJsonl(NOW - 60_000), mtimeMs: NOW } } }
    );

    renderHook(() => useTrayReadout(), { wrapper: wrapperFor(bridges) });

    await waitFor(() => expect(updateReadout).toHaveBeenCalledTimes(1));
    const readout = updateReadout.mock.calls[0][0] as TrayReadout;
    expect(readout.source).toBe("claude");
    expect(readout.codex).toBeUndefined();
    expect(readout.weekly.usedTokens).toBe(110);
    expect(bridges.fs.readDir).not.toHaveBeenCalledWith(CODEX_ROOT);
    expect(bridges.fs.readText).not.toHaveBeenCalledWith(CODEX_PATH);
  });

  it("Codex 模式：只报 Codex，不列 Claude 项目目录", async () => {
    setTraySource("codex");
    const { bridges, updateReadout } = createBridges(
      { [RECENT_PATH]: { content: sessionJsonl(NOW - 60_000), mtimeMs: NOW } },
      {
        codexFiles: {
          [CODEX_PATH]: { content: codexJsonl(NOW - 60_000, 7_000), mtimeMs: NOW }
        }
      }
    );

    renderHook(() => useTrayReadout(), { wrapper: wrapperFor(bridges) });

    await waitFor(() => expect(updateReadout).toHaveBeenCalledTimes(1));
    const readout = updateReadout.mock.calls[0][0] as TrayReadout;
    expect(readout.source).toBe("codex");
    expect(readout.codex).toEqual({ blockTokens: 7_000, weeklyTokens: 7_000 });
    expect(readout.block).toBeNull();
    expect(readout.weekly.usedTokens).toBe(0);
    // Claude 侧连列目录都不做——不显示就不该继续付扫描的账。
    expect(bridges.fs.readDir).not.toHaveBeenCalledWith(PROJECTS_ROOT);
    expect(bridges.fs.readText).not.toHaveBeenCalledWith(RECENT_PATH);
    expect(localStorage.getItem(TRAY_SOURCE_KEY)).toBe("codex");
  });

  it("合计模式：两个来源都算，combined 是同一滚动窗口之和", async () => {
    setTraySource("both");
    const { bridges, updateReadout } = createBridges(
      { [RECENT_PATH]: { content: sessionJsonl(NOW - 60_000), mtimeMs: NOW } },
      {
        codexFiles: {
          [CODEX_PATH]: { content: codexJsonl(NOW - 60_000, 7_000), mtimeMs: NOW }
        }
      }
    );

    renderHook(() => useTrayReadout(), { wrapper: wrapperFor(bridges) });

    await waitFor(() => expect(updateReadout).toHaveBeenCalledTimes(1));
    const readout = updateReadout.mock.calls[0][0] as TrayReadout;
    expect(readout.source).toBe("both");
    expect(readout.weekly.usedTokens).toBe(110);
    expect(readout.codex).toEqual({ blockTokens: 7_000, weeklyTokens: 7_000 });
    expect(readout.combined).toEqual({
      blockTokens: 7_110,
      weeklyTokens: 7_110
    });
  });

  it("Codex 读取失败静默跳过：Claude 读数照常推送，不打印旁路错误", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    setTraySource("both");
    const { bridges, updateReadout } = createBridges(
      { [RECENT_PATH]: { content: sessionJsonl(NOW - 60_000), mtimeMs: NOW } },
      {
        codexFiles: {
          [CODEX_PATH]: { content: codexJsonl(NOW - 60_000), mtimeMs: NOW }
        },
        codexReadError: new Error("Codex 文件被占用")
      }
    );

    const { unmount } = renderHook(() => useTrayReadout(), { wrapper: wrapperFor(bridges) });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(updateReadout).toHaveBeenCalledTimes(1);
    const readout = updateReadout.mock.calls[0][0] as TrayReadout;
    expect(readout.weekly.usedTokens).toBe(110);
    expect(readout.codex).toEqual({ blockTokens: 0, weeklyTokens: 0 });
    // 旁路失败不是「托盘推送失败」：不进错误日志，也不影响下一次跳。
    expect(warn).not.toHaveBeenCalled();

    unmount();
    warn.mockRestore();
  });

  it("每跳只读 mtime/size 变过的 Codex 文件：第二次跳命中解析缓存", async () => {
    vi.useFakeTimers();
    setTraySource("codex");
    const { bridges, updateReadout, codexFiles } = createBridges(
      {},
      {
        codexFiles: {
          [CODEX_PATH]: { content: codexJsonl(NOW - 60_000, 7_000), mtimeMs: NOW }
        }
      }
    );

    const { unmount } = renderHook(() => useTrayReadout(), { wrapper: wrapperFor(bridges) });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(updateReadout).toHaveBeenCalledTimes(1);
    const reads = (bridges.fs.readText as ReturnType<typeof vi.fn>).mock.calls.filter(
      (call) => call[0] === CODEX_PATH
    );
    expect(reads).toHaveLength(1);

    // 内容与 mtime 都没变：第二跳只 stat，不再读文件。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TRAY_TICK_MS);
    });
    expect(updateReadout).toHaveBeenCalledTimes(2);
    expect(
      (bridges.fs.readText as ReturnType<typeof vi.fn>).mock.calls.filter(
        (call) => call[0] === CODEX_PATH
      )
    ).toHaveLength(1);

    // 改了 mtime：只有这一个文件重读一次。
    codexFiles[CODEX_PATH].mtimeMs = NOW + 1;
    codexFiles[CODEX_PATH].content = codexJsonl(NOW - 30_000, 9_000);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TRAY_TICK_MS);
    });
    expect(updateReadout).toHaveBeenCalledTimes(3);
    expect(
      (bridges.fs.readText as ReturnType<typeof vi.fn>).mock.calls.filter(
        (call) => call[0] === CODEX_PATH
      )
    ).toHaveLength(2);
    const latest = updateReadout.mock.calls.at(-1)?.[0] as TrayReadout;
    expect(latest.codex).toEqual({ blockTokens: 9_000, weeklyTokens: 9_000 });

    unmount();
  });
});
