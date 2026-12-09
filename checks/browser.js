import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const defaultExecutable = '/ms-playwright/chromium-1194/chrome-linux/chrome';

export function launchBrowser() {
  return chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE ?? defaultExecutable,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
}

async function viewReady(page, view) {
  await page.waitForFunction(
      name => document.querySelector('#view [role=alert]') ||
      (document.querySelector('#view')?.dataset.view === name && document.querySelector('#status').textContent === ''),
    view,
  );
  assert.equal(await page.locator('#view [role=alert]').count(), 0, await page.locator('#view').innerText());
}

async function browserSample(page, cdp, view) {
  const client = await page.evaluate(name => {
    const view = document.querySelector('#view');
    const bounds = view.getBoundingClientRect();
    return {
      resources: performance.getEntriesByType('resource').map(entry => ({
        path: new URL(entry.name).pathname,
        transfer: entry.transferSize,
        decoded: entry.decodedBodySize,
      })),
      mark: performance.getEntriesByName('workbench:' + name + ':ready').at(-1)?.startTime,
      layout: { width: bounds.width, height: bounds.height, view: view.dataset.view },
    };
  }, view);
  const { metrics } = await cdp.send('Performance.getMetrics');
  const duration = name => Math.round((metrics.find(metric => metric.name === name)?.value ?? 0) * 1000);
  const scripts = client.resources.filter(entry => entry.path.endsWith('.js') && entry.path.startsWith('/bundles/'));
  return {
    ...client,
    scripts,
    jsBytes: scripts.reduce((sum, script) => sum + script.transfer, 0),
    scriptMs: duration('ScriptDuration'),
    layoutMs: duration('LayoutDuration'),
    taskMs: duration('TaskDuration'),
  };
}

export async function inspectJourney(browser, origin, delivery, width = 1200) {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  try {
    const page = await context.newPage();
    const faults = [];
    page.on('pageerror', error => faults.push(error.message));
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });

    await page.goto(origin + '/?delivery=' + delivery);
    await viewReady(page, 'overview');
    const initial = await browserSample(page, cdp, 'overview');
    const overview = await page.locator('#view tbody').first().innerText();
    await page.getByRole('button', { name: '编辑绑定' }).click();
    await viewReady(page, 'editor');
    const editor = await browserSample(page, cdp, 'editor');

    const sequence = page.getByLabel('序列 heading', { exact: true });
    await sequence.fill('Control+KeyK KeyY');
    await page.getByRole('button', { name: '校验变更' }).click();
    await page.getByText('0 项新增 · 1 项修改 · 0 项删除').waitFor();
    const preview = await page.locator('#review-result').innerText();
    await page.getByRole('button', { name: '试按当前草稿' }).click();
    await viewReady(page, 'trial');
    const trial = await browserSample(page, cdp, 'trial');

    await page.getByRole('textbox', { name: '试按序列' }).fill('0 Control+KeyK\n120 KeyY');
    await page.getByRole('button', { name: '回放试按' }).click();
    await page.locator('#trial-result').getByText('插入标题').waitFor();
    const result = await page.locator('#trial-result').innerText();
    assert.deepEqual(faults, []);
    return { initial, editor, trial, business: { overview, preview, result } };
  } finally {
    await context.close();
  }
}

function newlyLoaded(earlier, current) {
  const earlierPaths = new Set(earlier.scripts.map(script => script.path));
  return current.scripts.filter(script => !earlierPaths.has(script.path)).map(script => script.path);
}

export function verifyParity(full, split) {
  assert.deepEqual(full.business, split.business);
  assert.equal(full.initial.layout.width, split.initial.layout.width);
  assert.equal(full.initial.layout.height, split.initial.layout.height);
  assert.equal(full.initial.scripts.length, 1);
  assert.equal(split.initial.scripts.length, 1);
  assert.ok(split.initial.jsBytes > 0 && split.initial.jsBytes < full.initial.jsBytes * 0.66);
  // 按需发布的正式配置：Chromium 冷启动到可查看（概览就绪）只传输入口脚本，上限 12 KiB。
  assert.ok(
    split.initial.jsBytes <= 12 * 1024,
    'split 冷启动入口脚本传输 ' + split.initial.jsBytes + ' 字节，超过 12 KiB 上限',
  );
  assert.deepEqual(newlyLoaded(full.initial, full.trial), []);
  assert.ok(newlyLoaded(split.initial, split.editor).some(path => path.includes('/editor-')));
  assert.ok(newlyLoaded(split.editor, split.trial).some(path => path.includes('/trial-view-')));
  assert.ok(!split.editor.scripts.some(script => script.path.includes('/trial-view-')));
  for (const stage of [full.initial, full.editor, full.trial, split.initial, split.editor, split.trial]) {
    assert.ok(Number.isFinite(stage.mark) && stage.mark > 0);
    assert.ok(stage.layout.height > 0);
  }
}

