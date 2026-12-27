import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type AccessibilityActionEvent,
  type LayoutChangeEvent,
  type ListRenderItem,
  type ViewStyle,
} from 'react-native';
import Animated, {
  Easing,
  Extrapolation,
  interpolate,
  interpolateColor,
  useAnimatedProps,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import type { SharedValue } from 'react-native-reanimated';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Svg, { Circle, G, Path, Rect } from 'react-native-svg';
import { scheduleOnRN } from 'react-native-worklets';
import { LinearGradient } from 'expo-linear-gradient';
import { hapticSuccess, hapticTick } from '../haptics';
import { exampleText } from '../i18n';
import {
  circularRevealRadius,
  resolveSnapTimelineIndex,
  resolveWheelSnapIndex,
  rubberBand,
  SPRING_SNAPPY,
  triageProgress,
} from '../motion';
import { useUI } from './ui';
import type { Item } from '../model';

const AnimatedPath = Animated.createAnimatedComponent(Path);
const AnimatedCircle = Animated.createAnimatedComponent(Circle);
const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);
const CHECK_LENGTH = 48;

/**
 * Keeps a mounted viewport in place while a circular aperture grows from the
 * user's finger to the full screen. Every per-frame value is a transform or
 * opacity on the UI thread, so the content never causes a Yoga relayout.
 */
export function CircularRevealViewport({
  active,
  origin,
  progress,
  rimColor,
  width: widthProp,
  height: heightProp,
  children,
}: {
  active: boolean;
  origin: { x: number; y: number };
  progress: SharedValue<number>;
  rimColor?: string;
  width?: number;
  height?: number;
  children: React.ReactNode;
}) {
  const { c, reduce } = useUI();
  const window = useWindowDimensions();
  const width = widthProp ?? window.width;
  const height = heightProp ?? window.height;
  const outerStyle = useAnimatedStyle(() => {
    const x0 = Math.max(0, Math.min(width, origin.x));
    const y0 = Math.max(0, Math.min(height, origin.y));
    const rMax = Math.max(1, Math.hypot(Math.max(x0, width - x0), Math.max(y0, height - y0)));
    const minScale = Math.min(0.16, Math.max(0.025, 28 / rMax));
    const clipped = active && !reduce && progress.value < 0.999;
    const s = clipped ? minScale + (1 - minScale) * Math.max(0, Math.min(1, progress.value)) : 1;
    return clipped
      ? {
          position: 'absolute' as const,
          left: x0 - rMax,
          top: y0 - rMax,
          width: 2 * rMax,
          height: 2 * rMax,
          borderRadius: rMax,
          overflow: 'hidden' as const,
          transform: [{ scale: s }],
        }
      : {
          position: 'relative' as const,
          left: 0,
          top: 0,
          width: '100%' as const,
          height: '100%' as const,
          borderRadius: 0,
          overflow: 'visible' as const,
          transform: [{ scale: 1 }],
        };
  });
  const innerStyle = useAnimatedStyle(() => {
    const x0 = Math.max(0, Math.min(width, origin.x));
    const y0 = Math.max(0, Math.min(height, origin.y));
    const rMax = Math.max(1, Math.hypot(Math.max(x0, width - x0), Math.max(y0, height - y0)));
    const minScale = Math.min(0.16, Math.max(0.025, 28 / rMax));
    const clipped = active && !reduce && progress.value < 0.999;
    const s = clipped ? minScale + (1 - minScale) * Math.max(0, Math.min(1, progress.value)) : 1;
    return clipped
      ? {
          position: 'absolute' as const,
          left: rMax - x0,
          top: rMax - y0,
          width,
          height,
          transform: [
            { translateX: (width / 2 - x0) * (1 / s - 1) },
            { translateY: (height / 2 - y0) * (1 / s - 1) },
            { scale: 1 / s },
          ],
        }
      : {
          position: 'relative' as const,
          left: 0,
          top: 0,
          width: '100%' as const,
          height: '100%' as const,
          transform: [{ translateX: 0 }, { translateY: 0 }, { scale: 1 }],
        };
  });
  const rimStyle = useAnimatedStyle(() => {
    const x0 = Math.max(0, Math.min(width, origin.x));
    const y0 = Math.max(0, Math.min(height, origin.y));
    const rMax = Math.max(1, Math.hypot(Math.max(x0, width - x0), Math.max(y0, height - y0)));
    const minScale = Math.min(0.16, Math.max(0.025, 28 / rMax));
    const clipped = active && !reduce && progress.value < 0.999;
    const s = clipped ? minScale + (1 - minScale) * Math.max(0, Math.min(1, progress.value)) : 1;
    return clipped
      ? {
          position: 'absolute' as const,
          left: x0 - rMax,
          top: y0 - rMax,
          width: 2 * rMax,
          height: 2 * rMax,
          borderRadius: rMax,
          borderWidth: 2,
          borderColor: rimColor ?? c.primary,
          opacity: interpolate(progress.value, [0, 0.75, 1], [0.85, 0.55, 0]),
          transform: [{ scale: s }],
        }
      : { opacity: 0 };
  });
  return (
    <View style={styles.fill}>
      <Animated.View style={outerStyle}>
        <Animated.View style={innerStyle}>{children}</Animated.View>
      </Animated.View>
      <Animated.View pointerEvents="none" style={rimStyle} />
    </View>
  );
}

