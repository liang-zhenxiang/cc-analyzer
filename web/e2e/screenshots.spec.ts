import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  test,
  expect,
  APP_VERSION,
  compactScenario,
  costScenario,
  roundCCScenario,
  roundCCAlphaPath,
  roundDDScenario,
  roundEEScenario,
  roundFFScenario,
  roundGGScenario,
  roundHHScenario,
  roundIIScenario,
  defaultScenario,
  recentActivityScenario,
  errorScenario,
  changedFilesScenario,
  calendarScenario,
  pulseScenario,
  monitorConsoleScenario,
  checkupScenario,
  handoffScenario,
  costAttributionScenario,
  crossSourceScenario,
  withOfficialLimits,
  MONITOR_CONSOLE_NOW
} from "./fixtures";
import { milestonesScenario } from "../tests/fixtures/milestones-scenario";
import { sessionItems } from "./selectors";
import type { Page } from "@playwright/test";

/**
 * 把主要界面的浅色 / 深色截图归档到 `docs/screenshots/`。
 *
 * **默认不跑**：CI 上的 `npm run test:e2e` 会跳过它，产物也不该由 CI 写。
 * 需要在改完视觉后重新出图时：
 *
 *     SCREENSHOTS=1 npm --prefix web run test:e2e
 *
 * 为什么要有这个脚本而不是手动截图：视觉验收要求「每个主要界面都有
 * 浅色 + 深色两张」（会话分析空态/日志/树/报告、设置、实时监控、用量总览），
 * 手截的图过一轮就会和代码对不上，而且没人能复现出上一版是怎么截的。
 */

const OUT_DIR = path.resolve(process.cwd(), "..", "docs", "screenshots");

/**
 * 截图视图清单的**单一权威**：`docs/screenshots/views.json`（仓库根相对路径）。
 *
 * 在这之前视图清单硬编码在**三处**（本文件、`scripts/check-screenshots.sh` 的
 * `EXPECTED_VIEWS`、`scripts/check-screenshots-test.sh` 的假基线 `views`），
 * 新增/改名/下线一个视图要逐项手工对齐。Issue #196 记录了这个坑：#193 加
 * `usage-day` 时前两处同步了、第三处漏了，CI 上「视觉基线一致性」5 秒即红，
 * 而且第一眼看起来像检查脚本自己坏了；N1 加 `error-*` 时踩的是同一个坑。
 *
 * **为什么是 JSON 而不是 TS**：消费方跨越两个运行时——TypeScript（Playwright
 * 的 spec，跑在 node 里）与 shell（两个检查脚本，用 python3 解析）。JSON 是
 * 两个世界都能直接读的最小公约数；若权威是 `.ts`，shell 侧就得靠「内联执行
 * TypeScript」这类额外手段（要么引入依赖、要么自己剥语法），正好违反本项目
 * 「不引入新的 npm 依赖」。JSON 是本文件用 `readFileSync` 读、脚本用
 * `json.load` 读，两边都不需要编译步骤。
 *
 * 用 `import.meta.url` 定位而不是 `process.cwd()`：spec 由 Playwright 从
 * `testDir` 加载，cwd 未必是 `web/`（`-c` 传绝对路径时就不是）。这样写与
 * cwd 无关，`--list` 与真实执行两条路径解析到同一份文件。
 */
const VIEWS_MANIFEST = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "docs",
  "screenshots",
  "views.json"
);

/**
 * 读取权威清单。读不到或形状不对就抛错：仓库完整时这条路径不该有降级，
 * 静默降级只会把「清单没被读到」重新藏成「检查通过」。
 */
function readViewManifest(): readonly string[] {
  const parsed: unknown = JSON.parse(readFileSync(VIEWS_MANIFEST, "utf8"));
  if (typeof parsed !== "object" || parsed === null || !("views" in parsed)) {
    throw new Error(`${VIEWS_MANIFEST} 缺少 views 字段`);
  }
  const views = (parsed as { views: unknown }).views;
  if (!Array.isArray(views) || views.length === 0) {
    throw new Error(`${VIEWS_MANIFEST} 的 views 必须是非空数组`);
  }
  const seen = new Set<string>();
  for (const view of views) {
    if (typeof view !== "string" || view === "") {
      throw new Error(`${VIEWS_MANIFEST} 的 views 里有非字符串或空串项`);
    }
    if (seen.has(view)) {
      throw new Error(`${VIEWS_MANIFEST} 的 views 里有重复项：${view}`);
    }
    seen.add(view);
  }
  return views as readonly string[];
}

/** 权威清单里的全部视图名——check-screenshots.sh 的 EXPECTED_VIEWS 就是它。 */
export const ALL_VIEWS: readonly string[] = readViewManifest();

/**
 * 本文件**真正声明**了 test / test.skip 的视图名，按声明顺序登记。
 *
 * 这是「清单 ↔ spec」这一环的机器可读证据。`describe` 回调在收集阶段一定会跑
 * （`test.skip()` 只影响执行，不影响收集），所以这里登记是可靠的。
 *
 * `scripts/check-screenshots.sh` 用同一份 views.json、并以正则扫本文件的
 * `declareView("…")` 做**双向**对齐复核——因为 CI 的 screenshots-baseline job
 * 只跑 shell 检查、不跑 Playwright，本文件末尾那条同语义的断言在 CI 里是
 * skipped。两边语义一致，shell 侧那条才是 CI 真正生效的门禁。
 */
const declaredViews: string[] = [];

/**
 * 登记一个视图名，并返回它——调用点写成「常量 = 本函数(名字字面量)」的形态，
 * 就能把字符串字面量收敛成一处常量，改名只需改权威清单 + 那个常量。
 *
 * 注意：`scripts/check-screenshots.sh` 用正则扫本文件提取视图名，模式要求
 * 「= 本函数(小写名字字面量)」。所以（1）传参必须是字面量，不能用变量或模板串；
 * （2）**文档注释里不要写出完整的调用示例**——示例会被正则当成真声明扫进来，
 * 报出「声明了不在清单里的视图」这种假警报（实测踩过）。这也是这段注释用
 * 描述性措辞、不写代码样例的原因。
 */
function declareView(view: string): string {
  if (declaredViews.includes(view)) {
    throw new Error(`视图 ${view} 在本文件里被声明了两次——每次出图只该有一个声明`);
  }
  declaredViews.push(view);
  return view;
}

// 各视图的常量声明。每个名字都必须在权威清单里（由 shell 侧与末尾断言守着）。
const V_ANALYZER_EMPTY = declareView("analyzer-empty");
const V_ANALYZER_LOG = declareView("analyzer-log");
const V_ANALYZER_TREE = declareView("analyzer-tree");
const V_ANALYZER_REPORT = declareView("analyzer-report");
const V_ANALYZER_REPORT_FULL = declareView("analyzer-report-full");
const V_SETTINGS = declareView("settings");
const V_SETTINGS_BELOW = declareView("settings-below");
const V_MONITOR = declareView("monitor");
const V_USAGE = declareView("usage");
const V_CHRONICLE = declareView("chronicle");
const V_MEMORY = declareView("memory");
// 项目接续（Issue #397）：与项目记忆同属「项目」档，但取景是接续卡本身。
const V_MEMORY_HANDOFF = declareView("memory-handoff");
const V_CAPSULE = declareView("capsule");
const V_USAGE_BELOW = declareView("usage-below");
// 成本归因（Issue #429）：用量档内一张独立的元素截图，见下方「截图归档 · 成本归因」。
const V_USAGE_COST_WHY = declareView("usage-cost-why");
// 跨来源对比（Issue #463）：用量档内一张独立的元素截图，见下方「截图归档 · 跨来源对比」。
const V_CROSS_SOURCE = declareView("cross-source");
const V_USAGE_COMPARE = declareView("usage-compare");
const V_USAGE_COMPARE_BELOW = declareView("usage-compare-below");
// 工作流体检（Issue #391）：一张独立的元素截图，见下方「截图归档 · 工作流体检」。
const V_USAGE_CHECKUP = declareView("usage-checkup");
const V_ANALYZER_LOG_COMPACT = declareView("analyzer-log-compact");
const V_CONTEXT = declareView("context");
const V_CONTEXT_EMPTY = declareView("context-empty");
const V_ERROR_VIEW = declareView("error-view");
const V_ERROR_EVENTS = declareView("error-events");
const V_CHANGED_FILES = declareView("changed-files");
const V_USAGE_DAY = declareView("usage-day");
const V_PULSE = declareView("pulse");
const V_PULSE_FLOAT = declareView("pulse-float");
const V_MILESTONES = declareView("milestones");
const V_MONITOR_CONSOLE = declareView("monitor-console");

