import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ThresholdsPanel } from "./ThresholdsPanel";
import { BridgesProvider } from "../../api/bridges";
import { NotificationProvider } from "../../app/NotificationProvider";
import { ThemeProvider } from "../../app/ThemeProvider";
import type { Bridges, BundleEntry, BundleManifest } from "../../api/types";
import { getArchiveTask, resetArchiveTask } from "../archive/archiveTask";
import { ARCHIVE_INTERVAL_STORAGE_KEY } from "../archive/autoArchive";
import { getPlan, setPlan } from "../usage/planLimits";
import { getThresholds, resetThresholds, setThreshold } from "./thresholds";
import { resetFontScaleForTest } from "./fontScale";
import { applyContrast, initContrast, resetContrastForTest } from "./contrast";
import { ACCENT_PRESETS, ACCENT_STORAGE_KEY, applyAccent } from "./accent";
import { setSubscription, SUBSCRIPTION_STORAGE_KEY } from "./subscription";
import {
  ALERT_THRESHOLD_STORAGE_KEY,
  getAlertThreshold,
  resetAlertThresholdForTest
} from "../usage/alertSettings";
import {
  ALERT_RULES_STORAGE_KEY,
  resetAlertRulesForTest,
  setMuteUntil
} from "../usage/alertRules";
import { TRAY_ENABLED_KEY, TRAY_SOURCE_KEY } from "../usage/useTrayReadout";
import { MONTHLY_REPORT_AUTO_KEY } from "../usage/monthlyReportArchive";
import {
  CUSTOM_PRICING_STORAGE_KEY,
  __reloadCustomPricingForTest,
  __setCustomPricingForTest,
  getCustomPrice,
  resetCustomPricingForTest,
  subscribeCustomPricing
} from "../usage/customPricing";

type BridgeOptions = {
  /** Source transcripts keyed by file name, as the fake ~/.claude scan sees them. */
  sourceFiles?: Record<string, string>;
  /** Optional gate so a test can observe the run while it is in flight. */
  holdSourceRead?: () => Promise<void>;
  writeFails?: Error;
  /** 预置在「盘上」的文件（按绝对路径）——归档索引、临时目录里的明文副本等。 */
  preWritten?: Record<string, string>;
  /** `import_archive_bundle` 的返回。 */
  importResult?: {
    manifest: BundleManifest;
    files: Array<{ entry: BundleEntry; stagedPath: string }>;
  };
  /** 让导入解包抛错（口令错）。 */
  importError?: Error;
  /** `export_archive_bundle` 的返回。 */
  exportResult?: { entries: number; bytes: number };
  savePath?: string | null;
  openPath?: string | null;
  /** 自定义模型价格导出的保存路径（`dialog.saveText`）；null 表示取消。 */
  saveTextPath?: string | null;
  /** 让 `dialog.saveText` 抛错，验证导出失败提示。 */
  saveTextError?: Error;
  /** 让清理缓存写盘挂起，观察「清理中禁用」状态。 */
  holdWrite?: () => Promise<void>;
};

/**
 * 归档与本地面板共用的 fs 面：会话扫描 + 备份副本 + 索引读写 + 缓存清理，
 * 全部走假桥。`/app-data` 下的读写按 `written` 生成真实大小；其他路径保持
 * 旧行为（会话文件统一 5 字节）。
 */
function createBridges(options: BridgeOptions = {}) {
  const sourceFiles = options.sourceFiles ?? {};
  const written: Record<string, string> = { ...options.preWritten };
  const archiveEntriesOf = (path: string) => {
    const prefix = path.replace(/\/+$/, "") + "/";
    const entries = new Map<string, { name: string; is_dir: boolean; is_file: boolean }>();
    for (const key of Object.keys(written)) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (rest === "") continue;
      const slash = rest.indexOf("/");
      const name = slash === -1 ? rest : rest.slice(0, slash);
      if (!entries.has(name)) {
        entries.set(name, { name, is_dir: slash !== -1, is_file: slash === -1 });
      }
    }
    if (entries.size === 0) throw new Error(`no such file or directory: ${path}`);
    return [...entries.values()];
  };
  const write = async (path: string, contents: string) => {
    if (options.holdWrite) await options.holdWrite();
    if (options.writeFails) throw options.writeFails;
    written[path] = contents;
  };
  const fs = {
    appDataDir: vi.fn(async () => "/app-data"),
    homeDir: vi.fn(async () => "/home/tester"),
    readDir: vi.fn(async (path: string) => {
      if (path === "/app-data/archive" || path.startsWith("/app-data/archive/")) {
        return archiveEntriesOf(path);
      }
      return path.endsWith("projects")
        ? [{ name: "-repo-demo", is_dir: true, is_file: false }]
        : Object.keys(sourceFiles).map((name) => ({ name, is_dir: false, is_file: true }));
    }),
    readHead: vi.fn(async () => ""),
    stat: vi.fn(async (path: string) => {
      if (path.startsWith("/app-data/")) {
        const contents = written[path];
        if (contents === undefined) throw new Error(`no such file or directory: ${path}`);
        return { is_file: true, size: contents.length, mtime_ms: 1000 };
      }
      return { is_file: true, size: 5, mtime_ms: 1000 };
    }),
    readText: vi.fn(async (path: string) => {
      const name = path.split("/").pop() ?? "";
      if (name in sourceFiles) {
        if (options.holdSourceRead) await options.holdSourceRead();
        return sourceFiles[name];
      }
      if (path in written) return written[path];
      throw new Error(`no such file or directory: ${path}`);
    }),
    writeText: vi.fn(async (path: string, contents: string) => {
      await write(path, contents);
    }),
    writeTextAtomic: vi.fn(async (path: string, contents: string) => {
      await write(path, contents);
    })
  };
  const archiveBundle = {
    exportBundle: vi.fn(async () => options.exportResult ?? { entries: 0, bytes: 0 }),
    importBundle: vi.fn(async () => {
      if (options.importError) throw options.importError;
      if (!options.importResult) throw new Error("测试没有配置 importResult");
      return options.importResult;
    }),
    removeStaging: vi.fn(async () => undefined)
  };
  const bridges = {
    fs,
    dialog: {
      savePath: vi.fn(async () => options.savePath ?? null),
      openFile: vi.fn(async () => options.openPath ?? null),
      saveText: vi.fn(
        async (_defaultName: string, contents: string, _dialogOptions: { title: string; filterName: string; extensions: string[] }) => {
          if (options.saveTextError) throw options.saveTextError;
          const path = options.saveTextPath ?? null;
          if (path !== null) written[path] = contents;
          return path;
        }
      ),
      saveMarkdown: vi.fn(async () => null)
    },
    archiveBundle,
    updater: {
      appVersion: async () => "0.0.0-test",
      checkUpdates: async () => ({ available: false, currentVersion: "0.0.0-test" }),
      relaunch: async () => undefined
    },
    // H9 数据体检入口在本面板，useSessions 要订阅导入事件——测试桥必须
    // 提供 unlisten 型 events 面，否则面板挂载即崩。
    events: {
      // unlisten 是 Promise<dispose>（useSessions:108 走 .then）。
      onSessionImport: vi.fn(async () => () => undefined)
    }
  } as unknown as Bridges;
  return { bridges, written, archiveBundle };
}

function renderPanel(bridges: Bridges) {
  return render(
    <ThemeProvider>
      <NotificationProvider>
        <BridgesProvider bridges={bridges}>
          <ThresholdsPanel onClose={() => undefined} />
        </BridgesProvider>
      </NotificationProvider>
    </ThemeProvider>
  );
}

beforeEach(() => {
  localStorage.clear();
  resetThresholds();
  resetArchiveTask();
  resetCustomPricingForTest();
  resetAlertRulesForTest();
  localStorage.clear();
});

