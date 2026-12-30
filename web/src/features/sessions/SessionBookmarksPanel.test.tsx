import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SessionBookmarksPanel } from "./SessionBookmarksPanel";
import type { SessionRecord } from "./types";
import {
  BOOKMARK_LABEL_MAX_LENGTH,
  SESSION_BOOKMARKS_STORAGE_KEY,
  addSessionBookmark,
  getSessionBookmarkList,
  resetSessionBookmarksForTest,
  updateSessionBookmarkLabel
} from "./sessionBookmarks";

const PATH = "/Users/tester/.claude/projects/-repo-demo/session-1.jsonl";
const OTHER_PATH = "/Users/tester/.claude/projects/-repo-demo/session-2.jsonl";
const NOW = new Date(2026, 11, 30, 10, 0, 0).getTime();

function record(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "r1",
    fullId: "r1",
    kind: "user",
    timestamp: NOW,
    durationMs: 0,
    text: "解释这段代码",
    isError: false,
    raw: {},
    ...overrides
  };
}

const RECORDS = new Map<string, SessionRecord>([
  ["r1", record()],
  [
    "r2",
    record({
      id: "r2",
      fullId: "r2",
      kind: "tool",
      toolName: "Read",
      toolInput: { filePath: "/repo/demo/app.ts" },
      structuredResult: { toolName: "Read", filePath: "/repo/demo/app.ts" },
      text: ""
    })
  ],
  [
    "compact-1",
    record({
      id: "compact-1",
      fullId: "compact-1",
      kind: "system",
      text: "",
      compactEvent: {
        id: "compact-1",
        timestamp: NOW,
        trigger: "auto",
        preTokens: 1000,
        postTokens: 200,
        droppedTokens: 800,
        durationMs: 5000,
        survivedUuids: [],
        summaryText: "压缩摘要正文",
        summaryUuid: null,
        logicalParentUuid: null
      }
    })
  ]
]);

function renderPanel({
  path = PATH,
  onJump = vi.fn(),
  onClose = vi.fn(),
  resolveRecord = (recordId: string) => RECORDS.get(recordId)
}: {
  path?: string;
  onJump?: (recordId: string) => void;
  onClose?: () => void;
  resolveRecord?: (recordId: string) => SessionRecord | undefined;
} = {}) {
  const trigger = document.createElement("button");
  trigger.textContent = "书签";
  document.body.appendChild(trigger);
  const utils = render(
    <SessionBookmarksPanel
      path={path}
      resolveRecord={resolveRecord}
      onJump={onJump}
      onClose={onClose}
      returnFocusTo={trigger}
    />
  );
  return { ...utils, trigger, onJump, onClose };
}

beforeEach(() => {
  resetSessionBookmarksForTest();
});

afterEach(() => {
  resetSessionBookmarksForTest();
  document.body.innerHTML = "";
});

