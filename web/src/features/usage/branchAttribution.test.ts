import { describe, expect, it } from "vitest";
import type { PrLink, SessionRecord, SessionUsage } from "../sessions/types";
import {
  addLocalDays,
  aggregateRange,
  dayStartOf,
  UNKNOWN_MODEL_LABEL,
  type UsageSessionInput
} from "./usageAggregations";
import { estimateCost } from "./pricingSnapshot";
import {
  buildBranchAttribution,
  formatBranchLabel,
  normalizeGitBranch,
  type BranchAttribution
} from "./branchAttribution";

/** 本地 2026-12-02 12:00，7 天窗口 = 11/26 00:00 起（只筛左界）。 */
const NOW = new Date(2026, 11, 2, 12, 0, 0).getTime();
const SONNET = "claude-sonnet-4-5-20250929";

function at(month: number, day: number, hour = 10): number {
  return new Date(2026, month - 1, day, hour, 0, 0).getTime();
}

let seq = 0;
function record(patch: Partial<SessionRecord> = {}): SessionRecord {
  seq += 1;
  return {
    id: `r-${seq}`,
    fullId: `r-${seq}`,
    kind: "assistant",
    timestamp: NOW,
    durationMs: 0,
    text: "",
    isError: false,
    raw: {},
    ...patch
  };
}

function usage(input: number, output = 0, cacheCreation = 0, cacheRead = 0): SessionUsage {
  return {
    inputTokens: input,
    outputTokens: output,
    cacheCreationTokens: cacheCreation,
    cacheReadTokens: cacheRead
  };
}

/** 1M input on sonnet = $3.00 —— 精确、可手算的金额。 */
function priced(branch: string | undefined, patch: Partial<SessionRecord> = {}): SessionRecord {
  return record({ gitBranch: branch, model: SONNET, usage: usage(1_000_000), ...patch });
}

function session(
  records: SessionRecord[],
  options: { projectLabel?: string; prLinks?: PrLink[] } = {}
): UsageSessionInput {
  return {
    records,
    projectLabel: options.projectLabel ?? "-repo-alpha",
    prLinks: options.prLinks
  };
}

function link(number: number, repository: string | null = "acme/app", timestamp: number | null = null): PrLink {
  return { number, repository, timestamp };
}

function build(
  inputs: UsageSessionInput[],
  options: { days?: number; now?: number; key?: string | null } = {}
): BranchAttribution {
  return buildBranchAttribution(
    inputs,
    options.days ?? 7,
    options.now ?? NOW,
    options.key === undefined ? "-repo-alpha" : options.key
  );
}

function rowOf(model: BranchAttribution, key: string) {
  const row = [...model.branches, ...model.special].find((item) => item.key === key);
  if (!row) throw new Error(`missing branch row ${key}`);
  return row;
}

function totalOfRows(model: BranchAttribution): number {
  return [...model.branches, ...model.special].reduce((sum, row) => sum + row.costUsd, 0);
}

/**
 * True when the string contains an unpaired UTF-16 surrogate — what a naive
 * `slice(-18)` does to a branch name ending in astral characters. A lone
 * surrogate is not the replacement character, so a character check alone
 * cannot catch it.
 */
function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("normalizeGitBranch", () => {
  it("strips only the refs/heads/ prefix and keeps case", () => {
    expect(normalizeGitBranch("refs/heads/feat/x")).toMatchObject({
      key: "feat/x",
      kind: "named",
      label: "feat/x"
    });
    expect(normalizeGitBranch("Feat/X")).toMatchObject({ key: "Feat/X", kind: "named", label: "Feat/X" });
    // 只去这一个前缀；其他 ref 命名空间原样保留。
    expect(normalizeGitBranch("refs/tags/v1")).toMatchObject({ key: "refs/tags/v1", kind: "named" });
  });

  it("maps HEAD to detached and empty/missing to unlabeled", () => {
    expect(normalizeGitBranch("HEAD")).toEqual({
      key: "HEAD",
      kind: "detached",
      label: "HEAD（detached）"
    });
    expect(normalizeGitBranch("")).toEqual({ key: "", kind: "unlabeled", label: "未标分支" });
    expect(normalizeGitBranch(undefined)).toEqual({ key: "", kind: "unlabeled", label: "未标分支" });
    expect(normalizeGitBranch("refs/heads/" )).toEqual({ key: "", kind: "unlabeled", label: "未标分支" });
  });
});

