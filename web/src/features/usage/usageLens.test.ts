import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LENS_STORAGE_KEY,
  MAX_LENS_NAME_LENGTH,
  MAX_LENS_VIEWS,
  USAGE_SECTIONS,
  applyLensStore,
  createLensView,
  deleteLensView,
  emptyLensStore,
  getLensStore,
  parseLensStore,
  readLensStore,
  resetUsageLensForTest,
  resolveVisibleSections,
  setActiveLens,
  subscribeLens,
  updateLensView,
  writeLensStore,
  type LensStore
} from "./usageLens";

const knownIds = USAGE_SECTIONS.map((section) => section.id);

function stored(raw: unknown): void {
  localStorage.setItem(LENS_STORAGE_KEY, JSON.stringify(raw));
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetUsageLensForTest();
});

describe("usageLens 存储与校验", () => {
  it("没有存储时是「没有视角」，页面可见集合为 null（显示全部）", () => {
    const store = readLensStore();
    expect(store).toEqual({ views: [], activeId: null });
    expect(resolveVisibleSections(store)).toBeNull();
  });

  it("坏 JSON 当作空 store，不抛错", () => {
    localStorage.setItem(LENS_STORAGE_KEY, "{not-json");
    expect(readLensStore()).toEqual(emptyLensStore());
  });

  it("形状不对的 JSON 逐项丢弃（views 不是数组 / 条目不是对象）", () => {
    expect(parseLensStore(null)).toEqual(emptyLensStore());
    expect(parseLensStore([])).toEqual(emptyLensStore());
    expect(parseLensStore({ views: "nope" })).toEqual(emptyLensStore());
    expect(parseLensStore({ views: [null, 3, "x", { id: 1, name: "x" }] })).toEqual(
      emptyLensStore()
    );
  });

  it("未知板块 id 被过滤，重复 id 去重，顺序保留第一次出现", () => {
    stored({
      views: [
        {
          id: "lens-a",
          name: "  只看成本  ",
          sections: ["cost-heatmap", "removed-section", "kpi", "cost-heatmap"]
        }
      ],
      activeId: "lens-a"
    });
    const store = readLensStore();
    expect(store.views).toEqual([
      { id: "lens-a", name: "只看成本", sections: ["cost-heatmap", "kpi"] }
    ]);
    expect(resolveVisibleSections(store)).toEqual(new Set(["cost-heatmap", "kpi"]));
  });

  it("activeId 指向不存在的视角时折成 null", () => {
    stored({
      views: [{ id: "lens-a", name: "A", sections: ["kpi"] }],
      activeId: "lens-missing"
    });
    expect(readLensStore().activeId).toBeNull();
  });

  it("名字读入时 trim 并截到 24 字；空名字的条目被丢弃；重复 id 只留第一个", () => {
    stored({
      views: [
        { id: "lens-a", name: "   ", sections: ["kpi"] },
        { id: "lens-b", name: `  ${"名".repeat(30)}  `, sections: ["kpi"] },
        { id: "lens-b", name: "后到的重复 id", sections: ["kpi"] }
      ],
      activeId: "lens-b"
    });
    const store = readLensStore();
    expect(store.views).toHaveLength(1);
    expect(store.views[0].id).toBe("lens-b");
    expect(store.views[0].name).toBe("名".repeat(MAX_LENS_NAME_LENGTH));
    expect(store.activeId).toBe("lens-b");
  });

  it(`最多保留 ${MAX_LENS_VIEWS} 个视角`, () => {
    stored({
      views: Array.from({ length: MAX_LENS_VIEWS + 3 }, (_, index) => ({
        id: `lens-${index}`,
        name: `视角 ${index}`,
        sections: ["kpi"]
      })),
      activeId: "lens-0"
    });
    expect(readLensStore().views).toHaveLength(MAX_LENS_VIEWS);
  });

  it("写入后能原样读回；写失败不抛", () => {
    const store = createLensView(emptyLensStore(), {
      name: "只看消耗",
      sections: ["kpi", "usage-calendar"]
    });
    writeLensStore(store);
    expect(readLensStore()).toEqual(store);

    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    expect(() => writeLensStore(store)).not.toThrow();
  });

  it("读存储失败时回退为空 store，不抛", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    expect(readLensStore()).toEqual(emptyLensStore());
  });
});

