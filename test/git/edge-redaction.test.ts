/**
 * Adversarial: credential material must never leak into run logs, error
 * messages or progress callbacks - not even when the command fails.
 */
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGitEngine } from '../../src/server/git/engine.js';
import { GitCommandError, runGit, runGitOk } from '../../src/server/git/exec.js';
import type { GitAuth, SyncEngineContext } from '../../src/server/git/types.js';
import {
  cleanupSuiteDir,
  commitFile,
  createLogCollector,
  makeRepo,
  makeSuiteDir,
  makeSyncContext,
  makeTestConnectionContext,
} from './helpers.js';

let suite: string;
let sourceRepo: string;
const engine = createGitEngine();

const TOKEN = 'ghp_s3cr3tT0kenValue1234567890';
const PASS_PHRASE = 'super-secret-passphrase-42';
const PRIVATE_KEY = [
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW',
  'QyNTUxOQAAACD/very-private-key-material-for-testing-only',
  '-----END OPENSSH PRIVATE KEY-----',
].join('\n');

beforeAll(async () => {
  suite = await makeSuiteDir('redaction');
  sourceRepo = makeRepo(path.join(suite, 'source'));
  commitFile(sourceRepo, 'a.txt', 'one\n', 'one');
});

afterAll(async () => {
  await cleanupSuiteDir(suite);
});

function context(
  name: string,
  sourceUrl: string,
  targetUrl: string | null,
  overrides: Partial<SyncEngineContext> = {},
): SyncEngineContext {
  return makeSyncContext({
    itemId: 71,
    sourceUrl,
    targetUrl,
    repoDir: path.join(suite, name, 'repos', '71'),
    ...overrides,
  });
}

function expectNoSecret(result: { log: string; error?: string }, collectorLines: string[]): void {
  for (const secret of [TOKEN, PASS_PHRASE, 'very-private-key-material']) {
    expect(result.log).not.toContain(secret);
    expect(result.error ?? '').not.toContain(secret);
    for (const line of collectorLines) expect(line).not.toContain(secret);
  }
}

describe('credential redaction', () => {
  it('redacts a token embedded in an https url when the command fails', async () => {
    const collector = createLogCollector();
    const targetUrl = `https://user:${TOKEN}@127.0.0.1:1/group/repo.git`;
    const result = await engine.run(
      context('url-token', sourceRepo, targetUrl, {
        timeoutMs: 20_000,
        onLog: collector.onLog,
      }),
    );

    expect(result.status).toBe('failed');
    expectNoSecret(result, collector.lines);
    expect(result.log).toContain('https://***@127.0.0.1:1/group/repo.git');
    // The logged fetch command must not contain the raw token either.
    expect(result.log).toContain('$ git fetch --prune --no-tags target');
  });

  it('redacts an https_token password passed through GIT_ASKPASS', async () => {
    const collector = createLogCollector();
    const auth: GitAuth = { type: 'https_token', username: 'oauth2', password: TOKEN };
    const result = await engine.run(
      context('askpass-token', sourceRepo, 'https://127.0.0.1:1/group/repo.git', {
        targetAuth: auth,
        timeoutMs: 20_000,
        onLog: collector.onLog,
      }),
    );

    expect(result.status).toBe('failed');
    expectNoSecret(result, collector.lines);
    // No secret on the command line: only the helper-disabling option is added.
    expect(result.log).toContain('$ git -c credential.helper= fetch --prune --no-tags target');
  });

  it('redacts an SSH private key and passphrase when the connection fails', async () => {
    const collector = createLogCollector();
    const auth: GitAuth = {
      type: 'ssh_key',
      privateKey: PRIVATE_KEY,
      passphrase: PASS_PHRASE,
    };
    const result = await engine.run(
      context('ssh-key', 'ssh://git@127.0.0.1:1/group/repo.git', path.join(suite, 'unused-target.git'), {
        sourceAuth: auth,
        timeoutMs: 20_000,
        onLog: collector.onLog,
      }),
    );

    expect(result.status).toBe('failed');
    expectNoSecret(result, collector.lines);
    expect(result.log).not.toContain('BEGIN OPENSSH PRIVATE KEY');
    // The temporary key directory is removed after the run.
    expect(result.log).toContain('拉取源仓库失败');
  });

  it('redacts secrets from testConnection messages', async () => {
    const result = await engine.testConnection(
      makeTestConnectionContext({
        sourceUrl: `https://user:${TOKEN}@127.0.0.1:1/group/repo.git`,
        workDir: path.join(suite, 'connection', 'work'),
        timeoutMs: 20_000,
      }),
    );

    expect(result.source.ok).toBe(false);
    expect(result.source.message).not.toContain(TOKEN);
    expect(result.source.message).not.toContain('user:');
    // git strips the userinfo itself; the message stays readable and local.
    expect(result.source.message).toContain('127.0.0.1:1');
    expect(result.source.message).toMatch(/网络连接失败|连接失败/);
  });

  it('redacts secrets at the exec layer (stderr and GitCommandError)', async () => {
    const secret = 'exec-layer-secret-value';
    const result = await runGit(
      ['-c', `alias.leak=!printf '%s\\n' "$GIT_SYNC_TEST_SECRET" 1>&2; exit 1`, 'leak'],
      {
        cwd: sourceRepo,
        env: { GIT_SYNC_TEST_SECRET: secret },
        secrets: [secret],
      },
    );
    expect(result.ok).toBe(false);
    expect(result.stderr).toContain('***');
    expect(result.stderr).not.toContain(secret);

    let thrown: unknown;
    try {
      await runGitOk(
        ['-c', `alias.leak=!printf '%s\\n' "$GIT_SYNC_TEST_SECRET" 1>&2; exit 1`, 'leak'],
        {
          cwd: sourceRepo,
          env: { GIT_SYNC_TEST_SECRET: secret },
          secrets: [secret],
        },
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(GitCommandError);
    expect((thrown as GitCommandError).message).not.toContain(secret);
    expect((thrown as GitCommandError).stderr).not.toContain(secret);
  });
});
