import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgesProvider } from "../../api/bridges";
import type { Bridges } from "../../api/types";
import { DEMO_STORAGE_KEY } from "../../demo/demoMode";
import { useOfficialLimits } from "./useOfficialLimits";

const APP_DATA = "/app-data";
const PATH = `${APP_DATA}/rate-limits.json`;

function snapshotText(fiveHour = 42): string {
  return JSON.stringify({
    captured_at: Date.now() - 60_000,
    cc_version: "2.1.310",
    session_id: "sess-1",
    rate_limits: {
      five_hour: { used_percentage: fiveHour, resets_at: Math.floor(Date.now() / 1000) + 3_600 },
      seven_day: { used_percentage: 31.5, resets_at: Math.floor(Date.now() / 1000) + 86_400 }
    }
  });
}

function createBridges(initial: string | Error) {
  let contents = initial;
  const readText = vi.fn(async () => {
    if (contents instanceof Error) throw contents;
    return contents;
  });
  const bridges = {
    fs: {
      appDataDir: vi.fn(async () => APP_DATA),
      readText
    }
  } as unknown as Bridges;
  return {
    bridges,
    readText,
    setContents(next: string | Error) {
      contents = next;
    }
  };
}

function wrapperOf(bridges: Bridges) {
  return ({ children }: { children: ReactNode }) => (
    <BridgesProvider bridges={bridges}>{children}</BridgesProvider>
  );
}

afterEach(() => {
  window.localStorage.clear();
});

describe("useOfficialLimits", () => {
  it("读到快照 → ok，并带上读取那一刻的新鲜度", async () => {
    const { bridges } = createBridges(snapshotText());
    const { result } = renderHook(() => useOfficialLimits(), {
      wrapper: wrapperOf(bridges)
    });

    await waitFor(() => expect(result.current.status).toBe("ok"));
    if (result.current.status !== "ok") return;
    expect(result.current.snapshot.rateLimits?.fiveHour?.usedPercentage).toBe(42);
    expect(result.current.freshness.status).toBe("fresh");
    expect(bridges.fs.readText).toHaveBeenCalledWith(PATH);
  });

  it("文件不存在 → absent（首次运行的正常状态）", async () => {
    const { bridges } = createBridges(
      new Error(`No such file or directory (os error 2): ${PATH}`)
    );
    const { result } = renderHook(() => useOfficialLimits(), {
      wrapper: wrapperOf(bridges)
    });

    await waitFor(() => expect(result.current.status).toBe("absent"));
  });

  it("中文「不存在」也按 absent 处理", async () => {
    const { bridges } = createBridges(new Error(`文件不存在 ${PATH}`));
    const { result } = renderHook(() => useOfficialLimits(), {
      wrapper: wrapperOf(bridges)
    });

    await waitFor(() => expect(result.current.status).toBe("absent"));
  });

  it("权限等其它读取错误 → error，不崩也不弹", async () => {
    const { bridges } = createBridges(new Error("EACCES: permission denied"));
    const { result } = renderHook(() => useOfficialLimits(), {
      wrapper: wrapperOf(bridges)
    });

    await waitFor(() => expect(result.current.status).toBe("error"));
  });

  it("坏 JSON / 形状不对 → error", async () => {
    const { bridges } = createBridges("{not json");
    const { result } = renderHook(() => useOfficialLimits(), {
      wrapper: wrapperOf(bridges)
    });
    await waitFor(() => expect(result.current.status).toBe("error"));
  });

  it("演示模式不读真实路径，直接 absent", async () => {
    window.localStorage.setItem(DEMO_STORAGE_KEY, "on");
    const { bridges } = createBridges(snapshotText());
    const { result } = renderHook(() => useOfficialLimits(), {
      wrapper: wrapperOf(bridges)
    });

    await waitFor(() => expect(result.current.status).toBe("absent"));
    expect(bridges.fs.readText).not.toHaveBeenCalled();
    expect(bridges.fs.appDataDir).not.toHaveBeenCalled();
  });

  it("窗口回到可见时重读一次（不轮询）", async () => {
    const { bridges, readText, setContents } = createBridges(snapshotText(42));
    const { result } = renderHook(() => useOfficialLimits(), {
      wrapper: wrapperOf(bridges)
    });
    await waitFor(() => expect(result.current.status).toBe("ok"));
    expect(readText).toHaveBeenCalledTimes(1);

    setContents(snapshotText(55));
    document.dispatchEvent(new Event("visibilitychange"));

    await waitFor(() => {
      expect(result.current.status).toBe("ok");
      if (result.current.status !== "ok") throw new Error("仍在 loading");
      expect(result.current.snapshot.rateLimits?.fiveHour?.usedPercentage).toBe(55);
    });
    expect(readText).toHaveBeenCalledTimes(2);
  });
});
