import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import type { ExportedConfig } from 'expo/config-plugins';
import { all, get, mount } from './motionHarness';
import config from '../app.config';
import withMeridian from '../plugins/withMeridian';
import { nextArticleLabels, translator } from '../src/i18n';
import { readerScript } from '../src/readerDocument';
import { type Item, nextReaderItem, prevReaderItem, readerEvent } from '../src/model';
import {
  rubberBand,
  resolveCardSwipe,
  resolveSheetGesture,
  resolveEdgeSwipeBack,
  resolveMiniPlayerSwipe,
  resolveRootTabSwipe,
  resolvePullNext,
  NEXT_ARTICLE_PULL_PX,
  CARD_TRAY_WIDTH,
  CARD_READ_THRESHOLD,
  CARD_STAR_COMMIT_THRESHOLD,
  SPRING_PRESS,
  SPRING_SNAPPY,
  SPRING_SHEET,
  SPRING_POP,
  resolveSnapTimelineIndex,
  resolveTimelineDashOffset,
  resolveWheelSnapIndex,
  circularRevealRadius,
  circularRevealViewportGeometry,
  triageProgress,
} from '../src/motion';

test('spring presets and symmetric, bounded edge resistance', () => {
  assert.deepEqual(
    [SPRING_PRESS, SPRING_SNAPPY, SPRING_SHEET, SPRING_POP].map((s) => [
      s.stiffness,
      s.damping,
      s.mass,
    ]),
    [
      [520, 34, 0.7],
      [380, 30, 0.85],
      [340, 33, 0.9],
      [460, 18, 0.75],
    ],
  );
  assert.equal(rubberBand(0, 84), 0);
  assert.equal(rubberBand(100, 0), 0);
  assert.equal(rubberBand(100, 100, 1), 50);
  assert.equal(rubberBand(100, 34), 17);
  assert.equal(rubberBand(-48, 84), -rubberBand(48, 84));
  assert.ok(rubberBand(48, 84) < rubberBand(96, 84));
  assert.ok(rubberBand(1e6, 84) < 84);
});

test('card distance and flick decisions use drag-relative deltas', () => {
  assert.deepEqual(
    [CARD_TRAY_WIDTH, CARD_READ_THRESHOLD, CARD_STAR_COMMIT_THRESHOLD],
    [234, 76, 196],
  );
  const cases: [number, number, boolean, ReturnType<typeof resolveCardSwipe>][] = [
    [0, 0, false, 'close'],
    [75, 0, false, 'close'],
    [76, 0, false, 'toggleRead'],
    [34, 1000, false, 'close'],
    [35, 620, false, 'close'],
    [35, 621, false, 'toggleRead'],
    [-28, -600, false, 'close'],
    [-29, -500, false, 'close'],
    [-29, -501, false, 'openTray'],
    [-55, 0, false, 'close'],
    [-56, 0, false, 'openTray'],
    [-195, 0, false, 'openTray'],
    [-196, 0, false, 'toggleStar'],
    [-96, -1200, false, 'openTray'],
    [-97, -980, false, 'openTray'],
    [-97, -981, false, 'toggleStar'],
    [100, 0, true, 'close'],
    [37, -1200, true, 'close'],
    [-80, 381, true, 'close'],
    [-72, 0, true, 'openTray'],
    [-73, 0, true, 'toggleStar'],
    [-24, -1100, true, 'close'],
    [-25, 0, true, 'openTray'],
    [0, -1101, true, 'toggleStar'],
  ];
  for (const [x, v, open, result] of cases)
    assert.equal(resolveCardSwipe(x, v, open), result, JSON.stringify({ x, v, open }));
});

test('sheet detents, flicks, dismissal floor and ceiling', () => {
  const half = (dy: number, vy = 0, tall = false, height = 500) =>
    resolveSheetGesture('half', tall, dy, vy, height);
  assert.equal(half(-52), 'stay');
  assert.equal(half(-53), 'expand');
  assert.equal(half(-20, -800), 'stay');
  assert.equal(half(-21, -520), 'stay');
  assert.equal(half(-21, -521), 'expand');
  assert.equal(half(-80, 0, true), 'stay');
  assert.equal(half(64, 0, true), 'stay');
  assert.equal(half(65, 0, true), 'collapse');
  assert.equal(half(24, 1500, true), 'stay');
  assert.equal(half(25, 560, true), 'stay');
  assert.equal(half(25, 561, true), 'collapse');
  assert.equal(half(65, 1450, true), 'collapse');
  assert.equal(half(65, 1451, true), 'dismiss');
  assert.equal(half(260, 0, true), 'collapse');
  assert.equal(half(261, 0, true), 'dismiss');
  assert.equal(half(220, 0, true, 300), 'collapse');
  assert.equal(half(221, 0, true, 300), 'dismiss');
  assert.equal(half(130), 'stay');
  assert.equal(half(131), 'dismiss');
  for (const mode of ['auto', 'full'] as const) {
    assert.equal(resolveSheetGesture(mode, false, -100, -900, 400), 'stay');
    assert.equal(resolveSheetGesture(mode, false, 72, 0, 180), 'stay');
    assert.equal(resolveSheetGesture(mode, false, 73, 0, 180), 'dismiss');
    assert.equal(resolveSheetGesture(mode, true, 136, 0, 800), 'stay');
    assert.equal(resolveSheetGesture(mode, true, 137, 0, 800), 'dismiss');
    assert.equal(resolveSheetGesture(mode, true, 28, 800, 800), 'stay');
    assert.equal(resolveSheetGesture(mode, true, 29, 680, 800), 'stay');
    assert.equal(resolveSheetGesture(mode, true, 29, 681, 800), 'dismiss');
  }
});

test('edge back respects screen width and requires rightward intent', () => {
  for (const [x, v, w, expected] of [
    [92, 0, 320, false],
    [93, 0, 320, true],
    [112, 0, 800, false],
    [113, 0, 800, true],
    [40, 800, 400, false],
    [41, 560, 400, false],
    [41, 561, 400, true],
    [-70, -800, 400, false],
  ] as const)
    assert.equal(resolveEdgeSwipeBack(x, v, w), expected);
});

test('player only expands on intentional upward motion', () => {
  assert.equal(resolveMiniPlayerSwipe(-26, 0), 'stay');
  assert.equal(resolveMiniPlayerSwipe(-27, 0), 'expand');
  assert.equal(resolveMiniPlayerSwipe(-10, -500), 'stay');
  assert.equal(resolveMiniPlayerSwipe(-11, -400), 'stay');
  assert.equal(resolveMiniPlayerSwipe(-11, -401), 'expand');
  assert.equal(resolveMiniPlayerSwipe(80, 500), 'stay');
});

test('root swipes advance one tab, clamp at either end and ignore small movements', () => {
  for (const sign of [-1, 1]) {
    assert.equal(resolveRootTabSwipe(sign * 64, 0, 1), 1);
    assert.equal(resolveRootTabSwipe(sign * 65, 0, 1), 1 - sign);
    assert.equal(resolveRootTabSwipe(sign * 28, sign * 900, 1), 1);
    assert.equal(resolveRootTabSwipe(sign * 29, sign * 540, 1), 1);
    assert.equal(resolveRootTabSwipe(sign * 29, sign * 541, 1), 1 - sign);
  }
  assert.equal(resolveRootTabSwipe(150, 0, 0), 0);
  assert.equal(resolveRootTabSwipe(-150, 0, 3), 3);
  assert.equal(resolveRootTabSwipe(-150, 0, 1, 2), 1);
});

