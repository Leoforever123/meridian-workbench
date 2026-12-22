import type { MessagePlatform, MessageRecord } from './types.js';

export interface MessageThread {
  key: string;
  platform: MessagePlatform;
  threadName: string;
  isGroup: boolean;
  messages: MessageRecord[];
  latestMessage: MessageRecord;
  latestAt: string;
  unreadCount: number;
  participants: string[];
}

type Conversation = Pick<
  MessageRecord,
  'platform' | 'bridgeType' | 'threadName' | 'senderName' | 'bridgeSourceId'
> & {
  id?: string;
  dedupeKey?: string;
  meta?: MessageRecord['meta'];
};

function identity(value: unknown) {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
}

export function isWhatsAppBridge(type: string) {
  return type === 'whatsapp_sidecar' || type === 'whatsmeow_sidecar';
}

export const whatsAppMismatch = 'WhatsApp chat, account or endpoint mismatch or unverified';

export function hasWhatsAppChatConflict(m: Conversation) {
  const meta = m.meta;
  return (
    m.platform === 'whatsapp' &&
    !!meta?.chatId &&
    !!meta.remoteJid &&
    identity(meta.chatId) !== identity(meta.remoteJid)
  );
}

export function remoteChatId(m: Conversation) {
  if (hasWhatsAppChatConflict(m)) return '';
  return identity(m.meta?.chatId) || identity(m.meta?.remoteJid);
}

export function whatsAppAccount(meta: MessageRecord['meta']) {
  const id = identity(meta.accountId);
  const alternate = identity(meta.whatsappAccount);
  return id && alternate && id !== alternate ? '' : id || alternate;
}

// Only a stored inbound sidecar event can authorize a direct reply.
export function whatsAppReplyTarget(m: MessageRecord) {
  const { meta } = m;
  if (m.platform !== 'whatsapp' || !isWhatsAppBridge(m.bridgeType) || meta.direction === 'outgoing')
    return null;
  const chatId = remoteChatId(m);
  const accountId = whatsAppAccount(meta);
  const sidecarEndpoint = meta.sidecarEndpoint;
  if (!chatId || !accountId || typeof sidecarEndpoint !== 'string' || !sidecarEndpoint) return null;
  return { chatId, accountId, sidecarEndpoint };
}

// Keep opaque remote IDs case-sensitive. Names are a last resort within a
// single bridge and account, never evidence of a direct reply destination.
export function threadKey(m: Conversation): string {
  const meta = m.meta ?? {};
  const conflict = hasWhatsAppChatConflict(m);
  // A copied reply can follow its isolated message, never a stale verified key.
  if (
    m.bridgeType === 'local_reply' &&
    m.bridgeSourceId?.startsWith(m.platform + ':') &&
    (!conflict || /:conflict:[^:]+$/.test(m.bridgeSourceId))
  )
    return m.bridgeSourceId;
  const bridge = isWhatsAppBridge(m.bridgeType) ? 'whatsapp_sidecar' : m.bridgeType;
  const whatsapp = m.platform === 'whatsapp';
  const account = whatsapp ? whatsAppAccount(meta) : identity(meta.accountId);
  const parts = [m.platform, bridge, account, identity(meta.botId)];
  if (whatsapp && meta.sidecarEndpoint) parts.push(identity(meta.sidecarEndpoint));
  const prefix = parts.map(encodeURIComponent).join(':') + ':';
  if (conflict) return prefix + 'conflict:' + encodeURIComponent(m.id || m.dedupeKey || m.threadName);
  const remote = remoteChatId(m) || (!whatsapp && identity(meta.channelHandle));
  if (remote) return prefix + 'chat:' + encodeURIComponent(remote);
  if (m.bridgeSourceId?.startsWith(prefix)) return m.bridgeSourceId;
  return (
    prefix +
    (m.bridgeSourceId
      ? 'source:' + encodeURIComponent(m.bridgeSourceId)
      : 'name:' + encodeURIComponent((m.threadName || m.senderName).trim()))
  );
}

function chronological(a: MessageRecord, b: MessageRecord) {
  return Date.parse(a.receivedAt) - Date.parse(b.receivedAt) || (a.seq ?? 0) - (b.seq ?? 0);
}

export function groupMessageThreads(messages: MessageRecord[]): MessageThread[] {
  const buckets = new Map<string, MessageRecord[]>();
  for (const m of messages) {
    const key = threadKey(m);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key)!.push(m);
  }
  return Array.from(buckets, ([key, list]) => {
    list.sort(chronological);
    const latestMessage = list.at(-1)!;
    const incoming = list.filter((m) => m.meta.direction !== 'outgoing');
    const participants = [...new Set(incoming.map((m) => m.senderName))];
    return {
      key,
      platform: latestMessage.platform,
      threadName: latestMessage.threadName || latestMessage.senderName,
      isGroup:
        participants.length > 1 ||
        list.some((m) => m.meta.isGroup === true) ||
        incoming.some((m) => m.senderName !== m.threadName),
      messages: list,
      latestMessage,
      latestAt: latestMessage.receivedAt,
      unreadCount: list.reduce(
        (n, m) =>
          n + (m.earlierUnread ?? 0) + Number(m.isUnread && m.meta.direction !== 'outgoing'),
        0
      ),
      participants,
    };
  }).sort((a, b) => chronological(b.latestMessage, a.latestMessage));
}
