import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import url from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeManager } from '../src/bridges/bridge-manager.js';
import {
  classifyNotificationPlatform,
  copyDraftAndFocusClient,
  DbusBinaryWireParser,
  DbusTextNotifyParser,
  detectRedactedNotificationBody,
  marshalDbusNotifyWireFrame,
  PassiveDbusNotifyBridge,
  type ParsedDbusNotification,
  resolveSessionBusAddress,
  type SpawnDbusFn,
} from '../src/bridges/dbus-monitor.js';
import {
  fetchTelegramPublicChannelMessages,
  normalizeTelegramChannelHandle,
  parseTelegramPublicChannelHtml,
  TelegramCredentialVault,
  type SecretProtector,
} from '../src/bridges/telegram-adapter.js';
import {
  ensureWhatsAppSidecarBearerToken,
  validateWhatsAppSidecarUrl,
  verifySidecarBearerAuthorization,
  WhatsAppSidecarAdapter,
  WhatsAppSidecarSecurityError,
} from '../src/bridges/whatsapp-sidecar.js';
import { MeridianDatabase } from '../src/core/database.js';
import { LedgerWorkerClient } from '../src/core/ledger-client.js';
import type { SafeFetchOptions } from '../src/core/ssrf-fetcher.js';

const tempDirs: string[] = [];

