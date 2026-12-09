# 测试踩坑记录

> 每条都是**真实发生过的**：附现象、根因、修法与防复发手段。
> 新增踩坑时往下追加，不要把旧条目删掉——它们的价值就在于「下次别再犯」。
>
> 判断一条坑值不值得记：**它会不会换个地方再来一次？** 会，就记。

---

## 1. 测试抓到的真实缺陷：CSS 特异性压过了组件自己的样式

**现象**：端到端用例「选中会话后日志视图与树视图都能渲染」卡在点击上超时。
Playwright 报 `<span class="_groupCount_">` **拦截了指针事件**。

**为什么不是测试写错了**：用 `elementFromPoint` 直接验证过——在会话按钮的
**几何中心**取点，返回的确实是一个不属于该按钮的 `span`。

**根因**：`SessionList.module.css` 里那条会话按钮样式写成了不分对象的
`.groups button`（特异性 `0,1,1`），位置又在 `.groupToggle`（`0,1,0`）之后，
于是**静默覆盖**了折叠按钮自己的 `display: flex`。连锁反应：

1. 折叠按钮变成纵向网格，`▼`、分组名、计数被拆成三行，高度从 22px 涨到 78px
2. 它所在的 `.groupRow` 只有 38px，超出部分**溢出到下面第一条会话上**
3. 计数徽标正落在第一条会话按钮内部，而它属于折叠按钮——
   **点击被接走，触发的是分组折叠**

**修法**：把会话按钮的规则**收窄到会话行**（`.sessionRow` / `.sessionRowWithStatus`），
而不是给 `.groupToggle` 补特异性和它对抗。根因不在折叠按钮上——
`.groups button` 本来就是照着会话按钮写的，只是顺手把所有按钮都选了进去。
收窄之后，往 `.groups` 里再加按钮不会再重蹈覆辙。

**防复发**：
- 写后代选择器时问一句「这个选择器还会命中谁」
- **改 CSS 后跑端到端**。这类缺陷单元测试永远抓不到——jsdom 不做布局，
  `elementFromPoint` 也没有意义

---

## 2. bash 3.2：变量展开紧邻全角字符会解析错

**现象**：`./scripts/build-macos.sh bogus` 打印
`line 30: ARCH?: unbound variable` 并以 1 退出——而不是它设计好的
「不支持的架构：bogus（请用 x86_64 或 aarch64）」和退出码 2。

**根因**：那行写的是 `"$ARCH（请用…）"`，变量名后面**紧挨着一个全角字符**。
macOS 自带 bash 3.2 会把该多字节字符的首字节吞进变量名，于是去找一个叫
「ARCH + 半个汉字」的变量，`set -u` 下当场中止。

**bash 4+ 与 CI 的 bash 5 都不会这样解析**——所以它**只在本地 macOS 暴露**，
最容易在「本地随便跑一下就过去了」的时候漏掉。

**修法**：加花括号消歧，`"${ARCH}（…）"`。

**防复发**：`scripts/lint.sh` 第 8 项会扫出所有 `$VAR` 紧跟非 ASCII 字符的写法。
该检查**跳过整行注释**——因为说明这条规则本身就需要能写出反例。

> 这是本项目第三个「本地 / CI 表现不一致」的坑。前两个是 Windows runner 的
> 默认 shell 是 PowerShell、以及 `.ps1` 缺 UTF-8 BOM。共同教训是：
> **判据不是「本地跑通了吗」，而是「这个差异只在某个环境成立吗」。**

---

## 3. Playwright 的用例会被 vitest 捡去跑

**现象**：新增 `web/e2e/*.spec.ts` 后，`npm test` 开始报一堆看不懂的错。

**根因**：Vitest 默认的 `include` 是 `**/*.{test,spec}.?(c|m)[jt]s?(x)`，
而 Playwright 的用例也叫 `.spec.ts`。它们需要真实浏览器和一个跑着的预览服务器，
在 jsdom 里只会以一种与真实原因毫无关系的方式失败。

