import React, { useRef, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import {
  View,
  StyleSheet,
  ScrollView,
  BackHandler,
  useWindowDimensions,
  FlatList,
} from 'react-native';
import Animated, { Easing, useAnimatedStyle, useSharedValue, withSpring, withTiming } from 'react-native-reanimated';
import { LinearGradient } from 'expo-linear-gradient';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { scheduleOnRN } from 'react-native-worklets';
import { hapticTick } from '../src/haptics';
import { SPRING_SNAPPY, resolveRootTabSwipe } from '../src/motion';
import Slider from '@react-native-community/slider';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { exampleText, localized, shortDate, type Tr } from '../src/i18n';
import { hubTitle, notes, shelves, shelfLabels, type ShelfKey } from '../src/library';
import { rankItems, defaults, type Tune, type Rank } from '../src/discovery';
import { Chip, Switch, Surface } from 'react-native-paper';
import { refreshSources } from '../src/refresh';
import {
  GlyphIcon,
  ChevronRight,
  RefreshCw,
  Orbit,
  Plus,
  Laptop,
  Globe,
  Phone,
  Filter,
  type Glyph,
} from '../src/components/icons';
import { store, generate, uid } from '../src/runtime';
import {
  type Hub,
  type Brief,
  type Source,
  type Item,
  extract,
  normalize,
  content,
} from '../src/model';
import { seed } from '../src/db/seed';
import {
  Screen,
  ScalePressable,
  Medallion,
  SettingsButton,
  ScrubTrack,
  SegmentedBar,
  EdgeBack,
  useDirectionalSlide,
  T,
  Btn,
  Field,
  Panel,
  Line,
  Row,
  Back,
  Mini,
  styles,
  useUI,
} from '../src/components/ui';
import {
  Badge,
  Card,
  useCardTray,
  Stream,
  Research,
  SelectionHeader,
  useItemSelection,
  type Selection,
} from '../src/components/Stream';
import { Pair, Search, Group, Management } from '../src/components/Manage';
import { CompletionButton, TriageProgressCard, CircularRevealViewport } from '../src/components/interactions';
const tabs: [Glyph, Glyph][] = [
  ['newspaper-variant-outline', 'newspaper-variant'],
  ['layers-outline', 'layers'],
  ['compass-outline', 'compass'],
  ['bookmark-box-multiple-outline', 'bookmark-box-multiple'],
];
function hubIcon(id: string): Glyph {
  return id === 'systems' ? 'atom' : id === 'developers' ? 'code-tags' : 'layers-triple';
}
function sourceIcon(source: Source): Glyph {
  switch (source.platform) {
    case 'arxiv':
      return 'school-outline';
    case 'github':
      return 'github';
    case 'youtube':
      return 'youtube';
    case 'bilibili':
      return 'television-play';
    case 'podcast':
      return 'headphones';
    default:
      return 'rss';
  }
}
function TabButton({
  index,
  label,
  active,
  rail,
  onPress,
  onPressIn,
}: {
  index: number;
  label: string;
  active: boolean;
  rail: boolean;
  onPress: () => void;
  onPressIn?: (event: { nativeEvent: { pageX: number; pageY: number } }) => void;
}) {
  const { c, reduce } = useUI();

  const lift = useAnimatedStyle(() => ({
    transform: [{ scale: reduce ? 1 : withSpring(active ? 1.07 : 1, SPRING_SNAPPY) }],
  }));
  return (
    <ScalePressable
      accessibilityRole="tab"
      accessibilityLabel={label}
      accessibilityState={{ selected: active }}
      onPressIn={onPressIn}
      onPress={onPress}
      style={{
        flex: rail ? undefined : 1,
        paddingVertical: 8,
        minHeight: 56,
        alignItems: 'center',
        gap: 3,
      }}
    >
      <Animated.View
        style={[
          lift,
          {
            width: 64,
            height: 32,
            borderRadius: 16,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: rail && active ? c.secondaryContainer : undefined,
          },
        ]}
      >
        <GlyphIcon
          name={tabs[index][Number(active)]}
          size={24}
          color={active ? c.onSecondaryContainer : c.sub}
        />
      </Animated.View>
      <T size={12} center bold color={active ? c.ink : c.sub}>
        {label}
      </T>
    </ScalePressable>
  );
}
export default function Home() {
  const { c, revision, tr, pref, show, run, language, reduce, episode, setMiniStackHeight } =
    useUI();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const [tab, go] = useState(0),
    [selection, select] = useState<string[]>(),
    [sub, enter] = useState('');
  const pressOriginRef = useRef<{ x: number; y: number } | undefined>(undefined);
  const [outgoingTab, setOutgoingTab] = useState<number>();
  const [swipeTab, setSwipeTab] = useState(0);
  const [revealOrigin, setRevealOrigin] = useState({ x: width / 2, y: 320 });
  const revealProgress = useSharedValue(1);
  const selected = React.useMemo(() => {
    const ids = selection?.filter((id) => store.get(id));
    return ids?.length ? ids : undefined;
  }, [selection, revision]);
  React.useEffect(() => {
    if (selection && selection.length !== selected?.length) select(selected);
  }, [selection, selected]);
  const items = React.useMemo(
    () => store.all<Item>('items').sort((a, b) => b.publishedAt.localeCompare(a.publishedAt)),
    [revision],
  );
  const sources = React.useMemo(() => store.all<Source>('sources'), [revision]);
  const hubs = React.useMemo(() => store.all<Hub>('hubs'), [revision]);
  const labels = [
    tr('信息流', 'Stream'),
    tr('兴趣点', 'Hubs'),
    tr('探索', 'Discover'),
    tr('资料库', 'Library'),
  ];
  const briefs = React.useMemo(
    () => store.all<Brief>('briefings').sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [revision],
  );
  // The space below the flexible content includes Mini, its margin, the tab
  // bar (including wrapped labels) and the safe area, or just Mini on a rail.
  const [rootHeight, setRootHeight] = useState(0);
  const [contentHeight, setContentHeight] = useState(0);
  const miniVisible = !!episode && !selected && !sub;
  useFocusEffect(
    React.useCallback(() => {
      if (!miniVisible || !contentHeight) return;
      setMiniStackHeight(rootHeight - contentHeight);
      return () => setMiniStackHeight(0);
    }, [miniVisible, rootHeight, contentHeight, setMiniStackHeight]),
  );
  useFocusEffect(
    React.useCallback(() => {
      const b = BackHandler.addEventListener('hardwareBackPress', () => {
        if (selected) select(undefined);
        else if (sub) enter('');
        else if (tab) go(0);
        else return false;
        return true;
      });
      return () => b.remove();
    }, [selected, sub, tab]),
  );
  const slide = useDirectionalSlide(swipeTab);
  const switchTab = (next: number, fromSwipe = false) => {
    if (next === tab) return;
    if (fromSwipe) setSwipeTab(next);
    else {
      setOutgoingTab(tab);
      if (pressOriginRef.current)
        setRevealOrigin({ x: pressOriginRef.current.x, y: Math.max(0, pressOriginRef.current.y - insets.top) });
      revealProgress.value = reduce ? 1 : 0;
      if (reduce) setOutgoingTab(undefined);
      else
        revealProgress.value = withTiming(1, { duration: 340, easing: Easing.bezier(0.22, 1, 0.36, 1) }, (finished) => {
          if (finished) scheduleOnRN(setOutgoingTab, undefined);
        });
    }
    pressOriginRef.current = undefined;
    void hapticTick(reduce);
    go(next);
  };
  const rootPan = Gesture.Pan()
    .enabled((tab === 1 || tab === 2 || tab === 3) && !sub && !selected)
    .maxPointers(1)
    .activeOffsetX([-28, 28])
    .failOffsetY([-18, 18])
    .onEnd((e, success) => {
      if (!success) return;
      const next = resolveRootTabSwipe(e.translationX, e.velocityX, tab);
      if (next !== tab) scheduleOnRN(switchTab, next, true);
    });
  if (!store.pref('started', false))
    return (
      <Screen>
        <ScrollView
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{
            flexGrow: 1,
            alignSelf: 'center',
            width: '100%',
            maxWidth: 500,
            padding: 16,
            paddingBottom: insets.bottom + 44,
            gap: 20,
          }}
        >
          <Row style={{ justifyContent: 'flex-end' }}>
            <Btn
              compact
              tonal
              icon={Globe}
              label={tr('中文 / EN', 'EN / 中文')}
              action={() => pref('language', language === 'zh-CN' ? 'en-US' : 'zh-CN')}
            />
          </Row>
          <View style={{ flex: 1, justifyContent: 'center' }}>
            <Surface
              elevation={0}
              style={{
                borderRadius: 28,
                backgroundColor: c.surfaceContainerLow,
                padding: 20,
                gap: 18,
              }}
            >
              <Row style={{ justifyContent: 'space-between' }}>
                <View
                  style={{
                    width: 72,
                    height: 72,
                    borderRadius: 24,
                    backgroundColor: c.primaryContainer,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Orbit size={42} color={c.onPrimaryContainer} />
                </View>
              </Row>
              <View>
                <Row style={{ gap: 10, flexWrap: 'wrap' }}>
                  <T size={38} bold>
                    Meridian
                  </T>
                  <Badge>v0.7.0</Badge>
                </Row>
                <T color={c.sub} size={14}>
                  {tr(
                    '聚合订阅、双语精读与桌面同步的研究助手',
                    'Your pocket feed, bilingual reader & desktop research companion',
                  )}
                </T>
              </View>
              <View style={{ gap: 10, alignItems: 'flex-start' }}>
                {[
                  tr('全媒介订阅流', 'All your feeds'),
                  tr('双语与论文精读', 'Bilingual reading'),
                  tr('端到端加密同步', 'End-to-end encrypted sync'),
                ].map((label, i) => (
                  <Row
                    key={i}
                    style={{
                      gap: 7,
                      paddingHorizontal: 12,
                      paddingVertical: 8,
                      borderRadius: 999,
                      backgroundColor: c.surfaceContainerHigh,
                      maxWidth: '100%',
                    }}
                  >
                    <GlyphIcon
                      name={
                        (
                          ['newspaper-variant-outline', 'translate', 'shield-lock-outline'] as const
                        )[i]
                      }
                      color={c.primary}
                      size={18}
                    />
                    <T shrink size={13}>
                      {label}
                    </T>
                  </Row>
                ))}
              </View>
            </Surface>
          </View>
          <View style={{ gap: 12 }}>
            <Btn
              hero
              solid
              icon={Laptop}
              label={tr('连接我的桌面', 'Connect my desktop')}
              action={() => show(<Pair />, true)}
            />
            <Btn
              hero
              active
              icon={Phone}
              label={tr('先在手机体验', 'Start on this phone')}
              action={() =>
                run(async () => {
                  seed(store);
                  pref('started', true);
                })
              }
            />
          </View>
        </ScrollView>
      </Screen>
    );
  const rail = width >= 760;
  const buttons = labels.map((label, n) => (
    <TabButton
      key={n}
      index={n}
      rail={rail}
      active={tab === n}
      label={label}
      onPress={() => switchTab(n)}
      onPressIn={(event) => {
        pressOriginRef.current = { x: event.nativeEvent.pageX, y: event.nativeEvent.pageY };
      }}
    />
  ));
  const nav = (
    <View
      style={{
        width: rail ? 92 : undefined,
        backgroundColor: c.surfaceContainer,
        paddingBottom: insets.bottom,
      }}
    >
      {rail ? (
        buttons
      ) : (
        <ScrubTrack tabs count={tabs.length} activeIndex={tab} onSelect={switchTab}>
          {buttons}
        </ScrubTrack>
      )}
    </View>
  );
  const hub = hubs.find((h) => h.id === sub);
  const renderTab = (tabValue: number) => (
              tabValue === 0 ? (
                <Stream items={items} sources={sources} selected={selected} select={select} />
              ) : tabValue === 1 ? (
                <View style={styles.fill}>
                  <ScrollView
                    style={styles.fill}
                    showsVerticalScrollIndicator={false}
                    stickyHeaderIndices={[0]}
                    contentContainerStyle={{ paddingHorizontal: 14, gap: 6, paddingBottom: 108 + insets.bottom }}
                  >
                    <Row
                      style={{
                        backgroundColor: c.canvas,
                        marginHorizontal: -14,
                        paddingHorizontal: 18,
                        paddingTop: 14,
                        paddingBottom: 6,
                      }}
                    >
                      <T flex size={28} bold serif>
                        {labels[1]}
                      </T>
                    </Row>
                    {hubs.map((h) => {
                      const members = sources.filter((s) => h.sourceIds.includes(s.id));
                      const unread = items.filter(
                        (i) => !i.isRead && h.sourceIds.includes(i.sourceId || ''),
                      ).length;
                      const latest = briefs.find((b) => b.hubId === h.id);
                      return (
                        <ScalePressable
                          key={h.id}
                          accessibilityRole="button"
                          onPress={() => enter(h.id)}
                          style={{
                            gap: 14,
                            backgroundColor: c.surfaceContainerLow,
                            borderRadius: 24,
                            padding: 18,
                            marginVertical: 4,
                          }}
                        >
                          <Row style={{ gap: 10 }}>
                            <Medallion
                              size={42}
                              radius={15}
                              icon={hubIcon(h.id)}
                              bg={h.id === 'developers' ? c.tertiaryContainer : c.primaryContainer}
                              fg={
                                h.id === 'developers' ? c.onTertiaryContainer : c.onPrimaryContainer
                              }
                            />
                            <T bold flex size={18}>
                              {hubTitle(h, tr)}
                            </T>
                            <ChevronRight size={22} color={c.sub} />
                          </Row>
                          <Row style={{ gap: 6, flexWrap: 'wrap' }}>
                            {members.slice(0, 4).map((m) => (
                              <Row
                                key={m.id}
                                style={{
                                  gap: 4,
                                  borderRadius: 999,
                                  paddingHorizontal: 9,
                                  paddingVertical: 5,
                                  maxWidth: '100%',
                                  backgroundColor: c.surfaceContainerHigh,
                                }}
                              >
                                <GlyphIcon name={sourceIcon(m)} size={15} color={c.primary} />
                                <T size={12} shrink color={c.sub}>
                                  {m.title}
                                </T>
                              </Row>
                            ))}
                            {members.length > 4 && <Badge>{'+' + (members.length - 4)}</Badge>}
                          </Row>
                          <Row style={{ gap: 6 }}>
                            <GlyphIcon name="notebook-outline" size={18} color={c.meta} />
                            <T flex size={13} color={c.meta}>
                              {latest
                                ? tr('最近简报 · ', 'Latest · ') +
                                  shortDate(latest.createdAt, language)
                                : tr('暂无简报', 'No briefings yet')}
                            </T>
                            <Badge signal={!!unread}>
                              {tr(unread + ' 未读', unread + ' unread')}
                            </Badge>
                          </Row>
                        </ScalePressable>
                      );
                    })}
                    {hubs.length === 0 && <ScalePressable
                      onPress={() => show(<HubEditor sources={sources} />, true)}
                      style={[
                        styles.row,
                        {
                          gap: 12,
                          borderRadius: 24,
                          borderWidth: 1,
                          borderColor: c.outline,
                          borderStyle: 'dashed',
                          padding: 18,
                          marginVertical: 6,
                          backgroundColor: c.surfaceContainerLow,
                        },
                      ]}
                    >
                      <Medallion icon="plus" />
                      <View style={styles.fill}>
                        <T bold color={c.primary}>
                          {tr('创建新兴趣点', 'Create a hub')}
                        </T>
                        <T size={13} color={c.sub}>
                          {tr('聚合跨平台来源与定期简报', 'Group sources and read regular briefings')}
                        </T>
                      </View>
                    </ScalePressable>}
                  </ScrollView>
                  <View pointerEvents="box-none" style={{ position: 'absolute', left: 0, right: 0, bottom: 0 }}>
                    <LinearGradient
                      pointerEvents="none"
                      colors={[c.canvas + '00', c.canvas + 'D8', c.canvas]}
                      locations={[0, 0.58, 1]}
                      style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 136 }}
                    />
                    <Row
                      style={{
                        gap: 6,
                        marginHorizontal: 10,
                        marginBottom: 8,
                        padding: 6,
                        borderRadius: 24,
                        backgroundColor: c.surfaceContainerHigh,
                      }}
                    >
                      <ScalePressable
                        accessibilityRole="button"
                        accessibilityLabel={tr('新建兴趣点', 'New hub')}
                        onPress={() => show(<HubEditor sources={sources} />, true)}
                        style={{ flex: 1, minHeight: 48, borderRadius: 999, backgroundColor: c.primaryContainer, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5 }}
                      >
                        <GlyphIcon name="plus" size={18} color={c.onPrimaryContainer} />
                        <T shrink center bold size={13} color={c.onPrimaryContainer}>{tr('新建兴趣点', 'New hub')}</T>
                      </ScalePressable>
                      <SettingsButton />
                    </Row>
                  </View>
                </View>
              ) : tabValue === 2 ? (
                <Discover
                  selected={selected}
                  select={select}
                  items={items}
                  hubs={hubs}
                  sources={sources}
                />
              ) : (
                <Library items={items} briefs={briefs} enter={enter} />
              )
  );
  return (
    <Screen>
      <View
        onLayout={(e) => setRootHeight(e.nativeEvent.layout.height)}
        pointerEvents={sub ? 'none' : 'auto'}
        accessibilityElementsHidden={!!sub}
        importantForAccessibility={sub ? 'no-hide-descendants' : 'auto'}
        style={{ flex: 1, flexDirection: rail ? 'row' : 'column' }}
      >
        {rail && !selected && nav}
        <View style={[styles.fill, { paddingBottom: rail && !selected ? insets.bottom : 0 }]}>
          <GestureDetector gesture={rootPan}>
            <Animated.View
              onLayout={(e) => setContentHeight(e.nativeEvent.layout.height)}
              style={[styles.fill, slide]}
            >
              {outgoingTab !== undefined && (
                <View pointerEvents="none" style={StyleSheet.absoluteFill}>
                  {renderTab(outgoingTab)}
                </View>
              )}
              <CircularRevealViewport
                active={outgoingTab !== undefined}
                origin={revealOrigin}
                progress={revealProgress}
                rimColor={c.primary}
              >
                {renderTab(tab)}
              </CircularRevealViewport>
            </Animated.View>
          </GestureDetector>
          {selected && !sub ? <Research ids={selected} done={() => select(undefined)} /> : <Mini />}
        </View>
        {!rail && !selected && nav}
      </View>
      {!!sub && (
        <View style={StyleSheet.absoluteFill}>
          <EdgeBack edge={88} slideIn back={() => enter('')} enabled={!selected}>
            {!selected && (
              <Back
                label={hub ? hubTitle(hub, tr) : shelfLabels(tr)[sub as ShelfKey]}
                action={() => enter('')}
              />
            )}
            {hub ? (
              <Stream
                hub={hub}
                selected={selected}
                sources={sources}
                items={items}
                select={select}
                header={<HubHead hub={hub} items={items} sources={sources} />}
                onBack={() => enter('')}
              />
            ) : (
              <Shelf
                selected={selected}
                select={select}
                name={sub as ShelfKey}
                items={items}
                briefs={briefs}
                onBack={() => enter('')}
              />
            )}
            {selected && <Research ids={selected} done={() => select(undefined)} />}
          </EdgeBack>
        </View>
      )}
    </Screen>
  );
}
export function HubEditor({ sources, existing }: { sources: Source[]; existing?: Hub }) {
  const { bump, close, tr } = useUI();
  const [title, name] = useState(existing ? hubTitle(existing, tr) : ''),
    [ids, choose] = useState<string[]>(existing?.sourceIds || []);
  return (
    <Panel title={tr('兴趣点', 'Hub')}>
      <Field placeholder={tr('兴趣点名称', 'Hub name')} value={title} onChangeText={name} />
      {sources.map((s) => (
        <Line
          key={s.id}
          icon="rss"
          label={s.title}
          active={ids.includes(s.id)}
          action={() => choose(ids.includes(s.id) ? ids.filter((v) => v !== s.id) : [...ids, s.id])}
        />
      ))}
      <Btn
        label={tr('保存', 'Save')}
        solid
        disabled={!title.trim()}
        action={() => {
          const id = existing?.id || uid();
          const savedTitle = existing && title === hubTitle(existing, tr) ? existing.title : title;
          store.db.withTransactionSync(() => {
            store.put('hubs', { title: savedTitle, id, sourceIds: ids });
            for (const s of sources) {
              if (ids.includes(s.id) === !!existing?.sourceIds.includes(s.id)) continue;
              if (s.feedUrl && !store.pref('remote-source:' + s.id, false))
                store.enqueue('subscribeSource', {
                  sourceId: s.id,
                  url: s.feedUrl,
                  title: s.title,
                });
              store.enqueue('hubMembership', {
                hubId: id,
                sourceId: s.id,
                title: savedTitle,
                action: ids.includes(s.id) ? 'add' : 'remove',
              });
            }
          });
          bump();
          close();
        }}
      />
    </Panel>
  );
}
function BriefCard({ b }: { b: Brief }) {
  const { c, open, tr, language, recordPressOrigin } = useUI();
  const citationTitle = (id: string) => {
    const cited = store.get(id);
    return cited ? exampleText(cited, cited.title, tr) : tr('来源未同步', 'Source unavailable');
  };
  return (
    <View
      style={{ paddingVertical: 12, gap: 7 }}
      onTouchStart={(event) => recordPressOrigin(event.nativeEvent.pageX, event.nativeEvent.pageY)}
    >
      <T mono size={12} color={c.meta}>
        {shortDate(b.createdAt, language)} ·{' '}
        {b.id === 'demo-brief'
          ? tr('系统研究 · 示范简报', 'Systems research · Sample briefing')
          : b.title || tr('桌面简报', 'Desktop briefing')}
      </T>
      <T>
        {b.id === 'demo-brief'
          ? tr(
              b.text,
              'The 99th percentile better captures rendering stalls. See the workload in paragraph 3 of the sample paper.',
            )
          : b.text || (b as Brief & { markdown: string }).markdown}
      </T>
      {b.citations?.map((v, i) => (
        <Line
          key={i}
          icon="book-open-outline"
          label={'[' + (i + 1) + '] ' + citationTitle(v.itemId)}
          action={() => open(v.itemId, b.id === 'demo-brief' ? 2 : 0)}
        />
      ))}
    </View>
  );
}
function HubHead({ hub, items, sources }: { hub: Hub; items: Item[]; sources: Source[] }) {
  const { show, run, tr, language } = useUI();
  const [history, view] = useState(false);
  const briefs = store.all<Brief>('briefings').filter((b) => b.hubId === hub.id);
  function make(week: boolean) {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    if (week) d.setDate(d.getDate() - 6);
    const rows = items
      .filter((i) => hub.sourceIds.includes(i.sourceId || '') && Date.parse(i.publishedAt) >= +d)
      .slice(0, 20);
    if (!rows.length) throw Error(tr('期间没有内容', 'No items in this period'));
    const b: Brief = {
      id: uid(),
      hubId: hub.id,
      title:
        (week ? tr('最近 7 天', 'Last 7 days') : tr('今日', 'Today')) +
        ' · ' +
        shortDate(d.toISOString(), language) +
        ' · ' +
        Intl.DateTimeFormat().resolvedOptions().timeZone +
        tr(' · 本地提取', ' · Local extraction'),
      createdAt: new Date().toISOString(),
      text: rows.map((i, n) => extract(content(i), 1) + ' [' + (n + 1) + ']').join('\n'),
      citations: rows.map((i) => ({ itemId: i.id })),
    };
    store.put('briefings', b);
    view(true);
  }
  return (
    <View style={styles.pad}>
      <Line
        icon="layers-edit"
        label={
          sources
            .filter((s) => hub.sourceIds.includes(s.id))
            .map((s) => s.title)
            .join(' · ') || tr('添加来源', 'Add sources')
        }
        action={() => show(<HubEditor sources={sources} existing={hub} />, true)}
      />
      <Row>
        {[
          tr('今日简报', 'Today’s brief'),
          tr('最近 7 天简报', '7-day brief'),
          tr('历史简报', 'History'),
        ].map((v, i) => (
          <Btn
            key={v}
            label={v}
            grow
            action={() => (i === 2 ? view(!history) : run(async () => make(i === 1)))}
          />
        ))}
      </Row>
      {history && briefs.map((b) => <BriefCard b={b} key={b.id} />)}
    </View>
  );
}
async function discover(tune: Tune, items: Item[], hubs: Hub[], tr: Tr) {
  if (!items.length) throw Error(tr('先刷新来源', 'Refresh feeds first'));
  const rows = rankItems(items, hubs, tune);
  if (tune.ai) {
    const candidates = rows.slice(0, 30);
    const answer = await generate(
      'ask',
      JSON.stringify(candidates.map((r) => [r.id, store.get(r.id)?.title])),
      '标题',
      tr(
        '为话题 ' + tune.topic + ' 筛选相关条目。只返回 JSON 格式的 ID 数组。',
        'Select items relevant to ' + tune.topic + '. Return only a JSON array of IDs.',
      ),
    );
    const keep = JSON.parse(answer.text);
    if (!Array.isArray(keep)) throw Error(tr('筛选结果无效', 'Invalid filter result'));
    for (const row of candidates)
      if (!keep.includes(row.id)) {
        row.filtered = true;
        row.why = 'AI 筛选未入选 · ' + answer.tag.who;
      }
  }
  return { tune, rows };
}
const axisIcons: Glyph[] = ['layers-triple-outline', 'clock-fast', 'compass-outline'];
function Tuner({ initial, items, hubs }: { initial: Tune; items: Item[]; hubs: Hub[] }) {
  const { c, pref, close, run, tr, sheetId, scale, reduce } = useUI();
  const [draft, set] = useState(initial);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(() => () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
  }, []);
  const patch = (v: Partial<Tune>) => set({ ...draft, ...v });
  const selectedHub = hubs.find((h) => h.id === draft.hub);
  const axes = [tr('深度', 'Depth'), tr('时效', 'Recency'), tr('破圈', 'Novelty')];
  async function apply() {
    let ok = false;
    await run(async () => {
      pref('discovery', await discover(draft, items, hubs, tr));
      ok = true;
    });
    if (!ok) return false;
    if (reduce) close(sheetId);
    else {
      if (closeTimer.current) clearTimeout(closeTimer.current);
      closeTimer.current = setTimeout(() => {
        closeTimer.current = null;
        close(sheetId);
      }, 620);
    }
  }
  return (
    <Panel title={tr('调整探索算法', 'Tune Discover')}>
      <SegmentedBar
        checkedTrack
        items={[
          { key: 'topic', label: tr('话题定向', 'Topic'), icon: 'target' },
          { key: 'free', label: tr('无预设破圈', 'Explore freely'), icon: 'compass-outline' },
        ]}
        activeKey={draft.free ? 'free' : 'topic'}
        onSelect={(k) => patch({ free: k === 'free' })}
      />
      {!draft.free && (
        <>
          <Field
            leading="tag-outline"
            placeholder={tr('自定义话题', 'Custom topic')}
            value={selectedHub ? hubTitle(selectedHub, tr) : draft.topic}
            onChangeText={(topic) => patch({ topic, hub: '' })}
          />
          {!!hubs.length && (
            <Row style={{ gap: 6, flexWrap: 'wrap', paddingVertical: 4 }}>
              {hubs.map((h) => {
                const active = draft.hub === h.id;
                const color = active ? c.onSecondaryContainer : c.sub;
                return (
                  <Chip
                    key={h.id}
                    selected={active}
                    showSelectedCheck={false}
                    accessibilityLabel={hubTitle(h, tr)}
                    icon={() => (
                      <GlyphIcon name={active ? 'check' : hubIcon(h.id)} size={17} color={color} />
                    )}
                    onPress={() =>
                      patch(active ? { hub: '', topic: '' } : { hub: h.id, topic: hubTitle(h, tr) })
                    }
                    hitSlop={{ top: 4, bottom: 4 }}
                    style={{
                      maxWidth: '100%',
                      borderRadius: 999,
                      backgroundColor: active ? c.secondaryContainer : c.surfaceContainerHigh,
                      borderColor: active ? c.primary : c.outlineVariant,
                    }}
                    textStyle={{
                      fontSize: 13 * scale,
                      lineHeight: 20 * scale,
                      color,
                      marginLeft: 5,
                      marginRight: 10,
                    }}
                  >
                    {hubTitle(h, tr)}
                  </Chip>
                );
              })}
            </Row>
          )}
        </>
      )}
      <View>
        {draft.values.map((x, i) => (
          <Row key={i} style={{ gap: 6 }}>
            <GlyphIcon name={axisIcons[i]} size={20} color={c.primary} />
            <T bold size={14}>
              {axes[i]}
            </T>
            <Slider
              style={{ height: 48, flex: 1 }}
              accessibilityLabel={axes[i]}
              minimumTrackTintColor={c.signal}
              maximumTrackTintColor={c.outlineVariant}
              thumbTintColor={c.signal}
              maximumValue={100}
              step={1}
              value={x}
              onValueChange={(n) =>
                set((v) => ({ ...v, values: v.values.map((weight, j) => (j === i ? n : weight)) }))
              }
            />
            <View
              style={{
                borderRadius: 999,
                paddingHorizontal: 9,
                paddingVertical: 4,
                minWidth: 54,
                backgroundColor: c.primaryContainer,
              }}
            >
              <T bold center size={13} color={c.onPrimaryContainer}>
                {Math.round(normalize(draft.values)[i] * 100)}%
              </T>
            </View>
          </Row>
        ))}
      </View>
      <Row>
        <T flex>{tr('AI 筛选', 'AI filter')}</T>
        <Switch
          accessibilityLabel={tr('AI 筛选', 'AI filter')}
          value={draft.ai}
          onValueChange={(ai) => patch({ ai })}
        />
      </Row>
      <CompletionButton
        solid
        fullWidth
        icon={<RefreshCw size={18} color={c.onPrimary} />}
        label={tr('应用并刷新', 'Apply & refresh')}
        action={apply}
        resetAfter={false}
        style={{ alignSelf: 'stretch' }}
      />
    </Panel>
  );
}
function Discover({
  items,
  hubs,
  sources,
  selected,
  select,
}: Selection & { items: Item[]; hubs: Hub[]; sources: Source[] }) {
  const { tr, c, show, run, pref, busy, theme } = useUI();
  const insets = useSafeAreaInsets();
  const tray = useCardTray();
  const toggleItem = useItemSelection(selected, select);
  const [filtered, toggle] = useState(false);
  React.useEffect(tray.closeTrays, [filtered, selected]);
  const saved = store.pref<{ tune: Tune; rows: Rank[] } | null>('discovery', null);
  const tune = saved?.tune ?? defaults;
  const [depth, recency, novelty] = normalize(tune.values).map((value) => Math.round(value * 100));
  const selectedHubTitle = hubs.find((hub) => hub.id === tune.hub);
  const byId = new Map(items.map((i) => [i.id, i]));
  const rows = saved
    ? saved.rows.filter((r) => byId.has(r.id))
    : rankItems(items, hubs, tune).map((row) => ({
        ...row,
        filtered: !!byId.get(row.id)?.isRead,
        why: '已读',
      }));
  const refresh = () =>
    run(
      async () => {
        await refreshSources(sources);
        const next = store.all<Item>('items');
        if (saved) pref('discovery', await discover(tune, next, hubs, tr));
      },
      tr('更新探索…', 'Refreshing Discover…'),
    );
  return (
    <>
      {selected ? (
        <SelectionHeader selected={selected} select={select} />
      ) : (
        <>
          <Row style={{ minHeight: 48, paddingHorizontal: 18, paddingTop: 14, paddingBottom: 6 }}>
            <T bold flex size={28} serif>
              {tr('探索', 'Discover')}
            </T>
          </Row>
          <View style={{ paddingHorizontal: 18, paddingBottom: 8 }}>
            <T size={13} color={c.sub}>
              {(tune.free
                ? tr('无预设破圈', 'Explore freely')
                : selectedHubTitle
                  ? hubTitle(selectedHubTitle, tr)
                  : tune.topic || tr('话题探索', 'Topic')) +
                ' · ' +
                tr('深度', 'Depth') +
                ' ' +
                depth +
                '% · ' +
                tr('时效', 'Recency') +
                ' ' +
                recency +
                '% · ' +
                tr('破圈', 'Novelty') +
                ' ' +
                novelty +
                '%'}
            </T>
          </View>
        </>
      )}
      <FlatList
        showsVerticalScrollIndicator={false}
        onScrollBeginDrag={tray.closeTrays}
        contentContainerStyle={{ paddingBottom: selected ? 136 : 108 + insets.bottom }}
        data={rows.filter((r) => r.filtered === filtered)}
        keyExtractor={(r) => r.id}
        renderItem={({ item: r }) => {
          const score = r.score.toFixed(2).replace(/^0/, '');
          return (
            <Card
              tray={tray}
              selected={selected}
              toggle={toggleItem}
              item={byId.get(r.id)!}
              why={
                r.filtered && r.why ? localized(r.why, tr) : tr('匹配 · 综合 ', 'Score ') + score
              }
            />
          );
        }}
        ListEmptyComponent={
          <View style={styles.pad}>
            <T color={c.meta}>
              {filtered
                ? tr('没有已过滤项', 'No items filtered out')
                : tr('暂无推荐', 'No recommendations yet')}
            </T>
          </View>
        }
      />
      {!selected && (
        <View pointerEvents="box-none" style={{ position: 'absolute', left: 0, right: 0, bottom: 0 }}>
          <LinearGradient
            pointerEvents="none"
            colors={[c.canvas + '00', c.canvas + 'D8', c.canvas]}
            locations={[0, 0.58, 1]}
            style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 136 }}
          />
          <Row
            style={{
              gap: 6,
              marginHorizontal: 10,
              marginBottom: 8,
              padding: 6,
              borderRadius: 24,
              backgroundColor: c.surfaceContainerHigh,
            }}
          >
            <ScalePressable
              accessibilityRole="button"
              accessibilityLabel={tr('调节探索', 'Tune')}
              onPress={() => show(<Tuner initial={tune} items={items} hubs={hubs} />)}
              style={{ flex: 1, minHeight: 48, borderRadius: 999, backgroundColor: c.primaryContainer, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5 }}
            >
              <GlyphIcon name="tune-variant" size={18} color={c.onPrimaryContainer} />
              <T shrink center bold size={13} color={c.onPrimaryContainer}>{tr('调节探索', 'Tune')}</T>
            </ScalePressable>
            <ScalePressable
              accessibilityRole="button"
              accessibilityLabel={tr('已过滤项 · ', 'Filtered · ') + rows.filter((r) => r.filtered).length}
              onPress={() => toggle(!filtered)}
              style={{ flex: 1, minHeight: 48, borderRadius: 999, backgroundColor: c.surfaceContainerHighest, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5 }}
            >
              <Filter size={18} color={c.onSurfaceVariant} />
              <T shrink center size={13} color={c.onSurfaceVariant}>{tr('已过滤项 · ', 'Filtered · ') + rows.filter((r) => r.filtered).length}</T>
            </ScalePressable>
            <Btn iconOnly icon={RefreshCw} label={tr('刷新', 'Refresh')} disabled={!!busy} action={refresh} />
            <SettingsButton />
          </Row>
        </View>
      )}
    </>
  );
}

