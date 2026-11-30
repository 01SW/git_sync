/** 登录会话上下文（由 App 提供，独立文件避免与 App/Layout 循环引用）。 */
import { createContext, useContext } from 'react';
import type { AuthStatusDto } from '../shared/types';

export interface AuthContextValue {
  status: AuthStatusDto;
  /** 重新拉取 /api/auth/status。 */
  reload: () => Promise<void>;
  /** 登录 / 初始化成功后的本地状态更新。 */
  markAuthenticated: (version?: string) => void;
  /** 退出登录 / 会话过期后的本地状态更新。 */
  markLoggedOut: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export const AuthProvider = AuthContext.Provider;

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth 必须在 AuthProvider 内使用');
  return value;
}
