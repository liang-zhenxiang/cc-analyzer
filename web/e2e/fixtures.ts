import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test as base, expect } from "@playwright/test";
import { addTokenRange, measureRequestShape } from "../src/features/sessions/requestShape";
import { installTauriMock, type MockScenario } from "./tauri-mock";

const here = path.dirname(fileURLToPath(import.meta.url));

/** 读取 `web/tests/fixtures/` 下的夹具——与单元测试共用同一批数据 */
export function fixture(name: string): string {
  return readFileSync(path.join(here, "..", "tests", "fixtures", name), "utf8");
}

/**
 * `web/package.json` 的 version：e2e 里「当前版本」的唯一事实来源。
 *
 * 写死它会让每一版归档截图的顶栏版本徽章都停在旧版本——v0.10.0 那一代就是
 * 桩忘了跟着发版走，截图在撒谎而没人发现。e2e 跑在 node 里，直接读文件；
 * 读不到或形状不对就抛错：仓库完整时这条路径不该有降级，静默降级只会把
 * 问题重新藏进截图。防「机制被退化成写死」由 scripts/check-e2e-mock-version.sh
 * 负责。
 */
export const APP_VERSION: string = (() => {
  const parsed: unknown = JSON.parse(readFileSync(path.join(here, "..", "package.json"), "utf8"));
  if (typeof parsed === "object" && parsed !== null && "version" in parsed) {
    const version = (parsed as Record<string, unknown>).version;
    if (typeof version === "string" && version !== "") return version;
  }
  throw new Error("web/package.json 缺少可用的 version 字段——e2e 的版本桩依赖它");
})();

/**
 * 真实 Claude Code 把项目目录名取为 cwd 的路径分隔符替换成 `-`
 * （`/repo/demo` → `-repo-demo`），这里照做，免得夹具与真实布局不一致。
 */
function projectDir(cwd: string): string {
  return cwd.replace(/\//g, "-");
}

const HOME = "/Users/e2e";
const APP_DATA = "/Users/e2e/Library/Application Support/io.github.liang-zhenxiang.cc-analyzer";

type SessionSeed = { cwd: string; id: string; content: string };

function sessionsToFiles(seeds: SessionSeed[]): Record<string, string> {
  const files: Record<string, string> = {};
  for (const seed of seeds) {
    // 夹具正文的 cwd 是写作时的占位；种子声明的 cwd 才是文件实际装载到的
    // 项目目录。统一改写让两者一致，否则 title 提示与分组目录对不上。
    const content = seed.content.replace(/"cwd":"[^"]*"/g, `"cwd":"${seed.cwd}"`);
    files[`${HOME}/.claude/projects/${projectDir(seed.cwd)}/${seed.id}.jsonl`] = content;
  }
  return files;
}

const SESSION_SEEDS: SessionSeed[] = [
  { cwd: "/repo/demo", id: "3d2a5442-9c65-4b28-9c30-bb3d1a1b1a11", content: fixture("session-basic.jsonl") },
  { cwd: "/repo/subagent", id: "3d2a5442-9c65-4b28-9c30-bb3d1a1b2a22", content: fixture("session-subagent.jsonl") },
  { cwd: "/repo/enhanced", id: "3d2a5442-9c65-4b28-9c30-bb3d1a1b3a33", content: fixture("session-parser-enhanced.jsonl") },
  { cwd: "/repo/errors", id: "3d2a5442-9c65-4b28-9c30-bb3d1a1b4a44", content: fixture("session-errors.jsonl") },
  { cwd: "/repo/duration", id: "3d2a5442-9c65-4b28-9c30-bb3d1a1b5a55", content: fixture("session-duration-model.jsonl") },
  { cwd: "/repo/usage-days", id: "3d2a5442-9c65-4b28-9c30-bb3d1a1b6a66", content: fixture("usage-dashboard-days.jsonl") },
  { cwd: "/repo/usage-models", id: "3d2a5442-9c65-4b28-9c30-bb3d1a1b7a77", content: fixture("usage-dashboard-models.jsonl") },
  // 终端转义序列（颜色、进度回车、OSC 标题）的真身：ANSI 渲染的端到端与真机
  // 断言都靠它，没有它那几条断言会变成「空场景下恒真」。
  { cwd: "/repo/ansi", id: "3d2a5442-9c65-4b28-9c30-bb3d1a1b8a88", content: fixture("session-ansi.jsonl") }
];

/** 默认场景：八个项目、八份会话——正常、子 agent、解析增强、错误、时长模型、两个用量仪表盘夹具，加一份终端转义夹具 */
export function defaultScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  return {
    home: HOME,
    appData: APP_DATA,
    files: sessionsToFiles(SESSION_SEEDS),
    monitor: { port: 8090, alive: false },
    // 顶栏版本徽章读它；与 web/package.json 同源，截图上的版本号才是真的
    updater: { currentVersion: APP_VERSION },
    claudeStdout: [
      "## 会话概览",
      "",
      "- 总时长：3 分 12 秒",
      "- 工具调用：7 次",
      "",
      "## 主要发现",
      "",
      "1. 首次响应耗时偏长。",
      "2. 子 agent 占用了约三分之一的墙钟时间。"
    ],
    savePath: `${HOME}/report.md`,
    ...overrides
  };
}

/** 夹具里最新的活动日（usage-dashboard-models 的 2026-10-01）——时间平移的锚点 */
const NEWEST_FIXTURE_DAY = Date.UTC(2026, 9, 1);

/** 把内容里全部 `"timestamp"` 整体平移 N 天（UTC 日历日，保留当天时刻）。 */
export function shiftDays(content: string, offsetDays: number): string {
  // `:\s*`：夹具不全是紧凑 JSON——compact-session.jsonl 的字段冒号后带空格，
  // 只匹配无空格形式会把整个平移变成空操作（事件留在窗外、面板读到 0 次）。
  return content.replace(/"timestamp":\s*"([^"]+)"/g, (match, iso: string) => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return match;
    date.setUTCDate(date.getUTCDate() + offsetDays);
    return `"timestamp":"${date.toISOString()}"`;
  });
}

/**
 * 把默认场景的会话整体平移到「最新活动日在昨天」。
 *
 * 用量仪表盘的时间窗相对 `Date.now()`，而夹具时间戳是写死的——不平移，
 * 三天后相关断言就会假红（或者更糟：假绿）。整场景统一偏移，会话之间的
 * 相对日期保持不变；旧夹具（2026-01-02、1970）平移后依然在窗外，
 * 窗内就只有两个 usage 夹具，计数因此是确定的。
 */
export function recentActivityScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const target = Date.UTC(yesterday.getFullYear(), yesterday.getMonth(), yesterday.getDate());
  const offsetDays = Math.round((target - NEWEST_FIXTURE_DAY) / 86_400_000);
  const base = defaultScenario(overrides);
  const files: Record<string, string> = {};
  for (const [path, content] of Object.entries(base.files)) {
    files[path] = path.endsWith(".jsonl") ? shiftDays(content, offsetDays) : content;
  }
  return { ...base, files };
}

/**
 * Issue #413 的 Fable 场景：一个会话、两条 assistant 记录，周窗内 token 总量
 * 可精确控制。时间戳按「两天前」生成——固定日期在几周后就会滑出 7 天窗。
 * 只保留这份会话：默认夹具的日期会让周用量不可预测，比例也就无法逐字断言。
 */
function fableFiles(fableTokens: number, otherTokens: number): Record<string, string> {
  const at = Date.now() - 2 * 86_400_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const sessionId = "fable-0001";
  const assistant = (suffix: string, model: string, tokens: number) =>
    JSON.stringify({
      type: "assistant",
      sessionId,
      cwd: "/repo/fable",
      gitBranch: "main",
      version: "2.1.0",
      timestamp: iso(at + (suffix === "a1" ? 5_000 : 10_000)),
      uuid: `fable-${suffix}`,
      parentUuid: suffix === "a1" ? "fable-u1" : "fable-a1",
      isSidechain: false,
      message: {
        id: `fable-msg-${suffix}`,
        role: "assistant",
        model,
        content: [{ type: "text", text: "一轮调用。" }],
        usage: {
          input_tokens: tokens,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0
        }
      }
    });
  const content = [
    JSON.stringify({
      type: "user",
      sessionId,
      cwd: "/repo/fable",
      gitBranch: "main",
      version: "2.1.0",
      timestamp: iso(at),
      uuid: "fable-u1",
      parentUuid: null,
      isSidechain: false,
      message: { role: "user", content: "本周 Fable 占多少？" }
    }),
    assistant("a1", "claude-fable-5-1", fableTokens),
    assistant("a2", "claude-opus-4-1", otherTokens)
  ].join("\n");

  return { [`${HOME}/.claude/projects/-repo-fable/${sessionId}.jsonl`]: content };
}

/** 周用量 1,000,000 token、Fable 占 75%：比例读数逐字可断言。 */
export function fablePlanScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  return { ...defaultScenario(overrides), files: fableFiles(750_000, 250_000) };
}

/** 周用量 999,999 token：低于 100 万样本门槛，写「占比样本不足」。 */
export function fableLowSampleScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  return { ...defaultScenario(overrides), files: fableFiles(400_000, 599_999) };
}

/**
 * 一个仍在进行中的 5 小时窗口（首条记录在一小时前）：用于断言开窗态下
 * 「距关闭 2 小时 58 分 · 18:41」这种组合值在版式里的处理（Issue #413）。
 */
export function activeWindowScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const at = Date.now() - 3_600_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const sessionId = "active-0001";
  const content = [
    JSON.stringify({
      type: "user",
      sessionId,
      cwd: "/repo/active",
      gitBranch: "main",
      version: "2.1.0",
      timestamp: iso(at),
      uuid: "active-u1",
      parentUuid: null,
      isSidechain: false,
      message: { role: "user", content: "窗口还开着" }
    }),
    JSON.stringify({
      type: "assistant",
      sessionId,
      cwd: "/repo/active",
      gitBranch: "main",
      version: "2.1.0",
      timestamp: iso(at + 5_000),
      uuid: "active-a1",
      parentUuid: "active-u1",
      isSidechain: false,
      message: {
        id: "active-msg-a1",
        role: "assistant",
        model: "claude-sonnet-4-5-20250929",
        content: [{ type: "text", text: "还在烧。" }],
        usage: {
          input_tokens: 40_000,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0
        }
      }
    })
  ].join("\n");

  return {
    ...defaultScenario(overrides),
    files: { [`${HOME}/.claude/projects/-repo-active/${sessionId}.jsonl`]: content }
  };
}

/** 错误夹具里最新的活动日（error-session 的 2026-10-03）——错误场景的平移锚点 */
const ERROR_FIXTURE_NEWEST_DAY = Date.UTC(2026, 9, 3);

/** 「最新活动日在昨天」的共用偏移（天）：全部场景共用同一平移策略。 */
function offsetToYesterday(newestDay: number): number {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const target = Date.UTC(yesterday.getFullYear(), yesterday.getMonth(), yesterday.getDate());
  return Math.round((target - newestDay) / 86_400_000);
}

/** Codex 夹具里最新的活动日（2026-12-01）——Codex 场景的平移锚点。 */
const CODEX_FIXTURE_NEWEST_DAY = Date.UTC(2026, 11, 1);

/**
 * Codex 来源场景（Issue #445 第一步）。
 *
 * 只装一份真实形状的 rollout，不叠默认八份：读数要能逐字对账。
 * 两次 `token_usage_record` 是**增量**读数，四类计数器合计
 * 30,800 = 10,500 + 20,300（两次 `total_tokens` 之和）——据此可以断言
 * input 里的缓存部分没有被 `cacheRead` 重复计算。时间戳平移到昨天，
 * 7 / 30 / 90 三档都在窗内。
 *
 * 夹具里刻意埋了消息与 reasoning 的哨兵文本；页面与 DOM 都不该出现它们。
 */
export function codexScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const offset = offsetToYesterday(CODEX_FIXTURE_NEWEST_DAY);
  const content = shiftDays(fixture("codex-rollout.jsonl"), offset);
  // Issue #489：Codex 会话面板按 `mtime ≥ now − 90d` 收窄扫描。夹具正文
  // 平移到昨天，mtime 也得跟着「最近」——否则默认的固定旧值会让「近 90 天」
  // 一条都不剩。需要旧 mtime 的用例仍可用 overrides 覆盖。
  const base = emptyScenario({ statMtimeMs: Date.now(), ...overrides });
  return {
    ...base,
    updater: { currentVersion: APP_VERSION, ...overrides.updater },
    files: {
      ...base.files,
      [`${HOME}/.codex/sessions/2026/12/01/rollout-2026-12-01T10-00-00-codex-e2e-0001.jsonl`]: content
    }
  };
}

/**
 * Codex 渐进扫描场景（Issue #539）：一份近期 rollout（30,800 token）+ 一份
 * 「历史」rollout（10,500 token）。
 *
 * - 近期文件 mtime = now，落在 90 天窗口内 → 第一段就发布；
 * - 历史文件 mtime = now − 120 天，且 `read_codex_token_lines` 延迟 5s →
 *   第一段不必等它，补全提示在场时可稳定断言「只有近期」的读数（WebKit 并行
 *   跑用例时 2s 窗口不够稳定）；
 * - 历史文件的内容时间戳刻意放在 2 天前：拆分口径只看文件 mtime，放在近期
 *   才能让默认 30 天 KPI 对账「补全后全量 = 41,300 token / 2 会话 / 2 项目」。
 */
export function codexProgressiveScenario(
  overrides: Partial<MockScenario> = {}
): MockScenario {
  const offset = offsetToYesterday(CODEX_FIXTURE_NEWEST_DAY);
  const recentContent = shiftDays(fixture("codex-rollout.jsonl"), offset);
  const historyAt = new Date(Date.now() - 2 * 86_400_000).toISOString();
  const historyContent = [
    JSON.stringify({
      type: "session_meta",
      timestamp: historyAt,
      payload: {
        session_id: "codex-e2e-history-0002",
        cwd: "/repo/codex-history",
        git: { branch: "main" }
      }
    }),
    JSON.stringify({
      type: "turn_context",
      timestamp: historyAt,
      payload: { model: "gpt-5-codex", cwd: "/repo/codex-history" }
    }),
    JSON.stringify({
      type: "token_usage_record",
      timestamp: historyAt,
      payload: {
        usage: {
          input_tokens: 10_000,
          cached_input_tokens: 1_000,
          cache_write_input_tokens: 0,
          output_tokens: 500,
          reasoning_output_tokens: 100,
          total_tokens: 10_500
        }
      }
    })
  ].join("\n");
  const recentPath = `${HOME}/.codex/sessions/2026/12/01/rollout-2026-12-01T10-00-00-codex-e2e-0001.jsonl`;
  const historyPath = `${HOME}/.codex/sessions/2026/08/01/rollout-2026-08-01T10-00-00-codex-e2e-0002.jsonl`;
  const now = Date.now();
  const base = emptyScenario({ statMtimeMs: now, ...overrides });
  return {
    ...base,
    updater: { currentVersion: APP_VERSION, ...overrides.updater },
    files: {
      ...base.files,
      [recentPath]: recentContent,
      [historyPath]: historyContent
    },
    fileMtimes: {
      ...base.fileMtimes,
      [recentPath]: now,
      [historyPath]: now - 120 * 86_400_000,
      ...overrides.fileMtimes
    },
    codexReadDelays: {
      [historyPath]: 5_000,
      ...overrides.codexReadDelays
    }
  };
}

/**
 * 跨来源对比（Issue #463）的共用夹具：两侧都在、且 token 比例可逐字对账。
 *
 * - Codex：`codexScenario()` 的那份 rollout，合计 30,800 token（1 会话 / 1 项目）；
 * - Claude：两个项目、两段会话，合计 61,600 token（45,000 + 16,600）。
 *
 * 合计 92,400，Codex 恰好占三分之一 → 最大余数法给出 Claude 67% / Codex 33%。
 * 成本：Claude 的 sonnet 输入 + 读缓存可定价（约 $0.19）；Codex 的
 * `gpt-5-codex` 不在快照里 → 「未定价」。
 *
 * 时间戳相对 `Date.now()` 生成（今天 / 昨天两条），7 / 30 / 90 天窗口都成立；
 * 不用写死日期，避免面板在几周后滑出窗外、断言假红。
 */
export function crossSourceScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const base = codexScenario(overrides);
  const now = Date.now();
  const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();
  const assistant = (
    sessionId: string,
    cwd: string,
    timestamp: string,
    uuid: string,
    parentUuid: string | null,
    usage: Record<string, number>
  ) =>
    JSON.stringify({
      type: "assistant",
      sessionId,
      cwd,
      gitBranch: "main",
      version: "2.1.0",
      timestamp,
      uuid,
      parentUuid,
      isSidechain: false,
      message: {
        id: uuid,
        role: "assistant",
        model: "claude-sonnet-4-5-20250929",
        content: [{ type: "text", text: "一轮调用。" }],
        usage
      }
    });

  const claudeApi = [
    assistant("cross-claude-api", "/repo/claude-api", iso(-2 * 3_600_000), "api-a1", null, {
      input_tokens: 30_000,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0
    }),
    assistant("cross-claude-api", "/repo/claude-api", iso(-26 * 3_600_000), "api-a2", "api-a1", {
      input_tokens: 10_000,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 5_000
    })
  ].join("\n");

  const claudeWeb = [
    assistant("cross-claude-web", "/repo/claude-web", iso(-4 * 3_600_000), "web-a1", null, {
      input_tokens: 16_600,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0
    })
  ].join("\n");

  return {
    ...base,
    files: {
      ...base.files,
      [`${HOME}/.claude/projects/-repo-claude-api/cross-claude-api.jsonl`]: claudeApi,
      [`${HOME}/.claude/projects/-repo-claude-web/cross-claude-web.jsonl`]: claudeWeb
    }
  };
}

/**
 * 跨来源项目对照的「同一物理项目跨来源合并」场景（Issue #565）。
 *
 * 在 `crossSourceScenario()` 上再放一份 cwd 为 `/repo/claude-api` 的 Codex
 * rollout（10,000 token，gpt-5-codex 未定价）：Claude 侧该项目的 projectPath
 * 也是 `/repo/claude-api`，按真实路径规范化后应与 Claude 的 45,000 合并到
 * 同一行（55,000），而不是因为 Claude 编码标签 `-repo-claude-api` 与 Codex
 * 标签 `claude-api` 不同而拆成两行。
 */
export function crossSourceSharedProjectScenario(
  overrides: Partial<MockScenario> = {}
): MockScenario {
  const base = crossSourceScenario(overrides);
  const at = new Date(Date.now() - 3 * 3_600_000).toISOString();
  const sessionId = "codex-e2e-shared-0003";
  const content = [
    JSON.stringify({
      type: "session_meta",
      timestamp: at,
      payload: {
        id: sessionId,
        session_id: sessionId,
        timestamp: at,
        cwd: "/repo/claude-api",
        model_provider: "custom",
        git: { branch: "main", commit_hash: "e2e0000000000000" }
      }
    }),
    JSON.stringify({
      type: "turn_context",
      timestamp: at,
      payload: { model: "gpt-5-codex", effort: "medium", cwd: "/repo/claude-api" }
    }),
    JSON.stringify({
      type: "token_usage_record",
      timestamp: at,
      payload: {
        usage: {
          input_tokens: 10_000,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
          total_tokens: 10_000
        },
        turn_token_usage: {
          input_tokens: 10_000,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
          total_tokens: 10_000
        },
        thread_token_usage: {
          input_tokens: 10_000,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
          total_tokens: 10_000
        }
      }
    })
  ].join("\n");

  return {
    ...base,
    files: {
      ...base.files,
      [`${HOME}/.codex/sessions/2026/12/03/rollout-2026-12-03T10-00-00-${sessionId}.jsonl`]:
        content
    }
  };
}

/**
 * Claude 套餐窗口只算 Claude（Issue #466）。
 *
 * 在 `crossSourceScenario` 上再放一份「刚刚」的 Codex rollout，让它落进当前
 * 5 小时窗口，且用量（500,000）远大于 Claude 在这个窗口里的合计（46,600）。
 * 若套餐读数没按来源过滤，表盘会是 547% 而不是 47%、滚动 7 天会是 654,000
 * 而不是 61,600——两条断言都会立刻炸。
 */
export function crossSourceActiveScenario(
  overrides: Partial<MockScenario> = {}
): MockScenario {
  const base = crossSourceScenario(overrides);
  const at = new Date(Date.now() - 30 * 60_000).toISOString();
  const sessionId = "codex-e2e-limit-0002";
  const content = [
    JSON.stringify({
      type: "session_meta",
      timestamp: at,
      payload: {
        id: sessionId,
        session_id: sessionId,
        timestamp: at,
        cwd: "/repo/codex-demo",
        model_provider: "custom",
        git: { branch: "main", commit_hash: "e2e0000000000000" }
      }
    }),
    JSON.stringify({
      type: "turn_context",
      timestamp: at,
      payload: { model: "gpt-5-codex", effort: "medium", cwd: "/repo/codex-demo" }
    }),
    JSON.stringify({
      type: "token_usage_record",
      timestamp: at,
      payload: {
        usage: {
          input_tokens: 500_000,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
          total_tokens: 500_000
        },
        turn_token_usage: {
          input_tokens: 500_000,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
          total_tokens: 500_000
        },
        thread_token_usage: {
          input_tokens: 500_000,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
          total_tokens: 500_000
        }
      }
    })
  ].join("\n");

  return {
    ...base,
    files: {
      ...base.files,
      [`${HOME}/.codex/sessions/2026/12/09/rollout-2026-12-09T10-00-00-${sessionId}.jsonl`]:
        content
    }
  };
}

/**
 * 默认场景 + 错误夹具会话（/repo/error-demo，两个自然日：API 错误 3 +
 * 工具错误 4 + 一次被排除的 AskUserQuestion 拒绝 + 一条 sidechain 失败）。
 *
 * 「错误」档面板的端到端与真机门禁都靠它；平移锚点是**全部**（含错误夹具）
 * 里最新的 timestamp，会话之间的相对日期保持不变。窗内另有 usage 两个夹具
 * （无错误），空态分支用 recentActivityScenario（不含错误夹具）覆盖。
 */
export function errorScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const base = defaultScenario(overrides);
  const offset = offsetToYesterday(ERROR_FIXTURE_NEWEST_DAY);
  const files: Record<string, string> = {};
  for (const [path, content] of Object.entries(base.files)) {
    files[path] = path.endsWith(".jsonl") ? shiftDays(content, offset) : content;
  }
  files[`${HOME}/.claude/projects/-repo-error-demo/error-session.jsonl`] = shiftDays(
    fixture("error-session.jsonl"),
    offset
  );
  return { ...base, files };
}

/**
 * 在既有场景上补一份官方限额快照（Issue #432 第二步）。
 *
 * 快照由真实宿主里的 `cc-analyzer statusline` 写入 app data 目录；e2e 直接
 * 把它放进虚拟文件系统，测的是前端「读到 → 判断新鲜度 → 展示」这条链路。
 * `capturedAt` 可注入，用来覆盖 stale 档。
 */
export function withOfficialLimits(
  scenario: MockScenario,
  seed: { capturedAt?: number; fiveHour?: number; sevenDay?: number } = {}
): MockScenario {
  const now = Date.now();
  const seconds = Math.floor(now / 1000);
  return {
    ...scenario,
    files: {
      ...scenario.files,
      [`${scenario.appData}/rate-limits.json`]: JSON.stringify({
        captured_at: seed.capturedAt ?? now - 2 * 60_000,
        cc_version: "2.1.310",
        session_id: "official-limits-e2e",
        rate_limits: {
          five_hour: {
            used_percentage: seed.fiveHour ?? 42,
            resets_at: seconds + 3_600
          },
          seven_day: {
            used_percentage: seed.sevenDay ?? 31.5,
            resets_at: seconds + 3 * 86_400
          }
        }
      })
    }
  };
}

/**
 * 默认场景 + 压缩夹具会话（/repo/compact-demo，2 次压缩：auto + manual）。
 *
 * 上下文标签页、日志表的压缩带行与真机门禁的「上下文」步骤都靠它——夹具里
 * 还混着 future-widget / quantum-latch 两类未识别行，解析覆盖率 chip 的
 * 「N 行未识别」态也因此被这套场景覆盖。
 */
export function compactScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const base = defaultScenario(overrides);
  return {
    ...base,
    files: {
      ...base.files,
      [`${HOME}/.claude/projects/-repo-compact-demo/compact-session.jsonl`]: fixture(
        "compact-session.jsonl"
      )
    }
  };
}

/**
 * 默认场景 + 账单夹具会话（/repo/cost，Round BB）。
 *
 * 3 个模型（Sonnet 4.5 / Opus 4.1 / GPT-5 未定价）、8 笔可定价调用 + 2 次
 * 未计入调用（GPT-5 一笔 + 一次缺 usage）、四类科目全非零，其中缓存读取
 * 小计 $0.003 落在 (0, 0.01)——「假零」门禁 G4 靠它。
 *
 * **为什么不进 `SESSION_SEEDS`**：默认场景目前恰好 8 条会话，smoke /
 * selector-probe 的计数与全部含侧栏的归档截图都按这个数写死；把账单夹具塞进
 * 默认场景会让「会话数」从 8 变 9，牵动本轮之外的断言与基线。这里沿用
 * `compactScenario` / `toolCensusScenario` 的既有做法：只在需要它的场景里
 * 追加一份会话文件，默认场景的可见集合不变。
 */
export function costScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const base = defaultScenario(overrides);
  return {
    ...base,
    files: {
      ...base.files,
      [`${HOME}/.claude/projects/-repo-cost/cost-session.jsonl`]: fixture("cost-session.jsonl")
    }
  };
}

/* ---------- 成本归因（Issue #429）---------- */

const COST_ATTR_SONNET = "claude-sonnet-4-5-20250929";

type CostAttrUsage = {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
};

/** 一段会话的 JSONL：一条 user（给标题用）+ 一条带 usage 的 assistant。 */
function costAttributionSessionLines(
  sessionId: string,
  cwd: string,
  at: number,
  usage: CostAttrUsage
): string {
  const base = { sessionId, cwd, gitBranch: "main", version: "2.1.0" };
  const iso = (ms: number) => new Date(ms).toISOString();
  return (
    [
      JSON.stringify({
        ...base,
        type: "user",
        timestamp: iso(at),
        uuid: `${sessionId}-u`,
        parentUuid: null,
        isSidechain: false,
        message: { role: "user", content: `成本归因夹具 ${sessionId}` }
      }),
      JSON.stringify({
        ...base,
        type: "assistant",
        timestamp: iso(at + 5_000),
        uuid: `${sessionId}-a`,
        parentUuid: `${sessionId}-u`,
        isSidechain: false,
        message: {
          id: `${sessionId}-msg`,
          role: "assistant",
          model: COST_ATTR_SONNET,
          content: [{ type: "text", text: "一次可定价的调用。" }],
          usage: {
            input_tokens: usage.input,
            output_tokens: usage.output,
            cache_creation_input_tokens: usage.cacheWrite,
            cache_read_input_tokens: usage.cacheRead
          }
        }
      })
    ].join("\n") + "\n"
  );
}

/**
 * 成本归因场景（Issue #429）：同一项目 6 段规模相同的会话。
 *
 * 目标会话的缓存写入明显偏高（52.2%），五个同类会话的中位数是 13.1% → 倍数
 * 4.0×，正好命中「最离群项」的结论句。6 段会话的 token 总量都是 1,000,000，
 * 全部落在 0.5×～2× 内，样本 5 个恰好过门槛。金额按 Sonnet 价目可复算：
 *
 *   目标：input 250K / output 10K / cacheWrite 300K / cacheRead 440K
 *   同类：input 300K / output 10K / cacheWrite 50K / cacheRead 640K（×5）
 *
 * 时间相对 `Date.now()` 现算，7/30/90 三档都在窗内；只装本轮文件，不叠默认
 * 八份（每个项目一个会话会让同类组永远是空的）。
 */
export function costAttributionScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const now = Date.now();
  const at = (daysAgo: number): number => {
    const date = new Date(now);
    date.setDate(date.getDate() - daysAgo);
    date.setHours(10, 0, 0, 0);
    return date.getTime();
  };
  const cwd = "/repo/cost-attribution";
  const files: Record<string, string> = {};

  const targetId = "ca-target-0001";
  files[`${HOME}/.claude/projects/${projectDir(cwd)}/${targetId}.jsonl`] =
    costAttributionSessionLines(targetId, cwd, at(1), {
      input: 250_000,
      output: 10_000,
      cacheWrite: 300_000,
      cacheRead: 440_000
    });

  for (let index = 0; index < 5; index += 1) {
    const sessionId = `ca-peer-000${index + 2}`;
    files[`${HOME}/.claude/projects/${projectDir(cwd)}/${sessionId}.jsonl`] =
      costAttributionSessionLines(sessionId, cwd, at(index + 2), {
        input: 300_000,
        output: 10_000,
        cacheWrite: 50_000,
        cacheRead: 640_000
      });
  }

  return {
    ...emptyScenario(),
    updater: { currentVersion: APP_VERSION, ...overrides.updater },
    files,
    ...overrides
  };
}

