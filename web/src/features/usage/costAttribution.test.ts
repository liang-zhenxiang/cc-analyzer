import { describe, expect, it } from "vitest";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import type { UsageSessionInput } from "./usageAggregations";
import {
  MIN_COMPARABLE_SESSIONS,
  attributionConclusion,
  buildCostAttribution,
  costSessionOptions,
  formatMultiple,
  ledgerTokenTotal,
  medianOf,
  noJudgementReason
} from "./costAttribution";
import { buildCostLedger } from "../sessions/costLedger";

const SONNET = "claude-sonnet-4-5-20250929";
const UNPRICED = "gpt-5";
const NOW = new Date(2026, 0, 15, 12, 0, 0).getTime();

let seq = 0;
function record(usage: SessionUsage, model: string = SONNET): SessionRecord {
  seq += 1;
  return {
    id: `r-${seq}`,
    fullId: `r-${seq}`,
    kind: "assistant",
    timestamp: NOW + seq,
    durationMs: 0,
    text: "",
    isError: false,
    raw: {},
    model,
    usage
  };
}

function session(
  _label: string,
  usage: SessionUsage,
  model: string = SONNET,
  projectLabel = "-repo-alpha"
): UsageSessionInput {
  return {
    projectLabel,
    records: [record(usage, model)]
  };
}

/** 一个只有 input token 的会话：token 总量 = input，金额 > 0。 */
function inputOnly(label: string, inputTokens: number, projectLabel?: string): UsageSessionInput {
  return session(label, { inputTokens }, SONNET, projectLabel);
}

/** 目标：缓存写入占大头；五个同类会话的缓存写入占比都低。 */
function outlierFixture(): UsageSessionInput[] {
  const target = session("target", {
    inputTokens: 1_000,
    outputTokens: 100,
    cacheCreationTokens: 900,
    cacheReadTokens: 100
  });
  const peers = Array.from({ length: 5 }, (_, index) =>
    session(`peer-${index}`, {
      inputTokens: 1_000,
      outputTokens: 100,
      cacheCreationTokens: 100,
      cacheReadTokens: 100
    })
  );
  return [target, ...peers];
}

describe("buildCostAttribution · 同类组构造", () => {
  it("规模边界含 0.5× 与 2×；差 1 token 的会话被排除", () => {
    // 目标 token 总量 1,000 → 可比的区间是 [500, 2000]。
    const inputs = [
      inputOnly("target", 1_000),
      inputOnly("lower-edge", 500),
      inputOnly("upper-edge", 2_000),
      inputOnly("below-edge", 499),
      inputOnly("above-edge", 2_001),
      inputOnly("middle", 1_000)
    ];

    const result = buildCostAttribution(inputs, 0);

    expect(result.status).toBe("no-judgement");
    if (result.status !== "no-judgement") return;
    // 500 / 1,000 / 2,000 三个入选；499 与 2,001 被挡下。
    expect(result.sampleCount).toBe(3);
    expect(result.reason).toBe("sample");
  });

  it("排除自身：目标不会把自己算进同类组", () => {
    const inputs = [inputOnly("target", 1_000), ...Array.from({ length: 5 }, (_, i) => inputOnly(`peer-${i}`, 1_000))];

    const result = buildCostAttribution(inputs, 0);

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.sampleCount).toBe(5);
  });

  it("只和 projectLabel 相同的会话比", () => {
    const inputs = [
      inputOnly("target", 1_000, "-repo-alpha"),
      ...Array.from({ length: 5 }, (_, i) => inputOnly(`alpha-${i}`, 1_000, "-repo-alpha")),
      ...Array.from({ length: 3 }, (_, i) => inputOnly(`beta-${i}`, 1_000, "-repo-beta"))
    ];

    const result = buildCostAttribution(inputs, 0);

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.sampleCount).toBe(5);
  });

  it("同项目但没有 token 读数的会话不进同类组", () => {
    const empty: UsageSessionInput = { projectLabel: "-repo-alpha", records: [] };
    const inputs = [inputOnly("target", 1_000), ...Array.from({ length: 5 }, (_, i) => inputOnly(`peer-${i}`, 1_000)), empty, empty];

    const result = buildCostAttribution(inputs, 0);

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.sampleCount).toBe(5);
  });

  it("目标 token 总量为 0 时同类组为空，不拿 0 当分母", () => {
    // 目标只有一条未定价调用：规模是 0，即使同项目有 5 个有量的会话也不比。
    const target = session("target", { inputTokens: 0 }, UNPRICED);
    const inputs = [target, ...Array.from({ length: 5 }, (_, i) => inputOnly(`peer-${i}`, 1_000))];

    const result = buildCostAttribution(inputs, 0);

    expect(result.status).toBe("no-judgement");
    if (result.status !== "no-judgement") return;
    expect(result.reason).toBe("unpriced");
  });
});

