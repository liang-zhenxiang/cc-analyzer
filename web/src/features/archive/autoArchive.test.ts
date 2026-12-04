import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridges } from "../../api/types";
import type { SessionMeta } from "../sessions/metadataCache";
import { enable, getArchiveTask, resetArchiveTask } from "./archiveTask";
import {
  ARCHIVE_INTERVAL_STORAGE_KEY,
  DAY_MS,
  WEEK_MS,
  checkAutoArchive,
  intervalDurationMs,
  isArchiveDue,
  loadArchiveInterval,
  parseArchiveInterval,
  resetAutoArchiveCheckForTest,
  storeArchiveInterval
} from "./autoArchive";

const APP_DATA = "/app-data";
const INDEX_PATH = `${APP_DATA}/archive/archive-index.json`;
const A = "/home/me/.claude/projects/-repo-demo/a.jsonl";

/** 归档要用的最小 fs 面：写过的文件读得到，没写过的按「不存在」抛错。 */
function createBridges(files: Record<string, string> = {}) {
  const written: Record<string, string> = {};
  const writeText = vi.fn(async (path: string, contents: string) => {
    written[path] = contents;
  });
  const readText = vi.fn(async (path: string) => {
    if (path in written) return written[path];
    if (path in files) return files[path];
    throw new Error(`no such file or directory: ${path}`);
  });
  const bridges = {
    fs: {
      appDataDir: vi.fn(async () => APP_DATA),
      readText,
      writeText
    }
  } as unknown as Bridges;
  return { bridges, written, writeText, readText };
}

function session(path: string): SessionMeta {
  return {
    path,
    projectLabel: "-repo-demo",
    mtimeMs: 1_700_000_000_000,
    sizeBytes: 128,
    hasRecords: true
  };
}

/** 一份「上次归档发生在 archivedAt」的索引。 */
function indexWith(archivedAt: number, sourcePath = "/old/session.jsonl"): string {
  return JSON.stringify({
    version: 1,
    entries: {
      [sourcePath]: {
        sourcePath,
        archivePath: `${APP_DATA}/archive/-old/session.jsonl`,
        projectLabel: "-old",
        sessionId: "old-session",
        sizeBytes: 10,
        mtimeMs: 1_600_000_000_000,
        archivedAt
      }
    }
  });
}

const NOW = 1_800_000_000_000;

beforeEach(() => {
  localStorage.clear();
  resetArchiveTask();
  resetAutoArchiveCheckForTest();
});

describe("the persisted interval", () => {
  it("defaults to off and only accepts the two known intervals", () => {
    expect(parseArchiveInterval(null)).toBe("off");
    expect(parseArchiveInterval("off")).toBe("off");
    expect(parseArchiveInterval("daily")).toBe("daily");
    expect(parseArchiveInterval("weekly")).toBe("weekly");
    // 未知 / 大小写不符 / 被手改过的值一律回落关闭。
    expect(parseArchiveInterval("banana")).toBe("off");
    expect(parseArchiveInterval("DAILY")).toBe("off");
    expect(parseArchiveInterval("")).toBe("off");
  });

  it("tolerates unreadable storage and falls back to off", () => {
    expect(loadArchiveInterval({ getItem: () => null })).toBe("off");
    expect(loadArchiveInterval({ getItem: () => "weekly" })).toBe("weekly");
    expect(
      loadArchiveInterval({
        getItem: () => {
          throw new Error("blocked");
        }
      })
    ).toBe("off");
  });

  it("writes the selection under its own key", () => {
    storeArchiveInterval("weekly");

    expect(localStorage.getItem(ARCHIVE_INTERVAL_STORAGE_KEY)).toBe("weekly");
    expect(loadArchiveInterval()).toBe("weekly");
  });

  it("maps each interval to its duration, with off having none", () => {
    expect(intervalDurationMs("off")).toBeNull();
    expect(intervalDurationMs("daily")).toBe(DAY_MS);
    expect(intervalDurationMs("weekly")).toBe(WEEK_MS);
  });
});

describe("isArchiveDue", () => {
  it("never runs while the interval is off", () => {
    expect(isArchiveDue("off", null, NOW)).toBe(false);
    expect(isArchiveDue("off", NOW - WEEK_MS * 10, NOW)).toBe(false);
  });

  it("runs on the first ever archive", () => {
    expect(isArchiveDue("daily", null, NOW)).toBe(true);
    expect(isArchiveDue("weekly", null, NOW)).toBe(true);
  });

  it("treats exactly the interval as due — one millisecond short is not", () => {
    expect(isArchiveDue("daily", NOW - DAY_MS, NOW)).toBe(true);
    expect(isArchiveDue("daily", NOW - DAY_MS + 1, NOW)).toBe(false);
    expect(isArchiveDue("weekly", NOW - WEEK_MS, NOW)).toBe(true);
    expect(isArchiveDue("weekly", NOW - WEEK_MS + 1, NOW)).toBe(false);
    // 六天不到一周：不能按「跨了日历日」提前跑。
    expect(isArchiveDue("weekly", NOW - 6 * DAY_MS, NOW)).toBe(false);
  });

  it("does not mistake an epoch-zero archivedAt for never archived", () => {
    expect(isArchiveDue("daily", 0, DAY_MS)).toBe(true);
    expect(isArchiveDue("daily", 0, DAY_MS - 1)).toBe(false);
  });

  it("stays put when the clock moved backwards", () => {
    expect(isArchiveDue("daily", NOW + DAY_MS, NOW)).toBe(false);
  });
});

