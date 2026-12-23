import { isPrerollDuration, MAX_PREROLL_SEC, MIN_FEATURE_SEC } from '../shared/reading.js';
import type { MediaProgressInput } from '../shared/types.js';

type Position = Pick<MediaProgressInput, 'positionSec' | 'durationSec'>;

export function resumePosition(progress: Position | null): number | null {
  if (!progress) return null;
  const { positionSec, durationSec } = progress;
  return Number.isFinite(positionSec) &&
    Number.isFinite(durationSec) &&
    positionSec >= 5 &&
    positionSec < durationSec - 10
    ? positionSec
    : null;
}

// WebContents.executeJavaScript can wait for did-stop-loading. Target the live
// frame directly so slow images/analytics cannot hold up a pause or a seek.
async function evaluatePlayer(wc: Electron.WebContents, code: string, deadline: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    if (wc.isDestroyed()) return null;
    const frame = wc.mainFrame;
    return await Promise.race([
      frame?.executeJavaScript ? frame.executeJavaScript(code) : wc.executeJavaScript(code),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), deadline);
        timer.unref();
      }),
    ]);
  } catch {
    // A navigation or a closing frame can invalidate an in-flight read.
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const primaryPlayer = `
  const media = document.querySelectorAll('video, audio');
  let primary = null, playing = false;
  for (let i = 0; i < Math.min(media.length, 128); i++) {
    const el = media[i];
    const active = !el.paused && !el.ended;
    if (Number.isFinite(el.duration) && el.duration > 0 &&
        (!primary || (active && !playing) || (active === playing && el.duration > primary.duration))) {
      primary = el;
      playing = active;
    }
    if (pause && active) el.pause();
  }
  // YouTube keeps an empty ad module mounted between ads. Only count an
  // active class or a visible overlay, never the empty container itself.
  const adActive = !!document.querySelector?.('.ad-showing, .ad-interrupting, .bpx-state-ad') ||
    [
      '.ytp-ad-player-overlay', '.ytp-ad-module > :not(:empty)', '#adModule:not(:empty)',
      '.bpx-player-ad-wrap', '.bpx-player-ad-overlay', '.bpx-player-preview-wrap',
      '.bilibili-player-video-ad', '.bilibili-player-video-preview', '.bpx-player-trial-watch'
    ].some(selector => {
      const overlay = document.querySelector?.(selector);
      return overlay && !overlay.hidden && overlay.getAttribute?.('aria-hidden') !== 'true' &&
        (overlay.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) ?? true);
    });`;

export async function samplePlayback(wc: Electron.WebContents, pause: boolean, expectedDuration = 0) {
  const result = await evaluatePlayer(
    wc,
    `(() => {
    const pause = ${pause};
    ${primaryPlayer}
    return !adActive && primary && { currentTimeSec: primary.currentTime, durationSec: primary.duration,
      isPlaying: playing && !pause };
  })()`,
    750
  );
  if (!result || typeof result !== 'object') return null;
  const { currentTimeSec, durationSec, isPlaying, adActive } = result as Record<string, unknown>;
  if (
    typeof currentTimeSec !== 'number' ||
    !Number.isFinite(currentTimeSec) ||
    currentTimeSec < 0 ||
    typeof durationSec !== 'number' ||
    !Number.isFinite(durationSec) ||
    durationSec <= 0 ||
    adActive === true ||
    isPrerollDuration(durationSec, expectedDuration) ||
    currentTimeSec > durationSec
  )
    return null;
  return { positionSec: currentTimeSec, durationSec, isPlaying: !pause && isPlaying === true };
}

export async function resumePlayback(
  wc: Electron.WebContents, position: number, expectedDuration = 0
): Promise<boolean | 'retry'> {
  if (!Number.isFinite(position) || position < 5) return false;
  const result = await evaluatePlayer(
    wc,
    `(async () => {
    const position = ${position};
    const expected = ${Number.isFinite(expectedDuration) ? expectedDuration : 0};
    const deadline = Date.now() + 8000;
    const pause = false;
    let sought = false;
    const onSeek = () => { sought = true; };
    document.addEventListener('seeking', onSeek, true);
    try {
      for (let n = 0; n < 40 && Date.now() < deadline && !sought; n++) {
        ${primaryPlayer}
        if (adActive || (primary && expected >= ${MIN_FEATURE_SEC} &&
            primary.duration <= ${MAX_PREROLL_SEC} && primary.duration < expected / 2)) return 'retry';
        if (primary && primary.readyState >= 1 && position < primary.duration - 10) {
          if (primary.seeking || primary.currentTime > 3) return false;
          primary.currentTime = position;
          return true;
        }
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      return !sought && expected > 0 ? 'retry' : false;
    } finally {
      document.removeEventListener('seeking', onSeek, true);
    }
  })()`,
    8250
  );
  return result === 'retry' || result === null ? 'retry' : result === true;
}