**修法**：在 `web/vite.config.ts` 里显式收窄：

```ts
test: { include: ["src/**/*.test.{ts,tsx}", "e2e/**/*.test.{ts,tsx}"] }
```

（`e2e/` 下确实有属于 vitest 的纯函数单测，例如给 e2e 现算期望值的
`round-gg-expectations.test.ts`——所以不是整个 `e2e/` 都排除，而是按后缀分工：
vitest 只收 `.test.*`，Playwright 只收 `.spec.*`。）

**防复发**：两套测试用同名后缀是业界惯例，冲突是必然的——
**靠显式收窄，不要靠默认值**。反方向的那次撞车见第 16 条。

---

## 4. 新增的测试目录不在类型检查范围内

**现象**：`e2e/` 与 `playwright.config.ts` 编译不过也**不会报错**，
因为 `tsconfig.json` 的 `include` 只有 `["src", "vitest.setup.ts", "vite.config.ts"]`。

**修法**：把 `e2e` 与 `playwright.config.ts` 纳入 `include`。

**连带影响**：e2e 文件要用 `node:fs` / `process.env`，于是要装 `@types/node`。
装之前先确认它不会污染应用代码——本项目应用侧用的是 `window.setTimeout`，
所以不会有 `NodeJS.Timeout` 那类问题。**换一个项目就要重新确认这一点。**

---

## 5. 手写的类型 stub 会遮蔽真实类型

**现象**：装了 `@types/node` 之后，`playwright.config.ts` 里的 `process.env`
仍然报 `Property 'env' does not exist on type '{ cwd(): string }'`。

**根因**：`web/src/node.d.ts` 手写了三个最小声明——`node:fs` 的 `readFileSync`、
`node:path` 的 `resolve`、以及 `declare const process: { cwd(): string }`。
**它把真的 `process` 类型盖掉了。**

**关键判断**：这个文件**全仓无人引用**。它是早期为了让某处能编译过而留下的，
后来用途消失但文件没删。

**修法**：直接删掉。

**防复发**：类型 stub 是「临时的」里最容易变成永久的。加了 stub 就在旁边
写清楚为什么需要它、什么时候可以删。

---

## 6. 选择器写宽了，断言会「看起来像功能坏了」

**现象**：断言「列表里有 5 条会话」，实际拿到 **6** 个元素。

**根因**：用的是 `button:has(strong)`。会话条目里有 `<strong>`（标题），
**分组折叠按钮里也有**（分组名）。于是把折叠按钮一起算进来了。

**修法**：改用 `button[title]`——会话条目带 `title={cwd ?? path}`，
这是给用户看的路径提示，语义正好，也不会误伤。

**教训**：断言失败时，**先怀疑选择器，再怀疑功能**。这次幸亏多看了一眼截图
（截图里清清楚楚是 5 条会话），否则很容易去「修」一个不存在的缺陷。

---

## 7. macOS 不让脚本自己截图

**现象**：`screencapture -x out.png` 报 `could not create image from display`，
退出码 1。所有变体（`-D 1`、`-m`、`-R`）都一样。

**根因**：不是没有显示器——`launchctl managername` 是 `Aqua`，
`who` 显示用户已登录控制台，`system_profiler` 也报了一块内置屏。
真正的原因是 **macOS 的屏幕录制权限（TCC）**：截取屏幕内容需要使用者
在「系统设置 → 隐私与安全性 → 屏幕录制」里手动勾选对应终端，
**这是安全边界，脚本无法自行申请**。

**修法（设计上的取舍，不是绕过）**：
- 真机 GUI 测试把截图当作**尽力而为**：拿不到就记为**跳过**（不计入通过），
  并打印开启方式——**不能悄悄算通过**
- 界面视觉验证走 Playwright 的截图，它截的是 Chromium 渲染结果，
  **不需要任何系统权限**，也能进 CI