describe("buildCostAttribution · 样本门槛", () => {
  it("4 个可比会话 → 不做判断，并如实报出 4", () => {
    const inputs = [inputOnly("target", 1_000), ...Array.from({ length: 4 }, (_, i) => inputOnly(`peer-${i}`, 1_000))];

    const result = buildCostAttribution(inputs, 0);

    expect(result.status).toBe("no-judgement");
    if (result.status !== "no-judgement") return;
    expect(result.reason).toBe("sample");
    expect(result.sampleCount).toBe(4);
    expect(result.required).toBe(MIN_COMPARABLE_SESSIONS);
    expect(noJudgementReason(result)).toBe("可比的会话只有 4 个（需要至少 5 个），不做判断。");
  });

  it("5 个可比会话 → 判断成立", () => {
    const inputs = [inputOnly("target", 1_000), ...Array.from({ length: 5 }, (_, i) => inputOnly(`peer-${i}`, 1_000))];

    const result = buildCostAttribution(inputs, 0);

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.sampleCount).toBe(5);
  });

  it("目标可定价总额为 null → 不判断，不编造基线", () => {
    const inputs = [session("target", { inputTokens: 10_000 }, UNPRICED)];

    const result = buildCostAttribution(inputs, 0);

    expect(result.status).toBe("no-judgement");
    if (result.status !== "no-judgement") return;
    expect(result.reason).toBe("unpriced");
    expect(result.sampleCount).toBe(0);
    expect(noJudgementReason(result)).toBe("这个会话没有可定价的调用，算不出占比，不做判断。");
  });

  it("空输入返回「没有会话」形态，不抛异常", () => {
    const result = buildCostAttribution([], 0);
    expect(result.status).toBe("no-judgement");
    if (result.status !== "no-judgement") return;
    expect(result.reason).toBe("empty");
    expect(result.target).toBeNull();
  });
});

describe("buildCostAttribution · 未定价模型", () => {
  it("未定价调用的 token 不进科目占比，但计入规模", () => {
    const target: UsageSessionInput = {
      projectLabel: "-repo-alpha",
      records: [
        record({ inputTokens: 1_000, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 }),
        record({ inputTokens: 5_000_000 }, UNPRICED)
      ]
    };
    const peers = Array.from({ length: 5 }, (_, i) => inputOnly(`peer-${i}`, 6_000_000));
    const inputs = [target, ...peers];

    const result = buildCostAttribution(inputs, 0);

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    const input = result.rows.find((row) => row.key === "input");
    // 科目 token 只含可定价的那 1,000；5M 未定价量不混进收据。
    expect(input?.tokens).toBe(1_000);
    expect(result.unpricedTokens).toBe(5_000_000);
    expect(result.unpricedModels).toEqual([UNPRICED]);
    // 规模是 1,000 + 5,000,000 = 5,001,000，落在 6,000,000 的 0.5×～2× 内。
    expect(result.sampleCount).toBe(5);
  });

  it("同类会话若一次可定价调用都没有，就不参与占比", () => {
    const inputs = [
      inputOnly("target", 1_000),
      ...Array.from({ length: 5 }, (_, i) => inputOnly(`peer-${i}`, 1_000)),
      session("unpriced-peer", { inputTokens: 1_000 }, UNPRICED)
    ];

    const result = buildCostAttribution(inputs, 0);

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.sampleCount).toBe(5);
  });
});

