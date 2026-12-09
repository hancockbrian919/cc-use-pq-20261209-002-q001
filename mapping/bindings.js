import { actionId, getDevice, hasAction, hasScope, MODIFIERS, sharedScope } from './devices.js';

export class MappingError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export const DEFAULT_HOLD_THRESHOLD = 300;
export const HOLD_THRESHOLD_MIN = 100;
export const HOLD_THRESHOLD_MAX = 2000;

const TAP_ALIASES = new Set(['tap', 'click', 'short', 'light', 'press', '轻点', '短按', '点按']);
const HOLD_ALIASES = new Set(['hold', 'long', 'long-press', 'held', '按住', '长按', '持续按住']);

export function readTrigger(input) {
  const raw = input?.trigger ?? input?.triggerType ?? input?.mode ?? input?.kind ??
    input?.gesture ?? input?.pressType ?? input?.type;
  if (raw === undefined || raw === null || raw === '') return 'tap';
  const value = String(raw).trim().toLowerCase();
  if (HOLD_ALIASES.has(value)) return 'hold';
  if (TAP_ALIASES.has(value)) return 'tap';
  throw new MappingError('trigger', '触发方式只能是轻点（tap）或按住（hold）');
}

const THRESHOLD_ALIASES = ['holdThreshold', 'holdThresholdMs', 'holdMs', 'holdDelay', 'holdDuration', 'holdTime'];

function readThresholdInput(input) {
  for (const key of THRESHOLD_ALIASES) {
    if (input?.[key] !== undefined) return { key, value: input[key] };
  }
  return { key: null, value: undefined };
}

export function readStroke(value, device) {
  if (typeof value !== 'string' || value.length > 80) {
    throw new MappingError('stroke', '请用物理键编码填写按键组合');
  }
  const pieces = value.split('+').map(part => part.trim());
  const code = pieces.pop();
  if (!device.codes.includes(code)) {
    throw new MappingError('unknown-key', '该配列没有物理键 ' + code);
  }
  if (pieces.some(part => !MODIFIERS.includes(part)) || new Set(pieces).size !== pieces.length) {
    throw new MappingError('modifiers', '组合中的修饰键无效或重复');
  }
  const canonical = [...MODIFIERS.filter(part => pieces.includes(part)), code].join('+');
  if (device.unavailable.includes(canonical)) {
    throw new MappingError('reserved', '配列保留了组合 ' + canonical);
  }
  return canonical;
}

function issue(code, message, rows = []) {
  return { code, message, rows };
}

function readBinding(input, device, seen, index) {
  const row = input?.id;
  const reference = typeof row === 'string' ? row : '#' + (index + 1);
  if (typeof row !== 'string' || !actionId.test(row) || row.length > 48) {
    throw new MappingError('row-id', '绑定标识需由短横线和小写字母或数字组成');
  }
  if (seen.has(row)) throw new MappingError('duplicate-id', '绑定标识重复 ' + reference);
  seen.add(row);
  if (!hasAction(input.action)) throw new MappingError('action', '该绑定引用了未知动作');
  if (!hasScope(input.scope)) throw new MappingError('scope', '该绑定引用了未知场景');
  const trigger = readTrigger(input);
  if (!Array.isArray(input.sequence) || input.sequence.length < 1 || input.sequence.length > 3) {
    throw new MappingError('sequence', '每项绑定包含一到三个按键组合');
  }
  const sequence = input.sequence.map(stroke => readStroke(stroke, device));
  if (trigger === 'hold' && sequence.length !== 1) {
    throw new MappingError('hold-sequence', '按住绑定只能绑定一个持续按住的组合，较长组合请使用轻点绑定');
  }
  const binding = {
    id: row,
    action: input.action,
    scope: input.scope,
    sequence,
  };
  // 轻点是默认形态：旧快照与纯轻点配置保持原有字段形状，导出和旧样本意义不变。
  if (trigger === 'hold') binding.trigger = 'hold';
  return binding;
}

function createNode() {
  return { entries: [], next: new Map() };
}

export function buildIndex(bindings) {
  const root = createNode();
  for (const binding of bindings) {
    let node = root;
    for (const stroke of binding.sequence) {
      if (!node.next.has(stroke)) node.next.set(stroke, createNode());
      node = node.next.get(stroke);
    }
    node.entries.push(binding);
  }
  return root;
}

