import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  authHeaders,
  createSession,
  createTestHarness,
  TEST_PASSWORD,
  type TestHarness,
} from './helpers.js';
import type { GiteaInstanceDto, GiteaRunDto } from '../../src/shared/types.js';

function emptyGiteaFetch(): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/version')) {
      return new Response(JSON.stringify({ version: '1.22.0' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname.endsWith('/user')) {
      return new Response(JSON.stringify({ id: 1, login: 'admin', is_admin: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname.endsWith('/repos/search')) {
      return new Response(JSON.stringify({ ok: true, data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-total-count': '0' },
      });
    }
    return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
  }) as typeof fetch;
}

describe('Gitea 备份 API', () => {
  let h: TestHarness;
  let cookie: string;
  let credentialId: number;

  beforeEach(async () => {
    h = await createTestHarness({
      adminPassword: TEST_PASSWORD,
      giteaFetch: emptyGiteaFetch(),
    });
    cookie = await createSession(h);
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/credentials',
      headers: authHeaders(cookie),
      payload: {
        name: 'gitea-token',
        type: 'https_token',
        username: 'gituser',
        secret: 'secret-token',
      },
    });
    expect(response.statusCode).toBe(201);
    credentialId = (response.json() as { credential: { id: number } }).credential.id;
  });

  afterEach(async () => {
    await h.cleanup();
  });

  function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      name: 'my-gitea',
      baseUrl: 'http://127.0.0.1:9',
      tokenCredentialId: credentialId,
      ...overrides,
    };
  }

  async function createInstance(overrides: Record<string, unknown> = {}): Promise<GiteaInstanceDto> {
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/gitea/instances',
      headers: authHeaders(cookie),
      payload: payload(overrides),
    });
    expect(response.statusCode).toBe(201);
    return (response.json() as { instance: GiteaInstanceDto }).instance;
  }

  it('creates, lists, updates and toggles an instance', async () => {
    const created = await createInstance();
    expect(created.name).toBe('my-gitea');
    expect(created.enabled).toBe(true);
    expect(created.dailyAt).toBe('03:00');
    expect(created.retentionDays).toBe(7);
    expect(created.repoCount).toBe(0);

    const list = await h.app.inject({
      method: 'GET',
      url: '/api/gitea/instances',
      headers: authHeaders(cookie),
    });
    expect(list.statusCode).toBe(200);
    expect((list.json() as { instances: GiteaInstanceDto[] }).instances).toHaveLength(1);

    const updated = await h.app.inject({
      method: 'PUT',
      url: `/api/gitea/instances/${created.id}`,
      headers: authHeaders(cookie),
      payload: payload({ name: 'renamed', retentionDays: 14, includeArchived: false }),
    });
    expect(updated.statusCode).toBe(200);
    expect((updated.json() as { instance: GiteaInstanceDto }).instance).toMatchObject({
      name: 'renamed',
      retentionDays: 14,
      includeArchived: false,
    });

    const toggled = await h.app.inject({
      method: 'POST',
      url: `/api/gitea/instances/${created.id}/toggle`,
      headers: authHeaders(cookie),
    });
    expect(toggled.statusCode).toBe(200);
    expect((toggled.json() as { instance: GiteaInstanceDto }).instance.enabled).toBe(false);
  });

  it('validates base URL, schedule, credential type and token presence', async () => {
    const badUrl = await h.app.inject({
      method: 'POST',
      url: '/api/gitea/instances',
      headers: authHeaders(cookie),
      payload: payload({ baseUrl: 'ftp://example.com' }),
    });
    expect(badUrl.statusCode).toBe(400);
    expect((badUrl.json() as { message: string }).message).toContain('http(s)');

    const badTime = await h.app.inject({
      method: 'POST',
      url: '/api/gitea/instances',
      headers: authHeaders(cookie),
      payload: payload({ dailyAt: '25:00' }),
    });
    expect(badTime.statusCode).toBe(400);

    const missingCredential = await h.app.inject({
      method: 'POST',
      url: '/api/gitea/instances',
      headers: authHeaders(cookie),
      payload: payload({ tokenCredentialId: 9999 }),
    });
    expect(missingCredential.statusCode).toBe(400);

    const ssh = await h.app.inject({
      method: 'POST',
      url: '/api/credentials',
      headers: authHeaders(cookie),
      payload: {
        name: 'ssh-key',
        type: 'ssh_key',
        secret: 'not-a-real-key',
      },
    });
    const sshId = (ssh.json() as { credential: { id: number } }).credential.id;
    const wrongType = await h.app.inject({
      method: 'POST',
      url: '/api/gitea/instances',
      headers: authHeaders(cookie),
      payload: payload({ tokenCredentialId: sshId }),
    });
    expect(wrongType.statusCode).toBe(400);
    expect((wrongType.json() as { message: string }).message).toContain('HTTPS Token');
  });

  it('tests the connection and performs an empty backup run', async () => {
    const instance = await createInstance();
    const test = await h.app.inject({
      method: 'POST',
      url: `/api/gitea/instances/${instance.id}/test`,
      headers: authHeaders(cookie),
    });
    expect(test.statusCode).toBe(200);
    expect(test.json()).toMatchObject({
      ok: true,
      version: '1.22.0',
      user: 'admin',
      isAdmin: true,
      repoCount: 0,
    });

    const run = await h.app.inject({
      method: 'POST',
      url: `/api/gitea/instances/${instance.id}/run`,
      headers: authHeaders(cookie),
    });
    expect(run.statusCode).toBe(202);
    expect(await h.giteaService.waitForIdle(10_000)).toBe(true);

    const latest = h.ctx.stores.giteaRuns.latestForInstance(instance.id);
    expect(latest?.status).toBe('success');
    expect(latest?.summary).toContain('备份完成');

    const detail = await h.app.inject({
      method: 'GET',
      url: `/api/gitea/instances/${instance.id}`,
      headers: authHeaders(cookie),
    });
    expect((detail.json() as { instance: GiteaInstanceDto }).instance.lastStatus).toBe('success');

    const runs = await h.app.inject({
      method: 'GET',
      url: `/api/gitea/instances/${instance.id}/runs`,
      headers: authHeaders(cookie),
    });
    const runsBody = runs.json() as { total: number; runs: GiteaRunDto[] };
    expect(runsBody.total).toBe(1);
    expect(runsBody.runs[0]?.status).toBe('success');

    const log = await h.app.inject({
      method: 'GET',
      url: `/api/gitea/runs/${runsBody.runs[0]!.id}/log`,
      headers: authHeaders(cookie),
    });
    expect(log.statusCode).toBe(200);
    expect(log.body).toContain('Gitea 全盘备份开始');
  });

  it('cleans expired Gitea run records and their log files', async () => {
    const instance = await createInstance();
    const run = h.ctx.stores.giteaRuns.create({
      instanceId: instance.id,
      trigger: 'schedule',
      startedAt: new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString(),
    });
    const logPath = path.join(h.dataDir, 'gitea', String(instance.id), 'logs', `${run.id}.log`);
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, 'old log\n');
    h.ctx.stores.giteaRuns.finish(run.id, {
      status: 'success',
      finishedAt: new Date().toISOString(),
      durationMs: 1,
      summary: 'old',
      error: null,
      statsJson: null,
      detailJson: null,
      logPath,
      logBytes: 9,
      alertSent: false,
    });

    await h.giteaService.maintenance(new Date());
    expect(h.ctx.stores.giteaRuns.get(run.id)).toBeNull();
    expect(fs.existsSync(logPath)).toBe(false);
  });

  it('filters repo list by backup status and repo kind', async () => {
    const instance = await createInstance();
    const repos = h.ctx.stores.giteaRepos;
    const base = {
      instanceId: instance.id,
      cloneUrl: null,
      defaultBranch: 'main',
      isPrivate: false,
      isArchived: false,
      isFork: false,
      isEmpty: false,
      hasWiki: false,
      sizeKb: 12,
    };
    const alpha = repos.create({
      ...base,
      remoteId: 1,
      owner: 'acme',
      name: 'alpha',
      fullName: 'acme/alpha',
    });
    const beta = repos.create({
      ...base,
      remoteId: 2,
      owner: 'acme',
      name: 'beta',
      fullName: 'acme/beta',
      isArchived: true,
    });
    repos.create({ ...base, remoteId: 3, owner: 'acme', name: 'gamma', fullName: 'acme/gamma', isFork: true });
    repos.markError(alpha.id, 'boom');
    repos.markChecked(beta.id, new Date().toISOString(), 'updated');

    const list = async (qs: string) => {
      const response = await h.app.inject({
        method: 'GET',
        url: `/api/gitea/instances/${instance.id}/repos?state=active&${qs}`,
        headers: authHeaders(cookie),
      });
      expect(response.statusCode).toBe(200);
      return (response.json() as { repos: Array<{ fullName: string }> }).repos.map((repo) => repo.fullName);
    };

    expect(await list('status=error')).toEqual(['acme/alpha']);
    expect(await list('status=updated')).toEqual(['acme/beta']);
    expect(await list('kind=archived')).toEqual(['acme/beta']);
    expect(await list('kind=fork')).toEqual(['acme/gamma']);
    expect(await list('kind=normal')).toEqual(['acme/alpha']);
    expect(await list('status=error&kind=archived')).toEqual([]);
  });

  it('protects credentials used by an instance and archives data on delete', async () => {
    const instance = await createInstance();
    const root = path.join(h.dataDir, 'gitea', String(instance.id));
    fs.mkdirSync(path.join(root, 'repos', '1', 'mirror.git'), { recursive: true });
    fs.writeFileSync(path.join(root, 'manifest.json'), '{"version":1}\n');

    const credentialDelete = await h.app.inject({
      method: 'DELETE',
      url: `/api/credentials/${credentialId}`,
      headers: authHeaders(cookie),
    });
    expect(credentialDelete.statusCode).toBe(409);

    const deleted = await h.app.inject({
      method: 'DELETE',
      url: `/api/gitea/instances/${instance.id}`,
      headers: authHeaders(cookie),
    });
    expect(deleted.statusCode).toBe(200);
    const body = deleted.json() as { orphanedTo: string | null };
    expect(body.orphanedTo).toBeTruthy();
    expect(fs.existsSync(body.orphanedTo!)).toBe(true);
    expect(fs.existsSync(root)).toBe(false);
    expect(h.ctx.stores.giteaInstances.get(instance.id)).toBeNull();

    const after = await h.app.inject({
      method: 'DELETE',
      url: `/api/credentials/${credentialId}`,
      headers: authHeaders(cookie),
    });
    expect(after.statusCode).toBe(200);
  });

  it('deletes instance data permanently when purgeData=true', async () => {
    const instance = await createInstance();
    const root = path.join(h.dataDir, 'gitea', String(instance.id));
    fs.mkdirSync(path.join(root, 'repos'), { recursive: true });
    const deleted = await h.app.inject({
      method: 'DELETE',
      url: `/api/gitea/instances/${instance.id}?purgeData=true`,
      headers: authHeaders(cookie),
    });
    expect(deleted.statusCode).toBe(200);
    expect(fs.existsSync(root)).toBe(false);
  });
});
