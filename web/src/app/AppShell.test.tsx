import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AppShell } from "./AppShell";
import { resetKioskForTest } from "./KioskMode";
import { resetFontScaleForTest } from "../features/settings/fontScale";
import { RECENT_SESSIONS_STORAGE_KEY } from "../features/sessions/recentSessions";
import { SAVED_SEARCHES_KEY } from "../features/search/savedSearches";
import type { Bridges } from "../api/types";

beforeEach(() => {
  window.localStorage.clear();
  resetKioskForTest(false);
  resetFontScaleForTest(1);
  delete document.documentElement.dataset.kiosk;
});

const bridges = {
  fs: {
    homeDir: vi.fn(async () => "/home/tester"),
    appDataDir: vi.fn(async () => "/app-data"),
    // 开箱自检（ClaudeRootGate）要求根目录里至少有一个 .jsonl 才放行；
    // 给一份最小的假会话，模板才不会被引导层整个替换掉。
    readDir: vi.fn(async (target: string) =>
      target === "/home/tester/.claude/projects"
        ? [{ name: "-repo-demo", is_dir: true, is_file: false }]
        : [{ name: "session.jsonl", is_dir: false, is_file: true }]
    ),
    readText: vi.fn(async () => "{}"),
    readHead: vi.fn(async () => "{}"),
    writeText: vi.fn(async () => undefined),
    stat: vi.fn(async () => ({ is_file: true, size: 1, mtime_ms: 1 }))
  },
  events: { onSessionImport: vi.fn(async () => () => undefined) },
  monitor: { monitorPort: vi.fn(async () => 8090), pingMonitor: vi.fn(async () => true) },
  clipboard: { writeText: vi.fn(async () => undefined) },
  updater: {
    appVersion: vi.fn(async () => "0.0.0-test"),
    checkUpdates: vi.fn(async () => ({ available: false, currentVersion: "0.0.0-test" })),
    relaunch: vi.fn(async () => undefined)
  }
} as unknown as Bridges;

/**
 * 切到监控标签、进入「外部仪表盘」子视图并打开面板。Issue #203 起默认档是
 * 原生「脉搏」，而且面板不再在挂载时自动探测，所以「仪表盘已经内嵌」这件事
 * 之前必须先把子视图切过去、再点一次「打开监控」。
 */
async function openMonitor(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("tab", { name: "实时监控" }));
  // 主页面按路由懒加载：切标签后页面代码才到，档位控件不在同一帧里。
  await user.click(await screen.findByRole("tab", { name: "外部仪表盘（需本机服务）" }));
  await user.click(await screen.findByRole("button", { name: "打开监控" }));
  await screen.findByTitle("实时监控仪表盘");
}

test("顶栏版本徽章显示真实版本并可点击复制", async () => {
  const user = userEvent.setup();
  render(<AppShell bridges={bridges} />);

  // 版本取自 Rust 的 package_info（mock 桩为非零值），是升级生效的第一眼证据
  const badge = await screen.findByRole("button", { name: /当前版本 v0\.0\.0-test/ });
  expect(badge).toBeInTheDocument();
  // 版本号里带 `-` 即为先行版：徽章显式标 Beta，一眼区分装的是哪种渠道。
  // Issue #339：Beta 只出现一次——版本号去掉 `-test` 后缀，完整版本留在可访问名与复制内容里。
  expect(within(badge).getByText("Beta")).toBeInTheDocument();
  expect(badge.textContent).toBe("v0.0.0Beta");

  await user.click(badge);
  await waitFor(() =>
    expect(bridges.clipboard.writeText).toHaveBeenCalledWith("CC Analyzer v0.0.0-test")
  );
});

test("⌘K 唤起命令面板，Esc 关闭；顶栏按钮仍可直接打开全局搜索", async () => {
  const user = userEvent.setup();
  render(<AppShell bridges={bridges} />);

  // 快捷键打开：对话框出现且焦点在输入框。
  // jsdom 里 userEvent 的修饰键链路到不了 window 级监听，直接派发。
  fireEvent.keyDown(window, { key: "k", metaKey: true });
  const dialog = screen.getByRole("dialog", { name: "命令面板" });
  expect(dialog).toBeInTheDocument();
  expect(screen.getByLabelText("搜索命令")).toHaveFocus();

  // Esc 关闭
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog", { name: "命令面板" })).not.toBeInTheDocument();

  // 全局搜索自己的入口没有被拿走：顶栏按钮照旧直接开面板。
  await user.click(screen.getByRole("button", { name: "全局搜索" }));
  expect(screen.getByRole("dialog", { name: "全局搜索" })).toBeInTheDocument();
});

