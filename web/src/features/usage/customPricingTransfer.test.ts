import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridges } from "../../api/types";
import {
  CUSTOM_PRICING_STORAGE_KEY,
  getCustomPricing,
  replaceCustomPricing,
  resetCustomPricingForTest,
  sanitizeCustomPricing,
  subscribeCustomPricing,
  type CustomModelPrice,
  type CustomPricingState
} from "./customPricing";
import {
  CUSTOM_PRICING_FILE_SCHEMA,
  CUSTOM_PRICING_FILE_VERSION,
  customPricingFileName,
  mergeCustomPricing,
  parseCustomPricingFile,
  readCustomPricingFile,
  serializeCustomPricing,
  writeCustomPricingFile
} from "./customPricingTransfer";

const PRICE_A: CustomModelPrice = {
  input: 1,
  output: 2,
  cacheCreation: 3,
  cacheRead: 0.5
};

const PRICE_B: CustomModelPrice = {
  input: 0.14,
  output: 0.28,
  cacheCreation: 0.014,
  cacheRead: 0.0028
};

const NOW = new Date("2026-12-22T08:09:10.000Z");

beforeEach(() => {
  localStorage.clear();
  resetCustomPricingForTest();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  resetCustomPricingForTest();
});

describe("customPricingTransfer · 序列化与往返", () => {
  it("输出 2 空格缩进 + 末尾换行，模型 id 稳定排序且只带四类单价", () => {
    const state = {
      models: {
        "glm-4": PRICE_B,
        "deepseek-chat": { ...PRICE_A, note: "不应被导出" }
      }
    } as unknown as CustomPricingState;

    const text = serializeCustomPricing(state, NOW);
    expect(text.endsWith("\n")).toBe(true);
    expect(text).toContain('\n  "schema"');
    expect(text).not.toContain("不应被导出");

    const doc = JSON.parse(text) as {
      schema: string;
      version: number;
      exportedAt: string;
      models: Record<string, CustomModelPrice>;
    };
    expect(Object.keys(doc)).toEqual(["schema", "version", "exportedAt", "models"]);
    expect(doc.schema).toBe(CUSTOM_PRICING_FILE_SCHEMA);
    expect(doc.version).toBe(CUSTOM_PRICING_FILE_VERSION);
    expect(doc.exportedAt).toBe(NOW.toISOString());
    expect(Object.keys(doc.models)).toEqual(["deepseek-chat", "glm-4"]);
    expect(doc.models["deepseek-chat"]).toEqual(PRICE_A);
    expect(Object.keys(doc.models["deepseek-chat"]!)).toEqual([
      "input",
      "output",
      "cacheCreation",
      "cacheRead"
    ]);

    // 插入顺序不同，序列化结果逐字节相同。
    const reversed = serializeCustomPricing(
      { models: { "deepseek-chat": PRICE_A, "glm-4": PRICE_B } },
      NOW
    );
    expect(reversed).toBe(text);
  });

  it("序列化 → 解析往返一致", () => {
    const state: CustomPricingState = {
      models: { "deepseek-chat": PRICE_A, "glm-4": PRICE_B }
    };
    const text = serializeCustomPricing(state, NOW);
    const parsed = parseCustomPricingFile(text);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.skipped).toEqual([]);
    expect(parsed.models).toEqual({
      "deepseek-chat": PRICE_A,
      "glm-4": PRICE_B
    });
    expect(serializeCustomPricing({ models: parsed.models }, NOW)).toBe(text);
  });

  it("默认文件名带本地日历日与 .json 后缀", () => {
    expect(customPricingFileName(new Date(2026, 11, 22, 10, 0, 0))).toBe(
      "cc-analyzer-custom-pricing-2026-12-22.json"
    );
  });
});

describe("customPricingTransfer · 文件级拒收", () => {
  it.each([
    ["坏 JSON", "{not json", "JSON"],
    ["顶层数组", "[]", "顶层"],
    ["顶层字符串", '"hello"', "顶层"],
    ["schema 不符", JSON.stringify({ schema: "other", version: 1, models: {} }), "schema"],
    ["version 不符", JSON.stringify({ schema: CUSTOM_PRICING_FILE_SCHEMA, version: 2, models: {} }), "版本"],
    ["version 缺失", JSON.stringify({ schema: CUSTOM_PRICING_FILE_SCHEMA, models: {} }), "版本"],
    ["models 是数组", JSON.stringify({ schema: CUSTOM_PRICING_FILE_SCHEMA, version: 1, models: [] }), "models"],
    ["models 缺失", JSON.stringify({ schema: CUSTOM_PRICING_FILE_SCHEMA, version: 1 }), "models"]
  ])("整体拒收且不抛错：%s", (_name, text, needle) => {
    let result: ReturnType<typeof parseCustomPricingFile> | undefined;
    expect(() => {
      result = parseCustomPricingFile(text);
    }).not.toThrow();
    expect(result?.ok).toBe(false);
    if (!result || result.ok) return;
    expect(result.error).toContain(needle);
  });
});

