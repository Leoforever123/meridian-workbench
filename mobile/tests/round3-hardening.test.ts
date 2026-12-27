import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import katex from 'katex';
import { get, mount } from './motionHarness';

const interactions = readFileSync(new URL('../src/components/interactions.tsx', import.meta.url), 'utf8');
const ui = readFileSync(new URL('../src/components/ui.tsx', import.meta.url), 'utf8');
const media = readFileSync(new URL('../src/components/Media.tsx', import.meta.url), 'utf8');
const detail = readFileSync(new URL('../app/detail.tsx', import.meta.url), 'utf8');
const settings = readFileSync(new URL('../app/settings.tsx', import.meta.url), 'utf8');
const reader = readFileSync(new URL('../src/components/Reader.tsx', import.meta.url), 'utf8');
const stream = readFileSync(new URL('../src/components/Stream.tsx', import.meta.url), 'utf8');
const home = readFileSync(new URL('../app/index.tsx', import.meta.url), 'utf8');
const manage = readFileSync(new URL('../src/components/Manage.tsx', import.meta.url), 'utf8');
const preferences = readFileSync(new URL('../src/components/Preferences.tsx', import.meta.url), 'utf8');
const seed = readFileSync(new URL('../src/db/seed.ts', import.meta.url), 'utf8');

test('round 3 interaction contracts stay hardened', () => {
  assert.match(interactions, /opacity: interpolate\(progress\.value, \[0, 0\.06, 0\.68, 1\], \[0, 1, 0\.75, 0\]/);
  assert.match(interactions, /Animated\.FlatList/);
  assert.match(interactions, /currentNotch/);
  assert.match(interactions, /backgroundColor: 'transparent'/);
  assert.doesNotMatch(interactions, /wheel:[^\n]*borderWidth: 1/);
  assert.match(interactions, /busyRef/);
  assert.match(interactions, /resetTimer/);
  assert.match(
    interactions,
    /catch \(error\) \{[\s\S]*?setDone\(false\);[\s\S]*?progress\.value = 0;[\s\S]*?width\.value = measuredWidth;[\s\S]*?particles\.value = 0;[\s\S]*?throw error;/,
  );
});

test('completion actions hold their affordance through the finish animation', () => {
  assert.match(interactions, /const \[finishing, setFinishing\] = useState\(false\)/);
  assert.match(interactions, /const finishTimer = useRef<ReturnType<typeof setTimeout> \| null>\(null\)/);
  assert.match(interactions, /completedCount < totalCount \|\| finishing/);
  assert.match(interactions, /completed=\{completedCount >= totalCount && finishing\}/);
  assert.match(interactions, /\}, 620\)/);
  assert.match(interactions, /if \(finishTimer\.current\) clearTimeout\(finishTimer\.current\)/);

  assert.match(detail, /const current = store\.get\(item\.id\) \?\? item/);
  assert.match(detail, /CircularRevealViewport/);
  assert.match(detail, /routeProgress/);
  assert.match(detail, /duration: 220/);

  assert.match(manage, /const openTimer = useRef<ReturnType<typeof setTimeout> \| null>\(null\)/);
  assert.match(manage, /if \(reduce\) open\(item\.id\)/);
  assert.match(manage, /openTimer\.current = setTimeout\(\(\) => \{[\s\S]*?open\(item\.id\);[\s\S]*?\}, 620\)/);
  assert.match(manage, /if \(openTimer\.current\) clearTimeout\(openTimer\.current\)/);
  assert.match(home, /closeTimer = useRef<ReturnType<typeof setTimeout> \| null>\(null\)/);
  assert.match(home, /closeTimer\.current = setTimeout\(\(\) => \{[\s\S]*?close\(sheetId\);[\s\S]*?\}, 620\)/);
});

test('CompletionButton does not self-reset when an uncontrolled action completes', () => {
  const button = mount('src/components/interactions', 'CompletionButton');
  const props = { label: 'Save item', action: () => undefined, completed: false, resetAfter: false };
  const first = button.render(props);
  get(first, 'Pressable').onPress();
  const afterPress = button.render(props);
  assert.equal(get(afterPress, 'Pressable').disabled, true);
});

