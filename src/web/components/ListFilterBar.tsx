/** 列表通用工具栏：关键词搜索 + 多条件筛选 + 分组。 */
import { IconClose, IconGroup, IconSearch } from './Icons';

export interface FilterOption {
  value: string;
  label: string;
}

export interface FilterSelect {
  key: string;
  label: string;
  value: string;
  options: FilterOption[];
  onChange: (value: string) => void;
}

export interface ListFilterBarProps {
  search: string;
  onSearchChange: (value: string) => void;
  placeholder: string;
  filters: FilterSelect[];
  groupValue: string;
  groupOptions: FilterOption[];
  onGroupChange: (value: string) => void;
  /** Number of rows left after filtering. */
  matched: number;
  /** Number of rows before filtering. */
  total: number;
  /** True when any search/filter condition is active. */
  active: boolean;
  onReset: () => void;
}

export function ListFilterBar({
  search,
  onSearchChange,
  placeholder,
  filters,
  groupValue,
  groupOptions,
  onGroupChange,
  matched,
  total,
  active,
  onReset,
}: ListFilterBarProps) {
  return (
    <div className="list-toolbar">
      <div className="list-search">
        <IconSearch size={15} className="list-search-icon" />
        <input
          className="input list-search-input"
          type="text"
          value={search}
          placeholder={placeholder}
          aria-label={placeholder}
          onChange={(event) => onSearchChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && search) {
              event.preventDefault();
              onSearchChange('');
            }
          }}
        />
        {search ? (
          <button
            type="button"
            className="list-search-clear"
            aria-label="清除搜索"
            title="清除搜索"
            onClick={() => onSearchChange('')}
          >
            <IconClose size={12} />
          </button>
        ) : null}
      </div>

      {filters.map((filter) => (
        <label className="filter-group" key={filter.key}>
          <select
            className="select select-sm list-filter-select"
            aria-label={filter.label}
            value={filter.value}
            onChange={(event) => filter.onChange(event.target.value)}
          >
            {filter.options.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
      ))}

      <div className="list-toolbar-meta">
        <label className="filter-group list-group-select">
          <span className="filter-label">
            <IconGroup size={13} className="list-group-icon" />
            分组
          </span>
          <select
            className="select select-sm list-filter-select"
            value={groupValue}
            onChange={(event) => onGroupChange(event.target.value)}
          >
            {groupOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        {active ? (
          <>
            <span className="list-match-count" aria-live="polite">
              筛选出 {matched} / {total}
            </span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={onReset}>
              重置
            </button>
          </>
        ) : null}
      </div>
    </div>
  );
}
