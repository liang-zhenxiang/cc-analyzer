/**
 * 会话原文读取的小窗口预取（Issue #518）。
 *
 * 用量页逐会话处理时，当前会话的解析（`parseJsonlTextAsync`）会占用主线程；
 * 如果等解析完才读下一个文件，读取与解析就只能串行。这里按原顺序提前发起
 * 后面少量会话的 `readText`，让读取与解析重叠，同时严格限制在途读取数：
 * 最多 `windowSize` 个（默认 2），不会把大量大文件同时拉进内存。
 *
 * 契约：
 * - 只为调用方声明 `needsRead[index] === true` 的会话发起读取（缓存命中不读盘）；
 * - 消费端按索引 `ensure(i) -> readerFor(i)() -> release(i)` 使用，顺序由调用方保证；
 * - 预取 Promise 失败不会逃逸成未处理拒绝（调用方消费时仍会收到该拒绝）；
 * - `stop()` 后不再发起新读取，迟到的结果由调用方忽略。
 */

/** 在途读取上限（当前会话 + 后面的会话共享这个窗口）。 */
export const SESSION_READ_PREFETCH_WINDOW = 2;

export type SessionReadPrefetcher = {
  /** 推进到当前索引：在上限内发起当前及后续需要读盘的会话。 */
  ensure(index: number): void;
  /** 返回该索引的读取函数；命中预取时复用同一个 Promise，否则按需调用 readText。 */
  readerFor(index: number): () => Promise<string>;
  /** 当前索引处理完（成功或失败）后释放槽位，允许窗口向前推进。 */
  release(index: number): void;
  /** 终止预取：不再发起新读取，并丢弃尚未消费的槽位引用。 */
  stop(): void;
};

export function createSessionReadPrefetcher(
  paths: readonly string[],
  needsRead: readonly boolean[],
  readText: (path: string) => Promise<string>,
  windowSize: number = SESSION_READ_PREFETCH_WINDOW
): SessionReadPrefetcher {
  const limit = Math.max(1, Math.floor(windowSize));
  const slots = new Map<number, Promise<string>>();
  let nextIndex = 0;
  let stopped = false;

  const start = (index: number): void => {
    const path = paths[index]!;
    let promise: Promise<string>;
    try {
      promise = readText(path);
    } catch (error) {
      promise = Promise.reject(error);
    }
    // 预取结果可能因为取消而永远不会被消费：先挂一个空的 rejection 处理，
    // 避免未处理拒绝；调用方 await 原始 Promise 时仍会拿到原来的错误。
    promise.catch(() => undefined);
    slots.set(index, promise);
  };

  const dropStale = (currentIndex: number): void => {
    for (const index of [...slots.keys()]) {
      if (index < currentIndex) slots.delete(index);
    }
  };

  return {
    ensure(index: number): void {
      if (stopped) return;
      dropStale(index);
      while (!stopped && slots.size < limit && nextIndex < paths.length) {
        const candidate = nextIndex;
        nextIndex += 1;
        if (!needsRead[candidate]) continue;
        start(candidate);
      }
    },

    readerFor(index: number): () => Promise<string> {
      const path = paths[index]!;
      return () => {
        const prefetched = slots.get(index);
        if (prefetched) return prefetched;
        if (stopped) {
          return Promise.reject(new Error("会话读取预取已停止"));
        }
        return readText(path);
      };
    },

    release(index: number): void {
      slots.delete(index);
    },

    stop(): void {
      stopped = true;
      slots.clear();
    }
  };
}
