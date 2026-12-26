import type { AiEngineStatus, AiEngineSelection } from '../../core/ai/types.js';
import { AI_ENGINES, modelOverride } from '../../shared/types.js';
import { activeEngine, engineNames } from '../ai.js';
import { getMeridianApi } from '../meridian-api.js';
import { useStrings } from '../i18n/index.js';
import { MobileSettings } from './MobileSettings.js';
import { Smartphone, X, Search, RefreshCw, Check, BookOpen, Palette, Package, Sparkles, type LucideIcon } from 'lucide-react';
import React from 'react';
import type {
  FeedItem,
  WorkbenchSettings,
} from '../../shared/types.js';

const FOCUSABLE_SELECTOR =
  'button:not(:disabled):not([tabindex="-1"]), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), summary, a[href], [tabindex]:not([tabindex="-1"])';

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

export function dialogControls(container: HTMLElement) {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) => {
      if (
        element.matches(':disabled, input[type="hidden"]') ||
        Number(element.getAttribute('tabindex')) < 0 ||
        element.closest('[hidden], [inert], [aria-hidden="true"]')
      )
        return false;
      for (let node: HTMLElement | null = element; node; node = node.parentElement) {
        if (
          node.tagName === 'DETAILS' &&
          !node.hasAttribute('open') &&
          (element.parentElement !== node || node.querySelector(':scope > summary') !== element)
        )
          return false;
        const style = window.getComputedStyle?.(node) ?? node.style;
        if (style.display === 'none' || ['hidden', 'collapse'].includes(style.visibility))
          return false;
      }
      return !element.getClientRects || element.getClientRects().length > 0;
    }
  );
}

