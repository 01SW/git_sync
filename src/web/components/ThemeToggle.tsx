/** 顶栏主题切换按钮：浅色 ↔ 深色，选择记在 localStorage。 */
import { useEffect, useState } from 'react';
import { applyTheme, currentTheme } from '../theme';
import type { ThemeMode } from '../theme';
import { IconMoon, IconSun } from './Icons';

export function ThemeToggle() {
  const [mode, setMode] = useState<ThemeMode>(() => currentTheme());

  // 只负责把主题应用到 <html>，不写 localStorage：
  // 只有用户主动点击才持久化，「跟随系统」时系统切换不会变成固定选择。
  useEffect(() => {
    applyTheme(mode, false);
  }, [mode]);

  // 未手动选择过时跟随系统变化
  useEffect(() => {
    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!media) return undefined;
    const onChange = (event: MediaQueryListEvent) => {
      let stored: string | null = null;
      try {
        stored = window.localStorage.getItem('git-sync-theme');
      } catch {
        stored = null;
      }
      if (stored === 'light' || stored === 'dark') return;
      setMode(event.matches ? 'dark' : 'light');
    };
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  const next = mode === 'dark' ? 'light' : 'dark';

  return (
    <button
      type="button"
      className="btn btn-secondary btn-sm topbar-theme"
      onClick={() => {
        applyTheme(next, true);
        setMode(next);
      }}
      title={next === 'dark' ? '切换到深色模式' : '切换到浅色模式'}
      aria-label={next === 'dark' ? '切换到深色模式' : '切换到浅色模式'}
    >
      {mode === 'dark' ? <IconMoon size={16} /> : <IconSun size={16} />}
    </button>
  );
}
