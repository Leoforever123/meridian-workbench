import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type BrowserWindow, app, nativeImage, clipboard } from 'electron';
import {
  removeDisposableVisualGateFixtureFileSync,
  writeDisposableVisualGateFixtureFileSync,
} from '../shared/visual-gate-policy.js';
import type { LedgerWorkerClient } from '../core/ledger-client.js';
import type { SourceRecord } from '../shared/types.js';
import type { MediaViewsManager } from './media-views.js';

export interface VisualGateContext {
  win: BrowserWindow;
  mediaViews: MediaViewsManager;
  ledgerClient: LedgerWorkerClient;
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

async function captureNativeImg(win: BrowserWindow, label: string): Promise<Electron.NativeImage> {
  await sleep(180);
  return Promise.race([
    win.webContents.capturePage(),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`capturePage timed out for ${label}`)), 10_000)
    ),
  ]);
}

async function capturePng(
  win: BrowserWindow,
  outDir: string,
  filename: string
): Promise<{ filename: string; bytes: number; width: number; height: number }> {
  const img = await captureNativeImg(win, filename);
  const size = img.getSize();
  const pngBuf = img.toPNG();
  const fullPath = path.join(outDir, filename);
  fs.writeFileSync(fullPath, pngBuf);
  return { filename, bytes: pngBuf.length, width: size.width, height: size.height };
}

function composeChildOntoHostPng(
  hostImg: Electron.NativeImage,
  childImg: Electron.NativeImage,
  bounds: { x: number; y: number; width: number; height: number }
): { png: Buffer; width: number; height: number } {
  const hostSize = hostImg.getSize();
  const childResized =
    childImg.getSize().width === bounds.width && childImg.getSize().height === bounds.height
      ? childImg
      : childImg.resize({ width: Math.max(1, bounds.width), height: Math.max(1, bounds.height) });
  const childSize = childResized.getSize();
  const hostBmp = Buffer.from(hostImg.toBitmap());
  const childBmp = childResized.toBitmap();

  for (let cy = 0; cy < childSize.height; cy += 1) {
    const dy = bounds.y + cy;
    if (dy < 0 || dy >= hostSize.height) continue;
    for (let cx = 0; cx < childSize.width; cx += 1) {
      const dx = bounds.x + cx;
      if (dx < 0 || dx >= hostSize.width) continue;
      const srcOff = (cy * childSize.width + cx) * 4;
      const dstOff = (dy * hostSize.width + dx) * 4;
      hostBmp[dstOff] = childBmp[srcOff]!;
      hostBmp[dstOff + 1] = childBmp[srcOff + 1]!;
      hostBmp[dstOff + 2] = childBmp[srcOff + 2]!;
      hostBmp[dstOff + 3] = 255;
    }
  }

  const composed = nativeImage.createFromBitmap(hostBmp, {
    width: hostSize.width,
    height: hostSize.height,
  });
  return { png: composed.toPNG(), width: hostSize.width, height: hostSize.height };
}

interface TextAuditSpec {
  label: string;
  selector: string;
  pseudo?: string;
}

interface BorderAuditSpec {
  label: string;
  selector: string;
}

interface ContextStyleAuditResult {
  contextName: string;
  theme: string;
  viewport: { innerWidth: number; innerHeight: number };
  overflow: {
    docScrollWidth: number;
    docClientWidth: number;
    hasHorizontalOverflow: boolean;
  };
  checks: Array<{
    label: string;
    selector: string;
    pseudo: string | null;
    found: boolean;
    color?: string;
    effectiveBg?: number[];
    contrast?: number;
    fontFamily?: string;
  }>;
  borderChecks: Array<{
    label: string;
    selector: string;
    found: boolean;
    borderColor?: string;
    surroundingBg?: number[];
    contrast?: number;
  }>;
}

async function runContextStyleAudit(
  win: BrowserWindow,
  contextName: string,
  textSpecs: TextAuditSpec[],
  borderSpecs: BorderAuditSpec[] = []
): Promise<ContextStyleAuditResult> {
  const script = `
  (() => {
    const textSpecs = ${JSON.stringify(textSpecs)};
    const borderSpecs = ${JSON.stringify(borderSpecs)};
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
    const checks = textSpecs.map((sp) => {
      const el = document.querySelector(sp.selector);
      if (!el) return { label: sp.label, selector: sp.selector, pseudo: sp.pseudo || null, found: false };
      const st = sp.pseudo ? getComputedStyle(el, sp.pseudo) : getComputedStyle(el);
      const bg = effectiveBg(el);
      const fg = parseRgba(st.color);
      return {
        label: sp.label,
        selector: sp.selector,
        pseudo: sp.pseudo || null,
        found: true,
        color: st.color,
        effectiveBg: bg.slice(0, 3).map((n) => Math.round(n)),
        contrast: contrastRatio(fg, bg),
        fontFamily: st.fontFamily,
      };
    });
    const borderChecks = borderSpecs.map((sp) => {
      const el = document.querySelector(sp.selector);
      if (!el) return { label: sp.label, selector: sp.selector, found: false };
      const st = getComputedStyle(el);
      const surrounding = el.parentElement ? effectiveBg(el.parentElement) : effectiveBg(el);
      const bColor = parseRgba(st.borderTopColor);
      return {
        label: sp.label,
        selector: sp.selector,
        found: true,
        borderColor: st.borderTopColor,
        surroundingBg: surrounding.slice(0, 3).map((n) => Math.round(n)),
        contrast: contrastRatio(bColor, surrounding),
      };
    });
    return {
      contextName: ${JSON.stringify(contextName)},
      theme: document.documentElement.getAttribute('data-theme') || 'dark',
      viewport: { innerWidth: window.innerWidth, innerHeight: window.innerHeight },
      overflow: {
        docScrollWidth: document.documentElement.scrollWidth,
        docClientWidth: document.documentElement.clientWidth,
        hasHorizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      },
      checks,
      borderChecks,
    };
  })()
  `;
  return (await win.webContents.executeJavaScript(script)) as ContextStyleAuditResult;
}

