import {
  PaperProvider,
  ThemeProvider,
  MD3DarkTheme,
  MD3LightTheme,
  Button,
  IconButton,
  TouchableRipple,
  Surface,
} from 'react-native-paper';
import BottomSheet, {
  BottomSheetModalProvider,
  BottomSheetBackdrop,
  BottomSheetScrollView,
  BottomSheetTextInput,
  BottomSheetView,
  type BottomSheetBackdropProps,
  type BottomSheetBackgroundProps,
} from '@gorhom/bottom-sheet';
import { GlyphIcon, SettingsIcon, mediumIcon, type Glyph } from './icons';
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
  Keyboard,
  Platform,
  useColorScheme,
  AppState,
  Linking,
  AccessibilityInfo,
  type TextInputProps,
  type TextStyle,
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
  ReduceMotion,
  FadeInDown,
  FadeOutDown,
  useReducedMotion,
  Easing,
  interpolate,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import {
  SPRING_PRESS,
  SPRING_SHEET,
  SPRING_SNAPPY,
  resolveMiniPlayerSwipe,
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
import { CircularRevealOverlay } from './interactions';
import { store, session, connect, sync, bridge } from '../runtime';
import { activeRouteKey, CitationStack, type Scope, type Item, type Theme, resume } from '../model';
type Toast = { text: string; undo?: () => void };
type PairScreen = React.ComponentType<{ initialCode?: string }>;
type SheetMode = 'auto' | 'half' | 'full';
function useSheets() {
  const [mode, setMode] = useState<SheetMode>('auto');
  const [sheet, set] = useState<React.ReactNode>(null);
  const [sheetId, identify] = useState(0);
  const generation = useRef(0);
  const closing = useRef(false);
  const closeRef = useRef<(() => void) | null>(null);
  const finishClose = React.useCallback((id: number) => {
    if (generation.current === id) {
      // The empty overlay is also a generation. Reader can start work from here.
      identify(++generation.current);
      closing.current = false;
      set(null);
    }
  }, []);
  const [tall, expand] = useState(false);
  const show = (body: React.ReactNode, size: SheetMode | boolean = 'auto') => {
    const next = typeof size === 'boolean' ? (size ? 'full' : 'auto') : size;
    closing.current = false;
    identify(++generation.current);
    setMode(next);
    expand(next === 'full');
    set(body);
  };
  // Async callers retain the ID that owned the action, even after a replacement.
  const isCurrentSheet = React.useCallback(
    (id: number) => id === generation.current && !closing.current,
    [],
  );
  const showIfCurrent = (id: number, ...args: Parameters<typeof show>) => {
    if (isCurrentSheet(id)) show(...args);
  };
  const markClosing = React.useCallback((id: number, value: boolean) => {
    if (id === generation.current) closing.current = value;
  }, []);
  const close = React.useCallback(
    (id = generation.current) => {
      if (id !== generation.current) return;
      if (!closeRef.current) return finishClose(id);
      closing.current = true;
      closeRef.current();
    },
    [finishClose],
  );
  return {
    sheet,
    sheetId,
    closeRef,
    finishClose,
    markClosing,
    isCurrentSheet,
    showIfCurrent,
    mode,
    tall,
    expand,
    show,
    close,
  };
}
function useController(Pair: PairScreen) {
  const windowSize = useWindowDimensions();
  const sheets = useSheets();
  const { show, close } = sheets;
  const [revision, bump] = React.useReducer((x) => x + 1, 0);
  const desktopSwipe = useSharedValue(store.pref<string>('leftSwipeAction', 'star') === 'desktop');
  const [notice, notify] = useState<Toast>();
  const [busy, working] = useState('');
  const [episode, choose] = useState<Item>();
  const [miniStackHeight, setMiniStackHeight] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [reveal, setReveal] = useState<{ x: number; y: number; color: string; nonce: number }>();
  const lastPressOrigin = useRef<{ x: number; y: number } | undefined>(undefined);
  const [routeOrigin, setRouteOrigin] = useState<{ x: number; y: number }>();
  const [reduce, setReduce] = useState(useReducedMotion());
  const audio = useAudioPlayer(null, { updateInterval: 500 });
  const pendingAudio = useRef<{ remove: () => void } | null>(null);
  const activeAudio = useRef<{ id: string; save: ReturnType<typeof session> } | null>(null);
  const theme = store.pref<Theme>('theme', useColorScheme() === 'light' ? 'paper' : 'dark');
  const c = themes[theme],
    scale = store.pref('scale', 1),
    language = store.pref<string>(
      'language',
      getLocales()[0]?.languageCode === 'zh' ? 'zh-CN' : 'en-US',
    );
  const tr = translator(language);
  const toast = (text: string, undo?: () => void) => notify({ text, undo });
  const pref = (k: string, v: unknown) => {
    store.save(k, v);
    if (k === 'leftSwipeAction') desktopSwipe.value = v === 'desktop';
    bump();
  };
  const triggerReveal = React.useCallback((originX: number, originY: number, outgoingColor: string) => {
    const x = Math.max(0, Math.min(windowSize.width, originX));
    const y = Math.max(0, Math.min(windowSize.height, originY));
    setReveal({ x, y, color: outgoingColor, nonce: Date.now() });
  }, [windowSize.width, windowSize.height]);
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
  const recordPressOrigin = React.useCallback((x: number, y: number) => {
    const next = { x, y };
    lastPressOrigin.current = next;
    setRouteOrigin(next);
  }, []);
  const open = (id: string, block?: number, origin?: { x: number; y: number }) => {
    close();
    const next = origin ?? lastPressOrigin.current ?? { x: windowSize.width / 2, y: windowSize.height * 0.65 };
    lastPressOrigin.current = next;
    setRouteOrigin(next);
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
  const change = (
    i: Item,
    k: 'isRead' | 'isStarred' | 'desktopQueueState',
    v: string | boolean,
  ) => {
    const old = i[k] ?? (k === 'desktopQueueState' ? 'none' : false);
    store.change(i.id, k, v);
    bump();
    toast(
      k === 'desktopQueueState'
        ? v === 'queued'
          ? i.localOnly
            ? tr('仅保存在本机', 'Saved on this device only')
            : tr('已加入稍后再看', 'Saved to Read Later')
          : v === 'completed'
            ? tr('已标记为已看', 'Marked done')
            : tr('已移出稍后再看', 'Removed from Read Later')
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
    if (audio.isLoaded && audio.duration)
      activeAudio.current?.save(audio.currentTime, audio.duration);
  };
  const audioRequest = useRef(0);
  const cancelPendingAudio = () => {
    pendingAudio.current?.remove();
    pendingAudio.current = null;
  };
  const pause = () => {
    audioRequest.current++;
    cancelPendingAudio();
    flush();
    audio.pause();
  };
  const play = async (item: Item, time?: number) => {
    const requestId = ++audioRequest.current;
    if (item.id === activeAudio.current?.id) {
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
    if (requestId !== audioRequest.current || !store.get(item.id)) return;
    pause();
    choose(item);
    activeAudio.current = { id: item.id, save: session(item) };
    const start = time ?? resume(store.progress(item.id));
    const listener = audio.addListener('playbackStatusUpdate', (s) => {
      if (!s.isLoaded || pendingAudio.current !== listener) return;
      cancelPendingAudio();
      if (start) void audio.seekTo(start);
      audio.setActiveForLockScreen(true, {
        title: exampleText(item, item.title, tr),
        artist: item.sourceTitle,
      });
      audio.play();
    });
    pendingAudio.current = listener;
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
          ? (item.desktopQueueState === 'queued'
              ? tr('已加入稍后再看 · ', 'Saved to Read Later · ')
              : tr('已收录到资料库 · ', 'Saved to Library · ')) + item.title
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
      setPlaying(!!activeAudio.current && s.playing);
      if (s.didJustFinish) flush();
    });
    const unsubscribe = store.onItemRemoved((id) => {
      if (activeAudio.current?.id !== id) return;
      activeAudio.current = null;
      cancelPendingAudio();
      audio.pause();
      audio.clearLockScreenControls();
      audio.replace(null);
      setPlaying(false);
      choose(undefined);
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
      unsubscribe();
      cancelPendingAudio();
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
    ...sheets,
    desktopSwipe,
    toast,
    pref,
    run,
    open,
    recordPressOrigin,
    routeOrigin,
    cite,
    change,
    episode,
    miniStackHeight,
    setMiniStackHeight,
    playing,
    audio,
    pause,
    play,
    reduce,
    reveal,
    triggerReveal,
    clearReveal: () => setReveal(undefined),
  };
}
const Context = React.createContext<ReturnType<typeof useController>>(null!);
export const useUI = () => useContext(Context);
export const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  header: { minHeight: 58, paddingVertical: 5, paddingHorizontal: 4 },
  pad: { paddingHorizontal: 16 },
  fill: { flex: 1 },
});
function Notice({ floating = false }: { floating?: boolean }) {
  const { notice, busy, c, notify, reduce, tr, episode, scale, miniStackHeight } = useUI();
  const insets = useSafeAreaInsets();
  const { fontScale } = useWindowDimensions();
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
  const bottom = insets.bottom + (episode ? 158 : 86);
  const aboveMini = episode && scale * fontScale > 1 && miniStackHeight > 0;
  return (
    <Animated.View
      entering={reduce ? undefined : FadeInDown.springify().stiffness(380).damping(30).mass(0.85)}
      exiting={reduce ? undefined : FadeOutDown.springify().stiffness(380).damping(30).mass(0.85)}
      style={
        floating && {
          position: 'absolute',
          bottom: aboveMini ? Math.max(bottom, miniStackHeight + 12) : bottom,
          left: 12,
          right: 12,
          zIndex: 1101,
          elevation: 1101,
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
              backgroundColor: c.inverseSurface,
              opacity: 1,
              borderRadius: 999,
              paddingVertical: 4,
              elevation: 6,
              shadowColor: '#000',
              shadowOpacity: 0.22,
              shadowRadius: 8,
              shadowOffset: { width: 0, height: 3 },
            },
            drag,
          ]}
        >
          <T flex color={c.inverseOnSurface}>
            {busy || notice?.text}
          </T>
          {!!notice?.undo && !busy && (
            <Pressable
              accessibilityRole="button"
              onPress={() => { notice.undo?.(); dismiss(); }}
              style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 10 }}
            >
              <T bold color={c.inversePrimary}>{tr('撤销', 'Undo')}</T>
            </Pressable>
          )}
        </Animated.View>
      </GestureDetector>
    </Animated.View>
  );
}

