import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectDraft, describeChanges, changesMatter } from '../mapping/bindings.js';
import { runTrial } from '../mapping/trial.js';
import { parseTrialText } from '../mapping/trial-text.js';
import { getCatalog } from '../mapping/devices.js';
import { initialProfiles } from '../workbench/fixtures.js';

const studio = () => structuredClone(initialProfiles[0].profile);
const row = (id, action, scope, ...sequence) => ({ id, action, scope, sequence });
const down = (time, stroke, extra) => ({ time, type: 'down', stroke, ...extra });
const up = (time, stroke) => ({ time, type: 'up', stroke });
const wait = time => ({ time, type: 'wait' });
const scopeEvent = (time, scope) => ({ time, type: 'scope', scope });
const run = (events, workspace = 'write', config = holdProfile()) => runTrial(config, { scope: workspace, events });

function holdProfile() {
  const profile = studio();
  profile.holdThreshold = 300;
  profile.bindings.push({
    id: 'hold-preview', action: 'page-preview', scope: 'write',
    sequence: ['Control+KeyK'], trigger: 'hold',
  });
  profile.bindings.push({ id: 't-own', action: 'insert-title', scope: 'write', sequence: ['KeyT'] });
  return inspectDraft(profile).profile;
}

const actions = report => report.outcomes.filter(outcome => outcome.type === 'action')
  .map(outcome => [outcome.binding, outcome.action, outcome.time, outcome.reason, outcome.trigger]);

test('目录暴露触发方式与按住阈值边界', () => {
  const catalog = getCatalog();
  assert.deepEqual(catalog.triggers.map(item => item.id), ['tap', 'hold']);
  assert.deepEqual(catalog.limits.holdThreshold, [100, 2000]);
});

test('旧快照结构在审查后保持原字段形状，轻点不写入 trigger', () => {
  const original = studio();
  const audit = inspectDraft(original);
  assert.deepEqual(audit.blockers, []);
  assert.deepEqual(audit.profile, original);
  assert.ok(!('holdThreshold' in audit.profile));
  assert.ok(audit.profile.bindings.every(binding => binding.trigger === undefined));
});

test('按住绑定被规范化为 trigger=hold，且接受多种别名写法', () => {
  const profile = studio();
  profile.bindings.push(row('hold-one', 'page-preview', 'write', 'Control+KeyK'));
  profile.bindings[profile.bindings.length - 1].trigger = 'hold';
  const audit = inspectDraft(profile);
  assert.deepEqual(audit.blockers, []);
  assert.equal(audit.profile.bindings.at(-1).trigger, 'hold');

  for (const alias of ['hold', 'long', '按住', '长按', 'HOLD']) {
    const candidate = studio();
    candidate.bindings.push({ id: 'hold-alias', action: 'page-preview', scope: 'write', sequence: ['KeyK'], trigger: alias });
    const result = inspectDraft(candidate);
    assert.equal(result.blockers.length, 0, alias);
    assert.equal(result.profile.bindings.at(-1).trigger, 'hold');
  }
  const bad = studio();
  bad.bindings.push({ id: 'hold-bad', action: 'page-preview', scope: 'write', sequence: ['KeyK'], trigger: 'press-and-hold' });
  assert.deepEqual(inspectDraft(bad).blockers.map(item => [item.code, item.rows]), [['trigger', ['hold-bad']]]);
});

test('按住绑定只能绑定单个组合，阈值越界与空值给出定位问题', () => {
  const multi = studio();
  multi.bindings.push({ id: 'hold-multi', action: 'page-preview', scope: 'write', sequence: ['Control+KeyK', 'KeyT'], trigger: 'hold' });
  assert.deepEqual(inspectDraft(multi).blockers.map(item => [item.code, item.rows]), [['hold-sequence', ['hold-multi']]]);

  const low = studio();
  low.holdThreshold = 99;
  assert.deepEqual(inspectDraft(low).blockers.map(item => item.code), ['hold-threshold']);
  const high = studio();
  high.holdThreshold = 2001;
  assert.deepEqual(inspectDraft(high).blockers.map(item => item.code), ['hold-threshold']);
  const emptied = studio();
  emptied.holdThreshold = null;
  assert.deepEqual(inspectDraft(emptied).blockers.map(item => item.code), ['hold-threshold']);
});

test('同组合的轻点与按住可以共存，并给出阈值仲裁说明', () => {
  const audit = inspectDraft(holdProfileInput());
  const warning = audit.warnings.find(item => item.code === 'tap-hold');
  assert.ok(warning);
  assert.deepEqual(warning.rows, ['notes', 'hold-preview']);
  assert.deepEqual(warning.scopes, ['write']);
  assert.match(warning.message, /300/);
  assert.match(warning.message, /物理按压/);
  // 按住首键同时是较长标题序列的前缀时，单独提示继续键规则。
  const prefixWarning = audit.warnings.find(item => item.code === 'hold-prefix');
  assert.deepEqual(prefixWarning.rows, ['hold-preview', 'heading']);
  assert.match(prefixWarning.message, /不能完成/);
});

