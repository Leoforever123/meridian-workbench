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
import { type Item, nextReaderItem, readerEvent } from '../src/model';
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
} from '../src/motion';

test('spring presets and symmetric, bounded edge resistance', () => {
  assert.deepEqual(
    [SPRING_PRESS, SPRING_SNAPPY, SPRING_SHEET, SPRING_POP].map((s) => [s.stiffness, s.damping, s.mass]),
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
  assert.deepEqual([CARD_TRAY_WIDTH, CARD_READ_THRESHOLD, CARD_STAR_COMMIT_THRESHOLD], [192, 76, 196]);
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
  const initial: Item = { ...item('1'), isRead: false, isStarred: false, desktopQueueState: 'none' };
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
  const queue = all(open, 'ScalePressable').find((b) => b.accessibilityLabel === 'Desktop');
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

test('sheet consumes hardware back only while mounted and sizes detents below the cutout', () => {
  let closes = 0;
  const sheet = mount('src/components/ui', 'SheetSurface', {
    top: 40,
    mode: 'full',
    tall: true,
    close: () => closes++,
  });
  const outer = sheet.render().props.children.props;
  assert.equal(outer.style.paddingTop, 40);
  outer.onLayout({ nativeEvent: { layout: { height: 800 } } });
  const panel = all(sheet.render(), 'Animated.View').find((v) => v.pointerEvents === 'auto')!;
  assert.equal(panel.style[1]().height, (800 - 40) * 0.92);
  assert.equal(sheet.backHandlers.size, 1);
  assert.equal([...sheet.backHandlers][0](), true);
  assert.equal(closes, 1);
  sheet.unmount();
  assert.equal(sheet.backHandlers.size, 0);
});

test('sheet pill stays centered on the full header independently of the drag and button widths', () => {
  for (const mode of ['auto', 'half', 'full']) {
    const tree = mount('src/components/ui', 'SheetSurface', { mode }).render();
    const [header, controls] = all(tree, 'Row');
    assert.equal(header.style.minHeight, 46);
    assert.equal(controls.style.minWidth, mode === 'auto' ? 56 : 128);
    const handle = get(tree, 'GestureDetector');
    assert.equal(handle.children.props.style.minHeight, 46);
    assert.equal(all(handle.children, 'Animated.View').length, 0);
    const pill = get({ type: 'Row', props: header }, 'Animated.View');
    assert.equal(pill.pointerEvents, 'none');
    const [style] = pill.style;
    assert.equal(style.position, 'absolute');
    assert.equal(style.top, 10);
    assert.equal(style.left, '50%');
    assert.equal(style.marginLeft, -style.width / 2);
    assert.deepEqual([style.width, style.height], [36, 4]);
  }
});

test('an immediate drag from expanded height collapses without dismissing, even with reduced motion', () => {
  for (const reduce of [false, true]) {
    const actions: string[] = [];
    const sheet = mount('src/components/ui', 'SheetSurface', {
      reduce,
      mode: 'half',
      tall: false,
      expand: (tall: boolean) => actions.push(tall ? 'expand' : 'collapse'),
      close: () => actions.push('dismiss'),
    });
    const { gesture: pan } = get(sheet.render(), 'GestureDetector');
    function drag(translationY: number) {
      pan.start();
      pan.update({ translationY });
      pan.end({ translationY, velocityY: 0 }, true);
    }
    drag(-80);
    // 360 would dismiss from 580, but must collapse from 920.
    drag(360);
    drag(-80);
    assert.deepEqual(actions, []);
    sheet.flush();
    assert.deepEqual(actions, ['expand', 'collapse', 'expand']);
  }
});

test('sheet buttons sit outside the drag region and button expansion sets the next drag height', () => {
  const actions: string[] = [];
  const sheet = mount('src/components/ui', 'SheetSurface', {
    mode: 'half',
    tall: false,
    expand: (tall: boolean) => actions.push(tall ? 'expand' : 'collapse'),
    close: () => actions.push('dismiss'),
  });
  const tree = sheet.render();
  const handle = get(tree, 'GestureDetector');
  assert.equal(handle.children.props.style.flex, 1);
  assert.equal(all(handle.children, 'Btn').length, 0);
  const buttons = all(tree, 'Btn');
  assert.deepEqual(
    buttons.map((b) => b.label),
    ['Expand', 'Close'],
  );
  buttons[0].action();
  sheet.ui.tall = true;
  const expanded = sheet.render();
  assert.equal(all(expanded, 'Btn')[0].label, 'Collapse');
  const { gesture: pan } = get(expanded, 'GestureDetector');
  pan.start();
  pan.end({ translationY: 360, velocityY: 0 }, true);
  sheet.flush();
  assert.deepEqual(actions, ['expand', 'collapse']);
  buttons[1].action();
  assert.equal(actions.at(-1), 'dismiss');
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
  assert.equal(get(home.render(), 'ScrubTrack').activeIndex, 0);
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

test('header highlights clear the divider while compact icon targets retain 48dp', () => {
  const back = mount('src/components/ui', 'Back').render({ label: 'Library' });
  const header = get(back, 'Row').style;
  assert.deepEqual(
    [header.minHeight, header.paddingVertical, header.paddingHorizontal, header.borderBottomWidth],
    [52, 3, 4, 1],
  );
  const detail = mount('app/detail', 'ItemDetail', {
    item: { ...item('1'), isStarred: true },
    styles: { header },
  }).render({ id: '1' });
  const star = all(detail, 'Btn').find((b) => b.label === 'Unstar')!;
  assert.equal(star.active, true);
  assert.ok(star.iconStyle);
  for (const tree of [back, detail]) {
    assert.equal(get(tree, 'Row').style.minHeight, header.minHeight);
    assert.equal(get(tree, 'AudioPill').compact, true);
    for (const button of all(tree, 'Btn')) {
      const btn = mount('src/components/ui', 'Btn', { c: { soft: 'highlight' } }).render(button);
      const { style, hitSlop } = get(btn, 'ScalePressable');
      if (button === star) {
        assert.equal(style.backgroundColor, 'highlight');
        assert.equal(get(btn, 'Animated.View').children.type, 'Star');
      }
      assert.ok(
        style.minHeight + 2 * header.paddingVertical + header.borderBottomWidth <= header.minHeight,
      );
      assert.ok(style.minHeight + hitSlop.top + hitSlop.bottom >= 48);
      assert.ok(style.minWidth >= 48);
    }
  }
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
  const items = [article, item('5', 'audio'), paper, item('3', 'video'), document, item('1', 'audio')];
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
    window: { ReactNativeWebView: { postMessage: (data: string) => messages.push(JSON.parse(data)) } },
  };
  runInNewContext(readerScript('doc', { index: -1, offsetRatio: 0, mode: '原文' }, reduce), context);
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
    assert.equal(messages.at(-1)?.y, 0.1);
    context.scrollY = 130;
    tap(ancestor);
    assert.equal(messages.at(-1)?.kind, ancestor === 'section' ? 'tap' : 'show');
    context.scrollY = 170;
    events.scroll();
    assert.equal(messages.at(-1)?.y, (170 + 58) / 1000);
    context.scrollY = 171;
    events.scroll();
    assert.equal(messages.at(-1)?.y, 0.171);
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
  const info = { CFBundleShortVersionString: config.version, CFBundleVersion: config.ios!.buildNumber };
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
  verify('verify_ios_versions', [info, { ...share, CFBundleVersion: '0' }, pbx], 'Share build number');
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
    const workflow = readFileSync(join(__dirname, '../../.github/workflows/mobile-release.yml'), 'utf8');
    const step = workflow.match(/- name: Use runner Android SDK\n\s+run: \|\n((?: {10}.*\n)+)/)?.[1];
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