describe("formatBranchLabel", () => {
  it("keeps names up to 32 code points as-is", () => {
    expect(formatBranchLabel("feat/add-project-handoff")).toBe("feat/add-project-handoff");
    expect(formatBranchLabel("x".repeat(32))).toBe("x".repeat(32));
  });

  it("keeps a short prefix plus the tail for long names with a slash", () => {
    const name = "feat/acme-corp-internal-billing-migration";
    const expected = `feat/…${Array.from(name).slice(-18).join("")}`;
    expect(formatBranchLabel(name)).toBe(expected);
  });

  it("falls back to head + tail when there is no short prefix", () => {
    const name = "release-2026-12-customer-acme-longer-than-thirty-two";
    const chars = Array.from(name);
    expect(formatBranchLabel(name)).toBe(
      `${chars.slice(0, 12).join("")}…${chars.slice(-18).join("")}`
    );
  });

  it("never splits surrogate pairs", () => {
    // 40 个 emoji = 80 个 UTF-16 单元，超过 32 码位，截断必然发生。
    const name = `${"😀".repeat(40)}feat/demo`;
    const label = formatBranchLabel(name);

    // 故意用天真的 `slice(-18)` 造一份反例：它会切开一个代理对，
    // 证明下面的 hasLoneSurrogate 断言不是永真。
    const naiveTail = `${Array.from(name).slice(0, 12).join("")}…${name.slice(-18)}`;
    expect(hasLoneSurrogate(naiveTail)).toBe(true);
    expect(hasLoneSurrogate(label)).toBe(false);
    expect(label).not.toContain("\uFFFD");
    // 12 前缀 + … + 18 后缀 = 31 个码位，末 18 个码位与原文一致。
    expect(Array.from(label)).toHaveLength(31);
    expect(Array.from(label).slice(-18).join("")).toBe(Array.from(name).slice(-18).join(""));
  });
});

describe("buildBranchAttribution · window", () => {
  it("uses the same left-only window as aggregateRange", () => {
    const startTs = addLocalDays(dayStartOf(NOW), -2); // days=3
    const inputs = [
      session([
        // 左界上：含
        priced("feat/edge", { timestamp: startTs }),
        // 左界前 1ms：不含
        priced("feat/old", { timestamp: startTs - 1 }),
        // 未来时间戳：aggregateRange 不设右界，这里也必须计入。
        priced("feat/future", { timestamp: at(12, 5) }),
        // 无效时间戳：不进入本卡。
        priced("feat/bad", { timestamp: Number.NaN })
      ])
    ];
    const model = build(inputs, { days: 3 });

    expect(model.window).toEqual({ startTs, days: 3 });
    expect(rowOf(model, "feat/edge").costUsd).toBeCloseTo(3, 10);
    expect(rowOf(model, "feat/future").costUsd).toBeCloseTo(3, 10);
    expect(model.branches.map((row) => row.key).sort()).toEqual(["feat/edge", "feat/future"]);
    expect(model.total.records).toBe(2);
  });
});

