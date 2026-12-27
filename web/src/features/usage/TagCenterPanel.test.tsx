import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __setSessionNotesForTest,
  getSessionNotes,
  resetSessionNotesForTest,
  subscribeSessionNotes
} from "../sessions/sessionNotes";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import { resetCustomPricingForTest } from "./customPricing";
import { TagCenterPanel } from "./TagCenterPanel";
import type { UsageSessionInput } from "./usageAggregations";

const NOW = Date.now();
const HOUR = 3_600_000;
const DAY = 86_400_000;

const PATH_A = "/Users/tester/.claude/projects/-repo-api/session-a.jsonl";
const PATH_B = "/Users/tester/.claude/projects/-repo-web/session-b.jsonl";
const PATH_C = "/Users/tester/.codex/sessions/2026/12/01/rollout-c.jsonl";

const CSS = readFileSync(
  resolve(process.cwd(), "src/features/usage/TagCenterPanel.module.css"),
  "utf8"
).replace(/\/\*[\s\S]*?\*\//g, "");

function record(
  id: string,
  timestamp: number,
  model: string,
  usage: SessionUsage
): SessionRecord {
  return {
    id,
    fullId: id,
    kind: "assistant",
    timestamp,
    durationMs: 0,
    model,
    text: "",
    isError: false,
    raw: null,
    usage
  };
}

function makeInputs(): UsageSessionInput[] {
  return [
    {
      records: [
        record("a-1", NOW - HOUR - 5_000, "claude-sonnet-4-5-20250929", {
          inputTokens: 1_000_000
        })
      ],
      projectLabel: "-repo-api",
      projectPath: "/repo/api",
      session: {
        path: PATH_A,
        mtimeMs: 1,
        sizeBytes: 1,
        projectLabel: "-repo-api",
        cwd: "/repo/api",
        sessionId: "claude-0001-aaaa",
        aiTitle: "排查导出问题",
        hasRecords: true
      }
    },
    {
      records: [
        record("b-1", NOW - 5 * 60_000 - 5_000, "claude-haiku-4-5", {
          outputTokens: 1_000_000
        })
      ],
      projectLabel: "-repo-web",
      projectPath: "/repo/web",
      session: {
        path: PATH_B,
        mtimeMs: 1,
        sizeBytes: 1,
        projectLabel: "-repo-web",
        cwd: "/repo/web",
        sessionId: "claude-0002-bbbb",
        aiTitle: "修复分页",
        hasRecords: true
      }
    },
    {
      records: [
        record("c-1", NOW - 2 * DAY - 5_000, "gpt-5-codex", {
          inputTokens: 500_000
        })
      ],
      projectLabel: "demo",
      projectPath: "/repo/demo",
      sessionPath: PATH_C,
      source: "codex"
    }
  ];
}

function seedNotes(
  entries: Record<string, { note: string; tags: string[]; updatedAt: number }>
): void {
  __setSessionNotesForTest({ notes: entries });
}

function seedDefaultNotes(): void {
  seedNotes({
    [PATH_A]: { note: "", tags: ["回归"], updatedAt: NOW - 3 * DAY },
    [PATH_B]: { note: "", tags: ["重要"], updatedAt: NOW - DAY },
    [PATH_C]: { note: "", tags: ["回归"], updatedAt: NOW - 2 * DAY }
  });
}

function cardOf(tag: string): HTMLElement {
  const card = document.querySelector(
    `[data-probe="tag-center-card"][data-tag="${tag}"]`
  ) as HTMLElement | null;
  expect(card, `找不到标签卡片 ${tag}`).not.toBeNull();
  return card as HTMLElement;
}

function tagOrder(): string[] {
  return [...document.querySelectorAll<HTMLElement>('[data-probe="tag-center-tag"]')].map(
    (element) => element.dataset.tag ?? ""
  );
}

afterEach(() => {
  resetSessionNotesForTest();
  resetCustomPricingForTest();
  vi.restoreAllMocks();
});

describe("TagCenterPanel · 空态与汇总读数", () => {
  it("没有任何标签时显示如实空态与引导，不显示假数据", () => {
    render(<TagCenterPanel inputs={makeInputs()} />);

    expect(screen.getByRole("region", { name: "标签中心" })).toBeInTheDocument();
    expect(screen.getByText("还没有标签")).toBeInTheDocument();
    expect(screen.getByText(/会话分析页/)).toBeInTheDocument();
    expect(screen.getByText(/Codex 会话面板/)).toBeInTheDocument();
    expect(document.querySelector('[data-probe="tag-center-empty"]')).not.toBeNull();
    expect(tagOrder()).toEqual([]);
    expect(document.body).not.toHaveTextContent("$0.00");
  });

  it("列出标签、会话数、token、成本与最近活跃；未定价如实标注", () => {
    seedDefaultNotes();
    render(<TagCenterPanel inputs={makeInputs()} />);

    expect(tagOrder()).toEqual(["回归", "重要"]);

    const regression = cardOf("回归");
    expect(within(regression).getByText("回归")).toBeInTheDocument();
    expect(regression).toHaveTextContent("2");
    expect(regression).toHaveTextContent("个会话");
    // Claude 1,000,000 + Codex 500,000。
    expect(regression).toHaveTextContent("1.5M");
    expect(regression).toHaveTextContent("$3.00");
    expect(regression).toHaveTextContent("含未定价");
    expect(regression).toHaveTextContent("1 小时前");

    const important = cardOf("重要");
    expect(important).toHaveTextContent("1");
    expect(important).toHaveTextContent("1.0M");
    expect(important).toHaveTextContent("$5.00");
    expect(important).not.toHaveTextContent("未定价");
    expect(important).toHaveTextContent("5 分钟前");

    // 不印 $0.00 假零。
    expect(document.body).not.toHaveTextContent("$0.00");
  });

  it("全部未定价的标签显示「未定价」而不是 $0.00", () => {
    seedNotes({
      [PATH_C]: { note: "", tags: ["codex"], updatedAt: NOW - DAY }
    });
    render(<TagCenterPanel inputs={makeInputs()} />);

    const card = cardOf("codex");
    expect(card).toHaveTextContent("500,000");
    expect(card).toHaveTextContent("未定价");
    expect(card).not.toHaveTextContent("$0.00");
    expect(document.body).not.toHaveTextContent("$0.00");
  });

  it("排序切换：默认按会话数，切到「按成本」后按已定价金额降序", async () => {
    const user = userEvent.setup();
    seedDefaultNotes();
    render(<TagCenterPanel inputs={makeInputs()} />);

    expect(tagOrder()).toEqual(["回归", "重要"]);
    expect(screen.getByRole("radiogroup", { name: "标签排序" })).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: "按成本" }));
    expect(tagOrder()).toEqual(["重要", "回归"]);
    expect(screen.getByRole("radio", { name: "按成本" })).toHaveAttribute("aria-checked", "true");
  });

  it("扫描中显示提示但不隐藏已有标签", () => {
    seedDefaultNotes();
    render(<TagCenterPanel inputs={makeInputs()} scanning />);
    expect(screen.getByText(/正在扫描会话/)).toBeInTheDocument();
    expect(tagOrder()).toEqual(["回归", "重要"]);
  });
});

