import { useStrings, timestamp } from '../i18n/index.js';
import React from 'react';
import type { TelegramVaultStatusPayload } from '../../shared/ipc-contract.js';
import type {
  BridgeHealth,
  MessagePlatform,
  MessageRecord,
  WorkbenchSettings,
} from '../../shared/types.js';
export interface MessagingInboxStageProps {
  drafts: Map<string, string>;
  selectedMessage: MessageRecord | null;
  bridgeHealth: Record<MessagePlatform, BridgeHealth>;
  settings: WorkbenchSettings;
  telegramVault: TelegramVaultStatusPayload;
  isBusy: boolean;
  onToggleCloudConsent: (enabled: boolean) => void;
  onSelfTestDbus: () => void;
  onSyncTelegram: () => void;
  onTriageMessage: (messageId: string) => void;
  onCopyAndFocus: (platform: MessagePlatform, draftText: string) => void;
  onSendTelegramBotReply: (payload: {
    messageId: string;
    expectedChatId: string;
    text: string;
  }) => void;
  onSendWhatsAppReply: (chatId: string, text: string) => void;
  onOpenBridgeSettings: () => void;
}

export const MessagingInboxStage: React.FC<MessagingInboxStageProps> = ({
  drafts,
  selectedMessage,
  bridgeHealth,
  settings,
  telegramVault,
  isBusy,
  onToggleCloudConsent,
  onSelfTestDbus,
  onSyncTelegram,
  onTriageMessage,
  onCopyAndFocus,
  onSendTelegramBotReply,
  onSendWhatsAppReply,
  onOpenBridgeSettings,
}) => {
  const t = useStrings();
  const [_, redraw] = React.useReducer((n) => n + 1, 0);
  const key = selectedMessage?.id ?? '';
  const draftReply = drafts.get(key) ?? selectedMessage?.aiDraftReply ?? '';
  const whatsAppChatId = drafts.get('chat:' + key) ?? String(selectedMessage?.meta.chatId ?? '');
  // non-empty `meta.chatId` AND non-empty `meta.botId` match the vault (`P0-02`)!
  const verifiedTelegramBotChatId =
    selectedMessage?.platform === 'telegram' &&
    selectedMessage.bridgeType === 'telegram_bot_api' &&
    telegramVault.configured &&
    telegramVault.mode === 'bot' &&
    typeof selectedMessage.meta?.chatId === 'string' &&
    selectedMessage.meta.chatId.length > 0 &&
    Boolean(telegramVault.allowedChatId) &&
    selectedMessage.meta.chatId === telegramVault.allowedChatId &&
    typeof selectedMessage.meta?.botId === 'string' &&
    selectedMessage.meta.botId.length > 0 &&
    Boolean(telegramVault.botId) &&
    selectedMessage.meta.botId === telegramVault.botId
      ? telegramVault.allowedChatId
      : null;

  const m = selectedMessage;
  return (
    <div className="reader-scroll" key={key}>
      <article className="reading stack">
        <div className="row">
          <button disabled={isBusy} onClick={onSelfTestDbus}>
            {t.test}
          </button>
          <button disabled={isBusy} onClick={onSyncTelegram}>
            {t.syncTelegram}
          </button>
          <button onClick={onOpenBridgeSettings}>{t.settings}</button>
        </div>
        <div className="row muted">
          {Object.values(bridgeHealth).map((h) => (
            <span key={h.platform}>
              {h.platform === 'wechat'
                ? t.wechat
                : h.platform === 'telegram'
                  ? 'Telegram'
                  : 'WhatsApp'}{' '}
              · {t[h.state]}
            </span>
          ))}
        </div>
        <label>
          <input
            type="checkbox"
            checked={settings.imCloudAiConsent}
            onChange={(e) => onToggleCloudConsent(e.target.checked)}
          />
          {t.cloud}
        </label>
        {m && (
          <>
            <div className="muted">
              {m.threadName} · {timestamp(m.receivedAt, settings.locale ?? 'zh-CN')}
            </div>
            <h2>{m.senderName}</h2>
            <div className="message-text">{m.isRedacted ? t.redacted : m.body}</div>
            <button disabled={isBusy || m.isRedacted} onClick={() => onTriageMessage(m.id)}>
              {m.aiSummary && m.aiLocale !== settings.locale ? t.regenerate : t.digest}
            </button>
            {m.aiSummary && (
              <section>
                {m.aiProvenance === 'dsh_live' ? t.live : t.local}
                <p>{m.aiSummary}</p>
              </section>
            )}
            <label>
              {t.draft}
              <textarea
                data-testid="message-draft"
                rows={5}
                value={draftReply}
                onChange={(e) => {
                  drafts.set(key, e.target.value);
                  redraw();
                }}
              />
            </label>
            <div className="row">
              <button
                className="primary"
                disabled={!draftReply.trim() || isBusy}
                onClick={() => onCopyAndFocus(m.platform, draftReply)}
              >
                {t.copyDraft}
              </button>
              {verifiedTelegramBotChatId && (
                <button
                  disabled={!draftReply.trim() || isBusy}
                  onClick={() =>
                    onSendTelegramBotReply({
                      messageId: m.id,
                      expectedChatId: verifiedTelegramBotChatId,
                      text: draftReply,
                    })
                  }
                >
                  {t.botSend} {verifiedTelegramBotChatId}
                </button>
              )}
              {m.platform === 'whatsapp' && settings.whatsappSidecarEnabled && (
                <>
                  <label>
                    {t.chatId}
                    <input
                      value={whatsAppChatId}
                      onChange={(e) => {
                        drafts.set('chat:' + key, e.target.value);
                        redraw();
                      }}
                    />
                  </label>
                  <button
                    disabled={!draftReply.trim() || !whatsAppChatId.trim() || isBusy}
                    onClick={() => onSendWhatsAppReply(whatsAppChatId, draftReply)}
                  >
                    {t.send}
                  </button>
                </>
              )}
            </div>
          </>
        )}
      </article>
    </div>
  );
};
