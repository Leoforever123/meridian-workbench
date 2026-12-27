import { parseStrictPublicHttpsUrl } from '../../../src/shared/url-policy';
import React, { useMemo, useState, useRef, useEffect } from 'react';
import { View, BackHandler, useWindowDimensions, AccessibilityInfo, Linking } from 'react-native';
import { router, useIsFocused, usePreventRemove } from 'expo-router';
import { LinearGradient } from 'expo-linear-gradient';
import { WebView } from 'react-native-webview';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withTiming,
  withSequence,
  withSpring,
  type SharedValue,
} from 'react-native-reanimated';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { scheduleOnRN } from 'react-native-worklets';
import { hapticMedium, hapticTick } from '../haptics';
import { normalizeLinkedImages } from '../../../src/shared/linked-images';
import { readerScript } from '../readerDocument';
import { safeThumbnail } from '../thumbnail';
import Pdf from 'react-native-pdf';
import * as Clipboard from 'expo-clipboard';
import { marked, Renderer } from 'marked';
import katex from 'katex';
import { bundled } from '../theme/bundled';
import {
  readerEvent,
  nextReaderItem,
  prevReaderItem,
  type Source,
  cached,
  type Scope,
  type Provenance,
  type Anchor,
  type Mode,
  type Item,
  CitationStack,
  content,
  initialColumn,
  citePage,
} from '../model';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { nextArticleLabels, exampleText, errorText, modeLabel, tagLabel, type Tr } from '../i18n';
import {
  ChevronLeft,
  ChevronRight,
  ArrowLeft,
  Star,
  Translate,
  Ask,
  Sparkles,
  PdfIcon,
  FontIcon,
  Book,
  MoreHorizontal,
} from './icons';
import { uid, store, cachePdf, generate, translate, blocks } from '../runtime';
import {
  ScalePressable,
  useUI,
  Panel,
  Line,
  Field,
  Row,
  T,
  Btn,
  DockButton,
  SegmentedBar,
  styles,
} from './ui';
import { Assistant, Appearance } from './Assistant';
import { CompletionButton, InertialWheelPicker } from './interactions';
import { tokenizeReaderMath } from '../readerMath';
const escape = (v: string) =>
  v
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
export function render(raw: string, tr: Tr, images: string[]) {
  const renderer = new Renderer();
  const renderTable = renderer.table.bind(renderer);
  renderer.table = (token) => `<div class="table-wrap">${renderTable(token)}</div>`;
  renderer.html = ({ text }) => escape(text);
  const link = (href: string, label: string) =>
    parseStrictPublicHttpsUrl(href) ? '<a href="' + escape(href) + '">' + label + '</a>' : label;
  const image = (href: string, text: string) => {
    const url = parseStrictPublicHttpsUrl(href);
    if (!url) return escape(text);
    const index = images.push(url.href) - 1;
    const label = escape(text || url.hostname);
    return `<button type="button" data-image="${index}" data-alt="${label}" aria-live="polite">${tr('加载图片', 'Load image')} · ${label}</button>`;
  };
  renderer.image = ({ text, href }) => image(href, text);
  renderer.link = ({ text, href, tokens }) => {
    if (!tokens.some((t) => t.type === 'image')) return link(href, escape(text));
    // The outer link stays reachable while the image is hidden, loading or unavailable.
    const figures = tokens.map((t) => (t.type === 'image' ? image(t.href, t.text) : '')).join('');
    const caption = tokens.map((t) => (t.type === 'image' ? '' : t.raw)).join('').trim();
    return figures + link(href, escape(caption || tr('打开链接', 'Open link')));
  };
  const tokenized = tokenizeReaderMath(raw, (tex, displayMode) =>
    katex.renderToString(tex, {
      throwOnError: false,
      trust: false,
      maxExpand: 500,
      maxSize: 15,
      displayMode,
    }),
  );
  return tokenized.restore(
    marked.parse(tokenized.markdown, { renderer, gfm: true, async: false }),
    escape,
  );
}
function Prose({
  item,
  mode,
  anchor,
  hide,
  hidden,
  ask,
  jump,
  progress,
  bottomPadding,
}: {
  bottomPadding: number;
  progress: SharedValue<number>;
  jump: (page: number) => void;
  item: Item;
  mode: Mode;
  anchor: React.RefObject<Anchor>;
  hide: React.Dispatch<React.SetStateAction<boolean>>;
  hidden: boolean;
  ask: (n: number, text: string) => void;
}) {
  const { c, tr, language, scale, toast, reduce, revision } = useUI();
  const { fontScale } = useWindowDimensions();
  const [screenReader, assist] = useState(false);
  useEffect(() => {
    void AccessibilityInfo.isScreenReaderEnabled().then(assist);
    const subscription = AccessibilityInfo.addEventListener('screenReaderChanged', assist);
    return () => subscription.remove();
  }, []);
  useEffect(() => {
    if (screenReader) hide(false);
  }, [screenReader]);
  const web = useRef<WebView<object>>(null);
  const syncInset = React.useCallback(() => {
    web.current?.injectJavaScript(`window.setReaderInset?.(${hidden ? 0 : 58}); true;`);
  }, [hidden]);
  useEffect(syncInset, [syncInset]);
  const current = useRef(0);
  const serif = store.pref('serif', true);
  const translatedItem =
    store.translation(item, language) ??
    (item.id === 'demo0' ? store.translation(item, 'zh-CN') : undefined);
  const focused = useIsFocused();
  const navigating = useRef(false);
  const nextItem = useMemo(
    () => nextReaderItem(item, store.all<Item>('items'), store.all<Source>('sources')),
    [item.id, revision],
  );
  const allowRemoteImages = store.pref('allowRemoteImages', true);
  const text = normalizeLinkedImages(content(item));
  const data = useMemo(
    () => translatedItem?.blocks ?? blocks(text),
    [text, language, JSON.stringify(translatedItem?.blocks)],
  );
  const labels = nextArticleLabels(tr);
  const footer = nextItem
    ? `<button id="next-article" type="button">
    <small>${escape(labels.title)} · ${escape(nextItem.sourceTitle || nextItem.platform || 'Meridian')}</small>
    <strong>${escape(exampleText(nextItem, nextItem.title, tr))}</strong>
    <small data-release="${escape(labels.release)}">${labels.hint}</small></button>`
    : '';
  const paper = ['paper', 'document'].includes(item.medium);
  const supplied = item.aiGrounding?.suppliedPageNumbers;
  const details = [
    item.venue && exampleText(item, item.venue, tr),
    item.publishedAt.slice(0, 4),
    item.author,
    item.metrics?.citations && tr('引用 ', 'Citations ') + item.metrics.citations,
  ]
    .filter(Boolean)
    .join(' · ');
  const tags = [
    item.pdfUri ? tr('PDF 已缓存', 'PDF cached') : tr('PDF 未缓存', 'PDF not cached'),
    item.pages?.some((p) => p.text)
      ? tr('文本已抽取', 'Text extracted')
      : item.pages?.length
        ? tr('扫描页', 'Scanned pages')
        : tr('仅摘要', 'Abstract only'),
    supplied?.length
      ? tr('AI 供页 ', 'AI pages ') + supplied.join(', ')
      : tr('AI 未记录供页', 'AI pages unknown'),
  ];
  const metadata = paper
    ? `<header>${escape(details)}<div>${tags.map((s) => '<span>' + escape(s) + '</span>').join('')}</div></header>`
    : '';
  const { source, token, images } = useMemo(() => {
    const token = uid();
    const images: string[] = [];
    const markup = data
      .map((v, n) => {
        const translated = v.translated && !/^(```|~~~|\$\$|\|)/.test(v.source);
        return (
          '<section data-n="' +
          n +
          '">' +
          (mode !== '译文' || !translated ? render(v.source, tr, images) : '') +
          (mode !== '原文' && translated
            ? '<aside>' + render(v.translated!, tr, images) + '</aside>'
            : '') +
          (item.id === 'demo0' &&
          item.pdfSha256 === bundled.hash &&
          item.aiGrounding?.suppliedPageNumbers?.includes(6) &&
          n === 2
            ? '<button data-page="6"><svg aria-hidden="true" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-linejoin="round" stroke-width="2"><path d="M5 2h9l5 5v15H5zM14 2v6h5M8 12h8M8 16h6"/></svg>[p. 6] · ' +
              tr('尾延迟', 'Tail latency') +
              '</button>'
            : '') +
          '</section>'
        );
      })
      .join('');
    return {
      token,
      images,
      source: {
        baseUrl: 'about:blank',
        html: `<!doctype html><html lang="${language}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; script-src 'nonce-${token}'"><style>
   ${bundled.math}
   *{box-sizing:border-box}html{-webkit-text-size-adjust:100%;background:${c.canvas};color:${c.ink}}body{font:${17 * scale * fontScale}px/1.68 ${serif ? 'Newsreader,Georgia,serif' : 'system-ui,sans-serif'};margin:0 auto;max-width:72ch;padding:58px 18px ${bottomPadding}px;overflow-wrap:anywhere}
   h1{font-size:1.56em;line-height:1.25;letter-spacing:-.02em}h2{font-size:1.2em}button{min-height:48px;min-width:48px;font:.82em system-ui;color:${c.accent};background:${c.surfaceContainerHigh};border:0;border-radius:999px;padding:0 10px;align-self:flex-start}section{display:flow-root}section>p{margin:.58em 0}aside{padding:1px .8em;border-radius:18px;background:${c.surfaceContainer}}a{color:${c.accent}}pre,.katex-display{display:block;overflow:auto;max-width:100%}pre,td,th{background:${c.inset};padding:10px}.table-wrap{overflow-x:auto;max-width:100%;border-radius:14px;margin:12px 0}.table-wrap table{width:100%;border-collapse:collapse;table-layout:auto;white-space:normal;font-variant-numeric:tabular-nums}th,td{min-width:88px;vertical-align:top;border-bottom:1px solid ${c.outlineVariant};padding:10px 12px}th{font-weight:700;text-align:left;background:${c.surfaceContainerHigh}}pre{font-size:.86em}
   img{display:block;max-width:100%;height:auto;border-radius:10px;margin:12px auto}
   ${allowRemoteImages ? `button[data-image]{display:flex;width:100%;min-height:132px;align-items:center;justify-content:center;border-radius:14px;background:${c.surfaceContainerLow};color:${c.meta};margin:12px 0;padding:12px}` : ''}button[data-image]+a,img+a{display:inline-flex;align-items:center;min-height:48px}
   header{font:.76em/1.5 system-ui;color:${c.meta}}header div{display:flex;flex-wrap:wrap;gap:5px;margin-top:5px}header span{padding:4px 7px;background:${c.soft};border-radius:999px;color:${c.onPrimaryContainer}}
   button[data-page]{display:inline-flex;align-items:center;gap:6px;padding:0 12px;min-height:34px;vertical-align:middle}
   #next-article{display:grid;width:100%;text-align:left;padding:16px;margin:32px 0 10px;gap:7px;color:${c.ink};font:inherit;border-radius:20px;overflow-wrap:anywhere}
   #next-article small{font:.8em/1.5 system-ui;color:${c.accent}}#next-article small:last-child{color:${c.meta}}#next-article strong{line-height:1.38}
   </style></head>
   <body data-loading="${tr('图片加载中…', 'Loading image…')}" data-retry="${tr('重试加载', 'Retry image')}">${metadata}<h1>${escape(exampleText(item, item.title, tr))}</h1>${markup}${footer}
   <script nonce="${token}">
   ${readerScript(token, anchor.current, reduce, allowRemoteImages)}
   </script></body></html>`,
      },
    };
  }, [
    data,
    c,
    scale,
    fontScale,
    serif,
    allowRemoteImages,
    mode,
    language,
    item.id,
    item.title,
    item.pdfSha256,
    metadata,
    footer,
    nextItem?.id,
    bottomPadding,
    reduce,
  ]);
  function action(n: number, key: string) {
    const v = data[n];
    if (!v) return;
    if (key === 'ask') ask(n, v.source);
    else {
      void Clipboard.setStringAsync(v.source);
      toast(tr('已复制整段', 'Paragraph copied'));
    }
  }
  return (
    <WebView<object>
      showsVerticalScrollIndicator={false}
      ref={web}
      onLoadEnd={syncInset}
      source={source}
      style={{ flex: 1, backgroundColor: c.canvas }}
      originWhitelist={['*']}
      allowFileAccess={false}
      allowUniversalAccessFromFileURLs={false}
      domStorageEnabled={false}
      textZoom={100}
      setSupportMultipleWindows={false}
      onShouldStartLoadWithRequest={(r) => {
        if (r.url === 'about:blank') return true;
        if (parseStrictPublicHttpsUrl(r.url)) void Linking.openURL(r.url);
        return false;
      }}
      menuItems={[
        { key: 'copy', label: tr('复制整段', 'Copy paragraph') },
        { key: 'ask', label: tr('问这段', 'Ask about passage') },
      ]}
      onCustomMenuSelection={(e) => action(current.current, e.nativeEvent.key)}
      onMessage={(e) => {
        try {
          const message = readerEvent(e.nativeEvent.data, token, data.length, images.length);
          if (!message) return;
          const { kind, n, y } = message;
          if (kind === 'image') {
            void safeThumbnail(images[n]).then((uri) => {
              web.current?.injectJavaScript(
                `window.setReaderImage?.('${token}',${n},${JSON.stringify(uri ?? null)}); true;`,
              );
            });
            return;
          }
          if (kind === 'progress') progress.value = y;
          if (kind === 'next' && nextItem && focused && !navigating.current) {
            navigating.current = true;
            void hapticMedium(reduce);
            router.replace({ pathname: '/detail', params: { id: nextItem.id } });
          }
          if (kind === 'top') anchor.current = { index: -1, offsetRatio: 0, mode };
          if (kind === 'page' && n === 6 && item.id === 'demo0') jump(n);
          if (kind === 'anchor') anchor.current = { index: n, offsetRatio: y, mode };
          if (kind === 'select') current.current = n;
          if (kind === 'hide' && !screenReader) hide(true);
          if (kind === 'show') hide(false);
          if ((kind === 'tap' || kind === 'toggle') && !screenReader) hide((value) => !value);
        } catch {}
      }}
    />
  );
}
export function TranslationMenu({
  item,
  mode,
  choose,
  live,
}: {
  item: Item;
  mode: Mode;
  choose: (v: Mode, tag?: Provenance) => void;
  live?: Provenance;
}) {
  const { language, run, close, pref, c, tr, sheetId, isCurrentSheet } = useUI();
  const translatedItem =
    store.translation(item, language) ??
    (item.id === 'demo0' ? store.translation(item, 'zh-CN') : undefined);
  return (
    <Panel title={tr('翻译 / 双语', 'Translation / Bilingual')}>
      {(['原文', '双语对照', '译文'] as Mode[]).map((v) => (
        <Line
          key={v}
          icon={
            v === '原文'
              ? 'file-document-outline'
              : v === '译文'
                ? 'translate'
                : 'book-open-page-variant-outline'
          }
          active={mode === v}
          disabled={!translatedItem && v !== '原文'}
          label={modeLabel(v, tr)}
          action={() => {
            choose(v);
            close(sheetId);
          }}
        />
      ))}
      <T bold>{tr('翻译引擎', 'Translation engine')}</T>
      <Row>
        {['AI', tr('快速翻译', 'Fast translation')].map((s, n) => (
          <Btn
            key={s}
            grow
            active={store.pref('fast', false) === !!n}
            label={s}
            action={() => pref('fast', !!n)}
          />
        ))}
      </Row>
      <T size={12} color={c.meta}>
        {tr(
          '快速翻译将正文发送到 Google Translate。',
          'Fast translation sends the full text to Google Translate.',
        )}
      </T>
      {translatedItem && <T size={13}>{tagLabel(live ?? cached(translatedItem.provenance), tr)}</T>}
      <Btn
        label={
          translatedItem ? tr('重新翻译', 'Translate again') : tr('翻译全文', 'Translate full text')
        }
        solid
        icon={Translate}
        action={async () => {
          let tag: Provenance | undefined;
          if (
            await run(
              async () => {
                tag = await translate(item, language);
              },
              tr('翻译中…', 'Translating…'),
            )
          ) {
            if (!isCurrentSheet(sheetId)) return;
            choose('双语对照', tag);
            close(sheetId);
          }
        }}
      />
    </Panel>
  );
}
function Jump({ page, total, go }: { page: number; total: number; go: (n: number) => void }) {
  const { tr } = useUI();
  const [n, set] = useState(String(page));
  const pages = useMemo(() => Array.from({ length: total }, (_, index) => index + 1), [total]);
  return (
    <Panel title={tr('跳转到第 1–' + total + ' 页', 'Go to page 1–' + total)}>
      <Field
        leading="file-document-outline"
        keyboardType="number-pad"
        placeholder={tr('物理页码', 'Page number')}
        value={n}
        onChangeText={set}
      />
      <InertialWheelPicker
        options={pages}
        value={page}
        format={(value) => tr('第 ' + value + ' 页', 'Page ' + value)}
        onChange={(value) => set(String(value))}
      />
      <Btn
        solid
        label={tr('跳转', 'Go')}
        disabled={!Number.isInteger(+n) || +n < 1 || +n > total}
        action={() => go(+n)}
      />
    </Panel>
  );
}
export function Reader({
  item,
  hide,
  hidden,
  initial,
  page,
  turn,
  onBack,
  onOpenMenu,
}: {
  page: number;
  turn: (page: number) => void;
  item: Item;
  hide: React.Dispatch<React.SetStateAction<boolean>>;
  hidden: boolean;
  initial: number;
  onBack?: () => void;
  onOpenMenu?: () => void;
}) {
  const { c, show, showIfCurrent, close, toast, run, language, bump, tr, sheet, sheetId, reduce, revision, change } =
    useUI();
  const insets = useSafeAreaInsets();
  const showSummary = React.isValidElement(sheet) && sheet.key === 'summary:' + item.id;
  const columns = [tr('整页', 'Page'), tr('左栏', 'Left Col'), tr('右栏', 'Right Col')];
  const paper = ['document', 'paper'].includes(item.medium);
  const translatedItem =
    store.translation(item, language) ??
    (item.id === 'demo0' ? store.translation(item, 'zh-CN') : undefined);
  const readerItems = store.all<Item>('items');
  const readerSources = store.all<Source>('sources');
  const nextItem = useMemo(() => nextReaderItem(item, readerItems, readerSources), [item.id, revision]);
  const prevItem = useMemo(() => prevReaderItem(item, readerItems, readerSources), [item.id, revision]);
  const [mode, setMode] = useState<Mode>(initial >= 0 && translatedItem ? '双语对照' : '原文');
  const anchor = useRef<Anchor>({ index: initial, offsetRatio: 0, mode });
  const stack = useRef(new CitationStack());
  const { width } = useWindowDimensions();
  const progress = useSharedValue(0);
  const starPop = useSharedValue(1);
  const starDock = useAnimatedStyle(() => ({ transform: [{ scale: starPop.value }] }));
  const [dockHeight, setDockHeight] = useState(0);
  const [finishingDone, setFinishingDone] = useState(false);
  const finishingDoneTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (finishingDoneTimer.current) clearTimeout(finishingDoneTimer.current);
  }, []);
  const bottomPadding = dockHeight + insets.bottom + 48;
  const maskHeight = hidden ? insets.bottom + 14 : bottomPadding;
  const fadeEnd = (hidden ? 14 : 44) / maskHeight;
  const fill = useAnimatedStyle(() => ({ width: `${100 * progress.value}%` as const }));
  const [total, count] = useState(item.pages?.length || 1),
    [column, view] = useState(() => initialColumn(width));
  const [container, size] = useState(width);
  const supplied = item.aiGrounding?.suppliedPageNumbers;
  const [fresh, setFresh] = useState<{ language: string; revision: number; tag: Provenance }>();
  const [loading, load] = useState(false);
  const choose = (mode: Mode, tag?: Provenance) => {
    if (tag) setFresh({ language, revision: item.revision, tag });
    anchor.current.mode = mode;
    setMode(mode);
  };
  const ask = (index?: number, text?: string, restored?: Scope) =>
    show(
      <Assistant
        initial={
          restored ?? {
            ids: [item.id],
            revision: item.revision,
            label: page
              ? tr('[第 ' + page + ' 页]', '[Page ' + page + ']')
              : index !== undefined
                ? tr('第 ' + (index + 1) + ' 段', 'Paragraph ' + (index + 1))
                : tr('本文', 'This item'),
            anchor: text,
            page: page || undefined,
            hash: item.pdfSha256,
          }
        }
        onPage={(n, scope, pages) => {
          try {
            const live = store.get(item.id);
            if (!live) return;
            citePage(scope.hash, live, n, pages);
            void pdf(n, scope);
          } catch (e) {
            toast(errorText(e, tr));
          }
        }}
      />,
      'half',
    );
  const back = () => {
    const f = stack.current.back();
    if (f?.blockAnchor) {
      anchor.current = f.blockAnchor;
      choose(f.blockAnchor.mode);
    }
    turn(f?.page ?? 0);
    if (f?.assistantOpen && f.assistantScope) ask(undefined, undefined, f.assistantScope);
    hide(false);
  };
  const focused = useIsFocused();
  const summaryRequest = useRef(0);
  useEffect(
    () => () => {
      summaryRequest.current++;
    },
    [focused, item.id],
  );
  usePreventRemove(focused && page > 0, back);
  useEffect(() => {
    if (!focused || !page) return;
    const b = BackHandler.addEventListener('hardwareBackPress', () => {
      back();
      return true;
    });
    return () => b.remove();
  }, [focused, page]);
  async function pdf(n = 1, assistantScope?: Scope) {
    close();
    hide(false);
    if (!item.pdfUrl && !item.pdfUri && !item.remoteId) {
      toast(tr('暂无 PDF，打开来源页面', 'No PDF. Opening source page.'));
      if (parseStrictPublicHttpsUrl(item.url)) void Linking.openURL(item.url);
      return;
    }
    load(true);
    await run(
      async () => {
        const cached = await cachePdf(item);
        if (!page || assistantScope)
          stack.current.push({
            page,
            assistantScope,
            assistantOpen: !!assistantScope,
            itemId: item.id,
            blockAnchor: anchor.current,
            hash: cached.pdfSha256,
            queryScope: '阅读',
            sourceTab: 0,
          });
        bump();
        hide(false);
        turn(n);
      },
      tr('获取全文 PDF…', 'Fetching PDF…'),
    );
    load(false);
  }
  async function summary() {
    const request = ++summaryRequest.current;
    let current = item.digestTag ? { ...item, digestTag: cached(item.digestTag) } : item;
    if (!item.aiDigestMd) {
      const ok = await run(
        async () => {
          const r = await generate(
            'summarize',
            content(item),
            item.contentMd ? '正文节选' : '仅摘要',
          );
          const live = store.get(item.id);
          if (!live) throw Error(tr('来源已移除', 'Source removed'));
          if (
            live.revision !== item.revision ||
            (request !== summaryRequest.current && live.aiDigestMd)
          )
            return;
          current = { ...live, aiDigestMd: r.text, digestTag: r.tag };
          store.putItem(current);
        },
        tr('思考中…', 'Thinking…'),
      );
      if (!ok || request !== summaryRequest.current || !current.aiDigestMd) return;
    }
    showIfCurrent(
      sheetId,
      <Panel key={'summary:' + item.id} title={tr('摘要', 'Summary')}>
        <T>{exampleText(current, current.aiDigestMd || '', tr)}</T>
        <T mono size={12} color={c.meta}>
          {tagLabel(
            current.digestTag ?? {
              who: current.aiProvenance || '来源未知',
              scope: item.sample
                ? '教学样本'
                : supplied?.length
                  ? 'PDF 第 ' + supplied.join(', ') + ' 页'
                  : '未记录供页',
              origin: '本机缓存',
            },
            tr,
          )}
        </T>
        {[...new Set(current.aiDigestMd?.match(/\[p\.\s*\d+\]/gi))]
          .filter(
            (label) => current.pdfSha256 && supplied?.includes(Number(label.match(/\d+/)?.[0])),
          )
          .map((label) => (
            <View key={label} style={{ alignSelf: 'flex-start' }}>
              <Btn
                tonal
                compact
                label={label}
                action={() => {
                  try {
                    const n = Number(label.match(/\d+/)?.[0]);
                    citePage(current.pdfSha256, item, n, supplied);
                    void pdf(n);
                  } catch (e) {
                    toast(errorText(e, tr));
                  }
                }}
              />
            </View>
          ))}
      </Panel>,
    );
  }
  const dock = {
    marginHorizontal: 12,
    marginBottom: insets.bottom + 10,
    padding: 4,
    minHeight: 56,
    borderRadius: 26,
    backgroundColor: c.surfaceContainerHigh,
    elevation: 4,
    shadowColor: c.onSurface,
    shadowOpacity: 0.13,
    shadowOffset: { width: 0, height: 3 },
    shadowRadius: 8,
  };
  const dockMotion = useAnimatedStyle(() => ({
    opacity: reduce ? Number(!hidden) : withTiming(hidden ? 0 : 1, { duration: 150 }),
    transform: [
      { translateY: reduce ? 0 : withTiming(hidden ? 140 + insets.bottom : 0, { duration: 180 }) },
    ],
  }));
  if (page && item.pdfUri?.startsWith('file:///'))
    return (
      <View style={{ flex: 1, paddingVertical: 6, paddingTop: styles.header.minHeight + 6, backgroundColor: c.surfaceContainer }}>
        <View
          onLayout={(e) => size(e.nativeEvent.layout.width)}
          style={{ flex: 1, marginHorizontal: 8, borderRadius: 16, overflow: 'hidden' }}
        >
          {/* Pdf applies style to both its wrapper and native child. Offset only this viewport. */}
          <View
            style={{
              flex: 1,
              width: column ? container * 2 : container,
              transform: [{ translateX: column === 2 ? -container : 0 }],
            }}
          >
            <Pdf
              key={column ? 'column' : 'page'}
              source={{ uri: item.pdfUri }}
              trustAllCerts={false}
              page={page}
              fitPolicy={0}
              enablePaging={false}
              showsVerticalScrollIndicator={false}
              onLoadComplete={(n) => count(n)}
              onPageChanged={(n, total) => {
                turn(n);
                count(total);
              }}
              onError={(e) => toast(errorText(e, tr))}
              style={{ flex: 1, backgroundColor: c.inset }}
            />
          </View>
        </View>
        <SegmentedBar
          items={columns.map((label, i) => ({
            key: String(i),
            label,
            icon: (
              [
                'book-open-page-variant-outline',
                'page-layout-sidebar-left',
                'page-layout-sidebar-right',
              ] as const
            )[i],
          }))}
          activeKey={String(column)}
          onSelect={(key) => view(Number(key))}
        />
        <Row style={{ ...dock, marginTop: 14 }}>
          {onBack && <DockButton icon={ArrowLeft} label={tr('返回', 'Back')} action={onBack} />}
          <Btn
            iconOnly
            icon={ChevronLeft}
            label={tr('上一页', 'Previous page')}
            disabled={page <= 1}
            action={() => turn(page - 1)}
          />
          <ScalePressable
            accessibilityLabel={tr('跳转页码', 'Go to page')}
            accessibilityValue={{ text: page + ' / ' + total }}
            style={{
              minHeight: 48,
              minWidth: 60,
              flexShrink: 1,
              paddingHorizontal: 2,
              justifyContent: 'center',
            }}
            onPress={() =>
              show(
                <Jump
                  page={page}
                  total={total}
                  go={(n) => {
                    turn(n);
                    close();
                  }}
                />,
              )
            }
          >
            <T size={13} bold center>
              {page} / {total}
            </T>
          </ScalePressable>
          <Btn
            iconOnly
            icon={ChevronRight}
            label={tr('下一页', 'Next page')}
            disabled={page >= total}
            action={() => turn(page + 1)}
          />

          <DockButton
            icon={Ask}
            label={tr('问本页', 'Ask page')}
            action={() => {
              ask();
              if (!item.pages?.find((p) => p.page === page)?.text)
                toast(tr('当前仅有页图，无提取文本', 'Page image only, no extracted text'));
            }}
          />
          <DockButton icon={Book} label={tr('回精读', 'Reflow')} action={back} />
        </Row>
      </View>
    );
  const translation = () =>
    show(
      <TranslationMenu
        item={item}
        mode={mode}
        choose={choose}
        live={
          fresh?.language === language && fresh.revision === item.revision ? fresh.tag : undefined
        }
      />,
    );
  const cycleTranslation = () => {
    if (!translatedItem) return translation();
    const order: Mode[] = ['原文', '双语对照', '译文'];
    const next = order[(order.indexOf(mode) + 1) % order.length];
    choose(next);
    toast(modeLabel(next, tr));
  };
  const complete = () => {
    const latest = store.get(item.id) ?? item;
    setFinishingDone(true);
    if (finishingDoneTimer.current) clearTimeout(finishingDoneTimer.current);
    finishingDoneTimer.current = setTimeout(() => {
      finishingDoneTimer.current = null;
      setFinishingDone(false);
    }, 620);
    if (latest.desktopQueueState === 'queued') change(latest, 'desktopQueueState', 'completed');
    else change(latest, 'isRead', true);
  };
  const stepReader = (delta: number) => {
    const target = delta > 0 ? nextItem : prevItem;
    if (!target) return;
    void hapticTick(reduce);
    toast(delta > 0 ? tr('下一篇', 'Next') : tr('上一篇', 'Previous'));
    router.replace({ pathname: '/detail', params: { id: target.id } });
  };
  const dockSwipe = Gesture.Pan()
    .activeOffsetX([-28, 28])
    .failOffsetY([-18, 18])
    .onEnd((event, success) => {
      if (!success || Math.abs(event.translationX) < 28) return;
      scheduleOnRN(stepReader, event.translationX < 0 ? 1 : -1);
    });
  const showMore = () =>
    show(
      <Panel title={tr('外观与更多', 'Style & More')}>
        <Line icon="format-size" label={tr('阅读外观', 'Reading appearance')} action={() => show(<Appearance />)} />
        {paper && <Line icon="file-download-outline" label={tr('打开 PDF', 'Open PDF')} action={() => void pdf()} />}
        {onOpenMenu && <Line icon="dots-horizontal" label={tr('更多操作', 'More actions')} action={onOpenMenu} />}
      </Panel>,
    );
  return (
    <>
      {dockHeight > 0 && (
        <Prose
          bottomPadding={bottomPadding}
          progress={progress}
          item={item}
          mode={translatedItem ? mode : '原文'}
          anchor={anchor}
          hide={hide}
          hidden={hidden}
          ask={ask}
          jump={(n) => {
            try {
              void pdf(citePage(bundled.hash, item, n, supplied));
            } catch (e) {
              toast(errorText(e, tr));
            }
          }}
        />
      )}
      <LinearGradient
        pointerEvents="none"
        colors={[c.canvas + '00', c.canvas + 'EB', c.canvas]}
        locations={[0, fadeEnd * 0.78, fadeEnd]}
        style={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: maskHeight }}
      />
      <GestureDetector gesture={dockSwipe}>
      <Animated.View
        onLayout={(e) => setDockHeight(e.nativeEvent.layout.height)}
        style={[
          dock,
          { position: 'absolute', bottom: 0, left: 0, right: 0, paddingTop: 0 },
          dockMotion,
        ]}
        pointerEvents={hidden ? 'none' : 'auto'}
        accessibilityElementsHidden={hidden}
        importantForAccessibility={hidden ? 'no-hide-descendants' : 'auto'}
      >
        <Row style={{ minHeight: 34, alignItems: 'center', gap: 8, paddingHorizontal: 10, marginTop: 4 }}>
          <View
            pointerEvents="none"
            style={{
              flex: 1,
              height: 3,
              borderRadius: 999,
              backgroundColor: c.surfaceContainerHighest,
              overflow: 'hidden',
            }}
          >
            <Animated.View
              style={[{ height: 3, borderRadius: 999, backgroundColor: c.primary }, fill]}
            />
          </View>
          {(prevItem || nextItem) && (
            <T shrink center size={11} color={c.meta}>
              {tr('← 滑动切篇 →', 'Swipe dock for prev / next')}
            </T>
          )}
          {(item.desktopQueueState === 'queued' || finishingDone) && (
            <CompletionButton
              label={tr('标记已看', 'Mark Done')}
              action={complete}
              completed={item.desktopQueueState === 'completed' || finishingDone}
              resetAfter={false}
              style={{ flexShrink: 1, minWidth: 0, alignSelf: 'center' }}
            />
          )}
        </Row>
        <Row style={{ width: '100%', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
          <DockButton
            icon={ArrowLeft}
            label={tr('返回', 'Back')}
            action={onBack ?? (() => router.back())}
            style={{ flex: 1, minWidth: 0 }}
          />
          <Animated.View style={[{ flex: 1, minWidth: 0 }, starDock]}>
            <DockButton
              icon={Star}
              label={item.isStarred ? tr('取消星标', 'Unstar') : tr('星标', 'Star')}
              active={!!item.isStarred}
              action={() => {
                starPop.value = reduce ? 1 : withSequence(withSpring(1.18), withSpring(1));
                change(store.get(item.id) ?? item, 'isStarred', !item.isStarred);
              }}
              style={{ flex: 1, minWidth: 0 }}
            />
          </Animated.View>
          <DockButton
            icon={Sparkles}
            active={showSummary}
            label={tr('摘要', 'Summary')}
            action={summary}
            style={{ flex: 1, minWidth: 0 }}
          />
          <DockButton
            icon={Translate}
            label={
              translatedItem
                ? mode === '双语对照'
                  ? tr('双语', 'Bilingual')
                  : modeLabel(mode, tr)
                : tr('翻译', 'Translate')
            }
            active={!!translatedItem && mode !== '原文'}
            action={cycleTranslation}
            onLongPress={translation}
            style={{ flex: 1, minWidth: 0 }}
          />
          <DockButton
            icon={Ask}
            label={tr('助手', 'Ask')}
            action={() => ask()}
            style={{ flex: 1, minWidth: 0 }}
          />
          <DockButton
            icon={MoreHorizontal}
            disabled={loading}
            label={tr('更多', 'More')}
            action={showMore}
            style={{ flex: 1, minWidth: 0 }}
          />
        </Row>
      </Animated.View>
      </GestureDetector>
    </>
  );
}
