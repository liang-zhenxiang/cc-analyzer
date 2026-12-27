import { describe, expect, it } from "vitest";
import { parseCodexRollout, parseCodexRolloutAsync } from "./parseCodexRollout";
import { codexProjectLabel, codexRolloutToUsageInput } from "../usage/codexInput";

/**
 * 合成的 Codex rollout 夹具：字段结构照本机 `~/.codex/sessions` 实测，
 * 值为假。**不复制任何真实会话内容**。
 */

const META_TS = "2026-11-03T01:30:47.332Z";
const TURN_TS = "2026-11-03T01:30:48.632Z";
const CWD = "/Users/tester/repo/demo";

function line(value: unknown): string {
  return JSON.stringify(value);
}

function meta(overrides: Record<string, unknown> = {}): string {
  return line({
    type: "session_meta",
    timestamp: META_TS,
    payload: {
      id: "rollout-uuid-0001",
      session_id: "codex-session-0001",
      timestamp: META_TS,
      cwd: CWD,
      model_provider: "custom",
      git: {
        branch: "feat/codex-source",
        commit_hash: "0123456789abcdef",
        repository_url: "https://example.invalid/repo.git"
      },
      ...overrides
    }
  });
}

function turnContext(model = "gpt-5-codex"): string {
  return line({
    type: "turn_context",
    timestamp: TURN_TS,
    payload: { model, effort: "medium", cwd: CWD }
  });
}

type Counters = {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  total: number;
};

function usage(
  timestamp: string,
  usage: Counters,
  turn: Counters,
  thread: Counters = turn
): string {
  const shape = (value: Counters) => ({
    input_tokens: value.input,
    cached_input_tokens: value.cached,
    cache_write_input_tokens: value.cacheWrite,
    output_tokens: value.output,
    reasoning_output_tokens: value.reasoning,
    total_tokens: value.total
  });
  return line({
    type: "token_usage_record",
    timestamp,
    payload: {
      usage: shape(usage),
      turn_token_usage: shape(turn),
      thread_token_usage: shape(thread)
    }
  });
}

/** 两条增量读数；turn 累计 = 两条之和（本机实测口径）。 */
const FIRST: Counters = {
  input: 14_176,
  cached: 2_048,
  cacheWrite: 0,
  output: 732,
  reasoning: 448,
  total: 14_908
};
const SECOND: Counters = {
  input: 15_659,
  cached: 12_000,
  cacheWrite: 0,
  output: 300,
  reasoning: 100,
  total: 15_959
};
const TURN_TOTAL: Counters = {
  input: FIRST.input + SECOND.input,
  cached: FIRST.cached + SECOND.cached,
  cacheWrite: 0,
  output: FIRST.output + SECOND.output,
  reasoning: FIRST.reasoning + SECOND.reasoning,
  total: FIRST.total + SECOND.total
};

function rolloutText(extraLines: string[] = []): string {
  return [
    meta(),
    turnContext(),
    usage("2026-11-03T01:30:54.616Z", FIRST, FIRST),
    // 坏行：看起来是相关类型（含类型标记）但 JSON 不完整 → 计入 invalidLines。
    '{"type":"token_usage_record", broken',
    usage("2026-11-03T01:30:58.658Z", SECOND, TURN_TOTAL),
    ...extraLines
  ].join("\n");
}