function summarizeTrialReport(report) {
  return {
    finalScope: report.finalScope,
    actions: report.outcomes
      .filter(outcome => outcome.type === 'action')
      .map(outcome => [outcome.binding, outcome.action, outcome.time, outcome.reason, outcome.trigger ?? 'tap']),
    discards: report.outcomes
      .filter(outcome => outcome.type === 'discard')
      .map(outcome => [outcome.time, outcome.reason, outcome.sequence]),
    presses: (report.presses ?? []).map(press => [
      press.stroke, press.down, press.up, press.duration, press.verdict, press.repeats, press.binding,
    ]),
    pending: report.pending ? [report.pending.sequence, report.pending.expires, report.pending.action] : null,
  };
}

const holdScenarios = {
  shortTapHeading: [
    '0 down Control+KeyK',
    '120 up Control+KeyK',
    '180 down KeyY',
    '220 up KeyY',
  ].join('\n'),
  beforeThreshold: [
    '0 down Control+KeyK',
    '299 up Control+KeyK',
    '600 wait',
  ].join('\n'),
  atThreshold: [
    '0 down Control+KeyK',
    '300 wait',
    '360 up Control+KeyK',
  ].join('\n'),
  repeats: [
    '0 down Control+KeyK',
    '100 down Control+KeyK repeat',
    '200 down Control+KeyK repeat',
    '260 down Control+KeyK',
    '420 up Control+KeyK',
    '700 wait',
  ].join('\n'),
  continueAfterHold: [
    '0 down Control+KeyK',
    '320 wait',
    '400 down KeyT',
    '430 up KeyT',
    '470 up Control+KeyK',
  ].join('\n'),
  scopeSwitch: [
    '0 down Control+KeyK',
    '100 @layout',
    '230 down Control+KeyK',
    '900 wait',
  ].join('\n'),
};

