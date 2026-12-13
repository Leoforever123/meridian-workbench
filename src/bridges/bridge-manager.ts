import { EventEmitter } from 'node:events';
import type { SafeFetchOptions } from '../core/ssrf-fetcher.js';
import type {
  BridgeHealth,
  MessagePlatform,
  MessageRecord,
  PartitionId,
  WorkbenchSettings,
} from '../shared/types.js';
import {
  copyDraftAndFocusClient,
  type CopyAndFocusResult,
  type ExecFileAsyncFn,
  PassiveDbusNotifyBridge,
  type PassiveDbusNotifyBridgeOptions,
  sendSelfTestDesktopNotification,
} from './dbus-monitor.js';
import {
  fetchTelegramPublicChannelMessages,
  normalizeTelegramChannelHandle,
} from './telegram-adapter.js';
import {
  type LoopbackHttpRequestFn,
  WHATSAPP_SIDECAR_RISK_NOTICE,
  WhatsAppSidecarAdapter,
} from './whatsapp-sidecar.js';

export interface MessageLedgerGateway {
  ingestMessage(input: {
    platform: MessagePlatform;
    bridgeType: string;
    threadName: string;
    senderName: string;
    body: string;
    isRedacted?: boolean;
    receivedAt?: string;
    dedupeKey?: string;
    meta?: Record<string, unknown>;
  }): Promise<{
    record: MessageRecord;
    inserted: boolean;
    unreadCounts?: Record<PartitionId, number>;
  }>;
  getWorkbenchSettings(): Promise<WorkbenchSettings>;
}

export interface BridgeManagerOptions {
  dataDir: string;
  ledger: MessageLedgerGateway;
  dbusOptions?: PassiveDbusNotifyBridgeOptions;
  fetchOptions?: SafeFetchOptions;
  sidecarRequestImpl?: LoopbackHttpRequestFn;
  execFileImpl?: ExecFileAsyncFn;
  writeClipboard?: (text: string) => Promise<void> | void;
  env?: NodeJS.ProcessEnv;
  telegramPollIntervalMs?: number;
  whatsappPollIntervalMs?: number;
}

export class BridgeManager extends EventEmitter {
  readonly dbusBridge: PassiveDbusNotifyBridge;
  readonly whatsappSidecar: WhatsAppSidecarAdapter;

  private started = false;
  private telegramTimer: ReturnType<typeof setInterval> | null = null;
  private whatsappTimer: ReturnType<typeof setInterval> | null = null;
  private readonly pendingIngests = new Set<Promise<void>>();
  private readonly pendingPolls = new Set<Promise<unknown>>();

  private telegramPublicStats = {
    configuredCount: 0,
    capturedCount: 0,
    lastEventAt: null as string | null,
    lastError: null as string | null,
  };

  private whatsappSidecarStats = {
    capturedCount: 0,
    lastEventAt: null as string | null,
  };

  constructor(private readonly options: BridgeManagerOptions) {
    super();
    this.dbusBridge = new PassiveDbusNotifyBridge({
      env: options.env,
      ...options.dbusOptions,
    });
    this.whatsappSidecar = new WhatsAppSidecarAdapter(
      options.dataDir,
      options.sidecarRequestImpl
    );

    this.dbusBridge.on('notification', (msg) => {
      this.enqueueIngest(msg);
    });
    this.dbusBridge.on('health', () => {
      this.emit('health', this.getHealthSnapshot());
    });
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    this.dbusBridge.start();

    const settings = await this.options.ledger.getWorkbenchSettings();
    await this.applySettings(settings);
  }

