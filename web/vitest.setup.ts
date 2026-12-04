import "@testing-library/jest-dom/vitest";
import { configure } from "@testing-library/react";
import { vi } from "vitest";

// 全量并行时 jsdom 建立 + 整页渲染常常超过 1s。1s 的默认值会把「渲染慢」
// 误报成「找不到元素」——而用例级超时（15s）管不到 waitFor 自己的超时。
// 真正的失败仍会在 5s 后红，只是多等几秒。
configure({ asyncUtilTimeout: 5_000 });

if (!window.matchMedia) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }),
  });
}

// jsdom does not implement scrolling; the tree and log views call it when revealing a row.
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = vi.fn();
}

// jsdom does not implement ResizeObserver; ScrollArea uses it to re-measure the
// scroll container. A no-op stub is enough — the overflow hint is a layout
// concern tested in the browser (e2e), not in jsdom.
if (!window.ResizeObserver) {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  window.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;
}