function SheetHeader() {
  const { c, close, mode, tall, expand, tr } = useUI();
  return (
    <View>
      <Row style={{ minHeight: 48, paddingHorizontal: 8, justifyContent: 'flex-end' }}>
        <View
          pointerEvents="none"
          style={{
            position: 'absolute',
            top: 12,
            left: '50%',
            marginLeft: -18,
            width: 36,
            height: 4,
            borderRadius: 2,
            backgroundColor: c.outline,
          }}
        />
        {mode !== 'auto' && (
          <IconButton
            style={{ margin: 0 }}
            size={24}
            icon={tall ? 'chevron-down' : 'chevron-up'}
            accessibilityLabel={tall ? tr('收起', 'Collapse') : tr('展开', 'Expand')}
            onPress={() => expand(!tall)}
          />
        )}
        <Btn iconOnly icon={X} label={tr('关闭', 'Close')} action={() => close()} />
      </Row>
    </View>
  );
}
// Gorhom's default background independently exposes an adjustable control.
function SheetBackground({ style, pointerEvents }: BottomSheetBackgroundProps) {
  return (
    <View
      style={style}
      pointerEvents={pointerEvents}
      accessible={false}
      importantForAccessibility="no"
    />
  );
}
function SheetBackdrop(props: BottomSheetBackdropProps) {
  const { tr } = useUI();
  return (
    <BottomSheetBackdrop
      {...props}
      accessibilityLabel={tr('关闭面板', 'Close sheet')}
      accessibilityHint={tr('轻点以关闭面板', 'Tap to close the sheet')}
      appearsOnIndex={0}
      disappearsOnIndex={-1}
      opacity={0.48}
      pressBehavior="close"
    />
  );
}
const InSheet = React.createContext(false);
function SheetSurface() {
  const {
    c,
    sheet,
    close,
    mode,
    tall,
    expand,
    reduce,
    finishClose,
    markClosing,
    closeRef,
    sheetId,
  } = useUI();
  const { height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const ref = useRef<BottomSheet>(null);
  // Gorhom lays out content at the largest snap point. Keep the composer and
  // scroll viewport inside the visible part as the sheet travels between stops.
  const position = useSharedValue(height);
  // Edge-to-edge Android can leave the window at its original height under
  // adjustResize. Use the keyboard's top edge to avoid subtracting it twice.
  const [keyboardTop, setKeyboardTop] = useState(Keyboard.metrics()?.screenY);
  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', (e) =>
      setKeyboardTop(e.endCoordinates.screenY),
    );
    const resize = Keyboard.addListener('keyboardDidChangeFrame', (e) =>
      setKeyboardTop(e.endCoordinates.screenY),
    );
    const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboardTop(undefined));
    return () => {
      show.remove();
      resize.remove();
      hide.remove();
    };
  }, []);
  const bottom = Math.min(height, keyboardTop ?? height);
  const viewport = useAnimatedStyle(() => ({
    maxHeight: Math.max(0, bottom - position.value - 48),
  }));
  const automatic = mode === 'auto';
  const wheelSheet = React.isValidElement(sheet) && ['Speed', 'Jump', 'Appearance'].includes(String((sheet.type as { name?: string }).name));
  const overlap = automatic && Platform.OS === 'android' ? height - bottom : 0;
  const points = React.useMemo(() => ['58%', '92%'], []);
  React.useLayoutEffect(() => {
    closeRef.current = () => ref.current?.close();
    return () => {
      closeRef.current = null;
    };
  }, [closeRef]);
  useEffect(() => {
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      close();
      return true;
    });
    return () => back.remove();
  }, [close]);
  return (
    <BottomSheet
      accessible={false}
      accessibilityRole={null}
      accessibilityLabel={null}
      backgroundComponent={SheetBackground}
      bottomInset={overlap}
      ref={ref}
      index={automatic ? 0 : Number(tall)}
      topInset={insets.top}
      animatedPosition={position}
      enablePanDownToClose
      snapPoints={automatic ? undefined : points}
      enableDynamicSizing={automatic}
      maxDynamicContentSize={Math.max(0, height - overlap - insets.top) * 0.92}
      keyboardBehavior="interactive"
      keyboardBlurBehavior="restore"
      android_keyboardInputMode="adjustResize"
      overrideReduceMotion={reduce ? ReduceMotion.Always : ReduceMotion.System}
      handleComponent={SheetHeader}
      backdropComponent={SheetBackdrop}
      enableContentPanningGesture={automatic && !wheelSheet}
      onAnimate={(_, to) => markClosing(sheetId, to === -1)}
      onChange={(i) => {
        if (!automatic && i >= 0) expand(i === 1);
      }}
      onClose={() => finishClose(sheetId)}
      backgroundStyle={{
        backgroundColor: c.surfaceContainerLow,
        borderTopLeftRadius: 28,
        borderTopRightRadius: 28,
      }}
    >
      <InSheet.Provider value>
        {automatic ? (
          sheet
        ) : (
          <Animated.View style={[styles.fill, viewport]}>
            <BottomSheetView
              style={{ bottom: 0, paddingBottom: keyboardTop === undefined ? insets.bottom : 0 }}
            >
              {sheet}
            </BottomSheetView>
          </Animated.View>
        )}
      </InSheet.Provider>
    </BottomSheet>
  );
}

