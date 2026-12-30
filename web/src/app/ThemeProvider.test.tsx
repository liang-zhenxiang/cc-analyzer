import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import indexSource from "../../index.html?raw";
import {
  DEFAULT_THEME_PREFERENCE,
  THEME_STORAGE_KEY,
  ThemeProvider,
  parseThemePreference,
  resolveTheme,
  useTheme
} from "./ThemeProvider";

function ThemeText() {
  const { theme, toggleTheme } = useTheme();
  return <button onClick={toggleTheme}>{theme}</button>;
}

function ThemeProbe() {
  const { theme, preference, setTheme, toggleTheme } = useTheme();
  return (
    <div>
      <span data-testid="theme">{theme}</span>
      <span data-testid="preference">{preference}</span>
      <button onClick={() => setTheme("light")}>set-light</button>
      <button onClick={() => setTheme("dark")}>set-dark</button>
      <button onClick={() => setTheme("system")}>set-system</button>
      <button onClick={toggleTheme}>toggle</button>
    </div>
  );
}

/**
 * 可控的 matchMedia 替身：既能设置初始系统偏好，也能手动触发 change 事件。
 * 同时记录监听注册 / 移除，用来验证「显式档不挂监听」与「卸载清理」。
 */
function installMatchMedia(initialDark: boolean) {
  const original = window.matchMedia;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const media = {
    matches: initialDark,
    media: "(prefers-color-scheme: dark)",
    onchange: null,
    addEventListener: vi.fn((type: string, callback: (event: MediaQueryListEvent) => void) => {
      if (type === "change") listeners.add(callback);
    }),
    removeEventListener: vi.fn((type: string, callback: (event: MediaQueryListEvent) => void) => {
      if (type === "change") listeners.delete(callback);
    }),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn()
  };
  window.matchMedia = ((query: string) =>
    query === "(prefers-color-scheme: dark)"
      ? media
      : {
          matches: false,
          media: query,
          addEventListener: () => undefined,
          removeEventListener: () => undefined
        }) as unknown as typeof window.matchMedia;
  return {
    media,
    listenerCount: () => listeners.size,
    setDark(dark: boolean) {
      media.matches = dark;
      act(() => {
        listeners.forEach((callback) => callback({ matches: dark } as MediaQueryListEvent));
      });
    },
    restore() {
      window.matchMedia = original;
    }
  };
}

let activeMatchMedia: ReturnType<typeof installMatchMedia> | null = null;

function useMatchMedia(initialDark: boolean) {
  activeMatchMedia = installMatchMedia(initialDark);
  return activeMatchMedia;
}

beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});

afterEach(() => {
  activeMatchMedia?.restore();
  activeMatchMedia = null;
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});

