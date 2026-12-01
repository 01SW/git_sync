/** 应用级 UI 上下文（顶栏刷新信号 + 全局错误横幅）与通用 hooks。 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import type { ReactNode } from 'react';

export interface AppUiValue {
  /** 每次点击顶栏「刷新」自增，页面据此重新加载。 */
  refreshTick: number;
  requestRefresh: () => void;
  /** 全局错误横幅文案（null 表示隐藏）。 */
  globalError: string | null;
  setGlobalError: (message: string | null) => void;
}

const AppUiContext = createContext<AppUiValue | null>(null);

export function AppUiProvider({
  value,
  children,
}: {
  value: AppUiValue;
  children: ReactNode;
}) {
  return <AppUiContext.Provider value={value}>{children}</AppUiContext.Provider>;
}

export function useAppUi(): AppUiValue {
  const value = useContext(AppUiContext);
  if (!value) throw new Error('useAppUi 必须在 AppUiProvider 内使用');
  return value;
}

/** 订阅顶栏刷新按钮。初始挂载时不触发（页面自己会加载首屏数据）。 */
export function useRefreshSignal(handler: () => void): void {
  const { refreshTick } = useAppUi();
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const previousTick = useRef(refreshTick);

  useEffect(() => {
    if (refreshTick === previousTick.current) return;
    previousTick.current = refreshTick;
    handlerRef.current();
  }, [refreshTick]);
}

/**
 * 异步请求序号守卫：只采纳最后一次发起的请求结果。
 * 用于「筛选切换很快 / 定时轮询与手动刷新并发」时丢弃过期响应，避免旧数据覆盖新数据。
 */
export function useRequestGuard(): {
  begin: () => number;
  isCurrent: (token: number) => boolean;
} {
  const sequence = useRef(0);
  const begin = useCallback(() => {
    sequence.current += 1;
    return sequence.current;
  }, []);
  const isCurrent = useCallback((token: number) => token === sequence.current, []);
  return useMemo(() => ({ begin, isCurrent }), [begin, isCurrent]);
}

/**
 * 定时轮询：页面隐藏（document.hidden）时暂停，上一轮请求未结束时跳过本次，
 * 避免请求叠加。
 */
export function usePolling(
  handler: () => void | Promise<void>,
  intervalMs: number,
  enabled = true,
): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!enabled) return undefined;
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (document.hidden || inFlight) return;
      inFlight = true;
      void Promise.resolve()
        .then(() => handlerRef.current())
        .catch(() => {
          /* 轮询失败静默，错误由页面自身的加载逻辑展示 */
        })
        .finally(() => {
          inFlight = false;
        });
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs, enabled]);
}

/** 同步浏览器标签页标题。 */
export function useDocumentTitle(title: string | null): void {
  useEffect(() => {
    document.title = title ? `${title} · Git Sync · 仓库同步中心` : 'Git Sync · 仓库同步中心';
  }, [title]);
}
