import {
  Badge as PaperBadge,
  Chip,
  ProgressBar,
  Surface,
} from 'react-native-paper';
import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { useSafeThumbnail } from '../thumbnail';
import React, { useState, useRef, useEffect } from 'react';
import { View, Pressable, ScrollView, FlatList, StyleSheet, Alert } from 'react-native';
import Animated, {
  useAnimatedStyle,
  type SharedValue,
  useSharedValue,
  withSpring,
  withSequence,
  LinearTransition,
  FadeInDown,
} from 'react-native-reanimated';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { scheduleOnRN } from 'react-native-worklets';
import {
  SPRING_POP,
  SPRING_SNAPPY,
  CARD_TRAY_WIDTH,
  CARD_READ_THRESHOLD,
  rubberBand,
  resolveCardSwipe,
  resolveSnapTimelineIndex,
} from '../motion';
import { hapticLight, hapticMedium, hapticTick } from '../haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { exampleText, itemCount, selectedLabel, shortDate, localized, viewLabel } from '../i18n';
import { hubTitle } from '../library';
import {
  Check,
  ChevronDown,
  Clock,
  Ask,
  Sparkles,
  X,
  Filter,
  Compare,
  GlyphIcon,
  type Glyph,
  MoreHorizontal,
  Star,
  RefreshCw,
  ArrowLeft,
} from './icons';
import { type Item, type Source, type Hub, clock } from '../model';
import { store, cachePdf } from '../runtime';
import { refreshSources } from '../refresh';
import {
  Btn,
  T,
  Row,
  Panel,
  Line,
  styles,
  AudioPill,
  useUI,
  SettingsButton,
  SourceAvatar,
  DockButton,
  ScalePressable,
  useDirectionalSlide,
} from './ui';
import { Search } from './Manage';
import { Assistant } from './Assistant';
import {
  CompletionButton,
  SnapTimelineList,
  StackedHighlightsDeck,
  TriageProgressCard,
} from './interactions';

const TimelineIcon = ({ color, size }: { color: string; size: number }) => (
  <GlyphIcon name="timeline-clock-outline" color={color} size={size} />
);
const AgendaIcon = ({ color, size }: { color: string; size: number }) => (
  <GlyphIcon name="view-agenda-outline" color={color} size={size} />
);
export function Badge({ children, signal = false }: { children: string; signal?: boolean }) {
  const { c } = useUI();
  return (
    <PaperBadge
      size={24}
      style={{
        maxWidth: '100%',
        alignSelf: 'center',
        paddingHorizontal: 9,
        borderRadius: 999,
        backgroundColor: signal ? c.primaryContainer : c.surfaceContainerHigh,
        color: signal ? c.onPrimaryContainer : c.onSurfaceVariant,
        fontSize: 12,
        fontWeight: '500',
      }}
    >
      {children}
    </PaperBadge>
  );
}
export function useCardTray(leftEdge = 24) {
  const [openTrayId, setOpenTrayId] = useState<string>();
  const closeTrays = React.useCallback(() => setOpenTrayId(undefined), []);
  return { leftEdge, openTrayId, setOpenTrayId, closeTrays };
}

type SwipeAction =
  'read' | 'unread' | 'star' | 'unstar' | 'queue' | 'remove' | 'openTray' | 'close';
function SwipePreview({
  action,
  match,
  label,
  icon,
}: {
  action: SharedValue<SwipeAction>;
  match: SwipeAction;
  label: string;
  icon: Glyph;
}) {
  const { c } = useUI();
  const visible = useAnimatedStyle(() => ({ opacity: action.value === match ? 1 : 0 }));
  const read = match === 'read' || match === 'unread';
  const color = read ? c.good : c.onPrimaryContainer;
  return (
    <Animated.View
      style={[
        styles.row,
        StyleSheet.absoluteFill,
        {
          borderRadius: 20,
          justifyContent: 'center',
          gap: 5,
          backgroundColor: read ? c.successContainer : c.primaryContainer,
        },
        visible,
      ]}
    >
      <GlyphIcon name={icon} color={color} size={22} />
      <T bold shrink center color={color} size={12}>
        {label}
      </T>
    </Animated.View>
  );
}

