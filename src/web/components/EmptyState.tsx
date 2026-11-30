/** 空状态 / 加载失败占位。 */
import type { ReactNode } from 'react';
import { cn } from '../utils';
import { IconAlert } from './Icons';

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('empty-state', className)}>
      {icon ? <div className="empty-icon">{icon}</div> : null}
      <h3 className="empty-title">{title}</h3>
      {description ? <p className="empty-desc">{description}</p> : null}
      {action ? <div className="empty-action">{action}</div> : null}
    </div>
  );
}

export function LoadError({
  message,
  onRetry,
  title = '加载失败',
}: {
  message: string;
  onRetry?: () => void;
  title?: string;
}) {
  return (
    <div className="load-error" role="alert">
      <span className="load-error-icon">
        <IconAlert size={20} />
      </span>
      <div className="load-error-body">
        <h3 className="load-error-title">{title}</h3>
        <p className="load-error-message">{message}</p>
      </div>
      {onRetry ? (
        <button type="button" className="btn btn-secondary btn-sm" onClick={onRetry}>
          重试
        </button>
      ) : null}
    </div>
  );
}