describe("ThresholdsPanel", () => {
  test("shows every budget with its current value and unit", () => {
    renderPanel(createBridges().bridges);

    expect(screen.getByRole("heading", { name: "设置" })).toBeInTheDocument();
    expect(screen.getByLabelText("Prompt 上限")).toHaveValue(96);
    expect(screen.getByLabelText("记录明细行数")).toHaveValue(300);
    expect(screen.getByLabelText("最慢工具条数")).toHaveValue(10);
    expect(screen.getByLabelText("子 agent 条数")).toHaveValue(30);
    expect(screen.getByLabelText("解析分块行数")).toHaveValue(2000);
    expect(screen.getByLabelText("列表窗口行数")).toHaveValue(120);
  });

  test("标题是「设置」，内容按显示 / 数据与阈值 / 计费窗口三组分区", () => {
    renderPanel(createBridges().bridges);

    const panel = screen.getByLabelText("设置");
    const groups = [...panel.querySelectorAll("h3")].map((node) => node.textContent);
    expect(groups).toEqual(["显示", "数据与阈值", "计费窗口"]);

    // 第一屏的字号/对比度归在「显示」组下，不再直接挂在「阈值」标题下。
    const displayGroup = screen.getByRole("heading", { name: "显示", level: 3 });
    expect(displayGroup).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "界面字号", level: 4 })).toBeInTheDocument();
  });

  test("数据与阈值组说明 Codex 日志来源只读、不上传（Issue #447）", () => {
    renderPanel(createBridges().bridges);

    const note = document.querySelector('[data-probe="data-sources-note"]');
    expect(note).not.toBeNull();
    expect(note).toHaveTextContent("~/.claude/projects");
    expect(note).toHaveTextContent("~/.codex/sessions");
    expect(note).toHaveTextContent("只读、不上传");
    expect(note).toHaveTextContent("自动跳过");
  });

  test("标题栏与三个组标题分层吸顶：滚到底仍有可见退出口（×）", () => {
    // jsdom 不解析 CSS Module 的层叠，直接锁住源码里的吸顶规则（同下方 120px 守卫）。
    const css = readFileSync(
      resolve(process.cwd(), "src/features/settings/ThresholdsPanel.module.css"),
      "utf8"
    ).replace(/\/\*[\s\S]*?\*\//g, "");
    const ruleBody = (selector: string) => {
      const match = new RegExp(`\\${selector}\\s*\\{([^}]*)\\}`).exec(css);
      expect(match, `样式表里找不到 ${selector}`).not.toBeNull();
      return match?.[1] ?? "";
    };

    const headerBody = ruleBody(".header");
    expect(headerBody).toMatch(/position:\s*sticky/);
    // 与 `.groupTitle` 同一套偏移基准：负的面板内边距，正好贴住面板内边框。
    expect(headerBody).toMatch(/top:\s*calc\(var\(--sp-3\)\s*\*\s*-1\)/);
    expect(headerBody).toMatch(/background:\s*var\(--bg-elevated\)/);
    expect(headerBody).toMatch(/min-height:\s*var\(--control-h-lg\)/);

    const groupBody = ruleBody(".groupTitle");
    expect(groupBody).toMatch(/position:\s*sticky/);
    expect(groupBody).toMatch(/background:\s*var\(--bg-elevated\)/);
    // 层级关系：标题栏盖住组标题；组标题的 top 顺延一个标题栏高度。
    const zIndexOf = (body: string) => Number(/z-index:\s*(\d+)/.exec(body)?.[1]);
    expect(zIndexOf(headerBody)).toBeGreaterThan(zIndexOf(groupBody));
    expect(groupBody).toMatch(
      /top:\s*calc\(var\(--control-h-lg\)\s*-\s*var\(--sp-3\)\)/
    );

    // 负的 top 是在抵消面板内边距。两者一旦脱钩，吸顶标题与面板顶边之间
    // 会留出一条能透出内容的缝——这里把「偏移 = 内边距」锁成一条契约。
    const panel = /\.panel\s*\{([^}]*)\}/.exec(css);
    expect(panel).not.toBeNull();
    expect(panel?.[1] ?? "").toMatch(/overflow:\s*auto/);
    expect(panel?.[1] ?? "").toMatch(/padding:\s*var\(--sp-3\)/);
  });

  test("两行示例读数带「字号预览」标签，不再像漏进来的日志行", () => {
    renderPanel(createBridges().bridges);

    expect(screen.getByText("字号预览")).toBeInTheDocument();
    expect(screen.getByText(/12:04:08 · LLM · claude-sonnet-4 · 3\.00s/)).toBeInTheDocument();
    expect(screen.getByText(/提示词 17 \/ 输出 34 · 2\.7% · 正常/)).toBeInTheDocument();
  });

  test("writes edits through to the store and to storage", async () => {
    const user = userEvent.setup();
    renderPanel(createBridges().bridges);

    const rows = screen.getByLabelText("记录明细行数");
    await user.clear(rows);
    await user.type(rows, "600");

    expect(getThresholds().detailRows).toBe(600);
    expect(JSON.parse(localStorage.getItem("cca-thresholds") ?? "{}")).toMatchObject({
      detailRows: 600
    });
  });

  test("converts the prompt budget between KB and bytes", async () => {
    const user = userEvent.setup();
    renderPanel(createBridges().bridges);

    const prompt = screen.getByLabelText("Prompt 上限");
    await user.clear(prompt);
    await user.type(prompt, "128");

    expect(getThresholds().promptBytes).toBe(128 * 1024);
  });

  test("restores the defaults and disables the reset button afterwards", async () => {
    const user = userEvent.setup();
    setThreshold("slowTools", 25);
    renderPanel(createBridges().bridges);

    const reset = screen.getByRole("button", { name: "恢复默认" });
    await user.click(reset);

    expect(getThresholds().slowTools).toBe(10);
    expect(screen.getByLabelText("最慢工具条数")).toHaveValue(10);
    expect(reset).toBeDisabled();
  });

  test("keeps the value when the input is cleared", async () => {
    const user = userEvent.setup();
    renderPanel(createBridges().bridges);

    await user.clear(screen.getByLabelText("子 agent 条数"));

    expect(getThresholds().subagents).toBe(30);
  });

  test("closes through the close button", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <ThemeProvider>
        <NotificationProvider>
          <BridgesProvider bridges={createBridges().bridges}>
            <ThresholdsPanel onClose={onClose} />
          </BridgesProvider>
        </NotificationProvider>
      </ThemeProvider>
    );

    await user.click(screen.getByRole("button", { name: "关闭" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("本地归档 section", () => {
  test("defaults to off: disabled button, empty readout, and the trust copy", () => {
    renderPanel(createBridges().bridges);

    const toggle = screen.getByRole("checkbox", { name: "启用本地归档" });
    expect(toggle).not.toBeChecked();

    const button = screen.getByRole("button", { name: "立即归档" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("title", "先开启本地归档");

    expect(screen.getByText("尚未归档任何会话")).toBeInTheDocument();

    const label = screen.getByText("启用本地归档").closest("label");
    expect(label?.textContent).toContain("在本机复制，不联网，不改动 ~/.claude 的原始文件。");
    expect(label?.textContent).toContain("关闭只停止后续归档，已归档的副本会保留。");
    // 开关是 checkbox，不是自定义 switch 控件。
    expect(screen.queryByRole("switch")).toBeNull();
  });

  test("复选框不再被拉成 120px：标签与方框同行，宽度只给数字/文本输入", () => {
    renderPanel(createBridges().bridges);

    const toggle = screen.getByRole("checkbox", { name: "启用本地归档" });
    const field = toggle.closest("label");
    // DOM 断言：这个 label 走 `fieldCheck` 两列网格，方框与标签同一行。
    expect(field?.className).toContain("fieldCheck");
    expect(field?.querySelector('[class*="control"]')).not.toBeNull();
    // 静态守卫：jsdom 不解析 CSS Module 的布局，直接锁住源码里的宽度选择器。
    const css = readFileSync(
      resolve(process.cwd(), "src/features/settings/ThresholdsPanel.module.css"),
      "utf8"
    ).replace(/\/\*[\s\S]*?\*\//g, "");
    const widthRule = /\.control input(?:\[type="[^"]+"\])?[^{]*\{([^}]*)\}/g;
    const selectors: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = widthRule.exec(css)) !== null) {
      selectors.push(match[0].slice(0, match[0].indexOf("{")));
      expect(match[1]).toMatch(/width:\s*120px/);
    }
    // 命中的每条都必须收窄到 number/text，绝不能有裸 `.control input`。
    expect(selectors.length).toBeGreaterThan(0);
    for (const selector of selectors) {
      expect(selector).toMatch(/input\[type="(number|text)"\]/);
    }
  });

  test("enabling runs a full archive and reports the completion summary", async () => {
    const user = userEvent.setup();
    const { bridges, written } = createBridges({ sourceFiles: { "session.jsonl": "hello" } });
    renderPanel(bridges);

    await user.click(screen.getByRole("checkbox", { name: "启用本地归档" }));

    expect(localStorage.getItem("cca-archive-enabled")).toBe("on");
    expect(written["/app-data/archive/-repo-demo/session.jsonl"]).toBe("hello");
    expect(await screen.findByText("本次归档 1 个会话")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "立即归档" })).toBeEnabled();
  });

  test("shows done/total progress while the run is in flight", async () => {
    const user = userEvent.setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { bridges } = createBridges({
      sourceFiles: { "session.jsonl": "hello" },
      holdSourceRead: () => gate
    });
    renderPanel(bridges);

    await user.click(screen.getByRole("checkbox", { name: "启用本地归档" }));

    const readout = await screen.findByText(
      (_, el) => el?.tagName === "P" && /正在归档 \d+\/\d+ …/.test(el.textContent ?? "")
    );
    expect(readout.textContent).toBe("正在归档 0/1 …");
    expect(screen.getByRole("progressbar")).toHaveAttribute("value", "0");
    expect(screen.getByRole("progressbar")).toHaveAttribute("max", "1");
    const inFlight = screen.getByRole("button", { name: "正在归档…" });
    expect(inFlight).toBeDisabled();
    expect(inFlight).toHaveAttribute("aria-busy", "true");

    release();
    expect(await screen.findByText("本次归档 1 个会话")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("progressbar")).toBeNull());
  });

  test("flashes 已是最新 when a run has nothing left to copy", async () => {
    const user = userEvent.setup();
    renderPanel(createBridges().bridges);

    await user.click(screen.getByRole("checkbox", { name: "启用本地归档" }));

    expect(await screen.findByText("已是最新，无需归档")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "已是最新" })).toBeInTheDocument();
  });

  test("surfaces a disk-full failure in place and as an error toast", async () => {
    const user = userEvent.setup();
    const { bridges } = createBridges({
      sourceFiles: { "session.jsonl": "hello" },
      writeFails: new Error("no space left on device")
    });
    renderPanel(bridges);

    await user.click(screen.getByRole("checkbox", { name: "启用本地归档" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/^归档失败：/);
    expect(alert.textContent).toContain("请清理磁盘空间后重试。");
    // 开关保持 ON（环境问题，不是用户改了偏好），按钮可重试。
    expect(screen.getByRole("checkbox", { name: "启用本地归档" })).toBeChecked();
    expect(screen.getByRole("button", { name: "立即归档" })).toBeEnabled();
    expect(getArchiveTask().status).toBe("error");
  });
});

/**
 * 自动归档间隔（Issue #427）：关闭 / 每天 / 每周三档，默认关闭；
 * 总开关关闭时禁用并说明原因——不隐藏，免得面板在开启前后跳一下。
 */
describe("本地归档 · 自动归档间隔", () => {
  function intervalSelect(): HTMLElement {
    return screen.getByLabelText("自动归档间隔");
  }

  test("默认关闭、三档齐全；总开关关闭时禁用并说明原因", () => {
    renderPanel(createBridges().bridges);

    const select = intervalSelect();
    expect(select).toHaveValue("off");
    expect(
      within(select)
        .getAllByRole("option")
        .map((option) => option.textContent)
    ).toEqual(["关闭", "每天", "每周"]);
    expect(select).toBeDisabled();
    // 禁用态只有一条 hint：它已经把「开启后才生效」说全，不再并排第二条。
    expect(
      screen.getByText(
        "开启本地归档后，应用启动时检查一次；距上次归档超过间隔就自动复制一轮。"
      )
    ).toBeInTheDocument();
    expect(
      screen.queryByText("应用启动时检查一次：距上次归档超过间隔就自动复制一轮。")
    ).toBeNull();
  });

  test("开启后可切换，并持久化到 cca-archive-interval", async () => {
    const user = userEvent.setup();
    const { unmount } = renderPanel(createBridges().bridges);

    await user.click(screen.getByRole("checkbox", { name: "启用本地归档" }));
    expect(intervalSelect()).toBeEnabled();
    // enabled 态换回通用说明，且不残留「开启本地归档后」那半句。
    expect(
      screen.getByText("应用启动时检查一次：距上次归档超过间隔就自动复制一轮。")
    ).toBeInTheDocument();
    expect(
      screen.queryByText(
        "开启本地归档后，应用启动时检查一次；距上次归档超过间隔就自动复制一轮。"
      )
    ).toBeNull();

    await user.selectOptions(intervalSelect(), "weekly");
    expect(localStorage.getItem(ARCHIVE_INTERVAL_STORAGE_KEY)).toBe("weekly");

    // 重开面板：档位从持久化读回来。
    unmount();
    renderPanel(createBridges().bridges);
    expect(intervalSelect()).toHaveValue("weekly");
  });
});

/**
 * 「本地归档」里的归档包入口（Issue #152）：口令只在内存里、读数如实、失败就地报。
 * Rust 侧的建包 / 解包由假 `archiveBundle` 承担，这里验的是**前端语义与编排**。
 */
describe("归档包（Issue #152）", () => {
  const INDEX_PATH = "/app-data/archive/archive-index.json";

  function bundleEntry(sourcePath: string, overrides: Partial<BundleEntry> = {}): BundleEntry {
    const name = sourcePath.split("/").pop() ?? "";
    return {
      sourcePath,
      archivePath: `/other-machine/archive/-repo-demo/${name}`,
      projectLabel: "-repo-demo",
      sessionId: name.replace(/\.jsonl$/, ""),
      sizeBytes: 12,
      mtimeMs: 1_700_000_000_000,
      ...overrides
    };
  }

  function indexOf(entries: BundleEntry[]) {
    const out: Record<string, unknown> = {};
    for (const item of entries) out[item.sourcePath] = { ...item, archivedAt: 1 };
    return { version: 1, entries: out };
  }

  function entryManifest(entries: BundleEntry[]): BundleManifest {
    return {
      formatVersion: 1,
      exportedAt: 0,
      appVersion: "0.0.0-test",
      entries: entries.map((item) => ({ ...item, sha256: "a".repeat(64) }))
    };
  }

  test("宿主没有归档包桥时：两个按钮禁用并说明原因", () => {
    const { bridges } = createBridges();
    delete (bridges as { archiveBundle?: unknown }).archiveBundle;
    renderPanel(bridges);

    expect(screen.getByRole("button", { name: "导出归档包…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "导入归档包…" })).toBeDisabled();
    expect(screen.getByText("当前宿主不支持加密归档包")).toBeInTheDocument();
  });

  test("导出：口令要输两次且一致，读数报条目数与大小", async () => {
    const user = userEvent.setup();
    const seeded = [
      bundleEntry("/other/.claude/projects/-repo-demo/a.jsonl"),
      bundleEntry("/other/.claude/projects/-repo-demo/b.jsonl")
    ];
    const { bridges, archiveBundle } = createBridges({
      preWritten: { [INDEX_PATH]: JSON.stringify(indexOf(seeded)) },
      savePath: "/Users/tester/out.ccabundle",
      exportResult: { entries: 2, bytes: 2048 }
    });
    renderPanel(bridges);

    await user.click(screen.getByRole("button", { name: "导出归档包…" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/口令无法找回/)).toBeInTheDocument();

    const confirmButton = within(dialog).getByRole("button", { name: "确认" });
    expect(confirmButton).toBeDisabled();

    await user.type(within(dialog).getByLabelText("口令"), "hunter2");
    await user.type(within(dialog).getByLabelText(/再输一次/), "hunter3");
    expect(within(dialog).getByText("两次输入不一致")).toBeInTheDocument();
    expect(confirmButton).toBeDisabled();

    await user.clear(within(dialog).getByLabelText(/再输一次/));
    await user.type(within(dialog).getByLabelText(/再输一次/), "hunter2");
    await user.click(confirmButton);

    expect(archiveBundle.exportBundle).toHaveBeenCalledWith(
      "/Users/tester/out.ccabundle",
      "hunter2",
      seeded
    );
    expect(await within(dialog).findByText(/已导出 2 条会话/)).toBeInTheDocument();
  });

  test("口令只在内存里：跑完不落 localStorage，输入框也清空", async () => {
    const user = userEvent.setup();
    const secret = "s3cret-passphrase-9f2";
    const { bridges } = createBridges({
      preWritten: {
        [INDEX_PATH]: JSON.stringify(
          indexOf([bundleEntry("/other/.claude/projects/-repo-demo/a.jsonl")])
        )
      },
      savePath: "/Users/tester/out.ccabundle",
      exportResult: { entries: 1, bytes: 512 }
    });
    renderPanel(bridges);

    await user.click(screen.getByRole("button", { name: "导出归档包…" }));
    const dialog = screen.getByRole("dialog");
    await user.type(within(dialog).getByLabelText("口令"), secret);
    await user.type(within(dialog).getByLabelText(/再输一次/), secret);
    await user.click(within(dialog).getByRole("button", { name: "确认" }));
    await within(dialog).findByText(/已导出 1 条会话/);

    // 输入框已被清空；整份 localStorage 里也找不到口令的痕迹。
    expect(within(dialog).getByLabelText("口令")).toHaveValue("");
    expect(within(dialog).getByLabelText(/再输一次/)).toHaveValue("");
    const stored = Object.keys(localStorage).map((key) => `${key}=${localStorage.getItem(key)}`);
    expect(stored.join("\n")).not.toContain(secret);
  });

  test("导入：只输一次口令，读数四类齐全，归档读数跟着变", async () => {
    const user = userEvent.setup();
    const staged = bundleEntry("/other/.claude/projects/-repo-demo/imported.jsonl");
    const { bridges, written } = createBridges({
      preWritten: { "/app-data/import-staging-1/-repo-demo/imported.jsonl": "hello" },
      openPath: "/Users/tester/in.ccabundle",
      importResult: {
        manifest: entryManifest([staged]),
        files: [
          { entry: staged, stagedPath: "/app-data/import-staging-1/-repo-demo/imported.jsonl" }
        ]
      }
    });
    renderPanel(bridges);

    await user.click(screen.getByRole("button", { name: "导入归档包…" }));
    const dialog = screen.getByRole("dialog");
    // 导入只需要知道口令，不问第二遍。
    expect(within(dialog).queryByLabelText("再输一次")).toBeNull();

    await user.type(within(dialog).getByLabelText("口令"), "hunter2");
    await user.click(within(dialog).getByRole("button", { name: "确认" }));

    expect(
      await within(dialog).findByText("新增 1 · 已存在 0 · 并列 0 · 失败 0")
    ).toBeInTheDocument();
    expect(written["/app-data/archive/-repo-demo/imported.jsonl"]).toBe("hello");
    await waitFor(() => expect(getArchiveTask().footprint.count).toBe(1));
  });

  test("口令错：就地报错、索引未被写、临时目录仍被清掉", async () => {
    const user = userEvent.setup();
    const { bridges, written, archiveBundle } = createBridges({
      openPath: "/Users/tester/in.ccabundle",
      importError: new Error("口令错误：无法解密归档包")
    });
    renderPanel(bridges);

    await user.click(screen.getByRole("button", { name: "导入归档包…" }));
    const dialog = screen.getByRole("dialog");
    await user.type(within(dialog).getByLabelText("口令"), "wrong");
    await user.click(within(dialog).getByRole("button", { name: "确认" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("口令错误");
    expect(written[INDEX_PATH]).toBeUndefined();
    expect(archiveBundle.removeStaging).toHaveBeenCalledTimes(1);
  });
});

describe("计费窗口 section · 周预算", () => {
  test("周预算输入常驻（不随计划档位显隐），填写即入同一份持久化 JSON", async () => {
    const user = userEvent.setup();
    renderPanel(createBridges().bridges);

    const weekly = screen.getByLabelText("周预算（可选）");
    // 默认档（none）下也能填：周预算与计划正交，预设一律没有周数字。
    await user.type(weekly, "300000");

    expect(getPlan().weeklyLimitTokens).toBe(300000);
    expect(getPlan().limitTokens).toBeNull();
    const persisted = JSON.parse(localStorage.getItem("cca-billing-plan") ?? "{}");
    expect(persisted.customWeeklyLimitTokens).toBe(300000);
  });

  test("清空输入即撤销预算，退回只显示消耗", async () => {
    const user = userEvent.setup();
    setPlan({ id: "none", limitTokens: null, weeklyLimitTokens: 300000 });
    renderPanel(createBridges().bridges);

    await user.clear(screen.getByLabelText("周预算（可选）"));

    expect(getPlan().weeklyLimitTokens).toBeNull();
  });

  test("切换计划保留周预算——两层限额互不覆盖", async () => {
    const user = userEvent.setup();
    setPlan({ id: "none", limitTokens: null, weeklyLimitTokens: 300000 });
    renderPanel(createBridges().bridges);

    await user.selectOptions(screen.getByLabelText("订阅计划"), "pro");

    expect(getPlan()).toEqual({ id: "pro", limitTokens: 19_000, weeklyLimitTokens: 300000 });
  });

  afterEach(() => {
    setPlan({ id: "none", limitTokens: null, weeklyLimitTokens: null });
    localStorage.clear();
  });
});

describe("计费窗口 section · 计划档案 2026-11", () => {
  afterEach(() => {
    setPlan({ id: "none", limitTokens: null, weeklyLimitTokens: null });
    localStorage.clear();
  });

  test("计划选择器恰好 6 项，顺序与文案固定（Ultra 不带任何数字）", () => {
    renderPanel(createBridges().bridges);

    const options = within(screen.getByLabelText("订阅计划")).getAllByRole("option");
    expect(options.map((option) => option.getAttribute("value"))).toEqual([
      "none",
      "pro",
      "max5",
      "ultra",
      "team",
      "custom"
    ]);
    expect(options.map((option) => option.textContent)).toEqual([
      "不选（只看消耗）",
      "Pro（约 1.9 万 / 5 小时窗口）",
      "Max 5×（约 8.8 万 / 5 小时窗口）",
      "Ultra（无 5 小时限制）",
      "Team（自定上限）",
      "自定义"
    ]);
    // 已移除的旧档位不留在界面里。
    expect(screen.queryByRole("option", { name: /20×|20x|max20/i })).toBeNull();
  });

  test("选择 Ultra：没有 5 小时上限字段，周预算原样保留", async () => {
    const user = userEvent.setup();
    setPlan({ id: "none", limitTokens: null, weeklyLimitTokens: 300_000 });
    renderPanel(createBridges().bridges);

    await user.selectOptions(screen.getByLabelText("订阅计划"), "ultra");

    expect(getPlan()).toEqual({ id: "ultra", limitTokens: null, weeklyLimitTokens: 300_000 });
    // Ultra 下没有「填一个 5 小时上限」的入口——这是刻意的，不是漏了。
    expect(screen.queryByLabelText("5 小时窗口上限（tokens）")).toBeNull();
    // 周预算常驻、可填、可清空。
    expect(screen.getByLabelText("周预算（可选）")).toHaveValue(300_000);
    await user.clear(screen.getByLabelText("周预算（可选）"));
    expect(getPlan().weeklyLimitTokens).toBeNull();
  });

  test("Team / 自定义才出现 5 小时上限字段，标签与 aria-label 同步", async () => {
    const user = userEvent.setup();
    renderPanel(createBridges().bridges);

    await user.selectOptions(screen.getByLabelText("订阅计划"), "team");
    const field = screen.getByLabelText("5 小时窗口上限（tokens）");
    expect(field).toBeInTheDocument();
    expect(screen.queryByLabelText("每窗口上限（tokens）")).toBeNull();

    await user.selectOptions(screen.getByLabelText("订阅计划"), "ultra");
    expect(screen.queryByLabelText("5 小时窗口上限（tokens）")).toBeNull();
  });

  test("说明段把社区估算、官方说明与自设数字分开写", () => {
    const { container } = renderPanel(createBridges().bridges);
    const text = container.textContent ?? "";

    expect(text).toContain("Ultra 没有 5 小时限制");
    expect(text).toMatch(/官方说明限定已验证\s*账户/);
    expect(text).toContain("非官方");
    expect(text).toMatch(/周预算与\s*计划无关/);
  });
});

describe("主题 section", () => {
  function themeGroup() {
    return screen.getByRole("radiogroup", { name: "主题" });
  }

  afterEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset.theme;
  });

  test("三档 radiogroup，默认跟随系统选中并显示当前系统提示", () => {
    renderPanel(createBridges().bridges);

    const radios = within(themeGroup()).getAllByRole("radio");
    expect(radios).toHaveLength(3);
    expect(radios.map((radio) => radio.textContent)).toEqual(["浅色", "深色", "跟随系统"]);
    expect(radios[2]).toHaveAttribute("aria-checked", "true");
    expect(radios.filter((radio) => radio.getAttribute("aria-checked") === "true")).toHaveLength(1);
    expect(themeGroup().closest('[data-probe="theme-group"]')).not.toBeNull();
    expect(screen.getByText("当前系统为浅色，随系统变化自动切换。")).toBeInTheDocument();
  });

  test("点选三档切换选中态、dataset 与持久化", async () => {
    const user = userEvent.setup();
    renderPanel(createBridges().bridges);
    const radios = within(themeGroup()).getAllByRole("radio");

    await user.click(radios[0]);
    expect(radios[0]).toHaveAttribute("aria-checked", "true");
    expect(localStorage.getItem("cca-theme")).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(screen.queryByText(/当前系统为/)).toBeNull();

    await user.click(radios[1]);
    expect(radios[1]).toHaveAttribute("aria-checked", "true");
    expect(localStorage.getItem("cca-theme")).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");

    await user.click(radios[2]);
    expect(radios[2]).toHaveAttribute("aria-checked", "true");
    expect(localStorage.getItem("cca-theme")).toBe("system");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(screen.getByText("当前系统为浅色，随系统变化自动切换。")).toBeInTheDocument();
  });

  test("跟随系统时系统变化实时更新提示与 dataset；显式档不再响应", async () => {
    const original = window.matchMedia;
    const listeners = new Set<(event: MediaQueryListEvent) => void>();
    const media = {
      matches: false,
      addEventListener: (type: string, callback: (event: MediaQueryListEvent) => void) => {
        if (type === "change") listeners.add(callback);
      },
      removeEventListener: (type: string, callback: (event: MediaQueryListEvent) => void) => {
        if (type === "change") listeners.delete(callback);
      }
    };
    window.matchMedia = ((query: string) =>
      query === "(prefers-color-scheme: dark)"
        ? media
        : {
            matches: false,
            addEventListener: () => undefined,
            removeEventListener: () => undefined
          }) as unknown as typeof window.matchMedia;

    try {
      const user = userEvent.setup();
      renderPanel(createBridges().bridges);
      expect(screen.getByText("当前系统为浅色，随系统变化自动切换。")).toBeInTheDocument();

      media.matches = true;
      act(() => {
        listeners.forEach((callback) => callback({ matches: true } as MediaQueryListEvent));
      });
      expect(document.documentElement.dataset.theme).toBe("dark");
      expect(screen.getByText("当前系统为深色，随系统变化自动切换。")).toBeInTheDocument();
      expect(localStorage.getItem("cca-theme")).toBe("system");

      await user.click(within(themeGroup()).getAllByRole("radio")[0]);
      media.matches = false;
      act(() => {
        listeners.forEach((callback) => callback({ matches: false } as MediaQueryListEvent));
      });
      expect(document.documentElement.dataset.theme).toBe("light");
      expect(screen.queryByText(/当前系统为/)).toBeNull();
    } finally {
      window.matchMedia = original;
    }
  });
});

describe("界面字号 section", () => {
  /** 每个用例前把内存 store 拉回默认，避免用例之间互相污染。 */
  function fontScaleGroup() {
    return screen.getByRole("radiogroup", { name: "界面字号" });
  }

  test("是一个五档 radiogroup，默认只有 100% 选中", () => {
    resetFontScaleForTest();
    renderPanel(createBridges().bridges);

    const radios = within(fontScaleGroup()).getAllByRole("radio");
    expect(radios).toHaveLength(5);
    // 100% 项额外带一段视觉隐藏的「（默认）」，所以用子串匹配可见百分比。
    ["90%", "100%", "110%", "120%", "130%"].forEach((text, index) => {
      expect(radios[index]).toHaveTextContent(text);
    });

    expect(radios[1]).toHaveAttribute("aria-checked", "true");
    expect(radios.filter((radio) => radio.getAttribute("aria-checked") === "true")).toHaveLength(1);
    // radiogroup 语义下不输出 tablist 的 aria-selected。
    expect(screen.queryAllByRole("tab", { name: /%$/ })).toHaveLength(0);
  });

  test("100% 项的可访问名含「（默认）」，可见文字仍是 100%", () => {
    resetFontScaleForTest();
    renderPanel(createBridges().bridges);

    const defaultItem = within(fontScaleGroup()).getAllByRole("radio")[1];
    expect(defaultItem).toHaveAccessibleName(/（默认）/);
    expect(defaultItem.textContent).toBe("100%（默认）");
    // 可见文字仍是 100%：多出来的只有那个隐藏 span。
    expect(defaultItem.querySelector("span")).toHaveTextContent("（默认）");
  });

  test("点 130% 后选中态、持久化与根变量一起更新", async () => {
    const user = userEvent.setup();
    resetFontScaleForTest();
    localStorage.removeItem("cca-font-scale");
    renderPanel(createBridges().bridges);

    const radios = within(fontScaleGroup()).getAllByRole("radio");
    await user.click(radios[4]);

    expect(radios[4]).toHaveAttribute("aria-checked", "true");
    expect(radios[1]).toHaveAttribute("aria-checked", "false");
    expect(localStorage.getItem("cca-font-scale")).toBe("1.3");
    expect(document.documentElement.style.getPropertyValue("--font-scale")).toBe("1.3");
  });

  test("切档前后控件是同一个 DOM 节点（焦点不丢）", async () => {
    const user = userEvent.setup();
    resetFontScaleForTest();
    renderPanel(createBridges().bridges);

    const before = fontScaleGroup();
    await user.click(within(before).getAllByRole("radio")[4]);

    const after = fontScaleGroup();
    expect(after.isSameNode(before)).toBe(true);
  });

  test("是「显示」组里的第二个小节标题，位于「主题」之后、「Prompt 上限」之前", () => {
    resetFontScaleForTest();
    renderPanel(createBridges().bridges);

    const panel = screen.getByLabelText("设置");
    // 组标题是 h3（显示 / 数据与阈值 / 计费窗口），组内小节是 h4。
    expect(panel.querySelectorAll("h3")[0]).toHaveTextContent("显示");
    const titles = [...panel.querySelectorAll("h4")];
    expect(titles[0]).toHaveTextContent("主题");
    expect(titles[1]).toHaveTextContent("界面字号");

    const promptField = screen.getByLabelText("Prompt 上限");
    // DOCUMENT_POSITION_FOLLOWING：标题在字段之前。
    expect(
      titles[1].compareDocumentPosition(promptField) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    // 主题是显示组最上层的偏好，字号紧跟在它后面。
    expect(
      titles[0].compareDocumentPosition(titles[1]) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });
});

/**
 * 「常驻读数」小节（Round P §5）：标题、可见 label 即可访问名、关闭态补充说明，
 * 以及 `cca-tray-visible` 的持久化。托盘推送本身由 useTrayReadout.test.tsx 覆盖。
 */
describe("常驻读数", () => {
  function sourceGroup() {
    return screen.getByRole("radiogroup", { name: "读数来源" });
  }

  test("默认开：可访问名就是可见标题，关闭态补充说明不出现", () => {
    renderPanel(createBridges().bridges);

    expect(screen.getByRole("heading", { name: "常驻读数" })).toBeInTheDocument();
    // getByLabelText 走的是 aria-labelledby 指向的可见标题，而不是另写的 aria-label。
    const toggle = screen.getByLabelText("显示用量读数");
    expect(toggle).toBeChecked();
    expect(screen.getByText(/在 macOS 菜单栏与 Windows 托盘常驻显示/)).toBeInTheDocument();
    expect(screen.queryByText(/关掉只是不显示读数/)).not.toBeInTheDocument();
    expect(localStorage.getItem(TRAY_ENABLED_KEY)).toBeNull();
  });

  test("关掉：补充说明出现并写进 cca-tray-visible；再打开又收回", async () => {
    const user = userEvent.setup();
    renderPanel(createBridges().bridges);

    await user.click(screen.getByLabelText("显示用量读数"));

    expect(screen.getByLabelText("显示用量读数")).not.toBeChecked();
    expect(screen.getByText(/关掉只是不显示读数/)).toBeInTheDocument();
    expect(localStorage.getItem("cca-tray-visible")).toBe("false");

    await user.click(screen.getByLabelText("显示用量读数"));

    expect(screen.getByLabelText("显示用量读数")).toBeChecked();
    expect(screen.queryByText(/关掉只是不显示读数/)).not.toBeInTheDocument();
    expect(localStorage.getItem("cca-tray-visible")).toBe("true");
  });

  // --- Issue #478：读数来源 ---

  test("来源单选默认为 Claude，可访问名是「读数来源」", () => {
    renderPanel(createBridges().bridges);

    const group = sourceGroup();
    expect(within(group).getByRole("radio", { name: "Claude" })).toBeChecked();
    expect(within(group).getByRole("radio", { name: "Codex" })).not.toBeChecked();
    expect(within(group).getByRole("radio", { name: "合计" })).not.toBeChecked();
    expect(localStorage.getItem(TRAY_SOURCE_KEY)).toBeNull();
    expect(screen.getByText(/合计 = 两个工具同一滚动窗口的 token 之和/)).toBeInTheDocument();
  });

  test("切到 Codex / 合计会持久化到 cca-tray-source", async () => {
    const user = userEvent.setup();
    renderPanel(createBridges().bridges);

    await user.click(within(sourceGroup()).getByRole("radio", { name: "Codex" }));
    expect(localStorage.getItem(TRAY_SOURCE_KEY)).toBe("codex");
    expect(within(sourceGroup()).getByRole("radio", { name: "Codex" })).toBeChecked();

    await user.click(within(sourceGroup()).getByRole("radio", { name: "合计" }));
    expect(localStorage.getItem(TRAY_SOURCE_KEY)).toBe("both");
    expect(within(sourceGroup()).getByRole("radio", { name: "合计" })).toBeChecked();
  });

  test("损坏的来源值退回 Claude，且不会因此崩溃", () => {
    localStorage.setItem(TRAY_SOURCE_KEY, "gemini");

    renderPanel(createBridges().bridges);

    expect(within(sourceGroup()).getByRole("radio", { name: "Claude" })).toBeChecked();
    expect(within(sourceGroup()).getByRole("radio", { name: "Codex" })).not.toBeChecked();
  });
});

describe("计费窗口 section · 订阅声明（Issue #422）", () => {
  beforeEach(() => {
    setSubscription(false);
  });
  afterEach(() => {
    setSubscription(false);
  });

  function toggle(): HTMLElement {
    return screen.getByRole("checkbox", { name: "我使用的是订阅套餐（成本为订阅内包含）" });
  }

  test("默认未勾选＝未声明：不预勾选，也不替用户下「按量付费」的结论", () => {
    renderPanel(createBridges().bridges);

    expect(toggle()).not.toBeChecked();
    expect(toggle()).toBeEnabled();
    expect(toggle()).toHaveAttribute("data-probe", "subscription-toggle");
    expect(screen.getByText(/默认关闭/)).toBeInTheDocument();
    expect(screen.getByText(/默认关闭＝未声明/)).toBeInTheDocument();
    expect(screen.getByText(/不代表按量付费/)).toBeInTheDocument();
  });

  test("勾选后持久化 true；取消勾选回到未声明并移除键", async () => {
    const user = userEvent.setup();
    renderPanel(createBridges().bridges);

    await user.click(toggle());
    expect(toggle()).toBeChecked();
    expect(localStorage.getItem(SUBSCRIPTION_STORAGE_KEY)).toBe("true");

    await user.click(toggle());
    expect(toggle()).not.toBeChecked();
    expect(localStorage.getItem(SUBSCRIPTION_STORAGE_KEY)).toBeNull();
  });

  test("存储不可写时保留内存态，并如实说明「仅本次会话有效」", async () => {
    const user = userEvent.setup();
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    try {
      renderPanel(createBridges().bridges);

      await user.click(toggle());
      // 不静默回退成未声明：本次会话内仍是已声明。
      expect(toggle()).toBeChecked();
      expect(screen.getByText("仅本次会话有效（本机设置不可写）。")).toBeInTheDocument();
    } finally {
      spy.mockRestore();
    }
  });
});

/**
 * 「界面对比度」一节（Issue #73 / Round U）：普通 / 高对比度两档，只写根元素的
 * `data-contrast`，持久化到 `cca-contrast`，未知值回落普通，系统 `prefers-contrast:
 * more` 只在没写过时跟随。
 */
describe("界面对比度 section", () => {
  function contrastGroup() {
    return screen.getByRole("radiogroup", { name: "界面对比度" });
  }

  /** 让 `prefers-contrast: more` 为真跑一段；结束后还原 window.matchMedia。 */
  function withSystemHighContrast(run: () => void) {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) =>
      query === "(prefers-contrast: more)"
        ? { matches: true, addEventListener: () => undefined }
        : { matches: false, addEventListener: () => undefined }) as unknown as typeof window.matchMedia;
    try {
      run();
    } finally {
      window.matchMedia = original;
    }
  }

  afterEach(() => {
    // 这一节会改根属性与内存 store：每个用例后都清干净，别影响同文件的其他用例。
    resetContrastForTest();
    applyContrast("normal");
    localStorage.clear();
  });

  test("是一个两档 radiogroup，默认「普通」选中且根元素没有 data-contrast", () => {
    resetContrastForTest();
    renderPanel(createBridges().bridges);

    const radios = within(contrastGroup()).getAllByRole("radio");
    expect(radios).toHaveLength(2);
    expect(radios[0]).toHaveTextContent("普通");
    expect(radios[1]).toHaveTextContent("高对比度");
    expect(radios[0]).toHaveAttribute("aria-checked", "true");
    expect(radios[1]).toHaveAttribute("aria-checked", "false");
    // 普通档是「属性不存在」，不是留着 "normal"。
    expect(document.documentElement.hasAttribute("data-contrast")).toBe(false);
  });

  test("控件外框挂着真机门禁用的锚点", () => {
    resetContrastForTest();
    renderPanel(createBridges().bridges);

    const group = contrastGroup();
    expect(group.closest('[data-probe="contrast-group"]')).not.toBeNull();
  });

  test("点「高对比度」写根属性并落盘；点回「普通」把属性删掉", async () => {
    const user = userEvent.setup();
    resetContrastForTest();
    localStorage.removeItem("cca-contrast");
    renderPanel(createBridges().bridges);

    const radios = within(contrastGroup()).getAllByRole("radio");
    await user.click(radios[1]);

    expect(radios[1]).toHaveAttribute("aria-checked", "true");
    expect(document.documentElement.getAttribute("data-contrast")).toBe("high");
    expect(localStorage.getItem("cca-contrast")).toBe("high");

    await user.click(radios[0]);

    expect(radios[0]).toHaveAttribute("aria-checked", "true");
    expect(document.documentElement.hasAttribute("data-contrast")).toBe(false);
    expect(localStorage.getItem("cca-contrast")).toBe("normal");
  });

  test("持久化里是未知值时按实际生效档选中（回落普通）", () => {
    localStorage.setItem("cca-contrast", "max");
    resetContrastForTest();
    initContrast();
    renderPanel(createBridges().bridges);

    const radios = within(contrastGroup()).getAllByRole("radio");
    expect(radios[0]).toHaveAttribute("aria-checked", "true");
    expect(document.documentElement.hasAttribute("data-contrast")).toBe(false);
  });

  test("系统 prefers-contrast: more 且没写过时，默认就是高对比度", () => {
    localStorage.removeItem("cca-contrast");
    withSystemHighContrast(() => {
      resetContrastForTest();
      initContrast();
      renderPanel(createBridges().bridges);

      const radios = within(contrastGroup()).getAllByRole("radio");
      expect(radios[1]).toHaveAttribute("aria-checked", "true");
      expect(document.documentElement.getAttribute("data-contrast")).toBe("high");
    });
  });

  test("显式选过之后系统偏好不再影响结果", () => {
    localStorage.setItem("cca-contrast", "normal");
    withSystemHighContrast(() => {
      resetContrastForTest();
      initContrast();
      renderPanel(createBridges().bridges);

      const radios = within(contrastGroup()).getAllByRole("radio");
      expect(radios[0]).toHaveAttribute("aria-checked", "true");
      expect(document.documentElement.hasAttribute("data-contrast")).toBe(false);
    });
  });

  test("说明句是定稿原文，本节不新增 live region 与确认框", () => {
    resetContrastForTest();
    renderPanel(createBridges().bridges);

    const heading = screen.getByRole("heading", { name: "界面对比度" });
    const section = heading.parentElement as HTMLElement;
    expect(
      within(section).getByText(
        "提高文字、边框与图形的对比度，不改字号与间距。默认跟随系统设置。"
      )
    ).toBeInTheDocument();
    expect(within(section).queryAllByRole("status")).toHaveLength(0);
    expect(within(section).queryAllByRole("alert")).toHaveLength(0);
    expect(screen.queryAllByRole("dialog")).toHaveLength(0);
  });

  test("是「显示」组里的第三个显示小节，位于「界面字号」之后、「Prompt 上限」之前", () => {
    resetContrastForTest();
    renderPanel(createBridges().bridges);

    const panel = screen.getByLabelText("设置");
    const titles = [...panel.querySelectorAll("h4")];
    expect(titles[0]).toHaveTextContent("主题");
    expect(titles[1]).toHaveTextContent("界面字号");
    expect(titles[2]).toHaveTextContent("界面对比度");

    const promptField = screen.getByLabelText("Prompt 上限");
    expect(
      titles[2].compareDocumentPosition(promptField) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    // 两节顺序即「看得清」偏好组：对比度不能排在字号之前。
    expect(
      titles[1].compareDocumentPosition(titles[2]) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  test("方向键切档并停在新的那一档，控件本身不重挂载", async () => {
    const user = userEvent.setup();
    resetContrastForTest();
    renderPanel(createBridges().bridges);

    const before = contrastGroup();
    const radios = within(before).getAllByRole("radio");
    radios[0].focus();
    await user.keyboard("{ArrowRight}");

    expect(radios[1]).toHaveAttribute("aria-checked", "true");
    expect(document.activeElement).toBe(radios[1]);
    expect(contrastGroup().isSameNode(before)).toBe(true);
  });
});

/**
 * 「强调色」一节（Issue #322）：选择即写根元素 `data-accent` 并落盘；
 * 品牌蓝是默认档，切回它时**移除属性**而不是留下 `data-accent="blue"`。
 */
describe("强调色 section", () => {
  /** 选择器是 group + 原生按钮（aria-pressed），不是 radiogroup。 */
  function accentGroup() {
    return screen.getByRole("group", { name: "强调色" });
  }

  /** 默认档文案由 ACCENT_PRESETS 决定，避免测试把文案钉死成第二份真相。 */
  const blueLabel = ACCENT_PRESETS[0]!.label;

  beforeEach(() => {
    applyAccent("blue");
    localStorage.removeItem(ACCENT_STORAGE_KEY);
  });

  afterEach(() => {
    applyAccent("blue");
    resetContrastForTest();
    applyContrast("normal");
    localStorage.removeItem(ACCENT_STORAGE_KEY);
  });

  test("是六个选项，默认第一个（蓝）选中且根元素没有 data-accent", () => {
    renderPanel(createBridges().bridges);

    const options = within(accentGroup()).getAllByRole("button");
    expect(options).toHaveLength(6);
    expect(options[0]).toHaveAccessibleName(blueLabel);
    expect(options[0]).toHaveAttribute("aria-pressed", "true");
    expect(options.filter((option) => option.getAttribute("aria-pressed") === "true")).toHaveLength(
      1
    );
    expect(document.documentElement.hasAttribute("data-accent")).toBe(false);
  });

  test("选「紫罗兰」写根属性与持久化；切回默认蓝把属性删掉", async () => {
    const user = userEvent.setup();
    renderPanel(createBridges().bridges);

    await user.click(within(accentGroup()).getByRole("button", { name: "紫罗兰" }));

    expect(document.documentElement.getAttribute("data-accent")).toBe("violet");
    expect(localStorage.getItem(ACCENT_STORAGE_KEY)).toBe("violet");
    expect(within(accentGroup()).getByRole("button", { name: "紫罗兰" })).toHaveAttribute(
      "aria-pressed",
      "true"
    );

    await user.click(within(accentGroup()).getByRole("button", { name: blueLabel }));

    expect(document.documentElement.hasAttribute("data-accent")).toBe(false);
    expect(localStorage.getItem(ACCENT_STORAGE_KEY)).toBe("blue");
    expect(within(accentGroup()).getByRole("button", { name: blueLabel })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
  });

  test("高对比度档仍显示选择器，并说明强调色此刻不生效", async () => {
    // useContrast 读的是内存 store；只改根属性不够，要把 store 也拉进高对比度档。
    resetContrastForTest("high");
    renderPanel(createBridges().bridges);

    expect(accentGroup()).toBeVisible();
    expect(screen.getByText(/高对比度档固定使用最高对比色/)).toBeInTheDocument();
    // 选择器不禁用：切回普通档即可用，不该逼用户先改档。
    expect(within(accentGroup()).getByRole("button", { name: "紫罗兰" })).toBeEnabled();
  });
});

describe("ThresholdsPanel · 官方限额读数", () => {
  test("没有快照：说明尚未收到，并给占位命令指引（不写本机绝对路径）", async () => {
    renderPanel(createBridges().bridges);

    expect(screen.getByRole("heading", { name: "官方限额读数", level: 4 })).toBeInTheDocument();
    expect(await screen.findByText(/尚未收到官方读数/)).toBeInTheDocument();
    expect(screen.getByText(/由 Claude Code 调用 cc-analyzer statusline 写入本机，不上传/)).toBeInTheDocument();
    expect(screen.getByText(/--forward/)).toBeInTheDocument();

    // 指引只写占位符：设置面板里出现的是用户自己机器上的路径，复制到 Issue
    // 或截图里就会泄露本地目录。
    const text = screen.getByLabelText("设置").textContent ?? "";
    expect(text).not.toMatch(/\/Users\//);
    expect(text).not.toMatch(/\/app-data\//);
  });

  test("读到 fresh 快照：当前状态 + 捕获时间 + 来源说明", async () => {
    const now = Date.now();
    const capturedAt = now - 2 * 60_000;
    renderPanel(
      createBridges({
        preWritten: {
          "/app-data/rate-limits.json": JSON.stringify({
            captured_at: capturedAt,
            cc_version: "2.1.310",
            session_id: "sess-1",
            rate_limits: {
              five_hour: { used_percentage: 42, resets_at: Math.floor(now / 1000) + 3_600 },
              seven_day: { used_percentage: 31.5, resets_at: Math.floor(now / 1000) + 86_400 }
            }
          })
        }
      }).bridges
    );

    expect(await screen.findByText(/当前读数：5h 42% · 周 31\.5%/)).toBeInTheDocument();
    expect(screen.getByText(/捕获于/)).toBeInTheDocument();
    expect(screen.getByText(/由 Claude Code 调用 cc-analyzer statusline 写入本机，不上传/)).toBeInTheDocument();
  });

  test("stale 快照：说已回退本地估算，不给过期百分比", async () => {
    const now = Date.now();
    renderPanel(
      createBridges({
        preWritten: {
          "/app-data/rate-limits.json": JSON.stringify({
            captured_at: now - 6 * 3_600_000,
            rate_limits: {
              five_hour: { used_percentage: 42, resets_at: Math.floor(now / 1000) + 3_600 },
              seven_day: { used_percentage: 31.5, resets_at: Math.floor(now / 1000) + 86_400 }
            }
          })
        }
      }).bridges
    );

    expect(await screen.findByText(/快照已过期.*已回退本地估算/)).toBeInTheDocument();
  });
});

describe("计费窗口 section · 越线提醒（Issue #436）", () => {
  beforeEach(() => {
    resetAlertThresholdForTest();
    resetAlertRulesForTest();
  });

  afterEach(() => {
    setPlan({ id: "none", limitTokens: null, weeklyLimitTokens: null });
    localStorage.clear();
  });

  test("三档阈值、默认 80%；选择 90% 写入持久化", async () => {
    const user = userEvent.setup();
    renderPanel(createBridges().bridges);

    const group = screen.getByRole("radiogroup", { name: "越线提醒阈值" });
    expect(within(group).getAllByRole("radio").map((radio) => radio.textContent)).toEqual([
      "70%",
      "80%",
      "90%"
    ]);
    expect(within(group).getByRole("radio", { name: "80%" })).toHaveAttribute(
      "aria-checked",
      "true"
    );

    await user.click(within(group).getByRole("radio", { name: "90%" }));

    expect(getAlertThreshold()).toBe(90);
    expect(localStorage.getItem(ALERT_THRESHOLD_STORAGE_KEY)).toBe("90");
  });

  test("没有分母时说明「不会提醒」", async () => {
    renderPanel(createBridges().bridges);
    expect(await screen.findByText(/没有分母，不会提醒/)).toBeInTheDocument();
  });

  test("已有周预算：不再说没有分母", async () => {
    setPlan({ id: "none", limitTokens: null, weeklyLimitTokens: 100_000 });
    renderPanel(createBridges().bridges);

    // 等官方读数那一次异步读取落定，避免在 loading 状态下断言。
    await screen.findByText(/尚未收到官方读数|正在读取本机快照/);
    expect(screen.queryByText(/没有分母，不会提醒/)).toBeNull();
  });
});

describe("提醒规则与静音（Issue #537）", () => {
  beforeEach(() => {
    resetAlertRulesForTest();
    resetAlertThresholdForTest();
  });

  afterEach(() => {
    resetAlertRulesForTest();
    setPlan({ id: "none", limitTokens: null, weeklyLimitTokens: null });
    localStorage.clear();
  });

  test("五个规则开关默认全开，可访问名、说明与探针齐全，且不是 switch", () => {
    renderPanel(createBridges().bridges);

    expect(
      screen.getByRole("heading", { name: "提醒规则与静音", level: 5 })
    ).toBeInTheDocument();
    const limit = screen.getByRole("checkbox", { name: "越线提醒" });
    const anomaly = screen.getByRole("checkbox", { name: "异常日提醒" });
    const monthlyBudget = screen.getByRole("checkbox", { name: "月预算提醒" });
    const costAnomaly = screen.getByRole("checkbox", { name: "成本异常日提醒" });
    const system = screen.getByRole("checkbox", { name: "后台系统通知" });
    expect(limit).toBeChecked();
    expect(anomaly).toBeChecked();
    expect(monthlyBudget).toBeChecked();
    expect(costAnomaly).toBeChecked();
    expect(system).toBeChecked();
    expect(limit).toHaveAttribute("data-probe", "alert-rule-limit");
    expect(anomaly).toHaveAttribute("data-probe", "alert-rule-anomaly");
    expect(monthlyBudget).toHaveAttribute("data-probe", "alert-rule-monthly-budget");
    expect(costAnomaly).toHaveAttribute("data-probe", "alert-rule-cost-anomaly");
    expect(system).toHaveAttribute("data-probe", "alert-rule-system");
    expect(screen.queryByRole("switch")).toBeNull();

    const text = screen.getByLabelText("设置").textContent ?? "";
    expect(text).toContain("官方读数与本地估算达到阈值时提醒");
    expect(text).toContain("用量页发现陡升日时提醒一次");
    expect(text).toContain("消耗日历设了月预算后，达到越线阈值与超出时各提醒一次");
    expect(text).toContain("用量页发现单日估算成本陡升时提醒一次");
    expect(text).toContain("含未定价模型的日期不参与判定");
    expect(text).toContain("关闭后不评估、不投递，也不留档");
    expect(text).toContain("关闭后切到后台也只用应用内提示");
    expect(text).toContain("静音期间提醒仍会进入提醒中心");
  });

  test("取消勾选持久化并广播；重开面板保持关闭", async () => {
    const user = userEvent.setup();
    const { bridges } = createBridges();
    const first = renderPanel(bridges);

    await user.click(screen.getByRole("checkbox", { name: "越线提醒" }));
    await user.click(screen.getByRole("checkbox", { name: "异常日提醒" }));
    await user.click(screen.getByRole("checkbox", { name: "月预算提醒" }));
    await user.click(screen.getByRole("checkbox", { name: "成本异常日提醒" }));
    await user.click(screen.getByRole("checkbox", { name: "后台系统通知" }));

    expect(screen.getByRole("checkbox", { name: "越线提醒" })).not.toBeChecked();
    expect(JSON.parse(localStorage.getItem(ALERT_RULES_STORAGE_KEY) ?? "{}")).toEqual({
      limit: false,
      anomaly: false,
      monthlyBudget: false,
      costAnomaly: false,
      systemNotification: false,
      mutedUntil: null
    });

    first.unmount();
    resetAlertRulesForTest();
    renderPanel(bridges);
    expect(screen.getByRole("checkbox", { name: "越线提醒" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "异常日提醒" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "月预算提醒" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "成本异常日提醒" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "后台系统通知" })).not.toBeChecked();
  });

  test("静音分段控件四档齐全、默认关闭；选 1 小时后显示剩余时间与取消静音", async () => {
    const user = userEvent.setup();
    renderPanel(createBridges().bridges);

    const group = screen.getByRole("radiogroup", { name: "静音时长" });
    expect(within(group).getAllByRole("radio").map((radio) => radio.textContent)).toEqual([
      "关闭",
      "1 小时",
      "4 小时",
      "24 小时"
    ]);
    expect(within(group).getByRole("radio", { name: "关闭" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    expect(screen.getByText("未静音")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "取消静音" })).toBeNull();

    await user.click(within(group).getByRole("radio", { name: "1 小时" }));

    expect(within(group).getByRole("radio", { name: "1 小时" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    const status = document.querySelector<HTMLElement>('[data-probe="alert-mute-status"]');
    expect(status).not.toBeNull();
    expect(status?.textContent).toMatch(/^静音中 · 还剩 1 小时 0 分（至 \d{2}:\d{2}）$/);
    expect(screen.getByRole("button", { name: "取消静音" })).toBeInTheDocument();

    const stored = JSON.parse(localStorage.getItem(ALERT_RULES_STORAGE_KEY) ?? "{}") as {
      mutedUntil: number;
    };
    const expected = Date.now() + 3_600_000;
    expect(stored.mutedUntil).toBeGreaterThan(expected - 5_000);
    expect(stored.mutedUntil).toBeLessThan(expected + 5_000);
  });

  test("静音中选中态按剩余时长归入档位；选 24 小时为 24 小时，取消静音回到关闭", async () => {
    const user = userEvent.setup();
    renderPanel(createBridges().bridges);
    const group = screen.getByRole("radiogroup", { name: "静音时长" });

    await user.click(within(group).getByRole("radio", { name: "24 小时" }));
    expect(within(group).getByRole("radio", { name: "24 小时" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    expect(
      document.querySelector('[data-probe="alert-mute-status"]')?.textContent
    ).toMatch(/^静音中 · 还剩 24 小时 0 分/);

    await user.click(screen.getByRole("button", { name: "取消静音" }));
    expect(within(group).getByRole("radio", { name: "关闭" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    expect(screen.getByText("未静音")).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(ALERT_RULES_STORAGE_KEY) ?? "{}").mutedUntil).toBeNull();
  });

  test("选「关闭」即取消静音", async () => {
    const user = userEvent.setup();
    setMuteUntil(Date.now() + 3_600_000);
    renderPanel(createBridges().bridges);
    const group = screen.getByRole("radiogroup", { name: "静音时长" });
    expect(within(group).getByRole("radio", { name: "1 小时" })).toHaveAttribute(
      "aria-checked",
      "true"
    );

    await user.click(within(group).getByRole("radio", { name: "关闭" }));
    expect(within(group).getByRole("radio", { name: "关闭" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    expect(screen.getByText("未静音")).toBeInTheDocument();
  });

  test("静音已到期显示「已恢复」，分段控件回到关闭且不再显示取消静音", () => {
    setMuteUntil(Date.now() - 60_000);
    renderPanel(createBridges().bridges);

    expect(screen.getByText("静音已结束，提醒已恢复。")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "取消静音" })).toBeNull();
    const group = screen.getByRole("radiogroup", { name: "静音时长" });
    expect(within(group).getByRole("radio", { name: "关闭" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
  });

  test("静音中剩余时间随时间推进刷新，到期自动回到已恢复", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 20, 12, 0, 0));
    try {
      setMuteUntil(Date.now() + 2 * 3_600_000 + 30 * 60_000);
      renderPanel(createBridges().bridges);
      expect(
        document.querySelector('[data-probe="alert-mute-status"]')?.textContent
      ).toContain("还剩 2 小时 30 分");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(
        document.querySelector('[data-probe="alert-mute-status"]')?.textContent
      ).toContain("还剩 2 小时 29 分");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(149 * 60_000);
      });
      expect(screen.getByText("静音已结束，提醒已恢复。")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("模型定价（Issue #487）", () => {
  function addForm(): HTMLElement {
    const form = document.querySelector<HTMLElement>('[data-probe="custom-price-add"]');
    if (!form) throw new Error("找不到新增模型表单");
    return form;
  }

  function notice(): HTMLElement {
    const node = document.querySelector<HTMLElement>('[data-probe="custom-pricing-notice"]');
    if (!node) throw new Error("找不到模型定价的保存提示");
    return node;
  }

  async function fillAddForm(
    user: ReturnType<typeof userEvent.setup>,
    model: string,
    values: { input: string; output: string; cacheCreation: string; cacheRead: string }
  ) {
    const form = addForm();
    await user.type(within(form).getByLabelText("模型 id"), model);
    await user.type(within(form).getByLabelText("输入单价"), values.input);
    await user.type(within(form).getByLabelText("输出单价"), values.output);
    await user.type(within(form).getByLabelText("缓存写入单价"), values.cacheCreation);
    await user.type(within(form).getByLabelText("缓存读取单价"), values.cacheRead);
  }

  test("新增模型：四个单价写进本机存储并显示在列表里", async () => {
    const user = userEvent.setup();
    renderPanel(createBridges().bridges);

    expect(screen.getByRole("heading", { name: "模型定价", level: 4 })).toBeInTheDocument();
    expect(screen.getByText(/还没有自定义价/)).toBeInTheDocument();

    await fillAddForm(user, "deepseek-chat", {
      input: "1",
      output: "2",
      cacheCreation: "3",
      cacheRead: "0.5"
    });
    await user.click(within(addForm()).getByRole("button", { name: "保存单价" }));

    expect(getCustomPrice("deepseek-chat")).toEqual({
      input: 1,
      output: 2,
      cacheCreation: 3,
      cacheRead: 0.5
    });
    const stored = JSON.parse(
      localStorage.getItem(CUSTOM_PRICING_STORAGE_KEY) ?? "{}"
    ) as { models: Record<string, unknown> };
    expect(stored.models["deepseek-chat"]).toEqual({
      input: 1,
      output: 2,
      cacheCreation: 3,
      cacheRead: 0.5
    });

    const row = document.querySelector<HTMLElement>('[data-probe="custom-price-row"]');
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain("deepseek-chat");
    expect(row?.textContent).toContain("$1.00");
    expect(row?.textContent).toContain("$0.50");
    expect(screen.queryByText(/还没有自定义价/)).toBeNull();
    expect(notice()).toHaveTextContent("已保存 deepseek-chat");
  });

  test("同一模型再次保存明确提示覆盖，并且真的覆盖", async () => {
    const user = userEvent.setup();
    renderPanel(createBridges().bridges);

    await fillAddForm(user, "deepseek-chat", {
      input: "1",
      output: "2",
      cacheCreation: "3",
      cacheRead: "0.5"
    });
    await user.click(within(addForm()).getByRole("button", { name: "保存单价" }));

    await fillAddForm(user, "deepseek-chat", {
      input: "9",
      output: "9",
      cacheCreation: "9",
      cacheRead: "9"
    });
    expect(within(addForm()).getByText(/保存会覆盖原有单价/)).toBeInTheDocument();
    await user.click(within(addForm()).getByRole("button", { name: "覆盖单价" }));

    expect(getCustomPrice("deepseek-chat")?.input).toBe(9);
    expect(notice()).toHaveTextContent("已覆盖 deepseek-chat");
  });

  test("编辑与删除：键盘可达，保存后立即生效", async () => {
    const user = userEvent.setup();
    renderPanel(createBridges().bridges);

    await fillAddForm(user, "deepseek-chat", {
      input: "1",
      output: "2",
      cacheCreation: "3",
      cacheRead: "0.5"
    });
    await user.click(within(addForm()).getByRole("button", { name: "保存单价" }));

    await user.click(screen.getByRole("button", { name: "编辑" }));
    const edit = document.querySelector<HTMLElement>('[data-probe="custom-price-edit"]');
    expect(edit).not.toBeNull();
    const input = within(edit as HTMLElement).getByLabelText("deepseek-chat 输入单价");
    await user.clear(input);
    await user.type(input, "5");
    await user.click(within(edit as HTMLElement).getByRole("button", { name: "保存" }));

    expect(getCustomPrice("deepseek-chat")?.input).toBe(5);

    await user.click(screen.getByRole("button", { name: "删除" }));
    expect(getCustomPrice("deepseek-chat")).toBeNull();
    expect(screen.getByText(/还没有自定义价/)).toBeInTheDocument();
    expect(notice()).toHaveTextContent("已删除 deepseek-chat");
  });

  test("键盘提交：在表单里按 Enter 也能保存", async () => {
    const user = userEvent.setup();
    renderPanel(createBridges().bridges);

    await fillAddForm(user, "glm-4", {
      input: "1",
      output: "2",
      cacheCreation: "3",
      cacheRead: "4"
    });
    // 焦点停在最后一个输入框；Enter 走表单的原生提交语义。
    await user.keyboard("{Enter}");

    expect(getCustomPrice("glm-4")).toEqual({
      input: 1,
      output: 2,
      cacheCreation: 3,
      cacheRead: 4
    });
  });

  test("校验：空 id、空单价、负数都给出可读错误且不保存", async () => {
    const user = userEvent.setup();
    renderPanel(createBridges().bridges);

    await user.click(within(addForm()).getByRole("button", { name: "保存单价" }));
    expect(within(addForm()).getByRole("alert")).toHaveTextContent("请填写模型 id");

    await user.type(within(addForm()).getByLabelText("模型 id"), "deepseek-chat");
    await user.type(within(addForm()).getByLabelText("输入单价"), "-5");
    await user.click(within(addForm()).getByRole("button", { name: "保存单价" }));
    expect(within(addForm()).getByRole("alert")).toHaveTextContent("不能为负数");
    expect(getCustomPrice("deepseek-chat")).toBeNull();
  });

  test("坏存储回退：当作没有自定义价，面板照常打开", () => {
    localStorage.setItem(CUSTOM_PRICING_STORAGE_KEY, "{not json");
    __reloadCustomPricingForTest();

    renderPanel(createBridges().bridges);

    expect(screen.getByRole("heading", { name: "模型定价", level: 4 })).toBeInTheDocument();
    expect(screen.getByText(/还没有自定义价/)).toBeInTheDocument();
    expect(document.querySelectorAll('[data-probe="custom-price-row"]')).toHaveLength(0);
  });
});

describe("模型定价 · 单价显示精度（Issue #487）", () => {
  test("小于 1 美分的非零单价保留 4 位小数，不印成 $0.00", async () => {
    const user = userEvent.setup();
    renderPanel(createBridges().bridges);

    const form = document.querySelector<HTMLElement>('[data-probe="custom-price-add"]');
    if (!form) throw new Error("找不到新增模型表单");
    await user.type(within(form).getByLabelText("模型 id"), "deepseek-chat");
    await user.type(within(form).getByLabelText("输入单价"), "0.14");
    await user.type(within(form).getByLabelText("输出单价"), "0.28");
    await user.type(within(form).getByLabelText("缓存写入单价"), "0.014");
    await user.type(within(form).getByLabelText("缓存读取单价"), "0.0028");
    await user.click(within(form).getByRole("button", { name: "保存单价" }));

    const row = document.querySelector<HTMLElement>('[data-probe="custom-price-row"]');
    expect(row?.textContent).toContain("$0.14");
    expect(row?.textContent).toContain("$0.28");
    expect(row?.textContent).toContain("$0.01");
    expect(row?.textContent).toContain("$0.0028");
    expect(row?.textContent).not.toMatch(/\$0\.00(?![0-9])/);
  });
});

describe("模型定价 · 导出与导入（Issue #525）", () => {
  const PRICE_A = { input: 1, output: 2, cacheCreation: 3, cacheRead: 0.5 };
  const PRICE_B = { input: 0.14, output: 0.28, cacheCreation: 0.014, cacheRead: 0.0028 };

  function addForm(): HTMLElement {
    const form = document.querySelector<HTMLElement>('[data-probe="custom-price-add"]');
    if (!form) throw new Error("找不到新增模型表单");
    return form;
  }

  async function addModel(
    user: ReturnType<typeof userEvent.setup>,
    model: string,
    values: { input: string; output: string; cacheCreation: string; cacheRead: string }
  ) {
    const form = addForm();
    await user.type(within(form).getByLabelText("模型 id"), model);
    await user.type(within(form).getByLabelText("输入单价"), values.input);
    await user.type(within(form).getByLabelText("输出单价"), values.output);
    await user.type(within(form).getByLabelText("缓存写入单价"), values.cacheCreation);
    await user.type(within(form).getByLabelText("缓存读取单价"), values.cacheRead);
    await user.click(within(form).getByRole("button", { name: "保存单价" }));
  }

  function importFile(models: Record<string, unknown>): string {
    return JSON.stringify({
      schema: "cc-analyzer.custom-pricing",
      version: 1,
      exportedAt: "2026-12-22T08:09:10.000Z",
      models
    });
  }

  test("没有自定义价时导出按钮禁用并说明原因，导入按钮仍可用", () => {
    renderPanel(createBridges().bridges);

    const exportButton = screen.getByRole("button", { name: "导出价格…" });
    expect(exportButton).toBeDisabled();
    expect(exportButton).toHaveAttribute("title", "还没有自定义模型价格");
    expect(screen.getByRole("button", { name: "导入价格…" })).toBeEnabled();
  });

  test("导出：取消不报错，成功后提示模型数并写入只含单价的 JSON", async () => {
    const user = userEvent.setup();
    const { bridges, written } = createBridges({
      saveTextPath: "/Users/tester/custom-pricing.json"
    });
    renderPanel(bridges);
    await addModel(user, "deepseek-chat", {
      input: "1",
      output: "2",
      cacheCreation: "3",
      cacheRead: "0.5"
    });

    await user.click(screen.getByRole("button", { name: "导出价格…" }));
    expect(await screen.findByText("已导出自定义价格（1 个模型）")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();

    const saveText = vi.mocked(bridges.dialog.saveText);
    expect(saveText).toHaveBeenCalledTimes(1);
    const [defaultName, contents, options] = saveText.mock.calls[0]!;
    expect(defaultName).toMatch(/^cc-analyzer-custom-pricing-\d{4}-\d{2}-\d{2}\.json$/);
    expect(options).toEqual({
      title: "导出自定义模型价格",
      filterName: "JSON",
      extensions: ["json"]
    });
    const doc = JSON.parse(contents) as {
      schema: string;
      version: number;
      exportedAt: string;
      models: Record<string, unknown>;
    };
    expect(Object.keys(doc)).toEqual(["schema", "version", "exportedAt", "models"]);
    expect(doc.schema).toBe("cc-analyzer.custom-pricing");
    expect(doc.version).toBe(1);
    expect(doc.models).toEqual({ "deepseek-chat": PRICE_A });
    expect(written["/Users/tester/custom-pricing.json"]).toBe(contents);
    // 不导出任何会话数据或本机路径。
    expect(contents).not.toContain("/Users/");
    expect(contents).not.toContain(".jsonl");
  });

  test("导出取消：不显示成功或失败提示", async () => {
    const user = userEvent.setup();
    const { bridges } = createBridges({ saveTextPath: null });
    renderPanel(bridges);
    await addModel(user, "deepseek-chat", {
      input: "1",
      output: "2",
      cacheCreation: "3",
      cacheRead: "0.5"
    });

    await user.click(screen.getByRole("button", { name: "导出价格…" }));
    await waitFor(() => expect(bridges.dialog.saveText).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/已导出自定义价格/)).toBeNull();
  });

  test("导出失败：role=alert 且不泄露宿主错误里的绝对路径", async () => {
    const user = userEvent.setup();
    const { bridges } = createBridges({
      saveTextError: new Error("EACCES: /Users/tester/secret/path.json")
    });
    renderPanel(bridges);
    await addModel(user, "deepseek-chat", {
      input: "1",
      output: "2",
      cacheCreation: "3",
      cacheRead: "0.5"
    });

    await user.click(screen.getByRole("button", { name: "导出价格…" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("导出失败");
    expect(alert.textContent).not.toContain("/Users/");
    expect(screen.queryByText(/已导出自定义价格/)).toBeNull();
  });

  test("导入成功：四种计数读数、状态刷新、跳过原因可展开，且只通知一次", async () => {
    const user = userEvent.setup();
    __setCustomPricingForTest({
      models: {
        "deepseek-chat": PRICE_A,
        "glm-4": { input: 1, output: 1, cacheCreation: 1, cacheRead: 1 }
      }
    });
    const contents = importFile({
      "deepseek-chat": PRICE_A,
      "glm-4": PRICE_B,
      qwen: PRICE_B,
      bad: { ...PRICE_A, output: -1 }
    });
    const { bridges } = createBridges({
      openPath: "/Users/tester/prices.json",
      preWritten: { "/Users/tester/prices.json": contents }
    });
    renderPanel(bridges);

    const listener = vi.fn();
    const unsubscribe = subscribeCustomPricing(listener);
    try {
      await user.click(screen.getByRole("button", { name: "导入价格…" }));
      const readout = await waitFor(() => {
        const node = document.querySelector<HTMLElement>(
          '[data-probe="custom-pricing-import-readout"]'
        );
        if (!node) throw new Error("导入读数还没出现");
        return node;
      });
      expect(readout).toHaveTextContent("新增 1 · 覆盖 1 · 未变 1 · 跳过 1");
      expect(listener).toHaveBeenCalledTimes(1);
      expect(getCustomPrice("deepseek-chat")).toEqual(PRICE_A);
      expect(getCustomPrice("glm-4")).toEqual(PRICE_B);
      expect(getCustomPrice("qwen")).toEqual(PRICE_B);
      expect(getCustomPrice("bad")).toBeNull();
      expect(document.querySelectorAll('[data-probe="custom-price-row"]')).toHaveLength(3);
      expect(screen.queryByRole("alert")).toBeNull();

      const details = document.querySelector<HTMLDetailsElement>(
        '[data-probe="custom-pricing-skipped"]'
      );
      expect(details).not.toBeNull();
      expect(details?.querySelector("summary")).toHaveTextContent("查看跳过原因（1）");
      expect(details?.textContent).toContain("bad");
      expect(details?.textContent).toContain("不能为负数");
    } finally {
      unsubscribe();
    }
  });

  test("导入取消：不报错、不改变现有价格", async () => {
    const user = userEvent.setup();
    __setCustomPricingForTest({ models: { "deepseek-chat": PRICE_A } });
    const { bridges } = createBridges({ openPath: null });
    renderPanel(bridges);

    const listener = vi.fn();
    const unsubscribe = subscribeCustomPricing(listener);
    try {
      await user.click(screen.getByRole("button", { name: "导入价格…" }));
      await waitFor(() => expect(bridges.dialog.openFile).toHaveBeenCalledTimes(1));
      expect(screen.queryByRole("alert")).toBeNull();
      expect(document.querySelector('[data-probe="custom-pricing-import-result"]')).toBeNull();
      expect(listener).not.toHaveBeenCalled();
      expect(getCustomPrice("deepseek-chat")).toEqual(PRICE_A);
    } finally {
      unsubscribe();
    }
  });

  test("导入坏文件：role=alert 且不改变现有价格", async () => {
    const user = userEvent.setup();
    __setCustomPricingForTest({ models: { "deepseek-chat": PRICE_A } });
    const { bridges } = createBridges({
      openPath: "/Users/tester/broken.json",
      preWritten: { "/Users/tester/broken.json": '{"schema":"wrong","version":1,"models":{}}' }
    });
    renderPanel(bridges);

    const listener = vi.fn();
    const unsubscribe = subscribeCustomPricing(listener);
    try {
      await user.click(screen.getByRole("button", { name: "导入价格…" }));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("导入失败");
      expect(alert).toHaveTextContent("schema");
      expect(alert.textContent).not.toContain("/Users/");
      expect(listener).not.toHaveBeenCalled();
      expect(getCustomPrice("deepseek-chat")).toEqual(PRICE_A);
      expect(document.querySelectorAll('[data-probe="custom-price-row"]')).toHaveLength(1);
    } finally {
      unsubscribe();
    }
  });

  test("导入读取失败：报文件名与原因，不改变现有价格", async () => {
    const user = userEvent.setup();
    __setCustomPricingForTest({ models: { "deepseek-chat": PRICE_A } });
    const { bridges } = createBridges({ openPath: "/Users/tester/missing.json" });
    renderPanel(bridges);

    await user.click(screen.getByRole("button", { name: "导入价格…" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("missing.json");
    expect(alert).toHaveTextContent("无法读取");
    expect(alert.textContent).not.toContain("/Users/");
    expect(getCustomPrice("deepseek-chat")).toEqual(PRICE_A);
  });
});

describe("本地数据（Issue #510）", () => {
  const APP_DATA = "/app-data";
  const PROJECTION = `${APP_DATA}/claude-projection-cache-v1.json`;
  const CODEX = `${APP_DATA}/codex-parse-cache-v1.json`;
  const META = `${APP_DATA}/meta-cache-v6.json`;
  const ARCHIVE = `${APP_DATA}/archive`;

  function localRow(id: "projection" | "codex" | "meta" | "archive"): HTMLElement {
    const probe = id === "archive" ? "local-data-archive" : `local-data-cache-${id}`;
    const node = document.querySelector<HTMLElement>(`[data-probe="${probe}"]`);
    if (!node) throw new Error(`找不到本地数据行 ${probe}`);
    return node;
  }

  function localSection(): HTMLElement {
    const heading = screen.getByRole("heading", { name: "本地数据", level: 4 });
    const section = heading.closest("section");
    if (!section) throw new Error("找不到本地数据小节");
    return section;
  }

  test("显示三个缓存的真实占用与归档的文件数 / 字节数，归档没有清理按钮", async () => {
    const { bridges } = createBridges({
      preWritten: {
        [PROJECTION]: "p".repeat(2048),
        [META]: "m".repeat(1536),
        [`${ARCHIVE}/-repo-demo/a.jsonl`]: "a".repeat(1024),
        [`${ARCHIVE}/-repo-demo/b.jsonl`]: "b".repeat(512)
      }
    });
    renderPanel(bridges);

    await waitFor(() =>
      expect(within(localRow("projection")).getByText("2.0 KB")).toBeInTheDocument()
    );
    expect(within(localRow("codex")).getByText("不存在")).toBeInTheDocument();
    expect(within(localRow("meta")).getByText("1.5 KB")).toBeInTheDocument();
    expect(within(localRow("archive")).getByText("2 个文件 · 1.5 KB")).toBeInTheDocument();

    // 名称与文件名都在，但界面不显示应用数据目录的绝对路径。
    expect(within(localRow("projection")).getByText("会话投影缓存")).toBeInTheDocument();
    expect(
      within(localRow("projection")).getByText("claude-projection-cache-v1.json")
    ).toBeInTheDocument();
    expect(within(localSection()).queryByText(/\/app-data/)).toBeNull();

    // 只读小节说明与三条「清理」按钮；归档行没有任何按钮。
    expect(within(localSection()).getByText(/缓存是可再生的/)).toBeInTheDocument();
    expect(within(localSection()).getByText(/不动原始日志与归档副本/)).toBeInTheDocument();
    expect(within(localSection()).getAllByRole("button", { name: "清理" })).toHaveLength(3);
    expect(within(localRow("archive")).queryByRole("button")).toBeNull();
    expect(localSection().textContent).toContain("归档副本不会在这里删除");
  });

  test("空态：三个缓存都不存在，归档尚未归档", async () => {
    renderPanel(createBridges().bridges);

    await waitFor(() => {
      for (const id of ["projection", "codex", "meta"] as const) {
        expect(within(localRow(id)).getByText("不存在")).toBeInTheDocument();
      }
    });
    expect(within(localRow("archive")).getByText("尚未归档")).toBeInTheDocument();
  });

  test("清理要二次确认：取消不写盘；确认后写回合法空缓存、占用变为不存在并给状态；重开面板保持", async () => {
    const user = userEvent.setup();
    const seed = "p".repeat(2048);
    const { bridges, written } = createBridges({
      preWritten: {
        [PROJECTION]: seed,
        [`${ARCHIVE}/-repo-demo/keep.jsonl`]: "k".repeat(1024)
      }
    });
    const view = renderPanel(bridges);

    await waitFor(() =>
      expect(within(localRow("projection")).getByText("2.0 KB")).toBeInTheDocument()
    );
    const row = localRow("projection");
    await user.click(within(row).getByRole("button", { name: "清理" }));

    expect(within(row).getByText("确认清理？")).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "确认" })).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "取消" })).toBeInTheDocument();
    // 二次确认前什么也没写。
    expect(written[PROJECTION]).toBe(seed);

    // 取消：恢复原状，仍是「清理」。
    await user.click(within(row).getByRole("button", { name: "取消" }));
    expect(within(row).queryByText("确认清理？")).toBeNull();
    expect(within(row).getByRole("button", { name: "清理" })).toBeInTheDocument();
    expect(written[PROJECTION]).toBe(seed);

    // 键盘 Esc 也取消，不触发任何写盘。
    await user.click(within(row).getByRole("button", { name: "清理" }));
    await user.keyboard("{Escape}");
    expect(within(row).queryByText("确认清理？")).toBeNull();
    expect(written[PROJECTION]).toBe(seed);

    await user.click(within(row).getByRole("button", { name: "清理" }));
    await user.click(within(row).getByRole("button", { name: "确认" }));

    await waitFor(() => expect(within(row).getByText("不存在")).toBeInTheDocument());
    expect(JSON.parse(written[PROJECTION]!)).toEqual({ version: 1, entries: {} });
    const status = within(localSection()).getByRole("status");
    expect(status).toHaveTextContent("已清理「会话投影缓存」");
    // 归档完全不动。
    expect(within(localRow("archive")).getByText("1 个文件 · 1.0 KB")).toBeInTheDocument();
    expect(written[`${ARCHIVE}/-repo-demo/keep.jsonl`]).toBe("k".repeat(1024));

    // 重开面板：投影仍是不存在，归档仍在。
    view.unmount();
    renderPanel(bridges);
    await waitFor(() =>
      expect(within(localRow("projection")).getByText("不存在")).toBeInTheDocument()
    );
    expect(within(localRow("archive")).getByText("1 个文件 · 1.0 KB")).toBeInTheDocument();
  });

  test("清理三个缓存各自写回对应版本的空结构", async () => {
    const user = userEvent.setup();
    const { bridges, written } = createBridges({
      preWritten: {
        [PROJECTION]: "p".repeat(2048),
        [CODEX]: "c".repeat(1024),
        [META]: "m".repeat(1536)
      }
    });
    renderPanel(bridges);
    await waitFor(() =>
      expect(within(localRow("projection")).getByText("2.0 KB")).toBeInTheDocument()
    );

    for (const [id, label] of [
      ["projection", "会话投影缓存"],
      ["codex", "Codex 解析缓存"],
      ["meta", "元数据缓存"]
    ] as const) {
      const row = localRow(id);
      await user.click(within(row).getByRole("button", { name: "清理" }));
      await user.click(within(row).getByRole("button", { name: "确认" }));
      await waitFor(() => expect(within(row).getByText("不存在")).toBeInTheDocument());
      expect(within(localSection()).getByRole("status")).toHaveTextContent(label);
    }

    expect(JSON.parse(written[PROJECTION]!)).toEqual({ version: 1, entries: {} });
    expect(JSON.parse(written[CODEX]!)).toEqual({ version: 1, entries: {} });
    const meta = JSON.parse(written[META]!) as {
      version: number;
      generatedAt: string;
      entries: Record<string, unknown>;
    };
    expect(meta.version).toBe(6);
    expect(meta.entries).toEqual({});
    expect(typeof meta.generatedAt).toBe("string");
  });

  test("清理进行中禁用确认与取消", async () => {
    const user = userEvent.setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { bridges } = createBridges({
      preWritten: { [PROJECTION]: "p".repeat(2048) },
      holdWrite: () => gate
    });
    renderPanel(bridges);
    await waitFor(() =>
      expect(within(localRow("projection")).getByText("2.0 KB")).toBeInTheDocument()
    );

    const row = localRow("projection");
    await user.click(within(row).getByRole("button", { name: "清理" }));
    await user.click(within(row).getByRole("button", { name: "确认" }));

    const busyConfirm = within(row).getByRole("button", { name: "清理中…" });
    expect(busyConfirm).toBeDisabled();
    expect(busyConfirm).toHaveAttribute("aria-busy", "true");
    expect(within(row).getByRole("button", { name: "取消" })).toBeDisabled();
    // 其他行的清理按钮也暂时禁用，避免并发写。
    expect(within(localRow("codex")).getByRole("button", { name: "清理" })).toBeDisabled();

    release();
    await waitFor(() => expect(within(row).getByText("不存在")).toBeInTheDocument());
    expect(within(localSection()).getByRole("status")).toHaveTextContent("已清理");
  });

  test("写盘失败：就地 role=alert 可读报错，占用保留，不显示成功状态", async () => {
    const user = userEvent.setup();
    const { bridges, written } = createBridges({
      preWritten: {
        [PROJECTION]: "p".repeat(2048),
        [`${ARCHIVE}/-repo-demo/keep.jsonl`]: "k".repeat(1024)
      },
      writeFails: new Error("EACCES: permission denied, open '/app-data/private'")
    });
    renderPanel(bridges);
    await waitFor(() =>
      expect(within(localRow("projection")).getByText("2.0 KB")).toBeInTheDocument()
    );

    const row = localRow("projection");
    await user.click(within(row).getByRole("button", { name: "清理" }));
    await user.click(within(row).getByRole("button", { name: "确认" }));

    const alert = await within(localSection()).findByRole("alert");
    expect(alert).toHaveTextContent("失败");
    expect(alert).toHaveTextContent("权限");
    // 错误信息不得把本机绝对路径或底层错误原文甩到界面。
    expect(alert.textContent).not.toContain("/app-data");
    expect(alert.textContent).not.toContain("private");
    expect(within(localSection()).queryByRole("status")).toBeNull();
    expect(within(row).getByText("2.0 KB")).toBeInTheDocument();
    expect(written[PROJECTION]).toBe("p".repeat(2048));
    // 失败后回到可再次尝试的「清理」。
    expect(within(row).getByRole("button", { name: "清理" })).toBeEnabled();
    expect(within(localRow("archive")).getByText("1 个文件 · 1.0 KB")).toBeInTheDocument();
  });
});

describe("月度报告自动归档 section", () => {
  test("默认开、说明写清归档位置与隐私边界，且是 checkbox", () => {
    renderPanel(createBridges().bridges);

    const toggle = screen.getByRole("checkbox", { name: "月度报告自动归档" });
    expect(toggle).toBeChecked();
    expect(screen.queryByRole("switch")).toBeNull();

    const field = toggle.closest("label");
    expect(field?.textContent).toContain("每月首次打开用量页时为上月生成 Markdown 报告");
    expect(field?.textContent).toContain("应用数据目录");
    expect(field?.textContent).toContain("不上传");
    expect(field?.textContent).toContain("不弹通知");
    expect(field?.textContent).toContain("不会删除旧报告");
    expect(screen.getByRole("heading", { name: "月度报告归档", level: 4 })).toBeInTheDocument();
  });

  test("关闭后写入 localStorage；重新打开时保持关闭", async () => {
    const user = userEvent.setup();
    const { bridges } = createBridges();
    const first = renderPanel(bridges);

    const toggle = screen.getByRole("checkbox", { name: "月度报告自动归档" });
    await user.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(localStorage.getItem(MONTHLY_REPORT_AUTO_KEY)).toBe("false");

    first.unmount();
    renderPanel(bridges);
    const reopened = screen.getByRole("checkbox", { name: "月度报告自动归档" });
    expect(reopened).not.toBeChecked();
  });

  test("存储里是关闭值时初始为未勾选，重新勾选后持久化为 true", async () => {
    const user = userEvent.setup();
    localStorage.setItem(MONTHLY_REPORT_AUTO_KEY, "0");
    renderPanel(createBridges().bridges);

    const toggle = screen.getByRole("checkbox", { name: "月度报告自动归档" });
    expect(toggle).not.toBeChecked();

    await user.click(toggle);
    expect(toggle).toBeChecked();
    expect(localStorage.getItem(MONTHLY_REPORT_AUTO_KEY)).toBe("true");
  });
});