// 出血点标签页（Round X）。与其余视图一样显式写成「常量 = declareView(字面量)」
// 的形态——不能从某张表的键里循环：check-screenshots.sh 的正则只认这种形态，
// 循环调用会让该视图被误报成「清单里有、spec 没声明」。
const V_BLEED = declareView("bleed");
// 重放（Round AA）
const V_REPLAY = declareView("replay");
// Round CC：用量页六块新面板 + 命令面板 / 大屏 / 图钉
const V_DIGEST = declareView("digest");
const V_FLOW = declareView("flow");
const V_ARENA = declareView("arena");
const V_CLOCK = declareView("clock");
const V_FORECAST = declareView("forecast");
const V_CARDS = declareView("cards");
const V_CLUSTERS = declareView("clusters");
const V_PINS = declareView("pins");
const V_PALETTE = declareView("palette");
const V_KIOSK = declareView("kiosk");
// 开箱体验（Issue #306）
const V_ONBOARDING_GATE = declareView("onboarding-gate");
const V_DEMO_MODE = declareView("demo-mode");
// 会话账单（Round BB）
const V_COST = declareView("cost");
// 第二批十功能（Round DD）
const V_COMPARE = declareView("compare");
const V_HEALTH = declareView("health");
const V_SWAP = declareView("swap");
const V_RADAR = declareView("radar");
const V_POSTER = declareView("poster");
const V_GANTT = declareView("gantt");
const V_HABITS = declareView("habits");
const V_PEAK = declareView("peak");
const V_EQUIVALENTS = declareView("equivalents");
// 第三批十功能（Round EE）
const V_TREND = declareView("trend");
const V_ANNUAL = declareView("annual");
const V_TIMELINE = declareView("timeline");
const V_SESSION_HEALTH = declareView("session-health");
const V_SHORTCUTS = declareView("shortcuts");
const V_MIGRATION = declareView("migration");
// 第四批十功能（Round FF）· 数据实验室：十张卡各出一张
const V_LAB_GALAXY = declareView("lab-galaxy");
const V_LAB_TERRAIN = declareView("lab-terrain");
const V_LAB_HALL = declareView("lab-hall");
const V_LAB_TREEMAP = declareView("lab-treemap");
const V_LAB_ECHO = declareView("lab-echo");
const V_LAB_RIBBON = declareView("lab-ribbon");
const V_LAB_FLAME = declareView("lab-flame");
const V_LAB_SANDBOX = declareView("lab-sandbox");
const V_LAB_NETWORK = declareView("lab-network");
const V_LAB_FOOTPRINT = declareView("lab-footprint");
const V_LAB_HEARTBEAT = declareView("lab-heartbeat");
const V_LAB_RUNWAY = declareView("lab-runway");
const V_LAB_SCATTER = declareView("lab-scatter");

/** 主题在 ThemeProvider 初始化时读 localStorage，所以要在页面脚本之前埋好。 */
async function useTheme(page: Page, theme: "light" | "dark") {
  await page.addInitScript((value) => {
    try {
      window.localStorage.setItem("cca-theme", value as string);
    } catch {
      // 隐私模式下 localStorage 可能不可用；截图脚本不必为此中断。
    }
  }, theme);
}

/**
 * 把内容区（`main`，页面自己的滚动容器）滚到底，并等它**真的滚到位**。
 *
 * 用途是「下半屏」视图：用量页与报告页的溢出都发生在 main 内部，视口截图
 * 默认只拍到前一段。判据是事实（scrollTop + clientHeight 追上 scrollHeight）
 * 而不是 sleep——项目没有 `scroll-behavior: smooth`，赋值本应同步到位，
 * 这个等待防的是「布局晚一拍才把高度撑开」的过渡态。
 */
async function scrollMainToBottom(page: Page) {
  await page.locator("main").evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await page.waitForFunction(() => {
    const el = document.querySelector("main");
    return el !== null && el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
  });
  await page.waitForTimeout(150);
}

/**
 * 把设置浮层滚到底，并等它真的滚到位。
 *
 * 同样的理由，只是滚动容器不同：设置面板是 `position: fixed` + `overflow: auto`，
 * 溢出发生在**面板自己**身上，而它贴在顶栏下方——只拍首屏的话，越靠后的小节
 * 永远进不了归档（本轮新增的「常驻读数」就在最底下）。判据同样是事实而非 sleep。
 */
async function scrollSettingsToBottom(page: Page) {
  const panel = page.getByRole("region", { name: "设置" });
  await panel.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await panel.evaluate(async (el) => {
    // 面板的内容高度会随后面的小节挂载而变（归档读数、更新状态都是异步的），
    // 赋值一次可能落在「还没长高」的瞬间，所以再等一轮：到底了就返回。
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    el.scrollTop = el.scrollHeight;
  });
  await expect
    .poll(async () =>
      panel.evaluate((el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 1)
    )
    .toBe(true);
  await page.waitForTimeout(150);
}

/**
 * 等页面上的图片真正解码完再截。
 *
 * 不等的话会截到「品牌图标是个空方块」的那一帧：`BrandMark` 是张 PNG，
 * DOM 里 `img` 已经在了，但位图还没解出来。这种缺陷**看不出来是缺陷**——
 * 图有了、尺寸也对，只是内容还没到，所以它会静静地进到仓库和 README 里。
 * 实测曾在 `analyzer-empty-*.png` 上发生过。
 */
async function settleImages(page: Page) {
  await page.waitForFunction(
    () => Array.from(document.images).every((img) => img.complete && img.naturalWidth > 0)
  );
}

async function openFirstSession(page: Page) {
  await sessionItems(page).first().click();
  await expect(page.getByLabel("会话图状态")).toContainText("会话图已加载", { timeout: 15_000 });
  // 让树视图的布局稳定下来，避免截到过渡中的一帧。
  await page.waitForTimeout(300);
}

test.describe("截图归档", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`主要界面 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      // 引擎名进文件名：macOS 上应用跑的是 WKWebView，所以要留下 WebKit 那一份。
      // chromium 不加后缀，README 引用的是它。
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;
      const shot = async (view: string) => {
        await settleImages(page);
        await page.screenshot({ path: path.join(OUT_DIR, `${view}-${theme}${suffix}.png`) });
      };

      await page.goto("/");
      // 页面 chunk 现在是按需加载的：等会话列表就绪再截，否则首张图会截到
      // 路由骨架（`settleImages` 只等图片，等不到动态 import）。
      await expect(page.getByLabel("会话列表", { exact: true })).toBeVisible({ timeout: 15_000 });
      // 会话分析 · 空态
      await shot(V_ANALYZER_EMPTY);

      await openFirstSession(page);
      // 会话分析 · 日志视图（已选会话）
      await shot(V_ANALYZER_LOG);

      await page.getByRole("tab", { name: "树视图" }).click();
      await page.waitForTimeout(250);
      await shot(V_ANALYZER_TREE);

      // 会话分析 · 报告面板（真的跑一次生成，而不是截占位文案）
      await page.getByRole("tab", { name: "日志视图" }).click();
      await page.getByRole("button", { name: /生成整会话分析/ }).click();
      await page.waitForTimeout(900);
      await shot(V_ANALYZER_REPORT);

      // 报告正文按内容走，视口装不下时从视口下沿起——再滚到页面底部截一张，
      // 归档里才看得到报告本体（`analyzer-report` 拍的是生成后的首屏布局）。
      await scrollMainToBottom(page);
      await shot(V_ANALYZER_REPORT_FULL);

      // 设置面板
      await page.getByRole("button", { name: "设置" }).click();
      await page.waitForTimeout(250);
      await shot(V_SETTINGS);
      // 面板下半屏：越靠后的小节（计费窗口之后新增的「常驻读数」等）只拍首屏
      // 永远看不到，归档里得有一张滚到底的。
      await scrollSettingsToBottom(page);
      await shot(V_SETTINGS_BELOW);
      await page.getByRole("button", { name: "设置" }).click();

      // 实时监控 —— 截的是**未打开**的默认态，也就是用户切进来第一眼看到的样子。
      // 不点「打开监控」：那个仪表盘服务不在本仓库内、夹具里也没在跑，
      // 点下去只会得到一张三次重试之后的失败态，而失败态不是这个页面的常态。
      // Issue #203 起这个标签默认是原生「脉搏」，所以先切到「外部仪表盘」子视图——
      // 这张 `monitor` 归档的仍是 dashboard 档未打开的形态（脉搏另有 `pulse` 视图）。
      await page.getByRole("tab", { name: "实时监控" }).click();
      await page.getByRole("tab", { name: "外部仪表盘（需本机服务）" }).click();
      await expect(page.getByRole("button", { name: "打开监控" })).toBeVisible();
      await page.waitForTimeout(250);
      await shot(V_MONITOR);
    });
  }
});

// 用量总览需要「最近真的有活动」才有内容可截：仪表盘的时间窗相对
// Date.now()，夹具的固定时间戳会随着日子过去掉出窗外，截出一排空图。
// Round CC 起场景换成 roundCCScenario：用量页现在有周战报 / 流向图 / 擂台 /
// 项目卡片 / 时钟 / 预报六块新面板，必须有「多项目、跨两周、有错误」的数据才
// 不是一排空盒。旧 toolCensusScenario 里的工具普查演示因此不在这一档（census
// 自身仍有 tool-census.spec.ts 与单测覆盖）。
test.describe("截图归档 · 用量总览", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: withOfficialLimits(roundCCScenario()) });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`用量总览 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;

      await page.goto("/");
      await page.getByRole("tab", { name: "用量总览" }).click();
      // 等扫描收口成统计口径，避免截到「已分析 3 / 7」的中间帧。
      await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: 15_000 });
      await page.waitForTimeout(300);
      await settleImages(page);
      await page.screenshot({ path: path.join(OUT_DIR, `${V_USAGE}-${theme}${suffix}.png`) });

      // 下半屏：项目卡片 / 消耗日历 / 流向图 / 活跃时段都住在折叠线以下——
      // 视口截图从不滚动，它们因此从未进入归档、从未进入任何一次视觉验收。
      await scrollMainToBottom(page);
      await settleImages(page);
      await page.screenshot({ path: path.join(OUT_DIR, `${V_USAGE_BELOW}-${theme}${suffix}.png`) });

      // 对照档（Issue #377）：并排读数住首屏，分布与日趋势在折叠线以下，
      // 与 usage / usage-below 同一种「一张视口 + 一张滚到底」的取景。
      // 切档后先滚回顶部——上一张图把 main 滚到了底，不归零会从半页开始拍。
      await page.getByRole("tab", { name: "对照" }).click();
      await page.evaluate(() => {
        const main = document.querySelector("main");
        if (main) main.scrollTop = 0;
      });
      await page.waitForTimeout(400);
      await settleImages(page);
      await page.screenshot({
        path: path.join(OUT_DIR, `${V_USAGE_COMPARE}-${theme}${suffix}.png`)
      });
      await scrollMainToBottom(page);
      await settleImages(page);
      await page.screenshot({
        path: path.join(OUT_DIR, `${V_USAGE_COMPARE_BELOW}-${theme}${suffix}.png`)
      });
    });
  }
});

