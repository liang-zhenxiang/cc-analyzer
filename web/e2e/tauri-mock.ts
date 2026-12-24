/**
 * 在**真实边界**上打桩：注入 `window.__TAURI_INTERNALS__`。
 *
 * `@tauri-apps/api` 的 `invoke()` 最终就是 `window.__TAURI_INTERNALS__.invoke(...)`，
 * `listen()` 则走 `plugin:event|listen`。所以只要提供这一层，
 * **应用代码一行都不用改**，测的就是真实的生产构建产物——
 * 不需要为测试单独出一份 bundle，也不会把测试代码带进发布包。
 *
 * 相比「换掉 bridges 实现」，这样打桩还顺带覆盖了 `web/src/api/tauri.ts`
 * 本身：命令名拼错、参数名写错，测试同样会发现。
 */

import type { BundleEntry, BundleManifest } from "../src/api/types";

export type MockScenario = {
  /** 家目录；会话从 `<home>/.claude/projects/` 下发现 */
  home: string;
  /** 应用数据目录（元数据缓存写在这里） */
  appData: string;
  /** 虚拟文件：绝对路径 → 内容 */
  files: Record<string, string>;
  /** 显式声明的空目录（只靠 files 推导不出来） */
  emptyDirs?: string[];
  /** 实时监控：端口与是否可达 */
  monitor?: { port: number; alive: boolean };
  /** `run_lines` 调用 `claude` 时逐行吐出的内容 */
  claudeStdout?: string[];
  /** `run_lines` 的返回；默认成功 */
  claudeResult?: { ok: boolean; error?: string; stderr?: string };
  /** `plugin:dialog|save` 返回的路径；null 表示用户取消 */
  savePath?: string | null;
  /** `plugin:dialog|open` 返回的路径；null 表示用户取消 */
  openPath?: string | null;
  /**
   * 这些目录读起来会报「权限不足」而不是「不存在」。
   *
   * 开箱自检对两者分档：不存在 → 欢迎层（引导去装 / 去看演示），不可读 →
   * 保留主界面与可重试的错误态。真实世界两种都会发生，夹具必须能分别触发。
   */
  unreadablePaths?: string[];
  /**
   * 导入归档包时 Rust 侧应当交回的清单与解出的文件。
   *
   * `stagedPath` 由桩按前端现传的 `stagingDir` 现算——真实 Rust 也只会往那个
   * 临时目录里写，夹具不能假设一个具体的时间戳目录名。
   */
  bundleImport?: {
    manifest: BundleManifest;
    files: Array<{ entry: BundleEntry; contents: string }>;
  };
  /** 让 `import_archive_bundle` 抛错（口令错 / 校验失败）。 */
  bundleImportError?: string;
  /**
   * 每次读取 `.jsonl` 会话原文前等待的毫秒数。
   *
   * 只用于「两段式加载」（Issue #455）的端到端取证：第一段命中投影缓存时
   * 不读原文，第二段补载正文才会走 `read_text`。给这一段人为延时，才能
   * 稳定地断言「数字先出现、正文后恢复」，而不依赖测试机有多快。
   */
  readDelayMs?: number;
  /** 更新检查：缺省「已是最新」；给版本号则报有更新 */
  updater?: { currentVersion?: string; version?: string; notes?: string | null };
  /**
   * 虚拟文件系统的 mtime（毫秒）。缺省是一个固定旧值，够「文件存在且可读」的
   * 断言用；托盘读数按 mtime 收窄扫描，需要「mtime 近期」的场景（tray-readout）
   * 才显式给一个贴近 Date.now() 的值。
   */
  statMtimeMs?: number;
  /**
   * **逐文件**的 mtime（毫秒；绝对路径 → mtime），优先于 `statMtimeMs`。
   *
   * 托盘按文件 mtime 收窄扫描，脉搏的新近度（live / recent / idle）更是 mtime
   * 的推论——一份场景要让几个会话各占一档，就得逐文件给时间。缺省仍是
   * `statMtimeMs ?? 1_700_000_000_000`：不给这个字段时行为与从前逐字相同。
   */
  fileMtimes?: Record<string, number>;
  /**
   * **逐文件**的 Codex 预筛读取延迟（毫秒；绝对路径 → 延迟）。
   *
   * 只用于 Codex 渐进扫描（Issue #539）的端到端取证：把 >90 天历史文件的
   * `read_codex_token_lines` 挂住，才能稳定断言第一段不等它、先发布近期数据，
   * 补全提示在场。未列出的文件不延迟。
   */
  codexReadDelays?: Record<string, number>;
};