/* ---------- 成本口径分层（Issue #422）---------- */

const COST_PROV_SONNET = "claude-sonnet-4-5-20250929";
const COST_PROV_UNPRICED = "gpt-5";
const COST_PROV_DAY = 24 * 3_600_000;

/** 成本口径场景的账（e2e 期望值全部从这里与夹具现算，不读界面回填）。 */
export const COST_PROVENANCE = {
  recorded: { cwd: "/repo/cost-prov-recorded", id: "cp-recorded-0001", amount: "$0.84" },
  calculated: { cwd: "/repo/cost-prov-calculated", id: "cp-calculated-0002", amount: "$6.00" },
  unpriced: { cwd: "/repo/cost-prov-unpriced", id: "cp-unpriced-0003" },
  /** 窗口内 token：记录 1.5M / 计算 2M / 无法定价 3M → 最大余数法 23 / 31 / 46。 */
  tokens: { recorded: 1_500_000, calculated: 2_000_000, unpriced: 3_000_000 },
  percents: { recorded: 23, calculated: 31, unpriced: 46 },
  /** 记录会话里未定价那部分：1 次调用、50 万 token。 */
  recordedUnpricedCalls: 1,
  recordedUnpricedTokens: 500_000
} as const;

type CostProvSession = { cwd: string; id: string; at: number };

function costProvSessionLines(seed: CostProvSession): string[] {
  const base = { sessionId: seed.id, cwd: seed.cwd, gitBranch: "main", version: "2.1.0" };
  const iso = (ms: number) => new Date(ms).toISOString();
  return [
    JSON.stringify({
      ...base,
      type: "user",
      timestamp: iso(seed.at),
      uuid: `${seed.id}-u`,
      parentUuid: null,
      isSidechain: false,
      message: { role: "user", content: `成本口径夹具 ${seed.id}` }
    }),
    JSON.stringify({
      ...base,
      type: "assistant",
      timestamp: iso(seed.at + 5_000),
      uuid: `${seed.id}-a1`,
      parentUuid: `${seed.id}-u`,
      isSidechain: false,
      message: {
        id: `${seed.id}-msg-1`,
        role: "assistant",
        model: COST_PROV_SONNET,
        content: [{ type: "text", text: "可定价的一次调用。" }],
        usage: { input_tokens: 0, output_tokens: 0 }
      }
    })
  ];
}

/**
 * 成本口径场景（Issue #422）：三个会话、三种互斥口径。
 *
 * 1. 有 `cost-state`（文件里两条**累计快照**，后者 0.84 覆盖前者 0.50，且带
 *    工具自己的 `hasUnknownModelCost`）——另含一次未定价模型调用；
 * 2. 无 `cost-state`、模型可定价（Sonnet 2M input → $6.00）；
 * 3. 无 `cost-state`、模型都在快照之外（gpt-5 3M input）。
 *
 * 窗口 token = 1.5M + 2M + 3M = 6.5M，最大余数法显示 23% / 31% / 46%。
 * 时间相对 `Date.now()` 现算，7/30/90 三档都在窗内。
 */
export function costProvenanceScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const now = Date.now();
  const recorded = costProvSessionLines({
    cwd: COST_PROVENANCE.recorded.cwd,
    id: COST_PROVENANCE.recorded.id,
    at: now - COST_PROV_DAY
  });
  // 记录会话的两条 assistant：可定价 1M + 未定价 0.5M。
  recorded[1] = JSON.stringify({
    type: "assistant",
    sessionId: COST_PROVENANCE.recorded.id,
    cwd: COST_PROVENANCE.recorded.cwd,
    gitBranch: "main",
    version: "2.1.0",
    timestamp: new Date(now - COST_PROV_DAY + 5_000).toISOString(),
    uuid: `${COST_PROVENANCE.recorded.id}-a1`,
    parentUuid: `${COST_PROVENANCE.recorded.id}-u`,
    isSidechain: false,
    message: {
      id: `${COST_PROVENANCE.recorded.id}-msg-1`,
      role: "assistant",
      model: COST_PROV_SONNET,
      content: [{ type: "text", text: "可定价的一次调用。" }],
      usage: { input_tokens: 1_000_000, output_tokens: 0 }
    }
  });
  recorded.push(
    JSON.stringify({
      type: "assistant",
      sessionId: COST_PROVENANCE.recorded.id,
      cwd: COST_PROVENANCE.recorded.cwd,
      gitBranch: "main",
      version: "2.1.0",
      timestamp: new Date(now - COST_PROV_DAY + 10_000).toISOString(),
      uuid: `${COST_PROVENANCE.recorded.id}-a2`,
      parentUuid: `${COST_PROVENANCE.recorded.id}-a1`,
      isSidechain: false,
      message: {
        id: `${COST_PROVENANCE.recorded.id}-msg-2`,
        role: "assistant",
        model: COST_PROV_UNPRICED,
        content: [{ type: "text", text: "未定价模型的一次调用。" }],
        usage: { input_tokens: 500_000, output_tokens: 0 }
      }
    }),
    JSON.stringify({
      type: "cost-state",
      sessionId: COST_PROVENANCE.recorded.id,
      cwd: COST_PROVENANCE.recorded.cwd,
      timestamp: new Date(now - COST_PROV_DAY + 15_000).toISOString(),
      totalCostUSD: 0.5,
      startTime: now - COST_PROV_DAY,
      hasUnknownModelCost: false
    }),
    JSON.stringify({
      type: "cost-state",
      sessionId: COST_PROVENANCE.recorded.id,
      cwd: COST_PROVENANCE.recorded.cwd,
      timestamp: new Date(now - COST_PROV_DAY + 20_000).toISOString(),
      totalCostUSD: 0.84,
      startTime: now - COST_PROV_DAY,
      hasUnknownModelCost: true,
      // 合成哨兵：任何界面 / 导出都不该出现它。
      modelUsage: { "cost-prov-sentinel-model": { inputTokens: 1 } }
    })
  );

  const calculated = costProvSessionLines({
    cwd: COST_PROVENANCE.calculated.cwd,
    id: COST_PROVENANCE.calculated.id,
    at: now - 2 * COST_PROV_DAY
  });
  calculated[1] = JSON.stringify({
    type: "assistant",
    sessionId: COST_PROVENANCE.calculated.id,
    cwd: COST_PROVENANCE.calculated.cwd,
    gitBranch: "main",
    version: "2.1.0",
    timestamp: new Date(now - 2 * COST_PROV_DAY + 5_000).toISOString(),
    uuid: `${COST_PROVENANCE.calculated.id}-a1`,
    parentUuid: `${COST_PROVENANCE.calculated.id}-u`,
    isSidechain: false,
    message: {
      id: `${COST_PROVENANCE.calculated.id}-msg-1`,
      role: "assistant",
      model: COST_PROV_SONNET,
      content: [{ type: "text", text: "没有成本记录、但可定价。" }],
      usage: { input_tokens: 2_000_000, output_tokens: 0 }
    }
  });

  const unpriced = costProvSessionLines({
    cwd: COST_PROVENANCE.unpriced.cwd,
    id: COST_PROVENANCE.unpriced.id,
    at: now - 3 * COST_PROV_DAY
  });
  unpriced[1] = JSON.stringify({
    type: "assistant",
    sessionId: COST_PROVENANCE.unpriced.id,
    cwd: COST_PROVENANCE.unpriced.cwd,
    gitBranch: "main",
    version: "2.1.0",
    timestamp: new Date(now - 3 * COST_PROV_DAY + 5_000).toISOString(),
    uuid: `${COST_PROVENANCE.unpriced.id}-a1`,
    parentUuid: `${COST_PROVENANCE.unpriced.id}-u`,
    isSidechain: false,
    message: {
      id: `${COST_PROVENANCE.unpriced.id}-msg-1`,
      role: "assistant",
      model: COST_PROV_UNPRICED,
      content: [{ type: "text", text: "模型不在定价快照里。" }],
      usage: { input_tokens: 3_000_000, output_tokens: 0 }
    }
  });

  const files: Record<string, string> = {};
  for (const lines of [recorded, calculated, unpriced]) {
    const seed = lines[0] ? (JSON.parse(lines[0]) as { sessionId: string; cwd: string }) : null;
    if (!seed) continue;
    files[`${HOME}/.claude/projects/${projectDir(seed.cwd)}/${seed.sessionId}.jsonl`] =
      `${lines.join("\n")}\n`;
  }

  return { ...defaultScenario(overrides), files };
}

/* ──────────────────────────────────────────────────────────────────────────
 * Round CC「用量页新面板」动态夹具
 *
 * 时间戳全部相对 `Date.now()` 现算：面板的时间窗（滚动 7 天 / 自然周 / 5h
 * 计费块）都相对当前时刻，写死日期的夹具过几天就会整片落到窗外。自然周
 * 用本地周一 00:00 起（与 `weeklyDigest.weekStartOf` 同一规则）。
 *
 * 三份会话 = 三个项目（/repo/alpha|beta|gamma），每个项目各喂给三个模型各
 * 一次、四类计数器全非零——流向图的 3×3 拓扑靠它；alpha 量级约为 beta 的
 * 9 倍，gamma 最小（擂台两列有可比的差）。
 *
 * 为什么不进 `SESSION_SEEDS`：默认场景的会话数（8）与全部含侧栏的归档截图
 * 都按它写死，追加会牵动本轮之外的断言；沿用 `costScenario` 的先例，只在
 * 需要它的场景里追加文件。默认场景的旧夹具整体平移到 30 天前，避免它们的
 * 用量落进 7 天窗、把「3 个项目」变成 4 个。
 * ────────────────────────────────────────────────────────────────────────── */

const ROUND_CC_HOUR = 3_600_000;
const ROUND_CC_DAY = 24 * ROUND_CC_HOUR;
const ROUND_CC_SONNET = "claude-sonnet-4-5-20250929";
const ROUND_CC_OPUS = "claude-opus-4-1-20250805";
const ROUND_CC_HAIKU = "claude-haiku-4-5-20251001";

type RoundCCUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
};

type RoundCCRecord = Record<string, unknown>;

type RoundCCSessionSeed = { cwd: string; id: string; records: RoundCCRecord[] };

/** 本地自然周起点（周一 00:00）——与 `weekStartOf` 同一条规则，只用于造数据。 */
function roundCCWeekStart(ts: number): number {
  const start = new Date(ts);
  start.setHours(0, 0, 0, 0);
  const offset = (start.getDay() + 6) % 7;
  start.setDate(start.getDate() - offset);
  return start.getTime();
}

/** 造一段会话的 JSONL；记录按时间戳升序输出（跨周记录也是上周在前）。 */
function roundCCJsonl(seed: RoundCCSessionSeed): string {
  const sorted = [...seed.records].sort(
    (a, b) => Date.parse(String(a.timestamp)) - Date.parse(String(b.timestamp))
  );
  return sorted.map((record) => JSON.stringify(record)).join("\n") + "\n";
}

function buildRoundCC(): { files: Record<string, string>; records: RoundCCRecord[]; now: number } {
  const now = Date.now();
  const weekStart = roundCCWeekStart(now);
  const sessions: RoundCCSessionSeed[] = [];
  let uuidSeed = 0;

  const idOf = (name: string) =>
    `c0ffee00-0000-4000-8000-${name.padEnd(12, "0").slice(0, 12)}`;

  function make(
    kind: "user" | "assistant",
    sessionId: string,
    cwd: string,
    at: number,
    message: Record<string, unknown>,
    extra: Record<string, unknown> = {}
  ): RoundCCRecord {
    uuidSeed += 1;
    return {
      type: kind,
      sessionId,
      cwd,
      gitBranch: "main",
      version: "2.1.0",
      timestamp: new Date(at).toISOString(),
      uuid: `roundcc-${uuidSeed}`,
      parentUuid: null,
      isSidechain: false,
      message,
      ...extra
    };
  }

  function user(sessionId: string, cwd: string, at: number, text: string): RoundCCRecord {
    return make("user", sessionId, cwd, at, { role: "user", content: text });
  }

  function assistant(
    sessionId: string,
    cwd: string,
    at: number,
    text: string,
    model: string = ROUND_CC_SONNET,
    usage?: RoundCCUsage
  ): RoundCCRecord {
    return make("assistant", sessionId, cwd, at, {
      id: `roundcc-msg-${uuidSeed + 1}`,
      role: "assistant",
      model,
      content: [{ type: "text", text }],
      ...(usage ? { usage } : {})
    });
  }

  const usage = (
    input: number,
    output: number,
    cacheCreation: number,
    cacheRead: number
  ): RoundCCUsage => ({
    input_tokens: input,
    output_tokens: output,
    cache_creation_input_tokens: cacheCreation,
    cache_read_input_tokens: cacheRead
  });

  // ── alpha：本周（跨周对比的「本周」列）+ 三个模型的用量 ──────────────────
  const alphaId = idOf("alpha");
  const alpha2Id = idOf("alpha-week2");
  const alphaRecords: RoundCCRecord[] = [];
  const alphaAt = weekStart + 30 * 60_000;
  alphaRecords.push(
    user(alphaId, "/repo/alpha", alphaAt, "本周：把 alpha 的账摊开"),
    user(alphaId, "/repo/alpha", alphaAt + 60_000, "本周：先看三个模型的消耗"),
    user(alphaId, "/repo/alpha", alphaAt + 120_000, "本周：再对一遍缓存"),
    assistant(alphaId, "/repo/alpha", alphaAt + 180_000, "本周回答一", ROUND_CC_SONNET, usage(1200, 900, 450, 450)),
    assistant(alphaId, "/repo/alpha", alphaAt + 240_000, "本周回答二", ROUND_CC_SONNET, usage(1200, 900, 450, 450)),
    assistant(alphaId, "/repo/alpha", alphaAt + 300_000, "本周回答三", ROUND_CC_SONNET, usage(1200, 900, 450, 450)),
    // F1：alpha × 三个模型各一条（四类计数器全非零）
    assistant(alphaId, "/repo/alpha", now - 26 * ROUND_CC_HOUR, "alpha 的 Sonnet 调用", ROUND_CC_SONNET, usage(600, 400, 200, 800)),
    assistant(alphaId, "/repo/alpha", now - 50 * ROUND_CC_HOUR, "alpha 的 Opus 调用", ROUND_CC_OPUS, usage(600, 400, 200, 800)),
    assistant(alphaId, "/repo/alpha", now - 74 * ROUND_CC_HOUR, "alpha 的 Haiku 调用", ROUND_CC_HAIKU, usage(300, 200, 100, 300)),
    // F4：时钟需要更多不同本地小时（几小时差开，且都在 7 天窗内）
    user(alphaId, "/repo/alpha", now - 30 * ROUND_CC_HOUR, "凌晨巡检一"),
    assistant(alphaId, "/repo/alpha", now - 34 * ROUND_CC_HOUR, "凌晨巡检一完成"),
    user(alphaId, "/repo/alpha", now - 38 * ROUND_CC_HOUR, "凌晨巡检二"),
    // F5：现在-2h 的用量把当前 5h 计费块打开（块内只有它自己）
    assistant(alphaId, "/repo/alpha", now - 2 * ROUND_CC_HOUR, "最近两小时的调用", ROUND_CC_SONNET, usage(8000, 6000, 4000, 22000))
  );
  sessions.push({ cwd: "/repo/alpha", id: alphaId, records: alphaRecords });

  // 本周新开的第二个会话（同一项目）：让周战报的「会话数」两端不同。
  sessions.push({
    cwd: "/repo/alpha",
    id: alpha2Id,
    records: [user(alpha2Id, "/repo/alpha", weekStart + ROUND_CC_HOUR, "本周新开的会话")]
  });

  // ── beta：上周（跨周对比的「上周」列）+ 三个模型的用量 ───────────────────
  const betaId = idOf("beta");
  const lastWeekAt = weekStart - 3 * ROUND_CC_DAY + 12 * ROUND_CC_HOUR;
  sessions.push({
    cwd: "/repo/beta",
    id: betaId,
    records: [
      user(betaId, "/repo/beta", lastWeekAt, "上周：先对齐口径"),
      user(betaId, "/repo/beta", lastWeekAt + 60_000, "上周：再看目录结构"),
      assistant(betaId, "/repo/beta", lastWeekAt + 120_000, "上周回答一", ROUND_CC_SONNET, usage(400, 300, 150, 150)),
      assistant(betaId, "/repo/beta", lastWeekAt + 180_000, "上周回答二", ROUND_CC_SONNET, usage(400, 300, 150, 150)),
      assistant(betaId, "/repo/beta", now - 26 * ROUND_CC_HOUR, "beta 的 Opus 调用", ROUND_CC_OPUS, usage(600, 400, 200, 800)),
      assistant(betaId, "/repo/beta", now - 50 * ROUND_CC_HOUR, "beta 的 Haiku 调用", ROUND_CC_HAIKU, usage(300, 200, 100, 300)),
      assistant(betaId, "/repo/beta", now - 74 * ROUND_CC_HOUR, "beta 的 Sonnet 调用", ROUND_CC_SONNET, usage(600, 400, 200, 800)),
      user(betaId, "/repo/beta", now - 54 * ROUND_CC_HOUR, "beta 夜班"),
      assistant(betaId, "/repo/beta", now - 58 * ROUND_CC_HOUR, "beta 夜班收尾"),
      user(betaId, "/repo/beta", now - 62 * ROUND_CC_HOUR, "beta 第二处")
    ]
  });

  // ── gamma：量级最小 + 两组工具错误（错误聚类） ───────────────────────────
  const gammaId = idOf("gamma");
  const toolUse = (at: number, toolId: string, name: string, input: Record<string, unknown>) =>
    make("assistant", gammaId, "/repo/gamma", at, {
      id: `roundcc-msg-${uuidSeed + 1}`,
      role: "assistant",
      model: ROUND_CC_SONNET,
      content: [{ type: "tool_use", id: toolId, name, input }]
    });
  const toolError = (at: number, toolId: string, text: string) =>
    make(
      "user",
      gammaId,
      "/repo/gamma",
      at,
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: toolId, content: text, is_error: true }]
      },
      { toolUseResult: { type: "tool_use_result", stdout: "", stderr: text } }
    );

  sessions.push({
    cwd: "/repo/gamma",
    id: gammaId,
    records: [
      assistant(gammaId, "/repo/gamma", now - 50 * ROUND_CC_HOUR, "gamma 的 Sonnet 调用", ROUND_CC_SONNET, usage(300, 200, 100, 300)),
      assistant(gammaId, "/repo/gamma", now - 74 * ROUND_CC_HOUR, "gamma 的 Opus 调用", ROUND_CC_OPUS, usage(300, 200, 100, 300)),
      assistant(gammaId, "/repo/gamma", now - 98 * ROUND_CC_HOUR, "gamma 的 Haiku 调用", ROUND_CC_HAIKU, usage(150, 100, 50, 150)),
      user(gammaId, "/repo/gamma", now - 66 * ROUND_CC_HOUR, "gamma 翻日志"),
      assistant(gammaId, "/repo/gamma", now - 70 * ROUND_CC_HOUR, "gamma 翻完日志"),
      // 错误聚类：Bash ×2、Grep ×2，首行完全一致（聚类键 = 工具名 + 首行）
      toolUse(now - 20 * ROUND_CC_HOUR, "roundcc-bash-1", "Bash", { command: "cat missing.txt" }),
      toolError(now - 20 * ROUND_CC_HOUR + 30_000, "roundcc-bash-1", "Error: ENOENT: no such file or directory\n  at cat missing.txt"),
      toolUse(now - 18 * ROUND_CC_HOUR, "roundcc-bash-2", "Bash", { command: "cat missing-two.txt" }),
      toolError(now - 18 * ROUND_CC_HOUR + 30_000, "roundcc-bash-2", "Error: ENOENT: no such file or directory\n  at cat missing-two.txt"),
      toolUse(now - 16 * ROUND_CC_HOUR, "roundcc-grep-1", "Grep", { pattern: "TODO" }),
      toolError(now - 16 * ROUND_CC_HOUR + 30_000, "roundcc-grep-1", "Error: ripgrep exited with code 2\n  partial output"),
      toolUse(now - 14 * ROUND_CC_HOUR, "roundcc-grep-2", "Grep", { pattern: "FIXME" }),
      toolError(now - 14 * ROUND_CC_HOUR + 30_000, "roundcc-grep-2", "Error: ripgrep exited with code 2\n  no matches")
    ]
  });

  // 默认场景的旧夹具整体推到 30 天前：它们的用量不能落进 7 天窗。
  const staleDays = Math.ceil((Date.now() - NEWEST_FIXTURE_DAY) / ROUND_CC_DAY) + 30;
  const base = defaultScenario();
  const files: Record<string, string> = {};
  for (const [path, content] of Object.entries(base.files)) {
    files[path] = path.endsWith(".jsonl") ? shiftDays(content, -staleDays) : content;
  }
  for (const seed of sessions) {
    files[`${HOME}/.claude/projects/${projectDir(seed.cwd)}/${seed.id}.jsonl`] = roundCCJsonl(seed);
  }

  return { files, records: sessions.flatMap((seed) => seed.records), now };
}

let roundCCCache: { files: Record<string, string>; records: RoundCCRecord[]; now: number } | null = null;

function roundCCBuilt(): { files: Record<string, string>; records: RoundCCRecord[]; now: number } {
  // 同一进程里的多个用例共用一个时刻，避免「场景 A 的 now」与「场景 B 的 now」
  // 跨过整点后互相漂移。
  if (roundCCCache === null) roundCCCache = buildRoundCC();
  return roundCCCache;
}

/** Round CC 全量记录（时间戳为 ISO 字符串）——e2e 用它手算周战报的期望值。 */
export function roundCCRecords(): RoundCCRecord[] {
  return roundCCBuilt().records;
}

/** 构造夹具时的基准时刻——e2e 的手算与夹具用同一个 now，避免毫秒漂移。
 *  从记录反推而不是另存一个变量：缓存后调用 `Date.now()` 会拿到「现在的现在」，
 *  与夹具相对量（now-2h 等）已经错开。 */
export function roundCCNow(): number {
  const anchor = roundCCBuilt().now;
  return anchor;
}

/** `/repo/alpha` 主会话在磁盘上的路径（置顶截图预置 localStorage 用）。 */
export function roundCCAlphaPath(): string {
  return `${HOME}/.claude/projects/-repo-alpha/c0ffee00-0000-4000-8000-alpha0000000.jsonl`;
}

/** 默认场景（旧夹具推到 30 天前）+ alpha / beta / gamma 三份 Round CC 会话。 */
export function roundCCScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  return {
    ...defaultScenario(overrides),
    files: roundCCBuilt().files
  };
}

/* ──────────────────────────────────────────────────────────────────────────
 * Round DD「第二批十功能」动态夹具
 *
 * 十功能各有自己的数据前提，这份场景是它们的**共同最小公倍数**：
 *   - D1 对比：至少 3 个会话，token 总量前两名差得开；
 *   - D2 健康：Bash 3 次各带耗时、其中 1 次失败（33.3% > 20%），
 *     Grep 只有 2 次（< MIN_FAILURE_SAMPLE=3 → 「样本不足（2 次）」）；
 *   - D3 换模：Sonnet / Opus / Haiku + 未定价的 gpt-5 混合；
 *   - D4 雷达：3 个项目（广度 3/6），最长会话 200 分钟（续航 83.3）；
 *   - D5 海报：全历史聚合有数据即可；
 *   - D6 微表：计划限额由用例用 `cca-billing-plan` 预置（场景本身不带）；
 *   - D7 甘特：13 个会话（12 行上限 + 「另有 1 个会话未画出」），
 *     A 09:00–12:20 与 B 09:30–11:00 相交（并行虚线带 + ∥）；
 *   - D8 习惯：昨天到四天前连续有活动（连击 4 天），上午消息远多于晚间（早鸟）；
 *   - D9 峰值：09:15 那一分钟 6 次调用共 1,230,000 token，次高 209,000；
 *   - D10 换算：窗口内四类计数器合计 2,089,000 token（四条换算都 ≥1）。
 *
 * 时间锚点：构建时取一次 `Date.now()`，之后所有记录都由 `roundDDNow()` 派生的
 * 本地日历（昨天 09:00 等）算出——用例不得再直接读 Date.now()，否则跨整点/
 * 跨天会让「昨天」变成「今天」，连击与峰值分钟随之漂移。
 *
 * **为什么不进 `SESSION_SEEDS`**：默认场景的会话数（8）与全部含侧栏的归档截图
 * 都按它写死；沿用 `costScenario` / `roundCCScenario` 的先例，只在需要它的
 * 场景里追加文件，并把默认场景的旧夹具整体推到 30 天前（避免它们的用量落进
 * 7 天窗，把「3 个项目」撑成第 4 个）。
 * ────────────────────────────────────────────────────────────────────────── */

const ROUND_DD_SONNET = "claude-sonnet-4-5-20250929";
const ROUND_DD_OPUS = "claude-opus-4-1-20250805";
const ROUND_DD_HAIKU = "claude-haiku-4-5-20251001";
/** 未收录定价的模型：D3 的「倍数」与脚注的「未计入」都靠它。 */
const ROUND_DD_UNPRICED = "gpt-5";

type RoundDDUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
};

type RoundDDRecord = Record<string, unknown>;

type RoundDDSessionSeed = { cwd: string; id: string; records: RoundDDRecord[] };

/** 造一段会话的 JSONL；记录按时间戳升序输出。 */
function roundDDJsonl(seed: RoundDDSessionSeed): string {
  const sorted = [...seed.records].sort(
    (a, b) => Date.parse(String(a.timestamp)) - Date.parse(String(b.timestamp))
  );
  return sorted.map((record) => JSON.stringify(record)).join("\n") + "\n";
}

