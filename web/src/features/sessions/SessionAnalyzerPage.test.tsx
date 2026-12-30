import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SessionAnalyzerPage } from "./SessionAnalyzerPage";
import { resetSessionNotesForTest } from "./sessionNotes";
import {
  SESSION_BOOKMARKS_STORAGE_KEY,
  __setSessionBookmarksForTest,
  getSessionBookmarkList,
  resetSessionBookmarksForTest
} from "./sessionBookmarks";
import { RECENT_SESSIONS_STORAGE_KEY } from "./recentSessions";
import { enable, resetArchiveTask, runNow } from "../archive/archiveTask";
import { BridgesProvider } from "../../api/bridges";
import { NotificationProvider } from "../../app/NotificationProvider";
import type { Bridges } from "../../api/types";

import tokenFixture from "../../../tests/fixtures/session-token-usage.jsonl?raw";
import compactFixture from "../../../tests/fixtures/compact-session.jsonl?raw";

function createBridges(): Bridges {
  return {
    fs: {
      homeDir: vi.fn(async () => "/home/tester"),
      appDataDir: vi.fn(async () => "/app-data"),
      readDir: vi.fn(async (path: string) =>
        path.endsWith("projects")
          ? [{ name: "project-a", is_dir: true, is_file: false }]
          : [{ name: "session.jsonl", is_dir: false, is_file: true }]
      ),
      stat: vi.fn(async () => ({ is_file: true, size: 10, mtime_ms: 42 })),
      readHead: vi.fn(async () => JSON.stringify({ sessionId: "session-1", cwd: "/repo" })),
      readText: vi.fn(async () => JSON.stringify({
        type: "user",
        sessionId: "session-1",
        timestamp: "2026-01-02T03:04:05.000Z",
        message: { content: "hello" }
      })),
      writeText: vi.fn(async () => undefined)
    },
    proc: {
      execText: vi.fn(async () => ({ ok: true, out: "--output-format stream-json" })),
      runLines: vi.fn(async () => ({ ok: true, stderr: "" })),
      spawnDetached: vi.fn(async () => undefined)
    },
    events: { onSessionImport: vi.fn(async () => () => undefined) },
    clipboard: { writeText: vi.fn(async () => undefined) },
    system: { openFolder: vi.fn(async () => undefined), openClaudeTerminal: vi.fn(async () => undefined) },
    dialog: {
      saveMarkdown: vi.fn(async () => "/tmp/report.md"),
      saveText: vi.fn(async () => "/tmp/export.out")
    }
  } as unknown as Bridges;
}

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function parentGraphJsonl(sessionId: string, prompt: string, childSessionPath: string) {
  return [
    JSON.stringify({
      type: "user",
      sessionId,
      timestamp: "1970-01-01T00:00:00.000Z",
      uuid: `${sessionId}-user`,
      message: { role: "user", content: prompt }
    }),
    JSON.stringify({
      type: "assistant",
      sessionId,
      timestamp: "1970-01-01T00:00:01.000Z",
      uuid: `${sessionId}-agent-use`,
      message: {
        id: `${sessionId}-message`,
        model: "claude",
        content: [{ type: "tool_use", id: `${sessionId}-agent`, name: "Agent", input: {} }]
      }
    }),
    JSON.stringify({
      type: "user",
      sessionId,
      timestamp: "1970-01-01T00:00:02.000Z",
      uuid: `${sessionId}-agent-result`,
      childSessionPath,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: `${sessionId}-agent`, content: "done" }]
      }
    })
  ].join("\n");
}

test("renders empty state before a session is selected", async () => {
  render(
    <BridgesProvider bridges={createBridges()}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  expect(screen.getByText("选择一个会话开始分析")).toBeInTheDocument();
  await waitFor(() => expect(screen.getAllByText(/project-a/).length).toBeGreaterThan(0));
});

test("opens a session, filters records, and shows details", async () => {
  const user = userEvent.setup();
  render(
    <BridgesProvider bridges={createBridges()}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  expect(await screen.findByRole("application", { name: "时间轨道" })).toBeInTheDocument();
  expect(screen.getByRole("region", { name: "记录筛选" })).toBeInTheDocument();
  expect(screen.getByText(/hello/)).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "展开" }));
  // 展开后记录内容面板也会出现同样的文本，点操作列选中该行。
  await user.click(screen.getByText("提问"));
  expect(await screen.findByRole("complementary", { name: "记录详情" })).toBeInTheDocument();
});