function Library({
  items,
  briefs,
  enter,
}: {
  items: Item[];
  briefs: Brief[];
  enter: (s: ShelfKey) => void;
}) {
  const { show, c, tr } = useUI();
  const insets = useSafeAreaInsets();
  const labels = shelfLabels(tr);
  const data = shelves(items);
  const groups: ShelfKey[][] = [
    ['starred', 'desktop'],
    ['pdf', 'notes'],
  ];
  return (
    <View style={styles.fill}>
      <ScrollView
        style={styles.fill}
        showsVerticalScrollIndicator={false}
        stickyHeaderIndices={[0]}
        contentContainerStyle={{
          width: '100%',
          maxWidth: 780,
          alignSelf: 'center',
          paddingHorizontal: 14,
          gap: 12,
          paddingBottom: 108 + insets.bottom,
        }}
      >
        <Row
          style={{
            backgroundColor: c.canvas,
            marginHorizontal: -14,
            paddingHorizontal: 18,
            paddingTop: 14,
            paddingBottom: 6,
          }}
        >
          <T size={28} bold serif flex>
            {tr('资料库', 'Library')}
          </T>
        </Row>
        {groups.map((group) => (
          <Row key={group[0]} style={{ gap: 12, alignItems: 'stretch' }}>
            {group.map((key) => {
              const count = key === 'notes' ? briefs.length + notes(store).length : data[key].length;
              const icons = {
                starred: 'star',
                desktop: 'clock-outline',
                pdf: 'file-download-outline',
                notes: 'notebook-edit-outline',
              } as const;
              return (
                <ScalePressable
                  key={key}
                  onPress={() => enter(key)}
                  style={{
                    flex: 1,
                    minHeight: 116,
                    gap: 14,
                    borderRadius: 22,
                    padding: 16,
                    backgroundColor: c.surfaceContainerLow,
                  }}
                >
                  <Row style={{ gap: 8, justifyContent: 'space-between' }}>
                    <Medallion
                      size={40}
                      icon={icons[key]}
                      bg={
                        key === 'pdf'
                          ? c.tertiaryContainer
                          : key === 'desktop'
                            ? c.secondaryContainer
                            : c.primaryContainer
                      }
                      fg={
                        key === 'pdf'
                          ? c.onTertiaryContainer
                          : key === 'desktop'
                            ? c.onSecondaryContainer
                            : c.onPrimaryContainer
                      }
                    />
                    <T size={22} bold shrink>
                      {count}
                    </T>
                  </Row>
                  <T size={15} bold>
                    {labels[key]}
                  </T>
                </ScalePressable>
              );
            })}
          </Row>
        ))}
        <Group>
          <Management library />
        </Group>
      </ScrollView>
      <View pointerEvents="box-none" style={{ position: 'absolute', left: 0, right: 0, bottom: 0 }}>
        <LinearGradient
          pointerEvents="none"
          colors={[c.canvas + '00', c.canvas + 'D8', c.canvas]}
          locations={[0, 0.58, 1]}
          style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 136 }}
        />
        <Row
          style={{
            gap: 6,
            marginHorizontal: 10,
            marginBottom: 8,
            padding: 6,
            borderRadius: 24,
            backgroundColor: c.surfaceContainerHigh,
          }}
        >
          <ScalePressable
            accessibilityRole="button"
            accessibilityLabel={tr('搜索或收录', 'Search or save')}
            onPress={() => show(<Search manage />, true)}
            style={{ flex: 1, minHeight: 48, borderRadius: 999, backgroundColor: c.surfaceContainerHighest, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5 }}
          >
            <GlyphIcon name="magnify" size={18} color={c.onSurfaceVariant} />
            <T shrink center size={13} color={c.onSurfaceVariant}>{tr('搜索或收录', 'Search or save')}</T>
          </ScalePressable>
          <Btn compact tonal icon={RefreshCw} label={tr('同步', 'Sync')} action={() => undefined} />
          <SettingsButton />
        </Row>
      </View>
    </View>
  );
}
function Shelf({
  name,
  items,
  briefs,
  selected,
  select,
  onBack,
}: Selection & { name: ShelfKey; items: Item[]; briefs: Brief[]; onBack: () => void }) {
  const { tr, change, bump } = useUI();
  const insets = useSafeAreaInsets();
  const tray = useCardTray(32);
  const toggle = useItemSelection(selected, select);
  const shelfMap = shelves(items);
  const shelfItems = name === 'notes' ? [] : shelfMap[name as 'starred' | 'desktop' | 'pdf'];
  const progressCompleted = shelfItems.filter((item) => (name === 'desktop' ? item.desktopQueueState === 'completed' : item.isRead)).length;
  const completeShelf = async () => {
    for (const item of shelfItems) {
      const latest = store.get(item.id);
      if (!latest) continue;
      if (name === 'desktop') change(latest, 'desktopQueueState', 'completed');
      else if (!latest.isRead) change(latest, 'isRead', true);
    }
    bump();
  };
  React.useEffect(tray.closeTrays, [selected]);
  if (name === 'notes')
    return (
      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={[styles.pad, { gap: 8, paddingBottom: insets.bottom }]}
      >
        {briefs.map((b) => (
          <BriefCard b={b} key={b.id} />
        ))}
        {notes(store).map((n) => (
          <T key={n.id}>{JSON.parse(n.data)}</T>
        ))}
        <Btn tonal label={tr('← 返回', '← Back')} action={onBack} />
      </ScrollView>
    );
  return (
    <>
      <SelectionHeader selected={selected} select={select} />
      {name === 'desktop' && shelfItems.length > 0 && (
        <TriageProgressCard
          completedCount={progressCompleted}
          totalCount={shelfItems.length}
          label={tr('稍后再看', 'Read Later')}
          actionLabel={tr('全部已看', 'Mark all done')}
          onComplete={completeShelf}
        />
      )}
      <FlatList
        showsVerticalScrollIndicator={false}
        onScrollBeginDrag={tray.closeTrays}
        data={shelfItems}
        keyExtractor={(i) => i.id}
        contentContainerStyle={{ paddingBottom: insets.bottom + (selected ? 104 : 0) }}
        renderItem={({ item }) => (
          <Card tray={tray} item={item} selected={selected} toggle={toggle} />
        )}
        ListEmptyComponent={<T>{tr('暂无条目', 'No items yet')}</T>}
      />
      <View style={{ paddingHorizontal: 12, paddingBottom: insets.bottom + 6 }}>
        <Btn tonal label={tr('← 返回', '← Back')} action={onBack} />
      </View>
    </>
  );
}
