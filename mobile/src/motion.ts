export const SPRING_PRESS = { stiffness: 520, damping: 34, mass: 0.7 };
export const SPRING_SNAPPY = { stiffness: 380, damping: 30, mass: 0.85 };
export const SPRING_SHEET = { stiffness: 340, damping: 33, mass: 0.9 };
export const SPRING_POP = { stiffness: 460, damping: 18, mass: 0.75 };

export function rubberBand(offset: number, dimension: number, coeff = 0.34) {
  'worklet';
  return (
    (1 - 1 / ((Math.abs(offset) * coeff) / Math.max(1, dimension) + 1)) *
    dimension *
    Math.sign(offset)
  );
}

export const CARD_TRAY_WIDTH = 234;
export const CARD_READ_THRESHOLD = 76;
export const CARD_STAR_COMMIT_THRESHOLD = 196;
export const OPEN_TRAY_STAR_PULL = 72;

// dx is relative to the start of this drag, including when the tray was already open.
export function resolveCardSwipe(
  dx: number,
  vx: number,
  trayOpen: boolean,
): 'toggleRead' | 'toggleStar' | 'openTray' | 'close' {
  'worklet';
  if (trayOpen) {
    if (dx > 36 || vx > 380) return 'close';
    if (dx < -OPEN_TRAY_STAR_PULL || vx < -1100) return 'toggleStar';
    return dx < -24 ? 'openTray' : 'close';
  }
  if (dx >= CARD_READ_THRESHOLD || (dx > 34 && vx > 620)) return 'toggleRead';
  if (dx <= -CARD_STAR_COMMIT_THRESHOLD || (dx < -96 && vx < -980)) return 'toggleStar';
  if (dx <= -56 || (dx < -28 && vx < -500)) return 'openTray';
  return 'close';
}

export function resolveSheetGesture(
  mode: 'auto' | 'half' | 'full',
  tall: boolean,
  dy: number,
  vy: number,
  sheetHeight: number,
): 'dismiss' | 'expand' | 'collapse' | 'stay' {
  'worklet';
  if (mode === 'half') {
    if (!tall && (dy < -52 || (dy < -20 && vy < -520))) return 'expand';
    if (tall && (dy > 64 || (dy > 24 && vy > 560)))
      return dy > Math.max(220, sheetHeight * 0.52) || vy > 1450 ? 'dismiss' : 'collapse';
  }
  if (dy > Math.min(136, Math.max(72, sheetHeight * 0.26)) || (dy > 28 && vy > 680))
    return 'dismiss';
  return 'stay';
}

export function resolveEdgeSwipeBack(dx: number, vx: number, width: number) {
  'worklet';
  return dx > Math.min(112, width * 0.29) || (dx > 40 && vx > 560);
}

export function resolveMiniPlayerSwipe(dy: number, vy: number): 'expand' | 'stay' {
  'worklet';
  return dy < -26 || (dy < -10 && vy < -400) ? 'expand' : 'stay';
}

export function resolveRootTabSwipe(dx: number, vx: number, currentTab: number, tabCount = 4) {
  'worklet';
  if (dx < -64 || (dx < -28 && vx < -540)) return Math.min(tabCount - 1, currentTab + 1);
  if (dx > 64 || (dx > 28 && vx > 540)) return Math.max(0, currentTab - 1);
  return currentTab;
}

export const NEXT_ARTICLE_PULL_PX = 68;
export function resolvePullNext(overscrollY: number) {
  'worklet';
  return overscrollY >= NEXT_ARTICLE_PULL_PX;
}

/** Resolve the card that owns a snapped scroll position. Pure and worklet-safe. */
export function resolveSnapTimelineIndex(offsetY: number, stride: number, count: number) {
  'worklet';
  if (!count || !Number.isFinite(stride) || stride <= 0) return 0;
  return Math.min(count - 1, Math.max(0, Math.round(Math.max(0, offsetY) / stride)));
}

/** Return the visible progress of a timeline segment as a dash offset. */
export function resolveTimelineDashOffset(segmentHeight: number, progress: number) {
  'worklet';
  const height = Math.max(0, segmentHeight);
  return height * (1 - Math.min(1, Math.max(0, progress)));
}

/** Resolve the nearest wheel detent, giving a quick flick one extra notch. */
export function resolveWheelSnapIndex(
  offset: number,
  velocity: number,
  itemHeight: number,
  count: number,
) {
  'worklet';
  if (!count || !Number.isFinite(itemHeight) || itemHeight <= 0) return 0;
  const projected = offset + velocity * 0.16;
  return Math.min(count - 1, Math.max(0, Math.round(projected / itemHeight)));
}

/** The largest radius needed to cover a viewport from a press origin. */
export function circularRevealRadius(
  width: number,
  height: number,
  originX: number,
  originY: number,
) {
  'worklet';
  const x = Math.max(0, Math.min(width, originX));
  const y = Math.max(0, Math.min(height, originY));
  return Math.hypot(Math.max(x, width - x), Math.max(y, height - y));
}

/** Pure geometry shared by motion tests and the reveal viewport contract. */
export function circularRevealViewportGeometry(
  width: number,
  height: number,
  originX: number,
  originY: number,
  progress: number,
) {
  const x = Math.max(0, Math.min(width, originX));
  const y = Math.max(0, Math.min(height, originY));
  const rMax = Math.max(1, Math.hypot(Math.max(x, width - x), Math.max(y, height - y)));
  const minScale = Math.min(0.16, Math.max(0.025, 28 / rMax));
  const t = Math.max(0, Math.min(1, progress));
  const scale = minScale + (1 - minScale) * t;
  const translateX = (width / 2 - x) * (1 / scale - 1);
  const translateY = (height / 2 - y) * (1 / scale - 1);
  return {
    x,
    y,
    rMax,
    minScale,
    scale,
    radius: rMax * scale,
    translateX,
    translateY,
    map(pointX: number, pointY: number) {
      // Inner content is inverse-scaled around the viewport center, then
      // shifted so the outer aperture's scale remains anchored at the press.
      const innerX = width / 2 + (pointX - width / 2) / scale + translateX;
      const innerY = height / 2 + (pointY - height / 2) / scale + translateY;
      const outerX = rMax - x + innerX;
      const outerY = rMax - y + innerY;
      return {
        x: x + scale * (outerX - rMax),
        y: y + scale * (outerY - rMax),
      };
    },
  };
}

/** Stable progress values shared by the ring, odometer, and capsule wash. */
export function triageProgress(completedCount: number, totalCount: number) {
  'worklet';
  const total = Math.max(0, totalCount);
  const completed = Math.max(0, Math.min(total, completedCount));
  return total ? completed / total : 0;
}
