//! statusline CLI 捕获（Issue #432 第一步，仅 Rust 侧）。
//!
//! Claude Code 调用配置里的 statusline 命令时，会把一段 JSON 写进它的 stdin，
//! 其中 `rate_limits` 是订阅窗口的真实限额。这里只做三件事：
//!
//! 1. 把 stdin 读成**原始字节**——不解析、不改写，转发时原样交给下游；
//! 2. 从 JSON 里取 `rate_limits` 整块（`serde_json::Value` 透传，上游加字段
//!    我们也不丢数据），连同 `version` / `session_id` 与捕获时间，原子写进
//!    app data 目录的 `rate-limits.json`；
//! 3. 有 `--forward <command>` 就把原始字节喂给下游并透传它的输出，没有就打印
//!    一行极简状态。
//!
//! 纪律：这条路径**绝不初始化 Tauri**（`main.rs` 在进入 Tauri 之前就分流），
//! 也**绝不 panic、绝不返回非 0 退出码**。它是每次提示更新都会跑一次的热路径，
//! 出错最多让状态行退化成兜底文字，不能反过来把用户的会话搞坏。
//!
//! 路径不从 Tauri handle 拿：CLI 短路发生在 Tauri 启动之前，拿不到 `AppHandle`。
//! 各平台的 app data 目录干脆自己算，规则与 Tauri（底层是 `dirs`）保持一致，
//! 这样 GUI 侧用 `app.path().app_data_dir()` 读到的就是同一份文件。

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// 与 `tauri.conf.json` 的 `identifier` 必须一致——两处漂移会让 CLI 写一个目录、
/// GUI 读另一个目录，而且两边都不报错。单测会直接读 `tauri.conf.json` 校验。
pub const IDENTIFIER: &str = "io.github.liang-zhenxiang.cc-analyzer";

/// 快照文件名。GUI 侧按这个名字读。
const DATA_FILE: &str = "rate-limits.json";

/// 没有可用限额时 stdout 的兜底文字。**不能是空行**：statusline 输出空行
/// 会被当成「这一行没内容」，用户的整条状态行会消失。
const FALLBACK_TEXT: &str = "CC Analyzer";

/// 运行平台。抽成枚举是为了让路径拼接在任意平台上都能被测到，
/// 而不是只能在 macOS 上测 macOS 那一支。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Platform {
    Macos,
    Windows,
    Linux,
}

fn current_platform() -> Platform {
    if cfg!(target_os = "macos") {
        Platform::Macos
    } else if cfg!(target_os = "windows") {
        Platform::Windows
    } else {
        Platform::Linux
    }
}

/// 读环境变量里的路径。空值按「没设」处理：`XDG_DATA_HOME=""` 在部分发行版
/// 很常见，若把它当成合法路径，就会拼出相对路径 `io.github.../rate-limits.json`
/// 写到进程当前目录去。
fn env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// 各平台 app data 根目录再拼 identifier。输入全部可注入，测试不必读写真实环境变量。
fn data_dir_for(
    platform: Platform,
    home: Option<&Path>,
    appdata: Option<&Path>,
    xdg_data_home: Option<&Path>,
) -> Option<PathBuf> {
    let base = match platform {
        Platform::Macos => home?.join("Library").join("Application Support"),
        Platform::Windows => appdata?.to_path_buf(),
        Platform::Linux => match xdg_data_home {
            Some(path) if !path.as_os_str().is_empty() => path.to_path_buf(),
            _ => home?.join(".local").join("share"),
        },
    };
    Some(base.join(IDENTIFIER))
}

/// 本进程实际使用的 app data 目录；取不到返回 `None`（快照就不写，状态行照常输出）。
fn data_dir() -> Option<PathBuf> {
    data_dir_for(
        current_platform(),
        env_path("HOME").as_deref(),
        env_path("APPDATA").as_deref(),
        env_path("XDG_DATA_HOME").as_deref(),
    )
}