test('CompletionButton reverts after false actions and thrown actions', async () => {
  const button = mount('src/components/interactions', 'CompletionButton');
  const falseProps = { label: 'Save item', action: async () => false, completed: false, resetAfter: false };
  get(button.render(falseProps), 'Pressable').onPress();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(get(button.render(falseProps), 'Pressable').disabled, false);

  assert.match(
    interactions,
    /catch \(error\) \{[\s\S]*?setDone\(false\);[\s\S]*?progress\.value = 0;[\s\S]*?width\.value = measuredWidth;[\s\S]*?particles\.value = 0;[\s\S]*?throw error;/,
  );
});

test('Tuner routes discovery failures through the error-toast run wrapper', () => {
  assert.match(home, /const \{ c, pref, close, run, tr, sheetId, scale, reduce \} = useUI\(\)/);
  assert.match(
    home,
    /let ok = false;[\s\S]*?await run\(async \(\) => \{[\s\S]*?pref\('discovery', await discover\(draft, items, hubs, tr\)\);[\s\S]*?ok = true;[\s\S]*?\}\);[\s\S]*?if \(!ok\) return false;/,
  );
  assert.match(home, /if \(!ok\) return false;[\s\S]*?if \(reduce\) close\(sheetId\);/);
  assert.match(ui, /toast\(errorText\(e, tr\)\);[\s\S]*?return false;/);
});

test('CompletionButton controlled sync and Menu queue state use live transitions', () => {
  assert.match(interactions, /const prevCompleted = useRef\(completed\)/);
  assert.match(interactions, /if \(prevCompleted\.current === completed\) return/);
  assert.match(interactions, /\}, \[completed, measuredWidth, reduce\]\)/);
  assert.doesNotMatch(interactions, /\[completed, done, measuredWidth, reduce\]/);
  assert.match(home, /label=\{tr\('应用并刷新', 'Apply & refresh'\)\}[\s\S]*?action=\{apply\}/);
  assert.match(manage, /label=\{tr\('收录这条', 'Save item'\)\}[\s\S]*?action=\{\(\) =>/);
  assert.match(detail, /const queued = current\.desktopQueueState === 'queued'/);
  assert.match(detail, /completed=\{!queued \|\| finishingDone\}/);
});

test('slow wheel drags commit after the live tick already reaches the target', () => {
  const options = ['0', '1', '2', '3'];
  const changes: string[] = [];
  const picker = mount('src/components/interactions', 'InertialWheelPicker');
  const tree = picker.render({
    options,
    value: options[0],
    itemHeight: 44,
    onChange: (value: string) => changes.push(value),
  });
  const pan = get(tree, 'GestureDetector').gesture;
  pan.start();
  pan.update({ translationY: -132 });
  pan.end({ velocityY: 0 }, true);
  picker.flush();
  assert.deepEqual(changes, [options[3]]);
});