// 成本归因（Issue #429）。
//
// 用量总览的既有 `roundCCScenario()` 只有 4 个会话，成本归因会命中「样本不足」
// 并只显示空态——这个功能就没有任何视觉基线。这里换成 `costAttributionScenario()`：
// 6 段同项目、同规模（各 1,000,000 token）的会话，目标会话缓存写入占 52.2%，
// 同类中位数 13.1%（4.0×），四行科目、占比条、倍数与结论句因此都能进同一张图。
//
// 取景是一张**元素截图**而不是视口截图：这张卡的高度随行数与脚注走，整页
// 截图会把它夹在 KPI 与会话对比之间；单独截图才能验收表格列对齐、占比条与
// 最离群项的加粗。
test.describe("截图归档 · 成本归因", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: costAttributionScenario() });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`成本归因 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;

      await page.goto("/");
      await page.getByRole("tab", { name: "用量总览", exact: true }).click();
      await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: 15_000 });
      const card = page.getByRole("region", { name: "成本归因" });
      await expect(card).toBeVisible({ timeout: 15_000 });
      await expect(card.locator("[data-probe='cost-attribution-row']")).toHaveCount(4);
      await card.evaluate((element) => element.scrollIntoView({ block: "center" }));
      await page.waitForTimeout(300);
      await settleImages(page);
      await card.screenshot({
        path: path.join(OUT_DIR, `${V_USAGE_COST_WHY}-${theme}${suffix}.png`)
      });
    });
  }
});

// 跨来源对比（Issue #463）。
//
// `roundCCScenario()` 是纯 Claude，面板会整块不渲染——这张视图必须用两侧都在
// 的 `crossSourceScenario()`：Claude 61,600 token / Codex 30,800 token（67% /
// 33%），Claude 可定价、Codex「未定价」，双轨与双栏都能进同一张图。
//
// 取景是一张**元素截图**：面板高度随趋势与模型行数走，整页截图会把它夹在
// 周战报与会话对比之间；单独截图才能验收份额带、两栏基线、双轨纵轴与脚注。
test.describe("截图归档 · 跨来源对比", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: crossSourceScenario() });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`跨来源对比 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;

      await page.goto("/");
      await page.getByRole("tab", { name: "用量总览", exact: true }).click();
      // 等扫描收口成统计口径，避免截到「已分析 3 / 7」的中间帧。
      await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: 15_000 });
      const panel = page.locator('[data-probe="cross-source-panel"]');
      await expect(panel).toBeVisible({ timeout: 15_000 });
      await panel.evaluate((element) => element.scrollIntoView({ block: "center" }));
      await page.waitForTimeout(300);
      await settleImages(page);
      await panel.screenshot({
        path: path.join(OUT_DIR, `${V_CROSS_SOURCE}-${theme}${suffix}.png`)
      });
    });
  }
});

// 工作流体检（Issue #391）。
// 已有的 `roundCCScenario()` 只有 4 个会话，体检卡会命中「样本不足」并整卡
// 不渲染——也就是说这个功能上一轮**没有任何视觉基线**。这里换成
// `checkupScenario()`：22 个会话，上下文 / 错误为关注、缓存为留意、委派为
// 观察，卡片正好满 4 条。三档标记（实心圆 / 空心环 / 短横）与「处方 / 说明」
// 两种第二行因此都能进同一张图。
//
// 取景是一张**元素截图**而不是视口截图：卡片高度随条目与脚注走，整页截图会
// 把它压扁在首屏里，而这张图要能独立验收卡片本身（诊断轨、三档标记、
// 维度列对齐、处方/说明标签、唯一有色链接与脚注完整性）。
test.describe("截图归档 · 工作流体检", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: checkupScenario() });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`工作流体检 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;

      await page.goto("/");
      await page.getByRole("tab", { name: "用量总览", exact: true }).click();
      // 等扫描收口成统计口径，避免截到「已分析 3 / 7」的中间帧。
      await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: 15_000 });
      const card = page.getByRole("region", { name: "工作流体检" });
      await expect(card).toBeVisible({ timeout: 15_000 });
      // 元素截图会让 Playwright 自己滚动到可见；等一拍让布局稳定。
      await card.evaluate((element) => element.scrollIntoView({ block: "center" }));
      await page.waitForTimeout(300);
      await settleImages(page);
      await card.screenshot({
        path: path.join(OUT_DIR, `${V_USAGE_CHECKUP}-${theme}${suffix}.png`)
      });
    });
  }
});

// 上下文标签页（Round J）需要「真的发生过压缩」的会话：默认场景八个会话都没有
// compact 边界，截出来的上下文页只有空态。这里用 compactScenario（默认场景 +
// /repo/compact-demo），同一轮里顺带补两张：含压缩行的日志视图（第七种行类型的
// 真实排版，analyzer-log 继续验证无压缩的基础形态）与无压缩会话的上下文空态
// （「有数据的零」，不是空盒子）。
test.describe("截图归档 · 上下文", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: compactScenario() });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`上下文标签页 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;
      const shot = async (view: string) => {
        await settleImages(page);
        await page.screenshot({ path: path.join(OUT_DIR, `${view}-${theme}${suffix}.png`) });
      };

      await page.goto("/");
      await page.getByPlaceholder("搜会话 ID 或目录…").fill("compact-demo");
      await sessionItems(page).first().click();
      await expect(page.getByLabel("会话图状态")).toContainText("会话图已加载", { timeout: 15_000 });
      await page.waitForTimeout(300);

      // 含压缩行的日志视图：打开会话默认落在日志视图。夹具 251 行，超出窗口化
      // 阈值（120）——不滚过去，压缩带行根本不在渲染窗口里；而带行不在表尾
      // （其后还有第三段对话），一步滚到底也见不到。按视口步进滚，每步给窗口
      // 化一拍重算时间，见到任一带行即停。滚动容器是 table 的父级（与
      // PROBE_JS 同一个结构事实）。
      for (let step = 0; step < 20; step += 1) {
        if (await page.getByText(/压缩 #\d（(自动|手动)）/, { exact: false }).count()) break;
        await page.evaluate(() => {
          const table = document.querySelector("main table");
          const scroller = table?.parentElement;
          if (scroller) {
            scroller.scrollTop = Math.min(
              scroller.scrollTop + scroller.clientHeight,
              scroller.scrollHeight
            );
          }
        });
        await page.waitForTimeout(120);
      }
      await expect(page.getByText(/压缩 #\d（(自动|手动)）/).first()).toBeVisible();
      await shot(V_ANALYZER_LOG_COMPACT);

      // 上下文标签页 · 含压缩会话：点第 2 枚事件 chip 打开取证卡（截图要有
      // 「选中态」的样子，引导行不是这个视图的常态演示）。
      await page.getByRole("tab", { name: "上下文" }).click();
      await expect(page.getByRole("img", { name: /上下文压力：120 条模型消息/ })).toBeVisible();
      const panel = page.getByRole("region", { name: "压缩事件" });
      await panel.getByRole("button", { name: /#2 / }).click();
      await expect(panel.getByText("被丢出上下文的内容 · 82 条")).toBeVisible();
      await page.waitForTimeout(250);
      await shot(V_CONTEXT);

      // 上下文标签页 · 无压缩会话：换到 /repo/demo（session-basic，有 usage、
      // 无压缩）。子视图随页面状态保持在「上下文」，无需再点。搜索词用带斜杠的
      // 完整 cwd——只搜 "demo" 会把 /repo/compact-demo 也筛进来，点到谁看排序。
      await page.getByPlaceholder("搜会话 ID 或目录…").fill("/repo/demo");
      await sessionItems(page).first().click();
      await expect(page.getByLabel("会话图状态")).toContainText("会话图已加载", { timeout: 15_000 });
      await expect(page.getByRole("img", { name: /未发生压缩/ })).toBeVisible();
      await expect(page.getByText("本会话未发生压缩——上下文从未重置")).toBeVisible();
      await page.waitForTimeout(250);
      await shot(V_CONTEXT_EMPTY);
    });
  }
});

// 错误档（Round N / N1）需要「真的有过失败」的会话：errorScenario 在默认场景
// 上挂 /repo/error-demo（两个自然日、API 3 + 工具 4 + 一条 sidechain 失败）。
// 两张：首屏（KPI 行 + 趋势主角）与滚到底（两个分布切面 + 事件列表）。
test.describe("截图归档 · 错误档", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: errorScenario() });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`错误档 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;

      await page.goto("/");
      await page.getByRole("tab", { name: "用量总览" }).click();
      await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: 15_000 });
      await page.getByRole("tab", { name: "错误", exact: true }).click();
      await expect(page.getByLabel("跨会话错误分析")).toBeVisible();
      await expect(page.getByText(/全部 7 条 · 时间倒序/)).toBeVisible();
      await page.waitForTimeout(300);
      await settleImages(page);
      await page.screenshot({ path: path.join(OUT_DIR, `${V_ERROR_VIEW}-${theme}${suffix}.png`) });

      await scrollMainToBottom(page);
      await settleImages(page);
      await page.screenshot({ path: path.join(OUT_DIR, `${V_ERROR_EVENTS}-${theme}${suffix}.png`) });
    });
  }
});

// 改动标签页（Round N / N2）需要「真的动过文件」的会话：changedFilesScenario
// 挂 /repo/changed-demo（三个文件：新建 + 失败 + 子链 + 项目外路径俱全）。
// 一张：展开首文件后的完整形态（行、徽标、展开区记录清单与口径脚注）——
// 空态由 e2e 断言覆盖，不另入截图矩阵。
test.describe("截图归档 · 改动", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: changedFilesScenario() });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`改动标签页 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;

      await page.goto("/");
      await page.getByPlaceholder("搜会话 ID 或目录…").fill("changed-demo");
      await sessionItems(page).first().click();
      await expect(page.getByLabel("会话图状态")).toContainText("会话图已加载", {
        timeout: 15_000
      });
      await page.getByRole("tab", { name: "改动", exact: true }).click();
      await expect(page.getByRole("region", { name: "改动文件" })).toBeVisible();
      // 展开首文件：截图要有展开区的样子（小结行 + 记录清单），引导态不是常态。
      await page
        .getByRole("region", { name: "改动文件" })
        .getByRole("button", { name: /src\/web\/foo\.ts/ })
        .click();
      await expect(
        page.getByRole("region", { name: "改动文件" }).locator("[data-changes-records]")
      ).toBeVisible();
      await page.waitForTimeout(250);
      await settleImages(page);
      await page.screenshot({ path: path.join(OUT_DIR, `${V_CHANGED_FILES}-${theme}${suffix}.png`) });
    });
  }
});

