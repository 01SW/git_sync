/**
 * Extra E2E scenarios focused on real git semantics:
 *  - target URL switch must not pollute the new target with old history
 *  - backup mirror must follow new branches/tags and prune deletions / force-pushes
 *  - conflict alert → manual resolution → recovery mail → quiet afterwards
 *  - branch filter (`dev` only, then `*`)
 *  - incremental annotated tags + same-name different-SHA tag is skipped
 *  - idempotent no-change runs
 *
 * Each scenario creates its own source/target bare repositories and its own
 * sync item, so scenarios stay independent of each other and of the core file.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  ALERT_TO,
  DATA_DIR,
  api,
  emails,
  assert,
  cloneRepo,
  commitCount,
  commitFile,
  createItem,
  createRepoPair,
  deleteItem,
  getItem,
  git,
  listBranches,
  refsLines,
  refsMap,
  revParse,
  runItem,
  sleep,
  test,
  tryGit,
  updateItem,
  waitForEmail,
  writeFile,
} from './lib.js';

export async function runSyncExtraScenarios(): Promise<void> {
  await test('目标地址变更：切换目标后不污染新目标且旧目标不受影响', async () => {
    const pair = createRepoPair('target-switch');
    const item = await createItem({
      name: 'e2e-target-switch',
      sourceUrl: pair.sourceBare,
      targetUrl: pair.targetBare,
    });

    const first = await runItem(item.id);
    assert(first.status === 'success', `首次同步应成功，实际 ${first.status}: ${first.error ?? ''}`);

    // Give target A a commit that exists nowhere else.
    const aWork = cloneRepo(pair.targetBare, path.join(pair.dir, 'a-work'));
    const aOnlySha = commitFile(aWork, 'a-only.txt', 'only in target A\n', 'A: target-only commit');
    git(['push', '-q', 'origin', 'main'], aWork);
    const aHead = revParse(pair.targetBare, 'refs/heads/main');
    assert(aHead === aOnlySha, `A 的 HEAD 应为 A 独有提交，实际 ${aHead} != ${aOnlySha}`);

    // Switch the item to a brand-new empty target B.
    const bBare = path.join(pair.dir, 'target-b.git');
    git(['init', '--bare', '--initial-branch=main', bBare]);
    const updated = await updateItem(item.id, { targetUrl: bBare });
    assert(updated.targetUrl === bBare, `目标地址未更新: ${updated.targetUrl}`);

    const second = await runItem(item.id);
    assert(second.status === 'success', `切换目标后同步应成功，实际 ${second.status}: ${second.error ?? ''}`);

    // B must look exactly like the source repository...
    assertSameRefsForScenario(pair.sourceBare, bBare, '新目标 B 与源仓库');
    assert(
      revParse(bBare, 'refs/heads/main') === revParse(pair.sourceBare, 'refs/heads/main'),
      'B 的 main 应与源 main 一致',
    );

    // ...and must not contain any commit that only lived in target A.
    assert(!tryGit(['cat-file', '-e', aOnlySha], bBare).ok, '新目标 B 中不应出现旧目标 A 的独有提交');
    assert(
      !git(['rev-list', '--all'], bBare).split('\n').includes(aOnlySha),
      'B 的全部历史中都不应包含旧目标 A 的独有提交',
    );

    // Target A itself must be untouched by the runs after the switch.
    assert(revParse(pair.targetBare, 'refs/heads/main') === aHead, '旧目标 A 不应被后续运行修改');
    assert(tryGit(['cat-file', '-e', aOnlySha], pair.targetBare).ok, '旧目标 A 应保留自己的提交');

    await deleteItem(item.id);
  });

  await test('镜像备份：新增分支/标签后 refs 一致，强推与删分支后镜像被 prune', async () => {
    const pair = createRepoPair('mirror-prune');
    const item = await createItem({
      name: 'e2e-mirror-prune',
      sourceUrl: pair.sourceBare,
      targetUrl: null,
    });
    const mirror = path.join(DATA_DIR, 'repos', String(item.id), 'mirror.git');

    const first = await runItem(item.id);
    assert(first.status === 'success', `首次备份应成功，实际 ${first.status}: ${first.error ?? ''}`);
    assert(first.detail?.mode === 'backup', `detail.mode 应为 backup，实际 ${first.detail?.mode}`);
    assert(fs.existsSync(mirror), `镜像目录不存在: ${mirror}`);
    assertSameRefsForScenario(pair.sourceBare, mirror, '首次镜像');

    // New source branch + new annotated tag.
    git(['checkout', '-q', '-b', 'feature/mirror'], pair.seed);
    commitFile(pair.seed, 'mirror.txt', 'mirror feature\n', 'mirror: add file');
    git(['push', '-q', 'origin', 'feature/mirror'], pair.seed);
    git(['checkout', '-q', 'main'], pair.seed);
    git(['tag', '-a', 'v2.0.0', '-m', 'release 2'], pair.seed);
    git(['push', '-q', 'origin', 'v2.0.0'], pair.seed);

    const second = await runItem(item.id);
    assert(second.status === 'success', `新增分支/标签后备份应成功: ${second.error ?? ''}`);
    assert(second.detail?.sourceChanged === true, '应检测到源仓库变化');
    assertSameRefsForScenario(pair.sourceBare, mirror, '新增分支/标签后的镜像');

    // Delete a branch and rewrite main (non-fast-forward force push).
    const oldMain = revParse(pair.sourceBare, 'refs/heads/main');
    git(['push', '-q', 'origin', '--delete', 'feature/mirror'], pair.seed);
    git(['reset', '-q', '--hard', `${oldMain}~1`], pair.seed);
    const newMain = commitFile(pair.seed, 'main-rewritten.txt', 'rewritten\n', 'rewrite main history');
    git(['push', '-q', '--force', 'origin', 'main'], pair.seed);

    const third = await runItem(item.id);
    assert(third.status === 'success', `强推/删分支后备份应成功: ${third.error ?? ''}`);
    assert(third.detail?.sourceChanged === true, '强推/删分支后应检测到源仓库变化');
    assertSameRefsForScenario(pair.sourceBare, mirror, '强推/删分支后的镜像');
    assert(revParse(mirror, 'refs/heads/main') === newMain, '镜像 main 未跟到强推后的新提交');
    const mirrorRefs = refsMap(mirror);
    assert(!('refs/heads/feature/mirror' in mirrorRefs), '镜像应 prune 掉源仓库已删除的分支');

    // Deleting a tag on the source must be pruned from the mirror as well.
    git(['tag', '-d', 'v2.0.0'], pair.seed);
    git(['push', '-q', 'origin', ':refs/tags/v2.0.0'], pair.seed);
    const fourth = await runItem(item.id);
    assert(fourth.status === 'success', `删除源标签后备份应成功: ${fourth.error ?? ''}`);
    assertSameRefsForScenario(pair.sourceBare, mirror, '删除源标签后的镜像');
    assert(!('refs/tags/v2.0.0' in refsMap(mirror)), '镜像应 prune 掉源仓库已删除的标签');

    await deleteItem(item.id);
  });

  await test('冲突恢复：人工解决后运行 success、失败计数归零并收到恢复邮件', async () => {
    const pair = createRepoPair('conflict-recovery');
    const item = await createItem({
      name: 'e2e-conflict-recovery',
      sourceUrl: pair.sourceBare,
      targetUrl: pair.targetBare,
    });

    const first = await runItem(item.id);
    assert(first.status === 'success', `首次同步应成功: ${first.error ?? ''}`);

    // Diverge on the same line: target edits it first, then the source edits it.
    const targetWork = cloneRepo(pair.targetBare, path.join(pair.dir, 'target-work'));
    commitFile(targetWork, 'shared.txt', 'target edit\nline2\nline3\n', 'target edits shared line');
    git(['push', '-q', 'origin', 'main'], targetWork);
    commitFile(pair.seed, 'shared.txt', 'source edit\nline2\nline3\n', 'source edits shared line');
    git(['push', '-q', 'origin', 'main'], pair.seed);

    const conflictRun = await runItem(item.id);
    assert(
      conflictRun.status === 'conflict',
      `期望 conflict，实际 ${conflictRun.status}: ${conflictRun.error ?? ''}`,
    );
    const alert = await waitForEmail(
      (email) => email.subject.includes('合并冲突') && email.text.includes(item.name),
    );
    assert(alert.to.includes(ALERT_TO), `冲突告警收件人异常: ${alert.to}`);
    const afterConflict = await getItem(item.id);
    assert(afterConflict.consecutiveFailures === 1, `冲突后连续失败计数应为 1，实际 ${afterConflict.consecutiveFailures}`);

    // Human resolution: merge the target branch into the source, resolve, push.
    git(['fetch', '-q', pair.targetBare, 'main'], pair.seed);
    const merge = tryGit(['merge', '--no-ff', '-m', 'resolve: merge target branch', 'FETCH_HEAD'], pair.seed);
    assert(!merge.ok, '预期人工合并会冲突（否则场景未制造出冲突状态）');
    writeFile(path.join(pair.seed, 'shared.txt'), 'resolved: source + target\nline2\nline3\n');
    git(['add', 'shared.txt'], pair.seed);
    git(['commit', '-m', 'resolve: merge target branch'], pair.seed);
    git(['push', '-q', 'origin', 'main'], pair.seed);

    const recovery = await runItem(item.id);
    assert(recovery.status === 'success', `人工解决后再次运行应成功，实际 ${recovery.status}: ${recovery.error ?? ''}`);
    const mainAction = recovery.detail?.branches?.find((branch: any) => branch.branch === 'main')?.action;
    assert(mainAction === 'fast_forward', `解决冲突后 main 应为快进，实际 ${mainAction}`);
    const afterRecovery = await getItem(item.id);
    assert(afterRecovery.consecutiveFailures === 0, `恢复后连续失败计数应归零，实际 ${afterRecovery.consecutiveFailures}`);
    assert(afterRecovery.lastStatus === 'success', `恢复后 lastStatus 应为 success，实际 ${afterRecovery.lastStatus}`);
    const recoveryMail = await waitForEmail(
      (email) => email.subject.includes('已恢复') && email.text.includes(item.name),
    );
    assert(/已恢复/.test(recoveryMail.text), '恢复邮件正文应包含「已恢复」');

    // A following normal run must be silent.
    const emailCountBefore = emailsCount();
    const steady = await runItem(item.id);
    assert(steady.status === 'success', `恢复后正常运行应成功: ${steady.error ?? ''}`);
    assert(/无变更/.test(steady.summary), `稳定运行摘要应提示无变更: ${steady.summary}`);
    await sleep(800);
    assert(
      emailsCount() === emailCountBefore,
      `恢复后的正常运行不应再发告警邮件（新增 ${emailsCount() - emailCountBefore} 封）`,
    );

    await deleteItem(item.id);
  });

  await test('分支过滤：branches=dev 仅同步 dev，改为 * 后同步全部分支', async () => {
    const pair = createRepoPair('branch-filter');
    const item = await createItem({
      name: 'e2e-branch-filter',
      sourceUrl: pair.sourceBare,
      targetUrl: pair.targetBare,
      branches: 'dev',
    });

    const run = await runItem(item.id);
    assert(run.status === 'success', `仅 dev 同步应成功: ${run.error ?? ''}`);
    const targetBranches = listBranches(pair.targetBare);
    assert(targetBranches.join(',') === 'dev', `目标应只有 dev 分支，实际 [${targetBranches.join(', ')}]`);
    assert(!targetBranches.includes('main'), 'branches=dev 时不应出现 main 分支');
    const actions = (run.detail?.branches ?? []).map((branch: any) => branch.branch);
    assert(actions.length === 1 && actions[0] === 'dev', `detail.branches 应只有 dev，实际 [${actions.join(', ')}]`);
    assert(listBranches(pair.sourceBare).length >= 3, '源仓库应至少有 3 个分支');

    // Switching the filter to `*` must pick up the remaining branches.
    await updateItem(item.id, { branches: '*' });
    const run2 = await runItem(item.id);
    assert(run2.status === 'success', `切换为全部分支后同步应成功: ${run2.error ?? ''}`);
    const sourceBranches = listBranches(pair.sourceBare);
    const allTarget = listBranches(pair.targetBare);
    assert(
      allTarget.join(',') === sourceBranches.join(','),
      `branches=* 后目标分支应与源一致：源 [${sourceBranches.join(', ')}] 目标 [${allTarget.join(', ')}]`,
    );
    assert(allTarget.includes('main'), 'branches=* 时应同步 main 分支');

    // Glob patterns must select only matching branches.
    git(['checkout', '-q', '-b', 'release/2.0'], pair.seed);
    commitFile(pair.seed, 'release2.txt', 'release 2\n', 'release: 2.0');
    git(['push', '-q', 'origin', 'release/2.0'], pair.seed);
    git(['checkout', '-q', 'main'], pair.seed);
    await updateItem(item.id, { branches: 'release/*' });
    const run3 = await runItem(item.id);
    assert(run3.status === 'success', `release/* 过滤运行应成功: ${run3.error ?? ''}`);
    const selected = (run3.detail?.branches ?? []).map((branch: any) => branch.branch).sort();
    assert(
      selected.join(',') === 'release/1.0,release/2.0',
      `release/* 应只匹配 release 分支，实际 [${selected.join(', ')}]`,
    );
    const releaseAction = run3.detail?.branches?.find((branch: any) => branch.branch === 'release/2.0')?.action;
    assert(releaseAction === 'created', `release/2.0 应为 created，实际 ${releaseAction}`);
    assert(
      revParse(pair.targetBare, 'refs/heads/release/2.0') === revParse(pair.sourceBare, 'refs/heads/release/2.0'),
      '通配符匹配到的新分支应同步',
    );

    await deleteItem(item.id);
  });

  await test('标签增量：注释标签同步且对象一致，目标同名不同 SHA 标签被跳过', async () => {
    const pair = createRepoPair('tags');
    const item = await createItem({
      name: 'e2e-tags',
      sourceUrl: pair.sourceBare,
      targetUrl: pair.targetBare,
    });

    const first = await runItem(item.id);
    assert(first.status === 'success', `首次同步应成功: ${first.error ?? ''}`);

    // New annotated tag on the source.
    git(['tag', '-a', 'v2.0.0', '-m', 'release 2'], pair.seed);
    git(['push', '-q', 'origin', 'v2.0.0'], pair.seed);
    const run2 = await runItem(item.id);
    assert(run2.status === 'success', `新增标签后同步应成功: ${run2.error ?? ''}`);
    const sourceTag = revParse(pair.sourceBare, 'refs/tags/v2.0.0');
    const targetTag = revParse(pair.targetBare, 'refs/tags/v2.0.0');
    assert(sourceTag === targetTag, `目标标签对象应与源一致：${sourceTag} != ${targetTag}`);
    assert(git(['cat-file', '-t', targetTag], pair.targetBare) === 'tag', '目标应为注释标签对象');

    // Same tag name, different object on the target: must be skipped, not forced.
    git(['tag', '-a', 'dup-tag', '-m', 'dup tag'], pair.seed);
    git(['push', '-q', 'origin', 'dup-tag'], pair.seed);
    const sourceDup = revParse(pair.sourceBare, 'refs/tags/dup-tag');
    const targetWork = cloneRepo(pair.targetBare, path.join(pair.dir, 'tag-work'));
    git(['tag', 'dup-tag', revParse(pair.targetBare, 'refs/heads/dev')], targetWork);
    git(['push', '-q', 'origin', 'refs/tags/dup-tag:refs/tags/dup-tag'], targetWork);
    const targetDupBefore = revParse(pair.targetBare, 'refs/tags/dup-tag');
    assert(targetDupBefore !== sourceDup, '测试前提：目标 dup-tag 应与源不同');

    const run3 = await runItem(item.id);
    assert(run3.status === 'success', `同名标签冲突时运行应仍成功，实际 ${run3.status}: ${run3.error ?? ''}`);
    const detailRes = await api('GET', `/api/runs/${run3.id}`);
    const runLog: string = detailRes.data.run.log ?? '';
    assert(runLog.includes('dup-tag'), '运行日志应提到 dup-tag');
    assert(/跳过/.test(runLog), `运行日志应包含跳过信息:\n${runLog.slice(-1000)}`);
    assert(/同名但内容不同/.test(runLog), '运行日志应说明同名标签内容不同');
    assert(
      revParse(pair.targetBare, 'refs/tags/dup-tag') === targetDupBefore,
      '目标已有同名标签不应被强制覆盖',
    );
    assert(
      revParse(pair.targetBare, 'refs/tags/v1.0.0') === revParse(pair.sourceBare, 'refs/tags/v1.0.0'),
      '其它标签应保持同步',
    );

    await deleteItem(item.id);
  });

  await test('幂等：连续两次无变更运行不产生新提交且 refs 不变', async () => {
    const pair = createRepoPair('idempotent');
    const item = await createItem({
      name: 'e2e-idempotent',
      sourceUrl: pair.sourceBare,
      targetUrl: pair.targetBare,
    });

    const first = await runItem(item.id);
    assert(first.status === 'success', `首次同步应成功: ${first.error ?? ''}`);
    const refsBefore = refsLines(pair.targetBare);
    const commitsBefore = commitCount(pair.targetBare);

    const run2 = await runItem(item.id);
    assert(run2.status === 'success', `第一次无变更运行应成功: ${run2.error ?? ''}`);
    assert(run2.detail?.sourceChanged === false, '第一次无变更运行 sourceChanged 应为 false');
    assert(/无变更/.test(run2.summary), `第一次无变更运行摘要应提示无变更: ${run2.summary}`);

    const run3 = await runItem(item.id);
    assert(run3.status === 'success', `第二次无变更运行应成功: ${run3.error ?? ''}`);
    assert(/无变更/.test(run3.summary), `第二次无变更运行摘要应提示无变更: ${run3.summary}`);

    assert(
      refsLines(pair.targetBare).join('\n') === refsBefore.join('\n'),
      '两次无变更运行后目标 refs 不应变化',
    );
    assert(commitCount(pair.targetBare) === commitsBefore, '两次无变更运行后目标提交数不应变化');

    await deleteItem(item.id);
  });

  await test('备份模式：源地址变更后镜像切换新源并 prune 旧源独有 refs', async () => {
    const sourceA = createRepoPair('backup-switch-a');
    const sourceB = createRepoPair('backup-switch-b');

    // Give each source a branch that only exists there.
    git(['checkout', '-q', '-b', 'a-only'], sourceA.seed);
    commitFile(sourceA.seed, 'a-only.txt', 'only A\n', 'A: unique branch');
    git(['push', '-q', 'origin', 'a-only'], sourceA.seed);
    git(['checkout', '-q', 'main'], sourceA.seed);
    git(['checkout', '-q', '-b', 'b-only'], sourceB.seed);
    commitFile(sourceB.seed, 'b-only.txt', 'only B\n', 'B: unique branch');
    git(['push', '-q', 'origin', 'b-only'], sourceB.seed);
    git(['checkout', '-q', 'main'], sourceB.seed);

    const item = await createItem({
      name: 'e2e-backup-switch',
      sourceUrl: sourceA.sourceBare,
      targetUrl: null,
    });
    const mirror = path.join(DATA_DIR, 'repos', String(item.id), 'mirror.git');
    const first = await runItem(item.id);
    assert(first.status === 'success', `首次备份应成功: ${first.error ?? ''}`);
    assertSameRefsForScenario(sourceA.sourceBare, mirror, '首次镜像');

    await updateItem(item.id, { sourceUrl: sourceB.sourceBare });
    const second = await runItem(item.id);
    assert(second.status === 'success', `切换源后备份应成功，实际 ${second.status}: ${second.error ?? ''}`);
    assert(second.detail?.mode === 'backup', 'detail.mode 应为 backup');
    assertSameRefsForScenario(sourceB.sourceBare, mirror, '切换源后的镜像');
    const mirrorRefs = refsMap(mirror);
    assert(!('refs/heads/a-only' in mirrorRefs), '旧源独有分支应被 prune');
    assert('refs/heads/b-only' in mirrorRefs, '新源独有分支应同步到镜像');

    await deleteItem(item.id);
  });

  await test('冲突隔离：一个分支冲突时其它分支仍正常同步', async () => {
    const pair = createRepoPair('partial-conflict');
    const item = await createItem({
      name: 'e2e-partial-conflict',
      sourceUrl: pair.sourceBare,
      targetUrl: pair.targetBare,
    });

    const first = await runItem(item.id);
    assert(first.status === 'success', `首次同步应成功: ${first.error ?? ''}`);

    // main diverges on the same line...
    const targetWork = cloneRepo(pair.targetBare, path.join(pair.dir, 'target-work'));
    commitFile(targetWork, 'shared.txt', 'target edit\nline2\nline3\n', 'target edits shared line');
    git(['push', '-q', 'origin', 'main'], targetWork);
    commitFile(pair.seed, 'shared.txt', 'source edit\nline2\nline3\n', 'source edits shared line');
    const targetMainBefore = revParse(pair.targetBare, 'refs/heads/main');
    // ...while a brand-new branch has no conflict at all.
    git(['checkout', '-q', '-b', 'hotfix'], pair.seed);
    commitFile(pair.seed, 'hotfix.txt', 'hotfix\n', 'hotfix: add file');
    git(['push', '-q', 'origin', 'hotfix'], pair.seed);
    git(['checkout', '-q', 'main'], pair.seed);
    git(['push', '-q', 'origin', 'main'], pair.seed);

    const run = await runItem(item.id);
    assert(run.status === 'conflict', `期望 conflict，实际 ${run.status}: ${run.error ?? ''}`);
    const mainAction = run.detail?.branches?.find((branch: any) => branch.branch === 'main')?.action;
    assert(mainAction === 'conflict', `main 动作应为 conflict，实际 ${mainAction}`);
    const hotfixAction = run.detail?.branches?.find((branch: any) => branch.branch === 'hotfix')?.action;
    assert(hotfixAction === 'created', `hotfix 动作应为 created，实际 ${hotfixAction}`);
    assert(
      revParse(pair.targetBare, 'refs/heads/hotfix') === revParse(pair.sourceBare, 'refs/heads/hotfix'),
      '冲突分支不应阻止其它分支同步',
    );
    assert(
      revParse(pair.targetBare, 'refs/heads/main') === targetMainBefore,
      '冲突分支本身不应被推送',
    );

    await deleteItem(item.id);
  });
}

/* ------------------------------------------------------------------ */
/* Local helpers                                                       */
/* ------------------------------------------------------------------ */

function assertSameRefsForScenario(expectedRepo: string, actualRepo: string, label: string): void {
  const expected = refsLines(expectedRepo);
  const actual = refsLines(actualRepo);
  const actualSet = new Set(actual);
  const expectedSet = new Set(expected);
  const missing = expected.filter((line) => !actualSet.has(line));
  const extra = actual.filter((line) => !expectedSet.has(line));
  assert(
    missing.length === 0 && extra.length === 0,
    `${label}：refs 不一致\n  缺少: ${missing.join(' | ') || '无'}\n  多余: ${extra.join(' | ') || '无'}`,
  );
}

function emailsCount(): number {
  return emails.length;
}