function buildRoundDD(): { files: Record<string, string>; records: RoundDDRecord[]; now: number } {
  const now = Date.now();

  /** 本地日历：`daysAgo` 天前的 `hour:minute:second`（跨 DST 也按日历走）。 */
  const at = (daysAgo: number, hour: number, minute: number, second = 0): number => {
    const day = new Date(now);
    day.setDate(day.getDate() - daysAgo);
    day.setHours(hour, minute, second, 0);
    return day.getTime();
  };

  let uuidSeed = 0;
  const idOf = (slug: string) =>
    `dd00ffee-0000-4000-8000-${slug.padEnd(12, "0").slice(0, 12)}`;

  function make(
    kind: "user" | "assistant",
    sessionId: string,
    cwd: string,
    timestamp: number,
    message: Record<string, unknown>,
    extra: Record<string, unknown> = {}
  ): RoundDDRecord {
    uuidSeed += 1;
    return {
      type: kind,
      sessionId,
      cwd,
      gitBranch: "main",
      version: "2.1.0",
      timestamp: new Date(timestamp).toISOString(),
      uuid: `rounddd-${uuidSeed}`,
      parentUuid: null,
      isSidechain: false,
      message,
      ...extra
    };
  }

  const user = (sessionId: string, cwd: string, timestamp: number, text: string) =>
    make("user", sessionId, cwd, timestamp, { role: "user", content: text });

  const assistant = (
    sessionId: string,
    cwd: string,
    timestamp: number,
    text: string,
    model: string = ROUND_DD_SONNET,
    usage?: RoundDDUsage
  ) =>
    make("assistant", sessionId, cwd, timestamp, {
      id: `rounddd-msg-${uuidSeed + 1}`,
      role: "assistant",
      model,
      content: [{ type: "text", text }],
      ...(usage ? { usage } : {})
    });

  const toolUse = (
    sessionId: string,
    cwd: string,
    timestamp: number,
    toolId: string,
    name: string,
    input: Record<string, unknown>
  ) =>
    make("assistant", sessionId, cwd, timestamp, {
      id: `rounddd-msg-${uuidSeed + 1}`,
      role: "assistant",
      model: ROUND_DD_SONNET,
      content: [{ type: "tool_use", id: toolId, name, input }]
    });

  const toolResult = (
    sessionId: string,
    cwd: string,
    timestamp: number,
    toolId: string,
    text: string,
    isError = false
  ) =>
    make(
      "user",
      sessionId,
      cwd,
      timestamp,
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: toolId, content: text, ...(isError ? { is_error: true } : {}) }]
      },
      isError ? { toolUseResult: { type: "tool_use_result", stdout: "", stderr: text } } : {}
    );

  const usage = (
    input: number,
    output: number,
    cacheCreation: number,
    cacheRead: number
  ): RoundDDUsage => ({
    input_tokens: input,
    output_tokens: output,
    cache_creation_input_tokens: cacheCreation,
    cache_read_input_tokens: cacheRead
  });

  const sessions: RoundDDSessionSeed[] = [];

  // ── A：主会话（09:00–12:20），D9 峰值 + D2 工具画像 ──────────────────────
  const aId = idOf("alpha-main");
  const a: RoundDDRecord[] = [
    user(aId, "/repo/dd-alpha", at(1, 9, 0), "dd：把今天的 alpha 账摊开"),
    // 09:15 这一分钟 6 次调用 × 205,000 = 1,230,000 token（D9 冠军分钟）
    ...[0, 5, 10, 15, 20, 25].map((second) =>
      assistant(
        aId,
        "/repo/dd-alpha",
        at(1, 9, 15, second),
        `峰值第 ${second / 5 + 1} 次回答`,
        ROUND_DD_SONNET,
        usage(120_000, 5_000, 20_000, 60_000)
      )
    ),
    user(aId, "/repo/dd-alpha", at(1, 9, 35), "接着体检工具"),
    toolUse(aId, "/repo/dd-alpha", at(1, 9, 40), "dd-bash-1", "Bash", { command: "cat missing.txt" }),
    toolResult(
      aId,
      "/repo/dd-alpha",
      at(1, 9, 40, 1) + 200,
      "dd-bash-1",
      "cat: missing.txt: No such file or directory",
      true
    ),
    toolUse(aId, "/repo/dd-alpha", at(1, 9, 45), "dd-bash-2", "Bash", { command: "ls" }),
    toolResult(aId, "/repo/dd-alpha", at(1, 9, 45, 2) + 400, "dd-bash-2", "app.ts"),
    toolUse(aId, "/repo/dd-alpha", at(1, 9, 50), "dd-bash-3", "Bash", { command: "npm test" }),
    toolResult(aId, "/repo/dd-alpha", at(1, 9, 50, 4) + 800, "dd-bash-3", "ok"),
    toolUse(aId, "/repo/dd-alpha", at(1, 10, 0), "dd-grep-1", "Grep", { pattern: "TODO" }),
    toolResult(aId, "/repo/dd-alpha", at(1, 10, 0, 0) + 800, "dd-grep-1", "2 matches"),
    toolUse(aId, "/repo/dd-alpha", at(1, 10, 5), "dd-grep-2", "Grep", { pattern: "FIXME" }),
    toolResult(aId, "/repo/dd-alpha", at(1, 10, 5, 1) + 600, "dd-grep-2", "0 matches"),
    ...[0, 2, 4, 6].flatMap((second, index) => [
      toolUse(aId, "/repo/dd-alpha", at(1, 10, 8, second), `dd-read-${index + 1}`, "Read", {
        file_path: "/repo/dd-alpha/app.ts"
      }),
      toolResult(
        aId,
        "/repo/dd-alpha",
        at(1, 10, 8, second) + 600,
        `dd-read-${index + 1}`,
        "export const ok = true;"
      )
    ]),
    assistant(aId, "/repo/dd-alpha", at(1, 10, 10), "第一组小结", ROUND_DD_SONNET, usage(40_000, 3_000, 5_000, 20_000)),
    user(aId, "/repo/dd-alpha", at(1, 10, 20), "继续"),
    assistant(aId, "/repo/dd-alpha", at(1, 10, 40), "第二组小结", ROUND_DD_SONNET, usage(40_000, 3_000, 5_000, 20_000)),
    user(aId, "/repo/dd-alpha", at(1, 11, 0), "再继续"),
    assistant(aId, "/repo/dd-alpha", at(1, 11, 20), "第三组小结", ROUND_DD_SONNET, usage(40_000, 3_000, 5_000, 20_000)),
    assistant(aId, "/repo/dd-alpha", at(1, 12, 20), "今天的账摊完了")
  ];
  sessions.push({ cwd: "/repo/dd-alpha", id: aId, records: a });

  // ── B：与 A 时间相交的并行会话（D7 的 ∥），Opus 两次调用 ────────────────
  const bId = idOf("beta-parallel");
  sessions.push({
    cwd: "/repo/dd-beta",
    id: bId,
    records: [
      user(bId, "/repo/dd-beta", at(1, 9, 30), "dd：beta 并行跑一遍"),
      assistant(bId, "/repo/dd-beta", at(1, 9, 35), "beta 第一段", ROUND_DD_OPUS, usage(60_000, 4_000, 8_000, 30_000)),
      assistant(bId, "/repo/dd-beta", at(1, 9, 40), "beta 第二段", ROUND_DD_OPUS, usage(60_000, 4_000, 8_000, 30_000)),
      user(bId, "/repo/dd-beta", at(1, 10, 50), "并行收尾"),
      assistant(bId, "/repo/dd-beta", at(1, 11, 0), "beta 收尾")
    ]
  });

  // ── C：前天（D8 连击的第 2 天），Haiku 三次调用 ─────────────────────────
  const cId = idOf("alpha-day2");
  sessions.push({
    cwd: "/repo/dd-alpha",
    id: cId,
    records: [
      user(cId, "/repo/dd-alpha", at(2, 9, 5), "dd：前天的 alpha"),
      assistant(cId, "/repo/dd-alpha", at(2, 9, 10), "前天第一段", ROUND_DD_HAIKU, usage(30_000, 2_000, 4_000, 10_000)),
      assistant(cId, "/repo/dd-alpha", at(2, 9, 20), "前天第二段", ROUND_DD_HAIKU, usage(30_000, 2_000, 4_000, 10_000)),
      user(cId, "/repo/dd-alpha", at(2, 9, 50), "收尾"),
      assistant(cId, "/repo/dd-alpha", at(2, 10, 5), "前天第三段", ROUND_DD_HAIKU, usage(30_000, 2_000, 4_000, 10_000))
    ]
  });

  // ── D：大前天，gpt-5（未定价）两次调用 —— D3 的「未知价」与「未计入」 ────
  const dId = idOf("gamma-unpriced");
  sessions.push({
    cwd: "/repo/dd-gamma",
    id: dId,
    records: [
      user(dId, "/repo/dd-gamma", at(3, 9, 0), "dd：gamma 试一下未定价模型"),
      assistant(dId, "/repo/dd-gamma", at(3, 9, 12), "gamma 第一段", ROUND_DD_UNPRICED, usage(200_000, 9_000, 0, 0)),
      assistant(dId, "/repo/dd-gamma", at(3, 9, 30), "gamma 第二段", ROUND_DD_UNPRICED, usage(100_000, 4_000, 0, 0)),
      assistant(dId, "/repo/dd-gamma", at(3, 9, 40), "gamma 结束")
    ]
  });

  // ── 9 个单消息会话：凑满 13 行（12 行上限）并撑起四天连击 ────────────────
  const fillers: Array<{ slug: string; cwd: string; daysAgo: number; hour: number; minute: number }> = [
    { slug: "fill-1", cwd: "/repo/dd-alpha", daysAgo: 1, hour: 10, minute: 0 },
    // 22:00 这条开始得最晚，是第 13 行、被上限截掉的那一个
    { slug: "fill-2", cwd: "/repo/dd-alpha", daysAgo: 1, hour: 22, minute: 0 },
    { slug: "fill-3", cwd: "/repo/dd-alpha", daysAgo: 2, hour: 10, minute: 0 },
    { slug: "fill-4", cwd: "/repo/dd-alpha", daysAgo: 2, hour: 11, minute: 0 },
    { slug: "fill-5", cwd: "/repo/dd-alpha", daysAgo: 3, hour: 10, minute: 0 },
    { slug: "fill-6", cwd: "/repo/dd-alpha", daysAgo: 3, hour: 11, minute: 0 },
    { slug: "fill-7", cwd: "/repo/dd-alpha", daysAgo: 3, hour: 12, minute: 0 },
    { slug: "fill-8", cwd: "/repo/dd-alpha", daysAgo: 4, hour: 9, minute: 30 },
    { slug: "fill-9", cwd: "/repo/dd-alpha", daysAgo: 4, hour: 10, minute: 30 }
  ];
  for (const filler of fillers) {
    const id = idOf(filler.slug);
    sessions.push({
      cwd: filler.cwd,
      id,
      records: [user(id, filler.cwd, at(filler.daysAgo, filler.hour, filler.minute), `dd：${filler.slug}`)]
    });
  }

  // **不装默认场景的八份**：它们的时间戳在两个月前，甘特按开始时间升序的
  // 前 12 行会被它们占满，本轮的 A/B/C 被挤出画面，并行标记就看不见；
  // 工具健康也会被旧夹具的 Bash 调用顶成 7 次。默认八份由别的场景覆盖。
  const files: Record<string, string> = {};
  for (const seed of sessions) {
    files[`${HOME}/.claude/projects/${projectDir(seed.cwd)}/${seed.id}.jsonl`] = roundDDJsonl(seed);
  }

  return { files, records: sessions.flatMap((seed) => seed.records), now };
}

let roundDDCache: { files: Record<string, string>; records: RoundDDRecord[]; now: number } | null =
  null;

function roundDDBuilt(): { files: Record<string, string>; records: RoundDDRecord[]; now: number } {
  // 同一进程里的多个用例共用一个时刻：跨整点/跨天后「昨天 09:00」不会漂。
  if (roundDDCache === null) roundDDCache = buildRoundDD();
  return roundDDCache;
}

/** Round DD 全量记录（时间戳为 ISO 字符串）——e2e 用它手算期望值。 */
export function roundDDRecords(): RoundDDRecord[] {
  return roundDDBuilt().records;
}

/** 夹具构建时的基准时刻；用例不得再直接读 `Date.now()`。 */
export function roundDDNow(): number {
  return roundDDBuilt().now;
}

/**
 * Round DD 专用场景：**只装本轮的会话文件**，不叠默认的八份。
 *
 * 叠默认夹具会把工具健康（Bash 被旧夹具的调用顶到 7 次）与甘特（21 个会话，
 * 开始时间最早的 12 个先占坑，把 A/B/C 挤出画面，并行标记也就看不见了）
 * 一起带偏；默认八份已由别的场景覆盖，这里要的是能对账的干净数字。
 */
export function roundDDScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  return {
    ...defaultScenario(overrides),
    files: roundDDBuilt().files
  };
}

/**
 * 「单分钟 / 无计划」的最小场景：两轮请求都落在同一分钟里，且只有一段会话。
 *
 * 给 D9 的「单分钟」与 D6 的「没有计划限额」两个空态用：`peakMinute` 有读数
 * 但没有次高（提示写「只有这一分钟有读数」），`buildLimitForecast` 因
 * `limitTokens === null` 返回 null（`forecast-row` 整行不画）。
 *
 * 刻意**不带**默认的八个会话：带上就会混进别的分钟，D9 的「单分钟」前提消失。
 */
export function roundDDQuietScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const now = roundDDNow();
  const minute = Math.floor(now / 60_000) * 60_000 - 10 * 60_000;
  const stamp = (offset: number) => new Date(minute + offset).toISOString();
  const records = [
    {
      type: "user",
      sessionId: "dd00ffee-0000-4000-8000-quiet-only-0",
      cwd: "/repo/dd-quiet",
      timestamp: stamp(0),
      message: { role: "user", content: "这一分钟里只有两次请求。" }
    },
    {
      type: "assistant",
      sessionId: "dd00ffee-0000-4000-8000-quiet-only-0",
      cwd: "/repo/dd-quiet",
      timestamp: stamp(20_000),
      message: {
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "text", text: "第一次。" }],
        usage: {
          input_tokens: 60,
          output_tokens: 40,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0
        }
      }
    },
    {
      type: "assistant",
      sessionId: "dd00ffee-0000-4000-8000-quiet-only-0",
      cwd: "/repo/dd-quiet",
      timestamp: stamp(40_000),
      message: {
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "text", text: "第二次。" }],
        usage: {
          input_tokens: 30,
          output_tokens: 10,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0
        }
      }
    }
  ];
  return {
    ...defaultScenario(overrides),
    files: {
      [`${HOME}/.claude/projects/${projectDir("/repo/dd-quiet")}/quiet-dd.jsonl`]:
        records.map((record) => JSON.stringify(record)).join("\n") + "\n"
    }
  };
}

/** 工具统计夹具里最新的活动日（tool-census 的 2026-10-03）——平移锚点。 */
const TOOL_CENSUS_NEWEST_DAY = Date.UTC(2026, 9, 3);

/**
 * 默认场景 + 工具统计夹具会话（/repo/census-demo，两个自然日）：主链 13 次
 * tool_use（含 Skill×2、mcp 3 段 + 2 段防御名、Agent×1 带 totalToolUseCount=2）
 * + sidechain 2 次（Bash / Skill maintain-loop）。
 *
 * 「工具与 skill」面板的端到端与归档截图靠它。窗内**只有这份夹具有工具调用**
 * （默认场景的两个 usage 夹具无 tool_use，其余会话平移后在窗外），面板计数因此
 * 是确定值。平移锚点取全部夹具里最新者（= 本夹具的 10-03，与错误场景同日）。
 */
export function toolCensusScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const base = defaultScenario(overrides);
  const offset = offsetToYesterday(TOOL_CENSUS_NEWEST_DAY);
  const files: Record<string, string> = {};
  for (const [path, content] of Object.entries(base.files)) {
    files[path] = path.endsWith(".jsonl") ? shiftDays(content, offset) : content;
  }
  files[`${HOME}/.claude/projects/-repo-census-demo/tool-census-session.jsonl`] = shiftDays(
    fixture("tool-census-session.jsonl"),
    offset
  );
  return { ...base, files };
}

/**
 * 默认场景 + 改动文件夹具会话（/repo/changed-demo，2026-09-20 一个下午）：
 * 文件 A（cwd 内：Read ×2 → Edit ×2 → Write(create) → 失败 Edit → 子链 Edit）、
 * 文件 B（仅 Read）、文件 C（cwd 外 /etc/hosts 的 Edit），另含 snapshot / delta /
 * attachment / cost-state 四行已登记类型。「改动」标签页的端到端与归档截图靠它。
 * 改动视图没有时间窗概念，不需要平移。
 *
 * **时间戳刻意比 error-session 的最新（2026-10-03）早 13 天**：真机门禁把全部
 * 夹具整体平移到「最新活动日 = 昨天」，相对间距不变——本夹具若只早两三天，
 * 平移后会落进「近 7 天」窗口，它那条 is_error 的 Edit 就被错误档算成第 8 条
 * （真机门禁抓到过一次）。13 天 > 窗口 7 天 + 舍入余量，落在窗外。
 */
export function changedFilesScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const base = defaultScenario(overrides);
  return {
    ...base,
    files: {
      ...base.files,
      [`${HOME}/.claude/projects/-repo-changed-demo/changed-files-session.jsonl`]: fixture(
        "changed-files-session.jsonl"
      )
    }
  };
}

/** 空场景：家目录存在但没有任何会话 */
export function emptyScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  return {
    home: HOME,
    appData: APP_DATA,
    files: {},
    emptyDirs: [`${HOME}/.claude/projects`],
    ...overrides
  };
}

/**
 * 坏场景：`~/.claude/projects` **一个字节都没声明**。
 *
 * e2e 的虚拟文件系统对未声明的目录是**抛错**而不是返回空数组——静默的空列表
 * 会把夹具错误伪装成功能缺陷。这里刻意留着那个尖角：它是唯一能稳定触发
 * 「应用真的报错了」的路径，而错误态要测的正是这条路径。
 *
 * 空场景只需要多声明一行 `emptyDirs` 就是好场景，所以两者的差别是**故意的**：
 * 前者验「真的没有会话」，后者验「真的出错了」。
 */
export function brokenScanScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  return {
    home: HOME,
    appData: APP_DATA,
    files: {},
    // 「目录在、但读不了」而不是「目录不存在」：开箱自检会把后者换成欢迎层，
    // 而本场景要验证的是主界面上那条可重试的读取错误。
    unreadablePaths: [`${HOME}/.claude/projects`],
    monitor: { port: 8090, alive: false },
    updater: { currentVersion: APP_VERSION },
    ...overrides
  };
}

/**
 * 足够长的一份会话，用来把日志表**推过窗口化阈值**。
 *
 * 现有夹具最多 17 行，而窗口化的阈值下限是 20，所以「虚拟滚动 + 定宽列」这条
 * 路径在别的场景里根本走不到：垫片行（`<tr aria-hidden>`）不出现，列宽也就没被
 * 真正考验过。这里在内存里合成 60 轮对话（≈60 行），配合 `logWindowRows: 20`
 * 就能让上下垫片真的出现。**不写进 `tests/fixtures/`**：它是给布局用的压力夹具，
 * 不是解析夹具，混进共享夹具目录会让单测那边多出一份没人读的大文件。
 */
export function largeScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const sessionId = "3d2a5442-9c65-4b28-9c30-bb3d1a1c1a99";
  const cwd = "/repo/long";
  const start = Date.UTC(2026, 0, 3, 10, 0, 0);
  const lines: string[] = [];
  for (let turn = 0; turn < 60; turn += 1) {
    const userAt = new Date(start + turn * 60_000).toISOString();
    const assistantAt = new Date(start + turn * 60_000 + 2_000).toISOString();
    // 每 10 轮一条长消息，其余是「继续」这种短消息。
    // 这条夹具是给**列宽**用的：内容驱动布局的毛病只在「有行宽到能顶开列预算」时
    // 才显形（实测短夹具上 auto 与 fixed 量出来一模一样，那样的用例抓不住回归），
    // 所以它必须同时含长短两种内容，让「筛掉长行」成为一次真的列宽压力。
    const longTurn = turn % 10 === 0;
    const userText = longTurn
      ? `第 ${turn} 轮：${"把这段逻辑再往下拆一层，".repeat(12)}`
      : `第 ${turn} 轮：继续`;
    const assistantText = longTurn ? `第 ${turn} 轮回答` : `第 ${turn} 轮回答：继续`;
    lines.push(
      JSON.stringify({
        type: "user",
        sessionId,
        cwd,
        timestamp: userAt,
        uuid: `long-${turn}-user`,
        parentUuid: turn === 0 ? null : `long-${turn - 1}-assistant`,
        isSidechain: false,
        message: { role: "user", content: userText }
      })
    );
    lines.push(
      JSON.stringify({
        type: "assistant",
        sessionId,
        cwd,
        timestamp: assistantAt,
        uuid: `long-${turn}-assistant`,
        parentUuid: `long-${turn}-user`,
        isSidechain: false,
        message: {
          id: `long-msg-${turn}`,
          role: "assistant",
          model: "claude-sonnet-4",
          content: [{ type: "text", text: assistantText }],
          usage: { input_tokens: 12, cache_read_input_tokens: 3, output_tokens: 34 }
        }
      })
    );
  }

  const base = defaultScenario(overrides);
  return {
    ...base,
    files: {
      ...base.files,
      [`${HOME}/.claude/projects/${projectDir(cwd)}/${sessionId}.jsonl`]: `${lines.join("\n")}\n`
    }
  };
}

/** 让窗口化在 20 行就生效——阈值下限，最小的夹具也能触发上下垫片。 */
export const WINDOW_ROW_THRESHOLDS = JSON.stringify({ logWindowRows: 20 });

/**
 * 「按会话的配额归因」场景（Issue #151）：**当前 5 小时窗口**里一定有内容。
 *
 * 窗口是相对 `Date.now()` 算出来的，夹具就绝不能写死日期——写死的日期过几天
 * 就把窗内会话甩到窗外，断言会以「面板没渲染」这种毫无线索的方式假红。这里照
 * `largeScenario` 的做法在内存里合成 JSONL，并且**只用自造会话**（`emptyScenario`
 * 打底）：默认场景那几个夹具离今天只有几天，机器的当前时刻一旦落进它们的窗口，
 * 「6 个会话」这类计数就会被多出来的行打乱。空场景 + 自造会话把窗内成员锁死。
 *
 * 每个会话两条记录：首条 `user` 定标题，一条 `assistant` 带 usage。时间偏移都在
 * 4 小时以内、且靠后不超过 30 分钟一格，整段落在同一个 `[now - 4h, now + 1h)`
 * 窗口里，跨不过 5 小时的边界。会话 i（从 0 数）的 token 总量按阶梯递减
 * `(sessions - i) * 100_000`：3 个会话是 50.0 / 33.3 / 16.7，6 个会话刚好走
 * 「Top 5 + 其余 1 个会话」那条分支。
 *
 * @param options.sessions 造几个会话，默认 3（超过 5 个才会出现余项行）
 * @param options.withUsage 给 false 时 assistant 记录不带 usage：窗口里有记录、
 *   但没有可归因的消耗（窗口总量为 0），覆盖「整块不渲染」那条分支
 */
export function quotaAttributionScenario(
  options: { sessions?: number; withUsage?: boolean } = {}
): MockScenario {
  const count = Math.max(1, options.sessions ?? 3);
  const withUsage = options.withUsage ?? true;
  const now = Date.now();
  const files: Record<string, string> = {};

  for (let index = 0; index < count; index += 1) {
    const ordinal = index + 1;
    const cwd = `/repo/quota-attr-${ordinal}`;
    const sessionId = `3d2a5442-9c65-4b28-9c30-bb3d1a1d${String(ordinal).padStart(4, "0")}`;
    const startedAt = new Date(now - (4 - index * 0.5) * 3_600_000);
    const repliedAt = new Date(startedAt.getTime() + 90_000);
    // 四类计数器之和正好是阶梯值：input 20% + output 30% + cache_read 50%。
    const tokens = (count - index) * 100_000;
    const lines = [
      JSON.stringify({
        type: "user",
        sessionId,
        cwd,
        timestamp: startedAt.toISOString(),
        uuid: `quota-${ordinal}-user`,
        parentUuid: null,
        isSidechain: false,
        message: { role: "user", content: `窗口归因夹具会话 ${ordinal}` }
      }),
      JSON.stringify({
        type: "assistant",
        sessionId,
        cwd,
        timestamp: repliedAt.toISOString(),
        uuid: `quota-${ordinal}-assistant`,
        parentUuid: `quota-${ordinal}-user`,
        isSidechain: false,
        message: {
          id: `quota-msg-${ordinal}`,
          role: "assistant",
          model: "claude-sonnet-4",
          content: [{ type: "text", text: `第 ${ordinal} 个会话的回答` }],
          ...(withUsage
            ? {
                usage: {
                  input_tokens: tokens / 5,
                  output_tokens: (tokens * 3) / 10,
                  cache_read_input_tokens: tokens / 2
                }
              }
            : {})
        }
      })
    ];
    files[`${HOME}/.claude/projects/${projectDir(cwd)}/${sessionId}.jsonl`] =
      `${lines.join("\n")}\n`;
  }

  const base = emptyScenario();
  return { ...base, files };
}

/**
 * 「本机有会话、但所选区间里一条都没有」场景（Issue #149 用量快照的 e2e）。
 *
 * 快照的整篇空态分支（`range.kpi.sessions === 0`）只在**区间为空**时成立，
 * 而 `emptyScenario()` 是「一条会话都没有」——那一档页面走的是整页空态
 * 「还没有可统计的会话」，连页头带导出按钮都不渲染，按钮能不能点根本无从谈起。
 * 要覆盖空态产物，就必须让**扫描有结果、区间为空**同时成立。
 *
 * 时间戳相对 `Date.now()` 取 200 天前：7 / 30 / 90 三档都够不着它，断言因此
 * 不随运行日期漂移（写死日期的夹具过几个月会自己走进窗口，把空态断言变成假红）。
 */
export function staleActivityScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const cwd = "/repo/stale";
  const sessionId = "3d2a5442-9c65-4b28-9c30-bb3d1a1e0001";
  const startedAt = new Date(Date.now() - 200 * 24 * 3_600_000);
  const repliedAt = new Date(startedAt.getTime() + 90_000);
  const lines = [
    JSON.stringify({
      type: "user",
      sessionId,
      cwd,
      timestamp: startedAt.toISOString(),
      uuid: "stale-user",
      parentUuid: null,
      isSidechain: false,
      message: { role: "user", content: "区间外夹具会话" }
    }),
    JSON.stringify({
      type: "assistant",
      sessionId,
      cwd,
      timestamp: repliedAt.toISOString(),
      uuid: "stale-assistant",
      parentUuid: "stale-user",
      isSidechain: false,
      message: {
        id: "stale-msg",
        role: "assistant",
        model: "claude-sonnet-4",
        content: [{ type: "text", text: "这条记录只在近 7 / 30 / 90 天窗口之外" }],
        usage: { input_tokens: 120, output_tokens: 240, cache_read_input_tokens: 1_000 }
      }
    })
  ];

  const base = emptyScenario(overrides);
  return {
    ...base,
    // 快照页脚会印版本号；不给 updater 会落到桩的兜底值 v0.0.0-mock，
    // 空态产物就成了唯一一份「版本是假的」快照。与 defaultScenario 同源，
    // 调用方显式传入的 updater 仍然优先。
    updater: { currentVersion: APP_VERSION, ...overrides.updater },
    files: {
      [`${HOME}/.claude/projects/${projectDir(cwd)}/${sessionId}.jsonl`]: `${lines.join("\n")}\n`
    }
  };
}

/**
 * 「消耗日历」场景（Issue #187）+「一日回望」场景（Issue #192）：**内存合成**
 * （照 `quotaAttributionScenario` 的做法），时间戳按**本地日历日的固定时刻**
 * 锚定，断言不随运行日期 / 清晨深夜漂移。
 *
 * 只用自造会话（`emptyScenario` 打底）：日历的窗口是滚动 365 天，默认场景
 * 那几个写死日期的夹具平移后会零散落进窗口，档位分布就不确定了。
 *
 * 成本布景（sonnet，$3/MTok input）决定四分位档位：now−300 / −200 / −100 /
 * −30 / −8 天各一个会话、token 阶梯 200K / 400K / 600K / 1M / 2M（成本 $0.6 /
 * $1.2 / $1.8 / $3 / $6）；now−1 天 4 个会话合计 4M（$12，全窗最大 → 4 档）；
 * today 4 个会话合计 1.15M（$3.45）。非零成本 7 天的 Type 7 分布给出
 * q1=$1.5 / q2=$3 / q3=$4.725 → 昨天恰 4 档、今天恰 3 档、now−100（$1.8）2 档、
 * now−15（无活动）0 档——档位断言因此是确定值。
 *
 * 「一日回望」布景（#192）：
 *  - today 4 个会话，起点升序 = 跨午夜（00:25–01:10，150K）+ 09:20（600K）+
 *    13:05（300K）+ 18:40（100K）；日摘要 6 项与时间线 4 条由此确定
 *    （今日 token 合计 1,150,000 → 09:20 那条占 52.2%）。
 *  - 跨午夜会话（序号 13）：昨天 23:40 一条 user（定标题、无 usage）→ 今天段
 *    00:25 / 00:52 / 01:10 三条（hourly[0]=2、hourly[1]=1），crossDay=true。
 *  - now−2 密集日（序号 14–21）：1 个 09:00–17:00 每小时 1 条的长会话 + 1 个
 *    13:30–13:45 + 6 个短会话 = 8 个会话（>6 → 时间线行区内部竖滚）。
 *  - now−3 稀疏日（序号 22–23）：08:10–08:30 / 14:05–14:50，只有两个整点有块。
 *
 *  密集 / 稀疏日**刻意不带 usage**：它们只服务「时间线几何 / 逐小时块 / 竖滚」，
 *  写进 token 会多出两个非零成本日、把上面的四分位搅动（今天会从 3 档跳到
 *  4 档）。0 成本但有记录的日子照样能点开——展开看的是**会话数**（`onCellClick`
 *  只拦 `sessions === 0`），不是成本档位。
 */