export async function inspectHoldJourney(browser, origin, delivery, headVersion) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
  try {
    const page = await context.newPage();
    const faults = [];
    page.on('pageerror', error => faults.push(error.message));
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });

    await page.goto(origin + '/?delivery=' + delivery);
    await viewReady(page, 'overview');

    // 编辑器中已发布的按住配置可见、可改；新增无法共存的按住行时校验给出原因。
    await page.getByRole('button', { name: '编辑绑定' }).click();
    await viewReady(page, 'editor');
    const holdTrigger = page.getByLabel('触发方式 hold-preview', { exact: true });
    await holdTrigger.waitFor({ timeout: 15000 });
    assert.equal(await holdTrigger.inputValue(), 'hold');
    const thresholdInput = page.getByLabel('按住阈值毫秒', { exact: true });
    assert.equal(await thresholdInput.inputValue(), '300');

    await page.getByRole('button', { name: '添加绑定' }).click();
    await page.getByLabel('触发方式 custom-1', { exact: true }).selectOption('hold');
    await page.getByLabel('序列 custom-1', { exact: true }).fill('Control+KeyK');
    await page.getByLabel('动作 custom-1', { exact: true }).selectOption({ label: '预览版面' });
    await page.getByRole('button', { name: '校验变更' }).click();
    const review = page.locator('#review-result');
    await review.getByText('无法共存').waitFor({ timeout: 15000 });
    const editorReview = await review.innerText();
    assert.ok(editorReview.includes('hold-preview') && editorReview.includes('custom-1'), editorReview);
    assert.ok(editorReview.includes('同一物理按压') || editorReview.includes('一个按住动作'), editorReview);

    // 试按：结构化回放六组阈值/重复/继续键/场景样本。
    await page.getByRole('button', { name: '试按回放' }).click();
    await viewReady(page, 'trial');
    const source = page.getByLabel('试按来源', { exact: true });
    await source.selectOption(String(headVersion));
    const textarea = page.getByRole('textbox', { name: '试按序列' });
    const launch = page.getByRole('button', { name: '回放试按' });

    async function replay(name, text) {
      await textarea.fill(text);
      const previousSeq = await page.evaluate(() => window.__workbenchTrialSeq ?? 0);
      await launch.click();
      await page.waitForFunction(
        seq => (window.__workbenchTrialSeq ?? 0) > seq,
        previousSeq,
        { timeout: 15000 },
      );
      await page.locator('#trial-result').waitFor();
      const report = await page.evaluate(() => window.__workbenchTrialReport);
      const summary = summarizeTrialReport(report);
      assert.deepEqual(faults, []);
      return { name, summary };
    }

    const crafted = {};
    for (const [name, text] of Object.entries(holdScenarios)) {
      const result = await replay(name, text);
      crafted[name] = result.summary;
    }

    // 真实键盘录入：按住 K 越过阈值，期间注入系统重复事件，再回放录制结果。
    await textarea.fill('');
    await page.getByRole('button', { name: '开始录入' }).click();
    await page.locator('#record-status').filter({ hasText: '录入中' }).waitFor({ timeout: 5000 });
    assert.equal(await page.locator('.recorder').getAttribute('data-recording'), 'true');
    await page.keyboard.down('Control');
    await page.waitForTimeout(80);
    await page.keyboard.down('k');
    await page.waitForTimeout(450);
    await page.evaluate(() => {
      for (let index = 0; index < 3; index += 1) {
        window.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'k', code: 'KeyK', ctrlKey: true, repeat: true, bubbles: true,
        }));
      }
    });
    await page.waitForTimeout(80);
    await page.keyboard.up('k');
    await page.waitForTimeout(40);
    await page.keyboard.up('Control');
    await page.getByRole('button', { name: '停止录入' }).click();
    await page.locator('#record-status').filter({ hasText: '已录入' }).waitFor({ timeout: 5000 });
    const recordedText = await textarea.inputValue();
    assert.ok(recordedText.includes('down Control+KeyK'), recordedText);
    assert.ok(recordedText.includes('up Control+KeyK'), recordedText);
    assert.ok(recordedText.includes('repeat'), recordedText);
    const recordLines = recordedText.split('\n').filter(Boolean).length;
    assert.ok(recordLines >= 5, recordedText);

    const liveSeq = await page.evaluate(() => window.__workbenchTrialSeq ?? 0);
    await launch.click();
    await page.waitForFunction(seq => (window.__workbenchTrialSeq ?? 0) > seq, liveSeq, { timeout: 15000 });
    const liveReport = await page.evaluate(() => window.__workbenchTrialReport);
    const live = summarizeTrialReport(liveReport);
    assert.equal(live.actions.length, 1, JSON.stringify(live));
    assert.equal(live.actions[0][0], 'hold-preview');
    assert.equal(live.actions[0][3], 'hold-threshold');
    assert.equal(live.presses[0][4], 'hold');
    assert.ok(live.presses[0][5] >= 3, JSON.stringify(live.presses));

    // 录入区的按放行在页面上可见，供人工检查。
    const visibleLog = await page.locator('.record-log .record-line').count();
    assert.ok(visibleLog >= 5);
    assert.deepEqual(faults, []);

    return {
      delivery,
      faults,
      editor: { reviewHasConflict: editorReview.includes('无法共存'), reviewRows: ['hold-preview', 'custom-1'].every(id => editorReview.includes(id)) },
      crafted,
      live: {
        actionKeys: live.actions.map(row => [row[0], row[1], row[3], row[4]]),
        pressVerdicts: live.presses.map(row => [row[0], row[4], row[5], row[6]]),
        recordLines,
        recordedMarkers: {
          down: recordedText.includes('down Control+KeyK'),
          up: recordedText.includes('up Control+KeyK'),
          repeat: recordedText.includes('repeat'),
        },
        visibleLog,
      },
    };
  } finally {
    await context.close();
  }
}

export function verifyHoldParity(full, split) {
  assert.deepEqual(split.faults, []);
  assert.deepEqual(full.faults, []);
  assert.deepEqual(full.editor, split.editor);
  assert.deepEqual(full.crafted, split.crafted);
  assert.deepEqual(full.live.actionKeys, split.live.actionKeys);
  assert.deepEqual(full.live.pressVerdicts, split.live.pressVerdicts);
  assert.deepEqual(full.live.recordedMarkers, split.live.recordedMarkers);
  assert.ok(full.live.recordLines >= 5 && split.live.recordLines >= 5);
  assert.ok(full.live.visibleLog >= 5 && split.live.visibleLog >= 5);
  // 关键业务断言在两种实际构建上都成立。
  assert.deepEqual(full.crafted.shortTapHeading.actions.map(row => [row[0], row[1], row[2]]), [['heading', 'insert-title', 180]]);
  assert.deepEqual(full.crafted.beforeThreshold.actions.map(row => [row[0], row[2]]), [['notes', 550]]);
  assert.deepEqual(full.crafted.atThreshold.actions.map(row => [row[0], row[2], row[3]]), [['hold-preview', 300, 'hold-threshold']]);
  assert.equal(full.crafted.repeats.actions.length, 1);
  assert.equal(full.crafted.repeats.presses[0][5], 3);
  assert.deepEqual(full.crafted.continueAfterHold.actions.map(row => row[0]), ['hold-preview', 't-continue']);
  assert.deepEqual(full.crafted.scopeSwitch.actions.map(row => [row[0], row[1], row[2]]), [['layout', 'page-preview', 780]]);
}
