import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgesProvider } from "../../api/bridges";
import type { Bridges } from "../../api/types";
import { SessionExportDialog } from "./SessionExportDialog";

/**
 * 浮层本身的接线测试：可达性描述、格式切换与保存通道。
 *
 * 字段契约与序列化在 `sessionExport.test.ts`；这里只断言浮层真正负责的事——
 * 读屏用户能听到隐私边界（它在用户选择导出之前就该被读到），以及格式选项
 * 改变的是文件名与内容，而不是另一次构建。
 */

function createBridges(saveText = vi.fn(async () => "/tmp/sessions.json")): Bridges {
  return { dialog: { saveText } } as unknown as Bridges;
}

function renderDialog(
  bridges: Bridges,
  props: Partial<Parameters<typeof SessionExportDialog>[0]> = {}
) {
  const onClose = vi.fn();
  const onSaved = vi.fn();
  render(
    <BridgesProvider bridges={bridges}>
      <SessionExportDialog inputs={[]} days={30} onClose={onClose} onSaved={onSaved} {...props} />
    </BridgesProvider>
  );
  return { onClose, onSaved };
}

describe("SessionExportDialog（会话数据导出浮层）", () => {
  afterEach(() => cleanup());

  it("可访问描述同时包含区间摘要与隐私边界（含 null 语义）", () => {
    renderDialog(createBridges());

    const dialog = screen.getByRole("dialog", { name: "导出会话数据" });
    // 两个 id 都要进 aria-describedby：摘要说「导多少」，隐私句说「导什么、
    // 不导什么」——后者才是用户做选择前最该听到的一句。
    const describedBy = dialog.getAttribute("aria-describedby") ?? "";
    expect(describedBy.split(/\s+/)).toEqual(
      expect.arrayContaining(["session-export-summary", "session-export-privacy"])
    );
    expect(dialog).toHaveAccessibleDescription(/近 30 天 · 0 个会话/);
    expect(dialog).toHaveAccessibleDescription(/不含消息原文/);
    expect(dialog).toHaveAccessibleDescription(/不是 0/);
  });

  it("切到 NDJSON：说明、文件名与保存参数一起变", async () => {
    const user = userEvent.setup();
    const saveText = vi.fn(async () => "/tmp/sessions.ndjson");
    const { onSaved } = renderDialog(createBridges(saveText));

    await user.click(screen.getByRole("tab", { name: "NDJSON" }));

    expect(screen.getByText(/一行一个会话/)).toBeInTheDocument();
    expect(screen.getByText(/cc-analyzer-sessions-\d{4}-\d{2}-\d{2}\.ndjson/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "保存…" }));

    await waitFor(() => expect(saveText).toHaveBeenCalledTimes(1));
    const [fileName, contents, options] = saveText.mock.calls[0] as unknown as [
      string,
      string,
      { filterName: string; extensions: string[] }
    ];
    expect(fileName).toMatch(/^cc-analyzer-sessions-\d{4}-\d{2}-\d{2}\.ndjson$/);
    expect(options).toMatchObject({ filterName: "NDJSON", extensions: ["ndjson"] });
    // 空窗口：零行 NDJSON，不是把元数据写成一行。
    expect(contents).toBe("");
    expect(onSaved).toHaveBeenCalledWith("ndjson");
  });

  it("切到 CSV：说明、文件名与保存参数一起变，内容带 BOM 与表头", async () => {
    const user = userEvent.setup();
    const saveText = vi.fn(async () => "/tmp/sessions.csv");
    const { onSaved } = renderDialog(createBridges(saveText));

    await user.click(screen.getByRole("tab", { name: "CSV" }));

    expect(screen.getByText(/source 之后是 note 与 tags/)).toBeInTheDocument();
    expect(screen.getByText(/cc-analyzer-sessions-\d{4}-\d{2}-\d{2}\.csv/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "保存…" }));

    await waitFor(() => expect(saveText).toHaveBeenCalledTimes(1));
    const [fileName, contents, options] = saveText.mock.calls[0] as unknown as [
      string,
      string,
      { filterName: string; extensions: string[] }
    ];
    expect(fileName).toMatch(/^cc-analyzer-sessions-\d{4}-\d{2}-\d{2}\.csv$/);
    expect(options).toMatchObject({ filterName: "CSV", extensions: ["csv"] });
    // 空窗口：只有表头，没有元数据行；BOM 让 Excel 认 UTF-8。
    expect(contents.startsWith("\uFEFF")).toBe(true);
    const lines = contents.slice(1).split("\r\n").filter((line) => line.length > 0);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.endsWith(",source,note,tags")).toBe(true);
    expect(onSaved).toHaveBeenCalledWith("csv");
  });

  it("JSON 保存走 saveText，内容是可解析的契约文档", async () => {
    const user = userEvent.setup();
    const saveText = vi.fn(async () => "/tmp/sessions.json");
    const { onSaved } = renderDialog(createBridges(saveText));

    await user.click(screen.getByRole("button", { name: "保存…" }));

    await waitFor(() => expect(saveText).toHaveBeenCalledTimes(1));
    // 这个 mock 没带参数类型，调用元组被推断成空；显式取出它实际收到的内容。
    const call = saveText.mock.calls[0] as unknown as [string, string, unknown];
    const contents = call[1] as string;
    const parsed = JSON.parse(contents) as { schema: string; version: number; sessions: unknown[] };
    expect(parsed.schema).toBe("cc-analyzer.sessions");
    expect(parsed.version).toBe(1);
    expect(parsed.sessions).toEqual([]);
    expect(onSaved).toHaveBeenCalledWith("json");
  });

  it("保存抛出异常时留在浮层内、用 role=alert 报错，不调用 onSaved", async () => {
    const user = userEvent.setup();
    const saveText = vi.fn(async () => {
      throw new Error("磁盘满了");
    });
    const { onSaved } = renderDialog(createBridges(saveText));

    await user.click(screen.getByRole("button", { name: "保存…" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("磁盘满了");
    expect(onSaved).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "导出会话数据" })).toBeInTheDocument();
  });
});
