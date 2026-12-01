/** 仪表盘：统计卡 + 同步项列表（搜索 / 筛选 / 分组，10 秒自动刷新，页面隐藏时暂停）。 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  ApiError,
  deleteItem,
  getRunActivity,
  getRunFailures,
  getSettings,
  listItems,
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
  IconSearch,
  IconTrash,
} from '../components/Icons';
import { ListFilterBar } from '../components/ListFilterBar';
import { Pagination } from '../components/Pagination';
import { RowMenu } from '../components/RowMenu';
import type { FilterOption } from '../components/ListFilterBar';
import { Skeleton, TableSkeleton } from '../components/Spinner';
import { ItemStatusBadge } from '../components/StatusBadge';
import { useToast } from '../components/Toast';
import { useAppUi, usePolling, useRefreshSignal, useRequestGuard } from '../hooks';
import type {
  ItemDto,
  ItemLastStatus,
  RunActivityPointDto,
  RunActivitySummaryDto,
  RunFailureReportDto,
  SettingsDto,
} from '../../shared/types';
import {
  cn,
  errorMessage,
  formatDateTime,
  formatInterval,
  formatRelativeFuture,
  formatRelativeTime,
  groupRows,
  matchesQuery,
} from '../utils';

const STATUS_OPTIONS: FilterOption[] = [
  { value: '', label: '全部状态' },
  { value: 'success', label: '成功' },
  { value: 'failed', label: '失败' },
  { value: 'conflict', label: '冲突' },
  { value: 'abnormal', label: '异常' },
  { value: 'running', label: '运行中' },
  { value: 'never', label: '从未运行' },
];

const MODE_OPTIONS: FilterOption[] = [
  { value: '', label: '全部模式' },
  { value: 'sync', label: '仓库同步' },
  { value: 'mirror', label: '本地备份' },
];

const ENABLED_OPTIONS: FilterOption[] = [
  { value: '', label: '全部启用' },
  { value: 'on', label: '已启用' },
  { value: 'off', label: '已停用' },
];

const GROUP_OPTIONS: FilterOption[] = [
  { value: '', label: '不分组' },
  { value: 'status', label: '按状态' },
  { value: 'mode', label: '按同步模式' },
  { value: 'enabled', label: '按启用' },
  { value: 'credential', label: '按凭据' },
];

const STATUS_LABELS: Record<ItemLastStatus, string> = {
  never: '从未运行',
  running: '运行中',
  success: '成功',
  failed: '失败',
  conflict: '冲突',
};

const STATUS_ORDER: ItemLastStatus[] = ['failed', 'conflict', 'running', 'success', 'never'];

const CREDENTIAL_PREFIX = 'cred:';

const PAGE_SIZE = 20;

function itemMode(item: ItemDto): 'sync' | 'mirror' {
  return item.targetUrl ? 'sync' : 'mirror';
}

function credentialKeysOf(item: ItemDto): string[] {
  const keys: string[] = [];
  if (item.sourceCredentialName) keys.push(`${CREDENTIAL_PREFIX}${item.sourceCredentialName}`);
  if (item.targetCredentialName) keys.push(`${CREDENTIAL_PREFIX}${item.targetCredentialName}`);
  return keys;
}

function FailureCard({ report }: { report: RunFailureReportDto | null }) {
  const reasons = report?.reasons ?? [];
  const truncated = (report?.reasonCount ?? 0) > reasons.length;
  const max = Math.max(1, ...reasons.map((entry) => entry.count));
  return (
    <section className="card failure-card">
      <header className="failure-head">
        <h2 className="card-title">
          近 7 天失败原因
          {truncated ? <span className="failure-top">Top {reasons.length}</span> : null}
        </h2>
        <Link to="/runs?status=failed" className="link-sm">
          查看运行记录
        </Link>
      </header>
      {reasons.length === 0 ? (
        <p className="failure-empty">最近 7 天没有失败或冲突</p>
      ) : (
        <ul className="failure-list">
          {reasons.map((entry) => (
            <li className="failure-item" key={entry.reason}>
              <span className="failure-label" title={entry.reason}>
                {entry.reason}
              </span>
              <span className="failure-track">
                <span
                  className="failure-bar"
                  style={{ width: `${Math.max(6, (entry.count / max) * 100)}%` }}
                />
              </span>
              <span className="failure-count">{entry.count}</span>
            </li>
          ))}
        </ul>
      )}
      {truncated ? (
        <p className="failure-more">
          共 {report?.reasonCount} 类、{report?.totalFailed} 次失败，仅显示前 {reasons.length} 类
        </p>
      ) : null}
    </section>
  );
}

function StatCard({
  icon,
  tone,
  label,
  value,
  hint,
  onClick,
  to,
  active = false,
}: {
  icon: ReactNode;
  tone: 'primary' | 'success' | 'danger' | 'info' | 'warning';
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  /** 点击后联动下方的同步项筛选。 */
  onClick?: () => void;
  /** 跳转链接（与 onClick 二选一）。 */
  to?: string;
  active?: boolean;
}) {
  const body = (
    <>
      <span className={cn('stat-icon', `stat-icon-${tone}`)}>{icon}</span>
      <div className="stat-body">
        <div className="stat-value">{value}</div>
        <div className="stat-label">{label}</div>
        {hint ? <div className="stat-hint">{hint}</div> : null}
      </div>
    </>
  );

  if (to) {
    return (
      <Link to={to} className="card stat-card stat-card-interactive stat-card-link">
        {body}
      </Link>
    );
  }

  if (onClick) {
    return (
      <button
        type="button"
        className={cn('card stat-card stat-card-interactive', active && 'is-active')}
        onClick={onClick}
        aria-pressed={active}
      >
        {body}
      </button>
    );
  }

  return <div className="card stat-card">{body}</div>;
}

