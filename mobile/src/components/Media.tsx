import { resolveSafeMediaUrl } from '../sync/feeds';
import { parseStrictPublicHttpsUrl } from '../../../src/shared/url-policy';
import React, { useState, useRef, useEffect } from 'react';
import {
  View,
  ScrollView,
  ImageBackground,
  Keyboard,
  AppState,
  Linking,
  Pressable,
  useWindowDimensions,
  StyleSheet,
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
import { Play, Pause, ArrowUpRight } from './icons';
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
import { T, Btn, Row, Field, styles, useUI, Panel, ScalePressable } from './ui';
import { Assistant } from './Assistant';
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

function Tabs({ tabs, pager }: { tabs: string[]; pager: ReturnType<typeof usePager> }) {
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
        borderBottomColor: c.line,
        borderBottomWidth: StyleSheet.hairlineWidth,
      }}
    >
      {tabs.map((s, i) => (
        <ScalePressable
          key={s}
          accessibilityRole="tab"
          accessibilityState={{ selected: index === i }}
          style={{
            flex: 1,
            minHeight: 48,
            justifyContent: 'center',
            paddingHorizontal: 4,
            paddingVertical: 6,
          }}
          onPress={() => go(i)}
        >
          <T size={14} center bold={index === i} color={index === i ? c.accent : c.sub}>
            {s}
          </T>
        </ScalePressable>
      ))}
      <Animated.View
        pointerEvents="none"
        style={[
          { position: 'absolute', left: 0, bottom: 0, height: 2.5, backgroundColor: c.signal },
          line,
        ]}
      />
    </View>
  );
}
function Transcript({ item, seek }: { item: Item; seek?: (n: number) => void }) {
  const { c, tr } = useUI();
  return (
    <>
      {item.transcriptKind === 'untimed_guide' && (
        <T size={13} color={c.caution}>
          {tr('据节目说明整理', 'Based on the show notes')}
        </T>
      )}
      {item.transcript?.length && item.transcriptKind !== 'none' ? (
        item.transcript.map((t, i) => (
          <Row key={i} style={{ paddingVertical: 8, gap: 6 }}>
            {item.transcriptKind === 'timed' &&
              t.startSec !== null &&
              Number.isFinite(t.startSec) &&
              (seek ? (
                <Btn active label={clock(t.startSec)} action={() => seek(t.startSec!)} />
              ) : (
                <T mono color={c.meta}>
                  {clock(t.startSec)}
                </T>
              ))}
            <T flex>{t.text}</T>
          </Row>
        ))
      ) : (
        <T>{exampleText(item, content(item), tr)}</T>
      )}
    </>
  );
}
export function Podcast({ item }: { item: Item }) {
  const insets = useSafeAreaInsets();
  const { c, episode, play, audio, show, run, language, tr } = useUI();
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
      <Tabs
        tabs={[
          tr('字幕', 'Transcript'),
          tr('节目说明', 'Show notes'),
          tr('摘要与翻译', 'Summary & translation'),
        ]}
        pager={pager}
      />
      <AnimatedPager {...pager.props}>
        {[0, 1, 2].map((page) => (
          <View key={page} collapsable={false}>
            <ScrollView contentContainerStyle={{ padding: 16, gap: 14 }}>
              <T bold serif size={23}>
                {exampleText(item, item.title, tr)}
              </T>
              {page === 0 ? (
                <Transcript item={item} seek={seek} />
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
                    label={tr('生成摘要', 'Generate summary')}
                    action={() =>
                      run(async () => {
                        const result = await generate('summarize', content(item), '节目说明');
                        setSummary(result);
                        store.putItem({
                          ...store.get(item.id)!,
                          aiDigestMd: result.text,
                          digestTag: result.tag,
                        });
                      })
                    }
                  />
                  <Btn
                    label={tr('翻译说明', 'Translate notes')}
                    action={() =>
                      run(async () => setTranslation({ language, tag: await translate(item, language) }))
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
      <View style={{ paddingHorizontal: 12, paddingBottom: insets.bottom, backgroundColor: c.surface }}>
        <Row>
          <T mono size={12}>
            {clock(time)}
          </T>
          <Slider
            accessibilityLabel={tr('进度', 'Progress')}
            value={time}
            maximumValue={duration || 1}
            minimumTrackTintColor={c.signal}
            thumbTintColor={c.signal}
            style={{ flex: 1, height: 48 }}
            onSlidingComplete={seek}
          />
          <T mono size={12}>
            {clock(duration)}
          </T>
        </Row>
        <Row>
          <Btn label="−15s" grow action={() => seek(time - 15)} />
          <ScalePressable
            accessibilityLabel={active && status.playing ? tr('暂停', 'Pause') : tr('播放', 'Play')}
            onPress={() => play(item)}
            style={{
              width: 52,
              height: 52,
              borderRadius: 26,
              backgroundColor: c.signal,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <PlayingIcon color={c.on} size={24} />
          </ScalePressable>
          <Btn grow label="+30s" action={() => seek(time + 30)} />
          <Btn grow label={(status.playbackRate || 1) + '×'} action={() => show(<Speed />)} />
          <Btn
            grow
            label={tr('问助手', 'Ask')}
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
        </Row>
      </View>
    </>
  );
}
function Speed() {
  const { audio, close, tr } = useUI();
  return (
    <Panel title={tr('播放速度', 'Playback speed')}>
      {[0.75, 1, 1.25, 1.5, 1.75, 2].map((n) => (
        <Btn
          key={n}
          label={n + '×'}
          action={() => {
            audio.setPlaybackRate(n);
            close();
          }}
        />
      ))}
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
    item.id === 'demo8' ? require('../../assets/trace.mp4') : uri.startsWith('file:///') ? uri : null;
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

function DirectPlayer({ source, start, tick, seek }: DirectPlaybackProps & { source: string | number }) {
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
    <VideoView style={styles.fill} player={player} nativeControls fullscreenOptions={{ enable: true }} />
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
    if (!id || !/^[-\w]+$/.test(id)) return { html: tr('请打开原 App', 'Open in the original app') };
    return {
      baseUrl: 'https://com.meridianworkbench.mobile/',
      html: `<meta name="viewport" content="width=device-width,initial-scale=1"><style>*{margin:0;border:0}body{background:black}</style><div id="player"></div><script src="https://www.youtube.com/iframe_api"></script><script>
    var player;function onYouTubeIframeAPIReady(){player=new YT.Player("player",{width:"100%",height:"100%",videoId:"${id}",playerVars:{playsinline:1,autoplay:1,start:${Math.floor(start)}},events:{onReady:()=>setInterval(()=>{if(player.getPlayerState()===1)window.ReactNativeWebView.postMessage(JSON.stringify([player.getCurrentTime(),player.getDuration()]))},1000)}})}
   </script>`,
    };
  }, [item.id, language]);
  useEffect(() => {
    if (!source.uri)
      seek.current = (n) => ref.current?.injectJavaScript('player.seekTo(' + Number(n) + ',true);true;');
    return () => {
      seek.current = null;
    };
  }, []);
  return (
    <WebView<object>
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
          if (!source.uri && Number.isFinite(p) && Number.isFinite(d) && p >= 0 && d > p) tick(p, d);
        } catch {}
      }}
    />
  );
}
export function Video({ item, resolvedStart }: { item: Item; resolvedStart?: number }) {
  const insets = useSafeAreaInsets();
  const { c, scale, pause, pref, tr } = useUI();
  const { width, fontScale } = useWindowDimensions();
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
  const stage = (width * 9) / 16;
  const thumbnail = item.thumbnailUrl && parseStrictPublicHttpsUrl(item.thumbnailUrl)?.href;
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
          label={tr('已暂停于 ' + clock(time) + ' · 展开', 'Paused at ' + clock(time) + ' · Expand')}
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
            <ImageBackground
              style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}
              imageStyle={{ opacity: 0.26 }}
              source={thumbnail ? { uri: thumbnail } : undefined}
            >
              <View
                style={{
                  position: 'absolute',
                  left: 12,
                  top: 12,
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  borderRadius: 5,
                  backgroundColor: '#252a36',
                }}
              >
                <T mono size={12} color="#d9dfe9">
                  {item.id === 'demo8'
                    ? tr('离线演示', 'OFFLINE DEMO')
                    : bili
                      ? 'Bilibili · ' + (mediaPartIdentity(item.url) || 'p1').toUpperCase()
                      : external
                        ? 'YouTube'
                        : item.platform || 'VIDEO'}
                </T>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={tr('播放视频', 'Play video')}
                style={({ pressed }) => [
                  styles.row,
                  {
                    minHeight: 50,
                    gap: 6,
                    paddingHorizontal: 16,
                    borderRadius: 25,
                    borderWidth: 1,
                    borderColor: '#858d9a',
                    backgroundColor: pressed ? '#3b4150' : '#14171fde',
                  },
                ]}
                onPress={() => {
                  pause();
                  play(true);
                }}
              >
                <Play color="#f0f2f7" size={19} />
                <T bold color="#f0f2f7" size={16}>
                  {start ? tr('续播', 'Resume') : tr('播放视频', 'Play')} ·{' '}
                  {clock(start || item.durationSec || store.progress(item.id)?.durationSec)}
                </T>
              </Pressable>
            </ImageBackground>
          )}
        </View>
      )}
      <View onLayout={(e) => setTabs(e.nativeEvent.layout.height)}>
        <Tabs
          tabs={[
            tr('摘要与看点', 'Highlights'),
            tr('字幕与笔记', 'Captions & notes'),
            tr('问助手', 'Ask assistant'),
          ]}
          pager={pager}
        />
      </View>
      <View style={{ flex: 1, paddingBottom: insets.bottom, backgroundColor: c.surface }}>
        <AnimatedPager {...pager.props} scrollEnabled={!editing} keyboardDismissMode="on-drag">
          {[0, 1].map((page) => (
            <View key={page} collapsable={false}>
              <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
                <T bold size={19}>
                  {exampleText(item, item.title, tr)}
                </T>
                {page === 0 ? (
                  <>
                    <T>{item.aiDigestMd || extract(exampleText(item, evidence.text, tr))}</T>
                    <T mono size={12} color={c.meta}>
                      {tagLabel(
                        item.digestTag
                          ? cached(item.digestTag)
                          : {
                              who: item.aiProvenance || '本地提取',
                              scope: evidence.scope,
                              origin: item.aiDigestMd ? '本机缓存' : '本机生成',
                            },
                        tr,
                      )}
                    </T>
                  </>
                ) : (
                  <>
                    <Transcript
                      item={item}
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
                    bordered
                    label={tr('标记此刻 ', 'Mark ') + clock(bili ? Number(manual) || 0 : time)}
                    disabled={bili && !/^\d+$/.test(manual)}
                    active
                    action={() => mark(bili ? Number(manual) : Math.floor(time))}
                  />
                  {item.id !== 'demo8' && !!parseStrictPublicHttpsUrl(item.url) && (
                    <Btn
                      grow
                      bordered
                      trailing={ArrowUpRight}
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
                  <T mono size={12} color={c.meta}>
                    {tr('可在「字幕与笔记」中保留本机笔记', 'Save local notes in Captions & notes.')}
                  </T>
                )}
                <T mono size={12} color={c.meta}>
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
    </View>
  );
}
