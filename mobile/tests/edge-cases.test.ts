import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { type Delta, Store } from '../src/db/store';
import * as i18n from '../src/i18n';
import * as library from '../src/library';
import type { Item } from '../src/model';
import { local } from './local';
import { all, get, mount } from './motionHarness';

const empty: Delta = {
  items: [],
  sources: [],
  hubs: [],
  briefings: [],
  playback: [],
  tombstones: [],
  nextCursor: 0,
};
const episode: Item = {
  id: 'episode',
  url: 'https://example.org/episode',
  medium: 'audio',
  title: 'Episode',
  mediaUrl: 'https://example.org/episode.mp3',
  revision: 1,
  summaryText: 'Show notes',
  publishedAt: '2026-12-24',
};
const removed = { ...empty, tombstones: [{ entity: 'items', id: episode.id }] };
const ui = 'src/components/ui';

test('Reader saves a late digest without replacing or reopening the sheet', async () => {
  for (const action of ['replace', 'close', 'closing', 'open and close', 'leave', 'current']) {
    const sheets = mount(ui, 'useSheets');
    const state = () => sheets.render() as unknown as Record<string, any>;
    // Start the dock action from a fresh empty generation after using a sheet.
    state().show('Previous');
    state().finishClose(state().sheetId);
    if (action === 'close' || action === 'closing') state().show('Owner');
    const owner = state();
    const store = local();
    const article = { ...episode, medium: 'article' as const };
    store.putItem(article);
    const result = {
      text: 'Generated digest',
      tag: { who: 'Model', scope: '正文', origin: '桌面实时' },
    };
    const pending = Promise.withResolvers<typeof result>();
    const reader = mount('src/components/Reader', 'Reader', {
      ...owner,
      store,
      generate: () => pending.promise,
      run: async (fn: () => Promise<void>) => {
        await fn();
        return true;
      },
    });
    const tree = reader.render({ item: article, initial: -1, page: 0, hidden: false });
    const finish = all(tree, 'DockButton')
      .find((b) => b.label === 'Summary')!
      .action();
    if (action === 'replace')
      all(tree, 'DockButton')
        .find((b) => b.label === 'Style')!
        .action();
    if (action === 'close') owner.finishClose(owner.sheetId);
    if (action === 'closing') {
      owner.closeRef.current = () => {};
      owner.close(owner.sheetId);
    }
    if (action === 'open and close') {
      state().show('Appearance');
      state().finishClose(state().sheetId);
    }
    if (action === 'leave') reader.unmount();
    const before = state();
    store.change(article.id, 'isStarred', true);
    pending.resolve(result);
    await finish;
    const saved = store.get(article.id)!;
    assert.equal(saved.aiDigestMd, result.text, action);
    assert.equal(saved.digestTag?.origin, '本机缓存');
    assert.equal(saved.isStarred, true);
    if (action === 'current') {
      assert.equal(state().sheet.props.title, 'Summary');
    } else {
      assert.equal(state().sheetId, before.sheetId, action);
      assert.equal(state().sheet, before.sheet, action);
      if (action === 'replace') assert.equal(state().sheet.type, 'Appearance');
    }
  }
});

test('late checkpoints and sibling edits after an item tombstone do not mutate SQLite or the outbox', () => {
  const store = local();
  const sample = { itemId: episode.id, partId: '', positionSec: 12, durationSec: 360, sequence: 1 };
  // Playback and items may arrive on different snapshot pages.
  store.merge({ ...empty, playback: [sample] });
  store.merge({ ...empty, items: [episode] });
  assert.equal(store.progress(episode.id)?.positionSec, 12);
  store.merge(removed);
  assert.equal(store.get(episode.id), undefined);
  const before = store.db.getAllSync('SELECT * FROM sessions');
  store.checkpoint({ ...sample, sequence: 2, positionSec: 20 });
  store.checkpoint({ ...sample, partId: 'p2', resolveConflict: true });
  store.change(episode.id, 'isRead', true);
  store.mergeDetail(episode);
  assert.equal(
    store.translation(episode, 'en-US', {
      blocks: [],
      provenance: { who: 'Model', scope: '正文', origin: '桌面实时' },
    }),
    undefined,
  );
  assert.equal(store.get(episode.id), undefined);
  assert.equal(store.progress(episode.id)?.positionSec, 12);
  assert.equal(store.progress(episode.id, 'p2'), undefined);
  assert.deepEqual(store.db.getAllSync('SELECT * FROM sessions'), before);
  assert.deepEqual(store.pending(), []);
});

