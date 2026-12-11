import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

function renderBar() {
  return render(<Harness />);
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
});
