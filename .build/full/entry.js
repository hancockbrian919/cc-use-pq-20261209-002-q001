class ApiError extends Error {
  constructor(response, payload) {
    super(payload?.message ?? '工作台请求失败');
    this.status = response.status;
    this.code = payload?.code;
    this.details = payload?.details;
  }
}

async function request(path, body, signal) {
  const response = await fetch(path, {
    signal,
    ...(body === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  const payload = await response.json();
  if (!response.ok) throw new ApiError(response, payload);
  return payload;
}

function clientFor(id, signal) {
  const base = '/api/profiles/' + encodeURIComponent(id);
  return {
    read: version => request(base + (version === undefined ? '' : '?version=' + encodeURIComponent(version)), undefined, signal),
    history: () => request(base + '/history', undefined, signal),
    preview: body => request(base + '/preview', body, signal),
    publish: body => request(base + '/publish', body, signal),
    trial: body => request(base + '/trial', body, signal),
    exportUrl: version => base + '/export?version=' + encodeURIComponent(version),
  };
}

const getCatalog = signal => request('/api/catalog', undefined, signal);
const getProfiles = signal => request('/api/profiles', undefined, signal);

function node(tag, properties = {}, ...content) {
  const element = document.createElement(tag);
  for (const [property, value] of Object.entries(properties)) {
    if (property === 'className') element.className = value;
    else if (property.startsWith('on')) element.addEventListener(property.slice(2), value);
    else if (property !== 'list' && property in element) element[property] = value;
    else element.setAttribute(property, value);
  }
  element.append(...content.flat().filter(value => value !== null && value !== undefined));
  return element;
}

const heading = (title, detail) => node('header', { className: 'section-heading' },
  node('h2', {}, title),
  detail ? node('p', {}, detail) : null,
);

function select(label, options, value) {
  const field = node('select', { 'aria-label': label },
    options.map(option => node('option', { value: option.id }, option.label)));
  field.value = String(value);
  return field;
}

function table(headers, rows) {
  return node('div', { className: 'table-scroll' },
    node('table', {},
      node('thead', {}, node('tr', {}, headers.map(header => node('th', { scope: 'col' }, header)))),
      node('tbody', {}, rows.map(row => node('tr', {}, row.map(cell => node('td', {}, cell))))),
    ),
  );
}

function keySequence(sequence) {
  return node('span', { className: 'sequence' }, sequence.map(stroke => node('kbd', {}, stroke)));
}

const field = (label, input) => node('label', { className: 'field' }, node('span', {}, label), input);
const button = (label, click, className = '') => node('button', { type: 'button', onclick: click, className }, label);

function reportError(element, error) {
  element.replaceChildren(node('p', { className: 'notice error', role: 'alert' }, error.message));
  if (Array.isArray(error.details)) {
    element.append(node('ul', { className: 'notice error' },
      error.details.map(issue => node('li', {}, issue.rows.join(' / ') + ' · ' + issue.message))));
  }
}

function localDate(timestamp) {
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(timestamp));
}

function triggerBadge(binding) {
  const hold = binding.trigger === 'hold';
  return node('span', {
    className: 'trigger-badge ' + (hold ? 'is-hold' : 'is-tap'),
    title: hold ? '持续按住达到阈值后触发' : '按下并释放的轻点触发',
  }, hold ? '按住' : '轻点');
}

async function renderOverview(context) {
  const { profile, api, openTrial, labels } = context;
  const history = await api.history();
  if (!context.active()) return;
  const { version } = profile;
  const threshold = version.snapshot.holdThreshold ?? 300;
  const links = node('div', { className: 'actions' },
    button('用此版本试按', () => openTrial(version.number)),
    node('a', { className: 'button-link', href: api.exportUrl(version.number), download: '' }, '导出配置'),
  );
  const profileTable = table(
    ['动作', '生效场景', '触发方式', '物理键序列'],
    version.snapshot.bindings.map(binding => [
      labels.action(binding.action),
      labels.scope(binding.scope),
      triggerBadge(binding),
      keySequence(binding.sequence),
    ]),
  );
  const historyTable = table(
    ['版本', '发布时间', '说明', '配列', '导出'],
    history.map(record => [
      'v' + record.number,
      localDate(record.timestamp),
      record.note,
      labels.device(record.device),
      node('a', { href: api.exportUrl(record.number), download: '' }, '导出 v' + record.number),
    ]),
  );
  context.mount.replaceChildren(
    heading('当前正式配置', '组合等待 ' + version.snapshot.gap + ' 毫秒 · 按住阈值 ' + threshold + ' 毫秒'),
    links,
    version.snapshot.bindings.length ? profileTable : node('p', { className: 'notice' }, '此版本没有快捷绑定'),
    heading('发布记录'),
    historyTable,
  );
}

const views = {
  overview: async () => ({ render: renderOverview }),
  editor: () => Promise.resolve().then(function () { return editor; }),
  trial: () => Promise.resolve().then(function () { return trialView; }),
};

const sidebar = document.querySelector('#profiles');
const title = document.querySelector('#profile-title');
const subtitle = document.querySelector('#profile-subtitle');
const status = document.querySelector('#status');
const navigation = document.querySelector('#navigation');
const mount = document.querySelector('#view');
const drafts = new Map();
let controller;
let catalog;
let currentId;
let currentView = 'overview';
let trialVersion;
let trialDraft = false;

function labelFor(list, id) {
  return list.find(value => value.id === id)?.label ?? id;
}

function renderSidebar(profiles) {
  sidebar.replaceChildren(...profiles.map(profile => {
    const choose = button(profile.label, () => {
      currentId = profile.id;
      trialVersion = undefined;
      trialDraft = false;
      show('overview');
    }, 'profile-choice');
    choose.setAttribute('aria-current', String(profile.id === currentId));
    choose.append(node('span', {}, 'v' + profile.head + ' · ' + profile.count + ' 项绑定'));
    return choose;
  }));
}

function openTrial(version, draft = false) {
  trialVersion = version;
  trialDraft = draft;
  return show('trial');
}

async function show(view) {
  controller?.abort();
  controller = new AbortController();
  const signal = controller.signal;
  currentView = view;
  const active = () => !signal.aborted;
  const api = clientFor(currentId, signal);
  const id = currentId;
  status.textContent = '正在加载';
  mount.replaceChildren();
  for (const item of navigation.querySelectorAll('button')) {
    item.setAttribute('aria-pressed', String(item.dataset.view === view));
  }
  try {
    const [profiles, profile, module] = await Promise.all([
      getProfiles(signal),
      api.read(),
      views[view](),
    ]);
    if (!active()) return;
    title.textContent = profile.label;
    subtitle.textContent = 'v' + profile.version.number + ' · ' + labelFor(catalog.devices, profile.version.snapshot.device);
    renderSidebar(profiles);
    const viewContext = {
      mount,
      api,
      catalog,
      profile,
      active,
      draft: drafts.get(id),
      draftTrial: trialDraft,
      trialVersion,
      labels: {
        action: action => labelFor(catalog.actions, action),
        scope: scope => labelFor(catalog.scopes, scope),
        device: device => labelFor(catalog.devices, device),
      },
      saveDraft: draft => drafts.set(id, draft),
      forgetDraft: () => drafts.delete(id),
      openTrial,
      published: () => show('overview'),
    };
    await module.render(viewContext);
    if (!active()) return;
    status.textContent = '';
    mount.dataset.view = view;
    performance.mark('workbench:' + view + ':ready');
  } catch (error) {
    if (!active()) return;
    status.textContent = '';
    reportError(mount, error);
  }
}

navigation.addEventListener('click', event => {
  const view = event.target.closest('button')?.dataset.view;
  if (view && currentId && view !== currentView) {
    trialVersion = undefined;
    trialDraft = false;
    show(view);
  }
});

try {
  const [masterCatalog, profiles] = await Promise.all([getCatalog(), getProfiles()]);
  catalog = masterCatalog;
  currentId = profiles[0]?.id;
  if (currentId) await show('overview');
  else status.textContent = '没有可用档案';
} catch (error) {
  reportError(mount, error);
}

function makeDraft(profile) {
  return {
    base: profile.version.number,
    snapshot: structuredClone(profile.version.snapshot),
    note: '',
  };
}

function issueList(title, issues, kind) {
  if (!issues.length) return null;
  return node('div', { className: 'notice ' + kind },
    node('h3', {}, title),
    node('ul', {}, issues.map(issue =>
      node('li', {}, (issue.rows.length ? issue.rows.join(' / ') + ' · ' : '') + issue.message))),
  );
}

function showReview(target, review) {
  const changes = review.changes;
  target.replaceChildren(...[
    review.stale ? node('p', { className: 'notice error' },
      '编辑基线 v' + review.base + '，当前正式版 v' + review.head) : null,
    issueList('阻塞问题', review.blockers, 'error'),
    issueList('需要确认的等待', review.warnings, 'warning'),
    changes ? node('p', { className: 'notice' },
      changes.added.length + ' 项新增 · ' + changes.changed.length + ' 项修改 · ' +
      changes.removed.length + ' 项删除' + (changes.device ? ' · 更换配列' : '') +
      (changes.gap ? ' · 更新等待时间' : '')) : null,
  ].filter(Boolean));
}

function rowRecord(binding, index, context, refresh, remove, device) {
  const action = select('动作 ' + binding.id, context.catalog.actions, binding.action);
  const scope = select('场景 ' + binding.id, context.catalog.scopes, binding.scope);
  const trigger = select('触发方式 ' + binding.id, context.catalog.triggers ?? [
    { id: 'tap', label: '轻点' }, { id: 'hold', label: '按住' },
  ], binding.trigger === 'hold' ? 'hold' : 'tap');
  const sequence = node('input', {
    'aria-label': '序列 ' + binding.id,
    size: 30,
    value: binding.sequence.join(' '),
    list: 'device-key-codes',
  });
  const keyList = index === 0 ? node('datalist', { id: 'device-key-codes' },
    device.codes.map(code => node('option', { value: code }))) : null;
  action.addEventListener('change', () => {
    binding.action = action.value;
    refresh();
  });
  scope.addEventListener('change', () => {
    binding.scope = scope.value;
    refresh();
  });
  trigger.addEventListener('change', () => {
    if (trigger.value === 'hold') binding.trigger = 'hold';
    else delete binding.trigger;
    refresh();
  });
  sequence.addEventListener('input', () => {
    binding.sequence = sequence.value.trim().split(/\s+/).filter(Boolean);
    refresh();
  });
  return [binding.id, action, scope, trigger, node('div', {}, sequence, keyList), button('删除 ' + binding.id, remove)];
}

function render$1(context) {
  let draft = context.draft ?? makeDraft(context.profile);
  let epoch = 0;
  let pending = false;
  const { mount, api, catalog, profile } = context;
  const review = node('div', { id: 'review-result', role: 'status', 'aria-live': 'polite' });
  const editorTable = node('div');
  const baseStatus = node('p', { className: 'notice', id: 'draft-base' });
  const device = select('物理配列', catalog.devices, draft.snapshot.device);
  const gap = node('input', { type: 'number', min: 200, max: 2000, step: 10, value: draft.snapshot.gap });
  const holdThreshold = node('input', {
    type: 'number', min: 100, max: 2000, step: 10,
    value: draft.snapshot.holdThreshold ?? 300,
    'aria-label': '按住阈值毫秒',
  });
  const note = node('input', { type: 'text', maxLength: 200, value: draft.note, placeholder: '说明本次修改的用途' });
  const release = button('发布正式版本', publish, 'primary');
  const preview = button('校验变更', validate);
  const sandbox = button('试按当前草稿', () => context.openTrial(draft.base, true));
  const add = button('添加绑定', addBinding);

  function invalidate() {
    epoch++;
    context.saveDraft(draft);
    review.replaceChildren();
    release.disabled = true;
    sandbox.disabled = true;
  }

  function updateTable() {
    const selected = catalog.devices.find(item => item.id === draft.snapshot.device);
    editorTable.replaceChildren(table(['标识', '动作', '场景', '触发', '物理键序列', '操作'],
      draft.snapshot.bindings.map((binding, index) => rowRecord(binding, index, context, invalidate, () => {
        if (pending) return;
        draft.snapshot.bindings.splice(index, 1);
        invalidate();
        updateTable();
      }, selected))));
    add.disabled = pending || draft.snapshot.bindings.length >= catalog.limits.rows;
  }

  function addBinding() {
    const known = new Set(draft.snapshot.bindings.map(binding => binding.id));
    let number = 1;
    while (known.has('custom-' + number)) number++;
    draft.snapshot.bindings.push({
      id: 'custom-' + number,
      action: catalog.actions[0].id,
      scope: 'write',
      sequence: [],
    });
    invalidate();
    updateTable();
  }

  function updateBase() {
    baseStatus.textContent = '编辑基线 v' + draft.base + (draft.base !== profile.version.number
      ? ' · 当前正式版 v' + profile.version.number : '');
  }

  function reset() {
    draft = makeDraft(profile);
    device.value = draft.snapshot.device;
    gap.value = draft.snapshot.gap;
    holdThreshold.value = draft.snapshot.holdThreshold ?? 300;
    note.value = draft.note;
    invalidate();
    updateBase();
    updateTable();
  }

  async function validate() {
    const revision = ++epoch;
    preview.disabled = true;
    release.disabled = true;
    sandbox.disabled = true;
    try {
      const result = await api.preview({ base: draft.base, draft: draft.snapshot });
      if (!context.active() || revision !== epoch) return;
      showReview(review, result);
      release.disabled = !result.compatible || !result.changed || result.stale;
      sandbox.disabled = !result.compatible;
    } catch (error) {
      if (context.active() && revision === epoch) reportError(review, error);
    } finally {
      if (context.active()) preview.disabled = pending;
    }
  }

  async function publish() {
    pending = true;
    const group = mount.querySelector('fieldset');
    group.disabled = true;
    try {
      await api.publish({ base: draft.base, draft: draft.snapshot, note: draft.note });
      context.forgetDraft();
      if (context.active()) await context.published();
    } catch (error) {
      if (context.active()) {
        reportError(review, error);
        release.disabled = error.code !== 'note';
      }
    } finally {
      pending = false;
      group.disabled = false;
    }
  }

  device.addEventListener('change', () => {
    draft.snapshot.device = device.value;
    invalidate();
    updateTable();
  });
  gap.addEventListener('input', () => {
    draft.snapshot.gap = gap.value === '' ? null : Number(gap.value);
    invalidate();
  });
  holdThreshold.addEventListener('input', () => {
    draft.snapshot.holdThreshold = holdThreshold.value === '' ? null : Number(holdThreshold.value);
    invalidate();
  });
  note.addEventListener('input', () => {
    draft.note = note.value;
    context.saveDraft(draft);
  });

  updateBase();
  updateTable();
  invalidate();
  mount.replaceChildren(
    heading('编辑物理键绑定', '组合以空格隔开，修饰键和物理键以 + 相连；触发方式选「按住」后，需持续按住达到阈值才触发该动作'),
    baseStatus,
    node('fieldset', {},
      node('div', { className: 'fields' },
        field('物理配列', device), field('组合等待毫秒数', gap),
        field('按住阈值毫秒（100–2000）', holdThreshold),
        button('从当前正式版重开', reset)),
      editorTable,
      node('div', { className: 'actions' }, add, preview, sandbox),
      field('发布说明', note),
      review,
      node('div', { className: 'actions' }, release),
    ),
  );
}

var editor = /*#__PURE__*/Object.freeze({
  __proto__: null,
  render: render$1
});

// 试按文本格式的共享解析器：面板录入与 Node 校验/测试使用同一种语法。
//
// 每行：`相对毫秒 事件`
//   0 Control+KeyK                 原子组合（旧格式，按一次完整轻点处理）
//   0 down Control+KeyK             组合按下（物理按压开始）
//   260 up Control+KeyK             组合释放（物理按压结束）
//   120 down Control+KeyK repeat    按住期间的系统重复按下
//   ~Control+KeyK                  旧格式：带 repeat 标志的重复键
//   100 @layout                    切换场景
//   900 wait / cancel              等待 / 取消

function parseLine(line, index) {
  const match = line.trim().match(/^(\d+)\s+(.+)$/);
  if (!match) throw new Error('第 ' + (index + 1) + ' 行需要毫秒数和一个事件');
  const time = Number(match[1]);
  if (!Number.isSafeInteger(time) || time < 0) throw new Error('第 ' + (index + 1) + ' 行的毫秒数无效');
  const parts = match[2].trim().split(/\s+/);
  const keyword = parts[0].toLowerCase();

  if (parts.length === 1 && (keyword === 'wait' || keyword === 'cancel')) {
    return { time, type: keyword };
  }
  if (parts.length === 1 && parts[0].startsWith('@')) {
    return { time, type: 'scope', scope: parts[0].slice(1) };
  }

  const phaseWords = new Set(['down', 'up', 'press', 'release']);
  let phase = null;
  let strokeToken = null;
  let repeat = false;

  if (phaseWords.has(keyword)) {
    phase = keyword === 'press' ? 'down' : keyword === 'release' ? 'up' : keyword;
    strokeToken = parts[1];
    if (parts[2] === 'repeat') repeat = true;
    if (parts.length > 3) throw new Error('第 ' + (index + 1) + ' 行的事件参数过多');
  } else if (parts.length >= 2 && phaseWords.has(parts[1].toLowerCase())) {
    strokeToken = parts[0];
    const word = parts[1].toLowerCase();
    phase = word === 'press' ? 'down' : word === 'release' ? 'up' : word;
    if (parts[2] === 'repeat') repeat = true;
    if (parts.length > 3) throw new Error('第 ' + (index + 1) + ' 行的事件参数过多');
  } else {
    strokeToken = parts[0];
    if (parts.length === 2 && parts[1] === 'repeat') repeat = true;
    if (parts.length > 2) throw new Error('第 ' + (index + 1) + ' 行的事件参数过多');
  }

  if (!strokeToken) throw new Error('第 ' + (index + 1) + ' 行缺少按键组合');
  if (strokeToken.startsWith('~')) {
    if (phase && phase !== 'down') throw new Error('第 ' + (index + 1) + ' 行的重复标记只能用于按下事件');
    return { time, type: 'key', stroke: strokeToken.slice(1), repeat: true };
  }
  if (phase === 'up') return { time, type: 'up', stroke: strokeToken };
  if (phase === 'down') return { time, type: 'down', stroke: strokeToken, repeat };
  return { time, type: 'key', stroke: strokeToken, ...(repeat ? { repeat: true } : {}) };
}

function parseTrialText(value) {
  if (typeof value !== 'string') throw new Error('试按事件需要文本');
  const events = [];
  for (const [index, line] of value.split('\n').entries()) {
    if (line.trim()) events.push(parseLine(line, index));
  }
  return events;
}

const LETTERS = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(letter => 'Key' + letter);
const DIGITS = [...'0123456789'].map(digit => 'Digit' + digit);
const NAVIGATION = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'];
const EDITING = ['Escape', 'Enter', 'Space', 'Tab', 'Backspace', 'Delete', 'Minus', 'Equal', 'Comma', 'Period', 'Slash'];
const FUNCTION = Array.from({ length: 12 }, (_, index) => 'F' + (index + 1));
const NUMBER_PAD = [...'0123456789'].map(digit => 'Numpad' + digit).concat('NumpadEnter', 'NumpadAdd');
const MODIFIERS = ['Control', 'Alt', 'Shift', 'Meta'];

const makeDevice = (id, label, groups, unavailable) => ({
  id,
  label,
  groups,
  unavailable,
  codes: [...new Set(groups.flatMap(group => group.codes))],
});

const commonGroups = [
  { label: '字母', codes: LETTERS },
  { label: '数字', codes: DIGITS },
  { label: '编辑', codes: EDITING },
  { label: '方向', codes: NAVIGATION.slice(0, 4) },
];

makeDevice('desk', '桌面全尺寸', [
  ...commonGroups,
  { label: '功能', codes: FUNCTION },
  { label: '扩展方向', codes: NAVIGATION.slice(4) },
  { label: '数字区', codes: NUMBER_PAD },
], ['Alt+F4', 'Meta+KeyL']);

makeDevice('travel', '便携配列', [
  ...commonGroups,
  { label: '功能', codes: FUNCTION.slice(0, 6) },
], ['Alt+Tab', 'Meta+KeyL']);

const reasons = {
  complete: '序列完成',
  timeout: '等待结束',
  'different-key': '输入了其他键',
  scope: '切换场景',
  cancel: '取消试按',
  'hold-threshold': '达到按住阈值',
  'hold-superseded': '按住成立，取消轻点待定',
};

const pressVerdicts = {
  tap: '轻点 · 释放早于阈值',
  hold: '按住 · 达到阈值',
  active: '结束时仍按住',
  held: '结束时仍按住',
  cancelled: '已取消（场景或取消）',
  superseded: '被按住动作取代',
  unmatched: '无匹配绑定',
  'orphan-up': '只有释放事件',
};

const MODIFIER_CODES = new Set([
  'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight',
  'ShiftLeft', 'ShiftRight', 'MetaLeft', 'MetaRight',
]);

function chordFromEvent(event) {
  if (!event.code || MODIFIER_CODES.has(event.code)) return null;
  const flags = { Control: event.ctrlKey, Alt: event.altKey, Shift: event.shiftKey, Meta: event.metaKey };
  const prefix = MODIFIERS.filter(modifier => flags[modifier]);
  return [...prefix, event.code].join('+');
}

function triggerCell(entry) {
  if (entry.type === 'action') {
    const hold = entry.trigger === 'hold';
    return node('span', { className: 'trigger-badge ' + (hold ? 'is-hold' : 'is-tap') }, hold ? '按住' : '轻点');
  }
  return '—';
}

function outcomeCells(entry, labels) {
  const strokes = entry.sequence ?? [entry.stroke];
  return [
    entry.time + ' ms',
    labels.scope(entry.scope),
    keySequence(strokes),
    triggerCell(entry),
    entry.type === 'action' ? labels.action(entry.action) : entry.type === 'discard' ? '取消待定序列' : '无匹配',
    reasons[entry.reason] ?? entry.reason ?? '',
  ];
}

function pressCells(press, labels) {
  return [
    press.down === null ? '—' : press.down + ' ms',
    keySequence([press.stroke]),
    press.up === null ? '未释放' : press.up + ' ms · ' + (press.duration ?? 0) + ' ms',
    pressVerdicts[press.verdict] ?? press.verdict,
    press.action ? labels.action(press.action) : (press.binding ? '阈值前释放，不触发' : '—'),
    press.repeats ? press.repeats + ' 次' : '—',
  ];
}

function showReport(report, labels) {
  const source = report.source === 'draft' ? '基于 v' + report.version + ' 的草稿' : '正式版 v' + report.version;
  const pending = report.pending;
  const children = [
    heading(source, '结束场景 ' + labels.scope(report.finalScope) + ' · 时钟 ' + report.clock + ' ms'),
    report.outcomes.length
      ? table(['时间', '场景', '组合', '方式', '动作', '原因'], report.outcomes.map(entry => outcomeCells(entry, labels)))
      : node('p', { className: 'notice' }, '尚未产生动作'),
    pending ? node('p', { className: 'notice warning' },
      '待定 ', keySequence(pending.sequence), ' · 等待至 ' + pending.expires + ' ms',
      pending.action ? ' · 超时触发 ' + labels.action(pending.action) : null) : null,
  ];
  if (Array.isArray(report.presses) && report.presses.length) {
    children.push(
      node('section', { className: 'press-report', 'aria-label': '按压与释放记录' },
        heading('按压与释放记录', '每个物理按压一行；判定依据该版本的按住阈值'),
        table(['按下', '组合', '释放 / 时长', '判定', '绑定动作', '重复'], report.presses.map(press => pressCells(press, labels)))),
    );
  }
  return node('section', { 'aria-label': '试按结果' }, ...children);
}

async function render(context) {
  const profiles = await context.api.history();
  if (!context.active()) return;
  const choices = profiles.map(profile => ({ id: profile.number, label: '正式版 v' + profile.number }));
  if (context.draft) choices.unshift({ id: 'draft', label: '编辑草稿 · v' + context.draft.base });
  const chosen = context.draftTrial ? 'draft' : context.trialVersion ?? context.profile.version.number;
  const source = select('试按来源', choices, chosen);
  const scope = select('起始场景', context.catalog.scopes.filter(item => item.id !== 'all'), 'write');
  const sample = select('试按样例', context.catalog.trials, context.catalog.trials[0].id);
  const input = node('textarea', { 'aria-label': '试按序列', rows: 7, maxLength: 16000 });
  const result = node('div', { id: 'trial-result', role: 'status' });
  const launch = button('回放试按', play, 'primary');
  let revision = 0;

  // ---- 真实按键录入 ----
  const recordStatus = node('p', { className: 'record-status', id: 'record-status', role: 'status' }, '未在录入');
  const captureHint = node('span', {}, '点击「开始录入」后，按下并释放组合键（例如按住 Control 再按 K）');
  const capture = node('div', {
    className: 'capture-surface', tabindex: '0', 'aria-label': '按键录入区',
  }, captureHint);
  const recordLog = node('ul', { className: 'record-log', 'aria-label': '本次录入的事件行' });
  const recordButton = button('开始录入', toggleRecording, 'record-button');
  const recorder = node('section', { className: 'recorder', 'aria-label': '真实按键录入', 'data-recording': 'false' },
    node('div', { className: 'recorder-bar' }, recordButton, recordStatus),
    capture,
    recordLog,
    node('p', { className: 'muted' }, '录入监听页面的真实按下与释放，自动写成「毫秒 down 组合 / 毫秒 up 组合」；按住期间的系统重复标记为 repeat。录入内容追加到上方试按事件框，可直接回放或手工修改。'),
  );
  let recording = false;
  let recordStart = 0;
  let recordedCount = 0;
  const heldCodes = new Map();

  function invalidate() {
    revision++;
    result.replaceChildren();
  }

  function appendRecordedLine(line) {
    const current = input.value;
    input.value = current.length && !current.endsWith('\n') ? current + '\n' + line : current + line;
    recordedCount += 1;
    recordLog.append(node('li', { className: 'record-line' }, line));
    while (recordLog.children.length > 40) recordLog.firstChild.remove();
    recordStatus.textContent = '录入中 · 已记录 ' + recordedCount + ' 个按下/释放事件';
  }

  function recordedTime() {
    return Math.max(0, Math.round(performance.now() - recordStart));
  }

  function onRecordKeyDown(event) {
    if (!input.isConnected) { stopRecording(); return; }
    const stroke = chordFromEvent(event);
    if (!stroke) return;
    event.preventDefault();
    const time = recordedTime();
    if (event.repeat || heldCodes.has(event.code)) {
      appendRecordedLine(time + ' down ' + stroke + ' repeat');
      return;
    }
    heldCodes.set(event.code, stroke);
    appendRecordedLine(time + ' down ' + stroke);
  }

  function onRecordKeyUp(event) {
    if (!input.isConnected) { stopRecording(); return; }
    const stroke = heldCodes.get(event.code) ?? chordFromEvent(event);
    if (!stroke) return;
    event.preventDefault();
    heldCodes.delete(event.code);
    appendRecordedLine(recordedTime() + ' up ' + stroke);
  }

  function startRecording() {
    recording = true;
    recordedCount = 0;
    heldCodes.clear();
    recordStart = performance.now();
    recordLog.replaceChildren();
    recorder.dataset.recording = 'true';
    recordButton.textContent = '停止录入';
    recordButton.setAttribute('aria-pressed', 'true');
    recordStatus.textContent = '录入中 · 已记录 0 个按下/释放事件';
    captureHint.textContent = '正在录入：请按下并释放按键；持续按住超过阈值即记为按住';
    capture.focus();
    window.addEventListener('keydown', onRecordKeyDown, true);
    window.addEventListener('keyup', onRecordKeyUp, true);
  }

  function stopRecording() {
    if (!recording) return;
    recording = false;
    window.removeEventListener('keydown', onRecordKeyDown, true);
    window.removeEventListener('keyup', onRecordKeyUp, true);
    recorder.dataset.recording = 'false';
    recordButton.textContent = '开始录入';
    recordButton.setAttribute('aria-pressed', 'false');
    recordStatus.textContent = '已录入 ' + recordedCount + ' 个事件，已写入试按事件框，可回放检查';
    captureHint.textContent = '点击「开始录入」再录一段；新事件会追加到试按事件框';
    invalidate();
  }

  function toggleRecording() {
    if (recording) stopRecording();
    else startRecording();
  }

  function useSample() {
    const fixture = context.catalog.trials.find(candidate => candidate.id === sample.value);
    scope.value = fixture.scope;
    input.value = fixture.text;
    invalidate();
  }

  async function play() {
    const requestRevision = ++revision;
    launch.disabled = true;
    try {
      const body = { scope: scope.value, events: parseTrialText(input.value) };
      if (source.value === 'draft') {
        body.version = context.draft.base;
        body.draft = context.draft.snapshot;
      } else {
        body.version = Number(source.value);
      }
      const report = await context.api.trial(body);
      window.__workbenchTrialSeq = (window.__workbenchTrialSeq ?? 0) + 1;
      window.__workbenchTrialReport = report;
      if (context.active() && revision === requestRevision) result.replaceChildren(showReport(report, context.labels));
    } catch (error) {
      if (context.active() && revision === requestRevision) reportError(result, error);
    } finally {
      launch.disabled = false;
    }
  }

  useSample();
  for (const control of [source, scope, input]) control.addEventListener('input', invalidate);
  sample.addEventListener('change', useSample);
  context.mount.replaceChildren(
    heading('试按回放', '以相对时间录入或真实录制按下与释放事件。试按使用这里的样本，不读取其他键盘记录。'),
    node('div', { className: 'fields' }, field('来源', source), field('起始场景', scope), field('样例', sample)),
    field('试按事件', input),
    node('p', { className: 'muted' }, '每行输入相对毫秒数和事件：`0 down Control+KeyK` 为按下，`260 up Control+KeyK` 为释放；`~` 或行尾 repeat 标记重复按下；@layout 切换场景，wait 等待，cancel 取消。旧的单行组合写法（如 `0 Control+KeyK`）仍按原意义回放。阈值规则：按住时长达到阈值（含恰好相等）即成立按住动作，释放早于阈值才算轻点。'),
    recorder,
    node('div', { className: 'actions' }, launch),
    result,
  );
}

var trialView = /*#__PURE__*/Object.freeze({
  __proto__: null,
  render: render
});
