import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from 'react';
import type {
  Lecture,
  LectureVariant,
  QualityOption,
} from '../../shared/contracts';
import {
  PLAYBACK_RATES,
  QUALITY_LABELS,
  formatBytes,
  formatDuration,
  sortVariants,
  type TranscriptCue,
} from './lib';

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
  onRetryUrl: (
    preserveTime: number,
    preserveRate: number,
    shouldPlay: boolean
  ) => Promise<boolean>;
  onRegisterSeek: (seekFn: ((seconds: number) => void) | null) => void;
}

interface PendingRestore {
  time: number;
  rate: number;
  play: boolean;
}

interface WatermarkState {
  top: number;
  left: number;
  clock: string;
}

const REWIND_THRESHOLD_MS = 5 * 60 * 1000;
const REWIND_SECONDS = 5;

function formatClock(): string {
  const now = new Date();
  return `${now.getHours().toString().padStart(2, '0')}:${now
    .getMinutes()
    .toString()
    .padStart(2, '0')}`;
}

function randomWatermark(): WatermarkState {
  return {
    top: Math.round(10 + Math.random() * 62),
    left: Math.round(6 + Math.random() * 48),
    clock: formatClock(),
  };
}

function preventContext(event: MouseEvent<HTMLElement>): void {
  event.preventDefault();
}

