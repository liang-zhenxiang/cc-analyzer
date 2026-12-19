import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SessionNotesPanel } from "./SessionNotesPanel";
import {
  SESSION_NOTES_STORAGE_KEY,
  SESSION_NOTE_MAX_LENGTH,
  SESSION_TAG_MAX_COUNT,
  SESSION_TAG_MAX_LENGTH,
  getSessionNote,
  resetSessionNotesForTest,
  setSessionNote
} from "./sessionNotes";

const PATH = "/Users/tester/.claude/projects/-repo-demo/session-1.jsonl";

function storedNotes() {
  return JSON.parse(localStorage.getItem(SESSION_NOTES_STORAGE_KEY) ?? '{"notes":{}}') as {
    notes: Record<string, { note: string; tags: string[]; updatedAt: number }>;
  };
}

function renderPanel(onClose = vi.fn()) {
  const trigger = document.createElement("button");
  trigger.textContent = "备注与标签";
  document.body.appendChild(trigger);
  const utils = render(
    <SessionNotesPanel path={PATH} onClose={onClose} returnFocusTo={trigger} />
  );
  return { ...utils, trigger, onClose };
}

beforeEach(() => {
  resetSessionNotesForTest();
});

afterEach(() => {
  resetSessionNotesForTest();
  document.body.innerHTML = "";
});

