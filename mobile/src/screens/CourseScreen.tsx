import NetInfo from '@react-native-community/netinfo';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  FlatList,
  Modal,
  RefreshControl,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import type { DownloadRecord, Lecture, QualityOption, StudyStreakState } from '../../../shared/contracts';
import { QualitySheet } from '../components/QualitySheet';
import { DEFAULT_DAILY_CAP_MB, STORAGE_SAVER_THRESHOLD } from '../config';
import { ApiError, fetchLectures, refreshOfflineLease } from '../lib/api';
import {
  getAllProgress,
  getCachedLectures,
  getDataUsage,
  getSettings,
  getStudyStreak,
  saveCachedLectures,
  saveOfflineLease,
  saveProgress,
  subscribeProgress,
  subscribeSettings,
  subscribeStudyStreak,
  type LectureProgress,
  type UserSettings,
} from '../lib/storage';
import { formatBytes, pickDefaultQuality, subscribeDataUsage } from '../services/dataUsage';
import {
  deleteDownloadedLecture,
  downloadLecture,
  enqueueDownloads,
  getQueuedLectureIds,
  pauseDownload,
  resumeDownload,
  subscribeDownloads,
} from '../services/downloader';
import { checkOfflineAccess } from '../services/protection';

export interface CourseScreenProps {
  onPlayLecture: (lecture: Lecture, quality: QualityOption, isLocal: boolean, localUri?: string) => void;
  onOpenSettings: () => void;
  onSessionConflict: () => void;
}

interface OfflineStatus {
  allowed: boolean;
  daysLeft: number;
  reason?: 'NO_LEASE' | 'EXPIRED' | 'CLOCK_TAMPERED';
}

const MB = 1024 * 1024;
const QUALITY_LABELS: Record<QualityOption, string> = {
  audio: 'Audio-Only',
  '360p': '360p',
  '480p': '480p',
  '720p': '720p',
  '1080p': '1080p',
};
const DEFAULT_SETTINGS: UserSettings = {
  wifiOnlyDownloads: true,
  dailyCellularCapMb: DEFAULT_DAILY_CAP_MB,
  defaultWifiQuality: '720p',
  defaultCellularQuality: '480p',
  showDailyDataBar: true,
  demoUrlTtlSeconds: null,
  demoLeaseMinutes: null,
  demoSubscriptionExpired: false,
};

function formatDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const sec = String(safe % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

interface LectureRowProps {
  lecture: Lecture;
  record?: DownloadRecord;
  progress?: LectureProgress;
  isQueued: boolean;
  isCellular: boolean;
  preferredQ: QualityOption;
  subscriptionLocked: boolean;
  offlineAllowed: boolean;
  onStream: (lecture: Lecture) => void;
  onDownload: (lecture: Lecture) => void;
  onPlayOffline: (lecture: Lecture, record: DownloadRecord) => void;
  onPause: (lectureId: string) => void;
  onResume: (lecture: Lecture, quality: QualityOption) => void;
  onDelete: (lecture: Lecture, storageSaver?: boolean) => void;
  onDismissSaver: (lectureId: string, progress: LectureProgress) => void;
}

const LectureRow = memo(function LectureRow({
  lecture,
  record,
  progress,
  isQueued,
  isCellular,
  preferredQ,
  subscriptionLocked,
  offlineAllowed,
  onStream,
  onDownload,
  onPlayOffline,
  onPause,
  onResume,
  onDelete,
  onDismissSaver,
}: LectureRowProps): React.JSX.Element {
  const isPlaceholder = lecture.variants.length === 0;
  const defaultQ = pickDefaultQuality(lecture.variants, isCellular, preferredQ);
  const defaultVariant = defaultQ ? lecture.variants.find((v) => v.quality === defaultQ) : undefined;
  const watchedRatio =
    progress && progress.durationSeconds > 0
      ? Math.min(1, Math.max(0, progress.positionSeconds / progress.durationSeconds))
      : 0;
  const showStorageSaver =
    record?.status === 'completed' && watchedRatio >= STORAGE_SAVER_THRESHOLD && !progress?.completedPromptDismissed;
  const dlRatio = record && record.totalBytes > 0 ? Math.min(1, Math.max(0, record.downloadedBytes / record.totalBytes)) : 0;

  return (
    <View style={s.card}>
      <View style={s.rowBetween}>
        <Text style={s.lectureTitle}>{lecture.title}</Text>
        {isPlaceholder ? (
          <View style={s.soonBadge}><Text style={s.soonText}>Coming soon</Text></View>
        ) : (
          <View style={s.rowRightMeta}>
            <Text style={s.mutedSmall}>{formatDuration(lecture.durationSeconds)}</Text>
            {defaultVariant ? (
              <Text style={s.sizeMeta}>
                {QUALITY_LABELS[defaultVariant.quality]} · {formatBytes(defaultVariant.sizeBytes)}
              </Text>
            ) : null}
          </View>
        )}
      </View>

      <Text style={s.lectureDesc}>
        {isPlaceholder ? 'Upcoming lecture — releasing soon' : lecture.description}
      </Text>

      {isQueued && record?.status !== 'downloading' && record?.status !== 'completed' ? (
        <View style={s.queuedBadge}><Text style={s.queuedText}>Queued for download</Text></View>
      ) : null}

      {!isPlaceholder && progress && progress.durationSeconds > 0 ? (
        <View style={s.progressWrap}>
          <View style={s.track}><View style={[s.fillBlue, { width: `${Math.round(watchedRatio * 100)}%` }]} /></View>
          <Text style={s.mutedSmall}>
            Watched {formatDuration(progress.positionSeconds)} / {formatDuration(progress.durationSeconds)}
          </Text>
        </View>
      ) : null}

      {isPlaceholder ? (
        <View style={s.actions}>
          <TouchableOpacity style={[s.actBtn, s.actDisabled]} disabled><Text style={s.actDisabledText}>Stream</Text></TouchableOpacity>
          <TouchableOpacity style={[s.actBtn, s.actDisabled]} disabled><Text style={s.actDisabledText}>Download</Text></TouchableOpacity>
        </View>
      ) : (
        <>
          {record && record.status !== 'idle' ? (
            <View style={s.dlBox}>
              {record.status === 'downloading' ? (
                <>
                  <View style={s.rowBetween}>
                    <Text style={s.dlText}>Downloading {QUALITY_LABELS[record.quality]}</Text>
                    <Text style={s.mutedSmall}>{formatBytes(record.downloadedBytes)} / {formatBytes(record.totalBytes)}</Text>
                  </View>
                  <View style={s.track}><View style={[s.fillGreen, { width: `${Math.round(dlRatio * 100)}%` }]} /></View>
                  <View style={s.inlineRow}>
                    <TouchableOpacity style={s.smBtnSec} onPress={() => onPause(lecture.id)}>
                      <Text style={s.smTextSec}>Pause</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={s.smBtnDanger} onPress={() => onDelete(lecture)}>
                      <Text style={s.smTextDanger}>Cancel</Text>
                    </TouchableOpacity>
                  </View>
                </>
              ) : record.status === 'completed' ? (
                <Text style={s.okText}>Downloaded ({QUALITY_LABELS[record.quality]}) · {formatBytes(record.totalBytes)}</Text>
              ) : (
                <>
                  <Text style={record.status === 'error' ? s.errText : s.dlText}>
                    {record.status === 'error'
                      ? (record.errorMessage ?? 'Download failed.')
                      : `Paused (${QUALITY_LABELS[record.quality]}) · ${formatBytes(record.downloadedBytes)} / ${formatBytes(record.totalBytes)}`}
                  </Text>
                  <View style={s.inlineRow}>
                    <TouchableOpacity
                      style={[s.smBtnPri, subscriptionLocked && s.dim]}
                      disabled={subscriptionLocked}
                      onPress={() => onResume(lecture, record.quality)}
                    >
                      <Text style={s.darkBtnText}>{record.status === 'error' ? 'Retry' : 'Resume'}</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={s.smBtnDanger} onPress={() => onDelete(lecture)}>
                      <Text style={s.smTextDanger}>Delete</Text>
                    </TouchableOpacity>
                  </View>
                </>
              )}
            </View>
          ) : null}

          {showStorageSaver && record && progress ? (
            <View style={[s.banner, s.bannerInfo, { marginTop: 10, gap: 6 }]}>
              <Text style={s.infoTitle}>Storage Saver</Text>
              <Text style={s.infoBody}>
                Finished this lecture. Delete the offline copy ({formatBytes(record.totalBytes)}) to free space? Watch progress will be kept.
              </Text>
              <View style={s.inlineRow}>
                <TouchableOpacity style={s.smBtnDanger} onPress={() => onDelete(lecture, true)}>
                  <Text style={s.smTextDanger}>Delete Copy</Text>
                </TouchableOpacity>
                <TouchableOpacity style={s.smBtnSec} onPress={() => onDismissSaver(lecture.id, progress)}>
                  <Text style={s.smTextSec}>Keep</Text>
                </TouchableOpacity>
              </View>
            </View>
          ) : null}

          <View style={s.actions}>
            {record?.status === 'completed' ? (
              <>
                <TouchableOpacity
                  style={[s.actBtn, s.actGreen, (subscriptionLocked || !offlineAllowed) && s.dim]}
                  disabled={subscriptionLocked}
                  onPress={() => onPlayOffline(lecture, record)}
                >
                  <Text style={s.darkBtnText}>Play Offline</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[s.actBtn, s.actSec, subscriptionLocked && s.dim]}
                  disabled={subscriptionLocked}
                  onPress={() => onStream(lecture)}
                >
                  <Text style={s.secBtnText}>Stream</Text>
                </TouchableOpacity>
                <TouchableOpacity style={s.smBtnDanger} onPress={() => onDelete(lecture)}>
                  <Text style={s.smTextDanger}>Delete</Text>
                </TouchableOpacity>
              </>
            ) : (
              <>
                <TouchableOpacity
                  style={[s.actBtn, s.actBlue, subscriptionLocked && s.dim]}
                  disabled={subscriptionLocked}
                  onPress={() => onStream(lecture)}
                >
                  <Text style={s.darkBtnText}>Stream</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[s.actBtn, s.actSec, subscriptionLocked && s.dim]}
                  disabled={subscriptionLocked}
                  onPress={() => onDownload(lecture)}
                >
                  <Text style={s.secBtnText}>Download</Text>
                </TouchableOpacity>
              </>
            )}
          </View>
        </>
      )}
    </View>
  );
});

