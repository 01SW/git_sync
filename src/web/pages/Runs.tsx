/** 全局运行记录：筛选同步项 / 状态、分页、展开查看详情与日志。 */
import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { listItems, listRuns } from '../lib/api';
import { EmptyState } from '../components/EmptyState';
import { IconRuns } from '../components/Icons';
import { Pagination } from '../components/Pagination';
import { RunTable } from '../components/RunTable';
import { TableSkeleton } from '../components/Spinner';
import { useAppUi, usePolling, useRefreshSignal, useRequestGuard } from '../hooks';
import type { ItemDto, RunDto, RunStatus } from '../../shared/types';
import { errorMessage } from '../utils';

const PAGE_SIZES = [20, 50, 100] as const;

const TIME_RANGES: ReadonlyArray<{ value: string; label: string; ms?: number }> = [
  { value: '', label: '全部时间' },
  { value: '1h', label: '最近 1 小时', ms: 3600 * 1000 },
  { value: '24h', label: '最近 24 小时', ms: 24 * 3600 * 1000 },
  { value: '7d', label: '最近 7 天', ms: 7 * 24 * 3600 * 1000 },
  { value: '30d', label: '最近 30 天', ms: 30 * 24 * 3600 * 1000 },
];

export function RunsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const initialItemId = searchParams.get('itemId') ?? '';

  const [items, setItems] = useState<ItemDto[]>([]);
  const [runs, setRuns] = useState<RunDto[] | null>(null);
  const [total, setTotal] = useState(0);
  const [itemFilter, setItemFilter] = useState(initialItemId);
  const initialStatus = searchParams.get('status') ?? '';
  const [statusFilter, setStatusFilter] = useState(
    ['running', 'success', 'failed', 'conflict'].includes(initialStatus) ? initialStatus : '',
  );
  const [rangeFilter, setRangeFilter] = useState('');
  const [limit, setLimit] = useState<number>(20);
  const [offset, setOffset] = useState(0);
  const { setGlobalError } = useAppUi();
  const guard = useRequestGuard();

  const load = useCallback(async () => {
    const token = guard.begin();
    try {
      // 每次请求都按当前时刻重算窗口，避免「最近 1 小时」随着页面停留变旧
      const range = TIME_RANGES.find((entry) => entry.value === rangeFilter);
      const since = range?.ms ? new Date(Date.now() - range.ms).toISOString() : undefined;
      const response = await listRuns({
        itemId: itemFilter ? Number(itemFilter) : null,
        status: statusFilter as RunStatus | '',
        since,
        limit,
        offset,
      });
      if (!guard.isCurrent(token)) return;
      setRuns(response.runs);
      setTotal(response.total);
      setGlobalError(null);
    } catch (error) {
      if (!guard.isCurrent(token)) return;
      setGlobalError(errorMessage(error));
      setRuns((current) => current ?? []);
    }
  }, [guard, itemFilter, statusFilter, rangeFilter, limit, offset, setGlobalError]);

  useEffect(() => {
    void load();
  }, [load]);

  // 地址栏里的 status 变化时同步筛选（例如从仪表盘「查看运行记录」跳进来，
  // 或从带参数的链接点回侧边栏的「运行记录」）
  useEffect(() => {
    const raw = searchParams.get('status') ?? '';
    const next = ['running', 'success', 'failed', 'conflict'].includes(raw) ? raw : '';
    setStatusFilter((current) => (current === next ? current : next));
    setOffset(0);
  }, [searchParams]);

  const loadItems = useCallback(async () => {
    try {
      const response = await listItems();
      setItems(response.items);
    } catch {
      /* 同步项筛选下拉失败不阻塞运行记录展示 */
    }
  }, []);

  useEffect(() => {
    void loadItems();
  }, [loadItems]);

  useRefreshSignal(() => {
    void load();
    void loadItems();
  });

  const hasRunning = runs?.some((run) => run.status === 'running') ?? false;
  usePolling(load, 10000, hasRunning);

  const handleItemFilter = (value: string) => {
    setItemFilter(value);
    setOffset(0);
    const next = new URLSearchParams(searchParams);
    if (value) next.set('itemId', value);
    else next.delete('itemId');
    setSearchParams(next, { replace: true });
  };

  const resetFilters = () => {
    setItemFilter('');
    setStatusFilter('');
    setRangeFilter('');
    setOffset(0);
    setSearchParams(new URLSearchParams(), { replace: true });
  };

  const filtered = itemFilter !== '' || statusFilter !== '' || rangeFilter !== '';

  return (
    <div className="page">
      <section className="card table-card">
        <header className="card-head">
          <div className="card-head-text">
            <h2 className="card-title">运行记录</h2>
            <span className="card-count">{runs === null ? '—' : total}</span>
          </div>
          <div className="card-head-actions filter-actions">
            <label className="filter-group">
              <select
                className="select select-sm"
                aria-label="同步项"
                value={itemFilter}
                onChange={(event) => handleItemFilter(event.target.value)}
              >
                <option value="">全部同步项</option>
                {items.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="filter-group">
              <select
                className="select select-sm"
                aria-label="时间范围"
                value={rangeFilter}
                onChange={(event) => {
                  setRangeFilter(event.target.value);
                  setOffset(0);
                }}
              >
                {TIME_RANGES.map((range) => (
                  <option key={range.value} value={range.value}>
                    {range.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="filter-group">
              <select
                className="select select-sm"
                aria-label="状态"
                value={statusFilter}
                onChange={(event) => {
                  setStatusFilter(event.target.value);
                  setOffset(0);
                }}
              >
                <option value="">全部状态</option>
                <option value="running">运行中</option>
                <option value="success">成功</option>
                <option value="failed">失败</option>
                <option value="conflict">冲突</option>
              </select>
            </label>
            <label className="filter-group">
              <select
                className="select select-sm"
                aria-label="每页条数"
                value={limit}
                onChange={(event) => {
                  setLimit(Number(event.target.value));
                  setOffset(0);
                }}
              >
                {PAGE_SIZES.map((size) => (
                  <option key={size} value={size}>
                    每页 {size} 条
                  </option>
                ))}
              </select>
            </label>
            {filtered ? (
              <button type="button" className="btn btn-ghost btn-sm" onClick={resetFilters}>
                重置筛选
              </button>
            ) : null}
          </div>
        </header>

        {runs === null ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>开始时间</th>
                  <th>同步项</th>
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
                <TableSkeleton rows={6} columns={7} />
              </tbody>
            </table>
          </div>
        ) : runs.length === 0 ? (
          <EmptyState
            icon={<IconRuns size={24} />}
            title={filtered ? '没有符合条件的运行记录' : '暂无运行记录'}
            description={
              filtered
                ? '试试调整筛选条件，或重置筛选查看全部运行记录。'
                : '同步任务运行后，执行历史与完整日志会显示在这里。'
            }
            action={
              filtered ? (
                <button type="button" className="btn btn-secondary" onClick={resetFilters}>
                  重置筛选
                </button>
              ) : undefined
            }
          />
        ) : (
          <>
            <RunTable runs={runs} showItem />
            <div className="card-footer">
              <Pagination
                total={total}
                limit={limit}
                offset={offset}
                onChange={setOffset}
              />
            </div>
          </>
        )}
      </section>
    </div>
  );
}