describe("SessionNotesPanel · 面板与展示态", () => {
  it("打开即把焦点收进面板；无备注时显示提示与「编辑」，不出现「清除」", () => {
    renderPanel();

    const dialog = screen.getByRole("dialog", { name: "备注与标签" });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveFocus();
    expect(dialog).toHaveTextContent("暂无备注与标签");
    expect(screen.getByRole("button", { name: "编辑" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "清除" })).toBeNull();
    expect(screen.getByRole("button", { name: "关闭备注与标签" })).toBeInTheDocument();
    expect(screen.queryByRole("form", { name: "编辑备注与标签" })).toBeNull();
  });

  it("已有备注与标签时展示全部标签与备注全文", () => {
    setSessionNote(PATH, { note: "第一行\n第二行", tags: ["回归", "重要"] });
    renderPanel();

    expect(screen.getByText("回归")).toBeInTheDocument();
    expect(screen.getByText("重要")).toBeInTheDocument();
    const preview = document.querySelector<HTMLElement>('[data-probe="session-notes-preview"]');
    expect(preview?.textContent).toBe("第一行\n第二行");
    expect(screen.getByRole("button", { name: "清除" })).toBeInTheDocument();
  });

  it("Esc、关闭按钮、点击外部都收起面板；点击面板内部或触发按钮不收起", async () => {
    const user = userEvent.setup();
    const first = renderPanel();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(first.onClose).toHaveBeenCalledTimes(1);
    first.unmount();

    const second = renderPanel();
    fireEvent.mouseDown(second.trigger);
    expect(second.onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(screen.getByRole("dialog", { name: "备注与标签" }));
    expect(second.onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(document.body);
    expect(second.onClose).toHaveBeenCalledTimes(1);
    second.unmount();

    const third = renderPanel();
    await user.click(screen.getByRole("button", { name: "关闭备注与标签" }));
    expect(third.onClose).toHaveBeenCalledTimes(1);
  });
});

describe("SessionNotesPanel · 编辑、保存与清除", () => {
  it("点「编辑」聚焦备注输入；回车 / 逗号添加标签，保存后落盘并即时反映", async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByRole("button", { name: "编辑" }));
    const editor = screen.getByRole("form", { name: "编辑备注与标签" });
    expect(editor).toBeInTheDocument();
    const noteInput = screen.getByLabelText("备注");
    expect(noteInput).toHaveFocus();

    await user.type(noteInput, "排查导出字段");
    const tagInput = screen.getByLabelText("添加标签");
    await user.type(tagInput, "回归{Enter}");
    await user.type(tagInput, "重要,导出"); // 逗号把「重要」变成 chip，末尾「导出」留在输入框
    expect(screen.getByText("回归")).toBeInTheDocument();
    expect(screen.getByText("重要")).toBeInTheDocument();
    expect(tagInput).toHaveValue("导出");

    await user.click(screen.getByRole("button", { name: "保存" }));

    expect(screen.queryByRole("form", { name: "编辑备注与标签" })).toBeNull();
    // 保存时把输入框里未提交的标签一并收下。
    expect(storedNotes().notes[PATH]).toMatchObject({
      note: "排查导出字段",
      tags: ["回归", "重要", "导出"]
    });
    expect(getSessionNote(PATH)?.tags).toEqual(["回归", "重要", "导出"]);
    // 面板留在展示态：立刻显示新内容，焦点回到「编辑」。
    expect(screen.getByText("排查导出字段")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "编辑" })).toHaveFocus();
  });

  it("chip 可移除、退格可删最后一枚；重复标签忽略；空白标签忽略", async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole("button", { name: "编辑" }));

    const tagInput = screen.getByLabelText("添加标签");
    await user.type(tagInput, "a{Enter}");
    await user.type(tagInput, "a{Enter}");
    await user.type(tagInput, "   {Enter}");
    await user.type(tagInput, "b{Enter}");
    await user.type(tagInput, "c{Enter}");
    expect(screen.getByRole("button", { name: "移除标签 a" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "移除标签 b" }));
    expect(screen.queryByText("b")).toBeNull();
    await user.type(tagInput, "{Backspace}");
    expect(screen.queryByText("c")).toBeNull();

    await user.click(screen.getByRole("button", { name: "保存" }));
    expect(getSessionNote(PATH)?.tags).toEqual(["a"]);
  });

  it("全部清空后保存即删除该条", async () => {
    const user = userEvent.setup();
    setSessionNote(PATH, { note: "旧备注", tags: ["旧标签"] });
    renderPanel();

    await user.click(screen.getByRole("button", { name: "编辑" }));
    await user.clear(screen.getByLabelText("备注"));
    await user.click(screen.getByRole("button", { name: "移除标签 旧标签" }));
    await user.click(screen.getByRole("button", { name: "保存" }));

    expect(getSessionNote(PATH)).toBeUndefined();
    expect(storedNotes().notes).toEqual({});
    expect(screen.getByText("暂无备注与标签")).toBeInTheDocument();
  });

  it("展示态的「清除」直接删除；编辑态的「清除」同样删除并回到展示态", async () => {
    const user = userEvent.setup();
    setSessionNote(PATH, { note: "要清掉", tags: ["a"] });
    renderPanel();

    await user.click(screen.getByRole("button", { name: "清除" }));
    expect(getSessionNote(PATH)).toBeUndefined();
    expect(screen.getByText("暂无备注与标签")).toBeInTheDocument();

    setSessionNote(PATH, { note: "再清一次", tags: [] });
    await user.click(screen.getByRole("button", { name: "编辑" }));
    await user.click(screen.getByRole("button", { name: "清除" }));
    expect(getSessionNote(PATH)).toBeUndefined();
    expect(screen.queryByRole("form", { name: "编辑备注与标签" })).toBeNull();
    expect(screen.getByText("暂无备注与标签")).toBeInTheDocument();
  });

  it("取消丢弃草稿并回到展示态；Esc 直接关闭整个面板", async () => {
    const user = userEvent.setup();
    setSessionNote(PATH, { note: "原标题", tags: ["原标签"] });
    const { onClose } = renderPanel();

    await user.click(screen.getByRole("button", { name: "编辑" }));
    await user.type(screen.getByLabelText("备注"), "追加");
    await user.type(screen.getByLabelText("添加标签"), "新标签{Enter}");
    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("form", { name: "编辑备注与标签" })).toBeNull();
    expect(getSessionNote(PATH)).toMatchObject({ note: "原标题", tags: ["原标签"] });
    expect(screen.getByRole("button", { name: "编辑" })).toHaveFocus();

    await user.click(screen.getByRole("button", { name: "编辑" }));
    await user.type(screen.getByLabelText("备注"), "再改");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    // Esc 只负责收起面板；未保存的草稿没有写进存储。
    expect(getSessionNote(PATH)?.note).toBe("原标题");
  });

  it("切换会话时收起编辑态，不把草稿带到另一个会话", async () => {
    const user = userEvent.setup();
    const { rerender } = renderPanel();
    await user.click(screen.getByRole("button", { name: "编辑" }));
    await user.type(screen.getByLabelText("备注"), "A 的草稿");

    rerender(
      <SessionNotesPanel path="/Users/tester/other.jsonl" onClose={() => undefined} />
    );
    expect(screen.queryByRole("form", { name: "编辑备注与标签" })).toBeNull();
    expect(getSessionNote(PATH)).toBeUndefined();
  });
});

