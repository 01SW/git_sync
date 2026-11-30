/** Promise 风格的确认对话框：const confirm = useConfirm(); if (await confirm({...})) {...} */
import { createContext, useCallback, useContext, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Modal } from './Modal';

export interface ConfirmOptions {
  title: string;
  message?: ReactNode;
  confirmText?: string;
  cancelText?: string;
  /** 危险操作（红色确认按钮）。 */
  danger?: boolean;
}

type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>;

const ConfirmContext = createContext<ConfirmFn | null>(null);

export function useConfirm(): ConfirmFn {
  const value = useContext(ConfirmContext);
  if (!value) throw new Error('useConfirm 必须在 ConfirmProvider 内使用');
  return value;
}

interface ConfirmState {
  options: ConfirmOptions;
  resolve: (value: boolean) => void;
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<ConfirmState | null>(null);
  const stateRef = useRef<ConfirmState | null>(null);
  stateRef.current = state;

  const confirm = useCallback<ConfirmFn>(
    (options) =>
      new Promise<boolean>((resolve) => {
        setState({ options, resolve });
      }),
    [],
  );

  const settle = useCallback((value: boolean) => {
    const current = stateRef.current;
    if (!current) return;
    stateRef.current = null;
    setState(null);
    current.resolve(value);
  }, []);

  const options = state?.options;

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      <Modal
        open={state !== null}
        title={options?.title ?? ''}
        onClose={() => settle(false)}
        width={440}
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={() => settle(false)}>
              {options?.cancelText ?? '取消'}
            </button>
            <button
              type="button"
              className={options?.danger ? 'btn btn-danger' : 'btn btn-primary'}
              onClick={() => settle(true)}
            >
              {options?.confirmText ?? '确定'}
            </button>
          </>
        }
      >
        <div className="confirm-message">{options?.message ?? ''}</div>
      </Modal>
    </ConfirmContext.Provider>
  );
}
