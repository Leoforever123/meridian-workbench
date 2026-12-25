import { resolveSafeMediaUrl } from '../sync/feeds';
import React, { useState, useEffect, useContext, useRef } from 'react';
import {
  View,
  Text,
  Pressable,
  BackHandler,
  ScrollView,
  StyleSheet,
  TextInput,
  KeyboardAvoidingView,
  Platform,
  useColorScheme,
  AppState,
  Linking,
  AccessibilityInfo,
  type TextInputProps,
  type ViewStyle,
  type PressableProps,
  useWindowDimensions,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withSpring,
  withTiming,
  withRepeat,
  interpolate,
  Extrapolation,
  FadeInDown,
  FadeOutDown,
  useReducedMotion,
  Easing,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import {
  SPRING_PRESS,
  SPRING_SHEET,
  SPRING_SNAPPY,
  resolveMiniPlayerSwipe,
  resolveSheetGesture,
  rubberBand,
  resolveEdgeSwipeBack,
} from '../motion';
import { hapticTick, hapticLight } from '../haptics';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import { router, useRootNavigationState } from 'expo-router';
import * as Sharing from 'expo-sharing';
import * as SystemUI from 'expo-system-ui';
import { getLocales } from 'expo-localization';
import { exampleText, translator, errorText } from '../i18n';
import { receiveShare, sharedText } from '../intake';
import { Check, ChevronRight, X, ArrowLeft, AudioLines, Play, Pause, type IconType } from './icons';
import { useAudioPlayer, useAudioPlayerStatus, setAudioModeAsync } from 'expo-audio';
import { themes } from '../theme/tokens';
import { store, session, connect, sync, bridge } from '../runtime';
import { activeRouteKey, CitationStack, type Scope, type Item, type Theme, resume } from '../model';
type Toast = { text: string; undo?: () => void };
type PairScreen = React.ComponentType<{ initialCode?: string }>;
type SheetMode = 'auto' | 'half' | 'full';
function useController(Pair: PairScreen) {
  const [mode, setMode] = useState<SheetMode>('auto');
  const [revision, bump] = React.useReducer((x) => x + 1, 0);
  const [sheet, set] = useState<React.ReactNode>(null);
  const [sheetId, identify] = useState(0);
  const generation = useRef(0);
  const closeRef = useRef<(() => void) | null>(null);
  const finishClose = React.useCallback((id: number) => {
    if (generation.current === id) set(null);
  }, []);
  const [tall, expand] = useState(false);
  const [notice, notify] = useState<Toast>();
  const [busy, working] = useState('');
  const [episode, choose] = useState<Item>();
  const [playing, setPlaying] = useState(false);
  const [reduce, setReduce] = useState(useReducedMotion());
  const audio = useAudioPlayer(null, { updateInterval: 500 });
  const pendingAudio = useRef<{ remove: () => void } | null>(null);
  const saveAudio = useRef<ReturnType<typeof session> | null>(null);
  const theme = store.pref<Theme>('theme', useColorScheme() === 'light' ? 'paper' : 'dark');
  const c = themes[theme],
    scale = store.pref('scale', 1),
    language = store.pref<string>(
      'language',
      getLocales()[0]?.languageCode === 'zh' ? 'zh-CN' : 'en-US',
    );
  const tr = translator(language);
  const show = (body: React.ReactNode, size: SheetMode | boolean = 'auto') => {
    const next = typeof size === 'boolean' ? (size ? 'full' : 'auto') : size;
    identify(++generation.current);
    setMode(next);
    expand(next === 'full');
    set(body);
  };
  const close = React.useCallback(() => closeRef.current?.(), []);
  const toast = (text: string, undo?: () => void) => notify({ text, undo });
  const pref = (k: string, v: unknown) => {
    store.save(k, v);
    bump();
  };
  const run = async (task: () => Promise<unknown>, label = tr('执行中…', 'Working…')) => {
    working(label);
    try {
      await task();
      bump();
      return true;
    } catch (e) {
      toast(errorText(e, tr));
      return false;
    } finally {
      working('');
    }
  };
  const open = (id: string, block?: number) => {
    close();
    router.push({ pathname: '/detail', params: { id, ...(block === undefined ? {} : { block }) } });
  };
  const nav = useRootNavigationState();
  const routeKey = activeRouteKey(nav);
  const citations = useRef(new CitationStack());
  const restores = useRef<((scope: Scope) => React.ReactNode)[]>([]);
  const cite = (id: string, scope: Scope, render: (scope: Scope) => React.ReactNode) => {
    citations.current.push({
      sourceTab: nav.index,
      queryScope: scope.label,
      routeKey,
      assistantOpen: true,
      assistantScope: scope,
    });
    restores.current.push(render);
    close();
    router.push({ pathname: '/detail', params: { id, citation: Date.now().toString() } });
  };
  useEffect(() => {
    const frame = citations.current.peek();
    if (!frame || frame.routeKey !== routeKey) return;
    citations.current.back();
    const render = restores.current.pop();
    if (frame.assistantOpen && frame.assistantScope && render)
      show(render(frame.assistantScope), 'half');
  }, [routeKey]);
  const change = (i: Item, k: 'isRead' | 'isStarred' | 'desktopQueueState', v: string | boolean) => {
    const old = i[k] ?? (k === 'desktopQueueState' ? 'none' : false);
    store.change(i.id, k, v);
    bump();
    toast(
      k === 'desktopQueueState'
        ? v === 'queued'
          ? i.localOnly
            ? tr('仅保存在本机', 'Saved on this device only')
            : tr('已留待桌面，连接后送达', 'Queued for desktop when connected')
          : v === 'completed'
            ? tr('已完成', 'Completed')
            : tr('已移出队列', 'Removed from queue')
        : k === 'isRead'
          ? v
            ? tr('已读', 'Marked as read')
            : tr('未读', 'Marked as unread')
          : v
            ? tr('已星标', 'Starred')
            : tr('已取消星标', 'Unstarred'),
      () => {
        store.change(i.id, k, old);
        bump();
      },
    );
  };
  const flush = () => {
    if (audio.isLoaded && audio.duration) saveAudio.current?.(audio.currentTime, audio.duration);
  };
  const audioRequest = useRef(0);
  const pause = () => {
    audioRequest.current++;
    flush();
    audio.pause();
  };
  const play = async (item: Item, time?: number) => {
    const requestId = ++audioRequest.current;
    if (item.id === episode?.id) {
      if (time !== undefined) void audio.seekTo(time);
      if (audio.playing && time === undefined) pause();
      else audio.play();
      return;
    }
    const uri = item.mediaUrl || item.url;
    let source: string | number;
    try {
      source =
        item.id === 'demo2'
          ? require('../../assets/commute.mp3')
          : uri.startsWith('file:///')
            ? uri
            : await resolveSafeMediaUrl(uri);
    } catch {
      if (requestId === audioRequest.current) toast(tr('无法播放此音频', 'Unable to play audio'));
      return;
    }
    if (requestId !== audioRequest.current) return;
    pause();
    choose(item);
    saveAudio.current = session(item);
    pendingAudio.current?.remove();
    const start = time ?? resume(store.progress(item.id));
    pendingAudio.current = audio.addListener('playbackStatusUpdate', (s) => {
      if (!s.isLoaded) return;
      pendingAudio.current?.remove();
      pendingAudio.current = null;
      if (start) void audio.seekTo(start);
      audio.setActiveForLockScreen(true, {
        title: exampleText(item, item.title, tr),
        artist: item.sourceTitle,
      });
      audio.play();
    });
    audio.replace(source);
  };
  const invitation = useRef(0);
  const receive = React.useEffectEvent((url?: string | null) => {
    if (url?.startsWith('meridian://pair?')) {
      show(<Pair key={++invitation.current} initialCode={url} />, true);
      return;
    }
    const save = (value: string) => {
      const item = receiveShare(store, value);
      if (item === undefined) return;
      toast(
        item
          ? tr('已收录到资料库 · ', 'Saved to Library · ') + item.title
          : tr('文本已保存到简报与笔记', 'Text saved to Briefings & Notes'),
      );
      bump();
    };
    try {
      const deep = sharedText(url);
      if (deep) save(deep);
      const shared = Sharing.getSharedPayloads();
      for (const payload of shared) save(payload.value);
      if (shared.length) Sharing.clearSharedPayloads();
    } catch (e) {
      toast(errorText(e, tr));
    }
  });
  useEffect(() => {
    if (!store.pref('language', '')) store.save('language', language);
    void setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: true,
      interruptionMode: 'doNotMix',
    });
    const sub = audio.addListener('playbackStatusUpdate', (s) => {
      setPlaying(s.playing);
      if (s.didJustFinish) flush();
    });
    const timer = setInterval(() => {
      if (audio.playing) flush();
    }, 8000);
    void AccessibilityInfo.isReduceMotionEnabled().then(setReduce);
    const motion = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduce);
    const incoming = Linking.addEventListener('url', (e) => receive(e.url));
    void Linking.getInitialURL().then(receive);
    const refresh = async () => {
      if (!bridge()) return;
      try {
        await sync();
      } catch (e) {
        store.save(
          'bridgeState',
          String(e).includes('撤销') ? '设备已撤销，请重新配对' : '桌面休眠或网络不可用 · 待重连',
        );
      }
      bump();
    };
    void connect().then(refresh);
    const ticker = setInterval(() => {
      if (AppState.currentState === 'active') void refresh();
    }, 60000);
    const active = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        receive();
        void refresh();
      } else flush();
    });
    return () => {
      audioRequest.current++;
      sub.remove();
      active.remove();
      motion.remove();
      incoming.remove();
      clearInterval(ticker);
      clearInterval(timer);
    };
  }, []);
  useEffect(() => {
    if (notice) {
      const t = setTimeout(() => notify(undefined), 5000);
      return () => clearTimeout(t);
    }
  }, [notice]);
  useEffect(() => {
    void SystemUI.setBackgroundColorAsync(c.canvas);
  }, [theme]);
  return {
    c,
    theme,
    scale,
    tr,
    language,
    revision,
    bump,
    notice,
    notify,
    busy,
    sheet,
    sheetId,
    closeRef,
    finishClose,
    mode,
    tall,
    expand,
    show,
    close,
    toast,
    pref,
    run,
    open,
    cite,
    change,
    episode,
    playing,
    audio,
    pause,
    play,
    reduce,
  };
}
const Context = React.createContext<ReturnType<typeof useController>>(null!);
export const useUI = () => useContext(Context);
export const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  header: { minHeight: 52, paddingVertical: 3, paddingHorizontal: 4, borderBottomWidth: 1 },
  pad: { paddingHorizontal: 16 },
  fill: { flex: 1 },
  line: { borderBottomWidth: StyleSheet.hairlineWidth },
});
function Notice({ floating = false }: { floating?: boolean }) {
  const { notice, busy, c, notify, reduce, tr, episode } = useUI();
  const insets = useSafeAreaInsets();
  const x = useSharedValue(0);
  const y = useSharedValue(0);
  const dismiss = () => notify((current) => (current === notice ? undefined : current));
  const swipe = Gesture.Pan()
    .enabled(!!notice && !busy)
    .maxPointers(1)
    .minDistance(8)
    .onUpdate((e) => {
      if (!reduce) {
        x.value = e.translationX;
        y.value = Math.max(0, e.translationY);
      }
    })
    .onEnd((e, success) => {
      if (success && (e.translationY > 20 || e.velocityY > 350 || Math.abs(e.translationX) > 72)) {
        scheduleOnRN(dismiss);
      } else {
        x.value = withSpring(0, SPRING_SNAPPY);
        y.value = withSpring(0, SPRING_SNAPPY);
      }
    });
  const drag = useAnimatedStyle(() => ({
    transform: [{ translateX: x.value }, { translateY: y.value }],
  }));
  useEffect(() => {
    x.value = 0;
    y.value = 0;
  }, [notice, busy]);
  if (!busy && !notice) return null;
  return (
    <Animated.View
      entering={reduce ? undefined : FadeInDown.springify().stiffness(380).damping(30).mass(0.85)}
      exiting={reduce ? undefined : FadeOutDown.springify().stiffness(380).damping(30).mass(0.85)}
      style={
        floating && {
          position: 'absolute',
          bottom: insets.bottom + (episode ? 118 : 64),
          left: 12,
          right: 12,
        }
      }
    >
      <GestureDetector gesture={swipe}>
        <Animated.View
          accessibilityLiveRegion="polite"
          style={[
            styles.row,
            styles.pad,
            {
              minHeight: 48,
              backgroundColor: c.soft,
              borderWidth: 1,
              borderColor: c.line,
              borderRadius: 8,
            },
            drag,
          ]}
        >
          <T flex color={c.accent}>
            {busy || notice?.text}
          </T>
          {!!notice?.undo && !busy && (
            <Btn
              label={tr('撤销', 'Undo')}
              action={() => {
                notice.undo?.();
                dismiss();
              }}
            />
          )}
        </Animated.View>
      </GestureDetector>
    </Animated.View>
  );
}