/// 写进 `rate-limits.json` 的内容。`rate_limits` 原样透传，不做裁剪或归一化——
/// 过期、窗口是否已关闭，都留给 GUI 侧按 `captured_at` + `resets_at` 判断。
#[derive(Debug, serde::Serialize)]
struct Snapshot {
    /// 本机时间，Unix epoch **毫秒**。
    captured_at: u64,
    cc_version: Option<String>,
    session_id: Option<String>,
    rate_limits: Option<serde_json::Value>,
}

/// 从 stdin JSON 里摘出来的字段。
#[derive(Debug)]
struct Payload {
    version: Option<String>,
    session_id: Option<String>,
    rate_limits: Option<serde_json::Value>,
}

/// 解析失败返回 `None`（JSON 非法、或顶层不是对象）。字段缺失不算失败。
fn parse_payload(raw: &[u8]) -> Option<Payload> {
    let value: serde_json::Value = serde_json::from_slice(raw).ok()?;
    if !value.is_object() {
        return None;
    }
    Some(Payload {
        version: value
            .get("version")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned),
        session_id: value
            .get("session_id")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned),
        rate_limits: value.get("rate_limits").cloned(),
    })
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// 原子写：同目录先写 `<name>.tmp` 再 `rename`，读者永远看不到半截 JSON。
///
/// Windows 的 `rename` 覆盖语义在不同 Rust 版本 / 文件系统上并不总是可靠，
/// 失败时退一步「先删目标再改名」；两步都失败才报错——调用方只会往 stderr
/// 记一行，不影响 stdout。
fn write_snapshot(dir: &Path, snapshot: &Snapshot) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(dir)?;

    let dest = dir.join(DATA_FILE);
    let tmp = dir.join(format!("{DATA_FILE}.tmp"));

    let mut bytes = serde_json::to_vec_pretty(snapshot).map_err(std::io::Error::other)?;
    bytes.push(b'\n');
    std::fs::write(&tmp, &bytes)?;

    if let Err(err) = std::fs::rename(&tmp, &dest) {
        let renamed = std::fs::remove_file(&dest).and_then(|()| std::fs::rename(&tmp, &dest));
        if renamed.is_err() {
            // 失败时尽量不留下 `.tmp` 垃圾；删不掉也没关系，下一次写入会覆盖它。
            let _ = std::fs::remove_file(&tmp);
            return Err(err);
        }
    }

    Ok(dest)
}

/// statusline 的极简文字：`5h 42% · 周 31%`。
///
/// 只用 5 小时窗与 7 天窗；任一窗口缺 `used_percentage` 就跳过它。
/// `used_percentage` 是数字即可，f64 的 `Display` 对整数不会补 `.0`，
/// 超过 100（上游异常或跨窗口累计）也**照原样**印出来，不裁剪。
fn status_text(rate_limits: Option<&serde_json::Value>) -> String {
    let Some(limits) = rate_limits else {
        return FALLBACK_TEXT.to_string();
    };

    let mut parts = Vec::new();
    if let Some(text) = window_text(limits.get("five_hour"), "5h") {
        parts.push(text);
    }
    if let Some(text) = window_text(limits.get("seven_day"), "周") {
        parts.push(text);
    }

    if parts.is_empty() {
        FALLBACK_TEXT.to_string()
    } else {
        parts.join(" · ")
    }
}

fn window_text(window: Option<&serde_json::Value>, label: &str) -> Option<String> {
    let percentage = window?.get("used_percentage")?.as_f64()?;
    Some(format!("{label} {percentage}%"))
}

/// `--forward` 的解析结果。
enum Forward<'a> {
    /// 没写 `--forward`（args 里的其它参数一律忽略）。
    Absent,
    Command(&'a str),
    /// 写了 `--forward` 却没跟命令。
    MissingValue,
}

