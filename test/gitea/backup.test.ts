import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GiteaInstanceDto, GiteaRunDto } from '../../src/shared/types.js';
import { startHttpGitServer, type HttpGitServer } from '../git/http-auth-server.js';
import {
  cleanupSuiteDir,
  commitFile,
  createBranch,
  git,
  makeRepo,
  makeSuiteDir,
  tagRepo,
  TEST_TMP_ROOT,
} from '../git/helpers.js';
import {
  authHeaders,
  createSession,
  createTestHarness,
  TEST_PASSWORD,
  type TestHarness,
} from '../api/helpers.js';

interface FakeRepo {
  id: number;
  name: string;
  full_name: string;
  owner: { login: string };
  default_branch: string;
  private: boolean;
  archived: boolean;
  fork: boolean;
  empty: boolean;
  has_wiki: boolean;
  size: number;
}

interface FakeState {
  repos: FakeRepo[];
  deleted: Set<number>;
  isAdmin: boolean;
  /** Simulate a temporary failure of the per-id confirmation endpoint. */
  failConfirm?: boolean;
}

function fakeRepo(id: number, name: string, owner = 'owner'): FakeRepo {
  return {
    id,
    name,
    full_name: `${owner}/${name}`,
    owner: { login: owner },
    default_branch: 'main',
    private: true,
    archived: false,
    fork: false,
    empty: false,
    has_wiki: false,
    size: 1,
  };
}

function giteaFetch(state: FakeState): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(String(input));
    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', ...headers },
      });

    if (url.pathname.endsWith('/api/v1/version')) return json({ version: '1.22.0' });
    if (url.pathname.endsWith('/api/v1/user')) {
      return json({ id: 1, login: state.isAdmin ? 'admin' : 'reader', is_admin: state.isAdmin });
    }
    if (url.pathname.endsWith('/api/v1/repos/search')) {
      const limit = Number(url.searchParams.get('limit') ?? '50');
      const page = Number(url.searchParams.get('page') ?? '1');
      const start = (page - 1) * limit;
      const visible = state.repos.filter((repo) => !state.deleted.has(repo.id));
      return json(
        { ok: true, data: visible.slice(start, start + limit) },
        200,
        { 'x-total-count': String(visible.length) },
      );
    }
    const byId = /\/api\/v1\/repositories\/(\d+)$/.exec(url.pathname);
    if (byId) {
      if (state.failConfirm) return json({ message: 'temporary backend error' }, 503);
      const id = Number(byId[1]);
      const repo = state.repos.find((entry) => entry.id === id);
      if (!repo || state.deleted.has(id)) return json({ message: 'not found' }, 404);
      return json(repo);
    }
    return json({ message: 'not found' }, 404);
  }) as typeof fetch;
}

