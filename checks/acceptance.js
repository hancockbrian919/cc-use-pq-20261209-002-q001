import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildRelease, openRelease } from '../release/bundles.js';
import { Ledger } from '../workbench/ledger.js';
import { Studio } from '../workbench/service.js';
import { close, createWorkbench, listen } from '../workbench/http.js';
import { inspectJourney, inspectHoldJourney, launchBrowser, verifyParity, verifyHoldParity } from './browser.js';

function get(origin, path) {
  return fetch(origin + path);
}

function post(origin, path, payload) {
  return fetch(origin + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

async function testPublication(origin, ledgerPath) {
  const path = '/api/profiles/studio';
  const initial = await get(origin, path).then(reply => reply.json());
  const oldProfile = initial.version.snapshot;
  const draft = structuredClone(oldProfile);
  draft.bindings.find(binding => binding.id === 'heading').sequence[1] = 'KeyY';
  const wrong = structuredClone(draft);
  wrong.bindings.find(binding => binding.id === 'open').sequence = ['Control+KeyS'];
  const blocking = await post(origin, path + '/publish', { base: 1, draft: wrong, note: '尝试重复组合' });
  assert.equal(blocking.status, 422);
  const next = await post(origin, path + '/publish', { base: 1, draft, note: '改用新的标题快捷键' });
  assert.equal(next.status, 201);
  assert.equal((await next.json()).version.number, 2);
  const stale = await post(origin, path + '/publish', { base: 1, draft, note: '从旧基线再次提交' });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, 'head-moved');

  const events = [{ time: 0, type: 'key', stroke: 'Control+KeyK' }, { time: 100, type: 'key', stroke: 'KeyY' }];
  const before = await post(origin, path + '/trial', { version: 1, scope: 'write', events }).then(reply => reply.json());
  const after = await post(origin, path + '/trial', { version: 2, scope: 'write', events }).then(reply => reply.json());
  assert.deepEqual(before.outcomes.map(outcome => outcome.type), ['action', 'unmatched']);
  assert.equal(before.outcomes[0].action, 'find-note');
  assert.equal(after.outcomes[0].action, 'insert-title');
  const archived = await get(origin, path + '/export?version=1').then(reply => reply.json());
  assert.deepEqual(archived.bindings, oldProfile.bindings);
  const restarted = await Ledger.open(ledgerPath);
  assert.deepEqual(restarted.get('studio').version.snapshot, draft);
  assert.equal(restarted.get('portable').version.number, 1);
  return { rejectedCollision: blocking.status, rejectedStale: stale.status, before: before.outcomes, after: after.outcomes };
}

function summarize(run) {
  const stages = ['initial', 'editor', 'trial'];
  return Object.fromEntries(stages.map(stage => [stage, {
    transfer: run[stage].jsBytes,
    scripts: run[stage].scripts,
    readyMs: Math.round(run[stage].mark),
    scriptMs: run[stage].scriptMs,
    layoutMs: run[stage].layoutMs,
    taskMs: run[stage].taskMs,
    layout: run[stage].layout,
  }]));
}

async function trialPost(origin, payload) {
  return post(origin, '/api/profiles/studio/trial', payload).then(reply => reply.json());
}

async function testHoldPublication(origin) {
  const path = '/api/profiles/studio';
  const headRecord = await get(origin, path).then(reply => reply.json());
  const base = headRecord.version.number;
  const draft = structuredClone(headRecord.version.snapshot);
  draft.holdThreshold = 300;
  draft.bindings.push(
    { id: 'hold-preview', action: 'page-preview', scope: 'write', sequence: ['Control+KeyK'], trigger: 'hold' },
    { id: 't-continue', action: 'insert-title', scope: 'write', sequence: ['KeyT'] },
  );
  const publishedReply = await post(origin, path + '/publish', {
    base, draft, note: '新增按住 K 预览版面，保留轻点查询与标题组合',
  });
  if (publishedReply.status !== 201) throw new Error('按住配置发布失败: ' + await publishedReply.text());
  const version = (await publishedReply.json()).version.number;
  assert.equal(version, base + 1);

  // 发布前的共存校验：重复按住是阻塞，轻点/按住同组合是带说明的警告。
  const conflictDraft = structuredClone(draft);
  conflictDraft.bindings.push({
    id: 'hold-dup', action: 'toggle-grid', scope: 'write',
    sequence: ['Control+KeyK'], trigger: 'hold',
  });
  const previewReply = await post(origin, path + '/preview', { base: version, draft: conflictDraft });
  const preview = await previewReply.json();
  assert.equal(previewReply.status, 200);
  assert.ok(preview.blockers.some(issue => issue.code === 'hold-collision' &&
    issue.rows.includes('hold-preview') && issue.rows.includes('hold-dup')), JSON.stringify(preview.blockers));
  assert.ok(preview.warnings.some(issue => issue.code === 'tap-hold' && issue.rows.includes('notes') &&
    issue.message.includes('300')), JSON.stringify(preview.warnings));

  // 同一个按放样本分别在 v1 旧快照与新发布上重放。
  const sharedSample = [
    { time: 0, type: 'down', stroke: 'Control+KeyK' },
    { time: 100, type: 'down', stroke: 'Control+KeyK', repeat: true },
    { time: 200, type: 'down', stroke: 'Control+KeyK', repeat: true },
    { time: 420, type: 'up', stroke: 'Control+KeyK' },
    { time: 700, type: 'wait' },
  ];
  const oldRun = await trialPost(origin, { version: 1, scope: 'write', events: sharedSample });
  const newRun = await trialPost(origin, { version, scope: 'write', events: sharedSample });
  assert.deepEqual(
    oldRun.outcomes.filter(o => o.type === 'action').map(o => [o.binding, o.action, o.time]),
    [['notes', 'find-note', 550]],
  );
  assert.deepEqual(
    newRun.outcomes.filter(o => o.type === 'action').map(o => [o.binding, o.action, o.time, o.reason]),
    [['hold-preview', 'page-preview', 300, 'hold-threshold']],
  );
  assert.equal(newRun.presses[0].repeats, 2);

  // 阈值前（299 < 300）仍是原轻点查询。
  const before = await trialPost(origin, {
    version, scope: 'write',
    events: [
      { time: 0, type: 'down', stroke: 'Control+KeyK' },
      { time: 299, type: 'up', stroke: 'Control+KeyK' },
      { time: 600, type: 'wait' },
    ],
  });
  assert.deepEqual(before.outcomes.filter(o => o.type === 'action').map(o => [o.binding, o.time]), [['notes', 550]]);

  // 阈值相遇（300 整）按按住成立。
  const atThreshold = await trialPost(origin, {
    version, scope: 'write',
    events: [
      { time: 0, type: 'down', stroke: 'Control+KeyK' },
      { time: 300, type: 'wait' },
      { time: 360, type: 'up', stroke: 'Control+KeyK' },
    ],
  });
  assert.deepEqual(
    atThreshold.outcomes.filter(o => o.type === 'action').map(o => [o.binding, o.time, o.reason]),
    [['hold-preview', 300, 'hold-threshold']],
  );

  // 按住成立后继续键不能完成标题序列，但执行自己的独立绑定。
  const continuation = await trialPost(origin, {
    version, scope: 'write',
    events: [
      { time: 0, type: 'down', stroke: 'Control+KeyK' },
      { time: 320, type: 'wait' },
      { time: 400, type: 'down', stroke: 'KeyT' },
      { time: 430, type: 'up', stroke: 'KeyT' },
      { time: 470, type: 'up', stroke: 'Control+KeyK' },
    ],
  });
  assert.deepEqual(
    continuation.outcomes.filter(o => o.type === 'action').map(o => o.binding),
    ['hold-preview', 't-continue'],
  );

  // 旧版导出仍按原意义：v1 没有 trigger 字段，绑定数量不变。
  const archived = await get(origin, path + '/export?version=1').then(reply => reply.json());
  assert.equal(archived.schema, 1);
  assert.equal(archived.version, 1);
  assert.equal(archived.bindings.length, 11);
  assert.ok(!archived.bindings.some(binding => binding.trigger === 'hold'));
  assert.equal(archived.bindings.find(binding => binding.id === 'heading').sequence[1], 'KeyT');

  return {
    version,
    sharedSampleOnV1: oldRun.outcomes.filter(o => o.type === 'action').map(o => o.binding),
    sharedSampleOnV3: newRun.outcomes.filter(o => o.type === 'action').map(o => [o.binding, o.time]),
    beforeThreshold: before.outcomes.filter(o => o.type === 'action').map(o => o.binding),
    atThreshold: atThreshold.outcomes.filter(o => o.type === 'action').map(o => o.binding),
    continuation: continuation.outcomes.filter(o => o.type === 'action').map(o => o.binding),
    conflictCode: preview.blockers[0]?.code,
  };
}

export async function verify() {
  const directory = await mkdtemp(join(tmpdir(), 'keyboard-studio-'));
  let server;
  let browser;
  try {
    const buildPath = join(directory, 'release');
    const ledgerPath = join(directory, 'ledger.json');
    await buildRelease(buildPath);
    const ledger = await Ledger.open(ledgerPath);
    const release = await openRelease(buildPath);
    server = await createWorkbench(new Studio(ledger), release);
    const origin = await listen(server, 0);
    browser = await launchBrowser();
    const full = await inspectJourney(browser, origin, 'full');
    const split = await inspectJourney(browser, origin, 'split');
    verifyParity(full, split);
    const publication = await testPublication(origin, ledgerPath);
    const holdApi = await testHoldPublication(origin);
    const holdFull = await inspectHoldJourney(browser, origin, 'full', holdApi.version);
    const holdSplit = await inspectHoldJourney(browser, origin, 'split', holdApi.version);
    verifyHoldParity(holdFull, holdSplit);
    console.log(JSON.stringify({
      chromium: browser.version(),
      sizeLimitKiB: 12,
      splitInitialTransferBytes: split.initial.jsBytes,
      full: summarize(full),
      split: summarize(split),
      publication,
      holdApi,
      holdBuilds: {
        full: { editor: holdFull.editor, crafted: holdFull.crafted, live: holdFull.live },
        split: { editor: holdSplit.editor, crafted: holdSplit.crafted, live: holdSplit.live },
      },
    }, null, 2));
  } finally {
    if (browser) await browser.close();
    if (server?.listening) await close(server);
    await rm(directory, { recursive: true, force: true });
  }
}
