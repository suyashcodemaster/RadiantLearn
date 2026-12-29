import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import type { Lecture, LectureVariant, QualityOption } from '../../shared/contracts';
import { PLAYBACK_RATES, formatBytes, formatDuration, formatQualityLabel, sortVariants, type TranscriptCue } from './lib';

interface VideoStageProps {
  lecture: Lecture;
  variant: LectureVariant;
  quality: QualityOption;
  mediaUrl: string | null;
  isLoadingUrl: boolean;
  urlError: string | null;
  blockedMessage: string | null;
  initialPosition: number;
  initialPlaybackRate: number;
  captionsEnabled: boolean;
  hasCaptions: boolean;
  activeCue: TranscriptCue | null;
  userEmail: string;
  dailyBudgetMb: number;
  expiresAt: string | null;
  demoTtlActive: boolean;
  onSelectQuality: (quality: QualityOption) => void;
  onToggleAudioOnly: () => void;
  onToggleCaptions: () => void;
  onTimeUpdate: (time: number, duration: number, playbackRate: number) => void;
  onStreamBytes?: (deltaBytes: number) => void;
  onPlaybackStarted?: () => void;
  onQuickBookmark?: (seconds: number) => void;
  onRetryUrl: () => Promise<boolean>;
  onRegisterSeek: (seekFn: ((seconds: number) => void) | null) => void;
}

interface PendingRestore { time: number; rate: number; play: boolean }
interface WatermarkState { top: number; left: number; clock: string }

const REWIND_THRESHOLD_MS = 5 * 60 * 1000;
const FLUSH_BYTES_THRESHOLD = 128 * 1024;
const SLEEP_OPTIONS: readonly number[] = [0, 15, 30, 45, 60];
const preventContext = (e: MouseEvent<HTMLElement>) => e.preventDefault();
const randomWatermark = (): WatermarkState => {
  const now = new Date();
  return {
    top: Math.round(10 + Math.random() * 62),
    left: Math.round(6 + Math.random() * 48),
    clock: `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`,
  };
};
const safeDuration = (media: HTMLMediaElement, fallback: number) =>
  Number.isFinite(media.duration) && media.duration > 0 ? media.duration : fallback;

