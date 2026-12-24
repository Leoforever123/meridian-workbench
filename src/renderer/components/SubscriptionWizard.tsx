import React from 'react';
import type {
  Provider,
  SessionStatus,
  SyncProgress,
  WorkbenchApi,
} from '../../shared/ipc-contract.js';
import type {
  SourceRecord,
  Medium,
  SessionSyncReport,
  SessionDiscoveryReport,
  SessionSelection,
  AmbiguousPodcastCandidate,
} from '../../shared/types.js';
import type { InterestHub } from '../../shared/workbench.js';
import { SubscriptionPicker, SubscriptionManager, useSelection } from './SubscriptionLists.js';
import { sessionEntries } from '../i18n/index.js';
import { SessionWarnings } from './Notifications.js';
import { Rss, LogIn, FileInput, ListChecks } from 'lucide-react';
import {
  useStrings,
  Language,
  hubTitle,
  displaySource,
  subscriptionError,
  syncProblem,
  syncTotals,
} from '../i18n/index.js';
import { getMeridianApi } from '../meridian-api.js';
import { TreeDialog } from './Overlays.js';

export const providers = { bilibili: 'Bilibili', youtube: 'YouTube', spotify: 'Spotify' };
export const platforms = Object.keys(providers) as Provider[];
type SourceInput = Parameters<WorkbenchApi['subscribeSource']>[0];
type Preview = Awaited<ReturnType<WorkbenchApi['previewSource']>>;
type Outline = Awaited<ReturnType<WorkbenchApi['previewOpml']>>['sources'][number];
export function SessionInfo({
  platform,
  status,
  progress,
  report,
}: {
  platform: Provider;
  status?: SessionStatus;
  progress?: SyncProgress;
  report?: SessionSyncReport;
}) {
  const t = useStrings();
  const state =
    report?.authenticated && (!status || status.verification === 'unknown')
      ? 'verified'
      : status?.verification;
  const label =
    state === 'verified'
      ? t.verified
      : state === 'checking'
        ? t.check
        : state === 'failed'
          ? t.syncError
          : state === 'unauthenticated'
            ? t.unauthenticated
            : status?.cookieHint
              ? t.cookie
              : t.unknownSession;
  return (
    <div role="status" className="session-info">
      <strong>{providers[platform]}</strong>{' '}
      <span className="tag">{state === 'unauthenticated' ? t.signedOut : label}</span>
      {progress && !report && (
        <>
          {' '}
          ·{' '}
          {progress.phase === 'completed' && progress.count !== undefined
            ? t.foundCount.replace('{n}', String(progress.count))
            : progress.phase === 'failed'
              ? t.syncError
              : t[progress.phase]}
        </>
      )}
      {report && (
        <div>
          {report.authenticated
            ? syncTotals(t, report.imported, report.failed) +
              ' · ' +
              t.updated +
              ' ' +
              report.updated +
              ' · ' +
              t.skipped +
              ' ' +
              report.skipped
            : report.failureKind === 'unauthenticated'
              ? t.unauthenticated
              : t.syncError}
          <SessionWarnings warnings={sessionEntries(report)} />
        </div>
      )}
    </div>
  );
}
export function normalizeAddress(raw: string, youtube: boolean) {
  const address = raw.trim();
  if (/^\d{3,16}$/.test(address)) return 'uid:' + address;
  if (address.startsWith('@') && youtube) return 'https://www.youtube.com/' + address;
  if (/^(?:[\w-]+\.)+[a-z]{2,}(?:\/|$)/i.test(address)) return 'https://' + address;
  return address;
}
export function Checks({
  options,
  values,
  set,
}: {
  options: { id: string; title: string }[];
  values: string[];
  set: (v: string[]) => void;
}) {
  return (
    <div className="checks">
      {options.map(({ id, title }) => (
        <label key={id}>
          <input
            type="checkbox"
            checked={values.includes(id)}
            onChange={(e) =>
              set(e.target.checked ? [...values, id] : values.filter((v) => v !== id))
            }
          />
          {title}
        </label>
      ))}
    </div>
  );
}
const maxBytes = 4_800_000;
export function FilePicker({
  onRead,
  accept,
  max = maxBytes,
}: {
  onRead: (s: string) => void;
  accept: string;
  max?: number;
}) {
  const fileRef = React.useRef<HTMLInputElement>(null);
  const t = useStrings(),
    [error, setError] = React.useState(false);
  return (
    <>
      <button
        id={max === maxBytes ? 'sources-file-picker-btn' : undefined}
        className="btn"
        type="button"
        onClick={() => fileRef.current?.click()}
      >
        {t.chooseFile}
      </button>
      <input
        hidden
        ref={fileRef}
        id={max === maxBytes ? 'sources-hidden-file-input' : undefined}
        aria-label={t.chooseFile}
        type="file"
        accept={accept}
        onChange={async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          e.target.value = '';
          if (file.size > max) {
            setError(true);
            return;
          }
          try {
            onRead(await file.text());
            setError(false);
          } catch {
            setError(true);
          }
        }}
      />
      {error && <span role="alert">{t.tooBig}</span>}
    </>
  );
}
function selectiveOpml(entries: Outline[]) {
  const escape = (v: string) =>
    v
      .replaceAll('&', '&amp;')
      .replaceAll('"', '&quot;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;');
  return (
    '<opml version="2.0"><body>' +
    entries
      .map(
        (o) =>
          '<outline type="rss" text="' + escape(o.title) + '" xmlUrl="' + escape(o.feedUrl!) + '"/>'
      )
      .join('') +
    '</body></opml>'
  );
}
function selectiveCsv(entries: Outline[]) {
  return entries
    .map((e) =>
      [e.canonicalHandle.slice('channel:'.length), e.siteUrl, e.title]
        .map((v) => '"' + v.replaceAll('"', '""') + '"')
        .join(',')
    )
    .join('\n');
}
type Tab = 'urlTab' | 'loginTab' | 'bulkTab' | 'manage';
interface Props {
  returnToLogin: boolean;
  discovery?: SessionDiscoveryReport;
  onImportSelection: (payload: SessionSelection) => void;
  onCancelPicker: () => void;
  onBatchUnsubscribe: (ids: string[]) => Promise<string[]>;
  isOpen: boolean;
  isTopmost: boolean;
  stackZIndex: number;
  onClose: () => void;
  sources: SourceRecord[];
  hubs: InterestHub[];
  isBusy: boolean;
  sessions: Partial<Record<Provider, SessionStatus>>;
  progress: Partial<Record<Provider, SyncProgress>>;
  reports: Partial<Record<Provider, SessionSyncReport>>;
  ambiguousPodcasts: AmbiguousPodcastCandidate[];
  onAddManualSource: (
    payload: SourceInput
  ) => Promise<true | 'offline' | 'connectionError' | 'failed'>;
  onRetrySession: (platform: Provider) => void;
  candidateErrors: Record<string, string>;
  onUnsubscribeSource: (id: string) => void;
  onMute: (s: SourceRecord) => void;
  onSyncSession: (p: Provider, login?: boolean) => void;
  onImportOpmlOrCsv: (format: 'opml' | 'youtube_csv', content: string) => Promise<boolean>;
  onResolveAmbiguous: (id: string, option: AmbiguousPodcastCandidate['options'][number]) => void;
  onDismissAmbiguous: (id: string) => void;
  onValidationError: (msg: string) => void;
  onOpenPacks: () => void;
}
export function SubscriptionWizard(p: Props) {
  const api = getMeridianApi(),
    t = useStrings(),
    locale = React.useContext(Language);
  const [tab, setTab] = React.useState<Tab>('urlTab'),
    [address, setAddress] = React.useState(''),
    [youtube, setYoutube] = React.useState(false);
  const selectedIds = useSelection();
  const selectedHubs = useSelection();
  React.useEffect(() => {
    const candidates = p.discovery?.candidates ?? [];
    selectedIds.replace(
      candidates.length <= 10 ? candidates.filter((c) => !c.alreadySubscribed).map((c) => c.id) : []
    );
    selectedHubs.clear();
  }, [p.discovery]);
  const [preview, setPreview] = React.useState<Preview>(),
    [medium, setMedium] = React.useState<Medium>('article'),
    [title, setTitle] = React.useState(''),
    [mute, setMute] = React.useState(false),
    [hubIds, setHubs] = React.useState<string[]>([]);
  const [pending, setPending] = React.useState(false),
    [error, setError] = React.useState<
      false | 'invalid' | 'failed' | 'offline' | 'connectionError'
    >(false);
  const [format, setFormat] = React.useState<'opml' | 'youtube_csv'>('opml'),
    [buffers, setBuffers] = React.useState({ opml: '', youtube_csv: '' });
  const content = buffers[format];
  const [entries, setEntries] = React.useState<Outline[]>([]),
    [included, setIncluded] = React.useState<string[]>([]);
  const request = React.useRef(0);
  const urlOrHandle = normalizeAddress(address, youtube);
  function mediumLabel(value: Medium) {
    return t[value === 'article' ? 'newsletter' : value === 'audio' ? 'podcast' : value];
  }
  function detectedMedium(source: Preview): Medium {
    if (source.kind === 'paper') return 'paper';
    if (source.documents) return 'document';
    if (source.kind === 'video') return 'video';
    return source.kind === 'podcast' ? 'audio' : 'article';
  }
  function change(value: string) {
    request.current++;
    setPending(false);
    setAddress(value);
    setPreview(undefined);
    setError(false);
  }
  function bulk(value: string, target = format) {
    request.current++;
    setPending(false);
    setBuffers((prev) => ({ ...prev, [target]: value }));
    setEntries([]);
    setError(false);
  }
  async function detect() {
    const seq = ++request.current;
    setPending(true);
    setError(false);
    try {
      const source = await api.previewSource({ urlOrHandle });
      if (seq !== request.current) return;
      setPreview(source);
      setTitle(source.title);
      if (source.previous) {
        setHubs([]);
        setMute(false);
      }
      setMedium(detectedMedium(source));
    } catch (err) {
      if (seq === request.current) setError(subscriptionError(String(err), 'invalid'));
    } finally {
      if (seq === request.current) setPending(false);
    }
  }
  const busy = pending || p.isBusy;
  async function runImport() {
    if (new TextEncoder().encode(content).length > maxBytes) {
      p.onValidationError(t.tooBig);
      return;
    }
    if (!entries.length && typeof api.previewOpml === 'function') {
      const seq = ++request.current;
      setPending(true);
      try {
        const { sources } = await api.previewOpml({ content, format });
        if (request.current !== seq) return;
        setEntries(sources);
        setIncluded(sources.map((s) => s.canonicalHandle));
        setError(sources.length ? false : 'invalid');
      } catch {
        if (request.current === seq) setError('invalid');
      } finally {
        if (request.current === seq) setPending(false);
      }
      return;
    }
    const body =
      entries.length && included.length !== entries.length
        ? (format === 'opml' ? selectiveOpml : selectiveCsv)(
            entries.filter((s) => included.includes(s.canonicalHandle))
          )
        : content;
    if (await p.onImportOpmlOrCsv(format, body)) bulk('');
  }
  React.useEffect(() => {
    if (p.isOpen) setTab(p.returnToLogin || p.discovery ? 'loginTab' : 'urlTab');
  }, [p.isOpen, p.returnToLogin, p.discovery]);
  return (
    <TreeDialog<Tab>
      {...p}
      title={t.connect}
      id="wizard"
      current={tab}
      tabs={[
        { group: t.addSources, id: 'urlTab', label: t.urlTab, shortLabel: t.urlShort, icon: Rss },
        { id: 'loginTab', label: t.loginTab, shortLabel: t.loginShort, icon: LogIn },
        { id: 'bulkTab', label: t.bulkTab, shortLabel: t.bulkShort, icon: FileInput },
        { group: t.manageSources, id: 'manage', label: t.manage, shortLabel: t.manageShort, icon: ListChecks, count: p.sources.length },
      ]}
      change={(id) => {
        setTab(id);
        setError(false);
      }}
    >
      {tab === 'manage' && <SubscriptionManager {...p} busy={busy} />}
      {tab === 'urlTab' && (
        <>
          <form
            className="stack sources-add-form"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!preview) {
                await detect();
                return;
              }
              setError(false);
              const outcome = await p.onAddManualSource({
                urlOrHandle,
                medium: preview.previous || medium !== detectedMedium(preview) ? medium : undefined,
                hubIds,
                title: title.trim(),
                muteFromAll: mute,
              });
              if (outcome === true) {
                change('');
                setHubs([]);
                setMute(false);
              } else setError(outcome);
            }}
          >
            <label htmlFor="add-src-url">{t.url}</label>
            <input
              id="add-src-url"
              placeholder="https://…   ·   owner/repo   ·   @name"
              value={address}
              maxLength={2048}
              disabled={p.isBusy}
              onChange={(e) => change(e.target.value)}
            />
            <div className="row hint-chips">
              {[
                [t.youtubeUser, '@'],
                [t.uid, 'uid:'],
                [t.githubRepo, 'https://github.com/'],
                [t.feedLink, 'https://'],
              ].map(([label, value]) => (
                <button
                  type="button"
                  key={label}
                  onClick={() => {
                    setYoutube(value === '@');
                    change(value);
                    document.getElementById('add-src-url')?.focus();
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            {address.trim().startsWith('@') && (
              <label>
                {t.account}
                <select
                  value={youtube ? 'yt' : 'gh'}
                  onChange={(e) => {
                    setYoutube(e.target.value === 'yt');
                    change(address);
                  }}
                >
                  <option value="gh">{t.githubUser}</option>
                  <option value="yt">{t.youtubeUser}</option>
                </select>
              </label>
            )}
            {!preview ? (
              <button className="primary" data-testid="detect" disabled={!address.trim() || busy}>
                {busy ? t.busy : t.detect}
              </button>
            ) : (
              <section className="inset-card stack">
                <div className="field-pair">
                  <label>
                    {t.name}
                    <input
                      maxLength={256}
                      value={title === preview.title ? displaySource(title, t) : title}
                      onChange={(e) => setTitle(e.target.value)}
                    />
                  </label>
                  <label>
                    {t.medium}
                    <select
                      id="add-src-kind"
                      value={medium}
                      onChange={(e) => setMedium(e.target.value as Medium)}
                    >
                      {(['article', 'video', 'audio', 'paper', 'document'] as const).map((m) => (
                        <option key={m} value={m}>
                          {mediumLabel(m)}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                {preview.previous && (
                  <small>
                    {t.previous} · {mediumLabel(preview.previous.medium)}
                    {preview.previous.muteFromAll && ' · ' + t.mute}
                    {p.hubs
                      .filter((h) => preview.previous!.hubIds.includes(h.id))
                      .map((h) => ' · ' + hubTitle(h, locale))}
                  </small>
                )}
                <h3>{t.sample}</h3>
                {preview.sampleItems?.length ? (
                  <ul>
                    {preview.sampleItems.map((s, i) => (
                      <li key={i}>{s}</li>
                    ))}
                  </ul>
                ) : (
                  <small>{t.noSample}</small>
                )}
                <h3>{t.interests}</h3>
                <Checks
                  options={p.hubs.map((h) => ({ id: h.id, title: hubTitle(h, locale) }))}
                  values={hubIds}
                  set={setHubs}
                />
                <label>
                  <input
                    type="checkbox"
                    checked={mute}
                    onChange={(e) => setMute(e.target.checked)}
                  />
                  {t.mute}
                </label>
                <small>{t.muteHint}</small>
                <button
                  className="primary"
                  data-testid="subscribe"
                  disabled={!title.trim() || busy}
                >
                  {busy ? t.busy : t.subscribe}
                </button>
              </section>
            )}
          </form>
        </>
      )}
      {tab === 'loginTab' && p.discovery && (
        <SubscriptionPicker
          report={p.discovery}
          selection={selectedIds}
          targets={selectedHubs}
          hubs={p.hubs}
          busy={busy}
          back={p.onCancelPicker}
          submit={p.onImportSelection}
        />
      )}
      {tab === 'loginTab' && !p.discovery && (
        <>
          <ol className="steps">
            {[t.signInStep, t.chooseStep, t.importStep].map((step, i) => (
              <li key={step}>
                <b>{i + 1}</b>
                {step}
              </li>
            ))}
          </ol>
          {platforms.map((platform) => {
            const report = p.reports[platform];
            const session = p.sessions[platform];
            const readyToRead =
              session?.verification !== 'unauthenticated' &&
              (session?.verification === 'verified' || session?.cookieHint || report?.authenticated);
            const retryFeeds = !!report?.failedSourceIds?.length;
            const retryProvider =
              report &&
              !retryFeeds &&
              (!report.authenticated ||
                report.warnings.length ||
                report.failed ||
                report.feedErrors?.length ||
                report.failureKind === 'blocked' ||
                report.failureKind === 'invalid_surface');
            return (
              <div className="inset-card platform-card" key={platform}>
                <SessionInfo
                  platform={platform}
                  status={session}
                  progress={p.progress[platform]}
                  report={report}
                />
                <div className="row">
                  <button
                    className={readyToRead ? 'secondary' : 'primary'}
                    disabled={p.isBusy}
                    data-testid={'login-' + platform}
                    onClick={() => p.onSyncSession(platform, true)}
                  >
                    {t.login}
                  </button>
                  <button
                    className={readyToRead ? 'primary' : 'secondary'}
                    data-testid={'sync-' + platform}
                    disabled={p.isBusy}
                    onClick={() => p.onSyncSession(platform)}
                  >
                    {typeof api.discoverSessionSubscriptions === 'function'
                      ? t.readFollowings
                      : retryProvider
                        ? t.retry
                        : t.sync}
                  </button>
                  {retryFeeds && (
                    <button
                      data-testid={'retry-feeds-' + platform}
                      disabled={p.isBusy}
                      onClick={() => p.onRetrySession(platform)}
                    >
                      {t.retryFeeds}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
          {p.ambiguousPodcasts.map((c) => (
            <section key={c.candidateId}>
              <h3>
                {t.verifyShow} · {c.spotifyTitle}
              </h3>
              {p.candidateErrors[c.candidateId] && (
                <p role="alert">
                  {t.retryShow} · {syncProblem(p.candidateErrors[c.candidateId], t)}
                </p>
              )}
              {c.options.map((o) => (
                <button
                  data-testid="resolve-podcast"
                  disabled={p.isBusy}
                  key={o.feedUrl}
                  onClick={() => p.onResolveAmbiguous(c.candidateId, o)}
                >
                  {p.candidateErrors[c.candidateId] && t.retry + ' · '}
                  {o.title} · {o.author}
                </button>
              ))}
              <button
                data-testid="skip-podcast"
                disabled={p.isBusy}
                onClick={() => p.onDismissAmbiguous(c.candidateId)}
              >
                {t.skip}
              </button>
            </section>
          ))}
          <div className="row login-shortcuts">
            <span>{t.fallback}</span>
            {['UID', '@handle', 'RSS', 'OPML'].map((label) => (
              <button
                key={label}
                onClick={() => {
                  if (label === 'OPML') {
                    setTab('bulkTab');
                    setFormat('opml');
                    bulk(buffers.opml, 'opml');
                  } else {
                    setTab('urlTab');
                    setYoutube(label === '@handle');
                    change(label === 'UID' ? 'uid:' : label === '@handle' ? '@' : '');
                  }
                }}
              >
                {label === 'UID' ? t.uid : label === '@handle' ? t.youtubeUser : label}
              </button>
            ))}
          </div>
        </>
      )}
      {tab === 'bulkTab' && (
        <>
          <label>
            {t.format}
            <select
              id="import-format-select"
              value={format}
              onChange={(e) => {
                const next = e.target.value as typeof format;
                setFormat(next);
                bulk(buffers[next], next);
              }}
            >
              <option value="opml">OPML</option>
              <option value="youtube_csv">YouTube CSV</option>
            </select>
          </label>
          <div className="import-zone">
            <FilePicker
              onRead={(value) => {
                const next = /<opml\b/i.test(value) ? 'opml' : 'youtube_csv';
                setFormat(next);
                bulk(value, next);
              }}
              accept=".opml,.xml,.csv"
            />
            <small>OPML · YouTube CSV</small>
          </div>
          <label htmlFor="opml-csv-textarea">{t.paste}</label>
          <textarea
            id="opml-csv-textarea"
            placeholder={t.paste}
            rows={4}
            value={content}
            disabled={p.isBusy}
            onChange={(e) => bulk(e.target.value)}
          />
          {!!entries.length && (
            <Checks
              options={entries.map((o) => ({ id: o.canonicalHandle, title: o.title }))}
              values={included}
              set={setIncluded}
            />
          )}
          <button
            className="primary"
            id="sources-batch-import-btn"
            disabled={busy || !content.trim() || (!!entries.length && !included.length)}
            onClick={() => void runImport()}
          >
            {busy
              ? t.busy
              : !entries.length && typeof api.previewOpml === 'function'
                ? t.preview
                : t.import}
          </button>
          <button onClick={p.onOpenPacks}>{t.extensions}</button>
        </>
      )}
      {error && <p role="alert">{t[error]}</p>}
    </TreeDialog>
  );
}