// 一日回望（Round V · 第二棒，#192）需要「今天真的有会话」的夹具：
// calendarScenario() 给今天排了四个会话（跨午夜一条 + 09:20 / 13:05 / 18:40），
// 展开今天格就得到日摘要 + 24h 时间线。
// 同一份夹具也被 usage-calendar.spec.ts 用来打几何与交互断言——截图只是把同一
// 形态归档，不另造数据。视图名 `usage-day` 与 check-screenshots.sh 的独立清单
// 一一对应（两处必须同步，否则 lint 报「截图套缺视图」）。
test.describe("截图归档 · 一日回望", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: calendarScenario() });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`一日回望 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;

      await page.goto("/");
      await page.getByRole("tab", { name: "用量总览" }).click();
      // 等扫描收口成统计口径，避免截到「已分析 3 / 7」的中间帧。
      await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: 15_000 });

      await page.locator('[data-probe="calendar-today"] button').click();
      await expect(page.locator('[data-probe="day-summary"]')).toBeVisible();
      await expect(page.locator('[data-probe="day-timeline"]')).toBeVisible();

      // 整个日历面板 + 展开区落在一屏内：把 main 滚到日历网格顶之上 8px。
      // 用事实量（两个矩形之差），而不是猜一个 offsetTop——网格的 offsetParent
      // 未必是 main。
      await page.locator("main").evaluate((el) => {
        const panel = el.querySelector("[data-usage-calendar]");
        if (!panel) return;
        const elRect = el.getBoundingClientRect();
        const panelRect = panel.getBoundingClientRect();
        el.scrollTop += panelRect.top - elRect.top - 8;
      });
      // 布局晚一拍才定高的话，这一拍之后再截，防的是过渡态。
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(null)))
          )
      );
      await page.waitForTimeout(150);

      await settleImages(page);
      await page.screenshot({ path: path.join(OUT_DIR, `${V_USAGE_DAY}-${theme}${suffix}.png`) });
    });
  }
});

// 实时脉搏（Issue #203）要一份「此刻真的有活动」的夹具：pulseScenario() 的三个会话
// 按 mtime 分成 live / recent / idle，5 小时窗口与三档新近度都相对 Date.now() 现算
// ——用固定日期的默认场景会让它们随日历漂出窗外，截出一页空态。
// 两张：主窗首屏与 420×620 浮窗态。live 档心跳是**无限循环**，出图前必须把动画关掉
// （prefers-reduced-motion 走 global.css 的全局归零），否则归档 PNG 会随机停在某一帧，
// 同一份代码每次出图都不一样（规格 §13.2-2 的裁决）。
test.describe("截图归档 · 实时脉搏", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  // 顶栏版本徽章读桩的 `updater`；`pulseScenario` 以 `emptyScenario` 打底、没带它，
  // 不覆盖就会把 `v0.0.0-mock` 印进 README 门面图（其它归档场景也都喂了 APP_VERSION）。
  test.use({ scenario: pulseScenario({ updater: { currentVersion: APP_VERSION } }) });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`实时脉搏 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;

      await page.emulateMedia({ reducedMotion: "reduce" });

      await page.goto("/");
      await page.getByRole("tab", { name: "实时监控" }).click();
      await expect(page.locator("[data-probe='pulse-page']")).toHaveAttribute("data-state", "fresh", {
        timeout: 15_000
      });
      await page.waitForTimeout(300);
      await settleImages(page);
      await page.screenshot({ path: path.join(OUT_DIR, `${V_PULSE}-${theme}${suffix}.png`) });

      // 浮窗态 + 真实浮窗尺寸（后端常量 420×620）。
      await page.getByRole("button", { name: "悬浮" }).click();
      await expect(page.locator("[data-probe='pulse-float-head']")).toBeVisible();
      await page.setViewportSize({ width: 420, height: 620 });
      await page.waitForTimeout(300);
      await settleImages(page);
      await page.screenshot({ path: path.join(OUT_DIR, `${V_PULSE_FLOAT}-${theme}${suffix}.png`) });
    });
  }
});

/*
 * 监控台（Issue #225）要一份「今天真的有三个项目、三种事件」的夹具：
 * `monitorConsoleScenario()` 给 2,200 token、3 个活跃会话、2 次压缩与 2 条错误。
 * 四个读数在首屏同排出现，项目榜和事件流也都有确定内容；错误正文带绝对路径，
 * 截图前同时断言页面源码里已脱敏。
 */
test.describe("截图归档 · 监控台", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: monitorConsoleScenario({ updater: { currentVersion: APP_VERSION } }) });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`监控台 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;

      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.clock.setFixedTime(MONITOR_CONSOLE_NOW);

      await page.goto("/");
      await page.getByRole("tab", { name: "实时监控" }).click();
      await page.getByRole("tab", { name: "监控台" }).click();
      const view = page.locator("[data-probe='monitor-console-page']");
      await expect(view).toHaveAttribute("data-state", "fresh", { timeout: 15_000 });
      await expect(page.locator("[data-probe='monitor-console-readout']")).toHaveCount(4);
      await expect(page.locator("[data-probe='monitor-console-project-row']")).toHaveCount(3);
      await expect(page.locator("[data-probe='monitor-console-event-row']")).not.toHaveCount(0);

      // 截图与 DOM 都不该包含夹具里的真实路径形状。
      const rendered = await view.evaluate((node) => `${node.textContent}\n${node.innerHTML}`);
      expect(rendered).not.toContain("/Users/");
      expect(rendered).not.toContain("/home/");
      expect(rendered).not.toContain("/repo/");

      await page.waitForTimeout(300);
      await settleImages(page);
      await page.screenshot({
        path: path.join(OUT_DIR, `${V_MONITOR_CONSOLE}-${theme}${suffix}.png`)
      });
    });
  }
});

/*
 * 里程碑（Issue #214 / Round Y）要一份「几种第一次都真的发生过」的夹具：
 * `milestonesScenario()` 三个会话按天错开，四种「第一次」（会话 / 压缩 / 子 agent /
 * skill / MCP）与三条单会话记录全在场。默认场景那批固定日期的夹具没有压缩、没有
 * skill / MCP 调用，首次类会缺枚、档位读数也不确定，拍出来是一张缺角的图。
 * 本轮零动效，`emulateMedia({ reducedMotion: "reduce" })` 只是与本文件其它视图一致。
 * 一张：三组面板齐备的常态（1400 窗宽下三组都在首屏）。
 */
test.describe("截图归档 · 里程碑", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: milestonesScenario({ updater: { currentVersion: APP_VERSION } }) });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`里程碑 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;

      await page.emulateMedia({ reducedMotion: "reduce" });

      await page.goto("/");
      await page.getByRole("tab", { name: "用量总览" }).click();
      await page.getByRole("tab", { name: "里程碑" }).click();
      await expect(page.locator("[data-probe='milestones-view']")).toBeVisible({ timeout: 15_000 });
      // 三组都在场再截：少一组说明拍的是另一件事（首次类全缺席），不是这个视图的常态。
      await expect(page.locator("[data-probe='milestones-group']")).toHaveCount(3);
      await page.waitForTimeout(300);
      await settleImages(page);
      await page.screenshot({ path: path.join(OUT_DIR, `${V_MILESTONES}-${theme}${suffix}.png`) });
    });
  }
});

