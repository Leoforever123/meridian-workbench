import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type BrowserWindow, app } from 'electron';
import type { BridgeManager } from '../bridges/bridge-manager.js';
import type { LedgerWorkerClient } from '../core/ledger-client.js';
import type { MediaViewsManager } from './media-views.js';

export interface VisualGateContext {
  win: BrowserWindow;
  mediaViews: MediaViewsManager;
  ledgerClient: LedgerWorkerClient;
  bridgeManager: BridgeManager;
  dataDir: string;
  pdfCacheDir: string;
  outDir: string;
}

/**
 * Generates a valid, self-contained 2-page PDF 1.4 binary so Chromium's built-in PDFium viewer
 * renders real vector typography over `meridian-pdf://local/<sha256>.pdf` with zero network I/O.
 */
function buildMinimalTwoPagePdfBytes(): Buffer {
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    (() => {
      const stream =
        'BT /F1 20 Tf 56 720 Td (USENIX OSDI Systems Monograph - Page 1) Tj ' +
        '0 -32 Td /F1 12 Tf (Zero-Copy eBPF Scheduler & Local-First Sovereign Ledger) Tj ' +
        '0 -22 Td (Verified by Meridian Ephemeral Cookie-Free PDFium Sandbox.) Tj ET';
      return `5 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj\n`;
    })(),
    '6 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 7 0 R >>\nendobj\n',
    (() => {
      const stream =
        'BT /F1 20 Tf 56 720 Td (USENIX OSDI Systems Monograph - Page 2) Tj ' +
        '0 -32 Td /F1 12 Tf (Section 4: Evaluation - 99th Percentile Tail Latency < 1.2 ms) Tj ET';
      return `7 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj\n`;
    })(),
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefStart = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function capturePng(
  win: BrowserWindow,
  outDir: string,
  filename: string
): Promise<{ filename: string; bytes: number; width: number; height: number }> {
  await sleep(180);
  const img = await Promise.race([
    win.webContents.capturePage(),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`capturePage timed out for ${filename}`)), 10_000)
    ),
  ]);
  const size = img.getSize();
  const pngBuf = img.toPNG();
  const fullPath = path.join(outDir, filename);
  fs.writeFileSync(fullPath, pngBuf);
  return { filename, bytes: pngBuf.length, width: size.width, height: size.height };
}

const COMPUTED_STYLE_AUDIT_SCRIPT = `
(() => {
  function parseRgba(str) {
    if (!str || str === 'transparent') return [0, 0, 0, 0];
    const m = str.match(/rgba?\\(\\s*([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:[,/\\s]+([\\d.]+))?\\s*\\)/i);
    if (!m) return [0, 0, 0, 0];
    return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
  }
  function composite(fg, bg) {
    const a = fg[3] + bg[3] * (1 - fg[3]);
    if (a <= 0) return [0, 0, 0, 0];
    return [
      (fg[0] * fg[3] + bg[0] * bg[3] * (1 - fg[3])) / a,
      (fg[1] * fg[3] + bg[1] * bg[3] * (1 - fg[3])) / a,
      (fg[2] * fg[3] + bg[2] * bg[3] * (1 - fg[3])) / a,
      a,
    ];
  }
  function effectiveBg(el) {
    const chain = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      chain.unshift(parseRgba(getComputedStyle(cur).backgroundColor));
      cur = cur.parentElement;
    }
    const rootBg = parseRgba(getComputedStyle(document.body).backgroundColor);
    let acc = rootBg[3] > 0 ? rootBg : [12, 13, 16, 1];
    for (const c of chain) {
      if (c[3] > 0) acc = composite(c, acc);
    }
    return acc;
  }
  function relLum(rgb) {
    const chan = rgb.slice(0, 3).map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * chan[0] + 0.7152 * chan[1] + 0.0722 * chan[2];
  }
  function contrastRatio(fgRgba, bgRgb) {
    const blended = fgRgba[3] < 1 ? composite(fgRgba, bgRgb) : fgRgba;
    const l1 = relLum(blended);
    const l2 = relLum(bgRgb);
    return Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2));
  }
  function auditSelector(label, sel, pseudo) {
    const el = document.querySelector(sel);
    if (!el) return { label, selector: sel, found: false };
    const st = pseudo ? getComputedStyle(el, pseudo) : getComputedStyle(el);
    const bg = effectiveBg(el);
    const fg = parseRgba(st.color);
    return {
      label,
      selector: sel,
      pseudo: pseudo || null,
      found: true,
      color: st.color,
      effectiveBg: bg.slice(0, 3).map((n) => Math.round(n)),
      contrast: contrastRatio(fg, bg),
      fontFamily: st.fontFamily,
    };
  }
  return {
    theme: document.documentElement.getAttribute('data-theme') || 'dark',
    viewport: { innerWidth: window.innerWidth, innerHeight: window.innerHeight },
    overflow: {
      docScrollWidth: document.documentElement.scrollWidth,
      docClientWidth: document.documentElement.clientWidth,
      hasHorizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    },
    checks: [
      auditSelector('streamCardTitle', '.stream-card .stream-card-title'),
      auditSelector('streamCardExcerpt', '.stream-card .stream-card-excerpt'),
      auditSelector('streamCardMeta', '.stream-card .stream-card-meta'),
      auditSelector('filterPillInactive', '.filter-pill:not(.active)'),
      auditSelector('filterPillActive', '.filter-pill.active'),
      auditSelector('searchInputPlaceholder', '.search-input', '::placeholder'),
      auditSelector('copilotPromptPlaceholder', '.copilot-textarea', '::placeholder'),
      auditSelector('sourcesUrlPlaceholder', '#add-src-url', '::placeholder'),
      auditSelector('sourcesOpmlPlaceholder', '#opml-csv-textarea', '::placeholder'),
      auditSelector('tgBotTokenPlaceholder', '#tg-bot-token-input', '::placeholder'),
      auditSelector('tgChatIdPlaceholder', '#tg-chat-id-input', '::placeholder'),
      auditSelector('paletteSearchPlaceholder', '.palette-search-input', '::placeholder'),
      auditSelector('standardButton', '.btn'),
      auditSelector('primaryButton', '.btn-primary'),
    ],
  };
})()
`;

