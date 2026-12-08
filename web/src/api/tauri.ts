import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  isPermissionGranted,
  requestPermission,
  sendNotification
} from "@tauri-apps/plugin-notification";
import type {
  Bridges,
  BundleEntry,
  BundleManifest,
  DirEntry,
  ExecTextResult,
  ImportedBundleFile,
  RunLinesResult,
  StatInfo
} from "./types";

function randomId() {
  return crypto.randomUUID();
}

export function installTauriBridges(): Bridges {
  // 只负责弹「保存到哪」：路径交给调用方（前端自己写内容，或让 Rust 侧写包）。
  // 会话导出与 Markdown 报告只差标题与扩展名，共享这一段就不会有两处会漂移的
  // 对话框参数。
  async function savePath(
    defaultName: string,
    options: { title: string; filterName: string; extensions: string[] }
  ): Promise<string | null> {
    return invoke<string | null>("plugin:dialog|save", {
      options: {
        title: options.title,
        defaultPath: defaultName,
        filters: [{ name: options.filterName, extensions: options.extensions }]
      }
    });
  }

  async function saveText(
    defaultName: string,
    contents: string,
    options: { title: string; filterName: string; extensions: string[] }
  ): Promise<string | null> {
    const path = await savePath(defaultName, options);
    if (path) await invoke<void>("write_text", { path, contents });
    return path;
  }

  return {
    fs: {
      readDir: (path) => invoke<DirEntry[]>("read_dir", { path }),
      readText: (path) => invoke<string>("read_text", { path }),
      readHead: (path, maxBytes) => invoke<string>("read_head", { path, maxBytes }),
      // Codex 预筛（Issue #445）：934 MB 的消息原文留在 Rust 侧，只回传
      // 三类记录行。Rust 用原始字节响应（不是 JSON 字符串）避开大字符串的
      // 转义/解析开销；这里还原成文本，解析仍然只在前端 `parseCodexRollout`。
      readCodexTokenLines: async (path) => {
        const raw = await invoke<ArrayBuffer>("read_codex_token_lines", { path });
        return new TextDecoder().decode(new Uint8Array(raw));
      },
      writeText: async (path, contents) => {
        await invoke<void>("write_text", { path, contents });
      },
      writeTextAtomic: async (path, contents) => {
        await invoke<void>("write_text_atomic", { path, contents });
      },
      writeBinary: async (path, contentsBase64) => {
        await invoke<void>("write_binary", { path, contentsBase64 });
      },
      stat: (path) => invoke<StatInfo>("stat", { path }),
      homeDir: () => invoke<string>("home_dir"),
      appDataDir: () => invoke<string>("app_data_dir")
    },
    proc: {
      runLines: async (cmd, args, stdinText, timeoutMs, label, onLine, onStreamId) => {
        const streamId = randomId();
        onStreamId?.(streamId);
        const unlisten = await listen<string>(`proc:line:${streamId}`, (event) => onLine(event.payload));
        try {
          const result = await invoke<RunLinesResult>("run_lines", {
            streamId,
            cmd,
            args,
            stdinText: stdinText ?? null,
            timeoutMs: timeoutMs ?? null,
            label: label ?? null
          });
          return { ...result, error: result.error ?? undefined };
        } finally {
          unlisten();
        }
      },
      cancelLines: (streamId) => invoke<boolean>("cancel_lines", { streamId }),
      execText: async (cmd, args) => {
        const result = await invoke<ExecTextResult>("exec_text", { cmd, args });
        return { ...result, error: result.error ?? undefined };
      },
      spawnDetached: (exe, args, cwd) =>
        invoke<void>("spawn_detached", { exe, args, cwd: cwd ?? null })
    },
    system: {
      openFolder: async (path) => {
        const platform = navigator.platform.toLowerCase();
        if (platform.includes("win")) {
          await invoke<void>("spawn_detached", { exe: "explorer", args: [path], cwd: null });
        } else if (platform.includes("linux")) {
          await invoke<void>("spawn_detached", { exe: "xdg-open", args: [path], cwd: null });
        } else {
          await invoke<void>("spawn_detached", { exe: "open", args: [path], cwd: null });
        }
      },
      openClaudeTerminal: async (sessionId) => {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) {
          throw new Error("sessionId 非法，拒绝打开终端");
        }
        const platform = navigator.platform.toLowerCase();
        if (platform.includes("win")) {
          await invoke<void>("spawn_detached", {
            exe: "cmd.exe",
            args: ["/c", "start", "cmd", "/k", "claude", "--resume", sessionId],
            cwd: null
          });
        } else if (platform.includes("linux")) {
          await invoke<void>("spawn_detached", {
            exe: "x-terminal-emulator",
            args: ["-e", `claude --resume ${sessionId}`],
            cwd: null
          });
        } else {
          await invoke<void>("spawn_detached", {
            exe: "osascript",
            args: ["-e", `tell application "Terminal" to do script "claude --resume ${sessionId}"`],
            cwd: null
          });
        }
      }
    },
    clipboard: {
      writeText: (text) => navigator.clipboard.writeText(text)
    },
    dialog: {
      savePath,
      saveText,
      saveMarkdown: (defaultName, contents) =>
        saveText(defaultName, contents, {
          title: "导出会话分析报告",
          filterName: "Markdown",
          extensions: ["md"]
        }),
      openFile: (options) =>
        invoke<string | null>("plugin:dialog|open", {
          options: {
            title: options.title,
            multiple: false,
            directory: false,
            filters: [{ name: options.filterName, extensions: options.extensions }]
          }
        }),
      // 目录选择与打开文件是同一条 dialog 命令，只差 directory 开关；
      // 权限依旧是既有的 dialog:default，不新增任何能力。
      openDirectory: (options) =>
        invoke<string | null>("plugin:dialog|open", {
          options: {
            title: options.title,
            multiple: false,
            directory: true
          }
        })
    },
    archiveBundle: {
      // 包内容与口令都只在原生进程里走一圈：前端只递路径与条目，拿不到密文/明文。
      exportBundle: (outPath: string, password: string, entries: BundleEntry[]) =>
        invoke<{ entries: number; bytes: number }>("export_archive_bundle", {
          outPath,
          password,
          entries
        }),
      importBundle: (inPath: string, password: string, stagingDir: string) =>
        invoke<{ manifest: BundleManifest; files: ImportedBundleFile[] }>("import_archive_bundle", {
          inPath,
          password,
          stagingDir
        }),
      removeStaging: (stagingDir: string) =>
        invoke<void>("remove_import_staging", { stagingDir })
    },
    events: {
      onSessionImport: (handler) =>
        listen<string>("session:import", (event) => handler(event.payload)),
      onTrayNavigate: (handler) =>
        listen<string>("tray:navigate", (event) => handler(event.payload))
    },
    tray: {
      // Rust 侧参数是 snake_case 的 readout / visible；Tauri 的 camelCase→snake_case
      // 约定与本仓库其它命令（如 read_head 的 maxBytes）一致，单词参数写法两者同形。
      updateReadout: (readout) => invoke<void>("update_tray_readout", { readout }),
      setVisible: (visible) => invoke<void>("set_tray_visible", { visible })
    },
    monitor: {
      monitorPort: () => invoke<number>("monitor_port"),
      pingMonitor: () => invoke<boolean>("monitor_ping")
    },
    // 系统通知（Issue #436）：走官方插件的 JS 接口，不自己拼 invoke 命令名。
    // 插件未注册 / 权限被拒时这里抛错，调用方会退回 toast 并停止重试。
    notify: {
      ensurePermission: async () => {
        if (await isPermissionGranted()) return true;
        return (await requestPermission()) === "granted";
      },
      send: async (title, body) => {
        await sendNotification({ title, body });
      }
    },
    updater: {
      appVersion: () => invoke<string>("app_version"),
      // install 句柄由 Rust 侧 PendingUpdate 保存：check 与 install 命令
      // 共享状态，前端不需要也不应该持有原生对象。
      checkUpdates: async (channel: string) => {
        const info = await invoke<{
          available: boolean;
          currentVersion: string;
          version?: string;
          notes?: string | null;
        }>("check_updates", { channel });
        if (!info.available) {
          return { available: false as const, currentVersion: info.currentVersion };
        }
        return {
          available: true as const,
          currentVersion: info.currentVersion,
          version: info.version ?? "",
          notes: info.notes ?? null,
          install: () => invoke<void>("install_update", { channel })
        };
      },
      relaunch: () => invoke<void>("relaunch_app")
    },
    custom: {
      enterFloatMode: async (size) => {
        await invoke<void>("plugin:float|enter", size);
      },
      exitFloatMode: async () => {
        await invoke<void>("plugin:float|exit");
      }
    }
  };
}
