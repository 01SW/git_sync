/** 仪表盘：统计卡 + 同步项列表（10 秒自动刷新，页面隐藏时暂停）。 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  ApiError,
  deleteItem,
  getSettings,
  listItems,
  listRuns,
  runItem,
  toggleItem,
} from '../lib/api';
import { useConfirm } from '../components/ConfirmDialog';
import { LoadError, EmptyState } from '../components/EmptyState';
import {
  IconActivity,
  IconAlert,
  IconArchive,
  IconCheckCircle,
  IconEye,
  IconGitBranch,
  IconPencil,
  IconPlay,
  IconPlus,
  IconPower,
  IconTrash,
} from '../components/Icons';
import { Skeleton, TableSkeleton } from '../components/Spinner';
import { ItemStatusBadge } from '../components/StatusBadge';
import { useToast } from '../components/Toast';
import { useAppUi, usePolling, useRefreshSignal } from '../hooks';
import type { ItemDto, RunDto, SettingsDto } from '../../shared/types';
import {
  cn,
  errorMessage,
  formatDateTime,
  formatInterval,
  formatRelativeFuture,
  formatRelativeTime,
} from '../utils';

function StatCard({
  icon,
  tone,
  label,
  value,
  hint,
}: {
  icon: ReactNode;
  tone: 'primary' | 'success' | 'danger' | 'info' | 'warning';
  label: string;
  value: ReactNode;
  hint?: ReactNode;
}) {
  return (
    <div className="card stat-card">
      <span className={cn('stat-icon', `stat-icon-${tone}`)}>{icon}</span>
      <div className="stat-body">
        <div className="stat-value">{value}</div>
        <div className="stat-label">{label}</div>
        {hint ? <div className="stat-hint">{hint}</div> : null}
      </div>
    </div>
  );
}

function StatSkeleton() {
  return (
    <div className="card stat-card">
      <Skeleton className="stat-icon-skeleton" />
      <div className="stat-body">
        <Skeleton className="skeleton-title" />
        <Skeleton className="skeleton-line skeleton-line-short" />
      </div>
    </div>
  );
}

export function DashboardPage() {
  const [items, setItems] = useState<ItemDto[] | null>(null);
  const [runs, setRuns] = useState<RunDto[]>([]);
  const [runtime, setRuntime] = useState<SettingsDto | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const { setGlobalError } = useAppUi();
  const toast = useToast();
  const confirm = useConfirm();

  const load = useCallback(async () => {
    try {
      const [itemsResponse, runsResponse, settingsResponse] = await Promise.all([
        listItems(),
        listRuns({ limit: 200 }).catch(() => null),
        getSettings().catch(() => null),
      ]);
      setItems(itemsResponse.items);
      setRuns(runsResponse?.runs ?? []);
      setRuntime(settingsResponse);
      setLoadError(null);
      setGlobalError(null);
    } catch (error) {
      const message = errorMessage(error);
      setLoadError(message);
      setGlobalError(message);
    }
  }, [setGlobalError]);

  useEffect(() => {
    void load();
  }, [load]);

  useRefreshSignal(() => {
    void load();
  });

  usePolling(load, 10000, true);

  const stats = useMemo(() => {
    const list = items ?? [];
    const now = Date.now();
    const dayAgo = now - 24 * 3600 * 1000;
    const runs24h = runs.filter((run) => {
      const started = new Date(run.startedAt).getTime();
      return Number.isFinite(started) && started >= dayAgo;
    });
    return {
      total: list.length,
      enabled: list.filter((item) => item.enabled).length,
      abnormal: list.filter(
        (item) => item.lastStatus === 'failed' || item.lastStatus === 'conflict',
      ).length,
      running: runtime?.runningCount ?? runs.filter((run) => run.status === 'running').length,
      queue: runtime?.queueSize ?? 0,
      runs24h: runs24h.length,
      failed24h: runs24h.filter(
        (run) => run.status === 'failed' || run.status === 'conflict',
      ).length,
    };
  }, [items, runs, runtime]);

  const handleRun = async (item: ItemDto) => {
    if (busy) return;
    setBusy(`run-${item.id}`);
    try {
      const result = await runItem(item.id);
      toast.success(result.message || `已将「${item.name}」加入执行队列`);
      setItems((list) =>
        list
          ? list.map((entry) =>
              entry.id === item.id ? { ...entry, lastStatus: 'running' as const } : entry,
            )
          : list,
      );
      window.setTimeout(() => {
        void load();
      }, 1200);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        toast.info(error.message || '该同步项正在运行中');
      } else {
        toast.error(errorMessage(error));
      }
    } finally {
      setBusy(null);
    }
  };

  const handleToggle = async (item: ItemDto) => {
    if (busy) return;
    setBusy(`toggle-${item.id}`);
    try {
      const response = await toggleItem(item.id);
      setItems((list) =>
        list ? list.map((entry) => (entry.id === item.id ? response.item : entry)) : list,
      );
      toast.success(response.item.enabled ? `已启用「${item.name}」` : `已停用「${item.name}」`);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const handleDelete = async (item: ItemDto) => {
    const confirmed = await confirm({
      title: '删除同步项',
      message: (
        <>
          确定删除「<strong>{item.name}</strong>」吗？该操作会同时删除其历史运行记录与本地仓库数据，
          且不可恢复。
        </>
      ),
      confirmText: '删除',
      danger: true,
    });
    if (!confirmed) return;
    setBusy(`delete-${item.id}`);
    try {
      await deleteItem(item.id);
      setItems((list) => (list ? list.filter((entry) => entry.id !== item.id) : list));
      toast.success(`已删除「${item.name}」`);
      void load();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const loadingFirstScreen = items === null;

  return (
    <div className="page">
      <div className="stat-grid">
        {loadingFirstScreen ? (
          Array.from({ length: 5 }, (_, index) => <StatSkeleton key={index} />)
        ) : (
          <>
            <StatCard
              icon={<IconGitBranch size={19} />}
              tone="primary"
              label="同步项总数"
              value={stats.total}
              hint="全部配置"
            />
            <StatCard
              icon={<IconCheckCircle size={19} />}
              tone="success"
              label="启用中"
              value={stats.enabled}
              hint={`停用 ${stats.total - stats.enabled} 个`}
            />
            <StatCard
              icon={<IconAlert size={19} />}
              tone="danger"
              label="异常"
              value={stats.abnormal}
              hint="失败或冲突"
            />
            <StatCard
              icon={<IconPlay size={19} />}
              tone="info"
              label="运行中 / 队列中"
              value={`${stats.running} / ${stats.queue}`}
              hint="调度器实时状态"
            />
            <StatCard
              icon={<IconActivity size={19} />}
              tone="warning"
              label="最近 24 小时运行"
              value={stats.runs24h}
              hint={stats.failed24h > 0 ? `失败 ${stats.failed24h} 次` : '暂无失败'}
            />
          </>
        )}
      </div>

      <section className="card table-card">
        <header className="card-head">
          <div className="card-head-text">
            <h2 className="card-title">同步项</h2>
            <span className="card-count">{items ? items.length : '—'}</span>
          </div>
          <div className="card-head-actions">
            <span className="card-refresh-hint">每 10 秒自动刷新</span>
            <Link to="/items/new" className="btn btn-primary btn-sm">
              <IconPlus size={15} />
              添加同步项
            </Link>
          </div>
        </header>

        {loadingFirstScreen ? (
          loadError ? (
            <LoadError message={loadError} onRetry={() => void load()} />
          ) : (
            <div className="table-wrap">
              <table className="table items-table">
                <colgroup>
                  <col style={{ width: '14%' }} />
                  <col style={{ width: '24%' }} />
                  <col style={{ width: '8%' }} />
                  <col style={{ width: '10%' }} />
                  <col style={{ width: '12%' }} />
                  <col style={{ width: '12%' }} />
                  <col style={{ width: '20%' }} />
                </colgroup>
                <thead>
                  <tr>
                    <th>名称</th>
                    <th>仓库</th>
                    <th>间隔</th>
                    <th>状态</th>
                    <th>最近 / 下次运行</th>
                    <th>最近信息</th>
                    <th className="cell-actions">
                      <span className="sr-only">操作</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <TableSkeleton rows={5} columns={7} />
                </tbody>
              </table>
            </div>
          )
        ) : items.length === 0 ? (
          <EmptyState
            icon={<IconGitBranch size={24} />}
            title="还没有同步项"
            description="添加第一个同步项，开始自动同步你的 Git 仓库。支持仓库间同步与仅本地镜像备份。"
            action={
              <Link to="/items/new" className="btn btn-primary">
                <IconPlus size={15} />
                添加第一个同步项
              </Link>
            }
          />
        ) : (
          <div className="table-wrap">
            <table className="table items-table">
              <colgroup>
                <col style={{ width: '14%' }} />
                <col style={{ width: '24%' }} />
                <col style={{ width: '8%' }} />
                <col style={{ width: '10%' }} />
                <col style={{ width: '12%' }} />
                <col style={{ width: '12%' }} />
                <col style={{ width: '20%' }} />
              </colgroup>
              <thead>
                <tr>
                  <th>名称</th>
                  <th>仓库</th>
                  <th>间隔</th>
                  <th>状态</th>
                  <th>最近 / 下次运行</th>
                  <th>最近信息</th>
                  <th className="cell-actions">
                    <span className="sr-only">操作</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => {
                  const runBusy = busy === `run-${item.id}`;
                  const toggleBusy = busy === `toggle-${item.id}`;
                  const isRunning = item.lastStatus === 'running';
                  return (
                    <tr key={item.id}>
                      <td>
                        <Link to={`/items/${item.id}`} className="item-name-link">
                          {item.name}
                        </Link>
                        <span className="item-sub">
                          <span
                            className={cn('status-dot', item.enabled ? 'is-on' : 'is-off')}
                            aria-hidden="true"
                          />
                          {item.enabled ? '已启用' : '已停用'}
                          {item.consecutiveFailures > 0
                            ? ` · 连续失败 ${item.consecutiveFailures} 次`
                            : ''}
                        </span>
                      </td>
                      <td>
                        <div className="repo-cell">
                          <code className="repo-url" title={item.sourceUrl}>
                            {item.sourceUrl}
                          </code>
                          {item.targetUrl ? (
                            <code className="repo-url repo-url-target" title={item.targetUrl}>
                              <span className="repo-arrow">→</span>
                              {item.targetUrl}
                            </code>
                          ) : (
                            <span className="repo-backup">
                              <IconArchive size={12} />
                              本地备份
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="cell-nowrap">{formatInterval(item.intervalSeconds)}</td>
                      <td>
                        <ItemStatusBadge status={item.lastStatus} />
                      </td>
                      <td>
                        <div className="time-cell">
                          <span className="time-last" title={formatDateTime(item.lastRunAt)}>
                            {formatRelativeTime(item.lastRunAt)}
                          </span>
                          <span
                            className="time-next"
                            title={item.nextRunAt ? formatDateTime(item.nextRunAt) : '未启用调度'}
                          >
                            {item.enabled ? `下次 ${formatRelativeFuture(item.nextRunAt)}` : '已停用'}
                          </span>
                        </div>
                      </td>
                      <td className="cell-message">
                        <span className="cell-ellipsis" title={item.lastMessage ?? undefined}>
                          {item.lastMessage || '—'}
                        </span>
                      </td>
                                            <td className="cell-actions">
                        <div className="row-actions">
                          <button
                            type="button"
                            className="btn btn-soft btn-xs"
                            onClick={() => void handleRun(item)}
                            disabled={runBusy || isRunning}
                            title={isRunning ? '该同步项正在运行中' : '立即同步'}
                          >
                            <IconPlay size={13} />
                            {isRunning ? '运行中' : '同步'}
                          </button>
                          <Link
                            to={`/items/${item.id}`}
                            className="icon-btn"
                            title="查看详情"
                            aria-label="查看详情"
                          >
                            <IconEye size={16} />
                          </Link>
                          <Link
                            to={`/items/${item.id}/edit`}
                            className="icon-btn"
                            title="编辑"
                            aria-label="编辑"
                          >
                            <IconPencil size={15} />
                          </Link>
                          <button
                            type="button"
                            className="icon-btn"
                            title={item.enabled ? '停用' : '启用'}
                            aria-label={item.enabled ? '停用' : '启用'}
                            disabled={toggleBusy}
                            onClick={() => void handleToggle(item)}
                          >
                            <IconPower size={15} />
                          </button>
                          <button
                            type="button"
                            className="icon-btn icon-btn-danger"
                            title="删除"
                            aria-label="删除"
                            onClick={() => void handleDelete(item)}
                          >
                            <IconTrash size={15} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
