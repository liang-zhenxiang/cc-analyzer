#!/usr/bin/env bash
#
# gui-test.sh —— 真机 GUI 冒烟测试
#
# 它**真的启动打包后的应用**，不是模拟、不是 jsdom，然后验证它确实跑起来了。
#
# 为什么这样做而不是只靠 Playwright：Playwright 测的是浏览器里的界面代码，
# 「Tauri 外壳能不能正确承载它」不在覆盖范围内——而那正是 v0.2.1 连挂两次的地方。
#
# 判定依据（都不需要任何隐私权限）：
#
#   1. 进程启动后持续存活，没有崩溃退出
#   2. **应用在自己的数据目录里写出了元数据缓存**，且条目与夹具一一对应
#      —— 这一条很有力：它意味着 webview 加载 → React 挂载 → 调用桥接 →
#      Rust 读文件系统 → 会话解析 → 写缓存，整条链路真的走通了
#   3. **应用把自己的 webview 渲染成了一张不空白的图**
#      —— 这一条直接证明 webview 加载 → React 挂载 → 渲染完成
#   4. **界面布局满足几何不变量**（无横向溢出 / 表盘有界且含于卡片 / 记录表末列可达）
#      —— 应用侧只收集「原始几何事实」（`CCA_GUI_PROBE`，用
#      `evaluateJavaScript:completionHandler:` 取回，双向拿得到返回值），
#      阈值与判定留在这里；事实在应用、断言在脚本。这条把「人眼看截图找布局回归」
#      变成了「自动失败并指出是哪条不变量破了」。
#
# 内存占用只**记录**、不判定。这里曾经写的是「RSS > 20MB 即 webview 已加载」，
# 那是过度声称：实测一个只装了空白 WKWebView 的最小窗口进程，RSS 就有
# 69MB / 16 线程——空白 webview 本身就远在阈值之上，挡不住「webview 没加载」。
# 详见下面「记录：进程内存占用」那一步的注释。
#
# 取图走的是应用**自己的 webview**（`CCA_GUI_CAPTURE`，见 src-tauri/src/lib.rs
# 的 gui_capture 模块），不经过截屏通道，因此不需要「屏幕录制」权限；
# 取不到图算失败而不是跳过。界面视觉验收请用
# `npm --prefix web run test:e2e` 产出并人工过目的截图。
#
# **隔离**：通过把 HOME 指向临时目录，应用只会看到我们放进去的夹具，
# 不会去读使用者真实的 ~/.claude 会话数据。这是有意的——会话内容属于敏感数据。
#
# **失败时要能一次定位**：探针缺失算失败（不是跳过），但失败信息不止说「没有产出」——
# 它会打印探针**路径与最后修改时间**、脚本等待了多久，以及应用日志里与这份探针**相关
# 的行**（应用侧每条探针日志都带文件名），据此直接区分「应用没写出来」与「脚本等太短」。
# 想连整个现场一起留下（应用日志、PDF、探针 JSON）就设 `CCA_GUI_KEEP_WORK=1`，
# 此时临时工作目录不会被删，路径会打印出来。门禁是间歇性失败过的，缺了现场就无法归因。
#
# **前提**：产物必须带 `gui-capture` feature。没有它，应用不会渲染自身 webview，
# 取图那步必然失败——而发布产物**不带**该 feature（见 src-tauri/Cargo.toml），
# 所以 `npm run build:macos:*` 产出的常规产物不能直接拿来跑。
# 脚本会在**启动应用之前**先验证这一点，缺了就直接给指引并退出。
#
# 用法：
#   ./scripts/gui-test.sh                # 用已有产物跑（产物需带 gui-capture feature）
#   ./scripts/gui-test.sh --build        # 先构建（自动带 gui-capture）再跑
#   ./scripts/gui-test.sh --app <path>   # 指定 .app
#   CCA_GUI_CAPTURE_TAB=用量总览 ./scripts/gui-test.sh
#                                        # 覆盖「视图清单」：逗号分隔的目标，应用依次
#                                        # 点击并在每步取一张图，各走相同的转 PNG + 非空白
#                                        # 与几何判定。**单个值沿用旧文件名 -tab.pdf**。
#
# 默认的视图清单是「实时监控 → 脉搏档 → 悬浮（浮窗细头）→ 退出浮窗 → 监控台 →
# 脉搏（清理子视图残留）→ 会话分析 → 切成 130% 界面字号 → 打开首个会话 → 日志视图 →
# 终端转义夹具会话 →
# 日志视图 → 导出 → 关闭导出窗口 → 压缩夹具会话 → 上下文 → 点选第 2 枚压缩事件 chip →
# 改动夹具会话 → 改动 → 点选首个文件行 →
# 用量总览 → 视图=用量 → 滚到底 → 点选工具普查榜首行 → 用量总览 → 视图=里程碑 → 视图=用量 →
# 滚到底 → 近 7 天 → 错误档 → 滚到底 → 全局搜索（开）→ 全局搜索（关）→
# 设置=开 → 导出归档包 → 取消 → 对比度恢复普通 → 字号恢复 100%」；每张图都配一份
# 几何探针 JSON（`CCA_GUI_PROBE`），脚本据它判定
# **布局不变量**：无横向溢出、表盘有界且含于卡片、记录表末列可达、会话行不裁字、
# 两层限额读数在卡内、用量页三块面板滚一次可达、上下文曲线有界且命中区与压缩次数一致、
# 取证卡在视口内、被丢清单不是假列表、错误档趋势有界且事件列表是真列表、
# 改动文件列表是真列表且展开区可达、工具普查四栏清单是真列表且下钻区可达、
# 脉搏四块面板齐备（5 个读数 / 60 根柱 / 三档字形高度 12·8·4 / 上下文曲线与参考带）、
# 浮窗细头在场且拖动声明为 deep、里程碑三组齐备（阶梯恒 7 枚 / reached 恰一枚填充且宽 ≥ 2px /
# unreached 取不到填充）。目标既可写
# 可访问名/可见文本（标签页），也可写会话 cwd
# （会匹配按钮的 `title`）、`字号=<档位>` / `视图=<用量页子视图名>` / `滚动=<选择器>` /
# `点选=<CSS 选择器>` 四种动作。
# **前两步显式切回「会话分析」与「日志视图」**——应用会把当前
# 标签页与分析器子视图记进 WebKit 的 localStorage（位于真实 ~/Library/WebKit，不受 HOME
# 隔离），不先切回去，会话点击会落空、树视图也没有记录表。
#
# 退出码：0 没有失败项／1 有检查项失败（取不到图、探针缺失、布局不变量破坏都计失败）

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
readonly PROJECT_ROOT
cd "$PROJECT_ROOT"

if [[ -t 1 && -z "${NO_COLOR:-}" ]]; then
  C_RED=$'\033[31m'; C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'
  C_BLUE=$'\033[34m'; C_BOLD=$'\033[1m'; C_RESET=$'\033[0m'
else
  C_RED=""; C_GREEN=""; C_YELLOW=""; C_BLUE=""; C_BOLD=""; C_RESET=""
fi

usage() {
  # 帮助文本是**字面量**，不从头部注释里抽。
  #
  # 旧实现是 `sed -n '2,/^$/p' "$0"`：把整整 42 行头部注释连 `# ` 前缀一起倒出来，
  # 九成是设计取舍与踩坑记录，使用者要看的「用法」段被埋在中间（第 36 行），
  # 读起来还像没处理的源码。
  # 再往前它写的是 `sed -n '2,30p'`——**按行号**取材：头部注释一长过 30 行，
  # 「用法」段就被静默截断，`--help` 一个字都不提它（#49 修掉了那一版）。
  # 字面量不依赖任何行号，头部怎么增删都不会截断或漏掉用法。
  # 代价：头部注释里的「用法」段与这里有一份重复，改一处时要记得改另一处
  # （那份是给读代码的人看的，这份是 `--help` 的输出）。
  cat <<'EOF'
gui-test.sh —— 真机 GUI 冒烟测试

真的启动打包后的 .app（不是模拟），断言整条链路走通：进程存活 → 读出会话
→ 写出元数据缓存 → 把自己的 webview 渲染成一张非空白的图。

用法：
  ./scripts/gui-test.sh                # 用已有产物跑（产物需带 gui-capture feature）
  ./scripts/gui-test.sh --build        # 先构建（自动带 gui-capture）再跑
  ./scripts/gui-test.sh --app <path>   # 指定 .app
  CCA_GUI_CAPTURE_TAB=用量总览 ./scripts/gui-test.sh
                                       # 覆盖「视图清单」：逗号分隔的目标，应用依次点击
                                       # 各取一张图。单个值沿用旧文件名 -tab.pdf。
  CCA_GUI_KEEP_WORK=1 ./scripts/gui-test.sh
                                       # 失败时留下整个现场（应用日志、PDF、探针 JSON），
                                       # 不删临时工作目录，并把路径打印出来。
  -h, --help                           # 显示帮助

默认视图清单：实时监控 → 脉搏档 → 悬浮（浮窗细头：顶栏收起、拖动声明为 deep）→ 退出浮窗 →
监控台 → 切回脉搏 → 会话分析 → 切成 130% 界面字号 → 打开首个会话 → 日志视图 → 终端转义夹具会话 →
（切成高对比度后，余下每个视图都在 130% + 高对比度下重验）→
日志视图 → 导出 → 关闭导出窗口 → 压缩夹具会话（/repo/compact-demo）→ 上下文 → 点选第 2 枚压缩
事件 chip → 改动夹具会话（/repo/changed-demo）→ 改动 → 点选首个文件行 → 用量总览 → 视图=用量 →
滚到底 → 点选工具普查榜首行 → 点选配额归因第一行 → 用量总览 → 视图=里程碑 → 视图=用量 → 滚到底 →
近 7 天 → 错误档 → 滚到底 → 全局搜索（开）→ 全局搜索（关）→ 设置=开 →
导出归档包（口令浮层）→ 取消 →
字号恢复 100%。
（脉搏四步排在最前面：新近度的 live 档只有 2 分钟，排在清单末尾时夹具早已掉出那一档。）
每张图都配一份几何探针 JSON，脚本据它判定布局不变量（无横向溢出 / 表盘有界且含于卡片 /
记录表末列可达 / 文字里无 ESC 转义字节 / 两层限额读数在卡内 / 用量页三块面板滚一次可达 /
上下文曲线有界且命中区与压缩次数一致 / 取证卡在视口内 / 被丢清单不是假列表 / 错误档趋势
有界且事件列表是真列表 / 改动文件列表是真列表且展开区可达 / 工具普查四栏清单是真列表且下钻区可达 /
脉搏四块面板齐备（5 个窗口读数 / 60 根速率柱其中 1 根进行中 / 三档字形高度 12·8·4px /
上下文曲线与参考带）/ 浮窗细头在场且拖动声明为 deep /
里程碑三组齐备（首次 / 阶梯恒 7 枚 / 单会话记录；reached 恰一枚填充且宽 ≥ 2px，unreached 取不到填充）/
归档包口令浮层在窗口内且两份口令输入与「口令无法找回」警告真的渲染出来 / 配额归因面板是真列表且
点行真的打开了那个会话）。

`字号=<档位>`（如 `字号=130%`）是一个动作目标：先在设置浮层里把界面字号切到该档，
再取图与探针——用它验证「放大字号后布局仍然成立」。默认清单末尾会切回 100%，
因为 WebKit 的 localStorage 不受 HOME 隔离，不恢复会把这个偏好留给下一次运行与使用者。
`设置=开` 也是动作目标，且是**幂等**的：设置浮层已经打开就什么都不做，没开才点顶栏那枚
按钮（它是 toggle，面板开着再点一次会把它关掉——靠 `aria-expanded` 判当前状态）。
`对比度=高` / `对比度=普通` 与 `字号=<档位>` 同一动作协议：先在设置浮层里把界面对比度
切到该档，再取图与探针——默认清单在 130% 之后切一次高对比度，末尾切回普通（两枚旋钮
各恢复各的）。
`滚动=<选择器>`（如 `滚动=main`）、`视图=<用量页子视图名>`（如 `视图=用量`，重置 N1 的
「用量|错误」分段状态——它记在不受 HOME 隔离的真实 WebKit localStorage 里，不重置时上次
停在错误档的残留会让用量档的判定整段落空）与 `点选=<CSS 选择器>`（如 `点选=[data-probe='compact-event-2']`）
也是动作目标：第一种把滚动容器滚到底，第二种显式切换用量页子视图，第三种点击通用扫描够不着的
控件（可访问名带动态数字的，靠组件上的 data-probe 稳定属性定位）。选择器里不能含逗号（目标清单以逗号分隔）。

探针缺失算失败（不是跳过）。失败时会打印探针路径、最后修改时间、脚本等待时长，以及应用
日志里与这份探针相关的行，用来区分「应用没写出来」还是「脚本等太短」。

前提：产物必须带 `gui-capture` feature，否则取图那步必然失败。发布产物**不带**
它，所以 `npm run build:macos:*` 产出的常规产物不能直接拿来跑——请用 --build。

隔离：HOME 指向临时目录，应用只看得见我们放进去的夹具，不会读使用者的真实会话。

退出码：0 没有失败项；1 有检查项失败（取不到图、探针缺失、布局不变量破坏都计失败）。

设计取舍与判定依据见本脚本头部注释。
EOF
}

BUILD=0
APP_PATH=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --build) BUILD=1; shift ;;
    --app) APP_PATH="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) printf '%s未知参数：%s%s\n' "$C_RED" "$1" "$C_RESET" >&2; exit 2 ;;
  esac
done

# 产物目录按架构区分
if [[ -z "$APP_PATH" ]]; then
  case "$(uname -m)" in
    arm64) APP_PATH="dist-arm64/CC Analyzer.app" ;;
    *)     APP_PATH="dist-intel/CC Analyzer.app" ;;
  esac
fi

readonly BUNDLE_ID="io.github.liang-zhenxiang.cc-analyzer"
# 先赋值再 readonly：写成 `readonly X="$(cmd)"` 会把 cmd 的退出码吃掉（SC2155），
# mktemp 失败时脚本会带着空路径继续往下跑。
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/cca-gui-test.XXXXXX")"
readonly WORK_DIR
readonly HOME_DIR="${WORK_DIR}/home"
readonly ARTIFACT_DIR="${PROJECT_ROOT}/gui-artifacts"
readonly CAPTURE_PDF="${WORK_DIR}/app-capture.pdf"
# 几何探针落点（第一张图的）。多视图的探针文件名规则与取图一致，见下面「截图」段。
readonly CAPTURE_PROBE="${WORK_DIR}/app-probe.json"
readonly APP_LOG="${WORK_DIR}/app.log"
# 逐份等几何探针落盘的上限（秒）。探针是异步写出的，「PDF 到了」不等于「JSON 也到了」。
# 要盖过应用侧的重试预算（PROBE_ATTEMPTS × (PROBE_EVAL_TIMEOUT_MS + PROBE_RETRY_MS)，
# 见 src-tauri/src/lib.rs），否则应用还在重试、脚本已经判失败。
readonly PROBE_TIMEOUT_SECS=25

APP_PID=""
PASSED=0
FAILED=0
SKIPPED=0
declare -a FAILED_NAMES=()
declare -a SKIPPED_NAMES=()

cleanup() {
  # 只杀**本轮记录的** PID。绝不 `pkill -f "CC Analyzer"` 这类宽匹配：使用者可能正从
  # /Applications 打开着同名应用，误杀是真实伤害。APP_PID 只在「启动应用」那一步被填。
  if [[ -n "$APP_PID" ]] && kill -0 "$APP_PID" 2>/dev/null; then
    # 先 disown 再 kill：否则 bash 会在回收这个后台作业时往 stderr 打一行
    # "Terminated: 15 <完整命令行>"。那不是失败，但混在测试输出里极像失败。
    disown "$APP_PID" 2>/dev/null || true
    kill "$APP_PID" 2>/dev/null || true
    sleep 1
    kill -9 "$APP_PID" 2>/dev/null || true
  fi
  # 默认删掉工作目录；`CCA_GUI_KEEP_WORK=1` 时留下**整个现场**（应用日志、PDF、探针
  # JSON），供事后定位。门禁是间歇性失败过的，缺了应用日志就无法归因（实测踩过）。
  if [[ -z "${CCA_GUI_KEEP_WORK:-}" ]]; then
    rm -rf "$WORK_DIR"
  else
    printf '  %s现场已保留（CCA_GUI_KEEP_WORK=1）：%s%s\n' "$C_YELLOW" "$WORK_DIR" "$C_RESET"
  fi
}
# 任何退出路径都要清理：正常结束（EXIT）、Ctrl-C（INT）、被调用方/agent 中断
# （TERM/HUP）。**信号处理器只 `exit`**，让清理统一由 EXIT trap 走一遍——只挂 EXIT
# 时，被信号打断的脚本不会走到它，后台 app 会泄漏成 PPID=1 的孤儿实例（实测过 6 个），
# 累积污染后续运行的环境与内存基线。自测见 scripts/gui-test-shutdown-test.sh。
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

ok()   { printf '  %s✓%s %s\n' "$C_GREEN" "$C_RESET" "$1"; PASSED=$((PASSED + 1)); }
bad()  { printf '  %s✗%s %s\n' "$C_RED" "$C_RESET" "$1"; FAILED=$((FAILED + 1)); FAILED_NAMES+=("$1"); }
# 只陈述事实、不参与判定的行。用它而不是 ok 或 skip：ok 会把「其实什么都没
# 证明」说成「检查通过」，skip 会让人以为这项本该检查、只是这次没跑成。
note() { printf '  %s·%s %s\n' "$C_BLUE" "$C_RESET" "$1"; }
skip() { printf '  %s⚠ 跳过：%s%s\n' "$C_YELLOW" "$1" "$C_RESET"; SKIPPED=$((SKIPPED + 1)); SKIPPED_NAMES+=("$1"); }
step() { printf '\n%s▶ %s%s\n' "$C_BOLD" "$1" "$C_RESET"; }

# 目标名 → 文件名片段，必须与 src-tauri/src/lib.rs 里 `gui_capture::slug_of` **逐字一致**：
# 保留字母数字（含中文），其余折叠成单个 `-`，空结果回退 `tab`。两边不一致会表现为
# 「脚本一直等不到取图文件」——看起来像取图失败，其实是名字对不上。
slug_of() {
  python3 -c '
import sys
out = []
pending = False
for ch in sys.argv[-1]:
    if ch.isalnum():
        if pending and out:
            out.append("-")
        pending = False
        out.append(ch)
    else:
        pending = True
print("".join(out) or "tab")
' -- "$1"
}

# 把取图 PDF 转成 PNG 并做非空白判定。两个取图检查（首屏、指定标签页的第二张）
# 共用同一份判定——「与第一张完全相同的检查」要靠同一份代码，不能靠复制粘贴
# 再各改各的，否则迟早漂移成两套标准。
# 用法：check_capture_pdf <pdf路径> <png产物路径> <检查项文案前缀>
check_capture_pdf() {
  local pdf="$1" png="$2" label="$3"
  local out variance distinct varval

  if out="$(sips -s format png --out "$png" "$pdf" 2>&1)"; then
    ok "${label}已转换为 PNG：gui-artifacts/${png##*/}"
  else
    bad "${label}PDF 转 PNG 失败（${out}）"
  fi

  # **空白检测**：这是本项检查里最重要的一条。
  # 缺屏幕录制权限时 macOS 会给你一张「尺寸正确、内容全空」的图而不报错，
  # 光看「文件生成了吗」会被骗过去（挑图时实测过：那张图的像素全是 rgba(0,0,0,0)）。
  #
  # 判据用**不同颜色数**而不是方差：真实界面有几百种颜色，纯色图只有 1 种。
  # 方差曾经用过，但它对「大片同色背景 + 少量文字」的界面不敏感——
  # 一个完全正常的浅色界面算出来只有 167，而阈值定高了就会误报。
  if [[ -f "$png" ]]; then
    variance="$(python3 - "$png" <<'PY' 2>/dev/null || echo "ERR"
import sys, zlib, struct, pathlib

# 只用标准库解 PNG：够读出像素做方差判断，不引入图像依赖。
raw = pathlib.Path(sys.argv[1]).read_bytes()
pos, width, height, idat = 8, 0, 0, b""
while pos < len(raw):
    length = struct.unpack(">I", raw[pos:pos+4])[0]
    kind = raw[pos+4:pos+8]
    body = raw[pos+8:pos+8+length]
    if kind == b"IHDR":
        width, height, depth, color = struct.unpack(">IIBB", body[:10])
        if depth != 8 or color not in (2, 6):
            print("UNSUPPORTED"); raise SystemExit(0)
    elif kind == b"IDAT":
        idat += body
    elif kind == b"IEND":
        break
    pos += 12 + length

data = zlib.decompress(idat)
channels = 3 if color == 2 else 4
stride = width * channels
step = max(1, (width * height) // 20000)  # 抽样，别把大图整张算一遍
samples, prev, i = [], bytearray(stride), 0
rows = []
offset = 0
for _ in range(height):
    ftype = data[offset]
    line = bytearray(data[offset+1:offset+1+stride])
    offset += 1 + stride
    for x in range(stride):  # 还原 PNG 行滤波
        a = line[x-channels] if x >= channels else 0
        b = prev[x]
        c = prev[x-channels] if x >= channels else 0
        if ftype == 1: line[x] = (line[x] + a) & 0xFF
        elif ftype == 2: line[x] = (line[x] + b) & 0xFF
        elif ftype == 3: line[x] = (line[x] + ((a + b) >> 1)) & 0xFF
        elif ftype == 4:
            p = a + b - c
            pa, pb, pc = abs(p-a), abs(p-b), abs(p-c)
            pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
            line[x] = (line[x] + pr) & 0xFF
    rows.append(bytes(line))
    prev = line

ys = range(0, height, max(1, height // 200))
xs = range(0, width, max(1, width // 200))
colors, flat = set(), []
for y in ys:
    row = rows[y]
    for x in xs:
        px = row[x * channels: x * channels + channels]
        colors.add(px)
        flat.append(px[0])
mean = sum(flat) / len(flat)
var = sum((v - mean) ** 2 for v in flat) / len(flat)
print(f"{len(colors)} {var:.1f}")
PY
)"
    distinct="${variance%% *}"
    varval="${variance##* }"
    case "$variance" in
      ERR|UNSUPPORTED|"")
        skip "${label}无法解析截图做空白检测（结果 = ${variance:-空}）" ;;
      *)
        # 真实界面抽样出几百种颜色；空白图只有 1 种。
        # 阈值取 20：足够把「纯色」和「有内容的界面」分开，又不依赖具体配色。
        if [[ "$distinct" =~ ^[0-9]+$ ]] && [[ "$distinct" -gt 20 ]]; then
          ok "${label}截图非空白（${distinct} 种颜色，方差 ${varval}）—— 拿到的确实是渲染后的界面"
        else
          bad "${label}截图疑似空白（仅 ${distinct} 种颜色）—— 文件生成了但内容为空"
        fi ;;
    esac
  fi
}

# 等一份探针 JSON 落盘。与 capture_one 里等 PDF 同一纪律：带超时，超时即失败，
# 绝不把「等不到」算成通过或跳过。返回 0 表示已落盘。
wait_for_probe() {
  local path="$1" i
  for ((i = 0; i < PROBE_TIMEOUT_SECS; i++)); do
    [[ -f "$path" ]] && return 0
    sleep 1
  done
  [[ -f "$path" ]]
}

# 探针缺失时的归因：**区分「应用没写出来」与「脚本等太短」**，并给出探针路径与最后
# 修改时间。依据是应用日志里**带文件名**的 `gui-probe:` / `gui-capture:` 行——应用侧
# 每条探针日志都带文件名，脚本才能精确归因，而不是笼统地说「没有产出」。
diagnose_missing_probe() {
  local label="$1" path="$2" name probe_lines
  name="$(basename "$path")"
  printf '  %s  探针缺失诊断 · %s（%s）%s\n' "$C_YELLOW" "$label" "$name" "$C_RESET"
  if [[ -e "$path" ]]; then
    printf '    文件存在但脚本判定为缺失，最后修改：%s\n' "$(stat -f '%Sm' "$path" 2>/dev/null)"
  else
    printf '    文件不存在；脚本已等待 %s 秒（超时 %s 秒）仍未见\n' \
      "$PROBE_TIMEOUT_SECS" "$PROBE_TIMEOUT_SECS"
  fi
  probe_lines="$(grep -F -- "gui-probe: " "$APP_LOG" 2>/dev/null | grep -F -- "$name" || true)"
  if [[ -n "$probe_lines" ]]; then
    printf '    应用日志（与 %s 相关）：\n' "$name"
    printf '%s\n' "$probe_lines" | sed 's/^/      /'
    if grep -qF -- "$name 已写出" <<<"$probe_lines"; then
      printf '    %s→ 归因：应用已写出该探针，脚本仍未在路径上等到 —— 脚本侧（路径 / 时序）%s\n' \
        "$C_YELLOW" "$C_RESET"
    else
      printf '    %s→ 归因：应用侧求值 / 写盘失败（重试已用尽），文件从未写出%s\n' \
        "$C_YELLOW" "$C_RESET"
    fi
  else
    printf '    应用日志里没有 gui-probe: %s 的任何行 —— 应用没走到取这份探针这一步\n' "$name"
    grep -F -- "gui-capture: " "$APP_LOG" 2>/dev/null | tail -20 | sed 's/^/      /' || true
    printf '    %s→ 归因：应用侧没有产出（取图 / 线程可能提前停了），见上面 gui-capture 行%s\n' \
      "$C_YELLOW" "$C_RESET"
  fi
  printf '    现场（应用日志等）：%s\n' "$APP_LOG"
}

printf '%s' "$C_BOLD"
cat <<'BANNER'
╭──────────────────────────────────────────────╮
│  CC Analyzer · 真机 GUI 冒烟测试             │
╰──────────────────────────────────────────────╯
BANNER
printf '%s' "$C_RESET"

# ---------------------------------------------------------------------------
step "准备隔离环境"
# ---------------------------------------------------------------------------
if [[ "$BUILD" == "1" ]]; then
  printf '  %s$ 构建中（npm run build:macos:*，启用 gui-capture）…%s\n' "$C_BLUE" "$C_RESET"
  # 带 `gui-capture` feature 构建：让应用能把自己的 webview 渲染成图。
  # 这个 feature 只影响这次构建，发布产物依旧不带它（见 Cargo.toml）。
  # TAURI_BUILD_CONFIG 关掉更新包签名产物：私钥只在 CI Secrets 里，
  # 本地构建带它必然失败（v0.9.0 引入更新渠道时踩过）。
  case "$(uname -m)" in
    arm64)
      TAURI_BUILD_FEATURES=gui-capture TAURI_BUILD_CONFIG=scripts/local-build.conf.json \
        npm run --silent build:macos:arm64
      ;;
    *)
      TAURI_BUILD_FEATURES=gui-capture TAURI_BUILD_CONFIG=scripts/local-build.conf.json \
        npm run --silent build:macos:intel
      ;;
  esac
fi

if [[ ! -d "$APP_PATH" ]]; then
  printf '  %s✗ 找不到应用产物：%s%s\n' "$C_RED" "$APP_PATH" "$C_RESET"
  # 这里不推荐 `npm run build:macos:arm64`：它产出的产物**不带** gui-capture
  # feature，照做会正好掉进下面那道预检拦下的坑里。
  printf '  %s  先跑 ./scripts/gui-test.sh --build（它会带上取图所需的 gui-capture feature）%s\n' "$C_YELLOW" "$C_RESET"
  exit 1
fi

BIN="${APP_PATH}/Contents/MacOS/cc-analyzer"
if [[ ! -x "$BIN" ]]; then
  printf '  %s✗ 产物里没有可执行文件：%s%s\n' "$C_RED" "$BIN" "$C_RESET"
  exit 1
fi

# --- 预检：产物里必须编入了 `gui-capture` feature ---------------------------
# 取图靠应用自己的 `gui_capture` 模块，而该模块受 feature = "gui-capture" 门控
# （见 src-tauri/src/lib.rs）。发布产物**不带**这个 feature，于是拿一个正常的
# `npm run build:macos:*` 产物来跑，会一路走到取图那步才报「应用没有产出取图
# PDF」——使用者什么都没做错，错在这道前提没写在明处。所以在这里先判、先给指引。
#
# 判据：`CCA_GUI_CAPTURE` 这个字符串只出现在受门控的 `gui_capture` 模块里
# （`std::env::var("CCA_GUI_CAPTURE")`）。feature 没开时整个模块不参与编译，
# 可执行文件里也就不会有这段字节序列。
#
# 用 `grep -a` 直接扫可执行文件，**不要**图省事写成 `strings -a "$BIN" | grep -q`：
# 本脚本开了 `set -o pipefail`，而 `grep -q` 一命中就退出，`strings` 随即收到
# SIGPIPE（退出码 141），pipefail 于是把整条管道判为失败——一个**带** feature 的
# 产物会被判成「没带」，恰好是这道预检最不该出的错。实测过，同一个产物：
# `strings -a "$BIN" | grep -q …` 报 NOT FOUND，`grep -aq …` 报 FOUND。
if ! grep -aq 'CCA_GUI_CAPTURE' "$BIN"; then
  printf '  %s✗ 产物不含 gui-capture feature：%s%s\n' "$C_RED" "$APP_PATH" "$C_RESET"
  printf '  %s  它渲染不了自身 webview，取图那步必然失败，所以在这里先停下。%s\n' "$C_YELLOW" "$C_RESET"
  printf '  %s  请用 --build 重新构建，或确认产物是用 TAURI_BUILD_FEATURES=gui-capture 构建的。%s\n' "$C_YELLOW" "$C_RESET"
  exit 1
fi

printf '  应用：%s\n' "$APP_PATH"

# 夹具：把单测用的 JSONL 放进隔离家目录的 Claude Code 布局里。
#
# 时间戳统一平移到「最新活动日 = 昨天」：夹具里的日期是写死的（1 月、9 月…），
# 而「用量总览」的统计窗口相对今天——不平移，真机截图永远只能验证空态，
# 非零读数与图表在真机上等于没测。全部文件共用同一个偏移（按全部夹具里最新的
# timestamp 算一次）：若每个文件各自平移到昨天，会话之间的相对日期就失真了。
# 策略与 web/e2e/fixtures.ts 的 recentActivityScenario 一致，理由见那边的注释。
FIXTURE_SRC="${PROJECT_ROOT}/web/tests/fixtures"
readonly SESSION_UUID="3d2a5442-9c65-4b28-9c30-bb3d1a1b1a11"

