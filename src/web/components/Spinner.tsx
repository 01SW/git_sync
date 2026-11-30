/** 加载指示器与骨架屏。 */
import { cn } from '../utils';

export function Spinner({
  size = 18,
  className,
}: {
  size?: number;
  className?: string;
}) {
  return (
    <span
      className={cn('spinner', className)}
      style={{ width: size, height: size }}
      role="status"
      aria-label="加载中"
    />
  );
}

export function LoadingBlock({ text = '加载中…' }: { text?: string }) {
  return (
    <div className="loading-block">
      <Spinner size={20} />
      <span>{text}</span>
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <span className={cn('skeleton', className)} aria-hidden="true" />;
}

/** 表格加载占位行。 */
export function TableSkeleton({ rows = 5, columns = 6 }: { rows?: number; columns?: number }) {
  return (
    <>
      {Array.from({ length: rows }, (_, rowIndex) => (
        <tr key={rowIndex} className="skeleton-row">
          {Array.from({ length: columns }, (_, columnIndex) => (
            <td key={columnIndex}>
              <Skeleton className="skeleton-line" />
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}
