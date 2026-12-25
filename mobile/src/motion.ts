export const SPRING_PRESS = { stiffness: 520, damping: 34, mass: 0.7 };
export const SPRING_SNAPPY = { stiffness: 380, damping: 30, mass: 0.85 };
export const SPRING_SHEET = { stiffness: 340, damping: 33, mass: 0.9 };
export const SPRING_POP = { stiffness: 460, damping: 18, mass: 0.75 };

export function rubberBand(offset: number, dimension: number, coeff = 0.34) {
  'worklet';
  return (
    (1 - 1 / ((Math.abs(offset) * coeff) / Math.max(1, dimension) + 1)) * dimension * Math.sign(offset)
  );
}

export const CARD_TRAY_WIDTH = 192;
export const CARD_READ_THRESHOLD = 76;
export const CARD_STAR_COMMIT_THRESHOLD = 196;
export const OPEN_TRAY_STAR_PULL = CARD_STAR_COMMIT_THRESHOLD - CARD_TRAY_WIDTH + 68;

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
  if (dy > Math.min(136, Math.max(72, sheetHeight * 0.26)) || (dy > 28 && vy > 680)) return 'dismiss';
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
