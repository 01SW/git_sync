import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertTrashEntry, assertTrashPath } from '../../src/server/gitea/manifest.js';
import { instancePaths, isInside } from '../../src/server/gitea/paths.js';

describe('Gitea trash path safety', () => {
  const dataDir = '/srv/git-sync/data';
  const paths = instancePaths(dataDir, 7);

  it('accepts an immediate child with the matching repository id', () => {
    const entry = path.join(paths.trash, '42-20261201T030000Z');
    expect(() => assertTrashPath(dataDir, 7, entry)).not.toThrow();
    expect(() => assertTrashEntry(dataDir, 7, entry, 42)).not.toThrow();
  });

  it('rejects the trash root itself', () => {
    expect(() => assertTrashEntry(dataDir, 7, paths.trash, 42)).toThrow();
  });

  it('rejects nested/outside paths', () => {
    const nested = path.join(paths.trash, '42-x', 'mirror.git');
    expect(() => assertTrashEntry(dataDir, 7, nested, 42)).toThrow();
    expect(() => assertTrashEntry(dataDir, 7, path.join(paths.root, 'repos', '42'), 42)).toThrow();
  });

  it('rejects a mismatched repository id', () => {
    const entry = path.join(paths.trash, '43-20261201T030000Z');
    expect(() => assertTrashEntry(dataDir, 7, entry, 42)).toThrow();
  });

  it('treats siblings with a common prefix as outside', () => {
    expect(isInside(path.join(dataDir, 'gitea', '7'), path.join(dataDir, 'gitea', '70'))).toBe(false);
    expect(isInside(path.join(dataDir, 'gitea', '7'), path.join(dataDir, 'gitea', '7', 'trash'))).toBe(true);
  });
});

describe('Gitea manifest', () => {
  it('records the trash path for trashed repositories', async () => {
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const { writeManifest } = await import('../../src/server/gitea/manifest.js');
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitea-manifest-'));
    try {
      const instance = {
        id: 7,
        name: 'live',
        baseUrl: 'https://gitea.test',
      } as never;
      const repo = {
        remoteId: 42,
        fullName: 'owner/repo',
        state: 'trashed',
        trashPath: path.join(dataDir, 'gitea', '7', 'trash', '42-20261201T030000Z'),
        defaultBranch: 'main',
        headSha: null,
        branchCount: 0,
        tagCount: 0,
        sizeKb: 1,
        deletedAt: '2026-12-01T03:00:00.000Z',
        purgeAfter: '2026-12-08T03:00:00.000Z',
        lastSyncedAt: null,
      } as never;
      await writeManifest(dataDir, instance, [repo]);
      const manifest = JSON.parse(
        await fs.readFile(path.join(dataDir, 'gitea', '7', 'manifest.json'), 'utf8'),
      ) as { repos: Array<{ state: string; path: string }> };
      expect(manifest.repos[0]).toMatchObject({
        state: 'trashed',
        path: 'trash/42-20261201T030000Z',
      });
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