function SheetSurface() {
  const { c, sheet, close, mode, tall, expand, reduce, tr, finishClose, closeRef, sheetId } = useUI();
  const { height: screenHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [containerHeight, measure] = useState(screenHeight);
  const available = containerHeight - insets.top;
  const full = available * 0.92;
  const half = available * 0.58;
  const target = tall ? full : half;
  const tallSV = useSharedValue(tall);
  const dragBase = useSharedValue(target);
  const height = useSharedValue(target);
  const measured = useSharedValue(screenHeight);
  const y = useSharedValue(reduce ? 0 : screenHeight);
  const dragging = useSharedValue(false);
  const closing = useSharedValue(false);
  const [leaving, leave] = useState(false);

  React.useLayoutEffect(() => {
    if (!closing.value) y.value = reduce ? 0 : withSpring(0, SPRING_SHEET);
  }, [reduce]);
  React.useLayoutEffect(() => {
    tallSV.value = tall;
  }, [tall]);
  React.useLayoutEffect(() => {
    height.value = reduce ? target : withSpring(target, SPRING_SHEET);
  }, [target, reduce]);
  React.useLayoutEffect(() => {
    function requestClose() {
      if (reduce) return finishClose(sheetId);
      if (closing.value) return;
      closing.value = true;
      leave(true);
      y.value = withTiming(screenHeight, { duration: 185 }, (finished) => {
        if (finished) scheduleOnRN(finishClose, sheetId);
      });
    }
    closeRef.current = requestClose;
    return () => {
      closeRef.current = null;
    };
  }, [reduce, screenHeight, sheetId, finishClose]);
  useEffect(() => {
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      close();
      return true;
    });
    return () => back.remove();
  }, [close]);

  const release = (result: ReturnType<typeof resolveSheetGesture>) => {
    void hapticTick(reduce);
    if (result === 'dismiss') close();
    else expand(result === 'expand');
  };
  const pan = Gesture.Pan()
    .enabled(!leaving)
    .maxPointers(1)
    .activeOffsetY([-5, 5])
    .onStart(() => {
      dragBase.value = tallSV.value ? full : half;
      dragging.value = true;
    })
    .onUpdate((e) => {
      if (closing.value || reduce) return;
      const dy = e.translationY;
      const lift =
        mode === 'half' && !tallSV.value ? Math.min(full - dragBase.value, Math.max(0, -dy)) : 0;
      height.value = dragBase.value + lift;
      y.value = dy >= 0 ? dy : rubberBand(dy + lift, 84);
    })
    .onEnd((e, success) => {
      dragging.value = false;
      if (closing.value) return;
      const result = success
        ? resolveSheetGesture(
            mode,
            tallSV.value,
            e.translationY,
            e.velocityY,
            mode === 'auto' ? measured.value : dragBase.value,
          )
        : 'stay';
      if (result === 'expand' || result === 'collapse') tallSV.value = result === 'expand';
      if (result !== 'stay') scheduleOnRN(release, result);
      if (result === 'dismiss') return;
      const next = tallSV.value ? full : half;
      height.value = reduce ? next : withSpring(next, SPRING_SHEET);
      y.value = reduce ? 0 : withSpring(0, SPRING_SHEET);
    });
  const sheetStyle = useAnimatedStyle(() => ({
    height: mode === 'auto' ? undefined : height.value,
    transform: [{ translateY: y.value }],
  }));
  const scrim = useAnimatedStyle(() => ({
    opacity: interpolate(
      y.value,
      [0, Math.max(1, mode === 'auto' ? measured.value : height.value)],
      [0.54, 0],
      Extrapolation.CLAMP,
    ),
  }));
  const pill = useAnimatedStyle(() => ({
    transform: [{ scaleX: reduce ? 1 : withSpring(dragging.value ? 1.18 : 1, SPRING_PRESS) }],
    backgroundColor: dragging.value ? c.control : c.line,
  }));
  return (
    <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} style={styles.fill}>
      <View
        style={{ flex: 1, paddingTop: insets.top, justifyContent: 'flex-end' }}
        onLayout={(e) => measure(e.nativeEvent.layout.height)}
      >
        <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: '#000' }, scrim]}>
          <Pressable
            style={styles.fill}
            onPress={close}
            accessibilityRole="button"
            accessibilityLabel={tr('关闭', 'Close')}
          />
        </Animated.View>
        <Animated.View
          pointerEvents={leaving ? 'none' : 'auto'}
          onLayout={
            mode === 'auto'
              ? (e) => {
                  measured.value = e.nativeEvent.layout.height;
                }
              : undefined
          }
          style={[
            {
              maxHeight: mode === 'auto' ? '86%' : '100%',
              backgroundColor: c.panel,
              borderTopLeftRadius: 16,
              borderTopRightRadius: 16,
              paddingBottom: insets.bottom,
              overflow: 'hidden',
            },
            sheetStyle,
          ]}
        >
          <Row style={{ minHeight: 46, justifyContent: 'center' }}>
            <GestureDetector gesture={pan}>
              <View style={{ flex: 1, minHeight: 46 }} />
            </GestureDetector>
            <Animated.View
              pointerEvents="none"
              style={[
                {
                  position: 'absolute',
                  top: 10,
                  left: '50%',
                  marginLeft: -18,
                  width: 36,
                  height: 4,
                  borderRadius: 2,
                },
                pill,
              ]}
            />
            {/* Reserve the right edge and let longer labels grow outside the pan target. */}
            <Row
              style={{
                minWidth: mode !== 'auto' ? 128 : 56,
                justifyContent: 'flex-end',
                paddingRight: 6,
                gap: 8,
              }}
            >
              {mode !== 'auto' && (
                <Btn
                  bordered
                  compact
                  label={tall ? tr('收起', 'Collapse') : tr('展开', 'Expand')}
                  action={() => expand(!tall)}
                />
              )}
              <Btn compact icon={X} label={tr('关闭', 'Close')} action={close} />
            </Row>
          </Row>
          <Notice />
          {sheet}
        </Animated.View>
      </View>
    </KeyboardAvoidingView>
  );
}