test("ignores a stale session read after rapid switching", async () => {
  const resolvers = new Map<string, (value: string) => void>();
  const bridges = createBridges();
  bridges.fs.readDir = vi.fn(async (path: string) => {
    if (path.endsWith("projects")) {
      return [
        { name: "project-a", is_dir: true, is_file: false },
        { name: "project-b", is_dir: true, is_file: false }
      ];
    }
    return [{ name: "session.jsonl", is_dir: false, is_file: true }];
  });
  bridges.fs.readText = vi.fn((path: string) => {
    if (path.endsWith("meta-cache-v6.json")) {
      return Promise.resolve(JSON.stringify({ version: 1, entries: {} }));
    }
    // 归档索引：首次运行不存在，真实桥接是抛错；这里照做，免得它被当成
    // 会话文件挂进 resolvers —— 那会让会话列表永远等不到内容。
    if (path.endsWith("archive-index.json")) {
      return Promise.reject(new Error(`no such file or directory: ${path}`));
    }
    return new Promise<string>((resolve) => resolvers.set(path, resolve));
  }) as Bridges["fs"]["readText"];

  const user = userEvent.setup();
  render(
    <BridgesProvider bridges={bridges}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  await user.click(await screen.findByRole("button", { name: /project-b/ }));
  const newResolver = resolvers.get("/home/tester/.claude/projects/project-b/session.jsonl");
  const oldResolver = resolvers.get("/home/tester/.claude/projects/project-a/session.jsonl");
  expect(newResolver).toBeDefined();
  expect(oldResolver).toBeDefined();

  await act(async () => {
    newResolver?.(JSON.stringify({
      type: "user",
      sessionId: "session-b",
      timestamp: "2026-01-02T03:04:05.000Z",
      message: { content: "second content" }
    }));
  });
  expect(await screen.findByText(/second content/)).toBeInTheDocument();

  await act(async () => {
    oldResolver?.(JSON.stringify({
      type: "user",
      sessionId: "session-a",
      timestamp: "2026-01-02T03:04:05.000Z",
      message: { content: "first content" }
    }));
  });
  expect(screen.queryByText(/first content/)).not.toBeInTheDocument();
  expect(screen.getByText(/second content/)).toBeInTheDocument();
});

test("shows graph warnings when a child session cannot be resolved", async () => {
  const parentText = parentGraphJsonl(
    "parent-session",
    "分析子 agent",
    "/home/tester/.claude/projects/project-a/session/subagents/agent-child.jsonl"
  );
  const bridges = createBridges();
  bridges.fs.readText = vi.fn(async (path: string) => {
    if (path.endsWith("meta-cache-v6.json")) {
      return JSON.stringify({ version: 1, entries: {} });
    }
    if (path.endsWith("session.jsonl")) return parentText;
    if (path.endsWith("archive-index.json")) throw new Error(`no such file: ${path}`);
    throw new Error("子会话不可读");
  }) as Bridges["fs"]["readText"];

  const user = userEvent.setup();
  render(
    <BridgesProvider bridges={bridges}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  expect(await screen.findByRole("status", { name: "会话图状态" })).toHaveTextContent("1 个警告");
});

test("ignores a stale graph resolution after rapid session switching", async () => {
  const mainAPath = "/home/tester/.claude/projects/project-a/session.jsonl";
  const mainBPath = "/home/tester/.claude/projects/project-b/session.jsonl";
  const childAPath = "/home/tester/.claude/projects/project-a/session/subagents/agent-child-a.jsonl";
  const childBPath = "/home/tester/.claude/projects/project-b/session/subagents/agent-child-b.jsonl";
  const parentA = parentGraphJsonl("session-a", "分析子 agent A", childAPath);
  const parentB = parentGraphJsonl("session-b", "分析子 agent B", childBPath);
  const childA = JSON.stringify({
    type: "assistant",
    sessionId: "child-a",
    timestamp: "1970-01-01T00:00:01.000Z",
    uuid: "child-a-record",
    isSidechain: true,
    message: {
      id: "child-a-message",
      model: "claude",
      content: [{ type: "text", text: "stale child A" }]
    }
  });
  const childB = JSON.stringify({
    type: "assistant",
    sessionId: "child-b",
    timestamp: "1970-01-01T00:00:01.000Z",
    uuid: "child-b-record",
    isSidechain: true,
    message: {
      id: "child-b-message",
      model: "claude",
      content: [{ type: "text", text: "fresh child B" }]
    }
  });

  const deferred = new Map<string, Deferred<string>>();
  const deferRead = (path: string) => {
    const pending = createDeferred<string>();
    deferred.set(path, pending);
    return pending.promise;
  };
  const bridges = createBridges();
  bridges.fs.readDir = vi.fn(async (path: string) =>
    path.endsWith("projects")
      ? [
          { name: "project-a", is_dir: true, is_file: false },
          { name: "project-b", is_dir: true, is_file: false }
        ]
      : path.endsWith("project-a") || path.endsWith("project-b")
        ? [{ name: "session.jsonl", is_dir: false, is_file: true }]
        : []
  );
  bridges.fs.readText = vi.fn((path: string) => {
    if (path.endsWith("meta-cache-v6.json")) {
      return Promise.resolve(JSON.stringify({ version: 1, entries: {} }));
    }
    if (path.endsWith("archive-index.json")) {
      return Promise.reject(new Error(`no such file or directory: ${path}`));
    }
    return deferRead(path);
  }) as Bridges["fs"]["readText"];

  const user = userEvent.setup();
  render(
    <BridgesProvider bridges={bridges}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  await act(async () => {
    deferred.get(mainAPath)?.resolve(parentA);
  });
  await screen.findByText(/分析子 agent A/);
  await user.click(await screen.findByRole("button", { name: /project-b/ }));
  await act(async () => {
    deferred.get(mainBPath)?.resolve(parentB);
  });
  await screen.findByText(/分析子 agent B/);
  await user.click(within(screen.getByRole("table")).getByText("Agent"));

  await act(async () => {
    deferred.get(childBPath)?.resolve(childB);
  });
  expect(await screen.findByRole("status", { name: "会话图状态" })).toHaveTextContent("会话图已加载");
  expect(await screen.findByText("fresh child B")).toBeInTheDocument();

  await act(async () => {
    deferred.get(childAPath)?.resolve(childA);
  });
  expect(screen.queryByText("stale child A")).not.toBeInTheDocument();
  expect(screen.getByText("fresh child B")).toBeInTheDocument();
});

test("loads child session records as a subagent", async () => {
  const parentText = parentGraphJsonl(
    "parent-session",
    "分析子 agent",
    "/home/tester/.claude/projects/project-a/session/subagents/agent-child.jsonl"
  );
  const childText = JSON.stringify({
    type: "assistant",
    timestamp: "2026-01-02T03:04:08.000Z",
    uuid: "sidechain-1",
    isSidechain: true,
    message: {
      id: "sidechain-message",
      model: "claude",
      content: [{ type: "text", text: "sidechain child" }]
    }
  });
  const bridges = createBridges();
  bridges.fs.readText = vi.fn(async (path: string) => {
    if (path.endsWith("meta-cache-v6.json")) {
      return JSON.stringify({ version: 1, entries: {} });
    }
    if (path.endsWith("session.jsonl")) return parentText;
    if (path.endsWith("child.jsonl")) return childText;
    throw new Error("不可读");
  }) as Bridges["fs"]["readText"];
  const user = userEvent.setup();
  render(
    <BridgesProvider bridges={bridges}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  expect(await screen.findByRole("status", { name: "会话图状态" })).toHaveTextContent("会话图已加载");

  await user.click(within(await screen.findByRole("table")).getByText("Agent"));
  expect(await screen.findByRole("region", { name: "子 agent 记录" })).toContainElement(
    await screen.findByText("sidechain child")
  );
});

test("hands the resolved session graph to report generation", async () => {
  const parentText = [
    parentGraphJsonl(
      "parent-session",
      "分析子 agent",
      "/home/tester/.claude/projects/project-a/session/subagents/agent-child.jsonl"
    ),
    JSON.stringify({
      type: "assistant",
      sessionId: "parent-session",
      timestamp: "1970-01-01T00:00:10.000Z",
      uuid: "parent-tail",
      message: {
        id: "parent-tail-message",
        model: "claude",
        content: [{ type: "text", text: "done" }]
      }
    })
  ].join("\n");
  const childText = [
    JSON.stringify({
      type: "user",
      sessionId: "child",
      timestamp: "1970-01-01T00:00:01.000Z",
      uuid: "child-user",
      message: { role: "user", content: "child prompt" }
    }),
    JSON.stringify({
      type: "assistant",
      sessionId: "child",
      timestamp: "1970-01-01T00:00:06.000Z",
      uuid: "child-done",
      message: {
        id: "child-message",
        model: "claude",
        content: [{ type: "text", text: "child done" }]
      }
    })
  ].join("\n");

  const bridges = createBridges();
  bridges.fs.readText = vi.fn(async (path: string) => {
    if (path.endsWith("meta-cache-v6.json")) {
      return JSON.stringify({ version: 1, entries: {} });
    }
    if (path.endsWith("session.jsonl")) return parentText;
    if (path.endsWith("child.jsonl")) return childText;
    throw new Error("不可读");
  }) as Bridges["fs"]["readText"];

  const user = userEvent.setup();
  render(
    <BridgesProvider bridges={bridges}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  await waitFor(() =>
    expect(screen.getByRole("status", { name: "会话图状态" })).toHaveTextContent("会话图已加载")
  );

  await user.click(screen.getByRole("button", { name: "生成整会话分析" }));

  await waitFor(() => expect(bridges.proc.runLines).toHaveBeenCalled());
  const stdinText = vi.mocked(bridges.proc.runLines).mock.calls[0]?.[2];
  // 委托记录本身只有 1s；5s 来自会话图解析出的子会话区间。
  expect(stdinText).toContain("- 子 agent: 5 秒");
});

function graphBridges(): Bridges {
  const parentText = [
    parentGraphJsonl(
      "parent-session",
      "分析子 agent",
      "/home/tester/.claude/projects/project-a/session/subagents/agent-child.jsonl"
    ),
    JSON.stringify({
      type: "assistant",
      sessionId: "parent-session",
      timestamp: "1970-01-01T00:00:10.000Z",
      uuid: "parent-tail",
      message: {
        id: "parent-tail-message",
        model: "claude",
        content: [{ type: "text", text: "done" }]
      }
    })
  ].join("\n");
  const childText = [
    JSON.stringify({
      type: "user",
      sessionId: "child",
      timestamp: "1970-01-01T00:00:01.000Z",
      uuid: "child-user",
      message: { role: "user", content: "child prompt" }
    }),
    JSON.stringify({
      type: "assistant",
      sessionId: "child",
      timestamp: "1970-01-01T00:00:06.000Z",
      uuid: "child-done",
      message: {
        id: "child-message",
        model: "claude",
        content: [{ type: "text", text: "child done" }]
      }
    })
  ].join("\n");

  const bridges = createBridges();
  bridges.fs.readText = vi.fn(async (path: string) => {
    if (path.endsWith("meta-cache-v6.json")) {
      return JSON.stringify({ version: 1, entries: {} });
    }
    if (path.endsWith("session.jsonl")) return parentText;
    if (path.endsWith("child.jsonl")) return childText;
    throw new Error("不可读");
  }) as Bridges["fs"]["readText"];
  return bridges;
}

test("switches between the log and tree views and remembers the choice", async () => {
  window.localStorage.clear();
  const user = userEvent.setup();
  render(
    <BridgesProvider bridges={createBridges()}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  expect(await screen.findByRole("table")).toBeInTheDocument();

  await user.click(screen.getByRole("tab", { name: "树视图" }));

  expect(await screen.findByRole("tree", { name: "耗时树" })).toBeInTheDocument();
  expect(screen.queryByRole("table")).not.toBeInTheDocument();
  expect(window.localStorage.getItem("cca-analyzer-view")).toBe("tree");

  await user.click(screen.getByRole("tab", { name: "日志视图" }));
  expect(await screen.findByRole("table")).toBeInTheDocument();
});

test("上下文标签页隐藏时间线与筛选，选择被持久化", async () => {
  window.localStorage.clear();
  const user = userEvent.setup();
  render(
    <BridgesProvider bridges={createBridges()}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  expect(await screen.findByRole("application", { name: "时间轨道" })).toBeInTheDocument();
  expect(screen.getByRole("region", { name: "记录筛选" })).toBeInTheDocument();

  await user.click(screen.getByRole("tab", { name: "上下文" }));

  // 该会话没有带用量的模型消息：上下文面板如实说明，事件面板不渲染。
  expect(await screen.findByText("没有可绘制的上下文数据")).toBeInTheDocument();
  expect(screen.queryByRole("region", { name: "压缩事件" })).not.toBeInTheDocument();
  // 取证口径不可漂移：时间线与筛选在这一个标签页里消失（design §2.1）。
  expect(screen.queryByRole("application", { name: "时间轨道" })).not.toBeInTheDocument();
  expect(screen.queryByRole("region", { name: "记录筛选" })).not.toBeInTheDocument();
  expect(window.localStorage.getItem("cca-analyzer-view")).toBe("context");

  await user.click(screen.getByRole("tab", { name: "日志视图" }));
  expect(await screen.findByRole("application", { name: "时间轨道" })).toBeInTheDocument();
});

test("改动标签页：空态如实，时间线与筛选隐藏，选择被持久化", async () => {
  window.localStorage.clear();
  const user = userEvent.setup();
  render(
    <BridgesProvider bridges={createBridges()}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  expect(await screen.findByRole("application", { name: "时间轨道" })).toBeInTheDocument();

  await user.click(screen.getByRole("tab", { name: "改动" }));

  // 默认桥接给的是纯问答会话：改动视图走空态（口径脚注照常在场）。
  expect(await screen.findByText("本会话没有接触任何文件")).toBeInTheDocument();
  expect(screen.getByText(/改动 = 成功的 Edit \/ Write \/ NotebookEdit/)).toBeInTheDocument();
  // 口径与 context 档同款理由：会话级全量清单，记录级筛选会让口径漂移。
  expect(screen.queryByRole("application", { name: "时间轨道" })).not.toBeInTheDocument();
  expect(screen.queryByRole("region", { name: "记录筛选" })).not.toBeInTheDocument();
  expect(window.localStorage.getItem("cca-analyzer-view")).toBe("changes");

  await user.click(screen.getByRole("tab", { name: "日志视图" }));
  expect(await screen.findByRole("application", { name: "时间轨道" })).toBeInTheDocument();
});

test("重放标签页隐藏时间线与筛选，选择被持久化", async () => {
  window.localStorage.clear();
  const user = userEvent.setup();
  render(
    <BridgesProvider bridges={createBridges()}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  expect(await screen.findByRole("application", { name: "时间轨道" })).toBeInTheDocument();

  await user.click(screen.getByRole("tab", { name: "重放" }));

  // 默认桥接只有一条用户记录：重放如实说明没有跨度可播，不伪造一帧。
  expect(await screen.findByText("只有 1 条记录，没有时间跨度可播放。")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "播放" })).toBeDisabled();
  // 与 context/changes/bleed 同款理由：会话级全量胶片，记录级筛选会让倍速读数失真。
  expect(screen.queryByRole("application", { name: "时间轨道" })).not.toBeInTheDocument();
  expect(screen.queryByRole("region", { name: "记录筛选" })).not.toBeInTheDocument();
  expect(window.localStorage.getItem("cca-analyzer-view")).toBe("replay");

  await user.click(screen.getByRole("tab", { name: "日志视图" }));
  expect(await screen.findByRole("application", { name: "时间轨道" })).toBeInTheDocument();
});

test("账单标签页隐藏时间线与筛选，选择被持久化", async () => {
  window.localStorage.clear();
  const user = userEvent.setup();
  const first = render(
    <BridgesProvider bridges={createBridges()}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  expect(await screen.findByRole("application", { name: "时间轨道" })).toBeInTheDocument();

  // 第 8 个标签，排在「时间轴」之后（Round EE 的 E3 插在重放与账单之间）。
  const viewBar = screen.getByRole("tablist", { name: "视图切换" });
  const tabs = within(viewBar).getAllByRole("tab");
  expect(tabs).toHaveLength(8);
  expect(tabs[6]).toHaveTextContent("时间轴");
  expect(tabs[7]).toHaveTextContent("账单");

  await user.click(screen.getByRole("tab", { name: "账单" }));

  // 默认桥接只有一条用户记录：没有带 usage 的助手记录，账单如实说没有可估的账。
  expect(await screen.findByText("本会话没有模型调用")).toBeInTheDocument();
  // 与 context/changes/bleed/replay 同款理由：账单只对整场会话求和，筛选会让金额漂移。
  expect(screen.queryByRole("application", { name: "时间轨道" })).not.toBeInTheDocument();
  expect(screen.queryByRole("region", { name: "记录筛选" })).not.toBeInTheDocument();
  expect(window.localStorage.getItem("cca-analyzer-view")).toBe("cost");

  // 「刷新」：卸载后重新挂载，视图从 localStorage 恢复到账单。
  first.unmount();
  render(
    <BridgesProvider bridges={createBridges()}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );
  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  expect(await screen.findByRole("tab", { name: "账单" })).toHaveAttribute(
    "aria-selected",
    "true"
  );
  expect(await screen.findByText("本会话没有模型调用")).toBeInTheDocument();

  await user.click(screen.getByRole("tab", { name: "日志视图" }));
  expect(await screen.findByRole("application", { name: "时间轨道" })).toBeInTheDocument();
});

test("时间轴标签页隐藏时间线与筛选，选择被持久化", async () => {
  window.localStorage.clear();
  const user = userEvent.setup();
  const first = render(
    <BridgesProvider bridges={createBridges()}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  expect(await screen.findByRole("application", { name: "时间轨道" })).toBeInTheDocument();

  await user.click(screen.getByRole("tab", { name: "时间轴" }));

  // 默认桥接只有一条用户记录：零跨度时轴整块退化为一行诚实文案。
  expect(
    await screen.findByText("这条会话只有 1 条记录，没有时间跨度可拖动")
  ).toBeInTheDocument();
  // 与 context/changes/bleed/replay/cost 同款理由：时间轴看的是整场会话的
  // 坐标，记录筛选会让「第 N 条记录」与日志视图里数出来的不是同一个数。
  expect(screen.queryByRole("application", { name: "时间轨道" })).not.toBeInTheDocument();
  expect(screen.queryByRole("region", { name: "记录筛选" })).not.toBeInTheDocument();
  expect(window.localStorage.getItem("cca-analyzer-view")).toBe("timeline");

  // 「刷新」：卸载后重新挂载，视图从 localStorage 恢复到时间轴。
  first.unmount();
  render(
    <BridgesProvider bridges={createBridges()}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );
  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  expect(await screen.findByRole("tab", { name: "时间轴" })).toHaveAttribute(
    "aria-selected",
    "true"
  );
});

test("enters a child session from the tree view", async () => {
  window.localStorage.clear();
  const user = userEvent.setup();
  render(
    <BridgesProvider bridges={graphBridges()}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  await waitFor(() =>
    expect(screen.getByRole("status", { name: "会话图状态" })).toHaveTextContent("2 个会话")
  );

  await user.click(screen.getByRole("tab", { name: "树视图" }));
  await user.click(await screen.findByRole("button", { name: "进入子会话" }));

  await waitFor(() =>
    expect(screen.getByRole("status", { name: "会话图状态" })).toHaveTextContent("1 个会话")
  );
});

test("scopes report generation to the analysed tree node", async () => {
  window.localStorage.clear();
  const user = userEvent.setup();
  const bridges = graphBridges();
  render(
    <BridgesProvider bridges={bridges}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  await waitFor(() =>
    expect(screen.getByRole("status", { name: "会话图状态" })).toHaveTextContent("会话图已加载")
  );

  await user.click(screen.getByRole("tab", { name: "树视图" }));
  await user.click(await screen.findByRole("button", { name: "用 claude 分析此子agent" }));

  await waitFor(() => expect(bridges.proc.runLines).toHaveBeenCalled());
  const stdinText = vi.mocked(bridges.proc.runLines).mock.calls[0]?.[2];
  expect(stdinText).toContain("# 角色");
  expect(stdinText).toContain("- 报告模式: 节点分析");
  // The agent node's action analyses the child session itself.
  expect(stdinText).toContain("- 会话 ID: child");
  expect(screen.getByRole("tab", { name: /节点分析/ })).toHaveAttribute("aria-selected", "true");
});

test("locates a log row in the tree view and back", async () => {
  window.localStorage.clear();
  const user = userEvent.setup();
  render(
    <BridgesProvider bridges={graphBridges()}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  await waitFor(() =>
    expect(screen.getByRole("status", { name: "会话图状态" })).toHaveTextContent("会话图已加载")
  );

  // 「在树视图定位」移入展开区顶部：先展开首行，再点展开区里的动作条。
  await user.click(screen.getAllByRole("button", { name: "展开" })[0]);
  await user.click(screen.getByRole("button", { name: "在树视图定位" }));
  expect(await screen.findByRole("tree", { name: "耗时树" })).toBeInTheDocument();

  await user.click(screen.getAllByRole("button", { name: "定位日志" })[0]);
  expect(await screen.findByRole("table")).toBeInTheDocument();
  expect(screen.queryByRole("tree", { name: "耗时树" })).not.toBeInTheDocument();
});

test("shows the session header and opens the session folder", async () => {
  window.localStorage.clear();
  const user = userEvent.setup();
  const bridges = createBridges();
  render(
    <BridgesProvider bridges={bridges}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));

  const header = await screen.findByRole("banner", { name: "会话信息" });
  expect(header).toHaveTextContent("总耗时");
  expect(header).toHaveTextContent("项目 /repo");

  await user.click(within(header).getByRole("button", { name: "打开位置" }));
  expect(bridges.system.openFolder).toHaveBeenCalledWith(
    "/home/tester/.claude/projects/project-a"
  );
});

test("exports the session from the header, then closes and confirms", async () => {
  window.localStorage.clear();
  const user = userEvent.setup();
  const bridges = createBridges();
  render(
    <BridgesProvider bridges={bridges}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  expect(await screen.findByRole("application", { name: "时间轨道" })).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "导出" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByRole("heading", { name: "导出会话报告" })).toBeInTheDocument();
  expect(within(dialog).getByText(/将导出 \d+ 条记录/)).toBeInTheDocument();

  await user.click(within(dialog).getByRole("button", { name: "保存…" }));

  await waitFor(() => expect(bridges.dialog.saveText).toHaveBeenCalledTimes(1));
  const [name, contents] = vi.mocked(bridges.dialog.saveText).mock.calls[0];
  expect(name).toMatch(/^cc-analyzer-[a-z0-9]{1,8}-filtered\.html$/);
  expect(name).not.toMatch(/[^A-Za-z0-9._-]/);
  expect(contents.startsWith("<!doctype html>")).toBe(true);

  // 保存成功后浮层关闭，反馈交给全局 toast（浮层开着时它会被遮罩压住）。
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(await screen.findByText(/已导出 HTML 报告/)).toBeInTheDocument();
});

test("folds the token panel behind the session header chip", async () => {
  window.localStorage.clear();
  const user = userEvent.setup();
  const bridges = createBridges();
  bridges.fs.readText = vi.fn(async (path: string) => {
    if (path.endsWith("meta-cache-v6.json")) return JSON.stringify({ version: 1, entries: {} });
    return path.endsWith(".jsonl") ? tokenFixture : "{}";
  }) as Bridges["fs"]["readText"];

  render(
    <BridgesProvider bridges={bridges}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  expect(await screen.findByRole("application", { name: "时间轨道" })).toBeInTheDocument();

  // 读数行（「会话读数」按钮）接管了原「Token 计数」chip 的展开职责。
  const chip = screen.getByRole("button", { name: "会话读数" });
  // 默认折叠：面板是会话级明细，不该挤占「时间线 + 筛选 + 视图」的主流程高度。
  expect(chip).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("region", { name: "Token 计数" })).not.toBeInTheDocument();

  await user.click(chip);
  const panel = screen.getByRole("region", { name: "Token 计数" });
  expect(chip).toHaveAttribute("aria-expanded", "true");
  expect(within(panel).getByText("缓存读取")).toBeInTheDocument();
  expect(within(panel).getByText("成本未知 · 未收录该模型定价")).toBeInTheDocument();

  await user.click(chip);
  expect(screen.queryByRole("region", { name: "Token 计数" })).not.toBeInTheDocument();
});

test("归档完成后自动刷新会话列表", async () => {
  window.localStorage.clear();
  resetArchiveTask();
  const bridges = createBridges();
  render(
    <BridgesProvider bridges={bridges}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  // 先等首屏扫描落地，再数 readDir 的调用次数作为「有没有重扫」的判据。
  await screen.findByRole("button", { name: /project-a/ });
  const before = vi.mocked(bridges.fs.readDir).mock.calls.length;

  enable(bridges);
  await runNow(bridges);

  // 归档完成 → 列表必须自己重扫一次（否则用户点完「立即归档」看不到任何变化）。
  await waitFor(() =>
    expect(vi.mocked(bridges.fs.readDir).mock.calls.length).toBeGreaterThan(before)
  );
});

/**
 * 扫描失败时的整页行为。两条互斥规则：
 *
 * - 主区没别的东西可显示 → 由主区整页说明这次失败（侧栏不重复一遍）。
 * - 已经有会话打开 → 错误落在侧栏那条告警上，主区继续显示数据。
 *
 * 一次失败只在一个地方说：两处同时报同一条错，用户会先问「为什么说两遍」。
 */
function createFailingScanBridges(rawError: string): Bridges {
  const bridges = createBridges();
  bridges.fs.readDir = vi.fn(async (path: string) => {
    if (path.endsWith("projects")) throw new Error(rawError);
    return [{ name: "session.jsonl", is_dir: false, is_file: true }];
  }) as typeof bridges.fs.readDir;
  return bridges;
}

function renderPage(bridges: Bridges) {
  return render(
    <BridgesProvider bridges={bridges}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );
}

test("扫描失败且没有会话可显示时，主区说明失败而不是让人去挑一个会话", async () => {
  const raw =
    "扫描会话列表失败: Error: readDir 遇到未声明的路径 " +
    "/home/tester/.claude/projects。请在夹具里声明它。";

  renderPage(createFailingScanBridges(raw));

  const alerts = await screen.findAllByRole("alert");
  // 一次失败只在一个地方说。
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toHaveTextContent("会话列表读取失败");
  // 正文里不许出现绝对路径与写给维护者的话。
  expect(alerts[0].textContent).not.toContain("/home/");
  expect(alerts[0].textContent).not.toContain("夹具");
  expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();

  // 「从左侧列表挑一个会话」在列表根本没读到时是一个做不到的建议；
  // 「调整搜索词后重试」同理——扫描失败不是搜索词的问题。
  expect(screen.queryByText("选择一个会话开始分析")).toBeNull();
  expect(screen.queryByText("没有匹配的会话")).toBeNull();
});

test("已有会话打开时，失败落在侧栏那条告警上", async () => {
  const user = userEvent.setup();
  const raw = "扫描会话列表失败: Error: readDir 遇到未声明的路径 /home/tester/.claude/projects。";

  const bridges = createBridges();
  renderPage(bridges);

  // 先正常打开一个会话。
  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  expect(await screen.findByRole("application", { name: "时间轨道" })).toBeInTheDocument();

  // 再让下一次扫描失败。
  bridges.fs.readDir = vi.fn(async () => {
    throw new Error(raw);
  }) as typeof bridges.fs.readDir;
  await user.click(screen.getByRole("button", { name: "刷新会话列表" }));

  const alerts = await screen.findAllByRole("alert");
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toHaveTextContent("会话列表读取失败");
  expect(alerts[0].textContent).not.toContain("/home/");
  // 主区还在显示那个会话——错误不会把它顶掉。
  expect(screen.getByRole("application", { name: "时间轨道" })).toBeInTheDocument();
});

/** I6：两条相邻 user 记录，第二条以「算了」开头 → 唯一的决策点（restart）。 */
function decisionJsonl(): string {
  const at = (second: number) => new Date(second * 1000).toISOString();
  return [
    JSON.stringify({
      type: "user",
      sessionId: "s",
      timestamp: at(0),
      uuid: "u1",
      message: { role: "user", content: "先看登录流程" }
    }),
    JSON.stringify({
      type: "user",
      sessionId: "s",
      timestamp: at(60),
      uuid: "u2",
      message: { role: "user", content: "算了，换成注册流程" }
    })
  ].join("\n");
}

test("I6：只看决策点会滤到决策帧并标出 reason，再按一次还原", async () => {
  const bridges = createBridges();
  bridges.fs.readText = vi.fn(async (path: string) => {
    if (path.endsWith("session.jsonl")) return decisionJsonl();
    if (path.endsWith("meta-cache-v6.json")) {
      return JSON.stringify({ version: 1, entries: {} });
    }
    throw new Error(`no such file: ${path}`);
  }) as Bridges["fs"]["readText"];

  const user = userEvent.setup();
  render(
    <BridgesProvider bridges={bridges}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  expect(await screen.findByText(/先看登录流程/)).toBeInTheDocument();

  const toggle = screen.getByRole("button", { name: "只看决策点，共 1 个" });
  await user.click(toggle);

  expect(screen.getByText("已滤出 1 个决策点。")).toBeInTheDocument();
  expect(screen.getByText("转折")).toBeInTheDocument();
  expect(screen.queryByText(/先看登录流程/)).toBeNull();

  await user.click(toggle);
  expect(screen.queryByText("已滤出 1 个决策点。")).toBeNull();
  expect(await screen.findByText(/先看登录流程/)).toBeInTheDocument();
});

test("I6：没有决策点时按钮不渲染（0 帧不留空开关）", async () => {
  const bridges = createBridges();
  bridges.fs.readText = vi.fn(async (path: string) => {
    if (path.endsWith("session.jsonl")) {
      return JSON.stringify({
        type: "user",
        sessionId: "s",
        timestamp: new Date(0).toISOString(),
        uuid: "u1",
        message: { role: "user", content: "只有一个用户消息" }
      });
    }
    if (path.endsWith("meta-cache-v6.json")) return JSON.stringify({ version: 1, entries: {} });
    throw new Error(`no such file: ${path}`);
  }) as Bridges["fs"]["readText"];

  const user = userEvent.setup();
  render(
    <BridgesProvider bridges={bridges}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  expect(await screen.findByText(/只有一个用户消息/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /只看决策点/ })).toBeNull();
});

test("I6：切到别的标签档时过滤态复位，回日志不再只剩决策帧", async () => {
  const bridges = createBridges();
  bridges.fs.readText = vi.fn(async (path: string) => {
    if (path.endsWith("session.jsonl")) return decisionJsonl();
    if (path.endsWith("meta-cache-v6.json")) return JSON.stringify({ version: 1, entries: {} });
    throw new Error(`no such file: ${path}`);
  }) as Bridges["fs"]["readText"];

  const user = userEvent.setup();
  render(
    <BridgesProvider bridges={bridges}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  await user.click(await screen.findByRole("button", { name: "只看决策点，共 1 个" }));
  expect(screen.getByText("已滤出 1 个决策点。")).toBeInTheDocument();

  await user.click(screen.getByRole("tab", { name: "树视图" }));
  await user.click(screen.getByRole("tab", { name: "日志视图" }));

  expect(screen.queryByText("已滤出 1 个决策点。")).toBeNull();
  expect(
    screen.getByRole("button", { name: "只看决策点，共 1 个" })
  ).toHaveAttribute("aria-pressed", "false");
});

/* ── Issue #514：会话备注与标签面板（头部入口 + 绝对定位浮层） ── */

test("备注与标签：头部按钮打开面板，保存后计数更新，Esc 关闭并把焦点还给按钮", async () => {
  resetSessionNotesForTest();
  window.localStorage.clear();
  const user = userEvent.setup();
  const bridges = createBridges();
  render(
    <BridgesProvider bridges={bridges}>
      <NotificationProvider>
        <SessionAnalyzerPage />
      </NotificationProvider>
    </BridgesProvider>
  );

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  const trigger = await screen.findByRole("button", { name: "备注与标签" });
  expect(screen.queryByRole("dialog", { name: "备注与标签" })).toBeNull();

  await user.click(trigger);
  const dialog = await screen.findByRole("dialog", { name: "备注与标签" });
  expect(dialog).toHaveTextContent("暂无备注与标签");

  await user.click(within(dialog).getByRole("button", { name: "编辑" }));
  await user.type(within(dialog).getByLabelText("备注"), "排查导出字段");
  await user.type(within(dialog).getByLabelText("添加标签"), "回归{Enter}");
  await user.click(within(dialog).getByRole("button", { name: "保存" }));

  const counted = await screen.findByRole("button", { name: "备注与标签 · 2" });
  expect(dialog).toHaveTextContent("排查导出字段");
  expect(dialog).toHaveTextContent("回归");

  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog", { name: "备注与标签" })).toBeNull();
  expect(counted).toHaveFocus();

  // 再次打开并点击面板外部（工作区里的非可聚焦区域）也会收起。
  await user.click(counted);
  expect(await screen.findByRole("dialog", { name: "备注与标签" })).toBeInTheDocument();
  await user.click(screen.getByRole("status", { name: "会话图状态" }));
  expect(screen.queryByRole("dialog", { name: "备注与标签" })).toBeNull();
  await waitFor(() => expect(counted).toHaveFocus());

  resetSessionNotesForTest();
});

test("打开会话时记录最近会话：项目名用列表同款显示口径，不存原始编码目录", async () => {
  const user = userEvent.setup();
  window.localStorage.clear();
  renderPage(createBridges());

  await user.click(await screen.findByRole("button", { name: /project-a/ }));

  await waitFor(() =>
    expect(window.localStorage.getItem(RECENT_SESSIONS_STORAGE_KEY)).not.toBeNull()
  );
  const stored = JSON.parse(
    window.localStorage.getItem(RECENT_SESSIONS_STORAGE_KEY) ?? "{}"
  ) as { entries?: Array<Record<string, unknown>> };
  expect(stored.entries).toHaveLength(1);
  expect(stored.entries?.[0]).toMatchObject({
    path: "/home/tester/.claude/projects/project-a/session.jsonl",
    title: "project-a",
    // cwd 是 /repo，列表显示末段 repo，而不是原始目录名 project-a。
    projectLabel: "repo"
  });
  expect(typeof stored.entries?.[0].openedAt).toBe("number");
  window.localStorage.clear();
});

/* ── Issue #561：会话书签（详情开关 + 头部入口 + 面板跳转定位） ── */

afterEach(() => {
  resetSessionBookmarksForTest();
});

test("会话书签：详情加书签 → 头部计数 → 面板列表 → 编辑标签与超长错误 → 跳转定位 → 删除", async () => {
  resetSessionBookmarksForTest();
  resetSessionNotesForTest();
  window.localStorage.clear();
  const user = userEvent.setup();
  renderPage(createBridges());

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  expect(await screen.findByRole("table")).toBeInTheDocument();

  // 选中唯一一条记录（用户消息），右侧详情出现书签开关。
  await user.click(within(screen.getByRole("table")).getByText("提问"));
  const detail = await screen.findByRole("complementary", { name: "记录详情" });
  const addButton = within(detail).getByRole("button", { name: "加书签" });
  expect(addButton).toHaveAttribute("aria-pressed", "false");
  await user.click(addButton);

  expect(within(detail).getByRole("button", { name: "已加书签" })).toHaveAttribute(
    "aria-pressed",
    "true"
  );
  const trigger = await screen.findByRole("button", { name: "书签 · 1" });
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  expect(getSessionBookmarkList("/home/tester/.claude/projects/project-a/session.jsonl")).toEqual([
    { recordId: "line-1", label: "", createdAt: expect.any(Number) }
  ]);

  // 打开书签面板：列出时间 / 类型 / 摘要。
  await user.click(trigger);
  const dialog = await screen.findByRole("dialog", { name: "会话书签" });
  expect(trigger).toHaveAttribute("aria-expanded", "true");
  expect(dialog).toHaveTextContent("用户");
  expect(dialog).toHaveTextContent("提问");
  expect(dialog).toHaveTextContent("hello");

  // 编辑标签：先给超长标签报错，再保存合法标签。
  await user.click(within(dialog).getByRole("button", { name: /编辑标签/ }));
  const input = within(dialog).getByLabelText("书签标签");
  expect(input).toHaveFocus();
  await user.type(input, `${"长".repeat(25)}{Enter}`);
  expect(within(dialog).getByRole("alert")).toHaveTextContent("标签不能超过 24 字");
  expect(getSessionBookmarkList("/home/tester/.claude/projects/project-a/session.jsonl")[0].label).toBe(
    ""
  );
  await user.clear(input);
  await user.type(input, "关键步骤{Enter}");
  expect(within(dialog).getByText("标签：关键步骤")).toBeInTheDocument();
  expect(getSessionBookmarkList("/home/tester/.claude/projects/project-a/session.jsonl")[0].label).toBe(
    "关键步骤"
  );

  // Esc 收起面板并把焦点还给头部触发按钮。
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog", { name: "会话书签" })).toBeNull();
  expect(trigger).toHaveFocus();

  // 切到树视图，再从书签面板跳回日志视图并定位选中该记录。
  await user.click(screen.getByRole("tab", { name: "树视图" }));
  expect(await screen.findByRole("tree", { name: "耗时树" })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "书签 · 1" }));
  const reopened = await screen.findByRole("dialog", { name: "会话书签" });
  await user.click(within(reopened).getByRole("button", { name: "定位到记录：hello" }));

  expect(await screen.findByRole("tab", { name: "日志视图" })).toHaveAttribute(
    "aria-selected",
    "true"
  );
  expect(screen.queryByRole("dialog", { name: "会话书签" })).toBeNull();
  const detailAgain = await screen.findByRole("complementary", { name: "记录详情" });
  expect(within(detailAgain).getByText("line-1")).toBeInTheDocument();
  expect(within(detailAgain).getByRole("button", { name: "已加书签" })).toBeInTheDocument();

  // 删除书签：面板空态、头部计数消失、该会话键从存储中移除。
  await user.click(screen.getByRole("button", { name: "书签 · 1" }));
  const panel = await screen.findByRole("dialog", { name: "会话书签" });
  await user.click(within(panel).getByRole("button", { name: "删除书签：hello" }));
  expect(within(panel).getByText(/还没有书签/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "书签" })).toBeInTheDocument();
  expect(window.localStorage.getItem(SESSION_BOOKMARKS_STORAGE_KEY)).toBe('{"bookmarks":{}}');
  expect(
    getSessionBookmarkList("/home/tester/.claude/projects/project-a/session.jsonl")
  ).toHaveLength(0);
});

test("会话书签：切会话自动收起面板，各会话书签互相独立；点击外部收起并还焦点", async () => {
  resetSessionBookmarksForTest();
  window.localStorage.clear();
  const pathA = "/home/tester/.claude/projects/project-a/session.jsonl";
  const pathB = "/home/tester/.claude/projects/project-b/session.jsonl";
  __setSessionBookmarksForTest({
    bookmarks: {
      [pathA]: [{ recordId: "line-1", label: "A 书签", createdAt: 1 }],
      [pathB]: [{ recordId: "line-1", label: "B 书签", createdAt: 2 }]
    }
  });
  const bridges = createBridges();
  bridges.fs.readDir = vi.fn(async (path: string) =>
    path.endsWith("projects")
      ? [
          { name: "project-a", is_dir: true, is_file: false },
          { name: "project-b", is_dir: true, is_file: false }
        ]
      : [{ name: "session.jsonl", is_dir: false, is_file: true }]
  ) as Bridges["fs"]["readDir"];

  const user = userEvent.setup();
  renderPage(bridges);

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  const triggerA = await screen.findByRole("button", { name: "书签 · 1" });
  await user.click(triggerA);
  const panelA = await screen.findByRole("dialog", { name: "会话书签" });
  expect(panelA).toHaveTextContent("A 书签");
  expect(panelA).not.toHaveTextContent("B 书签");

  // 切到 project-b：面板自动收起，计数仍是 B 自己的 1 条。
  await user.click(screen.getByRole("button", { name: /project-b/ }));
  expect(screen.queryByRole("dialog", { name: "会话书签" })).toBeNull();
  const triggerB = await screen.findByRole("button", { name: "书签 · 1" });
  await user.click(triggerB);
  const panelB = await screen.findByRole("dialog", { name: "会话书签" });
  expect(panelB).toHaveTextContent("B 书签");
  expect(panelB).not.toHaveTextContent("A 书签");

  // 点击面板外部（工作区里的非可聚焦区域）收起，并把焦点还给触发按钮。
  await user.click(screen.getByRole("status", { name: "会话图状态" }));
  expect(screen.queryByRole("dialog", { name: "会话书签" })).toBeNull();
  await waitFor(() => expect(triggerB).toHaveFocus());
});

test("会话书签：压缩边界记录（合成记录）也能加书签并跳回日志视图定位", async () => {
  resetSessionBookmarksForTest();
  window.localStorage.clear();
  const bridges = createBridges();
  bridges.fs.readText = vi.fn(async (path: string) => {
    if (path.endsWith("meta-cache-v6.json")) {
      return JSON.stringify({ version: 1, entries: {} });
    }
    if (path.endsWith("session.jsonl")) return compactFixture;
    throw new Error("不可读");
  }) as Bridges["fs"]["readText"];
  const user = userEvent.setup();
  renderPage(bridges);

  await user.click(await screen.findByRole("button", { name: /project-a/ }));
  expect(await screen.findByRole("table")).toBeInTheDocument();
  await user.type(
    screen.getByPlaceholderText("搜索命令 / 路径 / 摘要…"),
    "cs-boundary-001"
  );

  await user.click(await screen.findByText("压缩 #1（自动）"));
  const detail = await screen.findByRole("complementary", { name: "记录详情" });
  expect(within(detail).getByText("cs-boundary-001")).toBeInTheDocument();
  await user.click(within(detail).getByRole("button", { name: "加书签" }));
  const trigger = await screen.findByRole("button", { name: "书签 · 1" });

  await user.click(screen.getByRole("tab", { name: "树视图" }));
  expect(await screen.findByRole("tree", { name: "耗时树" })).toBeInTheDocument();
  await user.click(trigger);
  const panel = await screen.findByRole("dialog", { name: "会话书签" });
  expect(panel).toHaveTextContent("压缩");
  expect(panel).toHaveTextContent("压缩（自动）");
  await user.click(within(panel).getByRole("button", { name: /定位到记录：/ }));

  expect(await screen.findByRole("tab", { name: "日志视图" })).toHaveAttribute(
    "aria-selected",
    "true"
  );
  const detailAgain = await screen.findByRole("complementary", { name: "记录详情" });
  expect(within(detailAgain).getByText("cs-boundary-001")).toBeInTheDocument();
  expect(within(detailAgain).getByRole("button", { name: "已加书签" })).toBeInTheDocument();
  expect(screen.getByRole("region", { name: "压缩摘要（模型重写）" })).toBeInTheDocument();
}, 15_000);
