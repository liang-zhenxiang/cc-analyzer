import { describe, expect, it } from "vitest";
import type { SessionMeta } from "./metadataCache";
import { parseJsonlText } from "./parseJsonl";
import {
  normalizeClaudeProjection,
  projectParsedSession
} from "./parseJsonlProjection";
import { aggregateRange, aggregateSessionInput } from "../usage/usageAggregations";
import { mergeErrorStats } from "../usage/errorStats";
import { toolCensus } from "../usage/toolCensus";
import { compactionStats } from "../usage/compactionStats";
import { buildUsageCalendar } from "../usage/usageCalendar";
import { buildCostHeatmap } from "../usage/costHeatmap";
import {
  usageInputFromParsed,
  usageInputFromProjection
} from "../usage/usageInput";

import basic from "../../../tests/fixtures/session-basic.jsonl?raw";
import enhanced from "../../../tests/fixtures/session-parser-enhanced.jsonl?raw";
import tokenUsage from "../../../tests/fixtures/session-token-usage.jsonl?raw";
import compact from "../../../tests/fixtures/compact-session.jsonl?raw";
import errors from "../../../tests/fixtures/error-session.jsonl?raw";
import census from "../../../tests/fixtures/tool-census-session.jsonl?raw";
import changedFiles from "../../../tests/fixtures/changed-files-session.jsonl?raw";
import cost from "../../../tests/fixtures/cost-session.jsonl?raw";
import days from "../../../tests/fixtures/usage-dashboard-days.jsonl?raw";
import models from "../../../tests/fixtures/usage-dashboard-models.jsonl?raw";
import duration from "../../../tests/fixtures/session-duration-model.jsonl?raw";
import subagent from "../../../tests/fixtures/session-subagent.jsonl?raw";

/**
 * 投影与完整解析的**逐位一致**（Issue #455）。
 *
 * 同一批夹具分别喂给两条路径：完整解析 → `usageInputFromParsed`，投影 →
 * `usageInputFromProjection`；然后在同一窗口上重跑页面实际消费的聚合。
 * 任何一处忍不住「差不多」都会在这里变成红。
 */

const NOW = Date.parse("2026-10-03T12:30:00.000Z");
const FIXTURES: Array<{ name: string; text: string }> = [
  { name: "session-basic", text: basic },
  { name: "session-parser-enhanced", text: enhanced },
  { name: "session-token-usage", text: tokenUsage },
  { name: "compact-session", text: compact },
  { name: "error-session", text: errors },
  { name: "tool-census-session", text: census },
  { name: "changed-files-session", text: changedFiles },
  { name: "cost-session", text: cost },
  { name: "usage-dashboard-days", text: days },
  { name: "usage-dashboard-models", text: models },
  { name: "session-duration-model", text: duration },
  { name: "session-subagent", text: subagent }
];

function metaFor(name: string): SessionMeta {
  return {
    path: `/fixtures/${name}.jsonl`,
    projectLabel: `-fixture-${name}`,
    mtimeMs: 1_700_000_000_000,
    sizeBytes: 1,
    hasRecords: true
  };
}

function pairOf(name: string, text: string) {
  const parsed = parseJsonlText(text, `/fixtures/${name}.jsonl`);
  const projection = projectParsedSession(parsed);
  const meta = metaFor(name);
  return {
    parsed,
    projection,
    full: usageInputFromParsed(parsed, meta),
    projected: usageInputFromProjection(projection, meta)
  };
}

