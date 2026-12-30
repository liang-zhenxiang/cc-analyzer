import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LocalStorageSection } from "./LocalStorageSection";
import { formatBytes } from "./localData";
import { estimateLocalStorageBytes } from "./localStorageOverview";

/** 内存 storage：与浏览器 Storage 行为一致的最小实现。 */
function createStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    get length() {
      return data.size;
    },
    key(index: number) {
      return [...data.keys()][index] ?? null;
    },
    getItem(key: string) {
      return data.has(key) ? (data.get(key) as string) : null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
    removeItem(key: string) {
      data.delete(key);
    },
    keys() {
      return [...data.keys()];
    }
  };
}

function rowOf(key: string): HTMLElement {
  const node = document.querySelector<HTMLElement>(
    `[data-probe="local-storage-row"][data-key="${key}"]`
  );
  if (!node) throw new Error(`找不到本机存储行 ${key}`);
  return node;
}

function totalText(): string {
  return document.querySelector<HTMLElement>('[data-probe="local-storage-total"]')?.textContent ?? "";
}

describe("LocalStorageSection", () => {
  it("按分类渲染名称、键名、占用与总计，不显示存储内容与非 cca- 键", () => {
    const noteValue = JSON.stringify({
      notes: { "/secret/path": { note: "机密备注", tags: ["秘密"], updatedAt: 1 } }
    });
    const storage = createStorage({
      "cca-theme": "dark",
      "cca-session-notes-v1": noteValue,
      "cca-unknown-thing": "xyz",
      "not-cca": "keep"
    });
    render(<LocalStorageSection storage={storage} reload={vi.fn()} />);

    expect(screen.getByRole("heading", { name: "本机存储", level: 4 })).toBeInTheDocument();
    expect(screen.getByText(/只列出/)).toHaveTextContent("cca-*");
    expect(screen.getByText(/不包含原始日志与本地归档/)).toBeInTheDocument();

    // 三个非空分类按固定顺序出现，空分类（提醒记录）不显示。
    const groupLabels = [...document.querySelectorAll('[data-probe="local-storage-group"] summary')].map(
      (node) => node.textContent ?? ""
    );
    expect(groupLabels).toHaveLength(3);
    expect(groupLabels[0]).toContain("偏好设置");
    expect(groupLabels[1]).toContain("用户内容");
    expect(groupLabels[2]).toContain("其他");
    expect(screen.queryByText("提醒记录")).toBeNull();

    const totalBytes =
      estimateLocalStorageBytes("cca-theme", "dark") +
      estimateLocalStorageBytes("cca-session-notes-v1", noteValue) +
      estimateLocalStorageBytes("cca-unknown-thing", "xyz");
    expect(totalText()).toBe(`共 3 项 · ${formatBytes(totalBytes)}`);

    const themeRow = rowOf("cca-theme");
    expect(within(themeRow).getByText("主题")).toBeInTheDocument();
    expect(within(themeRow).getByText("cca-theme")).toBeInTheDocument();
    expect(within(themeRow).getByText("26 B")).toBeInTheDocument();

    const notesRow = rowOf("cca-session-notes-v1");
    expect(within(notesRow).getByText("会话备注与标签")).toBeInTheDocument();
    expect(within(notesRow).getByText("cca-session-notes-v1")).toBeInTheDocument();
    expect(within(notesRow).getByText(/按会话路径索引/)).toBeInTheDocument();

    const unknownRow = rowOf("cca-unknown-thing");
    expect(within(unknownRow).getByText("其他本机设置")).toBeInTheDocument();
    expect(within(unknownRow).getByText("cca-unknown-thing")).toBeInTheDocument();

    // 隐私红线：备注内容、路径、值与非 cca- 键都不出现在界面里。
    const body = document.body.textContent ?? "";
    expect(body).not.toContain("机密备注");
    expect(body).not.toContain("秘密");
    expect(body).not.toContain("/secret/path");
    expect(body).not.toContain("not-cca");
    expect(body).not.toContain("dark");
    expect(body).not.toContain("xyz");
  });

  it("没有任何 cca-* 键时显示空态", () => {
    render(<LocalStorageSection storage={createStorage()} reload={vi.fn()} />);

    expect(totalText()).toBe("共 0 项 · 0 B");
    expect(screen.getByText("本机还没有保存任何设置")).toBeInTheDocument();
    expect(document.querySelectorAll('[data-probe="local-storage-group"]')).toHaveLength(0);
  });

  it("重置要行内二次确认：取消 / Esc 不删；确认后只删该项、调用 reload 并保留其他键", async () => {
    const user = userEvent.setup();
    const storage = createStorage({
      "cca-theme": "dark",
      "cca-session-notes-v1": "{}",
      "not-cca": "keep"
    });
    const reload = vi.fn();
    render(<LocalStorageSection storage={storage} reload={reload} />);

    const row = rowOf("cca-theme");
    const trigger = within(row).getByRole("button", { name: "重置" });
    await user.click(trigger);

    expect(within(row).getByText(/确认重置？/)).toBeInTheDocument();
    expect(within(row).getByText(/重置后刷新页面（仅删除这一项）/)).toBeInTheDocument();
    const confirmButton = within(row).getByRole("button", { name: "确认" });
    expect(confirmButton).toHaveFocus();

    // 取消：不删、不刷新，焦点回到「重置」。
    await user.click(within(row).getByRole("button", { name: "取消" }));
    expect(within(row).queryByText(/确认重置？/)).toBeNull();
    expect(storage.getItem("cca-theme")).toBe("dark");
    expect(reload).not.toHaveBeenCalled();
    expect(within(row).getByRole("button", { name: "重置" })).toHaveFocus();

    // Esc 同样取消。
    await user.click(within(row).getByRole("button", { name: "重置" }));
    await user.keyboard("{Escape}");
    expect(within(row).queryByText(/确认重置？/)).toBeNull();
    expect(storage.getItem("cca-theme")).toBe("dark");
    expect(reload).not.toHaveBeenCalled();

    // 确认：只删主题，其他键（含非 cca-）保留，调用注入的 reload。
    await user.click(within(row).getByRole("button", { name: "重置" }));
    await user.click(within(row).getByRole("button", { name: "确认" }));

    expect(storage.getItem("cca-theme")).toBeNull();
    expect(storage.getItem("cca-session-notes-v1")).toBe("{}");
    expect(storage.getItem("not-cca")).toBe("keep");
    expect(reload).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-key="cca-theme"]')).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("已重置「主题」");
    expect(totalText()).toBe("共 1 项 · 44 B");
    // 剩余项仍在。
    expect(rowOf("cca-session-notes-v1")).toBeInTheDocument();
  });

  it("prefix 项聚合显示条数，确认后删除全部匹配键，不碰其他前缀", async () => {
    const user = userEvent.setup();
    const storage = createStorage({
      "cca-limit-alerts:a": "1",
      "cca-limit-alerts:b": "2",
      "cca-anomaly-alerts:2026-01-01": "3",
      "not-cca": "keep"
    });
    const reload = vi.fn();
    render(<LocalStorageSection storage={storage} reload={reload} />);

    const row = rowOf("cca-limit-alerts:");
    expect(within(row).getByText("越线提醒去重记录")).toBeInTheDocument();
    expect(within(row).getByText("cca-limit-alerts:*")).toBeInTheDocument();
    expect(within(row).getByText("2 条 · 76 B")).toBeInTheDocument();

    await user.click(within(row).getByRole("button", { name: "重置" }));
    expect(within(row).getByText(/仅删除这一组匹配键/)).toBeInTheDocument();
    await user.click(within(row).getByRole("button", { name: "确认" }));

    expect(storage.getItem("cca-limit-alerts:a")).toBeNull();
    expect(storage.getItem("cca-limit-alerts:b")).toBeNull();
    expect(storage.getItem("cca-anomaly-alerts:2026-01-01")).toBe("3");
    expect(storage.getItem("not-cca")).toBe("keep");
    expect(reload).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-key="cca-limit-alerts:"]')).toBeNull();
    expect(rowOf("cca-anomaly-alerts:")).toBeInTheDocument();
  });

  it("重新统计会重新扫描 storage 并更新读数", async () => {
    const user = userEvent.setup();
    const storage = createStorage({ "cca-theme": "dark" });
    render(<LocalStorageSection storage={storage} reload={vi.fn()} />);

    expect(totalText()).toBe("共 1 项 · 26 B");
    storage.setItem("cca-saved-searches", "[]");
    await user.click(screen.getByRole("button", { name: "重新统计" }));

    expect(totalText()).toBe("共 2 项 · 66 B");
    expect(rowOf("cca-saved-searches")).toBeInTheDocument();
    expect(screen.getByText("用户内容")).toBeInTheDocument();
  });

  it("storage 不可用时 role=alert 如实报错", () => {
    render(<LocalStorageSection storage={null} reload={vi.fn()} />);

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("无法读取本机存储");
    expect(screen.queryByRole("heading", { name: "本机存储", level: 4 })).toBeInTheDocument();
    expect(document.querySelector('[data-probe="local-storage-total"]')).toBeNull();
    expect(screen.queryByText("本机还没有保存任何设置")).toBeNull();
  });

  it("删除失败时 role=alert 报错、保留该项、不调用 reload", async () => {
    const user = userEvent.setup();
    const storage = createStorage({ "cca-theme": "dark" });
    storage.removeItem = () => {
      throw new Error("QuotaExceededError");
    };
    const reload = vi.fn();
    render(<LocalStorageSection storage={storage} reload={reload} />);

    const row = rowOf("cca-theme");
    await user.click(within(row).getByRole("button", { name: "重置" }));
    await user.click(within(row).getByRole("button", { name: "确认" }));

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("重置「主题」失败");
    expect(reload).not.toHaveBeenCalled();
    expect(rowOf("cca-theme")).toBeInTheDocument();
    expect(storage.getItem("cca-theme")).toBe("dark");
  });
});