export function Card({
  tray: { leftEdge, openTrayId, setOpenTrayId, closeTrays: closeTray },
  item,
  selected,
  toggle,
  why,
}: {
  tray: ReturnType<typeof useCardTray>;
  item: Item;
  selected?: string[];
  toggle?: (id: string) => void;
  why?: string;
}) {
  const { c, tr, language, open, show, close, change, revision, reduce, desktopSwipe, recordPressOrigin } = useUI();
  const progress = React.useMemo(() => store.progress(item.id), [item, revision]);
  const read = () => {
    const latest = store.get(item.id);
    if (!latest) return;
    change(latest, 'isRead', !latest.isRead);
  };
  const star = () => {
    const latest = store.get(item.id);
    if (!latest) return;
    change(latest, 'isStarred', !latest.isStarred);
  };
  const queue = () => {
    const latest = store.get(item.id);
    if (!latest) return;
    change(latest, 'desktopQueueState', latest.desktopQueueState === 'queued' ? 'none' : 'queued');
  };
  const title = exampleText(item, item.title, tr);
  const more = () =>
    show(
      <Panel title={title}>
        {[
          [item.isRead ? tr('标为未读', 'Mark unread') : tr('标为已读', 'Mark read'), read],
          [item.isStarred ? tr('取消星标', 'Unstar') : tr('星标', 'Star'), star],
          [
            item.desktopQueueState === 'queued'
              ? tr('移出稍后再看', 'Remove from Read Later')
              : item.desktopQueueState === 'completed'
                ? tr('重新加入', 'Re-add')
                : tr('稍后再看', 'Read Later'),
            queue,
          ],
        ].map(([label, fn], n) => (
          <Line
            key={String(label)}
            icon={
              (
                [
                  item.isRead ? 'email-mark-as-unread' : 'check',
                  item.isStarred ? 'star-off' : 'star',
                  'clock-outline',
                ] as const
              )[n]
            }
            label={String(label)}
            action={() => {
              close();
              (fn as () => void)();
            }}
          />
        ))}
        {item.desktopQueueState === 'completed' && (
          <Line
            icon="clock-remove-outline"
            label={tr('移出稍后再看', 'Remove from Read Later')}
            action={() => {
              close();
              change(item, 'desktopQueueState', 'none');
            }}
          />
        )}
        {item.desktopQueueState === 'queued' && (
          <Line
            icon="check-all"
            label={tr('标记已看', 'Mark Done')}
            action={() => {
              close();
              change(item, 'desktopQueueState', 'completed');
            }}
          />
        )}
      </Panel>,
    );
  const isTrayOpen = !selected && openTrayId === item.id;
  const checked = !!selected?.includes(item.id);
  const queued = item.desktopQueueState === 'queued';
  const trayOpen = useSharedValue(isTrayOpen);
  const startedOpen = useSharedValue(false);
  const x = useSharedValue(isTrayOpen ? -CARD_TRAY_WIDTH : 0);
  const action = useSharedValue<SwipeAction>('close');
  const readState = useSharedValue(!!item.isRead);
  const starState = useSharedValue(!!item.isStarred);
  const queueState = useSharedValue(queued);
  // Only resync changed fields. A second gesture can begin before the first RN write.
  React.useLayoutEffect(() => {
    readState.value = !!item.isRead;
  }, [item.isRead]);
  React.useLayoutEffect(() => {
    starState.value = !!item.isStarred;
  }, [item.isStarred]);
  React.useLayoutEffect(() => {
    queueState.value = queued;
  }, [queued]);
  React.useLayoutEffect(() => {
    if (trayOpen.value === isTrayOpen) return;
    trayOpen.value = isTrayOpen;
    action.value = isTrayOpen ? 'openTray' : 'close';
    const target = isTrayOpen ? -CARD_TRAY_WIDTH : 0;
    x.value = reduce ? target : withSpring(target, SPRING_SNAPPY);
  }, [isTrayOpen, reduce]);
  const commit = (result: SwipeAction) => {
    if (result === 'openTray') {
      setOpenTrayId(item.id);
      void hapticTick(reduce);
      return;
    }
    closeTray();
    if (result === 'close') return;
    const live = store.get(item.id);
    if (!live) return;
    if (result === 'read' || result === 'unread') {
      change(live, 'isRead', result === 'read');
    } else if (result === 'star' || result === 'unstar') {
      change(live, 'isStarred', result === 'star');
    } else change(live, 'desktopQueueState', result === 'queue' ? 'queued' : 'none');
  };
  const resolve = (dx: number, vx: number): SwipeAction => {
    'worklet';
    const result = resolveCardSwipe(dx, vx, startedOpen.value);
    if (result === 'toggleRead') return readState.value ? 'unread' : 'read';
    if (result !== 'toggleStar') return result;
    if (desktopSwipe.value) return queueState.value ? 'remove' : 'queue';
    return starState.value ? 'unstar' : 'star';
  };
  const pop = useSharedValue(1);
  const pan = Gesture.Pan()
    .enabled(!selected)
    .maxPointers(1)
    .hitSlop({ left: -leftEdge, right: -24 })
    .activeOffsetX([-16, 16])
    .failOffsetY([-14, 14])
    .onStart(() => {
      startedOpen.value = trayOpen.value;
      action.value = startedOpen.value ? 'openTray' : 'close';
    })
    .onUpdate((e) => {
      const dx = e.translationX;
      const drag = dx - (startedOpen.value ? CARD_TRAY_WIDTH : 0);
      x.value =
        drag > CARD_READ_THRESHOLD
          ? CARD_READ_THRESHOLD + rubberBand(drag - CARD_READ_THRESHOLD, 96)
          : drag < -CARD_TRAY_WIDTH
            ? -CARD_TRAY_WIDTH + rubberBand(drag + CARD_TRAY_WIDTH, 90)
            : drag;
      const next = resolve(dx, e.velocityX);
      if (!reduce && next !== action.value && next !== 'close' && next !== 'openTray') {
        pop.value = withSequence(withSpring(1.08, SPRING_POP), withSpring(1, SPRING_POP));
        if (next === 'read' || next === 'unread') scheduleOnRN(hapticLight, reduce);
        else scheduleOnRN(hapticMedium, reduce);
      }
      action.value = next;
    })
    .onEnd((e, success) => {
      const next = success ? resolve(e.translationX, e.velocityX) : 'close';
      action.value = next;
      trayOpen.value = next === 'openTray';
      if (next === 'read' || next === 'unread') readState.value = next === 'read';
      if (next === 'star' || next === 'unstar') starState.value = next === 'star';
      if (next === 'queue' || next === 'remove') queueState.value = next === 'queue';
      const target = trayOpen.value ? -CARD_TRAY_WIDTH : 0;
      x.value = reduce ? target : withSpring(target, SPRING_SNAPPY);
      scheduleOnRN(commit, next);
    });
  const slide = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }] }));
  const trayStyle = useAnimatedStyle(() => ({
    opacity: x.value < 0 && (action.value === 'close' || action.value === 'openTray') ? 1 : 0,
  }));
  const preview = useAnimatedStyle(() => ({
    opacity: Math.min(1, Math.abs(x.value) / 28),
    transform: [{ scale: pop.value }],
  }));
  const starLabel = item.isStarred ? tr('取消', 'Unstar') : tr('星标', 'Star');
  const tiles = [
    {
      icon: Star,
      label: starLabel,
      color: c.onPrimaryContainer,
      backgroundColor: c.soft,
      action: star,
    },
    {
      icon: Clock,
      label: queued ? tr('移出', 'Remove') : tr('稍后', 'Later'),
      color: c.signal,
      backgroundColor: c.panel,
      action: queue,
    },
    {
      icon: MoreHorizontal,
      label: tr('更多', 'More'),
      color: c.ink,
      backgroundColor: c.surfaceContainer,
      action: more,
    },
  ];
  const status = item.localOnly
    ? tr('仅本机', 'Local only')
    : queued
      ? tr('稍后再看', 'Read Later')
      : item.desktopQueueState === 'completed'
        ? tr('已看', 'Done')
        : '';
  const thumbnail = useSafeThumbnail(item.thumbnailUrl);
  const duration = progress?.durationSec || item.durationSec || 0;
  const position = progress?.positionSec || 0;
  const selectItem = () => {
    closeTray();
    if (toggle) toggle(item.id);
    else more();
  };
  const mediaLabel =
    item.medium === 'video'
      ? tr('视频', 'VIDEO')
      : item.medium === 'audio'
        ? tr('音频', 'AUDIO')
        : undefined;
  const cover = store.pref<{ title: string; text: string } | null>(
    'cover:' + language + ':' + item.id + item.revision,
    null,
  );
  return (
    <GestureDetector gesture={pan}>
      <View style={{ marginVertical: 5, justifyContent: 'center' }}>
        <Animated.View
          pointerEvents={isTrayOpen ? 'auto' : 'none'}
          accessibilityElementsHidden={!isTrayOpen}
          importantForAccessibility={isTrayOpen ? 'auto' : 'no-hide-descendants'}
          style={[
            styles.row,
            { position: 'absolute', right: 14, width: CARD_TRAY_WIDTH, paddingLeft: 6, gap: 6 },
            trayStyle,
          ]}
        >
          {tiles.map(({ icon: Icon, label, color, backgroundColor, action }) => (
            <ScalePressable
              key={label}
              accessibilityLabel={label}
              onPress={() => {
                closeTray();
                action();
              }}
              style={{
                flex: 1,
                minHeight: 64,
                paddingVertical: 8,
                borderRadius: 20,
                alignItems: 'center',
                justifyContent: 'center',
                gap: 3,
                backgroundColor,
              }}
            >
              <Icon color={color} size={22} />
              <T center size={12} color={color}>
                {label}
              </T>
            </ScalePressable>
          ))}
        </Animated.View>
        <Animated.View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[
            { position: 'absolute', left: 14, width: CARD_READ_THRESHOLD, height: 64 },
            preview,
          ]}
        >
          <SwipePreview action={action} match="read" icon="check" label={tr('已读', 'Read')} />
          <SwipePreview
            action={action}
            match="unread"
            icon="email-mark-as-unread"
            label={tr('未读', 'Unread')}
          />
        </Animated.View>
        <Animated.View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[{ position: 'absolute', right: 14, width: 104, height: 64 }, preview]}
        >
          <SwipePreview action={action} match="star" icon="star" label={tr('星标', 'Star')} />
          <SwipePreview
            action={action}
            match="unstar"
            icon="star-off"
            label={tr('取消', 'Unstar')}
          />
          <SwipePreview action={action} match="queue" icon="clock-outline" label={tr('稍后', 'Later')} />
          <SwipePreview
            action={action}
            match="remove"
            icon="clock-remove-outline"
            label={tr('移出', 'Remove')}
          />
        </Animated.View>
        <Animated.View style={[{ paddingHorizontal: 14 }, slide]}>
          <Surface
            elevation={0}
            style={{
              backgroundColor: checked ? c.secondaryContainer : c.surfaceContainerLow,
              borderRadius: 20,
              overflow: 'hidden',
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: checked }}
              style={({ pressed }) => ({
                padding: 15,
                gap: 8,
                backgroundColor: pressed ? c.surfaceContainerHigh : undefined,
              })}
              onPressIn={(event) => recordPressOrigin(event.nativeEvent.pageX, event.nativeEvent.pageY)}
              onLongPress={selectItem}
              onPress={() => {
                if (isTrayOpen) return closeTray();
                closeTray();
                if (selected) toggle?.(item.id);
                else open(item.id);
              }}
            >
              <Row
                style={{ gap: 5, minHeight: 28, paddingLeft: 38, paddingRight: selected ? 0 : 32 }}
              >
                <Row style={{ flex: 1, gap: 5 }}>
                  <T shrink lines={1} size={13} bold color={c.sub}>
                    {item.sourceTitle || item.platform || tr('收录', 'Captured')}
                  </T>
                  {!item.isRead && (
                    <View
                      style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: c.signal }}
                    />
                  )}
                </Row>
                <T size={12} color={c.meta}>
                  {shortDate(item.publishedAt, language)}
                </T>
                {item.medium !== 'article' && <Badge>{mediaLabel ?? 'PDF'}</Badge>}
                {item.isStarred && <Star size={17} color={c.primary} />}
              </Row>
              <Row style={{ gap: 12, alignItems: 'flex-start' }}>
                <View style={{ flex: 1, gap: 4 }}>
                  <T bold={!item.isRead} size={16.5} color={item.isRead ? c.sub : c.ink}>
                    {cover?.title || title}
                  </T>
                  {!!item.summaryText && (
                    <T size={14} lines={2} color={c.sub}>
                      {cover?.text || exampleText(item, item.summaryText, tr)}
                    </T>
                  )}
                </View>
                {!!thumbnail && (
                  <Image
                    source={{ uri: thumbnail }}
                    contentFit="cover"
                    recyclingKey={item.id}
                    style={{
                      width: 76,
                      height: 58,
                      borderRadius: 14,
                      backgroundColor: c.surfaceContainer,
                    }}
                  />
                )}
              </Row>
              {!!mediaLabel && !!(duration || progress) && (
                <Row style={{ gap: 8 }}>
                  <GlyphIcon
                    name={item.medium === 'video' ? 'play' : 'headphones'}
                    size={16}
                    color={c.primary}
                  />
                  <View style={styles.fill}>
                    <ProgressBar
                      progress={duration ? Math.min(1, Math.max(0, position / duration)) : 0}
                      color={c.primary}
                      style={{ height: 4, borderRadius: 2, backgroundColor: c.outlineVariant }}
                    />
                  </View>
                  <T size={12} color={c.meta}>
                    {clock(position)} / {clock(duration)}
                  </T>
                </Row>
              )}
              {!!(why || status || item.sample) && (
                <Row style={{ gap: 6, flexWrap: 'wrap' }}>
                  {item.sample && <Badge>{tr('示例', 'Sample')}</Badge>}
                  {!!status && <Badge signal>{status}</Badge>}
                  {!item.localOnly && queued && item.delivered && (
                    <T size={12} color={c.meta}>
                      {tr('已同步', 'Synced')}
                    </T>
                  )}
                  {!!why && (
                    <T size={12} color={c.meta}>
                      {why}
                    </T>
                  )}
                </Row>
              )}
            </Pressable>
            <ScalePressable
              accessibilityLabel={
                toggle ? tr('选择条目', 'Select item') : tr('条目操作', 'Item actions')
              }
              accessibilityState={{ selected: checked }}
              onPress={selectItem}
              style={{
                position: 'absolute',
                left: 5,
                top: 5,
                width: 48,
                height: 48,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <SourceAvatar item={item} checked={checked} selecting={!!selected} />
            </ScalePressable>
            {!selected && (
              <View style={{ position: 'absolute', top: 5, right: 4 }}>
                <Btn
                  iconOnly
                  icon={MoreHorizontal}
                  label={tr('条目操作', 'Item actions')}
                  action={() => {
                    closeTray();
                    more();
                  }}
                />
              </View>
            )}
          </Surface>
        </Animated.View>
      </View>
    </GestureDetector>
  );
}
export function Highlights({
  items,
  scope,
  refresh,
}: {
  items: Item[];
  scope: string;
  refresh: () => void;
}) {
  const { show, open, tr } = useUI();
  const list = items.slice(0, 4);
  if (!list.length) return null;
  return (
    <StackedHighlightsDeck
      list={list}
      onOpen={(item) => open(item.id)}
      onRefresh={refresh}
      onAsk={() =>
        show(
          <Assistant
            initial={{
              ids: list.map((i) => i.id),
              label: selectedLabel(list.length, tr),
              kind: scope === '论文' ? 'venue' : undefined,
            }}
          />,
          'half',
        )
      }
    />
  );
}
const viewChips: [string, Glyph][] = [
  ['今天', 'calendar-today'],
  ['全部', 'view-agenda-outline'],
  ['图文', 'file-document-outline'],
  ['视频', 'play-circle-outline'],
  ['音频', 'headphones'],
  ['论文', 'school-outline'],
];
const venues = ['全部', 'OSDI', 'NSDI', 'arXiv', 'arXiv Systems', 'arXiv AI'];
const mediaByView: Record<string, string> = { 视频: 'video', 图文: 'article', 音频: 'audio' };