// 出血点标签页（Round X）需要「**真的发生过压缩**」的会话，理由与上下文标签页
// 完全一致：默认场景八个会话都没有 compact 边界，拍出来只有「本会话没有发生压缩」
// 这句空态。用 compactScenario()（/repo/compact-demo，2 次压缩：auto + manual）——
// 该会话的压缩 #1 丢掉 94 条、#2 丢掉 82 条，清单里有带金额的压缩条目
// （$1.92）与四栏 token 读数，图里看得见这个功能真正的样子。
//
// 为什么不复用「上下文」那个 describe：它拍的是**上下文压力**页（扇形图 + 压缩事件
// chip 的取证卡），与出血点的口径不同（出血点 = 每条消息在压缩时的 token 归属）。
// 两个标签页共用同一份夹具是刻意的——同一份事实，两种问法，截图各拍各的。
//
// 一张：清单+结论行的常态。不点任何下钻：出血点页首屏就是它的完整形态。
test.describe("截图归档 · 出血点", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: compactScenario() });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`出血点 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;

      await page.goto("/");
      await page.getByPlaceholder("搜会话 ID 或目录…").fill("compact-demo");
      await sessionItems(page).first().click();
      await expect(page.getByLabel("会话图状态")).toContainText("会话图已加载", { timeout: 15_000 });

      await page.getByRole("tab", { name: "出血点" }).click();
      // 等到**结论行**与**清单**同时在场再截。只等标签页可见会截到空态那一帧
      // （报告由 useMemo 现算，切换标签到清单渲染之间有一拍）。这两条断言同时
      // 也是「拍的确实是出血点页」的证据——不是空白页、不是加载中、不是错误态。
      await expect(page.getByRole("region", { name: "上下文出血点" })).toBeVisible();
      await expect(page.getByText("2 次压缩丢掉了 176 条消息")).toBeVisible();
      const list = page.getByRole("list", { name: "出血清单" });
      await expect(list).toBeVisible();
      // 首条是压缩 #1（夹具事实，见 BleedView.test.tsx）：图里必须有这条真读数，
      // 否则说明拍的是一张「压缩了但没丢东西」的空态——那是另一件事的事实。
      await expect(list.getByText("压缩 #1 · 丢掉 94 条消息")).toBeVisible();
      await page.waitForTimeout(250);

      await settleImages(page);
      await page.screenshot({ path: path.join(OUT_DIR, `${V_BLEED}-${theme}${suffix}.png`) });
    });
  }
});

// 重放（Round AA / 会话重放）：用压缩会话（/repo/compact-demo，242 条记录、
// 2 次压缩）——胶片带上同时有「最烧一分钟」「最长停顿」「压缩 #1/#2」四枚跃点，
// 滑到第 1 次压缩时舞台、读数区与播放头都在一个确定的时刻上（TZ 无关的次数与
// token 账）。截的是「正在重放某一段」的常态，不是空态。
test.describe("截图归档 · 重放", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: compactScenario() });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`重放 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;

      await page.goto("/");
      await page.getByPlaceholder("搜会话 ID 或目录…").fill("/repo/compact-demo");
      await sessionItems(page).first().click();
      await expect(page.getByLabel("会话图状态")).toContainText("会话图已加载", { timeout: 15_000 });
      await page.waitForTimeout(300);

      await page.getByRole("tab", { name: "重放", exact: true }).click();
      await expect(page.locator("[data-probe='replay-root']")).toBeVisible();
      await expect(page.getByLabel("会话胶片")).toContainText("共 242 条记录");

      // 停在第 1 次压缩：舞台卡片、已播放读数与播放头都换成那一刻的事实。
      await page
        .getByLabel("会话胶片")
        .getByRole("button", { name: /^压缩 #1 · / })
        .click();
      await expect(page.getByLabel("重放舞台")).toContainText("第 103 / 242 条");
      await expect(page.getByLabel("重放舞台")).toContainText("压缩 #1（自动）");
      await expect(page.getByRole("slider", { name: "重放进度" })).toHaveAttribute(
        "aria-valuenow",
        "43"
      );
      await page.waitForTimeout(250);

      await settleImages(page);
      await page.screenshot({ path: path.join(OUT_DIR, `${V_REPLAY}-${theme}${suffix}.png`) });
    });
  }
});


// 会话账单（Round BB）：/repo/cost 夹具（3 个模型、四类科目全非零、$0.005
// 的缓存读取小计与「另有 2 次调用未计入」）。截的是收据 + 按模型两段——
// 账单页最常被看的就是这两块；最贵五次在卡内滚动之下，不强行拉进来。
test.describe("截图归档 · 会话账单", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: costScenario() });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`账单 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;

      await page.goto("/");
      await page.getByPlaceholder("搜会话 ID 或目录…").fill("/repo/cost");
      await sessionItems(page).first().click();
      await expect(page.getByLabel("会话图状态")).toContainText("会话图已加载", { timeout: 15_000 });
      await page.waitForTimeout(300);

      await page.getByRole("tab", { name: "账单", exact: true }).click();
      await expect(page.locator("[data-probe='cost-root']")).toBeVisible();
      await expect(page.getByLabel("费用收据")).toContainText("230,000");
      await expect(page.getByLabel("费用收据")).toContainText("$0.005");
      await page.waitForTimeout(250);

      await settleImages(page);
      await page.screenshot({ path: path.join(OUT_DIR, `${V_COST}-${theme}${suffix}.png`) });
    });
  }
});


// Round CC：用量页六块新面板 + 命令面板 / 大屏 / 图钉。全部走 roundCCScenario
// （多项目、跨两周、有错误、正在烧的 5 小时块），截的是有数据的常态。
test.describe("截图归档 · Round CC 新面板", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: roundCCScenario() });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`Round CC · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;
      const shot = async (view: string) => {
        await settleImages(page);
        await page.screenshot({ path: path.join(OUT_DIR, `${view}-${theme}${suffix}.png`) });
      };
      // 面板比视口高时，scrollIntoViewIfNeeded 会把它贴在视口下沿、只露出上半截；
      // 截图要的是整块面板的常态，所以显式居中。
      const center = (locator: ReturnType<Page["locator"]>) =>
        locator.evaluate((element) => element.scrollIntoView({ block: "center" }));

      // 计费方案与置顶都要在页面脚本之前埋好（同 useTheme）。
      await page.addInitScript(
        (pinned) => {
          localStorage.setItem("cca-billing-plan", JSON.stringify({ id: "max5" }));
          localStorage.setItem("cca-pinned-sessions", JSON.stringify([pinned]));
        },
        roundCCAlphaPath()
      );

      await page.goto("/");
      await page.getByRole("tab", { name: "用量总览" }).click();
      await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: 15_000 });
      await page.waitForTimeout(300);
      // 周战报：KPI 行之后、两列网格之前。
      await page.getByRole("heading", { name: "周战报" }).scrollIntoViewIfNeeded();
      await shot(V_DIGEST);

      // 项目擂台：按项目分布的对比态。
      await page.getByRole("button", { name: "对比", exact: true }).click();
      await center(page.locator("[data-probe='arena-root']"));
      await page.waitForTimeout(250);
      await shot(V_ARENA);
      await page.getByRole("button", { name: "返回" }).click();

      // 项目卡片：整行，紧接在按项目分布之后。
      await center(page.locator("[data-probe='cards-root']"));
      await shot(V_CARDS);

      // Token 流向：按模型分布之后。
      await center(page.locator("[data-probe='flow-root']"));
      await shot(V_FLOW);

      // 活跃时段 · 时钟档。
      await page.getByRole("tablist", { name: "活跃时段视图" }).getByRole("tab", { name: "时钟" }).click();
      await center(page.locator("[data-probe='clock-root']"));
      await page.waitForTimeout(250);
      await shot(V_CLOCK);

      // 计费卡预报行：5 小时块里已经有 40,000 token。
      await center(page.locator("[data-probe='forecast-row']"));
      await shot(V_FORECAST);

      // 错误档 · 错误聚类。
      await page.getByRole("tab", { name: "错误", exact: true }).click();
      await expect(page.getByText(/纳入统计/)).toBeVisible({ timeout: 15_000 });
      await center(page.locator("[data-probe='clusters-root']"));
      await shot(V_CLUSTERS);

      // 会话列表 · 置顶组（alpha 在 init script 里已钉住）。
      await page.getByRole("tab", { name: "会话分析", exact: true }).click();
      await page.waitForTimeout(400);
      await expect(page.getByText("置顶", { exact: true })).toBeVisible();
      await shot(V_PINS);

      // 命令面板。
      await page.keyboard.press("Control+k");
      await expect(page.locator("[data-probe='palette-root']")).toBeVisible();
      await page.waitForTimeout(250);
      await shot(V_PALETTE);
      await page.keyboard.press("Escape");

      // 大屏模式：设置页里的复选框 → 外壳收起。
      await page.getByRole("button", { name: "设置" }).click();
      await page.getByRole("checkbox", { name: "启用大屏模式" }).click({ force: true });
      await expect(page.locator("html")).toHaveAttribute("data-kiosk", "on");
      await page.waitForTimeout(400);
      await shot(V_KIOSK);
      await page.keyboard.press("Escape");
    });
  }
});