// 与上一条同类：整页挂载 + 路由级懒加载 chunk 首次到位，默认 5s 不够。
test(
  "命令面板过滤后用 Enter 执行：直接切到用量总览",
  async () => {
  const user = userEvent.setup();
  render(<AppShell bridges={bridges} />);

  fireEvent.keyDown(window, { key: "k", metaKey: true });
  const input = screen.getByLabelText("搜索命令");
  await user.type(input, "用量");
  // 结果必须收在面板自己的作用域里：页面背后的会话列表（H3 排序控件）
  // 也是 listbox，全页 `getAllByRole("option")` 会先撞上它。
  const palette = screen.getByRole("dialog", { name: "命令面板" });
  // 「用量总览」是前缀命中，排在「导出用量快照」之前。
  expect(within(palette).getAllByRole("option")[0]).toHaveTextContent("用量总览");
  await user.keyboard("{Enter}");
  // 执行完就关：面板不该盖住它刚切过去的页面。
  expect(screen.queryByRole("dialog", { name: "命令面板" })).not.toBeInTheDocument();
  expect(localStorage.getItem("cca-workspace-tab")).toBe("usage");
  // 用量页是路由级懒加载：首次进入要等它的 chunk 到位（测试环境里首次
  // transform 也比一次同步渲染慢）。全量并行下 5s 会被 CPU 争用吃掉，
  // 给足超时；Issue #487 后用量页又多了一批成本面板订阅，整页挂载成本
  // 略增，用例级超时放宽到 30s。
  expect(
    await screen.findByRole("region", { name: "用量总览" }, { timeout: 30_000 })
  ).toBeInTheDocument();
  },
  30_000
);

test("设置里开大屏模式：根容器带上 data-kiosk，Esc 退出", async () => {
  const user = userEvent.setup();
  render(<AppShell bridges={bridges} />);

  await user.click(screen.getByRole("button", { name: "设置" }));
  await user.click(screen.getByRole("checkbox", { name: "启用大屏模式" }));

  const root = document.querySelector('[data-probe="kiosk-root"]');
  expect(root).toHaveAttribute("data-kiosk", "on");
  expect(document.documentElement.dataset.kiosk).toBe("on");
  expect(localStorage.getItem("cca-kiosk")).toBe("on");

  // 设置浮层随大屏一起收起：顶栏（连同唯一的「设置」按钮）已经藏了。
  // 用元素选择器而不是 getByLabelText：按钮的 aria-label 也是「设置」，
  // 按标签查会撞上它，测不到浮层是否真的关掉。
  expect(document.querySelector('section[aria-label="设置"]')).toBeNull();

  // 现在一次 Esc 就能退出，并把字号还回去。
  fireEvent.keyDown(window, { key: "Escape" });
  expect(root).not.toHaveAttribute("data-kiosk");
  expect(document.documentElement.dataset.kiosk).toBeUndefined();
});

test(
  "搜索框内 Esc 先清空搜索、不退出大屏；搜索为空时再按 Esc 才退出大屏",
  async () => {
    const user = userEvent.setup();
    render(<AppShell bridges={bridges} />);
    const search = await screen.findByRole(
      "textbox",
      { name: "搜索会话" },
      { timeout: 30_000 }
    );

    await user.click(screen.getByRole("button", { name: "设置" }));
    await user.click(screen.getByRole("checkbox", { name: "启用大屏模式" }));
    const root = document.querySelector('[data-probe="kiosk-root"]');
    expect(root).toHaveAttribute("data-kiosk", "on");

    act(() => search.focus());
    await user.type(search, "deploy");
    await user.keyboard("{Escape}");
    expect(search).toHaveValue("");
    expect(search).toHaveFocus();
    // 第一次 Esc 被搜索框消费，不连带退出大屏。
    expect(root).toHaveAttribute("data-kiosk", "on");

    // 搜索已空：Esc 不被拦截，回到全局行为退出大屏。
    await user.keyboard("{Escape}");
    expect(root).not.toHaveAttribute("data-kiosk");
  },
  30_000
);

test("switches analyzer and monitor tabs", async () => {
  const user = userEvent.setup();
  render(<AppShell bridges={bridges} />);

  expect(screen.getByRole("tab", { name: "会话分析", selected: true })).toBeInTheDocument();
  await user.click(screen.getByRole("tab", { name: "实时监控" }));
  expect(screen.getByRole("tab", { name: "实时监控", selected: true })).toBeInTheDocument();
  expect(localStorage.getItem("cca-workspace-tab")).toBe("monitor");
});

test(
  "switches to the usage overview tab and persists the choice",
  async () => {
    const user = userEvent.setup();
    render(<AppShell bridges={bridges} />);

    await user.click(screen.getByRole("tab", { name: "用量总览" }));
    expect(screen.getByRole("tab", { name: "用量总览", selected: true })).toBeInTheDocument();
    expect(localStorage.getItem("cca-workspace-tab")).toBe("usage");
    // 假目录里有一份会话，页面进仪表盘而不是空态。懒加载页面给足首次到达时间；
    // 全量 12 路并行时 5s 会被 jsdom 的整页挂载吃掉（Issue #487 后页面更重）。
    expect(
      await screen.findByRole("region", { name: "用量总览" }, { timeout: 20_000 })
    ).toBeInTheDocument();
  },
  20_000
);