test('pull distance and reader messages are bounded and document scoped', () => {
  assert.equal(NEXT_ARTICLE_PULL_PX, 68);
  for (const y of [-12, 0, 67.99, NaN]) assert.equal(resolvePullNext(y), false);
  assert.ok(resolvePullNext(68) && resolvePullNext(120));
  const event = (kind: string, y?: unknown, token = 'doc') =>
    readerEvent(JSON.stringify({ kind, y, token, id: 'untrusted' }), 'doc', 0);
  for (const y of [0, 0.5, 1]) assert.deepEqual(event('progress', y), { kind: 'progress', y });
  for (const y of [-0.1, 1.01, Infinity, null, undefined, '0.5', false])
    assert.equal(event('progress', y), undefined);
  assert.deepEqual(event('next'), { kind: 'next' });
  for (const kind of ['progress', 'next']) assert.equal(event(kind, 0, 'old'), undefined);
});

test('v0.6 interaction physics stays deterministic at bounds and reduced-motion inputs', () => {
  assert.equal(resolveSnapTimelineIndex(-10, 72, 4), 0);
  assert.equal(resolveSnapTimelineIndex(108, 72, 4), 2);
  assert.equal(resolveSnapTimelineIndex(999, 72, 4), 3);
  assert.equal(resolveTimelineDashOffset(220, 0), 220);
  assert.equal(resolveTimelineDashOffset(220, 0.5), 110);
  assert.equal(resolveTimelineDashOffset(220, 2), 0);
  assert.equal(resolveWheelSnapIndex(0, 0, 44, 8), 0);
  assert.equal(resolveWheelSnapIndex(44, 600, 44, 8), 3);
  assert.equal(resolveWheelSnapIndex(44 * 7, 900, 44, 8), 7);
  assert.equal(triageProgress(2, 4), 0.5);
  assert.equal(triageProgress(20, 4), 1);
  assert.equal(triageProgress(-2, 4), 0);
  assert.equal(circularRevealRadius(100, 200, 0, 0), Math.hypot(100, 200));
  assert.equal(circularRevealRadius(100, 200, 50, 100), Math.hypot(50, 100));
});

test('finger-origin reveal geometry keeps screen coordinates stationary at arbitrary scales', () => {
  for (const [w, h, ox, oy] of [[375, 812, 34, 710], [430, 932, 214, 466], [800, 1280, 760, 110]] as const) {
    for (const p of [0, 0.17, 0.5, 0.91, 1]) {
      const geometry = circularRevealViewportGeometry(w, h, ox, oy, p);
      assert.equal(geometry.radius, geometry.rMax * geometry.scale);
      for (const point of [[0, 0], [ox, oy], [w, h], [w * 0.37, h * 0.62]]) {
        const mapped = geometry.map(point[0], point[1]);
        assert.ok(Math.abs(mapped.x - point[0]) < 1e-9);
        assert.ok(Math.abs(mapped.y - point[1]) < 1e-9);
      }
    }
  }
});

test('reader dock navigates in both directions over the same ordered queue', () => {
  const sources = [{ id: 's', title: 'Source', muteFromAll: false } as any];
  const items = [item('a'), item('b'), item('c')].map((entry, index) => ({
    ...entry,
    sourceId: 's',
    publishedAt: `2026-12-0${3 - index}`,
  }));
  assert.equal(nextReaderItem(items[1], items, sources)?.id, 'c');
  assert.equal(prevReaderItem(items[1], items, sources)?.id, 'a');
  assert.equal(prevReaderItem(items[0], items, sources), undefined);
});

function item(id: string, medium: Item['medium'] = 'article'): Item {
  return {
    id,
    title: id,
    sourceId: id,
    url: '',
    publishedAt: '2026-12-0' + id,
    medium,
    revision: 1,
    summaryText: '',
  };
}

test('card swipes use the last release before RN catches up, and respect external tray closure', () => {
  const actions: string[] = [];
  const card = mount('src/components/Stream', 'Card', {
    item: item('1'),
    change: (_: Item, key: string) => actions.push(key),
  });
  const tray = {
    leftEdge: 24,
    setOpenTrayId: () => actions.push('open'),
    closeTrays: () => actions.push('close'),
  };
  const render = (openTrayId?: string) =>
    get(card.render({ item: item('1'), tray: { ...tray, openTrayId } }), 'GestureDetector').gesture;
  let pan = render();
  function swipe(translationX: number) {
    pan.start();
    pan.update({ translationX });
    pan.end({ translationX, velocityX: 0 }, true);
  }
  swipe(-80);
  swipe(110);
  assert.deepEqual(actions, []);
  card.flush();
  assert.deepEqual(actions.splice(0), ['open', 'close']);

  // Another card opens mid-drag. Only the following swipe should toggle read.
  pan = render('1');
  pan.start();
  pan = render('2');
  pan.end({ translationX: 110, velocityX: 0 }, true);
  card.flush();
  assert.deepEqual(actions.splice(0), ['close']);

  // A list scroll closes the tray between gestures.
  render('1');
  pan = render();
  swipe(110);
  card.flush();
  assert.deepEqual(actions, ['close', 'isRead']);
});

test('rapid card swipes and queue presses toggle the latest stored value before rerender', () => {
  const initial: Item = {
    ...item('1'),
    isRead: false,
    isStarred: false,
    desktopQueueState: 'none',
  };
  const changes: [string, string | boolean][] = [];
  const state = {
    item: initial,
    change(current: Item, key: string, value: string | boolean) {
      assert.deepEqual(current, state.item, 'undo needs the latest item');
      changes.push([key, value]);
      state.item = { ...current, [key]: value };
    },
  };
  const card = mount('src/components/Stream', 'Card', state);
  const tray = { leftEdge: 24, closeTrays: () => {} };
  const { gesture: pan } = get(card.render({ item: initial, tray }), 'GestureDetector');
  for (const translationX of [110, 110, -210, -210]) {
    pan.start();
    pan.update({ translationX });
    pan.end({ translationX, velocityX: 0 }, true);
  }
  card.flush();
  const open = card.render({ item: initial, tray: { ...tray, openTrayId: initial.id } });
  const queue = all(open, 'ScalePressable').find((b) => b.accessibilityLabel === 'Later');
  assert.ok(queue);
  queue.onPress();
  queue.onPress();
  assert.deepEqual(changes, [
    ['isRead', true],
    ['isRead', false],
    ['isStarred', true],
    ['isStarred', false],
    ['desktopQueueState', 'queued'],
    ['desktopQueueState', 'none'],
  ]);
});

test('provider keeps the sheet in-window and restores background accessibility after close', () => {
  const provider = mount('src/components/ui', 'Provider');
  for (const sheet of [null, 'content', null]) {
    provider.ui.sheet = sheet;
    const tree = provider.render({ children: 'navigation' });
    const [background, portal] = all(tree, 'View');
    assert.equal(background.children, 'navigation');
    assert.equal(background.accessibilityElementsHidden, !!sheet);
    assert.equal(background.importantForAccessibility, sheet ? 'no-hide-descendants' : 'auto');
    assert.equal(all(tree, 'Modal').length, 0);
    if (sheet) {
      assert.equal(portal.accessibilityViewIsModal, true);
      assert.equal(portal.importantForAccessibility, 'yes');
      assert.equal(portal.style[0].position, 'absolute');
      assert.equal(portal.style[1].zIndex, 1000);
      assert.equal(portal.style[1].elevation, 1000);
      assert.equal(portal.children.type, 'SheetSurface');
    } else assert.equal(portal, undefined);
  }
});