describe("buildBranchAttribution · record-level attribution", () => {
  it("splits one session across branches by record and conserves the total", () => {
    const inputs = [
      session([priced("feat/a"), priced("feat/b"), priced(undefined)]),
      session([priced("feat/a")])
    ];
    const model = build(inputs);

    expect(model.total.sessions).toBe(2);
    expect(model.total.records).toBe(4);
    expect(model.total.costUsd).toBeCloseTo(12, 10);
    expect(rowOf(model, "feat/a").costUsd).toBeCloseTo(6, 10);
    expect(rowOf(model, "feat/b").costUsd).toBeCloseTo(3, 10);
    expect(rowOf(model, "").costUsd).toBeCloseTo(3, 10);
    expect(rowOf(model, "feat/a").sessions).toBe(2);
    expect(rowOf(model, "feat/b").sessions).toBe(1);
    // 会话数不能相加：两行各含同一会话。
    expect(
      model.branches.reduce((sum, row) => sum + row.sessions, 0) +
        model.special.reduce((sum, row) => sum + row.sessions, 0)
    ).toBeGreaterThan(model.total.sessions);
    // 分支行之和 = total，是恒等式（差额为 0）。
    expect(totalOfRows(model)).toBe(model.total.costUsd);
  });

  it("does not backfill a missing record branch from other records", () => {
    const inputs = [
      session([priced("feat/x"), record({ model: SONNET, usage: usage(1_000_000) })])
    ];
    const model = build(inputs);

    expect(rowOf(model, "feat/x").costUsd).toBeCloseTo(3, 10);
    expect(rowOf(model, "").costUsd).toBeCloseTo(3, 10);
    expect(rowOf(model, "").records).toBe(1);
    expect(model.branches.some((row) => row.key === "")).toBe(false);
  });

  it("keeps a session across branches in both rows' session counts but counts cost once", () => {
    const inputs = [session([priced("feat/a"), priced("feat/b")])];
    const model = build(inputs);

    expect(rowOf(model, "feat/a").sessions).toBe(1);
    expect(rowOf(model, "feat/b").sessions).toBe(1);
    expect(model.total.sessions).toBe(1);
    expect(model.total.costUsd).toBeCloseTo(6, 10);
    expect(totalOfRows(model)).toBe(model.total.costUsd);
  });

  it("counts records without usage in records/sessions/window but not in cost", () => {
    const inputs = [
      session([
        record({ gitBranch: "feat/a", timestamp: at(12, 1, 9) }),
        record({ gitBranch: "feat/a", timestamp: at(12, 1, 11) })
      ])
    ];
    const model = build(inputs);

    expect(model.total.costUsd).toBe(0);
    expect(model.total.known).toBe(true);
    expect(model.total.tokens).toBe(0);
    expect(model.total.records).toBe(2);
    expect(model.total.sessions).toBe(1);
    expect(rowOf(model, "feat/a").firstTs).toBe(at(12, 1, 9));
    expect(rowOf(model, "feat/a").lastTs).toBe(at(12, 1, 11));
  });
});

describe("buildBranchAttribution · cost calibre", () => {
  it("matches aggregateRange's per-model pricing on the same input", () => {
    const inputs = [
      session([
        record({
          gitBranch: "feat/a",
          model: SONNET,
          usage: usage(123_456, 7_890, 4_321, 98_765)
        }),
        record({
          gitBranch: "feat/b",
          model: "claude-haiku-4-5-20251001",
          usage: usage(999_999, 12_345)
        }),
        record({
          gitBranch: "feat/a",
          model: "claude-opus-4-1-20250805",
          usage: usage(50_000, 2_000, 1_000, 400_000)
        })
      ])
    ];

    const range = aggregateRange(inputs, 7, NOW);
    let expected = 0;
    for (const [model, totals] of range.models) {
      const estimate = estimateCost(totals, model);
      if (!("unknownModel" in estimate)) expected += estimate.usd;
    }

    const model = build(inputs);
    expect(model.total.costUsd).toBeCloseTo(expected, 12);
    expect(totalOfRows(model)).toBe(model.total.costUsd);
  });

  it("does not swallow unpriced records into $0.00", () => {
    const inputs = [
      session([
        priced("feat/a"),
        record({
          gitBranch: "feat/a",
          model: UNKNOWN_MODEL_LABEL,
          usage: usage(500_000),
          timestamp: at(12, 1)
        })
      ])
    ];
    const model = build(inputs);

    expect(model.total.costUsd).toBeCloseTo(3, 10);
    expect(model.total.known).toBe(false);
    expect(model.total.unpricedRecords).toBe(1);
    expect(model.total.unpricedTokens).toBe(500_000);
    expect(model.total.tokens).toBe(1_500_000);
    expect(rowOf(model, "feat/a").known).toBe(false);
    expect(rowOf(model, "feat/a").unpricedRecords).toBe(1);
  });

  it("marks a fully unpriced project as unknown with zero priced cost", () => {
    const inputs = [
      session([record({ gitBranch: "feat/a", model: "other-vendor-model", usage: usage(1_000) })])
    ];
    const model = build(inputs);

    expect(model.total.costUsd).toBe(0);
    expect(model.total.known).toBe(false);
    expect(model.total.tokens).toBe(1_000);
    expect(rowOf(model, "feat/a").known).toBe(false);
    expect(rowOf(model, "feat/a").costUsd).toBe(0);
  });
});