test("falls back to the analyzer when the stored tab is unknown", () => {
  window.localStorage.setItem("cca-workspace-tab", "bogus");
  render(<AppShell bridges={bridges} />);

  expect(screen.getByRole("tab", { name: "会话分析", selected: true })).toBeInTheDocument();
});

test("监控默认停在脉搏档，并持久化子视图选择", async () => {
  const user = userEvent.setup();
  render(<AppShell bridges={bridges} />);

  await user.click(screen.getByRole("tab", { name: "实时监控" }));
  // 挂载即渲染原生脉搏（不探测外部服务）。页面是懒加载的，等它到达再断言。
  await waitFor(() =>
    expect(document.querySelector('[data-probe="pulse-page"]')).not.toBeNull()
  );
  expect(localStorage.getItem("cca-monitor-view")).toBe("pulse");

  await user.click(await screen.findByRole("tab", { name: "监控台" }));
  expect(localStorage.getItem("cca-monitor-view")).toBe("console");

  await user.click(await screen.findByRole("tab", { name: "外部仪表盘（需本机服务）" }));
  expect(localStorage.getItem("cca-monitor-view")).toBe("dashboard");
});

test("未知的监控子视图存值回落到脉搏", async () => {
  const user = userEvent.setup();
  window.localStorage.setItem("cca-monitor-view", "bogus");
  render(<AppShell bridges={bridges} />);

  await user.click(screen.getByRole("tab", { name: "实时监控" }));
  expect(await screen.findByRole("tab", { name: "脉搏", selected: true })).toBeInTheDocument();
});

test("已保存的监控台子视图会被恢复", async () => {
  const user = userEvent.setup();
  window.localStorage.setItem("cca-monitor-view", "console");
  render(<AppShell bridges={bridges} />);

  await user.click(screen.getByRole("tab", { name: "实时监控" }));
  expect(await screen.findByRole("tab", { name: "监控台", selected: true })).toBeInTheDocument();
});

test("浮窗态（脉搏档）收起顶栏、换成可拖动的细头，退出后恢复", async () => {
  const user = userEvent.setup();
  const exitFloatMode = vi.fn(async () => undefined);
  const enterFloatMode = vi.fn(async () => undefined);
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  render(
    <AppShell
      bridges={
        {
          ...bridges,
          custom: { enterFloatMode, exitFloatMode }
        } as unknown as Bridges
      }
    />
  );

  await user.click(screen.getByRole("tab", { name: "实时监控" }));
  // 默认就是脉搏档：页头的「悬浮」按钮直接可点。页面代码懒加载，等它到达。
  await user.click(await screen.findByRole("button", { name: "悬浮" }));

  // 进浮窗 = 窗口命令 + 版式切换，缺一不可（2026-10-15 真机门禁抓到过
  // 「只切版式、窗口没变」的那一版）。
  await waitFor(() =>
    expect(enterFloatMode).toHaveBeenCalledWith({
      ...viewport
    })
  );

  // 整条顶栏被细头替换：工作区分段标签消失。
  expect(screen.queryByRole("tab", { name: "实时监控" })).not.toBeInTheDocument();
  const head = document.querySelector('[data-probe="pulse-float-head"]')!;
  expect(head).not.toBeNull();
  expect(head.getAttribute("data-tauri-drag-region")).toBe("deep");
  expect(head.textContent).toContain("实时脉搏");

  await user.click(screen.getByRole("button", { name: "退出浮窗" }));
  expect(exitFloatMode).toHaveBeenCalledTimes(1);
  await waitFor(() =>
    expect(document.querySelector('[data-probe="pulse-float-head"]')).toBeNull()
  );
  // 顶栏回来。
  expect(screen.getByRole("tab", { name: "实时监控" })).toBeInTheDocument();
});

test("进入浮窗失败时保持常规窗口版式", async () => {
  const user = userEvent.setup();
  const enterFloatMode = vi.fn(async () => {
    throw new Error("float enter failed");
  });
  render(
    <AppShell
      bridges={
        {
          ...bridges,
          custom: { enterFloatMode, exitFloatMode: vi.fn(async () => undefined) }
        } as unknown as Bridges
      }
    />
  );

  await user.click(screen.getByRole("tab", { name: "实时监控" }));
  await user.click(await screen.findByRole("button", { name: "悬浮" }));

  await waitFor(() => expect(enterFloatMode).toHaveBeenCalledTimes(1));
  expect(screen.getByRole("tab", { name: "实时监控" })).toBeInTheDocument();
  expect(document.querySelector('[data-probe="pulse-float-head"]')).toBeNull();
});

test("退出浮窗失败时保持浮窗版式，便于重试", async () => {
  const user = userEvent.setup();
  const exitFloatMode = vi.fn(async () => {
    throw new Error("float exit failed");
  });
  render(
    <AppShell
      bridges={
        {
          ...bridges,
          custom: { enterFloatMode: vi.fn(async () => undefined), exitFloatMode }
        } as unknown as Bridges
      }
    />
  );

  await user.click(screen.getByRole("tab", { name: "实时监控" }));
  await user.click(await screen.findByRole("button", { name: "悬浮" }));
  await screen.findByRole("button", { name: "退出浮窗" });
  await user.click(screen.getByRole("button", { name: "退出浮窗" }));

  await waitFor(() => expect(exitFloatMode).toHaveBeenCalledTimes(1));
  expect(document.querySelector('[data-probe="pulse-float-head"]')).not.toBeNull();
  expect(screen.queryByRole("tab", { name: "实时监控" })).not.toBeInTheDocument();
});