function createSandboxSafeTempDir(prefix: string): string {
  const roots = process.env.MERIDIAN_TMP_DIR
    ? [process.env.MERIDIAN_TMP_DIR]
    : [os.tmpdir(), '/dev/shm'];
  let lastErr: unknown;
  for (const root of roots) {
    try {
      const dir = fs.mkdtempSync(path.join(root, prefix));
      tempDirs.push(dir);
      return dir;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('No writable temp dir');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

describe('Stage 3 — Arch / CachyOS Linux Messaging Bridge & Security Gates', () => {
  it('D-Bus Binary Wire Protocol v1 parser handles 1-byte streaming, LE/BE endianness, non-Notify frames, large icon hints, and spoofing attempts', () => {
    const captured: ParsedDbusNotification[] = [];
    const errors: Error[] = [];
    const parser = new DbusBinaryWireParser(
      (n) => captured.push(n),
      (e) => errors.push(e)
    );

    // 1. Signal frame (`msgType = 4`, NameAcquired) -> MUST BE IGNORED
    const signalFrame = marshalDbusNotifyWireFrame({
      msgType: 4,
      serial: 1,
      path: '/org/freedesktop/DBus',
      iface: 'org.freedesktop.DBus',
      member: 'NameAcquired',
      appName: 'WeChat',
      summary: 'Ignored Signal',
      body: 'Should never appear',
    });

    // 2. Method return (`msgType = 2`) -> MUST BE IGNORED
    const returnFrame = marshalDbusNotifyWireFrame({
      msgType: 2,
      serial: 2,
      appName: 'WeChat',
      summary: 'Ignored Return',
      body: 'Should never appear',
    });

    // 3. Little-endian WeChat Notify containing multiline CJK, inner quotes, fake text-frame tail, and 16 KB binary icon hint
    const spoofBody = [
      'Alice: 这是第一行，包含 "双引号" 与 vector<int>& 引用',
      '   array [',
      '   ]',
      '   array [',
      '   ]',
      '   int32 -1',
      'method call time=999.1 sender=:1.9 -> destination=:1.8 serial=99 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify',
      '最后一行真实正文！',
    ].join('\n');

    const wechatLeFrame = marshalDbusNotifyWireFrame({
      endian: 'l',
      msgType: 1,
      serial: 101,
      sender: ':1.55',
      appName: 'WeChat',
      replacesId: 7,
      appIcon: 'wechat',
      summary: '分布式系统组',
      body: spoofBody,
      actions: ['default', '打开微信'],
      stringHints: { 'desktop-entry': 'com.tencent.WeChat' },
      rawByteHint: { key: 'image-data', bytes: Buffer.alloc(16_384, 0xab) },
      expireTimeout: 4500,
    });

    // 4. Big-endian Telegram Notify frame (`endian: 'B'`) with zero hints (verifying empty `a{sv}` 8-byte alignment!)
    const telegramBeFrame = marshalDbusNotifyWireFrame({
      endian: 'B',
      msgType: 1,
      serial: 102,
      sender: ':1.88',
      appName: 'Telegram Desktop',
      replacesId: 0,
      appIcon: 'telegram',
      summary: 'Bob (Paper Reading)',
      body: 'Check out the NSDI 2026 RDMA transport draft.',
      actions: [],
      stringHints: {},
      expireTimeout: -1,
    });

    const combinedStream = Buffer.concat([
      signalFrame,
      returnFrame,
      wechatLeFrame,
      telegramBeFrame,
    ]);

    // Stream byte-by-byte for the first 512 bytes, then 73-byte irregular chunks
    for (let i = 0; i < Math.min(512, combinedStream.length); i++) {
      parser.push(combinedStream.subarray(i, i + 1));
    }
    for (let i = 512; i < combinedStream.length; i += 73) {
      parser.push(combinedStream.subarray(i, Math.min(i + 73, combinedStream.length)));
    }

    expect(errors).toEqual([]);
    expect(captured.length).toBe(2);
    expect(captured[0]!.appName).toBe('WeChat');
    expect(captured[0]!.serial).toBe(101);
    expect(captured[0]!.replacesId).toBe(7);
    expect(captured[0]!.summary).toBe('分布式系统组');
    expect(captured[0]!.body).toBe(spoofBody);
    expect(captured[0]!.actions).toEqual(['default', '打开微信']);
    expect(captured[0]!.hints['desktop-entry']).toBe('com.tencent.WeChat');
    expect(captured[0]!.expireTimeout).toBe(4500);

    expect(captured[1]!.appName).toBe('Telegram Desktop');
    expect(captured[1]!.serial).toBe(102);
    expect(captured[1]!.body).toBe('Check out the NSDI 2026 RDMA transport draft.');
    expect(captured[1]!.expireTimeout).toBe(-1);

    // Oversized malicious frame header (>16 MiB bodyLength) fails closed without OOM
    const maliciousHeader = Buffer.alloc(16);
    maliciousHeader[0] = 0x6c;
    maliciousHeader[1] = 1;
    maliciousHeader[3] = 1;
    maliciousHeader.writeUInt32LE(64 * 1024 * 1024, 4);
    parser.push(maliciousHeader);
    expect(errors.length).toBe(1);
    expect(errors[0]!.message).toMatch(/exceeds safety limits/);
  });

  it('D-Bus Text Monitor parser accurately extracts multiline bodies containing quotes and fake tails while ignoring signals', () => {
    const captured: ParsedDbusNotification[] = [];
    const textParser = new DbusTextNotifyParser((n) => captured.push(n));

    const sampleLog = [
      'signal time=1797199595.216762 sender=org.freedesktop.DBus -> destination=:1.726 serial=4294967295 path=/org/freedesktop/DBus; interface=org.freedesktop.DBus; member=NameAcquired',
      '   string ":1.726"',
      'method call time=1797199595.432297 sender=:1.727 -> destination=:1.8 serial=9 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify',
      '   string "WeChat"',
      '   uint32 0',
      '   string ""',
      '   string "Alice (WeChat)"',
      '   string "First line with "inner quotes"',
      '   array [',
      '   ]',
      '   array [',
      '   ]',
      '   int32 -1',
      'method call fake header inside body',
      'Last line!"',
      '   array [',
      '      string "default"',
      '   ]',
      '   array [',
      '      dict entry(',
      '         string "desktop-entry"',
      '         variant             string "com.tencent.WeChat"',
      '      )',
      '      dict entry(',
      '         string "urgency"',
      '         variant             byte 1',
      '      )',
      '   ]',
      '   int32 3000',
      '',
    ].join('\n');

    textParser.push(sampleLog);
    expect(captured.length).toBe(1);
    expect(captured[0]!.appName).toBe('WeChat');
    expect(captured[0]!.summary).toBe('Alice (WeChat)');
    expect(captured[0]!.body).toContain('First line with "inner quotes"');
    expect(captured[0]!.body).toContain('method call fake header inside body');
    expect(captured[0]!.body.endsWith('Last line!')).toBe(true);
    expect(captured[0]!.hints['desktop-entry']).toBe('com.tencent.WeChat');
    expect(captured[0]!.expireTimeout).toBe(3000);
  });

  it('PassiveDbusNotifyBridge enforces bus_unavailable, monitoring_denied, per-platform notifications_redacted recovery, non-IM filtering, and clean teardown', () => {
    // 1. Missing session bus (`DBUS_SESSION_BUS_ADDRESS` and `XDG_RUNTIME_DIR` unset) -> `bus_unavailable`
    const noBusBridge = new PassiveDbusNotifyBridge({
      env: { PATH: process.env.PATH ?? '' },
    });
    noBusBridge.start();
    expect(noBusBridge.getPlatformHealth('wechat').state).toBe('bus_unavailable');
    noBusBridge.stop();

    // 2. AccessDenied on stderr -> `monitoring_denied`
    const deniedStdout = new PassThrough();
    const deniedStderr = new PassThrough();
    const deniedProc = Object.assign(new EventEmitter(), {
      stdout: deniedStdout,
      stderr: deniedStderr,
      kill: () => true,
    });
    const deniedBridge = new PassiveDbusNotifyBridge({
      env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
      spawnImpl: (() => deniedProc) as unknown as SpawnDbusFn,
    });
    deniedBridge.start();
    expect(deniedBridge.getPlatformHealth('wechat').state).toBe('active');
    deniedStderr.write(
      'Error org.freedesktop.DBus.Error.AccessDenied: Rejected send message, BecomeMonitor denied\n'
    );
    expect(deniedBridge.getPlatformHealth('wechat').state).toBe('monitoring_denied');
    deniedBridge.stop();

    // 3. Active capture: non-IM ignored, redacted WeChat sets `notifications_redacted` ONLY on WeChat,
    //    subsequent unredacted WeChat notification restores `active`, and `stop()` kills child cleanly
    const liveStdout = new PassThrough();
    const liveStderr = new PassThrough();
    let killedWith: string | undefined;
    const liveProc = Object.assign(new EventEmitter(), {
      stdout: liveStdout,
      stderr: liveStderr,
      kill: (sig?: string) => {
        killedWith = sig ?? 'SIGTERM';
        return true;
      },
    });
    const capturedMsgs: Array<{ platform: string; senderName: string; body: string; isRedacted: boolean }> = [];
    const liveBridge = new PassiveDbusNotifyBridge({
      env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
      spawnImpl: (() => liveProc) as unknown as SpawnDbusFn,
    });
    liveBridge.on('notification', (m) => capturedMsgs.push(m));
    liveBridge.start();

    // Unrelated system notification -> ignored!
    liveStdout.write(
      marshalDbusNotifyWireFrame({
        serial: 1,
        appName: 'NetworkManager',
        summary: 'Wi-Fi Connected',
        body: 'Connected to eduroam',
      })
    );
    expect(capturedMsgs.length).toBe(0);

    // Redacted WeChat notification -> captured with `isRedacted: true` & WeChat health = `notifications_redacted`
    liveStdout.write(
      marshalDbusNotifyWireFrame({
        serial: 2,
        appName: 'WeChat',
        summary: '微信',
        body: '你收到了一条消息',
      })
    );
    expect(capturedMsgs.length).toBe(1);
    expect(capturedMsgs[0]!.isRedacted).toBe(true);
    expect(liveBridge.getPlatformHealth('wechat').state).toBe('notifications_redacted');
    // Telegram health MUST NOT be polluted by WeChat's redaction!
    expect(liveBridge.getPlatformHealth('telegram').state).toBe('active');

    // Unredacted WeChat group notification -> `senderName` parsed & WeChat health recovers to `active`!
    liveStdout.write(
      marshalDbusNotifyWireFrame({
        serial: 3,
        appName: 'com.tencent.WeChat',
        summary: 'OSDI 论文研讨群',
        body: '[3条] 导师: 今晚把 Section 4 实验图补齐',
      })
    );
    expect(capturedMsgs.length).toBe(2);
    expect(capturedMsgs[1]!.isRedacted).toBe(false);
    expect(capturedMsgs[1]!.senderName).toBe('导师');
    expect(capturedMsgs[1]!.body).toBe('今晚把 Section 4 实验图补齐');
    expect(liveBridge.getPlatformHealth('wechat').state).toBe('active');

    // Browser notification only matches WhatsApp when origin/summary indicates WhatsApp Web
    expect(
      classifyNotificationPlatform({
        appName: 'Chromium',
        appIcon: '',
        hints: {},
        summary: 'Calendar Reminder',
        body: 'Meeting in 5m',
      })
    ).toBeNull();
    expect(
      classifyNotificationPlatform({
        appName: 'Chromium',
        appIcon: '',
        hints: { 'x-kde-origin-name': 'https://web.whatsapp.com' },
        summary: 'Bob',
        body: 'Sent a PDF',
      })
    ).toBe('whatsapp');
    expect(detectRedactedNotificationBody('[2条]')).toBe(true);
    expect(detectRedactedNotificationBody('2 new messages')).toBe(true);
    expect(detectRedactedNotificationBody('具体讨论一下架构细节')).toBe(false);

    liveBridge.stop();
    expect(killedWith).toBe('SIGTERM');
    expect(liveBridge.getPlatformHealth('wechat').state).toBe('disabled');
  });

  it('Wayland / Hyprland focus handoff copies draft first, handles non-Hyprland, legacy focuswindow, and Hyprland 0.57+ hl.dsp.focus syntax honestly', async () => {
    let clipboardText = '';
    const writeClipboard = (t: string) => {
      clipboardText = t;
    };

    // 1. Non-Hyprland session (`HYPRLAND_INSTANCE_SIGNATURE` absent) -> copies draft & returns fallback toast
    let execCalls = 0;
    const noHypr = await copyDraftAndFocusClient('wechat', '收到，我稍后发你 PDF', {
      writeClipboard,
      env: {},
      execFileImpl: async () => {
        execCalls++;
        return { code: 0, stdout: 'ok\n', stderr: '' };
      },
    });
    expect(clipboardText).toBe('收到，我稍后发你 PDF');
    expect(execCalls).toBe(0);
    expect(noHypr.copied).toBe(true);
    expect(noHypr.focused).toBe(false);
    expect(noHypr.toastMessage).toContain('Super+Tab');

    // 2. Legacy Hyprland `focuswindow` exits 0 with `"No such window found"` -> MUST report `focused: false`!
    const missingWin = await copyDraftAndFocusClient('wechat', 'Draft 2', {
      writeClipboard,
      env: { HYPRLAND_INSTANCE_SIGNATURE: 'sig_test' },
      execFileImpl: async () => ({
        code: 0,
        stdout: 'No such window found\n',
        stderr: '',
      }),
    });
    expect(missingWin.focused).toBe(false);
    expect(missingWin.toastMessage).toContain('Super+Tab');

    // 3. Hyprland 0.57+ Lua `hl.dispatch` migration -> retries with `hl.dsp.focus({ window = ... })` -> `ok`!
    const seenArgs: string[][] = [];
    const hypr057Ok = await copyDraftAndFocusClient('telegram', 'Draft 3', {
      writeClipboard,
      env: { HYPRLAND_INSTANCE_SIGNATURE: 'sig_057' },
      execFileImpl: async (_file, args) => {
        seenArgs.push([...args]);
        if (args[1] === 'focuswindow') {
          return {
            code: 7,
            stdout:
              'error: 3 [string "return hl.dispatch(focuswindow ..."]: Note: dispatch in lua is a shorthand for hl.dispatch(...)\n',
            stderr: '',
          };
        }
        return { code: 0, stdout: 'ok\n', stderr: '' };
      },
    });
    expect(seenArgs.length).toBe(2);
    expect(seenArgs[0]![1]).toBe('focuswindow');
    expect(seenArgs[1]![1]).toContain('hl.dsp.focus({ window =');
    expect(hypr057Ok.focused).toBe(true);
    expect(hypr057Ok.toastMessage).toBe('草稿已复制到剪贴板 — 已唤起窗口');
  });

  it('Telegram public channel adapter validates handles, preserves multiline breaks, blocks cross-channel data-post spoofing, and encrypts credentials with 0600 guard', async () => {
    expect(normalizeTelegramChannelHandle('@Systems_Papers')).toBe('systems_papers');
    expect(normalizeTelegramChannelHandle('https://t.me/s/LinuxKernelNews')).toBe(
      'linuxkernelnews'
    );
    expect(normalizeTelegramChannelHandle('https://t.me/s/bad?x=1')).toBeNull();
    expect(normalizeTelegramChannelHandle('https://evil.org/s/telegram')).toBeNull();
    expect(normalizeTelegramChannelHandle('../etc/passwd')).toBeNull();
    expect(normalizeTelegramChannelHandle('bad__double')).toBeNull();
    expect(normalizeTelegramChannelHandle('abc')).toBeNull();

    const sampleTgHtml = `
      <html><body>
        <div class="tgme_channel_info_header_title">Systems Frontier Channel</div>
        <div class="tgme_widget_message" data-post="systems_papers/501">
          <div class="tgme_widget_message_author"><span class="tgme_widget_message_from_author">Systems Bot</span></div>
          <div class="tgme_widget_message_text">OSDI 2025 Best Paper<br/>Line 2: &lt;zero-copy&gt; kernel bypass</div>
          <time datetime="2026-03-15T12:30:00+00:00"></time>
          <span class="tgme_widget_message_views">4.2K</span>
        </div>
        <div class="tgme_widget_message" data-post="spoofed_other_channel/999">
          <div class="tgme_widget_message_text">Cross-channel spoof attempt MUST be rejected!</div>
          <time datetime="2026-03-15T12:31:00+00:00"></time>
        </div>
      </body></html>
    `;

    const parsed = parseTelegramPublicChannelHtml(sampleTgHtml, '@Systems_Papers');
    expect(parsed.length).toBe(1);
    expect(parsed[0]!.dedupeKey).toBe('tg:public:systems_papers/501');
    expect(parsed[0]!.threadName).toBe('Systems Frontier Channel');
    expect(parsed[0]!.body).toBe('OSDI 2025 Best Paper\nLine 2: <zero-copy> kernel bypass');
    expect(parsed[0]!.meta.views).toBe('4.2K');

    // Mocked DNS-pinned fetch via `fetchTelegramPublicChannelMessages`
    const fetched = await fetchTelegramPublicChannelMessages('systems_papers', {
      lookupImpl: (async () => [
        { address: '149.154.167.99', family: 4 },
      ]) as unknown as SafeFetchOptions['lookupImpl'],
      requestImpl: ((_opts: unknown, cb: (res: unknown) => void) => {
        const req = Object.assign(new EventEmitter(), {
          destroy: () => req,
          end: () => {
            queueMicrotask(() => {
              cb(
                Object.assign(Readable.from([Buffer.from(sampleTgHtml, 'utf8')]), {
                  statusCode: 200,
                  headers: { 'content-type': 'text/html; charset=utf-8' },
                })
              );
            });
            return req;
          },
        });
        return req;
      }) as never,
    });
    expect(fetched.messages.length).toBe(1);

    // SafeStorage credential vault: fail-closed without keyring, 0600 permissions when available
    const vaultDir = createSandboxSafeTempDir('meridian-tg-vault-');
    let keyringOn = false;
    const mockProtector: SecretProtector = {
      isEncryptionAvailable: () => keyringOn,
      encryptString: (plain) => Buffer.from(`ENC:${Buffer.from(plain, 'utf8').toString('base64')}`),
      decryptString: (buf) => {
        const s = buf.toString('utf8');
        if (!s.startsWith('ENC:')) throw new Error('Bad cipher');
        return Buffer.from(s.slice(4), 'base64').toString('utf8');
      },
    };
    const vault = new TelegramCredentialVault(vaultDir, mockProtector);
    expect(() =>
      vault.saveCredentials({
        mode: 'bot',
        botToken: '123456789:AAHfiqksKZ8WmR2z9pL1xQvB4nM7cK0jT12',
        allowedChatId: '987654321',
      })
    ).toThrow(/safeStorage 不可用/);

    keyringOn = true;
    const status = vault.saveCredentials({
      mode: 'bot',
      botToken: '123456789:AAHfiqksKZ8WmR2z9pL1xQvB4nM7cK0jT12',
      allowedChatId: '987654321',
    });
    expect(status).toEqual({ configured: true, mode: 'bot', keyringAvailable: true });
    const encFile = path.join(vaultDir, 'telegram-credentials.enc');
    expect(fs.statSync(encFile).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(encFile, 'utf8')).not.toContain('AAHfiqksKZ8');
    expect(vault.loadCredentials()?.mode).toBe('bot');

    // Widening file permissions to 0644 MUST fail closed!
    fs.chmodSync(encFile, 0o644);
    expect(() => vault.loadCredentials()).toThrow(/权限过宽/);
    expect(vault.getStatus().configured).toBe(false);
  });

  it('WhatsApp sidecar strictly enforces canonical 127.0.0.1 loopback, 0600 Bearer token, constant-time auth, no-redirect polling, and disabled-by-default safety', async () => {
    for (const badUrl of [
      'http://evil.example.com:8787',
      'ws://192.168.1.20:8787',
      'http://localhost:8787',
      'http://0.0.0.0:8787',
      'http://127.0.0.2:8787',
      'http://[::1]:8787',
      'http://0x7f000001:8787',
      'http://2130706433:8787',
      'https://127.0.0.1:8787',
      'wss://127.0.0.1:8787',
      'http://127.0.0.1:80',
      'http://user:pass@127.0.0.1:8787',
      'http://127.0.0.1:8787?leak=1',
      'http://127.0.0.1:8787/../admin',
    ]) {
      expect(() => validateWhatsAppSidecarUrl(badUrl)).toThrow(WhatsAppSidecarSecurityError);
    }

    const validEp = validateWhatsAppSidecarUrl('ws://127.0.0.1:18787/bridge/');
    expect(validEp).toEqual({
      protocol: 'ws:',
      hostname: '127.0.0.1',
      port: 18787,
      pathname: '/bridge',
      httpBaseUrl: 'http://127.0.0.1:18787/bridge',
    });

    const waDir = createSandboxSafeTempDir('meridian-wa-sidecar-');
    const tok1 = ensureWhatsAppSidecarBearerToken(waDir);
    const tok2 = ensureWhatsAppSidecarBearerToken(waDir);
    expect(tok1.token).toBe(tok2.token);
    expect(tok1.token).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.statSync(tok1.tokenPath).mode & 0o777).toBe(0o600);
    expect(verifySidecarBearerAuthorization(`Bearer ${tok1.token}`, tok1.token)).toBe(true);
    expect(verifySidecarBearerAuthorization(`Bearer ${'0'.repeat(64)}`, tok1.token)).toBe(false);
    expect(verifySidecarBearerAuthorization('Basic abc', tok1.token)).toBe(false);

    let networkCalls = 0;
    const adapter = new WhatsAppSidecarAdapter(waDir, async (opts) => {
      networkCalls++;
      expect(opts.hostname).toBe('127.0.0.1');
      expect((opts.headers as Record<string, string>).Authorization).toBe(
        `Bearer ${tok1.token}`
      );
      return {
        status: 200,
        bodyText: JSON.stringify({
          authenticated: true,
          messages: [
            {
              id: 'wa_msg_1',
              chatName: 'Lab Colleagues',
              senderName: 'Carol',
              text: 'Are you attending USENIX NSDI?',
              timestamp: '2026-04-02T09:15:00Z',
            },
          ],
        }),
      };
    });

    // Disabled by default -> MUST throw before making any network call
    await expect(adapter.pollMessages()).rejects.toThrow(/默认关闭/);
    expect(networkCalls).toBe(0);

    // Enabled with valid 127.0.0.1 endpoint -> attaches Bearer token & parses message
    adapter.configure({ enabled: true, url: 'http://127.0.0.1:18787' });
    const msgs = await adapter.pollMessages();
    expect(networkCalls).toBe(1);
    expect(msgs.length).toBe(1);
    expect(msgs[0]!.dedupeKey).toBe('wa:sidecar:wa_msg_1');

    // 302 redirect response from local port MUST be rejected (never followed!)
    const redirectAdapter = new WhatsAppSidecarAdapter(waDir, async () => ({
      status: 302,
      bodyText: '',
    }));
    redirectAdapter.configure({ enabled: true, url: 'http://127.0.0.1:18787' });
    await expect(redirectAdapter.pollMessages()).rejects.toThrow(/302/);

    // Tampered 0644 token file permissions MUST fail closed
    fs.chmodSync(tok1.tokenPath, 0o644);
    await expect(adapter.pollMessages()).rejects.toThrow(/权限过宽/);
  });

  it('BridgeManager + LedgerWorkerClient end-to-end: ingests D-Bus & Telegram messages locally with zero unsolicited cloud AI calls, isolates messages from items FTS, and updates unread counts', async () => {
    const dataDir = createSandboxSafeTempDir('meridian-stage3-e2e-');
    const workerPath = url.fileURLToPath(
      new URL('../dist-electron/core/ledger-worker.js', import.meta.url)
    );
    const client = new LedgerWorkerClient(workerPath, dataDir, 'stage3.sqlite');

    const dbusStdout = new PassThrough();
    const dbusStderr = new PassThrough();
    const dbusProc = Object.assign(new EventEmitter(), {
      stdout: dbusStdout,
      stderr: dbusStderr,
      kill: () => true,
    });

    const sampleTgHtml = `
      <div class="tgme_channel_info_header_title">Arch Linux Security</div>
      <div class="tgme_widget_message" data-post="arch_security/77">
        <div class="tgme_widget_message_text">ASA-202612-1: kernel update released</div>
        <time datetime="2026-12-13T18:00:00Z"></time>
      </div>
    `;

    const manager = new BridgeManager({
      dataDir,
      env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
      dbusOptions: {
        spawnImpl: (() => dbusProc) as unknown as SpawnDbusFn,
      },
      fetchOptions: {
        lookupImpl: (async () => [
          { address: '149.154.167.99', family: 4 },
        ]) as unknown as SafeFetchOptions['lookupImpl'],
        requestImpl: ((_opts: unknown, cb: (res: unknown) => void) => {
          const req = Object.assign(new EventEmitter(), {
            destroy: () => req,
            end: () => {
              queueMicrotask(() => {
                cb(
                  Object.assign(Readable.from([Buffer.from(sampleTgHtml, 'utf8')]), {
                    statusCode: 200,
                    headers: { 'content-type': 'text/html' },
                  })
                );
              });
              return req;
            },
          });
          return req;
        }) as never,
      },
      ledger: {
        ingestMessage: (message) => client.call('ingestMessage', { message }),
        getWorkbenchSettings: async () => {
          const s = await client.call<{ workbench: ReturnType<MeridianDatabase['getWorkbenchSettings']> }>(
            'getSettings'
          );
          return s.workbench;
        },
      },
    });

    try {
      await client.call('saveWorkbenchSettings', {
        settings: {
          imCloudAiConsent: false,
          telegramPublicChannels: ['@arch_security'],
          whatsappSidecarEnabled: true,
          whatsappSidecarUrl: 'http://192.168.1.99:8787', // Non-loopback URL -> MUST be blocked & surfaced in health!
        },
      });

      await manager.start();
      await manager.syncTelegramChannelsNow(['@arch_security']);

      // Push a real binary D-Bus WeChat notification frame
      const wechatFrame = marshalDbusNotifyWireFrame({
        serial: 501,
        sender: ':1.91',
        appName: 'WeChat',
        summary: '实验室群',
        body: 'Dave: 秘密实验数据 Token_XYZ_991 请勿上传云端',
      });
      dbusStdout.write(wechatFrame);
      // Duplicate replay of exact same D-Bus frame -> deduplicated!
      dbusStdout.write(wechatFrame);
      await manager.flush();

      const health = manager.getHealthSnapshot();
      expect(health.wechat.state).toBe('active');
      expect(health.telegram.state).toBe('active');
      expect(health.telegram.bridgeType).toBe('dbus_passive+public_web');
      expect(health.whatsapp.detail).toContain('Sidecar 安全拦截');

      const allMsgs = await client.call<Array<{ id: string; platform: string; body: string; aiProvenance: string; isUnread: boolean }>>(
        'listMessages'
      );
      expect(allMsgs.length).toBe(2);
      // Zero unsolicited cloud AI calls (`aiProvenance === 'none'`)
      expect(allMsgs.every((m) => m.aiProvenance === 'none')).toBe(true);

      // Partition & FTS isolation: searching `items` MUST NOT leak IM messages (`Token_XYZ_991`)!
      const leakedItems = await client.call<unknown[]>('listItems', {
        searchQuery: 'Token_XYZ_991',
      });
      expect(leakedItems).toEqual([]);

      // Unread count reflects 2 unread messages, and `markMessageRead` decrements to 1
      const countsBefore = await client.call<Record<string, number>>('getUnreadCounts');
      expect(countsBefore.messages).toBe(2);

      const markRes = await client.call<{ unreadCounts: Record<string, number> }>(
        'markMessageRead',
        { messageId: allMsgs[0]!.id }
      );
      expect(markRes.unreadCounts.messages).toBe(1);
    } finally {
      await manager.stop();
      await client.shutdown();
    }
  });

  it('Live Arch Linux session D-Bus round-trip (when session bus socket is reachable in current sandbox)', async () => {
    const busAddr = resolveSessionBusAddress(process.env);
    if (!busAddr) return;

    const liveBridge = new PassiveDbusNotifyBridge({ wireMode: 'binary' });
    const received: Array<{ platform: string; summary: string; body: string; meta: Record<string, unknown> }> = [];
    liveBridge.on('notification', (m) => received.push({
      platform: m.platform,
      summary: m.threadName,
      body: m.body,
      meta: m.meta,
    }));

    try {
      liveBridge.start();
      await new Promise((r) => setTimeout(r, 200));
      // Inside restricted containers (e.g. bwrap without D-Bus socket access), bridge transitions to bus_unavailable/monitoring_denied cleanly
      if (liveBridge.getPlatformHealth('wechat').state !== 'active') {
        expect(['bus_unavailable', 'monitoring_denied']).toContain(
          liveBridge.getPlatformHealth('wechat').state
        );
        return;
      }

      const uniqueToken = `SELFTEST_${Date.now()}`;
      const { sendSelfTestDesktopNotification } = await import('../src/bridges/dbus-monitor.js');
      const sent = await sendSelfTestDesktopNotification({
        summary: 'Meridian Live Bus Check',
        body: `Alice: Live binary wire roundtrip ${uniqueToken}`,
      });
      if (!sent.dispatched) return;

      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && !received.some((m) => m.body.includes(uniqueToken))) {
        await new Promise((r) => setTimeout(r, 50));
      }

      expect(received.some((m) => m.platform === 'wechat' && m.body.includes(uniqueToken))).toBe(
        true
      );
    } finally {
      liveBridge.stop();
    }
  });
});
