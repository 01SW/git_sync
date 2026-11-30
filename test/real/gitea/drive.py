#!/usr/bin/env python3
"""Real-environment test driver: two independent Gitea instances + local git-sync.

Reads test/tmp/gitea-real/state.env, drives git-sync HTTP API and Gitea APIs,
uses real git clones/pushes for divergence/conflict scenarios, and asserts the
synchronisation results. Prints a PASS/FAIL summary.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(ROOT, 'state.env')
WORK = os.path.join(ROOT, 'work')
MAILS = os.path.join(ROOT, 'mails.jsonl')
GS = os.environ.get('GS_URL', 'http://127.0.0.1:18090')
GS_PASSWORD = os.environ.get('GS_PASSWORD', 'gitea-test-pass')
ALERT_TO = 'ops@test.local'

env = {}
with open(STATE) as fh:
    for line in fh:
        line = line.strip()
        if '=' in line and not line.startswith('#'):
            k, v = line.split('=', 1)
            env[k] = v
TOKEN_A = env['TOKEN_A']
TOKEN_B = env['TOKEN_B']
GITEA_A = env['GITEA_A']
GITEA_B = env['GITEA_B']
SSH_A = env['SSH_A']
SSH_B = env['SSH_B']
USER = env.get('USER_A', 'gsadmin')
PASS = env.get('PASS', 'GsAdminPass123!')

results = []


def check(name, condition, detail=''):
    results.append((name, bool(condition), detail))
    mark = 'PASS' if condition else 'FAIL'
    print(f'[{mark}] {name}' + (f' :: {detail}' if detail else ''))


def http(method, url, data=None, headers=None, cookie=None, timeout=60):
    headers = dict(headers or {})
    if data is not None and not isinstance(data, (bytes, str)):
        data = json.dumps(data).encode()
        headers.setdefault('Content-Type', 'application/json')
    if cookie:
        headers['Cookie'] = cookie
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read()
            return resp.status, (json.loads(body) if body else None), resp.headers
    except urllib.error.HTTPError as err:
        body = err.read()
        try:
            parsed = json.loads(body) if body else None
        except Exception:
            parsed = body.decode('utf-8', 'replace')
        return err.code, parsed, err.headers


def gitea(host, token, method, path, data=None):
    return http(method, f'{host}/api/v1{path}', data, {'Authorization': f'token {token}'})


def git(args, cwd, check=True):
    proc = subprocess.run(['git', *args], cwd=cwd, capture_output=True, text=True,
                          env={**os.environ, 'GIT_TERMINAL_PROMPT': '0',
                               'GIT_AUTHOR_NAME': 'real-test', 'GIT_AUTHOR_EMAIL': 'real@test.local',
                               'GIT_COMMITTER_NAME': 'real-test', 'GIT_COMMITTER_EMAIL': 'real@test.local'})
    if check and proc.returncode != 0:
        raise RuntimeError(f'git {" ".join(args)} failed: {proc.stderr}')
    return proc


def rm(path):
    shutil.rmtree(path, ignore_errors=True)


def clone(url, path, branch='main'):
    rm(path)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    git(['clone', '-q', url, path], ROOT)
    # Gitea repos created empty may keep an unresolved default branch (HEAD ->
    # refs/heads/master) until configured, so check out the expected branch.
    remote = git(['rev-parse', '--verify', f'origin/{branch}'], path, check=False)
    if remote.returncode == 0:
        git(['checkout', '-q', '-B', branch, f'origin/{branch}'], path)


def commit_file(repo, rel, content, message):
    full = os.path.join(repo, rel)
    os.makedirs(os.path.dirname(full) or repo, exist_ok=True)
    with open(full, 'w', encoding='utf-8') as fh:
        fh.write(content)
    git(['add', '-A'], repo)
    git(['commit', '-q', '-m', message], repo)
    return git(['rev-parse', 'HEAD'], repo).stdout.strip()


# ---------------------------------------------------------------- git-sync API
cookie = ''


def login():
    global cookie
    status, body, headers = http('POST', f'{GS}/api/auth/login', {'password': GS_PASSWORD})
    assert status == 200, (status, body)
    set_cookie = headers.get('Set-Cookie', '')
    match = re.search(r'gs_session=[^;]+', set_cookie)
    assert match, set_cookie
    cookie = match.group(0)


def api(method, path, data=None):
    status, body, _ = http(method, f'{GS}/api{path}', data, cookie=cookie)
    return status, body


def wait_run(run_id, timeout=120):
    deadline = time.time() + timeout
    while time.time() < deadline:
        status, body = api('GET', f'/runs/{run_id}')
        if status == 200 and body['run']['status'] != 'running':
            return body['run']
        time.sleep(0.3)
    raise RuntimeError(f'run {run_id} timeout')


def run_item(item_id, timeout=180):
    """Trigger a manual run; the scheduler may already be running the item
    (new items are due immediately), so wait for idle and retry on 409."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        status, body = api('POST', f'/items/{item_id}/run')
        if status == 202:
            return wait_run(body['runId'])
        if status == 409:
            time.sleep(0.5)
            status2, item = api('GET', f'/items/{item_id}')
            if status2 == 200 and item['item']['lastStatus'] != 'running':
                continue
            time.sleep(1)
            continue
        raise RuntimeError(f'trigger run failed: HTTP {status} {body}')
    raise RuntimeError(f'run_item {item_id} timeout')