export function VideoStage({
  lecture, variant, quality, mediaUrl, isLoadingUrl, urlError, blockedMessage,
  initialPosition, initialPlaybackRate, captionsEnabled, hasCaptions, activeCue,
  userEmail, dailyBudgetMb, expiresAt, demoTtlActive,
  onSelectQuality, onToggleAudioOnly, onToggleCaptions, onTimeUpdate, onStreamBytes,
  onPlaybackStarted, onQuickBookmark, onRetryUrl, onRegisterSeek,
}: VideoStageProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const pendingRestoreRef = useRef<PendingRestore | null>({ time: initialPosition, rate: initialPlaybackRate, play: false });
  const lastLectureIdRef = useRef(lecture.id);
  const lastTimeRef = useRef(initialPosition);
  const lastDurationRef = useRef(lecture.durationSeconds);
  const lastRateRef = useRef(initialPlaybackRate);
  const wasPlayingRef = useRef(false);
  const retriedUrlRef = useRef<string | null>(null);
  const hiddenAtRef = useRef<number | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const prevMediaUrlRef = useRef<string | null>(mediaUrl);
  const lastStreamedTimeRef = useRef<number | null>(null);
  const streamBytesAccRef = useRef<number>(0);

  const [playbackRate, setPlaybackRate] = useState(initialPlaybackRate);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isRecovering, setIsRecovering] = useState(false);
  const [mediaErrorText, setMediaErrorText] = useState<string | null>(null);
  const [stageNotice, setStageNotice] = useState<string | null>(null);
  const [watermark, setWatermark] = useState<WatermarkState>(randomWatermark);
  const [ttlRemaining, setTtlRemaining] = useState<number | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [loopA, setLoopA] = useState<number | null>(null);
  const [loopB, setLoopB] = useState<number | null>(null);
  const [sleepMinutes, setSleepMinutes] = useState<number>(0);
  const [sleepEndsAt, setSleepEndsAt] = useState<number | null>(null);
  const [sleepRemainingSec, setSleepRemainingSec] = useState<number | null>(null);

  const isAudioOnly = quality === 'audio';
  const sortedVariants = useMemo(() => sortVariants(lecture.variants), [lecture.variants]);
  const hasAudioVariant = useMemo(() => lecture.variants.some((v) => v.quality === 'audio'), [lecture.variants]);
  const budgetBytes = dailyBudgetMb * 1024 * 1024;
  const getActiveMedia = useCallback((): HTMLMediaElement | null => (isAudioOnly ? audioRef.current : videoRef.current), [isAudioOnly]);

  const showNotice = useCallback((text: string) => {
    setStageNotice(text);
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => { setStageNotice(null); noticeTimerRef.current = null; }, 4000);
  }, []);

  const flushStreamBytes = useCallback(() => {
    if (streamBytesAccRef.current > 0 && onStreamBytes) {
      onStreamBytes(Math.round(streamBytesAccRef.current));
      streamBytesAccRef.current = 0;
    }
    lastStreamedTimeRef.current = null;
  }, [onStreamBytes]);

  useEffect(() => flushStreamBytes, [flushStreamBytes]);

  useEffect(() => {
    if (lastLectureIdRef.current === lecture.id) return;
    flushStreamBytes();
    lastLectureIdRef.current = lecture.id;
    lastTimeRef.current = initialPosition;
    lastDurationRef.current = lecture.durationSeconds;
    lastRateRef.current = initialPlaybackRate;
    wasPlayingRef.current = false;
    retriedUrlRef.current = null;
    pendingRestoreRef.current = { time: initialPosition, rate: initialPlaybackRate, play: false };
    setPlaybackRate(initialPlaybackRate);
    setIsPlaying(false);
    setIsRecovering(false);
    setMediaErrorText(null);
    setStageNotice(null);
    setLoopA(null);
    setLoopB(null);
  }, [lecture.id, lecture.durationSeconds, initialPosition, initialPlaybackRate, flushStreamBytes]);

  useEffect(() => {
    const prev = prevMediaUrlRef.current;
    prevMediaUrlRef.current = mediaUrl;
    if (prev && mediaUrl && prev !== mediaUrl && !pendingRestoreRef.current) {
      pendingRestoreRef.current = { time: lastTimeRef.current, rate: lastRateRef.current, play: wasPlayingRef.current };
    }
    if (mediaUrl) setMediaErrorText(null);
    else { flushStreamBytes(); setIsPlaying(false); }
  }, [mediaUrl, flushStreamBytes]);

  useEffect(() => {
    const id = window.setInterval(() => setWatermark(randomWatermark()), 15000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (!demoTtlActive || !expiresAt) { setTtlRemaining(null); return; }
    const tick = () => {
      const s = Math.max(0, Math.ceil((Date.parse(expiresAt) - Date.now()) / 1000));
      setTtlRemaining(Number.isFinite(s) ? s : null);
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [demoTtlActive, expiresAt]);

  // Sleep timer countdown & automatic pause
  useEffect(() => {
    if (sleepEndsAt === null) { setSleepRemainingSec(null); return; }
    const tick = () => {
      const sec = Math.max(0, Math.ceil((sleepEndsAt - Date.now()) / 1000));
      if (sec <= 0) {
        getActiveMedia()?.pause();
        setSleepMinutes(0);
        setSleepEndsAt(null);
        setSleepRemainingSec(null);
        showNotice('Sleep timer paused playback');
        return;
      }
      setSleepRemainingSec(sec);
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [getActiveMedia, showNotice, sleepEndsAt]);

  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => {
      document.removeEventListener('fullscreenchange', onFs);
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    };
  }, []);

  const seekTo = useCallback((seconds: number) => {
    const media = getActiveMedia();
    const target = Math.max(0, seconds);
    lastStreamedTimeRef.current = null;
    if (!media) {
      lastTimeRef.current = target;
      pendingRestoreRef.current = { time: target, rate: lastRateRef.current, play: false };
      onTimeUpdate(target, lastDurationRef.current, lastRateRef.current);
      return;
    }
    const dur = safeDuration(media, lastDurationRef.current);
    const clamped = dur > 0 ? Math.min(dur, target) : target;
    media.currentTime = clamped;
    lastTimeRef.current = clamped;
    onTimeUpdate(clamped, dur, media.playbackRate);
  }, [getActiveMedia, onTimeUpdate]);

  useEffect(() => {
    onRegisterSeek(seekTo);
    return () => onRegisterSeek(null);
  }, [onRegisterSeek, seekTo]);

  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'hidden') { hiddenAtRef.current = Date.now(); return; }
      const away = hiddenAtRef.current !== null ? Date.now() - hiddenAtRef.current : 0;
      hiddenAtRef.current = null;
      const media = getActiveMedia();
      if (away <= REWIND_THRESHOLD_MS || !media || media.currentTime <= 0) return;
      seekTo(media.currentTime - 5);
      showNotice('Rewound 5s after break');
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [getActiveMedia, seekTo, showNotice]);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else void stageRef.current?.requestFullscreen?.().catch(() => {});
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toUpperCase() ?? '';
      if (['INPUT', 'TEXTAREA', 'SELECT', 'OPTION'].includes(tag) || target?.isContentEditable) return;
      if (e.code === 'Space' && (tag === 'BUTTON' || tag === 'A')) return;

      const key = e.key.toLowerCase();
      const media = getActiveMedia();
      if (e.code === 'Space' || key === 'k') {
        if (!media || blockedMessage) return;
        e.preventDefault();
        if (media.paused) void media.play().catch(() => {}); else media.pause();
      } else if (key === 'j' || e.key === 'ArrowLeft') {
        if (!media || blockedMessage) return;
        e.preventDefault();
        seekTo(media.currentTime - 10);
      } else if (key === 'l' || e.key === 'ArrowRight') {
        if (!media || blockedMessage) return;
        e.preventDefault();
        seekTo(media.currentTime + 10);
      } else if (key === 'm' && media) {
        media.muted = !media.muted;
      } else if (key === 'f' && !isAudioOnly) {
        e.preventDefault();
        toggleFullscreen();
      } else if (key === 'c' && hasCaptions) {
        e.preventDefault();
        onToggleCaptions();
      } else if (key === 'b' && onQuickBookmark) {
        e.preventDefault();
        onQuickBookmark(media?.currentTime ?? lastTimeRef.current);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [blockedMessage, getActiveMedia, hasCaptions, isAudioOnly, onQuickBookmark, onToggleCaptions, seekTo, toggleFullscreen]);

  const capturePlayback = (): PendingRestore => {
    const media = getActiveMedia();
    if (!media) return { time: lastTimeRef.current, rate: lastRateRef.current, play: wasPlayingRef.current };
    return {
      time: media.currentTime > 0 ? media.currentTime : lastTimeRef.current,
      rate: media.playbackRate || lastRateRef.current,
      play: (!media.paused && !media.ended) || wasPlayingRef.current,
    };
  };

  const prepareSwitch = () => {
    flushStreamBytes();
    pendingRestoreRef.current = capturePlayback();
    retriedUrlRef.current = null;
    setMediaErrorText(null);
  };

  const triggerRetry = async (preserve: PendingRestore) => {
    flushStreamBytes();
    pendingRestoreRef.current = preserve;
    setIsRecovering(true);
    setMediaErrorText(null);
    const ok = await onRetryUrl();
    if (!ok) {
      setIsRecovering(false);
      setMediaErrorText('Could not refresh the signed media URL.');
    }
  };

  const handleLoadedMetadata = () => {
    const media = getActiveMedia();
    if (!media) return;
    lastStreamedTimeRef.current = null;
    const dur = safeDuration(media, lecture.durationSeconds);
    lastDurationRef.current = dur;
    const restore = pendingRestoreRef.current;
    if (restore) {
      media.playbackRate = restore.rate;
      lastRateRef.current = restore.rate;
      setPlaybackRate(restore.rate);
      if (restore.time > 0) {
        const clamped = dur > 0 ? Math.min(Math.max(0, dur - 0.5), restore.time) : restore.time;
        media.currentTime = clamped;
        lastTimeRef.current = clamped;
      }
      pendingRestoreRef.current = null;
      if (restore.play) void media.play().catch(() => {});
    } else {
      media.playbackRate = lastRateRef.current;
    }
    onTimeUpdate(media.currentTime, dur, media.playbackRate);
  };

  const handleMediaTimeUpdate = () => {
    const media = getActiveMedia();
    if (!media) return;
    const dur = safeDuration(media, lastDurationRef.current);

    // Enforce A-B loop before tracking deltas
    if (loopA !== null && loopB !== null && loopB > loopA + 0.5 && media.currentTime >= loopB) {
      media.currentTime = loopA;
      lastStreamedTimeRef.current = loopA;
      lastTimeRef.current = loopA;
      onTimeUpdate(loopA, dur, media.playbackRate);
      return;
    }

    if (!media.paused && !media.ended && !blockedMessage && onStreamBytes) {
      const prev = lastStreamedTimeRef.current;
      lastStreamedTimeRef.current = media.currentTime;
      if (prev !== null) {
        const deltaSec = media.currentTime - prev;
        if (deltaSec > 0 && deltaSec <= 5 && dur > 0) {
          streamBytesAccRef.current += (deltaSec / dur) * variant.sizeBytes;
          if (streamBytesAccRef.current >= FLUSH_BYTES_THRESHOLD) {
            onStreamBytes(Math.round(streamBytesAccRef.current));
            streamBytesAccRef.current = 0;
          }
        }
      }
    }
    lastTimeRef.current = media.currentTime;
    lastDurationRef.current = dur;
    lastRateRef.current = media.playbackRate;
    onTimeUpdate(media.currentTime, dur, media.playbackRate);
  };

  const handlePlay = () => {
    wasPlayingRef.current = true;
    lastStreamedTimeRef.current = getActiveMedia()?.currentTime ?? null;
    setIsPlaying(true);
    setIsRecovering(false);
    setMediaErrorText(null);
    retriedUrlRef.current = null;
    onPlaybackStarted?.();
  };

  const handlePause = () => {
    const media = getActiveMedia();
    flushStreamBytes();
    if (!isRecovering) wasPlayingRef.current = false;
    setIsPlaying(false);
    if (media) onTimeUpdate(media.currentTime, safeDuration(media, lastDurationRef.current), media.playbackRate);
  };

  const handleMediaError = () => {
    flushStreamBytes();
    if (!mediaUrl || blockedMessage) return;
    if (retriedUrlRef.current === mediaUrl) {
      setIsRecovering(false);
      setMediaErrorText('Stream interrupted and could not recover automatically.');
      return;
    }
    retriedUrlRef.current = mediaUrl;
    void triggerRetry({ time: lastTimeRef.current, rate: lastRateRef.current, play: wasPlayingRef.current });
  };

  const handleSetA = () => {
    const t = getActiveMedia()?.currentTime ?? lastTimeRef.current;
    setLoopA(t);
    if (loopB !== null && t >= loopB - 0.5) setLoopB(null);
  };
  const handleSetB = () => {
    const t = getActiveMedia()?.currentTime ?? lastTimeRef.current;
    if (loopA === null) { if (t > 0.5) { setLoopA(0); setLoopB(t); } return; }
    if (t > loopA + 0.5) setLoopB(t);
  };
  const clearLoop = () => { setLoopA(null); setLoopB(null); };

  const sharedMediaProps = {
    controls: true,
    controlsList: 'nodownload',
    preload: 'metadata' as const,
    onContextMenu: preventContext,
    src: blockedMessage ? undefined : (mediaUrl ?? undefined),
    onLoadedMetadata: handleLoadedMetadata,
    onTimeUpdate: handleMediaTimeUpdate,
    onPlay: handlePlay,
    onPause: handlePause,
    onCanPlay: () => { setIsRecovering(false); setMediaErrorText(null); retriedUrlRef.current = null; },
    onError: handleMediaError,
  };

  return (
    <section className="player-shell" aria-label="Lecture player">
      <div ref={stageRef} className={`stage${isAudioOnly ? ' stage--audio' : ''}`} onContextMenu={preventContext}>
        {isAudioOnly ? (
          <div className="audio-card">
            <div className={`audio-bars${isPlaying ? ' audio-bars--playing' : ''}`} aria-hidden="true">
              <span /><span /><span /><span /><span />
            </div>
            <div className="audio-meta">
              <span className="pill pill--accent">Audio-Only</span>
              <h2 className="audio-title">{lecture.title}</h2>
              <p className="audio-sub tabular-nums">No video — lowest data · {formatDuration(lecture.durationSeconds)} · {formatBytes(variant.sizeBytes)}</p>
            </div>
            <audio ref={audioRef} className="audio-element" {...sharedMediaProps} />
          </div>
        ) : (
          <video ref={videoRef} className="video-element" playsInline {...sharedMediaProps} />
        )}

        {!blockedMessage && (
          <div className="stage-watermark" style={{ top: `${watermark.top}%`, left: `${watermark.left}%` }} aria-hidden="true">
            {userEmail} • {watermark.clock}
          </div>
        )}

        {captionsEnabled && activeCue && !blockedMessage && (
          <div className={`cc-overlay${isAudioOnly ? ' cc-overlay--audio' : ''}`}><span>{activeCue.text}</span></div>
        )}

        {(isRecovering || stageNotice) && !blockedMessage && (
          <div className="stage-pills" aria-live="polite">
            {isRecovering && <span className="stage-pill">Refreshing secure stream…</span>}
            {stageNotice && <span className="stage-pill stage-pill--accent">{stageNotice}</span>}
          </div>
        )}

        {blockedMessage ? (
          <div className="stage-overlay"><div className="stage-overlay-card">
            <p className="stage-overlay-title">Playback paused</p>
            <p className="stage-overlay-text">{blockedMessage}</p>
          </div></div>
        ) : isLoadingUrl && !mediaUrl ? (
          <div className="stage-overlay"><div className="stage-overlay-card">
            <span className="spinner" aria-hidden="true" />
            <p className="stage-overlay-text">Preparing secure stream…</p>
          </div></div>
        ) : (urlError || mediaErrorText) ? (
          <div className="stage-overlay"><div className="stage-overlay-card">
            <p className="stage-overlay-title">Stream unavailable</p>
            <p className="stage-overlay-text">{urlError ?? mediaErrorText}</p>
            <button type="button" className="btn btn--primary" onClick={() => { retriedUrlRef.current = null; void triggerRetry(capturePlayback()); }}>
              Retry stream
            </button>
          </div></div>
        ) : null}
      </div>

      <div className="controls-bar">
        <div className="controls-group">
          <label className="control-select-wrap">
            <span className="control-label">Quality</span>
            <select
              className="control-select tabular-nums"
              value={quality}
              onChange={(e) => { const next = e.target.value as QualityOption; if (next !== quality) { prepareSwitch(); onSelectQuality(next); } }}
              aria-label="Stream quality"
            >
              {sortedVariants.map((v) => (
                <option key={v.quality} value={v.quality}>{formatQualityLabel(v.quality)} · {formatBytes(v.sizeBytes)}</option>
              ))}
            </select>
          </label>

          <label className="control-select-wrap">
            <span className="control-label">Speed</span>
            <select
              className="control-select tabular-nums"
              value={playbackRate}
              onChange={(e) => {
                const rate = Number(e.target.value);
                setPlaybackRate(rate);
                lastRateRef.current = rate;
                const media = getActiveMedia();
                if (media) { media.playbackRate = rate; onTimeUpdate(media.currentTime, safeDuration(media, lastDurationRef.current), rate); }
              }}
              aria-label="Playback speed"
            >
              {PLAYBACK_RATES.map((rate) => <option key={rate} value={rate}>{rate}x</option>)}
            </select>
          </label>

          <button
            type="button"
            className={`control-toggle${isAudioOnly ? ' control-toggle--active' : ''}`}
            onClick={() => { if (hasAudioVariant) { prepareSwitch(); onToggleAudioOnly(); } }}
            disabled={!hasAudioVariant}
            title={hasAudioVariant ? 'Switch between video and Audio-Only playback' : 'Audio-Only is not available for this lecture'}
          >
            Audio-Only
          </button>

          {hasCaptions && (
            <button type="button" className={`control-toggle${captionsEnabled ? ' control-toggle--active' : ''}`} onClick={onToggleCaptions} title="Toggle subtitle overlay (C)">
              CC
            </button>
          )}

          <div className="loop-controls" role="group" aria-label="A-B loop">
            <button type="button" className={`control-toggle${loopA !== null ? ' control-toggle--active' : ''}`} onClick={handleSetA} title="Set loop start point A">
              {loopA !== null ? `A ${formatDuration(loopA)}` : 'Set A'}
            </button>
            <button type="button" className={`control-toggle${loopB !== null ? ' control-toggle--active' : ''}`} onClick={handleSetB} title="Set loop end point B">
              {loopB !== null ? `B ${formatDuration(loopB)}` : 'Set B'}
            </button>
            {(loopA !== null || loopB !== null) && (
              <button type="button" className="control-toggle" onClick={clearLoop} title="Clear A-B loop">Clear</button>
            )}
          </div>

          <label className="control-select-wrap">
            <span className="control-label">Sleep</span>
            <select
              className="control-select tabular-nums"
              value={sleepMinutes}
              onChange={(e) => {
                const m = Number(e.target.value);
                setSleepMinutes(m);
                setSleepEndsAt(m > 0 ? Date.now() + m * 60_000 : null);
              }}
              aria-label="Sleep timer"
            >
              {SLEEP_OPTIONS.map((m) => <option key={m} value={m}>{m === 0 ? 'Off' : `${m}m`}</option>)}
            </select>
          </label>
        </div>

        <div className="controls-group controls-group--right">
          {sleepRemainingSec !== null && (
            <span className="pill pill--accent tabular-nums" title="Time until sleep timer pauses playback">
              Sleep {formatDuration(sleepRemainingSec)}
            </span>
          )}
          {demoTtlActive && ttlRemaining !== null && (
            <span className={`pill tabular-nums${ttlRemaining <= 10 ? ' pill--warn' : ' pill--muted'}`} title="Signed URL time remaining before expiry">
              URL TTL {ttlRemaining}s
            </span>
          )}
          {onQuickBookmark && (
            <button type="button" className="control-toggle" onClick={() => onQuickBookmark(getActiveMedia()?.currentTime ?? lastTimeRef.current)} title="Add note at current timestamp (B)">
              + Note
            </button>
          )}
          <span className="size-readout tabular-nums">{formatQualityLabel(quality)} · {formatBytes(variant.sizeBytes)}</span>
          {!isAudioOnly && (
            <button
              type="button"
              className="control-icon-btn"
              onClick={toggleFullscreen}
              title={isFullscreen ? 'Exit fullscreen (F)' : 'Fullscreen (F)'}
              aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
            >
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d={isFullscreen ? 'M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3' : 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7'} />
              </svg>
            </button>
          )}
        </div>
      </div>

      {variant.sizeBytes > budgetBytes && (
        <div className="budget-banner" role="status">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" /><path d="M12 9v4M12 17h.01" />
          </svg>
          <span>
            This stream (<strong className="tabular-nums">{formatBytes(variant.sizeBytes)}</strong>) exceeds your daily data budget (<strong className="tabular-nums">{formatBytes(budgetBytes)}</strong>). Playback continues normally; pick a lower quality or Audio-Only to save data.
          </span>
        </div>
      )}
    </section>
  );
}
