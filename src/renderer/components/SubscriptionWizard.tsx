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
  AmbiguousPodcastCandidate,
} from '../../shared/types.js';
import type { InterestHub } from '../../shared/workbench.js';
import { useStrings, Language, hubTitle } from '../i18n/index.js';
import { getMeridianApi } from '../meridian-api.js';
import { Dialog } from './Overlays.js';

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
  const state = status?.verification;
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
      <strong>{providers[platform]}</strong> · {label}
      {progress && (
        <>
          {' '}
          · {progress.phase === 'failed' ? t.syncError : t[progress.phase]} {progress.count}
        </>
      )}
      {report && (
        <div>
          {t.imported} {report.imported} · {t.updated} {report.updated} · {t.skipped}{' '}
          {report.skipped} · {t.errors} {report.failed ?? (report.authenticated ? 0 : 1)}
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
type Tab = 'urlTab' | 'loginTab' | 'bulkTab';
interface Props {
  returnToLogin: boolean;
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
  onAddManualSource: (payload: SourceInput) => Promise<boolean>;
  onUnsubscribeSource: (id: string) => void;
  onMute: (s: SourceRecord) => void;
  onSyncSession: (p: Provider, login?: boolean) => void;
  onImportOpmlOrCsv: (format: 'opml' | 'youtube_csv', content: string) => Promise<boolean>;
  onResolveAmbiguous: (id: string, option: AmbiguousPodcastCandidate['options'][number]) => void;
  onDismissAmbiguous: (id: string) => void;
  onValidationError: (msg: string) => void;
  packs: React.ReactNode;
}
export function SubscriptionWizard(p: Props) {
  const api = getMeridianApi(),
    t = useStrings(),
    locale = React.useContext(Language);
  const [tab, setTab] = React.useState<Tab>('urlTab'),
    [address, setAddress] = React.useState(''),
    [youtube, setYoutube] = React.useState(false);
  const [preview, setPreview] = React.useState<Preview>(),
    [medium, setMedium] = React.useState<Medium>('article'),
    [title, setTitle] = React.useState(''),
    [mute, setMute] = React.useState(false),
    [hubIds, setHubs] = React.useState<string[]>([]);
  const [pending, setPending] = React.useState(false),
    [error, setError] = React.useState(false);
  const [format, setFormat] = React.useState<'opml' | 'youtube_csv'>('opml'),
    [content, setContent] = React.useState('');
  const [entries, setEntries] = React.useState<Outline[]>([]),
    [included, setIncluded] = React.useState<string[]>([]);
  const request = React.useRef(0);
  const urlOrHandle = normalizeAddress(address, youtube);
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
  function bulk(value: string) {
    request.current++;
    setPending(false);
    setContent(value);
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
      setMedium(detectedMedium(source));
    } catch {
      if (seq === request.current) setError(true);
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
    if (format === 'opml' && !entries.length && typeof api.previewOpml === 'function') {
      const seq = ++request.current;
      setPending(true);
      try {
        const { sources } = await api.previewOpml({ content });
        if (request.current !== seq) return;
        setEntries(sources);
        setIncluded(sources.map((s) => s.canonicalHandle));
        setError(!sources.length);
      } catch {
        if (request.current === seq) setError(true);
      } finally {
        if (request.current === seq) setPending(false);
      }
      return;
    }
    const body =
      entries.length && included.length !== entries.length
        ? selectiveOpml(entries.filter((s) => included.includes(s.canonicalHandle)))
        : content;
    if (await p.onImportOpmlOrCsv(format, body)) bulk('');
  }
  React.useEffect(() => {
    if (p.isOpen) setTab(p.returnToLogin ? 'loginTab' : 'urlTab');
  }, [p.isOpen, p.returnToLogin]);
  return (
    <Dialog {...p} title={t.connect} id="wizard">
      <div className="row tabs" role="tablist">
        {(['urlTab', 'loginTab', 'bulkTab'] as const).map((k) => (
          <button
            key={k}
            data-testid={k}
            role="tab"
            aria-selected={tab === k}
            onClick={() => {
              setTab(k);
              setError(false);
            }}
          >
            {t[k]}
          </button>
        ))}
      </div>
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
              if (
                await p.onAddManualSource({
                  urlOrHandle,
                  medium: medium === detectedMedium(preview) ? undefined : medium,
                  hubIds,
                  title: title.trim(),
                  muteFromAll: mute,
                })
              ) {
                change('');
                setHubs([]);
                setMute(false);
              } else setError(true);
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
            <small>{t.examples}</small>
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
              <>
                <div className="row">
                  <label>
                    {t.name}
                    <input
                      maxLength={256}
                      value={title}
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
                          {t[m === 'article' ? 'newsletter' : m === 'audio' ? 'podcast' : m]}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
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
                <button
                  className="primary"
                  data-testid="subscribe"
                  disabled={!title.trim() || busy}
                >
                  {busy ? t.busy : t.subscribe}
                </button>
              </>
            )}
          </form>
          <details>
            <summary>
              {t.manage} · {p.sources.length}
            </summary>
            {p.sources.map((s) => (
              <div key={s.id} className="source-row">
                <strong>{s.title}</strong>
                <div className="row">
                  <label>
                    <input type="checkbox" checked={!!s.muteFromAll} onChange={() => p.onMute(s)} />
                    {t.mute}
                  </label>
                  <button onClick={() => p.onUnsubscribeSource(s.id)}>{t.unsubscribe}</button>
                </div>
              </div>
            ))}
          </details>
        </>
      )}
      {tab === 'loginTab' && (
        <>
          <strong>
            ① {t.login} → ② {t.complete} → ③ {t.sync}
          </strong>
          <small>{t.stayHint}</small>
          {platforms.map((platform) => (
            <div className="source-row" key={platform}>
              <SessionInfo
                platform={platform}
                status={p.sessions[platform]}
                progress={p.progress[platform]}
                report={p.reports[platform]}
              />
              <div className="row">
                <button
                  disabled={p.isBusy}
                  className="primary"
                  data-testid={'login-' + platform}
                  onClick={() => p.onSyncSession(platform, true)}
                >
                  {t.login}
                </button>
                <button
                  data-testid={'sync-' + platform}
                  disabled={p.isBusy}
                  onClick={() => p.onSyncSession(platform)}
                >
                  {t.sync}
                </button>
              </div>
            </div>
          ))}
          {p.ambiguousPodcasts.map((c) => (
            <section key={c.candidateId}>
              <h3>
                {t.verifyShow} · {c.spotifyTitle}
              </h3>
              {c.options.map((o) => (
                <button
                  data-testid="resolve-podcast"
                  disabled={p.isBusy}
                  key={o.feedUrl}
                  onClick={() => p.onResolveAmbiguous(c.candidateId, o)}
                >
                  {o.title} · {o.author}
                </button>
              ))}
              <button onClick={() => p.onDismissAmbiguous(c.candidateId)}>{t.skip}</button>
            </section>
          ))}
          <div className="row">
            {t.fallback}
            {['UID', '@handle', 'RSS', 'OPML'].map((label) => (
              <button
                key={label}
                onClick={() => {
                  if (label === 'OPML') setTab('bulkTab');
                  else {
                    setTab('urlTab');
                    setYoutube(label === '@handle');
                    change(label === 'UID' ? 'uid:' : label === '@handle' ? '@' : '');
                  }
                }}
              >
                {label}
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
                setFormat(e.target.value as typeof format);
                bulk(content);
              }}
            >
              <option value="opml">OPML</option>
              <option value="youtube_csv">YouTube CSV</option>
            </select>
          </label>
          <FilePicker
            onRead={(value) => {
              setFormat(/<opml\b/i.test(value) ? 'opml' : 'youtube_csv');
              bulk(value);
            }}
            accept=".opml,.xml,.csv"
          />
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
              : format === 'opml' && !entries.length && typeof api.previewOpml === 'function'
                ? t.preview
                : t.import}
          </button>
          {p.packs}
        </>
      )}
      {error && <p role="alert">{t.invalid}</p>}
    </Dialog>
  );
}
