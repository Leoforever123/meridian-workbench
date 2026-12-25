import React, { useState, useRef } from 'react';
import { View, Pressable, FlatList, StyleSheet, Alert } from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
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
  CARD_STAR_COMMIT_THRESHOLD,
  OPEN_TRAY_STAR_PULL,
  resolveCardSwipe,
  rubberBand,
} from '../motion';
import { hapticLight, hapticMedium, hapticTick } from '../haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { exampleText, itemCount, selectedLabel, shortDate, localized, views, viewLabel } from '../i18n';
import {
  Check,
  ChevronDown,
  ArrowUpRight,
  Search as SearchIcon,
  SlidersHorizontal,
  MoreHorizontal,
  Star,
  RefreshCw,
} from './icons';
import { type Item, type Source, type Hub, clock, content } from '../model';
import { store, cachePdf, bridge, sync, google } from '../runtime';
import { loadSource, importRows } from '../sync/feeds';
import {
  Btn,
  T,
  Row,
  Panel,
  Line,
  styles,
  AudioPill,
  useUI,
  SegmentedBar,
  ScalePressable,
  useDirectionalSlide,
} from './ui';
import { Search } from './Manage';
import { Assistant } from './Assistant';
export function Badge({ children, signal = false }: { children: string; signal?: boolean }) {
  const { c } = useUI();
  return (
    <View
      style={{
        flexShrink: 0,
        borderRadius: 5,
        paddingVertical: 2,
        paddingHorizontal: 5,
        backgroundColor: signal ? c.soft : c.inset,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: c.line,
      }}
    >
      <T mono bold={signal} size={11} lines={1} color={signal ? c.accent : c.meta}>
        {children}
      </T>
    </View>
  );
}
export function useCardTray(leftEdge = 24) {
  const [openTrayId, setOpenTrayId] = useState<string>();
  const closeTrays = React.useCallback(() => setOpenTrayId(undefined), []);
  return { leftEdge, openTrayId, setOpenTrayId, closeTrays };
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
  const { c, tr, language, open, show, close, change, revision, reduce } = useUI();
  const progress = React.useMemo(() => store.progress(item.id), [item, revision]);
  const read = () => {
    const latest = store.get(item.id) ?? item;
    change(latest, 'isRead', !latest.isRead);
  };
  const star = () => {
    const latest = store.get(item.id) ?? item;
    change(latest, 'isStarred', !latest.isStarred);
  };
  const queue = () => {
    const latest = store.get(item.id) ?? item;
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
              ? tr('移出队列', 'Remove from queue')
              : tr('留待桌面', 'For Desktop'),
            queue,
          ],
        ].map(([label, fn]) => (
          <Line
            key={String(label)}
            label={String(label)}
            action={() => {
              close();
              (fn as () => void)();
            }}
          />
        ))}
        {item.desktopQueueState === 'queued' && (
          <Line
            label={tr('标记完成', 'Mark complete')}
            action={() => {
              close();
              change(item, 'desktopQueueState', 'completed');
            }}
          />
        )}
      </Panel>,
    );
  const isTrayOpen = !selected && openTrayId === item.id;
  const trayOpenSV = useSharedValue(isTrayOpen);
  const startTrayOpenSV = useSharedValue(isTrayOpen);
  const x = useSharedValue(0);
  const readScale = useSharedValue(1);
  const starScale = useSharedValue(1);
  const passed = useSharedValue(0);
  const armed = useSharedValue(false);
  React.useLayoutEffect(() => {
    trayOpenSV.value = isTrayOpen;
    const target = isTrayOpen ? -CARD_TRAY_WIDTH : 0;
    x.value = reduce ? target : withSpring(target, SPRING_SNAPPY);
  }, [isTrayOpen, reduce]);
  const commit = (result: ReturnType<typeof resolveCardSwipe>) => {
    if (result === 'openTray') {
      void hapticTick(reduce);
      setOpenTrayId(item.id);
    } else {
      closeTray();
      if (result === 'toggleRead') {
        void hapticLight(reduce);
        read();
      } else if (result === 'toggleStar') {
        void hapticMedium(reduce);
        star();
      }
    }
  };
  const pan = Gesture.Pan()
    .enabled(!selected)
    .maxPointers(1)
    .hitSlop({ left: -leftEdge, right: -24 })
    .activeOffsetX([-16, 16])
    .failOffsetY([-14, 14])
    .onStart(() => {
      startTrayOpenSV.value = trayOpenSV.value;
      passed.value = 0;
    })
    .onUpdate((e) => {
      const dx = e.translationX;
      const startedOpen = startTrayOpenSV.value;
      const offset = (startedOpen ? -CARD_TRAY_WIDTH : 0) + dx;
      x.value =
        offset > 110
          ? 110 + rubberBand(offset - 110, 84)
          : offset < -210
            ? -210 + rubberBand(offset + 210, 110)
            : offset;
      // Match the longer second pull for a tray already open at drag start.
      armed.value = startedOpen ? dx < -OPEN_TRAY_STAR_PULL : dx <= -CARD_STAR_COMMIT_THRESHOLD;
      if (!reduce && !startedOpen && dx >= CARD_READ_THRESHOLD && !(passed.value & 1)) {
        passed.value |= 1;
        readScale.value = withSequence(withSpring(1.16, SPRING_POP), withSpring(1, SPRING_POP));
        scheduleOnRN(hapticTick, reduce);
      }
      if (!reduce && armed.value && !(passed.value & 2)) {
        passed.value |= 2;
        starScale.value = withSequence(withSpring(1.16, SPRING_POP), withSpring(1, SPRING_POP));
        scheduleOnRN(hapticMedium, reduce);
      }
    })
    .onEnd((e, success) => {
      const result = success
        ? resolveCardSwipe(e.translationX, e.velocityX, startTrayOpenSV.value)
        : 'close';
      // The next gesture can start before React commits this one.
      trayOpenSV.value = result === 'openTray';
      const target = trayOpenSV.value ? -CARD_TRAY_WIDTH : 0;
      x.value = reduce ? target : withSpring(target, SPRING_SNAPPY);
      armed.value = false;
      scheduleOnRN(commit, result);
    });
  const surface = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }] }));
  const revealRead = useAnimatedStyle(() => ({ opacity: x.value > 0 ? 1 : 0 }));
  const revealTray = useAnimatedStyle(() => ({ opacity: x.value < 0 ? 1 : 0 }));
  const starCommit = useAnimatedStyle(() => ({ opacity: armed.value ? 1 : 0 }));
  const readPop = useAnimatedStyle(() => ({ transform: [{ scale: readScale.value }] }));
  const starPop = useAnimatedStyle(() => ({ transform: [{ scale: starScale.value }] }));
  const readLabel = item.isRead ? tr('标为未读', 'Mark unread') : tr('标为已读', 'Mark read');
  const readColor = item.isRead ? c.accent : c.good;
  const starLabel = item.isStarred ? tr('取消', 'Unstar') : tr('星标', 'Star');
  const queued = item.desktopQueueState === 'queued';
  const tiles = [
    { icon: Star, label: starLabel, color: c.accent, backgroundColor: c.soft, action: star },
    {
      icon: ArrowUpRight,
      label: queued ? tr('移出', 'Remove') : tr('留待桌面', 'Desktop'),
      color: c.signal,
      backgroundColor: c.panel,
      action: queue,
    },
    {
      icon: MoreHorizontal,
      label: tr('更多', 'More'),
      color: c.ink,
      backgroundColor: c.surface,
      action: more,
    },
  ];
  const checked = selected?.includes(item.id);
  const status = item.localOnly
    ? tr('仅本机', 'Local only')
    : item.desktopQueueState === 'completed'
      ? tr('已完成', 'Completed')
      : item.desktopQueueState === 'queued'
        ? item.delivered
          ? tr('桌面已收到', 'Delivered')
          : bridge()
            ? tr('待同步', 'Pending sync')
            : tr('本地已存', 'Saved locally')
        : '';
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
      <View style={[styles.line, { borderColor: c.line, overflow: 'hidden' }]}>
        <Animated.View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[
            StyleSheet.absoluteFill,
            { backgroundColor: c.soft, justifyContent: 'center' },
            revealRead,
          ]}
        >
          <View style={{ width: CARD_READ_THRESHOLD, alignItems: 'center', gap: 5 }}>
            <Animated.View style={readPop}>
              <Check size={20} color={readColor} />
            </Animated.View>
            <T center bold size={12} color={readColor}>
              {readLabel}
            </T>
          </View>
        </Animated.View>
        <Animated.View
          pointerEvents={isTrayOpen ? 'auto' : 'none'}
          accessibilityElementsHidden={!isTrayOpen}
          importantForAccessibility={isTrayOpen ? 'auto' : 'no-hide-descendants'}
          style={[
            StyleSheet.absoluteFill,
            { flexDirection: 'row', justifyContent: 'flex-end', backgroundColor: c.soft },
            revealTray,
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
                width: CARD_TRAY_WIDTH / 3,
                alignItems: 'center',
                justifyContent: 'center',
                gap: 5,
                backgroundColor,
              }}
            >
              <Icon color={color} size={20} />
              <T center size={12} color={color}>
                {label}
              </T>
            </ScalePressable>
          ))}
          <Animated.View
            pointerEvents="none"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={[
              StyleSheet.absoluteFill,
              styles.row,
              { justifyContent: 'flex-end', paddingRight: 32, gap: 10, backgroundColor: c.soft },
              starCommit,
            ]}
          >
            <Animated.View style={starPop}>
              <Star color={c.accent} size={24} />
            </Animated.View>
            <T color={c.accent} bold>
              {starLabel}
            </T>
          </Animated.View>
        </Animated.View>
        <Animated.View style={[{ backgroundColor: checked ? c.soft : c.canvas }, surface]}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: checked }}
            accessibilityLabel={isTrayOpen ? tr('收起操作', 'Close actions') : undefined}
            style={({ pressed }) => ({
              paddingHorizontal: 16,
              paddingTop: 6,
              paddingBottom: 12,
              gap: 4,
              backgroundColor: pressed ? c.surface : undefined,
            })}
            onLongPress={() => {
              closeTray();
              toggle ? toggle(item.id) : more();
            }}
            onPress={() => {
              if (isTrayOpen) return closeTray();
              closeTray();
              if (selected) toggle?.(item.id);
              else open(item.id);
            }}
          >
            <Row style={{ gap: 5, flexWrap: 'wrap', minHeight: 32, paddingRight: selected ? 0 : 40 }}>
              {!item.isRead && (
                <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: c.signal }} />
              )}
              <View style={{ flexGrow: 1, flexBasis: 88 }}>
                <T size={12} lines={1} mono color={c.meta}>
                  {item.sourceTitle || item.platform || tr('收录', 'Captured')}
                </T>
              </View>
              <T size={12} mono color={c.meta}>
                {shortDate(item.publishedAt, language)}
              </T>
              {item.sample && <Badge>{tr('示例', 'SAMPLE')}</Badge>}
              {item.medium !== 'article' && <Badge>{mediaLabel ?? 'PDF'}</Badge>}
              {!!status && <Badge signal>{status}</Badge>}
              {checked ? (
                <Check color={c.accent} size={17} />
              ) : (
                item.isStarred && <Star color={c.accent} size={16} />
              )}
            </Row>
            <T bold size={16} color={item.isRead ? c.sub : c.ink}>
              {cover?.title || title}
            </T>
            {!!item.summaryText && (
              <T size={14} color={c.sub} lines={2}>
                {cover?.text || exampleText(item, item.summaryText, tr)}
              </T>
            )}
            {!!why && (
              <T mono size={12} color={c.meta}>
                {why}
              </T>
            )}
            {mediaLabel && !!(progress || item.durationSec) && (
              <Row>
                <View style={{ flex: 1, height: 3, backgroundColor: c.line }}>
                  <View
                    style={{
                      height: 3,
                      backgroundColor: c.signal,
                      width: progress ? `${(100 * progress.positionSec) / progress.durationSec}%` : '0%',
                    }}
                  />
                </View>
                <T size={12} color={c.meta} mono>
                  {' '}
                  {clock(progress?.positionSec)} / {clock(progress?.durationSec || item.durationSec)}
                </T>
              </Row>
            )}
          </Pressable>
          {!selected && (
            <ScalePressable
              accessibilityLabel={tr('条目操作', 'Item actions')}
              hitSlop={8}
              onPress={() => {
                closeTray();
                more();
              }}
              style={{
                position: 'absolute',
                right: 12,
                top: 6,
                minWidth: 36,
                minHeight: 32,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <MoreHorizontal color={c.sub} size={20} />
            </ScalePressable>
          )}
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
  const { c, show, pref, open, tr, reduce } = useUI();
  const list = items.slice(0, 4);
  const expanded = store.pref('highlights:' + scope, false);
  const angle = expanded ? '0deg' : '-90deg';
  const chevron = useAnimatedStyle(() => ({
    transform: [{ rotate: reduce ? angle : withSpring(angle, SPRING_SNAPPY) }],
  }));
  if (!list.length) return null;
  return (
    <Animated.View
      layout={reduce ? undefined : LinearTransition.duration(180)}
      style={{
        marginHorizontal: 14,
        marginVertical: 6,
        borderRadius: 12,
        backgroundColor: c.surface,
        borderWidth: 1,
        borderColor: c.line,
        paddingHorizontal: 14,
        paddingVertical: 10,
        overflow: 'hidden',
      }}
    >
      <Row style={{ flexWrap: 'wrap' }}>
        <ScalePressable
          accessibilityState={{ expanded }}
          onPress={() => pref('highlights:' + scope, !expanded)}
          style={[styles.row, { minHeight: 48, gap: 5 }]}
        >
          <T bold>{tr('核心看点', 'Highlights')}</T>
          <Animated.View style={chevron}>
            <ChevronDown size={16} color={c.meta} />
          </Animated.View>
        </ScalePressable>
        <View style={styles.fill} />
        <Btn
          label={tr('问这些来源', 'Ask sources')}
          action={() =>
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
        <Btn label={tr('刷新', 'Refresh')} icon={RefreshCw} action={refresh} />
      </Row>
      {list.slice(0, expanded ? 4 : 2).map((i, n) => (
        <Pressable
          key={i.id}
          accessibilityRole="button"
          style={[styles.row, { minHeight: 48, paddingHorizontal: 6 }]}
          onPress={() => open(i.id)}
        >
          <T size={14} flex lines={expanded ? 2 : 1}>
            {exampleText(i, i.summaryText || i.title, tr)}
          </T>
          <View
            style={{
              backgroundColor: c.soft,
              borderRadius: 6,
              paddingHorizontal: 8,
              paddingVertical: 4,
              marginLeft: 8,
            }}
          >
            <T mono size={13} color={c.accent}>
              [{n + 1}]
            </T>
          </View>
        </Pressable>
      ))}
    </Animated.View>
  );
}
export async function refreshSources(sources: Source[]) {
  const locale = store.pref('language', 'zh-CN');
  let n = 0;
  for (const source of sources.filter((s) => s.feedUrl)) {
    try {
      const rows = await loadSource(source);
      if (!rows.length) throw Error('源暂不可用');
      importRows(store, source, rows);
      n++;
      if (store.pref('cover', false)) {
        for (const i of rows.slice(0, 4)) {
          try {
            store.save('cover:' + locale + ':' + i.id + i.revision, {
              title: await google(i.title, locale),
              text: i.summaryText ? await google(i.summaryText, locale) : '',
            });
          } catch {
            break;
          }
        }
      }
    } catch (e) {
      store.put('sources', { ...source, error: String(e) });
    }
  }
  store.save(
    'publicState',
    n
      ? '已更新 ' +
          n +
          ' 个源 · ' +
          new Date().toLocaleString(locale, {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          })
      : '离线或源不可用 · 浏览缓存',
  );
  if (bridge()) await sync();
}

export function Stream({
  items,
  sources,
  selected,
  select,
  hub,
  header,
}: {
  items: Item[];
  sources: Source[];
  selected?: string[];
  select: (ids?: string[]) => void;
  hub?: Hub;
  header?: React.ReactNode;
}) {
  const insets = useSafeAreaInsets();
  const { c, show, close, toast, run, pref, tr, language, reduce } = useUI();
  const [view, set] = useState(store.pref<string>('landing', '今天'));
  const [venue, choose] = useState('全部');
  const [filter, only] = useState('全部');
  const [dismiss, hide] = useState(false);
  const [refreshing, wait] = useState(false);
  const [reverse, peers] = useState(false);
  const scroll = useRef(0);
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
                  : i.medium === ['', '', 'video', '', 'article', 'audio'][views.indexOf(view)]),
            )),
  );
  const muted = new Set(sources.filter((s) => s.muteFromAll).map((s) => s.id));
  const rows = items.filter((i) => {
    if (hub) return hub.sourceIds.includes(i.sourceId || '');
    if (main && ((i.sourceId && muted.has(i.sourceId)) || i.platform === 'discovery')) return false;
    if (view === '今天') return new Date(i.publishedAt).toDateString() === new Date().toDateString();
    if (view === '论文')
      return (
        ['paper', 'document'].includes(i.medium) &&
        (venue === '全部' || (i.venue || i.sourceTitle || '').includes(venue))
      );
    return (
      view === '全部' || i.medium === ['', '', 'video', '', 'article', 'audio'][views.indexOf(view)]
    );
  });
  const filtered = rows.filter(
    (i) => filter === '全部' || (filter === '未读' ? !i.isRead : i.isStarred),
  );
  const fresh = filtered.filter((i) => !known.has(i.id));
  const visible = filtered.filter((i) => known.has(i.id));
  const refresh = async () => {
    wait(true);
    hide(false);
    await run(
      () => refreshSources(hub ? sources.filter((s) => hub.sourceIds.includes(s.id)) : sources),
      tr('更新公开源…', 'Updating public feeds…'),
    );
    wait(false);
  };
  const toggle = (id: string) => {
    if (!selected?.includes(id) && selected?.length === 50)
      return toast(tr('最多可选择 50 项', 'Select up to 50 items'));
    select(selected?.includes(id) ? selected.filter((x) => x !== id) : [...(selected ?? []), id]);
  };
  const options = (title: string, labels: string[], active: string, apply: (v: string) => void) =>
    show(
      <Panel title={title}>
        {labels.map((v) => (
          <Line
            key={v}
            label={viewLabel(v, tr)}
            active={active === v}
            action={() => {
              apply(v);
              close();
            }}
          />
        ))}
      </Panel>,
    );
  const day = (i: Item) => new Date(i.publishedAt).toDateString();
  const grouped = new Set(visible.map(day)).size > 1;
  const switchView = (v: string) => {
    set(v);
    choose('全部');
    only('全部');
    accept(new Set(items.map((i) => i.id)));
    ref.current?.scrollToOffset({ offset: 0, animated: false });
  };
  const fixed = store.pref<string[]>('fixed', ['视频', '论文']);
  const tray = useCardTray(hub ? 32 : 24);
  React.useEffect(tray.closeTrays, [selected, view, venue, filter]);
  const papers = view === '论文';
  const venues = ['全部', 'OSDI', 'NSDI', 'arXiv'];
  const peersInOrder = ['今天', '全部', ...fixed];
  const keys = papers ? venues : peersInOrder;
  const active = papers ? (venue.startsWith('arXiv') ? 'arXiv' : venue) : view;
  const viewOrder = [...new Set([...peersInOrder, ...views])];
  const venueOrder = [...venues, 'arXiv Systems', 'arXiv AI'];
  const slide = useDirectionalSlide(
    viewOrder.indexOf(view) * venueOrder.length + venueOrder.indexOf(venue),
  );
  const bar = useAnimatedStyle(() => ({
    transform: [
      { translateY: reduce ? (reverse ? 0 : -58) : withSpring(reverse ? 0 : -58, SPRING_SNAPPY) },
    ],
    opacity: reduce ? Number(reverse) : withTiming(Number(reverse), { duration: 150 }),
  }));
  const switchVenue = (v: string) => {
    choose(v);
    ref.current?.scrollToOffset({ offset: 0, animated: false });
  };
  const peer = !hub && !selected && (
    <SegmentedBar
      key={papers ? 'venues' : 'views'}
      items={keys.map((key) => ({
        key,
        label: papers && key === '全部' ? tr('全部论文', 'All Papers') : viewLabel(key, tr),
        trailing: key === 'arXiv' ? ChevronDown : undefined,
      }))}
      activeKey={active}
      onSelect={papers ? switchVenue : switchView}
      onActivePress={(key) => {
        if (key === 'arXiv')
          options(
            tr('论文来源', 'Paper sources'),
            ['arXiv', 'arXiv Systems', 'arXiv AI'],
            venue,
            switchVenue,
          );
      }}
    />
  );
  return (
    <>
      {(!hub || selected) &&
        (selected ? (
          <Row>
            <Btn label={tr('取消', 'Cancel')} action={() => select()} />
            <T flex bold>
              {tr('已选 ', 'Selected ')}
              {selected.length}/50
            </T>
            <AudioPill />
          </Row>
        ) : (
          <Row style={{ minHeight: 48, paddingHorizontal: 6 }}>
            <Btn
              trailing={ChevronDown}
              label={viewLabel(view, tr)}
              action={() => options(tr('当前视图', 'Current view'), views, view, switchView)}
            />
            <View style={styles.fill} />
            <Btn
              icon={SearchIcon}
              label={tr('搜索与链接智能收录', 'Search & Capture')}
              action={() => show(<Search />, true)}
            />
            <Btn
              active={filter !== '全部'}
              icon={SlidersHorizontal}
              label={tr('筛选', 'Filter')}
              action={() =>
                options(
                  tr('当前视图筛选', 'Filter current view'),
                  ['全部', '未读', '仅看星标'],
                  filter,
                  only,
                )
              }
            />
            <Btn label={tr('选择', 'Select')} action={() => select([])} />
          </Row>
        ))}
      {!!peer && (
        <Animated.View
          pointerEvents={reverse ? 'auto' : 'none'}
          accessibilityElementsHidden={!reverse}
          importantForAccessibility={reverse ? 'auto' : 'no-hide-descendants'}
          style={[
            { position: 'absolute', top: 48, left: 0, right: 0, zIndex: 12, backgroundColor: c.canvas },
            bar,
          ]}
        >
          {peer}
        </Animated.View>
      )}
      {!!fresh.length && (
        <Animated.View
          entering={reduce ? undefined : FadeInDown.springify().stiffness(380).damping(30).mass(0.85)}
          style={{
            position: 'absolute',
            alignSelf: 'center',
            top: hub && !selected ? 8 : reverse && peer ? 120 : 56,
            zIndex: 13,
          }}
        >
          <ScalePressable
            style={{
              borderRadius: 999,
              paddingHorizontal: 16,
              minHeight: 48,
              justifyContent: 'center',
              backgroundColor: c.panel,
              borderColor: c.accent,
              borderWidth: 1,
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
      <Animated.View style={[styles.fill, slide]}>
        <FlatList
          onScrollBeginDrag={tray.closeTrays}
          ref={ref}
          contentContainerStyle={{ paddingBottom: !selected && hub ? insets.bottom : 0 }}
          data={visible}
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
          onScroll={(e) => {
            const y = e.nativeEvent.contentOffset.y;
            if (y < 50 || y > scroll.current + 20) {
              peers(false);
              scroll.current = y;
            } else if (y < scroll.current - 54) {
              peers(true);
              scroll.current = y;
            }
          }}
          refreshing={refreshing}
          onRefresh={refresh}
          ListHeaderComponent={
            <>
              {header}
              {peer}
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
              <Highlights items={visible} scope={scope} refresh={refresh} />
            </>
          }
          ListEmptyComponent={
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
          }
        />
      </Animated.View>
    </>
  );
}
export function Research({ ids, done }: { ids: string[]; done: () => void }) {
  const insets = useSafeAreaInsets();
  const { c, tr, show, close, run, bump, toast } = useUI();
  const ask = (label: string) => show(<Assistant initial={{ ids: [...ids], label }} />, 'half');
  const releases = ids.filter((id) => store.get(id)?.platform === 'github');
  const pdfs = ids.map((id) => store.get(id)!).filter((i) => i.pdfUrl);
  function batch(rows: Item[]) {
    void run(async () => {
      const failed: Item[] = [];
      for (const i of rows)
        try {
          await cachePdf(i);
        } catch {
          failed.push(i);
        }
      if (failed.length)
        show(
          <Panel title={tr('部分下载失败', 'Some downloads failed')}>
            <Btn
              label={tr('重试 ' + failed.length + ' 份', 'Retry ' + failed.length)}
              action={() => batch(failed)}
            />
          </Panel>,
        );
      else {
        close();
        done();
        toast(tr('已缓存 PDF', 'PDFs cached'));
      }
    });
  }
  return (
    <Row
      style={{
        backgroundColor: c.surface,
        paddingBottom: insets.bottom,
        borderTopWidth: 1,
        borderColor: c.line,
      }}
    >
      <Btn
        grow
        label={tr('追问', 'Ask')}
        disabled={!ids.length}
        action={() => ask(selectedLabel(ids.length, tr))}
      />
      <Btn
        grow
        label={tr('对比', 'Compare')}
        disabled={ids.length < 2}
        action={() => ask(tr('对比所选 ' + ids.length + ' 项', 'Compare ' + itemCount(ids.length, tr)))}
      />
      <Btn
        grow
        label={tr('更多', 'More')}
        disabled={!ids.length}
        action={() =>
          show(
            <Panel title={selectedLabel(ids.length, tr)}>
              {[tr('标为已读', 'Mark read'), tr('留待桌面', 'For Desktop')].map((s, k) => (
                <Line
                  key={s}
                  label={s}
                  action={() => {
                    for (const id of ids)
                      store.change(id, k ? 'desktopQueueState' : 'isRead', k ? 'queued' : true);
                    close();
                    done();
                    bump();
                  }}
                />
              ))}
              {!!releases.length && (
                <Line
                  label={tr(
                    '分析其中 ' + releases.length + ' 条 GitHub Release',
                    'Analyze ' + releases.length + ' GitHub releases',
                  )}
                  action={() =>
                    show(
                      <Assistant
                        initial={{ ids: releases, label: tr('升级检查清单', 'Upgrade checklist') }}
                      />,
                      'half',
                    )
                  }
                />
              )}
              {!!pdfs.length && (
                <Line
                  label={tr('获取其中 ' + pdfs.length + ' 份 PDF', 'Download ' + pdfs.length + ' PDFs')}
                  action={() => batch(pdfs)}
                />
              )}
            </Panel>,
          )
        }
      />
    </Row>
  );
}