# shift_fixture_jsonl <偏移天数>：stdin 读 JSONL，stdout 写平移后的内容。
# node 一行实现（构建本脚本的前置就依赖 node）：正则替换 "timestamp":"ISO"，
# 保留当天时刻，只动日期；不匹配 timestamp 的行原样通过。
shift_fixture_jsonl() {
  # `--` 必不可少：偏移是负数（如 -1），没有它 node 会把数字当选项解析
  # （`node: bad option: -1`），这正是本函数最常见的调用形态。
  # SC2016 在此为误报：脚本里的 ${...} 是 JS 模板字面量，本来就不该被 shell 展开。
  # shellcheck disable=SC2016
  node -e '
    const offset = Number(process.argv[1]);
    let text = "";
    process.stdin.on("data", (chunk) => { text += chunk; });
    process.stdin.on("end", () => {
      process.stdout.write(text.replace(
        /"timestamp":"([^"]+)"/g,
        (match, iso) => {
          const date = new Date(iso);
          if (Number.isNaN(date.getTime())) return match;
          date.setUTCDate(date.getUTCDate() + offset);
          return `"timestamp":"${date.toISOString()}"`;
        }
      ));
    });
  ' -- "$1"
}

# 全部夹具里最新的 timestamp 与「昨天 00:00 UTC」的日差 = 共用偏移。
# （compact-session 的字段冒号后带空格，匹配不到 timestamp——它是会话内视图
# 的夹具，不进任何时间窗，平移与否不影响判定。）
FIXTURE_OFFSET="$(cat "${FIXTURE_SRC}"/session-basic.jsonl \
  "${FIXTURE_SRC}"/session-subagent.jsonl \
  "${FIXTURE_SRC}"/usage-dashboard-days.jsonl \
  "${FIXTURE_SRC}"/usage-dashboard-models.jsonl \
  "${FIXTURE_SRC}"/compact-session.jsonl \
  "${FIXTURE_SRC}"/error-session.jsonl \
  "${FIXTURE_SRC}"/changed-files-session.jsonl \
  "${FIXTURE_SRC}"/tool-census-session.jsonl \
  | node -e '
    const TS = /"timestamp":"([^"]+)"/g;
    let text = "", newest = 0;
    process.stdin.on("data", (chunk) => { text += chunk; });
    process.stdin.on("end", () => {
      let hit;
      while ((hit = TS.exec(text)) !== null) {
        const time = Date.parse(hit[1]);
        if (!Number.isNaN(time) && time > newest) newest = time;
      }
      const yesterday = new Date();
      yesterday.setUTCHours(0, 0, 0, 0);
      yesterday.setUTCDate(yesterday.getUTCDate() - 1);
      const dayMs = 86_400_000;
      // 四舍五入而不是截断：时间戳带时刻，截断会把「今天凌晨的活动」
      // 平移到未来。 newest 固定在昨天或更早，偏移恒为负或零。
      const offset = -Math.round((newest - yesterday.getTime()) / dayMs);
      process.stdout.write(String(offset));
    });
  ')"
readonly FIXTURE_OFFSET
printf '  夹具时间平移：%s 天（最新活动日 → 昨天）\n' "$FIXTURE_OFFSET"

install_fixture() {
  local source="$1" project="$2" name="$3"
  local dir="${HOME_DIR}/.claude/projects/${project}"
  mkdir -p "$dir"
  shift_fixture_jsonl "$FIXTURE_OFFSET" <"$source" >"${dir}/${name}.jsonl"
}

install_fixture "${FIXTURE_SRC}/session-basic.jsonl" "-repo-demo" "${SESSION_UUID}"
install_fixture "${FIXTURE_SRC}/session-subagent.jsonl" "-repo-demo" "3d2a5442-9c65-4b28-9c30-bb3d1a1b2a22"
install_fixture "${FIXTURE_SRC}/usage-dashboard-days.jsonl" "-repo-usage-days" "dash-days-0001"
install_fixture "${FIXTURE_SRC}/usage-dashboard-models.jsonl" "-repo-usage-models" "dash-models-0002"
# 终端转义夹具：日志表里若把 `\u001b[31m` 当文本渲染，探针的 escaped_text 会立刻非零。
install_fixture "${FIXTURE_SRC}/session-ansi.jsonl" "-repo-ansi" "3d2a5442-9c65-4b28-9c30-bb3d1a1b8a88"
# 压缩夹具（Round J）：上下文标签页的门禁步骤靠它——2 次压缩（auto + manual）
# 出曲线断崖与取证卡，future-widget / quantum-latch 未识别行出覆盖率 chip。
# 与 web/e2e 共用同一份 tests/fixtures/compact-session.jsonl（拷贝而非软链，
# Windows/CI 语义），挂在 /repo/compact-demo 与 e2e 的 compactScenario 同名。
install_fixture "${FIXTURE_SRC}/compact-session.jsonl" "-repo-compact-demo" "compact-session"
# 错误夹具（Round N / N1）：错误档的门禁步骤靠它——两个自然日、API 错误 3 +
# 工具错误 4（含一条 sidechain 失败）、一次被排除的 AskUserQuestion 拒绝。
# 与 web/e2e 的 errorScenario 共用同一份 tests/fixtures/error-session.jsonl。
install_fixture "${FIXTURE_SRC}/error-session.jsonl" "-repo-error-demo" "error-session"
# 改动夹具（Round N / N2）：改动标签页的门禁步骤靠它——3 个文件（cwd 内含
# 新建/失败/子链的 A、仅查看的 B、项目外的 C），文件 A 下钻清单 7 条。
# 与 web/e2e 的 changedFilesScenario 共用同一份 tests/fixtures/changed-files-session.jsonl。
# **时间戳刻意比 error-session 的最新（2026-10-03）早 13 天**，两个原因：
# 1. 共用平移偏移取全部夹具里最新者——本夹具若更新，error-session 会被整体
#    平移出「近 7 天」窗口，错误档的 7 条期望失配；
# 2. 平移只改绝对位置、不改相对间距——本夹具若只早两三天，平移后自己会落进
#    「近 7 天」窗口，它那条 is_error 的 Edit 就成了错误档的第 8 条。
#    （两个方向都是真机门禁抓到过的；13 天 > 窗口 7 天 + 舍入余量。）
install_fixture "${FIXTURE_SRC}/changed-files-session.jsonl" "-repo-changed-demo" "changed-files-session"
# 工具统计夹具（Round N / N3）：「工具与 Skill」面板的门禁步骤靠它——主链 13 次
# tool_use（Skill 裸名 + ns:name、MCP 3 段名 + 2 段防御名、Agent 带
# totalToolUseCount）+ sidechain 2 次。与 web/e2e 的 toolCensusScenario 共用
# 同一份 tests/fixtures/tool-census-session.jsonl。最新时间戳（10-03 12:00:14Z）
# 刻意早于 error-session 的最新（10-03 12:50Z）：共用平移锚点不变，错误档的
# 7 条期望照旧成立；窗内工具调用 = 本夹具 + error-session（+30 天档的
# changed-files，其 Edit/Read/Write 与前两者重类不重名），榜单行数恒为
# Top-6 + 折尾（8 类内置），榜首恒为 Bash（7 次并列时按名字稳定排序胜出）。
install_fixture "${FIXTURE_SRC}/tool-census-session.jsonl" "-repo-census-demo" "tool-census-session"
# 账单夹具（Round BB）：与 web/e2e 的 costScenario 共用 tests/fixtures/cost-session.jsonl。
# **刻意不参与平移**：它的时间戳（2025-12-30）落在全部用量窗口之外，平移会把它
# 拉进「近 7 天」，用量 / 归因 / 日历的既有期望就全变了；门禁只需要点开这个会话。
COST_FIXTURE_DIR="${HOME_DIR}/.claude/projects/-repo-cost"
mkdir -p "$COST_FIXTURE_DIR"
cp "${FIXTURE_SRC}/cost-session.jsonl" "${COST_FIXTURE_DIR}/cost-session.jsonl"
# 会话故事线 / 项目季节 / 会话筛选（Round GG）：三块面板都要「跨多个自然日、
# 两个项目、跨四季」的数据形状，既有夹具凑不出来（/repo/demo 只有一个项目，
# 且日期全在一季）。这里在内存里合成 8 份会话写进 HOME——固定日期不参与
# 平移：故事线按全历史聚合、季节按全历史算，都不吃「近 7 天」窗口。
python3 - "$HOME_DIR" <<'GGPY'
import json
import os
import sys
import time
from datetime import datetime, timedelta

home = sys.argv[1]


def iso(day, hour, minute=0):
    base = datetime(2026, 1, 1, hour, minute)
    return (base + timedelta(days=day)).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def record(**kw):
    return kw


def session(uuid, cwd, start_day, hour, model, input_tokens, output_tokens, tools):
    t = start_day
    rows = [
        record(
            type="user",
            message={"role": "user", "content": "GG 门禁会话"},
            sessionId=uuid,
            cwd=cwd,
            uuid=uuid + "-u",
            parentUuid=None,
            timestamp=iso(t, hour),
            version="2.1.0",
        ),
        record(
            type="assistant",
            message={
                "role": "assistant",
                "id": "msg_" + uuid,
                "model": model,
                "content": [{"type": "text", "text": "收到"}],
                "usage": {
                    "input_tokens": input_tokens,
                    "output_tokens": output_tokens,
                    "cache_creation_input_tokens": 20000,
                    "cache_read_input_tokens": 0,
                },
            },
            sessionId=uuid,
            cwd=cwd,
            uuid=uuid + "-a",
            parentUuid=uuid + "-u",
            timestamp=iso(t, hour, 1),
            version="2.1.0",
        ),
    ]
    for index, (tool, failed) in enumerate(tools):
        rows.append(
            record(
                type="assistant",
                message={
                    "role": "assistant",
                    "id": "msg_%s_t%d" % (uuid, index),
                    "model": model,
                    "content": [
                        {
                            "type": "tool_use",
                            "id": "toolu_%s_%d" % (uuid, index),
                            "name": tool,
                            "input": {"command": "echo gg"},
                        }
                    ],
                },
                sessionId=uuid,
                cwd=cwd,
                uuid="%s-t%d" % (uuid, index),
                parentUuid=uuid + "-a",
                timestamp=iso(t, hour, 2 + index),
                version="2.1.0",
            )
        )
        rows.append(
            record(
                type="user",
                message={
                    "role": "user",
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": "toolu_%s_%d" % (uuid, index),
                            "content": "Error: exit code 1" if failed else "ok",
                            "is_error": failed,
                        }
                    ],
                },
                sessionId=uuid,
                cwd=cwd,
                uuid="%s-r%d" % (uuid, index),
                parentUuid="%s-t%d" % (uuid, index),
                timestamp=iso(t, hour, 3 + index),
                version="2.1.0",
            )
        )
    return rows


sessions = []
# 复用既有项目目录（/repo/demo、/repo/errors）：新项目会多出项目卡、年报
# region 与错误计数，把别轮的「恰好 N」断言顶掉；这里只要「跨日、跨季、多模型、
# 可筛选」的形状。token 也压小，避免把下方面板推得更远。
sessions.append(("gg-alpha", "/repo/gg-alpha", 0, 9, "claude-sonnet-4-5", 5000, 1000, [("Read", False), ("Bash", False)]))
sessions.append(("gg-alpha", "/repo/gg-alpha", 300, 14, "claude-sonnet-4-5", 4000, 800, [("Edit", False)]))
sessions.append(("gg-alpha", "/repo/gg-alpha", 287, 10, "claude-sonnet-4-5", 3000, 600, []))
sessions.append(("gg-alpha", "/repo/gg-alpha", 195, 10, "claude-opus-4-1", 3000, 600, []))
sessions.append(("gg-alpha", "/repo/gg-alpha", 104, 10, "claude-opus-4-1", 3000, 600, []))
sessions.append(("gg-alpha", "/repo/gg-alpha", 14, 10, "claude-opus-4-1", 3000, 600, []))
sessions.append(("gg-beta", "/repo/gg-beta", 303, 10, "claude-haiku-4-5", 2000, 400, [("Grep", False)]))
sessions.append(("gg-beta", "/repo/gg-beta", 14, 10, "claude-haiku-4-5", 2000, 400, [("Write", False)]))

for index, (project, cwd, day, hour, model, inp, out, tools) in enumerate(sessions, start=1):
    uuid = "99009900-0000-4000-8000-%012d" % (600 + index)
    directory = os.path.join(home, ".claude", "projects", "-" + project.replace("/", "-").strip("-"))
    os.makedirs(directory, exist_ok=True)
    path = os.path.join(directory, uuid + ".jsonl")
    with open(path, "w", encoding="utf-8") as handle:
        for row in session(uuid, cwd, day, hour, model, inp, out, tools):
            handle.write(json.dumps(row, ensure_ascii=False) + "\n")
    # mtime 钉早 90 秒：脉搏的「活跃会话」按 mtime 排序，这批合成的 GG 会话
    # 若抢在脉搏 live 档之前，上下文曲线就会去画只有 1 条读数的会话。
    stale = time.time() - 90
    os.utime(path, (stale, stale))
GGPY
# 会话故事线扩展 / 模型 A-B / 月度切点 / 分享卡（Round HH）：八份会话，跨项目与
# 自然日，时间戳相对 now 生成（同日历夹具的理由：写死日期几天后就会漂出窗口）。
# 只喂第六批五块面板：故事线 ≥3 天、A/B 两条月的曲线、节奏样本 ≥3 次提问、
# 缓存读取占比可算、错误可聚。写进 -repo-hh-alpha / -repo-hh-beta 两个目录，
# 不复用 /repo/demo，避免别档的会话计数变化。
python3 - "${HOME_DIR}" <<'HHPY'
import json, os, sys
from datetime import datetime, timedelta, timezone

home = sys.argv[1]
now = datetime.now(timezone.utc)

sessions = [
    # key, project, hours_ago, model, input, output, cache_read, cache_write, tools, prompts
    ("hh-alpha-1", "hh-alpha", 4800, "claude-sonnet-4-5", 280000, 20000, 20000, 0,
     [("Read", False), ("Bash", False)], ["早上第一段：把晨报候选过一遍", "再快一点：只看失败的", "换个角度：按项目分组", "收尾：把结论写成三条"]),
    ("hh-alpha-2", "hh-alpha", 4820, "claude-sonnet-4-5", 330000, 30000, 30000, 0,
     [("Edit", False), ("Bash", False)], ["下午：把失败的流水线逐条复现", "第二条也复现一下"]),
    ("hh-alpha-3", "hh-alpha", 4840, "claude-sonnet-4-5", 45000, 5000, 0, 0,
     [("Read", False)], ["昨天：晨报的排序再看一眼"]),
    ("hh-beta-4", "hh-beta", 4860, "claude-sonnet-4-5", 100000, 12000, 8000, 0,
     [("Grep", False)], ["昨天下午：beta 的回归清单"]),
    ("hh-beta-5", "hh-beta", 4880, "claude-opus-4-1", 150000, 20000, 30000, 0,
     [("Write", False)], ["前晚：把回归写成脚本"]),
    ("hh-beta-6", "hh-beta", 4900, "claude-opus-4-1", 260000, 24000, 16000, 0,
     [("Bash", False)], ["更早：opus 的一次长跑"]),
    ("hh-alpha-7", "hh-alpha", 4920, "claude-sonnet-4-5", 50000, 6000, 4000, 0,
     [("Read", False)], ["三天前：把晨报模板重写"]),
    ("hh-beta-8", "hh-beta", 4940, "claude-haiku-4-5", 60000, 8000, 12000, 0,
     [("Read", False)], ["四天前：haiku 的快速问答"]),
]

for key, project, hours_ago, model, inp, out, cache_read, cache_write, tools, prompts in sessions:
    cwd = f"/repo/hh-{project.split('-')[-1]}"
    start = now - timedelta(hours=hours_ago)
    rows = []
    uid = f"{key}-u"
    rows.append({
        "type": "user", "sessionId": key, "cwd": cwd,
        "timestamp": start.isoformat().replace("+00:00", "Z"),
        "uuid": uid, "parentUuid": None, "isSidechain": False,
        "message": {"role": "user", "content": prompts[0]},
    })
    # 其余提问均匀铺开，保证节奏面板有 ≥3 次间隔。
    for idx, prompt in enumerate(prompts[1:], start=1):
        at = start + timedelta(minutes=3 * idx)
        rows.append({
            "type": "user", "sessionId": key, "cwd": cwd,
            "timestamp": at.isoformat().replace("+00:00", "Z"),
            "uuid": f"{key}-u{idx}", "parentUuid": uid, "isSidechain": False,
            "message": {"role": "user", "content": prompt},
        })
    end = start + timedelta(minutes=3 * len(prompts))
    usage = {
        "input_tokens": inp, "output_tokens": out,
        "cache_creation_input_tokens": cache_write,
        "cache_read_input_tokens": cache_read,
    }
    rows.append({
        "type": "assistant", "sessionId": key, "cwd": cwd,
        "timestamp": end.isoformat().replace("+00:00", "Z"),
        "uuid": f"{key}-a", "parentUuid": uid, "isSidechain": False,
        "message": {"id": f"{key}-msg", "role": "assistant", "model": model,
                    "content": [{"type": "text", "text": "收到。"}], "usage": usage},
    })
    cursor = end
    for tool_idx, (name, failed) in enumerate(tools):
        cursor = cursor + timedelta(minutes=1 + tool_idx)
        rows.append({
            "type": "assistant", "sessionId": key, "cwd": cwd,
            "timestamp": cursor.isoformat().replace("+00:00", "Z"),
            "uuid": f"{key}-t{tool_idx}", "parentUuid": f"{key}-a", "isSidechain": False,
            "message": {"id": f"{key}-msg-t{tool_idx}", "role": "assistant", "model": model,
                        "content": [{"type": "tool_use", "id": f"toolu_{key}_{tool_idx}",
                                     "name": name, "input": {"command": "true"}}]},
        })
        cursor = cursor + timedelta(seconds=8)
        rows.append({
            "type": "user", "sessionId": key, "cwd": cwd,
            "timestamp": cursor.isoformat().replace("+00:00", "Z"),
            "uuid": f"{key}-r{tool_idx}", "parentUuid": f"{key}-t{tool_idx}", "isSidechain": False,
            "message": {"role": "user", "content": [{
                "type": "tool_result", "tool_use_id": f"toolu_{key}_{tool_idx}",
                "is_error": failed,
                "content": "Error: exit code 1" if failed else "ok",
            }]},
        })
    target = os.path.join(home, ".claude", "projects", f"-repo-{project}")
    os.makedirs(target, exist_ok=True)
    path = os.path.join(target, f"{key}.jsonl")
    with open(path, "w", encoding="utf-8") as handle:
        for row in rows:
            handle.write(json.dumps(row, ensure_ascii=False) + "\n")
    # mtime 钉在 6 天前：脉搏的「5 小时活跃窗」与「最新会话」都不该被这 8 份
    # 合成会话挤进来（它们只服务第六批五块面板，时间戳本身仍跨多个自然日）。
    stale = (now - timedelta(days=6)).timestamp()
    os.utime(path, (stale, stale))
HHPY
# 消耗日历（Round V / #187）：门禁要 `点选=[data-probe='calendar-today'] button`
# 展开当天清单，而上面全部夹具统一平移到「最新活动日 = 昨天」——今天的格子
# 恒无数据、点不开。这里**在内存里合成**一个「今天」的会话补上（时间戳相对
# now 取值、不参与平移，同 e2e quotaAttributionScenario 的做法）：sonnet
# 600K input。它不带 tool_use / 错误信号，工具普查与错误档的夹具账不动；
# 归因面板的当前 5h 窗口会多一行（判据按「≥1 行 / 有余项时恰 5 行」对账，
# 加一个会话只会让无余项变有余项，两分支都兼容）。
# 直接格式化「现在」，不做 epoch 往返——`date -r <epoch>` 是 BSD 语法，GNU date
# 的 `-r` 是「读文件 mtime」，CI（Linux）上会报 "date: <epoch>: No such file or
# directory" 并被 set -e 放大成「假应用没启动」。两次调用几乎同秒（assistant
# 与 user 时间非递减即可，解析按行序），不需要严格 +5s。
# 比脉搏 live 档的最后一条记录早 15 秒：脉搏的「最新会话」按最后记录时间挑，
# 若日历会话与 live 档打平，上下文曲线会画到只有 1 条读数的日历会话上。
# 用 python3 做时间算术（`date -v` 是 BSD 专有，跨平台脚本不能用）。
CALENDAR_T0="$(python3 -c 'import datetime; print((datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(seconds=60)).strftime("%Y-%m-%dT%H:%M:%S.000Z"))')"
CALENDAR_T1="$(python3 -c 'import datetime; print((datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(seconds=45)).strftime("%Y-%m-%dT%H:%M:%S.000Z"))')"
mkdir -p "${HOME_DIR}/.claude/projects/-repo-calendar-demo"
cat >"${HOME_DIR}/.claude/projects/-repo-calendar-demo/calendar-today-0001.jsonl" <<JSONL
{"type":"user","sessionId":"calendar-today-0001","cwd":"/repo/calendar","timestamp":"${CALENDAR_T0}","uuid":"cal-today-user-1","parentUuid":null,"isSidechain":false,"message":{"role":"user","content":"日历门禁的今天会话"}}
{"type":"assistant","sessionId":"calendar-today-0001","timestamp":"${CALENDAR_T1}","uuid":"cal-today-llm-1","parentUuid":"cal-today-user-1","isSidechain":false,"message":{"id":"cal-today-msg-1","role":"assistant","model":"claude-sonnet-4","content":[{"type":"text","text":"日历门禁夹具"}],"usage":{"input_tokens":600000}}}
JSONL
# mtime 钉早 60 秒：脉搏的「活跃会话」按 mtime 排序，日历夹具若与脉搏 live
# 档并列最新，上下文曲线会画到这条只有 1 条读数的会话上。
python3 - "${HOME_DIR}/.claude/projects/-repo-calendar-demo/calendar-today-0001.jsonl" <<'UTIMEPY'
import os, sys, time
stale = time.time() - 60
os.utime(sys.argv[1], (stale, stale))
UTIMEPY
# 脉搏夹具（Issue #203 / Round W）：三个会话按**最后活动时间**分三档，让门禁能
# 断言「12 / 8 / 4 的字形阶梯」与三档分布——这是本轮唯一的「此刻」几何。
#
# 两件事必须自己控制，走不了 install_fixture：
#   1. **mtime**。脉搏的活跃集合（5 小时）、新近度、最新会话全读文件 mtime，而
#      重定向写文件只会得到「脚本写它的那一刻」——三个会话会挤在同一毫秒上，
#      三档分不开。这里用 node 写文件 + `utimesSync` 把 mtime 分别钉在
#      now / now−8min / now−40min。
#   2. **时间戳相对当下现算**。5 小时窗口必须覆盖 now；写死日期过几天就把会话
#      甩出窗外，门禁会以「页面空着」这种毫无线索的方式假红（同上面日历夹具的
#      理由）。node 直接算 `Date.now() - offset`，不做 epoch 往返——
#      `date -r <epoch>` 是 BSD 专有语法，GNU date 的 `-r` 是「读文件 mtime」，
#      那是「只在 CI / 发布时暴露的坑」里记过的一条。
#
# live 档带 **3 次自动压缩**（preTokens 齐全）：上下文曲线的参考带要 n ≥ 3 才画，
# 断崖也靠它。最新会话取「活跃度倒序里第一个有记录的」，而 live 档最后写入、
# mtime 是全场最新——所以参考带与断崖一定落在 live 档那条会话上。记录结构照
# web/tests/fixtures/compact-session.jsonl 与 session-token-usage.jsonl。
node - "${HOME_DIR}" <<'NODE'
const fs = require("fs");
const path = require("path");

const home = process.argv[2];
const projectsRoot = path.join(home, ".claude", "projects");
const now = Date.now();
const MINUTE = 60_000;
const HOUR = 3_600_000;