test("shows the float exit button only after the dashboard enters float mode", async () => {
  const user = userEvent.setup();
  const exitFloatMode = vi.fn(async () => undefined);
  render(
    <AppShell
      bridges={
        {
          ...bridges,
          custom: { enterFloatMode: vi.fn(async () => undefined), exitFloatMode }
        } as unknown as Bridges
      }
    />
  );

  expect(screen.queryByRole("button", { name: "退出浮窗" })).not.toBeInTheDocument();

  await openMonitor(user);
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "enter-float" },
        origin: "http://localhost:8090"
      })
    );
  });

  const exit = await screen.findByRole("button", { name: "退出浮窗" });
  await user.click(exit);

  expect(exitFloatMode).toHaveBeenCalledTimes(1);
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "退出浮窗" })).not.toBeInTheDocument()
  );
});

test("hides the float exit button when the bridge cannot leave float mode", async () => {
  const user = userEvent.setup();
  render(
    <AppShell
      bridges={
        {
          ...bridges,
          custom: { enterFloatMode: vi.fn(async () => undefined) }
        } as unknown as Bridges
      }
    />
  );

  await openMonitor(user);
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "enter-float" },
        origin: "http://localhost:8090"
      })
    );
  });

  expect(screen.queryByRole("button", { name: "退出浮窗" })).not.toBeInTheDocument();
});

test("opens and closes the threshold settings panel", async () => {
  const user = userEvent.setup();
  render(<AppShell bridges={bridges} />);

  await user.click(screen.getByRole("button", { name: "设置" }));
  expect(screen.getByRole("heading", { name: "设置" })).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "关闭" }));
  expect(screen.queryByRole("heading", { name: "设置" })).not.toBeInTheDocument();
});

/**
 * 错误事件行的握手（N1）：用量总览 → 错误档 → 点一条主链事件 → 切回会话
 * 分析、打开该会话并定位记录（详情面板出现）——「只能看不能跳」在这里红。
 */
// 渲染整个 AppShell + 跨「用量 / 错误 / 会话分析」三个视图的异步握手：
// 单跑 1–2s，全量并行（276 个文件、jsdom 建立 276 次）时 5s 默认超时不够。
// 显式放宽只作用于本用例，不动全局。
test(
  "错误档事件行跳回会话分析并定位记录",
  async () => {
  const user = userEvent.setup();

  // 夹具整体平移到「最新事件在 2 小时前」：窗口相对 Date.now()，不平移会掉出窗外。
  const here = path.dirname(fileURLToPath(import.meta.url));
  const fixtureText = readFileSync(
    path.join(here, "../features/usage/../../../tests/fixtures/error-session.jsonl"),
    "utf8"
  );
  const timestamps = [...fixtureText.matchAll(/"timestamp":"([^"]+)"/g)].map((match) =>
    Date.parse(match[1] as string)
  );
  const delta = Date.now() - 2 * 3_600_000 - Math.max(...timestamps);
  const shifted = fixtureText.replace(
    /"timestamp":"([^"]+)"/g,
    (_match, iso: string) => `"timestamp":${JSON.stringify(new Date(Date.parse(iso) + delta).toISOString())}`
  );

  const PROJECTS_ROOT = "/home/tester/.claude/projects";
  const fixturePath = `${PROJECTS_ROOT}/-repo-error-demo/error-session.jsonl`;
  const errorBridges = {
    ...bridges,
    fs: {
      ...bridges.fs,
      readDir: vi.fn(async (target: string) =>
        target === PROJECTS_ROOT
          ? [{ name: "-repo-error-demo", is_dir: true, is_file: false }]
          : [{ name: "error-session.jsonl", is_dir: false, is_file: true }]
      ),
      readText: vi.fn(async (target: string) => {
        if (target === fixturePath) return shifted;
        throw new Error(`文件不存在 ${target}`);
      }),
      readHead: vi.fn(async (target: string) => (target === fixturePath ? shifted : "")),
      stat: vi.fn(async () => ({
        is_file: true,
        size: shifted.length,
        mtime_ms: 1_700_000_000_000
      }))
    }
  } as unknown as Bridges;

  render(<AppShell bridges={errorBridges} />);

  await user.click(screen.getByRole("tab", { name: "用量总览" }));
  await screen.findByText(/纳入统计/, {}, { timeout: 15_000 });
  await user.click(screen.getByRole("tab", { name: "错误" }));

  const errorView = await screen.findByRole("region", { name: "跨会话错误分析" });
  expect(within(errorView).getByText(/全部 7 条 · 时间倒序/)).toBeInTheDocument();

  // 点主链的 Edit 失败事件 → 跳会话分析、开图、定位到记录（详情面板出现）。
  // 限定在「错误事件」面板内：错误聚类（F7）那一栏的行同样含这段文案。
  const eventList = within(errorView).getByRole("region", { name: "错误事件" });
  await user.click(within(eventList).getByRole("button", { name: /String to replace not found/ }));
  expect(screen.getByRole("tab", { name: /^会话分析$/ })).toHaveAttribute(
    "aria-selected",
    "true"
  );
  expect(await screen.findByRole("status", { name: "会话图状态" })).toHaveTextContent(
    "会话图已加载"
  );
  await waitFor(() =>
    expect(screen.getByRole("complementary", { name: "记录详情" })).toBeInTheDocument()
  );
  },
  15_000
);

