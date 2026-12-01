/** Gitea 全盘备份实例列表。 */
import { useCallback, useEffect, useState } from 'react';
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
  IconServer,
  IconTrash,
} from '../components/Icons';
import { LoadingBlock } from '../components/Spinner';
import { GiteaInstanceStatusBadge } from '../components/StatusBadge';
import { useToast } from '../components/Toast';
import { useAppUi, usePolling, useRefreshSignal } from '../hooks';
import type { GiteaInstanceDto } from '../../shared/types';
import {
  cn,
  errorMessage,
  formatDailyAt,
  formatRelativeFuture,
  formatRelativeTime,
  formatSizeKb,
} from '../utils';

export function GiteaBackupListPage() {
  const toast = useToast();
  const confirm = useConfirm();
  const { setGlobalError } = useAppUi();
  const [instances, setInstances] = useState<GiteaInstanceDto[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await listGiteaInstances();
      setInstances(response.instances);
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
  useRefreshSignal(() => void load());
  usePolling(load, 10000, true);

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

  return (
    <div className="page">
      <div className="page-heading">
        <div>
          <h1 className="page-title">Gitea 全盘备份</h1>
          <p className="page-subtitle">
            按天遍历 Gitea 实例的全部仓库，镜像代码、历史、分支与标签；云端删除的仓库先进入回收站，保留期结束后才真正删除。
          </p>
        </div>
        <Link to="/gitea/new" className="btn btn-primary">
          <IconPlus size={15} />
          新建备份实例
        </Link>
      </div>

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
            <span className="card-refresh-hint">每 10 秒自动刷新</span>
          </header>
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
                {instances.map((instance) => {
                  const running = busy === `run-${instance.id}`;
                  return (
                    <tr key={instance.id}>
                      <td>
                        <Link to={`/gitea/${instance.id}`} className="item-name-link">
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
                          <Link
                            to={`/gitea/${instance.id}/edit`}
                            className="icon-btn"
                            title="编辑"
                            aria-label="编辑"
                          >
                            <IconPencil size={15} />
                          </Link>
                          <button
                            type="button"
                            className="icon-btn"
                            title={instance.enabled ? '停用' : '启用'}
                            aria-label={instance.enabled ? '停用' : '启用'}
                            disabled={busy === `toggle-${instance.id}`}
                            onClick={() => void handleToggle(instance)}
                          >
                            <IconPower size={15} />
                          </button>
                          <button
                            type="button"
                            className="icon-btn icon-btn-danger"
                            title="删除配置（保留数据）"
                            aria-label="删除配置"
                            disabled={busy === `delete-${instance.id}`}
                            onClick={() => void handleDelete(instance)}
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
        </section>
      )}
    </div>
  );
}