test('round 3 root overlay and transcript contracts stay in place', () => {
  assert.match(ui, /zIndex: 9999/);
  assert.match(ui, /CircularRevealOverlay/);
  assert.doesNotMatch(media, /<Svg width=\{36\} height="100%">/);
  assert.match(media, /flexDirection: 'row', alignItems: 'flex-start', gap: 10, paddingVertical: 10/);
  assert.match(media, /alignSelf: 'stretch'/);
  assert.match(media, /hitSlop=\{\{ top: 7, bottom: 7, left: 4, right: 4 \}\}/);
  assert.match(media, /<T flex style=\{\{ paddingTop: 4 \}\}>\{t\.text\}<\/T>/);
  assert.doesNotMatch(media, /<SnapTimelineList/);
  assert.match(home, /const progressCompleted = shelfItems\.filter\(\(item\) => \(name === 'desktop' \? item\.desktopQueueState === 'completed' : item\.isRead\)\)\.length;/);
  assert.match(interactions, /fillOpacity: alpha\.value \* 0\.38/);
  assert.match(interactions, /opacity: alpha\.value \* 0\.82/);
  assert.match(interactions, /strokeWidth=\{2\.2\}/);
  assert.match(preferences, /pressOriginRef\.current = \{ x: event\.nativeEvent\.pageX, y: event\.nativeEvent\.pageY \}/);
  assert.match(preferences, /triggerReveal\(origin\.x, origin\.y, c\.canvas\)/);
  assert.match(home, /CircularRevealViewport/);
  assert.doesNotMatch(home, /triggerReveal\(pressOriginRef/);
});

test('thumb-first controls expose category, filter, and bilingual cycles', () => {
  assert.match(readFileSync(new URL('../src/components/Stream.tsx', import.meta.url), 'utf8'), /BottomThumbDeck/);
  assert.match(readFileSync(new URL('../src/components/Stream.tsx', import.meta.url), 'utf8'), /filter === '全部' \? '未读' : filter === '未读' \? '已星标' : '全部'/);
  assert.match(readFileSync(new URL('../src/components/Reader.tsx', import.meta.url), 'utf8'), /const order: Mode\[\] = \['原文', '双语对照', '译文'\]/);
  assert.match(readFileSync(new URL('../src/components/Reader.tsx', import.meta.url), 'utf8'), /onLongPress=\{translation\}/);
});

test('reader dock is fixed-width, gesture-owned, and uses the short More label', () => {
  const dockStart = reader.indexOf('<GestureDetector gesture={dockSwipe}>');
  const dockEnd = reader.indexOf('</GestureDetector>', dockStart);
  const dock = reader.slice(dockStart, dockEnd);
  assert.doesNotMatch(dock, /<ScrollView\b/);
  assert.match(dock, /label=\{tr\('更多', 'More'\)\}/);
  assert.match(dock, /style=\{\{ flex: 1, minWidth: 0 \}\}/);
  assert.match(dock, /Swipe dock for prev \/ next/);
  assert.match(reader, /table-wrap/);
});

test('edge back excludes the reader bottom dock and completion back paths have a fallback', () => {
  assert.match(ui, /excludeBottom = 0/);
  assert.doesNotMatch(ui, /\.onTouchesDown\([\s\S]*?stateManager\.activate\(\)/);
  assert.match(ui, /bottom: -excludeBottom/);
  assert.match(ui, /touch\.y >= containerHeight\.value - excludeBottom/);
  assert.match(detail, /excludeBottom=\{132\}/);
  assert.match(detail, /BackHandler\.addEventListener\('hardwareBackPress'/);
  assert.match(settings, /BackHandler\.addEventListener\('hardwareBackPress'/);
  assert.match(detail, /finished === false/);
  assert.match(settings, /finished === false/);
  assert.match(detail, /\}, 260\)/);
  assert.match(settings, /\}, 260\)/);
});

test('stream category ownership leaves the list and rail unwrapped', () => {
  const listStart = stream.indexOf('<Animated.View\n        onLayout');
  const listEnd = stream.indexOf('</Animated.View>', listStart);
  const listRegion = stream.slice(listStart, listEnd);
  const listOnly = listRegion.slice(0, listRegion.indexOf('ListEmptyComponent'));
  assert.doesNotMatch(listOnly, /GestureDetector gesture=\{createCategoryGesture\(\)\}/);
  const railStart = stream.indexOf('contentContainerStyle={{ paddingHorizontal: 4, gap: 6 }');
  assert.ok(railStart >= 0);
  assert.match(stream.slice(railStart - 120, railStart + 800), /borderRadius: 999/);
});

test('seed formula renders as one clean KaTeX expression', () => {
  assert.match(seed, /\$\$P\(\\\\text\{retry\}\) = 1 - p\$\$/);
  assert.doesNotMatch(seed, /\$\$P\(\\\\\\\\text\{retry\}\) = 1 - p\$\$/);
  const html = katex.renderToString('P(\\text{retry}) = 1 - p', {
    throwOnError: false,
    displayMode: true,
  });
  assert.doesNotMatch(html, /<br>|\r?\n/);
  assert.match(html, /text/);
});