describe("usageLens 视角操作", () => {
  it("创建：trim 名字、生成唯一 id、立即激活、板块去重并过滤未知项", () => {
    const store = createLensView(emptyLensStore(), {
      name: "  只看成本  ",
      sections: ["cost-heatmap", "kpi", "nope", "cost-heatmap"]
    });
    expect(store.views).toHaveLength(1);
    expect(store.views[0].name).toBe("只看成本");
    expect(store.views[0].sections).toEqual(["cost-heatmap", "kpi"]);
    expect(store.activeId).toBe(store.views[0].id);
    expect(resolveVisibleSections(store)).toEqual(new Set(["cost-heatmap", "kpi"]));
  });

  it("创建允许一个板块都不勾（页面显示如实空态）", () => {
    const store = createLensView(emptyLensStore(), { name: "空视角", sections: [] });
    expect(store.views[0].sections).toEqual([]);
    expect(resolveVisibleSections(store)).toEqual(new Set());
  });

  it("创建拒绝空名字与超过 24 字的名字（原样返回）", () => {
    const base = emptyLensStore();
    expect(createLensView(base, { name: "   ", sections: ["kpi"] })).toBe(base);
    expect(
      createLensView(base, { name: "名".repeat(MAX_LENS_NAME_LENGTH + 1), sections: ["kpi"] })
    ).toBe(base);
    // 恰好 24 字是合法的。
    expect(
      createLensView(base, { name: "名".repeat(MAX_LENS_NAME_LENGTH), sections: ["kpi"] }).views
    ).toHaveLength(1);
  });

  it("已达上限时拒绝创建", () => {
    let store = emptyLensStore();
    for (let index = 0; index < MAX_LENS_VIEWS; index += 1) {
      store = createLensView(store, { name: `视角 ${index}`, sections: ["kpi"] });
    }
    const full = store;
    expect(createLensView(full, { name: "再来一个", sections: ["kpi"] })).toBe(full);
  });

  it("允许重名，但 id 各不相同", () => {
    let store = createLensView(emptyLensStore(), { name: "同名", sections: ["kpi"] });
    store = createLensView(store, { name: "同名", sections: ["billing"] });
    expect(store.views.map((view) => view.name)).toEqual(["同名", "同名"]);
    expect(new Set(store.views.map((view) => view.id)).size).toBe(2);
    expect(knownIds.length).toBeGreaterThan(0);
  });

  it("更新：只改传入的字段，保持激活状态；未知 id / 坏名字原样返回", () => {
    let store = createLensView(emptyLensStore(), { name: "原来", sections: ["kpi"] });
    const id = store.views[0].id;
    store = updateLensView(store, id, { name: "  改名  " });
    expect(store.views[0]).toMatchObject({ id, name: "改名", sections: ["kpi"] });
    expect(store.activeId).toBe(id);

    store = updateLensView(store, id, { sections: ["usage-calendar", "usage-calendar"] });
    expect(store.views[0].sections).toEqual(["usage-calendar"]);

    const before = store;
    expect(updateLensView(store, "missing", { name: "x" })).toBe(before);
    expect(updateLensView(store, id, { name: "" })).toBe(before);
    expect(
      updateLensView(store, id, { name: "名".repeat(MAX_LENS_NAME_LENGTH + 1) })
    ).toBe(before);
  });

  it("删除：移除对应视角；删掉激活中的那个时回到全部板块", () => {
    let store = createLensView(emptyLensStore(), { name: "A", sections: ["kpi"] });
    store = createLensView(store, { name: "B", sections: ["billing"] });
    const active = store.activeId!;

    store = deleteLensView(store, "missing");
    expect(store.views).toHaveLength(2);

    store = deleteLensView(store, active);
    expect(store.views.map((view) => view.name)).toEqual(["A"]);
    expect(store.activeId).toBeNull();
    expect(resolveVisibleSections(store)).toBeNull();
  });

  it("删除非激活视角不影响当前激活项", () => {
    let store = createLensView(emptyLensStore(), { name: "A", sections: ["kpi"] });
    store = createLensView(store, { name: "B", sections: ["billing"] });
    const active = store.activeId!;
    const inactive = store.views.find((view) => view.id !== active)!;
    store = deleteLensView(store, inactive.id);
    expect(store.activeId).toBe(active);
  });

  it("setActiveLens：只接受存在的 id；null 退出视角", () => {
    const store = createLensView(emptyLensStore(), { name: "A", sections: ["kpi"] });
    const id = store.views[0].id;
    expect(setActiveLens(store, "missing")).toBe(store);
    expect(setActiveLens(store, null)).toEqual({ views: store.views, activeId: null });
    expect(setActiveLens(setActiveLens(store, null), id).activeId).toBe(id);
  });

  it("applyLensStore 广播变化，订阅者立刻读到新 store", () => {
    const seen: LensStore[] = [];
    const unsubscribe = subscribeForTest(() => seen.push(getLensStore()));
    const next = createLensView(getLensStore(), { name: "A", sections: ["kpi"] });
    applyLensStore(next);
    unsubscribe();
    expect(seen).toHaveLength(1);
    expect(seen[0].activeId).toBe(next.activeId);
    expect(JSON.parse(localStorage.getItem(LENS_STORAGE_KEY) ?? "null")).toEqual(next);
  });
});

/** 从模块里取订阅函数的小包装——避免在测试顶部再加一条 import。 */
function subscribeForTest(listener: () => void): () => void {
  return subscribeLens(listener);
}
