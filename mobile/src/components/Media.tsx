import { useSafeThumbnail } from '../thumbnail';
import { resolveSafeMediaUrl } from '../sync/feeds';
import { parseStrictPublicHttpsUrl } from '../../../src/shared/url-policy';
import React, { useState, useRef, useEffect } from 'react';
import {
  View,
  ScrollView,
  Keyboard,
  AppState,
  Linking,
  Pressable,
  useWindowDimensions,
} from 'react-native';
import PagerView, {
  type PagerViewOnPageScrollEvent,
  type PagerViewOnPageSelectedEvent,
} from 'react-native-pager-view';
import Animated, { useSharedValue, useAnimatedStyle, useEvent } from 'react-native-reanimated';
import { hapticTick } from '../haptics';
import { useFocusEffect } from 'expo-router';
import { WebView } from 'react-native-webview';
import { useAudioPlayerStatus } from 'expo-audio';
import { useVideoPlayer, VideoView } from 'expo-video';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { exampleText, tagLabel } from '../i18n';
import { Image } from 'expo-image';
import {
  Play,
  Pause,
  ArrowUpRight,
  Rewind,
  Forward,
  Ask,
  Timer,
  Translate,
  Sparkles,
  GlyphIcon,
  type Glyph,
  ArrowLeft,
  Star,
  StarOutline,
  MoreHorizontal,
} from './icons';
import Slider from '@react-native-community/slider';
import {
  type Item,
  type Scope,
  mediaPartIdentity,
  clock,
  resume,
  extract,
  content,
  canonicalUrl,
  cached,
  videoEvidence,
  shouldFoldVideo,
  type Provenance,
} from '../model';
import { session, store, generate, translate } from '../runtime';
import { T, Btn, Row, Field, styles, useUI, Panel, ScalePressable, DockButton } from './ui';
import { Assistant } from './Assistant';
import { InertialWheelPicker } from './interactions';
const AnimatedPager = Animated.createAnimatedComponent(PagerView);

function usePager() {
  const { reduce } = useUI();
  const pagerRef = useRef<PagerView>(null);
  const [index, setIndex] = useState(0);
  const progress = useSharedValue(0);
  const onPageScroll = useEvent<PagerViewOnPageScrollEvent>(
    (e) => {
      'worklet';
      progress.value = e.position + e.offset;
    },
    ['onPageScroll'],
  );
  const go = (i: number) => {
    void hapticTick(reduce);
    if (reduce) pagerRef.current?.setPageWithoutAnimation(i);
    else pagerRef.current?.setPage(i);
  };
  return {
    index,
    go,
    progress,
    props: {
      ref: pagerRef,
      style: styles.fill,
      onPageScroll,
      onPageSelected: (e: PagerViewOnPageSelectedEvent) => setIndex(e.nativeEvent.position),
    },
  };
}

