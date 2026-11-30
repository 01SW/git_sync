/** 可展开的运行记录表格：行内展示结构化 detail，按需懒加载完整日志。 */
import { Fragment, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { getRun } from '../lib/api';
import type { BranchAction, BranchSyncResult, RunDto } from '../../shared/types';
import { cn, errorMessage, formatDateTime, formatDuration, shortSha } from '../utils';
import { IconAlert, IconChevronDown } from './Icons';
import { Spinner } from './Spinner';
import { Badge, RunStatusBadge, TriggerBadge } from './StatusBadge';
import type { BadgeTone } from './StatusBadge';

const ACTION_META: Record<BranchAction, { label: string; tone: BadgeTone }> = {
  created: { label: '新建', tone: 'success' },
  fast_forward: { label: '快进', tone: 'success' },
  up_to_date: { label: '已最新', tone: 'neutral' },
  merged: { label: '已合并', tone: 'info' },
  target_ahead: { label: '目标领先', tone: 'warning' },
  conflict: { label: '冲突', tone: 'danger' },
  skipped: { label: '跳过', tone: 'neutral' },
};

function branchNote(branch: BranchSyncResult): string {
  const parts: string[] = [];
  if (branch.sourceSha || branch.targetSha) {
    parts.push(`${shortSha(branch.sourceSha)} → ${shortSha(branch.targetSha)}`);
  }
  if (branch.mergeSha) parts.push(`合并 ${shortSha(branch.mergeSha)}`);
  if (branch.conflicts && branch.conflicts.length > 0) {
    parts.push(`冲突 ${branch.conflicts.length} 个文件`);
  }
  if (branch.detail) parts.push(branch.detail);
  return parts.join(' · ');
}

function RunDetailView({ run }: { run: RunDto }) {
  const detail = run.detail;
  return (
    <div className="run-detail">
      {run.error ? (
        <div className="run-error">
          <IconAlert size={15} />
          <span>{run.error}</span>
        </div>
      ) : null}

      {detail ? (
        <>
          <div className="run-meta">
            <span className="run-meta-item">
              模式 <strong>{detail.mode === 'backup' ? '本地镜像备份' : '仓库同步'}</strong>
            </span>
            <span className="run-meta-item">
              源仓库变更 <strong>{detail.sourceChanged ? '是' : '否'}</strong>
            </span>
            <span className="run-meta-item">
              标签 <strong>{detail.tags.pushed} / {detail.tags.total}</strong>
            </span>
            <span className="run-meta-item">
              通知邮件 <strong>{run.alertSent ? '已发送' : '未发送'}</strong>
            </span>
            {detail.backup ? (
              <span className="run-meta-item">
                备份 HEAD{' '}
                <code className="run-meta-code">
                  {detail.backup.headBranch ?? '—'} @ {shortSha(detail.backup.headSha)}
                </code>
                <span className="muted-text">（{detail.backup.refCount} 个引用）</span>
              </span>
            ) : null}
          </div>

          <div className="run-section">
            <h4 className="run-section-title">分支动作</h4>
            {detail.branches.length === 0 ? (
              <p className="muted-text">没有分支级同步结果。</p>
            ) : (
              <div className="branch-actions">
                {detail.branches.map((branch, index) => {
                  const meta = ACTION_META[branch.action] ?? ACTION_META.skipped;
                  return (
                    <div className="branch-row" key={`${branch.branch}-${index}`}>
                      <code className="branch-name">{branch.branch}</code>
                      <Badge tone={meta.tone}>{meta.label}</Badge>
                      <span className="branch-note">{branchNote(branch) || '—'}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {detail.conflicts.length > 0 ? (
            <div className="run-section">
              <h4 className="run-section-title">冲突文件</h4>
              <div className="conflict-list">
                {detail.conflicts.map((conflict) => (
                  <div className="conflict-item" key={conflict.branch}>
                    <Badge tone="danger">{conflict.branch}</Badge>
                    <div className="conflict-files">
                      {conflict.files.map((file) => (
                        <code className="file-chip" key={file}>
                          {file}
                        </code>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </>
      ) : (
        <p className="muted-text">本次运行没有结构化详情。</p>
      )}
    </div>
  );
}

interface LogState {
  status: 'loading' | 'loaded' | 'error';
  text: string;
  message?: string;
}

export interface RunTableProps {
  runs: RunDto[];
  /** 是否显示「同步项」列（全局运行记录页使用）。 */
  showItem?: boolean;
}

export function RunTable({ runs, showItem = false }: RunTableProps) {
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [logs, setLogs] = useState<Record<number, LogState>>({});
  const [openLogs, setOpenLogs] = useState<Record<number, boolean>>({});
  const logsRef = useRef<Record<number, LogState>>({});

  useEffect(() => {
    logsRef.current = logs;
  }, [logs]);

  const ensureLog = async (runId: number) => {
    const current = logsRef.current[runId];
    if (current && current.status !== 'error') return;
    setLogs((previous) => ({ ...previous, [runId]: { status: 'loading', text: '' } }));
    try {
      const response = await getRun(runId);
      setLogs((previous) => ({
        ...previous,
        [runId]: { status: 'loaded', text: response.run.log ?? '' },
      }));
    } catch (error) {
      setLogs((previous) => ({
        ...previous,
        [runId]: { status: 'error', text: '', message: errorMessage(error) },
      }));
    }
  };

  const toggleExpand = (runId: number) => {
    setExpandedId((current) => (current === runId ? null : runId));
  };

  const toggleLog = (runId: number) => {
    const nextOpen = !(openLogs[runId] ?? false);
    setOpenLogs((previous) => ({ ...previous, [runId]: nextOpen }));
    if (nextOpen) void ensureLog(runId);
  };

  const columns = showItem ? 7 : 6;

  return (
    <div className="table-wrap">
      <table className="table run-table">
        <thead>
          <tr>
            <th>开始时间</th>
            {showItem ? <th>同步项</th> : null}
            <th>触发</th>
            <th>状态</th>
            <th>耗时</th>
            <th>摘要</th>
            <th className="cell-chevron">
              <span className="sr-only">展开</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => {
            const expanded = expandedId === run.id;
            const log = logs[run.id];
            const logExpanded = openLogs[run.id] ?? false;
            return (
              <Fragment key={run.id}>
                <tr
                  className={cn('run-row', expanded && 'is-expanded')}
                  onClick={() => toggleExpand(run.id)}
                >
                  <td className="cell-nowrap">
                    <span title={formatDateTime(run.startedAt)}>{formatDateTime(run.startedAt)}</span>
                  </td>
                  {showItem ? (
                    <td>
                      <Link
                        to={`/items/${run.itemId}`}
                        className="table-link"
                        onClick={(event) => event.stopPropagation()}
                      >
                        {run.itemName ?? `#${run.itemId}`}
                      </Link>
                    </td>
                  ) : null}
                  <td>
                    <TriggerBadge trigger={run.trigger} />
                  </td>
                  <td>
                    <RunStatusBadge status={run.status} />
                  </td>
                  <td className="cell-nowrap">
                    {run.status === 'running' ? '进行中…' : formatDuration(run.durationMs)}
                  </td>
                  <td className="cell-summary">
                    <span className="summary-text" title={run.summary || undefined}>
                      {run.summary || '—'}
                    </span>
                  </td>
                  <td className="cell-chevron">
                    <button
                      type="button"
                      className={cn('expand-btn', expanded && 'is-open')}
                      onClick={(event) => {
                        event.stopPropagation();
                        toggleExpand(run.id);
                      }}
                      aria-expanded={expanded}
                      aria-label={expanded ? '收起详情' : '展开详情'}
                    >
                      <IconChevronDown size={16} />
                    </button>
                  </td>
                </tr>
                {expanded ? (
                  <tr className="run-expand-row">
                    <td colSpan={columns}>
                      <div className="run-expand">
                        <RunDetailView run={run} />
                        <div className="run-log-block">
                          <div className="run-log-head">
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              onClick={() => toggleLog(run.id)}
                              aria-expanded={logExpanded}
                            >
                              <IconChevronDown
                                size={14}
                                className={cn('chevron', logExpanded && 'is-open')}
                              />
                              {logExpanded ? '收起完整日志' : '查看完整日志'}
                            </button>
                            {log?.status === 'loading' ? (
                              <span className="run-log-loading">
                                <Spinner size={13} />
                                加载日志…
                              </span>
                            ) : null}
                          </div>
                          {logExpanded ? (
                            log?.status === 'loading' ? (
                              <div className="run-log-placeholder">正在读取日志…</div>
                            ) : log?.status === 'error' ? (
                              <div className="run-log-error">
                                <span>{log.message ?? '日志加载失败'}</span>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-xs"
                                  onClick={() => void ensureLog(run.id)}
                                >
                                  重试
                                </button>
                              </div>
                            ) : (
                              <pre className="run-log">{log?.text || '（本次运行没有日志输出）'}</pre>
                            )
                          ) : null}
                        </div>
                      </div>
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