export function calendarScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const dayMs = 24 * 3_600_000;
  // 锚定本地日历日：偏移天 + 当天时刻从今天 00:00 起算——「now − 24h − 3h」
  // 这种相对写法在清晨 / 深夜运行时会落到错误的日历日，档位断言就漂了。
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const dayAt = (offsetDays: number, hour: number, minute = 0) =>
    todayStart.getTime() - offsetDays * dayMs + hour * 3_600_000 + minute * 60_000;
  const files: Record<string, string> = {};

  /**
   * 一份会话文件：`cwd` / `sessionId` 都由会话序号派生（全局唯一）。`kind`
   * 决定行类型；只有带 `tokens` 的 assistant 记录写 usage（input 单类即可定档）。
   * 会话标题 = 首条 user 记录的文本（`metadataScanner` 的口径）。
   */
  type SeedRecord = { kind: "user" | "assistant"; at: number; text?: string; tokens?: number };
  const writeSession = (ordinal: number, records: SeedRecord[]) => {
    const cwd = `/repo/calendar-${ordinal}`;
    const sessionId = `3d2a5442-9c65-4b28-9c30-bb3d1a1f${String(ordinal).padStart(4, "0")}`;
    const lines = records.map((record, index) => {
      const uuid = `cal-${ordinal}-${index}`;
      const message =
        record.kind === "user"
          ? { role: "user", content: record.text ?? `消耗日历夹具会话 ${ordinal}` }
          : {
              id: `cal-msg-${ordinal}-${index}`,
              role: "assistant",
              model: "claude-sonnet-4",
              content: [{ type: "text", text: record.text ?? `第 ${ordinal} 个会话的回答` }],
              ...(record.tokens ? { usage: { input_tokens: record.tokens } } : {})
            };
      return JSON.stringify({
        type: record.kind,
        sessionId,
        cwd,
        timestamp: new Date(record.at).toISOString(),
        uuid,
        parentUuid: index === 0 ? null : `cal-${ordinal}-${index - 1}`,
        isSidechain: false,
        message
      });
    });
    files[`${HOME}/.claude/projects/${projectDir(cwd)}/${sessionId}.jsonl`] =
      `${lines.join("\n")}\n`;
  };

  /** 两记录骨架：user 定标题，assistant 90s 后带 usage（历史各天的定档会话用）。 */
  const seed = (startedAt: number, ordinal: number, tokens: number) =>
    writeSession(ordinal, [
      { kind: "user", at: startedAt },
      { kind: "assistant", at: startedAt + 90_000, tokens }
    ]);

  // 定档会话（序号 1–12）：序号即项目名（`/repo/calendar-N`）。
  seed(dayAt(300, 10), 1, 200_000);
  seed(dayAt(200, 10), 2, 400_000);
  seed(dayAt(100, 10), 3, 600_000);
  seed(dayAt(30, 10), 4, 1_000_000);
  seed(dayAt(8, 10), 5, 2_000_000);
  seed(dayAt(1, 10), 6, 1_000_000);
  seed(dayAt(1, 11), 7, 1_000_000);
  seed(dayAt(1, 12), 8, 1_000_000);
  seed(dayAt(1, 13), 9, 1_000_000);
  // 今天三个会话：本地日历日的固定时刻 09:20 / 13:05 / 18:40（token 不变）。
  seed(dayAt(0, 9, 20), 10, 600_000);
  seed(dayAt(0, 13, 5), 11, 300_000);
  seed(dayAt(0, 18, 40), 12, 100_000);

  // 跨午夜会话（序号 13）：昨天 23:40 一条 user 定标题、无 usage；今天 00:25 /
  // 00:52 / 01:10 三条。今天段 = 00:25–01:10（150K），crossDay = true。
  writeSession(13, [
    { kind: "user", at: dayAt(1, 23, 40), text: "跨午夜夹具会话 13" },
    { kind: "assistant", at: dayAt(0, 0, 25), tokens: 90_000 },
    { kind: "user", at: dayAt(0, 0, 52), text: "继续" },
    { kind: "assistant", at: dayAt(0, 1, 10), tokens: 60_000 }
  ]);

  // now−2 密集日（序号 14–21）：1 个 09:00–17:00 每小时 1 条的长会话 + 1 个
  // 13:30–13:45 + 6 个短会话 —— 共 8 个会话（>6 → 时间线行区内部竖滚）。
  const longHourly: SeedRecord[] = [];
  for (let hour = 9; hour <= 17; hour += 1) {
    longHourly.push({ kind: hour === 9 ? "user" : "assistant", at: dayAt(2, hour, 0) });
  }
  writeSession(14, longHourly);
  writeSession(15, [
    { kind: "user", at: dayAt(2, 13, 30), text: "密集日会话 15" },
    { kind: "assistant", at: dayAt(2, 13, 45) }
  ]);
  [10, 11, 12, 14, 15, 16].forEach((hour, index) => {
    const ordinal = 16 + index;
    writeSession(ordinal, [
      { kind: "user", at: dayAt(2, hour, 15), text: `密集日短会话 ${ordinal}` },
      { kind: "assistant", at: dayAt(2, hour, 35) }
    ]);
  });

  // now−3 稀疏日（序号 22–23）：08:xx 与 14:xx 两个有活动的小时，各一个会话。
  writeSession(22, [
    { kind: "user", at: dayAt(3, 8, 10), text: "稀疏日会话 22" },
    { kind: "assistant", at: dayAt(3, 8, 30) }
  ]);
  writeSession(23, [
    { kind: "user", at: dayAt(3, 14, 5), text: "稀疏日会话 23" },
    { kind: "assistant", at: dayAt(3, 14, 50) }
  ]);

  const base = emptyScenario();
  return {
    ...base,
    // 顶栏版本徽章读桩的 `updater`；`emptyScenario` 不带它，不补就会把
    // `v0.0.0-mock` 印进 `usage-day-*` 归档截图（`pulseScenario` 那条路
    // 早就在调用处显式补过；这里让场景自己带上，截图调用方不用再记一次）。
    updater: { currentVersion: APP_VERSION, ...overrides.updater },
    files,
    ...overrides
  };
}

/**
 * 一日回望 × 未知定价（Issue #195）。
 *
 * 在 `calendarScenario()` 之上加一个「现在−5」的会话，它的模型**不在定价快照里**：
 * 这一天的成本只统计已知部分，天格与展开区摘要都必须标「部分会话未知价」。
 * 单独一个场景而不是改 `calendarScenario()`——后者被大量确定性断言（成本、会话数、
 * 天格标签）钉着，往里塞一条 unknown 会话会连带打掉一片用例。
 */
export function calendarUnknownCostScenario(): MockScenario {
  const base = calendarScenario();
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const startedAt = todayStart.getTime() - 5 * 24 * 3_600_000 + 10 * 3_600_000;

  const cwd = "/repo/calendar-unknown";
  const sessionId = "3d2a5442-9c65-4b28-9c30-bb3d1a1f9001";
  const lines = [
    {
      type: "user",
      sessionId,
      cwd,
      timestamp: new Date(startedAt).toISOString(),
      uuid: "cal-unknown-0",
      parentUuid: null,
      isSidechain: false,
      message: { role: "user", content: "未知定价夹具会话" }
    },
    {
      type: "assistant",
      sessionId,
      cwd,
      timestamp: new Date(startedAt + 90_000).toISOString(),
      uuid: "cal-unknown-1",
      parentUuid: "cal-unknown-0",
      isSidechain: false,
      message: {
        id: "cal-unknown-msg-1",
        role: "assistant",
        // 已定价模型：这一天的成本是**已知部分**的合计，不是 0。
        model: "claude-sonnet-4",
        content: [{ type: "text", text: "已知定价的那条回答" }],
        usage: { input_tokens: 100_000 }
      }
    },
    {
      type: "assistant",
      sessionId,
      cwd,
      timestamp: new Date(startedAt + 180_000).toISOString(),
      uuid: "cal-unknown-2",
      parentUuid: "cal-unknown-1",
      isSidechain: false,
      message: {
        id: "cal-unknown-msg-2",
        role: "assistant",
        // 这个模型刻意不在定价快照里：成本无法折算，但 token 照报。
        model: "gpt-unknown-9",
        content: [{ type: "text", text: "未知定价夹具会话的回答" }],
        usage: { input_tokens: 100_000 }
      }
    }
  ];

  const path = `${HOME}/.claude/projects/${projectDir(cwd)}/${sessionId}.jsonl`;
  return {
    ...base,
    files: { ...base.files, [path]: `${lines.map((line) => JSON.stringify(line)).join("\n")}\n` }
  };
}

/** 脉搏夹具的会话模型：与真实日志一致，只是不写 `gitBranch` / `version`。 */
const PULSE_MODEL = "claude-sonnet-4";

/** `message.usage` 的四个计数器（脉搏只认这一组，缺一不可）。 */
export type PulseUsage = {
  input: number;
  output: number;
  cacheCreation: number;
  cacheRead: number;
};

const pulseUsage = (
  input: number,
  output: number,
  cacheCreation: number,
  cacheRead: number
): PulseUsage => ({ input, output, cacheCreation, cacheRead });

type PulseRecord =
  | { kind: "user"; at: number; text: string }
  | { kind: "assistant"; at: number; text: string; usage: PulseUsage }
  | {
      kind: "compact";
      at: number;
      trigger: "auto" | "manual";
      preTokens: number;
      postTokens: number;
      summary: string;
    };

/**
 * 把种子记录渲染成真实 JSONL。行结构照 `web/tests/fixtures/session-token-usage.jsonl`
 * 与 `compact-session.jsonl`：`assistant` 记录带 `message.usage` 四计数器；
 * `compact` 渲染成**两行**——`type:"system", subtype:"compact_boundary"` 边界加紧随
 * 其后的 `isCompactSummary` 摘要（摘要是边界后的 `user` 记录，`parentUuid` 指回边界
 * uuid，解析器靠这条链把两行配成一个 `CompactEvent`）。
 *
 * 返回 `mtimeMs = 最后一条记录的时刻`：真实写入会把 mtime 推到那一刻，脉搏的
 * 新近度（live / recent / idle）与「活跃集合（5 小时内有 mtime）」都读它。
 */
function pulseSessionLines(
  prefix: string,
  cwd: string,
  sessionId: string,
  records: PulseRecord[]
): { content: string; mtimeMs: number; lastUuid: string } {
  const lines: string[] = [];
  let lastUuid = "";

  for (const record of records) {
    const uuid = `${prefix}-${lines.length}`;
    const timestamp = new Date(record.at).toISOString();

    if (record.kind === "compact") {
      lines.push(
        JSON.stringify({
          sessionId,
          cwd,
          timestamp,
          uuid,
          parentUuid: null,
          isSidechain: false,
          type: "system",
          subtype: "compact_boundary",
          content: "Conversation compacted",
          level: "info",
          logicalParentUuid: lastUuid === "" ? null : lastUuid,
          compactMetadata: {
            trigger: record.trigger,
            preTokens: record.preTokens,
            postTokens: record.postTokens,
            cumulativeDroppedTokens: record.preTokens - record.postTokens,
            durationMs: 32_000
          }
        })
      );
      lastUuid = uuid;
      const summaryUuid = `${prefix}-${lines.length}`;
      lines.push(
        JSON.stringify({
          sessionId,
          cwd,
          timestamp,
          uuid: summaryUuid,
          parentUuid: uuid,
          isSidechain: false,
          type: "user",
          isCompactSummary: true,
          isVisibleInTranscriptOnly: true,
          message: { role: "user", content: record.summary }
        })
      );
      lastUuid = summaryUuid;
      continue;
    }

    const base = {
      sessionId,
      cwd,
      timestamp,
      uuid,
      parentUuid: lastUuid === "" ? null : lastUuid,
      isSidechain: false
    };
    if (record.kind === "user") {
      lines.push(
        JSON.stringify({ ...base, type: "user", message: { role: "user", content: record.text } })
      );
    } else {
      lines.push(
        JSON.stringify({
          ...base,
          type: "assistant",
          message: {
            id: `${prefix}-msg-${lines.length}`,
            role: "assistant",
            model: PULSE_MODEL,
            content: [{ type: "text", text: record.text }],
            usage: {
              input_tokens: record.usage.input,
              output_tokens: record.usage.output,
              cache_creation_input_tokens: record.usage.cacheCreation,
              cache_read_input_tokens: record.usage.cacheRead
            }
          }
        })
      );
    }
    lastUuid = uuid;
  }

  const last = records[records.length - 1];
  return { content: `${lines.join("\n")}\n`, mtimeMs: last?.at ?? Date.now(), lastUuid };
}

const PULSE_LIVE = { cwd: "/repo/pulse-live", id: "3d2a5442-9c65-4b28-9c30-bb3d1a200001" } as const;
const PULSE_RECENT = { cwd: "/repo/pulse-recent", id: "3d2a5442-9c65-4b28-9c30-bb3d1a200002" } as const;
const PULSE_IDLE = { cwd: "/repo/pulse-idle", id: "3d2a5442-9c65-4b28-9c30-bb3d1a200003" } as const;

function pulseSessionPath(session: { cwd: string; id: string }): string {
  return `${HOME}/.claude/projects/${projectDir(session.cwd)}/${session.id}.jsonl`;
}

/** live 档会话的路径——spec 拿它当 `__CCA_E2E_APPEND_FILE__` 的目标。 */
export const PULSE_LIVE_SESSION_PATH = pulseSessionPath(PULSE_LIVE);

/**
 * live 档会话的种子记录：最后一条在 `now − 30s`（mtime 同步取那一刻 → live 档），
 * 整段回溯 4 小时（仍在 5 小时窗口内），中间夹**三次自动压缩**——上下文曲线画得出
 * 断崖，参考带也够 n=3 的绘制门槛。时间戳全部相对 `now` 现算，绝不写死日期。
 */
function pulseLiveRecords(now: number): PulseRecord[] {
  const last = now - 30_000;
  const hour = 3_600_000;
  return [
    { kind: "user", at: last - 4 * hour, text: "把实时脉搏这条线铺开" },
    {
      kind: "assistant",
      at: last - 4 * hour + 30_000,
      text: "先盘点现有的监控页状态机。",
      usage: pulseUsage(1_600, 700, 3_200, 118_000)
    },
    {
      kind: "assistant",
      at: last - 3 * hour - 50 * 60_000,
      text: "上下文涨得有点快，做一轮自动压缩。",
      usage: pulseUsage(1_800, 640, 3_200, 148_600)
    },
    {
      kind: "compact",
      at: last - 3 * hour - 48 * 60_000,
      trigger: "auto",
      preTokens: 167_400,
      postTokens: 11_200,
      summary: "会话摘要：完成既有监控页盘点，下一步实现脉搏调度。"
    },
    {
      kind: "assistant",
      at: last - 3 * hour - 40 * 60_000,
      text: "压缩后继续读调度约定。",
      usage: pulseUsage(220, 180, 2_400, 18_600)
    },
    { kind: "user", at: last - 3 * hour - 20 * 60_000, text: "接着看 e2e 桩。" },
    {
      kind: "assistant",
      at: last - 3 * hour - 10 * 60_000,
      text: "桩的 stat 现在锁死了 mtime，需要可变钩子。",
      usage: pulseUsage(1_400, 520, 2_600, 86_400)
    },
    {
      kind: "compact",
      at: last - 2 * hour - 50 * 60_000,
      trigger: "auto",
      preTokens: 158_900,
      postTokens: 10_400,
      summary: "会话摘要：确认需要可变文件与 mtime 的测试钩子。"
    },
    {
      kind: "assistant",
      at: last - 2 * hour - 40 * 60_000,
      text: "钩子设计：改写、追加、读 mtime。",
      usage: pulseUsage(260, 210, 2_400, 24_100)
    },
    { kind: "user", at: last - 2 * hour, text: "夹具也要跟上。" },
    {
      kind: "assistant",
      at: last - 1 * hour - 50 * 60_000,
      text: "夹具的时间戳必须相对 Date.now() 现算。",
      usage: pulseUsage(1_200, 460, 2_500, 106_800)
    },
    {
      kind: "compact",
      at: last - 1 * hour - 20 * 60_000,
      trigger: "auto",
      preTokens: 172_300,
      postTokens: 11_800,
      summary: "会话摘要：夹具将按会话年龄分成三档。"
    },
    {
      kind: "assistant",
      at: last - 40 * 60_000,
      text: "三档会话就位。",
      usage: pulseUsage(240, 190, 2_400, 17_300)
    },
    { kind: "user", at: last - 5 * 60_000, text: "再补一条 usage 记录。" },
    {
      kind: "assistant",
      at: last,
      text: "补上最后一条记录，正好落在 live 档。",
      usage: pulseUsage(300, 240, 2_400, 6_100)
    }
  ];
}

function pulseLiveSession(now: number): { path: string; content: string; mtimeMs: number; lastUuid: string } {
  const rendered = pulseSessionLines("pulse-live", PULSE_LIVE.cwd, PULSE_LIVE.id, pulseLiveRecords(now));
  return { path: pulseSessionPath(PULSE_LIVE), ...rendered };
}

const PULSE_LIVE_BASELINE = pulseLiveSession(Date.now());

/**
 * live 档会话的**基线内容**（与 `pulseScenario()` 写进虚拟文件的一致）。
 * spec 用 `__CCA_E2E_APPEND_FILE__(PULSE_LIVE_SESSION_PATH, text)` 往它尾部补记录
 * 来模拟「会话正在被写」时，可以先拿它核对现有尾部。
 *
 * 锚点是模块加载时刻的 `Date.now()`：时间戳仍是**现算的相对值**（没有写死日期），
 * 只是比 `pulseScenario()` 那次早几毫秒——追加一条记录时这点差无关紧要。
 * 因此**别拿它跟 `scenario.files[PULSE_LIVE_SESSION_PATH]` 做相等断言**（时间戳
 * 会差几毫秒），要断言就用场景自己产出的那份。
 */
export const PULSE_LIVE_SESSION_CONTENT = PULSE_LIVE_BASELINE.content;

/** live 档会话最后一条记录的 uuid——追加记录时挂上去，链路不断。 */
export const PULSE_LIVE_LAST_UUID = PULSE_LIVE_BASELINE.lastUuid;

/** 追加记录的缺省用量：与 fixture 里其它 usage 记录同量级，但一眼能认出来是追加的。 */
const PULSE_APPEND_USAGE = pulseUsage(320, 260, 2_400, 9_800);

/**
 * 造一段**待追加**的文本（一条 `assistant` + `usage` 记录，行尾带换行），
 * 直接喂给 `__CCA_E2E_APPEND_FILE__(PULSE_LIVE_SESSION_PATH, text, mtimeMs?)`。
 * 行结构照真实日志，`parentUuid` 挂在 live 会话最后一条记录上，链路不断。
 */
export function pulseUsageAppendText(at: number, usage: PulseUsage = PULSE_APPEND_USAGE): string {
  const line = JSON.stringify({
    sessionId: PULSE_LIVE.id,
    cwd: PULSE_LIVE.cwd,
    timestamp: new Date(at).toISOString(),
    uuid: `pulse-live-append-${at}`,
    parentUuid: PULSE_LIVE_LAST_UUID,
    isSidechain: false,
    type: "assistant",
    message: {
      id: `pulse-live-append-msg-${at}`,
      role: "assistant",
      model: PULSE_MODEL,
      content: [{ type: "text", text: "追加的一条 usage 记录" }],
      usage: {
        input_tokens: usage.input,
        output_tokens: usage.output,
        cache_creation_input_tokens: usage.cacheCreation,
        cache_read_input_tokens: usage.cacheRead
      }
    }
  });
  return `${line}\n`;
}

/**
 * 「实时脉搏」场景（Issue #203）：**内存合成**（照 `quotaAttributionScenario` /
 * `calendarScenario` 的做法），时间戳**相对 `Date.now()` 现算**——脉搏的 5 小时
 * 窗口和新近度都随运行时刻走，写死日期过几天就把会话甩出窗外，断言会以「没渲染」
 * 这种毫无线索的方式假红。时间锚点也**只用 `Date.now()`**，别用本地日历日。
 *
 * 只用自造会话（`emptyScenario` 打底）：默认场景那批夹具既有固定日期、又会在窗内
 * 多出一堆会话，档位与会话行计数都不确定。
 *
 * 三个会话按**最后一条记录的相对年龄**分档，`fileMtimes` 同步取那一刻（脉搏的活跃
 * 集合与「N 分钟前有新记录」都读 mtime，不读记录时间戳）：
 *  - live   —— 30 秒前，带三次**自动**压缩（上下文曲线的断崖 + 参考带 n=3）；
 *  - recent —— 8 分钟前；
 *  - idle   —— 40 分钟前。
 *
 * 每个会话至少一条 usage 记录带齐四个计数器，行结构照 `web/tests/fixtures/` 里
 * `session-token-usage.jsonl` 与 `compact-session.jsonl`。
 */
export function pulseScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const now = Date.now();
  const live = pulseLiveSession(now);
  const recentAt = now - 8 * 60_000;
  const idleAt = now - 40 * 60_000;
  const recent = pulseSessionLines("pulse-recent", PULSE_RECENT.cwd, PULSE_RECENT.id, [
    { kind: "user", at: recentAt - 120_000, text: "八分钟前收尾的那个会话" },
    {
      kind: "assistant",
      at: recentAt,
      text: "最近一档：几分钟前还有记录。",
      usage: pulseUsage(420, 260, 2_400, 41_200)
    }
  ]);
  const idle = pulseSessionLines("pulse-idle", PULSE_IDLE.cwd, PULSE_IDLE.id, [
    { kind: "user", at: idleAt - 120_000, text: "四十分钟前停下的会话" },
    {
      kind: "assistant",
      at: idleAt,
      text: "闲置一档：已经有一阵子没动静。",
      usage: pulseUsage(380, 220, 2_400, 11_500)
    }
  ]);

  const files: Record<string, string> = {
    [live.path]: live.content,
    [pulseSessionPath(PULSE_RECENT)]: recent.content,
    [pulseSessionPath(PULSE_IDLE)]: idle.content
  };
  const fileMtimes: Record<string, number> = {
    [live.path]: live.mtimeMs,
    [pulseSessionPath(PULSE_RECENT)]: recent.mtimeMs,
    [pulseSessionPath(PULSE_IDLE)]: idle.mtimeMs
  };

  return { ...emptyScenario(), files, fileMtimes, ...overrides };
}

/**
 * 「监控台」场景（Issue #225）：三个项目、三个活跃会话，所有时间都相对
 * `Date.now()` 现算。写死日期会让「今天」「近 15 分钟」和 24 小时窗口在第二天
 * 同时失效，断言会以空面板这种毫无线索的方式假红。
 *
 * 账目（e2e 与截图逐项对账）：
 *  - token：alpha 600 + beta 1,000 + gamma 600 = 2,200；
 *  - 活跃会话：3；今天压缩：2（alpha 自动、beta 手动）；
 *  - 事件流：7 条——3 个会话开始、2 条错误、2 次压缩；
 *  - 项目速率：beta 4,000/时，alpha / gamma 各 2,400/时（并列按项目名升序）。
 *
 * 错误正文刻意带 `/Users/...` 与 `/home/...`：页面上只允许出现脱敏预览，
 * 截图与 DOM 都不该泄漏这些绝对路径。
 */
export const MONITOR_CONSOLE_TITLES = {
  alpha: "修复构建脚本的失败路径",
  beta: "排查导出日志缺失",
  gamma: "整理监控台端到端断言"
} as const;

export const MONITOR_CONSOLE_TOTAL_TOKENS = 2_200;

/**
 * 监控台夹具与页面共同使用的本地时刻：当天 12:30。
 *
 * 24 小时活动带要同时出现 past / current / future，凌晨 0 点或深夜 23 点运行
 * 时这个前提天然不成立。`page.clock.setFixedTime()` 只冻结 `Date`，保留真实
 * 定时器，所以 feed 的 5 秒拍点照常运行。
 */
export const MONITOR_CONSOLE_NOW = (() => {
  const date = new Date();
  date.setHours(12, 30, 0, 0);
  return date.getTime();
})();

export const MONITOR_CONSOLE_EVENT_COUNTS = {
  all: 7,
  compaction: 2,
  error: 2,
  session: 3
} as const;

type MonitorConsoleSession = {
  cwd: string;
  id: string;
  prefix: string;
};

const MONITOR_CONSOLE_SESSIONS: Record<keyof typeof MONITOR_CONSOLE_TITLES, MonitorConsoleSession> = {
  alpha: {
    cwd: "/repo/console-alpha",
    id: "3d2a5442-9c65-4b28-9c30-bb3d1a210001",
    prefix: "monitor-console-alpha"
  },
  beta: {
    cwd: "/repo/console-beta",
    id: "3d2a5442-9c65-4b28-9c30-bb3d1a210002",
    prefix: "monitor-console-beta"
  },
  gamma: {
    cwd: "/repo/console-gamma",
    id: "3d2a5442-9c65-4b28-9c30-bb3d1a210003",
    prefix: "monitor-console-gamma"
  }
};

type MonitorConsoleRecord =
  | { kind: "user"; at: number; text: string }
  | { kind: "assistant"; at: number; text: string; usage?: PulseUsage }
  | {
      kind: "toolUse";
      at: number;
      toolId: string;
      toolName: string;
      input: Record<string, unknown>;
    }
  | { kind: "toolError"; at: number; toolId: string; text: string }
  | { kind: "apiError"; at: number; text: string }
  | {
      kind: "compact";
      at: number;
      trigger: "auto" | "manual";
      preTokens: number;
      summary: string;
    };

function monitorConsoleSessionLines(
  session: MonitorConsoleSession,
  records: readonly MonitorConsoleRecord[]
): { content: string; mtimeMs: number } {
  const lines: string[] = [];
  let lastUuid: string | null = null;

  for (const record of records) {
    const timestamp = new Date(record.at).toISOString();
    const uuid = `${session.prefix}-${lines.length}`;

    if (record.kind === "compact") {
      lines.push(
        JSON.stringify({
          sessionId: session.id,
          cwd: session.cwd,
          timestamp,
          uuid,
          parentUuid: null,
          isSidechain: false,
          type: "system",
          subtype: "compact_boundary",
          content: "Conversation compacted",
          level: "info",
          logicalParentUuid: lastUuid,
          compactMetadata: {
            trigger: record.trigger,
            preTokens: record.preTokens,
            postTokens: 2_000,
            cumulativeDroppedTokens: record.preTokens - 2_000,
            durationMs: 12_000
          }
        })
      );
      lastUuid = uuid;
      const summaryUuid = `${session.prefix}-${lines.length}`;
      lines.push(
        JSON.stringify({
          sessionId: session.id,
          cwd: session.cwd,
          timestamp,
          uuid: summaryUuid,
          parentUuid: uuid,
          isSidechain: false,
          type: "user",
          isCompactSummary: true,
          isVisibleInTranscriptOnly: true,
          message: { role: "user", content: record.summary }
        })
      );
      lastUuid = summaryUuid;
      continue;
    }

    const base = {
      sessionId: session.id,
      cwd: session.cwd,
      timestamp,
      uuid,
      parentUuid: lastUuid,
      isSidechain: false
    };

    if (record.kind === "user") {
      lines.push(
        JSON.stringify({
          ...base,
          type: "user",
          message: { role: "user", content: record.text }
        })
      );
    } else if (record.kind === "toolUse") {
      lines.push(
        JSON.stringify({
          ...base,
          type: "assistant",
          message: {
            id: `${session.prefix}-msg-${lines.length}`,
            role: "assistant",
            model: PULSE_MODEL,
            content: [
              {
                type: "tool_use",
                id: record.toolId,
                name: record.toolName,
                input: record.input
              }
            ]
          }
        })
      );
    } else if (record.kind === "toolError") {
      lines.push(
        JSON.stringify({
          ...base,
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: record.toolId,
                content: record.text,
                is_error: true
              }
            ]
          }
        })
      );
    } else if (record.kind === "apiError") {
      lines.push(
        JSON.stringify({
          ...base,
          type: "assistant",
          isApiErrorMessage: true,
          message: {
            id: `${session.prefix}-api-error-${lines.length}`,
            role: "assistant",
            model: "<synthetic>",
            content: [{ type: "text", text: record.text }],
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0
            }
          }
        })
      );
    } else {
      lines.push(
        JSON.stringify({
          ...base,
          type: "assistant",
          message: {
            id: `${session.prefix}-msg-${lines.length}`,
            role: "assistant",
            model: PULSE_MODEL,
            content: [{ type: "text", text: record.text }],
            ...(record.usage
              ? {
                  usage: {
                    input_tokens: record.usage.input,
                    output_tokens: record.usage.output,
                    cache_creation_input_tokens: record.usage.cacheCreation,
                    cache_read_input_tokens: record.usage.cacheRead
                  }
                }
              : {})
          }
        })
      );
    }

    lastUuid = uuid;
  }

  const last = records.at(-1);
  return {
    content: `${lines.join("\n")}\n`,
    mtimeMs: last?.at ?? Date.now()
  };
}

function monitorConsoleSessionPath(session: MonitorConsoleSession): string {
  return `${HOME}/.claude/projects/${projectDir(session.cwd)}/${session.id}.jsonl`;
}

export function monitorConsoleScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const now = MONITOR_CONSOLE_NOW;
  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);
  const ago = (minutes: number, seconds = 0) =>
    Math.max(todayStart.getTime(), now - minutes * 60_000 - seconds * 1_000);

  const alpha = monitorConsoleSessionLines(MONITOR_CONSOLE_SESSIONS.alpha, [
    { kind: "user", at: ago(14), text: MONITOR_CONSOLE_TITLES.alpha },
    {
      kind: "assistant",
      at: ago(13),
      text: "先检查构建入口。",
      usage: pulseUsage(100, 20, 30, 50)
    },
    {
      kind: "compact",
      at: ago(12),
      trigger: "auto",
      preTokens: 10_000,
      summary: "会话摘要：构建入口已定位，下一步检查失败路径。"
    },
    {
      kind: "assistant",
      at: ago(11),
      text: "再跑一次失败用例。",
      usage: pulseUsage(200, 40, 60, 100)
    },
    {
      kind: "toolUse",
      at: ago(10, 2),
      toolId: "monitor-console-alpha-bash",
      toolName: "Bash",
      input: { command: "npm test" }
    },
    {
      kind: "toolError",
      at: ago(10),
      toolId: "monitor-console-alpha-bash",
      text: "Exit code 2\n/Users/alice/private/build.log: permission denied"
    }
  ]);

  const beta = monitorConsoleSessionLines(MONITOR_CONSOLE_SESSIONS.beta, [
    { kind: "user", at: ago(8), text: MONITOR_CONSOLE_TITLES.beta },
    {
      kind: "assistant",
      at: ago(7),
      text: "先跑导出并检查日志。",
      usage: pulseUsage(500, 100, 150, 250)
    },
    {
      kind: "apiError",
      at: ago(6),
      text: "ENOENT /Users/alice/private/export.json\n/home/alice/private/export.log"
    },
    {
      kind: "compact",
      at: ago(5),
      trigger: "manual",
      preTokens: 50_000,
      summary: "会话摘要：导出错误已复现，等待重新运行。"
    }
  ]);

  const gamma = monitorConsoleSessionLines(MONITOR_CONSOLE_SESSIONS.gamma, [
    { kind: "user", at: ago(4), text: MONITOR_CONSOLE_TITLES.gamma },
    {
      kind: "assistant",
      at: ago(3),
      text: "端到端断言的账目已对齐。",
      usage: pulseUsage(300, 60, 90, 150)
    }
  ]);

  const files: Record<string, string> = {
    [monitorConsoleSessionPath(MONITOR_CONSOLE_SESSIONS.alpha)]: alpha.content,
    [monitorConsoleSessionPath(MONITOR_CONSOLE_SESSIONS.beta)]: beta.content,
    [monitorConsoleSessionPath(MONITOR_CONSOLE_SESSIONS.gamma)]: gamma.content
  };
  const fileMtimes: Record<string, number> = {
    [monitorConsoleSessionPath(MONITOR_CONSOLE_SESSIONS.alpha)]: alpha.mtimeMs,
    [monitorConsoleSessionPath(MONITOR_CONSOLE_SESSIONS.beta)]: beta.mtimeMs,
    [monitorConsoleSessionPath(MONITOR_CONSOLE_SESSIONS.gamma)]: gamma.mtimeMs
  };

  return { ...emptyScenario(), files, fileMtimes, ...overrides };
}

