import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridges } from "../../api/types";
import {
  MAX_LENS_NAME_LENGTH,
  MAX_LENS_VIEWS,
  applyLensStore,
  getLensStore,
  resetUsageLensForTest,
  subscribeLens,
  type LensStore
} from "./usageLens";
import {
  USAGE_LENS_FILE_SCHEMA,
  USAGE_LENS_FILE_VERSION,
  mergeUsageLenses,
  parseUsageLensFile,
  readUsageLensesFile,
  serializeUsageLenses,
  usageLensFileName,
  writeUsageLensesFile
} from "./usageLensTransfer";

const NOW = new Date("2026-12-22T08:09:10.000Z");

beforeEach(() => {
  localStorage.clear();
  resetUsageLensForTest();
});

afterEach(() => {
  localStorage.clear();
  resetUsageLensForTest();
});

function lensDoc(views: unknown[]): string {
  return JSON.stringify({
    schema: USAGE_LENS_FILE_SCHEMA,
    version: USAGE_LENS_FILE_VERSION,
    exportedAt: NOW.toISOString(),
    views
  });
}

describe("usageLensTransfer · 序列化", () => {
  it("只含 name / sections：不含 id、activeId、路径；2 空格缩进 + 末尾换行", () => {
    const store: LensStore = {
      views: [
        {
          id: "lens-secret-id",
          name: "  只看成本  ",
          sections: ["usage-calendar", "removed", "kpi", "usage-calendar"]
        },
        { id: "lens-empty", name: "空视角", sections: [] },
        { id: "lens-b", name: "Z 后存的", sections: ["billing"] },
        { id: "lens-a", name: "A 后存的", sections: ["kpi"] }
      ],
      activeId: "lens-secret-id"
    };

    const text = serializeUsageLenses(store, NOW);
    expect(text.endsWith("\n")).toBe(true);
    expect(text).toContain('\n  "schema"');

    const doc = JSON.parse(text) as {
      schema: string;
      version: number;
      exportedAt: string;
      views: Array<{ name: string; sections: string[] }>;
    };
    expect(Object.keys(doc)).toEqual(["schema", "version", "exportedAt", "views"]);
    expect(doc.schema).toBe(USAGE_LENS_FILE_SCHEMA);
    expect(doc.version).toBe(USAGE_LENS_FILE_VERSION);
    expect(doc.exportedAt).toBe(NOW.toISOString());
    // 视角按存储顺序，不按名字排序；板块过滤未知、去重并按页面顺序。
    expect(doc.views).toEqual([
      { name: "只看成本", sections: ["kpi", "usage-calendar"] },
      { name: "空视角", sections: [] },
      { name: "Z 后存的", sections: ["billing"] },
      { name: "A 后存的", sections: ["kpi"] }
    ]);
    for (const view of doc.views) {
      expect(Object.keys(view)).toEqual(["name", "sections"]);
    }
    expect(text).not.toContain("lens-secret-id");
    expect(text).not.toContain('"id"');
    expect(text).not.toContain("activeId");
    expect(text).not.toContain("/Users/");
    expect(text).not.toContain(".jsonl");
  });

  it("板块输入顺序不同，序列化结果逐字节相同", () => {
    const a = serializeUsageLenses(
      {
        views: [
          {
            id: "lens-1",
            name: "同名",
            sections: ["usage-calendar", "kpi", "billing"]
          }
        ],
        activeId: null
      },
      NOW
    );
    const b = serializeUsageLenses(
      {
        views: [
          {
            id: "lens-2",
            name: "同名",
            sections: ["billing", "usage-calendar", "kpi"]
          }
        ],
        activeId: null
      },
      NOW
    );
    expect(a).toBe(b);
  });

  it("序列化 → 解析往返一致", () => {
    const store: LensStore = {
      views: [
        { id: "lens-1", name: "只看成本", sections: ["kpi", "usage-calendar"] },
        { id: "lens-2", name: "空视角", sections: [] }
      ],
      activeId: "lens-1"
    };
    const text = serializeUsageLenses(store, NOW);
    const parsed = parseUsageLensFile(text);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.skipped).toEqual([]);
    expect(parsed.views).toEqual([
      { name: "只看成本", sections: ["kpi", "usage-calendar"] },
      { name: "空视角", sections: [] }
    ]);
    expect(serializeUsageLenses({ views: store.views, activeId: null }, NOW)).toBe(text);
  });

  it("默认文件名带本地日历日并补零", () => {
    expect(usageLensFileName(new Date(2026, 11, 22, 10, 0, 0))).toBe(
      "cc-analyzer-usage-lenses-2026-12-22.json"
    );
    expect(usageLensFileName(new Date(2026, 0, 5, 10, 0, 0))).toBe(
      "cc-analyzer-usage-lenses-2026-01-05.json"
    );
  });
});

