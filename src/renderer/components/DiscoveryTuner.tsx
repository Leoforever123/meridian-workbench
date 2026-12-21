import React from 'react';
import type { DiscoverySettings, SourceRecord } from '../../shared/types.js';
import type { InterestHub } from '../../shared/workbench.js';
import { Language, hubTitle, useStrings } from '../i18n/index.js';
export function DiscoveryTuner({
  settings,
  hubs,
  sources,
  includeFiltered,
  isRefreshing,
  onToggleIncludeFiltered,
  onRefresh,
}: {
  settings: DiscoverySettings;
  hubs: InterestHub[];
  sources: SourceRecord[];
  includeFiltered: boolean;
  isRefreshing: boolean;
  onToggleIncludeFiltered: (v: boolean) => void;
  onRefresh: (s: DiscoverySettings) => void;
}) {
  const t = useStrings(),
    locale = React.useContext(Language);
  const [prefs, set] = React.useState(settings),
    [topics, setTopics] = React.useState(settings.topics.join(', ')),
    [anchor, choose] = React.useState(settings.mode === 'topic_guided' ? 'custom' : '');
  return (
    <div className="tuner-panel stack">
      <strong>{t.preferences}</strong>
      <label>
        {t.anchor}
        <select
          value={anchor}
          onChange={(e) => {
            const id = e.target.value;
            choose(id);
            const hub = hubs.find((h) => h.id === id);
            if (hub)
              setTopics(
                [
                  hubTitle(hub, locale),
                  ...sources.filter((s) => hub.sourceIds.includes(s.id)).map((s) => s.title),
                ]
                  .slice(0, 16)
                  .join(', ')
              );
          }}
        >
          <option value="">{t.random}</option>
          {hubs.map((h) => (
            <option key={h.id} value={h.id}>
              {hubTitle(h, locale)}
            </option>
          ))}
          <option value="custom">{t.preferences}</option>
        </select>
      </label>
      {anchor && (
        <label>
          {t.topics}
          <input value={topics} onChange={(e) => setTopics(e.target.value)} />
        </label>
      )}
      {(['depth', 'recency', 'novelty'] as const).map((k) => {
        const key = (k + 'Slider') as 'depthSlider' | 'recencySlider' | 'noveltySlider';
        return (
          <label className="slider" key={k}>
            {t[k]}
            <input
              className="tuner-slider"
              type="range"
              value={prefs[key]}
              onChange={(e) => set({ ...prefs, [key]: +e.target.value })}
            />
            {prefs[key]}
          </label>
        );
      })}
      <label>
        <input
          type="checkbox"
          checked={prefs.runDshFilter}
          onChange={(e) => set({ ...prefs, runDshFilter: e.target.checked })}
        />
        {t.screen}
      </label>
      <label>
        <input
          type="checkbox"
          checked={includeFiltered}
          onChange={(e) => onToggleIncludeFiltered(e.target.checked)}
        />
        {t.showHidden}
      </label>
      <button
        className="primary"
        disabled={isRefreshing}
        onClick={() =>
          onRefresh({
            ...prefs,
            mode: anchor ? 'topic_guided' : 'zero_topic_serendipity',
            topics: anchor
              ? topics
                  .split(/[,，]/)
                  .map((s) => s.trim().slice(0, 64))
                  .filter(Boolean)
                  .slice(0, 16)
              : [],
          })
        }
      >
        {isRefreshing ? t.busy : t.refresh}
      </button>
    </div>
  );
}