/* ─────────────────────────────────────────────────────────────────────────
 * Round EE「第三批十功能」夹具
 *
 * 数据形状（每条都有对应断言）：
 *   - 18 个自然日各一段会话（day-18 … day-1），满足 E1 的 7 天均线与
 *     14 天外推；日量在 9,000 / 11,000 之间交替，让异常判定的标准差非零；
 *   - day-13 是 60,000 token 的异常日（约为邻近日的 6 倍，z ≥ 2，日历上也
 *     会点亮角标）；
 *   - Sonnet 只在 day-18 与 day-2 使用（间隔 16 天 > 14 天）→ E6 的回归段；
 *     其余日子用 Opus，两种模型各有一条起止条；
 *   - 今天一段 5 次调用的时间轴会话（上下文 20k→100k）→ E3 的水位与手柄、
 *     E7 的健康分（平均水位 60%，压缩 0 次、出血 0 处 → 40 分「紧张」）；
 *   - 最后一条记录在 now−2 分钟，E9 的「N 分钟前」有真实读数可读。
 *
 * 时间锚点：构建时取一次 `Date.now()`，之后全部由 `at(daysAgo, h, m)` 派生；
 * 同一进程内多条用例共用一个 now（见 roundEECache），跨整点时「今天」不漂。
 *
 * **为什么不进 `SESSION_SEEDS`**：默认场景的 8 份会话与全部含侧栏的归档截图
 * 都按它写死，追加会让「会话数」类断言与截图基线整体漂移；沿用 `costScenario`
 * / `roundCCScenario` / `roundDDScenario` 的先例，只在需要它的场景里装文件。
 * ────────────────────────────────────────────────────────────────────────── */

const ROUND_EE_SONNET = "claude-sonnet-4-5-20250929";
const ROUND_EE_OPUS = "claude-opus-4-1-20250805";

type RoundEEUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
};

type RoundEERecord = Record<string, unknown>;

type RoundEESessionSeed = { cwd: string; id: string; records: RoundEERecord[] };

function roundEEJsonl(seed: RoundEESessionSeed): string {
  const sorted = [...seed.records].sort(
    (a, b) => Date.parse(String(a.timestamp)) - Date.parse(String(b.timestamp))
  );
  return sorted.map((record) => JSON.stringify(record)).join("\n") + "\n";
}

function buildRoundEE(): { files: Record<string, string>; records: RoundEERecord[]; now: number } {
  const now = Date.now();

  /** 本地日历：`daysAgo` 天前的 `hour:minute:second`。 */
  const at = (daysAgo: number, hour: number, minute: number, second = 0): number => {
    const day = new Date(now);
    day.setDate(day.getDate() - daysAgo);
    day.setHours(hour, minute, second, 0);
    return day.getTime();
  };

  let uuidSeed = 0;
  const idOf = (slug: string) =>
    `ee00ffee-0000-4000-8000-${slug.padEnd(12, "0").slice(0, 12)}`;

  const make = (
    kind: "user" | "assistant",
    sessionId: string,
    cwd: string,
    timestamp: number,
    message: Record<string, unknown>
  ): RoundEERecord => {
    uuidSeed += 1;
    return {
      type: kind,
      sessionId,
      cwd,
      gitBranch: "main",
      version: "2.1.0",
      timestamp: new Date(timestamp).toISOString(),
      uuid: `roundee-${uuidSeed}`,
      parentUuid: null,
      isSidechain: false,
      message
    };
  };

  const user = (sessionId: string, cwd: string, timestamp: number, text: string) =>
    make("user", sessionId, cwd, timestamp, { role: "user", content: text });

  const assistant = (
    sessionId: string,
    cwd: string,
    timestamp: number,
    text: string,
    model: string,
    usage?: RoundEEUsage
  ) =>
    make("assistant", sessionId, cwd, timestamp, {
      id: `roundee-msg-${uuidSeed + 1}`,
      role: "assistant",
      model,
      content: [{ type: "text", text }],
      ...(usage ? { usage } : {})
    });

  const usage = (
    input: number,
    output: number,
    cacheCreation: number,
    cacheRead: number
  ): RoundEEUsage => ({
    input_tokens: input,
    output_tokens: output,
    cache_creation_input_tokens: cacheCreation,
    cache_read_input_tokens: cacheRead
  });

  const cwd = "/repo/ee";
  const sessions: RoundEESessionSeed[] = [];

  // ── 18 个自然日：E1 的均线/外推、E2 的异常日、E6 的回归段 ──────────────
  for (let day = 18; day >= 1; day -= 1) {
    const id = idOf(`day-${day}`);
    const total = day === 13 ? 60_000 : day % 2 === 0 ? 9_900 : 10_100;
    const model = day === 18 || day === 2 ? ROUND_EE_SONNET : ROUND_EE_OPUS;
    const input = Math.round(total * 0.6);
    sessions.push({
      cwd,
      id,
      records: [
        user(id, cwd, at(day, 10, 0), `ee：第 ${day} 天`),
        assistant(id, cwd, at(day, 10, 2), `第 ${day} 天的回答`, model, usage(input, total - input, 0, 0))
      ]
    });
  }

  // ── 今天：E3 时间轴 / E7 健康分 / E9 新鲜度 ───────────────────────────
  const timelineId = idOf("timeline");
  const timelineRecords: RoundEERecord[] = [];
  const contexts = [20_000, 40_000, 60_000, 80_000, 100_000];
  const start = now - 10 * 60_000;
  contexts.forEach((context, index) => {
    const stamp = start + index * 2 * 60_000;
    timelineRecords.push(user(timelineId, cwd, stamp, `ee：时间轴第 ${index + 1} 段`));
    timelineRecords.push(
      assistant(
        timelineId,
        cwd,
        stamp + 15_000,
        `第 ${index + 1} 段回答`,
        ROUND_EE_SONNET,
        usage(1_000, 500, 0, context - 1_000)
      )
    );
  });
  sessions.push({ cwd, id: timelineId, records: timelineRecords });

  const files: Record<string, string> = {};
  for (const seed of sessions) {
    files[`${HOME}/.claude/projects/${projectDir(seed.cwd)}/${seed.id}.jsonl`] = roundEEJsonl(seed);
  }

  return { files, records: sessions.flatMap((seed) => seed.records), now };
}

let roundEECache: { files: Record<string, string>; records: RoundEERecord[]; now: number } | null =
  null;

function roundEEBuilt(): { files: Record<string, string>; records: RoundEERecord[]; now: number } {
  if (roundEECache === null) roundEECache = buildRoundEE();
  return roundEECache;
}

/** Round EE 全量记录（时间戳为 ISO 字符串）——e2e 用它手算期望值。 */
export function roundEERecords(): RoundEERecord[] {
  return roundEEBuilt().records;
}

/** 夹具构建时的基准时刻；用例不得再直接读 `Date.now()`。 */
export function roundEENow(): number {
  return roundEEBuilt().now;
}

/**
 * Round EE 专用场景：只装本轮会话，不叠默认八份（理由见上方长注释）。
 *
 * `savePath` 缺省给一个虚拟路径，让 E5 的 CSV 导出走完「保存框 → write_text」；
 * 需要「用户取消」分支的场景显式传 `savePath: null`。
 */
export function roundEEScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  return {
    ...defaultScenario(overrides),
    files: roundEEBuilt().files,
    savePath: "/Users/e2e/Documents/export.csv",
    ...overrides
  };
}

/* ─────────────────────────────────────────────────────────────────────────
 * Round FF「第四批十功能 · 数据实验室」夹具
 *
 * 十张卡要同时有内容，数据形状因此比前几轮更宽（每条都对应一张卡的断言）：
 *   - 5 个项目 × 24 个会话，散布在最近 20 天 + 今天 + 昨天 + 本周；
 *   - 三个已定价模型（sonnet / opus / haiku）+ 一个未定价模型（`gpt-4o`），
 *     后者让成本地形 / 名人堂报出「未参与」计数；
 *   - 今天一场跨三条通道的会话，中间留一段长停顿（心跳的静默标注）；
 *   - 至少一个只有用户消息、没有 usage 的会话（星系的空心环）；
 *   - Read / Edit / Write / Grep / Glob / Bash 都有配对结果，耗时各不相同；
 *     一条失败调用（火焰 / 错误的真实形态）、一条未配对调用（?N 计数）；
 *   - `/repo/shared/CONTRIBUTING.md` 与 `/repo/shared/scripts/lint.sh` 被多个
 *     项目触碰（足迹图的共享文件；绝对路径不常显，只进 title）；
 *   - 用户提示词长度（2–900 字）与间隔（10 秒 / 90 秒 / 12 分 / 45 分）跨度大
 *     （散点的分布形状）；今天与本周都有记录（跑道）。
 *
 * 时间一律相对 `Date.now()` 生成；「本周」按本地自然周（周一起）算，而不是
 * 「今天减 N 天」——否则周一跑截图时，减 3 天会掉到上一周。
 * 同一进程内多条用例共用一个 now（见 roundFFCache），跨整点时「今天」不漂。
 *
 * **为什么不进 `SESSION_SEEDS`**：默认八份会话是全部既有归档截图的基线，
 * 追加会让「会话数」类断言整体漂移；沿用 roundCC / DD / EE 的先例，只在需要
 * 它的场景里装文件。
 * ────────────────────────────────────────────────────────────────────────── */

const ROUND_FF_SONNET = "claude-sonnet-4-5-20250929";
const ROUND_FF_OPUS = "claude-opus-4-1-20250805";
const ROUND_FF_HAIKU = "claude-haiku-4-5-20251001";
/** 定价快照里没有这个前缀——成本地形与名人堂必须把它报成「未参与」。 */
const ROUND_FF_UNPRICED = "gpt-4o";
const ROUND_FF_HOUR = 3_600_000;

type RoundFFUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
};

type RoundFFRecord = Record<string, unknown>;

type RoundFFSessionSeed = { cwd: string; id: string; records: RoundFFRecord[] };

function roundFFJsonl(seed: RoundFFSessionSeed): string {
  const sorted = [...seed.records].sort(
    (a, b) => Date.parse(String(a.timestamp)) - Date.parse(String(b.timestamp))
  );
  return sorted.map((record) => JSON.stringify(record)).join("\n") + "\n";
}

/** 本地自然周的周一零点（Natural week, Monday start）。 */
function roundFFWeekStart(now: number): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  // getDay(): 0 = Sunday；折成「周一 = 0」。
  date.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  return date.getTime();
}

function buildRoundFF(): {
  files: Record<string, string>;
  records: RoundFFRecord[];
  now: number;
} {
  const now = Date.now();
  const weekStart = roundFFWeekStart(now);
  const sessions: RoundFFSessionSeed[] = [];
  let uuidSeed = 0;

  /** 本地日历：`daysAgo` 天前的 `hour:minute`。 */
  const at = (daysAgo: number, hour: number, minute: number): number => {
    const day = new Date(now);
    day.setDate(day.getDate() - daysAgo);
    day.setHours(hour, minute, 0, 0);
    return day.getTime();
  };

  const idOf = (value: number) =>
    `ff00ffee-0000-4000-8000-${String(value).padStart(12, "0")}`;

  const make = (
    kind: "user" | "assistant",
    sessionId: string,
    cwd: string,
    timestamp: number,
    message: Record<string, unknown>
  ): RoundFFRecord => {
    uuidSeed += 1;
    return {
      type: kind,
      sessionId,
      cwd,
      gitBranch: "main",
      version: "2.1.0",
      timestamp: new Date(timestamp).toISOString(),
      uuid: `roundff-${uuidSeed}`,
      parentUuid: null,
      isSidechain: false,
      message
    };
  };

  const user = (sessionId: string, cwd: string, timestamp: number, text: string) =>
    make("user", sessionId, cwd, timestamp, { role: "user", content: text });

  const assistant = (
    sessionId: string,
    cwd: string,
    timestamp: number,
    text: string,
    model: string,
    usage?: RoundFFUsage
  ) =>
    make("assistant", sessionId, cwd, timestamp, {
      id: `roundff-msg-${uuidSeed + 1}`,
      role: "assistant",
      model,
      content: [{ type: "text", text }],
      ...(usage ? { usage } : {})
    });

  const toolUse = (
    sessionId: string,
    cwd: string,
    timestamp: number,
    toolId: string,
    name: string,
    input: Record<string, unknown>,
    model: string
  ) =>
    make("assistant", sessionId, cwd, timestamp, {
      id: `roundff-tool-msg-${toolId}`,
      role: "assistant",
      model,
      content: [{ type: "tool_use", id: toolId, name, input }],
      // 真实日志里 tool_use 也属于一次带 usage 的 assistant 消息；给上小用量，
      // 让「每条 assistant 都有 usage」这条夹具事实成立。
      usage: usage(500, 200, 0, 1_500)
    });

  const toolResult = (
    sessionId: string,
    cwd: string,
    timestamp: number,
    toolId: string,
    text = "ok",
    isError = false
  ) =>
    make("user", sessionId, cwd, timestamp, {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolId, content: text, is_error: isError }]
    });

  const usage = (
    input: number,
    output: number,
    cacheCreation: number,
    cacheRead: number
  ): RoundFFUsage => ({
    input_tokens: input,
    output_tokens: output,
    cache_creation_input_tokens: cacheCreation,
    cache_read_input_tokens: cacheRead
  });

  const PROJECTS = [
    { cwd: "/repo/ff-alpha", name: "ff-alpha" },
    { cwd: "/repo/ff-beta", name: "ff-beta" },
    { cwd: "/repo/ff-gamma", name: "ff-gamma" },
    { cwd: "/repo/ff-delta", name: "ff-delta" },
    { cwd: "/repo/ff-epsilon", name: "ff-epsilon" }
  ];
  const MODELS = [ROUND_FF_SONNET, ROUND_FF_OPUS, ROUND_FF_HAIKU, ROUND_FF_UNPRICED];
  const TOOL_NAMES = ["Read", "Edit", "Write", "Grep", "Glob", "Bash"];
  /** 同一工具在不同会话的耗时差：火焰图才有「哪段最长」可读。 */
  const TOOL_DELAYS = [1_200, 4_500, 30_000, 95_000];
  /** 用户消息之间的间隔：10 秒 → 45 分，散点横轴的形状靠它。 */
  const PROMPT_GAPS = [10_000, 90_000, 12 * 60_000, 45 * 60_000];
  const SHARED_CONTRIBUTING = "/repo/shared/CONTRIBUTING.md";
  const SHARED_LINT = "/repo/shared/scripts/lint.sh";

  const toolInput = (
    name: string,
    path: string,
    index: number
  ): Record<string, unknown> => {
    if (name === "Read" || name === "Edit" || name === "Write") {
      return { file_path: path };
    }
    if (name === "Grep") return { pattern: index % 2 === 0 ? "TODO" : "FIXME" };
    if (name === "Glob") return { pattern: index % 2 === 0 ? "**/*.ts" : "**/*.md" };
    return { command: index % 2 === 0 ? "npm test" : "git status --short" };
  };

  // ── 最近 20 天：每天一段会话，轮换项目 / 模型 / 小时 / 星期 ──────────────
  for (let index = 0; index < 20; index += 1) {
    const project = PROJECTS[index % PROJECTS.length];
    const model = MODELS[index % MODELS.length];
    const sessionId = idOf(index + 1);
    const base = at(index + 1, 7 + ((index * 3) % 14), (index * 11) % 50);
    const records: RoundFFRecord[] = [];

    // 两条用户消息：长度与间隔都在变（散点需要两个维度都有方差）。
    records.push(
      user(
        sessionId,
        project.cwd,
        base,
        `${project.name} 第 ${index + 1} 段：${"背景与约束 ".repeat(1 + (index % 5))}`
      )
    );
    records.push(
      user(
        sessionId,
        project.cwd,
        base + PROMPT_GAPS[index % PROMPT_GAPS.length],
        index % 3 === 0
          ? "继续"
          : `补充 ${index + 1}：${"把这一步的取舍与证据写清楚 ".repeat(8 + (index % 9))}`
      )
    );

    const total = 12_000 + index * 3_700;
    records.push(
      assistant(
        sessionId,
        project.cwd,
        base + 120_000,
        `第 ${index + 1} 段的回答`,
        model,
        usage(total, Math.round(total * 0.4), Math.round(total * 0.2), total * 2)
      )
    );

    for (let slot = 0; slot < 3; slot += 1) {
      const name = TOOL_NAMES[(index + slot) % TOOL_NAMES.length];
      const toolId = `ff-tool-${index}-${slot}`;
      const useAt = base + 180_000 + slot * 10_000;
      // 前两槽是项目内文件；之后按 (index + slot) 的路数穿插两个共享绝对路径。
      let path = `${project.cwd}/src/module-${index}-${slot}.ts`;
      if (slot > 0 && (index + slot) % 3 === 0) path = SHARED_CONTRIBUTING;
      else if (slot > 0 && (index + slot) % 5 === 0) path = SHARED_LINT;

      records.push(toolUse(sessionId, project.cwd, useAt, toolId, name, toolInput(name, path, index), model));
      records.push(
        toolResult(
          sessionId,
          project.cwd,
          useAt + TOOL_DELAYS[(index + slot) % TOOL_DELAYS.length],
          toolId,
          // 一例失败调用：火焰的失败事实与错误聚类的真实形态。
          index === 4 && slot === 2 ? "Error: exit code 1" : "ok",
          index === 4 && slot === 2
        )
      );
    }

    // 一条未配对调用：耗时未知（火焰右列的 ?N），不是 0。
    if (index === 6) {
      records.push(
        toolUse(
          sessionId,
          project.cwd,
          base + 420_000,
          `ff-unmatched-${index}`,
          "Glob",
          { pattern: "**/*.md" },
          model
        )
      );
    }

    sessions.push({ cwd: project.cwd, id: sessionId, records });
  }

  // ── 今天：三条通道 + 一段长停顿（心跳），并埋一次最贵调用（名人堂）──────
  const todayId = idOf(101);
  const todayCwd = PROJECTS[0].cwd;
  const todayStart = (() => {
    const date = new Date(now);
    date.setHours(0, 0, 0, 0);
    return date.getTime();
  })();
  // 让今天的事件全部落在当日且早于 now：正常时段从 now-6h 起；
  // 凌晨启动时退化到零点，宁可把节奏带压短，也不生成未来时间戳。
  const todayCandidate = Math.max(todayStart + 60_000, now - 6 * ROUND_FF_HOUR);
  const todayAnchor = todayCandidate <= now - 60_000 ? todayCandidate : todayStart;
  const todaySpan = Math.max(1_000, now - todayAnchor - 30_000);
  const todayAt = (fraction: number) => todayAnchor + Math.floor(todaySpan * fraction);

  const todayRecords: RoundFFRecord[] = [
    user(todayId, todayCwd, todayAt(0), "今天：把 ff-alpha 的十种看法都跑一遍"),
    assistant(
      todayId,
      todayCwd,
      todayAt(0.02),
      "先跑星系与地形。",
      ROUND_FF_SONNET,
      usage(2_400, 900, 1_200, 8_000)
    ),
    toolUse(todayId, todayCwd, todayAt(0.04), "ff-today-read", "Read", {
      file_path: SHARED_CONTRIBUTING
    }, ROUND_FF_SONNET),
    toolResult(todayId, todayCwd, todayAt(0.04) + 2_000, "ff-today-read"),
    toolUse(todayId, todayCwd, todayAt(0.08), "ff-today-bash", "Bash", {
      command: "npm --prefix web test"
    }, ROUND_FF_SONNET),
    toolResult(todayId, todayCwd, todayAt(0.08) + 65_000, "ff-today-bash"),
    // 中间空出约半个 span：心跳的「静默 N 小时」读数。
    user(
      todayId,
      todayCwd,
      todayAt(0.62),
      `隔了很久再问：${"这一段请按会话分组，并说明为什么有些调用没有结果。".repeat(6)}`
    ),
    // 高成本调用：Opus 的 12k 输入 + 90k 输出，明显高于其余每条。
    assistant(
      todayId,
      todayCwd,
      todayAt(0.66),
      "最贵的一次推演。",
      ROUND_FF_OPUS,
      usage(12_000, 90_000, 40_000, 300_000)
    ),
    toolUse(todayId, todayCwd, todayAt(0.74), "ff-today-edit", "Edit", {
      file_path: SHARED_LINT
    }, ROUND_FF_OPUS),
    toolResult(todayId, todayCwd, todayAt(0.74) + 6_500, "ff-today-edit"),
    // 未定价模型：成本地形与名人堂都要报「未参与」。
    assistant(
      todayId,
      todayCwd,
      todayAt(0.9),
      "这一段用了未收录定价的模型。",
      ROUND_FF_UNPRICED,
      usage(5_000, 2_000, 0, 12_000)
    )
  ];
  sessions.push({ cwd: todayCwd, id: todayId, records: todayRecords });

  // ── 空心星：只有对话、没有任何 usage ─────────────────────────────────────
  const hollowId = idOf(102);
  const hollowCwd = PROJECTS[1].cwd;
  sessions.push({
    cwd: hollowCwd,
    id: hollowId,
    records: [
      user(hollowId, hollowCwd, now - 3 * ROUND_FF_HOUR, "只记个待办，没有模型消耗。"),
      user(
        hollowId,
        hollowCwd,
        now - 3 * ROUND_FF_HOUR + 30 * 60_000,
        "补充：这个会话全程只在本地记笔记。"
      )
    ]
  });

  // ── 本周（自然周，周一起）：跑道的「已用」不依赖今天是否周一 ─────────────
  const thisWeekId = idOf(103);
  const thisWeekCwd = PROJECTS[3].cwd;
  const thisWeekAt = Math.max(
    weekStart,
    Math.min(weekStart + 2 * ROUND_FF_HOUR, now - 120_000)
  );
  sessions.push({
    cwd: thisWeekCwd,
    id: thisWeekId,
    records: [
      user(thisWeekId, thisWeekCwd, thisWeekAt, "本周：先跑一遍预算跑道"),
      assistant(
        thisWeekId,
        thisWeekCwd,
        thisWeekAt + 45_000,
        "本周的第一段回答。",
        ROUND_FF_HAIKU,
        usage(3_000, 1_200, 600, 5_000)
      ),
      toolUse(thisWeekId, thisWeekCwd, thisWeekAt + 60_000, "ff-week-grep", "Grep", {
        pattern: "createBudgetRunway"
      }, ROUND_FF_HAIKU),
      toolResult(thisWeekId, thisWeekCwd, thisWeekAt + 60_000 + 3_200, "ff-week-grep")
    ]
  });

  // ── 昨天（若今天是周一，则落进上周）：让成本地形多一天形状 ──────────────
  const yesterdayId = idOf(104);
  const yesterdayCwd = PROJECTS[2].cwd;
  const yesterdayAt = now - 26 * ROUND_FF_HOUR;
  sessions.push({
    cwd: yesterdayCwd,
    id: yesterdayId,
    records: [
      user(yesterdayId, yesterdayCwd, yesterdayAt, "昨天：对一下两个模型的差异"),
      assistant(
        yesterdayId,
        yesterdayCwd,
        yesterdayAt + 4 * 60_000,
        "差异主要在输出与缓存写入。",
        ROUND_FF_SONNET,
        usage(9_000, 5_000, 3_000, 20_000)
      ),
      toolUse(yesterdayId, yesterdayCwd, yesterdayAt + 6 * 60_000, "ff-yesterday-write", "Write", {
        file_path: SHARED_CONTRIBUTING
      }, ROUND_FF_SONNET),
      toolResult(yesterdayId, yesterdayCwd, yesterdayAt + 6 * 60_000 + 12_000, "ff-yesterday-write")
    ]
  });

  const files: Record<string, string> = {};
  for (const seed of sessions) {
    files[`${HOME}/.claude/projects/${projectDir(seed.cwd)}/${seed.id}.jsonl`] = roundFFJsonl(seed);
  }

  return { files, records: sessions.flatMap((seed) => seed.records), now };
}

let roundFFCache: {
  files: Record<string, string>;
  records: RoundFFRecord[];
  now: number;
} | null = null;

function roundFFBuilt(): { files: Record<string, string>; records: RoundFFRecord[]; now: number } {
  if (roundFFCache === null) roundFFCache = buildRoundFF();
  return roundFFCache;
}

/** Round FF 全量记录（时间戳为 ISO 字符串）——e2e 用它手算期望值。 */
export function roundFFRecords(): RoundFFRecord[] {
  return roundFFBuilt().records;
}

/** 夹具构建时的基准时刻；用例不得再直接读 `Date.now()`。 */
export function roundFFNow(): number {
  return roundFFBuilt().now;
}

/**
 * Round FF 专用场景：只装本轮的 24 份会话，不叠默认八份。
 *
 * `savePath` 沿用 roundEE 的虚拟路径（本场景没有导出用例，但不留空避免
 * 共享 mock 在别的断言里拿到 undefined）。
 */
export function roundFFScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  return {
    ...defaultScenario(overrides),
    files: roundFFBuilt().files,
    savePath: "/Users/e2e/Documents/export.csv",
    ...overrides
  };
}


/* ====================================================================== *
 * Round GG 场景（第三批十功能的端到端夹具）
 *
 * 独立场景，不碰 SESSION_SEEDS：并进去会让既有 8 张列表截图基线整体漂移。
 * 形状按十功能的需要铺：
 *   - G1 工作日志：最近 3 天有会话（今天 2 段、昨天 2 段、三天前 1 段）；
 *   - G4 月报 + G8 季节条：两个项目 × 四个季度各有 usage（Q1/Q2/Q3/Q4），
 *     且 alpha 的 Q4 与 beta 的 Q1 分别是各自最重季；
 *   - G5 错误档案：同工具同首行的失败聚成 4 次（Bash exit 1）与 2 次
 *     （Read ENOENT），够档案表出两行；
 *   - G6 工具按月：读/写/命令在多个季度月里都有调用；
 *   - G7 上下文分位：窗口内 5 段会话各有 usage，样本 ≥2；
 *   - G9 相似会话：token 前两名同项目、同模型、同工具组。
 * 时间锚定 `Date.now()`（与 Round FF 同款，用例不得再直读 Date.now）。
 * ====================================================================== */
const ROUND_GG_SONNET = "claude-sonnet-4-5-20250929";
const ROUND_GG_OPUS = "claude-opus-4-1-20250805";
const ROUND_GG_HAIKU = "claude-haiku-4-5-20251001";

type RoundGGTool = { name: string; error?: string };

function roundGGJsonl(seed: RoundFFSessionSeed): string {
  const sorted = [...seed.records].sort(
    (a, b) => Date.parse(String(a.timestamp)) - Date.parse(String(b.timestamp))
  );
  return sorted.map((record) => JSON.stringify(record)).join("\n") + "\n";
}

/**
 * 一段会话：user → assistant(usage) → 每件工具一对 use/result。
 * 工具结果可带失败文案；首行即错误聚类的签名。
 */