describe("usageLensTransfer · 文件级拒收", () => {
  it.each([
    ["坏 JSON", "{not json", "JSON"],
    ["顶层数组", "[]", "顶层"],
    ["顶层字符串", '"hello"', "顶层"],
    ["schema 不符", JSON.stringify({ schema: "other", version: 1, views: [] }), "schema"],
    [
      "version 不符并写明实际版本",
      JSON.stringify({ schema: USAGE_LENS_FILE_SCHEMA, version: 2, views: [] }),
      "（文件为 2）"
    ],
    [
      "version 缺失",
      JSON.stringify({ schema: USAGE_LENS_FILE_SCHEMA, views: [] }),
      "版本"
    ],
    [
      "views 缺失",
      JSON.stringify({ schema: USAGE_LENS_FILE_SCHEMA, version: 1 }),
      "views"
    ],
    [
      "views 不是数组",
      JSON.stringify({ schema: USAGE_LENS_FILE_SCHEMA, version: 1, views: {} }),
      "views"
    ]
  ])("整体拒收且不抛错：%s", (_name, text, needle) => {
    let result: ReturnType<typeof parseUsageLensFile> | undefined;
    expect(() => {
      result = parseUsageLensFile(text);
    }).not.toThrow();
    expect(result?.ok).toBe(false);
    if (!result || result.ok) return;
    expect(result.error).toContain(needle);
  });
});

describe("usageLensTransfer · 单条跳过与过滤", () => {
  it("逐条跳过非法视角并给出中文原因，合法视角照常返回", () => {
    const longName = "名".repeat(MAX_LENS_NAME_LENGTH + 1);
    const text = lensDoc([
      null,
      "not-an-object",
      { name: 123, sections: ["kpi"] },
      { name: "   ", sections: ["kpi"] },
      { name: longName, sections: ["kpi"] },
      { name: "坏 sections", sections: "kpi" },
      { name: "只有未知", sections: ["removed", "nope"] },
      { name: "只有非字符串", sections: [1, null] },
      { name: "空视角", sections: [] },
      { name: "  合法  ", sections: ["usage-calendar", "removed", "kpi", "usage-calendar"] },
      { name: "合法", sections: ["billing"] }
    ]);

    const parsed = parseUsageLensFile(text);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.views).toEqual([
      { name: "空视角", sections: [] },
      { name: "合法", sections: ["kpi", "usage-calendar"] }
    ]);
    const reasons = parsed.skipped.map((entry) => entry.reason);
    expect(reasons.filter((reason) => reason === "条目不是对象")).toHaveLength(2);
    expect(reasons).toContain("视角名不是字符串");
    expect(reasons).toContain("视角名为空");
    expect(reasons).toContain(`视角名超过 ${MAX_LENS_NAME_LENGTH} 字`);
    expect(reasons).toContain("sections 不是数组");
    expect(reasons.filter((reason) => reason === "没有可识别的板块")).toHaveLength(2);
    expect(reasons).toContain("与文件内前面的视角重名");
    expect(parsed.skipped.find((entry) => entry.reason.includes("超过"))?.name).toBe(longName);
  });

  it("未知板块 id 被过滤，剩下的按页面顺序输出；空数组是合法视角", () => {
    const parsed = parseUsageLensFile(
      lensDoc([{ name: "混合", sections: ["nope", "billing", "kpi", "billing", "usage-calendar"] }])
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.views).toEqual([
      { name: "混合", sections: ["billing", "kpi", "usage-calendar"] }
    ]);
    expect(parsed.skipped).toEqual([]);
  });

  it("文件内重名区分大小写：Lens 与 lens 都保留，重复的第二条跳过", () => {
    const parsed = parseUsageLensFile(
      lensDoc([
        { name: "Lens", sections: ["kpi"] },
        { name: "lens", sections: ["billing"] },
        { name: " Lens ", sections: ["usage-calendar"] }
      ])
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.views.map((view) => view.name)).toEqual(["Lens", "lens"]);
    expect(parsed.skipped).toEqual([{ name: "Lens", reason: "与文件内前面的视角重名" }]);
  });
});