// 第二批十功能（Round DD）：夹具是 `roundDDScenario()`——只装本轮的 13 份会话，
// 不叠默认八份（否则甘特的前 12 行会被两个月前的旧夹具占满）。
test.describe("截图归档 · Round DD 十功能", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: roundDDScenario() });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`Round DD · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;
      const shot = async (view: string) => {
        await settleImages(page);
        await page.screenshot({ path: path.join(OUT_DIR, `${view}-${theme}${suffix}.png`) });
      };
      const center = (locator: ReturnType<Page["locator"]>) =>
        locator.evaluate((element) => element.scrollIntoView({ block: "center" }));

      await page.addInitScript(() => {
        localStorage.setItem("cca-billing-plan", JSON.stringify({ id: "max5" }));
      });

      await page.goto("/");
      await page.getByRole("tab", { name: "用量总览" }).click();
      await expect(page.locator("[data-probe='usage-progress']")).toBeVisible({ timeout: 15_000 });
      await page.waitForTimeout(300);

      // D1 会话对比：两栏 + 摘要 + 两个原生 select。
      await center(page.getByRole("region", { name: "会话对比" }));
      await shot(V_COMPARE);

      // D4 指纹雷达 + D8 工作习惯（同一排）。
      await center(page.locator("[data-probe='fingerprint']"));
      await shot(V_RADAR);
      await center(page.locator("[data-probe='work-habits']"));
      await shot(V_HABITS);

      // D9 峰值时刻：周战报内的一行。
      await page.locator("[data-probe='peak-minute']").evaluate((el) => el.scrollIntoView({ block: "center" }));
      await shot(V_PEAK);

      // D10 换算成日常事物：展开后的四条。
      await page.getByRole("button", { name: /换算成日常事物/ }).click();
      await center(page.locator("[data-probe='equivalents']"));
      await page.waitForTimeout(200);
      await shot(V_EQUIVALENTS);

      // D7 会话甘特：12 行封顶。
      await center(page.locator("[data-probe='gantt']"));
      await shot(V_GANTT);

      // D3 换模：按模型分布卡内的第二 tab。
      await page.getByRole("tab", { name: "换模", exact: true }).click();
      await center(page.locator("[data-probe='model-swap']"));
      await page.waitForTimeout(200);
      await shot(V_SWAP);

      // D2 工具健康：工具普查卡内的第二 tab。
      await page.getByRole("tab", { name: "健康", exact: true }).click();
      await center(page.locator("[data-probe='tool-health']"));
      await page.waitForTimeout(200);
      await shot(V_HEALTH);

      // D5 开发者海报：里程碑档尾，展开预览。
      await page.getByRole("tab", { name: "里程碑", exact: true }).click();
      await expect(page.locator("[data-probe='usage-progress']")).toBeVisible({ timeout: 15_000 });
      await page.getByRole("button", { name: "预览", exact: true }).click();
      await center(page.locator("[data-probe='poster-preview']"));
      await page.waitForTimeout(300);
      await shot(V_POSTER);
    });
  }
});

//
// 权威清单里的每个视图名，都必须在本文件里被 `declareView` 声明过；本文件声明
// 的每个名字，也必须在权威清单里。报错**指名道姓**。
//
// 注意：这条断言带 `test.skip(!process.env.SCREENSHOTS)`，而 CI 的
// screenshots-baseline job 只跑 shell 检查、不跑 Playwright（`SCREENSHOTS`
// 在 CI 里从没被设置过），所以它在 CI 里是 skipped。真正进 CI 的同语义门禁是
// `scripts/check-screenshots.sh` 的第 0 段——它用同一份 views.json 并以正则扫
// 本文件的 declareView 做双向复核。两者都在，是因为本地出图时（SCREENSHOTS=1）
// 这条断言能更早、更贴近源码地报出问题。
// ---------------------------------------------------------------------------
test.describe("截图视图清单对齐", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test("spec 的声明与权威清单 views.json 一致", async () => {
    const declared = new Set(declaredViews);
    const listed = new Set(ALL_VIEWS);

    const missingDeclaration = ALL_VIEWS.filter((view) => !declared.has(view));
    const extraDeclaration = declaredViews.filter((view) => !listed.has(view));

    expect(
      missingDeclaration,
      `docs/screenshots/views.json 里有 ${missingDeclaration.length} 个视图没人声明：` +
        `${missingDeclaration.join("、")}——请在本文件里加 declareView 与出图，` +
        `或从 views.json 里移除`
    ).toEqual([]);

    expect(
      extraDeclaration,
      `本文件声明了 ${extraDeclaration.length} 个不在 views.json 里的视图：` +
        `${extraDeclaration.join("、")}——请把它们加进 docs/screenshots/views.json`
    ).toEqual([]);

    expect(declaredViews.length).toBe(ALL_VIEWS.length);
  });
});

// 第三批十功能（Round EE）：夹具 `roundEEScenario()` 只装本轮的 19 个会话，
// 18 个自然日（10/14 一次 60,000 的尖峰）+ 今天一条 5 次调用的会话。趋势图
// 的均线/外推/异常 ▲、年报六卡、时间轴、健康分、速查卡与模型迁移各截一张。
test.describe("截图归档 · Round EE 十功能", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: roundEEScenario() });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`Round EE · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;
      const shot = async (view: string) => {
        await settleImages(page);
        await page.screenshot({ path: path.join(OUT_DIR, `${view}-${theme}${suffix}.png`) });
      };
      const center = (locator: ReturnType<Page["locator"]>) =>
        locator.evaluate((element) => element.scrollIntoView({ block: "center" }));

      await page.goto("/");
      await page.getByRole("tab", { name: "用量总览" }).click();
      await expect(page.locator("[data-probe='usage-progress']")).toBeVisible({ timeout: 15_000 });
      await page.waitForTimeout(400);

      // E1/E2：趋势叠层 + 异常 ▲。
      await center(page.locator("[data-probe='trend-overlay']"));
      await shot(V_TREND);

      // E6：模型迁移。
      await page
        .getByRole("tablist", { name: "按模型分布视图" })
        .getByRole("tab", { name: "迁移", exact: true })
        .click();
      await center(page.locator("[data-probe='model-migration']"));
      await page.waitForTimeout(200);
      await shot(V_MIGRATION);

      // E4：年报六卡（年中起点）。
      await page.getByRole("tab", { name: "年报", exact: true }).click();
      await expect(page.locator("[data-probe='year-report']")).toBeVisible();
      await shot(V_ANNUAL);

      // E3/E7：时间轴 + 健康分。
      await page.getByRole("tab", { name: "会话分析", exact: true }).click();
      await page.getByPlaceholder("搜会话 ID 或目录…").fill("/repo/ee");
      await page
        .locator("[role='button'][title]:has(strong)")
        .filter({ hasText: "时间轴第 1 段" })
        .first()
        .click();
      await expect(page.getByLabel("会话图状态")).toContainText("会话图已加载", { timeout: 15_000 });
      await page.getByRole("tab", { name: "时间轴", exact: true }).click();
      await page.waitForTimeout(300);
      await shot(V_TIMELINE);
      await center(page.locator("[aria-label='健康分 70']"));
      await shot(V_SESSION_HEALTH);

      // E8：? 打开速查卡。
      await page.locator("body").click({ position: { x: 8, y: 8 } });
      await page.keyboard.press("?");
      await expect(page.locator("[data-probe='shortcut-sheet']")).toBeVisible();
      await page.waitForTimeout(200);
      await shot(V_SHORTCUTS);
    });
  }
});

