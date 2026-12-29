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
  TextInput,
  TouchableOpacity,
  View,
  type AppStateStatus,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import type { BookmarkNote, Lecture, QualityOption } from '../../../shared/contracts';
import { Watermark } from '../components/Watermark';
import { DEFAULT_DAILY_CAP_MB, REWIND_AWAY_MS, REWIND_SECONDS } from '../config';
import { ApiError, signLectureUrl } from '../lib/api';
import { logDebug } from '../lib/debugLog';
import {
  deleteBookmark,
  getBookmarks,
  getDataUsage,
  getDownloads,
  getProgress,
  getSettings,
  recordStudyActivity,
  saveBookmark,
  saveProgress,
  subscribeSettings,
} from '../lib/storage';
import { addDataUsage, formatBytes, subscribeDataUsage } from '../services/dataUsage';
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

type SrtCue = { id: string; startSeconds: number; endSeconds: number; text: string };

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;
const SLEEP_OPTIONS = [15, 30, 45, 60] as const;
const QUALITY_ORDER: QualityOption[] = ['audio', '360p', '480p', '720p', '1080p'];
const USAGE_FLUSH_BYTES = 256 * 1024;
const PROGRESS_SAVE_MS = 5000;
const MAX_STREAM_REFRESHES = 3;

function findActiveCueIndex(cues: SrtCue[], seconds: number): number {
  let lo = 0;
  let hi = cues.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].startSeconds <= seconds) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return candidate >= 0 && seconds <= cues[candidate].endSeconds + 1 ? candidate : -1;
}

const qLabel = (q: QualityOption) => (q === 'audio' ? 'Audio-Only' : q);
const isCell = (connected: boolean | null, type: NetInfoStateType) =>
  Boolean(connected && type === NetInfoStateType.cellular);

function formatTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${String(m).padStart(2, '0')}:${sec}`;
}

function parseSrtTime(raw: string): number {
  const m = raw.trim().match(/^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})$/);
  return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] + +m[4].padEnd(3, '0') / 1000 : 0;
}

function parseSrt(raw: string): SrtCue[] {
  const blocks = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/\n{2,}/);
  const cues: SrtCue[] = [];
  blocks.forEach((block, i) => {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const tIdx = lines.findIndex((l) => l.includes('-->'));
    if (tIdx < 0) return;
    const [startRaw, endRaw] = lines[tIdx].split('-->');
    const text = lines.slice(tIdx + 1).join(' ').replace(/<[^>]+>/g, '').trim();
    if (startRaw && endRaw && text) {
      cues.push({ id: `${i}-${startRaw.trim()}`, startSeconds: parseSrtTime(startRaw), endSeconds: parseSrtTime(endRaw), text });
    }
  });
  return cues;
}

function verifyLocalFile(uri?: string): boolean {
  if (!uri) return false;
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
    const set = new Set(lecture.variants.map((v) => v.quality));
    return QUALITY_ORDER.filter((q) => set.has(q));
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
  const [showDailyDataBar, setShowDailyDataBar] = useState(true);
  const [dailyCapMb, setDailyCapMb] = useState(DEFAULT_DAILY_CAP_MB);
  const [dailyUsedBytes, setDailyUsedBytes] = useState(0);
  const [notesVisible, setNotesVisible] = useState(false);
  const [bookmarks, setBookmarks] = useState<BookmarkNote[]>([]);
  const [noteDraft, setNoteDraft] = useState('');
  const [noteSaving, setNoteSaving] = useState(false);
  const [loopA, setLoopA] = useState<number | null>(null);
  const [loopB, setLoopB] = useState<number | null>(null);
  const [loopHint, setLoopHint] = useState<string | null>(null);
  const [sleepMinutes, setSleepMinutes] = useState<number | null>(null);
  const [sleepRemainingSec, setSleepRemainingSec] = useState<number | null>(null);

  const mountedRef = useRef(true);
  const loopARef = useRef<number | null>(null);
  const loopBRef = useRef<number | null>(null);
  const sleepEndAtRef = useRef<number | null>(null);
  const studyRecordedRef = useRef(false);
  const appStateRef = useRef<AppStateStatus>(
    AppState.currentState === 'background' || AppState.currentState === 'inactive' ? AppState.currentState : 'active'
  );
  const backgroundedAtRef = useRef<number | null>(null);
  const needsRewindRef = useRef(false);
  const timeRef = useRef(0);
  const durationRef = useRef(lecture.durationSeconds);
  const rateRef = useRef(1);
  const qualityRef = useRef<QualityOption>(initialQuality);
  const lastVideoQualityRef = useRef<QualityOption>(
    initialQuality === 'audio' ? sortedQualities.find((q) => q !== 'audio') ?? 'audio' : initialQuality
  );
  const isLocalRef = useRef(initialIsLocal);
  const localUriRef = useRef<string | undefined>(initialLocalUri);
  const isPlayingRef = useRef(false);
  const isCapturedRef = useRef(false);
  const loadedOnceRef = useRef(false);
  const expectedSizeRef = useRef(lecture.variants.find((v) => v.quality === initialQuality)?.sizeBytes ?? 0);
  const promptDismissedRef = useRef<boolean | undefined>(undefined);
  const lastSavedAtRef = useRef(0);
  const lastTrackedTimeRef = useRef<number | null>(null);
  const pendingUsageRef = useRef(0);
  const isCellularRef = useRef(false);
  const pendingSeekRef = useRef<number | null>(null);
  const pendingRateRef = useRef<number | null>(null);
  const pendingAutoPlayRef = useRef(false);
  const refreshCountRef = useRef(0);
  const refreshingRef = useRef(false);
  const reqIdRef = useRef(0);

  const player = useVideoPlayer(null, (instance) => {
    instance.staysActiveInBackground = true;
    instance.showNowPlayingNotification = true;
    instance.preservesPitch = true;
    instance.timeUpdateEventInterval = 1;
    instance.audioMixingMode = 'doNotMix';
  });

  const buildSource = useCallback(
    (uri: string): VideoSourceObject => ({ uri, metadata: { title: lecture.title, artist: 'RadiantLearn' } }),
    [lecture.title]
  );

  const flushUsage = useCallback(() => {
    const bytes = Math.round(pendingUsageRef.current);
    pendingUsageRef.current = 0;
    if (bytes <= 0 || isLocalRef.current) return;
    addDataUsage(lecture.id, bytes, isCellularRef.current).catch((err) =>
      console.warn('[player] Failed to record data usage:', err)
    );
  }, [lecture.id]);

  const persistProgress = useCallback(
    (posOverride?: number) => {
      const positionSeconds = Math.max(0, posOverride ?? timeRef.current);
      const durationSeconds = Math.max(durationRef.current, lecture.durationSeconds, 0);
      lastSavedAtRef.current = Date.now();
      saveProgress(lecture.id, {
        positionSeconds,
        durationSeconds,
        playbackRate: rateRef.current,
        lastQuality: qualityRef.current,
        updatedAt: new Date().toISOString(),
        ...(promptDismissedRef.current !== undefined ? { completedPromptDismissed: promptDismissedRef.current } : {}),
      }).catch((err) => console.warn('[player] Failed to save progress:', err));
    },
    [lecture.durationSeconds, lecture.id]
  );

  const handleApiError = useCallback(
    (error: unknown): boolean => {
      if (!(error instanceof ApiError)) return false;
      if (error.status === 403 && error.code === 'SUBSCRIPTION_EXPIRED') {
        logDebug('warn', 'PLAYER', `Subscription expired on ${lecture.id}`);
        onSubscriptionExpired();
        return true;
      }
      if (error.status === 403 && error.code === 'SESSION_ACTIVE_ELSEWHERE') {
        logDebug('warn', 'PLAYER', `Session conflict on ${lecture.id}`);
        onSessionConflict();
        return true;
      }
      return false;
    },
    [lecture.id, onSessionConflict, onSubscriptionExpired]
  );

  const fetchSignedMeta = useCallback(
    async (quality: QualityOption) => {
      const settings = await getSettings();
      if (settings.demoSubscriptionExpired) {
        onSubscriptionExpired();
        return null;
      }
      return signLectureUrl({
        lectureId: lecture.id,
        quality,
        ...(settings.demoUrlTtlSeconds != null ? { demoTtlSeconds: settings.demoUrlTtlSeconds } : {}),
      });
    },
    [lecture.id, onSubscriptionExpired]
  );

  const finishBusy = () => {
    setLoading(false);
    setIsSwitching(false);
  };

  const loadSource = useCallback(
    async (opts: {
      quality: QualityOption;
      preferLocal: boolean;
      localUri?: string;
      seekTo?: number | null;
      rate?: number;
      autoPlay?: boolean;
      isRecovery?: boolean;
    }) => {
      const reqId = ++reqIdRef.current;
      if (!opts.isRecovery) {
        setErrorMessage(null);
        setMissingLocalFile(false);
        loadedOnceRef.current ? setIsSwitching(true) : setLoading(true);
      }

      pendingSeekRef.current = opts.seekTo ?? null;
      pendingRateRef.current = opts.rate ?? rateRef.current;
      pendingAutoPlayRef.current = Boolean(opts.autoPlay);
      lastTrackedTimeRef.current = null;

      try {
        if (opts.preferLocal) {
          if (!verifyLocalFile(opts.localUri)) {
            logDebug('warn', 'PLAYER', `Missing/corrupted local file: ${lecture.id} ${opts.quality}`);
            await deleteDownloadedLecture(lecture.id);
            if (!mountedRef.current || reqId !== reqIdRef.current) return;
            isLocalRef.current = false;
            setIsLocal(false);
            setMissingLocalFile(true);
            setErrorMessage('Downloaded file is missing or corrupted.');
            finishBusy();
            return;
          }
          isLocalRef.current = true;
          localUriRef.current = opts.localUri;
          qualityRef.current = opts.quality;
          expectedSizeRef.current = lecture.variants.find((v) => v.quality === opts.quality)?.sizeBytes ?? 0;
          setIsLocal(true);
          setCurrentQuality(opts.quality);
          logDebug('info', 'PLAYER', `Open local ${lecture.id} ${opts.quality} seek=${opts.seekTo ?? 0}`);
          await player.replaceAsync(buildSource(opts.localUri!));
        } else {
          const signed = await fetchSignedMeta(opts.quality);
          if (!signed || !mountedRef.current || reqId !== reqIdRef.current) return;
          isLocalRef.current = false;
          localUriRef.current = undefined;
          qualityRef.current = opts.quality;
          expectedSizeRef.current =
            signed.sizeBytes > 0 ? signed.sizeBytes : lecture.variants.find((v) => v.quality === opts.quality)?.sizeBytes ?? 0;
          setIsLocal(false);
          setCurrentQuality(opts.quality);
          if (signed.captionsUrl) setCaptionsUrl(signed.captionsUrl);
          logDebug('info', 'PLAYER', `${opts.isRecovery ? 'Recover' : 'Open'} stream ${lecture.id} ${opts.quality} seek=${opts.seekTo ?? 0}`);
          await player.replaceAsync(buildSource(signed.url));
        }

        if (!mountedRef.current || reqId !== reqIdRef.current) return;
        loadedOnceRef.current = true;
        setErrorMessage(null);
        finishBusy();
      } catch (error) {
        if (!mountedRef.current || reqId !== reqIdRef.current || handleApiError(error)) return;
        const msg = error instanceof Error ? error.message : 'Unable to load lecture right now.';
        logDebug('error', 'PLAYER', `Load failed ${lecture.id}: ${msg}`);
        setErrorMessage(msg);
        finishBusy();
      }
    },
    [buildSource, fetchSignedMeta, handleApiError, lecture.id, lecture.variants, player]
  );

  useEffect(() => {
    mountedRef.current = true;
    void enableScreenProtection();

    const unsubCapture = subscribeScreenCapture((captured) => {
      if (!mountedRef.current) return;
      isCapturedRef.current = captured;
      setIsCaptured(captured);
      if (captured) player.pause();
    });
    const unsubNet = NetInfo.addEventListener((s) => {
      isCellularRef.current = isCell(s.isConnected, s.type);
    });
    const unsubSettings = subscribeSettings((s) => {
      if (!mountedRef.current) return;
      setShowDailyDataBar(s.showDailyDataBar);
      setDailyCapMb(s.dailyCellularCapMb);
    });
    const unsubUsage = subscribeDataUsage((u) => {
      if (mountedRef.current) setDailyUsedBytes(u.dailyCellularBytes);
    });
    getSettings()
      .then((s) => {
        if (!mountedRef.current) return;
        setShowDailyDataBar(s.showDailyDataBar);
        setDailyCapMb(s.dailyCellularCapMb);
      })
      .catch((err) => console.warn('[player] Failed to read settings:', err));
    getDataUsage()
      .then((u) => {
        if (mountedRef.current) setDailyUsedBytes(u.dailyCellularBytes);
      })
      .catch((err) => console.warn('[player] Failed to read data usage:', err));
    getBookmarks(lecture.id)
      .then((list) => {
        if (mountedRef.current) setBookmarks(list);
      })
      .catch((err) => console.warn('[player] Failed to read bookmarks:', err));
    NetInfo.fetch()
      .then((s) => {
        isCellularRef.current = isCell(s.isConnected, s.type);
      })
      .catch((err) => console.warn('[player] Failed to read network state:', err));

    const appSub = AppState.addEventListener('change', (next) => {
      const prev = appStateRef.current;
      appStateRef.current = next;
      if (prev === 'active' && next !== 'active') {
        backgroundedAtRef.current = Date.now();
        if (next === 'inactive' && isPlayingRef.current) needsRewindRef.current = true;
        flushUsage();
        persistProgress();
      } else if (prev !== 'active' && next === 'active') {
        if (backgroundedAtRef.current !== null && Date.now() - backgroundedAtRef.current >= REWIND_AWAY_MS) {
          needsRewindRef.current = true;
        }
        backgroundedAtRef.current = null;
      }
    });

    (async () => {
      const saved = await getProgress(lecture.id);
      if (!mountedRef.current) return;
      if (saved) {
        promptDismissedRef.current = saved.completedPromptDismissed;
        rateRef.current = saved.playbackRate > 0 ? saved.playbackRate : 1;
        setPlaybackRate(rateRef.current);
        if (saved.durationSeconds > 0) {
          durationRef.current = saved.durationSeconds;
          setDisplayDuration(saved.durationSeconds);
        }
      }
      const startAt =
        saved && saved.positionSeconds > 0 && (saved.durationSeconds <= 0 || saved.positionSeconds < saved.durationSeconds - 5)
          ? saved.positionSeconds
          : null;
      if (startAt !== null) {
        timeRef.current = startAt;
        setDisplayTime(startAt);
      }
      await loadSource({
        quality: initialQuality,
        preferLocal: initialIsLocal,
        localUri: initialLocalUri,
        seekTo: startAt,
        rate: rateRef.current,
        autoPlay: true,
      });
    })().catch((err) => console.warn('[player] Initial player setup failed:', err));

    return () => {
      mountedRef.current = false;
      unsubCapture();
      unsubNet();
      unsubSettings();
      unsubUsage();
      appSub.remove();
      flushUsage();
      persistProgress();
      void disableScreenProtection();
    };
    // Mount-only lifecycle — lecture props stay fixed while PlayerScreen is mounted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEventListener(player, 'sourceLoad', ({ duration }) => {
    if (duration > 0) {
      durationRef.current = duration;
      setDisplayDuration(duration);
    }
    if (pendingRateRef.current !== null) {
      player.playbackRate = pendingRateRef.current;
      rateRef.current = pendingRateRef.current;
      setPlaybackRate(pendingRateRef.current);
      pendingRateRef.current = null;
    }
    if (pendingSeekRef.current !== null) {
      const target = Math.max(0, pendingSeekRef.current);
      player.currentTime = target;
      timeRef.current = target;
      setDisplayTime(target);
      pendingSeekRef.current = null;
    }
    if (pendingAutoPlayRef.current && !isCapturedRef.current) player.play();
    pendingAutoPlayRef.current = false;
  });

  useEffect(() => {
    if (sleepMinutes === null) {
      sleepEndAtRef.current = null;
      setSleepRemainingSec(null);
      return;
    }
    const endAt = Date.now() + sleepMinutes * 60_000;
    sleepEndAtRef.current = endAt;
    setSleepRemainingSec(sleepMinutes * 60);
    const timer = setInterval(() => {
      const remaining = Math.ceil(((sleepEndAtRef.current ?? endAt) - Date.now()) / 1000);
      if (remaining <= 0) {
        clearInterval(timer);
        sleepEndAtRef.current = null;
        setSleepMinutes(null);
        setSleepRemainingSec(null);
        player.pause();
        logDebug('info', 'PLAYER', 'sleep timer paused playback');
      } else {
        setSleepRemainingSec(remaining);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [player, sleepMinutes]);

  useEventListener(player, 'playingChange', ({ isPlaying: next, oldIsPlaying }) => {
    isPlayingRef.current = next;
    setIsPlaying(next);
    if (next && !oldIsPlaying) {
      if (isCapturedRef.current) {
        player.pause();
        return;
      }
      if (!studyRecordedRef.current) {
        studyRecordedRef.current = true;
        recordStudyActivity().catch((err) => console.warn('[player] Failed to record study streak:', err));
      }
      if (needsRewindRef.current) {
        needsRewindRef.current = false;
        const rewound = Math.max(0, timeRef.current - REWIND_SECONDS);
        player.currentTime = rewound;
        timeRef.current = rewound;
        setDisplayTime(rewound);
        logDebug('info', 'PLAYER', `Smart rewind ${REWIND_SECONDS}s -> ${Math.round(rewound)}s`);
      }
      lastTrackedTimeRef.current = timeRef.current;
    } else if (!next && oldIsPlaying) {
      // Respect native pause (e.g. headphone disconnect / call interruption); never auto-resume.
      lastTrackedTimeRef.current = null;
      flushUsage();
      persistProgress();
    }
  });

  useEventListener(player, 'timeUpdate', ({ currentTime }) => {
    if (
      loopARef.current !== null &&
      loopBRef.current !== null &&
      loopBRef.current > loopARef.current + 0.5 &&
      currentTime >= loopBRef.current
    ) {
      player.currentTime = loopARef.current;
      timeRef.current = loopARef.current;
      setDisplayTime(loopARef.current);
      lastTrackedTimeRef.current = loopARef.current;
      return;
    }
    if (isPlayingRef.current && !isLocalRef.current && lastTrackedTimeRef.current !== null) {
      const delta = currentTime - lastTrackedTimeRef.current;
      const dur = Math.max(durationRef.current, lecture.durationSeconds);
      if (delta > 0 && delta <= 5 && dur > 0 && expectedSizeRef.current > 0) {
        pendingUsageRef.current += delta * (expectedSizeRef.current / dur);
        if (pendingUsageRef.current >= USAGE_FLUSH_BYTES) flushUsage();
      }
    }
    lastTrackedTimeRef.current = isPlayingRef.current ? currentTime : null;
    timeRef.current = currentTime;
    setDisplayTime(currentTime);
    if (Date.now() - lastSavedAtRef.current >= PROGRESS_SAVE_MS) persistProgress(currentTime);
  });

  useEventListener(player, 'playToEnd', () => {
    isPlayingRef.current = false;
    setIsPlaying(false);
    lastTrackedTimeRef.current = null;
    flushUsage();
    const endPos = Math.max(durationRef.current, lecture.durationSeconds, timeRef.current);
    timeRef.current = endPos;
    setDisplayTime(endPos);
    persistProgress(endPos);
  });

  useEventListener(player, 'statusChange', ({ status, error }) => {
    if (status === 'readyToPlay') {
      refreshCountRef.current = 0;
      refreshingRef.current = false;
      return;
    }
    if (status !== 'error') return;

    logDebug('error', 'PLAYER', `Media error ${lecture.id} local=${isLocalRef.current}: ${error?.message ?? 'unknown'}`);
    if (isLocalRef.current) {
      setMissingLocalFile(true);
      setErrorMessage('Downloaded file could not be played. It may be corrupted.');
      return;
    }
    if (refreshingRef.current) return;
    if (refreshCountRef.current >= MAX_STREAM_REFRESHES) {
      setErrorMessage(error?.message ? `Playback failed: ${error.message}` : 'Playback interrupted. Please retry.');
      return;
    }

    refreshingRef.current = true;
    refreshCountRef.current += 1;
    logDebug('warn', 'PLAYER', `403/URL recovery #${refreshCountRef.current} for ${lecture.id} at ${Math.round(timeRef.current)}s`);
    loadSource({
      quality: qualityRef.current,
      preferLocal: false,
      seekTo: timeRef.current,
      rate: rateRef.current,
      autoPlay: isPlayingRef.current,
      isRecovery: true,
    }).finally(() => {
      refreshingRef.current = false;
    });
  });

  const handleSpeed = useCallback(
    (rate: number) => {
      rateRef.current = rate;
      setPlaybackRate(rate);
      player.playbackRate = rate;
      persistProgress();
    },
    [persistProgress, player]
  );

  const switchQuality = useCallback(
    async (quality: QualityOption) => {
      if (quality === qualityRef.current && !missingLocalFile) {
        setAudioOnly(quality === 'audio');
        return;
      }
      if (quality !== 'audio') lastVideoQualityRef.current = quality;
      setAudioOnly(quality === 'audio');
      logDebug('info', 'PLAYER', `Switch quality ${lecture.id}: ${qualityRef.current} -> ${quality} at ${Math.round(timeRef.current)}s`);

      flushUsage();
      const resumePos = timeRef.current;
      persistProgress(resumePos);

      let localMatchUri: string | undefined;
      try {
        const rec = (await getDownloads())[lecture.id];
        if (rec?.status === 'completed' && rec.quality === quality && verifyLocalFile(rec.localUri)) {
          localMatchUri = rec.localUri;
        }
      } catch (err) {
        console.warn('[player] Failed checking local download for quality switch:', err);
      }
      await loadSource({
        quality,
        preferLocal: Boolean(localMatchUri),
        localUri: localMatchUri,
        seekTo: resumePos,
        rate: rateRef.current,
        autoPlay: isPlayingRef.current,
      });
    },
    [flushUsage, lecture.id, loadSource, missingLocalFile, persistProgress]
  );

  const handleToggleAudioOnly = useCallback(() => {
    const next = !audioOnly;
    logDebug('info', 'PLAYER', `Audio-only -> ${next ? 'ON' : 'OFF'} (${lecture.id})`);
    if (!hasAudioVariant || (next && isLocalRef.current)) {
      setAudioOnly(next);
      return;
    }
    const target = next
      ? 'audio'
      : lastVideoQualityRef.current !== 'audio'
        ? lastVideoQualityRef.current
        : sortedQualities.find((q) => q !== 'audio');
    target ? void switchQuality(target) : setAudioOnly(false);
  }, [audioOnly, hasAudioVariant, lecture.id, sortedQualities, switchQuality]);

  const handleRedownload = useCallback(async () => {
    if (redownloading) return;
    setRedownloading(true);
    setErrorMessage(null);
    try {
      await downloadLecture(lecture, qualityRef.current);
      const rec = (await getDownloads())[lecture.id];
      if (rec?.status === 'completed' && verifyLocalFile(rec.localUri)) {
        setMissingLocalFile(false);
        await loadSource({
          quality: rec.quality,
          preferLocal: true,
          localUri: rec.localUri,
          seekTo: timeRef.current > 0 ? timeRef.current : null,
          rate: rateRef.current,
          autoPlay: true,
        });
      } else {
        setErrorMessage('Re-download paused or incomplete. Check Downloads on Course screen.');
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Re-download failed.';
      logDebug('error', 'PLAYER', `Re-download failed ${lecture.id}: ${msg}`);
      setErrorMessage(msg);
    } finally {
      if (mountedRef.current) setRedownloading(false);
    }
  }, [lecture, loadSource, redownloading]);

  const loadTranscript = useCallback(async () => {
    setTranscriptLoading(true);
    setTranscriptError(null);
    try {
      // Check bundled offline .srt first before hitting the network.
      try {
        const localCaptionsUri = (await getDownloads())[lecture.id]?.captionsLocalUri;
        if (localCaptionsUri) {
          const localFile = new File(localCaptionsUri);
          if (localFile.exists && localFile.size > 0) {
            const parsedLocal = parseSrt(await localFile.text());
            if (parsedLocal.length > 0) {
              setCues(parsedLocal);
              logDebug('info', 'PLAYER', `Transcript loaded offline ${lecture.id} cues=${parsedLocal.length}`);
              return;
            }
          }
        }
      } catch (localErr) {
        console.warn('[player] Failed reading local captions file:', localErr);
      }

      const refreshCaptions = async (): Promise<string | null> => {
        const signed = await fetchSignedMeta(qualityRef.current);
        if (!signed?.captionsUrl) return null;
        setCaptionsUrl(signed.captionsUrl);
        return signed.captionsUrl;
      };

      let url = captionsUrl ?? (await refreshCaptions());
      if (!url) {
        setTranscriptError('Transcript is unavailable for this lecture.');
        return;
      }

      let res = await fetch(url);
      if (res.status === 401 || res.status === 403) {
        logDebug('warn', 'PLAYER', `Transcript HTTP ${res.status} — refreshing captionsUrl`);
        setCaptionsUrl(null);
        const fresh = await refreshCaptions();
        if (!fresh) {
          setTranscriptError('Transcript is unavailable for this lecture.');
          return;
        }
        res = await fetch(fresh);
      }

      if (!res.ok) throw new Error(`Transcript unavailable (HTTP ${res.status}).`);
      const parsed = parseSrt(await res.text());
      if (parsed.length === 0) {
        setTranscriptError('Transcript file contains no readable cues.');
      } else {
        setCues(parsed);
        logDebug('info', 'PLAYER', `Transcript loaded ${lecture.id} cues=${parsed.length}`);
      }
    } catch (error) {
      if (handleApiError(error)) {
        setTranscriptVisible(false);
        return;
      }
      const msg = error instanceof Error ? error.message : 'Unable to load transcript while offline.';
      logDebug('error', 'PLAYER', `Transcript error ${lecture.id}: ${msg}`);
      setTranscriptError(msg);
    } finally {
      if (mountedRef.current) setTranscriptLoading(false);
    }
  }, [captionsUrl, fetchSignedMeta, handleApiError, lecture.id]);

  const handleBack = useCallback(() => {
    flushUsage();
    persistProgress();
    onBack();
  }, [flushUsage, onBack, persistProgress]);

  const retryLoad = (preferLocal: boolean) => {
    refreshCountRef.current = 0;
    setMissingLocalFile(false);
    setErrorMessage(null);
    void loadSource({
      quality: qualityRef.current,
      preferLocal,
      localUri: preferLocal ? localUriRef.current : undefined,
      seekTo: timeRef.current > 0 ? timeRef.current : null,
      rate: rateRef.current,
      autoPlay: true,
    });
  };

  const handleSetLoopA = () => {
    const t = timeRef.current;
    loopARef.current = t;
    setLoopA(t);
    setLoopHint(null);
    if (loopBRef.current !== null && loopBRef.current <= t + 0.5) {
      loopBRef.current = null;
      setLoopB(null);
    }
  };

  const handleSetLoopB = () => {
    const t = timeRef.current;
    if (loopARef.current === null || t <= loopARef.current + 0.5) {
      setLoopHint('Set B at least 0.5s after A.');
      return;
    }
    loopBRef.current = t;
    setLoopB(t);
    setLoopHint(null);
  };

  const handleClearLoop = () => {
    loopARef.current = null;
    loopBRef.current = null;
    setLoopA(null);
    setLoopB(null);
    setLoopHint(null);
  };

  const handleAddBookmark = async () => {
    const text = noteDraft.trim();
    if (!text || noteSaving) return;
    setNoteSaving(true);
    try {
      const updated = await saveBookmark(lecture.id, Math.max(0, timeRef.current), text);
      if (mountedRef.current) {
        setBookmarks(updated);
        setNoteDraft('');
      }
      logDebug('info', 'PLAYER', `Saved bookmark ${lecture.id} at ${Math.round(timeRef.current)}s`);
    } catch (error) {
      console.warn('[player] Failed to save bookmark:', error);
    } finally {
      if (mountedRef.current) setNoteSaving(false);
    }
  };

  const handleDeleteBookmark = async (bookmarkId: string) => {
    try {
      const updated = await deleteBookmark(lecture.id, bookmarkId);
      if (mountedRef.current) setBookmarks(updated);
    } catch (error) {
      console.warn('[player] Failed to delete bookmark:', error);
    }
  };

  const seekToTime = (seconds: number) => {
    const target = Math.max(0, seconds);
    player.currentTime = target;
    timeRef.current = target;
    setDisplayTime(target);
  };

  const activeCueIndex = useMemo(() => findActiveCueIndex(cues, displayTime), [cues, displayTime]);

  const dailyCapBytes = dailyCapMb * 1024 * 1024;
  const dataFillRatio = dailyCapBytes > 0 ? Math.min(1, Math.max(0, dailyUsedBytes / dailyCapBytes)) : 0;
  const overDailyBudget = dailyCapBytes > 0 && dailyUsedBytes > dailyCapBytes;

  return (
    <SafeAreaView style={styles.safeArea}>
      <View style={styles.header}>
        <TouchableOpacity onPress={handleBack} style={styles.backBtn} accessibilityRole="button" accessibilityLabel="Back to lectures">
          <Text style={styles.linkText}>← Back</Text>
        </TouchableOpacity>
        <View style={styles.headerTitleWrap}>
          <Text style={styles.headerTitle} numberOfLines={1}>{lecture.title}</Text>
          <Text style={styles.metaText}>
            {isLocal ? 'Offline' : 'Streaming'} • {qLabel(currentQuality)} • {formatTime(displayTime)} / {formatTime(displayDuration)}
          </Text>
        </View>
        <View style={styles.headerActions}>
          <TouchableOpacity
            onPress={() => setNotesVisible(true)}
            style={styles.ccBtn}
            accessibilityRole="button"
            accessibilityLabel="Open bookmarks and notes"
          >
            <Text style={styles.ccText}>{bookmarks.length > 0 ? `Notes (${bookmarks.length})` : 'Notes'}</Text>
          </TouchableOpacity>
          {lecture.hasCaptions && (
            <TouchableOpacity
              onPress={() => {
                setTranscriptVisible(true);
                if (cues.length === 0 && !transcriptLoading) void loadTranscript();
              }}
              style={styles.ccBtn}
              accessibilityRole="button"
              accessibilityLabel="Open transcript"
            >
              <Text style={styles.ccText}>CC</Text>
            </TouchableOpacity>
          )}
        </View>
      </View>

      {showDailyDataBar && (
        <View style={styles.dataBarWrap}>
          <View style={styles.dataBarHeader}>
            <Text style={styles.dataBarText}>
              Today&apos;s data: {formatBytes(dailyUsedBytes)} / {formatBytes(dailyCapBytes)}
            </Text>
            {overDailyBudget && <Text style={styles.dataBarWarn}>Over budget</Text>}
          </View>
          <View style={styles.dataBarTrack}>
            <View style={[styles.dataBarFill, overDailyBudget && styles.dataBarFillWarn, { flex: dataFillRatio }]} />
            <View style={{ flex: 1 - dataFillRatio }} />
          </View>
        </View>
      )}

      <View style={styles.playerBox}>
        <VideoView
          player={player}
          style={styles.videoView}
          contentFit="contain"
          nativeControls={!audioOnly && !isCaptured && !errorMessage}
          allowsPictureInPicture
          fullscreenOptions={{ enable: true }}
        />

        {audioOnly && !isCaptured && !errorMessage && (
          <View style={styles.audioCover}>
            <Text style={styles.audioBadge}>AUDIO-ONLY</Text>
            <Text style={styles.audioTitle} numberOfLines={2}>{lecture.title}</Text>
            <Text style={styles.audioMeta}>{formatTime(displayTime)} / {formatTime(displayDuration)} • {playbackRate}x</Text>
            <TouchableOpacity style={styles.audioPlayBtn} onPress={() => (isPlaying ? player.pause() : player.play())} accessibilityRole="button">
              <Text style={styles.btnText}>{isPlaying ? 'Pause' : 'Play'}</Text>
            </TouchableOpacity>
          </View>
        )}

        <Watermark email={userEmail} />

        {(loading || isSwitching) && !errorMessage && (
          <View style={styles.loadingOverlay}>
            <ActivityIndicator size="large" color="#60A5FA" />
            <Text style={styles.overlayText}>{isSwitching ? 'Switching quality…' : 'Loading lecture…'}</Text>
          </View>
        )}

        {isCaptured && (
          <View style={styles.blackoutVeil}>
            <Text style={styles.blackoutTitle}>Screen capture detected</Text>
            <Text style={styles.subtleText}>Playback is paused to protect course content.</Text>
          </View>
        )}

        {errorMessage && (
          <View style={styles.errorVeil}>
            <Text style={styles.errorTitle}>{missingLocalFile ? 'Offline file unavailable' : 'Playback issue'}</Text>
            <Text style={styles.errorText}>{errorMessage}</Text>
            <View style={styles.errorActions}>
              {missingLocalFile ? (
                <>
                  <TouchableOpacity
                    style={[styles.primaryBtn, redownloading && styles.disabledBtn]}
                    onPress={() => void handleRedownload()}
                    disabled={redownloading}
                  >
                    <Text style={styles.btnText}>{redownloading ? 'Downloading…' : 'Re-download'}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.secondaryBtn} onPress={() => retryLoad(false)}>
                    <Text style={styles.secondaryBtnText}>Stream instead</Text>
                  </TouchableOpacity>
                </>
              ) : (
                <TouchableOpacity style={styles.primaryBtn} onPress={() => retryLoad(isLocalRef.current)}>
                  <Text style={styles.btnText}>Retry</Text>
                </TouchableOpacity>
              )}
            </View>
          </View>
        )}
      </View>

      <ScrollView contentContainerStyle={styles.controlsContent}>
        <View style={styles.rowBetween}>
          <Text style={styles.sectionLabel}>Audio Mode</Text>
          <TouchableOpacity style={[styles.pill, audioOnly && styles.pillActive]} onPress={handleToggleAudioOnly} accessibilityRole="button">
            <Text style={[styles.chipText, audioOnly && styles.selectedText]}>
              {audioOnly ? 'Audio-Only: ON' : 'Audio-Only: OFF'}
            </Text>
          </TouchableOpacity>
        </View>

        <View style={styles.section}>
          <Text style={styles.sectionLabel}>Playback Speed</Text>
          <View style={styles.chipRow}>
            {SPEEDS.map((rate) => (
              <TouchableOpacity key={rate} style={[styles.chip, playbackRate === rate && styles.chipActive]} onPress={() => handleSpeed(rate)}>
                <Text style={[styles.chipText, playbackRate === rate && styles.selectedText]}>{rate}x</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>

        <View style={styles.section}>
          <Text style={styles.sectionLabel}>Quality</Text>
          <View style={styles.chipRow}>
            {sortedQualities.map((q) => (
              <TouchableOpacity key={q} style={[styles.chip, currentQuality === q && styles.chipActive]} onPress={() => void switchQuality(q)}>
                <Text style={[styles.chipText, currentQuality === q && styles.selectedText]}>{qLabel(q)}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>

        <View style={styles.section}>
          <Text style={styles.sectionLabel}>A–B Loop</Text>
          <View style={styles.chipRow}>
            <TouchableOpacity style={[styles.chip, loopA !== null && styles.chipActive]} onPress={handleSetLoopA}>
              <Text style={[styles.chipText, loopA !== null && styles.selectedText]}>
                {loopA !== null ? `A: ${formatTime(loopA)}` : 'Set A'}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.chip, loopB !== null && styles.chipActive]} onPress={handleSetLoopB}>
              <Text style={[styles.chipText, loopB !== null && styles.selectedText]}>
                {loopB !== null ? `B: ${formatTime(loopB)}` : 'Set B'}
              </Text>
            </TouchableOpacity>
            {(loopA !== null || loopB !== null) && (
              <TouchableOpacity style={styles.chip} onPress={handleClearLoop}>
                <Text style={styles.chipText}>Clear</Text>
              </TouchableOpacity>
            )}
          </View>
          {loopHint && <Text style={styles.dataBarWarn}>{loopHint}</Text>}
        </View>

        <View style={styles.section}>
          <View style={styles.rowBetween}>
            <Text style={styles.sectionLabel}>Sleep Timer</Text>
            {sleepRemainingSec !== null && <Text style={styles.linkText}>{formatTime(sleepRemainingSec)} left</Text>}
          </View>
          <View style={styles.chipRow}>
            <TouchableOpacity style={[styles.chip, sleepMinutes === null && styles.chipActive]} onPress={() => setSleepMinutes(null)}>
              <Text style={[styles.chipText, sleepMinutes === null && styles.selectedText]}>Off</Text>
            </TouchableOpacity>
            {SLEEP_OPTIONS.map((mins) => (
              <TouchableOpacity
                key={mins}
                style={[styles.chip, sleepMinutes === mins && styles.chipActive]}
                onPress={() => setSleepMinutes(mins)}
              >
                <Text style={[styles.chipText, sleepMinutes === mins && styles.selectedText]}>{mins}m</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>

        {Boolean(lecture.description) && (
          <View style={styles.section}>
            <Text style={styles.sectionLabel}>About this lecture</Text>
            <Text style={styles.descriptionText}>{lecture.description}</Text>
          </View>
        )}
      </ScrollView>

      <Modal visible={transcriptVisible} animationType="slide" transparent onRequestClose={() => setTranscriptVisible(false)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Transcript</Text>
              <TouchableOpacity onPress={() => setTranscriptVisible(false)}>
                <Text style={styles.linkText}>Close</Text>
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
                <TouchableOpacity style={styles.primaryBtn} onPress={() => void loadTranscript()}>
                  <Text style={styles.btnText}>Retry</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <ScrollView contentContainerStyle={styles.cueList}>
                {cues.map((cue, i) => (
                  <TouchableOpacity
                    key={cue.id}
                    style={[styles.cueRow, i === activeCueIndex && styles.cueRowActive]}
                    onPress={() => {
                      seekToTime(cue.startSeconds);
                      setTranscriptVisible(false);
                    }}
                  >
                    <Text style={styles.cueTime}>{formatTime(cue.startSeconds)}</Text>
                    <Text style={[styles.cueText, i === activeCueIndex && styles.cueTextActive]}>{cue.text}</Text>
                  </TouchableOpacity>
                ))}
              </ScrollView>
            )}
          </View>
        </View>
      </Modal>

      <Modal visible={notesVisible} animationType="slide" transparent onRequestClose={() => setNotesVisible(false)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Bookmarks & Notes</Text>
              <TouchableOpacity onPress={() => setNotesVisible(false)}>
                <Text style={styles.linkText}>Close</Text>
              </TouchableOpacity>
            </View>
            <View style={styles.noteComposer}>
              <TextInput
                value={noteDraft}
                onChangeText={setNoteDraft}
                placeholder={`Add note at ${formatTime(displayTime)}…`}
                placeholderTextColor="#64748B"
                style={styles.noteInput}
                returnKeyType="done"
                onSubmitEditing={() => void handleAddBookmark()}
              />
              <TouchableOpacity
                style={[styles.primaryBtn, (!noteDraft.trim() || noteSaving) && styles.disabledBtn]}
                onPress={() => void handleAddBookmark()}
                disabled={!noteDraft.trim() || noteSaving}
              >
                <Text style={styles.btnText}>{noteSaving ? 'Saving…' : 'Save'}</Text>
              </TouchableOpacity>
            </View>
            {bookmarks.length === 0 ? (
              <View style={styles.modalCenter}>
                <Text style={styles.subtleText}>No bookmarks yet. Pin a note to the current timestamp above.</Text>
              </View>
            ) : (
              <ScrollView contentContainerStyle={styles.cueList}>
                {bookmarks.map((b) => (
                  <View key={b.id} style={styles.cueRow}>
                    <TouchableOpacity
                      style={styles.noteBody}
                      onPress={() => {
                        seekToTime(b.timestampSeconds);
                        setNotesVisible(false);
                      }}
                    >
                      <Text style={styles.cueTime}>{formatTime(b.timestampSeconds)}</Text>
                      <Text style={styles.cueText}>{b.text}</Text>
                    </TouchableOpacity>
                    <TouchableOpacity onPress={() => void handleDeleteBookmark(b.id)} style={styles.noteDeleteBtn}>
                      <Text style={styles.noteDeleteText}>Delete</Text>
                    </TouchableOpacity>
                  </View>
                ))}
              </ScrollView>
            )}
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const fill = { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 } as const;
const center = { alignItems: 'center', justifyContent: 'center' } as const;

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: '#0B0F19' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#1E293B',
  },
  backBtn: { paddingVertical: 6, paddingRight: 10 },
  linkText: { color: '#93C5FD', fontSize: 14, fontWeight: '600' },
  headerTitleWrap: { flex: 1, marginHorizontal: 6 },
  headerTitle: { color: '#F8FAFC', fontSize: 15, fontWeight: '600' },
  metaText: { color: '#94A3B8', fontSize: 12, marginTop: 2 },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  ccBtn: { borderWidth: 1, borderColor: '#475569', borderRadius: 6, paddingHorizontal: 9, paddingVertical: 5, backgroundColor: '#1E293B' },
  ccText: { color: '#F8FAFC', fontSize: 12, fontWeight: '700' },
  noteComposer: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 14, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#1E293B' },
  noteInput: { flex: 1, backgroundColor: '#1E293B', color: '#F8FAFC', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8, fontSize: 14, borderWidth: 1, borderColor: '#334155' },
  noteBody: { flex: 1, flexDirection: 'row', gap: 10 },
  noteDeleteBtn: { paddingHorizontal: 8, paddingVertical: 4 },
  noteDeleteText: { color: '#FCA5A5', fontSize: 12, fontWeight: '600' },
  dataBarWrap: { paddingHorizontal: 14, paddingVertical: 8, backgroundColor: '#0F172A', borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#1E293B', gap: 5 },
  dataBarHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  dataBarText: { color: '#CBD5E1', fontSize: 12, fontWeight: '600', fontVariant: ['tabular-nums'] },
  dataBarWarn: { color: '#FBBF24', fontSize: 11, fontWeight: '700' },
  dataBarTrack: { flexDirection: 'row', height: 4, borderRadius: 999, backgroundColor: '#1E293B', overflow: 'hidden' },
  dataBarFill: { backgroundColor: '#6366F1', borderRadius: 999 },
  dataBarFillWarn: { backgroundColor: '#F59E0B' },
  playerBox: { width: '100%', aspectRatio: 16 / 9, backgroundColor: '#000000', position: 'relative' },
  videoView: { width: '100%', height: '100%' },
  audioCover: { ...fill, ...center, backgroundColor: '#0F172A', paddingHorizontal: 24, zIndex: 10 },
  audioBadge: { color: '#60A5FA', fontSize: 11, fontWeight: '700', letterSpacing: 1.2, marginBottom: 8 },
  audioTitle: { color: '#F8FAFC', fontSize: 16, fontWeight: '600', textAlign: 'center', marginBottom: 6 },
  audioMeta: { color: '#94A3B8', fontSize: 13, marginBottom: 14 },
  audioPlayBtn: { backgroundColor: '#2563EB', paddingHorizontal: 24, paddingVertical: 9, borderRadius: 20 },
  loadingOverlay: { ...fill, ...center, backgroundColor: 'rgba(0, 0, 0, 0.55)', zIndex: 15 },
  overlayText: { color: '#E2E8F0', fontSize: 13, marginTop: 8, textAlign: 'center' },
  blackoutVeil: { ...fill, ...center, backgroundColor: '#000000', paddingHorizontal: 24, zIndex: 30 },
  blackoutTitle: { color: '#F8FAFC', fontSize: 16, fontWeight: '700', marginBottom: 6 },
  subtleText: { color: '#94A3B8', fontSize: 13, textAlign: 'center' },
  errorVeil: { ...fill, ...center, backgroundColor: 'rgba(11, 15, 25, 0.96)', paddingHorizontal: 20, zIndex: 25 },
  errorTitle: { color: '#FCA5A5', fontSize: 16, fontWeight: '700', marginBottom: 6 },
  errorText: { color: '#E2E8F0', fontSize: 13, textAlign: 'center', marginBottom: 14 },
  errorActions: { flexDirection: 'row', gap: 10 },
  primaryBtn: { backgroundColor: '#2563EB', paddingHorizontal: 16, paddingVertical: 9, borderRadius: 8 },
  btnText: { color: '#FFFFFF', fontSize: 13, fontWeight: '600' },
  secondaryBtn: { backgroundColor: '#1E293B', borderWidth: 1, borderColor: '#475569', paddingHorizontal: 16, paddingVertical: 9, borderRadius: 8 },
  secondaryBtnText: { color: '#E2E8F0', fontSize: 13, fontWeight: '600' },
  disabledBtn: { opacity: 0.6 },
  controlsContent: { padding: 16, gap: 18 },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  section: { gap: 10 },
  sectionLabel: { color: '#94A3B8', fontSize: 12, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.8 },
  pill: { paddingHorizontal: 14, paddingVertical: 7, borderRadius: 999, borderWidth: 1, borderColor: '#334155', backgroundColor: '#1E293B' },
  pillActive: { borderColor: '#3B82F6', backgroundColor: '#1D4ED8' },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { paddingHorizontal: 13, paddingVertical: 8, borderRadius: 8, borderWidth: 1, borderColor: '#334155', backgroundColor: '#131A2A' },
  chipActive: { borderColor: '#60A5FA', backgroundColor: '#1E3A8A' },
  chipText: { color: '#CBD5E1', fontSize: 13, fontWeight: '600' },
  selectedText: { color: '#FFFFFF' },
  descriptionText: { color: '#CBD5E1', fontSize: 14, lineHeight: 20 },
  modalBackdrop: { flex: 1, backgroundColor: 'rgba(0, 0, 0, 0.72)', justifyContent: 'flex-end' },
  modalCard: { backgroundColor: '#0F172A', borderTopLeftRadius: 16, borderTopRightRadius: 16, maxHeight: '75%', minHeight: '40%', borderTopWidth: 1, borderColor: '#1E293B' },
  modalHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 18, paddingVertical: 14, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#1E293B' },
  modalTitle: { color: '#F8FAFC', fontSize: 16, fontWeight: '700' },
  modalCenter: { padding: 28, ...center, gap: 12 },
  cueList: { paddingHorizontal: 14, paddingVertical: 10 },
  cueRow: { flexDirection: 'row', gap: 12, paddingVertical: 10, paddingHorizontal: 10, borderRadius: 8 },
  cueRowActive: { backgroundColor: '#1E293B' },
  cueTime: { color: '#60A5FA', fontSize: 12, fontWeight: '700', minWidth: 46, marginTop: 2 },
  cueText: { flex: 1, color: '#CBD5E1', fontSize: 14, lineHeight: 20 },
  cueTextActive: { color: '#F8FAFC', fontWeight: '600' },
});