describe("buildCostAttribution · 中位数与最离群项", () => {
  it("组中位占比为 0 时倍数是 null（不是 Infinity）", () => {
    const target = session("target", {
      inputTokens: 100,
      outputTokens: 0,
      cacheCreationTokens: 900,
      cacheReadTokens: 0
    });
    const peers = Array.from({ length: 5 }, (_, i) => inputOnly(`peer-${i}`, 1_000));

    const result = buildCostAttribution([target, ...peers], 0);

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    const cacheWrite = result.rows.find((row) => row.key === "cacheWrite");
    expect(cacheWrite?.medianShare).toBe(0);
    expect(cacheWrite?.multiple).toBeNull();
    // 中位数为 0 的科目不能被选成结论（它没有可比的「倍数」）。
    expect(result.outlier?.key).not.toBe("cacheWrite");
  });

  it("按 |log2(倍数)| 选出缓存写入为最离群项，并给出方向正确的结论", () => {
    const result = buildCostAttribution(outlierFixture(), 0);

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.outlier?.key).toBe("cacheWrite");
    const conclusion = attributionConclusion(result.outlier);
    expect(conclusion).toContain("缓存写入");
    expect(conclusion).toContain("是同规模会话中位数");
    expect(conclusion).toContain("倍");
  });

  it("所有科目都等于中位数时没有结论", () => {
    const inputs = [inputOnly("target", 1_000), ...Array.from({ length: 5 }, (_, i) => inputOnly(`peer-${i}`, 1_000))];

    const result = buildCostAttribution(inputs, 0);

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.outlier).toBeNull();
    expect(attributionConclusion(result.outlier)).toBeNull();
  });

  it("低于中位数时结论写「只有…的 N 倍」，不丢方向", () => {
    const rows = [
      {
        key: "cacheRead" as const,
        label: "缓存读取",
        tokens: 10,
        usd: 0.01,
        share: 0.02,
        medianShare: 0.4,
        multiple: 0.05
      }
    ];
    expect(attributionConclusion(rows[0])).toBe("缓存读取占 2.0%，只有同规模会话中位数 40.0% 的 0.05 倍。");
  });
});

describe("formatMultiple", () => {
  it("常规比值保留一位小数", () => {
    expect(formatMultiple(3.94)).toBe("3.9×");
    expect(formatMultiple(1)).toBe("1.0×");
  });

  it("大于 10 时直接显示，不折算成百分数", () => {
    expect(formatMultiple(12.34)).toBe("12.3×");
    expect(formatMultiple(10.4)).toBe("10.4×");
  });

  it("小于 0.1 时保留有效数字，避免印成 0.0×", () => {
    expect(formatMultiple(0.05)).toBe("0.05×");
    expect(formatMultiple(0.004)).toBe("0.004×");
  });

  it("null、非有限值与真零分开处理", () => {
    expect(formatMultiple(null)).toBe("—");
    expect(formatMultiple(Number.NaN)).toBe("—");
    expect(formatMultiple(Number.POSITIVE_INFINITY)).toBe("—");
    expect(formatMultiple(0)).toBe("0×");
  });
});

describe("costSessionOptions", () => {
  it("按可定价总额降序；算不出钱的会话排最后但仍可被选中", () => {
    const inputs = [
      session("cheap", { inputTokens: 1_000 }, SONNET, "-repo-cheap"),
      session("unpriced", { inputTokens: 1_000 }, UNPRICED, "-repo-unpriced"),
      session("expensive", { inputTokens: 100_000 }, SONNET, "-repo-expensive")
    ];

    const options = costSessionOptions(inputs);

    expect(options.map((option) => option.label)).toEqual([
      "-repo-expensive",
      "-repo-cheap",
      "-repo-unpriced"
    ]);
    expect(options[2].totalUsd).toBeNull();
  });
});

describe("medianOf 与 ledgerTokenTotal", () => {
  it("奇数个取中位、偶数个取中间两数平均值、空数组为 0", () => {
    expect(medianOf([3, 1, 2])).toBe(2);
    expect(medianOf([4, 1, 3, 2])).toBe(2.5);
    expect(medianOf([])).toBe(0);
  });

  it("token 总量 = 可定价四类 + 未定价调用，与规模比较同口径", () => {
    const ledger = buildCostLedger([
      record({ inputTokens: 1_000, outputTokens: 500 }),
      record({ inputTokens: 2_000 }, UNPRICED)
    ]);
    expect(ledgerTokenTotal(ledger)).toBe(3_500);
  });
});