/**
 * 桩额外挂在 `window` 上的测试钩子。名字与签名是 e2e 用例的契约，
 * **只在桩内存在，生产构建里没有这些属性**。
 *
 * 读它们时按 `window as unknown as CcaE2EHooks` 取类型即可（钩子是桩装的，
 * 页面上一定在）。
 */
export type CcaE2EHooks = {
  /**
   * 改写 / 新增一个虚拟文件；`mtimeMs` 缺省取 `Date.now()`（真实写入会更新
   * mtime）。返回写入后的 mtime，方便断言。
   */
  __CCA_E2E_SET_FILE__(path: string, contents: string, mtimeMs?: number): number;
  /**
   * 追加内容到虚拟文件尾并更新 mtime（缺省 `Date.now()`）。追加语义比整文件
   * 替换更贴近真实写入——「两拍之间会话长一截」靠它。返回写入后的 mtime。
   */
  __CCA_E2E_APPEND_FILE__(path: string, text: string, mtimeMs?: number): number;
  /** 读当前 mtime；口径与 `stat` 一致（逐文件 → `statMtimeMs` → 固定旧值）。 */
  __CCA_E2E_MTIME__(path: string): number;
  /** 每一次 `invoke` 的 `{ op, args }` 记账。调试用，行为保持不变。 */
  __CCA_E2E_LOG__: Array<{ op: string; args: unknown[] }>;
  /**
   * 系统通知的记账（Issue #436）。真实 Tauri 里插件会把 `window.Notification`
   * 换成走 IPC 的实现；e2e 没有原生插件，所以桩在同一个边界上换成记事本，
   * 断言「发了什么」而不是「系统是否真的弹了」。
   */
  __CCA_NOTIFICATIONS__: Array<{ title: string; body?: string }>;
};