export function Provider({ children, Pair }: { children: React.ReactNode; Pair: PairScreen }) {
  const ui = useController(Pair);
  return (
    <Context.Provider value={ui}>
      <StatusBar style={ui.theme === 'dark' ? 'light' : 'dark'} />
      <View
        style={styles.fill}
        accessibilityElementsHidden={!!ui.sheet}
        importantForAccessibility={ui.sheet ? 'no-hide-descendants' : 'auto'}
      >
        {children}
      </View>
      {ui.sheet ? (
        <View
          style={[StyleSheet.absoluteFill, { zIndex: 1000, elevation: 1000 }]}
          accessibilityViewIsModal
          importantForAccessibility="yes"
        >
          <SheetSurface key={ui.sheetId} />
        </View>
      ) : (
        <Notice floating />
      )}
    </Context.Provider>
  );
}
export function Screen({ children }: { children: React.ReactNode }) {
  const { c } = useUI();
  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={{ flex: 1, backgroundColor: c.canvas }}>
      <KeyboardAvoidingView style={styles.fill} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        {children}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
export function T({
  children,
  size = 15,
  color,
  mono,
  bold,
  flex,
  lines,
  serif,
  shrink,
  center,
}: {
  children: React.ReactNode;
  size?: number;
  color?: string;
  mono?: boolean;
  bold?: boolean;
  flex?: boolean;
  lines?: number;
  serif?: boolean;
  shrink?: boolean;
  center?: boolean;
}) {
  const { c, scale } = useUI();
  return (
    <Text
      selectable={false}
      numberOfLines={lines}
      style={{
        fontSize: size * scale,
        lineHeight: Math.round(size * scale * 1.46),
        color: color ?? c.ink,
        fontWeight: bold ? '600' : '400',
        flex: flex ? 1 : undefined,
        flexShrink: shrink ? 1 : undefined,
        textAlign: center ? 'center' : undefined,
        fontVariant: ['tabular-nums'],
        fontFamily: mono
          ? Platform.select({ ios: 'Menlo', android: 'monospace' })
          : serif
            ? Platform.select({ ios: 'Georgia', android: 'serif' })
            : undefined,
      }}
    >
      {children}
    </Text>
  );
}
export function Row({ children, style }: { children: React.ReactNode; style?: ViewStyle }) {
  return <View style={[styles.row, style]}>{children}</View>;
}
const AnimatedPressable = Animated.createAnimatedComponent(Pressable);
export function ScalePressable({
  style,
  disabled,
  onPressIn,
  onPressOut,
  ...props
}: Omit<PressableProps, 'style'> & { style?: React.ComponentProps<typeof View>['style'] }) {
  const { reduce } = useUI();
  const pressed = useSharedValue(false);
  const feedback = useAnimatedStyle(() => ({
    transform: [{ scale: reduce ? 1 : withSpring(pressed.value ? 0.968 : 1, SPRING_PRESS) }],
    opacity: disabled ? 0.5 : pressed.value ? 0.78 : 1,
  }));
  return (
    <AnimatedPressable
      accessibilityRole="button"
      disabled={disabled}
      {...props}
      onPressIn={(e) => {
        pressed.value = true;
        onPressIn?.(e);
      }}
      onPressOut={(e) => {
        pressed.value = false;
        onPressOut?.(e);
      }}
      style={[feedback, style]}
    />
  );
}

// Measure the inner track, excluding insets, so the capsule and finger share coordinates.
export function ScrubTrack({
  count,
  itemKeys,
  activeIndex,
  onSelect,
  children,
  tabs = false,
}: {
  count: number;
  itemKeys?: readonly string[];
  activeIndex: number;
  onSelect: (i: number) => void;
  children: React.ReactNode;
  tabs?: boolean;
}) {
  const { c, reduce } = useUI();
  const width = useSharedValue(0);
  const lastIndexSV = useSharedValue(activeIndex);
  // A new list can keep the same active index while the last scrub belongs to the old list.
  const itemKeysSignature = JSON.stringify(itemKeys);
  React.useLayoutEffect(() => {
    lastIndexSV.value = activeIndex;
  }, [activeIndex, itemKeysSignature, lastIndexSV]);
  const pan = Gesture.Pan()
    .maxPointers(1)
    .activeOffsetX([-10, 10])
    .failOffsetY([-12, 12])
    .onUpdate((e) => {
      if (!width.value) return;
      const i = Math.max(0, Math.min(count - 1, Math.floor(e.x / width.value)));
      if (lastIndexSV.value === i) return;
      lastIndexSV.value = i;
      scheduleOnRN(onSelect, i);
    });
  const capsule = useAnimatedStyle(() => ({
    width: width.value,
    opacity: activeIndex < 0 ? 0 : 1,
    transform: [
      {
        translateX: reduce
          ? activeIndex * width.value
          : withSpring(activeIndex * width.value, SPRING_SNAPPY),
      },
    ],
  }));
  return (
    <GestureDetector gesture={pan}>
      <View
        onLayout={(e) => {
          width.value = e.nativeEvent.layout.width / count;
        }}
        style={{ flexDirection: 'row' }}
      >
        <Animated.View
          pointerEvents="none"
          style={[{ position: 'absolute', left: 0, top: tabs ? 4 : 0, bottom: tabs ? 4 : 0 }, capsule]}
        >
          <View
            style={
              tabs
                ? { flex: 1, marginHorizontal: 6, backgroundColor: c.soft, borderRadius: 14 }
                : {
                    flex: 1,
                    borderRadius: 8,
                    backgroundColor: c.panel,
                    borderWidth: 1,
                    borderColor: c.line,
                  }
            }
          />
        </Animated.View>
        {children}
      </View>
    </GestureDetector>
  );
}

export function SegmentedBar({
  items,
  activeKey,
  onSelect,
  onActivePress,
}: {
  items: { key: string; label: string; trailing?: IconType }[];
  activeKey: string;
  onSelect: (key: string) => void;
  onActivePress?: (key: string) => void;
}) {
  const { c, reduce } = useUI();
  const activeIndex = items.findIndex((v) => v.key === activeKey);
  const select = (i: number) => {
    void hapticTick(reduce);
    onSelect(items[i].key);
  };
  return (
    <View
      style={{
        marginHorizontal: 14,
        marginVertical: 6,
        padding: 3,
        borderRadius: 11,
        backgroundColor: c.inset,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: c.line,
      }}
    >
      <ScrubTrack
        count={items.length}
        itemKeys={items.map((item) => item.key)}
        activeIndex={activeIndex}
        onSelect={select}
      >
        {items.map(({ key, label, trailing: Trailing }, i) => {
          const active = i === activeIndex;
          const color = active ? c.accent : c.sub;
          return (
            <ScalePressable
              key={key}
              accessibilityRole="tab"
              accessibilityLabel={label}
              accessibilityState={{ selected: active }}
              onPress={() => (active ? onActivePress?.(key) : select(i))}
              style={[
                styles.row,
                { flex: 1, minHeight: 48, paddingHorizontal: 3, justifyContent: 'center', gap: 2 },
              ]}
            >
              <T center shrink bold={active} color={color} size={13}>
                {label}
              </T>
              {Trailing && <Trailing color={color} size={14} />}
            </ScalePressable>
          );
        })}
      </ScrubTrack>
    </View>
  );
}

export function useDirectionalSlide(index: number) {
  const { reduce } = useUI();
  const last = useRef(index);
  const phase = useSharedValue(0);
  React.useLayoutEffect(() => {
    const direction = Math.sign(index - last.current);
    last.current = index;
    phase.value = reduce ? 0 : direction;
    if (!reduce && direction)
      phase.value = withTiming(0, { duration: 170, easing: Easing.out(Easing.cubic) });
  }, [index, reduce]);
  return useAnimatedStyle(() => ({
    opacity: 1 - Math.abs(phase.value) * 0.28,
    transform: [{ translateX: 16 * phase.value }],
  }));
}

export function EdgeBack({
  children,
  edge,
  back,
  enabled = true,
  slideIn = false,
}: {
  children: React.ReactNode;
  edge: number;
  back: () => void;
  enabled?: boolean;
  slideIn?: boolean;
}) {
  const { width } = useWindowDimensions();
  const { c, reduce } = useUI();
  const x = useSharedValue(slideIn && !reduce ? width : 0);
  React.useLayoutEffect(() => {
    x.value = reduce ? 0 : withSpring(0, SPRING_SHEET);
  }, [reduce, enabled]);
  const finish = () => {
    void hapticTick(reduce);
    back();
  };
  const gesture = Gesture.Pan()
    .enabled(enabled)
    .maxPointers(1)
    .hitSlop({ left: 0, width: edge })
    .activeOffsetX(10)
    .failOffsetY([-16, 16])
    .onUpdate((e) => {
      if (!reduce) x.value = Math.max(0, e.translationX);
    })
    .onEnd((e, success) => {
      if (success && resolveEdgeSwipeBack(e.translationX, e.velocityX, width)) {
        if (reduce || !slideIn) scheduleOnRN(finish);
        else
          x.value = withTiming(width, { duration: 150 }, (done) => {
            if (done) scheduleOnRN(finish);
          });
      } else x.value = reduce ? 0 : withSpring(0, SPRING_SHEET);
    });
  const style = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }] }));
  return (
    <GestureDetector gesture={gesture}>
      <Animated.View style={[styles.fill, { backgroundColor: c.canvas }, style]}>
        {children}
      </Animated.View>
    </GestureDetector>
  );
}