- 真机那一层改为断言「应用真的跑通了链路」（见 `gui-tests.md`），
  这类证据不需要权限，而且比一张截图更硬

**防复发**：遇到「平台不允许自动化」时，**不要去找绕过安全边界的方法**，
而是重新问「我到底想验证什么」，换一种能被允许的证据。

> **补记（实测，别再试一遍）**：「进程总该能截自己的窗口吧」这个直觉**是错的**。
> 用 `dlsym` 在运行时取 `CGWindowListCreateImage`、对一个在完整 `NSApp.run()`
> 循环里绘制好的自家窗口截图，拿到的是**尺寸正确、像素全透明**（`rgba(0,0,0,0)`）的图。
> 危险之处在于它**不报错**——`if image != nil` 会通过，然后产出一张空白 PNG。
> macOS 缺权限时给的是「一个窗口形状的洞」，不是错误。
>
> **正确的出路在 2026-10-01 找到了**：不要「读屏幕」，改让 **WebKit 渲染它自己**。
> `WKWebView.createPDF` 走的是渲染管线而非截屏通道，因此完全不受 TCC 限制。
> 应用侧只需暴露一个 `gui-capture` feature（发布构建不启用），
> 由 `scripts/gui-test.sh` 驱动取图。实测产出的是真实窗口内容。
> 详见 [`gui-tests.md`](./gui-tests.md)。

---

## 8. 用 `open` 启动 .app 传不进环境变量

**现象**：想让真机测试用隔离的 `HOME`，于是 `HOME=/tmp/x open -a App.app`——
应用照旧读到了使用者真实的 `~/.claude`。

**根因**：`open` 通过 LaunchServices 启动应用，**不继承当前 shell 的环境变量**。

**修法**：直接执行 bundle 里的可执行文件：

```bash
HOME="$ISOLATED" "dist-arm64/CC Analyzer.app/Contents/MacOS/cc-analyzer"
```

Tauri 应用照样能找到自己的资源。

**为什么这条重要**：隔离失效意味着**测试会去读使用者真实的会话数据**——
那是敏感数据，踩的是项目红线，不只是测试写法问题。

---

## 9. `readonly X="$(cmd)"` 会把退出码吃掉

**现象**：shellcheck 报 SC2155；更实际的是 `mktemp` 失败时脚本会带着空路径继续跑。

**修法**：先赋值，再 `readonly`：

```bash
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/x.XXXXXX")"
readonly WORK_DIR
```

---

## 10. bash 会播报后台作业的终止，看着像失败

**现象**：测试输出里混进一行

```
./scripts/gui-test.sh: line 256: 83505 Terminated: 15   HOME=... "$BIN" ...
```

它不是失败，是 bash 在回收被 kill 的后台作业。但混在测试输出里极像失败。

**根因**：`kill` 之后若有别的命令（哪怕只是 `sleep`），bash 会趁机回收作业并播报。
紧接 `wait` 则不会——所以「kill 完立刻 wait」的写法看不出这个问题。

**修法**：**kill 之前先 `disown`**，作业表里没有它，也就没有播报。

**教训**：测试脚本的输出是要给人看的。**任何「不是失败却长得像失败」的东西
都要消掉**，否则真正的失败会被淹没。

---

## 11. 「可见的横向滚动提示」不能靠原生滚动条——macOS 是覆盖式的

**现象**：修一个「表格右端列被硬切、且看不出能横向滚」的缺陷时，先想的是给
`overflow: auto` 的容器加一套 `::-webkit-scrollbar` 样式，让它「常驻可见」。

**为什么不行**：macOS 的原生滚动条是**覆盖式**的——静止时不占位、不绘制。浏览器
的 `::-webkit-scrollbar` 样式只在**经典滚动条**上生效；在覆盖式模式下，无论怎么
配色、给多粗的 `height`，滚动条都**不进布局、不显示**。实测在 headless Chromium
里，把 `overflow-x: scroll` 甚至 `scrollbar-width` 都加上也没用：
`clientHeight === offsetHeight - 边框`，说明它压根没占位。

