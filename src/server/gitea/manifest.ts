/** Human-readable metadata that survives losing app.db. */
import { mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { GiteaInstanceRecord, GiteaRepoRecord } from '../db/types.js';
import { isBareRepo } from './mirror.js';
import { instancePaths, isInside, repoPaths } from './paths.js';

export interface RepoMeta {
  instanceId: number;
  remoteId: number;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string | null;
  state: string;
  headSha: string | null;
  headBranch: string | null;
  branchCount: number;
  tagCount: number;
  sizeKb: number;
  lastSyncedAt: string | null;
  deletedAt?: string | null;
  purgeAfter?: string | null;
  updatedAt: string;
}

export async function writeRepoMeta(repoDir: string, meta: RepoMeta): Promise<void> {
  await mkdir(repoDir, { recursive: true });
  const file = path.join(repoDir, 'meta.json');
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, file);
}

function sanitizeSegment(value: string): string | null {
  if (value.length === 0 || value === '.' || value === '..') return null;
  if (value.includes('/') || value.includes('\\') || value.includes('\0')) return null;
  return value;
}

/**
 * Rebuild the human-readable symlink tree (`by-name/<owner>/<repo>.git`).
 * Best-effort: failures never fail a backup run.
 */
export async function refreshNameIndex(
  dataDir: string,
  instanceId: number,
  repos: GiteaRepoRecord[],
  log: (line: string) => void,
): Promise<void> {
  if (process.platform === 'win32') return;
  const paths = instancePaths(dataDir, instanceId);
  const tmp = `${paths.byName}.tmp`;
  try {
    await rm(tmp, { recursive: true, force: true });
    await mkdir(tmp, { recursive: true });
    for (const repo of repos) {
      if (repo.state !== 'active') continue;
      const owner = sanitizeSegment(repo.owner);
      const name = sanitizeSegment(repo.name);
      if (!owner || !name) continue;
      const mirrorDir = repoPaths(paths, repo.remoteId).mirrorDir;
      if (!(await isBareRepo(mirrorDir))) {
        log(`提示：${repo.fullName} 的镜像目录不存在，暂不建立人类可读索引`);
        continue;
      }
      const ownerDir = path.join(tmp, owner);
      await mkdir(ownerDir, { recursive: true });
      const link = path.join(ownerDir, `${name}.git`);
      const target = path.relative(ownerDir, mirrorDir);
      await symlink(target, link, 'dir');
    }
    await rm(paths.byName, { recursive: true, force: true });
    await rename(tmp, paths.byName);
  } catch (error) {
    log(`提示：更新人类可读索引失败（已忽略）：${error instanceof Error ? error.message : String(error)}`);
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/** Write manifest.json atomically (id ↔ full_name ↔ path), including trashed rows. */
export async function writeManifest(
  dataDir: string,
  instance: GiteaInstanceRecord,
  repos: GiteaRepoRecord[],
): Promise<void> {
  const paths = instancePaths(dataDir, instance.id);
  await mkdir(paths.root, { recursive: true });
  const data = {
    version: 1,
    instance: {
      id: instance.id,
      name: instance.name,
      baseUrl: instance.baseUrl,
      generatedAt: new Date().toISOString(),
    },
    repos: repos
      .filter((repo) => repo.state !== 'purged')
      .map((repo) => {
        const repoDir = repoPaths(paths, repo.remoteId).repoDir;
        const location =
          repo.state === 'trashed' && repo.trashPath ? repo.trashPath : repoDir;
        return {
          remoteId: repo.remoteId,
          fullName: repo.fullName,
          state: repo.state,
          path: path.relative(paths.root, location),
          defaultBranch: repo.defaultBranch,
          headSha: repo.headSha,
          branchCount: repo.branchCount,
          tagCount: repo.tagCount,
          sizeKb: repo.sizeKb,
          deletedAt: repo.deletedAt,
          purgeAfter: repo.purgeAfter,
          lastSyncedAt: repo.lastSyncedAt,
        };
      }),
  };
  const file = paths.manifest;
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, file);
}

/** Safety check used by purge/restore actions. */
export function assertTrashPath(dataDir: string, instanceId: number, trashPath: string): void {
  const root = instancePaths(dataDir, instanceId).trash;
  if (!isInside(root, trashPath)) {
    throw new Error('回收站路径不在预期目录内');
  }
}

/**
 * Stricter check for a single repository entry: it must be an immediate child
 * of the instance trash directory and carry the expected `<repoId>-` prefix.
 * This prevents a corrupted DB row from turning a purge into `rm -rf trash/`.
 */
export function assertTrashEntry(
  dataDir: string,
  instanceId: number,
  trashPath: string,
  remoteId: number,
): void {
  const root = instancePaths(dataDir, instanceId).trash;
  assertTrashPath(dataDir, instanceId, trashPath);
  if (path.resolve(path.dirname(trashPath)) !== path.resolve(root)) {
    throw new Error('回收站条目不在实例回收站根目录下');
  }
  const base = path.basename(trashPath);
  if (!base.startsWith(`${remoteId}-`)) {
    throw new Error('回收站条目名称与仓库 id 不匹配');
  }
}