describe("projectParsedSession", () => {
  it("keeps every numeric reading identical to the full parse", () => {
    for (const fixture of FIXTURES) {
      const { full, projected } = pairOf(fixture.name, fixture.text);

      expect(
        aggregateSessionInput(projected),
        `${fixture.name}: aggregateSessionInput`
      ).toEqual(aggregateSessionInput(full));
      expect(
        aggregateRange([projected], 30, NOW),
        `${fixture.name}: aggregateRange`
      ).toEqual(aggregateRange([full], 30, NOW));
      expect(
        toolCensus([projected], 30, NOW),
        `${fixture.name}: toolCensus`
      ).toEqual(toolCensus([full], 30, NOW));
      expect(
        compactionStats([projected], 30, NOW),
        `${fixture.name}: compactionStats`
      ).toEqual(compactionStats([full], 30, NOW));
      expect(
        buildUsageCalendar([projected], NOW),
        `${fixture.name}: buildUsageCalendar`
      ).toEqual(buildUsageCalendar([full], NOW));
      expect(
        buildCostHeatmap([projected], 30, NOW),
        `${fixture.name}: buildCostHeatmap`
      ).toEqual(buildCostHeatmap([full], 30, NOW));
    }
  });

  it("keeps every error count identical (previews are body text and may be empty)", () => {
    for (const fixture of FIXTURES) {
      const { full, projected } = pairOf(fixture.name, fixture.text);
      const fullStats = mergeErrorStats([full], 30, NOW);
      const projectedStats = mergeErrorStats([projected], 30, NOW);

      expect(projectedStats.total, `${fixture.name}: total`).toEqual(fullStats.total);
      expect(projectedStats.byTool, `${fixture.name}: byTool`).toEqual(fullStats.byTool);
      expect(projectedStats.byProject, `${fixture.name}: byProject`).toEqual(
        fullStats.byProject
      );
      expect(projectedStats.daily, `${fixture.name}: daily`).toEqual(fullStats.daily);
      expect(projectedStats.anomalyThreshold, `${fixture.name}: threshold`).toBe(
        fullStats.anomalyThreshold
      );
      expect(projectedStats.toolCalls, `${fixture.name}: toolCalls`).toBe(
        fullStats.toolCalls
      );
      expect(
        projectedStats.events.map(({ preview: _preview, ...rest }) => rest),
        `${fixture.name}: events (without body preview)`
      ).toEqual(fullStats.events.map(({ preview: _preview, ...rest }) => rest));
      // 投影里预览必须是空串：正文没有落盘，也没有被伪装成别的东西。
      for (const event of projectedStats.events) {
        expect(event.preview).toBe("");
      }
    }
  });

  it("drops every body-bearing field", () => {
    for (const fixture of FIXTURES) {
      const { projection } = pairOf(fixture.name, fixture.text);
      for (const record of [...projection.records, ...projection.sidechainMessages]) {
        expect(record.text).toBe("");
        expect(record.raw).toBeNull();
        expect(record.toolInput).toBeUndefined();
        expect(record.toolResult).toBeUndefined();
        expect(record.structuredResult).toBeUndefined();
        expect(record.contentBlocks).toBeUndefined();
        expect(record.childSessionPath).toBeUndefined();
      }
      for (const event of projection.compactEvents) {
        expect(event.summaryText).toBeNull();
        expect(event.raw).toBeUndefined();
      }
    }
  });

  it("round-trips through the cache normalizer without changing any number", () => {
    for (const fixture of FIXTURES) {
      const { projection } = pairOf(fixture.name, fixture.text);
      const disk = JSON.parse(JSON.stringify(projection)) as unknown;
      const restored = normalizeClaudeProjection(disk);
      expect(restored, fixture.name).not.toBeNull();

      const meta = metaFor(fixture.name);
      expect(
        aggregateSessionInput(usageInputFromProjection(restored!, meta)),
        `${fixture.name}: restored aggregate`
      ).toEqual(aggregateSessionInput(usageInputFromProjection(projection, meta)));
    }
  });

  it("never writes message text, tool output or compact summaries to disk", () => {
    const MESSAGE = "PROJECTION-MESSAGE-SENTINEL-7f3a";
    const TOOL_INPUT = "PROJECTION-TOOL-INPUT-SENTINEL-9c1d";
    const TOOL_OUTPUT = "PROJECTION-TOOL-OUTPUT-SENTINEL-2b8e";
    const SUMMARY = "PROJECTION-COMPACT-SUMMARY-SENTINEL-4d6f";
    const text = [
      JSON.stringify({
        type: "user",
        timestamp: "2026-10-02T10:00:00.000Z",
        uuid: "p-u1",
        message: { role: "user", content: MESSAGE }
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-10-02T10:00:01.000Z",
        uuid: "p-a1",
        message: {
          id: "p-msg-1",
          role: "assistant",
          model: "claude-sonnet-4-5-20250929",
          content: [
            {
              type: "tool_use",
              id: "p-tool-1",
              name: "Bash",
              input: { command: `echo ${TOOL_INPUT}` }
            }
          ],
          usage: { input_tokens: 100, output_tokens: 10 }
        }
      }),
      JSON.stringify({
        type: "user",
        timestamp: "2026-10-02T10:00:02.000Z",
        uuid: "p-tr1",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "p-tool-1",
              content: TOOL_OUTPUT
            }
          ]
        }
      }),
      JSON.stringify({
        type: "system",
        subtype: "compact_boundary",
        timestamp: "2026-10-02T10:01:00.000Z",
        uuid: "p-cb1",
        compactMetadata: { trigger: "auto", preTokens: 10, postTokens: 4 }
      }),
      JSON.stringify({
        type: "user",
        timestamp: "2026-10-02T10:01:01.000Z",
        uuid: "p-sum1",
        parentUuid: "p-cb1",
        isCompactSummary: true,
        message: { role: "user", content: SUMMARY }
      })
    ].join("\n");

    const projection = projectParsedSession(parseJsonlText(text, "/fixtures/privacy.jsonl"));
    const serialized = JSON.stringify(projection);

    for (const sentinel of [MESSAGE, TOOL_INPUT, TOOL_OUTPUT, SUMMARY]) {
      expect(serialized).not.toContain(sentinel);
    }
    // 聚合需要的分类仍在（不是把工具记录整条删掉）。
    expect(projection.records.some((record) => record.toolName === "Bash")).toBe(true);
    expect(projection.health.records).toBe(4);
  });

  it("turns a manually planted body in the cache into an empty string", () => {
    const { projection } = pairOf("session-basic", basic);
    const poisoned = JSON.parse(JSON.stringify(projection)) as Record<string, unknown>;
    const records = poisoned.records as Array<Record<string, unknown>>;
    records[0] = { ...records[0], text: "PLANTED-BODY", raw: { secret: "PLANTED-RAW" } };
    const restored = normalizeClaudeProjection(poisoned);
    expect(restored).not.toBeNull();
    expect(restored!.records[0].text).toBe("");
    expect(restored!.records[0].raw).toBeNull();
  });

  it("rejects malformed projections instead of serving half a reading", () => {
    const { projection } = pairOf("session-basic", basic);
    const broken = JSON.parse(JSON.stringify(projection)) as Record<string, unknown>;
    const records = broken.records as Array<Record<string, unknown>>;
    records[0] = { ...records[0], kind: "mystery" };
    expect(normalizeClaudeProjection(broken)).toBeNull();
    expect(normalizeClaudeProjection(null)).toBeNull();
    expect(normalizeClaudeProjection([])).toBeNull();
  });
});
