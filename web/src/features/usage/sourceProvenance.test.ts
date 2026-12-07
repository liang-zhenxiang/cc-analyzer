import { describe, expect, it } from "vitest";
import type { ProjectBucket, SourceBucket, UsageSource } from "./usageAggregations";
import {
  apportionSourcePercents,
  buildSourceProvenance,
  projectSourceClause,
  projectSourceSplit
} from "./sourceProvenance";

function bucket(
  input: number,
  output = 0,
  sessions = 1
): SourceBucket {
  return { input, output, cacheCreation: 0, cacheRead: 0, sessions };
}

function project(
  claude: SourceBucket | null,
  codex: SourceBucket | null
): ProjectBucket {
  const bySource = new Map<UsageSource, SourceBucket>();
  if (claude) bySource.set("claude", claude);
  if (codex) bySource.set("codex", codex);
  const total = [...bySource.values()].reduce(
    (sum, entry) => sum + entry.input + entry.output,
    0
  );
  const sessions = [...bySource.values()].reduce((sum, entry) => sum + entry.sessions, 0);
  return {
    input: total,
    output: 0,
    cacheCreation: 0,
    cacheRead: 0,
    sessions,
    bySource
  };
}

describe("sourceProvenance", () => {
  it("returns null for a Claude-only window", () => {
    const totals = new Map<UsageSource, SourceBucket>([["claude", bucket(1_000)]]);
    expect(buildSourceProvenance(totals)).toBeNull();
    expect(buildSourceProvenance(undefined)).toBeNull();
  });

  it("gives Codex 100% when it is the only source", () => {
    const provenance = buildSourceProvenance(new Map<UsageSource, SourceBucket>([["codex", bucket(30_800, 0, 1)]]))!;

    expect(provenance.tokens).toEqual({ claude: 0, codex: 30_800 });
    expect(provenance.percents).toEqual({ claude: 0, codex: 100 });
    expect(provenance.shares.codex).toBe(1);
    expect(provenance.codexPercentLabel).toBe("100%");
  });

  it("splits a mixed window by token and keeps the integers summing to 100", () => {
    const provenance = buildSourceProvenance(
      new Map<UsageSource, SourceBucket>([
        ["claude", bucket(750, 0, 2)],
        ["codex", bucket(250, 0, 1)]
      ])
    )!;

    expect(provenance.percents).toEqual({ claude: 75, codex: 25 });
    expect(provenance.sessions).toEqual({ claude: 2, codex: 1 });
    expect(provenance.percents.claude + provenance.percents.codex).toBe(100);
  });

  it("uses the largest-remainder method instead of rounding each share", () => {
    // 1/3 与 2/3：各自四舍五入会得到 33 + 67 = 100（碰巧对），
    // 但 1/7 这类会得到 14 + 86；这里直接钉住「合计恒为 100」这一条。
    expect(apportionSourcePercents({ claude: 2, codex: 1 })).toEqual({
      claude: 67,
      codex: 33
    });
    expect(apportionSourcePercents({ claude: 6, codex: 1 })).toEqual({
      claude: 86,
      codex: 14
    });
    // 并列时 Claude 优先拿到剩余名额，同一输入结果稳定。
    expect(apportionSourcePercents({ claude: 1, codex: 1 })).toEqual({
      claude: 50,
      codex: 50
    });
  });

  it("prints <1% for a positive share that rounds to zero", () => {
    const provenance = buildSourceProvenance(
      new Map<UsageSource, SourceBucket>([
        ["claude", bucket(9_999)],
        ["codex", bucket(1)]
      ])
    )!;

    expect(provenance.percents.codex).toBe(0);
    expect(provenance.codexPercentLabel).toBe("<1%");
  });

  it("gives a Claude-only project no split, and describes a mixed one", () => {
    expect(projectSourceSplit(project(bucket(100), null))).toBeNull();
    expect(projectSourceSplit({ input: 100, output: 0, cacheCreation: 0, cacheRead: 0, sessions: 1 })).toBeNull();

    const split = projectSourceSplit(project(bucket(68), bucket(32)))!;
    expect(split.hasClaude).toBe(true);
    expect(split.hasCodex).toBe(true);
    expect(split.note).toBe("含 Codex 32%");
    expect(projectSourceClause(split)).toBe("Claude 68% · Codex 32%");
  });

  it("describes a Codex-only project without a fake Claude 0%", () => {
    const split = projectSourceSplit(project(null, bucket(100)))!;

    expect(split.hasClaude).toBe(false);
    expect(split.note).toBe("含 Codex 100%");
    expect(projectSourceClause(split)).toBe("全部来自 Codex");
  });
});
