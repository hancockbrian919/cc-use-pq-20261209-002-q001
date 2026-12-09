import { button, heading, keySequence, localDate, node, table } from './dom.js';

function triggerBadge(binding) {
  const hold = binding.trigger === 'hold';
  return node('span', {
    className: 'trigger-badge ' + (hold ? 'is-hold' : 'is-tap'),
    title: hold ? '持续按住达到阈值后触发' : '按下并释放的轻点触发',
  }, hold ? '按住' : '轻点');
}

export async function renderOverview(context) {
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