  async applySettings(settings: WorkbenchSettings): Promise<void> {
    const validHandles = settings.telegramPublicChannels
      .map((c) => normalizeTelegramChannelHandle(c))
      .filter((c): c is string => c !== null);
    this.telegramPublicStats.configuredCount = validHandles.length;

    if (this.telegramTimer) {
      clearInterval(this.telegramTimer);
      this.telegramTimer = null;
    }
    if (this.started && validHandles.length > 0) {
      this.trackPoll(this.syncTelegramChannelsNow(validHandles));
      const intervalMs = Math.max(15_000, this.options.telegramPollIntervalMs ?? 5 * 60_000);
      this.telegramTimer = setInterval(() => {
        if (this.started) {
          this.trackPoll(this.syncTelegramChannelsNow());
        }
      }, intervalMs);
      this.telegramTimer.unref();
    }

    if (this.whatsappTimer) {
      clearInterval(this.whatsappTimer);
      this.whatsappTimer = null;
    }
    try {
      this.whatsappSidecar.configure({
        enabled: settings.whatsappSidecarEnabled,
        url: settings.whatsappSidecarUrl,
      });
    } catch {
      // Security rejection recorded in `whatsappSidecar.getStatus().lastError`
    }

    if (this.started && this.whatsappSidecar.isEnabled()) {
      this.trackPoll(this.pollWhatsAppSidecarOnce().catch(() => undefined));
      const waInterval = Math.max(5_000, this.options.whatsappPollIntervalMs ?? 30_000);
      this.whatsappTimer = setInterval(() => {
        if (this.started) {
          this.trackPoll(this.pollWhatsAppSidecarOnce().catch(() => undefined));
        }
      }, waInterval);
      this.whatsappTimer.unref();
    }

    this.emit('health', this.getHealthSnapshot());
  }

  async syncTelegramChannelsNow(explicitHandles?: string[]): Promise<{
    syncedChannels: number;
    ingestedMessages: number;
    errors: string[];
  }> {
    const settings = explicitHandles
      ? null
      : await this.options.ledger.getWorkbenchSettings();
    const rawList = explicitHandles ?? settings?.telegramPublicChannels ?? [];
    const handles = [
      ...new Set(
        rawList
          .map((h) => normalizeTelegramChannelHandle(h))
          .filter((h): h is string => h !== null)
      ),
    ];
    this.telegramPublicStats.configuredCount = handles.length;

    let syncedChannels = 0;
    let ingestedMessages = 0;
    const errors: string[] = [];

    for (const handle of handles) {
      try {
        const { messages } = await fetchTelegramPublicChannelMessages(
          handle,
          this.options.fetchOptions
        );
        syncedChannels += 1;
        for (const msg of messages) {
          const res = await this.ingestImmediately(msg);
          if (res?.inserted) {
            ingestedMessages += 1;
            this.telegramPublicStats.capturedCount += 1;
            this.telegramPublicStats.lastEventAt = msg.receivedAt;
          } else if (messages.length > 0 && !this.telegramPublicStats.lastEventAt) {
            this.telegramPublicStats.lastEventAt = msg.receivedAt;
          }
        }
      } catch (err) {
        const errMsg = `${handle}: ${err instanceof Error ? err.message : String(err)}`;
        errors.push(errMsg);
      }
    }

    this.telegramPublicStats.lastError = errors.length > 0 ? errors[0]! : null;
    this.emit('health', this.getHealthSnapshot());
    return { syncedChannels, ingestedMessages, errors };
  }

  async pollWhatsAppSidecarOnce(): Promise<number> {
    if (!this.whatsappSidecar.isEnabled()) return 0;
    const messages = await this.whatsappSidecar.pollMessages();
    let insertedCount = 0;
    for (const msg of messages) {
      const res = await this.ingestImmediately(msg);
      if (res?.inserted) {
        insertedCount += 1;
        this.whatsappSidecarStats.capturedCount += 1;
        this.whatsappSidecarStats.lastEventAt = msg.receivedAt;
      }
    }
    this.emit('health', this.getHealthSnapshot());
    return insertedCount;
  }

  async triggerDbusSelfTest(): Promise<{
    dispatched: boolean;
    method: 'gdbus' | 'notify-send' | 'none';
    detail: string;
  }> {
    return sendSelfTestDesktopNotification({
      env: this.options.env,
      execFileImpl: this.options.execFileImpl,
    });
  }

  async copyDraftAndSwitchToApp(
    platform: MessagePlatform,
    draftText: string
  ): Promise<CopyAndFocusResult> {
    return copyDraftAndFocusClient(platform, draftText, {
      writeClipboard: this.options.writeClipboard,
      env: this.options.env,
      execFileImpl: this.options.execFileImpl,
    });
  }

