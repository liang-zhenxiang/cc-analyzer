/**
 * 把控制权让回浏览器主线程。
 *
 * 为什么不能再用 `setTimeout(resolve, 0)`：WebKit 对后台 / 不可见窗口的
 * timer 有约 1 秒的节流（Chromium 的同类策略更久）。用量页每会话让出一次，
 * 31 个会话就变成 20 秒以上的纯等待——而同步解析本身只要几十毫秒。
 *
 * 这里走任务队列而不是定时器队列：
 *
 *   1. `scheduler.yield()`：有就用（它本来就是为这件事设计的）；
 *   2. 否则 `MessageChannel`：`postMessage` 投递的是一条普通任务，不受
 *      timer 节流影响。通道**复用**一个，不在每次让出时新建端口。
 *
 * 两者都不可用的环境（理论上只有残缺的测试宿主）退化为微任务：它不让出
 * 绘制，但也不会像 `setTimeout` 那样被后台节流成秒级。
 */

type SchedulerLike = { yield?: () => Promise<void> };

/** 每次让出前允许连续占用主线程的时间预算（毫秒）。 */
export const YIELD_BUDGET_MS = 8;

function schedulerYield(): (() => Promise<void>) | null {
  const scheduler = (globalThis as typeof globalThis & { scheduler?: SchedulerLike })
    .scheduler;
  const yieldFn = scheduler?.yield;
  if (typeof yieldFn !== "function") return null;
  // 保留 this：部分实现把 yield 定义在 Scheduler 原型上。
  return () => yieldFn.call(scheduler);
}

let sharedChannel: MessageChannel | null = null;
const waitingResolvers: Array<() => void> = [];

function yieldViaMessageChannel(): Promise<void> {
  if (typeof MessageChannel === "undefined") {
    // 微任务兜底：比 `setTimeout` 好——后台节流正是要绕开的东西。
    return Promise.resolve();
  }
  if (!sharedChannel) {
    sharedChannel = new MessageChannel();
    sharedChannel.port1.onmessage = () => {
      waitingResolvers.shift()?.();
    };
  }
  const channel = sharedChannel;
  return new Promise<void>((resolve) => {
    waitingResolvers.push(resolve);
    channel.port2.postMessage(null);
  });
}

export function yieldToMain(): Promise<void> {
  const fromScheduler = schedulerYield();
  if (fromScheduler) {
    try {
      return fromScheduler();
    } catch {
      // 同步抛错（例如调用上下文不允许）时退回任务队列。
    }
  }
  return yieldViaMessageChannel();
}

/**
 * 一次「连续占用主线程」的计时器：只在累计工作超过预算时才让出。
 *
 * 固定频率（每 N 行 / 每会话）在后台节流下会被放大成秒级；按时间预算
 * 则让「小会话一次都不停、大会话每 8ms 停一次」，与数据量无关。
 */
export class YieldBudget {
  private lastYieldAt: number;

  constructor(
    private readonly budgetMs: number = YIELD_BUDGET_MS,
    now: number = performance.now()
  ) {
    this.lastYieldAt = now;
  }

  /** 距离上次让出是否已经用满预算。 */
  expired(now: number = performance.now()): boolean {
    return now - this.lastYieldAt >= this.budgetMs;
  }

  /** 让出之后调用，重新开始计时。 */
  reset(now: number = performance.now()): void {
    this.lastYieldAt = now;
  }
}
