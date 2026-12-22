import React from 'react';
import { Copy, RefreshCw, Send, Sparkles, Users } from 'lucide-react';
import { Language, useStrings, timestamp, type Strings } from '../i18n/index.js';
import {
  isWhatsAppBridge,
  remoteChatId,
  threadKey,
  whatsAppReplyTarget,
  type MessageThread,
} from '../../shared/messages.js';
import type { TelegramVaultStatusPayload } from '../../shared/ipc-contract.js';
import type {
  BridgeHealth,
  MessagePlatform,
  MessageRecord,
  WorkbenchSettings,
} from '../../shared/types.js';

function Avatar({ thread }: { thread: MessageThread }) {
  return (
    <span className="thread-avatar" aria-hidden>
      {thread.isGroup ? <Users /> : Array.from(thread.threadName)[0]}
    </span>
  );
}

function bridgeLabel(type: string, t: Strings) {
  if (type === 'telegram_public_channel' || type === 'telegram_public_web') return t.publicChannel;
  if (type === 'telegram_bot_api') return t.botDirect;
  if (isWhatsAppBridge(type)) return t.localBridge;
  if (type === 'dbus_passive') return t.desktopAlerts;
  return '';
}

export function ThreadRow({
  thread,
  active,
  onSelect,
  cardRef,
}: {
  thread: MessageThread;
  active: boolean;
  onSelect: () => void;
  cardRef: React.Ref<HTMLButtonElement>;
}) {
  const t = useStrings();
  const locale = React.useContext(Language);
  const m = thread.latestMessage;
  const by = m.meta.direction === 'outgoing' ? t.you : thread.isGroup ? m.senderName : '';
  return (
    <button
      className="stream-card thread-row"
      data-testid={'thread-' + thread.key}
      aria-pressed={active}
      onClick={onSelect}
      ref={cardRef}
    >
      <Avatar thread={thread} />
      <span className="thread-lines" data-testid={'message-' + m.id}>
        <span>
          <strong>{thread.threadName}</strong>
          <small className="thread-platform">
            {thread.platform === 'wechat' ? t.wechat : thread.platform === 'telegram' ? 'TG' : 'WA'}
          </small>
          <time dateTime={thread.latestAt}>{timestamp(thread.latestAt, locale)}</time>
        </span>
        <span>
          <span className="thread-preview">
            {by && by + (locale === 'zh-CN' ? '：' : ': ')}
            {m.isRedacted ? t.redacted : m.body}
          </span>
          {thread.unreadCount > 0 && <b className="count-chip">{thread.unreadCount}</b>}
        </span>
      </span>
    </button>
  );
}

export interface ReplyDraft {
  text: string;
  target: MessageRecord;
}

interface Props {
  drafts: Map<string, ReplyDraft>;
  thread: MessageThread | null;
  bridgeHealth: Record<MessagePlatform, BridgeHealth>;
  settings: WorkbenchSettings;
  telegramVault: TelegramVaultStatusPayload;
  onOpenBridgeSettings: () => void;
  onSync: (platform: MessagePlatform) => Promise<void>;
  onTriageMessage: (id: string, thread?: boolean) => Promise<MessageRecord | null>;
  onReply: (
    message: MessageRecord,
    text: string,
    route: 'copy' | 'telegram' | 'whatsapp',
    chatId: string
  ) => Promise<boolean>;
}

