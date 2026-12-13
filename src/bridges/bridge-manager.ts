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
  private lifecycleEpoch = 0;
  private settingsEpoch = 0;
  private telegramTimer: ReturnType<typeof setInterval> | null = null;
  private whatsappTimer: ReturnType<typeof setInterval> | null = null;
  private readonly pendingIngests = new Set<Promise<void>>();
  private readonly pendingPolls = new Set<Promise<void>>();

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
      if (!this.started) return;
      this.enqueueIngest(msg, this.lifecycleEpoch);
    });
    this.dbusBridge.on('health', () => {
      this.emit('health', this.getHealthSnapshot());
    });
    this.whatsappSidecar.on('message', (msg) => {
      if (!this.started || !this.whatsappSidecar.isEnabled()) return;
      const expectedEpoch = this.lifecycleEpoch;
      const expectedSettingsEpoch = this.settingsEpoch;
      const expectedSidecarGen = this.whatsappSidecar.getGeneration();
      this.enqueueIngest(
        msg,
        expectedEpoch,
        () => {
          this.whatsappSidecarStats.capturedCount += 1;
          this.whatsappSidecarStats.lastEventAt = msg.receivedAt;
        },
        () =>
          this.settingsEpoch === expectedSettingsEpoch &&
          this.whatsappSidecar.isEnabled() &&
          this.whatsappSidecar.getGeneration() === expectedSidecarGen
      );
    });
    this.whatsappSidecar.on('auth_changed', () => {
      this.emit('health', this.getHealthSnapshot());
    });
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const epoch = ++this.lifecycleEpoch;
    const sEpoch = ++this.settingsEpoch;

    this.dbusBridge.start();

    return this.runTrackedPoll(async () => {
      let settings: WorkbenchSettings;
      try {
        settings = await this.options.ledger.getWorkbenchSettings();
      } catch (err) {
        if (this.started && this.lifecycleEpoch === epoch && this.settingsEpoch === sEpoch) {
          this.emit('poll_error', err);
        }
        return;
      }
      // If `applySettings()` or `stop()` ran while startup settings read was pending, discard stale startup settings!
      if (!this.started || this.lifecycleEpoch !== epoch || this.settingsEpoch !== sEpoch) {
        return;
      }
      await this.applySettingsInternal(settings, epoch, sEpoch);
    });
  }

  async applySettings(settings: WorkbenchSettings): Promise<void> {
    const epoch = this.lifecycleEpoch;
    const sEpoch = ++this.settingsEpoch;
    return this.runTrackedPoll(() => this.applySettingsInternal(settings, epoch, sEpoch));
  }

  private async applySettingsInternal(
    settings: WorkbenchSettings,
    epoch: number,
    sEpoch: number
  ): Promise<void> {
    if (this.lifecycleEpoch !== epoch || this.settingsEpoch !== sEpoch) return;

    const validHandles = settings.telegramPublicChannels
      .map((c) => normalizeTelegramChannelHandle(c))
      .filter((c): c is string => c !== null);
    this.telegramPublicStats.configuredCount = validHandles.length;

    if (this.telegramTimer) {
      clearInterval(this.telegramTimer);
      this.telegramTimer = null;
    }
    if (
      this.started &&
      this.lifecycleEpoch === epoch &&
      this.settingsEpoch === sEpoch &&
      validHandles.length > 0
    ) {
      this.scheduleBackgroundPoll(() => this.syncTelegramChannelsNow(validHandles));
      const intervalMs = Math.max(15_000, this.options.telegramPollIntervalMs ?? 5 * 60_000);
      this.telegramTimer = setInterval(() => {
        if (this.started && this.lifecycleEpoch === epoch && this.settingsEpoch === sEpoch) {
          this.scheduleBackgroundPoll(() => this.syncTelegramChannelsNow());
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
      if (!this.started && this.whatsappSidecar.isEnabled()) {
        this.whatsappSidecar.configure({ enabled: false, url: '' });
      }
    } catch {
      // Security rejection recorded in `whatsappSidecar.getStatus().lastError`
    }

    if (
      this.started &&
      this.lifecycleEpoch === epoch &&
      this.settingsEpoch === sEpoch &&
      this.whatsappSidecar.isEnabled()
    ) {
      this.scheduleBackgroundPoll(() => this.pollWhatsAppSidecarOnce());
      const waInterval = Math.max(5_000, this.options.whatsappPollIntervalMs ?? 30_000);
      this.whatsappTimer = setInterval(() => {
        if (this.started && this.lifecycleEpoch === epoch && this.settingsEpoch === sEpoch) {
          this.scheduleBackgroundPoll(() => this.pollWhatsAppSidecarOnce());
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
    const epoch = this.lifecycleEpoch;
    const sEpoch = this.settingsEpoch;
    const isStillCurrent = () =>
      this.started &&
      this.lifecycleEpoch === epoch &&
      this.settingsEpoch === sEpoch;

    return this.runTrackedPoll(async () => {
      if (!isStillCurrent()) {
        return { syncedChannels: 0, ingestedMessages: 0, errors: [] };
      }

      const settings = explicitHandles
        ? null
        : await this.options.ledger.getWorkbenchSettings();
      if (!isStillCurrent()) {
        return { syncedChannels: 0, ingestedMessages: 0, errors: [] };
      }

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
        if (!isStillCurrent()) break;
        try {
          const { messages } = await fetchTelegramPublicChannelMessages(
            handle,
            this.options.fetchOptions
          );
          if (!isStillCurrent()) break;
          syncedChannels += 1;
          for (const msg of messages) {
            if (!isStillCurrent()) break;
            const res = await this.ingestImmediately(msg, epoch, isStillCurrent);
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

      if (isStillCurrent()) {
        this.telegramPublicStats.lastError = errors.length > 0 ? errors[0]! : null;
        this.emit('health', this.getHealthSnapshot());
      }
      return { syncedChannels, ingestedMessages, errors };
    });
  }

  async pollWhatsAppSidecarOnce(): Promise<number> {
    const epoch = this.lifecycleEpoch;
    const sEpoch = this.settingsEpoch;
    const sidecarGen = this.whatsappSidecar.getGeneration();
    const isSidecarCurrent = () =>
      this.started &&
      this.lifecycleEpoch === epoch &&
      this.settingsEpoch === sEpoch &&
      this.whatsappSidecar.isEnabled() &&
      this.whatsappSidecar.getGeneration() === sidecarGen;

    return this.runTrackedPoll(async () => {
      if (!isSidecarCurrent()) {
        return 0;
      }
      const status = this.whatsappSidecar.getStatus();
      if (status.protocol === 'ws:') {
        if (!status.wsConnected) {
          try {
            await this.whatsappSidecar.connectLoopbackWebSocket();
          } catch (err) {
            if (this.started && this.lifecycleEpoch === epoch && this.settingsEpoch === sEpoch) {
              this.emit('health', this.getHealthSnapshot());
            }
            throw err;
          }
        }
        if (this.started && this.lifecycleEpoch === epoch && this.settingsEpoch === sEpoch) {
          this.emit('health', this.getHealthSnapshot());
        }
        return 0;
      }

      let messages;
      try {
        messages = await this.whatsappSidecar.pollMessages();
      } catch (err) {
        if (isSidecarCurrent() || (this.started && this.lifecycleEpoch === epoch && this.settingsEpoch === sEpoch)) {
          this.emit('health', this.getHealthSnapshot());
        }
        throw err;
      }
      if (!isSidecarCurrent()) {
        return 0;
      }

      let insertedCount = 0;
      for (const msg of messages) {
        if (!isSidecarCurrent()) break;
        const res = await this.ingestImmediately(msg, epoch, isSidecarCurrent);
        if (res?.inserted) {
          insertedCount += 1;
          this.whatsappSidecarStats.capturedCount += 1;
          this.whatsappSidecarStats.lastEventAt = msg.receivedAt;
        }
      }
      if (isSidecarCurrent()) {
        this.emit('health', this.getHealthSnapshot());
      }
      return insertedCount;
    });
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
    if (this.StartedOrConfiguredTelegram()) {
      const combinedCount = tgDbus.capturedCount + this.telegramPublicStats.capturedCount;
      const lastEventAt =
        [tgDbus.lastEventAt, this.telegramPublicStats.lastEventAt]
          .filter((x): x is string => Boolean(x))
          .sort()
          .pop() ?? null;
      const state = !this.started
        ? 'disabled'
        : tgDbus.state === 'notifications_redacted'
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
        detail: !this.started
          ? 'Telegram 桥接已停止'
          : tgDbus.state === 'notifications_redacted'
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
      const isSidecarHealthy = sidecarStatus.authenticated && !sidecarStatus.lastError;
      whatsapp = {
        platform: 'whatsapp',
        bridgeType: 'dbus_passive+whatsmeow_sidecar',
        state: !this.started
          ? 'disabled'
          : !isSidecarHealthy
            ? 'auth_required'
            : waDbus.state === 'notifications_redacted'
              ? 'notifications_redacted'
              : 'active',
        detail: !isSidecarHealthy
          ? `Sidecar 待认证/异常: ${
              sidecarStatus.lastError ?? '等待 whatsmeow 本地鉴权确认'
            } | ${WHATSAPP_SIDECAR_RISK_NOTICE}`
          : `127.0.0.1 Bearer sidecar 已认证 (${sidecarStatus.endpoint}) · ${WHATSAPP_SIDECAR_RISK_NOTICE}`,
        capturedCount: combinedCount,
        lastEventAt,
      };
    }

    return { wechat, telegram, whatsapp };
  }

  private StartedOrConfiguredTelegram(): boolean {
    return this.telegramPublicStats.configuredCount > 0;
  }

  async flush(): Promise<void> {
    while (this.pendingPolls.size > 0 || this.pendingIngests.size > 0) {
      const polls = [...this.pendingPolls];
      const ingests = [...this.pendingIngests];
      await Promise.allSettled([...polls, ...ingests]);
    }
  }

  async stop(): Promise<void> {
    if (this.telegramTimer) {
      clearInterval(this.telegramTimer);
      this.telegramTimer = null;
    }
    if (this.whatsappTimer) {
      clearInterval(this.whatsappTimer);
      this.whatsappTimer = null;
    }
    // Flush any already-buffered text D-Bus notification synchronously into pendingIngests BEFORE flipping `started = false`
    this.dbusBridge.stop();
    this.started = false;
    this.lifecycleEpoch += 1;
    this.settingsEpoch += 1;
    this.whatsappSidecar.configure({ enabled: false, url: '' });
    await this.flush();
    this.emit('health', this.getHealthSnapshot());
  }

  private runTrackedPoll<T>(fn: () => Promise<T>): Promise<T> {
    const rawPromise = fn();
    // Derived settlement marker NEVER rejects, preventing unhandled promise rejections!
    const marker = rawPromise.then(
      () => undefined,
      () => undefined
    );
    this.pendingPolls.add(marker);
    void marker.then(() => {
      this.pendingPolls.delete(marker);
    });
    return rawPromise;
  }

  private scheduleBackgroundPoll(fn: () => Promise<unknown>): void {
    const scheduledEpoch = this.lifecycleEpoch;
    const scheduledSettingsEpoch = this.settingsEpoch;
    void fn().catch((err) => {
      if (
        this.started &&
        this.lifecycleEpoch === scheduledEpoch &&
        this.settingsEpoch === scheduledSettingsEpoch
      ) {
        this.emit('poll_error', err);
      }
    });
  }

  private enqueueIngest(
    msg: Parameters<MessageLedgerGateway['ingestMessage']>[0],
    epoch: number,
    onInserted?: () => void,
    extraPredicate?: () => boolean
  ): void {
    const marker = this.ingestImmediately(msg, epoch, extraPredicate)
      .then((res) => {
        if (res?.inserted) onInserted?.();
      })
      .catch(() => undefined);
    this.pendingIngests.add(marker);
    void marker.then(() => {
      this.pendingIngests.delete(marker);
    });
  }

  private async ingestImmediately(
    msg: Parameters<MessageLedgerGateway['ingestMessage']>[0],
    epoch: number,
    extraPredicate?: () => boolean
  ): Promise<{
    record: MessageRecord;
    inserted: boolean;
    unreadCounts?: Record<PartitionId, number>;
  } | null> {
    if (
      !this.started ||
      this.lifecycleEpoch !== epoch ||
      (extraPredicate && !extraPredicate())
    ) {
      return null;
    }
    try {
      // Strictly local SQLite persistence ONLY — NEVER triggers cloud `dsh` on arrival!
      const res = await this.options.ledger.ingestMessage(msg);
      if (
        res.inserted &&
        this.started &&
        this.lifecycleEpoch === epoch &&
        (!extraPredicate || extraPredicate())
      ) {
        this.emit('message', res);
      }
      return res;
    } catch (err) {
      this.emit('ingest_error', err);
      return null;
    }
  }
}