/** 与 Claude Code 一致：项目目录名 = cwd 的路径分隔符换成 `-`。 */
function projectDir(cwd) {
  return cwd.replace(/\//g, "-");
}

/** 把记录渲染成 JSONL 文本：行结构照真实日志（compact 出 boundary + 摘要两行）。 */
function render(sessionId, cwd, records) {
  const lines = [];
  let lastUuid = null;
  for (const record of records) {
    const uuid = `${sessionId}-${lines.length}`;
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
          logicalParentUuid: lastUuid,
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
      const summaryUuid = `${sessionId}-${lines.length}`;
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
    const base = { sessionId, cwd, timestamp, uuid, parentUuid: lastUuid, isSidechain: false };
    if (record.kind === "user") {
      lines.push(JSON.stringify({ ...base, type: "user", message: { role: "user", content: record.text } }));
    } else {
      lines.push(
        JSON.stringify({
          ...base,
          type: "assistant",
          message: {
            id: `${sessionId}-msg-${lines.length}`,
            role: "assistant",
            model: "claude-sonnet-4",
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
  return `${lines.join("\n")}\n`;
}

/** 写一个会话文件并把 mtime 钉死在指定时刻（mtime 就是脉搏的活跃度事实）。 */
function write(cwd, sessionId, records, mtimeMs) {
  const dir = path.join(projectsRoot, projectDir(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, render(sessionId, cwd, records), "utf8");
  fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
  return file;
}

const liveId = "3d2a5442-9c65-4b28-9c30-bb3d1a200001";
const recentId = "3d2a5442-9c65-4b28-9c30-bb3d1a200002";
const idleId = "3d2a5442-9c65-4b28-9c30-bb3d1a200003";

/** live 档：30 秒前还有新记录，整段回溯 4 小时（仍在 5 小时窗口内），夹 3 次自动压缩。 */
const liveLast = now;
const liveRecords = [
  { kind: "user", at: liveLast - 4 * HOUR, text: "把实时脉搏这条线铺开" },
  { kind: "assistant", at: liveLast - 4 * HOUR + 30_000, text: "先盘点现有的监控页状态机。", usage: { input: 1600, output: 700, cacheCreation: 3200, cacheRead: 118_000 } },
  { kind: "assistant", at: liveLast - 3 * HOUR - 50 * MINUTE, text: "上下文涨得有点快，做一轮自动压缩。", usage: { input: 1800, output: 640, cacheCreation: 3200, cacheRead: 148_600 } },
  { kind: "compact", at: liveLast - 3 * HOUR - 48 * MINUTE, trigger: "auto", preTokens: 167_400, postTokens: 11_200, summary: "会话摘要：完成既有监控页盘点，下一步实现脉搏调度。" },
  { kind: "assistant", at: liveLast - 3 * HOUR - 40 * MINUTE, text: "压缩后继续读调度约定。", usage: { input: 220, output: 180, cacheCreation: 2400, cacheRead: 18_600 } },
  { kind: "user", at: liveLast - 3 * HOUR - 20 * MINUTE, text: "接着看 e2e 桩。" },
  { kind: "assistant", at: liveLast - 3 * HOUR - 10 * MINUTE, text: "桩的 stat 现在锁死了 mtime，需要可变钩子。", usage: { input: 1400, output: 520, cacheCreation: 2600, cacheRead: 86_400 } },
  { kind: "compact", at: liveLast - 2 * HOUR - 50 * MINUTE, trigger: "auto", preTokens: 158_900, postTokens: 10_400, summary: "会话摘要：确认需要可变文件与 mtime 的测试钩子。" },
  { kind: "assistant", at: liveLast - 2 * HOUR - 40 * MINUTE, text: "钩子设计：改写、追加、读 mtime。", usage: { input: 260, output: 210, cacheCreation: 2400, cacheRead: 24_100 } },
  { kind: "user", at: liveLast - 2 * HOUR, text: "夹具也要跟上。" },
  { kind: "assistant", at: liveLast - 1 * HOUR - 50 * MINUTE, text: "夹具的时间戳必须相对 Date.now() 现算。", usage: { input: 1200, output: 460, cacheCreation: 2500, cacheRead: 106_800 } },
  { kind: "compact", at: liveLast - 1 * HOUR - 20 * MINUTE, trigger: "auto", preTokens: 172_300, postTokens: 11_800, summary: "会话摘要：夹具将按会话年龄分成三档。" },
  { kind: "assistant", at: liveLast - 40 * MINUTE, text: "三档会话就位。", usage: { input: 240, output: 190, cacheCreation: 2400, cacheRead: 17_300 } },
  { kind: "user", at: liveLast - 5 * MINUTE, text: "再补一条 usage 记录。" },
  { kind: "assistant", at: liveLast, text: "补上最后一条记录，正好落在 live 档。", usage: { input: 300, output: 240, cacheCreation: 2400, cacheRead: 6100 } }
];

const recentLast = now - 8 * MINUTE;
const recentRecords = [
  { kind: "user", at: recentLast - 2 * MINUTE, text: "八分钟前收尾的那个会话" },
  { kind: "assistant", at: recentLast, text: "最近一档：几分钟前还有记录。", usage: { input: 420, output: 260, cacheCreation: 2400, cacheRead: 41_200 } }
];

const idleLast = now - 40 * MINUTE;
const idleRecords = [
  { kind: "user", at: idleLast - 2 * MINUTE, text: "四十分钟前停下的那个会话" },
  { kind: "assistant", at: idleLast, text: "闲置一档：已经有一阵子没动静。", usage: { input: 380, output: 220, cacheCreation: 2400, cacheRead: 11_500 } }
];

// live 档最后写、mtime 取「现在」：它必须是全场最新（latest 会话就是它），
// 否则上下文曲线会画在日历那条只有一条记录的合成会话上。
write("/repo/pulse-recent", recentId, recentRecords, recentLast);
write("/repo/pulse-idle", idleId, idleRecords, idleLast);
write("/repo/pulse-live", liveId, liveRecords, now);
process.stdout.write(
  `  脉搏夹具：3 个会话，mtime 分别钉在 now / now−8min / now−40min（live 档带 3 次自动压缩）\n`
);
NODE
# 归档夹具：源文件**不在**隔离家目录里（模拟 Claude Code 已清理），只有副本与索引。
# 应用若真的把副本并回列表并解析，元数据缓存里会出现一条**键为副本路径**的条目——
# 这是「归档 → 发现 → 解析 → 缓存」整条真机链路的直接证据。
ARCHIVE_ROOT="${HOME_DIR}/Library/Application Support/${BUNDLE_ID}/archive"
mkdir -p "${ARCHIVE_ROOT}/-repo-gone"
cat >"${ARCHIVE_ROOT}/-repo-gone/cleaned-up-0001.jsonl" <<'JSONL'
{"type":"user","sessionId":"cleaned-up-0001","cwd":"/repo/gone","timestamp":"2026-01-05T09:00:00.000Z","uuid":"gone-user-1","parentUuid":null,"isSidechain":false,"message":{"role":"user","content":"三个月前的那次重构"}}
{"type":"assistant","sessionId":"cleaned-up-0001","timestamp":"2026-01-05T09:00:05.000Z","uuid":"gone-llm-1","parentUuid":"gone-user-1","isSidechain":false,"message":{"id":"gone-msg-1","role":"assistant","model":"claude-sonnet-4","content":[{"type":"text","text":"那次我们把解析器拆成了两层。"}],"usage":{"input_tokens":30,"output_tokens":20}}}
JSONL
cat >"${ARCHIVE_ROOT}/archive-index.json" <<JSON
{
  "version": 1,
  "entries": {
    "${HOME_DIR}/.claude/projects/-repo-gone/cleaned-up-0001.jsonl": {
      "sourcePath": "${HOME_DIR}/.claude/projects/-repo-gone/cleaned-up-0001.jsonl",
      "archivePath": "${ARCHIVE_ROOT}/-repo-gone/cleaned-up-0001.jsonl",
      "projectLabel": "-repo-gone",
      "sessionId": "cleaned-up-0001",
      "sizeBytes": 512,
      "mtimeMs": 1767603605000,
      "archivedAt": 1790000000000
    }
  }
}
JSON
printf '  隔离家目录：%s\n' "$HOME_DIR"
printf '  夹具会话：13 个（含 1 个内存合成的「今天」日历会话与 3 个脉搏夹具；另有 1 个只剩归档副本的会话）\n'

# Issue #422 起缓存升到 v6（sessionRepository.CACHE_NAME）；路径必须跟实现同步。
CACHE_PATH="${HOME_DIR}/Library/Application Support/${BUNDLE_ID}/meta-cache-v6.json"

# ---------------------------------------------------------------------------
# 脉搏的「最新会话」按文件 mtime 排序：夹具安装与合成会话会让一批文件落在同一
# 秒上，把脉搏 live 档挤下去后，上下文曲线会去画只有 1 条读数的会话。这里把
# 除脉搏 live 之外的 mtime 统一压早 30 秒，让 live 档成为唯一最新。
python3 - "${HOME_DIR}" <<'MTIMEPY'
import os, sys, time

home = sys.argv[1]
root = os.path.join(home, ".claude", "projects")
pulse_prefix = os.path.abspath(os.path.join(root, "-repo-pulse-"))
live_file = None
for dirpath, _dirs, files in os.walk(root):
    if os.path.abspath(dirpath).startswith(pulse_prefix) and "pulse-live" in dirpath:
        for name in files:
            if name.endswith(".jsonl"):
                live_file = os.path.join(dirpath, name)
                break
# 压到 live 档 mtime 之前 5 秒：只早 30 秒会与脚本启动时刻打平，脉搏的
# 「最新会话」按 mtime 取最大值，平局时可能挑到只有 1 条读数的会话。
stale = (os.path.getmtime(live_file) if live_file else time.time()) - 3600
for dirpath, _dirs, files in os.walk(root):
    if os.path.abspath(dirpath).startswith(pulse_prefix):
        continue
    for name in files:
        if name.endswith(".jsonl"):
            os.utime(os.path.join(dirpath, name), (stale, stale))
MTIMEPY

# 官方限额快照（Issue #432 第二步）：隔离 HOME 让 CLI 与 GUI 落到**同一个**
# app data 目录。先由同一个二进制跑一次 `statusline`（Claude Code 平时就是
# 这么调它），把快照写进隔离目录，再启动 GUI 读取——这条链路里没有手写
# 目标文件，CLI 的路径推导也被真机验证到。
#
# `CCA_GUI_SKIP_OFFICIAL_SNAPSHOT=1` 只给「中断清理自测」用：那边的产物是
# 一个假可执行文件，不认 `statusline` 子命令，会在任何参数下都启动假 app 并
# 常驻——预生成会提前写 pidfile、把本脚本卡在 `sleep` 里，cleanup 又只杀
# 之后才记录的 `$APP_PID`，于是留下孤儿进程。跳过只影响自测；生产路径（真
# 产物）仍然「写不出快照就停」，严格性不变。
if [[ "${CCA_GUI_SKIP_OFFICIAL_SNAPSHOT:-0}" != "1" ]]; then
  OFFICIAL_SNAPSHOT_DIR="${HOME_DIR}/Library/Application Support/${BUNDLE_ID}"
  mkdir -p "$OFFICIAL_SNAPSHOT_DIR"
  OFFICIAL_NOW="$(date +%s)"
  printf '{"version":"2.1.310","session_id":"gui-official-limits","rate_limits":{"five_hour":{"used_percentage":42,"resets_at":%s},"seven_day":{"used_percentage":31.5,"resets_at":%s}}}' \
    "$((OFFICIAL_NOW + 3600))" \
    "$((OFFICIAL_NOW + 259200))" \
    | HOME="$HOME_DIR" "$BIN" statusline >/dev/null 2>"${WORK_DIR}/statusline.log"
  if [[ ! -s "${OFFICIAL_SNAPSHOT_DIR}/rate-limits.json" ]]; then
    printf '  %s✗ statusline 没有写出官方限额快照：%s%s\n' \
      "$C_RED" "${OFFICIAL_SNAPSHOT_DIR}/rate-limits.json" "$C_RESET"
    printf '  %s  这一步失败会让下面「官方读数」的断言变成空场景，所以先停。%s\n' \
      "$C_YELLOW" "$C_RESET"
    sed -n '1,10p' "${WORK_DIR}/statusline.log" | sed 's/^/    /'
    exit 1
  fi
  printf '  官方限额快照：CLI 已写入隔离 app data 目录\n'
else
  printf '  官方限额快照：跳过预生成（CCA_GUI_SKIP_OFFICIAL_SNAPSHOT=1）\n'
fi

step "启动应用"
# ---------------------------------------------------------------------------
# 直接跑 bundle 里的可执行文件而不是 `open`：`open` 走 LaunchServices，
# 不会把自定义的 HOME 传进去，隔离就失效了。
# CCA_GUI_CAPTURE 让应用在渲染完成后把自己的 webview 渲染成 PDF（见 lib.rs 的
# gui_capture 模块）。这是**唯一**一条不需要「屏幕录制」权限的真机取图途径。
# CCA_GUI_PROBE 让应用在每张图之后额外取回一份几何事实。
#
# 采集计划（视图清单）：默认视图先取一张，然后按顺序点击每个目标各取一张。
# **分析器那一串步骤之前固定先点「会话分析」**：应用会把上次所在的标签页记进
# WebKit 的 localStorage，而那份存储落在使用者真实的 ~/Library/WebKit（不受 HOME
# 隔离影响），于是应用未必从「会话分析」启动——不先显式切回去，后面的会话点击会落空。
# 它现在排在第 5 位：前面是脉搏四步（「实时监控」→「脉搏」→「悬浮」→ 退出浮窗），
# 那四步只碰顶栏标签与监控子视图，不需要先切标签页；**放最前面是为了「刚写过」那一档**
# ——新近度的 live 阈值只有 2 分钟，而清单每步约 3 秒，排在 30 多步之后时，
# 夹具写入与渲染之间已经过去三分钟，三档必然退化成两档（实测踩过）。
# 会话条目没有稳定的可访问名，靠它的 `title`（即 cwd）匹配；夹具会话的 cwd 固定为
# /repo/demo（见 web/tests/fixtures/session-basic.jsonl）；改夹具要同步改这里。
# 可用环境变量 CCA_GUI_CAPTURE_TAB 覆盖（逗号分隔），此时不做「视图覆盖」判定。
if [[ -n "${CCA_GUI_CAPTURE_TAB:-}" ]]; then
  COVERAGE=0
  IFS=',' read -r -a CAPTURE_TARGETS <<< "$CCA_GUI_CAPTURE_TAB"
else
  COVERAGE=1
  # 「脉搏」紧跟「实时监控」（都在清单最前面，理由见上面那段：live 档只有 2 分钟，
  # 这两步必须在夹具写完之后立刻跑）；判定脚本的脉搏断言挂在「脉搏」这一步。
  # 「日志视图」单独点名：分析器子视图也被记进那份 localStorage，不显式切回日志视图，
  # 打开会话后可能停在树视图——树视图没有记录表，末列可达那条就无从判定。
  # 「导出」紧跟日志视图：它只在会话打开且解析完成时才渲染，离开会话页就没了；
  # 冷解析时它可能晚于点击出现——采集端会在点击前有限等待目标出现，超时仍照点
  # （真正的缺陷交给断言），不是靠这里放宽判定。
  # 后面立刻点「关闭导出窗口」，否则浮层的遮罩会挡住余下三个视图的点击。
  # `/repo/ansi` 必须在「日志视图」之后再点一次：上一步已经把子视图切成日志，
  # 但换会话不会自动回到日志视图，而终端转义那条不变量只在日志表里才有内容。
  # `滚动=main` 紧跟「用量总览」：用量页的下半屏（按项目 / 按模型 / 活跃时段
  # 三块面板）在 main 内部滚动，不滚过去永远取不到——判定脚本靠「上一步是
  # 用量总览」把三块面板的可达性判定挂在这一步上。
  # 「全局搜索」出现两次是开与关：顶栏按钮是 toggle，第二次点击同一个按钮
  # 即关闭浮层（探针在第两次点击前取证）。搜索浮层是 position: fixed，
  # createPDF 不画它，证据是那一步的几何探针（dialog 事实带 label）。
  #
  # `字号=130%` 紧跟第一张之后：此后**每一个视图都在 130% 下重新验一遍**，
  # 而它自己那一步停在会话列表上，正好拿到「放大后会话行不裁字」的几何事实。
  # 末尾的 `字号=100%` 是**清理**：WebKit 的 localStorage 不受 HOME 隔离，不切回来
  # 就把 130% 留给了使用者的真实应用与下一次运行。
  #
  # 上下文三步（Round J）插在「关闭导出窗口」之后：打开 /repo/compact-demo
  # （2 次压缩的夹具会话）→ 切「上下文」标签页（曲线 + 断崖 + 覆盖率 chip 的
  # 几何都在这一步判定）→ `点选=` 第 2 枚压缩事件 chip（取证卡打开态：卡片
  # 在视口内、被丢清单不是假列表）。chip 的可访问名带动态数字，通用扫描够
  # 不着，所以用 `点选=<data-probe 选择器>` 动作（同 `滚动=` 的动作协议）。
  # 插在导出之后是为了不动「导出只在会话打开时渲染」那串依赖；这三步全在
  # 会话分析页内完成，不影响后面的顶栏标签页。
  #
  # 错误档三步（Round N / N1）插在用量总览滚到底之后：「近 7 天」先把区间
  # 切到确定档（区间记忆落在**不隔离**的 WebKit localStorage 里，不点它柱数
  # 就不确定），「错误」切进分段档（趋势 SVG + 事件列表的几何在这一步判定），
  # 再一次「滚动=main」把事件面板滚进视口（可达性判定挂在「上一步是错误」上，
  # 同用量页三块面板的判法）。
  #
  # 「视图=用量」紧跟「用量总览」：N1 的「用量|错误」分段把选择也记进那份
  # 不隔离的 localStorage，上一次运行停在错误档时，点「用量总览」标签页只会
  # 得到错误档——表盘与三块面板根本不渲染。每次显式重置回用量档，门禁自愈
  # （同「前两步显式切回会话分析」的对策，只是对象换成了子视图状态维度）。
  #
  # 改动两步（Round N / N2）插在上下文三步之后：打开 /repo/changed-demo
  # （3 个文件的夹具会话）→ 切「改动」标签页（文件列表真列表的账目在这一步
  # 判定）→ `点选=` 首个文件行里的按钮（展开区可达 + 记录数与夹具一致）。
  # 「改动」这个二字名走通用按名点击是安全的：通用扫描先扫 tablist，而全部
  # tablist 里含「改动」二字的只有分析器子视图这一枚标签；文件行的可访问名
  # 虽也含「改动 N」，但它在第二扫描域（普通按钮），永远轮不到。
  # 点选目标写 `… button` 后缀：data-changes-file 挂在 li 上（行高账由 li 承载），
  # 而 toggle 的 click 在行按钮上——点 li 不会触发 React 的 onClick。
  #
  # 工具普查点选（Round N / N3）插在「滚动=main」之后：滚到底让「工具与 Skill」
  # 面板进视口，`点选=` 榜首行（data-tool-census-row，挂行按钮上）打开下钻区
  # （下钻在场、会话行是真列表的账目在这一步判定）。榜首恒为 Bash（夹具账见
  # install_fixture 处的注释），可访问名带动态数字，按稳定属性点。下钻不切
  # 标签页，所以配额归因的点选可以排在它后面。
  # 归档包三步（Round Q / #152）：`设置=开` 确保设置浮层打开
  # （**幂等**动作——顶栏那枚按钮是 toggle，面板本来就开着时按名点「设置」会把
  # 它关掉，这是本轮真机踩到的坑）→ 点「导出归档包…」开**应用内**口令浮层
  # （导入那一步要开系统文件选择器，探针驱动不了，所以真机只走到这儿）→
  # 「取消」关掉。浮层是 fixed，createPDF
  # 不画它，证据落在探针上：浮层几何 + 两份 password 字段 + 「口令无法找回」
  # 警告文案（见 lib.rs 的 PROBE_JS dialog 事实）；这一步顺带证明设置面板里
  # 那两个入口在真机上真的渲染出来、也真的点得开。
  # 配额归因一步（Round R / #151）插在工具普查之后：点第一行会话 → 之后
  # **必须**再点回「用量总览」并重置子视图，否则后面的 `滚动=main` 与三块面板
  # 可达性判定会跑在会话分析页上（点行会切标签页）。
  # 高对比度（Round U / #73）跟在 `字号=130%` 之后：此后**每一个视图都在 130% +
  # 高对比度下重验一遍**（几何不变量与颜色无关，但「切档之后界面仍成立」要真验），
  # 末尾在字号恢复前先切回普通对比度——两枚旋钮各恢复各的，别互相盖。
  # 消耗日历两步（Round V / #187）插在「滚动=main」之后：滚到底让日历面板
  # 渲染完成，`点选=[data-probe='calendar-today'] button` 展开「当天会话 Top
  # 清单」（展开态截图 + 几何事实落在这一步），紧接一步同名点选收起——避免
  # 污染后续步骤的截图（同「对比度=普通」清理动作的先例逻辑）。选择器写
  # `td button` 后代形式：今天标记挂在 td、data-probe="calendar-day" 挂按钮，
  # 点击要落在按钮上才触发 React 的 onClick（同 data-changes-file 的先例）。
  #
  # 脉搏四步（Issue #203 / Round W）排在清单最前面（理由见上面「采集计划」那段，
  # 一句话：新近度的 live 档只有 2 分钟，排在 30 多步之后必然掉档）：「实时监控」标签现在
  # 默认落到脉搏档（MonitorPage 的默认子视图），紧跟的「脉搏」是**自愈**动作
  # （子视图档也在不隔离的 localStorage 里，上一次停在仪表盘时点回来），四处断言
  # 尺寸/计数/字形高度都挂在「脉搏」这一步；`悬浮` 让脉搏页头换成浮窗细头
  # （顶栏收起、细头带 `data-tauri-drag-region="deep"`），紧接一步
  # `点选=[data-probe='pulse-float-exit']` 退出——**必须退出**，因为浮窗态顶栏
  # 整条不在，后面的「设置=开」够不着设置按钮。
  # 浮窗窗口本身（plugin:float|enter 把窗口缩到 420×620）**没被这一步触发**：
  # 脉搏页头的「悬浮」目前只切布局状态、没调那个命令，所以这里取到的是常规
  # 窗口里的浮窗版式。判定脚本对这一步只断言「细头在场 + 拖动声明 + 顶栏收起」，
  # 并在窗口宽度仍 > 430 时打一条 NOTE 说明紧凑档（≤420 无横向溢出）由 e2e 覆盖。
  #
  # 监控台一步（Issue #225 / Round Z）插在退出浮窗之后、会话分析之前：
  # 「监控台」走通用分段按钮扫描显式切档（不能写 `视图=监控台`——那个动作只
  # 认识用量页的「总览视图」）。判定挂在「监控台」这一步；紧随其后的「脉搏」
  # 是**清理动作**，把子视图切回默认档，避免这份不隔离的 localStorage 残留
  # 影响后续运行与步骤。
  #
  # 里程碑一步（Issue #214 / Round Y）插在**第二次**「用量总览」之后、既有的
  # 「视图=用量」之前：`点选=[data-probe='attribution-row']` 那一步点开会话、
  # 切走了标签页，所以先「用量总览」切回来；紧跟的「视图=里程碑」是判定步
  # （三组卡片 / 逐枚 state 与填充 / 轨道描边 / 无横向溢出），**随后那条既有的
  # 「视图=用量」顺手把子视图重置回用量档**——里程碑档若不重置，它会随
  # localStorage 漏给下一次运行（同「字号=100%」的清理逻辑）。这一步同时落在
  # 130% 字号 + 高对比度档下（两枚旋钮在前面的步骤里已切过去、末尾才恢复），
  # 所以「HC 轨道描边」的那条断言在这里量得到。
  CAPTURE_TARGETS=("实时监控" "脉搏" "悬浮" "点选=[data-probe='pulse-float-exit']" "监控台" "脉搏" "会话分析" "字号=130%" "对比度=高" "/repo/demo" "日志视图" "/repo/ansi" "日志视图" "导出" "关闭导出窗口" "/repo/compact-demo" "上下文" "点选=[data-probe='compact-event-2']" "/repo/changed-demo" "改动" "点选=[data-changes-file='src/web/foo.ts'] button" "用量总览" "视图=用量" "滚动=main" "点选=[data-probe='calendar-today'] button" "点选=[data-probe='calendar-today'] button" "点选=[data-tool-census-row='Bash']" "点选=[data-probe='attribution-row']" "用量总览" "视图=里程碑" "视图=用量" "滚动=main" "近 7 天" "错误" "滚动=main" "全局搜索" "全局搜索" "设置=开" "导出归档包…" "取消" "对比度=普通" "字号=100%" "点选=button[aria-label='设置']" "会话分析" "/repo/demo" "重放" "点选=button[aria-label^='最长停顿']" "/repo/cost" "账单" "点选=[data-probe='cost-top-row'] button"
  "用量总览"
  "视图=用量"
  "点选=[data-probe='usage-progress']"
  # Round EE：年报档（六卡）、时间轴滑块。各连点两次：第一张可能落在
  # React 提交前的空帧上，第二张才是渲染后的形态（判定只认「事实在场」的那张）。
  "用量总览"
  "视图=用量"
  "年报"
  "年报"
  "会话分析"
  "/repo/demo"
  "时间轴"
  "时间轴"
  # Round GG：会话故事线（点开今天那条）、项目季节卡、会话筛选栏展开。
  "用量总览"
  "视图=用量"
  "点选=[data-probe='story-day']"
  "点选=[data-probe='cards-root']"
  "会话分析"
  "点选=[data-probe='session-query-toggle']"
  # Round HH：第六批三块面板（三件事条 / 模型 A/B / 缓存体检）与分享卡入口。
  "用量总览"
  "视图=用量"
  "会话分析"
  "/repo/hh-alpha"
  # Round II：形状 + 工作日（用量档）、多选对照 + 提问画像（实验室档）。
  "用量总览"
  "视图=用量"
  "视图=实验室")
fi

# 逐项计算输出文件名：默认视图 `app-capture.pdf`；单个目标沿用旧名 `app-capture-tab.pdf`；
# 多个目标各用 `app-capture-<slug>.pdf`。同名目标第 2 次及以后再追加 `-<序号>`
# （「全局搜索」开与关就是同名的两次点击，不去重的话第二次会覆盖第一次的图与探针）。
# 探针 JSON 同规则、后缀换 .json。这套规则与 src-tauri/src/lib.rs 的
# tab_output_path / probe_output_path 一一对应。
#
# 计数不用关联数组（`declare -A` 是 bash 4+ 的，macOS 自带 bash 3.2 直接报
# invalid option——同 pitfalls 里「只在本地 macOS 暴露」的那一类）：数一遍已见
# 目标列表就够了，清单就十几个名字。结果走全局变量而不是命令替换——
# `$(count_seen …)` 在子 shell 里跑，数组追加传不回父 shell，第二次会被
# 算成第一次，脚本就和应用侧的 `-2` 文件名对不上了。
SEEN_TARGETS=()
SEEN_COUNT_OUT=0
count_seen() {
  local target="$1" n=0 item
  for item in ${SEEN_TARGETS[@]+"${SEEN_TARGETS[@]}"}; do
    [[ "$item" == "$target" ]] && n=$((n + 1))
  done
  SEEN_TARGETS[${#SEEN_TARGETS[@]}]="$target"
  SEEN_COUNT_OUT=$((n + 1))
}

declare -a CAPTURE_LABELS=("默认视图")
declare -a CAPTURE_PDFS=("$CAPTURE_PDF")
declare -a CAPTURE_SHOTS=("${ARTIFACT_DIR}/app-window.png")
declare -a CAPTURE_PROBES=("$CAPTURE_PROBE")
for _target in "${CAPTURE_TARGETS[@]}"; do
  [[ -n "$_target" ]] || continue
  count_seen "$_target"
  _nth="$SEEN_COUNT_OUT"
  if [[ ${#CAPTURE_TARGETS[@]} -eq 1 ]]; then
    _suffix="-tab"
  else
    _suffix="-$(slug_of "$_target")"
  fi
  if [[ "$_nth" -gt 1 ]]; then
    _suffix="${_suffix}-${_nth}"
  fi
  CAPTURE_LABELS+=("$_target")
  CAPTURE_PDFS+=("${WORK_DIR}/app-capture${_suffix}.pdf")
  CAPTURE_SHOTS+=("${ARTIFACT_DIR}/app-window${_suffix}.png")
  CAPTURE_PROBES+=("${WORK_DIR}/app-probe${_suffix}.json")
done
GUI_TAB_LIST="$(IFS=,; echo "${CAPTURE_TARGETS[*]}")"

if [[ -n "$GUI_TAB_LIST" ]]; then
  HOME="$HOME_DIR" CCA_GUI_CAPTURE="$CAPTURE_PDF" \
    CCA_GUI_CAPTURE_TAB="$GUI_TAB_LIST" CCA_GUI_PROBE="$CAPTURE_PROBE" \
    "$BIN" >"$APP_LOG" 2>&1 &
else
  HOME="$HOME_DIR" CCA_GUI_CAPTURE="$CAPTURE_PDF" CCA_GUI_PROBE="$CAPTURE_PROBE" \
    "$BIN" >"$APP_LOG" 2>&1 &
fi
APP_PID=$!
printf '  PID %s\n' "$APP_PID"
printf '  视图清单：%s\n' "${CAPTURE_LABELS[*]}"

# ---------------------------------------------------------------------------
step "断言：进程存活且没有崩溃"
# ---------------------------------------------------------------------------
ALIVE=1
for _ in 1 2 3 4 5 6 7 8 9 10; do
  sleep 1
  if ! kill -0 "$APP_PID" 2>/dev/null; then ALIVE=0; break; fi
done

if [[ "$ALIVE" == "1" ]]; then
  ok "启动后持续存活 10 秒，未崩溃"
else
  bad "应用在 10 秒内退出了"
  printf '  %s  应用输出：%s\n' "$C_YELLOW" "$C_RESET"
  sed -n '1,20p' "$APP_LOG" | sed 's/^/    /'
fi

# ---------------------------------------------------------------------------
step "记录：进程内存占用（不判定）"
# ---------------------------------------------------------------------------
# 这一条**只记录**，不参与通过/失败。
#
# 它原来是「RSS > 20MB ⇒ webview 已加载」的断言，那是过度声称。实测反例：
# 一个只装了空白 WKWebView 的最小窗口进程，RSS 就有 69MB / 16 线程——空白
# webview 本来就远在 20MB 之上，所以这个阈值挡不住「webview 没加载」，它
# 唯一能挡的是「进程连 WebKit 都没起来」，而那件事上一条「存活 10 秒」基本
# 已经覆盖了。
#
# 把阈值调高也救不回来：无论定多少，RSS 都分不出「我们的界面加载了」和
# 「一个空白 webview 挂在那儿」——两者是同一个量级。真想判它，得换判据
# （线程数、RSS 增量、渲染结果），而那属于另一件事，不该在这里偷偷换掉。
#
# 真正能证明 webview 加载 → React 挂载 → 渲染完成的，是下面「应用渲染自身
# 窗口」那一条：那张图是 WebKit 亲自画出来的界面。内存数字留在这里，只是
# 出问题时多一个诊断量。
if [[ "$ALIVE" == "1" ]]; then
  RSS_KB="$(ps -o rss= -p "$APP_PID" 2>/dev/null | tr -d ' ')"
  if [[ -n "$RSS_KB" ]]; then
    note "常驻内存 $((RSS_KB / 1024)) MB —— 不判定（空白 webview 也有 69MB）"
  else
    note "读不到常驻内存（进程可能已退出）"
  fi
fi

# ---------------------------------------------------------------------------
step "断言：应用读到了会话并写出缓存"
# ---------------------------------------------------------------------------
# 这条是整套测试里最有价值的一条：它要求
# webview → React → 桥接 → Rust → 文件系统 → 解析 → 写盘 整条链路都通。
CACHE_OK=0
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  if [[ -f "$CACHE_PATH" ]]; then CACHE_OK=1; break; fi
  sleep 1
done

if [[ "$CACHE_OK" == "1" ]]; then
  ok "元数据缓存已生成：${CACHE_PATH#"$HOME_DIR"/}"

  CACHE_REPORT="$(python3 - "$CACHE_PATH" "$HOME_DIR" <<'PY' 2>&1
import json, sys, pathlib
cache, home = pathlib.Path(sys.argv[1]), sys.argv[2]
try:
    data = json.loads(cache.read_text(encoding="utf-8"))
except Exception as exc:
    print(f"PARSE_FAIL {exc}")
    raise SystemExit(0)
entries = data.get("entries") or {}
paths = list(entries)
outside = [p for p in paths if not p.startswith(home)]
archive_prefix = home + "/Library/Application Support/io.github.liang-zhenxiang.cc-analyzer/archive/"
archived = [p for p in paths if p.startswith(archive_prefix)]
print(f"COUNT {len(paths)}")
print(f"OUTSIDE {len(outside)}")
print(f"ARCHIVED {len(archived)}")
PY
)"
  COUNT="$(printf '%s\n' "$CACHE_REPORT" | grep '^COUNT ' | awk '{print $2}')"
  OUTSIDE="$(printf '%s\n' "$CACHE_REPORT" | grep '^OUTSIDE ' | awk '{print $2}')"

  if [[ "${COUNT:-}" == "31" ]]; then
    ok "缓存条目数 = 31（14 个夹具 + 1 个归档副本 + Round GG 8 份 + Round HH 8 份合成会话；含日历「今天」、3 个脉搏夹具与账单夹具）"
  else
    bad "缓存条目数 = ${COUNT:-解析失败}，期望 31"
    printf '  %s  （13 份夹具 + 归档副本 + 日历今天 + GG 8 份）\n' "$C_YELLOW"
    printf '  %s  %s%s\n' "$C_YELLOW" "$CACHE_REPORT" "$C_RESET"
  fi

  # 归档链路的真机证据：应用必须把「源已被清理、只剩副本」的会话也发现并解析掉，
  # 缓存里因此会出现一条**键为归档副本路径**的条目。
  ARCHIVED="$(printf '%s\n' "$CACHE_REPORT" | grep '^ARCHIVED ' | awk '{print $2}')"
  if [[ "${ARCHIVED:-0}" == "1" ]]; then
    ok "归档副本被当作会话发现并解析（缓存里有一条副本路径的条目）"
  else
    bad "归档副本没有被发现（缓存里副本路径的条目数 = ${ARCHIVED:-解析失败}，期望 1）"
    printf '  %s  %s%s\n' "$C_YELLOW" "$CACHE_REPORT" "$C_RESET"
  fi

  if [[ "${OUTSIDE:-1}" == "0" ]]; then
    ok "全部条目都在隔离家目录内（没有读到使用者的真实会话）"
  else
    bad "有 $OUTSIDE 条缓存指向隔离目录之外 —— 隔离失效，测试碰到了真实数据"
  fi
else
  bad "15 秒内没有生成元数据缓存 —— 会话发现链路没走通"
  printf '  %s  应用输出：%s\n' "$C_YELLOW" "$C_RESET"
  sed -n '1,20p' "$APP_LOG" | sed 's/^/    /'
fi

# ---------------------------------------------------------------------------
# 逐视图取图：每张都走同一份「转 PNG + 非空白」判定（check_capture_pdf）。
# 取不到任何一张都计失败而不是跳过。
#
# 应用在渲染完成后会把**自己的 webview** 渲染成 PDF（`gui_capture` 模块）。
# 这条路走的是 WebKit 自身的渲染，**不经过截屏通道**，所以不需要「屏幕录制」权限。
#
# 早先这里用的是 `screencapture`，它必然失败——实测过，连「进程截自己的窗口」
# 都只能拿到一张尺寸正确但像素全透明的图。详见 .trellis/spec/testing/gui-tests.md。
# ---------------------------------------------------------------------------
mkdir -p "$ARTIFACT_DIR"

capture_one() {
  local label="$1" pdf="$2" shot="$3" title="$4"
  step "$title"
  rm -f "$shot"

  local waited=0
  # 用量页的全量扫描在真机后台窗口可能到 ~20-22s；就绪门本身已等到 35s，
  # 这里必须比它长，否则会把「还在等扫描」误判成「没产出 PDF」。
  for _ in {1..45}; do
    [[ -f "$pdf" ]] && { waited=1; break; }
    sleep 1
  done

  if [[ "$waited" != "1" ]]; then
    bad "${label}：应用没有产出取图 PDF——gui_capture 没跑起来或该视图没截到"
    sed -n '1,30p' "$APP_LOG" | sed 's/^/    /'
  else
    ok "${label}已渲染：$(wc -c < "$pdf" | tr -d ' ') 字节"
    check_capture_pdf "$pdf" "$shot" "$label"
  fi
}

capture_one "${CAPTURE_LABELS[0]}" "${CAPTURE_PDFS[0]}" "${CAPTURE_SHOTS[0]}" \
  "截图：应用真实窗口（默认视图）"

for _i in "${!CAPTURE_TARGETS[@]}"; do
  [[ -n "${CAPTURE_TARGETS[$_i]}" ]] || continue
  _slot=$((_i + 1))
  capture_one "「${CAPTURE_TARGETS[$_i]}」" "${CAPTURE_PDFS[$_slot]}" "${CAPTURE_SHOTS[$_slot]}" \
    "截图：点击「${CAPTURE_TARGETS[$_i]}」后"
done

# ---------------------------------------------------------------------------
step "断言：界面布局不变量（真机几何探针）"
# ---------------------------------------------------------------------------
# 应用侧只收集**原始几何事实**（`CCA_GUI_PROBE` 指向的 JSON，每张图一份），阈值与
# 判定在这里——事实在应用、断言在脚本。判据取几何关系（是否溢出、是否包含、是否
# 可达），与渲染引擎差异无关，绝不断言具体像素坐标或颜色。
#
# 先**逐份**等探针落盘：探针与取图都是异步回调，「PDF 到了」不等于「JSON 也到了」。
# 等不到的，在断言前先打一段归因诊断（路径 / 最后修改时间 / 应用日志里与这份探针相关
# 的行），把「应用没写出来」和「脚本等太短」直接分开——门禁要能一次定位，而不是只说
# 「没有产出」。缺失本身仍由下面的断言记为**失败**，这里只是把现场说清楚。
declare -a PROBE_MISSING=()
for _i in "${!CAPTURE_PROBES[@]}"; do
  if ! wait_for_probe "${CAPTURE_PROBES[$_i]}"; then
    PROBE_MISSING+=("${CAPTURE_LABELS[$_i]}::${CAPTURE_PROBES[$_i]}")
  fi
done
for _entry in "${PROBE_MISSING[@]:-}"; do
  [[ -n "$_entry" ]] || continue
  diagnose_missing_probe "${_entry%%::*}" "${_entry#*::}"
done

declare -a PROBE_ENTRIES=()
for _i in "${!CAPTURE_PROBES[@]}"; do
  PROBE_ENTRIES+=("${CAPTURE_LABELS[$_i]}::${CAPTURE_PROBES[$_i]}")
done

PROBE_STATUS=0
PROBE_REPORT="$(COVERAGE="$COVERAGE" python3 - "${PROBE_ENTRIES[@]}" <<'PY' 2>&1
import json
import os
import pathlib
import re
import sys
from datetime import datetime, timedelta

GAUGE_MAX_WIDTH = 200
# 导出浮层的宽度上限来自设计规格（`min(480px, 100%)`）；真机窗口更窄时它自己
# 会收缩，所以只判「不超过上限且完整落在窗口内」，不判具体像素。
EXPORT_DIALOG_MAX_WIDTH = 480
EXPORT_DIALOG_LABEL = "导出"
# 浮层靠探针里 dialog 事实的 label 分流：导出浮层的可访问名来自
# aria-labelledby（指向标题 id「export-dialog-title」），搜索浮层是 aria-label
# 「全局搜索」。两种都是 [role=dialog][aria-modal]，不分流就会拿搜索浮层
# 去套导出浮层的 480px 上限。
EXPORT_DIALOG_TAG = "export-dialog-title"
SEARCH_DIALOG_LABEL = "全局搜索"
# 归档包口令浮层（Round Q / #152）与它的「取消」步。浮层的可访问名来自 React
# `useId()`（形如 `:r5:`），格式随版本变，所以不按 label 匹配，而是按「这一步
# 只可能有一个浮层」的事实归它。判据：完整落在窗口内 + 两份 password 字段
# （口令 / 再输一次）+「口令无法找回」警告真的渲染出来——浮层是 position:
# fixed，createPDF 不画它，截图上看不到，这几条就是它的全部证据。
BUNDLE_DIALOG_LABEL = "导出归档包…"
BUNDLE_DIALOG_PASSWORD_FIELDS = 2
BUNDLE_DIALOG_WARNING = "口令无法找回"
BUNDLE_CANCEL_LABEL = "取消"
# 数据体检浮层（Issue #457）：入口在设置面板 footer，浮层宽度是
# `min(640px, 100%)`（见 DataHealthDialog.module.css）。它的可访问名来自
# aria-labelledby（指向标题 id「data-health-title」），同样是 position: fixed，
# 不进 PDF——几何探针是它渲染成功的证据。
HEALTH_CLICK_LABEL = "点选=[data-probe='health-check-open']"
HEALTH_DIALOG_TAG = "data-health-title"
HEALTH_DIALOG_MAX_WIDTH = 640
# 按会话的配额归因（Round R / #151）。面板挂在 5 小时窗口卡里，「视图=用量」
# 那一步判定它；`点选=[data-probe='attribution-row']` 那一步判定「点行真的打开
# 了那个会话」——拿点击前记住的标题与会话分析页当前标题逐字比。行高期望值随
# 界面字号走，不写死像素（130% 档也要对账）。
ATTRIBUTION_CLICK_LABEL = "点选=[data-probe='attribution-row']"
ATTRIBUTION_TOP = 5
# 分母口径的完整原文（Issue #354 起不再单独占一行屏幕文字，挂在归因列表的
# `aria-label` / `title` 上）。断言要求这段原文逐字出现在两个可访问通道里：
# 屏幕上看不到它，但屏幕阅读器与鼠标悬停仍必须拿得到——这正是要守住的东西。
ATTRIBUTION_FOOTNOTE = (
    "占比分母 = 本窗口总消耗（与「本窗口消耗」读数同一个数）。"
    "精确占比之和恒为 100%；行内按 0.1% 四舍五入显示，"
    "合计可能与 100% 相差 0.1 到 0.3 个百分点。"
)
# 高对比度档（Round U / #73）：`对比度=高` / `对比度=普通` 两个动作目标。
# 事实来自根元素 `data-contrast`（普通档必须**没有**这个属性，不是留着 "normal"）。
CONTRAST_HIGH_LABEL = "对比度=高"
CONTRAST_NORMAL_LABEL = "对比度=普通"
# 用量页下半屏的三块面板。「滚动=main」那一步（且上一步是用量总览）判定
# 它们滚一次可达；「用量总览」那一步判定它们真的渲染了出来。
USAGE_PANEL_TITLES = [
    "按项目分布",
    "按模型分布",
    "活跃时段（周 × 小时）",
    # Round CC：三块整行新面板也必须滚一次可达。
    "Token 流向",
    "项目卡片",
    "周战报",
    # Round DD：用量页新增的四块面板标题。
    "会话对比",
    "指纹雷达",
    "工作习惯",
    "会话甘特",
]
# 上下文标签页（Round J）。夹具 compact-session.jsonl（挂 /repo/compact-demo）
# 有 2 次压缩（auto + manual），future-widget/quantum-latch 共 3 行未识别——
# 「上下文」那一步据此判曲线命中区个数与覆盖率 chip 的在场。
CONTEXT_TAB_LABEL = "上下文"
CONTEXT_EVENT_COUNT = 2
# 错误档（Round N / N1）。门禁清单里「错误」前先点了「近 7 天」，趋势柱因此
# 是确定值；事件数 = 夹具 error-session 的 7 条（其余在窗夹具都没有错误信号）。
ERROR_TAB_LABEL = "错误"
ERROR_WINDOW_DAYS = 7
ERROR_EVENT_COUNT = 7
# 改动标签页（Round N / N2）。夹具 changed-files-session.jsonl（挂
# /repo/changed-demo）有 3 个文件（A cwd 内含新建/失败/子链、B 仅查看、C 项目外），
# 文件 A 的下钻清单 7 条——「改动」与「点选=」两步据此判文件列表的真列表账目
# 与展开区可达。
CHANGES_TAB_LABEL = "改动"
CHANGES_FILE_COUNT = 3
CHANGES_RECORD_COUNT = 7
# 工具与 Skill 面板（Round N / N3）。Issue #348 起面板标题统一大写 Skill。
# 夹具账（任意区间档 7/30/90 都成立）：
# 窗内工具调用来自 tool-census-session 与 error-session（changed-files 只在
# 30/90 天档入窗，且其 Edit/Read/Write 与前两者重类不重名）——内置工具恒
# 8 类 → 主榜 7 行（Top-6 + 折尾），榜首恒为 Bash（并列 7 次时按名字稳定
# 排序胜出）；skill 恒 3 行、子 agent 恒 1 行、MCP 恒 2 行。
CENSUS_PANEL_TITLE = "工具与 Skill"
CENSUS_RANK_LABEL = "内置工具调用排行"
CENSUS_RANK_ROWS = 7
CENSUS_TOP_ROW = "Bash"
# 消耗日历（Round V / #187）。365 是全链条的几何锚（53 列恒等式：365 天格 +
# 6 pad）；门禁清单里两次同名点选分别判「展开态在场且高度有界」与「收起态
# 离场」——滚动收在容器内部（overflowX=auto）由 calendarFacts.container 出证，
# 文档 / main 无横向溢出由上方通用判定自动覆盖。
CALENDAR_PANEL_TITLE = "消耗日历（近 12 个月）"
CALENDAR_DAY_COUNT = 365
CALENDAR_CLICK_LABEL = "点选=[data-probe='calendar-today'] button"
CALENDAR_SESSIONS_MAX_HEIGHT = 400
# 「一日回望」（Round V2 / #192）：日摘要必须含六项标签逐字；时间线整块高度
# 上界 = 轴（≤20.8，130% 字号）+ gap 4 + 行区内部上限 144 ≈ 169，取 180 留余量。
DAY_SUMMARY_LABELS = ["当日消耗", "会话数", "消息数", "活跃跨度", "最常用模型", "涉及项目"]
DAY_TIMELINE_MAX_HEIGHT = 180
# 「一年洞察」（Round V3 / #199）：图例之下的六句实事。键序是 Issue 契约顺序，
# 门禁逐字对账（DAY_SUMMARY_LABELS 的同款做法）；文本只断稳定词——日期随运行
# 日漂移，环比的值随夹具活动日落进哪个月漂移，current-streak 的三态随「今天
# 有没有会话」变化（门禁夹具今天有会话 → active 态「当前连胜」，但断言留
# 「连胜」宽松档防夹具演进误伤）。
INSIGHT_KEYS = ["longest-streak", "current-streak", "peak-day", "longest-gap", "active-share", "month-compare"]
INSIGHT_TEXT_WORDS = ["最长连胜", "最贵一天", "最长空白", "天有消耗", "本月前", "连胜"]
# 「实时脉搏」（Issue #203 / Round W）。判定挂在**子视图那一步**（「脉搏」）而不是
# 标签页（「实时监控」）：监控标签的子视图档也记在那份**不隔离**的 localStorage 里，
# 上一次运行停在「外部仪表盘」时，点进标签页渲染的是仪表盘——先显式点回脉搏档
# （同「视图=用量」自愈用量页子视图的先例），判定才有意义。
# 三步：脉搏档（脉搏根 + 5 个窗口读数 + 60 根速率柱 + 会话行与字形阶梯 + 上下文曲线）、
# `悬浮`（浮窗细头与拖动声明）、`点选=` 退出浮窗（细头离场、非浮窗页头回来）。
PULSE_LABEL = "脉搏"
PULSE_FLOAT_LABEL = "悬浮"
PULSE_FLOAT_EXIT_LABEL = "点选=[data-probe='pulse-float-exit']"
# 浮窗目标视口（Issue #204）。边框 / 引擎取整允许 2px 误差；退出恢复必须
# 与「脉搏」步记录的基线逐像素相等。
FLOAT_VIEWPORT = (420, 620)
FLOAT_VIEWPORT_ALLOWANCE = 2
# 5 小时窗口的五个读数，键序 = Issue 契约顺序（data-readout）。
PULSE_READOUT_KEYS = ["used", "closes", "avg-rate", "recent-rate", "prediction"]
# 速率曲线恒 60 根柱（每分钟一根）；进行中的那一分钟恒 1 根 partial。
PULSE_RATE_BARS = 60
# 新近度三档的字形高度（design §2.2）。**量 offsetHeight 而不是
# getBoundingClientRect**：live 档的心跳跑 transform: scale()，rect 是缩放后的
# 高度（12 → 约 14.6）且随动画相位变——拿它做等值断言就是在断言动画相位。
PULSE_TICK_HEIGHTS = {"live": 12, "recent": 8, "idle": 4}
# 浮窗是 420 逻辑宽。给一点余量：窗口边框 / 缩放会让 viewport 略大于 420。
PULSE_COMPACT_MAX_WIDTH = 430
# 上下文曲线的断崖数 = **样本窗口内的压缩次数**（一次压缩一条竖线）。夹具的 live
# 档有 3 次自动压缩，而曲线只取尾部 ≤40 个样本、这条会话一共 8 个样本——三次全在
# 窗口内。实测值（2026-10-15 真机门禁，三次运行都是 3）就是这里写的数，不是估的。
PULSE_CONTEXT_CLIFFS = 3
# 「监控台」（Issue #225 / Round Z）：判定挂在**子视图那一步**（「监控台」）。
# 该动作走通用分段按钮扫描显式切档，随后紧跟的「脉搏」负责把子视图状态清理
# 回默认档。事实全在 facts.monitor_console（应用侧只收集，阈值与判定在这里）。
MONITOR_CONSOLE_LABEL = "监控台"
MONITOR_CONSOLE_READOUT_KEYS = ["window", "today", "active-sessions", "today-compactions"]
MONITOR_CONSOLE_HOURS = 24
# 「里程碑」（Issue #214 / Round Y）。判定挂在**子视图那一步**（`视图=里程碑`）
# 而不是标签页：「用量 | 里程碑 | 错误」的分段把选择记进那份**不隔离**的
# localStorage（同 N1 的用量 / 错误两档），上一次运行停在里程碑档时，点「用量总览」
# 只会得到里程碑——所以清单里先 `用量总览` 再显式 `视图=里程碑`（同「视图=用量」
# 的自愈先例），判定才有意义；紧随其后的 `视图=用量` 既是本轮既有的用量档判定、
# 也把子视图重置回用量档，**别让里程碑档的残留漏给后面的步骤**。
MILESTONE_LABEL = "视图=里程碑"
# 累计阶梯的枚数 = MILESTONE_TIER_TABLE 的行数（写死的常量，不随夹具变）。
MILESTONE_TIER_COUNT = 7
# 「会话重放」（Round AA / 设计 §13.2）。判定挂在标签页那一步（「重放」）：
# 真机窗口比 e2e 的 1440×900 略窄，所以只判与窗口宽度无关的不变量——舞台不
# 溢出重放 pane、胶片带高度落在设计值（112px）附近、播放头落在轨道内、竖直
# 方向没有第二条滚动轴。舞台 / 读数 / 走带的高度都按 100% 字号量（清单末尾
# 已把字号恢复成 100%）。
REPLAY_TAB_LABEL = "重放"
REPLAY_SEEK_LABEL = "点选=button[aria-label^='最长停顿']"
REPLAY_SETTINGS_CLOSE_LABEL = "点选=button[aria-label='设置']"
REPLAY_STAGE_HEIGHT_MIN = 148
REPLAY_FILM_HEIGHT_MIN = 100
REPLAY_FILM_HEIGHT_MAX = 130
REPLAY_READS_HEIGHT_MIN = 60
REPLAY_LANE_MIN_WIDTH = 400
# 「第二批十功能」（Round DD）：只判与窗口宽度无关的几何/计数事实。
ROUNDDD_CLICK_LABEL = "点选=[data-probe='usage-progress']"
ROUNDDD_COMPARE_SELECTS = 2
ROUNDDD_RADAR_SIDE = 176
ROUNDDD_HABIT_CELLS = 4
# 会话甘特按设计最多画 12 行。真机 1400 宽实测 13 行；页面在档位/区间切换的
# 过渡帧里偶尔读到 14（旧新两批行短暂共存，稳定后回落）。上限给到 15 只挡
# 「整块没封顶」这类回归，具体行数由单测与 e2e 的 12 行断言守着。
ROUNDDD_GANTT_MAX_ROWS = 15
# 「会话账单」（Round BB / 设计 §13.2 的 G1–G12）。夹具 cost-session.jsonl 的账：
# 3 个模型（Sonnet 4.5 / Opus 4.1 / GPT-5 未定价）、最贵 5 笔、四类小计里含一笔
# $0.005 的缓存读取——假零断言靠它。金额列右沿差与行高都按 100% 字号量。
COST_TAB_LABEL = "账单"
# Round HH（第六批）：三件事条固定三条、tone 顺序 alert/warning/alert；分享卡入口
# 在会话页头（只断言「在场且可用」，不点——真机点它会弹原生保存对话框）。
GG_BRIEFING_COUNT = 3
GG_BRIEFING_TONES = ["alert", "warning", "alert"]
ROUNDHH_SESSION_LABEL = "/repo/hh-alpha"
# Round II（第七批）：会话形状五桶 / 工作日两行 / 多选对照两行起 / 提问画像三指标。
ROUNDII_LAB_LABEL = "视图=实验室"
ROUNDII_USAGE_LABEL = "视图=用量"
ROUNDII_SHAPE_BUCKETS = 5
ROUNDII_WORKDAY_ROWS = 2
ROUNDII_MULTI_ROWS_MIN = 2
ROUNDII_PROFILE_METRICS = 3
COST_CLASS_ROWS = 4
COST_MONEY_RIGHT_TOLERANCE = 1
COST_ROW_HEIGHT_TOLERANCE = 1
COST_UNPRICED_CALLS = 2
COST_TOP_ROWS = 5
COST_TOP_CLICK_LABEL = "点选=[data-probe='cost-top-row'] button"
# Round GG（会话故事线 / 项目季节 / 会话筛选）：三个点选标签各自一条断言。
GG_STORY_LABEL = "点选=[data-probe='story-day']"
GG_CARDS_LABEL = "点选=[data-probe='cards-root']"
GG_QUERY_LABEL = "点选=[data-probe='session-query-toggle']"
ROUNDGG_STORY_MIN_ROWS = 2
ROUNDGG_CARD_MIN = 2
ROUNDGG_SEASON_QUARTERS = 4
ROUNDGG_QUERY_FIELDS_MIN = 4
# 用量页每轮加长：可达性预算从两屏放到三屏（Round GG 故事线 + 项目卡之后）。
USAGE_SCROLL_SCREENS = 3
# 「第三批十功能」（Round EE / 设计 §13.3）：年报 6 卡、火花线 ≥2、时间轴滑块。
ROUND_EE_YEAR_LABEL = "年报"
ROUND_EE_TIMELINE_LABEL = "时间轴"
# Round GG 新增两个项目（gg-alpha / gg-beta），年报 region 从 6 变 7。
ROUND_EE_YEAR_REGIONS = 7
ROUND_EE_MIN_SPARKLINES = 2
ROUND_EE_TIMELINE_MIN_WIDTH = 400
coverage = os.environ.get("COVERAGE") == "1"
seen_gauge = 0
seen_table = 0
seen_rows = 0
seen_billing = 0
seen_usage_panels = 0
seen_census = 0
seen_context = 0
seen_error = 0
seen_changes = 0
seen_calendar = 0
seen_insights = 0
seen_pulse = 0
seen_monitor_console = 0
seen_milestones = 0
seen_replay = 0
seen_roundee_usage = 0
seen_roundee_year = 0
seen_roundee_timeline = 0
seen_roundcc = 0
ROUND_CC_DIGEST_LABELS = ["Tokens", "估算成本", "会话数", "消息数"]
ROUND_CC_CARDS_MAX = 8
seen_cost = 0
seen_rounddd = 0
seen_roundhh = 0
seen_roundgg = 0
seen_roundii = 0
seen_roundii_workday = 0
cost_top_clock = None
seen_float_enter = 0
seen_float_exit = 0
calendar_clicks = 0
pulse_baseline_viewport = None
float_enter_viewport = None


def viewport_size(data):
    viewport = data.get("viewport") or {}
    width, height = viewport.get("width"), viewport.get("height")
    if not isinstance(width, (int, float)) or not isinstance(height, (int, float)):
        return None
    return (round(width), round(height))


def viewport_text(size):
    return "缺失" if size is None else f"{size[0]}×{size[1]}"

# 「滚动=main」的判定要知道滚的是哪个页面：清单是有序的，靠上一步的 label
# 把动作与页面挂上钩（默认清单里它紧跟「用量总览」）。自定义清单把它用在
# 别处时，三块面板的判定不适用，退化为 NOTE。
prev_label = None
# 「点归因行」那一步要比对的标题：归因面板只在用量页存在，点完就跳走了，
# 所以标题必须先在上一步的探针里存下来。
attribution_titles = []

for arg in sys.argv[1:]:
    label, _, path = arg.partition("::")
    probe = pathlib.Path(path)
    if not probe.is_file():
        print(f"BAD|{label}：几何探针没有产出（{probe}）")
        continue
    try:
        data = json.loads(probe.read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001 - 解析失败就是失败
        print(f"BAD|{label}：探针 JSON 解析失败（{exc}）")
        continue

    doc = data.get("document") or {}
    geometry_viewport = viewport_size(data)
    if label == PULSE_LABEL:
        if geometry_viewport is None:
            print(f"BAD|{label}：缺少浮窗前 viewport 基线（探针没有 width/height）")
        elif float_enter_viewport is None:
            # 每轮进入浮窗前都重新取基线；退出步骤结算后清空本轮状态。
            pulse_baseline_viewport = geometry_viewport
            print(
                f"OK|{label}：已记录浮窗前 viewport 基线 "
                f"{viewport_text(pulse_baseline_viewport)}"
            )
    elif label == PULSE_FLOAT_LABEL:
        if geometry_viewport is None:
            print(f"BAD|{label}：浮窗中 viewport 缺失（探针没有 width/height）")
        else:
            float_enter_viewport = geometry_viewport
            seen_float_enter += 1
            expected_width, expected_height = FLOAT_VIEWPORT
            width_ok = abs(float_enter_viewport[0] - expected_width) <= FLOAT_VIEWPORT_ALLOWANCE
            height_ok = abs(float_enter_viewport[1] - expected_height) <= FLOAT_VIEWPORT_ALLOWANCE
            if width_ok and height_ok:
                print(
                    f"OK|{label}：浮窗中 viewport {viewport_text(float_enter_viewport)}"
                    f"（目标 {viewport_text(FLOAT_VIEWPORT)}，允许 ±{FLOAT_VIEWPORT_ALLOWANCE}px）"
                )
            else:
                print(
                    f"BAD|{label}：浮窗中 viewport {viewport_text(float_enter_viewport)}"
                    f" ≠ 目标 {viewport_text(FLOAT_VIEWPORT)}（允许 ±{FLOAT_VIEWPORT_ALLOWANCE}px）"
                )
    elif label == PULSE_FLOAT_EXIT_LABEL:
        if geometry_viewport is None or pulse_baseline_viewport is None or float_enter_viewport is None:
            print(
                f"BAD|{label}：退出浮窗 viewport 对账缺少事实"
                f"（进浮窗前={viewport_text(pulse_baseline_viewport)}，"
                f"浮窗中={viewport_text(float_enter_viewport)}，"
                f"退出后={viewport_text(geometry_viewport)}）"
            )
        elif geometry_viewport != pulse_baseline_viewport:
            seen_float_exit += 1
            print(
                f"BAD|{label}：退出浮窗后 viewport {viewport_text(geometry_viewport)}"
                f" ≠ 进浮窗前 {viewport_text(pulse_baseline_viewport)}"
                f"（进浮窗前={viewport_text(pulse_baseline_viewport)}，"
                f"浮窗中={viewport_text(float_enter_viewport)}，"
                f"退出后={viewport_text(geometry_viewport)}）"
            )
        else:
            seen_float_exit += 1
            print(
                f"OK|{label}：退出浮窗后 viewport 与进浮窗前逐像素相等"
                f"（进浮窗前={viewport_text(pulse_baseline_viewport)}，"
                f"浮窗中={viewport_text(float_enter_viewport)}，"
                f"退出后={viewport_text(geometry_viewport)}）"
            )
        # 一轮结束，避免自定义清单里的下一轮误用上一轮基线。
        pulse_baseline_viewport = None
        float_enter_viewport = None

    sw, cw = doc.get("scrollWidth"), doc.get("clientWidth")
    if isinstance(sw, int) and isinstance(cw, int):
        if sw <= cw + 1:
            print(f"OK|{label}：文档无横向溢出（scrollWidth {sw} ≤ clientWidth {cw}）")
        else:
            print(f"BAD|{label}：文档横向溢出（scrollWidth {sw} > clientWidth {cw}）")
    else:
        print(f"NOTE|{label}：探针缺少文档宽度，跳过横向溢出判定")

    main = data.get("main")
    if isinstance(main, dict) and isinstance(main.get("scrollWidth"), int) \
            and isinstance(main.get("clientWidth"), int):
        msw, mcw = main["scrollWidth"], main["clientWidth"]
        if msw <= mcw + 1:
            print(f"OK|{label}：主内容区无横向溢出（main scrollWidth {msw} ≤ clientWidth {mcw}）")
        else:
            print(f"BAD|{label}：主内容区横向溢出（main scrollWidth {msw} > clientWidth {mcw}，overflowX={main.get('overflowX')}）")

    # 终端转义序列被当文本渲染 = 用户看到乱码（ANSI 保真的真机判据）。
    escaped = data.get("escaped_text")
    if isinstance(escaped, int):
        if escaped == 0:
            print(f"OK|{label}：渲染出来的文字里没有终端转义字节")
        else:
            print(f"BAD|{label}：界面上出现了 {escaped} 个 ESC 控制字节——终端转义没被解析，用户看到的是乱码")
    else:
        print(f"NOTE|{label}：探针缺少 escaped_text，跳过终端转义判定")

    # 托盘是否真的建起来了：这条事实由应用侧（Rust）在写探针前注入，不靠人眼看
    # 截图里有没有图标。缺失或为假都算失败——常驻读数是本版的核心改动之一。
    tray_created = data.get("tray_created")
    if tray_created is True:
        print(f"OK|{label}：应用创建了托盘图标（tray_created=true）")
    else:
        print(f"BAD|{label}：应用没创建托盘（tray_created={tray_created!r}）——常驻读数没生效")

    for el in data.get("elements") or []:
        if el.get("name") != "gauge":
            continue
        seen_gauge += 1
        rect = el.get("rect") or {}
        card = el.get("card") or {}
        width, height = rect.get("width"), rect.get("height")
        if not isinstance(width, (int, float)) or not isinstance(height, (int, float)):
            print(f"BAD|{label}：表盘矩形缺失")
            continue
        inside = True
        if isinstance(card.get("width"), (int, float)) and isinstance(card.get("height"), (int, float)):
            inside = (
                rect.get("x", 0) >= card.get("x", 0) - 1
                and rect.get("y", 0) >= card.get("y", 0) - 1
                and rect.get("x", 0) + width <= card.get("x", 0) + card["width"] + 1
                and rect.get("y", 0) + height <= card.get("y", 0) + card["height"] + 1
            )
        if width <= GAUGE_MAX_WIDTH and inside:
            print(f"OK|{label}：表盘有界且含于卡片（{width:.0f}×{height:.0f}px ≤ {GAUGE_MAX_WIDTH}px，卡片内）")
        else:
            print(f"BAD|{label}：表盘失界（宽度 {width:.0f}px，阈值 {GAUGE_MAX_WIDTH}px，含于卡片={inside}）")

    # Round CC：用量页新面板的事实（只判「在不在、形状对不对」，具体数值由
    # e2e 用 roundCCScenario 对账）。真机 HOME 是隔离夹具，图钉 / 大屏 / 命令
    # 面板的默认态都是「没开」，正好验证默认不打扰。
    rc = data.get("roundcc") or {}
    if label == "视图=用量" and rc.get("present") is True:
        problems = []
        digest_rows = rc.get("digest_rows") or []
        labels = [row.get("label") for row in digest_rows if isinstance(row, dict)]
        if labels != ROUND_CC_DIGEST_LABELS:
            problems.append(f"周战报四行标签 {labels!r}，期望 {ROUND_CC_DIGEST_LABELS!r}")
        for row in digest_rows:
            if not isinstance(row, dict) or not row.get("now") or not row.get("prev"):
                problems.append(f"周战报读数缺失：{row!r}")
                continue
            delta_text = row.get("delta") or ""
            delta_aria = row.get("delta_aria") or ""
            if (
                not delta_text.isdigit()
                and delta_text not in ("0%", "—")
                and not re.search(r"^(▲|▼) \+?\d+%$", delta_text)
                and not re.search(r"^较上周(增加|减少) \d+%$", delta_aria)
            ):
                problems.append(f"周战报环比形状不对：{delta_text!r} / {delta_aria!r}")
        flow = rc.get("flow") or {}
        if not flow.get("present"):
            problems.append("Token 流向面板没有 data-probe='flow-root'")
        else:
            if not isinstance(flow.get("nodes"), int) or flow["nodes"] < 4:
                problems.append(f"流向图节点 {flow.get('nodes')!r}，期望 ≥ 4")
            if not isinstance(flow.get("links"), int) or flow["links"] < 4:
                problems.append(f"流向图边 {flow.get('links')!r}，期望 ≥ 4")
            if not str(flow.get("aria") or "").startswith("Token 从"):
                problems.append(f"流向图 aria-label {flow.get('aria')!r}")
        # 擂台是「对比」态的替换面板，默认不渲染；真机清单没有点「对比」的
        # 动作，所以这里只核「若在场则柱数合理」，交互本身由 e2e F2 覆盖。
        arena = rc.get("arena")
        if isinstance(arena, dict) and (not isinstance(arena.get("bars"), int) or arena["bars"] < 2):
            problems.append(f"擂台柱 {arena.get('bars')!r}，期望 ≥ 2")
        cards = rc.get("cards") or {}
        if not cards.get("present"):
            problems.append("项目卡片没有 data-probe='cards-root'")
        else:
            count = cards.get("count")
            if not isinstance(count, int) or not (1 <= count <= ROUND_CC_CARDS_MAX):
                problems.append(f"项目卡片 {count!r} 张，期望 1–{ROUND_CC_CARDS_MAX}")
            for label_text in cards.get("labels") or []:
                if "个会话" not in label_text or "最近活跃" not in label_text:
                    problems.append(f"项目卡片可访问名形状不对：{label_text!r}")
        clock = rc.get("clock")
        if isinstance(clock, dict):
            sectors = clock.get("sectors")
            if not isinstance(sectors, int) or not (1 <= sectors <= 24):
                problems.append(f"时钟扇区 {sectors!r}，期望 1–24")
        clusters = rc.get("clusters")
        if isinstance(clusters, dict) and not isinstance(clusters.get("count"), int):
            problems.append(f"错误聚类行数缺失：{clusters!r}")
        pins = rc.get("pins") or {}
        if pins.get("pinned") != 0 or pins.get("group") is not False:
            problems.append(f"新 HOME 不该有图钉：{pins!r}")
        if rc.get("kiosk") is not None:
            problems.append(f"新 HOME 不该开大屏：data-kiosk={rc.get('kiosk')!r}")
        if (rc.get("palette") or {}).get("present"):
            problems.append("命令面板默认不该打开")
        if problems:
            for problem in problems:
                print(f"BAD|{label}：{problem}")
        else:
            seen_roundcc += 1
            print(
                f"OK|{label}：周战报 4 行（{labels[0]} 本周 {digest_rows[0].get('now')}），"
                f"流向图 {flow.get('nodes')} 节点/{flow.get('links')} 边，"
                f"项目卡片 {cards.get('count')} 张，"
                f"图钉 {pins.get('pinned')} / 大屏 {rc.get('kiosk')}"
            )

    for tbl in data.get("tables") or []:
        seen_table += 1
        container = tbl.get("container") or {}
        ccw, csw = container.get("clientWidth"), container.get("scrollWidth")
        overflow_x = container.get("overflowX")
        right = container.get("right")
        last = tbl.get("lastColumnRight")
        if not isinstance(ccw, int) or not isinstance(csw, int):
            print(f"BAD|{label}：记录表容器几何缺失")
            continue
        reachable = (
            isinstance(last, (int, float))
            and isinstance(right, (int, float))
            and last <= right + 1
        )
        scrollable = overflow_x in ("auto", "scroll") and csw > ccw + 1
        if reachable:
            print(f"OK|{label}：记录表末列未越界（末列右边界 {last:.0f} ≤ 容器右边界 {right:.0f}）")
        elif scrollable and tbl.get("hasScrollHint"):
            print(f"OK|{label}：记录表末列可横向滚达（scrollWidth {csw} > clientWidth {ccw}，有滚动提示）")
        else:
            print(f"BAD|{label}：记录表末列被裁切（末列右边界 {last}，容器右边界 {right}，overflowX={overflow_x}，可滚动={scrollable}，提示={tbl.get('hasScrollHint')}）")

    export_seen = 0
    search_seen = 0
    bundle_seen = 0
    health_seen = 0
    stray_dialog_seen = 0
    viewport = data.get("viewport") or {}
    for el in data.get("elements") or []:
        if el.get("name") != "dialog":
            continue
        dialog_label = el.get("label") or ""
        rect = el.get("rect") or {}
        width, height = rect.get("width"), rect.get("height")
        if not isinstance(width, (int, float)) or not isinstance(height, (int, float)):
            print(f"BAD|{label}：浮层（{dialog_label or '未命名'}）矩形缺失")
            continue
        inside = (
            isinstance(viewport.get("width"), (int, float))
            and isinstance(viewport.get("height"), (int, float))
            and rect.get("x", 0) >= -1
            and rect.get("y", 0) >= -1
            and rect.get("x", 0) + width <= viewport["width"] + 1
            and rect.get("y", 0) + height <= viewport["height"] + 1
        )
        if dialog_label == EXPORT_DIALOG_TAG:
            export_seen += 1
            if width <= EXPORT_DIALOG_MAX_WIDTH + 1 and inside:
                print(f"OK|{label}：导出浮层有界且完整在窗口内（{width:.0f}×{height:.0f}px ≤ {EXPORT_DIALOG_MAX_WIDTH}px）")
            else:
                print(f"BAD|{label}：导出浮层失界（宽 {width:.0f}px，上限 {EXPORT_DIALOG_MAX_WIDTH}px，在窗口内={inside}）")
        elif dialog_label == SEARCH_DIALOG_LABEL:
            search_seen += 1
            if inside:
                print(f"OK|{label}：搜索浮层完整在窗口内（{width:.0f}×{height:.0f}px）")
            else:
                print(f"BAD|{label}：搜索浮层超出窗口（{width:.0f}×{height:.0f}px，在窗口内={inside}）")
        elif label == BUNDLE_DIALOG_LABEL:
            bundle_seen += 1
            fields = el.get("passwordFields")
            text = el.get("text") or ""
            problems = []
            if not inside:
                problems.append("浮层超出窗口")
            if fields != BUNDLE_DIALOG_PASSWORD_FIELDS:
                problems.append(
                    f"password 字段 {fields!r} 个 ≠ {BUNDLE_DIALOG_PASSWORD_FIELDS} 个（口令 / 再输一次）"
                )
            if BUNDLE_DIALOG_WARNING not in text:
                problems.append("缺少「口令无法找回」警告")
            if problems:
                print(f"BAD|{label}：归档包口令浮层——{'；'.join(problems)}")
            else:
                print(
                    f"OK|{label}：归档包口令浮层完整在窗口内（{width:.0f}×{height:.0f}px），"
                    "两份口令输入与「口令无法找回」警告都在"
                )
        elif dialog_label == HEALTH_DIALOG_TAG:
            health_seen += 1
            if width <= HEALTH_DIALOG_MAX_WIDTH + 1 and inside:
                print(f"OK|{label}：数据体检浮层有界且完整在窗口内（{width:.0f}×{height:.0f}px ≤ {HEALTH_DIALOG_MAX_WIDTH}px）")
            else:
                print(f"BAD|{label}：数据体检浮层失界（宽 {width:.0f}px，上限 {HEALTH_DIALOG_MAX_WIDTH}px，在窗口内={inside}）")
        else:
            stray_dialog_seen += 1
            print(f"NOTE|{label}：出现未识别的浮层（label={dialog_label}），只记录几何")

    # 目标就是「导出」/「全局搜索」时，浮层出现是这一步的全部意义——没出现比
    # 尺寸错了更严重。「全局搜索」在默认清单里连点两次（开与关）：第二次点击
    # 时浮层应当已经关上（上一步还是「全局搜索」），不算缺失。
    if label == EXPORT_DIALOG_LABEL and export_seen == 0:
        print(f"BAD|{label}：探针里没有导出浮层——点击没有打开它，或面板整个没渲染出来")
    if label == SEARCH_DIALOG_LABEL and search_seen == 0 and prev_label != SEARCH_DIALOG_LABEL:
        print(f"BAD|{label}：探针里没有搜索浮层——顶栏按钮没有打开它，或浮层整个没渲染出来")
    # 点「导出归档包…」的这一步：浮层没出现，说明设置面板里那两个入口没渲染出来，
    # 或点击没接上（那正是本功能的真机证据）。
    if label == BUNDLE_DIALOG_LABEL and bundle_seen == 0:
        print(f"BAD|{label}：探针里没有归档包口令浮层——设置面板的入口没渲染出来，或点击没打开它")
    # 点「数据体检」的这一步：浮层没出现说明入口没渲染或点击没接上。
    if label == HEALTH_CLICK_LABEL and health_seen == 0:
        print(f"BAD|{label}：探针里没有数据体检浮层——设置面板的入口没渲染出来，或点击没打开它")
    # 下一步「取消」必须把它关掉：关不掉的话浮层的遮罩会盖住后面所有视图。
    if label == BUNDLE_CANCEL_LABEL and stray_dialog_seen > 0:
        print(f"BAD|{label}：点「取消」后仍有浮层在场——口令浮层没关掉")
    # 浮层是 `position: fixed`，而 `WKWebView.createPDF` **不会把它画进 PDF**：
    # 实测「导出」这一步的 PDF 只比前一张多 117 字节（480×424 的浮层若入图不可能
    # 只差这么点），设置面板同样不入图。所以这张截图的证据价值是「它背后的视图」，
    # 浮层本身由上面的几何不变量与端到端断言负责——别对着截图找浮层。
    if export_seen > 0 or search_seen > 0:
        print(f"NOTE|{label}：浮层是 position: fixed，createPDF 不渲染它——这张截图看的是背后的视图，浮层证据是上面的几何不变量")

    # 限额区（5 小时卡 + 周用量层）：两层限额的读数都要在卡内，卡要在内容区里。
    # 「含于内容区」横向对着 main 的视口矩形判；纵向不判视口位置（卡片可以滚到
    # 视口外），判的是它含于 main 的滚动内容（docTop 落在 [0, scrollHeight]）。
    for el in data.get("elements") or []:
        if el.get("name") != "billing":
            continue
        seen_billing += 1
        card = el.get("card") or {}
        if not isinstance(card.get("width"), (int, float)) or not isinstance(card.get("height"), (int, float)):
            print(f"BAD|{label}：计费窗口卡矩形缺失")
            continue
        problems = []

        def billing_contains(inner, what):
            if not isinstance(inner, dict) or not isinstance(inner.get("width"), (int, float)) or not isinstance(inner.get("height"), (int, float)):
                problems.append(f"{what}矩形缺失")
                return
            if not (
                inner.get("x", 0) >= card.get("x", 0) - 1
                and inner.get("y", 0) >= card.get("y", 0) - 1
                and inner.get("x", 0) + inner["width"] <= card.get("x", 0) + card["width"] + 1
                and inner.get("y", 0) + inner["height"] <= card.get("y", 0) + card["height"] + 1
            ):
                problems.append(f"{what}不完全在卡片内")

        billing_contains(el.get("weekly"), "周用量层")
        # 官方读数行（Issue #432 第二步）：脚本启动前已用 CLI 写入快照，
        # 因此卡内必须有这一行，且读到的是快照里的真实百分比。文字与矩形
        # 一起判：只有矩形可能是空壳，只有文字无法证明它没溢出卡片。
        official = el.get("official") or {}
        official_text = official.get("text") or ""
        billing_contains(official.get("rect"), "官方读数行")
        if "官方读数" not in official_text or "5h 42%" not in official_text:
            problems.append(f"官方读数行文本不符（读到 {official_text!r}）")
        for value_index, value in enumerate(el.get("values") or []):
            billing_contains(value, f"限额读数#{value_index + 1}")
        main_rect = data.get("mainRect") or {}
        if isinstance(main_rect.get("x"), (int, float)) and isinstance(main_rect.get("width"), (int, float)):
            if not (
                card.get("x", 0) >= main_rect["x"] - 1
                and card.get("x", 0) + card.get("width", 0) <= main_rect["x"] + main_rect["width"] + 1
            ):
                problems.append("卡片横向超出内容区")
        main_info = data.get("main") or {}
        scroll_top, scroll_height = main_info.get("scrollTop"), main_info.get("scrollHeight")
        if isinstance(scroll_top, int) and isinstance(scroll_height, int):
            card_doc_top = card.get("y", 0) + scroll_top
            if card_doc_top < -1 or card_doc_top + card.get("height", 0) > scroll_height + 1:
                problems.append(f"卡片纵向超出内容区（docTop {card_doc_top:.0f}，高 {card.get('height', 0):.0f}，scrollHeight {scroll_height}）")
        if problems:
            for problem in problems:
                print(f"BAD|{label}：两层限额几何破坏——{problem}")
        else:
            values_count = len(el.get("values") or [])
            print(f"OK|{label}：两层限额与官方读数都在卡片内、卡片含于内容区（周用量层 + {values_count} 个读数；官方读数「{official_text}」）")

    # 用量页的面板标题：在「视图=用量」步骤判定「三块面板真的渲染了出来」——
    # 不能挂在「用量总览」标签页本身：N1 的「用量|错误」分段把选择记进真实
    # WebKit 的 localStorage，上一次运行停在错误档时，点进标签页渲染的是错误
    # 档（表盘与三块面板都不在），显式重置（视图=用量）之后的判定才有意义。
    # 滚动一步（且上一步是用量总览或视图=用量）判定「滚一次就能到达」——面板
    # 被懒加载吞掉、或页面重新长过一屏都会在这里红。docTop 是标题在滚动内容
    # 里的位置。
    panels = data.get("panels") or []
    if label == "视图=用量":
        titles = {p.get("title") for p in panels}
        missing = [t for t in USAGE_PANEL_TITLES if t not in titles]
        if missing:
            print(f"BAD|{label}：用量面板没有渲染出来（缺：{'，'.join(missing)}）")
        else:
            seen_usage_panels += 1
            print(f"OK|{label}：三块用量面板都在文档里（标题齐全）")
        # 消耗日历（Round V / #187）同档在场：面板标题 + 365 天格 + 今天格唯一 +
        # 滚动容器是 overflow-x:auto（滚动收在日历内部，文档 / main 的无溢出
        # 判定已由上方通用段覆盖）。
        calendar = data.get("calendar") or {}
        cal_problems = []
        if CALENDAR_PANEL_TITLE not in titles:
            cal_problems.append("面板标题不在文档里")
        if calendar.get("view") is not True:
            cal_problems.append("探针锚点缺失（data-usage-calendar）")
        else:
            if calendar.get("dayCount") != CALENDAR_DAY_COUNT:
                cal_problems.append(
                    f"天格 {calendar.get('dayCount')!r} 个，期望 {CALENDAR_DAY_COUNT}（53 列恒等式）"
                )
            if calendar.get("todayCount") != 1:
                cal_problems.append(f"今天格 {calendar.get('todayCount')!r} 个，期望恰 1")
            container = calendar.get("container") or {}
            if container.get("overflowX") != "auto":
                cal_problems.append(f"滚动容器 overflowX={container.get('overflowX')!r}，期望 auto")
        if cal_problems:
            for problem in cal_problems:
                print(f"BAD|{label}：消耗日历——{problem}")
        else:
            seen_calendar += 1
            print(f"OK|{label}：消耗日历在场（{CALENDAR_DAY_COUNT} 天格，今天格唯一，滚动收在容器内）")
        # 一年洞察（Round V3 / #199）同档在场：容器 + 六键逐字 + 稳定词。门禁
        # 夹具今天有会话 → 必须六句全渲染（全 0 年的空态是 count=0，在这里就是
        # 失败——洞察没接上 calendar）。
        insights = calendar.get("insights")
        ins_problems = []
        if not isinstance(insights, dict) or insights.get("present") is not True:
            ins_problems.append("洞察区没有渲染（data-probe='calendar-insights' 不在）")
        else:
            if insights.get("count") != len(INSIGHT_KEYS):
                ins_problems.append(
                    f"洞察句 {insights.get('count')!r} 句，期望 {len(INSIGHT_KEYS)}（夹具今天有会话，六句必须全渲染）"
                )
            if insights.get("keys") != INSIGHT_KEYS:
                ins_problems.append(f"洞察键序 {insights.get('keys')!r}，期望 {INSIGHT_KEYS}")
            ins_text = insights.get("text") or ""
            missing_words = [word for word in INSIGHT_TEXT_WORDS if word not in ins_text]
            if missing_words:
                ins_problems.append(
                    "洞察文本缺稳定词：" + "，".join(missing_words) + f"（text={ins_text!r}）"
                )
        if ins_problems:
            for problem in ins_problems:
                print(f"BAD|{label}：一年洞察——{problem}")
        else:
            seen_insights += 1
            print(f"OK|{label}：一年洞察在场（六键逐字，{len(INSIGHT_TEXT_WORDS)} 个稳定词齐全）")
        # 工具与 Skill 面板（N3）同档在场：面板标题 + 体首行双读数（夹具保证
        # 窗内必有工具调用，全空态在这里就是失败——面板没接上聚合）。
        census = data.get("toolCensus") or {}
        census_total = census.get("total") or ""
        if census.get("view") is not True or CENSUS_PANEL_TITLE not in titles:
            print(f"BAD|{label}：工具与 Skill 面板没有渲染出来（探针锚点或面板标题缺失）")
        elif not (census_total.startswith("共 ") and " 主链 " in census_total and "子 agent 占 " in census_total):
            print(f"BAD|{label}：工具与 Skill 的体首行双读数缺失或形状不对（{census_total!r}）")
        else:
            seen_census += 1
            print(f"OK|{label}：工具与 Skill 面板在场，体首行双读数齐全（{census_total}）")
    elif label.startswith("滚动=") and prev_label in ("用量总览", "视图=用量"):
        problems = []
        main_info = data.get("main") or {}
        scroll_top, client_height = main_info.get("scrollTop"), main_info.get("clientHeight")
        for title in USAGE_PANEL_TITLES:
            hit = next((p for p in panels if p.get("title") == title), None)
            if hit is None:
                problems.append(f"面板「{title}」不在文档里")
                continue
            doc_top = hit.get("docTop")
            # 不变量是「可达」（docTop ≤ scrollTop + N×clientHeight），不是
            # 「滚到底后恰在视口内」——用量页每轮都在变长（Round DD 十功能、
            # Round GG 故事线/项目卡），一次滚到底可能差两屏，所以预算放到
            # 三屏；顶部越界 = 途中已见过，真正要防的是「还在折叠线下方、
            # 永远到不了」。
            if isinstance(scroll_top, int) and isinstance(client_height, int) and isinstance(doc_top, (int, float)) and doc_top > scroll_top + client_height * USAGE_SCROLL_SCREENS + 1:
                problems.append(f"「{title}」滚三次到不了（docTop {doc_top:.0f} > scrollTop {scroll_top} + clientHeight {client_height}）")
        # 工具与 Skill（N3）滚一次可达 + 主榜清单是真列表（行高测 li，账目与
        # <ul> 自己的 scrollHeight 对——被丢清单的判法）。此处不判「滚到底后
        # 在视口内」：面板常高约 300px，若上方内容把它顶出最终视口，那是页面
        # 变长的自然结果，可达性（docTop）才是这里的不变量。
        census = data.get("toolCensus") or {}
        census_hit = next((p for p in panels if p.get("title") == CENSUS_PANEL_TITLE), None)
        if census_hit is None or census.get("view") is not True:
            problems.append(f"面板「{CENSUS_PANEL_TITLE}」不在文档里（探针锚点缺失）")
        else:
            doc_top = census_hit.get("docTop")
            if isinstance(scroll_top, int) and isinstance(client_height, int) and isinstance(doc_top, (int, float)) and doc_top > scroll_top + client_height * USAGE_SCROLL_SCREENS + 1:
                problems.append(f"「{CENSUS_PANEL_TITLE}」滚三次到不了（docTop {doc_top:.0f} > scrollTop {scroll_top} + clientHeight {client_height}）")
            rank = next((l for l in census.get("lists") or [] if l.get("label") == CENSUS_RANK_LABEL), None)
            if rank is None:
                problems.append("主榜清单没有产出滚动几何（data-tool-census-list）")
            else:
                rows, row_h = rank.get("rows"), rank.get("firstRowHeight")
                scroll_h = rank.get("listScrollHeight")
                if rows != CENSUS_RANK_ROWS:
                    problems.append(f"主榜 {rows!r} 行，期望 {CENSUS_RANK_ROWS}（Top-6 + 折尾，夹具账）")
                if not isinstance(row_h, (int, float)) or row_h <= 0 or not isinstance(scroll_h, int):
                    problems.append(f"主榜行高/总高缺失（firstRowHeight={row_h!r}，scrollHeight={scroll_h!r}）")
                elif abs(scroll_h - rows * row_h) > 4:
                    problems.append(f"主榜总高 {scroll_h}px ≠ {rows} 行 × {row_h:.1f}px——声称的行数没有对应的内容高度")
        if problems:
            for problem in problems:
                print(f"BAD|{label}：{problem}")
        else:
            seen_usage_panels += 1
            if census_hit is not None:
                seen_census += 1
            print(f"OK|{label}：滚一次到底后三块面板与工具普查主榜全部可达（scrollTop {scroll_top} / scrollHeight {main_info.get('scrollHeight')}）")
    elif label.startswith("滚动="):
        print(f"NOTE|{label}：上一步不在用量页（是 {prev_label}），跳过三块面板的可达性判定")

    # 界面字号：动作目标（`字号=<档位>`）必须真的把根元素变量切过去。
    font_scale_raw = data.get("font_scale")
    font_scale = None
    if isinstance(font_scale_raw, str):
        try:
            font_scale = float(font_scale_raw)
        except ValueError:
            font_scale = None
    if label.startswith("字号="):
        expected = label.split("=", 1)[1]
        want = {"90%": "0.9", "100%": "1", "110%": "1.1", "120%": "1.2", "130%": "1.3"}.get(expected)
        if want is not None and font_scale_raw == want:
            print(f"OK|{label}：界面字号已切到 {expected}（根元素 --font-scale={font_scale_raw}）")
        else:
            print(f"BAD|{label}：字号没切过去（根元素 --font-scale={font_scale_raw!r}，期望 {want!r}）")

    # 高对比度档（Round U / #73）：动作目标必须真的把根元素属性切过去——高对比度
    # 写 `data-contrast="high"`，切回普通必须把属性**删掉**（留着 "normal" 会让
    # `[data-contrast]` 类选择器误命中，也会让「当前是不是高对比度」多出一种表示法）。
    if label.startswith("对比度="):
        contrast_raw = data.get("contrast")
        expected = label.split("=", 1)[1].strip()
        if expected == "高":
            if contrast_raw == "high":
                print(f"OK|{label}：界面对比度已切到高对比度（根元素 data-contrast={contrast_raw!r}）")
            else:
                print(f"BAD|{label}：高对比度没生效（根元素 data-contrast={contrast_raw!r}，期望 'high'）")
        elif expected == "普通":
            if contrast_raw in (None, ""):
                print(f"OK|{label}：界面对比度已切回普通（根元素没有 data-contrast）")
            else:
                print(f"BAD|{label}：切回普通后根元素仍留着 data-contrast={contrast_raw!r}")
        else:
            print(f"NOTE|{label}：未知对比度档位「{expected}」，只记录事实（data-contrast={contrast_raw!r}）")

    # 上下文标签页（Round J）：曲线 SVG 存在且 viewBox 有界、压缩命中区数量与
    # 夹具的压缩次数一致、M>0 的会话上覆盖率 chip 真的在场。
    if label == CONTEXT_TAB_LABEL:
        ctx = data.get("context") or {}
        chart = ctx.get("chart")
        if not isinstance(chart, dict):
            print(f"BAD|{label}：上下文视图没有产出曲线 SVG——标签页没切过去，或整块没渲染")
        else:
            problems = []
            try:
                vb = [float(part) for part in (chart.get("viewBox") or "").split()]
            except (TypeError, ValueError):
                vb = []
            if len(vb) != 4 or not (0 < vb[2] <= 4096 and 0 < vb[3] <= 4096):
                problems.append(f"viewBox 失界（{chart.get('viewBox')!r}，期望 4 个数且宽高在 (0, 4096]）")
            hits = chart.get("eventHits")
            if hits != CONTEXT_EVENT_COUNT:
                problems.append(f"压缩命中区 {hits!r} 个，期望 {CONTEXT_EVENT_COUNT}（夹具 compact-session 的压缩次数）")
            if problems:
                for problem in problems:
                    print(f"BAD|{label}：上下文曲线——{problem}")
            else:
                seen_context += 1
                print(f"OK|{label}：曲线 SVG 有界（viewBox {chart.get('viewBox')}），命中区 {hits} 个 = 夹具压缩次数")
        chip = ctx.get("coverageChip")
        if not isinstance(chip, dict) or "行未识别" not in (chip.get("text") or ""):
            print(f"BAD|{label}：解析覆盖率 chip 缺失或文本不含「行未识别」——夹具会话有 3 行未识别，M>0 时 chip 必须在场")
        else:
            print(f"OK|{label}：覆盖率 chip 在场（「{chip['text']}」）")

    # 错误档（Round N / N1）：趋势 SVG 有界且柱数 = 区间天数（零填充天也有
    # 短桩）、事件列表是真列表（行高 × 声明行数对总高的账，同被丢清单的判法）。
    # 几何事实由应用的探针收集（facts.error），阈值与判定只在这里。
    if label == ERROR_TAB_LABEL:
        err = data.get("error") or {}
        if err.get("view") is not True:
            print(f"BAD|{label}：错误档没有产出锚点（data-error-view）——分段没切过去，或整块没渲染")
        else:
            problems = []
            trend = err.get("trend")
            if not isinstance(trend, dict):
                problems.append("趋势 SVG 缺失（data-error-trend）")
            else:
                try:
                    vb = [float(part) for part in (trend.get("viewBox") or "").split()]
                except (TypeError, ValueError):
                    vb = []
                if len(vb) != 4 or not (0 < vb[2] <= 4096 and 0 < vb[3] <= 4096):
                    problems.append(f"趋势 viewBox 失界（{trend.get('viewBox')!r}）")
                bars = trend.get("bars")
                if bars != ERROR_WINDOW_DAYS:
                    problems.append(f"趋势柱 {bars!r} 根，期望 {ERROR_WINDOW_DAYS}（清单先点了「近 7 天」，零填充天也有短桩）")
            events = err.get("events")
            if not isinstance(events, dict) or not isinstance(events.get("declaredCount"), int):
                problems.append("事件列表没有产出滚动几何（data-error-events）或行数读不出")
            else:
                declared = events["declaredCount"]
                row_h = events.get("firstRowHeight")
                scroll_h = events.get("listScrollHeight")
                pads = [p for p in (events.get("padHeights") or []) if isinstance(p, (int, float))]
                visible = events.get("visibleRows")
                if declared != ERROR_EVENT_COUNT:
                    problems.append(f"事件声明 {declared!r} 条，期望 {ERROR_EVENT_COUNT}（夹具 error-session 的错误数）")
                if not isinstance(row_h, (int, float)) or row_h <= 0 or not isinstance(scroll_h, int):
                    problems.append(f"行高/总高缺失（firstRowHeight={row_h!r}，scrollHeight={scroll_h!r}）")
                elif abs(scroll_h - declared * row_h) > 4:
                    problems.append(f"事件列表总高 {scroll_h}px ≠ {declared} 行 × {row_h}px——声称的行数没有对应的内容高度")
                if pads:
                    if not isinstance(visible, int):
                        problems.append("窗口化生效但可见行数缺失")
                    elif abs(scroll_h - (sum(pads) + visible * row_h)) > 4:
                        problems.append(f"垫片 {sum(pads)}px + 可见 {visible} 行 × {row_h}px ≠ 总高 {scroll_h}px——垫片没按行数算")
                elif visible != declared:
                    problems.append(f"无垫片时可见行 {visible!r} ≠ 声明 {declared}——列表没铺全，或行数算错")
            if problems:
                for problem in problems:
                    print(f"BAD|{label}：错误档——{problem}")
            else:
                seen_error += 1
                print(f"OK|{label}：趋势 SVG 有界且 {ERROR_WINDOW_DAYS} 根柱，事件列表是真列表（{events['declaredCount']} 行 × {events['firstRowHeight']:.1f}px ≈ 总高 {events['listScrollHeight']}px）")

    # 错误档滚到底：事件面板要滚一次可达（docTop 对 main 滚动几何判，同用量
    # 页三块面板的判法）。
    if label.startswith("滚动=") and prev_label == ERROR_TAB_LABEL:
        err = data.get("error") or {}
        if err.get("view") is not True:
            print(f"BAD|{label}：上一步是错误档，这一步却不见了 data-error-view——切档状态丢了")
        else:
            problems = []
            main_info = data.get("main") or {}
            scroll_top, client_height = main_info.get("scrollTop"), main_info.get("clientHeight")
            hit = next((p for p in (data.get("panels") or []) if p.get("title") == "错误事件"), None)
            if hit is None:
                problems.append("面板「错误事件」不在文档里")
            elif isinstance(scroll_top, int) and isinstance(client_height, int) and isinstance(hit.get("docTop"), (int, float)) and hit["docTop"] > scroll_top + client_height + 1:
                problems.append(f"「错误事件」滚一次到不了（docTop {hit['docTop']:.0f} > scrollTop {scroll_top} + clientHeight {client_height}）")
            if not isinstance(err.get("events"), dict):
                problems.append("事件列表的滚动几何不见了（data-error-events）")
            if problems:
                for problem in problems:
                    print(f"BAD|{label}：错误档滚到底——{problem}")
            else:
                print(f"OK|{label}：错误事件面板滚一次可达，列表几何仍在（scrollTop {scroll_top} / scrollHeight {main_info.get('scrollHeight')}）")

    # 改动标签页（Round N / N2）：文件列表是真列表（行高 × 声明行数对总高的账，
    # 同被丢清单 / 错误事件列表的判法——li 承载行高、button 拉伸填满，N1 教训）。
    # 几何事实由应用的探针收集（facts.changes），阈值与判定只在这里。
    if label == CHANGES_TAB_LABEL:
        ch = data.get("changes") or {}
        if ch.get("view") is not True:
            print(f"BAD|{label}：改动视图没有产出锚点（data-changes-view）——标签页没切过去，或整块没渲染")
        else:
            problems = []
            files = ch.get("files")
            if not isinstance(files, dict) or not isinstance(files.get("declaredCount"), int):
                problems.append("文件列表没有产出滚动几何（data-changes-files）或行数读不出")
            else:
                declared = files["declaredCount"]
                row_h = files.get("firstRowHeight")
                scroll_h = files.get("listScrollHeight")
                pads = [p for p in (files.get("padHeights") or []) if isinstance(p, (int, float))]
                visible = files.get("visibleRows")
                if declared != CHANGES_FILE_COUNT:
                    problems.append(f"文件声明 {declared!r} 个，期望 {CHANGES_FILE_COUNT}（夹具 changed-files 的文件数）")
                if not isinstance(row_h, (int, float)) or row_h <= 0 or not isinstance(scroll_h, int):
                    problems.append(f"行高/总高缺失（firstRowHeight={row_h!r}，scrollHeight={scroll_h!r}）")
                elif abs(scroll_h - declared * row_h) > 4:
                    problems.append(f"文件列表总高 {scroll_h}px ≠ {declared} 行 × {row_h}px——声称的行数没有对应的内容高度")
                if pads:
                    if not isinstance(visible, int):
                        problems.append("窗口化生效但可见行数缺失")
                    elif abs(scroll_h - (sum(pads) + visible * row_h)) > 4:
                        problems.append(f"垫片 {sum(pads)}px + 可见 {visible} 行 × {row_h}px ≠ 总高 {scroll_h}px——垫片没按行数算")
                elif visible != declared:
                    problems.append(f"无垫片时可见行 {visible!r} ≠ 声明 {declared}——列表没铺全，或行数算错")
            if problems:
                for problem in problems:
                    print(f"BAD|{label}：改动视图——{problem}")
            else:
                seen_changes += 1
                print(f"OK|{label}：文件列表是真列表（{files['declaredCount']} 行 × {files['firstRowHeight']:.1f}px ≈ 总高 {files['listScrollHeight']}px）")

    # 点选改动文件行之后：展开区要真的渲染且记录数与夹具一致；账目把展开区
    # 的高度也算进去（它是紧跟文件行的变高 li）。
    if label.startswith("点选=") and prev_label == CHANGES_TAB_LABEL:
        ch = data.get("changes") or {}
        problems = []
        if ch.get("view") is not True:
            problems.append("改动视图不见了（data-changes-view）——切档状态丢了")
        records = ch.get("records")
        if not isinstance(records, dict) or not isinstance(records.get("rows"), int):
            problems.append("展开区没有渲染（data-changes-records）——文件行点击没生效")
        elif records["rows"] != CHANGES_RECORD_COUNT:
            problems.append(f"展开区记录 {records['rows']!r} 条，期望 {CHANGES_RECORD_COUNT}（夹具文件 A 的记录数）")
        elif not isinstance(records.get("height"), int) or records["height"] <= 0:
            problems.append("展开区高度为零——记录行没有铺开")
        files = ch.get("files")
        if (
            isinstance(files, dict)
            and isinstance(files.get("firstRowHeight"), (int, float))
            and isinstance(files.get("declaredCount"), int)
            and isinstance(records, dict)
            and isinstance(records.get("height"), int)
        ):
            expected = files["declaredCount"] * files["firstRowHeight"] + records["height"]
            if abs(files.get("listScrollHeight", 0) - expected) > 4:
                problems.append(
                    f"总高 {files.get('listScrollHeight')}px ≠ {files['declaredCount']} 行 × "
                    f"{files['firstRowHeight']:.1f}px + 展开 {records['height']}px——展开区没按行高入账"
                )
        if problems:
            for problem in problems:
                print(f"BAD|{label}：改动展开区——{problem}")
        else:
            seen_changes += 1
            print(f"OK|{label}：展开区可达（{records['rows']} 条记录，高 {records['height']}px），账目含展开高度")

    # 消耗日历点选（Round V / #187）：两次同名点选按计数分流——第 1 次判展开态
    # （清单在场、行数 ≥ 1、展开区高度有界，防长清单把后续面板顶出可滚范围），
    # 第 2 次判收起态（清单离场，后续步骤的截图不被展开区污染）。日历的滚动
    # 容器几何与「文档 / main 无横向溢出」由「视图=用量」与通用判定覆盖。
    if label == CALENDAR_CLICK_LABEL:
        calendar_clicks += 1
        calendar = data.get("calendar") or {}
        sessions = calendar.get("sessions")
        if calendar.get("view") is not True:
            print(f"BAD|{label}：用量档状态丢了（data-usage-calendar 不见了）")
        elif calendar_clicks == 1:
            problems = []
            if not isinstance(sessions, dict):
                problems.append("展开区没有渲染（data-calendar-sessions）——今天格点击没生效")
            else:
                rect = sessions.get("rect") or {}
                height = rect.get("height")
                rows = sessions.get("rows")
                if not isinstance(rows, int) or rows < 1:
                    problems.append(f"展开区行数 {rows!r}，期望 ≥ 1（今天格有夹具会话）")
                if not isinstance(height, (int, float)) or height <= 0:
                    problems.append("展开区高度缺失")
                elif height >= CALENDAR_SESSIONS_MAX_HEIGHT:
                    problems.append(f"展开区高度失界（{height:.0f}px ≥ {CALENDAR_SESSIONS_MAX_HEIGHT}px）")
            # 「一日回望」（Round V2 / #192）：展开区里除了会话行，还要有日摘要行与
            # 24h 时间线。契约（设计规格 §10.4）：① 摘要含六项标签逐字；② **时间线条数
            # = 声明会话数 = 展开区行数 = 横条明细数**（谁折尾或谁在
            # `data-session-count` 上撒谎都过不去）；③ 每条横条带会话键、可点名以
            # 「打开会话：」开头（今天会话必有元数据 → 必然可点）；④ 时间线含于展开区、
            # 每条含于时间线，且时间线高度有界（轴 + 行区上限）。
            def rect_inside(outer, inner, tol=1.0):
                keys = ("x", "y", "width", "height")
                if not isinstance(outer, dict) or not isinstance(inner, dict):
                    return False
                if not all(isinstance(outer.get(k), (int, float)) for k in keys):
                    return False
                if not all(isinstance(inner.get(k), (int, float)) for k in keys):
                    return False
                return (
                    inner["x"] >= outer["x"] - tol
                    and inner["y"] >= outer["y"] - tol
                    and inner["x"] + inner["width"] <= outer["x"] + outer["width"] + tol
                    and inner["y"] + inner["height"] <= outer["y"] + outer["height"] + tol
                )

            review = calendar.get("dayReview")
            if not isinstance(review, dict):
                problems.append("「一日回望」没有渲染（探针里没有 dayReview）——摘要行与时间线都不在")
            else:
                summary = review.get("summary")
                if not isinstance(summary, dict):
                    problems.append("日摘要行没有渲染（data-probe='day-summary' 不在）")
                else:
                    summary_text = summary.get("text") or ""
                    missing_labels = [name for name in DAY_SUMMARY_LABELS if name not in summary_text]
                    if missing_labels:
                        problems.append(
                            "日摘要行缺标签：" + "，".join(missing_labels) + f"（text={summary_text!r}）"
                        )
                timeline = review.get("timeline")
                if not isinstance(timeline, dict):
                    problems.append("24h 时间线没有渲染（data-probe='day-timeline' 不在）")
                else:
                    timeline_rect = timeline.get("rect") or {}
                    bars = timeline.get("bars")
                    declared = timeline.get("declaredSessions")
                    bar_list = review.get("bars") or []
                    # 「今天有会话」这件事必须成立（日摘要与时间线都靠它才有内容），
                    # 但**条数不写死**：本文件的夹具里，日历合成的那份 JSONL 恒在
                    # 今天，而脉搏的三档夹具（now / now−8min / now−40min）也落在今天
                    # ——总条数随运行时刻在 2–4 之间浮动（凌晨那几十分钟里，−8 / −40
                    # 分钟可能已经跨到昨天）。真正的账是**三方相等**（下面那几条），
                    # 不是某个具体条数。
                    if not isinstance(bars, int) or bars < 1:
                        problems.append(f"时间线条数 {bars!r}，期望 ≥ 1（今天格有夹具会话）")
                    if declared is None:
                        problems.append("时间线容器缺少 data-session-count 声明")
                    elif declared != bars:
                        problems.append(f"声明会话数 {declared} ≠ 实测条数 {bars}——声明与实车不一致")
                    if isinstance(sessions, dict) and sessions.get("rows") != bars:
                        problems.append(
                            f"时间线条数 {bars} ≠ 展开区行数 {sessions.get('rows')}——时间线不完整或有行被折尾"
                        )
                    if len(bar_list) != bars:
                        problems.append(f"横条明细 {len(bar_list)} 条 ≠ 时间线条数 {bars}")
                    if not rect_inside(sessions.get("rect"), timeline_rect):
                        problems.append("时间线跑出展开区（timeline.rect 不在 sessions.rect 内）")
                    timeline_h = timeline_rect.get("height")
                    if isinstance(timeline_h, (int, float)) and timeline_h > DAY_TIMELINE_MAX_HEIGHT:
                        problems.append(
                            f"时间线高度失界（{timeline_h:.0f}px > {DAY_TIMELINE_MAX_HEIGHT}px）"
                        )
                    for index, bar in enumerate(bar_list):
                        if not bar.get("sessionPath"):
                            problems.append(f"第 {index + 1} 条横条缺少 data-session-path（点不可点无从判定）")
                        if not str(bar.get("label") or "").startswith("打开会话："):
                            problems.append(
                                f"第 {index + 1} 条横条可访问名不以「打开会话：」开头"
                                f"（label={bar.get('label')!r}）"
                            )
                        if not rect_inside(timeline_rect, bar.get("rect")):
                            problems.append(f"第 {index + 1} 条横条跑出时间线（bar.rect 不在 timeline.rect 内）")
            if problems:
                for problem in problems:
                    print(f"BAD|{label}（展开）：{problem}")
            else:
                seen_calendar += 1
                review_bars = ((calendar.get("dayReview") or {}).get("timeline") or {}).get("bars")
                print(
                    f"OK|{label}（展开）：一日回望在场"
                    f"（摘要含 {len(DAY_SUMMARY_LABELS)} 项标签；时间线 {review_bars} 条 = 展开区 "
                    f"{sessions['rows']} 行 = 声明会话数，每条含于时间线且可点；"
                    f"展开区高 {sessions['rect']['height']:.0f}px < {CALENDAR_SESSIONS_MAX_HEIGHT}px）"
                )
        else:
            if isinstance(sessions, dict):
                print(f"BAD|{label}（收起）：展开区仍在场——第二次点击没有收起它")
            else:
                seen_calendar += 1
                print(f"OK|{label}（收起）：展开区已离场，后续截图不被污染")

    # 工具普查点选（Round N / N3）：点榜单首行（data-tool-census-row，值 = 行
    # label）后下钻区要在场——过滤态锚点的值就是被点的行名（「点击没落地」与
    # 「落地了但列表没渲染」靠它分辨），会话行是真列表（行高 × 行数对 <ul>
    # 自己总高的账，同被丢清单的判法），四栏清单不因下钻在场而消失。
    if label.startswith("点选=") and "tool-census" in label:
        census = data.get("toolCensus") or {}
        problems = []
        if census.get("view") is not True:
            problems.append("面板不见了（data-tool-census）——用量档状态丢了")
        else:
            if census.get("filter") != CENSUS_TOP_ROW:
                problems.append(f"下钻过滤态是 {census.get('filter')!r}，期望 {CENSUS_TOP_ROW!r}——点击没落地或选中丢失")
            sessions = census.get("sessions")
            if not isinstance(sessions, dict) or not isinstance(sessions.get("rows"), int):
                problems.append("下钻会话列表没有渲染（data-tool-census-sessions）")
            else:
                row_h, scroll_h = sessions.get("firstRowHeight"), sessions.get("listScrollHeight")
                if sessions["rows"] < 1:
                    problems.append("下钻会话行数 < 1——topSessions 没接上")
                elif not isinstance(row_h, (int, float)) or row_h <= 0 or not isinstance(scroll_h, int):
                    problems.append(f"下钻行高/总高缺失（firstRowHeight={row_h!r}，scrollHeight={scroll_h!r}）")
                elif abs(scroll_h - sessions["rows"] * row_h) > 4:
                    problems.append(f"下钻总高 {scroll_h}px ≠ {sessions['rows']} 行 × {row_h:.1f}px——声称的行数没有对应的内容高度")
            rank = next((l for l in census.get("lists") or [] if l.get("label") == CENSUS_RANK_LABEL), None)
            if rank is None:
                problems.append("主榜清单不见了——下钻在场不该让四栏位移或消失")
        if problems:
            for problem in problems:
                print(f"BAD|{label}：工具普查下钻——{problem}")
        else:
            seen_census += 1
            print(f"OK|{label}：下钻区在场（过滤 {census.get('filter')}，{census['sessions']['rows']} 行 × {census['sessions']['firstRowHeight']:.1f}px ≈ 总高 {census['sessions']['listScrollHeight']}px），主榜仍在")

    # 点选压缩事件 chip 之后：取证卡要在视口内、被丢清单不能是「假列表」。
    # 防「假列表」的核心判据是滚动内容的总高 ≈ 声明行数 × 行高——清单只铺
    # 几十行却声称几百条、或垫片高度不随行数变，都会在这里红。当前夹具 82 条
    # 低于窗口化阈值（120），走「无垫片、全量铺开」分支；垫片分支为更大的
    # 清单留判据（事实在应用、断言在此，两个分支都成立才叫防得住）。
    # （改动视图、工具普查、配额归因与脉搏浮窗退出各有自己的「点选=」步骤——
    #   改动档由 prev_label 分流（见上面改动档），工具普查由选择器里的 tool-census
    #   分流，配额归因由 ATTRIBUTION_CLICK_LABEL、浮窗退出由 PULSE_FLOAT_EXIT_LABEL
    #   分流（见各自段落）。这一条是兜底，所以每加一个「点选=」目标都要在这里点一次名。）
    if label.startswith("点选=") and "tool-census" not in label and prev_label != CHANGES_TAB_LABEL and label != ATTRIBUTION_CLICK_LABEL and label != CALENDAR_CLICK_LABEL and label != PULSE_FLOAT_EXIT_LABEL and label not in (REPLAY_SEEK_LABEL, REPLAY_SETTINGS_CLOSE_LABEL, COST_TOP_CLICK_LABEL, ROUNDDD_CLICK_LABEL, GG_STORY_LABEL, GG_CARDS_LABEL, GG_QUERY_LABEL, HEALTH_CLICK_LABEL):
        ctx = data.get("context") or {}
        viewport = data.get("viewport") or {}
        card = ctx.get("forensicCard")
        if not isinstance(card, dict):
            print(f"BAD|{label}：取证卡没有渲染——chip 点击没生效，或事件面板整个缺失")
        else:
            rect = card.get("rect") or {}
            inside = (
                isinstance(viewport.get("width"), (int, float))
                and rect.get("x", -1) >= -1
                and rect.get("y", -1) >= -1
                and rect.get("x", 0) + rect.get("width", 0) <= viewport.get("width", 0) + 1
                and rect.get("y", 0) + rect.get("height", 0) <= viewport.get("height", 0) + 1
            )
            if inside:
                print(f"OK|{label}：取证卡完整落在视口内（{rect.get('width', 0):.0f}×{rect.get('height', 0):.0f}px）")
            else:
                print(f"BAD|{label}：取证卡超出视口（rect x={rect.get('x')} y={rect.get('y')} w={rect.get('width')} h={rect.get('height')}，视口 {viewport.get('width')}×{viewport.get('height')}）")
        dropped = ctx.get("dropped")
        if not isinstance(dropped, dict) or not isinstance(dropped.get("declaredCount"), int):
            print(f"BAD|{label}：被丢清单没有产出滚动几何——清单没渲染，或标题里的行数读不出来")
        else:
            declared = dropped["declaredCount"]
            row_h = dropped.get("firstRowHeight")
            # 行数 × 行高的账对 <ul> 自己的总高（listScrollHeight）：滚动容器的
            # scrollHeight 含上下内边距（130% 字号实测 +32px），对容器对账会把
            # 内边距误判成「假列表」——量同一个元素，账才平（同「行高断言」教训）。
            scroll_h = dropped.get("listScrollHeight", dropped.get("scrollHeight"))
            pads = [p for p in (dropped.get("padHeights") or []) if isinstance(p, (int, float))]
            visible = dropped.get("visibleRows")
            problems = []
            if not isinstance(row_h, (int, float)) or row_h <= 0 or not isinstance(scroll_h, int):
                problems.append(f"行高/总高缺失（firstRowHeight={row_h!r}，scrollHeight={scroll_h!r}）")
            elif abs(scroll_h - declared * row_h) > 4:
                problems.append(f"清单总高 {scroll_h}px ≠ {declared} 行 × {row_h}px——声称的行数没有对应的内容高度")
            if pads:
                if not isinstance(visible, int) or not isinstance(row_h, (int, float)):
                    problems.append("窗口化生效但可见行数/行高缺失")
                elif abs(scroll_h - (sum(pads) + visible * row_h)) > 4:
                    problems.append(f"垫片 {sum(pads)}px + 可见 {visible} 行 × {row_h}px ≠ 总高 {scroll_h}px——垫片没按行数算")
            elif visible != declared:
                problems.append(f"无垫片时可见行 {visible!r} ≠ 声明 {declared}——清单没铺全，或行数算错")
            if problems:
                for problem in problems:
                    print(f"BAD|{label}：被丢清单——{problem}")
            else:
                print(f"OK|{label}：被丢清单是真列表（声明 {declared} 行，总高 {scroll_h}px ≈ {declared} × {row_h}px）")

    # 会话行是 `overflow: hidden` 的固定盒：字号放大最先在这里裁字。行高本身
    # 随档位走（`round(72 × --font-scale)`，第七批把行高从 54 提到 72 放预览行），
    # 所以判据是**相对当前档位**的。
    for row in data.get("session_rows") or []:
        seen_rows += 1
        height = row.get("height")
        ch, sh = row.get("clientHeight"), row.get("scrollHeight")
        if not all(isinstance(v, (int, float)) for v in (height, ch, sh)):
            print(f"BAD|{label}：会话行几何缺失")
            continue
        if sh > ch + 1:
            print(f"BAD|{label}：会话行裁字（内容 {sh}px > 行盒 {ch}px）——字号放大后行盒没跟上")
        elif font_scale is not None and abs(height - round(72 * font_scale)) > 1:
            print(
                f"BAD|{label}：会话行高与档位不符（实测 {height}px，"
                f"期望 round(72×{font_scale})={round(72 * font_scale)}px）"
            )
        else:
            print(f"OK|{label}：会话行不裁字且行高随档位（{height}px，内容 {sh} ≤ {ch}）")

    # 按会话的配额归因（Round R / #151）：面板在 5 小时窗口卡里，所以判定挂在
    # 「视图=用量」这一步（显式重置过子视图，面板一定在）。判据分四类：
    # ① 真列表对账（Σ行高 + 余项 = 列表总高，防「看起来 5 行、容器对不上」）；
    # ② 行内容（标题 / token / 百分比 / 占比条不越界）；
    # ③ 余项不是会话（hasRest 时行数恰好 Top 5，文案匹配「其余 N 个会话」）；
    # ④ 口径与隐私（脚注逐字、可见文本里不出现绝对路径）。
    attribution = data.get("attribution")
    if isinstance(attribution, dict) and label == "视图=用量":
        problems = []
        row_count = attribution.get("rowCount")
        heights = [
            h for h in (attribution.get("rowHeights") or []) if isinstance(h, (int, float))
        ]
        titles = [t for t in (attribution.get("titles") or []) if isinstance(t, str)]
        tokens_text = [t for t in (attribution.get("tokens") or []) if isinstance(t, str)]
        pcts = attribution.get("pcts") or []
        fills = attribution.get("barFillWidths") or []
        tracks = attribution.get("barTrackWidths") or []
        rest = attribution.get("restRect") or {}
        rest_height = rest.get("height") if isinstance(rest.get("height"), (int, float)) else 0
        if not isinstance(row_count, int) or row_count < 1:
            problems.append(f"一行都没有（rowCount={row_count!r}）——窗口里明明有会话记录")
        if len(heights) != row_count:
            problems.append(f"行高事实只有 {len(heights)} 条，与 {row_count!r} 行对不上")
        if heights and max(heights) - min(heights) > 1:
            problems.append(
                f"行高不一致（{min(heights):.1f}–{max(heights):.1f}px）——行盒被内容撑破或塌陷"
            )
        # 行高随界面字号走：8 + 16×档位（130% 下 28.8px）。写死 24 会把字号
        # 那一轮的成果变成假绿——规格只钉「随档位走」，不钉某一档的像素。
        expected_height = 8 + 16 * (font_scale if font_scale is not None else 1.0)
        if heights and abs(heights[0] - expected_height) > 2:
            problems.append(
                f"行高 {heights[0]:.1f}px ≠ 期望 {expected_height:.1f}px（8 + 16×字号档位）"
            )
        scroll_h = attribution.get("listScrollHeight")
        if isinstance(scroll_h, int) and heights:
            expected_total = sum(heights) + rest_height
            if abs(scroll_h - expected_total) > 1:
                problems.append(
                    f"列表总高 {scroll_h}px ≠ Σ行高 {sum(heights):.0f}px + 余项 {rest_height:.0f}px"
                    "——声称的行数没有对应的内容高度（假列表）"
                )
        for index, pct in enumerate(pcts):
            if not isinstance(pct, str) or "%" not in pct:
                problems.append(f"第 {index + 1} 行的占比不是百分比文案（{pct!r}）")
        for index, fill in enumerate(fills):
            track = tracks[index] if index < len(tracks) else None
            if not isinstance(fill, (int, float)) or not isinstance(track, (int, float)):
                problems.append(f"第 {index + 1} 行的占比条几何缺失（填充 {fill!r} / 轨道 {track!r}）")
            elif fill > track + 1:
                problems.append(f"第 {index + 1} 行的占比条溢出轨道（{fill:.1f}px > {track:.1f}px）")
            # 「必须真的填充」与「不许溢出」是两条独立的账：占比条的填充是行内
            # `<span>`，少了 `display: block` 时 width/height 全部失效——轨道还在、
            # 数值也对，只是**条永远是空的**（Round R 的 e2e 抓到的真缺陷；jsdom
            # 没有布局、只看溢出的判据也漏过它）。所以这里按「有消耗就必须有条」判。
            elif index < len(tokens_text) and tokens_text[index] not in ("", "0 token") and fill <= 0:
                problems.append(
                    f"第 {index + 1} 行有消耗（{tokens_text[index]}）但占比条填充宽度为 0"
                    "——条没画出来（行内元素缺 display: block 就是这个症状）"
                )
        if attribution.get("hasRest"):
            if row_count != ATTRIBUTION_TOP:
                problems.append(
                    f"有余项行时真实会话行应为 Top {ATTRIBUTION_TOP} 行，实测 {row_count!r}"
                )
            rest_text = attribution.get("restText") or ""
            if not re.match(r"^其余 \d+ 个会话", rest_text):
                problems.append(f"余项行文案不是「其余 N 个会话」（{rest_text!r}）")
        list_aria = attribution.get("listAriaLabel") or ""
        list_title = attribution.get("listTitle") or ""
        if ATTRIBUTION_FOOTNOTE not in list_aria:
            problems.append(
                f"归因列表的可访问名缺分母口径原文（实测 {list_aria!r}）"
            )
        if ATTRIBUTION_FOOTNOTE not in list_title:
            problems.append(
                f"归因列表的 title 缺分母口径原文（实测 {list_title!r}）"
            )
        blob = " ".join(
            titles
            + [attribution.get("restText") or "", list_aria, list_title]
        )
        for pattern in ("/Users/", "~/.claude", "cwd", "/home/"):
            if pattern in blob:
                problems.append(f"归因面板里出现了绝对路径或内部字段名（{pattern}）")
        # 面板必须完整落在计费卡里（与周用量层不重叠由视觉规格负责，这里判归属）。
        panel_rect = attribution.get("panelRect") or {}
        billing_el = next(
            (el for el in (data.get("elements") or []) if el.get("name") == "billing"), None
        )
        card = (billing_el or {}).get("card") or {}
        if isinstance(panel_rect.get("width"), (int, float)) and isinstance(card.get("width"), (int, float)):
            inside_card = (
                panel_rect.get("x", 0) >= card.get("x", 0) - 1
                and panel_rect.get("x", 0) + panel_rect["width"] <= card.get("x", 0) + card["width"] + 1
            )
            if not inside_card:
                problems.append("归因面板横向超出计费卡")
        if problems:
            for problem in problems:
                print(f"BAD|{label}：配额归因——{problem}")
        else:
            print(
                f"OK|{label}：配额归因面板成立（{row_count} 行"
                f"{' + 余项' if attribution.get('hasRest') else ''}，"
                f"Σ行高 {sum(heights):.0f}px = 列表总高 {scroll_h}px，分母口径可访问名逐字完整）"
            )
    # 记住点击前那一行的标题：点行会跳到会话分析页，那一步的探针里已经没有
    # 归因面板了，只有在这里先存下来，点击后才比得了。
    if isinstance(attribution, dict):
        attribution_titles = [t for t in (attribution.get("titles") or []) if isinstance(t, str)]

    if label == ATTRIBUTION_CLICK_LABEL:
        analyzer = data.get("analyzer") or {}
        session_title = analyzer.get("sessionTitle")
        if not attribution_titles:
            print(f"NOTE|{label}：上一步没有读到归因行标题，跳过「点开的是哪个会话」的比对")
        elif not isinstance(session_title, str) or session_title == "":
            print(f"BAD|{label}：点击后没读到会话分析页的当前会话——点击没有打开会话")
        elif session_title != attribution_titles[0]:
            print(
                f"BAD|{label}：点的是「{attribution_titles[0]}」，"
                f"打开的却是「{session_title}」——跳转接错了会话"
            )
        else:
            print(f"OK|{label}：点归因行真的打开了那个会话（标题逐字一致：{session_title}）")

    # 「里程碑」（Issue #214 / Round Y）：事实全在 facts.milestones（应用侧只收集
    # 事实，阈值与判定在这里）。夹具的十几个会话把 7 档累计阶梯的**首档**全都跨了
    # 过去，所以实测每一枚阶梯卡都是 `reached`；`unreached` 恒 0 条——这并不代表
    # 断言是空的：逐枚的「reached 恰一枚填充且宽 ≥ 2px」在本轮是真判，而
    # 「unreached 取不到 fill」（§15.2）在这里空洞成立（夹具造不出未达成档），
    # 由组件测试守着，脚本会为此打一条 NOTE 明说。
    if label == MILESTONE_LABEL:
        ms = data.get("milestones") or {}
        if ms.get("page") is not True:
            print(f"BAD|{label}：里程碑根节点不在场（data-probe='milestones-view'）——子视图没切过去，或整块没渲染")
        elif ms.get("empty") is True:
            print(f"BAD|{label}：里程碑渲染成了空态（milestones-empty）——夹具里有十几个会话，绝不该是空")
        else:
            problems = []
            # ① 横向不溢出：量的是根节点自己的滚动几何（外壳的 overflow:hidden 会把
            # 内容溢出藏起来，量文档量不到它——同脉搏根节点的教训）。
            container = ms.get("container") or {}
            sw, cw = container.get("scrollWidth"), container.get("clientWidth")
            if isinstance(sw, int) and isinstance(cw, int):
                if sw > cw + 1:
                    problems.append(f"里程碑根节点横向溢出（scrollWidth {sw} > clientWidth {cw}）")
            else:
                problems.append("里程碑根节点的滚动几何缺失")
            # ② 三组卡片在场：阶梯恒 7 枚（写死的档位表），首次 / 记录各至少一枚
            # （夹具里有会话 + 压缩 + skill/MCP 调用）。组数按 data-group 取。
            groups = ms.get("groups") or {}
            if groups.get("tiers") != MILESTONE_TIER_COUNT:
                problems.append(
                    f"累计阶梯 {groups.get('tiers')!r} 枚，期望 {MILESTONE_TIER_COUNT}（档位表是写死的常量）"
                )
            if not isinstance(groups.get("firsts"), int) or groups.get("firsts") < 1:
                problems.append(f"首次组一枚都没有（{groups.get('firsts')!r}）——夹具里有会话，至少该有「会话」那枚")
            if not isinstance(groups.get("records"), int) or groups.get("records") < 1:
                problems.append(f"单会话记录组一枚都没有（{groups.get('records')!r}）")
            # ③ 逐枚对账：名称 / 值非空（R6 的「不出现假读数」），填充是**布尔几何
            # 事实**——reached 恰一枚填充且宽 ≥ 2px，unreached 一枚都取不到。
            cards = ms.get("cards") or []
            total = (
                (groups.get("firsts") or 0)
                + (groups.get("tiers") or 0)
                + (groups.get("records") or 0)
            )
            if len(cards) != total:
                problems.append(f"卡片数 {len(cards)} 与三组之和 {total} 对不上")
            unknown_state = [
                c.get("key") for c in cards if c.get("state") not in ("reached", "unreached")
            ]
            if unknown_state:
                problems.append(
                    f"卡片出现未识别的 data-state：{unknown_state!r}（只应有 reached / unreached）"
                )
            unreached = [c for c in cards if c.get("state") == "unreached"]
            reached = [c for c in cards if c.get("state") == "reached"]
            for card in cards:
                key = card.get("key") or "?"
                if not card.get("name"):
                    problems.append(f"{key} 的名称槽是空的（milestone-name）")
                if not card.get("value"):
                    problems.append(f"{key} 的值槽是空的（milestone-value）")
                fills = card.get("fills")
                # 距离条只挂在阶梯卡上（锚点类没有轨道，也就没有填充）。两态几何只
                # 对阶梯卡判：reached 恰一枚填充且宽 ≥ 2px；unreached **取不到**
                # 填充（§15.2 的裁决——数的是元素在不在，不是宽为 0）。
                if card.get("track") is True:
                    if card.get("state") == "reached":
                        if fills != 1:
                            problems.append(f"{key} 是 reached 却带了 {fills!r} 个填充元素，期望恰 1（milestone-fill）")
                        elif not isinstance(card.get("fillWidth"), int) or card["fillWidth"] < 2:
                            problems.append(
                                f"{key} 的填充宽 {card.get('fillWidth')!r}px < 2px（「已达」的墨迹范围是个几何事实）"
                            )
                    elif card.get("state") == "unreached":
                        if fills != 0:
                            problems.append(f"{key} 是 unreached 却带了 {fills!r} 个填充元素——期望取不到（§15.2 的裁决）")
                elif fills != 0:
                    # 锚点类（首次 / 记录）永远不该出现填充元素：它们是「日期 / 极值」
                    # 事实，没有「进度」这回事。
                    problems.append(f"{key} 是锚点类（无轨道）却带了 {fills!r} 个填充元素，期望 0")
            # ④ 距离条轨道：每枚阶梯一条；HC 档下轨道外壳该带 1px 描边（非 HC 档为 none）。
            tracks = ms.get("tracks") or {}
            if tracks.get("count") != MILESTONE_TIER_COUNT:
                problems.append(f"距离条轨道 {tracks.get('count')!r} 条，期望 {MILESTONE_TIER_COUNT}（每枚阶梯一条）")
            contrast = ms.get("contrast") or ""
            if contrast == "high":
                if tracks.get("ringed") != tracks.get("count"):
                    problems.append(
                        f"HC 档下只有 {tracks.get('ringed')!r}/{tracks.get('count')!r} 条轨道带描边（期望全部）"
                    )
            elif tracks.get("ringed"):
                problems.append(
                    f"非 HC 档（contrast={contrast!r}）下有 {tracks.get('ringed')!r} 条轨道带描边，期望 0"
                )
            # ⑤ 口径行与三张面板脚注：全历史声明（R2）与每张 Panel 各一条脚注。
            if ms.get("scope_present") is not True:
                problems.append("窗口声明行不在场（data-probe='milestones-scope'）——全历史口径必须逐字在场")
            if ms.get("fallbacks") != 3:
                problems.append(f"面板脚注 {ms.get('fallbacks')!r} 条，期望 3（三张 Panel 各一条）")
            if problems:
                for problem in problems:
                    print(f"BAD|{label}：里程碑——{problem}")
            else:
                seen_milestones += 1
                print(
                    f"OK|{label}：里程碑三组齐备（首次 {groups.get('firsts')} / 阶梯 {groups.get('tiers')} / "
                    f"记录 {groups.get('records')} 枚，reached {len(reached)} · unreached {len(unreached)}），"
                    f"根节点无横向溢出，{tracks.get('count')} 条距离条（HC 描边 {tracks.get('ringed')}）"
                )
                if not unreached:
                    # 夹具的十几个会话把全部阶梯的**首档**都跨过去了（token 9M+ /
                    # 会话 13 / 消息 300+ …），所以本轮实测 unreached 恒 0——「未达成
                    # 里取不到 fill」这条在这里**空洞成立**，两态几何由组件测试
                    # （MilestonesPanel.test.tsx 的 unreached 用例）守。如实打一条
                    # NOTE，不假装它被验过；夹具将来退化成有未达成档时断言自动生效。
                    print(
                        f"NOTE|{label}：夹具跨过了全部阶梯首档，unreached 为 0——"
                        "「未达成里取不到 fill」在门禁里空洞成立（由组件测试覆盖两态）"
                    )

    # 「监控台」（Issue #225 / Round Z）：事实全在 facts.monitor_console。
    # 「监控台」走通用分段按钮扫描显式切档；夹具里既有今天的会话，也有压缩 /
    # 错误 / 会话开始事件，所以这一拍必须是 fresh，四枚读数、24 个小时槽、
    # 项目行与事件行都必须真的渲染出来。future 小时数随运行时刻变化（23 点后
    # 为 0），但 current 恒 1；真正的不变量是 future 槽里**一个填充都不能有**。
    if label == MONITOR_CONSOLE_LABEL:
        mc = data.get("monitor_console") or {}
        if mc.get("page") is not True:
            print(f"BAD|{label}：监控台根节点不在场（data-probe='monitor-console-page'）——子视图没切过去，或整块没渲染")
        else:
            problems = []
            state = mc.get("state")
            if state != "fresh":
                problems.append(
                    f"根节点 data-state={state!r}，期望 'fresh'（夹具里有会话，读到别的档说明这拍没跑通）"
                )
            container = mc.get("container") or {}
            csw, ccw = container.get("scrollWidth"), container.get("clientWidth")
            if isinstance(csw, int) and isinstance(ccw, int):
                if csw > ccw + 1:
                    problems.append(f"监控台根节点横向溢出（scrollWidth {csw} > clientWidth {ccw}）")
            else:
                problems.append("监控台根节点的滚动几何缺失")

            readouts = mc.get("readouts") or {}
            if readouts.get("count") != len(MONITOR_CONSOLE_READOUT_KEYS):
                problems.append(
                    f"读数 {readouts.get('count')!r} 枚，期望 {len(MONITOR_CONSOLE_READOUT_KEYS)} 枚"
                )
            if readouts.get("keys") != MONITOR_CONSOLE_READOUT_KEYS:
                problems.append(
                    f"读数键序 {readouts.get('keys')!r}，期望 {MONITOR_CONSOLE_READOUT_KEYS}"
                )

            hours = mc.get("hours") or {}
            phases = hours.get("phases") or {}
            phase_counts = {
                phase: phases.get(phase)
                for phase in ("past", "current", "future")
            }
            if hours.get("count") != MONITOR_CONSOLE_HOURS:
                problems.append(
                    f"小时柱 {hours.get('count')!r} 根，期望 {MONITOR_CONSOLE_HOURS}"
                )
            if hours.get("slots") != MONITOR_CONSOLE_HOURS:
                problems.append(
                    f"小时槽 {hours.get('slots')!r} 个，期望 {MONITOR_CONSOLE_HOURS}"
                )
            if not all(isinstance(value, int) for value in phase_counts.values()):
                problems.append(f"小时三态计数缺失或不完整（{phase_counts!r}）")
            elif sum(phase_counts.values()) != MONITOR_CONSOLE_HOURS:
                problems.append(
                    f"小时三态计数之和 {sum(phase_counts.values())} ≠ {MONITOR_CONSOLE_HOURS}（{phase_counts!r}）"
                )
            if phase_counts.get("current") != 1:
                problems.append(
                    f"当前小时 {phase_counts.get('current')!r} 个，期望恰 1"
                )
            if hours.get("future_fills") != 0:
                problems.append(
                    f"future 小时里有 {hours.get('future_fills')!r} 个填充元素，期望 0"
                    "（「尚未发生」不能被画成「没有发生」）"
                )

            projects = mc.get("projects") or {}
            if not isinstance(projects.get("count"), int) or projects["count"] < 1:
                problems.append(
                    f"项目行为 {projects.get('count')!r} 条——夹具里有今天的 /repo/calendar 会话"
                )
            events = mc.get("events") or {}
            event_count = events.get("count")
            if not isinstance(event_count, int) or event_count < 1:
                problems.append(
                    f"事件行为 {event_count!r} 条——夹具里有压缩 / 错误 / 会话开始事件"
                )
            elif events.get("nonempty") != event_count:
                problems.append(
                    f"事件行可见文本非空的只有 {events.get('nonempty')!r}/{event_count} 条"
                )

            if problems:
                for problem in problems:
                    print(f"BAD|{label}：监控台——{problem}")
            else:
                seen_monitor_console += 1
                print(
                    f"OK|{label}：监控台四枚读数键序正确（{readouts.get('keys')}），"
                    f"{hours.get('count')} 个小时槽 = past {phase_counts.get('past')} / "
                    f"current {phase_counts.get('current')} / future {phase_counts.get('future')}，"
                    f"future 填充 {hours.get('future_fills')}，"
                    f"项目 {projects.get('count')} 行、事件 {event_count} 行且文本非空，"
                    f"根节点无横向溢出（scrollWidth {csw} ≤ clientWidth {ccw}），state={state!r}"
                )
                if phase_counts.get("future") == 0:
                    print(
                        f"NOTE|{label}：本次运行已完成当天全部 24 小时，future=0——"
                        "「future 无填充」由选择器事实保留，下一次白天运行会自动覆盖非空 future"
                    )

    # 「会话重放」（Round AA）：设计 §13.2 的不变量。事实来自 facts.replay
    # （应用侧只收集，阈值在这里）。`点选=button[aria-label^='最长停顿']` 那一步
    # 把播放头送到最长停顿的起点，所以「播放头落在轨道内」是在一个非零位置上量的。
    if label in (REPLAY_TAB_LABEL, REPLAY_SEEK_LABEL):
        replay = data.get("replay") or {}
        if replay.get("present") is not True:
            print(f"BAD|{label}：重放根节点不在场（data-probe='replay-root'）——标签页没切过去，或整块没渲染")
        else:
            problems = []

            def replay_rect(rect):
                return isinstance(rect, dict) and all(
                    isinstance(rect.get(key), (int, float))
                    for key in ("x", "y", "width", "height")
                )

            root = replay.get("root") or {}
            root_rect = root.get("rect") or {}
            stage = replay.get("stage") or {}
            reads = replay.get("reads") or {}
            film = replay.get("film") or {}
            lane = replay.get("lane") or {}
            head = replay.get("head") or {}
            transport = replay.get("transport") or {}

            if not replay_rect(stage):
                problems.append("舞台矩形缺失（data-probe='replay-stage'）")
            else:
                if stage["height"] < REPLAY_STAGE_HEIGHT_MIN:
                    problems.append(
                        f"舞台高 {stage['height']:.0f}px，低于设计下界 {REPLAY_STAGE_HEIGHT_MIN}px"
                    )
                if replay_rect(root_rect):
                    if stage["x"] < root_rect["x"] - 1:
                        problems.append("舞台左沿溢出重放 pane")
                    if stage["x"] + stage["width"] > root_rect["x"] + root_rect["width"] + 1:
                        problems.append("舞台右沿溢出重放 pane（横向）")
                    if stage["y"] + stage["height"] > root_rect["y"] + root_rect["height"] + 1:
                        problems.append("舞台下沿溢出重放 pane（纵向）")
            stage_text = replay.get("stage_text") or ""
            if label == REPLAY_TAB_LABEL:
                # 刚切过去时播放头在 0，舞台是「还没有事件」——不能要求卡片。
                if "还没有事件" not in stage_text:
                    problems.append(f"t=0 的舞台文案不是「还没有事件」（实测 {stage_text!r}）")
                if replay.get("stage_kind"):
                    problems.append(f"t=0 的舞台不该有事件卡片（data-kind={replay.get('stage_kind')!r}）")
            else:
                if not isinstance(replay.get("stage_text"), str) or "第" not in stage_text:
                    problems.append(f"舞台文本里没有事件序号（实测 {stage_text!r}）")
                if not replay.get("stage_kind"):
                    problems.append("舞台卡片没有 data-kind")
            if not replay_rect(reads) or reads["height"] < REPLAY_READS_HEIGHT_MIN:
                problems.append(f"读数区高 {reads.get('height')!r}px，低于 {REPLAY_READS_HEIGHT_MIN}px")

            if not replay_rect(film):
                problems.append("胶片带矩形缺失（data-probe='replay-film'）")
            else:
                if not (REPLAY_FILM_HEIGHT_MIN <= film["height"] <= REPLAY_FILM_HEIGHT_MAX):
                    problems.append(
                        f"胶片带高 {film['height']:.1f}px，期望 {REPLAY_FILM_HEIGHT_MIN}–{REPLAY_FILM_HEIGHT_MAX}px"
                        "（设计值 112，130% 字号会更高，所以这一步必须在 100% 字号下量）"
                    )
                if replay_rect(root_rect) and film["y"] + film["height"] > root_rect["y"] + root_rect["height"] + 1:
                    problems.append("胶片带下沿溢出重放 pane")

            if not replay_rect(lane):
                problems.append("轨道矩形缺失（data-probe='replay-lane'）")
            else:
                if lane["width"] < REPLAY_LANE_MIN_WIDTH:
                    problems.append(
                        f"轨道宽 {lane['width']:.0f}px，低于 {REPLAY_LANE_MIN_WIDTH}px"
                    )
                if replay_rect(film) and lane["x"] + lane["width"] > film["x"] + film["width"] + 1:
                    problems.append("轨道右沿越出胶片带")
                if replay.get("lane_min") != "0" or replay.get("lane_max") != "100":
                    problems.append(
                        f"轨道 aria 范围 {replay.get('lane_min')!r}–{replay.get('lane_max')!r}，期望 0–100"
                    )
                try:
                    lane_value = int(replay.get("lane_value"))
                except (TypeError, ValueError):
                    lane_value = None
                lane_text = replay.get("lane_text")
                if lane_value is None or not (0 <= lane_value <= 100):
                    problems.append(f"轨道 aria-valuenow {replay.get('lane_value')!r}，期望 0–100")
                elif label == REPLAY_TAB_LABEL and lane_value != 0:
                    problems.append(f"刚切到重放时轨道应停在 0%（实测 {lane_value}%）")
                elif label == REPLAY_SEEK_LABEL and not (0 < lane_value < 100):
                    problems.append(
                        f"轨道停在 {lane_value}%——「最长停顿」跃点没把播放头送走"
                    )
                if label == REPLAY_TAB_LABEL:
                    if not isinstance(lane_text, str) or "第一个事件之前" not in lane_text:
                        problems.append(f"t=0 的轨道文案不是「第一个事件之前」（实测 {lane_text!r}）")
                elif not isinstance(lane_text, str) or not re.search(r"第 \d+ / \d+ 条", lane_text):
                    problems.append(f"轨道 aria-valuetext 里没有事件序号（实测 {lane_text!r}）")

            if not replay_rect(head):
                problems.append("播放头矩形缺失（data-probe='replay-head'）")
            elif replay_rect(lane) and lane["width"] > 0:
                head_percent = (head["x"] + head["width"] / 2 - lane["x"]) / lane["width"] * 100
                if head_percent < -1 or head_percent > 101:
                    problems.append(
                        f"播放头落在轨道 {head_percent:.1f}%，期望 0–100%"
                    )
                if head["y"] < lane["y"] - 1 or head["y"] + head["height"] > lane["y"] + lane["height"] + 1:
                    problems.append("播放头纵向越出轨道")

            if not replay_rect(transport):
                problems.append("走带矩形缺失（data-probe='replay-transport'）")
            if replay.get("play_label") not in ("播放", "暂停"):
                problems.append(f"走带的播放按钮可访问名 {replay.get('play_label')!r}")
            gap_switch = replay.get("gap_switch") or {}
            if gap_switch.get("text") != "跳过停顿" or gap_switch.get("pressed") != "false":
                problems.append(
                    f"跳过停顿开关 {gap_switch.get('text')!r} / pressed={gap_switch.get('pressed')!r}"
                )
            if not re.search(r"约 [\d.]+×，60 秒看完", replay.get("speed_text") or ""):
                problems.append(f"倍速读数 {replay.get('speed_text')!r}")

            marks = replay.get("marks") or []
            if len(marks) < 2:
                problems.append(f"胶片带跃点 {len(marks)} 枚，期望至少 2 枚")
            mark_labels = [mark.get("label") for mark in marks if isinstance(mark, dict)]
            if not any(str(text).startswith("最长停顿") for text in mark_labels):
                problems.append(f"跃点里没有「最长停顿」（实测 {mark_labels}）")

            doc_box = replay.get("documentBox") or {}
            doc_sw, doc_cw = doc_box.get("scrollWidth"), doc_box.get("clientWidth")
            if isinstance(doc_sw, int) and isinstance(doc_cw, int):
                if doc_sw > doc_cw + 1:
                    problems.append(f"文档横向溢出（scrollWidth {doc_sw} > clientWidth {doc_cw}）")
            else:
                problems.append("文档宽度事实缺失")
            doc_sh, doc_ch = doc_box.get("scrollHeight"), doc_box.get("clientHeight")
            if isinstance(doc_sh, int) and isinstance(doc_ch, int):
                if doc_sh > doc_ch + 1:
                    problems.append(
                        f"文档出现竖向滚动（scrollHeight {doc_sh} > clientHeight {doc_ch}）——竖直方向出现了第二条滚动轴"
                    )
            else:
                problems.append("文档高度事实缺失")
            root_sw, root_cw = root.get("scrollWidth"), root.get("clientWidth")
            if isinstance(root_sw, int) and isinstance(root_cw, int):
                if root_sw > root_cw + 1:
                    problems.append(f"重放根节点横向溢出（scrollWidth {root_sw} > clientWidth {root_cw}）")
            else:
                problems.append("重放根节点宽度事实缺失")
            nested = replay.get("nested_scrollers")
            if nested != 0:
                problems.append(f"重放内部有 {nested!r} 个 auto/scroll 容器——第二条竖向滚动轴")

            if problems:
                for problem in problems:
                    print(f"BAD|{label}：{problem}")
            else:
                seen_replay += 1
                print(
                    f"OK|{label}：舞台 {stage['width']:.0f}×{stage['height']:.0f}px 不溢出 pane，"
                    f"读数 {reads['height']:.0f}px，胶片带 {film['height']:.1f}px（{REPLAY_FILM_HEIGHT_MIN}–{REPLAY_FILM_HEIGHT_MAX}），"
                    f"轨道 {lane['width']:.0f}px / 播放头 {lane_value}%（轨道内 {head_percent:.1f}%），"
                    f"跃点 {len(marks)} 枚（{mark_labels[0]!r} …），"
                    f"文档 {doc_sh}≤{doc_ch} 无第二条竖轴、无横向溢出，"
                    f"走带 {transport['height']:.0f}px / {replay.get('play_label')} / {gap_switch.get('pressed')}"
                )

    # 「会话账单」（Round BB）：设计 §13.2 的 G1–G12。事实来自 facts.cost；夹具
    # cost-session.jsonl（/repo/cost）的四类小计与最贵五次都是手算的确定值，这里
    # 写死期望、不读回来当期望。真机窗口比 e2e 的 1440×900 略窄，所以只判与宽度
    # 无关的不变量：行高、金额列右沿的类内差、卡内滚动、页面没有第二条竖轴。
    # Round HH（第六批）：三件事条固定三条（tone 顺序 alert/warning/alert）、
    # 模型 A-B 至少两行、缓存体检有结论；分享卡入口在会话页头，只判「在场且可用」。
    if label == ROUNDHH_SESSION_LABEL:
        hh = data.get("roundhh") or {}
        share = hh.get("share") or {}
        if share.get("present") is not True:
            problems.append("/repo/hh-alpha 的分享卡入口不在场（data-probe='share-card'）")
        elif share.get("disabled") is True:
            problems.append("分享卡按钮被禁用（期望可导出 PNG）")
        elif "PNG" not in (share.get("title") or ""):
            problems.append(f"分享卡 title 未说明 PNG：{share.get('title')!r}")
        else:
            seen_roundhh += 1
            print(f"OK|{label}：分享卡入口可用（含 PNG 说明）")
    elif label in ("视图=用量", "视图=月度"):
        hh = data.get("roundhh") or {}
        briefing = hh.get("briefing")
        if hh.get("present") and briefing:
            hh_problems = []
            count = briefing.get("count")
            tones = briefing.get("tones") or []
            texts = briefing.get("texts") or []
            # 业务规则是「最多 3 条、不足不凑数、0 条整条不渲染」：未选计划时
            # 预算项不渲染，真实工作区在凌晨还常常只剩「陡增」或「安静」一条。
            # 门禁只锁范围与结构，具体优先级由单元测试覆盖——写死 2/3 会随
            # 运行时刻假红（本轮 01:20 复现：合法地只有 1 条）。
            if not isinstance(count, int) or not 1 <= count <= GG_BRIEFING_COUNT:
                hh_problems.append(
                    f"三件事 {count!r} 条，期望 1–{GG_BRIEFING_COUNT}（0 条应整条不渲染）"
                )
            # 档位组合取决于真实工作区（无计划 / 无错误簇时只有注意+中性），
            # 这里只锁「每条都在合法档位内」，具体优先级由单元测试覆盖。
            if not texts or len(texts) != count:
                hh_problems.append(f"三件事文案 {len(texts)} 条与计数 {count!r} 不一致")
            allowed_tones = {"alert", "warning", "neutral"}
            if any(tone not in allowed_tones for tone in tones):
                hh_problems.append(f"未知 tone {tones!r}")
            # 未选计划、错误簇又不在前三条时，真实工作区可以完全没有警报级条目；
            # 只锁结构（条数、tone 合法性），具体档位由单元测试覆盖。
            # 模型跷跷板按设计只在窗口跨 ≥2 个自然月时渲染（一根条不成画）。
            # 门禁按窗口天数现算「跨不跨月」，否则月中跑 7 天档会假红
            # （2026-11-08 实测：窗口全在 11 月，seesaw 合法地不渲染）。
            window_crosses_month = False
            range_days = hh.get("rangeDays")
            now_ms = hh.get("nowMs")
            if (
                isinstance(range_days, int)
                and range_days > 0
                and isinstance(now_ms, (int, float))
            ):
                now_dt = datetime.fromtimestamp(now_ms / 1000)
                window_crosses_month = (
                    (now_dt - timedelta(days=range_days - 1)).replace(day=1)
                    != now_dt.replace(day=1)
                )
            seesaw = hh.get("seesaw") or {}
            rows = seesaw.get("rows")
            if rows is None:
                if window_crosses_month:
                    hh_problems.append("窗口跨月但模型 A-B 未渲染")
            elif rows < 2:
                hh_problems.append(f"模型 A-B {rows!r} 行，期望至少 2")
            cache = hh.get("cache") or ""
            if "缓存命中率" not in cache:
                hh_problems.append(f"缓存体检没有结论（{cache[:40]!r}）")
            if hh_problems:
                for problem in hh_problems:
                    print(f"BAD|{label}：{problem}")
            else:
                seen_roundhh += 1
                print(f"OK|{label}：Round HH 事实通过（三件事/模型 A-B/缓存体检）")

    # Round II（第七批）：用量档看会话形状与工作日对照，实验室档看多选对照与
    # 提问画像。只锁结构（桶数/行数/指标数）与「不是空态」，具体数值由单元测试覆盖。
    if label in (ROUNDII_USAGE_LABEL, ROUNDII_LAB_LABEL):
        ii = data.get("roundii") or {}
        if ii.get("present"):
            ii_problems = []
            shape = ii.get("shape") or {}
            workday = ii.get("workday") or {}
            if label == ROUNDII_USAGE_LABEL:
                mode = shape.get("mod")
                if mode not in ("duration", "gap", "switch"):
                    ii_problems.append(
                        f"会话形状视图 {mode!r}，期望 duration / gap / switch"
                    )
                elif len(shape.get("buckets") or []) != ROUNDII_SHAPE_BUCKETS:
                    ii_problems.append(
                        f"会话形状 {len(shape.get('buckets') or [])} 个桶，期望 {ROUNDII_SHAPE_BUCKETS}"
                    )
                readout = (shape.get("readout") or "").strip()
                if not readout:
                    ii_problems.append("会话形状没有中位读数（shape-readout 为空）")
            else:
                # 工作日对照在实验室档（收工推演之后），用量档看不到它。
                wd_rows = workday.get("rows")
                if wd_rows != ROUNDII_WORKDAY_ROWS:
                    ii_problems.append(
                        f"工作日对照 {wd_rows!r} 行，期望 {ROUNDII_WORKDAY_ROWS}"
                    )
                else:
                    groups = set(workday.get("groups") or [])
                    if groups != {"weekday", "weekend"}:
                        ii_problems.append(f"工作日对照分组 {sorted(groups)!r}")
                    else:
                        seen_roundii_workday += 1
                multi = ii.get("multi") or {}
                if (multi.get("rows") or 0) < ROUNDII_MULTI_ROWS_MIN:
                    ii_problems.append(
                        f"多选对照 {multi.get('rows')!r} 行，期望至少 {ROUNDII_MULTI_ROWS_MIN}"
                    )
                if "按" not in (multi.get("table") or ""):
                    ii_problems.append("多选对照表头没有「按 …对照」")
                profile = ii.get("profile") or {}
                if profile.get("metrics") != ROUNDII_PROFILE_METRICS:
                    ii_problems.append(
                        f"提问画像 {profile.get('metrics')!r} 个指标，期望 {ROUNDII_PROFILE_METRICS}"
                    )
            if ii_problems:
                for problem in ii_problems:
                    print(f"BAD|{label}：{problem}")
            else:
                seen_roundii += 1
                print(f"OK|{label}：Round II 事实通过（形状/工作日/多选/画像）")

    if label == COST_TAB_LABEL:
        cost = data.get("cost") or {}
        if cost.get("present") is not True:
            print(f"BAD|{label}：账单根节点不在场（data-probe='cost-root'）——标签页没切过去，或整块没渲染")
        else:
            problems = []
            receipt = cost.get("receipt") or {}
            rows = receipt.get("rows") or []
            expected_classes = ["input", "output", "cacheWrite", "cacheRead"]
            expected_tokens = ["230,000", "8,100", "15,000", "11,000"]
            expected_sums = ["$1.65", "$0.40", "$0.13", "$0.005"]
            if len(rows) != COST_CLASS_ROWS:
                problems.append(f"收据 {len(rows)} 行，期望 {COST_CLASS_ROWS} 行")
            else:
                classes = [row.get("cls") for row in rows]
                if classes != expected_classes:
                    problems.append(f"收据科目顺序 {classes!r}，期望 {expected_classes!r}")
                for index, row in enumerate(rows):
                    if row.get("tokens") != expected_tokens[index]:
                        problems.append(
                            f"{expected_classes[index]} token {row.get('tokens')!r}，期望 {expected_tokens[index]!r}"
                        )
                    if row.get("sum") != expected_sums[index]:
                        problems.append(
                            f"{expected_classes[index]} 小计 {row.get('sum')!r}，期望 {expected_sums[index]!r}"
                        )
                    row_height = row.get("height")
                    if not isinstance(row_height, (int, float)) or abs(row_height - 28) > COST_ROW_HEIGHT_TOLERANCE:
                        problems.append(
                            f"{expected_classes[index]} 行高 {row_height!r}px，期望 28±{COST_ROW_HEIGHT_TOLERANCE}"
                        )
            total = receipt.get("total") or {}
            if total.get("sum") != "$2.18":
                problems.append(f"合计 {total.get('sum')!r}，期望 '$2.18'")
            if total.get("border_top") != "1px" or total.get("border_style") != "solid":
                problems.append(
                    f"合计分隔线 {total.get('border_top')!r} {total.get('border_style')!r}，期望 1px solid"
                )
            if not (receipt.get("unpriced") or "").startswith(f"另有 {COST_UNPRICED_CALLS} 次调用未计入"):
                problems.append(f"未计入提示 {receipt.get('unpriced')!r}")
            models = cost.get("models") or []
            if len(models) != 3:
                problems.append(f"按模型 {len(models)} 行，期望 3 行")
            else:
                names = [model.get("name") for model in models]
                if names != ["Opus 4.1", "Sonnet 4.5", "gpt-5"]:
                    problems.append(f"模型名 {names!r}，期望 ['Opus 4.1', 'Sonnet 4.5', 'gpt-5']")
                if models[2].get("sum") != "—":
                    problems.append(f"未定价模型小计 {models[2].get('sum')!r}，期望 '—'")
                if "定价未知" not in (models[2].get("meta") or ""):
                    problems.append(f"未定价模型脚注 {models[2].get('meta')!r}，期望含「定价未知」")
            for group in ("receipt", "models", "top"):
                rights = (cost.get("money_right") or {}).get(group) or []
                if len(rights) < 2:
                    problems.append(f"{group} 金额列右沿事实不足（{len(rights)} 个）")
                    continue
                spread = max(rights) - min(rights)
                if spread > COST_MONEY_RIGHT_TOLERANCE:
                    problems.append(
                        f"{group} 金额列右沿差 {spread:.2f}px，超过 {COST_MONEY_RIGHT_TOLERANCE}px"
                    )
            top = (cost.get("top") or {}).get("rows") or []
            if len(top) != COST_TOP_ROWS:
                problems.append(f"最贵五次 {len(top)} 行，期望 {COST_TOP_ROWS} 行")
            elif cost_top_clock is None:
                cost_top_clock = top[0].get("clock")
            footer = cost.get("footer") or {}
            if "估算，不是账单" not in (footer.get("text") or ""):
                problems.append(f"常驻脚注 {footer.get('text')!r}，期望含「估算，不是账单」")
            if isinstance(footer.get("bottom"), (int, float)) and isinstance(footer.get("root_bottom"), (int, float)):
                if footer["bottom"] > footer["root_bottom"] + 1:
                    problems.append("脚注越出账单 pane 下沿")
            bars = cost.get("bars") or {}
            if bars.get("count", 0) < COST_CLASS_ROWS:
                problems.append(f"占比条 {bars.get('count')} 根，期望至少 {COST_CLASS_ROWS}")
            if bars.get("hidden", 0) != 0:
                problems.append(f"有 {bars.get('hidden')} 根占比条不可见")
            scroll = cost.get("scroll") or {}
            if isinstance(scroll.get("scrollHeight"), int) and isinstance(scroll.get("clientHeight"), int):
                if scroll["scrollHeight"] <= scroll["clientHeight"] + 1:
                    problems.append("账单卡没有形成内部滚动（scrollHeight ≤ clientHeight）——G10 前提不成立")
            else:
                problems.append("账单卡滚动几何缺失")
            doc_box = cost.get("documentBox") or {}
            doc_sw, doc_cw = doc_box.get("scrollWidth"), doc_box.get("clientWidth")
            doc_sh, doc_ch = doc_box.get("scrollHeight"), doc_box.get("clientHeight")
            if isinstance(doc_sw, int) and isinstance(doc_cw, int) and doc_sw > doc_cw + 1:
                problems.append(f"文档横向溢出（{doc_sw} > {doc_cw}）")
            if isinstance(doc_sh, int) and isinstance(doc_ch, int) and doc_sh > doc_ch + 1:
                problems.append(f"页面出现第二竖轴（{doc_sh} > {doc_ch}）")
            if cost.get("active_tab") != COST_TAB_LABEL:
                problems.append(f"选中标签 {cost.get('active_tab')!r}，期望 {COST_TAB_LABEL!r}")
            # 真机窗口高度下账单内容必然溢出，进入时底缘的静态滚动提示必须在场。
            if cost.get("fade_visible") is not True:
                problems.append("底缘滚动提示（data-probe='cost-fade'）不在场——真机上内容必然溢出")
            if problems:
                for problem in problems:
                    print(f"BAD|{label}：{problem}")
            else:
                seen_cost += 1
                print(
                    f"OK|{label}：收据 {COST_CLASS_ROWS} 行（"
                    + " / ".join(row.get("sum") for row in rows)
                    + f"）合计 {total.get('sum')}，未计入 {COST_UNPRICED_CALLS} 次，"
                    f"模型 {len(models)} 行（未定价 {models[2].get('sum')}），"
                    f"最贵 {len(top)} 行 / 首行 {cost_top_clock}，"
                    f"金额右沿差 ≤{COST_MONEY_RIGHT_TOLERANCE}px，"
                    f"卡内滚动 {scroll.get('scrollHeight')}>{scroll.get('clientHeight')}，"
                    f"页面无第二竖轴，行高 28±{COST_ROW_HEIGHT_TOLERANCE}、脚注常驻、底缘提示在场"
                )

    if label == COST_TOP_CLICK_LABEL:
        cost = data.get("cost") or {}
        if cost.get("present"):
            print(f"BAD|{label}：点最贵行之后仍停在账单视图")
        elif cost.get("active_tab") != "日志视图":
            print(f"BAD|{label}：点最贵行之后选中标签 {cost.get('active_tab')!r}，期望「日志视图」")
        else:
            log = cost.get("log") or {}
            log_rows = log.get("rows") or []
            matched = [
                row for row in log_rows if cost_top_clock and cost_top_clock in (row.get("clock") or "")
            ]
            table = log.get("rect") or {}
            if not matched:
                print(f"BAD|{label}：日志表里找不到时刻 {cost_top_clock!r} 的行（渲染 {len(log_rows)} 行）")
            else:
                table_top = table.get("y", 0)
                table_height = table.get("height", 0)
                band_top = table_top + table_height * 0.2
                band_bottom = table_top + table_height * 0.8
                centers = [row.get("center") for row in matched]
                if not any(
                    isinstance(center, (int, float)) and band_top <= center <= band_bottom
                    for center in centers
                ):
                    print(
                        f"BAD|{label}：跳回日志后 {cost_top_clock!r} 不在表格可见带内"
                        f"（center {centers!r}，带 {band_top:.0f}–{band_bottom:.0f}）"
                    )
                else:
                    seen_cost += 1
                    print(
                        f"OK|{label}：点最贵行跳回「日志视图」，{cost_top_clock!r} 落在表格可见带内"
                        f"（表高 {table_height:.0f}px，行中心 {centers[0]:.0f}px）"
                    )

    # 「第二批十功能」（Round DD）：用量页新面板只判与窗口宽度无关的事实。
    if label in ("用量总览", ROUND_EE_YEAR_LABEL, ROUND_EE_TIMELINE_LABEL):
        ee = data.get("roundee") or {}
        problems = []
        if label == "用量总览" and not ee.get("present"):
            pass
        elif label == "用量总览":
            trend = ee.get("trend") or {}
            if not isinstance(trend, dict):
                problems.append("趋势叠层不在场（data-probe='trend-overlay'）")
            else:
                # 真机夹具可能只有 7 天：此时图例如实写「缺历史」，均线/外推可以
                # 为 0——不能把「数据不足」当成「叠层没画」。
                legend = trend.get("legend") or ""
                if not legend:
                    problems.append("趋势图例为空")
                elif "▲＝异常日" not in legend:
                    problems.append(f"趋势图例缺异常日说明（实测 {legend!r}）")
                if trend.get("ma") == 1 and "7 天移动平均" not in legend:
                    problems.append(f"画了均线但图例没说明（实测 {legend!r}）")
                if trend.get("forecast") == 1 and "按最近 14 天外推" not in legend:
                    problems.append(f"画了外推但图例没说明（实测 {legend!r}）")
                if trend.get("ma") != 1 and "均线需要" not in legend and "没有消耗" not in legend:
                    problems.append(f"均线缺失且图例没说明原因（实测 {legend!r}）")
            if (ee.get("sparklines") or 0) < ROUND_EE_MIN_SPARKLINES:
                problems.append(f"火花线 {ee.get('sparklines')!r} 条，期望 ≥{ROUND_EE_MIN_SPARKLINES}")
            fresh = ee.get("freshness") or {}
            # 首次扫描未完成时徽章按设计写「刷新中…」（有上次扫描则带上次时刻）——
            # 真机加夹具后扫描偶有跨过截图时刻的情况，两种合法态都接受。
            if not re.match(
                r"^(数据截至 \d{2}:\d{2}（(刚刚|\d+ 分钟前)）|刷新中…(（上次 \d{2}:\d{2}）)?)$",
                fresh.get("text") or "",
            ):
                problems.append(
                    f"新鲜度文案 {fresh.get('text')!r}，期望「数据截至 HH:MM（N 分钟前）」或扫描中的「刷新中…」"
                )
            if not fresh.get("state"):
                problems.append("新鲜度没有 data-state")
            csv = ee.get("csv") or {}
            if csv.get("projects") != "导出 CSV" or csv.get("models") != "导出 CSV":
                problems.append(f"CSV 入口 {csv!r}，期望两枚「导出 CSV」")
            if not problems:
                seen_roundee_usage += 1
        elif label == ROUND_EE_YEAR_LABEL and not ee.get("annual"):
            pass
        elif label == ROUND_EE_YEAR_LABEL:
            annual = ee.get("annual") or {}
            if not isinstance(annual, dict):
                problems.append("年报根节点不在场（data-probe='year-report'）")
            else:
                if annual.get("regions") != ROUND_EE_YEAR_REGIONS:
                    problems.append(
                        f"年报 region {annual.get('regions')!r} 块，期望 {ROUND_EE_YEAR_REGIONS}"
                    )
                names = annual.get("region_names") or []
                if not any("总量" in str(n) for n in names):
                    problems.append(f"年报六卡里没有总量卡（实测 {names!r}）")
                if annual.get("range_tablist"):
                    problems.append("年报档不该有「时间范围」tablist")
                if annual.get("export_snapshot"):
                    problems.append("年报档不该有「导出用量快照」按钮")
                if "全部" not in (annual.get("text") or ""):
                    problems.append(f"年报文本没有扫描进度（实测 {(annual.get('text') or '')[:60]!r}）")
                if not problems:
                    seen_roundee_year += 1
        elif not ee.get("timeline"):
            pass
        else:
            timeline = ee.get("timeline") or {}
            rect = timeline.get("rect") or {}
            if not isinstance(rect, dict) or not isinstance(rect.get("width"), (int, float)):
                problems.append("时间轴滑块不在场（data-probe='timeline-track'）")
            else:
                if rect["width"] < ROUND_EE_TIMELINE_MIN_WIDTH:
                    problems.append(f"时间轴宽 {rect['width']:.0f}px，低于 {ROUND_EE_TIMELINE_MIN_WIDTH}px")
                if not (24 <= rect.get("height", 0) <= 400):
                    problems.append(f"时间轴高 {rect.get('height')!r}px，期望 24–400")
                if timeline.get("min") != "0" or timeline.get("max") != "100":
                    problems.append(f"时间轴 aria 范围 {timeline.get('min')!r}–{timeline.get('max')!r}")
                try:
                    timeline_value = int(timeline.get("now"))
                except (TypeError, ValueError):
                    timeline_value = None
                if timeline_value is None or not (0 <= timeline_value <= 100):
                    problems.append(f"时间轴 aria-valuenow {timeline.get('now')!r}，期望 0–100")
                if "条记录" not in (timeline.get("text") or ""):
                    problems.append(f"时间轴读数 {timeline.get('text')!r} 里没有「条记录」")
                if not problems:
                    seen_roundee_timeline += 1
        if problems:
            for problem in problems:
                print(f"BAD|{label}：{problem}")
        else:
            print(f"OK|{label}：Round EE 读数与几何成立")

    if label == ROUNDDD_CLICK_LABEL:
        dd = data.get("rounddd") or {}
        if dd.get("present") is not True:
            print(f"BAD|{label}：用量页根节点不在场（data-probe='usage-page'）")
        else:
            dd_problems = []
            compare = dd.get("compare") or {}
            if compare.get("selects") != ROUNDDD_COMPARE_SELECTS:
                dd_problems.append(
                    f"会话对比的 select 数 {compare.get('selects')!r}，期望 {ROUNDDD_COMPARE_SELECTS}"
                )
            summary = compare.get("summary") or ""
            if not re.search(r"差得最多|没有明显差异|没有 token 读数", summary):
                dd_problems.append(f"会话对比摘要没读出来（{summary!r}）")
            radar = dd.get("radar") or {}
            radar_rect = radar.get("rect") or {}
            if not (
                abs(radar_rect.get("width", 0) - ROUNDDD_RADAR_SIDE) <= 1
                and abs(radar_rect.get("height", 0) - ROUNDDD_RADAR_SIDE) <= 1
            ):
                dd_problems.append(
                    f"雷达 {radar_rect.get('width')}×{radar_rect.get('height')}px，"
                    f"期望 {ROUNDDD_RADAR_SIDE}×{ROUNDDD_RADAR_SIDE}"
                )
            if (radar.get("axes") or 0) < 5:
                dd_problems.append(f"雷达轴 {radar.get('axes')!r} 条，期望至少 5")
            habits = dd.get("habits") or {}
            if habits.get("cells") != ROUNDDD_HABIT_CELLS:
                dd_problems.append(f"工作习惯 {habits.get('cells')!r} 格，期望 {ROUNDDD_HABIT_CELLS}")
            if not (habits.get("text") or "").strip():
                dd_problems.append("工作习惯没有读数文本")
            gantt = dd.get("gantt") or {}
            rows_n = gantt.get("rows")
            if not isinstance(rows_n, int) or not (1 <= rows_n <= ROUNDDD_GANTT_MAX_ROWS):
                dd_problems.append(f"甘特 {rows_n!r} 行，期望 1–{ROUNDDD_GANTT_MAX_ROWS}")
            if not gantt.get("first") or not gantt.get("last"):
                dd_problems.append("甘特首/末行没有 aria-label")
            equiv = dd.get("equivalents") or {}
            if equiv.get("expanded") is None:
                dd_problems.append("换算开关没有 aria-expanded")
            if dd_problems:
                for problem in dd_problems:
                    print(f"BAD|{label}：{problem}")
            else:
                seen_rounddd += 1
                print(
                    f"OK|{label}：对比 select {compare.get('selects')} 个，"
                    f"雷达 {radar_rect.get('width'):.0f}×{radar_rect.get('height'):.0f}px / {radar.get('axes')} 轴，"
                    f"习惯 {habits.get('cells')} 格，甘特 {rows_n} 行，"
                    f"换算 aria-expanded={equiv.get('expanded')}（换模/健康两 tab 不在默认档，由 e2e 覆盖）"
                )

    # 「第五批十功能」（Round GG）：故事线 / 项目季节 / 筛选栏。
    if label in (GG_STORY_LABEL, GG_CARDS_LABEL, GG_QUERY_LABEL):
        gg = data.get("roundgg") or {}
        if gg.get("present") is not True:
            print(f"BAD|{label}：用量页/筛选栏的 Round GG 事实不在场")
        else:
            gg_problems = []
            if label == GG_STORY_LABEL:
                story = gg.get("story") or {}
                rows_n = story.get("rows")
                if not isinstance(rows_n, int) or rows_n < ROUNDGG_STORY_MIN_ROWS:
                    gg_problems.append(
                        f"故事线 {rows_n!r} 天，期望至少 {ROUNDGG_STORY_MIN_ROWS} 天"
                    )
                first = story.get("first") or ""
                if not re.match(r"^\d{2}-\d{2}", first):
                    gg_problems.append(f"故事线首行没有日期前缀（{first!r}）")
                detail_items = story.get("detail_items")
                if not isinstance(detail_items, int) or detail_items < 1:
                    gg_problems.append(
                        f"展开后的当天清单 {detail_items!r} 条，期望至少 1"
                    )
            elif label == GG_CARDS_LABEL:
                cards = gg.get("cards") or {}
                if not isinstance(cards.get("count"), int) or cards["count"] < ROUNDGG_CARD_MIN:
                    gg_problems.append(
                        f"项目卡片 {cards.get('count')!r} 张，期望至少 {ROUNDGG_CARD_MIN}"
                    )
                seasons = gg.get("seasons") or {}
                # Issue #348：只有两季以上才画条，单季整条不渲染（四季文字仍在）。
                # 逐卡对账，两种形态各自守：单季画条会读成 25%，多季不画条则是
                # 比例图消失——不能笼统改成「条数 ≥ 0」把后者一起放走。
                season_cards = seasons.get("cards") or []
                single_season_cards = 0
                multi_season_cards = 0
                for entry in season_cards:
                    if not isinstance(entry, dict):
                        continue
                    text = entry.get("text")
                    if not text:
                        continue
                    # 视觉审计后改为四季占比全量可见（空季写「无记录」）：
                    # `Q1 12% · Q2 30% · Q3 无记录 · Q4 58%`。
                    if not re.match(r"^Q1 .+ · Q2 .+ · Q3 .+ · Q4 .+$", text):
                        gg_problems.append(f"季节文案不是四季占比（{text!r}）")
                        continue
                    active = [
                        part for part in text.split(" · ") if not part.endswith("无记录")
                    ]
                    if len(active) >= 2:
                        multi_season_cards += 1
                        if entry.get("hasBar") is not True:
                            gg_problems.append(
                                f"多季项目（{text!r}）没有季节条——两季以上必须画"
                            )
                        elif entry.get("quarters") != str(ROUNDGG_SEASON_QUARTERS):
                            gg_problems.append(
                                f"季节条 data-quarters={entry.get('quarters')!r}，"
                                f"期望 {ROUNDGG_SEASON_QUARTERS}"
                            )
                    elif len(active) == 1:
                        single_season_cards += 1
                        if entry.get("hasBar") is True:
                            gg_problems.append(
                                f"单季项目（{text!r}）画了季节条——单季 100% 会读成 25%"
                            )
                    else:
                        gg_problems.append(f"季节文案没有任何有数据的季（{text!r}）")
                if single_season_cards + multi_season_cards == 0:
                    gg_problems.append("没有任何项目卡片带四季文案")
                # 条的总数必须等于多季卡数：单季不画、多季必画，两头都守住。
                if seasons.get("count") != multi_season_cards:
                    gg_problems.append(
                        f"季节条 {seasons.get('count')!r} 条 ≠ 多季卡片 "
                        f"{multi_season_cards} 张（单季不画条）"
                    )
                if len(seasons.get("texts") or []) != single_season_cards + multi_season_cards:
                    gg_problems.append(
                        f"季节文案 {len(seasons.get('texts') or [])} 条 ≠ 有季节的卡片 "
                        f"{single_season_cards + multi_season_cards} 张"
                    )
            else:
                query = gg.get("query") or {}
                if query.get("expanded") != "true":
                    gg_problems.append(f"筛选栏 aria-expanded={query.get('expanded')!r}，期望 'true'")
                fields = query.get("fields")
                if not isinstance(fields, int) or fields < ROUNDGG_QUERY_FIELDS_MIN:
                    gg_problems.append(
                        f"筛选栏原生 select {fields!r} 个，期望至少 {ROUNDGG_QUERY_FIELDS_MIN}"
                    )
                head = query.get("head") or ""
                if "筛选" not in head:
                    gg_problems.append(f"筛选栏标题没有「筛选」（{head!r}）")
            if gg_problems:
                for problem in gg_problems:
                    print(f"BAD|{label}：{problem}")
            else:
                seen_roundgg += 1
                print(f"OK|{label}：Round GG 事实通过（故事线/季节/筛选栏）")

    # 「实时脉搏」（Issue #203 / Round W）：几何事实全在 facts.pulse（应用侧只
    # 收集事实，阈值与判定在这里）。三步各有各的账：
    #   ① 「脉搏」——脉搏根在场、横向不溢出、5 个窗口读数与键序、60 根速率柱
    #      （进行中恰好 1 根）、活跃会话行的三档新近度与字形阶梯（12 / 8 / 4，
    #      量 offsetHeight）、上下文曲线与参考带（夹具的 live 档给了 3 次自动压缩）；
    #   ② 「悬浮」——浮窗细头在场且拖动声明是 `"deep"`、非浮窗页头收起，
    #      同时判「窗口真的缩到紧凑档了吗」；
    #   ③ 退出浮窗——细头离场、非浮窗页头回来。
    if label in (PULSE_LABEL, PULSE_FLOAT_LABEL, PULSE_FLOAT_EXIT_LABEL):
        pulse = data.get("pulse") or {}
        if pulse.get("page") is not True:
            print(f"BAD|{label}：脉搏根节点不在场（data-probe='pulse-page'）——标签页没切过去，或整块没渲染")
        elif label == PULSE_LABEL:
            problems = []
            # 四态：夹具给了会话，这一拍必然拿到数据 → fresh。读到别的档说明
            # 「这一拍没跑通」（error / stale）或「会话没被发现」（empty）。
            if pulse.get("state") != "fresh":
                problems.append(f"根节点 data-state={pulse.get('state')!r}，期望 'fresh'（夹具里有会话，读到别的档说明这拍没跑通）")
            container = pulse.get("container") or {}
            csw, ccw = container.get("scrollWidth"), container.get("clientWidth")
            if isinstance(csw, int) and isinstance(ccw, int):
                if csw > ccw + 1:
                    problems.append(f"脉搏根节点横向溢出（scrollWidth {csw} > clientWidth {ccw}）")
            else:
                problems.append("脉搏根节点的滚动几何缺失")
            if pulse.get("head_present") is not True:
                problems.append("非浮窗页头不在场（data-probe='pulse-head'）")
            if (pulse.get("float_head") or {}).get("present") is not False:
                problems.append("主窗口里出现了浮窗细头——浮窗态泄漏到常规窗口")
            readouts = pulse.get("window_readouts") or {}
            if readouts.get("count") != len(PULSE_READOUT_KEYS):
                problems.append(
                    f"5 小时窗口读数 {readouts.get('count')!r} 个，期望 {len(PULSE_READOUT_KEYS)} 个"
                )
            if readouts.get("keys") != PULSE_READOUT_KEYS:
                problems.append(
                    f"读数键序 {readouts.get('keys')!r}，期望 {PULSE_READOUT_KEYS}"
                )
            bars = pulse.get("rate_bars") or {}
            if bars.get("count") != PULSE_RATE_BARS:
                problems.append(f"速率柱 {bars.get('count')!r} 根，期望 {PULSE_RATE_BARS}（60 分钟每分钟一根）")
            if bars.get("partial") != 1:
                problems.append(
                    f"进行中的柱子 {bars.get('partial')!r} 根，期望恰 1 根（data-partial='true'）"
                )
            rows = pulse.get("session_rows") or {}
            row_count = rows.get("count")
            recencies = rows.get("recencies") or []
            if not isinstance(row_count, int) or row_count < 1:
                problems.append(f"活跃会话行一行都没有（count={row_count!r}）——夹具里明明有会话")
            unknown = [r for r in recencies if r not in PULSE_TICK_HEIGHTS]
            if unknown:
                problems.append(f"新近度出现未识别的档位 {unknown!r}（只应有 live / recent / idle）")
            # 三档齐全：夹具特意摆出 now / now−8min / now−40min 三个会话，缺档就说明
            # 新近度算错了（或者活跃集合的窗口不对），而不是「数据不够」。
            missing_tiers = [tier for tier in PULSE_TICK_HEIGHTS if tier not in recencies]
            if missing_tiers:
                problems.append(
                    f"三档新近度不全（缺 {'、'.join(missing_tiers)}；实测 {recencies!r}）——夹具摆了三个档位各一个会话"
                )
            ticks = pulse.get("session_ticks") or []
            if len(ticks) != row_count:
                problems.append(f"字形高度事实只有 {len(ticks)} 条，与 {row_count!r} 行对不上")
            for tick in ticks:
                recency = tick.get("recency")
                expected = PULSE_TICK_HEIGHTS.get(recency)
                height = tick.get("offsetHeight")
                if expected is None:
                    continue
                if height != expected:
                    problems.append(
                        f"{recency} 档字形高 {height!r}px，期望 {expected}px（offsetHeight，不含心跳的 transform）"
                    )
            curve = pulse.get("context_curve") or {}
            if curve.get("present") is not True:
                problems.append("上下文曲线 SVG 不在场（data-probe='pulse-context-curve'）")
            else:
                try:
                    samples = int(curve.get("sample_count"))
                except (TypeError, ValueError):
                    samples = -1
                if samples < 2:
                    problems.append(
                        f"上下文曲线样本数 {curve.get('sample_count')!r} < 2（live 档夹具给了 8 条带用量的记录，至少连得成一条线）"
                    )
                if curve.get("band") is not True:
                    problems.append(
                        "参考带不在场（pulse-context-band）——live 档夹具给了 3 次自动压缩，n≥3 时必须画"
                    )
                # 断崖计数：它在窗口内压缩次数与实画条数之间对账——少了说明压缩事件
                # 在索引平移时被吃掉（曲线看似正常却漏了断崖），多了说明同一次压缩
                # 被画了两遍。锚点是 `data-probe='pulse-context-cliff'`。
                cliffs = curve.get("cliffs")
                if cliffs != PULSE_CONTEXT_CLIFFS:
                    problems.append(
                        f"上下文断崖 {cliffs!r} 条，期望 {PULSE_CONTEXT_CLIFFS}"
                        "（live 档夹具的 3 次自动压缩都落在 40 个样本窗口内）"
                    )
            if problems:
                for problem in problems:
                    print(f"BAD|{label}：脉搏——{problem}")
            else:
                seen_pulse += 1
                print(
                    f"OK|{label}：脉搏四个面板齐全（{row_count} 行会话，"
                    f"{len(PULSE_READOUT_KEYS)} 个窗口读数，{bars.get('count')} 根速率柱其中 1 根进行中，"
                    f"上下文 {curve.get('sample_count')} 个样本 + 参考带 + {cliffs} 条断崖），"
                    f"根节点无横向溢出，"
                    f"三档字形高度 = {PULSE_TICK_HEIGHTS['live']}/{PULSE_TICK_HEIGHTS['recent']}/{PULSE_TICK_HEIGHTS['idle']}px"
                )
        elif label == PULSE_FLOAT_LABEL:
            problems = []
            float_head = pulse.get("float_head") or {}
            if float_head.get("present") is not True:
                problems.append("浮窗细头不在场（data-probe='pulse-float-head'）——顶栏没换成细头")
            elif float_head.get("drag_region") != "deep":
                problems.append(
                    f"细头的 data-tauri-drag-region={float_head.get('drag_region')!r}，期望 'deep'"
                    "（裸属性是 self-only 语义，只有 'deep' 才会让子元素上的点击冒泡成拖动）"
                )
            if pulse.get("head_present") is True:
                problems.append("浮窗态下非浮窗页头还在场——顶栏没有收起")
            viewport = data.get("viewport") or {}
            width = viewport.get("width")
            if isinstance(width, (int, float)) and width <= PULSE_COMPACT_MAX_WIDTH:
                container = pulse.get("container") or {}
                csw, ccw = container.get("scrollWidth"), container.get("clientWidth")
                if not isinstance(csw, int) or not isinstance(ccw, int):
                    problems.append("紧凑档下脉搏根节点的滚动几何缺失")
                elif csw > ccw + 1:
                    problems.append(f"紧凑档（{width:.0f}px）下脉搏横向溢出（scrollWidth {csw} > clientWidth {ccw}）")
            if problems:
                for problem in problems:
                    print(f"BAD|{label}：浮窗细头——{problem}")
            else:
                seen_pulse += 1
                if isinstance(width, (int, float)) and width <= PULSE_COMPACT_MAX_WIDTH:
                    print(f"OK|{label}：浮窗细头在场、拖动声明为 'deep'、顶栏收起，紧凑档（{width:.0f}px）无横向溢出")
                else:
                    print(
                        f"OK|{label}：浮窗细头在场、拖动声明为 'deep'、顶栏收起"
                    )
                    print(
                        f"NOTE|{label}：窗口宽度仍是 {width!r}px（未缩到 420 紧凑档）——"
                        "脉搏页头的「悬浮」只切了布局状态，没调 plugin:float|enter，"
                        "所以紧凑档的横向不溢出不在这条路径上；它由 e2e 的 420px 视口覆盖"
                    )
        else:
            problems = []
            float_head = pulse.get("float_head") or {}
            if float_head.get("present") is True:
                problems.append("退出浮窗后细头还在场（data-probe='pulse-float-head'）")
            if pulse.get("head_present") is not True:
                problems.append("退出浮窗后非浮窗页头没有回来（顶栏仍缺席）")
            if problems:
                for problem in problems:
                    print(f"BAD|{label}：退出浮窗——{problem}")
            else:
                seen_pulse += 1
                print(f"OK|{label}：退出浮窗后细头离场、顶栏恢复")

    # 用量快照导出入口（Round S / #149）：这一步只判「入口在真机上真的渲染、
    # 真的可点」。**刻意不点它**——点了会弹系统保存对话框，探针驱动不了那一步
    # （同归档导入的限制）；快照内容层由单测与 e2e 覆盖，两边共用同一个生成器。
    if label == "视图=用量":
        snapshot = data.get("snapshot_export")
        if not isinstance(snapshot, dict):
            print(f"BAD|{label}：没有找到用量快照导出入口——按钮没渲染，或锚点被改名")
        else:
            rect = snapshot.get("rect") or {}
            label_text = snapshot.get("label") or snapshot.get("text") or ""
            problems = []
            if snapshot.get("disabled") is True:
                problems.append(
                    "按钮处于禁用态（取探针时不该禁用；"
                    f"pending={snapshot.get('pending')!r}，"
                    f"scanning={snapshot.get('scanning')!r}，"
                    f"exporting={snapshot.get('exporting')!r}，"
                    f"progress={snapshot.get('progressText')!r}）"
                )
            if "快照" not in label_text:
                problems.append(f"可访问名里没有「快照」（实测 {label_text!r}）")
            width, height = rect.get("width"), rect.get("height")
            if not isinstance(width, (int, float)) or not isinstance(height, (int, float)):
                problems.append("按钮矩形缺失")
            elif width < 1 or height < 1:
                problems.append(f"按钮尺寸为零（{width}×{height}）")
            # 同一行还有扫描进度文本：两者不许压字。窄视口允许换行，所以判的是
            # 「矩形不相交」而不是「按钮一定在右边」——把布局自由度留给样式，
            # 把不变量（不重叠）留给门禁。
            progress = snapshot.get("progressRect")
            if isinstance(progress, dict) and all(
                isinstance(v, (int, float))
                for v in (progress.get("x"), progress.get("y"), progress.get("width"), progress.get("height"))
            ) and isinstance(width, (int, float)) and isinstance(height, (int, float)):
                overlap_x = min(rect.get("x", 0) + width, progress["x"] + progress["width"]) - max(
                    rect.get("x", 0), progress["x"]
                )
                overlap_y = min(rect.get("y", 0) + height, progress["y"] + progress["height"]) - max(
                    rect.get("y", 0), progress["y"]
                )
                if overlap_x > 1 and overlap_y > 1:
                    problems.append(
                        f"按钮与扫描进度文本重叠（横 {overlap_x:.0f}px × 纵 {overlap_y:.0f}px）"
                    )
            if problems:
                for problem in problems:
                    print(f"BAD|{label}：用量快照入口——{problem}")
            else:
                print(
                    f"OK|{label}：用量快照入口在真机上可点"
                    f"（{width:.0f}×{height:.0f}px，可访问名「{label_text}」）"
                    "；不点它——系统保存对话框探针驱动不了，内容层由单测与 e2e 覆盖"
                )

    prev_label = label

if coverage and seen_gauge == 0:
    print("BAD|视图覆盖：没有任何视图产出表盘几何——用量总览没被覆盖")
if coverage and seen_table == 0:
    print("BAD|视图覆盖：没有任何视图产出记录表几何——日志表没被覆盖")
if coverage and seen_rows == 0:
    print("BAD|视图覆盖：没有任何视图产出会话行几何——会话列表没被覆盖")
if coverage and seen_billing == 0:
    print("BAD|视图覆盖：没有任何视图产出计费窗口几何——限额区没被覆盖")
if coverage and seen_usage_panels == 0:
    print("BAD|视图覆盖：没有任何视图产出三块用量面板的标题——用量页下半屏没被覆盖")
if coverage and seen_census == 0:
    print("BAD|视图覆盖：没有任何视图产出工具普查面板的锚点——「工具与 Skill」面板没被覆盖")
if coverage and seen_context == 0:
    print("BAD|视图覆盖：没有任何视图产出上下文曲线几何——上下文标签页没被覆盖")
if coverage and seen_error == 0:
    print("BAD|视图覆盖：没有任何视图产出错误档几何——「错误」分段没被覆盖")
if coverage and seen_changes == 0:
    print("BAD|视图覆盖：没有任何视图产出改动档几何——「改动」标签页没被覆盖")
if coverage and seen_calendar == 0:
    print("BAD|视图覆盖：没有任何视图产出消耗日历几何——日历面板没被覆盖")
if coverage and seen_insights == 0:
    print("BAD|视图覆盖：没有任何视图产出一年洞察的锚点——洞察句没被覆盖")
if coverage and seen_pulse == 0:
    print("BAD|视图覆盖：没有任何视图产出脉搏的几何事实——「脉搏」档没被覆盖")
if coverage and seen_monitor_console == 0:
    print("BAD|视图覆盖：没有任何视图产出监控台的几何事实——「监控台」档没被覆盖")
if coverage and seen_milestones == 0:
    print("BAD|视图覆盖：没有任何视图产出里程碑的几何事实——「里程碑」档没被覆盖")
if coverage and seen_cost == 0:
    print("BAD|视图覆盖：没有任何视图产出会话账单的几何事实——「账单」标签页没被覆盖")
if coverage and seen_roundii_workday == 0:
    print("BAD|视图覆盖：工作日对照一次都没画出两行——实验室档夹具/渲染没被覆盖")
if coverage and seen_roundii == 0:
    print("BAD|视图覆盖：没有任何视图产出 Round II 的事实——形状/工作日/多选/画像没被覆盖")
if coverage and seen_roundgg == 0:
    print("BAD|视图覆盖：没有任何视图产出 Round GG 的事实——故事线/季节/筛选栏没被覆盖")
if coverage and seen_roundhh == 0:
    problems.append("Round HH（第六批）的事实一条都没收到：/repo/hh-alpha 与用量视图的探针没落盘")
if coverage and seen_rounddd == 0:
    print("BAD|视图覆盖：没有任何视图产出第二批十功能的几何事实——用量页新面板没被覆盖")
if coverage and seen_roundcc == 0:
    print("BAD|视图覆盖：没有任何视图产出 Round CC 新面板的事实——用量页新面板没被覆盖")
if coverage and seen_roundee_usage == 0:
    print("BAD|视图覆盖：没有任何视图产出 Round EE 的用量页事实——趋势叠层没被覆盖")
if coverage and seen_roundee_year == 0:
    print("BAD|视图覆盖：没有任何视图产出年报事实——「年报」档没被覆盖")
if coverage and seen_roundee_timeline == 0:
    print("BAD|视图覆盖：没有任何视图产出时间轴事实——「时间轴」档没被覆盖")
if coverage and seen_replay == 0:
    print("BAD|视图覆盖：没有任何视图产出重放的几何事实——「重放」标签页没被覆盖")
if coverage and seen_float_enter == 0:
    print("BAD|视图覆盖：没有进入浮窗的 viewport 断言——「悬浮」步骤没被覆盖")
if coverage and seen_float_exit == 0:
    print("BAD|视图覆盖：没有退出浮窗的 viewport 对账——浮窗往返几何没被覆盖")
PY
)" || PROBE_STATUS=$?

if [[ "$PROBE_STATUS" != "0" ]]; then
  bad "几何探针解析脚本异常退出（码 ${PROBE_STATUS}）"
  printf '%s\n' "$PROBE_REPORT" | sed 's/^/    /'
elif [[ -z "$PROBE_REPORT" ]]; then
  bad "几何探针没有任何输出——应用没写探针 JSON，布局不变量无从判定"
else
  while IFS='|' read -r _kind _message; do
    case "$_kind" in
      OK)   [[ -n "$_message" ]] && ok "$_message" ;;
      BAD)  [[ -n "$_message" ]] && bad "$_message" ;;
      NOTE) [[ -n "$_message" ]] && note "$_message" ;;
      *)    [[ -n "$_kind" ]] && note "$_kind" ;;
    esac
  done <<< "$PROBE_REPORT"

  # 任何一项判失败，就把**每一步探针看到的事实**打出来：哪一步没有元素、有没有
  # 记录表、escaped_text 是多少。光说「某条不变量破了」定位不了是「页面还在加载」
  # 还是「点击没生效」——#118 排查时就是缺这份事实。
  if printf '%s\n' "$PROBE_REPORT" | grep -q '^BAD|'; then
    printf '  %s——失败项诊断：每一步探针看到的事实——%s\n' "$C_YELLOW" "$C_RESET"
    while IFS='|' read -r _line; do
      printf '    %s\n' "$_line"
    done <<< "$(python3 - "${PROBE_ENTRIES[@]}" <<'PROBEDIAG'
import json, pathlib, sys

for arg in sys.argv[1:]:
    label, _, path = arg.partition("::")
    probe = pathlib.Path(path)
    if not probe.is_file():
        print(f"{label}：探针文件不存在（{probe.name}）")
        continue
    try:
        data = json.loads(probe.read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001 - 诊断，不判定
        print(f"{label}：探针无法解析（{exc}）")
        continue
    names = [el.get("name") for el in (data.get("elements") or [])]
    tables = data.get("tables") or []
    print(
        f"{label}：元素 {names or '无'}｜记录表 {'有' if tables else '无'}"
        f"｜escaped_text {data.get('escaped_text')}"
    )
PROBEDIAG
)"
  fi
fi

# ---------------------------------------------------------------------------
step "退出"
# ---------------------------------------------------------------------------
if [[ "$ALIVE" == "1" ]]; then
  # disown 见 cleanup() 处的说明：为的是不让 bash 播报作业终止。
  disown "$APP_PID" 2>/dev/null || true
  kill "$APP_PID" 2>/dev/null || true
  GONE=0
  for _ in 1 2 3 4 5; do
    sleep 1
    if ! kill -0 "$APP_PID" 2>/dev/null; then GONE=1; break; fi
  done
  if [[ "$GONE" == "1" ]]; then
    ok "收到 SIGTERM 后正常退出"
  else
    bad "SIGTERM 后 5 秒仍未退出"
    kill -9 "$APP_PID" 2>/dev/null || true
  fi
  APP_PID=""
fi

# ---------------------------------------------------------------------------
printf '\n%s──────────────────────────────────────────────%s\n' "$C_BOLD" "$C_RESET"
printf '通过 %s%d%s · 失败 %s%d%s · 跳过 %s%d%s\n' \
  "$C_GREEN" "$PASSED" "$C_RESET" \
  "$C_RED" "$FAILED" "$C_RESET" \
  "$C_YELLOW" "$SKIPPED" "$C_RESET"

if [[ ${#SKIPPED_NAMES[@]} -gt 0 ]]; then
  printf '\n%s以下检查被跳过（不算通过）：%s\n' "$C_YELLOW" "$C_RESET"
  for _n in "${SKIPPED_NAMES[@]}"; do
    printf '  • %s\n' "$_n"
  done
fi

if [[ "$FAILED" -gt 0 ]]; then
  printf '\n%s以下检查未通过：%s\n' "$C_RED" "$C_RESET"
  for _n in "${FAILED_NAMES[@]}"; do
    printf '  • %s\n' "$_n"
  done
  exit 1
fi

printf '\n%s✓ 真机 GUI 冒烟测试通过。%s\n' "$C_GREEN" "$C_RESET"
