import { parseStrictPublicHttpsUrl } from '../../src/shared/url-policy';
import { hubTitle } from '../src/library';
import React, { useState, useEffect } from 'react';
import { View, Linking, Share } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { ArrowLeft, Star, MoreHorizontal } from '../src/components/icons';
import { store, bridge, session } from '../src/runtime';
import { content, type Item, type Source, type Hub, clock } from '../src/model';
import { Btn, Line, Row, Screen, T, Panel, AudioPill, useUI, styles } from '../src/components/ui';
import { Reader } from '../src/components/Reader';
import { Video, Podcast } from '../src/components/Media';
import { Appearance } from '../src/components/Assistant';
function Menu({ item }: { item: Item }) {
  const { show, close, change, bump, toast, tr } = useUI();
  const source = store.all<Source>('sources').find((s) => s.id === item.sourceId);
  const queued = item.desktopQueueState === 'queued';
  return (
    <Panel title={tr('条目操作', 'Item actions')}>
      {!!parseStrictPublicHttpsUrl(item.url) && (
        <Line label={tr('打开原网页', 'Open original page')} action={() => Linking.openURL(item.url)} />
      )}
      <Line
        label={queued ? tr('移出队列', 'Remove from queue') : tr('留待桌面', 'For Desktop')}
        action={() => {
          close();
          change(item, 'desktopQueueState', queued ? 'none' : 'queued');
        }}
      />
      {queued && (
        <Line
          label={tr('标记完成', 'Mark complete')}
          action={() => {
            close();
            change(item, 'desktopQueueState', 'completed');
          }}
        />
      )}
      <Line
        label={tr('分享 Markdown', 'Share Markdown')}
        action={() =>
          Share.share({ message: '# ' + item.title + '\n\n' + content(item) + '\n\n' + item.url })
        }
      />
      <Line label={tr('Aa · 阅读外观', 'Aa · Reading appearance')} action={() => show(<Appearance />)} />
      {source && (
        <>
          <T bold>{tr('来源操作', 'Source actions')}</T>
          <Line
            label={tr('将 ' + source.title + ' 加入兴趣点', 'Add ' + source.title + ' to a hub')}
            action={() =>
              show(
                <Panel title={tr('选择兴趣点', 'Choose a hub')}>
                  {store.all<Hub>('hubs').map((h) => (
                    <Line
                      key={h.id}
                      label={hubTitle(h, tr)}
                      active={h.sourceIds.includes(source.id)}
                      action={() => {
                        store.db.withTransactionSync(() => {
                          store.put('hubs', {
                            ...h,
                            sourceIds: [...new Set(h.sourceIds.concat(source.id))],
                          });
                          if (source.feedUrl && !store.pref('remote-source:' + source.id, false))
                            store.enqueue('subscribeSource', {
                              sourceId: source.id,
                              url: source.feedUrl,
                              title: source.title,
                            });
                          store.enqueue('hubMembership', {
                            hubId: h.id,
                            sourceId: source.id,
                            title: h.title,
                            action: 'add',
                          });
                        });
                        close();
                        bump();
                        toast(tr('已加入兴趣点', 'Added to hub'));
                      }}
                    />
                  ))}
                </Panel>,
              )
            }
          />
          <Line
            label={
              source.muteFromAll
                ? tr('重新显示 ', 'Show again · ') + source.title
                : tr(
                    '在今天和全部中隐藏 ' + source.title,
                    'Hide ' + source.title + ' from Today and All',
                  )
            }
            action={() => {
              store.save('muted:' + source.id, !source.muteFromAll);
              store.put('sources', { ...source, muteFromAll: !source.muteFromAll });
              close();
              bump();
            }}
          />
        </>
      )}
    </Panel>
  );
}
export default function Detail() {
  const { id, block } = useLocalSearchParams<{ id: string; block?: string }>();
  const { c, change, show, episode, bump, toast, close, revision, tr } = useUI();
  const item = React.useMemo(() => store.get(id), [id, revision]);
  const [hidden, hide] = useState(false);
  const [resolution, resolve] = useState<{ id: string; position: number }>();
  useEffect(() => {
    if (!item) return;
    if (!item.isRead) store.change(item.id, 'isRead', true);
    bump();
    if (item.remoteId && bridge())
      void bridge()!
        .detail(item)
        .then(bump)
        .catch(() => toast(tr('正在读取本机缓存', 'Opening local cache')));
    const p = store.progress(item.id);
    if (p?.conflict)
      show(
        <Panel title={tr('两台设备的进度不同', 'Playback differs between devices')}>
          {[p, p.conflict].map((v, n) => (
            <Line
              key={n}
              label={
                (n ? tr('另一设备', 'Other device') : tr('当前记录', 'Current position')) +
                ' · ' +
                clock(v.positionSec)
              }
              action={() => {
                session(item)(v.positionSec, v.durationSec, true);
                resolve({ id: item.id, position: v.positionSec });
                bump();
                close();
              }}
            />
          ))}
        </Panel>,
      );
  }, [id]);
  const back = () => (router.canGoBack() ? router.back() : router.replace('/'));
  if (!item)
    return (
      <Screen>
        <Btn label={tr('来源未同步 · 返回', 'Source unavailable · Go back')} action={back} />
      </Screen>
    );
  return (
    <Screen>
      {!hidden && (
        <Row style={{ minHeight: 48, borderBottomColor: c.line, borderBottomWidth: 1 }}>
          <Btn label={tr('返回', 'Back')} icon={ArrowLeft} action={back} />
          <T flex size={14} lines={1} bold>
            {item.sourceTitle || item.platform || 'Meridian'}
          </T>
          {episode?.id !== id && <AudioPill />}
          <Btn
            icon={Star}
            label={tr('星标', 'Star')}
            active={!!item.isStarred}
            action={() => change(item, 'isStarred', !item.isStarred)}
          />
          <Btn
            icon={MoreHorizontal}
            label={tr('更多', 'More')}
            action={() => show(<Menu item={item} />)}
          />
        </Row>
      )}
      {item.medium === 'video' ? (
        <Video
          key={item.id + ':' + (resolution?.position ?? 'initial')}
          item={item}
          resolvedStart={resolution?.id === item.id ? resolution.position : undefined}
        />
      ) : item.medium === 'audio' ? (
        <Podcast item={item} />
      ) : (
        <Reader item={item} hide={hide} initial={block ? Number(block) : -1} />
      )}
    </Screen>
  );
}