/** 这个函数体在浏览器里运行，因此必须自包含（不能引用外部作用域） */
export function installTauriMock(scenario: MockScenario): void {
  const norm = (p: string) => (p.replace(/\/+$/, "") === "" ? "/" : p.replace(/\/+$/, ""));
  const parentOf = (p: string) => {
    const n = norm(p);
    const i = n.lastIndexOf("/");
    return i <= 0 ? "/" : n.slice(0, i);
  };
  const baseOf = (p: string) => {
    const n = norm(p);
    return n.slice(n.lastIndexOf("/") + 1);
  };

  const files: Record<string, string> = Object.assign({}, scenario.files);
  const emptyDirs = new Set((scenario.emptyDirs ?? []).map(norm));
  const log: Array<{ op: string; args: unknown[] }> = [];
  const listeners = new Map<string, number[]>();

  /**
   * 虚拟文件在**同一测试内的刷新**之间保持（Issue #455）。
   *
   * 真实应用重启后磁盘还在，投影缓存正是靠这一点加速冷启动；而桩每次
   * `installTauriMock` 都会重置内存里的 `files`，刷新等于把所有磁盘写丢，
   * 「先写缓存、再刷新命中的」这条路就永远测不到。sessionStorage 是测试内
   * 唯一的、跨导航保留的介质（Playwright 每个用例一个全新 context，不会
   * 串味），任何写操作后同步一份即可。
   */
  const PERSIST_KEY = "__CCA_E2E_FILES_V1__";
  const persistedFiles = (() => {
    try {
      const raw = sessionStorage.getItem(PERSIST_KEY);
      if (!raw) return {} as Record<string, string>;
      const parsed: unknown = JSON.parse(raw);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, string>)
        : {};
    } catch {
      return {} as Record<string, string>;
    }
  })();
  Object.assign(files, persistedFiles);
  const persistFiles = () => {
    try {
      sessionStorage.setItem(PERSIST_KEY, JSON.stringify(files));
    } catch {
      // 容量不足 / 隐私模式：桩的持久化只是测试便利，不能反过来打断用例。
    }
  };

  // 缺省 mtime：一个固定的旧值，够「文件存在且可读」的断言用。要「mtime 近期」
  // 就逐文件给——全局的 `scenario.statMtimeMs`，或 `fileMtimes` / 三个测试钩子。
  const DEFAULT_FILE_MTIME_MS = 1_700_000_000_000;
  const fileMtimes: Record<string, number | undefined> = {};
  for (const [path, mtimeMs] of Object.entries(scenario.fileMtimes ?? {})) {
    fileMtimes[norm(path)] = mtimeMs;
  }
  const mtimeOf = (path: string): number => {
    const key = norm(path);
    return fileMtimes[key] ?? scenario.statMtimeMs ?? DEFAULT_FILE_MTIME_MS;
  };

  (window as unknown as Record<string, unknown>).__CCA_E2E_LOG__ = log;
  const record = (op: string, ...args: unknown[]) => {
    log.push({ op, args });
  };

  // 脉搏（Issue #203）要「两拍之间文件长一截」：真实写入是追加，不是整文件替换。
  // 这三个钩子只在桩内存在，生产构建里没有它们。
  const hooks = window as unknown as CcaE2EHooks;
  hooks.__CCA_E2E_SET_FILE__ = (path, contents, mtimeMs) => {
    const key = norm(String(path));
    files[key] = String(contents);
    fileMtimes[key] = mtimeMs ?? Date.now();
    persistFiles();
    return fileMtimes[key] as number;
  };
  hooks.__CCA_E2E_APPEND_FILE__ = (path, text, mtimeMs) => {
    const key = norm(String(path));
    files[key] = `${files[key] ?? ""}${String(text)}`;
    fileMtimes[key] = mtimeMs ?? Date.now();
    persistFiles();
    return fileMtimes[key] as number;
  };
  hooks.__CCA_E2E_MTIME__ = (path) => mtimeOf(String(path));

  // 剪贴板不在 Tauri 边界上，但 e2e 需要一条**确定性**的写入通道：Chromium
  // 未授权时会拒绝 `navigator.clipboard.writeText`、WebKit 放行，两条分支来自
  // 浏览器权限模型而非产品行为（见 record-detail.spec.ts 的说明）。用桩把写入
  // 记下来，「点一下复制到的到底是什么」才能被逐字符断言。
  const clipboardWrites: string[] = [];
  (window as unknown as Record<string, unknown>).__CCA_CLIPBOARD__ = clipboardWrites;
  Object.defineProperty(window.navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        clipboardWrites.push(text);
      }
    }
  });

  // 系统通知（Issue #436）：真实桌面宿主里 notification 插件会注入一个走 IPC 的
  // `window.Notification`；这里换成同形状的记载器。权限恒为 granted，e2e 才能
  // 走到「真正发送」这一支而不必等系统授权对话框。
  const sentNotifications: Array<{ title: string; body?: string }> = [];
  (window as unknown as Record<string, unknown>).__CCA_NOTIFICATIONS__ = sentNotifications;
  class MockNotification {
    static permission = "granted";
    static requestPermission = async () => "granted";
    constructor(title: string, options?: { body?: string }) {
      sentNotifications.push({ title, body: options?.body });
    }
    close() {
      // 桩不需要清理；保留方法与真实 Notification 同形。
    }
  }
  Object.defineProperty(window, "Notification", {
    configurable: true,
    writable: true,
    value: MockNotification
  });

  let callbackSeq = 0;
  const internals = {
    transformCallback(cb: (payload: unknown) => void, once?: boolean) {
      const id = ++callbackSeq;
      (window as unknown as Record<string, unknown>)[`_${id}`] = (payload: unknown) => {
        cb(payload);
        if (once) delete (window as unknown as Record<string, unknown>)[`_${id}`];
      };
      return id;
    },
    unregisterCallback(id: number) {
      delete (window as unknown as Record<string, unknown>)[`_${id}`];
    },
    async invoke(cmd: string, args: Record<string, unknown> = {}): Promise<unknown> {
      record(cmd, args);
      const a = args as Record<string, never> & Record<string, unknown>;

      const readFile = (path: string): string => {
        const key = norm(String(path));
        const content = files[key];
        if (content === undefined) {
          throw new Error(`E2E 虚拟文件系统：文件不存在 ${key}`);
        }
        return content;
      };

      switch (cmd) {
        case "home_dir":
          return scenario.home;
        case "app_data_dir":
          return scenario.appData;
        case "read_text": {
          const path = String(a.path);
          if (scenario.readDelayMs && path.endsWith(".jsonl")) {
            await new Promise((resolve) => setTimeout(resolve, scenario.readDelayMs));
          }
          return readFile(path);
        }
        case "read_head": {
          const max = Number(a.maxBytes ?? 0);
          return readFile(a.path as unknown as string).slice(0, max);
        }
        case "read_codex_token_lines": {
          // 与 Rust 侧同一套行过滤：只回传三类记录；超长行丢弃。
          // 真实的 Rust 命令用原始字节响应，JS 侧 `tauri.ts` 会按 ArrayBuffer
          // 还原成文本——桩必须返回同一种线格式（Uint8Array）。
          const path = norm(String(a.path));
          const delayMs = scenario.codexReadDelays?.[path];
          if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
          const lines = readFile(path).split(/\r?\n/);
          const kept = lines.filter(
            (line) =>
              line.length <= 8 * 1024 * 1024 &&
              (line.includes('"session_meta"') ||
                line.includes('"turn_context"') ||
                line.includes('"token_usage_record"'))
          );
          return new TextEncoder().encode(kept.length > 0 ? `${kept.join("\n")}\n` : "");
        }
        case "write_text":
          files[norm(String(a.path))] = String(a.contents);
          persistFiles();
          return null;
        case "write_text_atomic":
          // 与真实命令同语义：原子写只影响落盘方式，桩里都落到同一份 files；
          // 投影缓存（Issue #455）走这条路径，缺了它缓存永远写不下去。
          files[norm(String(a.path))] = String(a.contents);
          persistFiles();
          return null;
        case "write_binary":
          // 前端交来的是 base64（PNG 等二进制）。桩不解码——用例断言的是
          // 「交给宿主的内容」，原样存下来即可；解码正确性属于 Rust 命令的职责。
          files[norm(String(a.path))] = String(a.contentsBase64);
          persistFiles();
          return null;
        case "stat": {
          const content = readFile(a.path as unknown as string);
          return {
            is_file: true,
            size: content.length,
            mtime_ms: mtimeOf(String(a.path))
          };
        }
        case "read_dir": {
          const dir = norm(String(a.path));
          if ((scenario.unreadablePaths ?? []).some((p) => norm(p) === dir)) {
            const denied = new Error(
              `EACCES: permission denied, scandir '${dir}'`
            ) as NodeJS.ErrnoException;
            denied.code = "EACCES";
            throw denied;
          }
          // 开关式故障注入：`window.__CCA_E2E_FAIL_SCAN__ = true` 之后，任何一次
          // 目录读取都失败——用来复现「已经有一份列表、刷新却失败了」这条真实路径
          // （首屏就失败是另一条路径，用 brokenScanScenario 的未声明目录触发）。
          if ((window as unknown as Record<string, unknown>).__CCA_E2E_FAIL_SCAN__) {
            const error = new Error(
              `E2E 虚拟文件系统：readDir 遇到未声明的路径 ${dir}。` +
                `请在夹具里声明它——静默返回空数组会把夹具错误伪装成功能缺陷。`
            ) as NodeJS.ErrnoException;
            error.code = "ENOENT";
            throw error;
          }
          const prefix = dir === "/" ? "/" : `${dir}/`;
          const out: Array<{ name: string; is_dir: boolean; is_file: boolean }> = [];
          const seen = new Set<string>();
          for (const file of Object.keys(files)) {
            if (!file.startsWith(prefix)) continue;
            const rest = file.slice(prefix.length);
            if (rest === "") continue;
            const slash = rest.indexOf("/");
            const name = slash === -1 ? rest : rest.slice(0, slash);
            if (seen.has(name)) continue;
            seen.add(name);
            out.push({ name, is_dir: slash !== -1, is_file: slash === -1 });
          }
          for (const declared of emptyDirs) {
            if (parentOf(declared) !== dir) continue;
            const name = baseOf(declared);
            if (seen.has(name)) continue;
            seen.add(name);
            out.push({ name, is_dir: true, is_file: false });
          }
          if (out.length === 0 && !emptyDirs.has(dir)) {
            const known =
              Object.keys(files).some((f) => f.startsWith(prefix)) ||
              Array.from(emptyDirs).some((d) => d.startsWith(prefix));
            if (!known) {
              // 与真实文件系统一致：不存在就是 ENOENT，而不是「未知错误」。
              // 开箱自检靠这个码区分「还没装 / 没数据」与「权限坏了」。
              const error = new Error(
                `E2E 虚拟文件系统：readDir 遇到未声明的路径 ${dir}。` +
                  `请在夹具里声明它——静默返回空数组会把夹具错误伪装成功能缺陷。`
              ) as NodeJS.ErrnoException;
              error.code = "ENOENT";
              throw error;
            }
          }
          return out.sort((x, y) => x.name.localeCompare(y.name));
        }
        case "run_lines": {
          // `listen()` 是通过 plugin:event|listen 注册的：回调存在 window['_<id>'] 上。
          // 这里直接投递给 `proc:line:<streamId>` 的订阅者，不绕 DOM 事件。
          const streamId = String(a.streamId);
          const eventName = `proc:line:${streamId}`;
          const emit = (line: string) => {
            for (const id of listeners.get(eventName) ?? []) {
              const fn = (window as unknown as Record<string, unknown>)[`_${id}`];
              if (typeof fn === "function") {
                (fn as (e: unknown) => void)({ event: eventName, id, payload: line });
              }
            }
          };
          for (const line of scenario.claudeStdout ?? []) emit(line);
          const result = scenario.claudeResult ?? { ok: true, stderr: "" };
          return { ok: result.ok, error: result.error, stderr: result.stderr ?? "" };
        }
        case "cancel_lines":
          return true;
        case "exec_text":
          return { ok: true, out: "" };
        case "spawn_detached":
          return null;
        case "app_version":
          return scenario.updater?.currentVersion ?? "0.0.0-mock";
        case "check_updates": {
          const u = scenario.updater;
          if (u?.version) {
            return {
              available: true,
              currentVersion: u.currentVersion ?? "0.0.0-mock",
              version: u.version,
              notes: u.notes ?? null
            };
          }
          return {
            available: false,
            currentVersion: u?.currentVersion ?? "0.0.0-mock"
          };
        }
        case "install_update":
          return null;
        case "relaunch_app":
          return null;
        case "monitor_port":
          return scenario.monitor?.port ?? 0;
        case "monitor_ping":
          return scenario.monitor?.alive ?? false;
        case "plugin:dialog|save":
          return scenario.savePath ?? null;
        case "plugin:dialog|open":
          return scenario.openPath ?? null;
        case "export_archive_bundle": {
          const entries = (a.entries as BundleEntry[] | undefined) ?? [];
          // 条目数照实报；字节数用条目大小之和近似——e2e 断言的是「命令收到了什么」，
          // 真正产物的字节由 Rust 侧负责。
          return {
            entries: entries.length,
            bytes: entries.reduce((sum, entry) => sum + Number(entry.sizeBytes ?? 0), 0)
          };
        }
        case "import_archive_bundle": {
          if (scenario.bundleImportError) throw new Error(scenario.bundleImportError);
          const spec = scenario.bundleImport;
          if (!spec) {
            throw new Error(
              "E2E 虚拟文件系统：未配置 bundleImport 夹具——静默返回空清单会把夹具错误伪装成功能缺陷。"
            );
          }
          const staging = norm(String(a.stagingDir));
          const outFiles = spec.files.map((file) => {
            const stagedPath = `${staging}/${file.entry.projectLabel}/${baseOf(file.entry.sourcePath)}`;
            files[norm(stagedPath)] = file.contents;
            return { entry: file.entry, stagedPath };
          });
          persistFiles();
          return { manifest: spec.manifest, files: outFiles };
        }
        case "remove_import_staging": {
          // 临时目录里是明文会话：桩也照真实语义把它删掉，好让 e2e 能断言「没留下」。
          const staging = norm(String(a.stagingDir));
          for (const key of Object.keys(files)) {
            if (key === staging || key.startsWith(`${staging}/`)) delete files[key];
          }
          persistFiles();
          return null;
        }
        case "plugin:float|enter":
        case "plugin:float|exit":
          return null;
        // 托盘读数：数字全在 web 侧算好再推过来，这里只要接收不报错。
        // 命令名与 payload 已经由顶部的 `record(cmd, args)` 记账，供 e2e 断言。
        case "update_tray_readout":
        case "set_tray_visible":
          return null;
        case "plugin:event|listen": {
          const event = String(a.event);
          const handlerId = Number(a.handler);
          const list = listeners.get(event) ?? [];
          list.push(handlerId);
          listeners.set(event, list);
          return handlerId;
        }
        case "plugin:event|unlisten": {
          const event = String(a.event);
          const id = Number(a.eventId);
          const list = listeners.get(event) ?? [];
          listeners.set(
            event,
            list.filter((x) => x !== id)
          );
          return null;
        }
        default:
          throw new Error(`E2E mock 未实现的命令：${cmd}`);
      }
    }
  };

  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = internals;
}