describe('Gitea full backup end-to-end (real git HTTP + fake API)', () => {
  let dir: string;
  let h: TestHarness;
  let cookie: string;
  let server: HttpGitServer;
  let gitRoot: string;
  let state: FakeState;

  beforeEach(async () => {
    dir = await makeSuiteDir('gitea-backup');
    gitRoot = path.join(dir, 'gitroot');
    server = await startHttpGitServer({
      rootDir: gitRoot,
      username: 'gituser',
      password: 'secret',
    });
    state = { repos: [], deleted: new Set(), isAdmin: true };
    h = await createTestHarness({
      adminPassword: TEST_PASSWORD,
      giteaFetch: giteaFetch(state),
    });
    cookie = await createSession(h);
  });

  afterEach(async () => {
    await h.cleanup();
    await server.close();
    await cleanupSuiteDir(dir);
  });

  async function createTokenCredential(): Promise<number> {
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/credentials',
      headers: authHeaders(cookie),
      payload: {
        name: 'gitea-token',
        type: 'https_token',
        username: 'gituser',
        secret: 'secret',
      },
    });
    expect(response.statusCode).toBe(201);
    return (response.json() as { credential: { id: number } }).credential.id;
  }

  async function createInstance(overrides: Record<string, unknown> = {}): Promise<GiteaInstanceDto> {
    const credentialId = await createTokenCredential();
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/gitea/instances',
      headers: authHeaders(cookie),
      payload: {
        name: 'test-gitea',
        baseUrl: server.baseUrl,
        tokenCredentialId: credentialId,
        dailyAt: '03:00',
        retentionDays: 7,
        concurrency: 2,
        ...overrides,
      },
    });
    expect(response.statusCode).toBe(201);
    return (response.json() as { instance: GiteaInstanceDto }).instance;
  }

  async function seedRepo(name: string, id: number): Promise<string> {
    const work = makeRepo(path.join(dir, 'work', name));
    commitFile(work, 'README.md', 'v1\n', 'init');
    createBranch(work, 'dev');
    commitFile(work, 'dev.txt', 'dev\n', 'dev');
    git(work, 'checkout', '-q', 'main');
    tagRepo(work, `v${id}.0.0`, { annotated: true, message: 'release' });
    const bare = path.join(gitRoot, 'owner', `${name}.git`);
    fs.mkdirSync(path.dirname(bare), { recursive: true });
    git(TEST_TMP_ROOT, 'clone', '-q', '--bare', work, bare);
    state.repos.push(fakeRepo(id, name));
    return work;
  }

  async function run(instanceId: number): Promise<GiteaRunDto> {
    const response = await h.app.inject({
      method: 'POST',
      url: `/api/gitea/instances/${instanceId}/run`,
      headers: authHeaders(cookie),
    });
    expect(response.statusCode).toBe(202);
    expect(await h.giteaService.waitForIdle(20_000)).toBe(true);
    const latest = h.ctx.stores.giteaRuns.latestForInstance(instanceId);
    expect(latest).not.toBeNull();
    return {
      id: latest!.id,
      instanceId: latest!.instanceId,
      instanceName: latest!.instanceName,
      trigger: latest!.trigger,
      status: latest!.status,
      startedAt: latest!.startedAt,
      finishedAt: latest!.finishedAt,
      durationMs: latest!.durationMs,
      summary: latest!.summary,
      error: latest!.error,
      stats: latest!.statsJson ? JSON.parse(latest!.statsJson) : null,
      detail: latest!.detailJson ? JSON.parse(latest!.detailJson) : null,
      alertSent: latest!.alertSent,
      logPath: latest!.logPath,
      logBytes: latest!.logBytes,
    } as GiteaRunDto;
  }

  function mirrorDir(instanceId: number, repoId: number): string {
    return path.join(h.dataDir, 'gitea', String(instanceId), 'repos', String(repoId), 'mirror.git');
  }

  it('clones, updates incrementally, moves deleted repos to trash and purges after retention', async () => {
    const work = await seedRepo('app', 1);
    await seedRepo('keep', 2);
    const instance = await createInstance();

    const first = await run(instance.id);
    expect(first.status).toBe('success');
    expect(first.stats).toMatchObject({ addedRepos: 2, activeRepos: 2 });
    expect(first.logPath).toBeTruthy();

    const mirror = mirrorDir(instance.id, 1);
    expect(fs.existsSync(mirror)).toBe(true);
    expect(git(mirror, 'for-each-ref', '--format=%(refname)').split('\n').sort()).toEqual(
      ['refs/heads/dev', 'refs/heads/main', 'refs/tags/v1.0.0'].sort(),
    );
    const repo = h.ctx.stores.giteaRepos.getByRemoteId(instance.id, 1)!;
    expect(repo.fullName).toBe('owner/app');
    expect(repo.branchCount).toBe(2);
    expect(repo.tagCount).toBe(1);

    commitFile(work, 'README.md', 'v2\n', 'second');
    git(work, 'push', '-q', path.join(gitRoot, 'owner', 'app.git'), 'refs/heads/*:refs/heads/*');
    const second = await run(instance.id);
    expect(second.status).toBe('success');
    expect(second.stats).toMatchObject({ changedRepos: 1, updatedRefs: 1 });
    expect(git(mirror, 'show', 'refs/heads/main:README.md')).toBe('v2');

    // First missing scan only records the miss; the second moves it to trash.
    state.deleted.add(1);
    // A real Gitea deletion also removes the git repository, so the sync loop
    // must not keep failing on it during the retention grace period.
    fs.rmSync(path.join(gitRoot, 'owner', 'app.git'), { recursive: true, force: true });
    const miss = await run(instance.id);
    expect(miss.status).toBe('success');
    expect(miss.stats).toMatchObject({ failedRepos: 0, missingRepos: 1 });
    expect(h.ctx.stores.giteaRepos.getByRemoteId(instance.id, 1)).toMatchObject({
      state: 'active',
      missingCount: 1,
      lastStatus: 'missing',
    });
    expect(fs.existsSync(mirror)).toBe(true);

    const trashed = await run(instance.id);
    expect(trashed.status).toBe('success');
    expect(h.ctx.stores.giteaRepos.getByRemoteId(instance.id, 1)).toMatchObject({
      state: 'trashed',
      missingCount: 0,
    });
    expect(fs.existsSync(mirror)).toBe(false);
    const trashDir = path.join(h.dataDir, 'gitea', String(instance.id), 'trash');
    const trashEntries = fs.existsSync(trashDir) ? fs.readdirSync(trashDir) : [];
    expect(trashEntries).toHaveLength(1);

    // Force the purge deadline into the past and run maintenance.
    h.db.db
      .prepare('UPDATE gitea_repos SET purge_after = ? WHERE instance_id = ? AND remote_id = 1')
      .run('2000-01-01T00:00:00.000Z', instance.id);
    await h.giteaService.maintenance(new Date());
    expect(h.ctx.stores.giteaRepos.getByRemoteId(instance.id, 1)?.state).toBe('purged');
    expect(fs.existsSync(path.join(trashDir, trashEntries[0]!))).toBe(false);
  });

  it('repairs a mirror whose local refs disappeared even when the remote snapshot is unchanged', async () => {
    await seedRepo('app', 1);
    const instance = await createInstance();
    await run(instance.id);
    const mirror = mirrorDir(instance.id, 1);
    fs.rmSync(path.join(mirror, 'refs'), { recursive: true, force: true });
    fs.rmSync(path.join(mirror, 'packed-refs'), { force: true });

    const repaired = await run(instance.id);
    expect(repaired.status).toBe('success');
    const refs = git(mirror, 'for-each-ref', '--format=%(refname)');
    expect(refs).toContain('refs/heads/main');
    expect(refs).toContain('refs/tags/v1.0.0');
  });

  it('restores a trashed repo and can purge it again without leaving data', async () => {
    await seedRepo('app', 1);
    await seedRepo('keep', 2);
    const instance = await createInstance({ confirmScans: 1 });
    await run(instance.id);
    const mirror = mirrorDir(instance.id, 1);
    state.deleted.add(1);
    fs.rmSync(path.join(gitRoot, 'owner', 'app.git'), { recursive: true, force: true });

    const deleted = await run(instance.id);
    expect(deleted.stats).toMatchObject({ trashedRepos: 1 });
    const row = h.ctx.stores.giteaRepos.getByRemoteId(instance.id, 1)!;
    expect(row.state).toBe('trashed');
    expect(fs.existsSync(mirror)).toBe(false);

    const restore = await h.app.inject({
      method: 'POST',
      url: `/api/gitea/instances/${instance.id}/repos/${row.id}/restore`,
      headers: authHeaders(cookie),
    });
    expect(restore.statusCode).toBe(200);
    expect(h.ctx.stores.giteaRepos.getByRemoteId(instance.id, 1)?.state).toBe('active');
    expect(fs.existsSync(mirror)).toBe(true);

    const trashedAgain = await run(instance.id);
    expect(trashedAgain.stats).toMatchObject({ trashedRepos: 1 });
    const trashedRow = h.ctx.stores.giteaRepos.getByRemoteId(instance.id, 1)!;
    expect(trashedRow.state).toBe('trashed');

    const purge = await h.app.inject({
      method: 'DELETE',
      url: `/api/gitea/instances/${instance.id}/repos/${trashedRow.id}`,
      headers: authHeaders(cookie),
    });
    expect(purge.statusCode).toBe(200);
    expect(h.ctx.stores.giteaRepos.getByRemoteId(instance.id, 1)?.state).toBe('purged');
    const trashDir = path.join(h.dataDir, 'gitea', String(instance.id), 'trash');
    expect(fs.existsSync(trashDir) ? fs.readdirSync(trashDir) : []).toHaveLength(0);
    expect(fs.existsSync(path.join(h.dataDir, 'gitea', String(instance.id), 'repos', '1'))).toBe(false);
  });

  it('detects a rename by repo id and keeps the existing mirror', async () => {
    await seedRepo('app', 1);
    const instance = await createInstance();
    await run(instance.id);
    const mirror = mirrorDir(instance.id, 1);
    expect(fs.existsSync(mirror)).toBe(true);

    fs.renameSync(
      path.join(gitRoot, 'owner', 'app.git'),
      path.join(gitRoot, 'owner', 'renamed.git'),
    );
    state.repos[0]!.name = 'renamed';
    state.repos[0]!.full_name = 'owner/renamed';

    const renamed = await run(instance.id);
    expect(renamed.status).toBe('success');
    expect(renamed.stats).toMatchObject({ renamedRepos: 1, trashedRepos: 0 });
    const repo = h.ctx.stores.giteaRepos.getByRemoteId(instance.id, 1)!;
    expect(repo.fullName).toBe('owner/renamed');
    expect(repo.state).toBe('active');
    expect(fs.existsSync(mirror)).toBe(true);
    expect(fs.existsSync(path.join(gitRoot, 'owner', 'renamed.git'))).toBe(true);
    // No refs changed, but the mirror origin must follow the new URL.
    expect(git(mirror, 'remote', 'get-url', 'origin')).toBe(
      `${server.baseUrl}/owner/renamed.git`,
    );
  });

  it('stops before moving data when too many repositories disappear at once', async () => {
    await seedRepo('a', 1);
    await seedRepo('b', 2);
    const instance = await createInstance({ guardMin: 1, guardPercent: 0, confirmScans: 1 });
    await run(instance.id);

    state.deleted.add(1);
    state.deleted.add(2);
    const blocked = await run(instance.id);
    expect(blocked.status).toBe('blocked');
    expect(blocked.stats).toMatchObject({ guardTriggered: true, trashedRepos: 0 });
    expect(h.ctx.stores.giteaInstances.get(instance.id)?.deletionHold).toBe(true);
    expect(fs.existsSync(mirrorDir(instance.id, 1))).toBe(true);
    expect(fs.existsSync(mirrorDir(instance.id, 2))).toBe(true);

    const dismiss = await h.app.inject({
      method: 'POST',
      url: `/api/gitea/instances/${instance.id}/deletion-hold`,
      headers: authHeaders(cookie),
      payload: { action: 'dismiss' },
    });
    expect(dismiss.statusCode).toBe(200);
    expect(h.ctx.stores.giteaInstances.get(instance.id)?.deletionHold).toBe(false);
    expect(h.ctx.stores.giteaRepos.getByRemoteId(instance.id, 1)?.missingCount).toBe(0);
  });

  it('applies a human-confirmed deletion after the guard tripped', async () => {
    await seedRepo('a', 1);
    await seedRepo('b', 2);
    const instance = await createInstance({ guardMin: 1, guardPercent: 0, confirmScans: 1 });
    await run(instance.id);
    state.deleted.add(1);
    state.deleted.add(2);
    const blocked = await run(instance.id);
    expect(blocked.status).toBe('blocked');

    const confirmResponse = await h.app.inject({
      method: 'POST',
      url: `/api/gitea/instances/${instance.id}/deletion-hold`,
      headers: authHeaders(cookie),
      payload: { action: 'confirm' },
    });
    expect(confirmResponse.statusCode).toBe(202);
    expect(await h.giteaService.waitForIdle(20_000)).toBe(true);

    const latest = h.ctx.stores.giteaRuns.latestForInstance(instance.id)!;
    expect(latest.status).toBe('success');
    expect(h.ctx.stores.giteaRepos.getByRemoteId(instance.id, 1)?.state).toBe('trashed');
    expect(h.ctx.stores.giteaRepos.getByRemoteId(instance.id, 2)?.state).toBe('trashed');
    expect(h.ctx.stores.giteaInstances.get(instance.id)?.deletionHold).toBe(false);
    expect(fs.existsSync(mirrorDir(instance.id, 1))).toBe(false);
  });

  it('does not trash a previously missing repo when this run cannot confirm 404', async () => {
    await seedRepo('app', 1);
    await seedRepo('keep', 2);
    const instance = await createInstance({ confirmScans: 2 });
    await run(instance.id);
    state.deleted.add(1);
    fs.rmSync(path.join(gitRoot, 'owner', 'app.git'), { recursive: true, force: true });
    const miss = await run(instance.id);
    expect(miss.stats?.missingRepos).toBe(1);

    state.failConfirm = true;
    const uncertain = await run(instance.id);
    expect(h.ctx.stores.giteaRepos.getByRemoteId(instance.id, 1)).toMatchObject({
      state: 'active',
      missingCount: 1,
    });
    expect(fs.existsSync(mirrorDir(instance.id, 1))).toBe(true);

    state.failConfirm = false;
    const trashed = await run(instance.id);
    expect(trashed.status).toBe('success');
    expect(h.ctx.stores.giteaRepos.getByRemoteId(instance.id, 1)?.state).toBe('trashed');
  });

  it('holds when every repository disappears even with the default guard minimum', async () => {
    await seedRepo('a', 1);
    await seedRepo('b', 2);
    const instance = await createInstance({ confirmScans: 1 });
    await run(instance.id);
    state.deleted.add(1);
    state.deleted.add(2);

    const blocked = await run(instance.id);
    expect(blocked.status).toBe('blocked');
    expect(blocked.stats).toMatchObject({ guardTriggered: true, trashedRepos: 0 });
    expect(h.ctx.stores.giteaInstances.get(instance.id)?.deletionHold).toBe(true);
  });

  it('treats an uninitialised wiki as a benign skip', async () => {
    await seedRepo('app', 1);
    state.repos[0]!.has_wiki = true;
    const instance = await createInstance({ includeWikis: true });
    const first = await run(instance.id);
    expect(first.status).toBe('success');
    expect(first.stats).toMatchObject({ failedRepos: 0 });
    expect(first.detail?.warnings ?? []).toHaveLength(0);
    expect(fs.existsSync(path.join(h.dataDir, 'gitea', String(instance.id), 'repos', '1', 'wiki.git'))).toBe(false);
  });

  it('does not auto-delete when the token is not an administrator', async () => {
    await seedRepo('app', 1);
    state.isAdmin = false;
    const instance = await createInstance({ confirmScans: 1 });
    await run(instance.id);
    state.deleted.add(1);
    fs.rmSync(path.join(gitRoot, 'owner', 'app.git'), { recursive: true, force: true });
    const first = await run(instance.id);
    expect(first.status).toBe('success');
    expect(first.stats).toMatchObject({ isAdmin: false, missingRepos: 0, failedRepos: 0 });
    const second = await run(instance.id);
    expect(second.status).toBe('success');
    expect(first.stats).toMatchObject({ skippedRepos: 1 });
    expect(h.ctx.stores.giteaRepos.getByRemoteId(instance.id, 1)).toMatchObject({
      state: 'active',
      lastStatus: 'skipped',
    });
    expect(fs.existsSync(mirrorDir(instance.id, 1))).toBe(true);
  });
});
