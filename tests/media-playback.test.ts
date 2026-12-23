import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resumePlayback, resumePosition, samplePlayback } from '../src/electron/media-playback.js';

function player(currentTime: number, duration: number, paused = false) {
  return {
    currentTime,
    duration,
    paused,
    readyState: 1,
    seeking: false,
    pause() {
      this.paused = true;
    },
  };
}

function frame(...media: ReturnType<typeof player>[]) {
  const document = Object.assign(new EventTarget(), { querySelectorAll: () => media });
  const mainFrame = {
    executeJavaScript: (code: string) => runInNewContext(code, { document, setTimeout, Date }),
  };
  return {
    wc: { mainFrame, isDestroyed: () => false } as unknown as Electron.WebContents,
    document,
  };
}

describe('HTML5 playback', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    [0, 100, null],
    [4.999, 100, null],
    [5, 100, 5],
    [89.99, 100, 89.99],
    [90, 100, null],
    [99, 100, null],
    [10, 0, null],
    [NaN, 90, null],
    [5, Infinity, null],
  ])('bounds a saved seek at %s / %s', (positionSec, durationSec, expected) => {
    expect(resumePosition({ positionSec, durationSec })).toBe(expected);
  });

  it('samples the longest active element, pauses all, and validates untrusted values', async () => {
    const media = [player(1, 15), player(13, 60), player(25, 240, true), player(0, Infinity)];
    const { wc } = frame(...media);
    expect(await samplePlayback(wc, false)).toEqual({
      positionSec: 13,
      durationSec: 60,
      isPlaying: true,
    });
    expect(await samplePlayback(wc, true)).toEqual({
      positionSec: 13,
      durationSec: 60,
      isPlaying: false,
    });
    expect(media.every((el) => el.paused)).toBe(true);
    expect(await samplePlayback(wc, true)).toMatchObject({ positionSec: 25, durationSec: 240 });
    expect(await samplePlayback(frame(player(NaN, 100)).wc, true)).toBeNull();
    expect(await samplePlayback(frame(player(2, Infinity)).wc, true)).toBeNull();
  });

  it.each(['.ad-showing', '.ytp-ad-player-overlay', '#adModule', '.bpx-player-preview-wrap'])(
    'leaves the checkpoint pending while %s is visible even on a full-length player',
    async (selector) => {
      const video = player(1, 3600);
      const { wc, document } = frame(video);
      let active = true;
      Object.assign(document, {
        querySelector: (query: string) => active && query.includes(selector) ? {} : null,
      });
      expect(await samplePlayback(wc, false, 3600)).toBeNull();
      expect(await resumePlayback(wc, 850, 3600)).toBe('retry');
      expect(video.currentTime).toBe(1);
      active = false;
      expect(await resumePlayback(wc, 850, 3600)).toBe(true);
      expect(video.currentTime).toBe(850);
    }
  );

  it('waits for metadata and leaves both prior and intervening manual seeks alone', async () => {
    vi.useFakeTimers();
    const video = player(0, 600);
    const { wc, document } = frame(video);
    video.readyState = 0;
    const resumed = resumePlayback(wc, 263);
    expect(video.currentTime).toBe(0);
    video.readyState = 1;
    await vi.advanceTimersByTimeAsync(250);
    expect(await resumed).toBe(true);
    expect(video.currentTime).toBe(263);
    video.currentTime = 30;
    expect(await resumePlayback(wc, 263)).toBe(false);
    video.currentTime = video.readyState = 0;
    const manual = resumePlayback(wc, 263);
    document.dispatchEvent(new Event('seeking'));
    video.readyState = 1;
    video.currentTime = 2;
    await vi.advanceTimersByTimeAsync(300);
    expect(await manual).toBe(false);
    expect(video.currentTime).toBe(2);
    const missing = resumePlayback(frame().wc, 263);
    await vi.advanceTimersByTimeAsync(8000);
    expect(await missing).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
