import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';
import { parseHTML } from 'linkedom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { actions, type LedgerApi } from '../src/core/pipelines/actions.js';
import { confirmSpotifyCandidate, syncSingleSource } from '../src/core/pipelines/seeds.js';
import * as network from '../src/core/ssrf-fetcher.js';
import { archiveMarkdown,renderMarkdown } from '../src/core/pipelines/notes.js';
import { dictionaries } from '../src/renderer/i18n/index.js';
import { queryStream,markGroupRead } from '../src/core/pipelines/streams.js';
import { usePaneResizers } from '../src/renderer/components/PaneResizers.js';
import { DEFAULT_WORKBENCH_SETTINGS, MeridianDatabase } from '../src/core/database.js';
import { LedgerWorkerClient } from '../src/core/ledger-client.js';
import { extractPdfPagesFromFile } from '../src/core/pipelines/pdf-grounding.js';
import { IpcSchemas } from '../src/electron/security-policy.js';
import type {
  DshUiProgressPayload,
  GlobalShortcutAction,
  MeridianBridgeApi,
  StageStateSnapshotPayload,
} from '../src/shared/ipc-contract.js';
import type {
  CopilotMessage,
  DiscoverySettings,
  FeedItem,
  PartitionId,
  WorkbenchSettings,
} from '../src/shared/types.js';

function makeTempDir(prefix: string): string {
  const base =
    process.env.MERIDIAN_TMP_DIR ?? (fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir());
  return fs.mkdtempSync(path.join(base, prefix));
}

function pauseRequest() {
  let resume!: () => void;
  const pending = new Promise<void>((resolve) => {
    resume = resolve;
  });
  return { resume, pending };
}

function setupLinkedomGlobals(viewportWidth = 1440) {
  const dom = parseHTML(
    '<!doctype html><html lang="zh-CN" data-theme="dark"><body><div id="root"></div></body></html>'
  );
  Object.defineProperty(dom.document, 'compatMode', { value: 'CSS1Compat', configurable: true });
  const win = dom.window as unknown as Window & typeof globalThis;

  Object.assign(win, {
    innerWidth: viewportWidth,
    innerHeight: 900,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  });

  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as Record<string, unknown>).window = win;
  (globalThis as Record<string, unknown>).document = dom.document;
  (globalThis as Record<string, unknown>).HTMLElement = dom.HTMLElement;
  (globalThis as Record<string, unknown>).HTMLInputElement =
    (dom as unknown as Record<string, unknown>).HTMLInputElement ?? dom.HTMLElement;
  const textareaProto = Object.getPrototypeOf(dom.document.createElement('textarea'));
  Object.defineProperty(textareaProto, 'type', {
    get: () => 'textarea',
    configurable: true,
  });
  (globalThis as Record<string, unknown>).HTMLTextAreaElement =
    textareaProto.constructor ?? dom.HTMLElement;
  (globalThis as Record<string, unknown>).HTMLButtonElement =
    (dom as unknown as Record<string, unknown>).HTMLButtonElement ?? dom.HTMLElement;
  (globalThis as Record<string, unknown>).Element = dom.Element;
  (globalThis as Record<string, unknown>).Node = dom.Node;
  (globalThis as Record<string, unknown>).Event = dom.Event;
  (globalThis as Record<string, unknown>).CustomEvent = dom.CustomEvent;
  (globalThis as Record<string, unknown>).MouseEvent =
    (dom as unknown as Record<string, unknown>).MouseEvent ?? dom.Event;
  (globalThis as Record<string, unknown>).KeyboardEvent =
    (dom as unknown as Record<string, unknown>).KeyboardEvent ?? dom.Event;

  // Wire browser-accurate `document.activeElement` tracking for `.focus()` / `.blur()` in LinkeDOM
  let trackedActiveEl: Element | null = dom.document.body;
  Object.defineProperty(dom.document, 'activeElement', {
    get: () =>
      trackedActiveEl && dom.document.contains(trackedActiveEl)
        ? trackedActiveEl
        : dom.document.body,
    configurable: true,
  });
  const proto = dom.HTMLElement.prototype as unknown as {
    focus?: () => void;
    blur?: () => void;
  };
  proto.focus = function (this: Element) {
    trackedActiveEl = this;
  };
  proto.blur = function (this: Element) {
    if (trackedActiveEl === this) {
      trackedActiveEl = dom.document.body;
    }
  };

  return { dom, win, document: dom.document };
}

function dispatchDomKeyDown(
  target: EventTarget,
  init: {
    key: string;
    ctrlKey?: boolean;
    metaKey?: boolean;
    shiftKey?: boolean;
    altKey?: boolean;
    isComposing?: boolean;
    keyCode?: number;
  }
) {
  const ev = new Event('keydown', { bubbles: true, cancelable: true });
  Object.assign(ev, {
    key: init.key,
    ctrlKey: Boolean(init.ctrlKey),
    metaKey: Boolean(init.metaKey),
    shiftKey: Boolean(init.shiftKey),
    altKey: Boolean(init.altKey),
    isComposing: Boolean(init.isComposing),
    keyCode: init.keyCode ?? 0,
  });
  target.dispatchEvent(ev);
  return ev;
}

function createMockWorkbenchApi() {
  const stageListeners = new Set<(s: StageStateSnapshotPayload) => void>();
  const shortcutListeners = new Set<(a: GlobalShortcutAction) => void>();
  const progressListeners = new Set<(p: DshUiProgressPayload) => void>();

  let currentStage: StageStateSnapshotPayload = {
    activeTabId: null, tabs: [],
    activeTarget: null,
    currentUrl: null,
    isLoading: false,
    lastBlockedUrl: null,
    visible: false,
    embeddedFocused: false,
  };

  let settings: WorkbenchSettings = {
    assistantOpen: window.innerWidth >= 1360,
    theme: 'dark',
    dshProvider: 'deepseek-account',
    dshModel: 'deepseek-flash',
  };

  let discoverySettings: DiscoverySettings = {
    mode: 'topic_guided',
    topics: ['Operating Systems', 'eBPF'],
    depthSlider: 45,
    recencySlider: 30,
    noveltySlider: 25,
    runDshFilter: false,
  };

  const geometryCalls: Array<{
    stageMode: 'reader' | 'embed';
    activeTarget: 'media' | 'pdf' | null;
    occlusionCount: number;
    visible: boolean;
    navigationSeq?: number;
  }> = [];

  const itemsByPartition: Record<string, FeedItem[]> = {
    all: [],
    video: [],
    podcast: [],
    newsletter: [],
    paper: [],
    discovery: [],
  };

  const api: MeridianBridgeApi = {
    listEngines: async () => [],
    translateFull: async () => { throw Error('No translation fixture'); },
    bootstrap: async () => ({
      seedReport: {
        seededSources: 12,
        syncedSources: 12,
        totalItems: 24,
        upsertedItems: 24,
        errors: [],
      },
      unreadCounts: {
        all: 3,
        video: 1,
        podcast: 1,
        newsletter: 1,
        paper: 1,
        discovery: 0,
      },
      settings,
      discoverySettings,
      dshStatus: {
        available: true,
        version: '0.2.2-rc.5',
        zeroToolVerified: true,
        provider: 'deepseek-account',
        model: 'deepseek-flash',
        accountReady: true,
        detail: '0-Tool Sandbox Verified',
      },
    }),
    listSources: async () => [],
    addSource: async () => {
      throw new Error('Rejected invalid test URL');
    },
    unsubscribeSource: async () => ({
      ok: true,
      unreadCounts: { all: 0, video: 0, podcast: 0, newsletter: 0, paper: 0, discovery: 0 },
    }),
    syncAllSources: async () => ({
      report: {
        seededSources: 0,
        syncedSources: 5,
        totalItems: 18,
        upsertedItems: 4,
        errors: ['bilibili: HTTP 412 rate limited'],
      },
      unreadCounts: { all: 4, video: 1, podcast: 1, newsletter: 1, paper: 1, discovery: 0 },
    }),
    importOpmlOrCsv: async () => {
      throw new Error('Malformed OPML XML');
    },
    syncSessionSubscriptions: async (platform) => ({
      platform,
      authenticated: false,
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: [`请先登录 ${platform}`],
    }),
    resolveAmbiguousPodcast: async () => ({
      syncRes: { sourceId: 'podcast', count: 1, error: null },
      source: {} as never,
      unreadCounts: { all: 0, video: 0, podcast: 0, newsletter: 0, paper: 0, discovery: 0 },
    }),
    listItems: async (filter) => {
      const part = filter.partition ?? 'all';
      let rows = itemsByPartition[part] ?? [];
      if (filter.venue && filter.venue !== 'all') {
        rows = rows.filter((r) => r.venue === filter.venue);
      }
      return rows;
    },
    getItem: async (id) => itemsByPartition.all.find((x) => x.id === id) ?? null,
    markItemRead: async (id) => ({
      item: itemsByPartition.all.find((x) => x.id === id) ?? null,
      unreadCounts: { all: 2, video: 0, podcast: 1, newsletter: 1, paper: 0, discovery: 0 },
    }),
    setStarred: async ({itemId}) => ({item:itemsByPartition.all.find(i=>i.id===itemId)??null}),
    toggleItemStar: async (id) => ({
      item: itemsByPartition.all.find((x) => x.id === id) ?? null,
    }),
    summarizeItem: async (id) => ({
      item: itemsByPartition.all.find((x) => x.id === id) ?? null,
    }),
    fetchItemFullWebpage: async () => null,
    fetchAndExtractPaperPdf: async () => ({
      item: null,
      sha256: 'a'.repeat(64),
      pagesCount: 2,
      meridianPdfUrl: `meridian-pdf://local/${'a'.repeat(64)}.pdf`,
    }),
    refreshDiscovery: async () => ({
      items: itemsByPartition.discovery ?? [],
      settings: discoverySettings,
      unreadCounts: { all: 2, video: 1, podcast: 0, newsletter: 1, paper: 0, discovery: 1, discovery_unused: 0 } as never,
    }),
    saveDiscoverySettings: async (patch) => {
      discoverySettings = { ...discoverySettings, ...patch };
      return discoverySettings;
    },
    getCopilotThread: async () => [],
    askCopilot: async () => ({ thread: [], provenance: 'local_extractive' }),
    purgeCopilotHistory: async () => ({ ok: true }),
    getSettings: async () => ({ workbench: settings, discovery: discoverySettings }),
    saveWorkbenchSettings: async (patch) => {
      settings = { ...settings, ...patch };
      return settings;
    },
    getDshStatus: async () => ({
      available: true,
      version: '0.2.2-rc.5',
      zeroToolVerified: true,
      provider: settings.dshProvider,
      model: settings.dshModel,
      accountReady: true,
      detail: '0-Tool Verified',
    }),
    switchTab: async (tabId) => {
      const tab = currentStage.tabs.find((t) => t.id === tabId)!;
      currentStage = { ...currentStage, activeTabId: tabId, activeTarget: 'media', currentUrl: tab.url };
      return currentStage;
    },
    closeTab: async (tabId) => {
      const tabs = currentStage.tabs.filter((t) => t.id !== tabId);
      const active = tabs.find((t) => t.id === currentStage.activeTabId) ?? tabs.at(-1);
      currentStage = {
        ...currentStage, tabs, activeTabId: active?.id ?? null,
        activeTarget: active ? 'media' : null, currentUrl: active?.url ?? null,
      };
      return currentStage;
    },
    loadEmbeddedStage: async (target, targetUrl, options) => {
      const id = options?.itemId ?? targetUrl;
      const tabs = currentStage.tabs.filter((t) => t.id !== id);
      if (target === 'media') tabs.push({
        id, url: targetUrl, itemId: options?.itemId ?? null, title: options?.title ?? '',
        platform: options?.platform ?? '', isPlaying: false, isLoading: false,
        positionSec: 0, durationSec: 0, resumedFromSec: null,
      });
      currentStage = {
        activeTabId: target === 'media' ? id : null, tabs,
        activeTarget: target,
        currentUrl: targetUrl,
        isLoading: false,
        lastBlockedUrl: null,
        visible: true,
        embeddedFocused: false,
      };
      for (const l of stageListeners) l(currentStage);
      return currentStage;
    },
    setStageOcclusion: (count) => {
      if (count) {
        currentStage = { ...currentStage, visible: false, htmlFullscreen: false, embeddedFocused: false };
        for (const listener of stageListeners) listener(currentStage);
      }
      return currentStage;
    },
    syncStageGeometry: async (payload) => {
      geometryCalls.push({
        stageMode: payload.stageMode,
        activeTarget: payload.activeTarget,
        occlusionCount: payload.occlusionCount,
        visible: payload.rect.visible && payload.stageMode === 'embed' && payload.occlusionCount === 0,
        navigationSeq: payload.navigationSeq,
      });
      currentStage = {
        ...currentStage,
        visible:
          payload.stageMode === 'embed' && payload.occlusionCount === 0 && payload.rect.visible,
        embeddedFocused:
          payload.stageMode === 'embed' && payload.occlusionCount === 0
            ? currentStage.embeddedFocused
            : false,
      };
      return currentStage;
    },
    exitEmbeddedFullscreen: async () => {
      currentStage = { ...currentStage, htmlFullscreen: false };
      for (const l of stageListeners) l(currentStage);
      return currentStage;
    },
    closeEmbeddedStage: async () => {
      currentStage = {
        activeTabId: null, tabs: currentStage.tabs,
        activeTarget: null,
        currentUrl: null,
        isLoading: false,
        lastBlockedUrl: null,
        visible: false,
        embeddedFocused: false,
      };
      for (const l of stageListeners) l(currentStage);
      return currentStage;
    },
    openExternalSafe: async () => ({ opened: true }),
    onDshProgress: (l) => {
      progressListeners.add(l);
      return () => progressListeners.delete(l);
    },
    onStageState: (l) => {
      stageListeners.add(l);
      return () => stageListeners.delete(l);
    },
    onGlobalShortcut: (l) => {
      shortcutListeners.add(l);
      return () => shortcutListeners.delete(l);
    },
  };

  return {
    api,
    itemsByPartition,
    emitStageState: (patch: Partial<StageStateSnapshotPayload>) => {
      currentStage = { ...currentStage, ...patch };
      for (const l of stageListeners) l(currentStage);
    },
    geometryCalls,
  };
}

function makeSampleFeedItem(overrides: Partial<FeedItem>): FeedItem {
  return {
    id: 'item_default',
    sourceId: 'src_1',
    sourceTitle: 'Sample Source',
    platform: 'youtube',
    canonicalExternalId: 'yt:1',
    partition: 'video',
    venue: null,
    title: 'Default Title',
    author: 'Author',
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    mediaUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    pdfUrl: null,
    localPdfPath: null,
    thumbnailUrl: null,
    publishedAt: '2026-12-13T10:00:00.000Z',
    durationSec: 600,
    summaryText: 'Summary text',
    contentMd: 'Body markdown',
    fulltextStatus: 'abstract_only',
    pagesCount: 0,
    transcriptKind: 'none',
    transcript: [],
    tags: [],
    metrics: {},
    discovery: null,
    aiDigestMd: null,
    aiProvenance: 'none',
    aiModelId: null,
    aiGrounding: null,
    isRead: false,
    isStarred: false,
    createdAt: '2026-12-13T10:00:00.000Z',
    ...overrides,
  };
}