test('Gorhom sheets use safe detents, dynamic menus and hardware back only while mounted', () => {
  for (const mode of ['auto', 'half', 'full']) {
    let closes = 0;
    const sheet = mount('src/components/ui', 'SheetSurface', {
      top: 40,
      mode,
      tall: mode === 'full',
      close: () => closes++,
    });
    const panel = get(sheet.render(), 'BottomSheet');
    assert.equal(panel.topInset, 40);
    assert.equal(panel.enablePanDownToClose, true);
    assert.equal(panel.enableDynamicSizing, mode === 'auto');
    assert.equal(panel.index, mode === 'full' ? 1 : 0);
    if (mode !== 'auto') assert.deepEqual(Array.from(panel.snapPoints), ['58%', '92%']);
    assert.equal(panel.maxDynamicContentSize, 960 * 0.92);
    assert.equal(panel.backgroundStyle.borderTopLeftRadius, 28);
    assert.equal(sheet.backHandlers.size, 1);
    assert.equal([...sheet.backHandlers][0](), true);
    assert.equal(closes, 1);
    sheet.unmount();
    assert.equal(sheet.backHandlers.size, 0);
  }
});
test('sheet drag state and header buttons update the same detent with and without motion', () => {
  for (const reduce of [true, false]) {
    let tall = false;
    const options = { mode: 'half', reduce, expand: (next: boolean) => (tall = next) };
    const sheet = mount('src/components/ui', 'SheetSurface', options);
    const header = mount('src/components/ui', 'SheetHeader', options);
    const panel = get(sheet.render(), 'BottomSheet');
    assert.equal(panel.overrideReduceMotion, reduce ? 'always' : 'system');
    panel.onChange(1);
    assert.equal(tall, true);
    header.ui.tall = tall;
    const tree = header.render();
    assert.equal(all(tree, 'View').find((v) => v.pointerEvents === 'none')?.style.left, '50%');
    get(tree, 'IconButton').onPress();
    assert.equal(tall, false);
    panel.onChange(1);
    panel.onChange(0);
    assert.equal(tall, false);
  }
});

test('bottom tabs and segments deliver 0 → 1 → 0 within and across scrubs before rerender', () => {
  const home = mount('app/index', 'Home');
  const bar = mount('src/components/ui', 'SegmentedBar');
  const keys: string[] = [];
  const segments = bar.render({
    items: [
      { key: 'first', label: 'First' },
      { key: 'second', label: 'Second' },
    ],
    activeKey: 'first',
    onSelect: (key: string) => keys.push(key),
  });
  for (const parent of [home.render(), segments]) {
    const props = get(parent, 'ScrubTrack');
    const track = mount('src/components/ui', 'ScrubTrack');
    const emitted: number[] = [];
    const detector = get(
      track.render({
        ...props,
        onSelect: (i: number) => {
          emitted.push(i);
          props.onSelect(i);
        },
      }),
      'GestureDetector',
    );
    detector.children.props.onLayout({ nativeEvent: { layout: { width: props.count * 100 } } });
    function scrub(...positions: number[]) {
      detector.gesture.start?.();
      for (const x of positions) detector.gesture.update({ x });
      detector.gesture.end?.({}, true);
    }
    scrub(50, 105, 150, 99, 10);
    assert.deepEqual(emitted, []);
    track.flush();
    assert.deepEqual(emitted.splice(0), [1, 0]);
    scrub(105, 150);
    scrub(99, 10);
    track.flush();
    assert.deepEqual(emitted, [1, 0]);
  }
  assert.equal(get(home.render(), 'ScrubTrack').activeIndex, 1);
  assert.deepEqual(keys, ['second', 'first', 'second', 'first']);
});

test('scrubbing 今天 → 论文 then immediately to arXiv selects index 3 in both lists', () => {
  const bar = mount('src/components/ui', 'SegmentedBar');
  const track = mount('src/components/ui', 'ScrubTrack');
  const selected: string[] = [];
  const render = (keys: string[]) => {
    const segments = bar.render({
      items: keys.map((key) => ({ key, label: key })),
      activeKey: keys[0],
      onSelect: (key: string) => selected.push(key),
    });
    const props = get(segments, 'ScrubTrack');
    assert.equal(props.activeIndex, 0);
    return get(track.render(props), 'GestureDetector');
  };

  const views = render(['今天', '全部', '视频', '论文']);
  views.children.props.onLayout({ nativeEvent: { layout: { width: 400 } } });
  views.gesture.update({ x: 350 });
  track.flush();
  assert.deepEqual(selected, ['论文']);

  // Reuse the track so a Stream remount cannot mask stale index state.
  const venues = render(['全部', 'OSDI', 'NSDI', 'arXiv']);
  venues.gesture.update({ x: 350 });
  track.flush();
  assert.deepEqual(selected, ['论文', 'arXiv']);
});

test('a selection change outside a scrub updates the next starting index', () => {
  const track = mount('src/components/ui', 'ScrubTrack');
  const emitted: number[] = [];
  const onSelect = (i: number) => emitted.push(i);
  const render = (activeIndex: number) =>
    get(track.render({ count: 2, activeIndex, onSelect }), 'GestureDetector');
  render(0).children.props.onLayout({ nativeEvent: { layout: { width: 200 } } });
  const { gesture } = render(1);
  gesture.start?.();
  gesture.update({ x: 50 });
  track.flush();
  assert.deepEqual(emitted, [0]);
});

test('icon buttons provide 48dp targets and filled stars without hiding action labels', () => {
  const back = mount('src/components/ui', 'Back').render({ label: 'Library' });
  const header = get(back, 'Row').style;
  assert.equal(header.borderBottomWidth, undefined);
  for (const starred of [false, true]) {
    const detail = mount('app/detail', 'ItemDetail', {
      item: { ...item('1'), isStarred: starred },
      styles: { header },
    }).render({ id: '1' });
    assert.equal(all(detail, 'Btn').some((b) => b.label === (starred ? 'Unstar' : 'Star')), false);
    for (const button of [...all(back, 'Btn'), ...all(detail, 'Btn')]) {
      const icon = get(mount('src/components/ui', 'Btn').render(button), 'IconButton');
      assert.equal(icon.accessibilityLabel, button.label);
      assert.ok(icon.style.height >= 48 && icon.style.width >= 48);
    }
  }
  const cta = get(
    mount('src/components/ui', 'Btn').render({
      label: 'Connect',
      icon: 'Laptop',
      hero: true,
      solid: true,
    }),
    'Button',
  );
  assert.equal(cta.children, 'Connect');
  assert.equal(cta.icon({ size: 20, color: 'blue' }).type, 'Laptop');
  assert.equal(cta.contentStyle.minHeight, 52);
});
test('full left swipe honors live desktop preference before a React refresh', () => {
  const preferences = { leftSwipeAction: 'star' };
  const changes: string[] = [];
  const card = mount('src/components/Stream', 'Card', {
    item: item('1'),
    preferences,
    change: (_: Item, key: string) => changes.push(key),
  });
  const { gesture } = get(
    card.render({ item: item('1'), tray: { leftEdge: 24, closeTrays: () => {} } }),
    'GestureDetector',
  );
  const swipe = () => {
    gesture.start();
    gesture.end({ translationX: -225, velocityX: 0 }, true);
    card.flush();
  };
  swipe();
  preferences.leftSwipeAction = 'desktop';
  swipe();
  assert.deepEqual(changes, ['isStarred', 'desktopQueueState']);
});
test('settings gear opens its own route and swipe choice persists', () => {
  const paths: string[] = [];
  const gear = get(
    mount('src/components/ui', 'SettingsButton', {
      push: (path: string) => paths.push(path),
    }).render(),
    'Btn',
  );
  assert.equal(gear.label, 'Settings');
  assert.equal(
    get(mount('src/components/ui', 'SettingsButton', { tr: translator('zh-CN') }).render(), 'Btn')
      .label,
    '设置',
  );
  gear.action();
  assert.deepEqual(paths, ['/settings']);
  const preferences: Record<string, string> = {};
  const settings = mount('src/components/Manage', 'Settings', {
    preferences,
    pref: (k: string, v: string) => (preferences[k] = v),
  });
  const choice = () =>
    all(settings.render(), 'Choice').find((v) => v.icon === 'gesture-swipe-left')!;
  assert.equal(choice().current, 0);
  choice().select(1);
  assert.equal(preferences.leftSwipeAction, 'desktop');
  assert.equal(choice().current, 1);
});
test('bottom thumb deck exposes all media and settings without a top action rail', () => {
  const stream = mount('src/components/Stream', 'Stream', { reduce: true });
  const render = () => stream.render({ items: [], sources: [] });
  const home = render();
  get(home, 'BottomThumbDeck');
  assert.equal(all(home, 'ChipRail').length, 0);
  assert.equal(all(home, 'FAB').length, 0);
});
test('avatar and long press select, public HTTPS thumbnails only', () => {
  let verified: string | undefined;
  const card = mount('src/components/Stream', 'Card', {
    useSafeThumbnail: (url: string) =>
      url === 'https://example.com/story.png' ? verified : undefined,
  });
  const selected: string[] = [];
  const render = (url: string) =>
    card.render({
      item: { ...item('1'), thumbnailUrl: url },
      tray: { closeTrays: () => {} },
      toggle: (id: string) => selected.push(id),
    });
  const tree = render('https://example.com/story.png');
  all(tree, 'ScalePressable')
    .find((b) => b.accessibilityLabel === 'Select item')!
    .onPress();
  get(tree, 'Pressable').onLongPress();
  assert.deepEqual(selected, ['1', '1']);
  assert.equal(all(tree, 'Image').length, 0);
  verified = 'data:image/png;base64,AAAA';
  const image = get(render('https://example.com/story.png'), 'Image');
  assert.equal(image.source.uri, verified);
  assert.equal(image.style.width, 76);
  assert.equal(all(render('https://127.0.0.1/a'), 'Image').length, 0);
});
test('stack back is edge-only and both gesture paths yield to Original PDF until exit', () => {
  const nav = mount('app/_layout', 'Navigation');
  const { screenOptions } = get(nav.render(), 'Stack');
  assert.equal(screenOptions.gestureEnabled, true);
  assert.equal(screenOptions.fullScreenGestureEnabled, false);
  const detail = mount('app/detail', 'ItemDetail', { item: item('1', 'paper') });
  const render = () => detail.render({ id: '1' });
  for (const page of [0, 1, 8, 0]) {
    get(render(), 'Reader').turn(page);
    const tree = render();
    assert.equal(get(tree, 'Stack.Screen').options.gestureEnabled, page === 0);
    assert.equal(get(tree, 'EdgeBack').enabled, page === 0);
  }
});