describe("SessionBookmarksPanel · 面板与展示", () => {
  it("打开即把焦点收进面板；空态给出明确指引与关闭按钮", () => {
    renderPanel();

    const dialog = screen.getByRole("dialog", { name: "会话书签" });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveAttribute("data-probe", "session-bookmarks-panel");
    expect(dialog).toHaveFocus();
    expect(dialog).toHaveTextContent(
      "还没有书签：选中任意记录后在右侧详情里点「加书签」"
    );
    expect(screen.getByRole("button", { name: "关闭会话书签" })).toBeInTheDocument();
  });

  it("列表每条展示时间、类型徽章、动作、摘要与可选标签；点击行回调跳转", async () => {
    const user = userEvent.setup();
    addSessionBookmark(PATH, { recordId: "r1", label: "关键步骤" });
    addSessionBookmark(PATH, { recordId: "r2" });
    addSessionBookmark(PATH, { recordId: "compact-1" });
    const { onJump } = renderPanel();

    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(3);

    const first = items[0];
    expect(within(first).getByText("用户")).toBeInTheDocument();
    expect(within(first).getByText("提问")).toBeInTheDocument();
    expect(within(first).getByText("解释这段代码")).toBeInTheDocument();
    expect(within(first).getByText("标签：关键步骤")).toBeInTheDocument();
    expect(first.querySelector("time")?.getAttribute("title")).toContain("2026");

    const second = items[1];
    expect(within(second).getByText("工具")).toBeInTheDocument();
    expect(within(second).getByText("Read")).toBeInTheDocument();
    expect(within(second).getByText("/repo/demo/app.ts")).toBeInTheDocument();
    expect(within(second).queryByText(/标签：/)).toBeNull();

    // 压缩边界：徽章与摘要按日志带行的语言。
    const third = items[2];
    expect(within(third).getByText("压缩")).toBeInTheDocument();
    expect(within(third).getByText("压缩（自动）")).toBeInTheDocument();
    expect(within(third).getByText(/1,000 → 200 token/)).toBeInTheDocument();

    await user.click(within(first).getByText("解释这段代码"));
    expect(onJump).toHaveBeenCalledWith("r1");
  });

  it("记录已不存在：如实显示且不可点击跳转，仍可删除与编辑标签", async () => {
    const user = userEvent.setup();
    addSessionBookmark(PATH, { recordId: "ghost", label: "旧书签" });
    const { onJump } = renderPanel();

    const item = screen.getByRole("listitem");
    expect(item).toHaveAttribute("data-missing", "true");
    expect(within(item).getByText("记录已不存在")).toBeInTheDocument();
    expect(within(item).getByText("ghost")).toBeInTheDocument();
    expect(within(item).queryByRole("button", { name: /解释这段代码|定位/ })).toBeNull();
    expect(item.querySelector('[data-probe="bookmark-jump"]')).toBeNull();
    expect(onJump).not.toHaveBeenCalled();

    // 仍可编辑标签。
    await user.click(within(item).getByRole("button", { name: /编辑标签/ }));
    const input = screen.getByLabelText("书签标签");
    expect(input).toHaveValue("旧书签");
    await user.clear(input);
    await user.type(input, "新标签{Enter}");
    expect(getSessionBookmarkList(PATH)[0].label).toBe("新标签");

    // 仍可删除。
    await user.click(within(item).getByRole("button", { name: /删除书签/ }));
    expect(getSessionBookmarkList(PATH)).toHaveLength(0);
    expect(screen.getByText(/还没有书签/)).toBeInTheDocument();
  });
});