describe('Stage 4 — Production React Workbench Lifecycle, Provenance & Worker Integration', () => {
  const cleanupDirs: string[] = [];
  let mountedRoot: Root | null = null;

  afterEach(async () => {
    if (mountedRoot) {
      await act(async () => {
        mountedRoot?.unmount();
      });
      mountedRoot = null;
    }
    while (cleanupDirs.length > 0) {
      fs.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('provides matching, nonempty UI strings for both languages', () => {
    const zh = dictionaries['zh-CN'],
      en = dictionaries['en-US'];
    expect(Object.keys(zh)).toEqual(Object.keys(en));
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      expect(zh[key].trim(), key).toBeTruthy();
      expect(en[key].trim(), key).toBeTruthy();
      expect(en[key], key).not.toMatch(/\p{Script=Han}/u);
      expect(new Set(en[key].match(/\{\w+\}/g))).toEqual(new Set(zh[key].match(/\{\w+\}/g)));
    }
  });

  async function phaseTwo(empty = false, filename = ':memory:') {
    const { win, document } = setupLinkedomGlobals(1440);
    const mock = createMockWorkbenchApi(),
      { api } = mock;
    const dir = makeTempDir('meridian-ui-');
    cleanupDirs.push(dir);
    const db = new MeridianDatabase(dir, filename);
    const today = new Date(2026, 10, 12, 12);
    function add(
      label: string,
      offset: number,
      index: number,
      partition: 'paper' | 'newsletter' = 'newsletter'
    ) {
      const source = db.upsertSource({
        title: label,
        kind: partition,
        canonicalHandle: label,
        platform: label === 'Alpha' ? 'github' : 'rss',
        feedUrl: 'https://example.org/' + label + '.xml',
        siteUrl: 'https://example.org',
      }).record;
      const item = db.upsertItem({
        sourceId: source.id,
        canonicalExternalId: String(index),
        platform: source.platform,
        metrics: label === 'Alpha' ? { kind: 'releases' } : {},
        title: 'Kernel ' + index,
        url: 'https://example.org/' + index,
        summaryText: 'We propose kernel scheduling improvements. Breaking changes apply.',
        partition,
        venue: partition === 'paper' ? 'OSDI' : null,
        publishedAt: new Date(2026, 10, 12 + offset, 10, 0, 0, -index).toISOString(),
      });
      return { source, item };
    }
    const first = add('Alpha', 0, 1),
      second = add('Beta', 0, 2),
      third = add('Alpha', 0, 3);
    add('Alpha', -1, 4);
    add('Gamma', -2, 5, 'paper');
    add('Gamma', -8, 6, 'paper');
    if (empty) db.db.exec('DELETE FROM items');
    const feedListeners = new Set<
      (e: import('../src/shared/ipc-contract.js').SyncProgress) => void
    >();
    api.onSyncProgress = (listener) => {
      feedListeners.add(listener);
      return () => feedListeners.delete(listener);
    };
    for (const [name, action] of Object.entries(actions)) {
      Object.assign(api, { [name]: async (p: unknown = {}) => action.run(db, p) });
    }
    api.translateVisibleItems = async () => ({});
    api.queryStream = async (q) => queryStream(db, q, today);
    api.markGroupRead = async (p) => markGroupRead(db, p.query, p.groupKey, today);
    api.getHighlights = api.refreshHighlights = async (q) => ({
      locale: q.locale ?? 'zh-CN',
      provenance: 'local_extractive',
      markdown: '- Shared findings [1][2]\n- New evidence [2]\n- Test [1]',
      citations: [first, second].map(({ item }) => ({
        itemId: item.id,
        title: item.title,
        url: item.url,
      })),
    });
    api.listSources = async () => db.listSources(false);
    api.getItem = async (id) => db.getItemById(id);
    api.markItemRead = async (id) => ({
      item: db.markItemRead(id),
      unreadCounts: db.getUnreadCounts(),
    });
    api.setStarred = async input => ({ item: db.setStarred(input) });
    api.toggleItemStar = async (id) => ({ item: db.toggleItemStar(id) });
    const base = api.bootstrap;
    api.bootstrap = async () => ({ ...(await base()), settings: db.getWorkbenchSettings() });
    api.saveWorkbenchSettings = async (patch) => db.saveWorkbenchSettings(patch);
    const exports: string[] = [];
    api.copyMarkdown = async (note) => {
      exports.push(renderMarkdown(note));
      return true;
    };
    api.saveMarkdown = async (note) => {
      exports.push(renderMarkdown(note));
      return '/notes/test.md';
    };
    api.chooseNotesDirectory = async () => {
      db.saveWorkbenchSettings({ notesDirectory: dir });
      return dir;
    };
    api.archiveMarkdown = async (note) => {
      const file = await archiveMarkdown(dir, note);
      exports.push(fs.readFileSync(file, 'utf8'));
      return file;
    };
    win.meridian = api;
    const { App } = await import('../src/renderer/App.js');
    mountedRoot = createRoot(document.getElementById('root')!);
    await act(async () => mountedRoot!.render(<App />));
    const el = (selector: string) => {
      const found = document.querySelector<HTMLElement>(selector);
      expect(found, selector).toBeTruthy();
      return found!;
    };
    const id = (name: string) => el('[data-testid="' + name + '"]');
    const click = async (target: string | HTMLElement) =>
      act(async () => {
        if (typeof target !== 'string') target.click();
        else if (target.startsWith('#')) el(target).click();
        else id(target).click();
      });
    const key = async (key: string) =>
      act(async () => {
        dispatchDomKeyDown(win, { key });
      });
    const change = async (target: HTMLElement, value: string | boolean, shiftKey = false) =>
      act(async () => {
        const propsKey = Object.keys(target).find((k) => k.startsWith('__reactProps$'))!;
        const props = (target as unknown as Record<string, { onChange: (e: unknown) => void }>)[
          propsKey
        ];
        props.onChange({ target: { value, checked: value }, nativeEvent: { shiftKey } });
      });
    return {
      win,
      document,
      mock,
      api: api as MeridianBridgeApi & LedgerApi,
      db,
      first,
      second,
      third,
      click,
      el,
      id,
      key,
      change,
      exports,
      feedListeners,
      add,
    };
  }

  it('renders article video cards, repairs stored figures and honors image privacy and errors', async () => {
    const { win, document } = setupLinkedomGlobals();
    const { api } = createMockWorkbenchApi();
    win.meridian = api;
    const external = vi.spyOn(api, 'openExternalSafe');
    const { MarkdownArticle } = await import('../src/renderer/components/MarkdownArticle.js');
    const play = vi.fn();
    const markdown = [
      '[\n\n![Chart](https://images.example.org/c.jpg)\n\n](https://example.org/chart)',
      '[Day 25](https://youtu.be/28nDezBQD38)',
      '[![Demo](https://images.example.org/demo.jpg)](https://www.bilibili.com/video/BV123456)',
      '[Movie](https://vimeo.com/1234567)',
      '[File](https://videos.example.org/example.webm)',
      'See [this video](https://youtu.be/28nDezBQD38) for details.',
      '![Bad](https://127.0.0.1/private)',
      '![Bad](https://host.home.arpa/private)',
    ].join('\n\n');
    mountedRoot = createRoot(document.getElementById('root')!);
    const render = async (allowRemoteImages?: boolean) => act(async () => {
      mountedRoot!.render(<MarkdownArticle markdown={markdown} onPlayInlineVideo={play}
        allowRemoteImages={allowRemoteImages} />);
    });
    await render();
    expect(document.querySelectorAll('.inline-video-card')).toHaveLength(4);
    expect(document.querySelectorAll('.inline-video-actions .primary')).toHaveLength(2);
    expect(document.querySelectorAll('img')).toHaveLength(3);
    const imageSources = () => Array.from(document.querySelectorAll('img'), (image) => {
      const url = new URL(image.getAttribute('src')!);
      expect(url.protocol).toBe('meridian-img:');
      expect(url.host).toBe('remote');
      return url.searchParams.get('url');
    });
    expect(imageSources()).toEqual([
      'https://images.example.org/c.jpg',
      'https://i.ytimg.com/vi/28nDezBQD38/hqdefault.jpg',
      'https://images.example.org/demo.jpg',
    ]);
    const figure = document.querySelector('a[href="https://example.org/chart"] img')!;
    expect(figure.getAttribute('loading')).toBe('lazy');
    expect(figure.getAttribute('decoding')).toBe('async');
    expect(figure.getAttribute('referrerPolicy') ?? figure.getAttribute('referrerpolicy')).toBe('no-referrer');
    await act(async () => document.querySelector<HTMLButtonElement>('.inline-video-actions .primary')!.click());
    expect(play).toHaveBeenCalledWith({url:'https://youtu.be/28nDezBQD38', platform:'youtube', title:'Day 25'});
    await act(async () => { figure.dispatchEvent(new Event('error')); });
    expect(document.querySelectorAll('img')).toHaveLength(2);
    await act(async () => document.querySelector<HTMLButtonElement>('.image-pill')!.click());
    expect(external).toHaveBeenCalledWith('https://images.example.org/c.jpg');
    await render(false);
    expect(document.querySelector('img')).toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>('.image-pill')!.click());
    expect(imageSources()).toEqual(['https://images.example.org/c.jpg']);
    expect(external).toHaveBeenCalledOnce();
  });

  it('automatically loads the selected companion and plays its inline video without fetch controls', async () => {
    const { document, win } = setupLinkedomGlobals(1280);
    const { api, itemsByPartition } = createMockWorkbenchApi();
    const linked = 'https://datasette.io/videos/day-25-building-datasette-plugins';
    const video = 'https://www.youtube.com/watch?v=28nDezBQD38';
    const note = '**[Datasette Advent Day 25](' + linked + ')**\n\nMy commentary.';
    const item = makeSampleFeedItem({
      id: 'day25', canonicalExternalId: 'day25', isRead: true,
      partition: 'newsletter', medium: 'article', platform: 'rss', url: 'https://simonwillison.net/post',
      mediaUrl: null, contentMd: note, detailLoaded: true, revision: 1,
    });
    itemsByPartition.all = [makeSampleFeedItem({}), { ...item, detailLoaded: false, contentMd: '' }];
    vi.spyOn(api, 'getItem').mockResolvedValue(item);
    const load = vi.spyOn(api, 'loadEmbeddedStage');
    const wait = pauseRequest();
    const fetch = vi.spyOn(api, 'fetchItemFullWebpage').mockImplementation(async () => {
      await wait.pending;
      const frames = Array.from({ length: 36 }, (_, i) =>
        '![Frame ' + i + '](https://datasette.io/frame-' + i + '.jpg)');
      return {
        ...item, mediaUrl: video, revision: 2, webpageExtracted: true,
        contentMd: [note, '---', '# Full tutorial', '[Watch](' + video + ')', ...frames, 'Final step'].join('\n\n'),
      };
    });
    win.meridian = api;
    const { App } = await import('../src/renderer/App.js');
    mountedRoot = createRoot(document.getElementById('root')!);
    await act(async () => mountedRoot!.render(<App />));
    const el = (selector: string) => document.querySelector<HTMLElement>(selector)!;
    const click = (selector: string) => act(async () => el(selector).click());
    expect(fetch).not.toHaveBeenCalled();
    await click('[data-external-id=day25]');
    expect(fetch).toHaveBeenCalledWith(item.id);
    expect(el('.reading').textContent).toContain('My commentary.');
    expect(el('.provenance [role=status]').textContent).toContain('正在自动补全全文');
    expect(el('[data-testid=fetch-linked], [data-testid=fetch-page]')).toBeNull();
    await act(async () => wait.resume());
    expect(el('[data-testid=auto-fetching-page], [data-testid=fetch-linked], [data-testid=fetch-page]')).toBeNull();
    expect(el('.reading').textContent).toContain('Full tutorial');
    expect(el('.reading').textContent).toContain('Final step');
    expect(document.querySelectorAll('.reading img[alt^="Frame "]')).toHaveLength(36);
    expect(new URL(el('.reading img[alt="Frame 35"]').getAttribute('src')!).searchParams.get('url'))
      .toBe('https://datasette.io/frame-35.jpg');
    expect(el('[data-testid=embed]').textContent).toContain('播放视频');
    await click('[data-testid=embed]');
    expect(load).toHaveBeenCalledWith('media', video, expect.objectContaining({platform:'youtube', itemId:item.id}));
    await click('[data-testid=read]');
    await click('.inline-video-actions .primary');
    expect(load).toHaveBeenLastCalledWith('media', video,
      expect.objectContaining({ platform: 'youtube', title: 'Watch', itemId: item.id }));
    await click('[data-testid=read]');
    expect(el('.reading').textContent).toContain('Datasette Advent Day 25');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('keeps RSS silently on failure and skips completed or long cached articles on open', async () => {
    const { document, win } = setupLinkedomGlobals();
    const { api, itemsByPartition } = createMockWorkbenchApi();
    const item = makeSampleFeedItem({
      isRead: true, partition: 'newsletter', medium: 'article', platform: 'rss', mediaUrl: null,
      url: 'https://simonwillison.net/post', contentMd: 'Original RSS text', revision: 1,
    });
    const long = { ...item, id: 'long', canonicalExternalId: 'long', contentMd: 'x'.repeat(2200),
      fulltextStatus: 'markdown_full' as const };
    itemsByPartition.all = [
      { ...long, detailLoaded: false, contentMd: '' },
      { ...item, id: 'saved', canonicalExternalId: 'saved', webpageExtracted: true, detailLoaded: true },
      { ...item, canonicalExternalId: 'blocked', detailLoaded: true },
    ];
    vi.spyOn(api, 'getItem').mockResolvedValue(long);
    const fetch = vi.spyOn(api, 'fetchItemFullWebpage').mockRejectedValue(new Error('HTTP 403'));
    win.meridian = api;
    const { App } = await import('../src/renderer/App.js');
    mountedRoot = createRoot(document.getElementById('root')!);
    await act(async () => mountedRoot!.render(<App />));
    const select = (id: string) => act(async () =>
      document.querySelector<HTMLElement>('[data-external-id=' + id + ']')!.click()
    );
    await select('saved');
    expect(fetch).not.toHaveBeenCalled();
    await select('blocked');
    expect(fetch).toHaveBeenCalledWith(item.id);
    expect(document.querySelector('.reading')?.textContent).toContain('Original RSS text');
    expect(document.querySelector('.toast-banner, [data-testid=auto-fetching-page]')).toBeNull();
    await select('saved');
    await select('blocked');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('drains reader and feed hydrations and ignores responses past the worker shutdown deadline', async () => {
    const dataDir = makeTempDir('meridian-webpage-shutdown-');
    cleanupDirs.push(dataDir);
    const seed = new MeridianDatabase(dataDir);
    const { record: source } = seed.upsertSource({
      kind: 'newsletter', platform: 'rss', title: 'Blog', canonicalHandle: 'rss:https://example.org/feed',
      siteUrl: 'https://example.org', feedUrl: 'https://example.org/feed',
    });
    const item = seed.upsertItem({
      medium: 'article', partition: 'newsletter', platform: 'rss', sourceId: null,
      canonicalExternalId: 'delayed', title: 'Delayed', url: 'https://example.org/delayed',
      publishedAt: '2026-12-25T00:00:00Z', contentMd: 'Original',
    });
    seed.close();
    const readerPage = pauseRequest();
    const feedPage = pauseRequest();
    const fetch = vi.spyOn(network, 'safeFetchText').mockImplementation(async (finalUrl) => {
      if (finalUrl === source.feedUrl) {
        const text = '<rss><channel><item><title>Feed</title><link>https://example.org/post</link>' +
          '<description>Excerpt</description></item></channel></rss>';
        return { status: 200, finalUrl, text, contentType: 'application/rss+xml' };
      }
      await (finalUrl === item.url ? readerPage : feedPage).pending;
      return { status: 200, finalUrl, text: '<article>Updated article</article>', contentType: 'text/html' };
    });
    const postMessage = vi.fn();
    let receive!: (req: { id: number; method: string; params?: Record<string, unknown> }) => Promise<void>;
    vi.doMock('node:worker_threads', () => ({
      workerData: { dataDir },
      parentPort: { postMessage, on: (_event: string, handler: typeof receive) => { receive = handler; } },
    }));
    try {
      await import('../src/core/ledger-worker.js');
      const request = receive({ id: 1, method: 'fetchItemFullWebpage', params: { itemId: item.id } });
      const sync = receive({ id: 2, method: 'syncSources', params: { sourceIds: [source.id] } });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(fetch).toHaveBeenCalledTimes(3);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const shutdown = receive({ id: 3, method: 'shutdown' });
      readerPage.resume();
      await request;
      expect(postMessage).toHaveBeenCalledWith({ id: 1, ok: true, result: null });
      await vi.advanceTimersByTimeAsync(2999);
      expect(postMessage).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      await shutdown;
      expect(postMessage).toHaveBeenCalledWith({ id: 3, ok: true, result: { closed: true } });
      feedPage.resume();
      await sync;
      expect(postMessage).toHaveBeenCalledWith({ id: 2, ok: true, result: null });
      const reopened = new MeridianDatabase(dataDir);
      try {
        expect(reopened.getItemById(item.id)).toMatchObject({ contentMd: 'Original', webpageExtracted: false });
      } finally {
        reopened.close();
      }
    } finally {
      readerPage.resume();
      feedPage.resume();
      vi.useRealTimers();
      fetch.mockRestore();
      vi.doUnmock('node:worker_threads');
    }
  });

  it('blocks digest from card selection through delayed detail and releases it after a failed page attempt', async () => {
    const { document, win } = setupLinkedomGlobals();
    const { api, itemsByPartition } = createMockWorkbenchApi();
    const item = makeSampleFeedItem({
      id: 'excerpt', canonicalExternalId: 'excerpt', isRead: true, revision: 1,
      partition: 'newsletter', medium: 'article', platform: 'rss', mediaUrl: null,
      contentMd: 'Short RSS text', detailLoaded: true, aiDigestMd: 'Cached digest',
    });
    itemsByPartition.all = [makeSampleFeedItem({}), { ...item, detailLoaded: false, contentMd: '' }];
    const detail = pauseRequest();
    const page = pauseRequest();
    const button = () => document.querySelector<HTMLButtonElement>('[data-testid=digest]')!;
    const regenerate = () => document.querySelector<HTMLButtonElement>('.digest-callout header button')!;
    let disabledBeforeFetch = false;
    const getItem = vi.spyOn(api, 'getItem').mockImplementation(async () => {
      await detail.pending;
      return item;
    });
    const fetch = vi.spyOn(api, 'fetchItemFullWebpage').mockImplementation(async () => {
      disabledBeforeFetch = button().disabled && regenerate().disabled;
      await page.pending;
      throw new Error('HTTP 403');
    });
    const digest = vi.spyOn(api, 'summarizeItem').mockResolvedValue({ item });
    win.meridian = api;
    const { App } = await import('../src/renderer/App.js');
    mountedRoot = createRoot(document.getElementById('root')!);
    await act(async () => mountedRoot!.render(<App />));
    await act(async () => document.querySelector<HTMLElement>('[data-external-id=excerpt]')!.click());
    const pressA = () => act(async () => { dispatchDomKeyDown(win, { key: 'a' }); });
    expect(getItem).toHaveBeenCalledWith(item.id);
    expect(fetch).not.toHaveBeenCalled();
    await pressA();
    expect(digest).not.toHaveBeenCalled();
    expect(button().disabled).toBe(true);
    expect(regenerate().disabled).toBe(true);
    await act(async () => detail.resume());
    expect(fetch).toHaveBeenCalledExactlyOnceWith(item.id);
    expect(disabledBeforeFetch).toBe(true);
    await pressA();
    expect(digest).not.toHaveBeenCalled();
    expect(button().disabled).toBe(true);
    await act(async () => page.resume());
    expect(button().disabled).toBe(false);
    expect(regenerate().disabled).toBe(false);
    await pressA();
    expect(digest).toHaveBeenCalledExactlyOnceWith(item.id);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('blocks same-tick, button, shortcut and regenerate digests until automatic hydration commits', async () => {
    const { document, win } = setupLinkedomGlobals(1280);
    const { api, itemsByPartition } = createMockWorkbenchApi();
    const item = makeSampleFeedItem({
      partition: 'newsletter', medium: 'article', platform: 'rss', revision: 1,
      mediaUrl: null, contentMd: 'Old excerpt', aiDigestMd: 'Old digest',
    });
    itemsByPartition.all = [item];
    const wait = pauseRequest();
    vi.spyOn(api, 'fetchItemFullWebpage').mockImplementation(async () => {
      // Dispatch before React commits the disabled button and the updated key listener.
      dispatchDomKeyDown(win, { key: 'a' });
      await wait.pending;
      return { ...item, contentMd: 'Fresh content', revision: 2, aiDigestMd: null, webpageExtracted: true };
    });
    const digest = vi.spyOn(api, 'summarizeItem').mockResolvedValue({
      item: { ...item, aiDigestMd: 'Stale result' },
    });
    win.meridian = api;
    const { App } = await import('../src/renderer/App.js');
    mountedRoot = createRoot(document.getElementById('root')!);
    await act(async () => mountedRoot!.render(<App />));
    const button = (s: string) => document.querySelector<HTMLButtonElement>(s)!;
    const key = () => dispatchDomKeyDown(win, { key: 'a' });
    await act(async () => {
      button('[data-testid=digest]').click();
      button('.digest-callout header button').click();
      key();
    });
    expect(button('[data-testid=digest]').disabled).toBe(true);
    expect(button('.digest-callout header button').disabled).toBe(true);
    await act(async () => { key(); });
    expect(digest).not.toHaveBeenCalled();
    await act(async () => wait.resume());
    await act(async () => { key(); });
    expect(digest).toHaveBeenCalledOnce();
    expect(document.querySelector('.reading')?.textContent).toContain('Fresh content');
    expect(document.querySelector('.digest-callout')).toBeNull();
  });

  it('uses distinct Read Later controls for queued and completed items and saves image preferences', async () => {
    const { db, el, id, click, key, change } = await phaseTwo();
    try {
      const button = (label: string) => Array.from(el('.stage-toolbar').querySelectorAll('button'))
        .find((b) => b.textContent?.trim() === label)!;
      expect(id('nav-desktop-queue').textContent).toBe('稍后再看');
      expect(id('nav-desktop-queue').querySelector('.lucide-clock')).toBeTruthy();
      expect(id('nav-all').querySelector('.lucide-layers')).toBeTruthy();
      expect(button('稍后再看').querySelector('.lucide-clock')).toBeTruthy();
      await click(button('稍后再看'));
      expect(button('移出稍后')).toBeTruthy();
      await click(button('标记已看'));
      expect(button('重新加入')).toBeTruthy();
      await click(button('移出'));
      await click('language');
      expect(id('nav-desktop-queue').textContent).toBe('Read Later');
      await click(button('Read Later'));
      await click(button('Mark Done'));
      await click(button('Re-add'));
      await click(button('Remove'));
      await click(el('#rail-open-settings-btn'));
      await change(id('auto-load-images'), false);
      await key('Escape');
      expect(db.getWorkbenchSettings().allowRemoteImages).toBe(false);
    } finally {
      db.close();
    }
  });

  it('keeps Translate beside Summarize and swaps aligned, translated and original Markdown', async () => {
    const { db, api, id, click, document, el } = await phaseTwo();
    try {
      const wait = pauseRequest();
      const request = vi.spyOn(api, 'translateFull').mockImplementation(async ({ itemId }) => {
        await wait.pending;
        const result = {
          itemId, revision: db.getItemById(itemId)!.revision!, targetLocale: 'zh-CN' as const,
          provenance: 'codex' as const, modelId: 'test-model', updatedAt: new Date().toISOString(),
          blocks: [
            { index: 0, kind: 'paragraph' as const, source: 'Source paragraph', translated: '译文段落', translatable: true },
            { index: 1, kind: 'code' as const, source: '~~~\nexample()\n~~~', translated: null, translatable: false },
          ],
          translatedMd: '译文段落\n\n~~~\nexample()\n~~~',
        };
        db.saveItemTranslation(result);
        return result;
      });
      expect(id('digest').nextElementSibling).toBe(id('translate-full'));
      expect(id('translate-full').textContent).toBe('翻译');
      await click('translate-full');
      expect(id('translating').textContent).toContain('翻译中');
      await act(async () => wait.resume());
      expect(id('digest').nextElementSibling).toBe(el('.translation-controls'));
      expect(id('bilingual').getAttribute('aria-selected')).toBe('true');
      expect(id('bilingual-body').textContent).toContain('Source paragraph译文段落');
      expect(id('bilingual-body').querySelectorAll('pre')).toHaveLength(1);
      expect(id('retranslate').title).toContain('Codex · test-model');
      await click('translated');
      expect(id('translated-body').textContent).toContain('译文段落');
      expect(id('translated-body').textContent).not.toContain('Source paragraph');
      expect(id('translated-body').querySelectorAll('pre')).toHaveLength(1);
      await click('original');
      expect(id('original').getAttribute('aria-selected')).toBe('true');
      expect(document.querySelector('.reading')?.textContent).not.toContain('译文段落');
      expect(request).toHaveBeenCalledTimes(1);
      await click('retranslate');
      expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ force: true }));
    } finally {
      db.close();
    }
  });

  it('keeps three stable toolbar controls and opens every Settings destination from the palette', async () => {
    const { db, document, win, el, id, click, key, change } = await phaseTwo();
    try {
      expect(Array.from(el('.fixed-controls').children, (el) => el.getAttribute('data-testid')))
        .toEqual(['language', 'notifications-bell', 'assistant-toggle']);
      expect(Array.from(document.querySelectorAll('.left-rail footer button'), (b) => b.id))
        .toEqual(['rail-open-sources-btn', 'rail-open-settings-btn']);
      expect(document.querySelector('[data-testid=add],[data-testid=theme],[data-testid=open-packs]')).toBeNull();
      expect(id('assistant-toggle').textContent).toBe('AI 助手');
      await click('language');
      expect(id('assistant-toggle').textContent).toBe('Assistant');
      await act(async () => { dispatchDomKeyDown(win, { key: 'k', ctrlKey: true }); });
      const search = el('#palette-search-field');
      await change(search, 'Assistant');
      expect(id('cmd-assistant').getAttribute('aria-selected')).toBe('true');
      expect(id('cmd-settings-assistant').getAttribute('aria-selected')).toBe('false');
      expect(search.getAttribute('aria-activedescendant')).toBe(id('cmd-assistant').id);
      await click(el('[role=option][aria-selected=true]'));
      expect(id('assistant-toggle').getAttribute('aria-pressed')).toBe('true');
      await click('assistant-toggle');
      await click('sidebar');
      expect(document.querySelector('.left-rail')).toBeNull();
      for (const [command, target] of [
        ['settings', 'settings-general'], ['settings-appearance', 'settings-appearance'],
        ['settings-assistant', 'settings-assistant'], ['settings-extensions', 'settings-extensions'],
        ['add', 'wizard-urlTab'],
      ]) {
        await act(async () => { dispatchDomKeyDown(win, { key: 'k', ctrlKey: true }); });
        await click('cmd-' + command);
        expect(id(target).getAttribute('aria-selected')).toBe('true');
        expect(document.activeElement).toBe(id(target));
        await key('Escape');
      }
    } finally {
      db.close();
    }
  });

  it('moves a single tab stop through both grouped rails and keeps the active pane labelled', async () => {
    const { db, document, click, el, id, key, win } = await phaseTwo();
    try {
      for (const [dialog, trigger, sections] of [
        ['settings', '#rail-open-settings-btn', ['general', 'appearance', 'assistant', 'mobile', 'extensions']],
        ['wizard', '#rail-open-sources-btn', ['urlTab', 'loginTab', 'bulkTab', 'manage']],
      ] as const) {
        await click(trigger);
        const nav = el('.tree-nav');
        expect(nav.getAttribute('aria-orientation')).toBe('vertical');
        expect(nav.querySelectorAll('.tree-group')).toHaveLength(2);
        expect(nav.querySelectorAll('[role=tab]')).toHaveLength(sections.length);
        expect(id(dialog).querySelector('.segments, .action-footer')).toBeNull();
        const check = (index: number) => {
          const tab = id(dialog + '-' + sections[index]);
          expect(document.activeElement).toBe(tab);
          expect(tab.getAttribute('aria-selected')).toBe('true');
          expect(nav.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
          expect(el('.tree-pane').getAttribute('aria-labelledby')).toBe(tab.id);
          expect(el('.tree-pane h3').textContent).toBeTruthy();
        };
        check(0);
        for (const [code, next] of [
          ['ArrowUp', sections.length-1], ['ArrowDown', 0], ['ArrowDown', 1], ['ArrowDown', 2],
          ['End', sections.length-1], ['Home', 0],
        ] as const) {
          await act(async () => { dispatchDomKeyDown(document.activeElement!, { key: code }); });
          check(next);
        }
        if (dialog === 'wizard')
          expect(el('#wizard-manage .count-chip').textContent).toBe(String(db.listSources().length));
        for (const width of [480, 320, 1440]) {
          await act(async () => {
            Object.assign(win, { innerWidth: width });
            win.dispatchEvent(new Event('resize'));
          });
          expect(nav.getAttribute('aria-orientation')).toBe(width <= 700 ? 'horizontal' : 'vertical');
        }
        await key('Escape');
      }
    } finally {
      db.close();
    }
  });

  it('scopes plugin prompts to evidence, submits into the conversation and guards pending requests', async () => {
    const { db, document, api, first, second, click, change, id, el } = await phaseTwo();
    const academic = 'action-academic:evaluate';
    const developer = 'action-developer:upgrade';
    const check = (...expected: string[]) => {
      expect(Array.from(document.querySelectorAll('.quick-prompt-grid [data-testid]'),
        (button) => button.getAttribute('data-testid'))).toEqual(expected);
      expect(document.querySelector('.reading .actions details, .reading .actions:empty, [data-testid=reader-play], [data-testid=release-item], [data-testid=extract-only]')).toBeNull();
    };
    try {
      const wait = pauseRequest();
      const ask = vi.spyOn(api, 'askCopilot').mockImplementation(async (input) => {
        await wait.pending;
        return { provenance: 'local_extractive', thread: [
          { id: 'q', role: 'user', content: input.question, createdAt: '2026-10-12' },
          { id: 'a', role: 'assistant', content: 'Answer [1]', createdAt: '2026-10-12',
            citations: [{ itemId: first.item.id, title: first.item.title, url: first.item.url }] },
        ] };
      });
      await click('assistant-toggle');
      check(developer);
      expect(id(developer).textContent).toBe('升级检查清单');
      await click(developer);
      expect(ask).toHaveBeenCalledWith(expect.objectContaining({
        contextKind: 'item', contextId: first.item.id, question: dictionaries['zh-CN'].upgradePrompt,
      }));
      expect((id(developer) as HTMLButtonElement).disabled).toBe(true);
      await click(developer);
      expect(ask).toHaveBeenCalledTimes(1);
      await act(async () => wait.resume());
      expect(el('.chat-bubble.user').textContent).toBe(dictionaries['zh-CN'].upgradePrompt);
      expect(el('.assistant-body [data-testid=cite-1]')).toBeTruthy();
      await click('context-global');
      check();
      await click('context-item');
      await click('item-' + second.item.id);
      check();
      await change(id('select-' + first.item.id), true);
      await click('context-selection');
      check(developer);
      const [paper] = db.listItems({ partition: 'paper' });
      await click('nav-all');
      await change(id('select-' + paper.id), true);
      await click('context-selection');
      check(academic, developer);
      await change(id('select-' + first.item.id), false);
      check(academic);
      actions.updateHub.run(db, { hubId: 'research', sourceIds: [first.source.id, paper.sourceId!] });
      await click('hub-research');
      await click('context-hub');
      check(academic, developer);
      await click(academic);
      expect(ask).toHaveBeenLastCalledWith(expect.objectContaining({
        contextKind: 'hub', contextId: 'research',
        itemIds: db.listItems({ partition: 'paper' }).map((item) => item.id),
      }));
      await change(el('.search-input'), first.item.title);
      check(developer);
      await click(developer);
      expect(ask).toHaveBeenLastCalledWith(expect.objectContaining({
        contextKind: 'hub', contextId: 'research', itemIds: [first.item.id],
      }));
      await click('nav-paper');
      await click('venue-OSDI');
      await click('context-venue');
      check(academic);
      await click('context-item');
      check(academic);
      await click('language');
      expect(id(academic).textContent).toBe('Research evidence');
      await click(academic);
      expect(ask).toHaveBeenLastCalledWith(expect.objectContaining({
        contextKind: 'item', locale: 'en-US', question: dictionaries['en-US'].evaluatePrompt,
      }));
      await click('context-global');
      check();
      db.upsertItem({ ...first.item, sourceId: null, platform: 'youtube', medium: 'video',
        partition: 'video', canonicalExternalId: 'movie', url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb' });
      await click('nav-video');
      expect(id('embed')).toBeTruthy();
      check();
    } finally {
      db.close();
    }
  });

  it('withdraws item actions and prevents stale submissions until the new stream loads', async () => {
    const { db, api, click, change, document, el, id } = await phaseTwo();
    const wait = pauseRequest();
    try {
      await click('assistant-toggle');
      const ask = vi.spyOn(api, 'askCopilot');
      await change(el('#copilot-prompt-textarea'), 'Explain this release');
      expect(id('action-developer:upgrade')).toBeTruthy();
      const query = api.queryStream;
      api.queryStream = async (input) => {
        await wait.pending;
        return query(input);
      };
      await click('nav-paper');
      expect(document.querySelector('[data-testid=context-item], [data-testid="action-developer:upgrade"]')).toBeNull();
      expect((el('#copilot-prompt-textarea') as HTMLTextAreaElement).value).toBe('');
      await act(async () => {
        el('.copilot-pane form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(ask).not.toHaveBeenCalled();
      await act(async () => wait.resume());
      await click('action-academic:evaluate');
      expect(ask).toHaveBeenLastCalledWith(expect.objectContaining({
        contextKind: 'item', contextId: db.listItems({ partition: 'paper' })[0].id,
      }));
    } finally {
      wait.resume();
      db.close();
    }
  });

  it('refreshes engine cards, changes models and shows the effective engine and configured default in Assistant', async () => {
    const { db, api, id, el, click, document, change } = await phaseTwo();
    try {
      const refresh = vi.spyOn(api, 'listEngines').mockResolvedValue([{
        id: 'codex', label: 'OpenAI Codex', installed: true, available: true, accountReady: true,
        models: ['configured', 'test-model'], defaultModel: 'configured', binaryPath: '/usr/bin/codex', version: '1.2.3', detail: '',
        capabilities: { zeroToolSandbox: false, harnessKind: 'cli-agent', supportsToolPlugins: false,
          supportsModelOverride: true, supportsStreaming: false },
      }]);
      await click(el('#rail-open-settings-btn'));
      await click('settings-assistant');
      expect(document.querySelectorAll('.engine-grid button')).toHaveLength(6);
      await click('refresh-engines');
      expect(refresh).toHaveBeenCalledWith({ forceRefresh: true });
      expect(id('engine-codex').textContent).toContain('已就绪');
      for (const engine of ['codex', 'agy', 'gemini'])
        expect(id('engine-' + engine).textContent).toContain('只读沙箱 · CLI 额度');
      for (const engine of ['dsh', 'claude'])
        expect(id('engine-' + engine).textContent).toContain('零工具沙箱');
      expect(id('assistant-toggle').textContent).toBe('AI 助手');
      expect(id('assistant-toggle').title).toBe('AI 助手 · Codex (Ctrl+J)');
      expect(el('#setting-ai-model option').textContent).toBe('使用引擎默认模型 (configured)');
      await click(el('.settings .modal-header button'));
      await click('assistant-toggle');
      expect(el('.copilot-pane header [data-testid=engine-badge]').textContent).toBe('Codex');
      expect(el('.copilot-pane form small').textContent).toBe('configured');
      await click('#rail-open-settings-btn');
      await click('settings-assistant');
      expect(id('engine-auto').getAttribute('aria-pressed')).toBe('true');
      expect(document.querySelector('#setting-dsh-provider')).toBeNull();
      await change(el('#setting-ai-model'), 'test-model');
      expect(el('.copilot-pane form small').textContent).toBe('test-model');
      await change(id('translation-engine'), 'fast');
      expect(db.getWorkbenchSettings()).toMatchObject({
        aiEngine: 'codex', aiModel: 'test-model', translationEngine: 'fast',
      });
      await click('engine-auto');
      await change(el('#setting-ai-model'), '@custom');
      await change(el('.custom-model input'), 'my-custom-model');
      await act(async () => {
        el('.custom-model').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(db.getWorkbenchSettings()).toMatchObject({ aiEngine: 'codex', aiModel: 'my-custom-model' });
      await click('engine-dsh');
      expect(db.getWorkbenchSettings().aiModel).toBeNull();
      expect(el('#setting-dsh-provider')).toBeTruthy();
    } finally {
      db.close();
    }
  });

  it('0.2.2 reconciles a lost bulk response and retries only still-subscribed sources', async () => {
    const { db, api, click, id, el, document } = await phaseTwo();
    try {
      const before = db.listSources();
      const snapshot = vi.spyOn(api, 'subscriptionSnapshot');
      const stream = vi.spyOn(api, 'queryStream');
      const unsubscribe = vi
        .spyOn(api, 'unsubscribeSources')
        .mockImplementationOnce(async ({ sourceIds }) => {
          db.unsubscribeSource(sourceIds[0]);
          throw Error('response lost');
        });
      await click('#rail-open-sources-btn');
      await click('wizard-manage');
      await click(el('.filter-row .push'));
      stream.mockClear();
      await click('batch-unsubscribe');
      expect(snapshot).toHaveBeenCalledOnce();
      expect(stream).toHaveBeenCalled();
      expect(document.querySelectorAll('.manage-list .choice-row')).toHaveLength(before.length - 1);
      expect(id('batch-unsubscribe').textContent).toContain('(' + (before.length - 1) + ')');
      await click('batch-unsubscribe');
      expect(unsubscribe).toHaveBeenLastCalledWith({ sourceIds: before.slice(1).map((s) => s.id) });
      expect(db.listSources()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('merges consecutive selective imports by source ID and removes only confirmed successes', async () => {
    const { api, db, click, id, key, el, document } = await phaseTwo();
    try {
      let batch = 0;
      api.discoverSessionSubscriptions = async (platform) => {
        const uid = String(100 + batch++);
        return {
          platform,
          authenticated: true,
          warnings: [],
          candidates: [
            { id: 'uid:' + uid, uid, title: 'Same', platform, alreadySubscribed: false },
          ],
        };
      };
      const outcomes = [
        { failed: ['a'], cause: 'HTTP 403', succeeded: [] },
        { failed: ['b'], cause: 'HTTP 429', succeeded: [] },
        { failed: ['a'], cause: 'HTTP 429', succeeded: [] },
        { failed: [], cause: '', succeeded: ['unrelated'] },
        { failed: [], cause: '', succeeded: ['b'] },
      ];
      api.importSelectedSessionSubscriptions = async ({ platform }) => {
        const { failed, cause, succeeded } = outcomes.shift()!;
        const failures = failed.map((sourceId) => ({
          sourceId,
          cause,
          raw: 'Same: ' + cause,
          provider: platform,
          label: 'Same',
        }));
        return {
          platform,
          authenticated: true,
          imported: 1,
          updated: 0,
          skipped: 0,
          ambiguous: [],
          failed: failed.length,
          failedSourceIds: failed,
          succeededSourceIds: succeeded,
          failures,
          warnings: failures.map((f) => f.raw),
          feedErrors: failures.map((f) => f.raw),
        };
      };
      const retry = vi.fn(async (ids: string[]) => ({
        syncedOk: ids.length,
        syncFailed: 0,
        failedSourceIds: [],
        succeededSourceIds: ids,
        syncErrors: [],
        unreadCounts: db.getUnreadCounts(),
      }));
      api.syncSources = retry;
      await click('#rail-open-sources-btn');
      await click('wizard-loginTab');
      const importNext = async () => {
        await click('sync-bilibili');
        await click('import-selected');
      };
      await importNext();
      await importNext();
      expect(id('wizard').textContent).toContain('HTTP 403');
      expect(id('wizard').textContent).toContain('HTTP 429');
      await importNext();
      await importNext();
      expect(id('wizard').textContent).not.toContain('HTTP 403');
      expect(id('wizard').querySelector('.diagnostic')?.textContent).toContain('×2');
      expect(id('notifications-bell').textContent).toBe('2');
      await importNext();
      expect(id('wizard').querySelector('.diagnostic')?.textContent).toContain('×1');
      expect(id('notifications-bell').textContent).toBe('1');
      await click('retry-feeds-bilibili');
      expect(retry).toHaveBeenCalledExactlyOnceWith(['a']);
      expect(document.querySelector('[data-testid=retry-feeds-bilibili]')).toBeNull();
      await key('Escape');
      expect(el('[data-testid=notifications-bell]').querySelector('b')).toBeNull();
    } finally {
      db.close();
    }
  });

  it('keeps skipped feeds pending until a later sync succeeds or the user clears notifications', async () => {
    const { api, db, click, id, key, el, feedListeners, document } = await phaseTwo();
    try {
      api.syncSessionSubscriptions = async (platform) => ({
        platform,
        authenticated: true,
        imported: 2,
        updated: 0,
        skipped: 0,
        failed: 2,
        failedSourceIds: ['ok', 'skipped'],
        warnings: ['HTTP 429'],
        ambiguous: [],
      });
      await click('#rail-open-sources-btn');
      await click('wizard-loginTab');
      await click('sync-bilibili');
      expect(id('notifications-bell').textContent).toBe('2');
      await act(async () => {
        for (const listener of feedListeners)
          listener({
            platform: 'feeds',
            phase: 'completed',
            report: {
              syncedSources: 1,
              succeededSourceIds: ['ok'],
              errors: [],
              totalItems: 0,
              upsertedItems: 0,
              seededSources: 0,
            },
          });
      });
      expect(id('notifications-bell').textContent).toBe('1');
      expect(id('retry-feeds-bilibili')).toBeTruthy();
      // A skipped source has neither a reported failure nor a confirmed success.
      const retry = vi.fn(async () => ({
        syncedOk: 0, syncFailed: 0, syncErrors: [], failedSourceIds: [],
        unreadCounts: db.getUnreadCounts(),
      }));
      api.syncSources = retry;
      await click('retry-feeds-bilibili');
      expect(retry).toHaveBeenCalledExactlyOnceWith(['skipped']);
      expect(id('notifications-bell').textContent).toBe('1');
      expect(id('retry-feeds-bilibili')).toBeTruthy();
      await key('Escape');
      await click('notifications-bell');
      await click(el('.notifications header button:nth-of-type(2)'));
      await key('Escape');
      await click('#rail-open-sources-btn');
      await click('wizard-loginTab');
      expect(document.querySelector('[data-testid=retry-feeds-bilibili]')).toBeNull();
      expect(id('wizard').textContent).not.toContain('HTTP 429');
    } finally {
      db.close();
    }
  });

  it('0.2.2 keeps every same-label feed retry through discovery and partial success', async () => {
    const { api, db, click, id, el, key, document } = await phaseTwo();
    try {
      api.discoverSessionSubscriptions = async (platform) => ({
        platform,
        authenticated: true,
        warnings: [],
        candidates: [
          { id: 'uid:12', uid: '12', title: 'Same', platform, alreadySubscribed: false },
        ],
      });
      const failures = ['one', 'two'].map((sourceId) => ({
        sourceId,
        cause: 'socket hang up',
        raw: 'Same: socket hang up',
        provider: 'bilibili',
        label: 'Same',
      }));
      api.importSelectedSessionSubscriptions = async () => ({
        platform: 'bilibili',
        authenticated: true,
        imported: 2,
        updated: 0,
        skipped: 0,
        failed: 2,
        ambiguous: [],
        warnings: failures.map((f) => f.raw),
        feedErrors: failures.map((f) => f.raw),
        failures,
        failedSourceIds: ['one', 'two'],
      });
      const retry = vi.fn(async (ids: string[]) => ({
        syncedOk: 1,
        syncFailed: ids.length - 1,
        failedSourceIds: ids.slice(1),
        syncErrors: ids.slice(1).map(() => failures[1].raw),
        failures: failures.slice(1, ids.length),
        unreadCounts: db.getUnreadCounts(),
      }));
      api.syncSources = retry;
      await click('#rail-open-sources-btn');
      await click('wizard-loginTab');
      await click('sync-bilibili');
      await click('import-selected');
      expect(id('wizard').querySelectorAll('.diagnostic')).toHaveLength(1);
      await click('sync-bilibili');
      await click(el('.picker footer .push'));
      expect(id('retry-feeds-bilibili')).toBeTruthy();
      await key('Escape');
      await click('notifications-bell');
      expect(el('.diagnostic').textContent).toContain('×2');
      await click(el('.diagnostic button'));
      expect(retry).toHaveBeenCalledWith(['one', 'two']);
      expect(el('.diagnostic').textContent).toContain('×1');
      await click(el('.diagnostic button'));
      expect(retry).toHaveBeenLastCalledWith(['two']);
      expect(document.querySelector('.diagnostic')).toBeNull();
    } finally {
      db.close();
    }
  });

  it('0.2.2 replaces stale Spotify matches, error and hub choices on a repeat import', async () => {
    const { db, api, click, id, document } = await phaseTwo();
    try {
      let version = 'old';
      api.syncSessionSubscriptions = async (platform) => ({
        platform,
        authenticated: true,
        skipped: 0,
        imported: 0,
        updated: 0,
        warnings: [],
        ambiguous: [
          {
            candidateId: 'same',
            spotifyShowId: version,
            spotifyTitle: 'Show',
            spotifyPublisher: 'Host',
            hubIds: [version],
            options: [
              {
                title: version,
                author: 'Host',
                feedUrl: 'https://example.org/' + version,
                siteUrl: 'https://example.org',
                confidence: 0.5,
                artworkUrl: null,
              },
            ],
          },
        ],
      });
      const resolve = vi.spyOn(api, 'resolveAmbiguousPodcast').mockRejectedValue(Error('offline'));
      await click('#rail-open-sources-btn');
      await click('wizard-loginTab');
      await click('sync-spotify');
      await click('resolve-podcast');
      expect(document.querySelector('[data-testid=wizard] [role=alert]')).toBeTruthy();
      version = 'new';
      await click('sync-spotify');
      expect(id('resolve-podcast').textContent).toContain('new');
      expect(document.querySelector('[data-testid=wizard] [role=alert]')).toBeNull();
      await click('resolve-podcast');
      expect(resolve).toHaveBeenLastCalledWith(
        expect.objectContaining({
          spotifyShowId: 'new',
          hubIds: ['new'],
          feedUrl: 'https://example.org/new',
        })
      );
    } finally {
      db.close();
    }
  });

  it('0.2.2 traps focus on the outer visible summary until the disclosure opens', async () => {
    const { document } = setupLinkedomGlobals();
    const { useDialogFocusTrap } = await import('../src/renderer/components/Overlays.js');
    function Nested() {
      const ref = React.useRef<HTMLDivElement>(null);
      useDialogFocusTrap(true, true, ref);
      return (
        <div ref={ref}>
          <details id="outer">
            <summary id="first">Visible</summary>
            <details>
              <summary id="inner">Nested</summary>
              <input />
            </details>
          </details>
          <input hidden />
          <button tabIndex={-1}>Skip</button>
          <button id="last">Done</button>
          <details hidden>
            <summary>Hidden</summary>
          </details>
        </div>
      );
    }
    mountedRoot = createRoot(document.getElementById('root')!);
    await act(async () => mountedRoot!.render(<Nested />));
    expect(document.activeElement?.id).toBe('first');
    dispatchDomKeyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement?.id).toBe('last');
    dispatchDomKeyDown(document, { key: 'Tab' });
    expect(document.activeElement?.id).toBe('first');
    document.getElementById('outer')!.setAttribute('open', '');
    const { dialogControls } = await import('../src/renderer/components/Overlays.js');
    expect(dialogControls(document.getElementById('root')!).map((el) => el.id)).toEqual([
      'first',
      'inner',
      'last',
    ]);
  });

  it('0.2.2 groups notifications above a native view, retries, dismisses, and closes on outside click and Escape', async () => {
    const { db, api, click, id, el, key, document, mock } = await phaseTwo();
    try {
      const retry = vi.fn(async () => ({
        report: {
          seededSources: 0,
          syncedSources: 0,
          totalItems: 1,
          upsertedItems: 0,
          errors: Array.from({ length: 500 }, (_, i) => 'Creator ' + i + ': Bilibili HTTP 403'),
        },
        unreadCounts: db.getUnreadCounts(),
      }));
      api.syncAllSources = retry;
      expect(id('notifications-bell').querySelector('b')).toBeNull();
      await click(el('#rail-sync-all-btn'));
      expect(document.querySelector('.stream-head .warning,.stream-list .issues')).toBeNull();
      expect(id('notifications-bell').textContent).toBe('99+');
      await click('notifications-bell');
      expect(document.activeElement).toBe(id('notifications-popover'));
      expect(mock.geometryCalls.at(-1)?.occlusionCount).toBeGreaterThan(0);
      expect(id('notifications-popover').querySelectorAll('.diagnostic')).toHaveLength(1);
      expect(el('.diagnostic').textContent).toContain('×500');
      expect(el('.diagnostic').querySelectorAll('li')).toHaveLength(8);
      await click(el('.diagnostic button'));
      expect(retry).toHaveBeenCalledTimes(2);
      await key('Escape');
      expect(id('notifications-bell').getAttribute('aria-expanded')).toBe('false');
      await click('notifications-bell');
      await act(async () => {
        document.body.dispatchEvent(new Event('mousedown', { bubbles: true }));
      });
      expect(document.querySelector('[data-testid=notifications-popover]')).toBeNull();
      await click('notifications-bell');
      await click(el('.notifications header button:nth-of-type(2)'));
      expect(id('notifications-popover').textContent).toContain('所有订阅源运行正常');
      expect(id('notifications-popover').querySelectorAll('button')).toHaveLength(1);
      expect(el('.notifications button').getAttribute('aria-label')).toBe(
        dictionaries['zh-CN'].close
      );
      expect(id('notifications-bell').querySelector('b')).toBeNull();
      await key('Escape');
      await click(el('#rail-sync-all-btn'));
      expect(id('notifications-bell').textContent).toBe('99+');
    } finally {
      db.close();
    }
  });

  it('0.2.2 retries only the failed sources in one diagnostic card and retains unrelated errors', async () => {
    const { api, db, first, second, click, el, document } = await phaseTwo();
    try {
      const errors = [first.source.id + ': HTTP 403', second.source.id + ': HTTP 429'];
      api.syncAllSources = async () => ({
        report: { seededSources: 0, syncedSources: 0, totalItems: 1, upsertedItems: 0, errors },
        unreadCounts: db.getUnreadCounts(),
      });
      const retry = vi.fn(async () => ({
        syncedOk: 1,
        syncFailed: 0,
        syncErrors: [],
        failedSourceIds: [],
        unreadCounts: db.getUnreadCounts(),
      }));
      api.syncSources = retry;
      await click(el('#rail-sync-all-btn'));
      await click('notifications-bell');
      expect(document.querySelectorAll('.diagnostic')).toHaveLength(2);
      await click(el('.diagnostic button'));
      expect(retry).toHaveBeenCalledWith([first.source.id]);
      expect(document.querySelectorAll('.diagnostic')).toHaveLength(1);
      expect(el('.diagnostic').textContent).toContain('HTTP 429');
      await click(el('.diagnostic button'));
      expect(retry).toHaveBeenLastCalledWith([second.source.id]);
    } finally {
      db.close();
    }
  });

  it('0.2.2 previews Takeout CSV and imports only checked rows including quoted titles', async () => {
    const { api, db, click, el, change, document } = await phaseTwo();
    try {
      const submit = vi.fn(async () => ({
        totalParsed: 1,
        imported: 1,
        updated: 0,
        skipped: 0,
        unreadCounts: db.getUnreadCounts(),
      }));
      api.importOpmlOrCsv = submit;
      await click('#rail-open-sources-btn');
      await click('wizard-bulkTab');
      await change(el('#import-format-select'), 'youtube_csv');
      await change(
        el('#opml-csv-textarea'),
        [
          'Channel Id,Channel Url,Channel Title',
          'UCbfYPyITQ-7l4upoX8nvctg,,First',
          'UCsBjURrPoezykLs9EqgamOA,,"Second, ""quoted"""',
        ].join('\n')
      );
      await click(el('#sources-batch-import-btn'));
      expect(submit).not.toHaveBeenCalled();
      expect(document.querySelectorAll('.checks input')).toHaveLength(2);
      await change(el('.checks input'), false);
      await click(el('#sources-batch-import-btn'));
      expect(submit).toHaveBeenCalledWith(
        'youtube_csv',
        '"UCsBjURrPoezykLs9EqgamOA","https://www.youtube.com/channel/UCsBjURrPoezykLs9EqgamOA","Second, ""quoted"""'
      );
    } finally {
      db.close();
    }
  });

  it('0.2.2 reads after login, filters the picker, selects just one creator and a Hub and defaults small lists safely', async () => {
    const { db, api, click, el, id, change, document, win } = await phaseTwo();
    try {
      const legacy = vi.spyOn(api, 'syncSessionSubscriptions');
      const candidates = Array.from({ length: 12 }, (_, i) => ({
        title: 'Creator ' + i,
        platform: 'bilibili' as const,
        uid: String(1100 + i),
        id: 'uid:' + (1100 + i),
        alreadySubscribed: i < 2,
      }));
      api.openProviderLogin = async () => ({
        committed: true,
        activeTabId: null, tabs: [],
        activeTarget: 'media',
        visible: true,
        currentUrl: null,
        embeddedFocused: false,
        isLoading: false,
        lastBlockedUrl: null,
      });
      api.discoverSessionSubscriptions = async (platform) => ({
        platform,
        authenticated: true,
        candidates,
        warnings: ['已读取前 500 位关注'],
      });
      const selected = vi.fn(async () => ({
        platform: 'bilibili' as const,
        authenticated: true,
        warnings: [],
        ambiguous: [],
        imported: 1,
        updated: 0,
        skipped: 0,
        unreadCounts: db.getUnreadCounts(),
      }));
      api.importSelectedSessionSubscriptions = selected;
      await click('#rail-open-sources-btn');
      expect((id('detect') as HTMLButtonElement).disabled).toBe(true);
      await change(el('#add-src-url'), 'uid:1100');
      expect((id('detect') as HTMLButtonElement).disabled).toBe(false);
      await click('wizard-loginTab');
      expect(document.activeElement).toBe(id('wizard-loginTab'));
      expect(id('login-bilibili').classList.contains('primary')).toBe(true);
      expect(id('sync-bilibili').classList.contains('secondary')).toBe(true);
      expect(document.querySelectorAll('.login-shortcuts button')).toHaveLength(4);
      await click('login-bilibili');
      await click('sync-login');
      expect(id('subscription-picker').textContent).toContain('已读取 12 位关注（2 位已在工作台）');
      expect((id('import-selected') as HTMLButtonElement).disabled).toBe(true);
      expect(selected).not.toHaveBeenCalled();
      expect(legacy).not.toHaveBeenCalled();
      await click(el('.filter-row button:nth-child(3)'));
      expect(document.querySelectorAll('.choice-row')).toHaveLength(2);
      expect((id('candidate-uid:1100') as HTMLInputElement).disabled).toBe(true);
      await click(el('.filter-row button:nth-child(2)'));
      await change(el('.list-search input'), '1111');
      expect(document.querySelectorAll('.choice-row')).toHaveLength(1);
      await click(el('.filter-row .push'));
      await click(el('.picker .choice-list + .row button'));
      await click('wizard-manage');
      await click('wizard-loginTab');
      const command = async (name: string) => {
        await act(async () => { dispatchDomKeyDown(win, { key: 'k', ctrlKey: true }); });
        await click('cmd-' + name);
      };
      await command('settings');
      expect(id('wizard').getAttribute('aria-hidden')).toBe('true');
      await command('add');
      expect(id('wizard').getAttribute('aria-hidden')).toBeNull();
      expect(id('wizard').contains(document.activeElement)).toBe(true);
      expect(id('import-selected').textContent).toContain('(1)');
      expect(el('.picker .choice-list + .row button').getAttribute('aria-pressed')).toBe('true');
      await click('import-selected');
      expect(selected).toHaveBeenCalledWith({
        platform: 'bilibili',
        candidates: [candidates[11]],
        hubIds: ['research'],
      });
      candidates.splice(4);
      expect(id('sync-bilibili').classList.contains('primary')).toBe(true);
      expect(id('login-bilibili').classList.contains('secondary')).toBe(true);
      await click('sync-bilibili');
      expect(id('import-selected').textContent).toContain('(2)');
    } finally {
      db.close();
    }
  });

  it('0.2.2 batches only filtered sources and exposes theme cards, settings tabs and pane reset', async () => {
    const { db, api, click, id, el, document, key, change } = await phaseTwo();
    try {
      const unsubscribe = vi.spyOn(api, 'unsubscribeSources');
      const before = db.listSources();
      await click('#rail-open-sources-btn');
      await click('wizard-manage');
      await change(el('.list-search input'), 'Alpha');
      await click(el('.filter-row .push'));
      await click('batch-unsubscribe');
      expect(unsubscribe).toHaveBeenCalledTimes(1);
      expect(db.listSources()).toEqual(before.filter((s) => s.title !== 'Alpha'));
      await key('Escape');
      await click('#rail-open-settings-btn');
      await click('settings-appearance');
      expect(document.querySelectorAll('.theme-card')).toHaveLength(3);
      expect(id('preview-theme-matcha').querySelectorAll('i')).toHaveLength(3);
      await click('preview-theme-matcha');
      await click(el('.pack-import summary'));
      await change(id('manifest'), JSON.stringify({
        id: 'ink', name: 'Ink', tokens: { '--bg-canvas': '#101010' },
      }));
      await click('preview-pack');
      await click('install-pack');
      expect(id('preview-theme-ink')).toBeTruthy();
      expect(id('preview-theme-matcha').getAttribute('aria-pressed')).toBe('true');
      await click('settings-extensions');
      expect(el('.pack-card')).toBeTruthy();
      expect(id('pack-theme-ink')).toBeTruthy();
      expect(id('download-research')).toBeTruthy();
      await key('Escape');
      await click(el('#rail-open-settings-btn'));
      expect(Array.from(id('settings').querySelectorAll('[role=tab]'), (tab) => tab.textContent))
        .toEqual(['常规与阅读', '外观与主题', 'AI 助手与引擎', '移动端配对', '扩展与信息包']);
      expect(document.querySelector('#setting-dsh-model')).toBeNull();
      db.saveWorkbenchSettings({ streamWidth: 400 });
      await click('reset-panes');
      expect(db.getWorkbenchSettings().streamWidth).toBeNull();
      await click('settings-assistant');
      expect(el('#setting-dsh-model')).toBeTruthy();
      expect(el('#setting-dsh-provider')).toBeTruthy();
      await click('settings-general');
      expect(document.querySelector('#setting-dsh-model')).toBeNull();
    } finally {
      db.close();
    }
  });

  it('preserves the pack draft, preview, pending subscription and result across Settings sections', async () => {
    const { db, api, click, id, el, change } = await phaseTwo();
    const wait = pauseRequest();
    try {
      const subscribe = vi.spyOn(api, 'subscribeSource').mockImplementation(async () => {
        await wait.pending;
        throw Error('offline');
      });
      await click('#rail-open-settings-btn');
      await click('settings-extensions');
      const draft = JSON.stringify({ id: 'draft', name: 'Draft', version: '1.0.0' });
      await change(id('manifest'), draft);
      await click('preview-pack');
      await click(el('[data-testid=pack-developer] .primary'));
      await click('settings-appearance');
      expect((id('manifest') as HTMLTextAreaElement).value).toBe(draft);
      expect((id('install-pack') as HTMLButtonElement).disabled).toBe(true);
      await click('settings-general');
      await click('settings-extensions');
      expect((el('[data-testid=pack-developer] .primary') as HTMLButtonElement).disabled).toBe(true);
      expect(subscribe).toHaveBeenCalledTimes(1);
      await act(async () => wait.resume());
      expect((id('install-pack') as HTMLButtonElement).disabled).toBe(false);
      await click('settings-appearance');
      expect(el('.tree-pane [role=status]').textContent).toContain('2');
    } finally {
      wait.resume();
      db.close();
    }
  });

  it('uses localized pack counts and promotes subscription only for enabled packs', async () => {
    const { db, click, id, key } = await phaseTwo();
    try {
      expect(dictionaries['zh-CN']).toMatchObject({
        sourcesCount: '个订阅源',
        actionsCount: '个快捷操作',
      });
      expect(dictionaries['en-US']).toMatchObject({
        sourcesCount: 'sources',
        actionsCount: 'actions',
      });
      await click('#rail-open-settings-btn');
      await click('settings-extensions');
      const card = () => id('pack-developer');
      expect(card().querySelector('small')?.textContent).toBe('2 个订阅源 · 1 个快捷操作');
      expect(card().querySelector('.pack-enabled')?.textContent).toBe('已启用');
      expect(card().querySelector('.primary')?.textContent).toBe('一键订阅包内源');
      const toggle = () => card().querySelector<HTMLElement>('button.secondary')!;
      expect(toggle().textContent).toBe('停用');
      await click(toggle());
      expect(toggle().textContent).toBe('启用');
      expect(card().querySelector('.primary, .pack-enabled')).toBeNull();
      await key('Escape');
      await click('language');
      await click('#rail-open-settings-btn');
      await click('settings-extensions');
      expect(card().querySelector('small')?.textContent).toBe('2 sources · 1 action');
    } finally {
      db.close();
    }
  });

  it('allows a login tab to finish opening over an active video', async () => {
    const { win, document } = setupLinkedomGlobals(1280);
    const h = createMockWorkbenchApi();
    h.itemsByPartition.all = [makeSampleFeedItem({ id: 'video' })];
    h.api.openProviderLogin = async (platform) => {
      const snap = await h.api.loadEmbeddedStage('media', 'https://www.youtube.com/feed/channels', {
        platform,
      });
      return { ...snap, committed: true };
    };
    win.meridian = h.api;
    const { App } = await import('../src/renderer/App.js');
    mountedRoot = createRoot(document.getElementById('root')!);
    await act(async () => mountedRoot!.render(<App />));
    const button = (id: string) => document.querySelector<HTMLButtonElement>('[data-testid=' + id + ']');
    await act(async () => button('embed')!.click());
    await act(async () => document.getElementById('rail-open-sources-btn')!.click());
    for (const id of ['wizard-loginTab', 'login-youtube'])
      await act(async () => button(id)!.click());
    expect(button('login-youtube')).toBeNull();
    expect(button('login-back')).toBeTruthy();
    expect(button('digest')).toBeNull();
  });

  it('reconciles native tab switches and blocks stale item actions during ownership changes', async () => {
    const { win, document } = setupLinkedomGlobals(1280);
    const h = createMockWorkbenchApi();
    const a = makeSampleFeedItem({ id: 'one', title: 'A' });
    const b = makeSampleFeedItem({
      id: 'two', title: 'B', url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb',
    });
    h.itemsByPartition.all = [a, b];
    const load = vi.spyOn(h.api, 'loadEmbeddedStage');
    const switchTab = vi.spyOn(h.api, 'switchTab');
    const digest = vi.spyOn(h.api, 'summarizeItem');
    const star = vi.spyOn(h.api, 'setStarred');
    const translate = vi.spyOn(h.api, 'translateFull');
    const copy = vi.fn().mockResolvedValue(true);
    win.meridian = Object.assign(h.api, { copyMarkdown: copy });
    const { App } = await import('../src/renderer/App.js');
    mountedRoot = createRoot(document.getElementById('root')!);
    await act(async () => mountedRoot!.render(<App />));
    const button = (id: string) => document.querySelector<HTMLButtonElement>('[data-testid=' + id + ']')!;
    const click = (id: string) => act(async () => button(id).click());
    await click('embed');
    await click('item-two');
    const { tabs } = await load.mock.results[1].value as StageStateSnapshotPayload;
    const other = { ...tabs[0], id: 'outside', itemId: 'outside' };
    const wait = pauseRequest();
    vi.spyOn(h.api, 'getItem').mockImplementationOnce(async () => {
      await wait.pending;
      return makeSampleFeedItem({ id: 'outside' });
    });
    const controls = ['digest', 'star-item', 'translate-full', 'export-item'];
    await act(async () => {
      h.emitStageState({ tabs: [...tabs, other], activeTabId: other.id, ownerEpoch: 5 });
      // Even before React commits the disabled buttons, the old handlers must be safe.
      for (const id of controls) button(id).click();
      dispatchDomKeyDown(win, { key: 'a' });
    });
    for (const id of controls) expect(button(id).disabled).toBe(true);
    expect(digest).not.toHaveBeenCalled();
    expect(star).not.toHaveBeenCalled();
    expect(translate).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid=export-copy]')).toBeNull();

    // A newer native activation wins against the delayed off-list lookup.
    await act(async () => h.emitStageState({ activeTabId: a.id, currentUrl: a.url, ownerEpoch: 6 }));
    await act(async () => wait.resume());
    expect(button('item-one').getAttribute('aria-pressed')).toBe('true');
    expect(switchTab).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledTimes(2);
    for (const id of controls) expect(button(id).disabled).toBe(false);
    await click('digest');
    await click('star-item');
    await click('export-item');
    await click('export-copy');
    expect(digest).toHaveBeenCalledExactlyOnceWith(a.id);
    expect(star).toHaveBeenCalledExactlyOnceWith({itemId:a.id,isStarred:!a.isStarred});
    expect(copy).toHaveBeenCalledWith(expect.objectContaining({
      citations: [expect.objectContaining({ itemId: a.id })],
    }));
    await act(async () => h.emitStageState({
      tabs: tabs.map((tab) => tab.id === a.id ? { ...tab, itemId: null } : tab), ownerEpoch: 7,
    }));
    for (const id of controls) expect(button(id).disabled).toBe(true);
    await act(async () => h.emitStageState({
      tabs, activeTabId: b.id, currentUrl: b.url, ownerEpoch: 8,
    }));
    await click('translate-full');
    expect(translate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ itemId: b.id }));
  });

  it('blocks item Copilot prompts and submits while a native popup is pending or unowned', async () => {
    const { win, document } = setupLinkedomGlobals();
    const h = createMockWorkbenchApi();
    const a = makeSampleFeedItem({ id: 'A' });
    h.itemsByPartition.all = [a];
    const load = vi.spyOn(h.api, 'loadEmbeddedStage');
    const ask = vi.spyOn(h.api, 'askCopilot');
    win.meridian = h.api;
    const { App } = await import('../src/renderer/App.js');
    mountedRoot = createRoot(document.getElementById('root')!);
    await act(async () => mountedRoot!.render(<App />));
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid=embed]')!.click());
    const { tabs } = await load.mock.results[0].value as StageStateSnapshotPayload;
    const popup = { ...tabs[0], id: 'popup', itemId: 'B', url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb' };
    const wait = pauseRequest();
    const lookup = vi.spyOn(h.api, 'getItem').mockImplementationOnce(async () => {
      await wait.pending;
      return null;
    });
    const input = document.querySelector<HTMLTextAreaElement>('#copilot-prompt-textarea')!;
    const submit = () => document.querySelector('.copilot-pane form')!.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true })
    );
    const quickPrompt = () => document.querySelector<HTMLButtonElement>('.quick-prompt-grid button')!.click();
    const propsKey = Object.keys(input).find((key) => key.startsWith('__reactProps$'))!;
    const props = (input as unknown as Record<string, { onChange: (e: unknown) => void }>)[propsKey];
    await act(async () => props.onChange({ target: { value: 'Explain A' } }));
    expect(document.querySelector<HTMLButtonElement>('.copilot-pane form button')!.disabled).toBe(false);
    await act(async () => {
      h.emitStageState({ tabs: [...tabs, popup], activeTabId: popup.id, currentUrl: popup.url, ownerEpoch: 5 });
      // Both handlers still have A's rendered context until React commits the switch.
      quickPrompt();
      submit();
    });
    expect(lookup).toHaveBeenCalledWith('B');
    expect(ask).not.toHaveBeenCalled();
    const checkNoItem = async () => {
      expect(document.querySelector('[data-testid=context-item]')).toBeNull();
      expect(input.value).toBe('');
      await act(async () => quickPrompt());
      expect(ask).not.toHaveBeenCalledWith(expect.objectContaining({ contextKind: 'item' }));
    };
    await checkNoItem();
    await act(async () => wait.resume());
    await checkNoItem();

    await act(async () => h.emitStageState({ activeTabId: a.id, currentUrl: a.url, ownerEpoch: 6 }));
    expect(input.value).toBe('Explain A');
    await act(async () => { submit(); });
    expect(ask).toHaveBeenLastCalledWith(expect.objectContaining({
      contextKind: 'item', contextId: a.id, question: 'Explain A',
    }));
  });

  it('switches warm tabs, synchronizes the selected card and shows live progress and resume time', async () => {
    const { win, document } = setupLinkedomGlobals(1280);
    const h = createMockWorkbenchApi();
    h.itemsByPartition.all = [
      makeSampleFeedItem({
        id: 'one',
        title: 'First',
        playbackPositionSec: 5,
        playbackDurationSec: 50,
      }),
      makeSampleFeedItem({
        id: 'two',
        title: 'Second',
        url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb',
      }),
    ];
    const load = vi.spyOn(h.api, 'loadEmbeddedStage');
    const select = vi.spyOn(h.api, 'switchTab');
    const close = vi.spyOn(h.api, 'closeTab');
    win.meridian = h.api;
    const { App } = await import('../src/renderer/App.js');
    mountedRoot = createRoot(document.getElementById('root')!);
    await act(async () => mountedRoot!.render(<App />));
    const el = (selector: string) => document.querySelector<HTMLElement>(selector)!;
    const click = (selector: string) => act(async () => el(selector).click());
    expect(el('.reading .playback-progress').getAttribute('aria-valuenow')).toBe('5');
    expect(el('[data-testid=item-one] .playback-progress > span').style.width).toBe('10%');
    await click('[data-testid=embed]');
    await click('[data-testid=item-two]');
    expect(document.querySelectorAll('.media-tab')).toHaveLength(2);
    expect(el('.media-strip').nextElementSibling?.id).toBe('stage-embed-slot');
    await click('.media-tab-select');
    expect(select).toHaveBeenCalledWith('one');
    expect(el('[data-testid=item-one]').getAttribute('aria-pressed')).toBe('true');
    expect(load).toHaveBeenCalledTimes(2);
    const snap = await select.mock.results[0].value;
    await act(async () =>
      h.emitStageState({
        tabs: snap.tabs.map((t: { id: string }) =>
          t.id === 'one' ? { ...t, resumedFromSec: 263 } : t
        ),
        playbackProgress: { itemId: 'one', positionSec: 263, durationSec: 526 },
      })
    );
    expect(el('.media-resumed').textContent).toContain('04:23');
    expect(el('[data-testid=item-one] .playback-progress > span').style.width).toBe('50%');
    await click('.media-tab-close');
    expect(close).toHaveBeenCalledWith('one');
    expect(el('[data-testid=item-two]').getAttribute('aria-pressed')).toBe('true');
    await click('.media-tab-close');
    expect(el('#stage-embed-slot')).toBeNull();
    expect(el('.media-strip')).toBeNull();
  });

  it('0.2.1 keeps video switches embedded, resets peeks on Escape and shields resizes and dialogs', async () => {
    const { win, document } = setupLinkedomGlobals(1440);
    const h = createMockWorkbenchApi();
    const one = makeSampleFeedItem({ id: 'one' });
    const two = makeSampleFeedItem({
      id: 'two',
      platform: 'bilibili',
      url: 'https://www.bilibili.com/video/BV1xx411c7mD',
    });
    h.itemsByPartition.all = [
      one,
      two,
      makeSampleFeedItem({ id: 'text', partition: 'newsletter' }),
    ];
    const load = vi.spyOn(h.api, 'loadEmbeddedStage');
    const close = vi.spyOn(h.api, 'closeEmbeddedStage');
    const save = vi.spyOn(h.api, 'saveWorkbenchSettings');
    win.meridian = h.api;
    const { App } = await import('../src/renderer/App.js');
    mountedRoot = createRoot(document.getElementById('root')!);
    await act(async () => mountedRoot!.render(<App />));
    const el = (selector: string) => document.querySelector<HTMLElement>(selector)!;
    const click = (selector: string) => act(async () => el(selector).click());
    const full = () => act(async () => h.emitStageState({ htmlFullscreen: true }));
    const key = (key: string, ctrlKey = false) =>
      act(async () => {
        dispatchDomKeyDown(win, { key, ctrlKey });
      });
    expect(el('.stage-mode-tabs').getAttribute('role')).toBe('tablist');
    await click('[data-testid=embed]');
    const navigateInsidePlayer = (currentUrl: string) =>
      act(async () => h.emitStageState({ currentUrl }));
    await navigateInsidePlayer('https://youtu.be/dQw4w9WgXcQ?t=60');
    await click('[data-testid=item-one]');
    expect(load).toHaveBeenCalledTimes(1);
    await navigateInsidePlayer('https://www.youtube.com/watch?v=another1234');
    await click('[data-testid=item-one]');
    expect(load).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenLastCalledWith('media', one.url, expect.objectContaining({ itemId: one.id, platform: one.platform }));
    await click('[data-testid=item-two]');
    await navigateInsidePlayer(two.url + '/?p=3');
    await click('[data-testid=embed]');
    // p=3 is a different part. Returning to the original item reloads p=1.
    expect(load).toHaveBeenCalledTimes(4);
    await navigateInsidePlayer('https://www.bilibili.com/video/av23456');
    await click('[data-testid=embed]');
    expect(load).toHaveBeenCalledTimes(5);
    expect(load).toHaveBeenLastCalledWith('media', two.url, expect.objectContaining({ itemId: two.id, platform: two.platform }));
    expect(close).not.toHaveBeenCalled();
    expect(el('#stage-embed-slot')).toBeTruthy();
    await full();
    expect(el('.pane-resizer')).toBeNull();
    await click('.fullscreen-edge.left');
    expect(el('.workbench-shell').dataset.peek).toBe('left');
    await click('.fullscreen-edge.right');
    expect(el('.workbench-shell').dataset.peek).toBe('right');
    expect(el('.copilot-pane')).toBeTruthy();
    await key('Escape');
    expect(el('.html-fullscreen')).toBeNull();
    await full();
    expect(el('.workbench-shell').hasAttribute('data-peek')).toBe(false);
    await key('k', true);
    expect(el('.html-fullscreen')).toBeNull();
    expect(h.geometryCalls.at(-1)?.occlusionCount).toBeGreaterThan(0);
    await key('Escape');
    expect(h.geometryCalls.at(-1)?.occlusionCount).toBe(0);
    for (const trigger of [
      '#rail-open-sources-btn',
      '[data-testid=notifications-bell]',
      '#rail-open-settings-btn',
      '[data-testid=new-hub]',
    ]) {
      await full();
      await click(trigger);
      expect(el('.html-fullscreen')).toBeNull();
      expect(h.geometryCalls.at(-1)?.occlusionCount).toBeGreaterThan(0);
      await key('Escape');
      expect(h.geometryCalls.at(-1)?.occlusionCount).toBe(0);
    }
    const splitter = el('[data-testid=resizer-list]');
    const pointer = (type: string, clientX: number) =>
      act(async () => {
        splitter.dispatchEvent(
          Object.assign(new Event(type, { bubbles: true }), { button: 0, pointerId: 2, clientX })
        );
      });
    splitter.setPointerCapture = vi.fn();
    save.mockClear();
    await pointer('pointerdown', 450);
    await pointer('pointermove', 530);
    expect(h.geometryCalls.at(-1)?.occlusionCount).toBe(1);
    expect(document.body.classList.contains('is-resizing')).toBe(true);
    expect(save).not.toHaveBeenCalled();
    await pointer('pointerup', 530);
    expect(save).toHaveBeenCalledExactlyOnceWith({ streamWidth: 440 });
    expect(h.geometryCalls.at(-1)?.occlusionCount).toBe(0);
    expect(load).toHaveBeenCalledTimes(5);
    await act(async () => {
      dispatchDomKeyDown(splitter, { key: 'ArrowLeft', shiftKey: true });
    });
    expect(save).toHaveBeenLastCalledWith({ streamWidth: 392 });
    await act(async () => {
      dispatchDomKeyDown(splitter, { key: 'Home' });
    });
    expect(save).toHaveBeenLastCalledWith({ streamWidth: null });
    save.mockClear();
    splitter.hasPointerCapture = () => true;
    splitter.releasePointerCapture = vi.fn();
    for (const reason of ['blur', 'hidden', 'pointercancel', 'lostpointercapture']) {
      await pointer('pointerdown', 450);
      await pointer('pointermove', 530);
      expect(h.geometryCalls.at(-1)?.occlusionCount).toBe(1);
      await act(async () => {
        if (reason === 'blur') win.dispatchEvent(new Event('blur'));
        else if (reason === 'hidden') {
          Object.defineProperty(document, 'hidden', { value: true, configurable: true });
          document.dispatchEvent(new Event('visibilitychange'));
          Object.defineProperty(document, 'hidden', { value: false });
        } else {
          splitter.dispatchEvent(
            Object.assign(new Event(reason, { bubbles: true }), { pointerId: 2 })
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
      await pointer('pointerup', 530);
      expect(splitter.getAttribute('aria-valuenow')).toBe('360');
      expect(document.body.classList.contains('is-resizing')).toBe(false);
      expect(h.geometryCalls.at(-1)?.occlusionCount).toBe(0);
      expect(save).not.toHaveBeenCalled();
    }
    expect(splitter.releasePointerCapture).toHaveBeenCalledTimes(4);
    await act(async () => {
      dispatchDomKeyDown(el('[data-testid=resizer-aside]'), { key: 'ArrowLeft' });
    });
    expect(save).toHaveBeenLastCalledWith({ assistantWidth: 333 });
    await act(async () => {
      el('[data-testid=resizer-rail]').dispatchEvent(new Event('dblclick', { bubbles: true }));
    });
    expect(save).toHaveBeenLastCalledWith({ sidebarWidth: null });
    await click('[data-testid=item-text]');
    expect(el('#stage-embed-slot')).toBeNull();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('0.2.1 returns to the original constrained pane width and releases capture on unmount', async () => {
    const { document } = setupLinkedomGlobals(1440);
    const settings = {
      ...DEFAULT_WORKBENCH_SETTINGS,
      sidebarWidth: 340,
      streamWidth: 620,
      assistantWidth: 540,
    };
    const save = vi.fn(async () => true);
    function Splitters() {
      const panes = usePaneResizers(settings, true, true, dictionaries['en-US']);
      return (
        <>
          {panes.splitter('rail', save)}
          {panes.splitter('list', save)}
        </>
      );
    }
    mountedRoot = createRoot(document.getElementById('root')!);
    await act(async () => mountedRoot!.render(<Splitters />));
    const [rail, list] = Array.from(document.querySelectorAll<HTMLElement>('[role=separator]'));
    rail.setPointerCapture = vi.fn();
    rail.hasPointerCapture = () => true;
    rail.releasePointerCapture = vi.fn();
    const pointer = (type: string, clientX: number) =>
      act(async () => {
        rail.dispatchEvent(
          Object.assign(new Event(type, { bubbles: true }), { button: 0, pointerId: 7, clientX })
        );
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
    await pointer('pointerdown', 340);
    await pointer('pointermove', 240);
    expect(rail.getAttribute('aria-valuenow')).toBe('240');
    expect(list.getAttribute('aria-valuenow')).toBe('260');
    await pointer('pointermove', 340);
    expect(rail.getAttribute('aria-valuenow')).toBe('340');
    await pointer('pointerup', 340);
    expect(save).not.toHaveBeenCalled();
    await pointer('pointerdown', 340);
    await pointer('pointermove', 240);
    await pointer('pointerup', 300);
    expect(save).toHaveBeenCalledExactlyOnceWith({ sidebarWidth: 300 });
    await pointer('pointerdown', 340);
    await act(async () => mountedRoot!.unmount());
    mountedRoot = null;
    expect(rail.releasePointerCapture).toHaveBeenCalledTimes(3);
    expect(document.body.classList.contains('is-resizing')).toBe(false);
  });

  it.each(['nav-paper', 'filter-unread'])(
    '0.2.1 replaces stale membership when locale changes during %s',
    async (action) => {
      const { api, db, click, el, id, first, document } = await phaseTwo();
      try {
        db.markItemRead(first.item.id);
        const gate = pauseRequest();
        const original = api.queryStream;
        const query = vi.spyOn(api, 'queryStream').mockImplementationOnce(async (q) => {
          const page = await original(q);
          await gate.pending;
          return page;
        });
        expect(id('resizer-rail').getAttribute('aria-label')).toBe('调整侧栏宽度');
        await click(action);
        expect(query).toHaveBeenCalledTimes(1);
        expect(document.querySelector('.stream-card')).toBeNull();
        await click('language');
        expect(id('resizer-rail').getAttribute('aria-label')).toBe('Resize sidebar');
        expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ locale: 'en-US' }));
        const check = () => {
          expect(document.querySelectorAll('.stream-card')).toHaveLength(2);
          expect(el('.monograph-title').textContent).toBe(
            action === 'nav-paper' ? 'Kernel 5' : 'Kernel 2'
          );
          expect(document.querySelector('[data-testid="item-' + first.item.id + '"]')).toBeNull();
        };
        check();
        await act(async () => gate.resume());
        check();
        await click('language');
        expect(id('resizer-rail').getAttribute('aria-label')).toBe('调整侧栏宽度');
      } finally {
        db.close();
      }
    }
  );

  it('0.2.1 rejects a cover for a different source revision in the reader and the stream', async () => {
    const { api, db, first, el } = await phaseTwo();
    try {
      const translate = vi.spyOn(api, 'translateVisibleItems').mockResolvedValue({
        [first.item.id]: {
          revision: (first.item.revision ?? 1) + 1,
          title: '过期标题',
          takeaway: '过期摘要',
        },
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 240));
      });
      expect(translate).toHaveBeenCalledTimes(1);
      expect(el('.monograph-title').textContent).toBe(first.item.title);
      expect(el('.stream-card-title').textContent?.trim()).toBe(first.item.title);
      expect(el('.takeaway').textContent).not.toContain('过期摘要');
    } finally {
      db.close();
    }
  });

  it('0.2.1 preserves a pending manual Highlights refresh through cover hydration', async () => {
    const { api, db, first, id, click } = await phaseTwo();
    try {
      const gate = pauseRequest();
      const get = vi.spyOn(api, 'getHighlights');
      vi.spyOn(api, 'refreshHighlights').mockImplementation(async () => {
        await gate.pending;
        return {
          locale: 'zh-CN',
          provenance: 'dsh_live',
          markdown: 'Manual result',
          citations: [],
        };
      });
      api.translateVisibleItems = async () => ({
        [first.item.id]: { revision: first.item.revision ?? 1, title: '已翻译' },
      });
      await click('refresh-highlights');
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 240));
      });
      expect(id('item-' + first.item.id).textContent).toContain('已翻译');
      expect(get).not.toHaveBeenCalled();
      expect(id('refresh-highlights').hasAttribute('disabled')).toBe(true);
      await act(async () => gate.resume());
      expect(id('highlights').textContent).toContain('Manual result');
    } finally {
      db.close();
    }
  });

  it('0.2.1 forwards offline status and retries the failed manual Highlights operation', async () => {
    const { api, db, win, el, click } = await phaseTwo();
    try {
      const get = vi.spyOn(api, 'getHighlights');
      const refresh = vi.spyOn(api, 'refreshHighlights').mockRejectedValueOnce(Error('offline'));
      await act(async () => {
        win.dispatchEvent(new Event('offline'));
      });
      expect(get).toHaveBeenLastCalledWith(expect.objectContaining({ allowTranslate: false }));
      await click('refresh-highlights');
      await click(el('.highlights [role=alert] button'));
      expect(refresh).toHaveBeenCalledTimes(2);
      expect(refresh).toHaveBeenLastCalledWith(expect.objectContaining({ allowTranslate: false }));
      expect(get).toHaveBeenCalledTimes(1);
      await act(async () => {
        win.dispatchEvent(new Event('online'));
      });
      expect(get).toHaveBeenLastCalledWith(expect.objectContaining({ allowTranslate: true }));
    } finally {
      db.close();
    }
  });

  it('0.2.1 translates visible rows once, restores originals on opt-out and refreshes localized details', async () => {
    const { db, api, el, click, change, first, id, key } = await phaseTwo();
    try {
      const detail = vi.spyOn(api, 'getItem');
      const translate = vi.fn(async () => ({
        [first.item.id]: {
          revision: first.item.revision ?? 1,
          title: '内核更新',
          takeaway: '新调度器降低了延迟。',
        },
      }));
      api.translateVisibleItems = translate;
      await act(async () => {
        await new Promise((r) => setTimeout(r, 240));
      });
      expect(translate).toHaveBeenCalledTimes(1);
      expect(el('.monograph-title').textContent).toBe('内核更新');
      expect(el('.original-title').textContent).toBe(first.item.title);
      expect(el('.stream-card-title').title).toBe(first.item.title);
      expect(el('.takeaway').textContent).toContain('新调度器降低了延迟');
      await click(el('#rail-open-settings-btn'));
      await change(id('auto-translate'), false);
      await key('Escape');
      expect(el('.monograph-title').textContent).toBe(first.item.title);
      expect(db.getWorkbenchSettings().autoTranslateCover).toBe(false);
      detail.mockClear();
      await click('language');
      expect(detail).toHaveBeenCalledWith(first.item.id);
      expect(el('.takeaway').textContent).toContain('Why it matters');
    } finally {
      db.close();
    }
  });

  it('P2-01 shows a single first-sync action and distinguishes loading, failure and empty', async () => {
    const { db, document, feedListeners, el } = await phaseTwo(true);
    try {
      const send = async (phase: 'starting' | 'failed' | 'completed') =>
        act(async () => {
          for (const listener of feedListeners) listener({ platform: 'feeds', phase });
        });
      await send('starting');
      expect(el('.stream-list').textContent).toContain('正在同步首批订阅');
      expect(document.body.textContent).not.toContain('今天还没有新内容');
      await send('failed');
      expect(el('.stream-list').textContent).toContain('同步失败');
      expect(document.querySelectorAll('.empty button')).toHaveLength(1);
      await send('completed');
      expect(el('.stream-list').textContent).toContain('今天还没有新内容');
    } finally {
      db.close();
    }
  });

  it('P2-02 / P2-03 keeps persisted counts, scroll, loaded rows and folds across language changes', async () => {
    const { db, click, document, el, id, add } = await phaseTwo();
    try {
      const more = Array.from({ length: 73 }, (_, i) => add('Alpha', 0, i + 7));
      db.db.exec('UPDATE items SET is_read=1');
      await click('nav-all');
      expect(el('.group-head').textContent).toContain('0 / 76');
      expect(id('mark-group').hasAttribute('disabled')).toBe(true);
      await click('more');
      const target = more.at(-1)!.item;
      await click('item-' + target.id);
      await click(el('[data-testid=group-earlier] button'));
      const list = el('.stream-list');
      list.scrollTop = 700;
      await click('language');
      expect(el('.stream-list')).toBe(list);
      expect(list.scrollTop).toBe(700);
      expect(document.querySelectorAll('.stream-card')).toHaveLength(78);
      expect(id('item-' + target.id).getAttribute('aria-pressed')).toBe('true');
      expect(id('group-earlier').querySelector('.stream-card')).toBeNull();
    } finally {
      db.close();
    }
  });

  it('P2-04 advances through surviving unread cards and restores focus', async () => {
    const { db, document, click, key, id, el, second, third, add } = await phaseTwo();
    try {
      const fourth = add('Alpha', 0, 7);
      await click('filter-unread');
      await key('j');
      expect(el('.monograph-title').textContent).toBe(second.item.title);
      expect(document.activeElement).toBe(id('item-' + third.item.id));
      await key('j');
      expect(el('.monograph-title').textContent).toBe(third.item.title);
      expect(document.activeElement).toBe(id('item-' + fourth.item.id));
    } finally {
      db.close();
    }
  });

  it('P2-R2-01 follows a Bilibili pack from another ledger with embedded playback', async () => {
    const { db, click, id, change, key, el, api } = await phaseTwo();
    const original = new MeridianDatabase(':memory:', ':memory:');
    const url = 'https://www.bilibili.com/video/BV1xx411c7mD';
    const fetch = vi.spyOn(network, 'safeFetchText').mockImplementation(async (feed) => ({
      status: 200,
      finalUrl: feed,
      contentType: 'application/json',
      text: JSON.stringify({
        code: 0,
        data: { archives: [{ title: 'Systems', bvid: 'BV1xx411c7mD', pubdate: 1700000000 }] },
      }),
    }));
    try {
      const { previewSource } = await import('../src/core/pipelines/registry.js');
      const { record } = original.upsertSource(await previewSource({ urlOrHandle: 'uid:123456' }));
      const hub = actions.createHub.run(original, { title: 'Video', sourceIds: [record.id] });
      const pack = actions.exportInterestPack.run(original, { hubId: hub.id });
      expect(pack.sources[0].url).toBe('https://space.bilibili.com/123456/video');
      db.upsertSource({
        title: 'Mirror',
        kind: 'newsletter',
        platform: 'rss',
        siteUrl: 'https://rsshub.app',
        canonicalHandle: 'rss:' + record.feedUrl,
        feedUrl: record.feedUrl,
      });
      await click('#rail-open-settings-btn');
      await click('settings-extensions');
      await click(el('.pack-import summary'));
      await change(id('manifest'), JSON.stringify(pack));
      await click('preview-pack');
      await click('install-pack');
      await click(el('[data-testid=pack-' + pack.id + '] button'));
      const imported = db.listSources().find((s) => s.canonicalHandle === record.canonicalHandle);
      expect(imported).toMatchObject({ platform: 'bilibili', connectorId: 'bilibili' });
      await act(async () => {
        await vi.waitFor(() => expect(db.listItems({ partition: 'video' })).toHaveLength(1), {
          timeout: 2500,
        });
      });
      const [video] = db.listItems({ partition: 'video' });
      expect(video).toMatchObject({ platform: 'bilibili', sourceId: imported!.id, mediaUrl: url });
      await key('Escape');
      const load = vi.spyOn(api, 'loadEmbeddedStage');
      await click('nav-video');
      await click('item-' + video.id);
      await click('embed');
      expect(load).toHaveBeenCalledWith('media', url, expect.objectContaining({ itemId: expect.any(String) }));
    } finally {
      fetch.mockRestore();
      original.close();
      db.close();
    }
  });

  it('P2-R2-02 distinguishes same-name subscriptions in management and Hub choices', async () => {
    const { db, feedListeners, click, id, key, el } = await phaseTwo();
    try {
      for (const host of ['one.org', 'two.org']) {
        db.upsertSource({
          title: 'News',
          kind: 'newsletter',
          platform: 'rss',
          canonicalHandle: host,
          siteUrl: 'https://' + host,
          feedUrl: 'https://' + host + '/feed',
        });
      }
      await act(async () => {
        for (const listener of feedListeners) listener({ platform: 'feeds', phase: 'completed' });
      });
      await click('#rail-open-sources-btn');
      await click('wizard-manage');
      for (const host of ['one.org', 'two.org'])
        expect(id('wizard').textContent).toContain('News · ' + host);
      await key('Escape');
      await click('new-hub');
      for (const host of ['one.org', 'two.org'])
        expect(el('.checks').textContent).toContain('News · ' + host);
    } finally {
      db.close();
    }
  });

  it('P1-08 filters hub items and preserves the active hub on reselection', async () => {
    const { db, document, click, change, el, id, api, add } = await phaseTwo();
    try {
      const { source } = add('Helium', 0, 7);
      db.db.prepare("UPDATE items SET title='Helium experiment' WHERE source_id=?").run(source.id);
      await api.updateHub!({ hubId: 'research', sourceIds: [source.id] });
      await click('#rail-open-sources-btn');
      await click('wizard-loginTab');
      api.syncSessionSubscriptions = async (platform) => ({
        platform,
        authenticated: true,
        imported: 0,
        updated: 0,
        skipped: 0,
        ambiguous: [],
        warnings: [],
      });
      await click('sync-youtube');
      await act(async () => {
        dispatchDomKeyDown(window, { key: 'Escape' });
      });
      await click('hub-research');
      expect(id('hub-research').textContent).toContain('1');
      expect(el('.stream-list').textContent).toContain('Helium');
      expect(document.querySelector('.stream-list .empty')).toBeNull();
      await click('hub-research');
      expect(el('.stream-list').textContent).toContain('Helium');
      await change(el('.search-input'), 'missing');
      expect(el('.stream-list').textContent).not.toContain('Helium');
      await change(el('.search-input'), 'helium');
      expect(el('.stream-list').textContent).toContain('Helium');
    } finally {
      db.close();
    }
  });

  it('P1-09 reapplies current search, unread and starred filters after Discover refresh', async () => {
    const { db, mock, first, api, click, el, change, document } = await phaseTwo();
    try {
      mock.itemsByPartition.discovery = [{ ...first.item, partition: 'discovery' }];
      const load = vi
        .spyOn(api, 'listItems')
        .mockImplementation(async (q) =>
          q.searchQuery || q.starredOnly || q.unreadOnly ? [] : [first.item]
        );
      await click('nav-discovery');
      await change(el('.search-input'), 'missing');
      for (const f of ['unread', 'star']) {
        await click('filter-' + f);
        await click(el('.tuner-panel button.primary'));
        expect(load.mock.calls.at(-1)?.[0]).toMatchObject({
          searchQuery: 'missing',
          unreadOnly: f === 'unread',
          starredOnly: f === 'star',
        });
        expect(document.querySelector('.stream-card')).toBeNull();
      }
    } finally {
      db.close();
    }
  });

  it('P1-04 / P2-05 opens direct enclosures externally and restores media or preserves PDF on login failure', async () => {
    const { db, api, click, id, document, key, first } = await phaseTwo();
    try {
      const open = vi.spyOn(api, 'openExternalSafe');
      db.upsertItem({
        ...first.item,
        sourceId: null,
        platform: 'rss',
        canonicalExternalId: 'movie',
        medium: 'video',
        partition: 'video',
        mediaUrl: 'https://example.org/sample.mp4',
      });
      await click('nav-video');
      await click('embed');
      expect(open).toHaveBeenCalledWith('https://example.org/sample.mp4');
      db.upsertItem({
        ...first.item,
        sourceId: null,
        platform: 'youtube',
        canonicalExternalId: 'clip',
        publishedAt: new Date(2026, 10, 12, 11).toISOString(),
        medium: 'video',
        partition: 'video',
      });
      db.upsertItem({
        ...first.item,
        sourceId: null,
        platform: 'rss',
        canonicalExternalId: 'paper',
        medium: 'paper',
        partition: 'paper',
        pdfUrl: 'https://example.org/p.pdf',
      });
      api.openProviderLogin = async () => {
        throw Error('offline');
      };
      for (const kind of ['video', 'paper']) {
        await click('nav-all');
        await click('nav-' + kind);
        await click('embed');
        expect(document.getElementById('stage-embed-slot')).toBeTruthy();
        await click('#rail-open-sources-btn');
        await click('wizard-loginTab');
        await click('login-youtube');
        await key('Escape');
        expect(id('read').getAttribute('aria-selected')).toBe(String(kind === 'video'));
      }
    } finally {
      db.close();
    }
  });

  it('P1-05 keeps provider sync accessible beside targeted retries and shows one provider retry', async () => {
    const { db, api, click, id, el } = await phaseTwo();
    try {
      await click('language');
      api.syncSessionSubscriptions = async (platform) => ({
        platform,
        authenticated: true,
        imported: 2,
        updated: 0,
        skipped: 0,
        failed: 2,
        failedSourceIds: ['one', 'two'],
        ambiguous: [],
        warnings: ['YouTube 请求失败 HTTP 429，请稍后重试'],
      });
      api.syncSources = vi.fn(async (ids: string[]) => ({
        syncedOk: ids.length,
        syncFailed: 0,
        syncErrors: [],
        failedSourceIds: [],
        unreadCounts: db.getUnreadCounts(),
      }));
      await click('#rail-open-sources-btn');
      await click('wizard-loginTab');
      await click('sync-youtube');
      expect(id('wizard').textContent).toContain('2 imported, 2 failed');
      expect(id('wizard').textContent).toContain('HTTP 429');
      expect(id('wizard').textContent).toContain('Takeout');
      expect(id('sync-youtube').textContent).toBe('Sync subscriptions');
      expect(id('retry-feeds-youtube').textContent).toBe('Retry failed feeds');
      const fullSync = vi.spyOn(api, 'syncSessionSubscriptions');
      await click('sync-youtube');
      expect(fullSync).toHaveBeenCalledTimes(1);
      expect(api.syncSources).not.toHaveBeenCalled();
      await click('retry-feeds-youtube');
      expect(api.syncSources).toHaveBeenCalledWith(['one', 'two']);
      expect(id('wizard').textContent).not.toContain('2 failed');
      api.syncSessionSubscriptions = async (platform) => ({
        platform,
        authenticated: true,
        imported: 1,
        updated: 0,
        skipped: 0,
        failed: 2,
        ambiguous: [],
        failedSourceIds: ['show'],
        feedErrors: ['Show A HTTP 503'],
        warnings: ['Show B match failed', 'Show A HTTP 503'],
      });
      await click('sync-spotify');
      expect(id('sync-spotify').textContent).toBe('Sync subscriptions');
      await click('retry-feeds-spotify');
      expect(api.syncSources).toHaveBeenLastCalledWith(['show']);
      expect(id('sync-spotify').textContent).toBe('Retry sync');
      expect(id('sync-spotify').parentElement!.querySelectorAll('button')).toHaveLength(2);
      expect(id('wizard').textContent).toContain('1 imported, 1 failed');
      expect(id('wizard').textContent).toContain('Show B match failed');
      expect(id('wizard').textContent).not.toContain('HTTP 503');
      const retry = vi.spyOn(api, 'syncSessionSubscriptions');
      await click('sync-spotify');
      expect(retry).toHaveBeenCalledTimes(1);
      api.syncSessionSubscriptions = async (platform) => ({
        platform,
        authenticated: false,
        loginStageOpened: false,
        imported: 0,
        updated: 0,
        skipped: 0,
        warnings: [],
        ambiguous: [],
      });
      await click('sync-bilibili');
      expect(id('sync-bilibili').textContent).toBe('Retry sync');
      expect(id('sync-bilibili').parentElement!.querySelectorAll('button')).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it('P1-07 / P1-10 regenerates result language and scopes batch extraction to PDF links', async () => {
    const { db, click, id, key, first, win, api } = await phaseTwo();
    try {
      await click('releases');
      expect(id('result').textContent).toContain(dictionaries['zh-CN'].releases);
      await act(async () => {
        dispatchDomKeyDown(win, { key: 'l', altKey: true });
      });
      await click(
        Array.from(id('result').querySelectorAll('button')).find(
          (b) => b.textContent === 'Regenerate in English'
        )!
      );
      expect(id('result').textContent).toContain(dictionaries['en-US'].releases);
      await key('Escape');
      const pdf = db.upsertItem({
        ...first.item,
        sourceId: null,
        platform: 'rss',
        canonicalExternalId: 'download',
        medium: 'paper',
        partition: 'paper',
        pdfUrl: 'https://example.org/p.pdf',
      });
      api.extractPaperBatch = vi.fn(async () => [{ itemId: pdf.id, pagesCount: 2 }]);
      await click('nav-paper');
      expect(id('extract-batch').textContent).toContain('1');
      await click('extract-batch');
      expect(api.extractPaperBatch).toHaveBeenCalledWith({ itemIds: [pdf.id] });
    } finally {
      db.close();
    }
  });

  it('P2-09 / P2-10 / P2-12 resets confirmations, stacks Settings → palette → Add and switches import formats', async () => {
    const { db, click, el, key, id, win, document, change } = await phaseTwo();
    try {
      const settings = () => click(el('#rail-open-settings-btn'));
      await settings();
      await click('settings-assistant');
      await click(
        Array.from(id('settings').querySelectorAll('button')).find(
          (b) => b.textContent === dictionaries['zh-CN'].purge
        )!
      );
      expect(id('settings').textContent).toContain('确认清除助手历史');
      await key('Escape');
      await settings();
      await click('settings-assistant');
      expect(id('settings').textContent).not.toContain('确认清除助手历史');
      await act(async () => {
        dispatchDomKeyDown(win, { key: 'k', ctrlKey: true });
      });
      await click('cmd-add');
      expect(id('settings').getAttribute('aria-hidden')).toBe('true');
      expect(id('wizard').getAttribute('aria-hidden')).toBeNull();
      expect(id('wizard').contains(document.activeElement)).toBe(true);
      await change(el('#add-src-url'), 'example.org');
      await act(async () => {
        dispatchDomKeyDown(win, { key: 'l', altKey: true });
      });
      expect((el('#add-src-url') as HTMLInputElement).value).toBe('example.org');
      await click('wizard-bulkTab');
      await change(el('#import-format-select'), 'youtube_csv');
      await click('wizard-loginTab');
      await click(
        Array.from(id('wizard').querySelectorAll('button')).find((b) => b.textContent === 'OPML')!
      );
      expect((el('#import-format-select') as HTMLSelectElement).value).toBe('opml');
      await click(el('.wizard .tree-pane > button:last-child'));
      expect(id('settings-extensions').getAttribute('aria-selected')).toBe('true');
      expect(id('settings').getAttribute('aria-hidden')).toBeNull();
      expect(document.activeElement).toBe(id('settings-extensions'));
      await key('Escape');
      expect(id('wizard-bulkTab').getAttribute('aria-selected')).toBe('true');
      expect(id('wizard').contains(document.activeElement)).toBe(true);
    } finally {
      db.close();
    }
  });

  it('P2-11 preserves a failed question and clears only after successful retry', async () => {
    const { db, api, click, el, change } = await phaseTwo();
    try {
      const ask = vi.spyOn(api, 'askCopilot').mockRejectedValueOnce(Error('offline'));
      await click('assistant-toggle');
      const input = el('#copilot-prompt-textarea') as HTMLTextAreaElement;
      await change(input, 'How is it measured?');
      const submit = () =>
        act(async () => {
          el('.copilot-pane form').dispatchEvent(
            new Event('submit', { bubbles: true, cancelable: true })
          );
        });
      await submit();
      expect(input.value).toBe('How is it measured?');
      expect(el('.copilot-pane form button').textContent).toBe('重试');
      const createdAt = new Date().toISOString();
      ask.mockResolvedValueOnce({
        provenance: 'local_extractive',
        thread: [
          { role: 'user', id: 'q', content: input.value, createdAt },
          { role: 'assistant', id: 'a', content: '本地回答', locale: 'zh-CN', createdAt },
        ],
      });
      await submit();
      expect(ask).toHaveBeenCalledTimes(2);
      expect(input.value).toBe('');
      await click('language');
      await click('regenerate-a');
      expect(ask).toHaveBeenLastCalledWith(
        expect.objectContaining({
          locale: 'en-US',
          question: 'How is it measured?',
        })
      );
    } finally {
      db.close();
    }
  });

  it('switches locale live, keeps English chrome clean, and uses SQLite groups, filters, pagination and density', async () => {
    const { document, db, click, el, id, change, add, first } = await phaseTwo();
    try {
      expect(el('h1').textContent).toBe('今天');
      expect(id('highlights')).toBeTruthy();
      expect(el('.stream-card-excerpt').textContent).toContain('看点：');
      await click('nav-all');
      for (const [k, v] of Object.entries({
        today: '今天',
        yesterday: '昨天',
        this_week: '本周',
        earlier: '更早',
      }))
        expect(id('group-' + k).textContent).toContain(v);
      await click(el('.group-head button'));
      expect(id('group-today').querySelector('.stream-card')).toBeNull();
      await click(el('.group-head button'));
      await click('mark-group');
      expect(db.getItemById(first.item.id)?.isRead).toBe(true);
      await click('filter-unread');
      expect(document.querySelectorAll('.stream-card')).toHaveLength(3);
      await click('filter-any');
      await change(id('density'), 'compact');
      expect(document.querySelector('.stream-card-excerpt')).toBeNull();
      expect(el('.compact .stream-card-meta span').textContent).toBeTruthy();
      await change(id('density'), 'comfortable');
      for (let i = 7; i < 68; i++) add('Alpha', -3, i);
      await change(id('group'), 'timeline');
      expect(document.querySelector('.group-head')).toBeNull();
      expect(document.querySelectorAll('.stream-card')).toHaveLength(60);
      await click('more');
      expect(document.querySelectorAll('.stream-card')).toHaveLength(67);
      await change(id('group'), 'source');
      expect(id('subscribers').textContent).toContain('Beta');
      await click(
        Array.from(id('subscribers').querySelectorAll('button')).find(
          (b) => b.textContent === 'Beta'
        )!
      );
      expect(document.querySelectorAll('.stream-card')).toHaveLength(1);
      await change(id('group'), 'date');
      await click('item-' + first.item.id);
      await change(el('.source-setting input'), true);
      expect(db.listSources().find((s) => s.id === first.source.id)?.muteFromAll).toBe(true);
      expect(document.querySelectorAll('.stream-card')).toHaveLength(3);
      await click('language');
      expect(document.documentElement.lang).toBe('en-US');
      expect(document.title).toContain('All');
      expect(db.getWorkbenchSettings().locale).toBe('en-US');
      for (const target of [
        'nav-today',
        'hub-research',
        'nav-paper',
        'venue-OSDI',
        '#rail-open-sources-btn',
        'wizard-loginTab',
        'wizard-bulkTab',
      ]) {
        await click(target);
        expect(document.body.textContent, target).not.toMatch(/\p{Script=Han}/u);
      }
    } finally {
      db.close();
    }
  });

  it('keeps cached discovery results when leaving an empty view and supports interest or open discovery', async () => {
    const { db, api, mock, click, el, change, first } = await phaseTwo();
    try {
      mock.itemsByPartition.discovery = [{ ...first.item, partition: 'discovery' }];
      const refresh = vi.spyOn(api, 'refreshDiscovery');
      await click('nav-starred');
      await click('nav-discovery');
      expect(refresh).not.toHaveBeenCalled();
      expect(el('.stream-card-title').textContent).toContain(first.item.title);
      await change(el('.tuner-panel select'), 'research');
      await change(el('.tuner-slider'), '79');
      await click(el('.tuner-panel button.primary'));
      expect(refresh.mock.calls[0][0].settings).toMatchObject({
        mode: 'topic_guided',
        topics: ['系统与 AI 科研'],
        depthSlider: 79,
      });
      await change(el('.tuner-panel select'), '');
      await click(el('.tuner-panel button.primary'));
      expect(refresh.mock.calls[1][0].settings).toMatchObject({
        mode: 'zero_topic_serendipity',
        topics: [],
      });
    } finally {
      db.close();
    }
  });

  it('updates filtered counts without discarding the open reader', async () => {
    const { document, db, click, el, first } = await phaseTwo();
    try {
      await click('filter-unread');
      await click('item-' + first.item.id);
      expect(document.querySelectorAll('.stream-card')).toHaveLength(2);
      expect(el('.monograph-title').textContent).toBe(first.item.title);
      await click('star-item');
      await click('nav-starred');
      expect(document.querySelectorAll('.stream-card')).toHaveLength(1);
      await click('star-item');
      expect(document.querySelectorAll('.stream-card')).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('grounds assistant answers in the chosen interest or selection and opens cited items', async () => {
    const { db, api, click, el, id, first, second, change } = await phaseTwo();
    try {
      const contexts: unknown[] = [];
      api.askCopilot = async (input) => {
        contexts.push(input);
        return {
          provenance: 'local_extractive',
          thread: [
            {
              id: 'answer',
              role: 'assistant',
              createdAt: new Date().toISOString(),
              content: 'Compare [1] with [2]',
              citations: [first, second].map(({ item }) => ({
                title: item.title,
                itemId: item.id,
                url: item.url,
              })),
            },
          ],
        };
      };
      await change(id('select-' + first.item.id), true);
      await change(id('select-' + second.item.id), true);
      await click('assistant-toggle');
      await click('context-selection');
      await click(el('.quick-prompt-grid button'));
      expect(contexts[0]).toMatchObject({
        contextKind: 'selection',
        itemIds: [first.item.id, second.item.id],
      });
      await click(el('.chat-bubble [data-testid=cite-2]'));
      expect(el('.monograph-title').textContent).toBe(second.item.title);
      await click('hub-research');
      await click('context-hub');
      await click(el('.quick-prompt-grid button'));
      expect(contexts[1]).toMatchObject({ contextKind: 'hub', contextId: 'research' });
      expect(el('.assistant-body [data-testid=weekly]')).toBeTruthy();
    } finally {
      db.close();
    }
  });

  it('searches beyond Today and opens a PDF document from Video', async () => {
    const { win, db, first, click, el, id, change } = await phaseTwo();
    try {
      const document = db.upsertItem({
        sourceId: first.source.id,
        canonicalExternalId: 'pdf',
        platform: 'rss',
        title: 'Constellation',
        partition: 'newsletter',
        medium: 'document',
        url: 'https://example.org/page',
        pdfUrl: 'https://example.org/preprint.pdf',
        publishedAt: new Date(2026, 9, 12).toISOString(),
      });
      await click('nav-video');
      await act(async () => {
        dispatchDomKeyDown(win, { key: 'k', ctrlKey: true });
      });
      await change(el('#palette-search-field'), 'Constellation');
      await click('search-result-' + document.id);
      expect(el('.monograph-title').textContent).toBe('Constellation');
      expect(id('extract')).toBeTruthy();
      await click('nav-paper');
      expect(id('item-' + document.id)).toBeTruthy();
    } finally {
      db.close();
    }
  });

  it('creates and edits interests, opens cited evidence, compares ranges and exports saved briefings', async () => {
    const { document, db, click, el, id, key, change, first, second, third, exports } =
      await phaseTwo();
    try {
      await click('cite-2');
      expect(el('.monograph-title').textContent).toBe(second.item.title);
      await click('export-highlights');
      await click('export-copy');
      expect(exports[0]).toContain('Shared findings');
      await click('new-hub');
      await change(id('hub-name'), 'Kernel');
      for (const c of document.querySelectorAll<HTMLElement>('.checks input'))
        await change(c, true);
      await click('save-hub');
      expect(el('h1').textContent).toBe('Kernel');
      await click('edit-hub');
      await change(id('hub-name'), 'Systems');
      await click('hub-up');
      await click('save-hub');
      const hub = actions.listHubs.run(db, {}).find((h) => h.title === 'Systems')!;
      expect(hub.sourceIds).toHaveLength(3);
      expect(actions.listHubs.run(db, {})[1].id).toBe(hub.id);
      await change(id('select-' + first.item.id), true);
      await change(id('select-' + third.item.id), true, true);
      expect(id('selection').textContent).toContain('已选 3 项');
      await click('compare');
      expect(id('result').querySelectorAll('tbody tr')).toHaveLength(3);
      await click('export-result');
      await click('export-file');
      expect(exports[1]).toContain('对比分析');
      await key('Escape');
      for (const period of ['daily', 'weekly']) {
        await click(period);
        expect(id('result').textContent).toContain('Systems');
        await key('Escape');
      }
      await click('history');
      expect(el('.modal-card.history').querySelectorAll('.modal-body button:first-child')).toHaveLength(2);
      const remove = el('.history [data-testid^="delete-"]:last-child');
      const other = Array.from(document.querySelectorAll<HTMLElement>('.history [data-testid^="delete-"]'))[1];
      expect(remove).not.toBe(other);
      expect(el('.modal-card.history').textContent).toMatch(/zh-CN · \d{4}-\d{2}-\d{2}/);
      await click(other);
      expect(actions.listBriefings.run(db, { hubId: hub.id })).toHaveLength(2);
      await click(other);
      expect(actions.listBriefings.run(db, { hubId: hub.id })).toHaveLength(1);
      await click(el('.history .modal-body button'));
      await click('export-result');
      await click('export-archive');
      expect(db.getWorkbenchSettings().notesDirectory).toBeTruthy();
      await act(async () => {
        await vi.waitFor(() => expect(exports[2]).toContain('最近 7 天简报'));
      });
      await key('Escape');
      await click('export-item');
      await click('export-copy');
      expect(exports[3]).toContain('https://example.org/');
      await click('edit-hub');
      await click('hub-remove');
      await click('hub-remove');
      expect(actions.listHubs.run(db, {}).some((h) => h.id === hub.id)).toBe(false);
    } finally {
      db.close();
    }
  });

  it('recovers an extracted paper once when the local PDF is gone and respects later navigation', async () => {
    const { db, api, click } = await phaseTwo();
    const wait = pauseRequest();
    try {
      const paper = db.upsertItem({
        sourceId: null, partition: 'paper', platform: 'rss', canonicalExternalId: 'missing-paper',
        url: 'https://example.org/p', title: 'Missing paper', pdfUrl: 'https://example.org/p.pdf',
        publishedAt: new Date().toISOString(),
      });
      const file = 'b'.repeat(64) + '.pdf';
      db.savePaperExtraction(paper.id, '/cache/' + file, [{ page: 1, text: 'Evidence' }]);
      const load = vi.spyOn(api, 'loadEmbeddedStage').mockRejectedValueOnce(Error('Missing PDF'));
      const recover = vi.spyOn(api, 'fetchAndExtractPaperPdf');
      await click('nav-paper');
      await click('item-' + paper.id);
      await click('embed');
      expect(load).toHaveBeenNthCalledWith(1, 'pdf', 'meridian-pdf://local/' + file);
      expect(recover).toHaveBeenCalledExactlyOnceWith(paper.id);
      expect(load).toHaveBeenNthCalledWith(2, 'pdf', 'meridian-pdf://local/' + 'a'.repeat(64) + '.pdf');
      await click('nav-all');
      await click('nav-paper');
      await click('item-' + paper.id);
      load.mockRejectedValueOnce(Error('Missing PDF'));
      recover.mockImplementationOnce(async () => {
        await wait.pending;
        return { item: null, sha256: 'a'.repeat(64), pagesCount: 1,
          meridianPdfUrl: 'meridian-pdf://local/' + 'a'.repeat(64) + '.pdf' };
      });
      await click('embed');
      expect(recover).toHaveBeenCalledTimes(2);
      await click('nav-all');
      await act(async () => wait.resume());
      expect(load).toHaveBeenCalledTimes(3);
    } finally {
      wait.resume();
      db.close();
    }
  });

  it('gates PDF actions, runs domain prompts and applies only enabled themes and custom actions', async () => {
    const { document, db, api, click, el, id, key, change } = await phaseTwo();
    try {
      await click('releases');
      expect(id('result').textContent).toContain('GitHub');
      await key('Escape');
      await click('nav-paper');
      await click('venue-OSDI');
      expect(id('conference')).toBeTruthy();
      expect(document.querySelector('[data-testid=extract]')).toBeNull();
      await click('methods');
      expect(id('result').textContent).toContain('研究方法');
      await key('Escape');
      await click('#rail-open-settings-btn');
      await click('settings-appearance');
      await click('preview-theme-matcha');
      expect(document.documentElement.getAttribute('data-theme')).toBe('matcha');
      await click('settings-extensions');
      await click(el('.pack-import summary'));
      await change(
        id('manifest'),
        JSON.stringify({
          id: 'forest',
          name: 'Forest',
          version: '1.0.0',
          actions: [{ id: 'note', title: 'Note', prompt: 'Compare kernel' }],
          theme: { id: 'leaf', name: 'Leaf', tokens: { '--bg-canvas': '#abc' } },
        })
      );
      await click('preview-pack');
      await click('install-pack');
      expect(id('pack-forest')).toBeTruthy();
      await click('settings-appearance');
      await click('preview-theme-leaf');
      expect(document.documentElement.style.getPropertyValue('--bg-canvas')).toBe('#abc');
      await key('Escape');
      const ask = vi.spyOn(api, 'askCopilot');
      await click('assistant-toggle');
      await click('action-forest:note');
      expect(ask).toHaveBeenCalledWith(expect.objectContaining({ question: 'Compare kernel' }));
      expect(document.querySelector('[data-testid=result]')).toBeNull();
      await click('#rail-open-settings-btn');
      await click('settings-extensions');
      await click(el('[data-testid=pack-forest] button'));
      expect(document.querySelector('[data-testid="action-forest:note"]')).toBeNull();
      expect(db.getWorkbenchSettings().customThemeId).toBeNull();
      await click(el('[data-testid=pack-forest] button:last-child'));
      expect(document.querySelector('[data-testid=pack-forest]')).toBeNull();
    } finally {
      db.close();
    }
  });
  it('waits for native occlusion, remembers drawer decisions and keeps keyboard focus and independent drafts', async () => {
    const { document, db, api, click, el, id, key, change, first, second, win } =
      await phaseTwo();
    try {
      await click('assistant-toggle');
      const textarea = () => el('#copilot-prompt-textarea') as HTMLTextAreaElement;
      await change(textarea(), 'draft 1');
      el('.reader-scroll').scrollTop = 300;
      await key('j');
      expect(document.activeElement).toBe(id('item-' + second.item.id));
      expect(el('.reader-scroll').scrollTop).toBe(0);
      expect(textarea().value).toBe('');
      await change(textarea(), 'draft 2');
      await key('k');
      expect(document.activeElement).toBe(id('item-' + first.item.id));
      expect(textarea().value).toBe('draft 1');
      await click('context-global');
      expect(textarea().value).toBe('');
      await click('context-item');
      expect(textarea().value).toBe('draft 1');
      const resize = async (n: number) =>
        act(async () => {
          Object.assign(win, { innerWidth: n });
          win.dispatchEvent(new Event('resize'));
        });
      await resize(1359);
      expect(id('assistant').getAttribute('role')).toBe('dialog');
      await key('Escape');
      await resize(1360);
      expect(document.querySelector('.copilot-pane')).toBeNull();
      expect(db.getWorkbenchSettings().assistantOpen).toBe(false);
      let unlock!: () => void;
      const previous = api.setStageOcclusion;
      Object.assign(api, {
        setStageOcclusion: (n: number) =>
          n
            ? new Promise((resolve) => {
                unlock = () => resolve(previous!(n));
              })
            : undefined,
      });
      await click('#rail-open-sources-btn');
      expect(document.querySelector('[data-testid="wizard"]')).toBeNull();
      await act(async () => unlock());
      expect(id('wizard')).toBeTruthy();
      await key('Escape');
      api.setStageOcclusion = () => null;
      await click('#rail-open-settings-btn');
      expect(document.querySelector('[data-testid="settings"]')).toBeNull();
      api.setStageOcclusion = previous;
    } finally {
      db.close();
    }
  });

  it.each([
    ['Skip', []],
    ['choose B', ['B']],
    ['Retry A', ['A']],
  ] as const)(
    'P1-05 persists only the confirmed Spotify feed after HTTP 503 → %s',
    async (choice, expected) => {
      const { db, api, click, id, el, document } = await phaseTwo(false, 'meridian.sqlite');
      const options = ['A', 'B'].map((title) => ({
        title,
        author: 'Studio',
        confidence: 0.75,
        artworkUrl: null,
        feedUrl: 'https://example.org/' + title,
        siteUrl: 'https://example.org',
      }));
      const fetch = vi
        .spyOn(network, 'safeFetchText')
        .mockRejectedValueOnce(new Error('HTTP 503'))
        .mockImplementation(async (url) => ({
          finalUrl: url,
          status: 200,
          contentType: 'application/rss+xml',
          text: `<rss><channel><item><title>Episode ${url.at(-1)}</title><guid>1</guid>
          <enclosure url="${url}.mp3" type="audio/mpeg"/></item></channel></rss>`,
        }));
      let ledger = db;
      try {
        api.syncSessionSubscriptions = async (platform) => ({
          platform,
          authenticated: true,
          imported: 0,
          updated: 0,
          skipped: 0,
          warnings: [],
          ambiguous: [
            { candidateId: 'show', spotifyTitle: 'Show', spotifyPublisher: 'Studio', options },
          ],
        });
        api.resolveAmbiguousPodcast = ({ title, feedUrl, siteUrl }) =>
          confirmSpotifyCandidate(db, {
            kind: 'podcast',
            platform: 'podcast',
            canonicalHandle: 'rss:' + feedUrl,
            title,
            feedUrl,
            siteUrl,
          });
        await click('#rail-open-sources-btn');
        await click('wizard-loginTab');
        await click('sync-spotify');
        await click('resolve-podcast');
        expect(id('wizard').textContent).toContain('HTTP 503');
        expect(db.listSources(true).filter((s) => s.kind === 'podcast')).toEqual([]);
        if (choice === 'Skip') await click('skip-podcast');
        else if (choice === 'choose B') await click(el('[data-testid=resolve-podcast] + button'));
        else await click('resolve-podcast');
        expect(document.querySelector('[data-testid=resolve-podcast]')).toBeNull();
        expect(fetch).toHaveBeenCalledTimes(1 + expected.length);

        db.close();
        ledger = new MeridianDatabase(db.dataDir);
        const feeds = ledger.listSources().filter((s) => s.kind === 'podcast');
        expect(feeds.map((s) => s.title)).toEqual(expected);
        for (const feed of feeds) {
          expect(feed.enabled && feed.lastSyncedAt).toBeTruthy();
          expect((await syncSingleSource(ledger, feed)).error).toBeNull();
        }
        const episodes = ledger.listItems({ partition: 'podcast' });
        expect(episodes.map((item) => item.title)).toEqual(
          expected.map((name) => 'Episode ' + name)
        );
        expect(episodes.map((item) => item.sourceId)).toEqual(feeds.map((s) => s.id));
      } finally {
        fetch.mockRestore();
        ledger.close();
      }
    }
  );

  it('guides all three login flows, shows sync counts and confirms uncertain Spotify feeds', async () => {
    const { db, api, click, id, key, document, first } = await phaseTwo();
    try {
      const logins: string[] = [];
      api.getSessionStatus = async (platform) => ({
        platform,
        verification: 'unknown',
        cookieHint: true,
      });
      api.openProviderLogin = async (platform) => {
        logins.push(platform);
        return {
          committed: true,
          activeTabId: null, tabs: [],
          activeTarget: 'media',
          visible: true,
          currentUrl: null,
          embeddedFocused: false,
          isLoading: false,
          lastBlockedUrl: null,
        };
      };
      api.syncSessionSubscriptions = async (platform) => ({
        platform,
        authenticated: true,
        imported: 3,
        updated: 2,
        skipped: 1,
        warnings: [],
        ambiguous:
          platform === 'spotify'
            ? [
                {
                  candidateId: 'test',
                  spotifyTitle: 'Show',
                  spotifyPublisher: 'Station',
                  options: [
                    {
                      title: 'Podcast',
                      author: 'Station',
                      feedUrl: 'https://example.org/feed',
                      siteUrl: 'https://example.org',
                      artworkUrl: null,
                      confidence: 0.75,
                    },
                  ],
                },
              ]
            : [],
      });
      await click('#rail-open-sources-btn');
      await click('wizard-loginTab');
      expect(id('wizard').textContent).toContain('检测到登录记录');
      expect(id('login-bilibili').classList.contains('secondary')).toBe(true);
      expect(id('sync-bilibili').classList.contains('primary')).toBe(true);
      for (const p of ['bilibili', 'youtube', 'spotify']) {
        await click('login-' + p);
        expect(document.getElementById('stage-embed-slot')).toBeTruthy();
        await click('sync-login');
        expect(id('wizard').textContent).toContain('已导入 3 个 · 更新 2 · 跳过 1');
      }
      expect(logins).toEqual(['bilibili', 'youtube', 'spotify']);
      expect(id('wizard').textContent).toContain('确认播客订阅源');
      const feeds: string[] = [];
      api.resolveAmbiguousPodcast = async ({ feedUrl }) => {
        feeds.push(feedUrl);
        return { source: first.source, unreadCounts: db.getUnreadCounts(), syncRes: { sourceId: first.source.id, count: 1, error: null } };
      };
      const saved = api.resolveAmbiguousPodcast;
      api.resolveAmbiguousPodcast = async (payload) => ({
        ...await saved(payload), syncRes: {sourceId:first.source.id,count:0,error:'HTTP 503'},
      });
      await click('resolve-podcast');
      expect(id('wizard').textContent).toContain('HTTP 503');
      expect(id('resolve-podcast').textContent).toContain('重试');
      api.resolveAmbiguousPodcast = saved;
      feeds.length = 0;
      await click('resolve-podcast');
      expect(feeds).toEqual(['https://example.org/feed']);
      expect(id('wizard').textContent).not.toContain('确认播客订阅源');
      await key('Escape');
      await click('#rail-open-sources-btn');
      expect(id('wizard-urlTab').getAttribute('aria-selected')).toBe('true');
      await key('Escape');
    } finally {
      db.close();
    }
  });

  it('detects GitHub, Bilibili and YouTube inputs, preserves errors and submits only selected OPML feeds', async () => {
    const { document, db, api, click, el, id, change } = await phaseTwo();
    const { connectors, previewSource } = await import('../src/core/pipelines/registry.js');
    const github = vi.spyOn(connectors, 'github').mockImplementation(async (source) => [
      {
        sourceId: source.id,
        canonicalExternalId: 'github:owner/project/release',
        title: 'Example release',
        platform: 'github',
        partition: 'newsletter',
        url: 'https://github.com/owner/project/releases',
        publishedAt: new Date().toISOString(),
      },
    ]);
    try {
      const { normalizeAddress } = await import('../src/renderer/components/SubscriptionWizard.js');
      expect(
        (await previewSource({ urlOrHandle: normalizeAddress('123456', false) })).platform
      ).toBe('bilibili');
      expect(
        (await previewSource({ urlOrHandle: normalizeAddress('@alice', false) })).platform
      ).toBe('github');
      expect(
        (await previewSource({ urlOrHandle: 'https://space.bilibili.com/123456/video?tid=0' }))
          .canonicalHandle
      ).toBe('uid:123456');
      expect(normalizeAddress('@alice', true)).toBe('https://www.youtube.com/@alice');
      expect(normalizeAddress('example.org/rss', false)).toBe('https://example.org/rss');
      await click('#rail-open-sources-btn');
      const address = el('#add-src-url') as HTMLInputElement;
      const submit = () =>
        act(async () => {
          el('.sources-add-form').dispatchEvent(
            new Event('submit', { bubbles: true, cancelable: true })
          );
        });
      await change(address, 'bad');
      await submit();
      expect(address.value).toBe('bad');
      expect(el('[role=alert]')).toBeTruthy();
      await change(address, 'owner/project');
      await submit();
      expect(id('wizard').textContent).toContain('Example release');
      const subscribe = api.subscribeSource;
      api.subscribeSource = async () => {
        throw Error('offline');
      };
      await submit();
      expect(el('[role=alert]').textContent).toBe(dictionaries['zh-CN'].offline);
      expect(address.value).toBe('owner/project');
      api.subscribeSource = subscribe;
      await change(el('#add-src-kind'), 'document');
      await change(el('.checks input'), true);
      await change(el('.sources-add-form .inset-card > label input[type=checkbox]'), true);
      await submit();
      const source = db.listSources().find((s) => s.canonicalHandle === 'github:owner/project:releases')!;
      expect(source).toMatchObject({ muteFromAll: true, config: { medium: 'document' } });
      const hub = queryStream(db, { scope: { kind: 'hub', hubId: 'research' } });
      expect(hub.groups[0].items[0]).toMatchObject({ title: 'Example release', medium: 'document' });
      expect(queryStream(db, { scope: { kind: 'all' } }).total).toBe(6);
      await expect(actions.subscribeSource.run(db, {
        urlOrHandle: 'owner/missing',
        hubIds: ['missing-hub'],
      })).rejects.toThrow();
      expect(db.listSources().some((s) => s.canonicalHandle.includes('owner/missing'))).toBe(false);
      let selected = '';
      api.importOpmlOrCsv = async (_, content) => {
        selected = content;
        return {
          totalParsed: 1,
          imported: 1,
          skipped: 0,
          updated: 0,
          unreadCounts: db.getUnreadCounts(),
        };
      };
      await click('wizard-bulkTab');
      await change(
        el('#opml-csv-textarea'),
        '<opml version="2.0"><body><outline text="A" xmlUrl="https://example.org/alpha"/><outline text="B" xmlUrl="https://example.org/bravo"/></body></opml>'
      );
      await click(el('#sources-batch-import-btn'));
      expect(document.querySelectorAll('.checks input')).toHaveLength(2);
      await change(el('.checks input'), false);
      await click(el('#sources-batch-import-btn'));
      expect(selected).not.toContain('/alpha');
      expect(selected).toContain('/bravo');
    } finally {
      github.mockRestore();
      db.close();
    }
  });
  it('mounts at 1280px compact viewport without blocking drawer (P2-01), supports empty-stream sign-in stage (P1-06), toggles native mode with b while unfocused (P1-23), and closes native stage on partition switch (P1-05)', async () => {
    const { win, document } = setupLinkedomGlobals(1280);
    const harness = createMockWorkbenchApi();
    const videoItem = makeSampleFeedItem({
      id: 'vid_1',
      partition: 'video',
      title: 'Kernel Scheduling Deep Dive',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    });
    const newsletterItem = makeSampleFeedItem({
      id: 'news_1',
      partition: 'newsletter',
      platform: 'rss',
      title: 'Systems Design Monograph',
      url: 'https://simonwillison.net/2026/Dec/13/harnesses/',
    });
    harness.itemsByPartition.all = [videoItem, newsletterItem];
    harness.itemsByPartition.video = [videoItem];
    harness.itemsByPartition.newsletter = [newsletterItem];
    harness.itemsByPartition.podcast = []; // Empty podcast stream!
    win.meridian = harness.api;

    const { App } = await import('../src/renderer/App.js');
    const rootEl = document.getElementById('root')!;
    mountedRoot = createRoot(rootEl);

    await act(async () => {
      mountedRoot!.render(<App />);
    });

    // 1. At 1280px compact startup, Copilot drawer MUST start closed (`occlusionCount === 0`) so `j` steps immediately!
    expect(document.querySelector('.copilot-drawer-backdrop')).toBeNull();
    expect(document.querySelector('.monograph-title')?.textContent).toBe(
      'Kernel Scheduling Deep Dive'
    );

    await act(async () => {
      dispatchDomKeyDown(win, { key: 'j' });
    });
    expect(document.querySelector('.monograph-title')?.textContent).toBe(
      'Systems Design Monograph'
    );

    // Step back to video with `k`, press `b` to enter native mode, and press `b` AGAIN to exit (`P1-23`)
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'k' });
    });
    expect(document.querySelector('.monograph-title')?.textContent).toBe(
      'Kernel Scheduling Deep Dive'
    );

    const geomIdxBeforeEmbed = harness.geometryCalls.length;
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'b' });
    });
    expect(document.getElementById('stage-embed-slot')).not.toBeNull();
    // Entering embed mode MUST NOT emit a spurious `stageMode: 'reader'` geometry push that would cancel `loadEmbeddedStage` (`P1-04` Race B)
    const embedTransitionCalls = harness.geometryCalls.slice(geomIdxBeforeEmbed);
    expect(embedTransitionCalls.length).toBeGreaterThan(0);
    expect(embedTransitionCalls.every((c) => c.stageMode === 'embed')).toBe(true);

    // Since `embeddedFocused` is false (focus is still in Workbench), pressing `b` again toggles back to Reader!
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'b' });
    });
    expect(document.getElementById('stage-embed-slot')).toBeNull();

    // Re-open native video, then switch to Newsletters (`4`) -> native slot unmounts & closes (`P1-05`)
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'b' });
    });
    expect(document.getElementById('stage-embed-slot')).not.toBeNull();

    await act(async () => {
      dispatchDomKeyDown(win, { key: '4' });
    });
    expect(document.getElementById('stage-embed-slot')).toBeNull();
    expect(harness.geometryCalls[harness.geometryCalls.length - 1]?.stageMode).toBe('reader');

    // 2. Switch to empty Podcasts stream (`3`), trigger unauthenticated Bilibili sync -> `#stage-embed-slot` MUST mount (`P1-06`)
    await act(async () => {
      dispatchDomKeyDown(win, { key: '3' });
    });
    const openImportBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('添加订阅与账号')
    );
    expect(openImportBtn).toBeDefined();
    await act(async () => {
      openImportBtn!.click();
    });

    await act(async()=>document.querySelector<HTMLButtonElement>('[data-testid="wizard-loginTab"]')!.click());
    const syncBiliBtn = document.querySelector<HTMLButtonElement>('[data-testid="sync-bilibili"]')!;
    expect(syncBiliBtn).toBeDefined();
    await act(async () => {
      syncBiliBtn!.click();
    });

    // Even with zero podcast items, the authentication stage mounts `#stage-embed-slot`!
    expect(document.getElementById('stage-embed-slot')).not.toBeNull();
    expect(document.body.textContent).toContain('已完成登录，读取关注');
  });

  it('prevents stale Discovery & Copilot responses from overwriting switched selections (P1-18), enforces nested overlay Escape/IME order & Command Palette focus sync (P1-24..P1-26)', async () => {
    const { win, document } = setupLinkedomGlobals(1440);
    const harness = createMockWorkbenchApi();
    const videoItem = makeSampleFeedItem({
      id: 'vid_ctx',
      partition: 'video',
      title: 'Video Context Item',
    });
    const letterItem = makeSampleFeedItem({
      id: 'let_ctx',
      partition: 'newsletter',
      title: 'Newsletter Context Item',
    });
    harness.itemsByPartition.all = [videoItem, letterItem];
    harness.itemsByPartition.video = [videoItem];
    harness.itemsByPartition.newsletter = [letterItem];

    let resolveDelayedDiscovery!: (val: {
      items: FeedItem[];
      settings: DiscoverySettings;
      unreadCounts: Record<PartitionId, number>;
    }) => void;
    harness.api.refreshDiscovery = () =>
      new Promise((resolve) => {
        resolveDelayedDiscovery = resolve;
      });

    let resolveDelayedCopilot!: (val: {
      thread: CopilotMessage[];
      provenance: 'local_extractive';
    }) => void;
    harness.api.askCopilot = () =>
      new Promise((resolve) => {
        resolveDelayedCopilot = resolve;
      });

    win.meridian = harness.api;
    const { App } = await import('../src/renderer/App.js');
    mountedRoot = createRoot(document.getElementById('root')!);

    await act(async () => {
      mountedRoot!.render(<App />);
    });

    // 1. Ask Copilot while Video is selected, switch to Newsletter, then resolve Video's delayed answer (`P1-18`)
    const quickPromptBtn = document.querySelector<HTMLButtonElement>(
      '.quick-prompt-grid .filter-pill'
    )!;
    await act(async () => {
      quickPromptBtn.click();
    });
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'j' });
    });
    expect(document.querySelector('.monograph-title')?.textContent).toBe('Newsletter Context Item');

    await act(async () => {
      resolveDelayedCopilot({
        thread: [
          {
            id: 'a_stale',
            role: 'assistant',
            content: 'STALE VIDEO ANSWER SHOULD NOT APPEAR ON NEWSLETTER',
            provenance: 'local_extractive',
            createdAt: new Date().toISOString(),
          },
        ],
        provenance: 'local_extractive',
      });
    });
    expect(document.body.textContent).not.toContain(
      'STALE VIDEO ANSWER SHOULD NOT APPEAR ON NEWSLETTER'
    );

    // 2. Start Discovery auto-refresh (`6`), switch to Videos (`2`), then resolve Discovery (`P1-18`)
    await act(async () => {
      dispatchDomKeyDown(win, { key: '6' });
    });
    await act(async () => {
      dispatchDomKeyDown(win, { key: '2' });
    });
    await act(async () => {
      resolveDelayedDiscovery({
        items: [
          makeSampleFeedItem({
            id: 'disc_99',
            partition: 'discovery',
            title: 'STALE DISCOVERY ITEM',
          }),
        ],
        settings: {
          mode: 'topic_guided',
          topics: ['eBPF'],
          depthSlider: 45,
          recencySlider: 30,
          noveltySlider: 25,
          runDshFilter: false,
        },
        unreadCounts: {
          all: 1,
          video: 1,
          podcast: 0,
          newsletter: 0,
          paper: 0,
          discovery: 1,
        },
      });
    });
    expect(document.body.textContent).toContain('Video Context Item');
    expect(document.body.textContent).not.toContain('STALE DISCOVERY ITEM');

    // 3. Nested overlays: open Settings, open Command Palette on top (`Ctrl+K`), test composing Escape (`keyCode: 229`) vs real Escape (`P1-24`, `P1-25`)
    const settingsBtn = document.querySelector<HTMLButtonElement>('#rail-open-settings-btn')!;
    await act(async () => {
      settingsBtn.click();
    });
    expect(document.querySelector('[data-testid="settings"]')).not.toBeNull();

    await act(async () => {
      dispatchDomKeyDown(win, { key: 'k', ctrlKey: true });
    });
    const paletteDialog = document.querySelector('[aria-label="全局命令面板"]');
    expect(paletteDialog).not.toBeNull();

    // Composing Escape (`keyCode: 229`) MUST NOT close Command Palette!
    await act(async () => {
      dispatchDomKeyDown(paletteDialog!, { key: 'Escape', isComposing: true, keyCode: 229 });
      dispatchDomKeyDown(win, { key: 'Escape', isComposing: true, keyCode: 229 });
    });
    expect(document.querySelector('[aria-label="全局命令面板"]')).not.toBeNull();

    // Focusing a specific Command Palette button (`nav-podcast`) synchronizes active selection (`P1-26`)
    const podcastCmdBtn = Array.from(
      paletteDialog!.querySelectorAll<HTMLButtonElement>('.palette-item')
    ).find((b) => (b.textContent ?? '').includes('音频'))!;
    await act(async () => {
      podcastCmdBtn.focus();
      podcastCmdBtn.dispatchEvent(new Event('focusin', { bubbles: true }));
    });
    expect(podcastCmdBtn.className).toContain('active');

    // Real Escape closes ONLY the topmost Command Palette while leaving underlying Settings open!
    await act(async () => {
      dispatchDomKeyDown(paletteDialog!, { key: 'Escape' });
    });
    expect(document.querySelector('[aria-label="全局命令面板"]')).toBeNull();
    expect(document.querySelector('[data-testid="settings"]')).not.toBeNull();
  });

  it('verifies provenance grounding after PDF extraction (P0-03, P1-20, P1-22), arXiv venue filters (P1-21), and worker Copilot purge cancellation (P1-19)', async () => {
    const tmpDir = makeTempDir('meridian-stage4-int-');
    cleanupDirs.push(tmpDir);

    // Real SQLite verification of P0-03, P1-20, and P1-21
    const db = new MeridianDatabase(tmpDir, 'meridian-int.sqlite');
    const osdiPaper = db.upsertItem({
      sourceId: null,
      platform: 'usenix',
      canonicalExternalId: 'osdi26:1',
      partition: 'paper',
      venue: 'OSDI',
      title: 'OSDI Paper With Abstract Digest First',
      url: 'https://www.usenix.org/conference/osdi26/presentation/test',
      pdfUrl: 'https://www.usenix.org/system/files/osdi26-test.pdf',
      publishedAt: '2026-07-10T00:00:00.000Z',
      summaryText: 'Abstract only initially',
    });
    db.upsertItem({
      sourceId: null,
      platform: 'arxiv',
      canonicalExternalId: 'arxiv:2601.00001',
      partition: 'paper',
      venue: 'arXiv Systems',
      title: 'arXiv Systems eBPF Paper',
      url: 'https://arxiv.org/abs/2601.00001',
      publishedAt: '2026-07-11T00:00:00.000Z',
    });
    db.upsertItem({
      sourceId: null,
      platform: 'arxiv',
      canonicalExternalId: 'arxiv:2601.00002',
      partition: 'paper',
      venue: 'arXiv AI',
      title: 'arXiv AI Transformer Paper',
      url: 'https://arxiv.org/abs/2601.00002',
      publishedAt: '2026-07-12T00:00:00.000Z',
    });

    // Save an abstract-only digest produced by `deepseek-flash`, then extract a 1-page PDF (`P0-03`, `P1-20`)
    db.saveItemDigest(
      osdiPaper.id,
      'Abstract preview digest mentioning [p. 1] and [p. 999].',
      'dsh_live',
      'deepseek-flash'
    );
    const fakePdfPath = path.join(tmpDir, 'pdfs', `${'f'.repeat(64)}.pdf`);
    const afterPdfItem = db.savePaperExtraction(osdiPaper.id, fakePdfPath, [
      { page: 1, text: 'Full extracted page 1 text.' },
    ])!;
    expect(afterPdfItem.fulltextStatus).toBe('pdf_extracted');
    expect(afterPdfItem.aiModelId).toBe('deepseek-flash');
    expect(afterPdfItem.aiGrounding?.fulltextStatus).toBe('abstract_only');

    // Venue filter query check (`P1-21`)
    expect(db.listItems({ partition: 'paper', venue: 'arXiv Systems' })).toHaveLength(1);
    expect(db.listItems({ partition: 'paper', venue: 'arXiv AI' })).toHaveLength(1);
    db.close();

    // Render with the V4-Pro model selected after a previous Flash digest.
    const { win, document } = setupLinkedomGlobals(1440);
    const harness = createMockWorkbenchApi();
    await harness.api.saveWorkbenchSettings({ dshModel: 'deepseek-v4-pro' });
    harness.itemsByPartition.paper = [afterPdfItem];
    harness.itemsByPartition.all = [afterPdfItem];

    win.meridian = harness.api;

    const { App } = await import('../src/renderer/App.js');
    mountedRoot = createRoot(document.getElementById('root')!);
    await act(async () => {
      mountedRoot!.render(<App />);
    });

    // Switch to Papers (`5`):
    await act(async () => {
      dispatchDomKeyDown(win, { key: '5' });
    });
    // 1. Both `arXiv Systems` and `arXiv AI` filter pills exist (`P1-21`)
    expect(document.body.textContent).toContain('arXiv Systems');
    expect(document.body.textContent).toContain('arXiv AI');
    // 2. Historical Flash digest still displays `DeepSeek 生成 · V4.1-Flash` despite active model being V4-Pro (`P1-20`)
    expect(document.body.textContent).toContain('DeepSeek 生成 · V4.1-Flash');
    // 3. Stale abstract digest after PDF extraction is explicitly flagged & has ZERO PDF jump buttons (`P0-03`, `P1-22`)
    expect(document.body.textContent).toContain('生成于全文提取前');
    expect(document.querySelectorAll('.digest-callout .transcript-seek-btn')).toHaveLength(0);

    // Real LedgerWorkerClient verification of `purgeCopilotHistory` cancelling / discarding in-flight Copilot answers (`P1-19`)
    const prevDshBin = process.env.MERIDIAN_DSH_BIN;
    process.env.MERIDIAN_DSH_BIN = '/nonexistent-dsh-for-fast-local-fallback';
    const workerUrl = url.pathToFileURL(
      path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '../dist-electron/core/ledger-worker.js')
    );
    const workerClient = new LedgerWorkerClient(workerUrl, path.join(tmpDir, 'worker-ledger'));
    try {
      const askPromise = workerClient.call<{ thread: CopilotMessage[] }>('askCopilot', {
        contextKind: 'global',
        contextId: 'global',
        question: ' Summarize today updates ',
      });
      await workerClient.call('purgeCopilotHistory', {});
      await askPromise;
      const storedAfterPurge = await workerClient.call<CopilotMessage[]>('getCopilotThread', {
        contextKind: 'global',
        contextId: 'global',
      });
      expect(storedAfterPurge).toEqual([]);
    } finally {
      if (prevDshBin === undefined) delete process.env.MERIDIAN_DSH_BIN;
      else process.env.MERIDIAN_DSH_BIN = prevDshBin;
      await workerClient.shutdown();
    }
  });

  it('verifies Round-3 React regressions: isolated renderer bulk import without Buffer, PDF replacement provenance, AST citation anti-forgery, pending Copilot switch, stale filter closure, nested drawer focus, and roving palette arrows (P0-R2-01, P0-03, P1-18, P1-22, P1-24, P1-26, P1-30, P2-03, P2-05)', async () => {
    const { win, document } = setupLinkedomGlobals(1280);
    const harness = createMockWorkbenchApi();

    const paperA = makeSampleFeedItem({
      id: 'paper_osdi_a',
      partition: 'paper',
      title: 'OSDI Paper A — PDF Revision Provenance',
      venue: 'OSDI',
      fulltextStatus: 'pdf_extracted',
      pagesCount: 18,
      localPdfPath: '/tmp/pdf-rev-a.pdf',
      aiDigestMd: 'Grounded finding on [p. 1] and out-of-bounds [p. 99].',
      aiProvenance: 'dsh_live',
      aiModelId: 'deepseek-v4-pro',
      aiGrounding: {
        fulltextStatus: 'pdf_extracted',
        pagesCount: 18,
        nonBlankPagesCount: 18,
        suppliedPagesCount: 14,
        suppliedPageNumbers: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14],
        samplingMode: 'dsh_14p_1700c',
        localPdfPath: '/tmp/pdf-rev-a.pdf',
        generatedAt: '2026-12-13T10:00:00.000Z',
      },
    });

    const paperB = makeSampleFeedItem({
      id: 'paper_nsdi_b',
      partition: 'paper',
      title: 'NSDI Paper B — Pending Copilot Context',
      venue: 'NSDI',
      fulltextStatus: 'abstract_only',
      pagesCount: 0,
      localPdfPath: null,
    });

    const invalidAudioPodcast = makeSampleFeedItem({
      id: 'pod_invalid_audio',
      partition: 'podcast',
      title: 'Reserved Domain Podcast Episode',
      mediaUrl: 'https://audio.invalid/episode.mp3',
      transcriptKind: 'timed',
      transcript: [{ startSec: 12, endSec: 20, text: 'Timed segment with non-public audio' }],
    });

    harness.itemsByPartition.all = [paperA, paperB, invalidAudioPodcast];
    harness.itemsByPartition.paper = [paperA, paperB];
    harness.itemsByPartition.podcast = [invalidAudioPodcast];

    // Track Copilot thread requests so we can suspend Paper B's thread fetch (`P1-18`)
    let releasePaperBThread: ((msgs: CopilotMessage[]) => void) | null = null;
    harness.api.getCopilotThread = async (kind, id) => {
      if (kind === 'item' && id === 'paper_osdi_a') {
        return [
          {
            id: 'cm_a1',
            role: 'assistant',
            content: 'PAPER_A_HISTORICAL_ANSWER',
            provenance: 'dsh_live',
            createdAt: '2026-12-13T10:05:00.000Z',
          },
        ];
      }
      if (kind === 'item' && id === 'paper_nsdi_b') {
        return new Promise<CopilotMessage[]>((resolve) => {
          releasePaperBThread = resolve;
        });
      }
      return [];
    };

    // Track bulk OPML / Takeout CSV submissions (`P0-R2-01`, `P2-05`)
    const importCalls: Array<{ format: string; content: string }> = [];
    harness.api.importOpmlOrCsv = async (format, content) => {
      importCalls.push({ format, content });
      if (content.includes('UNUSABLE_EMPTY_CSV')) {
        return {
          imported: 0,
          updated: 0,
          skipped: 2,
          totalParsed: 0,
          syncedOk: 0,
          syncFailed: 0,
          syncErrors: [],
          unreadCounts: { all: 3, video: 0, podcast: 1, newsletter: 0, paper: 2, discovery: 0 },
        };
      }
      return {
        imported: 1,
        updated: 0,
        skipped: 0,
        totalParsed: 1,
        syncedOk: 1,
        syncFailed: 0,
        syncErrors: [],
        unreadCounts: { all: 4, video: 1, podcast: 1, newsletter: 0, paper: 2, discovery: 0 },
      };
    };

    win.meridian = harness.api;

    const { MarkdownArticle } = await import('../src/renderer/components/MarkdownArticle.js');
    const { App } = await import('../src/renderer/App.js');

    // 1. `P1-22`: Direct `<MarkdownArticle>` test against `&#35;meridian-page-1` entity forgery & custom tag injection
    const articleContainer = document.createElement('div');
    document.body.appendChild(articleContainer);
    const articleRoot = createRoot(articleContainer);
    await act(async () => {
      articleRoot.render(
        <MarkdownArticle
          markdown={
            'Valid [p. 1], out-of-range [p. 999], raw [p. 999](#meridian-page-1), encoded [p. 999](&#35;meridian-page-1), and <meridian-page-ref page="1">[p. 999]</meridian-page-ref>.'
          }
          verifiedPdfPageCount={1}
          onJumpToPdfPage={() => {}}
        />
      );
    });
    const jumpBtns = Array.from(
      articleContainer.querySelectorAll<HTMLButtonElement>('.transcript-seek-btn')
    );
    expect(jumpBtns).toHaveLength(1);
    expect(jumpBtns[0]!.textContent).toBe('[p. 1]');
    await act(async()=>articleRoot.unmount());
    articleContainer.remove();

    // Mount full `<App />` at 1280px compact viewport
    mountedRoot = createRoot(document.getElementById('root')!);
    await act(async () => {
      mountedRoot!.render(<App />);
    });

    // 2. `P1-24` & `P1-26`: Nested overlay focus ownership at 1280px + roving ArrowDown focus on Command Palette buttons
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'j', ctrlKey: true });
    });
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'k', ctrlKey: true });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.activeElement?.id).toBe('palette-search-field');

    // Close underlying Copilot drawer via Ctrl+J while Command Palette stays open -> focus MUST remain in palette!
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'j', ctrlKey: true });
      await Promise.resolve();
    });
    expect(document.activeElement?.id).toBe('palette-search-field');

    // Focus option 0 (`#palette-opt-0`), press ArrowDown -> DOM focus MUST move to `#palette-opt-1` (`P1-26`)
    const opt0 = document.getElementById('palette-opt-0') as HTMLButtonElement;
    expect(opt0).toBeTruthy();
    await act(async () => {
      opt0.focus();
      dispatchDomKeyDown(opt0, { key: 'ArrowDown' });
      await Promise.resolve();
    });
    expect(document.activeElement?.id).toBe('palette-opt-1');

    // Close Command Palette
    await act(async () => {
      const opt1 = document.getElementById('palette-opt-1')!;
      dispatchDomKeyDown(opt1, { key: 'Escape' });
      await Promise.resolve();
    });

    // 3. `P0-03` & `P1-30`: Switch to Papers (`5`), verify `suppliedPagesCount` disclaimer, `aria-pressed`, and PDF replacement provenance
    await act(async () => {
      dispatchDomKeyDown(win, { key: '5' });
    });
    const selectedStreamCard = document.querySelector<HTMLButtonElement>('.stream-card[aria-pressed="true"]');
    expect(selectedStreamCard?.getAttribute('aria-pressed')).toBe('true');
    expect(document.body.textContent).toContain('送检 14/18 个非空页，单页采样上限 1,700 字符');
    expect(document.querySelectorAll('.digest-callout .transcript-seek-btn')).toHaveLength(1);

    // Replace Paper A's extracted PDF with a newer revision (`/tmp/pdf-rev-b.pdf`) while keeping historical `aiGrounding`
    harness.api.fetchAndExtractPaperPdf = async () => {
      const replaced: FeedItem = {
        ...paperA,
        localPdfPath: '/tmp/pdf-rev-b.pdf',
        pagesCount: 20,
      };
      harness.itemsByPartition.all[0] = replaced;
      harness.itemsByPartition.paper[0] = replaced;
      return {
        item: replaced,
        sha256: 'b'.repeat(64),
        pagesCount: 20,
        meridianPdfUrl: `meridian-pdf://local/${'b'.repeat(64)}.pdf`,
      };
    };
    expect(document.querySelector('[data-testid=extract], [data-testid=extract-only], .reading .actions')).toBeNull();
    // Trigger update directly via re-fetching PDF if already extracted
    const res = await harness.api.fetchAndExtractPaperPdf(paperA.id);
    expect(res.item?.localPdfPath).toBe('/tmp/pdf-rev-b.pdf');
    // Reload through the venue filter to pick up the external PDF replacement.
    for (const venue of ['OSDI', 'all']) {
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="venue-' + venue + '"]')!.click();
      });
    }
    expect(document.body.textContent).toContain('生成于旧版 PDF 快照');
    expect(document.body.textContent).not.toContain('生成于全文提取前');
    expect(document.querySelectorAll('.digest-callout .transcript-seek-btn')).toHaveLength(0);

    // 4. `P1-18`: Open Copilot (`Ctrl+J`), verify Paper A's answer is visible, then switch to Paper B while Paper B's thread is suspended
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'j', ctrlKey: true });
    });
    expect(document.body.textContent).toContain('PAPER_A_HISTORICAL_ANSWER');
    const activeTab = document.querySelector('[role="tab"][aria-selected="true"]');
    expect(activeTab).toBeTruthy();

    const paperBCard = Array.from(document.querySelectorAll<HTMLButtonElement>('.stream-card')).find(
      (b) => (b.textContent ?? '').includes('NSDI Paper B')
    )!;
    await act(async () => {
      paperBCard.click();
    });
    // Paper A's historical answer MUST disappear immediately even before `releasePaperBThread` resolves!
    expect(document.body.textContent).not.toContain('PAPER_A_HISTORICAL_ANSWER');
    await act(async () => {
      releasePaperBThread?.([]);
    });
    // Close Copilot drawer
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'j', ctrlKey: true });
    });

    // 5. `P1-18` stale-filter race: start delayed `syncAllSources` with All venues, select `OSDI`, then resolve sync
    let releaseSyncAll!: () => void;
    harness.api.syncAllSources = () =>
      new Promise((resolve) => {
        releaseSyncAll = () =>
          resolve({
            report: { seededSources: 0, syncedSources: 2, totalItems: 3, upsertedItems: 1, errors: [] },
            unreadCounts: { all: 3, video: 0, podcast: 1, newsletter: 0, paper: 2, discovery: 0 },
          });
      });
    const refreshBtn = document.querySelector<HTMLButtonElement>('#rail-sync-all-btn')!;
    await act(async () => {
      refreshBtn.click();
    });
    const osdiFilterBtn = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.filter-pill')
    ).find((b) => b.textContent === 'OSDI')!;
    await act(async () => {
      osdiFilterBtn.click();
    });
    expect(document.querySelectorAll('.stream-card')).toHaveLength(1);
    await act(async () => {
      releaseSyncAll();
      await new Promise((r) => setTimeout(r, 15));
    });
    // Must still respect live `OSDI` venue filter (1 paper, NOT 2)!
    expect(document.querySelectorAll('.stream-card')).toHaveLength(1);

    // 6. `P2-03`: Switch to Podcasts (`3`) -> non-public-HTTPS audio suppresses clickable `.transcript-seek-btn` controls
    await act(async () => {
      dispatchDomKeyDown(win, { key: '3' });
    });
    expect(document.body.textContent).toContain('Timed segment with non-public audio');
    expect(document.querySelectorAll('.transcript-list .transcript-seek-btn')).toHaveLength(0);

    // 8. `P0-R2-01` & `P2-05`: Execute bulk OPML & CSV submissions with `globalThis.Buffer = undefined`!
    const savedBuffer = (globalThis as Record<string, unknown>).Buffer;
    (globalThis as Record<string, unknown>).Buffer = undefined;
    try {
      const openSourcesBtn = document.querySelector<HTMLButtonElement>('#rail-open-sources-btn')!;
      await act(async () => {
        openSourcesBtn.click();
      });
    await act(async()=>document.querySelector<HTMLButtonElement>('[data-testid="wizard-bulkTab"]')!.click());

      const setTextareaValue = async (val: string) => {
        const ta = document.getElementById('opml-csv-textarea') as HTMLTextAreaElement;
        expect(ta).toBeTruthy();
        ta.value = val;
        const propsKey = Object.keys(ta).find((k) => k.startsWith('__reactProps$'));
        const onChange = propsKey
          ? (ta as unknown as Record<string, { onChange?: (e: unknown) => void }>)[propsKey]
              ?.onChange
          : undefined;
        if (onChange) {
          onChange({ target: ta, currentTarget: ta });
        } else {
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        }
      };

      // (a) Empty-admission CSV retains textarea content (`P2-05`)
      await act(async () => {
        await setTextareaValue('UNUSABLE_EMPTY_CSV');
      });
      const submitImportBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => (b.textContent ?? '').includes('执行批量导入')
      )!;
      await act(async () => {
        submitImportBtn.click();
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(importCalls.some((c) => c.content === 'UNUSABLE_EMPTY_CSV')).toBe(true);
      expect((document.getElementById('opml-csv-textarea') as HTMLTextAreaElement).value).toBe(
        'UNUSABLE_EMPTY_CSV'
      );

      // (b) Valid OPML submission succeeds without Node `Buffer` and clears textarea (`P0-R2-01`)
      const validOpml = '<opml version="2.0"><body><outline text="Feed" xmlUrl="https://jvns.ca/atom.xml" /></body></opml>';
      await act(async () => {
        await setTextareaValue(validOpml);
      });
      await act(async () => {
        submitImportBtn.click();
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(importCalls.some((c) => c.content === validOpml)).toBe(true);
      expect((document.getElementById('opml-csv-textarea') as HTMLTextAreaElement).value).toBe('');

      // (c) Oversized > 4.8 MB payload is rejected preflight via browser `TextEncoder` without calling IPC
      const countBeforeOversized = importCalls.length;
      const hugePayload = 'A'.repeat(4_850_000);
      await act(async () => {
        await setTextareaValue(hugePayload);
      });
      await act(async () => {
        submitImportBtn.click();
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(importCalls.length).toBe(countBeforeOversized);
      expect((document.getElementById('opml-csv-textarea') as HTMLTextAreaElement).value.length).toBe(
        4_850_000
      );
    } finally {
      (globalThis as Record<string, unknown>).Buffer = savedBuffer;
    }
  });

  it('verifies Round-4 end-to-end regressions: worker->SQLite->React 20-page blank-page digest provenance, obsolete stage rejection race, invalid Spotify surface preservation, per-diagnostic session retry & clearing, item-scoped DSH progress, nested #setting-dsh-model focus restoration, pointer+keyboard palette sync, and combined PDF failure feedback (P0-03, P1-04, P1-05, P1-17, P1-18, P1-24, P1-26, P2-03)', async () => {
    const { win } = setupLinkedomGlobals(1440);

    // 1. `P0-03`: Real `LedgerWorkerClient` + SQLite + mock `MERIDIAN_DSH_BIN` subprocess on a 20-page PDF with page 19 blank
    const workerDataDir = makeTempDir('meridian-r4-worker-prov-');
    cleanupDirs.push(workerDataDir);
    const mockDshPath = path.join(workerDataDir, 'mock-dsh-bin.mjs');
    const promptLogPath = path.join(workerDataDir, 'prompt-page-count.txt');
    fs.writeFileSync(
      mockDshPath,
      `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  fs.writeSync(1, '0.2.2-rc.5\\n');
  process.exit(0);
}
if (args.includes('--dump-config')) {
  const patchIdx = args.indexOf('--patch');
  const patchFile = patchIdx >= 0 ? args[patchIdx + 1] : '';
  fs.writeSync(1, fs.readFileSync(patchFile, 'utf8'));
  process.exit(0);
}
const promptText = fs.readFileSync(0, 'utf8');
const pageBlocks = (promptText.match(/\\[PAGE \\d+\\]/g) || []);
fs.writeFileSync(${JSON.stringify(promptLogPath)}, JSON.stringify(pageBlocks));
const reply = 'Core result [p. 1], boundary [p. 14], unsupplied [p. 18], and blank [p. 19].';
fs.writeSync(1, JSON.stringify({ type: 'text', text: reply }) + '\\n');
fs.writeSync(1, JSON.stringify({ type: 'final', reason: { kind: 'completed' }, text: reply }) + '\\n');
process.exit(0);
`,
      { mode: 0o755 }
    );

    const seedDb = new MeridianDatabase(workerDataDir);
    const twentyPages = Array.from({ length: 20 }, (_, i) => ({
      page: i + 1,
      text: i + 1 === 19 ? '   \n  ' : `Page ${i + 1} empirical systems analysis and kernel latency measurements.`,
    }));
    const seededPaper = seedDb.upsertItem({
      sourceId: null,
      platform: 'arxiv',
      canonicalExternalId: 'arxiv:2612.99999',
      partition: 'paper',
      venue: 'OSDI',
      title: 'Twenty-Page Systems Paper With Blank Page 19',
      author: 'Systems Lab',
      url: 'https://arxiv.org/abs/2612.99999',
      pdfUrl: 'https://arxiv.org/pdf/2612.99999.pdf',
      publishedAt: '2026-12-13T00:00:00.000Z',
      summaryText: 'Abstract text',
      contentMd: 'Abstract text',
    });
    const fakePdfPath = path.join(workerDataDir, 'pdfs', `${'a'.repeat(64)}.pdf`);
    fs.mkdirSync(path.dirname(fakePdfPath), { recursive: true });
    fs.writeFileSync(fakePdfPath, '%PDF-1.7 test');
    seedDb.savePaperExtraction(seededPaper.id, fakePdfPath, twentyPages);
    seedDb.close();

    const prevDshBin = process.env.MERIDIAN_DSH_BIN;
    const prevAuthHome = process.env.MERIDIAN_DSH_AUTH_HOME;
    // Create fake auth marker so `dsh_live` runs our mock script directly
    const fakeAuthHome = path.join(workerDataDir, 'fake-home');
    fs.mkdirSync(path.join(fakeAuthHome, '.dsh'), { recursive: true });
    fs.writeFileSync(path.join(fakeAuthHome, '.dsh', 'auth.json'), '{"token":"mock"}');
    process.env.MERIDIAN_DSH_BIN = mockDshPath;
    process.env.MERIDIAN_DSH_AUTH_HOME = fakeAuthHome;

    let dshPersistedPaper!: FeedItem;
    let localPersistedPaper!: FeedItem;
    const workerEntry = path.resolve(process.cwd(), 'dist-electron/core/ledger-worker.js');
    const workerClient = new LedgerWorkerClient(workerEntry, workerDataDir);
    try {
      const sumRes = await workerClient.call<{ item: FeedItem; fallbackReason?: string }>(
        'summarizeItem',
        { itemId: seededPaper.id }
      );
      expect(sumRes.fallbackReason).toBeUndefined();
      dshPersistedPaper = sumRes.item;

      const sentBlocks = JSON.parse(fs.readFileSync(promptLogPath, 'utf8')) as string[];
      expect(sentBlocks).toHaveLength(14);
      expect(sentBlocks).not.toContain('[PAGE 18]');
      expect(sentBlocks).not.toContain('[PAGE 19]');

      expect(dshPersistedPaper.aiGrounding?.pagesCount).toBe(20);
      expect(dshPersistedPaper.aiGrounding?.nonBlankPagesCount).toBe(19);
      expect(dshPersistedPaper.aiGrounding?.suppliedPagesCount).toBe(14);
      expect(dshPersistedPaper.aiGrounding?.suppliedPageNumbers).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14,
      ]);
      expect(dshPersistedPaper.aiDigestMd).toContain('[p. 1]');
      expect(dshPersistedPaper.aiDigestMd).not.toContain('[p. 18]');
      expect(dshPersistedPaper.aiDigestMd).not.toContain('[p. 19]');
    } finally {
      await workerClient.shutdown();
    }

    // Verify `local_extractive` fallback through `LedgerWorkerClient` records 3 supplied non-blank pages (NOT 8 or 20!)
    process.env.MERIDIAN_DSH_BIN = path.join(workerDataDir, 'missing-dsh');
    const fallbackWorker = new LedgerWorkerClient(workerEntry, workerDataDir);
    try {
      await fallbackWorker.call('saveWorkbenchSettings', { settings: { aiEngine: 'dsh' } });
      const localRes = await fallbackWorker.call<{ item: FeedItem; fallbackReason?: string }>(
        'summarizeItem',
        { itemId: seededPaper.id }
      );
      expect(localRes.fallbackReason).toBeTruthy();
      localPersistedPaper = localRes.item;
      expect(localPersistedPaper.aiProvenance).toBe('local_extractive');
      expect(localPersistedPaper.aiGrounding?.suppliedPagesCount).toBe(3);
      expect(localPersistedPaper.aiGrounding?.suppliedPageNumbers).toEqual([1, 2, 3]);
      expect(localPersistedPaper.aiGrounding?.samplingMode).toBe('local_extractive_3p');
    } finally {
      await fallbackWorker.shutdown();
      if (prevDshBin === undefined) delete process.env.MERIDIAN_DSH_BIN;
      else process.env.MERIDIAN_DSH_BIN = prevDshBin;
      if (prevAuthHome === undefined) delete process.env.MERIDIAN_DSH_AUTH_HOME;
      else process.env.MERIDIAN_DSH_AUTH_HOME = prevAuthHome;
    }

    // Now render `<App />` with `dshPersistedPaper` (EVEN injecting `[p. 18]` and `[p. 19]` into `aiDigestMd` to test AST citation defense-in-depth!),
    // a legacy unknown-coverage paper, and a blank-PDF paper
    const harness = createMockWorkbenchApi();
    const paperWithCraftedCitations: FeedItem = {
      ...dshPersistedPaper,
      aiDigestMd: 'Verified [p. 1], unsupplied [p. 18], and blank [p. 19].',
    };
    const paperMissingHistoricalCoverage = makeSampleFeedItem({
      id: 'paper_unknown_cov',
      partition: 'paper',
      title: 'Legacy Grounded Paper Without Supplied Page Count',
      venue: 'NSDI',
      fulltextStatus: 'pdf_extracted',
      pagesCount: 20,
      localPdfPath: fakePdfPath,
      aiDigestMd: 'Historical citation [p. 1].',
      aiProvenance: 'dsh_live',
      aiModelId: 'deepseek-v4-pro',
      aiGrounding: {
        fulltextStatus: 'pdf_extracted',
        pagesCount: 20,
        localPdfPath: fakePdfPath,
        generatedAt: '2026-12-10T00:00:00.000Z',
      },
    });
    const paperBlankPdf = makeSampleFeedItem({
      id: 'paper_blank_scan',
      partition: 'paper',
      title: 'Scanned Paper Without Extractable Text',
      venue: 'OSDI',
      fulltextStatus: 'abstract_only',
      pagesCount: 0,
      pdfUrl: 'https://arxiv.org/pdf/2612.88888.pdf',
      localPdfPath: null,
    });
    const videoItemB = makeSampleFeedItem({
      id: 'video_item_b',
      partition: 'video',
      platform: 'youtube',
      title: 'Kernel Scheduling Deep Dive Video',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    });

    harness.itemsByPartition.all = [
      paperWithCraftedCitations,
      paperMissingHistoricalCoverage,
      paperBlankPdf,
      videoItemB,
    ];
    harness.itemsByPartition.paper = [
      paperWithCraftedCitations,
      paperMissingHistoricalCoverage,
      paperBlankPdf,
    ];
    harness.itemsByPartition.video = [videoItemB];

    let dshProgressListener: ((p: DshUiProgressPayload) => void) | null = null;
    harness.api.onDshProgress = (cb) => {
      dshProgressListener = cb;
      return () => {
        dshProgressListener = null;
      };
    };

    const { App } = await import('../src/renderer/App.js');
    (win as unknown as { meridian: MeridianBridgeApi }).meridian = harness.api;
    const root = createRoot(document.getElementById('root')!);
    mountedRoot = root;

    await act(async () => {
      root.render(<App />);
      await new Promise((r) => setTimeout(r, 25));
    });

    // Verify 20-page paper with 1 blank page shows `14/19` and ONLY `[p. 1]` is clickable (`[p. 18]` & `[p. 19]` are plain text!)
    expect(document.body.textContent).toContain(
      '有效文本页 19 页，送检 14/19 个非空页，单页采样上限 1,700 字符'
    );
    const jumpBtns = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.digest-callout .transcript-seek-btn')
    );
    expect(jumpBtns).toHaveLength(1);
    expect(jumpBtns[0]!.textContent).toBe('[p. 1]');

    // Select `paperMissingHistoricalCoverage`: NEVER substitutes `20/20`, freezes citation buttons (`0` clickable)
    const legacyCard = Array.from(document.querySelectorAll<HTMLButtonElement>('.stream-card')).find(
      (b) => (b.textContent ?? '').includes('Legacy Grounded Paper')
    )!;
    await act(async () => {
      legacyCard.click();
    });
    expect(document.body.textContent).toContain('历史摘要未记录实际送检页覆盖范围，页码跳转已冻结');
    expect(document.body.textContent).not.toContain('20/20');
    expect(document.querySelectorAll('.digest-callout .transcript-seek-btn')).toHaveLength(0);

    // 2. `P2-03`: Combined PDF extract (blank 0-page scan) + rejected `summarizeItem` preserves failure toast
    harness.api.fetchAndExtractPaperPdf = async () => ({
      item: { ...paperBlankPdf, localPdfPath: fakePdfPath, fulltextStatus: 'abstract_only', pagesCount: 0 },
      sha256: 'a'.repeat(64),
      pagesCount: 0,
      meridianPdfUrl: `meridian-pdf://local/${'a'.repeat(64)}.pdf`,
    });
    harness.api.summarizeItem = async () => {
      throw new Error('DSH 沙箱连接中断');
    };
    const blankCard = Array.from(document.querySelectorAll<HTMLButtonElement>('.stream-card')).find(
      (b) => (b.textContent ?? '').includes('Scanned Paper Without Extractable Text')
    )!;
    await act(async () => {
      blankCard.click();
    });
    const combinedBtn = document.querySelector<HTMLButtonElement>('[data-testid="extract"]')!;
    await act(async () => {
      combinedBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(document.querySelector('.toast-banner')?.textContent).toContain('摘要生成失败');
    expect(document.querySelector('.toast-banner')?.textContent).not.toContain(
      '已基于公开摘要元数据生成提炼'
    );

    // 3. `P1-18`: In-flight DSH progress on Item A MUST NOT leak into Item B's reader when switching items
    let releaseItemADigest!: () => void;
    harness.api.summarizeItem = () =>
      new Promise((resolve) => {
        releaseItemADigest = () => resolve({ item: paperBlankPdf });
      });
    const runDigestBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => (b.textContent ?? '').includes('生成摘要')
    )!;
    await act(async () => {
      runDigestBtn.click();
    });
    await act(async () => {
      dshProgressListener?.({
        phase: 'text',
        snippet: 'SECRET_INFLIGHT_MARKER_FOR_BLANK_PAPER',
        scope: 'digest',
        targetId: paperBlankPdf.id,
      });
    });
    expect(document.body.textContent).toContain('SECRET_INFLIGHT_MARKER_FOR_BLANK_PAPER');

    const videoCard = Array.from(document.querySelectorAll<HTMLButtonElement>('.stream-card')).find(
      (b) => (b.textContent ?? '').includes('Kernel Scheduling Deep Dive Video')
    )!;
    await act(async () => {
      videoCard.click();
    });
    expect(document.body.textContent).not.toContain('SECRET_INFLIGHT_MARKER_FOR_BLANK_PAPER');
    await act(async () => {
      releaseItemADigest();
    });

    // 4. `P1-04` & `P1-05`: Obsolete `loadEmbeddedStage` rejection MUST NOT close newer embedded stage; invalid Spotify surface keeps PDF open
    const firstCard = Array.from(document.querySelectorAll<HTMLButtonElement>('.stream-card')).find(
      (b) => (b.textContent ?? '').includes('Twenty-Page Systems Paper')
    )!;
    await act(async () => {
      firstCard.click();
    });

    let rejectNavA!: (err: Error) => void;
    let loadStageCallCount = 0;
    harness.api.loadEmbeddedStage = (_target, targetUrl) => {
      loadStageCallCount += 1;
      if (loadStageCallCount === 1) {
        return new Promise((_resolve, reject) => {
          rejectNavA = reject;
        });
      }
      return Promise.resolve({
        activeTabId: null, tabs: [],
        activeTarget: 'pdf',
        currentUrl: targetUrl,
        isLoading: false,
        lastBlockedUrl: null,
        visible: true,
        embeddedFocused: false,
      });
    };

    const embedTabBtn = document.querySelector<HTMLButtonElement>('[data-testid="embed"]')!;
    const readerTabBtn = document.querySelector<HTMLButtonElement>('[data-testid="read"]')!;

    // Start Nav A (suspended), return to reader, start Nav B (resolves), then reject Nav A with `ERR_ABORTED`
    await act(async () => {
      embedTabBtn.click();
    });
    await act(async () => {
      readerTabBtn.click();
    });
    await act(async () => {
      embedTabBtn.click();
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(document.getElementById('stage-embed-slot')).toBeTruthy();

    await act(async () => {
      rejectNavA(new Error('ERR_ABORTED'));
      await new Promise((r) => setTimeout(r, 15));
    });
    // Newer PDF embed stage MUST still be mounted!
    expect(document.getElementById('stage-embed-slot')).toBeTruthy();
    expect(
      harness.geometryCalls[harness.geometryCalls.length - 1]?.stageMode
    ).toBe('embed');

    // `P1-05`: Run Spotify session sync returning `invalid_surface` (`loginStageOpened: false`) while PDF is open
    let spotifySyncCount = 0;
    harness.api.syncSessionSubscriptions = async () => {
      spotifySyncCount += 1;
      if (spotifySyncCount === 1) {
        return {
          platform: 'spotify',
          authenticated: false,
          loginStageOpened: false,
          failureKind: 'invalid_surface',
          imported: 0,
          updated: 0,
          skipped: 0,
          ambiguous: [],
          warnings: ['Spotify 播客收藏网格尚未挂载'],
        };
      }
      return {
        platform: 'spotify',
        authenticated: true,
        imported: 1,
        updated: 0,
        skipped: 0,
        ambiguous: [],
        warnings: [],
      };
    };

    // Trigger `sync-spotify` command via Command Palette while PDF is open
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'k', ctrlKey: true });
      await new Promise((r) => setTimeout(r, 10));
    });
    const syncSpotifyOpt = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.palette-item')
    ).find((b) => (b.textContent ?? '').includes('Spotify'))!;
    await act(async () => {
      syncSpotifyOpt.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    // PDF stage MUST still own `#stage-embed-slot` (`meridian-pdf-ephemeral`, NOT `persist:meridian-media`)!
    expect(document.getElementById('stage-embed-slot')).toBeTruthy();
    expect(document.getElementById('stage-embed-slot')?.dataset.target).toBe('pdf');
    expect(
      document.querySelector<HTMLButtonElement>('[data-testid=notifications-bell]')?.title
    ).toBe('1 条同步提示');

    // A successful Spotify retry clears the diagnostic banner.
    const issuesPill = document.querySelector<HTMLButtonElement>(
      '[data-testid=notifications-bell]'
    )!;
    await act(async () => {
      issuesPill.click();
    });
    const retryDiagBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent === '全部重试'
    )!;
    await act(async () => {
      retryDiagBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(spotifySyncCount).toBe(2);
    expect(
      document
        .querySelector<HTMLButtonElement>('[data-testid=notifications-bell]')
        ?.querySelector('b')
    ).toBeNull();


    // 6. `P1-24` & `P1-26`: Open Settings -> focus `#setting-dsh-model` -> open Command Palette (`Ctrl+K`) -> mixed pointer hover on `#palette-opt-3` syncs DOM focus -> Escape restores `#setting-dsh-model`!
    const settingsBtn = document.querySelector<HTMLButtonElement>('#rail-open-settings-btn')!;
    await act(async () => {
      settingsBtn.focus();
      settingsBtn.click();
      await new Promise((r) => setTimeout(r, 15));
    });
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[data-testid=settings-assistant]')!.click()
    );
    const dshModelSelect = document.getElementById('setting-dsh-model') as HTMLSelectElement;
    expect(dshModelSelect).toBeTruthy();
    dshModelSelect.focus();
    expect(document.activeElement?.id).toBe('setting-dsh-model');

    await act(async () => {
      dispatchDomKeyDown(win, { key: 'k', ctrlKey: true });
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(document.activeElement?.id).toBe('palette-search-field');

    // Focus `#palette-opt-1`, then move pointer onto `#palette-opt-3` -> DOM focus and `aria-selected` MUST stay synchronized (`P1-26`)
    const opt1 = document.getElementById('palette-opt-1') as HTMLButtonElement;
    const opt3 = document.getElementById('palette-opt-3') as HTMLButtonElement;
    await act(async () => {
      opt1.focus();
    });
    expect(document.activeElement?.id).toBe('palette-opt-1');
    await act(async () => {
      const propsKey = Object.keys(opt3).find((k) => k.startsWith('__reactProps$'));
      const onMouseEnter = propsKey
        ? (opt3 as unknown as Record<string, { onMouseEnter?: () => void }>)[propsKey]?.onMouseEnter
        : undefined;
      if (onMouseEnter) {
        onMouseEnter();
      } else {
        opt3.dispatchEvent(new Event('mouseover', { bubbles: true }));
      }
      await Promise.resolve();
    });
    expect(document.activeElement?.id).toBe('palette-opt-3');
    expect(opt3.getAttribute('aria-selected')).toBe('true');

    // Press Escape to close Command Palette above Settings -> focus MUST return to `#setting-dsh-model` (NOT `#setting-theme`)!
    await act(async () => {
      dispatchDomKeyDown(opt3, { key: 'Escape' });
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(document.activeElement?.id).toBe('setting-dsh-model');
    // Close Settings modal
    await act(async () => {
      dispatchDomKeyDown(dshModelSelect, { key: 'Escape' });
      await new Promise((r) => setTimeout(r, 15));
    });
  });

  it('verifies Round-5 regression cases: 24k prompt-budget page coverage & count-only historical freeze (P0-03), pending PDF extraction item-switch & delayed auth completion (P1-04), source-scoped retry & login diagnostic clearing (P1-17), context-scoped Copilot busy state (P1-18), and 1280px lower-drawer unmount focus restoration (P1-24)', async () => {
    const { win } = setupLinkedomGlobals(1280);

    // 1. `P0-03` Bug A: 20-page PDF with 2,480 chars/page + long author `'Systems Lab, '.repeat(150)` exceeding 24,000-char prompt budget!
    const r5Dir = makeTempDir('meridian-r5-prov-');
    cleanupDirs.push(r5Dir);
    const mockDshPath = path.join(r5Dir, 'mock-dsh-r5.mjs');
    const promptLogPath = path.join(r5Dir, 'prompt-pages-r5.json');
    fs.writeFileSync(
      mockDshPath,
      `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  fs.writeSync(1, '0.2.2-rc.5\\n');
  process.exit(0);
}
if (args.includes('--dump-config')) {
  const patchIdx = args.indexOf('--patch');
  fs.writeSync(1, fs.readFileSync(args[patchIdx + 1], 'utf8'));
  process.exit(0);
}
const promptText = fs.readFileSync(0, 'utf8');
const pageBlocks = (promptText.match(/\\[PAGE \\d+\\]/g) || []);
fs.writeFileSync(${JSON.stringify(promptLogPath)}, JSON.stringify(pageBlocks));
const reply = 'Verified [p. 1] and truncated boundary [p. 14].';
fs.writeSync(1, JSON.stringify({ type: 'text', text: reply }) + '\\n');
fs.writeSync(1, JSON.stringify({ type: 'final', reason: { kind: 'completed' }, text: reply }) + '\\n');
process.exit(0);
`,
      { mode: 0o755 }
    );

    const dbR5 = new MeridianDatabase(r5Dir);
    const heavyPages = Array.from({ length: 20 }, (_, i) => ({
      page: i + 1,
      text:
        i + 1 === 19
          ? '   '
          : `Page ${i + 1} ` + 'Systems kernel scheduling empirical evaluation '.repeat(55), // > 2,480 chars
    }));
    const heavyPaper = dbR5.upsertItem({
      sourceId: null,
      platform: 'arxiv',
      canonicalExternalId: 'arxiv:2612.77777',
      partition: 'paper',
      venue: 'OSDI',
      title: 'Budget-Bounded Twenty-Page Paper',
      author: 'Systems Lab, '.repeat(150),
      url: 'https://arxiv.org/abs/2612.77777',
      pdfUrl: 'https://arxiv.org/pdf/2612.77777.pdf',
      publishedAt: '2026-12-13T00:00:00.000Z',
      summaryText: 'Abstract',
      contentMd: 'Abstract',
    });
    const fakePdfPath = path.join(r5Dir, 'pdfs', `${'c'.repeat(64)}.pdf`);
    fs.mkdirSync(path.dirname(fakePdfPath), { recursive: true });
    fs.writeFileSync(fakePdfPath, '%PDF-1.7');
    dbR5.savePaperExtraction(heavyPaper.id, fakePdfPath, heavyPages);
    dbR5.close();

    const prevDshBin = process.env.MERIDIAN_DSH_BIN;
    const prevAuthHome = process.env.MERIDIAN_DSH_AUTH_HOME;
    const fakeAuthHome = path.join(r5Dir, 'fake-home');
    fs.mkdirSync(path.join(fakeAuthHome, '.dsh'), { recursive: true });
    fs.writeFileSync(path.join(fakeAuthHome, '.dsh', 'auth.json'), '{"token":"mock"}');
    process.env.MERIDIAN_DSH_BIN = mockDshPath;
    process.env.MERIDIAN_DSH_AUTH_HOME = fakeAuthHome;

    let truncatedPersistedPaper!: FeedItem;
    const workerEntry = path.resolve(process.cwd(), 'dist-electron/core/ledger-worker.js');
    const r5Worker = new LedgerWorkerClient(workerEntry, r5Dir);
    try {
      const sumRes = await r5Worker.call<{ item: FeedItem; fallbackReason?: string }>(
        'summarizeItem',
        { itemId: heavyPaper.id }
      );
      expect(sumRes.fallbackReason).toBeUndefined();
      truncatedPersistedPaper = sumRes.item;
      const actualSentBlocks = JSON.parse(fs.readFileSync(promptLogPath, 'utf8')) as string[];
      // Persisted `suppliedPagesCount` & `suppliedPageNumbers` MUST match the exact blocks reaching `stdin` (< 14)!
      expect(actualSentBlocks.length).toBeLessThan(14);
      expect(actualSentBlocks).not.toContain('[PAGE 14]');
      expect(truncatedPersistedPaper.aiGrounding?.suppliedPagesCount).toBe(
        actualSentBlocks.length
      );
      expect(truncatedPersistedPaper.aiGrounding?.suppliedPageNumbers?.length).toBe(
        actualSentBlocks.length
      );
      expect(truncatedPersistedPaper.aiGrounding?.suppliedPageNumbers).not.toContain(14);
      expect(truncatedPersistedPaper.aiDigestMd).not.toContain('[p. 14]');
    } finally {
      await r5Worker.shutdown();
      if (prevDshBin === undefined) delete process.env.MERIDIAN_DSH_BIN;
      else process.env.MERIDIAN_DSH_BIN = prevDshBin;
      if (prevAuthHome === undefined) delete process.env.MERIDIAN_DSH_AUTH_HOME;
      else process.env.MERIDIAN_DSH_AUTH_HOME = prevAuthHome;
    }

    // 2. Mount React `<App />` at `1280px` and test `P0-03` B (count-only historical 8/8 rejected), `P1-04` A & B, `P1-17`, `P1-18`, and `P1-24`
    const harness = createMockWorkbenchApi();
    const countOnlyHistoricalPaper = makeSampleFeedItem({
      id: 'paper_count_only_8',
      partition: 'paper',
      title: 'Count-Only Historical Local Extractive Paper',
      venue: 'NSDI',
      fulltextStatus: 'pdf_extracted',
      pagesCount: 8,
      localPdfPath: fakePdfPath,
      aiDigestMd: 'Historical count-only citation [p. 7].',
      aiProvenance: 'local_extractive',
      aiModelId: 'local-extractive',
      aiGrounding: {
        fulltextStatus: 'pdf_extracted',
        pagesCount: 8,
        suppliedPagesCount: 8,
        localPdfPath: fakePdfPath,
        generatedAt: '2026-12-10T00:00:00.000Z',
      },
    });
    const uncachedPaper = makeSampleFeedItem({
      id: 'paper_uncached_nav',
      partition: 'paper',
      title: 'Uncached Paper Pending Extraction',
      venue: 'OSDI',
      fulltextStatus: 'abstract_only',
      pagesCount: 0,
      pdfUrl: 'https://arxiv.org/pdf/2612.11111.pdf',
      localPdfPath: null,
    });
    const videoItem = makeSampleFeedItem({
      id: 'vid_r5',
      partition: 'video',
      platform: 'youtube',
      title: 'Video Target Item',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    });
    const newsletterItem = makeSampleFeedItem({
      id: 'news_r5',
      partition: 'newsletter',
      platform: 'rss',
      title: 'Newsletter Context Item',
      url: 'https://jvns.ca/blog/2026/',
    });

    harness.itemsByPartition.all = [
      {
        ...truncatedPersistedPaper,
        aiDigestMd: 'Verified [p. 1] and injected unsupplied [p. 14].',
      },
      countOnlyHistoricalPaper,
      uncachedPaper,
      videoItem,
      newsletterItem,
    ];
    harness.itemsByPartition.paper = [
      harness.itemsByPartition.all[0]!,
      countOnlyHistoricalPaper,
      uncachedPaper,
    ];
    harness.itemsByPartition.video = [videoItem];
    harness.itemsByPartition.newsletter = [newsletterItem];

    const { App } = await import('../src/renderer/App.js');
    (win as unknown as { meridian: MeridianBridgeApi }).meridian = harness.api;
    const root = createRoot(document.getElementById('root')!);
    mountedRoot = root;

    await act(async () => {
      root.render(<App />);
      await new Promise((r) => setTimeout(r, 25));
    });

    // Verify `P0-03` A in React: shows actual `<14/19` supplied count and ONLY `[p. 1]` is clickable (NOT `[p. 14]`)!
    const expectedSupplied = truncatedPersistedPaper.aiGrounding!.suppliedPagesCount!;
    expect(document.body.textContent).toContain(`有效文本页 19 页，送检 ${expectedSupplied}/19 个非空页`);
    const pBtns = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.digest-callout .transcript-seek-btn')
    );
    expect(pBtns.map((b) => b.textContent)).toEqual(['[p. 1]']);

    // Verify `P0-03` B: Select `countOnlyHistoricalPaper` -> `0` clickable citations, never claims `8/8`!
    const countOnlyCard = Array.from(document.querySelectorAll<HTMLButtonElement>('.stream-card')).find(
      (b) => (b.textContent ?? '').includes('Count-Only Historical')
    )!;
    await act(async () => {
      countOnlyCard.click();
    });
    expect(document.body.textContent).not.toContain('8/8');
    expect(document.querySelectorAll('.digest-callout .transcript-seek-btn')).toHaveLength(0);

    // 3. `P1-04` Bug A: Start native PDF open on `uncachedPaper` (suspending `fetchAndExtractPaperPdf`), switch to `videoItem`, then resolve extraction!
    let resolvePendingPdfExtract!: () => void;
    const embeddedLoads: Array<{ target: string; url: string }> = [];
    harness.api.loadEmbeddedStage = async (target, targetUrl) => {
      embeddedLoads.push({ target, url: targetUrl });
      return {
        activeTabId: null, tabs: [],
        activeTarget: target,
        currentUrl: targetUrl,
        isLoading: false,
        lastBlockedUrl: null,
        visible: true,
        embeddedFocused: false,
      };
    };
    harness.api.fetchAndExtractPaperPdf = () =>
      new Promise((resolve) => {
        resolvePendingPdfExtract = () =>
          resolve({
            item: { ...uncachedPaper, localPdfPath: fakePdfPath, fulltextStatus: 'pdf_extracted', pagesCount: 5 },
            sha256: 'c'.repeat(64),
            pagesCount: 5,
            meridianPdfUrl: `meridian-pdf://local/${'c'.repeat(64)}.pdf`,
          });
      });

    const uncachedCard = Array.from(document.querySelectorAll<HTMLButtonElement>('.stream-card')).find(
      (b) => (b.textContent ?? '').includes('Uncached Paper Pending Extraction')
    )!;
    await act(async () => {
      uncachedCard.click();
    });
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'b' });
      await new Promise((r) => setTimeout(r, 10));
    });
    // Switch to `videoItem` while `fetchAndExtractPaperPdf` is still pending!
    const vidCard = Array.from(document.querySelectorAll<HTMLButtonElement>('.stream-card')).find(
      (b) => (b.textContent ?? '').includes('Video Target Item')
    )!;
    await act(async () => {
      vidCard.click();
    });
    await act(async () => {
      resolvePendingPdfExtract();
      await new Promise((r) => setTimeout(r, 20));
    });
    // `loadEmbeddedStage('pdf', ...)` MUST NEVER have been called for the obsolete paper!
    expect(embeddedLoads.filter((x) => x.target === 'pdf')).toHaveLength(0);

    // 4. `P1-17` & `P1-04` Bug B:
    // (a) Spotify `invalid_surface` warning followed by legitimate login prompt clears the stale warning!
    let spotifyAttempt = 0;
    harness.api.syncSessionSubscriptions = async (plat) => {
      if (plat === 'spotify') {
        spotifyAttempt += 1;
        if (spotifyAttempt === 1) {
          return {
            platform: 'spotify',
            authenticated: false,
            loginStageOpened: false,
            failureKind: 'invalid_surface',
            imported: 0,
            updated: 0,
            skipped: 0,
            ambiguous: [],
            warnings: ['Spotify 收藏网格未挂载'],
          };
        }
        return {
          platform: 'spotify',
          authenticated: false,
          loginStageOpened: true,
          failureKind: 'unauthenticated',
          imported: 0,
          updated: 0,
          skipped: 0,
          ambiguous: [],
          warnings: ['请登录 Spotify'],
        };
      }
      return {
        platform: plat,
        authenticated: true,
        imported: 1,
        updated: 0,
        skipped: 0,
        ambiguous: [],
        warnings: [],
      };
    };

    await act(async () => {
      dispatchDomKeyDown(win, { key: 'k', ctrlKey: true });
      await new Promise((r) => setTimeout(r, 10));
    });
    const runSpotCmd = () =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('.palette-item')).find((b) =>
        (b.textContent ?? '').includes('Spotify')
      )!;
    await act(async () => {
      runSpotCmd().click();
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(
      document.querySelector<HTMLButtonElement>('[data-testid=notifications-bell]')?.title
    ).toBe('1 条同步提示');

    // Retry Spotify -> transitions to login stage -> stale `invalid_surface` diagnostic MUST clear!
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'k', ctrlKey: true });
      await new Promise((r) => setTimeout(r, 10));
    });
    await act(async () => {
      runSpotCmd().click();
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(document.getElementById('stage-embed-slot')).toBeTruthy();
    expect(
      document
        .querySelector<HTMLButtonElement>('[data-testid=notifications-bell]')
        ?.querySelector('b')
    ).toBeNull();

    // (b) `P1-04` Bug B: Start post-login sync on Spotify auth stage (suspended), open native `videoItem`, then resolve Spotify sync!
    let resolveDelayedAuthSync!: () => void;
    harness.api.syncSessionSubscriptions = () =>
      new Promise((resolve) => {
        resolveDelayedAuthSync = () =>
          resolve({
            platform: 'spotify',
            authenticated: true,
            imported: 1,
            updated: 0,
            skipped: 0,
            ambiguous: [],
            warnings: [],
          });
      });
    const postLoginSyncBtn = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button')
    ).find((b) => (b.textContent ?? '').includes('已完成登录，读取关注'))!;
    await act(async () => {
      postLoginSyncBtn.click();
    });
    // Switch to Videos (`2`) and open native video (`b`) BEFORE `resolveDelayedAuthSync` completes!
    await act(async () => {
      dispatchDomKeyDown(win, { key: '2' });
      await new Promise((r) => setTimeout(r, 15));
    });
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'b' });
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(document.getElementById('stage-embed-slot')).toBeTruthy();
    await act(async () => {
      resolveDelayedAuthSync();
      await new Promise((r) => setTimeout(r, 20));
    });
    // Newer video embed MUST still be open!
    expect(document.getElementById('stage-embed-slot')).toBeTruthy();
    expect(harness.geometryCalls[harness.geometryCalls.length - 1]?.stageMode).toBe('embed');

    // Return to reader mode & All stream (`1`)
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'b' });
      dispatchDomKeyDown(win, { key: '1' });
      await new Promise((r) => setTimeout(r, 15));
    });

    // (c) `P1-17` Source-specific retry target on `addSource` failure calls `syncSources([id])`, NOT `syncAllSources`!
    const syncedSourceBatches: string[][] = [];
    let syncAllCalled = 0;
    harness.api.syncAllSources = async () => {
      syncAllCalled += 1;
      return {
        report: { seededSources: 0, syncedSources: 0, totalItems: 5, upsertedItems: 0, errors: [] },
        unreadCounts: { all: 5, video: 1, podcast: 0, newsletter: 1, paper: 3, discovery: 0 },
      };
    };
    harness.api.syncSources = async (ids) => {
      syncedSourceBatches.push(ids);
      return {
        syncedOk: ids.length,
        syncFailed: 0,
        syncErrors: [],
        failedSourceIds: [],
        unreadCounts: { all: 5, video: 1, podcast: 0, newsletter: 1, paper: 3, discovery: 0 },
      };
    };
    harness.api.previewSource = async () => ({
      kind: 'newsletter',
      platform: 'rss',
      canonicalHandle: 'flaky',
      siteUrl: 'https://flaky.example.com',
      title: 'Flaky Source',
      documents: false,
      sampleItems: [],
    });
    harness.api.subscribeSource = async () => ({
      source: {
        id: 'src_specific_retry_42',
        kind: 'newsletter',
        platform: 'rss',
        canonicalHandle: 'rss:https://flaky.example.com/feed.xml',
        title: 'Flaky Source',
        feedUrl: 'https://flaky.example.com/feed.xml',
        siteUrl: 'https://flaky.example.com',
        avatarUrl: null,
        subscribed: true,
        enabled: true,
        lastSyncedAt: null,
        lastError: 'HTTP 503',
        meta: {},
        createdAt: '2026-12-13T00:00:00.000Z',
      },
      syncRes: { sourceId: 'src_specific_retry_42', count: 0, error: 'HTTP 503' },
      unreadCounts: { all: 5, video: 1, podcast: 0, newsletter: 1, paper: 3, discovery: 0 },
    });

    await act(async () => {
      document.getElementById('rail-open-sources-btn')!.click();
      await new Promise((r) => setTimeout(r, 15));
    });
    const addUrlInp = document.getElementById('add-src-url') as HTMLInputElement;
    addUrlInp.value = 'https://flaky.example.com/feed.xml';
    const addUrlPropsKey = Object.keys(addUrlInp).find((k) => k.startsWith('__reactProps$'));
    await act(async () => {
      if (addUrlPropsKey) {
        (addUrlInp as unknown as Record<string, { onChange?: (e: unknown) => void }>)[
          addUrlPropsKey
        ]?.onChange?.({ target: addUrlInp, currentTarget: addUrlInp });
      }
      await Promise.resolve();
    });
    const addForm = document.querySelector('.sources-add-form') as HTMLFormElement;
    await act(async()=>{addForm.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))})
    const formPropsKey = Object.keys(addForm).find((k) => k.startsWith('__reactProps$'));
    await act(async () => {
      await (
        addForm as unknown as Record<string, { onSubmit?: (e: { preventDefault: () => void }) => Promise<void> }>
      )[formPropsKey!]?.onSubmit?.({ preventDefault: () => {} });
      await new Promise((r) => setTimeout(r, 15));
    });
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'Escape' });
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(
      document.querySelector<HTMLButtonElement>('[data-testid=notifications-bell]')?.title
    ).toBe('1 条同步提示');
    const srcIssuesPill = document.querySelector<HTMLButtonElement>(
      '[data-testid=notifications-bell]'
    )!;
    await act(async () => {
      srcIssuesPill.click();
    });
    const srcRetryBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent === '全部重试'
    )!;
    await act(async () => {
      srcRetryBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(syncedSourceBatches).toEqual([['src_specific_retry_42']]);
    expect(syncAllCalled).toBe(0);
    expect(
      document
        .querySelector<HTMLButtonElement>('[data-testid=notifications-bell]')
        ?.querySelector('b')
    ).toBeNull();

    // 5. `P1-18` & `P1-24`: At `1280px`, focus `#toolbar-toggle-copilot-btn` -> `Ctrl+J` opens Copilot drawer -> start Copilot question on `videoItem` -> switch to `newsletterItem` (busy state MUST NOT carry over!) -> open `Ctrl+K` Palette -> close lower Copilot drawer (`Ctrl+J`) -> `Escape` on Palette restores `#toolbar-toggle-copilot-btn`!
    const selectCardByTitle = async (substr: string) => {
      const c = Array.from(document.querySelectorAll<HTMLButtonElement>('.stream-card')).find((b) =>
        (b.textContent ?? '').includes(substr)
      )!;
      await act(async () => {
        c.click();
      });
    };
    await selectCardByTitle('Video Target Item');

    let releaseVideoCopilot!: () => void;
    harness.api.askCopilot = () =>
      new Promise((resolve) => {
        releaseVideoCopilot = () => resolve({ thread: [], provenance: 'local_extractive' });
      });

    const copilotToolbarBtn = document.getElementById(
      'toolbar-toggle-copilot-btn'
    ) as HTMLButtonElement;
    expect(copilotToolbarBtn).toBeTruthy();
    copilotToolbarBtn.focus();
    expect(document.activeElement?.id).toBe('toolbar-toggle-copilot-btn');

    await act(async () => {
      dispatchDomKeyDown(win, { key: 'j', ctrlKey: true });
      await new Promise((r) => setTimeout(r, 15));
    });
    const quickPromptBtns = () =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('.quick-prompt-grid .filter-pill'));
    await act(async () => {
      quickPromptBtns()[0]!.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(quickPromptBtns()[0]!.disabled).toBe(true);

    // Switch to `Newsletter Context Item` while Video's Copilot question is still pending -> Newsletter Copilot MUST NOT be busy!
    await selectCardByTitle('Newsletter Context Item');
    expect(quickPromptBtns()[0]!.disabled).toBe(false);
    expect(document.querySelector('.copilot-pane')?.textContent).not.toContain('DSH starting');

    // Re-focus `#toolbar-toggle-copilot-btn`, close & re-open drawer cleanly to test exact 1280px lower-drawer-close stack sequence:
    // Focus `#toolbar-toggle-copilot-btn` -> `Ctrl+J` (open drawer) -> `Ctrl+K` (open Palette) -> `Ctrl+J` (close lower drawer) -> `Escape` (close Palette) -> `#toolbar-toggle-copilot-btn`!
    await act(async () => {
      releaseVideoCopilot();
      dispatchDomKeyDown(win, { key: 'j', ctrlKey: true });
      await new Promise((r) => setTimeout(r, 15));
    });
    copilotToolbarBtn.focus();
    expect(document.activeElement?.id).toBe('toolbar-toggle-copilot-btn');

    await act(async () => {
      dispatchDomKeyDown(win, { key: 'j', ctrlKey: true });
      await new Promise((r) => setTimeout(r, 15));
    });
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'k', ctrlKey: true });
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(document.activeElement?.id).toBe('palette-search-field');

    // Close lower Copilot drawer via `Ctrl+J` while Palette stays open
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'j', ctrlKey: true });
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(document.activeElement?.id).toBe('palette-search-field');

    // Close remaining Command Palette via `Escape` -> focus MUST restore to `#toolbar-toggle-copilot-btn` (NOT `BODY`)!
    const paletteDialog = document.querySelector('[aria-label="全局命令面板"]') as HTMLElement;
    await act(async () => {
      dispatchDomKeyDown(paletteDialog, { key: 'Escape' });
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(document.activeElement?.id).toBe('toolbar-toggle-copilot-btn');
  });

  it('verifies Round-6 regression cases: literal PDF [PAGE 14] label handling & Copilot 10-page citation scoping via real pdftotext (P0-03 A & C), reopened same-provider auth stage ownership (P1-04 B), rejected login over active media reconciling React to reader (P1-05), and >250 failed source chunked retry (P1-17)', async () => {
    const { win } = setupLinkedomGlobals(1440);

    // Helper generating a real 20-page valid PDF 1.4 binary parsed by `/usr/bin/pdftotext -layout`
    const buildMultiPagePdf = (pageTexts: string[]): Buffer => {
      const escapePdfLiteral = (s: string) =>
        s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
      const objects: string[] = [];
      // 1: Catalog, 2: Pages, 3: Font
      const pageObjIds = pageTexts.map((_, idx) => `${4 + idx * 2} 0 R`).join(' ');
      objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
      objects.push(
        `2 0 obj\n<< /Type /Pages /Kids [${pageObjIds}] /Count ${pageTexts.length} >>\nendobj\n`
      );
      objects.push(
        '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n'
      );

      for (let i = 0; i < pageTexts.length; i += 1) {
        const pageObjNum = 4 + i * 2;
        const streamObjNum = 5 + i * 2;
        const rawLines = pageTexts[i]!.split('\n');
        const wrappedLines: string[] = [];
        for (const rawLine of rawLines) {
          if (rawLine.length <= 74) {
            wrappedLines.push(rawLine);
          } else {
            for (let off = 0; off < rawLine.length; off += 74) {
              wrappedLines.push(rawLine.slice(off, off + 74));
            }
          }
        }
        const ops: string[] = ['BT', '/F1 9 Tf', '36 760 Td'];
        for (let ln = 0; ln < wrappedLines.length; ln += 1) {
          if (ln > 0) ops.push('0 -11 Td');
          ops.push(`(${escapePdfLiteral(wrappedLines[ln]!)}) Tj`);
        }
        ops.push('ET');
        const streamBody = ops.join('\n');
        objects.push(
          `${pageObjNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${streamObjNum} 0 R >>\nendobj\n`
        );
        objects.push(
          `${streamObjNum} 0 obj\n<< /Length ${Buffer.byteLength(streamBody, 'utf8')} >>\nstream\n${streamBody}\nendstream\nendobj\n`
        );
      }

      let out = '%PDF-1.4\n';
      const offsets: number[] = [0];
      for (const objStr of objects) {
        offsets.push(Buffer.byteLength(out, 'utf8'));
        out += objStr;
      }
      const xrefOffset = Buffer.byteLength(out, 'utf8');
      out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
      for (let k = 1; k < offsets.length; k += 1) {
        out += `${String(offsets[k]!).padStart(10, '0')} 00000 n \n`;
      }
      out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
      return Buffer.from(out, 'utf8');
    };

    // 1. `P0-03` A & C: Real 20-page PDF where Page 1 prints literal `\n\n[PAGE 14]\nSample label on the first page`
    const r6Dir = makeTempDir('meridian-r6-prov-');
    cleanupDirs.push(r6Dir);
    const pdfBodies = Array.from({ length: 20 }, (_, idx) => {
      const pNum = idx + 1;
      if (pNum === 19) {
        return '';
      }
      const filler = 'Deterministic kernel scheduling empirical latency verification '.repeat(40);
      if (pNum === 1) {
        return `PHYSICAL_BODY_MARKER_${pNum}\nPaper starting text\n\n[PAGE 14]\nSample label on the first page\n${filler}`;
      }
      return `PHYSICAL_BODY_MARKER_${pNum}\n${filler}`;
    });
    const realPdfPath = path.join(r6Dir, 'pdfs', `${'d'.repeat(64)}.pdf`);
    fs.mkdirSync(path.dirname(realPdfPath), { recursive: true });
    fs.writeFileSync(realPdfPath, buildMultiPagePdf(pdfBodies));

    // Extract with REAL `/usr/bin/pdftotext -layout`!
    const extractedPages = await extractPdfPagesFromFile(realPdfPath);
    expect(extractedPages).toHaveLength(20);
    expect(extractedPages[0]!.text).toContain('[PAGE 14]');
    expect(extractedPages[0]!.text).toContain('PHYSICAL_BODY_MARKER_1');
    expect(extractedPages[13]!.text).toContain('PHYSICAL_BODY_MARKER_14');
    expect(extractedPages[18]!.text.trim()).toBe('');

    const physicalLogPath = path.join(r6Dir, 'dsh-physical-markers.jsonl');
    const mockDshR6 = path.join(r6Dir, 'mock-dsh-r6.mjs');
    fs.writeFileSync(
      mockDshR6,
      `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  fs.writeSync(1, '0.2.2-rc.5\\n');
  process.exit(0);
}
if (args.includes('--dump-config')) {
  const patchIdx = args.indexOf('--patch');
  fs.writeSync(1, fs.readFileSync(args[patchIdx + 1], 'utf8'));
  process.exit(0);
}
const stdinText = fs.readFileSync(0, 'utf8');
const physicalPages = [...stdinText.matchAll(/PHYSICAL_BODY_MARKER_(\\d+)/g)].map((m) => Number(m[1]));
const rawPageHeaders = [...stdinText.matchAll(/\\[PAGE (\\d+)\\]/g)].map((m) => Number(m[1]));
fs.appendFileSync(${JSON.stringify(physicalLogPath)}, JSON.stringify({ physicalPages, rawPageHeaders }) + '\\n');
const reply = 'Grounded finding on [p. 1] and unsupplied [p. 14].';
fs.writeSync(1, JSON.stringify({ type: 'text', text: reply }) + '\\n');
fs.writeSync(1, JSON.stringify({ type: 'final', reason: { kind: 'completed' }, text: reply }) + '\\n');
process.exit(0);
`,
      { mode: 0o755 }
    );

    const dbR6 = new MeridianDatabase(r6Dir);
    const sampleMarkerPaper = dbR6.upsertItem({
      sourceId: null,
      platform: 'arxiv',
      canonicalExternalId: 'arxiv:2612.88888',
      partition: 'paper',
      venue: 'OSDI',
      title: 'Literal Page Label Paper [PAGE 14]',
      author: 'Systems Lab, '.repeat(150),
      url: 'https://arxiv.org/abs/2612.88888',
      pdfUrl: 'https://arxiv.org/pdf/2612.88888.pdf',
      publishedAt: '2026-12-14T00:00:00.000Z',
      summaryText: 'Summary mentioning [PAGE 14] in abstract',
      contentMd: 'Summary',
    });
    dbR6.savePaperExtraction(sampleMarkerPaper.id, realPdfPath, extractedPages);
    dbR6.close();

    const prevDshBin = process.env.MERIDIAN_DSH_BIN;
    const prevAuthHome = process.env.MERIDIAN_DSH_AUTH_HOME;
    const fakeAuthHome = path.join(r6Dir, 'fake-home');
    fs.mkdirSync(path.join(fakeAuthHome, '.dsh'), { recursive: true });
    fs.writeFileSync(path.join(fakeAuthHome, '.dsh', 'auth.json'), '{"token":"mock"}');
    process.env.MERIDIAN_DSH_BIN = mockDshR6;
    process.env.MERIDIAN_DSH_AUTH_HOME = fakeAuthHome;

    let groundedPaperAfterDigest!: FeedItem;
    let copilotPersistedThread!: CopilotMessage[];
    const workerEntry = path.resolve(process.cwd(), 'dist-electron/core/ledger-worker.js');
    const r6Worker = new LedgerWorkerClient(workerEntry, r6Dir);
    try {
      const sumRes = await r6Worker.call<{ item: FeedItem }>('summarizeItem', {
        itemId: sampleMarkerPaper.id,
      });
      groundedPaperAfterDigest = sumRes.item;

      const copRes = await r6Worker.call<{ thread: CopilotMessage[] }>('askCopilot', {
        contextKind: 'item',
        contextId: sampleMarkerPaper.id,
        question: 'Summarize the paper results',
      });
      copilotPersistedThread = copRes.thread;
    } finally {
      await r6Worker.shutdown();
      if (prevDshBin === undefined) delete process.env.MERIDIAN_DSH_BIN;
      else process.env.MERIDIAN_DSH_BIN = prevDshBin;
      if (prevAuthHome === undefined) delete process.env.MERIDIAN_DSH_AUTH_HOME;
      else process.env.MERIDIAN_DSH_AUTH_HOME = prevAuthHome;
    }

    const dshCalls = fs
      .readFileSync(physicalLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { physicalPages: number[]; rawPageHeaders: number[] });
    expect(dshCalls).toHaveLength(2);
    // Digest call: physical pages 1..12 ONLY; reserved `[PAGE 14]` inside Page 1/title/abstract escaped so `14` NEVER appears!
    expect(dshCalls[0]!.physicalPages).not.toContain(14);
    expect(dshCalls[0]!.rawPageHeaders).toEqual(dshCalls[0]!.physicalPages);
    expect(groundedPaperAfterDigest.aiGrounding?.suppliedPageNumbers).toEqual(
      dshCalls[0]!.physicalPages
    );
    expect(groundedPaperAfterDigest.aiGrounding?.suppliedPageNumbers).not.toContain(14);
    expect(groundedPaperAfterDigest.aiDigestMd).toContain('[p. 1]');
    expect(groundedPaperAfterDigest.aiDigestMd).not.toContain('[p. 14]');

    // Copilot call (`P0-03` C): supplies <= 10 physical pages (1..10) and strips `[p. 14]`!
    expect(dshCalls[1]!.physicalPages).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const assistantMsg = copilotPersistedThread.find((m) => m.role === 'assistant')!;
    expect(assistantMsg.content).toContain('[p. 1]');
    expect(assistantMsg.content).not.toContain('[p. 14]');

    // 2. Mount production React `<App />` to verify:
    //    - `groundedPaperAfterDigest` renders `p. 1` jump button and ZERO `p. 14` jump buttons (`P0-03` A)
    //    - Reopened Spotify auth stage (#2) is NOT closed when suspended post-login sync (#1) resolves (`P1-04` B)
    //    - Rejected foreground Spotify login over active YouTube video reconciles React to `reader` (`P1-05`)
    //    - 251 failed OPML source IDs retry cleanly in `<= 250` IPC-validated batches (`200 + 51`) (`P1-17`)
    const videoItem: FeedItem = {
      id: 'yt_active_video_1',
      sourceId: 'src_yt',
      platform: 'youtube',
      canonicalExternalId: 'yt:vid1',
      partition: 'video',
      venue: null,
      title: 'Active YouTube Video Stage',
      author: 'Systems Channel',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      mediaUrl: null,
      pdfUrl: null,
      localPdfPath: null,
      thumbnailUrl: null,
      publishedAt: '2026-12-14T01:00:00.000Z',
      durationSec: 300,
      summaryText: 'Video summary',
      contentMd: 'Video content',
      fulltextStatus: 'abstract_only',
      pagesCount: 0,
      transcriptKind: 'none',
      transcript: [],
      tags: [],
      metrics: {},
      discovery: null,
      aiDigestMd: null,
      aiProvenance: 'none',
      isRead: false,
      isStarred: false,
      createdAt: '2026-12-14T01:00:00.000Z',
    };

    const harness = createMockWorkbenchApi();
    harness.itemsByPartition.all = [groundedPaperAfterDigest, videoItem];
    harness.itemsByPartition.paper = [groundedPaperAfterDigest];
    harness.itemsByPartition.video = [videoItem];

    const syncedBatches: string[][] = [];
    let retryRound = 0;
    harness.api.syncSources = async (sourceIds: string[]) => {
      // Enforce real `IpcSchemas.syncSourcesBatch` (`max(250)`) validation on every IPC batch!
      const parsed = IpcSchemas.syncSourcesBatch.parse({ sourceIds });
      syncedBatches.push(parsed.sourceIds);
      if (retryRound === 0 && parsed.sourceIds.includes('src_fail_251')) {
        return {
          syncedOk: parsed.sourceIds.length - 2,
          syncFailed: 2,
          syncErrors: ['src_fail_250 still timing out', 'src_fail_251 still timing out'],
          failedSourceIds: ['src_fail_250', 'src_fail_251'],
          unreadCounts: {
            all: 2,
            video: 1,
            podcast: 0,
            newsletter: 0,
            paper: 1,
            discovery: 0,
          },
        };
      }
      return {
        syncedOk: parsed.sourceIds.length,
        syncFailed: 0,
        syncErrors: [],
        failedSourceIds: [],
        unreadCounts: {
          all: 2,
          video: 1,
          podcast: 0,
          newsletter: 0,
          paper: 1,
          discovery: 0,
        },
      };
    };

    const { App } = await import('../src/renderer/App.js');
    (win as unknown as { meridian: MeridianBridgeApi }).meridian = harness.api;
    const root = createRoot(document.getElementById('root')!);
    mountedRoot = root;
    await act(async () => {
      root.render(React.createElement(App));
      await new Promise((r) => setTimeout(r, 30));
    });

    // Verify `P0-03` A in React DOM: `p. 1` citation button present, `p. 14` completely absent!
    const citationBtns = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.digest-callout .transcript-seek-btn')
    ).map((b) => (b.textContent ?? '').trim());
    expect(citationBtns).toEqual(['[p. 1]']);

    // `P1-04` B: Open Spotify auth stage (#1) -> suspend post-login sync (#1) -> close auth stage -> reopen Spotify auth stage (#2) -> resolve sync (#1)
    let spotifyCallIdx = 0;
    let resolvePendingSpotifySync1!: () => void;
    harness.api.syncSessionSubscriptions = (platform: 'bilibili' | 'youtube' | 'spotify') => {
      if (platform !== 'spotify') {
        return Promise.resolve({
          platform,
          authenticated: true,
          imported: 0,
          updated: 0,
          skipped: 0,
          ambiguous: [],
          warnings: [],
        });
      }
      spotifyCallIdx += 1;
      if (spotifyCallIdx === 1 || spotifyCallIdx === 3) {
        // Calls 1 & 3 open Spotify login stage (#1 and #2)
        return Promise.resolve({
          platform: 'spotify',
          authenticated: false,
          loginStageOpened: true,
          failureKind: 'unauthenticated',
          imported: 0,
          updated: 0,
          skipped: 0,
          ambiguous: [],
          warnings: ['请登录 Spotify'],
        });
      }
      if (spotifyCallIdx === 2) {
        // Call 2 is post-login sync started from auth stage #1, suspended
        return new Promise((resolve) => {
          resolvePendingSpotifySync1 = () =>
            resolve({
              platform: 'spotify',
              authenticated: true,
              imported: 2,
              updated: 0,
              skipped: 0,
              ambiguous: [],
              warnings: [],
            });
        });
      }
      // Call 4 (`P1-05`): Rejected foreground Spotify login over active YouTube video!
      harness.emitStageState({
        activeTabId: null, tabs: [],
        activeTarget: null,
        currentUrl: null,
        isLoading: false,
        lastBlockedUrl: null,
        visible: false,
        embeddedFocused: false,
      });
      return Promise.resolve({
        platform: 'spotify',
        authenticated: false,
        loginStageOpened: false,
        stageResetToReader: true,
        failureKind: 'blocked',
        imported: 0,
        updated: 0,
        skipped: 0,
        ambiguous: [],
        warnings: ['Spotify 登录页导航失败 (ERR_CONNECTION_RESET)'],
      });
    };

    const runSpotifyViaPalette = async () => {
      await act(async () => {
        dispatchDomKeyDown(win, { key: 'k', ctrlKey: true });
        await new Promise((r) => setTimeout(r, 15));
      });
      const spOpt = Array.from(document.querySelectorAll<HTMLElement>('.palette-item')).find((el) =>
        (el.textContent ?? '').includes('Spotify')
      )!;
      await act(async () => {
        spOpt.click();
        await new Promise((r) => setTimeout(r, 20));
      });
    };

    // Call 1: Open Spotify auth stage #1
    await runSpotifyViaPalette();
    expect(document.getElementById('stage-embed-slot')).toBeTruthy();

    // Call 2: Start post-login sync from auth stage #1 (suspended)
    const postLoginSyncBtn = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button')
    ).find((b) => (b.textContent ?? '').includes('已完成登录，读取关注'))!;
    expect(postLoginSyncBtn).toBeTruthy();
    await act(async () => {
      postLoginSyncBtn.click();
      await new Promise((r) => setTimeout(r, 10));
    });

    // Close auth stage #1 while Call 2 is suspended
    const returnReaderBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => (b.textContent ?? '').includes('返回工作台')
    )!;
    await act(async () => {
      returnReaderBtn.click();
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(document.getElementById('stage-embed-slot')).toBeNull();

    // Call 3: Reopen Spotify auth stage #2 through Command Palette
    await runSpotifyViaPalette();
    expect(document.getElementById('stage-embed-slot')).toBeTruthy();

    // Resolve earlier sync #1 -> auth stage #2 MUST remain mounted & open!
    await act(async () => {
      resolvePendingSpotifySync1();
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(document.getElementById('stage-embed-slot')).toBeTruthy();

    // `P1-05`: Select YouTube video -> open embedded YouTube video -> trigger Call 4 (rejected Spotify login `ERR_CONNECTION_RESET`) -> React MUST reconcile to reader mode!
    const ytCard = Array.from(document.querySelectorAll<HTMLButtonElement>('.stream-card')).find(
      (b) => (b.textContent ?? '').includes('Active YouTube Video Stage')
    )!;
    await act(async () => {
      ytCard.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    const openVideoEmbedBtn = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button')
    ).find((b) => (b.textContent ?? '').includes('播放视频'))!;
    await act(async () => {
      openVideoEmbedBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(document.getElementById('stage-embed-slot')).toBeTruthy();

    // Trigger Call 4 (rejected foreground Spotify login over active YouTube video)
    await runSpotifyViaPalette();
    expect(document.getElementById('stage-embed-slot')).toBeNull();
    expect(document.querySelector('.reader-scroll')).toBeTruthy();
    expect(
      harness.geometryCalls[harness.geometryCalls.length - 1]?.stageMode
    ).toBe('reader');

    // `P1-17`: Import OPML failing 251 sources -> click `重试同步` -> splits into `200 + 51` batches -> retains only 2 unresolved IDs -> second retry clears all!
    const failed251 = Array.from(
      { length: 251 },
      (_, idx) => `src_fail_${String(idx + 1).padStart(3, '0')}`
    );
    harness.api.importOpmlOrCsv = async () => ({
      imported: 251,
      updated: 0,
      skipped: 0,
      totalParsed: 251,
      syncedOk: 0,
      syncFailed: 251,
      syncErrors: ['251 OPML feeds blocked at local test policy gate'],
      failedSourceIds: failed251,
      unreadCounts: {
        all: 2,
        video: 1,
        podcast: 0,
        newsletter: 0,
        paper: 1,
        discovery: 0,
      },
    });

    const openSourcesBtn = document.getElementById('rail-open-sources-btn') as HTMLButtonElement;
    expect(openSourcesBtn).toBeTruthy();
    await act(async () => {
      openSourcesBtn.click();
      await new Promise((r) => setTimeout(r, 15));
    });
    await act(async()=>document.querySelector<HTMLButtonElement>('[data-testid="wizard-bulkTab"]')!.click());
    const opmlTextarea = document.getElementById('opml-csv-textarea') as HTMLTextAreaElement;
    const taPropsKey = Object.keys(opmlTextarea).find((k) => k.startsWith('__reactProps$'))!;
    await act(async () => {
      opmlTextarea.value = '<opml version="2.0"><body></body></opml>';
      (
        opmlTextarea as unknown as Record<string, { onChange?: (e: unknown) => void }>
      )[taPropsKey]?.onChange?.({ target: opmlTextarea, currentTarget: opmlTextarea });
      await Promise.resolve();
    });
    const runBulkImportBtn = document.getElementById('sources-batch-import-btn') as HTMLButtonElement;
    expect(runBulkImportBtn).toBeTruthy();
    await act(async () => {
      runBulkImportBtn.click();
      await new Promise((r) => setTimeout(r, 25));
    });
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'Escape' });
      await new Promise((r) => setTimeout(r, 15));
    });

    const issuesBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid=notifications-bell]'
    )!;
    expect(issuesBtn).toBeTruthy();
    await act(async () => {
      issuesBtn.click();
      await new Promise((r) => setTimeout(r, 10));
    });

    const retry251Btn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent === '全部重试'
    )!;
    await act(async () => {
      retry251Btn.click();
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(syncedBatches).toHaveLength(2);
    expect(syncedBatches[0]).toHaveLength(200);
    expect(syncedBatches[1]).toHaveLength(51);

    // Second retry MUST target ONLY the 2 remaining unresolved IDs (`['src_fail_250', 'src_fail_251']`) and clear diagnostics!
    retryRound = 1;
    const retryRemaining2Btn = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button')
    ).find((b) => b.textContent === '全部重试')!;
    await act(async () => {
      retryRemaining2Btn.click();
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(syncedBatches).toHaveLength(3);
    expect(syncedBatches[2]).toEqual(['src_fail_250', 'src_fail_251']);
    expect(document.body.textContent).not.toContain('251 OPML feeds blocked');
    expect(document.body.textContent).not.toContain('still timing out');
    expect(document.body.textContent).toContain('Spotify 登录页导航失败');

    // 3. Round-7 `P0-03` unclosed `<UNTRUSTED_CONTENT` + leading-whitespace survival check via real `/usr/bin/pdftotext -layout`!
    const r7PdfDir = makeTempDir('meridian-r7-delim-pdf-');
    cleanupDirs.push(r7PdfDir);
    const delimPdfPath = path.join(r7PdfDir, 'pdfs', `${'e'.repeat(64)}.pdf`);
    fs.mkdirSync(path.dirname(delimPdfPath), { recursive: true });
    fs.writeFileSync(
      delimPdfPath,
      buildMultiPagePdf([
        'First page <UNTRUSTED_CONTENT',
        'SECOND_PAGE_DATA >',
        `${' '.repeat(1800)}THIRD_PAGE_BODY`,
        ' '.repeat(2000),
      ])
    );
    const delimPages = await extractPdfPagesFromFile(delimPdfPath);
    expect(delimPages.length).toBeGreaterThanOrEqual(3);
    expect(delimPages[0]!.text).toContain('First page <UNTRUSTED_CONTENT');
    expect(delimPages[1]!.text).toContain('SECOND_PAGE_DATA >');

    const delimStdinLog = path.join(r7PdfDir, 'delim-stdin.jsonl');
    const mockDshR7 = path.join(r7PdfDir, 'mock-dsh-r7.mjs');
    fs.writeFileSync(
      mockDshR7,
      `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) { fs.writeSync(1, '0.2.2-rc.5\\n'); process.exit(0); }
if (args.includes('--dump-config')) {
  const patchIdx = args.indexOf('--patch');
  fs.writeSync(1, fs.readFileSync(args[patchIdx + 1], 'utf8'));
  process.exit(0);
}
const stdinText = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(delimStdinLog)}, JSON.stringify({
  hasPage2Header: stdinText.includes('[PAGE 2]'),
  hasSecondPageData: stdinText.includes('SECOND_PAGE_DATA'),
  hasThirdPageBody: stdinText.includes('THIRD_PAGE_BODY'),
}) + '\\n');
const reply = 'Verified [p. 1], [p. 2], [p. 3], and blank [p. 4].';
fs.writeSync(1, JSON.stringify({ type: 'text', text: reply }) + '\\n');
fs.writeSync(1, JSON.stringify({ type: 'final', reason: { kind: 'completed' }, text: reply }) + '\\n');
process.exit(0);
`,
      { mode: 0o755 }
    );

    const dbR7Pdf = new MeridianDatabase(r7PdfDir);
    const delimPaper = dbR7Pdf.upsertItem({
      sourceId: null,
      platform: 'arxiv',
      canonicalExternalId: 'arxiv:2612.99991',
      partition: 'paper',
      venue: 'OSDI',
      title: 'Delimiter Boundary Survival Paper',
      author: 'Systems Author',
      url: 'https://arxiv.org/abs/2612.99991',
      pdfUrl: 'https://arxiv.org/pdf/2612.99991.pdf',
      publishedAt: '2026-12-14T00:00:00.000Z',
      summaryText: 'Abstract',
      contentMd: 'Abstract',
    });
    // Ensure page 4 is an explicit whitespace-only page (since pdftotext trims trailing empty pages if totally blank)
    const fourPages = [
      delimPages[0]!,
      delimPages[1]!,
      { page: 3, text: `${' '.repeat(1800)}THIRD_PAGE_BODY` },
      { page: 4, text: ' '.repeat(2000) },
    ];
    dbR7Pdf.savePaperExtraction(delimPaper.id, delimPdfPath, fourPages);
    dbR7Pdf.close();

    const prevBinR7 = process.env.MERIDIAN_DSH_BIN;
    const prevHomeR7 = process.env.MERIDIAN_DSH_AUTH_HOME;
    const fakeHomeR7 = path.join(r7PdfDir, 'fake-home');
    fs.mkdirSync(path.join(fakeHomeR7, '.dsh'), { recursive: true });
    fs.writeFileSync(path.join(fakeHomeR7, '.dsh', 'auth.json'), '{"token":"mock"}');
    process.env.MERIDIAN_DSH_BIN = mockDshR7;
    process.env.MERIDIAN_DSH_AUTH_HOME = fakeHomeR7;

    const r7Worker = new LedgerWorkerClient(workerEntry, r7PdfDir);
    try {
      const sumDelim = await r7Worker.call<{ item: FeedItem }>('summarizeItem', {
        itemId: delimPaper.id,
      });
      const copDelim = await r7Worker.call<{ thread: CopilotMessage[] }>('askCopilot', {
        contextKind: 'item',
        contextId: delimPaper.id,
        question: 'Check page 2 and page 3',
      });
      const logs = fs
        .readFileSync(delimStdinLog, 'utf8')
        .trim()
        .split('\n')
        .map((l) =>
          JSON.parse(l) as {
            hasPage2Header: boolean;
            hasSecondPageData: boolean;
            hasThirdPageBody: boolean;
          }
        );
      expect(logs).toEqual([
        { hasPage2Header: true, hasSecondPageData: true, hasThirdPageBody: true },
        { hasPage2Header: true, hasSecondPageData: true, hasThirdPageBody: true },
      ]);
      expect(sumDelim.item.aiGrounding?.suppliedPageNumbers).toEqual([1, 2, 3]);
      expect(sumDelim.item.aiDigestMd).toContain('[p. 2]');
      expect(sumDelim.item.aiDigestMd).toContain('[p. 3]');
      expect(sumDelim.item.aiDigestMd).not.toContain('[p. 4]');
      const copAns = copDelim.thread.find((m) => m.role === 'assistant')!;
      expect(copAns.content).toContain('[p. 2]');
      expect(copAns.content).not.toContain('[p. 4]');
    } finally {
      await r7Worker.shutdown();
      if (prevBinR7 === undefined) delete process.env.MERIDIAN_DSH_BIN;
      else process.env.MERIDIAN_DSH_BIN = prevBinR7;
      if (prevHomeR7 === undefined) delete process.env.MERIDIAN_DSH_AUTH_HOME;
      else process.env.MERIDIAN_DSH_AUTH_HOME = prevHomeR7;
    }

    // 4. Round-7 `P1-05`: Pending YouTube video playback suspended on `loadEmbeddedStage` while background Spotify sync
    //    returns `invalid_surface` (without `stageResetToReader: true`) MUST NOT cancel the pending playback!
    let releasePendingYtVideo!: () => void;
    harness.api.loadEmbeddedStage = (target, targetUrl) =>
      new Promise((resolve) => {
        // Before resolving, `stageSnapshotRef.current.activeTarget` is still `null`!
        releasePendingYtVideo = () => {
          const snap: StageStateSnapshotPayload = {
            activeTabId: null, tabs: [],
            activeTarget: target,
            currentUrl: targetUrl,
            isLoading: false,
            lastBlockedUrl: null,
            visible: true,
            embeddedFocused: false,
          };
          harness.emitStageState(snap);
          resolve(snap);
        };
      });
    harness.api.syncSessionSubscriptions = async () => ({
      platform: 'spotify',
      authenticated: false,
      loginStageOpened: false,
      failureKind: 'invalid_surface',
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: ['Spotify 收藏网格未挂载'],
    });

    await act(async () => {
      ytCard.click();
      await new Promise((r) => setTimeout(r, 15));
    });
    const playYtBtn2 = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => (b.textContent ?? '').includes('播放视频')
    )!;
    await act(async () => {
      playYtBtn2.click();
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(document.getElementById('stage-embed-slot')).toBeTruthy();

    // Run Spotify sync returning `invalid_surface` while YouTube `loadEmbeddedStage` is still pending
    await runSpotifyViaPalette();
    expect(document.getElementById('stage-embed-slot')).toBeTruthy();
    await act(async () => {
      releasePendingYtVideo();
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(document.getElementById('stage-embed-slot')).toBeTruthy();
    expect(
      harness.geometryCalls[harness.geometryCalls.length - 1]?.stageMode
    ).toBe('embed');

    // 5. Round-7 `P1-17`: Reject `api.listSources(false)` AFTER first 251-source retry succeeds on 249 sources (2 unresolved)
    //    -> subsequent retry MUST send ONLY those 2 unresolved IDs (NEVER restoring all 251)!
    syncedBatches.length = 0;
    retryRound = 0;
    await act(async () => {
      openSourcesBtn.click();
      await new Promise((r) => setTimeout(r, 15));
    });
    await act(async()=>document.querySelector<HTMLButtonElement>('[data-testid="wizard-bulkTab"]')!.click());
    const opmlTa2 = document.getElementById('opml-csv-textarea') as HTMLTextAreaElement;
    const opmlTa2Key = Object.keys(opmlTa2).find((k) => k.startsWith('__reactProps$'))!;
    await act(async () => {
      opmlTa2.value = '<opml version="2.0"><body><outline xmlUrl="https://a.example/rss"/></body></opml>';
      (opmlTa2 as unknown as Record<string, { onChange?: (e: unknown) => void }>)[
        opmlTa2Key
      ]?.onChange?.({ target: opmlTa2, currentTarget: opmlTa2 });
      await Promise.resolve();
    });
    await act(async () => {
      (document.getElementById('sources-batch-import-btn') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 25));
    });
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'Escape' });
      await new Promise((r) => setTimeout(r, 15));
    });

    const origListSources = harness.api.listSources;
    harness.api.listSources = async () => {
      throw new Error('transient listSources refresh error');
    };
    const findImportRetryBtn = () =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent === '全部重试'
      );
    // Open issues drawer if closed
    if (!findImportRetryBtn()) {
      const pill = document.querySelector<HTMLButtonElement>('[data-testid=notifications-bell]')!;
      await act(async () => {
        pill.click();
        await new Promise((r) => setTimeout(r, 10));
      });
    }
    await act(async () => {
      findImportRetryBtn()!.click();
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(syncedBatches).toHaveLength(2);
    expect(syncedBatches[0]).toHaveLength(200);
    expect(syncedBatches[1]).toHaveLength(51);

    // Restore `listSources` and click retry again -> MUST retry ONLY `['src_fail_250', 'src_fail_251']`!
    harness.api.listSources = origListSources;
    retryRound = 1;
    await act(async () => {
      findImportRetryBtn()!.click();
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(syncedBatches).toHaveLength(3);
    expect(syncedBatches[2]).toEqual(['src_fail_250', 'src_fail_251']);

    // 6. Round-8 `P0-03` A & B: Unicode layout whitespace (`\u3000`, `\u00a0`) + literal `beta\n...[TRUNCATED]` on page 2!
    const r8PdfDir = makeTempDir('meridian-r8-unicode-trunc-');
    cleanupDirs.push(r8PdfDir);
    const mockDshR8 = path.join(r8PdfDir, 'mock-dsh-r8.mjs');
    const r8StdinLog = path.join(r8PdfDir, 'r8-stdin.jsonl');
    fs.writeFileSync(
      mockDshR8,
      `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) { fs.writeSync(1, '0.2.2-rc.5\\n'); process.exit(0); }
if (args.includes('--dump-config')) {
  const patchIdx = args.indexOf('--patch');
  fs.writeSync(1, fs.readFileSync(args[patchIdx + 1], 'utf8'));
  process.exit(0);
}
const stdinText = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(r8StdinLog)}, JSON.stringify({
  hasDelta: stdinText.includes('delta'),
  hasEpsilon: stdinText.includes('epsilon'),
  hasZeta: stdinText.includes('zeta'),
}) + '\\n');
const reply = 'Verified [p. 4], [p. 5], and [p. 6].';
fs.writeSync(1, JSON.stringify({ type: 'text', text: reply }) + '\\n');
fs.writeSync(1, JSON.stringify({ type: 'final', reason: { kind: 'completed' }, text: reply }) + '\\n');
process.exit(0);
`,
      { mode: 0o755 }
    );
    const dbR8Pdf = new MeridianDatabase(r8PdfDir);
    const r8Paper = dbR8Pdf.upsertItem({
      sourceId: null,
      platform: 'arxiv',
      canonicalExternalId: 'arxiv:2612.99998',
      partition: 'paper',
      venue: 'NSDI',
      title: 'Unicode Layout Whitespace and Literal Truncation Marker Paper',
      author: 'Systems Author',
      url: 'https://arxiv.org/abs/2612.99998',
      pdfUrl: 'https://arxiv.org/pdf/2612.99998.pdf',
      publishedAt: '2026-12-14T00:00:00.000Z',
      summaryText: 'Abstract',
      contentMd: 'Abstract',
    });
    const r8PdfFile = path.join(r8PdfDir, 'pdfs', `${'f'.repeat(64)}.pdf`);
    fs.mkdirSync(path.dirname(r8PdfFile), { recursive: true });
    fs.writeFileSync(r8PdfFile, '%PDF-1.4\n%%EOF\n');
    dbR8Pdf.savePaperExtraction(r8Paper.id, r8PdfFile, [
      { page: 1, text: 'alpha' },
      { page: 2, text: 'beta\n...[TRUNCATED]' },
      { page: 3, text: `${' '.repeat(1800)}gamma` },
      { page: 4, text: `${'\u3000'.repeat(1800)}delta` },
      { page: 5, text: `${'\u00a0'.repeat(1800)}epsilon` },
      { page: 6, text: 'zeta' },
    ]);
    dbR8Pdf.close();

    const prevBin8 = process.env.MERIDIAN_DSH_BIN;
    const prevHome8 = process.env.MERIDIAN_DSH_AUTH_HOME;
    const fakeHome8 = path.join(r8PdfDir, 'fake-home');
    fs.mkdirSync(path.join(fakeHome8, '.dsh'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome8, '.dsh', 'auth.json'), '{"token":"mock"}');
    process.env.MERIDIAN_DSH_BIN = mockDshR8;
    process.env.MERIDIAN_DSH_AUTH_HOME = fakeHome8;
    const r8Worker = new LedgerWorkerClient(workerEntry, r8PdfDir);
    try {
      const r8Sum = await r8Worker.call<{ item: FeedItem }>('summarizeItem', {
        itemId: r8Paper.id,
      });
      expect(r8Sum.item.aiGrounding?.suppliedPageNumbers).toEqual([1, 2, 3, 4, 5, 6]);
      expect(r8Sum.item.aiDigestMd).toContain('[p. 4]');
      expect(r8Sum.item.aiDigestMd).toContain('[p. 5]');
      expect(r8Sum.item.aiDigestMd).toContain('[p. 6]');
      const r8Log = JSON.parse(fs.readFileSync(r8StdinLog, 'utf8').trim()) as {
        hasDelta: boolean;
        hasEpsilon: boolean;
        hasZeta: boolean;
      };
      expect(r8Log).toEqual({ hasDelta: true, hasEpsilon: true, hasZeta: true });
    } finally {
      await r8Worker.shutdown();
      if (prevBin8 === undefined) delete process.env.MERIDIAN_DSH_BIN;
      else process.env.MERIDIAN_DSH_BIN = prevBin8;
      if (prevHome8 === undefined) delete process.env.MERIDIAN_DSH_AUTH_HOME;
      else process.env.MERIDIAN_DSH_AUTH_HOME = prevHome8;
    }

    // 7. Round-8 `P1-04` (filter-driven reader transition) & `P1-17` A & B (immediate initial import commit + generation-guarded refresh):
    // Close current video stage back to reader mode, ensure `videoItem` is starred while `groundedPaperAfterDigest` is unstarred (first in `all`):
    const closeBackBtn = document.querySelector<HTMLButtonElement>('[data-testid="read"]')!;
    if (closeBackBtn) {
      await act(async () => {
        closeBackBtn.click();
        await new Promise((r) => setTimeout(r, 15));
      });
    }
    const starredVideoB: FeedItem = {
      ...videoItem,
      id: 'yt_starred_video_b',
      title: 'Starred Video B',
      isStarred: true,
    };
    harness.itemsByPartition.all = [groundedPaperAfterDigest, starredVideoB];
    harness.api.listItems = async (filter) => {
      let rows = harness.itemsByPartition[filter.partition ?? 'all'] ?? [];
      if (filter.starredOnly) {
        rows = rows.filter((r) => r.isStarred);
      }
      return rows;
    };
    // Select first item (`groundedPaperAfterDigest`) in reader mode
    const firstCard = Array.from(document.querySelectorAll<HTMLButtonElement>('.stream-card'))[0]!;
    await act(async () => {
      firstCard.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    const navSeqBeforeFilter =
      (harness.geometryCalls[harness.geometryCalls.length - 1] as { navigationSeq?: number })
        ?.navigationSeq ?? 0;

    // Defer YouTube session sync, then toggle `星标` filter (`starredOnly`) so effective reader item changes to `Starred Video B`!
    let resolveDeferredYtSync!: () => void;
    harness.api.syncSessionSubscriptions = () =>
      new Promise((resolve) => {
        resolveDeferredYtSync = () =>
          resolve({
            platform: 'youtube',
            authenticated: false,
            loginStageOpened: true,
            failureKind: 'unauthenticated',
            imported: 0,
            updated: 0,
            skipped: 0,
            ambiguous: [],
            warnings: ['Please sign in'],
          });
      });

    // Start deferred session sync via Command Palette (`sync-bili` or `sync-spotify`)
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'k', ctrlKey: true });
      await new Promise((r) => setTimeout(r, 15));
    });
    const biliOpt = Array.from(document.querySelectorAll<HTMLElement>('.palette-item')).find((el) =>
      (el.textContent ?? '').includes('Bilibili')
    )!;
    await act(async () => {
      biliOpt.click();
      await new Promise((r) => setTimeout(r, 10));
    });

    // Click `仅星标` filter pill -> effective reader item transitions to `Starred Video B` -> `navigationSeq` MUST advance!
    const starredFilterBtn = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.filter-pill')
    ).find((b) => (b.textContent ?? '').includes('星标'))!;
    await act(async () => {
      starredFilterBtn.click();
      await new Promise((r) => setTimeout(r, 25));
    });
    const navSeqAfterFilter =
      (harness.geometryCalls[harness.geometryCalls.length - 1] as { navigationSeq?: number })
        ?.navigationSeq ?? 0;
    expect(navSeqAfterFilter).toBeGreaterThan(navSeqBeforeFilter);

    // Resolve deferred sync -> MUST NOT open `#stage-embed-slot` over `Starred Video B`!
    await act(async () => {
      resolveDeferredYtSync();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(document.getElementById('stage-embed-slot')).toBeNull();

    // `P1-17-A`: Initial `onImportOpmlOrCsv` commits narrowed `[B]` BEFORE `listSources(false)` resolves!
    let releaseSlowListSources!: () => void;
    harness.api.listSources = () =>
      new Promise((resolve) => {
        releaseSlowListSources = () => resolve([]);
      });
    harness.api.importOpmlOrCsv = async () => ({
      imported: 1,
      updated: 0,
      skipped: 0,
      totalParsed: 1,
      syncedOk: 0,
      syncFailed: 1,
      syncErrors: ['Immediate commit diagnostic before listSources resolves'],
      failedSourceIds: ['src_immediate_B'],
      unreadCounts: {
        all: 2,
        video: 1,
        podcast: 0,
        newsletter: 0,
        paper: 1,
        discovery: 0,
      },
    });
    await act(async () => {
      openSourcesBtn.click();
      await new Promise((r) => setTimeout(r, 15));
    });
    await act(async()=>document.querySelector<HTMLButtonElement>('[data-testid="wizard-bulkTab"]')!.click());
    const opmlTa3 = document.getElementById('opml-csv-textarea') as HTMLTextAreaElement;
    const opmlTa3Key = Object.keys(opmlTa3).find((k) => k.startsWith('__reactProps$'))!;
    await act(async () => {
      opmlTa3.value = '<opml version="2.0"><body><outline xmlUrl="https://b.example/rss"/></body></opml>';
      (opmlTa3 as unknown as Record<string, { onChange?: (e: unknown) => void }>)[
        opmlTa3Key
      ]?.onChange?.({ target: opmlTa3, currentTarget: opmlTa3 });
      await Promise.resolve();
    });
    await act(async () => {
      (document.getElementById('sources-batch-import-btn') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 15));
    });
    const showDiagnostics = async () => {
      if (!document.querySelector('[data-testid=notifications-popover]'))
        await act(async () =>
          document.querySelector<HTMLButtonElement>('[data-testid=notifications-bell]')!.click()
        );
    };
    await showDiagnostics();
    // While `listSources` is STILL pending, `'Immediate commit diagnostic before listSources resolves'` MUST already be visible!
    expect(document.body.textContent).toContain(
      'Immediate commit diagnostic before listSources resolves'
    );
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'Escape' });
    });
    await act(async () => {
      releaseSlowListSources();
      await new Promise((r) => setTimeout(r, 20));
      dispatchDomKeyDown(win, { key: 'Escape' });
      await new Promise((r) => setTimeout(r, 15));
    });

    // `P1-17-B`:
    // (a) Reference-counted `isSyncing`: clicking `重试同步` fans out BOTH `syncSources(['src_immediate_B'])` AND `sessionSync('spotify')`
    //     in parallel; when `sessionSync('spotify')` finishes first while `syncSources`'s `listSources` is still pending,
    //     `#rail-sync-all-btn` (`disabled={isSyncing}`) MUST stay `disabled === true` until `syncSources` also finishes!
    let resolveSlowRetryListSources!: () => void;
    let listSourcesCallIdx = 0;
    harness.api.listSources = () => {
      listSourcesCallIdx += 1;
      if (listSourcesCallIdx === 1) {
        return new Promise((resolve) => {
          resolveSlowRetryListSources = () => resolve([]);
        });
      }
      return Promise.resolve([]);
    };
    harness.api.syncSources = async (ids) => ({
      requested: ids.length,
      syncedOk: ids.length,
      syncFailed: 0,
      syncErrors: [],
      failedSourceIds: [],
      unreadCounts: {
        all: 2,
        video: 1,
        podcast: 0,
        newsletter: 0,
        paper: 1,
        discovery: 0,
      },
    });
    harness.api.syncSessionSubscriptions = async (plat) => ({
      platform: plat,
      authenticated: true,
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: [],
    });

    if (!findImportRetryBtn()) {
      const pill = document.querySelector<HTMLButtonElement>('[data-testid=notifications-bell]')!;
      await act(async () => {
        pill.click();
        await new Promise((r) => setTimeout(r, 10));
      });
    }
    const railSyncBtn = document.getElementById('rail-sync-all-btn') as HTMLButtonElement;
    expect(railSyncBtn.disabled).toBe(false);

    // Click `重试同步`: `sessionSync('spotify')` finishes in ~5ms (`listSourcesCallIdx === 2`), while `syncSources` is still awaiting `listSourcesCallIdx === 1`!
    await act(async () => {
      findImportRetryBtn()!.click();
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(railSyncBtn.disabled).toBe(true);

    // Now finish `syncSources`'s pending `listSourcesCallIdx === 1` -> `activeSyncOpsCountRef` reaches 0 -> `railSyncBtn.disabled === false`!
    await act(async () => {
      resolveSlowRetryListSources();
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(railSyncBtn.disabled).toBe(false);

    // (b) Per-group `opGen` supersession: launch Command Palette `sync-bili` #1 (held pending), then launch `sync-bili` #2 (`opGen 2`, clean `warnings: []`);
    //     when stale `sync-bili` #1 (`opGen 1`) later resolves with `'Stale Bilibili opGen 1 warning'`, it MUST NOT overwrite `opGen 2`!
    let resolveStaleBiliOp1!: () => void;
    let biliCallIdx = 0;
    harness.api.syncSessionSubscriptions = (plat) => {
      biliCallIdx += 1;
      if (biliCallIdx === 1) {
        return new Promise((resolve) => {
          resolveStaleBiliOp1 = () =>
            resolve({
              platform: plat,
              authenticated: true,
              imported: 0,
              updated: 0,
              skipped: 0,
              ambiguous: [],
              warnings: ['Stale Bilibili opGen 1 warning'],
            });
        });
      }
      return Promise.resolve({
        platform: plat,
        authenticated: true,
        imported: 1,
        updated: 0,
        skipped: 0,
        ambiguous: [],
        warnings: [],
      });
    };

    const triggerPaletteBili = async () => {
      await act(async () => {
        dispatchDomKeyDown(win, { key: 'k', ctrlKey: true });
        await new Promise((r) => setTimeout(r, 15));
      });
      const opt = Array.from(document.querySelectorAll<HTMLElement>('.palette-item')).find((el) =>
        (el.textContent ?? '').includes('Bilibili')
      )!;
      await act(async () => {
        opt.click();
        await new Promise((r) => setTimeout(r, 15));
      });
    };

    await triggerPaletteBili(); // Starts opGen 1 (held pending)
    expect(railSyncBtn.disabled).toBe(true);
    await triggerPaletteBili(); // Starts & finishes opGen 2 (`warnings: []`) while opGen 1 is still pending!
    expect(railSyncBtn.disabled).toBe(true);

    await act(async () => {
      resolveStaleBiliOp1();
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(railSyncBtn.disabled).toBe(false);
    expect(document.body.textContent).not.toContain('Stale Bilibili opGen 1 warning');

    // Changing a feed filter invalidates an in-flight login even if the selected item stays put.
    await act(async () => {
      dispatchDomKeyDown(win, { key: '4' });
      await new Promise((r) => setTimeout(r, 25));
    });
    const navSeqBeforeFeedFilter =
      harness.geometryCalls[harness.geometryCalls.length - 1]?.navigationSeq ?? 0;

    let resolveDeferredLogin!: () => void;
    harness.api.syncSessionSubscriptions = () =>
      new Promise((resolve) => {
        resolveDeferredLogin = () =>
          resolve({
            platform: 'bilibili',
            authenticated: false,
            loginStageOpened: true,
            failureKind: 'unauthenticated',
            imported: 0,
            updated: 0,
            skipped: 0,
            ambiguous: [],
            warnings: ['Please sign in Bilibili'],
          });
      });
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'k', ctrlKey: true });
      await new Promise((r) => setTimeout(r, 15));
    });
    const biliPaletteOpt2 = Array.from(document.querySelectorAll<HTMLElement>('.palette-item')).find(
      (el) => (el.textContent ?? '').includes('Bilibili')
    )!;
    await act(async () => {
      biliPaletteOpt2.click();
      await new Promise((r) => setTimeout(r, 10));
    });

    const unreadFilter = document.querySelector<HTMLButtonElement>('[data-testid="filter-unread"]')!;
    await act(async () => {
      unreadFilter.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    const navSeqAfterSameFeedFilter =
      harness.geometryCalls[harness.geometryCalls.length - 1]?.navigationSeq ?? 0;
    expect(navSeqAfterSameFeedFilter).toBeGreaterThan(navSeqBeforeFeedFilter);

    await act(async () => {
      resolveDeferredLogin();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(document.getElementById('stage-embed-slot')).toBeNull();
    expect(unreadFilter.getAttribute('aria-pressed')).toBe('true');
    const allFilter = document.querySelector<HTMLButtonElement>('[data-testid="filter-any"]')!;
    await act(async () => {
      allFilter.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    const navSeqAfterFeedFilter =
      harness.geometryCalls[harness.geometryCalls.length - 1]?.navigationSeq ?? 0;
    expect(navSeqAfterFeedFilter).toBeGreaterThan(navSeqAfterSameFeedFilter);

    // 8. Round-9 `P1-17`:
    //    (a) Mixed diagnostic batch retry (`Spotify session failure` + `syncAll feed failure`):
    //        clicking `重试同步` twice MUST execute BOTH `syncSessionSubscriptions('spotify')` AND `syncAllSources()` on EACH click!
    //    (b) Unresolved `importPayload` diagnostic MUST survive a clean `syncAllSources()` until the failed import itself succeeds!
    let syncAllInvocations = 0;
    let spotifyInvocations = 0;
    harness.api.syncAllSources = async () => {
      syncAllInvocations += 1;
      return {
        report: {
          seededSources: 0,
          syncedSources: 5,
          totalItems: 20,
          upsertedItems: 2,
          errors: syncAllInvocations <= 2 ? ['Feed sync transient HTTP 503'] : [],
        },
        unreadCounts: {
          all: 2,
          video: 1,
          podcast: 0,
          newsletter: 0,
          paper: 1,
          discovery: 0,
        },
      };
    };
    harness.api.syncSessionSubscriptions = async (plat) => {
      if (plat === 'spotify') spotifyInvocations += 1;
      return {
        platform: plat,
        authenticated: false,
        loginStageOpened: false,
        failureKind: 'invalid_surface',
        imported: 0,
        updated: 0,
        skipped: 0,
        ambiguous: [],
        warnings: ['Spotify grid still loading'],
      };
    };

    // Produce feed sync failure + Spotify session failure + unresolved `importPayload` failure:
    await act(async () => {
      railSyncBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(syncAllInvocations).toBe(1);

    await runSpotifyViaPalette();
    expect(spotifyInvocations).toBe(1);

    harness.api.importOpmlOrCsv = async () => {
      throw new Error('Malformed remote OPML payload');
    };
    await act(async () => {
      openSourcesBtn.click();
      await new Promise((r) => setTimeout(r, 15));
    });
    await act(async()=>document.querySelector<HTMLButtonElement>('[data-testid="wizard-bulkTab"]')!.click());
    const opmlTa4 = document.getElementById('opml-csv-textarea') as HTMLTextAreaElement;
    const opmlTa4Key = Object.keys(opmlTa4).find((k) => k.startsWith('__reactProps$'))!;
    await act(async () => {
      opmlTa4.value = '<opml version="2.0"><body><outline xmlUrl="https://unadmitted.example/rss"/></body></opml>';
      (opmlTa4 as unknown as Record<string, { onChange?: (e: unknown) => void }>)[
        opmlTa4Key
      ]?.onChange?.({ target: opmlTa4, currentTarget: opmlTa4 });
      await Promise.resolve();
    });
    await act(async () => {
      (document.getElementById('sources-batch-import-btn') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 20));
      dispatchDomKeyDown(win, { key: 'Escape' });
      await new Promise((r) => setTimeout(r, 15));
    });

    if (!findImportRetryBtn()) {
      const pill = document.querySelector<HTMLButtonElement>('[data-testid=notifications-bell]')!;
      await act(async () => {
        pill.click();
        await new Promise((r) => setTimeout(r, 10));
      });
    }

    // Retry Invocation #1: MUST run Spotify + feed sync (AND importPayload retry)!
    await act(async () => {
      findImportRetryBtn()!.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(spotifyInvocations).toBe(2);
    expect(syncAllInvocations).toBe(2);

    // Retry Invocation #2 (this time `syncAllSources` returns `errors: []`, while `importPayload` still fails):
    // BOTH Spotify AND `syncAllSources` run, AND unresolved `Malformed remote OPML payload` MUST STILL BE PRESERVED!
    await act(async () => {
      findImportRetryBtn()!.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(spotifyInvocations).toBe(3);
    expect(syncAllInvocations).toBe(3);
    await showDiagnostics();
    expect(document.body.textContent).toContain('Malformed remote OPML payload');

    // 9. Round-10 `P1-17`:
    //    (a) Unrelated Payload B succeeding MUST NOT remove Payload A's unresolved `Malformed remote OPML payload` failure!
    harness.api.importOpmlOrCsv = async (_fmt, body) => {
      if (body.includes('good-b.example')) {
        return {
          imported: 1,
          updated: 0,
          skipped: 0,
          totalParsed: 1,
          syncedOk: 1,
          syncFailed: 0,
          syncErrors: [],
          failedSourceIds: [],
          unreadCounts: {
            all: 2,
            video: 1,
            podcast: 0,
            newsletter: 0,
            paper: 1,
            discovery: 0,
          },
        };
      }
      throw new Error('Malformed remote OPML payload');
    };
    await act(async () => {
      openSourcesBtn.click();
      await new Promise((r) => setTimeout(r, 15));
    });
    await act(async()=>document.querySelector<HTMLButtonElement>('[data-testid="wizard-bulkTab"]')!.click());
    const opmlTa5 = document.getElementById('opml-csv-textarea') as HTMLTextAreaElement;
    const opmlTa5Key = Object.keys(opmlTa5).find((k) => k.startsWith('__reactProps$'))!;
    await act(async () => {
      opmlTa5.value = '<opml version="2.0"><body><outline xmlUrl="https://good-b.example/rss"/></body></opml>';
      (opmlTa5 as unknown as Record<string, { onChange?: (e: unknown) => void }>)[
        opmlTa5Key
      ]?.onChange?.({ target: opmlTa5, currentTarget: opmlTa5 });
      await Promise.resolve();
    });
    await act(async () => {
      (document.getElementById('sources-batch-import-btn') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 20));
      dispatchDomKeyDown(win, { key: 'Escape' });
      await new Promise((r) => setTimeout(r, 15));
    });
    await showDiagnostics();
    expect(document.body.textContent).toContain('Malformed remote OPML payload');

    //    (b) Concurrent completion race:
    //        - Payload A (`unadmitted.example`) is still failing (`importPayload`) AND `syncAll` fails;
    //        - Click `重试同步`: BOTH start; `syncAll` is held pending while Payload A now admits `'src_newly_admitted_A'`
    //          which fails initial sync (`New source A initial fetch failed`);
    //        - Earlier `syncAll` finishes with `errors: []` -> MUST NOT erase `'New source A initial fetch failed'`!
    harness.api.syncSessionSubscriptions = async (plat) => ({
      platform: plat,
      authenticated: true,
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: [],
    });
    harness.api.syncAllSources = async () => ({
      report: {
        seededSources: 0,
        syncedSources: 5,
        totalItems: 20,
        upsertedItems: 0,
        errors: ['Pre-race syncAll error'],
      },
      unreadCounts: {
        all: 2,
        video: 1,
        podcast: 0,
        newsletter: 0,
        paper: 1,
        discovery: 0,
      },
    });
    await act(async () => {
      railSyncBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    let finishOlderSyncAll!: () => void;
    harness.api.syncAllSources = () =>
      new Promise((resolve) => {
        finishOlderSyncAll = () =>
          resolve({
            report: {
              seededSources: 0,
              syncedSources: 5,
              totalItems: 20,
              upsertedItems: 0,
              errors: [],
            },
            unreadCounts: {
              all: 2,
              video: 1,
              podcast: 0,
              newsletter: 0,
              paper: 1,
              discovery: 0,
            },
          });
      });
    harness.api.importOpmlOrCsv = async () => ({
      imported: 1,
      updated: 0,
      skipped: 0,
      totalParsed: 1,
      syncedOk: 0,
      syncFailed: 1,
      syncErrors: ['New source A initial fetch failed'],
      failedSourceIds: ['src_newly_admitted_A'],
      unreadCounts: {
        all: 2,
        video: 1,
        podcast: 0,
        newsletter: 0,
        paper: 1,
        discovery: 0,
      },
    });

    if (!findImportRetryBtn()) {
      const pill = document.querySelector<HTMLButtonElement>('[data-testid=notifications-bell]')!;
      await act(async () => {
        pill.click();
        await new Promise((r) => setTimeout(r, 10));
      });
    }

    // Click `重试同步`: Payload A admits `'src_newly_admitted_A'` (with sync error), while `syncAllSources` is still pending!
    await act(async () => {
      findImportRetryBtn()!.click();
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(document.body.textContent).toContain('New source A initial fetch failed');

    // Now older `syncAllSources` completes cleanly (`errors: []`) -> `'New source A initial fetch failed'` MUST SURVIVE!
    await act(async () => {
      finishOlderSyncAll();
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(document.body.textContent).toContain('New source A initial fetch failed');
    expect(findImportRetryBtn()).toBeDefined();

    // Clicking `重试同步` now MUST target `['src_newly_admitted_A']`!
    let retriedSourceIdsAfterRace: string[] = [];
    harness.api.syncSources = async (ids) => {
      retriedSourceIdsAfterRace = [...ids];
      return {
        requested: ids.length,
        syncedOk: ids.length,
        syncFailed: 0,
        syncErrors: [],
        failedSourceIds: [],
        unreadCounts: {
          all: 2,
          video: 1,
          podcast: 0,
          newsletter: 0,
          paper: 1,
          discovery: 0,
        },
      };
    };
    await act(async () => {
      findImportRetryBtn()!.click();
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(retriedSourceIdsAfterRace).toEqual(['src_newly_admitted_A']);

    // 10. Round-11 `P1-17`: Submitting 9 distinct failing OPML payloads MUST NOT evict the 1st unresolved retry target!
    // First clear existing unresolved payload by letting `importOpmlOrCsv` succeed once on `重试同步`:
    harness.api.importOpmlOrCsv = async () => ({
      imported: 1,
      updated: 0,
      skipped: 0,
      totalParsed: 1,
      syncedOk: 1,
      syncFailed: 0,
      syncErrors: [],
      failedSourceIds: [],
      unreadCounts: {
        all: 2,
        video: 1,
        podcast: 0,
        newsletter: 0,
        paper: 1,
        discovery: 0,
      },
    });
    if (findImportRetryBtn()) {
      await act(async () => {
        findImportRetryBtn()!.click();
        await new Promise((r) => setTimeout(r, 25));
      });
    }

    // Now submit 9 distinct failing OPML payloads (`payload-1` .. `payload-9`) via `SourcesImportModal`:
    harness.api.importOpmlOrCsv = async (_fmt, content) => {
      throw new Error(`Failed ${content.slice(0, 48)}`);
    };
    await act(async () => {
      openSourcesBtn.click();
      await new Promise((r) => setTimeout(r, 15));
    });
    await act(async()=>document.querySelector<HTMLButtonElement>('[data-testid="wizard-bulkTab"]')!.click());
    for (let idx = 1; idx <= 9; idx += 1) {
      const ta = document.getElementById('opml-csv-textarea') as HTMLTextAreaElement;
      const taKey = Object.keys(ta).find((k) => k.startsWith('__reactProps$'))!;
      const payloadXml = `<opml version="2.0"><body><outline xmlUrl="https://payload-${idx}.example/rss"/></body></opml>`;
      await act(async () => {
        ta.value = payloadXml;
        (ta as unknown as Record<string, { onChange?: (e: unknown) => void }>)[taKey]?.onChange?.({
          target: ta,
          currentTarget: ta,
        });
        await Promise.resolve();
      });
      await act(async () => {
        (document.getElementById('sources-batch-import-btn') as HTMLButtonElement).click();
        await new Promise((r) => setTimeout(r, 10));
      });
    }
    await act(async () => {
      dispatchDomKeyDown(win, { key: 'Escape' });
      await new Promise((r) => setTimeout(r, 15));
    });

    const retriedNinePayloads: string[] = [];
    harness.api.importOpmlOrCsv = async (_fmt, content) => {
      retriedNinePayloads.push(content);
      return {
        imported: 1,
        updated: 0,
        skipped: 0,
        totalParsed: 1,
        syncedOk: 1,
        syncFailed: 0,
        syncErrors: [],
        failedSourceIds: [],
        unreadCounts: {
          all: 2,
          video: 1,
          podcast: 0,
          newsletter: 0,
          paper: 1,
          discovery: 0,
        },
      };
    };

    if (!findImportRetryBtn()) {
      const pill = document.querySelector<HTMLButtonElement>('[data-testid=notifications-bell]')!;
      await act(async () => {
        pill.click();
        await new Promise((r) => setTimeout(r, 10));
      });
    }
    await act(async () => {
      findImportRetryBtn()!.click();
      await new Promise((r) => setTimeout(r, 35));
    });
    expect(retriedNinePayloads).toHaveLength(9);
    expect(retriedNinePayloads.some((p) => p.includes('payload-1.example'))).toBe(true);
    expect(retriedNinePayloads.some((p) => p.includes('payload-9.example'))).toBe(true);

    // Round-13 `P1-17` P2: Diagnostic messages with duplicate trimmed strings deduplicate cleanly (8 distinct out of 9 raw)!
    harness.api.syncAllSources = async () => ({
      report: {
        seededSources: 0,
        syncedSources: 0,
        totalItems: 20,
        upsertedItems: 0,
        errors: [
          '  Feed timeout on source 1  ',
          'Feed timeout on source 1',
          'HTTP 502 on source 2',
          'Invalid XML on source 3',
          'Rate limited on source 4',
          'TLS handshake timeout on source 5',
          'DNS NXDOMAIN on source 6',
          'Empty Atom feed on source 7',
          'Redirect blocked on source 8',
        ],
      },
      unreadCounts: {
        all: 2,
        video: 1,
        podcast: 0,
        newsletter: 0,
        paper: 1,
        discovery: 0,
      },
    });
    await act(async () => {
      railSyncBtn.click();
      await new Promise((r) => setTimeout(r, 35));
    });
    const dedupPill = document.querySelector<HTMLButtonElement>('[data-testid=notifications-bell]');
    expect(dedupPill?.title).toBe('8 条同步提示');
  });
});
