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
  (globalThis as Record<string, unknown>).HTMLTextAreaElement =
    (dom as unknown as Record<string, unknown>).HTMLTextAreaElement ?? dom.HTMLElement;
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

    await act(async () => {
      dispatchDomKeyDown(win, { key: 'b' });
    });
    expect(document.getElementById('stage-embed-slot')).not.toBeNull();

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
});
