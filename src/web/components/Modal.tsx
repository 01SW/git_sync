/** 通用模态框（Portal 渲染、ESC 关闭、点击遮罩关闭、锁定滚动、焦点圈定）。 */
import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '../utils';
import { IconClose } from './Icons';

// 同时打开多个弹窗时（例如确认框叠在表单弹窗上），只有最上层响应 Esc / Tab
const modalStack: symbol[] = [];

export interface ModalProps {
  open: boolean;
  title: string;
  description?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  /** 最大宽度，默认 560px。 */
  width?: number;
}

export function Modal({
  open,
  title,
  description,
  onClose,
  children,
  footer,
  width = 560,
}: ModalProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previouslyFocused = useRef<HTMLElement | null>(null);
  const instanceId = useRef(Symbol('modal'));
  // onClose 通常是内联箭头函数，用 ref 保存最新值，避免每次渲染都重跑焦点逻辑
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return undefined;
    const id = instanceId.current;
    modalStack.push(id);
    previouslyFocused.current = document.activeElement as HTMLElement | null;

    const focusables = () =>
      Array.from(
        dialogRef.current?.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ) ?? [],
      ).filter((element) => element.offsetParent !== null);

    // 打开后把焦点移进弹窗，避免 Tab 跳到背后的页面。
    // 弹窗刚插入时元素可能还没进入布局，focus 会被忽略，这里重试几次直到焦点进入弹窗。
    const timers: number[] = [];
    const focusIntoDialog = () => {
      const dialog = dialogRef.current;
      if (!dialog) return;
      if (dialog.contains(document.activeElement)) return;
      const firstField = dialog.querySelector<HTMLElement>(
        '.modal-body input:not([disabled]), .modal-body select:not([disabled]), .modal-body textarea:not([disabled]), .modal-body button:not([disabled])',
      );
      (firstField ?? dialog).focus();
    };
    for (const delay of [0, 60, 200]) {
      timers.push(window.setTimeout(focusIntoDialog, delay));
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      // 不是最上层弹窗就不处理，避免一次 Esc 关掉两层
      if (modalStack[modalStack.length - 1] !== id) return;
      if (event.key === 'Escape') {
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = focusables();
      if (items.length === 0) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement as HTMLElement | null;
      if (event.shiftKey && (active === first || active === dialogRef.current)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      const stackIndex = modalStack.lastIndexOf(id);
      if (stackIndex >= 0) modalStack.splice(stackIndex, 1);
      for (const timer of timers) window.clearTimeout(timer);
      window.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = previousOverflow;
      // 关闭后把焦点还给触发弹窗的按钮
      if (previouslyFocused.current?.isConnected) previouslyFocused.current.focus();
    };
  }, [open]);

  if (!open) return null;

  return createPortal(
    <div
      className="modal-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className={cn('modal')}
        style={{ maxWidth: width }}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
      >
        <header className="modal-head">
          <div className="modal-head-text">
            <h3 className="modal-title">{title}</h3>
            {description ? <p className="modal-desc">{description}</p> : null}
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <IconClose size={16} />
          </button>
        </header>
        <div className="modal-body">{children}</div>
        {footer ? <footer className="modal-footer">{footer}</footer> : null}
      </div>
    </div>,
    document.body,
  );
}
