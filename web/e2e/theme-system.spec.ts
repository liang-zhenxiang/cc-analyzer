import type { Page } from "@playwright/test";
import { test, expect, defaultScenario } from "./fixtures";

/**
 * 主题三档与跟随系统的端到端回归（Issue #569）。
 *
 * 要立住五件事：
 *
 * 1. **默认跟随系统**：没写过 `cca-theme` 时按 `prefers-color-scheme` 解析；
 *    系统偏好变化时 `data-theme` 实时切换，**不需要刷新**。
 * 2. **存储存的是偏好**：`cca-theme` 是 `system`，不是解析后的 light / dark。
 * 3. **首帧不闪**：拦下模块脚本后，`index.html` 的内联脚本已经把
 *    `data-theme` 按 system + 系统偏好写好。
 * 4. **显式档优先**：设置面板切到「浅色」后，系统变深色也不再跟随；
 *    切回「跟随系统」立刻采用当前系统值，hint 同步。
 * 5. **顶栏 toggle 语义**：system 下点一下切到与当前解析值相反的显式档。
 *
 * 跑在生产构建产物上（vite build + vite preview），Chromium + WebKit 双引擎。
 */

const PANEL = "设置";
const GROUP = "主题";

async function openSettings(page: Page) {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const panel = page.getByRole("region", { name: PANEL });
  await expect(panel).toBeVisible();
  return panel;
}

function themeGroup(page: Page) {
  return page.getByRole("radiogroup", { name: GROUP });
}

function themeRadio(page: Page, name: string) {
  return themeGroup(page).getByRole("radio", { name });
}

async function rootTheme(page: Page): Promise<string | null> {
  return page.evaluate(() => document.documentElement.getAttribute("data-theme"));
}

async function storedTheme(page: Page): Promise<string | null> {
  return page.evaluate(() => localStorage.getItem("cca-theme"));
}

test.use({ scenario: defaultScenario() });

test.describe("主题三档与跟随系统", () => {
  test("默认跟随系统：系统深色 → dark，切浅色实时更新，存储是 system", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto("/");

    expect(await rootTheme(page)).toBe("dark");
    expect(await storedTheme(page)).toBe("system");

    // 系统偏好变化：不刷新页面，data-theme 实时切换。
    await page.emulateMedia({ colorScheme: "light" });
    await expect.poll(() => rootTheme(page)).toBe("light");
    expect(await storedTheme(page)).toBe("system");

    await openSettings(page);
    await expect(themeRadio(page, "跟随系统")).toHaveAttribute("aria-checked", "true");
    await expect(page.getByText("当前系统为浅色，随系统变化自动切换。")).toBeVisible();

    // 系统再变回深色：hint 与根属性一起实时更新。
    await page.emulateMedia({ colorScheme: "dark" });
    await expect.poll(() => rootTheme(page)).toBe("dark");
    await expect(page.getByText("当前系统为深色，随系统变化自动切换。")).toBeVisible();
    expect(await storedTheme(page)).toBe("system");
  });

  test("首帧不闪：拦下模块脚本后，system + 系统深色首帧已是 dark", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.addInitScript(() => {
      window.localStorage.setItem("cca-theme", "system");
    });
    await page.route("**/assets/*.js", (route) => route.abort());

    await page.goto("/");
    // 守卫：模块脚本确实没跑，根属性完全来自 head 的内联预绘制脚本。
    await expect(page.locator("#root")).toBeEmpty();
    expect(await rootTheme(page)).toBe("dark");
  });

  test("显式浅色后不再跟随系统；切回跟随系统立刻采用当前系统值", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/");
    await openSettings(page);

    await themeRadio(page, "浅色").click();
    await expect(themeRadio(page, "浅色")).toHaveAttribute("aria-checked", "true");
    expect(await rootTheme(page)).toBe("light");
    expect(await storedTheme(page)).toBe("light");
    await expect(page.getByText(/当前系统为/)).toHaveCount(0);

    await page.emulateMedia({ colorScheme: "dark" });
    // 给引擎一个事件循环让 change 事件送达（若误挂监听，这里就会变）。
    await page.waitForTimeout(150);
    expect(await rootTheme(page)).toBe("light");
    expect(await storedTheme(page)).toBe("light");

    await themeRadio(page, "跟随系统").click();
    await expect(themeRadio(page, "跟随系统")).toHaveAttribute("aria-checked", "true");
    await expect.poll(() => rootTheme(page)).toBe("dark");
    expect(await storedTheme(page)).toBe("system");
    await expect(page.getByText("当前系统为深色，随系统变化自动切换。")).toBeVisible();
  });

  test("顶栏切换在 system 下切到与当前解析值相反的显式档", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto("/");
    expect(await rootTheme(page)).toBe("dark");
    expect(await storedTheme(page)).toBe("system");

    await page.getByRole("button", { name: "切换主题" }).click();
    await expect.poll(() => rootTheme(page)).toBe("light");
    expect(await storedTheme(page)).toBe("light");
  });

  test("960 宽 + 130% 字号下设置面板不横向溢出，主题三档完整可见", async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 800 });
    await page.addInitScript(() => {
      window.localStorage.setItem("cca-font-scale", "1.3");
    });
    await page.goto("/");
    await openSettings(page);

    const radios = themeGroup(page).getByRole("radio");
    await expect(radios).toHaveCount(3);
    await expect(radios.nth(0)).toHaveText("浅色");
    await expect(radios.nth(1)).toHaveText("深色");
    await expect(radios.nth(2)).toHaveText("跟随系统");

    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
  });
});