describe("parseCodexRollout", () => {
  it("提取会话元数据与增量用量事件", () => {
    const rollout = parseCodexRollout(rolloutText());

    expect(rollout.sessionId).toBe("codex-session-0001");
    expect(rollout.cwd).toBe(CWD);
    expect(rollout.gitBranch).toBe("feat/codex-source");
    expect(rollout.models).toEqual(["gpt-5-codex"]);
    expect(rollout.startedAt).toBe(Date.parse("2026-11-03T01:30:54.616Z"));
    expect(rollout.endedAt).toBe(Date.parse("2026-11-03T01:30:58.658Z"));
    expect(rollout.events).toHaveLength(2);
    expect(rollout.events.map((event) => event.model)).toEqual(["gpt-5-codex", "gpt-5-codex"]);
    // 坏行只计数，不中断其它行。
    expect(rollout.invalidLines).toBe(1);
    expect(rollout.skippedUsageRecords).toBe(0);
  });

  it("增量求和与 turn 累计一致（口径守卫）", () => {
    const rollout = parseCodexRollout(rolloutText());
    const summed = rollout.events.reduce(
      (acc, event) => ({
        input: acc.input + event.usage.inputTokens + event.usage.cacheReadTokens,
        output: acc.output + event.usage.outputTokens,
        cacheCreation: acc.cacheCreation + event.usage.cacheCreationTokens,
        total:
          acc.total +
          event.usage.inputTokens +
          event.usage.cacheReadTokens +
          event.usage.cacheCreationTokens +
          event.usage.outputTokens
      }),
      { input: 0, output: 0, cacheCreation: 0, total: 0 }
    );

    expect(summed.input).toBe(TURN_TOTAL.input);
    expect(summed.output).toBe(TURN_TOTAL.output);
    expect(summed.cacheCreation).toBe(0);
    // 四类计数器之和 == provider 的 total_tokens 之和：没有重复计数。
    expect(summed.total).toBe(TURN_TOTAL.total);
  });

  it("input 扣掉缓存读取，避免 input + cacheRead 重复计数", () => {
    const rollout = parseCodexRollout(rolloutText());
    // 本机实测 input_tokens 含 cached_input_tokens；Claude 的 input 不含缓存。
    expect(rollout.events[0]?.usage).toEqual({
      inputTokens: FIRST.input - FIRST.cached,
      outputTokens: FIRST.output,
      cacheCreationTokens: 0,
      cacheReadTokens: FIRST.cached
    });
  });

  it("四类之和 == 原始 total，且 input + cacheRead == 原始 input_tokens", () => {
    const rollout = parseCodexRollout(rolloutText());
    const originals = [FIRST, SECOND];

    rollout.events.forEach((event, index) => {
      const original = originals[index]!;
      const usage = event.usage;

      // 核心恒等式：total_tokens = input_tokens + output_tokens。
      expect(original.input + original.output).toBe(original.total);

      // 缓存只出现在 cacheRead 里一次；非缓存输入 + 缓存 = 原始 input_tokens。
      expect(usage.cacheReadTokens).toBe(original.cached);
      expect(usage.inputTokens + usage.cacheReadTokens).toBe(original.input);

      // 适配后的四类之和与 provider 的 total 逐条一致。
      expect(
        usage.inputTokens +
          usage.outputTokens +
          usage.cacheCreationTokens +
          usage.cacheReadTokens
      ).toBe(original.total);
    });
  });

  it("reasoning_output_tokens 不重复计入 output", () => {
    const rollout = parseCodexRollout(rolloutText());
    // FIRST.output 已是「含 reasoning 的 completion 总数」。
    expect(rollout.events[0]?.usage.outputTokens).toBe(FIRST.output);
    expect(rollout.events[0]?.usage.outputTokens).not.toBe(FIRST.output + FIRST.reasoning);
  });

  it("reasoning 的数值变化不影响 output 的适配结果", () => {
    const parseWithReasoning = (reasoning: number) =>
      parseCodexRollout(
        [
          meta(),
          turnContext(),
          usage("2026-11-03T01:30:54.616Z", { ...FIRST, reasoning }, FIRST)
        ].join("\n")
      ).events[0]?.usage;

    const low = parseWithReasoning(0);
    const high = parseWithReasoning(9_999);

    expect(low?.outputTokens).toBe(FIRST.output);
    expect(high?.outputTokens).toBe(FIRST.output);
    // reasoning 只是 output 的拆分：改它不会把 output 再叠加一次。
    expect(low).toEqual(high);
  });

  it("cached > input 时非缓存输入夹到 0，不出现负数", () => {
    const abnormal = {
      input: 100,
      cached: 500,
      cacheWrite: 0,
      output: 10,
      reasoning: 0,
      total: 110
    };
    const rollout = parseCodexRollout(
      [meta(), turnContext(), usage("2026-11-03T01:30:54.616Z", abnormal, abnormal)].join(
        "\n"
      )
    );
    const adapted = rollout.events[0]?.usage;

    expect(adapted?.inputTokens).toBe(0);
    expect(adapted?.cacheReadTokens).toBe(500);
    expect(adapted?.inputTokens).toBeGreaterThanOrEqual(0);
  });

  it("cache_write_input_tokens 原样进入 cacheCreation，且不改变 input", () => {
    const withWrite = {
      input: 1_000,
      cached: 400,
      cacheWrite: 200,
      output: 50,
      reasoning: 10,
      total: 1_050
    };
    const rollout = parseCodexRollout(
      [meta(), turnContext(), usage("2026-11-03T01:30:54.616Z", withWrite, withWrite)].join(
        "\n"
      )
    );

    // 定案口径：只扣 cached；cache write 原样单列（假设它不计入 input_tokens）。
    expect(rollout.events[0]?.usage).toEqual({
      inputTokens: 1_000 - 400,
      outputTokens: 50,
      cacheCreationTokens: 200,
      cacheReadTokens: 400
    });
    // cacheWrite 既没有从 input 里扣掉，也没有混进 cacheRead。
    expect(rollout.events[0]?.usage.inputTokens).toBe(withWrite.input - withWrite.cached);
    expect(rollout.events[0]?.usage.cacheReadTokens).toBe(withWrite.cached);
  });

  it("缺 usage 的用量记录只丢该条", () => {
    const rollout = parseCodexRollout(
      [
        meta(),
        turnContext(),
        line({ type: "token_usage_record", timestamp: META_TS, payload: {} }),
        usage("2026-11-03T01:30:54.616Z", FIRST, FIRST)
      ].join("\n")
    );

    expect(rollout.events).toHaveLength(1);
    expect(rollout.skippedUsageRecords).toBe(1);
    expect(rollout.events[0]?.usage.inputTokens).toBe(FIRST.input - FIRST.cached);
  });

  it("缺 session_meta 时仍解析用量；cwd 可退回 turn_context", () => {
    const rollout = parseCodexRollout(
      [turnContext(), usage("2026-11-03T01:30:54.616Z", FIRST, FIRST)].join("\n")
    );

    expect(rollout.sessionId).toBeNull();
    // turn_context 也带 cwd——没有 session_meta 时它是唯一可用的工作目录。
    expect(rollout.cwd).toBe(CWD);
    expect(rollout.gitBranch).toBeNull();
    expect(rollout.events).toHaveLength(1);
    expect(rollout.startedAt).toBe(Date.parse("2026-11-03T01:30:54.616Z"));
  });

  it("未知类型与坏行被忽略，不影响已知记录", () => {
    const rollout = parseCodexRollout(
      rolloutText([
        line({ type: "event_msg", timestamp: META_TS, payload: { text: "ignored" } }),
        line({ type: "response_item", timestamp: META_TS, payload: { text: "ignored" } }),
        line({ type: "world_state", timestamp: META_TS, payload: {} }),
        line({ type: "compacted", timestamp: META_TS, payload: {} })
      ])
    );

    expect(rollout.events).toHaveLength(2);
    expect(rollout.invalidLines).toBe(1);
    expect(rollout.skippedUsageRecords).toBe(0);
  });

  it("隐私守卫：消息 / reasoning / 工具输出原文不进入解析结果", () => {
    const sentinel = "CODEX-PRIVATE-SENTINEL-7f3c";
    const rollout = parseCodexRollout(
      rolloutText([
        meta({ base_instructions: sentinel }),
        line({
          type: "response_item",
          timestamp: META_TS,
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: sentinel }],
            reasoning: sentinel
          }
        }),
        line({
          type: "event_msg",
          timestamp: META_TS,
          payload: { type: "agent_message", message: sentinel, tool_output: sentinel }
        }),
        line({
          type: "token_usage_record",
          timestamp: "2026-11-03T01:31:00.000Z",
          payload: {
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              reasoning_output_tokens: 1,
              total_tokens: 2
            },
            message: sentinel,
            reasoning: sentinel
          }
        })
      ])
    );

    expect(JSON.stringify(rollout)).not.toContain(sentinel);
    // 合成事件只留数字与模型名；raw 不携带任何原文。
    expect(Object.keys(rollout.events[0] ?? {}).sort()).toEqual([
      "model",
      "timestamp",
      "usage"
    ]);
  });

  it("没有用量事件时起止时间退回 session_meta.timestamp", () => {
    const rollout = parseCodexRollout(meta());

    expect(rollout.events).toEqual([]);
    expect(rollout.startedAt).toBe(Date.parse(META_TS));
    expect(rollout.endedAt).toBe(Date.parse(META_TS));
  });

  it("异步版本与同步版本产出完全一致（口径只有一处）", async () => {
    const text = rolloutText();
    const sync = parseCodexRollout(text);
    const chunked = await parseCodexRolloutAsync(text);

    expect(chunked).toEqual(sync);
  });
});

