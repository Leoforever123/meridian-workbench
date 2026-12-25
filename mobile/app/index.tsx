import React, { useState } from 'react';
import { useFocusEffect } from 'expo-router';
import {
  View,
  StyleSheet,
  ScrollView,
  Pressable,
  BackHandler,
  useWindowDimensions,
  Switch,
  FlatList,
} from 'react-native';
import Animated, { useAnimatedStyle, withSpring } from 'react-native-reanimated';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { scheduleOnRN } from 'react-native-worklets';
import { hapticTick } from '../src/haptics';
import { SPRING_SNAPPY, resolveRootTabSwipe } from '../src/motion';
import Slider from '@react-native-community/slider';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { exampleText, itemCount, localized, shortDate, type Tr } from '../src/i18n';
import { hubTitle, notes, shelves, shelfLabels, type ShelfKey } from '../src/library';
import { rankItems, defaults, type Tune, type Rank } from '../src/discovery';
import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  RefreshCw,
  LibraryBig,
  Orbit,
  Newspaper,
  Compass,
  Plus,
} from '../src/components/icons';
import { store, generate, sync, uid, bridge } from '../src/runtime';
import { type Hub, type Brief, type Source, type Item, extract, weights, content } from '../src/model';
import { seed } from '../src/db/seed';
import {
  Screen,
  ScalePressable,
  ScrubTrack,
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
import { Badge, Card, useCardTray, Stream, Research, refreshSources } from '../src/components/Stream';
import { Pair, Search, Settings } from '../src/components/Manage';
const tabs = [Newspaper, Orbit, Compass, LibraryBig];
function TabButton({
  index,
  label,
  active,
  rail,
  onPress,
}: {
  index: number;
  label: string;
  active: boolean;
  rail: boolean;
  onPress: () => void;
}) {
  const { c, reduce } = useUI();
  const Icon = tabs[index];
  const lift = useAnimatedStyle(() => ({
    transform: [{ scale: reduce ? 1 : withSpring(active ? 1.07 : 1, SPRING_SNAPPY) }],
  }));
  return (
    <ScalePressable
      accessibilityRole="tab"
      accessibilityLabel={label}
      accessibilityState={{ selected: active }}
      onPress={onPress}
      style={{
        flex: rail ? undefined : 1,
        paddingVertical: 8,
        minHeight: 56,
        alignItems: 'center',
        gap: 3,
        backgroundColor: rail && active ? c.soft : undefined,
        borderRadius: 14,
      }}
    >
      <Animated.View style={lift}>
        <Icon size={21} color={active ? c.accent : c.meta} />
      </Animated.View>
      <T size={12} center bold={active} color={active ? c.accent : c.meta}>
        {label}
      </T>
    </ScalePressable>
  );
}
export default function Home() {
  const { c, revision, tr, pref, show, run, language, reduce } = useUI();
  const insets = useSafeAreaInsets();
  const [tab, go] = useState(0),
    [selected, select] = useState<string[]>(),
    [sub, enter] = useState('');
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
  const { width } = useWindowDimensions();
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
  const slide = useDirectionalSlide(tab);
  const switchTab = (next: number) => {
    void hapticTick(reduce);
    go(next);
  };
  const rootPan = Gesture.Pan()
    .enabled((tab === 1 || tab === 3) && !sub && !selected)
    .maxPointers(1)
    .activeOffsetX([-28, 28])
    .failOffsetY([-18, 18])
    .onEnd((e, success) => {
      if (!success) return;
      const next = resolveRootTabSwipe(e.translationX, e.velocityX, tab);
      if (next !== tab) scheduleOnRN(switchTab, next);
    });
  if (!store.pref('started', false))
    return (
      <Screen>
        <View
          style={{
            flex: 1,
            justifyContent: 'center',
            padding: 28,
            paddingBottom: 28 + insets.bottom,
            gap: 15,
          }}
        >
          <View style={{ position: 'absolute', top: 12, right: 18 }}>
            <Btn
              compact
              bordered
              label={tr('中文 / EN', 'EN / 中文')}
              action={() => pref('language', language === 'zh-CN' ? 'en-US' : 'zh-CN')}
            />
          </View>
          <Orbit size={42} color={c.signal} />
          <T size={38} serif bold>
            Meridian
          </T>
          <T size={13} mono color={c.meta}>
            WORKBENCH / 0.4.1
          </T>
          <View style={{ height: 28 }} />
          <Btn
            label={tr('连接我的桌面', 'Connect my desktop')}
            solid
            action={() => show(<Pair />, true)}
          />
          <Btn
            label={tr('先在手机使用', 'Start on this phone')}
            active
            action={() =>
              run(async () => {
                seed(store);
                pref('started', true);
              })
            }
          />
        </View>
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
    />
  ));
  const nav = (
    <View
      style={{
        width: rail ? 92 : undefined,
        borderColor: c.line,
        borderTopWidth: 1,
        backgroundColor: c.surface,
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
  return (
    <Screen>
      <View
        pointerEvents={sub ? 'none' : 'auto'}
        accessibilityElementsHidden={!!sub}
        importantForAccessibility={sub ? 'no-hide-descendants' : 'auto'}
        style={{ flex: 1, flexDirection: rail ? 'row' : 'column' }}
      >
        {rail && !selected && nav}
        <View style={[styles.fill, { paddingBottom: rail && !selected ? insets.bottom : 0 }]}>
          <GestureDetector gesture={rootPan}>
            <Animated.View style={[styles.fill, slide]}>
              {tab === 0 ? (
                <Stream items={items} sources={sources} selected={selected} select={select} />
              ) : tab === 1 ? (
                <ScrollView contentContainerStyle={styles.pad}>
                  <Row>
                    <T flex size={20} bold>
                      {labels[1]}
                    </T>
                    <Btn
                      label={tr('+ 新建', '+ New')}
                      action={() => show(<HubEditor sources={sources} />, true)}
                    />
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
                          gap: 8,
                          backgroundColor: c.surface,
                          borderWidth: 1,
                          borderColor: c.line,
                          borderRadius: 10,
                          padding: 14,
                          marginVertical: 5,
                        }}
                      >
                        <Row style={{ gap: 8 }}>
                          <T bold flex size={17}>
                            {hubTitle(h, tr)}
                          </T>
                          <Badge signal={!!unread}>{tr(unread + ' 未读', unread + ' unread')}</Badge>
                          <ChevronRight size={17} color={c.meta} />
                        </Row>
                        <T size={14} lines={2} color={c.sub}>
                          {[
                            tr(h.sourceIds.length + ' 个来源', h.sourceIds.length + ' sources'),
                            ...members.map((s) => s.title),
                          ].join(' · ')}
                        </T>
                        <T size={12} mono color={c.meta}>
                          {latest
                            ? tr('最近简报 · ', 'Latest briefing · ') +
                              shortDate(latest.createdAt, language)
                            : tr('暂无简报', 'No briefings yet')}
                        </T>
                      </ScalePressable>
                    );
                  })}
                </ScrollView>
              ) : tab === 2 ? (
                <Discover items={items} hubs={hubs} sources={sources} />
              ) : (
                <Library items={items} sources={sources} briefs={briefs} enter={enter} />
              )}
            </Animated.View>
          </GestureDetector>
          {selected && !sub ? <Research ids={selected} done={() => select(undefined)} /> : <Mini />}
        </View>
        {!rail && !selected && nav}
      </View>
      {!!sub && (
        <View style={StyleSheet.absoluteFill}>
          <EdgeBack edge={32} slideIn back={() => enter('')} enabled={!selected}>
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
              />
            ) : (
              <Shelf name={sub as ShelfKey} items={items} briefs={briefs} />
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
                store.enqueue('subscribeSource', { sourceId: s.id, url: s.feedUrl, title: s.title });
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
  const { c, open, tr, language } = useUI();
  const citationTitle = (id: string) => {
    const cited = store.get(id);
    return cited ? exampleText(cited, cited.title, tr) : tr('来源未同步', 'Source unavailable');
  };
  return (
    <View style={{ paddingVertical: 12, gap: 7 }}>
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
function Tuner({ initial, items, hubs }: { initial: Tune; items: Item[]; hubs: Hub[] }) {
  const { c, run, pref, close, tr } = useUI();
  const [draft, set] = useState(initial);
  const patch = (v: Partial<Tune>) => set({ ...draft, ...v });
  const selectedHub = hubs.find((h) => h.id === draft.hub);
  const axes = [tr('深度', 'Depth'), tr('时效', 'Recency'), tr('破圈', 'Novelty')];
  async function apply() {
    pref('discovery', await discover(draft, items, hubs, tr));
    close();
  }
  return (
    <Panel title={tr('调整探索算法', 'Tune Discover')}>
      <Row>
        <Btn
          grow
          active={!draft.free}
          label={tr('话题定向', 'Topic')}
          action={() => patch({ free: false })}
        />
        <Btn
          grow
          active={draft.free}
          label={tr('无预设破圈', 'Explore freely')}
          action={() => patch({ free: true })}
        />
      </Row>
      {!draft.free && (
        <>
          <Field
            placeholder={tr('自定义话题', 'Custom topic')}
            value={selectedHub ? hubTitle(selectedHub, tr) : draft.topic}
            onChangeText={(topic) => patch({ topic, hub: '' })}
          />
          {hubs.map((h) => (
            <Btn
              key={h.id}
              active={draft.hub === h.id}
              label={hubTitle(h, tr)}
              action={() => patch({ hub: h.id, topic: hubTitle(h, tr) })}
            />
          ))}
        </>
      )}
      <T mono color={c.accent}>
        {weights(draft.values, tr)}
      </T>
      {draft.values.map((x, i) => (
        <Row key={i}>
          <T>{axes[i]}</T>
          <Slider
            style={{ height: 48, flex: 1 }}
            accessibilityLabel={axes[i]}
            minimumTrackTintColor={c.signal}
            thumbTintColor={c.signal}
            maximumValue={100}
            step={1}
            value={x}
            onValueChange={(n) => patch({ values: draft.values.map((v, j) => (j === i ? n : v)) })}
          />
        </Row>
      ))}
      <Row>
        <T flex>{tr('AI 筛选', 'AI filter')}</T>
        <Switch value={draft.ai} onValueChange={(ai) => patch({ ai })} />
      </Row>
      <Btn label={tr('应用并刷新', 'Apply & refresh')} solid action={() => run(apply)} />
    </Panel>
  );
}
function Discover({ items, hubs, sources }: { items: Item[]; hubs: Hub[]; sources: Source[] }) {
  const { tr, c, show, run, pref, busy } = useUI();
  const tray = useCardTray();
  const [filtered, toggle] = useState(false);
  React.useEffect(tray.closeTrays, [filtered]);
  const saved = store.pref<{ tune: Tune; rows: Rank[] } | null>('discovery', null);
  const tune = saved?.tune ?? defaults;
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
      <Row style={{ minHeight: 48, paddingLeft: 16, paddingRight: 6 }}>
        <T bold flex size={20}>
          {tr('探索', 'Discover')}
        </T>
        <Btn icon={RefreshCw} label={tr('刷新', 'Refresh')} disabled={!!busy} action={refresh} />
      </Row>
      <Pressable
        accessibilityRole="button"
        style={[styles.row, { minHeight: 48, gap: 6, paddingHorizontal: 16, backgroundColor: c.soft }]}
        onPress={() => show(<Tuner initial={tune} items={items} hubs={hubs} />, 'half')}
      >
        <T flex mono size={13} color={c.accent}>
          {tune.free ? tr('无预设破圈', 'Explore') : tr('话题探索', 'Topic')} ·{' '}
          {weights(tune.values, tr)}
        </T>
        <ChevronDown size={18} color={c.accent} />
      </Pressable>
      <View style={{ alignSelf: 'flex-start', marginVertical: 8, marginHorizontal: 16 }}>
        <Btn
          bordered
          compact
          active={filtered}
          trailing={filtered ? ChevronDown : ChevronRight}
          label={tr('已过滤项 · ', 'Filtered out · ') + rows.filter((r) => r.filtered).length}
          action={() => toggle(!filtered)}
        />
      </View>
      <FlatList
        onScrollBeginDrag={tray.closeTrays}
        data={rows.filter((r) => r.filtered === filtered)}
        keyExtractor={(r) => r.id}
        renderItem={({ item: r }) => {
          const score = r.score.toFixed(2).replace(/^0/, '');
          return (
            <Card
              tray={tray}
              item={byId.get(r.id)!}
              why={r.filtered && r.why ? localized(r.why, tr) : tr('匹配 · 综合 ', 'Score ') + score}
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
    </>
  );
}

function ledger(items: Item[], tr: Tr) {
  const cached = items.filter((i) => i.pdfUri).length;
  return [
    tr('1. 公开网络 · ', '1. Public network · ') + localized(store.pref('publicState', '尚未刷新'), tr),
    tr('2. 桌面桥接 · ', '2. Desktop bridge · ') +
      localized(store.pref('bridgeState', bridge() ? '待同步' : '未配对'), tr),
    tr('3. 本地缓存 · ', '3. Local cache · ') + itemCount(items.length, tr) + ' / ' + cached + ' PDF',
  ];
}
function Diagnostics({ sources }: { sources: Source[] }) {
  const { c, run, tr } = useUI();
  const n = store.pending().length,
    failures = store.failures();
  const types: Record<string, string> = {
    setStarred: tr('星标', 'Star'),
    setRead: tr('阅读状态', 'Read status'),
    captureUrl: tr('收录', 'Capture'),
    setDesktopQueue: tr('桌面队列', 'Desktop queue'),
    subscribeSource: tr('订阅', 'Subscribe'),
    hubMembership: tr('兴趣点来源', 'Hub sources'),
    playbackCheckpoint: tr('播放进度', 'Playback position'),
  };
  return (
    <Panel title={tr('同步诊断', 'Sync Diagnostics')}>
      {ledger(store.all<Item>('items'), tr).map((s) => (
        <T key={s}>{s}</T>
      ))}
      <T>
        {tr(
          '待同步 ' + n + ' 项 · 需处理 ' + failures.length + ' 项',
          n + ' pending · ' + failures.length + ' need attention',
        )}
      </T>
      {failures.map((r) => (
        <T key={r.operationId} color={c.caution}>
          {types[JSON.parse(r.data).kind] ?? tr('同步', 'Sync')} · {localized(r.reason, tr)}
        </T>
      ))}
      {failures.length > 0 && (
        <Btn
          label={tr('重试失败项', 'Retry failed items')}
          action={() =>
            run(async () => {
              store.retry();
              await sync();
            })
          }
        />
      )}
      <Btn label={tr('同步桌面', 'Sync desktop')} action={() => run(sync)} />
      <Btn
        label={tr('刷新公开源', 'Refresh public feeds')}
        action={() => run(() => refreshSources(sources))}
      />
      {store.all<Source>('sources').map((s) =>
        s.error ? (
          <T key={s.id}>
            {s.title} · {localized(s.error, tr)}
          </T>
        ) : null,
      )}
    </Panel>
  );
}

function Library({
  items,
  sources,
  briefs,
  enter,
}: {
  items: Item[];
  sources: Source[];
  briefs: Brief[];
  enter: (s: ShelfKey) => void;
}) {
  const { show, c, tr } = useUI();
  const labels = shelfLabels(tr);
  const data = shelves(items);
  const groups: ShelfKey[][] = [
    ['starred', 'desktop'],
    ['pdf', 'notes'],
  ];
  return (
    <ScrollView contentContainerStyle={{ paddingHorizontal: 16, gap: 8 }}>
      <Row>
        <T size={21} bold flex>
          {tr('资料库', 'Library')}
        </T>
        <Btn
          label={tr('添加订阅', 'Add feed')}
          icon={Plus}
          action={() => show(<Search manage />, true)}
        />
      </Row>
      <View
        style={{
          backgroundColor: c.surface,
          padding: 14,
          gap: 9,
          borderColor: c.line,
          borderWidth: 1,
          borderRadius: 10,
        }}
      >
        {ledger(items, tr).map((s) => (
          <T key={s} mono size={13} color={c.sub}>
            {s}
          </T>
        ))}
      </View>
      {groups.map((group) => (
        <Row key={group[0]} style={{ gap: 8, alignItems: 'stretch' }}>
          {group.map((key) => {
            const count = key === 'notes' ? briefs.length + notes(store).length : data[key].length;
            return (
              <ScalePressable
                key={key}
                accessibilityRole="button"
                onPress={() => enter(key)}
                style={{
                  flex: 1,
                  minHeight: 84,
                  gap: 8,
                  justifyContent: 'space-between',
                  borderWidth: 1,
                  borderColor: c.line,
                  borderRadius: 10,
                  padding: 12,
                  backgroundColor: c.panel,
                }}
              >
                <Row style={{ gap: 4, alignItems: 'flex-start' }}>
                  <T bold flex size={14}>
                    {labels[key]}
                  </T>
                  <ArrowUpRight size={16} color={c.meta} />
                </Row>
                <T size={12} mono color={c.meta}>
                  {itemCount(count, tr)}
                </T>
              </ScalePressable>
            );
          })}
        </Row>
      ))}
      <Line
        label={tr('订阅与账号', 'Subscriptions & Feeds')}
        action={() => show(<Search manage />, true)}
      />
      <Line
        label={tr('同步诊断', 'Sync Diagnostics')}
        action={() => show(<Diagnostics sources={sources} />, true)}
      />
      <Line label={tr('桌面配对', 'Desktop Pairing')} action={() => show(<Pair />, true)} />
      <Line
        label={tr('外观、语言与 AI 设置', 'Appearance, Language & AI')}
        action={() => show(<Settings />, true)}
      />
    </ScrollView>
  );
}
function Shelf({ name, items, briefs }: { name: ShelfKey; items: Item[]; briefs: Brief[] }) {
  const { tr } = useUI();
  const insets = useSafeAreaInsets();
  const tray = useCardTray(32);
  if (name === 'notes')
    return (
      <ScrollView contentContainerStyle={[styles.pad, { gap: 8, paddingBottom: insets.bottom }]}>
        {briefs.map((b) => (
          <BriefCard b={b} key={b.id} />
        ))}
        {notes(store).map((n) => (
          <T key={n.id}>{JSON.parse(n.data)}</T>
        ))}
      </ScrollView>
    );
  return (
    <FlatList
      onScrollBeginDrag={tray.closeTrays}
      data={shelves(items)[name]}
      keyExtractor={(i) => i.id}
      contentContainerStyle={{ paddingBottom: insets.bottom }}
      renderItem={({ item }) => <Card tray={tray} item={item} />}
      ListEmptyComponent={<T>{tr('暂无条目', 'No items yet')}</T>}
    />
  );
}
