/**
 * Minimal Gitea REST API client used by the full-instance backup feature.
 *
 * Design goals:
 *  - never leak the token (errors/logs only contain endpoint + status)
 *  - tolerate older/newer Gitea versions by treating most fields as optional
 *  - explicit pagination with a completeness flag, because deletion detection
 *    must never run on a partial repository list
 */
import { APP_VERSION } from '../../shared/types.js';
import { errorMessage, sleep } from '../util.js';

export interface GiteaApiOwner {
  id?: number;
  login?: string;
  full_name?: string;
  type?: string;
}

export interface GiteaApiRepo {
  id: number;
  name: string;
  full_name: string;
  owner?: GiteaApiOwner;
  clone_url?: string;
  ssh_url?: string;
  html_url?: string;
  default_branch?: string;
  private?: boolean;
  archived?: boolean;
  fork?: boolean;
  empty?: boolean;
  has_wiki?: boolean;
  size?: number;
  updated_at?: string;
}

export interface GiteaApiUser {
  id: number;
  login: string;
  is_admin?: boolean;
  email?: string;
}

export interface GiteaRepoListPage {
  repos: GiteaApiRepo[];
  total: number | null;
  complete: boolean;
}

export interface GiteaRepoListResult {
  repos: GiteaApiRepo[];
  total: number | null;
  complete: boolean;
}

export class GiteaApiError extends Error {
  readonly status: number;
  readonly endpoint: string;

  constructor(message: string, status: number, endpoint: string) {
    super(message);
    this.name = 'GiteaApiError';
    this.status = status;
    this.endpoint = endpoint;
  }
}

export interface GiteaClientOptions {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
  /** Test seam; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Base delay for retries (tests set 0). */
  retryDelayMs?: number;
  maxRetries?: number;
}

interface JsonResponse<T> {
  data: T;
  headers: Headers;
  status: number;
}

const PAGE_LIMIT = 50;
const MAX_PAGES = 1000;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 500;

function normaliseBaseUrl(value: string): string {
  let base = value.trim().replace(/\/+$/, '');
  // Accept either https://host, https://host/gitea or https://host/gitea/api/v1.
  if (base.endsWith('/api/v1')) base = base.slice(0, -'/api/v1'.length);
  return base;
}

function headerTotal(headers: Headers): number | null {
  const raw = headers.get('x-total-count');
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function toRepo(value: unknown): GiteaApiRepo | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const id = Number(record.id);
  const name = typeof record.name === 'string' ? record.name : '';
  const fullName =
    typeof record.full_name === 'string'
      ? record.full_name
      : typeof record.fullName === 'string'
        ? record.fullName
        : '';
  if (!Number.isSafeInteger(id) || id <= 0 || name.length === 0 || fullName.length === 0) {
    return null;
  }
  const owner =
    typeof record.owner === 'object' && record.owner !== null
      ? (record.owner as GiteaApiOwner)
      : undefined;
  return {
    id,
    name,
    full_name: fullName,
    owner,
    clone_url: typeof record.clone_url === 'string' ? record.clone_url : undefined,
    ssh_url: typeof record.ssh_url === 'string' ? record.ssh_url : undefined,
    html_url: typeof record.html_url === 'string' ? record.html_url : undefined,
    default_branch:
      typeof record.default_branch === 'string' ? record.default_branch : undefined,
    private: record.private === true,
    archived: record.archived === true,
    fork: record.fork === true,
    empty: record.empty === true,
    has_wiki: record.has_wiki === true,
    size: typeof record.size === 'number' ? record.size : Number(record.size ?? 0) || 0,
    updated_at: typeof record.updated_at === 'string' ? record.updated_at : undefined,
  };
}