function compareEntries(left, right, relation, reasons, threshold) {
  if (!sharedScope(left.scope, right.scope)) return;
  const scopes = left.scope === right.scope
    ? [left.scope]
    : [left.scope === 'all' ? right.scope : left.scope];
  const leftHold = left.trigger === 'hold';
  const rightHold = right.trigger === 'hold';
  if (relation === 'same') {
    if (leftHold !== rightHold) {
      reasons.warnings.push({
        ...issue('tap-hold',
          '轻点绑定 ' + left.id + ' 与按住绑定 ' + right.id + ' 共用同一组合：释放早于 ' + threshold +
          ' 毫秒阈值按轻点处理并可继续较长组合，持续按住达到阈值只触发按住动作；同一次物理按压不会产生两个最终动作',
          [left.id, right.id]),
        scopes,
      });
    } else if (leftHold) {
      reasons.blockers.push({
        ...issue('hold-collision',
          '按住绑定 ' + left.id + ' 与 ' + right.id + ' 无法共存：同一场景的同一组合只能有一个按住动作，' +
          '否则一次物理按压达到阈值时无法确定唯一最终动作',
          [left.id, right.id]),
        scopes,
      });
    } else {
      reasons.blockers.push({
        ...issue('collision', '同一场景的完整序列只能触发一个动作', [left.id, right.id]),
        scopes,
      });
    }
  } else if (leftHold) {
    reasons.warnings.push({
      ...issue('hold-prefix',
        '按住绑定 ' + left.id + ' 是较长序列 ' + right.id + ' 的首键：按住动作一旦在阈值处成立，待定的轻点序列会取消，' +
        '后续键不能完成 ' + right.id + '，但该键仍可匹配自己的独立绑定',
        [left.id, right.id]),
      scopes,
    });
  } else {
    reasons.warnings.push({
      ...issue('prefix', '较短序列要等待后续组合或超时', [left.id, right.id]),
      scopes,
    });
  }
}

function checkIndex(node, parentEntries, reasons, threshold) {
  for (let index = 0; index < node.entries.length; index++) {
    const entry = node.entries[index];
    for (const peer of node.entries.slice(index + 1)) {
      compareEntries(entry, peer, 'same', reasons, threshold);
    }
    for (const parent of parentEntries) {
      compareEntries(parent, entry, 'prefix', reasons, threshold);
    }
  }
  for (const child of node.next.values()) {
    checkIndex(child, parentEntries.concat(node.entries), reasons, threshold);
  }
}

function readHoldThreshold(input, reasons) {
  const { value } = readThresholdInput(input);
  if (value === undefined) return { value: DEFAULT_HOLD_THRESHOLD, explicit: false };
  if (value === null || !Number.isInteger(value) || value < HOLD_THRESHOLD_MIN || value > HOLD_THRESHOLD_MAX) {
    reasons.blockers.push(issue('hold-threshold', '按住判定阈值须为 ' + HOLD_THRESHOLD_MIN + ' 到 ' + HOLD_THRESHOLD_MAX + ' 毫秒的整数'));
    return { value: DEFAULT_HOLD_THRESHOLD, explicit: true };
  }
  return { value, explicit: true };
}

export function inspectDraft(input) {
  const reasons = { blockers: [], warnings: [] };
  const device = getDevice(input?.device);
  if (!device) reasons.blockers.push(issue('device', '请选择已登记的物理配列'));
  const gap = input?.gap;
  if (!Number.isInteger(gap) || gap < 200 || gap > 2000) {
    reasons.blockers.push(issue('gap', '组合等待时间为 200 到 2000 毫秒'));
  }
  const threshold = readHoldThreshold(input, reasons);
  if (!Array.isArray(input?.bindings) || input.bindings.length > 600) {
    reasons.blockers.push(issue('bindings', '请提交不超过 600 项的绑定列表'));
    return { ...reasons, profile: null };
  }
  if (!device) return { ...reasons, profile: null };
  const seen = new Set();
  const bindings = [];
  for (const [index, candidate] of input.bindings.entries()) {
    try {
      bindings.push(readBinding(candidate, device, seen, index));
    } catch (error) {
      if (!(error instanceof MappingError)) throw error;
      const row = typeof candidate?.id === 'string' ? candidate.id.slice(0, 48) : '#' + (index + 1);
      reasons.blockers.push(issue(error.code, error.message, [row]));
    }
  }
  checkIndex(buildIndex(bindings), [], reasons, threshold.value);
  const profile = { device: device.id, gap, bindings };
  // 阈值缺省时由试按引擎使用内置默认值；显式填写且合法时才写入快照，保持旧档案形状。
  if (threshold.explicit) profile.holdThreshold = threshold.value;
  return {
    ...reasons,
    profile,
  };
}

export function describeChanges(previous, next) {
  const before = new Map(previous.bindings.map(binding => [binding.id, binding]));
  const after = new Map(next.bindings.map(binding => [binding.id, binding]));
  const added = [];
  const removed = [];
  const changed = [];
  const fields = ['action', 'scope', 'sequence', 'trigger'];
  for (const [id, binding] of after) {
    const prior = before.get(id);
    if (!prior) {
      added.push(id);
      continue;
    }
    const differences = fields.filter(field => JSON.stringify(prior[field]) !== JSON.stringify(binding[field]));
    if (differences.length) changed.push({ id, fields: differences });
  }
  for (const id of before.keys()) {
    if (!after.has(id)) removed.push(id);
  }
  return {
    added,
    removed,
    changed,
    device: previous.device !== next.device,
    gap: previous.gap !== next.gap,
  };
}

export function changesMatter(changes) {
  return Boolean(changes.device || changes.gap || changes.added.length ||
    changes.removed.length || changes.changed.length);
}