function holdProfileInput() {
  const profile = studio();
  profile.holdThreshold = 300;
  profile.bindings.push({ id: 'hold-preview', action: 'page-preview', scope: 'write', sequence: ['Control+KeyK'], trigger: 'hold' });
  profile.bindings.push({ id: 't-own', action: 'insert-title', scope: 'write', sequence: ['KeyT'] });
  return profile;
}

test('两个按住绑定共用重叠场景是阻塞冲突，说明无法共存的原因', () => {
  const profile = holdProfileInput();
  profile.bindings.push({ id: 'hold-two', action: 'toggle-grid', scope: 'write', sequence: ['Control+KeyK'], trigger: 'hold' });
  const audit = inspectDraft(profile);
  const blocker = audit.blockers.find(item => item.code === 'hold-collision');
  assert.ok(blocker);
  assert.deepEqual(blocker.rows, ['hold-preview', 'hold-two']);
  assert.deepEqual(blocker.scopes, ['write']);
  assert.match(blocker.message, /无法共存/);
  assert.match(blocker.message, /一个按住动作/);
  assert.equal(audit.profile.bindings.length, profile.bindings.length);
});

test('更换触发方式属于实际草稿变化', () => {
  const before = studio();
  const edited = studio();
  edited.bindings.find(binding => binding.id === 'notes').trigger = 'hold';
  const audited = inspectDraft(edited);
  assert.deepEqual(audited.blockers, []);
  const changes = describeChanges(before, audited.profile);
  assert.deepEqual(changes.changed, [{ id: 'notes', fields: ['trigger'] }]);
  assert.equal(changesMatter(changes), true);
});

test('短按早于阈值释放后，仍可走完较长的标题组合', () => {
  const report = run([
    down(0, 'Control+KeyK'), up(120, 'Control+KeyK'),
    down(180, 'KeyT'), up(220, 'KeyT'),
  ]);
  assert.deepEqual(actions(report), [['heading', 'insert-title', 180, 'complete', 'tap']]);
  assert.equal(report.presses[0].verdict, 'tap');
  assert.equal(report.presses[0].duration, 120);
  assert.equal(report.pending, null);
});

test('阈值之前释放走原轻点：Ctrl+K 前缀按等待超时触发查询笔记', () => {
  const report = run([down(0, 'Control+KeyK'), up(299, 'Control+KeyK'), wait(600)]);
  assert.deepEqual(actions(report), [['notes', 'find-note', 550, 'timeout', 'tap']]);
  assert.equal(report.presses[0].verdict, 'tap');
});

test('恰好到达阈值（同一时刻先处理阈值）成立按住动作', () => {
  const report = run([down(0, 'Control+KeyK'), up(300, 'Control+KeyK')]);
  assert.deepEqual(actions(report), [['hold-preview', 'page-preview', 300, 'hold-threshold', 'hold']]);
  assert.equal(report.outcomes[0]?.type, 'discard');
  assert.equal(report.outcomes[0].reason, 'hold-superseded');
  assert.equal(report.presses[0].verdict, 'hold');
  assert.equal(report.presses[0].firedAt, 300);
});

test('按住超过窗口时，重复按下与重复 down 都不会第二次触发', () => {
  const report = run([
    down(0, 'Control+KeyK'),
    down(100, 'Control+KeyK', { repeat: true }),
    down(200, 'Control+KeyK', { repeat: true }),
    down(260, 'Control+KeyK'),
    up(420, 'Control+KeyK'),
    wait(700),
  ]);
  const actionOutcomes = actions(report);
  assert.deepEqual(actionOutcomes, [['hold-preview', 'page-preview', 300, 'hold-threshold', 'hold']]);
  assert.equal(report.presses[0].repeats, 3);
  assert.equal(report.presses[0].verdict, 'hold');
});

test('同一物理按压只产生一个最终动作：按住成立后不再触发轻点超时', () => {
  const report = run([down(0, 'Control+KeyK'), wait(900), up(950, 'Control+KeyK')]);
  const ids = report.outcomes.filter(o => o.type === 'action').map(o => o.binding);
  assert.deepEqual(ids, ['hold-preview']);
  assert.equal(report.outcomes.some(o => o.binding === 'notes'), false);
});

test('按住成立后到来的继续键不能完成标题序列，但能执行独立绑定', () => {
  const report = run([
    down(0, 'Control+KeyK'),
    wait(320),
    down(400, 'KeyT'),
    up(430, 'KeyT'),
    up(470, 'Control+KeyK'),
  ]);
  assert.deepEqual(actions(report), [
    ['hold-preview', 'page-preview', 300, 'hold-threshold', 'hold'],
    ['t-own', 'insert-title', 400, 'complete', 'tap'],
  ]);
  assert.equal(report.outcomes.some(o => o.binding === 'heading'), false);
});