export class GiteaClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly retryDelayMs: number;
  private readonly maxRetries: number;

  constructor(options: GiteaClientOptions) {
    this.baseUrl = normaliseBaseUrl(options.baseUrl);
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_RETRIES;
  }

  get rootUrl(): string {
    return this.baseUrl;
  }

  /** Build the HTTPS clone URL from the instance base URL (never trust API clone_url host). */
  cloneUrlFor(repo: GiteaApiRepo, wiki = false): string {
    const owner =
      repo.owner?.login && repo.owner.login.length > 0
        ? repo.owner.login
        : repo.full_name.includes('/')
          ? repo.full_name.slice(0, repo.full_name.lastIndexOf('/'))
          : '';
    const safeOwner = encodeURIComponent(owner);
    const safeName = encodeURIComponent(wiki ? `${repo.name}.wiki` : repo.name);
    return `${this.baseUrl}/${safeOwner}/${safeName}.git`;
  }

  private apiUrl(path: string, query?: Record<string, string | number | boolean | null | undefined>): string {
    const suffix = path.startsWith('/') ? path : `/${path}`;
    const url = new URL(`${this.baseUrl}/api/v1${suffix}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === null || value === undefined) continue;
        url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  private async request<T>(
    path: string,
    query?: Record<string, string | number | boolean | null | undefined>,
    attempt = 0,
  ): Promise<JsonResponse<T>> {
    const endpoint = this.apiUrl(path, query);
    let response: Response;
    try {
      response = await this.fetchImpl(endpoint, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `token ${this.token}`,
          'User-Agent': `git-sync/${APP_VERSION}`,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'follow',
      });
    } catch (error) {
      if (attempt < this.maxRetries) {
        await sleep(this.retryDelayMs * 2 ** attempt);
        return this.request<T>(path, query, attempt + 1);
      }
      throw new GiteaApiError(
        `无法连接 Gitea（${errorMessage(error)}）`,
        0,
        this.describeEndpoint(path),
      );
    }

    if (!response.ok) {
      if (isRetryableStatus(response.status) && attempt < this.maxRetries) {
        const retryAfter = Number(response.headers.get('retry-after') ?? '');
        const delay =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 30_000)
            : this.retryDelayMs * 2 ** attempt;
        await sleep(delay);
        return this.request<T>(path, query, attempt + 1);
      }
      let detail = '';
      try {
        const body = (await response.json()) as { message?: unknown; error?: unknown };
        if (typeof body.message === 'string' && body.message.length > 0) detail = body.message;
        else if (typeof body.error === 'string' && body.error.length > 0) detail = body.error;
      } catch {
        // ignore body parse failures
      }
      const statusText = response.statusText ? ` ${response.statusText}` : '';
      throw new GiteaApiError(
        `Gitea API ${response.status}${statusText}${detail ? `：${detail}` : ''}`,
        response.status,
        this.describeEndpoint(path),
      );
    }

    let data: T;
    try {
      data = (await response.json()) as T;
    } catch {
      throw new GiteaApiError('Gitea 返回了无法解析的响应', response.status, this.describeEndpoint(path));
    }
    return { data, headers: response.headers, status: response.status };
  }

  private describeEndpoint(path: string): string {
    return `${this.baseUrl}/api/v1${path.startsWith('/') ? path : `/${path}`}`;
  }

  async getVersion(): Promise<string | null> {
    try {
      const response = await this.request<{ version?: unknown }>('/version');
      return typeof response.data.version === 'string' ? response.data.version : null;
    } catch (error) {
      // Some instances require auth for /version; callers treat this as optional.
      if (error instanceof GiteaApiError) return null;
      throw error;
    }
  }

  async getCurrentUser(): Promise<GiteaApiUser> {
    const response = await this.request<GiteaApiUser>('/user');
    const id = Number(response.data?.id);
    const login = typeof response.data?.login === 'string' ? response.data.login : '';
    if (!Number.isSafeInteger(id) || id <= 0 || login.length === 0) {
      throw new GiteaApiError('Gitea /user 响应缺少 id/login', response.status, this.describeEndpoint('/user'));
    }
    return { ...response.data, id, login, is_admin: response.data.is_admin === true };
  }

  async listReposPage(page = 1, limit = PAGE_LIMIT): Promise<GiteaRepoListPage> {
    const response = await this.request<{ ok?: boolean; data?: unknown; error?: unknown }>(
      '/repos/search',
      {
        limit,
        page,
        private: true,
        sort: 'id',
        order: 'asc',
      },
    );
    const data = response.data;
    if (data && data.ok === false) {
      const message = typeof data.error === 'string' ? data.error : 'Gitea 仓库搜索失败';
      throw new GiteaApiError(message, response.status, this.describeEndpoint('/repos/search'));
    }
    const raw = Array.isArray(data?.data) ? data.data : [];
    const repos = raw.map(toRepo).filter((repo): repo is GiteaApiRepo => repo !== null);
    const total = headerTotal(response.headers);
    const complete =
      total === null ? repos.length < limit : repos.length >= Math.min(limit, total);
    return { repos, total, complete };
  }

  /**
   * Fetch every repository visible to the token.
   *
   * `complete` is false when the server reported a total that we did not reach
   * (or a page returned too many/few entries), which disables destructive
   * actions in the caller.
   */
  async listAllRepos(): Promise<GiteaRepoListResult> {
    const byId = new Map<number, GiteaApiRepo>();
    let total: number | null = null;
    let complete = true;

    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const before = byId.size;
      const result = await this.listReposPage(page, PAGE_LIMIT);
      if (result.total !== null) total = result.total;
      for (const repo of result.repos) {
        if (!byId.has(repo.id)) byId.set(repo.id, repo);
      }
      // Stop only on an empty page: some Gitea deployments cap the page size
      // below the requested 50, so a short page is not necessarily the end.
      // A stale/lower `X-Total-Count` must not hide later pages either; the
      // total is only a sanity check for `complete`.
      if (result.repos.length === 0) break;
      // Defensive: a server returning the same page forever must not hang us.
      if (byId.size === before) {
        complete = false;
        break;
      }
      if (page === MAX_PAGES) complete = false;
    }

    // Destructive actions require a verified count. If the deployment/proxy
    // does not send X-Total-Count, treat the listing as unverified.
    if (total === null || byId.size !== total) complete = false;
    return { repos: [...byId.values()], total, complete };
  }

  /** GET /repositories/{id}; 404 means the repository is gone (or not visible). */
  async getRepoById(id: number): Promise<GiteaApiRepo | null> {
    try {
      const response = await this.request<unknown>(`/repositories/${id}`);
      const repo = toRepo(response.data);
      if (!repo) {
        throw new GiteaApiError('仓库响应格式不正确', response.status, this.describeEndpoint(`/repositories/${id}`));
      }
      return repo;
    } catch (error) {
      if (error instanceof GiteaApiError && error.status === 404) return null;
      throw error;
    }
  }

  /** Number of repositories (uses the X-Total-Count header of a one-item page). */
  async countRepos(): Promise<number | null> {
    const page = await this.listReposPage(1, 1);
    return page.total;
  }
}
