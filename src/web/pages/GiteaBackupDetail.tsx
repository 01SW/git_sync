/** Gitea 全盘备份实例详情：概览 / 仓库 / 回收站 / 运行记录。 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  ApiError,
  getGiteaInstance,
  giteaRunLogUrl,
  listGiteaEvents,
  listGiteaRepos,
  listGiteaRuns,
  listGiteaTrash,
  purgeGiteaRepo,
  resolveGiteaDeletionHold,
  restoreGiteaRepo,
  runGiteaInstance,
  toggleGiteaInstance,
} from '../lib/api';
import type { GiteaEventDto } from '../lib/api';
import { useConfirm } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import {
  IconActivity,
  IconAlert,
  IconArchive,
  IconCheckCircle,
  IconClock,
  IconExternal,
  IconGitBranch,
  IconInfo,
  IconPencil,
  IconPlay,
  IconPower,
  IconRuns,
  IconServer,
  IconTrash,
} from '../components/Icons';
import { Modal } from '../components/Modal';
import { Pagination } from '../components/Pagination';
import { LoadingBlock, Spinner } from '../components/Spinner';
import {
  Badge,
  EnabledBadge,
  GiteaInstanceStatusBadge,
  GiteaRepoStatusBadge,
  GiteaRunStatusBadge,
  TriggerBadge,
} from '../components/StatusBadge';
import { useToast } from '../components/Toast';
import { useAppUi, usePolling, useRefreshSignal, useRequestGuard } from '../hooks';
import type {
  GiteaInstanceDto,
  GiteaRepoDto,
  GiteaRunDto,
  GiteaRunStats,
} from '../../shared/types';
import {
  cn,
  errorMessage,
  formatDailyAt,
  formatDateTime,
  formatDuration,
  formatRelativeFuture,
  formatRelativeTime,
  formatSizeKb,
  shortSha,
  toNumberId,
} from '../utils';

type TabKey = 'overview' | 'repos' | 'trash' | 'runs';

const PAGE_SIZE = 50;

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

const EVENT_LABELS: Record<string, string> = {
  discovered: '新增仓库',
  updated: '仓库更新',
  renamed: '重命名 / 转移',
  missing: '缺失确认',
  trashed: '移入回收站',
  restored: '恢复',
  purged: '彻底清理',
  skipped: '跳过',
  error: '错误',
};

function eventTone(kind: string): 'neutral' | 'success' | 'warning' | 'danger' | 'info' {
  if (kind === 'trashed' || kind === 'missing') return 'warning';
  if (kind === 'error') return 'danger';
  if (kind === 'discovered' || kind === 'restored') return 'success';
  if (kind === 'updated' || kind === 'renamed') return 'info';
  return 'neutral';
}

function StatsGrid({ stats }: { stats: GiteaRunStats }) {
  return (
    <div className="gitea-run-stats">
      <span>仓库 {stats.activeRepos}</span>
      <span>新增 {stats.addedRepos}</span>
      <span>更新 {stats.changedRepos}</span>
      <span>重命名 {stats.renamedRepos}</span>
      <span>缺失 {stats.missingRepos}</span>
      <span>回收站 {stats.trashedRepos}</span>
      <span>清理 {stats.purgedRepos}</span>
      <span className={stats.failedRepos > 0 ? 'is-danger' : undefined}>失败 {stats.failedRepos}</span>
      {stats.addedRefs + stats.updatedRefs + stats.deletedRefs > 0 ? (
        <span>
          引用 +{stats.addedRefs} ~{stats.updatedRefs} -{stats.deletedRefs}
        </span>
      ) : null}
    </div>
  );
}

export function GiteaBackupDetailPage() {
  const { id } = useParams<{ id: string }>();
  const instanceId = useMemo(() => toNumberId(id), [id]);
  const toast = useToast();
  const confirm = useConfirm();
  const { setGlobalError } = useAppUi();

  const [instance, setInstance] = useState<GiteaInstanceDto | null>(null);
  const [events, setEvents] = useState<GiteaEventDto[]>([]);
  const [tab, setTab] = useState<TabKey>('overview');
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const [repos, setRepos] = useState<GiteaRepoDto[]>([]);
  const [reposTotal, setReposTotal] = useState(0);
  const [reposOffset, setReposOffset] = useState(0);
  const [repoQuery, setRepoQuery] = useState('');
  const [repoSearch, setRepoSearch] = useState('');
  const [repoStatus, setRepoStatus] = useState('');
  const [repoKind, setRepoKind] = useState('');
  const [reposLoading, setReposLoading] = useState(false);

  const [trash, setTrash] = useState<GiteaRepoDto[]>([]);
  const [trashTotal, setTrashTotal] = useState(0);
  const [trashOffset, setTrashOffset] = useState(0);
  const [trashLoading, setTrashLoading] = useState(false);

  const [runs, setRuns] = useState<GiteaRunDto[]>([]);
  const [runsTotal, setRunsTotal] = useState(0);
  const [runsOffset, setRunsOffset] = useState(0);
  const [runsLoading, setRunsLoading] = useState(false);
  const [selectedRun, setSelectedRun] = useState<GiteaRunDto | null>(null);
  // 每个列表各用一个请求序号，避免切标签 / 翻页 / 换筛选时旧响应覆盖新数据
  const instanceGuard = useRequestGuard();
  const reposGuard = useRequestGuard();
  const trashGuard = useRequestGuard();
  const runsGuard = useRequestGuard();

  const loadInstance = useCallback(async () => {
    if (!instanceId) {
      setNotFound(true);
      setLoading(false);
      return;
    }
    const token = instanceGuard.begin();
    try {
      const [instanceResponse, eventsResponse] = await Promise.all([
        getGiteaInstance(instanceId),
        listGiteaEvents(instanceId, 30).catch(() => ({ events: [] })),
      ]);
      if (!instanceGuard.isCurrent(token)) return;
      setInstance(instanceResponse.instance);
      setEvents(eventsResponse.events);
      setNotFound(false);
      setGlobalError(null);
    } catch (error) {
      if (!instanceGuard.isCurrent(token)) return;
      if (error instanceof ApiError && error.status === 404) setNotFound(true);
      else setGlobalError(errorMessage(error));
    } finally {
      if (instanceGuard.isCurrent(token)) setLoading(false);
    }
  }, [instanceGuard, instanceId, setGlobalError]);

  useEffect(() => {
    void loadInstance();
  }, [loadInstance]);
  const loadRepos = useCallback(async () => {
    if (!instanceId) return;
    const token = reposGuard.begin();
    setReposLoading(true);
    try {
      const response = await listGiteaRepos(instanceId, {
        state: 'active',
        status: repoStatus || undefined,
        kind: repoKind || undefined,
        q: repoQuery || undefined,
        limit: PAGE_SIZE,
        offset: reposOffset,
      });
      if (!reposGuard.isCurrent(token)) return;
      setRepos(response.repos);
      setReposTotal(response.total);
    } catch (error) {
      if (!reposGuard.isCurrent(token)) return;
      toast.error(errorMessage(error));
    } finally {
      if (reposGuard.isCurrent(token)) setReposLoading(false);
    }
  }, [instanceId, repoQuery, repoStatus, repoKind, reposOffset, reposGuard, toast]);

  const loadTrash = useCallback(async () => {
    if (!instanceId) return;
    const token = trashGuard.begin();
    setTrashLoading(true);
    try {
      const response = await listGiteaTrash(instanceId, { limit: PAGE_SIZE, offset: trashOffset });
      if (!trashGuard.isCurrent(token)) return;
      setTrash(response.repos);
      setTrashTotal(response.total);
    } catch (error) {
      if (!trashGuard.isCurrent(token)) return;
      toast.error(errorMessage(error));
    } finally {
      if (trashGuard.isCurrent(token)) setTrashLoading(false);
    }
  }, [instanceId, trashOffset, trashGuard, toast]);

  const loadRuns = useCallback(async () => {
    if (!instanceId) return;
    const token = runsGuard.begin();
    setRunsLoading(true);
    try {
      const response = await listGiteaRuns(instanceId, { limit: PAGE_SIZE, offset: runsOffset });
      if (!runsGuard.isCurrent(token)) return;
      setRuns(response.runs);
      setRunsTotal(response.total);
    } catch (error) {
      if (!runsGuard.isCurrent(token)) return;
      toast.error(errorMessage(error));
    } finally {
      if (runsGuard.isCurrent(token)) setRunsLoading(false);
    }
  }, [instanceId, runsOffset, runsGuard, toast]);

  useEffect(() => {
    if (tab === 'repos') void loadRepos();
  }, [tab, loadRepos]);
  useEffect(() => {
    if (tab === 'trash') void loadTrash();
  }, [tab, loadTrash]);
  useEffect(() => {
    if (tab === 'runs') void loadRuns();
  }, [tab, loadRuns]);

  useRefreshSignal(() => {
    void loadInstance();
    if (tab === 'repos') void loadRepos();
    if (tab === 'trash') void loadTrash();
    if (tab === 'runs') void loadRuns();
  });

  const isRunning = instance?.lastStatus === 'running';
  usePolling(
    async () => {
      await loadInstance();
      if (tab === 'repos') await loadRepos();
      if (tab === 'trash') await loadTrash();
      if (tab === 'runs') await loadRuns();
    },
    5000,
    Boolean(isRunning),
  );

  const handleRun = async () => {
    if (!instance || busy) return;
    setBusy('run');
    try {
      const result = await runGiteaInstance(instance.id);
      toast.success(result.message || '已加入备份队列');
      setInstance((current) => (current ? { ...current, lastStatus: 'running' } : current));
      window.setTimeout(() => void loadInstance(), 1200);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) toast.info(error.message);
      else toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const handleToggle = async () => {
    if (!instance || busy) return;
    setBusy('toggle');
    try {
      const response = await toggleGiteaInstance(instance.id);
      setInstance(response.instance);
      toast.success(response.instance.enabled ? '已启用定时备份' : '已停用定时备份');
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const handleDeletionHold = async (action: 'confirm' | 'dismiss') => {
    if (!instance || busy) return;
    if (action === 'confirm') {
      const ok = await confirm({
        title: '确认删除这些仓库',
        message: (
          <>
            本轮检测到的消失仓库会被<strong>移入回收站</strong>（仍保留本地镜像，保留期内可恢复）。
            请确认不是 Token 权限或 API 异常导致的误报。
          </>
        ),
        confirmText: '确认删除',
        danger: true,
      });
      if (!ok) return;
    }
    setBusy(`hold-${action}`);
    try {
      const result = await resolveGiteaDeletionHold(instance.id, action);
      toast.success(result.message);
      await loadInstance();
      if (action === 'confirm' && result.runId) {
        setInstance((current) => (current ? { ...current, lastStatus: 'running' } : current));
      }
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const handleRestore = async (repo: GiteaRepoDto) => {
    if (!instance || busy) return;
    const ok = await confirm({
      title: '从回收站恢复',
      message: (
        <>
          将「<strong>{repo.fullName}</strong>」移回正常备份目录？如果云端仓库仍然不存在，下一轮备份会重新计时并再次进入回收站。
        </>
      ),
      confirmText: '恢复',
    });
    if (!ok) return;
    setBusy(`restore-${repo.id}`);
    try {
      await restoreGiteaRepo(instance.id, repo.id);
      toast.success(`已恢复「${repo.fullName}」`);
      await Promise.all([loadInstance(), loadTrash()]);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const handlePurge = async (repo: GiteaRepoDto) => {
    if (!instance || busy) return;
    const ok = await confirm({
      title: '彻底删除回收站仓库',
      message: (
        <>
          确定<strong>永久删除</strong>「<strong>{repo.fullName}</strong>」的本地镜像吗？该操作不可恢复。
        </>
      ),
      confirmText: '永久删除',
      danger: true,
    });
    if (!ok) return;
    setBusy(`purge-${repo.id}`);
    try {
      await purgeGiteaRepo(instance.id, repo.id);
      toast.success(`已永久删除「${repo.fullName}」`);
      await Promise.all([loadInstance(), loadTrash()]);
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
          <LoadingBlock text="正在加载 Gitea 备份实例…" />
        </div>
      </div>
    );
  }

  if (notFound || !instance) {
    return (
      <div className="page">
        <div className="card">
          <EmptyState
            icon={<IconServer size={24} />}
            title="Gitea 备份实例不存在"
            description="该实例可能已被删除，请返回列表查看全部实例。"
            action={
              <Link to="/gitea" className="btn btn-primary">
                返回 Gitea 备份
              </Link>
            }
          />
        </div>
      </div>
    );
  }

  const tabs: Array<{ key: TabKey; label: string; count?: number }> = [
    { key: 'overview', label: '概览' },
    { key: 'repos', label: '仓库', count: instance.activeCount },
    { key: 'trash', label: '回收站', count: instance.trashedCount },
    { key: 'runs', label: '运行记录' },
  ];

  return (
    <div className="page">
      <nav className="breadcrumbs" aria-label="面包屑">
        <Link to="/gitea">Gitea 备份</Link>
        <span className="breadcrumb-sep">/</span>
        <span className="breadcrumb-current">{instance.name}</span>
      </nav>

      <section className="card detail-card">
        <header className="detail-head">
          <div className="detail-title-wrap">
            <h2 className="detail-name">{instance.name}</h2>
            <div className="detail-badges">
              <EnabledBadge enabled={instance.enabled} />
              <GiteaInstanceStatusBadge status={instance.lastStatus} />
              {instance.isAdmin === false ? <Badge tone="warning">非管理员 Token</Badge> : null}
              {instance.deletionHold ? <Badge tone="warning">删除待确认</Badge> : null}
              <span className="detail-id">#{instance.id}</span>
            </div>
            <code className="detail-url">{instance.baseUrl}</code>
          </div>
          <div className="detail-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void handleRun()}
              disabled={busy !== null || isRunning}
            >
              {busy === 'run' ? <Spinner size={14} /> : <IconPlay size={14} />}
              {isRunning ? '备份中' : '立即备份'}
            </button>
            <Link to={`/gitea/${instance.id}/edit`} className="btn btn-secondary btn-sm">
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
              {instance.enabled ? '停用' : '启用'}
            </button>
          </div>
        </header>

        {instance.deletionHold ? (
          <div className="gitea-alert-banner" role="alert">
            <span className="gitea-alert-icon">
              <IconAlert size={18} />
            </span>
            <div className="gitea-alert-body">
              <strong>检测到大量仓库消失，自动清理已暂停</strong>
              <span>
                请确认 Gitea 中的仓库确实被删除，且 Token 仍为管理员权限。确认后会将已核实 404 的仓库移入回收站；
                忽略则清零缺失计数并在下一轮重新判断。
              </span>
            </div>
            <div className="gitea-alert-actions">
              <button
                type="button"
                className="btn btn-danger btn-sm"
                disabled={busy !== null}
                onClick={() => void handleDeletionHold('confirm')}
              >
                确认删除
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy !== null}
                onClick={() => void handleDeletionHold('dismiss')}
              >
                忽略并重扫
              </button>
            </div>
          </div>
        ) : null}

        <div className="gitea-tabs" role="tablist">
          {tabs.map((entry) => (
            <button
              key={entry.key}
              type="button"
              role="tab"
              aria-selected={tab === entry.key}
              className={cn('gitea-tab', tab === entry.key && 'is-active')}
              onClick={() => setTab(entry.key)}
            >
              {entry.label}
              {entry.count !== undefined ? <span className="gitea-tab-count">{entry.count}</span> : null}
            </button>
          ))}
        </div>
      </section>

      {tab === 'overview' ? (
        <>
          <div className="stat-grid stat-grid-4">
            <StatCard
              icon={<IconServer size={18} />}
              tone="primary"
              label="纳管仓库"
              value={instance.activeCount}
              hint={`共识别 ${instance.repoCount} 个`}
            />
            <StatCard
              icon={<IconArchive size={18} />}
              tone="warning"
              label="回收站"
              value={instance.trashedCount}
              hint={
                instance.pendingPurgeCount > 0
                  ? `${instance.pendingPurgeCount} 个等待到期清理`
                  : '无待清理'
              }
            />
            <StatCard
              icon={<IconGitBranch size={18} />}
              tone="info"
              label="本地占用（估算）"
              value={formatSizeKb(instance.totalSizeKb)}
              hint="按 Gitea 仓库大小估算，含回收站"
            />
            <StatCard
              icon={<IconClock size={18} />}
              tone={
                instance.lastStatus === 'failed'
                  ? 'danger'
                  : instance.lastStatus === 'blocked' || instance.lastStatus === 'partial'
                    ? 'warning'
                    : 'success'
              }
              label="最近运行"
              value={formatRelativeTime(instance.lastRunAt)}
              hint={instance.enabled ? `下次 ${formatRelativeFuture(instance.nextRunAt)}` : '定时已停用'}
            />
          </div>

          <section className="card">
            <header className="card-head">
              <div className="card-head-text">
                <h2 className="card-title">配置概要</h2>
              </div>
            </header>
            <div className="detail-body">
              <dl className="info-grid">
                <div className="info-item info-item-wide">
                  <dt>Gitea 地址</dt>
                  <dd>
                    <a href={instance.baseUrl} target="_blank" rel="noreferrer" className="inline-link">
                      {instance.baseUrl}
                      <IconExternal size={13} />
                    </a>
                  </dd>
                </div>
                <div className="info-item">
                  <dt>访问令牌</dt>
                  <dd>{instance.tokenCredentialName ?? '—'}</dd>
                </div>
                <div className="info-item">
                  <dt>身份</dt>
                  <dd>
                    {instance.isAdmin === null
                      ? '未检测'
                      : instance.isAdmin
                        ? '管理员（可枚举全部仓库）'
                        : '非管理员（仅可见仓库，禁止自动删除）'}
                  </dd>
                </div>
                <div className="info-item">
                  <dt>调度</dt>
                  <dd>{formatDailyAt(instance.dailyAt)}（服务器时区）</dd>
                </div>
                <div className="info-item">
                  <dt>回收站保留</dt>
                  <dd>{instance.retentionDays === 0 ? '永不自动清理' : `${instance.retentionDays} 天`}</dd>
                </div>
                <div className="info-item">
                  <dt>并发 / 超时</dt>
                  <dd>
                    {instance.concurrency} 个并发 · {instance.timeoutSeconds}s
                  </dd>
                </div>
                <div className="info-item">
                  <dt>备份范围</dt>
                  <dd>
                    {instance.includeArchived ? '含归档' : '不含归档'} ·{' '}
                    {instance.includeForks ? '含 Fork' : '不含 Fork'} ·{' '}
                    {instance.includeWikis ? '含 Wiki' : '不含 Wiki'} ·{' '}
                    {instance.fetchLfs ? '含 LFS' : '不含 LFS'}
                  </dd>
                </div>
                <div className="info-item">
                  <dt>删除安全阀</dt>
                  <dd>
                    单轮消失 ≥ {instance.guardMin} 个且 ≥ {instance.guardPercent}% 时暂停；连续{' '}
                    {instance.confirmScans} 轮确认
                  </dd>
                </div>
                <div className="info-item info-item-wide">
                  <dt>排除规则</dt>
                  <dd>
                    {instance.excludePattern ? (
                      <code className="code-inline">{instance.excludePattern}</code>
                    ) : (
                      '无'
                    )}
                  </dd>
                </div>
                <div className="info-item info-item-wide">
                  <dt>告警邮箱</dt>
                  <dd>{instance.alertEmails || '使用全局默认'}</dd>
                </div>
                <div className="info-item info-item-wide">
                  <dt>最近信息</dt>
                  <dd
                    className={cn(
                      instance.lastStatus === 'failed'
                        ? 'text-danger'
                        : (instance.lastStatus === 'blocked' || instance.lastStatus === 'partial') &&
                          'text-warning',
                    )}
                  >
                    {instance.lastMessage || '—'}
                  </dd>
                </div>
              </dl>
            </div>
          </section>

          <section className="card table-card">
            <header className="card-head">
              <div className="card-head-text">
                <h2 className="card-title">最近事件</h2>
              </div>
              <span className="card-refresh-hint">新增 / 重命名 / 缺失 / 回收站 / 清理</span>
            </header>
            {events.length === 0 ? (
              <EmptyState
                icon={<IconActivity size={22} />}
                title="还没有事件"
                description="第一次备份完成后，这里会显示仓库变更、删除与清理记录。"
              />
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>类型</th>
                      <th>详情</th>
                    </tr>
                  </thead>
                  <tbody>
                    {events.map((event) => (
                      <tr key={event.id}>
                        <td className="cell-nowrap" title={formatDateTime(event.createdAt)}>
                          {formatRelativeTime(event.createdAt)}
                        </td>
                        <td>
                          <Badge tone={eventTone(event.kind)}>{EVENT_LABELS[event.kind] ?? event.kind}</Badge>
                        </td>
                        <td className="cell-message">
                          <span className="cell-ellipsis" title={event.detailJson ?? undefined}>
                            {event.detailJson || '—'}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      ) : null}

      {tab === 'repos' ? (
        <section className="card table-card">
          <header className="card-head">
            <div className="card-head-text">
              <h2 className="card-title">仓库</h2>
              <span className="card-count">{reposTotal}</span>
            </div>
            <div className="card-head-actions gitea-search">
              <select
                className="select select-sm"
                aria-label="按状态筛选"
                value={repoStatus}
                onChange={(event) => {
                  setRepoStatus(event.target.value);
                  setReposOffset(0);
                }}
              >
                <option value="">全部状态</option>
                <option value="updated">有更新</option>
                <option value="active">已备份</option>
                <option value="unchanged">无变化</option>
                <option value="never">未备份</option>
                <option value="skipped">已跳过</option>
                <option value="missing">缺失待确认</option>
                <option value="error">失败</option>
              </select>
              <select
                className="select select-sm"
                aria-label="按仓库类型筛选"
                value={repoKind}
                onChange={(event) => {
                  setRepoKind(event.target.value);
                  setReposOffset(0);
                }}
              >
                <option value="">全部类型</option>
                <option value="normal">普通仓库</option>
                <option value="archived">归档</option>
                <option value="fork">Fork</option>
              </select>
              <input
                className="input input-sm"
                type="search"
                placeholder="搜索 owner/repo"
                value={repoSearch}
                onChange={(event) => setRepoSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    setReposOffset(0);
                    setRepoQuery(repoSearch.trim());
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  setReposOffset(0);
                  setRepoQuery(repoSearch.trim());
                }}
              >
                搜索
              </button>
            </div>
          </header>
          {reposLoading ? (
            <LoadingBlock text="正在加载仓库…" />
          ) : repos.length === 0 ? (
            <EmptyState
              icon={<IconGitBranch size={22} />}
              title={repoQuery || repoStatus || repoKind ? '没有匹配的仓库' : '还没有仓库'}
              description={
                repoQuery || repoStatus || repoKind
                  ? '换个关键词或调整筛选条件试试。'
                  : '实例创建后，手动「立即备份」一次，或等待下一次定时任务。'
              }
            />
          ) : (
            <>
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>仓库</th>
                      <th>状态</th>
                      <th>分支 / 标签</th>
                      <th>HEAD</th>
                      <th>最近变更</th>
                      <th>最近同步</th>
                      <th>大小</th>
                      <th>最近错误</th>
                    </tr>
                  </thead>
                  <tbody>
                    {repos.map((repo) => (
                      <tr key={repo.id}>
                        <td>
                          <a
                            href={`${instance.baseUrl}/${repo.fullName}`}
                            target="_blank"
                            rel="noreferrer"
                            className="item-name-link"
                          >
                            {repo.fullName}
                          </a>
                          <span className="item-sub">
                            {repo.isPrivate ? '私有' : '公开'}
                            {repo.isArchived ? ' · 归档' : ''}
                            {repo.isFork ? ' · Fork' : ''}
                          </span>
                        </td>
                        <td>
                          <GiteaRepoStatusBadge status={repo.lastStatus} />
                        </td>
                        <td className="cell-nowrap">
                          {repo.branchCount} / {repo.tagCount}
                        </td>
                        <td className="cell-nowrap">
                          {repo.headBranch ? (
                            <span title={repo.headSha ?? undefined}>
                              {repo.headBranch}@{shortSha(repo.headSha)}
                            </span>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td>
                          <div className="time-cell">
                            <span className="time-last" title={repo.lastCommitSubject ?? undefined}>
                              {repo.lastCommitSubject
                                ? repo.lastCommitSubject.length > 28
                                  ? `${repo.lastCommitSubject.slice(0, 28)}…`
                                  : repo.lastCommitSubject
                                : '—'}
                            </span>
                            <span className="time-next">{formatRelativeTime(repo.lastChangeAt)}</span>
                          </div>
                        </td>
                        <td className="cell-nowrap" title={formatDateTime(repo.lastSyncedAt)}>
                          {formatRelativeTime(repo.lastSyncedAt)}
                        </td>
                        <td className="cell-nowrap">{formatSizeKb(repo.sizeKb)}</td>
                        <td className="cell-message">
                          <span
                            className={cn(
                              'cell-ellipsis',
                              repo.lastStatus === 'error' && 'text-danger',
                              repo.lastStatus === 'missing' && 'text-warning',
                            )}
                            title={repo.lastError ?? undefined}
                          >
                            {repo.lastError || '—'}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pagination
                total={reposTotal}
                limit={PAGE_SIZE}
                offset={reposOffset}
                onChange={setReposOffset}
                disabled={reposLoading}
              />
            </>
          )}
        </section>
      ) : null}

      {tab === 'trash' ? (
        <section className="card table-card">
          <header className="card-head">
            <div className="card-head-text">
              <h2 className="card-title">回收站</h2>
              <span className="card-count">{trashTotal}</span>
            </div>
            <span className="card-refresh-hint">
              保留 {instance.retentionDays === 0 ? '永不自动清理' : `${instance.retentionDays} 天`}
            </span>
          </header>
          {trashLoading ? (
            <LoadingBlock text="正在加载回收站…" />
          ) : trash.length === 0 ? (
            <EmptyState
              icon={<IconArchive size={22} />}
              title="回收站是空的"
              description="云端删除的仓库会先移动到这里，保留期结束后才真正删除。"
            />
          ) : (
            <>
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>仓库</th>
                      <th>删除时间</th>
                      <th>清理时间</th>
                      <th>大小</th>
                      <th className="cell-actions">
                        <span className="sr-only">操作</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {trash.map((repo) => (
                      <tr key={repo.id}>
                        <td>
                          <span className="item-name-link">{repo.fullName}</span>
                          <span className="item-sub">id={repo.remoteId}</span>
                        </td>
                        <td className="cell-nowrap" title={formatDateTime(repo.deletedAt)}>
                          {formatRelativeTime(repo.deletedAt)}
                        </td>
                        <td className="cell-nowrap" title={formatDateTime(repo.purgeAfter)}>
                          {repo.purgeAfter
                            ? formatRelativeFuture(repo.purgeAfter)
                            : '永不自动清理'}
                        </td>
                        <td className="cell-nowrap">{formatSizeKb(repo.sizeKb)}</td>
                        <td className="cell-actions">
                          <div className="row-actions">
                            <button
                              type="button"
                              className="btn btn-soft btn-xs"
                              disabled={busy !== null}
                              onClick={() => void handleRestore(repo)}
                            >
                              <IconCheckCircle size={13} />
                              恢复
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger btn-xs"
                              disabled={busy !== null}
                              onClick={() => void handlePurge(repo)}
                            >
                              <IconTrash size={13} />
                              彻底删除
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pagination
                total={trashTotal}
                limit={PAGE_SIZE}
                offset={trashOffset}
                onChange={setTrashOffset}
                disabled={trashLoading}
              />
            </>
          )}
        </section>
      ) : null}

      {tab === 'runs' ? (
        <section className="card table-card">
          <header className="card-head">
            <div className="card-head-text">
              <h2 className="card-title">运行记录</h2>
              <span className="card-count">{runsTotal}</span>
            </div>
            <span className="card-refresh-hint">每次备份的统计、错误与完整日志</span>
          </header>
          {runsLoading ? (
            <LoadingBlock text="正在加载运行记录…" />
          ) : runs.length === 0 ? (
            <EmptyState
              icon={<IconRuns size={22} />}
              title="还没有运行记录"
              description="点击「立即备份」开始第一次全盘备份。"
            />
          ) : (
            <>
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>开始时间</th>
                      <th>触发</th>
                      <th>状态</th>
                      <th>摘要</th>
                      <th>耗时</th>
                      <th>告警</th>
                      <th className="cell-actions">
                        <span className="sr-only">操作</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {runs.map((run) => (
                      <tr key={run.id}>
                        <td className="cell-nowrap" title={formatDateTime(run.startedAt)}>
                          {formatRelativeTime(run.startedAt)}
                        </td>
                        <td>
                          <TriggerBadge trigger={run.trigger} />
                        </td>
                        <td>
                          <GiteaRunStatusBadge status={run.status} />
                        </td>
                        <td className="cell-message">
                          <span className="cell-ellipsis" title={run.summary}>
                            {run.summary || '—'}
                          </span>
                        </td>
                        <td className="cell-nowrap">{formatDuration(run.durationMs)}</td>
                        <td>{run.alertSent ? <Badge tone="warning">已发送</Badge> : '—'}</td>
                        <td className="cell-actions">
                          <div className="row-actions">
                            <button
                              type="button"
                              className="btn btn-soft btn-xs"
                              onClick={() => setSelectedRun(run)}
                            >
                              详情
                            </button>
                            {run.logPath ? (
                              <a
                                href={giteaRunLogUrl(run.id)}
                                className="icon-btn"
                                title="下载完整日志"
                                aria-label="下载完整日志"
                              >
                                <IconRuns size={15} />
                              </a>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pagination
                total={runsTotal}
                limit={PAGE_SIZE}
                offset={runsOffset}
                onChange={setRunsOffset}
                disabled={runsLoading}
              />
            </>
          )}
        </section>
      ) : null}

      <Modal
        open={selectedRun !== null}
        title={selectedRun ? `运行 #${selectedRun.id}` : '运行详情'}
        description={selectedRun ? selectedRun.summary : undefined}
        onClose={() => setSelectedRun(null)}
        width={760}
        footer={
          <>
            {selectedRun?.logPath ? (
              <a href={giteaRunLogUrl(selectedRun.id)} className="btn btn-secondary">
                下载完整日志
              </a>
            ) : null}
            <button type="button" className="btn btn-primary" onClick={() => setSelectedRun(null)}>
              关闭
            </button>
          </>
        }
      >
        {selectedRun ? (
          <div className="gitea-run-detail">
            <dl className="info-grid">
              <div className="info-item">
                <dt>状态</dt>
                <dd>
                  <GiteaRunStatusBadge status={selectedRun.status} />
                </dd>
              </div>
              <div className="info-item">
                <dt>耗时</dt>
                <dd>{formatDuration(selectedRun.durationMs)}</dd>
              </div>
              <div className="info-item">
                <dt>开始</dt>
                <dd>{formatDateTime(selectedRun.startedAt)}</dd>
              </div>
              <div className="info-item">
                <dt>结束</dt>
                <dd>{formatDateTime(selectedRun.finishedAt)}</dd>
              </div>
            </dl>
            {selectedRun.stats ? <StatsGrid stats={selectedRun.stats} /> : null}
            {selectedRun.detail && selectedRun.detail.errors.length > 0 ? (
              <div className="gitea-run-section">
                <h4>
                  <IconAlert size={14} /> 失败仓库
                </h4>
                <ul className="gitea-error-list">
                  {selectedRun.detail.errors.map((error) => (
                    <li key={`${error.remoteId}-${error.message}`}>
                      <strong>{error.fullName}</strong>
                      <span>{error.message}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {selectedRun.detail && selectedRun.detail.changes.length > 0 ? (
              <div className="gitea-run-section">
                <h4>
                  <IconInfo size={14} /> 变更明细
                </h4>
                <ul className="gitea-change-list">
                  {selectedRun.detail.changes.slice(0, 100).map((change, index) => (
                    <li key={`${change.remoteId}-${change.kind}-${index}`}>
                      <Badge tone={eventTone(change.kind)}>
                        {EVENT_LABELS[change.kind] ?? change.kind}
                      </Badge>
                      <span>{change.fullName}</span>
                      {change.oldFullName ? <span className="muted-text">← {change.oldFullName}</span> : null}
                      {change.refs ? (
                        <span className="muted-text">
                          +{change.refs.added.length} ~{change.refs.updated.length} -
                          {change.refs.deleted.length}
                        </span>
                      ) : null}
                      {change.detail ? <span className="muted-text">{change.detail}</span> : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {selectedRun.detail && selectedRun.detail.warnings.length > 0 ? (
              <div className="gitea-run-section">
                <h4>
                  <IconAlert size={14} /> 警告
                </h4>
                <ul className="gitea-error-list">
                  {selectedRun.detail.warnings.map((warning) => (
                    <li key={warning}>
                      <span>{warning}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