export function Btn({
  label,
  action,
  active,
  grow,
  icon: Icon,
  iconStyle,
  disabled,
  solid,
  bordered,
  compact,
  trailing: Trailing,
}: {
  label: string;
  action: () => unknown;
  active?: boolean;
  grow?: boolean;
  icon?: IconType;
  iconStyle?: React.ComponentProps<typeof Animated.View>['style'];
  disabled?: boolean;
  solid?: boolean;
  bordered?: boolean;
  compact?: boolean;
  trailing?: IconType;
}) {
  const { c } = useUI();
  const color = solid ? c.on : active ? c.accent : c.ink;
  const icon = Icon && <Icon color={color} size={21} />;
  return (
    <ScalePressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, selected: active }}
      disabled={disabled}
      hitSlop={compact ? { top: 4, bottom: 4 } : undefined}
      onPress={action}
      style={{
        flex: grow ? 1 : undefined,
        minHeight: compact ? 40 : 48,
        minWidth: 48,
        maxWidth: '100%',
        flexDirection: 'row',
        gap: 4,
        paddingHorizontal: compact ? 10 : grow ? 4 : 7,
        paddingVertical: 5,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 8,
        borderWidth: bordered ? 1 : 0,
        borderColor: active ? c.accent : c.line,
        backgroundColor: solid ? c.signal : active ? c.soft : undefined,
      }}
    >
      {(icon && iconStyle ? <Animated.View style={iconStyle}>{icon}</Animated.View> : icon) ?? (
        <T
          shrink
          center
          size={compact || (grow && Trailing) ? 13 : 14}
          color={color}
          bold={active || solid}
        >
          {label}
        </T>
      )}
      {Trailing && <Trailing color={color} size={16} />}
    </ScalePressable>
  );
}
export function Line({
  label,
  value,
  active,
  disabled,
  action,
}: {
  label: string;
  value?: string;
  active?: boolean;
  disabled?: boolean;
  action: () => unknown;
}) {
  const { c } = useUI();
  return (
    <Pressable
      onPress={action}
      disabled={disabled}
      accessibilityState={{ disabled, selected: active }}
      accessibilityRole="button"
      style={({ pressed }) => [
        styles.row,
        styles.line,
        {
          gap: 6,
          opacity: disabled ? 0.5 : 1,
          minHeight: 50,
          paddingVertical: 9,
          borderColor: c.line,
          backgroundColor: pressed ? c.soft : undefined,
        },
      ]}
    >
      <T flex bold={active} color={active ? c.accent : c.ink}>
        {label}
      </T>
      {value && (
        <T color={c.meta} size={13}>
          {value}
        </T>
      )}
      {active ? (
        <Check color={c.accent} size={19} />
      ) : (
        active === undefined && <ChevronRight color={c.meta} size={18} />
      )}
    </Pressable>
  );
}
export function Field(p: TextInputProps) {
  const { c, scale } = useUI();
  const { flex, ...inputStyle } = StyleSheet.flatten(p.style) ?? {};
  return (
    <View style={{ flex, borderColor: c.control, borderWidth: 1, borderRadius: 6 }}>
      <TextInput
        placeholderTextColor={c.meta}
        autoCapitalize="none"
        autoCorrect={false}
        accessibilityLabel={p.placeholder}
        {...p}
        underlineColorAndroid="transparent"
        style={[
          { color: c.ink, fontSize: 16 * scale, minHeight: 46, paddingHorizontal: 12 },
          inputStyle,
          { borderWidth: 0, backgroundColor: 'transparent' },
        ]}
      />
    </View>
  );
}
export function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <ScrollView
      style={{ flexGrow: 0, flexShrink: 1 }}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: 16, gap: 8 }}
    >
      <T bold size={20}>
        {title}
      </T>
      {children}
    </ScrollView>
  );
}
export function Back({ label, action }: { label: string; action?: () => void }) {
  const { c, tr } = useUI();
  return (
    <Row style={{ ...styles.header, borderBottomColor: c.line }}>
      <Btn
        compact
        icon={ArrowLeft}
        label={tr('返回', 'Back')}
        action={action ?? (() => router.back())}
      />
      <T bold flex>
        {label}
      </T>
      <AudioPill compact />
    </Row>
  );
}
export function AudioPill({ compact }: { compact?: boolean }) {
  const { episode, open, tr } = useUI();
  return episode ? (
    <Btn
      compact={compact}
      icon={AudioLines}
      active
      action={() => open(episode.id)}
      label={tr('返回播客', 'Back to podcast')}
    />
  ) : null;
}
function WaveBar({ index, playing }: { index: number; playing: boolean }) {
  const { c, reduce } = useUI();
  const scale = useSharedValue(1);
  useEffect(() => {
    scale.value =
      playing && !reduce
        ? withRepeat(withTiming(0.35, { duration: [390, 290, 470][index] }), -1, true)
        : 1;
  }, [reduce, playing, index]);
  const pulse = useAnimatedStyle(() => ({ transform: [{ scaleY: scale.value }] }));
  return (
    <Animated.View
      style={[
        { width: 3, height: [12, 21, 16][index], borderRadius: 2, backgroundColor: c.signal },
        pulse,
      ]}
    />
  );
}