describe("SessionNotesPanel · 校验错误", () => {
  it("备注超过 2000 字：给出可读错误并留在编辑态，不写存储", async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole("button", { name: "编辑" }));

    fireEvent.change(screen.getByLabelText("备注"), {
      target: { value: "字".repeat(SESSION_NOTE_MAX_LENGTH + 1) }
    });
    expect(screen.getByText(`${SESSION_NOTE_MAX_LENGTH + 1}/${SESSION_NOTE_MAX_LENGTH}`)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "保存" }));

    expect(screen.getByRole("alert")).toHaveTextContent(`不能超过 ${SESSION_NOTE_MAX_LENGTH} 字`);
    expect(screen.getByRole("form", { name: "编辑备注与标签" })).toBeInTheDocument();
    expect(getSessionNote(PATH)).toBeUndefined();
  });

  it("标签超过 24 字：回车与保存都给可读错误", async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole("button", { name: "编辑" }));
    const tagInput = screen.getByLabelText("添加标签");

    await user.type(tagInput, `${"长".repeat(SESSION_TAG_MAX_LENGTH + 1)}{Enter}`);
    expect(screen.getByRole("alert")).toHaveTextContent(`标签不能超过 ${SESSION_TAG_MAX_LENGTH} 字`);
    expect(screen.queryByText("长".repeat(SESSION_TAG_MAX_LENGTH + 1))).toBeNull();

    fireEvent.change(tagInput, { target: { value: "x".repeat(SESSION_TAG_MAX_LENGTH + 1) } });
    await user.click(screen.getByRole("button", { name: "保存" }));
    expect(screen.getByRole("alert")).toHaveTextContent(`标签不能超过 ${SESSION_TAG_MAX_LENGTH} 字`);
    expect(getSessionNote(PATH)).toBeUndefined();
  });

  it("已有 10 个标签时再添加（含保存时的待定输入）给出数量错误", async () => {
    const user = userEvent.setup();
    const tags = Array.from({ length: SESSION_TAG_MAX_COUNT }, (_, index) => `t${index}`);
    setSessionNote(PATH, { note: "", tags });
    renderPanel();
    await user.click(screen.getByRole("button", { name: "编辑" }));

    const tagInput = screen.getByLabelText("添加标签");
    await user.type(tagInput, "超出一个{Enter}");
    expect(screen.getByRole("alert")).toHaveTextContent(`最多添加 ${SESSION_TAG_MAX_COUNT} 个标签`);
    // 输入保留，便于用户修改；标签数仍是 10。
    expect(tagInput).toHaveValue("超出一个");

    await user.click(screen.getByRole("button", { name: "保存" }));
    expect(screen.getByRole("alert")).toHaveTextContent(`最多添加 ${SESSION_TAG_MAX_COUNT} 个标签`);
    expect(getSessionNote(PATH)?.tags).toEqual(tags);
  });
});