describe("usageLensTransfer · 合并", () => {
  it("同名不覆盖、新视角追加、activeId 不变、不改原对象", () => {
    const store: LensStore = {
      views: [{ id: "lens-existing", name: "已有", sections: ["kpi"] }],
      activeId: "lens-existing"
    };
    const incoming = [
      { name: "已有", sections: ["billing"] },
      { name: " 新视角 ", sections: ["usage-calendar", "kpi", "removed"] },
      { name: "已有", sections: [] }
    ];
    const storeBefore = JSON.parse(JSON.stringify(store));
    const incomingBefore = JSON.parse(JSON.stringify(incoming));

    const result = mergeUsageLenses(store, incoming);
    expect(result.added).toBe(1);
    expect(result.existing).toBe(2);
    expect(result.skipped).toBe(0);
    expect(result.overflow).toBe(0);
    expect(result.store.views).toHaveLength(2);
    expect(result.store.views[0]).toEqual({
      id: "lens-existing",
      name: "已有",
      sections: ["kpi"]
    });
    expect(result.store.views[1].name).toBe("新视角");
    expect(result.store.views[1].sections).toEqual(["kpi", "usage-calendar"]);
    expect(result.store.views[1].id).not.toBe("lens-existing");
    expect(result.store.activeId).toBe("lens-existing");

    expect(JSON.parse(JSON.stringify(store))).toEqual(storeBefore);
    expect(JSON.parse(JSON.stringify(incoming))).toEqual(incomingBefore);
  });

  it("同名区分大小写：Lens 与 lens 算两个视角", () => {
    const store: LensStore = {
      views: [{ id: "lens-1", name: "Lens", sections: ["kpi"] }],
      activeId: null
    };
    const result = mergeUsageLenses(store, [{ name: "lens", sections: ["billing"] }]);
    expect(result.added).toBe(1);
    expect(result.existing).toBe(0);
    expect(result.store.views.map((view) => view.name)).toEqual(["Lens", "lens"]);
  });

  it("新增视角 id 彼此唯一，且不与已有 id 冲突", () => {
    const store: LensStore = {
      views: [{ id: "lens-1", name: "已有", sections: ["kpi"] }],
      activeId: null
    };
    const result = mergeUsageLenses(store, [
      { name: "A", sections: ["kpi"] },
      { name: "B", sections: ["billing"] },
      { name: "C", sections: [] }
    ]);
    expect(result.added).toBe(3);
    const ids = result.store.views.map((view) => view.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("lens-1");
  });

  it("没有新增时返回原 store 引用；applyLensStore 一次只通知一次", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeLens(listener);

    const store: LensStore = {
      views: [{ id: "lens-1", name: "已有", sections: ["kpi"] }],
      activeId: null
    };
    const noChange = mergeUsageLenses(store, [{ name: "已有", sections: ["billing"] }]);
    expect(noChange.store).toBe(store);
    expect(listener).not.toHaveBeenCalled();

    const changed = mergeUsageLenses(store, [
      { name: "新一", sections: ["kpi"] },
      { name: "新二", sections: ["billing"] }
    ]);
    expect(listener).not.toHaveBeenCalled();
    applyLensStore(changed.store);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getLensStore().views).toHaveLength(3);
    expect(JSON.parse(localStorage.getItem("cca-usage-lens-v1") ?? "null")).toEqual(
      changed.store
    );
    unsubscribe();
  });

  it(`达到 ${MAX_LENS_VIEWS} 个上限后停止新增，其余计入 overflow`, () => {
    const views = Array.from({ length: MAX_LENS_VIEWS }, (_, index) => ({
      id: `lens-${index}`,
      name: `已有 ${index}`,
      sections: ["kpi"]
    }));
    const store: LensStore = { views, activeId: "lens-0" };
    const result = mergeUsageLenses(store, [
      { name: "已有 0", sections: ["billing"] },
      { name: "新一", sections: ["kpi"] },
      { name: "新二", sections: ["billing"] }
    ]);
    expect(result.added).toBe(0);
    expect(result.existing).toBe(1);
    expect(result.overflow).toBe(2);
    expect(result.store).toBe(store);
    expect(result.store.activeId).toBe("lens-0");
  });

  it("剩余空位不足时只补满，其余计入 overflow", () => {
    const views = Array.from({ length: MAX_LENS_VIEWS - 1 }, (_, index) => ({
      id: `lens-${index}`,
      name: `已有 ${index}`,
      sections: ["kpi"]
    }));
    const store: LensStore = { views, activeId: null };
    const result = mergeUsageLenses(store, [
      { name: "新一", sections: ["kpi"] },
      { name: "新二", sections: ["billing"] },
      { name: "新三", sections: [] }
    ]);
    expect(result.added).toBe(1);
    expect(result.overflow).toBe(2);
    expect(result.store.views).toHaveLength(MAX_LENS_VIEWS);
    expect(result.store.views[result.store.views.length - 1].name).toBe("新一");
  });

  it("防御性跳过非法 incoming 条目", () => {
    const store: LensStore = { views: [], activeId: null };
    const result = mergeUsageLenses(store, [
      null,
      { name: 123, sections: [] },
      { name: "   ", sections: [] },
      { name: "名".repeat(MAX_LENS_NAME_LENGTH + 1), sections: [] },
      { name: "坏 sections", sections: "kpi" },
      { name: "只有未知", sections: ["gone"] }
    ] as unknown as Array<{ name: string; sections: string[] }>);
    expect(result.added).toBe(0);
    expect(result.skipped).toBe(6);
    expect(result.store).toBe(store);
  });
});

