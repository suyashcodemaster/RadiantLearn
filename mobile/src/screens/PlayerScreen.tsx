import NetInfo, { NetInfoStateType } from '@react-native-community/netinfo';
import { useEventListener } from 'expo';
import { File } from 'expo-file-system';
import { useVideoPlayer, VideoView, type VideoSourceObject } from 'expo-video';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  type AppStateStatus,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import type { Lecture, QualityOption } from '../../../shared/contracts';
import { Watermark } from '../components/Watermark';
import { REWIND_AWAY_MS, REWIND_SECONDS } from '../config';
import { ApiError, signLectureUrl } from '../lib/api';
import {
  getDownloads,
  getProgress,
  getSettings,
  saveProgress,
} from '../lib/storage';
import { addDataUsage } from '../services/dataUsage';
import { deleteDownloadedLecture, downloadLecture } from '../services/downloader';
import {
  disableScreenProtection,
  enableScreenProtection,
  subscribeScreenCapture,
} from '../services/protection';

export interface PlayerScreenProps {
  lecture: Lecture;
  initialQuality: QualityOption;
  initialIsLocal: boolean;
  initialLocalUri?: string;
  userEmail: string;
  onBack: () => void;
  onSessionConflict: () => void;
  onSubscriptionExpired: () => void;
}

type SrtCue = {
  id: string;
  startSeconds: number;
  endSeconds: number;
  text: string;
};

const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;
const QUALITY_ORDER: QualityOption[] = ['audio', '360p', '480p', '720p', '1080p'];
const USAGE_FLUSH_THRESHOLD_BYTES = 256 * 1024;
const PROGRESS_SAVE_INTERVAL_MS = 5000;
const MAX_STREAM_REFRESH_ATTEMPTS = 3;