function Tabs({
  tabs,
  pager,
  icons,
}: {
  icons: Glyph[];
  tabs: string[];
  pager: ReturnType<typeof usePager>;
}) {
  const { c, reduce } = useUI();
  const { index, progress, go } = pager;
  const width = useSharedValue(0);
  const line = useAnimatedStyle(() => ({
    width: width.value,
    transform: [{ translateX: (reduce ? index : progress.value) * width.value }],
  }));
  return (
    <View
      onLayout={(e) => {
        width.value = e.nativeEvent.layout.width / tabs.length;
      }}
      style={{
        flexDirection: 'row',
        marginHorizontal: 12,
        marginVertical: 8,
        borderRadius: 999,
        backgroundColor: c.surfaceContainer,
      }}
    >
      <Animated.View
        pointerEvents="none"
        style={[
          {
            position: 'absolute',
            top: 0,
            bottom: 0,
            left: 0,
            backgroundColor: c.secondaryContainer,
            borderRadius: 999,
          },
          line,
        ]}
      />
      {tabs.map((label, i) => {
        const color = index === i ? c.onSecondaryContainer : c.sub;
        return (
          <ScalePressable
            key={label}
            accessibilityRole="tab"
            accessibilityLabel={label}
            accessibilityState={{ selected: index === i }}
            style={[
              styles.row,
              {
                flex: 1,
                minHeight: 48,
                gap: 4,
                justifyContent: 'center',
                paddingHorizontal: 5,
                paddingVertical: 5,
              },
            ]}
            onPress={() => go(i)}
          >
            <GlyphIcon name={icons[i]} size={17} color={color} />
            <T size={13} shrink center bold={index === i} color={color}>
              {label}
            </T>
          </ScalePressable>
        );
      })}
    </View>
  );
}
function Transcript({
  item,
  seek,
  time,
}: {
  item: Item;
  seek?: (n: number) => void;
  time?: number;
}) {
  const { c, tr } = useUI();
  // A cue ends at the next timed cue, skipping untimed lines.
  const active =
    time === undefined
      ? -1
      : (item.transcript?.findLastIndex(
          ({ startSec }) => startSec !== null && Number.isFinite(startSec) && time >= startSec,
        ) ?? -1);
  return (
    <>
      {item.transcriptKind === 'untimed_guide' && (
        <T size={13} color={c.caution}>
          {tr('据节目说明整理', 'Based on the show notes')}
        </T>
      )}
      {item.transcript?.length && item.transcriptKind !== 'none' ? (
        <View style={{ gap: 0 }}>
          {item.transcript.map((t, i) => (
            <View
              key={i}
              style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10, paddingVertical: 10 }}
            >
              <View
                style={{ width: 24, alignSelf: 'stretch', alignItems: 'center' }}
                pointerEvents="none"
              >
                {i > 0 && (
                  <View
                    style={{
                      position: 'absolute',
                      top: -10,
                      height: 26,
                      width: active === i ? 3 : 2,
                      borderRadius: 2,
                      backgroundColor: active >= i ? c.primary : c.outlineVariant,
                    }}
                  />
                )}
                {i < item.transcript!.length - 1 && (
                  <View
                    style={{
                      position: 'absolute',
                      top: 20,
                      bottom: -10,
                      width: active === i ? 3 : 2,
                      borderRadius: 2,
                      backgroundColor: active > i ? c.primary : c.outlineVariant,
                    }}
                  />
                )}
                <View
                  style={{
                    marginTop: 11,
                    width: active === i ? 10 : 8,
                    height: active === i ? 10 : 8,
                    borderRadius: 999,
                    backgroundColor: active === i ? c.primary : c.outlineVariant,
                  }}
                />
              </View>
              {item.transcriptKind === 'timed' &&
                t.startSec !== null &&
                Number.isFinite(t.startSec) && (
                  <ScalePressable
                    accessibilityLabel={clock(t.startSec)}
                    accessibilityState={{ selected: active === i }}
                    accessibilityRole={seek ? 'button' : 'text'}
                    onPress={seek ? () => seek(t.startSec!) : undefined}
                    style={{ alignSelf: 'flex-start', minHeight: 34, justifyContent: 'center' }}
                    hitSlop={{ top: 7, bottom: 7, left: 4, right: 4 }}
                  >
                    <View
                      style={{
                        minHeight: 32,
                        borderRadius: 999,
                        paddingHorizontal: 12,
                        justifyContent: 'center',
                        backgroundColor: active === i ? c.secondaryContainer : c.surfaceContainerHigh,
                        borderWidth: 1,
                        borderColor: active === i ? c.primary : 'transparent',
                      }}
                    >
                      <T
                        size={13}
                        bold={active === i}
                        color={active === i ? c.onSecondaryContainer : c.sub}
                      >
                        {clock(t.startSec)}
                      </T>
                    </View>
                  </ScalePressable>
                )}
              <T flex style={{ paddingTop: 4 }}>{t.text}</T>
            </View>
          ))}
        </View>
      ) : (
        <T>{exampleText(item, content(item), tr)}</T>
      )}
    </>
  );
}
export function Podcast({ item, onBack, onOpenMenu }: { item: Item; onBack?: () => void; onOpenMenu?: () => void }) {
  const insets = useSafeAreaInsets();
  const { c, episode, play, audio, show, run, language, tr, scale, change } = useUI();
  const { width, fontScale } = useWindowDimensions();
  const narrow = width < 354 || scale * fontScale > 1.1;
  const pager = usePager();
  const status = useAudioPlayerStatus(audio),
    active = item.id === episode?.id;
  const PlayingIcon = active && status.playing ? Pause : Play;
  const progress = store.progress(item.id);
  const time = active ? status.currentTime : resume(progress),
    duration = active ? status.duration : item.durationSec || progress?.durationSec || 0;
  const seek = (n: number) => play(item, Math.max(0, Math.min(n, duration || n)));
  const translation = store.translation(item, language);
  const [liveSummary, setSummary] = useState<{ text: string; tag: Provenance }>();
  const [liveTranslation, setTranslation] = useState<{ language: string; tag: Provenance }>();
  return (
    <>
      <AnimatedPager {...pager.props}>
        {[0, 1, 2].map((page) => (
          <View key={page} collapsable={false}>
            <ScrollView
              showsVerticalScrollIndicator={false}
              contentContainerStyle={{ padding: 16, gap: 14 }}
            >
              <T bold serif size={23}>
                {exampleText(item, item.title, tr)}
              </T>
              {page === 0 ? (
                <Transcript item={item} seek={seek} time={time} />
              ) : page === 1 ? (
                <T>{exampleText(item, content(item), tr)}</T>
              ) : (
                <>
                  <T>{item.aiDigestMd || extract(exampleText(item, content(item), tr))}</T>
                  <T size={12} color={c.meta}>
                    {tagLabel(
                      liveSummary && liveSummary.text === item.aiDigestMd
                        ? liveSummary.tag
                        : item.digestTag
                          ? cached(item.digestTag)
                          : {
                              who: item.aiProvenance || '本地提取',
                              scope: '节目说明',
                              origin: '本机缓存',
                            },
                      tr,
                    )}
                  </T>
                  <Btn
                    icon={Sparkles}
                    tonal
                    label={tr('生成摘要', 'Generate summary')}
                    action={() =>
                      run(async () => {
                        const result = await generate('summarize', content(item), '节目说明');
                        setSummary(result);
                        const current = store.get(item.id);
                        if (!current || current.revision !== item.revision) return;
                        store.putItem({
                          ...current,
                          aiDigestMd: result.text,
                          digestTag: result.tag,
                        });
                      })
                    }
                  />
                  {(store.pref('fast', false) || store.pref('fallback', false)) && (
                    <T size={13} color={c.meta}>
                      {tr(
                        '快速翻译会将节目说明发送至 Google Translate。',
                        'Fast translation sends show notes to Google Translate.',
                      )}
                    </T>
                  )}
                  <Btn
                    icon={Translate}
                    tonal
                    label={tr('翻译说明', 'Translate notes')}
                    action={() =>
                      run(async () =>
                        setTranslation({ language, tag: await translate(item, language) }),
                      )
                    }
                  />
                  {translation && (
                    <T size={12} color={c.meta}>
                      {tagLabel(
                        liveTranslation?.language === language
                          ? liveTranslation.tag
                          : cached(translation.provenance),
                        tr,
                      )}
                    </T>
                  )}
                  {translation?.blocks.map((p, i) => (
                    <T key={i}>{p.translated}</T>
                  ))}
                </>
              )}
            </ScrollView>
          </View>
        ))}
      </AnimatedPager>
      <Tabs
        icons={['closed-caption-outline', 'text-box-outline', 'creation']}
        tabs={[tr('字幕', 'Transcript'), tr('说明', 'Notes'), tr('摘要', 'Summary')]}
        pager={pager}
      />
      <View
        style={{
          paddingHorizontal: 16,
          paddingTop: 8,
          paddingBottom: insets.bottom + 12,
          borderTopLeftRadius: 28,
          borderTopRightRadius: 28,
          backgroundColor: c.surfaceContainer,
        }}
      >
        <Row>
          <T size={12}>{clock(time)}</T>
          <Slider
            accessibilityLabel={tr('进度', 'Progress')}
            value={time}
            maximumValue={duration || 1}
            minimumTrackTintColor={c.signal}
            thumbTintColor={c.signal}
            style={{ flex: 1, height: 48 }}
            onSlidingComplete={seek}
          />
          <T size={12}>{clock(duration)}</T>
        </Row>
        <Row style={{ alignItems: 'center' }}>
          <View style={{ flex: 1, alignItems: 'flex-start' }}>
            <ScalePressable
              accessibilityLabel={
                tr('播放速度', 'Playback speed') + ' ' + (status.playbackRate || 1) + '×'
              }
              onPress={() => show(<Speed />)}
              style={{
                minWidth: 48,
                minHeight: 48,
                borderRadius: 999,
                paddingHorizontal: 6,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: c.surfaceContainerHigh,
              }}
            >
              <T size={13} bold>
                {(status.playbackRate || 1).toFixed(1)}×
              </T>
            </ScalePressable>
          </View>
          <Row style={{ gap: 12, alignItems: 'center' }}>
            <Btn
              icon={Rewind}
              iconOnly
              active
              tonal
              label={tr('后退 15 秒', 'Rewind 15 seconds')}
              action={() => seek(time - 15)}
            />
            <ScalePressable
              accessibilityLabel={
                active && status.playing ? tr('暂停', 'Pause') : tr('播放', 'Play')
              }
              onPress={() => play(item)}
              style={{
                width: 64,
                height: 64,
                borderRadius: 32,
                backgroundColor: c.signal,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <PlayingIcon color={c.on} size={32} />
            </ScalePressable>
            <Btn
              icon={Forward}
              iconOnly
              active
              tonal
              label={tr('快进 30 秒', 'Forward 30 seconds')}
              action={() => seek(time + 30)}
            />
          </Row>
          <View style={{ flex: 1, alignItems: 'flex-end' }}>
            <Btn
              compact
              tonal
              iconOnly={narrow}
              icon={Ask}
              label={tr('助手', 'Ask')}
              action={() =>
                show(
                  <Assistant
                    initial={{
                      ids: [item.id],
                      label: tr('本集', 'This episode'),
                      revision: item.revision,
                    }}
                  />,
                  'half',
                )
              }
            />
          </View>
        </Row>
        <Row style={{ marginTop: 6, gap: 4 }}>
          {onBack && <DockButton icon={ArrowLeft} label={tr('返回', 'Back')} action={onBack} />}
          <DockButton icon={item.isStarred ? Star : StarOutline} label={tr('星标', 'Star')} active={!!item.isStarred} action={() => change(store.get(item.id) ?? item, 'isStarred', !(store.get(item.id) ?? item).isStarred)} />
          {onOpenMenu && <DockButton icon={MoreHorizontal} label={tr('更多', 'More')} action={onOpenMenu} />}
        </Row>
      </View>
    </>
  );
}
function Speed() {
  const { audio, close, tr } = useUI();
  const status = useAudioPlayerStatus(audio);
  const options = [0.75, 0.9, 1, 1.15, 1.25, 1.5, 1.75, 2];
  const current = options.reduce((best, value) =>
    Math.abs(value - (status.playbackRate || 1)) < Math.abs(best - (status.playbackRate || 1)) ? value : best,
  options[2]);
  return (
    <Panel title={tr('播放速度', 'Playback speed')}>
      <InertialWheelPicker
        options={options}
        value={current}
        format={(n) => n.toFixed(2).replace(/0$/, '') + '×'}
        onChange={(n) => audio.setPlaybackRate(n)}
      />
      <Btn
        solid
        label={tr('完成', 'Done')}
        action={close}
      />
    </Panel>
  );
}
type DirectPlaybackProps = {
  start: number;
  tick: (p: number, d: number) => void;
  seek: React.RefObject<((n: number) => void) | null>;
};
function Direct({ item, ...playback }: DirectPlaybackProps & { item: Item }) {
  const { tr } = useUI();
  const uri = item.mediaUrl || item.url;
  const local: number | string | null =
    item.id === 'demo8'
      ? require('../../assets/trace.mp4')
      : uri.startsWith('file:///')
        ? uri
        : null;
  const [remote, setRemote] = useState<string | null>();
  useEffect(() => {
    if (local != null) return;
    let active = true;
    async function resolve() {
      try {
        const url = await resolveSafeMediaUrl(uri);
        if (active) setRemote(url);
      } catch {
        if (active) setRemote(null);
      }
    }
    void resolve();
    return () => {
      active = false;
    };
  }, [uri, local]);
  const source = local ?? remote ?? null;
  if (source == null && remote === undefined) return <T>{tr('加载中…', 'Loading…')}</T>;
  if (source == null) return <T>{tr('无法播放此视频', 'Unable to play video')}</T>;
  return <DirectPlayer source={source} {...playback} />;
}

function DirectPlayer({
  source,
  start,
  tick,
  seek,
}: DirectPlaybackProps & { source: string | number }) {
  const player = useVideoPlayer(source, (p) => {
    p.timeUpdateEventInterval = 1;
    p.currentTime = start;
    p.play();
  });
  useEffect(() => {
    seek.current = (n) => {
      player.currentTime = n;
    };
    const sub = player.addListener('timeUpdate', (e) => tick(e.currentTime, player.duration));
    return () => {
      sub.remove();
      seek.current = null;
    };
  }, [player]);
  return (
    <VideoView
      style={styles.fill}
      player={player}
      nativeControls
      fullscreenOptions={{ enable: true }}
    />
  );
}
function Embed({
  item,
  start,
  tick,
  seek,
}: {
  item: Item;
  start: number;
  tick: (p: number, d: number) => void;
  seek: React.RefObject<((n: number) => void) | null>;
}) {
  const { tr, language } = useUI();
  const ref = useRef<WebView<object>>(null);
  const source = React.useMemo(() => {
    if (!parseStrictPublicHttpsUrl(item.url))
      return { html: tr('不支持此视频地址', 'Unsupported video URL') };
    const u = new URL(canonicalUrl(item.url));
    const bv = u.pathname.match(/\/video\/(BV\w+|av\d+)/)?.[1];
    if (bv)
      return {
        uri:
          'https://player.bilibili.com/player.html?' +
          (bv.toLowerCase().startsWith('av') ? 'aid=' + bv.slice(2) : 'bvid=' + bv) +
          '&page=' +
          (Number(u.searchParams.get('p')) || 1) +
          '&t=' +
          Math.floor(start) +
          '&autoplay=1',
      };
    const id = u.searchParams.get('v') ?? u.pathname.match(/\/(?:shorts|embed)\/([\w-]+)/)?.[1];
    if (!id || !/^[-\w]+$/.test(id))
      return { html: tr('请打开原 App', 'Open in the original app') };
    return {
      baseUrl: 'https://com.meridianworkbench.mobile/',
      html: `<meta name="viewport" content="width=device-width,initial-scale=1"><style>*{margin:0;border:0}body{background:black}</style><div id="player"></div><script src="https://www.youtube.com/iframe_api"></script><script>
    var player;function onYouTubeIframeAPIReady(){player=new YT.Player("player",{width:"100%",height:"100%",videoId:"${id}",playerVars:{playsinline:1,autoplay:1,start:${Math.floor(start)}},events:{onReady:()=>setInterval(()=>{if(player.getPlayerState()===1)window.ReactNativeWebView.postMessage(JSON.stringify([player.getCurrentTime(),player.getDuration()]))},1000)}})}
   </script>`,
    };
  }, [item.id, language]);
  useEffect(() => {
    if (!source.uri)
      seek.current = (n) =>
        ref.current?.injectJavaScript('player.seekTo(' + Number(n) + ',true);true;');
    return () => {
      seek.current = null;
    };
  }, []);
  return (
    <WebView<object>
      showsVerticalScrollIndicator={false}
      ref={ref}
      source={source}
      originWhitelist={['*']}
      mixedContentMode="never"
      setSupportMultipleWindows={false}
      onShouldStartLoadWithRequest={({ url }) =>
        url === 'about:blank' || !!parseStrictPublicHttpsUrl(url)
      }
      allowsInlineMediaPlayback
      allowsFullscreenVideo
      mediaPlaybackRequiresUserAction={false}
      allowsPictureInPictureMediaPlayback={false}
      onMessage={(event) => {
        try {
          const [p, d] = JSON.parse(event.nativeEvent.data);
          if (!source.uri && Number.isFinite(p) && Number.isFinite(d) && p >= 0 && d > p)
            tick(p, d);
        } catch {}
      }}
    />
  );
}
export function Video({ item, resolvedStart, onBack, onOpenMenu }: { item: Item; resolvedStart?: number; onBack?: () => void; onOpenMenu?: () => void }) {
  const insets = useSafeAreaInsets();
  const { c, scale, pause, pref, tr, run, busy, change } = useUI();
  const { width, fontScale, height: windowHeight } = useWindowDimensions();
  const pager = usePager();
  const { index, go } = pager;
  const [playing, play] = useState(false),
    [collapsed, fold] = useState(false);
  const [ctx, attach] = useState<Scope>({
    ids: [item.id],
    label: tr('本视频', 'This video'),
    partId: mediaPartIdentity(item.url),
    revision: item.revision,
  });
  const [start, from] = useState(() => resolvedStart ?? resume(store.progress(item.id)));
  const [time, set] = useState(start),
    pos = useRef({ p: start, d: 0 });
  const seek = useRef<((n: number) => void) | null>(null);
  const [save] = useState(() => session(item));
  const [height, measure] = useState(0);
  const container = useRef<React.ElementRef<typeof View>>(null);
  const [keyboard, kb] = useState(Keyboard.metrics());
  const [editing, setEditing] = useState(false);
  const focusedInputsRef = useRef(new Set<string>());
  const setInputFocused = (name: string, focused: boolean) => {
    const inputs = focusedInputsRef.current;
    if (focused) inputs.add(name);
    else inputs.delete(name);
    setEditing(inputs.size > 0);
  };
  const focusProps = (name: string) => ({
    onFocus: () => setInputFocused(name, true),
    onBlur: () => setInputFocused(name, false),
  });
  const [overlap, setOverlap] = useState(0);
  const [composer, setComposer] = useState(0);
  const [header, setHeader] = useState(0);
  const [tabs, setTabs] = useState(0);
  const evidence = React.useMemo(() => videoEvidence(item), [item]);
  const stage = Math.min((width * 9) / 16, Math.max(180, windowHeight * 0.48));
  const thumbnail = useSafeThumbnail(item.thumbnailUrl);
  const duration = item.durationSec || store.progress(item.id)?.durationSec;
  const takeaway =
    item.aiDigestMd?.trim() ||
    extract(exampleText(item, evidence.text, tr)).trim() ||
    exampleText(item, item.summaryText || item.title, tr);
  const [generated, setGenerated] = useState<{ text: string; tag: Provenance }>();
  const summarize = () =>
    run(
      async () => {
        const result = await generate('summarize', evidence.text, evidence.scope);
        const current = store.get(item.id);
        if (!current || current.revision !== item.revision) return;
        store.putItem({ ...current, aiDigestMd: result.text, digestTag: result.tag });
        setGenerated(result);
      },
      tr('正在生成看点…', 'Generating highlights…'),
    );
  const external = /youtube\.com|youtu\.be|bilibili\.com/.test(item.url);
  const bili = /bilibili\.com/.test(item.url);
  const flush = () => {
    const { p, d } = pos.current;
    if (d) save(p, d);
  };
  function stop() {
    flush();
    play(false);
    fold(true);
    from(pos.current.p);
  }
  useEffect(() => {
    const a = Keyboard.addListener('keyboardDidShow', (e) => {
      kb(e.endCoordinates);
      // Android Back can hide the keyboard without blurring the input.
      if (focusedInputsRef.current.size > 0) setEditing(true);
    });
    const resized = Keyboard.addListener('keyboardDidChangeFrame', (e) => kb(e.endCoordinates));
    const b = Keyboard.addListener('keyboardDidHide', () => {
      kb(undefined);
      setEditing(false);
    });
    const s = AppState.addEventListener('change', (state) => {
      if (state !== 'active') stop();
    });
    return () => {
      a.remove();
      b.remove();
      resized.remove();
      s.remove();
      flush();
    };
  }, []);
  useEffect(() => {
    if (!keyboard) {
      setOverlap(0);
      return;
    }
    // Android resize and the iOS avoiding view may have already subtracted
    // some or all of the keyboard. Only subtract the remaining intersection.
    let active = true;
    container.current?.measureInWindow((_x, y, _w, h) => {
      if (active) setOverlap(Math.min(h, keyboard.height, Math.max(0, y + h - keyboard.screenY)));
    });
    return () => {
      active = false;
    };
  }, [height, keyboard, width]);
  useEffect(() => {
    if (
      !collapsed &&
      height &&
      index === 2 &&
      composer &&
      header &&
      tabs &&
      shouldFoldVideo(
        height - overlap - insets.bottom,
        stage,
        tabs,
        header,
        composer,
        Math.round(15 * 1.46 * scale) * fontScale,
      )
    )
      stop();
  }, [
    height,
    overlap,
    insets.bottom,
    index,
    stage,
    tabs,
    header,
    composer,
    scale,
    fontScale,
    collapsed,
  ]);
  useFocusEffect(
    React.useCallback(
      () => () => {
        flush();
        play(false);
        from(pos.current.p);
      },
      [],
    ),
  );
  const tick = (p: number, d: number) => {
    pos.current = { p, d };
    set(p);
    if (Math.floor(p) % 8 === 0) save(p, d);
  };
  const mark = (timestampSec: number) => {
    attach({
      ids: [item.id],
      label: tr('附于 ', 'At ') + clock(timestampSec),
      partId: mediaPartIdentity(item.url),
      timestampSec,
      revision: item.revision,
    });
    go(2);
  };
  const [manual, edit] = useState('');
  return (
    <View
      ref={container}
      style={[styles.fill, { paddingBottom: overlap }]}
      onLayout={(e) => measure(e.nativeEvent.layout.height)}
    >
      {collapsed ? (
        <Btn
          label={tr(
            '已暂停于 ' + clock(time) + ' · 展开',
            'Paused at ' + clock(time) + ' · Expand',
          )}
          action={() => {
            Keyboard.dismiss();
            fold(false);
          }}
        />
      ) : (
        <View style={{ height: stage, width: '100%', backgroundColor: '#14171f' }}>
          {playing ? (
            external ? (
              <Embed item={item} start={start} tick={tick} seek={seek} />
            ) : (
              <Direct
                key={item.mediaUrl || item.url}
                item={item}
                start={start}
                tick={tick}
                seek={seek}
              />
            )
          ) : (
            <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
              {!!thumbnail && (
                <Image
                  source={{ uri: thumbnail }}
                  contentFit="cover"
                  style={{ position: 'absolute', width: '100%', height: '100%', opacity: 0.3 }}
                />
              )}
              <View
                style={{
                  position: 'absolute',
                  left: 12,
                  top: 12,
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  borderRadius: 999,
                  backgroundColor: '#252a36',
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 5,
                }}
              >
                <GlyphIcon
                  name={bili ? 'television-play' : external ? 'youtube' : 'video-outline'}
                  size={17}
                  color="#f0f2f7"
                />
                <T size={12} color="#f0f2f7">
                  {item.id === 'demo8'
                    ? tr('离线演示', 'OFFLINE DEMO')
                    : bili
                      ? 'Bilibili · ' + (mediaPartIdentity(item.url) || 'p1').toUpperCase()
                      : external
                        ? 'YouTube'
                        : item.platform || tr('视频', 'Video')}
                </T>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={tr('播放视频', 'Play video')}
                style={({ pressed }) => [
                  styles.row,
                  {
                    height: 68,
                    width: 68,
                    borderRadius: 34,
                    justifyContent: 'center',
                    opacity: pressed ? 0.8 : 1,
                    backgroundColor: c.primaryContainer,
                  },
                ]}
                onPress={() => {
                  pause();
                  play(true);
                }}
              >
                <Play color={c.onPrimaryContainer} size={40} />
              </Pressable>
              <View style={{ position: 'absolute', bottom: 12, left: 16, right: 16 }}>
                <Row style={{ justifyContent: 'center', gap: 8 }}>
                  <T shrink center bold lines={1} color="#f0f2f7" size={14}>
                    {exampleText(item, item.title, tr)}
                  </T>
                  <T size={12} color="#d9dfe9">
                    {start
                      ? tr('续播 ', 'Resume ') + clock(start)
                      : duration
                        ? clock(duration)
                        : tr('起播 ', 'Start ') + clock(0)}
                  </T>
                </Row>
              </View>
            </View>
          )}
        </View>
      )}
      <View style={{ flex: 1, paddingBottom: insets.bottom, backgroundColor: c.surface }}>
        <AnimatedPager {...pager.props} scrollEnabled={!editing} keyboardDismissMode="on-drag">
          {[0, 1].map((page) => (
            <View key={page} collapsable={false}>
              <ScrollView
                showsVerticalScrollIndicator={false}
                contentContainerStyle={{ padding: 16, gap: 12 }}
              >
                <T bold size={19}>
                  {exampleText(item, item.title, tr)}
                </T>
                {page === 0 ? (
                  <>
                    <T>{takeaway}</T>
                    <T size={12} color={c.meta}>
                      {tagLabel(
                        generated && generated.text === item.aiDigestMd
                          ? generated.tag
                          : item.digestTag
                            ? cached(item.digestTag)
                            : {
                                who: item.aiProvenance || '本地提取',
                                scope: evidence.scope,
                                origin: item.aiDigestMd ? '本机缓存' : '本机生成',
                              },
                        tr,
                      )}
                    </T>
                    <Btn
                      tonal
                      compact
                      icon={Sparkles}
                      disabled={!!busy}
                      label={tr('生成深度看点', 'Generate detailed highlights')}
                      action={summarize}
                    />
                  </>
                ) : (
                  <>
                    <Transcript
                      item={item}
                      time={bili ? undefined : time}
                      seek={playing && !bili ? (n) => seek.current?.(n) : undefined}
                    />
                    <Field
                      multiline
                      placeholder={tr('本机笔记', 'Local notes')}
                      value={store.pref('note:' + item.id, '')}
                      {...focusProps('notes')}
                      onChangeText={(v) => pref('note:' + item.id, v)}
                    />
                  </>
                )}
                {bili && (
                  <>
                    <T color={c.meta}>
                      {tr(
                        '此嵌入播放器不提供可信时间。可手动输入秒数。',
                        'Playback time is unavailable here. Enter seconds manually.',
                      )}
                    </T>
                    <Field
                      placeholder={tr('时间（秒）', 'Time (seconds)')}
                      value={manual}
                      keyboardType="numeric"
                      {...focusProps(`seconds-${page}`)}
                      onChangeText={edit}
                    />
                  </>
                )}
                <Row style={{ gap: 8 }}>
                  <Btn
                    grow
                    tonal
                    icon={Timer}
                    label={tr('标记此刻 ', 'Mark ') + clock(bili ? Number(manual) || 0 : time)}
                    disabled={bili && !/^\d+$/.test(manual)}
                    active
                    action={() => mark(bili ? Number(manual) : Math.floor(time))}
                  />
                  {item.id !== 'demo8' && !!parseStrictPublicHttpsUrl(item.url) && (
                    <Btn
                      grow
                      tonal
                      icon={ArrowUpRight}
                      label={tr('打开原 App', 'Open in app')}
                      action={() => {
                        stop();
                        void Linking.openURL(item.url);
                      }}
                    />
                  )}
                </Row>
                {playing && <Btn label={tr('暂停并收起', 'Pause & collapse')} action={stop} />}
                {!playing && (
                  <T size={12} color={c.meta}>
                    {tr('可在「字幕笔记」中保存本机笔记。', 'Save local notes in the Notes tab.')}
                  </T>
                )}
                <T size={12} color={c.meta}>
                  {bili
                    ? tr('外部播放进度不可用', 'External playback progress unavailable')
                    : tr('上次在 Meridian 播到 ', 'Last played in Meridian · ') + clock(time)}
                </T>
              </ScrollView>
            </View>
          ))}
          <View key="assistant" collapsable={false}>
            <Assistant
              key={JSON.stringify(ctx)}
              inline
              initial={ctx}
              onEditingChange={(focused) => setInputFocused('assistant', focused)}
              onComposerHeight={setComposer}
              onHeaderHeight={setHeader}
            />
          </View>
        </AnimatedPager>
      </View>
      <View onLayout={(e) => setTabs(e.nativeEvent.layout.height)}>
        <Tabs
          icons={['creation', 'note-text-outline', 'message-text-outline']}
          tabs={[tr('看点', 'Highlights'), tr('字幕笔记', 'Notes'), tr('问助手', 'Ask')]}
          pager={pager}
        />
      </View>
      <Row style={{ paddingHorizontal: 12, paddingBottom: insets.bottom + 8, gap: 4, backgroundColor: c.surfaceContainer }}>
        {onBack && <DockButton icon={ArrowLeft} label={tr('返回', 'Back')} action={onBack} />}
        <DockButton icon={item.isStarred ? Star : StarOutline} label={tr('星标', 'Star')} active={!!item.isStarred} action={() => change(store.get(item.id) ?? item, 'isStarred', !(store.get(item.id) ?? item).isStarred)} />
        {onOpenMenu && <DockButton icon={MoreHorizontal} label={tr('更多', 'More')} action={onOpenMenu} />}
      </Row>
    </View>
  );
}
