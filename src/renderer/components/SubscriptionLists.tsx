import React from 'react';
import { Search } from 'lucide-react';
import type { SessionDiscoveryReport, SessionSelection, SourceRecord } from '../../shared/types.js';
import type { InterestHub } from '../../shared/workbench.js';
import { sourceDisplayLabels } from '../../shared/reading.js';
import { Language, displaySource, hubTitle, useStrings } from '../i18n/index.js';
import { SessionWarnings } from './Notifications.js';

export function useSelection(initial: string[] = []) {
  const [chosen, set] = React.useState(() => new Set(initial));
  return {
    chosen,
    replace: (ids: string[]) => set(new Set(ids)),
    clear: () => set(new Set<string>()),
    toggle: (id: string) =>
      set((prev) => {
        const next = new Set(prev);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    add: (ids: string[]) => set((prev) => new Set([...prev, ...ids])),
  };
}
function ListControls({
  placeholder,
  search,
  change,
  filter,
  filters,
  choose,
  select,
  clear,
  busy,
}: {
  placeholder: string;
  search: string;
  change: (q: string) => void;
  filter: string;
  filters: string[];
  choose: (filter: string) => void;
  select: () => void;
  clear: () => void;
  busy: boolean;
}) {
  const t = useStrings();
  return (
    <>
      <div className="list-search">
        <Search />
        <input
          type="search"
          aria-label={placeholder}
          placeholder={placeholder}
          value={search}
          onChange={(e) => change(e.target.value)}
        />
      </div>
      <div className="row filter-row">
        {filters.map((f) => (
          <button
            className="filter-pill"
            key={f}
            aria-pressed={filter === f}
            onClick={() => choose(f)}
          >
            {f}
          </button>
        ))}
        <button className="push" disabled={busy} onClick={select}>
          {t.selectVisible}
        </button>
        <button disabled={busy} onClick={clear}>
          {t.clearAll}
        </button>
      </div>
    </>
  );
}

export function SubscriptionPicker({
  report,
  selection,
  targets,
  hubs,
  busy,
  back,
  submit,
}: {
  report: SessionDiscoveryReport;
  selection: ReturnType<typeof useSelection>;
  targets: ReturnType<typeof useSelection>;
  hubs: InterestHub[];
  busy: boolean;
  back: () => void;
  submit: (input: SessionSelection) => void;
}) {
  const t = useStrings(),
    locale = React.useContext(Language);
  const { platform, candidates, warnings } = report;
  const fresh = candidates.filter((c) => !c.alreadySubscribed);
  const [search, change] = React.useState('');
  const filters = [t.allFilter, t.notSubscribed, t.subscribed];
  const [filter, choose] = React.useState(0);
  const shown = candidates.filter(
    (c) =>
      (!filter || c.alreadySubscribed === (filter === 2)) &&
      [c.title, c.subtitle, c.id].join(' ').toLowerCase().includes(search.trim().toLowerCase())
  );
  const selected = candidates.filter((c) => selection.chosen.has(c.id));
  return (
    <section className="stack picker" data-testid="subscription-picker">
      <div className="row">
        <span className="tag">
          {{ bilibili: 'Bilibili', youtube: 'YouTube', spotify: 'Spotify' }[platform]}
        </span>
        <strong>
          {t.loadedCount
            .replace('{n}', String(candidates.length))
            .replace('{m}', String(candidates.length - fresh.length))}
        </strong>
      </div>
      <SessionWarnings
        warnings={
          report.totalReported && report.totalReported > candidates.length && !warnings.length
            ? [t.limitedList.replace('{n}', String(report.totalReported))]
            : warnings
        }
      />
      <ListControls
        {...{ search, change, filters, busy }}
        placeholder={t.findCreator}
        filter={filters[filter]}
        choose={(v) => choose(filters.indexOf(v))}
        select={() => selection.add(shown.filter((c) => !c.alreadySubscribed).map((c) => c.id))}
        clear={selection.clear}
      />
      {candidates.length > 10 && !selected.length && (
        <small>{platform === 'bilibili' ? t.pickHint : t.pickShows}</small>
      )}
      <div className="choice-list">
        {!shown.length && <p>{t.nothing}</p>}
        {shown.map((c) => (
          <label key={c.id} className="choice-row">
            <input
              type="checkbox"
              checked={selection.chosen.has(c.id)}
              disabled={busy || c.alreadySubscribed}
              onChange={() => selection.toggle(c.id)}
              data-testid={'candidate-' + c.id}
            />
            <span>
              <strong>{c.title}</strong>
              <small>
                {c.subtitle || c.publisher || c.channelId || (c.uid ? 'UID ' + c.uid : c.id)}
              </small>
            </span>
            {c.alreadySubscribed && <small className="tag push">{t.subscribed}</small>}
          </label>
        ))}
      </div>
      {!!hubs.length && (
        <div className="row">
          <small>{t.joinHubs}</small>
          {hubs.map((h) => (
            <button
              key={h.id}
              className="filter-pill"
              disabled={busy}
              aria-pressed={targets.chosen.has(h.id)}
              onClick={() => targets.toggle(h.id)}
            >
              {hubTitle(h, locale)}
            </button>
          ))}
        </div>
      )}
      <footer className="row action-footer">
        <strong aria-live="polite">{t.chosen.replace('{n}', String(selected.length))}</strong>
        <button className="push" disabled={busy} onClick={back}>
          {t.pickerBack}
        </button>
        <button
          className="primary"
          data-testid="import-selected"
          disabled={busy || !selected.length}
          onClick={() => submit({ platform, candidates: selected, hubIds: [...targets.chosen] })}
        >
          {t.importStep} ({selected.length})
        </button>
      </footer>
    </section>
  );
}

export function SubscriptionManager({
  sources,
  busy,
  onMute,
  onUnsubscribeSource,
  onBatchUnsubscribe,
}: {
  sources: SourceRecord[];
  busy: boolean;
  onMute: (s: SourceRecord) => void;
  onUnsubscribeSource: (id: string) => void;
  onBatchUnsubscribe: (ids: string[]) => Promise<string[]>;
}) {
  const t = useStrings();
  const [search, change] = React.useState('');
  const [filter, choose] = React.useState(0);
  const labels = React.useMemo(() => sourceDisplayLabels(sources), [sources]);
  const filters = [
    t.allFilter,
    'Bilibili',
    'YouTube',
    t.newsletter,
    t.podcast,
    t.paper,
    t.failedFilter,
  ];
  const selection = useSelection();
  const shown = sources.filter(
    (s) =>
      [
        true,
        s.platform === 'bilibili',
        s.platform === 'youtube',
        s.kind === 'newsletter',
        s.kind === 'podcast',
        s.kind === 'paper',
        !!s.lastError,
      ][filter] &&
      [s.title, s.canonicalHandle, s.siteUrl, labels.get(s.id)]
        .join(' ')
        .toLowerCase()
        .includes(search.trim().toLowerCase())
  );
  const ids = sources.filter((s) => selection.chosen.has(s.id)).map((s) => s.id);
  return (
    <section className="stack">
      <ListControls
        {...{ search, change, filters, busy }}
        filter={filters[filter]}
        placeholder={t.findSource}
        choose={(v) => choose(filters.indexOf(v))}
        select={() => selection.add(shown.map((s) => s.id))}
        clear={selection.clear}
      />
      <div className="choice-list manage-list">
        {!shown.length && <p>{t.nothing}</p>}
        {shown.map((s) => (
          <div className="choice-row source-row" key={s.id}>
            <label>
              <input
                type="checkbox"
                checked={selection.chosen.has(s.id)}
                disabled={busy}
                onChange={() => selection.toggle(s.id)}
              />
              <strong>{displaySource(labels.get(s.id)!, t)}</strong>
            </label>
            <i
              className={'status-dot ' + (s.lastError ? 'error' : 'active')}
              role="img"
              title={s.lastError || t.healthy}
              aria-label={s.lastError || t.healthy}
            />
            <label title={t.muteHint}>
              <input
                type="checkbox"
                disabled={busy}
                checked={!!s.muteFromAll}
                onChange={() => onMute(s)}
              />
              {t.hideSource}
            </label>
            <button disabled={busy} onClick={() => onUnsubscribeSource(s.id)}>
              {t.unsubscribe}
            </button>
          </div>
        ))}
      </div>
      <footer className="row action-footer">
        <button
          className="push danger"
          data-testid="batch-unsubscribe"
          disabled={busy || !ids.length}
          onClick={() => void onBatchUnsubscribe(ids).then(selection.replace)}
        >
          {t.batchUnsubscribe} ({ids.length})
        </button>
      </footer>
    </section>
  );
}
