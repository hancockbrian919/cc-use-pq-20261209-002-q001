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

export function parseTrialText(value) {
  if (typeof value !== 'string') throw new Error('试按事件需要文本');
  const events = [];
  for (const [index, line] of value.split('\n').entries()) {
    if (line.trim()) events.push(parseLine(line, index));
  }
  return events;
}