function buildRoundGG(): {
  files: Record<string, string>;
  records: RoundFFRecord[];
  now: number;
  days: number;
} {
  const now = Date.now();
  const sessions: RoundFFSessionSeed[] = [];
  let seed = 0;

  const at = (daysAgo: number, hour: number, minute: number): number => {
    const day = new Date(now);
    day.setDate(day.getDate() - daysAgo);
    day.setHours(hour, minute, 0, 0);
    return day.getTime();
  };

  /** 第 q 季中旬（本月未到就退到去年），保证四季总有数据。 */
  const quarterAt = (q: 1 | 2 | 3 | 4, hour: number): number => {
    const year = new Date(now).getFullYear();
    const month = (q - 1) * 3;
    let stamp = new Date(year, month, 15, hour, 0, 0, 0).getTime();
    if (stamp > now) stamp = new Date(year - 1, month, 15, hour, 0, 0, 0).getTime();
    return stamp;
  };

  const make = (
    kind: "user" | "assistant",
    sessionId: string,
    cwd: string,
    timestamp: number,
    message: Record<string, unknown>
  ): RoundFFRecord => {
    seed += 1;
    return {
      type: kind,
      sessionId,
      cwd,
      gitBranch: "main",
      version: "2.1.0",
      timestamp: new Date(timestamp).toISOString(),
      uuid: `roundgg-${seed}`,
      parentUuid: null,
      isSidechain: false,
      message
    };
  };

  const usage = (
    input: number,
    output: number,
    cacheCreation: number,
    cacheRead: number
  ): RoundFFUsage => ({
    input_tokens: input,
    output_tokens: output,
    cache_creation_input_tokens: cacheCreation,
    cache_read_input_tokens: cacheRead
  });

  const session = (options: {
    id: string;
    cwd: string;
    start: number;
    prompt: string;
    model: string;
    tokens: RoundFFUsage;
    tools: RoundGGTool[];
  }) => {
    const { id, cwd, start, prompt, model, tokens, tools } = options;
    const records: RoundFFRecord[] = [
      make("user", id, cwd, start, { role: "user", content: prompt }),
      make("assistant", id, cwd, start + 60_000, {
        id: `roundgg-msg-${id}`,
        role: "assistant",
        model,
        content: [{ type: "text", text: `${prompt}（回答）` }],
        usage: tokens
      })
    ];
    tools.forEach((tool, index) => {
      const toolId = `${id}-tool-${index}`;
      const useAt = start + 120_000 + index * 30_000;
      records.push(
        make("assistant", id, cwd, useAt, {
          id: `roundgg-tool-msg-${toolId}`,
          role: "assistant",
          model,
          content: [
            {
              type: "tool_use",
              id: toolId,
              name: tool.name,
              input:
                tool.name === "Bash"
                  ? { command: index % 2 === 0 ? "npm test" : "git status --short" }
                  : { file_path: `${cwd}/src/gg-${index}.ts` }
            }
          ],
          usage: usage(500, 200, 0, 1_500)
        })
      );
      records.push(
        make("user", id, cwd, useAt + 8_000, {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: toolId,
              content: tool.error ?? "ok",
              is_error: tool.error !== undefined
            }
          ]
        })
      );
    });
    sessions.push({ cwd, id, records });
  };

  const ALPHA = "/repo/gg-alpha";
  const BETA = "/repo/gg-beta";
  const idOf = (value: number) =>
    `99009900-0000-4000-8000-${String(value).padStart(12, "0")}`;

  // ── 四季（G4 月报 / G8 季节条）：alpha 的 Q4 最重，beta 的 Q1 最重 ──
  const quarterTokens: Array<{ q: 1 | 2 | 3 | 4; alpha: RoundFFUsage; beta: RoundFFUsage }> = [
    { q: 1, alpha: usage(80_000, 20_000, 10_000, 10_000), beta: usage(70_000, 15_000, 5_000, 0) },
    { q: 2, alpha: usage(200_000, 50_000, 30_000, 20_000), beta: usage(20_000, 5_000, 5_000, 0) },
    { q: 3, alpha: usage(120_000, 30_000, 20_000, 10_000), beta: usage(30_000, 5_000, 5_000, 0) },
    { q: 4, alpha: usage(260_000, 70_000, 40_000, 30_000), beta: usage(15_000, 5_000, 0, 0) }
  ];
  for (const cell of quarterTokens) {
    session({
      id: idOf(100 + cell.q),
      cwd: ALPHA,
      start: quarterAt(cell.q, 10),
      prompt: `Q${cell.q}：整理 alpha 的季度账`,
      model: ROUND_GG_SONNET,
      tokens: cell.alpha,
      tools: [
        { name: "Read" },
        { name: "Bash" },
        { name: "Edit" }
      ]
    });
    session({
      id: idOf(200 + cell.q),
      cwd: BETA,
      start: quarterAt(cell.q, 15),
      prompt: `Q${cell.q}：beta 的回归清单`,
      model: ROUND_GG_HAIKU,
      tokens: cell.beta,
      tools: [
        { name: "Grep" },
        { name: "Read" }
      ]
    });
  }

  // ── 最近三天（G1 日志 / G5 档案 / G7 分位 / G9 相似）──────────────────
  session({
    id: idOf(301),
    cwd: ALPHA,
    start: at(0, 9, 10),
    prompt: "今天上午：把对比视图的读数对一遍",
    model: ROUND_GG_SONNET,
    tokens: usage(120_000, 60_000, 40_000, 80_000),
    tools: [
      { name: "Read" },
      { name: "Read" },
      { name: "Edit" },
      { name: "Bash", error: "Error: exit code 1" }
    ]
  });
  session({
    id: idOf(302),
    cwd: ALPHA,
    start: at(0, 14, 30),
    prompt: "今天下午：相似会话的判据再核一次",
    model: ROUND_GG_SONNET,
    tokens: usage(110_000, 55_000, 35_000, 80_000),
    tools: [
      { name: "Read" },
      { name: "Edit" },
      { name: "Bash", error: "Error: exit code 1" }
    ]
  });
  session({
    id: idOf(303),
    cwd: ALPHA,
    start: at(1, 10, 0),
    prompt: "昨天：错误档案的聚类口径",
    model: ROUND_GG_OPUS,
    tokens: usage(50_000, 25_000, 10_000, 5_000),
    tools: [
      { name: "Bash", error: "Error: exit code 1" },
      { name: "Bash", error: "Error: exit code 1" },
      { name: "Read", error: "ENOENT: no such file or directory" }
    ]
  });
  session({
    id: idOf(304),
    cwd: BETA,
    start: at(1, 11, 20),
    prompt: "昨天：beta 的导出清单",
    model: ROUND_GG_HAIKU,
    tokens: usage(35_000, 15_000, 5_000, 5_000),
    tools: [
      { name: "Grep" },
      { name: "Read" },
      { name: "Write" }
    ]
  });
  session({
    id: idOf(305),
    cwd: BETA,
    start: at(3, 16, 0),
    prompt: "三天前：beta 的文件写入失败排查",
    model: ROUND_GG_SONNET,
    tokens: usage(25_000, 10_000, 3_000, 2_000),
    tools: [
      { name: "Bash", error: "Error: exit code 1" },
      { name: "Read", error: "ENOENT: no such file or directory" },
      { name: "Write" }
    ]
  });

  // G7 需要真实的压缩事件（分位行挂在压缩面板里，压缩 0 次时整段不渲染）。
  const compacted = sessions.find((entry) => entry.id === idOf(303));
  compacted?.records.push(
    make("assistant", idOf(303), ALPHA, at(1, 10, 6), {
      role: "assistant",
      content: [{ type: "text", text: "上下文压缩完成。" }]
    })
  );
  compacted?.records.push({
    type: "system",
    subtype: "compact_boundary",
    sessionId: idOf(303),
    cwd: ALPHA,
    gitBranch: "main",
    version: "2.1.0",
    timestamp: new Date(at(1, 10, 6) + 2_000).toISOString(),
    uuid: "roundgg-compact-1",
    parentUuid: null,
    isSidechain: false,
    compactMetadata: {
      trigger: "auto",
      preTokens: 180_000,
      postTokens: 24_000,
      cumulativeDroppedTokens: 156_000,
      durationMs: 35_000
    }
  });

  const files: Record<string, string> = {};
  for (const entry of sessions) {
    files[`${HOME}/.claude/projects/${projectDir(entry.cwd)}/${entry.id}.jsonl`] =
      roundGGJsonl(entry);
  }

  return {
    files,
    records: sessions.flatMap((entry) => entry.records),
    now,
    days: new Set(
      sessions.map((entry) => new Date(entry.records[0]?.timestamp as string).toDateString())
    ).size
  };
}

let roundGGCache: {
  files: Record<string, string>;
  records: RoundFFRecord[];
  now: number;
  days: number;
} | null = null;

function roundGGBuilt() {
  if (roundGGCache === null) roundGGCache = buildRoundGG();
  return roundGGCache;
}

/** Round GG 全量记录（时间戳为 ISO 字符串）——用例用它手算期望值。 */
export function roundGGRecords(): RoundFFRecord[] {
  return roundGGBuilt().records;
}

/** 夹具构建时的基准时刻；用例不得再直接读 `Date.now()`。 */
export function roundGGNow(): number {
  return roundGGBuilt().now;
}

/** 夹具覆盖的「有记录的自然日」数（G1 日志行数的下界）。 */
export function roundGGDays(): number {
  return roundGGBuilt().days;
}

/** Round GG 专用场景：只装本轮的 13 份会话，不叠默认八份。 */
export function roundGGScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  return {
    ...defaultScenario(overrides),
    files: roundGGBuilt().files,
    savePath: "/Users/e2e/Documents/export.md",
    ...overrides
  };
}

/* ====================================================================== *
 * Round HH 场景（第六批十功能的端到端夹具）
 *
 * 独立场景，不碰 SESSION_SEEDS（既有 8 张列表截图基线不能漂）。形状：
 *   - 两个项目、12 段会话；同一项目今早三段在 15 分钟内接续（H5 重启链）；
 *   - 今早那段有 4 次提问（间隔 2/33/35 分钟，H4 六档与中位间隔）；
 *   - 另有一段只有 1 次提问（H4 空态）；
 *   - 窗口内 11 次工具失败（H1 错误聚集 ≥10）、预算 max5 88k（H1 预算项）；
 *   - 最近四周各有一段带缓存读数的会话（H7 四周 sparkline）；
 *   - sonnet/opus 在当月与前两个月都有量（H6 跷跷板，配 90 天窗口）。
 * 时间一律相对 `Date.now()`；用例的期望值从 `roundHHRecords()` 现算。
 * ====================================================================== */
const ROUND_HH_SONNET = "claude-sonnet-4-5-20250929";
const ROUND_HH_OPUS = "claude-opus-4-1-20250805";

type RoundHHUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
};

type RoundHHRecord = Record<string, unknown>;
type RoundHHTool = { name: string; error?: string };

function roundHHJsonl(records: RoundHHRecord[]): string {
  const sorted = [...records].sort(
    (a, b) => Date.parse(String(a.timestamp)) - Date.parse(String(b.timestamp))
  );
  return sorted.map((record) => JSON.stringify(record)).join("\n") + "\n";
}

function buildRoundHH(): { files: Record<string, string>; records: RoundHHRecord[]; now: number } {
  const now = Date.now();
  const sessions: Array<{ cwd: string; id: string; records: RoundHHRecord[] }> = [];
  let seed = 0;

  const at = (daysAgo: number, hour: number, minute: number): number => {
    const day = new Date(now);
    day.setDate(day.getDate() - daysAgo);
    day.setHours(hour, minute, 0, 0);
    return day.getTime();
  };

  const make = (
    kind: "user" | "assistant",
    sessionId: string,
    cwd: string,
    timestamp: number,
    message: Record<string, unknown>
  ): RoundHHRecord => {
    seed += 1;
    return {
      type: kind,
      sessionId,
      cwd,
      gitBranch: "main",
      version: "2.1.0",
      timestamp: new Date(timestamp).toISOString(),
      uuid: `roundhh-${seed}`,
      parentUuid: null,
      isSidechain: false,
      message
    };
  };

  const usage = (
    input: number,
    output: number,
    cacheCreation: number,
    cacheRead: number
  ): RoundHHUsage => ({
    input_tokens: input,
    output_tokens: output,
    cache_creation_input_tokens: cacheCreation,
    cache_read_input_tokens: cacheRead
  });

  const session = (options: {
    id: string;
    cwd: string;
    start: number;
    model: string;
    prompt: string;
    /** 每次提问相对会话起点的分钟偏移；长度即提问次数。 */
    turns: number[];
    /** 每次提问后那条 assistant 的 usage；长度与 turns 对齐。 */
    perTurn: RoundHHUsage[];
    tools?: RoundHHTool[];
  }) => {
    const { id, cwd, start, model, prompt, turns, perTurn, tools = [] } = options;
    const records: RoundHHRecord[] = [];
    turns.forEach((minute, index) => {
      const userAt = start + minute * 60_000;
      records.push(
        make("user", id, cwd, userAt, {
          role: "user",
          content: `${prompt}${index === 0 ? "" : `（追问 ${index}）`}`
        })
      );
      records.push(
        make("assistant", id, cwd, userAt + 30_000, {
          id: `roundhh-msg-${id}-${index}`,
          role: "assistant",
          model,
          content: [{ type: "text", text: `回答 ${index}` }],
          usage: perTurn[index]
        })
      );
    });
    const lastAt = start + (turns[turns.length - 1] ?? 0) * 60_000;
    tools.forEach((tool, index) => {
      const toolId = `${id}-tool-${index}`;
      const useAt = lastAt + 120_000 + index * 30_000;
      records.push(
        make("assistant", id, cwd, useAt, {
          id: `roundhh-tool-${toolId}`,
          role: "assistant",
          model,
          content: [
            {
              type: "tool_use",
              id: toolId,
              name: tool.name,
              input:
                tool.name === "Bash"
                  ? { command: "npm test" }
                  : { file_path: `${cwd}/src/hh-${index}.ts` }
            }
          ]
        })
      );
      records.push(
        make("user", id, cwd, useAt + 8_000, {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: toolId,
              content: tool.error ?? "ok",
              is_error: tool.error !== undefined
            }
          ]
        })
      );
    });
    sessions.push({ cwd, id, records });
  };

  const ALPHA = "/repo/hh-alpha";
  const BETA = "/repo/hh-beta";
  const idOf = (value: number) => `88008800-0000-4000-8000-${String(value).padStart(12, "0")}`;

  // 今早的重启链：09:05 → 09:20 → 09:32（同目录、间隔 <24h）。
  session({
    id: idOf(1),
    cwd: ALPHA,
    start: at(0, 9, 5),
    model: ROUND_HH_SONNET,
    prompt: "早上第一段：把晨报候选过一遍",
    turns: [0, 2, 35, 70],
    perTurn: [
      usage(20_000, 5_000, 2_000, 8_000),
      usage(25_000, 6_000, 2_000, 10_000),
      usage(22_000, 5_000, 1_000, 7_000),
      usage(20_000, 4_000, 1_000, 5_000)
    ],
    tools: [{ name: "Read" }, { name: "Edit" }, { name: "Bash", error: "Error: exit code 1" }]
  });
  session({
    id: idOf(2),
    cwd: ALPHA,
    start: at(0, 9, 20),
    model: ROUND_HH_SONNET,
    prompt: "重来：晨报的排序再看一眼",
    turns: [0],
    perTurn: [usage(30_000, 8_000, 2_000, 20_000)],
    tools: [{ name: "Bash", error: "Error: exit code 1" }]
  });
  session({
    id: idOf(3),
    cwd: ALPHA,
    start: at(0, 9, 32),
    model: ROUND_HH_SONNET,
    prompt: "再重来：晨报排序与阈值",
    turns: [0],
    perTurn: [usage(15_000, 4_000, 1_000, 10_000)],
    tools: [{ name: "Bash", error: "Error: exit code 1" }]
  });
  // 下午的多错误会话：4 次 Bash 失败（凑满晨报的错误聚集线）。
  session({
    id: idOf(4),
    cwd: ALPHA,
    start: at(0, 14, 0),
    model: ROUND_HH_OPUS,
    prompt: "下午：把失败的流水线逐条复现",
    turns: [0, 10, 20],
    perTurn: [
      usage(60_000, 20_000, 5_000, 10_000),
      usage(55_000, 18_000, 4_000, 8_000),
      usage(40_000, 12_000, 3_000, 5_000)
    ],
    tools: [
      { name: "Bash", error: "Error: exit code 1" },
      { name: "Bash", error: "Error: exit code 1" },
      { name: "Bash", error: "Error: exit code 2" },
      { name: "Read", error: "ENOENT: no such file or directory" }
    ]
  });

  // 昨天：token 最多的会话（H3 按 token 排序应排第一）。
  session({
    id: idOf(5),
    cwd: BETA,
    start: at(1, 11, 0),
    model: ROUND_HH_OPUS,
    prompt: "昨天：beta 的回归清单",
    turns: [0, 60],
    perTurn: [usage(170_000, 50_000, 20_000, 40_000), usage(160_000, 45_000, 15_000, 30_000)],
    tools: [
      { name: "Bash", error: "Error: exit code 1" },
      { name: "Bash", error: "Error: exit code 1" },
      { name: "Grep", error: "Error: exit code 1" }
    ]
  });
  // 只有一次提问：H4 空态。
  session({
    id: idOf(6),
    cwd: BETA,
    start: at(2, 15, 30),
    model: ROUND_HH_SONNET,
    prompt: "只问一句：这个报错怎么读",
    turns: [0],
    perTurn: [usage(8_000, 2_000, 1_000, 4_000)]
  });

  // 最近四周：H7 的逐周缓存命中率（四周、其中三周有读数）。
  const weekly: Array<{ days: number; id: number; read: number; tokens: RoundHHUsage }> = [
    { days: 7, id: 7, read: 60_000, tokens: usage(30_000, 8_000, 10_000, 60_000) },
    { days: 14, id: 8, read: 80_000, tokens: usage(40_000, 10_000, 10_000, 80_000) },
    { days: 21, id: 9, read: 20_000, tokens: usage(50_000, 12_000, 8_000, 20_000) },
    { days: 28, id: 10, read: 40_000, tokens: usage(45_000, 10_000, 5_000, 40_000) }
  ];
  for (const week of weekly) {
    session({
      id: idOf(week.id),
      cwd: BETA,
      start: at(week.days, 10, 0),
      model: week.id % 2 === 0 ? ROUND_HH_OPUS : ROUND_HH_SONNET,
      prompt: `${week.days} 天前：周缓存体检`,
      turns: [0, 5],
      perTurn: [week.tokens, usage(1_000, 500, 0, 500)],
      tools: week.id === 7 ? [{ name: "Bash", error: "Error: exit code 1" }] : []
    });
  }

  // 前两个月：H6 跷跷板的两侧历史（90 天窗口下与当月形成逐月对照）。
  session({
    id: idOf(11),
    cwd: ALPHA,
    start: at(45, 11, 0),
    model: ROUND_HH_SONNET,
    prompt: "上上月：sonnet 的账",
    turns: [0],
    perTurn: [usage(200_000, 40_000, 5_000, 5_000)]
  });
  session({
    id: idOf(12),
    cwd: ALPHA,
    start: at(50, 11, 0),
    model: ROUND_HH_OPUS,
    prompt: "上上月：opus 的账",
    turns: [0],
    perTurn: [usage(240_000, 50_000, 5_000, 5_000)]
  });

  const files: Record<string, string> = {};
  for (const entry of sessions) {
    files[`${HOME}/.claude/projects/${projectDir(entry.cwd)}/${entry.id}.jsonl`] =
      roundHHJsonl(entry.records);
  }
  return { files, records: sessions.flatMap((entry) => entry.records), now };
}

let roundHHCache: {
  files: Record<string, string>;
  records: RoundHHRecord[];
  now: number;
} | null = null;

function roundHHBuilt() {
  if (roundHHCache === null) roundHHCache = buildRoundHH();
  return roundHHCache;
}

/** Round HH 全量记录（时间戳为 ISO 字符串）——用例用它现算期望值。 */
export function roundHHRecords(): RoundHHRecord[] {
  return roundHHBuilt().records;
}

/** 夹具构建时的基准时刻；用例不得再直接读 `Date.now()`。 */
export function roundHHNow(): number {
  return roundHHBuilt().now;
}

/** Round HH 专用场景：只装本轮的 12 份会话，不叠默认八份。 */
export function roundHHScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  return {
    ...defaultScenario(overrides),
    files: roundHHBuilt().files,
    savePath: "/Users/e2e/Documents/session-card.png",
    ...overrides
  };
}


/* ------------------------------------------------------------------------- *
 * Round II（第七批十功能）夹具：会话形状 / 工作日对照 / 多选对照 / 提问画像 /
 * 决策点 / 保存的搜索 / 首条消息预览。
 *
 * 独立场景，不进 SESSION_SEEDS——并进默认场景会让 8 张列表截图与多个
 * 「恰好 N」断言漂移（cost/roundCC/roundGG/roundHH 同款理由）。
 *
 * 时间锚点：上一周的周一到周日（全部落在过去、且一定同时覆盖工作日与周末）。
 * 不写死绝对日期：跨时区 CI（UTC 与 Asia/Shanghai）上「周几」必须相同，
 * 因此以本地周一为原点做偏移，e2e 的期望值再从记录现算（design §8 铁律）。
 * ------------------------------------------------------------------------- */

type RoundIIRecord = {
  type: "user" | "assistant";
  sessionId: string;
  cwd: string;
  gitBranch?: string;
  version?: string;
  timestamp: string;
  uuid: string;
  parentUuid: string | null;
  isSidechain?: boolean;
  message: Record<string, unknown>;
};

type RoundIITool = { name: string; input?: Record<string, unknown>; failed?: boolean };

type RoundIISessionSpec = {
  id: string;
  cwd: string;
  /** 上一周周几：0=周一 … 6=周日。 */
  day: number;
  hour: number;
  minute?: number;
  /** 首末记录差（ms）——时长五桶的分桶依据。 */
  durationMs: number;
  /** 每次 assistant 记录依次取的模型（可重复；只对带 usage 的记录计数）。 */
  models: string[];
  tools?: RoundIITool[];
  /** 用户消息：相对会话起点的毫秒偏移与文本。 */
  prompts: Array<{ atMs: number; text: string }>;
};

const ROUND_II_HOME = "/Users/e2e";

export function roundIIUserHome(): string {
  return ROUND_II_HOME;
}

function roundIISessions(): RoundIISessionSpec[] {
  const restartText = "不对，把输出改成 CSV";
  const escalateText =
    "我觉得这里还缺一段背景：这个统计口径到底覆盖哪些会话、跨压缩边界怎么算、" +
    "遇到只有一条记录的会话算不算数，这些都需要在读数下面写清楚，否则读的人会按自己的想法理解。";
  const redirectText = "帮我检查一下周末的账单";
  return [
    {
      id: "ii-1",
      cwd: "/repo/ii-alpha",
      day: 0,
      hour: 9,
      durationMs: 2 * 60_000,
      models: ["claude-opus-4-1"],
      tools: [{ name: "Read" }, { name: "Bash" }],
      prompts: [
        { atMs: 0, text: `看看 ${ROUND_II_HOME}/Documents/work/alpha/secret 里的构建日志` }
      ]
    },
    {
      id: "ii-2",
      cwd: "/repo/ii-alpha",
      day: 0,
      hour: 14,
      durationMs: 8 * 60_000,
      models: ["claude-opus-4-1"],
      tools: [{ name: "Read" }, { name: "Bash" }],
      prompts: [{ atMs: 0, text: "把昨天那份构建日志按错误类型分一下组" }]
    },
    {
      id: "ii-3",
      cwd: "/repo/ii-alpha",
      day: 1,
      hour: 10,
      durationMs: 30 * 60_000,
      models: ["claude-sonnet-4-5", "claude-opus-4-1"],
      tools: [{ name: "Read" }, { name: "Bash", failed: true }],
      prompts: [{ atMs: 0, text: "跑一下集成测试，失败的那条帮我定位到文件" }]
    },
    {
      id: "ii-4",
      cwd: "/repo/ii-beta",
      day: 2,
      hour: 10,
      durationMs: 2 * 60 * 60_000,
      models: ["claude-opus-4-1", "claude-sonnet-4-5", "claude-opus-4-1"],
      tools: [{ name: "Edit" }],
      prompts: [
        { atMs: 0, text: "把导出脚本改成按天切分" },
        { atMs: 20 * 60_000, text: restartText },
        { atMs: 40 * 60_000, text: escalateText },
        { atMs: 70 * 60_000, text: redirectText }
      ]
    },
    {
      id: "ii-5",
      cwd: "/repo/ii-beta",
      day: 3,
      hour: 11,
      durationMs: 5 * 60 * 60_000,
      models: ["claude-sonnet-4-5"],
      tools: [{ name: "Edit" }],
      prompts: [{ atMs: 0, text: "把周报的模板补上季度对比那一节" }]
    },
    {
      id: "ii-6",
      cwd: "/repo/ii-alpha",
      day: 5,
      hour: 11,
      durationMs: 15 * 60_000,
      models: ["claude-sonnet-4-5"],
      tools: [{ name: "Grep" }],
      prompts: [{ atMs: 0, text: "周末顺手找一下超时重试的配置在哪" }]
    },
    {
      id: "ii-7",
      cwd: "/repo/ii-beta",
      day: 6,
      hour: 15,
      durationMs: 45 * 60_000,
      models: ["claude-haiku-4-5"],
      tools: [{ name: "Bash" }],
      prompts: [{ atMs: 0, text: "把缓存命中率低的那几个模型列出来" }]
    },
    {
      id: "ii-8",
      cwd: "/repo/ii-beta",
      day: 4,
      hour: 10,
      durationMs: 60_000,
      models: ["claude-haiku-4-5"],
      prompts: [{ atMs: 0, text: "好的" }]
    },
    {
      id: "ii-9",
      cwd: "/repo/ii-alpha",
      day: 4,
      hour: 16,
      durationMs: 10 * 60_000,
      models: ["claude-sonnet-4-5"],
      tools: [{ name: "Read" }],
      prompts: [
        {
          atMs: 0,
          text: "这段统计逻辑帮我看看：\n```ts\nconst x = buckets.filter((b) => b.count > 0)\n```\n有没有漏掉空桶"
        }
      ]
    }
  ];
}

function roundIIBuilt(): {
  files: Record<string, string>;
  now: number;
  home: string;
  weekdayTokens: number;
  weekendTokens: number;
} {
  const now = Date.now();
  const monday = new Date(now);
  monday.setHours(0, 0, 0, 0);
  const weekday = (monday.getDay() + 6) % 7; // 周一=0
  monday.setDate(monday.getDate() - weekday - 7); // 上一周的周一

  const at = (day: number, hour: number, minute: number): number => {
    const value = new Date(monday);
    value.setDate(value.getDate() + day);
    value.setHours(hour, minute, 0, 0);
    return value.getTime();
  };

  const files: Record<string, string> = {};
  let seed = 0;

  const make = (
    kind: "user" | "assistant",
    sessionId: string,
    cwd: string,
    timestamp: number,
    message: Record<string, unknown>
  ): RoundIIRecord => {
    seed += 1;
    return {
      type: kind,
      sessionId,
      cwd,
      gitBranch: "main",
      version: "2.1.0",
      timestamp: new Date(timestamp).toISOString(),
      uuid: `roundii-${seed}`,
      parentUuid: null,
      isSidechain: false,
      message
    };
  };

  const usage = (index: number) => ({
    input_tokens: 1_000 + index * 400,
    output_tokens: 300 + index * 100,
    cache_creation_input_tokens: 200,
    cache_read_input_tokens: 5_000 + index * 1_000
  });

  for (const spec of roundIISessions()) {
    const directory = `${ROUND_II_HOME}/.claude/projects/${spec.cwd.replace(/\//g, "-")}`;
    const path = `${directory}/${spec.id}.jsonl`;
    const start = at(spec.day, spec.hour, spec.minute ?? 0);
    const end = start + spec.durationMs;
    const records: RoundIIRecord[] = [];
    let modelIndex = 0;
    const nextModel = () => spec.models[modelIndex++ % spec.models.length]!;
    const toolQueue = [...(spec.tools ?? [])];
    let toolSeq = 0;

    spec.prompts.forEach((prompt, promptIndex) => {
      const userAt = start + prompt.atMs;
      records.push(
        make("user", spec.id, spec.cwd, userAt, { role: "user", content: prompt.text })
      );
      const assistantAt = Math.min(userAt + 20_000, end);
      records.push(
        make("assistant", spec.id, spec.cwd, assistantAt, {
          id: `roundii-msg-${spec.id}-${promptIndex}`,
          role: "assistant",
          model: nextModel(),
          content: [{ type: "text", text: `回答 ${promptIndex}` }],
          usage: usage(promptIndex)
        })
      );
    });

    // 工具调用独立于提问次数排布：一个会话用到的工具集合必须完整，
    // 否则「配方」签名会被截成单工具（Read · 4 个会话），测不出重复组合。
    toolQueue.forEach((tool, index) => {
      toolSeq += 1;
      const toolAt = Math.min(start + 45_000 + index * 90_000, end - 15_000);
      const toolId = `${spec.id}-tool-${toolSeq}`;
      records.push(
        make("assistant", spec.id, spec.cwd, toolAt, {
          id: `roundii-tool-${spec.id}-${toolSeq}`,
          role: "assistant",
          model: nextModel(),
          content: [
            {
              type: "tool_use",
              id: toolId,
              name: tool.name,
              input: tool.input ?? { command: "echo ok" }
            }
          ]
        })
      );
      records.push(
        make("user", spec.id, spec.cwd, toolAt + 8_000, {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: toolId,
              content: tool.failed ? "Error: exit code 1" : "ok",
              is_error: tool.failed === true
            }
          ]
        })
      );
    });

    // 末尾补一条 assistant，把跨度精确拉到 durationMs（时长五桶的可复现锚点）。
    records.push(
      make("assistant", spec.id, spec.cwd, end, {
        id: `roundii-end-${spec.id}`,
        role: "assistant",
        model: spec.models[spec.models.length - 1]!,
        content: [{ type: "text", text: "收尾" }],
        usage: usage(0)
      })
    );

    files[path] = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
  }

  files[`${ROUND_II_HOME}/.claude/projects/-repo-ii-alpha/.keep`] = "";

  // I2 期望值在 Node 侧现算（与页面共享 runner 时区，「周几」的判定才不会
  // 随 CI 的 UTC 漂移——写死 119,500 在 UTC 下变 106,500 教训见 round-ii）。
  // 口径与页面一致：会话归属 = 首条 user 记录的本地日 getDay() ∈ {0,6} 为周末；
  // token = 每次 prompt 的 assistant usage(promptIndex) + 末尾收尾 assistant
  // 的 usage(0)（每个会话固定多一条收尾记录，漏掉它两侧都会少 6,500）。
  let weekdayTokens = 0;
  let weekendTokens = 0;
  for (const spec of roundIISessions()) {
    const start = at(spec.day, spec.hour, spec.minute ?? 0);
    const day = new Date(start).getDay();
    const perPrompt = (index: number) =>
      1_000 + index * 400 + 300 + index * 100 + 200 + 5_000 + index * 1_000;
    const perSession =
      spec.prompts.reduce((sum, _prompt, promptIndex) => sum + perPrompt(promptIndex), 0) +
      perPrompt(0);
    if (day === 0 || day === 6) weekendTokens += perSession;
    else weekdayTokens += perSession;
  }
  return { files, now, home: ROUND_II_HOME, weekdayTokens, weekendTokens };
}