  getHealthSnapshot(): Record<MessagePlatform, BridgeHealth> {
    const wechat = this.dbusBridge.getPlatformHealth('wechat');

    const tgDbus = this.dbusBridge.getPlatformHealth('telegram');
    let telegram: BridgeHealth = tgDbus;
    if (this.telegramPublicStats.configuredCount > 0) {
      const combinedCount = tgDbus.capturedCount + this.telegramPublicStats.capturedCount;
      const lastEventAt =
        [tgDbus.lastEventAt, this.telegramPublicStats.lastEventAt]
          .filter((x): x is string => Boolean(x))
          .sort()
          .pop() ?? null;
      const state =
        tgDbus.state === 'notifications_redacted'
          ? 'notifications_redacted'
          : tgDbus.state === 'active' || !this.telegramPublicStats.lastError
            ? 'active'
            : tgDbus.state;
      telegram = {
        platform: 'telegram',
        bridgeType:
          tgDbus.state === 'active' || tgDbus.state === 'notifications_redacted'
            ? 'dbus_passive+public_web'
            : 'telegram_public_web',
        state,
        detail:
          tgDbus.state === 'notifications_redacted'
            ? tgDbus.detail
            : this.telegramPublicStats.lastError
              ? `公开频道拉取异常 (${this.telegramPublicStats.lastError})；D-Bus: ${tgDbus.state}`
              : `已接入 ${this.telegramPublicStats.configuredCount} 个公开频道 Web 源 · D-Bus 状态: ${tgDbus.state}`,
        capturedCount: combinedCount,
        lastEventAt,
      };
    }

    const waDbus = this.dbusBridge.getPlatformHealth('whatsapp');
    const sidecarStatus = this.whatsappSidecar.getStatus();
    let whatsapp: BridgeHealth;
    if (!sidecarStatus.enabled) {
      whatsapp = sidecarStatus.lastError
        ? {
            ...waDbus,
            detail: `${waDbus.detail}（Sidecar 安全拦截: ${sidecarStatus.lastError}）`,
          }
        : {
            ...waDbus,
            detail: `${waDbus.detail}（可选 whatsmeow 127.0.0.1 sidecar 默认关闭）`,
          };
    } else {
      const combinedCount = waDbus.capturedCount + this.whatsappSidecarStats.capturedCount;
      const lastEventAt =
        [waDbus.lastEventAt, this.whatsappSidecarStats.lastEventAt]
          .filter((x): x is string => Boolean(x))
          .sort()
          .pop() ?? null;
      whatsapp = {
        platform: 'whatsapp',
        bridgeType: 'dbus_passive+whatsmeow_sidecar',
        state: sidecarStatus.lastError
          ? 'auth_required'
          : waDbus.state === 'notifications_redacted'
            ? 'notifications_redacted'
            : 'active',
        detail: sidecarStatus.lastError
          ? `Sidecar 异常: ${sidecarStatus.lastError} | ${WHATSAPP_SIDECAR_RISK_NOTICE}`
          : `127.0.0.1 Bearer sidecar 已连接 (${sidecarStatus.endpoint}) · ${WHATSAPP_SIDECAR_RISK_NOTICE}`,
        capturedCount: combinedCount,
        lastEventAt,
      };
    }

    return { wechat, telegram, whatsapp };
  }

  async flush(): Promise<void> {
    if (this.pendingPolls.size > 0) {
      await Promise.allSettled([...this.pendingPolls]);
    }
    if (this.pendingIngests.size > 0) {
      await Promise.allSettled([...this.pendingIngests]);
    }
  }

  private trackPoll(promise: Promise<unknown>): void {
    this.pendingPolls.add(promise);
    void promise.finally(() => {
      this.pendingPolls.delete(promise);
    });
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.telegramTimer) {
      clearInterval(this.telegramTimer);
      this.telegramTimer = null;
    }
    if (this.whatsappTimer) {
      clearInterval(this.whatsappTimer);
      this.whatsappTimer = null;
    }
    this.dbusBridge.stop();
    this.whatsappSidecar.configure({ enabled: false, url: '' });
    await this.flush();
  }

  private enqueueIngest(
    msg: Parameters<MessageLedgerGateway['ingestMessage']>[0]
  ): void {
    const task = this.ingestImmediately(msg).then(() => undefined);
    this.pendingIngests.add(task);
    void task.finally(() => {
      this.pendingIngests.delete(task);
    });
  }

  private async ingestImmediately(
    msg: Parameters<MessageLedgerGateway['ingestMessage']>[0]
  ): Promise<{
    record: MessageRecord;
    inserted: boolean;
    unreadCounts?: Record<PartitionId, number>;
  } | null> {
    try {
      // Strictly local SQLite persistence ONLY — NEVER triggers cloud `dsh` on arrival!
      const res = await this.options.ledger.ingestMessage(msg);
      if (res.inserted) {
        this.emit('message', res);
      }
      return res;
    } catch (err) {
      this.emit('ingest_error', err);
      return null;
    }
  }
}
