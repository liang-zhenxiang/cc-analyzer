import { useEffect, useMemo, useState } from "react";
import { AppShell } from "./app/AppShell";
import { installTauriBridges } from "./api/tauri";
import { checkAutoArchive } from "./features/archive/autoArchive";
import type { Bridges } from "./api/types";
import { initFontScale } from "./features/settings/fontScale";
import { initContrast } from "./features/settings/contrast";
import { initAccent } from "./features/settings/accent";
import { initKiosk } from "./app/KioskMode";
import { DemoBadge } from "./demo/DemoBadge";
import { installDemoBridges } from "./demo/demoBridges";
import {
  DEMO_CHANGE_EVENT,
  installDemoModeListeners,
  isDemoMode
} from "./demo/demoMode";

// index.html 的预绘制脚本负责第一帧不闪；这里把内存 store 同步到同一档，
// 避免控件在首屏短暂显示默认 100%。
initFontScale();
// 界面对比度：解析持久化、没写过才跟随系统偏好，把结果写到根元素并同步内存 store。
initContrast();
// 强调色：与字号 / 对比度同款，先落地持久化再渲染；index.html 的预绘制负责第一帧。
initAccent();
// 大屏模式：与字号/对比度同款，先落地持久化再渲染，避免第一帧先闪一下常规外壳。
initKiosk();

/**
 * 自动归档的启动时机（Issue #427）：应用起来后等一段时间，检查一次
 * 「距上次归档是否已超过设定间隔」，是就自动跑一轮。
 *
 * 为什么是「延迟」而不是「扫描落定的回调」：会话扫描住在页面组件里
 * （`useSessions`），应用层没有现成的完成信号；启动即跑会和首屏扫描抢同一批
 * 文件。延迟 5 秒让首屏扫描先落地——未到期时本检查只读一次索引（不扫描），
 * 到期时 `runNow` 的扫描还能命中元数据缓存，额外 IO 有界。
 *
 * 演示模式不渲染本组件：演示桥是内存文件系统，真实归档不能在演示里跑。
 */
const STARTUP_AUTO_ARCHIVE_DELAY_MS = 5_000;

function StartupAutoArchive({ bridges }: { bridges: Bridges }) {
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void checkAutoArchive(bridges);
    }, STARTUP_AUTO_ARCHIVE_DELAY_MS);
    // StrictMode 会「挂载 → 清理 → 再挂载」：清掉上一枚定时器，只剩一枚；
    // 即使真的重挂载，checkAutoArchive 模块级的「本次启动已检查」闩也会兜住。
    return () => window.clearTimeout(timer);
  }, [bridges]);
  return null;
}

/**
 * 演示开关的 React 视图：初值读持久化，之后只认 `cca-demo-change`。
 *
 * 不直接订阅 enter/exit 两个命令事件——它们会先经 `installDemoModeListeners`
 * 落成持久化状态再广播 change。这样「谁改的」（引导页按钮 / 徽章退出 /
 * 将来别的入口）都不影响这里，状态只有一个来源。
 */
function useDemoMode(): boolean {
  const [demo, setDemo] = useState(isDemoMode);

  useEffect(() => {
    const sync = () => setDemo(isDemoMode());
    window.addEventListener(DEMO_CHANGE_EVENT, sync);
    return () => window.removeEventListener(DEMO_CHANGE_EVENT, sync);
  }, []);

  return demo;
}

export default function App() {
  const demo = useDemoMode();

  // 命令事件 → 持久化 → change 广播。挂在 App 上是因为入口分散在引导页、
  // 设置页和徽章里，它们只该知道「派发一个事件」。
  useEffect(() => installDemoModeListeners(), []);

  // 演示桥每次切换重建：内存文件系统不跨模式复用，退出演示后真实扫描从零开始。
  const bridges = useMemo(
    () => (demo ? installDemoBridges() : installTauriBridges()),
    [demo]
  );

  return (
    <>
      {demo ? <DemoBadge /> : null}
      {/* 真实模式下才检查自动归档：演示桥是内存文件系统，归档不能落进去。 */}
      {demo ? null : <StartupAutoArchive bridges={bridges} />}
      {/*
        key 必须跟着模式走：会话列表、用量聚合、解析缓存在模块级单例里，
        只换 bridges 而不 remount 会把真实模式的缓存带进演示界面（反过来
        也会把演示数据带出去）。remount 是这条边界的唯一可靠实现。
      */}
      <AppShell key={demo ? "demo" : "real"} bridges={bridges} />
    </>
  );
}
