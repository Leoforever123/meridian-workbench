// Shallow-render the real TSX handlers in Node. A test can send several UI events
// before flushing scheduleOnRN or rendering again, without relying on a timer.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as i18n from '../src/i18n';
import * as model from '../src/model';
import * as motion from '../src/motion';
import * as urls from '../../src/shared/url-policy';

type Props = Record<string, any>;
type Element = { type: string; props: Props };
type KeyboardListener = (event?: Props) => void;
const noop = () => {};
const identity = <T>(v: T) => v;
const element = (tag: string | { name: string } | undefined, props: Props): Element => ({
  type: typeof tag === 'string' ? tag : (tag?.name ?? ''),
  props,
});

export function all(node: Element, type: string): Props[] {
  const children = [node.props.children].flat(Infinity).filter((v) => v?.props);
  return [...(node.type === type ? [node.props] : []), ...children.flatMap((v) => all(v, type))];
}
export function get(node: Element, type: string) {
  const matches = all(node, type);
  assert.equal(matches.length, 1, 'Expected one ' + type);
  return matches[0];
}

class Pan {
  enabled = () => this;
  maxPointers = () => this;
  hitSlop = () => this;
  activeOffsetX = () => this;
  activeOffsetY = () => this;
  failOffsetY = () => this;
  start!: () => void;
  update!: (e: Props) => void;
  end!: (e: Props, success: boolean) => void;
  onStart(fn: Pan['start']) {
    this.start = fn;
    return this;
  }
  onUpdate(fn: Pan['update']) {
    this.update = fn;
    return this;
  }
  onEnd(fn: Pan['end']) {
    this.end = fn;
    return this;
  }
}

const compiled = new Map<string, string>();
export function mount(file: string, name: string, options: Props = {}) {
  const filename = join(__dirname, '..', file + '.tsx');
  if (!compiled.has(file)) {
    const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
      fileName: filename,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: false,
        jsx: ts.JsxEmit.ReactJSX,
        target: ts.ScriptTarget.ES2022,
      },
    });
    compiled.set(file, outputText);
  }
  const ui = {
    c: {},
    tr: i18n.translator('en-US'),
    language: 'en-US',
    scale: 1,
    reduce: false,
    tall: false,
    sheet: null as string | null,
    closeRef: { current: null },
    bump: noop,
    ...options,
  };
  const queued: (() => void)[] = [];
  const keyboard: Record<string, KeyboardListener> = {};
  const backHandlers = new Set<() => boolean>();
  const cleanups = new Set<() => void>();
  const slots: unknown[] = [];
  let cursor = 0;
  const slot = <T>(init: () => T): T => {
    const index = cursor++;
    if (index === slots.length) slots.push(init());
    return slots[index] as T;
  };
  const effect = (fn: () => void | (() => void), deps?: unknown[]) => {
    const ref = slot<{ deps?: unknown[]; cleanup?: void | (() => void) }>(() => ({}));
    const prev = ref.deps;
    if (!prev || !deps || deps.some((d, i) => !Object.is(d, prev[i]))) {
      if (ref.cleanup) {
        cleanups.delete(ref.cleanup);
        ref.cleanup();
      }
      ref.cleanup = fn();
      if (ref.cleanup) cleanups.add(ref.cleanup);
    }
    ref.deps = deps;
  };
  const run = <T>(fn: () => T) => fn();
  const hooks = {
    createContext: () => ({ Provider: 'Context.Provider' }),
    useContext: () => ui,
    useCallback: identity,
    useMemo: run,
    useEffect: effect,
    useLayoutEffect: effect,
    useRef: (current: unknown) => slot(() => ({ current })),
    useReducer: () => [0, noop],
    useState: (initial: unknown) => {
      const ref = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
      return [
        ref.value,
        (v: unknown) => {
          ref.value = typeof v === 'function' ? v(ref.value) : v;
        },
      ];
    },
  };
  const modules: Props = {
    react: { ...hooks, default: hooks },
    'jsx-runtime': { jsx: element, jsxs: element },
    'react-native': {
      View: 'View',
      Modal: 'Modal',
      ScrollView: 'ScrollView',
      Platform: { OS: 'android' },
      useWindowDimensions: () => ({ width: 375, height: 1000, fontScale: 1 }),
      StyleSheet: { create: identity, absoluteFill: { position: 'absolute', inset: 0 } },
      BackHandler: {
        addEventListener: (name: string, handler: () => boolean) => {
          assert.equal(name, 'hardwareBackPress');
          backHandlers.add(handler);
          return { remove: () => backHandlers.delete(handler) };
        },
      },
      AppState: { addEventListener: noop },
      Keyboard: {
        metrics: noop,
        addListener: (event: string, fn: KeyboardListener) => {
          keyboard[event] = fn;
        },
      },
    },
    'react-native-safe-area-context': {
      useSafeAreaInsets: () => ({ top: options.top ?? 0, bottom: 0 }),
    },
    'react-native-pager-view': { default: 'PagerView' },
    'react-native-gesture-handler': {
      Gesture: { Pan: () => new Pan() },
      GestureDetector: 'GestureDetector',
    },
    'react-native-reanimated': {
      default: { View: 'Animated.View', createAnimatedComponent: identity },
      useSharedValue: (value: unknown) => slot(() => ({ value })),
      useAnimatedStyle: identity,
      useEvent: identity,
      withSpring: identity,
      withTiming: identity,
      withSequence: (...v: number[]) => v.at(-1),
    },
    'react-native-worklets': {
      scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) =>
        queued.push(() => fn(...args)),
    },
    'expo-router': {
      Stack: Object.assign(function Stack() {}, { Screen: 'Stack.Screen' }),
      useFocusEffect: noop,
    },
    ui: {
      useUI: () => ui,
      styles: options.styles ?? {},
      Row: 'Row',
      Btn: 'Btn',
      AudioPill: 'AudioPill',
      useDirectionalSlide: noop,
      Field: 'Field',
      ScalePressable: 'ScalePressable',
      EdgeBack: 'EdgeBack',
      ScrubTrack: 'ScrubTrack',
    },
    runtime: {
      session: () => noop,
      store: {
        all: () => [],
        get: () => options.item,
        progress: noop,
        change: noop,
        db: { getFirstSync: noop },
        pref: (key: string, fallback: unknown) => key === 'started' || fallback,
      },
    },
    haptics: { hapticTick: noop, hapticLight: noop, hapticMedium: noop },
    icons: { Star: 'Star', ArrowLeft: 'ArrowLeft', MoreHorizontal: 'MoreHorizontal' },
    Assistant: { Assistant: 'Assistant' },
    Reader: { Reader: 'Reader' },
    i18n,
    model,
    motion,
    'url-policy': urls,
  };
  // Exercise the provider's tree without starting audio, storage or sync services.
  const setup = name === 'Provider' ? '\nuseController = require("ui").useUI;' : '';
  const component = runInNewContext(
    compiled.get(file) + setup + '\n' + name,
    {
      exports: {},
      require: (id: string) => modules[basename(id)] ?? {},
    },
    { filename },
  );
  return {
    render(props: Props = {}): Element {
      cursor = 0;
      return component(props);
    },
    flush() {
      queued.splice(0).forEach(run);
    },
    unmount() {
      cleanups.forEach(run);
      cleanups.clear();
    },
    backHandlers,
    keyboard,
    ui,
  };
}