export function VideoStage({
  lecture,
  variant,
  quality,
  mediaUrl,
  isLoadingUrl,
  urlError,
  blockedMessage,
  initialPosition,
  initialPlaybackRate,
  captionsEnabled,
  hasCaptions,
  activeCue,
  userEmail,
  dailyBudgetMb,
  expiresAt,
  demoTtlActive,
  onSelectQuality,
  onToggleAudioOnly,
  onToggleCaptions,
  onTimeUpdate,
  onRetryUrl,
  onRegisterSeek,
}: VideoStageProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const pendingRestoreRef = useRef<PendingRestore | null>({
    time: initialPosition,
    rate: initialPlaybackRate,
    play: false,
  });
  const lastLectureIdRef = useRef<string>(lecture.id);
  const lastTimeRef = useRef<number>(initialPosition);
  const lastDurationRef = useRef<number>(lecture.durationSeconds);
  const lastRateRef = useRef<number>(initialPlaybackRate);
  const wasPlayingRef = useRef<boolean>(false);
  const retriedUrlRef = useRef<string | null>(null);
  const hiddenAtRef = useRef<number | null>(null);
  const rewindTimerRef = useRef<number | null>(null);
  const prevMediaUrlRef = useRef<string | null>(mediaUrl);

  const [playbackRate, setPlaybackRate] = useState<number>(initialPlaybackRate);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [isRecovering, setIsRecovering] = useState<boolean>(false);
  const [mediaErrorText, setMediaErrorText] = useState<string | null>(null);
  const [rewindNotice, setRewindNotice] = useState<boolean>(false);
  const [watermark, setWatermark] = useState<WatermarkState>(() => randomWatermark());
  const [ttlRemaining, setTtlRemaining] = useState<number | null>(null);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);

  const isAudioOnly = quality === 'audio';
  const sortedVariants = useMemo(() => sortVariants(lecture.variants), [lecture.variants]);
  const hasAudioVariant = useMemo(
    () => lecture.variants.some((v) => v.quality === 'audio'),
    [lecture.variants]
  );

  const budgetBytes = dailyBudgetMb * 1024 * 1024;
  const exceedsBudget = variant.sizeBytes > budgetBytes;

  const getActiveMedia = useCallback((): HTMLMediaElement | null => {
    return isAudioOnly ? audioRef.current : videoRef.current;
  }, [isAudioOnly]);

  // Reset tracking when switching lectures
  useEffect(() => {
    if (lastLectureIdRef.current !== lecture.id) {
      lastLectureIdRef.current = lecture.id;
      lastTimeRef.current = initialPosition;
      lastDurationRef.current = lecture.durationSeconds;
      lastRateRef.current = initialPlaybackRate;
      wasPlayingRef.current = false;
      retriedUrlRef.current = null;
      pendingRestoreRef.current = {
        time: initialPosition,
        rate: initialPlaybackRate,
        play: false,
      };
      setPlaybackRate(initialPlaybackRate);
      setIsPlaying(false);
      setIsRecovering(false);
      setMediaErrorText(null);
      setRewindNotice(false);
    }
  }, [lecture.id, lecture.durationSeconds, initialPosition, initialPlaybackRate]);

  // Preserve exact position when URL refreshes silently for the same lecture (e.g. demo TTL toggle)
  useEffect(() => {
    const prevUrl = prevMediaUrlRef.current;
    prevMediaUrlRef.current = mediaUrl;
    if (prevUrl && mediaUrl && prevUrl !== mediaUrl && !pendingRestoreRef.current) {
      pendingRestoreRef.current = {
        time: lastTimeRef.current,
        rate: lastRateRef.current,
        play: wasPlayingRef.current,
      };
    }
    if (mediaUrl) {
      setMediaErrorText(null);
    } else {
      setIsPlaying(false);
    }
  }, [mediaUrl]);

  // Move watermark every 15s and keep minute clock fresh
  useEffect(() => {
    const id = window.setInterval(() => {
      setWatermark(randomWatermark());
    }, 15000);
    return () => window.clearInterval(id);
  }, []);

  // Track countdown badge when 30s Demo URL TTL is active
  useEffect(() => {
    if (!demoTtlActive || !expiresAt) {
      setTtlRemaining(null);
      return;
    }
    const update = () => {
      const remaining = Math.max(
        0,
        Math.ceil((Date.parse(expiresAt) - Date.now()) / 1000)
      );
      setTtlRemaining(Number.isFinite(remaining) ? remaining : null);
    };
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [demoTtlActive, expiresAt]);

  // Track fullscreen status for button aria state
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  // Clean up rewind pill timeout
  useEffect(() => {
    return () => {
      if (rewindTimerRef.current !== null) {
        window.clearTimeout(rewindTimerRef.current);
      }
    };
  }, []);

  const showRewindPill = useCallback(() => {
    setRewindNotice(true);
    if (rewindTimerRef.current !== null) {
      window.clearTimeout(rewindTimerRef.current);
    }
    rewindTimerRef.current = window.setTimeout(() => {
      setRewindNotice(false);
      rewindTimerRef.current = null;
    }, 4000);
  }, []);

  const seekTo = useCallback(
    (seconds: number) => {
      const media = getActiveMedia();
      const target = Math.max(0, seconds);
      if (!media) {
        lastTimeRef.current = target;
        pendingRestoreRef.current = {
          time: target,
          rate: lastRateRef.current,
          play: false,
        };
        onTimeUpdate(target, lastDurationRef.current, lastRateRef.current);
        return;
      }
      const duration =
        Number.isFinite(media.duration) && media.duration > 0
          ? media.duration
          : lastDurationRef.current;
      const clamped = duration > 0 ? Math.min(duration, target) : target;
      media.currentTime = clamped;
      lastTimeRef.current = clamped;
      onTimeUpdate(clamped, duration, media.playbackRate);
    },
    [getActiveMedia, onTimeUpdate]
  );

  // Register seek callback so sidebar Transcript can jump playback
  useEffect(() => {
    onRegisterSeek(seekTo);
    return () => onRegisterSeek(null);
  }, [onRegisterSeek, seekTo]);

  // Smart 5-second rewind when returning after >5 minutes away
  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAtRef.current = Date.now();
        return;
      }
      if (hiddenAtRef.current === null) {
        return;
      }
      const awayMs = Date.now() - hiddenAtRef.current;
      hiddenAtRef.current = null;
      if (awayMs <= REWIND_THRESHOLD_MS) {
        return;
      }
      const media = getActiveMedia();
      if (!media || media.currentTime <= 0) {
        return;
      }
      const rewound = Math.max(0, media.currentTime - REWIND_SECONDS);
      media.currentTime = rewound;
      lastTimeRef.current = rewound;
      onTimeUpdate(
        rewound,
        Number.isFinite(media.duration) && media.duration > 0
          ? media.duration
          : lastDurationRef.current,
        media.playbackRate
      );
      showRewindPill();
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [getActiveMedia, onTimeUpdate, showRewindPill]);

  const toggleFullscreen = useCallback(() => {
    const stage = stageRef.current;
    if (!stage) {
      return;
    }
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else if (typeof stage.requestFullscreen === 'function') {
      void stage.requestFullscreen().catch(() => {});
    }
  }, []);

  // Keyboard shortcuts (ignored while typing inside form inputs)
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName?.toUpperCase() ?? '';
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        tag === 'OPTION' ||
        Boolean(target?.isContentEditable)
      ) {
        return;
      }

      const key = event.key.toLowerCase();
      const media = getActiveMedia();

      if (event.code === 'Space' && (tag === 'BUTTON' || tag === 'A')) {
        return;
      }

      if (event.code === 'Space' || key === 'k') {
        if (!media || blockedMessage) {
          return;
        }
        event.preventDefault();
        if (media.paused) {
          void media.play().catch(() => {});
        } else {
          media.pause();
        }
      } else if (key === 'j' || event.key === 'ArrowLeft') {
        if (!media || blockedMessage) {
          return;
        }
        event.preventDefault();
        seekTo(media.currentTime - 10);
      } else if (key === 'l' || event.key === 'ArrowRight') {
        if (!media || blockedMessage) {
          return;
        }
        event.preventDefault();
        seekTo(media.currentTime + 10);
      } else if (key === 'm') {
        if (!media) {
          return;
        }
        media.muted = !media.muted;
      } else if (key === 'f') {
        if (isAudioOnly) {
          return;
        }
        event.preventDefault();
        toggleFullscreen();
      } else if (key === 'c') {
        if (!hasCaptions) {
          return;
        }
        event.preventDefault();
        onToggleCaptions();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    blockedMessage,
    getActiveMedia,
    hasCaptions,
    isAudioOnly,
    onToggleCaptions,
    seekTo,
    toggleFullscreen,
  ]);

  const captureCurrentPlayback = useCallback((): PendingRestore => {
    const media = getActiveMedia();
    if (!media) {
      return {
        time: lastTimeRef.current,
        rate: lastRateRef.current,
        play: wasPlayingRef.current,
      };
    }
    const time =
      media.currentTime > 0 ? media.currentTime : lastTimeRef.current;
    const rate = media.playbackRate || lastRateRef.current;
    const play = (!media.paused && !media.ended) || wasPlayingRef.current;
    return { time, rate, play };
  }, [getActiveMedia]);

  const handleQualityChange = useCallback(
    (nextQuality: QualityOption) => {
      if (nextQuality === quality) {
        return;
      }
      pendingRestoreRef.current = captureCurrentPlayback();
      retriedUrlRef.current = null;
      setMediaErrorText(null);
      onSelectQuality(nextQuality);
    },
    [captureCurrentPlayback, onSelectQuality, quality]
  );

  const handleAudioToggle = useCallback(() => {
    if (!hasAudioVariant) {
      return;
    }
    pendingRestoreRef.current = captureCurrentPlayback();
    retriedUrlRef.current = null;
    setMediaErrorText(null);
    onToggleAudioOnly();
  }, [captureCurrentPlayback, hasAudioVariant, onToggleAudioOnly]);

  const handleRateChange = useCallback(
    (nextRate: number) => {
      setPlaybackRate(nextRate);
      lastRateRef.current = nextRate;
      const media = getActiveMedia();
      if (media) {
        media.playbackRate = nextRate;
        onTimeUpdate(
          media.currentTime,
          Number.isFinite(media.duration) && media.duration > 0
            ? media.duration
            : lastDurationRef.current,
          nextRate
        );
      }
    },
    [getActiveMedia, onTimeUpdate]
  );

  const handleLoadedMetadata = useCallback(() => {
    const media = getActiveMedia();
    if (!media) {
      return;
    }
    const duration =
      Number.isFinite(media.duration) && media.duration > 0
        ? media.duration
        : lecture.durationSeconds;
    lastDurationRef.current = duration;

    const restore = pendingRestoreRef.current;
    if (restore) {
      media.playbackRate = restore.rate;
      lastRateRef.current = restore.rate;
      setPlaybackRate(restore.rate);
      if (restore.time > 0) {
        const clamped = duration > 0 ? Math.min(Math.max(0, duration - 0.5), restore.time) : restore.time;
        media.currentTime = clamped;
        lastTimeRef.current = clamped;
      }
      const shouldPlay = restore.play;
      pendingRestoreRef.current = null;
      if (shouldPlay) {
        void media.play().catch(() => {});
      }
    } else {
      media.playbackRate = lastRateRef.current;
    }

    onTimeUpdate(media.currentTime, duration, media.playbackRate);
  }, [getActiveMedia, lecture.durationSeconds, onTimeUpdate]);

  const handleMediaTimeUpdate = useCallback(() => {
    const media = getActiveMedia();
    if (!media) {
      return;
    }
    const duration =
      Number.isFinite(media.duration) && media.duration > 0
        ? media.duration
        : lastDurationRef.current;
    lastTimeRef.current = media.currentTime;
    lastDurationRef.current = duration;
    lastRateRef.current = media.playbackRate;
    onTimeUpdate(media.currentTime, duration, media.playbackRate);
  }, [getActiveMedia, onTimeUpdate]);

  const handlePlay = useCallback(() => {
    wasPlayingRef.current = true;
    setIsPlaying(true);
    setIsRecovering(false);
    setMediaErrorText(null);
    retriedUrlRef.current = null;
  }, []);

  const handlePause = useCallback(() => {
    const media = getActiveMedia();
    if (!isRecovering) {
      wasPlayingRef.current = false;
    }
    setIsPlaying(false);
    if (media) {
      const duration =
        Number.isFinite(media.duration) && media.duration > 0
          ? media.duration
          : lastDurationRef.current;
      onTimeUpdate(media.currentTime, duration, media.playbackRate);
    }
  }, [getActiveMedia, isRecovering, onTimeUpdate]);

  const handleCanPlay = useCallback(() => {
    setIsRecovering(false);
    setMediaErrorText(null);
    retriedUrlRef.current = null;
  }, []);

  const handleMediaError = useCallback(async () => {
    if (!mediaUrl || blockedMessage) {
      return;
    }
    if (retriedUrlRef.current === mediaUrl) {
      setIsRecovering(false);
      setMediaErrorText('Stream interrupted and could not recover automatically.');
      return;
    }

    retriedUrlRef.current = mediaUrl;
    const preserve = {
      time: lastTimeRef.current,
      rate: lastRateRef.current,
      play: wasPlayingRef.current,
    };
    pendingRestoreRef.current = preserve;
    setIsRecovering(true);
    setMediaErrorText(null);

    const recovered = await onRetryUrl(preserve.time, preserve.rate, preserve.play);
    if (!recovered) {
      setIsRecovering(false);
      setMediaErrorText('Could not refresh the signed media URL.');
    }
  }, [blockedMessage, mediaUrl, onRetryUrl]);

  const handleManualRetry = useCallback(() => {
    const preserve = captureCurrentPlayback();
    retriedUrlRef.current = null;
    pendingRestoreRef.current = preserve;
    setIsRecovering(true);
    setMediaErrorText(null);
    void onRetryUrl(preserve.time, preserve.rate, preserve.play).then((ok) => {
      if (!ok) {
        setIsRecovering(false);
        setMediaErrorText('Could not refresh the signed media URL.');
      }
    });
  }, [captureCurrentPlayback, onRetryUrl]);

  return (
    <section className="player-shell" aria-label="Lecture player">
      <div
        ref={stageRef}
        className={`stage${isAudioOnly ? ' stage--audio' : ''}`}
        onContextMenu={preventContext}
      >
        {isAudioOnly ? (
          <div className="audio-card">
            <div className={`audio-bars${isPlaying ? ' audio-bars--playing' : ''}`} aria-hidden="true">
              <span />
              <span />
              <span />
              <span />
              <span />
            </div>
            <div className="audio-meta">
              <span className="pill pill--accent">Audio-Only Mode</span>
              <h2 className="audio-title">{lecture.title}</h2>
              <p className="audio-sub tabular-nums">
                {formatDuration(lecture.durationSeconds)} · {formatBytes(variant.sizeBytes)}
              </p>
            </div>
            <audio
              ref={audioRef}
              className="audio-element"
              controls
              controlsList="nodownload"
              preload="metadata"
              onContextMenu={preventContext}
              src={blockedMessage ? undefined : (mediaUrl ?? undefined)}
              onLoadedMetadata={handleLoadedMetadata}
              onTimeUpdate={handleMediaTimeUpdate}
              onPlay={handlePlay}
              onPause={handlePause}
              onCanPlay={handleCanPlay}
              onError={handleMediaError}
            />
          </div>
        ) : (
          <video
            ref={videoRef}
            className="video-element"
            controls
            controlsList="nodownload"
            playsInline
            preload="metadata"
            onContextMenu={preventContext}
            src={blockedMessage ? undefined : (mediaUrl ?? undefined)}
            onLoadedMetadata={handleLoadedMetadata}
            onTimeUpdate={handleMediaTimeUpdate}
            onPlay={handlePlay}
            onPause={handlePause}
            onCanPlay={handleCanPlay}
            onError={handleMediaError}
          />
        )}

        {/* Dynamic anti-leak watermark */}
        {!blockedMessage && (
          <div
            className="stage-watermark"
            style={{
              top: `${watermark.top}%`,
              left: `${watermark.left}%`,
            }}
            aria-hidden="true"
          >
            {userEmail} • {watermark.clock}
          </div>
        )}

        {/* Optional live CC overlay */}
        {captionsEnabled && activeCue && !blockedMessage && (
          <div className={`cc-overlay${isAudioOnly ? ' cc-overlay--audio' : ''}`}>
            <span>{activeCue.text}</span>
          </div>
        )}

        {/* Transient status notices */}
        {(isRecovering || rewindNotice) && !blockedMessage && (
          <div className="stage-pills" aria-live="polite">
            {isRecovering && (
              <span className="stage-pill">Refreshing secure stream…</span>
            )}
            {rewindNotice && (
              <span className="stage-pill stage-pill--accent">
                Rewound 5s after break
              </span>
            )}
          </div>
        )}

        {/* Loading, blocked, or error overlays */}
        {blockedMessage ? (
          <div className="stage-overlay">
            <div className="stage-overlay-card">
              <p className="stage-overlay-title">Playback paused</p>
              <p className="stage-overlay-text">{blockedMessage}</p>
            </div>
          </div>
        ) : isLoadingUrl && !mediaUrl ? (
          <div className="stage-overlay">
            <div className="stage-overlay-card">
              <span className="spinner" aria-hidden="true" />
              <p className="stage-overlay-text">Preparing secure stream…</p>
            </div>
          </div>
        ) : urlError || mediaErrorText ? (
          <div className="stage-overlay">
            <div className="stage-overlay-card">
              <p className="stage-overlay-title">Stream unavailable</p>
              <p className="stage-overlay-text">{urlError ?? mediaErrorText}</p>
              <button
                type="button"
                className="btn btn--primary"
                onClick={handleManualRetry}
              >
                Retry stream
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {/* Compact control row */}
      <div className="controls-bar">
        <div className="controls-group">
          <label className="control-select-wrap">
            <span className="control-label">Quality</span>
            <select
              className="control-select tabular-nums"
              value={quality}
              onChange={(e) => handleQualityChange(e.target.value as QualityOption)}
              aria-label="Stream quality"
            >
              {sortedVariants.map((v) => (
                <option key={v.quality} value={v.quality}>
                  {QUALITY_LABELS[v.quality]} · {formatBytes(v.sizeBytes)}
                </option>
              ))}
            </select>
          </label>

          <label className="control-select-wrap">
            <span className="control-label">Speed</span>
            <select
              className="control-select tabular-nums"
              value={playbackRate}
              onChange={(e) => handleRateChange(Number(e.target.value))}
              aria-label="Playback speed"
            >
              {PLAYBACK_RATES.map((rate) => (
                <option key={rate} value={rate}>
                  {rate}x
                </option>
              ))}
            </select>
          </label>

          <button
            type="button"
            className={`control-toggle${isAudioOnly ? ' control-toggle--active' : ''}`}
            onClick={handleAudioToggle}
            disabled={!hasAudioVariant}
            title={
              hasAudioVariant
                ? 'Switch between video and audio-only playback'
                : 'Audio-only variant is not available for this lecture'
            }
          >
            Audio-Only
          </button>

          {hasCaptions && (
            <button
              type="button"
              className={`control-toggle${captionsEnabled ? ' control-toggle--active' : ''}`}
              onClick={onToggleCaptions}
              title="Toggle subtitle overlay (C)"
            >
              CC
            </button>
          )}
        </div>

        <div className="controls-group controls-group--right">
          {demoTtlActive && ttlRemaining !== null && (
            <span
              className={`pill tabular-nums${ttlRemaining <= 10 ? ' pill--warn' : ' pill--muted'}`}
              title="Demo signed URL time remaining before expiry"
            >
              URL TTL {ttlRemaining}s
            </span>
          )}
          <span className="size-readout tabular-nums">
            {formatBytes(variant.sizeBytes)}
          </span>
          {!isAudioOnly && (
            <button
              type="button"
              className="control-icon-btn"
              onClick={toggleFullscreen}
              title={isFullscreen ? 'Exit fullscreen (F)' : 'Fullscreen (F)'}
              aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
            >
              {isFullscreen ? (
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3" />
                </svg>
              ) : (
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
                </svg>
              )}
            </button>
          )}
        </div>
      </div>

      {/* Non-blocking daily data budget warning */}
      {exceedsBudget && (
        <div className="budget-banner" role="status">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
            <path d="M12 9v4M12 17h.01" />
          </svg>
          <span>
            This stream (<strong className="tabular-nums">{formatBytes(variant.sizeBytes)}</strong>) exceeds your daily data budget (<strong className="tabular-nums">{formatBytes(budgetBytes)}</strong>). Playback continues normally; pick a lower quality or Audio-Only to save data.
          </span>
        </div>
      )}
    </section>
  );
}