describe("checkAutoArchive", () => {
  it("does nothing while the master switch is off", async () => {
    const { bridges, writeText, readText } = createBridges({ [INDEX_PATH]: indexWith(NOW - WEEK_MS) });
    storeArchiveInterval("daily");

    const ran = await checkAutoArchive(bridges, { now: NOW, sessions: [session(A)] });

    expect(ran).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
    // 总开关关着时连索引都不读：自动归档不该在用户没同意时碰盘。
    expect(readText).not.toHaveBeenCalled();
  });

  it("does nothing when the interval is off, even if never archived", async () => {
    const { bridges, writeText } = createBridges();
    enable();

    const ran = await checkAutoArchive(bridges, { now: NOW, sessions: [session(A)] });

    expect(ran).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("runs when there has never been an archive", async () => {
    const { bridges } = createBridges({ [A]: "A" });
    enable();
    storeArchiveInterval("daily");

    const ran = await checkAutoArchive(bridges, { now: NOW, sessions: [session(A)] });

    expect(ran).toBe(true);
    const state = getArchiveTask();
    expect(state.status).toBe("done");
    expect(state.lastRun).toEqual({ copied: 1, skipped: 0, failures: [] });
    expect(state.footprint.count).toBe(1);
  });

  it("runs on the exact boundary and skips one millisecond short", async () => {
    const due = createBridges({ [A]: "A", [INDEX_PATH]: indexWith(NOW - DAY_MS) });
    enable();
    storeArchiveInterval("daily");
    expect(await checkAutoArchive(due.bridges, { now: NOW, sessions: [session(A)] })).toBe(true);

    // 新一轮启动（重置闩与状态），上次归档差 1ms 没到期。
    resetArchiveTask();
    resetAutoArchiveCheckForTest();
    enable();
    storeArchiveInterval("daily");
    const notDue = createBridges({ [A]: "A", [INDEX_PATH]: indexWith(NOW - DAY_MS + 1) });
    expect(await checkAutoArchive(notDue.bridges, { now: NOW, sessions: [session(A)] })).toBe(
      false
    );
    expect(notDue.writeText).not.toHaveBeenCalled();
  });

  it("checks only once per launch", async () => {
    const { bridges, writeText } = createBridges({
      [A]: "A",
      [INDEX_PATH]: indexWith(NOW - WEEK_MS)
    });
    enable();
    storeArchiveInterval("daily");

    expect(await checkAutoArchive(bridges, { now: NOW, sessions: [session(A)] })).toBe(true);
    expect(await checkAutoArchive(bridges, { now: NOW, sessions: [session(A)] })).toBe(false);

    // 一次运行 = 一次副本 + 一次索引写入；第二次检查没有叠加。
    expect(writeText).toHaveBeenCalledTimes(2);
  });

  it("surfaces a failed copy as an error instead of swallowing it", async () => {
    const { bridges } = createBridges({ [A]: "A" });
    vi.mocked(bridges.fs.writeText).mockRejectedValue(new Error("no space left on device"));
    enable();
    storeArchiveInterval("daily");

    expect(await checkAutoArchive(bridges, { now: NOW, sessions: [session(A)] })).toBe(true);

    const state = getArchiveTask();
    expect(state.status).toBe("error");
    expect(state.error).toContain("no space left on device");
    expect(state.lastRun?.failures).toHaveLength(1);
  });

  it("swallows a bridge failure instead of rejecting", async () => {
    const { bridges, writeText } = createBridges({ [A]: "A" });
    // appDataDir 在 readArchiveIndex 的 try 之外；这里模拟桥接整体失败。
    vi.mocked(bridges.fs.appDataDir).mockRejectedValue(new Error("bridge unavailable"));
    enable();
    storeArchiveInterval("daily");

    // 不 reject：调用方是 `void checkAutoArchive(...)`，漏出去就是未处理异常。
    await expect(
      checkAutoArchive(bridges, { now: NOW, sessions: [session(A)] })
    ).resolves.toBe(false);
    expect(writeText).not.toHaveBeenCalled();
    // 失败发生在归档开始之前：状态仍是 idle，面板下次打开时会 refreshStatus 报出来。
    expect(getArchiveTask().status).toBe("idle");
  });
});
