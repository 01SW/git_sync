/** Gitea 全盘备份实例列表（搜索 / 筛选 / 分组）。 */
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ApiError,
  deleteGiteaInstance,
  listGiteaInstances,
  runGiteaInstance,
  toggleGiteaInstance,
} from '../lib/api';
import { useConfirm } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import {
  IconEye,
  IconPencil,
  IconPlay,
  IconPlus,
  IconPower,
  IconSearch,
  IconServer,
  IconTrash,
} from '../components/Icons';
import { ListFilterBar } from '../components/ListFilterBar';
import { RowMenu } from '../components/RowMenu';
import type { FilterOption } from '../components/ListFilterBar';
import { LoadingBlock } from '../components/Spinner';
import { GiteaInstanceStatusBadge } from '../components/StatusBadge';
import { useToast } from '../components/Toast';
import { useAppUi, usePolling, useRefreshSignal, useRequestGuard } from '../hooks';
import type { GiteaInstanceDto, GiteaInstanceLastStatus } from '../../shared/types';
import {
  cn,
  errorMessage,
  formatDailyAt,
  formatRelativeFuture,
  formatRelativeTime,
  formatSizeKb,
  groupRows,
  matchesQuery,
} from '../utils';

const STATUS_OPTIONS: FilterOption[] = [
  { value: '', label: '全部状态' },
  { value: 'success', label: '成功' },
  { value: 'partial', label: '部分完成' },
  { value: 'failed', label: '失败' },
  { value: 'blocked', label: '等待确认' },
  { value: 'running', label: '备份中' },
  { value: 'never', label: '从未运行' },
];

const ENABLED_OPTIONS: FilterOption[] = [
  { value: '', label: '全部启用' },
  { value: 'on', label: '已启用' },
  { value: 'off', label: '已停用' },
];

const GROUP_OPTIONS: FilterOption[] = [
  { value: '', label: '不分组' },
  { value: 'status', label: '按状态' },
  { value: 'enabled', label: '按启用' },
  { value: 'credential', label: '按凭据' },
];

const STATUS_LABELS: Record<GiteaInstanceLastStatus, string> = {
  never: '从未运行',
  running: '备份中',
  success: '成功',
  partial: '部分完成',
  failed: '失败',
  blocked: '等待确认',
};

const STATUS_ORDER: GiteaInstanceLastStatus[] = [
  'failed',
  'blocked',
  'partial',
  'running',
  'success',
  'never',
];

const CREDENTIAL_PREFIX = 'cred:';

function credentialKeyOf(instance: GiteaInstanceDto): string {
  return instance.tokenCredentialName
    ? `${CREDENTIAL_PREFIX}${instance.tokenCredentialName}`
    : 'none';
}