function formatTimestamp(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function qualityLabel(quality: QualityOption): string {
  return quality === 'audio' ? 'Audio' : quality;
}

function parseSrtTime(raw: string): number {
  const match = raw.trim().match(/^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (!match) {
    return 0;
  }
  const hours = Number.parseInt(match[1], 10);
  const minutes = Number.parseInt(match[2], 10);
  const seconds = Number.parseInt(match[3], 10);
  const millis = Number.parseInt(match[4].padEnd(3, '0'), 10);
  return hours * 3600 + minutes * 60 + seconds + millis / 1000;
}

function parseSrt(raw: string): SrtCue[] {
  const cleaned = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = cleaned.split(/\n{2,}/);
  const cues: SrtCue[] = [];

  for (let i = 0; i < blocks.length; i += 1) {
    const lines = blocks[i]
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length < 2) {
      continue;
    }

    const timingIndex = lines.findIndex((line) => line.includes('-->'));
    if (timingIndex < 0) {
      continue;
    }

    const [startRaw, endRaw] = lines[timingIndex].split('-->');
    if (!startRaw || !endRaw) {
      continue;
    }

    const text = lines
      .slice(timingIndex + 1)
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .trim();
    if (!text) {
      continue;
    }

    cues.push({
      id: `${i}-${startRaw.trim()}`,
      startSeconds: parseSrtTime(startRaw),
      endSeconds: parseSrtTime(endRaw),
      text,
    });
  }

  return cues;
}

function verifyLocalFile(uri: string | undefined): boolean {
  if (!uri) {
    return false;
  }
  try {
    const file = new File(uri);
    return file.exists && file.size > 0;
  } catch (error) {
    console.warn('[player] Failed to verify local file:', uri, error);
    return false;
  }
}

export function PlayerScreen({
  lecture,
  initialQuality,
  initialIsLocal,
  initialLocalUri,
  userEmail,
  onBack,
  onSessionConflict,
  onSubscriptionExpired,
}: PlayerScreenProps) {
  const sortedQualities = useMemo(() => {
    const available = new Set(lecture.variants.map((variant) => variant.quality));
    return QUALITY_ORDER.filter((quality) => available.has(quality));
  }, [lecture.variants]);

  const hasAudioVariant = sortedQualities.includes('audio');

  const [currentQuality, setCurrentQuality] = useState<QualityOption>(initialQuality);
  const [audioOnly, setAudioOnly] = useState(initialQuality === 'audio');
  const [playbackRate, setPlaybackRate] = useState(1);
  const [isLocal, setIsLocal] = useState(initialIsLocal);
  const [loading, setLoading] = useState(true);
  const [isSwitching, setIsSwitching] = useState(false);
  const [isCaptured, setIsCaptured] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [displayTime, setDisplayTime] = useState(0);
  const [displayDuration, setDisplayDuration] = useState(lecture.durationSeconds);

  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [missingLocalFile, setMissingLocalFile] = useState(false);
  const [redownloading, setRedownloading] = useState(false);
  const [captionsUrl, setCaptionsUrl] = useState<string | null>(null);
  const [transcriptVisible, setTranscriptVisible] = useState(false);
  const [transcriptLoading, setTranscriptLoading] = useState(false);
  const [transcriptError, setTranscriptError] = useState<string | null>(null);
  const [cues, setCues] = useState<SrtCue[]>([]);

  const mountedRef = useRef(true);
  const appStateRef = useRef<AppStateStatus>(
    AppState.currentState === 'background' || AppState.currentState === 'inactive'
      ? AppState.currentState
      : 'active'
  );
  const backgroundedAtRef = useRef<number | null>(null);
  const needsRewindRef = useRef(false);
  const currentTimeRef = useRef(0);
  const durationRef = useRef(lecture.durationSeconds);
  const playbackRateRef = useRef(1);
  const currentQualityRef = useRef<QualityOption>(initialQuality);
  const lastVideoQualityRef = useRef<QualityOption>(
    initialQuality === 'audio'
      ? sortedQualities.find((quality) => quality !== 'audio') ?? 'audio'
      : initialQuality
  );
  const isLocalRef = useRef(initialIsLocal);
  const currentLocalUriRef = useRef<string | undefined>(initialLocalUri);
  const isPlayingRef = useRef(false);
  const isCapturedRef = useRef(false);
  const hasLoadedOnceRef = useRef(false);
  const expectedSizeBytesRef = useRef(
    lecture.variants.find((variant) => variant.quality === initialQuality)?.sizeBytes ?? 0
  );
  const completedPromptDismissedRef = useRef<boolean | undefined>(undefined);
  const lastSavedAtRef = useRef(0);
  const lastUsageTrackedTimeRef = useRef<number | null>(null);
  const pendingUsageBytesRef = useRef(0);
  const isCellularRef = useRef(false);

  const pendingSeekRef = useRef<number | null>(null);
  const pendingRateRef = useRef<number | null>(null);
  const pendingAutoPlayRef = useRef(false);
  const streamRefreshCountRef = useRef(0);
  const isRefreshingStreamRef = useRef(false);
  const loadRequestIdRef = useRef(0);

  const player = useVideoPlayer(null, (instance) => {
    instance.staysActiveInBackground = true;
    instance.showNowPlayingNotification = true;
    instance.preservesPitch = true;
    instance.timeUpdateEventInterval = 1;
    instance.audioMixingMode = 'doNotMix';
  });

  const buildSource = useCallback(
    (uri: string): VideoSourceObject => ({
      uri,
      metadata: {
        title: lecture.title,
        artist: 'RadiantLearn',
      },
    }),
    [lecture.title]
  );

  const flushDataUsage = useCallback(() => {
    const bytes = Math.round(pendingUsageBytesRef.current);
    if (bytes <= 0 || isLocalRef.current) {
      pendingUsageBytesRef.current = 0;
      return;
    }
    pendingUsageBytesRef.current = 0;
    addDataUsage(lecture.id, bytes, isCellularRef.current).catch((error) => {
      console.warn('[player] Failed to record data usage:', error);
    });
  }, [lecture.id]);

  const persistProgress = useCallback(
    (positionOverride?: number) => {
      const positionSeconds = Math.max(0, positionOverride ?? currentTimeRef.current);
      const durationSeconds = Math.max(durationRef.current, lecture.durationSeconds, 0);
      lastSavedAtRef.current = Date.now();
      saveProgress(lecture.id, {
        positionSeconds,
        durationSeconds,
        playbackRate: playbackRateRef.current,
        lastQuality: currentQualityRef.current,
        updatedAt: new Date().toISOString(),
        ...(completedPromptDismissedRef.current !== undefined
          ? { completedPromptDismissed: completedPromptDismissedRef.current }
          : {}),
      }).catch((error) => {
        console.warn('[player] Failed to save lecture progress:', error);
      });
    },
    [lecture.durationSeconds, lecture.id]
  );

  const handleApiError = useCallback(
    (error: unknown): boolean => {
      if (error instanceof ApiError) {
        if (error.status === 403 && error.code === 'SUBSCRIPTION_EXPIRED') {
          onSubscriptionExpired();
          return true;
        }
        if (error.status === 403 && error.code === 'SESSION_ACTIVE_ELSEWHERE') {
          onSessionConflict();
          return true;
        }
      }
      return false;
    },
    [onSessionConflict, onSubscriptionExpired]
  );

  const loadSource = useCallback(
    async (options: {
      quality: QualityOption;
      preferLocal: boolean;
      localUri?: string;
      seekTo?: number | null;
      rate?: number;
      autoPlay?: boolean;
      isRecovery?: boolean;
    }) => {
      const requestId = loadRequestIdRef.current + 1;
      loadRequestIdRef.current = requestId;

      if (!options.isRecovery) {
        setErrorMessage(null);
        setMissingLocalFile(false);
        if (!hasLoadedOnceRef.current) {
          setLoading(true);
        } else {
          setIsSwitching(true);
        }
      }

      const targetRate = options.rate ?? playbackRateRef.current;
      pendingSeekRef.current = options.seekTo ?? null;
      pendingRateRef.current = targetRate;
      pendingAutoPlayRef.current = Boolean(options.autoPlay);
      lastUsageTrackedTimeRef.current = null;

      try {
        if (options.preferLocal) {
          const uri = options.localUri;
          if (!verifyLocalFile(uri)) {
            await deleteDownloadedLecture(lecture.id);
            if (!mountedRef.current || requestId !== loadRequestIdRef.current) {
              return;
            }
            setIsLocal(false);
            isLocalRef.current = false;
            setMissingLocalFile(true);
            setErrorMessage('Downloaded file is missing or corrupted.');
            setLoading(false);
            setIsSwitching(false);
            return;
          }

          isLocalRef.current = true;
          currentLocalUriRef.current = uri;
          setIsLocal(true);
          currentQualityRef.current = options.quality;
          setCurrentQuality(options.quality);
          expectedSizeBytesRef.current =
            lecture.variants.find((variant) => variant.quality === options.quality)?.sizeBytes ?? 0;

          await player.replaceAsync(buildSource(uri!));
          if (!mountedRef.current || requestId !== loadRequestIdRef.current) {
            return;
          }
          hasLoadedOnceRef.current = true;
          setLoading(false);
          setIsSwitching(false);
          return;
        }

        const settings = await getSettings();
        if (settings.demoSubscriptionExpired) {
          onSubscriptionExpired();
          return;
        }

        const signed = await signLectureUrl({
          lectureId: lecture.id,
          quality: options.quality,
          ...(settings.demoUrlTtlSeconds != null
            ? { demoTtlSeconds: settings.demoUrlTtlSeconds }
            : {}),
        });

        if (!mountedRef.current || requestId !== loadRequestIdRef.current) {
          return;
        }

        isLocalRef.current = false;
        currentLocalUriRef.current = undefined;
        setIsLocal(false);
        currentQualityRef.current = options.quality;
        setCurrentQuality(options.quality);
        expectedSizeBytesRef.current =
          signed.sizeBytes > 0
            ? signed.sizeBytes
            : lecture.variants.find((variant) => variant.quality === options.quality)?.sizeBytes ??
              0;

        if (signed.captionsUrl) {
          setCaptionsUrl(signed.captionsUrl);
        }

        await player.replaceAsync(buildSource(signed.url));
        if (!mountedRef.current || requestId !== loadRequestIdRef.current) {
          return;
        }
        hasLoadedOnceRef.current = true;
        setErrorMessage(null);
        setLoading(false);
        setIsSwitching(false);
      } catch (error) {
        if (!mountedRef.current || requestId !== loadRequestIdRef.current) {
          return;
        }
        if (handleApiError(error)) {
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Unable to load lecture right now.';
        setErrorMessage(message);
        setLoading(false);
        setIsSwitching(false);
      }
    },
    [buildSource, handleApiError, lecture.id, lecture.variants, onSubscriptionExpired, player]
  );

  // Screen protection, capture listener, NetInfo, AppState, and initial load.
  useEffect(() => {
    mountedRef.current = true;
    void enableScreenProtection();

    const unsubCapture = subscribeScreenCapture((captured) => {
      if (!mountedRef.current) {
        return;
      }
      isCapturedRef.current = captured;
      setIsCaptured(captured);
      if (captured) {
        player.pause();
      }
    });

    const unsubNet = NetInfo.addEventListener((state) => {
      isCellularRef.current = Boolean(
        state.isConnected && state.type === NetInfoStateType.cellular
      );
    });

    NetInfo.fetch()
      .then((state) => {
        isCellularRef.current = Boolean(
          state.isConnected && state.type === NetInfoStateType.cellular
        );
      })
      .catch((error) => {
        console.warn('[player] Failed to read initial network state:', error);
      });

    const appStateSub = AppState.addEventListener('change', (nextState) => {
      const prevState = appStateRef.current;
      appStateRef.current = nextState;

      if (prevState === 'active' && nextState !== 'active') {
        backgroundedAtRef.current = Date.now();
        if (nextState === 'inactive' && isPlayingRef.current) {
          // Likely call / Siri / system audio interruption.
          needsRewindRef.current = true;
        }
        flushDataUsage();
        persistProgress();
      } else if (prevState !== 'active' && nextState === 'active') {
        if (
          backgroundedAtRef.current !== null &&
          Date.now() - backgroundedAtRef.current >= REWIND_AWAY_MS
        ) {
          needsRewindRef.current = true;
        }
        backgroundedAtRef.current = null;
      }
    });

    (async () => {
      const saved = await getProgress(lecture.id);
      if (!mountedRef.current) {
        return;
      }

      if (saved) {
        completedPromptDismissedRef.current = saved.completedPromptDismissed;
        const rate = saved.playbackRate > 0 ? saved.playbackRate : 1;
        playbackRateRef.current = rate;
        setPlaybackRate(rate);
        if (saved.durationSeconds > 0) {
          durationRef.current = saved.durationSeconds;
          setDisplayDuration(saved.durationSeconds);
        }
      }

      const startAt =
        saved &&
        saved.positionSeconds > 0 &&
        (saved.durationSeconds <= 0 || saved.positionSeconds < saved.durationSeconds - 5)
          ? saved.positionSeconds
          : null;

      if (startAt !== null) {
        currentTimeRef.current = startAt;
        setDisplayTime(startAt);
      }

      await loadSource({
        quality: initialQuality,
        preferLocal: initialIsLocal,
        localUri: initialLocalUri,
        seekTo: startAt,
        rate: playbackRateRef.current,
        autoPlay: true,
      });
    })().catch((error) => {
      console.warn('[player] Initial player setup failed:', error);
    });

    return () => {
      mountedRef.current = false;
      unsubCapture();
      unsubNet();
      appStateSub.remove();
      flushDataUsage();
      persistProgress();
      void disableScreenProtection();
    };
    // Initial mount effect only — lecture props remain fixed for screen lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEventListener(player, 'sourceLoad', ({ duration }) => {
    if (duration > 0) {
      durationRef.current = duration;
      setDisplayDuration(duration);
    }

    if (pendingRateRef.current !== null) {
      player.playbackRate = pendingRateRef.current;
      playbackRateRef.current = pendingRateRef.current;
      setPlaybackRate(pendingRateRef.current);
      pendingRateRef.current = null;
    }

    if (pendingSeekRef.current !== null) {
      const target = Math.max(0, pendingSeekRef.current);
      player.currentTime = target;
      currentTimeRef.current = target;
      setDisplayTime(target);
      pendingSeekRef.current = null;
    }

    if (pendingAutoPlayRef.current && !isCapturedRef.current) {
      pendingAutoPlayRef.current = false;
      player.play();
    } else {
      pendingAutoPlayRef.current = false;
    }
  });

  useEventListener(player, 'playingChange', ({ isPlaying: nextPlaying, oldIsPlaying }) => {
    isPlayingRef.current = nextPlaying;
    setIsPlaying(nextPlaying);

    if (nextPlaying && !oldIsPlaying) {
      if (isCapturedRef.current) {
        player.pause();
        return;
      }
      if (needsRewindRef.current) {
        needsRewindRef.current = false;
        const rewound = Math.max(0, currentTimeRef.current - REWIND_SECONDS);
        player.currentTime = rewound;
        currentTimeRef.current = rewound;
        setDisplayTime(rewound);
      }
      lastUsageTrackedTimeRef.current = currentTimeRef.current;
    } else if (!nextPlaying && oldIsPlaying) {
      // Respect native pause (e.g. headphone disconnect or call interruption); never auto-resume.
      lastUsageTrackedTimeRef.current = null;
      flushDataUsage();
      persistProgress();
    }
  });

  useEventListener(player, 'timeUpdate', ({ currentTime }) => {
    if (isPlayingRef.current && !isLocalRef.current && lastUsageTrackedTimeRef.current !== null) {
      const deltaSec = currentTime - lastUsageTrackedTimeRef.current;
      const effectiveDuration = Math.max(durationRef.current, lecture.durationSeconds);
      if (deltaSec > 0 && deltaSec <= 5 && effectiveDuration > 0 && expectedSizeBytesRef.current > 0) {
        const bytesPerSecond = expectedSizeBytesRef.current / effectiveDuration;
        pendingUsageBytesRef.current += deltaSec * bytesPerSecond;
        if (pendingUsageBytesRef.current >= USAGE_FLUSH_THRESHOLD_BYTES) {
          flushDataUsage();
        }
      }
    }

    lastUsageTrackedTimeRef.current = isPlayingRef.current ? currentTime : null;
    currentTimeRef.current = currentTime;
    setDisplayTime(currentTime);

    if (Date.now() - lastSavedAtRef.current >= PROGRESS_SAVE_INTERVAL_MS) {
      persistProgress(currentTime);
    }
  });

  useEventListener(player, 'playToEnd', () => {
    isPlayingRef.current = false;
    setIsPlaying(false);
    lastUsageTrackedTimeRef.current = null;
    flushDataUsage();
    const endPos = Math.max(durationRef.current, lecture.durationSeconds, currentTimeRef.current);
    currentTimeRef.current = endPos;
    setDisplayTime(endPos);
    persistProgress(endPos);
  });

  useEventListener(player, 'statusChange', ({ status, error }) => {
    if (status === 'readyToPlay') {
      streamRefreshCountRef.current = 0;
      isRefreshingStreamRef.current = false;
      return;
    }

    if (status !== 'error') {
      return;
    }

    if (isLocalRef.current) {
      setMissingLocalFile(true);
      setErrorMessage('Downloaded file could not be played. It may be corrupted.');
      return;
    }

    if (isRefreshingStreamRef.current) {
      return;
    }

    if (streamRefreshCountRef.current >= MAX_STREAM_REFRESH_ATTEMPTS) {
      setErrorMessage(
        error?.message ? `Playback failed: ${error.message}` : 'Playback interrupted. Please retry.'
      );
      return;
    }

    isRefreshingStreamRef.current = true;
    streamRefreshCountRef.current += 1;
    const resumePos = currentTimeRef.current;
    const resumeRate = playbackRateRef.current;
    const wasPlaying = isPlayingRef.current;

    loadSource({
      quality: currentQualityRef.current,
      preferLocal: false,
      seekTo: resumePos,
      rate: resumeRate,
      autoPlay: wasPlaying,
      isRecovery: true,
    }).finally(() => {
      isRefreshingStreamRef.current = false;
    });
  });

  const handleSpeedChange = useCallback(
    (rate: number) => {
      playbackRateRef.current = rate;
      setPlaybackRate(rate);
      player.playbackRate = rate;
      persistProgress();
    },
    [persistProgress, player]
  );

  const switchQuality = useCallback(
    async (quality: QualityOption) => {
      if (quality === currentQualityRef.current && !missingLocalFile) {
        setAudioOnly(quality === 'audio');
        return;
      }

      if (quality !== 'audio') {
        lastVideoQualityRef.current = quality;
      }
      setAudioOnly(quality === 'audio');

      flushDataUsage();
      const resumePos = currentTimeRef.current;
      const resumeRate = playbackRateRef.current;
      const wasPlaying = isPlayingRef.current;
      persistProgress(resumePos);

      let localMatchUri: string | undefined;
      try {
        const downloads = await getDownloads();
        const record = downloads[lecture.id];
        if (
          record &&
          record.status === 'completed' &&
          record.quality === quality &&
          verifyLocalFile(record.localUri)
        ) {
          localMatchUri = record.localUri;
        }
      } catch (error) {
        console.warn('[player] Failed checking local download for quality switch:', error);
      }

      await loadSource({
        quality,
        preferLocal: Boolean(localMatchUri),
        localUri: localMatchUri,
        seekTo: resumePos,
        rate: resumeRate,
        autoPlay: wasPlaying,
      });
    },
    [flushDataUsage, lecture.id, loadSource, missingLocalFile, persistProgress]
  );

  const handleToggleAudioOnly = useCallback(() => {
    const nextAudioOnly = !audioOnly;
    if (!hasAudioVariant) {
      setAudioOnly(nextAudioOnly);
      return;
    }

    if (nextAudioOnly) {
      if (isLocalRef.current) {
        // Stay offline cleanly if only a video download exists.
        setAudioOnly(true);
        return;
      }
      void switchQuality('audio');
    } else {
      const targetVideoQuality =
        lastVideoQualityRef.current !== 'audio'
          ? lastVideoQualityRef.current
          : sortedQualities.find((quality) => quality !== 'audio');
      if (targetVideoQuality) {
        void switchQuality(targetVideoQuality);
      } else {
        setAudioOnly(false);
      }
    }
  }, [audioOnly, hasAudioVariant, sortedQualities, switchQuality]);

  const handleStreamInstead = useCallback(() => {
    setMissingLocalFile(false);
    setErrorMessage(null);
    void loadSource({
      quality: currentQualityRef.current,
      preferLocal: false,
      seekTo: currentTimeRef.current > 0 ? currentTimeRef.current : null,
      rate: playbackRateRef.current,
      autoPlay: true,
    });
  }, [loadSource]);

  const handleRedownload = useCallback(async () => {
    if (redownloading) {
      return;
    }
    setRedownloading(true);
    setErrorMessage(null);
    try {
      const targetQuality = currentQualityRef.current;
      await downloadLecture(lecture, targetQuality);
      const downloads = await getDownloads();
      const record = downloads[lecture.id];
      if (record && record.status === 'completed' && verifyLocalFile(record.localUri)) {
        setMissingLocalFile(false);
        await loadSource({
          quality: record.quality,
          preferLocal: true,
          localUri: record.localUri,
          seekTo: currentTimeRef.current > 0 ? currentTimeRef.current : null,
          rate: playbackRateRef.current,
          autoPlay: true,
        });
      } else {
        setErrorMessage('Re-download paused or incomplete. Check Downloads on Course screen.');
      }
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Re-download failed.');
    } finally {
      if (mountedRef.current) {
        setRedownloading(false);
      }
    }
  }, [lecture, loadSource, redownloading]);

  const loadTranscript = useCallback(async () => {
    setTranscriptLoading(true);
    setTranscriptError(null);

    try {
      const fetchFreshCaptionsUrl = async (): Promise<string | null> => {
        const settings = await getSettings();
        const signed = await signLectureUrl({
          lectureId: lecture.id,
          quality: currentQualityRef.current,
          ...(settings.demoUrlTtlSeconds != null
            ? { demoTtlSeconds: settings.demoUrlTtlSeconds }
            : {}),
        });
        if (!signed.captionsUrl) {
          return null;
        }
        setCaptionsUrl(signed.captionsUrl);
        return signed.captionsUrl;
      };

      let url = captionsUrl;
      if (!url) {
        url = await fetchFreshCaptionsUrl();
        if (!url) {
          setTranscriptError('Transcript is unavailable for this lecture.');
          return;
        }
      }

      let response = await fetch(url);
      if (response.status === 401 || response.status === 403) {
        setCaptionsUrl(null);
        const freshUrl = await fetchFreshCaptionsUrl();
        if (!freshUrl) {
          setTranscriptError('Transcript is unavailable for this lecture.');
          return;
        }
        response = await fetch(freshUrl);
      }

      if (!response.ok) {
        throw new Error(`Transcript unavailable (HTTP ${response.status}).`);
      }

      const raw = await response.text();
      const parsed = parseSrt(raw);
      if (parsed.length === 0) {
        setTranscriptError('Transcript file contains no readable cues.');
      } else {
        setCues(parsed);
      }
    } catch (error) {
      if (handleApiError(error)) {
        setTranscriptVisible(false);
        return;
      }
      setTranscriptError(
        error instanceof Error
          ? error.message
          : 'Unable to load transcript while offline.'
      );
    } finally {
      if (mountedRef.current) {
        setTranscriptLoading(false);
      }
    }
  }, [captionsUrl, handleApiError, lecture.id]);

  const handleOpenTranscript = useCallback(() => {
    setTranscriptVisible(true);
    if (cues.length === 0 && !transcriptLoading) {
      void loadTranscript();
    }
  }, [cues.length, loadTranscript, transcriptLoading]);

  const handleSeekCue = useCallback(
    (seconds: number) => {
      player.currentTime = seconds;
      currentTimeRef.current = seconds;
      setDisplayTime(seconds);
      setTranscriptVisible(false);
    },
    [player]
  );

  const handleBackPress = useCallback(() => {
    flushDataUsage();
    persistProgress();
    onBack();
  }, [flushDataUsage, onBack, persistProgress]);

  const handleManualRetry = useCallback(() => {
    streamRefreshCountRef.current = 0;
    void loadSource({
      quality: currentQualityRef.current,
      preferLocal: isLocalRef.current,
      localUri: isLocalRef.current ? currentLocalUriRef.current : undefined,
      seekTo: currentTimeRef.current > 0 ? currentTimeRef.current : null,
      rate: playbackRateRef.current,
      autoPlay: true,
    });
  }, [loadSource]);

  const activeCueIndex = useMemo(() => {
    for (let i = cues.length - 1; i >= 0; i -= 1) {
      if (displayTime >= cues[i].startSeconds && displayTime <= cues[i].endSeconds + 1) {
        return i;
      }
    }
    return -1;
  }, [cues, displayTime]);

  return (
    <SafeAreaView style={styles.safeArea}>
      <View style={styles.header}>
        <TouchableOpacity
          onPress={handleBackPress}
          style={styles.headerButton}
          accessibilityRole="button"
          accessibilityLabel="Back to lectures"
        >
          <Text style={styles.headerButtonText}>← Back</Text>
        </TouchableOpacity>

        <View style={styles.headerTitleWrap}>
          <Text style={styles.headerTitle} numberOfLines={1}>
            {lecture.title}
          </Text>
          <Text style={styles.headerSubtitle}>
            {isLocal ? 'Offline' : 'Streaming'} • {qualityLabel(currentQuality)} •{' '}
            {formatTimestamp(displayTime)} / {formatTimestamp(displayDuration)}
          </Text>
        </View>

        {lecture.hasCaptions ? (
          <TouchableOpacity
            onPress={handleOpenTranscript}
            style={styles.ccButton}
            accessibilityRole="button"
            accessibilityLabel="Open transcript"
          >
            <Text style={styles.ccButtonText}>CC</Text>
          </TouchableOpacity>
        ) : (
          <View style={styles.ccPlaceholder} />
        )}
      </View>

      <View style={styles.playerBox}>
        <VideoView
          player={player}
          style={styles.videoView}
          contentFit="contain"
          nativeControls={!audioOnly && !isCaptured && !errorMessage}
          allowsPictureInPicture
          fullscreenOptions={{ enable: true }}
        />

        {audioOnly && !isCaptured && !errorMessage ? (
          <View style={styles.audioOnlyCover}>
            <Text style={styles.audioOnlyBadge}>AUDIO ONLY</Text>
            <Text style={styles.audioOnlyTitle} numberOfLines={2}>
              {lecture.title}
            </Text>
            <Text style={styles.audioOnlyMeta}>
              {formatTimestamp(displayTime)} / {formatTimestamp(displayDuration)} • {playbackRate}x
            </Text>
            <TouchableOpacity
              style={styles.audioPlayButton}
              onPress={() => (isPlaying ? player.pause() : player.play())}
              accessibilityRole="button"
            >
              <Text style={styles.audioPlayButtonText}>{isPlaying ? 'Pause' : 'Play'}</Text>
            </TouchableOpacity>
          </View>
        ) : null}

        <Watermark email={userEmail} />

        {(loading || isSwitching) && !errorMessage ? (
          <View style={styles.centerOverlay}>
            <ActivityIndicator size="large" color="#60A5FA" />
            <Text style={styles.overlayText}>
              {isSwitching ? 'Switching quality…' : 'Loading lecture…'}
            </Text>
          </View>
        ) : null}

        {isCaptured ? (
          <View style={styles.blackoutVeil}>
            <Text style={styles.blackoutTitle}>Screen capture detected</Text>
            <Text style={styles.blackoutSubtitle}>
              Playback is paused to protect course content.
            </Text>
          </View>
        ) : null}

        {errorMessage ? (
          <View style={styles.errorVeil}>
            <Text style={styles.errorTitle}>
              {missingLocalFile ? 'Offline file unavailable' : 'Playback issue'}
            </Text>
            <Text style={styles.errorText}>{errorMessage}</Text>
            <View style={styles.errorActions}>
              {missingLocalFile ? (
                <>
                  <TouchableOpacity
                    style={[styles.primaryButton, redownloading && styles.disabledButton]}
                    onPress={handleRedownload}
                    disabled={redownloading}
                  >
                    <Text style={styles.primaryButtonText}>
                      {redownloading ? 'Downloading…' : 'Re-download'}
                    </Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={styles.secondaryButton}
                    onPress={handleStreamInstead}
                  >
                    <Text style={styles.secondaryButtonText}>Stream instead</Text>
                  </TouchableOpacity>
                </>
              ) : (
                <TouchableOpacity style={styles.primaryButton} onPress={handleManualRetry}>
                  <Text style={styles.primaryButtonText}>Retry</Text>
                </TouchableOpacity>
              )}
            </View>
          </View>
        ) : null}
      </View>

      <ScrollView style={styles.controlsScroll} contentContainerStyle={styles.controlsContent}>
        <View style={styles.section}>
          <View style={styles.sectionHeaderRow}>
            <Text style={styles.sectionLabel}>Audio Mode</Text>
            <TouchableOpacity
              style={[styles.togglePill, audioOnly && styles.togglePillActive]}
              onPress={handleToggleAudioOnly}
              accessibilityRole="button"
            >
              <Text style={[styles.togglePillText, audioOnly && styles.togglePillTextActive]}>
                {audioOnly ? 'Audio-Only: ON' : 'Audio-Only: OFF'}
              </Text>
            </TouchableOpacity>
          </View>
        </View>

        <View style={styles.section}>
          <Text style={styles.sectionLabel}>Playback Speed</Text>
          <View style={styles.chipRow}>
            {SPEED_OPTIONS.map((rate) => {
              const selected = playbackRate === rate;
              return (
                <TouchableOpacity
                  key={rate}
                  style={[styles.chip, selected && styles.chipSelected]}
                  onPress={() => handleSpeedChange(rate)}
                >
                  <Text style={[styles.chipText, selected && styles.chipTextSelected]}>
                    {rate}x
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>

        <View style={styles.section}>
          <Text style={styles.sectionLabel}>Quality</Text>
          <View style={styles.chipRow}>
            {sortedQualities.map((quality) => {
              const selected = currentQuality === quality;
              return (
                <TouchableOpacity
                  key={quality}
                  style={[styles.chip, selected && styles.chipSelected]}
                  onPress={() => void switchQuality(quality)}
                >
                  <Text style={[styles.chipText, selected && styles.chipTextSelected]}>
                    {qualityLabel(quality)}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>

        {lecture.description ? (
          <View style={styles.section}>
            <Text style={styles.sectionLabel}>About this lecture</Text>
            <Text style={styles.descriptionText}>{lecture.description}</Text>
          </View>
        ) : null}
      </ScrollView>

      <Modal
        visible={transcriptVisible}
        animationType="slide"
        transparent
        onRequestClose={() => setTranscriptVisible(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Transcript</Text>
              <TouchableOpacity onPress={() => setTranscriptVisible(false)}>
                <Text style={styles.modalCloseText}>Close</Text>
              </TouchableOpacity>
            </View>

            {transcriptLoading ? (
              <View style={styles.modalCenter}>
                <ActivityIndicator color="#60A5FA" />
                <Text style={styles.overlayText}>Loading transcript…</Text>
              </View>
            ) : transcriptError ? (
              <View style={styles.modalCenter}>
                <Text style={styles.errorText}>{transcriptError}</Text>
                <TouchableOpacity style={styles.primaryButton} onPress={() => void loadTranscript()}>
                  <Text style={styles.primaryButtonText}>Retry</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <ScrollView contentContainerStyle={styles.cueList}>
                {cues.map((cue, index) => {
                  const active = index === activeCueIndex;
                  return (
                    <TouchableOpacity
                      key={cue.id}
                      style={[styles.cueRow, active && styles.cueRowActive]}
                      onPress={() => handleSeekCue(cue.startSeconds)}
                    >
                      <Text style={styles.cueTime}>{formatTimestamp(cue.startSeconds)}</Text>
                      <Text style={[styles.cueText, active && styles.cueTextActive]}>
                        {cue.text}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </ScrollView>
            )}
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#0B0F19',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#1E293B',
  },
  headerButton: {
    paddingVertical: 6,
    paddingRight: 10,
  },
  headerButtonText: {
    color: '#93C5FD',
    fontSize: 15,
    fontWeight: '600',
  },
  headerTitleWrap: {
    flex: 1,
    marginHorizontal: 6,
  },
  headerTitle: {
    color: '#F8FAFC',
    fontSize: 15,
    fontWeight: '600',
  },
  headerSubtitle: {
    color: '#94A3B8',
    fontSize: 12,
    marginTop: 2,
  },
  ccButton: {
    borderWidth: 1,
    borderColor: '#475569',
    borderRadius: 6,
    paddingHorizontal: 9,
    paddingVertical: 5,
    backgroundColor: '#1E293B',
  },
  ccButtonText: {
    color: '#F8FAFC',
    fontSize: 12,
    fontWeight: '700',
  },
  ccPlaceholder: {
    width: 36,
  },
  playerBox: {
    width: '100%',
    aspectRatio: 16 / 9,
    backgroundColor: '#000000',
    position: 'relative',
  },
  videoView: {
    width: '100%',
    height: '100%',
  },
  audioOnlyCover: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: '#0F172A',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
    zIndex: 10,
  },
  audioOnlyBadge: {
    color: '#60A5FA',
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 1.2,
    marginBottom: 8,
  },
  audioOnlyTitle: {
    color: '#F8FAFC',
    fontSize: 16,
    fontWeight: '600',
    textAlign: 'center',
    marginBottom: 6,
  },
  audioOnlyMeta: {
    color: '#94A3B8',
    fontSize: 13,
    marginBottom: 14,
  },
  audioPlayButton: {
    backgroundColor: '#2563EB',
    paddingHorizontal: 24,
    paddingVertical: 9,
    borderRadius: 20,
  },
  audioPlayButtonText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
  },
  centerOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 15,
  },
  overlayText: {
    color: '#E2E8F0',
    fontSize: 13,
    marginTop: 8,
    textAlign: 'center',
  },
  blackoutVeil: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: '#000000',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
    zIndex: 30,
  },
  blackoutTitle: {
    color: '#F8FAFC',
    fontSize: 16,
    fontWeight: '700',
    marginBottom: 6,
  },
  blackoutSubtitle: {
    color: '#94A3B8',
    fontSize: 13,
    textAlign: 'center',
  },
  errorVeil: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: 'rgba(11, 15, 25, 0.96)',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 20,
    zIndex: 25,
  },
  errorTitle: {
    color: '#FCA5A5',
    fontSize: 16,
    fontWeight: '700',
    marginBottom: 6,
  },
  errorText: {
    color: '#E2E8F0',
    fontSize: 13,
    textAlign: 'center',
    marginBottom: 14,
  },
  errorActions: {
    flexDirection: 'row',
    gap: 10,
  },
  primaryButton: {
    backgroundColor: '#2563EB',
    paddingHorizontal: 16,
    paddingVertical: 9,
    borderRadius: 8,
  },
  primaryButtonText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '600',
  },
  secondaryButton: {
    backgroundColor: '#1E293B',
    borderWidth: 1,
    borderColor: '#475569',
    paddingHorizontal: 16,
    paddingVertical: 9,
    borderRadius: 8,
  },
  secondaryButtonText: {
    color: '#E2E8F0',
    fontSize: 13,
    fontWeight: '600',
  },
  disabledButton: {
    opacity: 0.6,
  },
  controlsScroll: {
    flex: 1,
  },
  controlsContent: {
    padding: 16,
    gap: 18,
  },
  section: {
    gap: 10,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sectionLabel: {
    color: '#94A3B8',
    fontSize: 12,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.8,
  },
  togglePill: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: '#334155',
    backgroundColor: '#1E293B',
  },
  togglePillActive: {
    borderColor: '#3B82F6',
    backgroundColor: '#1D4ED8',
  },
  togglePillText: {
    color: '#CBD5E1',
    fontSize: 13,
    fontWeight: '600',
  },
  togglePillTextActive: {
    color: '#FFFFFF',
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  chip: {
    paddingHorizontal: 13,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#334155',
    backgroundColor: '#131A2A',
  },
  chipSelected: {
    borderColor: '#60A5FA',
    backgroundColor: '#1E3A8A',
  },
  chipText: {
    color: '#CBD5E1',
    fontSize: 13,
    fontWeight: '600',
  },
  chipTextSelected: {
    color: '#FFFFFF',
  },
  descriptionText: {
    color: '#CBD5E1',
    fontSize: 14,
    lineHeight: 20,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.72)',
    justifyContent: 'flex-end',
  },
  modalCard: {
    backgroundColor: '#0F172A',
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    maxHeight: '75%',
    minHeight: '40%',
    borderTopWidth: 1,
    borderColor: '#1E293B',
  },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#1E293B',
  },
  modalTitle: {
    color: '#F8FAFC',
    fontSize: 16,
    fontWeight: '700',
  },
  modalCloseText: {
    color: '#93C5FD',
    fontSize: 14,
    fontWeight: '600',
  },
  modalCenter: {
    padding: 28,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
  },
  cueList: {
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  cueRow: {
    flexDirection: 'row',
    gap: 12,
    paddingVertical: 10,
    paddingHorizontal: 10,
    borderRadius: 8,
  },
  cueRowActive: {
    backgroundColor: '#1E293B',
  },
  cueTime: {
    color: '#60A5FA',
    fontSize: 12,
    fontWeight: '700',
    minWidth: 46,
    marginTop: 2,
  },
  cueText: {
    flex: 1,
    color: '#CBD5E1',
    fontSize: 14,
    lineHeight: 20,
  },
  cueTextActive: {
    color: '#F8FAFC',
    fontWeight: '600',
  },
});