def branches_of(host, token, owner, repo):
    status, body, _ = gitea(host, token, 'GET', f'/repos/{owner}/{repo}/branches')
    if status != 200 or not isinstance(body, list):
        print(f'  (warn) branches_of {repo}: HTTP {status} {str(body)[:120]}')
        return {}
    return {b['name']: b['commit']['id'] for b in body}


def tags_of(host, token, owner, repo):
    status, body, _ = gitea(host, token, 'GET', f'/repos/{owner}/{repo}/tags')
    assert status == 200, (status, body)
    return {t['name']: t['commit']['sha'] for t in body}


def set_default_branch(host, token, owner, repo, branch='main'):
    return gitea(host, token, 'PATCH', f'/repos/{owner}/{repo}', {'default_branch': branch})


def latest_commit(host, token, owner, repo, branch='main'):
    status, body, _ = gitea(host, token, 'GET', f'/repos/{owner}/{repo}/commits?sha={urllib.parse.quote(branch)}&limit=1&stat=false')
    assert status == 200, (status, body)
    return body[0]


def mails():
    if not os.path.exists(MAILS):
        return []
    with open(MAILS, encoding='utf-8') as fh:
        return [json.loads(line) for line in fh if line.strip()]


def wait_mail(predicate, timeout=30):
    deadline = time.time() + timeout
    while time.time() < deadline:
        for mail in mails():
            if predicate(mail):
                return mail
        time.sleep(0.5)
    raise RuntimeError('mail timeout; got: ' + str([m['subject'] for m in mails()]))