function ActivityCard({ points }: { points: RunActivityPointDto[] }) {
  if (points.length === 0) {
    return (
      <section className="card activity-card">
        <div className="activity-head">
          <h2 className="card-title">最近 7 天运行</h2>
          <p className="activity-summary">暂无运行数据</p>
        </div>
      </section>
    );
  }
  const max = Math.max(1, ...points.map((point) => point.total));
  const total = points.reduce((sum, point) => sum + point.total, 0);
  const failed = points.reduce((sum, point) => sum + point.failed, 0);
  const rate = total > 0 ? Math.round((failed / total) * 100) : 0;
  return (
    <section className="card activity-card">
      <div className="activity-head">
        <h2 className="card-title">最近 {points.length} 天运行</h2>
        <p className="activity-summary">
          共 <strong>{total}</strong> 次
          <span className="activity-dot" aria-hidden="true">
            ·
          </span>
          失败 <strong className={failed > 0 ? 'text-danger' : undefined}>{failed}</strong> 次
          {total > 0 ? `（${rate}%）` : ''}
        </p>
      </div>
      <div
        className="activity-bars"
        role="img"
        aria-label={`最近 ${points.length} 天共 ${total} 次运行，失败 ${failed} 次`}
      >
        {points.map((point) => {
          const okHeight = ((point.total - point.failed) / max) * 100;
          const failHeight = (point.failed / max) * 100;
          return (
            <div
              className="activity-col"
              key={point.date}
              title={`${point.date}：${point.total} 次运行${point.failed > 0 ? `，失败 ${point.failed} 次` : ''}`}
            >
              <div className="activity-track">
                {point.failed > 0 ? (
                  <span className="activity-failed" style={{ height: `${failHeight}%` }} />
                ) : null}
                {point.total - point.failed > 0 ? (
                  <span className="activity-ok" style={{ height: `${okHeight}%` }} />
                ) : null}
                {point.total === 0 ? <span className="activity-empty" /> : null}
              </div>
              <span className="activity-date">{point.date.slice(5).replace('-', '/')}</span>
            </div>
          );
        })}
      </div>
    </section>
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
  const [last24h, setLast24h] = useState<RunActivitySummaryDto>({ total: 0, failed: 0 });
  const [runtime, setRuntime] = useState<SettingsDto | null>(null);
  const [activity, setActivity] = useState<RunActivityPointDto[]>([]);
  const [failures, setFailures] = useState<RunFailureReportDto | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [modeFilter, setModeFilter] = useState('');
  const [enabledFilter, setEnabledFilter] = useState('');
  const [credentialFilter, setCredentialFilter] = useState('');
  const [groupBy, setGroupBy] = useState('');
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  const selectAllRef = useRef<HTMLInputElement | null>(null);
  const { setGlobalError } = useAppUi();
  const toast = useToast();
  const confirm = useConfirm();
  const guard = useRequestGuard();

  const load = useCallback(async () => {
    const token = guard.begin();
    try {
      const [itemsResponse, settingsResponse, activityResponse, failureResponse] =
        await Promise.all([
          listItems(),
          getSettings().catch(() => null),
          getRunActivity(7).catch(() => null),
          getRunFailures(7, 5).catch(() => null),
        ]);
      if (!guard.isCurrent(token)) return;
      setItems(itemsResponse.items);
      setRuntime(settingsResponse);
      setActivity(activityResponse?.points ?? []);
      setLast24h(activityResponse?.last24h ?? { total: 0, failed: 0 });
      setFailures(failureResponse ?? null);
      setLoadError(null);
      setGlobalError(null);
    } catch (error) {
      if (!guard.isCurrent(token)) return;
      const message = errorMessage(error);
      setLoadError(message);
      setGlobalError(message);
    }
  }, [guard, setGlobalError]);

  useEffect(() => {
    void load();
  }, [load]);

  useRefreshSignal(() => {
    void load();
  });

  usePolling(load, 10000, true);

  const stats = useMemo(() => {
    const list = items ?? [];
    return {
      total: list.length,
      enabled: list.filter((item) => item.enabled).length,
      abnormal: list.filter(
        (item) => item.lastStatus === 'failed' || item.lastStatus === 'conflict',
      ).length,
      running: runtime?.runningCount ?? 0,
      queue: runtime?.queueSize ?? 0,
      runs24h: last24h.total,
      failed24h: last24h.failed,
    };
  }, [items, runtime, last24h]);

  const credentialOptions = useMemo<FilterOption[]>(() => {
    const names = new Set<string>();
    for (const item of items ?? []) {
      if (item.sourceCredentialName) names.add(item.sourceCredentialName);
      if (item.targetCredentialName) names.add(item.targetCredentialName);
    }
    const sorted = [...names].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
    return [
      { value: '', label: '全部凭据' },
      ...sorted.map((name) => ({ value: `${CREDENTIAL_PREFIX}${name}`, label: name })),
      { value: 'none', label: '未指定凭据' },
    ];
  }, [items]);

  const filtered = useMemo(() => {
    return (items ?? []).filter((item) => {
      if (statusFilter === 'abnormal') {
        if (item.lastStatus !== 'failed' && item.lastStatus !== 'conflict') return false;
      } else if (statusFilter && item.lastStatus !== statusFilter) return false;
      if (modeFilter && itemMode(item) !== modeFilter) return false;
      if (enabledFilter === 'on' && !item.enabled) return false;
      if (enabledFilter === 'off' && item.enabled) return false;
      if (credentialFilter === 'none' && credentialKeysOf(item).length > 0) return false;
      if (
        credentialFilter.startsWith(CREDENTIAL_PREFIX) &&
        !credentialKeysOf(item).includes(credentialFilter)
      ) {
        return false;
      }
      return matchesQuery(query, [
        item.name,
        item.sourceUrl,
        item.targetUrl,
        item.sourceCredentialName,
        item.targetCredentialName,
        item.alertEmails,
        item.lastMessage,
      ]);
    });
  }, [items, statusFilter, modeFilter, enabledFilter, credentialFilter, query]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  // 过滤或删除后当前页可能越界，先夹紧再切片，避免闪一帧空表
  const currentPage = Math.min(page, pageCount);

  const pageRows = useMemo(
    () =>
      groupBy
        ? filtered
        : filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE),
    [filtered, groupBy, currentPage],
  );

  const groups = useMemo(() => {
    if (!groupBy) return [{ key: '', label: '', rows: pageRows }];

    const keyOf = (item: ItemDto): string => {
      switch (groupBy) {
        case 'status':
          return item.lastStatus;
        case 'mode':
          return itemMode(item);
        case 'enabled':
          return item.enabled ? 'on' : 'off';
        case 'credential':
          return credentialKeysOf(item)[0] ?? 'none';
        default:
          return '';
      }
    };

    const labelOf = (key: string): string => {
      switch (groupBy) {
        case 'status':
          return STATUS_LABELS[key as ItemLastStatus] ?? key;
        case 'mode':
          return key === 'mirror' ? '本地备份' : '仓库同步';
        case 'enabled':
          return key === 'on' ? '已启用' : '已停用';
        case 'credential':
          return key === 'none' ? '未指定凭据' : key.slice(CREDENTIAL_PREFIX.length);
        default:
          return key;
      }
    };

    const grouped = groupRows(pageRows, keyOf).map((group) => ({
      key: group.key,
      label: labelOf(group.key),
      rows: group.rows,
    }));

    if (groupBy === 'status') {
      grouped.sort(
        (a, b) =>
          STATUS_ORDER.indexOf(a.key as ItemLastStatus) -
          STATUS_ORDER.indexOf(b.key as ItemLastStatus),
      );
    } else if (groupBy !== 'credential') {
      grouped.sort((a, b) => a.label.localeCompare(b.label, 'zh-Hans-CN'));
    }

    return grouped;
  }, [pageRows, groupBy]);

  useEffect(() => {
    setPage(1);
  }, [query, statusFilter, modeFilter, enabledFilter, credentialFilter, groupBy]);

  useEffect(() => {
    if (page > pageCount) setPage(pageCount);
  }, [page, pageCount]);

  // 删除后把已经不在列表里的选中项清掉
  useEffect(() => {
    setSelected((current) => {
      if (current.size === 0) return current;
      const ids = new Set((items ?? []).map((item) => item.id));
      const next = new Set([...current].filter((id) => ids.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [items]);

  const allVisibleSelected =
    pageRows.length > 0 && pageRows.every((item) => selected.has(item.id));
  const someVisibleSelected = pageRows.some((item) => selected.has(item.id));

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someVisibleSelected && !allVisibleSelected;
    }
  }, [someVisibleSelected, allVisibleSelected]);

  const filtersActive =
    query.trim() !== '' ||
    statusFilter !== '' ||
    modeFilter !== '' ||
    enabledFilter !== '' ||
    credentialFilter !== '';

  const toggleStatusFilter = (value: string) => {
    setStatusFilter((current) => (current === value ? '' : value));
  };

  const resetFilters = () => {
    setQuery('');
    setStatusFilter('');
    setModeFilter('');
    setEnabledFilter('');
    setCredentialFilter('');
  };

  const toggleSelect = (id: number) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    setSelected((current) => {
      const next = new Set(current);
      if (allVisibleSelected) {
        for (const item of pageRows) next.delete(item.id);
      } else {
        for (const item of pageRows) next.add(item.id);
      }
      return next;
    });
  };

  const clearSelection = () => setSelected(new Set());

  const handleBulkEnabled = async (enabled: boolean) => {
    if (busy) return;
    const targets = (items ?? []).filter(
      (item) => selected.has(item.id) && item.enabled !== enabled,
    );
    if (targets.length === 0) {
      toast.info(`选中的同步项已经全部${enabled ? '启用' : '停用'}`);
      return;
    }
    setBusy('bulk');
    try {
      for (const item of targets) {
        await toggleItem(item.id);
      }
      toast.success(`已${enabled ? '启用' : '停用'} ${targets.length} 个同步项`);
      clearSelection();
      await load();
    } catch (error) {
      toast.error(errorMessage(error));
      await load();
    } finally {
      setBusy(null);
    }
  };

  const handleBulkDelete = async () => {
    if (busy) return;
    const ids = [...selected];
    if (ids.length === 0) return;
    const confirmed = await confirm({
      title: '批量删除同步项',
      message: (
        <>
          确定删除选中的 <strong>{ids.length}</strong> 个同步项吗？它们的运行记录与本地仓库数据都会一并删除，
          且不可恢复。
        </>
      ),
      confirmText: `删除 ${ids.length} 项`,
      danger: true,
    });
    if (!confirmed) return;
    setBusy('bulk');
    try {
      for (const id of ids) {
        await deleteItem(id);
      }
      toast.success(`已删除 ${ids.length} 个同步项`);
      clearSelection();
      await load();
    } catch (error) {
      toast.error(errorMessage(error));
      await load();
    } finally {
      setBusy(null);
    }
  };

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

  const renderRow = (item: ItemDto) => {
    const runBusy = busy === `run-${item.id}`;
    const toggleBusy = busy === `toggle-${item.id}`;
    const isRunning = item.lastStatus === 'running';
    const checked = selected.has(item.id);
    return (
      <tr key={item.id} className={cn(checked && 'is-selected')}>
        <td className="cell-check">
          <input
            type="checkbox"
            className="row-checkbox"
            checked={checked}
            onChange={() => toggleSelect(item.id)}
            aria-label={`选择 ${item.name}`}
          />
        </td>
        <td>
          <Link to={`/items/${item.id}`} className="item-name-link" title={item.name}>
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
            <RowMenu
              label={`${item.name} 的更多操作`}
              items={[
                {
                  key: 'edit',
                  label: '编辑',
                  icon: <IconPencil size={15} />,
                  to: `/items/${item.id}/edit`,
                },
                {
                  key: 'toggle',
                  label: item.enabled ? '停用' : '启用',
                  icon: <IconPower size={15} />,
                  onClick: () => void handleToggle(item),
                  disabled: toggleBusy,
                },
                {
                  key: 'delete',
                  label: '删除',
                  icon: <IconTrash size={15} />,
                  onClick: () => void handleDelete(item),
                  danger: true,
                },
              ]}
            />
          </div>
        </td>
      </tr>
    );
  };

  const loadingFirstScreen = items === null;
  const visibleCount = loadingFirstScreen ? 0 : filtered.length;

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
              hint="点击查看全部"
              active={!filtersActive}
              onClick={resetFilters}
            />
            <StatCard
              icon={<IconCheckCircle size={19} />}
              tone="success"
              label="启用中"
              value={stats.enabled}
              hint={`停用 ${stats.total - stats.enabled} 个`}
              active={enabledFilter === 'on'}
              onClick={() => setEnabledFilter((current) => (current === 'on' ? '' : 'on'))}
            />
            <StatCard
              icon={<IconAlert size={19} />}
              tone="danger"
              label="异常"
              value={stats.abnormal}
              hint="失败或冲突"
              active={statusFilter === 'abnormal'}
              onClick={() => toggleStatusFilter('abnormal')}
            />
            <StatCard
              icon={<IconPlay size={19} />}
              tone="info"
              label="运行中 / 队列中"
              value={`${stats.running} / ${stats.queue}`}
              hint="调度器实时状态"
              active={statusFilter === 'running'}
              onClick={() => toggleStatusFilter('running')}
            />
            <StatCard
              icon={<IconActivity size={19} />}
              tone="warning"
              label="最近 24 小时运行"
              value={stats.runs24h}
              hint={stats.failed24h > 0 ? `失败 ${stats.failed24h} 次` : '暂无失败'}
              to="/runs"
            />
          </>
        )}
      </div>

      <div className="dashboard-band">
        <ActivityCard points={activity} />
        <FailureCard report={failures} />
      </div>

      <section className="card table-card">
        <header className="card-head">
          <div className="card-head-text">
            <h2 className="card-title">同步项</h2>
            <span className="card-count">{items ? items.length : '—'}</span>
          </div>
          <div className="card-head-actions">
            <span className="card-refresh-hint">
                <span className="live-dot" aria-hidden="true" />
                每 10 秒自动刷新
              </span>
            <Link to="/items/new" className="btn btn-primary btn-sm">
              <IconPlus size={15} />
              添加同步项
            </Link>
          </div>
        </header>

        {!loadingFirstScreen && items.length > 0 ? (
          <ListFilterBar
            search={query}
            onSearchChange={setQuery}
            placeholder="搜索名称、地址、凭据"
            filters={[
              {
                key: 'status',
                label: '状态',
                value: statusFilter,
                options: STATUS_OPTIONS,
                onChange: setStatusFilter,
              },
              {
                key: 'mode',
                label: '模式',
                value: modeFilter,
                options: MODE_OPTIONS,
                onChange: setModeFilter,
              },
              {
                key: 'enabled',
                label: '启用',
                value: enabledFilter,
                options: ENABLED_OPTIONS,
                onChange: setEnabledFilter,
              },
              {
                key: 'credential',
                label: '凭据',
                value: credentialFilter,
                options: credentialOptions,
                onChange: setCredentialFilter,
              },
            ]}
            groupValue={groupBy}
            groupOptions={GROUP_OPTIONS}
            onGroupChange={setGroupBy}
            matched={visibleCount}
            total={items.length}
            active={filtersActive}
            onReset={resetFilters}
          />
        ) : null}

        {selected.size > 0 ? (
          <div className="bulk-bar">
            <span className="bulk-count">
              已选 <strong>{selected.size}</strong> 项
            </span>
            <div className="bulk-actions">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy === 'bulk'}
                onClick={() => void handleBulkEnabled(true)}
              >
                启用
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy === 'bulk'}
                onClick={() => void handleBulkEnabled(false)}
              >
                停用
              </button>
              <button
                type="button"
                className="btn btn-danger-ghost btn-sm"
                disabled={busy === 'bulk'}
                onClick={() => void handleBulkDelete()}
              >
                删除
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={busy === 'bulk'}
                onClick={clearSelection}
              >
                取消选择
              </button>
            </div>
          </div>
        ) : null}

        {loadingFirstScreen ? (
          loadError ? (
            <LoadError message={loadError} onRetry={() => void load()} />
          ) : (
            <div className="table-wrap">
              <table className="table items-table">
                <colgroup>
                  <col style={{ width: '3%' }} />
                  <col style={{ width: '13%' }} />
                  <col style={{ width: '22%' }} />
                  <col style={{ width: '8%' }} />
                  <col style={{ width: '10%' }} />
                  <col style={{ width: '12%' }} />
                  <col style={{ width: '11%' }} />
                  <col style={{ width: '21%' }} />
                </colgroup>
                <thead>
                  <tr>
                    <th className="cell-check">
                      <span className="sr-only">选择</span>
                    </th>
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
                  <TableSkeleton rows={5} columns={8} />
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
        ) : visibleCount === 0 ? (
          <div className="filter-empty">
            <span className="filter-empty-icon">
              <IconSearch size={20} />
            </span>
            <p className="filter-empty-title">没有符合条件的同步项</p>
            <p className="filter-empty-hint">试试调整关键词或筛选条件。</p>
            <button type="button" className="btn btn-secondary btn-sm" onClick={resetFilters}>
              重置筛选
            </button>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="table items-table">
              <colgroup>
                <col style={{ width: '3%' }} />
                <col style={{ width: '13%' }} />
                <col style={{ width: '22%' }} />
                <col style={{ width: '8%' }} />
                <col style={{ width: '10%' }} />
                <col style={{ width: '12%' }} />
                <col style={{ width: '11%' }} />
                <col style={{ width: '21%' }} />
              </colgroup>
              <thead>
                <tr>
                  <th className="cell-check">
                    <input
                      ref={selectAllRef}
                      type="checkbox"
                      className="row-checkbox"
                      checked={allVisibleSelected}
                      onChange={toggleSelectAll}
                      aria-label="选择本页全部同步项"
                    />
                  </th>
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
                {groups.map((group) => (
                  <Fragment key={group.key || 'all'}>
                    {groupBy ? (
                      <tr className="group-row">
                        <td colSpan={8}>
                          <span className="group-row-label">{group.label}</span>
                          <span className="group-row-count">{group.rows.length}</span>
                        </td>
                      </tr>
                    ) : null}
                    {group.rows.map(renderRow)}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {!loadingFirstScreen && !groupBy && filtered.length > PAGE_SIZE ? (
          <div className="card-footer">
            <Pagination
              total={filtered.length}
              limit={PAGE_SIZE}
              offset={(currentPage - 1) * PAGE_SIZE}
              onChange={(offset) => setPage(Math.floor(offset / PAGE_SIZE) + 1)}
            />
          </div>
        ) : null}
      </section>
    </div>
  );
}
