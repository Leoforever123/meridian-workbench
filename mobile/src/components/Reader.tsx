import { parseStrictPublicHttpsUrl } from '../../../src/shared/url-policy';
import React, { useMemo, useState, useRef, useEffect } from 'react';
import { View, BackHandler, useWindowDimensions, AccessibilityInfo, Linking } from 'react-native';
import { router, useIsFocused, usePreventRemove } from 'expo-router';
import { WebView } from 'react-native-webview';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { hapticMedium } from '../haptics';
import { readerScript } from '../readerDocument';
import Pdf from 'react-native-pdf';
import * as Clipboard from 'expo-clipboard';
import { marked, Renderer } from 'marked';
import katex from 'katex';
import { bundled } from '../theme/bundled';
import {
  readerEvent,
  nextReaderItem,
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
import { ChevronDown, ArrowLeft, ChevronRight } from './icons';
import { uid, store, cachePdf, generate, translate, blocks } from '../runtime';
import { useUI, Panel, Line, Field, Row, T, Btn, SegmentedBar, styles } from './ui';
import { Assistant, Appearance } from './Assistant';
const escape = (v: string) =>
  v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
function render(raw: string, tr: Tr) {
  const renderer = new Renderer();
  renderer.html = ({ text }) => escape(text);
  renderer.image = ({ text, href }) =>
    '<a href="' + escape(href) + '">' + escape(text || tr('查看图片', 'View image')) + '</a>';
  renderer.link = ({ text, href }) => '<a href="' + escape(href) + '">' + escape(text) + '</a>';
  if (/^```|^~~~/.test(raw)) return marked.parse(raw, { renderer, gfm: true, async: false });
  const formulas: string[] = [];
  const md = raw.replace(/(\$\$?)([^$]+?)\1/g, (_, d, tex) => {
    const i = formulas.push(
      katex.renderToString(tex, {
        throwOnError: false,
        trust: false,
        maxExpand: 500,
        maxSize: 15,
        displayMode: d === '$$',
      }),
    );
    return 'MERIDIANFORMULA' + i + 'END';
  });
  return marked
    .parse(md, { renderer, gfm: true, async: false })
    .replace(/MERIDIANFORMULA(\d+)END/g, (_, n) => formulas[Number(n) - 1] || '');
}
function Prose({
  item,
  mode,
  anchor,
  hide,
  ask,
  jump,
  progress,
}: {
  progress: SharedValue<number>;
  jump: (page: number) => void;
  item: Item;
  mode: Mode;
  anchor: React.RefObject<Anchor>;
  hide: (v: boolean) => void;
  ask: (n: number, text: string) => void;
}) {
  const { c, tr, language, scale, show, close, toast, reduce, revision } = useUI();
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
  const text = content(item);
  const data = useMemo(
    () => translatedItem?.blocks ?? blocks(text),
    [text, language, JSON.stringify(translatedItem?.blocks)],
  );
  const labels = nextArticleLabels(tr);
  const footer = nextItem
    ? `<button id="next-article" type="button">
    <small>${labels.title} · ${escape(nextItem.sourceTitle || nextItem.platform || 'Meridian')}</small>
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
  const { source, token } = useMemo(() => {
    const token = uid();
    const markup = data
      .map((v, n) => {
        const translated = v.translated && !/^(```|~~~|\$\$|\|)/.test(v.source);
        return (
          '<section data-n="' +
          n +
          '">' +
          (mode !== '译文' || !translated ? render(v.source, tr) : '') +
          (mode !== '原文' && translated ? '<aside>' + render(v.translated!, tr) + '</aside>' : '') +
          (item.id === 'demo0' &&
          item.pdfSha256 === bundled.hash &&
          item.aiGrounding?.suppliedPageNumbers?.includes(6) &&
          n === 2
            ? '<button data-page="6">[p. 6] · ' + tr('尾延迟', 'Tail latency') + '</button>'
            : '') +
          '</section>'
        );
      })
      .join('');
    return {
      token,
      source: {
        baseUrl: 'about:blank',
        html: `<!doctype html><html lang="${language}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; font-src data:; style-src 'unsafe-inline'; script-src 'nonce-${token}'"><style>
   ${bundled.math}
   *{box-sizing:border-box}html{-webkit-text-size-adjust:100%;background:${c.canvas};color:${c.ink}}body{font:${17 * scale * fontScale}px/1.68 ${serif ? 'Newsreader,Georgia,serif' : 'system-ui,sans-serif'};margin:0;padding:58px 18px 32px;overflow-wrap:anywhere}
   h1{font-size:1.56em;line-height:1.25;letter-spacing:-.02em}h2{font-size:1.2em}button{min-height:44px;min-width:48px;font:.82em monospace;color:${c.accent};background:${c.surface};border:1px solid ${c.line};border-radius:8px;padding:0 10px;align-self:flex-start}section{display:flow-root}section>p{margin:.58em 0}aside{padding:1px .8em;border-left:2px solid ${c.signal};background:${c.surface}}a{color:${c.accent}}pre,table,.katex-display{display:block;overflow:auto;max-width:100%}pre,td,th{background:${c.inset};padding:10px}table{white-space:nowrap;font-variant-numeric:tabular-nums}pre{font-size:.86em}
   header{font:.76em/1.5 system-ui;color:${c.meta}}header div{display:flex;flex-wrap:wrap;gap:5px;margin-top:5px}header span{padding:4px 7px;background:${c.soft};border-radius:6px;color:${c.accent}}
   #next-article{display:grid;width:100%;text-align:left;padding:16px;margin:32px 0 10px;gap:7px;color:${c.ink};font:inherit;border-radius:12px;overflow-wrap:anywhere}
   #next-article small{font:.8em/1.5 system-ui;color:${c.accent}}#next-article small:last-child{color:${c.meta}}#next-article strong{line-height:1.38}
   </style></head>
   <body>${metadata}<h1>${escape(exampleText(item, item.title, tr))}</h1>${markup}${footer}
   <script nonce="${token}">
   ${readerScript(token, anchor.current, reduce)}
   </script></body></html>`,
      },
    };
  }, [
    data,
    c,
    scale,
    fontScale,
    serif,
    mode,
    language,
    item.title,
    item.pdfSha256,
    metadata,
    footer,
    nextItem?.id,
    reduce,
  ]);
  function action(n: number, key: string) {
    const v = data[n];
    if (!v) return;
    if (key === 'ask') ask(n, v.source);
    else {
      void Clipboard.setStringAsync(v.source);
      close();
      toast(tr('已复制整段', 'Paragraph copied'));
    }
  }
  return (
    <WebView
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
          const message = readerEvent(e.nativeEvent.data, token, data.length);
          if (!message) return;
          const { kind, n, y } = message;
          if (kind === 'progress') progress.value = reduce ? y : withTiming(y, { duration: 75 });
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
          if (kind === 'show' || kind === 'tap') hide(false);
          if (kind === 'tap') {
            show(
              <Panel title={tr('第 ' + (n + 1) + ' 段', 'Paragraph ' + (n + 1))}>
                <Line label={tr('复制整段', 'Copy paragraph')} action={() => action(n, 'copy')} />
                <Line label={tr('问这段', 'Ask about passage')} action={() => action(n, 'ask')} />
              </Panel>,
            );
          }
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
  const { language, run, close, pref, c, tr } = useUI();
  const translatedItem =
    store.translation(item, language) ??
    (item.id === 'demo0' ? store.translation(item, 'zh-CN') : undefined);
  return (
    <Panel title={tr('翻译 / 双语', 'Translation / Bilingual')}>
      {(['原文', '双语对照', '译文'] as Mode[]).map((v) => (
        <Line
          key={v}
          active={mode === v}
          disabled={!translatedItem && v !== '原文'}
          label={modeLabel(v, tr)}
          action={() => {
            choose(v);
            close();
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
            choose('双语对照', tag);
            close();
          }
        }}
      />
    </Panel>
  );
}
function Jump({ page, total, go }: { page: number; total: number; go: (n: number) => void }) {
  const { tr } = useUI();
  const [n, set] = useState(String(page));
  return (
    <Panel title={tr('跳转到第 1–' + total + ' 页', 'Go to page 1–' + total)}>
      <Field
        keyboardType="number-pad"
        placeholder={tr('物理页码', 'Page number')}
        value={n}
        onChangeText={set}
      />
      <Btn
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
  initial,
  page,
  turn,
}: {
  page: number;
  turn: (page: number) => void;
  item: Item;
  hide: (v: boolean) => void;
  initial: number;
}) {
  const { c, show, close, toast, run, language, bump, tr, sheet } = useUI();
  const insets = useSafeAreaInsets();
  const showSummary = React.isValidElement(sheet) && sheet.key === 'summary:' + item.id;
  const columns = [tr('整页', 'Page'), tr('左栏', 'Left Col'), tr('右栏', 'Right Col')];
  const paper = ['document', 'paper'].includes(item.medium);
  const translatedItem =
    store.translation(item, language) ??
    (item.id === 'demo0' ? store.translation(item, 'zh-CN') : undefined);
  const [mode, setMode] = useState<Mode>(initial >= 0 && translatedItem ? '双语对照' : '原文');
  const anchor = useRef<Anchor>({ index: initial, offsetRatio: 0, mode });
  const stack = useRef(new CitationStack());
  const { width } = useWindowDimensions();
  const progress = useSharedValue(0);
  const hairline = useAnimatedStyle(() => ({ transform: [{ scaleX: progress.value }] }));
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
            citePage(scope.hash, store.get(item.id)!, n, pages);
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
    let current = item.digestTag ? { ...item, digestTag: cached(item.digestTag) } : item;
    if (!item.aiDigestMd) {
      const ok = await run(
        async () => {
          const r = await generate('summarize', content(item), item.contentMd ? '正文节选' : '仅摘要');
          current = { ...store.get(item.id)!, aiDigestMd: r.text, digestTag: r.tag };
          store.putItem(current);
        },
        tr('思考中…', 'Thinking…'),
      );
      if (!ok) return;
    }
    show(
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
          .filter((label) => current.pdfSha256 && supplied?.includes(Number(label.match(/\d+/)?.[0])))
          .map((label) => (
            <View key={label} style={{ alignSelf: 'flex-start' }}>
              <Btn
                bordered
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
    minHeight: 52 + insets.bottom,
    paddingBottom: insets.bottom,
    backgroundColor: c.surface,
    borderTopWidth: 1,
    borderColor: c.line,
  };
  if (page && item.pdfUri?.startsWith('file:///'))
    return (
      <View style={{ flex: 1, paddingTop: styles.header.minHeight }}>
        <SegmentedBar
          items={columns.map((label, i) => ({ key: String(i), label }))}
          activeKey={String(column)}
          onSelect={(key) => view(Number(key))}
        />
        <View onLayout={(e) => size(e.nativeEvent.layout.width)} style={{ flex: 1, overflow: 'hidden' }}>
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
        <Row style={dock}>
          <Btn
            grow
            label={page + '/' + total + tr(' 页', '')}
            action={() =>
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
          />
          <Row>
            <Btn
              icon={ArrowLeft}
              label={tr('上一页', 'Previous page')}
              disabled={page <= 1}
              action={() => turn(page - 1)}
            />
            <Btn
              icon={ChevronRight}
              label={tr('下一页', 'Next page')}
              disabled={page >= total}
              action={() => turn(page + 1)}
            />
          </Row>
          <Btn
            grow
            label={tr('问本页', 'Ask Page')}
            action={() => {
              ask();
              if (!item.pages?.find((p) => p.page === page)?.text)
                toast(tr('当前仅有页图，无提取文本', 'Page image only, no extracted text'));
            }}
          />
          <Btn grow label={tr('回精读', 'Reflow')} action={back} />
        </Row>
      </View>
    );
  const translation = () =>
    show(
      <TranslationMenu
        item={item}
        mode={mode}
        choose={choose}
        live={fresh?.language === language && fresh.revision === item.revision ? fresh.tag : undefined}
      />,
    );
  return (
    <>
      <Prose
        progress={progress}
        item={item}
        mode={translatedItem ? mode : '原文'}
        anchor={anchor}
        hide={hide}
        ask={ask}
        jump={(n) => {
          try {
            void pdf(citePage(bundled.hash, item, n, supplied));
          } catch (e) {
            toast(errorText(e, tr));
          }
        }}
      />
      <Row style={dock}>
        <Animated.View
          pointerEvents="none"
          style={[
            {
              position: 'absolute',
              top: -1,
              left: 0,
              right: 0,
              height: 1.5,
              transformOrigin: 'left',
              backgroundColor: c.signal,
            },
            hairline,
          ]}
        />
        <Btn
          grow
          active={!!item.aiDigestMd && showSummary}
          label={tr('摘要', 'Summary')}
          action={summary}
        />
        {width >= 720 && translatedItem ? (
          (['原文', '双语对照', '译文'] as Mode[]).map((v) => (
            <Btn grow key={v} label={modeLabel(v, tr)} active={mode === v} action={() => choose(v)} />
          ))
        ) : (
          <Btn
            grow
            label={
              translatedItem
                ? mode === '双语对照'
                  ? tr('双语', 'Bilingual')
                  : modeLabel(mode, tr)
                : tr('翻译', 'Translate')
            }
            active={!!translatedItem && mode !== '原文'}
            trailing={ChevronDown}
            action={translation}
          />
        )}
        <Btn grow label={tr('助手', 'Assistant')} action={() => ask()} />
        <Btn
          grow
          disabled={loading}
          label={
            paper
              ? loading
                ? tr('获取中', 'Loading')
                : item.pdfUri
                  ? tr('原版 PDF', 'Original PDF')
                  : tr('全文 / PDF', 'Full PDF')
              : 'Aa'
          }
          action={() => (paper ? pdf() : show(<Appearance />))}
        />
      </Row>
    </>
  );
}
