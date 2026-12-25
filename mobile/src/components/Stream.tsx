import React, { useState, useRef } from 'react';
import {
  View,
  Pressable,
  PanResponder,
  useWindowDimensions,
  FlatList,
  StyleSheet,
  Alert,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { exampleText, itemCount, selectedLabel, shortDate, localized, views, viewLabel } from '../i18n';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Search as SearchIcon,
  SlidersHorizontal,
  MoreHorizontal,
  Star,
  RefreshCw,
} from './icons';
import { type Item, type Source, type Hub, clock, content } from '../model';
import { store, cachePdf, bridge, sync, google } from '../runtime';
import { loadSource, importRows } from '../sync/feeds';
import { Btn, T, Row, Panel, Line, styles, AudioPill, useUI } from './ui';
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
export function Card({
  item,
  selected,
  toggle,
  why,
}: {
  item: Item;
  selected?: string[];
  toggle?: (id: string) => void;
  why?: string;
}) {
  const { c, tr, language, open, show, close, change, revision } = useUI();
  const { width } = useWindowDimensions();
  const [revealed, reveal] = useState(false);
  const progress = React.useMemo(() => store.progress(item.id), [item, revision]);
  const read = () => change(item, 'isRead', !item.isRead);
  const star = () => change(item, 'isStarred', !item.isStarred);
  const queue = () =>
    change(item, 'desktopQueueState', item.desktopQueueState === 'queued' ? 'none' : 'queued');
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
  const pan = PanResponder.create({
    onMoveShouldSetPanResponder: (_, g) =>
      !selected &&
      g.x0 > 24 &&
      g.x0 < width - 24 &&
      Math.abs(g.dx) > 20 &&
      Math.abs(g.dx) > 2 * Math.abs(g.dy),
    onPanResponderRelease: (_, g) => {
      if (g.dx > 52) {
        if (!revealed) read();
        reveal(false);
      } else if (g.dx < -42) reveal(true);
    },
  });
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
  const media = ['video', 'audio'].includes(item.medium);
  const cover = store.pref<{ title: string; text: string } | null>(
    'cover:' + language + ':' + item.id + item.revision,
    null,
  );
  return (
    <View
      {...pan.panHandlers}
      style={[styles.line, { borderColor: c.line, backgroundColor: checked ? c.soft : c.canvas }]}
    >
      <Row>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ selected: checked }}
          style={{ flex: 1, paddingLeft: 16, paddingVertical: 12, gap: 4 }}
          onLongPress={() => (toggle ? toggle(item.id) : more())}
          onPress={() => (selected ? toggle?.(item.id) : open(item.id))}
        >
          <Row style={{ gap: 5, flexWrap: 'wrap' }}>
            <View style={{ flexGrow: 1, flexBasis: 88 }}>
              <T size={12} lines={1} mono color={c.meta}>
                {item.sourceTitle || item.platform || tr('收录', 'Captured')}
              </T>
            </View>
            <T size={12} mono color={c.meta}>
              {shortDate(item.publishedAt, language)}
            </T>
            {item.sample && <Badge>{tr('示例', 'SAMPLE')}</Badge>}
            {item.medium !== 'article' && <Badge>{media ? item.medium.toUpperCase() : 'PDF'}</Badge>}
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
          {media && !!(progress || item.durationSec) && (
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
        {!selected && <Btn icon={MoreHorizontal} label={tr('条目操作', 'Item actions')} action={more} />}
      </Row>
      {revealed && !selected && (
        <Row>
          <Btn
            grow
            label={tr('星标', 'Star')}
            action={() => {
              star();
              reveal(false);
            }}
          />
          <Btn
            grow
            label={
              item.desktopQueueState === 'queued'
                ? tr('移出队列', 'Remove from queue')
                : tr('留待桌面', 'For Desktop')
            }
            active
            action={() => {
              queue();
              reveal(false);
            }}
          />
          <Btn grow label={tr('更多', 'More')} action={more} />
        </Row>
      )}
    </View>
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
  const { c, show, pref, open, tr } = useUI();
  const list = items.slice(0, 4);
  const expanded = store.pref('highlights:' + scope, false);
  if (!list.length) return null;
  return (
    <View
      style={{
        backgroundColor: c.surface,
        paddingHorizontal: 12,
        borderBottomWidth: 1,
        borderColor: c.line,
      }}
    >
      <Row>
        <Btn
          label={tr('核心看点', 'Highlights')}
          trailing={expanded ? ChevronDown : ChevronRight}
          action={() => pref('highlights:' + scope, !expanded)}
        />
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
          <T mono size={13} color={c.accent}>
            {' '}
            [{n + 1}]
          </T>
        </Pressable>
      ))}
    </View>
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
  const { c, show, close, toast, run, pref, tr, language } = useUI();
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
  const peer = !hub && !selected && (
    <Row style={{ borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.line }}>
      {(view === '论文' ? ['全部', 'OSDI', 'NSDI', 'arXiv'] : ['今天', '全部', ...fixed]).map((v) => (
        <Btn
          key={v}
          grow
          label={view === '论文' && v === '全部' ? tr('全部论文', 'All Papers') : viewLabel(v, tr)}
          trailing={v === 'arXiv' ? ChevronDown : undefined}
          active={view === '论文' ? venue === v || (v === 'arXiv' && venue.startsWith(v)) : view === v}
          action={() =>
            view !== '论文'
              ? switchView(v)
              : v === 'arXiv'
                ? options(
                    tr('论文来源', 'Paper sources'),
                    ['arXiv', 'arXiv Systems', 'arXiv AI'],
                    venue,
                    choose,
                  )
                : choose(v)
          }
        />
      ))}
    </Row>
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
      {reverse && peer}
      {!!fresh.length && (
        <Btn
          active
          label={tr(
            '有 ' + fresh.length + ' 条新内容',
            fresh.length === 1 ? '1 new item' : fresh.length + ' new items',
          )}
          action={() => {
            accept(new Set(items.map((i) => i.id)));
            ref.current?.scrollToOffset({ offset: 0 });
          }}
        />
      )}
      <FlatList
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
                              if (!i.isRead && day(i) === day(item)) store.change(i.id, 'isRead', true);
                            pref('lastRead', Date.now());
                          },
                        },
                      ],
                    )
                  }
                />
              </Row>
            )}
            <Card item={item} selected={selected} toggle={toggle} />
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
