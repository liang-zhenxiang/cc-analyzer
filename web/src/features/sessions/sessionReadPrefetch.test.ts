import { describe, expect, it } from "vitest";
import {
  SESSION_READ_PREFETCH_WINDOW,
  createSessionReadPrefetcher
} from "./sessionReadPrefetch";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createSessionReadPrefetcher", () => {
  it("only starts reads for sessions that need reading and keeps a bounded window", async () => {
    const paths = ["/a", "/b", "/c", "/d", "/e"];
    const needsRead = [true, false, true, true, false];
    const started: string[] = [];
    let active = 0;
    let maxActive = 0;
    const pending = new Map<string, ReturnType<typeof deferred<string>>>();
    const readText = (path: string) => {
      started.push(path);
      active += 1;
      maxActive = Math.max(maxActive, active);
      const gate = deferred<string>();
      pending.set(path, gate);
      void gate.promise.then(() => {
        active -= 1;
      });
      return gate.promise;
    };

    const prefetcher = createSessionReadPrefetcher(paths, needsRead, readText);
    prefetcher.ensure(0);
    // 跳过不需要读的 /b，把窗口用在下一个真正需要读的 /c 上。
    expect(started).toEqual(["/a", "/c"]);
    expect(maxActive).toBe(2);
    expect(SESSION_READ_PREFETCH_WINDOW).toBe(2);

    // 消费 /a：释放槽位后 forward 预取 /d；/c 仍在途，总在途仍为 2。
    const readA = prefetcher.readerFor(0)();
    pending.get("/a")!.resolve("A");
    await expect(readA).resolves.toBe("A");
    prefetcher.release(0);
    prefetcher.ensure(1);
    expect(started).toEqual(["/a", "/c", "/d"]);
    expect(maxActive).toBe(2);

    // /b 不需要读：readerFor 只在真正被调用时才回退到 readText，这里不调用。
    prefetcher.release(1);
    prefetcher.ensure(2);
    const readC = prefetcher.readerFor(2)();
    pending.get("/c")!.resolve("C");
    await expect(readC).resolves.toBe("C");
    prefetcher.release(2);
    prefetcher.ensure(3);
    const readD = prefetcher.readerFor(3)();
    pending.get("/d")!.resolve("D");
    await expect(readD).resolves.toBe("D");
    prefetcher.release(3);
    prefetcher.ensure(4);

    expect(started).toEqual(["/a", "/c", "/d"]);
    expect(maxActive).toBe(2);
    prefetcher.stop();
  });

  it("reuses one read per index and never starts more than two concurrent reads", async () => {
    const paths = ["/1", "/2", "/3", "/4", "/5"];
    const started: string[] = [];
    let active = 0;
    let maxActive = 0;
    const pending = new Map<string, ReturnType<typeof deferred<string>>>();
    const readText = (path: string) => {
      started.push(path);
      active += 1;
      maxActive = Math.max(maxActive, active);
      const gate = deferred<string>();
      pending.set(path, gate);
      void gate.promise.then(() => {
        active -= 1;
      });
      return gate.promise;
    };

    const prefetcher = createSessionReadPrefetcher(
      paths,
      paths.map(() => true),
      readText
    );

    for (let index = 0; index < paths.length; index += 1) {
      prefetcher.ensure(index);
      expect(maxActive).toBeLessThanOrEqual(2);
      const read = prefetcher.readerFor(index)();
      // 当前索引在预取窗口内，直接复用已发起的 Promise，不会重复读。
      expect(started.filter((path) => path === paths[index])).toHaveLength(1);
      pending.get(paths[index]!)!.resolve(`text:${paths[index]}`);
      await expect(read).resolves.toBe(`text:${paths[index]}`);
      prefetcher.release(index);
    }

    expect(started).toEqual(paths);
    expect(maxActive).toBe(2);
    prefetcher.stop();
  });

  it("marks failed prefetched reads as handled but still rejects when consumed", async () => {
    const paths = ["/bad", "/ok"];
    const readText = (path: string) => {
      if (path === "/bad") return Promise.reject(new Error("boom"));
      return Promise.resolve("ok-text");
    };
    const prefetcher = createSessionReadPrefetcher(paths, [true, true], readText);
    prefetcher.ensure(0);

    await expect(prefetcher.readerFor(0)()).rejects.toThrow("boom");
    prefetcher.release(0);
    prefetcher.ensure(1);
    await expect(prefetcher.readerFor(1)()).resolves.toBe("ok-text");
    prefetcher.release(1);
    prefetcher.stop();
  });

  it("stops starting new reads after stop and rejects on-demand reads", async () => {
    const paths = ["/a", "/b", "/c"];
    const started: string[] = [];
    const readText = (path: string) => {
      started.push(path);
      return Promise.resolve(path);
    };
    const prefetcher = createSessionReadPrefetcher(
      paths,
      [true, true, true],
      readText
    );
    prefetcher.ensure(0);
    expect(started).toEqual(["/a", "/b"]);

    prefetcher.stop();
    prefetcher.ensure(1);
    expect(started).toEqual(["/a", "/b"]);
    await expect(prefetcher.readerFor(2)()).rejects.toThrow("预取已停止");
  });
});
