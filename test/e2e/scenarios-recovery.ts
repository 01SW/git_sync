/**
 * Extra E2E scenarios around process lifecycle and the execution queue:
 *  1. Restart recovery — SIGKILL the server while one run is in flight and two
 *     runs are queued, restart on the same DATA_DIR and assert that orphaned
 *     `running` rows / item states are marked failed and that due items are
 *     executed again by the scheduler catch-up.
 *  2. Concurrency cap — `maxConcurrentRuns=1` with three different items must
 *     queue (no 409) and execute strictly one after another.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  ROOT,
  api,
  assert,
  createItem,
  createRepoPair,
  commitFile,
  deleteItem,
  ensureLogin,
  getItem,
  getSettings,
  git,
  installPreReceiveHook,
  killPrimaryServer,
  primaryServer,
  removePreReceiveHook,
  revParse,
  runItem,
  sleep,
  startPrimaryServer,
  test,
  updateSettings,
  waitFor,
} from './lib.js';

export async function runRecoveryScenarios(): Promise<void> {
  await test('重启恢复：SIGKILL 中断运行后孤儿记录标记失败，过期项自动补跑', async () => {
    const pairA = createRepoPair('restart-a');
    const pairB = createRepoPair('restart-b');
    const pairC = createRepoPair('restart-c');

    // A has a recent successful run and a long interval, so it is NOT due after
    // the restart: its interrupted state can be inspected deterministically.
    const itemA = await createItem({
      name: 'e2e-restart-a',
      sourceUrl: pairA.sourceBare,
      targetUrl: pairA.targetBare,
      intervalSeconds: 3600,
    });
    const aFirst = await runItem(itemA.id);
    assert(aFirst.status === 'success', `A 首次同步应成功: ${aFirst.error ?? ''}`);
    // A new source commit guarantees the next run must push (and therefore hit
    // the slow pre-receive hook below).
    commitFile(pairA.seed, 'restart-new.txt', 'new source commit\n', 'restart: new source commit');
    git(['push', '-q', 'origin', 'main'], pairA.seed);

    // B and C never ran yet: they are due at boot and must be picked up by the
    // scheduler catch-up after the restart.
    const itemB = await createItem({
      name: 'e2e-restart-b',
      sourceUrl: pairB.sourceBare,
      targetUrl: pairB.targetBare,
      intervalSeconds: 3600,
    });
    const itemC = await createItem({
      name: 'e2e-restart-c',
      sourceUrl: pairC.sourceBare,
      targetUrl: pairC.targetBare,
      intervalSeconds: 3600,
    });

    await updateSettings({ maxConcurrentRuns: 1 });

    // Make A's push block in a pre-receive hook so we have a wide, controlled
    // window in which the server can be SIGKILLed.
    const marker = path.join(ROOT, 'restart-hook-started');
    installPreReceiveHook(pairA.targetBare, { sleepSeconds: 60, markerFile: marker });

    const runIds: number[] = [];
    for (const item of [itemA, itemB, itemC]) {
      const res = await api('POST', `/api/items/${item.id}/run`);
      assert(
        res.status === 202,
        `触发 ${item.name} 应入队，实际 ${res.status} ${JSON.stringify(res.data)}`,
      );
      runIds.push(Number(res.data.runId));
    }

    // Wait until A actually reached the hook and B/C are waiting in the queue.
    await waitFor(
      async () => {
        if (!fs.existsSync(marker)) return false;
        const settings = await getSettings();
        return settings.runningCount === 1 && settings.queueSize >= 2;
      },
      20_000,
      '运行未进入受控阻塞点（hook 未触发或队列深度不足）',
    );

    for (const runId of runIds) {
      const res = await api('GET', `/api/runs/${runId}`);
      assert(
        res.data?.run?.status === 'running',
        `SIGKILL 前运行 #${runId} 应为 running，实际 ${res.data?.run?.status}`,
      );
    }
    const beforeKillItems = await Promise.all(runIds.map(async (id) => (await api('GET', `/api/runs/${id}`)).data.run));
    assert(beforeKillItems.length === 3, 'SIGKILL 前应有 3 条运行记录');

    await killPrimaryServer('SIGKILL');
    // The hook is removed before restarting so the catch-up run can succeed.
    removePreReceiveHook(pairA.targetBare);
    fs.rmSync(marker, { force: true });

    await startPrimaryServer();
    await ensureLogin();

    const bootOutput = primaryServer().output();
    assert(/服务重启/.test(bootOutput), `启动日志应包含重启恢复信息:\n${bootOutput}`);

    // Every run that existed before the crash is no longer running; interrupted
    // ones are failed with the restart marker.
    const afterRestart = await api('GET', '/api/runs?limit=200');
    assert(afterRestart.status === 200, '重启后读取运行列表失败');
    const orphanRunning = afterRestart.data.runs.filter(
      (run: any) => runIds.includes(run.id) && run.status === 'running',
    );
    assert(orphanRunning.length === 0, `重启后不应存在 running 孤儿记录，实际 ${JSON.stringify(orphanRunning)}`);
    for (const runId of runIds) {
      const res = await api('GET', `/api/runs/${runId}`);
      const run = res.data.run;
      assert(run.status === 'failed', `重启后运行 #${runId} 应为 failed，实际 ${run.status}`);
      const text = `${run.summary ?? ''} ${run.error ?? ''}`;
      assert(/服务重启/.test(text), `运行 #${runId} 的错误/摘要应包含「服务重启」，实际: ${text}`);
    }

    // A is not due (recent run + long interval): it stays failed, never running.
    const aAfter = await getItem(itemA.id);
    assert(aAfter.lastStatus !== 'running', `A 的 lastStatus 不应为 running，实际 ${aAfter.lastStatus}`);
    assert(aAfter.lastStatus === 'failed', `A 中断后 lastStatus 应为 failed，实际 ${aAfter.lastStatus}`);
    assert(/服务重启/.test(aAfter.lastMessage ?? ''), `A 的 lastMessage 应说明服务重启: ${aAfter.lastMessage}`);

    // A's work clone was interrupted mid-push by the SIGKILL; it must still be
    // reusable. Trigger a new run after adding another source commit.
    commitFile(pairA.seed, 'restart-after.txt', 'after restart\n', 'restart: commit after crash');
    git(['push', '-q', 'origin', 'main'], pairA.seed);
    const aRecovered = await runItem(itemA.id);
    assert(
      aRecovered.status === 'success',
      `崩溃后同一工作克隆应可继续同步，实际 ${aRecovered.status}: ${aRecovered.error ?? ''}`,
    );
    assert(
      revParse(pairA.targetBare, 'refs/heads/main') === revParse(pairA.sourceBare, 'refs/heads/main'),
      '崩溃后补跑应把新提交推送到目标仓库',
    );
    assert((await getItem(itemA.id)).lastStatus === 'success', '崩溃后补跑成功后 A 的 lastStatus 应为 success');

    // B and C are due: the scheduler catch-up must run and succeed them.
    for (const item of [itemB, itemC]) {
      await waitFor(
        async () => (await getItem(item.id)).lastStatus === 'success',
        30_000,
        `${item.name} 在重启后未被自动补跑成功`,
        300,
      );
      const runsRes = await api('GET', `/api/runs?itemId=${item.id}&limit=10`);
      assert(
        runsRes.data.runs.some((run: any) => run.trigger === 'schedule' && run.status === 'success'),
        `${item.name} 应有调度补跑成功记录`,
      );
    }

    await updateSettings({ maxConcurrentRuns: 2 });
    for (const item of [itemA, itemB, itemC]) await deleteItem(item.id);
  });

  await test('并发执行上限：maxConcurrentRuns=1 时多个同步项排队且串行执行', async () => {
    const pairs = [createRepoPair('concurrency-1'), createRepoPair('concurrency-2'), createRepoPair('concurrency-3')];
    const items: any[] = [];
    for (const [index, pair] of pairs.entries()) {
      items.push(
        await createItem({
          name: `e2e-concurrent-${index + 1}`,
          sourceUrl: pair.sourceBare,
          targetUrl: pair.targetBare,
        }),
      );
    }

    // Slow down every push so the execution windows are measurable.
    for (const pair of pairs) installPreReceiveHook(pair.targetBare, { sleepSeconds: 0.6 });
    await updateSettings({ maxConcurrentRuns: 1 });

    // Trigger all three almost simultaneously; different items may queue, so
    // every call must be accepted with 202 (never a 409).
    const responses = await Promise.all(items.map((item) => api('POST', `/api/items/${item.id}/run`)));
    for (const [index, res] of responses.entries()) {
      assert(
        res.status === 202,
        `不同同步项并发触发应入队（item ${index + 1}），实际 ${res.status} ${JSON.stringify(res.data)}`,
      );
    }
    const runIds = responses.map((res) => Number(res.data.runId));

    let maxRunning = 0;
    let sawQueue = false;
    let finished: any[] = [];
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const settings = await getSettings();
      maxRunning = Math.max(maxRunning, settings.runningCount);
      if (settings.queueSize > 0) sawQueue = true;
      const runs = await Promise.all(runIds.map(async (id) => (await api('GET', `/api/runs/${id}`)).data.run));
      if (runs.every((run: any) => run.status !== 'running')) {
        finished = runs;
        break;
      }
      await sleep(80);
    }

    assert(finished.length === 3, '三个并发触发的运行未在 60 秒内全部结束');
    for (const run of finished) {
      assert(run.status === 'success', `运行 #${run.id} 应成功，实际 ${run.status}: ${run.error ?? ''}`);
    }
    assert(maxRunning <= 1, `maxConcurrentRuns=1 时观测到 ${maxRunning} 个并发运行`);
    assert(sawQueue, '应观测到排队（queueSize > 0）');

    // The persisted `startedAt` is the enqueue timestamp, so it overlaps for
    // queued runs; the actual execution window is finishedAt - durationMs.
    const windows = finished
      .map((run) => ({
        id: run.id,
        start: Date.parse(run.finishedAt) - Number(run.durationMs ?? 0),
        end: Date.parse(run.finishedAt),
      }))
      .sort((a, b) => a.start - b.start);
    for (let i = 1; i < windows.length; i += 1) {
      const previous = windows[i - 1]!;
      const current = windows[i]!;
      assert(
        current.start >= previous.end - 50,
        `运行 #${current.id} 的执行窗口与前一个重叠（previous end=${previous.end}, current start=${current.start}）`,
      );
    }

    await updateSettings({ maxConcurrentRuns: 2 });
    for (let index = 0; index < items.length; index += 1) {
      removePreReceiveHook(pairs[index]!.targetBare);
      await deleteItem(items[index]!.id);
    }
  });
}