function focusFirstControlInContainer(container: HTMLElement | null): void {
  if (!container) return;
  const controls = dialogControls(container);
  if (controls.includes(document.activeElement as HTMLElement)) return;
  const first =
    controls.find((el) => el.matches('button[role="tab"][aria-selected="true"]')) ??
    controls.find((el) => el.matches('input:not([type="file"]), select, textarea')) ??
    controls[0];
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
          parentEl && dialogControls(parentEl).includes(removed.trigger)
        ) {
          removed.trigger.focus();
          return;
        }
        if (parentEl) {
          focusFirstControlInContainer(parentEl);
        }
      });
    };
  }, [autoFocusFirst, containerRef, isOpen]);

  React.useEffect(() => {
    if (!isOpen || !isTopmost) {
      return;
    }
    // A palette command can raise an already-mounted dialog. Keep focus restoration
    // in the same order as the visible layers, retaining the original outer trigger.
    const index = overlayFocusStack.findIndex((layer) => layer.token === tokenRef.current);
    if (index >= 0 && index < overlayFocusStack.length - 1) {
      const [raised] = overlayFocusStack.splice(index, 1);
      overlayFocusStack[index].trigger = raised.trigger;
      raised.trigger = null;
      overlayFocusStack.push(raised);
      needsInitialAutoFocusRef.current = autoFocusFirst;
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
      const focusables = dialogControls(containerRef.current);
      if (focusables.length === 0) {
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement as HTMLElement | null;
      if (ev.shiftKey) {
        if (!active || active === first || !focusables.includes(active)) {
          ev.preventDefault();
          last.focus();
        }
      } else if (!active || active === last || !focusables.includes(active)) {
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
  const matchedCommands = commands
    .filter((c) => !q || c.label.toLowerCase().includes(q) || c.hint.toLowerCase().includes(q))
    .sort((a, b) => Number(b.label.toLowerCase() === q) - Number(a.label.toLowerCase() === q));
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
  bodyClassName = 'modal-body',
  children,
}: DialogProps & { title: string; id: string; bodyClassName?: string; children: React.ReactNode }) {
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
        <div className={bodyClassName}>{children}</div>
      </div>
    </div>
  );
}
interface TreeTab<T> {
  id: T;
  label: string;
  shortLabel: string;
  icon: LucideIcon;
  group?: string;
  count?: number;
}

export function TreeDialog<T extends string>({
  id, title, tabs, current, change, children, headerAction, ...dialog
}: DialogProps & {
  id: string;
  title: string;
  tabs: TreeTab<T>[];
  current: T;
  change: (id: T) => void;
  children: React.ReactNode;
  headerAction?: React.ReactNode;
}) {
  const nav = React.useRef<HTMLDivElement>(null);
  const pane = React.useRef<HTMLElement>(null);
  React.useLayoutEffect(() => {
    if (pane.current) pane.current.scrollTop = 0;
  }, [current]);
  const [horizontal, setHorizontal] = React.useState(false);
  React.useLayoutEffect(() => {
    if (!dialog.isOpen) return;
    const update = () => setHorizontal(window.innerWidth <= 700);
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [dialog.isOpen]);
  React.useLayoutEffect(() => {
    const active = nav.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
    if (nav.current?.contains(document.activeElement)) active?.focus();
    active?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [current, horizontal, dialog.isOpen]);

  function navigate(e: React.KeyboardEvent, i: number) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    let next: number;
    switch (e.key) {
      case 'ArrowUp':
      case 'ArrowLeft': next = (i + tabs.length - 1) % tabs.length; break;
      case 'ArrowDown':
      case 'ArrowRight': next = (i + 1) % tabs.length; break;
      case 'Home': next = 0; break;
      case 'End': next = tabs.length - 1; break;
      default: return;
    }
    e.preventDefault();
    change(tabs[next].id);
  }

  return (
    <Dialog {...dialog} title={title} id={id} bodyClassName="tree-modal-shell">
      <div
        className="tree-nav"
        ref={nav}
        role="tablist"
        aria-label={title}
        aria-orientation={horizontal ? 'horizontal' : 'vertical'}
      >
        {tabs.map(({ id: key, label, shortLabel, group, icon: Icon, count }, i) => (
          <React.Fragment key={key}>
            {group && <strong className="tree-group" role="presentation">{group}</strong>}
            <button
              type="button"
              role="tab"
              id={id + '-' + key}
              data-testid={id + '-' + key}
              aria-label={count === undefined ? label : label + ' (' + count + ')'}
              aria-selected={current === key}
              aria-controls={id + '-pane'}
              tabIndex={current === key ? 0 : -1}
              onClick={() => change(key)}
              onKeyDown={(e) => navigate(e, i)}
            >
              <Icon aria-hidden="true" />
              {horizontal ? shortLabel : label}
              {count !== undefined && <span className="count-chip push">{count}</span>}
            </button>
          </React.Fragment>
        ))}
      </div>
      <section
        ref={pane}
        className="tree-pane modal-body"
        role="tabpanel"
        id={id + '-pane'}
        aria-labelledby={id + '-' + current}
      >
        <header className="row">
          <h3>{tabs.find((tab) => tab.id === current)?.label}</h3>
          {headerAction}
        </header>
        {children}
      </section>
    </Dialog>
  );
}

export type SettingsSection = 'general' | 'appearance' | 'assistant' | 'extensions' | 'mobile';

function SettingRow({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string | null;
  children: React.ReactNode;
}) {
  return (
    <div className="setting-row">
      <div>
        <strong>{title}</strong>
        {hint && <small>{hint}</small>}
      </div>
      {children}
    </div>
  );
}

export interface SettingsModalProps extends DialogProps {
  initialSection?: SettingsSection;
  onSectionChange: (section: SettingsSection) => void;
  renderPacks: (tab: SettingsSection) => React.ReactNode;
  onChooseFolder: () => void;
  settings: WorkbenchSettings;
  engines: AiEngineStatus[];
  checkingEngines: boolean;
  onRefresh: () => void;
  onSaveSettings: (patch: Partial<WorkbenchSettings>) => Promise<boolean>;
  onPurgeCopilotHistory: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  initialSection: section = 'general',
  onSectionChange,
  renderPacks,
  onChooseFolder,
  isOpen,
  isTopmost,
  stackZIndex,
  settings,
  engines,
  checkingEngines,
  onRefresh,
  onSaveSettings,
  onPurgeCopilotHistory,
  onClose,
}) => {
  const [confirm, setConfirm] = React.useState(false);
  const t = useStrings();
  React.useLayoutEffect(() => {
    setConfirm(false);
  }, [isOpen, section]);

  return (
    <TreeDialog<SettingsSection>
      {...{ isOpen, isTopmost, stackZIndex, onClose }}
      title={t.settings}
      id="settings"
      current={section}
      tabs={[
        { group: t.workbench, id: 'general', label: t.general, shortLabel: t.generalShort, icon: BookOpen },
        { id: 'appearance', label: t.appearance, shortLabel: t.appearanceShort, icon: Palette },
        { group: t.capabilities, id: 'assistant', label: t.engines, shortLabel: t.assistantShort, icon: Sparkles },
        { id:'mobile',label:settings.locale==='zh-CN'?'移动端配对':'Mobile pairing',shortLabel:settings.locale==='zh-CN'?'移动端':'Mobile',icon:Smartphone },
        { id: 'extensions', label: t.extensions, shortLabel: t.extensionsShort, icon: Package },
      ]}
      change={onSectionChange}
      headerAction={section === 'assistant' && (
        <button
          className="push"
          disabled={checkingEngines}
          onClick={onRefresh}
          data-testid="refresh-engines"
        >
          <RefreshCw />
          {checkingEngines ? t.checkingEngines : t.checkEngines}
        </button>
      )}
    >
      {renderPacks(section)}
      {section === 'mobile' && <MobileSettings settings={settings} save={onSaveSettings}/>}
      {section === 'general' && (
        <section className="inset-card settings-group">
          <SettingRow title={t.autoTranslate} hint={t.translateHint}>
            <input
              type="checkbox"
              role="switch"
              aria-label={t.autoTranslate}
              data-testid="auto-translate"
              checked={settings.autoTranslateCover !== false}
              onChange={(e) => void onSaveSettings({ autoTranslateCover: e.target.checked })}
            />
          </SettingRow>
          <SettingRow title={t.remoteImages} hint={t.remoteImagesHint}>
            <input
              type="checkbox"
              role="switch"
              aria-label={t.remoteImages}
              data-testid="auto-load-images"
              checked={settings.allowRemoteImages !== false}
              onChange={(e) => void onSaveSettings({ allowRemoteImages: e.target.checked })}
            />
          </SettingRow>
          <SettingRow title={t.folder} hint={settings.notesDirectory}>
            <button className="btn" data-testid="notes-folder" onClick={onChooseFolder}>
              {t.pickFolder}
            </button>
          </SettingRow>
          <SettingRow title={t.resetWidths} hint={t.resetHint}>
            <button
              data-testid="reset-panes"
              onClick={() =>
                void onSaveSettings({ sidebarWidth: null, streamWidth: null, assistantWidth: null })
              }
            >
              {t.resetAction}
            </button>
          </SettingRow>
        </section>
      )}
      {section === 'assistant' && (
        <>
          <EngineSettings {...{ engines, checkingEngines, settings, onSaveSettings }} />
          <section className="inset-card settings-group">
            <SettingRow title={t.assistant}>
              <button
                className="danger"
                onClick={() => {
                  if (confirm) {
                    onPurgeCopilotHistory();
                    setConfirm(false);
                  } else setConfirm(true);
                }}
              >
                {confirm ? t.confirmPurge : t.purge}
              </button>
            </SettingRow>
          </section>
        </>
      )}
    </TreeDialog>
  );
};

function EngineSettings({
  settings,
  engines,
  checkingEngines,
  onSaveSettings,
}: Pick<
  SettingsModalProps,
  'settings' | 'engines' | 'checkingEngines' | 'onSaveSettings'
>) {
  const t = useStrings();
  const selected = settings.aiEngine ?? 'auto';
  const active = activeEngine(settings, engines);
  const current = selected === 'auto' ? (active?.id ?? 'dsh') : selected;
  const engine = engines.find((e) => e.id === current);
  const presets = engine?.models ??
    (current === 'dsh' ? ['deepseek-flash', 'deepseek-v4-pro'] : []);
  const override = modelOverride(settings, current, presets);
  const model = override ?? (current === 'dsh' ? settings.dshModel : '');
  const [custom, setCustom] = React.useState(false);
  const [draft, setDraft] = React.useState(model);
  React.useEffect(() => {
    setCustom(false);
    setDraft(model);
  }, [current, selected, model]);
  const showCustom = custom || (!!model && !presets.includes(model));
  const select = (aiEngine: AiEngineSelection) => {
    if (aiEngine !== selected) void onSaveSettings({ aiEngine, aiModel: null });
  };
  const valid = /^[\w][\w./:@+-]{0,159}$/.test(draft.trim());

  return (
    <section className="engine-settings stack" data-testid="engine-settings">
      <div className="engine-grid" role="group" aria-label={t.engines}>
        <button
          data-testid="engine-auto"
          aria-pressed={selected === 'auto'}
          onClick={() => select('auto')}
        >
          <strong>{t.autoEngine}</strong>
          <span className="tag">{active ? engineNames[active.id] : t.engineLocal}</span>
          <small>{t.preferReady}</small>
        </button>
        {AI_ENGINES.map((id) => {
          const engine = engines.find((e) => e.id === id);
          const zeroTool = engine?.capabilities.zeroToolSandbox ?? (id === 'dsh' || id === 'claude');
          const ready = engine?.available && engine.accountReady;
          const status = !engine
            ? checkingEngines
              ? t.checkingEngines
              : t.unavailableEngine
            : !engine.installed
              ? t.notInstalled
              : ready
                ? t.engineReady
                : !engine.accountReady
                  ? t.needLogin
                  : t.unavailableEngine;
          const name = engine?.label ?? (id === 'dsh' ? 'DeepSeek Harness' : engineNames[id]);
          return (
            <button
              key={id}
              data-testid={'engine-' + id}
              aria-pressed={selected === id}
              title={[engine?.binaryPath, engine?.detail].filter(Boolean).join('\n')}
              onClick={() => select(id)}
            >
              <strong>{name}</strong>
              <span className={ready ? 'tag ready' : 'tag'}>{status}</span>
              <span className="tag capability">{zeroTool ? t.zeroToolSandbox : t.readOnlyCli}</span>
              <small title={engine?.version ?? ''}>
                {engine?.version?.match(/\d+\.\d+(?:\.\d+)?/)?.[0] ?? engine?.version}
              </small>
            </button>
          );
        })}
      </div>
      <div className="field-pair">
        <label>
          {t.model} · {engineNames[current]}
          <select
            id={current === 'dsh' ? 'setting-dsh-model' : 'setting-ai-model'}
            value={showCustom ? '@custom' : model}
            onChange={(e) => {
              const value = e.target.value;
              if (value === '@custom') {
                setCustom(true);
                setDraft(override ?? '');
                return;
              }
              setCustom(false);
              void onSaveSettings(
                current === 'dsh'
                  ? { aiEngine: current, aiModel: null, dshModel: value as WorkbenchSettings['dshModel'] }
                  : { aiEngine: value ? current : selected, aiModel: value || null }
              );
            }}
          >
            {current !== 'dsh' && (
              <option value="">
                {engine?.defaultModel ? `${t.defaultModel} (${engine.defaultModel})` : t.defaultModel}
              </option>
            )}
            {presets.map((m) => (
              <option key={m} value={m}>
                {current === 'dsh' && m === 'deepseek-flash' ? 'V4.1-Flash'
                  : current === 'dsh' && m === 'deepseek-v4-pro' ? 'V4-Pro' : m}
              </option>
            ))}
            <option value="@custom">{t.customModel}</option>
          </select>
        </label>
        {current === 'dsh' && (
          <label>
            {t.provider}
            <select
              id="setting-dsh-provider"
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
        )}
        {showCustom && (
          <form
            className="custom-model"
            onSubmit={(e) => {
              e.preventDefault();
              if (valid) void onSaveSettings({ aiEngine: current, aiModel: draft.trim() });
            }}
          >
            <label>
              {t.customModel}
              <input
                maxLength={160}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                aria-invalid={!!draft && !valid}
              />
            </label>
            <button className="primary" aria-label={t.save} disabled={!valid}>
              <Check />
            </button>
          </form>
        )}
      </div>
      <label>
        {t.translationEngine}
        <select
          data-testid="translation-engine"
          value={settings.translationEngine ?? 'ai'}
          onChange={(e) =>
            void onSaveSettings({ translationEngine: e.target.value === 'fast' ? 'fast' : 'ai' })
          }
        >
          <option value="ai">{t.preferAi}</option>
          <option value="fast">{t.fastTranslate}</option>
        </select>
      </label>
      <small>{t.translationHint}</small>
      <p className="engine-note">{t.engineHint}</p>
    </section>
  );
}
