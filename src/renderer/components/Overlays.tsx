import { getMeridianApi } from '../meridian-api.js';
import { useStrings } from '../i18n/index.js';
import { X, Search } from 'lucide-react';
import React from 'react';
import type {
  TelegramCredentialsInput,
  TelegramVaultStatusPayload,
} from '../../shared/ipc-contract.js';
import type { DshStatusInfo, FeedItem, WorkbenchSettings } from '../../shared/types.js';

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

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
  const t = useStrings();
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

  const q = query.trim().toLowerCase();
  const [results, setResults] = React.useState<FeedItem[]>([]);
  React.useEffect(() => {
    let live = true;
    setResults([]);
    if (!isOpen || !q) return;
    const api = getMeridianApi();
    if (!api.queryStream) return;
    void api
      .queryStream({
        scope: { kind: 'all' },
        groupBy: 'timeline',
        searchQuery: q.slice(0, 256),
        limit: 8,
      })
      .then((page) => {
        if (live) setResults(page.groups.flatMap((g) => g.items));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [q, isOpen]);
  if (!isOpen) return null;
  const matchedCommands = commands.filter(
    (c) => !q || c.label.toLowerCase().includes(q) || c.hint.toLowerCase().includes(q)
  );
  const localItems = q
    ? items
        .filter(
          (it) =>
            it.title.toLowerCase().includes(q) ||
            (it.author ?? '').toLowerCase().includes(q) ||
            (it.venue ?? '').toLowerCase().includes(q)
        )
        .slice(0, 8)
    : [];

  const matchedItems = [
    ...localItems,
    ...results.filter((item) => !localItems.some((i) => i.id === item.id)),
  ].slice(0, 8);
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
        data-testid="palette"
        aria-label={t.commands}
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
          <label
            htmlFor="palette-search-field"
            style={{ display: 'inline-flex', alignItems: 'center' }}
          >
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
            aria-label={t.find}
            className="palette-search-input"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
            placeholder={t.find}
            maxLength={256}
          />
          <span className="keycap">ESC</span>
        </div>

        <div
          id="palette-results-list"
          role="listbox"
          aria-label={t.results}
          style={{ maxHeight: '342px', paddingBottom: '4px', overflowY: 'auto' }}
        >
          {matchedCommands.map((cmd, idx) => (
            <button
              data-testid={'cmd-' + cmd.id}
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
                data-testid={'search-result-' + it.id}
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
                <span className="platform-tag">{it.venue || t[it.partition]}</span>
              </button>
            );
          })}

          {totalEntries === 0 && (
            <div style={{ padding: '20px', textAlign: 'center', color: 'var(--ink-tertiary)' }}>
              {t.nothing}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

interface DialogProps {
  isOpen: boolean;
  isTopmost: boolean;
  stackZIndex: number;
  onClose: () => void;
}
export function Dialog({
  isOpen,
  isTopmost,
  stackZIndex,
  onClose,
  title,
  id,
  children,
}: DialogProps & { title: string; id: string; children: React.ReactNode }) {
  const ref = React.useRef<HTMLDivElement>(null),
    t = useStrings();
  useDialogFocusTrap(isOpen, isTopmost, ref);
  if (!isOpen) return null;
  return (
    <div
      className="modal-backdrop"
      style={{ zIndex: stackZIndex }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && isTopmost) onClose();
      }}
    >
      <div
        className={'modal-card ' + id}
        role="dialog"
        data-testid={id}
        aria-modal="true"
        aria-hidden={!isTopmost || undefined}
        aria-label={title}
        ref={ref}
      >
        <header className="modal-header">
          <h2>{title}</h2>
          <button aria-label={t.close} onClick={onClose}>
            <X />
          </button>
        </header>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}
export interface SettingsModalProps {
  onChooseFolder: () => void;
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
  onChooseFolder,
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
  const t = useStrings();
  React.useEffect(() => {
    setConfirm('');
    if (!isOpen) return;
    setChannelsText(settings.telegramPublicChannels.join('\n'));
    setSidecarEnabled(settings.whatsappSidecarEnabled);
    setSidecarUrl(settings.whatsappSidecarUrl);
    setBotToken('');
    setAllowedChatId(telegramVault.allowedChatId ?? '');
  }, [isOpen]);
  const [confirm, setConfirm] = React.useState('');
  return (
    <Dialog {...{ isOpen, isTopmost, stackZIndex, onClose }} title={t.settings} id="settings">
      <div>
        <label>
          <input
            type="checkbox"
            data-testid="auto-translate"
            checked={settings.autoTranslateCover !== false}
            onChange={(e) => void onSaveSettings({ autoTranslateCover: e.target.checked })}
          />
          {t.autoTranslate}
        </label>
        <small>{t.translateHint}</small>
      </div>
      <h3>{t.folder}</h3>
      <div className="row">
        {settings.notesDirectory}
        <button className="btn" data-testid="notes-folder" onClick={onChooseFolder}>
          {t.pickFolder}
        </button>
      </div>
      <h3>
        {t.assistant} · {dshStatus?.accountReady ? t.ready : t.local}
      </h3>
      <div className="row">
        <label>
          {t.model}
          <select
            id="setting-dsh-model"
            value={settings.dshModel}
            onChange={(e) =>
              void onSaveSettings({ dshModel: e.target.value as WorkbenchSettings['dshModel'] })
            }
          >
            <option value="deepseek-flash">V4.1-Flash</option>
            <option value="deepseek-v4-pro">V4-Pro</option>
          </select>
        </label>
        <label>
          {t.provider}
          <select
            value={settings.dshProvider}
            onChange={(e) =>
              void onSaveSettings({
                dshProvider: e.target.value as WorkbenchSettings['dshProvider'],
              })
            }
          >
            <option value="deepseek-account">DeepSeek</option>
            <option value="deepseek-official">{t.official}</option>
          </select>
        </label>
      </div>
      <button
        onClick={() => {
          if (confirm === 'purge') {
            onPurgeCopilotHistory();
            setConfirm('');
          } else setConfirm('purge');
        }}
      >
        {confirm === 'purge' ? t.confirmPurge : t.purge}
      </button>
      <h3>{t.privacy}</h3>
      <label>
        <input
          type="checkbox"
          checked={settings.imCloudAiConsent}
          onChange={(e) => void onSaveSettings({ imCloudAiConsent: e.target.checked })}
        />
        {t.cloud}
      </label>
      <label>
        {t.channels}
        <textarea value={channelsText} onChange={(e) => setChannelsText(e.target.value)} />
      </label>
      <div className="row">
        <label>
          {t.botToken}
          <input
            id="tg-bot-token-input"
            type="password"
            autoComplete="off"
            placeholder={t.botToken}
            value={botToken}
            onChange={(e) => setBotToken(e.target.value)}
          />
        </label>
        <label>
          {t.chatId}
          <input
            id="tg-chat-id-input"
            placeholder={t.chatId}
            value={allowedChatId}
            onChange={(e) => setAllowedChatId(e.target.value)}
          />
        </label>
      </div>
      <div className="row">
        {!telegramVault.keyringAvailable ? (
          t.locked
        ) : (
          <button
            disabled={!botToken.trim() || !allowedChatId.trim()}
            onClick={() => {
              onSaveTelegramVault({
                mode: 'bot',
                botToken: botToken.trim(),
                allowedChatId: allowedChatId.trim(),
              });
              setBotToken('');
            }}
          >
            {t.vault}
          </button>
        )}
        {telegramVault.configured && (
          <button
            onClick={() => {
              if (confirm === 'vault') {
                onClearTelegramVault();
                setConfirm('');
              } else setConfirm('vault');
            }}
          >
            {confirm === 'vault' ? t.confirmVault : t.clearVault}
          </button>
        )}
      </div>
      <label>
        <input
          type="checkbox"
          checked={sidecarEnabled}
          onChange={(e) => setSidecarEnabled(e.target.checked)}
        />
        {t.sidecar}
      </label>
      {sidecarEnabled && (
        <label>
          {t.address}
          <input value={sidecarUrl} onChange={(e) => setSidecarUrl(e.target.value)} />
        </label>
      )}
      <button
        className="btn primary"
        onClick={async () => {
          if (
            await onSaveSettings({
              telegramPublicChannels: channelsText
                .split(/[,\n]/)
                .map((s) => s.trim())
                .filter(Boolean),
              whatsappSidecarEnabled: sidecarEnabled,
              whatsappSidecarUrl: sidecarUrl,
            })
          )
            onClose();
        }}
      >
        {t.save}
      </button>
    </Dialog>
  );
};