describe("SessionBookmarksPanel · 编辑标签", () => {
  it("点「编辑标签」展开输入框并聚焦；回车提交保存、标签 chip 即时更新、焦点回到按钮", async () => {
    const user = userEvent.setup();
    addSessionBookmark(PATH, { recordId: "r1", label: "旧" });
    renderPanel();

    const editButton = screen.getByRole("button", { name: /编辑标签/ });
    await user.click(editButton);
    const input = screen.getByLabelText("书签标签");
    expect(input).toHaveFocus();
    expect(input).toHaveValue("旧");

    await user.clear(input);
    await user.type(input, "  关键步骤  {Enter}");

    expect(screen.queryByLabelText("书签标签")).toBeNull();
    expect(getSessionBookmarkList(PATH)[0].label).toBe("关键步骤");
    expect(screen.getByText("标签：关键步骤")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /编辑标签/ })).toHaveFocus();
    // 落盘。
    const raw = JSON.parse(localStorage.getItem(SESSION_BOOKMARKS_STORAGE_KEY) as string);
    expect(raw.bookmarks[PATH][0].label).toBe("关键步骤");
  });

  it("保存按钮提交；空标签合法（清空 chip）；取消丢弃草稿并还焦点", async () => {
    const user = userEvent.setup();
    addSessionBookmark(PATH, { recordId: "r1", label: "原标签" });
    renderPanel();

    await user.click(screen.getByRole("button", { name: /编辑标签/ }));
    const input = screen.getByLabelText("书签标签");
    await user.clear(input);
    await user.click(screen.getByRole("button", { name: "保存" }));
    expect(getSessionBookmarkList(PATH)[0].label).toBe("");
    expect(screen.queryByText(/标签：/)).toBeNull();
    expect(screen.getByRole("button", { name: /编辑标签/ })).toHaveFocus();

    await user.click(screen.getByRole("button", { name: /编辑标签/ }));
    await user.type(screen.getByLabelText("书签标签"), "不要保存");
    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByLabelText("书签标签")).toBeNull();
    expect(getSessionBookmarkList(PATH)[0].label).toBe("");
    expect(screen.getByRole("button", { name: /编辑标签/ })).toHaveFocus();
  });

  it("标签超过 24 字：就地 role=alert 报错并留在编辑态，不写存储；回车同样拦截", async () => {
    const user = userEvent.setup();
    addSessionBookmark(PATH, { recordId: "r1", label: "原标签" });
    renderPanel();
    await user.click(screen.getByRole("button", { name: /编辑标签/ }));
    const input = screen.getByLabelText("书签标签");

    const over = "长".repeat(BOOKMARK_LABEL_MAX_LENGTH + 1);
    fireEvent.change(input, { target: { value: over } });
    expect(
      screen.getByText(`${BOOKMARK_LABEL_MAX_LENGTH + 1}/${BOOKMARK_LABEL_MAX_LENGTH}`)
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "保存" }));

    expect(screen.getByRole("alert")).toHaveTextContent(
      `标签不能超过 ${BOOKMARK_LABEL_MAX_LENGTH} 字`
    );
    expect(screen.getByLabelText("书签标签")).toBeInTheDocument();
    expect(getSessionBookmarkList(PATH)[0].label).toBe("原标签");

    await user.type(input, "{Enter}");
    expect(screen.getByRole("alert")).toHaveTextContent(
      `标签不能超过 ${BOOKMARK_LABEL_MAX_LENGTH} 字`
    );
    expect(getSessionBookmarkList(PATH)[0].label).toBe("原标签");
  });

  it("Esc 先取消编辑（不收起面板），再按一次才收起面板", async () => {
    const user = userEvent.setup();
    addSessionBookmark(PATH, { recordId: "r1", label: "原标签" });
    const { onClose } = renderPanel();

    await user.click(screen.getByRole("button", { name: /编辑标签/ }));
    await user.type(screen.getByLabelText("书签标签"), "草稿");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByLabelText("书签标签")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(getSessionBookmarkList(PATH)[0].label).toBe("原标签");

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("SessionBookmarksPanel · 删除与关闭", () => {
  it("删除按钮立即移除书签；删空后显示空态", async () => {
    const user = userEvent.setup();
    addSessionBookmark(PATH, { recordId: "r1", label: "要删" });
    addSessionBookmark(PATH, { recordId: "r2" });
    renderPanel();

    const first = screen.getAllByRole("listitem")[0];
    await user.click(within(first).getByRole("button", { name: /删除书签/ }));
    expect(getSessionBookmarkList(PATH).map((item) => item.recordId)).toEqual(["r2"]);
    expect(screen.getAllByRole("listitem")).toHaveLength(1);

    const second = screen.getAllByRole("listitem")[0];
    await user.click(within(second).getByRole("button", { name: /删除书签/ }));
    expect(getSessionBookmarkList(PATH)).toHaveLength(0);
    expect(screen.getByText(/还没有书签/)).toBeInTheDocument();
  });

  it("Esc、关闭按钮、点击外部都收起；点击面板内部或触发按钮不收起", async () => {
    const user = userEvent.setup();
    addSessionBookmark(PATH, { recordId: "r1" });
    const first = renderPanel();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(first.onClose).toHaveBeenCalledTimes(1);
    first.unmount();

    const second = renderPanel();
    fireEvent.mouseDown(second.trigger);
    expect(second.onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(screen.getByRole("dialog", { name: "会话书签" }));
    expect(second.onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(document.body);
    expect(second.onClose).toHaveBeenCalledTimes(1);
    second.unmount();

    const third = renderPanel();
    await user.click(screen.getByRole("button", { name: "关闭会话书签" }));
    expect(third.onClose).toHaveBeenCalledTimes(1);
  });

  it("切换会话时丢弃编辑态，不把草稿带到另一个会话", async () => {
    const user = userEvent.setup();
    addSessionBookmark(PATH, { recordId: "r1", label: "A" });
    addSessionBookmark(OTHER_PATH, { recordId: "r2", label: "B" });
    const { rerender, onJump } = renderPanel();

    await user.click(screen.getByRole("button", { name: /编辑标签/ }));
    await user.type(screen.getByLabelText("书签标签"), "A 的草稿");

    const trigger = document.createElement("button");
    rerender(
      <SessionBookmarksPanel
        path={OTHER_PATH}
        resolveRecord={(recordId) => RECORDS.get(recordId)}
        onJump={onJump}
        onClose={() => undefined}
        returnFocusTo={trigger}
      />
    );
    expect(screen.queryByLabelText("书签标签")).toBeNull();
    expect(getSessionBookmarkList(PATH)[0].label).toBe("A");
    expect(screen.getByText("标签：B")).toBeInTheDocument();
  });

  it("外部更新标签会即时反映（订阅驱动）", () => {
    addSessionBookmark(PATH, { recordId: "r1", label: "旧" });
    renderPanel();
    expect(screen.getByText("标签：旧")).toBeInTheDocument();
    act(() => {
      updateSessionBookmarkLabel(PATH, "r1", "新");
    });
    expect(screen.getByText("标签：新")).toBeInTheDocument();
  });
});
