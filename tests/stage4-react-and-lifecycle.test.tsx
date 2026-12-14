import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';
import { parseHTML } from 'linkedom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { TelegramCredentialVault } from '../src/bridges/telegram-adapter.js';
import { MeridianDatabase } from '../src/core/database.js';
import { LedgerWorkerClient } from '../src/core/ledger-client.js';
import type {
  DshUiProgressPayload,
  GlobalShortcutAction,
  MeridianBridgeApi,
  StageStateSnapshotPayload,
} from '../src/shared/ipc-contract.js';
import type {
  BridgeHealth,
  CopilotMessage,
  DiscoverySettings,
  FeedItem,
  MessagePlatform,
  MessageRecord,
  PartitionId,
  WorkbenchSettings,
} from '../src/shared/types.js';

function makeTempDir(prefix: string): string {
  const base =
    process.env.MERIDIAN_TMP_DIR ?? (fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir());
  return fs.mkdtempSync(path.join(base, prefix));
}

function setupLinkedomGlobals(viewportWidth = 1440) {
  const dom = parseHTML(
    '<!doctype html><html lang="zh-CN" data-theme="dark"><body><div id="root"></div></body></html>'
  );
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

function createBaseMockBridge() {
  const incomingListeners = new Set<
    (p: { record: MessageRecord; unreadCounts?: Record<PartitionId, number> }) => void
  >();
  const stageListeners = new Set<(s: StageStateSnapshotPayload) => void>();
  const shortcutListeners = new Set<(a: GlobalShortcutAction) => void>();
  const progressListeners = new Set<(p: DshUiProgressPayload) => void>();
  const healthListeners = new Set<(h: Record<MessagePlatform, BridgeHealth>) => void>();

  let currentStage: StageStateSnapshotPayload = {
    activeTarget: null,
    currentUrl: null,
    isLoading: false,
    lastBlockedUrl: null,
    visible: false,
    embeddedFocused: false,
  };

  let settings: WorkbenchSettings = {
    theme: 'dark',
    dshProvider: 'deepseek-account',
    dshModel: 'deepseek-flash',
    imCloudAiConsent: false,
    whatsappSidecarEnabled: false,
    whatsappSidecarUrl: 'http://127.0.0.1:18440',
    telegramPublicChannels: ['telegram'],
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
  }> = [];

  const itemsByPartition: Record<string, FeedItem[]> = {
    all: [],
    video: [],
    podcast: [],
    newsletter: [],
    paper: [],
    discovery: [],
  };
  let messagesList: MessageRecord[] = [];

  const api: MeridianBridgeApi = {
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
        messages: 2,
      },
      settings,
      discoverySettings,
      bridgeHealth: {
        wechat: {
          platform: 'wechat',
          bridgeType: 'dbus_passive',
          state: 'active',
          detail: 'D-Bus active',
          capturedCount: 1,
          lastEventAt: null,
        },
        telegram: {
          platform: 'telegram',
          bridgeType: 'telegram_public_web',
          state: 'active',
          detail: 'TG active',
          capturedCount: 1,
          lastEventAt: null,
        },
        whatsapp: {
          platform: 'whatsapp',
          bridgeType: 'dbus_passive',
          state: 'active',
          detail: 'WA active',
          capturedCount: 0,
          lastEventAt: null,
        },
      },
      telegramVault: {
        configured: true,
        mode: 'bot',
        keyringAvailable: true,
        backend: 'kwallet6',
        allowedChatId: '987654321',
        botId: '123456789',
      },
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
      unreadCounts: { all: 0, video: 0, podcast: 0, newsletter: 0, paper: 0, discovery: 0, messages: 0 },
    }),
    syncAllSources: async () => ({
      report: {
        seededSources: 0,
        syncedSources: 5,
        totalItems: 18,
        upsertedItems: 4,
        errors: ['bilibili: HTTP 412 rate limited'],
      },
      unreadCounts: { all: 4, video: 1, podcast: 1, newsletter: 1, paper: 1, discovery: 0, messages: 0 },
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
      source: {} as never,
      unreadCounts: { all: 0, video: 0, podcast: 0, newsletter: 0, paper: 0, discovery: 0, messages: 0 },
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
      unreadCounts: { all: 2, video: 0, podcast: 1, newsletter: 1, paper: 0, discovery: 0, messages: 0 },
    }),
    toggleItemStar: async (id) => ({
      item: itemsByPartition.all.find((x) => x.id === id) ?? null,
    }),
    summarizeItem: async (id) => ({
      item: itemsByPartition.all.find((x) => x.id === id) ?? null,
    }),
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
    listMessages: async () => messagesList,
    markMessageRead: async (id) => ({
      message: messagesList.find((m) => m.id === id) ?? null,
      unreadCounts: { all: 0, video: 0, podcast: 0, newsletter: 0, paper: 0, discovery: 0, messages: 1 },
    }),
    triageMessage: async (id) => ({
      message: messagesList.find((m) => m.id === id) ?? null,
      unreadCounts: { all: 0, video: 0, podcast: 0, newsletter: 0, paper: 0, discovery: 0, messages: 0 },
    }),
    getBridgeHealth: async () => ({} as never),
    triggerDbusSelfTest: async () => ({ dispatched: true, method: 'gdbus', detail: 'ok' }),
    copyDraftAndFocus: async () => ({ copied: true, windowFocused: false, toastMessage: 'copied' }),
    syncTelegramNow: async () => ({ syncedChannels: 1, ingestedMessages: 0, errors: [] }),
    getTelegramVaultStatus: async () => ({
      configured: true,
      mode: 'bot',
      keyringAvailable: true,
      backend: 'kwallet6',
      allowedChatId: '987654321',
      botId: '123456789',
    }),
    saveTelegramVault: async () => ({
      configured: true,
      mode: 'bot',
      keyringAvailable: true,
      backend: 'kwallet6',
      allowedChatId: '987654321',
      botId: '123456789',
    }),
    clearTelegramVault: async () => ({
      configured: false,
      mode: 'none',
      keyringAvailable: true,
      backend: 'kwallet6',
      allowedChatId: null,
      botId: null,
    }),
    sendTelegramBotReply: async () => ({ messageId: '777' }),
    sendWhatsAppReply: async () => ({
      ok: true,
      delivery: 'http_remote_confirmed',
      remoteConfirmed: true,
    }),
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
    loadEmbeddedStage: async (target, targetUrl) => {
      currentStage = {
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
    syncStageGeometry: async (payload) => {
      geometryCalls.push({
        stageMode: payload.stageMode,
        activeTarget: payload.activeTarget,
        occlusionCount: payload.occlusionCount,
        visible: payload.rect.visible && payload.stageMode === 'embed' && payload.occlusionCount === 0,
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
    closeEmbeddedStage: async () => {
      currentStage = {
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
    onBridgeHealth: (l) => {
      healthListeners.add(l);
      return () => healthListeners.delete(l);
    },
    onIncomingMessage: (l) => {
      incomingListeners.add(l);
      return () => incomingListeners.delete(l);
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
    setMessages: (m: MessageRecord[]) => {
      messagesList = m;
    },
    emitIncomingMessage: (record: MessageRecord) => {
      for (const l of incomingListeners) l({ record });
    },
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

describe('Stage 4 — Production React Workbench Lifecycle, Provenance, Messaging & Worker Integration', () => {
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

  it('mounts at 1280px compact viewport without blocking drawer (P2-01), supports empty-stream sign-in stage (P1-06), toggles native mode with b while unfocused (P1-23), and closes native stage on partition switch (P1-05)', async () => {
    const { win, document } = setupLinkedomGlobals(1280);
    const harness = createBaseMockBridge();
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
      (b.textContent ?? '').includes('导入或登录订阅')
    );
    expect(openImportBtn).toBeDefined();
    await act(async () => {
      openImportBtn!.click();
    });

    const syncBiliBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('同步 B 站已登录关注')
    );
    expect(syncBiliBtn).toBeDefined();
    await act(async () => {
      syncBiliBtn!.click();
    });

    // Even with zero podcast items, the authentication stage mounts `#stage-embed-slot`!
    expect(document.getElementById('stage-embed-slot')).not.toBeNull();
    expect(document.body.textContent).toContain('正在登录 BILIBILI 持久化会话');
  });

  it('prevents stale Discovery & Copilot responses from overwriting switched selections (P1-18), enforces nested overlay Escape/IME order & Command Palette focus sync (P1-24..P1-26)', async () => {
    const { win, document } = setupLinkedomGlobals(1440);
    const harness = createBaseMockBridge();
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
          messages: 0,
        },
      });
    });
    expect(document.body.textContent).toContain('Video Context Item');
    expect(document.body.textContent).not.toContain('STALE DISCOVERY ITEM');

    // 3. Nested overlays: open Settings, open Command Palette on top (`Ctrl+K`), test composing Escape (`keyCode: 229`) vs real Escape (`P1-24`, `P1-25`)
    const settingsBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.getAttribute('title') ?? '').includes('工作台与隐私安全设置')
    )!;
    await act(async () => {
      settingsBtn.click();
    });
    expect(document.querySelector('[aria-label="工作台与隐私安全设置"]')).not.toBeNull();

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
    ).find((b) => (b.textContent ?? '').includes('播客电台'))!;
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
    expect(document.querySelector('[aria-label="工作台与隐私安全设置"]')).not.toBeNull();
  });

  it('verifies provenance grounding after PDF extraction (P0-03, P1-20, P1-22), arXiv venue filters (P1-21), verified Telegram reply destination & filtered incoming messages (P0-02, P1-27), and worker Copilot purge cancellation (P1-19)', async () => {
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

    // Render in real `<App />` with `settings.dshModel = 'deepseek-v4-pro'` (`P1-20`, `P0-03`, `P1-22`, `P0-02`, `P1-27`)
    const { win, document } = setupLinkedomGlobals(1440);
    const harness = createBaseMockBridge();
    await harness.api.saveWorkbenchSettings({ dshModel: 'deepseek-v4-pro' });
    harness.itemsByPartition.paper = [afterPdfItem];
    harness.itemsByPartition.all = [afterPdfItem];

    const publicTgPost: MessageRecord = {
      id: 'msg_tg_pub',
      platform: 'telegram',
      bridgeType: 'telegram_public_web',
      threadName: '@telegram',
      senderName: 'Telegram Public',
      body: 'Public channel post without bot chat binding',
      isRedacted: false,
      receivedAt: '2026-12-13T12:00:00.000Z',
      isUnread: true,
      priority: 'normal',
      aiSummary: null,
      aiDraftReply: 'Draft reply',
      aiProvenance: 'none',
      dedupeKey: 'tg:pub:1',
      meta: { channelHandle: 'telegram', postId: '1' },
    };
    const verifiedBotMsg: MessageRecord = {
      id: 'msg_tg_bot',
      platform: 'telegram',
      bridgeType: 'telegram_bot_api',
      threadName: 'Research Bot',
      senderName: 'Leo',
      body: 'Private bot message',
      isRedacted: false,
      receivedAt: '2026-12-13T11:00:00.000Z',
      isUnread: true,
      priority: 'normal',
      aiSummary: null,
      aiDraftReply: 'Bot reply',
      aiProvenance: 'none',
      dedupeKey: 'tg:bot:987654321/88',
      meta: { chatId: '987654321', botId: '123456789' },
    };
    const wechatMsg: MessageRecord = {
      id: 'msg_wx_1',
      platform: 'wechat',
      bridgeType: 'dbus_passive',
      threadName: 'Systems Lab',
      senderName: 'Colleague',
      body: 'WeChat message',
      isRedacted: false,
      receivedAt: '2026-12-13T13:00:00.000Z',
      isUnread: true,
      priority: 'normal',
      aiSummary: null,
      aiDraftReply: null,
      aiProvenance: 'none',
      dedupeKey: 'wx:1',
      meta: {},
    };
    harness.setMessages([wechatMsg, publicTgPost, verifiedBotMsg]);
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
    // 2. Historical Flash digest still displays `DSH Live · V4.1-Flash` despite active model being V4-Pro (`P1-20`)
    expect(document.body.textContent).toContain('DSH Live · V4.1-Flash');
    // 3. Stale abstract digest after PDF extraction is explicitly flagged & has ZERO PDF jump buttons (`P0-03`, `P1-22`)
    expect(document.body.textContent).toContain('生成于全文提取前 (Abstract-Only 基准)');
    expect(document.querySelectorAll('.digest-callout .transcript-seek-btn')).toHaveLength(0);

    // Switch to Messages (`7`):
    await act(async () => {
      dispatchDomKeyDown(win, { key: '7' });
    });
    // Select WeChat filter pill -> emit incoming Telegram message -> WeChat stream MUST NOT show Telegram (`P1-27`)
    const wxFilterPill = Array.from(document.querySelectorAll<HTMLButtonElement>('.filter-pill')).find(
      (b) => b.textContent === 'WeChat'
    )!;
    await act(async () => {
      wxFilterPill.click();
    });
    await act(async () => {
      harness.emitIncomingMessage({
        ...publicTgPost,
        id: 'msg_tg_live_new',
        body: 'LIVE TELEGRAM SHOULD NOT APPEAR IN WECHAT FILTER',
        dedupeKey: 'tg:pub:999',
      });
    });
    expect(document.querySelector('.stream-list')?.textContent).not.toContain(
      'LIVE TELEGRAM SHOULD NOT APPEAR IN WECHAT FILTER'
    );

    // Switch filter to Telegram: select public channel post -> direct Bot send button MUST BE ABSENT (`P0-02`)!
    const tgFilterPill = Array.from(document.querySelectorAll<HTMLButtonElement>('.filter-pill')).find(
      (b) => b.textContent === 'Telegram'
    )!;
    await act(async () => {
      tgFilterPill.click();
    });
    const pubCard = Array.from(document.querySelectorAll<HTMLButtonElement>('.stream-card')).find(
      (b) => (b.textContent ?? '').includes('Public channel post')
    )!;
    await act(async () => {
      pubCard.click();
    });
    expect(document.body.textContent).not.toContain('经已验证 Bot 发送至会话');

    // Select verified Bot API message -> direct Bot send button IS rendered with destination chat_id!
    const botCard = Array.from(document.querySelectorAll<HTMLButtonElement>('.stream-card')).find(
      (b) => (b.textContent ?? '').includes('Private bot message')
    )!;
    await act(async () => {
      botCard.click();
    });
    expect(document.body.textContent).toContain('经已验证 Bot 发送至会话 987654321');

    // Real TelegramCredentialVault public destination metadata check
    const vault = new TelegramCredentialVault(path.join(tmpDir, 'vault'), {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'kwallet6',
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    });
    vault.saveCredentials({
      mode: 'bot',
      botToken: '123456789:AAHfiqksKZ8WmR2z9pL1xQvB4nM7cK0jT12',
      allowedChatId: '987654321',
    });
    expect(vault.getPublicDestinationInfo()).toEqual({
      allowedChatId: '987654321',
      botId: '123456789',
    });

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

  it('verifies Round-3 React regressions: isolated renderer bulk import without Buffer, PDF replacement provenance, AST citation anti-forgery, pending Copilot switch, stale filter closure, nested drawer focus, roving palette arrows, and missing botId guard (P0-R2-01, P0-02, P0-03, P1-18, P1-22, P1-24, P1-26, P1-30, P2-03, P2-05)', async () => {
    const { win, document } = setupLinkedomGlobals(1280);
    const harness = createBaseMockBridge();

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

    const missingBotIdMsg: MessageRecord = {
      id: 'msg_bot_missing_botid',
      platform: 'telegram',
      bridgeType: 'telegram_bot_api',
      threadName: 'Private Chat',
      senderName: 'Alice',
      body: 'Message lacking botId metadata',
      isRedacted: false,
      receivedAt: '2026-12-13T14:00:00.000Z',
      isUnread: true,
      priority: 'normal',
      aiSummary: null,
      aiDraftReply: 'Draft',
      aiProvenance: 'none',
      dedupeKey: 'tg:bot:987654321/no-botid',
      meta: { chatId: '987654321' },
    };
    harness.setMessages([missingBotIdMsg]);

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
          unreadCounts: { all: 3, video: 0, podcast: 1, newsletter: 0, paper: 2, discovery: 0, messages: 1 },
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
        unreadCounts: { all: 4, video: 1, podcast: 1, newsletter: 0, paper: 2, discovery: 0, messages: 1 },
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
    articleRoot.unmount();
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
    const selectedStreamCard = document.querySelector<HTMLButtonElement>('.stream-card.selected');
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
    const extractBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      (b.textContent ?? '').includes('提取 PDF 全文')
    );
    if (extractBtn) {
      await act(async () => {
        extractBtn.click();
      });
    } else {
      // Trigger update directly via re-fetching PDF if already extracted
      const res = await harness.api.fetchAndExtractPaperPdf(paperA.id);
      expect(res.item?.localPdfPath).toBe('/tmp/pdf-rev-b.pdf');
      // Force reload via venue toggle All -> OSDI -> All
      const filterPills = Array.from(document.querySelectorAll<HTMLButtonElement>('.filter-pill'));
      const osdiPill = filterPills.find((b) => b.textContent === 'OSDI')!;
      const allPill = filterPills.find((b) => b.textContent === '全部论文')!;
      await act(async () => {
        osdiPill.click();
      });
      await act(async () => {
        allPill.click();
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
            unreadCounts: { all: 3, video: 0, podcast: 1, newsletter: 0, paper: 2, discovery: 0, messages: 1 },
          });
      });
    const refreshBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => (b.textContent ?? '').includes('刷新全部订阅')
    )!;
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

    // 7. `P0-02`: Switch to Messages (`7`) -> `telegram_bot_api` record missing `meta.botId` MUST NOT enable direct Bot send!
    await act(async () => {
      dispatchDomKeyDown(win, { key: '7' });
    });
    expect(document.body.textContent).toContain('Message lacking botId metadata');
    expect(document.body.textContent).not.toContain('经已验证 Bot 发送至会话');

    // 8. `P0-R2-01` & `P2-05`: Execute bulk OPML & CSV submissions with `globalThis.Buffer = undefined`!
    const savedBuffer = (globalThis as Record<string, unknown>).Buffer;
    (globalThis as Record<string, unknown>).Buffer = undefined;
    try {
      const openSourcesBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => (b.textContent ?? '').includes('订阅接入与同步')
      )!;
      await act(async () => {
        openSourcesBtn.click();
      });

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

  it('verifies Round-4 end-to-end regressions: worker->SQLite->React 20-page blank-page digest provenance, obsolete stage rejection race, invalid Spotify surface preservation, per-diagnostic Telegram/session retry & clearing, item-scoped DSH progress, nested #setting-dsh-model focus restoration, pointer+keyboard palette sync, and combined PDF failure feedback (P0-03, P1-04, P1-05, P1-17, P1-18, P1-24, P1-26, P2-03)', async () => {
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
  process.stdout.write('0.2.2-rc.5\\n');
  process.exit(0);
}
if (args.includes('--dump-config')) {
  const patchIdx = args.indexOf('--patch');
  const patchFile = patchIdx >= 0 ? args[patchIdx + 1] : '';
  process.stdout.write(fs.readFileSync(patchFile, 'utf8'));
  process.exit(0);
}
const promptText = fs.readFileSync(0, 'utf8');
const pageBlocks = (promptText.match(/\\[PAGE \\d+\\]/g) || []);
fs.writeFileSync(${JSON.stringify(promptLogPath)}, JSON.stringify(pageBlocks));
const reply = 'Core result [p. 1], unsupplied [p. 18], and blank [p. 19].';
process.stdout.write(JSON.stringify({ type: 'text', text: reply }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'final', reason: { kind: 'completed' }, text: reply }) + '\\n');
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
    const harness = createBaseMockBridge();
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
    const combinedBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      (b.textContent ?? '').includes('提取 PDF 并生成全文拆解')
    )!;
    await act(async () => {
      combinedBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(document.querySelector('.toast-banner')?.textContent).toContain('摘要生成失败: DSH 沙箱连接中断');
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
      (b) => (b.textContent ?? '').includes('DSH 深度摘要')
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
        activeTarget: 'pdf',
        currentUrl: targetUrl,
        isLoading: false,
        lastBlockedUrl: null,
        visible: true,
        embeddedFocused: false,
      });
    };

    const embedTabBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      (b.textContent ?? '').includes('内嵌无痕原版 PDF')
    )!;
    const readerTabBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      (b.textContent ?? '').includes('学术导读与页级拆解')
    )!;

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
    ).find((b) => (b.textContent ?? '').includes('同步 Spotify 播客'))!;
    await act(async () => {
      syncSpotifyOpt.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    // PDF stage MUST still own `#stage-embed-slot` (`meridian-pdf-ephemeral`, NOT `persist:meridian-media`)!
    expect(document.getElementById('stage-embed-slot')).toBeTruthy();
    expect(document.body.textContent).toContain('meridian-pdf-ephemeral');
    expect(document.body.textContent).toContain('1 条同步提示');

    // 5. `P1-17`: Retry Spotify warning -> clean retry clears diagnostic banner; then Telegram error routes `重试同步` to `syncTelegramNow`
    const issuesPill = Array.from(document.querySelectorAll<HTMLButtonElement>('.filter-pill')).find(
      (b) => (b.textContent ?? '').includes('条同步提示')
    )!;
    await act(async () => {
      issuesPill.click();
    });
    const retryDiagBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent === '重试同步'
    )!;
    await act(async () => {
      retryDiagBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(spotifySyncCount).toBe(2);
    expect(document.body.textContent).not.toContain('条同步提示');

    let tgSyncCalls = 0;
    let generalSyncCalls = 0;
    harness.api.syncAllSources = async () => {
      generalSyncCalls += 1;
      return {
        report: { seededSources: 0, syncedSources: 1, totalItems: 4, upsertedItems: 0, errors: [] },
        unreadCounts: { all: 4, video: 1, podcast: 0, newsletter: 0, paper: 3, discovery: 0, messages: 0 },
      };
    };
    harness.api.syncTelegramNow = async () => {
      tgSyncCalls += 1;
      return {
        syncedChannels: 1,
        ingestedMessages: 0,
        errors: tgSyncCalls === 1 ? ['Telegram 频道连接超时'] : [],
      };
    };

    await act(async () => {
      dispatchDomKeyDown(win, { key: '7' });
      await new Promise((r) => setTimeout(r, 15));
    });
    const tgSyncBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      (b.textContent ?? '').includes('同步 Telegram')
    )!;
    await act(async () => {
      tgSyncBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(tgSyncCalls).toBe(1);
    expect(document.body.textContent).toContain('1 条同步提示');

    const tgIssuesPill = Array.from(document.querySelectorAll<HTMLButtonElement>('.filter-pill')).find(
      (b) => (b.textContent ?? '').includes('条同步提示')
    )!;
    await act(async () => {
      tgIssuesPill.click();
    });
    const tgRetryBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent === '重试同步'
    )!;
    await act(async () => {
      tgRetryBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(tgSyncCalls).toBe(2);
    expect(generalSyncCalls).toBe(0);
    expect(document.body.textContent).not.toContain('条同步提示');

    // 6. `P1-24` & `P1-26`: Open Settings -> focus `#setting-dsh-model` -> open Command Palette (`Ctrl+K`) -> mixed pointer hover on `#palette-opt-3` syncs DOM focus -> Escape restores `#setting-dsh-model`!
    const settingsBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      (b.textContent ?? '').includes('设置与密钥保险箱')
    )!;
    await act(async () => {
      settingsBtn.focus();
      settingsBtn.click();
      await new Promise((r) => setTimeout(r, 15));
    });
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
  });
});
