import { allowedScope, getDevice, hasScope } from './devices.js';
import { buildIndex, MappingError, readStroke, DEFAULT_HOLD_THRESHOLD } from './bindings.js';

const isActiveScope = value => hasScope(value) && value !== 'all';

function prepareEvents(events, device) {
  if (!Array.isArray(events) || events.length > 180) {
    throw new MappingError('events', '试按可包含至多 180 个事件');
  }
  let previous = 0;
  return events.map(event => {
    if (!Number.isSafeInteger(event?.time) || event.time < previous || event.time > 86400000) {
      throw new MappingError('event-time', '试按时间须为非递减的毫秒数且在一天内');
    }
    previous = event.time;
    const repeatFlag = event.repeat === undefined ? false : event.repeat;
    if (typeof repeatFlag !== 'boolean') {
      throw new MappingError('repeat', '重复按键标志须为布尔值');
    }
    switch (event.type) {
      case 'key': {
        // 兼容 `key` 事件携带 phase: down/up 的写法。
        if (event.phase === 'down' || event.phase === 'press') {
          return { time: event.time, type: 'down', stroke: readStroke(event.stroke, device), repeat: repeatFlag };
        }
        if (event.phase === 'up' || event.phase === 'release') {
          return { time: event.time, type: 'up', stroke: readStroke(event.stroke, device) };
        }
        if (event.phase !== undefined && event.phase !== 'press' && event.phase !== 'tap') {
          throw new MappingError('event-phase', '按键阶段只支持 down 或 up');
        }
        return { time: event.time, type: 'key', stroke: readStroke(event.stroke, device), repeat: repeatFlag };
      }
      case 'down':
      case 'press':
        return { time: event.time, type: 'down', stroke: readStroke(event.stroke, device), repeat: repeatFlag };
      case 'up':
      case 'release':
        return { time: event.time, type: 'up', stroke: readStroke(event.stroke, device) };
      case 'scope':
        if (!isActiveScope(event.scope)) throw new MappingError('event-scope', '试按需要明确的工作场景');
        return { time: event.time, type: 'scope', scope: event.scope };
      case 'wait':
      case 'cancel':
        return { time: event.time, type: event.type };
      default:
        throw new MappingError('event-type', '试按事件类型不受支持');
    }
  });
}

function activeIndex(profile, scope) {
  return buildIndex(profile.bindings.filter(binding => allowedScope(binding.scope, scope)));
}

function holdThresholdOf(profile) {
  const value = profile?.holdThreshold;
  if (Number.isInteger(value) && value >= 100 && value <= 2000) return value;
  return DEFAULT_HOLD_THRESHOLD;
}

