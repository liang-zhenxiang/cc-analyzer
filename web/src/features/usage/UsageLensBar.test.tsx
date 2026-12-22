import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgesProvider } from "../../api/bridges";
import type { Bridges } from "../../api/types";
import { UsageLensEditor, UsageLensTrigger } from "./UsageLensBar";
import {
  MAX_LENS_NAME_LENGTH,
  MAX_LENS_VIEWS,
  USAGE_SECTIONS,
  applyLensStore,
  createLensView,
  emptyLensStore,
  getLensStore,
  resetUsageLensForTest,
  resolveVisibleSections
} from "./usageLens";
import { USAGE_LENS_FILE_SCHEMA } from "./usageLensTransfer";

/** 入口在页头、编辑区按需挂载——测试用同款受控包装。 */
function Harness() {
  const [editing, setEditing] = useState(false);
  return (
    <>
      <UsageLensTrigger editing={editing} onEditingChange={setEditing} />
      {editing ? <UsageLensEditor onClose={() => setEditing(false)} /> : null}
    </>
  );
}

type BridgeHooks = {
  saveText?: (
    defaultName: string,
    contents: string,
    options: { title: string; filterName: string; extensions: string[] }
  ) => Promise<string | null>;
  openFile?: (options: {
    title: string;
    filterName: string;
    extensions: string[];
  }) => Promise<string | null>;
  readText?: (path: string) => Promise<string>;
};

function makeBridges(hooks: BridgeHooks = {}) {
  const saveText = vi.fn(hooks.saveText ?? (async () => null));
  const openFile = vi.fn(hooks.openFile ?? (async () => null));
  const readText = vi.fn(
    hooks.readText ??
      (async () => {
        throw new Error("missing");
      })
  );
  const bridges = {
    dialog: { saveText, openFile },
    fs: { readText }
  } as unknown as Bridges;
  return { bridges, saveText, openFile, readText };
}

function renderBar(hooks: BridgeHooks = {}) {
  const bridged = makeBridges(hooks);
  const view = render(
    <BridgesProvider bridges={bridged.bridges}>
      <Harness />
    </BridgesProvider>
  );
  return { ...view, ...bridged };
}

function toggleButton(): HTMLElement {
  return document.querySelector('[data-probe="usage-lens-toggle"]') as HTMLElement;
}

function openEditor(user: ReturnType<typeof userEvent.setup>) {
  return user.click(toggleButton());
}

function sectionCheckbox(id: string): HTMLInputElement {
  return document.querySelector(
    `[data-probe="usage-lens-section"][data-section="${id}"]`
  ) as HTMLInputElement;
}

beforeEach(() => {
  localStorage.clear();
  resetUsageLensForTest();
});

afterEach(() => {
  localStorage.clear();
  resetUsageLensForTest();
});