// 第四批十功能（Round FF）· 数据实验室：十张卡逐卡出图。
//
// 实验室是第 5 个子视图，十张卡吃同一份 `roundFFScenario()`（5 个项目、24 个
// 会话、三种已定价模型 + 一个未定价模型、六种工具、两个共享路径）。这里按
// `data-lab-card` 逐卡取**元素截图**：卡高差异很大（星系 300 viewBox、心跳
// 140），整页截图只会把每张卡压成一条；逐卡取图才能让归档里每张图都读得清。
// 预算必须埋在 init script 里，否则跑道截图只有「未设周预算」的空态。
test.describe("截图归档 · 实验室", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: roundFFScenario() });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  const LAB_SHOTS: ReadonlyArray<readonly [string, string]> = [
    ["galaxy", V_LAB_GALAXY],
    ["terrain", V_LAB_TERRAIN],
    ["hall", V_LAB_HALL],
    ["treemap", V_LAB_TREEMAP],
    ["echo", V_LAB_ECHO],
    ["ribbon", V_LAB_RIBBON],
    ["flame", V_LAB_FLAME],
    ["sandbox", V_LAB_SANDBOX],
    ["network", V_LAB_NETWORK],
    ["footprint", V_LAB_FOOTPRINT],
    ["heartbeat", V_LAB_HEARTBEAT],
    ["runway", V_LAB_RUNWAY],
    ["scatter", V_LAB_SCATTER]
  ];

  for (const theme of ["light", "dark"] as const) {
    test(`实验室 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;

      await page.addInitScript(() => {
        localStorage.setItem(
          "cca-billing-plan",
          JSON.stringify({
            id: "max5",
            customLimitTokens: 88_000,
            customWeeklyLimitTokens: 500_000
          })
        );
      });

      await page.goto("/");
      await page.getByRole("tab", { name: "用量总览", exact: true }).click();
      await expect(page.locator("[data-probe='usage-progress']")).toBeVisible({ timeout: 15_000 });
      await page.getByRole("tab", { name: "实验室", exact: true }).click();
      // Round HH 起实验室第 11 张卡是「收工推演」（cutoff），视角数 10→11；
      // Issue #388 的项目流量河流图接在回声之后，视角数 16→17。
      await expect(page.getByText(/纳入统计 · 17 个视角/)).toBeVisible({ timeout: 15_000 });
      await expect(page.locator("[data-lab-card]")).toHaveCount(17);

      for (const [card, view] of LAB_SHOTS) {
        const locator = page.locator(`[data-lab-card="${card}"]`);
        // 元素截图会让 Playwright 自己滚动到可见；等一拍让布局与 SVG 稳定。
        await locator.evaluate((element) => element.scrollIntoView({ block: "center" }));
        await page.waitForTimeout(250);
        await locator.screenshot({
          path: path.join(OUT_DIR, `${view}-${theme}${suffix}.png`)
        });
      }
    });
  }
});

// Round GG（第五批十功能）：会话故事线 / 错误档案 / 项目季节 / 筛选栏。
// 夹具只装本轮的 13 份会话（独立场景，见 fixtures.ts 的注释）。
const V_GG_STORY = declareView("gg-story");
const V_GG_ARCHIVE = declareView("gg-archive");
const V_GG_SEASONS = declareView("gg-seasons");
const V_GG_QUERY = declareView("gg-query");

test.describe("截图归档 · Round GG 十功能", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: roundGGScenario() });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`Round GG · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;
      const shot = async (view: string) => {
        await settleImages(page);
        await page.screenshot({ path: path.join(OUT_DIR, `${view}-${theme}${suffix}.png`) });
      };
      const center = (locator: ReturnType<Page["locator"]>) =>
        locator.evaluate((element) => element.scrollIntoView({ block: "center" }));

      await page.addInitScript(() => {
        localStorage.setItem("cca-billing-plan", JSON.stringify({ id: "max5" }));
      });

      await page.goto("/");
      await page.getByRole("tab", { name: "用量总览" }).click();
      await expect(page.locator("[data-probe='usage-progress']")).toBeVisible({ timeout: 15_000 });
      await page.waitForTimeout(300);

      // G1 会话故事线：展开今天那一条，露出当天的两个会话。
      await page.locator("[data-probe='story-day']").first().click();
      await center(page.locator("[data-probe='story-log']"));
      await page.waitForTimeout(200);
      await shot(V_GG_STORY);

      // G8 项目季节：两张卡片上的四季度条与「Q4 最重」。
      await center(page.locator("[data-probe='cards-root']"));
      await page.waitForTimeout(200);
      await shot(V_GG_SEASONS);

      // G5 错误档案：错误档内的第二 tab。
      await page.getByRole("tab", { name: "错误", exact: true }).click();
      await page.getByRole("tab", { name: "档案" }).click();
      await expect(page.locator("[data-probe='archive-row']")).toHaveCount(2);
      await page
        .locator("[data-probe='error-archive']")
        .getByRole("button", { name: /^展开/ })
        .first()
        .click();
      await expect(page.locator("[data-probe='archive-detail']")).toHaveCount(1);
      await center(page.locator("[data-probe='error-archive']"));
      await page.waitForTimeout(200);
      await shot(V_GG_ARCHIVE);

      // G2 会话筛选：展开筛选栏并选「有失败」，侧栏只剩 4 个会话。
      await page.getByRole("tab", { name: "会话分析" }).click();
      await page.locator("[data-probe='session-query-toggle']").click();
      await page.getByLabel("错误").selectOption("has");
      await expect(sessionItems(page)).toHaveCount(4);
      await shot(V_GG_QUERY);
    });
  }
});


// Round HH（第六批十功能）：三件事条 / 模型 A-B / 对话节奏 / 空态引导。
// 夹具只装本轮的 12 份会话（独立场景）；空态另用「目录可读但没有会话」的短场景。
const V_HH_BRIEFING = declareView("hh-briefing");
const V_HH_SEESAW = declareView("hh-seesaw");
const V_HH_RHYTHM = declareView("hh-rhythm");
const V_HH_EMPTY = declareView("hh-empty");

test.describe("截图归档 · Round HH 十功能", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: roundHHScenario() });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`Round HH · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;
      const shot = async (view: string) => {
        await settleImages(page);
        await page.screenshot({ path: path.join(OUT_DIR, `${view}-${theme}${suffix}.png`) });
      };
      const center = (locator: ReturnType<Page["locator"]>) =>
        locator.evaluate((element) => element.scrollIntoView({ block: "center" }));

      await page.addInitScript(() => {
        localStorage.setItem(
          "cca-billing-plan",
          JSON.stringify({ id: "custom", customLimitTokens: 1_500_000 })
        );
        localStorage.setItem("cca-usage-range", "90");
      });

      await page.goto("/");
      await page.getByRole("tab", { name: "用量总览" }).click();
      await expect(page.locator("[data-probe='usage-progress']")).toBeVisible({ timeout: 15_000 });
      await page.waitForTimeout(300);

      // H1 三件事：预算 / 异常日 / 错误，三条固定宽度。
      await expect(page.locator("[data-probe='briefing-item']")).toHaveCount(3);
      await center(page.locator("[data-probe='briefing']"));
      await page.waitForTimeout(200);
      await shot(V_HH_BRIEFING);

      // H2 模型 A-B：按月的两条线。
      await center(page.locator("[data-probe='model-seesaw']"));
      await page.waitForTimeout(200);
      await shot(V_HH_SEESAW);

      // H4 对话节奏：打开四次提问的会话，切到重放档。
      await page.getByRole("tab", { name: "会话分析" }).click();
      await sessionItems(page).filter({ hasText: "早上第一段" }).first().click();
      await expect(page.getByRole("tab", { name: "日志视图" })).toBeVisible();
      await page.getByRole("tab", { name: "重放" }).click();
      await expect(page.locator("[data-probe='rhythm']")).toBeVisible();
      await center(page.locator("[data-probe='rhythm']"));
      await page.waitForTimeout(200);
      await shot(V_HH_RHYTHM);
    });
  }
});

test.describe("截图归档 · Round HH 空态", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({
    scenario: defaultScenario({ files: { "/Users/e2e/.claude/projects/placeholder.txt": "" } })
  });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`Round HH 空态 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;
      await page.goto("/");
      await page.getByRole("tab", { name: "用量总览" }).click();
      await expect(page.locator("[data-probe='empty-steps']")).toBeVisible({ timeout: 15_000 });
      await settleImages(page);
      await page.screenshot({ path: path.join(OUT_DIR, `${V_HH_EMPTY}-${theme}${suffix}.png`) });
    });
  }
});

// Round II（第七批十功能）：会话形状 / 工作日对照 / 多选对照 / 提问画像。
// 夹具只装本轮的 9 份会话（独立场景）。
const V_II_SHAPE = declareView("ii-shape");
const V_II_WEEKDAY = declareView("ii-weekday");
const V_II_COMPARE = declareView("ii-compare");
const V_II_PROFILE = declareView("ii-profile");

test.describe("截图归档 · Round II 十功能", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: roundIIScenario() });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`Round II · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;
      const shot = async (view: string) => {
        await settleImages(page);
        await page.screenshot({ path: path.join(OUT_DIR, `${view}-${theme}${suffix}.png`) });
      };
      const center = (locator: ReturnType<Page["locator"]>) =>
        locator.evaluate((element) => element.scrollIntoView({ block: "center" }));

      await page.goto("/");
      await page.getByRole("tab", { name: "用量总览" }).click();
      await expect(page.locator("[data-probe='usage-progress']")).toBeVisible({ timeout: 15_000 });
      await page.waitForTimeout(300);

      // I1 会话形状（时长档）：五桶直方图 + 中位读数。
      await center(page.locator("[data-probe='session-shape']"));
      await page.waitForTimeout(200);
      await shot(V_II_SHAPE);

      await page.getByRole("tab", { name: "实验室" }).click();
      await expect(page.locator("[data-probe='lab-view']")).toBeVisible({ timeout: 15_000 });

      // I2 工作日 vs 周末：两行对照。
      await center(page.locator("[data-probe='workday-split']"));
      await page.waitForTimeout(200);
      await shot(V_II_WEEKDAY);

      // I4 多选对照：模型维度选满三个，表里三行、占比可见。
      await page.getByRole("tab", { name: "模型" }).click();
      await expect(page.locator("[data-probe='multi-chip']")).toHaveCount(3);
      await page.locator("[data-probe='multi-chip']").nth(2).click();
      await expect(page.locator("[data-probe='multi-row']")).toHaveCount(3);
      await center(page.locator("[data-probe='multi-compare']"));
      await page.waitForTimeout(200);
      await shot(V_II_COMPARE);

      // I5 提问画像：三指标 + 长度迷你条。
      await center(page.locator("[data-probe='prompt-profile']"));
      await page.waitForTimeout(200);
      await shot(V_II_PROFILE);
    });
  }
});

// 开箱体验（Issue #306）：没有会话目录时的欢迎层，以及「先看演示数据」的模式。
// 场景刻意让 `~/.claude/projects` 不存在——欢迎层是这两个视图的主角，真实数据
// 会把它们顶掉。演示模式由欢迎层的按钮进入，走的正是用户会走的那条路径。
test.describe("截图归档 · 开箱体验", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: defaultScenario({ files: { "/Users/e2e/notes.txt": "" } }) });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`开箱体验 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;
      const shot = async (view: string) => {
        await settleImages(page);
        await page.screenshot({ path: path.join(OUT_DIR, `${view}-${theme}${suffix}.png`) });
      };

      await page.goto("/");
      await expect(page.locator("[data-probe='claude-root-gate']")).toBeVisible();
      await shot(V_ONBOARDING_GATE);

      await page.getByRole("button", { name: "先看演示数据" }).click();
      await expect(page.locator("[data-probe='demo-badge']")).toBeVisible();
      await page.getByRole("tab", { name: "用量总览" }).click();
      await expect(page.getByText("Tokens 总量").first()).toBeVisible({ timeout: 15_000 });
      await page.waitForTimeout(300);
      await shot(V_DEMO_MODE);
    });
  }
});

