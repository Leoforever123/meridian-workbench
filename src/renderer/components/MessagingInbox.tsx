import {
  AlertTriangle,
  BellRing,
  Copy,
  RefreshCw,
  Send,
  Shield,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import React from 'react';
import type { TelegramVaultStatusPayload } from '../../shared/ipc-contract.js';
import type {
  BridgeHealth,
  MessagePlatform,
  MessageRecord,
  WorkbenchSettings,
} from '../../shared/types.js';
import {
  describeAiProvenance,
  describeBridgeState,
  formatShortTimestamp,
} from '../meridian-api.js';

export interface MessagingInboxStageProps {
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

const PLATFORM_TITLES: Record<MessagePlatform, string> = {
  wechat: 'WeChat · OS D-Bus 被动通知监听',
  telegram: 'Telegram (纸飞机) · 公开频道 + 密钥环保险箱',
  whatsapp: 'WhatsApp · D-Bus 被动监听 + 可选本地 Sidecar',
};

export const MessagingInboxStage: React.FC<MessagingInboxStageProps> = ({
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
  const [draftReply, setDraftReply] = React.useState('');
  const [whatsAppChatId, setWhatsAppChatId] = React.useState('');

  React.useEffect(() => {
    setDraftReply(selectedMessage?.aiDraftReply ?? '');
    const rawMetaChat =
      typeof selectedMessage?.meta?.chatId === 'string' ? selectedMessage.meta.chatId : '';
    setWhatsAppChatId(rawMetaChat);
  }, [selectedMessage?.id, selectedMessage?.aiDraftReply, selectedMessage?.meta]);

  // Direct Telegram Bot sending is permitted ONLY for bot-originated messages whose recorded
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

  return (
    <div className="reader-scroll">
      <div className="monograph-container" style={{ maxWidth: '78ch' }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            flexWrap: 'wrap',
            marginBottom: '16px',
          }}
        >
          <div>
            <div
              style={{
                fontSize: '11px',
                fontWeight: 600,
                letterSpacing: '0.06em',
                textTransform: 'uppercase',
                color: 'var(--ink-tertiary)',
              }}
            >
              Arch / CachyOS Wayland Messaging Bridge
            </div>
            <h2
              style={{
                margin: '2px 0 0',
                fontFamily: 'var(--font-serif)',
                fontSize: '22px',
              }}
            >
              本地通信聚合与隐私可控分拣台
            </h2>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-compact"
              disabled={isBusy}
              onClick={onSelfTestDbus}
              title="向当前 Linux 会话总线发送一条 org.freedesktop.Notifications 测试通知"
            >
              <BellRing size={13} />
              发送 Linux D-Bus 自检通知
            </button>
            <button
              type="button"
              className="btn btn-compact"
              disabled={isBusy}
              onClick={onSyncTelegram}
            >
              <RefreshCw size={13} />
              同步 Telegram
            </button>
            <button
              type="button"
              className="btn btn-compact"
              onClick={onOpenBridgeSettings}
            >
              配置桥接与密钥环
            </button>
          </div>
        </div>

        {/* Privacy Consent Banner */}
        <div
          style={{
            padding: '12px 14px',
            borderRadius: 'var(--radius-md)',
            border: '1px solid var(--border-strong)',
            background: 'var(--bg-canvas)',
            marginBottom: '16px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', maxWidth: '54ch' }}>
            {settings.imCloudAiConsent ? (
              <ShieldCheck size={18} style={{ color: 'var(--semantic-verified)', flexShrink: 0 }} />
            ) : (
              <Shield size={18} style={{ color: 'var(--semantic-info)', flexShrink: 0 }} />
            )}
            <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)' }}>
              <strong style={{ color: 'var(--ink-primary)' }}>
                {settings.imCloudAiConsent
                  ? '已授权云端 DSH 零工具沙箱分析通信摘要'
                  : '默认隐私保护：通信内容仅在本地确定性引擎处理 (Local Extractive)'}
              </strong>
              <div>
                微信采用 OS 会话级 D-Bus 通知被动监听，绝不触碰客户端进程、数据库或私有协议；关闭此开关将立即中断所有进行中的云端消息分析。
              </div>
            </div>
          </div>

          <label
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              fontSize: '12.5px',
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            <input
              type="checkbox"
              checked={settings.imCloudAiConsent}
              onChange={(e) => onToggleCloudConsent(e.target.checked)}
            />
            允许将消息发送至云端 DSH 分析
          </label>
        </div>

        {/* 3-Platform Bridge Health Matrix */}
        <div className="bridge-health-grid">
          {(['wechat', 'telegram', 'whatsapp'] as const).map((plat) => {
            const h = bridgeHealth[plat];
            const badge = describeBridgeState(h.state);
            return (
              <div key={plat} className="bridge-health-card">
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '6px',
                  }}
                >
                  <span style={{ fontSize: '12.5px', fontWeight: 700 }}>{PLATFORM_TITLES[plat]}</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                  <span className={`prov-pill ${badge.tone}`}>{badge.label}</span>
                  <span className="tabular" style={{ fontSize: '11px', color: 'var(--ink-tertiary)' }}>
                    累计捕获 {h.capturedCount}
                  </span>
                </div>
                <div style={{ fontSize: '11.5px', color: 'var(--ink-tertiary)', lineHeight: 1.45 }}>
                  {h.detail}
                </div>
              </div>
            );
          })}
        </div>

        {/* Selected Message Detail & Reply Handoff */}
        {selectedMessage ? (
          <article
            style={{
              padding: '18px 20px',
              borderRadius: 'var(--radius-md)',
              border: '1px solid var(--border-strong)',
              background: 'var(--bg-canvas)',
              display: 'flex',
              flexDirection: 'column',
              gap: '14px',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px',
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <span className="platform-tag venue">{selectedMessage.platform}</span>
                <strong style={{ fontSize: '15px' }}>{selectedMessage.threadName}</strong>
                <span style={{ fontSize: '12.5px', color: 'var(--ink-tertiary)' }}>
                  来自 {selectedMessage.senderName}
                </span>
              </div>
              <span className="tabular" style={{ fontSize: '12px', color: 'var(--ink-tertiary)' }}>
                {formatShortTimestamp(selectedMessage.receivedAt)} · {selectedMessage.bridgeType}
              </span>
            </div>

            {selectedMessage.isRedacted && (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 'var(--radius-sm)',
                  border: '1px solid var(--semantic-caution)',
                  background: 'var(--semantic-caution-soft)',
                  color: 'var(--semantic-caution)',
                  fontSize: '12.5px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                }}
              >
                <AlertTriangle size={15} />
                检测到系统通知正文已被客户端折叠隐藏。请在微信/IM 设置中开启「通知显示消息详情」以捕获完整预览。
              </div>
            )}

            <div
              style={{
                padding: '14px 16px',
                borderRadius: 'var(--radius-sm)',
                background: 'var(--bg-surface-1)',
                border: '1px solid var(--border-subtle)',
                fontSize: '14.5px',
                lineHeight: 1.6,
                whiteSpace: 'pre-wrap',
              }}
            >
              {selectedMessage.body}
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px',
                flexWrap: 'wrap',
              }}
            >
              <button
                type="button"
                className="btn btn-compact btn-primary"
                disabled={isBusy}
                onClick={() => onTriageMessage(selectedMessage.id)}
              >
                <Sparkles size={13} />
                {settings.imCloudAiConsent
                  ? '生成 DSH 智能摘要与回复草稿'
                  : '生成本地确定性摘要与草稿'}
              </button>

              {selectedMessage.aiProvenance !== 'none' && (
                <span
                  className={`prov-pill ${
                    describeAiProvenance(
                      selectedMessage.aiProvenance,
                      selectedMessage.aiModelId
                    ).tone
                  }`}
                >
                  {
                    describeAiProvenance(
                      selectedMessage.aiProvenance,
                      selectedMessage.aiModelId
                    ).label
                  }
                </span>
              )}
            </div>

            {selectedMessage.aiSummary && (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 'var(--radius-sm)',
                  borderLeft: '3px solid var(--accent-signal)',
                  background: 'var(--bg-surface-1)',
                  fontSize: '13px',
                }}
              >
                <strong>要点提炼：</strong> {selectedMessage.aiSummary}
              </div>
            )}

            <div className="form-field">
              <label className="form-label" htmlFor="im-draft-box">
                回复草稿（支持编辑后一键复制并切换至对应桌面窗口）
              </label>
              <textarea
                id="im-draft-box"
                className="form-textarea"
                rows={3}
                value={draftReply}
                onChange={(e) => setDraftReply(e.target.value)}
                placeholder="输入或点击上方按钮生成回复草稿…"
              />
            </div>

            <div style={{ display: 'flex', alignItems: 'flex-end', gap: '10px', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn"
                disabled={!draftReply.trim() || isBusy}
                onClick={() => onCopyAndFocus(selectedMessage.platform, draftReply)}
              >
                <Copy size={13} />
                复制草稿并尝试唤起客户端
              </button>

              {verifiedTelegramBotChatId && (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!draftReply.trim() || isBusy}
                  onClick={() =>
                    onSendTelegramBotReply({
                      messageId: selectedMessage.id,
                      expectedChatId: verifiedTelegramBotChatId,
                      text: draftReply,
                    })
                  }
                >
                  <Send size={13} />
                  经已验证 Bot 发送至会话 {verifiedTelegramBotChatId}
                </button>
              )}

              {selectedMessage.platform === 'whatsapp' && settings.whatsappSidecarEnabled && (
                <div style={{ display: 'flex', alignItems: 'flex-end', gap: '6px' }}>
                  <div className="form-field">
                    <label className="form-label" htmlFor="wa-reply-chat-id">
                      目标 WhatsApp 会话 ID
                    </label>
                    <input
                      id="wa-reply-chat-id"
                      type="text"
                      className="form-input"
                      style={{ width: '185px', height: '32px' }}
                      value={whatsAppChatId}
                      onChange={(e) => setWhatsAppChatId(e.target.value)}
                      placeholder="例如 86138...@s.whatsapp.net"
                    />
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!draftReply.trim() || !whatsAppChatId.trim() || isBusy}
                    onClick={() => onSendWhatsAppReply(whatsAppChatId, draftReply)}
                  >
                    <Send size={13} />
                    经本地 Sidecar 回复
                  </button>
                </div>
              )}
            </div>
          </article>
        ) : (
          <div
            style={{
              padding: '28px',
              borderRadius: 'var(--radius-md)',
              border: '1px dashed var(--border-strong)',
              textAlign: 'center',
              color: 'var(--ink-tertiary)',
              fontSize: '13.5px',
            }}
          >
            点击上方「发送 Linux D-Bus 自检通知」或「同步 Telegram」，即可在左侧消息流实时查看捕获记录。
          </div>
        )}
      </div>
    </div>
  );
};