describe("TagCenterPanel · 点选标签展开会话列表", () => {
  it("展开后显示来源徽章、标题与项目显示名、读数；不渲染任何路径", async () => {
    const user = userEvent.setup();
    const onRevealRecord = vi.fn();
    seedDefaultNotes();
    render(<TagCenterPanel inputs={makeInputs()} onRevealRecord={onRevealRecord} />);

    const select = screen.getByRole("button", { name: /^选择标签「回归」/ });
    expect(select).toHaveAttribute("aria-pressed", "false");
    await user.click(select);
    expect(select).toHaveAttribute("aria-pressed", "true");

    const sessions = screen.getByRole("region", { name: "标签「回归」的会话" });
    expect(sessions).toHaveTextContent("「回归」的会话（2）");
    const rows = document.querySelectorAll<HTMLElement>(
      '[data-probe="tag-center-session-row"]'
    );
    expect(rows).toHaveLength(2);

    const claudeRow = document.querySelector<HTMLElement>(
      '[data-probe="tag-center-session-row"][data-source="claude"]'
    )!;
    expect(claudeRow.tagName).toBe("BUTTON");
    expect(claudeRow).toHaveTextContent("Claude");
    expect(claudeRow).toHaveTextContent("排查导出问题");
    expect(claudeRow).toHaveTextContent("api");
    expect(claudeRow).toHaveTextContent("1.0M");
    expect(claudeRow).toHaveTextContent("$3.00");
    expect(claudeRow).toHaveTextContent("1 小时前");

    const codexRow = document.querySelector<HTMLElement>(
      '[data-probe="tag-center-session-row"][data-source="codex"]'
    )!;
    expect(codexRow.tagName).toBe("DIV");
    expect(codexRow).toHaveAttribute("title", "在用量页的 Codex 会话面板查看");
    expect(codexRow).toHaveTextContent("Codex");
    expect(codexRow).toHaveTextContent("Codex 会话");
    expect(codexRow).toHaveTextContent("demo");
    expect(codexRow).toHaveTextContent("500,000");
    expect(codexRow).toHaveTextContent("未定价");
    expect(codexRow).not.toHaveTextContent("$0.00");

    // 不显示绝对路径 / 日志文件名 / 编码目录名。
    const html = document.body.innerHTML;
    expect(html).not.toContain("/Users/");
    expect(html).not.toContain(".jsonl");
    expect(html).not.toContain("-repo-");
    expect(sessions).not.toHaveTextContent(PATH_A);

    // Claude 行点击只打开会话（recordId 为 null）；Codex 行只读。
    await user.click(claudeRow);
    expect(onRevealRecord).toHaveBeenCalledTimes(1);
    expect(onRevealRecord).toHaveBeenCalledWith(PATH_A, null);
    await user.click(codexRow);
    expect(onRevealRecord).toHaveBeenCalledTimes(1);

    // 再次点击标签收起会话列表。
    await user.click(select);
    expect(select).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("region", { name: "标签「回归」的会话" })).toBeNull();
  });

  it("未传 onRevealRecord 时 Claude 行退成静态行", async () => {
    const user = userEvent.setup();
    seedDefaultNotes();
    render(<TagCenterPanel inputs={makeInputs()} />);
    await user.click(screen.getByRole("button", { name: /^选择标签「回归」/ }));

    const claudeRow = document.querySelector<HTMLElement>(
      '[data-probe="tag-center-session-row"][data-source="claude"]'
    )!;
    expect(claudeRow.tagName).toBe("DIV");
    expect(claudeRow).not.toHaveAttribute("title");
  });
});