describe("buildBranchAttribution · PR attribution", () => {
  it("attributes a one-PR session to both branches it touches", () => {
    const inputs = [
      session([priced("feat/a"), priced("feat/b")], { prLinks: [link(397)] })
    ];
    const model = build(inputs);

    expect(model.prs).toHaveLength(1);
    const pr = model.prs[0];
    expect(pr).toMatchObject({ number: 397, label: "#397", sessions: 1 });
    expect(pr.costUsd).toBeCloseTo(6, 10);
    expect(pr.branches.map((split) => split.branchKey).sort()).toEqual(["feat/a", "feat/b"]);
    expect(pr.branches.reduce((sum, split) => sum + split.costUsd, 0)).toBeCloseTo(pr.costUsd, 10);
    expect(pr.branches.reduce((sum, split) => sum + split.share, 0)).toBeCloseTo(1, 10);

    expect(rowOf(model, "feat/a").prIds).toEqual([pr.key]);
    expect(rowOf(model, "feat/b").prIds).toEqual([pr.key]);
    expect(rowOf(model, "feat/a").prLinkedCostUsd).toBeCloseTo(3, 10);
    expect(model.total.prLinkedCostUsd).toBeCloseTo(6, 10);
    expect(model.total.prLinkedSessions).toBe(1);
    expect(model.total.prCount).toBe(1);
  });

  it("splits a session with two PRs evenly and conserves Σ PR = prLinkedCostUsd", () => {
    const inputs = [
      session([priced("feat/a")], { prLinks: [link(1), link(2)] })
    ];
    const model = build(inputs);

    expect(model.prs).toHaveLength(2);
    for (const pr of model.prs) {
      expect(pr.costUsd).toBeCloseTo(1.5, 10);
      expect(pr.sessions).toBe(1);
    }
    expect(model.prs.reduce((sum, pr) => sum + pr.costUsd, 0)).toBeCloseTo(
      model.total.prLinkedCostUsd,
      10
    );
    expect(rowOf(model, "feat/a").prIds).toHaveLength(2);
  });

  it("dedupes identical links and labels same-number PRs from different repositories", () => {
    const inputs = [
      session([priced("feat/a")], {
        prLinks: [
          link(397, "acme/app", 2),
          link(397, "acme/app", 1), // 同 (repo, number)：只留最早
          link(397, "other/fork", 3), // 同号不同仓库：第二条
          link(0, "acme/app", 4), // 无效编号：丢弃
          link(2.5, "acme/app", 5) // 非整数：丢弃
        ]
      })
    ];
    const model = build(inputs);

    expect(model.prs).toHaveLength(2);
    const labels = model.prs.map((pr) => pr.label).sort();
    expect(labels).toEqual(["#397", "#397（2）"]);
    expect(new Set(model.prs.map((pr) => pr.key)).size).toBe(2);
    // 两条 PR 同属一个会话 → 成本均分。
    for (const pr of model.prs) expect(pr.costUsd).toBeCloseTo(1.5, 10);
    // 仓库名与 URL 都不在模型文本里（只参与内部去重）。
    const serialized = JSON.stringify(model);
    expect(serialized).not.toContain("acme/app");
    expect(serialized).not.toContain("other/fork");
    expect(serialized).not.toContain("github.com");
  });

  it("counts a PR only when the session has in-window records", () => {
    const inputs = [
      session([priced("feat/a")], { prLinks: [link(10)] }),
      session([priced("feat/a", { timestamp: at(11, 1) })], { prLinks: [link(20)] })
    ];
    const model = build(inputs, { days: 7 });

    expect(model.prs.map((pr) => pr.number)).toEqual([10]);
    expect(model.total.sessions).toBe(1);
    expect(model.total.prLinkedSessions).toBe(1);
    expect(model.total.prCount).toBe(1);
  });

  it("keeps branch prLinkedCostUsd equal to the sum of that branch's PR parts", () => {
    const inputs = [
      session([priced("feat/a"), priced("feat/b")], { prLinks: [link(1), link(2)] }),
      session([priced("feat/a")], { prLinks: [] })
    ];
    const model = build(inputs);

    for (const branch of [...model.branches, ...model.special]) {
      const parts = model.prs.reduce((sum, pr) => {
        const split = pr.branches.find((item) => item.branchKey === branch.key);
        return sum + (split?.costUsd ?? 0);
      }, 0);
      expect(parts).toBeCloseTo(branch.prLinkedCostUsd, 10);
    }
    expect(model.prs.reduce((sum, pr) => sum + pr.costUsd, 0)).toBeCloseTo(
      model.total.prLinkedCostUsd,
      10
    );
  });
});