**修法**：要「静止可见」，就**自己渲染**一条——在溢出容器底部放一条占据布局空间的
细滚动条（轨道 `--bg-hover`、滑块 `--border-strong`），仅在 `scrollWidth > clientWidth`
时出现，滑块位置随 `scrollLeft` 走（`web/src/components/ScrollArea.tsx`）。

**防复发**：判据不是「加没加滚动条样式」，而是「它在**静止**时占不占布局空间」。
用 `offsetHeight - clientHeight` / `offsetWidth - clientWidth` 是否大于纯边框来验——
等于纯边框就说明滚动条没进布局，等于没修。

---

## 12. 用「每次渲染后同步」的 `useLayoutEffect` 驱动测量，会踩 React #185

**现象**：`ScrollArea` 最初用 `useLayoutEffect(() => { sync(); })`（**无依赖数组**，
每次渲染后都跑一遍去测量溢出、`setState` 记录滑块位置）。页面上第一次打开
「记录详情」列时，整页崩进错误边界：`Minified React error #185`（更新深度超限）。

**根因**：无依赖的 `useLayoutEffect` 里 `setState` 是经典的无限更新循环诱因。即便
加了「值没变就不换引用」的守卫，在**布局跳变**（详情面板开合使主区变窄 → 溢出状态
翻转）时，测量值与渲染出的滑块之间会来回拉锯，守卫的容差挡不住，循环到 React 上限。

**修法**：**不要**靠「每次渲染后同步一次」。改成事件驱动：
`ResizeObserver` 同时观察滚动容器**和它的内容元素**——行数 / 列宽变化改的是内容的盒子，
容器自己的盒子不变，所以两者都要观察；再叠一个 `scroll` 事件。`sync` 只在真正变化时
`setState`（值相等返回 `prev`，靠 `Object.is` 短路）。

**防复发**：写「测量 → setState」的 effect 时，先问「它在什么情况下会**每次都**改变
输出」。无依赖数组的 effect、以及会随自身渲染结果变化的测量，都是嫌疑犯。这条在
单元测试（jsdom 不做布局）里抓不到，只有真机 / e2e 打开那个布局跳变才现形。

---

## 13. 跨引擎 / 跨平台断言不了「像素相等」：border-collapse 的 1px 劈法每个引擎不一样

**现象**：Round I 给日志表立「表头与数据行等高」的断言，**连红两次 CI**
（先 `Expected <= 0.5, Received 1`，收紧带宽后 `Expected <= 1.5, Received 2`）。
同一份代码、同一份夹具，四个平台组合量出四个数（表头恒为 30）：

| 平台 | 表头 | 数据行（中位） | 差 |
| --- | --- | --- | --- |
| macOS chromium | 30 | 31 | 1 |
| macOS webkit | 30 | 31 | 1 |
| Linux chromium | 30 | 32 | 2 |
| Linux webkit | 30 | 32（整数盒 31/32/32） | 2 |

连「数据行自己的整数盒高」在 Linux webkit 下都不是同一个数——**这个差不属于代码，
属于引擎**。

**根因**：`border-collapse: collapse` 把那条 1px 分隔线在相邻行之间**劈开归属**的
方式按引擎与平台不同——数据行上下各摊半像素、表头行上面没有行可摊，于是数据行
总比表头高一点，Linux 比 macOS 多摊 1px。**没有任何 CSS 能把它抹平**，所以任何
「差值 ≤ N」的带宽要么在 Linux 上红（N < 2），要么宽到连回归都放过去。更糟的是
两个区间正好在 2 上重叠：把表头从行高地板里摘掉这个回归，在 macOS 上量出来也是
差 2（Linux 是 3）——**「差 2」既是 Linux 的正常值、也是 macOS 的回归值，单靠
像素差的带宽无法同时容纳前者并抓住后者**。