export function Provider({ children, Pair }: { children: React.ReactNode; Pair: PairScreen }) {
  const ui = useController(Pair);
  const theme = React.useMemo(() => {
    const base = ui.theme === 'dark' ? MD3DarkTheme : MD3LightTheme;
    return {
      ...base,
      colors: { ...base.colors, ...ui.c, surfaceVariant: ui.c.surfaceContainerHigh },
      animation: { ...base.animation, scale: ui.reduce ? 0 : 1 },
    };
  }, [ui.theme, ui.c, ui.reduce]);
  return (
    <Context.Provider value={ui}>
      <PaperProvider theme={theme}>
        {/* PaperProvider resets animation.scale when given a custom theme. */}
        <ThemeProvider theme={theme}>
          <BottomSheetModalProvider>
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
            ) : null}
            <Notice floating />
            {ui.reveal && (
              <View pointerEvents="none" style={[StyleSheet.absoluteFill, { zIndex: 9999, elevation: 2000 }]}>
                <CircularRevealOverlay
                  key={ui.reveal.nonce}
                  visible
                  origin={{ x: ui.reveal.x, y: ui.reveal.y }}
                  color={ui.reveal.color}
                  haloColor={ui.c.primary}
                  onFinished={ui.clearReveal}
                />
              </View>
            )}
          </BottomSheetModalProvider>
        </ThemeProvider>
      </PaperProvider>
    </Context.Provider>
  );
}
export function Screen({ children }: { children: React.ReactNode }) {
  const { c } = useUI();
  return (
    <SafeAreaView edges={['top', 'left', 'right']} style={{ flex: 1, backgroundColor: c.canvas }}>
      <KeyboardAvoidingView
        style={styles.fill}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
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
  style,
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
  style?: TextStyle;
}) {
  const { c, scale } = useUI();
  return (
    <Text
      selectable={false}
      numberOfLines={lines}
      style={[
        {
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
        },
        style,
      ]}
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
          style={[
            { position: 'absolute', left: 0, top: tabs ? 4 : 0, bottom: tabs ? 4 : 0 },
            capsule,
          ]}
        >
          <View
            style={
              tabs
                ? {
                    width: 64,
                    height: 32,
                    alignSelf: 'center',
                    marginTop: 4,
                    backgroundColor: c.secondaryContainer,
                    borderRadius: 16,
                  }
                : { flex: 1, borderRadius: 999, backgroundColor: c.secondaryContainer }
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
  checkedTrack = false,
}: {
  checkedTrack?: boolean;
  items: { key: string; label: string; icon?: Glyph }[];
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
        marginHorizontal: checkedTrack ? 0 : 14,
        marginVertical: checkedTrack ? 0 : 6,
        padding: 3,
        borderRadius: 999,
        backgroundColor: checkedTrack ? c.surfaceContainerHighest : c.surfaceContainer,
      }}
    >
      <ScrubTrack
        count={items.length}
        itemKeys={items.map((item) => item.key)}
        activeIndex={activeIndex}
        onSelect={select}
      >
        {items.map(({ key, label, icon }, i) => {
          const active = i === activeIndex;
          const color = active ? c.onSecondaryContainer : c.sub;
          return (
            <ScalePressable
              key={key}
              accessibilityRole="tab"
              accessibilityLabel={label}
              accessibilityState={{ selected: active }}
              onPress={() => (active ? onActivePress?.(key) : select(i))}
              style={[
                styles.row,
                { flex: 1, minHeight: 48, paddingHorizontal: 3, justifyContent: 'center', gap: 6 },
              ]}
            >
              {icon && <GlyphIcon name={icon} color={color} size={18} />}
              <T center shrink bold={active} color={color} size={13}>
                {label}
              </T>
              {checkedTrack && active && <Check size={16} color={color} />}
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
  edge = 88,
  excludeBottom = 0,
  back,
  enabled = true,
  slideIn = false,
}: {
  children: React.ReactNode;
  edge?: number;
  excludeBottom?: number;
  back: () => void;
  enabled?: boolean;
  slideIn?: boolean;
}) {
  const { width } = useWindowDimensions();
  const { c, reduce } = useUI();
  const x = useSharedValue(slideIn && !reduce ? width : 0);
  const containerHeight = useSharedValue(0);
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
    .hitSlop(
      excludeBottom > 0
        ? { left: 0, width: edge, bottom: -excludeBottom }
        : { left: 0, width: edge },
    )
    .onTouchesDown((event, stateManager) => {
      if (excludeBottom <= 0) return;
      const touch = event.allTouches[0];
      if (!touch || (containerHeight.value > 0 && touch.y >= containerHeight.value - excludeBottom))
        stateManager.fail();
    })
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
  const style = useAnimatedStyle(() => ({
    borderRadius: interpolate(x.value, [0, width], [0, 24]),
    overflow: 'hidden' as const,
    transform: [{ translateX: x.value }, { scale: interpolate(x.value, [0, width], [1, 0.94]) }],
  }));
  return (
    <GestureDetector gesture={gesture}>
      <Animated.View
        onLayout={(event) => {
          containerHeight.value = event.nativeEvent.layout.height;
        }}
        style={[styles.fill, { backgroundColor: c.canvas }, style]}
      >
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
  tonal,
  compact,
  iconOnly,
  hero,
  trailing: Trailing,
  onPressIn,
}: {
  label: string;
  action: () => unknown;
  active?: boolean;
  grow?: boolean;
  icon?: IconType;
  iconStyle?: React.ComponentProps<typeof Animated.View>['style'];
  disabled?: boolean;
  solid?: boolean;
  tonal?: boolean;
  compact?: boolean;
  iconOnly?: boolean;
  hero?: boolean;
  trailing?: IconType;
  onPressIn?: PressableProps['onPressIn'];
}) {
  const { c, scale } = useUI();
  const color = solid ? c.onPrimary : active ? c.onSecondaryContainer : c.onSurface;
  const background = solid
    ? c.primary
    : active
      ? c.secondaryContainer
      : tonal
        ? c.surfaceContainerHigh
        : undefined;
  const common = {
    accessibilityLabel: label,
    accessibilityState: { disabled, selected: active },
    disabled,
    onPress: action,
    onPressIn,
  };
  if (iconOnly && Icon)
    return (
      <IconButton
        {...common}
        size={24}
        iconColor={color}
        containerColor={background}
        style={{ height: 48, width: 48, margin: 0, borderRadius: 999 }}
        icon={({ color, size }) => (
          <Animated.View style={iconStyle}>
            <Icon color={color} size={size} />
          </Animated.View>
        )}
      />
    );
  // Allow long localized actions to wrap, especially in the assistant and on narrow screens.
  if (grow || Trailing || label.length > 26 || (label.length > 13 && !hero && !Icon))
    return (
      <TouchableRipple
        {...common}
        accessibilityRole="button"
        borderless
        style={{
          flex: grow ? 1 : undefined,
          maxWidth: '100%',
          borderRadius: 999,
          backgroundColor: background,
          opacity: disabled ? 0.5 : 1,
        }}
      >
        <Row
          style={{
            justifyContent: 'center',
            gap: 5,
            paddingHorizontal: grow ? 6 : 12,
            minHeight: 48,
            paddingVertical: 6,
          }}
        >
          {Icon && <Icon color={color} size={19} />}
          <T shrink center bold={!!active || solid} color={color} size={compact ? 13 : 14}>
            {label}
          </T>
          {Trailing && <Trailing color={color} size={16} />}
        </Row>
      </TouchableRipple>
    );
  return (
    <Button
      {...common}
      compact={compact}
      mode={solid ? 'contained' : tonal || active ? 'contained-tonal' : 'text'}
      icon={Icon ? ({ color }) => <Icon color={color} size={hero ? 21 : 18} /> : undefined}
      buttonColor={background}
      textColor={color}
      style={{ borderRadius: 999, minWidth: 48, maxWidth: '100%' }}
      contentStyle={{ minHeight: hero ? 52 : 48, paddingHorizontal: hero ? 8 : 0 }}
      labelStyle={{
        fontSize: (hero ? 16 : compact ? 13 : 14) * scale,
        lineHeight: Math.round((hero ? 22 : 20) * scale),
        marginHorizontal: compact ? 9 : Icon ? 24 : 16,
        marginVertical: 6,
      }}
    >
      {label}
    </Button>
  );
}
export function SettingsButton() {
  const { tr, recordPressOrigin } = useUI();
  return (
    <Btn
      iconOnly
      label={tr('设置', 'Settings')}
      icon={SettingsIcon}
      onPressIn={(event) => recordPressOrigin(event.nativeEvent.pageX, event.nativeEvent.pageY)}
      action={() => router.push('/settings')}
    />
  );
}
export function Medallion({
  icon,
  size = 38,
  radius = 999,
  ring,
  bg,
  fg,
}: {
  icon: Glyph;
  size?: number;
  radius?: number;
  ring?: string;
  bg?: string;
  fg?: string;
}) {
  const { c } = useUI();
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        borderWidth: ring ? 1.5 : 0,
        borderColor: ring,
        backgroundColor: bg ?? c.primaryContainer,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <GlyphIcon name={icon} color={fg ?? c.onPrimaryContainer} size={Math.round(size * 0.56)} />
    </View>
  );
}
export function SourceAvatar({
  item,
  checked = false,
  selecting = false,
}: {
  item: Item;
  checked?: boolean;
  selecting?: boolean;
}) {
  const { c } = useUI();
  const [icon, id] = mediumIcon(item);
  const github = item.platform === 'github' || item.url?.startsWith('https://github.com/');
  return (
    <Medallion
      size={32}
      ring={selecting && !checked ? c.outline : undefined}
      icon={checked ? 'check' : icon}
      bg={checked ? c.primary : github ? '#D4EAE3' : c.media[id]?.bg}
      fg={checked ? c.onPrimary : github ? '#2E5D52' : c.media[id]?.fg}
    />
  );
}
export function DockButton({
  icon: Icon,
  label,
  action,
  disabled,
  active,
  onLongPress,
  style,
}: {
  icon: IconType;
  label: string;
  action: () => unknown;
  disabled?: boolean;
  active?: boolean;
  onLongPress?: () => void;
  style?: ViewStyle;
}) {
  const { c } = useUI();
  const color = active ? c.onSecondaryContainer : c.ink;
  return (
    <TouchableRipple
      borderless
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, selected: active }}
      onPress={action}
      onLongPress={onLongPress}
      disabled={disabled}
      style={{
        flex: 1,
        borderRadius: 999,
        minWidth: 48,
        backgroundColor: active ? c.secondaryContainer : undefined,
        opacity: disabled ? 0.5 : 1,
        ...style,
      }}
    >
      <View
        style={{
          minHeight: 48,
          justifyContent: 'center',
          alignItems: 'center',
          paddingHorizontal: 2,
        }}
      >
        <Icon color={color} size={21} />
        <T center shrink size={12} color={color}>
          {label}
        </T>
      </View>
    </TouchableRipple>
  );
}
export function Line({
  label,
  value,
  active,
  disabled,
  action,
  icon = 'circle-small',
  subtitle,
}: {
  label: string;
  value?: string;
  active?: boolean;
  disabled?: boolean;
  action: () => unknown;
  icon?: Glyph;
  subtitle?: string;
}) {
  const { c, recordPressOrigin } = useUI();
  return (
    <TouchableRipple
      onPressIn={(event) => recordPressOrigin(event.nativeEvent.pageX, event.nativeEvent.pageY)}
      onPress={action}
      disabled={disabled}
      accessibilityState={{ disabled, selected: active }}
      accessibilityRole="button"
      borderless
      style={{ borderRadius: 18, opacity: disabled ? 0.5 : 1 }}
    >
      <Row style={{ gap: 12, minHeight: 56, paddingHorizontal: 6, paddingVertical: 10 }}>
        <Medallion icon={icon} bg={c.secondaryContainer} fg={c.onSecondaryContainer} />
        <View style={styles.fill}>
          <T bold={active || !!subtitle} color={active ? c.accent : c.ink}>
            {label}
          </T>
          {!!subtitle && (
            <T color={c.meta} size={13}>
              {subtitle}
            </T>
          )}
        </View>
        {!!value && (
          <T shrink color={c.meta} size={13}>
            {value}
          </T>
        )}
        {active ? (
          <Check color={c.accent} size={20} />
        ) : (
          active === undefined && <ChevronRight color={c.meta} size={20} />
        )}
      </Row>
    </TouchableRipple>
  );
}
export function Field({ leading, ...p }: TextInputProps & { leading?: Glyph }) {
  const { c, scale } = useUI();
  const sheet = useContext(InSheet);
  const Input = sheet ? BottomSheetTextInput : TextInput;
  const { flex, ...inputStyle } = StyleSheet.flatten(p.style) ?? {};
  return (
    <View
      style={{
        flex,
        ...(leading && { flexDirection: 'row', alignItems: 'center', paddingLeft: 16 }),
        backgroundColor: c.surfaceContainerHigh,
        borderRadius: p.multiline ? 20 : 999,
      }}
    >
      {leading && <GlyphIcon name={leading} color={c.sub} size={20} />}
      <Input
        selectionColor={c.primary}
        placeholderTextColor={c.meta}
        autoCapitalize="none"
        autoCorrect={false}
        accessibilityLabel={p.placeholder}
        {...p}
        underlineColorAndroid="transparent"
        style={[
          { color: c.ink, fontSize: 16 * scale, minHeight: 48, paddingHorizontal: 18 },
          leading && { flex: 1, paddingHorizontal: 10 },
          inputStyle,
          { borderWidth: 0, backgroundColor: 'transparent' },
        ]}
      />
    </View>
  );
}
export function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  const { mode } = useUI();
  const sheet = useContext(InSheet);
  const insets = useSafeAreaInsets();
  const Scroll = sheet && mode === 'auto' ? BottomSheetScrollView : ScrollView;
  return (
    <Scroll
      showsVerticalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{
        paddingHorizontal: 16,
        paddingTop: 4,
        paddingBottom: 16 + (mode === 'auto' ? insets.bottom : 0),
        gap: 8,
      }}
    >
      <T bold size={20}>
        {title}
      </T>
      {children}
    </Scroll>
  );
}
export function Back({ label, action }: { label: string; action?: () => void }) {
  const { tr } = useUI();
  return (
    <Row style={styles.header}>
      <Btn
        compact
        iconOnly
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
      iconOnly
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
        {
          width: 3,
          height: [12, 21, 16][index],
          borderRadius: 2,
          backgroundColor: c.onPrimaryContainer,
        },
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
    <Surface
      elevation={2}
      style={{
        backgroundColor: c.surfaceContainerHigh,
        marginHorizontal: 12,
        marginBottom: 8,
        borderRadius: 20,
        padding: 8,
      }}
    >
      <Row style={{ minHeight: 50 }}>
        <GestureDetector gesture={swipe}>
          <Pressable
            accessibilityRole="button"
            onPress={expand}
            style={[styles.row, { flex: 1, paddingLeft: 4, minHeight: 48, gap: 12 }]}
          >
            <Row
              style={{
                gap: 3,
                width: 38,
                height: 38,
                borderRadius: 14,
                justifyContent: 'center',
                backgroundColor: c.primaryContainer,
              }}
            >
              {[0, 1, 2].map((i) => (
                <WaveBar key={i} index={i} playing={playing} />
              ))}
            </Row>
            <View style={styles.fill}>
              <T bold lines={1}>
                {exampleText(episode, episode.title, tr)}
              </T>
              <T size={12} color={c.meta} lines={1}>
                {episode.sourceTitle || episode.platform || tr('播客', 'Podcast')}
              </T>
            </View>
          </Pressable>
        </GestureDetector>
        <Btn
          label={playing ? tr('暂停', 'Pause') : tr('继续', 'Resume')}
          action={() => play(episode)}
          iconOnly
          active
          icon={playing ? Pause : Play}
        />
      </Row>
      <View
        style={{
          marginHorizontal: 12,
          marginTop: 4,
          height: 3,
          borderRadius: 2,
          backgroundColor: c.outlineVariant,
          overflow: 'hidden',
        }}
      >
        <Animated.View
          style={[{ height: 3, backgroundColor: c.signal, transformOrigin: 'left' }, bar]}
        />
      </View>
    </Surface>
  ) : null;
}
