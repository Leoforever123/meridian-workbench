import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import url from 'node:url';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MeridianDatabase } from '../src/core/database.js';
import { LedgerWorkerClient } from '../src/core/ledger-client.js';
import { sanitizeUntrustedPayload } from '../src/core/dsh-runner.js';
import {
  extractYouTubeChannelIdFromChannelHtml,
  parseOpmlSubscriptionsWithStats,
  parsePaperRssOrAtomFeedXml,
  resolveSpotifyShowToPodcastRss,
  resolveYouTubeHandleToSource,
} from '../src/core/pipelines/connectors.js';
import { syncSingleSource } from '../src/core/pipelines/seeds.js';
import {
  IpcSchemas,
  LINUX_RAMFS_MAGIC,
  LINUX_TMPFS_MAGIC,
  canDeliverOutboundEventToMainWindow,
  computeDipViewBounds,
  hasForbiddenUrlChars,
  isAcceptableRemotePdfDocumentResponse,
  isAllowedMediaPermission,
  isAllowedMediaUrl,
  isAllowedPdfUrl,
  isAllowedPdfUrlAsync,
  isGoogleAuthFlowUrl,
  isTrustedWorkbenchFrameUrl,
  isVerifiedMainFrameSenderSnapshot,
  matchGlobalWorkbenchShortcut,
  normalizeMediaStageUrl,
  parseMeridianPdfUrl,
  prepareManualSourceAddition,
  resolveTrustedDevServerOrigin,
  resolveVerifiedRamTmpfsRoot,
  serveMeridianPdfRequest,
  stripPdfRequestAuthHeaders,
  stripPdfResponseCookieHeaders,
  validateExternalHttpsUrl,
} from '../src/electron/security-policy.js';
import {
  STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS,
  STATIC_YOUTUBE_CHANNELS_DOM_READER_JS,
  extractYouTubeChannelsFromBrowseJson,
  extractYouTubeChannelsFromHtml,
  fetchSessionBoundedText,
  syncBilibiliFollowings,
  syncSpotifySavedPodcasts,
  syncYouTubeSubscriptions,
} from '../src/electron/session-sync.js';
import {
  computeSimplexWeights,
  computeWcagContrastRatio,
  formatSimplexWeightStrings,
  linkifyVerifiedPageCitations,
  safeMarkdownUrlTransform,
  shouldSuppressWorkbenchSingleKeyShortcut,
} from '../src/renderer/design-tokens.js';

// These DOM snapshots have no browser event loop or outstanding network loads.
// Yield between scroll samples without waiting for a live page to render. The
// delayed-scroll fixture below deliberately uses the real timer.
function staticDomReader(...args: string[]) {
  return new Function('setTimeout', ...args).bind(null, queueMicrotask);
}

function makeTempDir(prefix: string): string {
  const base =
    process.env.MERIDIAN_TMP_DIR ?? (fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir());
  return fs.mkdtempSync(path.join(base, prefix));
}

function parseCssThemeVariables(cssText: string, selectorMarker: string): Record<string, string> {
  const idx = cssText.indexOf(selectorMarker);
  if (idx === -1) {
    throw new Error(`Missing CSS selector marker: ${selectorMarker}`);
  }
  const openBrace = cssText.indexOf('{', idx);
  const closeBrace = cssText.indexOf('}', openBrace);
  const block = cssText.slice(openBrace + 1, closeBrace);
  const vars: Record<string, string> = {};
  const re = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(block)) !== null) {
    vars[m[1]!.trim()] = m[2]!.trim();
  }
  return vars;
}

describe('Stage 4 — Electron 40 Security Boundaries, Session Sync & CSS AA Audit', () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scopes Google hosts strictly to active auth flows and denies media permissions on auth hosts (P1-01)', () => {
    const allowedOrdinaryMedia = [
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
      'https://open.spotify.com/collection/podcasts',
      'https://accounts.spotify.com/en/login',
      'https://spclient.wg.spotify.com/collection',
      'https://i.scdn.co/image/ab6765630000ba8a1234',
    ];
    for (const u of allowedOrdinaryMedia) {
      expect(isAllowedMediaUrl(u), `expected allowed media URL: ${u}`).toBe(true);
    }

    // Outside an explicit Google auth flow, ALL Google URLs are rejected
    expect(isAllowedMediaUrl('https://accounts.google.com/ServiceLogin')).toBe(false);
    expect(isAllowedMediaUrl('https://myaccount.google.com/security')).toBe(false);
    expect(isAllowedMediaUrl('https://www.google.com/search?q=test')).toBe(false);

    // Inside an explicit Google auth flow, ONLY Google auth hosts/paths are allowed; Search/Mail/Drive stay blocked!
    expect(
      isAllowedMediaUrl('https://accounts.google.com/ServiceLogin', { allowGoogleAuth: true })
    ).toBe(true);
    expect(
      isAllowedMediaUrl('https://consent.google.com/m?continue=https://www.youtube.com', {
        allowGoogleAuth: true,
      })
    ).toBe(true);
    expect(
      isAllowedMediaUrl('https://www.google.com/search?q=test', { allowGoogleAuth: true })
    ).toBe(false);
    expect(
      isAllowedMediaUrl('https://mail.google.com/mail/u/0/', { allowGoogleAuth: true })
    ).toBe(false);
    expect(
      isAllowedMediaUrl('https://drive.google.com/drive/', { allowGoogleAuth: true })
    ).toBe(false);

    // Google auth hosts NEVER receive fullscreen or mediaKeySystem permissions
    expect(
      isAllowedMediaPermission('fullscreen', 'https://accounts.google.com/ServiceLogin')
    ).toBe(false);
    expect(
      isAllowedMediaPermission('mediaKeySystem', 'https://accounts.google.com/ServiceLogin')
    ).toBe(false);
    expect(isAllowedMediaPermission('fullscreen', 'https://www.bilibili.com/video/BV1')).toBe(true);
    expect(isAllowedMediaPermission('mediaKeySystem', 'https://open.spotify.com/collection')).toBe(
      true
    );

    const rejected = [
      'https://hdslb.com/',
      'https://bilivideo.com/',
      'https://googlevideo.com/',
      'https://ytimg.com/',
      'https://google.com/',
      'https://spotify.com/',
      'https://scdn.co/',
      'https://evilbilibili.com/video/1',
      'https://bilibili.com.evil.example/video/1',
      'https://www.bilibili.com./video/1',
      'https://www.bilibili.com%2e/video/1',
      'http://www.bilibili.com/video/1',
      'https://@www.bilibili.com/video/1',
      'https://user:pass@www.bilibili.com/video/1',
      'https://www.bilibili.com:443/video/1',
      ' https://www.bilibili.com/video/1',
      'https://www.bili\tbili.com/video/1',
      'file:///etc/passwd',
      'javascript:alert(1)',
    ];
    for (const u of rejected) {
      expect(isAllowedMediaUrl(u), `expected rejected media URL: ${u}`).toBe(false);
    }

    expect(normalizeMediaStageUrl('https://youtu.be/dQw4w9WgXcQ')).toBe(
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
    );
  });

  it('enforces async streaming O_NOFOLLOW meridian-pdf://, remote PDF MIME filtering, and cookie stripping (P1-07, P1-08)', async () => {
    const tmpDir = makeTempDir('meridian-stage4-pdf-');
    cleanupDirs.push(tmpDir);
    const pdfDir = path.join(tmpDir, 'pdfs');
    fs.mkdirSync(pdfDir, { recursive: true, mode: 0o700 });

    // Create a multi-chunk (>128 KiB) valid PDF to exercise async 64 KiB streaming reads
    const bodyPadding = 'A'.repeat(150 * 1024);
    const validPdfBytes = Buffer.from(
      `%PDF-1.7\n1 0 obj\n<< /Note (${bodyPadding}) >>\nendobj\n%%EOF\n`,
      'utf8'
    );
    const sha = crypto.createHash('sha256').update(validPdfBytes).digest('hex');
    const validFile = path.join(pdfDir, `${sha}.pdf`);
    fs.writeFileSync(validFile, validPdfBytes, { mode: 0o600 });

    const fakeSha = 'b'.repeat(64);
    fs.writeFileSync(path.join(pdfDir, `${fakeSha}.pdf`), '<html>not a pdf</html>', {
      mode: 0o600,
    });

    const symlinkSha = 'c'.repeat(64);
    fs.symlinkSync(validFile, path.join(pdfDir, `${symlinkSha}.pdf`));

    expect(await isAllowedPdfUrlAsync(`meridian-pdf://local/${sha}.pdf#page=2`, pdfDir)).toBe(
      true
    );
    expect(await isAllowedPdfUrlAsync(`meridian-pdf://local/${fakeSha}.pdf`, pdfDir)).toBe(false);
    expect(await isAllowedPdfUrlAsync(`meridian-pdf://local/${symlinkSha}.pdf`, pdfDir)).toBe(
      false
    );
    expect(isAllowedPdfUrl('https://www.usenix.org/system/files/osdi25.pdf', pdfDir)).toBe(true);
    expect(isAllowedPdfUrl('https://usenix.org/paper.pdf', pdfDir)).toBe(false);
    expect(parseMeridianPdfUrl(`meridian-pdf://local/${sha}.pdf#page=3`)?.fragment).toBe('page=3');

    // Async streaming full read (multi-chunk)
    const fullRes = await serveMeridianPdfRequest(
      new Request(`meridian-pdf://local/${sha}.pdf`),
      pdfDir
    );
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get('content-type')).toBe('application/pdf');
    expect(Buffer.from(await fullRes.arrayBuffer()).equals(validPdfBytes)).toBe(true);

    // Async streaming partial Range read
    const rangeRes = await serveMeridianPdfRequest(
      new Request(`meridian-pdf://local/${sha}.pdf`, { headers: { Range: 'bytes=0-7' } }),
      pdfDir
    );
    expect(rangeRes.status).toBe(206);
    expect(Buffer.from(await rangeRes.arrayBuffer()).toString('utf8')).toBe('%PDF-1.7');

    // Suffix Range & bad Range & symlink 403 & non-PDF 403 & missing 404
    const suffixRes = await serveMeridianPdfRequest(
      new Request(`meridian-pdf://local/${sha}.pdf`, { headers: { Range: 'bytes=-6' } }),
      pdfDir
    );
    expect(suffixRes.status).toBe(206);
    expect(Buffer.from(await suffixRes.arrayBuffer()).toString('utf8')).toBe('%%EOF\n');

    expect(
      (
        await serveMeridianPdfRequest(
          new Request(`meridian-pdf://local/${sha}.pdf`, { headers: { Range: 'bytes=-0' } }),
          pdfDir
        )
      ).status
    ).toBe(416);
    expect(
      (
        await serveMeridianPdfRequest(
          new Request(`meridian-pdf://local/${symlinkSha}.pdf`),
          pdfDir
        )
      ).status
    ).toBe(403);
    expect(
      (
        await serveMeridianPdfRequest(
          new Request(`meridian-pdf://local/${fakeSha}.pdf`),
          pdfDir
        )
      ).status
    ).toBe(403);
    expect(
      (
        await serveMeridianPdfRequest(
          new Request(`meridian-pdf://local/${'e'.repeat(64)}.pdf`),
          pdfDir
        )
      ).status
    ).toBe(404);

    // Remote PDF document MIME gate (blocks HTML landing pages on allowed academic hosts!)
    expect(
      isAcceptableRemotePdfDocumentResponse({
        url: 'https://arxiv.org/abs/2501.00001',
        resourceType: 'mainFrame',
        statusCode: 200,
        responseHeaders: { 'Content-Type': ['text/html; charset=utf-8'] },
      })
    ).toBe(false);
    expect(
      isAcceptableRemotePdfDocumentResponse({
        url: 'https://arxiv.org/pdf/2501.00001.pdf',
        resourceType: 'mainFrame',
        statusCode: 200,
        responseHeaders: { 'content-type': ['application/pdf'] },
      })
    ).toBe(true);
    expect(
      isAcceptableRemotePdfDocumentResponse({
        url: 'https://www.usenix.org/system/files/osdi25.pdf',
        resourceType: 'mainFrame',
        statusCode: 302,
        responseHeaders: { Location: ['https://www.usenix.org/system/files/osdi25-v2.pdf'] },
      })
    ).toBe(true);

    expect(
      stripPdfRequestAuthHeaders({ Cookie: 'a=1', Authorization: 'Bearer x', Accept: '*/*' })
    ).toEqual({ Accept: '*/*' });
    expect(
      stripPdfResponseCookieHeaders({ 'Set-Cookie': ['a=1'], 'Content-Type': ['application/pdf'] })
    ).toEqual({ 'Content-Type': ['application/pdf'] });
  });

  it('rejects untrusted dev origins, authorizes outbound push events, and normalizes URLs identically across Main & Renderer (P0-01, P2-04)', () => {
    expect(resolveTrustedDevServerOrigin(undefined, false)).toBeUndefined();
    expect(resolveTrustedDevServerOrigin('http://127.0.0.1:5179', false)).toBe(
      'http://127.0.0.1:5179'
    );
    expect(() => resolveTrustedDevServerOrigin('http://127.0.0.1:5179', true)).toThrow();
    expect(() => resolveTrustedDevServerOrigin('https://evil.example:5179', false)).toThrow();
    expect(() => resolveTrustedDevServerOrigin('http://0.0.0.0:5179', false)).toThrow();
    expect(() => resolveTrustedDevServerOrigin('http://localhost:5179', false)).toThrow();
    expect(() => resolveTrustedDevServerOrigin('http://127.0.0.1:5179/evil', false)).toThrow();

    const allowedIndex = url.pathToFileURL('/opt/meridian/dist/index.html').toString();
    expect(
      canDeliverOutboundEventToMainWindow({
        windowDestroyed: false,
        webContentsDestroyed: false,
        hasMainFrame: true,
        mainFrameUrl: allowedIndex,
        allowedDistIndexFileUrl: allowedIndex,
      })
    ).toBe(true);
    // Outbound events MUST be blocked if the window somehow loaded a non-trusted URL (`P0-01`)
    expect(
      canDeliverOutboundEventToMainWindow({
        windowDestroyed: false,
        webContentsDestroyed: false,
        hasMainFrame: true,
        mainFrameUrl: 'https://evil.example/',
        allowedDistIndexFileUrl: allowedIndex,
      })
    ).toBe(false);

    expect(isTrustedWorkbenchFrameUrl(allowedIndex, allowedIndex)).toBe(true);
    expect(
      isVerifiedMainFrameSenderSnapshot({
        windowDestroyed: false,
        isSameWebContents: true,
        hasSenderFrame: true,
        isMainFrame: true,
        senderFrameUrl: allowedIndex,
        allowedDistIndexFileUrl: allowedIndex,
      })
    ).toBe(true);

    // Identical rejection of `.invalid`, trailing-dot normalized `%2e`, loopback, and control chars across Main & Renderer
    for (const badUrl of [
      'https://host.invalid/article',
      'https://invalid/article',
      'https://www.usenix.org./paper',
      'https://www.usenix.org%2e/paper',
      'https://localhost/paper',
      'https://127.0.0.1/paper',
      'https://0177.0.0.1/paper',
      'http://www.usenix.org/paper',
      'https://user@www.usenix.org/paper',
      'https://www.usenix.org:8443/paper',
    ]) {
      expect(() => validateExternalHttpsUrl(badUrl), `Main should reject ${badUrl}`).toThrow();
      expect(
        safeMarkdownUrlTransform(badUrl, 'href'),
        `Renderer Markdown should reject ${badUrl}`
      ).toBe('');
    }
    expect(hasForbiddenUrlChars('https://example.com/\u202e')).toBe(true);

    // Composing IME shortcut suppression in Main (`P1-25`)
    expect(
      matchGlobalWorkbenchShortcut({
        type: 'keyDown',
        key: 'j',
        control: true,
        isComposing: true,
      })
    ).toBeNull();
    expect(
      matchGlobalWorkbenchShortcut({
        type: 'keyDown',
        key: 'k',
        control: true,
        keyCode: 229,
      })
    ).toBeNull();
    expect(
      matchGlobalWorkbenchShortcut({
        type: 'keyDown',
        key: 'j',
        control: true,
        isComposing: false,
      })
    ).toBe('toggle-copilot');

    // Verified Telegram Bot reply schema requires messageId + expectedChatId + text (`P0-02`)
    expect(() => IpcSchemas.sendTelegramBotReply.parse({ text: 'missing chat binding' })).toThrow();
    expect(
      IpcSchemas.sendTelegramBotReply.parse({
        messageId: 'msg_123',
        expectedChatId: '987654321',
        text: 'verified reply',
      })
    ).toEqual({
      messageId: 'msg_123',
      expectedChatId: '987654321',
      text: 'verified reply',
    });

    expect(
      computeDipViewBounds(
        { x: 400, y: 100, width: 400, height: 400, visible: true },
        1.25,
        0,
        'embed'
      )
    ).toEqual({
      visible: true,
      bounds: { x: 500, y: 125, width: 500, height: 500 },
    });
  });

  it('exercises authenticated session sync: YouTube continuations & signed-out/503 separation, Bilibili nullable errors, Spotify showId scoping, and bounded reads (P1-09..P1-13)', async () => {
    // 1. Signed-out YouTube fixture containing a suggested channel MUST NOT import anything (`P1-10`)
    const signedOutHtml = `
      <script>ytcfg.set({"LOGGED_IN":false}); var ytInitialData = {"contents":{"twoColumnBrowseResultsRenderer":{"tabs":[{"channelRenderer":{"channelId":"UCsBjURrPoezykLs9EqgamOA","title":{"simpleText":"Suggested Channel"}}}]}}};</script>
      <a href="https://accounts.google.com/ServiceLogin">Sign in</a>
    `;
    const signedOutParsed = extractYouTubeChannelsFromHtml(signedOutHtml);
    expect(signedOutParsed.signedOut).toBe(true);
    expect(signedOutParsed.entries).toEqual([]);

    // 2. Signed-in YouTube fixture with affirmative `FEchannels` tab & continuation token consumes continuation pages & deduplicates (`P1-09`, `P1-10`)
    const signedInPage1Html = `
      <script>
        ytcfg.set({"LOGGED_IN":true,"INNERTUBE_API_KEY":"AIzaSyDummyTestKey1234567890","INNERTUBE_CLIENT_VERSION":"2.20261201.00.00"});
        var ytInitialData = {"contents":{"twoColumnBrowseResultsRenderer":{"tabs":[{"tabRenderer":{"selected":true,"endpoint":{"browseEndpoint":{"browseId":"FEchannels"}},"content":{"sectionListRenderer":{"contents":[
          {"channelRenderer":{"channelId":"UC_x5XG1OV2P6uZZ5FSM9Ttw","title":{"simpleText":"Google Developers \\u4e2d\\u6587"}}},
          {"continuationItemRenderer":{"continuationEndpoint":{"continuationCommand":{"token":"CONT_TOKEN_PAGE_2"}}}}
        ]}}}}]}}};
      </script>
    `;
    const ytFetchCalls: string[] = [];
    let importedYtEntries: Array<{ channelId: string; title: string }> = [];
    const ytReport = await syncYouTubeSubscriptions(
      {
        mediaSession: {
          fetch: async (reqUrl: string) => {
            ytFetchCalls.push(reqUrl);
            if (reqUrl.includes('/feed/channels')) {
              return new Response(signedInPage1Html, { status: 200 });
            }
            return new Response(
              JSON.stringify({
                onResponseReceivedActions: [
                  {
                    appendContinuationItemsAction: {
                      continuationItems: [
                        {
                          channelRenderer: {
                            channelId: 'UCsBjURrPoezykLs9EqgamOA',
                            title: { runs: [{ text: 'Fireship' }] },
                          },
                        },
                        {
                          channelRenderer: {
                            channelId: 'UC_x5XG1OV2P6uZZ5FSM9Ttw',
                            title: { simpleText: 'Duplicate Ignored' },
                          },
                        },
                      ],
                    },
                  },
                ],
              }),
              { status: 200 }
            );
          },
          cookies: {
            get: async () => [{ name: 'SAPISID', value: 'sapisid_fixture' }],
          },
        } as never,
        mediaView: { webContents: { getURL: () => 'https://www.youtube.com/feed/channels' } } as never,
        safeLoadMediaURL: async () => ({
          activeTarget: 'media',
          currentUrl: null,
          isLoading: false,
          lastBlockedUrl: null,
          visible: false,
          embeddedFocused: false,
        }),
      },
      {
        call: async (_method: string, params: Record<string, unknown>) => {
          importedYtEntries = params.entries as Array<{ channelId: string; title: string }>;
          return {
            platform: 'youtube',
            authenticated: true,
            imported: importedYtEntries.length,
            updated: 0,
            skipped: 0,
            ambiguous: [],
            warnings: [],
          };
        },
      } as never
    );
    expect(ytFetchCalls.length).toBe(2);
    expect(ytReport.authenticated).toBe(true);
    expect(importedYtEntries).toEqual([
      { channelId: 'UC_x5XG1OV2P6uZZ5FSM9Ttw', title: 'Google Developers 中文' },
      { channelId: 'UCsBjURrPoezykLs9EqgamOA', title: 'Fireship' },
    ]);

    // 3. YouTube HTTP 503 throws a provider error instead of claiming signed-out (`P1-10`)
    await expect(
      syncYouTubeSubscriptions(
        {
          mediaSession: {
            fetch: async () => new Response('Service Unavailable', { status: 503 }),
          } as never,
          mediaView: { webContents: { getURL: () => '' } } as never,
          safeLoadMediaURL: async () => ({}) as never,
        },
        { call: async () => ({}) as never }
      )
    ).rejects.toThrow(/HTTP 503/);

    // 4. Bilibili `code: -352, data: null` on page 2 preserves page 1 results with warning instead of Zod throwing (`P1-12`)
    let importedBiliEntries: Array<{ uid: string; title: string }> = [];
    const biliReport = await syncBilibiliFollowings(
      {
        mediaSession: {
          fetch: async (reqUrl: string) => {
            if (reqUrl.includes('/nav')) {
              return new Response(
                JSON.stringify({ code: 0, data: { isLogin: true, mid: 123456 } }),
                { status: 200 }
              );
            }
            if (reqUrl.includes('pn=1')) {
              const page1List = Array.from({ length: 50 }, (_, i) => ({
                mid: 1000 + i,
                uname: `UP_${i}`,
              }));
              return new Response(JSON.stringify({ code: 0, data: { list: page1List } }), {
                status: 200,
              });
            }
            return new Response(JSON.stringify({ code: -352, message: '风控', data: null }), {
              status: 200,
            });
          },
        } as never,
        safeLoadMediaURL: async () => ({}) as never,
      },
      {
        call: async (_m: string, params: Record<string, unknown>) => {
          importedBiliEntries = params.entries as Array<{ uid: string; title: string }>;
          return {
            platform: 'bilibili',
            authenticated: true,
            imported: importedBiliEntries.length,
            updated: 0,
            skipped: 0,
            ambiguous: [],
            warnings: [],
          };
        },
      } as never
    );
    expect(importedBiliEntries.length).toBe(50);
    expect(biliReport.warnings.some((w) => w.includes('-352'))).toBe(true);

    // 5. Spotify collection pathname enforcement & duplicate-title disambiguation via `showId` (`P1-11`)
    let spotifySentEntries: unknown[] = [];
    const spotifyOk = await syncSpotifySavedPodcasts(
      {
        safeLoadMediaURL: async () => ({}) as never,
        mediaView: {
          webContents: {
            getURL: () => 'https://open.spotify.com/collection/podcasts',
            executeJavaScript: async () => ({
              signedOut: false,
              invalidDocument: false,
              entries: [
                { showId: '1A2B3C4D5E6F7G8H', title: 'Brief', publisher: 'WSJ' },
                { showId: '9Z8Y7X6W5V4U3T2S', title: 'Brief', publisher: 'ACM Tech' },
              ],
            }),
          },
        } as never,
      },
      {
        call: async (_m: string, params: Record<string, unknown>) => {
          spotifySentEntries = params.entries as unknown[];
          return {
            platform: 'spotify',
            authenticated: true,
            imported: 2,
            updated: 0,
            skipped: 0,
            ambiguous: [],
            warnings: [],
          };
        },
      } as never
    );
    expect(spotifyOk.authenticated).toBe(true);
    expect(spotifySentEntries).toHaveLength(2);

    //Bounded response size check (`P1-13`)
    await expect(
      fetchSessionBoundedText(
        {
          fetch: async () =>
            new Response('X'.repeat(4096), {
              status: 200,
              headers: { 'content-length': '4096' },
            }),
        },
        'https://api.bilibili.com/x/web-interface/nav',
        { maxBytes: 512 }
      )
    ).rejects.toThrow(/上限/);
  });

  it('converges podcast identities across Manual/OPML/Spotify, resolves YouTube @handles, and ingests paper RSS (P1-14, P1-15)', async () => {
    const tmpDir = makeTempDir('meridian-stage4-sources-');
    cleanupDirs.push(tmpDir);
    const db = new MeridianDatabase(tmpDir, 'meridian-test.sqlite');

    try {
      // Manual podcast addition and OPML podcast import MUST converge onto single `(platform='podcast', canonical_handle='rss:...')`
      const manualPod = prepareManualSourceAddition(
        'podcast',
        'https://video-api.wsj.com/podcast/rss/wsj/the-journal',
        'The Journal Manual'
      );
      expect(manualPod.source?.platform).toBe('podcast');
      const r1 = db.upsertSource(manualPod.source!);
      expect(r1.created).toBe(true);

      const opmlParsed = parseOpmlSubscriptionsWithStats(`
        <opml version="2.0"><body>
          <outline text="Podcasts" category="podcast">
            <outline type="rss" text="The Journal OPML" xmlUrl="https://video-api.wsj.com/podcast/rss/wsj/the-journal" />
          </outline>
        </body></opml>
      `);
      const r2 = db.upsertSource(opmlParsed.sources[0]!);
      expect(r2.created).toBe(false);
      expect(r2.record.id).toBe(r1.record.id);

      // Ambiguous Spotify resolution carries distinct `candidateId` per `spotifyShowId`
      const ambigA = await resolveSpotifyShowToPodcastRss('Brief', 'WSJ', {
        spotifyShowId: 'showAlpha12345678',
        lookupImpl: (async () => [{ address: '23.45.67.89', family: 4 }]) as never,
        requestImpl: ((_opts: unknown, cb: (res: unknown) => void) => {
          return Object.assign(new EventEmitter(), {
            destroy() {},
            end() {
              cb(
                Object.assign(
                  Readable.from([
                    Buffer.from(
                      JSON.stringify({
                        results: [
                          {
                            collectionName: 'Brief Daily',
                            artistName: 'WSJ Audio',
                            feedUrl: 'https://feeds.example.com/brief-a.xml',
                            collectionViewUrl: 'https://example.com/a',
                          },
                          {
                            collectionName: 'Brief Weekly',
                            artistName: 'WSJ Audio',
                            feedUrl: 'https://feeds.example.com/brief-b.xml',
                            collectionViewUrl: 'https://example.com/b',
                          },
                        ],
                      })
                    ),
                  ]),
                  { statusCode: 200, headers: { 'content-type': 'application/json' } }
                )
              );
            },
          });
        }) as never,
      });
      expect(ambigA.status).toBe('ambiguous');
      if (ambigA.status === 'ambiguous') {
        expect(ambigA.candidate.candidateId).toBe('spotify:showAlpha12345678');
      }

      // Bare YouTube `@Fireship` and `https://www.youtube.com/@Fireship` resolve to canonical `channel:UC...` (`P1-14`)
      expect(prepareManualSourceAddition('video', '@Fireship')).toEqual({
        youtubeHandleToResolve: '@Fireship',
        customTitle: undefined,
      });
      expect(
        prepareManualSourceAddition('video', 'https://www.youtube.com/@Fireship', 'Fireship')
      ).toEqual({
        youtubeHandleToResolve: 'https://www.youtube.com/@Fireship',
        customTitle: 'Fireship',
      });
      expect(
        extractYouTubeChannelIdFromChannelHtml(
          '<html><head><link rel="canonical" href="https://www.youtube.com/channel/UCsBjURrPoezykLs9EqgamOA"><meta property="og:title" content="Fireship - YouTube"></head></html>'
        )
      ).toEqual({
        channelId: 'UCsBjURrPoezykLs9EqgamOA',
        title: 'Fireship',
      });

      const resolvedHandleSrc = await resolveYouTubeHandleToSource('@Fireship', undefined, {
        lookupImpl: (async () => [{ address: '142.250.190.46', family: 4 }]) as never,
        requestImpl: ((_opts: unknown, cb: (res: unknown) => void) => {
          return Object.assign(new EventEmitter(), {
            destroy() {},
            end() {
              cb(
                Object.assign(
                  Readable.from([
                    Buffer.from(
                      '<link rel="canonical" href="https://www.youtube.com/channel/UCsBjURrPoezykLs9EqgamOA"><title>Fireship - YouTube</title>'
                    ),
                  ]),
                  { statusCode: 200, headers: { 'content-type': 'text/html' } }
                )
              );
            },
          });
        }) as never,
      });
      expect(resolvedHandleSrc.platform).toBe('youtube');
      expect(resolvedHandleSrc.canonicalHandle).toBe('channel:UCsBjURrPoezykLs9EqgamOA');

      // Manual Paper RSS source (`paper` / `paper_rss`) actually ingests academic paper items! (`P1-14`)
      const paperFeedPrep = prepareManualSourceAddition(
        'paper',
        'https://rss.arxiv.org/rss/cs.OS',
        'arXiv OS RSS'
      );
      const paperSrc = db.upsertSource(paperFeedPrep.source!).record;
      const samplePaperRss = `<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0"><channel><title>cs.OS updates</title>
          <item>
            <title>Deterministic Microkernel IPC Verification</title>
            <link>https://arxiv.org/abs/2601.12345</link>
            <guid>oai:arXiv.org:2601.12345</guid>
            <description>Formal verification of zero-copy IPC under seL4.</description>
            <pubDate>Mon, 12 Jan 2026 00:00:00 GMT</pubDate>
          </item>
        </channel></rss>`;
      const parsedPapers = parsePaperRssOrAtomFeedXml(samplePaperRss, paperSrc);
      expect(parsedPapers).toHaveLength(1);
      expect(parsedPapers[0]?.partition).toBe('paper');
      expect(parsedPapers[0]?.pdfUrl).toBe('https://arxiv.org/pdf/2601.12345.pdf');

      // Unsupported source without feedUrl records an explicit error rather than silently succeeding with 0 items
      const badSrc = db.upsertSource({
        kind: 'paper',
        platform: 'paper_rss',
        canonicalHandle: 'rss:missing',
        title: 'Broken Paper Source',
        feedUrl: null,
        siteUrl: 'https://example.org',
      }).record;
      const badSync = await syncSingleSource(db, badSrc);
      expect(badSync.error).toMatch(/不支持的订阅源类型或缺少订阅地址/);
    } finally {
      db.close();
    }
  });

  it('parses actual CSS stylesheets (tokens.css & workbench.css) to verify WCAG 2.1 AA >= 4.5:1 including placeholders, font inheritance, and verified citations (P1-22, P1-28, P2-02, P2-03)', () => {
    const repoRoot = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');
    const tokensCss = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/styles/tokens.css'),
      'utf8'
    );
    const workbenchCss = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/styles/workbench.css'),
      'utf8'
    );

    const darkVars = parseCssThemeVariables(tokensCss, ':root');
    const paperVars = parseCssThemeVariables(tokensCss, "[data-theme='paper']");

    for (const [themeLabel, vars] of [
      ['CSS Obsidian Dark', darkVars],
      ['CSS Archival Paper', paperVars],
      ['CSS Matcha', parseCssThemeVariables(tokensCss, "[data-theme='matcha']")],
    ] as const) {
      const surfaces = [
        ['--bg-canvas', vars['--bg-canvas']!],
        ['--bg-surface-1', vars['--bg-surface-1']!],
        ['--bg-surface-2', vars['--bg-surface-2']!],
        ['--bg-inset', vars['--bg-inset']!],
        ['--accent-signal-soft', vars['--accent-signal-soft']!],
      ];
      const readableFgs = [
        '--ink-primary',
        '--ink-secondary',
        '--ink-tertiary',
        '--ink-muted',
        '--accent-signal',
        '--accent-signal-text',
        '--semantic-verified',
        '--semantic-caution',
        '--semantic-danger',
        '--semantic-info',
      ];
      for (const fgVar of readableFgs) {
        const fgHex = vars[fgVar]!;
        for (const [bgName, bgHex] of surfaces) {
          const ratio = computeWcagContrastRatio(fgHex, bgHex);
          expect(
            ratio,
            `${themeLabel} ${fgVar} (${fgHex}) on ${bgName} (${bgHex}) = ${ratio.toFixed(2)}`
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
      expect(
        computeWcagContrastRatio(vars['--accent-on-solid']!, vars['--accent-signal-text']!)
      ).toBeGreaterThanOrEqual(4.5);

      // WCAG 2.2 SC 1.4.11 non-text contrast >= 3.0:1 for `--border-control` across all surfaces
      const borderControlHex = vars['--border-control']!;
      expect(borderControlHex).toMatch(/^#[0-9a-f]{6}$/i);
      for (const [bgName, bgHex] of surfaces) {
        const borderRatio = computeWcagContrastRatio(borderControlHex, bgHex);
        expect(
          borderRatio,
          `${themeLabel} --border-control (${borderControlHex}) on ${bgName} (${bgHex}) = ${borderRatio.toFixed(2)}`
        ).toBeGreaterThanOrEqual(3.0);
      }
    }

    // Verify universal accessible placeholder rule & control font inheritance in `workbench.css`
    expect(workbenchCss).toMatch(
      /input::placeholder,\s*textarea::placeholder\s*\{[^}]*color:\s*var\(--ink-tertiary\);[^}]*opacity:\s*1;/
    );
    expect(workbenchCss).toMatch(
      /button,\s*input,\s*select,\s*textarea\s*\{[^}]*font-family:\s*inherit;/
    );
    expect(workbenchCss).toContain('grid-template-rows: 52px minmax(0, 1fr);');

    // Simplex largest-remainder formatting always sums to exact 1.00 even when all sliders are 0 (`P2-03`)
    const zeroWeights = formatSimplexWeightStrings(computeSimplexWeights(0, 0, 0));
    const displayedSum =
      Number(zeroWeights.depth) + Number(zeroWeights.recency) + Number(zeroWeights.novelty);
    expect(displayedSum).toBeCloseTo(1.0, 6);

    // Citation validation rejects out-of-range `[p. 999]` and defangs forged `#meridian-page-99` (`P1-22`)
    const transformed = linkifyVerifiedPageCitations(
      'Valid [p. 2], out-of-range [p. 999], forged [spoof](#meridian-page-2), and `[p. 1]` in code.',
      3
    );
    expect(transformed).toContain('[\\[p. 2\\]](#meridian-page-2)');
    expect(transformed).toContain('out-of-range [p. 999]');
    expect(transformed).not.toContain('#meridian-page-999');
    expect(transformed).toContain('[spoof](#untrusted-citation-anchor)');
    expect(transformed).toContain('`[p. 1]`');

    expect(
      shouldSuppressWorkbenchSingleKeyShortcut({
        key: 'b',
        occlusionCount: 0,
        embeddedStageFocused: false,
        activeTagName: 'DIV',
      })
    ).toBe(false);
    expect(
      shouldSuppressWorkbenchSingleKeyShortcut({
        key: 'b',
        occlusionCount: 0,
        embeddedStageFocused: true,
        activeTagName: 'DIV',
      })
    ).toBe(true);

    // Preload origin gate check
    const preloadCjs = fs.readFileSync(
      path.join(repoRoot, 'dist-electron/electron/preload.cjs'),
      'utf8'
    );
    expect(preloadCjs).toContain('isTrustedWorkbenchDocumentLocation');
    expect(preloadCjs).not.toMatch(/require\(["']\.\//);
  });

  it('verifies Round-3 security, sync, SQLite v4->v6 migration, and browser bundle isolation invariants (P0-R2-01, P0-01, P1-01, P1-07, P1-10..P1-17)', async () => {
    const repoRoot = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');

    // 1. `P0-R2-01`: Renderer source files and built assets MUST NOT reference Node `Buffer.`
    const rendererFiles = [
      'src/renderer/App.tsx',
      'src/renderer/design-tokens.ts',
      'src/renderer/meridian-api.ts',
      'src/renderer/components/CopilotPane.tsx',
      'src/renderer/components/DiscoveryTuner.tsx',
      'src/renderer/components/MarkdownArticle.tsx',
      'src/renderer/components/MessagingInbox.tsx',
      'src/renderer/components/Overlays.tsx',
      'src/renderer/components/PodcastAudioBar.tsx',
      'src/renderer/components/Research.tsx',
      'src/renderer/components/SubscriptionWizard.tsx',
      'src/renderer/i18n/index.ts',
    ];
    for (const relPath of rendererFiles) {
      const src = fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
      expect(src, `${relPath} must not reference Node Buffer`).not.toMatch(/\bBuffer\./);
    }
    const distAssetsDir = path.join(repoRoot, 'dist/assets');
    if (fs.existsSync(distAssetsDir)) {
      for (const entry of fs.readdirSync(distAssetsDir)) {
        if (!entry.endsWith('.js')) continue;
        const bundleText = fs.readFileSync(path.join(distAssetsDir, entry), 'utf8');
        expect(bundleText, `dist/assets/${entry} must not contain Buffer.byteLength`).not.toContain(
          'Buffer.byteLength'
        );
      }
    }

    // 2. `P0-01`: Execute compiled `preload.cjs` in an isolated VM context against exact document targets
    const preloadCjsSource = fs.readFileSync(
      path.join(repoRoot, 'dist-electron/electron/preload.cjs'),
      'utf8'
    );
    const runPreloadWith = (href: string, argv: string[]): boolean => {
      let exposed = false;
      const parsed = new URL(href);
      const sandbox: Record<string, unknown> = {
        module: { exports: {} },
        exports: {},
        process: { argv },
        URL,
        require: (id: string) => {
          if (id === 'electron') {
            return {
              contextBridge: {
                exposeInMainWorld: (name: string) => {
                  if (name === 'meridian') exposed = true;
                },
              },
              ipcRenderer: {
                invoke: async () => ({}),
                on: () => {},
                removeListener: () => {},
              },
            };
          }
          throw new Error(`Unexpected require(${id})`);
        },
        location: {
          href: parsed.href,
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          origin: parsed.origin,
          pathname: parsed.pathname,
          search: parsed.search,
        },
      };
      sandbox.globalThis = sandbox;
      vm.runInNewContext(preloadCjsSource, sandbox);
      return exposed;
    };

    const trustedFileArg = ['electron', '--meridian-trusted-doc=file:///opt/meridian/dist/index.html'];
    expect(runPreloadWith('file:///opt/meridian/dist/index.html', trustedFileArg)).toBe(true);
    expect(runPreloadWith('file:///opt/meridian/dist/index.html#papers', trustedFileArg)).toBe(true);
    expect(runPreloadWith('file:///tmp/unrelated.html', trustedFileArg)).toBe(false);
    expect(runPreloadWith('http://127.0.0.1:5179/', trustedFileArg)).toBe(false);

    const trustedDevArg = ['electron', '--meridian-trusted-doc=http://127.0.0.1:5179'];
    expect(runPreloadWith('http://127.0.0.1:5179/', trustedDevArg)).toBe(true);
    expect(runPreloadWith('http://127.0.0.1:5179/other.html', trustedDevArg)).toBe(false);
    expect(runPreloadWith('http://127.0.0.1:5555/', trustedDevArg)).toBe(false);
    expect(runPreloadWith('file:///opt/meridian/dist/index.html', trustedDevArg)).toBe(false);
    expect(runPreloadWith('file:///tmp/unrelated.html', ['electron'])).toBe(false);

    // 3. `P1-01`: Google auth eligibility rejects unrelated `.google.com` hosts/paths
    expect(isGoogleAuthFlowUrl('https://accounts.google.com/')).toBe(true);
    expect(isGoogleAuthFlowUrl('https://accounts.google.com/v3/signin/identifier')).toBe(true);
    expect(isGoogleAuthFlowUrl('https://www.google.com/accounts-news')).toBe(false);
    expect(isGoogleAuthFlowUrl('https://calendar.google.com/signing')).toBe(false);
    expect(isGoogleAuthFlowUrl('https://myaccount.google.com/security')).toBe(false);

    // 4. `P1-07`: Exact PDF MIME essence & validated redirect destination checks
    expect(
      isAcceptableRemotePdfDocumentResponse({
        url: 'https://arxiv.org/pdf/2601.00001.pdf',
        statusCode: 200,
        responseHeaders: { 'Content-Type': ['application/pdf'] },
      })
    ).toBe(true);
    expect(
      isAcceptableRemotePdfDocumentResponse({
        url: 'https://arxiv.org/pdf/2601.00001.pdf',
        statusCode: 200,
        responseHeaders: { 'Content-Type': ['text/html; note="application/pdf"'] },
      })
    ).toBe(false);
    expect(
      isAcceptableRemotePdfDocumentResponse({
        url: 'https://arxiv.org/pdf/2601.00001.pdf',
        statusCode: 200,
        responseHeaders: { 'Content-Type': ['application/octet-stream'] },
      })
    ).toBe(false);
    expect(
      isAcceptableRemotePdfDocumentResponse({
        url: 'https://arxiv.org/pdf/2601.00001.pdf',
        statusCode: 300,
        responseHeaders: { 'Content-Type': ['text/html'] },
      })
    ).toBe(false);
    expect(
      isAcceptableRemotePdfDocumentResponse({
        url: 'https://arxiv.org/pdf/2601.00001.pdf',
        statusCode: 302,
        responseHeaders: { 'Content-Type': ['text/html'] },
      })
    ).toBe(false);
    expect(
      isAcceptableRemotePdfDocumentResponse({
        url: 'https://arxiv.org/pdf/2601.00001.pdf',
        statusCode: 302,
        responseHeaders: {
          'Content-Type': ['text/html'],
          Location: ['https://evil.example/payload.pdf'],
        },
      })
    ).toBe(false);
    expect(
      isAcceptableRemotePdfDocumentResponse({
        url: 'https://arxiv.org/pdf/2601.00001',
        statusCode: 302,
        responseHeaders: {
          'Content-Type': ['text/html'],
          Location: ['https://arxiv.org/pdf/2601.00001.pdf'],
        },
      })
    ).toBe(true);

    // 5. `P1-10`: YouTube requires positive `"LOGGED_IN": true` and browse-results scoping
    const unverifiedYtHtml = `<script>var ytInitialData = {"contents":{"twoColumnBrowseResultsRenderer":{"tabs":[{"channelRenderer":{"channelId":"UCsBjURrPoezykLs9EqgamOA","title":{"simpleText":"Suggested Channel"}}}]}}};</script>`;
    const unverifiedParsed = extractYouTubeChannelsFromHtml(unverifiedYtHtml);
    expect(unverifiedParsed.signedOut).toBe(true);
    expect(unverifiedParsed.entries).toEqual([]);

    const watchPageLoggedInHtml = `<script>ytcfg.set({"LOGGED_IN":true}); var ytInitialData = {"contents":{"twoColumnWatchNextResults":{"secondaryResults":{"channelRenderer":{"channelId":"UCsBjURrPoezykLs9EqgamOA","title":{"simpleText":"Watch Sidebar Channel"}}}}}};</script>`;
    const watchParsed = extractYouTubeChannelsFromHtml(watchPageLoggedInHtml);
    expect(watchParsed.entries).toEqual([]);

    // 6. `P1-11`: Execute `STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS` against real DOM with recommendations & wrong path
    const runSpotifyReaderOnDom = async (pathname: string, bodyHtml: string) => {
      const dom = parseHTML(`<!doctype html><html><body>${bodyHtml}</body></html>`);
      const fn = staticDomReader(
        'location',
        'document',
        `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
      );
      return (await fn(
        { origin: 'https://open.spotify.com', pathname },
        dom.document
      )) as {
        signedOut: boolean;
        invalidDocument: boolean;
        entries: Array<{ showId: string; title: string; publisher: string }>;
      };
    };

    const mixedSpotifyHtml = `
      <main>
        <section aria-label="Your Shows">
          <h2>Podcasts</h2>
          <div data-testid="grid-container">
            <div data-encore-id="card">
              <a href="/show/1SavedShowId12345678">The Journal.</a>
              <p>The Journal.</p>
              <p>The Wall Street Journal</p>
            </div>
          </div>
        </section>
        <section>
          <h2>Recommended for you</h2>
          <div data-testid="grid-container">
            <div data-encore-id="card">
              <a href="/show/9RecomShowId87654321">Unrelated Recommended Show</a>
              <p>Unrelated Recommended Show</p>
              <p>Promo Network</p>
            </div>
          </div>
        </section>
      </main>
    `;
    const podcastsDomRes = await runSpotifyReaderOnDom('/collection/podcasts', mixedSpotifyHtml);
    expect(podcastsDomRes.invalidDocument).toBe(false);
    expect(podcastsDomRes.entries).toEqual([
      {
        showId: '1SavedShowId12345678',
        title: 'The Journal.',
        publisher: 'The Wall Street Journal',
      },
    ]);

    const tracksDomRes = await runSpotifyReaderOnDom('/collection/tracks', mixedSpotifyHtml);
    expect(tracksDomRes.invalidDocument).toBe(true);
    expect(tracksDomRes.entries).toEqual([]);

    // 7. `P1-12`: Bilibili `/nav` `code: -352, data: null` throws risk-control error instead of masquerading as signed-out
    let biliLoginOpened = false;
    await expect(
      syncBilibiliFollowings(
        {
          mediaSession: {
            fetch: async () =>
              new Response(JSON.stringify({ code: -352, message: '风控拦截', data: null }), {
                status: 200,
              }),
          } as never,
          safeLoadMediaURL: async () => {
            biliLoginOpened = true;
            return {} as never;
          },
        },
        { call: async () => ({}) as never }
      )
    ).rejects.toThrow(/code=-352/);
    expect(biliLoginOpened).toBe(false);

    // 8. `P1-13`: Stalled streaming body that ignores AbortSignal still enforces bounded deadline
    const t0 = Date.now();
    await expect(
      fetchSessionBoundedText(
        {
          fetch: async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start() {
                  // Intentionally stalls forever without listening to AbortSignal
                },
              }),
              { status: 200 }
            ),
        },
        'https://www.youtube.com/feed/channels',
        { timeoutMs: 25 }
      )
    ).rejects.toThrow(/超时/);
    expect(Date.now() - t0).toBeLessThan(500);

    // 9. `P1-14`: Generic conference Atom feed citing `arxiv.org` in `<summary>` keeps its own identity + CJK `@handle`
    const confAtomCitingArxiv = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>ACM SOSP Proceedings</title>
        <id>https://example.org/sosp/feed.atom</id>
        <entry>
          <id>https://example.org/article/1</id>
          <title>Sovereign Kernel Scheduling</title>
          <link rel="alternate" href="https://example.org/article/1" />
          <link title="pdf" type="application/pdf" href="https://example.org/article/1.pdf" />
          <updated>2026-11-10T00:00:00Z</updated>
          <summary>Extends prior work at https://arxiv.org/abs/2401.12345 with zero-copy IPC.</summary>
        </entry>
      </feed>`;
    const confItems = parsePaperRssOrAtomFeedXml(confAtomCitingArxiv, {
      id: 'src_sosp',
      kind: 'paper',
      platform: 'paper_rss',
      canonicalHandle: 'rss:https://example.org/sosp/feed.atom',
      title: 'ACM SOSP',
      feedUrl: 'https://example.org/sosp/feed.atom',
      siteUrl: 'https://example.org/sosp',
      avatarUrl: null,
      subscribed: true,
      enabled: true,
      lastSyncedAt: null,
      lastError: null,
      meta: {},
      createdAt: '2026-12-01T00:00:00.000Z',
    });
    expect(confItems).toHaveLength(1);
    expect(confItems[0]!.url).toBe('https://example.org/article/1');
    expect(confItems[0]!.venue).toBe('ACM SOSP');
    expect(confItems[0]!.url).not.toContain('arxiv.org');

    const cjkHandlePrep = prepareManualSourceAddition('video', '@极客系统研究');
    expect(cjkHandlePrep.youtubeHandleToResolve).toBe('@极客系统研究');

    // 10. `P1-15`, `P1-16`, `P1-17`: Real SQLite v4 -> v6 collision migration, exact SQL item count > 500, and failed sync freshness
    const tmpDir = makeTempDir('meridian-stage4-v4mig-');
    cleanupDirs.push(tmpDir);
    const migDbPath = path.join(tmpDir, 'meridian.sqlite');
    const rawV4 = new DatabaseSync(migDbPath);
    rawV4.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      INSERT INTO schema_migrations(version) VALUES (1), (2), (3), (4);
      CREATE TABLE sources (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        platform TEXT NOT NULL,
        canonical_handle TEXT NOT NULL,
        title TEXT NOT NULL,
        feed_url TEXT,
        site_url TEXT NOT NULL,
        avatar_url TEXT,
        subscribed INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_synced_at TEXT,
        last_error TEXT,
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE(platform, canonical_handle)
      );
      CREATE TABLE items (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
        platform TEXT NOT NULL,
        canonical_external_id TEXT NOT NULL,
        partition TEXT NOT NULL,
        venue TEXT,
        title TEXT NOT NULL,
        author TEXT,
        url TEXT NOT NULL,
        media_url TEXT,
        pdf_url TEXT,
        local_pdf_path TEXT,
        thumbnail_url TEXT,
        published_at TEXT NOT NULL,
        duration_sec INTEGER,
        summary_text TEXT NOT NULL DEFAULT '',
        content_md TEXT NOT NULL DEFAULT '',
        fulltext_status TEXT NOT NULL DEFAULT 'abstract_only',
        pages_json TEXT NOT NULL DEFAULT '[]',
        transcript_kind TEXT NOT NULL DEFAULT 'none',
        transcript_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        metrics_json TEXT NOT NULL DEFAULT '{}',
        discovery_json TEXT,
        ai_digest_md TEXT,
        ai_provenance TEXT NOT NULL DEFAULT 'none',
        is_read INTEGER NOT NULL DEFAULT 0,
        is_starred INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE(platform, canonical_external_id)
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        bridge_type TEXT NOT NULL,
        thread_name TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        body TEXT NOT NULL,
        is_redacted INTEGER NOT NULL DEFAULT 0,
        received_at TEXT NOT NULL,
        is_unread INTEGER NOT NULL DEFAULT 1,
        priority TEXT NOT NULL DEFAULT 'normal',
        ai_summary TEXT,
        ai_draft_reply TEXT,
        ai_provenance TEXT NOT NULL DEFAULT 'none',
        dedupe_key TEXT NOT NULL UNIQUE,
        meta_json TEXT NOT NULL DEFAULT '{}'
      );
    `);
    // Insert disabled legacy `podcast` record with historical `last_synced_at`, plus active `podcast_rss` record
    rawV4
      .prepare(
        `INSERT INTO sources (id, kind, platform, canonical_handle, title, feed_url, site_url, enabled, subscribed, created_at, last_synced_at)
         VALUES ('src_old_pod', 'podcast', 'podcast', 'rss:https://video-api.wsj.com/podcast/rss/wsj/the-journal', 'The Journal Legacy',
                 'https://video-api.wsj.com/podcast/rss/wsj/the-journal', 'https://www.wsj.com', 0, 0, '2026-12-01T00:00:00.000Z', '2026-12-10T08:00:00.000Z')`
      )
      .run();
    rawV4
      .prepare(
        `INSERT INTO sources (id, kind, platform, canonical_handle, title, feed_url, site_url, enabled, subscribed, created_at, last_synced_at)
         VALUES ('src_active_rss', 'podcast', 'podcast_rss', 'rss:https://video-api.wsj.com/podcast/rss/wsj/the-journal', 'The Journal Active',
                 'https://video-api.wsj.com/podcast/rss/wsj/the-journal', 'https://www.wsj.com', 1, 1, '2026-12-05T00:00:00.000Z', NULL)`
      )
      .run();
    rawV4.close();

    const upgradedDb = new MeridianDatabase(tmpDir);
    try {
      const migratedPod = upgradedDb
        .listSources(true)
        .filter((s) => s.feedUrl === 'https://video-api.wsj.com/podcast/rss/wsj/the-journal');
      expect(migratedPod).toHaveLength(1);
      expect(migratedPod[0]!.platform).toBe('podcast');
      expect(migratedPod[0]!.subscribed).toBe(true);
      expect(migratedPod[0]!.enabled).toBe(true);
      expect(migratedPod[0]!.lastSyncedAt).toBe('2026-12-10T08:00:00.000Z');

      // Failed sync on a brand-new source MUST leave `lastSyncedAt === null` (`P1-17`)
      const freshNewsletter = upgradedDb.upsertSource({
        kind: 'newsletter',
        platform: 'rss',
        canonicalHandle: 'rss:https://blog.example.com/feed.xml',
        title: 'Systems Blog',
        feedUrl: 'https://blog.example.com/feed.xml',
        siteUrl: 'https://blog.example.com',
      }).record;
      upgradedDb.markSourceSynced(freshNewsletter.id, 'ENOTFOUND blog.example.com');
      const afterErr = upgradedDb
        .listSources(true)
        .find((s) => s.id === freshNewsletter.id)!;
      expect(afterErr.lastSyncedAt).toBeNull();
      expect(afterErr.lastError).toBe('ENOTFOUND blog.example.com');

      // Insert 505 subscribed newsletter items -> `countVisibleLedgerItems()` MUST return >= 505 (`P1-16`)
      for (let idx = 0; idx < 505; idx++) {
        upgradedDb.upsertItem({
          sourceId: freshNewsletter.id,
          platform: 'rss',
          canonicalExternalId: `nl_${idx}`,
          partition: 'newsletter',
          url: `https://blog.example.com/posts/${idx}`,
          title: `Post #${idx}`,
          publishedAt: '2026-12-13T00:00:00.000Z',
          summaryText: 'Summary',
          contentMd: 'Body',
        });
      }
      expect(upgradedDb.countVisibleLedgerItems()).toBe(505);
    } finally {
      upgradedDb.close();
    }
  });

  it('verifies Round-4 unit & data-integrity regressions: statfs RAM verification, YouTube selected-tab scoping, Spotify positive saved-library container, oversized body cancel deadline, and SQLite v5->v7 migration preservation (P1-08, P1-10, P1-11, P1-13, P1-15)', async () => {
    // 1. `P1-08`: `resolveVerifiedRamTmpfsRoot` positively verifies `TMPFS_MAGIC`/`RAMFS_MAGIC` and rejects disk filesystems
    expect(
      resolveVerifiedRamTmpfsRoot('/dev/shm', () => ({ type: LINUX_TMPFS_MAGIC }))
    ).toBe('/dev/shm');
    expect(
      resolveVerifiedRamTmpfsRoot('/dev/shm', () => ({ type: LINUX_RAMFS_MAGIC }))
    ).toBe('/dev/shm');
    // `EXT4_SUPER_MAGIC` (`0xef53`) MUST be rejected (`null` -> pure in-memory OTR Electron partition fallback)
    expect(resolveVerifiedRamTmpfsRoot('/dev/shm', () => ({ type: 0xef53 }))).toBeNull();
    expect(
      resolveVerifiedRamTmpfsRoot('/nonexistent-meridian-ram-path', () => ({
        type: LINUX_TMPFS_MAGIC,
      }))
    ).toBeNull();

    // 2. `P1-10`: Signed-in YouTube fixtures with unselected suggested tabs, guide entries, single channel profile header, or unscoped fragments
    const unselectedAndGuideYtHtml = `
      <script>
        ytcfg.set({"LOGGED_IN":true});
        var ytInitialData = {
          "guide":{"guideRenderer":{"items":[{"channelRenderer":{"channelId":"UC1111111111111111111111","title":{"simpleText":"Guide Suggested"}}}]}},
          "contents":{"twoColumnBrowseResultsRenderer":{"tabs":[
            {"tabRenderer":{"selected":true,"endpoint":{"browseEndpoint":{"browseId":"FEchannels"}},"content":{"sectionListRenderer":{"contents":[
              {"channelRenderer":{"channelId":"UC_x5XG1OV2P6uZZ5FSM9Ttw","title":{"simpleText":"Subscribed Channel"}}}
            ]}}}},
            {"tabRenderer":{"selected":false,"title":"Recommended","endpoint":{"browseEndpoint":{"browseId":"FEexplore"}},"content":{"sectionListRenderer":{"contents":[
              {"channelRenderer":{"channelId":"UC2222222222222222222222","title":{"simpleText":"Unselected Tab Suggested"}}}
            ]}}}}
          ]}}
        };
      </script>
    `;
    const scopedYt = extractYouTubeChannelsFromHtml(unselectedAndGuideYtHtml);
    expect(scopedYt.signedOut).toBe(false);
    expect(scopedYt.entries).toEqual([
      { channelId: 'UC_x5XG1OV2P6uZZ5FSM9Ttw', title: 'Subscribed Channel' },
    ]);

    const unscopedFragmentsHtml = `
      <script>
        ytcfg.set({"LOGGED_IN":true});
        window.__OTHER_DATA__ = {"channelRenderer":{"channelId":"UC3333333333333333333333","title":{"simpleText":"Loose Fragment"}},"continuationCommand":{"token":"UNSCOPED_CONT"}};
      </script>
    `;
    const unscopedParsed = extractYouTubeChannelsFromHtml(unscopedFragmentsHtml);
    expect(unscopedParsed.entries).toEqual([]);
    expect(unscopedParsed.continuationTokens).toEqual([]);

    const foreignProfileYtHtml = `
      <script>
        ytcfg.set({"LOGGED_IN":true});
        var ytInitialData = {
          "header":{"c4TabbedHeaderRenderer":{"channelId":"UC4444444444444444444444"}},
          "contents":{"twoColumnBrowseResultsRenderer":{"tabs":[{"tabRenderer":{"selected":true,"content":{"sectionListRenderer":{"contents":[
            {"channelRenderer":{"channelId":"UC5555555555555555555555","title":{"simpleText":"Featured Sister Channel"}}}
          ]}}}}]}}
        };
      </script>
    `;
    expect(extractYouTubeChannelsFromHtml(foreignProfileYtHtml).entries).toEqual([]);

    // 3. `P1-11`: Spotify `/collection/podcasts` requires positive saved-library identification and rejects "You might also like"
    const runSpotifyReader = async (bodyHtml: string) => {
      const dom = parseHTML(`<!doctype html><html><body>${bodyHtml}</body></html>`);
      const fn = staticDomReader(
        'location',
        'document',
        `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
      );
      return (await fn(
        { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
        dom.document
      )) as {
        signedOut: boolean;
        invalidDocument: boolean;
        entries: Array<{ showId: string; title: string; publisher: string }>;
      };
    };

    const mightAlsoLikeHtml = `
      <main>
        <section>
          <h2>Your shows</h2>
          <div role="grid">
            <div data-encore-id="card">
              <a href="/show/1SavedShowId12345678">Subscribed Podcast</a>
              <p>Subscribed Podcast</p>
              <p>Trusted Publisher</p>
            </div>
          </div>
        </section>
        <section>
          <h2>You might also like</h2>
          <div role="grid">
            <div data-encore-id="card">
              <a href="/show/8MightAlsoLike876543">Unrelated Suggestion</a>
              <p>Unrelated Suggestion</p>
              <p>Promo Studio</p>
            </div>
          </div>
        </section>
        <section>
          <h2>Unidentified Promo Shelf</h2>
          <div role="grid">
            <div data-encore-id="card">
              <a href="/show/7UnknownShelf7654321">Unknown Shelf Show</a>
            </div>
          </div>
        </section>
      </main>
    `;
    const spotifyScoped = await runSpotifyReader(mightAlsoLikeHtml);
    expect(spotifyScoped.invalidDocument).toBe(false);
    expect(spotifyScoped.entries).toEqual([
      {
        showId: '1SavedShowId12345678',
        title: 'Subscribed Podcast',
        publisher: 'Trusted Publisher',
      },
    ]);

    const onlyUnidentifiedShelfHtml = `
      <main>
        <section>
          <h2>Curated For Weekend</h2>
          <div role="grid">
            <div data-encore-id="card">
              <a href="/show/7UnknownShelf7654321">Unknown Shelf Show</a>
            </div>
          </div>
        </section>
      </main>
    `;
    const unidentifiedRes = await runSpotifyReader(onlyUnidentifiedShelfHtml);
    expect(unidentifiedRes.invalidDocument).toBe(true);
    expect(unidentifiedRes.entries).toEqual([]);

    // 4. `P1-13`: Oversized response stream whose `cancel()` never resolves still settles strictly within deadline
    const tCancelStart = Date.now();
    await expect(
      fetchSessionBoundedText(
        {
          fetch: async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new Uint8Array([65, 66]));
                },
                cancel() {
                  return new Promise<void>(() => {
                    // Intentionally hangs forever
                  });
                },
              }),
              { status: 200 }
            ),
        },
        'https://www.youtube.com/feed/channels',
        { maxBytes: 1, timeoutMs: 25 }
      )
    ).rejects.toThrow(/超出安全字节上限/);
    expect(Date.now() - tCancelStart).toBeLessThan(200);

    // 5. `P1-15`: Real SQLite v5 -> v7 upgrade preserves intentionally disabled newsletter AND reconciles colliding `podcast` / `podcast_rss` items
    const v5Dir = makeTempDir('meridian-stage4-v5mig-');
    cleanupDirs.push(v5Dir);
    const v5Path = path.join(v5Dir, 'meridian.sqlite');
    const rawV5 = new DatabaseSync(v5Path);
    rawV5.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      INSERT INTO schema_migrations(version) VALUES (1), (2), (3), (4), (5);
      CREATE TABLE sources (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        platform TEXT NOT NULL,
        canonical_handle TEXT NOT NULL,
        title TEXT NOT NULL,
        feed_url TEXT,
        site_url TEXT NOT NULL,
        avatar_url TEXT,
        subscribed INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_synced_at TEXT,
        last_error TEXT,
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE(platform, canonical_handle)
      );
      CREATE TABLE items (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
        platform TEXT NOT NULL,
        canonical_external_id TEXT NOT NULL,
        partition TEXT NOT NULL,
        venue TEXT,
        title TEXT NOT NULL,
        author TEXT,
        url TEXT NOT NULL,
        media_url TEXT,
        pdf_url TEXT,
        local_pdf_path TEXT,
        thumbnail_url TEXT,
        published_at TEXT NOT NULL,
        duration_sec INTEGER,
        summary_text TEXT NOT NULL DEFAULT '',
        content_md TEXT NOT NULL DEFAULT '',
        fulltext_status TEXT NOT NULL DEFAULT 'abstract_only',
        pages_json TEXT NOT NULL DEFAULT '[]',
        transcript_kind TEXT NOT NULL DEFAULT 'none',
        transcript_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        metrics_json TEXT NOT NULL DEFAULT '{}',
        discovery_json TEXT,
        ai_digest_md TEXT,
        ai_provenance TEXT NOT NULL DEFAULT 'none',
        ai_model_id TEXT,
        ai_grounding_json TEXT,
        is_read INTEGER NOT NULL DEFAULT 0,
        is_starred INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE(platform, canonical_external_id)
      );
      CREATE TABLE copilot_threads (
        id TEXT PRIMARY KEY,
        context_kind TEXT NOT NULL,
        context_id TEXT NOT NULL,
        messages_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE(context_kind, context_id)
      );
      INSERT INTO sources (id, kind, platform, canonical_handle, title, feed_url, site_url, subscribed, enabled)
      VALUES
        ('src_disabled_nl', 'newsletter', 'rss', 'rss:https://disabled.example.com/feed.xml', 'Intentionally Paused Newsletter', 'https://disabled.example.com/feed.xml', 'https://disabled.example.com', 1, 0),
        ('src_pod_can', 'podcast', 'podcast', 'rss:https://pod.example.com/feed.xml', 'Canonical Podcast', 'https://pod.example.com/feed.xml', 'https://pod.example.com', 1, 1);
      INSERT INTO items (id, source_id, platform, canonical_external_id, partition, title, url, media_url, transcript_kind, transcript_json, published_at, is_read, is_starred, ai_digest_md, ai_provenance)
      VALUES
        ('item_pod_can', 'src_pod_can', 'podcast', 'pod:rss:https://pod.example.com/feed.xml::ep-1', 'podcast', 'Episode 1 Canonical', 'https://pod.example.com/ep1', NULL, 'none', '[]', '2026-12-12T00:00:00.000Z', 0, 0, NULL, 'none'),
        ('item_pod_leg', 'src_pod_can', 'podcast_rss', 'pod:rss:https://pod.example.com/feed.xml::ep-1', 'podcast', 'Episode 1 Legacy', 'https://pod.example.com/ep1', 'https://video-api.wsj.com/podcast/ep1.mp3', 'timed', '[{"startSec":5,"text":"Verified WSJ timed intro"}]', '2026-12-12T00:00:00.000Z', 1, 1, 'Preserved legacy digest', 'local_extractive');
      INSERT INTO copilot_threads (id, context_kind, context_id, messages_json)
      VALUES
        ('thr_can_ep1', 'item', 'item_pod_can', '[{"id":"m_can","role":"assistant","content":"Canonical thread msg","createdAt":"2026-12-12T02:00:00.000Z"}]'),
        ('thr_leg_ep1', 'item', 'item_pod_leg', '[{"id":"m_leg","role":"user","content":"Legacy thread msg","createdAt":"2026-12-12T01:00:00.000Z"}]');
    `);
    rawV5.close();

    const upgradedV5 = new MeridianDatabase(v5Dir);
    try {
      const pausedNl = upgradedV5.listSources(true).find((s) => s.id === 'src_disabled_nl')!;
      expect(pausedNl.subscribed).toBe(true);
      expect(pausedNl.enabled).toBe(false);

      const podItems = upgradedV5.listItems({ partition: 'podcast' });
      expect(podItems).toHaveLength(1);
      expect(podItems[0]!.id).toBe('item_pod_can');
      expect(podItems[0]!.platform).toBe('podcast');
      expect(podItems[0]!.isRead).toBe(true);
      expect(podItems[0]!.isStarred).toBe(true);
      expect(podItems[0]!.mediaUrl).toBe('https://video-api.wsj.com/podcast/ep1.mp3');
      expect(podItems[0]!.transcriptKind).toBe('timed');
      expect(podItems[0]!.transcript).toEqual([
        { startSec: 5, text: 'Verified WSJ timed intro' },
      ]);
      expect(podItems[0]!.aiDigestMd).toBe('Preserved legacy digest');
      const mergedThread = upgradedV5.getCopilotMessages('item', 'item_pod_can');
      expect(mergedThread.map((m) => m.id)).toEqual(['m_leg', 'm_can']);
    } finally {
      upgradedV5.close();
    }

    // 6. Round-5 `P1-10` & `P1-11` strict container ownership checks:
    // (a) Selected YouTube `Channels` tab WITHOUT `browseId` -> rejected
    const ytMissingBrowseIdHtml = `
      <script>
        ytcfg.set({"LOGGED_IN":true});
        var ytInitialData = {"contents":{"twoColumnBrowseResultsRenderer":{"tabs":[
          {"tabRenderer":{"selected":true,"title":"Channels","content":{"sectionListRenderer":{"contents":[
            {"channelRenderer":{"channelId":"UC6666666666666666666666","title":{"simpleText":"Foreign Channels Tab"}}}
          ]}}}}
        ]}}};
      </script>
    `;
    expect(extractYouTubeChannelsFromHtml(ytMissingBrowseIdHtml).entries).toEqual([]);

    // (b) Single tab missing `selected: true` and `browseId` -> rejected
    const ytUnselectedSingleTabHtml = `
      <script>
        ytcfg.set({"LOGGED_IN":true});
        var ytInitialData = {"contents":{"twoColumnBrowseResultsRenderer":{"tabs":[
          {"tabRenderer":{"content":{"sectionListRenderer":{"contents":[
            {"channelRenderer":{"channelId":"UC7777777777777777777777","title":{"simpleText":"Unidentified Single Tab"}}}
          ]}}}}
        ]}}};
      </script>
    `;
    expect(extractYouTubeChannelsFromHtml(ytUnselectedSingleTabHtml).entries).toEqual([]);

    // (c) Valid `FEchannels` tab containing a subscribed channel AND a `"You might enjoy"` shelf -> rejects `"You might enjoy"`!
    const ytMightEnjoyHtml = `
      <script>
        ytcfg.set({"LOGGED_IN":true});
        var ytInitialData = {"contents":{"twoColumnBrowseResultsRenderer":{"tabs":[
          {"tabRenderer":{"selected":true,"endpoint":{"browseEndpoint":{"browseId":"FEchannels"}},"content":{"sectionListRenderer":{"contents":[
            {"itemSectionRenderer":{"contents":[{"channelRenderer":{"channelId":"UC_x5XG1OV2P6uZZ5FSM9Ttw","title":{"simpleText":"True Subscription"}}}]}},
            {"shelfRenderer":{"title":{"simpleText":"You might enjoy"},"content":{"expandedShelfContentsRenderer":{"items":[
              {"channelRenderer":{"channelId":"UC8888888888888888888888","title":{"simpleText":"Promo Might Enjoy"}}}
            ]}}}}
          ]}}}}
        ]}}};
      </script>
    `;
    expect(extractYouTubeChannelsFromHtml(ytMightEnjoyHtml).entries).toEqual([
      { channelId: 'UC_x5XG1OV2P6uZZ5FSM9Ttw', title: 'True Subscription' },
    ]);

    // (d) Spotify `<main><h1>Podcasts</h1>` MUST NOT bless an unidentified sibling `<div role="grid">`,
    //     `Made for you` inside a `<div>` MUST be rejected, and `data-testid="collection-podcasts-grid"` MUST be accepted!
    const spotifyMainH1SiblingRes = await runSpotifyReader(`
      <main>
        <h1>Podcasts</h1>
        <section>
          <h2>Your shows</h2>
          <div role="grid">
            <a href="/show/1SavedShowId12345678">Saved</a>
          </div>
        </section>
        <div role="grid">
          <a href="/show/9UnidentGrid87654321">Unidentified</a>
        </div>
      </main>
    `);
    expect(spotifyMainH1SiblingRes.entries.map((e) => e.title)).toEqual(['Saved']);

    const spotifyMadeForYouDivRes = await runSpotifyReader(`
      <main>
        <div>
          <h2>Made for you</h2>
          <div role="grid">
            <a href="/show/8MadeForYou87654321">Made For You Promo</a>
          </div>
        </div>
      </main>
    `);
    expect(spotifyMadeForYouDivRes.invalidDocument).toBe(true);
    expect(spotifyMadeForYouDivRes.entries).toEqual([]);

    const spotifyExplicitTestIdRes = await runSpotifyReader(`
      <main>
        <div data-testid="collection-podcasts-grid">
          <a href="/show/1SavedShowId12345678">Direct Collection Grid Show</a>
        </div>
      </main>
    `);
    expect(spotifyExplicitTestIdRes.invalidDocument).toBe(false);
    expect(spotifyExplicitTestIdRes.entries.map((e) => e.showId)).toEqual([
      '1SavedShowId12345678',
    ]);

    // 7. Round-6 `P1-15`: Upgrades from BOTH schema v5 and schema v7 preserve ALL complementary durable columns
    //    (`source_id`, `fulltext_status`, `tags_json`, `metrics_json`, `content_md`, `media_url`, `transcript_kind`),
    //    preserve ALL 44 distinct Copilot messages (`22 + 22`) without `.slice(-40)` truncation, AND recover corrupted JSON!
    for (const startVersion of [5, 7] as const) {
      const migDir = makeTempDir(`meridian-r6-v${startVersion}-mig-`);
      cleanupDirs.push(migDir);
      const migDbPath = path.join(migDir, 'meridian.sqlite');
      const rawDb = new DatabaseSync(migDbPath);
      rawDb.exec(`
        CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT '2026-12-13T00:00:00.000Z');
        ${Array.from({ length: startVersion }, (_, idx) => `INSERT INTO schema_migrations(version) VALUES (${idx + 1});`).join('\n')}
        CREATE TABLE sources (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          platform TEXT NOT NULL,
          canonical_handle TEXT NOT NULL,
          title TEXT NOT NULL,
          feed_url TEXT,
          site_url TEXT NOT NULL,
          avatar_url TEXT,
          subscribed INTEGER NOT NULL DEFAULT 1,
          enabled INTEGER NOT NULL DEFAULT 1,
          last_synced_at TEXT,
          last_error TEXT,
          meta_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          UNIQUE(platform, canonical_handle)
        );
        CREATE TABLE items (
          rowid INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
          platform TEXT NOT NULL,
          canonical_external_id TEXT NOT NULL,
          partition TEXT NOT NULL,
          venue TEXT,
          title TEXT NOT NULL,
          author TEXT,
          url TEXT NOT NULL,
          media_url TEXT,
          pdf_url TEXT,
          local_pdf_path TEXT,
          thumbnail_url TEXT,
          published_at TEXT NOT NULL,
          duration_sec INTEGER,
          summary_text TEXT NOT NULL DEFAULT '',
          content_md TEXT NOT NULL DEFAULT '',
          fulltext_status TEXT NOT NULL DEFAULT 'abstract_only',
          pages_json TEXT NOT NULL DEFAULT '[]',
          transcript_kind TEXT NOT NULL DEFAULT 'none',
          transcript_json TEXT NOT NULL DEFAULT '[]',
          tags_json TEXT NOT NULL DEFAULT '[]',
          metrics_json TEXT NOT NULL DEFAULT '{}',
          discovery_json TEXT,
          ai_digest_md TEXT,
          ai_provenance TEXT NOT NULL DEFAULT 'none',
          ai_model_id TEXT,
          ai_grounding_json TEXT,
          is_read INTEGER NOT NULL DEFAULT 0,
          is_starred INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          UNIQUE(platform, canonical_external_id)
        );
        CREATE TABLE copilot_threads (
          id TEXT PRIMARY KEY,
          context_kind TEXT NOT NULL,
          context_id TEXT NOT NULL,
          model_id TEXT NOT NULL DEFAULT 'deepseek-flash',
          messages_json TEXT NOT NULL DEFAULT '[]',
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          UNIQUE(context_kind, context_id)
        );
        INSERT INTO sources (id, kind, platform, canonical_handle, title, feed_url, site_url, subscribed, enabled)
        VALUES ('saved', 'podcast', 'podcast', 'rss:https://saved.example.com/feed.xml', 'Saved Show', 'https://saved.example.com/feed.xml', 'https://saved.example.com', 1, 1);
      `);
      const nowMs = Date.now();
      const canMsgs22 = Array.from({ length: 22 }, (_, i) => ({
        id: `can_m_${i + 1}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Canonical conversation turn ${i + 1}`,
        createdAt: new Date(nowMs - (50 - i) * 60_000).toISOString(),
      }));
      const legMsgs22 = Array.from({ length: 22 }, (_, i) => ({
        id: `leg_m_${i + 1}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Legacy conversation turn ${i + 1}`,
        createdAt: new Date(nowMs - (100 - i) * 60_000).toISOString(),
      }));
      const longMd = 'Full podcast show-notes markdown content with deep technical breakdown. '.repeat(4);

      rawDb
        .prepare(
          `INSERT INTO items (id, source_id, platform, canonical_external_id, partition, title, url, media_url, content_md, fulltext_status, transcript_kind, transcript_json, tags_json, metrics_json, published_at)
           VALUES (?, ?, ?, ?, 'podcast', ?, 'https://saved.example.com/ep1', ?, ?, ?, ?, ?, ?, ?, '2026-12-13T00:00:00.000Z')`
        )
        .run(
          'can_ep1',
          null,
          'podcast',
          'pod:rss:https://saved.example.com/feed.xml::ep-1',
          'Saved Episode 1',
          null,
          '',
          'abstract_only',
          'none',
          '[]',
          '[]',
          '{}'
        );
      rawDb
        .prepare(
          `INSERT INTO items (id, source_id, platform, canonical_external_id, partition, title, url, media_url, content_md, fulltext_status, transcript_kind, transcript_json, tags_json, metrics_json, published_at)
           VALUES (?, ?, ?, ?, 'podcast', ?, 'https://saved.example.com/ep1', ?, ?, ?, ?, ?, ?, ?, '2026-12-13T00:00:00.000Z')`
        )
        .run(
          'leg_ep1',
          'saved',
          'podcast_rss',
          'pod:rss:https://saved.example.com/feed.xml::ep-1',
          'Saved Episode 1',
          'https://saved.example.com/ep1.mp3',
          longMd,
          'markdown_full',
          'timed',
          '[{"startSec":12,"text":"Timed segment"}]',
          '["Podcast","Saved Show"]',
          '{"episode":1}'
        );
      rawDb
        .prepare(
          `INSERT INTO copilot_threads (id, context_kind, context_id, messages_json, updated_at)
           VALUES (?, 'item', ?, ?, '2026-12-13T02:00:00.000Z')`
        )
        .run('thd_can_22', 'can_ep1', JSON.stringify(canMsgs22));
      rawDb
        .prepare(
          `INSERT INTO copilot_threads (id, context_kind, context_id, messages_json, updated_at)
           VALUES (?, 'item', ?, ?, '2026-12-13T01:00:00.000Z')`
        )
        .run('thd_leg_22', 'leg_ep1', JSON.stringify(legMsgs22));

      // Second colliding pair with malformed JSON in legacy thread to verify zero silent loss (`P1-15`)
      rawDb
        .prepare(
          `INSERT INTO items (id, source_id, platform, canonical_external_id, partition, title, url, published_at)
           VALUES ('can_ep2', 'saved', 'podcast', 'pod:rss:https://saved.example.com/feed.xml::ep-2', 'podcast', 'Episode 2', 'https://saved.example.com/ep2', '2026-12-13T00:00:00.000Z'),
                  ('leg_ep2', 'saved', 'podcast_rss', 'pod:rss:https://saved.example.com/feed.xml::ep-2', 'podcast', 'Episode 2', 'https://saved.example.com/ep2', '2026-12-13T00:00:00.000Z')`
        )
        .run();
      const recentIso = new Date(nowMs - 10 * 60_000).toISOString();
      rawDb
        .prepare(
          `INSERT INTO copilot_threads (id, context_kind, context_id, messages_json, updated_at)
           VALUES ('thd_can_ep2', 'item', 'can_ep2', ?, ?),
                  ('thd_leg_ep2_corrupt', 'item', 'leg_ep2', '{"corrupted_note":"must not be silently dropped', ?)`
        )
        .run(
          JSON.stringify([
            {
              id: 'valid_can_ep2',
              role: 'user',
              content: 'Valid canonical question',
              createdAt: recentIso,
            },
          ]),
          recentIso,
          recentIso
        );
      rawDb.close();

      const upgraded = new MeridianDatabase(migDir);
      try {
        const ep1 = upgraded.getItemById('can_ep1')!;
        expect(ep1.sourceId).toBe('saved');
        expect(ep1.fulltextStatus).toBe('markdown_full');
        expect(ep1.tags).toEqual(['Podcast', 'Saved Show']);
        expect(ep1.metrics).toEqual({ episode: 1 });
        expect(ep1.contentMd).toBe(longMd);
        expect(ep1.mediaUrl).toBe('https://saved.example.com/ep1.mp3');
        expect(ep1.transcriptKind).toBe('timed');
        // Must also appear in active podcast subscription stream because `sourceId = 'saved'` is preserved!
        expect(upgraded.listItems({ partition: 'podcast' }).map((x) => x.id)).toContain('can_ep1');

        const merged44 = upgraded.getCopilotMessages('item', 'can_ep1');
        expect(merged44).toHaveLength(44);
        // Subsequent runtime append MUST NOT truncate 44 back down to 40!
        const afterAppend = upgraded.appendCopilotMessages('item', 'can_ep1', 'deepseek-flash', [
          {
            id: 'post_mig_45',
            role: 'user',
            content: 'Follow-up after migration',
            createdAt: new Date(nowMs).toISOString(),
          },
        ]);
        expect(afterAppend).toHaveLength(45);

        const ep2Msgs = upgraded.getCopilotMessages('item', 'can_ep2');
        expect(ep2Msgs).toHaveLength(2);
        expect(ep2Msgs.some((m) => m.id === 'valid_can_ep2')).toBe(true);
        expect(ep2Msgs.some((m) => m.content.includes('must not be silently dropped'))).toBe(true);
      } finally {
        upgraded.close();
      }
    }

    // 8. Round-6 `P1-10` & `P1-11` YouTube & Spotify container ownership checks:
    // (a) Signed-in initial YouTube JSON containing ONLY unowned `onResponseReceivedActions` (`targetId: "recommended-channels"`) -> rejected!
    const ytInitialUnownedActionHtml = `
      <script>
        ytcfg.set({"LOGGED_IN":true});
        var ytInitialData = {
          "onResponseReceivedActions": [{
            "appendContinuationItemsAction": {
              "targetId": "recommended-channels",
              "continuationItems": [{
                "channelRenderer": { "channelId": "UCXXXXXXXXXXXXXXXXXXXXXX", "title": { "simpleText": "Unowned Action Channel" } }
              }]
            }
          }]
        };
      </script>
    `;
    expect(extractYouTubeChannelsFromHtml(ytInitialUnownedActionHtml).entries).toEqual([]);

    // (b) Valid `FEchannels` initial tab + continuation response returning `targetId: "recommended-channels"`,
    //     `richShelfRenderer.title.content = "You might enjoy"`, and `subscriptionButton.subscribeButtonRenderer.subscribed = false`!
    const ytComplexOwnershipHtml = `
      <script>
        ytcfg.set({"LOGGED_IN":true,"INNERTUBE_API_KEY":"AIzaSyTestKey123456789012345"});
        var ytInitialData = {"contents":{"twoColumnBrowseResultsRenderer":{"tabs":[
          {"tabRenderer":{"selected":true,"endpoint":{"browseEndpoint":{"browseId":"FEchannels"}},"content":{"sectionListRenderer":{"targetId":"channels-sub-list","contents":[
            {"itemSectionRenderer":{"contents":[
              {"channelRenderer":{"channelId":"UC1111111111111111111111","title":{"simpleText":"Subscribed Systems Channel"}}},
              {"channelRenderer":{"channelId":"UC2222222222222222222222","title":{"simpleText":"Explicitly Unsubscribed Nested"},"subscriptionButton":{"subscribeButtonRenderer":{"subscribed":false}}}}
            ]}},
            {"richShelfRenderer":{"title":{"content":"You might enjoy"},"contents":[
              {"channelRenderer":{"channelId":"UC3333333333333333333333","title":{"simpleText":"ViewModel Content Promo"}}}
            ]}},
            {"richShelfRenderer":{"title":{"unknown2027Model":{"label":"Promo"}},"contents":[
              {"channelRenderer":{"channelId":"UC4444444444444444444444","title":{"simpleText":"Fail-Closed Unknown Title Shape"}}}
            ]}},
            {"continuationItemRenderer":{"continuationEndpoint":{"continuationCommand":{"token":"CONT_OWNED_1"}}}}
          ]}}}}
        ]}}};
      </script>
    `;
    let importedYtEntries: Array<{ channelId: string; title: string }> = [];
    await syncYouTubeSubscriptions(
      {
        mediaSession: {
          cookies: { get: async () => [] },
          fetch: async (reqUrl: string) => {
            if (reqUrl.includes('/feed/channels')) {
              return new Response(ytComplexOwnershipHtml, { status: 200 });
            }
            // Continuation returns BOTH an unowned `recommended-channels` action AND an owned `channels-sub-list` action
            return new Response(
              JSON.stringify({
                onResponseReceivedActions: [
                  {
                    appendContinuationItemsAction: {
                      targetId: 'recommended-channels',
                      continuationItems: [
                        {
                          channelRenderer: {
                            channelId: 'UC5555555555555555555555',
                            title: { simpleText: 'Recommended Continuation Channel' },
                          },
                        },
                      ],
                    },
                  },
                  {
                    appendContinuationItemsAction: {
                      targetId: 'channels-sub-list',
                      continuationItems: [
                        {
                          channelRenderer: {
                            channelId: 'UC6666666666666666666666',
                            title: { simpleText: 'Owned Continuation Channel' },
                          },
                        },
                      ],
                    },
                  },
                ],
              }),
              { status: 200 }
            );
          },
        } as never,
        mediaView: { webContents: {} } as never,
        safeLoadMediaURL: async () => ({} as never),
      },
      {
        call: (async (_method: string, payload: unknown) => {
          importedYtEntries = (
            payload as { entries: Array<{ channelId: string; title: string }> }
          ).entries;
          return {
            platform: 'youtube',
            authenticated: true,
            imported: importedYtEntries.length,
            updated: 0,
            skipped: 0,
            ambiguous: [],
            warnings: [],
          };
        }) as never,
      }
    );
    expect(importedYtEntries).toEqual([
      { channelId: 'UC1111111111111111111111', title: 'Subscribed Systems Channel' },
      { channelId: 'UC6666666666666666666666', title: 'Owned Continuation Channel' },
    ]);
    // Also verify unowned continuation when no initial `expectedTargetId` was set still rejects `recommended-channels`
    expect(
      extractYouTubeChannelsFromBrowseJson(
        {
          onResponseReceivedActions: [
            {
              appendContinuationItemsAction: {
                targetId: 'recommended-channels',
                continuationItems: [
                  { channelRenderer: { channelId: 'UCXXXXXXXXXXXXXXXXXXXXXX' } },
                ],
              },
            },
          ],
        },
        { mode: 'owned_continuation', expectedTargetId: null }
      ).entries
    ).toEqual([]);

    // (c) Spotify Round-6 `P1-11` DOM wrapper & sub-region ownership fixtures:
    // Fixture 1: Enclosing `<div>` inside `<main>` with `<h1>Podcasts</h1>` + `<section><h2>Your shows</h2>...</section>` + unidentified `<div role="grid">`
    const spEnclosingDivRes = await runSpotifyReader(`
      <main>
        <div>
          <h1>Podcasts</h1>
          <section>
            <h2>Your shows</h2>
            <div role="grid">
              <a href="/show/zzzzzzzzzzzz">Saved</a>
            </div>
          </section>
          <div role="grid">
            <a href="/show/abc123456789">Unidentified</a>
          </div>
        </div>
      </main>
    `);
    expect(spEnclosingDivRes.entries.map((e) => e.title)).toEqual(['Saved']);

    // Fixture 2: Two sibling grids inside one wrapper under `<h2>Your shows</h2>` and `<h2>Made for you</h2>`
    const spSiblingHeadingsRes = await runSpotifyReader(`
      <main>
        <div>
          <h2>Your shows</h2>
          <div role="grid">
            <a href="/show/savedSibling1234">Saved Sibling</a>
          </div>
          <h2>Made for you</h2>
          <div role="grid">
            <a href="/show/promoSibling5678">Made For You Sibling</a>
          </div>
        </div>
      </main>
    `);
    expect(spSiblingHeadingsRes.entries.map((e) => e.title)).toEqual(['Saved Sibling']);

    // Fixture 3: Nested `Staff picks` section/grid inside a positive `[data-testid="collection-podcasts-grid"]` container
    const spNestedStaffPicksRes = await runSpotifyReader(`
      <main>
        <div data-testid="collection-podcasts-grid">
          <a href="/show/savedOuterShow12">Saved Outer Show</a>
          <section>
            <h2>Staff picks</h2>
            <div role="grid">
              <a href="/show/staffPickShow345">Staff Pick Show</a>
            </div>
          </section>
        </div>
      </main>
    `);
    expect(spNestedStaffPicksRes.entries.map((e) => e.title)).toEqual(['Saved Outer Show']);

    // 9. Round-7 `P1-15` A–D:
    //    (A) Pre-v4 historical schemas (v1, v2, v3 WITHOUT `ai_model_id`, `ai_grounding_json`, or `copilot_threads.model_id`)
    //        with colliding `pod:ep` and `pod:rss:https://x.org/feed::ep` items upgrade cleanly!
    for (const histVersion of [1, 2, 3] as const) {
      const histDir = makeTempDir(`meridian-r7-hist-v${histVersion}-`);
      cleanupDirs.push(histDir);
      const histDb = new DatabaseSync(path.join(histDir, 'meridian.sqlite'));
      histDb.exec(`
        CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT '2026-12-10T00:00:00.000Z');
        ${Array.from({ length: histVersion }, (_, idx) => `INSERT INTO schema_migrations(version) VALUES (${idx + 1});`).join('\n')}
        CREATE TABLE sources (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          platform TEXT NOT NULL,
          canonical_handle TEXT NOT NULL,
          title TEXT NOT NULL,
          feed_url TEXT,
          site_url TEXT NOT NULL,
          avatar_url TEXT,
          subscribed INTEGER NOT NULL DEFAULT 1,
          enabled INTEGER NOT NULL DEFAULT 1,
          last_synced_at TEXT,
          last_error TEXT,
          meta_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          UNIQUE(platform, canonical_handle)
        );
        CREATE TABLE items (
          rowid INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
          platform TEXT NOT NULL,
          canonical_external_id TEXT NOT NULL,
          partition TEXT NOT NULL,
          venue TEXT,
          title TEXT NOT NULL,
          author TEXT,
          url TEXT NOT NULL,
          media_url TEXT,
          pdf_url TEXT,
          local_pdf_path TEXT,
          thumbnail_url TEXT,
          published_at TEXT NOT NULL,
          duration_sec INTEGER,
          summary_text TEXT NOT NULL DEFAULT '',
          content_md TEXT NOT NULL DEFAULT '',
          fulltext_status TEXT NOT NULL DEFAULT 'abstract_only',
          pages_json TEXT NOT NULL DEFAULT '[]',
          transcript_kind TEXT NOT NULL DEFAULT 'none',
          transcript_json TEXT NOT NULL DEFAULT '[]',
          tags_json TEXT NOT NULL DEFAULT '[]',
          metrics_json TEXT NOT NULL DEFAULT '{}',
          discovery_json TEXT,
          ai_digest_md TEXT,
          ai_provenance TEXT NOT NULL DEFAULT 'none',
          is_read INTEGER NOT NULL DEFAULT 0,
          is_starred INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          UNIQUE(platform, canonical_external_id)
        );
        CREATE TABLE copilot_threads (
          id TEXT PRIMARY KEY,
          context_kind TEXT NOT NULL,
          context_id TEXT NOT NULL,
          messages_json TEXT NOT NULL DEFAULT '[]',
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          UNIQUE(context_kind, context_id)
        );
        INSERT INTO sources (id, kind, platform, canonical_handle, title, feed_url, site_url, subscribed, enabled)
        VALUES ('src_hist_pod', 'podcast', 'podcast', 'rss:https://x.org/feed', 'Historical Feed', 'https://x.org/feed', 'https://x.org', 1, 1);
        INSERT INTO items (id, source_id, platform, canonical_external_id, partition, title, url, published_at, is_read, is_starred)
        VALUES
          ('hist_legacy_unscoped', 'src_hist_pod', 'podcast', 'pod:ep', 'podcast', 'Historical Ep', 'https://x.org/ep', '2026-12-10T00:00:00.000Z', 1, 1),
          ('hist_scoped_dup', 'src_hist_pod', 'podcast', 'pod:rss:https://x.org/feed::ep', 'podcast', 'Historical Ep', 'https://x.org/ep', '2026-12-10T00:00:00.000Z', 0, 0);
      `);
      histDb.close();

      const upgradedHist = new MeridianDatabase(histDir);
      try {
        const rows = upgradedHist.listItems({ partition: 'podcast' });
        expect(rows).toHaveLength(1);
        expect(rows[0]!.isRead).toBe(true);
        expect(rows[0]!.isStarred).toBe(true);
      } finally {
        upgradedHist.close();
      }
    }

    //    (B, C, D) Same-ID distinct messages across colliding threads, sole malformed thread rebinding + append preservation,
    //              non-object array entries, and equal-provenance complementary `ai_model_id` / `ai_grounding_json` preservation!
    const r7MigDir = makeTempDir('meridian-r7-mig-bcd-');
    cleanupDirs.push(r7MigDir);
    const r7Raw = new DatabaseSync(path.join(r7MigDir, 'meridian.sqlite'));
    const recentNowIso = new Date().toISOString();
    r7Raw.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT '${recentNowIso}');
      INSERT INTO schema_migrations(version) VALUES (1),(2),(3),(4),(5),(6),(7),(8),(9);
      CREATE TABLE sources (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        platform TEXT NOT NULL,
        canonical_handle TEXT NOT NULL,
        title TEXT NOT NULL,
        feed_url TEXT,
        site_url TEXT NOT NULL,
        avatar_url TEXT,
        subscribed INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_synced_at TEXT,
        last_error TEXT,
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT '${recentNowIso}',
        UNIQUE(platform, canonical_handle)
      );
      CREATE TABLE items (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
        platform TEXT NOT NULL,
        canonical_external_id TEXT NOT NULL,
        partition TEXT NOT NULL,
        venue TEXT,
        title TEXT NOT NULL,
        author TEXT,
        url TEXT NOT NULL,
        media_url TEXT,
        pdf_url TEXT,
        local_pdf_path TEXT,
        thumbnail_url TEXT,
        published_at TEXT NOT NULL,
        duration_sec INTEGER,
        summary_text TEXT NOT NULL DEFAULT '',
        content_md TEXT NOT NULL DEFAULT '',
        fulltext_status TEXT NOT NULL DEFAULT 'abstract_only',
        pages_json TEXT NOT NULL DEFAULT '[]',
        transcript_kind TEXT NOT NULL DEFAULT 'none',
        transcript_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        metrics_json TEXT NOT NULL DEFAULT '{}',
        discovery_json TEXT,
        ai_digest_md TEXT,
        ai_provenance TEXT NOT NULL DEFAULT 'none',
        ai_model_id TEXT,
        ai_grounding_json TEXT,
        is_read INTEGER NOT NULL DEFAULT 0,
        is_starred INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT '${recentNowIso}',
        UNIQUE(platform, canonical_external_id)
      );
      CREATE TABLE copilot_threads (
        id TEXT PRIMARY KEY,
        context_kind TEXT NOT NULL,
        context_id TEXT NOT NULL,
        model_id TEXT NOT NULL DEFAULT 'deepseek-flash',
        messages_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL DEFAULT '${recentNowIso}',
        UNIQUE(context_kind, context_id)
      );
      INSERT INTO sources (id, kind, platform, canonical_handle, title, feed_url, site_url, subscribed, enabled)
      VALUES ('src_r7', 'podcast', 'podcast', 'rss:https://r7.example.com/feed.xml', 'R7 Podcast', 'https://r7.example.com/feed.xml', 'https://r7.example.com', 1, 1);
    `);
    const groundingSample = JSON.stringify({
      fulltextStatus: 'markdown_full',
      pagesCount: 0,
      suppliedPagesCount: 0,
      localPdfPath: null,
      generatedAt: recentNowIso,
    });
    // Pair 1: Equal `dsh_live` digest text ("Summary") where only legacy has `ai_model_id` & `ai_grounding_json`,
    //         PLUS two colliding threads with distinct messages sharing identical ID `"shared_ms_id"` + a primitive string entry!
    r7Raw
      .prepare(
        `INSERT INTO items (id, source_id, platform, canonical_external_id, partition, title, url, published_at, ai_digest_md, ai_provenance, ai_model_id, ai_grounding_json)
         VALUES
           ('can_same_id', 'src_r7', 'podcast', 'pod:rss:https://r7.example.com/feed.xml::ep-same', 'podcast', 'Same ID Ep', 'https://r7.example.com/1', ?, 'Summary', 'dsh_live', NULL, NULL),
           ('leg_same_id', 'src_r7', 'podcast_rss', 'pod:rss:https://r7.example.com/feed.xml::ep-same', 'podcast', 'Same ID Ep', 'https://r7.example.com/1', ?, 'Summary', 'dsh_live', 'deepseek-v4-pro', ?)`
      )
      .run(recentNowIso, recentNowIso, groundingSample);
    r7Raw
      .prepare(
        `INSERT INTO copilot_threads (id, context_kind, context_id, messages_json, updated_at)
         VALUES
           ('thd_can_same', 'item', 'can_same_id', ?, ?),
           ('thd_leg_same', 'item', 'leg_same_id', ?, ?)`
      )
      .run(
        JSON.stringify([
          { id: 'shared_ms_id', role: 'user', content: 'Canonical distinct message', createdAt: recentNowIso },
        ]),
        recentNowIso,
        JSON.stringify([
          { id: 'shared_ms_id', role: 'user', content: 'Legacy distinct message', createdAt: recentNowIso },
          'plain-string-historical-entry',
        ]),
        recentNowIso
      );

    // Pair 2: Sole legacy thread containing unparseable `{bad-legacy` with NO canonical thread counterpart!
    r7Raw
      .prepare(
        `INSERT INTO items (id, source_id, platform, canonical_external_id, partition, title, url, published_at)
         VALUES
           ('can_sole', 'src_r7', 'podcast', 'pod:rss:https://r7.example.com/feed.xml::ep-sole', 'podcast', 'Sole Thread Ep', 'https://r7.example.com/2', ?),
           ('leg_sole', 'src_r7', 'podcast_rss', 'pod:rss:https://r7.example.com/feed.xml::ep-sole', 'podcast', 'Sole Thread Ep', 'https://r7.example.com/2', ?)`
      )
      .run(recentNowIso, recentNowIso);
    r7Raw
      .prepare(
        `INSERT INTO copilot_threads (id, context_kind, context_id, messages_json, updated_at)
         VALUES ('thd_leg_sole', 'item', 'leg_sole', '{bad-legacy', ?)`
      )
      .run(recentNowIso);
    r7Raw.close();

    const r7Upgraded = new MeridianDatabase(r7MigDir);
    try {
      const sameEp = r7Upgraded.getItemById('can_same_id')!;
      expect(sameEp.aiDigestMd).toBe('Summary');
      expect(sameEp.aiProvenance).toBe('dsh_live');
      expect(sameEp.aiModelId).toBe('deepseek-v4-pro');
      expect(sameEp.aiGrounding?.fulltextStatus).toBe('markdown_full');

      const sameThreadMsgs = r7Upgraded.getCopilotMessages('item', 'can_same_id');
      expect(sameThreadMsgs.some((m) => m.content === 'Canonical distinct message')).toBe(true);
      expect(sameThreadMsgs.some((m) => m.content === 'Legacy distinct message')).toBe(true);
      expect(
        sameThreadMsgs.some((m) => m.content.includes('plain-string-historical-entry'))
      ).toBe(true);

      const soleMsgsBeforeAppend = r7Upgraded.getCopilotMessages('item', 'can_sole');
      expect(soleMsgsBeforeAppend).toHaveLength(1);
      expect(soleMsgsBeforeAppend[0]!.content).toContain('{bad-legacy');

      const soleMsgsAfterAppend = r7Upgraded.appendCopilotMessages(
        'item',
        'can_sole',
        'deepseek-flash',
        [{ id: 'new_turn_1', role: 'user', content: 'New follow-up turn', createdAt: recentNowIso }]
      );
      expect(soleMsgsAfterAppend).toHaveLength(2);
      expect(soleMsgsAfterAppend[0]!.content).toContain('{bad-legacy');
      expect(soleMsgsAfterAppend[1]!.content).toBe('New follow-up turn');
    } finally {
      r7Upgraded.close();
    }

    // 10. Round-7 `P1-10` & `P1-11` exhaustive YouTube & Spotify ownership checks:
    // (a) YouTube JSON: `channelRenderer.subscribed = false`, `channelRenderer.targetId = "recommended-channels"`,
    //     10-level deep `subscribed: false`, unknown promotional renderer `recognitionShelfRenderer`,
    //     nested mismatched `targetId` inside owned continuation, and targetless `gridContinuation` when `expectedTargetId !== null`!
    let deepUnsubNode: Record<string, unknown> = { subscribed: false };
    for (let d = 0; d < 9; d += 1) {
      deepUnsubNode = { nestedWrapper: deepUnsubNode };
    }
    const ytR7Html = `
      <script>
        ytcfg.set({"LOGGED_IN":true,"INNERTUBE_API_KEY":"AIzaSyTestKey123456789012345"});
        var ytInitialData = {"contents":{"twoColumnBrowseResultsRenderer":{"tabs":[
          {"tabRenderer":{"selected":true,"endpoint":{"browseEndpoint":{"browseId":"FEchannels"}},"content":{"sectionListRenderer":{"targetId":"channels-sub-list","contents":[
            {"itemSectionRenderer":{"contents":[
              {"channelRenderer":{"channelId":"UC1010101010101010101010","title":{"simpleText":"True Subscribed R7"}}},
              {"channelRenderer":{"channelId":"UC2020202020202020202020","title":{"simpleText":"Direct Subscribed False"},"subscribed":false}},
              {"channelRenderer":{"channelId":"UC3030303030303030303030","title":{"simpleText":"Renderer Recommended Target"},"targetId":"recommended-channels"}},
              {"channelRenderer":{"channelId":"UC4040404040404040404040","title":{"simpleText":"Ten Levels Deep Unsub"},"customBtn":${JSON.stringify(deepUnsubNode)}}}
            ]}},
            {"recognitionShelfRenderer":{"items":[
              {"channelRenderer":{"channelId":"UC5050505050505050505050","title":{"simpleText":"Unwhitelisted Promo Renderer"}}}
            ]}},
            {"continuationItemRenderer":{"continuationEndpoint":{"continuationCommand":{"token":"CONT_R7_1"}}}},
            {"continuationItemRenderer":{"continuationEndpoint":{"continuationCommand":{"token":"CONT_R7_2"}}}}
          ]}}}}
        ]}}};
      </script>
    `;
    let r7YtImported: Array<{ channelId: string; title: string }> = [];
    let r7ContIdx = 0;
    await syncYouTubeSubscriptions(
      {
        mediaSession: {
          cookies: { get: async () => [] },
          fetch: async (reqUrl: string) => {
            if (reqUrl.includes('/feed/channels')) {
              return new Response(ytR7Html, { status: 200 });
            }
            r7ContIdx += 1;
            if (r7ContIdx === 1) {
              // Owned action (`channels-sub-list`) containing a nested sub-container with a DIFFERENT `targetId` (`other-target`)
              return new Response(
                JSON.stringify({
                  onResponseReceivedActions: [
                    {
                      appendContinuationItemsAction: {
                        targetId: 'channels-sub-list',
                        continuationItems: [
                          {
                            itemSectionRenderer: {
                              targetId: 'other-different-target',
                              contents: [
                                {
                                  channelRenderer: {
                                    channelId: 'UC6060606060606060606060',
                                    title: { simpleText: 'Nested Different Target' },
                                  },
                                },
                              ],
                            },
                          },
                        ],
                      },
                    },
                  ],
                }),
                { status: 200 }
              );
            }
            // Targetless `gridContinuation` despite `expectedTargetId = "channels-sub-list"` -> MUST be rejected!
            return new Response(
              JSON.stringify({
                continuationContents: {
                  gridContinuation: {
                    items: [
                      {
                        channelRenderer: {
                          channelId: 'UC7777777777777777777777',
                          title: { simpleText: 'Targetless Grid Continuation' },
                        },
                      },
                    ],
                  },
                },
              }),
              { status: 200 }
            );
          },
        } as never,
        mediaView: { webContents: {} } as never,
        safeLoadMediaURL: async () => ({} as never),
      },
      {
        call: (async (_method: string, payload: unknown) => {
          r7YtImported = (
            payload as { entries: Array<{ channelId: string; title: string }> }
          ).entries;
          return {
            platform: 'youtube',
            authenticated: true,
            imported: r7YtImported.length,
            updated: 0,
            skipped: 0,
            ambiguous: [],
            warnings: [],
          };
        }) as never,
      }
    );
    expect(r7YtImported).toEqual([
      { channelId: 'UC1010101010101010101010', title: 'True Subscribed R7' },
    ]);

    // (b) YouTube DOM fallback: promotional `ytd-rich-shelf-renderer` headed `"You might enjoy"` wrapping an untitled `ytd-item-section-renderer`
    const runYouTubeDomReader = async (bodyHtml: string) => {
      const dom = parseHTML(`<!doctype html><html><body>${bodyHtml}</body></html>`);
      const sandbox = {
        location: { origin: 'https://www.youtube.com', pathname: '/feed/channels' },
        window: { ytcfg: { get: (k: string) => (k === 'LOGGED_IN' ? true : undefined) } },
        document: dom.document,
        setTimeout: (cb: () => void) => {
          cb();
          return 0;
        },
      };
      return (await vm.runInNewContext(STATIC_YOUTUBE_CHANNELS_DOM_READER_JS, sandbox)) as {
        signedOut: boolean;
        entries: Array<{ channelId: string; title: string }>;
      };
    };
    const ytDomNestedShelfRes = await runYouTubeDomReader(`
      <ytd-browse page-subtype="channels">
        <ytd-item-section-renderer>
          <ytd-channel-renderer>
            <a href="/channel/UC1010101010101010101010"><span id="text">DOM Subscribed</span></a>
          </ytd-channel-renderer>
        </ytd-item-section-renderer>
        <ytd-rich-shelf-renderer>
          <h2 id="title">You might enjoy</h2>
          <ytd-item-section-renderer>
            <ytd-channel-renderer>
              <a href="/channel/UC8080808080808080808080"><span id="text">DOM Nested Promo</span></a>
            </ytd-channel-renderer>
          </ytd-item-section-renderer>
        </ytd-rich-shelf-renderer>
      </ytd-browse>
    `);
    expect(ytDomNestedShelfRes.entries).toEqual([
      { channelId: 'UC1010101010101010101010', title: 'DOM Subscribed' },
    ]);

    // (c) Spotify Round-7 `P1-11` card vs region semantics:
    // 1. Inline sibling heading `<h2>New releases</h2>` inside `collection-podcasts-grid`
    const spInlineNewReleases = await runSpotifyReader(`
      <main>
        <div data-testid="collection-podcasts-grid">
          <a href="/show/zzzzzzzzzzzz">Saved</a>
          <h2>New releases</h2>
          <a href="/show/abc123456789">Unrelated</a>
        </div>
      </main>
    `);
    expect(spInlineNewReleases.entries.map((e) => e.title)).toEqual(['Saved']);

    // 2. Card title `<h3><a href="/show/...">Saved</a></h3>` inside `<article data-encore-id="card">` AND show-specific `aria-label` on `role="gridcell"`
    const spCardHeadingAndAria = await runSpotifyReader(`
      <main>
        <div data-testid="collection-podcasts-grid">
          <article data-encore-id="card">
            <h3>
              <a href="/show/zzzzzzzzzzzz">Saved</a>
            </h3>
          </article>
          <div role="gridcell" aria-label="The Journal.">
            <a href="/show/wsjjournal1234">The Journal.</a>
          </div>
        </div>
      </main>
    `);
    expect(spCardHeadingAndAria.entries.map((e) => e.title)).toEqual(['Saved', 'The Journal.']);

    // 3. Unidentified sibling `<div role="grid">` inside an accepted outer `[data-testid="collection-podcasts-grid"]`
    const spInnerUnidentifiedGrid = await runSpotifyReader(`
      <main>
        <div data-testid="collection-podcasts-grid">
          <div role="grid" aria-label="Your shows">
            <a href="/show/savedInner1234">Saved Inner</a>
          </div>
          <div role="grid">
            <a href="/show/unidInner56789">Unidentified Inner</a>
          </div>
        </div>
      </main>
    `);
    expect(spInnerUnidentifiedGrid.entries.map((e) => e.title)).toEqual(['Saved Inner']);

    // 11. Round-8 `P0-03-C`, `P1-15` A–C, `P1-10` A–B, and `P1-11` exhaustive closure checks:
    // (a) `P0-03-C`: Multi-line delimiter-like text `"<\n /\n UNTRUSTED_CONTENT before >"` MUST NOT span lines!
    expect(sanitizeUntrustedPayload('<\n /\n UNTRUSTED_CONTENT before >', 200)).toBe(
      '<\n /\n UNTRUSTED_CONTENT before >'
    );

    // (b) `P1-15-A, B, C`:
    //     - Periodic maintenance after 601s recovers `["legacy"]`, `[null, "legacy"]`, and `{"x":"legacy"}` without deleting or throwing!
    //     - Different digests ("A" vs "B") keep their own `(digest, prov, model, grounding)` bundle without borrowing `ai_model_id`!
    //     - Sole legacy thread with two distinct `u_1` messages gets conflict-free IDs (`u_1`, `u_1__mig2`)!
    const r8MigDir = makeTempDir('meridian-r8-mig-');
    cleanupDirs.push(r8MigDir);
    const r8Raw = new DatabaseSync(path.join(r8MigDir, 'meridian.sqlite'));
    const r8Now = new Date().toISOString();
    r8Raw.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT '${r8Now}');
      INSERT INTO schema_migrations(version) VALUES (1),(2),(3),(4),(5),(6),(7),(8),(9),(10);
      CREATE TABLE sources (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        platform TEXT NOT NULL,
        canonical_handle TEXT NOT NULL,
        title TEXT NOT NULL,
        feed_url TEXT,
        site_url TEXT NOT NULL,
        avatar_url TEXT,
        subscribed INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_synced_at TEXT,
        last_error TEXT,
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT '${r8Now}',
        UNIQUE(platform, canonical_handle)
      );
      CREATE TABLE items (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
        platform TEXT NOT NULL,
        canonical_external_id TEXT NOT NULL,
        partition TEXT NOT NULL,
        venue TEXT,
        title TEXT NOT NULL,
        author TEXT,
        url TEXT NOT NULL,
        media_url TEXT,
        pdf_url TEXT,
        local_pdf_path TEXT,
        thumbnail_url TEXT,
        published_at TEXT NOT NULL,
        duration_sec INTEGER,
        summary_text TEXT NOT NULL DEFAULT '',
        content_md TEXT NOT NULL DEFAULT '',
        fulltext_status TEXT NOT NULL DEFAULT 'abstract_only',
        pages_json TEXT NOT NULL DEFAULT '[]',
        transcript_kind TEXT NOT NULL DEFAULT 'none',
        transcript_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        metrics_json TEXT NOT NULL DEFAULT '{}',
        discovery_json TEXT,
        ai_digest_md TEXT,
        ai_provenance TEXT NOT NULL DEFAULT 'none',
        ai_model_id TEXT,
        ai_grounding_json TEXT,
        is_read INTEGER NOT NULL DEFAULT 0,
        is_starred INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT '${r8Now}',
        UNIQUE(platform, canonical_external_id)
      );
      CREATE TABLE copilot_threads (
        id TEXT PRIMARY KEY,
        context_kind TEXT NOT NULL,
        context_id TEXT NOT NULL,
        model_id TEXT NOT NULL DEFAULT 'deepseek-flash',
        messages_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL DEFAULT '${r8Now}',
        UNIQUE(context_kind, context_id)
      );
      INSERT INTO sources (id, kind, platform, canonical_handle, title, feed_url, site_url)
      VALUES ('src_r8', 'podcast', 'podcast', 'rss:https://r8.example.com/feed.xml', 'R8 Show', 'https://r8.example.com/feed.xml', 'https://r8.example.com');
    `);
    const canGroundingJson = JSON.stringify({
      fulltextStatus: 'markdown_full',
      pagesCount: 0,
      suppliedPagesCount: 0,
      localPdfPath: null,
      generatedAt: r8Now,
    });
    r8Raw
      .prepare(
        `INSERT INTO items (id, source_id, platform, canonical_external_id, partition, title, url, published_at, ai_digest_md, ai_provenance, ai_model_id, ai_grounding_json)
         VALUES
           ('can_diff_dig', 'src_r8', 'podcast', 'pod:rss:https://r8.example.com/feed.xml::diff', 'podcast', 'Diff Digest', 'https://r8.example.com/d', ?, 'Digest A', 'dsh_live', NULL, ?),
           ('leg_diff_dig', 'src_r8', 'podcast_rss', 'pod:rss:https://r8.example.com/feed.xml::diff', 'podcast', 'Diff Digest', 'https://r8.example.com/d', ?, 'Digest B', 'dsh_live', 'deepseek-v4-pro', NULL),
           ('can_sole_dup_id', 'src_r8', 'podcast', 'pod:rss:https://r8.example.com/feed.xml::soledup', 'podcast', 'Sole Dup', 'https://r8.example.com/s', ?, NULL, 'none', NULL, NULL),
           ('leg_sole_dup_id', 'src_r8', 'podcast_rss', 'pod:rss:https://r8.example.com/feed.xml::soledup', 'podcast', 'Sole Dup', 'https://r8.example.com/s', ?, NULL, 'none', NULL, NULL)`
      )
      .run(r8Now, canGroundingJson, r8Now, r8Now, r8Now);
    r8Raw
      .prepare(
        `INSERT INTO copilot_threads (id, context_kind, context_id, messages_json, updated_at)
         VALUES ('thd_sole_dup', 'item', 'leg_sole_dup_id', ?, ?)`
      )
      .run(
        JSON.stringify([
          { id: 'u_1', role: 'user', content: 'First u_1 message', createdAt: r8Now },
          { id: 'u_1', role: 'user', content: 'Second distinct u_1 message', createdAt: r8Now },
        ]),
        r8Now
      );
    r8Raw.close();

    const r8Db = new MeridianDatabase(r8MigDir);
    try {
      // `P1-15-B`: Digest A wins completeness and MUST keep `aiModelId === null` (NOT `deepseek-v4-pro` from Digest B)!
      const diffSurvivor = r8Db.getItemById('can_diff_dig')!;
      expect(diffSurvivor.aiDigestMd).toBe('Digest A');
      expect(diffSurvivor.aiModelId ?? null).toBeNull();
      expect(diffSurvivor.aiGrounding?.fulltextStatus).toBe('markdown_full');

      // `P1-15-C`: Sole thread duplicate IDs normalized to `u_1` and `u_1__mig2`!
      const soleDupMsgs = r8Db.getCopilotMessages('item', 'can_sole_dup_id');
      expect(soleDupMsgs.map((m) => m.id)).toEqual(['u_1', 'u_1__mig2']);

      // `P1-15-A`: Insert malformed runtime payloads into already-migrated v11 DB, run periodic maintenance (+601s), and read!
      r8Db.db
        .prepare(
          `INSERT INTO copilot_threads (id, context_kind, context_id, model_id, messages_json, updated_at)
           VALUES
             ('thd_m1', 'item', 'm_item_1', 'deepseek-flash', '["legacy"]', ?),
             ('thd_m2', 'item', 'm_item_2', 'deepseek-flash', '[null,"legacy"]', ?),
             ('thd_m3', 'item', 'm_item_3', 'deepseek-flash', '{"x":"legacy"}', ?)`
        )
        .run(r8Now, r8Now, r8Now);
      expect(r8Db.maybeRunPeriodicMaintenance(Date.now() + 601_000)).toBe(true);
      expect(r8Db.getCopilotMessages('item', 'm_item_1')[0]?.content).toContain('legacy');
      expect(r8Db.getCopilotMessages('item', 'm_item_2')[0]?.content).toContain('legacy');
      expect(r8Db.getCopilotMessages('item', 'm_item_3')[0]?.content).toContain('legacy');
    } finally {
      r8Db.close();
    }

    // (c) `P1-10` A & B: 2,501-deep `subscribed: false`, 2,600-sibling `subscribed: false`, contradictory `title`/`header`,
    //     continuation command `targetId: "recommended-channels"`, action `sectionIdentifier: "recommended-channels"`,
    //     and DOM `<ytd-channel-renderer target-id="recommended-channels">`!
    let deep2501: Record<string, unknown> = { subscribed: false };
    for (let i = 0; i < 2501; i += 1) {
      deep2501 = { n: deep2501 };
    }
    const wide2600: Record<string, unknown> = {};
    for (let i = 0; i < 2600; i += 1) {
      wide2600[`decoy_${i}`] = { x: i };
    }
    wide2600.zReal = { subscribed: false };

    const ytR8Parsed = extractYouTubeChannelsFromBrowseJson(
      {
        contents: {
          twoColumnBrowseResultsRenderer: {
            tabs: [
              {
                tabRenderer: {
                  selected: true,
                  endpoint: { browseEndpoint: { browseId: 'FEchannels' } },
                  content: {
                    sectionListRenderer: {
                      targetId: 'channels-sub-list',
                      contents: [
                        {
                          itemSectionRenderer: {
                            contents: [
                              {
                                channelRenderer: {
                                  channelId: 'UC1212121212121212121212',
                                  title: { simpleText: 'Valid R8 Channel' },
                                },
                              },
                              {
                                channelRenderer: {
                                  channelId: 'UC2323232323232323232323',
                                  title: { simpleText: 'Deep 2501 Unsub' },
                                  btn: deep2501,
                                },
                              },
                              {
                                channelRenderer: {
                                  channelId: 'UC3434343434343434343434',
                                  title: { simpleText: 'Wide 2600 Unsub' },
                                  btn: wide2600,
                                },
                              },
                            ],
                          },
                        },
                        {
                          shelfRenderer: {
                            title: { simpleText: 'Subscriptions' },
                            header: { simpleText: 'You might enjoy' },
                            content: {
                              expandedShelfContentsRenderer: {
                                items: [
                                  {
                                    channelRenderer: {
                                      channelId: 'UC4545454545454545454545',
                                      title: { simpleText: 'Contradictory Header Promo' },
                                    },
                                  },
                                ],
                              },
                            },
                          },
                        },
                        {
                          continuationItemRenderer: {
                            continuationEndpoint: {
                              continuationCommand: {
                                token: 'BAD_CMD_TOKEN',
                                targetId: 'recommended-channels',
                              },
                            },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
      { mode: 'initial_browse' }
    );
    expect(ytR8Parsed.entries).toEqual([
      { channelId: 'UC1212121212121212121212', title: 'Valid R8 Channel' },
    ]);
    expect(ytR8Parsed.continuationTokens).toEqual([]);

    // Continuation action matching `targetId` but declaring conflicting `sectionIdentifier: "recommended-channels"` -> rejected!
    expect(
      extractYouTubeChannelsFromBrowseJson(
        {
          onResponseReceivedActions: [
            {
              appendContinuationItemsAction: {
                targetId: 'channels-sub-list',
                sectionIdentifier: 'recommended-channels',
                continuationItems: [
                  {
                    channelRenderer: {
                      channelId: 'UC5656565656565656565656',
                      title: { simpleText: 'Conflicting Section Identifier' },
                    },
                  },
                ],
              },
            },
          ],
        },
        { mode: 'owned_continuation', expectedTargetId: 'channels-sub-list' }
      ).entries
    ).toEqual([]);

    // DOM `<ytd-channel-renderer target-id="recommended-channels">` -> rejected!
    const ytDomChannelTargetRes = await runYouTubeDomReader(`
      <ytd-browse page-subtype="channels">
        <ytd-item-section-renderer>
          <ytd-channel-renderer>
            <a href="/channel/UC1212121212121212121212"><span id="text">Valid DOM Channel</span></a>
          </ytd-channel-renderer>
          <ytd-channel-renderer target-id="recommended-channels">
            <a href="/channel/UC6767676767676767676767"><span id="text">Recommended DOM Channel</span></a>
          </ytd-channel-renderer>
        </ytd-item-section-renderer>
      </ytd-browse>
    `);
    expect(ytDomChannelTargetRes.entries).toEqual([
      { channelId: 'UC1212121212121212121212', title: 'Valid DOM Channel' },
    ]);

    // (d) `P1-11` Spotify Round-8 fixtures:
    // 1. `<ul><li><h2>Recommended</h2></li><li><a href="/show/abc123456789">Unrelated</a></li></ul>`
    const spUlHeadingLi = await runSpotifyReader(`
      <main>
        <div data-testid="collection-podcasts-grid">
          <a href="/show/zzzzzzzzzzzz">Saved</a>
          <ul>
            <li><h2>Recommended</h2></li>
            <li><a href="/show/abc123456789">Unrelated</a></li>
          </ul>
        </div>
      </main>
    `);
    expect(spUlHeadingLi.entries.map((e) => e.title)).toEqual(['Saved']);

    // 2. Inner `role="grid"` labeled `New releases` inside `<section><h2>Your shows</h2>...`
    const spInnerNewReleasesGrid = await runSpotifyReader(`
      <main>
        <section>
          <h2>Your shows</h2>
          <div role="grid" aria-label="New releases">
            <a href="/show/newrel1234567">New Release Promo</a>
          </div>
        </section>
      </main>
    `);
    expect(spInnerNewReleasesGrid.entries).toEqual([]);

    // 3. `data-testid="shows-grid"` explicitly preceded by `<h2>New releases</h2>`
    const spShowsGridPrecededByNewReleases = await runSpotifyReader(`
      <main>
        <h2>New releases</h2>
        <div data-testid="shows-grid">
          <a href="/show/newrel2345678">Preceded Shows Grid Promo</a>
        </div>
      </main>
    `);
    expect(spShowsGridPrecededByNewReleases.entries).toEqual([]);

    // 4. Single-show `<article>` containing an independent non-library region heading `<h2>New releases</h2>`
    const spArticleWithIndependentHeading = await runSpotifyReader(`
      <main>
        <div data-testid="collection-podcasts-grid">
          <article data-encore-id="card">
            <h3><a href="/show/zzzzzzzzzzzz">Saved</a></h3>
          </article>
          <article>
            <h2>New releases</h2>
            <a href="/show/abc123456789">Unrelated</a>
          </article>
        </div>
      </main>
    `);
    expect(spArticleWithIndependentHeading.entries.map((e) => e.title)).toEqual(['Saved']);

    // 12. Round-9 `P1-15` A & B, `P1-10` A–C, and `P1-11` closure checks:
    // (a) `P1-15-A` & `P1-15-B`:
    //     - Single-message JSON object created today inside a 50-day-old thread row -> RETAINED across v11 -> v12 migration & reopen!
    //     - Single-message JSON object created 50 days ago inside today's thread row -> EXPIRED & REMOVED!
    //     - Legacy `[A('x'), B('x')]` + Canonical `[B('x'), C('x')]` (equal timestamps) -> deduplicates to `A, B, C` (no duplicate `B`)!
    //     - Legacy `[A('x'), D('x')]` + Canonical `[E('x__mig2')]` -> reserves `'x__mig2'` so all 3 distinct turns `A, D, E` survive!
    const r9MigDir = makeTempDir('meridian-r9-mig-');
    cleanupDirs.push(r9MigDir);
    const r9Raw = new DatabaseSync(path.join(r9MigDir, 'meridian.sqlite'));
    const r9NowIso = new Date().toISOString();
    const r9FiftyDaysAgoIso = new Date(Date.now() - 50 * 86_400_000).toISOString();
    const r9EqualTs = new Date(Date.now() - 60_000).toISOString();

    r9Raw.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT '${r9NowIso}');
      INSERT INTO schema_migrations(version) VALUES (1),(2),(3),(4),(5),(6),(7),(8),(9),(10),(11);
      CREATE TABLE sources (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        platform TEXT NOT NULL,
        canonical_handle TEXT NOT NULL,
        title TEXT NOT NULL,
        feed_url TEXT,
        site_url TEXT NOT NULL,
        avatar_url TEXT,
        subscribed INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_synced_at TEXT,
        last_error TEXT,
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT '${r9NowIso}',
        UNIQUE(platform, canonical_handle)
      );
      CREATE TABLE items (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
        platform TEXT NOT NULL,
        canonical_external_id TEXT NOT NULL,
        partition TEXT NOT NULL,
        venue TEXT,
        title TEXT NOT NULL,
        author TEXT,
        url TEXT NOT NULL,
        media_url TEXT,
        pdf_url TEXT,
        local_pdf_path TEXT,
        thumbnail_url TEXT,
        published_at TEXT NOT NULL,
        duration_sec INTEGER,
        summary_text TEXT NOT NULL DEFAULT '',
        content_md TEXT NOT NULL DEFAULT '',
        fulltext_status TEXT NOT NULL DEFAULT 'abstract_only',
        pages_json TEXT NOT NULL DEFAULT '[]',
        transcript_kind TEXT NOT NULL DEFAULT 'none',
        transcript_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        metrics_json TEXT NOT NULL DEFAULT '{}',
        discovery_json TEXT,
        ai_digest_md TEXT,
        ai_provenance TEXT NOT NULL DEFAULT 'none',
        ai_model_id TEXT,
        ai_grounding_json TEXT,
        is_read INTEGER NOT NULL DEFAULT 0,
        is_starred INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT '${r9NowIso}',
        UNIQUE(platform, canonical_external_id)
      );
      CREATE TABLE copilot_threads (
        id TEXT PRIMARY KEY,
        context_kind TEXT NOT NULL,
        context_id TEXT NOT NULL,
        model_id TEXT NOT NULL DEFAULT 'deepseek-flash',
        messages_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL DEFAULT '${r9NowIso}',
        UNIQUE(context_kind, context_id)
      );
    `);

    const r9FeedUrl = 'https://pods.example.org/r9/feed.xml';
    const r9CanonHandle = `rss:${r9FeedUrl}`;
    const r9SrcId = 'src_r9_canon';
    r9Raw
      .prepare(
        `INSERT INTO sources(id, kind, platform, canonical_handle, title, feed_url, site_url)
         VALUES (?, 'podcast', 'podcast', ?, 'R9 Pod Canon', ?, 'https://pods.example.org')`
      )
      .run(r9SrcId, r9CanonHandle, r9FeedUrl);

    // Pair 1 (`ep-abc`): Legacy (`platform='podcast_rss'`) `[A('x'), B('x')]` + Canonical (`platform='podcast'`) `[B('x'), C('x')]`
    const ep1CanonExt = `pod:${r9CanonHandle}::ep-abc`;
    const ep1CanonId = 'can_r9_ep1';
    r9Raw
      .prepare(
        `INSERT INTO items(id, source_id, platform, canonical_external_id, partition, title, url, published_at)
         VALUES ('itm_r9_ep1_leg', ?, 'podcast_rss', ?, 'podcast', 'Ep 1 Leg', 'https://pods.example.org/1', ?),
                (?, ?, 'podcast', ?, 'podcast', 'Ep 1 Canon', 'https://pods.example.org/1', ?)`
      )
      .run(r9SrcId, ep1CanonExt, r9NowIso, ep1CanonId, r9SrcId, ep1CanonExt, r9NowIso);

    r9Raw
      .prepare(
        `INSERT INTO copilot_threads(id, context_kind, context_id, messages_json, updated_at)
         VALUES ('thd_ep1_leg', 'item', 'itm_r9_ep1_leg', ?, ?),
                ('thd_ep1_can', 'item', ?, ?, ?)`
      )
      .run(
        JSON.stringify([
          { id: 'x', role: 'user', content: 'Turn A', createdAt: r9EqualTs },
          { id: 'x', role: 'assistant', content: 'Turn B', createdAt: r9EqualTs },
        ]),
        r9EqualTs,
        ep1CanonId,
        JSON.stringify([
          { id: 'x', role: 'assistant', content: 'Turn B', createdAt: r9EqualTs },
          { id: 'x', role: 'user', content: 'Turn C', createdAt: r9EqualTs },
        ]),
        r9EqualTs
      );

    // Pair 2 (`ep-reserve`): Legacy `[A('x'), D('x')]` + Canonical `[E('x__mig2')]`
    const ep2CanonExt = `pod:${r9CanonHandle}::ep-reserve`;
    const ep2CanonId = 'can_r9_ep2';
    r9Raw
      .prepare(
        `INSERT INTO items(id, source_id, platform, canonical_external_id, partition, title, url, published_at)
         VALUES ('itm_r9_ep2_leg', ?, 'podcast_rss', ?, 'podcast', 'Ep 2 Leg', 'https://pods.example.org/2', ?),
                (?, ?, 'podcast', ?, 'podcast', 'Ep 2 Canon', 'https://pods.example.org/2', ?)`
      )
      .run(r9SrcId, ep2CanonExt, r9NowIso, ep2CanonId, r9SrcId, ep2CanonExt, r9NowIso);

    r9Raw
      .prepare(
        `INSERT INTO copilot_threads(id, context_kind, context_id, messages_json, updated_at)
         VALUES ('thd_ep2_leg', 'item', 'itm_r9_ep2_leg', ?, ?),
                ('thd_ep2_can', 'item', ?, ?, ?)`
      )
      .run(
        JSON.stringify([
          { id: 'x', role: 'user', content: 'Turn A', createdAt: r9EqualTs },
          { id: 'x', role: 'assistant', content: 'Turn D', createdAt: r9EqualTs },
        ]),
        r9EqualTs,
        ep2CanonId,
        JSON.stringify([{ id: 'x__mig2', role: 'user', content: 'Turn E', createdAt: r9EqualTs }]),
        r9EqualTs
      );

    // Single-message JSON objects testing per-message retention (`P1-15-A`):
    r9Raw
      .prepare(
        `INSERT INTO copilot_threads(id, context_kind, context_id, messages_json, updated_at)
         VALUES ('thd_single_fresh_msg_old_row', 'item', 'itm_fresh_single', ?, ?),
                ('thd_single_old_msg_fresh_row', 'item', 'itm_expired_single', ?, ?),
                ('thd_wrapped_collection', 'item', 'itm_wrapped_coll', ?, ?)`
      )
      .run(
        JSON.stringify({ id: 's1', role: 'user', content: 'Fresh today turn', createdAt: r9NowIso }),
        r9FiftyDaysAgoIso,
        JSON.stringify({
          id: 's2',
          role: 'user',
          content: '50-day expired turn',
          createdAt: r9FiftyDaysAgoIso,
        }),
        r9NowIso,
        JSON.stringify({
          messages: [
            { id: 'w1', role: 'user', content: 'Wrapped fresh turn', createdAt: r9NowIso },
            { id: 'w2', role: 'assistant', content: 'Wrapped expired turn', createdAt: r9FiftyDaysAgoIso },
          ],
        }),
        r9FiftyDaysAgoIso
      );
    r9Raw.close();

    // Open & migrate v11 -> v12, close, and reopen to verify durable persistence!
    const r9Db1 = new MeridianDatabase(r9MigDir);
    r9Db1.close();
    const r9Db2 = new MeridianDatabase(r9MigDir);
    try {
      const ep1Msgs = r9Db2.getCopilotMessages('item', ep1CanonId);
      expect(ep1Msgs.map((m) => m.content)).toEqual(['Turn A', 'Turn B', 'Turn C']);
      expect(new Set(ep1Msgs.map((m) => m.id)).size).toBe(3);

      const ep2Msgs = r9Db2.getCopilotMessages('item', ep2CanonId);
      expect(ep2Msgs.map((m) => m.content)).toEqual(['Turn A', 'Turn D', 'Turn E']);
      expect(ep2Msgs.find((m) => m.content === 'Turn E')?.id).toBe('x__mig2');
      expect(new Set(ep2Msgs.map((m) => m.id)).size).toBe(3);

      const singleFreshMsgs = r9Db2.getCopilotMessages('item', 'itm_fresh_single');
      expect(singleFreshMsgs.map((m) => m.content)).toEqual(['Fresh today turn']);
      const singleExpiredMsgs = r9Db2.getCopilotMessages('item', 'itm_expired_single');
      expect(singleExpiredMsgs).toEqual([]);
      const wrappedMsgs = r9Db2.getCopilotMessages('item', 'itm_wrapped_coll');
      expect(wrappedMsgs.map((m) => m.content)).toEqual(['Wrapped fresh turn']);
    } finally {
      r9Db2.close();
    }

    // (b) `P1-10` YouTube Round-9 A, B, C:
    // A: Contradictory DOM `target-id="channels-sub-list" section-identifier="recommended-channels"` -> rejected!
    const ytDomContradictoryAttrs = await runYouTubeDomReader(`
      <ytd-browse page-subtype="channels">
        <ytd-item-section-renderer>
          <ytd-channel-renderer target-id="channels-sub-list" section-identifier="recommended-channels">
            <a href="/channel/UC3333333333333333333333"><span id="text">Unrelated Attr Channel</span></a>
          </ytd-channel-renderer>
        </ytd-item-section-renderer>
      </ytd-browse>
    `);
    expect(ytDomContradictoryAttrs.entries).toEqual([]);

    // B: Continuation action carrying matching `targetId`, `title: "Subscriptions"`, and contradictory `header: "Recommended"` -> rejected!
    expect(
      extractYouTubeChannelsFromBrowseJson(
        {
          onResponseReceivedActions: [
            {
              appendContinuationItemsAction: {
                targetId: 'channels-sub-list',
                title: { simpleText: 'Subscriptions' },
                header: { simpleText: 'Recommended' },
                continuationItems: [
                  {
                    channelRenderer: {
                      channelId: 'UC4545454545454545454545',
                      title: { simpleText: 'Contradictory Action Header Channel' },
                    },
                  },
                ],
              },
            },
          ],
        },
        { mode: 'owned_continuation', expectedTargetId: 'channels-sub-list' }
      ).entries
    ).toEqual([]);

    // C: Signed-in `ytInitialData` marking `UC7878787878787878787878` as `subscribed: false` (0 JSON entries),
    //    followed by DOM fallback rendering that same channel without `[subscribed="false"]` -> MUST NOT import!
    const ytUnsubHtml = `<html><head><script>ytcfg.set({"LOGGED_IN":true});</script></head><body><script>var ytInitialData = ${JSON.stringify(
      {
        contents: {
          twoColumnBrowseResultsRenderer: {
            tabs: [
              {
                tabRenderer: {
                  selected: true,
                  endpoint: { browseEndpoint: { browseId: 'FEchannels' } },
                  content: {
                    sectionListRenderer: {
                      contents: [
                        {
                          itemSectionRenderer: {
                            contents: [
                              {
                                channelRenderer: {
                                  channelId: 'UC7878787878787878787878',
                                  title: { simpleText: 'Unsubscribed In JSON' },
                                  subscribed: false,
                                },
                              },
                            ],
                          },
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      }
    )};</script></body></html>`;
    let r9ImportedYtEntries: Array<{ channelId: string; title: string }> = [];
    await syncYouTubeSubscriptions(
      {
        mediaSession: {
          fetch: async () => new Response(ytUnsubHtml, { status: 200 }),
        } as never,
        mediaView: { webContents: {} } as never,
        safeLoadMediaURL: async () => ({}) as never,
        withBackgroundMediaDocument: async (_url, fn) =>
          fn({
            getURL: () => 'https://www.youtube.com/feed/channels',
            executeJavaScript: async () => ({
              signedOut: false,
              entries: [{ channelId: 'UC7878787878787878787878', title: 'Unsubscribed In JSON' }],
            }),
          } as never),
      },
      {
        call: async (_method, payload) => {
          r9ImportedYtEntries = (payload as { entries: Array<{ channelId: string; title: string }> }).entries;
          return {
            platform: 'youtube',
            authenticated: true,
            imported: r9ImportedYtEntries.length,
            updated: 0,
            skipped: 0,
            ambiguous: [],
            warnings: [],
          } as never;
        },
      }
    );
    expect(r9ImportedYtEntries).toEqual([]);

    // (c) `P1-11` Spotify Round-9 enclosing contradictory regions, wrapper-separated headings, `role="heading"`, and `<h5>`:
    const spEnclosingNewReleasesSection = await runSpotifyReader(`
      <main>
        <section aria-label="New releases">
          <div data-testid="shows-grid">
            <a href="/show/abc123456789">Unrelated</a>
          </div>
        </section>
      </main>
    `);
    expect(spEnclosingNewReleasesSection.invalidDocument).toBe(true);
    expect(spEnclosingNewReleasesSection.entries).toEqual([]);

    const spWrapperSeparatedHeading = await runSpotifyReader(`
      <main>
        <section>
          <h2>New releases</h2>
          <div class="intermediate-wrapper">
            <div data-testid="shows-grid">
              <a href="/show/abc123456789">Unrelated</a>
            </div>
          </div>
        </section>
      </main>
    `);
    expect(spWrapperSeparatedHeading.invalidDocument).toBe(true);
    expect(spWrapperSeparatedHeading.entries).toEqual([]);

    const spAriaRoleHeading = await runSpotifyReader(`
      <main>
        <div role="heading" aria-level="2">Recommended</div>
        <div data-testid="shows-grid">
          <a href="/show/abc123456789">Unrelated</a>
        </div>
      </main>
    `);
    expect(spAriaRoleHeading.invalidDocument).toBe(true);
    expect(spAriaRoleHeading.entries).toEqual([]);

    const spInlineH5Recommended = await runSpotifyReader(`
      <main>
        <div data-testid="collection-podcasts-grid">
          <a href="/show/zzzzzzzzzzzz">Saved</a>
          <h5>Recommended</h5>
          <a href="/show/abc123456789">Unrelated</a>
        </div>
      </main>
    `);
    expect(spInlineH5Recommended.entries.map((e) => e.title)).toEqual(['Saved']);

    // (d) WCAG 2.2 SC 1.4.4 Discovery 200% zoom combined vertical scrollability recorded in `runtime-audit.json`:
    const recordedVisualAudit = JSON.parse(
      fs.readFileSync(
        path.resolve(process.cwd(), 'docs/visual-gate/runtime-audit.json'),
        'utf8'
      )
    ) as {
      zoom200DiscoveryState?: {
        tunerInsideScrollableList?: boolean;
        sliderCount?: number;
        resultCount?: number;
        allTunerControlsReachable?: boolean;
        firstResultReachable?: boolean;
        allResultsReachable?: boolean;
        failingResultIndex?: number | null;
        offendingDiscoveryControl?: unknown;
      };
    };
    expect(recordedVisualAudit.zoom200DiscoveryState?.tunerInsideScrollableList).toBe(true);
    expect(recordedVisualAudit.zoom200DiscoveryState?.sliderCount).toBe(3);
    expect(recordedVisualAudit.zoom200DiscoveryState?.resultCount).toBe(21);
    expect(recordedVisualAudit.zoom200DiscoveryState?.allTunerControlsReachable).toBe(true);
    expect(recordedVisualAudit.zoom200DiscoveryState?.firstResultReachable).toBe(true);
    expect(recordedVisualAudit.zoom200DiscoveryState?.allResultsReachable).toBe(true);
    expect(recordedVisualAudit.zoom200DiscoveryState?.failingResultIndex).toBeNull();
    expect(recordedVisualAudit.zoom200DiscoveryState?.offendingDiscoveryControl).toBeNull();

    // 13. Round-10 closure checks (`P1-15-A` Round-8 v11 recovery envelopes, `P1-15-B` 3-alias sequential merges + keyed dicts,
    //     `P1-10` root DOM attrs + recognitionShelfRenderer + budget exhaustion, and `P1-11` multi-grid section + multi-heading + aria-labelledby):
    const r10Dir = makeTempDir('meridian-r10-mig-');
    cleanupDirs.push(r10Dir);
    const r10Raw = new DatabaseSync(path.join(r10Dir, 'meridian.sqlite'));
    const r10TwoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const r10ThirtyOneDaysAgo = new Date(Date.now() - 31 * 86_400_000).toISOString();
    const r10FiftyDaysAgo = new Date(Date.now() - 50 * 86_400_000).toISOString();
    const r10EqualTs = new Date(Date.now() - 120_000).toISOString();

    // Simulate a database that ALREADY passed through Round-8 Migration v11 (`5fff07e`) and has v11 synthetic `recovered_*` envelopes
    // plus 3-alias historical item representations (`canonical` + `unscoped` + `sourceId-scoped`) and keyed dictionary threads!
    r10Raw.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT '${r10TwoDaysAgo}');
      INSERT INTO schema_migrations(version) VALUES (1),(2),(3),(4),(5),(6),(7),(8),(9),(10),(11);
      CREATE TABLE sources (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        platform TEXT NOT NULL,
        canonical_handle TEXT NOT NULL,
        title TEXT NOT NULL,
        feed_url TEXT,
        site_url TEXT NOT NULL,
        avatar_url TEXT,
        subscribed INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_synced_at TEXT,
        last_error TEXT,
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT '${r10TwoDaysAgo}',
        UNIQUE(platform, canonical_handle)
      );
      CREATE TABLE items (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
        platform TEXT NOT NULL,
        canonical_external_id TEXT NOT NULL,
        partition TEXT NOT NULL,
        venue TEXT,
        title TEXT NOT NULL,
        author TEXT,
        url TEXT NOT NULL,
        media_url TEXT,
        pdf_url TEXT,
        local_pdf_path TEXT,
        thumbnail_url TEXT,
        published_at TEXT NOT NULL,
        duration_sec INTEGER,
        summary_text TEXT NOT NULL DEFAULT '',
        content_md TEXT NOT NULL DEFAULT '',
        fulltext_status TEXT NOT NULL DEFAULT 'abstract_only',
        pages_json TEXT NOT NULL DEFAULT '[]',
        transcript_kind TEXT NOT NULL DEFAULT 'none',
        transcript_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        metrics_json TEXT NOT NULL DEFAULT '{}',
        discovery_json TEXT,
        ai_digest_md TEXT,
        ai_provenance TEXT NOT NULL DEFAULT 'none',
        ai_model_id TEXT,
        ai_grounding_json TEXT,
        is_read INTEGER NOT NULL DEFAULT 0,
        is_starred INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT '${r10TwoDaysAgo}',
        UNIQUE(platform, canonical_external_id)
      );
      CREATE TABLE copilot_threads (
        id TEXT PRIMARY KEY,
        context_kind TEXT NOT NULL,
        context_id TEXT NOT NULL,
        model_id TEXT NOT NULL DEFAULT 'deepseek-flash',
        messages_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL DEFAULT '${r10TwoDaysAgo}',
        UNIQUE(context_kind, context_id)
      );
    `);

    const r10Handle = 'rss:https://pods.example.org/r10/feed.xml';
    r10Raw
      .prepare(
        `INSERT INTO sources(id, kind, platform, canonical_handle, title, feed_url, site_url)
         VALUES ('src_r10', 'podcast', 'podcast', ?, 'R10 Podcast', 'https://pods.example.org/r10/feed.xml', 'https://pods.example.org')`
      )
      .run(r10Handle);

    // 3-alias Group 1 (`ep3a`): Canonical `A(x)` + Unscoped `B(x)` + Source-ID-scoped `B(x)` -> MUST become `[A, B]`!
    // 3-alias Group 2 (`ep3b`): Canonical `A(x)` + Unscoped `B(x)` + Source-ID-scoped `B(x__mig2)` -> MUST preserve ALL 3 `[A, B, B]`!
    // 2-alias Group 3 (`epdict`): Both threads store identical turn under dictionary key `turn42` without internal `id` -> MUST deduplicate to 1!
    r10Raw
      .prepare(
        `INSERT INTO items(id, source_id, platform, canonical_external_id, partition, title, url, published_at)
         VALUES
           ('itm_v11_fresh', 'src_r10', 'podcast', ?, 'podcast', 'V11 Fresh Item', 'https://pods.example.org/vf', ?),
           ('itm_v11_old', 'src_r10', 'podcast', ?, 'podcast', 'V11 Old Item', 'https://pods.example.org/vo', ?),
           ('can_3a', 'src_r10', 'podcast', ?, 'podcast', '3A Canon', 'https://pods.example.org/3a', ?),
           ('unsc_3a', 'src_r10', 'podcast', 'pod:ep3a', 'podcast', '3A Unscoped', 'https://pods.example.org/3a', ?),
           ('sid_3a', 'src_r10', 'podcast', 'pod:src_r10::ep3a', 'podcast', '3A SrcScoped', 'https://pods.example.org/3a', ?),
           ('can_3b', 'src_r10', 'podcast', ?, 'podcast', '3B Canon', 'https://pods.example.org/3b', ?),
           ('unsc_3b', 'src_r10', 'podcast', 'pod:ep3b', 'podcast', '3B Unscoped', 'https://pods.example.org/3b', ?),
           ('sid_3b', 'src_r10', 'podcast', 'pod:src_r10::ep3b', 'podcast', '3B SrcScoped', 'https://pods.example.org/3b', ?),
           ('can_dict', 'src_r10', 'podcast', ?, 'podcast', 'Dict Canon', 'https://pods.example.org/d', ?),
           ('leg_dict', 'src_r10', 'podcast_rss', ?, 'podcast', 'Dict Leg', 'https://pods.example.org/d', ?)`
      )
      .run(
        `pod:${r10Handle}::vfresh`,
        r10TwoDaysAgo,
        `pod:${r10Handle}::vold`,
        r10TwoDaysAgo,
        `pod:${r10Handle}::ep3a`,
        r10TwoDaysAgo,
        r10TwoDaysAgo,
        r10TwoDaysAgo,
        `pod:${r10Handle}::ep3b`,
        r10TwoDaysAgo,
        r10TwoDaysAgo,
        r10TwoDaysAgo,
        `pod:${r10Handle}::epdict`,
        r10TwoDaysAgo,
        `pod:${r10Handle}::epdict`,
        r10TwoDaysAgo
      );

    // Simulate Round-8 (`5fff07e`) synthetic `recovered_*` envelopes already stored at v11!
    const v11WrappedFreshIn31dThread = JSON.stringify([
      {
        id: 'recovered_thd_v11_fresh',
        role: 'assistant',
        content: `[历史会话恢复记录 thd_v11_fresh]: ${JSON.stringify({
          id: 's_fresh',
          role: 'user',
          content: 'Fresh message wrapped in Round 8 v11',
          createdAt: r10TwoDaysAgo,
        })}`,
        provenance: 'local_extractive',
        createdAt: r10ThirtyOneDaysAgo,
      },
    ]);
    const v11WrappedExpiredIn2dThread = JSON.stringify([
      {
        id: 'recovered_thd_v11_old',
        role: 'assistant',
        content: `[历史会话恢复记录 thd_v11_old]: ${JSON.stringify({
          id: 's_old',
          role: 'user',
          content: 'Expired 50d message wrapped in Round 8 v11',
          createdAt: r10FiftyDaysAgo,
        })}`,
        provenance: 'local_extractive',
        createdAt: r10TwoDaysAgo,
      },
    ]);

    r10Raw
      .prepare(
        `INSERT INTO copilot_threads(id, context_kind, context_id, messages_json, updated_at)
         VALUES
           ('thd_v11_fresh', 'item', 'itm_v11_fresh', ?, ?),
           ('thd_v11_old', 'item', 'itm_v11_old', ?, ?),
           ('thd_can_3a', 'item', 'can_3a', ?, ?),
           ('thd_unsc_3a', 'item', 'unsc_3a', ?, ?),
           ('thd_sid_3a', 'item', 'sid_3a', ?, ?),
           ('thd_can_3b', 'item', 'can_3b', ?, ?),
           ('thd_unsc_3b', 'item', 'unsc_3b', ?, ?),
           ('thd_sid_3b', 'item', 'sid_3b', ?, ?),
           ('thd_can_dict', 'item', 'can_dict', ?, ?),
           ('thd_leg_dict', 'item', 'leg_dict', ?, ?)`
      )
      .run(
        v11WrappedFreshIn31dThread,
        r10ThirtyOneDaysAgo,
        v11WrappedExpiredIn2dThread,
        r10TwoDaysAgo,
        JSON.stringify([{ id: 'x', role: 'user', content: 'A', createdAt: r10EqualTs }]),
        r10EqualTs,
        JSON.stringify([{ id: 'x', role: 'assistant', content: 'B', createdAt: r10EqualTs }]),
        r10EqualTs,
        JSON.stringify([{ id: 'x', role: 'assistant', content: 'B', createdAt: r10EqualTs }]),
        r10EqualTs,
        JSON.stringify([{ id: 'x', role: 'user', content: 'A', createdAt: r10EqualTs }]),
        r10EqualTs,
        JSON.stringify([{ id: 'x', role: 'assistant', content: 'B', createdAt: r10EqualTs }]),
        r10EqualTs,
        JSON.stringify([{ id: 'x__mig2', role: 'assistant', content: 'B', createdAt: r10EqualTs }]),
        r10EqualTs,
        JSON.stringify({ turn42: { role: 'user', content: 'Keyed turn 42', createdAt: r10EqualTs } }),
        r10EqualTs,
        JSON.stringify({ turn42: { role: 'user', content: 'Keyed turn 42', createdAt: r10EqualTs } }),
        r10EqualTs
      );
    // Simulate re-running `reconcileLegacySourcesAndItems` (removing migration 4 to trigger full 3-way item reconciliation!) + Migration v13
    r10Raw.exec('DELETE FROM schema_migrations WHERE version IN (4, 12, 13);');
    r10Raw.close();

    const r10Db1 = new MeridianDatabase(r10Dir);
    r10Db1.close();
    const r10Db2 = new MeridianDatabase(r10Dir);
    try {
      expect(r10Db2.getCopilotMessages('item', 'itm_v11_fresh').map((m) => m.content)).toEqual([
        'Fresh message wrapped in Round 8 v11',
      ]);
      expect(r10Db2.getCopilotMessages('item', 'itm_v11_old')).toEqual([]);

      const msgs3a = r10Db2.getCopilotMessages('item', 'can_3a');
      expect(msgs3a).toHaveLength(2);
      expect(msgs3a.map((m) => m.content).sort()).toEqual(['A', 'B']);
      expect(new Set(msgs3a.map((m) => m.id)).size).toBe(2);

      const msgs3b = r10Db2.getCopilotMessages('item', 'can_3b');
      expect(msgs3b).toHaveLength(3);
      expect(msgs3b.map((m) => m.content).sort()).toEqual(['A', 'B', 'B']);
      expect(new Set(msgs3b.map((m) => m.id)).size).toBe(3);
      expect(msgs3b.some((m) => m.id === 'x__mig2')).toBe(true);

      const msgsDict = r10Db2.getCopilotMessages('item', 'can_dict');
      expect(msgsDict.map((m) => ({ id: m.id, content: m.content }))).toEqual([
        { id: 'turn42', content: 'Keyed turn 42' },
      ]);
    } finally {
      r10Db2.close();
    }

    // (b) `P1-10` Round-10 YouTube root DOM attributes, `recognitionShelfRenderer` exclusion across DOM & continuation, and budget exhaustion:
    const ytDomRootConflict = await runYouTubeDomReader(`
      <ytd-browse page-subtype="channels" target-id="channels-sub-list" section-identifier="recommended-channels">
        <ytd-item-section-renderer>
          <ytd-channel-renderer>
            <a href="/channel/UC9999999999999999999999"><span id="text">Root Conflict Channel</span></a>
          </ytd-channel-renderer>
        </ytd-item-section-renderer>
      </ytd-browse>
    `);
    expect(ytDomRootConflict.entries).toEqual([]);

    const ytRecShelfHtml = `<html><head><script>ytcfg.set({"LOGGED_IN":true,"INNERTUBE_API_KEY":"AIzaSyMockKey123456789012345"});</script></head><body><script>var ytInitialData = ${JSON.stringify(
      {
        contents: {
          twoColumnBrowseResultsRenderer: {
            tabs: [
              {
                tabRenderer: {
                  selected: true,
                  endpoint: { browseEndpoint: { browseId: 'FEchannels' } },
                  content: {
                    sectionListRenderer: {
                      contents: [
                        {
                          recognitionShelfRenderer: {
                            items: [
                              {
                                channelRenderer: {
                                  channelId: 'UC8181818181818181818181',
                                  title: { simpleText: 'Recognition Promo Channel' },
                                },
                              },
                            ],
                          },
                        },
                        {
                          continuationItemRenderer: {
                            continuationEndpoint: {
                              continuationCommand: {
                                token: 'CONT_R10_1',
                                targetId: 'channels-sub-list',
                              },
                            },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      }
    )};</script></body></html>`;
    let r10YtEntries: Array<{ channelId: string; title: string }> = [];
    await syncYouTubeSubscriptions(
      {
        mediaSession: {
          fetch: async (reqUrl: string) => {
            if (reqUrl.includes('/feed/channels')) {
              return new Response(ytRecShelfHtml, { status: 200 });
            }
            return new Response(
              JSON.stringify({
                onResponseReceivedActions: [
                  {
                    appendContinuationItemsAction: {
                      targetId: 'channels-sub-list',
                      continuationItems: [
                        {
                          channelRenderer: {
                            channelId: 'UC8181818181818181818181',
                            title: { simpleText: 'Recognition Promo Channel' },
                          },
                        },
                        {
                          channelRenderer: {
                            channelId: 'UC8282828282828282828282',
                            title: { simpleText: 'Legit Subscribed Page 2' },
                          },
                        },
                      ],
                    },
                  },
                ],
              }),
              { status: 200 }
            );
          },
        } as never,
        mediaView: { webContents: {} } as never,
        safeLoadMediaURL: async () => ({}) as never,
        withBackgroundMediaDocument: async (_url, fn) =>
          fn({
            getURL: () => 'https://www.youtube.com/feed/channels',
            executeJavaScript: async () => ({
              signedOut: false,
              entries: [{ channelId: 'UC8181818181818181818181', title: 'Recognition Promo Channel' }],
            }),
          } as never),
      },
      {
        call: async (_method, payload) => {
          r10YtEntries = (payload as { entries: Array<{ channelId: string; title: string }> }).entries;
          return {
            platform: 'youtube',
            authenticated: true,
            imported: r10YtEntries.length,
            updated: 0,
            skipped: 0,
            ambiguous: [],
            warnings: [],
          } as never;
        },
      }
    );
    // `UC8181818181818181818181` from `recognitionShelfRenderer` MUST be excluded from BOTH DOM fallback AND continuation!
    expect(r10YtEntries).toEqual([
      { channelId: 'UC8282828282828282828282', title: 'Legit Subscribed Page 2' },
    ]);

    // Deep >48-level subtree sets `exclusionBudgetExhausted: true` and blocks DOM fallback!
    let deepTree: Record<string, unknown> = {
      channelRenderer: {
        channelId: 'UC8383838383838383838383',
        title: { simpleText: 'Deep Budget Channel' },
        subscribed: false,
      },
    };
    for (let d = 0; d < 52; d += 1) {
      deepTree = { items: [deepTree] };
    }
    const ytDeepRes = extractYouTubeChannelsFromBrowseJson({
      contents: {
        twoColumnBrowseResultsRenderer: {
          tabs: [
            {
              tabRenderer: {
                selected: true,
                endpoint: { browseEndpoint: { browseId: 'FEchannels' } },
                content: deepTree,
              },
            },
          ],
        },
      },
    });
    expect(ytDeepRes.exclusionBudgetExhausted).toBe(true);
    expect(ytDeepRes.entries).toEqual([]);

    // (c) `P1-11` Round-10 Spotify multi-grid under shared contradictory heading, multi-heading wrapper, `aria-label` heading, and `aria-labelledby` region:
    const spTwoGridsUnderNewReleases = await runSpotifyReader(`
      <main>
        <section>
          <h2>New releases</h2>
          <div data-testid="shows-grid">
            <a href="/show/abc123456789">First</a>
          </div>
          <div data-testid="shows-grid">
            <a href="/show/xyz123456789">Second</a>
          </div>
        </section>
      </main>
    `);
    expect(spTwoGridsUnderNewReleases.invalidDocument).toBe(true);
    expect(spTwoGridsUnderNewReleases.entries).toEqual([]);

    const spDualHeadingWrapper = await runSpotifyReader(`
      <main>
        <div>
          <h2>Your Shows</h2>
          <h3>Recommended</h3>
        </div>
        <div data-testid="shows-grid">
          <a href="/show/abc123456789">Unrelated</a>
        </div>
      </main>
    `);
    expect(spDualHeadingWrapper.invalidDocument).toBe(true);
    expect(spDualHeadingWrapper.entries).toEqual([]);

    const spAriaLabelHeading = await runSpotifyReader(`
      <main>
        <div role="heading" aria-level="2" aria-label="Recommended"></div>
        <div data-testid="shows-grid">
          <a href="/show/abc123456789">Unrelated</a>
        </div>
      </main>
    `);
    expect(spAriaLabelHeading.invalidDocument).toBe(true);
    expect(spAriaLabelHeading.entries).toEqual([]);

    const spAriaLabelledByRegion = await runSpotifyReader(`
      <main>
        <span id="hdr-rec-r10">Recommended</span>
        <section aria-labelledby="hdr-rec-r10">
          <div data-testid="shows-grid">
            <a href="/show/abc123456789">Unrelated</a>
          </div>
        </section>
      </main>
    `);
    expect(spAriaLabelledByRegion.invalidDocument).toBe(true);
    expect(spAriaLabelledByRegion.entries).toEqual([]);

    // 14. Round-11 closure checks (`P1-15-A` indexed ID-less envelopes & expanded chronological sort,
    //     `P1-15-B` normal v13 -> v14 upgrade WITHOUT deleting any schema_migrations row,
    //     `P1-10` null/window.ytInitialData + secondaryContents + >500 sibling exclusion + continuation budget fail-closed,
    //     and `P1-11` <main> root aria-label/aria-labelledby + sibling <section shows-grid> positive & negative controls):
    const r11Dir = makeTempDir('meridian-r11-mig-');
    cleanupDirs.push(r11Dir);
    const r11Raw = new DatabaseSync(path.join(r11Dir, 'meridian.sqlite'));
    const r11BaseMs = Date.now() - 3 * 86_400_000;
    const r11T1 = new Date(r11BaseMs + 10_000).toISOString();
    const r11T2 = new Date(r11BaseMs + 20_000).toISOString();
    const r11T3 = new Date(r11BaseMs + 30_000).toISOString();
    const r11EqualTs = new Date(r11BaseMs).toISOString();

    // All existing migration versions 1..13 remain 100% intact (NO `DELETE FROM schema_migrations`!)
    r11Raw.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT '${r11EqualTs}');
      INSERT INTO schema_migrations(version) VALUES (1),(2),(3),(4),(5),(6),(7),(8),(9),(10),(11),(12),(13);
      CREATE TABLE sources (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        platform TEXT NOT NULL,
        canonical_handle TEXT NOT NULL,
        title TEXT NOT NULL,
        feed_url TEXT,
        site_url TEXT NOT NULL,
        avatar_url TEXT,
        subscribed INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_synced_at TEXT,
        last_error TEXT,
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT '${r11EqualTs}',
        UNIQUE(platform, canonical_handle)
      );
      CREATE TABLE items (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
        platform TEXT NOT NULL,
        canonical_external_id TEXT NOT NULL,
        partition TEXT NOT NULL,
        venue TEXT,
        title TEXT NOT NULL,
        author TEXT,
        url TEXT NOT NULL,
        media_url TEXT,
        pdf_url TEXT,
        local_pdf_path TEXT,
        thumbnail_url TEXT,
        published_at TEXT NOT NULL,
        duration_sec INTEGER,
        summary_text TEXT NOT NULL DEFAULT '',
        content_md TEXT NOT NULL DEFAULT '',
        fulltext_status TEXT NOT NULL DEFAULT 'abstract_only',
        pages_json TEXT NOT NULL DEFAULT '[]',
        transcript_kind TEXT NOT NULL DEFAULT 'none',
        transcript_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        metrics_json TEXT NOT NULL DEFAULT '{}',
        discovery_json TEXT,
        ai_digest_md TEXT,
        ai_provenance TEXT NOT NULL DEFAULT 'none',
        ai_model_id TEXT,
        ai_grounding_json TEXT,
        is_read INTEGER NOT NULL DEFAULT 0,
        is_starred INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT '${r11EqualTs}',
        UNIQUE(platform, canonical_external_id)
      );
      CREATE TABLE copilot_threads (
        id TEXT PRIMARY KEY,
        context_kind TEXT NOT NULL,
        context_id TEXT NOT NULL,
        model_id TEXT NOT NULL DEFAULT 'deepseek-flash',
        messages_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL DEFAULT '${r11EqualTs}',
        UNIQUE(context_kind, context_id)
      );
    `);

    const r11Handle = 'rss:https://pods.example.org/r11/feed.xml';
    r11Raw
      .prepare(
        `INSERT INTO sources(id, kind, platform, canonical_handle, title, feed_url, site_url)
         VALUES ('src_r11', 'podcast', 'podcast', ?, 'R11 Podcast', 'https://pods.example.org/r11/feed.xml', 'https://pods.example.org')`
      )
      .run(r11Handle);

    r11Raw
      .prepare(
        `INSERT INTO items(id, source_id, platform, canonical_external_id, partition, title, url, published_at)
         VALUES
           ('itm_idless_goon', 'src_r11', 'podcast', ?, 'podcast', 'GoOn Item', 'https://pods.example.org/go', ?),
           ('itm_b_a_c', 'src_r11', 'podcast', ?, 'podcast', 'BAC Item', 'https://pods.example.org/bac', ?),
           ('can_r11_3a', 'src_r11', 'podcast', ?, 'podcast', '3A Canon', 'https://pods.example.org/3a', ?),
           ('unsc_r11_3a', 'src_r11', 'podcast', 'pod:r11ep3a', 'podcast', '3A Unscoped', 'https://pods.example.org/3a', ?),
           ('sid_r11_3a', 'src_r11', 'podcast', 'pod:src_r11::r11ep3a', 'podcast', '3A SrcScoped', 'https://pods.example.org/3a', ?),
           ('can_r11_3b', 'src_r11', 'podcast', ?, 'podcast', '3B Canon', 'https://pods.example.org/3b', ?),
           ('unsc_r11_3b', 'src_r11', 'podcast', 'pod:r11ep3b', 'podcast', '3B Unscoped', 'https://pods.example.org/3b', ?),
           ('sid_r11_3b', 'src_r11', 'podcast', 'pod:src_r11::r11ep3b', 'podcast', '3B SrcScoped', 'https://pods.example.org/3b', ?),
           ('can_r11_dict', 'src_r11', 'podcast', ?, 'podcast', 'Dict Canon', 'https://pods.example.org/d', ?),
           ('unsc_r11_dict', 'src_r11', 'podcast', 'pod:r11epdict', 'podcast', 'Dict Unscoped', 'https://pods.example.org/d', ?)`
      )
      .run(
        `pod:${r11Handle}::goon`,
        r11EqualTs,
        `pod:${r11Handle}::bac`,
        r11EqualTs,
        `pod:${r11Handle}::r11ep3a`,
        r11EqualTs,
        r11EqualTs,
        r11EqualTs,
        `pod:${r11Handle}::r11ep3b`,
        r11EqualTs,
        r11EqualTs,
        r11EqualTs,
        `pod:${r11Handle}::r11epdict`,
        r11EqualTs,
        r11EqualTs
      );

    // 1) Round-8 indexed envelopes for 3 ID-less turns `[{"role":"user","text":"go on"}, {"role":"assistant","text":"ok"}, {"role":"user","text":"go on"}]`
    const v11IndexedGoOnPayload = JSON.stringify([
      {
        id: 'recovered_thd_goon_0',
        role: 'assistant',
        content: `[历史会话恢复记录 thd_goon#0]: ${JSON.stringify({ role: 'user', text: 'go on' })}`,
        provenance: 'local_extractive',
        createdAt: r11EqualTs,
      },
      {
        id: 'recovered_thd_goon_1',
        role: 'assistant',
        content: `[历史会话恢复记录 thd_goon#1]: ${JSON.stringify({ role: 'assistant', text: 'ok' })}`,
        provenance: 'local_extractive',
        createdAt: r11EqualTs,
      },
      {
        id: 'recovered_thd_goon_2',
        role: 'assistant',
        content: `[历史会话恢复记录 thd_goon#2]: ${JSON.stringify({ role: 'user', text: 'go on' })}`,
        provenance: 'local_extractive',
        createdAt: r11EqualTs,
      },
    ]);

    // 2) Previously merged envelopes in `B -> A -> C` outer order whose embedded timestamps establish `A (T1) -> B (T2) -> C (T3)`
    const v11OutOfOrderEnvelopes = JSON.stringify([
      {
        id: 'recovered_thd_b',
        role: 'assistant',
        content: `[历史会话恢复记录 thd_b]: ${JSON.stringify({
          id: 'm_b',
          role: 'assistant',
          content: 'Turn B',
          createdAt: r11T2,
        })}`,
        provenance: 'local_extractive',
        createdAt: r11EqualTs,
      },
      {
        id: 'recovered_thd_ac',
        role: 'assistant',
        content: `[历史会话恢复记录 thd_ac]: ${JSON.stringify({
          messages: [
            { id: 'm_a', role: 'user', content: 'Turn A', createdAt: r11T1 },
            { id: 'm_c', role: 'user', content: 'Turn C', createdAt: r11T3 },
          ],
        })}`,
        provenance: 'local_extractive',
        createdAt: r11T3,
      },
    ]);

    r11Raw
      .prepare(
        `INSERT INTO copilot_threads(id, context_kind, context_id, messages_json, updated_at)
         VALUES
           ('thd_goon', 'item', 'itm_idless_goon', ?, ?),
           ('thd_bac', 'item', 'itm_b_a_c', ?, ?),
           ('thd_r11_can_3a', 'item', 'can_r11_3a', ?, ?),
           ('thd_r11_unsc_3a', 'item', 'unsc_r11_3a', ?, ?),
           ('thd_r11_sid_3a', 'item', 'sid_r11_3a', ?, ?),
           ('thd_r11_can_3b', 'item', 'can_r11_3b', ?, ?),
           ('thd_r11_unsc_3b', 'item', 'unsc_r11_3b', ?, ?),
           ('thd_r11_sid_3b', 'item', 'sid_r11_3b', ?, ?),
           ('thd_r11_can_dict', 'item', 'can_r11_dict', ?, ?),
           ('thd_r11_unsc_dict', 'item', 'unsc_r11_dict', ?, ?)`
      )
      .run(
        v11IndexedGoOnPayload,
        r11EqualTs,
        v11OutOfOrderEnvelopes,
        r11T3,
        JSON.stringify([{ id: 'x', role: 'user', content: 'A', createdAt: r11EqualTs }]),
        r11EqualTs,
        JSON.stringify([{ id: 'x', role: 'assistant', content: 'B', createdAt: r11EqualTs }]),
        r11EqualTs,
        JSON.stringify([{ id: 'x', role: 'assistant', content: 'B', createdAt: r11EqualTs }]),
        r11EqualTs,
        JSON.stringify([{ id: 'x', role: 'user', content: 'A', createdAt: r11EqualTs }]),
        r11EqualTs,
        JSON.stringify([{ id: 'x', role: 'assistant', content: 'B', createdAt: r11EqualTs }]),
        r11EqualTs,
        JSON.stringify([{ id: 'x__mig2', role: 'assistant', content: 'B', createdAt: r11EqualTs }]),
        r11EqualTs,
        JSON.stringify({ turn42: { role: 'user', content: 'Keyed 42', createdAt: r11EqualTs } }),
        r11EqualTs,
        JSON.stringify({ turn42: { role: 'user', content: 'Keyed 42', createdAt: r11EqualTs } }),
        r11EqualTs
      );
    r11Raw.close();

    const r11Db1 = new MeridianDatabase(r11Dir);
    r11Db1.close();
    const r11Db2 = new MeridianDatabase(r11Dir);
    try {
      expect(r11Db2.getCopilotMessages('item', 'itm_idless_goon').map((m) => m.content)).toEqual([
        'go on',
        'ok',
        'go on',
      ]);
      expect(r11Db2.getCopilotMessages('item', 'itm_b_a_c').map((m) => m.content)).toEqual([
        'Turn A',
        'Turn B',
        'Turn C',
      ]);

      const r11Msgs3a = r11Db2.getCopilotMessages('item', 'can_r11_3a');
      expect(r11Msgs3a).toHaveLength(2);
      expect(r11Msgs3a.map((m) => m.content).sort()).toEqual(['A', 'B']);

      const r11Msgs3b = r11Db2.getCopilotMessages('item', 'can_r11_3b');
      expect(r11Msgs3b).toHaveLength(3);
      expect(r11Msgs3b.map((m) => m.content).sort()).toEqual(['A', 'B', 'B']);

      const r11MsgsDict = r11Db2.getCopilotMessages('item', 'can_r11_dict');
      expect(r11MsgsDict.map((m) => ({ id: m.id, content: m.content }))).toEqual([
        { id: 'turn42', content: 'Keyed 42' },
      ]);
    } finally {
      r11Db2.close();
    }

    // (b) `P1-10` Round-11 YouTube 4 paths:
    // 1. `var ytInitialData = null;` -> `exclusionBudgetExhausted: true` -> blocks DOM fallback!
    const ytNullHtml =
      '<html><head><script>ytcfg.set({"LOGGED_IN":true});</script></head><body><script>var ytInitialData = null;</script></body></html>';
    expect(extractYouTubeChannelsFromHtml(ytNullHtml).exclusionBudgetExhausted).toBe(true);
    let r11NullImported: unknown[] = [];
    await syncYouTubeSubscriptions(
      {
        mediaSession: { fetch: async () => new Response(ytNullHtml, { status: 200 }) } as never,
        mediaView: { webContents: {} } as never,
        safeLoadMediaURL: async () => ({}) as never,
        withBackgroundMediaDocument: async (_url, fn) =>
          fn({
            getURL: () => 'https://www.youtube.com/feed/channels',
            executeJavaScript: async () => ({
              signedOut: false,
              entries: [{ channelId: 'UC9191919191919191919191', title: 'Fallback Leak' }],
            }),
          } as never),
      },
      {
        call: async (_m, p) => {
          r11NullImported = (p as { entries: unknown[] }).entries;
          return { platform: 'youtube', authenticated: true, imported: 0, updated: 0, skipped: 0, ambiguous: [], warnings: [] } as never;
        },
      }
    );
    expect(r11NullImported).toEqual([]);

    // 2. `window.ytInitialData = {...}` with `subscribed: false` -> blocks DOM fallback!
    const ytWindowDotHtml = `<html><head><script>ytcfg.set({"LOGGED_IN":true});</script></head><body><script>window.ytInitialData = ${JSON.stringify(
      {
        contents: {
          twoColumnBrowseResultsRenderer: {
            tabs: [
              {
                tabRenderer: {
                  selected: true,
                  endpoint: { browseEndpoint: { browseId: 'FEchannels' } },
                  content: {
                    sectionListRenderer: {
                      contents: [
                        {
                          itemSectionRenderer: {
                            contents: [
                              {
                                channelRenderer: {
                                  channelId: 'UC9292929292929292929292',
                                  title: { simpleText: 'Unsub Window Dot' },
                                  subscribed: false,
                                },
                              },
                            ],
                          },
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      }
    )};</script></body></html>`;
    let r11WinDotImported: unknown[] = [];
    await syncYouTubeSubscriptions(
      {
        mediaSession: { fetch: async () => new Response(ytWindowDotHtml, { status: 200 }) } as never,
        mediaView: { webContents: {} } as never,
        safeLoadMediaURL: async () => ({}) as never,
        withBackgroundMediaDocument: async (_url, fn) =>
          fn({
            getURL: () => 'https://www.youtube.com/feed/channels',
            executeJavaScript: async () => ({
              signedOut: false,
              entries: [{ channelId: 'UC9292929292929292929292', title: 'Unsub Window Dot' }],
            }),
          } as never),
      },
      {
        call: async (_m, p) => {
          r11WinDotImported = (p as { entries: unknown[] }).entries;
          return { platform: 'youtube', authenticated: true, imported: 0, updated: 0, skipped: 0, ambiguous: [], warnings: [] } as never;
        },
      }
    );
    expect(r11WinDotImported).toEqual([]);

    // 3. `secondaryContents` promotional `recognitionShelfRenderer` AND >500 sibling exclusion:
    const fiveHundredOneItems: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 500; i += 1) {
      const cid = `UC${String(i).padStart(22, '0')}`;
      fiveHundredOneItems.push({
        channelRenderer: { channelId: cid, title: { simpleText: `Ch ${i}` } },
      });
    }
    // Sibling 501 excludes `UC0000000000000000000000` via `recognitionShelfRenderer`!
    fiveHundredOneItems.push({
      recognitionShelfRenderer: {
        items: [{ channelRenderer: { channelId: `UC${'0'.repeat(22)}` } }],
      },
    });
    const yt501Res = extractYouTubeChannelsFromBrowseJson({
      contents: {
        twoColumnBrowseResultsRenderer: {
          secondaryContents: {
            recognitionShelfRenderer: {
              items: [{ channelRenderer: { channelId: `UC${'0'.repeat(21)}1` } }],
            },
          },
          tabs: [
            {
              tabRenderer: {
                selected: true,
                endpoint: { browseEndpoint: { browseId: 'FEchannels' } },
                content: {
                  sectionListRenderer: {
                    contents: [{ itemSectionRenderer: { contents: fiveHundredOneItems } }],
                  },
                },
              },
            },
          ],
        },
      },
    });
    expect(yt501Res.entries.some((e) => e.channelId === `UC${'0'.repeat(22)}`)).toBe(false);
    expect(yt501Res.entries.some((e) => e.channelId === `UC${'0'.repeat(21)}1`)).toBe(false);
    expect(yt501Res.excludedChannelIds).toContain(`UC${'0'.repeat(22)}`);
    expect(yt501Res.excludedChannelIds).toContain(`UC${'0'.repeat(21)}1`);

    // 4. Continuation exceeding exclusion budget clears previously admitted Page-1 channel (`mergedMap.clear()`)!
    const ytPage1WithContHtml = `<html><head><script>ytcfg.set({"LOGGED_IN":true});</script></head><body><script>var ytInitialData = ${JSON.stringify(
      {
        contents: {
          twoColumnBrowseResultsRenderer: {
            tabs: [
              {
                tabRenderer: {
                  selected: true,
                  endpoint: { browseEndpoint: { browseId: 'FEchannels' } },
                  content: {
                    sectionListRenderer: {
                      contents: [
                        {
                          itemSectionRenderer: {
                            contents: [
                              {
                                channelRenderer: {
                                  channelId: 'UC9494949494949494949494',
                                  title: { simpleText: 'Page 1 Admitted Then Contradicted' },
                                },
                              },
                              {
                                continuationItemRenderer: {
                                  continuationEndpoint: {
                                    continuationCommand: {
                                      token: 'CONT_EXHAUST_1',
                                      targetId: 'channels-sub-list',
                                    },
                                  },
                                },
                              },
                            ],
                          },
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      }
    )};</script></body></html>`;
    let deepContTree: Record<string, unknown> = {
      channelRenderer: {
        channelId: 'UC9494949494949494949494',
        subscribed: false,
      },
    };
    for (let d = 0; d < 52; d += 1) {
      deepContTree = { items: [deepContTree] };
    }
    let r11ExhaustedContImported: unknown[] = [];
    await syncYouTubeSubscriptions(
      {
        mediaSession: {
          fetch: async (reqUrl: string) => {
            if (reqUrl.includes('/feed/channels')) {
              return new Response(ytPage1WithContHtml, { status: 200 });
            }
            return new Response(
              JSON.stringify({
                onResponseReceivedActions: [
                  {
                    appendContinuationItemsAction: {
                      targetId: 'channels-sub-list',
                      continuationItems: [deepContTree],
                    },
                  },
                ],
              }),
              { status: 200 }
            );
          },
        } as never,
        mediaView: { webContents: {} } as never,
        safeLoadMediaURL: async () => ({}) as never,
      },
      {
        call: async (_m, p) => {
          r11ExhaustedContImported = (p as { entries: unknown[] }).entries;
          return { platform: 'youtube', authenticated: true, imported: 0, updated: 0, skipped: 0, ambiguous: [], warnings: [] } as never;
        },
      }
    );
    expect(r11ExhaustedContImported).toEqual([]);

    // (c) `P1-11` Round-11 Spotify `<main>` root & sibling `<section data-testid="shows-grid">` negative & positive controls:
    const spSiblingSectionsUnderNewReleases = await runSpotifyReader(`
      <main>
        <h2>New releases</h2>
        <section data-testid="shows-grid">
          <a href="/show/abc123456781">Show 1</a>
        </section>
        <section data-testid="shows-grid">
          <a href="/show/abc123456782">Show 2</a>
        </section>
      </main>
    `);
    expect(spSiblingSectionsUnderNewReleases.invalidDocument).toBe(true);
    expect(spSiblingSectionsUnderNewReleases.entries).toEqual([]);

    const spMainAriaLabelledByRecommended = await runSpotifyReader(`
      <span id="heading-main-rec">Recommended</span>
      <main aria-labelledby="heading-main-rec">
        <div data-testid="shows-grid">
          <a href="/show/abc123456781">Show 1</a>
        </div>
      </main>
    `);
    expect(spMainAriaLabelledByRecommended.invalidDocument).toBe(true);
    expect(spMainAriaLabelledByRecommended.entries).toEqual([]);

    const spMainAriaLabelRecommended = await runSpotifyReader(`
      <main aria-label="Recommended">
        <div data-testid="shows-grid">
          <a href="/show/abc123456781">Show 1</a>
        </div>
      </main>
    `);
    expect(spMainAriaLabelRecommended.invalidDocument).toBe(true);
    expect(spMainAriaLabelRecommended.entries).toEqual([]);

    const spMainPositiveSiblingSectionsControl = await runSpotifyReader(`
      <span id="heading-main-pos">Your Podcasts</span>
      <main aria-labelledby="heading-main-pos">
        <section data-testid="shows-grid">
          <a href="/show/abc123456781">Saved 1</a>
        </section>
        <section data-testid="shows-grid">
          <a href="/show/abc123456782">Saved 2</a>
        </section>
      </main>
    `);
    expect(spMainPositiveSiblingSectionsControl.invalidDocument).toBe(false);
    expect(spMainPositiveSiblingSectionsControl.entries.map((e) => e.title)).toEqual([
      'Saved 1',
      'Saved 2',
    ]);
  });

  it('Round 12 regressions: blocks seedVisualGateFixtures on non-disposable ledgers, preserves equal-instant User -> Assistant turn order on duplicate-item merge (P1-15-B), enforces YouTube pageHeader/DOM/null-init exclusions & warnings (P1-10), and normalizes Spotify hyphenated testids & independent section boundaries (P1-11)', async () => {
    const tmpRoot = makeTempDir('meridian-r12-regressions-');
    try {
      // 1. Visual-gate ledger isolation on real `LedgerWorkerClient`:
      //    (a) Rejects `seedVisualGateFixtures` on any non-disposable user ledger dir, preserving starred Discovery items + AI digests.
      //    (b) Allows `seedVisualGateFixtures` ONLY on `meridian-visual-gate-ledger-*` dirs carrying `.meridian-disposable-visual-gate`,
      //        and even there preserves starred/digested Discovery rows.
      const workerScriptUrl = url.pathToFileURL(
        path.resolve(
          path.dirname(url.fileURLToPath(import.meta.url)),
          '../dist-electron/core/ledger-worker.js'
        )
      );
      const ordinaryUserDir = path.join(tmpRoot, 'ordinary-user-ledger');
      fs.mkdirSync(ordinaryUserDir, { recursive: true });
      {
        const preDb = new MeridianDatabase(ordinaryUserDir);
        const src = preDb.upsertSource({
          kind: 'newsletter',
          platform: 'rss',
          canonicalHandle: 'rss:https://research.user.example/feed.xml',
          title: 'User Discovery Feed',
          feedUrl: 'https://research.user.example/feed.xml',
          siteUrl: 'https://research.user.example',
          enabled: true,
        });
        const ins = preDb.upsertItem({
          sourceId: src.record.id,
          platform: 'rss',
          canonicalExternalId: 'disc:starred-1',
          partition: 'discovery',
          title: 'Starred User Discovery Breakthrough',
          author: 'Prof. Lin',
          url: 'https://research.user.example/posts/starred-1',
          publishedAt: '2026-12-13T10:00:00.000Z',
          summaryText: 'User curated notes',
          contentMd: '# Breakthrough\nUser annotated content.',
          tags: ['systems'],
        });
        preDb.toggleItemStar(ins.id);
        preDb.saveItemDigest(
          ins.id,
          '## User Persisted Digest\nMust never be wiped by visual gate.',
          'dsh_live',
          'deepseek-v4'
        );
        preDb.close();
      }

      // Gate 1: disabled when `MERIDIAN_VISUAL_GATE_OUT_DIR` is unset
      const gate1Worker = new LedgerWorkerClient(workerScriptUrl, ordinaryUserDir);
      try {
        await expect(gate1Worker.call('seedVisualGateFixtures', {})).rejects.toThrow(
          /seedVisualGateFixtures is disabled outside MERIDIAN_VISUAL_GATE_OUT_DIR/
        );
      } finally {
        await gate1Worker.shutdown();
      }

      // Gate 2: EVEN WHEN `MERIDIAN_VISUAL_GATE_OUT_DIR` IS SET, worker pre-open isolation MUST refuse non-disposable ledgers
      // AND refuse missing `durableUserDataDir` BEFORE opening or creating any SQLite database file!
      const prevVgOut = process.env.MERIDIAN_VISUAL_GATE_OUT_DIR;
      process.env.MERIDIAN_VISUAL_GATE_OUT_DIR = path.join(tmpRoot, 'vg-out');
      const fakeDurableUserDataRoot = path.join(tmpRoot, 'fake-durable-userdata');
      try {
        // (2a) Missing `durableUserDataDir` on an initially absent directory MUST fail before creating `meridian.sqlite`!
        const absentOrdinaryDir = path.join(tmpRoot, 'absent-ordinary-ledger');
        const missingMetaWorker = new LedgerWorkerClient(workerScriptUrl, absentOrdinaryDir);
        try {
          await expect(missingMetaWorker.call('getSettings', {})).rejects.toThrow(
            /without durableUserDataDir isolation metadata|exited/
          );
        } finally {
          await missingMetaWorker.shutdown();
        }
        expect(fs.existsSync(path.join(absentOrdinaryDir, 'meridian.sqlite'))).toBe(false);

        // (2b) Supplied `durableUserDataDir` with non-disposable `ordinaryUserDir` MUST fail pre-open without modifying user rows!
        const ordinaryWorker = new LedgerWorkerClient(
          workerScriptUrl,
          ordinaryUserDir,
          'meridian.sqlite',
          { durableUserDataDir: fakeDurableUserDataRoot }
        );
        try {
          await expect(ordinaryWorker.call('seedVisualGateFixtures', {})).rejects.toThrow(
            /Refusing to open ledger database in visual-gate mode|not an isolated disposable visual-gate directory|exited/
          );
        } finally {
          await ordinaryWorker.shutdown();
        }
        {
          const checkDb = new MeridianDatabase(ordinaryUserDir);
          const discItems = checkDb.listItems({ partition: 'discovery', limit: 20 });
          expect(discItems).toHaveLength(1);
          expect(discItems[0]?.title).toBe('Starred User Discovery Breakthrough');
          expect(discItems[0]?.isStarred).toBe(true);
          expect(discItems[0]?.aiDigestMd).toContain('Must never be wiped by visual gate.');
          checkDb.close();
        }

        const disposableVisualDir = fs.mkdtempSync(
          path.join(tmpRoot, 'meridian-visual-gate-ledger-')
        );
        fs.writeFileSync(
          path.join(disposableVisualDir, '.meridian-disposable-visual-gate'),
          'disposable-visual-gate\n',
          { mode: 0o600 }
        );
        {
          const preDispDb = new MeridianDatabase(disposableVisualDir);
          const starredDisp = preDispDb.upsertItem({
            sourceId: null,
            platform: 'rss',
            canonicalExternalId: 'disc:starred-inside-disp',
            partition: 'discovery',
            title: 'Starred Inside Disposable',
            url: 'https://disp.example/starred',
            publishedAt: '2026-12-13T11:00:00.000Z',
          });
          preDispDb.toggleItemStar(starredDisp.id);
          preDispDb.close();
        }
        const disposableWorker = new LedgerWorkerClient(
          workerScriptUrl,
          disposableVisualDir,
          'meridian.sqlite',
          { durableUserDataDir: fakeDurableUserDataRoot }
        );
        try {
          const seeded = await disposableWorker.call<{ ok: boolean }>(
            'seedVisualGateFixtures',
            {}
          );
          expect(seeded.ok).toBe(true);
          const afterSeedDisc = await disposableWorker.call<Array<{ title: string }>>('listItems', {
            partition: 'discovery',
            limit: 50,
          });
          expect(afterSeedDisc.some((it) => it.title === 'Starred Inside Disposable')).toBe(true);
          expect(afterSeedDisc.length).toBe(22);
        } finally {
          await disposableWorker.shutdown();
        }
      } finally {
        if (prevVgOut === undefined) {
          delete process.env.MERIDIAN_VISUAL_GATE_OUT_DIR;
        } else {
          process.env.MERIDIAN_VISUAL_GATE_OUT_DIR = prevVgOut;
        }
      }

      // 2. `P1-15-B`: Equivalent-instant timestamps with different timezone offsets (`+08:00` vs `Z`)
      //    derived dynamically relative to current clock so 30-day rolling retention never expires the fixture (`P2`).
      const dynRefDate = new Date(Date.now() - 86_400_000);
      dynRefDate.setUTCHours(7, 54, 12, 111);
      const dynUtcZIso = dynRefDate.toISOString();
      const dynPlusEightIso = dynUtcZIso.replace('T07:54:12.111Z', 'T15:54:12.111+08:00');
      expect(Date.parse(dynPlusEightIso)).toBe(Date.parse(dynUtcZIso));

      const p15bDir = path.join(tmpRoot, 'p15b-equal-instant-dir');
      {
        const initDb = new MeridianDatabase(p15bDir);
        initDb.close();

        const p15bHandle = 'rss:https://p15b.example/rss.xml';
        const rawSql = new DatabaseSync(path.join(p15bDir, 'meridian.sqlite'));
        rawSql
          .prepare(
            `INSERT INTO sources(id, kind, platform, canonical_handle, title, feed_url, site_url)
             VALUES ('src_p15b', 'podcast', 'podcast', ?, 'P15B Podcast', 'https://p15b.example/rss.xml', 'https://p15b.example')`
          )
          .run(p15bHandle);
        rawSql
          .prepare(
            `INSERT INTO items(id, source_id, platform, canonical_external_id, partition, title, url, published_at)
             VALUES
               ('can_p15b', 'src_p15b', 'podcast', ?, 'podcast', 'Canon Episode', 'https://p15b.example/ep1', ?),
               ('unsc_p15b', 'src_p15b', 'podcast', 'pod:p15bep1', 'podcast', 'Unscoped Episode', 'https://p15b.example/ep1', ?)`
          )
          .run(`pod:${p15bHandle}::p15bep1`, dynUtcZIso, dynUtcZIso);

        // Both intra-thread `[User (+08:00), Assistant (Z)]` AND cross-duplicate-row merge (`User (+08:00)` on unscoped + `Assistant (Z)` on canonical)
        const olderThread = JSON.stringify([
          {
            id: 'msg_u1',
            role: 'user',
            content: 'Explain theorem 1',
            provenance: 'none',
            createdAt: dynPlusEightIso,
          },
          {
            id: 'msg_a1',
            role: 'assistant',
            content: 'Theorem 1 establishes monotonicity.',
            provenance: 'dsh_live',
            createdAt: dynUtcZIso,
          },
        ]);
        const newerThread = JSON.stringify([
          {
            id: 'msg_u2',
            role: 'user',
            content: 'And lemma 2?',
            provenance: 'none',
            createdAt: dynPlusEightIso,
          },
          {
            id: 'msg_a2',
            role: 'assistant',
            content: 'Lemma 2 bounds convergence.',
            provenance: 'dsh_live',
            createdAt: dynUtcZIso,
          },
        ]);
        rawSql
          .prepare(
            `INSERT INTO copilot_threads (id, context_kind, context_id, model_id, messages_json, updated_at)
             VALUES
               ('thd_unsc_p15b', 'item', 'unsc_p15b', 'deepseek-flash', ?, ?),
               ('thd_can_p15b', 'item', 'can_p15b', 'deepseek-flash', ?, ?)`
          )
          .run(olderThread, dynUtcZIso, newerThread, dynUtcZIso);
        rawSql.exec('DELETE FROM schema_migrations WHERE version >= 14;');
        rawSql.close();

        const migratedDb = new MeridianDatabase(p15bDir);
        const mergedTurns = migratedDb.getCopilotMessages('item', 'can_p15b');
        expect(mergedTurns.map((m) => m.role)).toEqual([
          'user',
          'assistant',
          'user',
          'assistant',
        ]);
        expect(mergedTurns.map((m) => m.content)).toEqual([
          'Explain theorem 1',
          'Theorem 1 establishes monotonicity.',
          'And lemma 2?',
          'Lemma 2 bounds convergence.',
        ]);
        migratedDb.close();

        const reopenedDb = new MeridianDatabase(p15bDir);
        const reopenedTurns = reopenedDb.getCopilotMessages('item', 'can_p15b');
        expect(reopenedTurns.map((m) => m.role)).toEqual([
          'user',
          'assistant',
          'user',
          'assistant',
        ]);
        reopenedDb.close();
      }

      // 3. `P1-10` Round-12 YouTube A, B, C:
      const runYouTubeDomReader = async (bodyHtml: string) => {
        const fullHtml = `<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>${bodyHtml}</body></html>`;
        const dom = parseHTML(fullHtml);
        const fn = staticDomReader(
          'location',
          'document',
          'window',
          `return (${STATIC_YOUTUBE_CHANNELS_DOM_READER_JS.trim().replace(/;$/, '')});`
        );
        return (await fn(
          { origin: 'https://www.youtube.com', pathname: '/feed/channels' },
          dom.document,
          { ytcfg: { get: (k: string) => (k === 'LOGGED_IN' ? true : undefined) } }
        )) as {
          signedOut: boolean;
          invalidDocument?: boolean;
          entries: Array<{ channelId: string; title: string }>;
        };
      };

      // B: DOM reader rejects `ytd-recognition-shelf-renderer`, `ytd-statement-banner-renderer`, and `#secondary`
      const ytDomPromoOnly = await runYouTubeDomReader(`
        <ytd-browse page-subtype="channels">
          <ytd-section-list-renderer>
            <ytd-recognition-shelf-renderer>
              <ytd-channel-renderer>
                <a href="/channel/UC9696969696969696969691"><span id="text">Recognition Promo</span></a>
              </ytd-channel-renderer>
            </ytd-recognition-shelf-renderer>
            <ytd-statement-banner-renderer>
              <ytd-channel-renderer>
                <a href="/channel/UC9696969696969696969692"><span id="text">Banner Promo</span></a>
              </ytd-channel-renderer>
            </ytd-statement-banner-renderer>
          </ytd-section-list-renderer>
          <div id="secondary">
            <ytd-channel-renderer>
              <a href="/channel/UC9696969696969696969693"><span id="text">Secondary Sidebar Promo</span></a>
            </ytd-channel-renderer>
          </div>
        </ytd-browse>
      `);
      expect(ytDomPromoOnly.entries).toEqual([]);

      const ytDomMixed = await runYouTubeDomReader(`
        <ytd-browse page-subtype="channels">
          <ytd-section-list-renderer>
            <ytd-item-section-renderer>
              <ytd-shelf-renderer>
                <h2 id="title">All subscriptions</h2>
                <ytd-expanded-shelf-contents-renderer>
                  <ytd-channel-renderer>
                    <a href="/channel/UC9696969696969696969699"><span id="text">Real Subscribed Channel</span></a>
                  </ytd-channel-renderer>
                </ytd-expanded-shelf-contents-renderer>
              </ytd-shelf-renderer>
            </ytd-item-section-renderer>
            <ytd-recognition-shelf-renderer>
              <ytd-channel-renderer>
                <a href="/channel/UC9696969696969696969691"><span id="text">Recognition Promo</span></a>
              </ytd-channel-renderer>
            </ytd-recognition-shelf-renderer>
          </ytd-section-list-renderer>
        </ytd-browse>
      `);
      expect(ytDomMixed.entries).toEqual([
        { channelId: 'UC9696969696969696969699', title: 'Real Subscribed Channel' },
      ]);

      // A.1 & A.2: `header.pageHeaderRenderer` preserves JSON exclusions AND prevents DOM fallback + emits warning!
      for (const pageHeaderFixture of [
        {
          label: 'unsubscribed-with-page-header',
          cid: 'UC9595959595959595959591',
          payload: {
            header: { pageHeaderRenderer: { pageTitle: 'Channel Header' } },
            contents: {
              twoColumnBrowseResultsRenderer: {
                tabs: [
                  {
                    tabRenderer: {
                      selected: true,
                      endpoint: { browseEndpoint: { browseId: 'FEchannels' } },
                      content: {
                        sectionListRenderer: {
                          contents: [
                            {
                              channelRenderer: {
                                channelId: 'UC9595959595959595959591',
                                title: { simpleText: 'Unsub With PageHeader' },
                                subscribed: false,
                              },
                            },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
        {
          label: 'promo-with-page-header',
          cid: 'UC9595959595959595959592',
          payload: {
            header: { pageHeaderRenderer: { pageTitle: 'Channel Header' } },
            contents: {
              twoColumnBrowseResultsRenderer: {
                tabs: [
                  {
                    tabRenderer: {
                      selected: true,
                      endpoint: { browseEndpoint: { browseId: 'FEchannels' } },
                      content: {
                        sectionListRenderer: {
                          contents: [
                            {
                              recognitionShelfRenderer: {
                                items: [
                                  {
                                    channelRenderer: {
                                      channelId: 'UC9595959595959595959592',
                                      title: { simpleText: 'Promo With PageHeader' },
                                    },
                                  },
                                ],
                              },
                            },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      ]) {
        const htmlWithPageHeader = `<html><head><script>ytcfg.set({"LOGGED_IN":true});</script></head><body><script>var ytInitialData = ${JSON.stringify(
          pageHeaderFixture.payload
        )};</script></body></html>`;
        const parsedPh = extractYouTubeChannelsFromHtml(htmlWithPageHeader);
        expect(parsedPh.entries, pageHeaderFixture.label).toEqual([]);
        expect(parsedPh.excludedChannelIds, pageHeaderFixture.label).toContain(
          pageHeaderFixture.cid
        );

        let importedPh: unknown[] = [];
        const phReport = await syncYouTubeSubscriptions(
          {
            mediaSession: {
              fetch: async () => new Response(htmlWithPageHeader, { status: 200 }),
            } as never,
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://www.youtube.com/feed/channels',
                executeJavaScript: async () => ({
                  signedOut: false,
                  entries: [{ channelId: pageHeaderFixture.cid, title: 'Leaked From DOM' }],
                }),
              } as never),
          },
          {
            call: async (_m, p) => {
              importedPh = (p as { entries: unknown[] }).entries;
              return {
                platform: 'youtube',
                authenticated: true,
                imported: 0,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(importedPh, pageHeaderFixture.label).toEqual([]);
        expect(phReport.warnings.length, pageHeaderFixture.label).toBeGreaterThan(0);
      }

      // A.3: Continuation carrying `header.pageHeaderRenderer` contradicting a previously accepted channel -> 0 imports!
      const ytAcceptedPage1Html = `<html><head><script>ytcfg.set({"LOGGED_IN":true,"INNERTUBE_API_KEY":"AIzaSyTestKey123456789012345","INNERTUBE_CLIENT_VERSION":"2.20261213.00.00"});</script></head><body><script>var ytInitialData = ${JSON.stringify(
        {
          contents: {
            twoColumnBrowseResultsRenderer: {
              tabs: [
                {
                  tabRenderer: {
                    selected: true,
                    endpoint: { browseEndpoint: { browseId: 'FEchannels' } },
                    content: {
                      sectionListRenderer: {
                        targetId: 'channels-list',
                        contents: [
                          {
                            itemSectionRenderer: {
                              contents: [
                                {
                                  channelRenderer: {
                                    channelId: 'UC9595959595959595959593',
                                    title: { simpleText: 'Initially Accepted' },
                                  },
                                },
                              ],
                            },
                          },
                          {
                            continuationItemRenderer: {
                              continuationEndpoint: {
                                continuationCommand: {
                                  token: 'CONT_PH_CONTRADICT',
                                  targetId: 'channels-list',
                                },
                              },
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        }
      )};</script></body></html>`;

      let importedContContradict: unknown[] = [];
      await syncYouTubeSubscriptions(
        {
          mediaSession: {
            fetch: async (reqUrl: string) => {
              if (reqUrl.includes('/feed/channels')) {
                return new Response(ytAcceptedPage1Html, { status: 200 });
              }
              return new Response(
                JSON.stringify({
                  header: { pageHeaderRenderer: {} },
                  onResponseReceivedActions: [
                    {
                      appendContinuationItemsAction: {
                        targetId: 'channels-list',
                        continuationItems: [
                          {
                            channelRenderer: {
                              channelId: 'UC9595959595959595959593',
                              subscribed: false,
                            },
                          },
                        ],
                      },
                    },
                  ],
                }),
                { status: 200 }
              );
            },
          } as never,
          mediaView: { webContents: {} } as never,
          safeLoadMediaURL: async () => ({}) as never,
        },
        {
          call: async (_m, p) => {
            importedContContradict = (p as { entries: unknown[] }).entries;
            return {
              platform: 'youtube',
              authenticated: true,
              imported: 0,
              updated: 0,
              skipped: 0,
              ambiguous: [],
              warnings: [],
            } as never;
          },
        }
      );
      expect(importedContContradict).toEqual([]);

      // A.4: Continuation carrying `header.pageHeaderRenderer` exceeding 50,000 nodes -> fails closed (`0` imports + warning)!
      const bigPadNodes = Array.from({ length: 50_050 }, (_, idx) => ({ idx }));
      let importedContBigPh: unknown[] = [];
      const bigPhReport = await syncYouTubeSubscriptions(
        {
          mediaSession: {
            fetch: async (reqUrl: string) => {
              if (reqUrl.includes('/feed/channels')) {
                return new Response(ytAcceptedPage1Html, { status: 200 });
              }
              return new Response(
                JSON.stringify({
                  header: { pageHeaderRenderer: {} },
                  padding: bigPadNodes,
                }),
                { status: 200 }
              );
            },
          } as never,
          mediaView: { webContents: {} } as never,
          safeLoadMediaURL: async () => ({}) as never,
        },
        {
          call: async (_m, p) => {
            importedContBigPh = (p as { entries: unknown[] }).entries;
            return {
              platform: 'youtube',
              authenticated: true,
              imported: 0,
              updated: 0,
              skipped: 0,
              ambiguous: [],
              warnings: [],
            } as never;
          },
        }
      );
      expect(importedContBigPh).toEqual([]);
      expect(bigPhReport.warnings.some((w) => w.includes('Takeout'))).toBe(true);

      // C: `var ytInitialData = null` through `syncYouTubeSubscriptions` + real `LedgerWorkerClient` returns actionable warning!
      const ytNullLedgerDir = path.join(tmpRoot, 'yt-null-ledger');
      const ytNullWorker = new LedgerWorkerClient(workerScriptUrl, ytNullLedgerDir);
      try {
        const nullInitReport = await syncYouTubeSubscriptions(
          {
            mediaSession: {
              fetch: async () =>
                new Response(
                  '<html><head><script>ytcfg.set({"LOGGED_IN":true});</script></head><body><script>var ytInitialData = null;</script></body></html>',
                  { status: 200 }
                ),
            } as never,
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
          },
          ytNullWorker
        );
        expect(nullInitReport.authenticated).toBe(true);
        expect(nullInitReport.imported).toBe(0);
        expect(nullInitReport.warnings.length).toBeGreaterThan(0);
        expect(nullInitReport.warnings[0]).toContain('Takeout');
      } finally {
        await ytNullWorker.shutdown();
      }

      // 4. `P1-11` Round-12 Spotify A & B:
      const runSpotifyDomReaderR12 = async (bodyHtml: string) => {
        const dom = parseHTML(`<!doctype html><html><body>${bodyHtml}</body></html>`);
        const fn = staticDomReader(
          'location',
          'document',
          `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
        );
        return (await fn(
          { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
          dom.document
        )) as {
          signedOut: boolean;
          invalidDocument: boolean;
          entries: Array<{ showId: string; title: string; publisher: string }>;
        };
      };

      // A: Hyphenated (`data-testid="new-releases"`) and camelCase (`data-testid="newReleases"`) recommendation identifiers
      const spHyphenatedNewReleases = await runSpotifyDomReaderR12(`
        <main>
          <h2>Your shows</h2>
          <section data-testid="shows-grid">
            <a href="/show/abc123456781">Saved</a>
          </section>
          <section data-testid="new-releases">
            <section data-testid="shows-grid">
              <a href="/show/abc123456782">Promotional Hyphen</a>
            </section>
          </section>
          <section data-testid="newReleases">
            <section data-testid="shows-grid">
              <a href="/show/abc123456783">Promotional Camel</a>
            </section>
          </section>
        </main>
      `);
      expect(spHyphenatedNewReleases.invalidDocument).toBe(false);
      expect(spHyphenatedNewReleases.entries.map((e) => e.title)).toEqual(['Saved']);

      // B: Shared negative heading before Promotional grid MUST NOT override an independently labelled/headed saved-shows section!
      const spIndependentSectionBoth = await runSpotifyDomReaderR12(`
        <main>
          <h2>New releases</h2>
          <section data-testid="shows-grid">
            <a href="/show/abc123456781">Promotional</a>
          </section>
          <section aria-label="Your podcasts">
            <h2>Your podcasts</h2>
            <section data-testid="shows-grid">
              <a href="/show/abc123456782">Saved</a>
            </section>
          </section>
        </main>
      `);
      expect(spIndependentSectionBoth.invalidDocument).toBe(false);
      expect(spIndependentSectionBoth.entries.map((e) => e.title)).toEqual(['Saved']);

      const spIndependentSectionAriaOnly = await runSpotifyDomReaderR12(`
        <main>
          <h2>New releases</h2>
          <section data-testid="shows-grid">
            <a href="/show/abc123456781">Promotional</a>
          </section>
          <section aria-label="Your podcasts">
            <section data-testid="shows-grid">
              <a href="/show/abc123456782">Saved Aria Only</a>
            </section>
          </section>
        </main>
      `);
      expect(spIndependentSectionAriaOnly.invalidDocument).toBe(false);
      expect(spIndependentSectionAriaOnly.entries.map((e) => e.title)).toEqual([
        'Saved Aria Only',
      ]);

      const spIndependentSectionHeadingOnly = await runSpotifyDomReaderR12(`
        <main>
          <h2>New releases</h2>
          <section data-testid="shows-grid">
            <a href="/show/abc123456781">Promotional</a>
          </section>
          <section>
            <h2>Your podcasts</h2>
            <section data-testid="shows-grid">
              <a href="/show/abc123456782">Saved Heading Only</a>
            </section>
          </section>
        </main>
      `);
      expect(spIndependentSectionHeadingOnly.invalidDocument).toBe(false);
      expect(spIndependentSectionHeadingOnly.entries.map((e) => e.title)).toEqual([
        'Saved Heading Only',
      ]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('Round 13 regressions: preserves protected Discovery rows on fixture collisions, enforces YouTube DOM landmarks/headings/aria-labelledby & continuation invalidSurface warnings (P1-10-B/C), normalizes Spotify positive/negative identifiers & multi-grid section boundaries (P1-11-A/B), and recovers historical Round-11 v14 equal-instant inverted databases via v16 (P1-15-B)', async () => {
    const tmpRoot = makeTempDir('meridian-r13-regressions-');
    try {
      const workerScriptUrl = url.pathToFileURL(
        path.resolve(
          path.dirname(url.fileURLToPath(import.meta.url)),
          '../dist-electron/core/ledger-worker.js'
        )
      );

      // 1. Protected Discovery & Item records MUST NOT be moved or retitled by `seedVisualGateFixtures`
      const dispProtectedDir = fs.mkdtempSync(
        path.join(tmpRoot, 'meridian-visual-gate-ledger-')
      );
      fs.writeFileSync(
        path.join(dispProtectedDir, '.meridian-disposable-visual-gate'),
        'disposable-visual-gate\n',
        { mode: 0o600 }
      );
      {
        const preDb = new MeridianDatabase(dispProtectedDir);
        const p1 = preDb.upsertItem({
          sourceId: null,
          platform: 'arxiv',
          canonicalExternalId: 'arxiv:2612.04096',
          partition: 'discovery',
          title: 'Original Protected 04096 Discovery Title',
          url: 'https://arxiv.org/abs/2612.04096',
          publishedAt: new Date().toISOString(),
        });
        preDb.toggleItemStar(p1.id);

        const p2 = preDb.upsertItem({
          sourceId: null,
          platform: 'arxiv',
          canonicalExternalId: 'arxiv:2612.08192',
          partition: 'discovery',
          title: 'Original Protected 08192 Digested Title',
          url: 'https://arxiv.org/abs/2612.08192',
          publishedAt: new Date().toISOString(),
        });
        preDb.saveItemDigest(p2.id, 'User digest on 08192', 'dsh_live', 'deepseek-v4');

        const p3 = preDb.upsertItem({
          sourceId: null,
          platform: 'arxiv',
          canonicalExternalId: 'vg-fixture:arxiv:2612.04096',
          partition: 'discovery',
          title: 'Original Protected Colliding VG Identity',
          url: 'https://arxiv.org/abs/vg-fixture-2612.04096',
          publishedAt: new Date().toISOString(),
        });
        preDb.toggleItemStar(p3.id);
        preDb.close();
      }

      const prevVgEnv = process.env.MERIDIAN_VISUAL_GATE_OUT_DIR;
      try {
        process.env.MERIDIAN_VISUAL_GATE_OUT_DIR = '   ';
        const wsWorker = new LedgerWorkerClient(workerScriptUrl, dispProtectedDir);
        try {
          await expect(wsWorker.call('seedVisualGateFixtures', {})).rejects.toThrow(
            /disabled outside MERIDIAN_VISUAL_GATE_OUT_DIR/
          );
        } finally {
          await wsWorker.shutdown();
        }

        process.env.MERIDIAN_VISUAL_GATE_OUT_DIR = path.join(tmpRoot, 'vg-out-r13');
        const dispWorker = new LedgerWorkerClient(
          workerScriptUrl,
          dispProtectedDir,
          'meridian.sqlite',
          { durableUserDataDir: path.join(tmpRoot, 'durable-userdata-r13') }
        );
        try {
          const seeded = await dispWorker.call<{ ok: boolean }>('seedVisualGateFixtures', {});
          expect(seeded.ok).toBe(true);
        } finally {
          await dispWorker.shutdown();
        }
      } finally {
        if (prevVgEnv === undefined) {
          delete process.env.MERIDIAN_VISUAL_GATE_OUT_DIR;
        } else {
          process.env.MERIDIAN_VISUAL_GATE_OUT_DIR = prevVgEnv;
        }
      }

      {
        const afterDb = new MeridianDatabase(dispProtectedDir);
        const discRows = afterDb.listItems({ partition: 'discovery', limit: 50 });
        const check04096 = discRows.find((r) => r.canonicalExternalId === 'arxiv:2612.04096');
        expect(check04096?.partition).toBe('discovery');
        expect(check04096?.title).toBe('Original Protected 04096 Discovery Title');
        expect(check04096?.isStarred).toBe(true);

        const check08192 = discRows.find((r) => r.canonicalExternalId === 'arxiv:2612.08192');
        expect(check08192?.partition).toBe('discovery');
        expect(check08192?.title).toBe('Original Protected 08192 Digested Title');
        expect(check08192?.aiDigestMd).toBe('User digest on 08192');

        const checkColliding = discRows.find(
          (r) => r.canonicalExternalId === 'vg-fixture:arxiv:2612.04096'
        );
        expect(checkColliding?.partition).toBe('discovery');
        expect(checkColliding?.title).toBe('Original Protected Colliding VG Identity');
        afterDb.close();
      }

      // 2. `P1-10-B`: YouTube DOM reader rejects headings on `ytd-section-list-renderer` & `ytd-vertical-list-renderer`,
      //    `<aside>`, `aria-labelledby="rec"`, AND preserves unsubscribe evidence across repeated observations!
      const runYtDomR13 = async (bodyHtml: string) => {
        const fullHtml = `<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>${bodyHtml}</body></html>`;
        const dom = parseHTML(fullHtml);
        const fn = staticDomReader(
          'location',
          'document',
          'window',
          `return (${STATIC_YOUTUBE_CHANNELS_DOM_READER_JS.trim().replace(/;$/, '')});`
        );
        return (await fn(
          { origin: 'https://www.youtube.com', pathname: '/feed/channels' },
          dom.document,
          { ytcfg: { get: (k: string) => (k === 'LOGGED_IN' ? true : undefined) } }
        )) as {
          signedOut: boolean;
          invalidDocument?: boolean;
          entries: Array<{ channelId: string; title: string }>;
        };
      };

      const ytDomSectionListRec = await runYtDomR13(`
        <ytd-browse page-subtype="channels">
          <ytd-section-list-renderer>
            <h2 id="title">Recommended</h2>
            <ytd-item-section-renderer>
              <ytd-channel-renderer>
                <a href="/channel/UC9797979797979797979791"><span id="text">SectionList Promo</span></a>
              </ytd-channel-renderer>
            </ytd-item-section-renderer>
          </ytd-section-list-renderer>
        </ytd-browse>
      `);
      expect(ytDomSectionListRec.entries).toEqual([]);

      const ytDomVerticalListRec = await runYtDomR13(`
        <ytd-browse page-subtype="channels">
          <ytd-section-list-renderer>
            <ytd-vertical-list-renderer>
              <h3>Recommended</h3>
              <ytd-channel-renderer>
                <a href="/channel/UC9797979797979797979792"><span id="text">VerticalList Promo</span></a>
              </ytd-channel-renderer>
            </ytd-vertical-list-renderer>
          </ytd-section-list-renderer>
        </ytd-browse>
      `);
      expect(ytDomVerticalListRec.entries).toEqual([]);

      const ytDomAsideAndAriaRef = await runYtDomR13(`
        <span id="rec-lbl">Recommended</span>
        <ytd-browse page-subtype="channels">
          <aside>
            <ytd-channel-renderer>
              <a href="/channel/UC9797979797979797979793"><span id="text">Aside Promo</span></a>
            </ytd-channel-renderer>
          </aside>
          <ytd-section-list-renderer>
            <section aria-labelledby="rec-lbl">
              <ytd-channel-renderer>
                <a href="/channel/UC9797979797979797979794"><span id="text">AriaRef Promo</span></a>
              </ytd-channel-renderer>
            </section>
            <ytd-item-section-renderer>
              <ytd-channel-renderer>
                <a href="/channel/UC9797979797979797979795"><span id="text">Repeated Contradicted</span></a>
              </ytd-channel-renderer>
              <ytd-channel-renderer subscribed="false">
                <a href="/channel/UC9797979797979797979795"><span id="text">Repeated Contradicted</span></a>
              </ytd-channel-renderer>
              <ytd-channel-renderer>
                <a href="/channel/UC9797979797979797979799"><span id="text">Valid Subscribed</span></a>
              </ytd-channel-renderer>
            </ytd-item-section-renderer>
          </ytd-section-list-renderer>
        </ytd-browse>
      `);
      expect(ytDomAsideAndAriaRef.entries).toEqual([
        { channelId: 'UC9797979797979797979799', title: 'Valid Subscribed' },
      ]);

      // 3. `P1-10-C`: Continuation `invalidSurface` fails closed AND emits actionable recovery warnings
      const ytValidPage1Html = `<html><head><script>ytcfg.set({"LOGGED_IN":true,"INNERTUBE_API_KEY":"AIzaSyTestKey123456789012345","INNERTUBE_CLIENT_VERSION":"2.20261213.00.00"});</script></head><body><script>var ytInitialData = ${JSON.stringify(
        {
          contents: {
            twoColumnBrowseResultsRenderer: {
              tabs: [
                {
                  tabRenderer: {
                    selected: true,
                    endpoint: { browseEndpoint: { browseId: 'FEchannels' } },
                    content: {
                      sectionListRenderer: {
                        targetId: 'channels-list',
                        contents: [
                          {
                            itemSectionRenderer: {
                              contents: [
                                {
                                  channelRenderer: {
                                    channelId: 'UC9898989898989898989891',
                                    title: { simpleText: 'Page 1 Accepted' },
                                  },
                                },
                              ],
                            },
                          },
                          {
                            continuationItemRenderer: {
                              continuationEndpoint: {
                                continuationCommand: {
                                  token: 'CONT_R13_PH',
                                  targetId: 'channels-list',
                                },
                              },
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        }
      )};</script></body></html>`;

      for (const contCase of [
        {
          label: 'contradicting-profile-continuation',
          body: {
            header: { pageHeaderRenderer: {} },
            onResponseReceivedActions: [
              {
                appendContinuationItemsAction: {
                  targetId: 'channels-list',
                  continuationItems: [
                    {
                      channelRenderer: {
                        channelId: 'UC9898989898989898989891',
                        subscribed: false,
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
        {
          label: 'profile-only-continuation',
          body: {
            header: { pageHeaderRenderer: {} },
          },
        },
      ]) {
        let importedContEntries: unknown[] = [];
        const contReport = await syncYouTubeSubscriptions(
          {
            mediaSession: {
              fetch: async (reqUrl: string) =>
                reqUrl.includes('/feed/channels')
                  ? new Response(ytValidPage1Html, { status: 200 })
                  : new Response(JSON.stringify(contCase.body), { status: 200 }),
            } as never,
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
          },
          {
            call: async (_m, p) => {
              importedContEntries = (p as { entries: unknown[] }).entries;
              return {
                platform: 'youtube',
                authenticated: true,
                imported: 0,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(importedContEntries, contCase.label).toEqual([]);
        expect(contReport.warnings.length, contCase.label).toBeGreaterThan(0);
        expect(contReport.warnings[0], contCase.label).toContain('Takeout');
      }

      // 4. `P1-11-A` & `P1-11-B`: Spotify identifier normalization & multi-grid independent section ownership
      const runSpDomR13 = async (bodyHtml: string) => {
        const dom = parseHTML(`<!doctype html><html><body>${bodyHtml}</body></html>`);
        const fn = staticDomReader(
          'location',
          'document',
          `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
        );
        return (await fn(
          { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
          dom.document
        )) as {
          signedOut: boolean;
          invalidDocument: boolean;
          entries: Array<{ showId: string; title: string; publisher: string }>;
        };
      };

      const spNormMatrix = await runSpDomR13(`
        <main>
          <section data-testid="shows_grid">
            <article>
              <h3>Fresh Finds Podcast</h3>
              <a href="/show/abc123456781">Fresh Finds Podcast</a>
            </article>
            <article data-testid="new-releases">
              <a href="/show/abc123456782">Card Level Promo</a>
            </article>
          </section>
          <section data-testid="showsGrid">
            <a href="/show/abc123456783">Camel Grid Saved</a>
          </section>
          <section data-testid="now-playing">
            <div data-testid="shows-grid"><a href="/show/abc123456784">NP Kebab</a></div>
          </section>
          <section data-testid="now_playing">
            <div data-testid="shows-grid"><a href="/show/abc123456785">NP Snake</a></div>
          </section>
          <section data-testid="nowPlaying">
            <div data-testid="shows-grid"><a href="/show/abc123456786">NP Camel</a></div>
          </section>
        </main>
      `);
      expect(spNormMatrix.invalidDocument).toBe(false);
      expect(spNormMatrix.entries.map((e) => e.title)).toEqual([
        'Fresh Finds Podcast',
        'Camel Grid Saved',
      ]);

      const spMultiGridAria = await runSpDomR13(`
        <main>
          <h2>New releases</h2>
          <div role="grid"><a href="/show/abc123456780">Promo</a></div>
          <section aria-label="Your podcasts">
            <div role="grid"><a href="/show/abc123456781">Saved Aria 1</a></div>
            <div role="grid"><a href="/show/abc123456782">Saved Aria 2</a></div>
          </section>
        </main>
      `);
      expect(spMultiGridAria.invalidDocument).toBe(false);
      expect(spMultiGridAria.entries.map((e) => e.title)).toEqual([
        'Saved Aria 1',
        'Saved Aria 2',
      ]);

      const spMultiGridHeaded = await runSpDomR13(`
        <main>
          <h2>New releases</h2>
          <div role="grid"><a href="/show/abc123456780">Promo</a></div>
          <section>
            <h2>Your podcasts</h2>
            <div role="grid"><a href="/show/abc123456781">Saved Headed 1</a></div>
            <div role="grid"><a href="/show/abc123456782">Saved Headed 2</a></div>
          </section>
        </main>
      `);
      expect(spMultiGridHeaded.invalidDocument).toBe(false);
      expect(spMultiGridHeaded.entries.map((e) => e.title)).toEqual([
        'Saved Headed 1',
        'Saved Headed 2',
      ]);

      const spClosedEmptySection = await runSpDomR13(`
        <main>
          <h1>Podcasts</h1>
          <section></section>
          <div role="grid">
            <a href="/show/abc123456789">Unidentified After Empty Section</a>
          </div>
        </main>
      `);
      expect(spClosedEmptySection.invalidDocument).toBe(true);
      expect(spClosedEmptySection.entries).toEqual([]);

      // 5. `P1-15-B`: Genuine historical Round-11 `v14`-merged database upgraded through `v16`
      const histRefDate = new Date(Date.now() - 2 * 86_400_000);
      histRefDate.setUTCHours(7, 54, 12, 111);
      const histUtcZ = histRefDate.toISOString();
      const histPlus8 = histUtcZ.replace('T07:54:12.111Z', 'T15:54:12.111+08:00');

      const histV14Dir = path.join(tmpRoot, 'historical-v14-merged-ledger');
      {
        const initDb = new MeridianDatabase(histV14Dir);
        initDb.close();

        const rawV14 = new DatabaseSync(path.join(histV14Dir, 'meridian.sqlite'));
        rawV14
          .prepare(
            `INSERT INTO sources(id, kind, platform, canonical_handle, title, feed_url, site_url)
             VALUES ('src_hist14', 'podcast', 'podcast', 'rss:https://hist14.example/rss.xml', 'Hist14', 'https://hist14.example/rss.xml', 'https://hist14.example')`
          )
          .run();
        rawV14
          .prepare(
            `INSERT INTO items(id, source_id, platform, canonical_external_id, partition, title, url, published_at)
             VALUES
               ('itm_hist14_merged', 'src_hist14', 'podcast', 'pod:rss:https://hist14.example/rss.xml::ep1', 'podcast', 'Merged Ep', 'https://hist14.example/ep1', ?),
               ('itm_hist14_ambig', 'src_hist14', 'podcast', 'pod:rss:https://hist14.example/rss.xml::ep2', 'podcast', 'Ambig Ep', 'https://hist14.example/ep2', ?)`
          )
          .run(histUtcZ, histUtcZ);

        const corruptedV14Payload = JSON.stringify([
          {
            id: 'm_a1',
            role: 'assistant',
            content: 'Reply 1',
            provenance: 'dsh_live',
            createdAt: histUtcZ,
          },
          {
            id: 'm_a2',
            role: 'assistant',
            content: 'Reply 2',
            provenance: 'dsh_live',
            createdAt: histUtcZ,
          },
          {
            id: 'm_u1',
            role: 'user',
            content: 'Question 1',
            provenance: 'none',
            createdAt: histPlus8,
          },
          {
            id: 'm_u2',
            role: 'user',
            content: 'Question 2',
            provenance: 'none',
            createdAt: histPlus8,
          },
        ]);

        const ambiguousV14Payload = JSON.stringify([
          {
            id: 'amb_a1',
            role: 'assistant',
            content: 'Ambig Reply',
            provenance: 'dsh_live',
            createdAt: histUtcZ,
          },
          {
            id: 'amb_u1',
            role: 'user',
            content: 'Ambig Question A',
            provenance: 'none',
            createdAt: histPlus8,
          },
          {
            id: 'amb_u2',
            role: 'user',
            content: 'Ambig Question B',
            provenance: 'none',
            createdAt: histPlus8,
          },
        ]);

        rawV14
          .prepare(
            `INSERT INTO copilot_threads (id, context_kind, context_id, model_id, messages_json, updated_at)
             VALUES
               ('thd_hist14_merged', 'item', 'itm_hist14_merged', 'deepseek-flash', ?, ?),
               ('thd_hist14_ambig', 'item', 'itm_hist14_ambig', 'deepseek-flash', ?, ?)`
          )
          .run(corruptedV14Payload, histUtcZ, ambiguousV14Payload, histUtcZ);
        rawV14.exec('DELETE FROM schema_migrations WHERE version > 14;');
        rawV14.close();

        const upgradedDb = new MeridianDatabase(histV14Dir);
        const repairedTurns = upgradedDb.getCopilotMessages('item', 'itm_hist14_merged');
        expect(repairedTurns.map((m) => m.role)).toEqual([
          'user',
          'assistant',
          'user',
          'assistant',
        ]);
        expect(repairedTurns.map((m) => m.content)).toEqual([
          'Question 1',
          'Reply 1',
          'Question 2',
          'Reply 2',
        ]);

        const ambigTurns = upgradedDb.getCopilotMessages('item', 'itm_hist14_ambig');
        expect(ambigTurns.map((m) => m.content)).toEqual([
          'Ambig Reply',
          'Ambig Question A',
          'Ambig Question B',
        ]);
        upgradedDb.close();

        const reopenedHistDb = new MeridianDatabase(histV14Dir);
        expect(
          reopenedHistDb.getCopilotMessages('item', 'itm_hist14_merged').map((m) => m.content)
        ).toEqual(['Question 1', 'Reply 1', 'Question 2', 'Reply 2']);
        reopenedHistDb.close();
      }

      // 6. Round-14 Regressions:
      // (a) `P1-10-B`: DOM exclusions propagate into continuation sync AND continue scanning past 400 admitted channels,
      //     AND `<nav>`, `<footer>`, closed promotional `<section>` inside `<div>`, and `role="search"` behave accurately!
      const ytFourHundredAndUnsubNodes: string[] = [];
      for (let idx = 0; idx < 401; idx += 1) {
        const cid = `UC${String(idx).padStart(22, '0')}`;
        ytFourHundredAndUnsubNodes.push(
          `<ytd-channel-renderer><a href="/channel/${cid}"><span id="text">Ch ${idx}</span></a></ytd-channel-renderer>`
        );
      }
      // Renderer #402 contradicts `UC0000000000000000000005` (admitted in the first 400)!
      ytFourHundredAndUnsubNodes.push(
        `<ytd-channel-renderer subscribed="false"><a href="/channel/UC0000000000000000000005"><span id="text">Ch 5 Unsub</span></a></ytd-channel-renderer>`
      );
      const ytOver400Res = await runYtDomR13(`
        <ytd-browse page-subtype="channels">
          <nav><h2>Explore Navigation</h2></nav>
          <div role="search">
            <ytd-channel-renderer><a href="/channel/UC9999999999999999999901"><span id="text">Search Leak</span></a></ytd-channel-renderer>
          </div>
          <div>
            <section>
              <h2>Recommended</h2>
              <ytd-channel-renderer><a href="/channel/UC9999999999999999999902"><span id="text">Closed Promo In Div</span></a></ytd-channel-renderer>
            </section>
            <section>
              <h2>All subscriptions</h2>
              ${ytFourHundredAndUnsubNodes.join('\n')}
            </section>
          </div>
          <footer><h2>Footer Links</h2></footer>
        </ytd-browse>
      `);
      expect(
        ytOver400Res.entries.some((e) => e.channelId === 'UC0000000000000000000005')
      ).toBe(false);
      expect(
        ytOver400Res.entries.some((e) => e.channelId === 'UC9999999999999999999901')
      ).toBe(false);
      expect(
        ytOver400Res.entries.some((e) => e.channelId === 'UC9999999999999999999902')
      ).toBe(false);
      expect(
        ytOver400Res.entries.some((e) => e.channelId === 'UC0000000000000000000000')
      ).toBe(true);

      // DOM exclusion MUST also prevent continuation page 2 from re-admitting a channel observed unsubscribed in DOM fallback!
      const ytInitialEmptyWithContHtml = `<html><head><script>ytcfg.set({"LOGGED_IN":true,"INNERTUBE_API_KEY":"AIzaSyTestKey123456789012345","INNERTUBE_CLIENT_VERSION":"2.20261213.00.00"});</script></head><body><script>var ytInitialData = ${JSON.stringify(
        {
          contents: {
            twoColumnBrowseResultsRenderer: {
              tabs: [
                {
                  tabRenderer: {
                    selected: true,
                    endpoint: { browseEndpoint: { browseId: 'FEchannels' } },
                    content: {
                      sectionListRenderer: {
                        targetId: 'channels-list',
                        contents: [
                          {
                            continuationItemRenderer: {
                              continuationEndpoint: {
                                continuationCommand: {
                                  token: 'CONT_DOM_EXCL_1',
                                  targetId: 'channels-list',
                                },
                              },
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        }
      )};</script></body></html>`;
      let domPlusContImported: Array<{ channelId: string; title: string }> = [];
      await syncYouTubeSubscriptions(
        {
          mediaSession: {
            fetch: async (reqUrl: string) =>
              reqUrl.includes('/feed/channels')
                ? new Response(ytInitialEmptyWithContHtml, { status: 200 })
                : new Response(
                    JSON.stringify({
                      onResponseReceivedActions: [
                        {
                          appendContinuationItemsAction: {
                            targetId: 'channels-list',
                            continuationItems: [
                              {
                                channelRenderer: {
                                  channelId: 'UC9999999999999999999911',
                                  title: { simpleText: 'Unsub In DOM Reoffered By Cont' },
                                },
                              },
                            ],
                          },
                        },
                      ],
                    }),
                    { status: 200 }
                  ),
          } as never,
          mediaView: { webContents: {} } as never,
          safeLoadMediaURL: async () => ({}) as never,
          withBackgroundMediaDocument: async (_url, fn) =>
            fn({
              getURL: () => 'https://www.youtube.com/feed/channels',
              executeJavaScript: async () => ({
                signedOut: false,
                entries: [{ channelId: 'UC9999999999999999999922', title: 'Valid DOM Channel' }],
                excludedChannelIds: ['UC9999999999999999999911'],
              }),
            } as never),
        },
        {
          call: async (_m, p) => {
            domPlusContImported = (p as { entries: Array<{ channelId: string; title: string }> })
              .entries;
            return {
              platform: 'youtube',
              authenticated: true,
              imported: 1,
              updated: 0,
              skipped: 0,
              ambiguous: [],
              warnings: [],
            } as never;
          },
        }
      );
      expect(domPlusContImported).toEqual([
        { channelId: 'UC9999999999999999999922', title: 'Valid DOM Channel' },
      ]);

      // (b) `P1-11-B` Round-14 Spotify nested closed-section boundaries, shared Recommended over ARIA grids, and virtualized scroll mutations!
      const spNestedEmptySectionInDiv = await runSpDomR13(`
        <main>
          <h1>Podcasts</h1>
          <div>
            <section></section>
            <div role="grid"><a href="/show/abc123456781">Nested Unidentified</a></div>
          </div>
        </main>
      `);
      expect(spNestedEmptySectionInDiv.invalidDocument).toBe(true);
      expect(spNestedEmptySectionInDiv.entries).toEqual([]);

      const spNestedClosedPromoInDiv = await runSpDomR13(`
        <main>
          <h1>Podcasts</h1>
          <div>
            <section>
              <h2>New releases</h2>
              <div role="grid"><a href="/show/abc123456781">Nested Promo</a></div>
            </section>
            <div role="grid"><a href="/show/abc123456782">Nested Unidentified Sibling</a></div>
          </div>
        </main>
      `);
      expect(spNestedClosedPromoInDiv.invalidDocument).toBe(true);
      expect(spNestedClosedPromoInDiv.entries).toEqual([]);

      const spSharedRecommendedOverAriaGrids = await runSpDomR13(`
        <main>
          <h2>Recommended</h2>
          <div role="grid" aria-label="Your podcasts"><a href="/show/abc123456781">Grid 1</a></div>
          <div role="grid" aria-label="Your podcasts"><a href="/show/abc123456782">Grid 2</a></div>
        </main>
      `);
      expect(spSharedRecommendedOverAriaGrids.invalidDocument).toBe(true);
      expect(spSharedRecommendedOverAriaGrids.entries).toEqual([]);

      // Virtualized scroll mutation 1: grid mutates from `showsGrid` to `newReleases` and displays promotional show -> rejected!
      {
        const domMut1 = parseHTML(`<!doctype html><html><body>
          <main>
            <div data-overlayscrollbars-viewport="true">
              <div id="mut-grid" role="grid" data-testid="showsGrid"></div>
            </div>
          </main>
        </body></html>`);
        const viewport1 = domMut1.document.querySelector('[data-overlayscrollbars-viewport]') as unknown as {
          scrollTop: number;
        };
        let sTop1 = 0;
        Object.defineProperty(viewport1, 'scrollTop', {
          get: () => sTop1,
          set: (val: number) => {
            if (sTop1 === 0) {
              sTop1 = val;
              const g = domMut1.document.getElementById('mut-grid')!;
              g.setAttribute('data-testid', 'newReleases');
              g.innerHTML = '<a href="/show/abc123456799">Mutated Promotional Show</a>';
            }
          },
        });
        const fn1 = staticDomReader(
          'location',
          'document',
          `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
        );
        const mutRes1 = (await fn1(
          { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
          domMut1.document
        )) as { invalidDocument: boolean; entries: Array<{ title: string }> };
        expect(mutRes1.entries).toEqual([]);
        expect(mutRes1.invalidDocument).toBe(true);
      }

      // Virtualized scroll mutation 2: a second valid saved-library grid mounts dynamically after scrolling -> imported!
      {
        const domMut2 = parseHTML(`<!doctype html><html><body>
          <main>
            <div data-overlayscrollbars-viewport="true">
              <section aria-label="Your podcasts" id="saved-sec">
                <div role="grid"><a href="/show/abc123456701">Initial Saved Show</a></div>
              </section>
            </div>
          </main>
        </body></html>`);
        const viewport2 = domMut2.document.querySelector('[data-overlayscrollbars-viewport]') as unknown as {
          scrollTop: number;
        };
        let sTop2 = 0;
        Object.defineProperty(viewport2, 'scrollTop', {
          get: () => sTop2,
          set: (val: number) => {
            if (sTop2 === 0) {
              sTop2 = val;
              const sec = domMut2.document.getElementById('saved-sec')!;
              const secondGrid = domMut2.document.createElement('div');
              secondGrid.setAttribute('role', 'grid');
              secondGrid.innerHTML = '<a href="/show/abc123456702">Scrolled Second Grid Show</a>';
              sec.appendChild(secondGrid);
            }
          },
        });
        const fn2 = staticDomReader(
          'location',
          'document',
          `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
        );
        const mutRes2 = (await fn2(
          { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
          domMut2.document
        )) as { invalidDocument: boolean; entries: Array<{ title: string }> };
        expect(mutRes2.invalidDocument).toBe(false);
        expect(mutRes2.entries.map((e) => e.title)).toEqual([
          'Initial Saved Show',
          'Scrolled Second Grid Show',
        ]);
      }

      // (c) `P1-15-B` Round-14 Whole-group equal-instant classification (`A A U`, `A A A U U`, `A U A` all preserved unchanged as a whole!)
      const r14AmbigDir = path.join(tmpRoot, 'r14-whole-group-ambig-ledger');
      {
        const initDb = new MeridianDatabase(r14AmbigDir);
        initDb.close();
        const raw14 = new DatabaseSync(path.join(r14AmbigDir, 'meridian.sqlite'));
        raw14
          .prepare(
            `INSERT INTO sources(id, kind, platform, canonical_handle, title, feed_url, site_url)
             VALUES ('src_wg', 'podcast', 'podcast', 'rss:https://wg.example/rss.xml', 'WG', 'https://wg.example/rss.xml', 'https://wg.example')`
          )
          .run();
        raw14
          .prepare(
            `INSERT INTO items(id, source_id, platform, canonical_external_id, partition, title, url, published_at)
             VALUES
               ('itm_aau', 'src_wg', 'podcast', 'pod:rss:https://wg.example/rss.xml::1', 'podcast', 'AAU', 'https://wg.example/1', ?),
               ('itm_aaauu', 'src_wg', 'podcast', 'pod:rss:https://wg.example/rss.xml::2', 'podcast', 'AAAUU', 'https://wg.example/2', ?),
               ('itm_aua', 'src_wg', 'podcast', 'pod:rss:https://wg.example/rss.xml::3', 'podcast', 'AUA', 'https://wg.example/3', ?)`
          )
          .run(histUtcZ, histUtcZ, histUtcZ);

        const mkTurn = (id: string, role: 'user' | 'assistant', createdAt: string) => ({
          id,
          role,
          content: id,
          provenance: role === 'assistant' ? 'dsh_live' : 'none',
          createdAt,
        });
        raw14
          .prepare(
            `INSERT INTO copilot_threads (id, context_kind, context_id, model_id, messages_json, updated_at)
             VALUES
               ('thd_aau', 'item', 'itm_aau', 'deepseek-flash', ?, ?),
               ('thd_aaauu', 'item', 'itm_aaauu', 'deepseek-flash', ?, ?),
               ('thd_aua', 'item', 'itm_aua', 'deepseek-flash', ?, ?)`
          )
          .run(
            JSON.stringify([
              mkTurn('A1', 'assistant', histUtcZ),
              mkTurn('A2', 'assistant', histUtcZ),
              mkTurn('U1', 'user', histPlus8),
            ]),
            histUtcZ,
            JSON.stringify([
              mkTurn('A1', 'assistant', histUtcZ),
              mkTurn('A2', 'assistant', histUtcZ),
              mkTurn('A3', 'assistant', histUtcZ),
              mkTurn('U1', 'user', histPlus8),
              mkTurn('U2', 'user', histPlus8),
            ]),
            histUtcZ,
            JSON.stringify([
              mkTurn('A1', 'assistant', histUtcZ),
              mkTurn('U1', 'user', histPlus8),
              mkTurn('A2', 'assistant', histPlus8),
            ]),
            histUtcZ
          );
        raw14.exec('DELETE FROM schema_migrations WHERE version > 14;');
        raw14.close();

        const wgDb = new MeridianDatabase(r14AmbigDir);
        expect(wgDb.getCopilotMessages('item', 'itm_aau').map((m) => m.content)).toEqual([
          'A1',
          'A2',
          'U1',
        ]);
        expect(wgDb.getCopilotMessages('item', 'itm_aaauu').map((m) => m.content)).toEqual([
          'A1',
          'A2',
          'A3',
          'U1',
          'U2',
        ]);
        expect(wgDb.getCopilotMessages('item', 'itm_aua').map((m) => m.content)).toEqual([
          'A1',
          'U1',
          'A2',
        ]);
        wgDb.close();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 25_000);

  it('Round 15 regressions: enforces filename-based worker memory/file isolation & trailing-whitespace durable roots (P1-01), handles YouTube ARIA headings, wrapped closed sections & O(N) sibling precomputation (P1-10-B, P2), fixes Spotify wrapped boundaries, internally-headed sibling grids & container-scoped virtualized revocation (P1-11-B), and defers equal-instant turn repair until all 3-way/4-way duplicate aliases merge (P1-15-B)', async () => {
    const tmpRoot = makeTempDir('meridian-r15-regressions-');
    try {
      const workerScriptUrl = url.pathToFileURL(
        path.resolve(
          path.dirname(url.fileURLToPath(import.meta.url)),
          '../dist-electron/core/ledger-worker.js'
        )
      );

      // 1. `P1-01`: File-backed worker pre-open isolation agreement (all 5 matrix rows)
      const prevVgEnv = process.env.MERIDIAN_VISUAL_GATE_OUT_DIR;
      process.env.MERIDIAN_VISUAL_GATE_OUT_DIR = path.join(tmpRoot, 'vg-out-r15');
      try {
        // (a) `dataDir = ':memory:'` with default `dbFilename` ('meridian.sqlite') & omitted durable root -> MUST reject without creating `:memory:` dir on disk!
        {
          const fakeMemDirWorker = new LedgerWorkerClient(workerScriptUrl, ':memory:');
          try {
            await expect(fakeMemDirWorker.call('getSettings', {})).rejects.toThrow(
              /without durableUserDataDir|Refusing to open|exited/
            );
          } finally {
            await fakeMemDirWorker.shutdown();
          }
          expect(fs.existsSync(path.resolve(':memory:'))).toBe(false);
        }

        // (b) Ordinary directory with `dbFilename = ':memory:'` & omitted durable root -> opens purely in-memory with zero disk files!
        const untouchedOrdinaryDir = path.join(tmpRoot, 'untouched-inmem-dir');
        const trueMemWorker = new LedgerWorkerClient(
          workerScriptUrl,
          untouchedOrdinaryDir,
          ':memory:'
        );
        try {
          const memSettings = await trueMemWorker.call<{ workbench: { theme: string } }>(
            'getSettings',
            {}
          );
          expect(memSettings.workbench.theme).toBe('dark');
          await expect(trueMemWorker.call('seedVisualGateFixtures', {})).rejects.toThrow(
            /in-memory/
          );
        } finally {
          await trueMemWorker.shutdown();
        }
        expect(fs.existsSync(untouchedOrdinaryDir)).toBe(false);

        // (c) Verified disposable directory with traversal `dbFilename = '../sibling-durable/meridian.sqlite'` -> rejected with zero files created!
        const siblingDurableDir = path.join(tmpRoot, 'sibling-durable');
        fs.mkdirSync(siblingDurableDir, { recursive: true });
        const validDispDir = fs.mkdtempSync(path.join(tmpRoot, 'meridian-visual-gate-ledger-'));
        fs.writeFileSync(
          path.join(validDispDir, '.meridian-disposable-visual-gate'),
          'disposable-visual-gate\n',
          { mode: 0o600 }
        );
        const traversalFileWorker = new LedgerWorkerClient(
          workerScriptUrl,
          validDispDir,
          '../sibling-durable/meridian.sqlite',
          { durableUserDataDir: siblingDurableDir }
        );
        try {
          await expect(traversalFileWorker.call('getSettings', {})).rejects.toThrow(
            /single filename component|Refusing to open|exited/
          );
        } finally {
          await traversalFileWorker.shutdown();
        }
        expect(fs.existsSync(path.join(siblingDurableDir, 'meridian.sqlite'))).toBe(false);

        // (d) Disposable directory nested beneath a durable root whose name ends in trailing whitespace -> rejected with zero DB files created!
        const trailingSpaceDurableRoot = path.join(tmpRoot, 'durable-root-with-space   ');
        fs.mkdirSync(trailingSpaceDurableRoot, { recursive: true });
        const nestedUnderSpaceDisp = fs.mkdtempSync(
          path.join(trailingSpaceDurableRoot, 'meridian-visual-gate-ledger-')
        );
        fs.writeFileSync(
          path.join(nestedUnderSpaceDisp, '.meridian-disposable-visual-gate'),
          'disposable-visual-gate\n',
          { mode: 0o600 }
        );
        const spaceDurableWorker = new LedgerWorkerClient(
          workerScriptUrl,
          nestedUnderSpaceDisp,
          'meridian.sqlite',
          { durableUserDataDir: trailingSpaceDurableRoot }
        );
        try {
          await expect(spaceDurableWorker.call('getSettings', {})).rejects.toThrow(
            /overlaps durable storage path|Refusing to open|exited/
          );
        } finally {
          await spaceDurableWorker.shutdown();
        }
        expect(fs.existsSync(path.join(nestedUnderSpaceDisp, 'meridian.sqlite'))).toBe(false);
      } finally {
        if (prevVgEnv === undefined) {
          delete process.env.MERIDIAN_VISUAL_GATE_OUT_DIR;
        } else {
          process.env.MERIDIAN_VISUAL_GATE_OUT_DIR = prevVgEnv;
        }
      }

      // 2. `P1-10-B` & `P2`: YouTube ARIA-labelled headings, wrapped closed sections, and O(N) sibling precomputation
      const runYtDomR15 = async (bodyHtml: string, customDoc?: unknown) => {
        const fullHtml = `<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>${bodyHtml}</body></html>`;
        const dom = customDoc ? { document: customDoc } : parseHTML(fullHtml);
        const fn = staticDomReader(
          'location',
          'document',
          'window',
          `return (${STATIC_YOUTUBE_CHANNELS_DOM_READER_JS.trim().replace(/;$/, '')});`
        );
        return (await fn(
          { origin: 'https://www.youtube.com', pathname: '/feed/channels' },
          dom.document,
          { ytcfg: { get: (k: string) => (k === 'LOGGED_IN' ? true : undefined) } }
        )) as {
          signedOut: boolean;
          entries: Array<{ channelId: string; title: string }>;
          excludedChannelIds?: string[];
        };
      };

      for (const ariaHeadingHtml of [
        '<h2 aria-label="Recommended">Recommended</h2>',
        '<span id="rec-h-ref">Recommended</span><h2 aria-labelledby="rec-h-ref"></h2>',
        '<div role="heading" aria-label="Recommended"></div>',
      ]) {
        const ariaRes = await runYtDomR15(`
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer>
              ${ariaHeadingHtml}
              <ytd-item-section-renderer>
                <ytd-channel-renderer>
                  <a href="/channel/UC9090909090909090909091"><span id="text">ARIA Heading Promo</span></a>
                </ytd-channel-renderer>
              </ytd-item-section-renderer>
            </ytd-section-list-renderer>
          </ytd-browse>
        `);
        expect(ariaRes.entries, ariaHeadingHtml).toEqual([]);
      }

      // End-to-end `syncYouTubeSubscriptions` + real `LedgerWorkerClient` for `<h2 aria-label="Recommended">`
      const ytAriaLedgerDir = path.join(tmpRoot, 'yt-aria-e2e-ledger');
      const ytAriaWorker = new LedgerWorkerClient(workerScriptUrl, ytAriaLedgerDir);
      try {
        const e2eAriaDomHtml = `
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer>
              <h2 aria-label="Recommended">Recommended</h2>
              <ytd-item-section-renderer>
                <ytd-channel-renderer>
                  <a href="/channel/UC9090909090909090909091"><span id="text">ARIA Promo E2E</span></a>
                </ytd-channel-renderer>
              </ytd-item-section-renderer>
            </ytd-section-list-renderer>
          </ytd-browse>
        `;
        const e2eReport = await syncYouTubeSubscriptions(
          {
            mediaSession: {
              fetch: async () =>
                new Response(
                  '<html><head><script>ytcfg.set({"LOGGED_IN":true});</script></head><body></body></html>',
                  { status: 200 }
                ),
            } as never,
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://www.youtube.com/feed/channels',
                executeJavaScript: async () => runYtDomR15(e2eAriaDomHtml),
              } as never),
          },
          ytAriaWorker
        );
        expect(e2eReport.imported).toBe(0);
      } finally {
        await ytAriaWorker.shutdown();
      }

      // Wrapped closed `<section>` and wrapped closed `ytd-item-section-renderer` inside a preceding `<div>`
      for (const wrappedClosedHtml of [
        '<div><section><h2>Recommended</h2></section></div>',
        '<div><ytd-item-section-renderer><h2>Recommended</h2></ytd-item-section-renderer></div>',
      ]) {
        const wrappedRes = await runYtDomR15(`
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer>
              ${wrappedClosedHtml}
              <section>
                <h2>All subscriptions</h2>
                <ytd-channel-renderer>
                  <a href="/channel/UC9090909090909090909099"><span id="text">Valid After Wrapped Closed</span></a>
                </ytd-channel-renderer>
              </section>
            </ytd-section-list-renderer>
          </ytd-browse>
        `);
        expect(wrappedRes.entries, wrappedClosedHtml).toEqual([
          { channelId: 'UC9090909090909090909099', title: 'Valid After Wrapped Closed' },
        ]);
      }

      // `P2`: 600 sibling renderers across 2 harvests MUST execute in O(N) (memoized per parent, NOT 359,400 quadratic scans!)
      {
        const sixHundredNodes = Array.from(
          { length: 600 },
          (_, i) =>
            `<ytd-channel-renderer><a href="/channel/UC${String(i).padStart(22, '0')}"><span id="text">Ch ${i}</span></a></ytd-channel-renderer>`
        ).join('');
        const perfDom = parseHTML(`<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer>
              <ytd-item-section-renderer id="big-list">
                <h2>All subscriptions</h2>
                ${sixHundredNodes}
              </ytd-item-section-renderer>
            </ytd-section-list-renderer>
          </ytd-browse>
        </body></html>`);
        const bigList = perfDom.document.getElementById('big-list')!;
        let origChildrenDesc: PropertyDescriptor | undefined;
        let protoCursor: object | null = Object.getPrototypeOf(bigList);
        while (protoCursor && !origChildrenDesc) {
          origChildrenDesc = Object.getOwnPropertyDescriptor(protoCursor, 'children');
          protoCursor = Object.getPrototypeOf(protoCursor);
        }
        expect(origChildrenDesc?.get).toBeTypeOf('function');
        let childrenAccessCount = 0;
        Object.defineProperty(bigList, 'children', {
          get() {
            childrenAccessCount += 1;
            return origChildrenDesc!.get!.call(this);
          },
        });
        let sTop = 0;
        Object.defineProperty(perfDom.document.documentElement, 'scrollTop', {
          get: () => sTop,
          set: (v: number) => {
            if (sTop === 0) sTop = v;
          },
        });
        const perfRes = await runYtDomR15('', perfDom.document);
        expect(perfRes.entries).toHaveLength(400);
        // Mandatory instrumentation check: single-pass top-down walk accesses bigList.children > 0 and <= 10 times across harvests!
        expect(childrenAccessCount).toBeGreaterThan(0);
        expect(childrenAccessCount).toBeLessThanOrEqual(10);
      }

      // 3. `P1-11-B`: Spotify closed boundaries in neutral wrappers, internally-headed sibling grids, and container-scoped revocation
      const runSpDomR15 = async (bodyHtml: string) => {
        const dom = parseHTML(`<!doctype html><html><body>${bodyHtml}</body></html>`);
        const fn = staticDomReader(
          'location',
          'document',
          `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
        );
        return (await fn(
          { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
          dom.document
        )) as {
          signedOut: boolean;
          invalidDocument: boolean;
          entries: Array<{ showId: string; title: string; publisher: string }>;
        };
      };

      const spWrappedEmptySection = await runSpDomR15(`
        <main>
          <h1>Podcasts</h1>
          <div><section></section></div>
          <div role="grid">
            <a href="/show/abc123456781">Unidentified After Wrapped Empty</a>
          </div>
        </main>
      `);
      expect(spWrappedEmptySection.invalidDocument).toBe(true);
      expect(spWrappedEmptySection.entries).toEqual([]);

      const spWrappedPromoSection = await runSpDomR15(`
        <main>
          <h1>Podcasts</h1>
          <div>
            <section data-testid="newReleases">
              <div role="grid"><a href="/show/abc123456780">Promo</a></div>
            </section>
          </div>
          <div role="grid">
            <a href="/show/abc123456781">Unidentified After Wrapped Promo</a>
          </div>
        </main>
      `);
      expect(spWrappedPromoSection.invalidDocument).toBe(true);
      expect(spWrappedPromoSection.entries).toEqual([]);

      const spSharedNegOverInternallyHeadedGrids = await runSpDomR15(`
        <main>
          <h2>Recommended</h2>
          <div role="grid" aria-label="Your podcasts">
            <h3>Your podcasts</h3>
            <a href="/show/abc123456781">Show 1</a>
          </div>
          <div role="grid" aria-label="Your podcasts">
            <h3>Your podcasts</h3>
            <a href="/show/abc123456782">Show 2</a>
          </div>
        </main>
      `);
      expect(spSharedNegOverInternallyHeadedGrids.invalidDocument).toBe(true);
      expect(spSharedNegOverInternallyHeadedGrids.entries).toEqual([]);

      // Show A appears in promotions AND independently in saved library alongside Show B -> BOTH A and B imported!
      const spDualPresenceSavedAndPromo = await runSpDomR15(`
        <main>
          <section aria-label="Featured">
            <div data-testid="shows-grid">
              <a href="/show/showAAAAAAAA1234">Show A</a>
            </div>
          </section>
          <section aria-label="Your podcasts">
            <div data-testid="shows-grid">
              <a href="/show/showAAAAAAAA1234">Show A</a>
              <a href="/show/showBBBBBBBB5678">Show B</a>
            </div>
          </section>
        </main>
      `);
      expect(spDualPresenceSavedAndPromo.invalidDocument).toBe(false);
      expect(spDualPresenceSavedAndPromo.entries.map((e) => e.title)).toEqual([
        'Show A',
        'Show B',
      ]);

      // Promotional Show A subsequently appears in a newly mounted valid saved grid after scroll -> Show A imported!
      {
        const domPromoThenSaved = parseHTML(`<!doctype html><html><body>
          <main id="sp-main">
            <div data-overlayscrollbars-viewport="true">
              <section aria-label="New releases">
                <div data-testid="shows-grid"><a href="/show/showAAAAAAAA1234">Show A</a></div>
              </section>
            </div>
          </main>
        </body></html>`);
        const vp = domPromoThenSaved.document.querySelector(
          '[data-overlayscrollbars-viewport]'
        ) as unknown as { scrollTop: number };
        let st = 0;
        Object.defineProperty(vp, 'scrollTop', {
          get: () => st,
          set: (v: number) => {
            if (st === 0) {
              st = v;
              const sec = domPromoThenSaved.document.createElement('section');
              sec.setAttribute('aria-label', 'Your podcasts');
              sec.innerHTML =
                '<div data-testid="shows-grid"><a href="/show/showAAAAAAAA1234">Show A</a></div>';
              domPromoThenSaved.document.getElementById('sp-main')!.appendChild(sec);
            }
          },
        });
        const fn = staticDomReader(
          'location',
          'document',
          `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
        );
        const res = (await fn(
          { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
          domPromoThenSaved.document
        )) as { invalidDocument: boolean; entries: Array<{ title: string }> };
        expect(res.invalidDocument).toBe(false);
        expect(res.entries.map((e) => e.title)).toEqual(['Show A']);
      }

      // Accepted `showsGrid` WITHOUT `role="grid"` mutates into `newReleases`, retaining its show -> revoked (`0` imports)!
      {
        const domLostGridRole = parseHTML(`<!doctype html><html><body>
          <main>
            <div data-overlayscrollbars-viewport="true">
              <div id="roleless-grid" data-testid="showsGrid">
                <a href="/show/showCCCCCCCC9012">Retained Show In Mutated Div</a>
              </div>
            </div>
          </main>
        </body></html>`);
        const vp = domLostGridRole.document.querySelector(
          '[data-overlayscrollbars-viewport]'
        ) as unknown as { scrollTop: number };
        let st = 0;
        Object.defineProperty(vp, 'scrollTop', {
          get: () => st,
          set: (v: number) => {
            if (st === 0) {
              st = v;
              domLostGridRole
                .document.getElementById('roleless-grid')!
                .setAttribute('data-testid', 'newReleases');
            }
          },
        });
        const fn = staticDomReader(
          'location',
          'document',
          `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
        );
        const res = (await fn(
          { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
          domLostGridRole.document
        )) as { invalidDocument: boolean; entries: Array<{ title: string }> };
        expect(res.entries).toEqual([]);
        expect(res.invalidDocument).toBe(true);
      }

      // 4. `P1-15-B`: Multi-alias 3-way & 4-way duplicate reconciliation completes pure stable merging BEFORE whole-group turn recovery!
      const maRefDate = new Date(Date.now() - 3 * 86_400_000);
      maRefDate.setUTCHours(7, 54, 12, 111);
      const maUtcZ = maRefDate.toISOString();
      const maPlus8 = maUtcZ.replace('T07:54:12.111Z', 'T15:54:12.111+08:00');
      const mkMsg = (id: string, role: 'user' | 'assistant', createdAt: string) => ({
        id,
        role,
        content: id,
        provenance: role === 'assistant' ? 'dsh_live' : 'none',
        createdAt,
      });

      const multiAliasDir = path.join(tmpRoot, 'r15-multi-alias-ledger');
      {
        const initDb = new MeridianDatabase(multiAliasDir);
        initDb.close();

        const maHandle = 'rss:https://multialias.example/rss.xml';
        const rawMa = new DatabaseSync(path.join(multiAliasDir, 'meridian.sqlite'));
        rawMa
          .prepare(
            `INSERT INTO sources(id, kind, platform, canonical_handle, title, feed_url, site_url)
             VALUES ('src_ma', 'podcast', 'podcast', ?, 'MultiAlias', 'https://multialias.example/rss.xml', 'https://multialias.example')`
          )
          .run(maHandle);

        // Case 4A (3-way ambiguous aliases: canonical `U1 (+08:00)`, unscoped `A1 (Z)`, source-scoped `A2 (Z)` — AND reverse alias order!)
        // Case 4B (3-way ambiguous aliases where canonical initially has NO thread, alias 1 has `[A2 (Z), U1 (+08:00)]`, alias 2 has `[A1 (Z)]`!)
        // Case 4C (4-way balanced aliases across duplicate podcast source `podcast_rss` + legacy item IDs: `A1 (Z)`, `A2 (Z)`, `U1 (+08:00)`, `U2 (+08:00)` -> `U1, A1, U2, A2`!)
        rawMa
          .prepare(
            `INSERT INTO sources(id, kind, platform, canonical_handle, title, feed_url, site_url)
             VALUES ('src_ma_leg', 'podcast', 'podcast_rss', ?, 'MultiAlias Leg', 'https://multialias.example/rss.xml', 'https://multialias.example')`
          )
          .run(maHandle);

        rawMa
          .prepare(
            `INSERT INTO items(id, source_id, platform, canonical_external_id, partition, title, url, published_at)
             VALUES
               ('can_3way_a', 'src_ma', 'podcast', ?, 'podcast', '3Way A', 'https://multialias.example/a', ?),
               ('unsc_3way_a', 'src_ma', 'podcast', 'pod:ep3a', 'podcast', '3Way A Unsc', 'https://multialias.example/a', ?),
               ('sid_3way_a', 'src_ma', 'podcast', 'pod:src_ma::ep3a', 'podcast', '3Way A Sid', 'https://multialias.example/a', ?),
               ('can_3way_b', 'src_ma', 'podcast', ?, 'podcast', '3Way B', 'https://multialias.example/b', ?),
               ('unsc_3way_b', 'src_ma', 'podcast', 'pod:ep3b', 'podcast', '3Way B Unsc', 'https://multialias.example/b', ?),
               ('sid_3way_b', 'src_ma', 'podcast', 'pod:src_ma::ep3b', 'podcast', '3Way B Sid', 'https://multialias.example/b', ?),
               ('can_4way', 'src_ma', 'podcast', ?, 'podcast', '4Way', 'https://multialias.example/4', ?),
               ('unsc_4way', 'src_ma', 'podcast', 'pod:ep4', 'podcast', '4Way Unsc', 'https://multialias.example/4', ?),
               ('sid_4way', 'src_ma', 'podcast', 'pod:src_ma::ep4', 'podcast', '4Way Sid', 'https://multialias.example/4', ?),
               ('legsrc_4way', 'src_ma_leg', 'podcast_rss', 'pod:src_ma_leg::ep4', 'podcast', '4Way LegSrc', 'https://multialias.example/4', ?),
               ('can_4pair', 'src_ma', 'podcast', ?, 'podcast', '4Pair', 'https://multialias.example/4p', ?),
               ('unsc_4pair', 'src_ma', 'podcast', 'pod:ep4p', 'podcast', '4Pair Unsc', 'https://multialias.example/4p', ?),
               ('sid_4pair', 'src_ma', 'podcast', 'pod:src_ma::ep4p', 'podcast', '4Pair Sid', 'https://multialias.example/4p', ?),
               ('legsrc_4pair', 'src_ma_leg', 'podcast_rss', 'pod:src_ma_leg::ep4p', 'podcast', '4Pair LegSrc', 'https://multialias.example/4p', ?)`
          )
          .run(
            `pod:${maHandle}::ep3a`,
            maUtcZ,
            maUtcZ,
            maUtcZ,
            `pod:${maHandle}::ep3b`,
            maUtcZ,
            maUtcZ,
            maUtcZ,
            `pod:${maHandle}::ep4`,
            maUtcZ,
            maUtcZ,
            maUtcZ,
            maUtcZ,
            `pod:${maHandle}::ep4p`,
            maUtcZ,
            maUtcZ,
            maUtcZ,
            maUtcZ
          );

        rawMa
          .prepare(
            `INSERT INTO copilot_threads (id, context_kind, context_id, model_id, messages_json, updated_at)
             VALUES
               ('thd_3a_can', 'item', 'can_3way_a', 'deepseek-flash', ?, ?),
               ('thd_3a_sid', 'item', 'sid_3way_a', 'deepseek-flash', ?, ?),
               ('thd_3a_unsc', 'item', 'unsc_3way_a', 'deepseek-flash', ?, ?),
               ('thd_3b_unsc', 'item', 'unsc_3way_b', 'deepseek-flash', ?, ?),
               ('thd_3b_sid', 'item', 'sid_3way_b', 'deepseek-flash', ?, ?),
               ('thd_4_can', 'item', 'can_4way', 'deepseek-flash', ?, ?),
               ('thd_4_unsc', 'item', 'unsc_4way', 'deepseek-flash', ?, ?),
               ('thd_4_sid', 'item', 'sid_4way', 'deepseek-flash', ?, ?),
               ('thd_4_leg', 'item', 'legsrc_4way', 'deepseek-flash', ?, ?),
               ('thd_4p_can', 'item', 'can_4pair', 'deepseek-flash', ?, ?),
               ('thd_4p_unsc', 'item', 'unsc_4pair', 'deepseek-flash', ?, ?),
               ('thd_4p_sid', 'item', 'sid_4pair', 'deepseek-flash', ?, ?),
               ('thd_4p_leg', 'item', 'legsrc_4pair', 'deepseek-flash', ?, ?)`
          )
          .run(
            JSON.stringify([mkMsg('U1', 'user', maPlus8)]),
            maUtcZ,
            JSON.stringify([mkMsg('A2', 'assistant', maUtcZ)]),
            maUtcZ,
            JSON.stringify([mkMsg('A1', 'assistant', maUtcZ)]),
            maUtcZ,
            JSON.stringify([mkMsg('A2', 'assistant', maUtcZ), mkMsg('U1', 'user', maPlus8)]),
            maUtcZ,
            JSON.stringify([mkMsg('A1', 'assistant', maUtcZ)]),
            maUtcZ,
            // 4-way ambiguous (`3` assistants + `1` user across 4 aliases): must NOT prematurely flip `(A3, U1)` into `(U1, A3)`!
            JSON.stringify([mkMsg('U1', 'user', maPlus8)]),
            maUtcZ,
            JSON.stringify([mkMsg('A3', 'assistant', maUtcZ)]),
            maUtcZ,
            JSON.stringify([mkMsg('A2', 'assistant', maUtcZ)]),
            maUtcZ,
            JSON.stringify([mkMsg('A1', 'assistant', maUtcZ)]),
            maUtcZ,
            // 4-way paired Q&A turns (`[U (+08:00), A (Z)]` on each of 4 aliases): preserves `U -> A` on all 4 pairs!
            JSON.stringify([mkMsg('U4', 'user', maPlus8), mkMsg('A4', 'assistant', maUtcZ)]),
            maUtcZ,
            JSON.stringify([mkMsg('U3', 'user', maPlus8), mkMsg('A3', 'assistant', maUtcZ)]),
            maUtcZ,
            JSON.stringify([mkMsg('U2', 'user', maPlus8), mkMsg('A2', 'assistant', maUtcZ)]),
            maUtcZ,
            JSON.stringify([mkMsg('U1', 'user', maPlus8), mkMsg('A1', 'assistant', maUtcZ)]),
            maUtcZ
          );

        rawMa.exec('DELETE FROM schema_migrations WHERE version >= 14;');
        rawMa.close();

        const maDb = new MeridianDatabase(multiAliasDir);
        const res3a = maDb.getCopilotMessages('item', 'can_3way_a').map((m) => m.content);
        // Must NOT interleave into `[A1, U1, A2]`; all 2 assistants precede U1 as an ambiguous 3-turn group!
        expect(res3a.slice(0, 2).sort()).toEqual(['A1', 'A2']);
        expect(res3a[2]).toBe('U1');

        const res3b = maDb.getCopilotMessages('item', 'can_3way_b').map((m) => m.content);
        expect(res3b).toEqual(['A1', 'A2', 'U1']);

        const res4Ambig = maDb.getCopilotMessages('item', 'can_4way').map((m) => m.content);
        expect(res4Ambig.slice(0, 3).sort()).toEqual(['A1', 'A2', 'A3']);
        expect(res4Ambig[3]).toBe('U1');

        const res4Paired = maDb.getCopilotMessages('item', 'can_4pair');
        expect(res4Paired.map((m) => m.role)).toEqual([
          'user',
          'assistant',
          'user',
          'assistant',
          'user',
          'assistant',
          'user',
          'assistant',
        ]);
        maDb.close();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 25_000);

  it('Round 16 regressions: durable SQLite symlink/root isolation + in-memory PDF guard (P1-01/P2), YouTube wrapped recommendation headings & populated closed wrappers (P1-10-B/P2), and Spotify direct negative boundaries, neutral wrappers & virtualized observations (P1-11-B)', async () => {
    const tmpRoot = makeTempDir('meridian-r16-regressions-');
    const prevVgEnv = process.env.MERIDIAN_VISUAL_GATE_OUT_DIR;
    try {
      const { verifyCanonicalDisposableVisualGateDir } = await import(
        '../src/shared/visual-gate-policy.js'
      );
      const { downloadAndExtractPaperPdf } = await import(
        '../src/core/pipelines/pdf-grounding.js'
      );
      const workerScriptUrl = url.pathToFileURL(
        path.resolve(
          path.dirname(url.fileURLToPath(import.meta.url)),
          '../dist-electron/core/ledger-worker.js'
        )
      );

      // 1. P1-01 & P2: Durable-side SQLite aliases (custom candidate filename, dangling durable symlink, durable root '/')
      //    and purely in-memory PDF extraction guard (never creating ':memory:/pdfs')!
      {
        // (a) Durable root '/' MUST be rejected via root-aware path.relative containment check!
        const rootDisp = fs.mkdtempSync(path.join(tmpRoot, 'meridian-visual-gate-ledger-'));
        fs.writeFileSync(
          path.join(rootDisp, '.meridian-disposable-visual-gate'),
          'disposable-visual-gate\n',
          { mode: 0o600 }
        );
        const rootCheck = verifyCanonicalDisposableVisualGateDir({
          candidateDir: rootDisp,
          durableRoots: ['/'],
        });
        expect(rootCheck.ok).toBe(false);
        expect(rootCheck.reason).toMatch(/overlaps durable storage path/);

        process.env.MERIDIAN_VISUAL_GATE_OUT_DIR = path.join(tmpRoot, 'vg-out-r16');

        // (b) Durable `meridian.sqlite` symlinks to existing candidate `custom.sqlite` -> worker MUST refuse before modifying DB!
        const durCustomDir = path.join(tmpRoot, 'durable-custom-alias');
        fs.mkdirSync(path.join(durCustomDir, 'ledger'), { recursive: true });
        const dispCustomDir = fs.mkdtempSync(path.join(tmpRoot, 'meridian-visual-gate-ledger-'));
        fs.writeFileSync(
          path.join(dispCustomDir, '.meridian-disposable-visual-gate'),
          'disposable-visual-gate\n',
          { mode: 0o600 }
        );
        const candidateCustomDbPath = path.join(dispCustomDir, 'custom.sqlite');
        const seedSynth = new DatabaseSync(candidateCustomDbPath);
        seedSynth.exec('CREATE TABLE sentinel_only (id INTEGER PRIMARY KEY);');
        seedSynth.close();
        fs.symlinkSync(
          candidateCustomDbPath,
          path.join(durCustomDir, 'ledger', 'meridian.sqlite')
        );

        const customAliasWorker = new LedgerWorkerClient(
          workerScriptUrl,
          dispCustomDir,
          'custom.sqlite',
          { durableUserDataDir: durCustomDir }
        );
        try {
          await expect(customAliasWorker.call('getSettings', {})).rejects.toThrow(
            /Refusing to open|points into disposable|shares inode|exited/
          );
        } finally {
          await customAliasWorker.shutdown();
        }
        const checkSynth = new DatabaseSync(candidateCustomDbPath);
        const tablesAfter = checkSynth
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>;
        checkSynth.close();
        expect(tablesAfter.map((t) => t.name)).toEqual(['sentinel_only']);

        // (c) Durable `meridian.sqlite` is a dangling symlink (including multi-hop chain) to not-yet-created candidate DB -> worker MUST NOT create target!
        const durDanglingDir = path.join(tmpRoot, 'durable-dangling-alias');
        fs.mkdirSync(path.join(durDanglingDir, 'ledger'), { recursive: true });
        const dispDanglingDir = fs.mkdtempSync(path.join(tmpRoot, 'meridian-visual-gate-ledger-'));
        fs.writeFileSync(
          path.join(dispDanglingDir, '.meridian-disposable-visual-gate'),
          'disposable-visual-gate\n',
          { mode: 0o600 }
        );
        const targetDanglingDb = path.join(dispDanglingDir, 'meridian.sqlite');
        const hopLink = path.join(tmpRoot, 'dangling-hop-link');
        fs.symlinkSync(targetDanglingDb, hopLink);
        fs.symlinkSync(hopLink, path.join(durDanglingDir, 'ledger', 'meridian.sqlite'));

        const danglingAliasWorker = new LedgerWorkerClient(
          workerScriptUrl,
          dispDanglingDir,
          'meridian.sqlite',
          { durableUserDataDir: durDanglingDir }
        );
        try {
          await expect(danglingAliasWorker.call('getSettings', {})).rejects.toThrow(
            /Refusing to open|points into disposable|exited/
          );
        } finally {
          await danglingAliasWorker.shutdown();
        }
        expect(fs.existsSync(targetDanglingDb)).toBe(false);

        // (d) Purely in-memory worker & PDF pipeline MUST reject filesystem PDF caching without creating `:memory:/pdfs`!
        await expect(
          downloadAndExtractPaperPdf('https://arxiv.org/pdf/2401.00001.pdf', ':memory:/pdfs')
        ).rejects.toThrow(/in-memory/);
        expect(fs.existsSync(path.resolve(':memory:'))).toBe(false);

        const memPdfWorker = new LedgerWorkerClient(
          workerScriptUrl,
          path.join(tmpRoot, 'unused-mem-pdf-dir'),
          ':memory:'
        );
        try {
          await expect(
            memPdfWorker.call('fetchAndExtractPaperPdf', { itemId: 'nonexistent-paper' })
          ).rejects.toThrow(/in-memory|:memory:|纯内存/);
        } finally {
          await memPdfWorker.shutdown();
        }
        expect(fs.existsSync(path.resolve(':memory:'))).toBe(false);
      }
      if (prevVgEnv === undefined) {
        delete process.env.MERIDIAN_VISUAL_GATE_OUT_DIR;
      } else {
        process.env.MERIDIAN_VISUAL_GATE_OUT_DIR = prevVgEnv;
      }

      // 2. P1-10-B & P2: YouTube wrapped recommendation headings (hidden icon, ARIA button, post-closed-section heading),
      //    populated closed wrapper before valid subscription, end-to-end syncYouTubeSubscriptions + LedgerWorkerClient check,
      //    and 600 distinct headings + 600 renderers linear-time verification!
      const execYtDomR16 = async (innerMainHtml: string, customDoc?: Document) => {
        const doc =
          customDoc ??
          parseHTML(`<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
            <ytd-app>
              <ytd-page-manager>
                <ytd-browse page-subtype="channels">
                  <ytd-section-list-renderer>
                    ${innerMainHtml}
                  </ytd-section-list-renderer>
                </ytd-browse>
              </ytd-page-manager>
            </ytd-app>
          </body></html>`).document;
        const fn = staticDomReader(
          'location',
          'document',
          'window',
          `return (${STATIC_YOUTUBE_CHANNELS_DOM_READER_JS.trim().replace(/;$/, '')});`
        );
        return (await fn(
          { origin: 'https://www.youtube.com', pathname: '/feed/channels' },
          doc,
          { ytcfg: { get: (k: string) => (k === 'LOGGED_IN' ? true : undefined) } }
        )) as {
          signedOut: boolean;
          exclusionBudgetExhausted?: boolean;
          entries: Array<{ channelId: string; title: string }>;
          excludedChannelIds?: string[];
        };
      };

      const ytWrappedPromoFixtures = [
        // Direct ARIA recommendation heading
        `<h2 aria-label="Recommended"></h2>
         <ytd-channel-renderer><a href="/channel/UC0000000000000000000001">Promo 1</a></ytd-channel-renderer>`,
        // Wrapped recommendation heading with decorative aria-hidden icon
        `<div><h2 aria-label="Recommended"><span aria-hidden="true"></span></h2></div>
         <ytd-channel-renderer><a href="/channel/UC0000000000000000000002">Promo 2</a></ytd-channel-renderer>`,
        // Wrapped heading beside ARIA-labelled button
        `<div><h2>Recommended</h2><button aria-label="More">More</button></div>
         <ytd-channel-renderer><a href="/channel/UC0000000000000000000003">Promo 3</a></ytd-channel-renderer>`,
        // Recommendation heading following a closed section inside the same wrapper
        `<div><section><h2>All subscriptions</h2></section><h2>Recommended</h2></div>
         <ytd-channel-renderer><a href="/channel/UC0000000000000000000004">Promo 4</a></ytd-channel-renderer>`,
      ];
      for (const fixtureHtml of ytWrappedPromoFixtures) {
        const res = await execYtDomR16(fixtureHtml);
        expect(res.entries, fixtureHtml).toEqual([]);
      }

      // End-to-end verification through production `syncYouTubeSubscriptions` + `LedgerWorkerClient` (0 stored sources!)
      {
        const ytE2eLedgerDir = path.join(tmpRoot, 'yt-e2e-ledger');
        const ytWorker = new LedgerWorkerClient(workerScriptUrl, ytE2eLedgerDir);
        try {
          for (const fixtureHtml of ytWrappedPromoFixtures.slice(1, 3)) {
            const fullHtml = `<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
              <ytd-browse page-subtype="channels"><ytd-section-list-renderer>${fixtureHtml}</ytd-section-list-renderer></ytd-browse>
            </body></html>`;
            const rep = await syncYouTubeSubscriptions(
              {
                mediaSession: {
                  fetch: async () => new Response(fullHtml, { status: 200 }),
                } as never,
                mediaView: { webContents: {} } as never,
                safeLoadMediaURL: async () => ({}) as never,
                withBackgroundMediaDocument: async (_url, fn) =>
                  fn({
                    getURL: () => 'https://www.youtube.com/feed/channels',
                    executeJavaScript: async (script: string) => {
                      const parsed = parseHTML(fullHtml);
                      const runner = staticDomReader(
                        'location',
                        'document',
                        'window',
                        `return (${script.trim().replace(/;$/, '')});`
                      );
                      return runner(
                        { origin: 'https://www.youtube.com', pathname: '/feed/channels' },
                        parsed.document,
                        { ytcfg: { get: (k: string) => (k === 'LOGGED_IN' ? true : undefined) } }
                      );
                    },
                  } as never),
              },
              ytWorker
            );
            expect(rep.imported).toBe(0);
          }
          const storedSources = await ytWorker.call<Array<{ platform: string }>>('listSources', {});
          expect(storedSources.filter((s) => s.platform === 'youtube')).toEqual([]);
        } finally {
          await ytWorker.shutdown();
        }
      }

      // Populated closed wrapper (`<div><section><h2>Recommended</h2>Promo</section></div>`) MUST NOT suppress trailing subscribed channel!
      {
        const populatedClosedWrapperRes = await execYtDomR16(`
          <h2>Recommended</h2>
          <div>
            <section>
              <h2>Recommended</h2>
              <ytd-channel-renderer><a href="/channel/UC1111111111111111111111">Promo Inside Closed</a></ytd-channel-renderer>
            </section>
          </div>
          <ytd-channel-renderer>
            <a href="/channel/UC2222222222222222222222"><span id="text">Valid Subscribed</span></a>
            <div id="subscribe-button"><button aria-pressed="true" aria-label="Subscribed">Subscribed</button></div>
          </ytd-channel-renderer>
        `);
        expect(populatedClosedWrapperRes.entries).toEqual([
          { channelId: 'UC2222222222222222222222', title: 'Valid Subscribed' },
        ]);
        expect(populatedClosedWrapperRes.excludedChannelIds).toContain(
          'UC1111111111111111111111'
        );
        expect(populatedClosedWrapperRes.excludedChannelIds).not.toContain(
          'UC2222222222222222222222'
        );
      }

      // P2: 600 distinct consecutive headings + 600 renderers executes with O(1) zero-copy heading states and mandatory prototype instrumentation!
      {
        const sixHundredDistinctHeadings = Array.from(
          { length: 600 },
          (_, i) => `<h3>All subscriptions</h3>`
        )
          .map((h, i) => (i % 2 === 0 ? h : `<h4>Subscriptions</h4>`))
          .join('');
        const sixHundredRenderers = Array.from(
          { length: 600 },
          (_, i) =>
            `<ytd-channel-renderer><a href="/channel/UC${String(i).padStart(22, '0')}"><span id="text">Sub ${i}</span></a></ytd-channel-renderer>`
        ).join('');
        const p2Dom = parseHTML(`<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer>
              <ytd-item-section-renderer id="p2-600-600">
                ${sixHundredDistinctHeadings}
                ${sixHundredRenderers}
              </ytd-item-section-renderer>
            </ytd-section-list-renderer>
          </ytd-browse>
        </body></html>`);
        const container600 = p2Dom.document.getElementById('p2-600-600')!;
        let proto: object | null = Object.getPrototypeOf(container600);
        let cDesc: PropertyDescriptor | undefined;
        while (proto && !cDesc) {
          cDesc = Object.getOwnPropertyDescriptor(proto, 'children');
          proto = Object.getPrototypeOf(proto);
        }
        expect(cDesc?.get).toBeTypeOf('function');
        let cReads = 0;
        Object.defineProperty(container600, 'children', {
          get() {
            cReads += 1;
            return cDesc!.get!.call(this);
          },
        });
        let st = 0;
        Object.defineProperty(p2Dom.document.documentElement, 'scrollTop', {
          get: () => st,
          set: (v: number) => {
            if (st === 0) st = v;
          },
        });
        const p2Res = await execYtDomR16('', p2Dom.document);
        expect(p2Res.exclusionBudgetExhausted).toBe(false);
        expect(p2Res.entries).toHaveLength(400);
        expect(cReads).toBeGreaterThan(0);
        expect(cReads).toBeLessThanOrEqual(10);
      }

      // 3. P1-11-B: Spotify direct negative data-testid boundaries, neutral-wrapped internally-headed & <article> card grids,
      //    same-grid saved + promotional duplicate show IDs, virtualized grid unmounting, and 250-cap duplicate ownership!
      const runSpDomR16 = async (bodyHtml: string, customDoc?: Document) => {
        const doc = customDoc ?? parseHTML(`<!doctype html><html><body>${bodyHtml}</body></html>`).document;
        const fn = staticDomReader(
          'location',
          'document',
          `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
        );
        return (await fn(
          { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
          doc
        )) as {
          signedOut: boolean;
          invalidDocument: boolean;
          entries: Array<{ showId: string; title: string; publisher: string }>;
        };
      };

      // (a) Direct `newReleases` (empty AND containing a promotional grid) closes `<h1>Podcasts</h1>` before unidentified grid
      for (const directNegBoundaryHtml of [
        `<main>
           <h1>Podcasts</h1>
           <div data-testid="newReleases"></div>
           <div role="grid"><a href="/show/abc123456781">Unidentified</a></div>
         </main>`,
        `<main>
           <h1>Podcasts</h1>
           <div data-testid="newReleases">
             <div role="grid"><a href="/show/abc123456780">Promo</a></div>
           </div>
           <div role="grid"><a href="/show/abc123456781">Unidentified</a></div>
         </main>`,
      ]) {
        const res = await runSpDomR16(directNegBoundaryHtml);
        expect(res.entries, directNegBoundaryHtml).toEqual([]);
        expect(res.invalidDocument).toBe(true);
      }

      // (b) Neutral-wrapped internally-headed grids & <article> card grids under Recommended -> 0 imports;
      //     under Your podcasts -> BOTH Show A and Show B imported!
      const spNeutralWrappedInternallyHeaded = await runSpDomR16(`
        <main>
          <h2>Recommended</h2>
          <div>
            <div role="grid" aria-label="Your podcasts">
              <h3>Your podcasts</h3>
              <a href="/show/abc123456781">Show A</a>
            </div>
          </div>
          <div>
            <div role="grid" aria-label="Your podcasts">
              <h3>Your podcasts</h3>
              <a href="/show/abc123456782">Show B</a>
            </div>
          </div>
        </main>
      `);
      expect(spNeutralWrappedInternallyHeaded.entries).toEqual([]);
      expect(spNeutralWrappedInternallyHeaded.invalidDocument).toBe(true);

      const spWrappedArticleCardsUnderRec = await runSpDomR16(`
        <main>
          <h2>Recommended</h2>
          <div>
            <div data-testid="showsGrid">
              <article><a href="/show/abc123456781">Show A</a></article>
            </div>
          </div>
          <div>
            <div data-testid="showsGrid">
              <article><a href="/show/abc123456782">Show B</a></article>
            </div>
          </div>
        </main>
      `);
      expect(spWrappedArticleCardsUnderRec.entries).toEqual([]);
      expect(spWrappedArticleCardsUnderRec.invalidDocument).toBe(true);

      const spWrappedArticleCardsUnderPos = await runSpDomR16(`
        <main>
          <h2>Your podcasts</h2>
          <div>
            <div role="grid">
              <article><a href="/show/abc123456781">Show A</a></article>
            </div>
          </div>
          <div>
            <div role="grid">
              <article><a href="/show/abc123456782">Show B</a></article>
            </div>
          </div>
        </main>
      `);
      expect(spWrappedArticleCardsUnderPos.invalidDocument).toBe(false);
      expect(spWrappedArticleCardsUnderPos.entries.map((e) => e.title)).toEqual([
        'Show A',
        'Show B',
      ]);

      // (c) Saved A and B followed by promotional A inside the SAME grid -> BOTH A and B retained!
      const spSameGridSavedThenPromo = await runSpDomR16(`
        <main>
          <section aria-label="Your podcasts">
            <div role="grid">
              <article><a href="/show/showAAAAAAAA1234">Show A</a></article>
              <article><a href="/show/showBBBBBBBB5678">Show B</a></article>
              <div data-testid="newReleases">
                <article><a href="/show/showAAAAAAAA1234">Show A</a></article>
              </div>
            </div>
          </section>
        </main>
      `);
      expect(spSameGridSavedThenPromo.entries.map((e) => e.title)).toEqual([
        'Show A',
        'Show B',
      ]);

      // (d) Virtualized saved grid containing A is unmounted & replaced with valid saved grid containing B on scroll -> BOTH A and B retained!
      {
        const virtDom = parseHTML(`<!doctype html><html><body>
          <main>
            <div id="sp-virt-vp" data-overlayscrollbars-viewport="true">
              <section id="sp-virt-sec" aria-label="Your podcasts">
                <div id="grid-page-1" role="grid">
                  <article><a href="/show/showAAAAAAAA1234">Show A</a></article>
                </div>
              </section>
            </div>
          </main>
        </body></html>`);
        const vp = virtDom.document.getElementById('sp-virt-vp') as unknown as {
          scrollTop: number;
        };
        let st = 0;
        Object.defineProperty(vp, 'scrollTop', {
          get: () => st,
          set: (v: number) => {
            if (st === 0) {
              st = v;
              const sec = virtDom.document.getElementById('sp-virt-sec')!;
              sec.innerHTML =
                '<div id="grid-page-2" role="grid"><article><a href="/show/showBBBBBBBB5678">Show B</a></article></div>';
            }
          },
        });
        const virtRes = await runSpDomR16('', virtDom.document);
        expect(virtRes.invalidDocument).toBe(false);
        expect(virtRes.entries.map((e) => e.title)).toEqual(['Show A', 'Show B']);
      }

      // (e) At the 250-show cap, independently verified Show A in Container 2 survives invalidation of Container 1!
      {
        const twoFiftyCards = [
          `<article><a href="/show/showAAAAAAAA1234">Show A</a></article>`,
          ...Array.from(
            { length: 249 },
            (_, i) =>
              `<article><a href="/show/showCAP${String(i).padStart(9, '0')}">Cap ${i}</a></article>`
          ),
        ].join('');
        const capDom = parseHTML(`<!doctype html><html><body>
          <main>
            <div id="sp-cap-vp" data-overlayscrollbars-viewport="true">
              <div id="cap-grid-1" data-testid="showsGrid">${twoFiftyCards}</div>
              <section aria-label="Your podcasts">
                <div id="cap-grid-2" role="grid">
                  <article><a href="/show/showAAAAAAAA1234">Show A</a></article>
                </div>
              </section>
            </div>
          </main>
        </body></html>`);
        const vp = capDom.document.getElementById('sp-cap-vp') as unknown as {
          scrollTop: number;
        };
        let st = 0;
        Object.defineProperty(vp, 'scrollTop', {
          get: () => st,
          set: (v: number) => {
            if (st === 0) {
              st = v;
              capDom.document
                .getElementById('cap-grid-1')!
                .setAttribute('data-testid', 'newReleases');
            }
          },
        });
        const capRes = await runSpDomR16('', capDom.document);
        expect(capRes.invalidDocument).toBe(false);
        expect(capRes.entries.map((e) => e.title)).toEqual(['Show A']);
      }
    } finally {
      if (prevVgEnv === undefined) {
        delete process.env.MERIDIAN_VISUAL_GATE_OUT_DIR;
      } else {
        process.env.MERIDIAN_VISUAL_GATE_OUT_DIR = prevVgEnv;
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it('Round 17 regressions: component-aware ..cache & symlinked-parent .. durable isolation (P1-01), YouTube heading controls, <yt-icon>, section <header> & global O(N) .children bound (P1-10-B/P2-01), and Spotify nested grids, trailing wrapper headings, moved live anchors & O(N) inline headings (P1-11-B/P2-02)', async () => {
    const tmpRoot = makeTempDir('meridian-r17-regressions-');
    const prevVgEnv = process.env.MERIDIAN_VISUAL_GATE_OUT_DIR;
    try {
      const { verifyCanonicalDisposableVisualGateDir } = await import(
        '../src/shared/visual-gate-policy.js'
      );
      const workerScriptUrl = url.pathToFileURL(
        path.resolve(
          path.dirname(url.fileURLToPath(import.meta.url)),
          '../dist-electron/core/ledger-worker.js'
        )
      );

      // 1. P1-01: All 6 durable isolation fixtures (including `..cache` descendants, `..cache.sqlite`, and symlinked-parent + `..` aliases)
      process.env.MERIDIAN_VISUAL_GATE_OUT_DIR = path.join(tmpRoot, 'vg-out-r17');
      {
        const createSentinelDispDir = (parentDir: string) => {
          fs.mkdirSync(parentDir, { recursive: true });
          const d = fs.mkdtempSync(path.join(parentDir, 'meridian-visual-gate-ledger-'));
          fs.writeFileSync(
            path.join(d, '.meridian-disposable-visual-gate'),
            'disposable-visual-gate\n',
            { mode: 0o600 }
          );
          return d;
        };

        // (a) Candidate nested beneath durable `..cache` directory MUST be rejected!
        const durWithDotDotCache = path.join(tmpRoot, 'dur-dotdot-parent');
        const dispUnderDotDotCache = createSentinelDispDir(path.join(durWithDotDotCache, '..cache'));
        expect(
          verifyCanonicalDisposableVisualGateDir({
            candidateDir: dispUnderDotDotCache,
            durableRoots: [durWithDotDotCache],
          }).ok
        ).toBe(false);
        const wDotDotDir = new LedgerWorkerClient(
          workerScriptUrl,
          dispUnderDotDotCache,
          'meridian.sqlite',
          { durableUserDataDir: durWithDotDotCache }
        );
        try {
          await expect(wDotDotDir.call('getSettings', {})).rejects.toThrow(
            /Refusing to open|overlaps durable|exited/
          );
        } finally {
          await wDotDotDir.shutdown();
        }
        expect(fs.existsSync(path.join(dispUnderDotDotCache, 'meridian.sqlite'))).toBe(false);

        // (b) Dangling durable alias targeting `..cache.sqlite` inside candidate directory MUST be rejected with 0 bytes created!
        const durDotDotFile = path.join(tmpRoot, 'dur-dotdot-file');
        fs.mkdirSync(path.join(durDotDotFile, 'ledger'), { recursive: true });
        const dispDotDotFile = createSentinelDispDir(path.join(tmpRoot, 'disp-dotdot-file-holder'));
        const targetDotDotSqlite = path.join(dispDotDotFile, '..cache.sqlite');
        fs.symlinkSync(
          targetDotDotSqlite,
          path.join(durDotDotFile, 'ledger', 'meridian.sqlite')
        );
        expect(
          verifyCanonicalDisposableVisualGateDir({
            candidateDir: dispDotDotFile,
            dbFilename: '..cache.sqlite',
            durableRoots: [durDotDotFile],
          }).ok
        ).toBe(false);
        const wDotDotFile = new LedgerWorkerClient(
          workerScriptUrl,
          dispDotDotFile,
          '..cache.sqlite',
          { durableUserDataDir: durDotDotFile }
        );
        try {
          await expect(wDotDotFile.call('getSettings', {})).rejects.toThrow(
            /Refusing to open|points into disposable|exited/
          );
        } finally {
          await wDotDotFile.shutdown();
        }
        expect(fs.existsSync(targetDotDotSqlite)).toBe(false);

        // (c) Dangling AND existing durable aliases traversing a symlinked directory followed by `..` MUST follow POSIX kernel order!
        const realArena = path.join(tmpRoot, 'real-arena', 'deep');
        const realSub = path.join(realArena, 'sub');
        fs.mkdirSync(realSub, { recursive: true });
        const dispViaSymParent = createSentinelDispDir(realArena);
        const dispBaseName = path.basename(dispViaSymParent);

        const durSymParent = path.join(tmpRoot, 'dur-sym-parent');
        fs.mkdirSync(path.join(durSymParent, 'ledger'), { recursive: true });
        // `durSymParent/sym_hop` -> `realArena/sub`, so `../sym_hop/../<dispBaseName>/meridian.sqlite` resolves in kernel order
        // to `realArena/<dispBaseName>/meridian.sqlite` (whereas lexical `path.resolve` before symlink expansion resolves to `durSymParent/<dispBaseName>/meridian.sqlite`!)
        fs.symlinkSync(realSub, path.join(durSymParent, 'sym_hop'));
        fs.symlinkSync(
          `../sym_hop/../${dispBaseName}/meridian.sqlite`,
          path.join(durSymParent, 'ledger', 'meridian.sqlite')
        );

        // Dangling check (before target DB exists):
        expect(
          verifyCanonicalDisposableVisualGateDir({
            candidateDir: dispViaSymParent,
            durableRoots: [durSymParent],
          }).ok
        ).toBe(false);
        const wDanglingSymParent = new LedgerWorkerClient(
          workerScriptUrl,
          dispViaSymParent,
          'meridian.sqlite',
          { durableUserDataDir: durSymParent }
        );
        try {
          await expect(wDanglingSymParent.call('getSettings', {})).rejects.toThrow(
            /Refusing to open|points into disposable|exited/
          );
        } finally {
          await wDanglingSymParent.shutdown();
        }
        expect(fs.existsSync(path.join(dispViaSymParent, 'meridian.sqlite'))).toBe(false);

        // Existing check (after pre-existing sentinel SQLite file is placed at target) + startup directory selector verification:
        const existingTargetDb = path.join(dispViaSymParent, 'meridian.sqlite');
        const seedDb = new DatabaseSync(existingTargetDb);
        seedDb.exec('CREATE TABLE keep_untouched (id INTEGER PRIMARY KEY);');
        seedDb.close();
        expect(
          verifyCanonicalDisposableVisualGateDir({
            candidateDir: dispViaSymParent,
            durableRoots: [durSymParent],
          }).ok
        ).toBe(false);

        {
          const { resolveWorkbenchLedgerDataDir } = await import(
            '../src/shared/visual-gate-policy.js'
          );
          const safeTmpArena = path.join(tmpRoot, 'safe-auto-alloc-tmp');
          fs.mkdirSync(safeTmpArena, { recursive: true });

          // Startup selector MUST reject envDataDir nested under `..cache` and allocate a fresh isolated disposable dir!
          const selDotDot = resolveWorkbenchLedgerDataDir({
            envDataDir: dispUnderDotDotCache,
            visualGateOutDir: path.join(tmpRoot, 'vg-out-r17'),
            userDataDir: durWithDotDotCache,
            tmpBaseDir: safeTmpArena,
          });
          expect(selDotDot.dataDir).not.toBe(dispUnderDotDotCache);
          expect(Boolean(selDotDot.autoAllocatedVisualGateDir)).toBe(true);

          // Startup selector MUST also reject envDataDir targeted by a symlinked-parent + `..` durable alias!
          const selSymParent = resolveWorkbenchLedgerDataDir({
            envDataDir: dispViaSymParent,
            visualGateOutDir: path.join(tmpRoot, 'vg-out-r17'),
            userDataDir: durSymParent,
            tmpBaseDir: safeTmpArena,
          });
          expect(selSymParent.dataDir).not.toBe(dispViaSymParent);
          expect(Boolean(selSymParent.autoAllocatedVisualGateDir)).toBe(true);
        }
      }

      // 2. P1-10-B & P2-01: YouTube headings with auxiliary <button>/<a>, <yt-icon> decorative custom siblings,
      //    <section><header><h2>Recommended</h2></header>...</section>, E2E syncYouTubeSubscriptions check,
      //    and 320 nested <div id="title"> heading candidates with global Element.prototype .children instrumentation!
      const execYtDomR17 = async (innerMainHtml: string, customDoc?: Document) => {
        const doc =
          customDoc ??
          parseHTML(`<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
            <ytd-app>
              <ytd-page-manager>
                <ytd-browse page-subtype="channels">
                  <ytd-section-list-renderer>
                    ${innerMainHtml}
                  </ytd-section-list-renderer>
                </ytd-browse>
              </ytd-page-manager>
            </ytd-app>
          </body></html>`).document;
        const runner = staticDomReader(
          'location',
          'document',
          'window',
          `return (${STATIC_YOUTUBE_CHANNELS_DOM_READER_JS.trim().replace(/;$/, '')});`
        );
        return runner(
          { origin: 'https://www.youtube.com', pathname: '/feed/channels' },
          doc,
          { ytcfg: { get: (k: string) => (k === 'LOGGED_IN' ? true : undefined) } }
        ) as Promise<{
          signedOut: boolean;
          exclusionBudgetExhausted?: boolean;
          entries: Array<{ channelId: string; title: string }>;
          excludedChannelIds?: string[];
        }>;
      };

      // Positive headings containing auxiliary <button> or <a> controls MUST import!
      for (const posHtml of [
        '<h2>Subscriptions</h2>',
        '<h2>Subscriptions<button>Manage</button></h2>',
        '<h2>Subscriptions<a href="/feed/channels">More</a></h2>',
      ]) {
        const res = await execYtDomR17(`
          ${posHtml}
          <ytd-channel-renderer>
            <a href="/channel/UC1212121212121212121212"><span id="text">Valid Sub</span></a>
            <div id="subscribe-button"><button aria-pressed="true" aria-label="Subscribed">Subscribed</button></div>
          </ytd-channel-renderer>
        `);
        expect(res.entries.map((e) => e.channelId), posHtml).toEqual([
          'UC1212121212121212121212',
        ]);
      }

      // Negative headings followed by <yt-icon></yt-icon> OR inside section-local <header> MUST exclude!
      for (const negSectionHtml of [
        `<h2>Recommended</h2><yt-icon></yt-icon>
         <ytd-channel-renderer><a href="/channel/UC3434343434343434343434"><span id="text">Promo Icon</span></a></ytd-channel-renderer>`,
        `<section><header><h2>Recommended</h2></header>
         <ytd-channel-renderer><a href="/channel/UC3434343434343434343434"><span id="text">Promo Header</span></a></ytd-channel-renderer></section>`,
      ]) {
        const res = await execYtDomR17(negSectionHtml);
        expect(res.entries, negSectionHtml).toEqual([]);
        expect(res.excludedChannelIds, negSectionHtml).toContain('UC3434343434343434343434');
      }

      // End-to-end syncYouTubeSubscriptions + production in-memory LedgerWorkerClient verification
      {
        const ytWorker = new LedgerWorkerClient(
          workerScriptUrl,
          path.join(tmpRoot, 'yt-r17-mem'),
          ':memory:'
        );
        try {
          const combinedHtml = `<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
            <ytd-browse page-subtype="channels">
              <ytd-section-list-renderer>
                <h2>Subscriptions<button>Manage</button></h2>
                <ytd-channel-renderer>
                  <a href="/channel/UC5555555555555555555555"><span id="text">Managed Sub</span></a>
                  <div id="subscribe-button"><button aria-pressed="true">Subscribed</button></div>
                </ytd-channel-renderer>
                <h2>Recommended</h2><yt-icon></yt-icon>
                <ytd-channel-renderer>
                  <a href="/channel/UC6666666666666666666666"><span id="text">Icon Promo</span></a>
                </ytd-channel-renderer>
                <section>
                  <header><h2>Recommended</h2></header>
                  <ytd-channel-renderer>
                    <a href="/channel/UC7777777777777777777777"><span id="text">Header Promo</span></a>
                  </ytd-channel-renderer>
                </section>
              </ytd-section-list-renderer>
            </ytd-browse>
          </body></html>`;
          const rep = await syncYouTubeSubscriptions(
            {
              mediaSession: {
                fetch: async (reqUrl: string) => {
                  if (reqUrl.includes('/feeds/videos.xml')) {
                    return new Response(
                      '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Managed Sub</title></feed>',
                      { status: 200 }
                    );
                  }
                  return new Response(combinedHtml, { status: 200 });
                },
              } as never,
              mediaView: { webContents: {} } as never,
              safeLoadMediaURL: async () => ({}) as never,
              withBackgroundMediaDocument: async (_url, fn) =>
                fn({
                  getURL: () => 'https://www.youtube.com/feed/channels',
                  executeJavaScript: async (script: string) => {
                    const parsed = parseHTML(combinedHtml);
                    const runner = staticDomReader(
                      'location',
                      'document',
                      'window',
                      `return (${script.trim().replace(/;$/, '')});`
                    );
                    return runner(
                      { origin: 'https://www.youtube.com', pathname: '/feed/channels' },
                      parsed.document,
                      { ytcfg: { get: (k: string) => (k === 'LOGGED_IN' ? true : undefined) } }
                    );
                  },
                } as never),
            },
            ytWorker
          );
          expect(rep.imported).toBe(1);
          const stored = await ytWorker.call<Array<{ platform: string; canonicalHandle: string }>>(
            'listSources',
            {}
          );
          expect(stored.filter((s) => s.platform === 'youtube').map((s) => s.canonicalHandle)).toEqual([
            'channel:UC5555555555555555555555',
          ]);
        } finally {
          await ytWorker.shutdown();
        }
      }

      // P2-01: 320 nested `<div id="title">` heading candidates wrapping a valid renderer -> global `.children` getter check!
      {
        const depth = 320;
        const openTags = '<div id="title">'.repeat(depth);
        const closeTags = '</div>'.repeat(depth);
        const nestedDom = parseHTML(`<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer>
              <h2>Subscriptions</h2>
              ${openTags}
                <ytd-channel-renderer>
                  <a href="/channel/UC8888888888888888888888"><span id="text">Deep Nested Sub</span></a>
                  <div id="subscribe-button"><button aria-pressed="true">Subscribed</button></div>
                </ytd-channel-renderer>
              ${closeTags}
            </ytd-section-list-renderer>
          </ytd-browse>
        </body></html>`);

        const sampleEl = nestedDom.document.querySelector('div')!;
        let childrenProto: object | null = Object.getPrototypeOf(sampleEl);
        let childrenDesc: PropertyDescriptor | undefined;
        while (childrenProto && !childrenDesc) {
          const d = Object.getOwnPropertyDescriptor(childrenProto, 'children');
          if (d?.get) {
            childrenDesc = d;
            break;
          }
          childrenProto = Object.getPrototypeOf(childrenProto);
        }
        expect(Boolean(childrenProto && childrenDesc?.get)).toBe(true);

        let globalChildrenReads = 0;
        Object.defineProperty(childrenProto!, 'children', {
          configurable: true,
          get(this: Element) {
            globalChildrenReads += 1;
            return childrenDesc!.get!.call(this);
          },
        });
        try {
          const scroller = nestedDom.document.documentElement as unknown as { scrollTop: number };
          let st = 0;
          Object.defineProperty(scroller, 'scrollTop', {
            get: () => st,
            set: (v: number) => {
              if (st === 0) st = v;
            },
          });
          const deepRes = await execYtDomR17('', nestedDom.document);
          expect(deepRes.exclusionBudgetExhausted).toBe(false);
          expect(deepRes.entries.map((e) => e.channelId)).toEqual(['UC8888888888888888888888']);
          // ~335 elements x 3 harvests (initial + 1 moved scroll + 1 stationary break) ~= 1,005 reads (vs ~100,000 quadratic!)
          expect(globalChildrenReads).toBeLessThan(2500);
        } finally {
          Object.defineProperty(childrenProto!, 'children', childrenDesc!);
        }
      }

      // 3. P1-11-B & P2-02: Spotify nested grids, trailing unconsumed heading in neutral wrapper,
      //    connected anchor reparenting vs virtualized disconnection, and 500-card O(N) inline heading check!
      const runSpDomR17 = async (bodyHtml: string, customDoc?: Document) => {
        const doc = customDoc ?? parseHTML(`<!doctype html><html><body>${bodyHtml}</body></html>`).document;
        const runner = staticDomReader(
          'location',
          'document',
          `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
        );
        return runner(
          { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
          doc
        ) as Promise<{
          signedOut: boolean;
          invalidDocument?: boolean;
          entries: Array<{ showId: string; title: string; publisher: string }>;
        }>;
      };

      // (a) Nested promotional `showsGrid` inside an outer saved `showsGrid` MUST exclude Promo (including via syncSpotifySavedPodcasts)!
      {
        const nestedGridHtml = `
          <main>
            <div data-testid="showsGrid">
              <article><a href="/show/show000000000001">Saved</a></article>
              <h2>Recommended</h2>
              <div data-testid="showsGrid">
                <article><a href="/show/show000000000002">Promo</a></article>
              </div>
            </div>
          </main>
        `;
        const nestedRes = await runSpDomR17(nestedGridHtml);
        expect(nestedRes.entries.map((e) => e.title)).toEqual(['Saved']);

        let importedPayload: unknown = null;
        await syncSpotifySavedPodcasts(
          {
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://open.spotify.com/collection/podcasts',
                executeJavaScript: async (script: string) => {
                  const parsed = parseHTML(`<!doctype html><html><body>${nestedGridHtml}</body></html>`);
                  const runner = staticDomReader(
                    'location',
                    'document',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return runner(
                    { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                    parsed.document
                  );
                },
              } as never),
          },
          {
            call: async (_method: string, payload: unknown) => {
              importedPayload = payload;
              return {
                platform: 'spotify',
                authenticated: true,
                imported: 1,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(
          ((importedPayload as { entries: Array<{ title: string }> })?.entries ?? []).map(
            (e) => e.title
          )
        ).toEqual(['Saved']);
      }

      // (b) Neutral wrapper containing a saved grid followed by a trailing unconsumed recommendation heading MUST exclude following grid!
      {
        const trailingWrapperHeadingRes = await runSpDomR17(`
          <main>
            <div>
              <h2>Your Podcasts</h2>
              <div role="grid">
                <article><a href="/show/show111111111111">Saved In Wrapper</a></article>
              </div>
              <h2>Recommended</h2>
            </div>
            <div role="grid">
              <article><a href="/show/show222222222222">Promo After Wrapper</a></article>
            </div>
          </main>
        `);
        expect(trailingWrapperHeadingRes.entries.map((e) => e.title)).toEqual(['Saved In Wrapper']);
      }

      // (c) Moving a live saved anchor into a live promotional container MUST revoke it, while genuinely disconnected virtualized anchors stay preserved!
      {
        const moveDom = parseHTML(`<!doctype html><html><body>
          <main>
            <div id="sp-move-vp" data-overlayscrollbars-viewport="true">
              <section aria-label="Your Podcasts">
                <div id="saved-g" role="grid">
                  <article id="card-virt"><a id="a-virt" href="/show/showVIRT00000001">Virtualized Saved</a></article>
                  <article id="card-move"><a id="a-move" href="/show/showMOVE00000002">Reparented To Promo</a></article>
                </div>
              </section>
              <section aria-label="Recommended">
                <div id="promo-g" role="grid"></div>
              </section>
            </div>
          </main>
        </body></html>`);
        const vp = moveDom.document.getElementById('sp-move-vp') as unknown as { scrollTop: number };
        let st = 0;
        Object.defineProperty(vp, 'scrollTop', {
          get: () => st,
          set: (v: number) => {
            if (st === 0) {
              st = v;
              // Unmount `card-virt` (virtualized scroll) AND reparent live `card-move` into `promo-g`!
              moveDom.document.getElementById('card-virt')!.remove();
              const movedCard = moveDom.document.getElementById('card-move')!;
              moveDom.document.getElementById('promo-g')!.appendChild(movedCard);
            }
          },
        });
        const moveRes = await runSpDomR17('', moveDom.document);
        expect(moveRes.entries.map((e) => e.title)).toEqual(['Virtualized Saved']);
      }

      // (d) P2-02: 500 show cards with inline heading inside a saved grid -> 0 `.previousElementSibling` reads!
      {
        const cards500 = Array.from(
          { length: 500 },
          (_, i) =>
            `<article><a href="/show/showCARD${String(i).padStart(8, '0')}">Podcast ${i}</a></article>`
        ).join('');
        const perfDom = parseHTML(`<!doctype html><html><body>
          <main>
            <div data-testid="showsGrid">
              ${cards500.slice(0, cards500.length / 2)}
              <h3>Recommended For You</h3>
              ${cards500.slice(cards500.length / 2)}
            </div>
          </main>
        </body></html>`);

        const sampleCard = perfDom.document.querySelector('article')!;
        let prevSibProto: object | null = Object.getPrototypeOf(sampleCard);
        let prevSibDesc: PropertyDescriptor | undefined;
        while (prevSibProto && !prevSibDesc) {
          const d = Object.getOwnPropertyDescriptor(prevSibProto, 'previousElementSibling');
          if (d?.get) {
            prevSibDesc = d;
            break;
          }
          prevSibProto = Object.getPrototypeOf(prevSibProto);
        }
        expect(Boolean(prevSibProto && prevSibDesc?.get)).toBe(true);

        let prevSiblingReads = 0;
        Object.defineProperty(prevSibProto!, 'previousElementSibling', {
          configurable: true,
          get(this: Element) {
            prevSiblingReads += 1;
            return prevSibDesc!.get!.call(this);
          },
        });
        try {
          const perfRes = await runSpDomR17('', perfDom.document);
          expect(perfRes.entries.length).toBe(250);
          expect(perfRes.entries[0]?.title).toBe('Podcast 0');
          expect(perfRes.entries[249]?.title).toBe('Podcast 249');
          expect(prevSiblingReads).toBe(0);
        } finally {
          Object.defineProperty(prevSibProto!, 'previousElementSibling', prevSibDesc!);
        }
      }
    } finally {
      if (prevVgEnv === undefined) {
        delete process.env.MERIDIAN_VISUAL_GATE_OUT_DIR;
      } else {
        process.env.MERIDIAN_VISUAL_GATE_OUT_DIR = prevVgEnv;
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it('Round 18 regressions: nested pdfs/ symlink & O_NOFOLLOW fixture isolation + native realpath parity (P1-01/P2-04), YouTube linked recommendation headings, cached aria-labelledby & 400-cap truncation (P1-10-B/P2-01/P2-05), and Spotify section <header>, unmounted-grid moved-anchor revocation, memoized wrapper headings & 250-cap truncation (P1-11-B/P2-02/P2-05)', async () => {
    const tmpRoot = makeTempDir('meridian-r18-regressions-');
    const prevVgEnv = process.env.MERIDIAN_VISUAL_GATE_OUT_DIR;
    try {
      const {
        resolveWorkbenchLedgerDataDir,
        verifyCanonicalDisposableVisualGateDir,
        writeDisposableVisualGateFixtureFileSync,
      } = await import('../src/shared/visual-gate-policy.js');
      const workerScriptUrl = url.pathToFileURL(
        path.resolve(
          path.dirname(url.fileURLToPath(import.meta.url)),
          '../dist-electron/core/ledger-worker.js'
        )
      );
      process.env.MERIDIAN_VISUAL_GATE_OUT_DIR = path.join(tmpRoot, 'vg-out-r18');

      // 1. P1-01 & P2-04: Nested `pdfs/` symlink/hardlink rejection + O_NOFOLLOW fixture write protection + Electron 40 native realpath parity
      {
        const durRoot = path.join(tmpRoot, 'durable-r18');
        fs.mkdirSync(path.join(durRoot, 'ledger', 'pdfs'), { recursive: true });
        const durablePdfSentinelPath = path.join(durRoot, 'ledger', 'pdfs', 'precious-paper.pdf');
        const originalSentinelBytes = Buffer.from('DURABLE-PRECIOUS-PDF-BYTES-DO-NOT-TOUCH\n', 'utf8');
        fs.writeFileSync(durablePdfSentinelPath, originalSentinelBytes, { mode: 0o600 });

        const dispWithNestedSymlink = fs.mkdtempSync(
          path.join(tmpRoot, 'meridian-visual-gate-ledger-')
        );
        fs.writeFileSync(
          path.join(dispWithNestedSymlink, '.meridian-disposable-visual-gate'),
          'disposable-visual-gate\n',
          { mode: 0o600 }
        );
        fs.mkdirSync(path.join(dispWithNestedSymlink, 'pdfs'), { recursive: true });
        const nestedFixturePdfTarget = path.join(dispWithNestedSymlink, 'pdfs', 'fixture.pdf');
        fs.symlinkSync(durablePdfSentinelPath, nestedFixturePdfTarget);

        // (a) Candidate containing nested `pdfs/fixture.pdf` symlink MUST be rejected across policy, startup selector, worker, and fixture writer!
        const polCheck = verifyCanonicalDisposableVisualGateDir({
          candidateDir: dispWithNestedSymlink,
          durableRoots: [durRoot],
        });
        expect(polCheck.ok).toBe(false);
        expect(polCheck.reason).toMatch(/symbolic link pdfs\/fixture\.pdf/);

        const safeAutoTmp = path.join(tmpRoot, 'safe-auto-r18');
        fs.mkdirSync(safeAutoTmp, { recursive: true });
        const startupSel = resolveWorkbenchLedgerDataDir({
          envDataDir: dispWithNestedSymlink,
          visualGateOutDir: path.join(tmpRoot, 'vg-out-r18'),
          userDataDir: durRoot,
          tmpBaseDir: safeAutoTmp,
        });
        expect(startupSel.dataDir).not.toBe(dispWithNestedSymlink);

        const nestedSymlinkWorker = new LedgerWorkerClient(
          workerScriptUrl,
          dispWithNestedSymlink,
          'meridian.sqlite',
          { durableUserDataDir: durRoot }
        );
        try {
          await expect(nestedSymlinkWorker.call('getSettings', {})).rejects.toThrow(
            /Refusing to open|symbolic link|exited/
          );
        } finally {
          await nestedSymlinkWorker.shutdown();
        }

        expect(() =>
          writeDisposableVisualGateFixtureFileSync({
            targetPath: nestedFixturePdfTarget,
            content: Buffer.from('%PDF-1.4\nOVERWRITE-ATTEMPT\n', 'utf8'),
            disposableRootDir: dispWithNestedSymlink,
            durableRoots: [durRoot],
          })
        ).toThrow(/Refusing to write/);
        expect(fs.readFileSync(durablePdfSentinelPath).equals(originalSentinelBytes)).toBe(true);

        // (b) Even if a clean disposable directory is verified first and a symlink OR hardlink is planted inside `pdfs/` right before fixture write,
        //     `writeDisposableVisualGateFixtureFileSync` MUST refuse and leave durable bytes byte-for-byte unchanged!
        const cleanDisp = fs.mkdtempSync(path.join(tmpRoot, 'meridian-visual-gate-ledger-'));
        fs.writeFileSync(
          path.join(cleanDisp, '.meridian-disposable-visual-gate'),
          'disposable-visual-gate\n',
          { mode: 0o600 }
        );
        fs.mkdirSync(path.join(cleanDisp, 'pdfs'), { recursive: true });
        const validFixturePath = path.join(cleanDisp, 'pdfs', 'valid.pdf');
        writeDisposableVisualGateFixtureFileSync({
          targetPath: validFixturePath,
          content: Buffer.from('%PDF-1.4\nCLEAN\n', 'utf8'),
          disposableRootDir: cleanDisp,
          durableRoots: [durRoot],
        });
        expect(fs.readFileSync(validFixturePath, 'utf8')).toContain('%PDF-1.4');

        const hardlinkAttackPath = path.join(cleanDisp, 'pdfs', 'hardlinked.pdf');
        fs.linkSync(durablePdfSentinelPath, hardlinkAttackPath);
        expect(() =>
          writeDisposableVisualGateFixtureFileSync({
            targetPath: hardlinkAttackPath,
            content: Buffer.from('CORRUPTED\n', 'utf8'),
            disposableRootDir: cleanDisp,
            durableRoots: [durRoot],
          })
        ).toThrow(/Refusing to write|hardlinked/);
        expect(fs.readFileSync(durablePdfSentinelPath).equals(originalSentinelBytes)).toBe(true);

        // (c) P2-04: Candidate path traversing `sym_dir/..` with valid disposable directories at BOTH lexical and kernel destinations
        //     MUST open ONLY the kernel-resolved destination (leaving the lexical destination untouched)!
        const lexicalHolder = path.join(tmpRoot, 'lexical-holder');
        const kernelHolder = path.join(tmpRoot, 'kernel-holder', 'deep');
        const kernelSub = path.join(kernelHolder, 'sub');
        fs.mkdirSync(lexicalHolder, { recursive: true });
        fs.mkdirSync(kernelSub, { recursive: true });

        const sharedDispName = 'meridian-visual-gate-ledger-dual-dest';
        const lexicalDispDir = path.join(lexicalHolder, sharedDispName);
        const kernelDispDir = path.join(kernelHolder, sharedDispName);
        for (const d of [lexicalDispDir, kernelDispDir]) {
          fs.mkdirSync(d, { recursive: true });
          fs.writeFileSync(
            path.join(d, '.meridian-disposable-visual-gate'),
            'disposable-visual-gate\n',
            { mode: 0o600 }
          );
        }
        fs.symlinkSync(kernelSub, path.join(lexicalHolder, 'sym_hop'));
        // Unnormalized candidate path: `<lexicalHolder>/sym_hop/../<sharedDispName>`
        // - Lexical `path.resolve`: `lexicalDispDir`
        // - Kernel / POSIX component walk: `kernelDispDir`
        const unnormalizedCandidate = `${lexicalHolder}/sym_hop/../${sharedDispName}`;
        const dualVerify = verifyCanonicalDisposableVisualGateDir({
          candidateDir: unnormalizedCandidate,
          durableRoots: [durRoot],
        });
        expect(dualVerify.ok).toBe(true);
        expect(dualVerify.canonicalDir).toBe(fs.realpathSync.native(kernelDispDir));

        const dualWorker = new LedgerWorkerClient(
          workerScriptUrl,
          unnormalizedCandidate,
          'meridian.sqlite',
          { durableUserDataDir: durRoot }
        );
        try {
          const st = await dualWorker.call<{ workbench: { theme: string } }>('getSettings', {});
          expect(st.workbench.theme).toBe('dark');
        } finally {
          await dualWorker.shutdown();
        }
        expect(fs.existsSync(path.join(kernelDispDir, 'meridian.sqlite'))).toBe(true);
        expect(fs.existsSync(path.join(lexicalDispDir, 'meridian.sqlite'))).toBe(false);
      }

      // 2. P1-10-B, P2-01 & P2-05: YouTube linked recommendation phrases, cached aria-labelledby with nested <button>,
      //    0 repeated textContent reads on 500 aria-labelledby consumers, and 401 -> 400 truncation disclosure!
      {
        const combinedYtHtml = `<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer>
              <h2><a href="/feed/recommended">Recommended</a> Channels</h2>
              <ytd-channel-renderer>
                <a href="/channel/UC1000000000000000000001"><span id="text">Linked Rec 1</span></a>
              </ytd-channel-renderer>
              <h2>Channels <a href="/feed/recommended">recommended for you</a></h2>
              <ytd-channel-renderer>
                <a href="/channel/UC1000000000000000000002"><span id="text">Linked Rec 2</span></a>
              </ytd-channel-renderer>
              <div id="aria-subs-hdr">Subscriptions<button>Manage</button></div>
              <section aria-labelledby="aria-subs-hdr">
                <ytd-channel-renderer>
                  <a href="/channel/UC1000000000000000000003"><span id="text">ARIA Managed Sub</span></a>
                  <div id="subscribe-button"><button aria-pressed="true">Subscribed</button></div>
                </ytd-channel-renderer>
              </section>
            </ytd-section-list-renderer>
          </ytd-browse>
        </body></html>`;

        const ytWorker = new LedgerWorkerClient(
          workerScriptUrl,
          path.join(tmpRoot, 'yt-r18-mem'),
          ':memory:'
        );
        try {
          const rep = await syncYouTubeSubscriptions(
            {
              mediaSession: {
                fetch: async (reqUrl: string) => {
                  if (reqUrl.includes('/feeds/videos.xml')) {
                    return new Response(
                      '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>ARIA Managed Sub</title></feed>',
                      { status: 200 }
                    );
                  }
                  return new Response(combinedYtHtml, { status: 200 });
                },
              } as never,
              mediaView: { webContents: {} } as never,
              safeLoadMediaURL: async () => ({}) as never,
              withBackgroundMediaDocument: async (_url, fn) =>
                fn({
                  getURL: () => 'https://www.youtube.com/feed/channels',
                  executeJavaScript: async (script: string) => {
                    const parsed = parseHTML(combinedYtHtml);
                    const runner = staticDomReader(
                      'location',
                      'document',
                      'window',
                      `return (${script.trim().replace(/;$/, '')});`
                    );
                    return runner(
                      { origin: 'https://www.youtube.com', pathname: '/feed/channels' },
                      parsed.document,
                      { ytcfg: { get: (k: string) => (k === 'LOGGED_IN' ? true : undefined) } }
                    );
                  },
                } as never),
            },
            ytWorker
          );
          expect(rep.imported).toBe(1);
          const stored = await ytWorker.call<Array<{ platform: string; canonicalHandle: string }>>(
            'listSources',
            {}
          );
          expect(
            stored.filter((s) => s.platform === 'youtube').map((s) => s.canonicalHandle)
          ).toEqual(['channel:UC1000000000000000000003']);
        } finally {
          await ytWorker.shutdown();
        }

        // P2-01: Shared heading with 500 descendant spans referenced by 500 `<section aria-labelledby="shared-h">` -> 0 `.textContent` reads on `#shared-h`!
        const spans500 = `${'<span></span>'.repeat(499)}<span>Subscriptions</span>`;
        const sections500 = Array.from(
          { length: 500 },
          (_, i) => `<section aria-labelledby="shared-h" data-idx="${i}"></section>`
        ).join('');
        const ariaPerfDom = parseHTML(`<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer>
              <div id="shared-h">${spans500}</div>
              ${sections500}
              <section aria-labelledby="shared-h">
                <ytd-channel-renderer>
                  <a href="/channel/UC1000000000000000000999"><span id="text">Aria Perf Sub</span></a>
                  <div id="subscribe-button"><button aria-pressed="true">Subscribed</button></div>
                </ytd-channel-renderer>
              </section>
            </ytd-section-list-renderer>
          </ytd-browse>
        </body></html>`);

        const sharedH = ariaPerfDom.document.getElementById('shared-h')!;
        let tcProto: object | null = Object.getPrototypeOf(sharedH);
        let tcDesc: PropertyDescriptor | undefined;
        while (tcProto && !tcDesc) {
          const d = Object.getOwnPropertyDescriptor(tcProto, 'textContent');
          if (d?.get) {
            tcDesc = d;
            break;
          }
          tcProto = Object.getPrototypeOf(tcProto);
        }
        expect(Boolean(tcProto && tcDesc?.get)).toBe(true);
        let sharedHeadingTextContentReads = 0;
        Object.defineProperty(sharedH, 'textContent', {
          configurable: true,
          get() {
            sharedHeadingTextContentReads += 1;
            return tcDesc!.get!.call(sharedH);
          },
        });
        const ytRunner = staticDomReader(
          'location',
          'document',
          'window',
          `return (${STATIC_YOUTUBE_CHANNELS_DOM_READER_JS.trim().replace(/;$/, '')});`
        );
        const ariaPerfRes = (await ytRunner(
          { origin: 'https://www.youtube.com', pathname: '/feed/channels' },
          ariaPerfDom.document,
          { ytcfg: { get: (k: string) => (k === 'LOGGED_IN' ? true : undefined) } }
        )) as {
          exclusionBudgetExhausted?: boolean;
          entries: Array<{ channelId: string }>;
        };
        expect(ariaPerfRes.exclusionBudgetExhausted).toBe(false);
        expect(ariaPerfRes.entries.map((e) => e.channelId)).toEqual([
          'UC1000000000000000000999',
        ]);
        expect(sharedHeadingTextContentReads).toBe(0);

        // P2-05: 401 eligible YouTube DOM entries -> forwards 400, reports `skipped >= 1` and truncation warning!
        const channels401 = Array.from(
          { length: 401 },
          (_, i) => `
            <ytd-channel-renderer>
              <a href="/channel/UC4010000000000000${String(i).padStart(6, '0')}"><span id="text">Sub ${i}</span></a>
              <div id="subscribe-button"><button aria-pressed="true">Subscribed</button></div>
            </ytd-channel-renderer>`
        ).join('');
        const html401 = `<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer>
              <h2>Subscriptions</h2>
              ${channels401}
            </ytd-section-list-renderer>
          </ytd-browse>
        </body></html>`;
        let forwardedYtCount = 0;
        const ytCapRep = await syncYouTubeSubscriptions(
          {
            mediaSession: {
              fetch: async () => new Response(html401, { status: 200 }),
            } as never,
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://www.youtube.com/feed/channels',
                executeJavaScript: async (script: string) => {
                  const parsed = parseHTML(html401);
                  const r = staticDomReader(
                    'location',
                    'document',
                    'window',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://www.youtube.com', pathname: '/feed/channels' },
                    parsed.document,
                    { ytcfg: { get: (k: string) => (k === 'LOGGED_IN' ? true : undefined) } }
                  );
                },
              } as never),
          },
          {
            call: async (_m: string, payload: unknown) => {
              forwardedYtCount = ((payload as { entries: unknown[] })?.entries ?? []).length;
              return {
                platform: 'youtube',
                authenticated: true,
                imported: forwardedYtCount,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(forwardedYtCount).toBe(400);
        expect(ytCapRep.skipped).toBe(1);
        expect(ytCapRep.warnings.some((w) => w.includes('Takeout'))).toBe(true);
      }

      // 3. P1-11-B, P2-02 & P2-05: Spotify section `<header><h2>Recommended</h2></header>`, unmounted-grid moved-anchor revocation,
      //    memoized neutral wrapper child enumeration, and 251 -> 250 truncation disclosure!
      {
        const spRunner = staticDomReader(
          'location',
          'document',
          `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
        );

        // (a) `<header><h2>Recommended</h2></header>` preceding `showsGrid` MUST exclude, while `<header><h2>Your Podcasts</h2></header>` imports!
        const headerDom = parseHTML(`<!doctype html><html><body>
          <main>
            <section>
              <header><h2>Your Podcasts<button>Sort</button></h2></header>
              <div role="grid">
                <article><a href="/show/showHDRSAVED0001">Header Saved</a></article>
              </div>
            </section>
            <section>
              <header><h2>Recommended</h2></header>
              <div data-testid="showsGrid">
                <article><a href="/show/showHDRPROMO0002">Header Promo</a></article>
              </div>
            </section>
          </main>
        </body></html>`);
        const headerRes = (await spRunner(
          { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
          headerDom.document
        )) as { entries: Array<{ title: string }> };
        expect(headerRes.entries.map((e) => e.title)).toEqual(['Header Saved']);

        // (b) Saved grid unmounts during virtualization AND one of its cards moves into a mounted promotional grid -> moved card MUST be revoked!
        const unmountMoveDom = parseHTML(`<!doctype html><html><body>
          <main>
            <div id="sp-um-vp" data-overlayscrollbars-viewport="true">
              <div id="saved-um-grid" data-testid="showsGrid">
                <article id="card-stay-unmounted"><a href="/show/showUNMOUNTED001">Genuine Unmounted Saved</a></article>
                <article id="card-move-to-promo"><a href="/show/showMOVEDPROMO02">Moved After Grid Unmount</a></article>
              </div>
              <section aria-label="Recommended">
                <div id="mounted-promo-grid" role="grid"></div>
              </section>
            </div>
          </main>
        </body></html>`);
        const umVp = unmountMoveDom.document.getElementById('sp-um-vp') as unknown as {
          scrollTop: number;
        };
        let umSt = 0;
        Object.defineProperty(umVp, 'scrollTop', {
          get: () => umSt,
          set: (v: number) => {
            if (umSt === 0) {
              umSt = v;
              const moved = unmountMoveDom.document.getElementById('card-move-to-promo')!;
              unmountMoveDom.document.getElementById('mounted-promo-grid')!.appendChild(moved);
              // Now unmount the entire originating saved grid!
              unmountMoveDom.document.getElementById('saved-um-grid')!.remove();
            }
          },
        });
        let forwardedSpTitles: string[] = [];
        await syncSpotifySavedPodcasts(
          {
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://open.spotify.com/collection/podcasts',
                executeJavaScript: async () =>
                  spRunner(
                    { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                    unmountMoveDom.document
                  ),
              } as never),
          },
          {
            call: async (_m: string, payload: unknown) => {
              forwardedSpTitles = (
                (payload as { entries: Array<{ title: string }> })?.entries ?? []
              ).map((e) => e.title);
              return {
                platform: 'spotify',
                authenticated: true,
                imported: forwardedSpTitles.length,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(forwardedSpTitles).toEqual(['Genuine Unmounted Saved']);

        // (c) P2-02 & P2-05: 500 show cards under a shared neutral wrapper inside `showsGrid` -> O(1) `.children` reads on wrapper AND 251+ truncation report!
        const cards251 = Array.from(
          { length: 251 },
          (_, i) =>
            `<article><a href="/show/showWRAP${String(i).padStart(8, '0')}">Wrapped Show ${i}</a></article>`
        ).join('');
        const wrapPerfDom = parseHTML(`<!doctype html><html><body>
          <main>
            <div data-testid="showsGrid">
              <div id="shared-neutral-wrap">${cards251}</div>
            </div>
          </main>
        </body></html>`);
        const sharedWrap = wrapPerfDom.document.getElementById('shared-neutral-wrap')!;
        let wrapChProto: object | null = Object.getPrototypeOf(sharedWrap);
        let wrapChDesc: PropertyDescriptor | undefined;
        while (wrapChProto && !wrapChDesc) {
          const d = Object.getOwnPropertyDescriptor(wrapChProto, 'children');
          if (d?.get) {
            wrapChDesc = d;
            break;
          }
          wrapChProto = Object.getPrototypeOf(wrapChProto);
        }
        let sharedWrapChildrenReads = 0;
        Object.defineProperty(sharedWrap, 'children', {
          configurable: true,
          get() {
            sharedWrapChildrenReads += 1;
            return wrapChDesc!.get!.call(sharedWrap);
          },
        });

        let forwardedSpCapCount = 0;
        const spCapRep = await syncSpotifySavedPodcasts(
          {
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://open.spotify.com/collection/podcasts',
                executeJavaScript: async () =>
                  spRunner(
                    { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                    wrapPerfDom.document
                  ),
              } as never),
          },
          {
            call: async (_m: string, payload: unknown) => {
              forwardedSpCapCount = ((payload as { entries: unknown[] })?.entries ?? []).length;
              return {
                platform: 'spotify',
                authenticated: true,
                imported: forwardedSpCapCount,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        // Memoized per harvest (`<= 6` reads across initial + stationary scroll check, vs 251+ quadratic!)
        expect(sharedWrapChildrenReads).toBeLessThanOrEqual(8);
        expect(forwardedSpCapCount).toBe(250);
        expect(spCapRep.skipped).toBe(1);
        expect(spCapRep.warnings.some((w) => w.includes('OPML'))).toBe(true);
      }
    } finally {
      if (prevVgEnv === undefined) {
        delete process.env.MERIDIAN_VISUAL_GATE_OUT_DIR;
      } else {
        process.env.MERIDIAN_VISUAL_GATE_OUT_DIR = prevVgEnv;
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it('Round 19 regressions: zero-O_TRUNC atomic fixture write & hardened removal (P1-01), hidden aria-labelledby roots & anchor/header labels (P1-10-B/P1-11-B/P2-01), mid-scroll SPA route drift rejection (P1-10/11-C), and exact overflow skipped accounting across YouTube, Spotify & Bilibili (P2-03/P2-04)', async () => {
    const tmpRoot = makeTempDir('meridian-r19-regressions-');
    try {
      const {
        removeDisposableVisualGateFixtureFileSync,
        writeDisposableVisualGateFixtureFileSync,
      } = await import('../src/shared/visual-gate-policy.js');

      // 1. P1-01: Zero-`O_TRUNC` atomic fixture write + hardened `removeDisposableVisualGateFixtureFileSync`
      {
        const durRoot = path.join(tmpRoot, 'durable-r19');
        fs.mkdirSync(path.join(durRoot, 'ledger', 'pdfs'), { recursive: true });
        const durablePdfSentinel = path.join(durRoot, 'ledger', 'pdfs', 'precious-r19.pdf');
        const preciousBytes = Buffer.from('%PDF-1.4\nPRECIOUS-DURABLE-R19-DO-NOT-TRUNCATE\n', 'utf8');
        fs.writeFileSync(durablePdfSentinel, preciousBytes, { mode: 0o600 });

        const cleanDisp = fs.mkdtempSync(path.join(tmpRoot, 'meridian-visual-gate-ledger-'));
        fs.writeFileSync(
          path.join(cleanDisp, '.meridian-disposable-visual-gate'),
          'disposable-visual-gate\n',
          { mode: 0o600 }
        );
        fs.mkdirSync(path.join(cleanDisp, 'pdfs'), { recursive: true });

        const hardlinkedTarget = path.join(cleanDisp, 'pdfs', 'hardlinked-r19.pdf');
        fs.linkSync(durablePdfSentinel, hardlinkedTarget);
        const symlinkedTarget = path.join(cleanDisp, 'pdfs', 'symlinked-r19.pdf');
        fs.symlinkSync(durablePdfSentinel, symlinkedTarget);

        const observedOpenFlags: number[] = [];
        const openSpy = vi.spyOn(fs, 'openSync').mockImplementation(((
          p: fs.PathLike,
          flags: fs.OpenMode,
          mode?: fs.Mode
        ) => {
          if (typeof flags === 'number') {
            observedOpenFlags.push(flags);
          }
          return Reflect.apply(openSpy.getMockImplementation() ? fs.openSync : fs.openSync, fs, [
            p,
            flags,
            mode,
          ]);
        }) as typeof fs.openSync);
        // Restore real call-through via wrapped original before testing
        openSpy.mockRestore();

        const origOpenSync = fs.openSync.bind(fs);
        const trackingSpy = vi.spyOn(fs, 'openSync').mockImplementation(((
          p: fs.PathLike,
          flags: fs.OpenMode,
          mode?: fs.Mode
        ) => {
          if (typeof flags === 'number') {
            observedOpenFlags.push(flags);
          }
          return origOpenSync(p, flags, mode);
        }) as typeof fs.openSync);

        try {
          // (a) Attempting to write over a multiply-linked (`nlink = 2`) destination MUST throw BEFORE any truncation
          //     and MUST NEVER pass `O_TRUNC` to `fs.openSync`!
          expect(() =>
            writeDisposableVisualGateFixtureFileSync({
              targetPath: hardlinkedTarget,
              content: Buffer.from('ATTEMPTED-CORRUPTION\n', 'utf8'),
              disposableRootDir: cleanDisp,
              durableRoots: [durRoot],
            })
          ).toThrow(/hardlinked|multiply-linked|Refusing to write/);
          expect(
            observedOpenFlags.every((fl) => (fl & (fs.constants.O_TRUNC ?? 0)) === 0)
          ).toBe(true);
          expect(fs.readFileSync(durablePdfSentinel).equals(preciousBytes)).toBe(true);

          // (b) Clean create + atomic overwrite of a genuine `nlink = 1` fixture file ALSO uses zero `O_TRUNC` calls!
          fs.unlinkSync(hardlinkedTarget);
          fs.unlinkSync(symlinkedTarget);
          const cleanFixture = path.join(cleanDisp, 'pdfs', 'clean-fixture.pdf');
          writeDisposableVisualGateFixtureFileSync({
            targetPath: cleanFixture,
            content: Buffer.from('%PDF-1.4\nV1\n', 'utf8'),
            disposableRootDir: cleanDisp,
            durableRoots: [durRoot],
          });
          writeDisposableVisualGateFixtureFileSync({
            targetPath: cleanFixture,
            content: Buffer.from('%PDF-1.4\nV2-ATOMIC-REPLACE\n', 'utf8'),
            disposableRootDir: cleanDisp,
            durableRoots: [durRoot],
          });
          expect(fs.readFileSync(cleanFixture, 'utf8')).toBe('%PDF-1.4\nV2-ATOMIC-REPLACE\n');
          expect(
            observedOpenFlags.every((fl) => (fl & (fs.constants.O_TRUNC ?? 0)) === 0)
          ).toBe(true);

          // (c) `removeDisposableVisualGateFixtureFileSync` rejects durable-root overlap, hardlinks, and symlinks,
          //     and cleanly removes genuine `nlink = 1` disposable files!
          expect(() =>
            removeDisposableVisualGateFixtureFileSync({
              targetPath: cleanFixture,
              disposableRootDir: cleanDisp,
              durableRoots: [cleanDisp],
            })
          ).toThrow(/unverified directory/);
          expect(fs.existsSync(cleanFixture)).toBe(true);

          fs.linkSync(durablePdfSentinel, hardlinkedTarget);
          expect(() =>
            removeDisposableVisualGateFixtureFileSync({
              targetPath: hardlinkedTarget,
              disposableRootDir: cleanDisp,
              durableRoots: [durRoot],
            })
          ).toThrow(/hardlinked|Refusing to unlink/);
          fs.unlinkSync(hardlinkedTarget);

          fs.symlinkSync(durablePdfSentinel, symlinkedTarget);
          expect(() =>
            removeDisposableVisualGateFixtureFileSync({
              targetPath: symlinkedTarget,
              disposableRootDir: cleanDisp,
              durableRoots: [durRoot],
            })
          ).toThrow(/outside disposable root|symlink|Refusing/);
          fs.unlinkSync(symlinkedTarget);
          expect(fs.readFileSync(durablePdfSentinel).equals(preciousBytes)).toBe(true);

          removeDisposableVisualGateFixtureFileSync({
            targetPath: cleanFixture,
            disposableRootDir: cleanDisp,
            durableRoots: [durRoot],
          });
          expect(fs.existsSync(cleanFixture)).toBe(false);
        } finally {
          trackingSpy.mockRestore();
        }
      }

      // 2. P1-10-B: YouTube `hidden` & `aria-hidden="true"` `aria-labelledby` roots + `<a href="/explore"><h2>Recommended</h2></a>`
      {
        const ytHiddenAriaDom = parseHTML(`<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer>
              <div id="yt-hid-rec" hidden>Recommended for you<button>Dismiss</button></div>
              <section aria-labelledby="yt-hid-rec">
                <ytd-channel-renderer>
                  <a href="/channel/UC9100000000000000000001"><span id="text">Hidden Aria Promo</span></a>
                </ytd-channel-renderer>
              </section>
              <div id="yt-ariahid-rec" aria-hidden="true">Trending channels<span hidden>internal</span></div>
              <section aria-labelledby="yt-ariahid-rec">
                <ytd-channel-renderer>
                  <a href="/channel/UC9100000000000000000002"><span id="text">AriaHidden Promo</span></a>
                </ytd-channel-renderer>
              </section>
              <a href="/feed/explore"><h2>Recommended</h2></a>
              <ytd-channel-renderer>
                <a href="/channel/UC9100000000000000000003"><span id="text">Anchor Wrapped H2 Promo</span></a>
              </ytd-channel-renderer>
              <div id="yt-hid-subs" hidden>Subscriptions<button>Manage</button></div>
              <section aria-labelledby="yt-hid-subs">
                <ytd-channel-renderer>
                  <a href="/channel/UC9100000000000000000004"><span id="text">Hidden Aria Genuine Sub</span></a>
                  <div id="subscribe-button"><button aria-pressed="true">Subscribed</button></div>
                </ytd-channel-renderer>
              </section>
            </ytd-section-list-renderer>
          </ytd-browse>
        </body></html>`);
        const ytRunner = staticDomReader(
          'location',
          'document',
          'window',
          `return (${STATIC_YOUTUBE_CHANNELS_DOM_READER_JS.trim().replace(/;$/, '')});`
        );
        const ytAriaRes = (await ytRunner(
          { origin: 'https://www.youtube.com', pathname: '/feed/channels' },
          ytHiddenAriaDom.document,
          { ytcfg: { get: (k: string) => (k === 'LOGGED_IN' ? true : undefined) } }
        )) as {
          entries: Array<{ channelId: string; title: string }>;
          excludedChannelIds: string[];
        };
        expect(ytAriaRes.entries.map((e) => e.channelId)).toEqual(['UC9100000000000000000004']);
        expect(ytAriaRes.excludedChannelIds).toEqual(
          expect.arrayContaining([
            'UC9100000000000000000001',
            'UC9100000000000000000002',
            'UC9100000000000000000003',
          ])
        );
      }

      // 3. P1-11-B & P2-01: Spotify `hidden` & `aria-hidden="true"` `aria-labelledby` roots, `<header aria-label="Recommended"><h2>Recommended</h2></header>`,
      //    `<a href="/browse"><h2>Featured Podcasts</h2></a>`, and O(1) cached shared `aria-labelledby` root traversal!
      {
        const spRunner = staticDomReader(
          'location',
          'document',
          `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
        );
        const spAriaHeaderDom = parseHTML(`<!doctype html><html><body>
          <main>
            <div id="sp-hid-rec" hidden>Recommended for you</div>
            <section aria-labelledby="sp-hid-rec">
              <div role="grid">
                <article><a href="/show/showR19HIDPROMO1">Hidden Rec Show</a></article>
              </div>
            </section>
            <div id="sp-ariahid-rec" aria-hidden="true">Popular podcasts<span hidden>badge</span></div>
            <section aria-labelledby="sp-ariahid-rec">
              <div role="grid">
                <article><a href="/show/showR19ARIAPROM2">AriaHidden Rec Show</a></article>
              </div>
            </section>
            <section>
              <header aria-label="Recommended"><h2>Recommended</h2></header>
              <div data-testid="showsGrid">
                <article><a href="/show/showR19HDRARIA03">Header AriaLabel Promo</a></article>
              </div>
            </section>
            <section>
              <a href="/browse"><h2>Featured Podcasts</h2></a>
              <div role="grid">
                <article><a href="/show/showR19ANCHORH24">Anchor Wrapped H2 Promo</a></article>
              </div>
            </section>
            <div id="sp-hid-lib" hidden>Your Podcasts<button>Sort</button></div>
            <section aria-labelledby="sp-hid-lib">
              <h2><a href="/collection/podcasts">Your Podcasts</a> <a href="/collection/podcasts/all">See all</a></h2>
              <div data-testid="showsGrid">
                <article><a href="/show/showR19SAVEDOK05">Genuine Saved Podcast</a></article>
              </div>
            </section>
          </main>
        </body></html>`);
        const spAriaHeaderRes = (await spRunner(
          { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
          spAriaHeaderDom.document
        )) as { entries: Array<{ title: string }> };
        expect(spAriaHeaderRes.entries.map((e) => e.title)).toEqual(['Genuine Saved Podcast']);

        // P2-01: 400 referencing sections sharing `#sp-shared-400` with 400 descendant spans -> O(1) `childNodes` reads!
        const spSpans400 = `${'<span></span>'.repeat(399)}<span>Recommended for you</span>`;
        const spSections400 = Array.from(
          { length: 400 },
          (_, i) =>
            `<section aria-labelledby="sp-shared-400" data-idx="${i}"><div role="grid"></div></section>`
        ).join('');
        const spSharedAriaDom = parseHTML(`<!doctype html><html><body>
          <main>
            <div id="sp-shared-400">${spSpans400}</div>
            ${spSections400}
            <div data-testid="showsGrid">
              <article><a href="/show/showR19SHAREDOK6">Linear Aria Saved</a></article>
            </div>
          </main>
        </body></html>`);
        const spSharedEl = spSharedAriaDom.document.getElementById('sp-shared-400')!;
        let cnProto: object | null = Object.getPrototypeOf(spSharedEl);
        let cnDesc: PropertyDescriptor | undefined;
        while (cnProto && !cnDesc) {
          const d = Object.getOwnPropertyDescriptor(cnProto, 'childNodes');
          if (d?.get) {
            cnDesc = d;
            break;
          }
          cnProto = Object.getPrototypeOf(cnProto);
        }
        expect(Boolean(cnProto && cnDesc?.get)).toBe(true);
        let spSharedChildNodesReads = 0;
        Object.defineProperty(spSharedEl, 'childNodes', {
          configurable: true,
          get() {
            spSharedChildNodesReads += 1;
            return cnDesc!.get!.call(spSharedEl);
          },
        });
        const spPerfRes = (await spRunner(
          { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
          spSharedAriaDom.document
        )) as { entries: Array<{ title: string }> };
        expect(spPerfRes.entries.map((e) => e.title)).toEqual(['Linear Aria Saved']);
        // Memoized per harvest (`<= 6` reads across initial + stationary scroll check vs `400+` quadratic walks!)
        expect(spSharedChildNodesReads).toBeLessThanOrEqual(6);
      }

      // 4. P1-10/11-C: Mid-scroll SPA route drift rejection (`YouTube` `/feed/channels` -> `/feed/explore`; `Spotify` `/collection/podcasts` -> `/browse`)
      {
        const ytDriftHtml = `<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer id="yt-drift-list">
              <h2>Subscriptions</h2>
              <ytd-channel-renderer>
                <a href="/channel/UC9200000000000000000001"><span id="text">Initial Sub Before Drift</span></a>
                <div id="subscribe-button"><button aria-pressed="true">Subscribed</button></div>
              </ytd-channel-renderer>
            </ytd-section-list-renderer>
          </ytd-browse>
        </body></html>`;
        let currentYtUrl = 'https://www.youtube.com/feed/channels';
        let ytDriftForwarded = -1;
        const ytDriftRep = await syncYouTubeSubscriptions(
          {
            mediaSession: {
              fetch: async () => new Response(ytDriftHtml, { status: 200 }),
            } as never,
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => currentYtUrl,
                executeJavaScript: async (script: string) => {
                  const parsed = parseHTML(ytDriftHtml);
                  const loc = { origin: 'https://www.youtube.com', pathname: '/feed/channels' };
                  let ytSt = 0;
                  Object.defineProperty(parsed.document.documentElement, 'scrollTop', {
                    configurable: true,
                    get: () => ytSt,
                    set: (v: number) => {
                      ytSt = v;
                      loc.pathname = '/feed/explore';
                      currentYtUrl = 'https://www.youtube.com/feed/explore';
                    },
                  });
                  const r = staticDomReader(
                    'location',
                    'document',
                    'window',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(loc, parsed.document, {
                    ytcfg: { get: (k: string) => (k === 'LOGGED_IN' ? true : undefined) },
                  });
                },
              } as never),
          },
          {
            call: async (_m: string, payload: unknown) => {
              ytDriftForwarded = ((payload as { entries: unknown[] })?.entries ?? []).length;
              return {
                platform: 'youtube',
                authenticated: true,
                imported: ytDriftForwarded,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(ytDriftForwarded).toBe(0);
        expect(ytDriftRep.warnings.some((w) => w.includes('/feed/channels'))).toBe(true);

        const spDriftDom = parseHTML(`<!doctype html><html><body>
          <main>
            <div id="sp-drift-vp" data-overlayscrollbars-viewport="true">
              <div data-testid="showsGrid">
                <article><a href="/show/showR19DRIFTSAV1">Initial Saved Before Drift</a></article>
              </div>
            </div>
          </main>
        </body></html>`);
        const spLoc = { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' };
        let currentSpUrl = 'https://open.spotify.com/collection/podcasts';
        let spSt = 0;
        Object.defineProperty(spDriftDom.document.getElementById('sp-drift-vp')!, 'scrollTop', {
          configurable: true,
          get: () => spSt,
          set: (v: number) => {
            spSt = v;
            spLoc.pathname = '/browse';
            currentSpUrl = 'https://open.spotify.com/browse';
          },
        });
        let spDriftLedgerCalled = false;
        const spDriftRep = await syncSpotifySavedPodcasts(
          {
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => currentSpUrl,
                executeJavaScript: async (script: string) => {
                  const r = staticDomReader(
                    'location',
                    'document',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(spLoc, spDriftDom.document);
                },
              } as never),
          },
          {
            call: async () => {
              spDriftLedgerCalled = true;
              return {} as never;
            },
          }
        );
        expect(spDriftLedgerCalled).toBe(false);
        expect(spDriftRep.authenticated).toBe(false);
        expect(spDriftRep.failureKind).toBe('invalid_surface');
        expect(spDriftRep.warnings.some((w) => w.includes('/collection/podcasts'))).toBe(true);
      }

      // 5. P2-03 & P2-04: Exact overflow `skipped` accounting across YouTube JSON (`525`), YouTube continuation (`1 + 510`),
      //    Spotify single grid (`2,001`), and Bilibili (`10 x 51 = 510`)!
      {
        // (a) YouTube initial JSON with 525 subscribed channels -> forwards 500, `skipped: 25`!
        const yt525Items = Array.from({ length: 525 }, (_, i) => ({
          channelRenderer: {
            channelId: `UC9300000000000000${String(i).padStart(6, '0')}`,
            title: { simpleText: `YT JSON Sub ${i}` },
          },
        }));
        const yt525Html = `<script>ytcfg.set({"LOGGED_IN":true}); var ytInitialData = ${JSON.stringify({
          contents: {
            twoColumnBrowseResultsRenderer: {
              tabs: [
                {
                  tabRenderer: {
                    selected: true,
                    endpoint: { browseEndpoint: { browseId: 'FEchannels' } },
                    content: { sectionListRenderer: { contents: yt525Items } },
                  },
                },
              ],
            },
          },
        })};</script>`;
        let yt525Forwarded = 0;
        const yt525Rep = await syncYouTubeSubscriptions(
          {
            mediaSession: {
              fetch: async () => new Response(yt525Html, { status: 200 }),
            } as never,
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
          },
          {
            call: async (_m: string, payload: unknown) => {
              yt525Forwarded = ((payload as { entries: unknown[] })?.entries ?? []).length;
              return {
                platform: 'youtube',
                authenticated: true,
                imported: yt525Forwarded,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(yt525Forwarded).toBe(500);
        expect(yt525Rep.skipped).toBe(25);
        expect(yt525Rep.warnings.some((w) => w.includes('25'))).toBe(true);

        // (b) YouTube initial JSON (1 channel) + continuation (510 distinct channels) -> forwards 500, `skipped: 11`!
        const ytInit1Html = `<script>ytcfg.set({"LOGGED_IN":true,"INNERTUBE_API_KEY":"AIzaSyDummyKey123"}); var ytInitialData = ${JSON.stringify({
          contents: {
            twoColumnBrowseResultsRenderer: {
              tabs: [
                {
                  tabRenderer: {
                    selected: true,
                    endpoint: { browseEndpoint: { browseId: 'FEchannels' } },
                    content: {
                      sectionListRenderer: {
                        contents: [
                          {
                            channelRenderer: {
                              channelId: 'UC9400000000000000999999',
                              title: { simpleText: 'Initial Sub 0' },
                            },
                          },
                          {
                            continuationItemRenderer: {
                              continuationEndpoint: {
                                continuationCommand: { token: 'CONT_510_TOKEN' },
                              },
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        })};</script>`;
        const cont510Items = Array.from({ length: 510 }, (_, i) => ({
          channelRenderer: {
            channelId: `UC9400000000000000${String(i).padStart(6, '0')}`,
            title: { simpleText: `Cont Sub ${i}` },
          },
        }));
        let ytContForwarded = 0;
        const ytContRep = await syncYouTubeSubscriptions(
          {
            mediaSession: {
              fetch: async (reqUrl: string) => {
                if (reqUrl.includes('/feed/channels')) {
                  return new Response(ytInit1Html, { status: 200 });
                }
                return new Response(
                  JSON.stringify({
                    onResponseReceivedActions: [
                      {
                        appendContinuationItemsAction: {
                          continuationItems: cont510Items,
                        },
                      },
                    ],
                  }),
                  { status: 200 }
                );
              },
            } as never,
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
          },
          {
            call: async (_m: string, payload: unknown) => {
              ytContForwarded = ((payload as { entries: unknown[] })?.entries ?? []).length;
              return {
                platform: 'youtube',
                authenticated: true,
                imported: ytContForwarded,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(ytContForwarded).toBe(500);
        expect(ytContRep.skipped).toBe(11);
        expect(ytContRep.warnings.some((w) => w.includes('11'))).toBe(true);

        // (c) Spotify single `showsGrid` with 2,001 distinct shows -> forwards 250, `skipped: 1751`!
        const spCards2001 = Array.from(
          { length: 2001 },
          (_, i) =>
            `<article><a href="/show/showOVFL${String(i).padStart(8, '0')}">Overflow Show ${i}</a></article>`
        ).join('');
        const sp2001Dom = parseHTML(`<!doctype html><html><body>
          <main><div data-testid="showsGrid">${spCards2001}</div></main>
        </body></html>`);
        let sp2001Forwarded = 0;
        const sp2001Rep = await syncSpotifySavedPodcasts(
          {
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://open.spotify.com/collection/podcasts',
                executeJavaScript: async (script: string) => {
                  const r = staticDomReader(
                    'location',
                    'document',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                    sp2001Dom.document
                  );
                },
              } as never),
          },
          {
            call: async (_m: string, payload: unknown) => {
              sp2001Forwarded = ((payload as { entries: unknown[] })?.entries ?? []).length;
              return {
                platform: 'spotify',
                authenticated: true,
                imported: sp2001Forwarded,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(sp2001Forwarded).toBe(250);
        expect(sp2001Rep.skipped).toBe(1751);

        // (d) P2-04: Bilibili 10 pages x 51 distinct followings (`510` total) -> caps forwarded entries at 500, `skipped: 10`!
        let bili510Forwarded = 0;
        const bili510Rep = await syncBilibiliFollowings(
          {
            mediaSession: {
              fetch: async (reqUrl: string) => {
                if (reqUrl.includes('/nav')) {
                  return new Response(
                    JSON.stringify({ code: 0, data: { isLogin: true, mid: 888888 } }),
                    { status: 200 }
                  );
                }
                const pnMatch = reqUrl.match(/[?&]pn=(\d+)/);
                const pn = Number(pnMatch?.[1] ?? '1');
                const pageList = Array.from({ length: 51 }, (_, idx) => ({
                  mid: pn * 1000 + idx,
                  uname: `UP_${pn}_${idx}`,
                }));
                return new Response(
                  JSON.stringify({ code: 0, data: { list: pageList, total: 510 } }),
                  { status: 200 }
                );
              },
            } as never,
            safeLoadMediaURL: async () => ({}) as never,
          },
          {
            call: async (_m: string, payload: unknown) => {
              bili510Forwarded = ((payload as { entries: unknown[] })?.entries ?? []).length;
              return {
                platform: 'bilibili',
                authenticated: true,
                imported: bili510Forwarded,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(bili510Forwarded).toBe(500);
        expect(bili510Rep.skipped).toBe(10);
        expect(bili510Rep.warnings.some((w) => w.includes('10') && w.includes('500'))).toBe(true);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it('Round 20 regressions: dirfd-pinned fixture write/cleanup & temp cleanup on write failure (P1-01), YouTube <header> ARIA & Spotify wrapper/role="heading" exclusions (P1-10-B/P1-11-B), live auth denial & active-main collection replacement (P1-10/11-C), cached Spotify label normalization (P2-01), and O(1) Bilibili cross-page total overflow reconciliation (P2-03/P2-04)', async () => {
    const tmpRoot = makeTempDir('meridian-r20-regressions-');
    try {
      const {
        removeDisposableVisualGateFixtureFileSync,
        writeDisposableVisualGateFixtureFileSync,
      } = await import('../src/shared/visual-gate-policy.js');

      // 1. P1-01: Directory-descriptor pinned final mutations, late parent-swap rejection right before rename/unlink,
      //    and guaranteed temp-file cleanup when `fsyncSync` fails!
      {
        const durRoot = path.join(tmpRoot, 'durable-r20');
        const durPdfsDir = path.join(durRoot, 'ledger', 'pdfs');
        fs.mkdirSync(durPdfsDir, { recursive: true });
        const durFixture = path.join(durPdfsDir, 'target.pdf');
        const originalDurBytes = Buffer.from('%PDF-1.4\nDURABLE-R20-UNTOUCHED\n', 'utf8');
        fs.writeFileSync(durFixture, originalDurBytes, { mode: 0o600 });

        const cleanDisp = fs.mkdtempSync(path.join(tmpRoot, 'meridian-visual-gate-ledger-'));
        fs.writeFileSync(
          path.join(cleanDisp, '.meridian-disposable-visual-gate'),
          'disposable-visual-gate\n',
          { mode: 0o600 }
        );
        const dispPdfsDir = path.join(cleanDisp, 'pdfs');
        fs.mkdirSync(dispPdfsDir, { recursive: true });
        const dispTarget = path.join(dispPdfsDir, 'target.pdf');

        // (a) Failure inside `fsyncSync` MUST leave ZERO `.vg-tmp-*` leftover files in `dispPdfsDir`!
        const fsyncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
          throw new Error('simulated EIO during fsyncSync');
        });
        try {
          expect(() =>
            writeDisposableVisualGateFixtureFileSync({
              targetPath: dispTarget,
              content: Buffer.from('%PDF-1.4\nPARTIAL\n', 'utf8'),
              disposableRootDir: cleanDisp,
              durableRoots: [durRoot],
            })
          ).toThrow(/simulated EIO during fsyncSync/);
        } finally {
          fsyncSpy.mockRestore();
        }
        expect(fs.readdirSync(dispPdfsDir)).toEqual([]);

        // Seed an initial valid disposable fixture so existing-target descriptor validation runs on overwrite
        writeDisposableVisualGateFixtureFileSync({
          targetPath: dispTarget,
          content: Buffer.from('%PDF-1.4\nINITIAL-DISPOSABLE\n', 'utf8'),
          disposableRootDir: cleanDisp,
          durableRoots: [durRoot],
        });

        // (b) Late parent directory swap occurring AFTER the second target descriptor probe closes (right before rename)
        //     MUST be caught by `assertChainIntact()`, aborting replacement, cleaning up temp file, and leaving durable bytes untouched!
        const origCloseSync = fs.closeSync.bind(fs);
        let probeOpensSeen = 0;
        const trackedProbeFds = new Set<number>();
        const origOpenSync = fs.openSync.bind(fs);
        const openHook = vi.spyOn(fs, 'openSync').mockImplementation(((
          p: fs.PathLike,
          flags: fs.OpenMode,
          mode?: fs.Mode
        ) => {
          const fd = origOpenSync(p, flags, mode);
          if (
            typeof p === 'string' &&
            p.endsWith('/target.pdf') &&
            typeof flags === 'number' &&
            (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0
          ) {
            probeOpensSeen += 1;
            if (probeOpensSeen === 2) {
              trackedProbeFds.add(fd);
            }
          }
          return fd;
        }) as typeof fs.openSync);
        let swappedWriteDirPath: string | null = null;
        const closeHook = vi.spyOn(fs, 'closeSync').mockImplementation(((fd: number) => {
          origCloseSync(fd);
          if (trackedProbeFds.has(fd)) {
            trackedProbeFds.delete(fd);
            swappedWriteDirPath = `${dispPdfsDir}.swapped-write`;
            fs.renameSync(dispPdfsDir, swappedWriteDirPath);
            fs.symlinkSync(durPdfsDir, dispPdfsDir);
          }
        }) as typeof fs.closeSync);
        try {
          expect(() =>
            writeDisposableVisualGateFixtureFileSync({
              targetPath: dispTarget,
              content: Buffer.from('%PDF-1.4\nLATE-SWAP-OVERWRITE\n', 'utf8'),
              disposableRootDir: cleanDisp,
              durableRoots: [durRoot],
            })
          ).toThrow(/changed identity/);
        } finally {
          closeHook.mockRestore();
          openHook.mockRestore();
          if (swappedWriteDirPath) {
            fs.unlinkSync(dispPdfsDir);
            fs.renameSync(swappedWriteDirPath, dispPdfsDir);
          }
        }
        expect(fs.readFileSync(durFixture).equals(originalDurBytes)).toBe(true);
        // Also verify zero leftover `.vg-tmp-*` inside the pinned original disposable directory!
        expect(fs.readdirSync(dispPdfsDir).filter((n) => n.includes('.vg-tmp-'))).toEqual([]);
        expect(fs.readFileSync(dispTarget, 'utf8')).toBe('%PDF-1.4\nINITIAL-DISPOSABLE\n');

        // (c) Late parent directory swap occurring AFTER initial cleanup descriptor fstatSync (right before unlink, while fd stays open)
        //     MUST abort unlink and leave durable `durFixture` 100% intact!
        const cleanupProbeFds = new Set<number>();
        const origFstatForCleanup = fs.fstatSync.bind(fs);
        const openCleanupHook = vi.spyOn(fs, 'openSync').mockImplementation(((
          p: fs.PathLike,
          flags: fs.OpenMode,
          mode?: fs.Mode
        ) => {
          const fd = origOpenSync(p, flags, mode);
          if (typeof p === 'string' && p.endsWith('/target.pdf')) {
            cleanupProbeFds.add(fd);
          }
          return fd;
        }) as typeof fs.openSync);
        let swappedCleanupDirPath: string | null = null;
        const fstatCleanupHook = vi.spyOn(fs, 'fstatSync').mockImplementation(((
          fd: number,
          opts?: fs.StatSyncOptions
        ) => {
          const res = origFstatForCleanup(fd, opts as never);
          if (cleanupProbeFds.has(fd) && !swappedCleanupDirPath) {
            cleanupProbeFds.delete(fd);
            swappedCleanupDirPath = `${dispPdfsDir}.swapped-cleanup`;
            fs.renameSync(dispPdfsDir, swappedCleanupDirPath);
            fs.symlinkSync(durPdfsDir, dispPdfsDir);
          }
          return res;
        }) as typeof fs.fstatSync);
        try {
          expect(() =>
            removeDisposableVisualGateFixtureFileSync({
              targetPath: dispTarget,
              disposableRootDir: cleanDisp,
              durableRoots: [durRoot],
            })
          ).toThrow(/changed identity/);
        } finally {
          fstatCleanupHook.mockRestore();
          openCleanupHook.mockRestore();
          if (swappedCleanupDirPath) {
            fs.unlinkSync(dispPdfsDir);
            fs.renameSync(swappedCleanupDirPath, dispPdfsDir);
          }
        }
        expect(fs.existsSync(durFixture)).toBe(true);
        expect(fs.readFileSync(durFixture).equals(originalDurBytes)).toBe(true);
      }

      // 2. P1-10-B: YouTube `<header aria-label="Recommended"><h2>Channels</h2></header>`, `<header aria-labelledby="yt-hid-rec"><h2>Channels</h2></header>`,
      //    `<a role="heading" aria-level="2">Recommended</a>`, and `<header role="heading"><h2 aria-label="Recommended">Channels</h2></header>`
      {
        const ytRunner = staticDomReader(
          'location',
          'document',
          'window',
          `return (${STATIC_YOUTUBE_CHANNELS_DOM_READER_JS.trim().replace(/;$/, '')});`
        );
        const ytHdrAriaDom = parseHTML(`<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer>
              <div id="yt-r20-hid-rec" hidden>Recommended</div>
              <section>
                <header aria-label="Recommended"><h2>Channels</h2></header>
                <ytd-channel-renderer>
                  <a href="/channel/UC9500000000000000000001"><span id="text">Header AriaLabel Promo</span></a>
                </ytd-channel-renderer>
              </section>
              <section>
                <header aria-labelledby="yt-r20-hid-rec"><h2>Channels</h2></header>
                <ytd-channel-renderer>
                  <a href="/channel/UC9500000000000000000002"><span id="text">Header AriaLabelledBy Promo</span></a>
                </ytd-channel-renderer>
              </section>
              <section>
                <a role="heading" aria-level="2" href="/feed/explore">Recommended</a>
                <ytd-channel-renderer>
                  <a href="/channel/UC9500000000000000000003"><span id="text">Anchor Role Heading Promo</span></a>
                </ytd-channel-renderer>
              </section>
              <section>
                <header role="heading" aria-level="2"><h2 aria-label="Recommended">Channels</h2></header>
                <ytd-channel-renderer>
                  <a href="/channel/UC9500000000000000000004"><span id="text">Header Role Inner Aria Promo</span></a>
                </ytd-channel-renderer>
              </section>
              <section>
                <header aria-label="Subscriptions"><h2>Channels</h2></header>
                <ytd-channel-renderer>
                  <a href="/channel/UC9500000000000000000005"><span id="text">Genuine Subscribed Channel</span></a>
                  <div id="subscribe-button"><button aria-pressed="true">Subscribed</button></div>
                </ytd-channel-renderer>
              </section>
            </ytd-section-list-renderer>
          </ytd-browse>
        </body></html>`);
        const ytHdrRes = (await ytRunner(
          { origin: 'https://www.youtube.com', pathname: '/feed/channels' },
          ytHdrAriaDom.document,
          { ytcfg: { get: (k: string) => (k === 'LOGGED_IN' ? true : undefined) } }
        )) as {
          entries: Array<{ channelId: string }>;
          excludedChannelIds: string[];
        };
        expect(ytHdrRes.entries.map((e) => e.channelId)).toEqual(['UC9500000000000000000005']);
        expect(ytHdrRes.excludedChannelIds).toEqual(
          expect.arrayContaining([
            'UC9500000000000000000001',
            'UC9500000000000000000002',
            'UC9500000000000000000003',
            'UC9500000000000000000004',
          ])
        );
      }

      // 3. P1-11-B & P2-01: Spotify `<a role="heading">Recommended</a>`, `<header role="heading">Recommended</header>`,
      //    inline `<a href="/browse"><h2>Recommended</h2></a>` inside `showsGrid`, AND O(1) cached label normalization!
      {
        const spRunner = staticDomReader(
          'location',
          'document',
          `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
        );
        const spRoleAndInlineDom = parseHTML(`<!doctype html><html><body>
          <main>
            <section>
              <a role="heading" aria-level="2" href="/browse">Recommended</a>
              <div data-testid="showsGrid">
                <article><a href="/show/showR20AROLEPRM1">Anchor Role Promo</a></article>
              </div>
            </section>
            <section>
              <header role="heading" aria-level="2">Recommended</header>
              <div data-testid="showsGrid">
                <article><a href="/show/showR20HROLEPRM2">Header Role Promo</a></article>
              </div>
            </section>
            <section>
              <header aria-label="Recommended"><h2>Podcasts</h2></header>
              <div data-testid="showsGrid">
                <article><a href="/show/showR20HDRMIXPR3">Header Mixed Promo</a></article>
              </div>
            </section>
            <div data-testid="showsGrid">
              <article><a href="/show/showR20SAVEDOK04">Genuine Saved Before Inline</a></article>
              <a href="/browse"><h2>Recommended for you</h2></a>
              <article><a href="/show/showR20INLNAPRM5">Inline Anchor H2 Promo</a></article>
            </div>
          </main>
        </body></html>`);
        const spRoleRes = (await spRunner(
          { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
          spRoleAndInlineDom.document
        )) as { entries: Array<{ title: string }> };
        expect(spRoleRes.entries.map((e) => e.title)).toEqual(['Genuine Saved Before Inline']);

        // P2-01: Shared 3,600-character ARIA label referenced by 400 sections -> normalized O(1) times per harvest (<< 50,000 chars vs 1,440,000 quadratic)!
        const longSharedLabelText = `${'RecommendedPodcastSegment '.repeat(144)}Recommended`;
        const sp400LongSections = Array.from(
          { length: 400 },
          (_, i) =>
            `<section aria-labelledby="sp-long-lbl" data-idx="${i}"><div role="grid"></div></section>`
        ).join('');
        const spNormPerfDom = parseHTML(`<!doctype html><html><body>
          <main>
            <div id="sp-long-lbl" hidden>${longSharedLabelText}</div>
            ${sp400LongSections}
            <div data-testid="showsGrid">
              <article><a href="/show/showR20NORMPERF1">Norm Perf Saved</a></article>
            </div>
          </main>
        </body></html>`);
        let longStringReplaceChars = 0;
        const origStrReplace = String.prototype.replace;
        const replaceSpy = vi
          .spyOn(String.prototype, 'replace')
          .mockImplementation((function (
            this: string,
            searchValue: unknown,
            replaceValue: unknown
          ) {
            if (typeof this === 'string' && this.length >= 1000) {
              longStringReplaceChars += this.length;
            }
            return origStrReplace.call(this, searchValue as never, replaceValue as never);
          } as unknown) as typeof String.prototype.replace);
        try {
          const spNormRes = (await spRunner(
            { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
            spNormPerfDom.document
          )) as { entries: Array<{ title: string }> };
          expect(spNormRes.entries.map((e) => e.title)).toEqual(['Norm Perf Saved']);
        } finally {
          replaceSpy.mockRestore();
        }
        // Normalized once per harvest (2 harvests * 3 replacements * ~3,600 chars ~= 21,600 chars, vs 1,440,000+ uncached)!
        expect(longStringReplaceChars).toBeLessThan(60_000);
      }

      // 4. P1-10/11-C: Live YouTube `LOGGED_IN` true -> false denial, YouTube `/feed/channels/explore` subpath rejection,
      //    Spotify active `<main>` becoming hidden, and Spotify collection `<main>` replaced by browse surface!
      {
        const ytAuthHtml = `<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer id="yt-r20-list">
              <h2>Subscriptions</h2>
              <ytd-channel-renderer>
                <a href="/channel/UC9600000000000000000001"><span id="text">Initial Sub</span></a>
                <div id="subscribe-button"><button aria-pressed="true">Subscribed</button></div>
              </ytd-channel-renderer>
            </ytd-section-list-renderer>
          </ytd-browse>
        </body></html>`;

        // (a) YouTube live `LOGGED_IN` flips from `true` to `false` mid-scroll (while `<script>"LOGGED_IN":true</script>` remains in HTML!)
        let ytLogoutLedgerCalled = false;
        const ytLogoutRep = await syncYouTubeSubscriptions(
          {
            mediaSession: {
              fetch: async () => new Response(ytAuthHtml, { status: 200 }),
            } as never,
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://www.youtube.com/feed/channels',
                executeJavaScript: async (script: string) => {
                  const parsed = parseHTML(ytAuthHtml);
                  let liveLoggedIn = true;
                  let st = 0;
                  Object.defineProperty(parsed.document.documentElement, 'scrollTop', {
                    configurable: true,
                    get: () => st,
                    set: (v: number) => {
                      st = v;
                      liveLoggedIn = false;
                    },
                  });
                  const r = staticDomReader(
                    'location',
                    'document',
                    'window',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://www.youtube.com', pathname: '/feed/channels' },
                    parsed.document,
                    { ytcfg: { get: (k: string) => (k === 'LOGGED_IN' ? liveLoggedIn : undefined) } }
                  );
                },
              } as never),
          },
          {
            call: async () => {
              ytLogoutLedgerCalled = true;
              return {} as never;
            },
          }
        );
        expect(ytLogoutLedgerCalled).toBe(false);
        expect(ytLogoutRep.authenticated).toBe(false);
        expect(ytLogoutRep.imported).toBe(0);
        expect(ytLogoutRep.warnings.length).toBeGreaterThanOrEqual(1);

        // (b) YouTube `/feed/channels` -> `/feed/channels/explore` mid-scroll -> 0 entries forwarded, 1 warning!
        let ytSubpathUrl = 'https://www.youtube.com/feed/channels';
        let ytSubpathForwarded = -1;
        const ytSubpathRep = await syncYouTubeSubscriptions(
          {
            mediaSession: {
              fetch: async () => new Response(ytAuthHtml, { status: 200 }),
            } as never,
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => ytSubpathUrl,
                executeJavaScript: async (script: string) => {
                  const parsed = parseHTML(ytAuthHtml);
                  const loc = { origin: 'https://www.youtube.com', pathname: '/feed/channels' };
                  let st = 0;
                  Object.defineProperty(parsed.document.documentElement, 'scrollTop', {
                    configurable: true,
                    get: () => st,
                    set: (v: number) => {
                      st = v;
                      loc.pathname = '/feed/channels/explore';
                      ytSubpathUrl = 'https://www.youtube.com/feed/channels/explore';
                    },
                  });
                  const r = staticDomReader(
                    'location',
                    'document',
                    'window',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(loc, parsed.document, {
                    ytcfg: { get: (k: string) => (k === 'LOGGED_IN' ? true : undefined) },
                  });
                },
              } as never),
          },
          {
            call: async (_m: string, payload: unknown) => {
              ytSubpathForwarded = ((payload as { entries: unknown[] })?.entries ?? []).length;
              return {
                platform: 'youtube',
                authenticated: true,
                imported: ytSubpathForwarded,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(ytSubpathForwarded).toBe(0);
        expect(ytSubpathRep.warnings.length).toBeGreaterThanOrEqual(1);

        // (c) Spotify active `<main>` becomes hidden and its grid changes mid-scroll -> 0 forwarded, 1 warning!
        const spHiddenMainDom = parseHTML(`<!doctype html><html><body>
          <div id="sp-r20-vp1" data-overlayscrollbars-viewport="true">
            <main id="sp-r20-main1">
              <div id="sp-r20-grid1" data-testid="showsGrid">
                <article><a href="/show/showR20MAINSAV01">Saved Before Hide</a></article>
              </div>
            </main>
          </div>
        </body></html>`);
        let spHideSt = 0;
        Object.defineProperty(spHiddenMainDom.document.getElementById('sp-r20-vp1')!, 'scrollTop', {
          configurable: true,
          get: () => spHideSt,
          set: (v: number) => {
            spHideSt = v;
            const m = spHiddenMainDom.document.getElementById('sp-r20-main1')!;
            m.setAttribute('hidden', '');
            spHiddenMainDom.document.getElementById('sp-r20-grid1')!.innerHTML =
              '<article><a href="/show/showR20MAINPRM02">Changed Grid Show</a></article>';
          },
        });
        let spHiddenLedgerCalled = false;
        const spHiddenRep = await syncSpotifySavedPodcasts(
          {
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://open.spotify.com/collection/podcasts',
                executeJavaScript: async (script: string) => {
                  const r = staticDomReader(
                    'location',
                    'document',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                    spHiddenMainDom.document
                  );
                },
              } as never),
          },
          {
            call: async () => {
              spHiddenLedgerCalled = true;
              return {} as never;
            },
          }
        );
        expect(spHiddenLedgerCalled).toBe(false);
        expect(spHiddenRep.imported).toBe(0);
        expect(spHiddenRep.warnings.length).toBeGreaterThanOrEqual(1);

        // (d) Spotify collection `<main>` replaced by an unrelated browse surface mid-scroll -> 0 forwarded, 1 warning!
        const spReplacedMainDom = parseHTML(`<!doctype html><html><body>
          <div id="sp-r20-vp2" data-overlayscrollbars-viewport="true">
            <main id="sp-r20-col-main">
              <div data-testid="showsGrid">
                <article><a href="/show/showR20REPLSAV01">Saved Before Replace</a></article>
              </div>
            </main>
          </div>
        </body></html>`);
        let spReplSt = 0;
        Object.defineProperty(
          spReplacedMainDom.document.getElementById('sp-r20-vp2')!,
          'scrollTop',
          {
            configurable: true,
            get: () => spReplSt,
            set: (v: number) => {
              spReplSt = v;
              spReplacedMainDom.document.getElementById('sp-r20-vp2')!.innerHTML = `
                <main id="sp-r20-browse-main">
                  <h2>Browse All</h2>
                  <div role="grid">
                    <article><a href="/show/showR20REPLPRM02">Browse Promo</a></article>
                  </div>
                </main>`;
            },
          }
        );
        let spReplLedgerCalled = false;
        const spReplRep = await syncSpotifySavedPodcasts(
          {
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://open.spotify.com/collection/podcasts',
                executeJavaScript: async (script: string) => {
                  const r = staticDomReader(
                    'location',
                    'document',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                    spReplacedMainDom.document
                  );
                },
              } as never),
          },
          {
            call: async () => {
              spReplLedgerCalled = true;
              return {} as never;
            },
          }
        );
        expect(spReplLedgerCalled).toBe(false);
        expect(spReplRep.imported).toBe(0);
        expect(spReplRep.warnings.length).toBeGreaterThanOrEqual(1);

        // (e) Spotify collection `<main>` inner content replaced in-place (`main.innerHTML = ...`) by browse surface -> 0 forwarded, 1 warning!
        const spInPlaceMainDom = parseHTML(`<!doctype html><html><body>
          <div id="sp-r20-vp3" data-overlayscrollbars-viewport="true">
            <main id="sp-r20-same-main">
              <div class="collection-wrapper">
                <div data-testid="showsGrid">
                  <article><a href="/show/showR20INPLSAV01">Saved Before InPlace Replace</a></article>
                </div>
              </div>
            </main>
          </div>
        </body></html>`);
        let spInPlSt = 0;
        Object.defineProperty(
          spInPlaceMainDom.document.getElementById('sp-r20-vp3')!,
          'scrollTop',
          {
            configurable: true,
            get: () => spInPlSt,
            set: (v: number) => {
              spInPlSt = v;
              spInPlaceMainDom.document.getElementById('sp-r20-same-main')!.innerHTML = `
                <div class="browse-wrapper">
                  <h2>Browse All</h2>
                  <div role="grid">
                    <article><a href="/show/showR20INPLPRM02">InPlace Browse Promo</a></article>
                  </div>
                </div>`;
            },
          }
        );
        let spInPlLedgerCalled = false;
        const spInPlRep = await syncSpotifySavedPodcasts(
          {
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://open.spotify.com/collection/podcasts',
                executeJavaScript: async (script: string) => {
                  const r = staticDomReader(
                    'location',
                    'document',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                    spInPlaceMainDom.document
                  );
                },
              } as never),
          },
          {
            call: async () => {
              spInPlLedgerCalled = true;
              return {} as never;
            },
          }
        );
        expect(spInPlLedgerCalled).toBe(false);
        expect(spInPlRep.imported).toBe(0);
        expect(spInPlRep.warnings.length).toBeGreaterThanOrEqual(1);
      }

      // 5. P2-03 & P2-04: Constant-space Bilibili overflow accounting (`total: 10500` with zero synthetic Set insertions)
      //    and cross-page `total` reconciliation (`total: 530` with repeated entries -> `skipped: 39`, and `total: 530` only on page 1 -> `skipped: 30`)!
      {
        const origSetAdd = Set.prototype.add;
        let syntheticOverflowAdds = 0;
        const setAddSpy = vi
          .spyOn(Set.prototype, 'add')
          .mockImplementation(function <T>(this: Set<T>, value: T) {
            if (typeof value === 'string' && value.startsWith('total_overflow_')) {
              syntheticOverflowAdds += 1;
            }
            return origSetAdd.call(this, value);
          });
        try {
          const runBiliFixture = async (
            buildPage: (pn: number) => {
              list: Array<{ mid: number; uname: string }>;
              total?: number;
            }
          ) => {
            let forwarded = 0;
            const rep = await syncBilibiliFollowings(
              {
                mediaSession: {
                  fetch: async (reqUrl: string) => {
                    if (reqUrl.includes('/nav')) {
                      return new Response(
                        JSON.stringify({ code: 0, data: { isLogin: true, mid: 999999 } }),
                        { status: 200 }
                      );
                    }
                    const pn = Number(reqUrl.match(/[?&]pn=(\d+)/)?.[1] ?? '1');
                    return new Response(JSON.stringify({ code: 0, data: buildPage(pn) }), {
                      status: 200,
                    });
                  },
                } as never,
                safeLoadMediaURL: async () => ({}) as never,
              },
              {
                call: async (_m: string, payload: unknown) => {
                  forwarded = ((payload as { entries: unknown[] })?.entries ?? []).length;
                  return {
                    platform: 'bilibili',
                    authenticated: true,
                    imported: forwarded,
                    updated: 0,
                    skipped: 0,
                    ambiguous: [],
                    warnings: [],
                  } as never;
                },
              }
            );
            return { forwarded, rep };
          };

          // (a) 500 entries + `total: 10500` -> `skipped: 10000`, ZERO synthetic `Set.add` calls!
          const hugeTotalRes = await runBiliFixture((pn) => ({
            list: Array.from({ length: 50 }, (_, idx) => ({
              mid: pn * 1000 + idx,
              uname: `UP_HUGE_${pn}_${idx}`,
            })),
            total: 10_500,
          }));
          expect(hugeTotalRes.forwarded).toBe(500);
          expect(hugeTotalRes.rep.skipped).toBe(10_000);
          expect(syntheticOverflowAdds).toBe(0);
          expect(hugeTotalRes.rep.warnings.length).toBe(1);

          // (b) `total: 530` with 9 repeated entries across 10 pages -> `forwarded: 491`, `skipped: 39`, 1 warning!
          const dupPagesRes = await runBiliFixture((pn) => ({
            list: Array.from({ length: 50 }, (_, idx) => ({
              mid: pn > 1 && idx === 0 ? 1000 : pn * 1000 + idx,
              uname: `UP_DUP_${pn}_${idx}`,
            })),
            total: 530,
          }));
          expect(dupPagesRes.forwarded).toBe(491);
          expect(dupPagesRes.rep.skipped).toBe(39);
          expect(dupPagesRes.rep.warnings.some((w) => w.includes('39'))).toBe(true);

          // (c) `total: 530` supplied ONLY on page 1, 500 unique entries across 10 pages -> `forwarded: 500`, `skipped: 30`, 1 warning!
          const firstPageOnlyTotalRes = await runBiliFixture((pn) => ({
            list: Array.from({ length: 50 }, (_, idx) => ({
              mid: pn * 1000 + idx,
              uname: `UP_P1TOT_${pn}_${idx}`,
            })),
            ...(pn === 1 ? { total: 530 } : {}),
          }));
          expect(firstPageOnlyTotalRes.forwarded).toBe(500);
          expect(firstPageOnlyTotalRes.rep.skipped).toBe(30);
          expect(firstPageOnlyTotalRes.rep.warnings.some((w) => w.includes('30'))).toBe(true);
        } finally {
          setAddSpy.mockRestore();
        }
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 45_000);

  it('Round 21 regressions: fail-closed /proc/self/fd binding & temp-inode cleanup ownership (P1-01), nested YouTube/Spotify header & anchor labels + O(1) inline heading state (P1-10-B/P1-11-B/P2-01), hidden-before-visible login controls + verified collection viewport & active scroller (P1-10/11-C/P2-05), and Bilibili exact-500 & HTTP-412 shortfall reporting (P2-04)', async () => {
    const tmpRoot = makeTempDir('meridian-r21-regressions-');
    try {
      const {
        removeDisposableVisualGateFixtureFileSync,
        writeDisposableVisualGateFixtureFileSync,
      } = await import('../src/shared/visual-gate-policy.js');

      // 1. P1-01: Fail-closed `/proc/self/fd` descriptor binding + temporary-file `(dev, ino)` ownership in cleanup!
      {
        const durRoot = path.join(tmpRoot, 'durable-r21');
        fs.mkdirSync(path.join(durRoot, 'ledger', 'pdfs'), { recursive: true });
        const cleanDisp = fs.mkdtempSync(path.join(tmpRoot, 'meridian-visual-gate-ledger-'));
        fs.writeFileSync(
          path.join(cleanDisp, '.meridian-disposable-visual-gate'),
          'disposable-visual-gate\n',
          { mode: 0o600 }
        );
        const dispPdfs = path.join(cleanDisp, 'pdfs');
        fs.mkdirSync(dispPdfs, { recursive: true });
        const dispTarget = path.join(dispPdfs, 'fixture-r21.pdf');

        // (a) When `/proc/self/fd/<fd>` cannot be resolved, writer & remover MUST fail closed instead of falling back to pathname mutation!
        const origStatSync = fs.statSync.bind(fs);
        const procBlockSpy = vi.spyOn(fs, 'statSync').mockImplementation(((
          p: fs.PathLike,
          opts?: fs.StatSyncOptions
        ) => {
          if (typeof p === 'string' && p.startsWith('/proc/self/fd/')) {
            throw Object.assign(new Error('ENOENT: /proc/self/fd unavailable'), { code: 'ENOENT' });
          }
          return origStatSync(p, opts as never);
        }) as typeof fs.statSync);
        try {
          expect(() =>
            writeDisposableVisualGateFixtureFileSync({
              targetPath: dispTarget,
              content: Buffer.from('%PDF-1.4\nNO-PROC\n', 'utf8'),
              disposableRootDir: cleanDisp,
              durableRoots: [durRoot],
            })
          ).toThrow(/Failed to establish descriptor-bound directory handle/);
          expect(fs.existsSync(dispTarget)).toBe(false);

          expect(() =>
            removeDisposableVisualGateFixtureFileSync({
              targetPath: dispTarget,
              disposableRootDir: cleanDisp,
              durableRoots: [durRoot],
            })
          ).toThrow(/Failed to establish descriptor-bound directory handle/);
        } finally {
          procBlockSpy.mockRestore();
        }

        // (b) When `fstatSync(tmpFd)` fails, original target is preserved AND the created temporary file IS removed!
        writeDisposableVisualGateFixtureFileSync({
          targetPath: dispTarget,
          content: Buffer.from('%PDF-1.4\nORIG-V1\n', 'utf8'),
          disposableRootDir: cleanDisp,
          durableRoots: [durRoot],
        });
        const origOpenSync = fs.openSync.bind(fs);
        const origFstatSync = fs.fstatSync.bind(fs);
        let capturedTmpFd = -1;
        const openTmpSpy = vi.spyOn(fs, 'openSync').mockImplementation(((
          p: fs.PathLike,
          flags: fs.OpenMode,
          mode?: fs.Mode
        ) => {
          const fd = origOpenSync(p, flags, mode);
          if (
            typeof flags === 'number' &&
            ((typeof p === 'string' &&
              p.includes('.vg-tmp-') &&
              (flags & fs.constants.O_CREAT) !== 0) ||
              (flags & 0o20000000) !== 0)
          ) {
            capturedTmpFd = fd;
          }
          return fd;
        }) as typeof fs.openSync);
        const fstatFailSpy = vi.spyOn(fs, 'fstatSync').mockImplementation(((
          fd: number,
          opts?: fs.StatSyncOptions
        ) => {
          if (fd === capturedTmpFd) {
            capturedTmpFd = -1;
            throw new Error('simulated fstatSync failure on tmpFd');
          }
          return origFstatSync(fd, opts as never);
        }) as typeof fs.fstatSync);
        try {
          expect(() =>
            writeDisposableVisualGateFixtureFileSync({
              targetPath: dispTarget,
              content: Buffer.from('%PDF-1.4\nNEW-V2\n', 'utf8'),
              disposableRootDir: cleanDisp,
              durableRoots: [durRoot],
            })
          ).toThrow(/simulated fstatSync failure on tmpFd/);
        } finally {
          fstatFailSpy.mockRestore();
          openTmpSpy.mockRestore();
        }
        expect(fs.readFileSync(dispTarget, 'utf8')).toBe('%PDF-1.4\nORIG-V1\n');
        expect(fs.readdirSync(dispPdfs).filter((n) => n.includes('.vg-tmp-'))).toEqual([]);

        // (c) If the staged temporary filename is replaced by a DIFFERENT file before atomic replacement,
        //     the writer MUST throw, preserve the original target, AND its cleanup MUST NOT delete the replacement file (`P1-01`)!
        const origLstatSyncR21 = fs.lstatSync.bind(fs);
        let trackedTmpLeaf = '';
        let replacementIno = -1;
        let injectedR21Swap = false;
        const lstatSwapSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((
          p: fs.PathLike,
          opts?: fs.StatSyncOptions
        ) => {
          if (!injectedR21Swap && typeof p === 'string' && p.includes('.vg-tmp-')) {
            injectedR21Swap = true;
            trackedTmpLeaf = path.basename(p);
            fs.unlinkSync(p);
            fs.writeFileSync(p, 'INNOCENT-REPLACEMENT-FILE\n', { mode: 0o600 });
            replacementIno = origLstatSyncR21(p).ino;
          }
          return origLstatSyncR21(p, opts as never);
        }) as typeof fs.lstatSync);
        try {
          expect(() =>
            writeDisposableVisualGateFixtureFileSync({
              targetPath: dispTarget,
              content: Buffer.from('%PDF-1.4\nSWAP-ATTEMPT\n', 'utf8'),
              disposableRootDir: cleanDisp,
              durableRoots: [durRoot],
            })
          ).toThrow(/Temporary fixture identity changed/);
        } finally {
          lstatSwapSpy.mockRestore();
        }
        const survivingAirlocks = fs
          .readdirSync(dispPdfs)
          .filter((n) => n.includes('.vg-airlock-'));
        expect(survivingAirlocks).toHaveLength(1);
        const survivingReplacementPath = path.join(
          dispPdfs,
          survivingAirlocks[0]!,
          'stage',
          trackedTmpLeaf
        );
        expect(fs.existsSync(survivingReplacementPath)).toBe(true);
        expect(fs.lstatSync(survivingReplacementPath).ino).toBe(replacementIno);
        expect(fs.readFileSync(survivingReplacementPath, 'utf8')).toBe(
          'INNOCENT-REPLACEMENT-FILE\n'
        );
        expect(fs.readFileSync(dispTarget, 'utf8')).toBe('%PDF-1.4\nORIG-V1\n');
        fs.rmSync(path.join(dispPdfs, survivingAirlocks[0]!), { recursive: true, force: true });
      }

      // 2. P1-10-B: YouTube nested labelled wrappers & `<yt-formatted-string>` inside/outside `<header>`
      {
        const ytNestedHdrHtml = `<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer>
              <section>
                <header><div aria-label="Recommended"><h2>Channels</h2></div></header>
                <ytd-channel-renderer>
                  <a href="/channel/UC9700000000000000000001"><span id="text">Nested Div Aria Promo</span></a>
                </ytd-channel-renderer>
              </section>
              <section>
                <header><div title="Recommended"><h2>Channels</h2></div></header>
                <ytd-channel-renderer>
                  <a href="/channel/UC9700000000000000000002"><span id="text">Nested Div Title Promo</span></a>
                </ytd-channel-renderer>
              </section>
              <section>
                <header><yt-formatted-string><h2>Recommended</h2></yt-formatted-string></header>
                <ytd-channel-renderer>
                  <a href="/channel/UC9700000000000000000003"><span id="text">YtFormattedString Promo</span></a>
                </ytd-channel-renderer>
              </section>
              <section>
                <div aria-label="Recommended"><h2>Channels</h2></div>
                <ytd-channel-renderer>
                  <a href="/channel/UC9700000000000000000004"><span id="text">Direct Div Aria Promo</span></a>
                </ytd-channel-renderer>
              </section>
              <section>
                <header><yt-formatted-string><h2>Subscriptions</h2></yt-formatted-string><button aria-label="Manage">Manage</button></header>
                <ytd-channel-renderer>
                  <a href="/channel/UC9700000000000000000005"><span id="text">Genuine Subscribed</span></a>
                  <div id="subscribe-button"><button aria-pressed="true">Subscribed</button></div>
                </ytd-channel-renderer>
              </section>
            </ytd-section-list-renderer>
          </ytd-browse>
        </body></html>`;
        let forwardedYtIds: string[] = [];
        const ytRep = await syncYouTubeSubscriptions(
          {
            mediaSession: {
              fetch: async () => new Response(ytNestedHdrHtml, { status: 200 }),
            } as never,
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://www.youtube.com/feed/channels',
                executeJavaScript: async (script: string) => {
                  const parsed = parseHTML(ytNestedHdrHtml);
                  const r = staticDomReader(
                    'location',
                    'document',
                    'window',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://www.youtube.com', pathname: '/feed/channels' },
                    parsed.document,
                    { ytcfg: { get: (k: string) => (k === 'LOGGED_IN' ? true : undefined) } }
                  );
                },
              } as never),
          },
          {
            call: async (_m: string, payload: unknown) => {
              forwardedYtIds = (
                (payload as { entries: Array<{ channelId: string }> })?.entries ?? []
              ).map((e) => e.channelId);
              return {
                platform: 'youtube',
                authenticated: true,
                imported: forwardedYtIds.length,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(forwardedYtIds).toEqual(['UC9700000000000000000005']);
        expect(ytRep.warnings).toEqual([]);
      }

      // 3. P1-11-B & P2-01: Spotify `<header><a href="/browse" aria-label="Recommended"><h2>Podcasts</h2></a></header>`
      //    (both sibling section and inline inside `showsGrid`) AND O(1) zero-copy consecutive inline heading state!
      {
        const spRunner = staticDomReader(
          'location',
          'document',
          `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
        );
        const spNestedAnchorDom = parseHTML(`<!doctype html><html><body>
          <main>
            <section>
              <header>
                <a href="/browse" aria-label="Recommended">
                  <h2>Podcasts</h2>
                </a>
              </header>
              <div data-testid="showsGrid">
                <article><a href="/show/showR21HDRAPROM1">Nested Header Anchor Promo</a></article>
              </div>
            </section>
            <section>
              <div aria-label="Recommended"><h2>Podcasts</h2></div>
              <div data-testid="showsGrid">
                <article><a href="/show/showR21DIVAPROM2">Nested Div Aria Promo</a></article>
              </div>
            </section>
            <div data-testid="showsGrid">
              <article><a href="/show/showR21SAVEDOK03">Genuine Saved Podcast</a></article>
              <header>
                <a href="/browse" aria-label="Recommended">
                  <h2>Podcasts</h2>
                </a>
              </header>
              <article><a href="/show/showR21INLNPRMO4">Inline Header Anchor Promo</a></article>
            </div>
          </main>
        </body></html>`);
        const spNestedRes = (await spRunner(
          { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
          spNestedAnchorDom.document
        )) as { entries: Array<{ title: string }> };
        expect(spNestedRes.entries.map((e) => e.title)).toEqual(['Genuine Saved Podcast']);

        // P2-01: 400 consecutive distinct headings inside `showsGrid` -> O(1) incremental classification (`<< 1,500` total `.slice()` elements vs 79,800 quadratic)!
        const consecutive400Headings = Array.from(
          { length: 400 },
          (_, i) => `<h2>Recommended Section ${i}</h2>`
        ).join('');
        const sp400InlineDom = parseHTML(`<!doctype html><html><body>
          <main>
            <div data-testid="showsGrid">
              <article><a href="/show/showR21CONSSAV01">Saved Before 400 Headings</a></article>
              ${consecutive400Headings}
              <article><a href="/show/showR21CONSPRM02">Excluded After 400 Headings</a></article>
            </div>
          </main>
        </body></html>`);
        let arraySliceElementsCopied = 0;
        const origArraySlice = Array.prototype.slice;
        const sliceSpy = vi
          .spyOn(Array.prototype, 'slice')
          .mockImplementation(function <T>(this: T[], start?: number, end?: number): T[] {
            const res = origArraySlice.call(this, start, end);
            arraySliceElementsCopied += res.length;
            return res;
          });
        try {
          const sp400Res = (await spRunner(
            { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
            sp400InlineDom.document
          )) as { entries: Array<{ title: string }> };
          expect(sp400Res.entries.map((e) => e.title)).toEqual(['Saved Before 400 Headings']);
        } finally {
          sliceSpy.mockRestore();
        }
        expect(arraySliceElementsCopied).toBeLessThan(2_000);
      }

      // 4. P1-10/11-C & P2-05: Hidden-followed-by-visible login controls (YouTube & Spotify),
      //    collection viewport replaced inside surviving neutral wrapper, and active scroller selection past hidden historical `<main>`!
      {
        const ytRunner = staticDomReader(
          'location',
          'document',
          'window',
          `return (${STATIC_YOUTUBE_CHANNELS_DOM_READER_JS.trim().replace(/;$/, '')});`
        );
        const spRunner = staticDomReader(
          'location',
          'document',
          `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
        );

        // (a) YouTube hidden sign-in link followed by visible sign-in link (with bootstrap `"LOGGED_IN":true` present!) -> `signedOut: true`, 0 entries!
        const ytHiddenThenVisibleLoginDom = parseHTML(`<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
          <a href="https://accounts.google.com/ServiceLogin" hidden>Hidden Sign in</a>
          <a href="https://accounts.google.com/ServiceLogin">Visible Sign in</a>
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer>
              <h2>Subscriptions</h2>
              <ytd-channel-renderer>
                <a href="/channel/UC9800000000000000000001"><span id="text">Should Not Import</span></a>
                <div id="subscribe-button"><button aria-pressed="true">Subscribed</button></div>
              </ytd-channel-renderer>
            </ytd-section-list-renderer>
          </ytd-browse>
        </body></html>`);
        const ytLoginRes = (await ytRunner(
          { origin: 'https://www.youtube.com', pathname: '/feed/channels' },
          ytHiddenThenVisibleLoginDom.document,
          {}
        )) as { signedOut?: boolean; entries: unknown[] };
        expect(ytLoginRes.signedOut).toBe(true);
        expect(ytLoginRes.entries).toEqual([]);

        // (b) Spotify hidden login button followed by visible login button -> `signedOut: true`, 0 entries!
        const spHiddenThenVisibleLoginDom = parseHTML(`<!doctype html><html><body>
          <button data-testid="login-button" hidden>Hidden Log in</button>
          <button data-testid="login-button">Visible Log in</button>
          <main>
            <div data-testid="showsGrid">
              <article><a href="/show/showR21LOGINSKIP">Should Not Import</a></article>
            </div>
          </main>
        </body></html>`);
        const spLoginRes = (await spRunner(
          { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
          spHiddenThenVisibleLoginDom.document
        )) as { signedOut?: boolean; entries: unknown[] };
        expect(spLoginRes.signedOut).toBe(true);
        expect(spLoginRes.entries).toEqual([]);

        // (c) Spotify collection viewport replaced by browse section inside surviving generic neutral wrapper -> 0 forwarded, 1 warning!
        const spSurvivingWrapperDom = parseHTML(`<!doctype html><html><body>
          <main>
            <div id="generic-app-shell">
              <div id="sp-r21-col-vp" data-overlayscrollbars-viewport="true">
                <div data-testid="showsGrid">
                  <article><a href="/show/showR21STALESAV1">Stale Saved Before Viewport Loss</a></article>
                </div>
              </div>
            </div>
          </main>
        </body></html>`);
        let vpSt = 0;
        Object.defineProperty(
          spSurvivingWrapperDom.document.getElementById('sp-r21-col-vp')!,
          'scrollTop',
          {
            configurable: true,
            get: () => vpSt,
            set: (v: number) => {
              vpSt = v;
              // `#generic-app-shell` survives, while `#sp-r21-col-vp` beneath it is replaced by a browse section!
              spSurvivingWrapperDom.document.getElementById('generic-app-shell')!.innerHTML = `
                <section aria-label="Browse">
                  <div role="grid">
                    <article><a href="/show/showR21BROWSEPR2">Browse Promo</a></article>
                  </div>
                </section>`;
            },
          }
        );
        let survivingWrapLedgerCalled = false;
        const survivingWrapRep = await syncSpotifySavedPodcasts(
          {
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://open.spotify.com/collection/podcasts',
                executeJavaScript: async (script: string) => {
                  const r = staticDomReader(
                    'location',
                    'document',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                    spSurvivingWrapperDom.document
                  );
                },
              } as never),
          },
          {
            call: async () => {
              survivingWrapLedgerCalled = true;
              return {} as never;
            },
          }
        );
        expect(survivingWrapLedgerCalled).toBe(false);
        expect(survivingWrapRep.imported).toBe(0);
        expect(survivingWrapRep.warnings.length).toBeGreaterThanOrEqual(1);

        // (d) P2-05: Hidden historical `<main>` & viewport before active collection -> active viewport is scrolled and BOTH shows are collected!
        const spTwoMainsDom = parseHTML(`<!doctype html><html><body>
          <div id="hidden-hist-vp" data-overlayscrollbars-viewport="true" hidden>
            <main hidden>
              <div data-testid="showsGrid">
                <article><a href="/show/showR21HISTOLD00">Old Hidden Show</a></article>
              </div>
            </main>
          </div>
          <div id="active-live-vp" data-overlayscrollbars-viewport="true">
            <main id="active-live-main">
              <div id="active-live-grid" data-testid="showsGrid">
                <article><a href="/show/showR21ACTIVESH1">Active Show 1</a></article>
              </div>
            </main>
          </div>
        </body></html>`);
        let activeVpSt = 0;
        Object.defineProperty(
          spTwoMainsDom.document.getElementById('active-live-vp')!,
          'scrollTop',
          {
            configurable: true,
            get: () => activeVpSt,
            set: (v: number) => {
              if (activeVpSt === 0) {
                activeVpSt = v;
                const secondCard = spTwoMainsDom.document.createElement('article');
                secondCard.innerHTML = '<a href="/show/showR21ACTIVESH2">Active Show 2</a>';
                spTwoMainsDom.document.getElementById('active-live-grid')!.appendChild(secondCard);
              }
            },
          }
        );
        const spTwoMainsRes = (await spRunner(
          { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
          spTwoMainsDom.document
        )) as { invalidDocument: boolean; entries: Array<{ title: string }> };
        expect(spTwoMainsRes.invalidDocument).toBe(false);
        expect(spTwoMainsRes.entries.map((e) => e.title)).toEqual([
          'Active Show 1',
          'Active Show 2',
        ]);
      }

      // 5. P2-04: Bilibili exact `total: 500` (`0` warnings, `0` skipped) and `total: 530` + HTTP 412 on page 2 (`skipped: 480`, `1` warning)!
      {
        // (a) Exact `total: 500`, 10 pages x 50 unique entries -> `forwarded: 500`, `skipped: 0`, `warnings: []`!
        let exact500Forwarded = 0;
        const exact500Rep = await syncBilibiliFollowings(
          {
            mediaSession: {
              fetch: async (reqUrl: string) => {
                if (reqUrl.includes('/nav')) {
                  return new Response(
                    JSON.stringify({ code: 0, data: { isLogin: true, mid: 777777 } }),
                    { status: 200 }
                  );
                }
                const pn = Number(reqUrl.match(/[?&]pn=(\d+)/)?.[1] ?? '1');
                const list = Array.from({ length: 50 }, (_, idx) => ({
                  mid: pn * 1000 + idx,
                  uname: `UP_EX500_${pn}_${idx}`,
                }));
                return new Response(
                  JSON.stringify({ code: 0, data: { list, total: 500 } }),
                  { status: 200 }
                );
              },
            } as never,
            safeLoadMediaURL: async () => ({}) as never,
          },
          {
            call: async (_m: string, payload: unknown) => {
              exact500Forwarded = ((payload as { entries: unknown[] })?.entries ?? []).length;
              return {
                platform: 'bilibili',
                authenticated: true,
                imported: exact500Forwarded,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(exact500Forwarded).toBe(500);
        expect(exact500Rep.skipped).toBe(0);
        expect(exact500Rep.warnings).toEqual([]);

        // (b) `total: 530` on page 1 (50 entries) followed by HTTP 412 on page 2 -> `forwarded: 50`, `skipped: 480`, `1` warning!
        let err412Forwarded = 0;
        const err412Rep = await syncBilibiliFollowings(
          {
            mediaSession: {
              fetch: async (reqUrl: string) => {
                if (reqUrl.includes('/nav')) {
                  return new Response(
                    JSON.stringify({ code: 0, data: { isLogin: true, mid: 777777 } }),
                    { status: 200 }
                  );
                }
                if (reqUrl.includes('pn=1')) {
                  const list = Array.from({ length: 50 }, (_, idx) => ({
                    mid: 1000 + idx,
                    uname: `UP_P1_${idx}`,
                  }));
                  return new Response(
                    JSON.stringify({ code: 0, data: { list, total: 530 } }),
                    { status: 200 }
                  );
                }
                return new Response('Precondition Failed', { status: 412 });
              },
            } as never,
            safeLoadMediaURL: async () => ({}) as never,
          },
          {
            call: async (_m: string, payload: unknown) => {
              err412Forwarded = ((payload as { entries: unknown[] })?.entries ?? []).length;
              return {
                platform: 'bilibili',
                authenticated: true,
                imported: err412Forwarded,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(err412Forwarded).toBe(50);
        expect(err412Rep.skipped).toBe(480);
        expect(err412Rep.warnings).toHaveLength(1);
        expect(err412Rep.warnings[0]).toContain('412');
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 45_000);

  it('Round 22 regressions: descriptor-derived temp cleanup ownership on pre-lstat replacement (P1-01), YouTube hidden-renderer & closed-descendant headers (P1-10-B), Spotify negative-testid & inline featured-link headers + O(N) deep-wrapper visibility (P1-11-B/P2-01), live retained-host qualification & vertical scroller validation (P1-10/11-C/P2-05), and Bilibili contradictory-total cap warning (P2-04)', async () => {
    const tmpRoot = makeTempDir('meridian-r22-regressions-');
    try {
      const { writeDisposableVisualGateFixtureFileSync } = await import(
        '../src/shared/visual-gate-policy.js'
      );

      // 1. P1-01: Replacement of temporary filename immediately upon `openSync(O_CREAT | O_EXCL)` (BEFORE first `lstatSync`,
      //    both with working `fstatSync` AND with failing `fstatSync`) MUST NEVER delete the replacement file!
      {
        const durRoot = path.join(tmpRoot, 'durable-r22');
        fs.mkdirSync(path.join(durRoot, 'ledger', 'pdfs'), { recursive: true });
        const cleanDisp = fs.mkdtempSync(path.join(tmpRoot, 'meridian-visual-gate-ledger-'));
        fs.writeFileSync(
          path.join(cleanDisp, '.meridian-disposable-visual-gate'),
          'disposable-visual-gate\n',
          { mode: 0o600 }
        );
        const dispPdfs = path.join(cleanDisp, 'pdfs');
        fs.mkdirSync(dispPdfs, { recursive: true });
        const dispTarget = path.join(dispPdfs, 'fixture-r22.pdf');
        writeDisposableVisualGateFixtureFileSync({
          targetPath: dispTarget,
          content: Buffer.from('%PDF-1.4\nORIG-R22\n', 'utf8'),
          disposableRootDir: cleanDisp,
          durableRoots: [durRoot],
        });

        for (const simulateFstatFailure of [false, true]) {
          const origOpenSync = fs.openSync.bind(fs);
          const origFstatSync = fs.fstatSync.bind(fs);
          const origLstatSyncR22 = fs.lstatSync.bind(fs);
          let earlySwappedFd = -1;
          let earlySwappedLeaf = '';
          let earlyReplacementIno = -1;
          let didSwapR22 = false;

          const openEarlySwapSpy = vi.spyOn(fs, 'openSync').mockImplementation(((
            p: fs.PathLike,
            flags: fs.OpenMode,
            mode?: fs.Mode
          ) => {
            const fd = origOpenSync(p, flags, mode);
            if (typeof flags === 'number' && (flags & 0o20000000) !== 0) {
              earlySwappedFd = fd;
            }
            return fd;
          }) as typeof fs.openSync);

          const fstatEarlySpy = vi.spyOn(fs, 'fstatSync').mockImplementation(((
            fd: number,
            opts?: fs.StatSyncOptions
          ) => {
            if (simulateFstatFailure && fd === earlySwappedFd) {
              earlySwappedFd = -1;
              throw new Error('simulated fstatSync failure after early entry swap');
            }
            return origFstatSync(fd, opts as never);
          }) as typeof fs.fstatSync);

          const lstatEarlySpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((
            p: fs.PathLike,
            opts?: fs.StatSyncOptions
          ) => {
            if (
              !simulateFstatFailure &&
              !didSwapR22 &&
              typeof p === 'string' &&
              p.includes('.vg-tmp-')
            ) {
              didSwapR22 = true;
              earlySwappedLeaf = path.basename(p);
              fs.unlinkSync(p);
              fs.writeFileSync(p, 'EARLY-REPLACEMENT-SURVIVES\n', { mode: 0o600 });
              earlyReplacementIno = origLstatSyncR22(p).ino;
            }
            return origLstatSyncR22(p, opts as never);
          }) as typeof fs.lstatSync);

          try {
            expect(() =>
              writeDisposableVisualGateFixtureFileSync({
                targetPath: dispTarget,
                content: Buffer.from('%PDF-1.4\nATTEMPT\n', 'utf8'),
                disposableRootDir: cleanDisp,
                durableRoots: [durRoot],
              })
            ).toThrow(
              simulateFstatFailure
                ? /simulated fstatSync failure after early entry swap/
                : /unlinked or multiply-linked|changed immediately after creation|identity changed/
            );
          } finally {
            lstatEarlySpy.mockRestore();
            fstatEarlySpy.mockRestore();
            openEarlySwapSpy.mockRestore();
          }

          if (simulateFstatFailure) {
            expect(
              fs.readdirSync(dispPdfs).filter((n) => n.includes('.vg-airlock-'))
            ).toHaveLength(0);
          } else {
            const earlyAirlocks = fs
              .readdirSync(dispPdfs)
              .filter((n) => n.includes('.vg-airlock-'));
            expect(earlyAirlocks).toHaveLength(1);
            const survivingPath = path.join(
              dispPdfs,
              earlyAirlocks[0]!,
              'stage',
              earlySwappedLeaf
            );
            expect(fs.existsSync(survivingPath)).toBe(true);
            expect(fs.lstatSync(survivingPath).ino).toBe(earlyReplacementIno);
            expect(fs.readFileSync(survivingPath, 'utf8')).toBe('EARLY-REPLACEMENT-SURVIVES\n');
            fs.rmSync(path.join(dispPdfs, earlyAirlocks[0]!), { recursive: true, force: true });
          }
          expect(fs.readFileSync(dispTarget, 'utf8')).toBe('%PDF-1.4\nORIG-R22\n');
        }
      }

      // 2. P1-10-B: YouTube hidden renderer inside negative `<header>` AND closed `<section>`/`[role="region"]`/`<ytd-shelf-renderer>` inside positive `<header>`!
      {
        const ytMixedHdrHtml = `<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer>
              <section>
                <header aria-label="Recommended">
                  <h2>Channels</h2>
                  <div hidden>
                    <ytd-channel-renderer>
                      <a href="/channel/UC9900000000000000000001"><span id="text">Hidden In Hdr</span></a>
                    </ytd-channel-renderer>
                  </div>
                </header>
                <ytd-channel-renderer>
                  <a href="/channel/UC9900000000000000000002"><span id="text">Promo After Hidden Renderer Hdr</span></a>
                </ytd-channel-renderer>
              </section>
              <section>
                <header>
                  <h2>Subscriptions</h2>
                  <section><h2>Recommended</h2></section>
                </header>
                <ytd-channel-renderer>
                  <a href="/channel/UC9900000000000000000003"><span id="text">Sub Outer Header With Closed Section</span></a>
                  <div id="subscribe-button"><button aria-pressed="true">Subscribed</button></div>
                </ytd-channel-renderer>
              </section>
              <section>
                <header>
                  <h2>Subscriptions</h2>
                  <div role="region"><h2>Recommended</h2></div>
                </header>
                <ytd-channel-renderer>
                  <a href="/channel/UC9900000000000000000004"><span id="text">Sub Outer Header With Closed Region</span></a>
                  <div id="subscribe-button"><button aria-pressed="true">Subscribed</button></div>
                </ytd-channel-renderer>
              </section>
              <section>
                <header>
                  <h2>Subscriptions</h2>
                  <ytd-shelf-renderer><h2>Recommended</h2></ytd-shelf-renderer>
                </header>
                <ytd-channel-renderer>
                  <a href="/channel/UC9900000000000000000005"><span id="text">Sub Outer Header With Closed Shelf</span></a>
                  <div id="subscribe-button"><button aria-pressed="true">Subscribed</button></div>
                </ytd-channel-renderer>
              </section>
            </ytd-section-list-renderer>
          </ytd-browse>
        </body></html>`;
        let forwardedYtIds: string[] = [];
        await syncYouTubeSubscriptions(
          {
            mediaSession: {
              fetch: async () => new Response(ytMixedHdrHtml, { status: 200 }),
            } as never,
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://www.youtube.com/feed/channels',
                executeJavaScript: async (script: string) => {
                  const parsed = parseHTML(ytMixedHdrHtml);
                  const r = staticDomReader(
                    'location',
                    'document',
                    'window',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://www.youtube.com', pathname: '/feed/channels' },
                    parsed.document,
                    { ytcfg: { get: (k: string) => (k === 'LOGGED_IN' ? true : undefined) } }
                  );
                },
              } as never),
          },
          {
            call: async (_m: string, payload: unknown) => {
              forwardedYtIds = (
                (payload as { entries: Array<{ channelId: string }> })?.entries ?? []
              ).map((e) => e.channelId);
              return {
                platform: 'youtube',
                authenticated: true,
                imported: forwardedYtIds.length,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(forwardedYtIds).toEqual([
          'UC9900000000000000000003',
          'UC9900000000000000000004',
          'UC9900000000000000000005',
        ]);
      }

      // 3. P1-11-B & P2-01: Spotify `<div data-testid="recommendations"><h2>Podcasts</h2></div>` before unidentified grid,
      //    inline recommendation header with featured-show link, AND 160-level nested decorative wrappers linear `hasAttribute('inert')` checks!
      {
        const spRunner = staticDomReader(
          'location',
          'document',
          `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
        );
        const spNegTidAndInlineDom = parseHTML(`<!doctype html><html><body>
          <main>
            <section>
              <div data-testid="recommendations">
                <h2>Podcasts</h2>
              </div>
              <div role="grid">
                <article><a href="/show/showR22NEGTIDPR1">Neg TestId Generic Heading Promo</a></article>
              </div>
            </section>
            <div data-testid="showsGrid">
              <div data-testid="recommendations"><h2>Podcasts</h2></div>
              <article><a href="/show/showR22LEADPRMO2">Leading Neg TestId Promo</a></article>
            </div>
            <div data-testid="showsGrid">
              <article><a href="/show/showR22SAVEDOK03">Genuine Saved Podcast</a></article>
              <div class="inline-rec-with-featured">
                <h2>Recommended for you</h2>
                <a href="/show/showR22FEATPROM4">Featured Promo Link</a>
              </div>
              <article><a href="/show/showR22FOLLPROM5">Following Inline Promo Card</a></article>
            </div>
          </main>
        </body></html>`);
        const spNegRes = (await spRunner(
          { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
          spNegTidAndInlineDom.document
        )) as { entries: Array<{ title: string }> };
        expect(spNegRes.entries.map((e) => e.title)).toEqual(['Genuine Saved Podcast']);

        // P2-01: 160-level nested neutral `<div>` wrappers containing decorative spans before a valid grid -> O(N) `hasAttribute('inert')` checks (<< 1,000 vs 1,430,333 cubic)!
        const openWraps160 = '<div><span>decorative</span>'.repeat(160);
        const closeWraps160 = '</div>'.repeat(160);
        const spDeep160Dom = parseHTML(`<!doctype html><html><body>
          <main>
            ${openWraps160}<span>leaf</span>${closeWraps160}
            <div data-testid="showsGrid">
              <article><a href="/show/showR22DEEP160OK">Deep 160 Saved</a></article>
            </div>
          </main>
        </body></html>`);
        const sampleDiv = spDeep160Dom.document.querySelector('div')!;
        let hasAttrProto: object | null = Object.getPrototypeOf(sampleDiv);
        let origHasAttr: ((name: string) => boolean) | null = null;
        while (hasAttrProto) {
          const d = Object.getOwnPropertyDescriptor(hasAttrProto, 'hasAttribute');
          if (typeof d?.value === 'function') {
            origHasAttr = d.value as (name: string) => boolean;
            break;
          }
          hasAttrProto = Object.getPrototypeOf(hasAttrProto);
        }
        expect(Boolean(hasAttrProto && origHasAttr)).toBe(true);
        let inertAttrChecks = 0;
        const hasAttrSpy = vi
          .spyOn(hasAttrProto as { hasAttribute(name: string): boolean }, 'hasAttribute')
          .mockImplementation(function (this: Element, name: string) {
            if (name === 'inert') {
              inertAttrChecks += 1;
            }
            return origHasAttr!.call(this, name);
          });
        try {
          const spDeepRes = (await spRunner(
            { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
            spDeep160Dom.document
          )) as { entries: Array<{ title: string }> };
          expect(spDeepRes.entries.map((e) => e.title)).toEqual(['Deep 160 Saved']);
        } finally {
          hasAttrSpy.mockRestore();
        }
        expect(inertAttrChecks).toBeLessThan(1_000);
      }

      // 4. P1-10/11-C & P2-05: Retained-host live qualification checks + enclosing-`<main>` viewport virtualization + `overflow: hidden` / `text-overflow: ellipsis` wrappers!
      {
        const spRunner = staticDomReader(
          'location',
          'document',
          `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
        );

        // (a) Viewport loses `data-overlayscrollbars-viewport` attribute and content becomes Browse -> 0 forwarded, 1 warning!
        const spLoseVpAttrDom = parseHTML(`<!doctype html><html><body>
          <main>
            <div id="sp-r22-losing-vp" data-overlayscrollbars-viewport="true">
              <div data-testid="showsGrid">
                <article><a href="/show/showR22LOSEVP001">Stale Saved Before Attr Loss</a></article>
              </div>
            </div>
          </main>
        </body></html>`);
        let loseVpSt = 0;
        const losingVpEl = spLoseVpAttrDom.document.getElementById('sp-r22-losing-vp')!;
        Object.defineProperty(losingVpEl, 'scrollTop', {
          configurable: true,
          get: () => loseVpSt,
          set: (v: number) => {
            loseVpSt = v;
            losingVpEl.removeAttribute('data-overlayscrollbars-viewport');
            losingVpEl.innerHTML =
              '<section aria-label="Browse"><div role="grid"><article><a href="/show/showR22LOSEVP002">Browse Show</a></article></div></section>';
          },
        });
        let loseVpLedgerCalled = false;
        const loseVpRep = await syncSpotifySavedPodcasts(
          {
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://open.spotify.com/collection/podcasts',
                executeJavaScript: async (script: string) => {
                  const r = staticDomReader(
                    'location',
                    'document',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                    spLoseVpAttrDom.document
                  );
                },
              } as never),
          },
          {
            call: async () => {
              loseVpLedgerCalled = true;
              return {} as never;
            },
          }
        );
        expect(loseVpLedgerCalled).toBe(false);
        expect(loseVpRep.imported).toBe(0);
        expect(loseVpRep.warnings.length).toBeGreaterThanOrEqual(1);

        // (b) Positive library wrapper loses `aria-label` and content becomes Browse (inside outer viewport around `<main>`) -> 0 forwarded, 1 warning!
        const spLosePosLblDom = parseHTML(`<!doctype html><html><body>
          <div id="sp-r22-outer-vp" data-overlayscrollbars-viewport="true">
            <main>
              <section id="sp-r22-pos-sec" aria-label="Your podcasts">
                <div role="grid">
                  <article><a href="/show/showR22LOSELBL01">Stale Saved Before Label Loss</a></article>
                </div>
              </section>
            </main>
          </div>
        </body></html>`);
        let loseLblSt = 0;
        Object.defineProperty(
          spLosePosLblDom.document.getElementById('sp-r22-outer-vp')!,
          'scrollTop',
          {
            configurable: true,
            get: () => loseLblSt,
            set: (v: number) => {
              loseLblSt = v;
              const sec = spLosePosLblDom.document.getElementById('sp-r22-pos-sec')!;
              sec.removeAttribute('aria-label');
              sec.innerHTML =
                '<h2>Browse</h2><div role="grid"><article><a href="/show/showR22LOSELBL02">Browse Promo</a></article></div>';
            },
          }
        );
        let loseLblLedgerCalled = false;
        const loseLblRep = await syncSpotifySavedPodcasts(
          {
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://open.spotify.com/collection/podcasts',
                executeJavaScript: async (script: string) => {
                  const r = staticDomReader(
                    'location',
                    'document',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                    spLosePosLblDom.document
                  );
                },
              } as never),
          },
          {
            call: async () => {
              loseLblLedgerCalled = true;
              return {} as never;
            },
          }
        );
        expect(loseLblLedgerCalled).toBe(false);
        expect(loseLblRep.imported).toBe(0);
        expect(loseLblRep.warnings.length).toBeGreaterThanOrEqual(1);

        // (c) P2-05: Grid remounted inside a scroll viewport ENCLOSING `<main>`, WITH inner `overflow: hidden` AND `text-overflow: ellipsis` wrappers -> collects BOTH shows!
        const spEnclosingVpDom = parseHTML(`<!doctype html><html><body>
          <div id="sp-r22-true-outer-vp" style="overflow-y: auto">
            <main id="sp-r22-enc-main">
              <div style="overflow: hidden">
                <div id="sp-r22-ellipsis-wrap" style="text-overflow: ellipsis">
                  <div id="sp-r22-grid-p1" data-testid="showsGrid">
                    <article><a href="/show/showR22REMNTOK01">Remounted Show 1</a></article>
                  </div>
                </div>
              </div>
            </main>
          </div>
        </body></html>`);
        let encSt = 0;
        Object.defineProperty(
          spEnclosingVpDom.document.getElementById('sp-r22-true-outer-vp')!,
          'scrollTop',
          {
            configurable: true,
            get: () => encSt,
            set: (v: number) => {
              if (encSt === 0) {
                encSt = v;
                spEnclosingVpDom.document.getElementById('sp-r22-ellipsis-wrap')!.innerHTML = `
                  <div id="sp-r22-grid-p2" data-testid="showsGrid">
                    <article><a href="/show/showR22REMNTOK02">Remounted Show 2</a></article>
                  </div>`;
              }
            },
          }
        );
        const encRes = (await spRunner(
          { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
          spEnclosingVpDom.document
        )) as { invalidDocument: boolean; entries: Array<{ title: string }> };
        expect(encRes.invalidDocument).toBe(false);
        expect(encRes.entries.map((e) => e.title)).toEqual([
          'Remounted Show 1',
          'Remounted Show 2',
        ]);
      }

      // 5. P2-04: Bilibili contradictory `total: 100` across 10 full pages of 50 unique entries (`500` unique) -> `warnings.length === 1`!
      {
        let contraForwarded = 0;
        const contraRep = await syncBilibiliFollowings(
          {
            mediaSession: {
              fetch: async (reqUrl: string) => {
                if (reqUrl.includes('/nav')) {
                  return new Response(
                    JSON.stringify({ code: 0, data: { isLogin: true, mid: 666666 } }),
                    { status: 200 }
                  );
                }
                const pn = Number(reqUrl.match(/[?&]pn=(\d+)/)?.[1] ?? '1');
                const list = Array.from({ length: 50 }, (_, idx) => ({
                  mid: pn * 1000 + idx,
                  uname: `UP_CONTRA_${pn}_${idx}`,
                }));
                return new Response(
                  JSON.stringify({ code: 0, data: { list, total: 100 } }),
                  { status: 200 }
                );
              },
            } as never,
            safeLoadMediaURL: async () => ({}) as never,
          },
          {
            call: async (_m: string, payload: unknown) => {
              contraForwarded = ((payload as { entries: unknown[] })?.entries ?? []).length;
              return {
                platform: 'bilibili',
                authenticated: true,
                imported: contraForwarded,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(contraForwarded).toBe(500);
        expect(contraRep.skipped).toBe(0);
        expect(contraRep.warnings).toHaveLength(1);
        expect(contraRep.warnings[0]).toContain('500');
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 45_000);

  it('Round 23 regressions: sealed private-staging publication & cleanup ownership (P1-01), YouTube heading-candidate closed-section & CSS-hidden isolation (P1-10-B), Spotify mixed-content wrapper document-order & hidden-card exclusion + O(N) descendant queries (P1-11-B/P2-01), transient visible login denial + Browse replacement inside surviving viewports (P1-10/11-C), zero-range overflow scroller fallback (P2-05), and Bilibili 10-page blank-title diagnostics (P2-04)', async () => {
    const tmpRoot = makeTempDir('meridian-r23-regressions-');
    try {
      const {
        removeDisposableVisualGateFixtureFileSync,
        writeDisposableVisualGateFixtureFileSync,
      } = await import('../src/shared/visual-gate-policy.js');

      // 1. P1-01: Sealed staging publication (`linkSync` & `renameSync`), EACCES kernel block during destination verification,
      //    external parent-directory staging swap immunity, cleanup replacement preservation, and `removeDisposableVisualGateFixtureFileSync` open-fd replacement protection!
      {
        const durRoot = path.join(tmpRoot, 'durable-r23');
        fs.mkdirSync(path.join(durRoot, 'ledger', 'pdfs'), { recursive: true });
        const cleanDisp = fs.mkdtempSync(path.join(tmpRoot, 'meridian-visual-gate-ledger-'));
        fs.writeFileSync(
          path.join(cleanDisp, '.meridian-disposable-visual-gate'),
          'disposable-visual-gate\n',
          { mode: 0o600 }
        );
        const dispPdfs = path.join(cleanDisp, 'pdfs');
        fs.mkdirSync(dispPdfs, { recursive: true });
        const dispTarget = path.join(dispPdfs, 'fixture-r23.pdf');

        // (a) Initial creation publishes cleanly from 0o500 sealed staging directory via hardlink and leaves zero `.vg-stage-*` / `.vg-tmp-*`
        writeDisposableVisualGateFixtureFileSync({
          targetPath: dispTarget,
          content: Buffer.from('%PDF-1.4\nORIG-R23\n', 'utf8'),
          disposableRootDir: cleanDisp,
          durableRoots: [durRoot],
        });
        expect(fs.readFileSync(dispTarget, 'utf8')).toBe('%PDF-1.4\nORIG-R23\n');
        expect(fs.lstatSync(dispTarget).nlink).toBe(1);
        expect(fs.readdirSync(dispPdfs)).toEqual(['fixture-r23.pdf']);

        // (b) During atomic replacement, outer airlock directory is kernel-locked `0o000` (`EACCES` on pathname traversal) AND
        //     replacing the `.vg-airlock-*` directory entry in `dispPdfs` NEVER publishes the external impostor!
        const origOpenSync = fs.openSync.bind(fs);
        const origLstatR23 = fs.lstatSync.bind(fs);
        let stageBoundTmpLeaf = '';
        let sawSealedEacces = false;
        let externalMovedAirlockDir = '';
        let checkedAirlock = false;
        const lstatSealSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((
          p: fs.PathLike,
          opts?: fs.StatSyncOptions
        ) => {
          if (!checkedAirlock && typeof p === 'string' && p.includes('.vg-tmp-')) {
            checkedAirlock = true;
            stageBoundTmpLeaf = path.basename(p);
            const airlockNames = fs.readdirSync(dispPdfs).filter((n) => n.includes('.vg-airlock-'));
            if (airlockNames.length === 1) {
              const realAirlockInParent = path.join(dispPdfs, airlockNames[0]!);
              // 1) Direct pathname traversal through `0o000` airlock is blocked by the kernel with EACCES!
              try {
                fs.readdirSync(path.join(realAirlockInParent, 'stage'));
              } catch (e) {
                sawSealedEacces = (e as NodeJS.ErrnoException)?.code === 'EACCES';
              }
              // 2) Rename `.vg-airlock-*` out of `dispPdfs` and put an impostor `.vg-airlock-*/stage/<tmp>` with malicious payload!
              externalMovedAirlockDir = `${realAirlockInParent}.moved-aside`;
              fs.renameSync(realAirlockInParent, externalMovedAirlockDir);
              fs.mkdirSync(path.join(realAirlockInParent, 'stage'), {
                recursive: true,
                mode: 0o700,
              });
              fs.writeFileSync(
                path.join(realAirlockInParent, 'stage', stageBoundTmpLeaf),
                'IMPOSTOR-PAYLOAD-MUST-NEVER-PUBLISH\n',
                { mode: 0o600 }
              );
            }
          }
          return origLstatR23(p, opts as never);
        }) as typeof fs.lstatSync);
        try {
          writeDisposableVisualGateFixtureFileSync({
            targetPath: dispTarget,
            content: Buffer.from('%PDF-1.4\nGENUINE-V2-FROM-PINNED-STAGE-FD\n', 'utf8'),
            disposableRootDir: cleanDisp,
            durableRoots: [durRoot],
          });
        } finally {
          lstatSealSpy.mockRestore();
        }
        expect(sawSealedEacces).toBe(true);
        // Published file is 100% our genuine descriptor-pinned payload, AND the impostor file was neither published nor deleted!
        expect(fs.readFileSync(dispTarget, 'utf8')).toBe(
          '%PDF-1.4\nGENUINE-V2-FROM-PINNED-STAGE-FD\n'
        );
        const impostorDirs = fs
          .readdirSync(dispPdfs)
          .filter((n) => n.includes('.vg-airlock-') && !n.endsWith('.moved-aside'));
        expect(impostorDirs).toHaveLength(1);
        expect(
          fs.readFileSync(
            path.join(dispPdfs, impostorDirs[0]!, 'stage', stageBoundTmpLeaf),
            'utf8'
          )
        ).toBe('IMPOSTOR-PAYLOAD-MUST-NEVER-PUBLISH\n');
        fs.rmSync(path.join(dispPdfs, impostorDirs[0]!), { recursive: true, force: true });
        if (externalMovedAirlockDir && fs.existsSync(externalMovedAirlockDir)) {
          fs.chmodSync(externalMovedAirlockDir, 0o700);
          fs.rmSync(externalMovedAirlockDir, { recursive: true, force: true });
        }

        // (c) Replacement during error cleanup (when `boundTmpPath` is swapped and an error aborts before rename) MUST preserve replacement!
        let cleanupTmpLeaf = '';
        let cleanupReplacementIno = -1;
        let injectedCleanupErr = false;
        const lstatCleanupSwapSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((
          p: fs.PathLike,
          opts?: fs.StatSyncOptions
        ) => {
          if (!injectedCleanupErr && typeof p === 'string' && p.includes('.vg-tmp-')) {
            injectedCleanupErr = true;
            cleanupTmpLeaf = path.basename(p);
            fs.unlinkSync(p);
            fs.writeFileSync(p, 'CLEANUP-REPLACEMENT-SURVIVES\n', { mode: 0o600 });
            cleanupReplacementIno = origLstatR23(p).ino;
            throw new Error('simulated post-probe destination error triggering cleanup');
          }
          return origLstatR23(p, opts as never);
        }) as typeof fs.lstatSync);
        try {
          expect(() =>
            writeDisposableVisualGateFixtureFileSync({
              targetPath: dispTarget,
              content: Buffer.from('%PDF-1.4\nABORTED-V3\n', 'utf8'),
              disposableRootDir: cleanDisp,
              durableRoots: [durRoot],
            })
          ).toThrow(/simulated post-probe destination error/);
        } finally {
          lstatCleanupSwapSpy.mockRestore();
        }
        const cleanupAirlocks = fs
          .readdirSync(dispPdfs)
          .filter((n) => n.includes('.vg-airlock-'));
        expect(cleanupAirlocks).toHaveLength(1);
        const preservedCleanupPath = path.join(
          dispPdfs,
          cleanupAirlocks[0]!,
          'stage',
          cleanupTmpLeaf
        );
        expect(fs.existsSync(preservedCleanupPath)).toBe(true);
        expect(fs.lstatSync(preservedCleanupPath).ino).toBe(cleanupReplacementIno);
        expect(fs.readFileSync(preservedCleanupPath, 'utf8')).toBe('CLEANUP-REPLACEMENT-SURVIVES\n');
        fs.rmSync(path.join(dispPdfs, cleanupAirlocks[0]!), { recursive: true, force: true });

        // (d) `removeDisposableVisualGateFixtureFileSync`: replacing target file while `fd` is open drops `nlink` to 0 and preserves replacement!
        const origFstat = fs.fstatSync.bind(fs);
        let removeFd = -1;
        let swappedDuringRemove = false;
        const openRemSpy = vi.spyOn(fs, 'openSync').mockImplementation(((
          p: fs.PathLike,
          flags: fs.OpenMode,
          mode?: fs.Mode
        ) => {
          const fd = origOpenSync(p, flags, mode);
          if (typeof p === 'string' && p.endsWith('/fixture-r23.pdf')) {
            removeFd = fd;
          }
          return fd;
        }) as typeof fs.openSync);
        const fstatRemSpy = vi.spyOn(fs, 'fstatSync').mockImplementation(((
          fd: number,
          opts?: fs.StatSyncOptions
        ) => {
          const st = origFstat(fd, opts as never);
          if (fd === removeFd && !swappedDuringRemove) {
            swappedDuringRemove = true;
            fs.unlinkSync(dispTarget);
            fs.writeFileSync(dispTarget, '%PDF-1.4\nREPLACEMENT-BEFORE-UNLINK\n', { mode: 0o600 });
          }
          return st;
        }) as typeof fs.fstatSync);
        try {
          expect(() =>
            removeDisposableVisualGateFixtureFileSync({
              targetPath: dispTarget,
              disposableRootDir: cleanDisp,
              durableRoots: [durRoot],
            })
          ).toThrow(/changed identity/);
        } finally {
          fstatRemSpy.mockRestore();
          openRemSpy.mockRestore();
        }
        expect(fs.readFileSync(dispTarget, 'utf8')).toBe('%PDF-1.4\nREPLACEMENT-BEFORE-UNLINK\n');
      }

      // 2. P1-10-B: YouTube `<header role="heading">`, `<header id="title">`, nested `<div id="title">` with closed `<section>`,
      //    CSS-hidden negative heading (`style="display:none"` / `inert`), and CSS-hidden `<ytd-channel-renderer>`!
      {
        const ytR23Html = `<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer>
              <section>
                <header role="heading">
                  <h2>Subscriptions</h2>
                  <section><h2>Recommended</h2></section>
                </header>
                <ytd-channel-renderer>
                  <a href="/channel/UC9810000000000000000001"><span id="text">Sub Role Heading Closed Sec</span></a>
                </ytd-channel-renderer>
              </section>
              <section>
                <header id="title">
                  <h2>Subscriptions</h2>
                  <section><h2>Recommended</h2></section>
                </header>
                <ytd-channel-renderer>
                  <a href="/channel/UC9810000000000000000002"><span id="text">Sub Id Title Closed Sec</span></a>
                </ytd-channel-renderer>
              </section>
              <section>
                <header>
                  <div id="title">
                    <h2>Subscriptions</h2>
                    <section><h2>Recommended</h2></section>
                  </div>
                </header>
                <ytd-channel-renderer>
                  <a href="/channel/UC9810000000000000000003"><span id="text">Sub Nested Div Title Closed Sec</span></a>
                </ytd-channel-renderer>
              </section>
              <section>
                <header>
                  <h2>Subscriptions</h2>
                  <h2 style="display:none">Recommended</h2>
                  <h2 inert>Trending</h2>
                </header>
                <ytd-channel-renderer>
                  <a href="/channel/UC9810000000000000000004"><span id="text">Sub With Css Hidden Neg H2</span></a>
                </ytd-channel-renderer>
                <div style="display:none">
                  <ytd-channel-renderer>
                    <a href="/channel/UC9810000000000000000005"><span id="text">Css Display None Renderer</span></a>
                  </ytd-channel-renderer>
                </div>
                <div inert>
                  <ytd-channel-renderer>
                    <a href="/channel/UC9810000000000000000006"><span id="text">Inert Renderer</span></a>
                  </ytd-channel-renderer>
                </div>
              </section>
            </ytd-section-list-renderer>
          </ytd-browse>
        </body></html>`;
        let forwardedR23Yt: string[] = [];
        const ytR23Rep = await syncYouTubeSubscriptions(
          {
            mediaSession: {
              fetch: async () => new Response(ytR23Html, { status: 200 }),
            } as never,
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://www.youtube.com/feed/channels',
                executeJavaScript: async (script: string) => {
                  const parsed = parseHTML(ytR23Html);
                  const r = staticDomReader(
                    'location',
                    'document',
                    'window',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://www.youtube.com', pathname: '/feed/channels' },
                    parsed.document,
                    { ytcfg: { get: (k: string) => (k === 'LOGGED_IN' ? true : undefined) } }
                  );
                },
              } as never),
          },
          {
            call: async (_m: string, payload: unknown) => {
              forwardedR23Yt = (
                (payload as { entries: Array<{ channelId: string }> })?.entries ?? []
              ).map((e) => e.channelId);
              return {
                platform: 'youtube',
                authenticated: true,
                imported: forwardedR23Yt.length,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(ytR23Rep.warnings).toEqual([]);
        expect(forwardedR23Yt).toEqual([
          'UC9810000000000000000001',
          'UC9810000000000000000002',
          'UC9810000000000000000003',
          'UC9810000000000000000004',
        ]);
      }

      // 3. P1-11-B & P2-01: Spotify mixed-content neutral wrappers (`Saved -> Recommended -> Promo` and `Saved -> Recommended -> Promo -> Your Podcasts -> Saved`),
      //    `<div title="Recommended"><h2>Podcasts</h2><a href="/show/...">Featured</a></div>` before `<div role="grid">`,
      //    hidden `<article hidden>` / `style="display:none"` / `inert` cards, AND 320-deep `data-testid="ornament"` linear O(N) descendant query count!
      {
        const spR23MixedHtml = `<!doctype html><html><body>
          <main>
            <div data-testid="showsGrid">
              <div>
                <article><a href="/show/showR23MIXEDSAV1">Mixed Wrapper Saved 1</a></article>
                <h2>Recommended</h2>
                <article><a href="/show/showR23MIXEDPRM1">Mixed Wrapper Promo 1</a></article>
              </div>
              <article><a href="/show/showR23CTRLSAV02">Control Saved 2</a></article>
            </div>
            <div data-testid="showsGrid">
              <div>
                <article><a href="/show/showR23SANDWSAV3">Sandwich Saved 3</a></article>
                <h2>Recommended</h2>
                <article><a href="/show/showR23SANDWPRM2">Sandwich Promo 2</a></article>
                <h2>Your Podcasts</h2>
                <article><a href="/show/showR23SANDWSAV4">Sandwich Saved 4</a></article>
              </div>
              <article hidden><a href="/show/showR23HIDCARD01">Hidden Card Must Exclude</a></article>
              <article style="display: none"><a href="/show/showR23CSSHID002">Css Hidden Card Must Exclude</a></article>
              <article inert><a href="/show/showR23INERTCRD3">Inert Card Must Exclude</a></article>
            </div>
            <section>
              <div title="Recommended">
                <h2>Podcasts</h2>
                <a href="/show/showR23FEATLINK4">Featured Link Inside Title Rec</a>
              </div>
              <div role="grid">
                <article><a href="/show/showR23GRIDPROM5">Promo Grid After Title Rec</a></article>
              </div>
            </section>
          </main>
        </body></html>`;
        let forwardedSpMixed: string[] = [];
        const spMixedRep = await syncSpotifySavedPodcasts(
          {
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://open.spotify.com/collection/podcasts',
                executeJavaScript: async (script: string) => {
                  const parsed = parseHTML(spR23MixedHtml);
                  const r = staticDomReader(
                    'location',
                    'document',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                    parsed.document
                  );
                },
              } as never),
          },
          {
            call: async (_m: string, payload: unknown) => {
              forwardedSpMixed = (
                (payload as { entries: Array<{ title: string }> })?.entries ?? []
              ).map((e) => e.title);
              return {
                platform: 'spotify',
                authenticated: true,
                imported: forwardedSpMixed.length,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(spMixedRep.warnings).toEqual([]);
        expect(forwardedSpMixed).toEqual([
          'Mixed Wrapper Saved 1',
          'Control Saved 2',
          'Sandwich Saved 3',
          'Sandwich Saved 4',
        ]);

        // P2-01: 320-level nested `<div><span data-testid="ornament">decorative</span>` wrappers -> linear `inert` AND zero quadratic `querySelectorAll` matches!
        const spRunner = staticDomReader(
          'location',
          'document',
          `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
        );
        const openOrn320 = '<div><span data-testid="ornament">decorative</span>'.repeat(320);
        const closeOrn320 = '</div>'.repeat(320);
        const spDeep320Dom = parseHTML(`<!doctype html><html><body>
          <main>
            ${openOrn320}<span data-testid="ornament">leaf</span>${closeOrn320}
            <div data-testid="showsGrid">
              <article><a href="/show/showR23DEEP320OK">Deep 320 Saved</a></article>
            </div>
          </main>
        </body></html>`);
        const sampleEl320 = spDeep320Dom.document.querySelector('div')!;
        let hasAttrProto320: object | null = Object.getPrototypeOf(sampleEl320);
        let origHasAttr320: ((name: string) => boolean) | null = null;
        while (hasAttrProto320) {
          const d = Object.getOwnPropertyDescriptor(hasAttrProto320, 'hasAttribute');
          if (typeof d?.value === 'function') {
            origHasAttr320 = d.value as (name: string) => boolean;
            break;
          }
          hasAttrProto320 = Object.getPrototypeOf(hasAttrProto320);
        }
        let qsaProto320: object | null = Object.getPrototypeOf(sampleEl320);
        let origQsa320: ((sel: string) => NodeListOf<Element>) | null = null;
        while (qsaProto320) {
          const d = Object.getOwnPropertyDescriptor(qsaProto320, 'querySelectorAll');
          if (typeof d?.value === 'function') {
            origQsa320 = d.value as (sel: string) => NodeListOf<Element>;
            break;
          }
          qsaProto320 = Object.getPrototypeOf(qsaProto320);
        }
        expect(Boolean(hasAttrProto320 && origHasAttr320 && qsaProto320 && origQsa320)).toBe(true);
        let inertChecks320 = 0;
        let cumulativeElementQsaMatches320 = 0;
        const hasAttrSpy320 = vi
          .spyOn(hasAttrProto320 as { hasAttribute(name: string): boolean }, 'hasAttribute')
          .mockImplementation(function (this: Element, name: string) {
            if (name === 'inert') {
              inertChecks320 += 1;
            }
            return origHasAttr320!.call(this, name);
          });
        const qsaSpy320 = vi
          .spyOn(
            qsaProto320 as { querySelectorAll(sel: string): NodeListOf<Element> },
            'querySelectorAll'
          )
          .mockImplementation(function (this: Element, sel: string) {
            const list = origQsa320!.call(this, sel);
            cumulativeElementQsaMatches320 += list.length;
            return list;
          });
        try {
          const deep320Res = (await spRunner(
            { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
            spDeep320Dom.document
          )) as { entries: Array<{ title: string }> };
          expect(deep320Res.entries.map((e) => e.title)).toEqual(['Deep 320 Saved']);
        } finally {
          qsaSpy320.mockRestore();
          hasAttrSpy320.mockRestore();
        }
        expect(inertChecks320).toBeLessThan(1_500);
        expect(cumulativeElementQsaMatches320).toBeLessThan(50);
      }

      // 4. P1-10/11-C & P2-05: Transient 1-harvest visible Spotify login button, Browse replacement inside surviving viewports & combined hosts,
      //    and zero-range overflow wrappers (`overflow-y: auto`, `overflow: scroll`, `overflow: hidden auto`) inside scrollable outer viewport!
      {
        // (a) Hidden login button becomes visible on Harvest 1 and would be removed on Harvest 2 -> MUST deny authentication immediately (`0` forwarded)!
        const spTransientLoginDom = parseHTML(`<!doctype html><html><body>
          <header><button id="sp-r23-login-btn" data-testid="login-button" hidden>Log in</button></header>
          <main>
            <div id="sp-r23-auth-vp" data-overlayscrollbars-viewport="true">
              <div id="sp-r23-auth-grid" data-testid="showsGrid">
                <article><a href="/show/showR23AUTHINIT1">Initial Saved Before Login Denial</a></article>
              </div>
            </div>
          </main>
        </body></html>`);
        let authScrollStep = 0;
        let authVpTop = 0;
        Object.defineProperty(spTransientLoginDom.document.getElementById('sp-r23-auth-vp')!, 'scrollTop', {
          configurable: true,
          get: () => authVpTop,
          set: (v: number) => {
            authVpTop = v;
            authScrollStep += 1;
            const btn = spTransientLoginDom.document.getElementById('sp-r23-login-btn');
            const grid = spTransientLoginDom.document.getElementById('sp-r23-auth-grid')!;
            if (authScrollStep === 1 && btn) {
              btn.removeAttribute('hidden');
              grid.innerHTML =
                '<article><a href="/show/showR23AUTHDENY2">Collected During Visible Login Denial</a></article>';
            } else if (authScrollStep === 2 && btn) {
              btn.remove();
              grid.innerHTML =
                '<article><a href="/show/showR23AUTHPOST3">Post Login Removal Show</a></article>';
            }
          },
        });
        let transientAuthLedgerCalled = false;
        const transientAuthRep = await syncSpotifySavedPodcasts(
          {
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://open.spotify.com/collection/podcasts',
                executeJavaScript: async (script: string) => {
                  const r = staticDomReader(
                    'location',
                    'document',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                    spTransientLoginDom.document
                  );
                },
              } as never),
          },
          {
            call: async () => {
              transientAuthLedgerCalled = true;
              return {} as never;
            },
          }
        );
        expect(transientAuthLedgerCalled).toBe(false);
        expect(transientAuthRep.authenticated).toBe(false);
        expect(transientAuthRep.imported).toBe(0);
        expect(transientAuthRep.warnings.length).toBeGreaterThanOrEqual(1);

        // (b) Three surviving-host Browse replacement transitions MUST ALL fail closed (`0` forwarded, warning >= 1)!
        for (const browseCase of [
          'surviving_inner_viewport_browse',
          'combined_viewport_library_loses_pos_label',
          'outer_viewport_and_neutral_wrapper_survive_browse',
        ] as const) {
          const html =
            browseCase === 'surviving_inner_viewport_browse'
              ? `<!doctype html><html><body><main><div id="vp" data-overlayscrollbars-viewport="true"><div data-testid="showsGrid"><article><a href="/show/showR23BRWCASE01">Saved 1</a></article></div></div></main></body></html>`
              : browseCase === 'combined_viewport_library_loses_pos_label'
                ? `<!doctype html><html><body><main><section id="vp" aria-label="Your podcasts" style="overflow-y: auto"><div role="grid"><article><a href="/show/showR23BRWCASE02">Saved 2</a></article></div></section></main></body></html>`
                : `<!doctype html><html><body><div id="vp" data-overlayscrollbars-viewport="true"><main><div id="neutral-wrap"><div data-testid="showsGrid"><article><a href="/show/showR23BRWCASE03">Saved 3</a></article></div></div></main></div></body></html>`;
          const dom = parseHTML(html);
          let st = 0;
          Object.defineProperty(dom.document.getElementById('vp')!, 'scrollTop', {
            configurable: true,
            get: () => st,
            set: (v: number) => {
              st = v;
              if (browseCase === 'surviving_inner_viewport_browse') {
                dom.document.getElementById('vp')!.innerHTML =
                  '<section aria-label="Browse"><div role="grid"><article><a href="/show/showR23BRWPROMO1">Browse 1</a></article></div></section>';
              } else if (browseCase === 'combined_viewport_library_loses_pos_label') {
                const sec = dom.document.getElementById('vp')!;
                sec.removeAttribute('aria-label');
                sec.innerHTML =
                  '<h2>Featured</h2><div role="grid"><article><a href="/show/showR23BRWPROMO2">Browse 2</a></article></div>';
              } else {
                dom.document.getElementById('neutral-wrap')!.innerHTML =
                  '<section aria-label="Browse"><div role="grid"><article><a href="/show/showR23BRWPROMO3">Browse 3</a></article></div></section>';
              }
            },
          });
          let ledgerCalled = false;
          const rep = await syncSpotifySavedPodcasts(
            {
              mediaView: { webContents: {} } as never,
              safeLoadMediaURL: async () => ({}) as never,
              withBackgroundMediaDocument: async (_url, fn) =>
                fn({
                  getURL: () => 'https://open.spotify.com/collection/podcasts',
                  executeJavaScript: async (script: string) => {
                    const r = staticDomReader(
                      'location',
                      'document',
                      `return (${script.trim().replace(/;$/, '')});`
                    );
                    return r(
                      { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                      dom.document
                    );
                  },
                } as never),
            },
            {
              call: async () => {
                ledgerCalled = true;
                return {} as never;
              },
            }
          );
          expect(ledgerCalled, browseCase).toBe(false);
          expect(rep.imported, browseCase).toBe(0);
          expect(rep.warnings.length, browseCase).toBeGreaterThanOrEqual(1);
        }

        // (c) P2-05: Zero-range inner overflow wrappers (`overflow-y: auto`, `overflow: scroll`, `overflow: hidden auto`) inside a scrollable outer viewport (with stylesheet `getComputedStyle`!) -> BOTH shows collected!
        for (const innerStyle of [
          'overflow-y: auto',
          'overflow: scroll',
          'overflow: hidden auto',
        ]) {
          const zrDom = parseHTML(`<!doctype html><html><body>
            <div id="outer-sheet-vp" class="sheet-scroller">
              <main>
                <div id="inner-zero-range" style="${innerStyle}">
                  <div id="zr-grid" data-testid="showsGrid">
                    <article><a href="/show/showR23ZRRANGE01">Zero Range Show 1</a></article>
                  </div>
                </div>
              </main>
            </div>
          </body></html>`);
          const outerVp = zrDom.document.getElementById('outer-sheet-vp')!;
          const innerWrap = zrDom.document.getElementById('inner-zero-range')!;
          Object.defineProperties(innerWrap, {
            scrollHeight: { configurable: true, get: () => 400 },
            clientHeight: { configurable: true, get: () => 400 },
            scrollTop: {
              configurable: true,
              get: () => 0,
              set: () => {
                // Zero vertical scroll range: scrollTop stays clamped at 0!
              },
            },
          });
          let outerTop = 0;
          Object.defineProperties(outerVp, {
            scrollHeight: { configurable: true, get: () => 1600 },
            clientHeight: { configurable: true, get: () => 600 },
            scrollTop: {
              configurable: true,
              get: () => outerTop,
              set: (v: number) => {
                if (outerTop === 0) {
                  outerTop = v;
                  const card2 = zrDom.document.createElement('article');
                  card2.innerHTML = '<a href="/show/showR23ZRRANGE02">Zero Range Show 2</a>';
                  zrDom.document.getElementById('zr-grid')!.appendChild(card2);
                }
              },
            },
          });
          const runnerWithWindow = staticDomReader(
            'location',
            'document',
            'window',
            `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
          );
          const zrRes = (await runnerWithWindow(
            { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
            zrDom.document,
            {
              getComputedStyle: (el: Element) =>
                el.id === 'outer-sheet-vp' ? { overflowY: 'auto', overflow: '' } : { overflowY: '', overflow: '' },
            }
          )) as { invalidDocument: boolean; entries: Array<{ title: string }> };
          expect(zrRes.invalidDocument, innerStyle).toBe(false);
          expect(zrRes.entries.map((e) => e.title), innerStyle).toEqual([
            'Zero Range Show 1',
            'Zero Range Show 2',
          ]);
        }
      }

      // 5. P2-04: Bilibili 10 full pages of 50 records with distinct numeric IDs, blank names, and NO reported `total` -> `forwarded: 0`, `skipped: 500`, `warnings: 1`!
      {
        let blankForwarded = -1;
        const blankRep = await syncBilibiliFollowings(
          {
            mediaSession: {
              fetch: async (reqUrl: string) => {
                if (reqUrl.includes('/nav')) {
                  return new Response(
                    JSON.stringify({ code: 0, data: { isLogin: true, mid: 777777 } }),
                    { status: 200 }
                  );
                }
                const pn = Number(reqUrl.match(/[?&]pn=(\d+)/)?.[1] ?? '1');
                const list = Array.from({ length: 50 }, (_, idx) => ({
                  mid: pn * 1000 + idx,
                  uname: '   ',
                }));
                return new Response(JSON.stringify({ code: 0, data: { list } }), { status: 200 });
              },
            } as never,
            safeLoadMediaURL: async () => ({}) as never,
          },
          {
            call: async (_m: string, payload: unknown) => {
              blankForwarded = ((payload as { entries: unknown[] })?.entries ?? []).length;
              return {
                platform: 'bilibili',
                authenticated: true,
                imported: 0,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(blankForwarded).toBe(0);
        expect(blankRep.imported).toBe(0);
        expect(blankRep.skipped).toBe(500);
        expect(blankRep.warnings).toHaveLength(1);
        expect(blankRep.warnings[0]).toContain('500');
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 45_000);

  it('Round 24 regressions: O_TMPFILE + airlock rollback & quarantine fixture ownership (P1-01), YouTube hidden-renderer-descendant & W3C accname Step 2A isolation (P1-10-B), Spotify approved-card negative path + bare-link order + headingless banner + O(1) wide-grid IDs (P1-11-B/P2-01), semantic collection replacement & pre-existing hidden Browse reveal (P1-10/11-C), computed-overflow precedence + incomplete scroll warning (P2-05), and Bilibili malformed vs shortfall diagnostics (P2-04)', async () => {
    const tmpBase = process.env.MERIDIAN_TMP_DIR && fs.existsSync(process.env.MERIDIAN_TMP_DIR)
      ? process.env.MERIDIAN_TMP_DIR
      : os.tmpdir();
    const tmpRoot = fs.mkdtempSync(path.join(tmpBase, 'meridian-r24-reg-'));
    try {
      // 1. P1-01: Full final-mutation-boundary & airlock-seal failure probe across all 7 conditions!
      {
        const cpMod = (await import('node:child_process')).default;
        const {
          writeDisposableVisualGateFixtureFileSync,
          removeDisposableVisualGateFixtureFileSync,
        } = await import('../src/shared/visual-gate-policy.js');
        const cases = [
          'control',
          'seal-error',
          'publish',
          'failed-write-cleanup',
          'new-publication-cleanup',
          'remove-unlink-hook',
          'remove-rename-hook',
        ] as const;

        for (const what of cases) {
          const root = fs.mkdtempSync(path.join(tmpRoot, 'meridian-visual-gate-ledger-'));
          fs.writeFileSync(
            path.join(root, '.meridian-disposable-visual-gate'),
            'disposable-visual-gate\n',
            { mode: 0o600 }
          );
          const target = path.join(root, 'test.pdf');
          const opts = {
            targetPath: target,
            disposableRootDir: root,
            durableRoots: [path.join(tmpRoot, 'durable')],
            content: 'expected',
          };
          if (what !== 'new-publication-cleanup') {
            writeDisposableVisualGateFixtureFileSync({ ...opts, content: 'first' });
          }

          const origRename = fs.renameSync.bind(fs);
          const origUnlink = fs.unlinkSync.bind(fs);
          const origFsync = fs.fsyncSync.bind(fs);
          const origChmod = fs.chmodSync.bind(fs);
          const origOpen = fs.openSync.bind(fs);
          const origClose = fs.closeSync.bind(fs);
          const trackedFds = new Set<number>();

          const isTmp = (p: fs.PathLike) => String(p).includes('.vg-tmp-');
          const replaceEntry = (p: string) => {
            origRename(p, `${p}.previous`);
            fs.writeFileSync(p, 'other', { mode: 0o600 });
          };

          const openSpy = vi.spyOn(fs, 'openSync').mockImplementation(((
            p: fs.PathLike,
            flags: fs.OpenMode,
            mode?: fs.Mode
          ) => {
            const d = origOpen(p, flags, mode);
            trackedFds.add(d);
            return d;
          }) as typeof fs.openSync);
          const closeSpy = vi.spyOn(fs, 'closeSync').mockImplementation(((d: number) => {
            trackedFds.delete(d);
            return origClose(d);
          }) as typeof fs.closeSync);
          const chmodSpy = vi.spyOn(fs, 'chmodSync').mockImplementation(((
            p: fs.PathLike,
            mode: fs.Mode
          ) => {
            if (what === 'seal-error' && mode === 0o000) {
              throw new Error('simulated airlock chmod failure');
            }
            return origChmod(p, mode);
          }) as typeof fs.chmodSync);
          const fsyncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation(((d: number) => {
            if (what === 'failed-write-cleanup') {
              throw new Error('simulated fsync failure');
            }
            return origFsync(d);
          }) as typeof fs.fsyncSync);
          const origSpawnSync = cpMod.spawnSync.bind(cpMod);
          let publishInjected = false;
          const spawnSpy = vi.spyOn(cpMod, 'spawnSync').mockImplementation(((
            cmd: string,
            args?: readonly string[],
            options?: unknown
          ) => {
            if (
              what === 'publish' &&
              !publishInjected &&
              cmd === '/usr/bin/mv' &&
              Array.isArray(args) &&
              args.includes('--exchange')
            ) {
              publishInjected = true;
              const airlocks = fs
                .readdirSync(root)
                .filter((name) => name.includes('.vg-airlock-'));
              if (airlocks.length === 1) {
                const airlockPath = path.join(root, airlocks[0]!);
                origChmod(airlockPath, 0o700);
                const tmpFiles = fs
                  .readdirSync(path.join(airlockPath, 'stage'))
                  .filter((name) => name.includes('.vg-tmp-'));
                if (tmpFiles.length === 1) {
                  replaceEntry(path.join(airlockPath, 'stage', tmpFiles[0]!));
                }
                origChmod(airlockPath, 0o000);
              }
            }
            if (
              what === 'remove-rename-hook' &&
              !publishInjected &&
              cmd === '/usr/bin/mv' &&
              Array.isArray(args) &&
              args.includes('-n') &&
              args.some((a) => String(a).endsWith('/test.pdf'))
            ) {
              publishInjected = true;
              replaceEntry(target);
            }
            return origSpawnSync(cmd, args as never, options as never);
          }) as typeof cpMod.spawnSync);
          const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(((
            oldP: fs.PathLike,
            newP: fs.PathLike
          ) => {
            if (what === 'remove-rename-hook' && String(oldP).endsWith('/test.pdf')) {
              replaceEntry(String(oldP));
            }
            return origRename(oldP, newP);
          }) as typeof fs.renameSync);
          const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation(((p: fs.PathLike) => {
            if (isTmp(p) || what === 'remove-unlink-hook') {
              replaceEntry(String(p));
            }
            return origUnlink(p);
          }) as typeof fs.unlinkSync);

          let caughtErr: string | undefined;
          try {
            if (what === 'remove-unlink-hook' || what === 'remove-rename-hook') {
              removeDisposableVisualGateFixtureFileSync(opts);
            } else {
              writeDisposableVisualGateFixtureFileSync(opts);
            }
          } catch (e) {
            caughtErr = e instanceof Error ? e.message : String(e);
          } finally {
            spawnSpy.mockRestore();
            unlinkSpy.mockRestore();
            renameSpy.mockRestore();
            fsyncSpy.mockRestore();
            chmodSpy.mockRestore();
            closeSpy.mockRestore();
            openSpy.mockRestore();
          }

          // Zero leaked file descriptors across every normal and error path!
          expect(trackedFds.size, `${what}: leaked fds`).toBe(0);

          const finalVal = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : 'missing';
          for (const airEntry of fs.readdirSync(root)) {
            if (airEntry.includes('.vg-airlock-')) {
              fs.chmodSync(path.join(root, airEntry), 0o700);
            }
          }
          const leftTmpContents = (fs.readdirSync(root, { recursive: true }) as string[])
            .filter((x) => x.includes('vg-tmp-'))
            .map((x) => fs.readFileSync(path.join(root, x), 'utf8'));

          if (what === 'control' || what === 'new-publication-cleanup') {
            expect(caughtErr, what).toBeUndefined();
            expect(finalVal, what).toBe('expected');
            expect(fs.lstatSync(target).nlink, what).toBe(1);
            expect(leftTmpContents, what).toEqual([]);
          } else if (what === 'seal-error') {
            expect(caughtErr, what).toContain('simulated airlock chmod failure');
            expect(finalVal, what).toBe('first');
            expect(leftTmpContents, what).toEqual([]);
          } else if (what === 'failed-write-cleanup') {
            expect(caughtErr, what).toContain('simulated fsync failure');
            expect(finalVal, what).toBe('first');
            expect(leftTmpContents, what).toEqual([]);
          } else if (what === 'publish') {
            expect(caughtErr, what).toMatch(/Temporary fixture identity changed/);
            // Target MUST roll back to original `'first'` with nlink === 1, AND `'other'` MUST survive untouched!
            expect(finalVal, what).toBe('first');
            expect(fs.lstatSync(target).nlink, what).toBe(1);
            expect(leftTmpContents, what).toEqual(['other']);
          } else if (what === 'remove-unlink-hook') {
            expect(caughtErr, what).toBeUndefined();
            expect(finalVal, what).toBe('missing');
          } else if (what === 'remove-rename-hook') {
            expect(caughtErr, what).toMatch(/Fixture target changed identity before unlink/);
            // Late replacement `'other'` at `test.pdf` MUST be restored intact without deletion!
            expect(finalVal, what).toBe('other');
            expect(fs.lstatSync(target).nlink, what).toBe(1);
          }
        }
      }

      // 2. P1-10-B: YouTube hidden renderer descendants (obsolete hidden anchor + hidden Subscribe button) & W3C accname-1.2 Step 2A!
      {
        const ytR24Html = `<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer>
              <div id="hid-rec-lbl" hidden><span hidden>Recommended</span></div>
              <section aria-labelledby="hid-rec-lbl">
                <ytd-channel-renderer>
                  <a href="/channel/UC9820000000000000000099"><span id="text">Hidden Nested Label Promo</span></a>
                </ytd-channel-renderer>
              </section>
              <section>
                <h2>Recommended</h2>
                <div hidden>
                  <ytd-channel-renderer>
                    <a href="/channel/UC9820000000000000000001"><span id="text">Hidden Copy In Promo Must Not Exclude</span></a>
                  </ytd-channel-renderer>
                </div>
              </section>
              <section aria-labelledby="vis-sub-lbl">
                <h2 id="vis-sub-lbl">Subscriptions <span hidden>Recommended</span></h2>
                <ytd-channel-renderer>
                  <a href="/channel/UC9820000000000000000098" hidden><span id="text">Channel 2 Obsolete Hidden</span></a>
                  <a href="/channel/UC9820000000000000000001"><span id="text">Channel 1 Visible Active</span></a>
                  <ytd-subscribe-button-renderer>
                    <button hidden aria-label="Subscribe">Subscribe</button>
                    <button aria-label="Subscribed">Subscribed</button>
                  </ytd-subscribe-button-renderer>
                </ytd-channel-renderer>
              </section>
            </ytd-section-list-renderer>
          </ytd-browse>
        </body></html>`;

        let forwardedR24Yt: Array<{ channelId: string; title: string }> = [];
        const ytR24Rep = await syncYouTubeSubscriptions(
          {
            mediaSession: {
              fetch: async () => new Response(ytR24Html, { status: 200 }),
            } as never,
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://www.youtube.com/feed/channels',
                executeJavaScript: async (script: string) => {
                  const parsed = parseHTML(ytR24Html);
                  const r = staticDomReader(
                    'location',
                    'document',
                    'window',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://www.youtube.com', pathname: '/feed/channels' },
                    parsed.document,
                    { ytcfg: { get: (k: string) => (k === 'LOGGED_IN' ? true : undefined) } }
                  );
                },
              } as never),
          },
          {
            call: async (_m: string, payload: unknown) => {
              forwardedR24Yt =
                (payload as { entries: Array<{ channelId: string; title: string }> })?.entries ?? [];
              return {
                platform: 'youtube',
                authenticated: true,
                imported: forwardedR24Yt.length,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(ytR24Rep.warnings).toEqual([]);
        expect(forwardedR24Yt).toEqual([
          {
            channelId: 'UC9820000000000000000001',
            title: 'Channel 1 Visible Active',
          },
        ]);
      }

      // 3. P1-11-B & P2-01: Spotify approved-card negative path, bare saved link before heading, headingless banner, AND O(1) 640-card wide grid!
      {
        const spR24CardAndBareHtml = `<!doctype html><html><body>
          <main>
            <div id="sp-hid-rec" hidden><span hidden>Recommended</span></div>
            <section aria-labelledby="sp-hid-rec">
              <div role="grid">
                <article><a href="/show/showR24HIDRECP01">Hidden Nested Label Promo</a></article>
              </div>
            </section>
            <section>
              <div title="Recommended">
                <a href="/show/showR24BANFEAT02">Headingless Banner Featured</a>
              </div>
              <div data-testid="showsGrid">
                <article><a href="/show/showR24BANGRID03">Following Banner Grid Promo</a></article>
              </div>
            </section>
            <div data-testid="showsGrid">
              <article>
                <div data-testid="recommended">
                  <a href="/show/showR24NESTWRP04">Nested Wrapper Promo</a>
                </div>
              </article>
              <article>
                <a href="/show/showR24NEGANCH05" aria-label="Recommended">Negatively Labeled Anchor Promo</a>
              </article>
              <div>
                <a href="/show/showR24BARESAV06">Bare Saved Link</a>
                <h2>Recommended</h2>
                <a href="/show/showR24BAREPRM07">Bare Promo Link</a>
              </div>
              <article><a href="/show/showR24CTRLSAV08">Control Saved Card</a></article>
            </div>
          </main>
        </body></html>`;

        let forwardedR24Sp: string[] = [];
        const spR24Rep = await syncSpotifySavedPodcasts(
          {
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://open.spotify.com/collection/podcasts',
                executeJavaScript: async (script: string) => {
                  const parsed = parseHTML(spR24CardAndBareHtml);
                  const r = staticDomReader(
                    'location',
                    'document',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                    parsed.document
                  );
                },
              } as never),
          },
          {
            call: async (_m: string, payload: unknown) => {
              forwardedR24Sp = (
                (payload as { entries: Array<{ title: string }> })?.entries ?? []
              ).map((e) => e.title);
              return {
                platform: 'spotify',
                authenticated: true,
                imported: forwardedR24Sp.length,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(spR24Rep.warnings).toEqual([]);
        expect(forwardedR24Sp).toEqual(['Bare Saved Link', 'Control Saved Card']);

        // P2-01: Wide 640-card Spotify `showsGrid` -> `distinctShowIdsUpTo2` bounded strictly to `<= 2` (`<= 2` max array length vs 639)!
        const wide640Cards = Array.from(
          { length: 640 },
          (_, idx) =>
            `<article><a href="/show/showR24WIDE${String(idx).padStart(5, '0')}">Wide Show ${idx}</a></article>`
        ).join('');
        const wide640Dom = parseHTML(`<!doctype html><html><body>
          <main><div data-testid="showsGrid">${wide640Cards}</div></main>
        </body></html>`);
        const origIncludes = Array.prototype.includes;
        let maxShowIdArrayLen = 0;
        let cumulativeShowIdChecks = 0;
        const incSpy = vi
          .spyOn(Array.prototype, 'includes')
          .mockImplementation(function (this: unknown[], searchElement: unknown, fromIndex?: number) {
            if (typeof searchElement === 'string' && searchElement.startsWith('showR24WIDE')) {
              maxShowIdArrayLen = Math.max(maxShowIdArrayLen, this.length);
              cumulativeShowIdChecks += this.length;
            }
            return origIncludes.call(this, searchElement, fromIndex);
          });
        try {
          const spRunner = staticDomReader(
            'location',
            'document',
            `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
          );
          const wideRes = (await spRunner(
            { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
            wide640Dom.document
          )) as { entries: unknown[]; truncatedCount: number };
          expect(wideRes.entries).toHaveLength(250);
          expect(wideRes.truncatedCount).toBe(390);
        } finally {
          incSpy.mockRestore();
        }
        expect(maxShowIdArrayLen).toBeLessThanOrEqual(2);
        expect(cumulativeShowIdChecks).toBeLessThan(100);
      }

      // 4. P1-10/11-C: Semantic collection replacement across all 3 Round-23 failing Spotify transitions!
      {
        for (const transCase of [
          'surviving_grid_inner_neutral_wrap_browse',
          'surviving_grid_inner_browse_section',
          'grid_disappears_preexisting_hidden_browse_reveals',
        ] as const) {
          const initHtml =
            transCase === 'surviving_grid_inner_neutral_wrap_browse'
              ? `<!doctype html><html><body><main><div id="vp" data-overlayscrollbars-viewport="true"><div id="grid" data-testid="showsGrid"><div id="inner-wrap"><article><a href="/show/showR24TRNSAV001">Saved 1</a></article></div></div></div></main></body></html>`
              : transCase === 'surviving_grid_inner_browse_section'
                ? `<!doctype html><html><body><main><div id="vp" data-overlayscrollbars-viewport="true"><div id="grid" data-testid="showsGrid"><article><a href="/show/showR24TRNSAV002">Saved 2</a></article></div></div></main></body></html>`
                : `<!doctype html><html><body><main><div id="vp" data-overlayscrollbars-viewport="true"><div id="grid" data-testid="showsGrid"><article><a href="/show/showR24TRNSAV003">Saved 3</a></article></div><section id="pre-browse" aria-label="Browse" hidden><div role="grid"><article><a href="/show/showR24TRNPRM003">Browse 3</a></article></div></section></div></main></body></html>`;

          const dom = parseHTML(initHtml);
          let st = 0;
          Object.defineProperty(dom.document.getElementById('vp')!, 'scrollTop', {
            configurable: true,
            get: () => st,
            set: (v: number) => {
              if (st === 0) {
                st = v;
                if (transCase === 'surviving_grid_inner_neutral_wrap_browse') {
                  dom.document.getElementById('inner-wrap')!.innerHTML =
                    '<h2>Browse</h2><article><a href="/show/showR24TRNPRM001">Browse 1</a></article>';
                } else if (transCase === 'surviving_grid_inner_browse_section') {
                  dom.document.getElementById('grid')!.innerHTML =
                    '<section aria-label="Browse"><article><a href="/show/showR24TRNPRM002">Browse 2</a></article></section>';
                } else {
                  dom.document.getElementById('grid')!.remove();
                  dom.document.getElementById('pre-browse')!.removeAttribute('hidden');
                }
              }
            },
          });

          let ledgerCalled = false;
          const rep = await syncSpotifySavedPodcasts(
            {
              mediaView: { webContents: {} } as never,
              safeLoadMediaURL: async () => ({}) as never,
              withBackgroundMediaDocument: async (_url, fn) =>
                fn({
                  getURL: () => 'https://open.spotify.com/collection/podcasts',
                  executeJavaScript: async (script: string) => {
                    const r = staticDomReader(
                      'location',
                      'document',
                      `return (${script.trim().replace(/;$/, '')});`
                    );
                    return r(
                      { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                      dom.document
                    );
                  },
                } as never),
            },
            {
              call: async () => {
                ledgerCalled = true;
                return {} as never;
              },
            }
          );
          expect(ledgerCalled, transCase).toBe(false);
          expect(rep.imported, transCase).toBe(0);
          expect(rep.warnings.length, transCase).toBeGreaterThanOrEqual(1);
        }
      }

      // 5. P2-05: Computed-style precedence over inline `overflow-y: hidden` AND incomplete virtualized scroll warning (`8000px` / `600px`)!
      {
        // (a) Inline `overflow-y: hidden` overridden by `getComputedStyle -> overflowY: 'auto'`
        const csDom = parseHTML(`<!doctype html><html><body>
          <main>
            <div id="cs-override-vp" style="overflow-y: hidden">
              <div id="cs-grid" data-testid="showsGrid">
                <article><a href="/show/showR24CSOVER001">Computed Scroll Show 1</a></article>
              </div>
            </div>
          </main>
        </body></html>`);
        const csVp = csDom.document.getElementById('cs-override-vp')!;
        let csTop = 0;
        Object.defineProperties(csVp, {
          scrollHeight: { configurable: true, get: () => 1400 },
          clientHeight: { configurable: true, get: () => 600 },
          scrollTop: {
            configurable: true,
            get: () => csTop,
            set: (v: number) => {
              const next = Math.min(800, Math.max(0, v));
              if (next !== csTop) {
                const wasZero = csTop === 0;
                csTop = next;
                if (wasZero) {
                  const c2 = csDom.document.createElement('article');
                  c2.innerHTML = '<a href="/show/showR24CSOVER002">Computed Scroll Show 2</a>';
                  csDom.document.getElementById('cs-grid')!.appendChild(c2);
                }
              }
            },
          },
        });
        const runnerWin = staticDomReader(
          'location',
          'document',
          'window',
          `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
        );
        const csRes = (await runnerWin(
          { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
          csDom.document,
          {
            getComputedStyle: (el: Element) =>
              el.id === 'cs-override-vp'
                ? { overflowY: 'auto', overflow: '' }
                : { overflowY: '', overflow: '' },
          }
        )) as { entries: Array<{ title: string }>; incompleteScroll: boolean };
        expect(csRes.entries.map((e) => e.title)).toEqual([
          'Computed Scroll Show 1',
          'Computed Scroll Show 2',
        ]);
        expect(csRes.incompleteScroll).toBe(false);

        // (b) 8,000px virtualized scroller (`clientHeight: 600`) stopping at `scrollTop = 5760` -> forwards 9 observed shows + 1 incomplete-scroll warning!
        const longDom = parseHTML(`<!doctype html><html><body>
          <main>
            <div id="long-vp" data-overlayscrollbars-viewport="true">
              <div id="long-grid" data-testid="showsGrid">
                <article><a href="/show/showR24LONG00000">Long Show 0</a></article>
              </div>
            </div>
          </main>
        </body></html>`);
        let longTop = 0;
        let stepCount = 0;
        Object.defineProperties(longDom.document.getElementById('long-vp')!, {
          scrollHeight: { configurable: true, get: () => 8000 },
          clientHeight: { configurable: true, get: () => 600 },
          scrollTop: {
            configurable: true,
            get: () => longTop,
            set: (v: number) => {
              const clamped = Math.min(7400, Math.max(0, v));
              if (clamped !== longTop) {
                longTop = clamped;
                stepCount += 1;
                longDom.document.getElementById('long-grid')!.innerHTML =
                  `<article><a href="/show/showR24LONG${String(stepCount).padStart(5, '0')}">Long Show ${stepCount}</a></article>`;
              }
            },
          },
        });
        let longForwarded: string[] = [];
        const longRep = await syncSpotifySavedPodcasts(
          {
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://open.spotify.com/collection/podcasts',
                executeJavaScript: async (script: string) => {
                  const r = staticDomReader(
                    'location',
                    'document',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                    longDom.document
                  );
                },
              } as never),
          },
          {
            call: async (_m: string, payload: unknown) => {
              longForwarded = (
                (payload as { entries: Array<{ title: string }> })?.entries ?? []
              ).map((e) => e.title);
              return {
                platform: 'spotify',
                authenticated: true,
                imported: longForwarded.length,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(longTop).toBeGreaterThan(0);
        expect(longTop + 600).toBeLessThan(8000);
        expect(longForwarded.length).toBeGreaterThanOrEqual(13);
        expect(longRep.warnings).toHaveLength(1);
        expect(longRep.warnings[0]).toContain('未展开');
      }

      // 6. P2-04: Bilibili `total: 530` with `500` blank-title records separates `500` malformed from `30` shortfall, AND short `2`-record response never blames the 500 safety cap!
      {
        const blank530Rep = await syncBilibiliFollowings(
          {
            mediaSession: {
              fetch: async (reqUrl: string) => {
                if (reqUrl.includes('/nav')) {
                  return new Response(
                    JSON.stringify({ code: 0, data: { isLogin: true, mid: 888888 } }),
                    { status: 200 }
                  );
                }
                const pn = Number(reqUrl.match(/[?&]pn=(\d+)/)?.[1] ?? '1');
                const list = Array.from({ length: 50 }, (_, idx) => ({
                  mid: pn * 1000 + idx,
                  uname: '  ',
                }));
                return new Response(
                  JSON.stringify({ code: 0, data: { total: 530, list } }),
                  { status: 200 }
                );
              },
            } as never,
            safeLoadMediaURL: async () => ({}) as never,
          },
          {
            call: async () =>
              ({
                platform: 'bilibili',
                authenticated: true,
                imported: 0,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              }) as never,
          }
        );
        expect(blank530Rep.skipped).toBe(530);
        expect(blank530Rep.warnings).toHaveLength(1);
        expect(blank530Rep.warnings[0]).toContain('500');
        expect(blank530Rep.warnings[0]).toContain('30');

        const short2Rep = await syncBilibiliFollowings(
          {
            mediaSession: {
              fetch: async (reqUrl: string) => {
                if (reqUrl.includes('/nav')) {
                  return new Response(
                    JSON.stringify({ code: 0, data: { isLogin: true, mid: 888889 } }),
                    { status: 200 }
                  );
                }
                return new Response(
                  JSON.stringify({
                    code: 0,
                    data: {
                      total: 2,
                      list: [
                        { mid: 1001, uname: 'Valid UP' },
                        { mid: 1002, uname: '   ' },
                      ],
                    },
                  }),
                  { status: 200 }
                );
              },
            } as never,
            safeLoadMediaURL: async () => ({}) as never,
          },
          {
            call: async () =>
              ({
                platform: 'bilibili',
                authenticated: true,
                imported: 1,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              }) as never,
          }
        );
        expect(short2Rep.imported).toBe(1);
        expect(short2Rep.skipped).toBe(1);
        expect(short2Rep.warnings).toHaveLength(1);
        expect(short2Rep.warnings[0]).not.toContain('安全上限');
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 45_000);

  it('Round 25 regressions: destination-side RENAME_EXCHANGE + ln -T concurrency protection (P1-01), YouTube hidden descendant text + stylesheet visibility + referenced hidden button (P1-10-B), Spotify genuine show titles + mixed wrapper Your Shows recovery + multi-link banners (P1-11-B), nested-grid replacement + hide/reappear Browse snapshot (P1-10/11-C), viewport-aware 23-row overlap scrolling + multi-scroller & frozen-range reporting (P2-05), and Bilibili natural-end inconsistent totals (P2-04)', async () => {
    const tmpBase =
      process.env.MERIDIAN_TMP_DIR && fs.existsSync(process.env.MERIDIAN_TMP_DIR)
        ? process.env.MERIDIAN_TMP_DIR
        : os.tmpdir();
    const tmpRoot = fs.mkdtempSync(path.join(tmpBase, 'meridian-r25-reg-'));
    try {
      // 1. P1-01: Destination-side concurrency probes (concurrent destination replacement across exchange, concurrent new file, concurrent new directory)!
      {
        const cpMod = (await import('node:child_process')).default;
        const { writeDisposableVisualGateFixtureFileSync } = await import(
          '../src/shared/visual-gate-policy.js'
        );

        // (a) Concurrent destination replacement immediately before RENAME_EXCHANGE preserves second writer's inode (`nlink === 1`)!
        {
          const root = fs.mkdtempSync(path.join(tmpRoot, 'meridian-visual-gate-ledger-'));
          fs.writeFileSync(
            path.join(root, '.meridian-disposable-visual-gate'),
            'disposable-visual-gate\n',
            { mode: 0o600 }
          );
          const target = path.join(root, 'sample.pdf');
          const opts = {
            targetPath: target,
            disposableRootDir: root,
            durableRoots: [path.join(tmpRoot, 'durable-a')],
            content: 'writer1',
          };
          writeDisposableVisualGateFixtureFileSync({ ...opts, content: 'orig' });

          const origSpawn = cpMod.spawnSync.bind(cpMod);
          let injected = false;
          let writer2Fd = -1;
          const fdCountBefore = fs.readdirSync('/proc/self/fd').length;
          const spSpy = vi.spyOn(cpMod, 'spawnSync').mockImplementation(((
            cmd: string,
            args?: readonly string[],
            options?: unknown
          ) => {
            if (
              !injected &&
              cmd === '/usr/bin/mv' &&
              Array.isArray(args) &&
              args.includes('--exchange')
            ) {
              injected = true;
              const secondTmp = path.join(root, 'second.tmp');
              fs.writeFileSync(secondTmp, 'writer2', { mode: 0o600 });
              writer2Fd = fs.openSync(secondTmp, 'r');
              fs.renameSync(secondTmp, target);
            }
            return origSpawn(cmd, args as never, options as never);
          }) as typeof cpMod.spawnSync);

          try {
            expect(() => writeDisposableVisualGateFixtureFileSync(opts)).toThrow(
              /Destination fixture changed concurrently/
            );
          } finally {
            spSpy.mockRestore();
          }
          expect(injected).toBe(true);
          expect(fs.readFileSync(target, 'utf8')).toBe('writer2');
          expect(fs.fstatSync(writer2Fd).nlink).toBe(1);
          fs.closeSync(writer2Fd);
          expect(fs.readdirSync('/proc/self/fd').length - fdCountBefore).toBe(0);
        }

        // (b) Concurrent regular file & concurrent directory appearing during new-fixture publication (`ln -L -T`)!
        for (const concurrentKind of ['file', 'directory'] as const) {
          const root = fs.mkdtempSync(path.join(tmpRoot, 'meridian-visual-gate-ledger-'));
          fs.writeFileSync(
            path.join(root, '.meridian-disposable-visual-gate'),
            'disposable-visual-gate\n',
            { mode: 0o600 }
          );
          const target = path.join(root, 'fixture.pdf');
          const opts = {
            targetPath: target,
            disposableRootDir: root,
            durableRoots: [path.join(tmpRoot, `durable-${concurrentKind}`)],
            content: 'fixture',
          };
          const origSpawn = cpMod.spawnSync.bind(cpMod);
          let inserted = false;
          const spSpy = vi.spyOn(cpMod, 'spawnSync').mockImplementation(((
            cmd: string,
            args?: readonly string[],
            options?: unknown
          ) => {
            if (
              !inserted &&
              cmd === '/usr/bin/ln' &&
              Array.isArray(args) &&
              String(args[args.length - 1] ?? '').endsWith('/fixture.pdf')
            ) {
              inserted = true;
              if (concurrentKind === 'directory') {
                fs.mkdirSync(target, { mode: 0o700 });
              } else {
                fs.writeFileSync(target, 'concurrent-file', { mode: 0o600 });
              }
            }
            return origSpawn(cmd, args as never, options as never);
          }) as typeof cpMod.spawnSync);

          try {
            expect(() => writeDisposableVisualGateFixtureFileSync(opts)).toThrow(
              /Refusing to overwrite concurrently appearing destination/
            );
          } finally {
            spSpy.mockRestore();
          }
          expect(inserted).toBe(true);
          if (concurrentKind === 'directory') {
            expect(fs.statSync(target).isDirectory()).toBe(true);
            // Zero unintended inner files (such as `3`) inside the concurrent directory!
            expect(fs.readdirSync(target)).toEqual([]);
          } else {
            expect(fs.readFileSync(target, 'utf8')).toBe('concurrent-file');
            expect(fs.lstatSync(target).nlink).toBe(1);
          }
        }
      }

      // 2. P1-10-B: YouTube hidden descendant text (`Visible<span hidden>STALE</span>`), hidden Subscribe text inside Subscribed button,
      //    directly referenced hidden `<button id="lbl" hidden>Recommended</button>`, and stylesheet-hidden obsolete anchor!
      {
        const ytR25Html = `<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer>
              <button id="hid-rec-btn" hidden>Recommended</button>
              <section aria-labelledby="hid-rec-btn">
                <ytd-channel-renderer>
                  <a href="/channel/UC9830000000000000000091"><span id="text">Hidden Button Ref Promo</span></a>
                </ytd-channel-renderer>
              </section>
              <section>
                <h2>Subscriptions</h2>
                <ytd-channel-renderer>
                  <a id="css-hidden-obsolete" href="/channel/UC9830000000000000000092">Obsolete CSS Hidden</a>
                  <a href="/channel/UC9830000000000000000001"><span id="text">Visible<span hidden>STALE</span></span></a>
                  <ytd-subscribe-button-renderer>
                    <button>Subscribed<span hidden>Subscribe</span></button>
                  </ytd-subscribe-button-renderer>
                </ytd-channel-renderer>
              </section>
            </ytd-section-list-renderer>
          </ytd-browse>
        </body></html>`;

        let forwardedR25Yt: Array<{ channelId: string; title: string }> = [];
        const ytR25Rep = await syncYouTubeSubscriptions(
          {
            mediaSession: {
              fetch: async () => new Response(ytR25Html, { status: 200 }),
            } as never,
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://www.youtube.com/feed/channels',
                executeJavaScript: async (script: string) => {
                  const parsed = parseHTML(ytR25Html);
                  const r = staticDomReader(
                    'location',
                    'document',
                    'window',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://www.youtube.com', pathname: '/feed/channels' },
                    parsed.document,
                    {
                      ytcfg: { get: (k: string) => (k === 'LOGGED_IN' ? true : undefined) },
                      getComputedStyle: (el: Element) =>
                        el.id === 'css-hidden-obsolete'
                          ? { display: 'none', visibility: 'visible' }
                          : { display: 'block', visibility: 'visible' },
                    }
                  );
                },
              } as never),
          },
          {
            call: async (_m: string, payload: unknown) => {
              forwardedR25Yt =
                (payload as { entries: Array<{ channelId: string; title: string }> })?.entries ?? [];
              return {
                platform: 'youtube',
                authenticated: true,
                imported: forwardedR25Yt.length,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(ytR25Rep.warnings).toEqual([]);
        expect(forwardedR25Yt).toEqual([
          {
            channelId: 'UC9830000000000000000001',
            title: 'Visible',
          },
        ]);
      }

      // 3. P1-11-B: Spotify genuine show titles (`Popular Front`, `Uncharted`), neutral wrapper `Recommended -> Your Shows -> Saved`,
      //    and headingless promotional banner with TWO featured links!
      {
        const spR25Html = `<!doctype html><html><body>
          <main>
            <section>
              <div title="Recommended">
                <a href="/show/showR25BAN2FT001">Featured Link One</a>
                <a href="/show/showR25BAN2FT002">Featured Link Two</a>
              </div>
              <div data-testid="showsGrid">
                <article><a href="/show/showR25BAN2GRD03">Promo Grid After Two-Link Banner</a></article>
              </div>
            </section>
            <div data-testid="showsGrid">
              <article aria-label="Popular Front" title="Popular Front">
                <a href="/show/showR25POPFRNT04" aria-label="Popular Front" title="Popular Front">Popular Front</a>
              </article>
              <article aria-label="Uncharted" title="Uncharted">
                <a href="/show/showR25UNCHRTD05" aria-label="Uncharted" title="Uncharted">Uncharted</a>
              </article>
              <article><a href="/show/showR25CTRLSAV06">Control Saved</a></article>
            </div>
            <div data-testid="showsGrid">
              <div>
                <h2>Recommended</h2>
                <article><a href="/show/showR25LEADPRM07">Leading Wrapper Promo</a></article>
                <h2>Your Shows</h2>
                <article><a href="/show/showR25RECVSAV08">Recovered Your Shows Saved</a></article>
              </div>
            </div>
          </main>
        </body></html>`;

        let forwardedR25Sp: string[] = [];
        const spR25Rep = await syncSpotifySavedPodcasts(
          {
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://open.spotify.com/collection/podcasts',
                executeJavaScript: async (script: string) => {
                  const parsed = parseHTML(spR25Html);
                  const r = staticDomReader(
                    'location',
                    'document',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                    parsed.document
                  );
                },
              } as never),
          },
          {
            call: async (_m: string, payload: unknown) => {
              forwardedR25Sp = (
                (payload as { entries: Array<{ title: string }> })?.entries ?? []
              ).map((e) => e.title);
              return {
                platform: 'spotify',
                authenticated: true,
                imported: forwardedR25Sp.length,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(spR25Rep.warnings).toEqual([]);
        expect(forwardedR25Sp).toEqual([
          'Popular Front',
          'Uncharted',
          'Control Saved',
          'Recovered Your Shows Saved',
        ]);
      }

      // 4. P1-10/11-C: Nested disallowed grids inside surviving grid AND visible -> hidden -> visible Browse section snapshot!
      {
        for (const r25Trans of [
          'nested_grid_labeled_browse',
          'nested_grid_headed_recommended',
          'visible_browse_hides_then_reappears',
        ] as const) {
          const initHtml =
            r25Trans === 'visible_browse_hides_then_reappears'
              ? `<!doctype html><html><body><main><div id="vp" data-overlayscrollbars-viewport="true"><div id="grid" data-testid="showsGrid"><article><a href="/show/showR25SNAPSAV01">Saved Snap</a></article></div><section id="toggle-browse" aria-label="Browse"><article><a href="/show/showR25SNAPPRM01">Browse Snap</a></article></section></div></main></body></html>`
              : `<!doctype html><html><body><main><div id="vp" data-overlayscrollbars-viewport="true"><div id="grid" data-testid="showsGrid"><article><a href="/show/showR25NESTSAV01">Saved Before Nested</a></article></div></div></main></body></html>`;

          const dom = parseHTML(initHtml);
          let st = 0;
          let stepIdx = 0;
          Object.defineProperty(dom.document.getElementById('vp')!, 'scrollTop', {
            configurable: true,
            get: () => st,
            set: (v: number) => {
              stepIdx += 1;
              if (r25Trans === 'nested_grid_labeled_browse' && stepIdx === 1) {
                st = v;
                dom.document.getElementById('grid')!.innerHTML =
                  '<div role="grid" aria-label="Browse"><article><a href="/show/showR25NESTPRM01">Nested Browse</a></article></div>';
              } else if (r25Trans === 'nested_grid_headed_recommended' && stepIdx === 1) {
                st = v;
                dom.document.getElementById('grid')!.innerHTML =
                  '<div role="grid"><h2>Recommended</h2><article><a href="/show/showR25NESTPRM02">Nested Recommended</a></article></div>';
              } else if (r25Trans === 'visible_browse_hides_then_reappears') {
                if (stepIdx === 1) {
                  st = v;
                  dom.document.getElementById('toggle-browse')!.setAttribute('hidden', '');
                } else if (stepIdx === 2) {
                  st = v;
                  dom.document.getElementById('grid')!.remove();
                  dom.document.getElementById('toggle-browse')!.removeAttribute('hidden');
                }
              }
            },
          });

          let ledgerCalled = false;
          const rep = await syncSpotifySavedPodcasts(
            {
              mediaView: { webContents: {} } as never,
              safeLoadMediaURL: async () => ({}) as never,
              withBackgroundMediaDocument: async (_url, fn) =>
                fn({
                  getURL: () => 'https://open.spotify.com/collection/podcasts',
                  executeJavaScript: async (script: string) => {
                    const r = staticDomReader(
                      'location',
                      'document',
                      `return (${script.trim().replace(/;$/, '')});`
                    );
                    return r(
                      { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                      dom.document
                    );
                  },
                } as never),
            },
            {
              call: async () => {
                ledgerCalled = true;
                return {} as never;
              },
            }
          );
          expect(ledgerCalled, r25Trans).toBe(false);
          expect(rep.imported, r25Trans).toBe(0);
          expect(rep.warnings.length, r25Trans).toBeGreaterThanOrEqual(1);
        }
      }

      // 5. P2-05: 600px viewport with 120px virtualized rows (23 shows, 0 omissions!), two independent scrollers, and non-advancing positive-range scroller!
      {
        // (a) 23 shows * 120px = 2760px in 600px viewport (5 visible rows per slice) -> ALL 23/23 harvested (including rows 5, 11, 17)!
        const renderSlice = (topPx: number) => {
          const firstRow = Math.floor(topPx / 120);
          const endRow = Math.min(23, Math.ceil((topPx + 600) / 120));
          const rows: string[] = [];
          for (let r = firstRow; r < endRow; r++) {
            // Only complete rows `[firstRow, firstRow + 5)` are rendered when `topPx` is a multiple of 120!
            if (r * 120 >= topPx && (r + 1) * 120 <= topPx + 600) {
              rows.push(
                `<article><a href="/show/showR25ROW${String(r).padStart(6, '0')}">Row ${r}</a></article>`
              );
            }
          }
          return rows.join('');
        };
        const v23Dom = parseHTML(`<!doctype html><html><body>
          <main>
            <div id="vp-23" data-overlayscrollbars-viewport="true">
              <div id="grid-23" data-testid="showsGrid">${renderSlice(0)}</div>
            </div>
          </main>
        </body></html>`);
        let top23 = 0;
        Object.defineProperties(v23Dom.document.getElementById('vp-23')!, {
          scrollHeight: { configurable: true, get: () => 23 * 120 },
          clientHeight: { configurable: true, get: () => 600 },
          scrollTop: {
            configurable: true,
            get: () => top23,
            set: (v: number) => {
              const next = Math.min(23 * 120 - 600, Math.max(0, Math.floor(v)));
              if (next !== top23) {
                top23 = next;
                v23Dom.document.getElementById('grid-23')!.innerHTML = renderSlice(top23);
              }
            },
          },
        });
        const spRunner = staticDomReader(
          'location',
          'document',
          `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
        );
        const v23Res = (await spRunner(
          { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
          v23Dom.document
        )) as { entries: Array<{ title: string }>; incompleteScroll: boolean };
        expect(v23Res.incompleteScroll).toBe(false);
        expect(v23Res.entries.map((e) => e.title)).toEqual(
          Array.from({ length: 23 }, (_, i) => `Row ${i}`)
        );

        // (b) Positive scroll range (`2400px` / `600px`) with non-advancing `scrollTop = 0` -> `incompleteScroll: true` & 1 warning!
        const frozenDom = parseHTML(`<!doctype html><html><body>
          <main>
            <div id="frozen-vp" data-overlayscrollbars-viewport="true">
              <div data-testid="showsGrid">
                <article><a href="/show/showR25FROZEN001">Frozen Top Show</a></article>
              </div>
            </div>
          </main>
        </body></html>`);
        Object.defineProperties(frozenDom.document.getElementById('frozen-vp')!, {
          scrollHeight: { configurable: true, get: () => 2400 },
          clientHeight: { configurable: true, get: () => 600 },
          scrollTop: {
            configurable: true,
            get: () => 0,
            set: () => {
              // Frozen scroller refuses to advance
            },
          },
        });
        const frozenRep = await syncSpotifySavedPodcasts(
          {
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://open.spotify.com/collection/podcasts',
                executeJavaScript: async (script: string) => {
                  const r = staticDomReader(
                    'location',
                    'document',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                    frozenDom.document
                  );
                },
              } as never),
          },
          {
            call: async () =>
              ({
                platform: 'spotify',
                authenticated: true,
                imported: 1,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              }) as never,
          }
        );
        expect(frozenRep.warnings).toHaveLength(1);
        expect(frozenRep.warnings[0]).toContain('未展开');

        // (c) Two independently scrollable collections: scroller 1 finishes, scroller 2 still has remaining range -> incomplete warning emitted!
        const dualDom = parseHTML(`<!doctype html><html><body>
          <main>
            <div id="dual-vp-1" data-overlayscrollbars-viewport="true">
              <div id="dual-grid-1" data-testid="showsGrid">
                <article><a href="/show/showR25DUAL1A001">Dual 1A</a></article>
              </div>
            </div>
            <div id="dual-vp-2" data-overlayscrollbars-viewport="true">
              <div id="dual-grid-2" data-testid="showsGrid">
                <article><a href="/show/showR25DUAL2A001">Dual 2A</a></article>
              </div>
            </div>
          </main>
        </body></html>`);
        let dualTop1 = 0;
        let dualTop2 = 0;
        Object.defineProperties(dualDom.document.getElementById('dual-vp-1')!, {
          scrollHeight: { configurable: true, get: () => 1000 },
          clientHeight: { configurable: true, get: () => 600 },
          scrollTop: {
            configurable: true,
            get: () => dualTop1,
            set: (v: number) => {
              const next = Math.min(400, Math.max(0, v));
              if (next !== dualTop1) {
                dualTop1 = next;
                const c = dualDom.document.createElement('article');
                c.innerHTML = '<a href="/show/showR25DUAL1B002">Dual 1B</a>';
                dualDom.document.getElementById('dual-grid-1')!.appendChild(c);
              }
            },
          },
        });
        Object.defineProperties(dualDom.document.getElementById('dual-vp-2')!, {
          scrollHeight: { configurable: true, get: () => 9000 },
          clientHeight: { configurable: true, get: () => 600 },
          scrollTop: {
            configurable: true,
            get: () => dualTop2,
            set: (v: number) => {
              const next = Math.min(8400, Math.max(0, v));
              if (next !== dualTop2) {
                dualTop2 = next;
                const c = dualDom.document.createElement('article');
                c.innerHTML = `<a href="/show/showR25DUAL2X${String(next).padStart(4, '0')}">Dual 2 @ ${next}</a>`;
                dualDom.document.getElementById('dual-grid-2')!.appendChild(c);
              }
            },
          },
        });
        let dualForwarded: string[] = [];
        const dualRep = await syncSpotifySavedPodcasts(
          {
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://open.spotify.com/collection/podcasts',
                executeJavaScript: async (script: string) => {
                  const r = staticDomReader(
                    'location',
                    'document',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                    dualDom.document
                  );
                },
              } as never),
          },
          {
            call: async (_m: string, payload: unknown) => {
              dualForwarded = (
                (payload as { entries: Array<{ title: string }> })?.entries ?? []
              ).map((e) => e.title);
              return {
                platform: 'spotify',
                authenticated: true,
                imported: dualForwarded.length,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              } as never;
            },
          }
        );
        expect(dualForwarded).toContain('Dual 1B');
        expect(dualTop2).toBeGreaterThan(0);
        expect(dualRep.warnings).toHaveLength(1);
        expect(dualRep.warnings[0]).toContain('未展开');
      }

      // 6. P2-04: Bilibili natural list completion (`< 50` returned) with inconsistent `total: 3` -> zero pagination/safety-cap misattribution!
      {
        for (const [list, expectedValid, expectedSkipped] of [
          [
            [
              { mid: 2001, uname: 'UP A' },
              { mid: 2002, uname: '   ' },
            ],
            1,
            2,
          ],
          [
            [
              { mid: 2003, uname: 'UP B' },
              { mid: 2004, uname: 'UP C' },
            ],
            2,
            1,
          ],
          [[], 0, 3],
        ] as const) {
          const rep = await syncBilibiliFollowings(
            {
              mediaSession: {
                fetch: async (reqUrl: string) => {
                  if (reqUrl.includes('/nav')) {
                    return new Response(
                      JSON.stringify({ code: 0, data: { isLogin: true, mid: 999991 } }),
                      { status: 200 }
                    );
                  }
                  return new Response(
                    JSON.stringify({ code: 0, data: { total: 3, list } }),
                    { status: 200 }
                  );
                },
              } as never,
              safeLoadMediaURL: async () => ({}) as never,
            },
            {
              call: async () =>
                ({
                  platform: 'bilibili',
                  authenticated: true,
                  imported: expectedValid,
                  updated: 0,
                  skipped: 0,
                  ambiguous: [],
                  warnings: [],
                }) as never,
            }
          );
          expect(rep.imported).toBe(expectedValid);
          expect(rep.skipped).toBe(expectedSkipped);
          expect(rep.warnings).toHaveLength(1);
          expect(rep.warnings[0]).not.toContain('安全上限');
          expect(rep.warnings[0]).not.toContain('分页');
        }
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 45_000);

  it('Round 26 regressions: all 6 P1-01 concurrency/rollback windows (absent-fsync, existing-fsync, existing-pre, existing-post, existing-failed-rollback, existing-poststat), YouTube W3C AccName 1.2 precedence & image/title fallbacks (P1-10-B), Spotify populated banners + multi-card banners + bare single-show title wrappers (P1-11-B), simultaneous grid-unmount + Browse-hide/reappear snapshot (P1-10/11-C), and 200px-row / pre-scrolled / inner-descendant Spotify virtualizer coverage (P2-05)', async () => {
    const tmpBase =
      process.env.MERIDIAN_TMP_DIR && fs.existsSync(process.env.MERIDIAN_TMP_DIR)
        ? process.env.MERIDIAN_TMP_DIR
        : os.tmpdir();
    const tmpRoot = fs.mkdtempSync(path.join(tmpBase, 'meridian-r26-reg-'));
    try {
      // 1. P1-01: Full 6-window destination concurrency & rollback matrix (`absent-fsync`, `existing-fsync`, `existing-pre`, `existing-post`, `existing-failed-rollback`, `existing-poststat`)!
      {
        const cpMod = (await import('node:child_process')).default;
        const { writeDisposableVisualGateFixtureFileSync } = await import(
          '../src/shared/visual-gate-policy.js'
        );

        for (const when of [
          'absent-fsync',
          'existing-fsync',
          'existing-pre',
          'existing-post',
          'existing-failed-rollback',
          'existing-poststat',
        ] as const) {
          const root = fs.mkdtempSync(path.join(tmpRoot, 'meridian-visual-gate-ledger-'));
          fs.writeFileSync(
            path.join(root, '.meridian-disposable-visual-gate'),
            'disposable-visual-gate\n',
            { mode: 0o600 }
          );
          const target = path.join(root, 'sample.pdf');
          const opts = {
            targetPath: target,
            disposableRootDir: root,
            durableRoots: [path.join(tmpRoot, `durable-${when}`)],
            content: 'one',
          };

          const origSpawn = cpMod.spawnSync.bind(cpMod);
          const origFsync = fs.fsyncSync.bind(fs);
          const origLstat = fs.lstatSync.bind(fs);
          let otherFd = -1;
          let origFd = -1;
          let exCount = 0;
          let postStatThrown = false;
          let caughtMsg = 'ok';

          const injectSecondWriter = () => {
            if (otherFd >= 0) return;
            const otherPath = path.join(root, 'other');
            fs.writeFileSync(otherPath, 'two', { mode: 0o600 });
            otherFd = fs.openSync(otherPath, 'r');
            fs.renameSync(otherPath, target);
          };

          if (!when.startsWith('absent')) {
            writeDisposableVisualGateFixtureFileSync({ ...opts, content: 'original' });
            origFd = fs.openSync(target, 'r');
          }

          const fsyncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation(((fd: number) => {
            origFsync(fd);
            if (when.endsWith('fsync')) {
              injectSecondWriter();
            }
          }) as typeof fs.fsyncSync);

          const spawnSpy = vi.spyOn(cpMod, 'spawnSync').mockImplementation(((
            cmd: string,
            args?: readonly string[],
            options?: unknown
          ) => {
            if (Array.isArray(args) && args.includes('--exchange')) {
              exCount += 1;
              if (
                exCount === 1 &&
                (when === 'existing-pre' || when === 'existing-failed-rollback')
              ) {
                injectSecondWriter();
              }
              if (exCount === 2 && when === 'existing-failed-rollback') {
                return { status: 1, stderr: 'simulated rollback helper failure' } as never;
              }
              const res = origSpawn(cmd, args as never, options as never);
              if (exCount === 1 && when === 'existing-post') {
                injectSecondWriter();
              }
              return res;
            }
            return origSpawn(cmd, args as never, options as never);
          }) as typeof cpMod.spawnSync);

          const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((
            p: fs.PathLike,
            statOpts?: unknown
          ) => {
            if (when === 'existing-poststat' && exCount === 1 && !postStatThrown) {
              postStatThrown = true;
              throw new Error('post-exchange stat failed');
            }
            return origLstat(p, statOpts as never);
          }) as typeof fs.lstatSync);

          try {
            try {
              writeDisposableVisualGateFixtureFileSync(opts);
            } catch (err) {
              caughtMsg = err instanceof Error ? err.message : String(err);
            }
          } finally {
            lstatSpy.mockRestore();
            spawnSpy.mockRestore();
            fsyncSpy.mockRestore();
          }

          const stagedLeftovers = fs
            .readdirSync(root, { recursive: true })
            .map(String)
            .filter((x) => x.includes('vg-tmp') || x.includes('vg-airlock'));
          expect(stagedLeftovers, `leftovers for ${when}`).toEqual([]);

          if (when === 'existing-poststat') {
            expect(caughtMsg).toContain('post-exchange stat failed');
            expect(fs.readFileSync(target, 'utf8')).toBe('original');
            expect(fs.fstatSync(origFd).nlink).toBe(1);
          } else {
            if (when === 'existing-post') {
              expect(caughtMsg).toBe('ok');
            } else {
              expect(caughtMsg).not.toBe('ok');
            }
            expect(fs.readFileSync(target, 'utf8'), `target for ${when}`).toBe('two');
            expect(fs.fstatSync(otherFd).nlink, `otherLinks for ${when}`).toBe(1);
            if (origFd >= 0) {
              expect(fs.fstatSync(origFd).nlink, `originalLinks for ${when}`).toBe(0);
            }
          }

          if (otherFd >= 0) fs.closeSync(otherFd);
          if (origFd >= 0) fs.closeSync(origFd);
        }
      }

      // 2. P1-10-B: YouTube W3C AccName 1.2 precedence (aria-label > subtree text > title on referenced element; aria-labelledby > aria-label on subscribe button; <img alt> inside referenced button)!
      {
        const ytR26Html = `<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer>
              <button id="pos-expand-btn" aria-label="Subscriptions">Expand</button>
              <section aria-labelledby="pos-expand-btn">
                <ytd-channel-renderer>
                  <a href="/channel/UC9840000000000000000001"><span id="text">Retained Via Button AriaLabel</span></a>
                </ytd-channel-renderer>
                <ytd-channel-renderer>
                  <a href="/channel/UC9840000000000000000002"><span id="text">Unsub Via Button AriaLabelledBy</span></a>
                  <ytd-subscribe-button-renderer>
                    <span id="sub-ref-unsub" hidden>Subscribe</span>
                    <button aria-labelledby="sub-ref-unsub" aria-label="Subscribed">Subscribed</button>
                  </ytd-subscribe-button-renderer>
                </ytd-channel-renderer>
              </section>

              <button id="img-rec-btn"><img alt="Recommended"></button>
              <section aria-labelledby="img-rec-btn">
                <ytd-channel-renderer>
                  <a href="/channel/UC9840000000000000000003"><span id="text">Excluded Via Img Alt Button</span></a>
                </ytd-channel-renderer>
              </section>

              <button id="title-rec-btn" title="Recommended"></button>
              <section aria-labelledby="title-rec-btn">
                <ytd-channel-renderer>
                  <a href="/channel/UC9840000000000000000004"><span id="text">Excluded Via Title Button</span></a>
                </ytd-channel-renderer>
              </section>
            </ytd-section-list-renderer>
          </ytd-browse>
        </body></html>`;
        const ytR26Dom = parseHTML(ytR26Html);
        const runYt = new Function(
          'window',
          'document',
          'location',
          `return (${STATIC_YOUTUBE_CHANNELS_DOM_READER_JS.trim().replace(/;$/, '')});`
        );
        const ytRes = (await runYt(ytR26Dom.window, ytR26Dom.document, {
          origin: 'https://www.youtube.com',
          pathname: '/feed/channels',
        })) as {
          signedOut: boolean;
          entries: Array<{ channelId: string; title: string }>;
          excludedChannelIds: string[];
        };
        expect(ytRes.signedOut).toBe(false);
        expect(ytRes.entries.map((e) => e.title)).toEqual(['Retained Via Button AriaLabel']);
        expect(ytRes.excludedChannelIds).toContain('UC9840000000000000000002');
        expect(ytRes.excludedChannelIds).toContain('UC9840000000000000000003');
        expect(ytRes.excludedChannelIds).toContain('UC9840000000000000000004');
      }

      // 3. P1-11-B: Spotify populated banner before `<h2>Your Shows</h2>`, multi-card promo banner before `showsGrid`, and bare `<div title="Popular Front">` single-show wrapper!
      {
        const evalSp = async (htmlBody: string) => {
          const dom = parseHTML(`<!doctype html><html><body>${htmlBody}</body></html>`);
          const fn = staticDomReader(
            'location',
            'document',
            `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
          );
          return (await fn(
            { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
            dom.document
          )) as {
            invalidDocument: boolean;
            entries: Array<{ showId: string; title: string }>;
          };
        };

        // (a) Populated 2-link banner followed by `<h2>Your Shows</h2>` inside `showsGrid` -> `Saved After Banner` retained!
        const r1 = await evalSp(`
          <main>
            <div data-testid="showsGrid">
              <div title="Recommended">
                <a href="/show/showR26FEATA0001">Feat A</a>
                <a href="/show/showR26FEATB0002">Feat B</a>
              </div>
              <h2>Your Shows</h2>
              <article><a href="/show/showR26SAVED0003">Saved After Banner</a></article>
            </div>
          </main>
        `);
        expect(r1.invalidDocument).toBe(false);
        expect(r1.entries.map((e) => e.title)).toEqual(['Saved After Banner']);

        // (b) Multi-card promo banner `<div title="Recommended"><article>...</article><article>...</article></div>` directly preceding `showsGrid` -> rejected!
        const r2 = await evalSp(`
          <main>
            <div title="Recommended">
              <article><a href="/show/showR26CARDF1001">Feat 1</a></article>
              <article><a href="/show/showR26CARDF2002">Feat 2</a></article>
            </div>
            <div data-testid="showsGrid">
              <article><a href="/show/showR26PROMOG003">Promo Grid Item</a></article>
            </div>
          </main>
        `);
        expect(r2.invalidDocument).toBe(true);
        expect(r2.entries).toEqual([]);

        // (c) Bare non-semantic `<div title="Popular Front"><a href="/show/...">Popular Front</a></div>` -> retained!
        const r3 = await evalSp(`
          <main>
            <div data-testid="showsGrid">
              <div title="Popular Front">
                <a href="/show/showR26POPFR0001">Popular Front</a>
              </div>
            </div>
          </main>
        `);
        expect(r3.invalidDocument).toBe(false);
        expect(r3.entries.map((e) => e.title)).toEqual(['Popular Front']);
      }

      // 4. P1-10/11-C: Simultaneous `showsGrid` unmount + `Browse` hiding in Harvest 1, followed by `Browse` reappearing alone in Harvest 2 -> revokes stale observation!
      {
        const simDom = parseHTML(`<!doctype html><html><body>
          <main>
            <div id="sim-vp" data-overlayscrollbars-viewport="true">
              <div id="sim-grid" data-testid="showsGrid">
                <article><a href="/show/showR26SIMSAVED1">Stale Saved Show</a></article>
              </div>
              <section id="sim-browse" aria-label="Browse">
                <p>Browse Podcasts</p>
              </section>
            </div>
          </main>
        </body></html>`);
        let simTop = 0;
        let simStep = 0;
        Object.defineProperties(simDom.document.getElementById('sim-vp')!, {
          scrollHeight: { configurable: true, get: () => 2400 },
          clientHeight: { configurable: true, get: () => 600 },
          scrollTop: {
            configurable: true,
            get: () => simTop,
            set: (v: number) => {
              const next = Math.min(1800, Math.max(0, v));
              if (next !== simTop) {
                simTop = next;
                simStep += 1;
                if (simStep === 1) {
                  // Harvest 1: showsGrid disappears AND Browse hides simultaneously
                  simDom.document.getElementById('sim-grid')?.remove();
                  simDom.document.getElementById('sim-browse')?.setAttribute('hidden', '');
                } else if (simStep === 2) {
                  // Harvest 2: Browse reappears while showsGrid remains absent
                  simDom.document.getElementById('sim-browse')?.removeAttribute('hidden');
                }
              }
            },
          },
        });
        const fnSim = staticDomReader(
          'location',
          'document',
          `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
        );
        const simRes = (await fnSim(
          { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
          simDom.document
        )) as { invalidDocument: boolean; entries: Array<{ title: string }> };
        expect(simRes.entries).toEqual([]);
        expect(simRes.invalidDocument).toBe(true);
      }

      // 5. P2-05: 23 virtualized 200px rows in 600px viewport (both scrollTop=0 and pre-scrolled scrollTop=600), unrewindable pre-scrolled viewport, and inner descendant viewport inside showsGrid!
      {
        const run200pxVirtualizer = async (initialTop: number, lockMinTop = false) => {
          const vDom = parseHTML(`<!doctype html><html><body>
            <main>
              <div id="v200-vp" data-overlayscrollbars-viewport="true">
                <div id="v200-grid" data-testid="showsGrid"></div>
              </div>
            </main>
          </body></html>`);
          const totalRows = 23;
          const rowH = 200;
          const viewH = 600;
          const totalH = totalRows * rowH; // 4600
          let curTop = initialTop;
          const renderCompleteRows = () => {
            const grid = vDom.document.getElementById('v200-grid')!;
            const htmlParts: string[] = [];
            for (let r = 0; r < totalRows; r++) {
              const y0 = r * rowH;
              const y1 = y0 + rowH;
              // Strict complete-row virtualizer: mounts ONLY rows completely inside [curTop, curTop + viewH]
              if (y0 >= curTop && y1 <= curTop + viewH) {
                htmlParts.push(
                  `<article><a href="/show/showR26ROW${String(r).padStart(6, '0')}">Row ${r}</a></article>`
                );
              }
            }
            grid.innerHTML = htmlParts.join('');
          };
          renderCompleteRows();
          Object.defineProperties(vDom.document.getElementById('v200-vp')!, {
            scrollHeight: { configurable: true, get: () => totalH },
            clientHeight: { configurable: true, get: () => viewH },
            scrollTop: {
              configurable: true,
              get: () => curTop,
              set: (v: number) => {
                const minAllowed = lockMinTop ? initialTop : 0;
                const clamped = Math.min(totalH - viewH, Math.max(minAllowed, v));
                if (clamped !== curTop) {
                  curTop = clamped;
                  renderCompleteRows();
                }
              },
            },
          });
          let harvested: string[] = [];
          const rep = await syncSpotifySavedPodcasts(
            {
              mediaView: { webContents: {} } as never,
              safeLoadMediaURL: async () => ({}) as never,
              withBackgroundMediaDocument: async (_url, fn) =>
                fn({
                  getURL: () => 'https://open.spotify.com/collection/podcasts',
                  executeJavaScript: async (script: string) => {
                    const r = staticDomReader(
                      'location',
                      'document',
                      `return (${script.trim().replace(/;$/, '')});`
                    );
                    return r(
                      { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                      vDom.document
                    );
                  },
                } as never),
            },
            {
              call: async (_m: string, payload: unknown) => {
                harvested = (
                  (payload as { entries: Array<{ title: string }> })?.entries ?? []
                ).map((e) => e.title);
                return {
                  platform: 'spotify',
                  authenticated: true,
                  imported: harvested.length,
                  updated: 0,
                  skipped: 0,
                  ambiguous: [],
                  warnings: [],
                } as never;
              },
            }
          );
          return { harvested, rep };
        };

        // (a) Standard 200px rows from scrollTop=0 -> all 23/23 rows harvested, 0 warnings!
        const resFrom0 = await run200pxVirtualizer(0, false);
        expect(resFrom0.harvested).toHaveLength(23);
        expect(resFrom0.rep.warnings).toEqual([]);

        // (b) Pre-scrolled scrollTop=600 (rewindable) -> rewinds to 0 and harvests all 23/23 rows (including Row 0..2), 0 warnings!
        const resPreScrolledRewindable = await run200pxVirtualizer(600, false);
        expect(resPreScrolledRewindable.harvested).toContain('Row 0');
        expect(resPreScrolledRewindable.harvested).toHaveLength(23);
        expect(resPreScrolledRewindable.rep.warnings).toEqual([]);

        // (c) Pre-scrolled scrollTop=600 (unrewindable) -> emits incompleteScroll warning!
        const resPreScrolledLocked = await run200pxVirtualizer(600, true);
        expect(resPreScrolledLocked.rep.warnings).toHaveLength(1);
        expect(resPreScrolledLocked.rep.warnings[0]).toContain('未展开');

        // (d) Inner descendant scroll viewport INSIDE `showsGrid` with remaining range -> emits incompleteScroll warning!
        const innerVpDom = parseHTML(`<!doctype html><html><body>
          <main>
            <div data-testid="showsGrid">
              <div id="inner-desc-vp" data-overlayscrollbars-viewport="true">
                <article><a href="/show/showR26INNERVP01">Inner Descendant Show</a></article>
              </div>
            </div>
          </main>
        </body></html>`);
        Object.defineProperties(innerVpDom.document.getElementById('inner-desc-vp')!, {
          scrollHeight: { configurable: true, get: () => 4600 },
          clientHeight: { configurable: true, get: () => 600 },
          scrollTop: {
            configurable: true,
            get: () => 0,
            set: () => {
              // frozen inner descendant viewport
            },
          },
        });
        const innerVpRep = await syncSpotifySavedPodcasts(
          {
            mediaView: { webContents: {} } as never,
            safeLoadMediaURL: async () => ({}) as never,
            withBackgroundMediaDocument: async (_url, fn) =>
              fn({
                getURL: () => 'https://open.spotify.com/collection/podcasts',
                executeJavaScript: async (script: string) => {
                  const r = staticDomReader(
                    'location',
                    'document',
                    `return (${script.trim().replace(/;$/, '')});`
                  );
                  return r(
                    { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                    innerVpDom.document
                  );
                },
              } as never),
          },
          {
            call: async () =>
              ({
                platform: 'spotify',
                authenticated: true,
                imported: 1,
                updated: 0,
                skipped: 0,
                ambiguous: [],
                warnings: [],
              }) as never,
          }
        );
        expect(innerVpRep.warnings).toHaveLength(1);
        expect(innerVpRep.warnings[0]).toContain('未展开');
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 45_000);

  it('Round 27 regressions: ownership-safe rollback across combined poststat/exchange/pre-rollback/thrown-helper races (P1-01), nested role="img" AccName precedence & <img alt="Plus"> Subscribe button (P1-10-B), wrapped multi-link banners + headed grids after multi-card banners + cover-image vs visible show title & O(N) deep-wrapper title cache (P1-11-B/P2-01), and persistent 410px / variable 250-400-250 / unverified-coverage virtualizers (P2-05)', async () => {
    const tmpBase =
      process.env.MERIDIAN_TMP_DIR && fs.existsSync(process.env.MERIDIAN_TMP_DIR)
        ? process.env.MERIDIAN_TMP_DIR
        : os.tmpdir();
    const tmpRoot = fs.mkdtempSync(path.join(tmpBase, 'meridian-r27-reg-'));
    try {
      // 1. P1-01: Ownership-safe rollback across all 4 combined failure & concurrent-exchange probes!
      {
        const cpMod = (await import('node:child_process')).default;
        const { writeDisposableVisualGateFixtureFileSync } = await import(
          '../src/shared/visual-gate-policy.js'
        );

        for (const mode of [
          'post-replace-then-stat-fail',
          'second-writer-atomic-exchange',
          'replace-before-rollback',
          'rollback-helper-throws',
        ] as const) {
          const root = fs.mkdtempSync(path.join(tmpRoot, 'meridian-visual-gate-ledger-'));
          fs.writeFileSync(
            path.join(root, '.meridian-disposable-visual-gate'),
            'disposable-visual-gate\n',
            { mode: 0o600 }
          );
          const target = path.join(root, 'sample.pdf');
          const opts = {
            targetPath: target,
            disposableRootDir: root,
            durableRoots: [path.join(tmpRoot, `durable-${mode}`)],
            content: 'one',
          };
          writeDisposableVisualGateFixtureFileSync({ ...opts, content: 'old' });
          const oldFd = fs.openSync(target, 'r');

          const origSpawn = cpMod.spawnSync.bind(cpMod);
          const origLstat = fs.lstatSync.bind(fs);
          let newerFd = -1;
          let thirdFd = -1;
          let secondExStageDir: string | null = null;
          let exCount = 0;
          let statFailed = false;

          const writeNewerViaRename = (val: string): number => {
            const p = path.join(root, `writer-${val}`);
            fs.writeFileSync(p, val, { mode: 0o600 });
            const fd = fs.openSync(p, 'r');
            fs.renameSync(p, target);
            return fd;
          };

          const writeNewerViaExchange = (val: string): number => {
            secondExStageDir = fs.mkdtempSync(path.join(tmpRoot, 'second-writer-stage-'));
            const p = path.join(secondExStageDir, 'newer.pdf');
            fs.writeFileSync(p, val, { mode: 0o600 });
            const fd = fs.openSync(p, 'r');
            const r = origSpawn('/usr/bin/mv', ['--exchange', '-T', p, target]);
            expect(r.status).toBe(0);
            return fd;
          };

          const spSpy = vi.spyOn(cpMod, 'spawnSync').mockImplementation(((
            cmd: string,
            args?: readonly string[],
            options?: unknown
          ) => {
            if (Array.isArray(args) && args.includes('--exchange')) {
              exCount += 1;
              if (
                exCount === 1 &&
                (mode === 'replace-before-rollback' || mode === 'rollback-helper-throws')
              ) {
                newerFd = writeNewerViaRename('two');
              }
              if (exCount === 2 && mode === 'replace-before-rollback') {
                thirdFd = writeNewerViaRename('three');
              }
              if (exCount === 2 && mode === 'rollback-helper-throws') {
                throw new Error('simulated rollback helper crash');
              }
              const res = origSpawn(cmd, args as never, options as never);
              if (exCount === 1 && mode === 'post-replace-then-stat-fail') {
                newerFd = writeNewerViaRename('newer');
              }
              if (exCount === 1 && mode === 'second-writer-atomic-exchange') {
                newerFd = writeNewerViaExchange('newer');
              }
              return res;
            }
            return origSpawn(cmd, args as never, options as never);
          }) as typeof cpMod.spawnSync);

          const lsSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((
            p: fs.PathLike,
            sOpts?: unknown
          ) => {
            if (mode === 'post-replace-then-stat-fail' && exCount === 1 && !statFailed) {
              statFailed = true;
              throw new Error('simulated post-exchange stat failure');
            }
            return origLstat(p, sOpts as never);
          }) as typeof fs.lstatSync);

          let caught = 'ok';
          try {
            try {
              writeDisposableVisualGateFixtureFileSync(opts);
            } catch (err) {
              caught = err instanceof Error ? err.message : String(err);
            }
          } finally {
            lsSpy.mockRestore();
            spSpy.mockRestore();
          }

          const leftovers = fs
            .readdirSync(root, { recursive: true })
            .map(String)
            .filter((x) => x.includes('vg-tmp') || x.includes('vg-airlock'));
          expect(leftovers, `leftovers for ${mode}`).toEqual([]);
          expect(fs.fstatSync(oldFd).nlink, `oldLinks for ${mode}`).toBe(0);

          if (mode === 'second-writer-atomic-exchange') {
            expect(caught).toBe('ok');
            expect(fs.readFileSync(target, 'utf8')).toBe('newer');
            expect(fs.fstatSync(newerFd).nlink).toBe(1);
          } else if (mode === 'post-replace-then-stat-fail') {
            expect(caught).toContain('simulated post-exchange stat failure');
            expect(fs.readFileSync(target, 'utf8')).toBe('newer');
            expect(fs.fstatSync(newerFd).nlink).toBe(1);
          } else if (mode === 'replace-before-rollback') {
            expect(caught).toContain('Destination fixture changed concurrently');
            expect(fs.readFileSync(target, 'utf8')).toBe('three');
            expect(fs.fstatSync(thirdFd).nlink).toBe(1);
            expect(fs.fstatSync(newerFd).nlink).toBe(0);
          } else if (mode === 'rollback-helper-throws') {
            expect(caught).toContain('Destination fixture changed concurrently');
            expect(fs.readFileSync(target, 'utf8')).toBe('two');
            expect(fs.fstatSync(newerFd).nlink).toBe(1);
          }

          fs.closeSync(oldFd);
          if (newerFd >= 0) fs.closeSync(newerFd);
          if (thirdFd >= 0) fs.closeSync(thirdFd);
          if (secondExStageDir) fs.rmSync(secondExStageDir, { recursive: true, force: true });
        }
      }

      // 2. P1-10-B: Nested `role="img" aria-label="Recommended"` overriding conflicting inner text + `<button><img alt="Plus"> Subscribe</button>`!
      {
        const ytR27Dom = parseHTML(`<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer>
              <button id="nested-role-img-btn"><span role="img" aria-label="Recommended">Subscriptions</span></button>
              <section aria-labelledby="nested-role-img-btn">
                <ytd-channel-renderer>
                  <a href="/channel/UC9850000000000000000001"><span id="text">Promo Via Nested Role Img</span></a>
                </ytd-channel-renderer>
              </section>

              <section aria-label="Subscriptions">
                <ytd-channel-renderer>
                  <a href="/channel/UC9850000000000000000002"><span id="text">Unsub Via Plus Icon Button</span></a>
                  <ytd-subscribe-button-renderer>
                    <button><img alt="Plus"> Subscribe</button>
                  </ytd-subscribe-button-renderer>
                </ytd-channel-renderer>
                <ytd-channel-renderer>
                  <a href="/channel/UC9850000000000000000003"><span id="text">Genuine Subscribed Channel</span></a>
                </ytd-channel-renderer>
              </section>
            </ytd-section-list-renderer>
          </ytd-browse>
        </body></html>`);
        const runYt = new Function(
          'window',
          'document',
          'location',
          `return (${STATIC_YOUTUBE_CHANNELS_DOM_READER_JS.trim().replace(/;$/, '')});`
        );
        const ytRes = (await runYt(ytR27Dom.window, ytR27Dom.document, {
          origin: 'https://www.youtube.com',
          pathname: '/feed/channels',
        })) as {
          entries: Array<{ channelId: string; title: string }>;
          excludedChannelIds: string[];
        };
        expect(ytRes.entries.map((e) => e.title)).toEqual(['Genuine Subscribed Channel']);
        expect(ytRes.excludedChannelIds).toContain('UC9850000000000000000001');
        expect(ytRes.excludedChannelIds).toContain('UC9850000000000000000002');
      }

      // 3. P1-11-B & P2-01: Spotify nested `role="img"` AccName, neutral-wrapped populated banner, headed grid after multi-card banner, cover-image vs visible title links, and O(N) 320-wrapper linear complexity!
      {
        const evalSp = async (htmlBody: string) => {
          const dom = parseHTML(`<!doctype html><html><body>${htmlBody}</body></html>`);
          const fn = staticDomReader(
            'location',
            'document',
            `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
          );
          return (await fn(
            { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
            dom.document
          )) as {
            invalidDocument: boolean;
            entries: Array<{ showId: string; title: string }>;
          };
        };

        // (a) Spotify `<button id="lbl"><span role="img" aria-label="Recommended">Your Shows</span></button>` -> excluded!
        const spRoleImg = await evalSp(`
          <main>
            <section aria-label="Your Shows">
              <div data-testid="showsGrid"><article><a href="/show/showR27CTRL00001">Control</a></article></div>
            </section>
            <button id="lbl"><span role="img" aria-label="Recommended">Your Shows</span></button>
            <section aria-labelledby="lbl">
              <div data-testid="showsGrid"><article><a href="/show/showR27PROMO0002">Role Img Promo</a></article></div>
            </section>
          </main>
        `);
        expect(spRoleImg.entries.map((e) => e.title)).toEqual(['Control']);

        // (b) Multi-link banner inside an additional neutral wrapper `<div>` -> does NOT lose negative context!
        const spNeutralWrappedBanner = await evalSp(`
          <main>
            <section aria-label="Your Shows">
              <div data-testid="showsGrid"><article><a href="/show/showR27CTRL00001">Control</a></article></div>
            </section>
            <div data-testid="showsGrid">
              <div>
                <div title="Recommended">
                  <a href="/show/showR27FEATA0001">Featured A</a>
                  <a href="/show/showR27FEATB0002">Featured B</a>
                </div>
              </div>
              <article><a href="/show/showR27PROMO0003">Promo</a></article>
            </div>
          </main>
        `);
        expect(spNeutralWrappedBanner.entries.map((e) => e.title)).toEqual(['Control']);

        // (c) Multi-card banner followed by independently headed grid -> retains `Saved`!
        const spMultiCardThenHeadedGrid = await evalSp(`
          <main>
            <section aria-label="Your Shows">
              <div data-testid="showsGrid"><article><a href="/show/showR27CTRL00001">Control</a></article></div>
            </section>
            <div title="Recommended">
              <article><a href="/show/showR27CARDF1001">Feat 1</a></article>
              <article><a href="/show/showR27CARDF2002">Feat 2</a></article>
            </div>
            <div data-testid="showsGrid">
              <h2>Your Shows</h2>
              <article><a href="/show/showR27SAVED0004">Saved</a></article>
            </div>
          </main>
        `);
        expect(spMultiCardThenHeadedGrid.entries.map((e) => e.title)).toEqual(['Control', 'Saved']);

        // (d) Separate cover-image link + visible title link AND combined `<img alt="Uncharted">Uncharted` link -> exact visible titles!
        const spCoverAndCombined = await evalSp(`
          <main>
            <div data-testid="showsGrid">
              <article title="Popular Front">
                <a href="/show/showR27POPFR0001"><img alt="Cover"></a>
                <a href="/show/showR27POPFR0001">Popular Front</a>
              </article>
              <article>
                <a href="/show/showR27UNCHR0002"><img alt="Uncharted">Uncharted</a>
              </article>
            </div>
          </main>
        `);
        expect(spCoverAndCombined.entries.map((e) => e.title)).toEqual([
          'Popular Front',
          'Uncharted',
        ]);

        // (e) P2-01: 320 nested neutral wrappers around a single show link with deep inner spans -> strictly linear childNodes reads!
        const openWrappers = '<div>'.repeat(320);
        const closeWrappers = '</div>'.repeat(320);
        const innerSpans = `${'<span>'.repeat(60)}Saved Deep${'</span>'.repeat(60)}`;
        const deepDom = parseHTML(
          `<!doctype html><html><body><main><div data-testid="showsGrid">${openWrappers}<a href="/show/showR27DEEP00001">${innerSpans}</a>${closeWrappers}</div></main></body></html>`
        );
        let childNodesReads = 0;
        let protoCursor: object | null = Object.getPrototypeOf(
          deepDom.document.querySelector('div')!
        );
        let origDesc: PropertyDescriptor | undefined;
        while (protoCursor && !origDesc) {
          origDesc = Object.getOwnPropertyDescriptor(protoCursor, 'childNodes');
          if (!origDesc) {
            protoCursor = Object.getPrototypeOf(protoCursor);
          }
        }
        expect(origDesc?.get).toBeTypeOf('function');
        if (protoCursor && origDesc?.get) {
          const getterFn = origDesc.get;
          Object.defineProperty(protoCursor, 'childNodes', {
            configurable: true,
            get() {
              childNodesReads += 1;
              return getterFn.call(this);
            },
          });
        }
        try {
          const fnDeep = staticDomReader(
            'location',
            'document',
            `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
          );
          const deepRes = (await fnDeep(
            { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
            deepDom.document
          )) as { entries: Array<{ title: string }> };
          expect(deepRes.entries.map((e) => e.title)).toEqual(['Saved Deep']);
          expect(childNodesReads).toBeGreaterThan(0);
          expect(childNodesReads).toBeLessThan(1000);
        } finally {
          if (protoCursor && origDesc) {
            Object.defineProperty(protoCursor, 'childNodes', origDesc);
          }
        }
      }

      // 4. P2-05: Measured 410px rows (including wrapRow), variable [250, 400, 250] & [250, 400, 250, 200..], unmeasured 410px gap detection, and coarse snap detection!
      {
        const runCustomVirtualizer = async (opts: {
          heights: number[];
          measure?: boolean;
          wrapRow?: boolean;
          snap?: number;
        }) => {
          const measure = opts.measure ?? true;
          const wrapRow = opts.wrapRow ?? false;
          const snap = opts.snap ?? 0;
          const viewH = 600;
          const totalH = opts.heights.reduce((a, b) => a + b, 0);
          let curTop = 0;
          const vDom = parseHTML(`<!doctype html><html><body>
            <main>
              <div id="v27-vp" data-overlayscrollbars-viewport="true">
                <div id="v27-grid" data-testid="showsGrid"></div>
              </div>
            </main>
          </body></html>`);
          const render = () => {
            const grid = vDom.document.getElementById('v27-grid')!;
            let y = 0;
            const visibleIdx: number[] = [];
            for (let i = 0; i < opts.heights.length; i++) {
              const hh = opts.heights[i]!;
              if (y >= curTop && y + hh <= curTop + viewH) {
                visibleIdx.push(i);
              }
              y += hh;
            }
            grid.innerHTML = visibleIdx
              .map((idx) => {
                const cardHtml = `<article><a href="/show/showR27VROW${String(idx).padStart(5, '0')}">Row${idx}</a></article>`;
                return wrapRow ? `<div role="row">${cardHtml}</div>` : cardHtml;
              })
              .join('');
            if (measure) {
              const rowNodes = Array.from(
                grid.querySelectorAll(wrapRow ? '[role="row"]' : 'article')
              );
              rowNodes.forEach((el, k) => {
                (el as unknown as { getBoundingClientRect: () => { height: number } }).getBoundingClientRect =
                  () => ({ height: opts.heights[visibleIdx[k]!]! });
              });
            }
          };
          render();
          Object.defineProperties(vDom.document.getElementById('v27-vp')!, {
            clientHeight: { configurable: true, get: () => viewH },
            scrollHeight: { configurable: true, get: () => totalH },
            scrollTop: {
              configurable: true,
              get: () => curTop,
              set: (v: number) => {
                const rawTarget = snap > 0 ? Math.round(v / snap) * snap : v;
                const next = Math.min(Math.max(0, totalH - viewH), Math.max(0, rawTarget));
                if (next !== curTop) {
                  curTop = next;
                  render();
                }
              },
            },
          });
          const fn = new Function(
            'location',
            'document',
            'setTimeout',
            `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
          );
          return (await fn(
            { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
            vDom.document,
            queueMicrotask
          )) as { entries: Array<{ title: string }>; incompleteScroll: boolean };
        };

        const r410 = await runCustomVirtualizer({ heights: Array(8).fill(410) });
        expect(r410.entries).toHaveLength(8);
        expect(r410.incompleteScroll).toBe(false);

        const r410Wrap = await runCustomVirtualizer({
          heights: Array(8).fill(410),
          wrapRow: true,
        });
        expect(r410Wrap.entries).toHaveLength(8);
        expect(r410Wrap.incompleteScroll).toBe(false);

        const r350 = await runCustomVirtualizer({ heights: Array(12).fill(350) });
        expect(r350.entries).toHaveLength(12);
        expect(r350.incompleteScroll).toBe(false);

        const rVar3 = await runCustomVirtualizer({ heights: [250, 400, 250] });
        expect(rVar3.entries.map((e) => e.title)).toEqual(['Row0', 'Row1', 'Row2']);
        expect(rVar3.incompleteScroll).toBe(false);

        const rVar7 = await runCustomVirtualizer({
          heights: [250, 400, 250, 200, 200, 200, 200],
        });
        expect(rVar7.entries).toHaveLength(7);
        expect(rVar7.incompleteScroll).toBe(false);

        const rUnmeasured410 = await runCustomVirtualizer({
          heights: Array(8).fill(410),
          measure: false,
        });
        expect(rUnmeasured410.incompleteScroll).toBe(true);

        const rCoarseSnap = await runCustomVirtualizer({
          heights: Array(6).fill(400),
          snap: 500,
        });
        expect(rCoarseSnap.incompleteScroll).toBe(true);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 45_000);

  it('Round 28 regressions: non-clobber RENAME_EXCHANGE rollback across throw-race / nonzero-race / after-rb-race / persist-lstat / hardlink (P1-01), <span role="img">+</span> Subscribe button icon glyph isolation (P1-10-B), completed wrapped promo grid before headed/labeled saved grid (P1-11-B), and [200,300,410,200] + delayed 550px snapping coverage (P2-05)', async () => {
    const tmpBase =
      process.env.MERIDIAN_TMP_DIR && fs.existsSync(process.env.MERIDIAN_TMP_DIR)
        ? process.env.MERIDIAN_TMP_DIR
        : os.tmpdir();
    const tmpRoot = fs.mkdtempSync(path.join(tmpBase, 'meridian-r28-reg-'));
    try {
      // 1. P1-01: Full 10-scenario non-clobber rollback & hardlink rejection matrix!
      {
        const cpMod = (await import('node:child_process')).default;
        const { writeDisposableVisualGateFixtureFileSync } = await import(
          '../src/shared/visual-gate-policy.js'
        );

        for (const mode of [
          'throw',
          'nonzero',
          'before-rb',
          'fd-fallback',
          'persist-lstat',
          'throw-race',
          'nonzero-race',
          'after-rb-race',
          'after-rb-stat-err',
          'hardlinked',
        ] as const) {
          const root = fs.mkdtempSync(path.join(tmpRoot, 'meridian-visual-gate-ledger-'));
          fs.writeFileSync(
            path.join(root, '.meridian-disposable-visual-gate'),
            'disposable-visual-gate\n',
            { mode: 0o600 }
          );
          const target = path.join(root, 'sample.pdf');
          const opts = {
            targetPath: target,
            disposableRootDir: root,
            durableRoots: [path.join(tmpRoot, `dur-${mode}`)],
            content: 'one',
          };
          writeDisposableVisualGateFixtureFileSync({ ...opts, content: 'old' });

          const origSpawn = cpMod.spawnSync.bind(cpMod);
          const origLstat = fs.lstatSync.bind(fs);
          const origOpen = fs.openSync.bind(fs);
          const origRename = fs.renameSync.bind(fs);
          const fds: Record<string, number> = {};
          let ex = 0;

          const replaceWith = (val: string) => {
            const p = path.join(tmpRoot, `w-${mode}-${val}`);
            fs.writeFileSync(p, val, { mode: 0o600 });
            fds[val] = origOpen(p, 'r');
            origRename(p, target);
          };

          const spSpy = vi.spyOn(cpMod, 'spawnSync').mockImplementation(((
            bin: string,
            args?: readonly string[],
            o?: unknown
          ) => {
            if (
              bin === '/usr/bin/python3' &&
              (mode === 'throw-race' || mode === 'nonzero-race') &&
              !fds.three
            ) {
              replaceWith('three');
              return origSpawn(bin, args as never, o as never);
            }
            if (!Array.isArray(args) || !args.includes('--exchange')) {
              return origSpawn(bin, args as never, o as never);
            }
            ex += 1;
            if (
              ex === 1 &&
              mode !== 'fd-fallback' &&
              mode !== 'persist-lstat' &&
              mode !== 'hardlinked'
            ) {
              replaceWith('two');
            }
            if (ex === 2 && mode.startsWith('nonzero')) {
              return { status: 1 } as never;
            }
            if (ex === 2 && mode.startsWith('throw')) {
              throw new Error('threw');
            }
            if (
              ex === 2 &&
              (mode === 'before-rb' || mode === 'after-rb-race' || mode === 'after-rb-stat-err')
            ) {
              replaceWith('three');
            }
            const res = origSpawn(bin, args as never, o as never);
            if (ex === 1 && (mode === 'fd-fallback' || mode === 'persist-lstat')) {
              replaceWith('three');
            }
            if (ex === 1 && mode === 'hardlinked') {
              fs.linkSync(target, path.join(root, 'hardlink-extra'));
            }
            if (ex === 2 && mode === 'after-rb-race') {
              replaceWith('four');
            }
            return res;
          }) as typeof cpMod.spawnSync);

          const lsSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((
            p: fs.PathLike,
            sOpts?: unknown
          ) => {
            const sp = String(p);
            if (
              ex === 1 &&
              ((mode === 'fd-fallback' && sp.endsWith('/sample.pdf')) ||
                (mode === 'persist-lstat' &&
                  (sp.endsWith('/sample.pdf') || sp.includes('vg-tmp-'))))
            ) {
              throw new Error('stat fail');
            }
            if (ex === 2 && mode === 'after-rb-stat-err' && sp.includes('vg-tmp-')) {
              throw new Error('stat fail');
            }
            return origLstat(p, sOpts as never);
          }) as typeof fs.lstatSync);

          const opSpy = vi.spyOn(fs, 'openSync').mockImplementation(((
            p: fs.PathLike,
            flags: fs.OpenMode,
            m?: fs.Mode
          ) => {
            const sp = String(p);
            if (ex === 2 && mode === 'after-rb-stat-err' && sp.includes('vg-tmp-')) {
              throw new Error('open fail');
            }
            return origOpen(p, flags, m);
          }) as typeof fs.openSync);

          let caught = 'ok';
          try {
            try {
              writeDisposableVisualGateFixtureFileSync(opts);
            } catch (err) {
              caught = err instanceof Error ? err.message : String(err);
            }
          } finally {
            opSpy.mockRestore();
            lsSpy.mockRestore();
            spSpy.mockRestore();
          }

          expect(caught, mode).not.toBe('ok');
          const leftovers = fs
            .readdirSync(root, { recursive: true })
            .map(String)
            .filter((x) => x.includes('vg-tmp-'));
          expect(leftovers, `leftovers for ${mode}`).toEqual([]);

          const finalContent = fs.readFileSync(target, 'utf8');
          expect(fs.lstatSync(target).nlink, `nlink for ${mode}`).toBe(1);

          if (mode === 'hardlinked') {
            expect(finalContent).toBe('old');
          } else if (mode === 'throw' || mode === 'nonzero') {
            expect(finalContent).toBe('two');
            expect(fs.fstatSync(fds.two!).nlink).toBe(1);
          } else if (mode === 'after-rb-race') {
            expect(finalContent).toBe('four');
            expect(fs.fstatSync(fds.four!).nlink).toBe(1);
          } else {
            expect(finalContent, `final for ${mode}`).toBe('three');
            expect(fs.fstatSync(fds.three!).nlink).toBe(1);
          }

          for (const fd of Object.values(fds)) {
            fs.closeSync(fd);
          }
        }
      }

      // 2. P1-10-B: Visible icon glyph `<span role="img" aria-label="Plus">+</span> Subscribe` inside `<button>`!
      {
        const ytR28Dom = parseHTML(`<!doctype html><html><head><script>"LOGGED_IN":true</script></head><body>
          <ytd-browse page-subtype="channels">
            <ytd-section-list-renderer>
              <section aria-label="Subscriptions">
                <ytd-channel-renderer>
                  <a href="/channel/UC9860000000000000000001"><span id="text">Unsub Via Visible Role Img Glyph</span></a>
                  <ytd-subscribe-button-renderer>
                    <button><span role="img" aria-label="Plus">+</span> Subscribe</button>
                  </ytd-subscribe-button-renderer>
                </ytd-channel-renderer>
                <ytd-channel-renderer>
                  <a href="/channel/UC9860000000000000000002"><span id="text">Control Subscribed</span></a>
                  <ytd-subscribe-button-renderer>
                    <button><span role="img" aria-label="Check">✓</span> Subscribed</button>
                  </ytd-subscribe-button-renderer>
                </ytd-channel-renderer>
              </section>
            </ytd-section-list-renderer>
          </ytd-browse>
        </body></html>`);
        const runYt = new Function(
          'window',
          'document',
          'location',
          `return (${STATIC_YOUTUBE_CHANNELS_DOM_READER_JS.trim().replace(/;$/, '')});`
        );
        const ytRes = (await runYt(ytR28Dom.window, ytR28Dom.document, {
          origin: 'https://www.youtube.com',
          pathname: '/feed/channels',
        })) as {
          entries: Array<{ title: string }>;
          excludedChannelIds: string[];
        };
        expect(ytRes.entries.map((e) => e.title)).toEqual(['Control Subscribed']);
        expect(ytRes.excludedChannelIds).toContain('UC9860000000000000000001');
      }

      // 3. P1-11-B: Completed promotional grid inside neutral `<div>` followed by independently headed or `aria-label="Your Shows"` saved grids!
      {
        const evalSp = async (htmlBody: string) => {
          const dom = parseHTML(`<!doctype html><html><body>${htmlBody}</body></html>`);
          const fn = staticDomReader(
            'location',
            'document',
            `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
          );
          return (await fn(
            { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
            dom.document
          )) as { entries: Array<{ title: string }> };
        };

        const spAfterWrappedPromoGrid1 = await evalSp(`
          <main>
            <section aria-label="Your Shows">
              <div data-testid="showsGrid"><article><a href="/show/showR28CTRL00001">Control</a></article></div>
            </section>
            <div>
              <h2>Recommended</h2>
              <div data-testid="showsGrid">
                <article><a href="/show/showR28FEATA0001">Featured A</a></article>
                <article><a href="/show/showR28FEATB0002">Featured B</a></article>
              </div>
            </div>
            <div data-testid="showsGrid" aria-label="Your Shows">
              <article><a href="/show/showR28SAVED0003">Saved Labeled</a></article>
            </div>
          </main>
        `);
        expect(spAfterWrappedPromoGrid1.entries.map((e) => e.title)).toEqual([
          'Control',
          'Saved Labeled',
        ]);

        const spAfterWrappedPromoGrid2 = await evalSp(`
          <main>
            <section aria-label="Your Shows">
              <div data-testid="showsGrid"><article><a href="/show/showR28CTRL00001">Control</a></article></div>
            </section>
            <div>
              <h2>Recommended</h2>
              <div data-testid="showsGrid">
                <article><a href="/show/showR28FEATA0001">Featured A</a></article>
              </div>
            </div>
            <div data-testid="showsGrid">
              <h2>Your Shows</h2>
              <article><a href="/show/showR28SAVED0004">Saved Headed</a></article>
            </div>
          </main>
        `);
        expect(spAfterWrappedPromoGrid2.entries.map((e) => e.title)).toEqual([
          'Control',
          'Saved Headed',
        ]);
      }

      // 4. P2-05: `[200, 300, 410, 200]` harvests all 4/4 rows cleanly AND delayed 550px scroll snapping on `8 x 300px` rows reports `incompleteScroll = true`!
      {
        const runVirtualR28 = async (heights: number[], delayedSnap = 0) => {
          const vh = 600;
          const total = heights.reduce((a, b) => a + b, 0);
          let top = 0;
          const vDom = parseHTML(`<!doctype html><html><body>
            <main>
              <div id="v28-vp" data-overlayscrollbars-viewport="true">
                <div id="v28-grid" data-testid="showsGrid"></div>
              </div>
            </main>
          </body></html>`);
          const render = () => {
            const g = vDom.document.getElementById('v28-grid')!;
            let y = 0;
            const vis: number[] = [];
            for (let i = 0; i < heights.length; i++) {
              if (y >= top && y + heights[i]! <= top + vh) vis.push(i);
              y += heights[i]!;
            }
            g.innerHTML = vis
              .map(
                (i) =>
                  `<article><a href="/show/showR28VROW${String(i).padStart(5, '0')}">Row${i}</a></article>`
              )
              .join('');
            Array.from(g.querySelectorAll('article')).forEach((el, k) => {
              (
                el as unknown as { getBoundingClientRect: () => { height: number } }
              ).getBoundingClientRect = () => ({ height: heights[vis[k]!]! });
            });
          };
          render();
          Object.defineProperties(vDom.document.getElementById('v28-vp')!, {
            clientHeight: { configurable: true, get: () => vh },
            scrollHeight: { configurable: true, get: () => total },
            scrollTop: {
              configurable: true,
              get: () => top,
              set: (v: number) => {
                const immediate = Math.min(Math.max(0, total - vh), Math.max(0, v));
                if (immediate !== top) {
                  top = immediate;
                  render();
                  if (delayedSnap > 0) {
                    setTimeout(() => {
                      const snapped = Math.min(
                        Math.max(0, total - vh),
                        Math.max(0, Math.round(v / delayedSnap) * delayedSnap)
                      );
                      if (snapped !== top) {
                        top = snapped;
                        render();
                      }
                    }, 10);
                  }
                }
              },
            },
          });
          const fn = new Function(
            'location',
            'document',
            `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
          );
          return (await fn(
            { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
            vDom.document
          )) as { entries: Array<{ title: string }>; incompleteScroll: boolean };
        };

        const r200_300_410_200 = await runVirtualR28([200, 300, 410, 200], 0);
        expect(r200_300_410_200.entries.map((e) => e.title)).toEqual([
          'Row0',
          'Row1',
          'Row2',
          'Row3',
        ]);
        expect(r200_300_410_200.incompleteScroll).toBe(false);

        const rDelayedSnap = await runVirtualR28(Array(8).fill(300), 550);
        expect(rDelayedSnap.incompleteScroll).toBe(true);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 45_000);

  it('Round 29 regressions: rollback state preservation across unavailable/ambiguous/six/budget-exhaustion + fail-closed hardlink rejection without fd stat (P1-01), consumed Spotify banner scope across all 11 structures (P1-11-B), and multi-column physical-row coverage + unseen trailing gap detection (P2-05)', async () => {
    const tmpBase =
      process.env.MERIDIAN_TMP_DIR && fs.existsSync(process.env.MERIDIAN_TMP_DIR)
        ? process.env.MERIDIAN_TMP_DIR
        : os.tmpdir();
    const tmpRoot = fs.mkdtempSync(path.join(tmpBase, 'meridian-r29-'));
    try {
      // 1. P1-01: unavailable, hard-no-fd, ambiguous, ambiguous-new, six, and 20-writer budget-exhaustion!
      {
        const cp = (await import('node:child_process')).default;
        const { writeDisposableVisualGateFixtureFileSync } = await import(
          '../src/shared/visual-gate-policy.js'
        );
        const origFs = {
          lstatSync: fs.lstatSync.bind(fs),
          statSync: fs.statSync.bind(fs),
          fstatSync: fs.fstatSync.bind(fs),
          openSync: fs.openSync.bind(fs),
          writeFileSync: fs.writeFileSync.bind(fs),
          renameSync: fs.renameSync.bind(fs),
          linkSync: fs.linkSync.bind(fs),
        };
        const origSpawnSync = cp.spawnSync.bind(cp);

        const runR29AirlockCase = (
          mode:
            | 'unavailable'
            | 'hard-no-fd'
            | 'ambiguous'
            | 'ambiguous-new'
            | 'six'
            | 'twenty-exhaust'
        ) => {
          const dispDir = fs.mkdtempSync(path.join(tmpRoot, 'meridian-visual-gate-ledger-'));
          const target = path.join(dispDir, 'sample.pdf');
          fs.writeFileSync(
            path.join(dispDir, '.meridian-disposable-visual-gate'),
            'disposable-visual-gate\n',
            { mode: 0o600 }
          );
          const durableDir = path.join(tmpRoot, 'durable-r29');
          writeDisposableVisualGateFixtureFileSync({
            targetPath: target,
            content: 'old',
            disposableRootDir: dispDir,
            durableRoots: [durableDir],
          });

          let mvExCount = 0;
          let pyCount = 0;
          const writerFds: Record<string, number> = {};
          const swapWriter = (label: string) => {
            const p = path.join(tmpRoot, `w-${mode}-${label}-${Math.random().toString(16).slice(2)}`);
            origFs.writeFileSync(p, label, { mode: 0o600 });
            writerFds[label] = origFs.openSync(p, 'r');
            origFs.renameSync(p, target);
          };

          const spawnSpy = vi.spyOn(cp, 'spawnSync').mockImplementation(((
            bin: string,
            args?: readonly string[],
            opts?: unknown
          ) => {
            const argList = Array.from(args ?? []).map(String);
            if (bin === '/usr/bin/python3') {
              pyCount += 1;
              if (mode === 'unavailable') {
                return {
                  pid: 0,
                  output: [],
                  stdout: '',
                  stderr: 'unavailable',
                  status: null,
                  signal: null,
                  error: new Error('unavailable'),
                } as unknown as ReturnType<typeof cp.spawnSync>;
              }
            }
            if (!argList.includes('--exchange')) {
              return origSpawnSync(bin, args as never, opts as never);
            }
            mvExCount += 1;
            if (mvExCount === 1 && mode !== 'hard-no-fd') {
              swapWriter('two');
            }
            if (mode === 'unavailable' && mvExCount === 3) {
              return {
                pid: 0,
                output: [],
                stdout: '',
                stderr: 'mv failed',
                status: 1,
                signal: null,
              } as unknown as ReturnType<typeof cp.spawnSync>;
            }
            if (
              mvExCount === 2 &&
              (mode === 'ambiguous-new' || mode === 'unavailable')
            ) {
              swapWriter('three');
            }
            if (mode === 'six' && mvExCount > 1 && mvExCount <= 7) {
              swapWriter(`v${mvExCount}`);
            }
            if (mode === 'twenty-exhaust' && mvExCount > 1 && mvExCount <= 21) {
              swapWriter(`v${mvExCount}`);
            }
            const realRes = origSpawnSync(bin, args as never, opts as never);
            if (mvExCount === 1 && mode === 'hard-no-fd') {
              origFs.linkSync(target, path.join(dispDir, 'extra-hardlink'));
            }
            if (
              mvExCount === 2 &&
              (mode === 'ambiguous' || mode === 'ambiguous-new')
            ) {
              return {
                ...realRes,
                status: null,
                signal: 'SIGTERM',
              } as unknown as ReturnType<typeof cp.spawnSync>;
            }
            return realRes;
          }) as typeof cp.spawnSync);

          const fstatSpy = vi.spyOn(fs, 'fstatSync').mockImplementation(((
            fd: number,
            ...rest: unknown[]
          ) => {
            if (
              mvExCount === 1 &&
              mode === 'hard-no-fd' &&
              origFs.fstatSync(fd).ino === origFs.lstatSync(target).ino
            ) {
              throw new Error('fd stat failed');
            }
            return (origFs.fstatSync as (...a: unknown[]) => unknown)(fd, ...rest) as fs.Stats;
          }) as typeof fs.fstatSync);

          const statSpy = vi.spyOn(fs, 'statSync').mockImplementation(((
            p: fs.PathLike,
            ...rest: unknown[]
          ) => {
            if (
              mvExCount === 1 &&
              mode === 'hard-no-fd' &&
              String(p).startsWith('/proc/self/fd/') &&
              origFs.statSync(p).ino === origFs.lstatSync(target).ino
            ) {
              throw new Error('proc stat failed');
            }
            return (origFs.statSync as (...a: unknown[]) => unknown)(p, ...rest) as fs.Stats;
          }) as typeof fs.statSync);

          let threw = false;
          try {
            writeDisposableVisualGateFixtureFileSync({
              targetPath: target,
              content: 'one',
              disposableRootDir: dispDir,
              durableRoots: [durableDir],
            });
          } catch {
            threw = true;
          } finally {
            spawnSpy.mockRestore();
            fstatSpy.mockRestore();
            statSpy.mockRestore();
          }

          const finalText = fs.readFileSync(target, 'utf8');
          const finalNlink = fs.lstatSync(target).nlink;
          const links: Record<string, number> = {};
          for (const [k, fd] of Object.entries(writerFds)) {
            links[k] = fs.fstatSync(fd).nlink;
            fs.closeSync(fd);
          }
          const leftovers = (fs.readdirSync(dispDir, { recursive: true }) as string[])
            .filter((rel) => rel.includes('.vg-tmp-'))
            .map((rel) => fs.readFileSync(path.join(dispDir, rel), 'utf8'));
          return { threw, finalText, finalNlink, links, leftovers, pyCount };
        };

        const rHardNoFd = runR29AirlockCase('hard-no-fd');
        expect(rHardNoFd.threw).toBe(true);
        expect(rHardNoFd.finalText).toBe('old');
        expect(rHardNoFd.finalNlink).toBe(1);
        expect(rHardNoFd.leftovers).toEqual([]);

        const rAmbiguous = runR29AirlockCase('ambiguous');
        expect(rAmbiguous.threw).toBe(true);
        expect(rAmbiguous.pyCount).toBe(0);
        expect(rAmbiguous.finalText).toBe('two');
        expect(rAmbiguous.finalNlink).toBe(1);
        expect(rAmbiguous.links.two).toBe(1);
        expect(rAmbiguous.leftovers).toEqual([]);

        const rAmbiguousNew = runR29AirlockCase('ambiguous-new');
        expect(rAmbiguousNew.threw).toBe(true);
        expect(rAmbiguousNew.pyCount).toBe(0);
        expect(rAmbiguousNew.finalText).toBe('three');
        expect(rAmbiguousNew.finalNlink).toBe(1);
        expect(rAmbiguousNew.links.three).toBe(1);
        expect(rAmbiguousNew.leftovers).toEqual([]);

        const rSix = runR29AirlockCase('six');
        expect(rSix.threw).toBe(true);
        expect(rSix.finalText).toBe('v7');
        expect(rSix.finalNlink).toBe(1);
        expect(rSix.links.v7).toBe(1);
        expect(rSix.leftovers).toEqual([]);

        const rUnavailable = runR29AirlockCase('unavailable');
        expect(rUnavailable.threw).toBe(true);
        // Newer writer `three` displaced into staging when both `mv` and `python3` subsequently fail MUST NOT be unlinked!
        expect(rUnavailable.links.three).toBe(1);
        expect(rUnavailable.leftovers).toEqual(['three']);

        const rExhaust = runR29AirlockCase('twenty-exhaust');
        expect(rExhaust.threw).toBe(true);
        // Latest displaced writer at recovery-budget exhaustion MUST retain `nlink === 1`!
        const latestExhaustKey = Object.keys(rExhaust.links).pop()!;
        expect(rExhaust.links[latestExhaustKey]).toBe(1);

        // Primary-exchange signal interruption (`initial-signal`) & newly-created destination cleanup ownership
        // (`new-fd-error` with destination unlink hook, `new-double`, `new-clean-signal`, `new-ln-signal`, `new-supersede`)!
        const runDirectOrInitialCase = (
          dMode:
            | 'initial-signal'
            | 'new-fd-error'
            | 'new-double'
            | 'new-clean-signal'
            | 'new-ln-signal'
            | 'new-supersede'
        ) => {
          const dispDir = fs.mkdtempSync(path.join(tmpRoot, 'meridian-visual-gate-ledger-'));
          const target = path.join(dispDir, 'sample.pdf');
          fs.writeFileSync(
            path.join(dispDir, '.meridian-disposable-visual-gate'),
            'disposable-visual-gate\n',
            { mode: 0o600 }
          );
          const durableDir = path.join(tmpRoot, `durable-d-${dMode}`);
          if (dMode === 'initial-signal') {
            writeDisposableVisualGateFixtureFileSync({
              targetPath: target,
              content: 'old',
              disposableRootDir: dispDir,
              durableRoots: [durableDir],
            });
          }

          let moveStep = 0;
          let failedFd: number | null = null;
          const fds: Record<string, number> = {};
          const putWriter = (label: string) => {
            const p = path.join(tmpRoot, `dw-${dMode}-${label}-${Math.random().toString(16).slice(2)}`);
            origFs.writeFileSync(p, label, { mode: 0o600 });
            fds[label] = origFs.openSync(p, 'r');
            origFs.renameSync(p, target);
          };

          const spSpy = vi.spyOn(cp, 'spawnSync').mockImplementation(((
            exe: string,
            args?: readonly string[],
            opt?: unknown
          ) => {
            const argList = Array.from(args ?? []).map(String);
            const isExOrNoClobber =
              argList.includes('--exchange') ||
              (exe.endsWith('/mv') && argList.includes('-n'));
            const isDirectLn =
              exe.endsWith('/ln') && argList[argList.length - 1]?.endsWith('/sample.pdf');
            if (isExOrNoClobber) {
              moveStep += 1;
              if (dMode === 'new-double' && moveStep <= 2) {
                putWriter(`writer${moveStep}`);
              }
              if (dMode === 'initial-signal' && moveStep === 1) {
                putWriter('writer');
              }
            }
            const res = origSpawnSync(exe, args as never, opt as never);
            if (isDirectLn) {
              if (dMode === 'new-clean-signal' || dMode === 'new-double' || dMode === 'new-supersede') {
                origFs.linkSync(target, path.join(dispDir, 'extra'));
              }
              if (dMode === 'new-supersede') {
                putWriter('newer');
              }
              if (dMode === 'new-fd-error') {
                const stdio = (opt as { stdio?: unknown[] } | undefined)?.stdio;
                failedFd = typeof stdio?.[3] === 'number' ? (stdio[3] as number) : null;
              }
              if (dMode === 'new-ln-signal') {
                return { ...res, status: null, signal: 'SIGTERM' } as unknown as ReturnType<
                  typeof cp.spawnSync
                >;
              }
            }
            if (
              isExOrNoClobber &&
              moveStep === 1 &&
              (dMode === 'initial-signal' || dMode === 'new-clean-signal')
            ) {
              return { ...res, status: null, signal: 'SIGTERM' } as unknown as ReturnType<
                typeof cp.spawnSync
              >;
            }
            return res;
          }) as typeof cp.spawnSync);

          const origUnlink = fs.unlinkSync.bind(fs);
          const unlSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation(((
            p: fs.PathLike
          ) => {
            if (dMode === 'new-fd-error' && String(p).endsWith('/sample.pdf')) {
              putWriter('newer');
            }
            return origUnlink(p);
          }) as typeof fs.unlinkSync);

          const fstSpy = vi.spyOn(fs, 'fstatSync').mockImplementation(((
            fd: number,
            ...rest: unknown[]
          ) => {
            if (failedFd !== null && fd === failedFd) {
              throw new Error('fd error');
            }
            return (origFs.fstatSync as (...a: unknown[]) => unknown)(fd, ...rest) as fs.Stats;
          }) as typeof fs.fstatSync);

          const stSpy = vi.spyOn(fs, 'statSync').mockImplementation(((
            p: fs.PathLike,
            ...rest: unknown[]
          ) => {
            if (failedFd !== null && String(p) === `/proc/self/fd/${failedFd}`) {
              throw new Error('stat error');
            }
            return (origFs.statSync as (...a: unknown[]) => unknown)(p, ...rest) as fs.Stats;
          }) as typeof fs.statSync);

          let threw = false;
          try {
            writeDisposableVisualGateFixtureFileSync({
              targetPath: target,
              content: 'ours',
              disposableRootDir: dispDir,
              durableRoots: [durableDir],
            });
          } catch {
            threw = true;
          } finally {
            spSpy.mockRestore();
            unlSpy.mockRestore();
            fstSpy.mockRestore();
            stSpy.mockRestore();
          }

          const targetExists = fs.existsSync(target);
          const targetBody = targetExists ? fs.readFileSync(target, 'utf8') : null;
          const nlinks: Record<string, number> = {};
          for (const [k, fd] of Object.entries(fds)) {
            nlinks[k] = fs.fstatSync(fd).nlink;
            fs.closeSync(fd);
          }
          return { threw, targetExists, targetBody, nlinks };
        };

        const rInitSig = runDirectOrInitialCase('initial-signal');
        expect(rInitSig.threw).toBe(true);
        expect(rInitSig.targetBody).toBe('writer');
        expect(rInitSig.nlinks.writer).toBe(1);

        const rNewFdErr = runDirectOrInitialCase('new-fd-error');
        expect(rNewFdErr.threw).toBe(true);
        expect(rNewFdErr.targetExists).toBe(false);
        // Proves fs.unlinkSync was NEVER called on destination `/sample.pdf`!
        expect(Object.keys(rNewFdErr.nlinks)).toEqual([]);

        const rNewDouble = runDirectOrInitialCase('new-double');
        expect(rNewDouble.threw).toBe(true);
        expect(rNewDouble.targetBody).toBe('writer2');
        // Independent concurrent `writer1` displaced into quarantine when superseded by `writer2` MUST be preserved (`nlink === 1`), never deleted (`P1-01`)!
        expect(rNewDouble.nlinks.writer1).toBe(1);
        expect(rNewDouble.nlinks.writer2).toBe(1);

        const rNewCleanSig = runDirectOrInitialCase('new-clean-signal');
        expect(rNewCleanSig.threw).toBe(true);
        expect(rNewCleanSig.targetExists).toBe(false);

        const rNewLnSig = runDirectOrInitialCase('new-ln-signal');
        expect(rNewLnSig.threw).toBe(true);
        expect(rNewLnSig.targetExists).toBe(false);

        const rNewSupersede = runDirectOrInitialCase('new-supersede');
        expect(rNewSupersede.threw).toBe(true);
        expect(rNewSupersede.targetBody).toBe('newer');
        expect(rNewSupersede.nlinks.newer).toBe(1);

        // Post-link `lstat` EIO, thrown `ln` after link creation, 244-byte long filename cleanup,
        // and sealed `0o000` quarantine slot + interrupted `/usr/bin/unlink` reconciliation!
        for (const extraDirectMode of [
          'post-lstat-eio',
          'throw-after-ln',
          'long-244-signal',
          'slot-seal-and-after-signal',
        ] as const) {
          const dispDir = fs.mkdtempSync(path.join(tmpRoot, 'meridian-visual-gate-ledger-'));
          const fName =
            extraDirectMode === 'long-244-signal' ? `${'x'.repeat(240)}.pdf` : 'sample.pdf';
          const target = path.join(dispDir, fName);
          const sentinel = '.meridian-disposable-visual-gate';
          fs.writeFileSync(path.join(dispDir, sentinel), 'disposable-visual-gate\n', {
            mode: 0o600,
          });
          let afterLn = false;
          let threwOnce = false;
          let sealBlockedTraversal = false;
          let externalFd = -1;

          const sp2 = vi.spyOn(cp, 'spawnSync').mockImplementation(((
            exe: string,
            args?: readonly string[],
            opt?: unknown
          ) => {
            if (exe.endsWith('/unlink') && extraDirectMode === 'slot-seal-and-after-signal') {
              const airDir = fs.readdirSync(dispDir).find((n) => n.includes('.vg-newclean-'));
              if (airDir) {
                try {
                  fs.readdirSync(path.join(dispDir, airDir, 'q'));
                } catch (e) {
                  if ((e as NodeJS.ErrnoException)?.code === 'EACCES') {
                    sealBlockedTraversal = true;
                  }
                }
              }
              const uRes = origSpawnSync(exe, args as never, opt as never);
              if (airDir && uRes.status === 0) {
                const airPath = path.join(dispDir, airDir);
                fs.chmodSync(airPath, 0o700);
                const extTmp = path.join(tmpRoot, `ext-slot-${Math.random().toString(16).slice(2)}`);
                origFs.writeFileSync(extTmp, 'external-slot', { mode: 0o600 });
                externalFd = origFs.openSync(extTmp, 'r');
                origFs.renameSync(extTmp, path.join(airPath, 'q', '.quarantine-slot'));
                return { ...uRes, status: null, signal: 'SIGTERM' } as unknown as ReturnType<
                  typeof cp.spawnSync
                >;
              }
              return uRes;
            }
            const res = origSpawnSync(exe, args as never, opt as never);
            if (exe.endsWith('/ln') && res.status === 0) {
              afterLn = true;
              if (extraDirectMode === 'throw-after-ln') {
                throw new Error('spawn threw after ln');
              }
              if (
                extraDirectMode === 'long-244-signal' ||
                extraDirectMode === 'slot-seal-and-after-signal'
              ) {
                return { ...res, status: null, signal: 'SIGTERM' } as unknown as ReturnType<
                  typeof cp.spawnSync
                >;
              }
            }
            return res;
          }) as typeof cp.spawnSync);

          const ls2 = vi.spyOn(fs, 'lstatSync').mockImplementation(((
            p: fs.PathLike,
            ...rest: unknown[]
          ) => {
            if (
              afterLn &&
              extraDirectMode === 'post-lstat-eio' &&
              !threwOnce &&
              String(p).endsWith(`/${fName}`)
            ) {
              threwOnce = true;
              throw Object.assign(new Error('lstat EIO'), { code: 'EIO' });
            }
            return (origFs.lstatSync as (...a: unknown[]) => unknown)(p, ...rest) as fs.Stats;
          }) as typeof fs.lstatSync);

          let caught = false;
          try {
            writeDisposableVisualGateFixtureFileSync({
              targetPath: target,
              content: 'ours',
              disposableRootDir: dispDir,
              durableRoots: [path.join(tmpRoot, 'dur-extra')],
            });
          } catch {
            caught = true;
          } finally {
            sp2.mockRestore();
            ls2.mockRestore();
          }

          expect(caught, extraDirectMode).toBe(true);
          expect(fs.existsSync(target), extraDirectMode).toBe(false);
          if (extraDirectMode === 'slot-seal-and-after-signal') {
            expect(sealBlockedTraversal).toBe(true);
            expect(externalFd).toBeGreaterThanOrEqual(0);
            expect(fs.fstatSync(externalFd).nlink).toBe(1);
            fs.closeSync(externalFd);
          } else {
            const leftovers = fs.readdirSync(dispDir).filter((k) => k !== sentinel);
            expect(leftovers, extraDirectMode).toEqual([]);
          }
        }

        // Round 33 P1-01 regressions:
        // (a) `held-q` & `held-before` (`0o000` inner birth mode prevents opening `/q` while outer directory is unlocked,
        //     and still reconciles rejected direct publications cleanly with zero leftovers),
        // (b) `held-live-qfd` & `held-live-before` (when a previously acquired directory descriptor `qfd` IS open on `/q`,
        //     `hasExclusiveDirectoryDescriptorSync` & collision-free slot naming remove the rejected publication from `target`
        //     while preserving `externalLinks === 1`),
        // (c) `existing-ln-signal`, `existing-ln-throw`, `existing-mv-throw`, and `existing-mv-signal` (existing-destination
        //     interrupted/thrown staged-link creation & thrown primary exchange rollback leave `previous` intact and `leftovers === 0`)!
        for (const r33FsMode of [
          'held-q',
          'held-before',
          'held-live-qfd',
          'held-live-before',
          'existing-ln-signal',
          'existing-ln-throw',
          'existing-mv-throw',
          'existing-mv-signal',
        ] as const) {
          const dispDir = fs.mkdtempSync(path.join(tmpRoot, 'meridian-visual-gate-ledger-'));
          const sentinel = '.meridian-disposable-visual-gate';
          origFs.writeFileSync(path.join(dispDir, sentinel), 'disposable-visual-gate\n', {
            mode: 0o600,
          });
          const target = path.join(dispDir, 'sample.pdf');
          const isExisting = r33FsMode.startsWith('existing-');
          if (isExisting) {
            origFs.writeFileSync(target, 'previous', { mode: 0o600 });
          }
          let qfd = -1;
          let extFd = -1;
          let hit = false;
          let unlinkInjected = false;
          let mkdirOpenBlocked = false;
          const origMkdirR33 = fs.mkdirSync.bind(fs);
          const injectInto = (destPath: string) => {
            const w = path.join(tmpRoot, `r33-rep-${Math.random().toString(16).slice(2)}`);
            origFs.writeFileSync(w, 'concurrent', { mode: 0o600 });
            extFd = origFs.openSync(w, 'r');
            origFs.renameSync(w, destPath);
            hit = true;
          };

          const mkSpy = vi.spyOn(fs, 'mkdirSync').mockImplementation(((
            p: fs.PathLike,
            ...a: unknown[]
          ) => {
            const r = (origMkdirR33 as (...x: unknown[]) => unknown)(p, ...a);
            if (
              (r33FsMode === 'held-q' || r33FsMode === 'held-before') &&
              String(p).endsWith('/q')
            ) {
              const cleanDirName = fs
                .readdirSync(dispDir)
                .find((s: string) => s.includes('.vg-newclean-'));
              if (cleanDirName) {
                const qPath = path.join(dispDir, cleanDirName, 'q');
                try {
                  qfd = origFs.openSync(
                    qPath,
                    fs.constants.O_DIRECTORY | fs.constants.O_RDONLY
                  );
                  if (r33FsMode === 'held-before') {
                    injectInto(path.join(qPath, '.quarantine-slot'));
                  }
                } catch (e) {
                  if ((e as NodeJS.ErrnoException)?.code === 'EACCES') {
                    mkdirOpenBlocked = true;
                  } else {
                    throw e;
                  }
                }
              }
            }
            return r as string | undefined;
          }) as typeof fs.mkdirSync);

          const openLiveSpy = vi.spyOn(fs, 'openSync').mockImplementation(((
            p: fs.PathLike,
            flags: fs.OpenMode,
            mode?: fs.Mode
          ) => {
            const fd = origFs.openSync(p, flags, mode);
            if (
              (r33FsMode === 'held-live-qfd' || r33FsMode === 'held-live-before') &&
              qfd < 0 &&
              typeof flags === 'number' &&
              (flags & fs.constants.O_DIRECTORY) !== 0 &&
              (flags & (0o10000000 | 0o20000000 | fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0 &&
              String(p).startsWith('/proc/self/fd/') &&
              !/\/proc\/self\/fd\/\d+\//.test(String(p))
            ) {
              qfd = origFs.openSync(
                `/proc/self/fd/${fd}`,
                fs.constants.O_DIRECTORY | fs.constants.O_RDONLY
              );
              if (r33FsMode === 'held-live-before') {
                injectInto(`/proc/self/fd/${qfd}/.quarantine-slot`);
              }
            }
            return fd;
          }) as typeof fs.openSync);

          const sp3 = vi.spyOn(cp, 'spawnSync').mockImplementation(((
            exe: string,
            args?: readonly string[],
            opt?: unknown
          ) => {
            if (
              exe.endsWith('/unlink') &&
              r33FsMode === 'held-live-qfd' &&
              qfd >= 0 &&
              !unlinkInjected
            ) {
              const leaf = args?.[0] ? path.basename(args[0]) : '.quarantine-slot';
              injectInto(`/proc/self/fd/${qfd}/${leaf}`);
              unlinkInjected = true;
            }
            const r = origSpawnSync(exe, args as never, opt as never);
            if (exe.endsWith('/ln') && r.status === 0) {
              if (r33FsMode === 'existing-ln-throw') {
                hit = true;
                throw new Error('after ln');
              }
              if (r33FsMode === 'existing-ln-signal' || !isExisting) {
                hit = true;
                return { ...r, status: null, signal: 'SIGTERM' } as unknown as ReturnType<
                  typeof cp.spawnSync
                >;
              }
            }
            if (
              exe.endsWith('/mv') &&
              Array.isArray(args) &&
              args.includes('--exchange') &&
              r.status === 0 &&
              !hit
            ) {
              if (r33FsMode === 'existing-mv-throw') {
                hit = true;
                throw new Error('after exchange');
              }
              if (r33FsMode === 'existing-mv-signal') {
                hit = true;
                return { ...r, status: null, signal: 'SIGTERM' } as unknown as ReturnType<
                  typeof cp.spawnSync
                >;
              }
            }
            return r;
          }) as typeof cp.spawnSync);

          let caughtR33 = false;
          try {
            writeDisposableVisualGateFixtureFileSync({
              targetPath: target,
              content: 'ours',
              disposableRootDir: dispDir,
              durableRoots: [path.join(tmpRoot, 'dur-r33')],
            });
          } catch {
            caughtR33 = true;
          } finally {
            sp3.mockRestore();
            openLiveSpy.mockRestore();
            mkSpy.mockRestore();
          }

          expect(caughtR33, r33FsMode).toBe(true);
          if (isExisting) {
            expect(hit, r33FsMode).toBe(true);
            expect(fs.readFileSync(target, 'utf8'), r33FsMode).toBe('previous');
            const rest = fs
              .readdirSync(dispDir, { recursive: true })
              .map(String)
              .filter((e: string) => e !== sentinel && e !== 'sample.pdf');
            expect(rest, r33FsMode).toEqual([]);
          } else if (r33FsMode === 'held-q' || r33FsMode === 'held-before') {
            expect(mkdirOpenBlocked, r33FsMode).toBe(true);
            expect(fs.existsSync(target), r33FsMode).toBe(false);
            const rest = fs
              .readdirSync(dispDir, { recursive: true })
              .map(String)
              .filter((e: string) => e !== sentinel);
            expect(rest, r33FsMode).toEqual([]);
          } else {
            expect(qfd, r33FsMode).toBeGreaterThanOrEqual(0);
            expect(fs.existsSync(target), r33FsMode).toBe(false);
            if (r33FsMode === 'held-live-qfd') {
              // `/usr/bin/unlink` runs inside the isolated `vsub` sub-vault, so injecting via `qfd` onto `/q`
              // right at `/usr/bin/unlink` time (`unlinkInjected === true`) preserves `extFd` with `nlink === 1`!
              expect(unlinkInjected, r33FsMode).toBe(true);
            }
            expect(extFd, r33FsMode).toBeGreaterThanOrEqual(0);
            expect(origFs.fstatSync(extFd).nlink, r33FsMode).toBe(1);
          }
          if (qfd >= 0) fs.closeSync(qfd);
          if (extFd >= 0) fs.closeSync(extFd);
        }

        // Round 34 P1-01 regressions:
        // (a) Cross-process `O_PATH` directory descriptor held on `/q` or `/stage` across `new`, `existing`, and `remove`
        //     (via a real `/usr/bin/python3` child process opening `os.O_DIRECTORY | os.O_PATH` at directory creation time
        //      and replacing the slot right before `/usr/bin/unlink`): concurrent writer's `st_nlink` MUST remain `1`!
        // (b) Pre-existing mode-`0o000` directory (`EEXIST` on `/q` or `/stage`): MUST NOT adopt or remove the foreign directory!
        // (c) Late quarantine-slot collisions right before `mv -n -T` on `new` and `remove`: `new` retries with a fresh slot
        //     (`target` absent, concurrent `nlink === 1`), and `remove` uses no-clobber movement (`target` absent, concurrent `nlink === 1`)!
        {
          const pyChildCode = [
            'import os,sys,time',
            'p,inner=sys.argv[1:]',
            'def wait_for(fn):',
            '  for _ in range(4000):',
            '    if os.path.exists(p+fn): return',
            '    time.sleep(0.001)',
            '  raise TimeoutError(fn)',
            'def send_atomic(fn,val):',
            '  with open(p+fn+".tmp","w") as wf: wf.write(val)',
            '  os.rename(p+fn+".tmp",p+fn)',
            'fd=os.open(inner,os.O_DIRECTORY|os.O_PATH)',
            'send_atomic("/held",oct(os.fstat(fd).st_mode&511))',
            'wait_for("/slot")',
            'slot=open(p+"/slot").read()',
            'f=open(p+"/other","w")',
            'f.write("concurrent")',
            'f.flush()',
            'os.rename(p+"/other",slot,dst_dir_fd=fd)',
            'send_atomic("/placed","ok")',
            'wait_for("/done")',
            'send_atomic("/links",str(os.fstat(f.fileno()).st_nlink))',
          ].join('\n');

          for (const opKind of ['new', 'existing', 'remove'] as const) {
            const arena = fs.mkdtempSync(path.join(tmpRoot, 'r34-xproc-'));
            const disp = fs.mkdtempSync(path.join(arena, 'meridian-visual-gate-ledger-'));
            const sentinel = '.meridian-disposable-visual-gate';
            fs.writeFileSync(path.join(disp, sentinel), 'disposable-visual-gate\n', {
              mode: 0o600,
            });
            const target = path.join(disp, 'sample.pdf');
            if (opKind !== 'new') {
              fs.writeFileSync(target, 'previous', { mode: 0o600 });
            }
            const waitFile = (leaf: string): string => {
              for (let i = 0; i < 3000; i++) {
                if (fs.existsSync(arena + leaf)) {
                  return fs.readFileSync(arena + leaf, 'utf8');
                }
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
              }
              throw new Error(`timeout waiting for ${leaf}`);
            };
            let outerDir = '';
            let outerModeDuringUnlink = -1;
            let childLinks = '';
            const origMkR34 = fs.mkdirSync.bind(fs);
            const mkXproc = vi.spyOn(fs, 'mkdirSync').mockImplementation(((
              p: fs.PathLike,
              ...args: unknown[]
            ) => {
              const r = (origMkR34 as (...a: unknown[]) => unknown)(p, ...args);
              if (/\/(q|stage)$/.test(String(p))) {
                const innerReal = fs.realpathSync(p);
                outerDir = path.dirname(innerReal);
                cp.spawn('/usr/bin/python3', ['-B', '-c', pyChildCode, arena, innerReal], {
                  stdio: ['ignore', 'ignore', 'inherit'],
                });
                expect(waitFile('/held')).toBe('0o0');
              }
              return r as string | undefined;
            }) as typeof fs.mkdirSync);

            const spXproc = vi.spyOn(cp, 'spawnSync').mockImplementation(((
              bin: string,
              args?: readonly string[],
              opts?: unknown
            ) => {
              if (bin.endsWith('/unlink')) {
                outerModeDuringUnlink = fs.statSync(outerDir).mode & 0o777;
                const slotName = path.basename(String(args?.[args.length - 1] ?? ''));
                fs.writeFileSync(arena + '/slot.tmp', slotName);
                fs.renameSync(arena + '/slot.tmp', arena + '/slot');
                waitFile('/placed');
              }
              const res = origSpawnSync(bin, args as never, opts as never);
              if (bin.endsWith('/unlink')) {
                fs.writeFileSync(arena + '/done.tmp', 'ok');
                fs.renameSync(arena + '/done.tmp', arena + '/done');
                childLinks = waitFile('/links');
              }
              if (opKind === 'new' && bin.endsWith('/ln')) {
                throw new Error('after ln');
              }
              return res;
            }) as typeof cp.spawnSync);

            let threwErr = false;
            try {
              if (opKind === 'remove') {
                const { removeDisposableVisualGateFixtureFileSync } = await import(
                  '../src/shared/visual-gate-policy.js'
                );
                removeDisposableVisualGateFixtureFileSync({
                  targetPath: target,
                  disposableRootDir: disp,
                  durableRoots: [path.join(arena, 'dur')],
                });
              } else {
                writeDisposableVisualGateFixtureFileSync({
                  targetPath: target,
                  content: 'ours',
                  disposableRootDir: disp,
                  durableRoots: [path.join(arena, 'dur')],
                });
              }
            } catch {
              threwErr = true;
            } finally {
              spXproc.mockRestore();
              mkXproc.mockRestore();
            }

            expect(outerModeDuringUnlink, `outer mode ${opKind}`).toBe(0);
            expect(childLinks, `cross-process nlink ${opKind}`).toBe('1');
            if (opKind === 'new') {
              expect(threwErr).toBe(true);
              expect(fs.existsSync(target)).toBe(false);
            } else if (opKind === 'existing') {
              expect(threwErr).toBe(false);
              expect(fs.readFileSync(target, 'utf8')).toBe('ours');
            } else {
              expect(threwErr).toBe(false);
              expect(fs.existsSync(target)).toBe(false);
            }
          }

          // Pre-existing mode-`0o000` directory (`EEXIST`): foreign directory MUST remain intact (`mode === 0o000`)!
          const { removeDisposableVisualGateFixtureFileSync } = await import(
            '../src/shared/visual-gate-policy.js'
          );
          for (const eexistKind of ['new', 'existing', 'remove'] as const) {
            const arena = fs.mkdtempSync(path.join(tmpRoot, 'r34-eexist-'));
            const disp = fs.mkdtempSync(path.join(arena, 'meridian-visual-gate-ledger-'));
            fs.writeFileSync(
              path.join(disp, '.meridian-disposable-visual-gate'),
              'disposable-visual-gate\n',
              { mode: 0o600 }
            );
            const target = path.join(disp, 'sample.pdf');
            if (eexistKind !== 'new') {
              fs.writeFileSync(target, 'previous', { mode: 0o600 });
            }
            let foreignDirPath = '';
            const origMkEexist = fs.mkdirSync.bind(fs);
            const mkEexistSpy = vi.spyOn(fs, 'mkdirSync').mockImplementation(((
              p: fs.PathLike,
              ...args: unknown[]
            ) => {
              if (!foreignDirPath && /\/(q|stage)$/.test(String(p))) {
                origMkEexist(p, { mode: 0o000 });
                foreignDirPath = fs.realpathSync(p);
              }
              return (origMkEexist as (...a: unknown[]) => unknown)(p, ...args) as
                | string
                | undefined;
            }) as typeof fs.mkdirSync);
            const spEexistSpy = vi.spyOn(cp, 'spawnSync').mockImplementation(((
              bin: string,
              args?: readonly string[],
              opts?: unknown
            ) => {
              const r = origSpawnSync(bin, args as never, opts as never);
              if (eexistKind === 'new' && bin.endsWith('/ln')) {
                throw new Error('after ln');
              }
              return r;
            }) as typeof cp.spawnSync);

            let eexistThrew = false;
            try {
              if (eexistKind === 'remove') {
                removeDisposableVisualGateFixtureFileSync({
                  targetPath: target,
                  disposableRootDir: disp,
                  durableRoots: [path.join(arena, 'dur')],
                });
              } else {
                writeDisposableVisualGateFixtureFileSync({
                  targetPath: target,
                  content: 'ours',
                  disposableRootDir: disp,
                  durableRoots: [path.join(arena, 'dur')],
                });
              }
            } catch {
              eexistThrew = true;
            } finally {
              spEexistSpy.mockRestore();
              mkEexistSpy.mockRestore();
            }

            expect(eexistThrew, `eexist threw ${eexistKind}`).toBe(true);
            expect(fs.existsSync(foreignDirPath), `foreign preserved ${eexistKind}`).toBe(true);
            expect(fs.lstatSync(foreignDirPath).mode & 0o777, `foreign mode ${eexistKind}`).toBe(
              0o000
            );
            if (eexistKind === 'new') {
              expect(fs.existsSync(target)).toBe(false);
            } else {
              expect(fs.readFileSync(target, 'utf8')).toBe('previous');
            }
            // Restore permissions for test arena cleanup:
            fs.chmodSync(path.dirname(foreignDirPath), 0o700);
            fs.chmodSync(foreignDirPath, 0o700);
          }

          // Late quarantine-slot collisions (both distinct-inode AND same-inode hardlink!) right before `mv -n -T`
          // on `new` and `remove`, verifying destination absence, colliding writer `nlink === 1`, AND complete retirement
          // (`nlink === 0` / dropped by 1) of the original fixture!
          for (const lateKind of ['new', 'remove'] as const) {
            for (const sameInodeHardlink of [false, true] as const) {
              const arena = fs.mkdtempSync(path.join(tmpRoot, 'r34-late-'));
              const disp = fs.mkdtempSync(path.join(arena, 'meridian-visual-gate-ledger-'));
              fs.writeFileSync(
                path.join(disp, '.meridian-disposable-visual-gate'),
                'disposable-visual-gate\n',
                { mode: 0o600 }
              );
              const target = path.join(disp, 'sample.pdf');
              let origTargetFd = -1;
              if (lateKind === 'remove') {
                fs.writeFileSync(target, 'previous', { mode: 0o600 });
                origTargetFd = fs.openSync(target, 'r');
              }
              let lateWriterFd = -1;
              const origOpenLate = fs.openSync.bind(fs);
              const spLateSpy = vi.spyOn(cp, 'spawnSync').mockImplementation(((
                bin: string,
                args?: readonly string[],
                opts?: unknown
              ) => {
                const lastArg = String(args?.[args.length - 1] ?? '');
                const stdio = (opts as { stdio?: unknown[] } | undefined)?.stdio;
                if (
                  bin.endsWith('/mv') &&
                  lateWriterFd < 0 &&
                  typeof stdio?.[4] === 'number' &&
                  (lastArg.endsWith('/.quarantine-slot') || lastArg.endsWith('/.vg-qslot'))
                ) {
                  const dstDirFd = stdio[4] as number;
                  const slotPath = `/proc/self/fd/${dstDirFd}/${path.basename(lastArg)}`;
                  if (sameInodeHardlink) {
                    fs.linkSync(target, slotPath);
                    lateWriterFd = origOpenLate(slotPath, 'r');
                  } else {
                    const wFile = path.join(arena, 'late-writer');
                    fs.writeFileSync(wFile, 'concurrent', { mode: 0o600 });
                    lateWriterFd = origOpenLate(wFile, 'r');
                    fs.renameSync(wFile, slotPath);
                  }
                }
                const r = origSpawnSync(bin, args as never, opts as never);
                if (lateKind === 'new' && bin.endsWith('/ln')) {
                  if (origTargetFd < 0 && fs.existsSync(target)) {
                    origTargetFd = origOpenLate(target, 'r');
                  }
                  throw new Error('after ln');
                }
                return r;
              }) as typeof cp.spawnSync);

              try {
                if (lateKind === 'remove') {
                  removeDisposableVisualGateFixtureFileSync({
                    targetPath: target,
                    disposableRootDir: disp,
                    durableRoots: [path.join(arena, 'dur')],
                  });
                } else {
                  expect(() =>
                    writeDisposableVisualGateFixtureFileSync({
                      targetPath: target,
                      content: 'ours',
                      disposableRootDir: disp,
                      durableRoots: [path.join(arena, 'dur')],
                    })
                  ).toThrow('after ln');
                }
              } finally {
                spLateSpy.mockRestore();
              }

              expect(
                fs.existsSync(target),
                `late target absent ${lateKind} hardlink=${sameInodeHardlink}`
              ).toBe(false);
              expect(
                lateWriterFd,
                `late writer injected ${lateKind} hardlink=${sameInodeHardlink}`
              ).toBeGreaterThanOrEqual(0);
              expect(
                fs.fstatSync(lateWriterFd).nlink,
                `late writer nlink ${lateKind} hardlink=${sameInodeHardlink}`
              ).toBe(1);
              expect(
                origTargetFd,
                `origTargetFd opened ${lateKind} hardlink=${sameInodeHardlink}`
              ).toBeGreaterThanOrEqual(0);
              expect(
                fs.fstatSync(origTargetFd).nlink,
                `orig fixture retired ${lateKind} hardlink=${sameInodeHardlink}`
              ).toBe(sameInodeHardlink ? 1 : 0);
              fs.closeSync(origTargetFd);
              fs.closeSync(lateWriterFd);
            }
          }

          // Round 35 regressions:
          // (d) Cross-process `lateAndNewer`, `postMoveAndNewer`, and `hardlink` via `/usr/bin/python3` `O_PATH` child
          //     + continuous teardown permission invariant (`0` `"700/700"` observations even on non-empty & failed-fchmod teardown)!
          // (e) Persistent `unlink` failure in `removeDisposableVisualGateFixtureFileSync`: throws `/Quarantine unlink failed/`,
          //     restores original `sample.pdf` (`nlink === 1`), observes `0` `"700/700"` seal pairs, AND keeps subsequent
          //     `verifyCanonicalDisposableVisualGateDir()` passing (`ok: true`)!
          const {
            verifyCanonicalDisposableVisualGateDir,
            retireOwnedEmptyDirectorySync,
            shutdownPersistentRetireDaemonSync,
          } = await import('../src/shared/visual-gate-policy.js');
          for (const [comboOp, comboKind] of [
            ['new', 'lateAndNewer'],
            ['new', 'postMoveAndNewer'],
            ['new', 'hardlink'],
            ['new', 'hardAndNewer'],
            ['remove', 'hardAndNewer'],
          ] as const) {
            const arena = fs.mkdtempSync(path.join(tmpRoot, `r35-${comboOp}-${comboKind}-`));
            const disp = path.join(arena, 'meridian-visual-gate-ledger-test');
            fs.mkdirSync(disp, { mode: 0o700 });
            fs.writeFileSync(
              path.join(disp, '.meridian-disposable-visual-gate'),
              'disposable-visual-gate\n',
              { mode: 0o600 }
            );
            const target = path.join(disp, 'sample.pdf');
            if (comboOp === 'remove') {
              fs.writeFileSync(target, 'previous', { mode: 0o600 });
            }
            const pyCombo = [
              'import os,sys,time,pathlib',
              'p,inner,kind=sys.argv[1:]',
              'fd=os.open(inner,os.O_DIRECTORY|os.O_PATH)',
              'def wait(n):',
              '  for _ in range(3000):',
              '    if os.path.exists(p+"/"+n): return pathlib.Path(p+"/"+n).read_text()',
              '    time.sleep(0.001)',
              '  raise RuntimeError(n)',
              'def send(n,v):',
              '  pathlib.Path(p+"/"+n+".tmp").write_text(str(v))',
              '  os.rename(p+"/"+n+".tmp",p+"/"+n)',
              'send("ready",oct(os.fstat(fd).st_mode&511))',
              'slot=wait("slot")',
              'if kind.startswith("hard"):',
              '  os.link(p+"/meridian-visual-gate-ledger-test/sample.pdf",slot,dst_dir_fd=fd)',
              '  f=os.open(slot,os.O_RDONLY,dir_fd=fd)',
              'else:',
              '  pathlib.Path(p+"/payload").write_text("independent")',
              '  f=os.open(p+"/payload",os.O_RDONLY)',
              '  os.rename(p+"/payload",slot,dst_dir_fd=fd)',
              'send("placed",os.fstat(f).st_nlink)',
              'wait("done")',
              'send("links",os.fstat(f).st_nlink)',
            ].join('\n');
            const waitMsg = (leaf: string): string => {
              for (let i = 0; i < 3500; i++) {
                if (fs.existsSync(`${arena}/${leaf}`)) {
                  return fs.readFileSync(`${arena}/${leaf}`, 'utf8');
                }
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
              }
              throw new Error(`timeout ${leaf}`);
            };
            const sendMsg = (leaf: string, val = '') => {
              fs.writeFileSync(`${arena}/buf`, val);
              fs.renameSync(`${arena}/buf`, `${arena}/${leaf}`);
            };
            let outerPath = '';
            let innerPath = '';
            const observedModes: string[] = [];
            let mvCount = 0;
            const origMkCombo = fs.mkdirSync.bind(fs);
            const origFchmodCombo = fs.fchmodSync.bind(fs);
            const mkComboSpy = vi.spyOn(fs, 'mkdirSync').mockImplementation(((
              p: fs.PathLike,
              ...rest: unknown[]
            ) => {
              const r = (origMkCombo as (...a: unknown[]) => unknown)(p, ...rest);
              if (/\/(q|stage)$/.test(String(p))) {
                innerPath = fs.realpathSync(p);
                outerPath = path.dirname(innerPath);
                cp.spawn('/usr/bin/python3', ['-B', '-c', pyCombo, arena, innerPath, comboKind], {
                  stdio: ['ignore', 'ignore', 'inherit'],
                });
                expect(waitMsg('ready')).toBe('0o0');
              }
              return r as string | undefined;
            }) as typeof fs.mkdirSync);
            const fchmodComboSpy = vi.spyOn(fs, 'fchmodSync').mockImplementation(((
              fd: number,
              m: fs.Mode
            ) => {
              origFchmodCombo(fd, m);
              if (
                m === 0o700 &&
                innerPath &&
                fs.readlinkSync(`/proc/self/fd/${fd}`) === outerPath &&
                fs.existsSync(innerPath)
              ) {
                observedModes.push(
                  `${(fs.statSync(outerPath).mode & 0o777).toString(8)}/${(
                    fs.statSync(innerPath).mode & 0o777
                  ).toString(8)}`
                );
              }
            }) as typeof fs.fchmodSync);
            const spComboSpy = vi.spyOn(cp, 'spawnSync').mockImplementation(((
              bin: string,
              args?: readonly string[],
              opts?: unknown
            ) => {
              const argArr = Array.from(args ?? []).map(String);
              const leaf = path.basename(argArr[argArr.length - 1] ?? '');
              const toSlot =
                bin === '/usr/bin/mv' &&
                argArr.includes('-n') &&
                (argArr[argArr.length - 2] ?? '').endsWith('/sample.pdf');
              if (toSlot) {
                mvCount += 1;
                if (
                  mvCount === 1 &&
                  (comboKind.startsWith('hard') || comboKind === 'lateAndNewer')
                ) {
                  sendMsg('slot', leaf);
                  waitMsg('placed');
                }
              }
              const r = origSpawnSync(bin, args as never, opts as never);
              if (comboOp === 'new' && bin === '/usr/bin/ln') {
                throw new Error('rejected after link');
              }
              if (toSlot && mvCount === 1) {
                if (comboKind === 'postMoveAndNewer') {
                  sendMsg('slot', leaf);
                  waitMsg('placed');
                }
                if (comboKind.endsWith('AndNewer')) {
                  fs.writeFileSync(`${arena}/latest`, 'latest', { mode: 0o600 });
                  fs.renameSync(`${arena}/latest`, target);
                }
              }
              return r;
            }) as typeof cp.spawnSync);

            try {
              if (comboOp === 'remove') {
                expect(() =>
                  removeDisposableVisualGateFixtureFileSync({
                    targetPath: target,
                    disposableRootDir: disp,
                    durableRoots: [path.join(arena, 'unused')],
                  })
                ).toThrow(/Fixture target changed identity/);
              } else {
                expect(() =>
                  writeDisposableVisualGateFixtureFileSync({
                    targetPath: target,
                    content: 'ours',
                    disposableRootDir: disp,
                    durableRoots: [path.join(arena, 'unused')],
                  })
                ).toThrow('rejected after link');
              }
            } finally {
              spComboSpy.mockRestore();
              fchmodComboSpy.mockRestore();
              mkComboSpy.mockRestore();
            }
            sendMsg('done');
            expect(waitMsg('links'), `${comboOp}:${comboKind}`).toBe('1');
            expect(observedModes.includes('700/700'), `${comboOp}:${comboKind}`).toBe(false);
            if (comboKind === 'hardlink') {
              expect(fs.existsSync(target)).toBe(false);
            } else {
              expect(fs.readFileSync(target, 'utf8')).toBe('latest');
            }
            const comboVerify = verifyCanonicalDisposableVisualGateDir({
              candidateDir: disp,
              durableRoots: [path.join(arena, 'unused')],
            });
            expect(comboVerify.ok, `${comboOp}:${comboKind} ${comboVerify.reason ?? ''}`).toBe(
              true
            );
          }

          // Inner-directory `fchmodSync(..., 0o000)` failure during teardown MUST emit `0` `"700/700"` pairs,
          // retire the original inner directory (`nlink === 0`), AND pass subsequent `verifyCanonicalDisposableVisualGateDir`!
          {
            const fchmodErrArena = fs.mkdtempSync(path.join(tmpRoot, 'r35-fchmod-fail-'));
            const disp = fs.mkdtempSync(
              path.join(fchmodErrArena, 'meridian-visual-gate-ledger-')
            );
            fs.writeFileSync(
              path.join(disp, '.meridian-disposable-visual-gate'),
              'disposable-visual-gate\n',
              { mode: 0o600 }
            );
            const target = path.join(disp, 'sample.pdf');
            fs.writeFileSync(target, 'previous', { mode: 0o600 });
            const origFchmodFail = fs.fchmodSync.bind(fs);
            const badPairs: string[] = [];
            let stagePathFd = -1;
            const fcSpy = vi.spyOn(fs, 'fchmodSync').mockImplementation(((
              fd: number,
              m: fs.Mode
            ) => {
              const linkPath = fs.readlinkSync(`/proc/self/fd/${fd}`);
              if (m === 0o000 && /\/stage$/.test(linkPath)) {
                if (stagePathFd < 0) {
                  stagePathFd = fs.openSync(
                    `/proc/self/fd/${fd}`,
                    0o10000000 | fs.constants.O_DIRECTORY
                  );
                }
                throw Object.assign(new Error('inner fchmod failed'), { code: 'EPERM' });
              }
              origFchmodFail(fd, m);
              if (
                m === 0o700 &&
                linkPath.includes('.vg-airlock-') &&
                fs.existsSync(path.join(linkPath, 'stage'))
              ) {
                const stOuter = fs.statSync(linkPath).mode & 0o777;
                const stInner = fs.statSync(path.join(linkPath, 'stage')).mode & 0o777;
                badPairs.push(`${stOuter.toString(8)}/${stInner.toString(8)}`);
              }
            }) as typeof fs.fchmodSync);
            try {
              writeDisposableVisualGateFixtureFileSync({
                targetPath: target,
                content: 'updated',
                disposableRootDir: disp,
                durableRoots: [path.join(fchmodErrArena, 'dur')],
              });
            } finally {
              fcSpy.mockRestore();
            }
            expect(fs.readFileSync(target, 'utf8')).toBe('updated');
            expect(badPairs.includes('700/700')).toBe(false);
            expect(stagePathFd).toBeGreaterThanOrEqual(0);
            expect(fs.fstatSync(stagePathFd).nlink).toBe(0);
            fs.closeSync(stagePathFd);
            const fcVerify = verifyCanonicalDisposableVisualGateDir({
              candidateDir: disp,
              durableRoots: [path.join(fchmodErrArena, 'dur')],
            });
            expect(fcVerify.ok, fcVerify.reason).toBe(true);
          }

          // Persistent `unlink` failure in `removeDisposableVisualGateFixtureFileSync`:
          // MUST propagate error, preserve original inode, emit zero `"700/700"` vault seals, AND pass subsequent `verifyCanonicalDisposableVisualGateDir`!
          {
            const remFailArena = fs.mkdtempSync(path.join(tmpRoot, 'r35-rem-fail-'));
            const disp = fs.mkdtempSync(
              path.join(remFailArena, 'meridian-visual-gate-ledger-')
            );
            fs.writeFileSync(
              path.join(disp, '.meridian-disposable-visual-gate'),
              'disposable-visual-gate\n',
              { mode: 0o600 }
            );
            const target = path.join(disp, 'sample.pdf');
            fs.writeFileSync(target, 'test', { mode: 0o600 });
            const origFd = fs.openSync(target, 'r');
            const origChmodRem = fs.chmodSync.bind(fs);
            const vaultSeals: string[] = [];
            const spRemFail = vi.spyOn(cp, 'spawnSync').mockImplementation(((
              bin: string,
              args?: readonly string[],
              opts?: unknown
            ) => {
              if (bin.endsWith('/unlink')) {
                return {
                  pid: 0,
                  output: [],
                  stdout: '',
                  stderr: 'I/O error',
                  status: 1,
                  signal: null,
                } as unknown as ReturnType<typeof cp.spawnSync>;
              }
              return origSpawnSync(bin, args as never, opts as never);
            }) as typeof cp.spawnSync);
            const unlRemFail = vi.spyOn(fs, 'unlinkSync').mockImplementation((() => {
              throw Object.assign(new Error('synthetic unlink EIO'), { code: 'EIO' });
            }) as typeof fs.unlinkSync);
            const chmodRemFail = vi.spyOn(fs, 'chmodSync').mockImplementation(((
              name: fs.PathLike,
              mode: fs.Mode
            ) => {
              origChmodRem(name, mode);
              if (
                mode === 0o700 &&
                /^\/proc\/self\/fd\/\d+$/.test(String(name)) &&
                fs.readlinkSync(name).includes('/.vg-vgate-')
              ) {
                for (const child of fs.readdirSync(name)) {
                  const mGate = (fs.statSync(name).mode & 0o777).toString(8);
                  const mChild = (fs.statSync(`${String(name)}/${child}`).mode & 0o777).toString(
                    8
                  );
                  vaultSeals.push(`${mGate}/${mChild}`);
                }
              }
            }) as typeof fs.chmodSync);

            try {
              expect(() =>
                removeDisposableVisualGateFixtureFileSync({
                  targetPath: target,
                  disposableRootDir: disp,
                  durableRoots: [path.join(remFailArena, 'dur')],
                })
              ).toThrow(/Quarantine unlink failed/);
            } finally {
              chmodRemFail.mockRestore();
              unlRemFail.mockRestore();
              spRemFail.mockRestore();
            }

            expect(fs.existsSync(target)).toBe(true);
            expect(fs.fstatSync(origFd).nlink).toBe(1);
            fs.closeSync(origFd);
            expect(vaultSeals.includes('700/700')).toBe(false);
            const nextVerify = verifyCanonicalDisposableVisualGateDir({
              candidateDir: disp,
              durableRoots: [path.join(remFailArena, 'dur')],
            });
            expect(nextVerify.ok, nextVerify.reason).toBe(true);
          }

          // In-process `doubleWrite` (`new`) and `holdReplacement` (`new`, `existing`, `remove`):
          // concurrent quarantine writer MUST retain `nlink === 1`, teardown modes MUST be `['700/0']`, and `verifyCanonicalDisposableVisualGateDir` MUST pass!
          for (const [dwOp, dwKind] of [
            ['new', 'doubleWrite'],
            ['new', 'holdReplacement'],
            ['existing', 'holdReplacement'],
            ['remove', 'holdReplacement'],
          ] as const) {
            const dwArena = fs.mkdtempSync(path.join(tmpRoot, `r35-${dwOp}-${dwKind}-`));
            const disp = fs.mkdtempSync(path.join(dwArena, 'meridian-visual-gate-ledger-'));
            fs.writeFileSync(
              path.join(disp, '.meridian-disposable-visual-gate'),
              'disposable-visual-gate\n',
              { mode: 0o600 }
            );
            const target = path.join(disp, 'sample.pdf');
            if (dwOp !== 'new') {
              fs.writeFileSync(target, 'previous', { mode: 0o600 });
            }
            let foreignFd = -1;
            let containerDir = '';
            const teardownModes: string[] = [];
            const origFchmodDw = fs.fchmodSync.bind(fs);
            const fcDw = vi.spyOn(fs, 'fchmodSync').mockImplementation(((
              fd: number,
              mode: fs.Mode
            ) => {
              const real = fs.readlinkSync(`/proc/self/fd/${fd}`);
              origFchmodDw(fd, mode);
              if (
                mode === 0o700 &&
                real.startsWith(`${disp}/`) &&
                /vg-(airlock|qair|newclean)-/.test(real) &&
                path.dirname(real) === disp
              ) {
                const inner = `${real}/${dwOp === 'existing' ? 'stage' : 'q'}`;
                if (fs.existsSync(inner)) {
                  teardownModes.push(
                    `${(fs.statSync(real).mode & 0o777).toString(8)}/${(
                      fs.statSync(inner).mode & 0o777
                    ).toString(8)}`
                  );
                }
              }
            }) as typeof fs.fchmodSync);
            const spDw = vi.spyOn(cp, 'spawnSync').mockImplementation(((
              bin: string,
              args?: readonly string[],
              options?: unknown
            ) => {
              const argArr = Array.from(args ?? []).map(String);
              const stdio = (options as { stdio?: unknown[] } | undefined)?.stdio;
              const srcFd = stdio?.[3] as number | undefined;
              const dstFd = stdio?.[4] as number | undefined;
              const leaf = path.basename(argArr[argArr.length - 1] ?? '');
              if (
                bin === '/usr/bin/mv' &&
                argArr.includes('-n') &&
                (argArr[argArr.length - 2] ?? '').endsWith('/sample.pdf') &&
                typeof dstFd === 'number'
              ) {
                containerDir = `/proc/self/fd/${dstFd}`;
                const slot = `${containerDir}/${leaf}`;
                const r = origSpawnSync(bin, args as never, options as never);
                if (dwKind === 'doubleWrite') {
                  fs.writeFileSync(target, 'latest');
                  const other = path.join(dwArena, 'other');
                  fs.writeFileSync(other, 'foreign');
                  fs.renameSync(other, slot);
                  foreignFd = fs.openSync(slot, 'r');
                }
                return r;
              }
              if (
                bin === '/usr/bin/mv' &&
                argArr.includes('-n') &&
                typeof srcFd === 'number' &&
                typeof dstFd === 'number' &&
                /\/\.vg-vsub-/.test(fs.readlinkSync(`/proc/self/fd/${dstFd}`))
              ) {
                containerDir = `/proc/self/fd/${srcFd}`;
              }
              if (bin === '/usr/bin/unlink' && dwKind === 'holdReplacement' && containerDir) {
                const f = `${containerDir}/${leaf}`;
                fs.writeFileSync(f, 'foreign');
                foreignFd = fs.openSync(f, 'r');
              }
              const r = origSpawnSync(bin, args as never, options as never);
              if (dwOp === 'new' && bin === '/usr/bin/ln' && r.status === 0) {
                throw new Error('after ln');
              }
              return r;
            }) as typeof cp.spawnSync);

            try {
              if (dwOp === 'remove') {
                removeDisposableVisualGateFixtureFileSync({
                  targetPath: target,
                  disposableRootDir: disp,
                  durableRoots: [path.join(dwArena, 'dur')],
                });
              } else if (dwOp === 'existing') {
                writeDisposableVisualGateFixtureFileSync({
                  targetPath: target,
                  content: 'ours',
                  disposableRootDir: disp,
                  durableRoots: [path.join(dwArena, 'dur')],
                });
              } else {
                expect(() =>
                  writeDisposableVisualGateFixtureFileSync({
                    targetPath: target,
                    content: 'ours',
                    disposableRootDir: disp,
                    durableRoots: [path.join(dwArena, 'dur')],
                  })
                ).toThrow('after ln');
              }
            } finally {
              spDw.mockRestore();
              fcDw.mockRestore();
            }

            expect(foreignFd, `${dwOp}:${dwKind}`).toBeGreaterThanOrEqual(0);
            expect(fs.fstatSync(foreignFd).nlink, `${dwOp}:${dwKind}`).toBe(1);
            fs.closeSync(foreignFd);
            expect(teardownModes, `${dwOp}:${dwKind}`).toEqual(['700/0']);
            const vRes = verifyCanonicalDisposableVisualGateDir({
              candidateDir: disp,
              durableRoots: [path.join(dwArena, 'dur')],
            });
            expect(vRes.ok, `${dwOp}:${dwKind} ${vRes.reason ?? ''}`).toBe(true);
          }

          // Round 36 regressions:
          // (f) Strict rescue-directory `EEXIST` ownership (`rescue/EEXISTempty` & `rescue/EEXISTfull`),
          //     transient `innerFail` & `vaultFail` sealing recovery, late `atSeal` arrival evacuation & inner retirement (`innerLinks === 0`),
          //     and exceptional vault creation (`gateFail` EIO & `gateRemoved` ENOENT) recovery across `new`, `existing`, and `remove`!
          for (const r36Op of ['new', 'existing', 'remove'] as const) {
            for (const r36Sc of [
              'innerFail',
              'vaultFail',
              'atSeal',
              'rescue/EEXISTempty',
              'rescue/EEXISTfull',
              'gateFail',
              'gateRemoved',
            ] as const) {
              const r36Base = fs.mkdtempSync(path.join(tmpRoot, `r36-${r36Op}-`));
              const disp = path.join(r36Base, 'meridian-visual-gate-ledger-r36');
              fs.mkdirSync(disp, { mode: 0o700 });
              fs.writeFileSync(
                path.join(disp, '.meridian-disposable-visual-gate'),
                'disposable-visual-gate\n',
                { mode: 0o600 }
              );
              const target = path.join(disp, 'sample.pdf');
              const durableRoots = [path.join(r36Base, 'dur')];
              if (r36Op !== 'new') {
                fs.writeFileSync(target, 'previous', { mode: 0o600 });
              }

              const heldFds: number[] = [];
              const holdFd = (p: string, flags: fs.OpenMode = 'r'): number => {
                const h = fs.openSync(p, flags);
                heldFds.push(h);
                return h;
              };
              const origFd = r36Op !== 'new' ? holdFd(target) : -1;
              let innerFd = -1;
              let outerFd = -1;
              let foreignFd = -1;
              let foreignRescueFd = -1;
              let foreignRescuePath = '';
              let slotPath = '';
              let failCount = 0;
              let injectedFaults = 0;
              const seenPairs: string[] = [];

              const origMkR36 = fs.mkdirSync.bind(fs);
              const origFcR36 = fs.fchmodSync.bind(fs);
              const origChR36 = fs.chmodSync.bind(fs);

              const sampleModes = () => {
                if (innerFd >= 0 && outerFd >= 0) {
                  const mOut = (fs.fstatSync(outerFd).mode & 0o777).toString(8);
                  const mIn = (fs.fstatSync(innerFd).mode & 0o777).toString(8);
                  seenPairs.push(`${mOut}/${mIn}`);
                }
              };
              const injectConcurrent = (destFile: string) => {
                const tmpOther = path.join(r36Base, `other-${Math.random().toString(16).slice(2)}`);
                fs.writeFileSync(tmpOther, 'concurrent', { mode: 0o600 });
                fs.renameSync(tmpOther, destFile);
                foreignFd = holdFd(destFile);
              };

              const mkSpyR36 = vi.spyOn(fs, 'mkdirSync').mockImplementation(((
                file: fs.PathLike,
                ...rest: unknown[]
              ) => {
                const fStr = String(file);
                if (
                  fStr.includes('.vg-preserved-') &&
                  r36Sc.startsWith('rescue/EEXIST') &&
                  foreignRescueFd < 0
                ) {
                  injectedFaults += 1;
                  origMkR36(file, { mode: 0o750 });
                  foreignRescuePath = fs.realpathSync(file);
                  foreignRescueFd = holdFd(foreignRescuePath);
                  if (r36Sc.endsWith('full')) {
                    fs.writeFileSync(`${foreignRescuePath}/existing`, 'independent', {
                      mode: 0o600,
                    });
                  }
                }
                if (fStr.includes('.vg-vgate-') && r36Sc === 'gateFail') {
                  injectedFaults += 1;
                  throw Object.assign(new Error('gate EIO'), { code: 'EIO' });
                }
                const res = (origMkR36 as (...a: unknown[]) => unknown)(file, ...rest);
                if (fStr.includes('.vg-vgate-') && r36Sc === 'gateRemoved') {
                  injectedFaults += 1;
                  fs.rmdirSync(file);
                }
                if (/\/(stage|q)$/.test(fStr)) {
                  outerFd = holdFd(path.dirname(fStr), 0o10000000 | fs.constants.O_DIRECTORY);
                }
                return res as string | undefined;
              }) as typeof fs.mkdirSync);

              const fcSpyR36 = vi.spyOn(fs, 'fchmodSync').mockImplementation(((
                fd: number,
                m: fs.Mode
              ) => {
                const fp = fs.readlinkSync(`/proc/self/fd/${fd}`);
                if (m === 0 && /\/(stage|q)$/.test(fp)) {
                  if (innerFd < 0) {
                    innerFd = holdFd(`/proc/self/fd/${fd}`, 0o10000000 | fs.constants.O_DIRECTORY);
                  }
                  if (r36Sc === 'atSeal' && foreignFd < 0) {
                    injectedFaults += 1;
                    injectConcurrent(`/proc/self/fd/${fd}/newEntry`);
                  }
                  if (r36Sc === 'innerFail' && ++failCount === 1) {
                    injectedFaults += 1;
                    throw Object.assign(new Error('once'), { code: 'EPERM' });
                  }
                }
                if (m === 0 && fp.includes('/.vg-vsub-') && r36Sc === 'vaultFail' && ++failCount === 1) {
                  injectedFaults += 1;
                  throw Object.assign(new Error('once'), { code: 'EPERM' });
                }
                origFcR36(fd, m);
                sampleModes();
              }) as typeof fs.fchmodSync);

              const chSpyR36 = vi.spyOn(fs, 'chmodSync').mockImplementation(((
                p: fs.PathLike,
                m: fs.Mode
              ) => {
                origChR36(p, m);
                sampleModes();
              }) as typeof fs.chmodSync);

              const spSpyR36 = vi.spyOn(cp, 'spawnSync').mockImplementation(((
                bin: string,
                args?: readonly string[],
                opt?: unknown
              ) => {
                const argArr = Array.from(args ?? []).map(String);
                const stdio = (opt as { stdio?: unknown[] } | undefined)?.stdio;
                const srcFd = stdio?.[3] as number | undefined;
                const dstFd = stdio?.[4] as number | undefined;
                const fromArg = argArr[argArr.length - 2] ?? '';
                if (
                  bin.endsWith('/mv') &&
                  argArr.includes('-n') &&
                  typeof srcFd === 'number' &&
                  typeof dstFd === 'number' &&
                  fs.readlinkSync(`/proc/self/fd/${dstFd}`).includes('/.vg-vsub-')
                ) {
                  slotPath = `/proc/self/fd/${srcFd}/${path.basename(fromArg)}`;
                }
                if (bin.endsWith('/unlink') && r36Sc.startsWith('rescue/EEXIST') && slotPath) {
                  injectConcurrent(slotPath);
                }
                const r = origSpawnSync(bin, args as never, opt as never);
                if (r36Op === 'new' && bin.endsWith('/ln')) {
                  throw new Error('reject');
                }
                return r;
              }) as typeof cp.spawnSync);

              let caughtMsg = '';
              try {
                if (r36Op === 'remove') {
                  removeDisposableVisualGateFixtureFileSync({
                    targetPath: target,
                    disposableRootDir: disp,
                    durableRoots,
                  });
                } else {
                  writeDisposableVisualGateFixtureFileSync({
                    targetPath: target,
                    content: 'ours',
                    disposableRootDir: disp,
                    durableRoots,
                  });
                }
              } catch (err) {
                caughtMsg = err instanceof Error ? err.message : String(err);
              } finally {
                spSpyR36.mockRestore();
                chSpyR36.mockRestore();
                fcSpyR36.mockRestore();
                mkSpyR36.mockRestore();
              }

              try {
                const tag = `${r36Op}:${r36Sc}`;
                expect(injectedFaults, `${tag} fault fired`).toBeGreaterThan(0);
                expect(seenPairs.includes('700/700'), tag).toBe(false);
                expect(innerFd, tag).toBeGreaterThanOrEqual(0);
                expect(fs.fstatSync(innerFd).nlink, tag).toBe(0);

                if (r36Op === 'remove' && (r36Sc === 'gateFail' || r36Sc === 'gateRemoved')) {
                  expect(caughtMsg, tag).toMatch(/Quarantine unlink failed/);
                  expect(fs.readFileSync(target, 'utf8'), tag).toBe('previous');
                  expect(fs.fstatSync(origFd).nlink, tag).toBe(1);
                } else if (r36Op === 'new') {
                  expect(caughtMsg, tag).toBe('reject');
                  expect(fs.existsSync(target), tag).toBe(false);
                } else if (r36Op === 'existing') {
                  expect(caughtMsg, tag).toBe('');
                  expect(fs.readFileSync(target, 'utf8'), tag).toBe('ours');
                } else {
                  expect(caughtMsg, tag).toBe('');
                  expect(fs.existsSync(target), tag).toBe(false);
                }

                if (r36Sc.startsWith('rescue/EEXIST') || r36Sc === 'atSeal') {
                  expect(foreignFd, tag).toBeGreaterThanOrEqual(0);
                  expect(fs.fstatSync(foreignFd).nlink, tag).toBe(1);
                }
                if (r36Sc.startsWith('rescue/EEXIST')) {
                  expect(foreignRescueFd, tag).toBeGreaterThanOrEqual(0);
                  expect(fs.fstatSync(foreignRescueFd).nlink, tag).toBe(2);
                  expect(fs.existsSync(foreignRescuePath), tag).toBe(true);
                }

                const vCheck = verifyCanonicalDisposableVisualGateDir({
                  candidateDir: disp,
                  durableRoots,
                });
                expect(vCheck.ok, `${tag} ${vCheck.reason ?? ''}`).toBe(true);
              } finally {
                for (const h of heldFds) {
                  try {
                    fs.closeSync(h);
                  } catch {
                    // ignore
                  }
                }
              }
            }
          }

          // Round 37 regressions:
          // (g) Ambiguous movement completion (`stdoutFail` `/dev/full`, `stdoutFailReplacement`, `lostStatus`,
          //     `lostStatusReplacement`, `lostResult`, `lostResultReplacement`), multi-wave evacuation & transient recovery
          //     permission failures (`duringEvac`, `atSealThenDuringEvac`, `atSealResealError`, `atSealUnsealError`,
          //     `outerRestoreError`, `sevenEEXIST`, `innerFailAlways`, `vaultFailAlways`), exceptional vault movements
          //     (`vaultMoveBlocked`, `vaultThrowAfter`), and cross-process Python `O_PATH` multi-entry evacuation!
          {
            const runR37MatrixCase = (
              r37Op: 'new' | 'existing' | 'remove',
              r37Sc:
                | 'stdoutFail'
                | 'stdoutFailReplacement'
                | 'lostStatus'
                | 'lostStatusReplacement'
                | 'lostResult'
                | 'lostResultReplacement'
                | 'duringEvac'
                | 'atSealThenDuringEvac'
                | 'atSealResealError'
                | 'atSealUnsealError'
                | 'outerRestoreError'
                | 'sevenEEXIST'
                | 'innerFailAlways'
                | 'vaultFailAlways'
                | 'vaultMoveBlocked'
                | 'vaultThrowAfter'
            ) => {
              const r37Root = fs.mkdtempSync(path.join(tmpRoot, `r37-${r37Op}-`));
              const r37Dir = fs.mkdtempSync(
                path.join(r37Root, 'meridian-visual-gate-ledger-')
              );
              fs.writeFileSync(
                path.join(r37Dir, '.meridian-disposable-visual-gate'),
                'disposable-visual-gate\n',
                { mode: 0o600 }
              );
              const r37Target = path.join(r37Dir, 'sample.pdf');
              const r37Durable = [path.join(r37Root, 'unused')];
              const fdsToClose: number[] = [];
              const keep = (p: string, flags: fs.OpenMode = 'r'): number => {
                const x = fs.openSync(p, flags);
                fdsToClose.push(x);
                return x;
              };

              let outFd = -1;
              let inFd = -1;
              let oldFd = -1;
              let injectedCount = 0;
              let once = false;
              let attempt = 0;
              let qMoveStep = 0;
              const events: string[] = [];
              const otherFds: number[] = [];
              let errHead = 'ok';

              const origMk37 = fs.mkdirSync.bind(fs);
              const origFc37 = fs.fchmodSync.bind(fs);
              const origCh37 = fs.chmodSync.bind(fs);
              const oPathDir = 0o10000000 | fs.constants.O_DIRECTORY;
              const readLinkFd = (n: number) => fs.readlinkSync(`/proc/self/fd/${n}`);
              const modeStr = (n: number) =>
                n < 0 ? '-' : (fs.fstatSync(n).mode & 0o777).toString(8);
              const putOther = (dirFd: number, leaf: string) => {
                const fp = `/proc/self/fd/${dirFd}/${leaf}`;
                fs.writeFileSync(fp, `other-${otherFds.length}`, { flag: 'wx', mode: 0o600 });
                otherFds.push(keep(fp));
              };
              const sample37 = () => {
                if (outFd >= 0 && inFd >= 0) {
                  events.push(`${modeStr(outFd)}/${modeStr(inFd)}`);
                }
              };

              if (r37Op !== 'new') {
                fs.writeFileSync(r37Target, 'previous', { mode: 0o600 });
                oldFd = keep(r37Target);
              }

              const mk37 = vi.spyOn(fs, 'mkdirSync').mockImplementation(((
                p: fs.PathLike,
                ...rest: unknown[]
              ) => {
                const pStr = String(p);
                if (
                  pStr.includes('.vg-preserved-') &&
                  r37Sc === 'sevenEEXIST' &&
                  attempt++ < 7
                ) {
                  injectedCount += 1;
                  origMk37(p, { mode: 0o750 });
                  otherFds.push(keep(pStr));
                }
                const z = (origMk37 as (...a: unknown[]) => unknown)(p, ...rest);
                if (/\/(q|stage)$/.test(pStr)) {
                  outFd = keep(path.dirname(pStr), oPathDir);
                  inFd = keep(pStr, oPathDir);
                  sample37();
                }
                return z as string | undefined;
              }) as typeof fs.mkdirSync);

              const ch37 = vi.spyOn(fs, 'chmodSync').mockImplementation(((
                p: fs.PathLike,
                m: fs.Mode
              ) => {
                origCh37(p, m);
                sample37();
              }) as typeof fs.chmodSync);

              const fc37 = vi.spyOn(fs, 'fchmodSync').mockImplementation(((
                fd: number,
                m: fs.Mode
              ) => {
                const nm = readLinkFd(fd);
                if (/\/(q|stage)$/.test(nm) && m === 0) {
                  if (r37Sc === 'innerFailAlways') {
                    injectedCount += 1;
                    throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
                  }
                  if (
                    (r37Sc === 'atSealResealError' ||
                      r37Sc === 'atSealUnsealError' ||
                      r37Sc === 'atSealThenDuringEvac') &&
                    !once
                  ) {
                    once = true;
                    putOther(fd, 'entry1');
                    injectedCount += 1;
                  }
                }
                if (
                  r37Sc === 'atSealResealError' &&
                  once &&
                  m === 0 &&
                  /\.vg-(qair|newclean|airlock)-[^/]+$/.test(nm) &&
                  injectedCount === 1
                ) {
                  injectedCount += 1;
                  throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
                }
                if (
                  r37Sc === 'atSealUnsealError' &&
                  once &&
                  m === 0o700 &&
                  /\/(q|stage)$/.test(nm) &&
                  injectedCount === 1
                ) {
                  injectedCount += 1;
                  throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
                }
                if (
                  r37Sc === 'outerRestoreError' &&
                  m === 0o700 &&
                  /\.vg-(qair|newclean|airlock)-[^/]+$/.test(nm) &&
                  injectedCount === 0
                ) {
                  injectedCount += 1;
                  throw Object.assign(new Error('EIO'), { code: 'EIO' });
                }
                if (r37Sc === 'vaultFailAlways' && m === 0 && nm.includes('/.vg-vsub-')) {
                  injectedCount += 1;
                  throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
                }
                origFc37(fd, m);
                sample37();
              }) as typeof fs.fchmodSync);

              const sp37 = vi.spyOn(cp, 'spawnSync').mockImplementation(((
                bin: string,
                a?: readonly string[],
                o?: unknown
              ) => {
                const argArr = Array.from(a ?? []).map(String);
                const stdio = (o as { stdio?: unknown[] } | undefined)?.stdio ?? [];
                const dstFd = stdio[4] as number | undefined;
                const mv = bin.endsWith('/mv') && argArr.includes('-n');
                const dest = mv ? path.basename(argArr[argArr.length - 1] ?? '') : '';
                const qmove = mv && (argArr[argArr.length - 2] ?? '').endsWith('/sample.pdf');
                const tomv =
                  mv &&
                  typeof dstFd === 'number' &&
                  readLinkFd(dstFd).includes('/.vg-vsub-');

                if (tomv && r37Sc === 'vaultMoveBlocked') {
                  injectedCount += 1;
                  throw Object.assign(new Error('EIO'), { code: 'EIO' });
                }
                if (
                  bin.endsWith('/python3') &&
                  r37Sc === 'vaultMoveBlocked' &&
                  typeof dstFd === 'number' &&
                  readLinkFd(dstFd).includes('/.vg-vsub-')
                ) {
                  injectedCount += 1;
                  throw Object.assign(new Error('EIO'), { code: 'EIO' });
                }
                if (
                  bin.endsWith('/unlink') &&
                  (r37Sc === 'duringEvac' || r37Sc === 'sevenEEXIST') &&
                  injectedCount === 0
                ) {
                  putOther(inFd, 'entry1');
                  injectedCount += 1;
                }
                if (qmove) {
                  qMoveStep += 1;
                  if (r37Sc.includes('Replacement') && qMoveStep === 1) {
                    const repPath = path.join(r37Root, 'replacement');
                    fs.writeFileSync(repPath, 'concurrent', { mode: 0o600 });
                    fs.renameSync(repPath, r37Target);
                    otherFds.push(keep(r37Target));
                  }
                  if (r37Sc.startsWith('stdoutFail')) {
                    const altStdio = [...stdio];
                    altStdio[1] = keep('/dev/full', 'w');
                    const r = origSpawnSync(bin, a as never, {
                      ...(o as Record<string, unknown>),
                      stdio: altStdio,
                    } as never);
                    injectedCount += 1;
                    return r;
                  }
                }
                const z = origSpawnSync(bin, a as never, o as never);
                if (r37Op === 'new' && bin.endsWith('/ln')) {
                  oldFd = keep(r37Target);
                  throw new Error('reject');
                }
                if (qmove && r37Sc.startsWith('lostStatus') && z.status === 0) {
                  injectedCount += 1;
                  throw Object.assign(new Error('EIO'), { code: 'EIO' });
                }
                if (qmove && r37Sc.startsWith('lostResult') && z.status === 0) {
                  injectedCount += 1;
                  return {
                    ...z,
                    status: null,
                    signal: 'SIGKILL',
                    stdout: '',
                  } as unknown as ReturnType<typeof cp.spawnSync>;
                }
                if (tomv && r37Sc === 'vaultThrowAfter' && z.status === 0) {
                  injectedCount += 1;
                  throw Object.assign(new Error('EIO'), { code: 'EIO' });
                }
                if (
                  mv &&
                  dest === 'entry1' &&
                  z.status === 0 &&
                  (r37Sc === 'duringEvac' || r37Sc === 'atSealThenDuringEvac') &&
                  injectedCount === 1
                ) {
                  putOther(inFd, 'entry2');
                  injectedCount += 1;
                }
                return z;
              }) as typeof cp.spawnSync);

              try {
                if (r37Op === 'remove') {
                  removeDisposableVisualGateFixtureFileSync({
                    targetPath: r37Target,
                    disposableRootDir: r37Dir,
                    durableRoots: r37Durable,
                  });
                } else {
                  writeDisposableVisualGateFixtureFileSync({
                    targetPath: r37Target,
                    content: 'ours',
                    disposableRootDir: r37Dir,
                    durableRoots: r37Durable,
                  });
                }
              } catch (e) {
                errHead = (e instanceof Error ? e.message : String(e)).split(' at ')[0]!;
              } finally {
                sp37.mockRestore();
                fc37.mockRestore();
                ch37.mockRestore();
                mk37.mockRestore();
              }

              try {
                const tag = `${r37Op}:${r37Sc}`;
                expect(injectedCount, `${tag} fault fired`).toBeGreaterThan(0);
                expect(events.includes('700/700'), `${tag} zero 700/700`).toBe(false);
                expect(inFd, tag).toBeGreaterThanOrEqual(0);
                expect(fs.fstatSync(inFd).nlink, `${tag} inner retired`).toBe(0);

                const ck = verifyCanonicalDisposableVisualGateDir({
                  candidateDir: r37Dir,
                  durableRoots: r37Durable,
                });
                expect(ck.ok, `${tag} ${ck.reason ?? ''}`).toBe(true);

                const origLinks = fs.fstatSync(oldFd).nlink;
                const otherLinks = otherFds.map((f) => fs.fstatSync(f).nlink);
                const targetBody = fs.existsSync(r37Target)
                  ? fs.readFileSync(r37Target, 'utf8')
                  : null;

                if (r37Sc.includes('Replacement')) {
                  expect(targetBody, tag).toBe('concurrent');
                  expect(origLinks, tag).toBe(0);
                  expect(otherLinks, tag).toEqual([1]);
                  if (r37Op === 'remove') {
                    expect(errHead, tag).toBe('Fixture target changed identity before unlink');
                  } else {
                    expect(errHead, tag).toBe('reject');
                  }
                } else if (r37Sc === 'vaultMoveBlocked' || r37Sc === 'vaultThrowAfter') {
                  expect(origLinks, tag).toBe(1);
                  if (r37Op === 'remove') {
                    expect(errHead, tag).toBe('Quarantine unlink failed');
                    expect(targetBody, tag).toBe('previous');
                  } else if (r37Op === 'new') {
                    expect(errHead, tag).toBe('reject');
                    expect(targetBody, tag).toBeNull();
                  } else {
                    expect(errHead, tag).toBe('ok');
                    expect(targetBody, tag).toBe('ours');
                  }
                } else {
                  expect(origLinks, tag).toBe(0);
                  if (r37Op === 'new') {
                    expect(errHead, tag).toBe('reject');
                    expect(targetBody, tag).toBeNull();
                  } else if (r37Op === 'existing') {
                    expect(errHead, tag).toBe('ok');
                    expect(targetBody, tag).toBe('ours');
                  } else {
                    expect(errHead, tag).toBe('ok');
                    expect(targetBody, tag).toBeNull();
                  }
                }

                if (r37Sc === 'duringEvac' || r37Sc === 'atSealThenDuringEvac') {
                  expect(injectedCount, tag).toBe(2);
                  expect(otherLinks, tag).toEqual([1, 1]);
                } else if (r37Sc === 'atSealResealError' || r37Sc === 'atSealUnsealError') {
                  expect(injectedCount, tag).toBe(2);
                  expect(otherLinks, tag).toEqual([1]);
                } else if (r37Sc === 'sevenEEXIST') {
                  expect(injectedCount, tag).toBe(8);
                  expect(otherLinks, tag).toEqual([1, 2, 2, 2, 2, 2, 2, 2]);
                }
              } finally {
                for (const h of fdsToClose) {
                  try {
                    fs.closeSync(h);
                  } catch {
                    // ignore
                  }
                }
              }
            };

            for (const sc of [
              'stdoutFail',
              'stdoutFailReplacement',
              'lostStatus',
              'lostStatusReplacement',
              'lostResult',
              'lostResultReplacement',
            ] as const) {
              for (const op of ['new', 'remove'] as const) {
                runR37MatrixCase(op, sc);
              }
            }
            for (const sc of [
              'duringEvac',
              'atSealThenDuringEvac',
              'atSealResealError',
              'atSealUnsealError',
              'outerRestoreError',
              'sevenEEXIST',
              'innerFailAlways',
              'vaultFailAlways',
              'vaultMoveBlocked',
              'vaultThrowAfter',
            ] as const) {
              for (const op of ['new', 'existing', 'remove'] as const) {
                runR37MatrixCase(op, sc);
              }
            }

            // Round 38 & Round 39 regressions:
            // (h) Concurrent source disappearance & collision combined with ambiguous/uncaptured/lost movement results
            //     (`vanishForeign`, `vanishForeign+stdoutNull`, `vanishForeign+lostStatus`, `vanishForeign+lostResult`,
            //      `stdoutNull`, `stdoutNullReplacement`, `collisionGone`, `collisionGone+stdoutNull`,
            //      `collisionGone+lostStatus`, `collisionGone+lostResult`, `writeErrorFilename`, `writeErrorFilename+lostStatus`);
            // (i) Repeated 242, 243, and 255-byte filenames (`repeat242`, `repeat243`, `repeat255`, `repeatFFFD255` valid U+FFFD)
            //     + 12-wave `multi` + 12-successive-seal `atSeal12` (enforcing >= 13 teardown drain rounds);
            // (j) Descriptor-bound initial sealing & exceptional recovery permission retries + pathname-replacement
            //     between retries (`sealOnce`, `sealLost`, `sealReplaceOutside`, `sealReplaceInside`,
            //     `innerOpenOnce`, `vsubOpenOnce`, `sealRecovery`).
            const runR38Scenario = (
              r38Op: 'new' | 'existing' | 'remove',
              r38Sc:
                | 'vanishForeign'
                | 'vanishForeign+stdoutNull'
                | 'vanishForeign+lostStatus'
                | 'vanishForeign+lostResult'
                | 'stdoutNull'
                | 'stdoutNullReplacement'
                | 'collisionGone'
                | 'collisionGone+stdoutNull'
                | 'collisionGone+lostStatus'
                | 'collisionGone+lostResult'
                | 'writeErrorFilename'
                | 'writeErrorFilename+lostStatus'
                | 'sealOnce'
                | 'sealLost'
                | 'sealReplaceOutside'
                | 'sealReplaceInside'
                | 'innerOpenOnce'
                | 'vsubOpenOnce'
                | 'sealRecovery'
                | 'repeat242'
                | 'repeat243'
                | 'repeat255'
                | 'repeatFFFD255'
                | 'multi'
                | 'atSeal12'
            ) => {
              const base = fs.mkdtempSync(path.join(tmpRoot, `r38-${r38Op}-`));
              const dir = fs.mkdtempSync(path.join(base, 'meridian-visual-gate-ledger-'));
              fs.writeFileSync(
                path.join(dir, '.meridian-disposable-visual-gate'),
                'disposable-visual-gate\n',
                { mode: 0o600 }
              );
              const targetLeaf = r38Sc.startsWith('writeErrorFilename')
                ? 'write error.pdf'
                : 'sample.pdf';
              const target = path.join(dir, targetLeaf);
              const durableRoots = [path.join(base, 'unused')];
              const held: number[] = [];
              const hold = (p: string, flags: fs.OpenMode = 'r'): number => {
                const n = fs.openSync(p, flags);
                held.push(n);
                return n;
              };
              const oPathDir = 0o10000000 | fs.constants.O_DIRECTORY;
              const pd = (n: number) => `/proc/self/fd/${n}`;
              const real = (n: number) => fs.readlinkSync(pd(n));
              const modeOf = (n: number) => (fs.fstatSync(n).mode & 0o777).toString(8);
              const nlinkOf = (n: number) => fs.fstatSync(n).nlink;

              let outer = -1;
              let inner = -1;
              const allInners: number[] = [];
              let replacementOuterDirFd = -1;
              let innerSealCalls = 0;
              let old = -1;
              let injections = 0;
              let errHead = 'ok';
              let over255 = 0;
              const events: string[] = [];
              const oth: number[] = [];

              if (r38Op !== 'new') {
                fs.writeFileSync(target, 'previous', { mode: 0o600 });
                old = hold(target);
              }

              const origMk38 = fs.mkdirSync.bind(fs);
              const origFc38 = fs.fchmodSync.bind(fs);
              const origCh38 = fs.chmodSync.bind(fs);

              const sample = () => {
                if (inner >= 0) {
                  events.push(`${modeOf(outer)}/${modeOf(inner)}`);
                }
              };
              const putViaOPath = (name: string) => {
                const r = origSpawnSync(
                  '/usr/bin/python3',
                  [
                    '-c',
                    'import os,sys;f=os.open(sys.argv[1],os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600,dir_fd=3);os.write(f,sys.argv[2].encode());os.close(f)',
                    name,
                    `payload${injections}`,
                  ],
                  {
                    stdio: ['ignore', 'pipe', 'pipe', inner],
                    encoding: 'utf8',
                  } as never
                );
                expect(r.status, `python put ${r38Op}:${r38Sc}`).toBe(0);
                oth.push(hold(`${pd(inner)}/${name}`));
                injections += 1;
                sample();
              };
              const fault = () => {
                injections += 1;
                throw Object.assign(new Error('test EIO'), { code: 'EIO' });
              };
              const replaceOuterPathnameAndFault = (outerPath: string) => {
                const movedDest =
                  r38Sc === 'sealReplaceInside'
                    ? path.join(dir, 'moved-aside-airlock')
                    : path.join(base, 'moved-aside-airlock');
                fs.renameSync(outerPath, movedDest);
                origMk38(outerPath, { mode: 0o750 });
                origCh38(outerPath, 0o750);
                replacementOuterDirFd = hold(outerPath, oPathDir);
                fault();
              };

              const mk38 = vi.spyOn(fs, 'mkdirSync').mockImplementation(((
                p: fs.PathLike,
                ...args: unknown[]
              ) => {
                const pStr = String(p);
                const z = (origMk38 as (...a: unknown[]) => unknown)(p, ...args);
                if (/\/(q(-[0-9a-f]+)?|stage)$/.test(pStr)) {
                  const rawOuter = path.dirname(pStr);
                  const resolvedOuter = /^\/proc\/self\/fd\/\d+$/.test(rawOuter)
                    ? fs.readlinkSync(rawOuter)
                    : rawOuter;
                  outer = hold(resolvedOuter, oPathDir);
                  inner = hold(pStr, oPathDir);
                  allInners.push(inner);
                  sample();
                }
                return z as string | undefined;
              }) as typeof fs.mkdirSync);

              const fc38 = vi.spyOn(fs, 'fchmodSync').mockImplementation(((
                fd: number,
                m: fs.Mode
              ) => {
                const nm = real(fd);
                if (
                  injections === 0 &&
                  m === 0 &&
                  r38Sc === 'sealOnce' &&
                  /\.vg-(qair|newclean)-[^/]+$/.test(nm)
                ) {
                  fault();
                }
                if (
                  injections === 0 &&
                  m === 0 &&
                  (r38Sc === 'sealReplaceOutside' || r38Sc === 'sealReplaceInside') &&
                  /\.vg-(qair|newclean)-[^/]+$/.test(nm)
                ) {
                  replaceOuterPathnameAndFault(nm);
                }
                if (m === 0 && /\/(q(-[0-9a-f]+)?|stage)$/.test(nm)) {
                  innerSealCalls += 1;
                  if (r38Sc === 'atSeal12' && injections < 12) {
                    putViaOPath(`seal_entry_${injections + 1}`);
                  }
                }
                origFc38(fd, m);
                sample();
                if (
                  injections === 0 &&
                  m === 0 &&
                  r38Sc === 'sealLost' &&
                  /\.vg-(qair|newclean)-[^/]+$/.test(nm)
                ) {
                  fault();
                }
              }) as typeof fs.fchmodSync);

              const ch38 = vi.spyOn(fs, 'chmodSync').mockImplementation(((
                p: fs.PathLike,
                m: fs.Mode
              ) => {
                const pStr = String(p);
                const nm = /^\/proc\/self\/fd\/\d+$/.test(pStr) ? fs.readlinkSync(pStr) : pStr;
                if (r38Sc === 'sealOnce' && m === 0 && nm.includes('.vg-airlock-') && injections === 0) {
                  fault();
                }
                if (
                  (r38Sc === 'sealReplaceOutside' || r38Sc === 'sealReplaceInside') &&
                  m === 0 &&
                  nm.includes('.vg-airlock-') &&
                  injections === 0
                ) {
                  replaceOuterPathnameAndFault(nm);
                }
                if (
                  r38Sc === 'innerOpenOnce' &&
                  m === 0o700 &&
                  /\/(q(-[0-9a-f]+)?|stage)$/.test(nm) &&
                  injections === 0
                ) {
                  fault();
                }
                if (r38Sc === 'vsubOpenOnce' && m === 0o700 && nm.includes('/.vg-vsub-') && injections === 0) {
                  fault();
                }
                if (
                  r38Sc === 'sealRecovery' &&
                  /\/(q(-[0-9a-f]+)?|stage)$/.test(nm) &&
                  ((m === 0o700 && injections < 3) || (m === 0 && injections === 3))
                ) {
                  fault();
                }
                origCh38(p, m);
                sample();
                if (injections === 0 && m === 0 && r38Sc === 'sealLost' && nm.includes('.vg-airlock-')) {
                  fault();
                }
              }) as typeof fs.chmodSync);

              const repeatName =
                r38Sc === 'repeatFFFD255'
                  ? '\uFFFD'.repeat(85)
                  : r38Sc.startsWith('repeat')
                    ? 'r'.repeat(Number(r38Sc.slice(6)))
                    : '';

              const isVanishForeign =
                r38Sc.startsWith('vanishForeign') || r38Sc.startsWith('writeErrorFilename');
              const isCollisionGone = r38Sc.startsWith('collisionGone');
              const hasStdoutNull =
                r38Sc === 'stdoutNull' ||
                r38Sc === 'stdoutNullReplacement' ||
                r38Sc.endsWith('+stdoutNull');
              const hasLostStatus = r38Sc.endsWith('+lostStatus');
              const hasLostResult = r38Sc.endsWith('+lostResult');

              const sp38 = vi.spyOn(cp, 'spawnSync').mockImplementation(((
                bin: string,
                a?: readonly string[],
                o?: unknown
              ) => {
                const argArr = Array.from(a ?? []).map(String);
                const stdio = (o as { stdio?: unknown[] } | undefined)?.stdio ?? [];
                const dstFd = stdio[4] as number | undefined;
                const mv = bin.endsWith('/mv') && argArr.includes('-n');
                const dst = mv ? path.basename(argArr[argArr.length - 1] ?? '') : '';
                const src = mv ? path.basename(argArr[argArr.length - 2] ?? '') : '';
                const toQ = mv && src === targetLeaf;
                const slot = mv && typeof dstFd === 'number' ? `${pd(dstFd)}/${dst}` : '';
                let execOpts = o;

                if (bin.endsWith('/unlink') && injections === 0 && (repeatName || r38Sc === 'multi')) {
                  putViaOPath(repeatName || 'entry1');
                }
                if (toQ && r38Sc === 'stdoutNullReplacement' && injections === 0) {
                  const repPath = path.join(base, 'replacement');
                  fs.writeFileSync(repPath, 'concurrent', { mode: 0o600 });
                  fs.renameSync(repPath, target);
                  oth.push(hold(target));
                }
                if (toQ && isVanishForeign) {
                  const child = origSpawnSync(
                    '/usr/bin/python3',
                    [
                      '-c',
                      'import os,sys; f=os.open(sys.argv[1],os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600,dir_fd=3);os.write(f,b"independent");os.close(f);os.unlink(sys.argv[2])',
                      dst,
                      target,
                    ],
                    { stdio: ['ignore', 'pipe', 'pipe', inner] } as never
                  );
                  expect(child.status, `vanishForeign child ${r38Op}:${r38Sc}`).toBe(0);
                  oth.push(hold(slot));
                  injections += 1;
                }
                if (toQ && hasStdoutNull) {
                  injections += 1;
                  const altStdio = [...stdio];
                  altStdio[1] = 'ignore';
                  execOpts = { ...(o as Record<string, unknown>), stdio: altStdio };
                }
                if (toQ && isCollisionGone) {
                  injections += 1;
                  fs.writeFileSync(slot, 'foreign', { flag: 'wx', mode: 0o600 });
                  oth.push(hold(slot));
                }

                const r = origSpawnSync(bin, a as never, execOpts as never);
                if (bin.endsWith('/ln') && r38Op === 'new') {
                  old = hold(target);
                  throw new Error('rejected');
                }
                if (toQ && isCollisionGone) {
                  fs.renameSync(target, path.join(dir, 'moved-aside'));
                }
                if (toQ && hasLostStatus) {
                  injections += 1;
                  throw Object.assign(new Error('spawn lost status'), { code: 'EIO' });
                }
                if (toQ && hasLostResult) {
                  injections += 1;
                  return {
                    ...r,
                    status: null,
                    signal: 'SIGKILL',
                    stdout: '',
                    stderr: '',
                  } as unknown as ReturnType<typeof cp.spawnSync>;
                }
                if (mv && repeatName && src === repeatName) {
                  if (Buffer.byteLength(dst, 'utf8') > 255) {
                    over255 += 1;
                  }
                  if (injections === 1 && r.status === 0) {
                    putViaOPath(repeatName);
                  }
                }
                if (
                  mv &&
                  src === `entry${injections}` &&
                  r.status === 0 &&
                  r38Sc === 'multi' &&
                  injections < 12
                ) {
                  putViaOPath(`entry${injections + 1}`);
                }
                return r;
              }) as typeof cp.spawnSync);

              try {
                if (r38Op === 'remove') {
                  removeDisposableVisualGateFixtureFileSync({
                    targetPath: target,
                    disposableRootDir: dir,
                    durableRoots,
                  });
                } else {
                  writeDisposableVisualGateFixtureFileSync({
                    targetPath: target,
                    content: 'ours',
                    disposableRootDir: dir,
                    durableRoots,
                  });
                }
              } catch (e) {
                errHead = (e instanceof Error ? e.message : String(e)).split(' at ')[0]!;
              } finally {
                sp38.mockRestore();
                ch38.mockRestore();
                fc38.mockRestore();
                mk38.mockRestore();
              }

              try {
                const tag = `${r38Op}:${r38Sc}`;
                expect(injections, `${tag} fault fired`).toBeGreaterThan(0);
                expect(over255, `${tag} <=255B`).toBe(0);
                expect(events.includes('700/700'), `${tag} zero 700/700`).toBe(false);
                expect(allInners.length, tag).toBeGreaterThan(0);
                for (const infd of allInners) {
                  expect(nlinkOf(infd), `${tag} inner retired`).toBe(0);
                }

                if (r38Sc === 'sealReplaceOutside' || r38Sc === 'sealReplaceInside') {
                  expect(replacementOuterDirFd, tag).toBeGreaterThanOrEqual(0);
                  expect(
                    modeOf(replacementOuterDirFd),
                    `${tag} foreign replacement mode preserved`
                  ).toBe('750');
                }

                const ck = verifyCanonicalDisposableVisualGateDir({
                  candidateDir: dir,
                  durableRoots,
                });
                expect(ck.ok, `${tag} ${ck.reason ?? ''}`).toBe(true);

                const body = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
                const origLinks = nlinkOf(old);
                const otherLinks = oth.map(nlinkOf);

                if (isVanishForeign) {
                  expect(body, tag).toBeNull();
                  expect(origLinks, tag).toBe(0);
                  expect(otherLinks, tag).toEqual([1]);
                  expect(errHead, tag).toBe(r38Op === 'new' ? 'rejected' : 'ok');
                } else if (isCollisionGone) {
                  expect(body, tag).toBeNull();
                  expect(origLinks, tag).toBe(1);
                  expect(otherLinks, tag).toEqual([1]);
                  expect(errHead, tag).toBe(r38Op === 'new' ? 'rejected' : 'ok');
                } else if (r38Sc === 'stdoutNullReplacement') {
                  expect(body, tag).toBe('concurrent');
                  expect(origLinks, tag).toBe(0);
                  expect(otherLinks, tag).toEqual([1]);
                  expect(errHead, tag).toBe(
                    r38Op === 'new' ? 'rejected' : 'Fixture target changed identity before unlink'
                  );
                } else if (
                  (r38Sc === 'sealReplaceOutside' || r38Sc === 'sealReplaceInside') &&
                  r38Op !== 'new'
                ) {
                  expect(body, tag).toBe('previous');
                  expect(origLinks, tag).toBe(1);
                  expect(errHead, tag).not.toBe('ok');
                } else if (r38Sc === 'sealRecovery' && r38Op !== 'new') {
                  expect(injections, tag).toBe(4);
                  expect(errHead, tag).toBe('test EIO');
                  expect(body, tag).toBe('previous');
                  expect(origLinks, tag).toBe(1);
                } else {
                  expect(origLinks, tag).toBe(0);
                  if (r38Op === 'new') {
                    expect(errHead, tag).toBe('rejected');
                    expect(body, tag).toBeNull();
                  } else if (r38Op === 'existing') {
                    expect(errHead, tag).toBe('ok');
                    expect(body, tag).toBe('ours');
                  } else {
                    expect(errHead, tag).toBe('ok');
                    expect(body, tag).toBeNull();
                  }
                }

                if (r38Sc.startsWith('repeat')) {
                  expect(otherLinks, tag).toEqual([1, 1]);
                  if (r38Sc === 'repeatFFFD255') {
                    const allNames: string[] = [];
                    const collectNames = (d: string) => {
                      for (const ent of fs.readdirSync(d)) {
                        allNames.push(ent);
                        const fp = path.join(d, ent);
                        if (fs.lstatSync(fp).isDirectory()) {
                          collectNames(fp);
                        }
                      }
                    };
                    collectNames(dir);
                    const expectedPrefix = `${'\uFFFD'.repeat(79)}.evac-`;
                    expect(
                      allNames.some((n) => n.startsWith(expectedPrefix)),
                      `${tag} preserved valid U+FFFD prefix`
                    ).toBe(true);
                  }
                } else if (r38Sc === 'multi' || r38Sc === 'atSeal12') {
                  expect(otherLinks, tag).toEqual(Array(12).fill(1));
                  if (r38Sc === 'atSeal12') {
                    expect(innerSealCalls, `${tag} >=13 seal rounds`).toBeGreaterThanOrEqual(13);
                  }
                }
              } finally {
                for (const h of held) {
                  try {
                    fs.closeSync(h);
                  } catch {
                    // ignore
                  }
                }
              }
            };

            for (const sc of [
              'vanishForeign',
              'vanishForeign+stdoutNull',
              'vanishForeign+lostStatus',
              'vanishForeign+lostResult',
              'stdoutNull',
              'stdoutNullReplacement',
              'collisionGone',
              'collisionGone+stdoutNull',
              'collisionGone+lostStatus',
              'collisionGone+lostResult',
              'writeErrorFilename',
              'writeErrorFilename+lostStatus',
            ] as const) {
              for (const op of ['new', 'remove'] as const) {
                runR38Scenario(op, sc);
              }
            }
            for (const sc of [
              'sealOnce',
              'sealLost',
              'sealReplaceOutside',
              'sealReplaceInside',
              'innerOpenOnce',
              'vsubOpenOnce',
              'sealRecovery',
              'repeat242',
              'repeat243',
              'repeat255',
              'repeatFFFD255',
              'multi',
              'atSeal12',
            ] as const) {
              for (const op of ['new', 'existing', 'remove'] as const) {
                runR38Scenario(op, sc);
              }
            }

            // Round 40 & Round 41 regressions:
            // (k) Python `renameat2` fallback provenance across lost status / lost result (`fallbackReplacementSuccess`,
            //     `fallbackReplacementLostStatus`, `fallbackReplacementLostResult`, `fallbackOwnedLostStatus`,
            //     `fallbackOwnedLostResult`, `fallbackCollisionLostStatus` with collision injected at Python boundary);
            // (l) Multi-query kernel provenance preventing unnecessary Python retries after intra-directory relocation
            //     and newer publication (`relocatedAndNewerLostStatus`, `relocatedAndNewerLostResult`,
            //     `relocatedNoNewerLostStatus`, `relocatedNoNewerLostResult`);
            // (m) Continued identity after successful quarantine rename & exceptional owned-target restoration
            //     (`subAfterMoveInside`, `subAfterMoveOutside`, `subAfterMoveLostStatus`, `subAfterMoveLostResult`,
            //     `subAfterMoveStdoutNull`, `subAfterMoveReplacementInside`, `subAfterMoveReplacementOutside`,
            //     `subBeforeRestoreVault`, `vaultBlockedSubBeforeOwnedRestore`);
            // (n) Inner-creation via pinned outer descriptor (`replaceBeforeInnerCreate`) and atomic final
            //     outer-removal ownership (`replaceDuringFinalOuterUnlock`, `replaceBeforeFinalRetireReaddir`);
            // (o) File-backed subprocess event-loop continuation under Node 26 & Electron 40 across repeated
            //     `ENOENT` & `EACCES` watcher startup failures + unavailable-watcher substitution inside/outside quarantine.
            const runR40Scenario = (
              r40Op: 'new' | 'existing' | 'remove',
              r40Sc:
                | 'fallbackReplacementSuccess'
                | 'fallbackReplacementLostStatus'
                | 'fallbackReplacementLostResult'
                | 'fallbackOwnedLostStatus'
                | 'fallbackOwnedLostResult'
                | 'fallbackCollisionLostStatus'
                | 'preRenameDiagThenPythonSuccess'
                | 'relocatedAndNewerLostStatus'
                | 'relocatedAndNewerLostResult'
                | 'relocatedNoNewerLostStatus'
                | 'relocatedNoNewerLostResult'
                | 'subAfterMoveInside'
                | 'subAfterMoveOutside'
                | 'subAfterMoveLostStatus'
                | 'subAfterMoveLostResult'
                | 'subAfterMoveStdoutNull'
                | 'subAfterMoveReplacementInside'
                | 'subAfterMoveReplacementOutside'
                | 'subBeforeRestoreVault'
                | 'vaultBlockedSubBeforeOwnedRestore'
                | 'vaultBlockedNewerAfterRestore'
                | 'vaultBlockedNewerBeforeEvac'
                | 'vaultBlockedSubDirBeforeRestore'
                | 'vaultBlockedSubSymlinkBeforeRestore'
                | 'replaceBeforeInnerCreate'
                | 'replaceDuringFinalOuterUnlock'
                | 'replaceBeforeFinalRetireReaddir'
                | 'retireFinalBoundarySub'
            ) => {
              const base = fs.mkdtempSync(path.join(tmpRoot, `r40-${r40Op}-`));
              const dir = fs.mkdtempSync(path.join(base, 'meridian-visual-gate-ledger-'));
              fs.writeFileSync(
                path.join(dir, '.meridian-disposable-visual-gate'),
                'disposable-visual-gate\n',
                { mode: 0o600 }
              );
              const target = path.join(dir, 'sample.pdf');
              const durableRoots = [path.join(base, 'unused')];
              const held: number[] = [];
              const hold = (p: string, flags: fs.OpenMode = 'r'): number => {
                const n = fs.openSync(p, flags);
                held.push(n);
                return n;
              };
              const oPathDir = 0o10000000 | fs.constants.O_DIRECTORY;
              const pd = (n: number) => `/proc/self/fd/${n}`;
              const real = (n: number) => fs.readlinkSync(pd(n));
              const modeOf = (n: number) => (fs.fstatSync(n).mode & 0o777).toString(8);
              const nlinkOf = (n: number) => fs.fstatSync(n).nlink;

              let outer = -1;
              let inner = -1;
              let outerUnlockedOnce = false;
              const allInners: number[] = [];
              let foreignOuterFd = -1;
              let foreignOuterPath = '';
              let foreignOrigIno = -1;
              let relocatedSinkPath = '';
              let activeSinkRoot = '';
              let prevMeridianTmpDir: string | undefined;
              let tmpDirOverridden = false;
              let daemonOwnedSinks: Array<{ dev: number; outerIno: number; innerIno: number }> = [];
              let sinkInterventionConfirmed = false;
              let rd40Error: unknown = null;
              let foreignSubDirFd = -1;
              let subSymInjected = false;
              let old = -1;
              let repFd = -1;
              let newerFd = -1;
              const indepFds: number[] = [];
              let injections = 0;
              let pyFallbackCalls = 0;
              let errHead = 'ok';
              const events: string[] = [];

              if (r40Op !== 'new') {
                fs.writeFileSync(target, 'previous', { mode: 0o600 });
                old = hold(target);
              }

              const origMk40 = fs.mkdirSync.bind(fs);
              const origFc40 = fs.fchmodSync.bind(fs);
              const origCh40 = fs.chmodSync.bind(fs);
              const origRd40 = fs.readdirSync.bind(fs);

              const sample = () => {
                if (inner >= 0 && outer >= 0) {
                  events.push(`${modeOf(outer)}/${modeOf(inner)}`);
                }
              };
              const swapOuterWithEmptyForeign = (outerPathname: string) => {
                const movedAside = path.join(base, `moved-outer-${injections}`);
                fs.renameSync(outerPathname, movedAside);
                origMk40(outerPathname, { mode: 0o750 });
                origCh40(outerPathname, 0o750);
                foreignOuterPath = outerPathname;
                foreignOuterFd = hold(outerPathname, oPathDir);
                injections += 1;
              };

              const mk40 = vi.spyOn(fs, 'mkdirSync').mockImplementation(((
                p: fs.PathLike,
                ...args: unknown[]
              ) => {
                const pStr = String(p);
                if (
                  r40Sc === 'replaceBeforeInnerCreate' &&
                  injections === 0 &&
                  /\/(q(-[0-9a-f]+)?|stage)$/.test(pStr)
                ) {
                  const rawOuter = path.dirname(pStr);
                  const outerPath = /^\/proc\/self\/fd\/\d+$/.test(rawOuter)
                    ? fs.readlinkSync(rawOuter)
                    : rawOuter;
                  swapOuterWithEmptyForeign(outerPath);
                }
                const z = (origMk40 as (...a: unknown[]) => unknown)(p, ...args);
                if (/\/(q(-[0-9a-f]+)?|stage)$/.test(pStr)) {
                  const rawOuter = path.dirname(pStr);
                  const resolvedOuter = /^\/proc\/self\/fd\/\d+$/.test(rawOuter)
                    ? fs.readlinkSync(rawOuter)
                    : rawOuter;
                  outer = hold(resolvedOuter, oPathDir);
                  inner = hold(pStr, oPathDir);
                  allInners.push(inner);
                  sample();
                }
                return z as string | undefined;
              }) as typeof fs.mkdirSync);

              const fc40 = vi.spyOn(fs, 'fchmodSync').mockImplementation(((
                fd: number,
                m: fs.Mode
              ) => {
                const nm = real(fd);
                origFc40(fd, m);
                sample();
                if (
                  m === 0o700 &&
                  /\.vg-(airlock|qair|newclean)-[^/]+$/.test(nm) &&
                  path.dirname(nm) === dir
                ) {
                  outerUnlockedOnce = true;
                  if (r40Sc === 'replaceDuringFinalOuterUnlock' && injections === 0) {
                    swapOuterWithEmptyForeign(nm);
                  }
                }
              }) as typeof fs.fchmodSync);

              const rd40 = vi.spyOn(fs, 'readdirSync').mockImplementation(((
                p: fs.PathLike,
                ...rest: unknown[]
              ) => {
                const out = (origRd40 as (...a: unknown[]) => unknown)(p, ...rest);
                if (
                  (r40Sc === 'replaceBeforeFinalRetireReaddir' ||
                    r40Sc === 'retireFinalBoundarySub') &&
                  outerUnlockedOnce &&
                  injections === 0
                ) {
                  const pStr = String(p);
                  const nm = /^\/proc\/self\/fd\/\d+\/\.[^/]+\.vg-(airlock|qair|newclean)-[^/]+$/.test(
                    pStr
                  )
                    ? path.join(dir, path.basename(pStr))
                    : '';
                  if (nm && fs.existsSync(nm)) {
                    if (r40Sc === 'replaceBeforeFinalRetireReaddir') {
                      swapOuterWithEmptyForeign(nm);
                    } else {
                      try {
                        const sinkRoot = path.join(base, 'private-sinks');
                        origMk40(sinkRoot, { mode: 0o700 });
                        activeSinkRoot = sinkRoot;
                        prevMeridianTmpDir = process.env.MERIDIAN_TMP_DIR;
                        tmpDirOverridden = true;
                        shutdownPersistentRetireDaemonSync();
                        process.env.MERIDIAN_TMP_DIR = sinkRoot;
                        const warmDir = path.join(base, 'warmup-retire');
                        origMk40(warmDir, { mode: 0o700 });
                        const warmSt = fs.lstatSync(warmDir);
                        const baseDirFd = hold(
                          base,
                          fs.constants.O_RDONLY | fs.constants.O_DIRECTORY
                        );
                        const warmRes = retireOwnedEmptyDirectorySync(
                          baseDirFd,
                          'warmup-retire',
                          warmSt.dev,
                          warmSt.ino
                        );
                        expect(warmRes, 'retireFinalBoundarySub warmup').toBe('retired');
                        const newSinkName = (origRd40(sinkRoot) as string[]).find((n) =>
                          n.startsWith('.meridian-vgsink-')
                        );
                        if (newSinkName) {
                          const activeSinkPath = path.join(sinkRoot, newSinkName);
                          // Same-parent rename in `sinkRoot` succeeds on a `0o000` directory (no `..` parent update)!
                          relocatedSinkPath = path.join(
                            sinkRoot,
                            `.meridian-reloc-${process.pid}-${path.basename(base)}`
                          );
                          const foreignInit = path.join(base, 'foreign-final-boundary');
                          origMk40(foreignInit, { mode: 0o750 });
                          origCh40(foreignInit, 0o750);
                          foreignOuterFd = hold(foreignInit, oPathDir);
                          foreignOrigIno = fs.fstatSync(foreignOuterFd).ino;
                          fs.renameSync(activeSinkPath, relocatedSinkPath);
                          fs.renameSync(foreignInit, activeSinkPath);
                          foreignOuterPath = activeSinkPath;
                          sinkInterventionConfirmed =
                            fs.existsSync(relocatedSinkPath) &&
                            fs.lstatSync(activeSinkPath).ino === foreignOrigIno;
                          if (sinkInterventionConfirmed) {
                            injections += 1;
                          }
                        }
                      } catch (e) {
                        rd40Error = e;
                      }
                    }
                  }
                }
                return out as never;
              }) as typeof fs.readdirSync);

              const sp40 = vi.spyOn(cp, 'spawnSync').mockImplementation(((
                bin: string,
                a?: readonly string[],
                o?: unknown
              ) => {
                const argArr = Array.from(a ?? []).map(String);
                const stdio = (o as { stdio?: unknown[] } | undefined)?.stdio ?? [];
                const srcFd = stdio[3] as number | undefined;
                const dstFd = stdio[4] as number | undefined;
                const mv = bin.endsWith('/mv') && argArr.includes('-n');
                const pyRename =
                  bin.endsWith('/python3') &&
                  argArr.some((x) => x.includes('libc.renameat2(3,'));
                const dst =
                  mv
                    ? path.basename(argArr[argArr.length - 1] ?? '')
                    : pyRename
                      ? String(argArr[argArr.length - 1] ?? '')
                      : '';
                const src =
                  mv
                    ? path.basename(argArr[argArr.length - 2] ?? '')
                    : pyRename
                      ? String(argArr[argArr.length - 2] ?? '')
                      : '';
                const toQMv = mv && src === 'sample.pdf';
                const toQPy = pyRename && src === 'sample.pdf';
                const toVaultMv =
                  (mv || pyRename) &&
                  typeof dstFd === 'number' &&
                  real(dstFd).includes('/.vg-vsub-');
                const fromQToSampleMv =
                  mv &&
                  dst === 'sample.pdf' &&
                  typeof srcFd === 'number' &&
                  /\/(q(-[0-9a-f]+)?)$/.test(real(srcFd));
                const evacFromSampleToQMv =
                  mv &&
                  src === 'sample.pdf' &&
                  dst.includes('.sub-') &&
                  typeof dstFd === 'number' &&
                  /\/(q(-[0-9a-f]+)?)$/.test(real(dstFd));

                if (r40Sc.startsWith('vaultBlocked')) {
                  if (toVaultMv) {
                    injections += 1;
                    throw Object.assign(new Error('vault EIO'), { code: 'EIO' });
                  }
                  if (
                    (r40Sc === 'vaultBlockedSubBeforeOwnedRestore' ||
                      r40Sc === 'vaultBlockedNewerBeforeEvac') &&
                    fromQToSampleMv &&
                    indepFds.length === 0 &&
                    typeof srcFd === 'number'
                  ) {
                    // Substitute `q/<ownedEntry>` right before owned-target restoration moves it to `sample.pdf`!
                    const slotInQ = `${pd(srcFd)}/${src}`;
                    fs.renameSync(slotInQ, path.join(base, 'owned-moved-aside'));
                    fs.writeFileSync(slotInQ, 'independent', { flag: 'wx', mode: 0o600 });
                    indepFds.push(hold(slotInQ));
                    injections += 1;
                  }
                  if (
                    r40Sc === 'vaultBlockedNewerBeforeEvac' &&
                    evacFromSampleToQMv &&
                    newerFd < 0
                  ) {
                    const newerPath = path.join(base, 'newer-before-evac');
                    fs.writeFileSync(newerPath, 'newer', { mode: 0o600 });
                    fs.renameSync(newerPath, target);
                    newerFd = hold(target);
                    injections += 1;
                  }
                  if (
                    r40Sc === 'vaultBlockedNewerAfterRestore' &&
                    fromQToSampleMv &&
                    newerFd < 0
                  ) {
                    const mvResAfter = origSpawnSync(bin, a as never, o as never);
                    const newerPath = path.join(base, 'newer-after-restore');
                    fs.writeFileSync(newerPath, 'newer', { mode: 0o600 });
                    fs.renameSync(newerPath, target);
                    newerFd = hold(target);
                    injections += 1;
                    return mvResAfter;
                  }
                  if (
                    r40Sc === 'vaultBlockedSubDirBeforeRestore' &&
                    fromQToSampleMv &&
                    foreignSubDirFd < 0 &&
                    typeof srcFd === 'number'
                  ) {
                    const slotInQ = `${pd(srcFd)}/${src}`;
                    fs.renameSync(slotInQ, path.join(base, 'owned-moved-aside-dir'));
                    origMk40(slotInQ, { mode: 0o750 });
                    origCh40(slotInQ, 0o750);
                    foreignSubDirFd = hold(slotInQ, oPathDir);
                    injections += 1;
                  }
                  if (
                    r40Sc === 'vaultBlockedSubSymlinkBeforeRestore' &&
                    fromQToSampleMv &&
                    !subSymInjected &&
                    typeof srcFd === 'number'
                  ) {
                    const slotInQ = `${pd(srcFd)}/${src}`;
                    fs.renameSync(slotInQ, path.join(base, 'owned-moved-aside-sym'));
                    fs.symlinkSync('dangling-nonexistent-target', slotInQ);
                    subSymInjected = true;
                    injections += 1;
                  }
                }

                if (toQMv && r40Sc === 'preRenameDiagThenPythonSuccess') {
                  injections += 1;
                  return {
                    pid: 1,
                    output: [
                      '',
                      '',
                      `mv: cannot move '/proc/self/fd/3/${src}' to '/proc/self/fd/4/${dst}': Permission denied\n`,
                    ],
                    stdout: '',
                    stderr: `mv: cannot move '/proc/self/fd/3/${src}' to '/proc/self/fd/4/${dst}': Permission denied\n`,
                    status: 1,
                    signal: null,
                  } as unknown as ReturnType<typeof cp.spawnSync>;
                }

                if (toQMv && r40Sc.startsWith('relocated')) {
                  if (repFd < 0) {
                    const repPath = path.join(base, 'rep-reloc');
                    fs.writeFileSync(repPath, 'concurrent', { mode: 0o600 });
                    fs.renameSync(repPath, target);
                    repFd = hold(target);
                  }
                  const mvOut = origSpawnSync(bin, a as never, o as never);
                  if (typeof dstFd === 'number') {
                    // Relocate `q/<dst>` to `q/.relocated-aside` so `q/<dst>` is now EMPTY!
                    const child = origSpawnSync(
                      '/usr/bin/python3',
                      [
                        '-c',
                        'import os,sys; os.rename(sys.argv[1], ".relocated-aside", src_dir_fd=3, dst_dir_fd=3)',
                        dst,
                      ],
                      { stdio: ['ignore', 'pipe', 'pipe', inner] } as never
                    );
                    if (child.status !== 0) {
                      throw new Error(`reloc python failed: ${String(child.stderr)}`);
                    }
                    if (r40Sc.startsWith('relocatedAndNewer')) {
                      const newerPath = path.join(base, 'newer-pub');
                      fs.writeFileSync(newerPath, 'newer', { mode: 0o600 });
                      fs.renameSync(newerPath, target);
                      newerFd = hold(target);
                    }
                    injections += 1;
                  }
                  if (r40Sc.endsWith('LostStatus')) {
                    throw Object.assign(new Error('mv lost status'), { code: 'EIO' });
                  }
                  return {
                    ...mvOut,
                    status: null,
                    signal: 'SIGKILL',
                    stdout: '',
                  } as unknown as ReturnType<typeof cp.spawnSync>;
                }

                if (toQMv && r40Sc.startsWith('fallback')) {
                  if (r40Sc.includes('Replacement') && repFd < 0) {
                    const repPath = path.join(base, 'rep');
                    fs.writeFileSync(repPath, 'concurrent', { mode: 0o600 });
                    fs.renameSync(repPath, target);
                    repFd = hold(target);
                  }
                  injections += 1;
                  throw Object.assign(new Error('mv ENOENT'), { code: 'ENOENT' });
                }

                if (toQPy) {
                  pyFallbackCalls += 1;
                }

                if (toQPy && r40Sc.startsWith('fallback')) {
                  if (
                    r40Sc === 'fallbackCollisionLostStatus' &&
                    indepFds.length === 0 &&
                    typeof dstFd === 'number'
                  ) {
                    const slotP = `${pd(dstFd)}/${dst}`;
                    fs.writeFileSync(slotP, 'independent', { flag: 'wx', mode: 0o600 });
                    indepFds.push(hold(slotP));
                    fs.renameSync(target, path.join(dir, 'moved-aside-src'));
                  }
                  const pyOut = origSpawnSync(bin, a as never, o as never);
                  if (r40Sc.endsWith('LostStatus')) {
                    injections += 1;
                    throw Object.assign(new Error('py EIO'), { code: 'EIO' });
                  }
                  if (r40Sc.endsWith('LostResult')) {
                    injections += 1;
                    return {
                      ...pyOut,
                      status: null,
                      signal: 'SIGKILL',
                    } as unknown as ReturnType<typeof cp.spawnSync>;
                  }
                  return pyOut;
                }

                if (toQMv && r40Sc.startsWith('sub')) {
                  if ((r40Sc.includes('Replacement') || r40Sc === 'subBeforeRestoreVault') && repFd < 0) {
                    const repPath = path.join(base, 'rep-sub');
                    fs.writeFileSync(repPath, 'concurrent', { mode: 0o600 });
                    fs.renameSync(repPath, target);
                    repFd = hold(target);
                  }
                  let execOpts = o;
                  if (r40Sc === 'subAfterMoveStdoutNull') {
                    const altStdio = [...stdio];
                    altStdio[1] = 'ignore';
                    execOpts = { ...(o as Record<string, unknown>), stdio: altStdio };
                  }
                  const mvOut = origSpawnSync(bin, a as never, execOpts as never);
                  if (r40Sc !== 'subBeforeRestoreVault' && typeof dstFd === 'number' && indepFds.length === 0) {
                    const moveInside =
                      r40Sc === 'subAfterMoveInside' || r40Sc === 'subAfterMoveReplacementInside';
                    const asideDest = moveInside
                      ? '.moved-aside-in-q'
                      : path.join(base, 'moved-aside-outside-q');
                    const child = origSpawnSync(
                      '/usr/bin/python3',
                      [
                        '-c',
                        moveInside
                          ? 'import os,sys; os.rename(sys.argv[1], sys.argv[2], src_dir_fd=3, dst_dir_fd=3); f=os.open(sys.argv[1], os.O_CREAT|os.O_EXCL|os.O_WRONLY, 0o600, dir_fd=3); os.write(f, b"independent"); os.close(f)'
                          : 'import os,sys; os.rename(sys.argv[1], sys.argv[2], src_dir_fd=3); f=os.open(sys.argv[1], os.O_CREAT|os.O_EXCL|os.O_WRONLY, 0o600, dir_fd=3); os.write(f, b"independent"); os.close(f)',
                        dst,
                        asideDest,
                      ],
                      { stdio: ['ignore', 'pipe', 'pipe', inner] } as never
                    );
                    if (child.status !== 0) {
                      throw new Error(`sub python failed: ${String(child.stderr)}`);
                    }
                    indepFds.push(hold(`${pd(dstFd)}/${dst}`));
                    injections += 1;
                  }
                  if (r40Sc === 'subAfterMoveLostStatus') {
                    injections += 1;
                    throw Object.assign(new Error('mv lost status'), { code: 'EIO' });
                  }
                  if (r40Sc === 'subAfterMoveLostResult') {
                    injections += 1;
                    return {
                      ...mvOut,
                      status: null,
                      signal: 'SIGKILL',
                      stdout: '',
                    } as unknown as ReturnType<typeof cp.spawnSync>;
                  }
                  return mvOut;
                }

                if (
                  mv &&
                  r40Sc === 'subBeforeRestoreVault' &&
                  typeof srcFd === 'number' &&
                  typeof dstFd === 'number' &&
                  real(dstFd).includes('/.vg-vsub-') &&
                  indepFds.length === 0
                ) {
                  // Substitute `srcFd/src` (`q/<slot>`) right before `restoreVerifiedDisplacedEntrySync` moves it into `vsub`!
                  const slotInQ = `${pd(srcFd)}/${src}`;
                  fs.renameSync(slotInQ, path.join(base, 'displaced-moved-out'));
                  fs.writeFileSync(slotInQ, 'independent', { flag: 'wx', mode: 0o600 });
                  indepFds.push(hold(slotInQ));
                  injections += 1;
                }

                const r = origSpawnSync(bin, a as never, o as never);
                if (bin.endsWith('/ln') && r40Op === 'new') {
                  old = hold(target);
                  throw new Error('rejected');
                }
                return r;
              }) as typeof cp.spawnSync);

              try {
                if (r40Op === 'remove') {
                  removeDisposableVisualGateFixtureFileSync({
                    targetPath: target,
                    disposableRootDir: dir,
                    durableRoots,
                  });
                } else {
                  writeDisposableVisualGateFixtureFileSync({
                    targetPath: target,
                    content: 'ours',
                    disposableRootDir: dir,
                    durableRoots,
                  });
                }
              } catch (e) {
                errHead = (e instanceof Error ? e.message : String(e)).split(' at ')[0]!;
              } finally {
                sp40.mockRestore();
                rd40.mockRestore();
                fc40.mockRestore();
                mk40.mockRestore();
                if (r40Sc === 'retireFinalBoundarySub') {
                  // Shut down the persistent retirement daemon BEFORE asserting `foreignOuterFd` so daemon exit cleanup
                  // is also proven never to remove the substituted foreign directory!
                  daemonOwnedSinks = shutdownPersistentRetireDaemonSync();
                  if (tmpDirOverridden) {
                    if (prevMeridianTmpDir === undefined) {
                      delete process.env.MERIDIAN_TMP_DIR;
                    } else {
                      process.env.MERIDIAN_TMP_DIR = prevMeridianTmpDir;
                    }
                  }
                }
              }

              try {
                const tag = `${r40Op}:${r40Sc}`;
                expect(rd40Error, `${tag} rd40 hook error`).toBeNull();
                expect(injections, `${tag} fault fired`).toBeGreaterThan(0);
                expect(events.includes('700/700'), `${tag} zero 700/700`).toBe(false);
                expect(allInners.length, tag).toBeGreaterThan(0);
                for (const infd of allInners) {
                  expect(nlinkOf(infd), `${tag} inner retired`).toBe(0);
                }

                if (r40Sc.startsWith('fallback') || r40Sc === 'preRenameDiagThenPythonSuccess') {
                  expect(pyFallbackCalls, `${tag} invoked python fallback`).toBeGreaterThan(0);
                  if (r40Sc === 'preRenameDiagThenPythonSuccess') {
                    expect(pyFallbackCalls, `${tag} single python fallback`).toBe(1);
                  }
                }
                if (r40Sc.startsWith('relocated')) {
                  expect(pyFallbackCalls, `${tag} no python retry after mv moved`).toBe(0);
                }

                if (foreignOuterFd >= 0) {
                  expect(nlinkOf(foreignOuterFd), `${tag} foreign dir intact`).toBe(2);
                  expect(modeOf(foreignOuterFd), `${tag} foreign dir mode`).toBe('750');
                  if (fs.existsSync(foreignOuterPath)) {
                    expect(fs.readdirSync(foreignOuterPath), `${tag} foreign dir empty`).toEqual(
                      []
                    );
                  }
                }
                if (r40Sc === 'retireFinalBoundarySub') {
                  expect(sinkInterventionConfirmed, `${tag} intervention confirmed`).toBe(true);
                  expect(nlinkOf(outer), `${tag} owned airlock outer retired`).toBe(0);
                  expect(
                    fs.readdirSync(dir).filter((n) => /\.vg-(airlock|qair|newclean)-/.test(n)),
                    `${tag} zero unretired airlock dirs`
                  ).toEqual([]);
                  expect(daemonOwnedSinks.length, `${tag} verified daemon sinks`).toBe(2);
                  const ownedSinkMap = new Map<string, number>(
                    daemonOwnedSinks.map((rec) => [`${rec.dev}:${rec.outerIno}`, rec.innerIno])
                  );
                  const sinkParentFd = hold(
                    activeSinkRoot,
                    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY
                  );
                  const removeVerifiedOwnedSink = (sinkLeafName: string): boolean => {
                    if (!sinkLeafName) return false;
                    let outerPathFd = -1;
                    let outerDirFd = -1;
                    try {
                      try {
                        outerPathFd = fs.openSync(
                          `/proc/self/fd/${sinkParentFd}/${sinkLeafName}`,
                          oPathDir | fs.constants.O_NOFOLLOW
                        );
                      } catch {
                        return false;
                      }
                      const ost = fs.statSync(`/proc/self/fd/${outerPathFd}`);
                      const expInnerIno = ownedSinkMap.get(`${ost.dev}:${ost.ino}`);
                      if (
                        expInnerIno === undefined ||
                        ost.isSymbolicLink() ||
                        !ost.isDirectory()
                      ) {
                        return false;
                      }
                      expect(
                        (ost.mode & 0o777).toString(8),
                        `${tag} preserved sink sealed`
                      ).toBe('0');
                      fs.chmodSync(`/proc/self/fd/${outerPathFd}`, 0o700);
                      outerDirFd = fs.openSync(
                        `/proc/self/fd/${outerPathFd}`,
                        fs.constants.O_RDONLY | fs.constants.O_DIRECTORY
                      );
                      fs.closeSync(outerPathFd);
                      outerPathFd = -1;
                      const outerFdSt = fs.fstatSync(outerDirFd);
                      if (
                        !outerFdSt.isDirectory() ||
                        outerFdSt.dev !== ost.dev ||
                        outerFdSt.ino !== ost.ino
                      ) {
                        return false;
                      }
                      for (const childEnt of fs.readdirSync(`/proc/self/fd/${outerDirFd}`)) {
                        let innerPathFd = -1;
                        let matchedInner = false;
                        try {
                          innerPathFd = fs.openSync(
                            `/proc/self/fd/${outerDirFd}/${childEnt}`,
                            oPathDir | fs.constants.O_NOFOLLOW
                          );
                          const cst = fs.statSync(`/proc/self/fd/${innerPathFd}`);
                          if (
                            !cst.isSymbolicLink() &&
                            cst.isDirectory() &&
                            cst.dev === ost.dev &&
                            cst.ino === expInnerIno
                          ) {
                            fs.chmodSync(`/proc/self/fd/${innerPathFd}`, 0o700);
                            matchedInner = true;
                          }
                        } catch {
                          matchedInner = false;
                        } finally {
                          if (innerPathFd >= 0) {
                            fs.closeSync(innerPathFd);
                          }
                        }
                        if (matchedInner) {
                          retireOwnedEmptyDirectorySync(outerDirFd, childEnt, ost.dev, expInnerIno);
                        }
                      }
                      fs.closeSync(outerDirFd);
                      outerDirFd = -1;
                      return (
                        retireOwnedEmptyDirectorySync(
                          sinkParentFd,
                          sinkLeafName,
                          ost.dev,
                          ost.ino
                        ) === 'retired'
                      );
                    } finally {
                      if (outerDirFd >= 0) {
                        try {
                          fs.closeSync(outerDirFd);
                        } catch {
                          // ignore
                        }
                      }
                      if (outerPathFd >= 0) {
                        try {
                          fs.closeSync(outerPathFd);
                        } catch {
                          // ignore
                        }
                      }
                    }
                  };
                  expect(
                    removeVerifiedOwnedSink(path.basename(foreignOuterPath)),
                    `${tag} cleanup refuses unowned foreign path`
                  ).toBe(false);
                  expect(
                    removeVerifiedOwnedSink(path.basename(relocatedSinkPath)),
                    `${tag} relocated warmup sink cleaned by verified inode`
                  ).toBe(true);
                  let cleanedReplacementSinks = 0;
                  if (activeSinkRoot && fs.existsSync(activeSinkRoot)) {
                    for (const sName of fs.readdirSync(activeSinkRoot)) {
                      if (removeVerifiedOwnedSink(sName)) {
                        cleanedReplacementSinks += 1;
                      }
                    }
                  }
                  expect(
                    cleanedReplacementSinks,
                    `${tag} replacement sink cleaned by verified inode`
                  ).toBe(1);
                  if (foreignOuterPath) {
                    retireOwnedEmptyDirectorySync(
                      sinkParentFd,
                      path.basename(foreignOuterPath),
                      fs.fstatSync(foreignOuterFd).dev,
                      foreignOrigIno
                    );
                  }
                  shutdownPersistentRetireDaemonSync();
                }

                if (r40Sc === 'vaultBlockedSubSymlinkBeforeRestore') {
                  // Verify the substituted symlink was preserved in recovery storage (never unlinked and never left at `sample.pdf`),
                  // then remove the test-injected symlink so `verifyCanonicalDisposableVisualGateDir` confirms clean directory modes!
                  let foundPreservedSym = false;
                  for (const topEnt of fs.readdirSync(dir)) {
                    if (!topEnt.includes('.vg-qair-')) continue;
                    const qRecDir = path.join(dir, topEnt, 'q');
                    if (!fs.existsSync(qRecDir)) continue;
                    for (const qEnt of fs.readdirSync(qRecDir)) {
                      const qFull = path.join(qRecDir, qEnt);
                      const qLst = fs.lstatSync(qFull);
                      if (qLst.isSymbolicLink()) {
                        expect(fs.readlinkSync(qFull), tag).toBe('dangling-nonexistent-target');
                        foundPreservedSym = true;
                        fs.unlinkSync(qFull);
                      }
                    }
                  }
                  expect(foundPreservedSym, `${tag} preserved substituted symlink`).toBe(true);
                }

                const ck = verifyCanonicalDisposableVisualGateDir({
                  candidateDir: dir,
                  durableRoots,
                });
                expect(ck.ok, `${tag} ${ck.reason ?? ''}`).toBe(true);

                let targetLstat: fs.Stats | null = null;
                try {
                  targetLstat = fs.lstatSync(target);
                } catch {
                  targetLstat = null;
                }
                const body =
                  targetLstat && !targetLstat.isSymbolicLink() && targetLstat.isFile()
                    ? fs.readFileSync(target, 'utf8')
                    : null;
                const origLinks = nlinkOf(old);
                const indepLinks = indepFds.map(nlinkOf);

                // Independent slot substitutes MUST NEVER become published at `sample.pdf`!
                expect(body, `${tag} never publishes independent`).not.toBe('independent');

                if (r40Sc.startsWith('fallbackReplacement')) {
                  expect(body, tag).toBe('concurrent');
                  expect(origLinks, tag).toBe(0);
                  expect(nlinkOf(repFd), tag).toBe(1);
                  expect(errHead, tag).toBe(
                    r40Op === 'new' ? 'rejected' : 'Fixture target changed identity before unlink'
                  );
                } else if (r40Sc === 'preRenameDiagThenPythonSuccess') {
                  expect(targetLstat, tag).toBeNull();
                  expect(body, tag).toBeNull();
                  expect(origLinks, tag).toBe(0);
                  expect(errHead, tag).toBe(r40Op === 'new' ? 'rejected' : 'ok');
                } else if (r40Sc.startsWith('relocatedAndNewer')) {
                  expect(body, tag).toBe('newer');
                  expect(origLinks, tag).toBe(0);
                  expect(nlinkOf(repFd), tag).toBe(1);
                  expect(nlinkOf(newerFd), tag).toBe(1);
                  expect(errHead, tag).toBe(
                    r40Op === 'new' ? 'rejected' : 'Fixture target changed identity before unlink'
                  );
                } else if (r40Sc.startsWith('relocatedNoNewer')) {
                  expect(body, tag).toBe('concurrent');
                  expect(origLinks, tag).toBe(0);
                  expect(nlinkOf(repFd), tag).toBe(1);
                  expect(errHead, tag).toBe(
                    r40Op === 'new' ? 'rejected' : 'Fixture target changed identity before unlink'
                  );
                } else if (r40Sc === 'fallbackOwnedLostStatus' || r40Sc === 'fallbackOwnedLostResult') {
                  expect(body, tag).toBeNull();
                  expect(origLinks, tag).toBe(0);
                  expect(errHead, tag).toBe(r40Op === 'new' ? 'rejected' : 'ok');
                } else if (r40Sc === 'fallbackCollisionLostStatus') {
                  expect(body, tag).toBeNull();
                  expect(origLinks, tag).toBe(1);
                  expect(indepLinks, tag).toEqual([1]);
                  expect(errHead, tag).toBe(r40Op === 'new' ? 'rejected' : 'ok');
                } else if (r40Sc === 'vaultBlockedSubBeforeOwnedRestore') {
                  expect(targetLstat, tag).toBeNull();
                  expect(body, tag).toBeNull();
                  expect(origLinks, tag).toBe(1);
                  expect(indepLinks, tag).toEqual([1]);
                  expect(errHead, tag).toBe('Quarantine unlink failed');
                } else if (r40Sc === 'vaultBlockedNewerAfterRestore') {
                  expect(body, tag).toBe('newer');
                  expect(nlinkOf(newerFd), tag).toBe(1);
                  expect(origLinks, tag).toBe(0);
                  expect(errHead, tag).toBe('Quarantine unlink failed');
                } else if (r40Sc === 'vaultBlockedNewerBeforeEvac') {
                  expect(body, tag).toBe('newer');
                  expect(nlinkOf(newerFd), tag).toBe(1);
                  expect(origLinks, tag).toBe(1);
                  expect(errHead, tag).toBe('Quarantine unlink failed');
                } else if (r40Sc === 'vaultBlockedSubDirBeforeRestore') {
                  expect(targetLstat, tag).toBeNull();
                  expect(origLinks, tag).toBe(1);
                  expect(nlinkOf(foreignSubDirFd), tag).toBe(2);
                  expect(errHead, tag).toBe('Quarantine unlink failed');
                } else if (r40Sc === 'vaultBlockedSubSymlinkBeforeRestore') {
                  expect(targetLstat, tag).toBeNull();
                  expect(origLinks, tag).toBe(1);
                  expect(errHead, tag).toBe('Quarantine unlink failed');
                } else if (r40Sc === 'subAfterMoveInside') {
                  expect(body, tag).toBeNull();
                  expect(origLinks, tag).toBe(0);
                  expect(indepLinks, tag).toEqual([1]);
                  expect(errHead, tag).toBe(r40Op === 'new' ? 'rejected' : 'ok');
                } else if (
                  r40Sc === 'subAfterMoveOutside' ||
                  r40Sc === 'subAfterMoveLostStatus' ||
                  r40Sc === 'subAfterMoveLostResult' ||
                  r40Sc === 'subAfterMoveStdoutNull'
                ) {
                  expect(body, tag).toBeNull();
                  expect(origLinks, tag).toBe(1);
                  expect(indepLinks, tag).toEqual([1]);
                  if (r40Op === 'new') {
                    expect(errHead, tag).toBe('rejected');
                  } else {
                    expect(errHead, tag).not.toBe('ok');
                  }
                } else if (r40Sc === 'subAfterMoveReplacementInside') {
                  expect(body, tag).toBe('concurrent');
                  expect(origLinks, tag).toBe(0);
                  expect(nlinkOf(repFd), tag).toBe(1);
                  expect(indepLinks, tag).toEqual([1]);
                } else if (
                  r40Sc === 'subAfterMoveReplacementOutside' ||
                  r40Sc === 'subBeforeRestoreVault'
                ) {
                  expect(body, tag).toBeNull();
                  expect(origLinks, tag).toBe(0);
                  expect(nlinkOf(repFd), tag).toBe(1);
                  expect(indepLinks, tag).toEqual([1]);
                } else if (r40Sc === 'replaceBeforeInnerCreate' && r40Op !== 'new') {
                  expect(body, tag).toBe('previous');
                  expect(origLinks, tag).toBe(1);
                  expect(errHead, tag).not.toBe('ok');
                } else {
                  expect(origLinks, tag).toBe(0);
                  if (r40Op === 'new') {
                    expect(errHead, tag).toBe('rejected');
                    expect(body, tag).toBeNull();
                  } else if (r40Op === 'existing') {
                    expect(errHead, tag).toBe('ok');
                    expect(body, tag).toBe('ours');
                  } else {
                    expect(errHead, tag).toBe('ok');
                    expect(body, tag).toBeNull();
                  }
                }
              } finally {
                for (const h of held) {
                  try {
                    fs.closeSync(h);
                  } catch {
                    // ignore
                  }
                }
              }
            };

            for (const sc of [
              'fallbackReplacementSuccess',
              'fallbackReplacementLostStatus',
              'fallbackReplacementLostResult',
              'fallbackOwnedLostStatus',
              'fallbackOwnedLostResult',
              'fallbackCollisionLostStatus',
              'preRenameDiagThenPythonSuccess',
              'relocatedAndNewerLostStatus',
              'relocatedAndNewerLostResult',
              'relocatedNoNewerLostStatus',
              'relocatedNoNewerLostResult',
              'subAfterMoveInside',
              'subAfterMoveOutside',
              'subAfterMoveLostStatus',
              'subAfterMoveLostResult',
              'subAfterMoveStdoutNull',
              'subAfterMoveReplacementInside',
              'subAfterMoveReplacementOutside',
              'subBeforeRestoreVault',
            ] as const) {
              for (const op of ['new', 'remove'] as const) {
                runR40Scenario(op, sc);
              }
            }

            for (const sc of [
              'vaultBlockedSubBeforeOwnedRestore',
              'vaultBlockedNewerAfterRestore',
              'vaultBlockedNewerBeforeEvac',
              'vaultBlockedSubDirBeforeRestore',
              'vaultBlockedSubSymlinkBeforeRestore',
            ] as const) {
              runR40Scenario('remove', sc);
            }

            for (const sc of [
              'replaceBeforeInnerCreate',
              'replaceDuringFinalOuterUnlock',
              'replaceBeforeFinalRetireReaddir',
              'retireFinalBoundarySub',
            ] as const) {
              for (const op of ['new', 'existing', 'remove'] as const) {
                runR40Scenario(op, sc);
              }
            }

            // Subprocess event-loop continuation & unavailable-watcher ownership safety across repeated
            // `ENOENT` and `EACCES` watcher startup failures under both Node 26 and Electron 40
            // (using file-backed output capture so read-only bwrap sandboxes never drop pipe stdout)!
            {
              const nonExecBin = path.join(tmpRoot, 'non-executable-watcher-bin');
              fs.writeFileSync(nonExecBin, '#!/bin/sh\nexit 0\n', { mode: 0o600 });
              for (const errKind of ['ENOENT', 'EACCES'] as const) {
                const badBin =
                  errKind === 'ENOENT' ? '/nonexistent-meridian-python3-watcher' : nonExecBin;
                const runtimes: Array<{ label: string; bin: string; env: NodeJS.ProcessEnv }> = [
                  { label: 'node', bin: process.execPath, env: { ...process.env } },
                ];
                if (fs.existsSync('/usr/lib/electron40/electron')) {
                  const elEnv: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
                  delete elEnv.NODE_OPTIONS;
                  runtimes.push({
                    label: 'electron40',
                    bin: '/usr/lib/electron40/electron',
                    env: elEnv,
                  });
                }
                for (const rt of runtimes) {
                  const subRoot = fs.mkdtempSync(
                    path.join(tmpRoot, `watcher-${errKind}-${rt.label}-`)
                  );
                  const outFile = path.join(subRoot, 'result.json');
                  const watcherFailScript = `
                    import cp from 'node:child_process';
                    import fs from 'node:fs';
                    import path from 'node:path';
                    const origSpawn = cp.spawn.bind(cp);
                    const origSpawnSync = cp.spawnSync.bind(cp);
                    cp.spawn = ((cmd, args, opts) => {
                      if (String(cmd).endsWith('/python3')) {
                        return origSpawn(${JSON.stringify(badBin)}, args, opts);
                      }
                      return origSpawn(cmd, args, opts);
                    });
                    const mod = await import(${JSON.stringify(
                      path.resolve(process.cwd(), 'dist-electron/shared/visual-gate-policy.js')
                    )});
                    const root = ${JSON.stringify(subRoot)};
                    const dur = [path.join(root, 'unused')];
                    // 1. Three repeated write/overwrite/remove rounds with intervening event-loop ticks!
                    const disp = fs.mkdtempSync(path.join(root, 'meridian-visual-gate-ledger-'));
                    fs.writeFileSync(path.join(disp, '.meridian-disposable-visual-gate'), 'disposable-visual-gate\\n', { mode: 0o600 });
                    const target = path.join(disp, 'sample.pdf');
                    for (let i = 0; i < 3; i++) {
                      mod.writeDisposableVisualGateFixtureFileSync({ targetPath: target, content: 'v1-' + i, disposableRootDir: disp, durableRoots: dur });
                      await new Promise((r) => setImmediate(r));
                      mod.writeDisposableVisualGateFixtureFileSync({ targetPath: target, content: 'v2-' + i, disposableRootDir: disp, durableRoots: dur });
                      await new Promise((r) => setTimeout(r, 8));
                      mod.removeDisposableVisualGateFixtureFileSync({ targetPath: target, disposableRootDir: disp, durableRoots: dur });
                      await new Promise((r) => setImmediate(r));
                    }
                    // 2. Unavailable watcher + substitution inside & outside quarantine across new & remove
                    //    (verifying substitution count AND owned/independent inode link counts):
                    const publishedIndep = [];
                    const subChecks = [];
                    let subCount = 0;
                    for (const inside of [true, false]) {
                      for (const op of ['new', 'remove']) {
                        const d2 = fs.mkdtempSync(path.join(root, 'meridian-visual-gate-ledger-'));
                        fs.writeFileSync(path.join(d2, '.meridian-disposable-visual-gate'), 'disposable-visual-gate\\n', { mode: 0o600 });
                        const t2 = path.join(d2, 'sample.pdf');
                        let ownedFd = -1;
                        let indepFd = -1;
                        if (op === 'remove') {
                          fs.writeFileSync(t2, 'prev', { mode: 0o600 });
                          ownedFd = fs.openSync(t2, fs.constants.O_RDONLY);
                        }
                        let didSub = false;
                        cp.spawnSync = ((bin, a, o) => {
                          const arr = Array.from(a ?? []).map(String);
                          const st = o?.stdio ?? [];
                          const dfd = st[4];
                          const isToQMove =
                            ((String(bin).endsWith('/mv') && arr.includes('-n')) ||
                              (String(bin).endsWith('/python3') &&
                                arr.some((x) => x.includes('libc.renameat2(3,')))) &&
                            path.basename(arr[arr.length - 2] ?? '') === 'sample.pdf';
                          const res = origSpawnSync(bin, a, o);
                          if (op === 'new' && String(bin).endsWith('/ln')) {
                            ownedFd = fs.openSync(t2, fs.constants.O_RDONLY);
                            throw new Error('rej');
                          }
                          if (!didSub && isToQMove && typeof dfd === 'number') {
                            didSub = true;
                            subCount += 1;
                            const slot = '/proc/self/fd/' + dfd + '/' + path.basename(arr[arr.length - 1]);
                            const aside = inside ? '/proc/self/fd/' + dfd + '/.aside' : path.join(root, 'out-' + op + '-' + inside);
                            fs.renameSync(slot, aside);
                            fs.writeFileSync(slot, 'independent', { flag: 'wx', mode: 0o600 });
                            indepFd = fs.openSync(slot, fs.constants.O_RDONLY);
                          }
                          return res;
                        });
                        try {
                          if (op === 'remove') {
                            mod.removeDisposableVisualGateFixtureFileSync({ targetPath: t2, disposableRootDir: d2, durableRoots: dur });
                          } else {
                            mod.writeDisposableVisualGateFixtureFileSync({ targetPath: t2, content: 'ours', disposableRootDir: d2, durableRoots: dur });
                          }
                        } catch {
                          // expected rejection
                        } finally {
                          cp.spawnSync = origSpawnSync;
                        }
                        if (fs.existsSync(t2) && fs.readFileSync(t2, 'utf8') === 'independent') {
                          publishedIndep.push(op + ':' + inside);
                        }
                        const ownedNlink = ownedFd >= 0 ? fs.fstatSync(ownedFd).nlink : -1;
                        const indepNlink = indepFd >= 0 ? fs.fstatSync(indepFd).nlink : -1;
                        if (ownedFd >= 0) fs.closeSync(ownedFd);
                        if (indepFd >= 0) fs.closeSync(indepFd);
                        subChecks.push({ key: op + ':' + inside, ownedNlink, indepNlink });
                      }
                    }
                    // 3. Unavailable watcher + mv moved + intra-quarantine relocation + newer publication + lost GNU status/result:
                    const unavailRelocChecks = [];
                    for (const op of ['new', 'remove']) {
                      for (const loss of ['lostStatus', 'lostResult']) {
                        const d3 = fs.mkdtempSync(path.join(root, 'meridian-visual-gate-ledger-'));
                        fs.writeFileSync(path.join(d3, '.meridian-disposable-visual-gate'), 'disposable-visual-gate\\n', { mode: 0o600 });
                        const t3 = path.join(d3, 'sample.pdf');
                        let ownedFd = -1;
                        let newerFd = -1;
                        let pyRetries = 0;
                        if (op === 'remove') {
                          fs.writeFileSync(t3, 'prev', { mode: 0o600 });
                          ownedFd = fs.openSync(t3, fs.constants.O_RDONLY);
                        }
                        let didMove = false;
                        cp.spawnSync = ((bin, a, o) => {
                          const arr = Array.from(a ?? []).map(String);
                          const st = o?.stdio ?? [];
                          const dfd = st[4];
                          const isToQPy =
                            String(bin).endsWith('/python3') &&
                            arr.some((x) => x.includes('libc.renameat2(3,')) &&
                            arr[arr.length - 2] === 'sample.pdf';
                          const isToQMv =
                            String(bin).endsWith('/mv') &&
                            arr.includes('-n') &&
                            path.basename(arr[arr.length - 2] ?? '') === 'sample.pdf';
                          if (didMove && isToQPy) {
                            pyRetries += 1;
                          }
                          if (!didMove && (isToQMv || isToQPy) && typeof dfd === 'number') {
                            didMove = true;
                            const mvRes = origSpawnSync(bin, a, o);
                            const slot = '/proc/self/fd/' + dfd + '/' + path.basename(arr[arr.length - 1]);
                            fs.renameSync(slot, '/proc/self/fd/' + dfd + '/.reloc-aside');
                            const newerTmp = path.join(root, 'newer-' + op + '-' + loss);
                            fs.writeFileSync(newerTmp, 'newer', { mode: 0o600 });
                            fs.renameSync(newerTmp, t3);
                            newerFd = fs.openSync(t3, fs.constants.O_RDONLY);
                            if (loss === 'lostStatus') {
                              throw Object.assign(new Error('mv EIO'), { code: 'EIO' });
                            }
                            return { ...mvRes, status: null, signal: 'SIGKILL', stdout: '' };
                          }
                          const res = origSpawnSync(bin, a, o);
                          if (op === 'new' && String(bin).endsWith('/ln')) {
                            ownedFd = fs.openSync(t3, fs.constants.O_RDONLY);
                            throw new Error('rej');
                          }
                          return res;
                        });
                        try {
                          if (op === 'remove') {
                            mod.removeDisposableVisualGateFixtureFileSync({ targetPath: t3, disposableRootDir: d3, durableRoots: dur });
                          } else {
                            mod.writeDisposableVisualGateFixtureFileSync({ targetPath: t3, content: 'ours', disposableRootDir: d3, durableRoots: dur });
                          }
                        } catch {
                          // expected rejection on new
                        } finally {
                          cp.spawnSync = origSpawnSync;
                        }
                        const finalBody = fs.existsSync(t3) ? fs.readFileSync(t3, 'utf8') : null;
                        const ownedNlink = ownedFd >= 0 ? fs.fstatSync(ownedFd).nlink : -1;
                        const newerNlink = newerFd >= 0 ? fs.fstatSync(newerFd).nlink : -1;
                        if (ownedFd >= 0) fs.closeSync(ownedFd);
                        if (newerFd >= 0) fs.closeSync(newerFd);
                        unavailRelocChecks.push({ key: op + ':' + loss, finalBody, pyRetries, ownedNlink, newerNlink });
                      }
                    }
                    // 4. Unavailable watcher + repeated pre-rename GNU mv failure + functional Python fallback:
                    const unavailPreDiagChecks = [];
                    for (const op of ['new', 'remove']) {
                      const d4 = fs.mkdtempSync(path.join(root, 'meridian-visual-gate-ledger-'));
                      fs.writeFileSync(path.join(d4, '.meridian-disposable-visual-gate'), 'disposable-visual-gate\\n', { mode: 0o600 });
                      const t4 = path.join(d4, 'sample.pdf');
                      let ownedFd = -1;
                      let pyCalls = 0;
                      if (op === 'remove') {
                        fs.writeFileSync(t4, 'prev', { mode: 0o600 });
                        ownedFd = fs.openSync(t4, fs.constants.O_RDONLY);
                      }
                      cp.spawnSync = ((bin, a, o) => {
                        const arr = Array.from(a ?? []).map(String);
                        if (String(bin).endsWith('/python3') && arr.some((x) => x.includes('libc.renameat2(3,')) && arr[arr.length - 2] === 'sample.pdf') {
                          pyCalls += 1;
                        }
                        if (String(bin).endsWith('/mv') && arr.includes('-n') && path.basename(arr[arr.length - 2] ?? '') === 'sample.pdf') {
                          return { pid: 1, output: ['', '', 'mv: cannot move sample.pdf: Permission denied\\n'], stdout: '', stderr: 'mv: cannot move sample.pdf: Permission denied\\n', status: 1, signal: null };
                        }
                        const res = origSpawnSync(bin, a, o);
                        if (op === 'new' && String(bin).endsWith('/ln')) {
                          ownedFd = fs.openSync(t4, fs.constants.O_RDONLY);
                          throw new Error('rej');
                        }
                        return res;
                      });
                      let opErr = null;
                      try {
                        if (op === 'remove') {
                          mod.removeDisposableVisualGateFixtureFileSync({ targetPath: t4, disposableRootDir: d4, durableRoots: dur });
                        } else {
                          mod.writeDisposableVisualGateFixtureFileSync({ targetPath: t4, content: 'ours', disposableRootDir: d4, durableRoots: dur });
                        }
                      } catch (e) {
                        opErr = String(e?.message || e);
                      } finally {
                        cp.spawnSync = origSpawnSync;
                      }
                      const ownedNlink = ownedFd >= 0 ? fs.fstatSync(ownedFd).nlink : -1;
                      if (ownedFd >= 0) fs.closeSync(ownedFd);
                      unavailPreDiagChecks.push({
                        op,
                        targetExists: fs.existsSync(t4),
                        pyCalls,
                        ownedNlink,
                        ok: op === 'remove' ? opErr === null : opErr === 'rej',
                      });
                    }
                    await new Promise((r) => setTimeout(r, 15));
                    fs.writeFileSync(
                      ${JSON.stringify(outFile)},
                      JSON.stringify({
                        ok: true,
                        targetExists: fs.existsSync(target),
                        publishedIndep,
                        subCount,
                        subChecks,
                        unavailRelocChecks,
                        unavailPreDiagChecks,
                      })
                    );
                  `;
                  const sub = origSpawnSync(
                    rt.bin,
                    ['--max-old-space-size=192', '--input-type=module', '-e', watcherFailScript],
                    {
                      stdio: 'ignore',
                      env: rt.env,
                    }
                  );
                  expect(sub.status, `${rt.label} ${errKind} signal=${sub.signal}`).toBe(0);
                  const parsed = JSON.parse(fs.readFileSync(outFile, 'utf8')) as {
                    ok: boolean;
                    targetExists: boolean;
                    publishedIndep: string[];
                    subCount: number;
                    subChecks: Array<{ key: string; ownedNlink: number; indepNlink: number }>;
                    unavailRelocChecks: Array<{
                      key: string;
                      finalBody: string | null;
                      pyRetries: number;
                      ownedNlink: number;
                      newerNlink: number;
                    }>;
                    unavailPreDiagChecks: Array<{
                      op: string;
                      targetExists: boolean;
                      pyCalls: number;
                      ownedNlink: number;
                      ok: boolean;
                    }>;
                  };
                  expect(parsed, `${rt.label} ${errKind}`).toEqual({
                    ok: true,
                    targetExists: false,
                    publishedIndep: [],
                    subCount: 4,
                    subChecks: [
                      { key: 'new:true', ownedNlink: 0, indepNlink: 1 },
                      { key: 'remove:true', ownedNlink: 0, indepNlink: 1 },
                      { key: 'new:false', ownedNlink: 1, indepNlink: 1 },
                      { key: 'remove:false', ownedNlink: 1, indepNlink: 1 },
                    ],
                    unavailRelocChecks: [
                      {
                        key: 'new:lostStatus',
                        finalBody: 'newer',
                        pyRetries: 0,
                        ownedNlink: 0,
                        newerNlink: 1,
                      },
                      {
                        key: 'new:lostResult',
                        finalBody: 'newer',
                        pyRetries: 0,
                        ownedNlink: 0,
                        newerNlink: 1,
                      },
                      {
                        key: 'remove:lostStatus',
                        finalBody: 'newer',
                        pyRetries: 0,
                        ownedNlink: 0,
                        newerNlink: 1,
                      },
                      {
                        key: 'remove:lostResult',
                        finalBody: 'newer',
                        pyRetries: 0,
                        ownedNlink: 0,
                        newerNlink: 1,
                      },
                    ],
                    unavailPreDiagChecks: [
                      { op: 'new', targetExists: false, pyCalls: 1, ownedNlink: 0, ok: true },
                      { op: 'remove', targetExists: false, pyCalls: 1, ownedNlink: 0, ok: true },
                    ],
                  });
                }
              }

              // Round 43 file-backed subprocess regressions under both Node 26 and Electron 40:
              // - Python post-rename mismatch (`fallbackBefore`, `fallbackBetween`, `fallbackAfter` across `new` & `remove`)
              //   never publishes an independent substitute and preserves displaced newer publications;
              // - Exceptional restoration/evacuation with unavailable watcher (`evacOK`, `evacLost`, `restoreLost`)
              //   never displaces newer publications and never publishes substituted sources;
              // - `prctl(PR_SET_DUMPABLE, 0)` failure fails closed (`'skipped'`, `nlink === 2`) and mid-flight
              //   sink-anchor substitution reports `'incomplete_cleanup'` (not `'retired'`) while preserving foreign `nlink === 2`!
              {
                const runtimes43: Array<{ label: string; bin: string; env: NodeJS.ProcessEnv }> = [
                  { label: 'node', bin: process.execPath, env: { ...process.env } },
                ];
                if (fs.existsSync('/usr/lib/electron40/electron')) {
                  const elEnv: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
                  delete elEnv.NODE_OPTIONS;
                  runtimes43.push({
                    label: 'electron40',
                    bin: '/usr/lib/electron40/electron',
                    env: elEnv,
                  });
                }
                for (const rt of runtimes43) {
                  const subRoot43 = fs.mkdtempSync(path.join(tmpRoot, `r43-sub-${rt.label}-`));
                  const privateSinkDir43 = path.join(subRoot43, 'private-sinks');
                  fs.mkdirSync(privateSinkDir43, { mode: 0o700 });
                  const outFile43 = path.join(subRoot43, 'r43-result.json');
                  const r43Script = `
                    import cp from 'node:child_process';
                    import fs from 'node:fs';
                    import path from 'node:path';
                    const origSpawnSync = cp.spawnSync.bind(cp);
                    const origSpawn = cp.spawn.bind(cp);
                    let sc = '', op = '';
                    let customSpawnHook = null;
                    cp.spawn = ((cmd, args, opts) => {
                      if (typeof customSpawnHook === 'function') {
                        const hookedChild = customSpawnHook(cmd, args, opts);
                        if (hookedChild) return hookedChild;
                      }
                      if (
                        args?.[1]?.includes('w_src =') &&
                        (sc.startsWith('fallback') ||
                          sc === 'gnuPreMoveUnavail' ||
                          sc === 'noPyInotifyPureIntact' ||
                          (sc === 'evacLost' && String(args.at(-1)).includes('.sub-')) ||
                          (sc === 'restoreLost' && args.at(-1) === 'sample.pdf'))
                      ) {
                        return origSpawn('/nonexistent-meridian-r43-watcher', args, opts);
                      }
                      return origSpawn(cmd, args, opts);
                    });
                    const pol = await import(${JSON.stringify(
                      path.resolve(process.cwd(), 'dist-electron/shared/visual-gate-policy.js')
                    )});
                    const root = ${JSON.stringify(subRoot43)};
                    const sinkRoot = ${JSON.stringify(privateSinkDir43)};
                    const allOwnedSinks = [];
                    const results = [];
                    const pyWatchStatuses = [];
                    const guardedExitChecks = [];
                    let gnuMvCallsWhenUnavail = 0;
                    for (sc of [
                      'gnuPreMoveUnavail',
                      'fallbackBefore',
                      'fallbackBetween',
                      'fallbackBetweenNoPyInotify',
                      'fallbackBetweenNoSrcWatch',
                      'fallbackBetweenNoDstWatch',
                      'noPyInotifyPureIntact',
                      'fallbackAfter',
                      'evacOK',
                      'evacLost',
                      'restoreLost',
                    ]) {
                      for (
                        op of sc.startsWith('fallback') ||
                        sc === 'gnuPreMoveUnavail' ||
                        sc === 'noPyInotifyPureIntact'
                          ? ['new', 'remove']
                          : ['remove']
                      ) {
                        const base = fs.mkdtempSync(path.join(root, 'case-'));
                        const dir = fs.mkdtempSync(path.join(base, 'meridian-visual-gate-ledger-'));
                        const target = path.join(dir, 'sample.pdf');
                        const opts = { targetPath: target, disposableRootDir: dir, durableRoots: [path.join(base, 'unused')] };
                        fs.writeFileSync(path.join(dir, '.meridian-disposable-visual-gate'), 'disposable-visual-gate\\n', { mode: 0o600 });
                        const write = (p, b) => fs.writeFileSync(p, b, { mode: 0o600, flag: 'wx' });
                        let prevFd = -1, newFd = -1, indepFd = -1, injected = false;
                        if (op === 'remove') {
                          write(target, 'ours');
                          prevFd = fs.openSync(target, 'r');
                        }
                        cp.spawnSync = ((bin, args, o) => {
                          const arr = Array.from(args ?? []).map(String);
                          const src = path.basename(arr.at(-2) ?? '');
                          const dst = path.basename(arr.at(-1) ?? '');
                          const mv = String(bin).endsWith('/mv') && arr.includes('-n');
                          const fallback = String(bin).endsWith('/python3') && Boolean(arr[1]?.includes('libc.renameat2(3,'));
                          const s = o?.stdio?.[3], d = o?.stdio?.[4];
                          if (sc === 'gnuPreMoveUnavail') {
                            if (mv && src === 'sample.pdf') {
                              gnuMvCallsWhenUnavail += 1;
                            }
                            if ((mv || fallback) && src === 'sample.pdf' && !injected) {
                              fs.renameSync(target, path.join(base, 'moved-pre-quarantine'));
                              write(target, 'newer');
                              newFd = fs.openSync(target, 'r');
                              injected = true;
                            }
                          } else if (sc.startsWith('fallback') || sc === 'noPyInotifyPureIntact') {
                            if (mv && src === 'sample.pdf') {
                              return { status: 1, stdout: '', stderr: 'mv: cannot move sample.pdf: Permission denied\\n' };
                            }
                            if (fallback && src === 'sample.pdf') {
                              const a = arr.slice();
                              if (sc === 'fallbackBefore') {
                                fs.renameSync(target, path.join(base, 'moved'));
                                write(target, 'newer');
                                newFd = fs.openSync(target, 'r');
                                injected = true;
                              }
                              if (
                                sc === 'fallbackBetween' ||
                                sc === 'fallbackBetweenNoPyInotify' ||
                                sc === 'fallbackBetweenNoSrcWatch' ||
                                sc === 'fallbackBetweenNoDstWatch' ||
                                sc === 'noPyInotifyPureIntact'
                              ) {
                                if (
                                  sc === 'fallbackBetweenNoPyInotify' ||
                                  sc === 'noPyInotifyPureIntact'
                                ) {
                                  a[1] = a[1].replace(
                                    '  ifd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)',
                                    '  ifd = -1'
                                  );
                                } else if (sc === 'fallbackBetweenNoSrcWatch') {
                                  a[1] = a[1].replace(
                                    '  w_src = libc.inotify_add_watch(ifd, b"/proc/self/fd/3", 0x40) if ifd >= 0 else -1',
                                    '  w_src = -1'
                                  );
                                } else if (sc === 'fallbackBetweenNoDstWatch') {
                                  a[1] = a[1].replace(
                                    '  w_dst = libc.inotify_add_watch(ifd, b"/proc/self/fd/4", 0x200003c0) if ifd >= 0 else -1',
                                    '  w_dst = -1'
                                  );
                                }
                                a[1] = a[1].replace(
                                  '  rc = libc.renameat2(3,',
                                  '  os.rename(src,b".before",src_dir_fd=3,dst_dir_fd=3)\\n  f=os.open(src,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600,dir_fd=3)\\n  os.write(f,b"newer")\\n  os.close(f)\\n  rc = libc.renameat2(3,'
                                );
                              }
                              if (sc === 'fallbackAfter') {
                                a[1] = a[1].replace(
                                  '        st1 = os.lstat(cur_name, dir_fd=4)',
                                  '        os.rename(dst,b".aside",src_dir_fd=4,dst_dir_fd=4)\\n        f=os.open(dst,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600,dir_fd=4)\\n        os.write(f,b"independent")\\n        os.close(f)\\n        st1 = os.lstat(cur_name, dir_fd=4)'
                                );
                              }
                              const ret = origSpawnSync(bin, a, o);
                              if (
                                sc === 'fallbackBetweenNoPyInotify' ||
                                sc === 'fallbackBetweenNoSrcWatch' ||
                                sc === 'fallbackBetweenNoDstWatch'
                              ) {
                                pyWatchStatuses.push(ret.status);
                                const reachedRenameBoundary = fs.existsSync(path.join(dir, '.before'));
                                const quarantineEmptyAtExit =
                                  typeof d === 'number' &&
                                  fs.readdirSync('/proc/self/fd/' + d).length === 0;
                                const expInoAtExit =
                                  prevFd >= 0 ? fs.fstatSync(prevFd).ino : -1;
                                const origIntactAtExit =
                                  !reachedRenameBoundary &&
                                  fs.existsSync(target) &&
                                  fs.lstatSync(target).ino === expInoAtExit &&
                                  fs.readFileSync(target, 'utf8') === 'ours';
                                guardedExitChecks.push({
                                  key: sc + ':' + op,
                                  status: ret.status,
                                  reachedRenameBoundary,
                                  quarantineEmptyAtExit,
                                  origIntactAtExit,
                                });
                              }
                              if (sc === 'noPyInotifyPureIntact') {
                                const expInoPure = prevFd >= 0 ? fs.fstatSync(prevFd).ino : -1;
                                if (
                                  ret.status === 18 &&
                                  !fs.existsSync(path.join(dir, '.before')) &&
                                  typeof d === 'number' &&
                                  fs.readdirSync('/proc/self/fd/' + d).length === 0 &&
                                  fs.existsSync(target) &&
                                  fs.lstatSync(target).ino === expInoPure &&
                                  fs.readFileSync(target, 'utf8') === 'ours'
                                ) {
                                  injected = true;
                                } else {
                                  injected = false;
                                }
                              }
                              if (sc === 'fallbackAfter') {
                                injected = fs.existsSync('/proc/self/fd/' + d + '/.aside');
                                indepFd = fs.openSync('/proc/self/fd/' + d + '/' + dst, 'r');
                              }
                              if (sc === 'fallbackBetween') {
                                injected = fs.existsSync(path.join(dir, '.before'));
                                if (injected) {
                                  fs.renameSync(path.join(dir, '.before'), path.join(base, 'before-moved'));
                                }
                              }
                              if (
                                sc === 'fallbackBetweenNoPyInotify' ||
                                sc === 'fallbackBetweenNoSrcWatch' ||
                                sc === 'fallbackBetweenNoDstWatch'
                              ) {
                                if (fs.existsSync(path.join(dir, '.before'))) {
                                  fs.renameSync(path.join(dir, '.before'), path.join(base, 'before-moved'));
                                } else if (!injected && fs.existsSync(target)) {
                                  fs.renameSync(target, path.join(base, 'before-moved'));
                                  write(target, 'newer');
                                  newFd = fs.openSync(target, 'r');
                                  injected = true;
                                }
                              }
                              return ret;
                            }
                          } else {
                            if ((mv || fallback) && typeof d === 'number' && fs.readlinkSync('/proc/self/fd/' + d).includes('/.vg-vsub-')) {
                              throw Object.assign(new Error('vault EIO'), { code: 'EIO' });
                            }
                            if ((mv || fallback) && dst === 'sample.pdf' && !injected && typeof s === 'number' && fs.readlinkSync('/proc/self/fd/' + s).endsWith('/q')) {
                              const child = '/proc/self/fd/' + s + '/' + src;
                              fs.renameSync(child, path.join(base, 'moved'));
                              write(child, 'substitute');
                              indepFd = fs.openSync(child, 'r');
                              injected = true;
                            }
                            if (sc !== 'restoreLost' && (mv || fallback) && src === 'sample.pdf' && dst.includes('.sub-') && newFd < 0) {
                              const fresh = path.join(base, 'newer');
                              write(fresh, 'newer');
                              fs.renameSync(fresh, target);
                              newFd = fs.openSync(target, 'r');
                            }
                          }
                          const ret = origSpawnSync(bin, args, o);
                          if (String(bin).endsWith('/ln') && op === 'new') {
                            prevFd = fs.openSync(target, 'r');
                            throw new Error('rejected');
                          }
                          return ret;
                        });
                        try {
                          if (op === 'new') pol.writeDisposableVisualGateFixtureFileSync({ ...opts, content: 'ours' });
                          else pol.removeDisposableVisualGateFixtureFileSync(opts);
                        } catch {
                          // expected
                        } finally {
                          cp.spawnSync = origSpawnSync;
                        }
                        const body = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
                        const owned = prevFd >= 0 ? fs.fstatSync(prevFd).nlink : -1;
                        const newer = newFd >= 0 ? fs.fstatSync(newFd).nlink : -1;
                        const indep = indepFd >= 0 ? fs.fstatSync(indepFd).nlink : -1;
                        if (prevFd >= 0) fs.closeSync(prevFd);
                        if (newFd >= 0) fs.closeSync(newFd);
                        if (indepFd >= 0) fs.closeSync(indepFd);
                        results.push({ key: sc + ':' + op, injected, body, owned, newer, indep });
                      }
                    }

                    // Discriminating negative control proving fallbackBetweenNoPyInotify fails against defective baseline (316df54)
                    // AND directly verifying that replacement occurred and displaced the distinct newer inode/content into quarantine:
                    let negBaselineStatus = -1;
                    let negReplacementOccurred = false;
                    let negQuarantinedContent = '';
                    let negDisplacedDistinctNewerIno = false;
                    let negBaselineTargetAbsent = false;
                    {
                      sc = 'fallbackBetweenNoPyInotify';
                      const negBase = fs.mkdtempSync(path.join(root, 'negbase-'));
                      const negMetaFile = path.join(negBase, 'neg-newer-ino.txt');
                      const negDir = fs.mkdtempSync(path.join(negBase, 'meridian-visual-gate-ledger-'));
                      const negTarget = path.join(negDir, 'sample.pdf');
                      fs.writeFileSync(path.join(negDir, '.meridian-disposable-visual-gate'), 'disposable-visual-gate\\n', { mode: 0o600 });
                      fs.writeFileSync(negTarget, 'ours', { mode: 0o600, flag: 'wx' });
                      const negOrigFd = fs.openSync(negTarget, 'r');
                      const negOrigIno = fs.fstatSync(negOrigFd).ino;
                      cp.spawnSync = ((bin, args, o) => {
                        const arr = Array.from(args ?? []).map(String);
                        const src = path.basename(arr.at(-2) ?? '');
                        const dst = path.basename(arr.at(-1) ?? '');
                        const d = o?.stdio?.[4];
                        const fallback = String(bin).endsWith('/python3') && Boolean(arr[1]?.includes('libc.renameat2(3,'));
                        if (fallback && src === 'sample.pdf') {
                          const a = arr.slice();
                          a[1] = a[1]
                            .replace('  ifd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)', '  ifd = -1')
                            .replace('  if ifd < 0 or w_src < 0 or w_dst < 0:', '  if (os.environ.get("MERIDIAN_REQUIRE_INOTIFY") == "1") and (ifd < 0 or w_src < 0 or w_dst < 0):')
                            .replace('  rc = libc.renameat2(3,', '  os.rename(src,b".before",src_dir_fd=3,dst_dir_fd=3)\\n  f=os.open(src,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600,dir_fd=3)\\n  os.write(f,b"newer-neg-control")\\n  os.close(f)\\n  with open(' + JSON.stringify(negMetaFile) + ',"w") as mf: mf.write(str(os.lstat(src,dir_fd=3).st_ino))\\n  rc = libc.renameat2(3,');
                          const ret = origSpawnSync(bin, a, o);
                          negBaselineStatus = ret.status ?? -1;
                          const beforePath = path.join(negDir, '.before');
                          if (fs.existsSync(beforePath)) {
                            negReplacementOccurred =
                              fs.lstatSync(beforePath).ino === negOrigIno &&
                              fs.readFileSync(beforePath, 'utf8') === 'ours';
                            fs.renameSync(beforePath, path.join(negBase, 'before-moved'));
                          }
                          const qSlotPath = typeof d === 'number' ? '/proc/self/fd/' + d + '/' + dst : '';
                          if (qSlotPath && fs.existsSync(qSlotPath) && fs.existsSync(negMetaFile)) {
                            const recNewerIno = Number(fs.readFileSync(negMetaFile, 'utf8').trim());
                            const qSt = fs.lstatSync(qSlotPath);
                            negQuarantinedContent = fs.readFileSync(qSlotPath, 'utf8');
                            negDisplacedDistinctNewerIno =
                              Number.isFinite(recNewerIno) &&
                              recNewerIno !== negOrigIno &&
                              qSt.ino === recNewerIno;
                          }
                          return ret;
                        }
                        return origSpawnSync(bin, args, o);
                      });
                      try {
                        pol.removeDisposableVisualGateFixtureFileSync({ targetPath: negTarget, disposableRootDir: negDir, durableRoots: [path.join(negBase, 'unused')] });
                      } catch {
                        // ignore
                      } finally {
                        cp.spawnSync = origSpawnSync;
                        fs.closeSync(negOrigFd);
                      }
                      negBaselineTargetAbsent = !fs.existsSync(negTarget);
                      sc = '';
                    }

                    // Test prctl(PR_SET_DUMPABLE, 0) failure fails closed ('skipped', nlink === 2):
                    allOwnedSinks.push(...pol.shutdownPersistentRetireDaemonSync());
                    const pDir = fs.mkdtempSync(path.join(root, 'prctl-'));
                    const pLeaf = path.join(pDir, 'keep-on-prctl-fail');
                    fs.mkdirSync(pLeaf, { mode: 0o700 });
                    const pSt = fs.lstatSync(pLeaf);
                    const pParentFd = fs.openSync(pDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                    process.env.MERIDIAN_TEST_FORCE_PRCTL_FAIL = '1';
                    const prctlVerdict = pol.retireOwnedEmptyDirectorySync(pParentFd, 'keep-on-prctl-fail', pSt.dev, pSt.ino);
                    delete process.env.MERIDIAN_TEST_FORCE_PRCTL_FAIL;
                    const prctlKept = fs.existsSync(pLeaf) && fs.lstatSync(pLeaf).nlink === 2;
                    fs.closeSync(pParentFd);
                    allOwnedSinks.push(...pol.shutdownPersistentRetireDaemonSync());

                    // Test mid-retirement sink-anchor swap returns 'incomplete_cleanup' while retiring target & preserving foreign!
                    const mDir = fs.mkdtempSync(path.join(root, 'midswap-'));
                    const wLeaf = path.join(mDir, 'warm');
                    fs.mkdirSync(wLeaf, { mode: 0o700 });
                    const wSt = fs.lstatSync(wLeaf);
                    const mParentFd = fs.openSync(mDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                    const warmVerdict = pol.retireOwnedEmptyDirectorySync(mParentFd, 'warm', wSt.dev, wSt.ino);
                    const heldSinkFull = path.join(sinkRoot, '.meridian-held-' + process.pid + '-' + path.basename(mDir));
                    const foreignFull = path.join(mDir, 'foreign-dir');
                    fs.mkdirSync(foreignFull, { mode: 0o750 });
                    const foreignFd = fs.openSync(foreignFull, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                    const realLeaf = path.join(mDir, 'target-dir');
                    fs.mkdirSync(realLeaf, { mode: 0o700 });
                    const realSt = fs.lstatSync(realLeaf);
                    // Test direct handle_retire taint by restarting daemon via pre-import customSpawnHook:
                    sc = '';
                    allOwnedSinks.push(...pol.shutdownPersistentRetireDaemonSync());
                    let midHookFired = false;
                    customSpawnHook = ((cmd, args, opts) => {
                      if (String(cmd).endsWith('/python3') && args?.[1]?.includes('def handle_retire(')) {
                        const patchedDaemon = args[1].replace(
                          '      tainted_now = drain_cand_taint(entry)',
                          '      cur_p = os.path.join(' + JSON.stringify(sinkRoot) + ', entry["outer_leaf"].decode("ascii"))\\n      if os.path.exists(cur_p) and not os.path.exists(' + JSON.stringify(heldSinkFull) + '):\\n        os.rename(cur_p, ' + JSON.stringify(heldSinkFull) + ')\\n        os.rename(' + JSON.stringify(foreignFull) + ', cur_p)\\n      tainted_now = drain_cand_taint(entry)'
                        );
                        midHookFired = patchedDaemon !== args[1];
                        return origSpawn(cmd, [args[0], patchedDaemon, ...args.slice(2)], opts);
                      }
                      return null;
                    });
                    const midVerdict = pol.retireOwnedEmptyDirectorySync(mParentFd, 'target-dir', realSt.dev, realSt.ino);
                    customSpawnHook = null;
                    allOwnedSinks.push(...pol.shutdownPersistentRetireDaemonSync());
                    const foreignNlinkAfterShutdown = fs.fstatSync(foreignFd).nlink;
                    const targetRetired = !fs.existsSync(realLeaf);
                    fs.closeSync(foreignFd);
                    fs.closeSync(mParentFd);

                    // Test sink outer initialization creation-ownership boundary (substituting 0o700 foreign dir between mkdir and open):
                    const initDir = fs.mkdtempSync(path.join(root, 'initsub-'));
                    const heldInitFull = path.join(sinkRoot, '.meridian-initheld-' + process.pid + '-' + path.basename(initDir));
                    const foreignInitFull = path.join(initDir, 'foreign-init-700');
                    fs.mkdirSync(foreignInitFull, { mode: 0o700 });
                    fs.chmodSync(foreignInitFull, 0o700);
                    const foreignInitFd = fs.openSync(foreignInitFull, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                    const initTargetFull = path.join(initDir, 'owned-init-target');
                    fs.mkdirSync(initTargetFull, { mode: 0o700 });
                    const initTargetSt = fs.lstatSync(initTargetFull);
                    const initParentFd = fs.openSync(initDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                    let initHookPatched = false;
                    customSpawnHook = ((cmd, args, opts) => {
                      if (String(cmd).endsWith('/python3') && args?.[1]?.includes('def handle_retire(')) {
                        const targetNeedle = '        fd1 = os.open(outer_leaf, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=cand_fd)';
                        const patchedInit = args[1].replace(
                          targetNeedle,
                          '        if _att == 0 and not os.path.exists(' + JSON.stringify(heldInitFull) + '):\\n          os.rename(outer_leaf, ' + JSON.stringify(heldInitFull) + ', src_dir_fd=cand_fd)\\n          os.rename(' + JSON.stringify(foreignInitFull) + ', outer_leaf, dst_dir_fd=cand_fd)\\n' + targetNeedle
                        );
                        initHookPatched = patchedInit !== args[1];
                        return origSpawn(cmd, [args[0], patchedInit, ...args.slice(2)], opts);
                      }
                      return null;
                    });
                    const initVerdict = pol.retireOwnedEmptyDirectorySync(initParentFd, 'owned-init-target', initTargetSt.dev, initTargetSt.ino);
                    customSpawnHook = null;
                    allOwnedSinks.push(...pol.shutdownPersistentRetireDaemonSync());
                    const initInterventionConfirmed = fs.existsSync(heldInitFull);
                    const initTargetRetired = !fs.existsSync(initTargetFull);
                    const foreignInitStAfter = fs.fstatSync(foreignInitFd);
                    const foreignInitMode = (foreignInitStAfter.mode & 0o777).toString(8);
                    const foreignInitNlink = foreignInitStAfter.nlink;
                    fs.closeSync(foreignInitFd);
                    fs.closeSync(initParentFd);

                    // Test sink INNER directory creation-ownership boundary (substituting 0o750 foreign dir onto s_name before pfd_s open,
                    // both without enumeration AND with outer IN_OPEN enumeration exception):
                    const innerDir = fs.mkdtempSync(path.join(root, 'innersub-'));
                    const confirmInner1 = path.join(innerDir, 'confirmed-inner-1');
                    const confirmInner2 = path.join(innerDir, 'confirmed-inner-2');
                    const foreignInner1Full = path.join(innerDir, 'foreign-inner-750-a');
                    const foreignInner2Full = path.join(innerDir, 'foreign-inner-750-b');
                    fs.mkdirSync(foreignInner1Full, { mode: 0o750 });
                    fs.chmodSync(foreignInner1Full, 0o750);
                    fs.mkdirSync(foreignInner2Full, { mode: 0o750 });
                    fs.chmodSync(foreignInner2Full, 0o750);
                    const foreignInner1Fd = fs.openSync(foreignInner1Full, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                    const foreignInner2Fd = fs.openSync(foreignInner2Full, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                    const foreignInner1Ino = fs.fstatSync(foreignInner1Fd).ino;
                    const foreignInner2Ino = fs.fstatSync(foreignInner2Fd).ino;
                    const innerTargetFull = path.join(innerDir, 'owned-inner-target');
                    fs.mkdirSync(innerTargetFull, { mode: 0o700 });
                    const innerTargetSt = fs.lstatSync(innerTargetFull);
                    const innerParentFd = fs.openSync(innerDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                    let innerHookPatched = false;
                    customSpawnHook = ((cmd, args, opts) => {
                      if (String(cmd).endsWith('/python3') && args?.[1]?.includes('def handle_retire(')) {
                        const innerNeedle = '        pfd_s = os.open(s_name, O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd1)';
                        const patchedInner = args[1].replace(
                          innerNeedle,
                          '        if _att == 0 and not os.path.exists(' + JSON.stringify(confirmInner1) + '):\\n          os.rename(s_name, b".held-s0", src_dir_fd=fd1, dst_dir_fd=fd1)\\n          os.rename(' + JSON.stringify(foreignInner1Full) + ', s_name, dst_dir_fd=fd1)\\n          if os.lstat(s_name, dir_fd=fd1).st_ino == ' + String(foreignInner1Ino) + ':\\n            open(' + JSON.stringify(confirmInner1) + ', "wb").close()\\n        elif _att == 1 and not os.path.exists(' + JSON.stringify(confirmInner2) + '):\\n          os.rename(s_name, b".held-s1", src_dir_fd=fd1, dst_dir_fd=fd1)\\n          os.rename(' + JSON.stringify(foreignInner2Full) + ', s_name, dst_dir_fd=fd1)\\n          os.close(os.open(f"/proc/self/fd/{fd1}", os.O_RDONLY | os.O_DIRECTORY))\\n          if os.lstat(s_name, dir_fd=fd1).st_ino == ' + String(foreignInner2Ino) + ':\\n            open(' + JSON.stringify(confirmInner2) + ', "wb").close()\\n' + innerNeedle
                        );
                        innerHookPatched = patchedInner !== args[1];
                        return origSpawn(cmd, [args[0], patchedInner, ...args.slice(2)], opts);
                      }
                      return null;
                    });
                    const innerVerdict = pol.retireOwnedEmptyDirectorySync(innerParentFd, 'owned-inner-target', innerTargetSt.dev, innerTargetSt.ino);
                    customSpawnHook = null;
                    const foreignInner1DuringMode = (fs.fstatSync(foreignInner1Fd).mode & 0o777).toString(8);
                    const foreignInner2DuringMode = (fs.fstatSync(foreignInner2Fd).mode & 0o777).toString(8);
                    allOwnedSinks.push(...pol.shutdownPersistentRetireDaemonSync());
                    const innerInterventionConfirmed = fs.existsSync(confirmInner1) && fs.existsSync(confirmInner2);
                    const innerTargetRetired = !fs.existsSync(innerTargetFull);
                    const foreignInner1After = fs.fstatSync(foreignInner1Fd);
                    const foreignInner2After = fs.fstatSync(foreignInner2Fd);
                    const foreignInner1AfterMode = (foreignInner1After.mode & 0o777).toString(8);
                    const foreignInner2AfterMode = (foreignInner2After.mode & 0o777).toString(8);
                    const foreignInner1Nlink = foreignInner1After.nlink;
                    const foreignInner2Nlink = foreignInner2After.nlink;
                    fs.closeSync(foreignInner1Fd);
                    fs.closeSync(foreignInner2Fd);
                    fs.closeSync(innerParentFd);

                    // Test daemon shutdown boundary (substituting 0o750 foreign dir onto outer_leaf right before shutdown loop):
                    const shutDir = fs.mkdtempSync(path.join(root, 'shutsub-'));
                    const heldShutFull = path.join(sinkRoot, '.meridian-shutheld-' + process.pid + '-' + path.basename(shutDir));
                    const foreignShutFull = path.join(shutDir, 'foreign-shut-750');
                    fs.mkdirSync(foreignShutFull, { mode: 0o750 });
                    fs.chmodSync(foreignShutFull, 0o750);
                    const foreignShutFd = fs.openSync(foreignShutFull, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                    const shutTargetFull = path.join(shutDir, 'owned-shut-target');
                    fs.mkdirSync(shutTargetFull, { mode: 0o700 });
                    const shutTargetSt = fs.lstatSync(shutTargetFull);
                    const shutParentFd = fs.openSync(shutDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                    let shutHookPatched = false;
                    customSpawnHook = ((cmd, args, opts) => {
                      if (String(cmd).endsWith('/python3') && args?.[1]?.includes('def handle_retire(')) {
                        const shutNeedle = '  for entry in all_sinks:';
                        const patchedShut = args[1].replace(
                          shutNeedle,
                          '  for _e0 in all_sinks[:1]:\\n    if _e0["cand_fd"] >= 0 and not os.path.exists(' + JSON.stringify(heldShutFull) + '):\\n      try:\\n        os.rename(_e0["outer_leaf"], ' + JSON.stringify(heldShutFull) + ', src_dir_fd=_e0["cand_fd"])\\n        os.rename(' + JSON.stringify(foreignShutFull) + ', _e0["outer_leaf"], dst_dir_fd=_e0["cand_fd"])\\n      except OSError:\\n        pass\\n' + shutNeedle
                        );
                        shutHookPatched = patchedShut !== args[1];
                        return origSpawn(cmd, [args[0], patchedShut, ...args.slice(2)], opts);
                      }
                      return null;
                    });
                    const shutVerdict = pol.retireOwnedEmptyDirectorySync(shutParentFd, 'owned-shut-target', shutTargetSt.dev, shutTargetSt.ino);
                    customSpawnHook = null;
                    allOwnedSinks.push(...pol.shutdownPersistentRetireDaemonSync());
                    const shutInterventionConfirmed = fs.existsSync(heldShutFull);
                    const shutTargetRetired = !fs.existsSync(shutTargetFull);
                    const foreignShutStAfter = fs.fstatSync(foreignShutFd);
                    const foreignShutMode = (foreignShutStAfter.mode & 0o777).toString(8);
                    const foreignShutNlink = foreignShutStAfter.nlink;
                    const heldShutSealed = shutInterventionConfirmed && (fs.lstatSync(heldShutFull).mode & 0o777) === 0;
                    fs.closeSync(foreignShutFd);
                    fs.closeSync(shutParentFd);

                    // Test sealed-ancestor 0o000 outer airlock with accessible inner container fd retirement:
                    const airOuter = fs.mkdtempSync(path.join(root, 'airout-'));
                    const airInner = path.join(airOuter, 'inner');
                    fs.mkdirSync(airInner, { mode: 0o700 });
                    const airInnerFd = fs.openSync(airInner, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                    const gateChild = path.join(airInner, 'gate-child');
                    fs.mkdirSync(gateChild, { mode: 0o700 });
                    const gateChildSt = fs.lstatSync(gateChild);
                    fs.chmodSync(airOuter, 0o000);
                    const airVerdict = pol.retireOwnedEmptyDirectorySync(airInnerFd, 'gate-child', gateChildSt.dev, gateChildSt.ino);
                    const airInnerRem = fs.readdirSync('/proc/self/fd/' + airInnerFd).length;
                    fs.closeSync(airInnerFd);
                    fs.chmodSync(airOuter, 0o700);
                    allOwnedSinks.push(...pol.shutdownPersistentRetireDaemonSync());

                    // Test storage isolation for retirement sink placement:
                    // (a) MERIDIAN_TMP_DIR equal to protected durableRoot -> zero sinks created inside durableRoot!
                    const durProtected = fs.mkdtempSync(path.join(root, 'durable-protected-'));
                    const durLedgerParent = fs.mkdtempSync(path.join(root, 'dur-case-'));
                    const durLedger = fs.mkdtempSync(path.join(durLedgerParent, 'meridian-visual-gate-ledger-'));
                    fs.writeFileSync(path.join(durLedger, '.meridian-disposable-visual-gate'), 'disposable-visual-gate\\n', { mode: 0o600 });
                    process.env.MERIDIAN_TMP_DIR = durProtected;
                    pol.writeDisposableVisualGateFixtureFileSync({
                      targetPath: path.join(durLedger, 'sample.pdf'),
                      content: 'iso-check',
                      disposableRootDir: durLedger,
                      durableRoots: [durProtected],
                    });
                    pol.removeDisposableVisualGateFixtureFileSync({
                      targetPath: path.join(durLedger, 'sample.pdf'),
                      disposableRootDir: durLedger,
                      durableRoots: [durProtected],
                    });
                    const durDirectTarget = path.join(durLedgerParent, 'direct-retire');
                    fs.mkdirSync(durDirectTarget, { mode: 0o700 });
                    const durDirectSt = fs.lstatSync(durDirectTarget);
                    const durParentFd = fs.openSync(durLedgerParent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                    const durDirectVerdict = pol.retireOwnedEmptyDirectorySync(durParentFd, 'direct-retire', durDirectSt.dev, durDirectSt.ino);
                    fs.closeSync(durParentFd);
                    const durIsoSinks = pol.shutdownPersistentRetireDaemonSync();
                    const durProtectedClean = fs.readdirSync(durProtected).length === 0;

                    // (b) MERIDIAN_TMP_DIR using an intermediate symlink resolving into a disposable ledger -> zero sinks in ledger & clean rmSync!
                    const aliasCaseRoot = fs.mkdtempSync(path.join(root, 'alias-case-'));
                    const aliasedLedger = fs.mkdtempSync(path.join(aliasCaseRoot, 'meridian-visual-gate-ledger-'));
                    fs.writeFileSync(path.join(aliasedLedger, '.meridian-disposable-visual-gate'), 'disposable-visual-gate\\n', { mode: 0o600 });
                    const aliasedSub = path.join(aliasedLedger, 'sub');
                    fs.mkdirSync(aliasedSub, { mode: 0o700 });
                    const aliasSymlink = path.join(aliasCaseRoot, 'intermediate-alias');
                    fs.symlinkSync(aliasedLedger, aliasSymlink);
                    process.env.MERIDIAN_TMP_DIR = path.join(aliasSymlink, 'sub');
                    const aliasWorkDir = fs.mkdtempSync(path.join(aliasCaseRoot, 'work-'));
                    const aliasWorkTarget = path.join(aliasWorkDir, 'retire-me');
                    fs.mkdirSync(aliasWorkTarget, { mode: 0o700 });
                    const aliasWorkSt = fs.lstatSync(aliasWorkTarget);
                    const aliasWorkFd = fs.openSync(aliasWorkDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                    const aliasRetireVerdict = pol.retireOwnedEmptyDirectorySync(aliasWorkFd, 'retire-me', aliasWorkSt.dev, aliasWorkSt.ino);
                    fs.closeSync(aliasWorkFd);
                    const aliasIsoSinks = pol.shutdownPersistentRetireDaemonSync();
                    const aliasedSubClean = fs.readdirSync(aliasedSub).length === 0;
                    let aliasedLedgerRecursiveRmOk = false;
                    try {
                      fs.rmSync(aliasedLedger, { recursive: true });
                      aliasedLedgerRecursiveRmOk = !fs.existsSync(aliasedLedger);
                    } catch {
                      aliasedLedgerRecursiveRmOk = false;
                    }

                    // (c) Symlinked durable ledger & symlinked durable ledger/pdfs destinations (fresh creation + cached sink reuse):
                    const symDurBase = fs.mkdtempSync(path.join(root, 'symdur-'));
                    const symUserData = path.join(symDurBase, 'userdata');
                    const extLedgerDest = path.join(symDurBase, 'ext-ledger');
                    const extPdfsDest = path.join(symDurBase, 'ext-pdfs');
                    fs.mkdirSync(symUserData, { mode: 0o700 });
                    fs.mkdirSync(extLedgerDest, { mode: 0o700 });
                    fs.mkdirSync(extPdfsDest, { mode: 0o700 });
                    fs.symlinkSync(extLedgerDest, path.join(symUserData, 'ledger'));
                    fs.symlinkSync(extPdfsDest, path.join(extLedgerDest, 'pdfs'));
                    const symDisp = fs.mkdtempSync(path.join(symDurBase, 'meridian-visual-gate-ledger-'));
                    fs.writeFileSync(path.join(symDisp, '.meridian-disposable-visual-gate'), 'disposable-visual-gate\\n', { mode: 0o600 });

                    process.env.MERIDIAN_TMP_DIR = extLedgerDest;
                    pol.writeDisposableVisualGateFixtureFileSync({
                      targetPath: path.join(symDisp, 'sample.pdf'),
                      content: 'sym-ledger-check',
                      disposableRootDir: symDisp,
                      durableRoots: [symUserData],
                    });
                    process.env.MERIDIAN_TMP_DIR = extPdfsDest;
                    pol.removeDisposableVisualGateFixtureFileSync({
                      targetPath: path.join(symDisp, 'sample.pdf'),
                      disposableRootDir: symDisp,
                      durableRoots: [symUserData],
                    });
                    const symDurFreshSinks = pol.shutdownPersistentRetireDaemonSync();
                    const symExtLedgerClean =
                      fs.readdirSync(extLedgerDest).filter((n) => n !== 'pdfs').length === 0;
                    const symExtPdfsClean = fs.readdirSync(extPdfsDest).length === 0;

                    // Cached sink reuse check when cached directory later becomes symlinked durable ledger or symlinked durable ledger/pdfs:
                    const runCachedSinkReuseCheck = (linkAsPdfs) => {
                      const cDir = fs.mkdtempSync(path.join(symDurBase, linkAsPdfs ? 'cache-reuse-pdfs-' : 'cache-reuse-ledger-'));
                      process.env.MERIDIAN_TMP_DIR = cDir;
                      const pwHolder = fs.mkdtempSync(path.join(symDurBase, 'prewarm-'));
                      fs.mkdirSync(path.join(pwHolder, 'w0'), { mode: 0o700 });
                      const w0St = fs.lstatSync(path.join(pwHolder, 'w0'));
                      const pwFd = fs.openSync(pwHolder, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                      pol.retireOwnedEmptyDirectorySync(pwFd, 'w0', w0St.dev, w0St.ino);
                      fs.closeSync(pwFd);
                      const sinksBefore = fs.readdirSync(cDir).filter((n) => n.startsWith('.meridian-vgsink-')).length;
                      const uDir = fs.mkdtempSync(path.join(symDurBase, 'userdata-cache-'));
                      if (linkAsPdfs) {
                        fs.mkdirSync(path.join(uDir, 'ledger'), { recursive: true, mode: 0o700 });
                        fs.symlinkSync(cDir, path.join(uDir, 'ledger', 'pdfs'));
                      } else {
                        fs.symlinkSync(cDir, path.join(uDir, 'ledger'));
                      }
                      pol.writeDisposableVisualGateFixtureFileSync({
                        targetPath: path.join(symDisp, 'sample.pdf'),
                        content: 'cache-reuse-check',
                        disposableRootDir: symDisp,
                        durableRoots: [uDir],
                      });
                      pol.removeDisposableVisualGateFixtureFileSync({
                        targetPath: path.join(symDisp, 'sample.pdf'),
                        disposableRootDir: symDisp,
                        durableRoots: [uDir],
                      });
                      const recs = pol.shutdownPersistentRetireDaemonSync();
                      const sinksAfter = fs.readdirSync(cDir).filter((n) => n.startsWith('.meridian-vgsink-')).length;
                      return {
                        ok:
                          sinksBefore === 1 &&
                          sinksAfter === 1 &&
                          recs.length === 2 &&
                          recs[0].outerIno !== recs[1].outerIno,
                        sysRecs: recs.slice(1),
                      };
                    };
                    const cacheReuseLedgerRes = runCachedSinkReuseCheck(false);
                    const cacheReusePdfsRes = runCachedSinkReuseCheck(true);
                    const cacheReuseLedgerAllocatedDistinctSink = cacheReuseLedgerRes.ok;
                    const cacheReuseAllocatedDistinctSink = cacheReusePdfsRes.ok;
                    const cacheReuseRecs = [...cacheReuseLedgerRes.sysRecs, ...cacheReusePdfsRes.sysRecs];

                    // (d) Previously verified durable roots preserved when subsequent fixture ops omit optional durableRoots:
                    const omitBase = fs.mkdtempSync(path.join(root, 'omitdur-'));
                    const omitUserData = path.join(omitBase, 'custom-userdata');
                    fs.mkdirSync(omitUserData, { mode: 0o700 });
                    const omitDisp = fs.mkdtempSync(path.join(omitBase, 'meridian-visual-gate-ledger-'));
                    fs.writeFileSync(path.join(omitDisp, '.meridian-disposable-visual-gate'), 'disposable-visual-gate\\n', { mode: 0o600 });
                    pol.resolveWorkbenchLedgerDataDir({
                      userDataDir: omitUserData,
                      envDataDir: omitDisp,
                      visualGateOutDir: path.join(omitBase, 'vg-out'),
                    });
                    process.env.MERIDIAN_TMP_DIR = omitUserData;
                    pol.writeDisposableVisualGateFixtureFileSync({
                      targetPath: path.join(omitDisp, 'sample.pdf'),
                      content: 'omitted-durable-roots',
                      disposableRootDir: omitDisp,
                    });
                    pol.removeDisposableVisualGateFixtureFileSync({
                      targetPath: path.join(omitDisp, 'sample.pdf'),
                      disposableRootDir: omitDisp,
                    });
                    const omitDurSinks = pol.shutdownPersistentRetireDaemonSync();
                    const omitUserDataClean = fs.readdirSync(omitUserData).length === 0;

                    // (e) 35-level deep ancestor validation (sentinel without prefix + POSIX intermediate_symlink/.. durable root):
                    const hasAnySinkInSubtree = (d) => {
                      for (const ent of fs.readdirSync(d)) {
                        if (ent.startsWith('.meridian-vgsink-')) return true;
                        const full = path.join(d, ent);
                        const lst = fs.lstatSync(full);
                        if (!lst.isSymbolicLink() && lst.isDirectory() && hasAnySinkInSubtree(full)) {
                          return true;
                        }
                      }
                      return false;
                    };
                    const deepBase = fs.mkdtempSync(path.join(root, 'deep35-'));
                    const unprefixedSentinelRoot = path.join(deepBase, 'custom-sentinel-root');
                    fs.mkdirSync(unprefixedSentinelRoot, { mode: 0o700 });
                    fs.writeFileSync(
                      path.join(unprefixedSentinelRoot, '.meridian-disposable-visual-gate'),
                      'disposable-visual-gate\\n',
                      { mode: 0o600 }
                    );
                    let curDeepSent = unprefixedSentinelRoot;
                    for (let lv = 0; lv < 35; lv++) {
                      curDeepSent = path.join(curDeepSent, 's' + lv);
                      fs.mkdirSync(curDeepSent, { mode: 0o700 });
                    }
                    process.env.MERIDIAN_TMP_DIR = curDeepSent;
                    const deepWork = fs.mkdtempSync(path.join(deepBase, 'work-'));
                    fs.mkdirSync(path.join(deepWork, 't1'), { mode: 0o700 });
                    const t1St = fs.lstatSync(path.join(deepWork, 't1'));
                    const deepWorkFd = fs.openSync(deepWork, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                    const deepSentVerdict = pol.retireOwnedEmptyDirectorySync(deepWorkFd, 't1', t1St.dev, t1St.ino);
                    const deepSentSinks = pol.shutdownPersistentRetireDaemonSync();
                    const deep35SentinelClean = !hasAnySinkInSubtree(unprefixedSentinelRoot);

                    const posixRealParent = path.join(deepBase, 'real-parent');
                    const posixHop = path.join(posixRealParent, 'hop');
                    const posixRealDurable = path.join(posixRealParent, 'real-durable');
                    const posixHolder = path.join(deepBase, 'sym-holder');
                    fs.mkdirSync(posixHop, { recursive: true, mode: 0o700 });
                    fs.mkdirSync(posixRealDurable, { recursive: true, mode: 0o700 });
                    fs.mkdirSync(posixHolder, { recursive: true, mode: 0o700 });
                    fs.symlinkSync(posixHop, path.join(posixHolder, 'jump'));
                    const unnormalizedPosixDur = posixHolder + '/jump/../real-durable';
                    let curDeepDur = posixRealDurable;
                    for (let lv = 0; lv < 35; lv++) {
                      curDeepDur = path.join(curDeepDur, 'd' + lv);
                      fs.mkdirSync(curDeepDur, { mode: 0o700 });
                    }
                    process.env.MERIDIAN_TMP_DIR = curDeepDur;
                    fs.mkdirSync(path.join(deepWork, 't2'), { mode: 0o700 });
                    const t2St = fs.lstatSync(path.join(deepWork, 't2'));
                    const deepPosixVerdict = pol.retireOwnedEmptyDirectorySync(
                      deepWorkFd,
                      't2',
                      t2St.dev,
                      t2St.ino,
                      [unnormalizedPosixDur]
                    );
                    fs.closeSync(deepWorkFd);
                    const deepPosixSinks = pol.shutdownPersistentRetireDaemonSync();
                    const deep35PosixDurableClean = !hasAnySinkInSubtree(posixRealDurable);

                    // (f) Omitted-durableRoots fixture write/remove protection, >4096 PATH_MAX descriptor sentinel walk,
                    //     XDG_CONFIG_HOME POSIX jump/.., post-chdir relative durableRoots, renamed durable inodes, and '//' root:
                    let omittedBoundsProtected = true;
                    for (const bKind of ['inside-user', 'inside-pdfs', 'pdfs-now-disp']) {
                      const bRoot = fs.mkdtempSync(path.join(root, 'bcheck-'));
                      const bUser = path.join(bRoot, 'user');
                      const bDisp = path.join(bRoot, 'meridian-visual-gate-ledger-clean');
                      const bLedger = path.join(bRoot, 'ext-ledger');
                      const bPdfs = path.join(bRoot, 'ext-pdfs');
                      for (const md of [bUser, bDisp, bLedger, bPdfs]) fs.mkdirSync(md, { mode: 0o700 });
                      fs.symlinkSync(bLedger, path.join(bUser, 'ledger'));
                      fs.symlinkSync(bPdfs, path.join(bLedger, 'pdfs'));
                      fs.writeFileSync(path.join(bDisp, '.meridian-disposable-visual-gate'), 'disposable-visual-gate\\n', { mode: 0o600 });
                      pol.resolveWorkbenchLedgerDataDir({ userDataDir: bUser, envDataDir: bDisp, visualGateOutDir: path.join(bRoot, 'out') });
                      let bCand = bDisp;
                      if (bKind === 'inside-user' || bKind === 'inside-pdfs') {
                        bCand = path.join(bKind === 'inside-user' ? bUser : bPdfs, 'meridian-visual-gate-ledger-old');
                        fs.mkdirSync(bCand, { mode: 0o700 });
                        fs.writeFileSync(path.join(bCand, '.meridian-disposable-visual-gate'), 'disposable-visual-gate\\n', { mode: 0o600 });
                      } else {
                        fs.unlinkSync(path.join(bLedger, 'pdfs'));
                        fs.symlinkSync(bDisp, path.join(bLedger, 'pdfs'));
                      }
                      const bTarget = path.join(bCand, 'example.pdf');
                      fs.writeFileSync(bTarget, 'retained');
                      let wRefused = false;
                      let rmRefused = false;
                      try {
                        pol.writeDisposableVisualGateFixtureFileSync({ targetPath: bTarget, disposableRootDir: bCand, content: 'overwrite' });
                      } catch {
                        wRefused = true;
                      }
                      try {
                        pol.removeDisposableVisualGateFixtureFileSync({ targetPath: bTarget, disposableRootDir: bCand });
                      } catch {
                        rmRefused = true;
                      }
                      if (!wRefused || !rmRefused || fs.readFileSync(bTarget, 'utf8') !== 'retained') {
                        omittedBoundsProtected = false;
                      }
                    }

                    const longRoot = fs.mkdtempSync(path.join(root, 'long4088-'));
                    const longWork = path.join(longRoot, 'work');
                    fs.mkdirSync(longWork, { mode: 0o700 });
                    let curLong = longRoot;
                    const longChain = [];
                    while (curLong.length < 4088) {
                      const seg = 'a'.repeat(Math.min(4088 - curLong.length - 1, 242));
                      curLong = curLong + '/' + seg;
                      fs.mkdirSync(curLong, { mode: 0o700 });
                      longChain.push(curLong);
                    }
                    const longPfd = fs.openSync(curLong, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                    const longVia = '/proc/self/fd/' + longPfd;
                    fs.writeFileSync(longVia + '/.meridian-disposable-visual-gate', 'disposable-visual-gate\\n', { mode: 0o600 });
                    fs.mkdirSync(longVia + '/sub', { mode: 0o700 });
                    const longSubFd = fs.openSync(longVia + '/sub', fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                    process.env.MERIDIAN_TMP_DIR = curLong + '/sub';
                    fs.mkdirSync(path.join(longWork, 'lt'), { mode: 0o700 });
                    const ltSt = fs.lstatSync(path.join(longWork, 'lt'));
                    const lwFd = fs.openSync(longWork, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                    const longVerdict = pol.retireOwnedEmptyDirectorySync(lwFd, 'lt', ltSt.dev, ltSt.ino);
                    fs.closeSync(lwFd);
                    const longSinks = pol.shutdownPersistentRetireDaemonSync();
                    const long4088SentinelClean =
                      longVerdict === 'retired' &&
                      fs.readdirSync('/proc/self/fd/' + longSubFd).length === 0;
                    fs.closeSync(longSubFd);
                    fs.rmdirSync(longVia + '/sub');
                    fs.unlinkSync(longVia + '/.meridian-disposable-visual-gate');
                    fs.closeSync(longPfd);
                    for (const lp of longChain.reverse()) fs.rmdirSync(lp);

                    const altRoot = fs.mkdtempSync(path.join(root, 'alt-cases-'));
                    const savedCwd = process.cwd();
                    const savedXdg = process.env.XDG_CONFIG_HOME;
                    const altUser = path.join(altRoot, 'real', 'config', 'meridian-workbench');
                    const altLedger = path.join(altRoot, 'ext-ledger');
                    const altPdfs = path.join(altRoot, 'ext-pdfs');
                    const altWork = path.join(altRoot, 'work');
                    const altDisp = path.join(altRoot, 'meridian-visual-gate-ledger-alt');
                    for (const md of [altUser, altLedger, altPdfs, altWork, altDisp, path.join(altRoot, 'real', 'sub')]) {
                      fs.mkdirSync(md, { recursive: true, mode: 0o700 });
                    }
                    fs.writeFileSync(path.join(altDisp, '.meridian-disposable-visual-gate'), 'disposable-visual-gate\\n', { mode: 0o600 });
                    fs.symlinkSync(altLedger, path.join(altUser, 'ledger'));
                    fs.symlinkSync(altPdfs, path.join(altLedger, 'pdfs'));
                    fs.symlinkSync(path.join(altRoot, 'real', 'sub'), path.join(altRoot, 'jump'));
                    process.env.XDG_CONFIG_HOME = altRoot + '/jump/../config';
                    process.env.MERIDIAN_TMP_DIR = altPdfs;
                    fs.mkdirSync(path.join(altWork, 'a1'), { mode: 0o700 });
                    const a1St = fs.lstatSync(path.join(altWork, 'a1'));
                    const awFd = fs.openSync(altWork, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                    const xdgVerdict = pol.retireOwnedEmptyDirectorySync(awFd, 'a1', a1St.dev, a1St.ino);
                    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
                    else process.env.XDG_CONFIG_HOME = savedXdg;
                    process.chdir(altRoot);
                    fs.mkdirSync(path.join(altWork, 'a2'), { mode: 0o700 });
                    const a2St = fs.lstatSync(path.join(altWork, 'a2'));
                    const relVerdict = pol.retireOwnedEmptyDirectorySync(awFd, 'a2', a2St.dev, a2St.ino, ['real/config/meridian-workbench']);
                    process.chdir(savedCwd);
                    fs.mkdirSync(path.join(altWork, 'a3'), { mode: 0o700 });
                    const a3St = fs.lstatSync(path.join(altWork, 'a3'));
                    const doubleSlashVerdict = pol.retireOwnedEmptyDirectorySync(awFd, 'a3', a3St.dev, a3St.ino, ['//']);
                    fs.closeSync(awFd);
                    pol.resolveWorkbenchLedgerDataDir({ userDataDir: altUser, envDataDir: altDisp, visualGateOutDir: path.join(altRoot, 'out') });
                    const movedPdfs = altPdfs + '-moved';
                    fs.renameSync(altPdfs, movedPdfs);
                    fs.mkdirSync(altPdfs, { mode: 0o700 });
                    process.env.MERIDIAN_TMP_DIR = movedPdfs;
                    pol.writeDisposableVisualGateFixtureFileSync({ targetPath: path.join(altDisp, 's.pdf'), disposableRootDir: altDisp, content: 'x' });
                    pol.removeDisposableVisualGateFixtureFileSync({ targetPath: path.join(altDisp, 's.pdf'), disposableRootDir: altDisp });
                    const altSinks = pol.shutdownPersistentRetireDaemonSync();
                    const xdgPosixAndRelCwdAndMovedClean =
                      xdgVerdict === 'retired' &&
                      relVerdict === 'retired' &&
                      doubleSlashVerdict === 'skipped' &&
                      fs.readdirSync(altPdfs).length === 0 &&
                      fs.readdirSync(movedPdfs).length === 0;

                    // Derived directories stay exclusively in exact-directory registry: a regular file named "ledger"
                    // inside userDataDir/ledger/pdfs must not break subsequent verification or omitted-durableRoots fixture ops:
                    const layoutRoot = fs.mkdtempSync(path.join(root, 'pdfs-ledger-file-'));
                    const layoutUser = path.join(layoutRoot, 'app');
                    const layoutCand = path.join(layoutRoot, 'meridian-visual-gate-ledger-ok');
                    fs.mkdirSync(path.join(layoutUser, 'ledger', 'pdfs'), { recursive: true, mode: 0o700 });
                    fs.mkdirSync(layoutCand, { mode: 0o700 });
                    fs.writeFileSync(path.join(layoutCand, '.meridian-disposable-visual-gate'), 'disposable-visual-gate\\n', { mode: 0o600 });
                    const layoutSel = pol.resolveWorkbenchLedgerDataDir({
                      userDataDir: layoutUser,
                      envDataDir: layoutCand,
                      visualGateOutDir: path.join(layoutRoot, 'out'),
                      tmpBaseDir: layoutRoot,
                    });
                    const layoutBefore = pol.verifyCanonicalDisposableVisualGateDir({ candidateDir: layoutCand });
                    fs.writeFileSync(path.join(layoutUser, 'ledger', 'pdfs', 'ledger'), 'inventory');
                    const layoutAfter = pol.verifyCanonicalDisposableVisualGateDir({ candidateDir: layoutCand });
                    const layoutExplicit = pol.verifyCanonicalDisposableVisualGateDir({ candidateDir: layoutCand, durableRoots: [layoutUser] });
                    const layoutDemo = path.join(layoutCand, 'demo.pdf');
                    pol.writeDisposableVisualGateFixtureFileSync({ targetPath: layoutDemo, disposableRootDir: layoutCand, content: 'demo' });
                    pol.removeDisposableVisualGateFixtureFileSync({ targetPath: layoutDemo, disposableRootDir: layoutCand });
                    const layoutSinks = pol.shutdownPersistentRetireDaemonSync();
                    // Also verify userDataDir/ledger itself as a regular file across initialization, omitted-root verify, explicit-root verify, and write/remove:
                    const lFileRoot = fs.mkdtempSync(path.join(root, 'ledger-self-file-'));
                    const lFileUser = path.join(lFileRoot, 'app');
                    const lFileCand = path.join(lFileRoot, 'meridian-visual-gate-ledger-ok2');
                    fs.mkdirSync(lFileUser, { recursive: true, mode: 0o700 });
                    fs.writeFileSync(path.join(lFileUser, 'ledger'), 'regular-ledger-file');
                    fs.mkdirSync(lFileCand, { mode: 0o700 });
                    fs.writeFileSync(path.join(lFileCand, '.meridian-disposable-visual-gate'), 'disposable-visual-gate\\n', { mode: 0o600 });
                    const lFileSel = pol.resolveWorkbenchLedgerDataDir({
                      userDataDir: lFileUser,
                      envDataDir: lFileCand,
                      visualGateOutDir: path.join(lFileRoot, 'out'),
                      tmpBaseDir: lFileRoot,
                    });
                    const lFileOmitVerify = pol.verifyCanonicalDisposableVisualGateDir({ candidateDir: lFileCand });
                    const lFileExpVerify = pol.verifyCanonicalDisposableVisualGateDir({ candidateDir: lFileCand, durableRoots: [lFileUser] });
                    const lFileDemo = path.join(lFileCand, 'demo2.pdf');
                    pol.writeDisposableVisualGateFixtureFileSync({ targetPath: lFileDemo, disposableRootDir: lFileCand, content: 'demo2' });
                    pol.removeDisposableVisualGateFixtureFileSync({ targetPath: lFileDemo, disposableRootDir: lFileCand });
                    pol.writeDisposableVisualGateFixtureFileSync({ targetPath: lFileDemo, disposableRootDir: lFileCand, durableRoots: [lFileUser], content: 'demo2b' });
                    pol.removeDisposableVisualGateFixtureFileSync({ targetPath: lFileDemo, disposableRootDir: lFileCand, durableRoots: [lFileUser] });
                    const lFileSinks = pol.shutdownPersistentRetireDaemonSync();

                    const pdfsLedgerRegularFileOk =
                      layoutSel.dataDir === layoutCand &&
                      layoutBefore.ok === true &&
                      layoutAfter.ok === true &&
                      layoutExplicit.ok === true &&
                      !fs.existsSync(layoutDemo) &&
                      lFileSel.dataDir === lFileCand &&
                      lFileOmitVerify.ok === true &&
                      lFileExpVerify.ok === true &&
                      !fs.existsSync(lFileDemo);

                    const extraR47SysSinks = [
                      ...symDurFreshSinks,
                      ...cacheReuseRecs,
                      ...omitDurSinks,
                      ...deepSentSinks,
                      ...deepPosixSinks,
                      ...longSinks,
                      ...altSinks,
                      ...layoutSinks,
                      ...lFileSinks,
                    ];
                    process.env.MERIDIAN_TMP_DIR = sinkRoot;

                    // Verify descriptor-bound + retireOwnedEmptyDirectorySync cleanup leaves unrelated directories untouched
                    // AND resists outer & inner check-to-use directory substitutions!
                    const oPathDir43 = 0o10000000 | fs.constants.O_DIRECTORY;
                    const unrel750 = path.join(sinkRoot, '.meridian-vgsink-999999-unrelated750');
                    const unrel750Sub = path.join(unrel750, 'empty-child');
                    fs.mkdirSync(unrel750, { mode: 0o750 });
                    fs.chmodSync(unrel750, 0o750);
                    fs.mkdirSync(unrel750Sub, { mode: 0o750 });
                    fs.chmodSync(unrel750Sub, 0o750);
                    const unrel000 = path.join(sinkRoot, '.meridian-vgsink-999999-unrelated000');
                    const unrel000Sub = path.join(unrel000, '.s-00000000000000000000000000000000');
                    fs.mkdirSync(unrel000, { mode: 0o700 });
                    fs.mkdirSync(unrel000Sub, { mode: 0o000 });
                    const unrel000SubFd = fs.openSync(unrel000Sub, oPathDir43);
                    fs.chmodSync(unrel000, 0o000);

                    // Create two extra daemon-owned sinks in sinkRoot specifically to test outer & inner substitution during cleanup:
                    const subTestWork = fs.mkdtempSync(path.join(root, 'cleansub-work-'));
                    const subTestWFd = fs.openSync(subTestWork, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                    fs.mkdirSync(path.join(subTestWork, 'one'), { mode: 0o700 });
                    const stOne = fs.lstatSync(path.join(subTestWork, 'one'));
                    pol.retireOwnedEmptyDirectorySync(subTestWFd, 'one', stOne.dev, stOne.ino);
                    const extraSinks1 = pol.shutdownPersistentRetireDaemonSync();
                    fs.mkdirSync(path.join(subTestWork, 'two'), { mode: 0o700 });
                    const stTwo = fs.lstatSync(path.join(subTestWork, 'two'));
                    pol.retireOwnedEmptyDirectorySync(subTestWFd, 'two', stTwo.dev, stTwo.ino);
                    const extraSinks2 = pol.shutdownPersistentRetireDaemonSync();
                    fs.closeSync(subTestWFd);
                    allOwnedSinks.push(...extraSinks1, ...extraSinks2);

                    const outerSubRec = extraSinks1[0];
                    const innerSubRec = extraSinks2[0];
                    const foreignOuterCleanSub = path.join(subTestWork, 'foreign-clean-outer-750');
                    const foreignInnerCleanSub = path.join(subTestWork, 'foreign-clean-inner-750');
                    fs.mkdirSync(foreignOuterCleanSub, { mode: 0o750 });
                    fs.chmodSync(foreignOuterCleanSub, 0o750);
                    fs.mkdirSync(foreignInnerCleanSub, { mode: 0o750 });
                    fs.chmodSync(foreignInnerCleanSub, 0o750);
                    const foreignOuterCleanFd = fs.openSync(foreignOuterCleanSub, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                    const foreignInnerCleanFd = fs.openSync(foreignInnerCleanSub, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);

                    // Switch MERIDIAN_TMP_DIR out of sinkRoot before running retirement-backed cleanup on sinkRoot!
                    const fallbackSysTmp = fs.existsSync('/dev/shm') ? '/dev/shm' : '/tmp';
                    process.env.MERIDIAN_TMP_DIR = fallbackSysTmp;
                    const sinkRootFd = fs.openSync(sinkRoot, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                    const ownedMap43 = new Map(allOwnedSinks.map((rec) => [rec.dev + ':' + rec.outerIno, rec.innerIno]));
                    const removeVerifiedSink43 = (parentFd, leafName, hooks = {}) => {
                      let outerPathFd = -1;
                      let outerDirFd = -1;
                      try {
                        try {
                          outerPathFd = fs.openSync('/proc/self/fd/' + parentFd + '/' + leafName, oPathDir43 | fs.constants.O_NOFOLLOW);
                        } catch {
                          return false;
                        }
                        const ost = fs.statSync('/proc/self/fd/' + outerPathFd);
                        const expInner = ownedMap43.get(ost.dev + ':' + ost.ino);
                        if (expInner === undefined || ost.isSymbolicLink() || !ost.isDirectory()) return false;
                        if (typeof hooks.afterOuterVerify === 'function') {
                          hooks.afterOuterVerify(ost, leafName);
                        }
                        fs.chmodSync('/proc/self/fd/' + outerPathFd, 0o700);
                        outerDirFd = fs.openSync('/proc/self/fd/' + outerPathFd, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                        fs.closeSync(outerPathFd);
                        outerPathFd = -1;
                        const ofst = fs.fstatSync(outerDirFd);
                        if (!ofst.isDirectory() || ofst.dev !== ost.dev || ofst.ino !== ost.ino) return false;
                        for (const c of fs.readdirSync('/proc/self/fd/' + outerDirFd)) {
                          let innerPathFd = -1;
                          let matchedInner = false;
                          try {
                            innerPathFd = fs.openSync('/proc/self/fd/' + outerDirFd + '/' + c, oPathDir43 | fs.constants.O_NOFOLLOW);
                            const cst = fs.statSync('/proc/self/fd/' + innerPathFd);
                            if (!cst.isSymbolicLink() && cst.isDirectory() && cst.dev === ost.dev && cst.ino === expInner) {
                              if (typeof hooks.afterInnerVerify === 'function') {
                                hooks.afterInnerVerify(outerDirFd, c, cst);
                              }
                              fs.chmodSync('/proc/self/fd/' + innerPathFd, 0o700);
                              matchedInner = true;
                            }
                          } catch {
                            matchedInner = false;
                          } finally {
                            if (innerPathFd >= 0) fs.closeSync(innerPathFd);
                          }
                          if (matchedInner) {
                            pol.retireOwnedEmptyDirectorySync(outerDirFd, c, ost.dev, expInner);
                          }
                        }
                        fs.closeSync(outerDirFd);
                        outerDirFd = -1;
                        return pol.retireOwnedEmptyDirectorySync(parentFd, leafName, ost.dev, ost.ino) === 'retired';
                      } finally {
                        if (outerDirFd >= 0) { try { fs.closeSync(outerDirFd); } catch {} }
                        if (outerPathFd >= 0) { try { fs.closeSync(outerPathFd); } catch {} }
                      }
                    };
                    let outerCleanSubInjected = false;
                    let innerCleanSubInjected = false;
                    for (const sName of fs.readdirSync(sinkRoot)) {
                      removeVerifiedSink43(sinkRootFd, sName, {
                        afterOuterVerify: (ost, leaf) => {
                          if (!outerCleanSubInjected && outerSubRec && ost.ino === outerSubRec.outerIno) {
                            const curP = path.join(sinkRoot, leaf);
                            const asideP = path.join(sinkRoot, '.reloc-clean-outer');
                            fs.renameSync(curP, asideP);
                            fs.renameSync(foreignOuterCleanSub, curP);
                            outerCleanSubInjected = true;
                          }
                        },
                        afterInnerVerify: (odfd, childName, cst) => {
                          if (!innerCleanSubInjected && innerSubRec && cst.ino === innerSubRec.innerIno) {
                            const childP = '/proc/self/fd/' + odfd + '/' + childName;
                            const asideC = '/proc/self/fd/' + odfd + '/.reloc-clean-inner';
                            fs.renameSync(childP, asideC);
                            fs.renameSync(foreignInnerCleanSub, childP);
                            innerCleanSubInjected = true;
                          }
                        },
                      });
                    }
                    fs.closeSync(sinkRootFd);
                    // Also clean the fallback sinks allocated in fallbackSysTmp during isolation subtests using descriptor-bound helper:
                    const sysFallbackSinks = [...durIsoSinks, ...aliasIsoSinks, ...extraR47SysSinks];
                    if (sysFallbackSinks.length > 0) {
                      const sysFd = fs.openSync(fallbackSysTmp, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
                      const sysMap = new Map(sysFallbackSinks.map((rec) => [rec.dev + ':' + rec.outerIno, rec.innerIno]));
                      for (const rec of sysFallbackSinks) {
                        ownedMap43.set(rec.dev + ':' + rec.outerIno, rec.innerIno);
                      }
                      for (const sName of fs.readdirSync(fallbackSysTmp)) {
                        if (!sName.startsWith('.meridian-vgsink-')) continue;
                        let opf = -1;
                        try {
                          opf = fs.openSync('/proc/self/fd/' + sysFd + '/' + sName, oPathDir43 | fs.constants.O_NOFOLLOW);
                          const ost = fs.statSync('/proc/self/fd/' + opf);
                          if (!sysMap.has(ost.dev + ':' + ost.ino)) continue;
                        } catch {
                          continue;
                        } finally {
                          if (opf >= 0) fs.closeSync(opf);
                        }
                        removeVerifiedSink43(sysFd, sName);
                      }
                      fs.closeSync(sysFd);
                    }
                    pol.shutdownPersistentRetireDaemonSync();

                    const foreignOuterCleanAfter = fs.fstatSync(foreignOuterCleanFd);
                    const foreignInnerCleanAfter = fs.fstatSync(foreignInnerCleanFd);
                    const cleanOuterSubMode = (foreignOuterCleanAfter.mode & 0o777).toString(8);
                    const cleanOuterSubNlink = foreignOuterCleanAfter.nlink;
                    const cleanInnerSubMode = (foreignInnerCleanAfter.mode & 0o777).toString(8);
                    const cleanInnerSubNlink = foreignInnerCleanAfter.nlink;
                    fs.closeSync(foreignOuterCleanFd);
                    fs.closeSync(foreignInnerCleanFd);

                    const unrel750Preserved =
                      fs.existsSync(unrel750) &&
                      (fs.lstatSync(unrel750).mode & 0o777).toString(8) === '750' &&
                      fs.lstatSync(unrel750).nlink === 3 &&
                      fs.existsSync(unrel750Sub) &&
                      (fs.lstatSync(unrel750Sub).mode & 0o777).toString(8) === '750';
                    const unrel000Preserved =
                      fs.existsSync(unrel000) &&
                      (fs.lstatSync(unrel000).mode & 0o777).toString(8) === '0' &&
                      fs.lstatSync(unrel000).nlink === 3 &&
                      (fs.statSync('/proc/self/fd/' + unrel000SubFd).mode & 0o777).toString(8) === '0' &&
                      fs.statSync('/proc/self/fd/' + unrel000SubFd).nlink === 2;
                    fs.closeSync(unrel000SubFd);

                    fs.writeFileSync(
                      ${JSON.stringify(outFile43)},
                      JSON.stringify({
                        results,
                        gnuMvCallsWhenUnavail,
                        pyWatchStatuses,
                        guardedExitChecks,
                        negBaselineStatus,
                        negReplacementOccurred,
                        negQuarantinedContent,
                        negDisplacedDistinctNewerIno,
                        negBaselineTargetAbsent,
                        prctlVerdict,
                        prctlKept,
                        warmVerdict,
                        midHookFired,
                        midVerdict,
                        targetRetired,
                        foreignNlinkAfterShutdown,
                        initHookPatched,
                        initInterventionConfirmed,
                        initVerdict,
                        initTargetRetired,
                        foreignInitMode,
                        foreignInitNlink,
                        innerHookPatched,
                        innerInterventionConfirmed,
                        innerVerdict,
                        innerTargetRetired,
                        foreignInner1DuringMode,
                        foreignInner2DuringMode,
                        foreignInner1AfterMode,
                        foreignInner2AfterMode,
                        foreignInner1Nlink,
                        foreignInner2Nlink,
                        shutHookPatched,
                        shutInterventionConfirmed,
                        shutVerdict,
                        shutTargetRetired,
                        foreignShutMode,
                        foreignShutNlink,
                        heldShutSealed,
                        airVerdict,
                        airInnerRem,
                        durDirectVerdict,
                        durProtectedClean,
                        aliasRetireVerdict,
                        aliasedSubClean,
                        aliasedLedgerRecursiveRmOk,
                        symExtLedgerClean,
                        symExtPdfsClean,
                        cacheReuseLedgerAllocatedDistinctSink,
                        cacheReuseAllocatedDistinctSink,
                        omitUserDataClean,
                        deepSentVerdict,
                        deep35SentinelClean,
                        deepPosixVerdict,
                        deep35PosixDurableClean,
                        omittedBoundsProtected,
                        long4088SentinelClean,
                        xdgPosixAndRelCwdAndMovedClean,
                        pdfsLedgerRegularFileOk,
                        outerCleanSubInjected,
                        innerCleanSubInjected,
                        cleanOuterSubMode,
                        cleanOuterSubNlink,
                        cleanInnerSubMode,
                        cleanInnerSubNlink,
                        unrel750Preserved,
                        unrel000Preserved,
                      })
                    );
                  `;
                  const sub43 = origSpawnSync(
                    rt.bin,
                    ['--max-old-space-size=192', '--input-type=module', '-e', r43Script],
                    {
                      stdio: 'ignore',
                      env: { ...rt.env, MERIDIAN_TMP_DIR: privateSinkDir43 },
                    }
                  );
                  expect(sub43.status, `r43 ${rt.label} signal=${sub43.signal}`).toBe(0);
                  const parsed43 = JSON.parse(fs.readFileSync(outFile43, 'utf8')) as Record<
                    string,
                    unknown
                  >;
                  expect(parsed43, `r43 ${rt.label}`).toEqual({
                    results: [
                      {
                        key: 'gnuPreMoveUnavail:new',
                        injected: true,
                        body: 'newer',
                        owned: 1,
                        newer: 1,
                        indep: -1,
                      },
                      {
                        key: 'gnuPreMoveUnavail:remove',
                        injected: true,
                        body: 'newer',
                        owned: 1,
                        newer: 1,
                        indep: -1,
                      },
                      {
                        key: 'fallbackBefore:new',
                        injected: true,
                        body: 'newer',
                        owned: 1,
                        newer: 1,
                        indep: -1,
                      },
                      {
                        key: 'fallbackBefore:remove',
                        injected: true,
                        body: 'newer',
                        owned: 1,
                        newer: 1,
                        indep: -1,
                      },
                      {
                        key: 'fallbackBetween:new',
                        injected: true,
                        body: 'newer',
                        owned: 1,
                        newer: -1,
                        indep: -1,
                      },
                      {
                        key: 'fallbackBetween:remove',
                        injected: true,
                        body: 'newer',
                        owned: 1,
                        newer: -1,
                        indep: -1,
                      },
                      {
                        key: 'fallbackBetweenNoPyInotify:new',
                        injected: true,
                        body: 'newer',
                        owned: 1,
                        newer: 1,
                        indep: -1,
                      },
                      {
                        key: 'fallbackBetweenNoPyInotify:remove',
                        injected: true,
                        body: 'newer',
                        owned: 1,
                        newer: 1,
                        indep: -1,
                      },
                      {
                        key: 'fallbackBetweenNoSrcWatch:new',
                        injected: true,
                        body: 'newer',
                        owned: 1,
                        newer: 1,
                        indep: -1,
                      },
                      {
                        key: 'fallbackBetweenNoSrcWatch:remove',
                        injected: true,
                        body: 'newer',
                        owned: 1,
                        newer: 1,
                        indep: -1,
                      },
                      {
                        key: 'fallbackBetweenNoDstWatch:new',
                        injected: true,
                        body: 'newer',
                        owned: 1,
                        newer: 1,
                        indep: -1,
                      },
                      {
                        key: 'fallbackBetweenNoDstWatch:remove',
                        injected: true,
                        body: 'newer',
                        owned: 1,
                        newer: 1,
                        indep: -1,
                      },
                      {
                        key: 'noPyInotifyPureIntact:new',
                        injected: true,
                        body: 'ours',
                        owned: 1,
                        newer: -1,
                        indep: -1,
                      },
                      {
                        key: 'noPyInotifyPureIntact:remove',
                        injected: true,
                        body: 'ours',
                        owned: 1,
                        newer: -1,
                        indep: -1,
                      },
                      {
                        key: 'fallbackAfter:new',
                        injected: true,
                        body: null,
                        owned: 0,
                        newer: -1,
                        indep: 1,
                      },
                      {
                        key: 'fallbackAfter:remove',
                        injected: true,
                        body: null,
                        owned: 0,
                        newer: -1,
                        indep: 1,
                      },
                      {
                        key: 'evacOK:remove',
                        injected: true,
                        body: 'newer',
                        owned: 1,
                        newer: 1,
                        indep: 0,
                      },
                      {
                        key: 'evacLost:remove',
                        injected: true,
                        body: 'newer',
                        owned: 1,
                        newer: 1,
                        indep: 0,
                      },
                      {
                        key: 'restoreLost:remove',
                        injected: true,
                        body: null,
                        owned: 1,
                        newer: -1,
                        indep: 1,
                      },
                    ],
                    gnuMvCallsWhenUnavail: 0,
                    pyWatchStatuses: Array(6).fill(18),
                    guardedExitChecks: [
                      {
                        key: 'fallbackBetweenNoPyInotify:new',
                        status: 18,
                        reachedRenameBoundary: false,
                        quarantineEmptyAtExit: true,
                        origIntactAtExit: true,
                      },
                      {
                        key: 'fallbackBetweenNoPyInotify:remove',
                        status: 18,
                        reachedRenameBoundary: false,
                        quarantineEmptyAtExit: true,
                        origIntactAtExit: true,
                      },
                      {
                        key: 'fallbackBetweenNoSrcWatch:new',
                        status: 18,
                        reachedRenameBoundary: false,
                        quarantineEmptyAtExit: true,
                        origIntactAtExit: true,
                      },
                      {
                        key: 'fallbackBetweenNoSrcWatch:remove',
                        status: 18,
                        reachedRenameBoundary: false,
                        quarantineEmptyAtExit: true,
                        origIntactAtExit: true,
                      },
                      {
                        key: 'fallbackBetweenNoDstWatch:new',
                        status: 18,
                        reachedRenameBoundary: false,
                        quarantineEmptyAtExit: true,
                        origIntactAtExit: true,
                      },
                      {
                        key: 'fallbackBetweenNoDstWatch:remove',
                        status: 18,
                        reachedRenameBoundary: false,
                        quarantineEmptyAtExit: true,
                        origIntactAtExit: true,
                      },
                    ],
                    negBaselineStatus: 0,
                    negReplacementOccurred: true,
                    negQuarantinedContent: 'newer-neg-control',
                    negDisplacedDistinctNewerIno: true,
                    negBaselineTargetAbsent: true,
                    prctlVerdict: 'skipped',
                    prctlKept: true,
                    warmVerdict: 'retired',
                    midHookFired: true,
                    midVerdict: 'incomplete_cleanup',
                    targetRetired: true,
                    foreignNlinkAfterShutdown: 2,
                    initHookPatched: true,
                    initInterventionConfirmed: true,
                    initVerdict: 'retired',
                    initTargetRetired: true,
                    foreignInitMode: '700',
                    foreignInitNlink: 2,
                    innerHookPatched: true,
                    innerInterventionConfirmed: true,
                    innerVerdict: 'retired',
                    innerTargetRetired: true,
                    foreignInner1DuringMode: '750',
                    foreignInner2DuringMode: '750',
                    foreignInner1AfterMode: '750',
                    foreignInner2AfterMode: '750',
                    foreignInner1Nlink: 2,
                    foreignInner2Nlink: 2,
                    shutHookPatched: true,
                    shutInterventionConfirmed: true,
                    shutVerdict: 'retired',
                    shutTargetRetired: true,
                    foreignShutMode: '750',
                    foreignShutNlink: 2,
                    heldShutSealed: true,
                    airVerdict: 'retired',
                    airInnerRem: 0,
                    durDirectVerdict: 'retired',
                    durProtectedClean: true,
                    aliasRetireVerdict: 'retired',
                    aliasedSubClean: true,
                    aliasedLedgerRecursiveRmOk: true,
                    symExtLedgerClean: true,
                    symExtPdfsClean: true,
                    cacheReuseLedgerAllocatedDistinctSink: true,
                    cacheReuseAllocatedDistinctSink: true,
                    omitUserDataClean: true,
                    deepSentVerdict: 'retired',
                    deep35SentinelClean: true,
                    deepPosixVerdict: 'retired',
                    deep35PosixDurableClean: true,
                    omittedBoundsProtected: true,
                    long4088SentinelClean: true,
                    xdgPosixAndRelCwdAndMovedClean: true,
                    pdfsLedgerRegularFileOk: true,
                    outerCleanSubInjected: true,
                    innerCleanSubInjected: true,
                    cleanOuterSubMode: '750',
                    cleanOuterSubNlink: 2,
                    cleanInnerSubMode: '750',
                    cleanInnerSubNlink: 2,
                    unrel750Preserved: true,
                    unrel000Preserved: true,
                  });
                }
              }
            }
          }
        }
      }

      // 2. P1-11-B: Consumed Spotify banner ownership across all 11 structures + production syncSpotifySavedPodcasts()!
      {
        const card = (name: string) =>
          `<article><a href="/show/showR29${name.replace(/[^a-zA-Z0-9]/g, '').padEnd(9, '0').slice(0, 9)}">${name}</a></article>`;
        const grid = (inner: string, attrs = '') =>
          `<div data-testid="showsGrid"${attrs ? ` ${attrs}` : ''}>${inner}</div>`;
        const control = `<section aria-label="Your Shows">${grid(card('Control'))}</section>`;
        const banner = `<div title="Recommended">${card('FeatA')}${card('FeatB')}</div>`;
        const featured = grid(card('Promo'));
        const heading = '<h2>Recommended</h2>';
        const cases: Record<string, { html: string; expected: string }> = {
          completed: { html: `<div>${heading}${featured}</div>`, expected: '0111' },
          direct: { html: `${heading}${featured}`, expected: '0001' },
          pending: { html: banner, expected: '0111' },
          unwrapped: { html: `${banner}${featured}`, expected: '0111' },
          consumedCard: { html: `${banner}${card('Promo')}`, expected: '0111' },
          wrappedConsumed: { html: `<div>${banner}${featured}</div>`, expected: '0111' },
          wrappedCard: { html: `<div>${banner}${card('Promo')}</div>`, expected: '0111' },
          crossed: { html: `<div>${banner}</div>${featured}`, expected: '0111' },
          wrappedTail: { html: `${banner}<div>${featured}</div>`, expected: '0111' },
          firstWrap: { html: `<div>${heading}</div><div>${featured}</div>`, expected: '0001' },
          trailing: { html: `<div>${heading}${featured}${banner}</div>`, expected: '0111' },
        };
        const targets = [
          grid(card('Saved')),
          grid(card('Saved'), 'aria-label="Your Shows"'),
          grid(`<h2>Your Shows</h2>${card('Saved')}`),
          `<h2>Your Shows</h2>${grid(card('Saved'))}`,
        ];
        const fn = staticDomReader(
          'location',
          'document',
          `return (${STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim().replace(/;$/, '')});`
        );
        for (const [caseName, spec] of Object.entries(cases)) {
          const bits: string[] = [];
          for (const tgt of targets) {
            const dom = parseHTML(`<!doctype html><html><body><main>${control}${spec.html}${tgt}</main></body></html>`);
            const res = (await fn(
              { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
              dom.document
            )) as { entries: Array<{ title: string }> };
            bits.push(res.entries.some((e) => e.title === 'Saved') ? '1' : '0');
          }
          expect(bits.join(''), caseName).toBe(spec.expected);
        }

        // Verify via production syncSpotifySavedPodcasts() on `banner -> grid -> labeled` and `banner -> card -> headed`!
        for (const prodHtml of [
          `<!doctype html><html><body><main>${control}${banner}${featured}${targets[1]}</main></body></html>`,
          `<!doctype html><html><body><main>${control}${banner}${card('Promo')}${targets[2]}</main></body></html>`,
        ]) {
          let prodTitles: string[] = [];
          const rep = await syncSpotifySavedPodcasts(
            {
              mediaView: { webContents: {} } as never,
              safeLoadMediaURL: async () => ({ committed: true }) as never,
              withBackgroundMediaDocument: async (_url, cb) =>
                cb({
                  getURL: () => 'https://open.spotify.com/collection/podcasts',
                  executeJavaScript: async (code: string) => {
                    const dom = parseHTML(prodHtml);
                    const runner = staticDomReader(
                      'location',
                      'document',
                      `return (${code.trim().replace(/;$/, '')});`
                    );
                    return runner(
                      { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                      dom.document
                    );
                  },
                } as never),
            },
            {
              call: async (_op: string, param: unknown) => {
                prodTitles = ((param as { entries: Array<{ title: string }> })?.entries ?? []).map(
                  (e) => e.title
                );
                return {
                  platform: 'spotify',
                  authenticated: true,
                  imported: prodTitles.length,
                  updated: 0,
                  skipped: 0,
                  ambiguous: [],
                  warnings: [],
                } as never;
              },
            }
          );
          expect(prodTitles).toEqual(['Control', 'Saved']);
          expect(rep.warnings).toEqual([]);
        }
      }

      // 3. P2-05: Multi-column physical-row coverage (2-col flat [200,300,410,200], 2-col [role="row"] [150,300,200,550,150])
      //    AND unseen trailing/middle oversized gap warnings ([200,300,650], 2-col [200,650,150,150])!
      {
        const runProdVirtualR29 = async (
          heights: number[],
          cols = 1,
          wrapRow = false
        ): Promise<{ titles: string[]; warnings: string[] }> => {
          const vh = 600;
          const total = heights.reduce((a, b) => a + b, 0);
          let top = 0;
          const vDom = parseHTML(`<!doctype html><html><body>
            <main>
              <div id="v29-vp" data-overlayscrollbars-viewport="true">
                <div id="v29-grid" data-testid="showsGrid"></div>
              </div>
            </main>
          </body></html>`);
          const render = () => {
            const g = vDom.document.getElementById('v29-grid')!;
            let y = 0;
            const visRows: number[] = [];
            for (let i = 0; i < heights.length; i++) {
              if (y >= top && y + heights[i]! <= top + vh) visRows.push(i);
              y += heights[i]!;
            }
            g.innerHTML = visRows
              .map((rIdx) => {
                const rowCards = Array.from({ length: cols }, (_, cIdx) => {
                  const idNum = rIdx * cols + cIdx;
                  return `<article><a href="/show/showR29V${String(idNum).padStart(6, '0')}">Row${idNum}</a></article>`;
                }).join('');
                return wrapRow ? `<div role="row">${rowCards}</div>` : rowCards;
              })
              .join('');
            Array.from(g.querySelectorAll('article')).forEach((el, k) => {
              const rIdx = visRows[Math.floor(k / cols)]!;
              (
                el as unknown as { getBoundingClientRect: () => { height: number } }
              ).getBoundingClientRect = () => ({ height: heights[rIdx]! });
            });
          };
          render();
          Object.defineProperties(vDom.document.getElementById('v29-vp')!, {
            clientHeight: { configurable: true, get: () => vh },
            scrollHeight: { configurable: true, get: () => total },
            scrollTop: {
              configurable: true,
              get: () => top,
              set: (v: number) => {
                const clamped = Math.min(Math.max(0, total - vh), Math.max(0, v));
                if (clamped !== top) {
                  top = clamped;
                  render();
                }
              },
            },
          });
          let importedTitles: string[] = [];
          const rep = await syncSpotifySavedPodcasts(
            {
              mediaView: { webContents: {} } as never,
              safeLoadMediaURL: async () => ({ committed: true }) as never,
              withBackgroundMediaDocument: async (_url, cb) =>
                cb({
                  getURL: () => 'https://open.spotify.com/collection/podcasts',
                  executeJavaScript: async (code: string) => {
                    const runner = staticDomReader(
                      'location',
                      'document',
                      `return (${code.trim().replace(/;$/, '')});`
                    );
                    return runner(
                      { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                      vDom.document
                    );
                  },
                } as never),
            },
            {
              call: async (_op: string, param: unknown) => {
                importedTitles = (
                  (param as { entries: Array<{ title: string }> })?.entries ?? []
                ).map((e) => e.title);
                return {
                  platform: 'spotify',
                  authenticated: true,
                  imported: importedTitles.length,
                  updated: 0,
                  skipped: 0,
                  ambiguous: [],
                  warnings: [],
                } as never;
              },
            }
          );
          return { titles: importedTitles, warnings: rep.warnings };
        };

        const r2ColFlat = await runProdVirtualR29([200, 300, 410, 200], 2, false);
        expect(r2ColFlat.titles).toEqual(Array.from({ length: 8 }, (_, i) => `Row${i}`));
        expect(r2ColFlat.warnings).toEqual([]);

        const r2ColWrap = await runProdVirtualR29([150, 300, 200, 550, 150], 2, true);
        expect(r2ColWrap.titles).toEqual(Array.from({ length: 10 }, (_, i) => `Row${i}`));
        expect(r2ColWrap.warnings).toEqual([]);

        const rTrailing650 = await runProdVirtualR29([200, 300, 650], 1, false);
        expect(rTrailing650.titles).toEqual(['Row0', 'Row1']);
        expect(rTrailing650.warnings.length).toBe(1);

        const rMid2Col650 = await runProdVirtualR29([200, 650, 150, 150], 2, false);
        expect(rMid2Col650.titles).toEqual(['Row0', 'Row1', 'Row4', 'Row5', 'Row6', 'Row7']);
        expect(rMid2Col650.warnings.length).toBe(1);

        // Coordinate-bearing multi-column cards with inner anchor vertical offset (`anchor: 12`) & CSS row gap/padding (`gap: 16, pad: 30`)!
        const runCoordVirtualR30 = async (
          heights: number[],
          opts: { cols?: number; wrapRow?: boolean; gap?: number; pad?: number; anchorSkew?: number } = {}
        ) => {
          const cols = opts.cols ?? 2;
          const gap = opts.gap ?? 0;
          const pad = opts.pad ?? 0;
          const anchorSkew = opts.anchorSkew ?? 0;
          const vh = 600;
          const total = heights.reduce((a, b) => a + b, pad) + gap * Math.max(0, heights.length - 1);
          let top = 0;
          const vDom = parseHTML(`<!doctype html><html><body>
            <main>
              <div id="v30-vp" data-overlayscrollbars-viewport="true">
                <div id="v30-grid" data-testid="showsGrid"></div>
              </div>
            </main>
          </body></html>`);
          const vpEl = vDom.document.getElementById('v30-vp')!;
          (vpEl as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => ({
            top: 0,
            bottom: vh,
            height: vh,
            left: 0,
            width: 800,
          });
          const render = () => {
            const g = vDom.document.getElementById('v30-grid')!;
            let y = pad;
            const vis: number[] = [];
            const ys: number[] = [];
            for (let i = 0; i < heights.length; i++) {
              ys.push(y - top);
              if (y >= top && y + heights[i]! <= top + vh) vis.push(i);
              y += heights[i]! + gap;
            }
            g.innerHTML = vis
              .map((rIdx) => {
                const list = Array.from({ length: cols }, (_, cIdx) => {
                  const idNum = rIdx * cols + cIdx;
                  return `<article><a href="/show/showR30V${String(idNum).padStart(6, '0')}">Row${idNum}</a></article>`;
                }).join('');
                return opts.wrapRow ? `<div role="row">${list}</div>` : list;
              })
              .join('');
            Array.from(g.querySelectorAll('article')).forEach((el, k) => {
              const rIdx = vis[Math.floor(k / cols)]!;
              const cIdx = k % cols;
              (el as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => ({
                top: ys[rIdx]!,
                bottom: ys[rIdx]! + heights[rIdx]!,
                height: heights[rIdx]!,
                left: cIdx * 200,
                width: 200,
              });
              if (anchorSkew && el.firstElementChild) {
                (
                  el.firstElementChild as unknown as { getBoundingClientRect: () => unknown }
                ).getBoundingClientRect = () => ({
                  top: ys[rIdx]! + 10 + anchorSkew * cIdx,
                  height: 20,
                });
              }
            });
            if (opts.wrapRow) {
              Array.from(g.querySelectorAll('[role="row"]')).forEach((el, k) => {
                const rIdx = vis[k]!;
                (el as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => ({
                  top: ys[rIdx]!,
                  bottom: ys[rIdx]! + heights[rIdx]!,
                  height: heights[rIdx]!,
                  left: 0,
                  width: 400,
                });
              });
            }
          };
          render();
          Object.defineProperties(vpEl, {
            clientHeight: { configurable: true, get: () => vh },
            scrollHeight: { configurable: true, get: () => total },
            scrollTop: {
              configurable: true,
              get: () => top,
              set: (v: number) => {
                const clamped = Math.min(Math.max(0, total - vh), Math.max(0, v));
                if (clamped !== top) {
                  top = clamped;
                  render();
                }
              },
            },
          });
          let importedTitles: string[] = [];
          const rep = await syncSpotifySavedPodcasts(
            {
              mediaView: { webContents: {} } as never,
              safeLoadMediaURL: async () => ({ committed: true }) as never,
              withBackgroundMediaDocument: async (_url, cb) =>
                cb({
                  getURL: () => 'https://open.spotify.com/collection/podcasts',
                  executeJavaScript: async (code: string) => {
                    const runner = staticDomReader(
                      'location',
                      'document',
                      `return (${code.trim().replace(/;$/, '')});`
                    );
                    return runner(
                      { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                      vDom.document
                    );
                  },
                } as never),
            },
            {
              call: async (_op: string, param: unknown) => {
                importedTitles = (
                  (param as { entries: Array<{ title: string }> })?.entries ?? []
                ).map((e) => e.title);
                return {
                  platform: 'spotify',
                  authenticated: true,
                  imported: importedTitles.length,
                  updated: 0,
                  skipped: 0,
                  ambiguous: [],
                  warnings: [],
                } as never;
              },
            }
          );
          return { titles: importedTitles, warnings: rep.warnings };
        };

        const rSkewAnchor = await runCoordVirtualR30([150, 150, 350, 300], {
          cols: 2,
          anchorSkew: 12,
        });
        expect(rSkewAnchor.titles).toEqual(Array.from({ length: 8 }, (_, i) => `Row${i}`));
        expect(rSkewAnchor.warnings).toEqual([]);

        const rPaddedGapped = await runCoordVirtualR30([150, 150, 150, 150, 550], {
          cols: 2,
          wrapRow: true,
          gap: 16,
          pad: 30,
        });
        expect(rPaddedGapped.titles).toEqual(Array.from({ length: 10 }, (_, i) => `Row${i}`));
        expect(rPaddedGapped.warnings).toEqual([]);

        // Bordered scroller (`clientTop: 1`), explicit `<tr><td>` row wrappers, coordinate-free padded/oversized gaps,
        // `601px` boundary detection, and linear `O(N)` grouping complexity instrumentation!
        const runExtendedVirtualR31 = async (
          heights: number[],
          opts: {
            cols?: number;
            coords?: boolean;
            rowTag?: '' | 'div' | 'tr';
            gap?: number;
            pad?: number;
            bot?: number;
            border?: number;
          } = {}
        ) => {
          const cols = opts.cols ?? 2;
          const coords = opts.coords ?? false;
          const rowTag = opts.rowTag ?? '';
          const gap = opts.gap ?? 0;
          const pad = opts.pad ?? 0;
          const bot = opts.bot ?? 0;
          const border = opts.border ?? 0;
          const vh = 600;
          const total = heights.reduce((a, b) => a + b, pad + bot) + gap * Math.max(0, heights.length - 1);
          let top = 0;
          const vDom = parseHTML(`<!doctype html><html><body>
            <main>
              <div id="v31-vp" data-overlayscrollbars-viewport="true">
                <div id="v31-grid" data-testid="showsGrid"></div>
              </div>
            </main>
          </body></html>`);
          const vpEl = vDom.document.getElementById('v31-vp')!;
          (vpEl as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => ({
            top: 0,
            bottom: vh + border * 2,
            height: vh + border * 2,
            left: 0,
            width: 800,
          });
          const render = () => {
            const g = vDom.document.getElementById('v31-grid')!;
            let y = pad;
            const vis: number[] = [];
            const ys: number[] = [];
            for (let i = 0; i < heights.length; i++) {
              ys.push(y - top + border);
              if (y >= top && y + heights[i]! <= top + vh) vis.push(i);
              y += heights[i]! + gap;
            }
            g.innerHTML = vis
              .map((rIdx) => {
                const list = Array.from({ length: cols }, (_, cIdx) => {
                  const idNum = rIdx * cols + cIdx;
                  return `<article><a href="/show/showR31V${String(idNum).padStart(6, '0')}">Row${idNum}</a></article>`;
                }).join('');
                if (rowTag === 'tr') return `<tr><td>${list}</td></tr>`;
                if (rowTag === 'div') return `<div role="row">${list}</div>`;
                return list;
              })
              .join('');
            const mkRect = (rIdx: number, cIdx: number) => ({
              height: heights[rIdx]!,
              ...(coords
                ? {
                    top: ys[rIdx]!,
                    bottom: ys[rIdx]! + heights[rIdx]!,
                    left: cIdx * 200,
                    width: 200,
                  }
                : {}),
            });
            Array.from(g.querySelectorAll('article')).forEach((el, k) => {
              const rIdx = vis[Math.floor(k / cols)]!;
              const cIdx = k % cols;
              (el as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () =>
                mkRect(rIdx, cIdx);
            });
            if (rowTag) {
              Array.from(g.querySelectorAll('[role="row"], tr')).forEach((el, k) => {
                const rIdx = vis[k]!;
                (el as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () =>
                  mkRect(rIdx, 0);
              });
            }
          };
          render();
          Object.defineProperties(vpEl, {
            clientTop: { configurable: true, get: () => border },
            clientHeight: { configurable: true, get: () => vh },
            scrollHeight: { configurable: true, get: () => total },
            scrollTop: {
              configurable: true,
              get: () => top,
              set: (v: number) => {
                const clamped = Math.min(Math.max(0, total - vh), Math.max(0, v));
                if (clamped !== top) {
                  top = clamped;
                  render();
                }
              },
            },
          });
          let importedTitles: string[] = [];
          const rep = await syncSpotifySavedPodcasts(
            {
              mediaView: { webContents: {} } as never,
              safeLoadMediaURL: async () => ({ committed: true }) as never,
              withBackgroundMediaDocument: async (_url, cb) =>
                cb({
                  getURL: () => 'https://open.spotify.com/collection/podcasts',
                  executeJavaScript: async (code: string) => {
                    const runner = staticDomReader(
                      'location',
                      'document',
                      `return (${code.trim().replace(/;$/, '')});`
                    );
                    return runner(
                      { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                      vDom.document
                    );
                  },
                } as never),
            },
            {
              call: async (_op: string, param: unknown) => {
                importedTitles = (
                  (param as { entries: Array<{ title: string }> })?.entries ?? []
                ).map((e) => e.title);
                return {
                  platform: 'spotify',
                  authenticated: true,
                  imported: importedTitles.length,
                  updated: 0,
                  skipped: 0,
                  ambiguous: [],
                  warnings: [],
                } as never;
              },
            }
          );
          return { titles: importedTitles, warnings: rep.warnings };
        };

        // 1px viewport border (`clientTop = 1`) on 2-col [150, 150, 350, 300] -> 8/8 harvested, 0 warnings!
        const rBordered = await runExtendedVirtualR31([150, 150, 350, 300], {
          cols: 2,
          coords: true,
          border: 1,
        });
        expect(rBordered.titles).toEqual(Array.from({ length: 8 }, (_, i) => `Row${i}`));
        expect(rBordered.warnings).toEqual([]);

        // Explicit `<tr><td>` row wrappers on 2-col [150, 300, 200, 550, 150] -> 10/10 harvested, 0 warnings!
        const rTrRows = await runExtendedVirtualR31([150, 300, 200, 550, 150], {
          cols: 2,
          coords: true,
          rowTag: 'tr',
        });
        expect(rTrRows.titles).toEqual(Array.from({ length: 10 }, (_, i) => `Row${i}`));
        expect(rTrRows.warnings).toEqual([]);

        // Unverified gaps & 601px boundary rows MUST emit incomplete-scroll warnings (zero silent omissions)!
        const rCoordFree650 = await runExtendedVirtualR31([100, 200, 650, 100], {
          cols: 2,
          coords: false,
        });
        expect(rCoordFree650.titles).toHaveLength(6);
        expect(rCoordFree650.warnings).toHaveLength(1);

        const rCoordFreePadded560 = await runExtendedVirtualR31([100, 200, 560, 100], {
          cols: 2,
          coords: false,
          gap: 16,
          pad: 30,
          bot: 16,
        });
        expect(rCoordFreePadded560.titles).toHaveLength(6);
        expect(rCoordFreePadded560.warnings).toHaveLength(1);

        const rCoord601Mid = await runExtendedVirtualR31([150, 601, 150], {
          cols: 2,
          coords: true,
        });
        expect(rCoord601Mid.titles).toHaveLength(4);
        expect(rCoord601Mid.warnings).toHaveLength(1);

        const rCoord601Trail = await runExtendedVirtualR31([200, 300, 601], {
          cols: 2,
          coords: true,
        });
        expect(rCoord601Trail.titles).toHaveLength(4);
        expect(rCoord601Trail.warnings).toHaveLength(1);

        // Heterogeneous unequal-height cards in coordinate-free 2-column grids (`skew = 20` on 2nd column)!
        const runSkewedCoordFreeR32 = async (heights: number[]) => {
          const cols = 2;
          const skew = 20;
          const vh = 600;
          const total = heights.reduce((a, b) => a + b, 0);
          let top = 0;
          const sDom = parseHTML(`<!doctype html><html><body>
            <main>
              <div id="v32-vp" data-overlayscrollbars-viewport="true">
                <div id="v32-grid" data-testid="showsGrid"></div>
              </div>
            </main>
          </body></html>`);
          const vpEl = sDom.document.getElementById('v32-vp')!;
          const render = () => {
            const g = sDom.document.getElementById('v32-grid')!;
            let y = 0;
            const vis: number[] = [];
            for (let i = 0; i < heights.length; i++) {
              if (y >= top && y + heights[i]! <= top + vh) vis.push(i);
              y += heights[i]!;
            }
            g.innerHTML = vis
              .map((rIdx) =>
                Array.from({ length: cols }, (_, cIdx) => {
                  const idNum = rIdx * cols + cIdx;
                  return `<article><a href="/show/showR32S${String(idNum).padStart(6, '0')}">Row${idNum}</a></article>`;
                }).join('')
              )
              .join('');
            Array.from(g.querySelectorAll('article')).forEach((el, k) => {
              const rIdx = vis[Math.floor(k / cols)]!;
              const cIdx = k % cols;
              const h = heights[rIdx]! - (cIdx ? skew : 0);
              (el as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => ({
                height: h,
              });
            });
          };
          render();
          Object.defineProperties(vpEl, {
            clientHeight: { configurable: true, get: () => vh },
            scrollHeight: { configurable: true, get: () => total },
            scrollTop: {
              configurable: true,
              get: () => top,
              set: (v: number) => {
                const clamped = Math.min(Math.max(0, total - vh), Math.max(0, v));
                if (clamped !== top) {
                  top = clamped;
                  render();
                }
              },
            },
          });
          let importedTitles: string[] = [];
          const rep = await syncSpotifySavedPodcasts(
            {
              mediaView: { webContents: {} } as never,
              safeLoadMediaURL: async () => ({ committed: true }) as never,
              withBackgroundMediaDocument: async (_url, cb) =>
                cb({
                  getURL: () => 'https://open.spotify.com/collection/podcasts',
                  executeJavaScript: async (code: string) => {
                    const runner = staticDomReader(
                      'location',
                      'document',
                      `return (${code.trim().replace(/;$/, '')});`
                    );
                    return runner(
                      { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                      sDom.document
                    );
                  },
                } as never),
            },
            {
              call: async (_op: string, param: unknown) => {
                importedTitles = (
                  (param as { entries: Array<{ title: string }> })?.entries ?? []
                ).map((e) => e.title);
                return {
                  platform: 'spotify',
                  authenticated: true,
                  imported: importedTitles.length,
                  updated: 0,
                  skipped: 0,
                  ambiguous: [],
                  warnings: [],
                } as never;
              },
            }
          );
          return { titles: importedTitles, warnings: rep.warnings };
        };

        const rSkew150 = await runSkewedCoordFreeR32([150, 150, 350, 300]);
        expect(rSkew150.titles).toEqual(Array.from({ length: 8 }, (_, i) => `Row${i}`));
        expect(rSkew150.warnings).toEqual([]);

        const rSkew200_410 = await runSkewedCoordFreeR32([200, 410, 100, 100]);
        expect(rSkew200_410.titles).toEqual(Array.from({ length: 8 }, (_, i) => `Row${i}`));
        expect(rSkew200_410.warnings).toEqual([]);

        const rSkew650 = await runSkewedCoordFreeR32([100, 200, 650, 100]);
        expect(rSkew650.titles).toHaveLength(6);
        expect(rSkew650.warnings).toHaveLength(1);

        // Mixed explicit row wrappers (only first row wrapped in `<div role="row">`, remaining rows unwrapped, `skew = 20`)
        // via production `syncSpotifySavedPodcasts()`: full harvest on <=600px rows and incomplete-scroll warning on >600px rows!
        const runMixedWrapperR33 = async (heights: number[], wrapMask: boolean[]) => {
          const cols = 2;
          const skew = 20;
          const vh = 600;
          const total = heights.reduce((a, b) => a + b, 0);
          let top = 0;
          const mDom = parseHTML(`<!doctype html><html><body>
            <main>
              <div id="v33-vp" data-overlayscrollbars-viewport="true">
                <div id="v33-grid" data-testid="showsGrid"></div>
              </div>
            </main>
          </body></html>`);
          const vpEl = mDom.document.getElementById('v33-vp')!;
          const render = () => {
            const g = mDom.document.getElementById('v33-grid')!;
            let y = 0;
            const vis: number[] = [];
            for (let i = 0; i < heights.length; i++) {
              if (y >= top && y + heights[i]! <= top + vh) vis.push(i);
              y += heights[i]!;
            }
            g.innerHTML = vis
              .map((rIdx) => {
                const cardsHtml = Array.from({ length: cols }, (_, cIdx) => {
                  const idNum = rIdx * cols + cIdx;
                  return `<article><a href="/show/showR33M${String(idNum).padStart(6, '0')}">Row${idNum}</a></article>`;
                }).join('');
                return wrapMask[rIdx] ? `<div role="row">${cardsHtml}</div>` : cardsHtml;
              })
              .join('');
            Array.from(g.querySelectorAll('article')).forEach((el, k) => {
              const rIdx = vis[Math.floor(k / cols)]!;
              const cIdx = k % cols;
              const h = heights[rIdx]! - (cIdx ? skew : 0);
              (el as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => ({
                height: h,
              });
            });
          };
          render();
          Object.defineProperties(vpEl, {
            clientHeight: { configurable: true, get: () => vh },
            scrollHeight: { configurable: true, get: () => total },
            scrollTop: {
              configurable: true,
              get: () => top,
              set: (v: number) => {
                const clamped = Math.min(Math.max(0, total - vh), Math.max(0, v));
                if (clamped !== top) {
                  top = clamped;
                  render();
                }
              },
            },
          });
          let importedTitles: string[] = [];
          const rep = await syncSpotifySavedPodcasts(
            {
              mediaView: { webContents: {} } as never,
              safeLoadMediaURL: async () => ({ committed: true }) as never,
              withBackgroundMediaDocument: async (_url, cb) =>
                cb({
                  getURL: () => 'https://open.spotify.com/collection/podcasts',
                  executeJavaScript: async (code: string) => {
                    const runner = staticDomReader(
                      'location',
                      'document',
                      `return (${code.trim().replace(/;$/, '')});`
                    );
                    return runner(
                      { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                      mDom.document
                    );
                  },
                } as never),
            },
            {
              call: async (_op: string, param: unknown) => {
                importedTitles = (
                  (param as { entries: Array<{ title: string }> })?.entries ?? []
                ).map((e) => e.title);
                return {
                  platform: 'spotify',
                  authenticated: true,
                  imported: importedTitles.length,
                  updated: 0,
                  skipped: 0,
                  ambiguous: [],
                  warnings: [],
                } as never;
              },
            }
          );
          return { titles: importedTitles, warnings: rep.warnings };
        };

        const rMixFull = await runMixedWrapperR33([150, 150, 350, 300], [true, false, false, false]);
        expect(rMixFull.titles).toEqual(Array.from({ length: 8 }, (_, i) => `Row${i}`));
        expect(rMixFull.warnings).toEqual([]);

        const rMix650 = await runMixedWrapperR33([100, 200, 650, 100], [true, false, false, false]);
        expect(rMix650.titles).toHaveLength(6);
        expect(rMix650.warnings).toHaveLength(1);

        const rMix601 = await runMixedWrapperR33([200, 300, 601], [true, false, false]);
        expect(rMix601.titles).toHaveLength(4);
        expect(rMix601.warnings).toHaveLength(1);

        // Mixed coordinate availability across windows (row 0 wrapped, unequal-height columns `skew = 20`,
        // coordinates available ONLY on the final two rows `coordMask = 0b1100` or final row `coordMask = 0b1000`)!
        const runMixedCoordsR34 = async (
          heights: number[],
          wrapMask: boolean[],
          coordMask: boolean[]
        ) => {
          const cols = 2;
          const skew = 20;
          const vh = 600;
          const border = 1;
          const total = heights.reduce((a, b) => a + b, 0);
          let top = 0;
          const mcDom = parseHTML(`<!doctype html><html><body>
            <main>
              <div id="v34-vp" data-overlayscrollbars-viewport="true">
                <div id="v34-grid" data-testid="showsGrid"></div>
              </div>
            </main>
          </body></html>`);
          const vpEl = mcDom.document.getElementById('v34-vp')!;
          (vpEl as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect =
            () => ({
              top: 10,
              height: vh + 2 * border,
            });
          const render = () => {
            const g = mcDom.document.getElementById('v34-grid')!;
            let y = 0;
            const rects: Array<{ rIdx: number; t: number; h: number }> = [];
            g.innerHTML = heights
              .map((h, rIdx) => {
                const t = y;
                y += h;
                if (t < top || y > top + vh) return '';
                const cardsHtml = Array.from({ length: cols }, (_, cIdx) => {
                  const idNum = rIdx * cols + cIdx;
                  rects.push({ rIdx, t, h: Math.max(1, h - skew * cIdx) });
                  return `<article><a href="/show/showR34MC${String(idNum).padStart(6, '0')}">Row${idNum}</a></article>`;
                }).join('');
                return wrapMask[rIdx] ? `<div role="row">${cardsHtml}</div>` : cardsHtml;
              })
              .join('');
            Array.from(g.querySelectorAll('article')).forEach((el, k) => {
              const info = rects[k]!;
              (el as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect =
                () =>
                  coordMask[info.rIdx]
                    ? {
                        height: info.h,
                        top: info.t - top + border + 10,
                        bottom: info.t - top + border + 10 + info.h,
                      }
                    : { height: info.h };
            });
          };
          render();
          Object.defineProperties(vpEl, {
            clientTop: { configurable: true, get: () => border },
            clientHeight: { configurable: true, get: () => vh },
            scrollHeight: { configurable: true, get: () => total },
            scrollTop: {
              configurable: true,
              get: () => top,
              set: (v: number) => {
                const clamped = Math.min(Math.max(0, total - vh), Math.max(0, v));
                if (clamped !== top) {
                  top = clamped;
                  render();
                }
              },
            },
          });
          let importedTitles: string[] = [];
          const rep = await syncSpotifySavedPodcasts(
            {
              mediaView: { webContents: {} } as never,
              safeLoadMediaURL: async () => ({ committed: true }) as never,
              withBackgroundMediaDocument: async (_url, cb) =>
                cb({
                  getURL: () => 'https://open.spotify.com/collection/podcasts',
                  executeJavaScript: async (code: string) => {
                    const runner = staticDomReader(
                      'location',
                      'document',
                      `return (${code.trim().replace(/;$/, '')});`
                    );
                    return runner(
                      { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
                      mcDom.document
                    );
                  },
                } as never),
            },
            {
              call: async (_op: string, param: unknown) => {
                importedTitles = (
                  (param as { entries: Array<{ title: string }> })?.entries ?? []
                ).map((e) => e.title);
                return {
                  platform: 'spotify',
                  authenticated: true,
                  imported: importedTitles.length,
                  updated: 0,
                  skipped: 0,
                  ambiguous: [],
                  warnings: [],
                } as never;
              },
            }
          );
          return { titles: importedTitles, warnings: rep.warnings };
        };

        const rMcLastTwo650 = await runMixedCoordsR34(
          [100, 200, 650, 100],
          [true, false, false, false],
          [false, false, true, true]
        );
        expect(rMcLastTwo650.titles).toHaveLength(6);
        expect(rMcLastTwo650.warnings).toHaveLength(1);

        const rMcLastOne650 = await runMixedCoordsR34(
          [100, 200, 650, 100],
          [true, false, false, false],
          [false, false, false, true]
        );
        expect(rMcLastOne650.titles).toHaveLength(6);
        expect(rMcLastOne650.warnings).toHaveLength(1);

        const rMcReachable = await runMixedCoordsR34(
          [150, 150, 350, 300],
          [true, false, false, false],
          [false, false, true, true]
        );
        expect(rMcReachable.titles).toEqual(Array.from({ length: 8 }, (_, i) => `Row${i}`));
        expect(rMcReachable.warnings).toEqual([]);

        // Automated O(N) grouping complexity assertions across 1,280 non-uniform shuffled cards
        // AND active candidate-enumeration boundaries at 63, 64, and 65 coordinate-free cards!
        expect(STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.includes('.sids.slice().sort()')).toBe(
          false
        );
        expect(
          STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.includes('Array.from(candidateEndsSet).sort(')
        ).toBe(false);
        const fullMeteredSource = STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS.trim()
          .replace(/;$/, '')
          .replace(
            'Math.abs(list[li].top - ce.top) <= 2',
            '(window.__bHits++, Math.abs(list[li].top - ce.top) <= 2)'
          )
          .replace(
            'if (snap.cardEntries[j].h > tupleMaxH)',
            'window.__cardVisits++; if (snap.cardEntries[j].h > tupleMaxH)'
          )
          .replace(
            'sp += tupleMaxH;',
            'window.__candIters++; sp += tupleMaxH;'
          )
          .replace(
            'const rkAll = allSids.join(',
            'window.__coordFreeJoins += allSids.length; const rkAll = allSids.join('
          );
        expect(fullMeteredSource).toContain('window.__bHits++');
        expect(fullMeteredSource).toContain('window.__cardVisits++');
        expect(fullMeteredSource).toContain('window.__candIters++');
        expect(fullMeteredSource).toContain('window.__coordFreeJoins +=');
        const fullMeteredFn = new Function(
          'location',
          'document',
          'window',
          'setTimeout',
          `return (${fullMeteredSource});`
        );
        const buildCardDom = (cardCount: number, withCoords: boolean) => {
          const rowCount = Math.ceil(cardCount / 2);
          const rowOrder = Array.from({ length: rowCount }, (_, i) => i);
          let seed = 97;
          for (let i = rowOrder.length - 1; i > 0; i--) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            const j = seed % (i + 1);
            const tmp = rowOrder[i]!;
            rowOrder[i] = rowOrder[j]!;
            rowOrder[j] = tmp;
          }
          const rowHeights = Array.from({ length: rowCount }, (_, r) => 18 + ((r * 7) % 17));
          const rowTops: number[] = [];
          let accY = 0;
          for (let r = 0; r < rowCount; r++) {
            rowTops.push(accY);
            accY += rowHeights[r]!;
          }
          const wDom = parseHTML(`<!doctype html><html><body>
            <main>
              <div id="wide-vp" data-overlayscrollbars-viewport="true">
                <div id="wide-g" data-testid="showsGrid">${Array.from({ length: cardCount }, (_, k) => {
                  const shuffled = ((Math.imul(k ^ 34723, 2654435761) >>> 0) % 1000000000)
                    .toString()
                    .padStart(10, '0');
                  return `<article><a href="/show/showW${shuffled}">W${k}</a></article>`;
                }).join('')}</div>
              </div>
            </main>
          </body></html>`);
          Array.from(wDom.document.querySelectorAll('article')).forEach((el, k) => {
            const physRow = rowOrder[Math.floor(k / 2)]!;
            const baseRowH = rowHeights[physRow]!;
            const h = k % 2 === 1 ? Math.max(12, baseRowH - 3) : baseRowH;
            (el as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () =>
              withCoords
                ? {
                    top: rowTops[physRow]!,
                    bottom: rowTops[physRow]! + h,
                    height: h,
                    left: (k % 2) * 200,
                    width: 200,
                  }
                : { height: h };
          });
          const wVp = wDom.document.getElementById('wide-vp')!;
          (wVp as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => ({
            top: 0,
            bottom: accY,
            height: accY,
            left: 0,
            width: 800,
          });
          Object.defineProperties(wVp, {
            clientHeight: { configurable: true, get: () => accY },
            scrollHeight: { configurable: true, get: () => accY + 20 },
            scrollTop: { configurable: true, get: () => 0, set: () => {} },
          });
          return wDom;
        };

        // Active candidate-enumeration boundaries at 63, 64, and 65 coordinate-free cards!
        for (const boundaryCount of [63, 64, 65] as const) {
          const bDom = buildCardDom(boundaryCount, false);
          const bCounters = {
            __bHits: 0,
            __cardVisits: 0,
            __candIters: 0,
            __coordFreeJoins: 0,
          };
          const bRes = (await fullMeteredFn(
            { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
            bDom.document,
            bCounters,
            (cb: () => void) => cb()
          )) as { entries: unknown[] };
          expect(bRes.entries).toHaveLength(boundaryCount);
          if (boundaryCount <= 64) {
            expect(bCounters.__candIters, `active tuples at ${boundaryCount}`).toBeGreaterThan(0);
            expect(bCounters.__candIters, `tuple cap at ${boundaryCount}`).toBeLessThanOrEqual(268);
            expect(bCounters.__cardVisits, `visit cap at ${boundaryCount}`).toBeLessThanOrEqual(512);
          } else {
            expect(bCounters.__candIters, `bypass tuples at ${boundaryCount}`).toBe(0);
            expect(bCounters.__cardVisits, `bypass visits at ${boundaryCount}`).toBe(0);
          }
        }

        const wideCardsCount = 1280;
        // (a) Coordinate-bearing 1,280-card non-uniform shuffled grid -> positive bucket hits bounded by O(N) & 0 numeric sorts!
        const coordDom = buildCardDom(wideCardsCount, true);
        const coordCounters = {
          __bHits: 0,
          __cardVisits: 0,
          __candIters: 0,
          __coordFreeJoins: 0,
        };
        let numericSortCalls = 0;
        const origSortForCoord = Array.prototype.sort;
        Array.prototype.sort = function (
          this: unknown[],
          compareFn?: (a: unknown, b: unknown) => number
        ) {
          if (this.length > 0 && typeof this[0] === 'number') {
            numericSortCalls += 1;
          }
          return origSortForCoord.call(this, compareFn as never);
        };
        let wideCoordRes: { entries: unknown[]; truncatedCount: number };
        try {
          wideCoordRes = (await fullMeteredFn(
            { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
            coordDom.document,
            coordCounters,
            (cb: () => void) => cb()
          )) as { entries: unknown[]; truncatedCount: number };
        } finally {
          Array.prototype.sort = origSortForCoord;
        }
        expect(wideCoordRes.entries).toHaveLength(250);
        expect(wideCoordRes.truncatedCount).toBe(1030);
        expect(coordCounters.__bHits).toBeGreaterThan(0);
        expect(coordCounters.__bHits).toBeLessThanOrEqual(wideCardsCount * 3);
        expect(numericSortCalls).toBe(0);

        // (b) Coordinate-free mixed-height 1,280-card grid -> 0 identifier string sorts & O(1)-bounded candidate enumeration!
        const cfDom = buildCardDom(wideCardsCount, false);
        const cfCounters = {
          __bHits: 0,
          __cardVisits: 0,
          __candIters: 0,
          __coordFreeJoins: 0,
        };
        let stringSortCalls = 0;
        const origArraySort = Array.prototype.sort;
        Array.prototype.sort = function (
          this: unknown[],
          compareFn?: (a: unknown, b: unknown) => number
        ) {
          if (typeof this[0] === 'string' && String(this[0]).startsWith('showW')) {
            stringSortCalls += 1;
          }
          return origArraySort.call(this, compareFn as never);
        };
        let wideCfRes: { entries: unknown[]; truncatedCount: number };
        try {
          wideCfRes = (await fullMeteredFn(
            { origin: 'https://open.spotify.com', pathname: '/collection/podcasts' },
            cfDom.document,
            cfCounters,
            (cb: () => void) => cb()
          )) as { entries: unknown[]; truncatedCount: number };
        } finally {
          Array.prototype.sort = origArraySort;
        }
        expect(wideCfRes.entries).toHaveLength(250);
        expect(wideCfRes.truncatedCount).toBe(1030);
        expect(stringSortCalls).toBe(0);
        expect(cfCounters.__coordFreeJoins).toBeGreaterThan(0);
        expect(cfCounters.__coordFreeJoins).toBeLessThanOrEqual(wideCardsCount * 3);
        expect(cfCounters.__candIters).toBeLessThanOrEqual(256);
      }
    } finally {
      const unlockTreeSync = (dir: string): void => {
        try {
          fs.chmodSync(dir, 0o700);
          for (const child of fs.readdirSync(dir)) {
            const full = path.join(dir, child);
            try {
              if (fs.lstatSync(full).isDirectory()) {
                unlockTreeSync(full);
              }
            } catch {
              // ignore
            }
          }
        } catch {
          // ignore
        }
      };
      unlockTreeSync(tmpRoot);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 150_000);
});