def main():
    rm(WORK)
    os.makedirs(WORK, exist_ok=True)
    login()

    # --- settings / SMTP ---------------------------------------------------
    status, body = api('PUT', '/settings', {
        'smtp': {'host': '127.0.0.1', 'port': 2525, 'secure': False, 'user': '', 'from': 'git-sync@test.local'},
        'defaultAlertEmails': ALERT_TO,
        'alertCooldownMinutes': 0,
        'recoveryEmailEnabled': True,
        'maxConcurrentRuns': 2,
        'gitTimeoutSeconds': 120,
    })
    check('配置 SMTP 与告警默认值', status == 200, str(body.get('smtp') if body else ''))

    # --- credentials ------------------------------------------------------
    def credential(payload):
        status, body = api('POST', '/credentials', payload)
        assert status == 201, (status, body)
        return body['credential']

    cred_a = credential({'name': 'Gitea A HTTPS token', 'type': 'https_token', 'username': USER, 'secret': TOKEN_A})
    cred_b = credential({'name': 'Gitea B HTTPS token', 'type': 'https_token', 'username': USER, 'secret': TOKEN_B})
    bad = credential({'name': 'Gitea A 错误 token', 'type': 'https_token', 'username': USER, 'secret': 'invalid-token-000'})
    status, gen = api('POST', '/credentials/generate-ssh-key', {'name': 'Gitea 部署密钥', 'keyType': 'ed25519', 'comment': 'git-sync-real@test'})
    assert status == 201, (status, gen)
    ssh_cred = gen['credential']
    check('生成 SSH 密钥并返回公钥/指纹', gen['publicKey'].startswith('ssh-ed25519 ') and gen['fingerprint'].startswith('SHA256:'))

    # Register the generated public key on both Gitea instances.
    for host in (GITEA_A, GITEA_B):
        status, body, _ = http('POST', f'{host}/api/v1/user/keys',
                               {'title': f'git-sync {host}', 'key': gen['publicKey']},
                               headers={'Authorization': 'Basic ' + __import__('base64').b64encode(f'{USER}:{PASS}'.encode()).decode()})
        check(f'公钥添加到 {host}', status in (201, 422), f'status={status} {body}')

    # --- items ------------------------------------------------------------
    def item(payload):
        status, body = api('POST', '/items', payload)
        assert status == 201, (status, body)
        return body['item']

    common = {'branches': '*', 'syncTags': True, 'intervalSeconds': 3600, 'enabled': True, 'alertEmails': ALERT_TO}
    sync_item = item({**common, 'name': 'Gitea A→B 全分支同步',
                      'sourceUrl': f'{GITEA_A}/{USER}/app-source.git', 'targetUrl': f'{GITEA_B}/{USER}/app-mirror.git',
                      'sourceCredentialId': cred_a['id'], 'targetCredentialId': cred_b['id']})
    ssh_item = item({**common, 'name': 'Gitea SSH 双向密钥同步',
                     'sourceUrl': f'ssh://git@127.0.0.1:{SSH_A}/{USER}/app-source.git',
                     'targetUrl': f'ssh://git@127.0.0.1:{SSH_B}/{USER}/app-ssh-mirror.git',
                     'sourceCredentialId': ssh_cred['id'], 'targetCredentialId': ssh_cred['id']})
    backup_item = item({**common, 'name': 'Gitea A 本地镜像备份',
                        'sourceUrl': f'{GITEA_A}/{USER}/app-source.git', 'targetUrl': None,
                        'sourceCredentialId': cred_a['id'], 'targetCredentialId': None})
    conflict_item = item({**common, 'name': 'Gitea 冲突检测',
                          'sourceUrl': f'{GITEA_A}/{USER}/app-source2.git', 'targetUrl': f'{GITEA_B}/{USER}/app-conflict-mirror.git',
                          'sourceCredentialId': cred_a['id'], 'targetCredentialId': cred_b['id']})
    bad_item = item({**common, 'name': 'Gitea 错误凭据告警',
                     'sourceUrl': f'{GITEA_A}/{USER}/app-source.git', 'targetUrl': None,
                     'sourceCredentialId': bad['id'], 'targetCredentialId': None})

    # --- 1) initial full sync over HTTPS with tokens ----------------------
    run = run_item(sync_item['id'])
    check('首次全分支同步成功', run['status'] == 'success', f"{run['summary']} | {run['error'] or ''}")
    src = branches_of(GITEA_A, TOKEN_A, USER, 'app-source')
    dst = branches_of(GITEA_B, TOKEN_B, USER, 'app-mirror')
    check('目标分支集合与源一致（含中文分支）', set(src) == set(dst), f'src={sorted(src)} dst={sorted(dst)}')
    check('各分支 commit 与源一致', all(src[b] == dst.get(b) for b in src))
    set_default_branch(GITEA_B, TOKEN_B, USER, 'app-mirror')
    set_default_branch(GITEA_B, TOKEN_B, USER, 'app-ssh-mirror')
    set_default_branch(GITEA_B, TOKEN_B, USER, 'app-conflict-mirror')
    st = tags_of(GITEA_A, TOKEN_A, USER, 'app-source')
    dt = tags_of(GITEA_B, TOKEN_B, USER, 'app-mirror')
    check('标签同步一致（含 annotated/lightweight）', st == dt, f'src={st} dst={dt}')

    # --- 2) new branch picked up in later run -----------------------------
    clone(f'http://{USER}:{TOKEN_A}@127.0.0.1:13001/{USER}/app-source.git', os.path.join(WORK, 'src-work'))
    git(['checkout', '-q', '-b', 'feature/real-test'], os.path.join(WORK, 'src-work'))
    commit_file(os.path.join(WORK, 'src-work'), 'feature.txt', 'real feature\n', 'feature: real test')
    git(['push', '-q', 'origin', 'feature/real-test'], os.path.join(WORK, 'src-work'))
    git(['checkout', '-q', 'main'], os.path.join(WORK, 'src-work'))
    run = run_item(sync_item['id'])
    dst = branches_of(GITEA_B, TOKEN_B, USER, 'app-mirror')
    check('源端新增分支下一轮自动同步', run['status'] == 'success' and 'feature/real-test' in dst)

    # --- 3) target divergence + source commit -> auto merge ---------------
    clone(f'http://{USER}:{TOKEN_B}@127.0.0.1:13002/{USER}/app-mirror.git', os.path.join(WORK, 'dst-work'))
    commit_file(os.path.join(WORK, 'dst-work'), 'target-only.md', 'target side commit\n', 'target: direct commit')
    git(['push', '-q', 'origin', 'main'], os.path.join(WORK, 'dst-work'))
    commit_file(os.path.join(WORK, 'src-work'), 'source-only.md', 'source side commit\n', 'source: direct commit')
    git(['push', '-q', 'origin', 'main'], os.path.join(WORK, 'src-work'))
    run = run_item(sync_item['id'])
    head = latest_commit(GITEA_B, TOKEN_B, USER, 'app-mirror', 'main')
    check('分叉自动合并并推送', run['status'] == 'success' and len(head.get('parents', [])) == 2,
          f"status={run['status']} parents={len(head.get('parents', []))}")
    merged_files_ok = True
    clone(f'http://{USER}:{TOKEN_B}@127.0.0.1:13002/{USER}/app-mirror.git', os.path.join(WORK, 'dst-check'))
    for rel in ('target-only.md', 'source-only.md'):
        try:
            git(['show', f'origin/main:{rel}'], os.path.join(WORK, 'dst-check'))
        except RuntimeError:
            merged_files_ok = False
    check('合并结果包含双方文件', merged_files_ok)

    # --- 4) backup mirror ------------------------------------------------
    run = run_item(backup_item['id'])
    mirror = os.path.join(ROOT, 'data', 'repos', str(backup_item['id']), 'mirror.git')
    mirror_refs = {}
    if os.path.isdir(mirror):
        out = git(['--git-dir', mirror, 'for-each-ref', '--format=%(refname) %(objectname)'], ROOT).stdout
        for line in out.splitlines():
            ref, sha = line.split(' ', 1)
            mirror_refs[ref] = sha
    src_all = git(['ls-remote', f'http://{USER}:{TOKEN_A}@127.0.0.1:13001/{USER}/app-source.git'], ROOT).stdout
    src_refs = {}
    for line in src_all.splitlines():
        sha, ref = line.split('\t')
        if ref == 'HEAD' or ref.endswith('^{}'):
            continue
        src_refs[ref] = sha
    check('镜像备份与源 refs 完全一致', run['status'] == 'success' and mirror_refs == src_refs,
          f'mirror={len(mirror_refs)} refs, src={len(src_refs)} refs')

    # --- 5) real SSH key fetch/push --------------------------------------
    run = run_item(ssh_item['id'])
    dst = branches_of(GITEA_B, TOKEN_B, USER, 'app-ssh-mirror')
    detail_log = ''
    if run['status'] != 'success':
        _, detail = api('GET', f"/runs/{run['id']}")
        detail_log = (detail or {}).get('run', {}).get('log', '')[-600:]
    check('SSH 密钥认证 fetch+push 成功', run['status'] == 'success' and 'main' in dst,
          f"status={run['status']} error={(run['error'] or '')[:160]} dst={sorted(dst)} log={detail_log}")

    # --- 6) conflict detection -------------------------------------------
    first = run_item(conflict_item['id'])
    check('冲突用例首轮同步成功', first['status'] == 'success')
    clone(f'http://{USER}:{TOKEN_A}@127.0.0.1:13001/{USER}/app-source2.git', os.path.join(WORK, 'conf-src'))
    clone(f'http://{USER}:{TOKEN_B}@127.0.0.1:13002/{USER}/app-conflict-mirror.git', os.path.join(WORK, 'conf-dst'))
    commit_file(os.path.join(WORK, 'conf-src'), 'docs/guide.md', '# Guide\n\nsource edit\nline two\n', 'source: edit guide')
    git(['push', '-q', 'origin', 'main'], os.path.join(WORK, 'conf-src'))
    commit_file(os.path.join(WORK, 'conf-dst'), 'docs/guide.md', '# Guide\n\ntarget edit\nline two\n', 'target: edit guide')
    git(['push', '-q', 'origin', 'main'], os.path.join(WORK, 'conf-dst'))
    before = branches_of(GITEA_B, TOKEN_B, USER, 'app-conflict-mirror')['main']
    run = run_item(conflict_item['id'])
    conflicts = (run.get('detail') or {}).get('conflicts') or []
    files = ','.join(conflicts[0]['files']) if conflicts else ''
    after = branches_of(GITEA_B, TOKEN_B, USER, 'app-conflict-mirror')['main']
    check('冲突时状态为 conflict 且列出冲突文件', run['status'] == 'conflict' and 'docs/guide.md' in files, files)
    check('冲突时目标未被改动', before == after)
    try:
        mail = wait_mail(lambda m: '合并冲突' in m['subject'] and 'Gitea 冲突检测' in m['text'])
        check('冲突告警邮件已发送', True, mail['subject'])
    except RuntimeError as err:
        check('冲突告警邮件已发送', False, str(err))

    # --- 7) bad credential -> failed + alert ------------------------------
    run = run_item(bad_item['id'])
    check('错误凭据运行状态为 failed', run['status'] == 'failed', (run['error'] or '')[:120])
    try:
        mail = wait_mail(lambda m: '失败' in m['subject'] and 'Gitea 错误凭据告警' in m['text'])
        check('失败告警邮件已发送', True, mail['subject'])
    except RuntimeError as err:
        check('失败告警邮件已发送', False, str(err))

    # --- 8) token must not leak into logs / mails -------------------------
    status, detail = api('GET', f"/runs/{run['id']}")
    log_text = (detail or {}).get('run', {}).get('log', '')
    all_mails = json.dumps(mails(), ensure_ascii=False)
    leaked = TOKEN_A in log_text or TOKEN_B in log_text or TOKEN_A in all_mails or TOKEN_B in all_mails
    check('运行日志与告警邮件不泄漏 token', not leaked)

    # --- 9) restore/cleanup conflict for a recovery e-mail ----------------
    # Resolve by merging the target branch into the source, then sync again.
    git(['pull', '-q', '--no-rebase', f'http://{USER}:{TOKEN_B}@127.0.0.1:13002/{USER}/app-conflict-mirror.git', 'main'], os.path.join(WORK, 'conf-src'), check=False)
    commit_file(os.path.join(WORK, 'conf-src'), 'docs/guide.md', '# Guide\n\nresolved by human\nline two\n', 'resolve: merge target guide edit')
    git(['push', '-q', 'origin', 'main'], os.path.join(WORK, 'conf-src'))
    run = run_item(conflict_item['id'])
    check('人工解决冲突后同步恢复成功', run['status'] == 'success', run['summary'])
    try:
        mail = wait_mail(lambda m: '已恢复' in m['subject'] and 'Gitea 冲突检测' in m['text'])
        check('恢复邮件已发送', True, mail['subject'])
    except RuntimeError as err:
        check('恢复邮件已发送', False, str(err))

    failed = [name for name, ok, _ in results if not ok]
    print('\n================ 真实 Gitea 测试结果 ================')
    print(f'通过 {len(results) - len(failed)}/{len(results)}')
    if failed:
        print('失败项:')
        for name in failed:
            print('  -', name)
    return 1 if failed else 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as err:  # noqa: BLE001
        print('FATAL:', err)
        import traceback
        traceback.print_exc()
        sys.exit(2)
