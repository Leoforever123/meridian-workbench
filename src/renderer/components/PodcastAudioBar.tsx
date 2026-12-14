import { Pause, Play, RotateCcw, RotateCw, Volume2, X } from 'lucide-react';
import React from 'react';
import type { FeedItem } from '../../shared/types.js';
import { parseStrictPublicHttpsUrl } from '../../shared/url-policy.js';
import { formatClockSeconds } from '../meridian-api.js';

export interface PodcastAudioBarProps {
  episode: FeedItem | null;
  seekRequest: { sec: number; nonce: number } | null;
  playToggleNonce: number;
  onClose: () => void;
}

const SPEED_STEPS = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;

export const PodcastAudioBar: React.FC<PodcastAudioBarProps> = ({
  episode,
  seekRequest,
  playToggleNonce,
  onClose,
}) => {
  const audioRef = React.useRef<HTMLAudioElement | null>(null);
  const [isPlaying, setIsPlaying] = React.useState(false);
  const [currentTime, setCurrentTime] = React.useState(0);
  const [duration, setDuration] = React.useState(0);
  const [speedIdx, setSpeedIdx] = React.useState(1);
  const [audioError, setAudioError] = React.useState<string | null>(null);

  const audioSrc = React.useMemo(
    () =>
      episode?.mediaUrl ? (parseStrictPublicHttpsUrl(episode.mediaUrl)?.toString() ?? null) : null,
    [episode?.mediaUrl]
  );

  React.useEffect(() => {
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(episode?.durationSec ?? 0);
    setAudioError(null);
  }, [episode?.id, episode?.durationSec]);

  React.useEffect(() => {
    if (!seekRequest || !audioRef.current) {
      return;
    }
    const clamped = Math.max(0, seekRequest.sec);
    audioRef.current.currentTime = clamped;
    setCurrentTime(clamped);
    void audioRef.current.play().catch(() => {
      setAudioError('音频流需手动点击播放或检查网络连接');
    });
  }, [seekRequest]);

  const lastNonceRef = React.useRef(playToggleNonce);
  React.useEffect(() => {
    if (playToggleNonce === lastNonceRef.current) {
      return;
    }
    lastNonceRef.current = playToggleNonce;
    const el = audioRef.current;
    if (!el || !audioSrc) return;
    if (el.paused) {
      void el.play().catch(() => undefined);
    } else {
      el.pause();
    }
  }, [playToggleNonce, audioSrc]);

  if (!episode || !audioSrc) {
    return null;
  }

  const togglePlay = () => {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) {
      setAudioError(null);
      void el.play().catch(() => {
        setAudioError('播客音频流加载受阻，请检查网络或切换外置播放');
      });
    } else {
      el.pause();
    }
  };

  const skipBy = (deltaSec: number) => {
    const el = audioRef.current;
    if (!el) return;
    const maxDur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : duration || 36000;
    const next = Math.max(0, Math.min(maxDur, el.currentTime + deltaSec));
    el.currentTime = next;
    setCurrentTime(next);
  };

  const cycleSpeed = () => {
    const nextIdx = (speedIdx + 1) % SPEED_STEPS.length;
    setSpeedIdx(nextIdx);
    const rate = SPEED_STEPS[nextIdx]!;
    if (audioRef.current) {
      audioRef.current.playbackRate = rate;
    }
  };

  const effectiveDuration = duration > 0 ? duration : Math.max(currentTime, episode.durationSec ?? 1);

  return (
    <footer className="podcast-audio-bar" aria-label="持久化播客音频播放栏">
      <audio
        ref={audioRef}
        src={audioSrc}
        preload="metadata"
        onPlay={() => setIsPlaying(true)}
        onPause={() => setIsPlaying(false)}
        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => {
          if (Number.isFinite(e.currentTarget.duration) && e.currentTarget.duration > 0) {
            setDuration(e.currentTarget.duration);
          }
          e.currentTarget.playbackRate = SPEED_STEPS[speedIdx]!;
        }}
        onError={() => setAudioError('音频加载失败（可能受源站防盗链或网络限制）')}
      />

      <div className="audio-transport-group">
        <button
          type="button"
          className="btn btn-compact btn-primary"
          onClick={togglePlay}
          aria-label={isPlaying ? '暂停播客' : '播放播客'}
        >
          {isPlaying ? <Pause size={13} /> : <Play size={13} />}
        </button>
        <button
          type="button"
          className="btn btn-compact audio-skip-btn"
          onClick={() => skipBy(-15)}
          title="后退 15 秒"
          aria-label="后退 15 秒"
        >
          <RotateCcw size={12} />
          15s
        </button>
        <button
          type="button"
          className="btn btn-compact audio-skip-btn"
          onClick={() => skipBy(30)}
          title="快进 30 秒"
          aria-label="快进 30 秒"
        >
          <RotateCw size={12} />
          30s
        </button>
      </div>

      <div className="audio-track-info">
        <div className="audio-track-title" title={episode.title}>
          <Volume2 size={12} style={{ verticalAlign: '-1px', marginRight: '5px' }} />
          {episode.title}
        </div>
        <div className="audio-track-sub">
          {audioError ? (
            <span style={{ color: 'var(--semantic-caution)' }}>{audioError}</span>
          ) : (
            episode.sourceTitle || episode.author || 'Podcast RSS Stream'
          )}
        </div>
      </div>

      <div className="audio-scrubber-group">
        <span className="tabular audio-time" style={{ color: 'var(--ink-secondary)' }}>
          {formatClockSeconds(currentTime)}
        </span>
        <input
          type="range"
          className="audio-range"
          aria-label="播客播放进度"
          min={0}
          max={Math.max(1, Math.round(effectiveDuration))}
          value={Math.min(Math.round(effectiveDuration), Math.round(currentTime))}
          onChange={(e) => {
            const targetSec = Number(e.target.value);
            if (audioRef.current) {
              audioRef.current.currentTime = targetSec;
            }
            setCurrentTime(targetSec);
          }}
        />
        <span className="tabular audio-time" style={{ color: 'var(--ink-tertiary)' }}>
          {formatClockSeconds(effectiveDuration)}
        </span>
      </div>

      <div className="audio-actions-group">
        <button
          type="button"
          className="btn btn-compact tabular"
          onClick={cycleSpeed}
          title="切换播放倍速"
        >
          {SPEED_STEPS[speedIdx]}x
        </button>
        <button
          type="button"
          className="btn btn-compact btn-ghost"
          onClick={() => {
            audioRef.current?.pause();
            onClose();
          }}
          aria-label="关闭播客播放栏"
          title="收起播放栏"
        >
          <X size={14} />
        </button>
      </div>
    </footer>
  );
};
