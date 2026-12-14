import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  IpcSchemas,
  buildManualUpsertSourceInput,
  computeDipViewBounds,
  hasForbiddenUrlChars,
  isAllowedMediaPermission,
  isAllowedMediaUrl,
  isAllowedPdfUrl,
  isTrustedWorkbenchFrameUrl,
  isVerifiedMainFrameSenderSnapshot,
  matchGlobalWorkbenchShortcut,
  normalizeMediaStageUrl,
  parseMeridianPdfUrl,
  serveMeridianPdfRequest,
  stripPdfRequestAuthHeaders,
  stripPdfResponseCookieHeaders,
  validateExternalHttpsUrl,
} from '../src/electron/security-policy.js';
import { extractYouTubeChannelsFromHtml } from '../src/electron/session-sync.js';
import {
  ARCHIVAL_PAPER_TOKENS,
  type MeridianColorTokens,
  OBSIDIAN_DARK_TOKENS,
  computeSimplexWeights,
  computeWcagContrastRatio,
  linkifyVerifiedPageCitations,
  safeMarkdownUrlTransform,
  shouldSuppressWorkbenchSingleKeyShortcut,
} from '../src/renderer/design-tokens.js';

function makeTempDir(prefix: string): string {
  const base = process.env.MERIDIAN_TMP_DIR ?? (fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir());
  return fs.mkdtempSync(path.join(base, prefix));
}