export function runTrial(profile, selection) {
  const firstScope = selection?.scope;
  if (!isActiveScope(firstScope)) throw new MappingError('initial-scope', '请选择试按起始场景');
  const events = prepareEvents(selection.events, getDevice(profile.device));
  const threshold = holdThresholdOf(profile);
  const report = { outcomes: [], presses: [], pending: null, finalScope: firstScope, clock: 0 };
  let root = activeIndex(profile, firstScope);
  let node = root;
  let remembered = null;
  let path = [];
  let expires = null;
  // 当前仍未释放的物理按压，按规范化组合键索引；释放或场景/取消结束后移除，
  // 之后同一组合的新 down 是一次新的物理按压。
  const activeGestures = new Map();

  function clear() {
    node = root;
    remembered = null;
    path = [];
    expires = null;
  }

  function emit(binding, time, reason) {
    report.outcomes.push({
      type: 'action',
      time,
      reason,
      binding: binding.id,
      action: binding.action,
      scope: report.finalScope,
      sequence: binding.sequence,
      trigger: binding.trigger === 'hold' ? 'hold' : 'tap',
    });
  }

  function discard(time, reason, sequence = path) {
    if (sequence.length) {
      report.outcomes.push({ type: 'discard', time, reason, sequence: sequence.slice(), scope: report.finalScope });
    }
  }

  function gapExpire() {
    if (remembered) emit(remembered, expires, 'timeout');
    else discard(expires, 'timeout');
    clear();
  }

  function fireHold(gesture, at) {
    gesture.status = 'hold';
    gesture.firedAt = at;
    gesture.record.verdict = 'hold';
    gesture.record.firedAt = at;
    // 按住动作成立：本次按压带入的轻点待定序列被取代，不能再产生轻点动作。
    const clearedPath = path.slice();
    if (clearedPath.length) discard(at, 'hold-superseded', clearedPath);
    clear();
    for (const stroke of clearedPath) {
      const other = activeGestures.get(stroke);
      if (other && other !== gesture && other.status === 'active') {
        other.status = 'superseded';
        other.record.verdict = 'cancelled';
      }
    }
    emit(gesture.hold, at, 'hold-threshold');
  }

  // 按截止时刻顺序处理两类定时器；同一时刻按住阈值优先，确保一次物理按压只落一个动作。
  function advance(time) {
    for (;;) {
      const dueHolds = [];
      for (const gesture of [...activeGestures.values()]) {
        if (gesture.status === 'active' && gesture.hold && gesture.downTime + threshold <= time) {
          dueHolds.push({ at: gesture.downTime + threshold, gesture });
        }
      }
      const dueGap = expires !== null && expires <= time ? [{ at: expires }] : [];
      const next = dueHolds.concat(dueGap).sort((left, right) => left.at - right.at)[0];
      if (!next) return;
      if (next.gesture) fireHold(next.gesture, next.at);
      else gapExpire();
    }
  }

  // 旧版原子 key 事件保持原有逐字语义：不涉及按压时长与按住仲裁。
  function processKey(event) {
    if (event.repeat) return;
    const { time, stroke } = event;
    let next = node.next.get(stroke);
    if (!next && path.length) {
      if (remembered) emit(remembered, time, 'different-key');
      else discard(time, 'different-key');
      clear();
      next = root.next.get(stroke);
    }
    if (!next) {
      report.outcomes.push({ type: 'unmatched', time, stroke, scope: report.finalScope });
      return;
    }
    node = next;
    path.push(stroke);
    if (node.entries.length) remembered = node.entries[0];
    if (node.next.size) {
      expires = time + profile.gap;
      return;
    }
    emit(remembered, time, 'complete');
    clear();
  }

  function processDown(event) {
    const { time, stroke } = event;
    const current = activeGestures.get(stroke);
    // 系统重复按下（repeat）或同一按压未释放时的重复 down 都不得另起一次动作。
    if (event.repeat || current) {
      if (current) {
        current.repeats += 1;
        current.record.repeats = current.repeats;
      }
      return;
    }
    const record = {
      stroke,
      down: time,
      up: null,
      duration: null,
      repeats: 0,
      verdict: 'active',
      binding: null,
      action: null,
      firedAt: null,
    };
    const gesture = {
      stroke,
      downTime: time,
      upTime: null,
      repeats: 0,
      status: 'active',
      hold: null,
      tapTerminal: null,
      record,
    };
    activeGestures.set(stroke, gesture);
    report.presses.push(record);

    let next = node.next.get(stroke);
    if (!next && path.length) {
      if (remembered) emit(remembered, time, 'different-key');
      else discard(time, 'different-key');
      clear();
      next = root.next.get(stroke);
    }
    if (!next) {
      report.outcomes.push({ type: 'unmatched', time, stroke, scope: report.finalScope });
      gesture.status = 'unmatched';
      record.verdict = 'unmatched';
      return;
    }

    node = next;
    path.push(stroke);
    const tapEntries = node.entries.filter(binding => binding.trigger !== 'hold');
    const holdEntries = node.entries.filter(binding => binding.trigger === 'hold');
    gesture.hold = holdEntries[0] ?? null;
    if (gesture.hold) {
      record.binding = gesture.hold.id;
      record.action = gesture.hold.action;
    }
    remembered = tapEntries[0] ?? null;

    if (node.next.size) {
      expires = time + profile.gap;
      return;
    }
    // 叶子节点：只有轻点条目时按下即完成（与旧 key 路径一致）。
    if (tapEntries.length && !holdEntries.length) {
      emit(remembered, time, 'complete');
      clear();
      gesture.status = 'tap';
      record.verdict = 'tap';
      return;
    }
    // 同节点同时存在轻点与按住：本次物理按压交由时长仲裁，轻点终端延迟到释放。
    if (tapEntries.length && holdEntries.length) {
      gesture.tapTerminal = tapEntries[0];
      expires = null;
      return;
    }
    // 仅有按住条目：短按不产生动作，达到阈值才由 advance 触发。
    expires = null;
  }

  function processUp(event) {
    const { time, stroke } = event;
    const gesture = activeGestures.get(stroke);
    if (!gesture) {
      report.presses.push({
        stroke, down: null, up: time, duration: null, repeats: 0,
        verdict: 'orphan-up', binding: null, action: null, firedAt: null,
      });
      return;
    }
    gesture.upTime = time;
    gesture.record.up = time;
    gesture.record.duration = time - gesture.downTime;
    activeGestures.delete(stroke);
    if (gesture.status === 'hold') {
      gesture.record.verdict = 'hold';
      return;
    }
    if (gesture.status === 'cancelled' || gesture.status === 'superseded' ||
        gesture.status === 'unmatched' || gesture.status === 'tap') {
      return;
    }
    // 能走到释放且阈值检查未触发，说明释放早于阈值相遇点：这是一次轻点。
    gesture.status = 'tap';
    gesture.record.verdict = 'tap';
    if (gesture.tapTerminal) {
      emit(gesture.tapTerminal, time, 'complete');
      clear();
    }
  }

  function cancelGestures(verdict) {
    for (const gesture of [...activeGestures.values()]) {
      gesture.status = 'cancelled';
      gesture.record.verdict = verdict;
    }
    activeGestures.clear();
  }

  for (const event of events) {
    advance(event.time);
    report.clock = event.time;
    switch (event.type) {
      case 'scope':
        if (event.scope !== report.finalScope) {
          discard(event.time, 'scope');
          report.finalScope = event.scope;
          root = activeIndex(profile, event.scope);
          clear();
          // 场景切换取消未成立的物理按压仲裁，旧场景的按住不能带到新场景。
          cancelGestures('cancelled');
        }
        break;
      case 'cancel':
        discard(event.time, 'cancel');
        clear();
        cancelGestures('cancelled');
        break;
      case 'key':
        processKey(event);
        break;
      case 'down':
        processDown(event);
        break;
      case 'up':
        processUp(event);
        break;
    }
  }

  if (path.length) {
    report.pending = { sequence: path, expires, action: remembered?.action ?? null };
  }
  for (const gesture of activeGestures.values()) {
    if (gesture.status === 'active') {
      gesture.record.verdict = gesture.hold ? 'held' : 'active';
    }
  }
  return report;
}