describe("customPricingTransfer · 非法条目逐条跳过", () => {
  it("坏单价 / 空 id 进 skipped 并带可读原因，合法条目照常返回", () => {
    const text = JSON.stringify({
      schema: CUSTOM_PRICING_FILE_SCHEMA,
      version: 1,
      exportedAt: NOW.toISOString(),
      models: {
        " deepseek-chat ": PRICE_A,
        "": PRICE_B,
        "   ": PRICE_B,
        negative: { ...PRICE_A, input: -1 },
        stringPrice: { ...PRICE_A, output: "2" },
        missingField: { input: 1, output: 2, cacheCreation: 3 },
        notObject: [1, 2, 3],
        nullish: null,
        extraOk: { ...PRICE_B, ignored: true }
      }
    });

    const parsed = parseCustomPricingFile(text);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(Object.keys(parsed.models)).toEqual(["deepseek-chat", "extraOk"]);
    expect(parsed.models["deepseek-chat"]).toEqual(PRICE_A);
    expect(parsed.models["extraOk"]).toEqual(PRICE_B);

    const reasonOf = (id: string) => parsed.skipped.find((entry) => entry.id === id)?.reason;
    expect(parsed.skipped).toHaveLength(7);
    expect(reasonOf("negative")).toContain("不能为负数");
    expect(reasonOf("stringPrice")).toContain("不是数字");
    expect(reasonOf("missingField")).toContain("缺少「缓存读取」单价");
    expect(reasonOf("notObject")).toBe("单价不是对象");
    expect(reasonOf("nullish")).toBe("单价不是对象");
    expect(parsed.skipped.filter((entry) => entry.reason === "模型 id 为空")).toHaveLength(2);
  });

  it("1e999 这类溢出值按非有限数字跳过", () => {
    const text = `{"schema":"${CUSTOM_PRICING_FILE_SCHEMA}","version":1,"models":{"huge":{"input":1e999,"output":0,"cacheCreation":0,"cacheRead":0}}}`;
    const parsed = parseCustomPricingFile(text);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.models).toEqual({});
    expect(parsed.skipped).toHaveLength(1);
    expect(parsed.skipped[0]?.id).toBe("huge");
    expect(parsed.skipped[0]?.reason).toContain("有限数字");
  });
});

describe("customPricingTransfer · 合并计数", () => {
  it("新增 / 覆盖 / 未变 / 跳过四种计数准确，且不改原对象", () => {
    const current = sanitizeCustomPricing({
      models: { "deepseek-chat": PRICE_A, "glm-4": PRICE_B }
    });
    const incoming = {
      "deepseek-chat": { ...PRICE_A },
      "glm-4": { ...PRICE_B, input: 9 },
      qwen: PRICE_B,
      "": PRICE_A,
      bad: { ...PRICE_A, output: -1 }
    } as unknown as Record<string, CustomModelPrice>;

    const currentBefore = JSON.parse(JSON.stringify(current));
    const incomingBefore = JSON.parse(JSON.stringify(incoming));

    const result = mergeCustomPricing(current, incoming);
    expect(result.added).toBe(1);
    expect(result.overwritten).toBe(1);
    expect(result.unchanged).toBe(1);
    expect(result.skipped).toBe(2);
    expect(result.state.models["deepseek-chat"]).toEqual(PRICE_A);
    expect(result.state.models["glm-4"]).toEqual({ ...PRICE_B, input: 9 });
    expect(result.state.models["qwen"]).toEqual(PRICE_B);
    expect(result.state.models["bad"]).toBeUndefined();

    expect(JSON.parse(JSON.stringify(current))).toEqual(currentBefore);
    expect(JSON.parse(JSON.stringify(incoming))).toEqual(incomingBefore);
  });

  it("parse 已过滤后的 incoming 合并时 skipped 为 0；同价不算覆盖", () => {
    const parsed = parseCustomPricingFile(
      JSON.stringify({
        schema: CUSTOM_PRICING_FILE_SCHEMA,
        version: 1,
        exportedAt: NOW.toISOString(),
        models: { "deepseek-chat": PRICE_A }
      })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = mergeCustomPricing(
      { models: { "deepseek-chat": PRICE_A } },
      parsed.models
    );
    expect(result).toMatchObject({
      added: 0,
      overwritten: 0,
      unchanged: 1,
      skipped: 0
    });
  });

  it("replaceCustomPricing 批量替换只通知一次并写入本机存储", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeCustomPricing(listener);

    replaceCustomPricing({
      models: { "deepseek-chat": PRICE_A, "glm-4": PRICE_B }
    });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(getCustomPricing().models["deepseek-chat"]).toEqual(PRICE_A);
    expect(getCustomPricing().models["glm-4"]).toEqual(PRICE_B);
    expect(
      JSON.parse(localStorage.getItem(CUSTOM_PRICING_STORAGE_KEY) ?? "{}")
    ).toMatchObject({ models: { "glm-4": PRICE_B } });
    unsubscribe();
  });
});

