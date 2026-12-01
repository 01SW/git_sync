/** 行内「更多操作」菜单：portal 渲染，避免被表格卡片的 overflow 裁掉。 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { cn } from '../utils';
import { IconMore } from './Icons';

export interface RowMenuItem {
  key: string;
  label: string;
  icon?: ReactNode;
  /** 与 onClick 二选一：有 to 时渲染为路由链接。 */
  to?: string;
  onClick?: () => void;
  danger?: boolean;
  disabled?: boolean;
}

export interface RowMenuProps {
  /** 无障碍名称，例如「博客仓库同步 的更多操作」。 */
  label: string;
  items: RowMenuItem[];
}

const MENU_WIDTH = 168;
const MENU_GAP = 6;

export function RowMenu({ label, items }: RowMenuProps) {
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ top?: number; bottom?: number; left: number }>({
    top: 0,
    left: 0,
  });

  const place = useCallback(() => {
    const button = buttonRef.current;
    if (!button) return;
    const rect = button.getBoundingClientRect();
    const menuHeight = menuRef.current?.offsetHeight || items.length * 34 + 8;
    const opensUp = rect.bottom + MENU_GAP + menuHeight > window.innerHeight - 8;
    const left = Math.max(8, Math.min(rect.right - MENU_WIDTH, window.innerWidth - MENU_WIDTH - 8));
    // 向上展开时用 bottom 定位，菜单底边贴住按钮上方，不依赖测量高度
    setPosition(
      opensUp
        ? { bottom: window.innerHeight - rect.top + MENU_GAP, left }
        : { top: rect.bottom + MENU_GAP, left },
    );
  }, [items.length]);

  useLayoutEffect(() => {
    if (!open) return;
    place();
    // 菜单内容渲染完后按真实高度再校正一次，避免向上展开时压住触发按钮
    const frame = window.requestAnimationFrame(() => {
      place();
      const first = menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]');
      first?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, place]);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    const onScroll = () => setOpen(false);
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('touchstart', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('touchstart', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
    };
  }, [open]);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={cn('icon-btn', open && 'is-open')}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title="更多操作"
        onClick={() => setOpen((value) => !value)}
      >
        <IconMore size={16} />
      </button>
      {open
        ? createPortal(
            <div
              ref={menuRef}
              className="row-menu"
              role="menu"
              aria-label={label}
              style={{ ...position, width: MENU_WIDTH }}
            >
              {items.map((item) => {
                const className = cn(
                  'row-menu-item',
                  item.danger && 'is-danger',
                  item.disabled && 'is-disabled',
                );
                if (item.to && !item.disabled) {
                  return (
                    <Link
                      key={item.key}
                      to={item.to}
                      role="menuitem"
                      className={className}
                      onClick={() => setOpen(false)}
                    >
                      {item.icon}
                      {item.label}
                    </Link>
                  );
                }
                return (
                  <button
                    key={item.key}
                    type="button"
                    role="menuitem"
                    className={className}
                    disabled={item.disabled}
                    onClick={() => {
                      setOpen(false);
                      item.onClick?.();
                    }}
                  >
                    {item.icon}
                    {item.label}
                  </button>
                );
              })}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