// 数据故事（Chronicle，Issue #313）：整页叙事，需要窗口内真有数据才画得出章节。
// 默认场景的夹具日期是固定的，跑在窗口外会得到空故事，所以这里整体平移到
// 「最新活动在昨天」——与 billing-window 用的是同一套场景构造。
test.describe("截图归档 · 数据故事", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: recentActivityScenario() });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`数据故事 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;

      await page.goto("/");
      await page.getByRole("tab", { name: "用量总览" }).click();
      await page.getByRole("tab", { name: "故事" }).click();
      await expect(page.getByRole("region", { name: "数据故事" })).toBeVisible({
        timeout: 15_000
      });
      await expect(page.locator("[data-chapter-id]").first()).toBeVisible();
      await page.waitForTimeout(300);
      await settleImages(page);
      await page.screenshot({ path: path.join(OUT_DIR, `${V_CHRONICLE}-${theme}${suffix}.png`) });
    });
  }
});

// 项目记忆（Project Memory，Issue #317）：按项目收口的档案页。夹具用 Round DD——
// 它锚定「现在」且带 Bash / Edit / Read，命令、热文件与坑三块都有内容。
test.describe("截图归档 · 项目记忆", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: roundDDScenario() });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`项目记忆 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;

      await page.goto("/");
      await page.getByRole("tab", { name: "用量总览" }).click();
      await page.getByRole("tab", { name: "项目", exact: true }).click();
      await expect(page.getByRole("region", { name: "项目记忆" })).toBeVisible({
        timeout: 15_000
      });
      await page.waitForTimeout(300);
      await settleImages(page);
      await page.screenshot({ path: path.join(OUT_DIR, `${V_MEMORY}-${theme}${suffix}.png`) });
    });
  }
});

// 项目接续（Project Handoff，Issue #397）：项目档里接在切换条之后、记忆卡之前
// 的那张卡。夹具用 `handoffScenario()`——handoff 项目 13 次会话（主序列覆盖
// 同日 2 小时 / 次日 22 小时 / 3 天后 / 2 天后四种间隔、四种末动作、一对命中与
// 一对未命中回声），solo 项目 1 次会话。默认选中的是最近有会话的 handoff 项目，
// 与同档的记忆卡共用同一个 `activeKey`。
//
// 取景是一张**元素截图**而不是视口截图：卡片高度随节点与读数区走，整页截图
// 会把它压扁在首屏里；这张图要能独立验收轨道节点、间隔文案、回声空心圆、
// 选中态与下方读数区。
//
// 窗口收到「近 7 天」：13 个节点里只有 5 个落在窗内，整条轨道因此完整入画
// （没有半个节点被裁），四种间隔文案仍全部在场。随后**点选命中回声的节点**
// ——默认选中的是最新节点（未命中，读数 0%），而这张基线要展示的正是本卡
// 的核心：非零重合百分比与首尾两行引文。
test.describe("截图归档 · 项目接续", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.use({ scenario: handoffScenario() });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`项目接续 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;

      await page.goto("/");
      await page.getByRole("tab", { name: "用量总览" }).click();
      await page.getByRole("tab", { name: "项目", exact: true }).click();
      const card = page.getByRole("region", { name: "项目接续" });
      await expect(card).toBeVisible({ timeout: 15_000 });

      // 近 7 天：handoff 项目只剩主序列 5 次会话，轨道一屏放得下。
      await page
        .getByRole("tablist", { name: "时间范围" })
        .getByRole("tab", { name: "近 7 天" })
        .click();
      await expect(card.locator("[data-handoff-node]")).toHaveCount(5);

      // 选中命中回声的节点：读数区才会给出非零百分比与首/尾引文。
      const hitNode = card
        .locator("[data-handoff-node]")
        .filter({ has: page.locator("[data-handoff-echo]") });
      await expect(hitNode).toHaveCount(1);
      await hitNode.click();
      // 点击后指针停在该节点上，`:hover` 的中性边框会盖掉选中态的左缘强调色
      // （`.node:hover` 特异性高于 `.nodeSelected`）。先把指针移开，截到的才是
      // 「已选中、未悬停」的常态。
      await page.mouse.move(0, 0);
      await expect(hitNode).toHaveAttribute("data-handoff-selected", "");
      await expect(card.locator('[data-probe="handoff-echo-line"]')).toContainText(
        "达到阈值 55%"
      );
      await expect(card.locator('[data-probe="handoff-opening"]')).toContainText(
        "导出按钮的禁用态修好之后"
      );
      await expect(card.locator('[data-probe="handoff-closing"]')).toContainText(
        "测试补完了"
      );

      // 元素截图会让 Playwright 自己滚动到可见；5 个节点时轨道不需要横向滚动，
      // 归零一次防止残留的 scrollLeft 把首节点裁掉。
      await card.locator('[data-probe="handoff-track"]').evaluate((element) => {
        const scroller = element.parentElement;
        if (scroller) scroller.scrollLeft = 0;
      });
      await card.evaluate((element) => element.scrollIntoView({ block: "center" }));
      await page.waitForTimeout(300);
      await settleImages(page);
      await card.screenshot({
        path: path.join(OUT_DIR, `${V_MEMORY_HANDOFF}-${theme}${suffix}.png`)
      });
    });
  }
});

// 个性化强调色（Issue #322）：在设置抽屉里选中「紫罗兰」，整页截图要能同时
// 看到选择器的选中态与页面主按钮 / 选中态换色——只截控件本身证明不了「已生效」。
const V_ACCENT = declareView("accent");

test.describe("截图归档 · 强调色", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`强调色 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;

      await page.goto("/");
      await expect(page.getByLabel("会话列表", { exact: true })).toBeVisible({ timeout: 15_000 });
      await page.getByRole("button", { name: "设置" }).click();
      const panel = page.getByRole("region", { name: "设置" });
      await expect(panel).toBeVisible();
      await panel
        .getByRole("group", { name: "强调色" })
        .getByRole("button", { name: "紫罗兰" })
        .click();
      await expect(page.locator("html")).toHaveAttribute("data-accent", "violet");
      // 点击选项时浏览器可能为聚焦把面板滚走几行；归档图要的是面板从标题开始的构图。
      await panel.evaluate((el) => {
        el.scrollTop = 0;
      });
      await page.waitForTimeout(250);
      await settleImages(page);
      await page.screenshot({ path: path.join(OUT_DIR, `${V_ACCENT}-${theme}${suffix}.png`) });
    });
  }
});

// 时间胶囊（Issue #325）：卡片只在「去年同日 / 上月同日 / 100 天前」有记录时出现，
// 所以截图夹具必须相对现在构造一条 100 天前的会话。
test.describe("截图归档 · 时间胶囊", () => {
  test.skip(!process.env.SCREENSHOTS, "设置 SCREENSHOTS=1 才生成，CI 不跑");

  const DAY = 86_400_000;
  const at = Date.now() - 100 * DAY;
  const iso = new Date(at).toISOString();
  const jsonl =
    JSON.stringify({
      type: "user",
      sessionId: "capsule-shot",
      cwd: "/repo/capsule",
      uuid: "capsule-shot-u",
      parentUuid: null,
      timestamp: iso,
      version: "2.1.0",
      message: { role: "user", content: "一百天前的那次调试" }
    }) +
    "\n" +
    JSON.stringify({
      type: "assistant",
      sessionId: "capsule-shot",
      cwd: "/repo/capsule",
      uuid: "capsule-shot-a",
      parentUuid: "capsule-shot-u",
      timestamp: new Date(at + 30_000).toISOString(),
      version: "2.1.0",
      message: {
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "text", text: "好" }],
        usage: {
          input_tokens: 1200,
          output_tokens: 300,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0
        }
      }
    }) +
    "\n";

  // 近期数据（平移后的默认场景）保证页面本身是「正常使用」的样子；
  // 额外那条 100 天前的记录才是胶囊的来源。只放后者会让整页 KPI 全 0。
  const base = recentActivityScenario();
  test.use({
    scenario: {
      ...base,
      files: {
        ...base.files,
        "/Users/e2e/.claude/projects/-repo-capsule/capsule-shot.jsonl": jsonl
      }
    }
  });

  test.beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const theme of ["light", "dark"] as const) {
    test(`时间胶囊 · ${theme}`, async ({ page }) => {
      await useTheme(page, theme);
      const engine = test.info().project.name;
      const suffix = engine === "chromium" ? "" : `-${engine}`;

      await page.goto("/");
      await page.getByRole("tab", { name: "用量总览" }).click();
      await expect(page.locator("[data-probe='time-capsule']")).toBeVisible({
        timeout: 15_000
      });
      await page.waitForTimeout(300);
      await settleImages(page);
      await page.screenshot({ path: path.join(OUT_DIR, `${V_CAPSULE}-${theme}${suffix}.png`) });
    });
  }
});
