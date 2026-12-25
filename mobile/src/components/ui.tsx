import { resolveSafeMediaUrl } from '../sync/feeds';
import React, { useState, useEffect, useContext, useRef } from 'react';
import {
  View,
  Text,
  Pressable,
  Modal,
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
} from 'react-native';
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
  const [tall, expand] = useState(false);
  const [notice, notify] = useState<Toast>();
  const [busy, working] = useState('');
  const [episode, choose] = useState<Item>();
  const [playing, setPlaying] = useState(false);
  const [reduce, setReduce] = useState(false);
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
    setMode(next);
    expand(next === 'full');
    set(body);
  };
  const close = () => set(null);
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
  pad: { paddingHorizontal: 16 },
  fill: { flex: 1 },
  line: { borderBottomWidth: StyleSheet.hairlineWidth },
});
export function Provider({ children, Pair }: { children: React.ReactNode; Pair: PairScreen }) {
  const ui = useController(Pair),
    { c, notice, sheet, close, mode, tall, expand, busy, reduce, tr } = ui;
  const insets = useSafeAreaInsets();
  const sheetSize: ViewStyle = mode === 'auto' ? { maxHeight: '86%' } : { height: tall ? '92%' : '58%' };
  const banner =
    notice || busy ? (
      <View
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
        ]}
      >
        <T flex color={c.accent}>
          {busy || notice?.text}
        </T>
        {notice?.undo && (
          <Btn
            label={tr('撤销', 'Undo')}
            action={() => {
              notice.undo?.();
              ui.notify(undefined);
            }}
          />
        )}
      </View>
    ) : null;
  return (
    <Context.Provider value={ui}>
      <StatusBar style={ui.theme === 'dark' ? 'light' : 'dark'} />
      {children}
      {!sheet && banner && (
        <View
          style={{
            position: 'absolute',
            bottom: insets.bottom + (ui.episode ? 118 : 64),
            left: 12,
            right: 12,
          }}
        >
          {banner}
        </View>
      )}
      {!!sheet && (
        <Modal
          transparent
          visible
          animationType={reduce ? 'none' : 'fade'}
          onRequestClose={close}
          statusBarTranslucent
          navigationBarTranslucent
        >
          <KeyboardAvoidingView
            behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
            style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: '#0007' }}
          >
            <Pressable
              style={StyleSheet.absoluteFill}
              onPress={close}
              accessibilityLabel={tr('关闭', 'Close')}
            />
            <View
              style={{
                ...sheetSize,
                backgroundColor: c.panel,
                borderTopLeftRadius: 16,
                borderTopRightRadius: 16,
                paddingBottom: insets.bottom,
              }}
            >
              <View
                style={{
                  width: 36,
                  height: 4,
                  borderRadius: 2,
                  backgroundColor: c.line,
                  alignSelf: 'center',
                  marginTop: 8,
                  marginBottom: 2,
                }}
              />
              <Row style={{ justifyContent: 'flex-end', gap: 4, paddingRight: 6 }}>
                {mode !== 'auto' && (
                  <Btn
                    bordered
                    compact
                    label={tall ? tr('收起', 'Collapse') : tr('展开', 'Expand')}
                    action={() => expand(!tall)}
                  />
                )}
                <Btn icon={X} label={tr('关闭', 'Close')} action={close} />
              </Row>
              {banner}
              {sheet}
            </View>
          </KeyboardAvoidingView>
        </Modal>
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
export function Btn({
  label,
  action,
  active,
  grow,
  icon: Icon,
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
  disabled?: boolean;
  solid?: boolean;
  bordered?: boolean;
  compact?: boolean;
  trailing?: IconType;
}) {
  const { c } = useUI();
  const color = solid ? c.on : active ? c.accent : c.ink;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, selected: active }}
      disabled={disabled}
      hitSlop={compact ? { top: 4, bottom: 4 } : undefined}
      onPress={action}
      style={({ pressed }) => ({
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
        backgroundColor: solid ? c.signal : pressed || active ? c.soft : undefined,
        opacity: disabled ? 0.5 : pressed ? 0.76 : 1,
      })}
    >
      {Icon ? (
        <Icon color={color} size={21} />
      ) : (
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
    </Pressable>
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
    <Row style={{ minHeight: 48, borderBottomColor: c.line, borderBottomWidth: 1 }}>
      <Btn icon={ArrowLeft} label={tr('返回', 'Back')} action={action ?? (() => router.back())} />
      <T bold flex>
        {label}
      </T>
      <AudioPill />
    </Row>
  );
}
export function AudioPill() {
  const { episode, open, tr } = useUI();
  return episode ? (
    <Btn
      icon={AudioLines}
      active
      action={() => open(episode.id)}
      label={tr('返回播客', 'Back to podcast')}
    />
  ) : null;
}
export function Mini() {
  const { episode, audio, play, playing, c, open, tr } = useUI();
  const s = useAudioPlayerStatus(audio);
  return episode ? (
    <View style={{ backgroundColor: c.panel }}>
      <Row style={{ height: 50 }}>
        <Pressable
          onPress={() => open(episode.id)}
          style={{ flex: 1, paddingLeft: 16, minHeight: 48, justifyContent: 'center' }}
        >
          <T lines={1}>{exampleText(episode, episode.title, tr)}</T>
        </Pressable>
        <Btn
          label={playing ? tr('暂停', 'Pause') : tr('继续', 'Resume')}
          action={() => play(episode)}
          icon={playing ? Pause : Play}
        />
      </Row>
      <View
        style={{
          height: 2,
          width: ((100 * s.currentTime) / (s.duration || 1) + '%') as `${number}%`,
          backgroundColor: c.signal,
        }}
      />
    </View>
  ) : null;
}