test("? 唤起键盘速查卡，Esc 关闭，且不抢输入框里的问号", async () => {
  const user = userEvent.setup();
  render(<AppShell bridges={bridges} />);

  fireEvent.keyDown(window, { key: "?" });
  const sheet = screen.getByRole("dialog", { name: "键盘速查卡" });
  expect(sheet.getAttribute("aria-modal")).toBe("true");
  // 打开即接住焦点：键盘用户不该还要自己找入口。
  expect(document.activeElement).toBe(sheet);

  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog", { name: "键盘速查卡" })).not.toBeInTheDocument();

  // 输入框里打字不触发：命令面板的搜索框里按 `?` 是在输入问号，不是开卡。
  fireEvent.keyDown(window, { key: "k", metaKey: true });
  const input = screen.getByLabelText("搜索命令");
  fireEvent.keyDown(input, { key: "?" });
  expect(screen.queryByRole("dialog", { name: "键盘速查卡" })).not.toBeInTheDocument();
});

test("命令面板里能搜到「快捷键速查」并执行它", async () => {
  const user = userEvent.setup();
  render(<AppShell bridges={bridges} />);

  fireEvent.keyDown(window, { key: "k", metaKey: true });
  await user.type(screen.getByLabelText("搜索命令"), "速查");
  const palette = screen.getByRole("dialog", { name: "命令面板" });
  const first = within(palette).getAllByRole("option")[0];
  expect(first).toHaveTextContent("快捷键速查");
  await user.keyboard("{Enter}");

  // 面板先关、卡再开：两层浮层不该同时立在那儿。
  expect(screen.queryByRole("dialog", { name: "命令面板" })).not.toBeInTheDocument();
  expect(screen.getByRole("dialog", { name: "键盘速查卡" })).toBeInTheDocument();
});

// Issue #527：三个主页面按路由懒加载，一次用例里依次首次进入三页，
// 与既有「命令面板过滤后用 Enter 执行」同类，放宽用例级超时。
test(
  "⌘1/2/3 与 Ctrl+1/2/3 切换主页面并持久化",
  async () => {
    render(<AppShell bridges={bridges} />);
    await screen.findByRole("complementary", { name: "会话列表" }, { timeout: 30_000 });

    // ⌘2 → 用量总览
    fireEvent.keyDown(window, { key: "2", metaKey: true });
    expect(localStorage.getItem("cca-workspace-tab")).toBe("usage");
    expect(
      await screen.findByRole("region", { name: "用量总览" }, { timeout: 30_000 })
    ).toBeInTheDocument();

    // Ctrl+3 → 实时监控
    fireEvent.keyDown(window, { key: "3", ctrlKey: true });
    expect(localStorage.getItem("cca-workspace-tab")).toBe("monitor");
    await waitFor(
      () => expect(document.querySelector('[data-probe="pulse-page"]')).not.toBeNull(),
      { timeout: 30_000 }
    );

    // ⌘1 → 会话分析
    fireEvent.keyDown(window, { key: "1", metaKey: true });
    expect(localStorage.getItem("cca-workspace-tab")).toBe("analyzer");
    expect(
      await screen.findByRole("complementary", { name: "会话列表" }, { timeout: 30_000 })
    ).toBeInTheDocument();

    // 其余组合也走同一张表：Ctrl+2 → usage，⌘3 → monitor，Ctrl+1 → analyzer
    fireEvent.keyDown(window, { key: "2", ctrlKey: true });
    expect(localStorage.getItem("cca-workspace-tab")).toBe("usage");
    fireEvent.keyDown(window, { key: "3", metaKey: true });
    expect(localStorage.getItem("cca-workspace-tab")).toBe("monitor");
    fireEvent.keyDown(window, { key: "1", ctrlKey: true });
    expect(localStorage.getItem("cca-workspace-tab")).toBe("analyzer");
  },
  60_000
);

test("裸数字键与 Alt+数字不切页，AltGr 不误触", async () => {
  render(<AppShell bridges={bridges} />);
  await screen.findByRole("complementary", { name: "会话列表" }, { timeout: 30_000 });

  fireEvent.keyDown(window, { key: "2" });
  fireEvent.keyDown(window, { key: "3", metaKey: true, altKey: true });
  fireEvent.keyDown(window, { key: "2", ctrlKey: true, altKey: true });
  expect(localStorage.getItem("cca-workspace-tab")).toBe("analyzer");
});

