/** 浅色 / 深色主题：首屏由 index.html 内联脚本决定，运行期由顶栏切换按钮改写。 */
export type ThemeMode = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'git-sync-theme';

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'light' || value === 'dark';
}

/** 读取用户显式选择；未选择过返回 null（表示跟随系统）。 */
export function readStoredTheme(): ThemeMode | null {
  try {
    const value = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isThemeMode(value) ? value : null;
  } catch {
    return null;
  }
}

export function systemTheme(): ThemeMode {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/** 首屏之后（例如登录页 hydration 时）取当前生效主题。 */
export function currentTheme(): ThemeMode {
  const attr = document.documentElement.dataset.theme;
  return isThemeMode(attr) ? attr : systemTheme();
}

export function applyTheme(mode: ThemeMode, persist = true): void {
  document.documentElement.dataset.theme = mode;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', mode === 'dark' ? '#0e1015' : '#4f46e5');
  if (persist) {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, mode);
    } catch {
      /* 隐私模式下 localStorage 可能不可写，忽略即可 */
    }
  }
}
