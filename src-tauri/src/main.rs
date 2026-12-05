#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `statusline` 是 CLI 子命令：Claude Code 每次刷新状态行都会调用它。
    // **必须在初始化 Tauri 之前分流**——走到 `run()` 就会建窗口、起事件循环，
    // 一个状态行命令变成一扇弹窗。命中后直接返回，退出码恒为 0。
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() == Some(std::ffi::OsStr::new("statusline")) {
        let rest: Vec<String> = args.map(|arg| arg.to_string_lossy().into_owned()).collect();
        let mut stdin = std::io::stdin().lock();
        let mut stdout = std::io::stdout().lock();
        let mut stderr = std::io::stderr().lock();
        cc_analyzer::statusline::run_statusline(&rest, &mut stdin, &mut stdout, &mut stderr);
        return;
    }

    cc_analyzer::run();
}