export async function runVisualGateSuite(ctx: VisualGateContext): Promise<void> {
  const { win, mediaViews, ledgerClient, bridgeManager, pdfCacheDir, outDir } = ctx;
  fs.mkdirSync(outDir, { recursive: true });

  // 1. Enable headless CDP focus emulation so `:focus` & `:focus-visible` outlines paint in OSR captures
  try {
    if (!win.webContents.debugger.isAttached()) {
      win.webContents.debugger.attach('1.3');
    }
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {
      enabled: true,
    });
  } catch {
    // ignore if debugger already attached
  }

  // Wait up to 45s for React workbench initial bootstrap & live seed sync to settle
  for (let i = 0; i < 180; i += 1) {
    const ready = await win.webContents.executeJavaScript(
      `Boolean(document.querySelector('.left-rail') && !document.body.innerText.includes('正在校验 SQLite'))`
    );
    if (ready) break;
    await sleep(250);
  }

  // 2. Write a real 2-page PDF into pdfCacheDir and seed rich deterministic CJK + Systems records
  //    across any partition that might have sparse network state, ensuring every partition is richly populated.
  const pdfBytes = buildMinimalTwoPagePdfBytes();
  const pdfSha = crypto.createHash('sha256').update(pdfBytes).digest('hex');
  const localPdfPath = path.join(pdfCacheDir, `${pdfSha}.pdf`);
  fs.writeFileSync(localPdfPath, pdfBytes, { mode: 0o600 });

  await ledgerClient.call('seedVisualGateFixtures', { localPdfPath, pdfSha }).catch(() => undefined);

  // Trigger a live Linux D-Bus self-test notification so Messages has a real OS round-trip record too!
  const dbusTest = await bridgeManager.triggerDbusSelfTest().catch((err: unknown) => ({
    sent: false,
    captured: false,
    detail: String(err),
  }));

  const clickNavKey = async (labelSubstring: string) => {
    await win.webContents.executeJavaScript(`
      (() => {
        const btn = Array.from(document.querySelectorAll('.rail-nav-btn')).find((b) =>
          (b.textContent || '').includes(${JSON.stringify(labelSubstring)})
        );
        if (btn) btn.click();
      })()
    `);
    await sleep(320);
  };

  const setTheme = async (theme: 'dark' | 'paper') => {
    await win.webContents.executeJavaScript(`
      (async () => {
        const cur = document.documentElement.getAttribute('data-theme') || 'dark';
        if (cur !== ${JSON.stringify(theme)}) {
          const btn = document.querySelector('[aria-label="切换明暗阅读主题"]');
          if (btn) btn.click();
        }
      })()
    `);
    await sleep(260);
  };

  const screenshots: Array<{ filename: string; bytes: number; width: number; height: number }> = [];

  // Ensure 1440x920 desktop 4-zone geometry & Obsidian Dark
  win.setContentSize(1440, 920);
  win.webContents.setZoomFactor(1.0);
  await sleep(280);
  await setTheme('dark');

  // Force UI refresh from ledger
  await clickNavKey('视频平台');
  await clickNavKey('全部订阅流');
  screenshots.push(await capturePng(win, outDir, '01-dark-1440-all-stream.png'));
  const dark1440Audit = await win.webContents.executeJavaScript(COMPUTED_STYLE_AUDIT_SCRIPT);

  // Videos partition
  await clickNavKey('视频平台');
  screenshots.push(await capturePng(win, outDir, '02-dark-1440-videos-partition.png'));

  // Podcasts partition + open persistent 56px bottom PodcastAudioBar
  await clickNavKey('播客电台');
  await win.webContents.executeJavaScript(`
    (() => {
      const card = Array.from(document.querySelectorAll('.stream-card')).find((c) =>
        (c.textContent || '').includes('Sovereign Local-First AI')
      );
      if (card) card.click();
    })()
  `);
  await sleep(220);
  await win.webContents.executeJavaScript(`
    (() => {
      const playBtn = Array.from(document.querySelectorAll('button')).find((b) =>
        (b.textContent || '').includes('在底部播放栏收听')
      );
      if (playBtn) playBtn.click();
    })()
  `);
  await sleep(280);
  const audioBarMetrics = await win.webContents.executeJavaScript(`
    (() => {
      const bar = document.querySelector('.podcast-audio-bar');
      if (!bar) return null;
      const r = bar.getBoundingClientRect();
      return { mounted: true, height: Math.round(r.height), width: Math.round(r.width) };
    })()
  `);
  screenshots.push(await capturePng(win, outDir, '03-dark-1440-podcast-audiobar.png'));

  // Newsletters partition (GFM table + code + KaTeX math + click-to-load remote image shield)
  await clickNavKey('专栏与博客');
  await win.webContents.executeJavaScript(`
    (() => {
      const card = Array.from(document.querySelectorAll('.stream-card')).find((c) =>
        (c.textContent || '').includes('Editorial Monograph')
      );
      if (card) card.click();
    })()
  `);
  await sleep(260);
  screenshots.push(await capturePng(win, outDir, '04-dark-1440-newsletter-gfm-katex.png'));

  // Frontier Papers partition (venue pills + page-grounded [p. 1] digest)
  await clickNavKey('前沿论文');
  await win.webContents.executeJavaScript(`
    (() => {
      const card = Array.from(document.querySelectorAll('.stream-card')).find((c) =>
        (c.textContent || '').includes('MeridianFS')
      );
      if (card) card.click();
    })()
  `);
  await sleep(260);
  screenshots.push(await capturePng(win, outDir, '05-dark-1440-paper-grounded-digest.png'));

  // Switch Paper to Embedded Ephemeral PDFium stage (`meridian-pdf://local/<sha256>.pdf`)
  await win.webContents.executeJavaScript(`
    (() => {
      const embedTab = Array.from(document.querySelectorAll('[role="tab"]')).find((b) =>
        (b.textContent || '').includes('内嵌无痕原版 PDF')
      );
      if (embedTab) embedTab.click();
    })()
  `);
  for (let i = 0; i < 40; i += 1) {
    const pdfHasExtensionFrame = mediaViews.pdfView.webContents.mainFrame.framesInSubtree.some(
      (f) => f.url.startsWith('chrome-extension://')
    );
    if (mediaViews.getSnapshot().visible && pdfHasExtensionFrame) break;
    await sleep(100);
  }
  await sleep(950);
  const pdfSessionCookies = await mediaViews.pdfSession.cookies.get({});
  const pdfRangeRes = await mediaViews.pdfSession.fetch(`meridian-pdf://local/${pdfSha}.pdf`, {
    headers: { Range: 'bytes=0-14' },
  });
  const pdfRangeText = await pdfRangeRes.text();
  const pdfStageSnapBeforeModal = mediaViews.getSnapshot();
  screenshots.push(await capturePng(win, outDir, '06-dark-1440-paper-pdfium-stage.png'));

  // Also capture the child PDFium WebContentsView directly to prove Chromium PDFium rendered the local PDF!
  const pdfChildImg = await Promise.race([
    mediaViews.pdfView.webContents.capturePage(),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('pdfView capturePage timed out')), 10_000)
    ),
  ]);
  const pdfChildBuf = pdfChildImg.toPNG();
  fs.writeFileSync(path.join(outDir, '06b-pdfium-ephemeral-child-view.png'), pdfChildBuf);
  screenshots.push({
    filename: '06b-pdfium-ephemeral-child-view.png',
    bytes: pdfChildBuf.length,
    width: pdfChildImg.getSize().width,
    height: pdfChildImg.getSize().height,
  });

  // Open Command Palette (`Ctrl+K`) via real Electron input event ON TOP of active embedded PDF stage!
  win.webContents.focus();
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'k', modifiers: ['control'] });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'k', modifiers: ['control'] });
  for (let i = 0; i < 25; i += 1) {
    if (!mediaViews.getSnapshot().visible) break;
    await sleep(80);
  }
  await sleep(200);
  const pdfStageSnapDuringPalette = mediaViews.getSnapshot();
  const paletteFocusAudit = await win.webContents.executeJavaScript(`
    (() => {
      const inp = document.querySelector('.palette-search-input');
      if (!inp) return null;
      inp.focus();
      const st = getComputedStyle(inp);
      return {
        activeTag: document.activeElement?.tagName ?? null,
        activeId: document.activeElement?.id ?? null,
        outlineStyle: st.outlineStyle,
        outlineWidth: st.outlineWidth,
        outlineColor: st.outlineColor,
      };
    })()
  `);
  const darkPaletteAudit = await win.webContents.executeJavaScript(COMPUTED_STYLE_AUDIT_SCRIPT);
  screenshots.push(await capturePng(win, outDir, '07-dark-1440-command-palette-occlusion.png'));

  // Close Command Palette via real Escape input -> native view visibility restores!
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  for (let i = 0; i < 25; i += 1) {
    if (mediaViews.getSnapshot().visible) break;
    await sleep(80);
  }
  await sleep(160);
  const pdfStageSnapAfterPalette = mediaViews.getSnapshot();

  // Autonomous Discovery partition
  await clickNavKey('自主推荐');
  screenshots.push(await capturePng(win, outDir, '08-dark-1440-discovery-simplex.png'));

  // Linux Messaging Bridge inbox
  await clickNavKey('通信桥接');
  screenshots.push(await capturePng(win, outDir, '09-dark-1440-messages-bridge.png'));

  // Sources & Import Modal: audit placeholder contrast, keyboard file picker button, and error state retention
  await win.webContents.executeJavaScript(`
    (() => {
      const addBtn = Array.from(document.querySelectorAll('.rail-nav-btn')).find((b) =>
        (b.textContent || '').includes('订阅接入与同步')
      );
      if (addBtn) addBtn.click();
    })()
  `);
  await sleep(260);
  const sourcesModalAuditDark = await win.webContents.executeJavaScript(`
    (() => {
      const fileBtn = Array.from(document.querySelectorAll('[aria-label="订阅源同步与导入管理"] button')).find((b) =>
        (b.textContent || '').includes('选择本地文件')
      );
      if (fileBtn) fileBtn.focus();
      const urlInput = document.querySelector('#add-src-url');
      if (urlInput) urlInput.focus();
      const opmlArea = document.querySelector('#opml-csv-textarea');
      return {
        filePickerIsButton: fileBtn?.tagName === 'BUTTON',
        urlInputFocused: document.activeElement === urlInput,
        urlInputHasLabel: Boolean(document.querySelector('label[for="add-src-url"]')),
        opmlAreaHasLabel: Boolean(document.querySelector('label[for="opml-csv-textarea"]')),
        urlPlaceholderColor: urlInput ? getComputedStyle(urlInput, '::placeholder').color : null,
        opmlPlaceholderColor: opmlArea ? getComputedStyle(opmlArea, '::placeholder').color : null,
      };
    })()
  `);
  const darkSourcesInputAudit = await win.webContents.executeJavaScript(COMPUTED_STYLE_AUDIT_SCRIPT);
  screenshots.push(await capturePng(win, outDir, '10-dark-1440-sources-modal-a11y.png'));

  // Close Sources modal via Escape
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await sleep(220);

  // Switch to Archival Paper (`paper`) theme at 1440x920
  await setTheme('paper');
  await clickNavKey('前沿论文');
  await win.webContents.executeJavaScript(`
    (() => {
      const card = Array.from(document.querySelectorAll('.stream-card')).find((c) =>
        (c.textContent || '').includes('MeridianFS')
      );
      if (card) card.click();
    })()
  `);
  await sleep(240);
  screenshots.push(await capturePng(win, outDir, '11-paper-1440-editorial-papers.png'));
  const paper1440Audit = await win.webContents.executeJavaScript(COMPUTED_STYLE_AUDIT_SCRIPT);

  // Audit Settings Telegram Vault placeholders in Archival Paper theme too (`P1-28`)
  await win.webContents.executeJavaScript(`
    (() => {
      const settingsBtn = Array.from(document.querySelectorAll('.rail-nav-btn')).find((b) =>
        (b.textContent || '').includes('设置与密钥保险箱')
      );
      if (settingsBtn) settingsBtn.click();
    })()
  `);
  await sleep(260);
  const paperVaultPlaceholderAudit = await win.webContents.executeJavaScript(`
    (() => Boolean(document.querySelector('#tg-bot-token-input') && document.querySelector('#tg-chat-id-input')))()
  `);
  const paperSettingsInputAudit = await win.webContents.executeJavaScript(COMPUTED_STYLE_AUDIT_SCRIPT);
  screenshots.push(await capturePng(win, outDir, '12-paper-1440-settings-vault.png'));
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await sleep(220);

  // Resize to 1280x860 compact viewport -> Copilot drawer automatically collapses (`occlusionCount === 0`)
  win.setContentSize(1280, 860);
  await sleep(340);
  await clickNavKey('专栏与博客');
  const compact1280ClosedState = await win.webContents.executeJavaScript(`
    (() => ({
      innerWidth: window.innerWidth,
      copilotDrawerMounted: Boolean(document.querySelector('.copilot-pane.is-drawer')),
      hasHorizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    }))()
  `);
  screenshots.push(await capturePng(win, outDir, '13-paper-1280-compact-reader.png'));

  // Toggle slide-over Copilot drawer open at 1280px (`Ctrl+J`)
  await setTheme('dark');
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'j', modifiers: ['control'] });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'j', modifiers: ['control'] });
  await sleep(280);
  screenshots.push(await capturePng(win, outDir, '14-dark-1280-copilot-drawer.png'));
  // Close Copilot drawer via Escape
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await sleep(220);

  // Constrained 860x720 (`<1040px` 56px icon-only rail + 300px stream + fluid reader)
  win.setContentSize(860, 720);
  await sleep(340);
  await setTheme('paper');
  const constrained860State = await win.webContents.executeJavaScript(`
    (() => {
      const rail = document.querySelector('.left-rail')?.getBoundingClientRect();
      const stream = document.querySelector('.stream-column')?.getBoundingClientRect();
      return {
        innerWidth: window.innerWidth,
        railWidth: rail ? Math.round(rail.width) : null,
        streamWidth: stream ? Math.round(stream.width) : null,
        hasHorizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    })()
  `);
  screenshots.push(await capturePng(win, outDir, '15-paper-860-icon-rail-reflow.png'));

  // 200% Text/UI Zoom (`WCAG 1.4.4 Resize Text`) inside 1440x920 physical frame (= 720x460 CSS px!)
  win.setContentSize(1440, 920);
  await setTheme('dark');
  win.webContents.setZoomFactor(2.0);
  await sleep(380);
  const zoom200State = await win.webContents.executeJavaScript(`
    (() => {
      const r = document.querySelector('.reader-scroll');
      let culprit = null;
      if (r && r.scrollWidth > r.clientWidth + 2) {
        for (const el of r.querySelectorAll('*')) {
          const rect = el.getBoundingClientRect();
          const rRect = r.getBoundingClientRect();
          if (rect.right > rRect.right + 2) {
            culprit = el.tagName + '.' + (el.className || '') + ':' + Math.round(rect.width);
            break;
          }
        }
      }
      return {
        innerWidthCssPx: window.innerWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        readerOverflow: r ? r.scrollWidth > r.clientWidth + 2 : false,
        overflowCulprit: culprit,
      };
    })()
  `);
  screenshots.push(await capturePng(win, outDir, '16-dark-1440-zoom-200pct.png'));
  win.webContents.setZoomFactor(1.0);

  const report = {
    generatedAt: new Date().toISOString(),
    electronVersion: process.versions.electron,
    chromeVersion: process.versions.chrome,
    nodeVersion: process.versions.node,
    dbusSelfTest: dbusTest,
    pdfRuntime: {
      url: `meridian-pdf://local/${pdfSha}.pdf#page=1`,
      ephemeralCookieCount: pdfSessionCookies.length,
      rangeStatus: pdfRangeRes.status,
      rangeHeaderEcho: pdfRangeRes.headers.get('content-range'),
      rangePrefix: pdfRangeText.slice(0, 8),
      visibleBeforeModal: pdfStageSnapBeforeModal.visible,
      visibleDuringCommandPalette: pdfStageSnapDuringPalette.visible,
      visibleAfterCommandPaletteEscape: pdfStageSnapAfterPalette.visible,
    },
    audioBarMetrics,
    paletteFocusAudit,
    sourcesModalAuditDark,
    paperVaultPlaceholderOpened: Boolean(paperVaultPlaceholderAudit),
    dark1440Audit,
    darkPaletteAudit,
    darkSourcesInputAudit,
    paper1440Audit,
    paperSettingsInputAudit,
    compact1280ClosedState,
    constrained860State,
    zoom200State,
    screenshots,
  };

  fs.writeFileSync(path.join(outDir, 'runtime-audit.json'), JSON.stringify(report, null, 2));

  // Fail-fast gate assertions
  const allContrastChecks = [
    ...(dark1440Audit.checks ?? []),
    ...(darkPaletteAudit.checks ?? []),
    ...(darkSourcesInputAudit.checks ?? []),
    ...(paper1440Audit.checks ?? []),
    ...(paperSettingsInputAudit.checks ?? []),
  ].filter((c: { found?: boolean }) => c.found);

  for (const chk of allContrastChecks) {
    if (typeof chk.contrast === 'number' && chk.contrast < 4.5) {
      throw new Error(
        `WCAG AA contrast failure on ${chk.label} (${chk.selector} ${chk.pseudo ?? ''}): ${chk.contrast}:1 < 4.5:1`
      );
    }
  }
  if (pdfSessionCookies.length !== 0) {
    throw new Error(`Expected 0 cookies in meridian-pdf-ephemeral, got ${pdfSessionCookies.length}`);
  }
  if (pdfRangeRes.status !== 206 || !pdfRangeText.startsWith('%PDF-1.4')) {
    throw new Error(`Expected 206 Partial Content PDF range response, got ${pdfRangeRes.status}`);
  }
  if (!pdfStageSnapBeforeModal.visible || pdfStageSnapDuringPalette.visible || !pdfStageSnapAfterPalette.visible) {
    throw new Error(
      `Native view occlusion transition failed: before=${pdfStageSnapBeforeModal.visible}, during=${pdfStageSnapDuringPalette.visible}, after=${pdfStageSnapAfterPalette.visible}`
    );
  }
  if (compact1280ClosedState.copilotDrawerMounted) {
    throw new Error('Expected Copilot drawer closed at 1280px compact viewport');
  }
  if (constrained860State.railWidth !== 56 || constrained860State.streamWidth !== 300) {
    throw new Error(
      `Expected 56px rail + 300px stream at 860px, got rail=${constrained860State.railWidth}, stream=${constrained860State.streamWidth}`
    );
  }
  if (zoom200State.readerOverflow) {
    throw new Error(
      `WCAG 1.4.10 Reflow failure: .reader-scroll overflow at 200% zoom (culprit=${zoom200State.overflowCulprit})`
    );
  }
  if (!paletteFocusAudit || paletteFocusAudit.outlineWidth !== '2px') {
    throw new Error(
      `WCAG 2.4.7 Focus Visible failure on #palette-search-field: ${JSON.stringify(paletteFocusAudit)}`
    );
  }
  if (pdfChildBuf.length < 8500) {
    throw new Error(`Expected real PDFium page render (>8500B), got ${pdfChildBuf.length}B`);
  }
  if (!sourcesModalAuditDark.filePickerIsButton) {
    throw new Error('Expected keyboard-accessible <button> file picker in Sources modal');
  }

  app.quit();
}