export function GiteaBackupListPage() {
  const toast = useToast();
  const confirm = useConfirm();
  const { setGlobalError } = useAppUi();
  const guard = useRequestGuard();
  const [instances, setInstances] = useState<GiteaInstanceDto[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [enabledFilter, setEnabledFilter] = useState('');
  const [credentialFilter, setCredentialFilter] = useState('');
  const [groupBy, setGroupBy] = useState('');

  const load = useCallback(async () => {
    const token = guard.begin();
    try {
      const response = await listGiteaInstances();
      if (!guard.isCurrent(token)) return;
      setInstances(response.instances);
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
  useRefreshSignal(() => void load());
  usePolling(load, 10000, true);

  const credentialOptions = useMemo<FilterOption[]>(() => {
    const names = new Set<string>();
    for (const instance of instances ?? []) {
      if (instance.tokenCredentialName) names.add(instance.tokenCredentialName);
    }
    const sorted = [...names].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
    return [
      { value: '', label: '全部凭据' },
      ...sorted.map((name) => ({ value: `${CREDENTIAL_PREFIX}${name}`, label: name })),
      { value: 'none', label: '未指定凭据' },
    ];
  }, [instances]);

  const filtered = useMemo(() => {
    return (instances ?? []).filter((instance) => {
      if (statusFilter && instance.lastStatus !== statusFilter) return false;
      if (enabledFilter === 'on' && !instance.enabled) return false;
      if (enabledFilter === 'off' && instance.enabled) return false;
      if (credentialFilter === 'none' && instance.tokenCredentialName) return false;
      if (
        credentialFilter.startsWith(CREDENTIAL_PREFIX) &&
        credentialKeyOf(instance) !== credentialFilter
      ) {
        return false;
      }
      return matchesQuery(query, [
        instance.name,
        instance.baseUrl,
        instance.tokenCredentialName,
        instance.alertEmails,
        instance.lastMessage,
      ]);
    });
  }, [instances, statusFilter, enabledFilter, credentialFilter, query]);

  const groups = useMemo(() => {
    if (!groupBy) return [{ key: '', label: '', rows: filtered }];

    const keyOf = (instance: GiteaInstanceDto): string => {
      switch (groupBy) {
        case 'status':
          return instance.lastStatus;
        case 'enabled':
          return instance.enabled ? 'on' : 'off';
        case 'credential':
          return credentialKeyOf(instance);
        default:
          return '';
      }
    };

    const labelOf = (key: string): string => {
      switch (groupBy) {
        case 'status':
          return STATUS_LABELS[key as GiteaInstanceLastStatus] ?? key;
        case 'enabled':
          return key === 'on' ? '已启用' : '已停用';
        case 'credential':
          return key === 'none' ? '未指定凭据' : key.slice(CREDENTIAL_PREFIX.length);
        default:
          return key;
      }
    };

    const grouped = groupRows(filtered, keyOf).map((group) => ({
      key: group.key,
      label: labelOf(group.key),
      rows: group.rows,
    }));

    if (groupBy === 'status') {
      grouped.sort(
        (a, b) =>
          STATUS_ORDER.indexOf(a.key as GiteaInstanceLastStatus) -
          STATUS_ORDER.indexOf(b.key as GiteaInstanceLastStatus),
      );
    } else if (groupBy !== 'credential') {
      grouped.sort((a, b) => a.label.localeCompare(b.label, 'zh-Hans-CN'));
    }

    return grouped;
  }, [filtered, groupBy]);

  const filtersActive =
    query.trim() !== '' || statusFilter !== '' || enabledFilter !== '' || credentialFilter !== '';

  const resetFilters = () => {
    setQuery('');
    setStatusFilter('');
    setEnabledFilter('');
    setCredentialFilter('');
  };

  const handleRun = async (instance: GiteaInstanceDto) => {
    if (busy) return;
    setBusy(`run-${instance.id}`);
    try {
      const result = await runGiteaInstance(instance.id);
      toast.success(result.message || '已加入备份队列');
      window.setTimeout(() => void load(), 1200);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        toast.info(error.message || '该实例正在运行中');
      } else {
        toast.error(errorMessage(error));
      }
    } finally {
      setBusy(null);
    }
  };

  const handleToggle = async (instance: GiteaInstanceDto) => {
    if (busy) return;
    setBusy(`toggle-${instance.id}`);
    try {
      const response = await toggleGiteaInstance(instance.id);
      setInstances((current) =>
        current
          ? current.map((entry) => (entry.id === instance.id ? response.instance : entry))
          : current,
      );
      toast.success(
        response.instance.enabled
          ? `已启用「${response.instance.name}」`
          : `已停用「${response.instance.name}」`,
      );
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const handleDelete = async (instance: GiteaInstanceDto) => {
    if (busy) return;
    const confirmed = await confirm({
      title: '删除 Gitea 备份实例',
      message: (
        <>
          确定删除「<strong>{instance.name}</strong>」吗？
          <br />
          默认<strong>保留</strong>本地备份数据（移动到 <code>gitea/_orphaned/</code>）；
          如需连同数据彻底删除，请在编辑页选择「彻底删除」。
        </>
      ),
      confirmText: '删除配置',
      danger: true,
    });
    if (!confirmed) return;
    setBusy(`delete-${instance.id}`);
    try {
      const result = await deleteGiteaInstance(instance.id, false);
      toast.success(
        result.orphanedTo ? `已删除配置，数据已归档到 ${result.orphanedTo}` : '已删除实例',
      );
      setInstances((current) => (current ? current.filter((entry) => entry.id !== instance.id) : current));
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const renderRow = (instance: GiteaInstanceDto) => {
    const running = busy === `run-${instance.id}`;
    return (
      <tr key={instance.id}>
        <td>
          <Link to={`/gitea/${instance.id}`} className="item-name-link" title={instance.name}>
            {instance.name}
          </Link>
          <span className="item-sub">
            <span className={cn('status-dot', instance.enabled ? 'is-on' : 'is-off')} />
            {instance.enabled ? '已启用' : '已停用'}
            {instance.deletionHold ? ' · 等待确认删除' : ''}
          </span>
          <code className="gitea-url" title={instance.baseUrl}>
            {instance.baseUrl}
          </code>
        </td>
        <td>
          <div className="gitea-count">
            <strong>{instance.activeCount}</strong> 纳管
            <span className="muted-text"> / {instance.repoCount} 总数</span>
          </div>
          <span className="item-sub">{formatSizeKb(instance.totalSizeKb)}</span>
        </td>
        <td>
          <div className="gitea-count">
            <strong>{instance.trashedCount}</strong> 个
          </div>
          <span className="item-sub">
            {instance.pendingPurgeCount > 0
              ? `${instance.pendingPurgeCount} 个待清理`
              : '无待清理'}
          </span>
        </td>
        <td>
          <GiteaInstanceStatusBadge status={instance.lastStatus} />
        </td>
        <td>
          <div className="time-cell">
            <span className="time-last" title={instance.lastRunAt ?? undefined}>
              {formatRelativeTime(instance.lastRunAt)}
            </span>
            <span className="time-next">
              {instance.enabled
                ? `下次 ${formatRelativeFuture(instance.nextRunAt)}`
                : '已停用'}
            </span>
          </div>
          <span className="item-sub">{formatDailyAt(instance.dailyAt)}</span>
        </td>
        <td className="cell-message">
          <span className="cell-ellipsis" title={instance.lastMessage ?? undefined}>
            {instance.lastMessage || '—'}
          </span>
        </td>
        <td className="cell-actions">
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-soft btn-xs"
              onClick={() => void handleRun(instance)}
              disabled={running || instance.lastStatus === 'running'}
            >
              <IconPlay size={13} />
              {instance.lastStatus === 'running' ? '运行中' : '备份'}
            </button>
            <Link
              to={`/gitea/${instance.id}`}
              className="icon-btn"
              title="查看详情"
              aria-label="查看详情"
            >
              <IconEye size={16} />
            </Link>
            <RowMenu
              label={`${instance.name} 的更多操作`}
              items={[
                {
                  key: 'edit',
                  label: '编辑',
                  icon: <IconPencil size={15} />,
                  to: `/gitea/${instance.id}/edit`,
                },
                {
                  key: 'toggle',
                  label: instance.enabled ? '停用' : '启用',
                  icon: <IconPower size={15} />,
                  onClick: () => void handleToggle(instance),
                  disabled: busy === `toggle-${instance.id}`,
                },
                {
                  key: 'delete',
                  label: '删除配置',
                  icon: <IconTrash size={15} />,
                  onClick: () => void handleDelete(instance),
                  danger: true,
                  disabled: busy === `delete-${instance.id}`,
                },
              ]}
            />
          </div>
        </td>
      </tr>
    );
  };

  const visibleCount = filtered.length;

  return (
    <div className="page">
      {instances === null ? (
        <div className="card">
          {loadError ? (
            <EmptyState
              icon={<IconServer size={24} />}
              title="加载失败"
              description={loadError}
              action={
                <button type="button" className="btn btn-secondary" onClick={() => void load()}>
                  重试
                </button>
              }
            />
          ) : (
            <LoadingBlock text="正在加载 Gitea 备份实例…" />
          )}
        </div>
      ) : instances.length === 0 ? (
        <div className="card">
          <EmptyState
            icon={<IconServer size={26} />}
            title="还没有 Gitea 备份实例"
            description="添加一个 Gitea 实例地址与只读访问令牌，即可开始全盘镜像备份。建议使用管理员只读 Token，才能看到全部私有仓库。"
            action={
              <Link to="/gitea/new" className="btn btn-primary">
                <IconPlus size={15} />
                添加第一个实例
              </Link>
            }
          />
        </div>
      ) : (
        <section className="card table-card">
          <header className="card-head">
            <div className="card-head-text">
              <h2 className="card-title">备份实例</h2>
              <span className="card-count">{instances.length}</span>
            </div>
            <div className="card-head-actions">
              <span className="card-refresh-hint">
                <span className="live-dot" aria-hidden="true" />
                每 10 秒自动刷新
              </span>
              <Link to="/gitea/new" className="btn btn-primary btn-sm">
                <IconPlus size={15} />
                新建实例
              </Link>
            </div>
          </header>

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
            total={instances.length}
            active={filtersActive}
            onReset={resetFilters}
          />

          {visibleCount === 0 ? (
            <div className="filter-empty">
              <span className="filter-empty-icon">
                <IconSearch size={20} />
              </span>
              <p className="filter-empty-title">没有符合条件的备份实例</p>
              <p className="filter-empty-hint">试试调整关键词或筛选条件。</p>
              <button type="button" className="btn btn-secondary btn-sm" onClick={resetFilters}>
                重置筛选
              </button>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="table gitea-instances-table">
                <colgroup>
                  <col style={{ width: '18%' }} />
                  <col style={{ width: '12%' }} />
                  <col style={{ width: '10%' }} />
                  <col style={{ width: '12%' }} />
                  <col style={{ width: '14%' }} />
                  <col style={{ width: '14%' }} />
                  <col style={{ width: '20%' }} />
                </colgroup>
                <thead>
                  <tr>
                    <th>实例</th>
                    <th>仓库</th>
                    <th>回收站</th>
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
                          <td colSpan={7}>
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
        </section>
      )}
    </div>
  );
}
