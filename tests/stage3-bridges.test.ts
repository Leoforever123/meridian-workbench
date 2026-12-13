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

    // Oversized (>16 MiB bodyLength) frame is skipped WITHOUT losing stream alignment for subsequent valid frames!
    const tooBigFrame = marshalDbusNotifyWireFrame({
      serial: 201,
      appName: 'WeChat',
      summary: 'Oversized Icon',
      body: 'Too large',
      rawByteHint: { key: 'image-data', bytes: Buffer.alloc(16 * 1024 * 1024 + 512) },
    });
    const postOversizedValidFrame = marshalDbusNotifyWireFrame({
      serial: 202,
      appName: 'WeChat',
      summary: 'Recovered Stream',
      body: 'Alice: 紧跟超大帧之后的正常消息仍可精确解码',
    });
    parser.push(tooBigFrame.subarray(0, 128));
    parser.push(Buffer.concat([tooBigFrame.subarray(128), postOversizedValidFrame]));
    expect(errors.length).toBe(1);
    expect(errors[0]!.message).toMatch(/exceeds safety limits/);
    expect(captured.length).toBe(3);
    expect(captured[2]!.serial).toBe(202);
    expect(captured[2]!.body).toBe('Alice: 紧跟超大帧之后的正常消息仍可精确解码');
  });

  it('D-Bus Text Monitor parser accurately extracts multiline bodies across fake-tail chunk splits and 1-byte UTF-8 CJK boundaries', () => {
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
      '   string "First line with "inner quotes" 中文跨字节切分校验',
      '   array [',
      '   ]',
      '   array [',
      '   ]',
      '   int32 -1',
      'method call fake header inside body',
      'Last line 分布式系统!"',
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

    // 1. Split right after the fake `   int32 -1\n` tail inside body!
    const fakeTailSplit = sampleLog.indexOf('   int32 -1\n') + '   int32 -1\n'.length;
    textParser.push(sampleLog.slice(0, fakeTailSplit));
    expect(captured.length).toBe(0);
    textParser.push(sampleLog.slice(fakeTailSplit));
    textParser.flush();
    expect(captured.length).toBe(1);
    expect(captured[0]!.appName).toBe('WeChat');
    expect(captured[0]!.summary).toBe('Alice (WeChat)');
    expect(captured[0]!.body).toContain('First line with "inner quotes" 中文跨字节切分校验');
    expect(captured[0]!.body).toContain('method call fake header inside body');
    expect(captured[0]!.body.endsWith('Last line 分布式系统!')).toBe(true);
    expect(captured[0]!.hints['desktop-entry']).toBe('com.tencent.WeChat');
    expect(captured[0]!.expireTimeout).toBe(3000);

    // 2. Push raw UTF-8 Buffer 1 byte at a time across multi-byte CJK code points
    const byteCaptured: ParsedDbusNotification[] = [];
    const byteParser = new DbusTextNotifyParser((n) => byteCaptured.push(n));
    const utf8Bytes = Buffer.from(sampleLog, 'utf8');
    for (let i = 0; i < utf8Bytes.length; i++) {
      byteParser.push(utf8Bytes.subarray(i, i + 1));
    }
    byteParser.flush();
    expect(byteCaptured.length).toBe(1);
    expect(byteCaptured[0]!.body).toBe(captured[0]!.body);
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

    // SafeStorage credential vault: fail-closed without keyring AND fail-closed on weak `basic_text` backend!
    const vaultDir = createSandboxSafeTempDir('meridian-tg-vault-');
    let keyringOn = false;
    let backendName = 'basic_text';
    const mockProtector: SecretProtector = {
      isEncryptionAvailable: () => keyringOn,
      getSelectedStorageBackend: () => backendName,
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
    ).toThrow(/受验证的系统密钥环/);

    // `isEncryptionAvailable() === true` with `basic_text` MUST STILL BE REJECTED!
    keyringOn = true;
    backendName = 'basic_text';
    expect(() =>
      vault.saveCredentials({
        mode: 'bot',
        botToken: '123456789:AAHfiqksKZ8WmR2z9pL1xQvB4nM7cK0jT12',
        allowedChatId: '987654321',
      })
    ).toThrow(/basic_text/);

    backendName = 'kwallet6';
    const status = vault.saveCredentials({
      mode: 'bot',
      botToken: '123456789:AAHfiqksKZ8WmR2z9pL1xQvB4nM7cK0jT12',
      allowedChatId: '987654321',
    });
    expect(status).toEqual({
      configured: true,
      mode: 'bot',
      keyringAvailable: true,
      backend: 'kwallet6',
    });
    const encFile = path.join(vaultDir, 'telegram-credentials.enc');
    expect(fs.statSync(encFile).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(encFile, 'utf8')).not.toContain('AAHfiqksKZ8');
    expect(vault.loadCredentials()?.mode).toBe('bot');

    // Exact 0600 enforcement: 0644, 0400, and 0700 MUST all fail closed!
    for (const badMode of [0o644, 0o400, 0o700]) {
      fs.chmodSync(encFile, badMode);
      expect(() => vault.loadCredentials()).toThrow(/严格 0o600/);
      expect(vault.getStatus().configured).toBe(false);
    }
    fs.chmodSync(encFile, 0o600);
    expect(vault.getStatus().configured).toBe(true);

    // Authenticated Bot API poll & reply filter by allowedChatId and redact botToken from errors
    const { pollTelegramBotUpdates, sendTelegramBotReply } = await import(
      '../src/bridges/telegram-adapter.js'
    );
    const botPolled = await pollTelegramBotUpdates(vault, 0, {
      lookupImpl: (async () => [
        { address: '149.154.167.220', family: 4 },
      ]) as unknown as SafeFetchOptions['lookupImpl'],
      requestImpl: ((_opts: unknown, cb: (res: unknown) => void) =>
        Object.assign(new EventEmitter(), {
          destroy() {},
          end() {
            cb(
              Object.assign(
                Readable.from([
                  Buffer.from(
                    JSON.stringify({
                      ok: true,
                      result: [
                        {
                          update_id: 10,
                          message: {
                            message_id: 88,
                            date: 1765000000,
                            text: 'Allowed chat message',
                            chat: { id: 987654321, title: 'Research Bot' },
                            from: { first_name: 'Leo' },
                          },
                        },
                        {
                          update_id: 11,
                          message: {
                            message_id: 89,
                            date: 1765000010,
                            text: 'Unauthorized chat MUST be ignored',
                            chat: { id: 111111111, title: 'Stranger' },
                          },
                        },
                      ],
                    })
                  ),
                ]),
                { statusCode: 200, headers: { 'content-type': 'application/json' } }
              )
            );
          },
        })) as never,
    });
    expect(botPolled.nextOffset).toBe(12);
    expect(botPolled.messages.length).toBe(1);
    expect(botPolled.messages[0]!.body).toBe('Allowed chat message');

    await expect(
      sendTelegramBotReply(vault, 'hello', {
        lookupImpl: (async () => {
          throw new Error('Simulated failure for 123456789:AAHfiqksKZ8WmR2z9pL1xQvB4nM7cK0jT12');
        }) as unknown as SafeFetchOptions['lookupImpl'],
      })
    ).rejects.toThrow(/\[REDACTED_BOT_TOKEN\]/);
  });

  it('WhatsApp sidecar strictly enforces canonical 127.0.0.1 loopback, encoded traversal block, credential-redacted errors, exact 0600 Bearer token, fail-closed auth, and WebSocket framing', async () => {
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
      'http://user:SUPER_SECRET_PASS@127.0.0.1:8787',
      'http://127.0.0.1:8787?leak=1',
      'http://127.0.0.1:8787/../admin',
      'http://127.0.0.1:8787/bridge/%2e%2e/admin',
      'http://127.0.0.1:8787/bridge/%2E/admin',
      'http://127.0.0.1:8787/bridge/%2f/admin',
      'http://127.0.0.1:8787/bridge/%5c/admin',
    ]) {
      let caught: Error | null = null;
      try {
        validateWhatsAppSidecarUrl(badUrl);
      } catch (err) {
        caught = err as Error;
      }
      expect(caught).toBeInstanceOf(WhatsAppSidecarSecurityError);
      // Error diagnostic MUST NEVER echo embedded credentials or query secrets!
      expect(caught!.message).not.toContain('SUPER_SECRET_PASS');
      expect(caught!.message).not.toContain('leak=1');
    }

    const validEp = validateWhatsAppSidecarUrl('ws://127.0.0.1:18787/bridge/');
    expect(validEp).toEqual({
      protocol: 'ws:',
      hostname: '127.0.0.1',
      port: 18787,
      pathname: '/bridge',
      httpBaseUrl: 'http://127.0.0.1:18787/bridge',
      wsUrl: 'ws://127.0.0.1:18787/bridge',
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
    let nextAuthFlag = true;
    const adapter = new WhatsAppSidecarAdapter(waDir, async (opts) => {
      networkCalls++;
      expect(opts.hostname).toBe('127.0.0.1');
      expect(opts.agent).toBeDefined();
      expect((opts.headers as Record<string, string>).Authorization).toBe(
        `Bearer ${tok1.token}`
      );
      return {
        status: 200,
        bodyText: JSON.stringify({
          authenticated: nextAuthFlag,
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

    // HTTP 200 with `authenticated: false` MUST fail closed and reject messages!
    adapter.configure({ enabled: true, url: 'http://127.0.0.1:18787' });
    nextAuthFlag = false;
    await expect(adapter.pollMessages()).rejects.toThrow(/authenticated=false/);
    expect(adapter.getStatus().authenticated).toBe(false);
    expect(adapter.getStatus().lastError).toMatch(/authenticated=false/);

    // Enabled + `authenticated: true` -> attaches Bearer token & parses message
    nextAuthFlag = true;
    const msgs = await adapter.pollMessages();
    expect(networkCalls).toBe(2);
    expect(msgs.length).toBe(1);
    expect(msgs[0]!.dedupeKey).toBe('wa:sidecar:wa_msg_1');

    // 302 redirect response from local port MUST be rejected (never followed!)
    const redirectAdapter = new WhatsAppSidecarAdapter(waDir, async () => ({
      status: 302,
      bodyText: '',
    }));
    redirectAdapter.configure({ enabled: true, url: 'http://127.0.0.1:18787' });
    await expect(redirectAdapter.pollMessages()).rejects.toThrow(/302/);

    // Exact 0600 enforcement on token file: 0644, 0400, 0700 MUST fail closed AND record lastError!
    for (const badMode of [0o644, 0o400, 0o700]) {
      fs.chmodSync(tok1.tokenPath, badMode);
      await expect(adapter.pollMessages()).rejects.toThrow(/严格 0o600/);
      expect(adapter.getStatus().authenticated).toBe(false);
      expect(adapter.getStatus().lastError).toMatch(/严格 0o600/);
    }
    fs.chmodSync(tok1.tokenPath, 0o600);
  });

  it('H1–H5 Adversarial Regression Suite: bounded IM classification, ENOENT immediate stop, cross-origin/nested Telegram DOM block, BridgeManager stop() drain, and WebSocket auth gate', async () => {
    const {
      normalizeImNotificationToMessage,
    } = await import('../src/bridges/dbus-monitor.js');
    const {
      LOOPBACK_DIRECT_HTTP_AGENT,
      encodeMaskedClientWsFrame,
      decodeServerWsFrames,
    } = await import('../src/bridges/whatsapp-sidecar.js');
    const cryptoMod = await import('node:crypto');

    // H1: LOOPBACK_DIRECT_HTTP_AGENT disables proxyEnv (`{}`)
    expect((LOOPBACK_DIRECT_HTTP_AGENT as unknown as { options?: { proxyEnv?: unknown } }).options?.proxyEnv).toEqual({});

    // H2: False-positive browser notifications & updater icon spoofing MUST return null!
    expect(
      classifyNotificationPlatform({
        appName: 'Chromium',
        appIcon: '',
        hints: { 'x-kde-origin-name': 'https://notwhatsapp.com' },
        summary: 'Fake WhatsApp',
        body: 'Phishing alert',
      })
    ).toBeNull();
    expect(
      classifyNotificationPlatform({
        appName: 'Chromium',
        appIcon: '',
        hints: { 'x-kde-origin-name': 'https://news.example.com' },
        summary: 'WhatsApp policy update',
        body: 'Article body',
      })
    ).toBeNull();
    expect(
      classifyNotificationPlatform({
        appName: 'PackageUpdater',
        appIcon: 'updater-com.tencent.wechat-icon',
        hints: { 'desktop-entry': 'org.kde.discover' },
        summary: 'Update available',
        body: 'WeChat update ready',
      })
    ).toBeNull();

    // M1: Immediate `start()` followed by `stop()` with nonexistent binary MUST NOT crash on next-tick ENOENT!
    const missingBinBridge = new PassiveDbusNotifyBridge({
      dbusMonitorBin: '/missing/meridian-nonexistent-dbus-monitor-xyz',
      env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/missing/bus' },
    });
    missingBinBridge.start();
    missingBinBridge.stop();
    await new Promise((r) => setTimeout(r, 40));
    expect(missingBinBridge.getPlatformHealth('wechat').state).toBe('disabled');

    // M4: Reused (sender, serial, replacesId) on another day or session MUST NOT collide!
    const day1 = normalizeImNotificationToMessage(
      {
        serial: 5,
        senderBusName: ':1.10',
        appName: 'WeChat',
        replacesId: 0,
        appIcon: '',
        summary: 'Alice',
        body: 'Message on Monday',
        actions: [],
        hints: {},
        expireTimeout: -1,
        receivedAt: '2026-12-13T10:00:00.000Z',
      },
      'session_a'
    )!;
    const day2 = normalizeImNotificationToMessage(
      {
        serial: 5,
        senderBusName: ':1.10',
        appName: 'WeChat',
        replacesId: 0,
        appIcon: '',
        summary: 'Alice',
        body: 'Different message on Tuesday',
        actions: [],
        hints: {},
        expireTimeout: -1,
        receivedAt: '2026-12-14T10:00:00.000Z',
      },
      'session_b'
    )!;
    expect(day1.dedupeKey).not.toBe(day2.dedupeKey);

    // M5: Nested cross-channel DOM node MUST NOT supply outer channel's body, and 302 redirects MUST be rejected!
    const nestedHtml = `
      <div class="tgme_widget_message" data-post="myfeed/10">
        <div class="tgme_widget_message" data-post="otherfeed/99">
          <div class="tgme_widget_message_text">Stolen cross-channel body!</div>
        </div>
      </div>
    `;
    expect(parseTelegramPublicChannelHtml(nestedHtml, 'myfeed')).toEqual([]);

    for (const redirectTarget of [
      'http://news.example.com/landing',
      'https://t.me/s/otherfeed',
    ]) {
      await expect(
        fetchTelegramPublicChannelMessages('myfeed', {
          lookupImpl: (async () => [
            { address: '149.154.167.99', family: 4 },
          ]) as unknown as SafeFetchOptions['lookupImpl'],
          requestImpl: ((_opts: unknown, cb: (res: unknown) => void) =>
            Object.assign(new EventEmitter(), {
              destroy() {},
              end() {
                queueMicrotask(() =>
                  cb(
                    Object.assign(Readable.from([Buffer.alloc(0)]), {
                      statusCode: 302,
                      headers: { location: redirectTarget },
                    })
                  )
                );
              },
            })) as never,
        })
      ).rejects.toThrow();
    }

    // H3: Direct `syncTelegramChannelsNow()` in flight when `stop()` is called MUST finish draining
    //     BEFORE `stop()` resolves AND MUST NEVER ingest after `stop()`!
    const timeline: string[] = [];
    let releaseLookup!: (v: Array<{ address: string; family: number }>) => void;
    const lookupGate = new Promise<Array<{ address: string; family: number }>>((res) => {
      releaseLookup = res;
    });
    const drainDir = createSandboxSafeTempDir('meridian-h3-drain-');
    const drainMgr = new BridgeManager({
      dataDir: drainDir,
      env: {},
      fetchOptions: {
        lookupImpl: (() => lookupGate) as unknown as SafeFetchOptions['lookupImpl'],
        requestImpl: ((_opts: unknown, cb: (res: unknown) => void) =>
          Object.assign(new EventEmitter(), {
            destroy() {},
            end() {
              cb(
                Object.assign(
                  Readable.from([
                    Buffer.from(
                      '<div class="tgme_widget_message" data-post="myfeed/42"><div class="tgme_widget_message_text">late</div></div>'
                    ),
                  ]),
                  { statusCode: 200, headers: {} }
                )
              );
            },
          })) as never,
      },
      ledger: {
        getWorkbenchSettings: async () => ({
          theme: 'dark',
          dshProvider: 'deepseek-account',
          dshModel: 'deepseek-flash',
          imCloudAiConsent: false,
          whatsappSidecarEnabled: false,
          whatsappSidecarUrl: 'ws://127.0.0.1:29341/events',
          telegramPublicChannels: [],
        }),
        ingestMessage: async (m) => {
          timeline.push(`ingest:${m.platform}`);
          return { inserted: true, record: m as never };
        },
      },
    });
    await drainMgr.start();
    const syncPromise = drainMgr.syncTelegramChannelsNow(['myfeed']);
    const stopPromise = drainMgr.stop().then(() => {
      timeline.push('stop:returned');
    });
    // Release lookup while `stop()` is waiting on `flush()`
    setTimeout(() => releaseLookup([{ address: '149.154.167.99', family: 4 }]), 15);
    await Promise.all([syncPromise, stopPromise]);
    expect(timeline).toEqual(['stop:returned']); // ZERO post-stop ingest!

    // Loopback RFC 6455 WebSocket upgrade + fail-closed `authenticated` gate
    const wsDir = createSandboxSafeTempDir('meridian-ws-');
    ensureWhatsAppSidecarBearerToken(wsDir);
    const wsAdapter = new WhatsAppSidecarAdapter(wsDir);
    wsAdapter.configure({ enabled: true, url: 'ws://127.0.0.1:29341/events' });
    const mockDuplex = new PassThrough();
    const wsMsgs: unknown[] = [];
    wsAdapter.on('message', (m) => wsMsgs.push(m));
    await wsAdapter.connectLoopbackWebSocket(async (reqOpts) => {
      const key = String((reqOpts.headers as Record<string, string>)['Sec-WebSocket-Key']);
      const accept = cryptoMod
        .createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      return {
        statusCode: 101,
        headers: { 'sec-websocket-accept': accept },
        socket: mockDuplex,
        head: Buffer.alloc(0),
      };
    });

    const makeServerTextFrame = (obj: unknown) => {
      const payload = Buffer.from(JSON.stringify(obj), 'utf8');
      const hdr =
        payload.length < 126
          ? Buffer.from([0x81, payload.length])
          : (() => {
              const b = Buffer.alloc(4);
              b[0] = 0x81;
              b[1] = 126;
              b.writeUInt16BE(payload.length, 2);
              return b;
            })();
      return Buffer.concat([hdr, payload]);
    };

    // Unauthenticated WS message frame MUST be ignored!
    mockDuplex.write(
      makeServerTextFrame({
        authenticated: false,
        messages: [{ id: 'unauth_1', chatName: 'C', senderName: 'S', text: 'drop me' }],
      })
    );
    expect(wsMsgs.length).toBe(0);

    // Authenticated WS message frame is accepted, and client reply frame is masked RFC 6455 text!
    mockDuplex.write(
      makeServerTextFrame({
        authenticated: true,
        messages: [{ id: 'auth_2', chatName: 'Systems', senderName: 'Eve', text: 'WS verified' }],
      })
    );
    expect(wsMsgs.length).toBe(1);
    const clientFrame = encodeMaskedClientWsFrame(0x1, Buffer.from('{"hello":1}', 'utf8'));
    expect((clientFrame[1]! & 0x80) !== 0).toBe(true);
    expect(decodeServerWsFrames(clientFrame).frames[0]!.payload.toString('utf8')).toBe(
      '{"hello":1}'
    );
    wsAdapter.disconnectWebSocket();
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
