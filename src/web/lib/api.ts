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
  GiteaInstanceDto,
  GiteaInstanceInput,
  GiteaRepoDetailDto,
  GiteaRepoDto,
  GiteaRunDto,
  RunActivityPointDto,
  RunActivitySummaryDto,
  RunFailureReasonDto,
  GiteaTestResult,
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
  /** ISO 时间戳，只返回该时刻之后的运行。 */
  since?: string;
  limit?: number;
  offset?: number;
}

export function listRuns(params: RunQuery = {}): Promise<RunListResponse> {
  return request<RunListResponse>(
    `/api/runs${query({
      itemId: params.itemId,
      status: params.status,
      since: params.since,
      limit: params.limit,
      offset: params.offset,
    })}`,
  );
}

export function getRunFailures(
  days = 7,
  limit = 5,
): Promise<{ days: number; reasons: RunFailureReasonDto[] }> {
  return request<{ days: number; reasons: RunFailureReasonDto[] }>(
    `/api/runs/failures${query({ days, limit })}`,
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

export interface RunActivityResponse {
  days: number;
  points: RunActivityPointDto[];
  last24h: RunActivitySummaryDto;
}

export function getRunActivity(days = 7): Promise<RunActivityResponse> {
  return request<RunActivityResponse>(`/api/runs/activity${query({ days })}`);
}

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

/* ------------------------------------------------------------------ */
/* Gitea 全盘备份                                                       */
/* ------------------------------------------------------------------ */

export interface GiteaRepoListResponse {
  total: number;
  limit: number;
  offset: number;
  repos: GiteaRepoDto[];
}

export interface GiteaRunListResponse {
  total: number;
  limit: number;
  offset: number;
  runs: GiteaRunDto[];
}

export interface GiteaRepoQuery {
  state?: 'active' | 'trashed' | 'purged' | '';
  status?: string;
  kind?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export function listGiteaInstances(): Promise<{ instances: GiteaInstanceDto[] }> {
  return request<{ instances: GiteaInstanceDto[] }>('/api/gitea/instances');
}

export function getGiteaInstance(id: number): Promise<{ instance: GiteaInstanceDto }> {
  return request<{ instance: GiteaInstanceDto }>(`/api/gitea/instances/${id}`);
}

export function createGiteaInstance(
  input: GiteaInstanceInput,
): Promise<{ instance: GiteaInstanceDto }> {
  return request<{ instance: GiteaInstanceDto }>('/api/gitea/instances', {
    method: 'POST',
    body: input,
  });
}

export function updateGiteaInstance(
  id: number,
  input: GiteaInstanceInput,
): Promise<{ instance: GiteaInstanceDto }> {
  return request<{ instance: GiteaInstanceDto }>(`/api/gitea/instances/${id}`, {
    method: 'PUT',
    body: input,
  });
}

export function toggleGiteaInstance(id: number): Promise<{ instance: GiteaInstanceDto }> {
  return request<{ instance: GiteaInstanceDto }>(`/api/gitea/instances/${id}/toggle`, {
    method: 'POST',
  });
}

export function deleteGiteaInstance(
  id: number,
  purgeData = false,
): Promise<{ ok: boolean; orphanedTo: string | null }> {
  return request<{ ok: boolean; orphanedTo: string | null }>(
    `/api/gitea/instances/${id}${purgeData ? '?purgeData=true' : ''}`,
    { method: 'DELETE' },
  );
}

export function testGiteaInstance(id: number): Promise<GiteaTestResult> {
  return request<GiteaTestResult>(`/api/gitea/instances/${id}/test`, { method: 'POST' });
}

export function runGiteaInstance(
  id: number,
  options: { forceDeletion?: boolean } = {},
): Promise<{ queued: boolean; runId: number; message: string }> {
  return request<{ queued: boolean; runId: number; message: string }>(
    `/api/gitea/instances/${id}/run`,
    { method: 'POST', body: options },
  );
}

export function resolveGiteaDeletionHold(
  id: number,
  action: 'confirm' | 'dismiss',
): Promise<{ ok: boolean; runId?: number; message: string }> {
  return request<{ ok: boolean; runId?: number; message: string }>(
    `/api/gitea/instances/${id}/deletion-hold`,
    { method: 'POST', body: { action } },
  );
}

export function listGiteaRepos(
  instanceId: number,
  params: GiteaRepoQuery = {},
): Promise<GiteaRepoListResponse> {
  return request<GiteaRepoListResponse>(
    `/api/gitea/instances/${instanceId}/repos${query({
      state: params.state,
      status: params.status,
      kind: params.kind,
      q: params.q,
      limit: params.limit,
      offset: params.offset,
    })}`,
  );
}

export function getGiteaRepo(
  instanceId: number,
  repoId: number,
): Promise<{ repo: GiteaRepoDetailDto }> {
  return request<{ repo: GiteaRepoDetailDto }>(
    `/api/gitea/instances/${instanceId}/repos/${repoId}`,
  );
}

export function listGiteaTrash(
  instanceId: number,
  params: { limit?: number; offset?: number } = {},
): Promise<GiteaRepoListResponse> {
  return request<GiteaRepoListResponse>(
    `/api/gitea/instances/${instanceId}/trash${query({
      limit: params.limit,
      offset: params.offset,
    })}`,
  );
}

export function restoreGiteaRepo(
  instanceId: number,
  repoId: number,
): Promise<{ ok: boolean; repo: GiteaRepoDto }> {
  return request<{ ok: boolean; repo: GiteaRepoDto }>(
    `/api/gitea/instances/${instanceId}/repos/${repoId}/restore`,
    { method: 'POST' },
  );
}

export function purgeGiteaRepo(instanceId: number, repoId: number): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/gitea/instances/${instanceId}/repos/${repoId}`, {
    method: 'DELETE',
  });
}

export function listGiteaRuns(
  instanceId: number,
  params: { limit?: number; offset?: number } = {},
): Promise<GiteaRunListResponse> {
  return request<GiteaRunListResponse>(
    `/api/gitea/instances/${instanceId}/runs${query({
      limit: params.limit,
      offset: params.offset,
    })}`,
  );
}

export function getGiteaRun(id: number): Promise<{ run: GiteaRunDto }> {
  return request<{ run: GiteaRunDto }>(`/api/gitea/runs/${id}`);
}

export function giteaRunLogUrl(id: number): string {
  return `/api/gitea/runs/${id}/log`;
}

export interface GiteaEventDto {
  id: number;
  instanceId: number;
  repoId: number | null;
  runId: number | null;
  kind: string;
  detailJson: string | null;
  createdAt: string;
}

export function listGiteaEvents(instanceId: number, limit = 50): Promise<{ events: GiteaEventDto[] }> {
  return request<{ events: GiteaEventDto[] }>(
    `/api/gitea/instances/${instanceId}/events${query({ limit })}`,
  );
}