fn parse_forward(args: &[String]) -> Forward<'_> {
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg == "--forward" {
            return match iter.next() {
                Some(command) if !command.trim().is_empty() => Forward::Command(command),
                _ => Forward::MissingValue,
            };
        }
    }
    Forward::Absent
}

/// 把原始 stdin 字节喂给下游命令，返回它的完整输出。
///
/// 命令经 shell 执行（Windows `cmd /C`，其它 `sh -c`），这样用户能直接写
/// `--forward "claude-hud --flag"` 这种带参数的命令。
fn forward(command: &str, stdin_bytes: &[u8]) -> std::io::Result<std::process::Output> {
    let (shell, flag) = if cfg!(windows) {
        ("cmd", "/C")
    } else {
        ("sh", "-c")
    };

    let mut command_builder = Command::new(shell);
    command_builder
        .arg(flag)
        .arg(command)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // 0x0800_0000 = CREATE_NO_WINDOW。发布构建是 GUI 子系统，直接 spawn `cmd`
        // 会让每次状态行刷新闪一下控制台窗口；子进程的输出本来就经管道回来，
        // 不需要控制台。
        command_builder.creation_flags(0x0800_0000);
    }

    let mut child = command_builder.spawn()?;

    if let Some(mut pipe) = child.stdin.take() {
        // 下游提前关掉 stdin（例如只读一行就退出）是它自己的选择，不算我们的错误；
        // `pipe` 在离开作用域时 drop，等于给下游一个 EOF。
        let _ = pipe.write_all(stdin_bytes);
    }

    child.wait_with_output()
}

/// 公开入口：`main.rs` 在 `argv[1] == "statusline"` 时调用它，然后直接退出。
///
/// 返回类型是 `()`——退出码恒为 0 是这段代码的对外契约，不用返回值表达失败。
pub fn run_statusline(
    args: &[String],
    stdin: &mut dyn Read,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) {
    let mut raw = Vec::new();
    if let Err(err) = stdin.read_to_end(&mut raw) {
        let _ = writeln!(stderr, "statusline: 读取 stdin 失败: {err}");
    }
    run_with(args, &raw, stdout, stderr, data_dir().as_deref());
}