function fakeBridges(
  overrides: {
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
  } = {}
) {
  const saveText = vi.fn(overrides.saveText ?? (async () => null));
  const openFile = vi.fn(overrides.openFile ?? (async () => null));
  const readText = vi.fn(
    overrides.readText ??
      (async () => {
        throw new Error("missing");
      })
  );
  const bridges = {
    dialog: { saveText, openFile },
    fs: { readText }
  } as unknown as Pick<Bridges, "dialog" | "fs">;
  return { bridges, saveText, openFile, readText };
}

describe("usageLensTransfer · 桥接读写", () => {
  const store: LensStore = {
    views: [
      { id: "lens-1", name: "只看成本", sections: ["kpi", "usage-calendar"] },
      { id: "lens-2", name: "只看账单", sections: ["billing"] }
    ],
    activeId: "lens-1"
  };

  it("导出取消返回 cancelled，不报错", async () => {
    const { bridges, saveText } = fakeBridges({ saveText: async () => null });
    const result = await writeUsageLensesFile(bridges, store, NOW);
    expect(result).toEqual({ status: "cancelled" });
    expect(saveText).toHaveBeenCalledWith(
      usageLensFileName(NOW),
      expect.stringContaining(`"schema": "${USAGE_LENS_FILE_SCHEMA}"`),
      { title: "导出保存的视角", filterName: "JSON", extensions: ["json"] }
    );
  });

  it("导出成功返回路径与视角数，写出的内容可被解析回来", async () => {
    let written = "";
    const { bridges } = fakeBridges({
      saveText: async (_defaultName, contents) => {
        written = contents;
        return "/Users/me/views.json";
      }
    });
    const result = await writeUsageLensesFile(bridges, store, NOW);
    expect(result).toEqual({ status: "ok", path: "/Users/me/views.json", views: 2 });
    const parsed = parseUsageLensFile(written);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.views).toEqual([
      { name: "只看成本", sections: ["kpi", "usage-calendar"] },
      { name: "只看账单", sections: ["billing"] }
    ]);
  });

  it("导出失败只给可读原因，不泄露绝对路径", async () => {
    const { bridges } = fakeBridges({
      saveText: async () => {
        throw new Error("EACCES /Users/me/secret/views.json");
      }
    });
    const result = await writeUsageLensesFile(bridges, store, NOW);
    expect(result.status).toBe("error");
    if (result.status !== "error") return;
    expect(result.error).toContain("无法写入");
    expect(result.error).not.toContain("/Users/me");
  });

  it("导入取消返回 cancelled，不读文件", async () => {
    const { bridges, openFile, readText } = fakeBridges({ openFile: async () => null });
    await expect(readUsageLensesFile(bridges)).resolves.toEqual({ status: "cancelled" });
    expect(openFile).toHaveBeenCalledWith({
      title: "导入保存的视角",
      filterName: "JSON",
      extensions: ["json"]
    });
    expect(readText).not.toHaveBeenCalled();
  });

  it("打开对话框抛错时返回可读错误", async () => {
    const { bridges } = fakeBridges({
      openFile: async () => {
        throw new Error("dialog broken /Users/me/secret");
      }
    });
    const result = await readUsageLensesFile(bridges);
    expect(result.status).toBe("error");
    if (result.status !== "error") return;
    expect(result.fileName).toBeNull();
    expect(result.error).toContain("对话框");
    expect(result.error).not.toContain("/Users/me");
  });

  it("导入读取失败只报文件名、不暴露绝对路径", async () => {
    const { bridges } = fakeBridges({
      openFile: async () => "/Users/me/secret-dir/broken.json",
      readText: async () => {
        throw new Error("EACCES /Users/me/secret-dir/broken.json");
      }
    });
    const result = await readUsageLensesFile(bridges);
    expect(result.status).toBe("error");
    if (result.status !== "error") return;
    expect(result.fileName).toBe("broken.json");
    expect(result.error).toContain("broken.json");
    expect(result.error).not.toContain("/Users/me");
  });

  it("导入文件级错误带上文件名与可读原因", async () => {
    const { bridges } = fakeBridges({
      openFile: async () => "/Users/me/other.json",
      readText: async () => JSON.stringify({ schema: "nope", version: 1, views: [] })
    });
    const result = await readUsageLensesFile(bridges);
    expect(result.status).toBe("error");
    if (result.status !== "error") return;
    expect(result.fileName).toBe("other.json");
    expect(result.error).toContain("other.json");
    expect(result.error).toContain("schema");
    expect(result.error).not.toContain("/Users/me");
  });

  it("导入成功返回解析后的视角与跳过清单", async () => {
    const contents = lensDoc([
      { name: "只看成本", sections: ["kpi", "usage-calendar"] },
      { name: "名".repeat(MAX_LENS_NAME_LENGTH + 1), sections: ["kpi"] }
    ]);
    const { bridges } = fakeBridges({
      openFile: async () => "/Users/me/views.json",
      readText: async () => contents
    });
    const result = await readUsageLensesFile(bridges);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.fileName).toBe("views.json");
    expect(result.views).toEqual([
      { name: "只看成本", sections: ["kpi", "usage-calendar"] }
    ]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.reason).toContain("超过");
  });
});