describe("codexRolloutToUsageInput", () => {
  it("每条用量事件合成一条 assistant 记录，不携带原文", () => {
    const input = codexRolloutToUsageInput(parseCodexRollout(rolloutText()));

    expect(input).not.toBeNull();
    expect(input?.source).toBe("codex");
    expect(input?.projectLabel).toBe("demo");
    expect(input?.projectPath).toBe(CWD);
    expect(input?.records).toHaveLength(2);
    expect(input?.records.every((record) => record.kind === "assistant")).toBe(true);
    expect(input?.records.every((record) => record.text === "" && record.raw === null)).toBe(true);
    expect(input?.records[0]?.model).toBe("gpt-5-codex");
    expect(input?.records[0]?.usage?.inputTokens).toBe(FIRST.input - FIRST.cached);
  });

  it("没有用量事件的 rollout 不产生输入", () => {
    const input = codexRolloutToUsageInput(parseCodexRollout(meta()));
    expect(input).toBeNull();
  });

  it("可选路径只写入 sessionPath，供标签中心关联本机备注（Issue #551）", () => {
    const rollout = parseCodexRollout(rolloutText());
    const path = "/Users/tester/.codex/sessions/2026/12/01/rollout.jsonl";
    const withPath = codexRolloutToUsageInput(rollout, path);
    expect(withPath?.sessionPath).toBe(path);
    expect(withPath?.projectPath).toBe(CWD);
    // 不传路径时形状与之前一致（不新增 undefined 键）。
    const withoutPath = codexRolloutToUsageInput(rollout);
    expect(withoutPath).not.toBeNull();
    expect("sessionPath" in (withoutPath as object)).toBe(false);
  });

  it("projectLabel 取 cwd 末段；缺 cwd 时退回显式名字", () => {
    expect(codexProjectLabel("/Users/tester/repo/demo")).toBe("demo");
    expect(codexProjectLabel("/Users/tester/repo/demo/")).toBe("demo");
    expect(codexProjectLabel(null)).toBe("Codex");
  });
});