test('video paging follows focus and keyboard hide/reopen for notes, seconds and the composer', () => {
  const video = mount('src/components/Media', 'Video');
  const clip = { ...item('1', 'video'), url: 'https://www.bilibili.com/video/BV1' };
  const render = () => video.render({ item: clip });
  const paging = () => get(render(), 'PagerView').scrollEnabled;
  const showKeyboard = () =>
    video.keyboard.keyboardDidShow({ endCoordinates: { height: 300, screenY: 700 } });
  const assistant = mount('src/components/Assistant', 'Assistant');
  const composer = get(assistant.render(get(render(), 'Assistant')), 'Field');
  const fields = all(render(), 'Field');
  assert.ok(fields.some((f) => f.placeholder === 'Local notes'));
  assert.ok(fields.some((f) => f.placeholder === 'Time (seconds)'));
  assert.equal(paging(), true);
  for (const field of [...fields, composer]) {
    field.onFocus();
    assert.equal(paging(), false, field.placeholder);
    field.onBlur();
    assert.equal(paging(), true, field.placeholder);
    field.onFocus();
    video.keyboard.keyboardDidHide();
    assert.equal(paging(), true, field.placeholder);
    showKeyboard();
    assert.equal(paging(), false, field.placeholder);
    field.onBlur();
    showKeyboard();
    assert.equal(paging(), true, field.placeholder);
  }
  // The next input can focus before the previous input's blur arrives.
  fields[0].onFocus();
  composer.onFocus();
  fields[0].onBlur();
  assert.equal(paging(), false);
  composer.onBlur();
  assert.equal(paging(), true);
});

test('assistant history respects reduced motion and the sheet composer still expands on focus', () => {
  for (const reduce of [true, false]) {
    let animated: boolean | undefined,
      expanded = false;
    const assistant = mount('src/components/Assistant', 'Assistant', {
      reduce,
      expand: (value: boolean) => (expanded = value),
    });
    const tree = assistant.render({ initial: { ids: ['1'], label: 'Item' } });
    const history = get(tree, 'ScrollView');
    history.ref.current = {
      scrollToEnd: (options: { animated: boolean }) => (animated = options.animated),
    };
    history.onContentSizeChange();
    assert.equal(animated, !reduce);
    get(tree, 'Field').onFocus();
    assert.ok(expanded);
  }
});

test('card media badges follow the selected language and keep PDF unchanged', () => {
  for (const language of ['zh-CN', 'en-US']) {
    const card = mount('src/components/Stream', 'Card', { language, tr: translator(language) });
    const labels = (medium: Item['medium']) =>
      all(card.render({ item: item('1', medium), tray: { leftEdge: 24 } }), 'Badge').map(
        (b) => b.children,
      );
    assert.deepEqual(labels('article'), []);
    assert.deepEqual(labels('video'), [language === 'zh-CN' ? '视频' : 'VIDEO']);
    assert.deepEqual(labels('audio'), [language === 'zh-CN' ? '音频' : 'AUDIO']);
    for (const medium of ['paper', 'document'] as const) assert.deepEqual(labels(medium), ['PDF']);
  }
});

test('next item follows publication order, honors muted sources and never wraps', () => {
  const sources = [{ id: '3', title: 'Muted', muteFromAll: true }];
  const first = item('4'),
    muted = item('3'),
    discovery = { ...item('2'), platform: 'discovery' },
    last = item('1');
  const items = [muted, last, discovery, first];
  const next = (i: Item) => nextReaderItem(i, items, sources);
  assert.equal(next(first), last);
  assert.equal(next(muted), discovery);
  assert.equal(next(discovery), last);
  assert.equal(next(last), undefined);
  assert.equal(next(item('5')), undefined);
  assert.deepEqual(
    items.map((i) => i.id),
    ['3', '1', '2', '4'],
  );
});

test('reader skips players between readable items and after the final document', () => {
  const article = item('6'),
    paper = item('4', 'paper'),
    document = item('2', 'document');
  const items = [
    article,
    item('5', 'audio'),
    paper,
    item('3', 'video'),
    document,
    item('1', 'audio'),
  ];
  for (const sources of [[], [{ id: '6', title: 'Muted', muteFromAll: true }]]) {
    assert.equal(nextReaderItem(article, items, sources), paper);
    assert.equal(nextReaderItem(paper, items, sources), document);
    assert.equal(nextReaderItem(document, items, sources), undefined);
  }
});

// Run the exact offline document script with synthetic DOM events, without a native runtime.
function documentEvents(reduce = false, locale = 'en-US') {
  const labels = nextArticleLabels(translator(locale));
  const hint = { textContent: labels.hint, dataset: { release: labels.release } };
  const footer = {
    style: { transform: '' },
    querySelector: (selector: string) => (selector === '[data-release]' ? hint : null),
  };
  const events: Record<string, (event?: unknown) => void> = {};
  const messages: { kind: string; y?: number; token: string }[] = [];
  const addEventListener = (name: string, fn: () => void) => {
    events[name] = fn;
  };
  const context = {
    addEventListener,
    document: {
      addEventListener,
      querySelectorAll: () => [{ offsetTop: 0, offsetHeight: 1000 }],
      getElementById: () => footer,
      documentElement: { scrollHeight: 1200 },
      fonts: { ready: { then: (fn: () => void) => fn() } },
    },
    innerHeight: 600,
    scrollY: 0,
    getSelection: () => '',
    window: {
      setReaderInset: (_inset: number) => {},
      ReactNativeWebView: { postMessage: (data: string) => messages.push(JSON.parse(data)) },
    },
  };
  runInNewContext(
    readerScript('doc', { index: -1, offsetRatio: 0, mode: '原文' }, reduce),
    context,
  );
  const target = (ancestor: string) => ({
    dataset: {},
    closest: (selectors: string) =>
      selectors.split(',').some((s) => s.trim() === ancestor) ? { dataset: { n: '0' } } : null,
  });
  const touch = (type: string, clientY: number, clientX = 0, ancestor = 'p') => {
    let prevented = false;
    events[type]({
      target: target(ancestor),
      touches: [{ clientX, clientY }],
      cancelable: true,
      preventDefault: () => (prevented = true),
    });
    return prevented;
  };
  const tap = (ancestor = '#next-article') => events.click({ target: target(ancestor) });
  return { context, events, touch, tap, messages, footer, hint };
}

