/**
 * 后端 HTTP API 客户端。
 *
 * - 一律使用同源相对路径 `/api/...`（开发环境由 Vite 代理到 8080，生产由后端托管）。
 * - 请求自动携带会话 Cookie（fetch 默认 same-origin）。
 * - 写请求自动设置 `Content-Type: application/json`，满足后端 CSRF 校验。
 * - 非 2xx 统一抛出带中文 message 的 ApiError；401 会触发全局跳转登录（可通过
 *   `skipAuthRedirect` 跳过，如登录 / 改密接口）。
 */
import type {
  AuthStatusDto,
  CredentialDto,
  CredentialInput,
  CredentialMutationResult,
  CredentialType,
  CredentialUpdate,
  GeneratedSshKeyResult,
  ItemDto,
  ItemInput,
  RunDto,
  RunStatus,
  SettingsDto,
  SettingsInput,
  SshKeyGenerateInput,
  TestConnectionResult,
} from '../../shared/types';

export interface ApiIssue {
  path?: string;
  message: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly issues: ApiIssue[];

  constructor(message: string, status: number, code: string, issues: ApiIssue[] = []) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.issues = issues;
  }
}

/** 是否为 401 之外的「业务错误」；用于对 already_running 等做差异化提示。 */
export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

type UnauthorizedHandler = () => void;

let unauthorizedHandler: UnauthorizedHandler | null = null;

/** 注册全局 401 处理器（由 App 设置，收到后清除会话状态并跳转登录）。 */
export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: unknown;
  skipAuthRedirect?: boolean;
  signal?: AbortSignal;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, skipAuthRedirect = false, signal } = options;
  const init: RequestInit = {
    method,
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  };
  if (signal) init.signal = signal;

  if (method === 'GET') {
    // GET 不使用请求体
  } else {
    const headers = init.headers as Record<string, string>;
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body ?? {});
  }

  let response: Response;
  try {
    response = await fetch(path, init);
  } catch (error) {
    if ((error as Error).name === 'AbortError') throw error;
    throw new ApiError('网络请求失败，请确认后端服务已启动后重试', 0, 'network_error');
  }

  const text = await response.text();
  let payload: unknown = null;
  if (text.trim().length > 0) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    const data = (payload ?? {}) as {
      error?: unknown;
      message?: unknown;
      issues?: unknown;
    };
    const message =
      typeof data.message === 'string' && data.message.length > 0
        ? data.message
        : `请求失败（HTTP ${response.status}）`;
    const code = typeof data.error === 'string' ? data.error : 'http_error';
    const issues: ApiIssue[] = Array.isArray(data.issues)
      ? data.issues
          .filter((issue): issue is Record<string, unknown> => typeof issue === 'object' && issue !== null)
          .map((issue) => ({
            path: typeof issue.path === 'string' ? issue.path : undefined,
            message: typeof issue.message === 'string' ? issue.message : '',
          }))
      : [];
    if (response.status === 401 && !skipAuthRedirect && unauthorizedHandler) {
      unauthorizedHandler();
    }
    throw new ApiError(message, response.status, code, issues);
  }

  return (payload ?? {}) as T;
}

function query(params: Record<string, string | number | null | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === '') continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text.length > 0 ? `?${text}` : '';
}

/* ------------------------------------------------------------------ */
/* 认证                                                                */
/* ------------------------------------------------------------------ */

export function getAuthStatus(): Promise<AuthStatusDto> {
  return request<AuthStatusDto>('/api/auth/status', { skipAuthRedirect: true });
}

export function setupAdmin(password: string, confirmPassword: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>('/api/auth/setup', {
    method: 'POST',
    body: { password, confirmPassword },
    skipAuthRedirect: true,
  });
}

export function login(password: string): Promise<{ ok: boolean; needsSetup: boolean }> {
  return request<{ ok: boolean; needsSetup: boolean }>('/api/auth/login', {
    method: 'POST',
    body: { password },
    skipAuthRedirect: true,
  });
}

export function logout(): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' });
}

export function changePassword(
  currentPassword: string,
  newPassword: string,
): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>('/api/auth/password', {
    method: 'POST',
    body: { currentPassword, newPassword },
    skipAuthRedirect: true,
  });
}

/* ------------------------------------------------------------------ */
/* 同步项                                                              */
/* ------------------------------------------------------------------ */

export function listItems(): Promise<{ items: ItemDto[] }> {
  return request<{ items: ItemDto[] }>('/api/items');
}