let roundIICache: {
  files: Record<string, string>;
  now: number;
  home: string;
  weekdayTokens: number;
  weekendTokens: number;
} | null = null;

function roundIIBuiltCached() {
  if (roundIICache === null) roundIICache = roundIIBuilt();
  return roundIICache;
}

export function roundIINow(): number {
  return roundIIBuiltCached().now;
}

export function roundIIUserHomePath(): string {
  return roundIIBuiltCached().home;
}

/** I2 期望值：两侧 token 总和（本地日历口径，与页面共享 runner 时区）。 */
export function roundIIWeekdayTokens(): { weekday: number; weekend: number } {
  const cache = roundIIBuiltCached();
  return { weekday: cache.weekdayTokens, weekend: cache.weekendTokens };
}

/** 保存的搜索夹具：一条「错误排查」，用于验证卡片点击回填。 */
export function roundIISavedSearches(): string {
  return JSON.stringify([{ name: "错误排查", query: "错误:", addedAt: 1 }]);
}

export function roundIIScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  return {
    ...defaultScenario(overrides),
    files: roundIIBuiltCached().files,
    ...overrides
  };
}

/* ──────────────────────────────────────────────────────────────────────────
 * 「值得注意的变化」（Issue #383）场景
 *
 * 六条规则里让五条同时成立，得到确定的五行与三种变化单位：
 *   - 模型构成：当前段全是 Opus、对照段全是 Sonnet → 100 个百分点；
 *   - 压缩频率：8 个会话各 2 次压缩 vs 0 次 → +2 次/会话；
 *   - 日均用量：当前每活跃日 1,000 token、对照 400 → +150%；
 *   - 错误率：当前 16/128 次工具调用失败（12.5%）、对照 0/128 → +12.5 个百分点；
 *   - 会话长度：20 分钟 vs 10 分钟 → +100%。
 * 项目固定为同一个，避免第 2 条规则也命中（六条同时命中会挤掉一条）。
 *
 * 时间锚点取本地自然日：当前窗口 = 今天往前 30 天（`daysAgo` 0–7），对照
 * 窗口 = 紧邻的上一个 30 天（30–37）。写死日期过几天就会滑出窗口。
 * 用 `emptyScenario` 打底：默认场景的旧夹具会落进对照窗口，把确定的读数搅乱。
 * ────────────────────────────────────────────────────────────────────────── */

const INSIGHTS_OPUS = "claude-opus-4-1-20250805";
const INSIGHTS_SONNET = "claude-sonnet-4-5-20250929";

/** 一段会话的 JSONL：工具调用（可带失败）、可选压缩、末尾一条带 usage 的回答。 */
function insightsSessionJsonl(options: {
  sessionId: string;
  cwd: string;
  startedAt: number;
  spanMs: number;
  model: string;
  tokens: number;
  calls: number;
  errors: number;
  compactions: number;
}): string {
  const { sessionId, cwd, startedAt, spanMs, model, tokens, calls, errors, compactions } = options;
  const lines: string[] = [];
  let seq = 0;
  const base = (type: "user" | "assistant" | "system", at: number) => ({
    type,
    sessionId,
    cwd,
    timestamp: new Date(at).toISOString(),
    uuid: `${sessionId}-${seq++}`,
    parentUuid: null,
    isSidechain: false
  });

  lines.push(
    JSON.stringify({
      ...base("user", startedAt),
      message: { role: "user", content: `insights 夹具 ${sessionId}` }
    })
  );

  // 工具调用从第 1 分钟起、每 30 秒一次；前 `errors` 次带 is_error。
  for (let i = 0; i < calls; i += 1) {
    const at = startedAt + 60_000 + i * 30_000;
    const toolId = `${sessionId}-tool-${i}`;
    lines.push(
      JSON.stringify({
        ...base("assistant", at),
        message: {
          id: `${sessionId}-msg-${i}`,
          role: "assistant",
          model,
          content: [{ type: "tool_use", id: toolId, name: "Bash", input: { command: "ls" } }]
        }
      })
    );
    lines.push(
      JSON.stringify({
        ...base("user", at + 500),
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: toolId,
              content: i < errors ? "Error: boom" : "ok",
              ...(i < errors ? { is_error: true } : {})
            }
          ]
        }
      })
    );
  }

  for (let i = 0; i < compactions; i += 1) {
    const at = startedAt + 5 * 60_000 + i * 60_000;
    const boundaryUuid = `${sessionId}-compact-${i}`;
    lines.push(
      JSON.stringify({
        ...base("system", at),
        uuid: boundaryUuid,
        subtype: "compact_boundary",
        content: "Conversation compacted",
        level: "info",
        logicalParentUuid: null,
        compactMetadata: {
          trigger: "auto",
          preTokens: 100,
          postTokens: 50,
          cumulativeDroppedTokens: 50,
          durationMs: 1_000
        }
      })
    );
    lines.push(
      JSON.stringify({
        ...base("user", at),
        parentUuid: boundaryUuid,
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
        message: { role: "user", content: "压缩后的摘要" }
      })
    );
  }

  lines.push(
    JSON.stringify({
      ...base("assistant", startedAt + spanMs),
      message: {
        id: `${sessionId}-final`,
        role: "assistant",
        model,
        content: [{ type: "text", text: "done" }],
        usage: {
          input_tokens: tokens,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0
        }
      }
    })
  );

  return `${lines.join("\n")}\n`;
}

export function insightsScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const cwd = "/repo/insights";
  const projectDirName = projectDir(cwd);
  const files: Record<string, string> = {};

  // 本地日历：`daysAgo` 天前的 10:00；DST 边界用日历加减，不用毫秒除法。
  const at = (daysAgo: number): number => {
    const date = new Date();
    date.setDate(date.getDate() - daysAgo);
    date.setHours(10, 0, 0, 0);
    return date.getTime();
  };

  for (let day = 0; day < 8; day += 1) {
    const sessionId = `3d2a5442-9c65-4b28-9c30-bb3d1b38c0${String(day).padStart(2, "0")}`;
    files[`${HOME}/.claude/projects/${projectDirName}/${sessionId}.jsonl`] = insightsSessionJsonl({
      sessionId,
      cwd,
      startedAt: at(day),
      spanMs: 20 * 60_000,
      model: INSIGHTS_OPUS,
      tokens: 1_000,
      calls: 16,
      errors: 2,
      compactions: 2
    });
  }

  for (let day = 30; day < 38; day += 1) {
    const sessionId = `3d2a5442-9c65-4b28-9c30-bb3d1b38d0${String(day).padStart(2, "0")}`;
    files[`${HOME}/.claude/projects/${projectDirName}/${sessionId}.jsonl`] = insightsSessionJsonl({
      sessionId,
      cwd,
      startedAt: at(day),
      spanMs: 10 * 60_000,
      model: INSIGHTS_SONNET,
      tokens: 400,
      calls: 16,
      errors: 0,
      compactions: 0
    });
  }

  return {
    ...emptyScenario(),
    // 顶栏版本徽章读桩的 `updater`；不补会把 mock 版本印进归档截图。
    updater: { currentVersion: APP_VERSION, ...overrides.updater },
    files,
    ...overrides
  };
}

/* ──────────────────────────────────────────────────────────────────────────
 * 「工作流体检」（Issue #391）场景
 *
 * `checkupScenario()` 让三条规则越线、委派项触发 observe，数字全部固定可断言：
 *   - 上下文压力：22 个有 usage 的会话里 12 个峰值 700K（600K input + 100K
 *     cacheRead）≥ 170K → 54.5% > 50%，关注；
 *   - 错误集中：25 次工具调用、18 次失败里 16 次来自 Bash（88.9%），Bash
 *     失败率 16 / 20 = 80%，关注；
 *   - 缓存利用率：cacheRead 1.2M / 输入侧 9.3M = 12.9% < 15%，留意；
 *   - 压缩频次：22 个会话里 6 次压缩 = 0.27 次/会话 < 0.40，**刻意不触发**
 *     ——上限 4 条且 observe 最先被挤掉，它一旦越线，截图里就看不见委派项；
 *   - 委派使用：22 个有工具事实的会话、没有一个用过子 agent（0% < 5%）
 *     → observe，第二行是「说明」而不是「处方」，也没有跳转链接。
 * 正好四条（3 focus/notice + 1 observe），`dropped === 0`、`ineligible === 0`；
 * summary = 「5 项检查里 3 项值得看一眼」。时间锚点用本地自然日（`daysAgo`），
 * 不写死日期。
 *
 * 另外三个场景覆盖状态边界：
 *   - `checkupInsufficientScenario`：4 会话 / 12 次工具调用 / 1.2M token，
 *     五项全部低于样本下限 → 数据层 status 为 insufficient，但整卡不渲染；
 *   - `checkupQuietScenario`：8 个会话、上下文占比恰好 25%（严格不等号不
 *     越线）、其余项不触发 → 整卡不渲染；
 *   - `checkupObserveOnlyScenario`：20 个会话只触发委派（observe）→ 整卡
 *     不渲染（「没有处方的观察不该单独占首屏」）。
 * 与 insights 场景同一做法：用 `emptyScenario` 打底，默认八份旧夹具不进窗。
 * ────────────────────────────────────────────────────────────────────────── */

type CheckupTokens = {
  input: number;
  cacheRead?: number;
  cacheCreation?: number;
  output?: number;
};

type CheckupTool = { name: string; failed?: boolean };

/**
 * 一段体检会话：首条 user 定标题，一条带 usage 的 assistant，可选工具对与
 * 压缩边界。工具使用 / 结果按 30 秒一节排开，首行失败文案即错误聚类签名。
 */
function checkupSessionJsonl(options: {
  sessionId: string;
  cwd: string;
  startedAt: number;
  tokens: CheckupTokens;
  tools?: CheckupTool[];
  compactions?: number;
}): string {
  const { sessionId, cwd, startedAt, tokens } = options;
  const base = {
    sessionId,
    cwd,
    gitBranch: "main",
    version: "2.1.0"
  };
  const lines: string[] = [];
  let seq = 0;
  const uuid = (label: string) => `${sessionId}-${label}-${seq++}`;

  lines.push(
    JSON.stringify({
      ...base,
      type: "user",
      timestamp: new Date(startedAt).toISOString(),
      uuid: uuid("user"),
      parentUuid: null,
      isSidechain: false,
      message: { role: "user", content: `工作流体检夹具 ${sessionId}` }
    })
  );

  lines.push(
    JSON.stringify({
      ...base,
      type: "assistant",
      timestamp: new Date(startedAt + 60_000).toISOString(),
      uuid: uuid("usage"),
      parentUuid: null,
      isSidechain: false,
      message: {
        id: `${sessionId}-usage`,
        role: "assistant",
        model: "claude-sonnet-4-5-20250929",
        content: [{ type: "text", text: "工作流体检夹具回答" }],
        usage: {
          input_tokens: tokens.input,
          output_tokens: tokens.output ?? 1_000,
          cache_creation_input_tokens: tokens.cacheCreation ?? 0,
          cache_read_input_tokens: tokens.cacheRead ?? 0
        }
      }
    })
  );

  (options.tools ?? []).forEach((tool, index) => {
    const toolId = `${sessionId}-tool-${index}`;
    const at = startedAt + 120_000 + index * 30_000;
    lines.push(
      JSON.stringify({
        ...base,
        type: "assistant",
        timestamp: new Date(at).toISOString(),
        uuid: uuid("tool-use"),
        parentUuid: null,
        isSidechain: false,
        message: {
          id: `${toolId}-msg`,
          role: "assistant",
          model: "claude-sonnet-4-5-20250929",
          content: [
            {
              type: "tool_use",
              id: toolId,
              name: tool.name,
              input:
                tool.name === "Bash"
                  ? { command: "npm test" }
                  : { file_path: `${cwd}/src/checkup-${index}.ts` }
            }
          ]
        }
      })
    );
    lines.push(
      JSON.stringify({
        ...base,
        type: "user",
        timestamp: new Date(at + 5_000).toISOString(),
        uuid: uuid("tool-result"),
        parentUuid: null,
        isSidechain: false,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: toolId,
              content: tool.failed ? "Error: exit code 1" : "ok",
              ...(tool.failed ? { is_error: true } : {})
            }
          ]
        }
      })
    );
  });

  for (let index = 0; index < (options.compactions ?? 0); index += 1) {
    const at = startedAt + 5 * 60_000 + index * 60_000;
    const boundaryUuid = `${sessionId}-compact-${index}`;
    lines.push(
      JSON.stringify({
        ...base,
        type: "system",
        subtype: "compact_boundary",
        timestamp: new Date(at).toISOString(),
        uuid: boundaryUuid,
        parentUuid: null,
        isSidechain: false,
        content: "Conversation compacted",
        level: "info",
        logicalParentUuid: null,
        compactMetadata: {
          trigger: "auto",
          preTokens: 180_000,
          postTokens: 20_000,
          cumulativeDroppedTokens: 160_000,
          durationMs: 1_000
        }
      })
    );
    lines.push(
      JSON.stringify({
        ...base,
        type: "user",
        timestamp: new Date(at + 1_000).toISOString(),
        uuid: `${boundaryUuid}-summary`,
        parentUuid: boundaryUuid,
        isSidechain: false,
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
        message: { role: "user", content: "压缩后的摘要" }
      })
    );
  }

  return `${lines.join("\n")}\n`;
}

/** 本地自然日 `daysAgo` 的 `hour:minute`（不用毫秒除法，DST 也按日历走）。 */
function checkupAt(daysAgo: number, hour: number, minute: number): number {
  const date = new Date();
  date.setDate(date.getDate() - daysAgo);
  date.setHours(hour, minute, 0, 0);
  return date.getTime();
}

function checkupFiles(
  count: number,
  cwd: string,
  seed: (index: number) => {
    tokens: CheckupTokens;
    tools?: CheckupTool[];
    compactions?: number;
  }
): Record<string, string> {
  const files: Record<string, string> = {};
  for (let index = 0; index < count; index += 1) {
    const sessionId = `3d2a5442-9c65-4b28-9c30-bb3d1c39${String(index).padStart(4, "0")}`;
    files[`${HOME}/.claude/projects/${projectDir(cwd)}/${sessionId}.jsonl`] =
      checkupSessionJsonl({
        sessionId,
        cwd,
        startedAt: checkupAt(index, 10, 0),
        ...seed(index)
      });
  }
  return files;
}

/** 三条越线 + 一条 observe（详见上方长注释）：上下文 / 错误为关注，缓存为留意，委派为观察。 */
export function checkupScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const tools: CheckupTool[] = [
    ...Array.from({ length: 20 }, (_, index) => ({
      name: "Bash",
      failed: index < 16
    })),
    ...Array.from({ length: 5 }, (_, index) => ({
      name: "Read",
      failed: index < 2
    }))
  ];
  const files = checkupFiles(22, "/repo/checkup", (index) => ({
    // 前 12 个会话峰值 700K（≥ 170K 判定线）；其余 10 个只有 90K → 54.5%。
    tokens:
      index < 12
        ? { input: 600_000, cacheRead: 100_000, output: 5_000 }
        : { input: 90_000, output: 5_000 },
    // 25 次工具调用全部集中在第一个会话：18 次失败里 16 次来自 Bash。
    tools: index === 0 ? tools : undefined,
    // 6 次压缩 / 22 个会话 = 0.27，低于 0.40 判定线：上限 4 条且 observe 最先
    // 被挤掉，压缩项若也越线，委派项就进不了截图。
    compactions: index < 3 ? 2 : 0
  }));
  return {
    ...emptyScenario(),
    updater: { currentVersion: APP_VERSION, ...overrides.updater },
    files,
    ...overrides
  };
}

/** 样本不足：4 个会话 / 12 次工具调用 / 1.2M token，五项全部低于下限。 */
export function checkupInsufficientScenario(
  overrides: Partial<MockScenario> = {}
): MockScenario {
  const tools: CheckupTool[] = [
    { name: "Read" },
    { name: "Read" },
    { name: "Grep" }
  ];
  const files = checkupFiles(4, "/repo/checkup-thin", () => ({
    tokens: { input: 250_000, cacheRead: 50_000, output: 0 },
    tools
  }));
  return {
    ...emptyScenario(),
    updater: { currentVersion: APP_VERSION, ...overrides.updater },
    files,
    ...overrides
  };
}

/** 全部健康：8 个会话，上下文占比恰好 25%（严格不等号下不触发）。 */
export function checkupQuietScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const files = checkupFiles(8, "/repo/checkup-quiet", (index) => ({
    tokens:
      index < 2
        ? { input: 100_000, cacheRead: 80_000, output: 5_000 }
        : { input: 50_000, output: 5_000 }
  }));
  return {
    ...emptyScenario(),
    updater: { currentVersion: APP_VERSION, ...overrides.updater },
    files,
    ...overrides
  };
}

/** 只触发委派（observe）：20 个会话、零用量、零工具、零压缩。 */
export function checkupObserveOnlyScenario(
  overrides: Partial<MockScenario> = {}
): MockScenario {
  const files = checkupFiles(20, "/repo/checkup-observe", () => ({
    tokens: { input: 0, output: 0 }
  }));
  return {
    ...emptyScenario(),
    updater: { currentVersion: APP_VERSION, ...overrides.updater },
    files,
    ...overrides
  };
}

// ── 项目接续（Issue #397）─────────────────────────────────────────────────

type HandoffRecord = {
  type: "user" | "assistant";
  sessionId: string;
  cwd: string;
  gitBranch: string;
  version: string;
  timestamp: string;
  uuid: string;
  parentUuid: null;
  isSidechain: false;
  message: Record<string, unknown>;
};

type HandoffSeed = {
  cwd: string;
  id: string;
  content: string;
  start: number;
};

/**
 * 项目接续夹具：一个项目 13 次会话（8 次早期填充 + 5 次主序列），外加一个
 * 只有 1 次会话的项目。
 *
 * 主序列按「今天」锚定，覆盖规格要求的四种间隔与四种动作：
 * - 同日 2 小时（`同日 · 2 小时后`）、次日 22 小时（`次日 · 22 小时后`）、
 *   3 天后、2 天后；
 * - 最后一次在 2 分钟内 →「进行中」；
 * - 第二次会话的开头与第一次的结尾**逐字相同** → 回声命中；后面几对刻意
 *   不重合 → 未命中。
 *
 * 8 次早期会话让总数为 13：默认画 12 个、隐藏 1 个，「显示全部」才在 e2e
 * 里有的可点。填充会话都落在主序列之前，主序列的间隔文案不受影响。
 * 只装本场景自己的文件——默认八份的时间戳在 90 天窗内，会把项目数带偏。
 */
function buildHandoff(): {
  files: Record<string, string>;
  starts: number[];
  gaps: number[];
  now: number;
} {
  const now = Date.now();

  /** 本地日历：`daysAgo` 天前的 `hour:minute:second`（跨 DST 也按日历走）。 */
  const at = (daysAgo: number, hour: number, minute: number, second = 0): number => {
    const day = new Date(now);
    day.setDate(day.getDate() - daysAgo);
    day.setHours(hour, minute, second, 0);
    return day.getTime();
  };

  let seq = 0;
  const idOf = (slug: string) =>
    `4a4df00d-0000-4000-8000-${slug.replace(/[^a-z0-9]/gi, "").padEnd(12, "0").slice(0, 12)}`;

  const make = (
    kind: "user" | "assistant",
    sessionId: string,
    cwd: string,
    timestamp: number,
    message: Record<string, unknown>
  ): HandoffRecord => {
    seq += 1;
    return {
      type: kind,
      sessionId,
      cwd,
      gitBranch: "main",
      version: "2.1.0",
      timestamp: new Date(timestamp).toISOString(),
      uuid: `handoff-${seq}`,
      parentUuid: null,
      isSidechain: false,
      message
    };
  };

  const user = (sessionId: string, cwd: string, timestamp: number, text: string) =>
    make("user", sessionId, cwd, timestamp, { role: "user", content: text });

  const toolUse = (
    sessionId: string,
    cwd: string,
    timestamp: number,
    toolId: string,
    name: string,
    input: Record<string, unknown>
  ) =>
    make("assistant", sessionId, cwd, timestamp, {
      role: "assistant",
      model: "claude-sonnet-4-5-20250929",
      content: [{ type: "tool_use", id: toolId, name, input }],
      // 项目记忆与用量读数需要真实的 token 计数，否则卡里会显示 0。
      usage: {
        input_tokens: 12_000,
        output_tokens: 800,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 30_000
      }
    });

  const seeds: HandoffSeed[] = [];
  const add = (
    slug: string,
    cwd: string,
    start: number,
    records: HandoffRecord[]
  ): void => {
    const sorted = [...records].sort(
      (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
    );
    seeds.push({
      cwd,
      id: idOf(slug),
      start,
      content: sorted.map((record) => JSON.stringify(record)).join("\n") + "\n"
    });
  };

  const CWD = "/repo/handoff";
  const SOLO = "/repo/solo";

  // 8 次更早的填充：只为了让「显示全部」在 e2e 里有可展开的内容。
  // 每次话题各不相同——同一句式会让相邻两次的开头/结尾重合，凭空造出回声。
  const fillerTopics = [
    "搭建测试仓库的初始目录",
    "整理依赖升级清单",
    "排查网络超时问题",
    "调整构建脚本缓存",
    "补充发布说明草稿",
    "清理旧的迁移文件",
    "检查权限配置表",
    "设计导出格式方案"
  ];
  for (let index = 0; index < 8; index += 1) {
    const start = at(8, 8, index * 5);
    const fillerId = idOf(`handoff-fill-${index}`);
    add(`handoff-fill-${index}`, CWD, start, [
      user(fillerId, CWD, start, fillerTopics[index] ?? `填充会话 ${index}`)
    ]);
  }

  // S1 → S2：同日 2 小时。S1 的结尾与 S2 的开头逐字相同 → 回声命中。
  const echoText = "导出按钮的禁用态修好之后，把测试补上";
  const s1Start = at(6, 10, 0);
  const s1Id = idOf("handoff-s1");
  add("handoff-s1", CWD, s1Start, [
    user(s1Id, CWD, s1Start, "先看导出按钮的禁用态"),
    user(s1Id, CWD, at(6, 10, 20), echoText),
    toolUse(s1Id, CWD, at(6, 10, 30), `${s1Id}-edit`, "Edit", {
      file_path: "/repo/handoff/src/export-button.tsx"
    })
  ]);

  // S2：开头复用 echoText → 100%；结尾话题不同，S3 因此未命中。
  const s2Start = at(6, 12, 0);
  const s2Id = idOf("handoff-s2");
  add("handoff-s2", CWD, s2Start, [
    user(s2Id, CWD, s2Start, echoText),
    user(s2Id, CWD, at(6, 12, 20), "测试补完了，截图基线也更新了"),
    toolUse(s2Id, CWD, at(6, 12, 30), `${s2Id}-bash`, "Bash", { command: "npm test" })
  ]);

  // S3：次日 22 小时；开头与 S2 的结尾共享几个话题词，但远低于 55%
  //（约 20%，e2e 用「低于阈值」断言未命中）；最后动作是「读 README.md」。
  const s3Start = at(5, 10, 0);
  const s3Id = idOf("handoff-s3");
  add("handoff-s3", CWD, s3Start, [
    user(s3Id, CWD, s3Start, "测试和截图都补完了，现在换个话题"),
    user(s3Id, CWD, at(5, 10, 10), "侧栏折叠做完了"),
    toolUse(s3Id, CWD, at(5, 10, 15), `${s3Id}-read`, "Read", {
      file_path: "/repo/handoff/README.md"
    })
  ]);

  // S4：距 S3 3 天；没有任何工具调用 → 节点动作位写「无工具调用」。
  const s4Start = at(2, 10, 0);
  const s4Id = idOf("handoff-s4");
  add("handoff-s4", CWD, s4Start, [
    user(s4Id, CWD, s4Start, "整理一下文档目录"),
    user(s4Id, CWD, at(2, 10, 10), "文档目录理好了")
  ]);

  // S5：今天、最后一条记录在 10 秒前 → 进行中；距 S4 为「2 天后」。
  const s5Start = now - 40_000;
  const s5Id = idOf("handoff-s5");
  add("handoff-s5", CWD, s5Start, [
    user(s5Id, CWD, s5Start, "最后跑一遍构建"),
    toolUse(s5Id, CWD, now - 10_000, `${s5Id}-bash`, "Bash", { command: "npm run build" })
  ]);

  // 另一个项目只有 1 次会话：7 天窗口下它走单会话态。
  const soloStart = at(4, 10, 0);
  const soloId = idOf("solo-only");
  add("solo-only", SOLO, soloStart, [
    user(soloId, SOLO, soloStart, "只跑一次的会话"),
    toolUse(soloId, SOLO, at(4, 10, 5), `${soloId}-bash`, "Bash", { command: "ls" })
  ]);

  const handoffStarts = seeds
    .filter((seed) => seed.cwd === CWD)
    .map((seed) => seed.start)
    .sort((a, b) => a - b);
  const gaps = handoffStarts.slice(1).map((start, index) => start - handoffStarts[index]);

  return { files: sessionsToFiles(seeds), starts: handoffStarts, gaps, now };
}

let handoffCache: ReturnType<typeof buildHandoff> | null = null;

function handoffBuilt(): ReturnType<typeof buildHandoff> {
  if (handoffCache === null) handoffCache = buildHandoff();
  return handoffCache;
}

/** 项目接续场景里 handoff 项目的会话开始时刻（升序）——e2e 手算间隔用。 */
export function handoffSessionStarts(): number[] {
  return handoffBuilt().starts;
}

/** 相邻会话的 `startTs` 差（升序），与 `data-handoff-gap` 一一对应。 */
export function handoffGaps(): number[] {
  return handoffBuilt().gaps;
}

/**
 * 项目接续专用场景：只装本场景的文件，不叠默认八份。
 * 默认夹具的时间戳在 90 天窗内，会把切换条的项目数带偏。
 */
export function handoffScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  return {
    ...defaultScenario(overrides),
    files: handoffBuilt().files
  };
}

/**
 * 搜索 2.0（#408）分布带夹具：3 个项目、命中跨 6 个本地自然日、总命中 71 条
 * （> 50 才能验「状态用 total 而不是被截断的结果数」），五类来源里包含一条
 * 错误命中供三者交集断言。时间戳一律放在本地正午——日界抖动会让「近 7 天」
 * 的柱数偶发变 6 或 8。
 *
 * 命中分布：alpha 今天 60、-1 两条、-3 一条 + 一条报错、-40 一条；beta -10 三条、
 * -200 两条；gamma -200 一条。近 7 天 64、近 30 天 67、近 90 天 68、全部 71。
 */
export const SEARCH_DIST_QUERY = "distneedle";