export type CompletionButtonProps = {
  label: string;
  action: () => void | boolean | Promise<void | boolean>;
  completed?: boolean;
  resetAfter?: number | false;
  icon?: React.ReactNode;
  accessibilityLabel?: string;
  style?: ViewStyle;
  solid?: boolean;
  fullWidth?: boolean;
};

/** A tactile completion affordance that is safe for sync and async actions. */
export function CompletionButton({
  label,
  action,
  completed = false,
  resetAfter = false,
  icon,
  accessibilityLabel,
  style,
  solid = false,
  fullWidth = false,
}: CompletionButtonProps) {
  const { c, reduce } = useUI();
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const [done, setDone] = useState(completed);
  const busyRef = useRef(false);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevCompleted = useRef(completed);
  const width = useSharedValue(0);
  const progress = useSharedValue(completed ? 1 : 0);
  const particles = useSharedValue(0);
  const run = useCallback(async () => {
    if (done || busyRef.current) return;
    busyRef.current = true;
    setDone(true);
    progress.value = reduce ? 1 : withTiming(1, { duration: 200, easing: EASE_OUT });
    width.value = reduce ? 48 : withTiming(48, { duration: 170, easing: EASE_OUT });
    particles.value = reduce ? 0 : withTiming(1, { duration: 360, easing: EASE_OUT });
    try {
      const result = await action();
      if (result === false) {
        setDone(false);
        progress.value = 0;
        width.value = measuredWidth;
        particles.value = 0;
        return;
      }
      void hapticSuccess(reduce);
      if (resetAfter !== false)
        resetTimer.current = setTimeout(() => {
          resetTimer.current = null;
          busyRef.current = false;
          setDone(false);
          progress.value = reduce ? 0 : withTiming(0, { duration: 160, easing: EASE_OUT });
          width.value = reduce
            ? measuredWidth
            : withTiming(measuredWidth, { duration: 170, easing: EASE_OUT });
          particles.value = 0;
        }, resetAfter);
    } catch (error) {
      setDone(false);
      progress.value = 0;
      width.value = measuredWidth;
      particles.value = 0;
      throw error;
    } finally {
      if (resetAfter === false) busyRef.current = false;
      else if (!resetTimer.current) busyRef.current = false;
    }
  }, [action, done, measuredWidth, reduce, resetAfter]);
  useEffect(() => () => {
    if (resetTimer.current) clearTimeout(resetTimer.current);
  }, []);
  useEffect(() => {
    if (prevCompleted.current === completed) return;
    prevCompleted.current = completed;
    if (completed) {
      setDone(true);
      progress.value = reduce ? 1 : withTiming(1, { duration: 200, easing: EASE_OUT });
      width.value = reduce ? 48 : withTiming(48, { duration: 170, easing: EASE_OUT });
    } else {
      setDone(false);
      progress.value = 0;
      width.value = measuredWidth;
    }
  }, [completed, measuredWidth, reduce]);
  useEffect(() => {
    if (measuredWidth && !done) width.value = measuredWidth;
  }, [done, measuredWidth]);
  const container = useAnimatedStyle(() => ({ width: width.value || undefined }));
  const labelStyle = useAnimatedStyle(() => ({ opacity: interpolate(progress.value, [0, 1], [1, 0]) }));
  const checkProps = useAnimatedProps(() => ({
    strokeDashoffset: CHECK_LENGTH * (1 - progress.value),
    opacity: progress.value,
  }));
  const onLayout = (event: LayoutChangeEvent) => {
    const next = event.nativeEvent.layout.width;
    if (next > 0 && !measuredWidth) {
      setMeasuredWidth(next);
      width.value = completed ? 48 : next;
    }
  };
  return (
    <Animated.View
      onLayout={onLayout}
      style={[
        styles.completion,
        {
          backgroundColor: solid ? c.primary : c.primaryContainer,
          alignSelf: fullWidth ? 'center' : 'flex-start',
          minWidth: fullWidth && !done ? '100%' : 48,
        },
        container,
        style,
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel || label}
        accessibilityState={{ disabled: done, selected: done }}
        disabled={done}
        onPress={() => void run()}
        style={({ pressed }) => [styles.completionPress, pressed && !reduce && { transform: [{ scale: 0.97 }] }]}
      >
        {!done && icon}
        <Animated.Text
          numberOfLines={1}
          ellipsizeMode="clip"
          style={[styles.completionLabel, { color: solid ? c.onPrimary : c.onPrimaryContainer }, labelStyle]}
        >
          {label}
        </Animated.Text>
        <Svg width={96} height={96} pointerEvents="none" style={styles.completionSvg}>
          <AnimatedPath
            d="M 31 48 L 43 60 L 65 36"
            fill="none"
            stroke={solid ? c.onPrimary : c.onPrimaryContainer}
            strokeWidth={3.5}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={CHECK_LENGTH}
            animatedProps={checkProps}
          />
          {!reduce &&
            Array.from({ length: 8 }, (_, index) => {
              const angle = index * (Math.PI / 4);
              return (
                <AnimatedParticle
                  key={index}
                  x={48 + Math.cos(angle) * 38}
                  y={48 + Math.sin(angle) * 38}
                  startX={48 + Math.cos(angle) * 22}
                  startY={48 + Math.sin(angle) * 22}
                  progress={particles}
                  color={c.primary}
                />
              );
            })}
        </Svg>
      </Pressable>
    </Animated.View>
  );
}

function AnimatedParticle({
  x,
  y,
  startX,
  startY,
  progress,
  color,
}: {
  x: number;
  y: number;
  startX: number;
  startY: number;
  progress: ReturnType<typeof useSharedValue<number>>;
  color: string;
}) {
  const props = useAnimatedProps(() => ({
    cx: startX + (x - startX) * progress.value,
    cy: startY + (y - startY) * progress.value,
    r: interpolate(progress.value, [0, 1], [2.3, 1]),
    opacity: interpolate(progress.value, [0, 0.06, 0.68, 1], [0, 1, 0.75, 0], Extrapolation.CLAMP),
  }));
  return <AnimatedCircle fill={color} animatedProps={props} />;
}

export function RollingDigits({ value, color, digitHeight = 20, digitWidth = 11, reduce = false }: { value: number | string; color: string; digitHeight?: number; digitWidth?: number; reduce?: boolean }) {
  const digits = String(value).split('');
  return (
    <View style={[styles.digits, { height: digitHeight }]} accessibilityLabel={String(value)}>
      {digits.map((digit, index) => (
        <RollingDigit key={index} digit={digit} color={color} digitHeight={digitHeight} digitWidth={digitWidth} reduce={reduce} />
      ))}
    </View>
  );
}

function RollingDigit({ digit, color, digitHeight, digitWidth, reduce }: { digit: string; color: string; digitHeight: number; digitWidth: number; reduce: boolean }) {
  const y = useSharedValue(0);
  useEffect(() => {
    y.value = reduce ? -Number(digit || 0) * digitHeight : withTiming(-Number(digit || 0) * digitHeight, { duration: 160, easing: EASE_OUT });
  }, [digit, digitHeight, reduce]);
  const style = useAnimatedStyle(() => ({ transform: [{ translateY: y.value }] }));
  return (
    <View style={[styles.digitWindow, { height: digitHeight, width: digitWidth }]}>
      <Animated.View style={style}>
        {Array.from({ length: 10 }, (_, n) => (
          <Text key={n} style={[styles.digit, { color, height: digitHeight, lineHeight: digitHeight, fontSize: Math.ceil(digitHeight * 0.8) }]}>
            {n}
          </Text>
        ))}
      </Animated.View>
    </View>
  );
}

export type TriageProgressCardProps = {
  completedCount: number;
  totalCount: number;
  label?: string;
  actionLabel?: string;
  onComplete?: () => void | Promise<void>;
};

export function TriageProgressCard({
  completedCount,
  totalCount,
  label,
  actionLabel,
  onComplete,
}: TriageProgressCardProps) {
  const { c, tr, reduce, scale } = useUI();
  const { fontScale } = useWindowDimensions();
  const [finishing, setFinishing] = useState(false);
  const finishTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const progress = triageProgress(completedCount, totalCount);
  const ring = useSharedValue(progress);
  useEffect(() => () => {
    if (finishTimer.current) clearTimeout(finishTimer.current);
  }, []);
  useEffect(() => {
    if (completedCount < totalCount) {
      if (finishTimer.current) clearTimeout(finishTimer.current);
      finishTimer.current = null;
      setFinishing(false);
    }
  }, [completedCount, totalCount]);
  const complete = useCallback(() => {
    if (reduce) {
      if (finishTimer.current) clearTimeout(finishTimer.current);
      finishTimer.current = null;
      setFinishing(false);
      return onComplete?.();
    }
    setFinishing(true);
    if (finishTimer.current) clearTimeout(finishTimer.current);
    finishTimer.current = setTimeout(() => {
      finishTimer.current = null;
      setFinishing(false);
    }, 620);
    return onComplete?.();
  }, [onComplete, reduce]);
  useEffect(() => {
    ring.value = reduce ? progress : withSpring(progress, SPRING_SNAPPY);
  }, [progress, reduce]);
  const ringProps = useAnimatedProps(() => ({
    strokeDashoffset: 2 * Math.PI * 18 * (1 - ring.value),
  }));
  const wash = useAnimatedStyle(() => ({
    backgroundColor: interpolateColor(
      ring.value,
      [0, 0.72, 1],
      [c.surfaceContainer, c.secondaryContainer, c.primaryContainer],
    ),
  }));
  const pct = Math.round(progress * 100);
  const digitHeight = Math.ceil(20 * scale * fontScale);
  const digitWidth = Math.ceil(10 * scale * fontScale);
  return (
    <Animated.View style={[styles.progressCapsule, wash]} accessibilityRole="summary" accessibilityLabel={`${completedCount} / ${totalCount} · ${pct}%`}>
      <Svg width={44} height={44}>
        <Circle cx={22} cy={22} r={18} fill="none" stroke={c.surfaceContainerHighest} strokeWidth={4} />
        <AnimatedCircle
          cx={22}
          cy={22}
          r={18}
          fill="none"
          stroke={c.primary}
          strokeWidth={4}
          strokeLinecap="round"
          strokeDasharray={2 * Math.PI * 18}
          rotation={-90}
          origin="22, 22"
          animatedProps={ringProps}
        />
        {progress >= 1 && (
          <Path
            d="M15 22.5l4.5 4.5L29 17"
            fill="none"
            stroke={c.primary}
            strokeWidth={2.8}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
      </Svg>
      <View style={styles.progressCopy}>
        <Text style={[styles.progressLabel, { color: c.onSurfaceVariant }]}>{label || tr('进度', 'Progress')}</Text>
        <View style={styles.progressNumbers}>
          <RollingDigits value={completedCount} color={c.onSurface} digitHeight={digitHeight} digitWidth={digitWidth} reduce={reduce} />
          <Text style={[styles.progressSlash, { color: c.onSurfaceVariant }]}> / {totalCount} · </Text>
          <RollingDigits value={pct} color={c.primary} digitHeight={digitHeight} digitWidth={digitWidth} reduce={reduce} />
          <Text style={[styles.progressPercent, { color: c.primary }]}>%</Text>
        </View>
      </View>
      {!!onComplete && (completedCount < totalCount || finishing) && (
        <CompletionButton
          label={actionLabel || tr('全部已读', 'Mark all read')}
          action={complete}
          completed={completedCount >= totalCount && finishing}
          resetAfter={false}
        />
      )}
    </Animated.View>
  );
}

export function StackedHighlightsDeck({
  list,
  onOpen,
  onAsk,
  onRefresh,
}: {
  list: Item[];
  onOpen?: (item: Item) => void;
  onAsk?: () => void;
  onRefresh?: () => void;
}) {
  const { c, tr, reduce, recordPressOrigin } = useUI();
  const [expanded, setExpanded] = useState(false);
  const [activeCardIndex, setActiveCardIndex] = useState(0);
  const leadOffset = useSharedValue(0);
  const leadMotion = useAnimatedStyle(() => ({
    transform: [{ translateX: leadOffset.value }],
  }));
  const toggle = () => {
    setExpanded((value) => !value);
    void hapticTick(reduce);
  };
  if (!list.length) return null;
  const cards = list.slice(0, 4);
  const lead = cards[activeCardIndex % cards.length] ?? cards[0];
  const cycle = (delta: number) => {
    if (expanded || cards.length < 2) return;
    setActiveCardIndex((current) => (current + delta + cards.length) % cards.length);
    void hapticTick(reduce);
  };
  const pan = Gesture.Pan()
    .enabled(!expanded && cards.length > 1)
    .activeOffsetX([-22, 22])
    .failOffsetY([-16, 16])
    .onUpdate((event) => {
      leadOffset.value = reduce ? 0 : rubberBand(event.translationX, 220, 0.25);
    })
    .onEnd((event, success) => {
      if (!success || Math.abs(event.translationX) < 22) return;
      const delta = event.translationX < 0 ? 1 : -1;
      if (reduce) {
        scheduleOnRN(cycle, delta);
        return;
      }
      leadOffset.value = withSpring(delta > 0 ? -28 : 28, SPRING_SNAPPY, (finished) => {
        if (!finished) return;
        scheduleOnRN(cycle, delta);
        leadOffset.value = withSpring(0, SPRING_SNAPPY);
      });
    });
  return (
    <GestureDetector gesture={pan}>
    <View style={[styles.deckWrap, { paddingBottom: expanded ? Math.max(0, cards.length * 8) : cards.length > 2 ? 14 : cards.length > 1 ? 7 : 0 }]}>
      <View style={[styles.deckBack, { backgroundColor: c.surfaceContainerHigh, transform: [{ translateY: 14 }, { scaleX: 0.92 }] }]} />
      {cards.length > 1 && <View style={[styles.deckBack, { backgroundColor: c.surfaceContainerHighest, transform: [{ translateY: 7 }, { scaleX: 0.96 }] }]} />}
      <View style={[styles.deckFront, { backgroundColor: c.secondaryContainer }]}>
        <View style={styles.deckTitleRow}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            onPressIn={(event) => recordPressOrigin(event.nativeEvent.pageX, event.nativeEvent.pageY)}
            onPress={toggle}
            style={styles.deckHeaderMain}
          >
            <Text style={[styles.deckTitle, { color: c.onSecondaryContainer }]}>✦ {tr('核心看点', 'Highlights')}</Text>
            <Text style={[styles.deckBadge, { color: c.onSecondaryContainer }]}>{expanded ? tr('收起', 'Collapse') : `${activeCardIndex + 1}/${cards.length} · ${tr('横滑切换', 'Swipe')}`}</Text>
          </Pressable>
          <View style={styles.deckActions}>
            <Pressable accessibilityRole="button" accessibilityLabel={tr('追问', 'Ask')} onPress={onAsk} hitSlop={8}>
              <Text style={[styles.deckAction, { color: c.onSecondaryContainer }]}>💬 {tr('追问', 'Ask')}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel={tr('刷新', 'Refresh')} onPress={onRefresh} hitSlop={8}>
              <Text style={[styles.deckAction, { color: c.onSecondaryContainer }]}>↻</Text>
            </Pressable>
          </View>
        </View>
        <Pressable
          accessibilityRole="button"
          onPressIn={(event) => recordPressOrigin(event.nativeEvent.pageX, event.nativeEvent.pageY)}
          onPress={toggle}
        >
          <Animated.View style={leadMotion}>
            <Text style={[styles.deckLead, { color: c.onSecondaryContainer }]} numberOfLines={expanded ? 3 : 2}>
              {exampleText(lead, lead.summaryText || lead.title, tr)}
            </Text>
          </Animated.View>
        </Pressable>
      </View>
      {expanded && cards.map((item, index) => <DeckCard key={item.id} item={item} index={index} expanded reduce={reduce} onOpen={onOpen} />)}
    </View>
    </GestureDetector>
  );
}

function DeckCard({ item, index, expanded, reduce, onOpen }: { item: Item; index: number; expanded: boolean; reduce: boolean; onOpen?: (item: Item) => void }) {
  const { c, tr, recordPressOrigin } = useUI();
  const fanStyle = useDeckCardStyle(index, expanded, reduce);
  return (
    <Animated.View style={[styles.deckCard, { backgroundColor: c.surfaceContainerLow }, fanStyle]}>
      <Pressable
        onPressIn={(event) => recordPressOrigin(event.nativeEvent.pageX, event.nativeEvent.pageY)}
        onPress={() => onOpen?.(item)}
        style={styles.deckCardPress}
      >
        <Text style={[styles.deckIndex, { backgroundColor: c.primary, color: c.onPrimary }]}>[{index + 1}]</Text>
        <View style={styles.deckCardCopy}>
          <Text style={[styles.deckSource, { color: c.onSurfaceVariant }]} numberOfLines={1}>{item.sourceTitle || item.platform || tr('收录', 'Captured')}</Text>
          <Text style={[styles.deckSummary, { color: c.onSurface }]} numberOfLines={3}>{exampleText(item, item.summaryText || item.title, tr)}</Text>
        </View>
      </Pressable>
    </Animated.View>
  );
}

function useDeckCardStyle(index: number, expanded: boolean, reduce: boolean) {
  return useAnimatedStyle(() => ({
    opacity: expanded ? 1 : 0,
    transform: [
      { translateY: reduce ? 0 : withSpring(expanded ? 0 : -12, SPRING_SNAPPY) },
      { scale: 1 },
    ],
  }));
}

export type SnapTimelineListProps<T> = {
  data: T[];
  renderItem: ListRenderItem<T>;
  getKey?: (item: T, index: number) => string;
  stride: number;
  segmentHeight?: number;
  onSnap?: (index: number) => void;
};

export function SnapTimelineList<T>({ data, renderItem, getKey, stride, segmentHeight = stride, onSnap }: SnapTimelineListProps<T>) {
  const { c, reduce } = useUI();
  const [active, setActive] = useState(0);
  const onScroll = useAnimatedScrollHandler((event) => {
    // Keep this handler on the UI thread. Animated.FlatList is required for Fabric.
  });
  const settled = useRef(-1);
  const settle = (offset: number) => {
    const next = resolveSnapTimelineIndex(offset, stride, data.length);
    if (settled.current === next) return;
    settled.current = next;
    setActive(next);
    onSnap?.(next);
    void hapticTick(reduce);
  };
  return (
    <View style={styles.timelineWrap}>
      <Animated.FlatList
        data={data}
        renderItem={(info) => (
          <TimelineRow active={active === info.index} height={segmentHeight} color={c.primary} track={c.outlineVariant} reduce={reduce}>
            {renderItem(info)}
          </TimelineRow>
        )}
        keyExtractor={(item, index) => getKey?.(item, index) || String(index)}
        snapToInterval={stride}
        snapToAlignment="start"
        decelerationRate="fast"
        onScroll={onScroll}
        onMomentumScrollEnd={(event) => settle(event.nativeEvent.contentOffset.y)}
        onScrollEndDrag={(event) => {
          if (Math.abs(event.nativeEvent.velocity?.y ?? 0) < 0.12) settle(event.nativeEvent.contentOffset.y);
        }}
        scrollEventThrottle={16}
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingLeft: 10 }}
      />
    </View>
  );
}

function TimelineRow({ children, active, height, color, track, reduce }: { children: React.ReactNode; active: boolean; height: number; color: string; track: string; reduce: boolean }) {
  const dash = useSharedValue(active ? 0 : height);
  useEffect(() => {
    dash.value = reduce ? (active ? 0 : height) : withTiming(active ? 0 : height, { duration: 220, easing: EASE_OUT });
  }, [active, height, reduce]);
  const props = useAnimatedProps(() => ({ strokeDashoffset: dash.value }));
  return (
    <View style={[styles.timelineRow, { minHeight: height }]}>
      <Svg width={36} height={height} pointerEvents="none" style={styles.timelineRail}>
        <Path d={`M 18 0 V ${height}`} stroke={track} strokeWidth={2} fill="none" />
        <AnimatedPath d={`M 18 0 V ${height}`} stroke={color} strokeWidth={3} strokeLinecap="round" fill="none" strokeDasharray={height} animatedProps={props} />
        <Circle cx={18} cy={height / 2} r={active ? 5 : 4} fill={active ? color : track} />
      </Svg>
      <View style={styles.timelineRowContent}>{children}</View>
    </View>
  );
}

export type InertialWheelPickerProps<T> = {
  options: T[];
  value: T;
  itemHeight?: number;
  format?: (value: T) => string;
  onChange: (value: T, index: number) => void;
};

function WheelRow<T>({ option, index, itemHeight, offset, format, active, color, activeColor }: { option: T; index: number; itemHeight: number; offset: ReturnType<typeof useSharedValue<number>>; format: (value: T) => string; active: boolean; color: string; activeColor: string }) {
  const row = useAnimatedStyle(() => {
    const distance = Math.abs(offset.value / itemHeight - index);
    return {
      opacity: interpolate(distance, [0, 1, 2], [1, 0.62, 0.28], Extrapolation.CLAMP),
      transform: [{ scale: interpolate(distance, [0, 1, 2], [1.05, 0.92, 0.82], Extrapolation.CLAMP) }],
    };
  });
  return (
    <Animated.View style={[{ height: itemHeight, justifyContent: 'center', backgroundColor: 'transparent' }, row]}>
      <Text allowFontScaling={false} style={[styles.wheelLabel, { color: active ? activeColor : color, fontWeight: active ? '800' : '500', lineHeight: itemHeight }]}>
        {format(option)}
      </Text>
    </Animated.View>
  );
}

export function InertialWheelPicker<T>({ options, value, itemHeight = 44, format = String, onChange }: InertialWheelPickerProps<T>) {
  const { c, reduce } = useUI();
  const initial = Math.max(0, options.findIndex((option) => option === value));
  const wheelHeight = Math.min(200, Math.max(180, itemHeight * 4));
  const offset = useSharedValue(initial * itemHeight);
  const start = useSharedValue(offset.value);
  const tickIndex = useSharedValue(initial);
  const committedIndex = useSharedValue(initial);
  const [activeIdx, setActiveIdx] = useState(initial);
  useEffect(() => {
    const next = Math.max(0, options.findIndex((option) => option === value));
    offset.value = next * itemHeight;
    start.value = next * itemHeight;
    tickIndex.value = next;
    committedIndex.value = next;
    setActiveIdx(next);
  }, [value, itemHeight, options]);
  const commit = useCallback((index: number) => onChange(options[index], index), [onChange, options]);
  const pan = Gesture.Pan()
    .onStart(() => {
      start.value = offset.value;
    })
    .onUpdate((event) => {
      const raw = start.value - event.translationY;
      const min = 0;
      const max = Math.max(0, (options.length - 1) * itemHeight);
      offset.value = raw < min ? rubberBand(raw - min, itemHeight * 2) : raw > max ? max + rubberBand(raw - max, itemHeight * 2) : raw;
      const currentNotch = Math.min(options.length - 1, Math.max(0, Math.round(offset.value / itemHeight)));
      if (currentNotch !== tickIndex.value) {
        tickIndex.value = currentNotch;
        scheduleOnRN(setActiveIdx, currentNotch);
        scheduleOnRN(hapticTick, reduce);
      }
    })
    .onEnd((event) => {
      const targetIndex = resolveWheelSnapIndex(offset.value, -event.velocityY, itemHeight, options.length);
      offset.value = reduce ? targetIndex * itemHeight : withSpring(targetIndex * itemHeight, SPRING_SNAPPY);
      if (targetIndex !== tickIndex.value) {
        tickIndex.value = targetIndex;
        scheduleOnRN(setActiveIdx, targetIndex);
        scheduleOnRN(hapticTick, reduce);
      }
      if (targetIndex !== committedIndex.value) {
        committedIndex.value = targetIndex;
        scheduleOnRN(commit, targetIndex);
      }
    });
  const center = (wheelHeight - itemHeight) / 2;
  const translate = useAnimatedStyle(() => ({ transform: [{ translateY: center - offset.value }] }));
  const select = (index: number) => {
    const next = Math.min(options.length - 1, Math.max(0, index));
    offset.value = reduce ? next * itemHeight : withSpring(next * itemHeight, SPRING_SNAPPY);
    tickIndex.value = next;
    committedIndex.value = next;
    setActiveIdx(next);
    void hapticTick(reduce);
    onChange(options[next], next);
  };
  const adjust = (direction: number) => select((committedIndex.value || 0) + direction);
  return (
    <View
      accessible
      accessibilityRole="adjustable"
      accessibilityValue={{ text: format(options[committedIndex.value] ?? options[0]) }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={(event: AccessibilityActionEvent) => adjust(event.nativeEvent.actionName === 'increment' ? 1 : -1)}
      style={[styles.wheel, { height: wheelHeight, backgroundColor: c.surfaceContainerLow }]}
    >
      <View pointerEvents="none" style={[styles.wheelReticle, { top: center, height: itemHeight, backgroundColor: c.secondaryContainer }]} />
      <GestureDetector gesture={pan}>
        <Animated.View style={[translate, { zIndex: 1 }]}>
          {options.map((option, index) => (
            <Pressable key={index} onPress={() => select(index)} style={{ height: itemHeight, backgroundColor: 'transparent' }}>
              <WheelRow option={option} index={index} itemHeight={itemHeight} offset={offset} format={format} active={index === activeIdx} color={c.onSurfaceVariant} activeColor={c.onSecondaryContainer} />
            </Pressable>
          ))}
        </Animated.View>
      </GestureDetector>
      <LinearGradient pointerEvents="none" colors={[c.surfaceContainerLow + 'FF', c.surfaceContainerLow + '00']} style={[styles.wheelFadeTop, { height: center }]} />
      <LinearGradient pointerEvents="none" colors={[c.surfaceContainerLow + '00', c.surfaceContainerLow + 'FF']} style={[styles.wheelFadeBottom, { height: center }]} />
    </View>
  );
}

export type CircularRevealOverlayProps = {
  visible: boolean;
  origin: { x: number; y: number };
  color: string;
  haloColor?: string;
  onFinished?: () => void;
};

export function CircularRevealOverlay({ visible, origin, color, haloColor, onFinished }: CircularRevealOverlayProps) {
  const { reduce } = useUI();
  const { width, height } = require('react-native').useWindowDimensions() as { width: number; height: number };
  const radius = useSharedValue(visible && !reduce ? 20 : circularRevealRadius(width, height, origin.x, origin.y));
  const alpha = useSharedValue(visible && !reduce ? 1 : 0);
  useEffect(() => {
    if (!visible) {
      alpha.value = 0;
      return;
    }
    if (reduce) {
      alpha.value = 0;
      onFinished?.();
      return;
    }
    radius.value = 20;
    alpha.value = 1;
    const target = circularRevealRadius(width, height, origin.x, origin.y);
    radius.value = withTiming(target, { duration: 270, easing: EASE_OUT }, (finished) => {
      if (finished) {
        alpha.value = withTiming(0, { duration: 90 });
        if (onFinished) scheduleOnRN(onFinished);
      }
    });
  }, [origin.x, origin.y, visible, reduce, width, height, onFinished]);
  const curtain = useAnimatedProps(() => ({
    d: `M0 0H${width}V${height}H0Z M${origin.x - radius.value} ${origin.y}a${radius.value} ${radius.value} 0 1 0 ${radius.value * 2} 0a${radius.value} ${radius.value} 0 1 0 -${radius.value * 2} 0Z`,
    fillOpacity: alpha.value * 0.38,
  }));
  const halo = useAnimatedProps(() => ({
    cx: origin.x,
    cy: origin.y,
    r: radius.value,
    opacity: alpha.value * 0.82,
  }));
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <Svg width={width} height={height} style={StyleSheet.absoluteFill} pointerEvents="none">
        <AnimatedPath animatedProps={curtain} fill={color} fillRule="evenodd" />
        <AnimatedCircle animatedProps={halo} fill="none" stroke={haloColor || color} strokeWidth={2.2} />
      </Svg>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  completion: { minHeight: 48, minWidth: 48, borderRadius: 24, overflow: 'visible', alignSelf: 'flex-start' },
  completionPress: { minHeight: 48, height: 48, paddingHorizontal: 18, borderRadius: 24, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, overflow: 'visible' },
  completionSvg: { position: 'absolute', left: '50%', top: '50%', marginLeft: -48, marginTop: -48, overflow: 'visible' },
  completionLabel: { fontSize: 14, fontWeight: '700' },
  digits: { flexDirection: 'row', height: 20, overflow: 'hidden' },
  digitWindow: { height: 20, overflow: 'hidden' },
  digit: { height: 20, lineHeight: 20, fontSize: 16, fontVariant: ['tabular-nums'], textAlign: 'center' },
  progressCapsule: { minHeight: 64, marginHorizontal: 14, marginVertical: 6, padding: 10, borderRadius: 22, flexDirection: 'row', alignItems: 'center', gap: 10 },
  progressCopy: { flex: 1, gap: 2 },
  progressLabel: { fontSize: 11, fontWeight: '600' },
  progressNumbers: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  progressSlash: { fontSize: 14, fontVariant: ['tabular-nums'] },
  progressPercent: { marginLeft: 0, fontSize: 13, fontWeight: '700', fontVariant: ['tabular-nums'] },
  deckWrap: { marginHorizontal: 14, marginVertical: 6, position: 'relative' },
  deckBack: { position: 'absolute', left: 0, right: 0, top: 0, height: 116, borderRadius: 22 },
  deckFront: { minHeight: 116, borderRadius: 22, padding: 16, gap: 10, zIndex: 2 },
  deckTitleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  deckHeaderMain: { flex: 1, gap: 3 },
  deckActions: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  deckAction: { fontSize: 12, fontWeight: '700' },
  deckTitle: { fontSize: 16, fontWeight: '800' },
  deckBadge: { fontSize: 12, fontWeight: '700' },
  deckLead: { fontSize: 14, lineHeight: 20 },
  deckCard: { minHeight: 78, borderRadius: 18, overflow: 'hidden', marginTop: 8 },
  deckCardPress: { minHeight: 78, padding: 13, flexDirection: 'row', gap: 10, alignItems: 'flex-start' },
  deckIndex: { paddingHorizontal: 7, paddingVertical: 4, borderRadius: 999, fontSize: 12, fontWeight: '800' },
  deckCardCopy: { flex: 1, gap: 3 },
  deckSource: { fontSize: 11, fontWeight: '600' },
  deckSummary: { fontSize: 14, lineHeight: 19 },
  timelineWrap: { flex: 1, position: 'relative' },
  timelineSpine: { position: 'absolute', left: 0, top: 0, bottom: 0, zIndex: 2 },
  timelineRow: { flexDirection: 'row', width: '100%' },
  timelineRail: { marginLeft: 0 },
  timelineRowContent: { flex: 1 },
  wheel: { overflow: 'hidden', borderRadius: 24, backgroundColor: 'transparent', position: 'relative' },
  wheelReticle: { position: 'absolute', left: 8, right: 8, borderRadius: 14, zIndex: 0 },
  wheelFadeTop: { position: 'absolute', left: 0, right: 0, top: 0, zIndex: 2 },
  wheelFadeBottom: { position: 'absolute', left: 0, right: 0, bottom: 0, zIndex: 2 },
  wheelLabel: { textAlign: 'center', fontSize: 17, fontVariant: ['tabular-nums'] },
});