function Timeline({ thread }: { thread: MessageThread }) {
  const t = useStrings(),
    locale = React.useContext(Language);
  const timeline = React.useRef<HTMLDivElement>(null);
  const triaged = thread.messages.findLast((m) => !!m.aiSummary);
  React.useLayoutEffect(() => {
    const el = timeline.current;
    if (el)
      el.scrollTo?.({
        top: el.scrollHeight,
        behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
          ? 'instant'
          : 'smooth',
      });
  }, [thread.key, thread.latestMessage.id, triaged?.id]);
  const today = new Date(),
    yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  const date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' });
  const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' });
  return (
    <div className="chat-timeline" ref={timeline} role="log" aria-label={thread.threadName}>
      {thread.messages.map((m, i) => {
        const stamp = new Date(m.receivedAt);
        const day = stamp.toDateString();
        const newDay = !i || day !== new Date(thread.messages[i - 1].receivedAt).toDateString();
        const out = m.meta.direction === 'outgoing';
        const status =
          m.meta.delivery === 'copied_to_client'
            ? t.copiedToClient
            : m.meta.delivery === 'submitted'
              ? t.submitted
              : t.sent;
        return (
          <React.Fragment key={m.id}>
            {newDay && (
              <time className="chat-date">
                {day === today.toDateString()
                  ? t.today
                  : day === yesterday.toDateString()
                    ? t.yesterday
                    : date.format(stamp)}
              </time>
            )}
            <div className={'chat-entry' + (out ? ' outgoing' : '')} data-testid={'bubble-' + m.id}>
              {!out && thread.isGroup && <strong>{m.senderName}</strong>}
              <div className="message-text">{m.isRedacted ? t.redacted : m.body}</div>
              <small>
                <time dateTime={m.receivedAt}>{time.format(stamp)}</time>
                {out && ' · ' + status}
              </small>
              {m === triaged && !m.isRedacted && (
                <details open className="chat-summary">
                  <summary>
                    <Sparkles /> {m.aiProvenance === 'dsh_live' ? t.live : t.local}
                  </summary>
                  <p>{m.aiSummary}</p>
                </details>
              )}
            </div>
          </React.Fragment>
        );
      })}
    </div>
  );
}