describe('Stage 4 — Electron 40 Security Boundaries & Craft-First Workbench UI', () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces exact vs subdomain rules, scheme, port, userinfo, and control-char rejections on MEDIA_ALLOWED_HOSTS', () => {
    const allowed = [
      'https://bilibili.com/video/BV1xx411c7mD',
      'https://www.bilibili.com/video/BV1xx411c7mD',
      'https://passport.bilibili.com/login',
      'https://api.bilibili.com/x/web-interface/nav',
      'https://i0.hdslb.com/bfs/archive/sample.jpg',
      'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/stream.m4s',
      'https://youtube.com/watch?v=dQw4w9WgXcQ',
      'https://www.youtube.com/feed/channels',
      'https://rr2---sn-a5mekn6s.googlevideo.com/videoplayback',
      'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
      'https://accounts.google.com/ServiceLogin',
      'https://myaccount.google.com/security',
      'https://open.spotify.com/collection/podcasts',
      'https://accounts.spotify.com/en/login',
      'https://spclient.wg.spotify.com/collection',
      'https://i.scdn.co/image/ab6765630000ba8a1234',
    ];
    for (const u of allowed) {
      expect(isAllowedMediaUrl(u), `expected allowed media URL: ${u}`).toBe(true);
    }

    const rejected = [
      // Wildcard-only suffixes must reject bare apex domains not listed in §3.1.2
      'https://hdslb.com/',
      'https://bilivideo.com/',
      'https://googlevideo.com/',
      'https://ytimg.com/',
      'https://google.com/',
      'https://spotify.com/',
      'https://scdn.co/',
      // Spoofed / non-allowlisted / non-HTTPS / userinfo / explicit port / trailing dot / control chars
      'https://evilbilibili.com/video/1',
      'https://bilibili.com.evil.example/video/1',
      'https://www.bilibili.com./video/1',
      'http://www.bilibili.com/video/1',
      'https://@www.bilibili.com/video/1',
      'https://:@www.bilibili.com/video/1',
      'https://user:pass@www.bilibili.com/video/1',
      'https://www.bilibili.com:443/video/1',
      'https://www.bilibili.com:8443/video/1',
      'https://www.bilibili.com\\@evil.example/video/1',
      ' https://www.bilibili.com/video/1',
      'https://www.bilibili.com/video/1 ',
      'https://www.bili\tbili.com/video/1',
      'https://www.bilibili.com/video/1\n',
      '\u200bhttps://www.bilibili.com/video/1',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://127.0.0.1/video',
      'https://arxiv.org/pdf/2501.00001.pdf',
    ];
    for (const u of rejected) {
      expect(isAllowedMediaUrl(u), `expected rejected media URL: ${JSON.stringify(u)}`).toBe(false);
    }

    expect(normalizeMediaStageUrl('https://youtu.be/dQw4w9WgXcQ')).toBe(
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
    );
    expect(isAllowedMediaUrl(normalizeMediaStageUrl('https://youtu.be/dQw4w9WgXcQ'))).toBe(true);
    expect(isAllowedMediaUrl(normalizeMediaStageUrl('https://youtu.be/..'))).toBe(false);

    // Default-deny media permissions except `fullscreen` and `mediaKeySystem` on allowlisted hosts
    expect(isAllowedMediaPermission('fullscreen', 'https://www.bilibili.com/video/BV1')).toBe(true);
    expect(isAllowedMediaPermission('mediaKeySystem', 'https://open.spotify.com/collection')).toBe(
      true
    );
    for (const deniedPerm of [
      'media',
      'geolocation',
      'notifications',
      'clipboard-read',
      'clipboard-sanitized-write',
      'openExternal',
      'hid',
      'usb',
    ]) {
      expect(isAllowedMediaPermission(deniedPerm, 'https://www.bilibili.com/video/BV1')).toBe(
        false
      );
    }
    expect(isAllowedMediaPermission('fullscreen', 'https://arxiv.org/pdf/2501.00001.pdf')).toBe(
      false
    );
    expect(isAllowedMediaPermission('mediaKeySystem', 'http://www.bilibili.com/video/BV1')).toBe(
      false
    );
  });

  it('enforces ephemeral PDF allowlist, cookie-free header stripping, and O_NOFOLLOW meridian-pdf:// serving with Range support', async () => {
    const tmpDir = makeTempDir('meridian-stage4-pdf-');
    cleanupDirs.push(tmpDir);
    const pdfDir = path.join(tmpDir, 'pdfs');
    fs.mkdirSync(pdfDir, { recursive: true, mode: 0o700 });

    const validPdfBytes = Buffer.from(
      '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n',
      'utf8'
    );
    const sha = crypto.createHash('sha256').update(validPdfBytes).digest('hex');
    const validFile = path.join(pdfDir, `${sha}.pdf`);
    fs.writeFileSync(validFile, validPdfBytes, { mode: 0o600 });

    // Non-PDF file with valid 64-hex filename
    const fakeSha = 'b'.repeat(64);
    fs.writeFileSync(path.join(pdfDir, `${fakeSha}.pdf`), '<html>not a pdf</html>', {
      mode: 0o600,
    });

    // Symlink inside `pdfDir` pointing to `validFile` (must still be rejected by O_NOFOLLOW!)
    const symlinkSha = 'c'.repeat(64);
    fs.symlinkSync(validFile, path.join(pdfDir, `${symlinkSha}.pdf`));

    expect(isAllowedPdfUrl(`meridian-pdf://local/${sha}.pdf`, pdfDir)).toBe(true);
    expect(isAllowedPdfUrl(`meridian-pdf://local/${sha}.pdf#page=4`, pdfDir)).toBe(true);
    expect(isAllowedPdfUrl(`meridian-pdf://local/${fakeSha}.pdf`, pdfDir)).toBe(false);
    expect(isAllowedPdfUrl(`meridian-pdf://local/${'d'.repeat(64)}.pdf`, pdfDir)).toBe(false);
    expect(isAllowedPdfUrl(`meridian-pdf://local/${sha.toUpperCase()}.pdf`, pdfDir)).toBe(false);
    expect(isAllowedPdfUrl(`meridian-pdf://local/../${sha}.pdf`, pdfDir)).toBe(false);
    expect(isAllowedPdfUrl(`meridian-pdf://local/${sha}.pdf?query=1`, pdfDir)).toBe(false);

    // Remote HTTPS PDF hosts per §3.1.3
    expect(isAllowedPdfUrl('https://arxiv.org/pdf/2502.12345.pdf', pdfDir)).toBe(true);
    expect(isAllowedPdfUrl('https://export.arxiv.org/pdf/2502.12345.pdf', pdfDir)).toBe(true);
    expect(
      isAllowedPdfUrl('https://www.usenix.org/system/files/osdi25-kernel.pdf', pdfDir)
    ).toBe(true);
    expect(isAllowedPdfUrl('https://dl.acm.org/doi/pdf/10.1145/3600006', pdfDir)).toBe(true);
    expect(isAllowedPdfUrl('https://openreview.net/pdf?id=xyz', pdfDir)).toBe(true);

    // Disallowed PDF schemes & hosts
    expect(isAllowedPdfUrl('https://usenix.org/paper.pdf', pdfDir)).toBe(false);
    expect(isAllowedPdfUrl('http://arxiv.org/pdf/2502.12345.pdf', pdfDir)).toBe(false);
    expect(isAllowedPdfUrl(`file://${validFile}`, pdfDir)).toBe(false);
    expect(isAllowedPdfUrl('https://www.bilibili.com/video/BV1', pdfDir)).toBe(false);
    expect(parseMeridianPdfUrl(`meridian-pdf://local/${sha}.pdf#page=12`)).toEqual({
      filename: `${sha}.pdf`,
      sha256: sha,
      fragment: 'page=12',
    });

    // Direct `serveMeridianPdfRequest` handler checks: 200, 206 Range, 416 bad Range, 403 symlink/non-PDF, 404 missing
    const fullRes = serveMeridianPdfRequest(
      new Request(`meridian-pdf://local/${sha}.pdf`),
      pdfDir
    );
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get('content-type')).toBe('application/pdf');
    expect(fullRes.headers.get('cache-control')).toBe('no-store');
    expect(fullRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await fullRes.arrayBuffer()).equals(validPdfBytes)).toBe(true);

    const rangeRes = serveMeridianPdfRequest(
      new Request(`meridian-pdf://local/${sha}.pdf`, {
        headers: { Range: 'bytes=0-7' },
      }),
      pdfDir
    );
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('content-range')).toBe(`bytes 0-7/${validPdfBytes.length}`);
    expect(Buffer.from(await rangeRes.arrayBuffer()).toString('utf8')).toBe('%PDF-1.7');

    const suffixRangeRes = serveMeridianPdfRequest(
      new Request(`meridian-pdf://local/${sha}.pdf`, {
        headers: { Range: 'bytes=-6' },
      }),
      pdfDir
    );
    expect(suffixRangeRes.status).toBe(206);
    expect(Buffer.from(await suffixRangeRes.arrayBuffer()).toString('utf8')).toBe('%%EOF\n');

    const badRangeRes = serveMeridianPdfRequest(
      new Request(`meridian-pdf://local/${sha}.pdf`, {
        headers: { Range: 'bytes=99999-100000' },
      }),
      pdfDir
    );
    expect(badRangeRes.status).toBe(416);

    const symlinkRes = serveMeridianPdfRequest(
      new Request(`meridian-pdf://local/${symlinkSha}.pdf`),
      pdfDir
    );
    expect(symlinkRes.status).toBe(403);

    const nonPdfRes = serveMeridianPdfRequest(
      new Request(`meridian-pdf://local/${fakeSha}.pdf`),
      pdfDir
    );
    expect(nonPdfRes.status).toBe(403);

    const missingRes = serveMeridianPdfRequest(
      new Request(`meridian-pdf://local/${'e'.repeat(64)}.pdf`),
      pdfDir
    );
    expect(missingRes.status).toBe(404);

    // Case-insensitive cookie & auth header stripping for `meridian-pdf-ephemeral`
    expect(
      stripPdfRequestAuthHeaders({
        Accept: 'application/pdf',
        Cookie: 'SESSDATA=secret',
        cookie2: 'legacy=1',
        AUTHORIZATION: 'Bearer topsecret',
        'Proxy-Authorization': 'Basic abc',
        'User-Agent': 'Meridian',
      })
    ).toEqual({
      Accept: 'application/pdf',
      'User-Agent': 'Meridian',
    });

    expect(
      stripPdfResponseCookieHeaders({
        'Content-Type': ['application/pdf'],
        'Set-Cookie': ['track=1; Secure'],
        'set-cookie2': ['track2=1'],
      })
    ).toEqual({
      'Content-Type': ['application/pdf'],
    });
  });

  it('validates external URLs, sender-frame trust, DIP geometry + occlusion hiding, manual sources, YouTube parser, and strict IPC schemas', () => {
    expect(validateExternalHttpsUrl('https://www.usenix.org/conference/osdi25')).toBe(
      'https://www.usenix.org/conference/osdi25'
    );
    for (const badExt of [
      'http://www.usenix.org/',
      'file:///etc/shadow',
      'javascript:alert(1)',
      'meridian-pdf://local/' + 'a'.repeat(64) + '.pdf',
      'https://localhost/admin',
      'https://app.localhost/admin',
      'https://router.local/',
      'https://127.0.0.1/',
      'https://0177.0.0.1/',
      'https://user:pass@www.usenix.org/',
      'https://www.usenix.org:8443/',
      ' https://www.usenix.org/',
    ]) {
      expect(() => validateExternalHttpsUrl(badExt), `should block ${badExt}`).toThrow();
    }
    expect(hasForbiddenUrlChars('https://example.com/\u202e')).toBe(true);

    // Trusted Workbench frame check
    const allowedIndexUrl = url.pathToFileURL('/opt/meridian/dist/index.html').toString();
    expect(isTrustedWorkbenchFrameUrl(allowedIndexUrl, allowedIndexUrl)).toBe(true);
    expect(isTrustedWorkbenchFrameUrl(`${allowedIndexUrl}#section`, allowedIndexUrl)).toBe(true);
    expect(isTrustedWorkbenchFrameUrl(`${allowedIndexUrl}?evil=1`, allowedIndexUrl)).toBe(false);
    expect(
      isTrustedWorkbenchFrameUrl('file:///opt/meridian/dist/other.html', allowedIndexUrl)
    ).toBe(false);
    expect(isTrustedWorkbenchFrameUrl('https://www.bilibili.com/', allowedIndexUrl)).toBe(false);
    expect(
      isTrustedWorkbenchFrameUrl(
        'http://127.0.0.1:5179/',
        allowedIndexUrl,
        'http://127.0.0.1:5179'
      )
    ).toBe(true);
    expect(
      isTrustedWorkbenchFrameUrl(
        'http://127.0.0.1:5179/',
        allowedIndexUrl,
        'http://0.0.0.0:5179'
      )
    ).toBe(false);

    expect(
      isVerifiedMainFrameSenderSnapshot({
        windowDestroyed: false,
        isSameWebContents: true,
        hasSenderFrame: true,
        isMainFrame: true,
        senderFrameUrl: allowedIndexUrl,
        allowedDistIndexFileUrl: allowedIndexUrl,
      })
    ).toBe(true);
    expect(
      isVerifiedMainFrameSenderSnapshot({
        windowDestroyed: false,
        isSameWebContents: true,
        hasSenderFrame: true,
        isMainFrame: false,
        senderFrameUrl: allowedIndexUrl,
        allowedDistIndexFileUrl: allowedIndexUrl,
      })
    ).toBe(false);

    // DIP bounds conversion & ref-counted `occlusionCount` hiding
    expect(
      computeDipViewBounds(
        { x: 528, y: 84, width: 560, height: 720, visible: true },
        1.25,
        0,
        'embed',
        { width: 1800, height: 1100 }
      )
    ).toEqual({
      visible: true,
      bounds: { x: 660, y: 105, width: 700, height: 900 },
    });

    // Immediate hide when `occlusionCount > 0` (Command Palette / Drawer / Modal open) or `reader` mode
    expect(
      computeDipViewBounds(
        { x: 528, y: 84, width: 560, height: 720, visible: true },
        1,
        1,
        'embed'
      ).visible
    ).toBe(false);
    expect(
      computeDipViewBounds(
        { x: 528, y: 84, width: 560, height: 720, visible: true },
        1,
        0,
        'reader'
      ).visible
    ).toBe(false);
    expect(
      computeDipViewBounds(
        { x: 100, y: 100, width: 12, height: 400, visible: true },
        1,
        0,
        'embed'
      ).visible
    ).toBe(false);

    // Global shortcut matching (`Ctrl+K`, `Ctrl+J`, `Ctrl+Shift+Escape`)
    expect(
      matchGlobalWorkbenchShortcut({ type: 'keyDown', key: 'k', control: true, shift: false })
    ).toBe('toggle-command-palette');
    expect(
      matchGlobalWorkbenchShortcut({ type: 'keyDown', key: 'j', control: true, shift: false })
    ).toBe('toggle-copilot');
    expect(
      matchGlobalWorkbenchShortcut({
        type: 'keyDown',
        key: 'Escape',
        control: true,
        shift: true,
      })
    ).toBe('escape-embedded-focus');
    expect(matchGlobalWorkbenchShortcut({ type: 'keyUp', key: 'k', control: true })).toBeNull();

    // O(n) balanced-JSON YouTube `ytInitialData` channel extractor
    const sampleYtHtml = `
      <script>var ytInitialData = {"contents":{"items":[
        {"channelRenderer":{"channelId":"UC_x5XG1OV2P6uZZ5FSM9Ttw","nested":{"a":1},"title":{"simpleText":"Google for Developers \\u4e2d\\u6587"}}},
        {"channelRenderer":{"channelId":"UCYO_jab_esuFRV4b17AJtAw"}},
        {"gridChannelRenderer":{"channelId":"UCsBjURrPoezykLs9EqgamOA","title":{"runs":[{"text":"Fireship"}]}}}
      ]}};</script>
    `;
    const ytParsed = extractYouTubeChannelsFromHtml(sampleYtHtml);
    expect(ytParsed.signedOut).toBe(false);
    expect(ytParsed.entries).toEqual([
      {
        channelId: 'UC_x5XG1OV2P6uZZ5FSM9Ttw',
        title: 'Google for Developers 中文',
      },
      {
        channelId: 'UCYO_jab_esuFRV4b17AJtAw',
        title: 'UCYO_jab_esuFRV4b17AJtAw',
      },
      {
        channelId: 'UCsBjURrPoezykLs9EqgamOA',
        title: 'Fireship',
      },
    ]);

    // Manual source normalization
    expect(buildManualUpsertSourceInput('video', 'uid:946974', '影视飓风')).toMatchObject({
      kind: 'video',
      platform: 'bilibili',
      canonicalHandle: 'uid:946974',
      siteUrl: 'https://space.bilibili.com/946974',
    });
    expect(
      buildManualUpsertSourceInput(
        'video',
        'https://www.youtube.com/channel/UCsBjURrPoezykLs9EqgamOA'
      )
    ).toMatchObject({
      kind: 'video',
      platform: 'youtube',
      canonicalHandle: 'channel:UCsBjURrPoezykLs9EqgamOA',
    });

    // Strict IPC schema enforcement (rejects unknown extra fields)
    expect(() =>
      IpcSchemas.bootstrap.parse({ forceSync: true, unexpectedField: 'injected' })
    ).toThrow();
    expect(() =>
      IpcSchemas.syncStageGeometry.parse({
        rect: { x: 0, y: 0, width: 100, height: 100, visible: true },
        stageMode: 'embed',
        activeTarget: 'media',
        occlusionCount: -1,
      })
    ).toThrow();
  });

  it('verifies WCAG 2.1 AA >= 4.5:1 across all readable tokens in Obsidian Dark & Archival Paper, keyboard/IME safety, and compiled bundles', () => {
    const assertThemeContrast = (themeName: string, t: MeridianColorTokens) => {
      const readablePairs: Array<[string, string]> = [
        ['inkPrimary', t.inkPrimary],
        ['inkSecondary', t.inkSecondary],
        ['inkTertiary', t.inkTertiary],
        ['accentSignalText', t.accentSignalText],
        ['semanticVerified', t.semanticVerified],
        ['semanticCaution', t.semanticCaution],
        ['semanticDanger', t.semanticDanger],
        ['semanticInfo', t.semanticInfo],
      ];
      for (const [tokenName, fg] of readablePairs) {
        const onCanvas = computeWcagContrastRatio(fg, t.bgCanvas);
        const onSurface1 = computeWcagContrastRatio(fg, t.bgSurface1);
        expect(
          onCanvas,
          `${themeName} ${tokenName} (${fg}) on bgCanvas (${t.bgCanvas}) = ${onCanvas.toFixed(2)}`
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          onSurface1,
          `${themeName} ${tokenName} (${fg}) on bgSurface1 (${t.bgSurface1}) = ${onSurface1.toFixed(2)}`
        ).toBeGreaterThanOrEqual(4.5);
      }

      const solidBtnContrast = computeWcagContrastRatio(t.accentOnSolid, t.accentSignalText);
      expect(
        solidBtnContrast,
        `${themeName} solid button ink (${t.accentOnSolid}) on (${t.accentSignalText})`
      ).toBeGreaterThanOrEqual(4.5);
    };

    assertThemeContrast('Obsidian Dark', OBSIDIAN_DARK_TOKENS);
    assertThemeContrast('Archival Paper', ARCHIVAL_PAPER_TOKENS);

    // Simplex slider normalization
    const wDefault = computeSimplexWeights(45, 30, 25);
    expect(wDefault.depth).toBeCloseTo(0.45, 6);
    expect(wDefault.recency).toBeCloseTo(0.3, 6);
    expect(wDefault.novelty).toBeCloseTo(0.25, 6);
    const wZero = computeSimplexWeights(0, 0, 0);
    expect(wZero.depth + wZero.recency + wZero.novelty).toBeCloseTo(1, 6);
    expect(wZero.depth).toBeCloseTo(1 / 3, 6);

    // Focus-scoped & CJK IME-safe single-key shortcut suppression
    expect(
      shouldSuppressWorkbenchSingleKeyShortcut({
        key: 'j',
        occlusionCount: 0,
        embeddedStageFocused: false,
        activeTagName: 'DIV',
      })
    ).toBe(false);
    expect(
      shouldSuppressWorkbenchSingleKeyShortcut({
        key: 'j',
        isComposing: true,
        occlusionCount: 0,
        embeddedStageFocused: false,
      })
    ).toBe(true);
    expect(
      shouldSuppressWorkbenchSingleKeyShortcut({
        key: 'j',
        keyCode: 229,
        occlusionCount: 0,
        embeddedStageFocused: false,
      })
    ).toBe(true);
    expect(
      shouldSuppressWorkbenchSingleKeyShortcut({
        key: '1',
        occlusionCount: 0,
        embeddedStageFocused: false,
        activeTagName: 'INPUT',
      })
    ).toBe(true);
    expect(
      shouldSuppressWorkbenchSingleKeyShortcut({
        key: 'a',
        occlusionCount: 1,
        embeddedStageFocused: false,
      })
    ).toBe(true);
    expect(
      shouldSuppressWorkbenchSingleKeyShortcut({
        key: 'b',
        occlusionCount: 0,
        embeddedStageFocused: true,
      })
    ).toBe(true);
    expect(
      shouldSuppressWorkbenchSingleKeyShortcut({
        key: ' ',
        occlusionCount: 0,
        embeddedStageFocused: false,
        activeTagName: 'BUTTON',
      })
    ).toBe(true);
    expect(
      shouldSuppressWorkbenchSingleKeyShortcut({
        key: ' ',
        occlusionCount: 0,
        embeddedStageFocused: false,
        activeTagName: 'DIV',
      })
    ).toBe(false);

    // Markdown URL transform security
    expect(safeMarkdownUrlTransform('https://www.usenix.org/paper.pdf', 'href')).toBe(
      'https://www.usenix.org/paper.pdf'
    );
    expect(safeMarkdownUrlTransform('#meridian-page-3', 'href')).toBe('#meridian-page-3');
    expect(safeMarkdownUrlTransform('#meridian-page-3', 'src')).toBe('');
    expect(safeMarkdownUrlTransform('javascript:alert(1)', 'href')).toBe('');
    expect(safeMarkdownUrlTransform('http://www.usenix.org/paper.pdf', 'href')).toBe('');
    expect(safeMarkdownUrlTransform('https://127.0.0.1/pixel.png', 'src')).toBe('');
    expect(safeMarkdownUrlTransform('https://0177.0.0.1/pixel.png', 'src')).toBe('');
    expect(safeMarkdownUrlTransform('https://localhost/pixel.png', 'src')).toBe('');
    expect(
      linkifyVerifiedPageCitations(
        'Main theorem holds [p. 4], `[p. 9]` in code, and [p. 6–8].',
        true
      )
    ).toBe(
      'Main theorem holds [\\[p. 4\\]](#meridian-page-4), `[p. 9]` in code, and [\\[p. 6–8\\]](#meridian-page-6).'
    );

    // Verify compiled preload.cjs & dist/index.html CSP exist and meet security rules
    const repoRoot = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');
    const preloadCjs = fs.readFileSync(
      path.join(repoRoot, 'dist-electron/electron/preload.cjs'),
      'utf8'
    );
    expect(preloadCjs).toContain('contextBridge.exposeInMainWorld');
    expect(preloadCjs).not.toMatch(/require\(["']\.\//);

    const sourceHtml = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
    expect(sourceHtml).toContain("script-src 'self'");
    expect(sourceHtml).toContain("frame-src 'none'");
    expect(sourceHtml).toContain("object-src 'none'");
    expect(sourceHtml).toContain("base-uri 'none'");
    expect(sourceHtml).not.toContain('unsafe-eval');

    const distHtmlPath = path.join(repoRoot, 'dist/index.html');
    if (fs.existsSync(distHtmlPath)) {
      const distHtml = fs.readFileSync(distHtmlPath, 'utf8');
      expect(distHtml).toContain("script-src 'self'");
      expect(distHtml).not.toContain('unsafe-eval');
    }
  });
});