**修法（两个替代，各守一层）**：

- **声明层——CSS 不变量单测**：读样式表断言「`thead tr` 与 `tbody tr` 共用同一条
  `height: var(--row-h)` 令牌、单元格（th / td）不自带任何 `height`」——
  `web/src/features/sessions/LogView.test.tsx` 的「表格列预算与语义（CSS 不变量）」。
  把表头从那条地板里摘掉，这条单测直接红，不依赖任何引擎的排版。
- **实机层——同引擎量两次**：插一个 `height: var(--row-h)` 的探针 div，读出
  `:root` 上这条令牌**在当前引擎里的实际像素**，断言表头 ≥ 这个地板——
  `web/e2e/log-table.spec.ts` 的「数据行彼此等高，且表头吃到同一条 --row-h 地板」。
  探针与表头读的是同一份令牌，「同一个引擎里量两次」把跨引擎的边框归属差异
  抵消掉。像素差带宽只保留反方向（表头不许比数据行高太多），下界 ≥ 2，不要再收紧。

**防复发（一般规则）**：写像素相等的断言前先问一句「**两个引擎会给出同一个数吗**」
——不会就换成**几何关系**（等距、包含、可达）或**令牌同源**（两边读同一条令牌）。
`border-collapse` 的边框归属、亚像素取整、行盒计算都属此类；这类差的「正确值」
不由我们的代码决定，断言它等于断言引擎本身。

---

## 14. `reuseExistingServer` 会把**别人的**服务当成自己的 webServer

**现象**：Round W 跑全量 e2e，**308 条全红**、只有 2 条通过，报错清一色是
`locator.click / locator.fill: Test timeout of 30000ms exceeded`，而且整轮跑了
**3.5 小时**（每条都等到超时 + 重试）。单看报错毫无线索：像是应用整个没渲染。

**根因**：本机 `127.0.0.1:4173` 被**另一个项目的 Next.js dev server** 占着
（IPv6 通配绑定，已跑 4 小时）。`web/playwright.config.ts` 的
`reuseExistingServer: !process.env.CI` 会先探一次 `baseURL`：URL 有响应就直接跳过
启动自己的 webServer——于是 Playwright 把那个 Next.js 当成我们的服务，
每个用例拿到的都是一张 Next.js 错误页，任何定位器都不可能命中。

**判据（下次一眼认出来）**：

- **全红且失败面与代码无关**（跨十几个 spec 的**基础**交互，如 `fill` / `click`）；
- 报错是清一色的 30s locator 超时，**没有断言失败**；
- 直接验一把端口：

  ```bash
  curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:4173/
  curl -s http://127.0.0.1:4173/ | head -c 200   # 不是我们的 index.html 就是被别人占了
  lsof -nP -iTCP:4173 -sTCP:LISTEN
  ```

**修法与防复发**：别去杀别人的 dev server。临时用一份**换端口**的配置跑验证
（`testDir` / `globalTeardown` 要写成绝对路径，`webServer.command` 里带
`--port <空闲端口> --strictPort`、`reuseExistingServer: false`），跑完删掉。
Round W 换到 4317 后同一份代码 **5.2 分钟 310/0**。

**一般规则**：`reuseExistingServer` 的「有响应就复用」判据**不校验响应是谁**。
看到「整片超时、零断言失败」先怀疑这个，而不是怀疑刚改的代码。

---

## 15. 「全并发绿、单文件绿、一起跑红」——先怀疑并发争用，别改断言

**现象**：Round Y 跑全量 `npm --prefix web test`，**11 条失败**全落在 usage 的三个文件，
报错形态统一是 RTL 的 `waitFor` 1 秒超时（`renders the KPI readouts…` 里 KPI 仍是 `0`、
`导出快照` 系列全部点不动）。而这几个文件**本轮恰好被改过**——所以第一反应会是
「我把谁改坏了」。

