import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Duplex, PassThrough, Readable } from 'node:stream';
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
  redactEndpointForDiagnostic,
  validateWhatsAppSidecarUrl,
  verifySidecarBearerAuthorization,
  WhatsAppSidecarAdapter,
  WhatsAppSidecarSecurityError,
} from '../src/bridges/whatsapp-sidecar.js';
import { MeridianDatabase } from '../src/core/database.js';
import { LedgerWorkerClient } from '../src/core/ledger-client.js';
import type { SafeFetchOptions } from '../src/core/ssrf-fetcher.js';

const tempDirs: string[] = [];

function replyBinding(sidecarEndpoint: string, accountId = 'account-A') {
  return { accountId, sidecarEndpoint, configuredEndpoint: sidecarEndpoint };
}
const wsBinding = replyBinding('ws://127.0.0.1:29341/events');
const httpBinding = replyBinding('http://127.0.0.1:29341/fixture');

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
      pid: 42424,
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

    // Exact 0600 enforcement: 0644, 0400, 0700, sticky 01600, setuid 04600, and symlinks MUST all fail closed!
    for (const badMode of [0o644, 0o400, 0o700, 0o1600, 0o4600]) {
      fs.chmodSync(encFile, badMode);
      expect(() => vault.loadCredentials()).toThrow(/严格 0o0?600/);
      expect(vault.getStatus().configured).toBe(false);
    }
    fs.chmodSync(encFile, 0o600);
    fs.renameSync(encFile, `${encFile}.orig`);
    fs.symlinkSync(`${encFile}.orig`, encFile);
    expect(() => vault.loadCredentials()).toThrow(/严格 0o0?600/);
    fs.unlinkSync(encFile);
    fs.renameSync(`${encFile}.orig`, encFile);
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

    // Telegram Bot API sendMessage MUST send chat_id & text in POST JSON body (zero query leakage),
    // require valid positive integer message_id, and redact token + allowedChatId + private reply text on errors!
    let seenMethod = '';
    let seenPath = '';
    let seenBody = '';
    const replyOk = await sendTelegramBotReply(vault, 'PRIVATE FIXTURE REPLY', {
      lookupImpl: (async () => [
        { address: '149.154.167.220', family: 4 },
      ]) as unknown as SafeFetchOptions['lookupImpl'],
      requestImpl: ((opts: { method?: string; path?: string }, cb: (res: unknown) => void) => {
        seenMethod = String(opts.method ?? '');
        seenPath = String(opts.path ?? '');
        const chunks: Buffer[] = [];
        return Object.assign(new EventEmitter(), {
          write(chunk: Buffer | string) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            return true;
          },
          destroy() {},
          end(chunk?: Buffer | string) {
            if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            seenBody = Buffer.concat(chunks).toString('utf8');
            queueMicrotask(() =>
              cb(
                Object.assign(
                  Readable.from([Buffer.from(JSON.stringify({ ok: true, result: { message_id: 22 } }))]),
                  { statusCode: 200, headers: { 'content-type': 'application/json' } }
                )
              )
            );
          },
        });
      }) as never,
    });
    expect(replyOk).toEqual({ messageId: '22' });
    expect(seenMethod).toBe('POST');
    expect(seenPath).not.toContain('987654321');
    expect(seenPath).not.toContain('PRIVATE');
    expect(JSON.parse(seenBody)).toEqual({
      chat_id: '987654321',
      text: 'PRIVATE FIXTURE REPLY',
    });

    // Missing `message_id` MUST fail closed (never fabricate `Date.now()`)
    await expect(
      sendTelegramBotReply(vault, 'PRIVATE FIXTURE REPLY', {
        lookupImpl: (async () => [
          { address: '149.154.167.220', family: 4 },
        ]) as unknown as SafeFetchOptions['lookupImpl'],
        requestImpl: ((_opts: unknown, cb: (res: unknown) => void) =>
          Object.assign(new EventEmitter(), {
            write() {
              return true;
            },
            destroy() {},
            end() {
              queueMicrotask(() =>
                cb(
                  Object.assign(Readable.from([Buffer.from(JSON.stringify({ ok: true }))]), {
                    statusCode: 200,
                    headers: { 'content-type': 'application/json' },
                  })
                )
              );
            },
          })) as never,
      })
    ).rejects.toThrow(/缺少有效的 message_id/);

    // HTTP 400 and thrown transport errors MUST redact botToken, allowedChatId, and private reply text!
    for (const errCase of ['http400', 'transport'] as const) {
      let caughtErr: Error | null = null;
      try {
        await sendTelegramBotReply(vault, 'PRIVATE FIXTURE', {
          lookupImpl: (async () => {
            if (errCase === 'transport') {
              throw new Error(
                'Simulated failure for 123456789:AAHfiqksKZ8WmR2z9pL1xQvB4nM7cK0jT12 chat=987654321 text=PRIVATE%20FIXTURE raw=PRIVATE FIXTURE'
              );
            }
            return [{ address: '149.154.167.220', family: 4 }];
          }) as unknown as SafeFetchOptions['lookupImpl'],
          requestImpl: ((_opts: unknown, cb: (res: unknown) => void) =>
            Object.assign(new EventEmitter(), {
              write() {
                return true;
              },
              destroy() {},
              end() {
                queueMicrotask(() =>
                  cb(
                    Object.assign(
                      Readable.from([
                        Buffer.from(
                          JSON.stringify({
                            ok: false,
                            description: 'Bad Request: chat 987654321 rejected PRIVATE FIXTURE',
                          })
                        ),
                      ]),
                      { statusCode: 400, headers: { 'content-type': 'application/json' } }
                    )
                  )
                );
              },
            })) as never,
        });
      } catch (err) {
        caughtErr = err as Error;
      }
      expect(caughtErr).not.toBeNull();
      expect(caughtErr!.message).not.toContain('AAHfiqksKZ8');
      expect(caughtErr!.message).not.toContain('987654321');
      expect(caughtErr!.message).not.toContain('PRIVATE FIXTURE');
      expect(caughtErr!.message).not.toContain('PRIVATE%20FIXTURE');
    }
  });

  it('checks the pinned WhatsApp endpoint and fresh HTTP identity before transmitting any draft', async () => {
    const endpoint = httpBinding.sidecarEndpoint;
    const writes: unknown[] = [];
    let status: unknown;
    const adapter = new WhatsAppSidecarAdapter(
      createSandboxSafeTempDir('wa-binding-'),
      async (opts, body) => {
        if (opts.method === 'POST') {
          writes.push(JSON.parse(body!));
          return { status: 200, bodyText: '{"ok":true}' };
        }
        expect(body).toBeNull();
        if (opts.path === '/fixture/messages')
          return {
            status: 200,
            bodyText: JSON.stringify({
              authenticated: true,
              whatsappAccount: 'account-A',
              messages: [
                { id: '1', remoteJid: 'sam', chatName: 'Sam', senderName: 'Sam', text: 'Hey' },
              ],
            }),
          };
        expect(opts.path).toBe('/fixture/status');
        return { status: 200, bodyText: JSON.stringify(status) };
      }
    );
    adapter.configure({ enabled: true, url: endpoint });
    const [inbound] = await adapter.pollMessages();
    expect(inbound.meta).toMatchObject({
      accountId: 'account-A',
      remoteJid: 'sam',
      sidecarEndpoint: endpoint,
    });
    const reply = () => adapter.sendSingleChatManualReply('sam', 'private', httpBinding);
    for (status of [
      { authenticated: true, accountId: 'account-B' },
      { authenticated: false, accountId: 'account-A' },
      { authenticated: true },
      { authenticated: true, accountId: 'account-A', whatsappAccount: 'account-B' },
    ])
      await expect(reply()).rejects.toThrow(/account or endpoint mismatch/);
    status = { authenticated: true, accountId: 'account-A' };
    await expect(
      adapter.sendSingleChatManualReply('sam', 'private', {
        ...httpBinding,
        configuredEndpoint: endpoint + '/other',
      })
    ).rejects.toThrow(/endpoint mismatch/);
    const pending = reply();
    adapter.configure({ enabled: true, url: endpoint + '/other' });
    await expect(pending).rejects.toThrow(/endpoint mismatch/);
    await expect(reply()).rejects.toThrow(/endpoint mismatch/);
    expect(writes).toEqual([]);
    adapter.configure({ enabled: true, url: endpoint });
    await expect(reply()).resolves.toMatchObject({ remoteConfirmed: true });
    expect(writes).toEqual([{ chatId: 'sam', accountId: 'account-A', text: 'private' }]);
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

    // Exact 0600 enforcement on token file (including 01600, 04600, 0644, 0400, 0700) across BOTH poll and manual reply!
    for (const badMode of [0o644, 0o400, 0o700, 0o1600, 0o4600]) {
      fs.chmodSync(tok1.tokenPath, badMode);
      await expect(adapter.pollMessages()).rejects.toThrow(/严格 0o0?600/);
      expect(adapter.getStatus().authenticated).toBe(false);
      expect(adapter.getStatus().lastError).toMatch(/严格 0o0?600/);
    }
    fs.chmodSync(tok1.tokenPath, 0o600);
    await adapter.pollMessages();
    expect(adapter.getStatus().authenticated).toBe(true);
    fs.chmodSync(tok1.tokenPath, 0o644);
    await expect(adapter.sendSingleChatManualReply('Carol', 'Test reply', replyBinding('http://127.0.0.1:18787'))).rejects.toThrow(
      /严格 0o0?600/
    );
    expect(adapter.getStatus().authenticated).toBe(false);
    fs.chmodSync(tok1.tokenPath, 0o600);
  });

  it('H1–H5 Adversarial Regression Suite: bounded IM classification, ENOENT immediate stop, cross-origin/nested Telegram DOM block, BridgeManager stop() drain, and WebSocket auth gate', async () => {
    const {
      normalizeImNotificationToMessage,
    } = await import('../src/bridges/dbus-monitor.js');
    const {
      LOOPBACK_DIRECT_HTTP_AGENT,
      encodeMaskedClientWsFrame,
      decodeMaskedClientWsFrame,
      decodeServerWsFrames,
    } = await import('../src/bridges/whatsapp-sidecar.js');
    const cryptoMod = await import('node:crypto');
    const netMod = (await import('node:net')).default;

    // H1: Observe ACTUAL runtime socket connection behavior across HTTP poll, HTTP reply, and WebSocket upgrade
    expect(
      (LOOPBACK_DIRECT_HTTP_AGENT as unknown as { options?: { proxyEnv?: unknown } }).options
        ?.proxyEnv
    ).toEqual({});
    const h1Dir = createSandboxSafeTempDir('meridian-h1-connect-');
    ensureWhatsAppSidecarBearerToken(h1Dir);
    const originalConnect = netMod.Socket.prototype.connect;
    const connectTrace: Array<{ host?: string; port?: number; family?: number }> = [];
    const callsBefore = LOOPBACK_DIRECT_HTTP_AGENT.createConnectionCalls;
    netMod.Socket.prototype.connect = function (...args: unknown[]) {
      const rawArg = Array.isArray(args[0]) ? args[0][0] : args[0];
      const opts = (rawArg ?? {}) as { host?: string; port?: number; family?: number };
      connectTrace.push({ host: opts.host, port: opts.port, family: opts.family });
      queueMicrotask(() => this.destroy(new Error('synthetic stop before I/O')));
      return this;
    };
    try {
      const realTransportAdapter = new WhatsAppSidecarAdapter(h1Dir);
      realTransportAdapter.configure({ enabled: true, url: 'http://127.0.0.1:29341' });
      await realTransportAdapter.pollMessages().catch(() => undefined);
      await realTransportAdapter.sendSingleChatManualReply('ID', 'fixture', replyBinding('http://127.0.0.1:29341')).catch(() => undefined);
      realTransportAdapter.configure({ enabled: true, url: 'ws://127.0.0.1:29341/events' });
      await realTransportAdapter.connectLoopbackWebSocket().catch(() => undefined);
    } finally {
      netMod.Socket.prototype.connect = originalConnect;
    }
    expect(LOOPBACK_DIRECT_HTTP_AGENT.createConnectionCalls - callsBefore).toBe(3);
    expect(connectTrace).toEqual([
      { host: '127.0.0.1', port: 29341, family: 4 },
      { host: '127.0.0.1', port: 29341, family: 4 },
      { host: '127.0.0.1', port: 29341, family: 4 },
    ]);

    // H2: Strict notification classifier matrix (explicit https:// required, conflicting IDs rejected, org.telegram.desktop preserved)
    const h2Cases: Array<[string, string, string, string | null]> = [
      ['Chromium', '', 'web.whatsapp.com', null],
      ['Firefox', '', 'https://web.telegram.org', 'telegram'],
      ['Chromium', 'com.tencent.wechat', 'https://web.telegram.org', null],
      ['WeChat', '', 'https://web.whatsapp.com', null],
      ['Telegram Desktop', 'org.telegram.desktop', '', 'telegram'],
      ['Telegram Desktop', 'org.telegram.desktop.desktop', '', 'telegram'],
      ['Slack', 'firefox', 'https://web.whatsapp.com', null],
      ['PackageUpdater', 'org.kde.discover', '', null],
    ];
    for (const [appName, desktopEntry, originName, expectedPlatform] of h2Cases) {
      expect(
        classifyNotificationPlatform({
          appName,
          appIcon: 'WeChat',
          hints: {
            ...(desktopEntry ? { 'desktop-entry': desktopEntry } : {}),
            ...(originName ? { 'x-kde-origin-name': originName } : {}),
          },
          summary: 'WhatsApp policy update',
          body: 'Sample notification',
        })
      ).toBe(expectedPlatform);
    }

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

    // M2: 45ms idle delay across BOTH a fake-tail split AND a multibyte UTF-8 CJK split in text mode MUST preserve frame & decoder!
    const m2Header =
      'method call time=1797199595.432297 sender=:1.727 -> destination=:1.8 serial=9 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify';
    const m2Tail = ['   array [', '   ]', '   array [', '   ]', '   int32 -1', ''].join('\n');
    const m2First = [
      m2Header,
      '   string "WeChat"',
      '   uint32 0',
      '   string ""',
      '   string "Test"',
      '   string "first 中文',
      m2Tail,
    ].join('\n');
    const m2Second = `last line!"\n${m2Tail}`;
    const m2Raw = Buffer.from(m2First + m2Second, 'utf8');
    for (const cut of [Buffer.byteLength(m2First), Buffer.from(m2First, 'utf8').indexOf('中') + 1]) {
      const fakeProc = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: () => true,
      });
      const m2Bridge = new PassiveDbusNotifyBridge({
        env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/fixture' },
        wireMode: 'text',
        spawnImpl: (() => fakeProc) as unknown as SpawnDbusFn,
      });
      const m2Bodies: string[] = [];
      m2Bridge.on('notification', (m) => m2Bodies.push(m.body));
      m2Bridge.start();
      fakeProc.stdout.write(m2Raw.subarray(0, cut));
      await new Promise((r) => setTimeout(r, 45));
      fakeProc.stdout.write(m2Raw.subarray(cut));
      await new Promise((r) => setTimeout(r, 45));
      m2Bridge.stop();
      expect(m2Bodies).toEqual(['first 中文\n   array [\n   ]\n   array [\n   ]\n   int32 -1\nlast line!']);
    }

    // M5: Nested foreign post subtrees & nested channel headers MUST NEVER contaminate outer post text or attribution!
    const wrapPost = (id: string, inner: string) =>
      `<div class="tgme_widget_message" data-post="${id}">${inner}</div>`;
    const wrapBody = (txt: string) => `<div class="tgme_widget_message_text">${txt}</div>`;
    const nestedForeign = wrapPost('otherfeed/99', wrapBody('foreign'));
    expect(parseTelegramPublicChannelHtml(wrapPost('myfeed/10', nestedForeign), 'myfeed')).toEqual(
      []
    );
    expect(
      parseTelegramPublicChannelHtml(
        wrapPost('myfeed/10', wrapBody(`first${nestedForeign}`)),
        'myfeed'
      ).map((m) => [m.threadName, m.senderName, m.body])
    ).toEqual([['@myfeed', '@myfeed', 'first']]);
    expect(
      parseTelegramPublicChannelHtml(
        wrapPost('otherfeed/99', wrapPost('myfeed/10', wrapBody('nested matched handle'))),
        'myfeed'
      )
    ).toEqual([]);
    expect(
      parseTelegramPublicChannelHtml(
        wrapPost(
          'myfeed/10',
          wrapBody('own') + wrapPost('otherfeed/99', '<div class="tgme_header_title">foreign title</div>')
        ),
        'myfeed'
      ).map((m) => [m.threadName, m.senderName, m.body])
    ).toEqual([['@myfeed', '@myfeed', 'own']]);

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
    // Release lookup while `stop()` is waiting on `flush()`, proving `lookup:resumed` completes BEFORE `stop:returned`!
    setTimeout(() => {
      timeline.push('lookup:resumed');
      releaseLookup([{ address: '149.154.167.99', family: 4 }]);
    }, 15);
    await Promise.all([syncPromise, stopPromise]);
    expect(timeline).toEqual(['lookup:resumed', 'stop:returned']); // Drained before stop() returned & ZERO post-stop ingest!

    // Loopback RFC 6455 WebSocket upgrade, strict server unmasked/fragmentation rules, auth revocation, and shutdown races
    const wsDir = createSandboxSafeTempDir('meridian-ws-');
    const wsTok = ensureWhatsAppSidecarBearerToken(wsDir);
    const makeWsUpgradeResponse = (
      reqOpts: { headers?: Record<string, unknown> },
      socket: Duplex,
      head: Buffer = Buffer.alloc(0)
    ) => {
      const key = String(reqOpts.headers?.['Sec-WebSocket-Key'] ?? '');
      const accept = cryptoMod
        .createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      return {
        statusCode: 101,
        headers: { 'sec-websocket-accept': accept },
        socket,
        head,
      };
    };
    const makeServerFrame = (rawPayload: Buffer | string | object, b0 = 0x81) => {
      const payload = Buffer.isBuffer(rawPayload)
        ? rawPayload
        : Buffer.from(
            typeof rawPayload === 'string' ? rawPayload : JSON.stringify(rawPayload),
            'utf8'
          );
      const hdr =
        payload.length < 126
          ? Buffer.from([b0, payload.length])
          : (() => {
              const b = Buffer.alloc(4);
              b[0] = b0;
              b[1] = 126;
              b.writeUInt16BE(payload.length, 2);
              return b;
            })();
      return Buffer.concat([hdr, payload]);
    };

    const httpFallbackCalls: string[] = [];
    const wsAdapter = new WhatsAppSidecarAdapter(wsDir, async (o) => {
      httpFallbackCalls.push(`${o.method} ${o.path}`);
      return { status: 200, bodyText: '{"authenticated":false}' };
    });
    wsAdapter.configure({ enabled: true, url: 'ws://127.0.0.1:29341/events' });
    const makeOutboundDuplex = (opts?: { failWriteErr?: Error }) => {
      const out: Buffer[] = [];
      const sock = new Duplex({
        read() {},
        write(chunk, _enc, cb) {
          if (opts?.failWriteErr) {
            cb(opts.failWriteErr);
            return;
          }
          out.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          cb();
        },
      });
      return { sock, out };
    };

    const wsMsgs: unknown[] = [];
    wsAdapter.on('message', (m) => wsMsgs.push(m));
    const conn1 = makeOutboundDuplex();
    await wsAdapter.connectLoopbackWebSocket(async (reqOpts) =>
      makeWsUpgradeResponse(reqOpts as { headers?: Record<string, unknown> }, conn1.sock)
    );

    // 1. Before `{ authenticated: true }`, manual reply MUST reject WITHOUT closing waiting socket & WITHOUT HTTP fallback,
    //    while explicit `{ authenticated: false }` revocation MUST immediately destroy the socket!
    await expect(wsAdapter.sendSingleChatManualReply('C', 'blocked reply', wsBinding)).rejects.toThrow(
      /尚未完成设备认证/
    );
    expect(httpFallbackCalls).toEqual([]);
    conn1.sock.emit(
      'data',
      makeServerFrame({
        authenticated: false,
        messages: [{ id: 'unauth_1', chatName: 'C', senderName: 'S', text: 'drop me' }],
      })
    );
    expect(wsMsgs.length).toBe(0);
    expect(conn1.sock.destroyed).toBe(true);
    expect(wsAdapter.getStatus().wsConnected).toBe(false);
    // Old revoked socket MUST NOT be able to re-authenticate without a fresh connection!
    conn1.sock.emit(
      'data',
      makeServerFrame({
        authenticated: true,
        messages: [{ id: 'stale_reauth', chatName: 'C', senderName: 'S', text: 'must ignore' }],
      })
    );
    expect(wsMsgs.length).toBe(0);
    expect(wsAdapter.getStatus().authenticated).toBe(false);

    // 2. Fresh connection: fragmented RFC 6455 text message (`FIN=0, opcode=0x1` + interleaved Ping `0x9` + `FIN=1, opcode=0x0`)
    //    + verified outbound manual reply write (`ws_transport_submitted`)!
    const conn2 = makeOutboundDuplex();
    await wsAdapter.connectLoopbackWebSocket(async (reqOpts) =>
      makeWsUpgradeResponse(reqOpts as { headers?: Record<string, unknown> }, conn2.sock)
    );
    conn2.sock.emit(
      'data',
      Buffer.concat([
        makeServerFrame('{"authentica', 0x01),
        makeServerFrame('ping-ok', 0x89),
        makeServerFrame('ted":true,"accountId":"account-A"}', 0x80),
        makeServerFrame({
          messages: [{ id: 'frag_1', chatName: 'Systems', senderName: 'Eve', text: 'Fragmented WS verified' }],
        }),
      ])
    );
    expect(wsMsgs.length).toBe(1);
    expect(wsAdapter.getStatus().authenticated).toBe(true);
    expect(conn2.out.length).toBe(1);
    const pongDecoded = decodeMaskedClientWsFrame(conn2.out[0]!);
    expect(pongDecoded.opcode).toBe(0xa);
    expect(pongDecoded.payload.toString('utf8')).toBe('ping-ok');

    expect(wsMsgs[0]).toMatchObject({
      meta: { accountId: 'account-A', sidecarEndpoint: wsBinding.sidecarEndpoint },
    });
    await expect(
      wsAdapter.sendSingleChatManualReply('Systems', 'wrong account', {
        ...wsBinding,
        accountId: 'account-B',
      })
    ).rejects.toThrow(/mismatch/);
    expect(conn2.out).toHaveLength(1);
    const wsReplyRes = await wsAdapter.sendSingleChatManualReply(
      'Systems',
      'Manual WS reply',
      wsBinding
    );
    expect(wsReplyRes).toEqual({
      ok: true,
      delivery: 'ws_transport_submitted',
      remoteConfirmed: false,
    });
    expect(conn2.out.length).toBe(2);
    expect(JSON.parse(decodeMaskedClientWsFrame(conn2.out[1]!).payload.toString('utf8'))).toEqual({
      type: 'reply',
      chatId: 'Systems',
      accountId: 'account-A',
      text: 'Manual WS reply',
    });

    for (const accountId of ['account-B', undefined]) {
      conn2.sock.emit('data', makeServerFrame({ authenticated: true, accountId }));
      await expect(
        wsAdapter.sendSingleChatManualReply('Systems', 'stale account', wsBinding)
      ).rejects.toThrow(/mismatch/);
      expect(conn2.out).toHaveLength(2);
    }

    // 3. Client outbound frame is masked, whereas `decodeServerWsFrames` REJECTS masked frames per RFC 6455 §5.1!
    const clientFrame = encodeMaskedClientWsFrame(0x1, Buffer.from('{"hello":1}', 'utf8'));
    expect((clientFrame[1]! & 0x80) !== 0).toBe(true);
    expect(decodeMaskedClientWsFrame(clientFrame).payload.toString('utf8')).toBe('{"hello":1}');
    expect(() => decodeServerWsFrames(clientFrame)).toThrow(/严禁设置 MASK 位/);

    // 4. Explicit auth revocation (`{ authenticated: false }`) after `{ authenticated: true }` destroys connection
    //    and blocks same-socket re-authentication!
    conn2.sock.emit(
      'data',
      makeServerFrame({
        authenticated: false,
        messages: [{ id: 'revoked_1', chatName: 'Systems', senderName: 'Eve', text: 'dropped' }],
      })
    );
    expect(conn2.sock.destroyed).toBe(true);
    expect(wsAdapter.getStatus()).toMatchObject({
      enabled: true,
      authenticated: false,
      wsConnected: false,
    });
    conn2.sock.emit(
      'data',
      makeServerFrame({
        authenticated: true,
        messages: [{ id: 'revoked_reauth', chatName: 'Systems', senderName: 'Eve', text: 'also dropped' }],
      })
    );
    expect(wsMsgs.length).toBe(1);
    expect(wsAdapter.getStatus().authenticated).toBe(false);

    // 5. Fresh connection: trigger 0644 token permission failure during `sendSingleChatManualReply` ->
    //    MUST revoke authentication AND close the WebSocket so subsequent frames cannot deliver!
    const conn3 = makeOutboundDuplex();
    await wsAdapter.connectLoopbackWebSocket(async (reqOpts) =>
      makeWsUpgradeResponse(
        reqOpts as { headers?: Record<string, unknown> },
        conn3.sock,
        makeServerFrame({ authenticated: true, accountId: 'account-A' })
      )
    );
    expect(wsAdapter.getStatus().authenticated).toBe(true);
    fs.chmodSync(wsTok.tokenPath, 0o644);
    await expect(wsAdapter.sendSingleChatManualReply('Systems', 'reply', wsBinding)).rejects.toThrow(
      /严格 0o0?600/
    );
    expect(wsAdapter.getStatus().authenticated).toBe(false);
    expect(wsAdapter.getStatus().wsConnected).toBe(false);
    expect(conn3.sock.destroyed).toBe(true);
    conn3.sock.emit(
      'data',
      makeServerFrame({
        messages: [{ id: 'after_tok_fail', chatName: 'Systems', senderName: 'Eve', text: 'blocked' }],
      })
    );
    expect(wsMsgs.length).toBe(1);
    fs.chmodSync(wsTok.tokenPath, 0o600);

    // 5b. Failed outbound WebSocket writes (callback error AND pre-destroyed socket before close event) MUST reject & revoke auth!
    const connFailWrite = makeOutboundDuplex({ failWriteErr: new Error('EPIPE simulated write failure') });
    await wsAdapter.connectLoopbackWebSocket(async (reqOpts) =>
      makeWsUpgradeResponse(
        reqOpts as { headers?: Record<string, unknown> },
        connFailWrite.sock,
        makeServerFrame({ authenticated: true, accountId: 'account-A' })
      )
    );
    await expect(wsAdapter.sendSingleChatManualReply('Systems', 'reply', wsBinding)).rejects.toThrow(/EPIPE/);
    expect(wsAdapter.getStatus().authenticated).toBe(false);
    expect(connFailWrite.sock.destroyed).toBe(true);

    const connDestroyedNoClose = new Duplex({
      emitClose: false,
      read() {},
      write(_c, _e, cb) {
        cb();
      },
    });
    await wsAdapter.connectLoopbackWebSocket(async (reqOpts) =>
      makeWsUpgradeResponse(
        reqOpts as { headers?: Record<string, unknown> },
        connDestroyedNoClose,
        makeServerFrame({ authenticated: true, accountId: 'account-A' })
      )
    );
    connDestroyedNoClose.destroy();
    await expect(wsAdapter.sendSingleChatManualReply('Systems', 'reply', wsBinding)).rejects.toThrow(
      /已关闭或不可写/
    );
    expect(wsAdapter.getStatus().authenticated).toBe(false);
    expect(wsAdapter.getStatus().wsConnected).toBe(false);

    // 6. Malformed non-JSON WS response & bad `authenticated` type MUST fail closed WITHOUT leaking private text into `lastError`!
    for (const badPayload of [
      makeServerFrame('FIXTURE_PRIVATE_WS_BODY'),
      Buffer.concat([
        makeServerFrame({ authenticated: true }),
        makeServerFrame({
          authenticated: 'false',
          messages: [{ id: 'bad_type', chatName: 'C', senderName: 'S', text: 'drop' }],
        }),
      ]),
    ]) {
      const tmpSock = new PassThrough();
      const tmpAdapter = new WhatsAppSidecarAdapter(wsDir);
      tmpAdapter.configure({ enabled: true, url: 'ws://127.0.0.1:29341/events' });
      let count = 0;
      tmpAdapter.on('message', () => count++);
      await tmpAdapter.connectLoopbackWebSocket(async (o) =>
        makeWsUpgradeResponse(o as { headers?: Record<string, unknown> }, tmpSock, badPayload)
      );
      expect(count).toBe(0);
      expect(tmpAdapter.getStatus().authenticated).toBe(false);
      expect(tmpAdapter.getStatus().wsConnected).toBe(false);
      expect(tmpAdapter.getStatus().lastError ?? '').not.toContain('FIXTURE_PRIVATE');
    }

    // 7. Delayed WebSocket upgrade during `BridgeManager.stop()`, explicit disable, and parallel overlapping upgrades
    const wsRaceSettings = {
      theme: 'dark' as const,
      dshProvider: 'deepseek-account' as const,
      dshModel: 'deepseek-flash' as const,
      imCloudAiConsent: false,
      whatsappSidecarEnabled: true,
      whatsappSidecarUrl: 'ws://127.0.0.1:29341/events',
      telegramPublicChannels: [] as string[],
    };
    let releaseWsUpgrade!: () => void;
    const wsUpgradeGate = new Promise<void>((res) => {
      releaseWsUpgrade = res;
    });
    const lateStopSocket = new PassThrough();
    const wsTimeline: string[] = [];
    const wsStopMgr = new BridgeManager({
      dataDir: wsDir,
      env: {},
      ledger: {
        getWorkbenchSettings: async () => wsRaceSettings,
        ingestMessage: async (m) => {
          wsTimeline.push(`ledger:${m.body}`);
          return { inserted: true, record: m as never };
        },
      },
    });
    const origConnect = wsStopMgr.whatsappSidecar.connectLoopbackWebSocket.bind(
      wsStopMgr.whatsappSidecar
    );
    wsStopMgr.whatsappSidecar.connectLoopbackWebSocket = () =>
      origConnect(async (o) => {
        await wsUpgradeGate;
        wsTimeline.push('wsUpgrade:settled');
        return makeWsUpgradeResponse(
          o as { headers?: Record<string, unknown> },
          lateStopSocket,
          makeServerFrame({ authenticated: true })
        );
      });
    wsStopMgr.whatsappSidecar.on('message', () => wsTimeline.push('adapter:message'));
    await wsStopMgr.start();
    const wsStopPromise = wsStopMgr.stop().then(() => {
      wsTimeline.push('stop:returned');
    });
    setTimeout(() => releaseWsUpgrade(), 15);
    await wsStopPromise;
    expect(wsTimeline).toEqual(['wsUpgrade:settled', 'stop:returned']);
    expect(lateStopSocket.destroyed).toBe(true);
    expect(wsStopMgr.whatsappSidecar.getStatus()).toMatchObject({
      enabled: false,
      authenticated: false,
      wsConnected: false,
    });
    lateStopSocket.emit(
      'data',
      makeServerFrame({
        messages: [{ id: 'ghost_1', chatName: 'C', senderName: 'S', text: 'ghost' }],
      })
    );
    expect(wsTimeline).toEqual(['wsUpgrade:settled', 'stop:returned']);

    // Explicit disable (`applySettings({ whatsappSidecarEnabled: false })`) before upgrade completes MUST ALSO destroy late socket & drop messages!
    let releaseDisableUpgrade!: () => void;
    const disableUpgradeGate = new Promise<void>((res) => {
      releaseDisableUpgrade = res;
    });
    const lateDisableSocket = new PassThrough();
    let disableSaves = 0;
    const disableMgr = new BridgeManager({
      dataDir: wsDir,
      env: {},
      ledger: {
        getWorkbenchSettings: async () => wsRaceSettings,
        ingestMessage: async (m) => {
          disableSaves++;
          return { inserted: true, record: m as never };
        },
      },
    });
    const origDisableConnect = disableMgr.whatsappSidecar.connectLoopbackWebSocket.bind(
      disableMgr.whatsappSidecar
    );
    disableMgr.whatsappSidecar.connectLoopbackWebSocket = () =>
      origDisableConnect(async (o) => {
        await disableUpgradeGate;
        return makeWsUpgradeResponse(
          o as { headers?: Record<string, unknown> },
          lateDisableSocket,
          makeServerFrame({ authenticated: true })
        );
      });
    await disableMgr.start();
    await disableMgr.applySettings({ ...wsRaceSettings, whatsappSidecarEnabled: false });
    releaseDisableUpgrade();
    await disableMgr.flush();
    lateDisableSocket.emit(
      'data',
      makeServerFrame({
        messages: [{ id: 'disabled_late', chatName: 'C', senderName: 'S', text: 'must not save' }],
      })
    );
    await disableMgr.flush();
    expect(lateDisableSocket.destroyed).toBe(true);
    expect(disableSaves).toBe(0);
    expect(disableMgr.whatsappSidecar.getStatus()).toMatchObject({
      enabled: false,
      authenticated: false,
      wsConnected: false,
    });
    await disableMgr.stop();

    // Overlapping upgrades + clean close resetting manager health to `auth_required`
    const overlapSockets = [new PassThrough(), new PassThrough()];
    let overlapIdx = 0;
    let releaseOverlap!: () => void;
    const overlapGate = new Promise<void>((res) => {
      releaseOverlap = res;
    });
    const overlapIngests: string[] = [];
    const overlapMgr = new BridgeManager({
      dataDir: wsDir,
      env: {},
      ledger: {
        getWorkbenchSettings: async () => wsRaceSettings,
        ingestMessage: async (m) => {
          overlapIngests.push(m.body);
          return { inserted: true, record: m as never };
        },
      },
    });
    const origOverlapConnect = overlapMgr.whatsappSidecar.connectLoopbackWebSocket.bind(
      overlapMgr.whatsappSidecar
    );
    overlapMgr.whatsappSidecar.connectLoopbackWebSocket = () =>
      origOverlapConnect(async (o) => {
        const idx = overlapIdx++;
        await overlapGate;
        return makeWsUpgradeResponse(
          o as { headers?: Record<string, unknown> },
          overlapSockets[idx]!,
          idx === 0
            ? makeServerFrame({ authenticated: false })
            : makeServerFrame({ authenticated: true })
        );
      });
    await overlapMgr.start();
    const secondPoll = overlapMgr.pollWhatsAppSidecarOnce();
    releaseOverlap();
    await secondPoll;
    await overlapMgr.flush();
    expect(overlapSockets[0]!.destroyed).toBe(true);
    expect(overlapSockets[1]!.destroyed).toBe(false);
    expect(overlapMgr.getHealthSnapshot().whatsapp.state).toBe('active');
    overlapSockets[0]!.emit(
      'data',
      makeServerFrame({
        messages: [{ id: 'stale_sock_msg', chatName: 'C', senderName: 'S', text: 'must drop' }],
      })
    );
    await overlapMgr.flush();
    expect(overlapIngests).toEqual([]);
    // Clean close frame (`0x88`) on active socket 1 MUST clear authentication and set health to `auth_required`!
    overlapSockets[1]!.emit('data', makeServerFrame('', 0x88));
    expect(overlapMgr.whatsappSidecar.getStatus().authenticated).toBe(false);
    expect(overlapMgr.getHealthSnapshot().whatsapp.state).toBe('auth_required');
    await overlapMgr.stop();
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
      // M6/M7: Invalid/non-canonical/credentialed/traversal WhatsApp sidecar URLs MUST be rejected BEFORE persistence!
      for (const badSettingsUrl of [
        'http://192.168.1.99:8787',
        'http://user:FIXTURE_SECRET@127.0.0.1:8787/bridge?key=FIXTURE_SECRET#FIXTURE_SECRET',
        'ws://2130706433:29341/events',
        'http://127.0.0.1:8787/bridge/%2e%2e/admin',
        'ws://127.0.0.1:29341/a%2Fb',
        'ws://127.0.0.1:29341/a%5Cb',
        'http://user:p@FIXTURE_SECRET@127.0.0.1:invalid/bridge',
        '//user:FIXTURE_SECRET@127.0.0.1:8787/bridge',
        '',
      ]) {
        await expect(
          client.call('saveWorkbenchSettings', {
            settings: {
              whatsappSidecarEnabled: true,
              whatsappSidecarUrl: badSettingsUrl,
            },
          })
        ).rejects.toThrow();
      }

      // Verify SQLite `app_settings` never persisted any credential marker or normalized traversal URL
      const inspectDb = new MeridianDatabase(dataDir, 'stage3.sqlite');
      try {
        const rawRow = inspectDb.db
          .prepare("SELECT value_json FROM app_settings WHERE key = 'workbench'")
          .get() as { value_json: string } | undefined;
        expect(rawRow?.value_json ?? '').not.toContain('FIXTURE_SECRET');
        expect(rawRow?.value_json ?? '').not.toContain('/admin');
      } finally {
        inspectDb.close();
      }

      const savedSettings = await client.call<ReturnType<MeridianDatabase['getWorkbenchSettings']>>(
        'saveWorkbenchSettings',
        {
          settings: {
            imCloudAiConsent: false,
            telegramPublicChannels: ['@arch_security'],
            whatsappSidecarEnabled: false,
          },
        }
      );

      await manager.start();
      // Runtime `applySettings` with an untrusted URL still surfaces `Sidecar 安全拦截` in health without enabling sidecar
      await manager.applySettings({
        ...savedSettings,
        whatsappSidecarEnabled: true,
        whatsappSidecarUrl: 'http://192.168.1.99:8787',
      });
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
      expect(sent.dispatched).toBe(true);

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

  it('Round-4 Closure Suite: HTTP/startup generation races, RFC 6455 Close codes/UTF-8, quoted fake-tail delays, title subtree isolation, control-char paths, and bounded Bot diagnostics', async () => {
    const { decodeServerWsFrames } = await import('../src/bridges/whatsapp-sidecar.js');
    const { sendTelegramBotReply } = await import('../src/bridges/telegram-adapter.js');

    // 1. H2: Non-default HTTPS browser port (:8443) and empty/whitespace native `x-kde-origin-name` MUST be rejected!
    expect(
      classifyNotificationPlatform({
        appName: 'Chromium',
        appIcon: '',
        hints: { 'x-kde-origin-name': 'https://web.whatsapp.com:8443' },
        summary: 'Port Spoof',
        body: 'Test',
      })
    ).toBeNull();
    for (const emptyHint of ['', '   ']) {
      expect(
        classifyNotificationPlatform({
          appName: 'WeChat',
          appIcon: 'wechat',
          hints: { 'x-kde-origin-name': emptyHint },
          summary: 'Alice',
          body: 'Hello',
        })
      ).toBeNull();
    }

    // 2. M2: Quoted fake-tail text notifications paused 50ms and 130ms MUST NOT prematurely emit or truncate!
    const head = [
      'method call time=1797199595.432297 sender=:1.727 -> destination=:1.8 serial=9 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify',
      '   string "WeChat"',
      '   uint32 0',
      '   string ""',
      '   string "Test"',
      '   string "',
    ].join('\n');
    const fakeTail = '   array [\n   ]\n   array [\n   ]\n   int32 -1\n';
    for (const [firstLine, pauseMs] of [
      ['first line ends in a quotation mark"', 50],
      ['quoted "segment" before fake tail"', 130],
    ] as const) {
      const proc = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: () => true,
      });
      const bridge = new PassiveDbusNotifyBridge({
        env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/fixture' },
        wireMode: 'text',
        spawnImpl: (() => proc) as unknown as SpawnDbusFn,
      });
      const seen: string[] = [];
      bridge.on('notification', (m) => seen.push(m.body));
      bridge.start();
      proc.stdout.write(Buffer.from(`${head}${firstLine}\n${fakeTail}`, 'utf8'));
      await new Promise((r) => setTimeout(r, pauseMs));
      expect(seen.length).toBe(0); // Zero premature emission!
      proc.stdout.write(Buffer.from(`last line"\n${fakeTail}`, 'utf8'));
      bridge.stop();
      expect(seen).toEqual([`${firstLine}\n${fakeTail}last line`]);
    }

    // 3. M5: Channel-title subtree isolation & widget-as-title rejection
    const msg = (key: string, html: string) =>
      `<div class="tgme_widget_message" data-post="${key}">${html}</div>`;
    const txt = (s: string) => `<div class="tgme_widget_message_text">${s}</div>`;
    const hdr = (s: string) => `<div class="tgme_header_title">${s}</div>`;
    const foreign = msg(
      'otherfeed/5',
      `${hdr('foreign title')}${txt('foreign text')}<div class="tgme_widget_message_owner_name">foreign author</div>`
    );
    const own = msg('myfeed/99', txt('own'));
    expect(
      parseTelegramPublicChannelHtml(`${hdr(`Channel Title${foreign}`)}${own}`, 'myfeed').map(
        (m) => [m.body, m.threadName, m.senderName]
      )
    ).toEqual([['own', 'Channel Title', 'Channel Title']]);
    expect(
      parseTelegramPublicChannelHtml(
        `${hdr(`Channel Title${hdr('foreign title')}`)}${own}`,
        'myfeed'
      ).map((m) => [m.body, m.threadName, m.senderName])
    ).toEqual([['own', 'Channel Title', 'Channel Title']]);
    expect(
      parseTelegramPublicChannelHtml(
        `<div class="tgme_header_title tgme_widget_message" data-post="otherfeed/42">foreign title</div>${own}`,
        'myfeed'
      ).map((m) => [m.body, m.threadName, m.senderName])
    ).toEqual([['own', '@myfeed', '@myfeed']]);

    // 4. M6: Control characters, raw non-ASCII paths, encoded control chars, and double-encoded traversal rejected BEFORE SQLite persistence!
    const r4Dir = createSandboxSafeTempDir('meridian-r4-');
    const pathDb = new MeridianDatabase(r4Dir, 'paths.sqlite');
    try {
      const beforeJson = pathDb.db
        .prepare("SELECT value_json FROM app_settings WHERE key = 'workbench'")
        .get() as { value_json: string } | undefined;
      for (const badPathUrl of [
        'http://127.0.0.1:29341/test/\u0001',
        'http://127.0.0.1:29341/test/\u007f',
        'http://127.0.0.1:29341/test/中文',
        'http://127.0.0.1:29341/test/%0d',
        'http://127.0.0.1:29341/test/%00',
        'http://127.0.0.1:29341/test/%252e%252e/admin',
        'ws://127.0.0.1:29341/test/%252f/admin',
      ]) {
        expect(() => validateWhatsAppSidecarUrl(badPathUrl)).toThrow(WhatsAppSidecarSecurityError);
        expect(() =>
          pathDb.saveWorkbenchSettings({
            whatsappSidecarEnabled: true,
            whatsappSidecarUrl: badPathUrl,
          })
        ).toThrow(WhatsAppSidecarSecurityError);
      }
      const afterJson = pathDb.db
        .prepare("SELECT value_json FROM app_settings WHERE key = 'workbench'")
        .get() as { value_json: string } | undefined;
      expect(afterJson).toEqual(beforeJson);
    } finally {
      pathDb.close();
    }

    // 5. WebSocket RFC 6455 §§5.5.1, 7.4, 8.1 Close payload status code & strict UTF-8 validation
    const makeCloseFrame = (payloadBytes: Buffer) =>
      Buffer.concat([Buffer.from([0x88, payloadBytes.length]), payloadBytes]);
    const codeBuf = (code: number, extra: Buffer = Buffer.alloc(0)) => {
      const b = Buffer.alloc(2);
      b.writeUInt16BE(code, 0);
      return Buffer.concat([b, extra]);
    };
    expect(decodeServerWsFrames(makeCloseFrame(Buffer.alloc(0))).frames.length).toBe(1);
    expect(
      decodeServerWsFrames(makeCloseFrame(codeBuf(1000, Buffer.from('normal bye', 'utf8')))).frames
        .length
    ).toBe(1);
    for (const invalidClose of [
      codeBuf(1005),
      codeBuf(1006),
      codeBuf(1004),
      codeBuf(1015),
      codeBuf(1),
      codeBuf(999),
      codeBuf(2999),
      codeBuf(5000),
      codeBuf(1000, Buffer.from([0xff, 0xfe])),
    ]) {
      expect(() => decodeServerWsFrames(makeCloseFrame(invalidClose))).toThrow(
        WhatsAppSidecarSecurityError
      );
    }

    // 6. Telegram Bot API: JSON-escaped, form-encoded, and overlapping-chatId diagnostics + strict `ok === true` & safe integers + POST override protection
    const creds = {
      mode: 'bot' as const,
      botToken: `12345:${'X'.repeat(32)}`,
      allowedChatId: '888880',
    };
    const mockVault = { loadCredentials: () => creds } as unknown as TelegramCredentialVault;
    for (const secretReply of [
      'PRIVATE "FIXTURE" 研究\nEND',
      'PRIVATE 888880 END',
      'PRIVATE+FIXTURE+FORM',
    ]) {
      const errMsg = await sendTelegramBotReply(mockVault, secretReply, {
        lookupImpl: (async () => [
          { address: '149.154.167.220', family: 4 },
        ]) as unknown as SafeFetchOptions['lookupImpl'],
        requestImpl: ((opt: { path?: string }, _cb: unknown) => {
          let written = '';
          const req = Object.assign(new EventEmitter(), {
            write(b: Buffer | string) {
              written += b.toString();
              return true;
            },
            destroy() {},
            end() {
              const form = new URLSearchParams({ text: secretReply }).toString();
              queueMicrotask(() =>
                req.emit('error', new Error(`${opt.path} body=${written} form=${form}`))
              );
            },
          });
          return req;
        }) as never,
      }).catch((e: Error) => e.message);
      expect(errMsg).not.toContain(creds.botToken);
      expect(errMsg).not.toContain(creds.allowedChatId);
      expect(errMsg).not.toContain('PRIVATE');
      expect(errMsg).not.toContain('FIXTURE');
      expect(errMsg).not.toContain('研究');
    }

    for (const [badId, badOk] of [
      [7, 'false'],
      [8, 1],
      [9007199254740992, true],
    ] as const) {
      await expect(
        sendTelegramBotReply(mockVault, 'valid text', {
          lookupImpl: (async () => [
            { address: '149.154.167.220', family: 4 },
          ]) as unknown as SafeFetchOptions['lookupImpl'],
          requestImpl: ((_o: unknown, cb: (res: unknown) => void) =>
            Object.assign(new EventEmitter(), {
              write: () => true,
              destroy() {},
              end() {
                queueMicrotask(() =>
                  cb(
                    Object.assign(
                      Readable.from([
                        Buffer.from(JSON.stringify({ ok: badOk, result: { message_id: badId } })),
                      ]),
                      { statusCode: 200, headers: {} }
                    )
                  )
                );
              },
            })) as never,
        })
      ).rejects.toThrow();
    }

    let capturedOptMethod = '';
    let capturedOptHeaders: Record<string, unknown> = {};
    await sendTelegramBotReply(mockVault, 'override check', {
      method: 'GET',
      headers: { 'X-Request-Id': 'req-42', 'Content-Type': 'text/plain' },
      lookupImpl: (async () => [
        { address: '149.154.167.220', family: 4 },
      ]) as unknown as SafeFetchOptions['lookupImpl'],
      requestImpl: ((o: { method?: string; headers?: Record<string, unknown> }, cb: (res: unknown) => void) =>
        Object.assign(new EventEmitter(), {
          write: () => true,
          destroy() {},
          end() {
            capturedOptMethod = String(o.method ?? '');
            capturedOptHeaders = o.headers ?? {};
            queueMicrotask(() =>
              cb(
                Object.assign(
                  Readable.from([
                    Buffer.from(JSON.stringify({ ok: true, result: { message_id: 99 } })),
                  ]),
                  { statusCode: 200, headers: {} }
                )
              )
            );
          },
        })) as never,
    });
    expect(capturedOptMethod).toBe('POST');
    expect(capturedOptHeaders['X-Request-Id']).toBe('req-42');
    expect(capturedOptHeaders['Content-Type']).toBe('application/json; charset=utf-8');

    // 7. H3: Delayed HTTP poll, delayed HTTP reply, HTTP->WS switch, and stale startup settings races against real SQLite ledger
    ensureWhatsAppSidecarBearerToken(r4Dir);
    for (const raceAction of [
      'disable',
      'stop',
      'change-to-ws',
      'late-reply',
      'stale-start',
    ] as const) {
      const raceDb = new MeridianDatabase(r4Dir, `race-${raceAction}.sqlite`);
      const isWsRace = raceAction === 'stale-start';
      const saved = raceDb.saveWorkbenchSettings({
        telegramPublicChannels: [],
        whatsappSidecarEnabled: true,
        whatsappSidecarUrl: isWsRace
          ? 'ws://127.0.0.1:29341/events'
          : 'http://127.0.0.1:29341/test',
      });
      let releaseHttp!: () => void;
      const httpGate = new Promise<void>((res) => {
        releaseHttp = res;
      });
      let releaseStartSettings!: (s: typeof saved) => void;
      const startSettingsGate = new Promise<typeof saved>((res) => {
        releaseStartSettings = res;
      });

      const mgr = new BridgeManager({
        dataDir: r4Dir,
        env: {},
        sidecarRequestImpl: isWsRace
          ? undefined
          : async (opts) => {
              if (raceAction === 'late-reply' && opts.method === 'GET') {
                return {
                  status: 200,
                  bodyText: JSON.stringify({ authenticated: true, accountId: 'account-A', messages: [] }),
                };
              }
              await httpGate;
              return {
                status: 200,
                bodyText: JSON.stringify(
                  opts.method === 'POST'
                    ? { ok: true, authenticated: true }
                    : {
                        authenticated: true,
                        messages: [
                          {
                            id: 'late_http_1',
                            chatName: 'Lab',
                            senderName: 'Bob',
                            text: 'stale poll MUST NOT save',
                          },
                        ],
                      }
                ),
              };
            },
        ledger: {
          ingestMessage: async (m) => raceDb.upsertMessage(m),
          getWorkbenchSettings: async () =>
            raceAction === 'stale-start' ? startSettingsGate : saved,
        },
      });

      try {
        const startTask = mgr.start();
        if (raceAction !== 'stale-start') await startTask;
        if (raceAction === 'late-reply') await mgr.flush();

        const pendingReply =
          raceAction === 'late-reply'
            ? mgr.whatsappSidecar.sendSingleChatManualReply('Lab', 'late', replyBinding(saved.whatsappSidecarUrl))
            : null;

        if (pendingReply) await new Promise((resolve) => setImmediate(resolve));
        let stopTask: Promise<void> | null = null;
        if (raceAction === 'stop') {
          stopTask = mgr.stop();
        } else if (raceAction === 'change-to-ws') {
          const origConnectWs = mgr.whatsappSidecar.connectLoopbackWebSocket.bind(
            mgr.whatsappSidecar
          );
          mgr.whatsappSidecar.connectLoopbackWebSocket = () =>
            origConnectWs(async (o) => {
              const key = String(
                (o.headers as Record<string, unknown>)?.['Sec-WebSocket-Key'] ?? ''
              );
              const accept = (await import('node:crypto'))
                .createHash('sha1')
                .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
                .digest('base64');
              return {
                statusCode: 101,
                headers: { 'sec-websocket-accept': accept },
                socket: new PassThrough(),
                head: Buffer.alloc(0),
              };
            });
          await mgr.applySettings(
            raceDb.saveWorkbenchSettings({ whatsappSidecarUrl: 'ws://127.0.0.1:29341/events' })
          );
        } else {
          await mgr.applySettings(
            raceDb.saveWorkbenchSettings({ whatsappSidecarEnabled: false })
          );
        }

        releaseStartSettings(saved);
        releaseHttp();
        await startTask;
        if (stopTask) await stopTask;
        await mgr.flush();
        if (pendingReply) {
          await expect(pendingReply).rejects.toThrow();
        }

        expect(raceDb.listMessages('whatsapp').length).toBe(0);
        if (raceAction === 'change-to-ws') {
          expect(mgr.whatsappSidecar.getStatus().enabled).toBe(true);
          expect(mgr.whatsappSidecar.getStatus().authenticated).toBe(false);
          expect(mgr.getHealthSnapshot().whatsapp.state).toBe('auth_required');
        } else {
          expect(mgr.whatsappSidecar.getStatus()).toMatchObject({
            enabled: false,
            authenticated: false,
            wsConnected: false,
          });
        }
      } finally {
        await mgr.stop();
        raceDb.close();
      }
    }
  });

  it('Round-5 Closure Suite: WS pending-write teardown, HTTP reply ok===true confirmation, Electron M1 positive-PID guard, binary non-primitive origin hints, M2 manager stop flush, mixed headers, depth 1..5 paths, error-code redaction, and pendingHttpReqs destruction', async () => {
    const cryptoMod = await import('node:crypto');
    const httpMod = (await import('node:http')).default;
    const { spawnSync } = await import('node:child_process');
    const { LOOPBACK_DIRECT_HTTP_AGENT } = await import('../src/bridges/whatsapp-sidecar.js');
    const { pollTelegramBotUpdates, sendTelegramBotReply } = await import(
      '../src/bridges/telegram-adapter.js'
    );

    const r5Dir = createSandboxSafeTempDir('meridian-r5-');
    ensureWhatsAppSidecarBearerToken(r5Dir);

    const makeFrame = (obj: Buffer | string | object, opcode = 0x81) => {
      const b = Buffer.isBuffer(obj)
        ? obj
        : Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8');
      return Buffer.concat([Buffer.from([opcode, b.length]), b]);
    };
    const makeUpgrade =
      (socket: Duplex, head: Buffer = Buffer.alloc(0)) =>
      async (opts: import('node:http').RequestOptions) => ({
        statusCode: 101,
        headers: {
          'sec-websocket-accept': cryptoMod
            .createHash('sha1')
            .update(
              `${String((opts.headers as Record<string, unknown> | undefined)?.['Sec-WebSocket-Key'] ?? '')}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`
            )
            .digest('base64'),
        },
        socket,
        head,
      });

    // 1. H4: Every lifecycle teardown during a withheld WebSocket write callback MUST reject promptly (<80ms), never hang pending!
    for (const teardownEvent of [
      'revoke',
      'server-close',
      'disable',
      'reconfigure',
      'replace-conn',
      'disconnect',
    ] as const) {
      const wa = new WhatsAppSidecarAdapter(r5Dir);
      wa.configure({ enabled: true, url: 'ws://127.0.0.1:29341/fixture' });
      const heldSock = new Duplex({
        emitClose: false,
        read() {},
        write(_chunk, _enc, _cb) {
          // Intentionally withhold write callback to test teardown rejection!
        },
      });
      await wa.connectLoopbackWebSocket(makeUpgrade(heldSock, makeFrame({ authenticated: true, accountId: 'account-A' })));
      const pendingReply = wa.sendSingleChatManualReply('Room', 'Pending fixture', replyBinding('ws://127.0.0.1:29341/fixture'));
      await new Promise((r) => setImmediate(r));

      if (teardownEvent === 'revoke') {
        heldSock.emit('data', makeFrame({ authenticated: false }));
      } else if (teardownEvent === 'server-close') {
        heldSock.emit('data', makeFrame(Buffer.alloc(0), 0x88));
      } else if (teardownEvent === 'disable') {
        wa.configure({ enabled: false, url: '' });
      } else if (teardownEvent === 'reconfigure') {
        wa.configure({ enabled: true, url: 'http://127.0.0.1:29341/fixture' });
      } else if (teardownEvent === 'replace-conn') {
        const replacement = new Duplex({ read() {}, write(_c, _e, cb) { cb(); } });
        await wa.connectLoopbackWebSocket(makeUpgrade(replacement, makeFrame({ authenticated: true })));
      } else {
        wa.disconnectWebSocket();
      }

      const settledState = await Promise.race([
        pendingReply.then(
          () => 'resolved',
          () => 'rejected'
        ),
        new Promise<string>((r) => setTimeout(() => r('pending'), 80)),
      ]);
      expect(settledState).toBe('rejected');
      wa.configure({ enabled: false, url: '' });
    }

    // 2. H4: HTTP `/reply` requires explicit `ok: true` (authentication alone `{"authenticated":true}` MUST NOT confirm delivery!)
    for (const [respObj, shouldConfirm, expectedAuthAfter] of [
      [{ ok: true, authenticated: true }, true, true],
      [{ ok: true }, true, false],
      [{ authenticated: true }, false, false],
      [{ authenticated: false, ok: true }, false, false],
      [{ authenticated: true, ok: false }, false, false],
      [{}, false, false],
    ] as const) {
      const httpWa = new WhatsAppSidecarAdapter(r5Dir, async (opts) => ({
        status: 200,
        bodyText: JSON.stringify(opts.method === 'GET' ? { authenticated: true, accountId: 'account-A' } : respObj),
      }));
      httpWa.configure({ enabled: true, url: 'http://127.0.0.1:29341/fixture' });
      if (shouldConfirm) {
        const ack = await httpWa.sendSingleChatManualReply('Room', 'Hello', httpBinding);
        expect(ack).toEqual({
          ok: true,
          delivery: 'http_remote_confirmed',
          remoteConfirmed: true,
        });
        expect(httpWa.getStatus().authenticated).toBe(expectedAuthAfter);
      } else {
        await expect(httpWa.sendSingleChatManualReply('Room', 'Hello', httpBinding)).rejects.toThrow();
        expect(httpWa.getStatus().authenticated).toBe(false);
      }
    }

    // 3. H3: Production `pendingHttpReqs` destruction on disable/switch/disconnect + stale startup followed by `stop()` + Telegram settings invalidation
    const origCreateConn = LOOPBACK_DIRECT_HTTP_AGENT.createConnection;
    LOOPBACK_DIRECT_HTTP_AGENT.createConnection = (() => {
      const s = new Duplex({
        read() {},
        write(_c, _e, cb) {
          cb();
        },
      }) as unknown as ReturnType<typeof origCreateConn>;
      const ext = s as unknown as Record<string, unknown>;
      ext.setTimeout = () => s;
      ext.setNoDelay = () => s;
      ext.setKeepAlive = () => s;
      return s;
    }) as typeof origCreateConn;
    try {
      for (const action of ['disable', 'switch', 'disconnect'] as const) {
        const wa = new WhatsAppSidecarAdapter(r5Dir);
        wa.configure({ enabled: true, url: 'http://127.0.0.1:29341/fixture' });
        const work = [
          wa.pollMessages().then(() => 'ok', () => 'rejected'),
          wa.sendSingleChatManualReply('Room', 'Msg', httpBinding).then(() => 'ok', () => 'rejected'),
        ];
        const internalReqs = [
          ...((wa as unknown as { pendingHttpReqs: Set<InstanceType<typeof httpMod.ClientRequest>> })
            .pendingHttpReqs),
        ];
        expect(internalReqs.length).toBe(2);
        expect(internalReqs.every((r) => r instanceof httpMod.ClientRequest && !r.destroyed)).toBe(
          true
        );
        if (action === 'disconnect') wa.disconnectWebSocket();
        else if (action === 'disable') wa.configure({ enabled: false, url: '' });
        else wa.configure({ enabled: true, url: 'ws://127.0.0.1:29341/fixture' });
        expect(
          (wa as unknown as { pendingHttpReqs: Set<unknown> }).pendingHttpReqs.size
        ).toBe(0);
        expect(internalReqs.every((r) => r.destroyed)).toBe(true);
        expect(await Promise.all(work)).toEqual(['rejected', 'rejected']);
      }
    } finally {
      LOOPBACK_DIRECT_HTTP_AGENT.createConnection = origCreateConn;
    }

    // Stale startup followed by `stop()` MUST make zero transport calls
    let releaseStaleStop!: (v: ReturnType<MeridianDatabase['getWorkbenchSettings']>) => void;
    const staleStopGate = new Promise<ReturnType<MeridianDatabase['getWorkbenchSettings']>>((r) => {
      releaseStaleStop = r;
    });
    let staleTransportCalls = 0;
    const staleStopMgr = new BridgeManager({
      dataDir: r5Dir,
      env: {},
      sidecarRequestImpl: async () => {
        staleTransportCalls++;
        throw new Error('unexpected transport');
      },
      ledger: {
        getWorkbenchSettings: () => staleStopGate,
        ingestMessage: async (m) => ({ inserted: true, record: m as never }),
      },
    });
    staleStopMgr.whatsappSidecar.connectLoopbackWebSocket = async () => {
      staleTransportCalls++;
    };
    const startP = staleStopMgr.start();
    const stopP = staleStopMgr.stop();
    releaseStaleStop({
      theme: 'dark',
      dshProvider: 'deepseek-account',
      dshModel: 'deepseek-flash',
      imCloudAiConsent: false,
      whatsappSidecarEnabled: true,
      whatsappSidecarUrl: 'ws://127.0.0.1:29341/fixture',
      telegramPublicChannels: [],
    });
    await Promise.all([startP, stopP]);
    expect(staleTransportCalls).toBe(0);
    expect(staleStopMgr.whatsappSidecar.isEnabled()).toBe(false);

    // Telegram automatic startup poll invalidated by `applySettings({ telegramPublicChannels: [] })` MUST NOT write stale messages!
    const tgRaceDb = new MeridianDatabase(r5Dir, 'tg-race.sqlite');
    try {
      tgRaceDb.saveWorkbenchSettings({
        telegramPublicChannels: ['myfeed'],
        whatsappSidecarEnabled: false,
      });
      let releaseTgFetch!: () => void;
      const tgFetchGate = new Promise<void>((r) => {
        releaseTgFetch = r;
      });
      let signalTgStarted!: () => void;
      const tgStartedGate = new Promise<void>((r) => {
        signalTgStarted = r;
      });
      const tgMgr = new BridgeManager({
        dataDir: r5Dir,
        env: {},
        ledger: {
          getWorkbenchSettings: async () => tgRaceDb.getWorkbenchSettings(),
          ingestMessage: async (m) => tgRaceDb.upsertMessage(m),
        },
        fetchOptions: {
          lookupImpl: (async () => [
            { address: '149.154.167.220', family: 4 },
          ]) as unknown as SafeFetchOptions['lookupImpl'],
          requestImpl: ((_o: unknown, cb: (res: unknown) => void) =>
            Object.assign(new EventEmitter(), {
              destroy() {},
              end() {
                signalTgStarted();
                void tgFetchGate.then(() =>
                  cb(
                    Object.assign(
                      Readable.from([
                        Buffer.from(
                          '<div class="tgme_widget_message" data-post="myfeed/3"><span class="tgme_widget_message_text">stale sample</span></div>'
                        ),
                      ]),
                      { statusCode: 200, headers: {} }
                    )
                  )
                );
              },
            })) as never,
        },
      });
      await tgMgr.start();
      await tgStartedGate;
      await tgMgr.applySettings(tgRaceDb.saveWorkbenchSettings({ telegramPublicChannels: [] }));
      releaseTgFetch();
      await tgMgr.flush();
      expect(tgRaceDb.listMessages('telegram').length).toBe(0);
      await tgMgr.stop();
    } finally {
      tgRaceDb.close();
    }

    // 4. M1: Isolated Electron 40 subprocess survival on immediate start()+stop() with nonexistent dbus-monitor binary
    //    Uses a 0600 temp file under `r5Dir` instead of anonymous pipes so restricted `bwrap` sandboxes (where `pipe2` is EPERM) succeed!
    if (fs.existsSync('/usr/lib/electron40/electron')) {
      const cleanEnv: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
      delete cleanEnv.NODE_OPTIONS;
      const capturePath = path.join(r5Dir, 'electron-m1-stdout.txt');
      const captureFd = fs.openSync(capturePath, 'wx', 0o600);
      let electronRes: ReturnType<typeof spawnSync>;
      try {
        electronRes = spawnSync(
          '/usr/lib/electron40/electron',
          [
            '--input-type=module',
            '-e',
            `import { PassiveDbusNotifyBridge } from './dist-electron/bridges/dbus-monitor.js';
             for (const wireMode of ['binary', 'text']) {
               const b = new PassiveDbusNotifyBridge({
                 wireMode,
                 dbusMonitorBin: '/missing/nonexistent-meridian-fixture',
                 env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/missing/bus' },
               });
               b.start();
               b.stop();
             }
             await new Promise((r) => setTimeout(r, 40));
             console.log('ELECTRON_M1_SURVIVED');`,
          ],
          {
            cwd: url.fileURLToPath(new URL('..', import.meta.url)),
            env: cleanEnv,
            stdio: ['ignore', captureFd, 'ignore'],
            timeout: 8000,
          }
        );
      } finally {
        fs.closeSync(captureFd);
      }
      expect(electronRes.error).toBeUndefined();
      expect(electronRes.signal).toBeNull();
      expect(electronRes.status).toBe(0);
      expect(fs.readFileSync(capturePath, 'utf8')).toContain('ELECTRON_M1_SURVIVED');
    }

    // 5. H2: Binary (LE & BE) AND Text parsers accept security-sensitive hints (`x-kde-origin-name` & `desktop-entry`)
    //    ONLY when direct single-line strings, preserving `'__invalid_hint_variant__'` on byte arrays, nested variants, and multiline values!
    for (const endian of ['l', 'B'] as const) {
      // Positive control: Chromium + valid WhatsApp origin -> 'whatsapp', whereas adding binary `desktop-entry` byte-array MUST reject & expose sentinel!
      const posCtrlFrames: ParsedDbusNotification[] = [];
      new DbusBinaryWireParser((n) => posCtrlFrames.push(n)).push(
        marshalDbusNotifyWireFrame({
          endian,
          serial: 6,
          appName: 'Chromium',
          summary: 'Room',
          body: 'Hello',
          stringHints: { 'x-kde-origin-name': 'https://web.whatsapp.com' },
        })
      );
      expect(classifyNotificationPlatform(posCtrlFrames[0]!)).toBe('whatsapp');

      const binDesktopSentinelFrames: ParsedDbusNotification[] = [];
      new DbusBinaryWireParser((n) => binDesktopSentinelFrames.push(n)).push(
        marshalDbusNotifyWireFrame({
          endian,
          serial: 6,
          appName: 'Chromium',
          summary: 'Room',
          body: 'Hello',
          stringHints: { 'x-kde-origin-name': 'https://web.whatsapp.com' },
          rawByteHint: { key: 'desktop-entry', bytes: Buffer.from([1]) },
        })
      );
      expect(binDesktopSentinelFrames[0]!.hints['desktop-entry']).toBe('__invalid_hint_variant__');
      expect(classifyNotificationPlatform(binDesktopSentinelFrames[0]!)).toBeNull();

      // Nested variant (`v` wrapping `'s'` `'https://web.whatsapp.com'`) MUST NOT be accepted as a direct string!
      const binNestedOriginFrames: ParsedDbusNotification[] = [];
      new DbusBinaryWireParser((n) => binNestedOriginFrames.push(n)).push(
        marshalDbusNotifyWireFrame({
          endian,
          serial: 6,
          appName: 'Chromium',
          summary: 'Room',
          body: 'Hello',
          nestedStringVariantHint: {
            key: 'x-kde-origin-name',
            value: 'https://web.whatsapp.com',
          },
        })
      );
      expect(binNestedOriginFrames[0]!.hints['x-kde-origin-name']).toBe(
        '__invalid_hint_variant__'
      );
      expect(classifyNotificationPlatform(binNestedOriginFrames[0]!)).toBeNull();

      // Nested variant (`v` wrapping `'s'` `'chromium'`) on `desktop-entry` WITH a valid browser origin MUST ALSO expose sentinel and reject!
      const binNestedDesktopFrames: ParsedDbusNotification[] = [];
      new DbusBinaryWireParser((n) => binNestedDesktopFrames.push(n)).push(
        marshalDbusNotifyWireFrame({
          endian,
          serial: 6,
          appName: 'Chromium',
          summary: 'Room',
          body: 'Hello',
          stringHints: { 'x-kde-origin-name': 'https://web.whatsapp.com' },
          nestedStringVariantHint: {
            key: 'desktop-entry',
            value: 'chromium',
          },
        })
      );
      expect(binNestedDesktopFrames[0]!.hints['desktop-entry']).toBe(
        '__invalid_hint_variant__'
      );
      expect(classifyNotificationPlatform(binNestedDesktopFrames[0]!)).toBeNull();

      // Embedded NUL (`\u0000`) inside ANY binary D-Bus string MUST trigger protocol rejection without losing subsequent frame alignment!
      const nulFrames: ParsedDbusNotification[] = [];
      const nulErrors: Error[] = [];
      const nulParser = new DbusBinaryWireParser(
        (n) => nulFrames.push(n),
        (e) => nulErrors.push(e)
      );
      nulParser.push(
        Buffer.concat([
          marshalDbusNotifyWireFrame({
            endian,
            serial: 70,
            appName: 'WeChat\u0000',
            summary: 'Spoof',
            body: 'Embedded NUL appName',
          }),
          marshalDbusNotifyWireFrame({
            endian,
            serial: 71,
            appName: 'WeChat',
            summary: ' SpoofHint ',
            body: 'Embedded NUL hint',
            stringHints: { 'desktop-entry': 'com.tencent.WeChat\u0000' },
          }),
          marshalDbusNotifyWireFrame({
            endian,
            serial: 72,
            appName: 'Telegram Desktop',
            summary: 'Lab Group',
            body: 'Clean frame after embedded NUL rejection',
          }),
        ])
      );
      expect(nulErrors.length).toBe(2);
      expect(nulFrames.length).toBe(1);
      expect(classifyNotificationPlatform(nulFrames[0]!)).toBe('telegram');

      for (const [appName, stringHints, rawByteHint, expectedSentinelKey, expected] of [
        ['WeChat', {}, { key: 'x-kde-origin-name', bytes: Buffer.alloc(0) }, 'x-kde-origin-name', null],
        ['WeChat', { 'x-kde-origin-name': '' }, undefined, 'x-kde-origin-name', null],
        ['WeChat', { 'x-kde-origin-name': '   ' }, undefined, 'x-kde-origin-name', null],
        ['WeChat', { 'desktop-entry': 'com.tencent.WeChat\n' }, undefined, 'desktop-entry', null],
        ['WeChat', { 'desktop-entry': '\ncom.tencent.WeChat' }, undefined, 'desktop-entry', null],
        ['WeChat', { 'desktop-entry': 'com.tencent.WeChat\u2029' }, undefined, 'desktop-entry', null],
        ['WeChat', { 'desktop-entry': 'com.tencent.WeChat ' }, undefined, 'desktop-entry', null],
        ['WeChat', { 'desktop-entry': ' com.tencent.WeChat' }, undefined, 'desktop-entry', null],
        [
          'Chromium',
          { 'desktop-entry': ' ', 'x-kde-origin-name': 'https://web.whatsapp.com' },
          undefined,
          'desktop-entry',
          null,
        ],
        [
          'Chromium',
          { 'desktop-entry': 'chromium\u00a0', 'x-kde-origin-name': 'https://web.whatsapp.com' },
          undefined,
          'desktop-entry',
          null,
        ],
        ['Chromium', { 'x-kde-origin-name': 'https://web.what\nsapp.com' }, undefined, 'x-kde-origin-name', null],
        ['Chromium', { 'x-kde-origin-name': 'https://web.whatsapp.com\u2029' }, undefined, 'x-kde-origin-name', null],
        ['Chromium', { 'x-kde-origin-name': ' https://web.whatsapp.com' }, undefined, 'x-kde-origin-name', null],
        ['Chromium', { 'x-kde-origin-name': 'https://web.whatsapp.com ' }, undefined, 'x-kde-origin-name', null],
        ['Chromium', { 'x-kde-origin-name': 'https://web.whatsapp.com:8443' }, undefined, null, null],
        ['Chromium', { 'x-kde-origin-name': 'https://web.whatsapp.com:443' }, undefined, null, 'whatsapp'],
        [' WeChat', {}, undefined, null, null],
        ['WeChat ', {}, undefined, null, null],
        ['WeChat\u2028', {}, undefined, null, null],
        ['Telegram\u00a0Desktop', {}, undefined, null, null],
        ['Telegram Desktop', {}, undefined, null, 'telegram'],
        ['WeChat', {}, undefined, null, 'wechat'],
      ] as const) {
        const frames: ParsedDbusNotification[] = [];
        const parser = new DbusBinaryWireParser(
          (n) => frames.push(n),
          (e) => {
            throw e;
          }
        );
        parser.push(
          marshalDbusNotifyWireFrame({
            endian,
            serial: 7,
            appName,
            summary: 'Room',
            body: 'Hello',
            stringHints: { ...stringHints },
            ...(rawByteHint ? { rawByteHint } : {}),
          })
        );
        expect(frames.length).toBe(1);
        if (expectedSentinelKey !== null) {
          expect(frames[0]!.hints[expectedSentinelKey]).toBe('__invalid_hint_variant__');
        }
        expect(classifyNotificationPlatform(frames[0]!)).toBe(expected);
      }
    }

    for (const [textAppName, textHintEntry, expectedSentinelKey, expectedTextClass] of [
      [
        'WeChat',
        '      dict entry(\n         string "x-kde-origin-name"\n         variant             array [\n            byte 0\n         ]\n      )',
        'x-kde-origin-name',
        null,
      ],
      [
        'WeChat',
        '      dict entry(\n         string "x-kde-origin-name"\n         variant             string "https://web.whatsapp.com\nsecond-line"\n      )',
        'x-kde-origin-name',
        null,
      ],
      [
        'Chromium',
        '      dict entry(\n         string "x-kde-origin-name"\n         variant             string "https://web.whatsapp.com\\"\nevil.example"\n      )',
        'x-kde-origin-name',
        null,
      ],
      [
        'WeChat',
        '      dict entry(\n         string "desktop-entry"\n         variant             string "\ncom.tencent.WeChat"\n      )',
        'desktop-entry',
        null,
      ],
      [
        'WeChat',
        '      dict entry(\n         string "desktop-entry"\n         variant             variant             string "com.tencent.WeChat"\n      )',
        'desktop-entry',
        null,
      ],
      [
        'Chromium',
        '      dict entry(\n         string "desktop-entry"\n         variant             string "chromium\\"\ninjected-second-line"\n      )\n      dict entry(\n         string "x-kde-origin-name"\n         variant             string "https://web.whatsapp.com"\n      )',
        'desktop-entry',
        null,
      ],
      [
        'Chromium',
        '      dict entry(\n         string "desktop-entry"\n         variant             string "\nchromium"\n      )\n      dict entry(\n         string "x-kde-origin-name"\n         variant             string "https://web.whatsapp.com"\n      )',
        'desktop-entry',
        null,
      ],
      [
        'Chromium',
        '      dict entry(\n         string "desktop-entry"\n         variant             string " "\n      )\n      dict entry(\n         string "x-kde-origin-name"\n         variant             string "https://web.whatsapp.com"\n      )',
        'desktop-entry',
        null,
      ],
      [
        'Chromium',
        '      dict entry(\n         string "desktop-entry"\n         variant             string "chromium\u00a0"\n      )\n      dict entry(\n         string "x-kde-origin-name"\n         variant             string "https://web.whatsapp.com"\n      )',
        'desktop-entry',
        null,
      ],
      [
        'Chromium',
        '      dict entry(\n         string "desktop-entry"\n         variant             array [\n            byte 1\n         ]\n      )\n      dict entry(\n         string "x-kde-origin-name"\n         variant             string "https://web.whatsapp.com"\n      )',
        'desktop-entry',
        null,
      ],
    ] as const) {
      const parsedTextFrames: ParsedDbusNotification[] = [];
      const tp = new DbusTextNotifyParser((n) => parsedTextFrames.push(n));
      tp.push(
        [
          'method call time=1797199595.432297 sender=:1.727 -> destination=:1.8 serial=9 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify',
          `   string "${textAppName}"`,
          '   uint32 0',
          '   string ""',
          '   string "Room"',
          '   string "Hello"',
          '   array [',
          '   ]',
          '   array [',
          textHintEntry,
          '   ]',
          '   int32 -1',
          '',
        ].join('\n')
      );
      tp.flush();
      expect(parsedTextFrames.length).toBe(1);
      expect(parsedTextFrames[0]!.hints[expectedSentinelKey]).toBe('__invalid_hint_variant__');
      expect(classifyNotificationPlatform(parsedTextFrames[0]!)).toBe(expectedTextClass);
    }

    // Verify unterminated 1-quote string in `hints` (`variant string "\n      )`) rejects frame completion (`length === 0`),
    // valid empty `variant string ""` succeeds (`hints['valid-empty-quote'] === ''`),
    // AND embedded NUL (`\u0000`) frame is dropped while preserving subsequent frames!
    const unclosedHintFrames: ParsedDbusNotification[] = [];
    const unclosedHintParser = new DbusTextNotifyParser((n) => unclosedHintFrames.push(n));
    unclosedHintParser.push(
      [
        'method call time=1797199595.432297 sender=:1.727 -> destination=:1.8 serial=10 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify',
        '   string "WeChat"',
        '   uint32 0',
        '   string ""',
        '   string "Room"',
        '   string "Unclosed hint string MUST reject frame"',
        '   array [',
        '   ]',
        '   array [',
        '      dict entry(',
        '         string "malformed-single-quote"',
        '         variant             string "',
        '      )',
        '   ]',
        '   int32 -1',
        '',
      ].join('\n')
    );
    unclosedHintParser.flush();
    expect(unclosedHintFrames.length).toBe(0);

    const quoteEdgeFrames: ParsedDbusNotification[] = [];
    const quoteEdgeParser = new DbusTextNotifyParser((n) => quoteEdgeFrames.push(n));
    quoteEdgeParser.push(
      [
        'method call time=1797199595.432297 sender=:1.727 -> destination=:1.8 serial=11 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify',
        '   string "WeChat\u0000"',
        '   uint32 0',
        '   string ""',
        '   string "Room"',
        '   string "Embedded NUL text frame MUST be dropped"',
        '   array [',
        '   ]',
        '   array [',
        '   ]',
        '   int32 -1',
        'method call time=1797199595.432298 sender=:1.727 -> destination=:1.8 serial=12 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify',
        '   string "WeChat"',
        '   uint32 0',
        '   string ""',
        '   string "Room"',
        '   string "Quote length guard"',
        '   array [',
        '   ]',
        '   array [',
        '      dict entry(',
        '         string "valid-empty-quote"',
        '         variant             string ""',
        '      )',
        '   ]',
        '   int32 -1',
        '',
      ].join('\n')
    );
    quoteEdgeParser.flush();
    expect(quoteEdgeFrames.length).toBe(1);
    expect(quoteEdgeFrames[0]!.body).toBe('Quote length guard');
    expect(quoteEdgeFrames[0]!.hints['valid-empty-quote']).toBe('');

    // End-to-end `BridgeManager` -> real SQLite across LE binary, BE binary, and text modes:
    // padded/whitespace/Unicode-line-separator/embedded-NUL identifiers MUST NEVER persist into SQLite!
    for (const mode of ['binary-l', 'binary-B', 'text'] as const) {
      const h2E2eDb = new MeridianDatabase(r5Dir, `h2-e2e-${mode}.sqlite`);
      try {
        h2E2eDb.saveWorkbenchSettings({
          telegramPublicChannels: [],
          whatsappSidecarEnabled: false,
        });
        const proc = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: () => true,
        });
        const mgr = new BridgeManager({
          dataDir: r5Dir,
          env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/fixture' },
          dbusOptions: {
            wireMode: mode === 'text' ? 'text' : 'binary',
            spawnImpl: (() => proc) as unknown as SpawnDbusFn,
          },
          ledger: {
            getWorkbenchSettings: async () => h2E2eDb.getWorkbenchSettings(),
            ingestMessage: async (m) => h2E2eDb.upsertMessage(m),
          },
        });
        await mgr.start();

        const malformedCases: Array<{ appName: string; hints: Record<string, string> }> = [
          { appName: ' WeChat', hints: {} },
          { appName: '', hints: { 'desktop-entry': 'com.tencent.WeChat ' } },
          {
            appName: 'Chromium',
            hints: { 'desktop-entry': ' ', 'x-kde-origin-name': 'https://web.whatsapp.com' },
          },
          {
            appName: 'Chromium',
            hints: {
              'desktop-entry': 'chromium\u00a0',
              'x-kde-origin-name': 'https://web.whatsapp.com',
            },
          },
          { appName: 'WeChat\u2028', hints: {} },
          { appName: 'WeChat\u0000', hints: {} },
        ];

        let serialNo = 100;
        for (const bad of malformedCases) {
          serialNo += 1;
          if (mode === 'text') {
            const hintLines = Object.entries(bad.hints).map(([hk, hv]) =>
              [
                '      dict entry(',
                `         string "${hk}"`,
                `         variant             string "${hv}"`,
                '      )',
              ].join('\n')
            );
            proc.stdout.write(
              [
                `method call time=1797199600.${serialNo} sender=:1.727 -> destination=:1.8 serial=${serialNo} path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify`,
                `   string "${bad.appName}"`,
                '   uint32 0',
                '   string ""',
                '   string "SpoofSender"',
                `   string "Malformed-${serialNo}"`,
                '   array [',
                '   ]',
                '   array [',
                ...(hintLines.length > 0 ? [hintLines.join('\n')] : []),
                '   ]',
                '   int32 -1',
                '',
              ].join('\n')
            );
          } else {
            proc.stdout.write(
              marshalDbusNotifyWireFrame({
                endian: mode === 'binary-l' ? 'l' : 'B',
                serial: serialNo,
                appName: bad.appName,
                summary: 'SpoofSender',
                body: `Malformed-${serialNo}`,
                stringHints: bad.hints,
              })
            );
          }
        }

        // Positive control with legitimate internal ASCII space (`Telegram Desktop`)
        if (mode === 'text') {
          proc.stdout.write(
            [
              'method call time=1797199600.999 sender=:1.727 -> destination=:1.8 serial=199 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify',
              '   string "Telegram Desktop"',
              '   uint32 0',
              '   string ""',
              '   string "ValidPeer"',
              '   string "Legitimate Telegram Note"',
              '   array [',
              '   ]',
              '   array [',
              '   ]',
              '   int32 -1',
              '',
            ].join('\n')
          );
        } else {
          proc.stdout.write(
            marshalDbusNotifyWireFrame({
              endian: mode === 'binary-l' ? 'l' : 'B',
              serial: 199,
              appName: 'Telegram Desktop',
              summary: 'ValidPeer',
              body: 'Legitimate Telegram Note',
            })
          );
        }

        await mgr.stop();
        expect(h2E2eDb.listMessages('wechat')).toEqual([]);
        expect(h2E2eDb.listMessages('whatsapp')).toEqual([]);
        expect(h2E2eDb.listMessages('telegram').map((m) => m.body)).toEqual([
          'Legitimate Telegram Note',
        ]);
      } finally {
        h2E2eDb.close();
      }
    }

    // H2-A: Text-frame embedded NUL (`\u0000`) in sender header, destination header, member header,
    // `replaces_id`, `actions`, `hints`, or `expire_timeout` MUST drop the malformed frame AND preserve
    // every following valid frame under BOTH whole-stream and 1-byte fragmentation!
    for (const chunkMode of ['whole', '1byte'] as const) {
      const h2aDb = new MeridianDatabase(r5Dir, `h2a-nul-${chunkMode}.sqlite`);
      try {
        h2aDb.saveWorkbenchSettings({
          telegramPublicChannels: [],
          whatsappSidecarEnabled: false,
        });
        const proc = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: () => true,
        });
        const mgr = new BridgeManager({
          dataDir: r5Dir,
          env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/fixture' },
          dbusOptions: {
            wireMode: 'text',
            spawnImpl: (() => proc) as unknown as SpawnDbusFn,
          },
          ledger: {
            getWorkbenchSettings: async () => h2aDb.getWorkbenchSettings(),
            ingestMessage: async (m) => h2aDb.upsertMessage(m),
          },
        });
        await mgr.start();

        const validTgFrame = (seq: number) =>
          [
            `method call time=1797199700.${seq} sender=:1.800 -> destination=:1.8 serial=${300 + seq} path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify`,
            '   string "Telegram Desktop"',
            '   uint32 0',
            '   string ""',
            '   string "Lab"',
            `   string "Survived-${seq}"`,
            '   array [',
            '   ]',
            '   array [',
            '   ]',
            '   int32 -1',
            '',
          ].join('\n');

        const nulTextFixtures = [
          // 1. NUL in sender header
          [
            'method call time=1797199700.1 sender=:1.727\u0000 -> destination=:1.8 serial=201 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify',
            '   string "WeChat"',
            '   uint32 0',
            '   string ""',
            '   string "SenderHdrNul"',
            '   string "Bad-1"',
            '   array [',
            '   ]',
            '   array [',
            '   ]',
            '   int32 -1',
            '',
          ].join('\n') + validTgFrame(1),
          // 2. NUL in destination header
          [
            'method call time=1797199700.2 sender=:1.727 -> destination=:1.8\u0000 serial=202 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify',
            '   string "WeChat"',
            '   uint32 0',
            '   string ""',
            '   string "DestHdrNul"',
            '   string "Bad-2"',
            '   array [',
            '   ]',
            '   array [',
            '   ]',
            '   int32 -1',
            '',
          ].join('\n') + validTgFrame(2),
          // 3. NUL in expire_timeout line (`int32 -1\u0000`)
          [
            'method call time=1797199700.3 sender=:1.727 -> destination=:1.8 serial=203 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify',
            '   string "WeChat"',
            '   uint32 0',
            '   string ""',
            '   string "TimeoutNul"',
            '   string "Bad-3"',
            '   array [',
            '   ]',
            '   array [',
            '   ]',
            '   int32 -1\u0000',
            '',
          ].join('\n') + validTgFrame(3),
          // 4. NUL in replaces_id line (`uint32 0\u0000`)
          [
            'method call time=1797199700.4 sender=:1.727 -> destination=:1.8 serial=204 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify',
            '   string "WeChat"',
            '   uint32 0\u0000',
            '   string ""',
            '   string "ReplacesNul"',
            '   string "Bad-4"',
            '   array [',
            '   ]',
            '   array [',
            '   ]',
            '   int32 -1',
            '',
          ].join('\n') + validTgFrame(4),
          // 5. NUL in member header token
          [
            'method call time=1797199700.5 sender=:1.727 -> destination=:1.8 serial=205 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify\u0000',
            '   string "WeChat"',
            '   uint32 0',
            '   string ""',
            '   string "MemberHdrNul"',
            '   string "Bad-5"',
            '   array [',
            '   ]',
            '   array [',
            '   ]',
            '   int32 -1',
            '',
          ].join('\n') + validTgFrame(5),
        ].join('');

        const payloadBytes = Buffer.from(nulTextFixtures, 'utf8');
        if (chunkMode === 'whole') {
          proc.stdout.write(payloadBytes);
        } else {
          for (let bi = 0; bi < payloadBytes.length; bi++) {
            proc.stdout.write(payloadBytes.subarray(bi, bi + 1));
          }
        }

        await mgr.stop();
        expect(h2aDb.listMessages('wechat')).toEqual([]);
        expect(
          h2aDb
            .listMessages('telegram')
            .map((m) => m.body)
            .sort()
        ).toEqual(['Survived-1', 'Survived-2', 'Survived-3', 'Survived-4', 'Survived-5']);
      } finally {
        h2aDb.close();
      }
    }

    // H2-B: Order-independent rejection of repeated `desktop-entry` and `x-kde-origin-name` dictionary entries
    // (`malformed -> valid`, `valid -> malformed`, and `untrusted_valid -> trusted_valid`) across LE, BE, and Text -> SQLite!
    for (const mode of ['binary-l', 'binary-B', 'text'] as const) {
      const h2bDb = new MeridianDatabase(r5Dir, `h2b-dup-${mode}.sqlite`);
      try {
        h2bDb.saveWorkbenchSettings({
          telegramPublicChannels: [],
          whatsappSidecarEnabled: false,
        });
        const proc = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: () => true,
        });
        const mgr = new BridgeManager({
          dataDir: r5Dir,
          env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/fixture' },
          dbusOptions: {
            wireMode: mode === 'text' ? 'text' : 'binary',
            spawnImpl: (() => proc) as unknown as SpawnDbusFn,
          },
          ledger: {
            getWorkbenchSettings: async () => h2bDb.getWorkbenchSettings(),
            ingestMessage: async (m) => h2bDb.upsertMessage(m),
          },
        });
        await mgr.start();

        const dupCases: Array<
          Array<
            | { key: string; kind: 's'; value: string }
            | { key: string; kind: 'ay'; bytes: Buffer }
          >
        > = [
          // 1. Malformed desktop-entry (whitespace) followed by valid desktop-entry + valid origin
          [
            { key: 'desktop-entry', kind: 's', value: ' ' },
            { key: 'desktop-entry', kind: 's', value: 'chromium' },
            { key: 'x-kde-origin-name', kind: 's', value: 'https://web.whatsapp.com' },
          ],
          // 2. Byte-array desktop-entry followed by valid desktop-entry + valid origin
          [
            { key: 'desktop-entry', kind: 'ay', bytes: Buffer.from([1]) },
            { key: 'desktop-entry', kind: 's', value: 'chromium' },
            { key: 'x-kde-origin-name', kind: 's', value: 'https://web.whatsapp.com' },
          ],
          // 3. Valid desktop-entry followed by malformed desktop-entry + valid origin
          [
            { key: 'desktop-entry', kind: 's', value: 'chromium' },
            { key: 'desktop-entry', kind: 's', value: 'chromium ' },
            { key: 'x-kde-origin-name', kind: 's', value: 'https://web.whatsapp.com' },
          ],
          // 4. Malformed origin followed by valid WhatsApp origin
          [
            { key: 'x-kde-origin-name', kind: 's', value: ' https://web.whatsapp.com' },
            { key: 'x-kde-origin-name', kind: 's', value: 'https://web.whatsapp.com' },
          ],
          // 5. Untrusted valid origin followed by valid WhatsApp origin
          [
            { key: 'x-kde-origin-name', kind: 's', value: 'https://evil.example' },
            { key: 'x-kde-origin-name', kind: 's', value: 'https://web.whatsapp.com' },
          ],
          // 6. Valid WhatsApp origin followed by malformed origin
          [
            { key: 'x-kde-origin-name', kind: 's', value: 'https://web.whatsapp.com' },
            { key: 'x-kde-origin-name', kind: 'ay', bytes: Buffer.from([0]) },
          ],
        ];

        let dupSerial = 400;
        for (const entries of dupCases) {
          dupSerial += 1;
          if (mode === 'text') {
            const textDicts = entries
              .map((ent) =>
                ent.kind === 's'
                  ? [
                      '      dict entry(',
                      `         string "${ent.key}"`,
                      `         variant             string "${ent.value}"`,
                      '      )',
                    ].join('\n')
                  : [
                      '      dict entry(',
                      `         string "${ent.key}"`,
                      '         variant             array [',
                      `            byte ${ent.bytes[0] ?? 0}`,
                      '         ]',
                      '      )',
                    ].join('\n')
              )
              .join('\n');
            proc.stdout.write(
              [
                `method call time=1797199800.${dupSerial} sender=:1.727 -> destination=:1.8 serial=${dupSerial} path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify`,
                '   string "Chromium"',
                '   uint32 0',
                '   string ""',
                '   string "DupHintTest"',
                `   string "Dup-${dupSerial}"`,
                '   array [',
                '   ]',
                '   array [',
                textDicts,
                '   ]',
                '   int32 -1',
                '',
              ].join('\n')
            );
          } else {
            proc.stdout.write(
              marshalDbusNotifyWireFrame({
                endian: mode === 'binary-l' ? 'l' : 'B',
                serial: dupSerial,
                appName: 'Chromium',
                summary: 'DupHintTest',
                body: `Dup-${dupSerial}`,
                extraHintEntries: entries,
              })
            );
          }
        }

        await mgr.stop();
        expect(h2bDb.listMessages('whatsapp')).toEqual([]);
      } finally {
        h2bDb.close();
      }
    }

    // H2-A + H2-B Interleaved Non-Notify Boundary Isolation:
    // Addressed signals, broadcast signals (`destination=(null destination)`), error replies (`error_name=... reply_serial=...`),
    // and method returns MUST immediately terminate/discard preceding poisoned or completed Notify frames across whole & 1-byte streams
    // without merging subsequent notifications or allowing later valid hints to overwrite earlier duplicate-key sentinels!
    const nonNotifyInterleavingBoundaries: Record<string, string> = {
      addressedSignal:
        'signal time=1800000000.112233 sender=:1.8 -> destination=:1.7 serial=9 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=NotificationClosed\n   uint32 9\n   uint32 2\n',
      broadcastSignal:
        'signal time=1800000000.112233 sender=:1.8 -> destination=(null destination) serial=9 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=NotificationClosed\n   uint32 9\n   uint32 2\n',
      errorReply:
        'error time=1800000000.112233 sender=org.freedesktop.DBus -> destination=:1.7 error_name=org.freedesktop.DBus.Error.ServiceUnknown reply_serial=9\n   string "Unrelated test error"\n',
      methodReturn:
        'method return time=1800000000.112233 sender=:1.8 -> destination=:1.7 serial=15 reply_serial=9\n   uint32 42\n',
    };
    const buildChromiumTextFrame = (
      serialNum: number,
      entries: Array<[string, string]> = [
        ['desktop-entry', 'chromium'],
        ['x-kde-origin-name', 'https://web.whatsapp.com'],
      ]
    ): Buffer => {
      const dictLines = entries.flatMap(([k, v]) => [
        '      dict entry(',
        `         string "${k}"`,
        `         variant             string "${v}"`,
        '      )',
      ]);
      return Buffer.from(
        [
          `method call time=1800000000.${serialNum} sender=:1.1134 -> destination=org.freedesktop.Notifications serial=${serialNum} path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify`,
          '   string "Chromium"',
          '   uint32 17',
          '   string "icon"',
          '   string "Room 讨论"',
          `   string "Test-${serialNum}\n第二行 🐧"`,
          '   array [',
          '      string "default"',
          '   ]',
          '   array [',
          ...dictLines,
          '   ]',
          '   int32 -1',
          '',
        ].join('\n'),
        'utf8'
      );
    };

    const rawFrame10 = buildChromiumTextFrame(10);
    const uintPos = rawFrame10.indexOf('uint32') + 3;
    const nulPoisonedFrame10 = Buffer.concat([
      rawFrame10.subarray(0, uintPos),
      Buffer.of(0),
      rawFrame10.subarray(uintPos),
    ]);
    const validFrame20 = buildChromiumTextFrame(20);
    const dupOriginFrame20 = buildChromiumTextFrame(20, [
      ['desktop-entry', 'chromium'],
      ['x-kde-origin-name', 'https://other.example'],
      ['x-kde-origin-name', 'https://web.whatsapp.com'],
    ]);
    const validFrame30 = buildChromiumTextFrame(30);

    for (const [bKey, bText] of Object.entries(nonNotifyInterleavingBoundaries)) {
      const bBuf = Buffer.from(bText, 'utf8');
      for (const frag of ['whole', '1byte'] as const) {
        // Scenario A: `[nulPoisoned(10), boundary, valid(20), boundary, valid(30)]` -> exact `[20, 30]` unmerged!
        const dbA = new MeridianDatabase(r5Dir, `interleave-a-${bKey}-${frag}.sqlite`);
        try {
          dbA.saveWorkbenchSettings({
            telegramPublicChannels: [],
            whatsappSidecarEnabled: false,
          });
          const proc = Object.assign(new EventEmitter(), {
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            kill: () => true,
          });
          const seenSerialsA: number[] = [];
          const mgrA = new BridgeManager({
            dataDir: r5Dir,
            env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/fixture' },
            dbusOptions: {
              wireMode: 'text',
              spawnImpl: (() => proc) as unknown as SpawnDbusFn,
            },
            ledger: {
              getWorkbenchSettings: async () => dbA.getWorkbenchSettings(),
              ingestMessage: async (m) => {
                seenSerialsA.push(Number(m.meta?.serial));
                return dbA.upsertMessage(m);
              },
            },
          });
          await mgrA.start();
          const streamA = Buffer.concat([
            nulPoisonedFrame10,
            bBuf,
            validFrame20,
            bBuf,
            validFrame30,
          ]);
          if (frag === 'whole') {
            proc.stdout.write(streamA);
          } else {
            for (let i = 0; i < streamA.length; i++) {
              proc.stdout.write(streamA.subarray(i, i + 1));
            }
          }
          await mgrA.stop();
          expect(seenSerialsA).toEqual([20, 30]);
          const rowsA = dbA.listMessages('whatsapp');
          expect(rowsA.length).toBe(2);
          expect(rowsA.map((r) => r.body).sort()).toEqual([
            'Test-20\n第二行 🐧',
            'Test-30\n第二行 🐧',
          ]);
        } finally {
          dbA.close();
        }

        // Scenario B: `[nulPoisoned(10), boundary, dupOrigin(20), boundary, valid(30)]` -> ONLY `[30]` survives!
        const dbB = new MeridianDatabase(r5Dir, `interleave-b-${bKey}-${frag}.sqlite`);
        try {
          dbB.saveWorkbenchSettings({
            telegramPublicChannels: [],
            whatsappSidecarEnabled: false,
          });
          const proc = Object.assign(new EventEmitter(), {
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            kill: () => true,
          });
          const seenSerialsB: number[] = [];
          const mgrB = new BridgeManager({
            dataDir: r5Dir,
            env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/fixture' },
            dbusOptions: {
              wireMode: 'text',
              spawnImpl: (() => proc) as unknown as SpawnDbusFn,
            },
            ledger: {
              getWorkbenchSettings: async () => dbB.getWorkbenchSettings(),
              ingestMessage: async (m) => {
                seenSerialsB.push(Number(m.meta?.serial));
                return dbB.upsertMessage(m);
              },
            },
          });
          await mgrB.start();
          const streamB = Buffer.concat([
            nulPoisonedFrame10,
            bBuf,
            dupOriginFrame20,
            bBuf,
            validFrame30,
          ]);
          if (frag === 'whole') {
            proc.stdout.write(streamB);
          } else {
            for (let i = 0; i < streamB.length; i++) {
              proc.stdout.write(streamB.subarray(i, i + 1));
            }
          }
          await mgrB.stop();
          expect(seenSerialsB).toEqual([30]);
          const rowsB = dbB.listMessages('whatsapp');
          expect(rowsB.length).toBe(1);
          expect(rowsB[0]!.body).toBe('Test-30\n第二行 🐧');
        } finally {
          dbB.close();
        }

        // Scenario C (Escaped-Quote Multiline + Fake Tail + Embedded Broadcast/Error/Signal/Return Header):
        // A multiline body beginning with `Preview\"` + fake tail + embedded header line MUST NOT prematurely finalize
        // before reading the remaining body lines and actual security-sensitive hints!
        const fakeNotifyTail = '   array [\n   ]\n   array [\n   ]\n   int32 -1\n';
        const embeddedRawBody = `Preview"\n${fakeNotifyTail}${bText.split('\n')[0]!}\nlast line 🐧`;
        const wireEscapedBody = embeddedRawBody.replace(/"/g, '\\"');
        const buildWeChatEmbeddedFrame = (
          serialNum: number,
          hintPairs: Array<[string, string]>
        ) =>
          Buffer.from(
            [
              `method call time=1800000100.${serialNum} sender=:1.1134 -> destination=org.freedesktop.Notifications serial=${serialNum} path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify`,
              '   string "WeChat"',
              '   uint32 17',
              '   string "app"',
              `   string "Topic ${serialNum}"`,
              `   string "${wireEscapedBody}"`,
              '   array [',
              '      string "default"',
              '   ]',
              '   array [',
              ...hintPairs.flatMap(([k, v]) => [
                '      dict entry(',
                `         string "${k}"`,
                `         variant             string "${v}"`,
                '      )',
              ]),
              '   ]',
              '   int32 -1',
              '',
            ].join('\n'),
            'utf8'
          );

        const dbC = new MeridianDatabase(r5Dir, `interleave-c-${bKey}-${frag}.sqlite`);
        try {
          dbC.saveWorkbenchSettings({
            telegramPublicChannels: [],
            whatsappSidecarEnabled: false,
          });
          const proc = Object.assign(new EventEmitter(), {
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            kill: () => true,
          });
          const seenSerialsC: number[] = [];
          const mgrC = new BridgeManager({
            dataDir: r5Dir,
            env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/fixture' },
            dbusOptions: {
              wireMode: 'text',
              spawnImpl: (() => proc) as unknown as SpawnDbusFn,
            },
            ledger: {
              getWorkbenchSettings: async () => dbC.getWorkbenchSettings(),
              ingestMessage: async (m) => {
                seenSerialsC.push(Number(m.meta?.serial));
                return dbC.upsertMessage(m);
              },
            },
          });
          await mgrC.start();
          // Serial 20 has duplicate `desktop-entry` AFTER the embedded fake tail + header -> MUST be rejected!
          // Serial 25 has valid clean hints -> MUST persist with FULL untruncated `embeddedRawBody`!
          // Serial 30 is trailing positive control!
          const streamC = Buffer.concat([
            buildWeChatEmbeddedFrame(20, [
              ['desktop-entry', 'org.example.Other'],
              ['desktop-entry', 'com.tencent.WeChat'],
            ]),
            buildWeChatEmbeddedFrame(25, [['desktop-entry', 'com.tencent.WeChat']]),
            validFrame30,
          ]);
          if (frag === 'whole') {
            proc.stdout.write(streamC);
          } else {
            for (let i = 0; i < streamC.length; i++) {
              proc.stdout.write(streamC.subarray(i, i + 1));
            }
          }
          await mgrC.stop();
          expect(seenSerialsC).toEqual([25, 30]);
          const wechatRowsC = dbC.listMessages('wechat');
          expect(wechatRowsC.length).toBe(1);
          expect(wechatRowsC[0]!.body).toBe(embeddedRawBody);
          const waRowsC = dbC.listMessages('whatsapp');
          expect(waRowsC.length).toBe(1);
          expect(waRowsC[0]!.body).toBe('Test-30\n第二行 🐧');
        } finally {
          dbC.close();
        }
      }
    }

    // Strict literal admission on text header `path`, `interface`, and `member` (no `.trim()` forgiveness on padded tokens!)
    const paddedHeaderFrames: ParsedDbusNotification[] = [];
    const paddedHeaderParser = new DbusTextNotifyParser((n) => paddedHeaderFrames.push(n));
    const mkHdrTest = (serialNum: number, hdrLine: string) =>
      [
        hdrLine,
        '   string "WeChat"',
        '   uint32 0',
        '   string ""',
        '   string "HdrCheck"',
        `   string "HdrBody-${serialNum}"`,
        '   array [',
        '   ]',
        '   array [',
        '   ]',
        '   int32 -1',
        '',
      ].join('\n');
    paddedHeaderParser.push(
      [
        mkHdrTest(
          1,
          'method call time=1800000200.1 sender=:1.8 -> destination=:1.7 serial=1 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify'
        ),
        mkHdrTest(
          2,
          'method call time=1800000200.2 sender=:1.8 -> destination=:1.7 serial=2 path= /org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify'
        ),
        mkHdrTest(
          3,
          'method call time=1800000200.3 sender=:1.8 -> destination=:1.7 serial=3 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications ; member=Notify'
        ),
        mkHdrTest(
          4,
          'method call time=1800000200.4 sender=:1.8 -> destination=:1.7 serial=4 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member= Notify'
        ),
      ].join('')
    );
    paddedHeaderParser.flush();
    expect(paddedHeaderFrames.map((n) => n.serial)).toEqual([1]);

    // Round-11 Closure Suite:
    // (A) Multiline `action` label, `hint` key, and `hint` value containing escaped quotes + apparent container endings + embedded headers
    //     followed by duplicate security-sensitive hints MUST NOT emit prematurely, MUST reject duplicate hints (`[30]` only),
    //     and MUST preserve full multiline `actions`/`hints` values when single valid hints are used!
    const escText = (s: string) => s.replace(/["\\]/g, '\\$&');
    for (const [bKey, bText] of Object.entries(nonNotifyInterleavingBoundaries)) {
      const hdrLine = bText.split('\n')[0]!;
      for (const frag of ['whole', '1byte'] as const) {
        for (const where of ['action', 'key', 'value'] as const) {
          const fakeEnd =
            where === 'action' ? '   ]\n   array [\n   ]\n   int32 -1' : '   ]\n   int32 -1';
          const embedText = `Preview"\n${fakeEnd}\n${hdrLine}\nlast line 🐟`;
          const actionsList = where === 'action' ? ['default', embedText] : ['default', 'Open'];
          const appName = where === 'action' ? 'WeChat' : 'Chromium';
          const dupHints: Array<[string, string]> =
            where === 'action'
              ? [
                  ['desktop-entry', 'com.tencent.WeChat'],
                  ['desktop-entry', 'com.tencent.WeChat'],
                ]
              : [
                  ['desktop-entry', 'chromium'],
                  ['x-kde-origin-name', 'https://web.whatsapp.com'],
                  ...(where === 'key'
                    ? ([[embedText, 'value']] as Array<[string, string]>)
                    : ([['category', embedText]] as Array<[string, string]>)),
                  ['x-kde-origin-name', 'https://other.example'],
                ];

          const mkFullFrame = (id: number, hList: Array<[string, string]>) =>
            [
              `method call time=1750000123.${id} sender=:1.9 -> destination=:1.90 serial=${id} path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify`,
              `   string "${escText(appName)}"`,
              '   uint32 17',
              '   string "icon"',
              `   string "测试 🐟 ${id}"`,
              '   string "Reply soon"',
              '   array [',
              ...actionsList.map((a) => `      string "${escText(a)}"`),
              '   ]',
              '   array [',
              ...hList.flatMap(([hk, hv]) => [
                '      dict entry(',
                `         string "${escText(hk)}"`,
                `         variant             string "${escText(hv)}"`,
                '      )',
              ]),
              '   ]',
              '   int32 5000',
              '',
            ].join('\n');

          const fullStreamText = mkFullFrame(20, dupHints) + validFrame30.toString('utf8');
          // Prefix cut right after the embedded header line MUST emit ZERO premature notifications!
          const cutPos = fullStreamText.indexOf(hdrLine) + hdrLine.length + 1;
          const earlyOut: ParsedDbusNotification[] = [];
          const earlyParser = new DbusTextNotifyParser((n) => earlyOut.push(n));
          const cutBuf = Buffer.from(fullStreamText.slice(0, cutPos), 'utf8');
          if (frag === 'whole') earlyParser.push(cutBuf);
          else for (let i = 0; i < cutBuf.length; i++) earlyParser.push(cutBuf.subarray(i, i + 1));
          expect(earlyOut).toEqual([]);

          const dbField = new MeridianDatabase(r5Dir, `r11-${where}-${bKey}-${frag}.sqlite`);
          try {
            dbField.saveWorkbenchSettings({
              telegramPublicChannels: [],
              whatsappSidecarEnabled: false,
            });
            const proc = Object.assign(new EventEmitter(), {
              stdout: new PassThrough(),
              stderr: new PassThrough(),
              kill: () => true,
            });
            const seenIds: number[] = [];
            const mgr = new BridgeManager({
              dataDir: r5Dir,
              env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/fixture' },
              dbusOptions: {
                wireMode: 'text',
                spawnImpl: (() => proc) as unknown as SpawnDbusFn,
              },
              ledger: {
                getWorkbenchSettings: async () => dbField.getWorkbenchSettings(),
                ingestMessage: async (m) => {
                  seenIds.push(Number(m.meta?.serial));
                  return dbField.upsertMessage(m);
                },
              },
            });
            await mgr.start();
            const fullBuf = Buffer.from(fullStreamText, 'utf8');
            if (frag === 'whole') proc.stdout.write(fullBuf);
            else for (let i = 0; i < fullBuf.length; i++) proc.stdout.write(fullBuf.subarray(i, i + 1));
            await mgr.stop();
            expect(seenIds).toEqual([30]);
          } finally {
            dbField.close();
          }

          // Also verify positive single-hint frame preserves exact multiline `actions` / `hints` parity!
          const cleanHints: Array<[string, string]> =
            where === 'action'
              ? [['desktop-entry', 'com.tencent.WeChat']]
              : [
                  ['desktop-entry', 'chromium'],
                  ['x-kde-origin-name', 'https://web.whatsapp.com'],
                  ...(where === 'key'
                    ? ([[embedText, 'value']] as Array<[string, string]>)
                    : ([['category', embedText]] as Array<[string, string]>)),
                ];
          const posParsed: ParsedDbusNotification[] = [];
          const posParser = new DbusTextNotifyParser((n) => posParsed.push(n));
          posParser.push(mkFullFrame(21, cleanHints));
          posParser.flush();
          expect(posParsed.length).toBe(1);
          expect(posParsed[0]!.actions).toEqual(actionsList);
          if (where === 'key') expect(posParsed[0]!.hints[embedText]).toBe('value');
          if (where === 'value') expect(posParsed[0]!.hints['category']).toBe(embedText);
        }
      }
    }

    // (B) Noncanonical separator spacing (`;  interface=`, `;  member=`, `;\tinterface=`, `;member=`) in intervening
    //     signal headers MUST still isolate preceding completed/duplicate-hint frames without merging into serial 10!
    for (const frag of ['whole', '1byte'] as const) {
      for (const sep of [';  interface=', ';  member=', ';\tinterface=', ';member='] as const) {
        const baseBroadcast = nonNotifyInterleavingBoundaries.broadcastSignal!;
        const mutatedSig = baseBroadcast.replace(
          sep.includes('interface') ? '; interface=' : '; member=',
          sep
        );
        const dupWeChat10 = [
          'method call time=1750000123.10 sender=:1.9 -> destination=:1.90 serial=10 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify',
          '   string "WeChat"',
          '   uint32 17',
          '   string "icon"',
          '   string "Topic 10"',
          '   string "First"',
          '   array [',
          '   ]',
          '   array [',
          '      dict entry(',
          '         string "desktop-entry"',
          '         variant             string "com.tencent.WeChat"',
          '      )',
          '      dict entry(',
          '         string "desktop-entry"',
          '         variant             string "com.tencent.WeChat"',
          '      )',
          '   ]',
          '   int32 5000',
          '',
        ].join('\n');
        const controlWeChat30 = [
          'method call time=1750000123.30 sender=:1.9 -> destination=:1.90 serial=30 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify',
          '   string "WeChat"',
          '   uint32 17',
          '   string "icon"',
          '   string "Topic 30"',
          '   string "Control"',
          '   array [',
          '   ]',
          '   array [',
          '      dict entry(',
          '         string "desktop-entry"',
          '         variant             string "com.tencent.WeChat"',
          '      )',
          '   ]',
          '   int32 5000',
          '',
        ].join('\n');
        const sepDb = new MeridianDatabase(
          r5Dir,
          `r11-sep-${frag}-${Buffer.from(sep).toString('hex')}.sqlite`
        );
        try {
          sepDb.saveWorkbenchSettings({
            telegramPublicChannels: [],
            whatsappSidecarEnabled: false,
          });
          const proc = Object.assign(new EventEmitter(), {
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            kill: () => true,
          });
          const seenIds: number[] = [];
          const mgr = new BridgeManager({
            dataDir: r5Dir,
            env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/fixture' },
            dbusOptions: {
              wireMode: 'text',
              spawnImpl: (() => proc) as unknown as SpawnDbusFn,
            },
            ledger: {
              getWorkbenchSettings: async () => sepDb.getWorkbenchSettings(),
              ingestMessage: async (m) => {
                seenIds.push(Number(m.meta?.serial));
                return sepDb.upsertMessage(m);
              },
            },
          });
          await mgr.start();
          const buf = Buffer.from(dupWeChat10 + mutatedSig + controlWeChat30, 'utf8');
          if (frag === 'whole') proc.stdout.write(buf);
          else for (let i = 0; i < buf.length; i++) proc.stdout.write(buf.subarray(i, i + 1));
          await mgr.stop();
          expect(seenIds).toEqual([30]);
          const rows = sepDb.listMessages('wechat');
          expect(rows.length).toBe(1);
          expect(rows[0]!.body).toBe('Control');
        } finally {
          sepDb.close();
        }
      }
    }

    // Round-12 Closure Suite:
    // (1) Leading-LF (`"\n..."`) multiline `action`, `hint` key, and `hint` value with apparent container endings + embedded headers + escaped quotes
    //     MUST NEVER let an earlier string swallow a later field's opening quote (`[30]` only, zero premature `[20]`)!
    // (2) Malformed frames (`missingQuote`, `missingClose`, `unclosedFinalValue`, unescaped trailing line before `      )`) MUST be discarded
    //     while preserving 100% stream synchronization for subsequent valid notifications (`[30]`)!
    // (3) Large valid hint dictionaries (`43`, `50`, `80` distinct string hints) followed by `[30, 31]` MUST parse in linear `O(L)` time (`[20, 30, 31]`)!
    const r12Header = (n: number) =>
      `method call time=1720000123.001 sender=:1.8 -> destination=:1.2 serial=${n} path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify`;
    const r12Signal =
      'signal time=1720000123.123 sender=:1.9 -> destination=(null destination) serial=2 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=NotificationClosed';
    const r12Quote = (s: string) => `"${s.replace(/["\\]/g, '\\$&')}"`;
    const r12Entry = (k: string, v: string) =>
      [
        '      dict entry(',
        `         string ${r12Quote(k)}`,
        `         variant             ${v}`,
        '      )',
      ].join('\n');
    const r12StrEntry = (k: string, v: string) => r12Entry(k, `string ${r12Quote(v)}`);
    const r12Desk = r12StrEntry('desktop-entry', 'com.tencent.WeChat');
    const r12Origin = r12StrEntry('x-kde-origin-name', 'https://web.whatsapp.com');
    const r12OtherOrigin = r12StrEntry('x-kde-origin-name', 'https://other.example');
    const r12Prior = r12StrEntry('category', 'normal');
    const r12Frame = (
      n: number,
      opts: { actions?: string[]; hints?: string[]; app?: string; body?: string } = {}
    ) =>
      [
        r12Header(n),
        `   string ${r12Quote(opts.app ?? 'WeChat')}`,
        '   uint32 0',
        '   string "icon"',
        `   string "Summary ${n}"`,
        `   string ${r12Quote(opts.body ?? `Body ${n}`)}`,
        '   array [',
        ...(opts.actions ?? []).map((a) => `      string ${r12Quote(a)}`),
        '   ]',
        '   array [',
        ...(opts.hints ?? []),
        '   ]',
        '   int32 100',
        '',
      ].join('\n');

    const r12Control30 = r12Frame(30, { hints: [r12Desk] });
    const r12Control31 = r12Frame(31, { hints: [r12Desk] });
    const r12TailA = `\n   ]\n   array [\n   ]\n   int32 -1\n${r12Signal}\nPreview"\n最后🐟`;
    const r12TailH = `\n      )\n   ]\n   int32 -1\n${r12Signal}\nPreview"\n最后🐟`;

    const r12H1Cases: Record<string, string> = {
      leadingLfAction: r12Frame(20, { actions: ['default', r12TailA], hints: [r12Desk, r12Desk] }),
      leadingLfKey: r12Frame(20, {
        app: 'Chromium',
        hints: [r12Origin, r12Prior, r12StrEntry(r12TailH, 'value'), r12OtherOrigin],
      }),
      leadingLfValue: r12Frame(20, {
        app: 'Chromium',
        hints: [r12Origin, r12Prior, r12StrEntry('extra', r12TailH), r12OtherOrigin],
      }),
      missingQuote: r12Frame(20, {
        hints: [r12Desk, r12StrEntry('category', 'missing'), r12Desk],
      }).replace('string "missing"', 'string "missing'),
      missingClose: r12Frame(20, {
        hints: [
          r12Desk,
          r12Entry('category', 'array [\n            string "open"\n         ]'),
          r12Desk,
        ],
      }).replace('         ]\n', ''),
      unclosedFinalValue: r12Frame(20, {
        hints: [r12Desk, r12StrEntry('category', 'missing')],
      }).replace('string "missing"', 'string "missing'),
      unclosedBody: r12Frame(20, { hints: [r12Desk] }).replace('string "Body 20"', 'string "Body 20'),
      trailingGarbageAfterQuote: r12Frame(20, {
        app: 'Chromium',
        hints: [
          '      dict entry(\n         string "desktop-entry"\n         variant             string "chromium"\ninjected-second-line"\n      )',
          r12Origin,
        ],
      }),
    };

    for (const [cName, badFrame20] of Object.entries(r12H1Cases)) {
      for (const oneByte of [false, true]) {
        const db12 = new MeridianDatabase(r5Dir, `r12-h1-${cName}-${oneByte}.sqlite`);
        try {
          db12.saveWorkbenchSettings({
            telegramPublicChannels: [],
            whatsappSidecarEnabled: false,
          });
          const proc = Object.assign(new EventEmitter(), {
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            kill: () => true,
          });
          const seen: number[] = [];
          const mgr = new BridgeManager({
            dataDir: r5Dir,
            env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/fixture' },
            dbusOptions: {
              wireMode: 'text',
              spawnImpl: (() => proc) as unknown as SpawnDbusFn,
            },
            ledger: {
              getWorkbenchSettings: async () => db12.getWorkbenchSettings(),
              ingestMessage: async (m) => {
                seen.push(Number(m.meta?.serial));
                return db12.upsertMessage(m);
              },
            },
          });
          await mgr.start();
          const buf = Buffer.from(badFrame20 + r12Control30, 'utf8');
          if (oneByte) {
            for (let i = 0; i < buf.length; i++) proc.stdout.write(buf.subarray(i, i + 1));
          } else {
            proc.stdout.write(buf);
          }
          await mgr.stop();
          expect(seen).toEqual([30]);
          expect(db12.listMessages('wechat').map((m) => m.body)).toEqual(['Body 30']);
          expect(db12.listMessages('whatsapp')).toEqual([]);
        } finally {
          db12.close();
        }
      }
    }

    for (const hintCount of [43, 50, 80] as const) {
      const manyHintsFrame20 = r12Frame(20, {
        hints: Array.from({ length: hintCount }, (_, i) => r12StrEntry(`field-${i}`, 'text')),
      });
      for (const oneByte of [false, true]) {
        const dbH2 = new MeridianDatabase(r5Dir, `r12-h2-${hintCount}-${oneByte}.sqlite`);
        try {
          dbH2.saveWorkbenchSettings({
            telegramPublicChannels: [],
            whatsappSidecarEnabled: false,
          });
          const proc = Object.assign(new EventEmitter(), {
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            kill: () => true,
          });
          const seen: number[] = [];
          const mgr = new BridgeManager({
            dataDir: r5Dir,
            env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/fixture' },
            dbusOptions: {
              wireMode: 'text',
              spawnImpl: (() => proc) as unknown as SpawnDbusFn,
            },
            ledger: {
              getWorkbenchSettings: async () => dbH2.getWorkbenchSettings(),
              ingestMessage: async (m) => {
                seen.push(Number(m.meta?.serial));
                return dbH2.upsertMessage(m);
              },
            },
          });
          await mgr.start();
          const buf = Buffer.from(manyHintsFrame20 + r12Control30 + r12Control31, 'utf8');
          if (oneByte) {
            for (let i = 0; i < buf.length; i++) proc.stdout.write(buf.subarray(i, i + 1));
          } else {
            proc.stdout.write(buf);
          }
          await mgr.stop();
          expect(seen).toEqual([20, 30, 31]);
        } finally {
          dbH2.close();
        }
      }
    }

    // Round-13 Closure Suite:
    // (H1-A) Unterminated string immediately preceding a leading-LF field opening (`mixups.action`, `mixups.key`, `mixups.value`)
    //        MUST reject ambiguous structural field openings (`early === []`) and persist ONLY `[30]`!
    const r13Mixups: Record<string, string> = {
      action: r12H1Cases.leadingLfAction!.replace('string "default"', 'string "default'),
      key: r12H1Cases.leadingLfKey!.replace('string "normal"', 'string "normal'),
      value: r12H1Cases
        .leadingLfValue!.replace('string "extra"', 'string "extra')
        .replace(
          `string "${r12TailH.slice(0, 8)}`,
          `string "\n         variant             uint32 1${r12TailH.slice(0, 8)}`
        ),
    };
    r13Mixups.nestedVariant2 = r13Mixups.value!.replace(
      'variant             string "\n',
      'variant             variant             string "\n'
    );
    r13Mixups.nestedVariant3 = r13Mixups.value!.replace(
      'variant             string "\n',
      'variant             variant             variant             string "\n'
    );
    for (const [mName, mixStream] of Object.entries(r13Mixups)) {
      for (const oneByte of [false, true]) {
        const prefixUpToSignal = Buffer.from(
          mixStream.slice(0, mixStream.indexOf(r12Signal) + r12Signal.length + 1),
          'utf8'
        );
        const earlyOut: ParsedDbusNotification[] = [];
        const earlyParser = new DbusTextNotifyParser((n) => earlyOut.push(n));
        if (oneByte) {
          for (let i = 0; i < prefixUpToSignal.length; i++) {
            earlyParser.push(prefixUpToSignal.subarray(i, i + 1));
          }
        } else {
          earlyParser.push(prefixUpToSignal);
        }
        expect(earlyOut).toEqual([]);

        const mixDb = new MeridianDatabase(r5Dir, `r13-mix-${mName}-${oneByte}.sqlite`);
        try {
          mixDb.saveWorkbenchSettings({
            telegramPublicChannels: [],
            whatsappSidecarEnabled: false,
          });
          const proc = Object.assign(new EventEmitter(), {
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            kill: () => true,
          });
          const seen: number[] = [];
          const mgr = new BridgeManager({
            dataDir: r5Dir,
            env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/fixture' },
            dbusOptions: {
              wireMode: 'text',
              spawnImpl: (() => proc) as unknown as SpawnDbusFn,
            },
            ledger: {
              getWorkbenchSettings: async () => mixDb.getWorkbenchSettings(),
              ingestMessage: async (m) => {
                seen.push(Number(m.meta?.serial));
                return mixDb.upsertMessage(m);
              },
            },
          });
          await mgr.start();
          const buf = Buffer.from(mixStream + r12Control30, 'utf8');
          if (oneByte) {
            for (let i = 0; i < buf.length; i++) proc.stdout.write(buf.subarray(i, i + 1));
          } else {
            proc.stdout.write(buf);
          }
          await mgr.stop();
          expect(seen).toEqual([30]);
          expect(mixDb.listMessages('wechat').map((m) => m.body)).toEqual(['Body 30']);
          expect(mixDb.listMessages('whatsapp')).toEqual([]);
        } finally {
          mixDb.close();
        }
      }
    }

    // (H1-B) Valid multiline `app_icon` and `summary` containing embedded top-level signal headers MUST retire their
    //        tentative boundary assumption upon string closure (`standalone === [30]` AND `afterUnclosedBody === [30, 31]`)!
    for (const targetToken of ['icon', 'Summary 30'] as const) {
      const multilineHdrFieldFrame30 = r12Control30.replace(
        r12Quote(targetToken),
        r12Quote(`Alpha\n${r12Signal}\nOmega`)
      );
      for (const oneByte of [false, true]) {
        for (const [modeLabel, inputStream, expectedSerials] of [
          ['standalone', multilineHdrFieldFrame30, [30]],
          [
            'afterBad',
            r12H1Cases.unclosedBody! + multilineHdrFieldFrame30 + r12Control31,
            [30, 31],
          ],
        ] as const) {
          const h1bDb = new MeridianDatabase(
            r5Dir,
            `r13-h1b-${targetToken.replace(/\s+/g, '')}-${modeLabel}-${oneByte}.sqlite`
          );
          try {
            h1bDb.saveWorkbenchSettings({
              telegramPublicChannels: [],
              whatsappSidecarEnabled: false,
            });
            const proc = Object.assign(new EventEmitter(), {
              stdout: new PassThrough(),
              stderr: new PassThrough(),
              kill: () => true,
            });
            const seen: number[] = [];
            const mgr = new BridgeManager({
              dataDir: r5Dir,
              env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/fixture' },
              dbusOptions: {
                wireMode: 'text',
                spawnImpl: (() => proc) as unknown as SpawnDbusFn,
              },
              ledger: {
                getWorkbenchSettings: async () => h1bDb.getWorkbenchSettings(),
                ingestMessage: async (m) => {
                  seen.push(Number(m.meta?.serial));
                  return h1bDb.upsertMessage(m);
                },
              },
            });
            await mgr.start();
            const buf = Buffer.from(inputStream, 'utf8');
            if (oneByte) {
              for (let i = 0; i < buf.length; i++) proc.stdout.write(buf.subarray(i, i + 1));
            } else {
              proc.stdout.write(buf);
            }
            await mgr.stop();
            expect(seen).toEqual(expectedSerials);
          } finally {
            h1bDb.close();
          }
        }
      }
    }

    // (H2) True `O(L)` linear incremental lexer & grammar complexity even with embedded headers across 43..640 hints!
    const stepMeasures = new Map<string, { lexSteps: number; lineSteps: number }>();
    for (const nHints of [43, 80, 160, 320, 640] as const) {
      const hEntries = Array.from({ length: nHints }, (_, i) => r12StrEntry(`field-${i}`, 'text'));
      for (const withEmbeddedHdr of [false, true]) {
        const acts = ['default', `Open\n${withEmbeddedHdr ? r12Signal : 'ordinary'}\nmore`];
        const streamText =
          r12Frame(20, { actions: acts, hints: hEntries }) + r12Control30 + r12Control31;
        const measureOnce = (oneByte: boolean) => {
          const ids: number[] = [];
          const p = new DbusTextNotifyParser((n) => ids.push(n.serial));
          const buf = Buffer.from(streamText, 'utf8');
          if (oneByte) {
            for (let i = 0; i < buf.length; i++) p.push(buf.subarray(i, i + 1));
          } else {
            p.push(buf);
          }
          p.flush();
          return { ids, lexSteps: p.stringLexSteps, lineSteps: p.structuralLineSteps };
        };
        const wholeRes = measureOnce(false);
        const byteRes = measureOnce(true);
        expect(wholeRes).toEqual(byteRes);
        expect(wholeRes.ids).toEqual([20, 30, 31]);
        stepMeasures.set(`${nHints}:${withEmbeddedHdr}`, {
          lexSteps: wholeRes.lexSteps,
          lineSteps: wholeRes.lineSteps,
        });
      }
      // Embedded header in `actions[1]` MUST perform IDENTICAL linear work to ordinary text (zero prefix re-scans)!
      expect(stepMeasures.get(`${nHints}:true`)).toEqual(stepMeasures.get(`${nHints}:false`));
    }
    // Doubling hints from 320 -> 640 MUST scale strictly linearly (~2.0x, NEVER 4x quadratic)!
    const lex320 = stepMeasures.get('320:true')!.lexSteps;
    const lex640 = stepMeasures.get('640:true')!.lexSteps;
    expect(lex640 / lex320).toBeLessThan(2.05);

    // (H2 — 4.2) Repeated multiline body lines ending in unescaped `"` MUST reuse decoded body chunks in `O(1)`
    //            without re-unescaping prior lines (`unescapedCharCount` grows ~2.0x on 640 -> 1280, NEVER 4x)!
    const reopenCharCounts = new Map<number, number>();
    for (const repLines of [160, 320, 640, 1280] as const) {
      const quotedLinesBody = Array.from({ length: repLines }, (_, i) => `seg${i}"`).join('\n');
      const rawText = [
        r12Header(40),
        '   string "WeChat"',
        '   uint32 0',
        '   string "icon"',
        '   string "Summary 40"',
        `   string "${quotedLinesBody}"`,
        '   array [',
        '   ]',
        '   array [',
        r12Desk,
        '   ]',
        '   int32 100',
        '',
      ].join('\n');
      const out: ParsedDbusNotification[] = [];
      const p = new DbusTextNotifyParser((n) => out.push(n));
      p.push(rawText);
      p.flush();
      expect(out.length).toBe(1);
      expect(out[0]!.body).toBe(quotedLinesBody);
      reopenCharCounts.set(repLines, p.unescapedCharCount);
    }
    expect(reopenCharCounts.get(1280)! / reopenCharCounts.get(640)!).toBeLessThan(2.1);

    // (H2 — 4.3) 1-byte streaming over long single-line payloads MUST search only newly appended chunks (`O(N)` `newlineSearchSpan`)!
    for (const bodyLen of [2048, 8192, 16384] as const) {
      const longBody = 'x'.repeat(bodyLen);
      const longFrameBuf = Buffer.from(r12Frame(50, { body: longBody, hints: [r12Desk] }), 'utf8');
      const wholeOut: ParsedDbusNotification[] = [];
      const wholeP = new DbusTextNotifyParser((n) => wholeOut.push(n));
      wholeP.push(longFrameBuf);
      wholeP.flush();

      const byteOut: ParsedDbusNotification[] = [];
      const byteP = new DbusTextNotifyParser((n) => byteOut.push(n));
      for (let i = 0; i < longFrameBuf.length; i++) {
        byteP.push(longFrameBuf.subarray(i, i + 1));
      }
      byteP.flush();

      expect(wholeOut.length).toBe(1);
      expect(byteOut.length).toBe(1);
      expect(byteOut[0]!.body.length).toBe(bodyLen);
      // 1-byte cumulative newline search span MUST equal whole-stream span (linear `O(N)`, zero re-scanning from offset 0)!
      expect(byteP.newlineSearchSpan).toBe(wholeP.newlineSearchSpan);
    }

    // 6. M2: Narrow match rules (zero `type='method_return'`), all 5 text stream boundaries asserted BEFORE `b.stop()`
    //    with `autoDestroy: false` so `stdout.end()` and `stdout.destroy()` are independently mutation-tested!
    const dHead = [
      'method call time=1797199595.432297 sender=:1.727 -> destination=:1.8 serial=9 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=Notify',
      '   string "WeChat"',
      '   uint32 0',
      '   string ""',
      '   string "Room"',
      '   string "',
    ].join('\n');
    const dTail = '   array [\n   ]\n   array [\n   ]\n   int32 -1\n';
    const dNextHdr =
      'method call time=1797199596.000001 sender=:1.727 -> destination=:1.8 serial=10 path=/org/freedesktop/Notifications; interface=org.freedesktop.Notifications; member=CloseNotification\n';
    for (const boundary of ['header', 'end', 'stdout-close', 'child-close', 'stop'] as const) {
      let seenArgs: string[] = [];
      const proc = Object.assign(new EventEmitter(), {
        stdout: new PassThrough({ autoDestroy: false }),
        stderr: new PassThrough({ autoDestroy: false }),
        kill: () => true,
      });
      const b = new PassiveDbusNotifyBridge({
        env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/fixture' },
        wireMode: 'text',
        spawnImpl: ((_cmd: string, args: string[]) => {
          seenArgs = [...args];
          return proc;
        }) as unknown as SpawnDbusFn,
      });
      const out: string[] = [];
      b.on('notification', (m) => out.push(m.body));
      b.start();
      expect(seenArgs.some((a) => a.includes('method_return'))).toBe(false);
      const frag = `first "quoted" 中文"\n${dTail}`;
      proc.stdout.write(`${dHead}${frag}`);
      await new Promise((r) => setTimeout(r, 35));
      expect(out.length).toBe(0);
      proc.stdout.write(`last line"\n${dTail}`);
      if (boundary === 'header') proc.stdout.write(dNextHdr);
      else if (boundary === 'end') proc.stdout.end();
      else if (boundary === 'stdout-close') proc.stdout.destroy();
      else if (boundary === 'child-close') proc.emit('close', 0);
      else b.stop();
      await new Promise((r) => setImmediate(r));
      // Assert emission BEFORE cleanup `b.stop()` so each individual boundary listener is directly verified!
      expect(out).toEqual([`${frag}last line`]);
      b.stop();
    }

    // `BridgeManager.stop()` MUST persist the final buffered text D-Bus notification to SQLite before resolving!
    const m2MgrDb = new MeridianDatabase(r5Dir, 'm2-mgr-stop.sqlite');
    try {
      m2MgrDb.saveWorkbenchSettings({
        telegramPublicChannels: [],
        whatsappSidecarEnabled: false,
      });
      const proc = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: () => true,
      });
      const m2Mgr = new BridgeManager({
        dataDir: r5Dir,
        env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/fixture' },
        dbusOptions: {
          wireMode: 'text',
          spawnImpl: (() => proc) as unknown as SpawnDbusFn,
        },
        ledger: {
          getWorkbenchSettings: async () => m2MgrDb.getWorkbenchSettings(),
          ingestMessage: async (m) => m2MgrDb.upsertMessage(m),
        },
      });
      await m2Mgr.start();
      proc.stdout.write(`${dHead}Final buffered WeChat note"\n${dTail}`);
      await m2Mgr.stop();
      expect(m2MgrDb.listMessages('wechat').map((m) => m.body)).toEqual([
        'Final buffered WeChat note',
      ]);
    } finally {
      m2MgrDb.close();
    }

    // 7. M5: All 4 combinations of outer/inner `.tgme_header_title` and `.tgme_channel_info_header_title`
    for (const outerCls of ['tgme_header_title', 'tgme_channel_info_header_title'] as const) {
      for (const innerCls of ['tgme_header_title', 'tgme_channel_info_header_title'] as const) {
        const html = `<div class="${outerCls}">Channel<div class="${innerCls}">Nested</div></div><div class="tgme_widget_message" data-post="myfeed/9"><div class="tgme_widget_message_text">own</div></div>`;
        const res = parseTelegramPublicChannelHtml(html, 'myfeed');
        expect(res.map((m) => [m.threadName, m.senderName, m.body])).toEqual([
          ['Channel', 'Channel', 'own'],
        ]);
      }
    }

    // 8. M6: Percent-encoding depths 1..5 for `..`, `\r`, and `/` MUST ALL be rejected without mutating SQLite!
    const depthDb = new MeridianDatabase(r5Dir, 'depth.sqlite');
    try {
      const snap = depthDb.db
        .prepare("SELECT value_json FROM app_settings WHERE key = 'workbench'")
        .get() as { value_json: string } | undefined;
      for (const rawForbidden of ['..', '\r', '/']) {
        let encoded = rawForbidden;
        for (let depth = 1; depth <= 5; depth++) {
          encoded =
            depth === 1 && rawForbidden === '..' ? '%2e%2e' : encodeURIComponent(encoded);
          const candidateUrl = `http://127.0.0.1:29341/base/${encoded}`;
          expect(() => validateWhatsAppSidecarUrl(candidateUrl)).toThrow(
            WhatsAppSidecarSecurityError
          );
          expect(() =>
            depthDb.saveWorkbenchSettings({
              whatsappSidecarEnabled: true,
              whatsappSidecarUrl: candidateUrl,
            })
          ).toThrow(WhatsAppSidecarSecurityError);
          const cur = depthDb.db
            .prepare("SELECT value_json FROM app_settings WHERE key = 'workbench'")
            .get() as { value_json: string } | undefined;
          expect(cur).toEqual(snap);
        }
      }
      expect(redactEndpointForDiagnostic('http://127.0.0.1:29341/base')).toBe(
        'http://127.0.0.1:29341'
      );
      for (const scheme of ['ws', 'http'] as const) {
        for (const rawControl of ['\r', '\n', '\t', ' ', '\u00a0', '\u0001', '\u2028']) {
          for (const badRawUrl of [
            `${scheme}://127.0.0.1:29341/base${rawControl}`,
            `${rawControl}${scheme}://127.0.0.1:29341/base`,
          ]) {
            expect(redactEndpointForDiagnostic(badRawUrl)).toBe('<invalid-url>');
            expect(() => validateWhatsAppSidecarUrl(badRawUrl)).toThrow(/<invalid-url>/);
            expect(() => validateWhatsAppSidecarUrl(badRawUrl)).toThrow(
              WhatsAppSidecarSecurityError
            );
            expect(() =>
              depthDb.saveWorkbenchSettings({
                whatsappSidecarEnabled: true,
                whatsappSidecarUrl: badRawUrl,
              })
            ).toThrow(WhatsAppSidecarSecurityError);
            const cur = depthDb.db
              .prepare("SELECT value_json FROM app_settings WHERE key = 'workbench'")
              .get() as { value_json: string } | undefined;
            expect(cur).toEqual(snap);
          }
        }
      }
    } finally {
      depthDb.close();
    }

    // 9. Telegram Bot API: error-code secret non-leakage + recognized-code static label mapping,
    //    complete protected-header filtering (`Host`, `Content-Type`, `Content-Length`, `Transfer-Encoding`) on BOTH `poll` and `send`,
    //    and `maxRedirects: 5` override rejection against HTTP 302 redirects on BOTH `poll` and `send`!
    const botCreds = {
      mode: 'bot' as const,
      botToken: `123456:${'T'.repeat(32)}`,
      allowedChatId: '723456',
    };
    const botVault = { loadCredentials: () => botCreds } as unknown as TelegramCredentialVault;
    for (const syntheticCode of ['723456', 'REPLY_12', 'ETIMEDOUT']) {
      const makeFailOpts = (): SafeFetchOptions => ({
        lookupImpl: (async () => {
          const e = Object.assign(new Error('network failure fixture'), { code: syntheticCode });
          throw e;
        }) as unknown as SafeFetchOptions['lookupImpl'],
      });
      const pollErr = await pollTelegramBotUpdates(botVault, 0, makeFailOpts()).catch(
        (e: Error) => e.message
      );
      const sendErr = await sendTelegramBotReply(botVault, 'REPLY_12', makeFailOpts()).catch(
        (e: Error) => e.message
      );
      for (const diag of [pollErr, sendErr]) {
        expect(diag).not.toContain('723456');
        expect(diag).not.toContain('REPLY_12');
        expect(diag).not.toContain(botCreds.botToken);
        if (syntheticCode === 'ETIMEDOUT') {
          expect(diag).toContain('(连接超时)');
        } else {
          expect(diag).not.toContain('(');
        }
      }
    }

    const adversarialCallerHeaders = {
      'Content-Type': 'text/plain',
      'content-type': 'text/plain',
      Host: 'evil.test',
      host: 'bad.test',
      'Content-Length': '999',
      'content-length': '400',
      'Transfer-Encoding': 'chunked',
      'tRansfeR-enCoding': 'chunked',
      'X-Request-Id': 'keep-me',
    };

    for (const which of ['poll', 'send'] as const) {
      for (const statusCode of [200, 302] as const) {
        let seenMethod = '';
        let rawHeaderEntries: Array<[string, string]> = [];
        let normalizedHeaders = new Map<string, string>();
        let sentBodyText = '';
        const overrideOpts: SafeFetchOptions = {
          method: which === 'send' ? 'GET' : 'POST',
          body: 'evil-override-body',
          maxRedirects: 5,
          headers: adversarialCallerHeaders,
          lookupImpl: (async () => [
            { address: '149.154.167.220', family: 4 },
          ]) as unknown as SafeFetchOptions['lookupImpl'],
          requestImpl: ((o: import('node:http').RequestOptions, cb: (res: unknown) => void) => {
            seenMethod = String(o.method ?? '');
            rawHeaderEntries = Object.entries(o.headers ?? {}).map(([k, v]) => [k, String(v)]);
            normalizedHeaders = new Map<string, string>();
            for (const [hk, hv] of rawHeaderEntries) {
              normalizedHeaders.set(hk.toLowerCase(), hv);
            }
            const buf: Buffer[] = [];
            return Object.assign(new EventEmitter(), {
              write(c: Buffer | string) {
                buf.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
                return true;
              },
              destroy() {},
              end() {
                sentBodyText = Buffer.concat(buf).toString('utf8');
                queueMicrotask(() =>
                  cb(
                    Object.assign(
                      Readable.from([
                        Buffer.from(
                          JSON.stringify({
                            ok: true,
                            result: which === 'send' ? { message_id: 77 } : [],
                          })
                        ),
                      ]),
                      {
                        statusCode,
                        headers:
                          statusCode === 302 ? { location: 'https://example.org/fixture' } : {},
                      }
                    )
                  )
                );
              },
            });
          }) as never,
        };

        const runPromise =
          which === 'send'
            ? sendTelegramBotReply(botVault, 'Actual reply', overrideOpts)
            : pollTelegramBotUpdates(botVault, 0, overrideOpts);

        if (statusCode === 302) {
          const redirErr = await runPromise.then(
            () => '',
            (e: Error) => e.message
          );
          expect(redirErr).toContain('非预期重定向已拦截');
          expect(redirErr).not.toContain(botCreds.botToken);
        } else {
          await runPromise;
        }

        // Assert NO duplicate case-variant keys (e.g. lowercase `host: 'bad.test'` alongside `Host: 'api.telegram.org'`)
        // survived in raw `o.headers`!
        expect(rawHeaderEntries.length).toBe(normalizedHeaders.size);
        expect(rawHeaderEntries.some(([, v]) => v === 'bad.test' || v === 'evil.test')).toBe(
          false
        );
        expect(normalizedHeaders.get('x-request-id')).toBe('keep-me');
        expect(normalizedHeaders.get('host')).toBe('api.telegram.org');
        expect(normalizedHeaders.has('transfer-encoding')).toBe(false);
        if (which === 'send') {
          expect(seenMethod).toBe('POST');
          expect(normalizedHeaders.get('content-type')).toBe('application/json; charset=utf-8');
          expect(normalizedHeaders.get('content-length')).toBe(
            String(Buffer.byteLength(sentBodyText, 'utf8'))
          );
          expect(JSON.parse(sentBodyText)).toEqual({
            chat_id: '723456',
            text: 'Actual reply',
          });
        } else {
          expect(seenMethod).toBe('GET');
          expect(sentBodyText).toBe('');
          expect(normalizedHeaders.has('content-type')).toBe(false);
          expect(normalizedHeaders.has('content-length')).toBe(false);
        }
      }
    }
  });
});