describe("UsageLensBar", () => {
  it("没有激活视角时只有「视角」入口，没有编辑区与退出按钮", () => {
    renderBar();
    expect(toggleButton()).toHaveTextContent("视角");
    expect(document.querySelector('[data-probe="usage-lens-active"]')).toBeNull();
    expect(document.querySelector('[data-probe="usage-lens-editor"]')).toBeNull();
    expect(document.querySelector('[data-probe="usage-lens-exit"]')).toBeNull();
  });

  it("展开编辑区：默认全选、焦点进入名称输入；Esc 收起并把焦点还给「视角」", async () => {
    const user = userEvent.setup();
    renderBar();
    await openEditor(user);

    expect(document.querySelector('[data-probe="usage-lens-editor"]')).not.toBeNull();
    expect(screen.getAllByRole("checkbox")).toHaveLength(USAGE_SECTIONS.length);
    for (const box of screen.getAllByRole("checkbox") as HTMLInputElement[]) {
      expect(box.checked).toBe(true);
    }
    await waitFor(() => expect(screen.getByLabelText("视角名称")).toHaveFocus());

    await user.keyboard("{Escape}");
    expect(document.querySelector('[data-probe="usage-lens-editor"]')).toBeNull();
    await waitFor(() => expect(toggleButton()).toHaveFocus());
  });

  it("新建视角：只勾两块也能保存，保存后立即激活并显示名称", async () => {
    const user = userEvent.setup();
    renderBar();
    await openEditor(user);

    await user.type(screen.getByLabelText("视角名称"), "  只看两块  ");
    for (const section of USAGE_SECTIONS) {
      if (section.id === "kpi" || section.id === "usage-calendar") continue;
      await user.click(sectionCheckbox(section.id));
    }
    await user.click(screen.getByRole("button", { name: "保存为新视角" }));

    const store = getLensStore();
    expect(store.views).toHaveLength(1);
    expect(store.views[0].name).toBe("只看两块");
    expect(store.activeId).toBe(store.views[0].id);
    expect(resolveVisibleSections(store)).toEqual(new Set(["kpi", "usage-calendar"]));
    expect(screen.getByRole("status")).toHaveTextContent("已保存视角「只看两块」");
    expect(document.querySelector('[data-probe="usage-lens-active"]')).toHaveTextContent(
      "只看两块"
    );
    expect(document.querySelector('[data-probe="usage-lens-exit"]')).not.toBeNull();
  });

  it("更新当前视角：改名字与勾选都会落到同一个视角上", async () => {
    applyLensStore(
      createLensView(emptyLensStore(), { name: "原来", sections: ["kpi", "billing"] })
    );
    const user = userEvent.setup();
    renderBar();
    await openEditor(user);

    expect(screen.getByLabelText("视角名称")).toHaveValue("原来");
    await user.clear(screen.getByLabelText("视角名称"));
    await user.type(screen.getByLabelText("视角名称"), "改成");
    await user.click(sectionCheckbox("billing"));
    await user.click(sectionCheckbox("usage-calendar"));
    await user.click(screen.getByRole("button", { name: "更新当前视角" }));

    const store = getLensStore();
    expect(store.views).toHaveLength(1);
    expect(store.views[0].name).toBe("改成");
    expect(store.views[0].sections).toEqual(["kpi", "usage-calendar"]);
    expect(store.activeId).toBe(store.views[0].id);
    expect(screen.getByRole("status")).toHaveTextContent("已更新视角「改成」");
  });

  it("切换已保存的视角：点击列表项即激活，草稿跟着切换", async () => {
    const first = createLensView(emptyLensStore(), { name: "A", sections: ["kpi"] });
    const second = createLensView(first, { name: "B", sections: ["billing"] });
    // createLensView 会激活最新一个；这里先回到 A，验证点击切换。
    applyLensStore({ ...second, activeId: first.activeId });
    const user = userEvent.setup();
    renderBar();
    await openEditor(user);

    const bButton = screen.getByRole("button", { name: /^B/ });
    await user.click(bButton);
    const store = getLensStore();
    expect(store.views.find((view) => view.id === store.activeId)?.name).toBe("B");
    expect(screen.getByLabelText("视角名称")).toHaveValue("B");
    expect(sectionCheckbox("billing").checked).toBe(true);
    expect(sectionCheckbox("kpi").checked).toBe(false);
  });

  it("删除激活中的视角：回到全部板块，编辑区不消失", async () => {
    applyLensStore(createLensView(emptyLensStore(), { name: "A", sections: ["kpi"] }));
    const user = userEvent.setup();
    renderBar();
    await openEditor(user);

    await user.click(screen.getByRole("button", { name: "删除视角「A」" }));
    const store = getLensStore();
    expect(store.views).toEqual([]);
    expect(store.activeId).toBeNull();
    expect(document.querySelector('[data-probe="usage-lens-editor"]')).not.toBeNull();
    expect(document.body).toHaveTextContent("还没有。勾选板块");
    expect(document.querySelector('[data-probe="usage-lens-active"]')).toBeNull();
  });

  it("「退出视角」与编辑区的「全部板块」都回到全部板块", async () => {
    applyLensStore(createLensView(emptyLensStore(), { name: "A", sections: ["kpi"] }));
    const user = userEvent.setup();
    renderBar();

    await user.click(screen.getByRole("button", { name: "退出视角" }));
    expect(getLensStore().activeId).toBeNull();
    expect(document.querySelector('[data-probe="usage-lens-active"]')).toBeNull();

    await openEditor(user);
    // 重新激活一个视角，再用编辑区的「全部板块」退出。
    await user.click(screen.getByRole("button", { name: /^A/ }));
    expect(getLensStore().activeId).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "全部板块" }));
    expect(getLensStore().activeId).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("已退出视角");
  });

  it("名字为空或超过 24 字时拒绝保存并给出错误", async () => {
    const user = userEvent.setup();
    renderBar();
    await openEditor(user);

    await user.click(screen.getByRole("button", { name: "保存为新视角" }));
    expect(screen.getByRole("alert")).toHaveTextContent(`1–${MAX_LENS_NAME_LENGTH}`);

    const input = screen.getByLabelText("视角名称") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "名".repeat(MAX_LENS_NAME_LENGTH + 1) } });
    await user.click(screen.getByRole("button", { name: "保存为新视角" }));
    expect(screen.getByRole("alert")).toHaveTextContent(`1–${MAX_LENS_NAME_LENGTH}`);
    expect(getLensStore().views).toEqual([]);
  });

  it(`已保存 ${MAX_LENS_VIEWS} 个视角时拒绝新建`, async () => {
    let store = emptyLensStore();
    for (let index = 0; index < MAX_LENS_VIEWS; index += 1) {
      store = createLensView(store, { name: `视角 ${index}`, sections: ["kpi"] });
    }
    applyLensStore(store);
    const user = userEvent.setup();
    renderBar();
    await openEditor(user);

    await user.type(screen.getByLabelText("视角名称"), "再来一个");
    await user.click(screen.getByRole("button", { name: "保存为新视角" }));
    expect(screen.getByRole("alert")).toHaveTextContent(`最多保存 ${MAX_LENS_VIEWS} 个视角`);
    expect(getLensStore().views).toHaveLength(MAX_LENS_VIEWS);
  });

  it("保存空视角（一块都没勾）是合法的，页面由空态接管", async () => {
    const user = userEvent.setup();
    renderBar();
    await openEditor(user);

    await user.type(screen.getByLabelText("视角名称"), "空的");
    for (const section of USAGE_SECTIONS) {
      await user.click(sectionCheckbox(section.id));
    }
    await user.click(screen.getByRole("button", { name: "保存为新视角" }));

    expect(resolveVisibleSections(getLensStore())).toEqual(new Set());
    expect(screen.getByRole("status")).toHaveTextContent("已保存视角「空的」");
  });

  it("没有保存的视角时导出按钮禁用并说明原因，导入仍可用", async () => {
    const user = userEvent.setup();
    renderBar();
    await openEditor(user);

    const exportButton = screen.getByRole("button", { name: "导出视角…" });
    expect(exportButton).toBeDisabled();
    expect(exportButton).toHaveAttribute("title", "还没有保存的视角");
    expect(screen.getByRole("button", { name: "导入视角…" })).toBeEnabled();
  });

  it("导出视角：成功提示，文件只含视角名与页面顺序的板块", async () => {
    applyLensStore(
      createLensView(emptyLensStore(), {
        name: "只看成本",
        sections: ["usage-calendar", "removed", "kpi"]
      })
    );
    const user = userEvent.setup();
    const { saveText } = renderBar({
      saveText: async () => "/Users/me/secret/views.json"
    });
    await openEditor(user);
    await user.click(screen.getByRole("button", { name: "导出视角…" }));

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("已导出 1 个视角"));
    expect(saveText).toHaveBeenCalledTimes(1);
    const [defaultName, contents, options] = saveText.mock.calls[0] as [
      string,
      string,
      { title: string; filterName: string; extensions: string[] }
    ];
    expect(defaultName).toMatch(/^cc-analyzer-usage-lenses-\d{4}-\d{2}-\d{2}\.json$/);
    expect(options).toEqual({
      title: "导出保存的视角",
      filterName: "JSON",
      extensions: ["json"]
    });
    const doc = JSON.parse(contents) as {
      schema: string;
      version: number;
      views: Array<{ name: string; sections: string[] }>;
    };
    expect(doc.schema).toBe(USAGE_LENS_FILE_SCHEMA);
    expect(doc.version).toBe(1);
    expect(doc.views).toEqual([{ name: "只看成本", sections: ["kpi", "usage-calendar"] }]);
    expect(contents).not.toContain('"id"');
    expect(contents).not.toContain("activeId");
    expect(contents).not.toContain("/Users/me");
  });

  it("导出取消不报错、不显示提示", async () => {
    applyLensStore(createLensView(emptyLensStore(), { name: "A", sections: ["kpi"] }));
    const user = userEvent.setup();
    const { saveText } = renderBar({ saveText: async () => null });
    await openEditor(user);
    await user.click(screen.getByRole("button", { name: "导出视角…" }));

    await waitFor(() => expect(saveText).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "导出视角…" })).toBeEnabled());
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("导出失败用 role=alert 且不泄露本机绝对路径", async () => {
    applyLensStore(createLensView(emptyLensStore(), { name: "A", sections: ["kpi"] }));
    const user = userEvent.setup();
    renderBar({
      saveText: async () => {
        throw new Error("EACCES /Users/me/secret/views.json");
      }
    });
    await openEditor(user);
    await user.click(screen.getByRole("button", { name: "导出视角…" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("导出失败");
    expect(alert).not.toHaveTextContent("/Users/me");
    expect(getLensStore().views).toHaveLength(1);
  });

  it("导入成功：读数准确、列表刷新、不激活、同名不覆盖", async () => {
    applyLensStore({
      views: [{ id: "lens-a", name: "已有", sections: ["kpi"] }],
      activeId: null
    });
    const contents = JSON.stringify({
      schema: USAGE_LENS_FILE_SCHEMA,
      version: 1,
      exportedAt: "2026-12-22T08:09:10.000Z",
      views: [
        { name: "已有", sections: ["billing"] },
        { name: "新视角", sections: ["usage-calendar", "kpi", "removed"] }
      ]
    });
    const user = userEvent.setup();
    const { openFile, readText } = renderBar({
      openFile: async () => "/Users/me/secret/views.json",
      readText: async () => contents
    });
    await openEditor(user);
    await user.click(screen.getByRole("button", { name: "导入视角…" }));

    await waitFor(() =>
      expect(
        document.querySelector('[data-probe="usage-lens-import-readout"]')
      ).toHaveTextContent("新增 1 · 已存在 1 · 跳过 0")
    );
    expect(openFile).toHaveBeenCalledWith({
      title: "导入保存的视角",
      filterName: "JSON",
      extensions: ["json"]
    });
    expect(readText).toHaveBeenCalledWith("/Users/me/secret/views.json");
    const store = getLensStore();
    expect(store.views.map((view) => ({ name: view.name, sections: view.sections }))).toEqual([
      { name: "已有", sections: ["kpi"] },
      { name: "新视角", sections: ["kpi", "usage-calendar"] }
    ]);
    expect(store.activeId).toBeNull();
    expect(document.querySelector('[data-probe="usage-lens-active"]')).toBeNull();
    expect(document.querySelectorAll('[data-probe="usage-lens-view"]')).toHaveLength(2);
  });

  it("导入坏文件：role=alert 报错、不改现有视角、不泄露路径", async () => {
    applyLensStore(createLensView(emptyLensStore(), { name: "保留", sections: ["kpi"] }));
    const before = getLensStore();
    const user = userEvent.setup();
    renderBar({
      openFile: async () => "/Users/me/secret/broken.json",
      readText: async () => JSON.stringify({ schema: "not-ours", version: 1, views: [] })
    });
    await openEditor(user);
    await user.click(screen.getByRole("button", { name: "导入视角…" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("导入失败");
    expect(alert).toHaveTextContent("broken.json");
    expect(alert).toHaveTextContent("schema");
    expect(alert).not.toHaveTextContent("/Users/me");
    expect(getLensStore()).toBe(before);
  });

  it("导入取消不报错、不读文件", async () => {
    const user = userEvent.setup();
    const { openFile, readText } = renderBar({ openFile: async () => null });
    await openEditor(user);
    await user.click(screen.getByRole("button", { name: "导入视角…" }));

    await waitFor(() => expect(openFile).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "导入视角…" })).toBeEnabled());
    expect(readText).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("导入跳过原因可展开查看，读数如实统计跳过数", async () => {
    const contents = JSON.stringify({
      schema: USAGE_LENS_FILE_SCHEMA,
      version: 1,
      views: [
        { name: "有效", sections: ["kpi"] },
        { name: "名".repeat(MAX_LENS_NAME_LENGTH + 1), sections: ["kpi"] },
        { name: "只有未知", sections: ["gone"] },
        { name: "有效", sections: ["billing"] }
      ]
    });
    const user = userEvent.setup();
    renderBar({
      openFile: async () => "/Users/me/views.json",
      readText: async () => contents
    });
    await openEditor(user);
    await user.click(screen.getByRole("button", { name: "导入视角…" }));

    await waitFor(() =>
      expect(
        document.querySelector('[data-probe="usage-lens-import-readout"]')
      ).toHaveTextContent("新增 1 · 已存在 0 · 跳过 3")
    );
    const details = document.querySelector(
      '[data-probe="usage-lens-import-skipped"]'
    ) as HTMLDetailsElement;
    expect(details).not.toBeNull();
    expect(details.querySelector("summary")).toHaveTextContent("查看跳过原因（3）");
    expect(details).toHaveTextContent(`超过 ${MAX_LENS_NAME_LENGTH} 字`);
    expect(details).toHaveTextContent("没有可识别的板块");
    expect(details).toHaveTextContent("与文件内前面的视角重名");
    expect(details.open).toBe(false);
    await user.click(details.querySelector("summary") as HTMLElement);
    expect(details.open).toBe(true);
  });

  it("达到上限后停止新增并如实提示未导入数量", async () => {
    let store = emptyLensStore();
    for (let index = 0; index < MAX_LENS_VIEWS - 1; index += 1) {
      store = createLensView(store, { name: `已有 ${index}`, sections: ["kpi"] });
    }
    applyLensStore(store);
    const contents = JSON.stringify({
      schema: USAGE_LENS_FILE_SCHEMA,
      version: 1,
      views: [
        { name: "新一", sections: ["kpi"] },
        { name: "新二", sections: ["billing"] }
      ]
    });
    const user = userEvent.setup();
    renderBar({
      openFile: async () => "/Users/me/views.json",
      readText: async () => contents
    });
    await openEditor(user);
    await user.click(screen.getByRole("button", { name: "导入视角…" }));

    await waitFor(() =>
      expect(
        document.querySelector('[data-probe="usage-lens-import-readout"]')
      ).toHaveTextContent("新增 1 · 已存在 0 · 跳过 0")
    );
    expect(
      document.querySelector('[data-probe="usage-lens-import-overflow"]')
    ).toHaveTextContent(`已达 ${MAX_LENS_VIEWS} 个上限，另有 1 个未导入`);
    expect(getLensStore().views).toHaveLength(MAX_LENS_VIEWS);
  });
});