export function Mini() {
  const { episode, audio, play, playing, c, open, tr, reduce } = useUI();
  const s = useAudioPlayerStatus(audio);
  const progress = useSharedValue(0);
  useEffect(() => {
    const value = s.duration ? Math.max(0, Math.min(1, s.currentTime / s.duration)) : 0;
    progress.value =
      reduce || !playing ? value : withTiming(value, { duration: 480, easing: Easing.linear });
  }, [s.currentTime, s.duration, playing, reduce]);
  const bar = useAnimatedStyle(() => ({ transform: [{ scaleX: progress.value }] }));
  const expand = () => {
    if (!episode) return;
    void hapticLight(reduce);
    open(episode.id);
  };
  const swipe = Gesture.Pan()
    .maxPointers(1)
    .activeOffsetY([-10, 10])
    .failOffsetX([-16, 16])
    .onEnd((e, success) => {
      if (success && resolveMiniPlayerSwipe(e.translationY, e.velocityY) === 'expand')
        scheduleOnRN(expand);
    });
  return episode ? (
    <View style={{ backgroundColor: c.panel, borderTopWidth: 1, borderColor: c.line }}>
      <Row style={{ height: 50 }}>
        <GestureDetector gesture={swipe}>
          <Pressable
            accessibilityRole="button"
            onPress={expand}
            style={[styles.row, { flex: 1, paddingLeft: 16, minHeight: 48, gap: 12 }]}
          >
            <Row style={{ gap: 3 }}>
              {[0, 1, 2].map((i) => (
                <WaveBar key={i} index={i} playing={playing} />
              ))}
            </Row>
            <T flex lines={1}>
              {exampleText(episode, episode.title, tr)}
            </T>
          </Pressable>
        </GestureDetector>
        <Btn
          label={playing ? tr('暂停', 'Pause') : tr('继续', 'Resume')}
          action={() => play(episode)}
          icon={playing ? Pause : Play}
        />
      </Row>
      <Animated.View style={[{ height: 2, backgroundColor: c.signal, transformOrigin: 'left' }, bar]} />
    </View>
  ) : null;
}
