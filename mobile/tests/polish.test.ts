import test from 'node:test';
import assert from 'node:assert/strict';
import {
  translator,
  viewLabel,
  views,
  modeLabel,
  itemCount,
  shortDate,
  errorText,
  tagLabel,
  localized,
} from '../src/i18n';
import { quickPrompts, initialColumn, weights, type Item } from '../src/model';
import { rankItems, defaults } from '../src/discovery';

const en = translator('en-US'),
  zh = translator('zh-CN');
test('both base prompts persist and optional prompts are scoped to the active material', () => {
  const scope = { ids: ['id'], label: 'Test' };
  const base = ['Main claims & evidence', 'Limitations & counterpoints'];
  assert.deepEqual(quickPrompts(scope, undefined, en), base);
  assert.deepEqual(
    quickPrompts(scope, { medium: 'article', url: 'https://github.com/acme/pkg/releases/tag/v2' }, en),
    [...base, 'Upgrade checklist'],
  );
  assert.deepEqual(quickPrompts(scope, { medium: 'article' }, en), base);
  for (const medium of ['video', 'audio'] as const)
    assert.deepEqual(quickPrompts(scope, { medium, platform: 'bilibili' }, en), [
      ...base,
      'Key timestamps & takeaways',
    ]);
  for (const medium of ['paper', 'document'] as const)
    assert.deepEqual(quickPrompts(scope, { medium }, en), [...base, 'Research evidence']);
  assert.deepEqual(quickPrompts({ ...scope, kind: 'venue' }, undefined, en), [
    ...base,
    'Research evidence',
  ]);
  assert.deepEqual(quickPrompts(scope, { medium: 'article', platform: 'github' }, en), [
    ...base,
    'Upgrade checklist',
  ]);
  assert.deepEqual(quickPrompts(scope, { medium: 'video' }, zh), [
    '总结核心观点与依据',
    '有哪些局限或不同意见？',
    '提炼关键时间点与结论',
  ]);
});
test('localized views, metadata, cached provenance and sync messages switch without rewriting records', () => {
  assert.deepEqual(
    views.map((v) => viewLabel(v, en)),
    ['Today', 'All', 'Videos', 'Papers', 'Articles', 'Audio'],
  );
  assert.equal(modeLabel('双语对照', en), 'Bilingual');
  assert.equal(itemCount(7, zh), '7 项');
  assert.equal(itemCount(7, en), '7 items');
  assert.equal(itemCount(1, en), '1 item');
  const date = new Date(2026, 11, 25, 12).toISOString();
  assert.equal(shortDate(date, 'zh-CN'), '12-25');
  assert.equal(shortDate(date, 'en-US'), 'Dec 25');
  const tag = {
    who: '桌面 Codex + Google Translate',
    scope: '第 6 页 · 无提取文本',
    origin: '本机缓存',
  };
  assert.equal(
    tagLabel(tag, en),
    'Desktop Codex + Google Translate · Page 6 · No extracted text · Local cache',
  );
  assert.equal(tagLabel(tag, zh), [tag.who, tag.scope, tag.origin].join(' · '));
  assert.equal(errorText(Error('设备已撤销，请重新配对'), en), 'Device revoked. Pair again.');
  assert.equal(localized('离线或源不可用 · 浏览缓存', en), 'Offline or unavailable · Viewing cache');
  assert.equal(
    localized('桌面休眠或网络不可用 · 待重连', en),
    'Desktop asleep or offline · Reconnecting',
  );
  assert.equal(localized('已更新 3 个源 · 12:30', en), '3 feeds updated · 12:30');
  assert.equal(weights([45, 30, 25], en), 'D .45 · R .30 · N .25');
  assert.equal(initialColumn(360), 1);
  assert.equal(initialColumn(429), 1);
  assert.equal(initialColumn(430), 0);
});
test('Discover scores come from the tuner and preserve filter reasons', () => {
  const item: Item = {
    medium: 'article',
    title: 'AI',
    id: 'a',
    sourceId: 's',
    url: 'https://example.com/',
    summaryText: '',
    revision: 1,
    publishedAt: '2026-12-25T00:00:00Z',
    contentMd: 'x'.repeat(900),
  };
  const time = Date.parse(item.publishedAt);
  const rows = rankItems(
    [item, { ...item, isRead: true, id: 'b', sourceId: 'other' }],
    [{ id: 'h', title: 'Hub', sourceIds: ['s'] }],
    { ...defaults, hub: 'h' },
    time,
  );
  assert.equal(rows[0].score.toFixed(3), '0.775');
  assert.equal(rows[0].filtered, false);
  assert.equal(rows[1].filtered, true);
  assert.equal(localized(rows[1].why!, en), 'Outside the selected topic');
  assert.equal(rankItems([item], [], { ...defaults, values: [100, 0, 0] }, time)[0].score, 0.5);
});
