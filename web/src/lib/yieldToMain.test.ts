import { afterEach, describe, expect, it, vi } from "vitest";
import { YIELD_BUDGET_MS, YieldBudget } from "./yieldToMain";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

/** 每个用例拿一份全新的模块状态（MessageChannel 是模块级复用的）。 */
async function loadYieldToMain() {
  vi.resetModules();
  return import("./yieldToMain");
}

/** jsdom 的 MessagePort 把方法挂在实例上，`prototype` 上拿不到——用假通道观察。 */
function installFakeMessageChannel() {
  const calls = { constructed: 0, posted: 0 };
  class FakePort {
    onmessage: (() => void) | null = null;
    peer: FakePort | null = null;
    postMessage() {
      calls.posted += 1;
      const peer = this.peer;
      queueMicrotask(() => peer?.onmessage?.());
    }
    close() {}
  }
  class FakeMessageChannel {
    port1 = new FakePort();
    port2 = new FakePort();
    constructor() {
      calls.constructed += 1;
      this.port1.peer = this.port2;
      this.port2.peer = this.port1;
    }
  }
  vi.stubGlobal("MessageChannel", FakeMessageChannel);
  return calls;
}

describe("yieldToMain", () => {
  it("优先使用 scheduler.yield，并且调用后不立刻 resolve", async () => {
    const yieldSpy = vi.fn(async () => undefined);
    vi.stubGlobal("scheduler", { yield: yieldSpy });
    const { yieldToMain } = await loadYieldToMain();

    let resolved = false;
    const pending = yieldToMain().then(() => {
      resolved = true;
    });

    expect(yieldSpy).toHaveBeenCalledTimes(1);
    expect(resolved).toBe(false);
    await pending;
    expect(resolved).toBe(true);
  });

  it("没有 scheduler 时走 MessageChannel，同样不在同步阶段 resolve", async () => {
    vi.stubGlobal("scheduler", undefined);
    const calls = installFakeMessageChannel();
    const { yieldToMain } = await loadYieldToMain();

    let resolved = false;
    const pending = yieldToMain().then(() => {
      resolved = true;
    });

    expect(resolved).toBe(false);
    expect(calls.posted).toBe(1);
    await pending;
    expect(resolved).toBe(true);
  });

  it("复用同一个 MessageChannel，而不是每次让出都新建端口", async () => {
    vi.stubGlobal("scheduler", undefined);
    const calls = installFakeMessageChannel();
    const { yieldToMain } = await loadYieldToMain();

    await yieldToMain();
    await yieldToMain();

    expect(calls.constructed).toBe(1);
    expect(calls.posted).toBe(2);
  });

  it("scheduler 与 MessageChannel 都缺失时退化为微任务而不是崩溃", async () => {
    vi.stubGlobal("scheduler", undefined);
    vi.stubGlobal("MessageChannel", undefined);
    const { yieldToMain } = await loadYieldToMain();

    await expect(yieldToMain()).resolves.toBeUndefined();
  });
});

describe("YieldBudget", () => {
  it("默认预算是 8ms", () => {
    expect(YIELD_BUDGET_MS).toBe(8);
  });

  it("每满 8ms 才过期，reset 之后重新计时", () => {
    const budget = new YieldBudget(YIELD_BUDGET_MS, 0);
    expect(budget.expired(7.9)).toBe(false);
    expect(budget.expired(8)).toBe(true);

    budget.reset(100);
    expect(budget.expired(107.9)).toBe(false);
    expect(budget.expired(108)).toBe(true);
  });
});
