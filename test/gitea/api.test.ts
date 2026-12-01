import { describe, expect, it } from 'vitest';
import { GiteaApiError, GiteaClient } from '../../src/server/gitea/api.js';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const repo = (id: number, name: string) => ({
  id,
  name,
  full_name: `acme/${name}`,
  owner: { login: 'acme' },
  default_branch: 'main',
  private: true,
  archived: false,
  fork: false,
  empty: false,
  has_wiki: false,
  size: 1,
});

describe('Gitea client', () => {
  it('paginates repositories and reports completeness from X-Total-Count', async () => {
    const requests: string[] = [];
    const firstPage = Array.from({ length: 50 }, (_, index) => repo(index + 1, `r${index + 1}`));
    const client = new GiteaClient({
      baseUrl: 'https://gitea.test/gitea/',
      token: 'secret',
      retryDelayMs: 0,
      fetchImpl: (async (input: Parameters<typeof fetch>[0]) => {
        const url = new URL(String(input));
        requests.push(url.pathname + url.search);
        const page = Number(url.searchParams.get('page') ?? '1');
        if (page === 1) {
          return jsonResponse({ ok: true, data: firstPage }, 200, {
            'x-total-count': '51',
          });
        }
        if (page === 2) {
          return jsonResponse({ ok: true, data: [repo(51, 'r51')] }, 200, {
            'x-total-count': '51',
          });
        }
        return jsonResponse({ ok: true, data: [] }, 200, {
          'x-total-count': '51',
        });
      }) as typeof fetch,
    });

    const result = await client.listAllRepos();
    expect(result.repos).toHaveLength(51);
    expect(result.repos[0]?.id).toBe(1);
    expect(result.repos[50]?.id).toBe(51);
    expect(result.total).toBe(51);
    expect(result.complete).toBe(true);
    expect(requests[0]).toContain('/gitea/api/v1/repos/search');
    expect(requests[0]).toContain('private=true');
  });

  it('treats a listing without X-Total-Count as unverified', async () => {
    const client = new GiteaClient({
      baseUrl: 'https://gitea.test',
      token: 'secret',
      retryDelayMs: 0,
      fetchImpl: (async (input: Parameters<typeof fetch>[0]) => {
        const url = new URL(String(input));
        const page = Number(url.searchParams.get('page') ?? '1');
        return jsonResponse(
          { ok: true, data: page === 1 ? [repo(1, 'a')] : [] },
          200,
        );
      }) as typeof fetch,
    });
    const result = await client.listAllRepos();
    expect(result.repos).toHaveLength(1);
    expect(result.complete).toBe(false);
  });

  it('does not stop at a stale low X-Total-Count before a short page', async () => {
    const client = new GiteaClient({
      baseUrl: 'https://gitea.test',
      token: 'secret',
      retryDelayMs: 0,
      fetchImpl: (async (input: Parameters<typeof fetch>[0]) => {
        const url = new URL(String(input));
        const page = Number(url.searchParams.get('page') ?? '1');
        if (page === 1) {
          const data = Array.from({ length: 50 }, (_, index) => repo(index + 1, `r${index + 1}`));
          return jsonResponse({ ok: true, data }, 200, { 'x-total-count': '50' });
        }
        if (page === 2) {
          return jsonResponse({ ok: true, data: [repo(51, 'r51')] }, 200, {
            'x-total-count': '50',
          });
        }
        return jsonResponse({ ok: true, data: [] }, 200, {
          'x-total-count': '50',
        });
      }) as typeof fetch,
    });
    const result = await client.listAllRepos();
    expect(result.repos).toHaveLength(51);
    // The header was wrong, so deletion detection must be disabled.
    expect(result.complete).toBe(false);
  });

  it('marks the listing incomplete when the total does not match', async () => {
    const client = new GiteaClient({
      baseUrl: 'https://gitea.test',
      token: 'secret',
      retryDelayMs: 0,
      fetchImpl: (async (input: Parameters<typeof fetch>[0]) => {
        const url = new URL(String(input));
        const page = Number(url.searchParams.get('page') ?? '1');
        return jsonResponse(
          { ok: true, data: page === 1 ? [repo(1, 'a')] : [] },
          200,
          { 'x-total-count': '9' },
        );
      }) as typeof fetch,
    });
    const result = await client.listAllRepos();
    expect(result.repos).toHaveLength(1);
    expect(result.complete).toBe(false);
  });

  it('retries retryable failures and surfaces 404 as null for getRepoById', async () => {
    let calls = 0;
    const client = new GiteaClient({
      baseUrl: 'https://gitea.test',
      token: 'secret',
      retryDelayMs: 0,
      fetchImpl: (async (input: Parameters<typeof fetch>[0]) => {
        const url = String(input);
        if (url.endsWith('/api/v1/user')) {
          calls += 1;
          if (calls === 1) return jsonResponse({ message: 'temporary' }, 503);
          return jsonResponse({ id: 1, login: 'admin', is_admin: true });
        }
        if (url.includes('/api/v1/repositories/5')) {
          return jsonResponse({ message: 'not found' }, 404);
        }
        return jsonResponse({ id: 5, name: 'x', full_name: 'a/x' });
      }) as typeof fetch,
    });
    await expect(client.getCurrentUser()).resolves.toMatchObject({ login: 'admin', is_admin: true });
    expect(calls).toBe(2);
    await expect(client.getRepoById(5)).resolves.toBeNull();
  });

  it('maps non-404 API errors with status and message', async () => {
    const client = new GiteaClient({
      baseUrl: 'https://gitea.test',
      token: 'secret',
      retryDelayMs: 0,
      fetchImpl: (async () =>
        jsonResponse({ message: 'denied' }, 403)) as typeof fetch,
    });
    await expect(client.getRepoById(1)).rejects.toMatchObject({
      name: 'GiteaApiError',
      status: 403,
    });
    await expect(client.getRepoById(1)).rejects.toBeInstanceOf(GiteaApiError);
  });

  it('derives HTTPS clone URLs from the instance base URL', () => {
    const client = new GiteaClient({ baseUrl: 'https://gitea.test/sub', token: 'x' });
    expect(client.cloneUrlFor({ id: 1, name: 'app', full_name: 'org/app', owner: { login: 'org' } })).toBe(
      'https://gitea.test/sub/org/app.git',
    );
    expect(client.cloneUrlFor({ id: 1, name: 'app', full_name: 'org/app' }, true)).toBe(
      'https://gitea.test/sub/org/app.wiki.git',
    );
  });
});