export async function runVisualGateSuite(ctx: VisualGateContext): Promise<void> {
  const { win, mediaViews, ledgerClient, dataDir, pdfCacheDir, outDir } = ctx;
  const durableUserDataRoots = [app.getPath('userData')];
  fs.mkdirSync(outDir, { recursive: true });

  const graphical = process.env.MERIDIAN_GRAPHICAL_GATE === '1';
  // 1. Enable headless CDP focus emulation so `:focus` & `:focus-visible` outlines paint in OSR captures
  try {
    if (!graphical) {
      if (!win.webContents.debugger.isAttached()) win.webContents.debugger.attach('1.3');
      await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {
        enabled: true,
      });
    }
  } catch {
    // ignore if debugger already attached
  }

  // Wait up to 45s for React workbench to load its local seeds and interests
  for (let i = 0; i < 180; i += 1) {
    const ready = await win.webContents.executeJavaScript(
      `Boolean(document.querySelector('[data-testid="hub-research"]'))`
    );
    if (ready) break;
    await sleep(250);
  }

  // 2. Write a real 2-page PDF into pdfCacheDir and seed rich deterministic CJK + Systems records
  //    across any partition that might have sparse network state, ensuring every partition is richly populated.
  const pdfBytes = buildMinimalTwoPagePdfBytes();
  const pdfSha = crypto.createHash('sha256').update(pdfBytes).digest('hex');
  const localPdfPath = path.join(pdfCacheDir, `${pdfSha}.pdf`);
  writeDisposableVisualGateFixtureFileSync({
    targetPath: localPdfPath,
    content: pdfBytes,
    disposableRootDir: dataDir,
    durableRoots: durableUserDataRoots,
    mode: 0o600,
  });

  await ledgerClient.call('seedVisualGateFixtures', { localPdfPath, pdfSha });

  const click = async (selector: string) => {
    const found = await win.webContents.executeJavaScript(
      `(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)return false;el.click();return true})()`
    );
    if (!found) throw new Error('Missing control ' + selector);
    await sleep(170);
  };
  const testId = (id: string) => click('[data-testid="' + id + '"]');
  const openRail = async () => {
    if (!(await win.webContents.executeJavaScript("Boolean(document.querySelector('.left-rail'))")))
      await testId('sidebar');
  };
  const openSources = async () => {
    await openRail();
    await click('#rail-open-sources-btn');
  };
  const positions: Record<string, number[]> = {};
  const checkBar = async (name: string) => {
    const xy: number[] = await win.webContents.executeJavaScript(`(()=>{
     const bar=document.querySelector('[data-testid="topbar"]')
     if(bar.offsetHeight!==52) throw Error('Top bar height')
     const fixed = bar.querySelector('.fixed-controls')
     const label = fixed.querySelector('#toolbar-toggle-copilot-btn span')
     const expected = document.documentElement.lang === 'en-US' ? 'Assistant' : 'AI 助手'
     if (label.textContent !== expected || !label.offsetWidth || label.scrollWidth > label.clientWidth + 1 ||
         fixed.querySelectorAll(':scope > button').length !== 3 ||
         getComputedStyle(fixed).gridTemplateColumns.split(' ').length !== 3 ||
         bar.scrollWidth > bar.clientWidth + 1 || bar.querySelector('[data-testid=engine-badge]') ||
         document.querySelector('[data-testid=open-packs], [data-testid=theme], [data-testid=add]'))
       throw Error('Toolbar layout at ' + innerWidth + 'px')
     return ['sidebar','language','notifications-bell','assistant-toggle'].flatMap(id=>{
       const el=bar.querySelector('[data-testid="'+id+'"]'),r=el.getBoundingClientRect()
       if(r.width<24||r.height<24||r.right>innerWidth+1||r.top<0||getComputedStyle(el).visibility==='hidden')throw Error(id+' outside top bar')
       return [r.x,r.y,r.width,r.height]
     })})()`);
    const width = await win.webContents.executeJavaScript('window.innerWidth');
    const base = (positions[width] ??= xy);
    if (xy.some((v, i) => Math.abs(v - base[i]) > 1)) throw Error('Top bar moved on ' + name);
    positions[width + '-' + name] = xy;
  };
  const clickNavKey = async (id: string) => {
    await openRail();
    await testId('nav-' + id);
    await checkBar(id);
  };
  const setTheme = async (theme: 'dark' | 'paper' | 'matcha') => {
    await openRail();
    await click('#rail-open-settings-btn');
    await testId('settings-appearance');
    await testId('preview-theme-' + theme);
    await click('.settings .modal-header button');
    if (
      (await win.webContents.executeJavaScript('document.documentElement.dataset.theme')) !== theme
    )
      throw Error('Theme change failed');
  };
  const assistant = async (open: boolean) => {
    const active = await win.webContents.executeJavaScript(
      "document.getElementById('toolbar-toggle-copilot-btn').getAttribute('aria-pressed')==='true'"
    );
    if (active !== open) await testId('assistant-toggle');
    await checkBar('assistant-' + open);
  };

  const version = app.getVersion();
  const screenshots: Array<{ filename: string; bytes: number; width: number; height: number }> = [];

  // Ensure 1440x920 desktop 4-zone geometry & Obsidian Dark
  win.setContentSize(1440, 920);
  win.webContents.setZoomFactor(1.0);
  await sleep(280);
  await setTheme('dark');

  const evaluate = (script: string) => win.webContents.executeJavaScript(script);
  const waitFor = async (predicate: () => Promise<boolean> | boolean, name: string, ms = 5000) => {
    const deadline = Date.now() + ms;
    while (!(await predicate())) {
      if (Date.now() >= deadline) throw Error('Timed out waiting for ' + name);
      await sleep(100);
    }
  };
  const key = async (keyCode: string, modifiers: Electron.InputEvent['modifiers'] = []) => {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    await sleep(220);
  };
  const treeSizes: Record<string, number[]> = {};
  const auditTrees = async (name: string) => {
    await checkBar(name);
    for (const [id, trigger, sections] of [
      ['settings', '#rail-open-settings-btn', ['general', 'appearance', 'assistant', 'mobile', 'extensions']],
      ['wizard', '#rail-open-sources-btn', ['urlTab', 'loginTab', 'bulkTab', 'manage']],
    ] as const) {
      await openRail();
      await click(trigger);
      for (const [index, section] of sections.entries()) {
        const tab = id + '-' + section;
        if (index === 1) await key('Down');
        else if (index) await testId(tab);
        const fit = await measureModalInternalFit(id);
        if (!fit.found || !fit.cardFitsViewport || fit.bodyHasHorizontalOverflow || fit.offendingControl)
          throw Error(name + ' ' + tab + ' overflow: ' + JSON.stringify(fit));
        const size: number[] = await evaluate(`(() => {
          const modal = document.querySelector('[data-testid="${id}"]');
          const nav = modal.querySelector('.tree-nav[role=tablist]');
          const pane = modal.querySelector('.tree-pane[role=tabpanel]');
          const active = nav.querySelector('[aria-selected=true]');
          const narrow = innerWidth <= 700;
          if (${index} === 1) {
            const focus = getComputedStyle(active);
            if (!active.matches(':focus-visible') || focus.outlineStyle !== 'solid' ||
                focus.outlineWidth !== '2px' || focus.boxShadow !== 'none')
              throw Error('Incorrect keyboard focus ring for ${tab}');
          }
          if (active.dataset.testid !== '${tab}' || nav.querySelectorAll('[role=tab]').length !== ${sections.length} ||
              nav.getAttribute('aria-orientation') !== (narrow ? 'horizontal' : 'vertical') ||
              pane.getAttribute('aria-labelledby') !== active.id || !pane.querySelector('h3') ||
              modal.querySelector('.segments, .action-footer:only-child'))
            throw Error('Incorrect navigation for ${tab}');
          const card = modal.getBoundingClientRect(), rail = nav.getBoundingClientRect();
          const body = pane.getBoundingClientRect(), selected = active.getBoundingClientRect();
          if (card.top < 0 || card.bottom > innerHeight + 1 ||
              selected.left < rail.left - 1 || selected.right > rail.right + 1 ||
              (narrow ? body.top < rail.bottom - 1 : body.left < rail.right - 1) ||
              modal.scrollWidth > modal.clientWidth + 1 || pane.clientHeight < 80)
            throw Error('Clipped tree layout for ${tab} at ' + innerWidth);
          return [card.width, card.height];
        })()`);
        const base = (treeSizes[name] ??= size);
        if (size.some((v, i) => Math.abs(v - base[i]) > 1)) throw Error('Unstable size: ' + tab);
        screenshots.push(await capturePng(win, outDir, name + '-' + tab + '.png'));
      }
      await key('Escape');
    }
  };

  const auditPrompts = async (name: string) => {
    for (const [partition, fixture, expected, screenshot] of [
      ['paper', 'osdi26:meridian-ebpf', 'action-academic:evaluate', 'paper'],
      ['newsletter', 'github:release', 'action-developer:upgrade', 'github'],
      ['newsletter', 'nl:visual-gate-monograph', '', 'newsletter'],
      ['video', 'bili:BV1MeridianVisual01', '', ''],
    ]) {
      await clickNavKey(partition);
      await click('[data-external-id="vg-fixture:' + fixture + '"]');
      await assistant(true);
      const found = await evaluate(`(() => {
        const pane = document.querySelector('.copilot-pane');
        if (!pane.querySelector('header [data-testid=engine-badge]') ||
            !pane.querySelector('[data-testid=context-item][aria-selected=true]') ||
            document.querySelector('.reading .actions, [data-testid=reader-play], [data-testid=release-item], [data-testid=extract-only]'))
          throw Error('Incorrect reader or assistant for ${fixture}');
        if (pane.querySelectorAll('.quick-prompt-grid button:not([data-testid])').length !== 2)
          throw Error('Missing base prompts for ${fixture}');
        return [...pane.querySelectorAll('.quick-prompt-grid [data-testid]')].map(b => b.dataset.testid).join();
      })()`);
      if (found !== expected) throw Error('Wrong prompts for ' + fixture + ': ' + found);
      if (screenshot) screenshots.push(await capturePng(win, outDir, name + '-prompt-' + screenshot + '.png'));
      await assistant(false);
    }
    await clickNavKey('today');
  };

  if (graphical && (!win.isVisible() || win.webContents.isOffscreen()))
    throw Error('Missing desktop window');
  const assets = await evaluate(`(async () => {
    const fonts = await Promise.all(['Plus Jakarta Sans Variable','Newsreader Variable'].map(
      family => document.fonts.load('16px "' + family + '"', 'Meridian')));
    await document.fonts.ready;
    return { fonts: fonts.map(f => f[0]?.status), resources: [...document.querySelectorAll('link[href],script[src]')]
      .map(e => e.href || e.src).filter(u => u.startsWith('file:')) };
  })()`);
  if (
    !assets.resources.length ||
    assets.resources.some((u: string) => !fs.existsSync(new URL(u))) ||
    assets.fonts.some((status: string) => status !== 'loaded')
  )
    throw Error('Missing fonts or assets');
  await clickNavKey('all');
  await clickNavKey('today');
  await waitFor(() => evaluate("!!document.querySelector('.stream-card')"), 'first stream paint');
  for (const locale of ['zh-CN', 'en-US']) {
    if ((await evaluate('document.documentElement.lang')) !== locale) await testId('language');
    for (const theme of ['dark', 'paper', 'matcha'] as const) {
      await setTheme(theme);
      await checkBar(locale + '-' + theme);
      if ((await evaluate('document.documentElement.lang')) !== locale)
        throw Error('Locale changed');
      await waitFor(() => evaluate(`!!document.querySelector('[data-testid="refresh-highlights"]:enabled') &&
        !!document.querySelector('[data-testid="export-highlights"]:enabled')`), 'settled highlights');
      screenshots.push(await capturePng(win, outDir, `v${version}-${locale}-${theme}.png`));
      if (locale === 'zh-CN') {
        await auditTrees(theme + '-1440');
        await auditPrompts(theme + '-1440');
      }
    }
    await openSources();
    await testId('wizard-loginTab');
    for (const provider of ['bilibili', 'youtube', 'spotify']) {
      if (
        !(await evaluate(
          `!!document.querySelector('[data-testid="login-${provider}"]') && !!document.querySelector('[data-testid="sync-${provider}"]')`
        ))
      )
        throw Error('Missing account controls: ' + provider);
    }
    screenshots.push(await capturePng(win, outDir, `v${version}-${locale}-connect.png`));
    await key('Escape');
    if (graphical) {
      for (const [w, h, zoom] of [
        [860, 620, 1],
        [1440, 920, 1.5],
      ]) {
        win.setContentSize(w, h);
        win.webContents.setZoomFactor(zoom);
        await sleep(300);
        await checkBar(locale + '-' + w);
        if (await evaluate('document.documentElement.scrollWidth > innerWidth + 1'))
          throw Error('Window overflow');
        screenshots.push(await capturePng(win, outDir, `v${version}-${locale}-${w}-${zoom}x.png`));
      }
      win.setContentSize(1440, 920);
      win.webContents.setZoomFactor(1);
      await sleep(300);
      for (const hub of ['research', 'frontier']) {
        await testId('hub-' + hub);
        await waitFor(
          () => evaluate(`document.querySelectorAll('.stream-list [data-external-id]').length >= 2`),
          hub + ' starter items'
        );
        screenshots.push(await capturePng(win, outDir, `v${version}-${locale}-hub-${hub}.png`));
        if (hub === 'research') {
          await assistant(true);
          await testId('context-hub');
          screenshots.push(await capturePng(win, outDir, `v${version}-${locale}-quick-actions.png`));
          await assistant(false);
          await testId('edit-hub');
          screenshots.push(await capturePng(win, outDir, `v${version}-${locale}-edit-hub.png`));
          await key('Escape');
        }
      }
      await clickNavKey('today');
      await openSources();
      await testId('wizard-manage');
      screenshots.push(await capturePng(win, outDir, `v${version}-${locale}-manage.png`));
      await key('Escape');
      await click('#rail-open-settings-btn');
      await testId('settings-extensions');
      screenshots.push(await capturePng(win, outDir, `v${version}-${locale}-packs.png`));
      await key('Escape');
    }
  }
  await testId('language');
  await setTheme('dark');
  if (graphical) {
    // Use a dedicated test display. The clipboard round trip is opt-in on a desktop.
    const exports = process.env.MERIDIAN_GATE_EXPORTS === '1';
    if (exports) {
      await ledgerClient.call('saveWorkbenchSettings', { settings: { notesDirectory: dataDir } });
      const note = { title: `Meridian v${version}`, locale: 'en-US', markdown: '`values[1]`' };
      await evaluate(`window.meridian.copyMarkdown(${JSON.stringify(note)})`);
      const copied = clipboard.readText();
      const file = await evaluate(`window.meridian.archiveMarkdown(${JSON.stringify(note)})`);
      if (
        !copied.includes(note.markdown) ||
        path.dirname(file) !== dataDir ||
        fs.readFileSync(file, 'utf8') !== copied
      )
        throw Error('Clipboard / archive mismatch');
      await click('#rail-open-settings-btn');
      await testId('settings-extensions');
      await click('.pack-import > summary');
      const download = path.join(dataDir, 'meridian-plugin.json');
      win.webContents.session.once('will-download', (_event, item) => item.setSavePath(download));
      await testId('download-research');
      await waitFor(() => fs.existsSync(download), 'pack file');
      if (JSON.parse(fs.readFileSync(download, 'utf8')).id !== 'pack-research')
        throw Error('Wrong pack');
      await key('Escape');
      if (process.env.MERIDIAN_GATE_DIALOGS === '1') {
        console.log('[Desktop] Select an empty folder for the archive');
        const folder = await evaluate('window.meridian.chooseNotesDirectory()');
        if (!folder) throw Error('No notes directory');
        console.log('[Desktop] Save Markdown');
        const saved = await evaluate(`window.meridian.saveMarkdown(${JSON.stringify(note)})`);
        if (!saved || fs.readFileSync(saved, 'utf8') !== copied) throw Error('Save As mismatch');
      }
    }
    const stages: string[] = [];
    const geometry: Record<string, Electron.Rectangle> = {};
    const checkStage = async (name: string) => {
      const target = name === 'pdf' ? 'pdf' : 'media';
      await waitFor(
        () => mediaViews.getSnapshot().activeTarget === target && mediaViews.getSnapshot().visible,
        name
      );
      const child = target === 'pdf' ? mediaViews.pdfView : mediaViews.mediaView;
      const bounds = child.getBounds();
      const slot = await evaluate(
        `document.getElementById('stage-embed-slot').getBoundingClientRect().toJSON()`
      );
      if (
        bounds.width < 1 ||
        bounds.height < 1 ||
        (['x', 'y', 'width', 'height'] as const).some((k) => Math.abs(bounds[k] - slot[k]) > 1)
      )
        throw Error(name + ' stage placement mismatch ' + JSON.stringify({ bounds, slot }));
      geometry[name] = bounds;
      for (const overlay of [
        '#rail-open-settings-btn',
        '#rail-open-sources-btn',
        'palette',
        '[data-testid="new-hub"]',
      ]) {
        if (overlay === 'palette') await key('k', ['control']);
        else await click(overlay);
        if (child.getVisible() || !(await evaluate("!!document.querySelector('[role=dialog]')")))
          throw Error(name + ' not occluded by ' + overlay);
        await key('Escape');
        await waitFor(() => child.getVisible(), name + ' restored');
      }
      stages.push(name);
    };
    await clickNavKey('paper');
    await click('[data-external-id="vg-fixture:osdi26:meridian-ebpf"]');
    await testId('embed');
    await waitFor(
      () =>
        mediaViews.pdfView.webContents.mainFrame.framesInSubtree.some((f) =>
          f.url.startsWith('chrome-extension://')
        ),
      'native PDFium'
    );
    await checkStage('pdf');
    await testId('read');
    await clickNavKey('video');
    await click('[data-external-id="vg-fixture:bili:BV1MeridianVisual01"]');
    await testId('embed');
    await checkStage('video');
    await testId('read');
    for (const provider of ['bilibili', 'youtube', 'spotify']) {
      console.log('[Desktop] Opening ' + provider);
      await openSources();
      await testId('wizard-loginTab');
      await testId('login-' + provider);
      await waitFor(
        () => evaluate("!!document.querySelector('[data-testid=login-back]')"),
        provider + ' login',
        28000
      );
      await checkStage(provider);
      await testId('login-back');
    }
    const desktop = {
      version,
      electron: process.versions.electron,
      assets,
      stages,
      geometry,
      exports,
      dialogs: process.env.MERIDIAN_GATE_DIALOGS === '1',
      screenshots,
    };
    fs.writeFileSync(path.join(outDir, 'desktop-audit.json'), JSON.stringify(desktop, null, 2));
    console.log('[Desktop] PASS', stages);
    app.quit();
    return;
  }
  await checkBar('today');
  for (const locale of ['en-US', 'zh-CN']) {
    await testId('language');
    const chrome = await win.webContents.executeJavaScript(`({
      locale:document.documentElement.lang, title:document.title,
      labels:[...document.querySelectorAll('.topbar,.left-rail,.stream-head')].map(el=>el.textContent).join(' ')
    })`);
    const saved = await ledgerClient.call<{ workbench: { locale: string } }>('getSettings', {});
    if (
      chrome.locale !== locale ||
      saved.workbench.locale !== locale ||
      (locale === 'en-US'
        ? /\p{Script=Han}/u.test(chrome.labels) || !chrome.title.includes('Today')
        : !chrome.title.includes('今天'))
    )
      throw new Error('Locale mismatch in chrome or ledger: ' + locale);
    await checkBar(locale);
  }
  await testId('hub-research');
  await checkBar('hub');
  await assistant(true);
  // Force UI refresh from ledger
  await clickNavKey('video');
  await clickNavKey('all');
  screenshots.push(await capturePng(win, outDir, '01-dark-1440-all-stream.png'));
  const mainStreamTextSpecs: TextAuditSpec[] = [
    { label: 'streamCardTitle', selector: '.stream-card .stream-card-title' },
    { label: 'streamCardExcerpt', selector: '.stream-card .stream-card-excerpt' },
    { label: 'streamCardMeta', selector: '.stream-card .stream-card-meta' },
    { label: 'filterPillInactive', selector: '.filter-pill:not(.active)' },
    { label: 'filterPillActive', selector: '.filter-pill.active' },
    { label: 'searchInputPlaceholder', selector: '.search-input', pseudo: '::placeholder' },
    { label: 'copilotPromptPlaceholder', selector: '.copilot-textarea', pseudo: '::placeholder' },
    { label: 'standardButton', selector: '[data-testid=assistant-toggle]' },
  ];
  const mainStreamBorderSpecs: BorderAuditSpec[] = [
    { label: 'searchInputBorder', selector: '.search-input' },
    { label: 'copilotTextareaBorder', selector: '.copilot-textarea' },
  ];
  const dark1440Audit = await runContextStyleAudit(
    win,
    'dark-1440-main-stream',
    mainStreamTextSpecs,
    mainStreamBorderSpecs
  );

  await setTheme('matcha');
  const matchaAudit = await runContextStyleAudit(
    win,
    'matcha-1440',
    mainStreamTextSpecs,
    mainStreamBorderSpecs
  );
  await clickNavKey('today');
  screenshots.push(await capturePng(win, outDir, '01b-matcha-today.png'));
  await setTheme('dark');
  // Videos partition
  await clickNavKey('video');
  await click('[data-external-id="vg-fixture:bili:BV1MeridianVisual01"]');
  await testId('embed');
  await checkBar('video-stage');
  await waitFor(() => evaluate("!!document.querySelector('.media-tab-select')"), 'warm video tab');
  screenshots.push(await capturePng(win, outDir, '02a-embedded-video-tabs.png'));
  await testId('read');
  await waitFor(() => evaluate(`!!document.querySelector('.reading .playback-progress') &&
    !!document.querySelector('[data-testid="digest"] + [data-testid="translate-full"]')`), 'progress and translate action');
  screenshots.push(await capturePng(win, outDir, '02-dark-1440-videos-partition.png'));

  // Podcasts partition + open persistent 56px bottom PodcastAudioBar
  await clickNavKey('podcast');
  await click('[data-external-id="vg-fixture:wsj:visual-gate-ep1"]');
  await sleep(220);
  await testId('play-audio');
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
  await clickNavKey('newsletter');
  await click('[data-external-id="vg-fixture:nl:visual-gate-monograph"]');
  await sleep(260);
  screenshots.push(await capturePng(win, outDir, '04-dark-1440-newsletter-gfm-katex.png'));

  await waitFor(() => evaluate(`!!document.querySelector('[data-testid="digest"] + .translation-controls')`),
    'cached translation switcher');
  for (const theme of ['dark', 'paper', 'matcha'] as const) {
    if (theme !== 'dark') await setTheme(theme);
    for (const mode of ['bilingual', 'translated']) {
      await testId(mode);
      await evaluate(`document.querySelector('[data-testid="${mode}-body"]').scrollIntoView({ block: 'start' })`);
      await sleep(180);
      screenshots.push(await capturePng(win, outDir, `04-reader-${theme}-${mode}.png`));
    }
  }
  await setTheme('dark');
  await testId('original');

  // Frontier Papers partition (venue pills + page-grounded [p. 1] digest)
  await clickNavKey('paper');
  await click('[data-external-id="vg-fixture:osdi26:meridian-ebpf"]');
  await sleep(260);
  screenshots.push(await capturePng(win, outDir, '05-dark-1440-paper-grounded-digest.png'));

  // Switch Paper to Embedded Ephemeral PDFium stage (`meridian-pdf://local/<sha256>.pdf`)
  await testId('venue-OSDI');
  await checkBar('venue');
  await click('[data-external-id="vg-fixture:osdi26:meridian-ebpf"]');
  await testId('embed');
  await checkBar('pdf-stage');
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

  // Verify exact DIP slot placement between `#stage-embed-slot` in DOM and `mediaViews.pdfView.getBounds()`
  const domEmbedSlotRect = (await win.webContents.executeJavaScript(`
    (() => {
      const slot = document.getElementById('stage-embed-slot');
      if (!slot) return null;
      const r = slot.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
    })()
  `)) as { x: number; y: number; width: number; height: number } | null;
  const pdfViewDipBounds = mediaViews.pdfView.getBounds();

  const hostPdfStageImg = await captureNativeImg(win, '06-dark-1440-paper-pdfium-stage.png');
  const hostPdfStageBuf = hostPdfStageImg.toPNG();
  fs.writeFileSync(path.join(outDir, '06-dark-1440-paper-pdfium-stage.png'), hostPdfStageBuf);
  screenshots.push({
    filename: '06-dark-1440-paper-pdfium-stage.png',
    bytes: hostPdfStageBuf.length,
    width: hostPdfStageImg.getSize().width,
    height: hostPdfStageImg.getSize().height,
  });

  // Synchronize OSR child PDFium viewport dimensions to exact `pdfViewDipBounds` (1:1 aspect ratio, zero horizontal squash!)
  try {
    if (!mediaViews.pdfView.webContents.debugger.isAttached()) {
      mediaViews.pdfView.webContents.debugger.attach('1.3');
    }
    await mediaViews.pdfView.webContents.debugger.sendCommand(
      'Emulation.setDeviceMetricsOverride',
      {
        width: pdfViewDipBounds.width,
        height: pdfViewDipBounds.height,
        deviceScaleFactor: 1,
        mobile: false,
      }
    );
    await sleep(450);
  } catch {
    // ignore if debugger attach unsupported
  }

  // Capture child PDFium WebContentsView AND compose it at its exact `getBounds()` DIP coordinates (`06c`)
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

  const composedStage = composeChildOntoHostPng(hostPdfStageImg, pdfChildImg, pdfViewDipBounds);
  fs.writeFileSync(path.join(outDir, '06c-dark-1440-composed-pdfium-stage.png'), composedStage.png);
  screenshots.push({
    filename: '06c-dark-1440-composed-pdfium-stage.png',
    bytes: composedStage.png.length,
    width: composedStage.width,
    height: composedStage.height,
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
      const r = inp.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        activeTag: document.activeElement?.tagName ?? null,
        activeId: document.activeElement?.id ?? null,
        outlineStyle: st.outlineStyle,
        outlineWidth: st.outlineWidth,
        outlineColor: st.outlineColor,
        notObscured: hit === inp || Boolean(inp.contains(hit)),
      };
    })()
  `);
  const darkPaletteAudit = await runContextStyleAudit(
    win,
    'dark-1440-command-palette',
    [
      {
        label: 'paletteSearchPlaceholder',
        selector: '.palette-search-input',
        pseudo: '::placeholder',
      },
      { label: 'paletteOptionItem', selector: '.palette-item' },
    ],
    [{ label: 'paletteSearchBorder', selector: '.palette-search-input' }]
  );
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

  // Verify native view occlusion across Sources Modal, Settings Modal, AND nested Settings + Command Palette!
  for (const id of ['new-hub', 'export-item']) {
    await testId(id);
    if (
      mediaViews.getSnapshot().visible ||
      !(await win.webContents.executeJavaScript("Boolean(document.querySelector('[role=dialog]'))"))
    )
      throw Error('Unprotected surface ' + id);
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await sleep(180);
    if (!mediaViews.getSnapshot().visible) throw Error('Stage not restored ' + id);
  }
  await openSources();
  for (let i = 0; i < 25; i += 1) {
    if (!mediaViews.getSnapshot().visible) break;
    await sleep(60);
  }
  const pdfVisibleDuringSources = mediaViews.getSnapshot().visible;
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  for (let i = 0; i < 25; i += 1) {
    if (mediaViews.getSnapshot().visible) break;
    await sleep(60);
  }
  const pdfVisibleAfterSources = mediaViews.getSnapshot().visible;

  // Open Settings Modal (focusing trigger first for Gap 6 restoration check) -> focus `#setting-dsh-model` -> open nested Command Palette on top -> test mixed pointer+keyboard sync (`P1-26`) -> Escape restores `#setting-dsh-model` (`P1-24`) -> scroll to `#setting-dsh-provider` (`SC 2.4.11`) -> Escape restores `#rail-open-settings-btn`!
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('rail-open-settings-btn');
      if (btn) {
        btn.focus();
        btn.click();
      }
    })()
  `);
  for (let i = 0; i < 25; i += 1) {
    if (!mediaViews.getSnapshot().visible) break;
    await sleep(60);
  }
  const pdfVisibleDuringSettings = mediaViews.getSnapshot().visible;
  await testId('settings-assistant');
  await waitFor(() => evaluate("document.querySelectorAll('.engine-grid > button').length === 6"),
    'automatic selection and five local engines');
  screenshots.push(await capturePng(win, outDir, '06-ai-local-engines.png'));
  await testId('engine-dsh');
  const darkSettingsInputAudit = await runContextStyleAudit(
    win,
    'dark-1440-settings-assistant',
    [
      { label: 'model', selector: '#setting-dsh-model' },
      { label: 'provider', selector: '#setting-dsh-provider' },
    ],
    [
      { label: 'modelBorder', selector: '#setting-dsh-model' },
      { label: 'providerBorder', selector: '#setting-dsh-provider' },
    ]
  );

  const settingsDshModelBeforePalette = await win.webContents.executeJavaScript(`
    (() => {
      const sel = document.getElementById('setting-dsh-model');
      if (!sel) return null;
      sel.focus();
      const r = sel.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        activeId: document.activeElement?.id ?? null,
        notObscured: hit === sel || Boolean(sel.contains(hit)),
      };
    })()
  `);

  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'k', modifiers: ['control'] });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'k', modifiers: ['control'] });
  await sleep(160);
  const pdfVisibleDuringNestedSettingsAndPalette = mediaViews.getSnapshot().visible;

  // Test mixed keyboard focus + pointer hover sync inside Command Palette (`P1-26`, Gap 6 `elementFromPoint`)
  const paletteMixedInputAudit = await win.webContents.executeJavaScript(`
    (async () => {
      const opt1 = document.getElementById('palette-opt-1');
      const opt3 = document.getElementById('palette-opt-3');
      if (!opt1 || !opt3) return null;
      opt1.focus();
      const beforeHoverActiveId = document.activeElement?.id ?? null;
      opt3.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      opt3.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 30));
      const r3 = opt3.getBoundingClientRect();
      const hit3 = document.elementFromPoint(r3.left + r3.width / 2, r3.top + r3.height / 2);
      return {
        beforeHoverActiveId,
        afterHoverActiveId: document.activeElement?.id ?? null,
        opt3AriaSelected: opt3.getAttribute('aria-selected'),
        opt3NotObscured: hit3 === opt3 || Boolean(opt3.contains(hit3)),
      };
    })()
  `);

  // First Escape closes ONLY Command Palette; Settings remains open (PDF stays hidden) AND focus MUST return to `#setting-dsh-model`!
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await sleep(180);
  const pdfVisibleAfterClosingTopPaletteOnly = mediaViews.getSnapshot().visible;
  const settingsFocusAfterClosingNestedPalette = await win.webContents.executeJavaScript(`
    (() => {
      const active = document.activeElement;
      if (!active) return null;
      const r = active.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        activeId: active.id || null,
        notObscured: hit === active || Boolean(active.contains(hit)),
      };
    })()
  `);

  // Scroll inside Settings to `#setting-dsh-provider`, focus it, and verify SC 2.4.11 `elementFromPoint` non-obscuration (`Gap 6`)
  const scrolledSettingsInputFocusAudit = await win.webContents.executeJavaScript(`
    (() => {
      const inp = document.getElementById('setting-dsh-provider');
      if (!inp) return null;
      inp.scrollIntoView({ block: 'center' });
      inp.focus();
      const r = inp.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const st = getComputedStyle(inp);
      return {
        activeId: document.activeElement?.id ?? null,
        outlineWidth: st.outlineWidth,
        notObscured: hit === inp || Boolean(inp.contains(hit)),
      };
    })()
  `);

  // Second Escape closes Settings Modal -> PDF stage restores visibility AND focus returns to `#rail-open-settings-btn`!
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  for (let i = 0; i < 25; i += 1) {
    if (mediaViews.getSnapshot().visible) break;
    await sleep(60);
  }
  const pdfVisibleAfterClosingNestedSettings = mediaViews.getSnapshot().visible;
  const railFocusAfterSettingsEscape = await win.webContents.executeJavaScript(`
    (() => {
      const active = document.activeElement;
      if (!active) return null;
      const r = active.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        activeId: active.id || null,
        notObscured: hit === active || Boolean(active.contains(hit)),
      };
    })()
  `);

  await assistant(false);
  // Also test 1280px compact Copilot Drawer occlusion + nested overlay focus ownership (`P1-24`, Gap 6) over active PDF stage!
  win.setContentSize(1280, 860);
  await sleep(300);
  const pdfVisibleAt1280DrawerClosed = mediaViews.getSnapshot().visible;
  // Focus `#toolbar-toggle-copilot-btn` BEFORE opening 1280px Copilot Drawer so final Escape must restore it!
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('toolbar-toggle-copilot-btn');
      if (btn) btn.focus();
    })()
  `);
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'j', modifiers: ['control'] });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'j', modifiers: ['control'] });
  for (let i = 0; i < 25; i += 1) {
    if (!mediaViews.getSnapshot().visible) break;
    await sleep(60);
  }
  const pdfVisibleDuring1280CopilotDrawer = mediaViews.getSnapshot().visible;

  // Open Command Palette on top of 1280px Copilot Drawer, then close underlying Copilot Drawer via Ctrl+J!
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'k', modifiers: ['control'] });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'k', modifiers: ['control'] });
  await sleep(180);
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'j', modifiers: ['control'] });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'j', modifiers: ['control'] });
  await sleep(180);
  const nested1280FocusAfterLowerClose = await win.webContents.executeJavaScript(`
    (() => ({
      activeId: document.activeElement?.id ?? null,
      copilotDrawerStillMounted: Boolean(document.querySelector('.copilot-pane.is-drawer')),
      paletteStillOpen: Boolean(document.getElementById('palette-search-field')),
    }))()
  `);
  const pdfVisibleAfterClosingLowerDrawerWhilePaletteOpen = mediaViews.getSnapshot().visible;

  // Escape closes remaining Command Palette -> PDF stage restores at 1280px AND focus returns to `#toolbar-toggle-copilot-btn` (`P1-24`, Gap 6)!
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  for (let i = 0; i < 25; i += 1) {
    if (mediaViews.getSnapshot().visible) break;
    await sleep(60);
  }
  await sleep(120);
  const pdfVisibleAfter1280AllOverlaysClosed = mediaViews.getSnapshot().visible;
  const final1280WorkbenchFocusAfterPaletteEscape = await win.webContents.executeJavaScript(`
    (() => {
      const active = document.activeElement;
      if (!active) return null;
      const r = active.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        activeId: active.id || null,
        notObscured: hit === active || Boolean(active.contains(hit)),
      };
    })()
  `);

  // Restore 1440x920 desktop geometry for remaining desktop partition captures
  win.setContentSize(1440, 920);
  await sleep(260);

  await assistant(true);
  // Autonomous Discovery partition
  await clickNavKey('discovery');
  screenshots.push(await capturePng(win, outDir, '08-dark-1440-discovery-simplex.png'));

  // Sources & Import Modal: focus rail trigger (`Gap 6`), audit placeholder + SC 1.4.11 border contrast,
  // verify real keyboard `Enter`/`Space` file-picker activation + real CDP `DOM.setFileInputFiles` file selection + keyboard submission (`Gap 3`)!
  await win.webContents.executeJavaScript(`
    (() => {
      const addBtn = document.getElementById('rail-open-sources-btn');
      if (addBtn) {
        addBtn.focus();
        addBtn.click();
      }
    })()
  `);
  await sleep(260);
  const darkSourcesInputAudit = await runContextStyleAudit(
    win,
    'dark-1440-sources-modal',
    [
      { label: 'sourcesUrlPlaceholder', selector: '#add-src-url', pseudo: '::placeholder' },

      { label: 'standardButton', selector: '[data-testid="wizard-urlTab"]' },
    ],
    [{ label: 'sourcesUrlInputBorder', selector: '#add-src-url' }]
  );

  // Capture clean empty-placeholder screenshot first (`10-dark-1440-sources-modal-a11y.png`) and audit focus non-obscuration (`Gap 6`)
  const sourcesInitialFocusAudit = await win.webContents.executeJavaScript(`
    (() => {
      const urlInput = document.querySelector('#add-src-url');
      if (!urlInput) return null;
      urlInput.focus();
      const r = urlInput.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const st = getComputedStyle(urlInput);
      return {
        urlInputHasLabel: Boolean(document.querySelector('label[for="add-src-url"]')),
        urlPlaceholderColor: getComputedStyle(urlInput,'::placeholder').color,
        activeId: document.activeElement?.id ?? null,
        outlineWidth: st.outlineWidth,
        notObscured: hit === urlInput || Boolean(urlInput.contains(hit)),
      };
    })()
  `);
  screenshots.push(await capturePng(win, outDir, '10-dark-1440-sources-modal-a11y.png'));

  // Helper sending real Chromium CDP browser key press (`Enter` / `Space`) so Blink executes native `<button>` activation (`Gap 3`)
  const dispatchNativeCdpKeyPress = async (kind: 'Enter' | 'Space') => {
    let attachedTemp = false;
    try {
      if (!win.webContents.debugger.isAttached()) {
        win.webContents.debugger.attach('1.3');
        attachedTemp = true;
      }
      if (kind === 'Enter') {
        await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
          text: '\r',
          unmodifiedText: '\r',
        });
        await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
        });
      } else {
        await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: ' ',
          code: 'Space',
          windowsVirtualKeyCode: 32,
          nativeVirtualKeyCode: 32,
          text: ' ',
          unmodifiedText: ' ',
        });
        await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: ' ',
          code: 'Space',
          windowsVirtualKeyCode: 32,
          nativeVirtualKeyCode: 32,
        });
      }
    } finally {
      if (attachedTemp && win.webContents.debugger.isAttached()) {
        win.webContents.debugger.detach();
      }
    }
  };

  await testId('wizard-bulkTab');
  const darkBulkAudit = await runContextStyleAudit(
    win,
    'dark-opml',
    [{ label: 'OPML', selector: '#opml-csv-textarea', pseudo: '::placeholder' }],
    [
      { label: 'format', selector: '#import-format-select' },
      { label: 'OPML', selector: '#opml-csv-textarea' },
    ]
  );
  // Gap 3 Step A: Focus `#sources-file-picker-btn` and send REAL native Chromium `Enter` and `Space` keyboard input events!
  await win.webContents.executeJavaScript(`
    (() => {
      window.__meridianFilePickerKeyboardHits = 0;
      const hiddenInput = document.getElementById('sources-hidden-file-input');
      const fileBtn = document.getElementById('sources-file-picker-btn');
      if (hiddenInput && fileBtn) {
        const onIntercept = (ev) => {
          window.__meridianFilePickerKeyboardHits = (window.__meridianFilePickerKeyboardHits || 0) + 1;
          ev.preventDefault();
        };
        window.__meridianFileIntercept = onIntercept;
        hiddenInput.addEventListener('click', onIntercept);
        fileBtn.scrollIntoView({ block: 'nearest' });
        fileBtn.focus();
      }
    })()
  `);
  win.webContents.focus();
  await dispatchNativeCdpKeyPress('Enter');
  await sleep(90);
  const hitsAfterKeyboardEnter = (await win.webContents.executeJavaScript(
    'Number(window.__meridianFilePickerKeyboardHits || 0)'
  )) as number;
  await dispatchNativeCdpKeyPress('Space');
  await sleep(90);
  const hitsAfterKeyboardSpace = (await win.webContents.executeJavaScript(`
    (() => {
      const hiddenInput = document.getElementById('sources-hidden-file-input');
      if (hiddenInput && window.__meridianFileIntercept) {
        hiddenInput.removeEventListener('click', window.__meridianFileIntercept);
      }
      return Number(window.__meridianFilePickerKeyboardHits || 0);
    })()
  `)) as number;

  // Gap 3 Step B1: Verify bad CSV input retention (`P2-05`)
  const badCsvRetentionAudit = await win.webContents.executeJavaScript(`
    (async () => {
      const sleepJs = (ms) => new Promise((r) => setTimeout(r, ms));
      const opmlArea = document.querySelector('#opml-csv-textarea');
      const fmtSelect = document.querySelector('#import-format-select');
      const submitBtn = document.getElementById('sources-batch-import-btn');
      const setReactControlValue = (el, val) => {
        const proto = Object.getPrototypeOf(el);
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, val);
        else el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      setReactControlValue(fmtSelect, 'youtube_csv');
      await sleepJs(40);
      const badCsv = 'Channel Id,Channel Url,Channel Title\\ninvalid_id,http://bad,Invalid';
      setReactControlValue(opmlArea, badCsv);
      await sleepJs(60);
      submitBtn.click();
      for (let i = 0; i < 40; i++) {
        await sleepJs(80);
        if (!submitBtn.disabled) break;
      }
      const retained = opmlArea.value === badCsv;
      setReactControlValue(opmlArea, '');
      await sleepJs(40);
      return retained;
    })()
  `);

  // Gap 3 Step B2: Write a REAL `.opml` file on disk and select it via Chromium CDP `DOM.setFileInputFiles` on `#sources-hidden-file-input`,
  // exercising `handleFilePick` (`await file.text()`), auto-format switch (`youtube_csv` -> `opml`), textarea population,
  // and native keyboard `Return` activation on `#sources-batch-import-btn`!
  const realOpmlDiskPath = path.join(pdfCacheDir, 'keyboard-selected-subscriptions.opml');
  const realOpmlXml =
    '<opml version="2.0"><body><outline text="Julia Evans Systems Blog" title="Julia Evans Systems Blog" type="rss" xmlUrl="https://jvns.ca/atom.xml" htmlUrl="https://jvns.ca" /></body></opml>';
  writeDisposableVisualGateFixtureFileSync({
    targetPath: realOpmlDiskPath,
    content: realOpmlXml,
    disposableRootDir: dataDir,
    durableRoots: durableUserDataRoots,
    mode: 0o600,
  });

  let hostDbgAttachedHere = false;
  try {
    if (!win.webContents.debugger.isAttached()) {
      win.webContents.debugger.attach('1.3');
      hostDbgAttachedHere = true;
    }
    const docRoot = (await win.webContents.debugger.sendCommand('DOM.getDocument', {
      depth: 1,
    })) as { root: { nodeId: number } };
    const qRes = (await win.webContents.debugger.sendCommand('DOM.querySelector', {
      nodeId: docRoot.root.nodeId,
      selector: '#sources-hidden-file-input',
    })) as { nodeId: number };
    await win.webContents.debugger.sendCommand('DOM.setFileInputFiles', {
      nodeId: qRes.nodeId,
      files: [realOpmlDiskPath],
    });
  } finally {
    if (hostDbgAttachedHere && win.webContents.debugger.isAttached()) {
      win.webContents.debugger.detach();
    }
  }

  // Wait for `handleFilePick` (`await file.text()`) to populate `#opml-csv-textarea` and switch `#import-format-select` to `opml`
  let fileReadPopulatedTextarea = false;
  let formatAutoSwitchedToOpml = false;
  for (let i = 0; i < 40; i += 1) {
    const check = (await win.webContents.executeJavaScript(`
      (() => {
        const ta = document.getElementById('opml-csv-textarea');
        const sel = document.getElementById('import-format-select');
        return {
          val: ta ? ta.value : '',
          fmt: sel ? sel.value : '',
        };
      })()
    `)) as { val: string; fmt: string };
    if (check.val.includes('https://jvns.ca/atom.xml')) {
      fileReadPopulatedTextarea = true;
      formatAutoSwitchedToOpml = check.fmt === 'opml';
      break;
    }
    await sleep(60);
  }
  removeDisposableVisualGateFixtureFileSync({
    targetPath: realOpmlDiskPath,
    disposableRootDir: dataDir,
    durableRoots: durableUserDataRoots,
  });

  // Focus `#sources-batch-import-btn` (verifying SC 2.4.11 non-obscuration) and submit via REAL native Electron `Return` key!
  const submitBtnFocusAudit = await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('sources-batch-import-btn');
      if (!btn) return null;
      btn.scrollIntoView({ block: 'nearest' });
      btn.focus();
      const r = btn.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        activeId: document.activeElement?.id ?? null,
        disabled: btn.disabled,
        notObscured: hit === btn || Boolean(btn.contains(hit)),
      };
    })()
  `);
  win.webContents.focus();
  await dispatchNativeCdpKeyPress('Enter');

  await sleep(200);
  await win.webContents.executeJavaScript(
    "document.getElementById('sources-batch-import-btn').focus()"
  );
  await dispatchNativeCdpKeyPress('Enter');
  let opmlImportClearedOnKeyboardSubmit = false;
  for (let i = 0; i < 100; i += 1) {
    const curVal = (await win.webContents.executeJavaScript(
      `document.getElementById('opml-csv-textarea')?.value ?? 'missing'`
    )) as string;
    if (curVal === '') {
      opmlImportClearedOnKeyboardSubmit = true;
      break;
    }
    await sleep(100);
  }

  const sourcesModalAuditDark = await win.webContents.executeJavaScript(`
    (() => {
      const fileBtn = document.getElementById('sources-file-picker-btn');
      const opmlArea = document.querySelector('#opml-csv-textarea');
      return {
        rendererBufferIsUndefined: typeof window.Buffer === 'undefined',
        filePickerIsButton: fileBtn?.tagName === 'BUTTON',
        opmlAreaHasLabel: Boolean(document.querySelector('label[for="opml-csv-textarea"]')),
        opmlPlaceholderColor: opmlArea ? getComputedStyle(opmlArea, '::placeholder').color : null,
      };
    })()
  `);
  const sourcesAfterLiveImport = await ledgerClient.call<SourceRecord[]>('listSources', {
    includeUnsubscribed: false,
  });
  const liveImportedOpmlPersisted = sourcesAfterLiveImport.some(
    (s) => s.feedUrl === 'https://jvns.ca/atom.xml'
  );

  // Close Sources modal via native Escape and verify focus restores strictly to `#rail-open-sources-btn` (`Gap 6`)
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await sleep(220);
  const railFocusAfterSourcesEscape = await win.webContents.executeJavaScript(`
    (() => {
      const active = document.activeElement;
      if (!active) return null;
      const r = active.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        activeId: active.id || null,
        notObscured: hit === active || Boolean(active.contains(hit)),
      };
    })()
  `);

  // Let transient bulk-import toast auto-dismiss cleanly before Archival Paper captures
  await sleep(3100);

  // Switch to Archival Paper (`paper`) theme at 1440x920
  await setTheme('paper');
  await clickNavKey('paper');
  await click('[data-external-id="vg-fixture:osdi26:meridian-ebpf"]');
  await sleep(240);
  screenshots.push(await capturePng(win, outDir, '11-paper-1440-editorial-papers.png'));
  const paper1440Audit = await runContextStyleAudit(
    win,
    'paper-1440-main-stream',
    mainStreamTextSpecs,
    mainStreamBorderSpecs
  );

  await click('#rail-open-settings-btn');
  await testId('settings-assistant');
  const paperSettingsInputAudit = await runContextStyleAudit(
    win,
    'paper-1440-settings-assistant',
    [
      { label: 'model', selector: '#setting-dsh-model' },
      { label: 'provider', selector: '#setting-dsh-provider' },
      { label: 'selectedSection', selector: '[data-testid="settings-assistant"]' },
    ],
    [
      { label: 'modelBorder', selector: '#setting-dsh-model' },
      { label: 'providerBorder', selector: '#setting-dsh-provider' },
    ]
  );
  screenshots.push(await capturePng(win, outDir, '12-paper-1440-settings-assistant.png'));
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await sleep(220);

  // Explicit close must survive resizing.
  await assistant(false);
  win.setContentSize(1280, 860);
  await sleep(340);
  await clickNavKey('newsletter');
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

  // Constrained 860x720 (`<1040px` collapsible rail + 320px stream + fluid reader)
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

  // Helper measuring outer modal bounds AND internal control horizontal fit (`Gap 4`)
  async function measureModalInternalFit(dialogId: string) {
    return (await win.webContents.executeJavaScript(`
      (() => {
        const dialog = document.querySelector(${JSON.stringify(`[data-testid="${dialogId}"]`)});
        const body = dialog?.querySelector('.modal-body');
        if (!dialog || !body) {
          return {
            found: false,
            cardFitsViewport: false,
            bodyHasHorizontalOverflow: true,
            offendingControl: 'missing-dialog',
            controlCount: 0,
          };
        }
        const cardRect = dialog.getBoundingClientRect();
        const bodyRect = body.getBoundingClientRect();
        const cardFitsViewport = cardRect.left >= -1 && cardRect.right <= window.innerWidth + 1;
        const bodyHasHorizontalOverflow = body.scrollWidth > body.clientWidth + 2;
        let offendingControl = null;
        const controls = Array.from(
          body.querySelectorAll('input:not([type="file"]):not([type="checkbox"]), select, textarea, button')
        );
        for (const ctrl of controls) {
          const r = ctrl.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          if (r.left < bodyRect.left - 2 || r.right > bodyRect.right + 2) {
            offendingControl =
              ctrl.tagName +
              (ctrl.id ? '#' + ctrl.id : '') +
              ':left=' +
              Math.round(r.left) +
              ',right=' +
              Math.round(r.right) +
              ',bodyRight=' +
              Math.round(bodyRect.right);
            break;
          }
        }
        return {
          found: true,
          cardFitsViewport,
          bodyHasHorizontalOverflow,
          offendingControl,
          controlCount: controls.length,
        };
      })()
    `)) as {
      found: boolean;
      cardFitsViewport: boolean;
      bodyHasHorizontalOverflow: boolean;
      offendingControl: string | null;
      controlCount: number;
    };
  }

  // 200% Text/UI Zoom (`WCAG 1.4.4 Resize Text`) inside 1440x920 physical frame (= 720x460 CSS px!)
  win.setContentSize(1440, 920);
  await setTheme('dark');
  win.webContents.setZoomFactor(2.0);
  await sleep(380);
  await click('.stream-card');
  await checkBar('zoom');
  const zoom200State = await win.webContents.executeJavaScript(`
    (() => {
      const r = document.querySelector('.reader-scroll');
      const toolbar = document.querySelector('.stage-toolbar');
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
        docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        readerOverflow: r ? r.scrollWidth > r.clientWidth + 2 : false,
        toolbarFound: Boolean(toolbar),
        toolbarOverflow: toolbar ? toolbar.scrollWidth > toolbar.clientWidth + 2 : true,
        overflowCulprit: culprit,
      };
    })()
  `);
  screenshots.push(await capturePng(win, outDir, '16-dark-1440-zoom-200pct.png'));

  // Broaden 200% zoom check across Discovery tuner (`17`), Sources modal, and Settings modal!
  await setTheme('paper');
  await clickNavKey('discovery');
  await win.webContents.executeJavaScript(`
    (() => {
      const closeAudio = document.querySelector('.podcast-audio-bar [data-testid="close-audio"]');
      if (closeAudio) closeAudio.click();
    })()
  `);
  await sleep(160);
  const zoom200DiscoveryState = await win.webContents.executeJavaScript(`
    (() => {
      const r = document.querySelector('.reader-scroll');
      const stream = document.querySelector('.stream-column');
      const streamList = document.querySelector('.stream-list');
      const tuner = document.querySelector('.tuner-panel');
      const toolbar = document.querySelector('.stage-toolbar');

      let allTunerControlsReachable = false;
      let firstResultReachable = false;
      let allResultsReachable = false;
      let failingResultIndex = null;
      let sliderCount = 0;
      let resultCount = 0;
      let offendingDiscoveryControl = null;

      if (streamList && tuner && streamList.contains(tuner)) {
        const sliders = Array.from(tuner.querySelectorAll('input[type="range"].tuner-slider'));
        const controls = Array.from(
          tuner.querySelectorAll('button, input, select, textarea')
        );
        const cards = Array.from(streamList.querySelectorAll('.stream-card'));
        sliderCount = sliders.length;
        resultCount = cards.length;

        const verifyScrollableIntoStreamList = (el, label) => {
          el.scrollIntoView({ block: 'nearest' });
          const lr = streamList.getBoundingClientRect();
          const er = el.getBoundingClientRect();
          const withinVertical =
            er.top >= lr.top - 2 &&
            er.bottom <= lr.bottom + 2 &&
            er.bottom <= window.innerHeight + 2 &&
            er.top >= -2 &&
            er.height >= 12;
          const withinHorizontal =
            er.left >= lr.left - 2 && er.right <= lr.right + 2 && er.width >= 12;
          if (!withinVertical || !withinHorizontal) {
            offendingDiscoveryControl = {
              label,
              top: Math.round(er.top),
              bottom: Math.round(er.bottom),
              listTop: Math.round(lr.top),
              listBottom: Math.round(lr.bottom),
              viewportHeight: window.innerHeight,
            };
            return false;
          }
          return true;
        };

        if (sliderCount === 3 && controls.length >= 6) {
          allTunerControlsReachable = controls.every((ctrl, idx) =>
            verifyScrollableIntoStreamList(
              ctrl,
              ctrl.getAttribute('aria-label') || (ctrl.textContent || '').trim() || ('tuner-ctrl-' + idx)
            )
          );
        }
        if (cards.length >= 1) {
          firstResultReachable = verifyScrollableIntoStreamList(cards[0], 'discovery-result-0');
          allResultsReachable = cards.every((card, idx) => {
            const ok = verifyScrollableIntoStreamList(card, 'discovery-result-' + idx);
            if (!ok && failingResultIndex === null) {
              failingResultIndex = idx;
            }
            return ok;
          });
        }
        streamList.scrollTop = 0;
      }

      return {
        innerWidthCssPx: window.innerWidth,
        innerHeightCssPx: window.innerHeight,
        docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        readerOverflow: r ? r.scrollWidth > r.clientWidth + 2 : false,
        streamOverflow: stream ? stream.scrollWidth > stream.clientWidth + 2 : false,
        toolbarFound: Boolean(toolbar),
        toolbarOverflow: toolbar ? toolbar.scrollWidth > toolbar.clientWidth + 2 : true,
        tunerInsideScrollableList: Boolean(streamList && tuner && streamList.contains(tuner)),
        streamListClientHeight: streamList ? Math.round(streamList.clientHeight) : 0,
        streamListScrollHeight: streamList ? Math.round(streamList.scrollHeight) : 0,
        sliderCount,
        resultCount,
        allTunerControlsReachable,
        firstResultReachable,
        allResultsReachable,
        failingResultIndex,
        offendingDiscoveryControl,
      };
    })()
  `);
  screenshots.push(await capturePng(win, outDir, '17-paper-1440-discovery-zoom-200pct.png'));
  await win.webContents.executeJavaScript(`
    (() => {
      const streamList = document.querySelector('.stream-list');
      const firstCard = streamList ? streamList.querySelector('.stream-card') : null;
      if (firstCard) {
        firstCard.scrollIntoView({ block: 'end' });
      }
    })()
  `);
  await sleep(120);
  screenshots.push(
    await capturePng(win, outDir, '17b-paper-1440-discovery-zoom-200pct-scrolled.png')
  );
  await win.webContents.executeJavaScript(`
    (() => {
      const streamList = document.querySelector('.stream-list');
      if (streamList) streamList.scrollTop = 0;
    })()
  `);

  // Check BOTH SourcesImportModal AND SettingsModal internal control bounds at 200% zoom (`Gap 4`)
  await openSources();
  await sleep(200);
  const zoom200SourcesModalAudit = await measureModalInternalFit('wizard');
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await sleep(160);

  await openRail();
  await click('#rail-open-settings-btn');
  await sleep(200);
  const zoom200SettingsModalAudit = await measureModalInternalFit('settings');
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await sleep(160);

  win.setContentSize(960, 920);
  await sleep(350);
  await auditTrees('paper-480');
  await auditPrompts('paper-480');

  // 320px CSS Viewport Single-Column Reflow (`WCAG 2.2 SC 1.4.10 Reflow`: 640x920 physical @ 2.0 zoom = 320x460 CSS px!)
  await setTheme('dark');
  await clickNavKey('newsletter');
  win.setContentSize(640, 920);
  await sleep(380);
  await click('.stream-card');
  await checkBar('narrow');
  const reflow320State = await win.webContents.executeJavaScript(`
    (() => {
      const r = document.querySelector('.reader-scroll');
      const toolbar = document.querySelector('.stage-toolbar');
      return {
        innerWidthCssPx: window.innerWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        hasHorizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        readerOverflow: r ? r.scrollWidth > r.clientWidth + 2 : false,
        toolbarFound: Boolean(toolbar),
        toolbarOverflow: toolbar ? toolbar.scrollWidth > toolbar.clientWidth + 2 : true,
      };
    })()
  `);
  screenshots.push(await capturePng(win, outDir, '18-dark-320px-wcag-reflow.png'));

  // Open SourcesImportModal AND SettingsModal at 320px CSS width to verify single-column form stacking (`Gap 4`)
  await openSources();
  await sleep(220);
  const reflow320SourcesModalAudit = await measureModalInternalFit('wizard');
  screenshots.push(await capturePng(win, outDir, '19-dark-320px-sources-modal-reflow.png'));
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await sleep(160);

  await openRail();
  await click('#rail-open-settings-btn');
  await sleep(220);
  const reflow320SettingsModalAudit = await measureModalInternalFit('settings');
  screenshots.push(await capturePng(win, outDir, '20-dark-320px-settings-modal-reflow.png'));
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await sleep(160);

  await auditTrees('dark-320');
  await auditPrompts('dark-320');
  win.webContents.setZoomFactor(1.0);
  win.setContentSize(1440, 920);

  const pdfPlacementMatchesSlot =
    Boolean(domEmbedSlotRect) &&
    Math.abs(pdfViewDipBounds.x - domEmbedSlotRect!.x) <= 1 &&
    Math.abs(pdfViewDipBounds.y - domEmbedSlotRect!.y) <= 1 &&
    Math.abs(pdfViewDipBounds.width - domEmbedSlotRect!.width) <= 1 &&
    Math.abs(pdfViewDipBounds.height - domEmbedSlotRect!.height) <= 1 &&
    pdfViewDipBounds.width >= 500 &&
    pdfViewDipBounds.height >= 500;

  const report = {
    generatedAt: new Date().toISOString(),
    treeSizes,
    version,
    fonts: assets.fonts,
    electronVersion: process.versions.electron,
    chromeVersion: process.versions.chrome,
    nodeVersion: process.versions.node,
    pdfRuntime: {
      url: pdfStageSnapBeforeModal.currentUrl,
      ephemeralCookieCount: pdfSessionCookies.length,
      rangeStatus: pdfRangeRes.status,
      rangeHeaderEcho: pdfRangeRes.headers.get('content-range'),
      rangePrefix: pdfRangeText.slice(0, 8),
      domEmbedSlotRect,
      pdfViewDipBounds,
      pdfPlacementMatchesSlot,
      composedStageArtifact: '06c-dark-1440-composed-pdfium-stage.png',
      hostPlusChildBoundsComposite: true,
      occlusionMatrix: {
        visibleBeforeModal: pdfStageSnapBeforeModal.visible,
        visibleDuringCommandPalette: pdfStageSnapDuringPalette.visible,
        visibleAfterCommandPaletteEscape: pdfStageSnapAfterPalette.visible,
        visibleDuringSourcesModal: pdfVisibleDuringSources,
        visibleAfterSourcesModalEscape: pdfVisibleAfterSources,
        visibleDuringSettingsModal: pdfVisibleDuringSettings,
        visibleDuringNestedSettingsAndPalette: pdfVisibleDuringNestedSettingsAndPalette,
        visibleAfterClosingTopPaletteOnly: pdfVisibleAfterClosingTopPaletteOnly,
        visibleAfterClosingNestedSettings: pdfVisibleAfterClosingNestedSettings,
        visibleAt1280DrawerClosed: pdfVisibleAt1280DrawerClosed,
        visibleDuring1280CopilotDrawer: pdfVisibleDuring1280CopilotDrawer,
        visibleAfterClosingLowerDrawerWhilePaletteOpen:
          pdfVisibleAfterClosingLowerDrawerWhilePaletteOpen,
        visibleAfter1280AllOverlaysClosed: pdfVisibleAfter1280AllOverlaysClosed,
      },
    },
    nested1280FocusAfterLowerClose,
    focusRestorationAndObscurationMatrix: {
      paletteFocusAudit,
      paletteMixedInputAudit,
      settingsDshModelBeforePalette,
      settingsFocusAfterClosingNestedPalette,
      scrolledSettingsInputFocusAudit,
      railFocusAfterSettingsEscape,
      sourcesInitialFocusAudit,
      submitBtnFocusAudit,
      railFocusAfterSourcesEscape,
      final1280WorkbenchFocusAfterPaletteEscape,
    },
    audioBarMetrics,
    paletteFocusAudit,
    sourcesModalAuditDark: {
      ...sourcesModalAuditDark,
      urlInputHasLabel: sourcesInitialFocusAudit.urlInputHasLabel,
      urlPlaceholderColor: sourcesInitialFocusAudit.urlPlaceholderColor,
      fileInputTriggeredByKeyboardEnter: hitsAfterKeyboardEnter >= 1,
      fileInputTriggeredByKeyboardSpace: hitsAfterKeyboardSpace >= 2,
      emptyImportRetainedInput: Boolean(badCsvRetentionAudit),
      fileReadPopulatedTextarea,
      formatAutoSwitchedToOpml,
      opmlImportClearedOnKeyboardSubmit,
      liveImportedOpmlPersisted,
    },
    dark1440Audit,
    darkPaletteAudit,
    darkSourcesInputAudit,
    darkSettingsInputAudit,
    paper1440Audit,
    matchaAudit,
    darkBulkAudit,
    paperSettingsInputAudit,
    positions,
    compact1280ClosedState,
    constrained860State,
    zoom200State,
    zoom200DiscoveryState,
    zoom200SourcesModalAudit,
    zoom200SettingsModalAudit,
    reflow320State,
    reflow320SourcesModalAudit,
    reflow320SettingsModalAudit,
    screenshots,
  };

  fs.writeFileSync(path.join(outDir, 'runtime-audit.json'), JSON.stringify(report, null, 2));

  // Fail-closed gate assertions: EVERY required selector MUST exist and pass WCAG 2.2 AA contrast!
  const contextAudits: ContextStyleAuditResult[] = [
    dark1440Audit,
    darkPaletteAudit,
    darkSourcesInputAudit,
    darkSettingsInputAudit,
    paper1440Audit,
    matchaAudit,
    darkBulkAudit,
    paperSettingsInputAudit,
  ];

  for (const audit of contextAudits) {
    for (const chk of audit.checks) {
      if (!chk.found) {
        throw new Error(
          `Visual gate missing required selector in ${audit.contextName}: ${chk.label} (${chk.selector})`
        );
      }
      if (typeof chk.contrast !== 'number' || chk.contrast < 4.5) {
        throw new Error(
          `WCAG SC 1.4.3 AA text contrast failure in ${audit.contextName} on ${chk.label} (${chk.selector} ${chk.pseudo ?? ''}): ${chk.contrast}:1 < 4.5:1`
        );
      }
    }
    for (const bChk of audit.borderChecks) {
      if (!bChk.found) {
        throw new Error(
          `Visual gate missing required control border selector in ${audit.contextName}: ${bChk.label} (${bChk.selector})`
        );
      }
      if (typeof bChk.contrast !== 'number' || bChk.contrast < 3.0) {
        throw new Error(
          `WCAG SC 1.4.11 non-text border contrast failure in ${audit.contextName} on ${bChk.label} (${bChk.selector}): ${bChk.contrast}:1 < 3.0:1`
        );
      }
    }
  }

  if (pdfSessionCookies.length !== 0) {
    throw new Error(
      `Expected 0 cookies in meridian-pdf-ephemeral, got ${pdfSessionCookies.length}`
    );
  }
  if (pdfRangeRes.status !== 206 || !pdfRangeText.startsWith('%PDF-1.4')) {
    throw new Error(`Expected 206 Partial Content PDF range response, got ${pdfRangeRes.status}`);
  }
  if (!pdfPlacementMatchesSlot) {
    throw new Error(
      `PDF child WebContentsView DIP bounds mismatch: slot=${JSON.stringify(domEmbedSlotRect)}, bounds=${JSON.stringify(pdfViewDipBounds)}`
    );
  }
  const occ = report.pdfRuntime.occlusionMatrix;
  if (
    !occ.visibleBeforeModal ||
    occ.visibleDuringCommandPalette ||
    !occ.visibleAfterCommandPaletteEscape ||
    occ.visibleDuringSourcesModal ||
    !occ.visibleAfterSourcesModalEscape ||
    occ.visibleDuringSettingsModal ||
    occ.visibleDuringNestedSettingsAndPalette ||
    occ.visibleAfterClosingTopPaletteOnly ||
    !occ.visibleAfterClosingNestedSettings ||
    !occ.visibleAt1280DrawerClosed ||
    occ.visibleDuring1280CopilotDrawer ||
    occ.visibleAfterClosingLowerDrawerWhilePaletteOpen ||
    !occ.visibleAfter1280AllOverlaysClosed
  ) {
    throw new Error(`Native view occlusion matrix failure: ${JSON.stringify(occ)}`);
  }
  if (
    nested1280FocusAfterLowerClose.activeId !== 'palette-search-field' ||
    nested1280FocusAfterLowerClose.copilotDrawerStillMounted ||
    !nested1280FocusAfterLowerClose.paletteStillOpen
  ) {
    throw new Error(
      `Nested 1280px focus ownership failure (P1-24): ${JSON.stringify(nested1280FocusAfterLowerClose)}`
    );
  }
  if (compact1280ClosedState.copilotDrawerMounted) {
    throw new Error('Expected Copilot drawer closed at 1280px compact viewport');
  }
  if (constrained860State.railWidth !== null || constrained860State.streamWidth !== 320) {
    throw new Error(
      `Expected collapsed rail + 320px stream at 860px, got rail=${constrained860State.railWidth}, stream=${constrained860State.streamWidth}`
    );
  }
  if (
    zoom200State.docOverflow ||
    zoom200State.readerOverflow ||
    !zoom200State.toolbarFound ||
    zoom200State.toolbarOverflow ||
    zoom200DiscoveryState.docOverflow ||
    zoom200DiscoveryState.readerOverflow ||
    zoom200DiscoveryState.streamOverflow ||
    !zoom200DiscoveryState.toolbarFound ||
    zoom200DiscoveryState.toolbarOverflow ||
    !zoom200DiscoveryState.tunerInsideScrollableList ||
    zoom200DiscoveryState.resultCount !== 21 ||
    !zoom200DiscoveryState.allTunerControlsReachable ||
    !zoom200DiscoveryState.firstResultReachable ||
    !zoom200DiscoveryState.allResultsReachable ||
    zoom200DiscoveryState.failingResultIndex !== null ||
    zoom200DiscoveryState.offendingDiscoveryControl !== null ||
    !zoom200SourcesModalAudit.found ||
    !zoom200SourcesModalAudit.cardFitsViewport ||
    zoom200SourcesModalAudit.bodyHasHorizontalOverflow ||
    zoom200SourcesModalAudit.offendingControl !== null ||
    !zoom200SettingsModalAudit.found ||
    !zoom200SettingsModalAudit.cardFitsViewport ||
    zoom200SettingsModalAudit.bodyHasHorizontalOverflow ||
    zoom200SettingsModalAudit.offendingControl !== null
  ) {
    throw new Error(
      `WCAG 1.4.4 200% zoom failure: reader=${JSON.stringify(zoom200State)}, discovery=${JSON.stringify(
        zoom200DiscoveryState
      )}, sourcesModal=${JSON.stringify(zoom200SourcesModalAudit)}, settingsModal=${JSON.stringify(
        zoom200SettingsModalAudit
      )}`
    );
  }
  if (
    reflow320State.hasHorizontalOverflow ||
    reflow320State.readerOverflow ||
    !reflow320State.toolbarFound ||
    reflow320State.toolbarOverflow ||
    !reflow320SourcesModalAudit.found ||
    !reflow320SourcesModalAudit.cardFitsViewport ||
    reflow320SourcesModalAudit.bodyHasHorizontalOverflow ||
    reflow320SourcesModalAudit.offendingControl !== null ||
    !reflow320SettingsModalAudit.found ||
    !reflow320SettingsModalAudit.cardFitsViewport ||
    reflow320SettingsModalAudit.bodyHasHorizontalOverflow ||
    reflow320SettingsModalAudit.offendingControl !== null
  ) {
    throw new Error(
      `WCAG 1.4.10 320px single-column reflow failure: page=${JSON.stringify(
        reflow320State
      )}, sourcesModal=${JSON.stringify(reflow320SourcesModalAudit)}, settingsModal=${JSON.stringify(
        reflow320SettingsModalAudit
      )}`
    );
  }
  if (
    !paletteFocusAudit ||
    paletteFocusAudit.outlineWidth !== '2px' ||
    !paletteFocusAudit.notObscured ||
    !paletteMixedInputAudit ||
    paletteMixedInputAudit.beforeHoverActiveId !== 'palette-opt-1' ||
    paletteMixedInputAudit.afterHoverActiveId !== 'palette-opt-3' ||
    paletteMixedInputAudit.opt3AriaSelected !== 'true' ||
    !paletteMixedInputAudit.opt3NotObscured ||
    !settingsDshModelBeforePalette?.notObscured ||
    settingsFocusAfterClosingNestedPalette?.activeId !== 'setting-dsh-model' ||
    !settingsFocusAfterClosingNestedPalette?.notObscured ||
    scrolledSettingsInputFocusAudit?.activeId !== 'setting-dsh-provider' ||
    !scrolledSettingsInputFocusAudit?.notObscured ||
    railFocusAfterSettingsEscape?.activeId !== 'rail-open-settings-btn' ||
    !railFocusAfterSettingsEscape?.notObscured ||
    sourcesInitialFocusAudit?.activeId !== 'add-src-url' ||
    !sourcesInitialFocusAudit?.notObscured ||
    submitBtnFocusAudit?.activeId !== 'sources-batch-import-btn' ||
    !submitBtnFocusAudit?.notObscured ||
    railFocusAfterSourcesEscape?.activeId !== 'rail-open-sources-btn' ||
    !railFocusAfterSourcesEscape?.notObscured ||
    final1280WorkbenchFocusAfterPaletteEscape?.activeId !== 'toolbar-toggle-copilot-btn' ||
    !final1280WorkbenchFocusAfterPaletteEscape?.notObscured
  ) {
    throw new Error(
      `WCAG 2.4.7 / 2.4.11 Focus Visible, Restoration & Non-Obscuration failure: ${JSON.stringify(
        report.focusRestorationAndObscurationMatrix
      )}`
    );
  }
  if (pdfChildBuf.length < 8500) {
    throw new Error(`Expected real PDFium page render (>8500B), got ${pdfChildBuf.length}B`);
  }
  if (
    !sourcesModalAuditDark.rendererBufferIsUndefined ||
    !sourcesModalAuditDark.filePickerIsButton ||
    !sourcesInitialFocusAudit.urlInputHasLabel ||
    !sourcesModalAuditDark.opmlAreaHasLabel ||
    hitsAfterKeyboardEnter < 1 ||
    hitsAfterKeyboardSpace < 2 ||
    !badCsvRetentionAudit ||
    !fileReadPopulatedTextarea ||
    !formatAutoSwitchedToOpml ||
    !opmlImportClearedOnKeyboardSubmit ||
    !liveImportedOpmlPersisted
  ) {
    throw new Error(
      `Live sandboxed Sources & Keyboard File-Picker Bulk Import gate failure: ${JSON.stringify(
        report.sourcesModalAuditDark
      )}`
    );
  }

  app.quit();
}