test('prose pull requires the bottom, can be canceled and sends next once', () => {
  const { context, events, touch, tap, messages, footer, hint } = documentEvents();
  assert.equal(messages[0].y, 0);
  context.scrollY = 300;
  events.scroll();
  assert.equal(messages.find((e) => e.kind === 'progress' && e.y)?.y, 0.5);
  touch('touchstart', 240);
  touch('touchmove', 10);
  events.touchend();
  context.scrollY = 600;
  events.scroll();
  assert.equal(messages.filter((e) => e.kind === 'progress').at(-1)?.y, 1);
  touch('touchstart', 240);
  touch('touchmove', 172);
  assert.equal(hint.textContent, 'Release to read next');
  assert.ok(footer.style.transform);
  events.touchcancel();
  assert.equal(hint.textContent, 'Pull up or tap to read next');
  touch('touchstart', 240);
  touch('touchmove', 173);
  events.touchend();
  assert.equal(messages.filter((e) => e.kind === 'next').length, 0);
  touch('touchstart', 240);
  touch('touchmove', 172);
  events.touchend();
  tap();
  assert.deepEqual(
    messages.filter((e) => e.kind === 'next'),
    [{ kind: 'next', token: 'doc' }],
  );
});

test('horizontal scrollers, links and controls retain every move until the next touchstart', () => {
  for (const ancestor of ['pre', 'table', '.katex-display', 'a', 'button']) {
    const { context, events, touch, messages, footer, hint } = documentEvents();
    context.scrollY = 600;
    touch('touchstart', 250, 40, ancestor);
    assert.equal(touch('touchmove', 160, 40), false, ancestor);
    assert.equal(touch('touchmove', 70, 40), false, ancestor);
    assert.equal(footer.style.transform, '');
    assert.equal(hint.textContent, 'Pull up or tap to read next');
    events.touchend();
    assert.ok(!messages.some((m) => m.kind === 'next'), ancestor);
  }
});

test('horizontal intent stays disqualified even after straightening or reaching the bottom', () => {
  for (const [dx, dy] of [
    [11, 100],
    [-11, 100],
    [7, 10],
    [-7, 10],
  ]) {
    for (const start of [500, 600]) {
      const { context, events, touch, messages } = documentEvents();
      context.scrollY = start;
      touch('touchstart', 300, 50);
      assert.equal(touch('touchmove', 300 - dy, 50 + dx), false);
      context.scrollY = 600;
      assert.equal(touch('touchmove', 180, 50), false);
      assert.equal(touch('touchmove', 90, 50), false);
      events.touchend();
      assert.ok(!messages.some((m) => m.kind === 'next'));
      touch('touchstart', 200, 50);
      assert.equal(touch('touchmove', 132, 60), true);
      events.touchend();
      assert.equal(messages.at(-1)?.kind, 'next');
    }
  }
});

test('a sideways turn disarms a pull and scrolling to the bottom is not itself a pull', () => {
  const { context, events, touch, messages, footer, hint } = documentEvents();
  context.scrollY = 500;
  touch('touchstart', 400);
  context.scrollY = 600;
  assert.equal(touch('touchmove', 300), false);
  assert.equal(hint.textContent, 'Pull up or tap to read next');
  assert.equal(touch('touchmove', 232), true);
  assert.equal(hint.textContent, 'Release to read next');
  assert.equal(touch('touchmove', 200, 12), false);
  assert.equal(footer.style.transform, '');
  assert.equal(hint.textContent, 'Pull up or tap to read next');
  assert.equal(touch('touchmove', 100), false);
  events.touchend();
  assert.ok(!messages.some((m) => m.kind === 'next'));
});

test('paragraph and background taps restore header space and restart the hide threshold', () => {
  for (const ancestor of ['section', 'body']) {
    const { context, events, messages, tap } = documentEvents();
    context.scrollY = 100;
    events.scroll();
    assert.equal(messages.at(-1)?.y, 0.158);
    context.window.setReaderInset(0);
    context.scrollY = 130;
    tap(ancestor);
    assert.equal(messages.at(-1)?.kind, 'toggle');
    context.window.setReaderInset(58);
    context.scrollY = 170;
    events.scroll();
    assert.equal(messages.at(-1)?.y, (170 + 58) / 1000);
    context.scrollY = 171;
    events.scroll();
    assert.equal(messages.at(-1)?.y, 0.229);
    assert.equal(messages.filter((m) => m.kind === 'hide').length, 2);
  }
});

test('reduced motion keeps localized pull hints and tap navigation without translation', () => {
  const { context, events, touch, tap, messages, footer, hint } = documentEvents(true, 'zh-CN');
  context.scrollY = 600;
  touch('touchstart', 100);
  touch('touchmove', 20);
  assert.equal(footer.style.transform, '');
  assert.equal(hint.textContent, '松手阅读下一篇');
  events.touchcancel();
  assert.equal(hint.textContent, '上拉或点按继续阅读');
  tap();
  assert.deepEqual(messages.at(-1), { kind: 'next', token: 'doc' });
});

// Release CI runs npm test before prebuild. Exercise the plugin and verifier with
// fixtures so these checks also run on a checkout without generated native trees.
test('Android persists the preferred mode even when startup already uses 120 Hz', async () => {
  const app: ExportedConfig = withMeridian({ ...config });
  const mainActivity = app.mods?.android?.mainActivity;
  assert.ok(mainActivity);
  const projectRoot = join(__dirname, '..');
  const { modResults } = await mainActivity({
    ...app,
    modRawConfig: config,
    modRequest: {
      platform: 'android',
      modName: 'mainActivity',
      introspect: true,
      projectRoot,
      platformProjectRoot: join(projectRoot, 'android'),
    },
    modResults: {
      path: 'MainActivity.kt',
      language: 'kt',
      contents: 'override fun onCreate(savedInstanceState: Bundle?) { super.onCreate(null) }',
    },
  });
  assert.match(
    modResults.contents,
    /target != null && window\.attributes\.preferredDisplayModeId != target\.modeId/,
  );
  assert.match(
    modResults.contents,
    /window\.attributes = window\.attributes\.apply \{ preferredDisplayModeId = target\.modeId \}/,
  );
  assert.doesNotMatch(modResults.contents, /target\.modeId != active\.modeId/);
});

