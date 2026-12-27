import { parseStrictPublicHttpsUrl } from '../../src/shared/url-policy';
import { hubTitle } from '../src/library';
import React, { useState, useEffect, useRef } from 'react';
import { BackHandler, Linking, Platform, Share } from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  withSequence,
  withSpring,
} from 'react-native-reanimated';
import { SPRING_POP } from '../src/motion';
import { hapticLight } from '../src/haptics';
import { scheduleOnRN } from 'react-native-worklets';
import { router, Stack, useIsFocused, useLocalSearchParams } from 'expo-router';
import { FontIcon, ArrowLeft, Star, StarOutline, MoreHorizontal } from '../src/components/icons';
import { store, bridge, session } from '../src/runtime';
import { content, type Item, type Source, type Hub, clock } from '../src/model';
import {
  Btn,
  Line,
  Row,
  Screen,
  T,
  Panel,
  AudioPill,
  SourceAvatar,
  useUI,
  EdgeBack,
  styles,
} from '../src/components/ui';
import { Reader } from '../src/components/Reader';
import { Video, Podcast } from '../src/components/Media';
import { Appearance } from '../src/components/Assistant';
import { CircularRevealViewport, CompletionButton } from '../src/components/interactions';
export function Menu({ item }: { item: Item }) {
  const { show, close, change, bump, toast, tr, reduce, revision } = useUI();
  const current = store.get(item.id) ?? item;
  const source = store.all<Source>('sources').find((s) => s.id === current.sourceId);
  const queued = current.desktopQueueState === 'queued';
  const [finishingDone, setFinishingDone] = useState(false);
  const finishTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (finishTimer.current) clearTimeout(finishTimer.current);
  }, []);
  const finish = () => {
    if (reduce) {
      change(current, 'desktopQueueState', 'completed');
      close();
      return;
    }
    setFinishingDone(true);
    if (finishTimer.current) clearTimeout(finishTimer.current);
    finishTimer.current = setTimeout(() => {
      finishTimer.current = null;
      setFinishingDone(false);
      close();
    }, 620);
    change(current, 'desktopQueueState', 'completed');
  };
  return (
    <Panel title={tr('条目操作', 'Item actions')}>
      {!!parseStrictPublicHttpsUrl(current.url) && (
        <Line
          icon="open-in-new"
          label={tr('打开原网页', 'Open original page')}
          action={() => Linking.openURL(current.url)}
        />
      )}
      <Line
        icon="clock-outline"
        label={
          queued
            ? tr('移出稍后再看', 'Remove from Read Later')
            : current.desktopQueueState === 'completed'
              ? tr('重新加入', 'Re-add')
              : tr('稍后再看', 'Read Later')
        }
        action={() => {
          close();
          change(current, 'desktopQueueState', queued ? 'none' : 'queued');
        }}
      />
      {current.desktopQueueState === 'completed' && (
        <Line
          icon="clock-remove-outline"
          label={tr('移出稍后再看', 'Remove from Read Later')}
          action={() => {
            close();
            change(current, 'desktopQueueState', 'none');
          }}
        />
      )}
      {(queued || finishingDone) && (
        <CompletionButton
          label={tr('标记已看', 'Mark Done')}
          action={finish}
          completed={!queued || finishingDone}
          resetAfter={false}
        />
      )}
      <Line
        icon="share-variant-outline"
        label={tr('分享 Markdown', 'Share Markdown')}
        action={() =>
          Share.share({ message: '# ' + item.title + '\n\n' + content(item) + '\n\n' + item.url })
        }
      />
      <Line
        icon="format-size"
        label={tr('阅读外观', 'Reading appearance')}
        action={() => show(<Appearance />)}
      />
      {source && (
        <>
          <T bold>{tr('来源操作', 'Source actions')}</T>
          <Line
            icon="layers-plus"
            label={tr('将 ' + source.title + ' 加入兴趣点', 'Add ' + source.title + ' to a hub')}
            action={() =>
              show(
                <Panel title={tr('选择兴趣点', 'Choose a hub')}>
                  {store.all<Hub>('hubs').map((h) => (
                    <Line
                      key={h.id}
                      icon="layers-outline"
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
            icon={source.muteFromAll ? 'eye-outline' : 'eye-off-outline'}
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
  return <ItemDetail key={id} id={id} block={block} />;
}
function ItemDetail({ id, block }: { id: string; block?: string }) {
  const { c, change, show, episode, bump, toast, close, revision, tr, reduce, routeOrigin, sheet } = useUI();
  const item = React.useMemo(() => store.get(id), [id, revision]);
  const [hidden, hide] = useState(false);
  const [pdfPage, turn] = useState(0);
  const [finishingDoneId, setFinishingDoneId] = useState<string | null>(null);
  const finishDoneTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const backGestureEnabled = pdfPage === 0;
  const routeProgress = useSharedValue(reduce ? 1 : 0);
  const backStarted = useRef(false);
  const backFallback = useRef<ReturnType<typeof setTimeout> | null>(null);
  const focused = useIsFocused();
  const reading = item?.medium !== 'audio' && item?.medium !== 'video';
  const paper = item ? ['paper', 'document'].includes(item.medium) : false;
  const concealed = reading && !pdfPage && hidden;
  const header = useAnimatedStyle(() => ({
    opacity: reduce ? Number(!concealed) : withTiming(concealed ? 0 : 1, { duration: 150 }),
    transform: [
      {
        translateY: reduce
          ? 0
          : withTiming(concealed ? -styles.header.minHeight : 0, { duration: 180 }),
      },
    ],
  }));
  const scale = useSharedValue(1);
  const star = useAnimatedStyle(() => ({ transform: [{ scale: reduce ? 1 : scale.value }] }));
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
              icon="history"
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
  useEffect(() => {
    routeProgress.value = reduce ? 1 : withTiming(1, { duration: 320, easing: Easing.bezier(0.22, 1, 0.36, 1) });
  }, [reduce]);
  useEffect(() => () => {
    if (finishDoneTimer.current) clearTimeout(finishDoneTimer.current);
    if (backFallback.current) clearTimeout(backFallback.current);
  }, []);
  const navigateBack = () => {
    if (backFallback.current) {
      clearTimeout(backFallback.current);
      backFallback.current = null;
    }
    backStarted.current = false;
    router.canGoBack() ? router.back() : router.replace('/');
  };
  const back = () => {
    if (backStarted.current) return;
    backStarted.current = true;
    if (reduce) {
      navigateBack();
      return;
    }
    if (backFallback.current) clearTimeout(backFallback.current);
    backFallback.current = setTimeout(() => {
      backFallback.current = null;
      navigateBack();
    }, 260);
    routeProgress.value = withTiming(0, { duration: 220, easing: Easing.bezier(0.22, 1, 0.36, 1) }, (finished) => {
      if (finished === false || finished) scheduleOnRN(navigateBack);
    });
  };
  useEffect(() => {
    if (!focused || !backGestureEnabled || !!sheet) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      back();
      return true;
    });
    return () => subscription.remove();
  }, [focused, backGestureEnabled, sheet, reduce]);
  if (!item)
    return (
      <Screen>
        <Btn label={tr('来源未同步 · 返回', 'Source unavailable · Go back')} action={back} />
      </Screen>
    );
  return (
    <CircularRevealViewport active origin={routeOrigin ?? { x: 180, y: 640 }} progress={routeProgress} rimColor={c.primary}>
    <Screen>
      <Stack.Screen options={{ gestureEnabled: backGestureEnabled }} />
      <EdgeBack enabled={backGestureEnabled} excludeBottom={132} back={back}>
        <Animated.View
          pointerEvents="none"
          accessibilityElementsHidden={concealed}
          importantForAccessibility={concealed ? 'no-hide-descendants' : 'auto'}
          style={[
            { backgroundColor: c.canvas },
            reading && { position: 'absolute', top: 0, left: 0, right: 0, zIndex: 20 },
            header,
          ]}
        >
          <Row style={{ ...styles.header, gap: 4 }}>
            <SourceAvatar item={item} />
            <T flex size={13} lines={1} color={c.sub}>
              {item.sourceTitle || item.platform || 'Meridian'}
            </T>
          </Row>
        </Animated.View>
        {item.medium === 'video' ? (
          <Video
            key={item.id + ':' + (resolution?.position ?? 'initial')}
            item={item}
            resolvedStart={resolution?.id === item.id ? resolution.position : undefined}
            onBack={back}
            onOpenMenu={() => show(<Menu item={item} />)}
          />
        ) : item.medium === 'audio' ? (
          <Podcast item={item} onBack={back} onOpenMenu={() => show(<Menu item={item} />)} />
        ) : (
          <Reader
            page={pdfPage}
            turn={turn}
            item={item}
            hide={hide}
            hidden={concealed}
            initial={block ? Number(block) : -1}
            onBack={back}
            onOpenMenu={() => show(<Menu item={item} />)}
          />
        )}
      </EdgeBack>
    </Screen>
    </CircularRevealViewport>
  );
}