test("浮层开着时按 ⌘2：先关浮层再切到用量总览", async () => {
  render(<AppShell bridges={bridges} />);

  fireEvent.keyDown(window, { key: "k", metaKey: true });
  expect(screen.getByRole("dialog", { name: "命令面板" })).toBeInTheDocument();

  fireEvent.keyDown(window, { key: "2", metaKey: true });
  // 浮层先收起，否则命令面板会盖住刚切过去的用量总览。
  expect(screen.queryByRole("dialog", { name: "命令面板" })).not.toBeInTheDocument();
  expect(localStorage.getItem("cca-workspace-tab")).toBe("usage");
  expect(
    await screen.findByRole("region", { name: "用量总览" }, { timeout: 30_000 })
  ).toBeInTheDocument();
}, 30_000);

test("大屏模式下仍可用 ⌘2 切页", async () => {
  const user = userEvent.setup();
  render(<AppShell bridges={bridges} />);

  await user.click(screen.getByRole("button", { name: "设置" }));
  await user.click(screen.getByRole("checkbox", { name: "启用大屏模式" }));
  expect(document.querySelector('[data-probe="kiosk-root"]')).toHaveAttribute("data-kiosk", "on");

  fireEvent.keyDown(window, { key: "2", metaKey: true });
  expect(localStorage.getItem("cca-workspace-tab")).toBe("usage");
  expect(
    await screen.findByRole("region", { name: "用量总览" }, { timeout: 30_000 })
  ).toBeInTheDocument();
}, 30_000);

test("`/` 聚焦会话搜索框并全选已有文本，不把斜杠打进输入框", async () => {
  render(<AppShell bridges={bridges} />);
  const search = await screen.findByRole(
    "textbox",
    { name: "搜索会话" },
    { timeout: 30_000 }
  );

  // 已有搜索词时按 `/`：全选便于直接重输；斜杠本身被 preventDefault 挡掉。
  fireEvent.change(search, { target: { value: "deploy" } });
  (document.activeElement as HTMLElement | null)?.blur();
  const event = createEvent.keyDown(window, { key: "/" });
  fireEvent(window, event);
  expect(event.defaultPrevented).toBe(true);
  expect(search).toHaveFocus();
  expect((search as HTMLInputElement).selectionStart).toBe(0);
  expect((search as HTMLInputElement).selectionEnd).toBe(6);
  expect(search).toHaveValue("deploy");
}, 30_000);

test("焦点在 input / textarea / contenteditable 内按 `/` 不抢，能正常输入", async () => {
  const user = userEvent.setup();
  render(<AppShell bridges={bridges} />);
  const search = await screen.findByRole(
    "textbox",
    { name: "搜索会话" },
    { timeout: 30_000 }
  );

  // 焦点已在搜索框内：不重复触发，斜杠照常输入。
  search.focus();
  const inputEvent = createEvent.keyDown(search, { key: "/" });
  fireEvent(search, inputEvent);
  expect(inputEvent.defaultPrevented).toBe(false);
  expect(search).toHaveFocus();
  await user.type(search, "a/b");
  expect(search).toHaveValue("a/b");

  const textarea = document.createElement("textarea");
  document.body.appendChild(textarea);
  textarea.focus();
  const textareaEvent = createEvent.keyDown(textarea, { key: "/" });
  fireEvent(textarea, textareaEvent);
  expect(textareaEvent.defaultPrevented).toBe(false);
  expect(textarea).toHaveFocus();

  const editable = document.createElement("div");
  editable.setAttribute("contenteditable", "true");
  editable.tabIndex = 0;
  document.body.appendChild(editable);
  editable.focus();
  const editableEvent = createEvent.keyDown(editable, { key: "/" });
  fireEvent(editable, editableEvent);
  expect(editableEvent.defaultPrevented).toBe(false);
  expect(editable).toHaveFocus();

  textarea.remove();
  editable.remove();
}, 30_000);

test("浮层开着时按 `/` 不抢", async () => {
  const user = userEvent.setup();
  render(<AppShell bridges={bridges} />);

  fireEvent.keyDown(window, { key: "k", metaKey: true });
  const commandInput = screen.getByLabelText("搜索命令");
  expect(commandInput).toHaveFocus();

  const event = createEvent.keyDown(window, { key: "/" });
  fireEvent(window, event);
  expect(event.defaultPrevented).toBe(false);
  expect(commandInput).toHaveFocus();
  expect(screen.getByRole("dialog", { name: "命令面板" })).toBeInTheDocument();

  await user.type(commandInput, "/");
  expect(commandInput).toHaveValue("/");
});