**根因**：不是断言，是**并发争用**。本机 115 个 jsdom 环境并行创建，`Environment` 占了
跟踪时间的 **60%**（这一次跑出 `jsdom was created 115 times · 977.90s total`）；
`useUsageOverview` 的渐进扫描在自己的 `setTimeout` 批次里分批 publish，批次被 CPU
抢走之后 1 秒的 `waitFor` 就先到期了。同一份代码在负载低时全绿。

**三条判据（合起来能定案，缺一条都不够）**：

1. 失败的**形态**是超时而不是断言不符（`toBe(3)` 收到 `0` 与 `waitFor 超时` 是两件事）；
2. **单文件跑绿**：`npm --prefix web test -- <file>`；
3. **降并发跑全量绿**：`npx vitest run --maxWorkers 4`（Round Y 实测 **1373/115 全绿**，
   满并发是 1362/11 红）。

**怎么处置**：把降并发的跑法当成**本地推荐**写进 PR 说明，**不要**去改
`vite.config.ts` 的 `include` / 超时阈值把它掩盖掉——那会把真正的回归也一起埋掉。
先证明「零断言失败」，再说它是环境。

**一个反过来的教训**：这条坑的价值在于**它教你什么时候可以放过红色**。判据是那三条，
不是「我觉得是环境」。Round W 也踩过同一类（当时 9 条），Round Y 又踩了一次
（11 条）——同样的形态第三次出现时，别再从零排查。

---

## 16. 反过来也会发生：Playwright 把 vitest 的 `*.test.ts` 捡去跑

**现象**（2026-11-14）：新增 `web/e2e/round-gg-expectations.test.ts`（纯函数单测，
给 e2e 现算期望值用）后，本地 `npx playwright test e2e/round-gg.spec.ts` **24 条全绿**，
CI 的「端到端测试」却 **52 秒就挂**，整份日志只有一行
`TypeError: Cannot read properties of undefined (reading 'config')`。

**根因**：Playwright 的默认 `testMatch` 是
`**/*.@(spec|test).?(c|m)[jt]s?(x)`——**`.test.ts` 也在里面**。那份文件 import 的是
vitest 的 `describe` / `it` / `expect`，被 Playwright 收集后拿不到 Playwright 的测试
上下文，在**加载阶段**就崩。报错与真正的原因（后缀撞车）隔了好几层。

**为什么本地看不出来**：只跑单个 `*.spec.ts` 时 Playwright 根本不会去加载兄弟文件，
**全量或 CI 才会**。这与第 3 条是同一次撞车的两个方向：vitest 默认收 `.spec`，
Playwright 默认收 `.test`。两边都得显式收窄。

**修法**：

```ts
// web/playwright.config.ts
testIgnore: "**/*.test.{ts,tsx}"

// web/vite.config.ts（vitest）——只收 .test.*，不收 .spec.*
include: ["src/**/*.test.{ts,tsx}", "e2e/**/*.test.{ts,tsx}"]
```

**防复发**：

- 新增 `e2e/` 下的文件先问「这是给谁跑的」：Playwright 用例用 `.spec.ts`，
  vitest 单测用 `.test.ts`。
- **验收时不要只跑相关文件**。改了 e2e 配置或新加 e2e 侧文件，至少先跑
  `npx playwright test --list` 看一眼清单里有没有不该出现的文件，再跑全量。
- 判据组合：本地单文件绿 + CI/全量 52 秒内挂 + 报错是 `reading 'config'` 这类
  与代码无关的加载期异常 → 先查后缀撞车，别去读被测代码。

---

## 17. 否定式断言可以永远为真——补一条正例才发现它什么都没检验

**现象**（2026-12-03，PR #416）：`branchAttribution.test.ts` 用
`expect(hasLoneSurrogate(label)).toBe(false)` 保护「截断分支名时不切开代理对」。
它一直是绿的，但**把 `hasLoneSurrogate` 改成恒返回 `false`，这条断言照样绿**——
它只证明了「结果里没有」，从没证明检测函数真的能检出。