function ChipRail({
  items,
  active,
  select,
}: {
  items: [string, Glyph][];
  active: string;
  select: (value: string) => void;
}) {
  const { c, tr, scale } = useUI();
  return (
    <ScrollView
      showsVerticalScrollIndicator={false}
      horizontal
      showsHorizontalScrollIndicator={false}
      style={{ flexGrow: 0 }}
      contentContainerStyle={{ paddingHorizontal: 12, gap: 6, alignItems: 'center', minHeight: 48 }}
    >
      {items.map(([key, icon]) => {
        const checked = key === active;
        const color = checked ? c.onSecondaryContainer : c.onSurfaceVariant;
        const label =
          key === '全部论文'
            ? tr('全部论文', 'All papers')
            : key === '已星标'
              ? tr('已星标', 'Starred')
              : viewLabel(key, tr);
        return (
          <Chip
            key={key}
            hitSlop={{ top: 6, bottom: 6 }}
            mode="flat"
            selected={checked}
            showSelectedCheck={false}
            accessibilityLabel={label}
            onPress={() => select(key)}
            icon={({ size }) => <GlyphIcon name={icon} color={color} size={size} />}
            style={{
              borderRadius: 999,
              minHeight: 36,
              justifyContent: 'center',
              backgroundColor: checked ? c.secondaryContainer : c.surfaceContainer,
            }}
            textStyle={{
              marginRight: 10,
              marginLeft: 5,
              fontSize: 14 * scale,
              lineHeight: 20 * scale,
              color,
            }}
          >
            {label}
          </Chip>
        );
      })}
    </ScrollView>
  );
}
export type Selection = { selected?: string[]; select: (ids?: string[]) => void };
export function useItemSelection(selected: Selection['selected'], select: Selection['select']) {
  const { toast, tr } = useUI();
  const toggle = (id: string) => {
    if (!selected?.includes(id) && selected?.length === 50)
      return toast(tr('最多可选择 50 项', 'Select up to 50 items'));
    const next = selected?.includes(id)
      ? selected.filter((x) => x !== id)
      : [...(selected ?? []), id];
    select(next.length ? next : undefined);
  };
  return toggle;
}
export function SelectionHeader({ selected, select }: Selection) {
  const { tr } = useUI();
  if (!selected) return null;
  return (
    <Row style={{ paddingHorizontal: 12, minHeight: 56, gap: 8 }}>
      <Btn iconOnly icon={X} label={tr('取消', 'Cancel')} action={() => select()} />
      <T flex bold>
        {selectedLabel(selected.length, tr)}
      </T>
      <AudioPill />
      <ResearchMore ids={selected} done={() => select()} />
    </Row>
  );
}
export function Stream({
  items,
  sources,
  selected,
  select,
  hub,
  header,
  onBack,
}: {
  items: Item[];
  sources: Source[];
  selected?: string[];
  select: (ids?: string[]) => void;
  hub?: Hub;
  header?: React.ReactNode;
  onBack?: () => void;
}) {
  const insets = useSafeAreaInsets();
  const { c, show, open, run, pref, tr, language, reduce, notice, busy, episode, change, bump, recordPressOrigin } = useUI();
  const [listY, setListY] = useState<number>();
  const [scrollingDown, setScrollingDown] = useState(false);
  const previousY = useRef(0);
  const [view, set] = useState(store.pref<string>('landing', '今天'));
  const [venue, choose] = useState('全部');
  const [filter, only] = useState('全部');
  const [dismiss, hide] = useState(false);
  const [refreshing, wait] = useState(false);
  const [filters, setFilters] = useState(false);
  const [timelineMode, setTimelineMode] = useState(false);
  const [timelineIndex, setTimelineIndex] = useState(0);
  const [categorySlide, setCategorySlide] = useState(0);
  const [known, accept] = useState(() => new Set(items.map((i) => i.id)));
  const ref = useRef<FlatList<Item>>(null);
  const scope = hub?.id ?? view;
  const main = !hub && ['今天', '全部'].includes(view);
  const failed = sources.filter(
    (s) =>
      s.error &&
      (hub
        ? hub.sourceIds.includes(s.id)
        : main
          ? !s.muteFromAll
          : items.some(
              (i) =>
                i.sourceId === s.id &&
                (view === '论文'
                  ? ['paper', 'document'].includes(i.medium)
                  : i.medium === mediaByView[view]),
            )),
  );
  const muted = new Set(sources.filter((s) => s.muteFromAll).map((s) => s.id));
  const rows = items.filter((i) => {
    if (hub) return hub.sourceIds.includes(i.sourceId || '');
    if (main && ((i.sourceId && muted.has(i.sourceId)) || i.platform === 'discovery')) return false;
    if (view === '今天')
      return new Date(i.publishedAt).toDateString() === new Date().toDateString();
    if (view === '论文')
      return (
        ['paper', 'document'].includes(i.medium) &&
        (venue === '全部' || i.venue?.includes(venue) || i.sourceTitle?.includes(venue))
      );
    return view === '全部' || i.medium === mediaByView[view];
  });
  const filtered = rows.filter(
    (i) => filter === '全部' || (filter === '未读' ? !i.isRead : i.isStarred),
  );
  const fresh = filtered.filter((i) => !known.has(i.id));
  const visible = filtered.filter((i) => known.has(i.id));
  const progressTotal = rows.length;
  const progressCompleted = rows.filter((i) => i.isRead || i.desktopQueueState === 'completed').length;
  const unreadInView = rows.filter((i) => !i.isRead && i.desktopQueueState !== 'completed').length;
  const markAllComplete = async () => {
    for (const item of rows) {
      const latest = store.get(item.id);
      if (!latest) continue;
      if (view === 'desktop' || latest.desktopQueueState === 'queued')
        change(latest, 'desktopQueueState', 'completed');
      else if (!latest.isRead) change(latest, 'isRead', true);
    }
    bump();
  };
  const refresh = async () => {
    wait(true);
    hide(false);
    await run(
      () => refreshSources(hub ? sources.filter((s) => hub.sourceIds.includes(s.id)) : sources),
      tr('更新公开源…', 'Updating public feeds…'),
    );
    wait(false);
  };
  const toggle = useItemSelection(selected, select);
  const day = (i: Item) => new Date(i.publishedAt).toDateString();
  const grouped = new Set(visible.map(day)).size > 1;
  const switchView = (v: string) => {
    set(v);
    setScrollingDown(false);
    previousY.current = 0;
    setFilters(false);
    choose('全部');
    only('全部');
    accept(new Set(items.map((i) => i.id)));
    ref.current?.scrollToOffset({ offset: 0, animated: false });
  };

  const stepCategory = (delta: -1 | 1) => {
    if (hub || selected) return;
    const index = Math.max(0, viewChips.findIndex(([key]) => key === view));
    const next = Math.max(0, Math.min(viewChips.length - 1, index + delta));
    if (next === index) return;
    setCategorySlide((current) => current + delta);
    void hapticTick(reduce);
    switchView(viewChips[next][0]);
  };

  const tray = useCardTray(hub ? 32 : 24);
  React.useEffect(tray.closeTrays, [selected, view, venue, filter]);
  const papers = view === '论文';
  const slide = useDirectionalSlide(categorySlide);
  const capture = () => show(<Search />, true);
  const prompt = tr('搜索内容或粘贴链接…', 'Search or paste link…');
  const createCategoryGesture = () =>
    Gesture.Pan()
      .enabled(!hub && !selected)
      .activeOffsetX([-26, 26])
      .failOffsetY([-18, 18])
      .onEnd((event, success) => {
        if (!success || Math.abs(event.translationX) < 26) return;
        scheduleOnRN(stepCategory, event.translationX < 0 ? 1 : -1);
      });
  return (
    <>
      {selected ? (
        <SelectionHeader selected={selected} select={select} />
      ) : (
        <GestureDetector gesture={createCategoryGesture()}>
          <View style={{ paddingHorizontal: 18, paddingTop: 14, paddingBottom: 4 }}>
            <T serif bold size={28} color={c.ink}>
              {hub ? hubTitle(hub, tr) : viewLabel(view, tr)}
            </T>
            <T size={13} color={c.sub}>
              {tr(unreadInView + ' 篇未读', unreadInView + ' unread')}
              {filter !== '全部' ? ' · ' + viewLabel(filter, tr) : ''}
              {' · ' + tr('左右滑切分类 · 下拉同步', 'Swipe categories · Pull to sync')}
            </T>
          </View>
        </GestureDetector>
      )}
      {!!fresh.length && listY !== undefined && (
        <Animated.View
          entering={
            reduce ? undefined : FadeInDown.springify().stiffness(380).damping(30).mass(0.85)
          }
          style={{
            position: 'absolute',
            alignSelf: 'center',
            top: listY + 8,
            zIndex: 13,
          }}
        >
          <ScalePressable
            style={{
              borderRadius: 999,
              paddingHorizontal: 16,
              minHeight: 48,
              justifyContent: 'center',
              backgroundColor: c.primaryContainer,
              elevation: 3,
            }}
            onPress={() => {
              tray.closeTrays();
              accept(new Set(items.map((i) => i.id)));
              ref.current?.scrollToOffset({ offset: 0, animated: !reduce });
            }}
          >
            <T color={c.accent} bold size={14}>
              {tr(
                '有 ' + fresh.length + ' 条新内容',
                fresh.length === 1 ? '1 new item' : fresh.length + ' new items',
              )}
            </T>
          </ScalePressable>
        </Animated.View>
      )}
      <Animated.View
        onLayout={(e) => setListY(e.nativeEvent.layout.y)}
        style={[styles.fill, slide]}
      >
        {timelineMode && (
          <SnapTimelineList
            data={visible}
            stride={84}
            segmentHeight={84}
            getKey={(item) => item.id}
            onSnap={setTimelineIndex}
            renderItem={({ item, index }) => {
              const date = new Date(item.publishedAt);
              const stamp = date.toDateString() === new Date().toDateString()
                ? date.toLocaleTimeString(language === 'zh-CN' ? 'zh-CN' : 'en-US', {
                    hour: '2-digit',
                    minute: '2-digit',
                    hour12: false,
                  })
                : `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
              return (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${stamp} ${item.title}`}
                  onPressIn={(event) => recordPressOrigin(event.nativeEvent.pageX, event.nativeEvent.pageY)}
                  onPress={() => open(item.id)}
                  style={({ pressed }) => ({
                    height: 74,
                    marginHorizontal: 10,
                    marginVertical: 5,
                    paddingHorizontal: 14,
                    borderRadius: 18,
                    justifyContent: 'center',
                    backgroundColor: index === timelineIndex ? c.secondaryContainer : c.surfaceContainer,
                    opacity: pressed ? 0.78 : 1,
                  })}
                >
                  <T mono size={11} color={c.primary}>{stamp}</T>
                  <T lines={1} color={c.onSurface} bold>{item.title}</T>
                  <T lines={1} size={11} color={c.onSurfaceVariant}>{item.sourceTitle || item.platform || ''}</T>
                </Pressable>
              );
            }}
          />
        )}
        {!timelineMode && <FlatList
          showsVerticalScrollIndicator={false}
          onScrollBeginDrag={tray.closeTrays}
          ref={ref}
          scrollEventThrottle={32}
          onScroll={(e) => {
            const y = Math.max(0, e.nativeEvent.contentOffset.y);
            if (y <= 8 || Math.abs(y - previousY.current) >= 10) {
              setScrollingDown(y > 8 && y > previousY.current);
              previousY.current = y;
            }
          }}
          contentContainerStyle={{
            paddingBottom: 168 + insets.bottom,
            paddingLeft: timelineMode ? 14 : 0,
          }}
          data={visible}
          snapToInterval={timelineMode ? 74 : undefined}
          snapToAlignment={timelineMode ? 'start' : undefined}
          decelerationRate={timelineMode ? 'fast' : 'normal'}
          onMomentumScrollEnd={(event) => {
            if (!timelineMode) return;
            const next = resolveSnapTimelineIndex(event.nativeEvent.contentOffset.y, 74, visible.length);
            setTimelineIndex(next);
            void hapticTick(reduce);
          }}
          keyExtractor={(i) => i.id}
          renderItem={({ item, index }) => (
            <>
              {grouped && (index === 0 || day(visible[index - 1]) !== day(item)) && (
                <Row style={{ paddingHorizontal: 16, backgroundColor: c.inset }}>
                  <T mono size={12} flex>
                    {shortDate(item.publishedAt, language)}
                  </T>
                  <Btn
                    label={tr('整组已读', 'Mark day read')}
                    action={() =>
                      Alert.alert(
                        tr('整组已读', 'Mark day read'),
                        tr(
                          '包含本机此日期的后续分页。',
                          'Includes all locally stored items for this day.',
                        ),
                        [
                          { text: tr('取消', 'Cancel') },
                          {
                            text: tr('确认', 'Confirm'),
                            onPress: () => {
                              for (const i of rows)
                                if (!i.isRead && day(i) === day(item))
                                  store.change(i.id, 'isRead', true);
                              pref('lastRead', Date.now());
                            },
                          },
                        ],
                      )
                    }
                  />
                </Row>
              )}
              <Card tray={tray} item={item} selected={selected} toggle={toggle} />
            </>
          )}
          refreshing={refreshing}
          onRefresh={refresh}
          ListHeaderComponent={
            <>
              {header}

              {!selected && progressTotal > 0 && (
                <TriageProgressCard
                  completedCount={progressCompleted}
                  totalCount={progressTotal}
                  label={hub ? hubTitle(hub, tr) : viewLabel(view, tr)}
                  actionLabel={tr('全部已读', 'Mark all read')}
                  onComplete={markAllComplete}
                />
              )}

              {!dismiss && failed.length > 0 && (
                <Row>
                  <Btn
                    grow
                    label={tr(
                      failed.length + ' 个源同步受限 · 重试',
                      failed.length + ' feeds unavailable · Retry',
                    )}
                    action={refresh}
                  />
                  <Btn label={tr('关闭', 'Close')} action={() => hide(true)} />
                </Row>
              )}
              {!selected && (hub || view === '今天' || view === '全部') && (
                <Highlights items={visible} scope={scope} refresh={refresh} />
              )}
            </>
          }
          ListEmptyComponent={
            <GestureDetector gesture={createCategoryGesture()}>
              <View>
                <Panel
                  title={
                    rows.length
                      ? tr('筛选范围已清空', 'No matches')
                      : items.length
                        ? tr('当前视图没有内容', 'Nothing in this view')
                        : tr('本机尚未完成首次同步', 'First sync pending')
                  }
                >
                  <T>{localized(store.pref('publicState', '尚未刷新'), tr)}</T>
                  <Btn label={tr('查看全部', 'View all')} action={() => switchView('全部')} />
                  <Btn label={tr('立即同步公开源', 'Sync public feeds now')} action={refresh} />
                </Panel>
              </View>
            </GestureDetector>
          }
        />}
      </Animated.View>
      {!selected && (
        <BottomThumbDeck
          hub={hub}
          onBack={onBack}
          papers={papers}
          venues={venues}
          venue={venue}
          chooseVenue={(value) => {
            choose(value);
            ref.current?.scrollToOffset({ offset: 0, animated: false });
          }}
          view={view}
          filter={filter}
          timelineMode={timelineMode}
          onTimeline={() => setTimelineMode((value) => !value)}
          onFilter={() => {
            const next = filter === '全部' ? '未读' : filter === '未读' ? '已星标' : '全部';
            only(next);
            ref.current?.scrollToOffset({ offset: 0, animated: false });
            void hapticTick(reduce);
          }}
          onCapture={capture}
          onView={switchView}
          viewChips={viewChips}
          onStep={stepCategory}
        />
      )}
    </>
  );
}

