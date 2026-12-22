import React from 'react';
import { Bell, CircleCheck, X } from 'lucide-react';
import {
  groupSyncDiagnostics,
  useStrings,
  type DiagnosticSummary,
  type DiagnosticInput,
} from '../i18n/index.js';
import { useDialogFocusTrap } from './Overlays.js';

export function DiagnosticList({
  groups,
  actions,
}: {
  groups: DiagnosticSummary[];
  actions?: (key: string) => React.ReactNode;
}) {
  return (
    <div className="diagnostic-list">
      {groups.map((g) => {
        const heading = (
          <>
            {g.summary} <b className="count-chip">×{g.count}</b>
          </>
        );
        return (
          <div className="diagnostic" key={g.key}>
            {g.samples.length ? (
              <details>
                <summary>{heading}</summary>
                <ul>
                  {g.samples.map((s) => (
                    <li key={s}>{s}</li>
                  ))}
                </ul>
              </details>
            ) : (
              <div>{heading}</div>
            )}
            {actions?.(g.key)}
          </div>
        );
      })}
    </div>
  );
}

export function SessionWarnings({ warnings }: { warnings: DiagnosticInput[] }) {
  const t = useStrings();
  if (!warnings.length) return null;
  return (
    <div className="session-warnings">
      <DiagnosticList groups={groupSyncDiagnostics(warnings, t)} />
    </div>
  );
}

export function Notifications({
  isOpen,
  isTopmost,
  stackZIndex,
  onClose,
  onToggle,
  expanded,
  groups,
  busy,
  retry,
  clear,
  accounts,
}: {
  isOpen: boolean;
  isTopmost: boolean;
  stackZIndex: number;
  onClose: () => void;
  onToggle: () => void;
  expanded: boolean;
  groups: DiagnosticSummary[];
  busy: boolean;
  retry: (key?: string) => void;
  clear: () => void;
  accounts: () => void;
}) {
  const t = useStrings();
  const ref = React.useRef<HTMLDivElement>(null);
  const button = React.useRef<HTMLButtonElement>(null);
  const count = groups.reduce((n, g) => n + g.count, 0);
  useDialogFocusTrap(isOpen, isTopmost, ref, false);
  React.useEffect(() => {
    if (!isOpen || !isTopmost) return;
    // Announce the popover itself. Tab then moves to the first available action.
    ref.current?.focus();
  }, [isOpen, isTopmost]);
  React.useEffect(() => {
    if (!isOpen || !isTopmost) return;
    const outside = (e: Event) => {
      if (!ref.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node))
        onClose();
    };
    document.addEventListener('mousedown', outside);
    document.addEventListener('click', outside);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('click', outside);
    };
  }, [isOpen, isTopmost, onClose]);
  return (
    <>
      <button
        className="bell"
        ref={button}
        data-testid="notifications-bell"
        aria-label={t.notifications}
        aria-expanded={expanded}
        aria-haspopup="dialog"
        title={count ? count + ' ' + t.issues : t.notifications}
        onClick={onToggle}
      >
        <Bell />
        {count > 0 && <b>{count > 99 ? '99+' : count}</b>}
      </button>
      {isOpen && (
        <div
          className="notifications"
          role="dialog"
          ref={ref}
          aria-label={t.notifications}
          aria-hidden={!isTopmost}
          tabIndex={-1}
          style={{ zIndex: stackZIndex }}
          data-testid="notifications-popover"
        >
          <header className="row">
            <strong>{t.notifications}</strong>
            {count > 0 && (
              <>
                <button className="push" disabled={busy} onClick={() => retry()}>
                  {t.retryAll}
                </button>
                <button onClick={clear}>{t.clearAll}</button>
              </>
            )}
            <button aria-label={t.close} onClick={onClose}>
              <X />
            </button>
          </header>
          {!count ? (
            <p className="healthy">
              <CircleCheck />
              {t.healthy}
            </p>
          ) : (
            <DiagnosticList
              groups={groups}
              actions={(key) => (
                <div className="row">
                  <button disabled={busy} onClick={() => retry(key)}>
                    {t.retryOne}
                  </button>
                  <button onClick={accounts}>{t.openAccounts}</button>
                </div>
              )}
            />
          )}
        </div>
      )}
    </>
  );
}