**修法**：在同一用例里先造一份**必然坏**的输入，断言检测器对它报 `true`，
再断言真实结果：

```ts
const naiveTail = `${prefix}…${name.slice(-18)}`;  // 天真截断会切开代理对
expect(hasLoneSurrogate(naiveTail)).toBe(true);    // 证明这条断言不是永真
expect(hasLoneSurrogate(label)).toBe(false);       // 被测实现
```

**防复发**：

- 看到 `toBe(false)` / `not.toThrow()` / `toEqual([])` 这类**否定式断言**，先问
  一句：「把被测函数改坏（恒返回 false / 空数组 / 什么都不做），这条测试还绿
  吗？」还绿就说明它没测到东西。
- 计数类断言同理：先用一份已知数量的夹具证明计数函数会给出非零值，再断言真实
  结果。否则「扫了 0 个文件也算通过」这类空转会在全绿里躺很久。
- 这类测试**本地和 CI 都是绿的**，改坏实现也不会有人发现——只有写测试时那一问
  能抓住它，没有自动化门禁能替你发现。

---

## 18. e2e 在负载下抖动：先看失败点落在 `openLab` 还是断言上

**现象**（2026-12-09，Issue #460）：`project-flow.spec.ts` 的 WebKit 用例间歇失败，
每次失败的用例都不一样：

- 本机按默认 6 workers 跑 `--repeat-each=5`：3 条失败，**全部停在 `openLab` 的
  `getByRole("tab").click()`**，trace 里是清一色的
  `waiting for element to be visible, enabled and stable`，30 秒没等到；
- CI（2 workers）失败的是键盘用例：`data-ribbon-cursor-day` 在 10 秒内 24 次读取
  全是 `null`，而焦点环已经渲染——说明 `handleFocus` 执行了、游标随后被清掉。

**两个根因，不要混为一谈**：

1. **帧停摆让 Playwright 的可操作性检查超时**。`click` 的「stable」要求元素连续
   两帧包围盒不变；WebKit 在 CPU 被并行 worker 抢满时帧率会掉到几秒一帧，
   静态顶栏按钮也可能等十几秒才「稳定」（实测首次点击 5.4s，第二次 30s 内没等到）。
   修法是给这个 spec 局部放宽预算（`test.describe.configure({ timeout: 90_000 })`，
   本轮实测最长 55s），并把扫描/首屏的就绪等待提到 30s——**不要动全局超时**。
2. **聚焦滚入视口会派发多条迟到 scroll**。键盘用例用 Tab 遍历到图表，页面逐段
   滚动；WebKit 在负载下会把前一个焦点元素的 scroll 事件压到图表 focus 之后
   才送达。产品侧的「聚焦守卫只吞第一条 scroll」于是被前一条消耗掉，第二条把
   刚立起来的游标清掉。修法是守卫保持到**用户滚动意图**（wheel / touchmove /
   pointerdown / PageUp·PageDown）为止，并按滚动位置识别「指针进入前已落地的
   迟到事件」（位置没变就忽略）。

**判据**：

- 失败形态是**超时 / 属性为 null**，不是数值断言不符（后者才更像真的算错）；
- 同一份代码重跑可过，失败点在多个用例间漂移；
- 用 `--workers=2`（CI 同款）复现不出时，用默认并发加压——但也别把加压结果
  当成产品回归：先读 trace 的失败动作行。

**防复发**：新增依赖几何/焦点的 e2e 时，先给交互一个**可观察的就绪信号**
（本轮加了 `data-ribbon-ready`，量到真实容器宽度后才出现），而不是「元素可见
就点」。产品竞态要在组件单测里补一条「多条 scroll / 迟到 scroll」的用例，
只靠 e2e 重复跑无法稳定证明修好了。