describe("TagCenterPanel · 重命名", () => {
  it("重命名成功：一次通知、更新所有会话、状态行反馈、选中标签跟随", async () => {
    const user = userEvent.setup();
    seedDefaultNotes();
    const listener = vi.fn();
    const unsubscribe = subscribeSessionNotes(listener);
    render(<TagCenterPanel inputs={makeInputs()} />);

    await user.click(screen.getByRole("button", { name: /^选择标签「回归」/ }));
    await user.click(screen.getByRole("button", { name: "重命名标签「回归」" }));

    const input = screen.getByLabelText("重命名「回归」为");
    expect(input).toHaveValue("回归");
    expect(input).toHaveFocus();
    await user.clear(input);
    await user.type(input, "复现");
    await user.click(screen.getByRole("button", { name: "确认重命名" }));

    expect(screen.getByRole("status")).toHaveTextContent(
      "已把「回归」重命名为「复现」，2 个会话受影响"
    );
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getSessionNotes().notes[PATH_A]?.tags).toEqual(["复现"]);
    expect(getSessionNotes().notes[PATH_C]?.tags).toEqual(["复现"]);
    expect(getSessionNotes().notes[PATH_B]?.tags).toEqual(["重要"]);
    expect(tagOrder()).toEqual(["复现", "重要"]);
    // 选中的标签跟随到新名字，会话列表保持展开。
    expect(screen.getByRole("button", { name: /^选择标签「复现」/ })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    expect(screen.getByRole("region", { name: "标签「复现」的会话" })).toBeInTheDocument();
    unsubscribe();
  });

  it("重命名冲突：提示已有同名标签并建议合并，不改存储、不通知", async () => {
    const user = userEvent.setup();
    seedDefaultNotes();
    const listener = vi.fn();
    const unsubscribe = subscribeSessionNotes(listener);
    render(<TagCenterPanel inputs={makeInputs()} />);

    await user.click(screen.getByRole("button", { name: "重命名标签「回归」" }));
    const input = screen.getByLabelText("重命名「回归」为");
    await user.clear(input);
    await user.type(input, "重要");
    await user.click(screen.getByRole("button", { name: "确认重命名" }));

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("已有同名标签「重要」");
    expect(alert).toHaveTextContent("合并");
    expect(screen.queryByRole("status")).toBeNull();
    expect(listener).not.toHaveBeenCalled();
    expect(getSessionNotes().notes[PATH_A]?.tags).toEqual(["回归"]);
    unsubscribe();
  });

  it("重命名非法输入：空名 / 超过 24 字给出可读错误，不改存储", async () => {
    const user = userEvent.setup();
    seedDefaultNotes();
    render(<TagCenterPanel inputs={makeInputs()} />);

    await user.click(screen.getByRole("button", { name: "重命名标签「回归」" }));
    const input = screen.getByLabelText("重命名「回归」为");

    await user.clear(input);
    await user.click(screen.getByRole("button", { name: "确认重命名" }));
    expect(screen.getByRole("alert")).toHaveTextContent("标签不能为空");

    fireEvent.change(input, { target: { value: "长".repeat(25) } });
    await user.click(screen.getByRole("button", { name: "确认重命名" }));
    expect(screen.getByRole("alert")).toHaveTextContent("24");
    expect(getSessionNotes().notes[PATH_A]?.tags).toEqual(["回归"]);
  });

  it("取消重命名关闭表单且不报错", async () => {
    const user = userEvent.setup();
    seedDefaultNotes();
    render(<TagCenterPanel inputs={makeInputs()} />);
    await user.click(screen.getByRole("button", { name: "重命名标签「回归」" }));
    expect(screen.getByLabelText("重命名「回归」为")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByLabelText("重命名「回归」为")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("TagCenterPanel · 合并", () => {
  it("合并到已有标签：展示影响数、一次通知、去重并更新标签列表", async () => {
    const user = userEvent.setup();
    seedDefaultNotes();
    const listener = vi.fn();
    const unsubscribe = subscribeSessionNotes(listener);
    render(<TagCenterPanel inputs={makeInputs()} />);

    await user.click(screen.getByRole("button", { name: "合并标签「回归」" }));
    const input = screen.getByLabelText("把「回归」合并到");
    expect(input).toHaveFocus();
    expect(screen.getByText(/2 个会话受影响/)).toBeInTheDocument();

    await user.type(input, "重要");
    expect(screen.getByText(/会把「回归」合并到「重要」，2 个会话受影响/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "确认合并" }));

    expect(screen.getByRole("status")).toHaveTextContent(
      "已把「回归」合并到「重要」，2 个会话受影响"
    );
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getSessionNotes().notes[PATH_A]?.tags).toEqual(["重要"]);
    expect(getSessionNotes().notes[PATH_C]?.tags).toEqual(["重要"]);
    expect(getSessionNotes().notes[PATH_B]?.tags).toEqual(["重要"]);
    expect(tagOrder()).toEqual(["重要"]);
    expect(cardOf("重要")).toHaveTextContent("3");
    unsubscribe();
  });

  it("合并到新名字等同于重命名；空目标与合并到自身报错", async () => {
    const user = userEvent.setup();
    seedDefaultNotes();
    render(<TagCenterPanel inputs={makeInputs()} />);

    await user.click(screen.getByRole("button", { name: "合并标签「回归」" }));
    const input = screen.getByLabelText("把「回归」合并到");

    await user.click(screen.getByRole("button", { name: "确认合并" }));
    expect(screen.getByRole("alert")).toHaveTextContent("请输入目标标签名");

    await user.type(input, "回归");
    await user.click(screen.getByRole("button", { name: "确认合并" }));
    expect(screen.getByRole("alert")).toHaveTextContent("不能把标签合并到自身");

    await user.clear(input);
    await user.type(input, "新标签");
    await user.click(screen.getByRole("button", { name: "确认合并" }));
    expect(screen.getByRole("status")).toHaveTextContent(
      "已把「回归」合并到「新标签」，2 个会话受影响"
    );
    expect(getSessionNotes().notes[PATH_A]?.tags).toEqual(["新标签"]);
  });
});

describe("TagCenterPanel · 删除", () => {
  it("行内二次确认；取消不删除，确认后移除标签、保留备注并清理空条目", async () => {
    const user = userEvent.setup();
    seedNotes({
      [PATH_A]: { note: "保留备注", tags: ["回归", "重要"], updatedAt: NOW - DAY },
      [PATH_B]: { note: "", tags: ["回归"], updatedAt: NOW - 2 * DAY },
      [PATH_C]: { note: "codex 备注", tags: ["回归"], updatedAt: NOW - 3 * DAY }
    });
    const listener = vi.fn();
    const unsubscribe = subscribeSessionNotes(listener);
    render(<TagCenterPanel inputs={makeInputs()} />);

    await user.click(screen.getByRole("button", { name: /^选择标签「回归」/ }));
    await user.click(screen.getByRole("button", { name: "删除标签「回归」" }));

    const confirm = screen.getByRole("group", { name: "删除标签「回归」确认" });
    expect(confirm).toHaveTextContent("从 3 个会话移除该标签，备注保留。");
    expect(getSessionNotes().notes[PATH_A]?.tags).toEqual(["回归", "重要"]);

    await user.click(within(confirm).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("group", { name: "删除标签「回归」确认" })).toBeNull();
    expect(listener).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "删除标签「回归」" }));
    await user.click(screen.getByRole("button", { name: "确认删除" }));

    expect(screen.getByRole("status")).toHaveTextContent(
      "已删除标签「回归」，3 个会话受影响，备注保留"
    );
    expect(listener).toHaveBeenCalledTimes(1);
    // 备注保留、标签移除。
    expect(getSessionNotes().notes[PATH_A]).toMatchObject({
      note: "保留备注",
      tags: ["重要"]
    });
    expect(getSessionNotes().notes[PATH_C]).toMatchObject({
      note: "codex 备注",
      tags: []
    });
    // 空备注空标签的条目被清理。
    expect(getSessionNotes().notes[PATH_B]).toBeUndefined();
    // 选中的标签被删 → 会话列表收起。
    expect(screen.queryByRole("region", { name: "标签「回归」的会话" })).toBeNull();
    expect(tagOrder()).toEqual(["重要"]);
    unsubscribe();
  });
});

describe("TagCenterPanel · 样式约束", () => {
  it("CSS 不出现硬编码颜色，窄窗与 130% 字号靠换行与 min-width 收容", () => {
    expect(CSS).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(CSS).not.toMatch(/\brgba?\(/);
    expect(CSS).not.toMatch(/\bhsla?\(/);
    expect(CSS).toContain("flex-wrap: wrap");
    expect(CSS).toContain("min-width: 0");
    expect(CSS).toContain("overflow-wrap: anywhere");
  });
});
