import { useStrings } from '../i18n/index.js';
import { Pause, Play, RotateCcw, RotateCw, Volume2, X } from 'lucide-react';
import React from 'react';
import type { FeedItem } from '../../shared/types.js';
import { parseStrictPublicHttpsUrl } from '../../shared/url-policy.js';
import { formatClockSeconds, getMeridianApi } from '../meridian-api.js';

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
  const t = useStrings();
  const audioRef = React.useRef<HTMLAudioElement | null>(null);
  const [isPlaying, setIsPlaying] = React.useState(false);
  const [currentTime, setCurrentTime] = React.useState(0);
  const [duration, setDuration] = React.useState(0);
  const [speedIdx, setSpeedIdx] = React.useState(1);
  const [audioError, setAudioError] = React.useState<string | null>(null);

  const session = React.useMemo(
    () => ({
      id: crypto.randomUUID(),
      seq: 0,
      last: 0,
      base: undefined as string | undefined,
      ready: false,
    }),
    [episode?.id],
  );
  function checkpoint(el: HTMLAudioElement, force = false) {
    if (
      !episode ||
      !session.ready ||
      !Number.isFinite(el.duration) ||
      el.duration <= 0 ||
      (!force && Date.now() - session.last < 8000)
    )
      return;
    session.last = Date.now();
    void getMeridianApi()
      .savePodcastProgress({
        itemId: episode.id,
        sessionId: session.id,
        sequence: ++session.seq,
        recordedAt: new Date().toISOString(),
        baseUpdatedAt: session.base,
        positionSec: el.currentTime,
        durationSec: el.duration,
      })
      .catch(() => {});
  }
  React.useLayoutEffect(() => {
    const el = audioRef.current;
    return () => {
      if (el) checkpoint(el, true);
    };
  }, [session]);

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
      setAudioError(t.audioError);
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
        setAudioError(t.audioError);
      });
    } else {
      el.pause();
    }
  };

  const skipBy = (deltaSec: number) => {
    const el = audioRef.current;
    if (!el) return;
    const maxDur =
      Number.isFinite(el.duration) && el.duration > 0 ? el.duration : duration || 36000;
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

  const effectiveDuration =
    duration > 0 ? duration : Math.max(currentTime, episode.durationSec ?? 1);

  return (
    <footer className="podcast-audio-bar" aria-label={t.audioBar}>
      <audio
        key={episode.id}
        ref={audioRef}
        src={audioSrc}
        preload="metadata"
        onPlay={() => setIsPlaying(true)}
        onPause={e=>{setIsPlaying(false);checkpoint(e.currentTarget,true)}}
        onSeeked={e=>checkpoint(e.currentTarget,true)}
        onTimeUpdate={e=>{setCurrentTime(e.currentTarget.currentTime);checkpoint(e.currentTarget)}}
        onLoadedMetadata={(e) => {
          if (Number.isFinite(e.currentTarget.duration) && e.currentTarget.duration > 0) {
            setDuration(e.currentTarget.duration);
          }
          const audio=e.currentTarget;
          void getMeridianApi().getPodcastProgress({itemId:episode.id}).then(p=>{
            if(!p||audioRef.current!==audio)return;
            session.base=p.updatedAt;
            if(!seekRequest && audio.currentTime<3 && p.positionSec>=5 && p.durationSec-p.positionSec>10)
              audio.currentTime=p.positionSec;
          }).catch(()=>{}).finally(()=>{session.ready=true});
          e.currentTarget.playbackRate = SPEED_STEPS[speedIdx]!;
        }}
        onError={() => setAudioError(t.audioError)}
      />

      <div className="audio-transport-group">
        <button
          type="button"
          className="btn btn-compact btn-primary"
          onClick={togglePlay}
          aria-label={isPlaying ? t.pause : t.playAudio}
        >
          {isPlaying ? <Pause size={13} /> : <Play size={13} />}
        </button>
        <button
          type="button"
          className="btn btn-compact audio-skip-btn"
          onClick={() => skipBy(-15)}
          title={t.rewind}
          aria-label={t.rewind}
        >
          <RotateCcw size={12} />
          15s
        </button>
        <button
          type="button"
          className="btn btn-compact audio-skip-btn"
          onClick={() => skipBy(30)}
          title={t.forward}
          aria-label={t.forward}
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
            <span style={{ color: 'var(--semantic-caution)' }}>{t.audioError}</span>
          ) : (
            episode.sourceTitle || episode.author || t.podcast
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
          aria-label={t.progress}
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
          title={t.speed}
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
          data-testid="close-audio"
          aria-label={t.closeAudio}
          title={t.closeAudio}
        >
          <X size={14} />
        </button>
      </div>
    </footer>
  );
};
