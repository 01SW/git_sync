/** 同步项详情：配置信息 + 操作 + 运行记录（有运行中任务时 5 秒轮询）。 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ApiError, getItem, listItemRuns, runItem, toggleItem } from '../lib/api';
import { EmptyState } from '../components/EmptyState';
import {
  IconArchive,
  IconGitBranch,
  IconInfo,
  IconPencil,
  IconPlay,
  IconPower,
  IconRuns,
} from '../components/Icons';
import { Pagination } from '../components/Pagination';
import { RunTable } from '../components/RunTable';
import { LoadingBlock, Spinner } from '../components/Spinner';
import { Badge, EnabledBadge, ItemStatusBadge } from '../components/StatusBadge';
import { useToast } from '../components/Toast';
import { useAppUi, usePolling, useRefreshSignal, useRequestGuard } from '../hooks';
import type { ItemDto, RunDto } from '../../shared/types';
import {
  cn,
  errorMessage,
  formatBranchSpec,
  formatDateTime,
  formatInterval,
  formatRelativeFuture,
  formatRelativeTime,
  parseEmails,
  toNumberId,
} from '../utils';

const PAGE_SIZE = 20;

export function ItemDetailPage() {
  const { id } = useParams<{ id: string }>();
  const toast = useToast();
  const { setGlobalError } = useAppUi();
  const itemId = useMemo(() => toNumberId(id), [id]);

  const [item, setItem] = useState<ItemDto | null>(null);
  const [runs, setRuns] = useState<RunDto[] | null>(null);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [busy, setBusy] = useState<'run' | 'toggle' | null>(null);
  const guard = useRequestGuard();

  const load = useCallback(async () => {
    if (!itemId) {
      setNotFound(true);
      setLoading(false);
      return;
    }
    const token = guard.begin();
    try {
      const [itemResponse, runsResponse] = await Promise.all([
        getItem(itemId),
        listItemRuns(itemId, { limit: PAGE_SIZE, offset }),
      ]);
      if (!guard.isCurrent(token)) return;
      setItem(itemResponse.item);
      setRuns(runsResponse.runs);
      setTotal(runsResponse.total);
      setNotFound(false);
      setGlobalError(null);
    } catch (error) {
      if (!guard.isCurrent(token)) return;
      if (error instanceof ApiError && error.status === 404) {
        setNotFound(true);
      } else {
        setGlobalError(errorMessage(error));
      }
    } finally {
      if (guard.isCurrent(token)) setLoading(false);
    }
  }, [guard, itemId, offset, setGlobalError]);

  useEffect(() => {
    void load();
  }, [load]);

  useRefreshSignal(() => {
    void load();
  });

  const hasRunningRun = runs?.some((run) => run.status === 'running') ?? false;
  const isRunning = hasRunningRun || item?.lastStatus === 'running';
  usePolling(load, 5000, isRunning);

  const handleRun = async () => {
    if (!item || busy) return;
    setBusy('run');
    try {
      const result = await runItem(item.id);
      toast.success(result.message || '已加入执行队列');
      setItem((current) => (current ? { ...current, lastStatus: 'running' } : current));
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

  const handleToggle = async () => {
    if (!item || busy) return;
    setBusy('toggle');
    try {
      const response = await toggleItem(item.id);
      setItem(response.item);
      toast.success(
        response.item.enabled ? `已启用「${response.item.name}」` : `已停用「${response.item.name}」`,
      );
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  if (loading) {
    return (
      <div className="page">
        <div className="card">
          <LoadingBlock text="正在加载同步项详情…" />
        </div>
      </div>
    );
  }

  if (notFound || !item) {
    return (
      <div className="page">
        <div className="card">
          <EmptyState
            icon={<IconGitBranch size={24} />}
            title="同步项不存在"
            description="该同步项可能已被删除，请返回仪表盘查看全部同步项。"
            action={
              <Link to="/" className="btn btn-primary">
                返回仪表盘
              </Link>
            }
          />
        </div>
      </div>
    );
  }

  const alertEmails = parseEmails(item.alertEmails);
  const messageTone =
    item.lastStatus === 'failed'
      ? 'is-danger'
      : item.lastStatus === 'conflict'
        ? 'is-warning'
        : 'is-neutral';

  return (
    <div className="page">
      <nav className="breadcrumbs" aria-label="面包屑">
        <Link to="/">仪表盘</Link>
        <span className="breadcrumb-sep">/</span>
        <span className="breadcrumb-current">{item.name}</span>
      </nav>

      <section className="card detail-card">
        <header className="detail-head">
          <div className="detail-title-wrap">
            <h2 className="detail-name">{item.name}</h2>
            <div className="detail-badges">
              <EnabledBadge enabled={item.enabled} />
              <ItemStatusBadge status={item.lastStatus} />
              <span className="detail-id">#{item.id}</span>
            </div>
          </div>
          <div className="detail-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void handleRun()}
              disabled={busy !== null || item.lastStatus === 'running'}
              title={item.lastStatus === 'running' ? '该同步项正在运行中' : '立即同步'}
            >
              {busy === 'run' ? <Spinner size={14} /> : <IconPlay size={14} />}
              {item.lastStatus === 'running' ? '运行中' : '立即同步'}
            </button>
            <Link to={`/items/${item.id}/edit`} className="btn btn-secondary btn-sm">
              <IconPencil size={14} />
              编辑
            </Link>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void handleToggle()}
              disabled={busy !== null}
            >
              {busy === 'toggle' ? <Spinner size={14} /> : <IconPower size={14} />}
              {item.enabled ? '停用' : '启用'}
            </button>
          </div>
        </header>

        <div className="detail-body">
          <div className="detail-section">
            <h3 className="detail-section-title">仓库地址</h3>
            <dl className="info-grid">
              <div className="info-item info-item-wide">
                <dt>源仓库</dt>
                <dd>
                  <code className="code-block">{item.sourceUrl}</code>
                </dd>
              </div>
              <div className="info-item info-item-wide">
                <dt>目标仓库</dt>
                <dd>
                  {item.targetUrl ? (
                    <code className="code-block">{item.targetUrl}</code>
                  ) : (
                    <span className="info-inline">
                      <Badge tone="neutral">
                        <IconArchive size={12} />
                        本地备份
                      </Badge>
                      <span className="muted-text">仅镜像到服务器数据目录，不推送到远程</span>
                    </span>
                  )}
                </dd>
              </div>
            </dl>
          </div>

          <div className="detail-section">
            <h3 className="detail-section-title">同步配置</h3>
            <dl className="info-grid">
              <div className="info-item">
                <dt>分支</dt>
                <dd>{formatBranchSpec(item.branches)}</dd>
              </div>
              <div className="info-item">
                <dt>同步间隔</dt>
                <dd>{formatInterval(item.intervalSeconds)}</dd>
              </div>
              <div className="info-item">
                <dt>同步标签</dt>
                <dd>{item.syncTags ? '开启' : '关闭'}</dd>
              </div>
              <div className="info-item">
                <dt>源凭据</dt>
                <dd>{item.sourceCredentialName ?? '无（匿名）'}</dd>
              </div>
              <div className="info-item">
                <dt>目标凭据</dt>
                <dd>{item.targetCredentialName ?? '无（匿名）'}</dd>
              </div>
              <div className="info-item info-item-wide">
                <dt>告警邮箱</dt>
                <dd>
                  {alertEmails.length > 0 ? (
                    <span className="email-chips">
                      {alertEmails.map((email) => (
                        <span className="email-chip" key={email}>
                          {email}
                        </span>
                      ))}
                    </span>
                  ) : (
                    <span className="muted-text">使用全局默认告警邮箱</span>
                  )}
                </dd>
              </div>
            </dl>
          </div>

          <div className="detail-section">
            <h3 className="detail-section-title">运行状态</h3>
            <dl className="info-grid">
              <div className="info-item">
                <dt>当前状态</dt>
                <dd>
                  <ItemStatusBadge status={item.lastStatus} />
                </dd>
              </div>
              <div className="info-item">
                <dt>下次运行</dt>
                <dd title={formatDateTime(item.nextRunAt)}>
                  {item.enabled ? formatRelativeFuture(item.nextRunAt) : '已停用'}
                </dd>
              </div>
              <div className="info-item">
                <dt>最近成功</dt>
                <dd title={formatDateTime(item.lastSuccessAt)}>
                  {formatRelativeTime(item.lastSuccessAt)}
                </dd>
              </div>
              <div className="info-item">
                <dt>创建时间</dt>
                <dd>{formatDateTime(item.createdAt)}</dd>
              </div>
            </dl>
          </div>

          {item.lastMessage || item.consecutiveFailures > 0 ? (
            <div className={cn('latest-message', messageTone)}>
              <IconInfo size={15} />
              <span className="latest-message-text">
                最近信息：{item.lastMessage || '—'}
              </span>
              {item.consecutiveFailures > 0 ? (
                <Badge tone="danger">连续失败 {item.consecutiveFailures} 次</Badge>
              ) : null}
            </div>
          ) : null}
        </div>
      </section>

      <section className="card table-card">
        <header className="card-head">
          <div className="card-head-text">
            <h2 className="card-title">运行记录</h2>
            <span className="card-count">{total}</span>
          </div>
          <div className="card-head-actions">
            {isRunning ? <span className="card-refresh-hint">有运行中的任务，每 5 秒自动刷新</span> : null}
            <Link to={`/runs?itemId=${item.id}`} className="link-sm">
              查看全部运行记录 →
            </Link>
          </div>
        </header>

        {runs === null ? (
          <LoadingBlock text="正在加载运行记录…" />
        ) : runs.length === 0 ? (
          <EmptyState
            icon={<IconRuns size={24} />}
            title="暂无运行记录"
            description="任务尚未运行，点击「立即同步」手动触发一次。"
          />
        ) : (
          <>
            <RunTable runs={runs} />
            {total > PAGE_SIZE ? (
              <div className="card-footer">
                <Pagination
                  total={total}
                  limit={PAGE_SIZE}
                  offset={offset}
                  onChange={setOffset}
                />
              </div>
            ) : null}
          </>
        )}
      </section>
    </div>
  );
}