describe("buildBranchAttribution · ordering, aliases, determinism", () => {
  it("orders named branches by cost, then tokens, then label; specials last", () => {
    const inputs = [
      session([
        // 同成本 $3：feat/a 用 haiku 3M token（token 更多）→ 排在前面。
        record({ gitBranch: "feat/b", model: SONNET, usage: usage(1_000_000) }),
        record({
          gitBranch: "feat/a",
          model: "claude-haiku-4-5-20251001",
          usage: usage(3_000_000)
        }),
        record({ gitBranch: "HEAD", model: SONNET, usage: usage(9_000_000) }), // 成本 27，仍排最后
        priced(undefined)
      ])
    ];
    const model = build(inputs);

    expect(model.branches.map((row) => row.key)).toEqual(["feat/a", "feat/b"]);
    expect(model.special.map((row) => row.kind)).toEqual(["detached", "unlabeled"]);
    expect(model.special[1].costUsd).toBeCloseTo(3, 10);
    // 特殊行成本再高也不插进命名分支。
    expect(model.special[0].costUsd).toBeCloseTo(27, 10);
  });

  it("orders PRs by cost, then sessions, then number", () => {
    const inputs = [
      session([priced("feat/a")], { prLinks: [link(9)] }),
      session([priced("feat/a"), priced("feat/a")], { prLinks: [link(3)] })
    ];
    const model = build(inputs);

    expect(model.prs.map((pr) => pr.number)).toEqual([3, 9]);
  });

  it("assigns stable aliases by the full named-branch ranking; specials have none", () => {
    const inputs = [
      session([priced("feat/c"), priced("feat/a"), priced("feat/b"), priced(undefined)])
    ];
    const first = build(inputs);
    const second = build(inputs);

    expect(first.branches.map((row) => row.alias)).toEqual(["分支 1", "分支 2", "分支 3"]);
    expect(first.special.every((row) => row.alias === null)).toBe(true);
    expect(second.branches.map((row) => row.alias)).toEqual(first.branches.map((row) => row.alias));
    expect(second).toEqual(first);
  });

  it("uses an empty alias list when there are no named branches", () => {
    const inputs = [session([priced(undefined), record({ gitBranch: "HEAD", model: SONNET, usage: usage(1_000_000) })])];
    const model = build(inputs);

    expect(model.branches).toEqual([]);
    expect(model.special.map((row) => row.kind)).toEqual(["detached", "unlabeled"]);
    expect(model.special.every((row) => row.alias === null)).toBe(true);
  });

  it("is deterministic for the same inputs and never emits NaN/Infinity/repository/url", () => {
    const inputs = [
      session([priced("feat/a"), priced(undefined)], { prLinks: [link(397, "acme/secret")] })
    ];
    const first = build(inputs);
    const second = build(inputs);
    const serialized = JSON.stringify(first);

    expect(second).toEqual(first);
    expect(serialized).not.toContain("NaN");
    expect(serialized).not.toContain("Infinity");
    expect(serialized).not.toContain("acme/secret");
    expect(serialized).not.toContain("http");
  });
});

describe("buildBranchAttribution · empty and missing project", () => {
  it("returns an empty model when activeKey is null", () => {
    const model = build([session([priced("feat/a")])], { key: null });

    expect(model.project).toBeNull();
    expect(model.total).toMatchObject({
      costUsd: 0,
      tokens: 0,
      sessions: 0,
      records: 0,
      prCount: 0,
      known: true
    });
    expect(model.branches).toEqual([]);
    expect(model.special).toEqual([]);
    expect(model.prs).toEqual([]);
  });

  it("returns project null when the key does not match any input", () => {
    const model = build([session([priced("feat/a")], { projectLabel: "-other" })]);

    expect(model.project).toBeNull();
    expect(model.total.records).toBe(0);
  });

  it("keeps the project but reports zero records when nothing lands in the window", () => {
    const model = build([session([priced("feat/a", { timestamp: at(10, 1) })])]);

    expect(model.project).toEqual({ key: "-repo-alpha" });
    expect(model.total.records).toBe(0);
    expect(model.branches).toEqual([]);
  });
});
