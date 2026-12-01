import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  cloneMirror,
  diffRefs,
  hashRefs,
  isBareRepo,
  listLocalRefs,
  listRemoteRefs,
  parseRefsJson,
  readCommitInfo,
  readMirrorHead,
  serializeRefs,
  setMirrorHead,
  updateMirror,
} from '../../src/server/gitea/mirror.js';
import {
  cleanupSuiteDir,
  commitFile,
  createBranch,
  git,
  makeRepo,
  makeSuiteDir,
  tagRepo,
} from '../git/helpers.js';

describe('Gitea bare mirror helpers', () => {
  let dir: string;
  let work: string;
  let source: string;
  let dest: string;
  const logs: string[] = [];

  beforeEach(async () => {
    dir = await makeSuiteDir('gitea-mirror');
    work = makeRepo(path.join(dir, 'work'));
    commitFile(work, 'README.md', 'v1\n', 'init');
    createBranch(work, 'dev');
    commitFile(work, 'dev.txt', 'dev\n', 'dev commit');
    git(work, 'checkout', '-q', 'main');
    tagRepo(work, 'v1.0.0', { annotated: true, message: 'release' });
    source = path.join(dir, 'source.git');
    git(work, 'clone', '-q', '--bare', work, source);
    dest = path.join(dir, 'backup', 'mirror.git');
    logs.length = 0;
  });

  afterEach(async () => {
    await cleanupSuiteDir(dir);
  });

  const options = () => ({
    repoDir: path.dirname(dest),
    mirrorDir: dest,
    url: source,
    auth: null,
    timeoutMs: 30_000,
    log: (line: string) => logs.push(line),
  });

  it('clones a mirror and lists identical refs', async () => {
    const clone = await cloneMirror(options());
    expect(clone.ok).toBe(true);
    expect(await isBareRepo(dest)).toBe(true);
    const remote = await listRemoteRefs(options());
    const local = await listLocalRefs(options());
    expect(remote.ok).toBe(true);
    expect(local.ok).toBe(true);
    expect(serializeRefs(local.refs)).toBe(serializeRefs(remote.refs));
    const head = await readMirrorHead(options());
    expect(head.headBranch).toBe('main');
    const commit = await readCommitInfo(options(), head.headSha);
    expect(commit?.subject).toBe('init');
  });

  it('aligns mirror HEAD with the current default branch', async () => {
    await cloneMirror(options());
    expect((await readMirrorHead(options())).headBranch).toBe('main');
    expect(await setMirrorHead(options(), 'dev')).toBe(true);
    expect((await readMirrorHead(options())).headBranch).toBe('dev');
    expect(await setMirrorHead(options(), 'does-not-exist')).toBe(false);
    expect((await readMirrorHead(options())).headBranch).toBe('dev');
  });

  it('detects new commits/branches, updates and prunes deleted refs', async () => {
    await cloneMirror(options());
    const before = (await listRemoteRefs(options())).refs;

    commitFile(work, 'README.md', 'v2\n', 'second');
    git(work, 'push', '-q', source, 'refs/heads/*:refs/heads/*');
    createBranch(work, 'feature/x');
    commitFile(work, 'feature.txt', 'feature\n', 'feature');
    git(work, 'push', '-q', source, 'refs/heads/*:refs/heads/*');
    git(work, 'checkout', '-q', 'main');

    const after = (await listRemoteRefs(options())).refs;
    const diff = diffRefs(before, after);
    expect(diff.updated).toContain('refs/heads/main');
    expect(diff.added).toContain('refs/heads/feature/x');
    expect(diff.hasChanges).toBe(true);

    const update = await updateMirror(options());
    expect(update.ok).toBe(true);
    const local = await listLocalRefs(options());
    expect(serializeRefs(local.refs)).toBe(serializeRefs(after));

    git(source, 'branch', '-D', 'dev');
    const afterDelete = (await listRemoteRefs(options())).refs;
    const deleteDiff = diffRefs(after, afterDelete);
    expect(deleteDiff.deleted).toContain('refs/heads/dev');
    expect((await updateMirror(options())).ok).toBe(true);
    const localAfterDelete = await listLocalRefs(options());
    expect(localAfterDelete.refs.has('refs/heads/dev')).toBe(false);
  });

  it('round-trips ref snapshots and hashes them deterministically', () => {
    const refs = new Map([
      ['refs/heads/main', 'a'.repeat(40)],
      ['refs/tags/v1', 'b'.repeat(40)],
    ]);
    const json = serializeRefs(refs);
    expect(parseRefsJson(json)).toEqual(refs);
    expect(parseRefsJson('{bad json')).toEqual(new Map());
    expect(hashRefs(refs)).toBe(hashRefs(parseRefsJson(json)));
    expect(json.indexOf('refs/heads/main')).toBeLessThan(json.indexOf('refs/tags/v1'));
  });

  it('replaces a partial mirror directory instead of failing', async () => {
    const fs = await import('node:fs/promises');
    await fs.mkdir(dest, { recursive: true });
    await fs.writeFile(path.join(dest, 'HEAD'), 'garbage');
    expect(await isBareRepo(dest)).toBe(false);
    const clone = await cloneMirror(options());
    expect(clone.ok).toBe(true);
    expect(await isBareRepo(dest)).toBe(true);
  });
});
