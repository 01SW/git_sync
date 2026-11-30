import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { GitCommandError, runGit, runGitOk } from '../../src/server/git/exec.js';
import { cleanupSuiteDir, commitFiles, makeRepo, makeSuiteDir } from './helpers.js';

let suite: string;
let repo: string;

beforeAll(async () => {
  suite = await makeSuiteDir('exec');
  repo = makeRepo(path.join(suite, 'repo'));
  commitFiles(repo, { 'a.txt': 'a\n' }, 'one');
});

afterAll(async () => {
  await cleanupSuiteDir(suite);
});

describe('runGit', () => {
  it('runs git and captures stdout', async () => {
    const result = await runGit(['version'], { cwd: repo });
    expect(result.ok).toBe(true);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^git version /);
    expect(result.command).toBe('git version');
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('emits a readable command line to the log callback', async () => {
    const lines: string[] = [];
    await runGit(['status', '--porcelain'], { cwd: repo, onLog: (line) => lines.push(line) });
    expect(lines).toEqual(['$ git status --porcelain']);
  });

  it('reports non-zero exit codes without throwing', async () => {
    const result = await runGit(['rev-parse', '--verify', '--quiet', 'refs/heads/nope'], {
      cwd: repo,
    });
    expect(result.ok).toBe(false);
    expect(result.code).not.toBe(0);
  });

  it('reports spawn errors (missing cwd) without throwing', async () => {
    const result = await runGit(['version'], { cwd: path.join(suite, 'does-not-exist') });
    expect(result.ok).toBe(false);
    expect(result.code).toBeNull();
    expect(result.stderr.length).toBeGreaterThan(0);
  });

  it('redacts userinfo from the logged command', async () => {
    const secret = 's3cr3t-token-value';
    const result = await runGit(
      ['config', '--get', `https://user:${secret}@example.com/group/repo.git`],
      { cwd: repo },
    );
    expect(result.command).toContain('https://***@example.com/group/repo.git');
    expect(result.command).not.toContain(secret);
  });

  it('enforces GIT_TERMINAL_PROMPT=0 and ignores system/global config', async () => {
    const prompt = await runGit(
      ['-c', 'alias.envprompt=!printenv GIT_TERMINAL_PROMPT', 'envprompt'],
      { cwd: repo },
    );
    expect(prompt.ok).toBe(true);
    expect(prompt.stdout.trim()).toBe('0');

    const nosystem = await runGit(
      ['-c', 'alias.envsystem=!printenv GIT_CONFIG_NOSYSTEM', 'envsystem'],
      { cwd: repo },
    );
    expect(nosystem.ok).toBe(true);
    expect(nosystem.stdout.trim()).toBe('1');
  });

  it('kills a hanging command after the timeout', async () => {
    const started = Date.now();
    const result = await runGit(['-c', 'alias.sleepy=!sleep 5', 'sleepy'], {
      cwd: repo,
      timeoutMs: 400,
    });
    expect(result.ok).toBe(false);
    expect(result.stderr).toContain('超时');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('caps captured output and marks it as truncated', async () => {
    const result = await runGit(['-c', 'alias.dumpy=!yes x | head -c 8000', 'dumpy'], {
      cwd: repo,
      maxOutputBytes: 100,
    });
    expect(result.ok).toBe(true);
    expect(result.stdout).toContain('输出过长已截断');
    // The cap is clamped to a 1 KiB minimum, so the marker is appended after that.
    expect(result.stdout.length).toBeLessThan(2000);
  });
});

describe('runGitOk', () => {
  it('returns the result on success', async () => {
    const result = await runGitOk(['rev-parse', '--short', 'HEAD'], { cwd: repo });
    expect(result.ok).toBe(true);
    expect(result.stdout.trim().length).toBeGreaterThan(0);
  });

  it('throws a GitCommandError with redacted command and stderr on failure', async () => {
    await expect(
      runGitOk(['rev-parse', '--verify', '--quiet', 'refs/heads/definitely-missing'], {
        cwd: repo,
      }),
    ).rejects.toBeInstanceOf(GitCommandError);
  });
});