export function searchDistributionScenario(
  overrides: Partial<MockScenario> = {}
): MockScenario {
  const base = defaultScenario(overrides);
  const atDay = (offsetDays: number, second = 0): string => {
    const date = new Date();
    date.setDate(date.getDate() + offsetDays);
    date.setHours(12, 0, second, 0);
    return date.toISOString();
  };
  const message = (id: string, text: string, at: string): string =>
    JSON.stringify({
      type: "user",
      uuid: id,
      timestamp: at,
      message: { role: "user", content: text }
    });
  const errorPair = (id: string, text: string, at: string): string[] => [
    JSON.stringify({
      type: "assistant",
      uuid: `${id}-use`,
      timestamp: at,
      message: {
        role: "assistant",
        content: [
          { type: "tool_use", id: `tool-${id}`, name: "Bash", input: { command: "false" } }
        ]
      }
    }),
    JSON.stringify({
      type: "user",
      uuid: `${id}-res`,
      timestamp: at,
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: `tool-${id}`, is_error: true, content: text }
        ]
      }
    })
  ];

  const alpha = [
    ...Array.from({ length: 60 }, (_, index) =>
      message(`alpha-today-${index}`, `${SEARCH_DIST_QUERY} alpha 今天 ${index}`, atDay(0, index))
    ),
    message("alpha-yesterday-a", `${SEARCH_DIST_QUERY} alpha 昨天`, atDay(-1)),
    message("alpha-yesterday-b", `${SEARCH_DIST_QUERY} alpha 昨天第二条`, atDay(-1, 1)),
    message("alpha-three", `${SEARCH_DIST_QUERY} alpha 三天前`, atDay(-3)),
    ...errorPair("alpha-error", `${SEARCH_DIST_QUERY} alpha 命令失败`, atDay(-3, 2)),
    message("alpha-forty", `${SEARCH_DIST_QUERY} alpha 四十天前`, atDay(-40))
  ];
  const beta = [
    message("beta-ten-a", `${SEARCH_DIST_QUERY} beta 十天前`, atDay(-10)),
    message("beta-ten-b", `${SEARCH_DIST_QUERY} beta 十天前第二条`, atDay(-10, 1)),
    message("beta-ten-c", `${SEARCH_DIST_QUERY} beta 十天前第三条`, atDay(-10, 2)),
    message("beta-old-a", `${SEARCH_DIST_QUERY} beta 很久以前`, atDay(-200)),
    message("beta-old-b", `${SEARCH_DIST_QUERY} beta 很久以前第二条`, atDay(-200, 1))
  ];
  const gamma = [
    message("gamma-old", `${SEARCH_DIST_QUERY} gamma 很久以前`, atDay(-200))
  ];
  const lines = (rows: string[]) => `${rows.join("\n")}\n`;

  return {
    ...base,
    files: sessionsToFiles([
      { cwd: "/repo/sdist-alpha", id: "3d2a5442-9c65-4b28-9c30-cc3d1a1b1a11", content: lines(alpha) },
      { cwd: "/repo/sdist-beta", id: "3d2a5442-9c65-4b28-9c30-cc3d1a1b2a22", content: lines(beta) },
      { cwd: "/repo/sdist-gamma", id: "3d2a5442-9c65-4b28-9c30-cc3d1a1b3a33", content: lines(gamma) }
    ])
  };
}

/* ---- 分支与 PR 成本归因（Issue #415） ---------------------------------- */

const BRANCH_CWD = "/repo/branches";
const BRANCH_PRICED_MODEL = "claude-sonnet-4-5-20250929";
const BRANCH_UNPRICED_MODEL = "claude-unknown-model-9";

/** 分支卡 e2e 的固定读数（真实夹具、真实排版，用例只对这里取 expected）。 */
export const BRANCH_SCENARIO = {
  projectKey: "-repo-branches",
  projectName: "branches",
  names: {
    alpha: "feat/example-checkout",
    beta: "feat/example-timeout",
    long: "feat/example-internal-billing-migration",
    delta: "fix/example-cache",
    gamma: "chore/example-docs"
  },
  totalCostUsd: 27,
  namedBranches: 5,
  /** 含特殊行的成本，按表内顺序。 */
  rowCosts: [9, 6, 3, 3, 0, 3, 3],
  /** 每行的涉及会话数（不可跨行相加）。 */
  rowSessions: [2, 2, 1, 1, 1, 1, 1],
  prCoverage: "55%",
  prNumbers: [397, 401, 402] as const,
  /** PR URL 只存在于日志里，任何界面/导出物都不该出现。 */
  prUrlMarker: "https://github.com/example/repo/pull/"
} as const;

let branchSeq = 0;

function branchId(slug: string): string {
  return `4a4df00d-4150-4000-8000-${slug.replace(/[^a-z0-9]/gi, "").padEnd(12, "0").slice(0, 12)}`;
}

function branchAssistantLine(
  sessionId: string,
  cwd: string,
  timestamp: number,
  options: { gitBranch?: string; model?: string } = {}
): string {
  branchSeq += 1;
  const record: Record<string, unknown> = {
    type: "assistant",
    sessionId,
    cwd,
    version: "2.1.0",
    timestamp: new Date(timestamp).toISOString(),
    uuid: `branch-a-${branchSeq}`,
    parentUuid: null,
    isSidechain: false,
    message: {
      id: `msg-branch-${branchSeq}`,
      role: "assistant",
      model: options.model ?? BRANCH_PRICED_MODEL,
      content: [{ type: "text", text: "ok" }],
      usage: {
        input_tokens: 1_000_000,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0
      }
    }
  };
  if (options.gitBranch !== undefined) record.gitBranch = options.gitBranch;
  return JSON.stringify(record);
}

/** 没有 usage 的记录：用来触发「没有可计算成本」的空态。 */
function branchUserLine(
  sessionId: string,
  cwd: string,
  timestamp: number,
  gitBranch: string | undefined,
  text: string
): string {
  branchSeq += 1;
  const record: Record<string, unknown> = {
    type: "user",
    sessionId,
    cwd,
    version: "2.1.0",
    timestamp: new Date(timestamp).toISOString(),
    uuid: `branch-u-${branchSeq}`,
    parentUuid: null,
    isSidechain: false,
    message: { role: "user", content: text }
  };
  if (gitBranch !== undefined) record.gitBranch = gitBranch;
  return JSON.stringify(record);
}

function branchPrLinkLine(
  sessionId: string,
  cwd: string,
  timestamp: number,
  number: number,
  repository = "example/repo"
): string {
  branchSeq += 1;
  return JSON.stringify({
    type: "pr-link",
    sessionId,
    cwd,
    version: "2.1.0",
    timestamp: new Date(timestamp).toISOString(),
    uuid: `branch-pr-${branchSeq}`,
    prNumber: number,
    prRepository: repository,
    prUrl: `${BRANCH_SCENARIO.prUrlMarker}${number}`
  });
}

type BranchSeed = { slug: string; cwd: string; at: number; lines: string[] };

function branchScenarioFiles(seeds: BranchSeed[]): Record<string, string> {
  return sessionsToFiles(
    seeds.map((seed) => ({
      cwd: seed.cwd,
      id: branchId(seed.slug),
      content: `${seed.lines.join("\n")}\n`
    }))
  );
}

/**
 * 分支与 PR 场景：一个项目、5 个命名分支（一个 >32 字符的长名、一个无 PR、
 * 一个 2 PR）+ detached HEAD + 未标分支。
 *
 * 会话与成本的对应（1M input on sonnet = $3.00）：
 * - S1 跨 alpha / beta，带 PR 397；S4 在 alpha，带 PR 401 → PR 跨分支；
 * - S3 在长名分支，带 PR 401 与 402 → 一个会话多个 PR，成本均分；
 * - delta 没有 PR；gamma 只有一条未定价模型记录（成本 0、token 1M）；
 * - HEAD 与没有 gitBranch 的记录各成一行。
 *
 * 合计 $27：alpha 9、beta 6、长名 3、delta 3、gamma 0、HEAD 3、未标 3；
 * 有 PR 会话成本 15 → 表头 `PR 关联 55%`。
 */
function buildBranchScenario(): MockScenario {
  const now = Date.now();
  const at = (daysAgo: number, hour: number, minute = 0): number => {
    const day = new Date(now);
    day.setDate(day.getDate() - daysAgo);
    day.setHours(hour, minute, 0, 0);
    return day.getTime();
  };
  const { names } = BRANCH_SCENARIO;

  const s1 = branchId("branch-s1");
  const s2 = branchId("branch-s2");
  const s3 = branchId("branch-s3");
  const s4 = branchId("branch-s4");
  const s5 = branchId("branch-s5");
  const s7 = branchId("branch-head");
  const s8 = branchId("branch-unlabeled");
  const s9 = branchId("branch-gamma");

  const seeds: BranchSeed[] = [
    {
      slug: "branch-s1",
      cwd: BRANCH_CWD,
      at: at(5, 10),
      lines: [
        // 一条记录带 refs/heads/ 前缀，验证显示层只剥前缀、不丢分支。
        branchAssistantLine(s1, BRANCH_CWD, at(5, 10), {
          gitBranch: `refs/heads/${names.alpha}`
        }),
        branchAssistantLine(s1, BRANCH_CWD, at(5, 10, 1), {
          gitBranch: names.beta
        }),
        branchAssistantLine(s1, BRANCH_CWD, at(5, 10, 2), {
          gitBranch: names.alpha
        }),
        branchPrLinkLine(s1, BRANCH_CWD, at(5, 10, 3), 397)
      ]
    },
    {
      slug: "branch-s4",
      cwd: BRANCH_CWD,
      at: at(4, 10),
      lines: [
        branchAssistantLine(s4, BRANCH_CWD, at(4, 10), {
          gitBranch: names.alpha
        }),
        branchPrLinkLine(s4, BRANCH_CWD, at(4, 10, 1), 401)
      ]
    },
    {
      slug: "branch-s2",
      cwd: BRANCH_CWD,
      at: at(3, 9),
      lines: [
        branchAssistantLine(s2, BRANCH_CWD, at(3, 9), {
          gitBranch: names.beta
        })
      ]
    },
    {
      slug: "branch-s3",
      cwd: BRANCH_CWD,
      at: at(3, 11),
      lines: [
        branchAssistantLine(s3, BRANCH_CWD, at(3, 11), {
          gitBranch: names.long
        }),
        branchPrLinkLine(s3, BRANCH_CWD, at(3, 11, 1), 401),
        branchPrLinkLine(s3, BRANCH_CWD, at(3, 11, 2), 402)
      ]
    },
    {
      slug: "branch-s5",
      cwd: BRANCH_CWD,
      at: at(2, 10),
      lines: [
        branchAssistantLine(s5, BRANCH_CWD, at(2, 10), {
          gitBranch: names.delta
        })
      ]
    },
    {
      slug: "branch-head",
      cwd: BRANCH_CWD,
      at: at(2, 11),
      lines: [
        branchAssistantLine(s7, BRANCH_CWD, at(2, 11), { gitBranch: "HEAD" })
      ]
    },
    {
      slug: "branch-unlabeled",
      cwd: BRANCH_CWD,
      at: at(1, 10),
      lines: [branchAssistantLine(s8, BRANCH_CWD, at(1, 10))]
    },
    {
      slug: "branch-gamma",
      cwd: BRANCH_CWD,
      at: at(1, 11),
      lines: [
        branchAssistantLine(s9, BRANCH_CWD, at(1, 11), {
          gitBranch: names.gamma,
          model: BRANCH_UNPRICED_MODEL
        })
      ]
    }
  ];

  return {
    ...defaultScenario(),
    files: branchScenarioFiles(seeds)
  };
}

let branchCache: MockScenario | null = null;

/** 主分支场景（只装本场景自己的文件，避免默认夹具把项目数带偏）。 */
export function branchScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  if (branchCache === null) branchCache = buildBranchScenario();
  return { ...branchCache, ...overrides };
}

/** 没有命名分支：HEAD 与未标分支各一行，带一个 PR（覆盖率不是 0）。 */
export function branchNoBranchScenario(
  overrides: Partial<MockScenario> = {}
): MockScenario {
  const now = Date.now();
  const sessionId = branchId("branch-nobranch");
  return {
    ...defaultScenario(),
    files: branchScenarioFiles([
      {
        slug: "branch-nobranch",
        cwd: BRANCH_CWD,
        at: now - 3_600_000,
        lines: [
          branchAssistantLine(sessionId, BRANCH_CWD, now - 3_600_000, {
            gitBranch: "HEAD"
          }),
          branchAssistantLine(sessionId, BRANCH_CWD, now - 3_600_000 + 1_000),
          branchPrLinkLine(sessionId, BRANCH_CWD, now - 3_600_000 + 2_000, 500)
        ]
      }
    ]),
    ...overrides
  };
}

/** 有分支、没有任何 pr-link：每行写「无 PR」，表头 0%。 */
export function branchNoPrScenario(
  overrides: Partial<MockScenario> = {}
): MockScenario {
  const now = Date.now();
  const sessionId = branchId("branch-nopr");
  const { names } = BRANCH_SCENARIO;
  return {
    ...defaultScenario(),
    files: branchScenarioFiles([
      {
        slug: "branch-nopr",
        cwd: BRANCH_CWD,
        at: now - 2 * 3_600_000,
        lines: [
          branchAssistantLine(sessionId, BRANCH_CWD, now - 2 * 3_600_000, {
            gitBranch: names.alpha
          }),
          branchAssistantLine(sessionId, BRANCH_CWD, now - 2 * 3_600_000 + 1_000, {
            gitBranch: names.beta
          })
        ]
      }
    ]),
    ...overrides
  };
}

/** 既无命名分支也无 PR。 */
export function branchNeitherScenario(
  overrides: Partial<MockScenario> = {}
): MockScenario {
  const now = Date.now();
  const sessionId = branchId("branch-neither");
  return {
    ...defaultScenario(),
    files: branchScenarioFiles([
      {
        slug: "branch-neither",
        cwd: BRANCH_CWD,
        at: now - 3_600_000,
        lines: [
          branchAssistantLine(sessionId, BRANCH_CWD, now - 3_600_000, {
            gitBranch: "HEAD"
          }),
          branchAssistantLine(sessionId, BRANCH_CWD, now - 3_600_000 + 1_000)
        ]
      }
    ]),
    ...overrides
  };
}

/** 有记录、没有 usage：整卡走「成本不可计算」空态，不排 $0.00 的榜。 */
export function branchNoCostScenario(
  overrides: Partial<MockScenario> = {}
): MockScenario {
  const now = Date.now();
  const sessionId = branchId("branch-nocost");
  const { names } = BRANCH_SCENARIO;
  return {
    ...defaultScenario(),
    files: branchScenarioFiles([
      {
        slug: "branch-nocost",
        cwd: BRANCH_CWD,
        at: now - 3_600_000,
        lines: [
          branchUserLine(sessionId, BRANCH_CWD, now - 3_600_000, names.alpha, "先看这个分支"),
          branchUserLine(sessionId, BRANCH_CWD, now - 3_600_000 + 1_000, names.beta, "再看另一个")
        ]
      }
    ]),
    ...overrides
  };
}

/* ===================== 请求固定开销（Issue #420） ===================== */

const SETUP_TAX_CWD = "/repo/setup-tax";
const SETUP_TAX_SHAPE_SENTINEL = "SETUP-TAX-SHAPE-TEXT-SENTINEL";
const SETUP_TAX_HASHES = ["shape-major", "shape-minor", "shape-unused"] as const;

const setupTaxTool = (
  name: string,
  description: string,
  properties: Record<string, unknown> = {}
) => ({
  name,
  description,
  input_schema: { type: "object", properties, additionalProperties: false }
});

/** 短、无标题、无注入标记：分类为 `base`。 */
const SETUP_TAX_SYSTEM_BASE =
  "You are Claude Code, Anthropic's official CLI for Claude. Answer concisely.";

/** 同时含 Markdown 标题与 `<system-reminder>`：分类为 `mixed`，不硬拆。 */
const SETUP_TAX_SYSTEM_MIXED = [
  "# CLAUDE.md",
  "",
  `Fixture-only project instructions. ${SETUP_TAX_SHAPE_SENTINEL}.`,
  "",
  "<system-reminder>",
  "This reminder is part of the fixture and must never reach the DOM.",
  "</system-reminder>",
  "",
  "Run the checks before opening a pull request."
].join("\n");

/**
 * 主导形状的工具集：一台全零 MCP server（pencil）、一台部分在用的
 * MCP server（context7）、以及若干个 0 调用的内置工具。
 */
const SETUP_TAX_TOOLS = [
  setupTaxTool("Bash", "Runs a shell command in the project root.", {
    command: { type: "string" }
  }),
  setupTaxTool("Read", "Reads a file from disk.", { path: { type: "string" } }),
  setupTaxTool("Monitor", "Watches a long-running process and reports its output.", {
    command: { type: "string" }
  }),
  setupTaxTool("WebFetch", "Fetches a URL and converts it to markdown.", {
    url: { type: "string" }
  }),
  setupTaxTool("WebSearch", "Searches the web.", { query: { type: "string" } }),
  setupTaxTool("ListMcpResourcesTool", "Lists resources exposed by MCP servers."),
  setupTaxTool(
    "mcp__pencil__get_editor_state",
    "Returns the active editor, selection, and design schema. ".repeat(10),
    { include_schema: { type: "boolean" } }
  ),
  setupTaxTool(
    "mcp__pencil__batch_design",
    "Applies a batch of design operations to the current document. ".repeat(10),
    { input: { type: "string" } }
  ),
  setupTaxTool(
    "mcp__context7__resolve-library-id",
    "Resolves a package name to a Context7 library id. ".repeat(4),
    { libraryName: { type: "string" } }
  ),
  setupTaxTool(
    "mcp__context7__query-docs",
    "Queries documentation for a resolved library id. ".repeat(4),
    { libraryId: { type: "string" }, query: { type: "string" } }
  )
];

const SETUP_TAX_MAJOR_SHAPE = {
  system: [
    { type: "text", text: SETUP_TAX_SYSTEM_BASE },
    { type: "text", text: SETUP_TAX_SYSTEM_MIXED }
  ],
  tools: SETUP_TAX_TOOLS
};

const SETUP_TAX_MINOR_SHAPE = {
  system: [{ type: "text", text: SETUP_TAX_SYSTEM_BASE }],
  tools: SETUP_TAX_TOOLS.filter((tool) => ["Bash", "Read", "Monitor"].includes(tool.name))
};

const SETUP_TAX_UNUSED_SHAPE = {
  system: [{ type: "text", text: SETUP_TAX_SYSTEM_BASE }],
  tools: [setupTaxTool("Agent", "Launches a subagent.")]
};

const setupTaxMajorMeasure = measureRequestShape({
  shapeHash: SETUP_TAX_HASHES[0],
  shape: SETUP_TAX_MAJOR_SHAPE
});
if (!setupTaxMajorMeasure) {
  throw new Error("请求固定开销夹具的主导形状不可读");
}
const setupTaxMajorTokens = [...setupTaxMajorMeasure.system, ...setupTaxMajorMeasure.tools].reduce(
  (acc, item) => addTokenRange(acc, item.tokens),
  { low: 0, mid: 0, high: 0 }
);

/**
 * 端到端断言用的事实：由夹具里的同一份形状测量得出，不手抄数字。
 * 请求数 27 = 20 条主导 + 5 条次要 + 1 条缺少记录 + 1 条旧日志无 hash。
 */
export const SETUP_TAX_EXPECT = {
  totalRequests: 27,
  matched: 25,
  distinctShapes: 2,
  shapeRecords: 3,
  estimateLow: setupTaxMajorTokens.low,
  estimateHigh: setupTaxMajorTokens.high,
  measuredMedian: 12_500,
  measuredSessions: 6,
  toolCalls: 110,
  systemBlocks: 2,
  groups: ["system", "builtin", "mcp:pencil", "mcp:context7"],
  unusedRows: 5,
  // Read 也携带在形状里但 0 调用：6 个内置零调用 + 1 台全零 MCP server = 7 项，
  // 前 5 项上表，其余 2 项只报数量。
  hiddenUnused: 2,
  sentinel: SETUP_TAX_SHAPE_SENTINEL,
  hashes: SETUP_TAX_HASHES
} as const;

/**
 * 请求固定开销的真实夹具：2 种被请求引用的形状（主导 / 次要）+ 1 种只有
 * 记录、没有请求的形状；27 条 api-request（含 1 条 missing hash、1 条旧日志
 * 无 hash）；6 个窗口内开始、带首个响应 usage 的会话；110 次工具调用用于
 * 越过 100 次的零调用护栏（Bash 60 + context7 50）。
 *
 * 所有时间戳相对 `Date.now()` 生成（近 5 天内），7/30/90 三档都能读到。
 */
export function setupTaxScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const now = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  const projectDirPath = `${HOME}/.claude/projects/-repo-setup-tax`;
  const files: Record<string, string> = {};
  const lines: string[] = [];

  const common = { sessionId: "setup-tax-0001", cwd: SETUP_TAX_CWD, version: "2.1.0" };
  const shapeLine = (hash: string, shape: object) =>
    lines.push(
      JSON.stringify({
        type: "api-request-shape",
        ...common,
        timestamp: iso(now - 6 * 86_400_000),
        shapeHash: hash,
        shape
      })
    );
  shapeLine(SETUP_TAX_HASHES[0], SETUP_TAX_MAJOR_SHAPE);
  shapeLine(SETUP_TAX_HASHES[1], SETUP_TAX_MINOR_SHAPE);
  shapeLine(SETUP_TAX_HASHES[2], SETUP_TAX_UNUSED_SHAPE);

  let requestSeq = 0;
  const requestLine = (shapeHash: string | null, at: number) => {
    requestSeq += 1;
    lines.push(
      JSON.stringify({
        type: "api-request",
        ...common,
        id: `setup-tax-req-${requestSeq}`,
        timestamp: iso(at),
        querySource: "user",
        ...(shapeHash === null ? {} : { shapeHash }),
        params: { model: "claude-sonnet-4-5-20250929" }
      })
    );
  };
  // 主导形状 20 条，跨近 5 天（6 小时间隔）；次要形状 5 条。
  for (let index = 0; index < 20; index += 1) {
    requestLine(SETUP_TAX_HASHES[0], now - index * 6 * 3_600_000);
  }
  for (let index = 0; index < 5; index += 1) {
    requestLine(SETUP_TAX_HASHES[1], now - (index * 5 + 2) * 3_600_000);
  }
  // 有 shapeHash、没有对应记录；以及旧日志没有 shapeHash。
  requestLine("shape-missing", now - 3 * 3_600_000);
  requestLine(null, now - 4 * 3_600_000);

  // 110 次工具调用：Bash 60 + context7 50（≥ 100 次零调用护栏）。
  const content = Array.from({ length: SETUP_TAX_EXPECT.toolCalls }, (_, index) => ({
    type: "tool_use",
    id: `setup-tax-tool-${index}`,
    name: index % 2 === 0 ? "Bash" : "mcp__context7__resolve-library-id",
    input: index % 2 === 0 ? { command: "echo fixture" } : { libraryName: "react" }
  }));
  lines.push(
    JSON.stringify({
      type: "assistant",
      ...common,
      timestamp: iso(now - 30 * 60_000),
      uuid: "setup-tax-tools",
      parentUuid: null,
      isSidechain: false,
      message: {
        id: "setup-tax-tools",
        role: "assistant",
        model: "claude-sonnet-4-5-20250929",
        content
      }
    })
  );
  files[`${projectDirPath}/setup-tax-0001.jsonl`] = lines.join("\n");

  // 6 个窗口内开始、首个响应带 usage 的会话：输入 10,000–15,000，中位 12,500。
  for (let index = 0; index < SETUP_TAX_EXPECT.measuredSessions; index += 1) {
    const sessionId = `setup-tax-session-${index}`;
    const at = now - (index + 1) * 3_600_000;
    const sessionLines = [
      JSON.stringify({
        type: "user",
        sessionId,
        cwd: SETUP_TAX_CWD,
        version: "2.1.0",
        timestamp: iso(at),
        uuid: `${sessionId}-u`,
        parentUuid: null,
        isSidechain: false,
        message: { role: "user", content: "这个请求的固定开销是多少？" }
      }),
      JSON.stringify({
        type: "assistant",
        sessionId,
        cwd: SETUP_TAX_CWD,
        version: "2.1.0",
        timestamp: iso(at + 5_000),
        uuid: `${sessionId}-a`,
        parentUuid: `${sessionId}-u`,
        isSidechain: false,
        message: {
          id: `msg-${sessionId}`,
          role: "assistant",
          model: "claude-sonnet-4-5-20250929",
          content: [{ type: "text", text: "先看这张审计卡。" }],
          usage: {
            input_tokens: 10_000 + index * 1_000,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0
          }
        }
      })
    ];
    files[`${projectDirPath}/${sessionId}.jsonl`] = sessionLines.join("\n");
  }

  return { ...defaultScenario(overrides), files };
}

/* ──────────────────────────────────────────────────────────────────────────
 * 模型成本构成趋势（Issue #575）场景
 *
 * 时间戳锚定本地自然日（`daysAgo`），不写死绝对日期：今天可能是任意一天，
 * 含跨月 / 跨年。账目按定价快照的 input 单价可逐字复算：
 *   - 今天：opus 1M input（$15）+ sonnet 1M input（$3）= $18；
 *   - 昨天：sonnet 2M input（$6）+ gpt-5 1M input（未定价）= $6 + 1M 未定价 token；
 *   - 前天：haiku 1M input（$1）+ sonnet 1M input（$3）= $4；
 *   - 窗口合计 $28：opus $15（53.6%）> sonnet $12（42.9%）> haiku $1（3.6%）。
 * 只装本场景的会话文件（emptyScenario 打底），避免默认夹具的旧记录落进窗口。
 * ────────────────────────────────────────────────────────────────────────── */

const MODEL_TREND_SONNET = "claude-sonnet-4-5-20250929";
const MODEL_TREND_OPUS = "claude-opus-4-1-20250805";
const MODEL_TREND_HAIKU = "claude-haiku-4-5-20251001";
const MODEL_TREND_UNPRICED = "gpt-5";

/** 一段会话的 JSONL：一条 user（定标题）+ 若干带 usage 的 assistant。 */
function modelTrendSessionLines(
  sessionId: string,
  cwd: string,
  records: Array<{ at: number; model: string; input: number }>
): string {
  const base = { sessionId, cwd, gitBranch: "main", version: "2.1.0" };
  const lines: string[] = [
    JSON.stringify({
      ...base,
      type: "user",
      timestamp: new Date(records[0]!.at - 60_000).toISOString(),
      uuid: `${sessionId}-u`,
      parentUuid: null,
      isSidechain: false,
      message: { role: "user", content: `模型成本趋势夹具 ${sessionId}` }
    })
  ];
  records.forEach((entry, index) => {
    lines.push(
      JSON.stringify({
        ...base,
        type: "assistant",
        timestamp: new Date(entry.at).toISOString(),
        uuid: `${sessionId}-a${index}`,
        parentUuid: index === 0 ? `${sessionId}-u` : `${sessionId}-a${index - 1}`,
        isSidechain: false,
        message: {
          id: `${sessionId}-msg-${index}`,
          role: "assistant",
          model: entry.model,
          content: [{ type: "text", text: "一次模型成本调用。" }],
          usage: {
            input_tokens: entry.input,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0
          }
        }
      })
    );
  });
  return `${lines.join("\n")}\n`;
}

function modelTrendDayAt(now: number, daysAgo: number, hour: number, minute = 0): number {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  day.setDate(day.getDate() - daysAgo);
  day.setHours(hour, minute, 0, 0);
  return day.getTime();
}

/**
 * 模型成本构成趋势主场景：3 个已定价模型 + 1 个未定价模型，跨 3 天，其余天
 * 补零（见上方账目）。
 */
export function modelCostTrendScenario(overrides: Partial<MockScenario> = {}): MockScenario {
  const now = Date.now();
  const todayAt = modelTrendDayAt(now, 0, 0, 1);
  const yesterdayAt = modelTrendDayAt(now, 1, 10);
  const twoDaysAgoAt = modelTrendDayAt(now, 2, 10);
  const files: Record<string, string> = {};

  const add = (
    slug: string,
    cwd: string,
    records: Array<{ at: number; model: string; input: number }>
  ) => {
    files[`${HOME}/.claude/projects/${projectDir(cwd)}/${slug}.jsonl`] =
      modelTrendSessionLines(slug, cwd, records);
  };

  add("trend-today", "/repo/trend-today", [
    { at: todayAt, model: MODEL_TREND_OPUS, input: 1_000_000 },
    { at: todayAt + 1_000, model: MODEL_TREND_SONNET, input: 1_000_000 }
  ]);
  add("trend-yesterday", "/repo/trend-yesterday", [
    { at: yesterdayAt, model: MODEL_TREND_SONNET, input: 2_000_000 },
    { at: yesterdayAt + 1_000, model: MODEL_TREND_UNPRICED, input: 1_000_000 }
  ]);
  add("trend-two-days", "/repo/trend-two-days", [
    { at: twoDaysAgoAt, model: MODEL_TREND_HAIKU, input: 1_000_000 },
    { at: twoDaysAgoAt + 1_000, model: MODEL_TREND_SONNET, input: 1_000_000 }
  ]);

  return {
    ...emptyScenario(),
    updater: { currentVersion: APP_VERSION, ...overrides.updater },
    files,
    ...overrides
  };
}

/**
 * 全部模型未定价场景：今天一段 gpt-5 2M input（2.0M token）——面板走
 * 「全部模型未定价，无法计算成本趋势」空态，不画图、不印 $0.00。
 */
export function modelCostTrendAllUnpricedScenario(
  overrides: Partial<MockScenario> = {}
): MockScenario {
  const now = Date.now();
  const todayAt = modelTrendDayAt(now, 0, 0, 1);
  const files: Record<string, string> = {
    [`${HOME}/.claude/projects/${projectDir("/repo/trend-unpriced")}/trend-unpriced.jsonl`]:
      modelTrendSessionLines("trend-unpriced", "/repo/trend-unpriced", [
        { at: todayAt, model: MODEL_TREND_UNPRICED, input: 2_000_000 }
      ])
  };
  return {
    ...emptyScenario(),
    updater: { currentVersion: APP_VERSION, ...overrides.updater },
    files,
    ...overrides
  };
}

type Fixtures = { scenario: MockScenario };

export const test = base.extend<Fixtures>({
  scenario: async ({}, use) => {
    await use(defaultScenario());
  },

  page: async ({ page, scenario }, use) => {
    await page.addInitScript(installTauriMock, scenario);
    await use(page);
  }
});

export { expect };
