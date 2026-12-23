import React from 'react';
import { LoaderCircle, Pause, Play, X } from 'lucide-react';
import type { MediaTabSummary } from '../../shared/ipc-contract.js';
import type { FeedItem } from '../../shared/types.js';
import { useStrings } from '../i18n/index.js';
import { formatClockSeconds } from '../meridian-api.js';

export function PlaybackProgress({ item }: { item: FeedItem }) {
  const t = useStrings();
  const { playbackPositionSec: position = 0, playbackDurationSec: duration = 0 } = item;
  if (item.partition !== 'video' || !(position > 0 && duration > 0)) return null;
  const seconds = Math.min(position, duration);
  const label = formatClockSeconds(seconds) + ' / ' + formatClockSeconds(duration);
  return (
    <span
      className="playback-progress"
      role="progressbar"
      aria-label={t.playbackProgress}
      aria-valuenow={seconds}
      aria-valuemin={0}
      aria-valuemax={duration}
      aria-valuetext={label}
      title={label}
    >
      <span style={{ width: (seconds / duration) * 100 + '%' }} />
    </span>
  );
}

export function MediaTabs({
  tabs,
  activeTabId,
  onSelect,
  onClose,
}: {
  tabs: MediaTabSummary[];
  activeTabId: string | null;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
}) {
  const t = useStrings();
  const current = React.useRef<HTMLDivElement>(null);
  const active = tabs.find((tab) => tab.id === activeTabId);
  const [hint, setHint] = React.useState<string | null>(null);
  const shown = React.useRef(new Set<string>());
  const resumed = active?.resumedFromSec;
  React.useEffect(() => {
    if (!resumed || !activeTabId || shown.current.has(activeTabId)) {
      setHint(null);
      return;
    }
    shown.current.add(activeTabId);
    setHint(activeTabId);
    const timeout = setTimeout(() => setHint(null), 6000);
    return () => clearTimeout(timeout);
  }, [activeTabId, resumed]);
  React.useLayoutEffect(() => {
    current.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [activeTabId, hint, tabs.length]);
  return (
    <div className="media-strip" role="group" aria-label={t.mediaTabs}>
      <div className="media-tabs">
        {tabs.map((tab) => {
          const selected = tab.id === activeTabId;
          const status = tab.isPlaying ? t.playing : tab.isLoading ? t.loading : t.paused;
          const Icon = tab.isPlaying ? Play : tab.isLoading ? LoaderCircle : Pause;
          return (
            <div
              className="media-tab"
              key={tab.id}
              ref={selected ? current : null}
              data-active={selected}
            >
              <button
                className="media-tab-select"
                aria-pressed={selected}
                title={tab.title + ' · ' + status}
                aria-label={[tab.platform, tab.title, status].join(' · ')}
                onClick={() => onSelect(tab.id)}
              >
                <span className="media-dot" data-platform={tab.platform} />
                <span className="media-tab-title">{tab.title}</span>
                <Icon
                  aria-hidden="true"
                  className={tab.isPlaying ? 'playing' : tab.isLoading ? 'loading' : ''}
                />
              </button>
              <button
                className="media-tab-close"
                aria-label={t.close + ' ' + tab.title}
                title={t.close}
                onClick={() => onClose(tab.id)}
              >
                <X aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </div>
      {resumed && hint === activeTabId ? (
        <span role="status" className="media-resumed">
          {t.resumed} {formatClockSeconds(resumed)}
        </span>
      ) : null}
    </div>
  );
}
