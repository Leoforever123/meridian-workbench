import React from 'react';
import { Segments } from './Segments.js';
import { Check, ChevronDown, RefreshCw, Download, ArrowUp, ArrowDown } from 'lucide-react';
import {
  Language,
  useStrings,
  hubTitle,
  displaySource,
  syncProblem,
  type Strings,
} from '../i18n/index.js';
import type { SourceRecord, WorkbenchSettings } from '../../shared/types.js';
import { sourceDisplayLabels } from '../../shared/reading.js';
import type {
  InterestHub,
  Analysis,
  HighlightQuery,
  MarkdownInput,
} from '../../shared/workbench.js';
import type { WorkbenchApi } from '../../shared/ipc-contract.js';
import { getMeridianApi } from '../meridian-api.js';
import { Checks, FilePicker } from './SubscriptionWizard.js';
import { MarkdownArticle } from './MarkdownArticle.js';
type Result<K extends keyof WorkbenchApi> = Awaited<ReturnType<NonNullable<WorkbenchApi[K]>>>;
export type Plugins = Result<'listPlugins'>;
export type Themes = Result<'listThemes'>;
export function HighlightsCard({
  query,
  revision,
  coverRevision,
  cite,
  share,
}: {
  query: HighlightQuery;
  revision: number;
  coverRevision: number;
  cite: (id: string) => void;
  share: (v: MarkdownInput) => void;
}) {
  const api = getMeridianApi(),
    t = useStrings();
  const [open, setOpen] = React.useState(true),
    [data, setData] = React.useState<Analysis>(),
    [loading, setLoading] = React.useState(false),
    [error, setError] = React.useState(false);
  const [expanded, expand] = React.useState(false);
  const sequence = React.useRef(0);
  const lastRefreshRef = React.useRef(false);
  const manualPending = React.useRef(false);
  const lastEvidence = React.useRef<number>(undefined);
  function load(refresh = false) {
    const id = ++sequence.current;
    lastRefreshRef.current = refresh;
    manualPending.current = refresh;
    setLoading(true);
    setError(false);
    void (refresh ? api.refreshHighlights(query) : api.getHighlights(query))
      .then((v) => {
        if (id === sequence.current) setData(v);
      })
      .catch(() => {
        if (id === sequence.current) setError(true);
      })
      .finally(() => {
        if (id === sequence.current) {
          manualPending.current = false;
          setLoading(false);
        }
      });
  }
  React.useEffect(() => {
    // New evidence supersedes a request. Display-only updates must let a manual refresh finish.
    if (
      lastEvidence.current === revision &&
      (manualPending.current || (error && lastRefreshRef.current))
    )
      return;
    lastEvidence.current = revision;
    load();
  }, [revision, coverRevision, query.allowTranslate]);
  React.useEffect(
    () => () => {
      sequence.current++;
    },
    []
  );
  // Keep citations visible alongside long local excerpts. Expand to see the full Markdown.
  const bullets =
    data?.provenance === 'local_extractive'
      ? data.markdown.split('\n').map((line) => line.match(/^- (.+?) ((?:\[\d+\])+)$/))
      : [];
  const canCondense = bullets.every(Boolean) && bullets.length >= 3;
  return (
    <section className="highlights" data-testid="highlights">
      <header className="row">
        <button onClick={() => setOpen(!open)} aria-expanded={open}>
          <ChevronDown className={open ? '' : 'closed'} />
          <strong>{t.highlights}</strong>
        </button>
        <button
          className="push"
          aria-label={t.refresh}
          title={t.refresh}
          data-testid="refresh-highlights"
          disabled={loading}
          onClick={() => load(true)}
        >
          <RefreshCw />
        </button>
        <button
          disabled={!data?.citations.length}
          title={t.export}
          aria-label={t.export}
          data-testid="export-highlights"
          onClick={() =>
            data &&
            share({
              title: t.highlights,
              markdown: data.markdown,
              citations: data.citations,
              locale: data.locale,
            })
          }
        >
          <Download />
        </button>
      </header>
      {open && error && (
        <div role="alert">
          {t.failed} <button onClick={() => load(lastRefreshRef.current)}>{t.refresh}</button>
        </div>
      )}
      {open &&
        (loading && !data ? (
          <small>{t.loading}</small>
        ) : (
          data && (
            <>
              {canCondense && !expanded ? (
                <ul className="highlight-list">
                  {bullets.slice(0, 3).map((match, i) => (
                    <li key={i}>
                      <span>{match![1].replaceAll('**', '')}</span>
                      <MarkdownArticle
                        markdown={match![2]}
                        citations={data.citations}
                        onCite={cite}
                      />
                    </li>
                  ))}
                </ul>
              ) : (
                <MarkdownArticle
                  markdown={data.markdown}
                  citations={data.citations}
                  onCite={cite}
                />
              )}
              {canCondense && (
                <button
                  className="filter-pill"
                  aria-expanded={expanded}
                  onClick={() => expand(!expanded)}
                >
                  {expanded ? t.collapse : t.expand}
                </button>
              )}
            </>
          )
        ))}
    </section>
  );
}
export function HubForm({
  hub,
  hubs,
  sources,
  bridges,
  done,
}: {
  hub?: InterestHub;
  hubs: InterestHub[];
  sources: SourceRecord[];
  bridges: Result<'listBridgeSources'>;
  done: (id?: string) => void;
}) {
  const api = getMeridianApi(),
    t = useStrings();
  const [title, name] = React.useState(hub?.title ?? ''),
    [titleEn, english] = React.useState(hub?.titleEn ?? ''),
    [sourceIds, setSources] = React.useState(hub?.sourceIds ?? []),
    [bridgeSourceIds, setBridges] = React.useState(hub?.bridgeSourceIds ?? []);
  const [confirm, setConfirm] = React.useState(false),
    [error, setError] = React.useState(false),
    [busy, setBusy] = React.useState(false);
  const [order, arrange] = React.useState(hubs.map((h) => h.id));
  const labels = React.useMemo(() => sourceDisplayLabels(sources), [sources]);
  const pos = order.indexOf(hub?.id ?? '');
  function move(delta: number) {
    const ids = [...order];
    ids.splice(pos + delta, 0, ...ids.splice(pos, 1));
    arrange(ids);
  }
  async function save(remove = false) {
    setBusy(true);
    try {
      if (hub && remove) {
        await api.deleteHub({ hubId: hub.id });
        done();
        return;
      }
      const input = {
        title: title.trim(),
        titleEn: titleEn.trim() || null,
        sourceIds,
        bridgeSourceIds,
      };
      const saved = hub
        ? await api.updateHub({ ...input, hubId: hub.id })
        : await api.createHub(input);
      if (hub && pos !== hubs.findIndex((h) => h.id === hub.id))
        await api.reorderHubs({ hubIds: order });
      done(saved.id);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <label>
        {t.name}
        <input
          data-testid="hub-name"
          value={title}
          maxLength={256}
          onChange={(e) => name(e.target.value)}
        />
      </label>
      <label>
        {t.english}
        <input value={titleEn} maxLength={256} onChange={(e) => english(e.target.value)} />
      </label>
      {hub && (
        <div className="row">
          <button data-testid="hub-up" disabled={pos <= 0} onClick={() => move(-1)}>
            <ArrowUp />
            {t.up}
          </button>
          {pos + 1} / {order.length}
          <button disabled={pos >= order.length - 1} onClick={() => move(1)}>
            <ArrowDown />
            {t.down}
          </button>
        </div>
      )}
      <h3>{t.choose}</h3>
      {!sources.length && <small>{t.noSources}</small>}
      <Checks
        options={sources.map((s) => ({ id: s.id, title: displaySource(labels.get(s.id)!, t) }))}
        values={sourceIds}
        set={setSources}
      />
      {!!bridges.length && (
        <>
          <h3>{t.messages}</h3>
          <Checks
            options={bridges.map((s) => ({ id: s.id, title: s.threadName }))}
            values={bridgeSourceIds}
            set={setBridges}
          />
        </>
      )}
      {error && <span role="alert">{t.failed}</span>}
      <div className="row">
        {hub && (
          <button
            data-testid="hub-remove"
            disabled={busy}
            onClick={() => (confirm ? void save(true) : setConfirm(true))}
          >
            {confirm ? t.removeHub : t.remove}
          </button>
        )}
        <button
          className="push primary"
          data-testid="save-hub"
          disabled={busy || !title.trim()}
          onClick={() => void save()}
        >
          {t.save}
        </button>
      </div>
    </>
  );
}
export function themeOptions(themes: Themes, t: Strings) {
  return [
    { id: 'dark', name: t.dark },
    { id: 'paper', name: t.paperTheme },
    { id: 'matcha', name: t.matcha },
    ...themes.filter((h) => h.id !== 'matcha'),
  ];
}
export function actionLabel(id: string, title: string, t: Strings) {
  return id === 'academic:evaluate' ? t.evaluate : id === 'developer:upgrade' ? t.upgrade : title;
}
export function Packs({
  hubs,
  plugins,
  themes,
  settings,
  switchTheme,
  reload,
}: {
  hubs: InterestHub[];
  plugins: Plugins;
  themes: Themes;
  settings: WorkbenchSettings;
  switchTheme: (id: string) => void;
  reload: () => Promise<void>;
}) {
  const api = getMeridianApi(),
    t = useStrings(),
    locale = React.useContext(Language);
  const [tab, setTab] = React.useState<'appearance' | 'extensions'>('appearance');
  const [raw, write] = React.useState(''),
    [preview, show] = React.useState<Result<'previewPlugin'>>(),
    [busy, wait] = React.useState(false),
    [status, notify] = React.useState('');
  function input(s: string) {
    write(s);
    show(undefined);
    notify('');
  }
  async function run(task: () => Promise<unknown>, refresh = true) {
    wait(true);
    notify('');
    try {
      await task();
      if (refresh) {
        await reload();
        notify(t.done);
      }
    } catch {
      notify(t.failed);
    } finally {
      wait(false);
    }
  }
  async function inspect() {
    const value = JSON.parse(raw);
    // A standalone token theme is packaged so it can be disabled and removed too.
    const manifest = value?.tokens
      ? { id: 'theme-' + value.id, name: value.name, version: '1.0.0', theme: value }
      : value;
    show(await api.previewPlugin({ manifest }));
  }
  async function exportHub(hubId: string) {
    const pack = await api.exportInterestPack({ hubId });
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(pack, null, 2)], { type: 'application/json' })
    );
    const a = document.createElement('a');
    a.href = url;
    a.download = 'meridian-plugin.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  async function follow(manifest: Plugins[number]['manifest']) {
    const ids: string[] = [];
    const errors: string[] = [];
    for (const s of manifest.sources) {
      try {
        const { source, syncRes } = await api.subscribeSource({
          title: s.title,
          urlOrHandle: s.canonicalInput ?? s.url,
          githubMode: s.githubMode,
        });
        ids.push(source.id);
        if (syncRes.error)
          errors.push(displaySource(s.title, t) + ' · ' + syncProblem(syncRes.error, t));
      } catch (err) {
        errors.push(
          displaySource(s.title, t) +
            ' · ' +
            syncProblem(err instanceof Error ? err.message : t.failed, t)
        );
      }
    }
    if (ids.length)
      await api.createHub({
        title: manifest.name,
        titleEn: manifest.titleEn,
        description: manifest.description,
        sourceIds: ids,
      });
    await reload();
    notify(
      t.added +
        ' ' +
        ids.length +
        ' · ' +
        t.errors +
        ' ' +
        errors.length +
        ' · ' +
        errors.join(' · ')
    );
  }
  const themesTab = tab === 'appearance';
  return (
    <>
      <Segments
        label={t.packs}
        current={tab}
        options={[
          { id: 'appearance', label: t.appearance },
          { id: 'extensions', label: t.extensions },
        ]}
        change={(id) => {
          setTab(id);
          notify('');
        }}
      />
      {themesTab ? (
        <div className="theme-grid">
          {themeOptions(themes, t).map((v) => {
            const active = v.id === (settings.customThemeId ?? settings.theme);
            const tokens = themes.find((theme) => theme.id === v.id)?.tokens;
            return (
              <button
                className="theme-card"
                key={v.id}
                data-testid={'preview-theme-' + v.id}
                aria-pressed={active}
                onClick={() => switchTheme(v.id)}
              >
                <span
                  className="theme-strip"
                  data-theme={tokens ? 'dark' : v.id}
                  style={tokens as React.CSSProperties}
                >
                  {['--bg-canvas', '--bg-surface-1', '--accent-signal'].map((key) => (
                    <i key={key} style={{ backgroundColor: 'var(' + key + ')' }} />
                  ))}
                </span>
                <span className="row">
                  {v.name}
                  {active && <Check className="push" />}
                </span>
              </button>
            );
          })}
        </div>
      ) : (
        <>
          {plugins.map(({ manifest: m, enabled, builtin }) => (
            <div className="inset-card pack-card stack" key={m.id} data-testid={'pack-' + m.id}>
              <strong className="row">
                {builtin && m.id === 'academic'
                  ? t.academic
                  : builtin && m.id === 'developer'
                    ? t.developer
                    : locale === 'en-US' && m.titleEn
                      ? m.titleEn
                      : m.name}
                <span className="tag">{m.version}</span>
                {enabled && <span className="tag pack-enabled">{t.enabled}</span>}
              </strong>
              {m.description && <p>{m.description}</p>}
              <small>
                {m.sources.length} {m.sources.length === 1 ? t.sourceCount : t.sourcesCount} ·{' '}
                {m.actions.length} {m.actions.length === 1 ? t.actionCount : t.actionsCount}
              </small>
              <div className="row">
                {!!m.sources.length && enabled && (
                  <button
                    className="primary"
                    disabled={busy}
                    onClick={() => void run(() => follow(m), false)}
                  >
                    {t.usePack}
                  </button>
                )}
                <button
                  className="secondary"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await api.setPluginEnabled({ id: m.id, enabled: !enabled });
                      if (enabled && m.theme && settings.customThemeId === m.theme.id)
                        switchTheme(settings.theme);
                    })
                  }
                >
                  {enabled ? t.disable : t.enable}
                </button>
                {!builtin && (
                  <button
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await api.removePlugin({ id: m.id });
                        if (m.theme && settings.customThemeId === m.theme.id)
                          switchTheme(settings.theme);
                      })
                    }
                  >
                    {t.uninstall}
                  </button>
                )}
              </div>
            </div>
          ))}
        </>
      )}
      {status && <p role="status">{status}</p>}
      <details className="inset-card pack-import" key={tab}>
        <summary>{themesTab ? t.themeJson : t.packJson + ' (meridian-plugin.json)'}</summary>
        <div className="stack">
          <FilePicker accept=".json" max={1000000} onRead={input} />
          <textarea
            aria-label={t.paste}
            placeholder={t.paste}
            data-testid="manifest"
            value={raw}
            onChange={(e) => input(e.target.value)}
          />
          {preview ? (
            <div className="stack">
              <strong>
                {preview.name} · {preview.version}
              </strong>
              {preview.description}
              {preview.sources.map((s, i) => (
                <small key={i}>
                  {displaySource(s.title, t)} · {new URL(s.url).host}
                </small>
              ))}
              {preview.actions.map((a) => (
                <div key={a.id}>
                  {a.title} · {a.prompt}
                </div>
              ))}
              {preview.theme && (
                <div className="row">
                  {preview.theme.name}
                  {Object.entries(preview.theme.tokens).map(([k, v]) => (
                    <span key={k} className="swatch" title={k} style={{ backgroundColor: v }} />
                  ))}
                </div>
              )}
              <button
                className="primary"
                data-testid="install-pack"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await api.installPlugin({ manifest: preview });
                    input('');
                  })
                }
              >
                {t.install}
              </button>
            </div>
          ) : (
            <button
              data-testid="preview-pack"
              disabled={busy || !raw.trim()}
              onClick={() => void run(inspect, false)}
            >
              {t.preview}
            </button>
          )}
          {!themesTab && (
            <>
              <h3>{t.packExport}</h3>
              <div className="row">
                {hubs.map((h) => (
                  <button
                    data-testid={'download-' + h.id}
                    key={h.id}
                    onClick={() => void run(() => exportHub(h.id), false)}
                  >
                    <Download />
                    {hubTitle(h, locale)}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      </details>
    </>
  );
}