function BottomThumbDeck({
  hub,
  onBack,
  papers,
  venues,
  venue,
  chooseVenue,
  view,
  filter,
  timelineMode,
  onTimeline,
  onFilter,
  onCapture,
  onView,
  viewChips,
  onStep,
}: {
  hub?: Hub;
  onBack?: () => void;
  papers: boolean;
  venues: string[];
  venue: string;
  chooseVenue: (value: string) => void;
  view: string;
  filter: string;
  timelineMode: boolean;
  onTimeline: () => void;
  onFilter: () => void;
  onCapture: () => void;
  onView: (value: string) => void;
  viewChips: [string, Glyph][];
  onStep: (delta: -1 | 1) => void;
}) {
  const { c, tr, scale, reduce } = useUI();
  const railRef = useRef<any>(null);
  useEffect(() => {
    const index = viewChips.findIndex(([key]) => key === view);
    if (index >= 0) railRef.current?.scrollTo({ x: Math.max(0, index * 86 - 32), animated: !reduce });
  }, [view, reduce, viewChips]);
  const swipe = Gesture.Pan()
    .enabled(!hub)
    .activeOffsetX([-26, 26])
    .failOffsetY([-18, 18])
    .onEnd((event, success) => {
      if (!success || Math.abs(event.translationX) < 26) return;
      scheduleOnRN(onStep, event.translationX < 0 ? 1 : -1);
    });
  const filterIcon: Glyph = filter === '未读' ? 'email-mark-as-unread' : filter === '已星标' ? 'star' : 'view-list-outline';
  const filterLabel = filter === '全部' ? tr('筛选', 'Filter') : filter === '未读' ? tr('未读', 'Unread') : tr('已星标', 'Starred');
  return (
    <View pointerEvents="box-none" style={{ position: 'absolute', left: 0, right: 0, bottom: 0 }}>
      <LinearGradient
        pointerEvents="none"
        colors={[c.canvas + '00', c.canvas + 'D8', c.canvas]}
        locations={[0, 0.58, 1]}
        style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 196 }}
      />
      <View
        style={{
          marginHorizontal: 10,
          marginBottom: 8,
          borderRadius: 24,
          backgroundColor: c.surfaceContainerHigh,
          paddingVertical: 6,
          paddingHorizontal: 8,
          gap: 6,
        }}
      >
        {hub && onBack ? (
          <Btn compact tonal icon={ArrowLeft} label={tr('返回', 'Back')} action={onBack} />
        ) : null}
        {papers && !hub && (
          <View style={{ borderRadius: 999, overflow: 'hidden' }}>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 4, gap: 6 }}>
              {venues.map((value) => {
                const active = venue === value;
                return (
                  <Chip
                    key={value}
                    selected={active}
                    showSelectedCheck={false}
                    onPress={() => chooseVenue(value)}
                    style={{ minHeight: 34, borderRadius: 999, backgroundColor: active ? c.secondaryContainer : c.surfaceContainer }}
                    textStyle={{ color: active ? c.onSecondaryContainer : c.onSurfaceVariant, fontSize: 12 * scale, marginHorizontal: 8 }}
                  >
                    {value === '全部' ? tr('全部论文', 'All papers') : value}
                  </Chip>
                );
              })}
            </ScrollView>
          </View>
        )}
        {!hub && (
          <View style={{ borderRadius: 999, overflow: 'hidden' }}>
            <ScrollView
              ref={railRef}
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ paddingHorizontal: 4, gap: 6, minHeight: 40, alignItems: 'center' }}
            >
              {viewChips.map(([key, icon]) => {
                const active = key === view;
                const color = active ? c.onSecondaryContainer : c.onSurfaceVariant;
                return (
                  <ScalePressable
                    key={key}
                    hitSlop={6}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: active }}
                    accessibilityLabel={viewLabel(key, tr)}
                    onPress={() => onView(key)}
                    style={{
                      minHeight: 40,
                      paddingHorizontal: 12,
                      borderRadius: 999,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 5,
                      backgroundColor: active ? c.secondaryContainer : c.surfaceContainer,
                    }}
                  >
                    <GlyphIcon name={icon} color={color} size={17} />
                    <T size={13 * scale} color={color} bold={active}>
                      {viewLabel(key, tr)}
                    </T>
                  </ScalePressable>
                );
              })}
            </ScrollView>
          </View>
        )}
        {!hub && (
          <GestureDetector gesture={swipe}>
            <Row style={{ gap: 6, minHeight: 44 }}>
              <ScalePressable
                accessibilityRole="search"
                accessibilityLabel={promptForThumb(tr)}
                onPress={onCapture}
                style={{ flex: 1, minHeight: 44, paddingHorizontal: 12, borderRadius: 999, backgroundColor: c.surfaceContainerHighest, flexDirection: 'row', alignItems: 'center', gap: 6 }}
              >
                <GlyphIcon name="magnify" color={c.onSurfaceVariant} size={18} />
                <T shrink size={13} color={c.onSurfaceVariant}>{promptForThumb(tr)}</T>
              </ScalePressable>
              <Btn
                compact
                tonal
                active={filter !== '全部'}
                icon={() => <GlyphIcon name={filterIcon} color={filter !== '全部' ? c.onSecondaryContainer : c.onSurface} size={18} />}
                label={filterLabel}
                action={onFilter}
              />
              <Btn
                iconOnly
                active={timelineMode}
                icon={timelineMode ? AgendaIcon : TimelineIcon}
                label={tr('切换时间轴视图', 'Toggle timeline view')}
                action={onTimeline}
              />
              <SettingsButton />
            </Row>
          </GestureDetector>
        )}
      </View>
    </View>
  );
}
function promptForThumb(tr: ReturnType<typeof useUI>['tr']) {
  return tr('搜索或收录…', 'Search or save…');
}
export function Research({ ids, done }: { ids: string[]; done: () => void }) {
  const { c, show, bump, tr } = useUI();
  const insets = useSafeAreaInsets();
  const selected = ids.filter((id) => store.get(id));
  if (!selected.length) return null;
  const ask = (compare = false) => {
    const live = selected.filter((id) => store.get(id));
    if (!live.length) return done();
    if (compare && live.length < 2) return;
    const label = compare
      ? tr('对比所选 ' + live.length + ' 项', 'Compare ' + itemCount(live.length, tr))
      : selectedLabel(live.length, tr);
    show(<Assistant initial={{ ids: live, label }} />, 'half');
  };
  const batch = (desktop: boolean) => {
    for (const id of selected)
      if (store.get(id))
        store.change(id, desktop ? 'desktopQueueState' : 'isRead', desktop ? 'queued' : true);
    bump();
    done();
  };
  return (
    <View style={{ position: 'absolute', left: 0, right: 0, bottom: 0 }} pointerEvents="box-none">
      <LinearGradient
        pointerEvents="none"
        colors={[c.canvas + '00', c.canvas + 'EB', c.canvas]}
        locations={[0, 0.35, 0.7]}
        style={[StyleSheet.absoluteFill, { top: -32 }]}
      />
      <Surface
        elevation={3}
        style={[
          styles.row,
          {
            marginHorizontal: 12,
            marginBottom: insets.bottom + 10,
            padding: 4,
            borderRadius: 999,
            backgroundColor: c.surfaceContainerHigh,
          },
        ]}
      >
        <DockButton icon={Sparkles} label={tr('追问', 'Ask')} action={() => ask()} />
        <DockButton
          icon={Compare}
          label={tr('对比', 'Compare')}
          disabled={selected.length < 2}
          action={() => ask(true)}
        />
        <DockButton icon={Check} label={tr('已读', 'Read')} action={() => batch(false)} />
        <DockButton icon={Clock} label={tr('稍后', 'Later')} action={() => batch(true)} />
      </Surface>
    </View>
  );
}

