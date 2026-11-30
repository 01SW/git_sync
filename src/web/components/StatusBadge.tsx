/** 状态徽标：同步项状态、运行状态、凭据类型、调度器状态等。 */
import type { ReactNode } from 'react';
import type { CredentialType, ItemLastStatus, RunStatus } from '../../shared/types';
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