test('a committed sync deletion clears active audio and cannot restart a loading episode', async () => {
  for (const phase of ['resolving', 'loading', 'playing']) {
    const store = local();
    const other = { ...episode, id: 'other', url: 'https://example.org/other' };
    store.merge({ ...empty, items: [episode, other] });
    const pending = Promise.withResolvers<string>();
    const events: string[] = [];
    type Handler = (s: { isLoaded: boolean; playing: boolean; didJustFinish?: boolean }) => void;
    const listeners = new Set<Handler>();
    const audio = {
      isLoaded: true,
      playing: true,
      duration: 360,
      currentTime: 32,
      addListener: (_: string, fn: Handler) => {
        listeners.add(fn);
        return { remove: () => listeners.delete(fn) };
      },
      play: () => events.push('play'),
      pause: () => events.push('pause'),
      replace: (source: string | null) => events.push(source ?? 'unload'),
      setActiveForLockScreen: () => events.push('lock'),
      clearLockScreenControls: () => events.push('unlock'),
    };
    let tick!: () => void;
    const controller = mount(ui, 'useController', {
      store,
      audio,
      resolveSafeMediaUrl: () => pending.promise,
      session: () => () => events.push('checkpoint'),
      setInterval: (fn: () => void, ms: number) => {
        if (ms === 8000) tick = fn;
      },
    });
    const state = () => controller.render() as unknown as Record<string, any>;
    const started = state().play(episode);
    if (phase === 'resolving') store.merge(removed);
    pending.resolve(episode.mediaUrl!);
    await started;
    const queued = [...listeners];
    if (phase !== 'resolving') {
      assert.equal(state().episode.id, episode.id);
      if (phase === 'playing') {
        for (const fn of queued) fn({ isLoaded: true, playing: true });
        assert.equal(state().playing, true);
        assert.ok(events.includes('play'));
      }
      events.length = 0;
      store.merge({ ...empty, tombstones: [{ entity: 'items', id: other.id }] });
      assert.deepEqual(events, []);
      store.merge(removed);
      assert.deepEqual(events.splice(0), ['pause', 'unlock', 'unload']);
    }
    assert.equal(listeners.size, 1);
    for (const fn of queued) fn({ isLoaded: true, playing: true, didJustFinish: true });
    tick();
    assert.deepEqual(events, []);
    assert.equal(state().episode, undefined);
    assert.equal(state().playing, false);
    controller.unmount();
    assert.equal(listeners.size, 0);
  }
});

test('floating Notice clears measured Mini and navigation at enlarged app and system text scales', () => {
  const bottom = 24;
  const layout = (height: number) => ({ nativeEvent: { layout: { height } } });
  let stack = 0;
  const home = mount('app/index', 'Home', {
    episode,
    bottom,
    focused: true,
    setMiniStackHeight: (height: number) => {
      stack = height;
    },
  });
  const offset = (scale: number, fontScale: number, playing = true) => {
    const notice = mount(ui, 'Notice', {
      episode: playing ? episode : undefined,
      scale,
      fontScale,
      bottom,
      miniStackHeight: stack,
      notice: { text: 'Saved' },
      reduce: true,
    });
    return all(notice.render({ floating: true }), 'Animated.View')[0].style.bottom;
  };
  for (const height of [150, 167, 201]) {
    const tree = home.render();
    all(tree, 'View')
      .find((v) => v.onLayout)!
      .onLayout(layout(800));
    get(tree, 'Animated.View').onLayout(layout(800 - height - bottom));
    home.render();
    assert.equal(stack, height + bottom);
    assert.equal(offset(1, 1), bottom + 158);
    assert.equal(offset(1, 1.5, false), bottom + 86);
    for (const [app, system] of [
      [1.5, 1],
      [1, 1.5],
      [1.3, 1.15],
    ]) {
      assert.ok(offset(app, system) - stack >= 10);
    }
  }
  home.unmount();
  assert.equal(stack, 0);
});

test('source removal, media errors and runtime statuses have Chinese and English display text', () => {
  const { translator, errorText, localized } = i18n;
  const en = translator('en-US'),
    zh = translator('zh-CN');
  for (const [original, english] of [
    ['来源已移除', 'Source removed'],
    ['媒体不可用 403', 'Media unavailable 403'],
    ['媒体重定向次数过多', 'Too many media redirects'],
    ['PDF 版本已变更', 'PDF version changed'],
    ['桌面待重连', 'Reconnecting to desktop'],
    ['直连请求失败 429', 'Direct request failed 429'],
    ['已更新 1 个源 · 12:30', '1 feed updated · 12:30'],
    ['内容已变更或没有可翻译的正文', 'Content changed or no translatable text found'],
  ]) {
    assert.equal(errorText(Error(original), en), english);
    assert.equal(errorText(Error(original), zh), original);
    assert.equal(localized('Error: ' + original, en), english);
  }
});

test('cachePdf reports a mid-download deletion in the current locale before writing a file', async () => {
  const source = readFileSync(join(__dirname, '../src/runtime.ts'), 'utf8');
  const code = ts.transpile(source, {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  });
  const modules: Record<string, unknown> = {
    './library': library,
    './db/store': { Store },
    './i18n': i18n,
    'expo-sqlite': { openDatabaseSync: () => local().db },
    'expo-crypto': { CryptoDigestAlgorithm: {}, digest: async () => new Uint8Array(32) },
    'expo-file-system': {
      Paths: {},
      File: class {
        write() {
          assert.fail('wrote a deleted PDF');
        }
      },
    },
    './sync/feeds': { publicGet: async () => new Response('%PDF-1.4') },
  };
  const runtime: typeof import('../src/runtime') = runInNewContext(code + '\nexports', {
    exports: {},
    require: (id: string) => modules[id] ?? {},
  });
  const pdf = { ...episode, medium: 'paper' as const, pdfUrl: 'https://example.org/paper.pdf' };
  for (const [locale, message] of [
    ['en-US', 'Source removed'],
    ['zh-CN', '来源已移除'],
  ]) {
    runtime.store.save('language', locale);
    runtime.store.merge({ ...empty, items: [pdf] });
    const download = runtime.cachePdf(pdf);
    runtime.store.merge(removed);
    await assert.rejects(download, { message });
    assert.equal(runtime.store.get(pdf.id), undefined);
  }
});