test('native validation rejects stale Android, iOS host and share extension versions', () => {
  function verify(check: string, args: unknown[], failure?: string) {
    const script =
      'import json, runpy, sys; runpy.run_path("scripts/verify-native.py")[sys.argv[1]](*json.load(sys.stdin))';
    const result = spawnSync('python3', ['-c', script, check], {
      cwd: join(__dirname, '..'),
      input: JSON.stringify(args),
      encoding: 'utf8',
    });
    if (result.error) throw result.error;
    if (failure) {
      assert.notEqual(result.status, 0, failure);
      assert.ok(result.stderr.includes('AssertionError: ' + failure), result.stderr);
    } else assert.equal(result.status, 0, result.stderr);
  }
  const gradle = (code: number) => `
    namespace "${config.android!.package}"
    applicationId "${config.android!.package}"
    versionName "${config.version}"
    versionCode ${code}
  `;
  verify('verify_gradle', [gradle(config.android!.versionCode!)]);
  verify('verify_gradle', [gradle(0)], 'versionCode');
  const info = {
    CFBundleShortVersionString: config.version,
    CFBundleVersion: config.ios!.buildNumber,
  };
  const share = {
    CFBundleShortVersionString: '$(MARKETING_VERSION)',
    CFBundleVersion: '$(CURRENT_PROJECT_VERSION)',
  };
  const settings = (name: string, version = config.version, build = config.ios!.buildNumber) => `
    /* ${name} */ = {
      isa = XCBuildConfiguration;
      buildSettings = {
        CURRENT_PROJECT_VERSION = "${build}";
        INFOPLIST_FILE = "expo-sharing-extension/Info.plist";
        MARKETING_VERSION = ${version};
      };
    };`;
  const pbx = settings('Debug') + settings('Release');
  verify('verify_ios_versions', [info, share, pbx]);
  verify(
    'verify_ios_versions',
    [{ ...info, CFBundleShortVersionString: '0.0.0' }, share, pbx],
    'Meridian version',
  );
  verify(
    'verify_ios_versions',
    [{ ...info, CFBundleVersion: '0' }, share, pbx],
    'Meridian build number',
  );
  verify(
    'verify_ios_versions',
    [info, { ...share, CFBundleShortVersionString: '0.0.0' }, pbx],
    'Share version',
  );
  verify(
    'verify_ios_versions',
    [info, { ...share, CFBundleVersion: '0' }, pbx],
    'Share build number',
  );
  verify(
    'verify_ios_versions',
    [info, share, settings('Debug', '0.0.0') + settings('Release')],
    'Debug share version',
  );
  verify(
    'verify_ios_versions',
    [info, share, settings('Debug') + settings('Release', undefined, '0')],
    'Release share build',
  );
});

