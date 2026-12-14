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
  'button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

const MAX_IMPORT_FILE_BYTES = 4_800_000;
const UTF8_ENCODER = new TextEncoder();

interface OverlayFocusLayer {
  token: symbol;
  containerRef: React.RefObject<HTMLElement | null>;
  containerEl: HTMLElement | null;
  trigger: HTMLElement | null;
}

// Ordered focus-ownership stack (`P1-24`):
// 1. Closing a non-topmost (lower) overlay NEVER steals focus from the topmost active overlay.
// 2. Closing the topmost overlay while a parent overlay remains open restores the exact trigger inside
//    that parent overlay (e.g., `#setting-dsh-model` inside Settings), without re-autofocusing the first input!
// 3. Closing the last remaining overlay restores the original workbench trigger.
const overlayFocusStack: OverlayFocusLayer[] = [];

function focusFirstControlInContainer(container: HTMLElement | null): void {
  if (!container) return;
  if (document.activeElement && container.contains(document.activeElement)) {
    return;
  }
  const preferredInput = container.querySelector<HTMLElement>(
    'input:not([type="hidden"]):not([type="file"]):not(:disabled), select:not(:disabled), textarea:not(:disabled)'
  );
  const first = preferredInput ?? container.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
  first?.focus();
}

export function useDialogFocusTrap(
  isOpen: boolean,
  isTopmost: boolean,
  containerRef: React.RefObject<HTMLElement | null>,
  autoFocusFirst = true
): void {
  const tokenRef = React.useRef<symbol | null>(null);
  if (tokenRef.current === null) {
    tokenRef.current = Symbol('meridian-overlay-trap');
  }
  const needsInitialAutoFocusRef = React.useRef(false);

  React.useEffect(() => {
    if (!isOpen) {
      needsInitialAutoFocusRef.current = false;
      return;
    }
    const token = tokenRef.current!;
    const capturedTrigger = document.activeElement as HTMLElement | null;
    needsInitialAutoFocusRef.current = autoFocusFirst;
    overlayFocusStack.push({
      token,
      containerRef,
      containerEl: containerRef.current,
      trigger: capturedTrigger,
    });

    return () => {
      const idx = overlayFocusStack.findIndex((x) => x.token === token);
      if (idx === -1) return;
      const wasTopmost = idx === overlayFocusStack.length - 1;
      const [removed] = overlayFocusStack.splice(idx, 1);
      if (!removed) return;

      // If a non-topmost layer closed beneath a higher layer (e.g. 1280px Copilot drawer closed via Ctrl+J
      // beneath Command Palette), React has ALREADY cleared `removed.containerRef.current = null` and detached
      // `removed.containerEl` before running effect cleanup (`P1-24`). Use the captured `removed.containerEl`
      // (and `!document.contains(nextLayer.trigger)`) to transfer `removed.trigger` onto the surviving layer above it!
      if (!wasTopmost && idx < overlayFocusStack.length) {
        const nextLayer = overlayFocusStack[idx]!;
        const closedRoot = removed.containerEl ?? removed.containerRef.current;
        if (
          removed.trigger &&
          (!nextLayer.trigger ||
            !document.contains(nextLayer.trigger) ||
            Boolean(closedRoot?.contains(nextLayer.trigger)))
        ) {
          nextLayer.trigger = removed.trigger;
        }
      }

      queueMicrotask(() => {
        if (!wasTopmost && overlayFocusStack.length > 0) {
          // A lower overlay closed beneath a higher active overlay -> keep focus in the topmost overlay (`P1-24`)
          return;
        }
        if (overlayFocusStack.length === 0) {
          if (
            removed.trigger &&
            typeof removed.trigger.focus === 'function' &&
            document.contains(removed.trigger)
          ) {
            removed.trigger.focus();
          }
          return;
        }
        // Topmost child overlay closed above a still-open parent overlay (`newTop`):
        // restore `removed.trigger` directly if it belongs to `newTop` (e.g., `#setting-dsh-model` in Settings)!
        const newTop = overlayFocusStack[overlayFocusStack.length - 1]!;
        const parentEl = newTop.containerRef.current;
        if (
          removed.trigger &&
          typeof removed.trigger.focus === 'function' &&
          document.contains(removed.trigger) &&
          parentEl?.contains(removed.trigger)
        ) {
          removed.trigger.focus();
          return;
        }
        if (parentEl && (!document.activeElement || !parentEl.contains(document.activeElement))) {
          focusFirstControlInContainer(parentEl);
        }
      });
    };
  }, [autoFocusFirst, containerRef, isOpen]);

  React.useEffect(() => {
    if (!isOpen || !isTopmost) {
      return;
    }
    if (needsInitialAutoFocusRef.current) {
      needsInitialAutoFocusRef.current = false;
      queueMicrotask(() => {
        focusFirstControlInContainer(containerRef.current);
      });
    }

    const handleTabKey = (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229) return;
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
    };
  }, [autoFocusFirst, containerRef, isOpen, isTopmost]);
}

