/** 分页控件（页码 + 总数 + 上一页/下一页）。 */
import { buildPageItems, cn, totalPages } from '../utils';
import { IconChevronLeft, IconChevronRight } from './Icons';

export interface PaginationProps {
  total: number;
  limit: number;
  offset: number;
  onChange: (offset: number) => void;
  disabled?: boolean;
  className?: string;
}

export function Pagination({
  total,
  limit,
  offset,
  onChange,
  disabled = false,
  className,
}: PaginationProps) {
  const pages = totalPages(total, limit);
  const current = Math.min(pages, Math.floor(offset / limit) + 1);
  const items = buildPageItems(current, pages);
  const goTo = (page: number) => {
    const next = Math.min(Math.max(1, page), pages);
    onChange((next - 1) * limit);
  };

  return (
    <div className={cn('pagination', className)}>
      <span className="pagination-info">
        共 {total} 条
        {total > 0 ? ` · 第 ${current} / ${pages} 页` : ''}
      </span>
      <div className="pagination-controls">
        <button
          type="button"
          className="page-btn"
          onClick={() => goTo(current - 1)}
          disabled={disabled || current <= 1}
          aria-label="上一页"
        >
          <IconChevronLeft size={15} />
        </button>
        {items.map((item, index) =>
          item === 'gap' ? (
            <span key={`gap-${index}`} className="page-gap">
              …
            </span>
          ) : (
            <button
              key={item}
              type="button"
              className={cn('page-btn', item === current && 'is-active')}
              onClick={() => goTo(item)}
              disabled={disabled}
              aria-current={item === current ? 'page' : undefined}
            >
              {item}
            </button>
          ),
        )}
        <button
          type="button"
          className="page-btn"
          onClick={() => goTo(current + 1)}
          disabled={disabled || current >= pages}
          aria-label="下一页"
        >
          <IconChevronRight size={15} />
        </button>
      </div>
    </div>
  );
}