test('场景切换取消未成立的按住仲裁，新场景按自己的绑定工作', () => {
  const report = run([
    down(0, 'Control+KeyK'),
    scopeEvent(100, 'layout'),
    down(230, 'Control+KeyK'),
    wait(900),
  ], 'write');
  assert.deepEqual(report.outcomes.map(o => [o.type, o.action ?? o.stroke, o.reason]), [
    ['discard', undefined, 'scope'],
    ['action', 'page-preview', 'timeout'],
  ]);
  assert.equal(report.outcomes[1].binding, 'layout');
  assert.equal(report.outcomes[1].time, 780);
  assert.equal(report.presses[0].verdict, 'cancelled');
});

test('cancel 取消在途按压与待定序列', () => {
  const report = run([down(0, 'Control+KeyK'), { time: 50, type: 'cancel' }, up(120, 'Control+KeyK')]);
  assert.deepEqual(report.outcomes.map(o => [o.type, o.reason]), [['discard', 'cancel']]);
  assert.equal(report.presses[0].verdict, 'cancelled');
});

test('同节点轻点与按住的叶子绑定按释放早晚二选一', () => {
  const profile = inspectDraft({
    ...studio(),
    holdThreshold: 200,
    bindings: [
      row('tap-a', 'save-draft', 'write', 'KeyA'),
      { id: 'hold-a', action: 'page-preview', scope: 'write', sequence: ['KeyA'], trigger: 'hold' },
    ],
  }).profile;
  const quick = run([down(0, 'KeyA'), up(100, 'KeyA')], 'write', profile);
  assert.deepEqual(actions(quick), [['tap-a', 'save-draft', 100, 'complete', 'tap']]);
  const long = run([down(0, 'KeyA'), wait(250), up(300, 'KeyA')], 'write', profile);
  assert.deepEqual(actions(long), [['hold-a', 'page-preview', 200, 'hold-threshold', 'hold']]);
});

test('旧版原子 key 样本在含按住绑定的新配置上仍走原序列语义', () => {
  const report = run([
    { time: 0, type: 'key', stroke: 'Control+KeyK' },
    { time: 170, type: 'key', stroke: 'KeyT' },
    { time: 280, type: 'key', stroke: 'Control+KeyS' },
  ]);
  assert.deepEqual(actions(report).map(([binding, , time]) => [binding, time]), [
    ['heading', 170],
    ['save', 280],
  ]);
  assert.deepEqual(report.presses, []);
});

test('同一个按放样本可在旧版快照与新发布上分别重放并保持各自意义', () => {
  const sample = parseTrialText([
    '0 down Control+KeyK',
    '100 down Control+KeyK repeat',
    '200 down Control+KeyK repeat',
    '420 up Control+KeyK',
    '700 wait',
  ].join('\n'));
  const oldReport = runTrial(studio(), { scope: 'write', events: sample });
  assert.deepEqual(actions(oldReport), [['notes', 'find-note', 550, 'timeout', 'tap']]);
  const newReport = runTrial(holdProfile(), { scope: 'write', events: sample });
  assert.deepEqual(actions(newReport), [['hold-preview', 'page-preview', 300, 'hold-threshold', 'hold']]);
  assert.equal(newReport.presses[0].repeats, 2);
});

test('按放文本语法覆盖 down/up、重复与旧格式', () => {
  const events = parseTrialText([
    '0 Control+KeyK',
    '10 down Control+KeyK',
    '20 up Control+KeyK',
    '30 down KeyT repeat',
    '40 ~KeyG',
    '50 @layout',
    '60 wait',
    '70 cancel',
    '80 KeyY down',
    '90 KeyY up',
  ].join('\n'));
  assert.deepEqual(events.map(e => [e.time, e.type, e.stroke ?? e.scope, e.repeat ?? false]), [
    [0, 'key', 'Control+KeyK', false],
    [10, 'down', 'Control+KeyK', false],
    [20, 'up', 'Control+KeyK', false],
    [30, 'down', 'KeyT', true],
    [40, 'key', 'KeyG', true],
    [50, 'scope', 'layout', false],
    [60, 'wait', undefined, false],
    [70, 'cancel', undefined, false],
    [80, 'down', 'KeyY', false],
    [90, 'up', 'KeyY', false],
  ]);
  assert.throws(() => parseTrialText('not-a-line'), /毫秒/);
});

test('down/up 事件同样校验时钟、组合与事件类型', () => {
  assert.throws(() => run([down(-1, 'KeyA')]), error => error.code === 'event-time');
  assert.throws(() => run([down(0, 'Ghost')]), error => error.code === 'unknown-key');
  assert.throws(() => run([{ time: 0, type: 'down', stroke: 'KeyA', repeat: 1 }]), error => error.code === 'repeat');
  assert.throws(() => run([{ time: 0, type: 'gesture' }]), error => error.code === 'event-type');
  assert.throws(() => run([up(0, 'KeyA')], 'all'), error => error.code === 'initial-scope');
});

test('多次回放互不共享手势状态', () => {
  const events = [down(0, 'Control+KeyK'), wait(900), up(950, 'Control+KeyK')];
  const first = run(events);
  const second = run(events);
  assert.deepEqual(first, second);
  assert.equal(first.outcomes.filter(o => o.type === 'action').length, 1);
});