export function MessagingInboxStage({
  thread,
  drafts,
  bridgeHealth,
  settings,
  telegramVault,
  onSync,
  onTriageMessage,
  onReply,
  onOpenBridgeSettings,
}: Props) {
  const t = useStrings();
  const [, redraw] = React.useReducer((n) => n + 1, 0);
  const [busy, setBusy] = React.useState(false);
  const lock = React.useRef(false);
  async function run(job: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      await job();
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  if (!thread)
    return (
      <div className="inbox-empty stack">
        <p>{t.nothing}</p>
        <div className="row">
          <button onClick={onOpenBridgeSettings}>{t.bridges}</button>
          <button disabled={busy} onClick={() => void run(() => onSync('telegram'))}>
            <RefreshCw />
            {t.syncTelegram}
          </button>
          {settings.whatsappSidecarEnabled && (
            <button disabled={busy} onClick={() => void run(() => onSync('whatsapp'))}>
              <RefreshCw />
              WhatsApp
            </button>
          )}
        </div>
      </div>
    );
  const { platform, threadName, messages, key: conversationKey } = thread;
  const incoming = messages.findLast((m) => m.meta.direction !== 'outgoing');
  // Name-only and conflicting alerts must never inherit a verified draft target.
  const isolated = platform === 'whatsapp' && incoming && !remoteChatId(incoming);
  const key = isolated ? 'message:' + incoming.id : conversationKey;
  const saved = drafts.get(key);
  const target = isolated ? incoming : saved?.target ?? incoming ?? thread.latestMessage;
  const draft = saved?.text ?? '';
  const recordedChat = remoteChatId(target);
  const summaryTarget = messages.findLast((m) => !m.isRedacted);
  // P0-02: never infer a verified bot destination from the thread name or local echoes.
  const bot =
    platform === 'telegram' &&
    target.bridgeType === 'telegram_bot_api' &&
    telegramVault.configured &&
    telegramVault.mode === 'bot' &&
    !!recordedChat &&
    recordedChat === telegramVault.allowedChatId &&
    !!telegramVault.botId &&
    target.meta.botId === telegramVault.botId;
  const waTarget = whatsAppReplyTarget(target);
  const wa =
    !!waTarget &&
    settings.whatsappSidecarEnabled &&
    waTarget.sidecarEndpoint === settings.whatsappSidecarUrl;
  const direct = bot || wa;
  const name = platform === 'wechat' ? t.wechat : platform === 'telegram' ? 'Telegram' : 'WhatsApp';
  const bridge = bridgeLabel((incoming ?? target).bridgeType, t);
  const health = bridgeHealth[platform];
  const note = bot
    ? t.telegramNote
    : wa
      ? t.whatsappNote
      : platform === 'wechat'
        ? t.wechatNote
        : platform === 'whatsapp'
          ? t.whatsappCopyOnly
          : t.telegramCopyOnly;
  const copy = platform === 'wechat' ? t.copyWechat : t.copyBack.replace('{app}', name);
  const canSend = !!draft.trim() && !busy;
  const setDraft = (value: string, replyTo = target) => {
    if (value) drafts.set(key, { text: value, target: replyTo });
    else drafts.delete(key);
    redraw();
  };
  function send(copyOnly = false) {
    if (!canSend) return;
    void run(async () => {
      const ok = await onReply(
        target,
        draft,
        copyOnly || !direct ? 'copy' : bot ? 'telegram' : 'whatsapp',
        recordedChat
      );
      if (ok && drafts.get(key) === saved) {
        drafts.delete(key);
        redraw();
      }
    });
  }
  function triage(fill: boolean) {
    const anchor = fill ? incoming : summaryTarget;
    if (!anchor || anchor.isRedacted) return;
    void run(async () => {
      const result = await onTriageMessage(anchor.id, !fill);
      if (
        fill &&
        result?.aiDraftReply &&
        result.id === anchor.id &&
        threadKey(result) === conversationKey &&
        drafts.get(key) === saved
      )
        setDraft(result.aiDraftReply, anchor);
    });
  }
  return (
    <article className="chat-stage">
      <header className="chat-header row">
        <Avatar thread={thread} />
        <div className="chat-name">
          <strong>{threadName}</strong>
          <small>
            {direct && recordedChat && recordedChat + ' · '}
            {name} · {bridge && bridge + ' · '}
            {messages.length === 1 ? t.oneMessage : t.chatCount.replace('{n}', String(messages.length))}
          </small>
        </div>
        <div className="row push">
          <button disabled={busy || !summaryTarget} onClick={() => triage(false)}>
            <Sparkles />
            {t.summarizeChat}
          </button>
          {platform !== 'wechat' && (
            <button disabled={busy} onClick={() => void run(() => onSync(platform))}>
              <RefreshCw />
              {t.chatSync}
            </button>
          )}
          <button
            data-testid="bridge-settings"
            title={t.bridgeStatus}
            aria-label={t.bridgeStatus + ' · ' + t[health.state]}
            onClick={onOpenBridgeSettings}
          >
            <i className={'status-dot ' + health.state} />
            {t[health.state]}
          </button>
        </div>
      </header>
      <Timeline thread={thread} />
      <div className="chat-composer">
        <div className="composer-box">
          <textarea
            key={key}
            data-testid="message-draft"
            aria-label={t.draft}
            rows={2}
            maxLength={direct ? 4096 : 16000}
            placeholder={t.replyTo.replace('{name}', threadName)}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229)
                return;
              e.preventDefault();
              send();
            }}
          />
          <div className="row">
            <button
              className="draft-ai"
              disabled={busy || !incoming || incoming.isRedacted}
              onClick={() => triage(true)}
            >
              <Sparkles />
              {t.draftAi}
            </button>
            <small>{note}</small>
            <div className="row push">
              {direct && (
                <button disabled={busy || !draft.trim()} onClick={() => send(true)}>
                  {copy}
                </button>
              )}
              <button
                data-testid="reply-primary"
                className="primary"
                disabled={!canSend}
                onClick={() => send()}
                title={bot ? t.botSend + ' ' + recordedChat : note}
              >
                {direct ? <Send /> : <Copy />}
                {direct ? t.send : copy}
              </button>
            </div>
          </div>
        </div>
      </div>
    </article>
  );
}