test(
  "非会话分析页按 `/`：先切回会话分析并聚焦搜索框",
  async () => {
    window.localStorage.setItem("cca-workspace-tab", "usage");
    render(<AppShell bridges={bridges} />);
    await screen.findByRole("region", { name: "用量总览" }, { timeout: 30_000 });

    fireEvent.keyDown(window, { key: "/" });
    expect(localStorage.getItem("cca-workspace-tab")).toBe("analyzer");

    // 会话分析页懒加载：等搜索框挂载后由 SessionList 消费聚焦请求。
    const search = await screen.findByRole(
      "textbox",
      { name: "搜索会话" },
      { timeout: 30_000 }
    );
    await waitFor(() => expect(search).toHaveFocus());
    expect(screen.getByRole("tab", { name: "会话分析", selected: true })).toBeInTheDocument();
  },
  45_000
);

test(
  "命令面板「最近」会话：空查询置顶、路径不进 DOM，Enter 切回分析页并打开会话",
  async () => {
    const user = userEvent.setup();
    const sessionPath = "/home/tester/.claude/projects/-repo-demo/session.jsonl";
    window.localStorage.setItem(
      RECENT_SESSIONS_STORAGE_KEY,
      JSON.stringify({
        entries: [
          {
            path: sessionPath,
            title: "最近打开的会话",
            projectLabel: "repo-demo",
            openedAt: Date.now()
          }
        ]
      })
    );
    render(<AppShell bridges={bridges} />);
    await screen.findByRole("complementary", { name: "会话列表" }, { timeout: 30_000 });

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const palette = screen.getByRole("dialog", { name: "命令面板" });
    const options = within(palette).getAllByRole("option");
    expect(options[0]).toHaveTextContent("最近打开的会话");
    expect(options[0]).toHaveTextContent("repo-demo");
    expect(
      palette.querySelector('[data-probe="palette-group"][data-group="最近"]')
    ).not.toBeNull();
    // path 只作打开参数，绝不渲染进 DOM。
    expect(palette.textContent).not.toContain(sessionPath);
    expect(palette.textContent).not.toContain(".claude/projects");

    await user.keyboard("{Enter}");
    expect(screen.queryByRole("dialog", { name: "命令面板" })).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "会话分析", selected: true })).toBeInTheDocument();
    await waitFor(
      () =>
        expect(screen.getByRole("status", { name: "会话图状态" })).toHaveTextContent(
          "会话图已加载"
        ),
      { timeout: 15_000 }
    );
  },
  45_000
);

test(
  "命令面板「用量：错误」直达错误子视图",
  async () => {
    const user = userEvent.setup();
    render(<AppShell bridges={bridges} />);

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    await user.type(screen.getByLabelText("搜索命令"), "错误");
    const palette = screen.getByRole("dialog", { name: "命令面板" });
    const first = within(palette).getAllByRole("option")[0];
    expect(first).toHaveTextContent("用量：错误");
    expect(first).not.toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Enter}");

    expect(screen.getByRole("tab", { name: "用量总览", selected: true })).toBeInTheDocument();
    expect(
      await screen.findByRole("region", { name: "用量总览" }, { timeout: 30_000 })
    ).toBeInTheDocument();
    await waitFor(
      () =>
        expect(screen.getByRole("tab", { name: "错误" })).toHaveAttribute(
          "aria-selected",
          "true"
        ),
      { timeout: 15_000 }
    );
    expect(
      await screen.findByRole("region", { name: "跨会话错误分析" }, { timeout: 15_000 })
    ).toBeInTheDocument();
    expect(localStorage.getItem("cca-usage-view")).toBe("errors");
  },
  45_000
);

test("命令面板「保存的搜索」执行后打开全局搜索并预填 query", async () => {
  const user = userEvent.setup();
  window.localStorage.setItem(
    SAVED_SEARCHES_KEY,
    JSON.stringify([{ name: "构建排查", query: "构建失败", addedAt: 1 }])
  );
  render(<AppShell bridges={bridges} />);

  fireEvent.keyDown(window, { key: "k", metaKey: true });
  await user.type(screen.getByLabelText("搜索命令"), "保存的搜索");
  const palette = screen.getByRole("dialog", { name: "命令面板" });
  const first = within(palette).getAllByRole("option")[0];
  expect(first).toHaveTextContent("保存的搜索：构建排查");
  expect(first).toHaveTextContent("构建失败");
  await user.keyboard("{Enter}");

  expect(screen.queryByRole("dialog", { name: "命令面板" })).not.toBeInTheDocument();
  expect(screen.getByRole("dialog", { name: "全局搜索" })).toBeInTheDocument();
  const input = screen.getByLabelText("搜索会话记录");
  await waitFor(() => expect(input).toHaveValue("构建失败"));
  expect(input).toHaveFocus();
});