describe("偏好解析纯函数", () => {
  test("resolveTheme：显式档直接返回，system 按系统偏好解析", () => {
    expect(resolveTheme("light", false)).toBe("light");
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
    expect(resolveTheme("dark", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("system", true)).toBe("dark");
  });

  test("parseThemePreference：白名单外 / 未写过一律回落 system", () => {
    expect(parseThemePreference("light")).toBe("light");
    expect(parseThemePreference("dark")).toBe("dark");
    expect(parseThemePreference("system")).toBe("system");
    expect(parseThemePreference(null)).toBe(DEFAULT_THEME_PREFERENCE);
    expect(parseThemePreference("")).toBe("system");
    expect(parseThemePreference("auto")).toBe("system");
  });
});

describe("三档偏好与持久化", () => {
  test("没写过时默认 system，按系统偏好解析，并把 system 落盘", () => {
    useMatchMedia(true);
    render(
      <ThemeProvider>
        <ThemeProbe />
      </ThemeProvider>
    );

    expect(screen.getByTestId("theme")).toHaveTextContent("dark");
    expect(screen.getByTestId("preference")).toHaveTextContent("system");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("system");
  });

  test("显式选择 light / dark / system 都按偏好持久化，不把解析值覆盖写回", async () => {
    const user = userEvent.setup();
    useMatchMedia(true);
    render(
      <ThemeProvider>
        <ThemeProbe />
      </ThemeProvider>
    );

    await user.click(screen.getByRole("button", { name: "set-light" }));
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");

    await user.click(screen.getByRole("button", { name: "set-dark" }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");

    await user.click(screen.getByRole("button", { name: "set-system" }));
    // 系统此刻是深色：解析回 dark，但存储里必须是偏好 system。
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("system");
    expect(screen.getByTestId("preference")).toHaveTextContent("system");
  });

  test("非法存储值回退 system 并按系统偏好解析", () => {
    useMatchMedia(true);
    localStorage.setItem(THEME_STORAGE_KEY, "neon");
    render(
      <ThemeProvider>
        <ThemeProbe />
      </ThemeProvider>
    );

    expect(screen.getByTestId("preference")).toHaveTextContent("system");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("system");
  });
});

describe("跟随系统实时响应", () => {
  test("system 下 matchMedia change 事件实时切换 dataset.theme，存储仍是 system", () => {
    const media = useMatchMedia(false);
    render(
      <ThemeProvider>
        <ThemeProbe />
      </ThemeProvider>
    );
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("system");

    media.setDark(true);
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(screen.getByTestId("theme")).toHaveTextContent("dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("system");

    media.setDark(false);
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("system");
  });

  test("显式 light / dark 不挂监听，系统变化不改变解析后的主题", () => {
    const media = useMatchMedia(false);
    localStorage.setItem(THEME_STORAGE_KEY, "light");
    render(
      <ThemeProvider>
        <ThemeProbe />
      </ThemeProvider>
    );
    expect(media.listenerCount()).toBe(0);

    media.setDark(true);
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(screen.getByTestId("preference")).toHaveTextContent("light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
  });

  test("从显式档切回 system 时立刻采用当前系统值", async () => {
    const user = userEvent.setup();
    const media = useMatchMedia(false);
    localStorage.setItem(THEME_STORAGE_KEY, "light");
    render(
      <ThemeProvider>
        <ThemeProbe />
      </ThemeProvider>
    );
    expect(document.documentElement.dataset.theme).toBe("light");

    // 显式档位期间系统变成了深色（没有监听，所以界面还没变）。
    media.media.matches = true;
    await user.click(screen.getByRole("button", { name: "set-system" }));

    expect(screen.getByTestId("preference")).toHaveTextContent("system");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("system");
  });

  test("卸载时移除 change 监听", () => {
    const media = useMatchMedia(false);
    const view = render(
      <ThemeProvider>
        <ThemeProbe />
      </ThemeProvider>
    );
    expect(media.listenerCount()).toBe(1);

    view.unmount();
    expect(media.listenerCount()).toBe(0);
    expect(media.media.removeEventListener).toHaveBeenCalled();
  });
});

describe("toggleTheme 三态语义", () => {
  test("light → dark → light", async () => {
    const user = userEvent.setup();
    useMatchMedia(false);
    localStorage.setItem(THEME_STORAGE_KEY, "light");
    render(
      <ThemeProvider>
        <ThemeProbe />
      </ThemeProvider>
    );

    await user.click(screen.getByRole("button", { name: "toggle" }));
    expect(screen.getByTestId("theme")).toHaveTextContent("dark");
    expect(screen.getByTestId("preference")).toHaveTextContent("dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");

    await user.click(screen.getByRole("button", { name: "toggle" }));
    expect(screen.getByTestId("theme")).toHaveTextContent("light");
    expect(screen.getByTestId("preference")).toHaveTextContent("light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
  });

  test("dark → light", async () => {
    const user = userEvent.setup();
    useMatchMedia(true);
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    render(
      <ThemeProvider>
        <ThemeProbe />
      </ThemeProvider>
    );

    await user.click(screen.getByRole("button", { name: "toggle" }));
    expect(screen.getByTestId("theme")).toHaveTextContent("light");
    expect(screen.getByTestId("preference")).toHaveTextContent("light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
  });

  test("system + 系统深色 → 显式浅色（与当前看到的相反）", async () => {
    const user = userEvent.setup();
    useMatchMedia(true);
    render(
      <ThemeProvider>
        <ThemeProbe />
      </ThemeProvider>
    );
    expect(screen.getByTestId("theme")).toHaveTextContent("dark");

    await user.click(screen.getByRole("button", { name: "toggle" }));
    expect(screen.getByTestId("theme")).toHaveTextContent("light");
    expect(screen.getByTestId("preference")).toHaveTextContent("light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
  });

  test("system + 系统浅色 → 显式深色（与当前看到的相反）", async () => {
    const user = userEvent.setup();
    useMatchMedia(false);
    render(
      <ThemeProvider>
        <ThemeProbe />
      </ThemeProvider>
    );
    expect(screen.getByTestId("theme")).toHaveTextContent("light");

    await user.click(screen.getByRole("button", { name: "toggle" }));
    expect(screen.getByTestId("theme")).toHaveTextContent("dark");
    expect(screen.getByTestId("preference")).toHaveTextContent("dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
  });
});

describe("首帧脚本（web/index.html）", () => {
  function firstFrameTheme(stored: string | null, systemDark: boolean): string | undefined {
    const dom = new JSDOM(indexSource, {
      runScripts: "dangerously",
      url: "http://localhost/",
      beforeParse(window) {
        if (stored !== null) window.localStorage.setItem("cca-theme", stored);
        window.matchMedia = ((query: string) => ({
          matches: query === "(prefers-color-scheme: dark)" ? systemDark : false,
          media: query,
          addEventListener: () => undefined,
          removeEventListener: () => undefined
        })) as unknown as typeof window.matchMedia;
      }
    });
    return dom.window.document.documentElement.dataset.theme;
  }

  test("applies the saved theme before the module script starts", () => {
    expect(firstFrameTheme("dark", false)).toBe("dark");
  });

  test("cca-theme = system 且系统深色 → 首帧就是 dark", () => {
    expect(firstFrameTheme("system", true)).toBe("dark");
  });

  test("cca-theme = system 且系统浅色 → 首帧就是 light", () => {
    expect(firstFrameTheme("system", false)).toBe("light");
  });

  test("没写过 / 非法值按系统偏好解析", () => {
    expect(firstFrameTheme(null, true)).toBe("dark");
    expect(firstFrameTheme("neon", false)).toBe("light");
  });
});

describe("既有行为", () => {
  test("uses the saved dark theme", () => {
    localStorage.setItem("cca-theme", "dark");
    render(
      <ThemeProvider>
        <ThemeText />
      </ThemeProvider>
    );
    expect(screen.getByRole("button")).toHaveTextContent("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  test("toggles light and dark", async () => {
    localStorage.clear();
    const user = userEvent.setup();
    render(
      <ThemeProvider>
        <ThemeText />
      </ThemeProvider>
    );
    await user.click(screen.getByRole("button"));
    expect(screen.getByRole("button")).toHaveTextContent("dark");
  });
});
