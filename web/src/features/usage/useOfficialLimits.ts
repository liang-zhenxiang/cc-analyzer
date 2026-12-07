import { useEffect, useState } from "react";
import { useBridges } from "../../api/bridges";
import { isDemoMode } from "../../demo/demoMode";
import {
  freshnessOf,
  officialLimitsPath,
  parseOfficialSnapshot,
  type OfficialFreshness,
  type OfficialSnapshot
} from "./officialLimits";

/**
 * 读 app data 目录里的官方限额快照（Issue #432 第二步）。
 *
 * 快照由 Claude Code 调用 `cc-analyzer statusline` 时写入，GUI 只是读者。
 * 这里不新增任何 Tauri 命令：`appDataDir` 与 `readText` 都是既有桥。
 *
 * **刷新时机**：默认只在挂载时读一次，以及窗口从隐藏回到可见时重读。理由：
 * - 真实写入发生在 Claude Code 每次更新状态行时，本应用不掌握那个时刻；
 * - 用户切回窗口正是最可能已经发生新捕获的时刻，一次重读就能拿到；
 * - 无条件轮询会让一个**静态文件**在整段使用期间持续产生磁盘 I/O，且大多数
 *   轮询拿到的都是同一份字节——收益远不抵成本。
 *
 * `pollIntervalMs` 是给应用级提醒 watcher 的**显式选择**：官方层要能在用户
 * 一直停在别的页面时发现新读数，60 秒读一次小 JSON 与托盘 tick 同级。
 * 不传时行为与从前逐字相同（只在挂载 / 可见性变化时读）。
 *
 * 演示模式不碰真实磁盘：直接给 `absent`，与其余数据来源保持同一条纪律。
 */

export type OfficialLimitsState =
  | { status: "loading" }
  | { status: "absent" }
  | { status: "error" }
  | { status: "ok"; snapshot: OfficialSnapshot; freshness: OfficialFreshness };

/**
 * 「文件不存在」的判定与归档索引同口径；额外认中文「不存在」——宿主或测试
 * 桥可能把 ENOENT 翻成中文，那仍是首次运行的正常状态，不该落到 error。
 */
const MISSING_FILE = /no such file|not found|os error 2|cannot find|不存在/i;

export type OfficialLimitsOptions = {
  /** 主动重读间隔（毫秒）；缺省不轮询。应用级提醒 watcher 传 60 秒。 */
  pollIntervalMs?: number;
};

export function useOfficialLimits(
  options: OfficialLimitsOptions = {}
): OfficialLimitsState {
  const bridges = useBridges();
  const pollIntervalMs = options.pollIntervalMs;
  const [state, setState] = useState<OfficialLimitsState>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;

    const read = async (): Promise<void> => {
      if (isDemoMode()) {
        if (!cancelled) setState({ status: "absent" });
        return;
      }

      try {
        const dir = await bridges.fs.appDataDir();
        const text = await bridges.fs.readText(officialLimitsPath(dir));
        let raw: unknown;
        try {
          raw = JSON.parse(text);
        } catch {
          if (!cancelled) setState({ status: "error" });
          return;
        }
        const snapshot = parseOfficialSnapshot(raw);
        if (cancelled) return;
        setState(
          snapshot === null
            ? { status: "error" }
            : {
                status: "ok",
                snapshot,
                // 快照里的新鲜度是「读到这一刻」的判断；正在渲染的卡会用页面
                // 的 `now` 重算一次，让读数随分钟变化，设置面板则直接用它。
                freshness: freshnessOf(snapshot, Date.now())
              }
        );
      } catch (cause) {
        if (cancelled) return;
        setState(
          MISSING_FILE.test(String(cause)) ? { status: "absent" } : { status: "error" }
        );
      }
    };

    void read();

    const onVisibilityChange = (): void => {
      if (document.visibilityState === "visible") void read();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    const timer =
      pollIntervalMs !== undefined && Number.isFinite(pollIntervalMs) && pollIntervalMs > 0
        ? window.setInterval(() => void read(), pollIntervalMs)
        : null;

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (timer !== null) window.clearInterval(timer);
    };
  }, [bridges, pollIntervalMs]);

  return state;
}
