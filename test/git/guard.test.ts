import { describe, expect, it } from 'vitest';
import { createGitEngine } from '../../src/server/git/engine.js';
import { makeSyncContext } from './helpers.js';

const engine = createGitEngine();

describe('repoDir guard', () => {
  it('refuses an empty repoDir instead of touching the process cwd', async () => {
    const ctx = makeSyncContext({
      repoDir: '/tmp/should-not-be-used',
      sourceUrl: '/tmp/source-does-not-exist.git',
    });
    ctx.repoDir = '';
    const result = await engine.run(ctx);
    expect(result.status).toBe('failed');
    expect(result.error).toContain('repoDir');
    expect(result.summary).toContain('配置错误');
  });

  it('refuses a repoDir that resolves to the process working directory', async () => {
    const ctx = makeSyncContext({
      repoDir: process.cwd(),
      sourceUrl: '/tmp/source-does-not-exist.git',
    });
    const result = await engine.run(ctx);
    expect(result.status).toBe('failed');
    expect(result.error).toContain('工作目录');
  });
});
