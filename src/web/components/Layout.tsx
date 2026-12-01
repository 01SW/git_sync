/** 主布局：左侧固定侧边栏 + 右侧顶栏 / 全局错误横幅 / 内容区；窄屏折叠为抽屉。 */
import { useEffect, useState } from 'react';
import { Link, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { logout } from '../lib/api';
import { useAuth } from '../auth';
import { useDocumentTitle } from '../hooks';
import { AppUiProvider } from '../hooks';
import type { AppUiValue } from '../hooks';
import { cn, formatVersion } from '../utils';
import { ThemeToggle } from './ThemeToggle';
import { useToast } from './Toast';
import {
  IconAlert,
  IconClose,
  IconDashboard,
  IconGitBranch,
  IconKey,
  IconLogout,
  IconMenu,
  IconRefresh,
  IconRuns,
  IconServer,
  IconSettings,
} from './Icons';

interface NavItem {
  to: string;
  label: string;
  icon: typeof IconDashboard;
  match: (pathname: string) => boolean;
}

const NAV_ITEMS: NavItem[] = [
  {
    to: '/',
    label: '仪表盘',
    icon: IconDashboard,
    match: (pathname) => pathname === '/' || pathname.startsWith('/items'),
  },
  {
    to: '/gitea',
    label: 'Gitea 备份',
    icon: IconServer,
    match: (pathname) => pathname === '/gitea' || pathname.startsWith('/gitea/'),
  },
  {
    to: '/runs',
    label: '运行记录',
    icon: IconRuns,
    match: (pathname) => pathname.startsWith('/runs'),
  },
  {
    to: '/credentials',
    label: '凭据管理',
    icon: IconKey,
    match: (pathname) => pathname.startsWith('/credentials'),
  },
  {
    to: '/settings',
    label: '设置',
    icon: IconSettings,
    match: (pathname) => pathname.startsWith('/settings'),
  },
];

function pageMeta(pathname: string): { title: string; subtitle: string } {
  if (pathname === '/') return { title: '仪表盘', subtitle: '同步项状态与运行概览' };
  if (pathname === '/runs') return { title: '运行记录', subtitle: '所有同步任务的执行历史' };
  if (pathname === '/gitea') return { title: 'Gitea 备份', subtitle: 'Gitea 全盘仓库镜像与回收站' };
  if (pathname === '/gitea/new') return { title: '新建 Gitea 备份', subtitle: '配置实例、令牌与每日调度' };
  if (/^\/gitea\/\d+\/edit$/.test(pathname)) {
    return { title: '编辑 Gitea 备份', subtitle: '修改实例配置与删除策略' };
  }
  if (/^\/gitea\/\d+$/.test(pathname)) {
    return { title: 'Gitea 备份详情', subtitle: '仓库、回收站与运行记录' };
  }
  if (pathname === '/credentials') {
    return { title: '凭据管理', subtitle: '仓库认证所用的 SSH 密钥与 HTTPS 令牌' };
  }
  if (pathname === '/settings') {
    return { title: '设置', subtitle: '邮件告警、系统参数与管理员密码' };
  }
  if (pathname === '/items/new') return { title: '新增同步项', subtitle: '配置一个仓库同步任务' };
  if (/^\/items\/\d+\/edit$/.test(pathname)) {
    return { title: '编辑同步项', subtitle: '修改仓库同步任务的配置' };
  }
  if (/^\/items\/\d+$/.test(pathname)) {
    return { title: '同步项详情', subtitle: '任务配置与运行记录' };
  }
  return { title: '页面', subtitle: '' };
}

export function Layout() {
  const location = useLocation();
  const navigate = useNavigate();
  const auth = useAuth();
  const toast = useToast();
  const [refreshTick, setRefreshTick] = useState(0);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [spinning, setSpinning] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  const meta = pageMeta(location.pathname);
  useDocumentTitle(meta.title);

  // 切页时收起移动端抽屉并清除上一页的全局错误
  useEffect(() => {
    setSidebarOpen(false);
    setGlobalError(null);
  }, [location.pathname]);

  // 抽屉打开时支持 ESC 关闭
  useEffect(() => {
    if (!sidebarOpen) return undefined;
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSidebarOpen(false);
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [sidebarOpen]);

  const requestRefresh = () => {
    setRefreshTick((tick) => tick + 1);
    setSpinning(true);
    window.setTimeout(() => setSpinning(false), 700);
  };

  const uiValue: AppUiValue = {
    refreshTick,
    requestRefresh,
    globalError,
    setGlobalError,
  };

  const handleLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await logout();
      toast.success('已退出登录');
    } catch {
      // 会话可能已经失效，仍然回到登录页
    } finally {
      setLoggingOut(false);
      auth.markLoggedOut();
      navigate('/login', { replace: true });
    }
  };

  return (
    <AppUiProvider value={uiValue}>
      <div className="app-shell">
        <aside className={cn('sidebar', sidebarOpen && 'is-open')}>
          <div className="sidebar-brand">
            <span className="brand-logo">
              <IconGitBranch size={20} />
            </span>
            <span className="brand-titles">
              <span className="brand-name">Git Sync</span>
              <span className="brand-sub">仓库同步中心</span>
            </span>
          </div>

          <nav className="sidebar-nav" aria-label="主导航">
            <p className="sidebar-nav-label">管理</p>
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = item.match(location.pathname);
              return (
                <Link
                  key={item.to}
                  to={item.to}
                  className={cn('nav-item', active && 'is-active')}
                  aria-current={active ? 'page' : undefined}
                >
                  <Icon size={17} />
                  <span>{item.label}</span>
                </Link>
              );
            })}
          </nav>

          <div className="sidebar-footer">
            <div className="sidebar-version">版本 {formatVersion(auth.status.version)}</div>
            <button
              type="button"
              className="sidebar-logout"
              onClick={handleLogout}
              disabled={loggingOut}
            >
              <IconLogout size={16} />
              {loggingOut ? '退出中…' : '退出登录'}
            </button>
          </div>
        </aside>

        <button
          type="button"
          className={cn('sidebar-backdrop', sidebarOpen && 'is-open')}
          onClick={() => setSidebarOpen(false)}
          aria-label="关闭导航"
          tabIndex={sidebarOpen ? 0 : -1}
        />

        <div className="app-main">
          <header className="topbar">
            <button
              type="button"
              className="icon-btn topbar-menu"
              onClick={() => setSidebarOpen((open) => !open)}
              aria-label="打开导航"
              aria-expanded={sidebarOpen}
            >
              <IconMenu size={19} />
            </button>
            <div className="topbar-heading">
              <h1 className="topbar-title">{meta.title}</h1>
              {meta.subtitle ? <p className="topbar-subtitle">{meta.subtitle}</p> : null}
            </div>
            <ThemeToggle />
            <button
              type="button"
              className="btn btn-secondary btn-sm topbar-refresh"
              onClick={requestRefresh}
            >
              <IconRefresh size={15} className={cn('refresh-icon', spinning && 'is-spinning')} />
              刷新
            </button>
          </header>

          {globalError ? (
            <div className="error-banner" role="alert">
              <IconAlert size={16} />
              <span className="error-banner-text">{globalError}</span>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setGlobalError(null)}
                aria-label="关闭错误提示"
              >
                <IconClose size={14} />
              </button>
            </div>
          ) : null}

          <main className="content">
            <Outlet />
          </main>
        </div>
      </div>
    </AppUiProvider>
  );
}