export function CourseScreen({ onPlayLecture, onOpenSettings, onSessionConflict }: CourseScreenProps): React.JSX.Element {
  const [lectures, setLectures] = useState<Lecture[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [downloads, setDownloads] = useState<Record<string, DownloadRecord>>({});
  const [queuedIds, setQueuedIds] = useState<Set<string>>(() => new Set(getQueuedLectureIds()));
  const [progressMap, setProgressMap] = useState<Record<string, LectureProgress>>({});
  const [settings, setSettings] = useState<UserSettings>(DEFAULT_SETTINGS);
  const [streak, setStreak] = useState<StudyStreakState>({ currentStreak: 0, longestStreak: 0, lastStudyDateKey: null });
  const [usedTodayBytes, setUsedTodayBytes] = useState(0);
  const [isOnline, setIsOnline] = useState(true);
  const [isCellular, setIsCellular] = useState(false);
  const [offlineStatus, setOfflineStatus] = useState<OfflineStatus>({ allowed: false, daysLeft: 0, reason: 'NO_LEASE' });
  const [refreshingLicenses, setRefreshingLicenses] = useState(false);
  const [queueingBatch, setQueueingBatch] = useState(false);
  const [licenseBanner, setLicenseBanner] = useState<string | null>(null);
  const [serverSubExpired, setServerSubExpired] = useState(false);
  const [sessionConflictVisible, setSessionConflictVisible] = useState(false);
  const [qualitySheet, setQualitySheet] = useState<{ visible: boolean; lecture: Lecture | null; mode: 'stream' | 'download' }>({
    visible: false,
    lecture: null,
    mode: 'stream',
  });

  const licenseInFlightRef = useRef(false);
  const batchInFlightRef = useRef(false);
  const lectureActionRef = useRef<Set<string>>(new Set());
  const conflictAckRef = useRef(false);
  const subscriptionLocked = serverSubExpired || settings.demoSubscriptionExpired;
  const preferredQ = isCellular ? settings.defaultCellularQuality : settings.defaultWifiQuality;

  const handleApiError = useCallback((err: unknown): boolean => {
    if (err instanceof ApiError && err.status === 403 && err.code === 'SUBSCRIPTION_EXPIRED') {
      setServerSubExpired(true);
      return true;
    }
    if (err instanceof ApiError && err.status === 403 && err.code === 'SESSION_ACTIVE_ELSEWHERE') {
      setSessionConflictVisible(true);
      return true;
    }
    return false;
  }, []);

  const refreshLocalMeta = useCallback(async () => {
    const [loadedSettings, loadedProgress, usage, offline, loadedStreak] = await Promise.all([
      getSettings(),
      getAllProgress(),
      getDataUsage(),
      checkOfflineAccess(),
      getStudyStreak(),
    ]);
    setSettings(loadedSettings);
    setProgressMap(loadedProgress);
    setUsedTodayBytes(usage.dailyCellularBytes);
    setOfflineStatus(offline);
    setStreak(loadedStreak);
    setQueuedIds(new Set(getQueuedLectureIds()));
  }, []);

  const loadLectures = useCallback(
    async (isPull = false) => {
      if (isPull) setRefreshing(true);
      else setLoading(true);
      setLoadError(null);
      try {
        const net = await NetInfo.fetch();
        const connected = net.isConnected !== false;
        setIsOnline(connected);
        setIsCellular(net.type === 'cellular');
        if (!connected) {
          const cached = await getCachedLectures();
          if (cached.length > 0) setLectures(cached);
          else setLoadError('You are offline. Connect once to load your course lectures.');
          return;
        }
        const res = await fetchLectures(false);
        setServerSubExpired(false);
        setLectures(res.lectures);
        await saveCachedLectures(res.lectures);
      } catch (err) {
        const cached = await getCachedLectures();
        if (cached.length > 0) setLectures(cached);
        if (!handleApiError(err)) {
          setLoadError(err instanceof Error ? err.message : 'Unable to refresh lectures right now.');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
        setOfflineStatus(await checkOfflineAccess());
      }
    },
    [handleApiError],
  );

  useEffect(() => {
    const unsubNet = NetInfo.addEventListener((st) => {
      setIsOnline(st.isConnected !== false);
      setIsCellular(st.type === 'cellular');
    });
    const unsubDl = subscribeDownloads((records) => {
      setDownloads(records);
      setQueuedIds(new Set(getQueuedLectureIds()));
      void getDataUsage()
        .then((u) => setUsedTodayBytes(u.dailyCellularBytes))
        .catch((err) => console.warn('Failed to refresh data usage:', err));
    });
    const unsubSettings = subscribeSettings((next) => {
      setSettings(next);
      void checkOfflineAccess()
        .then(setOfflineStatus)
        .catch((err) => console.warn('Failed to re-check offline access:', err));
    });
    const unsubProg = subscribeProgress(setProgressMap);
    const unsubUsage = subscribeDataUsage((u) => setUsedTodayBytes(u.dailyCellularBytes));
    const unsubStreak = subscribeStudyStreak(setStreak);
    const appSub = AppState.addEventListener('change', (st) => {
      if (st === 'active') void refreshLocalMeta();
    });

    void (async () => {
      const cached = await getCachedLectures();
      if (cached.length > 0) setLectures(cached);
      await refreshLocalMeta();
      await loadLectures(false);
    })();

    return () => {
      unsubNet();
      unsubDl();
      unsubSettings();
      unsubProg();
      unsubUsage();
      unsubStreak();
      appSub.remove();
    };
  }, [loadLectures, refreshLocalMeta]);

  const handleRefreshAllLicenses = useCallback(async (): Promise<void> => {
    if (licenseInFlightRef.current || !isOnline) return;
    licenseInFlightRef.current = true;
    setRefreshingLicenses(true);
    setLicenseBanner(null);
    try {
      const cur = await getSettings();
      const res = await refreshOfflineLease(cur.demoLeaseMinutes ? { demoLeaseMinutes: cur.demoLeaseMinutes } : undefined);
      await saveOfflineLease(res.lease);
      setServerSubExpired(false);
      setOfflineStatus(await checkOfflineAccess());
      setLicenseBanner('Offline licenses refreshed successfully.');
      await loadLectures(true);
    } catch (err) {
      if (!handleApiError(err)) {
        setLicenseBanner(err instanceof Error ? err.message : 'Could not refresh offline licenses.');
      }
    } finally {
      licenseInFlightRef.current = false;
      setRefreshingLicenses(false);
    }
  }, [handleApiError, isOnline, loadLectures]);

  const remainingToDownload = useMemo(
    () =>
      lectures.filter(
        (l) =>
          l.variants.length > 0 &&
          downloads[l.id]?.status !== 'completed' &&
          downloads[l.id]?.status !== 'downloading' &&
          !queuedIds.has(l.id),
      ),
    [downloads, lectures, queuedIds],
  );

  const handleDownloadRemaining = useCallback(async (): Promise<void> => {
    if (batchInFlightRef.current || subscriptionLocked || remainingToDownload.length === 0) return;
    if (!isOnline) {
      Alert.alert('Offline', 'Connect to Wi-Fi to queue remaining downloads.');
      return;
    }
    if (settings.wifiOnlyDownloads && isCellular) {
      Alert.alert(
        'Wi-Fi Required',
        'Connect to Wi-Fi to batch-download remaining lectures, or turn off "Wi-Fi-only downloads" in Settings.',
        [{ text: 'Cancel', style: 'cancel' }, { text: 'Open Settings', onPress: onOpenSettings }],
      );
      return;
    }
    batchInFlightRef.current = true;
    setQueueingBatch(true);
    setLicenseBanner(null);
    try {
      const items = remainingToDownload
        .map((lecture) => ({
          lecture,
          quality: pickDefaultQuality(lecture.variants, isCellular, preferredQ),
        }))
        .filter((item): item is { lecture: Lecture; quality: QualityOption } => item.quality !== null);
      const result = await enqueueDownloads(items);
      setQueuedIds(new Set(getQueuedLectureIds()));
      setLicenseBanner(
        result.queued > 0
          ? `Queued ${result.queued} lecture${result.queued === 1 ? '' : 's'} for download${result.skipped > 0 ? ` (${result.skipped} skipped)` : ''}.`
          : 'All available lectures are already downloaded or queued.',
      );
    } catch (err) {
      if (!handleApiError(err)) {
        Alert.alert('Queue Failed', err instanceof Error ? err.message : 'Could not queue downloads.');
      }
    } finally {
      batchInFlightRef.current = false;
      setQueueingBatch(false);
    }
  }, [handleApiError, isCellular, isOnline, onOpenSettings, preferredQ, remainingToDownload, settings.wifiOnlyDownloads, subscriptionLocked]);

  const runAction = useCallback(async (lectureId: string, fn: () => Promise<void>): Promise<void> => {
    if (lectureActionRef.current.has(lectureId)) return;
    lectureActionRef.current.add(lectureId);
    try {
      await fn();
    } catch (err) {
      if (!handleApiError(err)) {
        Alert.alert('Action Failed', err instanceof Error ? err.message : 'Something went wrong. Please try again.');
      }
    } finally {
      lectureActionRef.current.delete(lectureId);
    }
  }, [handleApiError]);

  const openQualitySheet = useCallback(async (lecture: Lecture, mode: 'stream' | 'download'): Promise<void> => {
    if (subscriptionLocked || lecture.variants.length === 0) return;
    if (!isOnline) {
      Alert.alert(
        'Offline',
        mode === 'stream' ? 'Connect to the internet to stream, or play a downloaded copy.' : 'Connect to the internet to download this lecture.',
      );
      return;
    }
    if (mode === 'download' && settings.wifiOnlyDownloads && isCellular) {
      Alert.alert(
        'Wi-Fi Only Downloads Enabled',
        'Connect to Wi-Fi to download, or turn off "Wi-Fi-only downloads" in Settings.',
        [{ text: 'Cancel', style: 'cancel' }, { text: 'Open Settings', onPress: onOpenSettings }],
      );
      return;
    }
    setUsedTodayBytes((await getDataUsage()).dailyCellularBytes);
    setQualitySheet({ visible: true, lecture, mode });
  }, [isCellular, isOnline, onOpenSettings, settings.wifiOnlyDownloads, subscriptionLocked]);

  const confirmDelete = useCallback((lecture: Lecture, storageSaver = false): void => {
    Alert.alert(
      'Delete Offline Copy?',
      storageSaver
        ? 'This removes the offline video file to free storage while keeping your watch progress.'
        : 'Remove this offline copy from your device? Your watch progress will be kept.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete', style: 'destructive', onPress: () => { void runAction(lecture.id, () => deleteDownloadedLecture(lecture.id)); } },
      ],
    );
  }, [runAction]);

  const handlePlayOffline = useCallback((lecture: Lecture, record: DownloadRecord): void => {
    if (subscriptionLocked) {
      Alert.alert('Subscription Expired', 'Renew your subscription to unlock offline playback.');
      return;
    }
    if (!offlineStatus.allowed) {
      Alert.alert(
        'Offline Access Locked',
        offlineStatus.reason === 'CLOCK_TAMPERED'
          ? 'Your device clock appears to have moved backward. Connect online and refresh licenses.'
          : 'Your offline access license has expired. Connect online and tap Refresh All Licenses.',
      );
      return;
    }
    onPlayLecture(lecture, record.quality, true, record.localUri);
  }, [offlineStatus.allowed, offlineStatus.reason, onPlayLecture, subscriptionLocked]);

  const continueWatching = useMemo(() => {
    let best: { lecture: Lecture; progress: LectureProgress } | null = null;
    for (const lecture of lectures) {
      if (lecture.variants.length === 0) continue;
      const p = progressMap[lecture.id];
      if (!p || p.durationSeconds <= 0 || p.positionSeconds <= 5) continue;
      if (p.positionSeconds / p.durationSeconds >= STORAGE_SAVER_THRESHOLD) continue;
      if (!best || p.updatedAt > best.progress.updatedAt) best = { lecture, progress: p };
    }
    return best;
  }, [lectures, progressMap]);

  const handleResumeContinue = useCallback((): void => {
    if (!continueWatching || subscriptionLocked) return;
    const { lecture, progress } = continueWatching;
    const rec = downloads[lecture.id];
    if (rec?.status === 'completed') {
      handlePlayOffline(lecture, rec);
      return;
    }
    if (!isOnline) {
      Alert.alert('Offline', 'Connect to the internet to resume streaming this lecture.');
      return;
    }
    const q = pickDefaultQuality(lecture.variants, isCellular, progress.lastQuality) ?? preferredQ;
    onPlayLecture(lecture, q, false);
  }, [continueWatching, downloads, handlePlayOffline, isCellular, isOnline, onPlayLecture, preferredQ, subscriptionLocked]);

  const handleStreamRow = useCallback((l: Lecture) => { void openQualitySheet(l, 'stream'); }, [openQualitySheet]);
  const handleDownloadRow = useCallback((l: Lecture) => { void openQualitySheet(l, 'download'); }, [openQualitySheet]);
  const handlePauseRow = useCallback((id: string) => { void runAction(id, () => pauseDownload(id)); }, [runAction]);
  const handleResumeRow = useCallback((l: Lecture, q: QualityOption) => { void runAction(l.id, () => resumeDownload(l, q)); }, [runAction]);
  const handleDismissSaver = useCallback((id: string, p: LectureProgress) => {
    void saveProgress(id, { ...p, completedPromptDismissed: true });
  }, []);

  const renderLectureItem = useCallback(
    ({ item }: { item: Lecture }) => (
      <LectureRow
        lecture={item}
        record={downloads[item.id]}
        progress={progressMap[item.id]}
        isQueued={queuedIds.has(item.id)}
        isCellular={isCellular}
        preferredQ={preferredQ}
        subscriptionLocked={subscriptionLocked}
        offlineAllowed={offlineStatus.allowed}
        onStream={handleStreamRow}
        onDownload={handleDownloadRow}
        onPlayOffline={handlePlayOffline}
        onPause={handlePauseRow}
        onResume={handleResumeRow}
        onDelete={confirmDelete}
        onDismissSaver={handleDismissSaver}
      />
    ),
    [
      confirmDelete,
      downloads,
      handleDismissSaver,
      handleDownloadRow,
      handlePauseRow,
      handlePlayOffline,
      handleResumeRow,
      handleStreamRow,
      isCellular,
      offlineStatus.allowed,
      preferredQ,
      progressMap,
      queuedIds,
      subscriptionLocked,
    ],
  );

  const keyExtractor = useCallback((item: Lecture) => item.id, []);

  const renderRefreshBtn = (wide = false): React.JSX.Element => (
    <TouchableOpacity
      style={[s.refreshBtn, wide && s.refreshBtnWide, (!isOnline || refreshingLicenses) && s.dim]}
      disabled={!isOnline || refreshingLicenses}
      onPress={() => { void handleRefreshAllLicenses(); }}
    >
      {refreshingLicenses ? <ActivityIndicator size="small" color="#0F172A" /> : <Text style={s.darkBtnText}>Refresh All Licenses</Text>}
    </TouchableOpacity>
  );

  const renderOfflineBanner = (): React.JSX.Element => {
    if (offlineStatus.allowed) {
      return (
        <View style={s.offlineRow}>
          <View style={s.okBadge}>
            <Text style={s.okText}>Offline access: {offlineStatus.daysLeft} {offlineStatus.daysLeft === 1 ? 'day' : 'days'} left</Text>
          </View>
          {renderRefreshBtn(false)}
        </View>
      );
    }
    const copy =
      offlineStatus.reason === 'CLOCK_TAMPERED'
        ? ['Clock Tamper Detected', 'Your device clock appears moved backward. Connect online and tap Refresh All Licenses to re-verify.']
        : offlineStatus.reason === 'EXPIRED'
          ? ['Offline Access Expired', 'Your offline license has expired. Connect to the internet and tap Refresh All Licenses.']
          : ['Offline License Needed', 'Connect online and refresh your license to enable offline playback.'];
    return (
      <View style={[s.banner, s.bannerWarn]}>
        <Text style={s.warnTitle}>{copy[0]}</Text>
        <Text style={s.warnBody}>{copy[1]}</Text>
        {renderRefreshBtn(true)}
      </View>
    );
  };

  const capBytes = settings.dailyCellularCapMb * MB;
  const capRatio = capBytes > 0 ? Math.min(1, Math.max(0, usedTodayBytes / capBytes)) : 0;
  const capOver = capBytes > 0 && usedTodayBytes > capBytes;
  const continueRatio =
    continueWatching && continueWatching.progress.durationSeconds > 0
      ? Math.min(1, Math.max(0, continueWatching.progress.positionSeconds / continueWatching.progress.durationSeconds))
      : 0;

  return (
    <SafeAreaView style={s.safe} edges={['top', 'bottom']}>
      <View style={s.topBar}>
        <View>
          <View style={s.brandRow}>
            <Text style={s.headerTitle}>RadiantLearn</Text>
            {streak.currentStreak >= 1 ? (
              <View style={s.streakPill}>
                <Text style={s.streakText}>{streak.currentStreak}-day streak</Text>
              </View>
            ) : null}
          </View>
          <Text style={s.mutedSmall}>
            {!isOnline ? 'Offline mode' : isCellular ? 'Connected via Cellular' : 'Connected via Wi-Fi'}
          </Text>
        </View>
        <TouchableOpacity style={s.settingsBtn} onPress={onOpenSettings}>
          <Text style={s.secBtnText}>Settings</Text>
        </TouchableOpacity>
      </View>

      {settings.showDailyDataBar ? (
        <View style={s.dataBar}>
          <View style={s.rowBetween}>
            <Text style={[s.dataBarText, capOver && s.warnTextInline]}>
              Today&apos;s data: {formatBytes(usedTodayBytes)} / {formatBytes(capBytes)}
            </Text>
            <Text style={s.mutedSmall}>Default: {QUALITY_LABELS[preferredQ]}</Text>
          </View>
          <View style={s.track}>
            <View style={[capOver ? s.fillWarn : s.fillBlue, { width: `${Math.round(capRatio * 100)}%` }]} />
          </View>
        </View>
      ) : null}

      <FlatList
        data={lectures}
        keyExtractor={keyExtractor}
        renderItem={renderLectureItem}
        contentContainerStyle={s.list}
        initialNumToRender={8}
        maxToRenderPerBatch={6}
        windowSize={7}
        removeClippedSubviews
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              void refreshLocalMeta();
              void loadLectures(true);
            }}
            tintColor="#38BDF8"
          />
        }
        ListHeaderComponent={
          <View style={s.headerStack}>
            {subscriptionLocked ? (
              <View style={[s.banner, s.bannerErr]}>
                <Text style={s.errTitle}>Subscription Expired — Access Locked</Text>
                <Text style={s.errBody}>
                  {settings.demoSubscriptionExpired && !serverSubExpired
                    ? 'Demo simulation is enabled. Turn off "Simulate Expired Subscription" in Settings to restore playback.'
                    : 'Your RadiantLearn subscription has expired. Please renew your plan to access lectures.'}
                </Text>
              </View>
            ) : null}

            {continueWatching && !subscriptionLocked ? (
              <View style={s.continueCard}>
                <View style={s.rowBetween}>
                  <View style={s.flex1}>
                    <Text style={s.continueEyebrow}>Continue Watching</Text>
                    <Text style={s.continueTitle} numberOfLines={1}>{continueWatching.lecture.title}</Text>
                    <Text style={s.mutedSmall}>
                      Resume at {formatDuration(continueWatching.progress.positionSeconds)} / {formatDuration(continueWatching.progress.durationSeconds)}
                    </Text>
                  </View>
                  <TouchableOpacity style={s.resumeBtn} onPress={handleResumeContinue}>
                    <Text style={s.darkBtnText}>Resume</Text>
                  </TouchableOpacity>
                </View>
                <View style={[s.track, { marginTop: 8 }]}>
                  <View style={[s.fillBlue, { width: `${Math.round(continueRatio * 100)}%` }]} />
                </View>
              </View>
            ) : null}

            {renderOfflineBanner()}

            {remainingToDownload.length > 0 && !subscriptionLocked ? (
              <TouchableOpacity
                style={[s.batchBtn, (!isOnline || queueingBatch) && s.dim]}
                disabled={!isOnline || queueingBatch}
                onPress={() => { void handleDownloadRemaining(); }}
              >
                {queueingBatch ? (
                  <ActivityIndicator size="small" color="#E2E8F0" />
                ) : (
                  <Text style={s.secBtnText}>
                    Download Remaining (Wi-Fi) · {remainingToDownload.length}
                  </Text>
                )}
              </TouchableOpacity>
            ) : null}

            {licenseBanner ? (
              <View style={[s.banner, s.bannerInfo]}><Text style={s.infoBody}>{licenseBanner}</Text></View>
            ) : null}
            {loadError ? (
              <View style={[s.banner, s.bannerErr]}><Text style={s.errText}>{loadError}</Text></View>
            ) : null}
          </View>
        }
        ListEmptyComponent={
          <View style={s.empty}>
            {loading ? <ActivityIndicator size="large" color="#38BDF8" /> : null}
            <Text style={s.lectureDesc}>{loading ? 'Loading lectures...' : 'No lectures available yet.'}</Text>
          </View>
        }
      />

      <QualitySheet
        visible={qualitySheet.visible}
        lecture={qualitySheet.lecture}
        mode={qualitySheet.mode}
        isCellular={isCellular}
        dailyCapMb={settings.dailyCellularCapMb}
        usedTodayBytes={usedTodayBytes}
        onSelect={(quality) => {
          const { lecture, mode } = qualitySheet;
          setQualitySheet({ visible: false, lecture: null, mode: 'stream' });
          if (!lecture) return;
          if (mode === 'stream') onPlayLecture(lecture, quality, false);
          else void runAction(lecture.id, () => downloadLecture(lecture, quality));
        }}
        onClose={() => setQualitySheet({ visible: false, lecture: null, mode: 'stream' })}
      />

      <Modal visible={sessionConflictVisible} transparent animationType="fade">
        <View style={s.modalBg}>
          <View style={s.modalCard}>
            <Text style={s.modalTitle}>Session Active Elsewhere</Text>
            <Text style={s.modalBody}>
              Your RadiantLearn account is currently signed in on another device. Sign in again to move access back here.
            </Text>
            <TouchableOpacity
              style={[s.actBtn, s.actBlue, { marginTop: 18, flex: 0, height: 44 }]}
              onPress={() => {
                if (conflictAckRef.current) return;
                conflictAckRef.current = true;
                setSessionConflictVisible(false);
                onSessionConflict();
              }}
            >
              <Text style={s.darkBtnText}>Sign In Again</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  flex1: { flex: 1 },
  safe: { flex: 1, backgroundColor: '#0F172A' },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#1E293B',
  },
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  headerTitle: { fontSize: 22, fontWeight: '800', color: '#F8FAFC' },
  streakPill: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, backgroundColor: 'rgba(56, 189, 248, 0.14)', borderWidth: 1, borderColor: 'rgba(56, 189, 248, 0.35)' },
  streakText: { fontSize: 11, fontWeight: '600', color: '#7DD3FC' },
  settingsBtn: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 10, backgroundColor: '#1E293B', borderWidth: 1, borderColor: '#334155' },
  dataBar: { paddingHorizontal: 16, paddingVertical: 8, backgroundColor: '#0B1220', borderBottomWidth: 1, borderBottomColor: '#1E293B', gap: 5 },
  dataBarText: { fontSize: 12, fontWeight: '600', color: '#CBD5E1' },
  warnTextInline: { color: '#FCD34D' },
  rowRightMeta: { alignItems: 'flex-end', gap: 2 },
  sizeMeta: { fontSize: 11, fontWeight: '700', color: '#7DD3FC' },
  list: { padding: 16, paddingBottom: 32, gap: 12 },
  headerStack: { gap: 10, marginBottom: 4 },
  continueCard: { padding: 14, borderRadius: 14, backgroundColor: '#162032', borderWidth: 1, borderColor: 'rgba(56, 189, 248, 0.45)' },
  continueEyebrow: { fontSize: 11, fontWeight: '700', color: '#7DD3FC', textTransform: 'uppercase', letterSpacing: 0.5 },
  continueTitle: { marginTop: 2, fontSize: 15, fontWeight: '700', color: '#F8FAFC' },
  resumeBtn: { paddingHorizontal: 14, paddingVertical: 9, borderRadius: 10, backgroundColor: '#38BDF8', alignSelf: 'center' },
  batchBtn: { paddingVertical: 10, borderRadius: 10, backgroundColor: '#1E293B', borderWidth: 1, borderColor: '#475569', alignItems: 'center' },
  banner: { padding: 12, borderRadius: 12, borderWidth: 1 },
  bannerErr: { backgroundColor: 'rgba(239, 68, 68, 0.14)', borderColor: 'rgba(239, 68, 68, 0.5)' },
  bannerWarn: { backgroundColor: 'rgba(245, 158, 11, 0.14)', borderColor: 'rgba(245, 158, 11, 0.5)' },
  bannerInfo: { backgroundColor: 'rgba(56, 189, 248, 0.12)', borderColor: 'rgba(56, 189, 248, 0.4)' },
  errTitle: { fontSize: 15, fontWeight: '700', color: '#FCA5A5' },
  errBody: { marginTop: 4, fontSize: 13, lineHeight: 18, color: '#FECACA' },
  errText: { fontSize: 12, color: '#FCA5A5' },
  warnTitle: { fontSize: 14, fontWeight: '700', color: '#FCD34D' },
  warnBody: { marginTop: 3, fontSize: 12, lineHeight: 17, color: '#FDE68A' },
  infoTitle: { fontSize: 13, fontWeight: '700', color: '#7DD3FC' },
  infoBody: { fontSize: 12, lineHeight: 17, color: '#BAE6FD' },
  offlineRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' },
  okBadge: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 999, backgroundColor: 'rgba(34, 197, 94, 0.16)', borderWidth: 1, borderColor: 'rgba(34, 197, 94, 0.45)' },
  okText: { fontSize: 12, fontWeight: '700', color: '#86EFAC' },
  refreshBtn: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10, backgroundColor: '#38BDF8', minWidth: 150, alignItems: 'center' },
  refreshBtnWide: { marginTop: 10, width: '100%' },
  card: { backgroundColor: '#1E293B', borderRadius: 14, borderWidth: 1, borderColor: '#334155', padding: 14 },
  rowBetween: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 },
  lectureTitle: { flex: 1, fontSize: 16, fontWeight: '700', color: '#F8FAFC' },
  lectureDesc: { marginTop: 6, fontSize: 13, lineHeight: 18, color: '#94A3B8' },
  mutedSmall: { fontSize: 12, color: '#94A3B8' },
  soonBadge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6, backgroundColor: 'rgba(148, 163, 184, 0.16)', borderWidth: 1, borderColor: '#475569' },
  soonText: { fontSize: 11, fontWeight: '700', color: '#CBD5E1' },
  queuedBadge: { alignSelf: 'flex-start', marginTop: 8, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6, backgroundColor: 'rgba(56, 189, 248, 0.14)', borderWidth: 1, borderColor: 'rgba(56, 189, 248, 0.4)' },
  queuedText: { fontSize: 11, fontWeight: '600', color: '#7DD3FC' },
  progressWrap: { marginTop: 10, gap: 4 },
  track: { height: 5, borderRadius: 999, backgroundColor: '#0F172A', overflow: 'hidden' },
  fillBlue: { height: '100%', backgroundColor: '#38BDF8', borderRadius: 999 },
  fillGreen: { height: '100%', backgroundColor: '#22C55E', borderRadius: 999 },
  fillWarn: { height: '100%', backgroundColor: '#F59E0B', borderRadius: 999 },
  dlBox: { marginTop: 10, padding: 10, borderRadius: 10, backgroundColor: '#0F172A', borderWidth: 1, borderColor: '#334155', gap: 8 },
  dlText: { fontSize: 12, fontWeight: '600', color: '#E2E8F0' },
  inlineRow: { flexDirection: 'row', gap: 8, marginTop: 2 },
  smBtnPri: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8, backgroundColor: '#38BDF8' },
  smBtnSec: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8, backgroundColor: '#1E293B', borderWidth: 1, borderColor: '#475569' },
  smBtnDanger: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, backgroundColor: 'rgba(239, 68, 68, 0.16)', borderWidth: 1, borderColor: 'rgba(239, 68, 68, 0.45)', justifyContent: 'center' },
  smTextSec: { fontSize: 12, fontWeight: '600', color: '#E2E8F0' },
  smTextDanger: { fontSize: 12, fontWeight: '600', color: '#FCA5A5' },
  actions: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 12 },
  actBtn: { flex: 1, paddingVertical: 10, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  actBlue: { backgroundColor: '#38BDF8' },
  actGreen: { backgroundColor: '#22C55E' },
  actSec: { backgroundColor: '#0F172A', borderWidth: 1, borderColor: '#475569' },
  actDisabled: { backgroundColor: '#0F172A', borderWidth: 1, borderColor: '#1E293B' },
  darkBtnText: { fontSize: 12, fontWeight: '700', color: '#0F172A' },
  secBtnText: { fontSize: 13, fontWeight: '600', color: '#E2E8F0' },
  actDisabledText: { fontSize: 13, fontWeight: '600', color: '#475569' },
  dim: { opacity: 0.45 },
  empty: { paddingVertical: 48, alignItems: 'center', gap: 12 },
  modalBg: { flex: 1, backgroundColor: 'rgba(2, 6, 23, 0.8)', alignItems: 'center', justifyContent: 'center', padding: 20 },
  modalCard: { width: '100%', backgroundColor: '#1E293B', borderRadius: 16, borderWidth: 1, borderColor: '#334155', padding: 20 },
  modalTitle: { fontSize: 18, fontWeight: '700', color: '#F8FAFC' },
  modalBody: { marginTop: 8, fontSize: 14, lineHeight: 20, color: '#CBD5E1' },
});