export interface PaletteCommand {
  id: string;
  label: string;
  hint: string;
  run: () => void;
}

export interface CommandPaletteModalProps {
  isOpen: boolean;
  isTopmost: boolean;
  stackZIndex: number;
  commands: PaletteCommand[];
  items: FeedItem[];
  onSelectItem: (item: FeedItem) => void;
  onClose: () => void;
}

export const CommandPaletteModal: React.FC<CommandPaletteModalProps> = ({
  isOpen,
  isTopmost,
  stackZIndex,
  commands,
  items,
  onSelectItem,
  onClose,
}) => {
  const [query, setQuery] = React.useState('');
  const [activeIdx, setActiveIdx] = React.useState(0);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const cardRef = React.useRef<HTMLDivElement | null>(null);
  const itemBtnRefs = React.useRef<Map<number, HTMLButtonElement>>(new Map());

  useDialogFocusTrap(isOpen, isTopmost, cardRef, false);

  React.useEffect(() => {
    if (isOpen) {
      setQuery('');
      setActiveIdx(0);
    }
  }, [isOpen]);

  React.useEffect(() => {
    if (isOpen && isTopmost) {
      queueMicrotask(() => inputRef.current?.focus());
    }
  }, [isOpen, isTopmost]);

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

  const moveSelection = (nextIdx: number) => {
    const focusIsInResultButtons =
      document.activeElement !== null &&
      document.activeElement !== inputRef.current &&
      Boolean(cardRef.current?.contains(document.activeElement));
    setActiveIdx(nextIdx);
    queueMicrotask(() => {
      const targetBtn = itemBtnRefs.current.get(nextIdx);
      targetBtn?.scrollIntoView?.({ block: 'nearest' });
      // Keep roving DOM focus synchronized with visual highlight whenever a command button holds focus (`P1-26`)
      if (focusIsInResultButtons) {
        targetBtn?.focus();
      }
    });
  };

  const handlePointerHover = (idx: number) => {
    const focusIsInResultButtons =
      document.activeElement !== null &&
      document.activeElement !== inputRef.current &&
      Boolean(cardRef.current?.contains(document.activeElement));
    setActiveIdx(idx);
    // Keep roving DOM focus synchronized on pointer hover when focus is inside result buttons so Enter never diverges (`P1-26`)
    if (focusIsInResultButtons) {
      itemBtnRefs.current.get(idx)?.focus();
    }
  };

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
      style={{
        zIndex: stackZIndex,
        pointerEvents: isTopmost ? 'auto' : 'none',
      }}
      onMouseDown={(e) => {
        if (isTopmost && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={cardRef}
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-hidden={!isTopmost ? true : undefined}
        aria-label="全局命令面板"
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (!isTopmost) return;
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (totalEntries > 0) moveSelection((clampedIdx + 1) % totalEntries);
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            if (totalEntries > 0) moveSelection((clampedIdx - 1 + totalEntries) % totalEntries);
          } else if (e.key === 'Enter' && e.target === inputRef.current) {
            // Only intercept Enter from the search input; focused result buttons activate themselves (`P1-26`)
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
          <label htmlFor="palette-search-field" style={{ display: 'inline-flex', alignItems: 'center' }}>
            <Search size={16} style={{ color: 'var(--ink-tertiary)' }} />
          </label>
          <input
            id="palette-search-field"
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={true}
            aria-controls="palette-results-list"
            aria-activedescendant={totalEntries > 0 ? `palette-opt-${clampedIdx}` : undefined}
            aria-label="命令面板检索输入"
            className="palette-search-input"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
            placeholder="输入命令或检索当前流中的论文、视频、播客…"
            maxLength={256}
          />
          <span className="keycap">ESC</span>
        </div>

        <div id="palette-results-list" role="listbox" aria-label="命令与条目搜索结果" style={{ maxHeight: '342px', paddingBottom: '4px', overflowY: 'auto' }}>
          {matchedCommands.map((cmd, idx) => (
            <button
              key={cmd.id}
              id={`palette-opt-${idx}`}
              role="option"
              aria-selected={idx === clampedIdx}
              ref={(el) => {
                if (el) itemBtnRefs.current.set(idx, el);
                else itemBtnRefs.current.delete(idx);
              }}
              type="button"
              className={`palette-item ${idx === clampedIdx ? 'active' : ''}`}
              onMouseEnter={() => handlePointerHover(idx)}
              onFocus={() => setActiveIdx(idx)}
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
                id={`palette-opt-${idx}`}
                role="option"
                aria-selected={idx === clampedIdx}
                ref={(el) => {
                  if (el) itemBtnRefs.current.set(idx, el);
                  else itemBtnRefs.current.delete(idx);
                }}
                type="button"
                className={`palette-item ${idx === clampedIdx ? 'active' : ''}`}
                onMouseEnter={() => handlePointerHover(idx)}
                onFocus={() => setActiveIdx(idx)}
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
  isTopmost: boolean;
  stackZIndex: number;
  sources: SourceRecord[];
  ambiguousPodcasts: AmbiguousPodcastCandidate[];
  isBusy: boolean;
  onAddManualSource: (payload: {
    kind: SourceKind;
    urlOrHandle: string;
    title?: string;
  }) => Promise<boolean>;
  onUnsubscribeSource: (sourceId: string) => void;
  onSyncSession: (platform: 'bilibili' | 'youtube' | 'spotify') => void;
  onImportOpmlOrCsv: (format: 'opml' | 'youtube_csv', content: string) => Promise<boolean>;
  onResolveAmbiguous: (
    candidateId: string,
    option: AmbiguousPodcastCandidate['options'][number]
  ) => void;
  onDismissAmbiguous: (candidateId: string) => void;
  onValidationError: (msg: string) => void;
  onClose: () => void;
}

export const SourcesImportModal: React.FC<SourcesImportModalProps> = ({
  isOpen,
  isTopmost,
  stackZIndex,
  sources,
  ambiguousPodcasts,
  isBusy,
  onAddManualSource,
  onUnsubscribeSource,
  onSyncSession,
  onImportOpmlOrCsv,
  onResolveAmbiguous,
  onDismissAmbiguous,
  onValidationError,
  onClose,
}) => {
  const [kind, setKind] = React.useState<SourceKind>('video');
  const [urlOrHandle, setUrlOrHandle] = React.useState('');
  const [customTitle, setCustomTitle] = React.useState('');
  const [importFormat, setImportFormat] = React.useState<'opml' | 'youtube_csv'>('opml');
  const [importContent, setImportContent] = React.useState('');
  const cardRef = React.useRef<HTMLDivElement | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);

  useDialogFocusTrap(isOpen, isTopmost, cardRef);

  if (!isOpen) {
    return null;
  }

  const handleFilePick = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    if (!file) return;
    // Validate byte limit BEFORE reading file contents into memory (`P2-05`)
    if (file.size > MAX_IMPORT_FILE_BYTES) {
      onValidationError(
        `所选文件体积 (${(file.size / 1024 / 1024).toFixed(2)} MB) 超过 4.8 MB 安全导入上限，请拆分后导入`
      );
      ev.target.value = '';
      return;
    }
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
      style={{
        zIndex: stackZIndex,
        pointerEvents: isTopmost ? 'auto' : 'none',
      }}
      onMouseDown={(e) => {
        if (isTopmost && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={cardRef}
        className="modal-card"
        style={{ width: 'min(720px, 94vw)' }}
        role="dialog"
        aria-modal="true"
        aria-hidden={!isTopmost ? true : undefined}
        aria-label="订阅源同步与导入管理"
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (isTopmost && e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          }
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
              持久化浏览器会话登录后一键自动抓取订阅 (<code>persist:meridian-media</code>)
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

          {/* Ambiguous Spotify -> RSS confirmation queue keyed by stable `candidateId` (`P1-11`) */}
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
                  key={cand.candidateId}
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
                      onClick={() => onDismissAmbiguous(cand.candidateId)}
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
                          onClick={() => onResolveAmbiguous(cand.candidateId, opt)}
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

          {/* Manual URL / UID / @Handle addition — retains fields on failure (`P2-05`) */}
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (!urlOrHandle.trim()) return;
              const ok = await onAddManualSource({
                kind,
                urlOrHandle: urlOrHandle.trim(),
                title: customTitle.trim() || undefined,
              });
              if (ok) {
                setUrlOrHandle('');
                setCustomTitle('');
              }
            }}
            className="sources-add-form"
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
                HTTPS RSS 链接 / B 站 UID / YouTube @Handle 或 UC ID
              </label>
              <input
                id="add-src-url"
                type="text"
                className="form-input"
                value={urlOrHandle}
                onChange={(e) => setUrlOrHandle(e.target.value)}
                placeholder="https://... 或 uid:946974 或 @Fireship 或 UC..."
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

          {/* OPML & YouTube Takeout CSV batch import with keyboard-accessible button (`P1-29`) */}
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
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
              <label className="form-label" htmlFor="opml-csv-textarea">
                批量导入 OPML 或 YouTube Takeout <code>subscriptions.csv</code>
              </label>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <label className="form-label" htmlFor="import-format-select" style={{ whiteSpace: 'nowrap' }}>
                  格式
                </label>
                <select
                  id="import-format-select"
                  aria-label="导入文件格式"
                  className="form-select"
                  style={{ width: 'auto', padding: '4px 8px', fontSize: '12px' }}
                  value={importFormat}
                  onChange={(e) => setImportFormat(e.target.value as 'opml' | 'youtube_csv')}
                >
                  <option value="opml">OPML XML</option>
                  <option value="youtube_csv">YouTube Takeout CSV</option>
                </select>
                <button
                  id="sources-file-picker-btn"
                  type="button"
                  className="btn btn-compact"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload size={12} />
                  选择本地文件
                </button>
                <input
                  id="sources-hidden-file-input"
                  ref={fileInputRef}
                  type="file"
                  hidden
                  accept=".opml,.xml,.csv,text/xml,text/csv"
                  onChange={handleFilePick}
                />
              </div>
            </div>
            <textarea
              id="opml-csv-textarea"
              className="form-textarea"
              rows={3}
              value={importContent}
              onChange={(e) => setImportContent(e.target.value)}
              placeholder="粘贴 OPML XML 或 YouTube Takeout subscriptions.csv 内容…"
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button
                id="sources-batch-import-btn"
                type="button"
                className="btn btn-compact btn-primary"
                disabled={!importContent.trim() || isBusy}
                onClick={async () => {
                  // Browser-native UTF-8 byte check (`P0-R2-01` — zero Node `Buffer` dependency in sandboxed renderer!)
                  if (UTF8_ENCODER.encode(importContent).byteLength > MAX_IMPORT_FILE_BYTES) {
                    onValidationError('粘贴内容超出 4.8 MB 安全导入上限，请分批提交');
                    return;
                  }
                  const ok = await onImportOpmlOrCsv(importFormat, importContent);
                  if (ok) {
                    setImportContent('');
                  }
                }}
              >
                执行批量导入
              </button>
            </div>
          </div>

          {/* Current Subscribed Sources (soft non-destructive unsubscribe) */}
          <div>
            <div className="form-label" style={{ marginBottom: '6px' }}>
              当前已订阅源 ({sources.length}) · 取消订阅仅置 <code>subscribed=0</code>，绝不级联删除星标与历史摘要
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
                    flexWrap: 'wrap',
                    gap: '8px',
                    padding: '7px 10px',
                    borderBottom: '1px solid var(--border-subtle)',
                    fontSize: '12.5px',
                  }}
                >
                  <div style={{ minWidth: 0, wordBreak: 'break-word' }}>
                    <span className="platform-tag" style={{ marginRight: '6px' }}>
                      {src.platform}
                    </span>
                    <strong>{src.title}</strong>
                    {src.lastError && (
                      <span
                        style={{
                          marginLeft: '8px',
                          fontSize: '11px',
                          color: 'var(--semantic-danger)',
                        }}
                      >
                        ⚠ 同步异常: {src.lastError.slice(0, 80)}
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
  isTopmost: boolean;
  stackZIndex: number;
  settings: WorkbenchSettings;
  dshStatus: DshStatusInfo | null;
  telegramVault: TelegramVaultStatusPayload;
  onSaveSettings: (patch: Partial<WorkbenchSettings>) => Promise<boolean>;
  onSaveTelegramVault: (creds: TelegramCredentialsInput) => void;
  onClearTelegramVault: () => void;
  onPurgeCopilotHistory: () => void;
  onClose: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  isOpen,
  isTopmost,
  stackZIndex,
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

  useDialogFocusTrap(isOpen, isTopmost, cardRef);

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
      style={{
        zIndex: stackZIndex,
        pointerEvents: isTopmost ? 'auto' : 'none',
      }}
      onMouseDown={(e) => {
        if (isTopmost && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={cardRef}
        className="modal-card"
        style={{ width: 'min(680px, 94vw)' }}
        role="dialog"
        aria-modal="true"
        aria-hidden={!isTopmost ? true : undefined}
        aria-label="工作台与隐私安全设置"
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (isTopmost && e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          }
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
          <div className="settings-two-col-grid">
            <div className="form-field">
              <label className="form-label" htmlFor="setting-theme">
                阅读主题 (WCAG 2.1 AA 双主题校验)
              </label>
              <select
                id="setting-theme"
                className="form-select"
                value={settings.theme}
                onChange={(e) =>
                  void onSaveSettings({ theme: e.target.value as WorkbenchSettings['theme'] })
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
                  void onSaveSettings({ dshModel: e.target.value as WorkbenchSettings['dshModel'] })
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
              flexWrap: 'wrap',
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
              Telegram 公开频道列表 (无需登录即可拉取 <code>t.me/s/频道名</code>，逗号分隔)
            </label>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <input
                id="setting-tg-channels"
                type="text"
                className="form-input"
                style={{ flex: '1 1 160px' }}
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
                  void onSaveSettings({ telegramPublicChannels: list });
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
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px' }}>
              <span style={{ fontSize: '12.5px', fontWeight: 700 }}>
                <KeyRound size={13} style={{ verticalAlign: '-2px', marginRight: '5px' }} />
                Telegram Bot API 密钥环保险箱 (Electron <code>safeStorage</code> · 0600 落盘)
              </span>
              <span
                className={`prov-pill ${telegramVault.keyringAvailable ? 'verified' : 'caution'}`}
              >
                Keyring: {telegramVault.backend} (
                {telegramVault.configured
                  ? `已绑定会话 ${telegramVault.allowedChatId ?? ''}`
                  : '未配置'}
                )
              </span>
            </div>
            <div className="settings-vault-grid">
              <div className="form-field">
                <label className="form-label" htmlFor="tg-bot-token-input">
                  Telegram Bot Token
                </label>
                <input
                  id="tg-bot-token-input"
                  type="password"
                  className="form-input"
                  value={botToken}
                  onChange={(e) => setBotToken(e.target.value)}
                  placeholder="12345678:ABC-..."
                />
              </div>
              <div className="form-field">
                <label className="form-label" htmlFor="tg-chat-id-input">
                  受验证目标 chat_id
                </label>
                <input
                  id="tg-chat-id-input"
                  type="text"
                  className="form-input"
                  value={allowedChatId}
                  onChange={(e) => setAllowedChatId(e.target.value)}
                  placeholder="例如 987654321"
                />
              </div>
              <button
                type="button"
                className="btn btn-primary"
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
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px' }}>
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
                  style={{ flexShrink: 0, marginTop: '2px' }}
                  checked={sidecarEnabled}
                  onChange={(e) => setSidecarEnabled(e.target.checked)}
                />
                <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                  启用可选 WhatsApp 本地 <code>whatsmeow</code> Sidecar (严格限制 <code>127.0.0.1</code> + Bearer 鉴权)
                </span>
              </label>
            </div>
            <div
              style={{
                fontSize: '11.5px',
                color: 'var(--semantic-caution)',
                display: 'flex',
                alignItems: 'flex-start',
                gap: '6px',
              }}
            >
              <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: '2px' }} />
              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                风险提示：非官方多设备协议存在中度账号限制风险；默认建议仅使用免风险的 Linux D-Bus 桌面通知被动监听。
              </span>
            </div>
            <div className="settings-sidecar-grid">
              <div className="form-field">
                <label className="form-label" htmlFor="wa-sidecar-url-input">
                  本地回环 Sidecar 端点 (仅允许 127.0.0.1)
                </label>
                <input
                  id="wa-sidecar-url-input"
                  type="text"
                  className="form-input"
                  value={sidecarUrl}
                  onChange={(e) => setSidecarUrl(e.target.value)}
                  placeholder="http://127.0.0.1:18440 或 ws://127.0.0.1:18440"
                />
              </div>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() =>
                  void onSaveSettings({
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