test(
  "全局搜索命中 Codex 会话 → 切到用量页并展开该会话详情（Issue #555）",
  async () => {
    const user = userEvent.setup();
    const codexPath = "/home/tester/.codex/sessions/rollout-codex-1.jsonl";
    const at = new Date(Date.now() - 3_600_000).toISOString();
    const rollout = [
      JSON.stringify({
        type: "session_meta",
        timestamp: at,
        payload: {
          id: "codex-appshell-0001",
          session_id: "codex-appshell-0001",
          timestamp: at,
          cwd: "/repo/codex-appshell"
        }
      }),
      JSON.stringify({
        type: "turn_context",
        timestamp: at,
        payload: { model: "gpt-5-codex", effort: "medium", cwd: "/repo/codex-appshell" }
      }),
      JSON.stringify({
        type: "token_usage_record",
        timestamp: at,
        payload: {
          usage: {
            input_tokens: 1_000,
            cached_input_tokens: 0,
            cache_write_input_tokens: 0,
            output_tokens: 100
          }
        }
      })
    ].join("\n");
    const codexBridges = {
      ...bridges,
      fs: {
        ...bridges.fs,
        readDir: vi.fn(async (target: string) => {
          if (target === "/home/tester/.claude/projects") {
            return [{ name: "-repo-demo", is_dir: true, is_file: false }];
          }
          if (target === "/home/tester/.codex/sessions") {
            return [{ name: "rollout-codex-1.jsonl", is_dir: false, is_file: true }];
          }
          if (target.startsWith("/home/tester/.claude/projects/")) {
            return [{ name: "session.jsonl", is_dir: false, is_file: true }];
          }
          return [];
        }),
        readText: vi.fn(async (target: string) =>
          target === codexPath ? rollout : "{}"
        ),
        stat: vi.fn(async (target: string) => ({
          is_file: true,
          size: target === codexPath ? rollout.length : 1,
          mtime_ms: target === codexPath ? Date.now() : 1
        }))
      }
    } as unknown as Bridges;

    render(<AppShell bridges={codexBridges} />);
    await user.click(screen.getByRole("button", { name: "全局搜索" }));
    const dialog = await screen.findByRole("dialog", { name: "全局搜索" });
    await user.type(within(dialog).getByLabelText("搜索会话记录"), "codex-appshell");
    const row = await within(dialog).findByRole(
      "button",
      { name: /^Codex 会话：/ },
      { timeout: 15_000 }
    );
    await user.click(row);

    expect(screen.queryByRole("dialog", { name: "全局搜索" })).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "用量总览", selected: true })).toBeInTheDocument();
    expect(
      await screen.findByRole("region", { name: "用量总览" }, { timeout: 30_000 })
    ).toBeInTheDocument();
    const detail = await screen.findByRole(
      "region",
      { name: "codex-appshell 的 Codex 会话详情" },
      { timeout: 30_000 }
    );
    expect(detail).toBeVisible();
    expect(
      screen.getByRole("button", { name: /Codex 会话：codex-appshell/ })
    ).toHaveAttribute("aria-expanded", "true");
  },
  60_000
);

test("顶栏切换主题：默认跟随系统时点一下切到与当前解析值相反的显式档", async () => {
  const user = userEvent.setup();
  render(<AppShell bridges={bridges} />);

  // jsdom 的 matchMedia 恒为浅色 → 默认偏好 system 解析成 light。
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(window.localStorage.getItem("cca-theme")).toBe("system");

  await user.click(screen.getByRole("button", { name: "切换主题" }));
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(window.localStorage.getItem("cca-theme")).toBe("dark");

  await user.click(screen.getByRole("button", { name: "切换主题" }));
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(window.localStorage.getItem("cca-theme")).toBe("light");
});

test("命令面板三档主题命令：执行写偏好，detail 按 preference 标出当前态", async () => {
  const user = userEvent.setup();
  render(<AppShell bridges={bridges} />);

  fireEvent.keyDown(window, { key: "k", metaKey: true });
  await user.type(screen.getByLabelText("搜索命令"), "主题");
  const palette = screen.getByRole("dialog", { name: "命令面板" });
  const options = within(palette).getAllByRole("option");
  expect(options).toHaveLength(3);
  // 默认偏好 system：跟随系统命令标出当前解析值。
  expect(within(palette).getByRole("option", { name: /主题：跟随系统/ })).toHaveTextContent(
    "当前：跟随系统（浅色）"
  );

  await user.click(within(palette).getByRole("option", { name: /主题：深色/ }));
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(window.localStorage.getItem("cca-theme")).toBe("dark");

  fireEvent.keyDown(window, { key: "k", metaKey: true });
  await user.type(screen.getByLabelText("搜索命令"), "主题");
  const paletteAgain = screen.getByRole("dialog", { name: "命令面板" });
  expect(within(paletteAgain).getByRole("option", { name: /主题：深色/ })).toHaveTextContent(
    "当前"
  );
  expect(
    within(paletteAgain).getByRole("option", { name: /主题：跟随系统/ })
  ).toHaveTextContent("跟随系统外观");

  await user.click(within(paletteAgain).getByRole("option", { name: /主题：跟随系统/ }));
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(window.localStorage.getItem("cca-theme")).toBe("system");

  fireEvent.keyDown(window, { key: "k", metaKey: true });
  await user.type(screen.getByLabelText("搜索命令"), "主题");
  const paletteThird = screen.getByRole("dialog", { name: "命令面板" });
  await user.click(within(paletteThird).getByRole("option", { name: /主题：浅色/ }));
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(window.localStorage.getItem("cca-theme")).toBe("light");
});