type ResearchProps = { ids: string[]; done: () => void };
function ResearchMore({ ids, done }: ResearchProps) {
  const { tr, show } = useUI();
  const live = ids.filter((id) => store.get(id));
  if (!live.length) return null;
  return (
    <Btn
      iconOnly
      icon={MoreHorizontal}
      label={tr('更多', 'More')}
      action={() => show(<ResearchMenu ids={live} done={done} />)}
    />
  );
}

// Mount inside the sheet so callbacks capture its generation and re-read sync changes.
function ResearchMenu({ ids, done }: ResearchProps) {
  const { tr, show, close, run, bump, toast, sheetId, isCurrentSheet, busy } = useUI();
  const [retry, setRetry] = useState<string[]>();
  const live = ids.map((id) => store.get(id)).filter((item): item is Item => !!item);
  const releases = live.filter((i) => i.platform === 'github').map((i) => i.id);
  const pdfs = live.filter((i) => i.pdfUrl && (!retry || retry.includes(i.id)));
  React.useEffect(() => {
    if (!live.length) close(sheetId);
  }, [live.length, sheetId, close]);
  if (!live.length) return null;
  function batch() {
    void run(async () => {
      const failed: string[] = [];
      for (const { id } of pdfs) {
        const item = store.get(id);
        if (!item) continue;
        try {
          await cachePdf(item);
        } catch {
          if (store.get(id)) failed.push(id);
        }
      }
      if (!isCurrentSheet(sheetId)) return;
      if (failed.length) setRetry(failed);
      else {
        close(sheetId);
        done();
        toast(tr('已缓存 PDF', 'PDFs cached'));
      }
    });
  }
  return (
    <Panel title={selectedLabel(live.length, tr)}>
      {[tr('标为已读', 'Mark read'), tr('稍后再看', 'Read Later')].map((s, k) => (
        <Line
          key={s}
          icon={k ? 'clock-outline' : 'check'}
          label={s}
          action={() => {
            for (const { id } of live) {
              if (store.get(id))
                store.change(id, k ? 'desktopQueueState' : 'isRead', k ? 'queued' : true);
            }
            close(sheetId);
            done();
            bump();
          }}
        />
      ))}
      {!!releases.length && (
        <Line
          icon="github"
          label={tr(
            '分析其中 ' + releases.length + ' 条 GitHub Release',
            'Analyze ' + releases.length + ' GitHub releases',
          )}
          action={() => {
            const remaining = releases.filter((id) => store.get(id));
            if (remaining.length)
              show(
                <Assistant
                  initial={{ ids: remaining, label: tr('升级检查清单', 'Upgrade checklist') }}
                />,
                'half',
              );
          }}
        />
      )}
      {!!pdfs.length && (
        <Line
          icon="file-download-outline"
          disabled={!!busy}
          label={
            retry
              ? tr(
                  '部分下载失败 · 重试 ' + pdfs.length + ' 份',
                  'Retry ' + pdfs.length + ' failed downloads',
                )
              : tr('获取其中 ' + pdfs.length + ' 份 PDF', 'Download ' + pdfs.length + ' PDFs')
          }
          action={batch}
        />
      )}
    </Panel>
  );
}