function fakeBridges(overrides: {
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
} = {}) {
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

describe("customPricingTransfer · 桥接读写", () => {
  it("导出取消返回 null，不报错", async () => {
    const { bridges, saveText } = fakeBridges({ saveText: async () => null });
    const result = await writeCustomPricingFile(
      bridges,
      { models: { "deepseek-chat": PRICE_A } },
      NOW
    );
    expect(result).toBeNull();
    expect(saveText).toHaveBeenCalledWith(
      customPricingFileName(NOW),
      expect.stringContaining(`"schema": "${CUSTOM_PRICING_FILE_SCHEMA}"`),
      { title: "导出自定义模型价格", filterName: "JSON", extensions: ["json"] }
    );
  });

  it("导出成功返回路径与模型数，内容可被解析回来", async () => {
    let written = "";
    const { bridges } = fakeBridges({
      saveText: async (_defaultName, contents) => {
        written = contents;
        return "/Users/me/prices.json";
      }
    });
    const result = await writeCustomPricingFile(
      bridges,
      { models: { "deepseek-chat": PRICE_A, "glm-4": PRICE_B } },
      NOW
    );
    expect(result).toEqual({ path: "/Users/me/prices.json", models: 2 });
    const parsed = parseCustomPricingFile(written);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.models).toEqual({
      "deepseek-chat": PRICE_A,
      "glm-4": PRICE_B
    });
  });

  it("导入取消返回 cancelled，不读文件", async () => {
    const { bridges, openFile, readText } = fakeBridges({ openFile: async () => null });
    await expect(readCustomPricingFile(bridges)).resolves.toEqual({ status: "cancelled" });
    expect(openFile).toHaveBeenCalledWith({
      title: "导入自定义模型价格",
      filterName: "JSON",
      extensions: ["json"]
    });
    expect(readText).not.toHaveBeenCalled();
  });

  it("导入读取失败只报文件名、不暴露绝对路径", async () => {
    const { bridges } = fakeBridges({
      openFile: async () => "/Users/me/secret-dir/broken.json",
      readText: async () => {
        throw new Error("EACCES /Users/me/secret-dir/broken.json");
      }
    });
    const result = await readCustomPricingFile(bridges);
    expect(result.status).toBe("error");
    if (result.status !== "error") return;
    expect(result.fileName).toBe("broken.json");
    expect(result.error).toContain("broken.json");
    expect(result.error).not.toContain("/Users/me");
  });

  it("导入文件级错误带上文件名与可读原因", async () => {
    const { bridges } = fakeBridges({
      openFile: async () => "/Users/me/other.json",
      readText: async () => JSON.stringify({ schema: "nope", version: 1, models: {} })
    });
    const result = await readCustomPricingFile(bridges);
    expect(result.status).toBe("error");
    if (result.status !== "error") return;
    expect(result.error).toContain("other.json");
    expect(result.error).toContain("schema");
    expect(result.error).not.toContain("/Users/me");
  });

  it("导入成功返回解析后的模型与跳过清单", async () => {
    const contents = JSON.stringify({
      schema: CUSTOM_PRICING_FILE_SCHEMA,
      version: 1,
      exportedAt: NOW.toISOString(),
      models: {
        "deepseek-chat": PRICE_A,
        bad: { ...PRICE_A, input: -1 }
      }
    });
    const { bridges } = fakeBridges({
      openFile: async () => "/Users/me/prices.json",
      readText: async () => contents
    });
    const result = await readCustomPricingFile(bridges);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.fileName).toBe("prices.json");
    expect(result.models).toEqual({ "deepseek-chat": PRICE_A });
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.id).toBe("bad");
  });
});
