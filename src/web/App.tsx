/** 应用根：认证状态引导、路由与登录守卫。 */
import { Component, useCallback, useEffect, useRef, useState } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import type { AuthStatusDto } from '../shared/types';
import { getAuthStatus, setUnauthorizedHandler } from './lib/api';
import { AuthProvider } from './auth';
import type { AuthContextValue } from './auth';
import { IconAlert, IconGitBranch, IconRefresh } from './components/Icons';
import { Layout } from './components/Layout';
import { Spinner } from './components/Spinner';
import { useToast } from './components/Toast';
import { CredentialsPage } from './pages/Credentials';
import { DashboardPage } from './pages/Dashboard';
import { GiteaBackupDetailPage } from './pages/GiteaBackupDetail';
import { GiteaBackupFormPage } from './pages/GiteaBackupForm';
import { GiteaBackupListPage } from './pages/GiteaBackupList';
import { ItemDetailPage } from './pages/ItemDetail';
import { ItemFormPage } from './pages/ItemForm';
import { LoginPage } from './pages/Login';
import { NotFoundPage } from './pages/NotFound';
import { RunsPage } from './pages/Runs';
import { SettingsPage } from './pages/Settings';
import { SetupPage } from './pages/Setup';
import { errorMessage } from './utils';

type AuthState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; status: AuthStatusDto };

function BrandMark() {
  return (
    <div className="boot-brand">
      <span className="brand-logo brand-logo-lg">
        <IconGitBranch size={22} />
      </span>
      <span className="brand-titles">
        <span className="boot-brand-name">Git Sync</span>
        <span className="boot-brand-sub">仓库同步中心</span>
      </span>
    </div>
  );
}

function SplashScreen() {
  return (
    <div className="boot-screen">
      <div className="boot-card boot-card-center">
        <BrandMark />
        <div className="boot-loading">
          <Spinner size={22} />
          <span>正在加载…</span>
        </div>
      </div>
    </div>
  );
}

function ConnectErrorScreen({ message, onRetry }: { message: string; onRetry: () => void }) {
  const [retrying, setRetrying] = useState(false);
  const handleRetry = () => {
    setRetrying(true);
    onRetry();
  };
  return (
    <div className="boot-screen">
      <div className="boot-card">
        <BrandMark />
        <div className="boot-icon boot-icon-error">
          <IconAlert size={22} />
        </div>
        <h1 className="boot-title">无法连接到服务</h1>
        <p className="boot-desc">
          请确认后端服务已启动（默认监听 127.0.0.1:8080）。页面会每 5 秒自动重试，
          后端就绪后会自动进入管理界面。
        </p>
        <p className="boot-error">{message}</p>
        <button type="button" className="btn btn-primary btn-block" onClick={handleRetry}>
          {retrying ? (
            <>
              <Spinner size={15} />
              正在重试…
            </>
          ) : (
            <>
              <IconRefresh size={15} />
              立即重试
            </>
          )}
        </button>
        <p className="boot-hint">每 5 秒自动重试一次</p>
      </div>
    </div>
  );
}

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('页面渲染出错', error, info);
  }

  override render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="boot-screen">
          <div className="boot-card">
            <BrandMark />
            <div className="boot-icon boot-icon-error">
              <IconAlert size={22} />
            </div>
            <h1 className="boot-title">页面出现异常</h1>
            <p className="boot-desc">界面渲染时发生错误，刷新页面通常可以恢复。</p>
            <p className="boot-error">{this.state.error.message}</p>
            <button
              type="button"
              className="btn btn-primary btn-block"
              onClick={() => window.location.reload()}
            >
              <IconRefresh size={15} />
              刷新页面
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function AppContent() {
  const [state, setState] = useState<AuthState>({ kind: 'loading' });
  const toast = useToast();
  const sessionExpiredRef = useRef(false);

  const loadStatus = useCallback(async () => {
    try {
      const status = await getAuthStatus();
      if (status.authenticated) sessionExpiredRef.current = false;
      setState({ kind: 'ready', status });
    } catch (error) {
      setState({ kind: 'error', message: errorMessage(error) });
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  // 启动失败（后端未就绪）时每 5 秒自动重试
  useEffect(() => {
    if (state.kind !== 'error') return undefined;
    const timer = window.setInterval(() => {
      void loadStatus();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [state.kind, loadStatus]);

  // 任意接口返回 401 时回到登录页
  useEffect(() => {
    setUnauthorizedHandler(() => {
      setState((current) => {
        if (current.kind !== 'ready' || !current.status.authenticated) return current;
        return { kind: 'ready', status: { ...current.status, authenticated: false } };
      });
      if (!sessionExpiredRef.current) {
        sessionExpiredRef.current = true;
        toast.error('登录已过期，请重新登录');
      }
    });
    return () => setUnauthorizedHandler(null);
  }, [toast]);

  if (state.kind === 'loading') return <SplashScreen />;
  if (state.kind === 'error') {
    return (
      <ConnectErrorScreen
        message={state.message}
        onRetry={() => {
          void loadStatus();
        }}
      />
    );
  }

  const status = state.status;
  const authValue: AuthContextValue = {
    status,
    reload: loadStatus,
    markAuthenticated: (version?: string) => {
      sessionExpiredRef.current = false;
      setState((current) =>
        current.kind === 'ready'
          ? {
              kind: 'ready',
              status: {
                ...current.status,
                authenticated: true,
                needsSetup: false,
                version: version ?? current.status.version,
              },
            }
          : current,
      );
    },
    markLoggedOut: () => {
      setState((current) =>
        current.kind === 'ready'
          ? { kind: 'ready', status: { ...current.status, authenticated: false } }
          : current,
      );
    },
  };

  return (
    <AuthProvider value={authValue}>
      <Routes>
        <Route
          path="/setup"
          element={
            status.needsSetup ? (
              <SetupPage />
            ) : status.authenticated ? (
              <Navigate to="/" replace />
            ) : (
              <Navigate to="/login" replace />
            )
          }
        />
        <Route
          path="/login"
          element={
            status.authenticated ? (
              <Navigate to="/" replace />
            ) : status.needsSetup ? (
              <Navigate to="/setup" replace />
            ) : (
              <LoginPage />
            )
          }
        />
        <Route
          element={
            status.authenticated ? (
              <Layout />
            ) : (
              <Navigate to={status.needsSetup ? '/setup' : '/login'} replace />
            )
          }
        >
          <Route index element={<DashboardPage />} />
          <Route path="items/new" element={<ItemFormPage />} />
          <Route path="items/:id" element={<ItemDetailPage />} />
          <Route path="items/:id/edit" element={<ItemFormPage />} />
          <Route path="gitea" element={<GiteaBackupListPage />} />
          <Route path="gitea/new" element={<GiteaBackupFormPage />} />
          <Route path="gitea/:id" element={<GiteaBackupDetailPage />} />
          <Route path="gitea/:id/edit" element={<GiteaBackupFormPage />} />
          <Route path="runs" element={<RunsPage />} />
          <Route path="credentials" element={<CredentialsPage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </AuthProvider>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <AppContent />
    </ErrorBoundary>
  );
}
