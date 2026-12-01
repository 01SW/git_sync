/** 状态徽标：同步项状态、运行状态、凭据类型、调度器状态等。 */
import type { ReactNode } from 'react';
import type {
  CredentialType,
  GiteaInstanceLastStatus,
  GiteaRepoLastStatus,
  GiteaRunStatus,
  ItemLastStatus,
  RunStatus,
} from '../../shared/types';
import { cn } from '../utils';

export type BadgeTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger' | 'primary';

export function Badge({
  tone = 'neutral',
  dot = false,
  pulse = false,
  className,
  children,
}: {
  tone?: BadgeTone;
  dot?: boolean;
  pulse?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span className={cn('badge', `badge-${tone}`, className)}>
      {dot ? <span className={cn('badge-dot', pulse && 'badge-dot-pulse')} /> : null}
      {children}
    </span>
  );
}

const ITEM_STATUS_META: Record<ItemLastStatus, { label: string; tone: BadgeTone }> = {
  never: { label: '从未运行', tone: 'neutral' },
  running: { label: '运行中', tone: 'info' },
  success: { label: '成功', tone: 'success' },
  failed: { label: '失败', tone: 'danger' },
  conflict: { label: '冲突', tone: 'warning' },
};

export function ItemStatusBadge({ status }: { status: ItemLastStatus }) {
  const meta = ITEM_STATUS_META[status] ?? ITEM_STATUS_META.never;
  return (
    <Badge tone={meta.tone} dot pulse={status === 'running'}>
      {meta.label}
    </Badge>
  );
}

const RUN_STATUS_META: Record<RunStatus, { label: string; tone: BadgeTone }> = {
  running: { label: '运行中', tone: 'info' },
  success: { label: '成功', tone: 'success' },
  failed: { label: '失败', tone: 'danger' },
  conflict: { label: '冲突', tone: 'warning' },
};

export function RunStatusBadge({ status }: { status: RunStatus }) {
  const meta = RUN_STATUS_META[status] ?? RUN_STATUS_META.running;
  return (
    <Badge tone={meta.tone} dot pulse={status === 'running'}>
      {meta.label}
    </Badge>
  );
}

export function CredentialTypeBadge({ type }: { type: CredentialType }) {
  return type === 'ssh_key' ? (
    <Badge tone="primary">SSH 密钥</Badge>
  ) : (
    <Badge tone="info">HTTPS 令牌</Badge>
  );
}

export function EnabledBadge({ enabled }: { enabled: boolean }) {
  return (
    <Badge tone={enabled ? 'success' : 'neutral'} dot>
      {enabled ? '已启用' : '已停用'}
    </Badge>
  );
}

export function SchedulerBadge({ running }: { running: boolean }) {
  return (
    <Badge tone={running ? 'success' : 'neutral'} dot pulse={running}>
      {running ? '运行中' : '已停止'}
    </Badge>
  );
}

export function TriggerBadge({ trigger }: { trigger: 'schedule' | 'manual' }) {
  return <Badge tone="neutral">{trigger === 'manual' ? '手动' : '定时'}</Badge>;
}

const GITEA_INSTANCE_STATUS_META: Record<
  GiteaInstanceLastStatus,
  { label: string; tone: BadgeTone }
> = {
  never: { label: '从未运行', tone: 'neutral' },
  running: { label: '备份中', tone: 'info' },
  success: { label: '成功', tone: 'success' },
  partial: { label: '部分完成', tone: 'warning' },
  failed: { label: '失败', tone: 'danger' },
  blocked: { label: '等待确认', tone: 'warning' },
};

export function GiteaInstanceStatusBadge({ status }: { status: GiteaInstanceLastStatus }) {
  const meta = GITEA_INSTANCE_STATUS_META[status] ?? GITEA_INSTANCE_STATUS_META.never;
  return (
    <Badge tone={meta.tone} dot pulse={status === 'running'}>
      {meta.label}
    </Badge>
  );
}

const GITEA_REPO_STATUS_META: Record<GiteaRepoLastStatus, { label: string; tone: BadgeTone }> = {
  never: { label: '未备份', tone: 'neutral' },
  active: { label: '已备份', tone: 'success' },
  updated: { label: '有更新', tone: 'primary' },
  unchanged: { label: '无变化', tone: 'neutral' },
  skipped: { label: '已跳过', tone: 'neutral' },
  missing: { label: '缺失待确认', tone: 'warning' },
  error: { label: '失败', tone: 'danger' },
  trashed: { label: '回收站', tone: 'warning' },
  purged: { label: '已清理', tone: 'neutral' },
};

export function GiteaRepoStatusBadge({ status }: { status: GiteaRepoLastStatus }) {
  const meta = GITEA_REPO_STATUS_META[status] ?? GITEA_REPO_STATUS_META.never;
  return <Badge tone={meta.tone}>{meta.label}</Badge>;
}

const GITEA_RUN_STATUS_META: Record<GiteaRunStatus, { label: string; tone: BadgeTone }> = {
  running: { label: '运行中', tone: 'info' },
  success: { label: '成功', tone: 'success' },
  partial: { label: '部分完成', tone: 'warning' },
  failed: { label: '失败', tone: 'danger' },
  blocked: { label: '等待确认', tone: 'warning' },
};

export function GiteaRunStatusBadge({ status }: { status: GiteaRunStatus }) {
  const meta = GITEA_RUN_STATUS_META[status] ?? GITEA_RUN_STATUS_META.running;
  return (
    <Badge tone={meta.tone} dot pulse={status === 'running'}>
      {meta.label}
    </Badge>
  );
}