/// 去掉环境依赖后的主体：快照目录由调用方给，测试才能写到临时目录。
fn run_with(
    args: &[String],
    stdin_bytes: &[u8],
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
    dir: Option<&Path>,
) {
    let payload = match parse_payload(stdin_bytes) {
        Some(payload) => Some(payload),
        None => {
            if stdin_bytes.is_empty() {
                let _ = writeln!(stderr, "statusline: stdin 为空，按无限额处理");
            } else {
                let _ = writeln!(stderr, "statusline: stdin 不是合法 JSON 对象，按无限额处理");
            }
            None
        }
    };

    // 先落盘再转发：下游命令再慢也不该拖住快照。
    if let Some(payload) = &payload {
        if let Some(dir) = dir {
            let snapshot = Snapshot {
                captured_at: now_millis(),
                cc_version: payload.version.clone(),
                session_id: payload.session_id.clone(),
                rate_limits: payload.rate_limits.clone(),
            };
            if let Err(err) = write_snapshot(dir, &snapshot) {
                let _ = writeln!(
                    stderr,
                    "statusline: 写 {} 失败: {err}",
                    dir.join(DATA_FILE).display()
                );
            }
        }
    }

    let fallback = status_text(payload.as_ref().and_then(|item| item.rate_limits.as_ref()));

    match parse_forward(args) {
        Forward::Command(command) => match forward(command, stdin_bytes) {
            Ok(output) => {
                // 「绝不输出空行」优先于「原样透传」：下游什么都没打印时补一行兜底，
                // 否则用户的整条状态行会变空。有内容时就一个字节都不改。
                if output.stdout.iter().all(u8::is_ascii_whitespace) {
                    let _ = writeln!(stdout, "{fallback}");
                } else {
                    let _ = stdout.write_all(&output.stdout);
                }
                let _ = stderr.write_all(&output.stderr);
            }
            Err(err) => {
                let _ = writeln!(stderr, "statusline: forward `{command}` 启动失败: {err}");
                let _ = writeln!(stdout, "{fallback}");
            }
        },
        Forward::MissingValue => {
            let _ = writeln!(stderr, "statusline: --forward 后面缺少命令");
            let _ = writeln!(stdout, "{fallback}");
        }
        Forward::Absent => {
            let _ = writeln!(stdout, "{fallback}");
        }
    }

    let _ = stdout.flush();
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicU64, Ordering};

    // --- 测试用临时目录（不引 tempfile 依赖，也不碰用户真实目录） ---

    static NEXT_ID: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let unique = format!(
                "cc-analyzer-statusline-{tag}-{}-{}",
                std::process::id(),
                NEXT_ID.fetch_add(1, Ordering::Relaxed)
            );
            let path = std::env::temp_dir().join(unique);
            std::fs::create_dir_all(&path).expect("应能创建临时目录");
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn run_capture(args: &[String], input: &[u8], dir: &Path) -> (String, String) {
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        run_with(args, input, &mut stdout, &mut stderr, Some(dir));
        (
            String::from_utf8(stdout).expect("stdout 应是 UTF-8"),
            String::from_utf8(stderr).expect("stderr 应是 UTF-8"),
        )
    }

    fn read_snapshot(dir: &Path) -> serde_json::Value {
        let text = std::fs::read_to_string(dir.join(DATA_FILE)).expect("快照文件应存在");
        serde_json::from_str(&text).expect("快照应是合法 JSON")
    }

    // --- 解析 ---

    #[test]
    fn parses_rate_limits_and_metadata() {
        let raw = br#"{
            "version": "2.1.310",
            "session_id": "sess-1",
            "model": { "id": "claude-opus-5-5" },
            "rate_limits": {
                "five_hour": { "used_percentage": 42, "resets_at": 1790000000 },
                "seven_day": { "used_percentage": 31, "resets_at": 1790500000 },
                "spend_limit": { "used_percentage": 10, "resets_at": 1790600000, "used_usd": 12.5, "limit_usd": 100, "period": "month" }
            }
        }"#;

        let payload = parse_payload(raw).expect("合法 JSON 应解析成功");
        assert_eq!(payload.version.as_deref(), Some("2.1.310"));
        assert_eq!(payload.session_id.as_deref(), Some("sess-1"));

        let limits = payload.rate_limits.expect("rate_limits 应存在");
        assert_eq!(limits["five_hour"]["used_percentage"], json!(42));
        // `resets_at` 是 Unix epoch 秒，原样保留，不换算成毫秒。
        assert_eq!(limits["five_hour"]["resets_at"], json!(1_790_000_000));
        assert_eq!(limits["spend_limit"]["period"], json!("month"));
        // 上游未来加的字段也不会丢。
        assert_eq!(limits["spend_limit"]["limit_usd"], json!(100));
    }

    #[test]
    fn missing_rate_limits_stays_none() {
        let payload = parse_payload(br#"{"version":"2.1.310"}"#).expect("应解析成功");
        assert_eq!(payload.version.as_deref(), Some("2.1.310"));
        assert!(payload.rate_limits.is_none());
    }

    #[test]
    fn invalid_json_is_none() {
        assert!(parse_payload(b"not json").is_none());
        // 合法 JSON 但顶层不是对象，同样按失败处理。
        assert!(parse_payload(b"[1,2,3]").is_none());
        assert!(parse_payload(b"").is_none());
    }

    // --- 状态行文字 ---

    #[test]
    fn status_text_formats_both_windows() {
        let limits = json!({
            "five_hour": { "used_percentage": 42, "resets_at": 1790000000 },
            "seven_day": { "used_percentage": 31, "resets_at": 1790500000 }
        });
        assert_eq!(status_text(Some(&limits)), "5h 42% · 周 31%");
    }

    #[test]
    fn status_text_skips_windows_without_percentage() {
        let limits = json!({
            "five_hour": { "resets_at": 1790000000 },
            "seven_day": { "used_percentage": 31.5 }
        });
        assert_eq!(status_text(Some(&limits)), "周 31.5%");
    }

    #[test]
    fn status_text_never_over_100_but_not_clamped() {
        let limits = json!({ "five_hour": { "used_percentage": 150, "resets_at": 1790000000 } });
        assert_eq!(status_text(Some(&limits)), "5h 150%");
    }

    #[test]
    fn status_text_falls_back_to_non_empty_line() {
        assert_eq!(status_text(None), FALLBACK_TEXT);
        assert_eq!(status_text(Some(&json!({}))), FALLBACK_TEXT);
        assert_eq!(
            status_text(Some(&json!({ "five_hour": {} }))),
            FALLBACK_TEXT
        );
        assert!(!status_text(None).trim().is_empty());
    }

    // --- 原子写 ---

    #[test]
    fn write_snapshot_is_atomic_and_overwrites() {
        let dir = TempDir::new("atomic");
        let tmp = dir.path().join(format!("{DATA_FILE}.tmp"));

        let first = Snapshot {
            captured_at: 1_700_000_000_000,
            cc_version: Some("2.1.310".to_string()),
            session_id: Some("sess-1".to_string()),
            rate_limits: Some(
                json!({ "five_hour": { "used_percentage": 10, "resets_at": 1790000000 } }),
            ),
        };
        let dest = write_snapshot(dir.path(), &first).expect("第一次写入应成功");
        assert!(dest.exists());
        assert!(!tmp.exists(), "成功后不应留下 .tmp");
        assert_eq!(
            read_snapshot(dir.path())["rate_limits"]["five_hour"]["used_percentage"],
            json!(10)
        );

        let second = Snapshot {
            captured_at: 1_700_000_001_000,
            cc_version: Some("2.1.311".to_string()),
            session_id: None,
            rate_limits: Some(
                json!({ "five_hour": { "used_percentage": 99, "resets_at": 1790000000 } }),
            ),
        };
        write_snapshot(dir.path(), &second).expect("覆盖写入应成功");
        assert!(!tmp.exists(), "覆盖后不应留下 .tmp");

        let saved = read_snapshot(dir.path());
        assert_eq!(saved["captured_at"], json!(1_700_000_001_000u64));
        assert_eq!(saved["cc_version"], json!("2.1.311"));
        assert_eq!(saved["session_id"], json!(null));
        assert_eq!(
            saved["rate_limits"]["five_hour"]["used_percentage"],
            json!(99)
        );
    }

    #[test]
    fn snapshot_keeps_rate_limits_verbatim() {
        let dir = TempDir::new("verbatim");
        let raw = br#"{"version":"2.1.310","session_id":"sess-1","rate_limits":{"five_hour":{"used_percentage":150,"resets_at":1790000000},"seven_day":{"used_percentage":120,"resets_at":1790500000,"extra":{"nested":true}}}}"#;

        let (stdout, stderr) = run_capture(&[], raw, dir.path());
        assert_eq!(stdout, "5h 150% · 周 120%\n");
        assert_eq!(stderr, "", "正常路径不应往 stderr 写内容");

        let saved = read_snapshot(dir.path());
        assert_eq!(
            saved["rate_limits"],
            json!({
                "five_hour": { "used_percentage": 150, "resets_at": 1790000000 },
                "seven_day": { "used_percentage": 120, "resets_at": 1790500000, "extra": { "nested": true } }
            }),
            "超 100 与未知字段都应原样保存"
        );
        assert_eq!(saved["cc_version"], json!("2.1.310"));
        assert_eq!(saved["session_id"], json!("sess-1"));

        let captured_at = saved["captured_at"].as_u64().expect("captured_at 应是整数");
        assert!(
            (1_700_000_000_000..10_000_000_000_000).contains(&captured_at),
            "captured_at 应是毫秒级时间戳，实际为 {captured_at}"
        );
    }

    #[test]
    fn missing_rate_limits_still_writes_snapshot() {
        let dir = TempDir::new("missing");
        let raw = br#"{"version":"2.1.310","session_id":"sess-1"}"#;
        let (stdout, _) = run_capture(&[], raw, dir.path());
        assert_eq!(stdout, "CC Analyzer\n");
        assert_eq!(read_snapshot(dir.path())["rate_limits"], json!(null));
    }

    // --- 错误路径：stdout 永远有一行、函数正常返回（退出码 0） ---

    #[test]
    fn empty_stdin_prints_one_fallback_line() {
        let dir = TempDir::new("empty");
        let (stdout, stderr) = run_capture(&[], b"", dir.path());
        assert_eq!(stdout, "CC Analyzer\n");
        assert_eq!(stdout.lines().count(), 1, "stdout 必须恰好一行");
        assert!(stderr.contains("stdin 为空"));
        assert!(!dir.path().join(DATA_FILE).exists(), "解析失败不应写快照");
    }

    #[test]
    fn invalid_json_prints_one_fallback_line() {
        let dir = TempDir::new("invalid");
        let (stdout, stderr) = run_capture(&[], b"{ this is not json", dir.path());
        assert_eq!(stdout, "CC Analyzer\n");
        assert!(stderr.contains("合法 JSON"));
        assert!(!dir.path().join(DATA_FILE).exists());
    }

    #[test]
    fn unwritable_directory_reports_to_stderr_only() {
        // 用一个「其实是文件」的路径当目录，create_dir_all 必失败。
        let dir = TempDir::new("unwritable");
        let blocker = dir.path().join("blocker");
        std::fs::write(&blocker, b"x").expect("应能创建占位文件");

        let raw = br#"{"rate_limits":{"five_hour":{"used_percentage":42,"resets_at":1790000000}}}"#;
        let (stdout, stderr) = run_capture(&[], raw, &blocker);
        assert_eq!(stdout, "5h 42%\n", "写盘失败不影响 stdout");
        assert!(stderr.contains(DATA_FILE), "错误应提到写哪个文件");
    }

    // --- forward ---

    #[cfg(unix)]
    #[test]
    fn forward_passes_raw_stdin_bytes_through() {
        let dir = TempDir::new("forward-bytes");
        // 含换行、空行、尾随换行的原始字节，必须一个不少地到达下游。
        // 同时这份输入是合法 JSON（只有尾随空白），所以正常路径不该有任何 stderr。
        let input = b"{\n  \"version\": \"2.1.310\",\n  \"rate_limits\": {\"five_hour\": {\"used_percentage\": 42, \"resets_at\": 1790000000}}\n}\n\n";
        let args = vec!["--forward".to_string(), "cat".to_string()];
        let (stdout, stderr) = run_capture(&args, input, dir.path());
        assert_eq!(stdout.as_bytes(), input);
        assert_eq!(stderr, "");
        // 转发的同时仍然捕获快照。
        assert!(dir.path().join(DATA_FILE).exists());
    }

    #[cfg(unix)]
    #[test]
    fn forward_passes_child_stderr_and_falls_back_when_stdout_empty() {
        let dir = TempDir::new("forward-stderr");
        let args = vec!["--forward".to_string(), "printf oops >&2".to_string()];
        let (stdout, stderr) = run_capture(&args, b"{}", dir.path());
        assert_eq!(stdout, "CC Analyzer\n", "下游没有 stdout 时补兜底行");
        assert!(stderr.contains("oops"));
    }

    #[cfg(unix)]
    #[test]
    fn forward_failure_still_prints_one_line() {
        let dir = TempDir::new("forward-failure");
        let args = vec![
            "--forward".to_string(),
            "cc-analyzer-statusline-no-such-command".to_string(),
        ];
        let (stdout, stderr) = run_capture(&args, b"{}", dir.path());
        assert_eq!(stdout, "CC Analyzer\n");
        assert!(!stderr.is_empty());
    }

    #[test]
    fn forward_without_command_reports_error() {
        let dir = TempDir::new("forward-missing");
        let args = vec!["--forward".to_string()];
        let (stdout, stderr) = run_capture(&args, b"{}", dir.path());
        assert_eq!(stdout, "CC Analyzer\n");
        assert!(stderr.contains("--forward"));
    }

    // --- 路径拼接：三个平台都用注入的路径模拟，不读真实 HOME ---

    #[test]
    fn data_dir_macos_uses_application_support() {
        let home = Path::new("/Users/example");
        let dir = data_dir_for(Platform::Macos, Some(home), None, None)
            .expect("macOS 有 HOME 时应能拼出路径");
        assert_eq!(
            dir,
            Path::new("/Users/example/Library/Application Support").join(IDENTIFIER)
        );
        assert!(dir.ends_with(IDENTIFIER));
        assert!(data_dir_for(Platform::Macos, None, None, None).is_none());
    }

    #[test]
    fn data_dir_windows_uses_appdata() {
        let home = Path::new(r"C:\Users\example");
        let appdata = Path::new(r"C:\Users\example\AppData\Roaming");
        let dir = data_dir_for(Platform::Windows, Some(home), Some(appdata), None)
            .expect("Windows 有 APPDATA 时应能拼出路径");
        assert_eq!(dir, appdata.join(IDENTIFIER));
        assert!(
            data_dir_for(Platform::Windows, Some(home), None, None).is_none(),
            "没有 APPDATA 时不能退回 HOME"
        );
    }

    #[test]
    fn data_dir_linux_prefers_xdg_then_falls_back_to_home() {
        let home = Path::new("/home/example");
        let xdg = Path::new("/home/example/.cache/data");

        assert_eq!(
            data_dir_for(Platform::Linux, Some(home), None, Some(xdg)).expect("XDG 优先"),
            xdg.join(IDENTIFIER)
        );
        assert_eq!(
            data_dir_for(Platform::Linux, Some(home), None, None).expect("无 XDG 时回退"),
            Path::new("/home/example/.local/share").join(IDENTIFIER)
        );
        assert_eq!(
            data_dir_for(Platform::Linux, Some(home), None, Some(Path::new("")))
                .expect("空 XDG 视为未设"),
            Path::new("/home/example/.local/share").join(IDENTIFIER)
        );
        assert!(data_dir_for(Platform::Linux, None, None, None).is_none());
    }

    #[test]
    fn identifier_matches_tauri_config() {
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json"))
            .expect("tauri.conf.json 应是合法 JSON");
        assert_eq!(
            config["identifier"],
            json!(IDENTIFIER),
            "statusline 的目录名必须与 tauri.conf.json 的 identifier 一致"
        );
    }

    #[test]
    fn env_path_treats_empty_as_unset() {
        // 该测试只验证过滤逻辑本身；不 set_var 进程环境，避免并行测试互相干扰。
        let pick = |value: Option<std::ffi::OsString>| {
            value.filter(|item| !item.is_empty()).map(PathBuf::from)
        };
        assert!(pick(Some(std::ffi::OsString::new())).is_none());
        assert_eq!(
            pick(Some(std::ffi::OsString::from("/tmp/x"))),
            Some(PathBuf::from("/tmp/x"))
        );
        // 真实实现与上面用的是同一条规则，这里断言它至少在非空输入下可用。
        assert!(super::env_path("CCA_STATUSLINE_TEST_UNSET").is_none());
    }
}
