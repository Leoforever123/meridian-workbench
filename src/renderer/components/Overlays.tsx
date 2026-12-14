import {
  AlertTriangle,
  Check,
  KeyRound,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import React from 'react';
import type {
  TelegramCredentialsInput,
  TelegramVaultStatusPayload,
} from '../../shared/ipc-contract.js';
import type {
  AmbiguousPodcastCandidate,
  DshStatusInfo,
  FeedItem,
  SourceKind,
  SourceRecord,
  WorkbenchSettings,
} from '../../shared/types.js';

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

export function useDialogFocusTrap(
  isOpen: boolean,
  containerRef: React.RefObject<HTMLElement | null>,
  autoFocusFirst = true
): void {
  React.useEffect(() => {
    if (!isOpen) {
      return;
    }
    const previousTrigger = document.activeElement as HTMLElement | null;
    if (autoFocusFirst) {
      queueMicrotask(() => {
        const first = containerRef.current?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
        first?.focus();
      });
    }

    const handleTabKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Tab' || !containerRef.current) {
        return;
      }
      const focusables = Array.from(
        containerRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
      );
      if (focusables.length === 0) {
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement as HTMLElement | null;
      if (ev.shiftKey) {
        if (!active || active === first || !containerRef.current.contains(active)) {
          ev.preventDefault();
          last.focus();
        }
      } else if (!active || active === last || !containerRef.current.contains(active)) {
        ev.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleTabKey);
    return () => {
      document.removeEventListener('keydown', handleTabKey);
      queueMicrotask(() => {
        if (previousTrigger && typeof previousTrigger.focus === 'function') {
          previousTrigger.focus();
        }
      });
    };
  }, [autoFocusFirst, containerRef, isOpen]);
}

export interface PaletteCommand {
  id: string;
  label: string;
  hint: string;
  run: () => void;
}

export interface CommandPaletteModalProps {
  isOpen: boolean;
  commands: PaletteCommand[];
  items: FeedItem[];
  onSelectItem: (item: FeedItem) => void;
  onClose: () => void;
}

export const CommandPaletteModal: React.FC<CommandPaletteModalProps> = ({
  isOpen,
  commands,
  items,
  onSelectItem,
  onClose,
}) => {
  const [query, setQuery] = React.useState('');
  const [activeIdx, setActiveIdx] = React.useState(0);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const cardRef = React.useRef<HTMLDivElement | null>(null);

  useDialogFocusTrap(isOpen, cardRef, false);

  React.useEffect(() => {
    if (isOpen) {
      setQuery('');
      setActiveIdx(0);
      queueMicrotask(() => inputRef.current?.focus());
    }
  }, [isOpen]);

  if (!isOpen) {
    return null;
  }

  const q = query.trim().toLowerCase();
  const matchedCommands = commands.filter(
    (c) => !q || c.label.toLowerCase().includes(q) || c.hint.toLowerCase().includes(q)
  );
  const matchedItems = q
    ? items
        .filter(
          (it) =>
            it.title.toLowerCase().includes(q) ||
            (it.author ?? '').toLowerCase().includes(q) ||
            (it.venue ?? '').toLowerCase().includes(q)
        )
        .slice(0, 8)
    : [];

  const totalEntries = matchedCommands.length + matchedItems.length;
  const clampedIdx = totalEntries > 0 ? Math.min(activeIdx, totalEntries - 1) : 0;

  const executeIndex = (idx: number) => {
    if (idx < matchedCommands.length) {
      const cmd = matchedCommands[idx];
      if (cmd) {
        onClose();
        cmd.run();
      }
      return;
    }
    const item = matchedItems[idx - matchedCommands.length];
    if (item) {
      onClose();
      onSelectItem(item);
    }
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={cardRef}
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-label="全局命令面板"
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Escape') {
            e.preventDefault();
            onClose();
          } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (totalEntries > 0) setActiveIdx((clampedIdx + 1) % totalEntries);
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            if (totalEntries > 0) setActiveIdx((clampedIdx - 1 + totalEntries) % totalEntries);
          } else if (e.key === 'Enter') {
            e.preventDefault();
            executeIndex(clampedIdx);
          }
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            padding: '12px 16px',
            borderBottom: '1px solid var(--border-subtle)',
          }}
        >
          <Search size={16} style={{ color: 'var(--ink-tertiary)' }} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
            placeholder="输入命令或检索当前流中的论文、视频、播客…"
            style={{
              flex: 1,
              border: 'none',
              outline: 'none',
              background: 'transparent',
              color: 'var(--ink-primary)',
              fontSize: '14px',
              fontFamily: 'var(--font-sans)',
            }}
          />
          <span className="keycap">ESC</span>
        </div>

        <div style={{ maxHeight: '56vh', overflowY: 'auto' }}>
          {matchedCommands.map((cmd, idx) => (
            <button
              key={cmd.id}
              type="button"
              className={`palette-item ${idx === clampedIdx ? 'active' : ''}`}
              onMouseEnter={() => setActiveIdx(idx)}
              onClick={() => executeIndex(idx)}
            >
              <span>{cmd.label}</span>
              <span className="keycap">{cmd.hint}</span>
            </button>
          ))}

          {matchedItems.map((it, offset) => {
            const idx = matchedCommands.length + offset;
            return (
              <button
                key={it.id}
                type="button"
                className={`palette-item ${idx === clampedIdx ? 'active' : ''}`}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => executeIndex(idx)}
              >
                <span
                  style={{
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    paddingRight: '8px',
                  }}
                >
                  {it.title}
                </span>
                <span className="platform-tag">{it.venue || it.platform}</span>
              </button>
            );
          })}

          {totalEntries === 0 && (
            <div style={{ padding: '20px', textAlign: 'center', color: 'var(--ink-tertiary)' }}>
              未找到匹配的命令或条目
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export interface SourcesImportModalProps {
  isOpen: boolean;
  sources: SourceRecord[];
  ambiguousPodcasts: AmbiguousPodcastCandidate[];
  isBusy: boolean;
  onAddManualSource: (payload: { kind: SourceKind; urlOrHandle: string; title?: string }) => void;
  onUnsubscribeSource: (sourceId: string) => void;
  onSyncSession: (platform: 'bilibili' | 'youtube' | 'spotify') => void;
  onImportOpmlOrCsv: (format: 'opml' | 'youtube_csv', content: string) => void;
  onResolveAmbiguous: (
    spotifyTitle: string,
    option: AmbiguousPodcastCandidate['options'][number]
  ) => void;
  onDismissAmbiguous: (spotifyTitle: string) => void;
  onClose: () => void;
}

export const SourcesImportModal: React.FC<SourcesImportModalProps> = ({
  isOpen,
  sources,
  ambiguousPodcasts,
  isBusy,
  onAddManualSource,
  onUnsubscribeSource,
  onSyncSession,
  onImportOpmlOrCsv,
  onResolveAmbiguous,
  onDismissAmbiguous,
  onClose,
}) => {
  const [kind, setKind] = React.useState<SourceKind>('video');
  const [urlOrHandle, setUrlOrHandle] = React.useState('');
  const [customTitle, setCustomTitle] = React.useState('');
  const [importFormat, setImportFormat] = React.useState<'opml' | 'youtube_csv'>('opml');
  const [importContent, setImportContent] = React.useState('');
  const cardRef = React.useRef<HTMLDivElement | null>(null);

  useDialogFocusTrap(isOpen, cardRef);

  if (!isOpen) {
    return null;
  }

  const handleFilePick = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setImportContent(text);
    if (file.name.toLowerCase().endsWith('.csv')) {
      setImportFormat('youtube_csv');
    } else {
      setImportFormat('opml');
    }
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={cardRef}
        className="modal-card"
        style={{ width: 'min(720px, 94vw)' }}
        role="dialog"
        aria-modal="true"
        aria-label="订阅源同步与导入管理"
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose();
        }}
      >
        <header className="modal-header">
          <strong>订阅源接入、登录后一键同步与 OPML 导入</strong>
          <button
            type="button"
            className="btn btn-compact btn-ghost"
            onClick={onClose}
            aria-label="关闭订阅源弹窗"
          >
            <X size={15} />
          </button>
        </header>

        <div className="modal-body">
          {/* Post-login 1-click session sync */}
          <div
            style={{
              padding: '12px 14px',
              borderRadius: 'var(--radius-md)',
              border: '1px solid var(--border-strong)',
              background: 'var(--bg-canvas)',
            }}
          >
            <div style={{ fontSize: '12.5px', fontWeight: 700, marginBottom: '6px' }}>
              持久化浏览器会话登录后一键自动抓取订阅 (`persist:meridian-media`)
            </div>
            <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginBottom: '10px' }}>
              在内嵌媒体视图登录账号后点击对应按钮，系统将自动提取你关注的 B 站 UP 主、YouTube 频道与 Spotify 收藏播客（自动转换公开 RSS）。
            </div>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-compact btn-primary"
                disabled={isBusy}
                onClick={() => onSyncSession('bilibili')}
              >
                <RefreshCw size={12} />
                同步 B 站已登录关注
              </button>
              <button
                type="button"
                className="btn btn-compact btn-primary"
                disabled={isBusy}
                onClick={() => onSyncSession('youtube')}
              >
                <RefreshCw size={12} />
                同步 YouTube 订阅频道
              </button>
              <button
                type="button"
                className="btn btn-compact btn-primary"
                disabled={isBusy}
                onClick={() => onSyncSession('spotify')}
              >
                <RefreshCw size={12} />
                同步 Spotify 播客 → RSS
              </button>
            </div>
          </div>

          {/* Ambiguous Spotify -> RSS confirmation queue */}
          {ambiguousPodcasts.length > 0 && (
            <div
              style={{
                padding: '12px 14px',
                borderRadius: 'var(--radius-md)',
                border: '1px solid var(--semantic-caution)',
                background: 'var(--semantic-caution-soft)',
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
              }}
            >
              <div style={{ fontSize: '12.5px', fontWeight: 700, color: 'var(--semantic-caution)' }}>
                待确认的 Spotify 播客公开 RSS 候选 (0.50–0.84 置信区间)
              </div>
              {ambiguousPodcasts.map((cand) => (
                <div
                  key={cand.spotifyTitle}
                  style={{
                    padding: '10px',
                    borderRadius: 'var(--radius-sm)',
                    background: 'var(--bg-canvas)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      marginBottom: '6px',
                    }}
                  >
                    <strong style={{ fontSize: '12.5px' }}>
                      {cand.spotifyTitle} ({cand.spotifyPublisher || '未知发行方'})
                    </strong>
                    <button
                      type="button"
                      className="btn btn-compact btn-ghost"
                      onClick={() => onDismissAmbiguous(cand.spotifyTitle)}
                    >
                      标记为独占/跳过
                    </button>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                    {cand.options.map((opt) => (
                      <div
                        key={opt.feedUrl}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '8px',
                          fontSize: '12px',
                        }}
                      >
                        <span>
                          {opt.title} — {opt.author}{' '}
                          <span className="tabular" style={{ color: 'var(--ink-tertiary)' }}>
                            ({Math.round(opt.confidence * 100)}%)
                          </span>
                        </span>
                        <button
                          type="button"
                          className="btn btn-compact"
                          onClick={() => onResolveAmbiguous(cand.spotifyTitle, opt)}
                        >
                          <Check size={12} />
                          选用此 RSS
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Manual URL / UID addition */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!urlOrHandle.trim()) return;
              onAddManualSource({
                kind,
                urlOrHandle: urlOrHandle.trim(),
                title: customTitle.trim() || undefined,
              });
              setUrlOrHandle('');
              setCustomTitle('');
            }}
            style={{
              display: 'grid',
              gridTemplateColumns: '120px 1fr 150px auto',
              gap: '8px',
              alignItems: 'end',
            }}
          >
            <div className="form-field">
              <label className="form-label" htmlFor="add-src-kind">
                分区类型
              </label>
              <select
                id="add-src-kind"
                className="form-select"
                value={kind}
                onChange={(e) => setKind(e.target.value as SourceKind)}
              >
                <option value="video">视频 (B站/YT)</option>
                <option value="podcast">播客 RSS</option>
                <option value="newsletter">Newsletter/博客</option>
                <option value="paper">论文源 RSS</option>
              </select>
            </div>
            <div className="form-field">
              <label className="form-label" htmlFor="add-src-url">
                HTTPS RSS 链接 / B 站 UID / YouTube 频道 ID
              </label>
              <input
                id="add-src-url"
                type="text"
                className="form-input"
                value={urlOrHandle}
                onChange={(e) => setUrlOrHandle(e.target.value)}
                placeholder="https://... 或 uid:946974 或 UC..."
              />
            </div>
            <div className="form-field">
              <label className="form-label" htmlFor="add-src-title">
                显示名称 (可选)
              </label>
              <input
                id="add-src-title"
                type="text"
                className="form-input"
                value={customTitle}
                onChange={(e) => setCustomTitle(e.target.value)}
                placeholder="自定义名称"
              />
            </div>
            <button type="submit" className="btn btn-primary" disabled={!urlOrHandle.trim() || isBusy}>
              <Plus size={14} />
              添加
            </button>
          </form>

          {/* OPML & YouTube Takeout CSV batch import */}
          <div
            style={{
              padding: '12px 14px',
              borderRadius: 'var(--radius-md)',
              border: '1px solid var(--border-subtle)',
              background: 'var(--bg-canvas)',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span className="form-label">批量导入 OPML 或 YouTube Takeout `subscriptions.csv`</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <select
                  aria-label="导入文件格式"
                  className="form-select"
                  style={{ width: 'auto', padding: '4px 8px', fontSize: '12px' }}
                  value={importFormat}
                  onChange={(e) => setImportFormat(e.target.value as 'opml' | 'youtube_csv')}
                >
                  <option value="opml">OPML XML</option>
                  <option value="youtube_csv">YouTube Takeout CSV</option>
                </select>
                <label className="btn btn-compact" style={{ cursor: 'pointer' }}>
                  <Upload size={12} />
                  选择本地文件
                  <input
                    type="file"
                    accept=".opml,.xml,.csv,text/xml,text/csv"
                    style={{ display: 'none' }}
                    onChange={handleFilePick}
                  />
                </label>
              </div>
            </div>
            <textarea
              className="form-textarea"
              rows={3}
              value={importContent}
              onChange={(e) => setImportContent(e.target.value)}
              placeholder="粘贴 OPML XML 或 YouTube Takeout subscriptions.csv 内容…"
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="btn btn-compact btn-primary"
                disabled={!importContent.trim() || isBusy}
                onClick={() => {
                  onImportOpmlOrCsv(importFormat, importContent);
                  setImportContent('');
                }}
              >
                执行批量导入
              </button>
            </div>
          </div>

          {/* Current Subscribed Sources (soft non-destructive unsubscribe) */}
          <div>
            <div className="form-label" style={{ marginBottom: '6px' }}>
              当前已订阅源 ({sources.length}) · 取消订阅仅置 `subscribed=0`，绝不级联删除星标与历史摘要
            </div>
            <div
              style={{
                maxHeight: '190px',
                overflowY: 'auto',
                border: '1px solid var(--border-subtle)',
                borderRadius: 'var(--radius-sm)',
              }}
            >
              {sources.map((src) => (
                <div
                  key={src.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '8px',
                    padding: '7px 10px',
                    borderBottom: '1px solid var(--border-subtle)',
                    fontSize: '12.5px',
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <span className="platform-tag" style={{ marginRight: '6px' }}>
                      {src.platform}
                    </span>
                    <strong>{src.title}</strong>
                    {src.lastError && (
                      <span
                        style={{
                          marginLeft: '8px',
                          fontSize: '11px',
                          color: 'var(--semantic-caution)',
                        }}
                      >
                        ({src.lastError.slice(0, 60)})
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn btn-compact btn-ghost"
                    onClick={() => onUnsubscribeSource(src.id)}
                    title="软取消订阅（保留已存档条目与摘要）"
                  >
                    <Trash2 size={12} />
                    取消订阅
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export interface SettingsModalProps {
  isOpen: boolean;
  settings: WorkbenchSettings;
  dshStatus: DshStatusInfo | null;
  telegramVault: TelegramVaultStatusPayload;
  onSaveSettings: (patch: Partial<WorkbenchSettings>) => void;
  onSaveTelegramVault: (creds: TelegramCredentialsInput) => void;
  onClearTelegramVault: () => void;
  onPurgeCopilotHistory: () => void;
  onClose: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  isOpen,
  settings,
  dshStatus,
  telegramVault,
  onSaveSettings,
  onSaveTelegramVault,
  onClearTelegramVault,
  onPurgeCopilotHistory,
  onClose,
}) => {
  const [channelsText, setChannelsText] = React.useState('');
  const [sidecarEnabled, setSidecarEnabled] = React.useState(false);
  const [sidecarUrl, setSidecarUrl] = React.useState('');
  const [botToken, setBotToken] = React.useState('');
  const [allowedChatId, setAllowedChatId] = React.useState('');
  const cardRef = React.useRef<HTMLDivElement | null>(null);

  useDialogFocusTrap(isOpen, cardRef);

  React.useEffect(() => {
    if (isOpen) {
      setChannelsText(settings.telegramPublicChannels.join(', '));
      setSidecarEnabled(settings.whatsappSidecarEnabled);
      setSidecarUrl(settings.whatsappSidecarUrl);
      setBotToken('');
      setAllowedChatId('');
    }
  }, [isOpen, settings]);

  if (!isOpen) {
    return null;
  }

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={cardRef}
        className="modal-card"
        style={{ width: 'min(680px, 94vw)' }}
        role="dialog"
        aria-modal="true"
        aria-label="工作台与隐私安全设置"
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose();
        }}
      >
        <header className="modal-header">
          <strong>工作台外观、DeepSeek Harness 沙箱与通信桥接配置</strong>
          <button
            type="button"
            className="btn btn-compact btn-ghost"
            onClick={onClose}
            aria-label="关闭设置弹窗"
          >
            <X size={15} />
          </button>
        </header>

        <div className="modal-body">
          {/* Theme & DSH Model */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
            <div className="form-field">
              <label className="form-label" htmlFor="setting-theme">
                阅读主题 (WCAG 2.1 AA 双主题校验)
              </label>
              <select
                id="setting-theme"
                className="form-select"
                value={settings.theme}
                onChange={(e) =>
                  onSaveSettings({ theme: e.target.value as WorkbenchSettings['theme'] })
                }
              >
                <option value="dark">Obsidian Studio (深曜碳黑 #0c0d10)</option>
                <option value="paper">Archival Broadsheet (棉纸日间 #f5f3ed)</option>
              </select>
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="setting-dsh-model">
                DeepSeek Harness 默认分析模型
              </label>
              <select
                id="setting-dsh-model"
                className="form-select"
                value={settings.dshModel}
                onChange={(e) =>
                  onSaveSettings({ dshModel: e.target.value as WorkbenchSettings['dshModel'] })
                }
              >
                <option value="deepseek-flash">deepseek-flash (V4.1-Flash 极速摘要)</option>
                <option value="deepseek-v4-pro">deepseek-v4-pro (V4-Pro 深度论文拆解)</option>
              </select>
            </div>
          </div>

          <div
            style={{
              padding: '10px 12px',
              borderRadius: 'var(--radius-sm)',
              border: '1px solid var(--border-subtle)',
              background: 'var(--bg-canvas)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '10px',
              fontSize: '12px',
            }}
          >
            <div>
              <strong>DSH 零工具沙箱自检：</strong>{' '}
              <span style={{ color: 'var(--ink-secondary)' }}>
                {dshStatus?.detail ?? '等待检查'}
              </span>
            </div>
            <button
              type="button"
              className="btn btn-compact btn-danger"
              onClick={onPurgeCopilotHistory}
            >
              <Trash2 size={12} />
              清空本地 AI 对话记录
            </button>
          </div>

          {/* Telegram Public Channels & OS Keyring Vault */}
          <div className="form-field">
            <label className="form-label" htmlFor="setting-tg-channels">
              Telegram 公开频道列表 (无需登录即可拉取 `t.me/s/频道名`，逗号分隔)
            </label>
            <div style={{ display: 'flex', gap: '8px' }}>
              <input
                id="setting-tg-channels"
                type="text"
                className="form-input"
                value={channelsText}
                onChange={(e) => setChannelsText(e.target.value)}
                placeholder="telegram, durov"
              />
              <button
                type="button"
                className="btn btn-compact btn-primary"
                onClick={() => {
                  const list = channelsText
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean);
                  onSaveSettings({ telegramPublicChannels: list });
                }}
              >
                保存频道
              </button>
            </div>
          </div>

          <div
            style={{
              padding: '12px 14px',
              borderRadius: 'var(--radius-md)',
              border: '1px solid var(--border-subtle)',
              background: 'var(--bg-canvas)',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: '12.5px', fontWeight: 700 }}>
                <KeyRound size={13} style={{ verticalAlign: '-2px', marginRight: '5px' }} />
                Telegram Bot API 密钥环保险箱 (Electron `safeStorage` · 0600 落盘)
              </span>
              <span
                className={`prov-pill ${telegramVault.keyringAvailable ? 'verified' : 'caution'}`}
              >
                Keyring: {telegramVault.backend} ({telegramVault.configured ? '已配置' : '未配置'})
              </span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 170px auto', gap: '8px' }}>
              <input
                type="password"
                className="form-input"
                value={botToken}
                onChange={(e) => setBotToken(e.target.value)}
                placeholder="Bot Token (12345678:ABC-...)"
              />
              <input
                type="text"
                className="form-input"
                value={allowedChatId}
                onChange={(e) => setAllowedChatId(e.target.value)}
                placeholder="绑定数字 chat_id"
              />
              <button
                type="button"
                className="btn btn-compact btn-primary"
                disabled={!botToken.trim() || !allowedChatId.trim()}
                onClick={() => {
                  onSaveTelegramVault({
                    mode: 'bot',
                    botToken: botToken.trim(),
                    allowedChatId: allowedChatId.trim(),
                  });
                  setBotToken('');
                  setAllowedChatId('');
                }}
              >
                加密存入
              </button>
            </div>
            {telegramVault.configured && (
              <div>
                <button
                  type="button"
                  className="btn btn-compact btn-danger"
                  onClick={onClearTelegramVault}
                >
                  清除已保存的 Telegram 私钥凭据
                </button>
              </div>
            )}
          </div>

          {/* Optional WhatsApp 127.0.0.1 Sidecar */}
          <div
            style={{
              padding: '12px 14px',
              borderRadius: 'var(--radius-md)',
              border: '1px solid var(--border-subtle)',
              background: 'var(--bg-canvas)',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  fontSize: '12.5px',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={sidecarEnabled}
                  onChange={(e) => setSidecarEnabled(e.target.checked)}
                />
                启用可选 WhatsApp 本地 `whatsmeow` Sidecar (严格限制 `127.0.0.1` + Bearer 鉴权)
              </label>
            </div>
            <div
              style={{
                fontSize: '11.5px',
                color: 'var(--semantic-caution)',
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
              }}
            >
              <AlertTriangle size={13} />
              风险提示：非官方多设备协议存在中度账号限制风险；默认建议仅使用免风险的 Linux D-Bus 桌面通知被动监听。
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              <input
                type="text"
                className="form-input"
                value={sidecarUrl}
                onChange={(e) => setSidecarUrl(e.target.value)}
                placeholder="http://127.0.0.1:18440 或 ws://127.0.0.1:18440"
              />
              <button
                type="button"
                className="btn btn-compact btn-primary"
                onClick={() =>
                  onSaveSettings({
                    whatsappSidecarEnabled: sidecarEnabled,
                    whatsappSidecarUrl: sidecarUrl.trim(),
                  })
                }
              >
                应用配置
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