export function getItem(id: number): Promise<{ item: ItemDto }> {
  return request<{ item: ItemDto }>(`/api/items/${id}`);
}

export function createItem(input: ItemInput): Promise<{ item: ItemDto }> {
  return request<{ item: ItemDto }>('/api/items', { method: 'POST', body: input });
}

export function updateItem(id: number, input: ItemInput): Promise<{ item: ItemDto }> {
  return request<{ item: ItemDto }>(`/api/items/${id}`, { method: 'PUT', body: input });
}

export function toggleItem(id: number): Promise<{ item: ItemDto }> {
  return request<{ item: ItemDto }>(`/api/items/${id}/toggle`, { method: 'POST' });
}

export function deleteItem(id: number): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/items/${id}`, { method: 'DELETE' });
}

export function runItem(
  id: number,
): Promise<{ queued: boolean; runId: number; message: string }> {
  return request<{ queued: boolean; runId: number; message: string }>(`/api/items/${id}/run`, {
    method: 'POST',
  });
}

export interface TestConnectionInput {
  sourceUrl: string;
  sourceCredentialId: number | null;
  targetUrl: string | null;
  targetCredentialId: number | null;
}

export function testConnection(input: TestConnectionInput): Promise<TestConnectionResult> {
  return request<TestConnectionResult>('/api/items/test-connection', {
    method: 'POST',
    body: input,
  });
}

/* ------------------------------------------------------------------ */
/* 运行记录                                                            */
/* ------------------------------------------------------------------ */

export interface RunListResponse {
  total: number;
  limit: number;
  offset: number;
  runs: RunDto[];
}

export interface RunQuery {
  itemId?: number | null;
  status?: RunStatus | '';
  limit?: number;
  offset?: number;
}

export function listRuns(params: RunQuery = {}): Promise<RunListResponse> {
  return request<RunListResponse>(
    `/api/runs${query({ itemId: params.itemId, status: params.status, limit: params.limit, offset: params.offset })}`,
  );
}

export function listItemRuns(id: number, params: RunQuery = {}): Promise<RunListResponse> {
  return request<RunListResponse>(
    `/api/items/${id}/runs${query({ limit: params.limit, offset: params.offset })}`,
  );
}

export function getRun(id: number): Promise<{ run: RunDto }> {
  return request<{ run: RunDto }>(`/api/runs/${id}`);
}

/* ------------------------------------------------------------------ */
/* 凭据                                                                */
/* ------------------------------------------------------------------ */

export function listCredentials(): Promise<{ credentials: CredentialDto[] }> {
  return request<{ credentials: CredentialDto[] }>('/api/credentials');
}

export interface CredentialPayload {
  name: string;
  type: CredentialType;
  username: string | null;
  secret?: string;
  passphrase?: string | null;
}

export function createCredential(input: CredentialInput): Promise<CredentialMutationResult> {
  return request<CredentialMutationResult>('/api/credentials', {
    method: 'POST',
    body: input,
  });
}

export function updateCredential(
  id: number,
  input: CredentialUpdate,
): Promise<CredentialMutationResult> {
  return request<CredentialMutationResult>(`/api/credentials/${id}`, {
    method: 'PUT',
    body: input,
  });
}

/** 在服务端生成新的 SSH 密钥对，私钥加密保存，仅返回公钥 / 指纹。 */
export function generateSshKey(input: SshKeyGenerateInput): Promise<GeneratedSshKeyResult> {
  return request<GeneratedSshKeyResult>('/api/credentials/generate-ssh-key', {
    method: 'POST',
    body: input,
  });
}

export function deleteCredential(
  id: number,
): Promise<{ ok: boolean; unlinkedItems: number }> {
  return request<{ ok: boolean; unlinkedItems: number }>(`/api/credentials/${id}`, {
    method: 'DELETE',
  });
}

/* ------------------------------------------------------------------ */
/* 设置                                                                */
/* ------------------------------------------------------------------ */

export function getSettings(): Promise<SettingsDto> {
  return request<SettingsDto>('/api/settings');
}

export function updateSettings(input: SettingsInput): Promise<SettingsDto> {
  return request<SettingsDto>('/api/settings', { method: 'PUT', body: input });
}

export function sendTestEmail(to?: string): Promise<{ ok: boolean; message: string }> {
  return request<{ ok: boolean; message: string }>('/api/settings/test-email', {
    method: 'POST',
    body: to && to.trim().length > 0 ? { to: to.trim() } : {},
  });
}
