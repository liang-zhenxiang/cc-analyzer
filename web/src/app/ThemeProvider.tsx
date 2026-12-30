import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode
} from "react";

/** 解析后实际生效的主题。 */
export type Theme = "light" | "dark";

/**
 * 用户偏好（Issue #569）：浅色 / 深色 / 跟随系统。
 *
 * `cca-theme` 持久化的是**偏好**而不是解析后的值——否则「跟随系统」一刷新
 * 就会退化成「显式选了当时系统的那一档」，系统再变就不跟了。
 */
export type ThemePreference = "light" | "dark" | "system";

export const THEME_STORAGE_KEY = "cca-theme";
export const DEFAULT_THEME_PREFERENCE: ThemePreference = "system";

const DARK_QUERY = "(prefers-color-scheme: dark)";

/** 白名单解析：未写过 / 非法值一律回落到默认偏好（跟随系统）。 */
export function parseThemePreference(raw: unknown): ThemePreference {
  return raw === "light" || raw === "dark" || raw === "system"
    ? raw
    : DEFAULT_THEME_PREFERENCE;
}

/** 纯函数：把偏好按系统当前偏好解析成实际主题。 */
export function resolveTheme(
  preference: ThemePreference,
  systemPrefersDark: boolean
): Theme {
  if (preference === "system") return systemPrefersDark ? "dark" : "light";
  return preference;
}

function systemPrefersDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia(DARK_QUERY).matches;
  } catch {
    return false;
  }
}

function readStoredPreference(): ThemePreference {
  if (typeof window === "undefined") return DEFAULT_THEME_PREFERENCE;
  try {
    return parseThemePreference(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    // 隐私模式 / 无 storage 时只在本会话生效，偏好仍是跟随系统。
    return DEFAULT_THEME_PREFERENCE;
  }
}

export type ThemeContextValue = {
  /** 解析后的实际主题（用于 dataset、iframe 与图标）。 */
  theme: Theme;
  /** 用户偏好（light / dark / system）。 */
  preference: ThemePreference;
  setTheme: (next: ThemePreference) => void;
  /** `setTheme` 的可读别名，与 `preference` 成对。 */
  setPreference: (next: ThemePreference) => void;
  /**
   * 点一下就切换当前看到的主题：light → dark、dark → light；
   * system 时设为与当前解析值相反的显式档。
   */
  toggleTheme: () => void;
};

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setPreferenceState] = useState<ThemePreference>(readStoredPreference);
  const [systemDark, setSystemDark] = useState<boolean>(() => systemPrefersDark());
  const theme = resolveTheme(preference, systemDark);

  // 只写 dataset 与偏好：dataset 跟解析值，localStorage 跟偏好。
  // 首次挂载且没写过时也落一次 "system"——明确「默认跟随系统」，不是隐式缺省。
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, preference);
    } catch {
      // 存储不可用不影响本次会话。
    }
  }, [preference]);

  // 只在偏好为 system 时监听系统变化；显式档位不挂监听，系统再变也不动。
  useEffect(() => {
    if (preference !== "system") return;
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    let media: MediaQueryList;
    try {
      media = window.matchMedia(DARK_QUERY);
    } catch {
      return;
    }
    // 挂上监听时先对齐一次真实系统值，避免切回「跟随系统」时用旧值画一帧。
    setSystemDark(media.matches);
    const onChange = (event?: MediaQueryListEvent) => {
      setSystemDark(typeof event?.matches === "boolean" ? event.matches : media.matches);
    };
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", onChange);
      return () => {
        if (typeof media.removeEventListener === "function") {
          media.removeEventListener("change", onChange);
        }
      };
    }
    // 旧 Safari（WKWebView 老版本）只有 addListener / removeListener。
    if (typeof media.addListener === "function") {
      media.addListener(onChange);
      return () => {
        if (typeof media.removeListener === "function") {
          media.removeListener(onChange);
        }
      };
    }
    return undefined;
  }, [preference]);

  const setTheme = useCallback((next: ThemePreference) => {
    const parsed = parseThemePreference(next);
    // 切回 system 时立刻取一次系统值，避免用显式档位期间过期的 systemDark。
    if (parsed === "system") setSystemDark(systemPrefersDark());
    setPreferenceState(parsed);
  }, []);

  const toggleTheme = useCallback(() => {
    setPreferenceState((current) => {
      if (current === "light") return "dark";
      if (current === "dark") return "light";
      // system：设为与当前解析值相反的显式档，保证点一下就能看到变化。
      return theme === "light" ? "dark" : "light";
    });
  }, [theme]);

  const value = useMemo(
    () => ({ theme, preference, setTheme, setPreference: setTheme, toggleTheme }),
    [theme, preference, setTheme, toggleTheme]
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  const context = useContext(ThemeContext);
  if (!context) throw new Error("useTheme 必须在 ThemeProvider 内使用");
  return context;
}