test(
  'Android license step prefers latest, falls back by version and surfaces sdkmanager errors',
  {
    skip: process.platform !== 'linux',
  },
  (t) => {
    const workflow = readFileSync(
      join(__dirname, '../../.github/workflows/mobile-release.yml'),
      'utf8',
    );
    const step = workflow.match(
      /- name: Use runner Android SDK\n\s+run: \|\n((?: {10}.*\n)+)/,
    )?.[1];
    assert.ok(step);
    const sdk = mkdtempSync(join(tmpdir(), 'meridian sdk-'));
    t.after(() => rmSync(sdk, { recursive: true, force: true }));
    const install = (version: string, status: number) => {
      const bin = join(sdk, 'cmdline-tools', version, 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(
        join(bin, 'sdkmanager'),
        `#!/bin/bash
      [[ "$1" == --licenses ]] && read -r answer && [[ "$answer" == y ]] || exit 99
      exit ${status}
    `,
        { mode: 0o755 },
      );
    };
    const run = () =>
      spawnSync('bash', ['-eo', 'pipefail', '-c', step], {
        cwd: sdk,
        timeout: 5000,
        env: {
          NODE_ENV: 'test',
          PATH: process.env.PATH,
          ANDROID_HOME: sdk,
          GITHUB_ENV: join(sdk, 'env'),
          GITHUB_PATH: join(sdk, 'path'),
        },
      }).status;
    install('9.0', 9);
    install('12.0', 0);
    assert.equal(run(), 0);
    install('latest', 23);
    assert.equal(run(), 23);
    install('latest', 0);
    assert.equal(run(), 0);
  },
);

test('Reader toggles both ways for paragraphs and whitespace, retaining selection-only actions', () => {
  const changes: boolean[] = [];
  let panels = 0;
  const prose = mount('src/components/Reader', 'Prose', { show: () => panels++ });
  for (const kind of ['tap', 'toggle']) {
    for (const hidden of [false, true]) {
      const tree = prose.render({
        item: { ...item('1'), contentMd: 'hello' },
        hidden,
        hide: (update: (v: boolean) => boolean) => changes.push(update(hidden)),
        mode: '原文',
        anchor: { current: { index: -1, offsetRatio: 0 } },
      });
      const web = get(tree, 'WebView');
      web.onMessage({ nativeEvent: { data: JSON.stringify({ kind, n: 0, token: 'doc' }) } });
      assert.deepEqual(
        Array.from(web.menuItems, (v: any) => v.key),
        ['copy', 'ask'],
      );
    }
  }
  assert.equal(panels, 0);
  assert.deepEqual(changes, [true, false, true, false]);
});

test('sheet composer fits above the IME at both detents and recovers on keyboard dismissal', () => {
  const sheet = mount('src/components/ui', 'SheetSurface', { mode: 'half' });
  const render = () => sheet.render();
  const position = get(render(), 'BottomSheet').animatedPosition;
  const available = () => get(render(), 'Animated.View').style[1]().maxHeight;
  position.value = 420;
  assert.equal(available(), 532);
  position.value = 80;
  sheet.keyboard.keyboardDidShow({ endCoordinates: { screenY: 650 } });
  assert.equal(available(), 522);
  sheet.keyboard.keyboardDidChangeFrame({ endCoordinates: { screenY: 610 } });
  assert.equal(available(), 482);
  sheet.keyboard.keyboardDidHide();
  assert.equal(available(), 872);
  sheet.unmount();
});

test('sync tombstones prune Home selection and research actions before the next press', () => {
  const items = new Map(['1', '2'].map((id) => [id, item(id)]));
  const writes: string[] = [];
  const options = {
    getItem: (id: string) => items.get(id),
    storeChange: (id: string) => writes.push(id),
  };
  const home = mount('app/index', 'Home', options);
  const stream = () => get(home.render(), 'Stream');
  stream().select(['1', '2']);
  items.delete('1');
  assert.deepEqual(Array.from(stream().selected), ['2']);
  const research = mount('src/components/Stream', 'Research', options);
  const props = { ids: ['1', '2'], done: () => {} };
  const dock = research.render(props);
  assert.equal(all(dock, 'DockButton').length, 4);
  assert.equal(all(dock, 'DockButton')[1].disabled, true);
  assert.equal(all(dock, 'Btn').length, 0);
  items.delete('2');
  all(dock, 'DockButton')[2].action();
  assert.deepEqual(writes, []);
  assert.equal(stream().selected, undefined);
  assert.equal(research.render(props), null);
  assert.equal(mount('src/components/Stream', 'ResearchMore', options).render(props), null);
  items.set('2', item('2'));
  assert.equal(stream().selected, undefined);
});

test('late translation and batch downloads cannot dismiss or replace a newer sheet', async () => {
  const sheets = mount('src/components/ui', 'useSheets');
  const state = () => sheets.render() as unknown as Record<string, any>;
  let closed = 0;
  state().closeRef.current = () => closed++;
  for (const name of ['TranslationMenu', 'ResearchMenu']) {
    state().show(name);
    const owner = state();
    let complete!: () => void;
    const pending = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const sample = { ...item('1', 'paper'), pdfUrl: 'https://example.com/p.pdf' };
    let task: Promise<any> | undefined;
    const options = {
      ...owner,
      item: sample,
      cachePdf: () => pending,
      translate: () => pending,
      run: (fn: () => Promise<any>) => (task = fn().then(() => true)),
      show: () => assert.fail('stale sheet replaced Appearance'),
    };
    const tree = mount(
      name === 'TranslationMenu' ? 'src/components/Reader' : 'src/components/Stream',
      name,
      options,
    ).render({
      ids: ['1'],
      item: sample,
      mode: '原文',
      choose: () => assert.fail('stale mode'),
      done: () => assert.fail('stale selection'),
    });
    const action =
      name === 'TranslationMenu'
        ? all(tree, 'Btn').find((b) => b.solid)!
        : all(tree, 'Line').find((b) => b.icon === 'file-download-outline')!;
    const started = action.action();
    assert.ok(task);
    owner.finishClose(owner.sheetId);
    state().show('Appearance');
    complete();
    await task;
    await started;
    owner.close(owner.sheetId);
    owner.finishClose(owner.sheetId);
    assert.equal(state().sheet, 'Appearance');
  }
  assert.equal(closed, 0);
  const current = state();
  current.close(current.sheetId);
  assert.equal(closed, 1);
});

test('auto sheets subtract only actual IME overlap and expose localized controls', () => {
  const sheet = mount('src/components/ui', 'SheetSurface', { mode: 'auto', top: 40 });
  const panel = () => get(sheet.render(), 'BottomSheet');
  assert.equal(panel().accessible, false);
  assert.equal(panel().accessibilityLabel, null);
  assert.equal(panel().accessibilityRole, null);
  const background = panel().backgroundComponent({ pointerEvents: 'none' });
  assert.equal(background.props.importantForAccessibility, 'no');
  assert.equal(background.props.accessible, false);
  assert.equal(panel().bottomInset, 0);
  sheet.keyboard.keyboardDidShow({ endCoordinates: { screenY: 650 } });
  assert.equal(panel().bottomInset, 350);
  assert.equal(panel().maxDynamicContentSize, 610 * 0.92);
  sheet.keyboard.keyboardDidChangeFrame({ endCoordinates: { screenY: 1100 } });
  assert.equal(panel().bottomInset, 0);
  sheet.keyboard.keyboardDidHide();
  assert.equal(panel().bottomInset, 0);
  for (const lang of ['en-US', 'zh-CN']) {
    const backdrop = mount('src/components/ui', 'SheetBackdrop', { tr: translator(lang) });
    assert.equal(
      get(backdrop.render(), 'BottomSheetBackdrop').accessibilityLabel,
      lang === 'en-US' ? 'Close sheet' : '关闭面板',
    );
  }
});

test('fast flick, second pull and immediate undo preview the exact committed action', () => {
  const values: boolean[] = [];
  const sample = item('1');
  const card = mount('src/components/Stream', 'Card', {
    item: sample,
    change: (_: Item, k: string, v: boolean) => {
      assert.equal(k, 'isStarred');
      values.push(v);
    },
  });
  const tree = card.render({
    item: sample,
    tray: { leftEdge: 24, closeTrays: () => {}, setOpenTrayId: () => {} },
  });
  const pan = get(tree, 'GestureDetector').gesture;
  const preview = all(tree, 'SwipePreview')[0].action;
  for (const [translationX, velocityX, expected] of [
    [-125, -1030, 'star'],
    [-90, 0, 'openTray'],
    [-80, 0, 'unstar'],
    [-207, 0, 'star'],
  ] as const) {
    pan.start();
    pan.update({ translationX, velocityX });
    assert.equal(preview.value, expected);
    pan.end({ translationX, velocityX }, true);
    assert.equal(preview.value, expected);
  }
  pan.start();
  pan.update({ translationX: -220, velocityX: 0 });
  pan.end({ translationX: -220, velocityX: 0 }, false);
  assert.equal(preview.value, 'close');
  card.flush();
  assert.deepEqual(values, [true, false, true]);
});

test('Stream gives overlays priority and positions new items relative to the measured list', () => {
  const feed = mount('src/components/Stream', 'Stream', {
    reduce: true,
    notice: null,
    busy: '',
    episode: null,
  });
  const rows: Item[] = [];
  const render = () => feed.render({ items: rows, sources: [] });
  const list = () => get(render(), 'FlatList');
  assert.equal(list().contentContainerStyle.paddingBottom, 168);
  assert.equal(list().showsVerticalScrollIndicator, false);
  const layout = all(render(), 'Animated.View').find((v) => v.onLayout)!;
  layout.onLayout({ nativeEvent: { layout: { y: 217 } } });
  assert.equal(all(render(), 'BottomThumbDeck').length, 1);
  rows.push(item('1'));
  assert.equal(all(render(), 'Animated.View').find((v) => v.style.top)?.style.top, undefined);
  for (const field of ['episode', 'notice', 'busy']) {
    Object.assign(feed.ui, { [field]: 'visible' });
    assert.equal(all(render(), 'FAB').length, 0);
    if (field === 'episode') assert.equal(list().contentContainerStyle.paddingBottom, 168);
    Object.assign(feed.ui, { [field]: null });
  }
  list().onScroll({ nativeEvent: { contentOffset: { y: 55 } } });
  assert.equal(all(render(), 'FAB').length, 0);
  list().onScroll({ nativeEvent: { contentOffset: { y: 2 } } });
  assert.equal(all(render(), 'FAB').length, 0);
});

test('local-only wins over queued and delivered status', () => {
  const card = mount('src/components/Stream', 'Card');
  const tree = card.render({
    item: { ...item('1'), localOnly: true, desktopQueueState: 'queued', delivered: true },
    tray: {},
  });
  assert.equal(get(tree, 'Badge').children, 'Local only');
  assert.ok(!all(tree, 'T').some((t) => t.children === 'Synced'));
});

test('dock measurement reaches prose at large scale and the progress track starts empty', () => {
  const reader = mount('src/components/Reader', 'Reader', { bottom: 24, scale: 1.5 });
  const props = { item: item('1', 'paper'), initial: -1, hidden: false, page: 0 };
  const render = () => reader.render(props);
  all(render(), 'Animated.View')
    .find((v) => v.onLayout)!
    .onLayout({ nativeEvent: { layout: { height: 88 } } });
  const tree = render();
  const prose = get(tree, 'Prose');
  assert.equal(prose.bottomPadding, 160);
  const web = get(mount('src/components/Reader', 'Prose', { scale: 1.5 }).render(prose), 'WebView');
  assert.match(web.source.html, /padding:58px 18px 160px/);
  assert.equal(get(tree, 'LinearGradient').style.height, 160);
  assert.equal(get(reader.render({ ...props, hidden: true }), 'LinearGradient').style.height, 38);
  const fill = all(tree, 'Animated.View').find((v) => v.style[0].height === 3)!.style[1];
  for (const y of [0, 0.37, 1, 0]) {
    web.onMessage({ nativeEvent: { data: JSON.stringify({ kind: 'progress', y, token: 'doc' }) } });
    assert.equal(fill().width, y * 100 + '%');
  }
  const { context, events, messages } = documentEvents();
  context.document.documentElement.scrollHeight = 500;
  events.resize();
  assert.equal(messages.at(-1)?.y, 0);
});

test('only one transcript cue is active, including exact cue boundaries', () => {
  const view = mount('src/components/Media', 'Transcript');
  const transcript = [0, 7, 14].map((startSec) => ({ text: 'cue', startSec }));
  for (const [time, selected] of [
    [0, 0],
    [6.99, 0],
    [7, 1],
    [14, 2],
  ]) {
    const tree = view.render({
      time,
      item: { ...item('1', 'audio'), transcriptKind: 'timed', transcript },
    });
    const chips = all(tree, 'ScalePressable');
    assert.deepEqual(
      chips.map((v) => v.accessibilityState.selected),
      [0, 1, 2].map((i) => i === selected),
    );
  }
});

test('150% is a first-class preference and fast translation discloses Google in both languages', () => {
  for (const lang of ['en-US', 'zh-CN']) {
    const options = { tr: translator(lang), scale: 1.5, preferences: { fast: true } };
    const typography = mount('src/components/Preferences', 'Typography', options);
    const scale = get(typography.render(), 'Choice');
    assert.deepEqual(Array.from(scale.options), ['90%', '100%', '115%', '130%', '150%']);
    assert.equal(scale.current, 4);
    const settings = mount('src/components/Manage', 'Settings', options).render();
    const podcast = mount('src/components/Media', 'Podcast', options).render({
      item: item('2', 'audio'),
    });
    for (const tree of [settings, podcast])
      assert.ok(all(tree, 'T').some((t) => String(t.children).includes('Google Translate')));
  }
});

test('Paper descendants read scale zero with reduced motion, even when the outer provider resets it', () => {
  // Use Paper's real useTheme and ThemeProvider with React's server renderer.
  // Only the native font/color defaults are unavailable in Node.
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const paper: Record<string, any> = {};
  runInNewContext(
    readFileSync(require.resolve('react-native-paper/lib/commonjs/core/theming'), 'utf8'),
    {
      exports: paper,
      require: (id: string) =>
        id === '../styles/themes' ? { MD3LightTheme: {}, MD3DarkTheme: {} } : require(id),
    },
  );
  const { ThemeProvider, useTheme } = paper;
  const probe = () => String(useTheme().animation.scale);
  for (const reduce of [true, false]) {
    const provider = mount('src/components/ui', 'Provider', { reduce }).render();
    const outer = get(provider, 'PaperProvider');
    assert.equal(outer.children.type, 'ThemeProvider');
    const inner = get(provider, 'ThemeProvider');
    const result = renderToStaticMarkup(
      React.createElement(
        ThemeProvider,
        { theme: { ...outer.theme, animation: { scale: 1 } } },
        React.createElement(ThemeProvider, { theme: inner.theme }, React.createElement(probe)),
      ),
    );
    assert.equal(result, reduce ? '0' : '1');
  }
});

test('tuner keeps all weight controls when switching between presets, custom text and free mode', () => {
  const sheet = mount('app/index', 'Tuner', { sheetId: 1 });
  const props = {
    initial: { topic: '', hub: '', values: [45, 30, 25], free: false, ai: false },
    hubs: [{ id: 'h', title: 'Research' }],
    items: [],
  };
  const render = () => sheet.render(props);
  assert.equal(get(render(), 'Field').leading, 'tag-outline');
  get(render(), 'Chip').onPress();
  assert.equal(get(render(), 'Chip').selected, true);
  assert.equal(get(render(), 'Field').value, 'Research');
  get(render(), 'Field').onChangeText('Art');
  assert.equal(get(render(), 'Chip').selected, false);
  assert.equal(get(render(), 'Field').value, 'Art');
  for (const mode of ['free', 'topic']) {
    get(render(), 'SegmentedBar').onSelect(mode);
    assert.equal(all(render(), 'Chip').length, mode === 'free' ? 0 : 1);
    assert.equal(all(render(), 'Slider').length, 3);
  }
});

test('the PDF jump control is between previous and next and paper reflow has direct appearance access', () => {
  const sample = { ...item('1', 'paper'), pdfUri: 'file:///paper.pdf' };
  const detail = mount('app/detail', 'ItemDetail', { item: sample });
  assert.equal(all(detail.render({ id: '1' }), 'Btn').some((b) => b.label === 'Reading appearance'), false);
  const pdf = mount('src/components/Reader', 'Reader', { styles: { header: { minHeight: 58 } } });
  const tree = pdf.render({ item: sample, page: 1, initial: -1 });
  assert.ok(all(tree, 'SegmentedBar').length >= 1);
  assert.ok(all(tree, 'DockButton').some((b) => b.label === 'Ask page'));
});

for (const auto of [false, true]) {
  test(`Reader ${auto ? 'automatically loads' : 'reveals only the tapped'} validated inline images and retains the figure link`, async (t) => {
    const { safeThumbnail } = await import('../src/thumbnail');
    const calls: string[] = [];
    const chart = 'https://cdn.example.org/chart-' + auto + '.jpg';
    const outer = 'https://news.example.org/page';
    const opened: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'manual');
      calls.push(url);
      if (url === chart) return Response.redirect('https://cdn.example.org/final.jpg');
      if (url.endsWith('/bad.jpg')) return Response.redirect('https://router.home.arpa/pixel');
      return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } });
    });
    const web = get(
      mount('src/components/Reader', 'Prose', {
        preferences: { allowRemoteImages: auto },
        safeThumbnail,
        openURL: (url: string) => opened.push(url),
      }).render({
        item: {
          ...item('1'),
          contentMd: [
            '![Other](https://cdn.example.org/bad.jpg)',
            '[\n\n![Chart](' + chart + ')\n\n](' + outer + ')',
            '![private](https://127.0.0.1/photo)',
            '![private](https://router.home.arpa/photo)',
            '![insecure](http://cdn.example.org/track)',
            '<img src="https://cdn.example.org/raw">',
          ].join('\n\n'),
        },
        mode: '原文',
        progress: { value: 0 },
        anchor: { current: { index: -1, offsetRatio: 0 } },
      }),
      'WebView',
    );
    const html: string = web.source.html;
    assert.match(html, /default-src 'none'; img-src data:;.*script-src 'nonce-doc'/);
    assert.doesNotMatch(html, /<img |src="https:|home\.arpa|127\.0\.0\.1|chart-\w+\.jpg/);
    assert.ok(html.includes('</button><a href="' + outer + '">Open link</a>'));
    const buttons = [...html.matchAll(/data-image="(\d+)" data-alt="([^"]+)"/g)].map((m) => ({
      dataset: { image: m[1], alt: m[2] },
      disabled: false,
      isConnected: true,
      textContent: '',
      closest: (s: string) => (s === 'button[data-image]' ? buttons[Number(m[1])] : null),
      replaceWith(image: { src: string; alt: string }) {
        this.isConnected = false;
        displayed.push([image.alt, image.src]);
      },
    }));
    assert.equal(buttons.length, 2);
    const displayed: string[][] = [];
    const events: Record<string, (e: unknown) => void> = {};
    const window = {
      ReactNativeWebView: {
        postMessage: (data: string) => web.onMessage({ nativeEvent: { data } }),
      },
    };
    const context = {
      window,
      addEventListener() {},
      document: {
        querySelectorAll: (s: string) => (s === 'button[data-image]' ? buttons : []),
        documentElement: { scrollHeight: 1000 },
        body: { dataset: { retry: 'Retry image', loading: 'Loading' } },
        fonts: { ready: Promise.resolve() },
        getElementById: () => null,
        addEventListener: (s: string, fn: (e: unknown) => void) => (events[s] = fn),
        createElement: (tag: string) => {
          assert.equal(tag, 'img');
          const image = { onload: () => {} };
          queueMicrotask(() => image.onload());
          return image;
        },
      },
      scrollY: 0,
      innerHeight: 500,
    };
    web.ref.current = { injectJavaScript: (script: string) => runInNewContext(script, { window }) };
    runInNewContext(html.match(/<script nonce="doc">([\s\S]*?)<\/script>/)![1], context);
    const click = (index: number) => events.click({ target: buttons[index] });
    if (!auto) {
      for (const [token, n] of [['old', 1], ['doc', -1], ['doc', 2], ['doc', '1']])
        window.ReactNativeWebView.postMessage(JSON.stringify({ token, kind: 'image', n }));
      assert.deepEqual(calls, []);
      click(1);
      click(1);
      assert.equal(buttons[1].disabled, true);
      assert.deepEqual(opened, []);
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(displayed, [['Chart', 'data:image/png;base64,AQID']]);
    assert.deepEqual(calls, [
      ...(auto ? ['https://cdn.example.org/bad.jpg'] : []),
      chart,
      'https://cdn.example.org/final.jpg',
    ]);
    if (!auto) {
      click(0);
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(buttons[0].disabled, false);
    assert.match(buttons[0].textContent, /Retry image/);
    assert.equal(web.onShouldStartLoadWithRequest({ url: outer }), false);
    assert.deepEqual(opened, [outer]);
  });
}
