import NetInfo from '@react-native-community/netinfo';
import React, { useCallback, useEffect, useRef, useState } from 'react';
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
import type { DownloadRecord, Lecture, QualityOption } from '../../../shared/contracts';
import { QualitySheet } from '../components/QualitySheet';
import { DEFAULT_DAILY_CAP_MB, STORAGE_SAVER_THRESHOLD } from '../config';
import { ApiError, fetchLectures, refreshOfflineLease } from '../lib/api';
import {
  getAllProgress,
  getCachedLectures,
  getDataUsage,
  getSettings,
  saveCachedLectures,
  saveOfflineLease,
  saveProgress,
  subscribeProgress,
  subscribeSettings,
  type LectureProgress,
  type UserSettings,
} from '../lib/storage';
import { formatBytes } from '../services/dataUsage';
import {
  deleteDownloadedLecture,
  downloadLecture,
  pauseDownload,
  resumeDownload,
  subscribeDownloads,
} from '../services/downloader';
import { checkOfflineAccess } from '../services/protection';

export interface CourseScreenProps {
  onPlayLecture: (
    lecture: Lecture,
    quality: QualityOption,
    isLocal: boolean,
    localUri?: string,
  ) => void;
  onOpenSettings: () => void;
  onSessionConflict: () => void;
}

interface OfflineStatus {
  allowed: boolean;
  daysLeft: number;
  reason?: 'NO_LEASE' | 'EXPIRED' | 'CLOCK_TAMPERED';
}

interface QualitySheetState {
  visible: boolean;
  lecture: Lecture | null;
  mode: 'stream' | 'download';
}

const QUALITY_LABELS: Record<QualityOption, string> = {
  audio: 'Audio-Only',
  '360p': '360p',
  '480p': '480p',
  '720p': '720p',
  '1080p': '1080p',
};

function formatDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const pad = (n: number): string => String(n).padStart(2, '0');
  if (hours > 0) {
    return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${minutes}:${pad(seconds)}`;
}

export function CourseScreen({
  onPlayLecture,
  onOpenSettings,
  onSessionConflict,
}: CourseScreenProps): React.JSX.Element {
  const [lectures, setLectures] = useState<Lecture[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [downloads, setDownloads] = useState<Record<string, DownloadRecord>>({});
  const [progressMap, setProgressMap] = useState<Record<string, LectureProgress>>({});
  const [settings, setSettings] = useState<UserSettings>({
    wifiOnlyDownloads: true,
    dailyCellularCapMb: DEFAULT_DAILY_CAP_MB,
    demoUrlTtlSeconds: null,
    demoLeaseMinutes: null,
    demoSubscriptionExpired: false,
  });
  const [usedTodayBytes, setUsedTodayBytes] = useState(0);
  const [isOnline, setIsOnline] = useState(true);
  const [isCellular, setIsCellular] = useState(false);

  const [offlineStatus, setOfflineStatus] = useState<OfflineStatus>({
    allowed: false,
    daysLeft: 0,
    reason: 'NO_LEASE',
  });
  const [refreshingLicenses, setRefreshingLicenses] = useState(false);
  const [licenseBanner, setLicenseBanner] = useState<string | null>(null);

  const [serverSubExpired, setServerSubExpired] = useState(false);
  const [sessionConflictVisible, setSessionConflictVisible] = useState(false);

  const [qualitySheet, setQualitySheet] = useState<QualitySheetState>({
    visible: false,
    lecture: null,
    mode: 'stream',
  });

  const licenseInFlightRef = useRef(false);
  const lectureActionRef = useRef<Set<string>>(new Set());
  const conflictAckRef = useRef(false);

  const subscriptionLocked = serverSubExpired || settings.demoSubscriptionExpired;

  const refreshLocalMeta = useCallback(async () => {
    const [loadedSettings, loadedProgress, usage, offline] = await Promise.all([
      getSettings(),
      getAllProgress(),
      getDataUsage(),
      checkOfflineAccess(),
    ]);
    setSettings(loadedSettings);
    setProgressMap(loadedProgress);
    setUsedTodayBytes(usage.dailyCellularBytes);
    setOfflineStatus(offline);
  }, []);

  const loadLectures = useCallback(
    async (isPullRefresh = false) => {
      if (isPullRefresh) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setLoadError(null);

      try {
        const net = await NetInfo.fetch();
        const connected = net.isConnected !== false;
        setIsOnline(connected);
        setIsCellular(net.type === 'cellular');

        if (!connected) {
          const cached = await getCachedLectures();
          if (cached.length > 0) {
            setLectures(cached);
          } else {
            setLoadError('You are offline. Connect once to load your course lectures.');
          }
          return;
        }

        const res = await fetchLectures(false);
        setServerSubExpired(false);
        setLectures(res.lectures);
        await saveCachedLectures(res.lectures);
      } catch (err) {
        if (err instanceof ApiError && err.status === 403 && err.code === 'SUBSCRIPTION_EXPIRED') {
          setServerSubExpired(true);
          const cached = await getCachedLectures();
          if (cached.length > 0) {
            setLectures(cached);
          }
        } else if (
          err instanceof ApiError &&
          err.status === 403 &&
          err.code === 'SESSION_ACTIVE_ELSEWHERE'
        ) {
          setSessionConflictVisible(true);
        } else {
          const cached = await getCachedLectures();
          if (cached.length > 0) {
            setLectures(cached);
          }
          setLoadError(
            err instanceof Error ? err.message : 'Unable to refresh lectures right now.',
          );
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
        const offline = await checkOfflineAccess();
        setOfflineStatus(offline);
      }
    },
    [],
  );

  useEffect(() => {
    const unsubscribeNet = NetInfo.addEventListener((state) => {
      setIsOnline(state.isConnected !== false);
      setIsCellular(state.type === 'cellular');
    });

    const unsubscribeDl = subscribeDownloads((records) => {
      setDownloads(records);
      void getDataUsage()
        .then((usage) => setUsedTodayBytes(usage.dailyCellularBytes))
        .catch((err) => console.warn('Failed to refresh data usage:', err));
    });

    const unsubscribeSettings = subscribeSettings((nextSettings) => {
      setSettings(nextSettings);
      void checkOfflineAccess()
        .then(setOfflineStatus)
        .catch((err) => console.warn('Failed to re-check offline access:', err));
    });

    const unsubscribeProg = subscribeProgress((nextProgress) => {
      setProgressMap(nextProgress);
    });

    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        void refreshLocalMeta();
      }
    });

    void (async () => {
      const cached = await getCachedLectures();
      if (cached.length > 0) {
        setLectures(cached);
      }
      await refreshLocalMeta();
      await loadLectures(false);
    })();

    return () => {
      unsubscribeNet();
      unsubscribeDl();
      unsubscribeSettings();
      unsubscribeProg();
      appStateSub.remove();
    };
  }, [loadLectures, refreshLocalMeta]);

  const handleRefreshAllLicenses = async (): Promise<void> => {
    if (licenseInFlightRef.current || !isOnline) return;
    licenseInFlightRef.current = true;
    setRefreshingLicenses(true);
    setLicenseBanner(null);

    try {
      const currentSettings = await getSettings();
      const res = await refreshOfflineLease(
        currentSettings.demoLeaseMinutes
          ? { demoLeaseMinutes: currentSettings.demoLeaseMinutes }
          : undefined,
      );
      await saveOfflineLease(res.lease);
      setServerSubExpired(false);
      const updatedStatus = await checkOfflineAccess();
      setOfflineStatus(updatedStatus);
      setLicenseBanner('Offline licenses refreshed successfully.');
      await loadLectures(true);
    } catch (err) {
      if (err instanceof ApiError && err.status === 403 && err.code === 'SUBSCRIPTION_EXPIRED') {
        setServerSubExpired(true);
      } else if (
        err instanceof ApiError &&
        err.status === 403 &&
        err.code === 'SESSION_ACTIVE_ELSEWHERE'
      ) {
        setSessionConflictVisible(true);
      } else {
        setLicenseBanner(
          err instanceof Error ? err.message : 'Could not refresh offline licenses.',
        );
      }
    } finally {
      licenseInFlightRef.current = false;
      setRefreshingLicenses(false);
    }
  };

  const runLectureAction = async (lectureId: string, action: () => Promise<void>): Promise<void> => {
    if (lectureActionRef.current.has(lectureId)) return;
    lectureActionRef.current.add(lectureId);
    try {
      await action();
    } catch (err) {
      if (err instanceof ApiError && err.status === 403 && err.code === 'SUBSCRIPTION_EXPIRED') {
        setServerSubExpired(true);
      } else if (
        err instanceof ApiError &&
        err.status === 403 &&
        err.code === 'SESSION_ACTIVE_ELSEWHERE'
      ) {
        setSessionConflictVisible(true);
      } else {
        Alert.alert(
          'Action Failed',
          err instanceof Error ? err.message : 'Something went wrong. Please try again.',
        );
      }
    } finally {
      lectureActionRef.current.delete(lectureId);
    }
  };

  const openQualitySheet = async (lecture: Lecture, mode: 'stream' | 'download'): Promise<void> => {
    if (subscriptionLocked || lecture.variants.length === 0) return;

    if (mode === 'stream' && !isOnline) {
      Alert.alert('Offline', 'Connect to the internet to stream, or play a downloaded copy.');
      return;
    }

    if (mode === 'download' && !isOnline) {
      Alert.alert('Offline', 'Connect to the internet to download this lecture.');
      return;
    }

    if (mode === 'download' && settings.wifiOnlyDownloads && isCellular) {
      Alert.alert(
        'Wi-Fi Only Downloads Enabled',
        'Connect to Wi-Fi to download, or turn off "Wi-Fi-only downloads" in Settings.',
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Open Settings', onPress: onOpenSettings },
        ],
      );
      return;
    }

    const usage = await getDataUsage();
    setUsedTodayBytes(usage.dailyCellularBytes);
    setQualitySheet({ visible: true, lecture, mode });
  };

  const handleQualitySelected = (quality: QualityOption): void => {
    const { lecture, mode } = qualitySheet;
    setQualitySheet({ visible: false, lecture: null, mode: 'stream' });
    if (!lecture) return;

    if (mode === 'stream') {
      onPlayLecture(lecture, quality, false);
    } else {
      void runLectureAction(lecture.id, async () => {
        await downloadLecture(lecture, quality);
      });
    }
  };

  const handlePlayOffline = (lecture: Lecture, record: DownloadRecord): void => {
    if (subscriptionLocked) {
      Alert.alert(
        'Subscription Expired',
        'Renew your subscription to unlock offline playback.',
      );
      return;
    }
    if (!offlineStatus.allowed) {
      const msg =
        offlineStatus.reason === 'CLOCK_TAMPERED'
          ? 'Your device clock appears to have moved backward. Connect online and refresh licenses.'
          : 'Your offline access license has expired. Connect online and tap Refresh All Licenses.';
      Alert.alert('Offline Access Locked', msg);
      return;
    }
    onPlayLecture(lecture, record.quality, true, record.localUri);
  };

  const confirmDeleteDownload = (lecture: Lecture, keepProgressNotice: boolean): void => {
    const body = keepProgressNotice
      ? 'This removes the offline video file to free storage while keeping your watch progress.'
      : 'Remove this offline copy from your device? Your watch progress will be kept.';

    Alert.alert('Delete Offline Copy?', body, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () => {
          void runLectureAction(lecture.id, async () => {
            await deleteDownloadedLecture(lecture.id);
          });
        },
      },
    ]);
  };

  const handleDismissStorageSaver = async (lectureId: string): Promise<void> => {
    const existing = progressMap[lectureId];
    if (!existing) return;
    await saveProgress(lectureId, { ...existing, completedPromptDismissed: true });
  };

  const renderOfflineStatusBanner = (): React.JSX.Element => {
    if (offlineStatus.allowed) {
      const dayLabel = offlineStatus.daysLeft === 1 ? 'day' : 'days';
      return (
        <View style={styles.offlineBadgeRow}>
          <View style={styles.offlineAllowedBadge}>
            <Text style={styles.offlineAllowedText}>
              Offline access: {offlineStatus.daysLeft} {dayLabel} left
            </Text>
          </View>
          <TouchableOpacity
            style={[
              styles.refreshLicenseButton,
              (!isOnline || refreshingLicenses) && styles.buttonDisabled,
            ]}
            disabled={!isOnline || refreshingLicenses}
            onPress={() => {
              void handleRefreshAllLicenses();
            }}
          >
            {refreshingLicenses ? (
              <ActivityIndicator size="small" color="#0F172A" />
            ) : (
              <Text style={styles.refreshLicenseText}>Refresh All Licenses</Text>
            )}
          </TouchableOpacity>
        </View>
      );
    }

    const title =
      offlineStatus.reason === 'CLOCK_TAMPERED'
        ? 'Clock Tamper Detected'
        : offlineStatus.reason === 'EXPIRED'
          ? 'Offline Access Expired'
          : 'Offline License Needed';
    const message =
      offlineStatus.reason === 'CLOCK_TAMPERED'
        ? 'Your device clock appears to have moved backward. Connect online and tap Refresh All Licenses to re-verify.'
        : offlineStatus.reason === 'EXPIRED'
          ? 'Your offline license has expired. Connect to the internet and tap Refresh All Licenses.'
          : 'Connect online and refresh your license to enable offline playback.';

    return (
      <View style={styles.offlineWarningCard}>
        <Text style={styles.offlineWarningTitle}>{title}</Text>
        <Text style={styles.offlineWarningBody}>{message}</Text>
        <TouchableOpacity
          style={[
            styles.refreshLicenseButtonWide,
            (!isOnline || refreshingLicenses) && styles.buttonDisabled,
          ]}
          disabled={!isOnline || refreshingLicenses}
          onPress={() => {
            void handleRefreshAllLicenses();
          }}
        >
          {refreshingLicenses ? (
            <ActivityIndicator size="small" color="#0F172A" />
          ) : (
            <Text style={styles.refreshLicenseText}>Refresh All Licenses</Text>
          )}
        </TouchableOpacity>
      </View>
    );
  };

  const renderLecture = ({ item: lecture }: { item: Lecture }): React.JSX.Element => {
    const isPlaceholder = lecture.variants.length === 0;
    const record = downloads[lecture.id];
    const progress = progressMap[lecture.id];
    const watchedRatio =
      progress && progress.durationSeconds > 0
        ? Math.min(1, Math.max(0, progress.positionSeconds / progress.durationSeconds))
        : 0;
    const showStorageSaver =
      record?.status === 'completed' &&
      watchedRatio >= STORAGE_SAVER_THRESHOLD &&
      !progress?.completedPromptDismissed;

    const dlRatio =
      record && record.totalBytes > 0
        ? Math.min(1, Math.max(0, record.downloadedBytes / record.totalBytes))
        : 0;
    const dlBarWidth = `${Math.round(dlRatio * 100)}%` as const;
    const watchBarWidth = `${Math.round(watchedRatio * 100)}%` as const;

    return (
      <View style={styles.lectureCard}>
        <View style={styles.lectureHeaderRow}>
          <Text style={styles.lectureTitle}>{lecture.title}</Text>
          {isPlaceholder ? (
            <View style={styles.comingSoonBadge}>
              <Text style={styles.comingSoonText}>Coming soon</Text>
            </View>
          ) : (
            <Text style={styles.durationText}>{formatDuration(lecture.durationSeconds)}</Text>
          )}
        </View>

        <Text style={styles.lectureDescription}>{lecture.description}</Text>

        {!isPlaceholder && progress && progress.durationSeconds > 0 ? (
          <View style={styles.progressSection}>
            <View style={styles.progressTrack}>
              <View style={[styles.watchProgressFill, { width: watchBarWidth }]} />
            </View>
            <Text style={styles.progressLabel}>
              Watched {formatDuration(progress.positionSeconds)} /{' '}
              {formatDuration(progress.durationSeconds)}
            </Text>
          </View>
        ) : null}

        {isPlaceholder ? (
          <View style={styles.actionsRow}>
            <TouchableOpacity style={[styles.actionBtn, styles.actionBtnDisabled]} disabled>
              <Text style={styles.actionBtnDisabledText}>Stream</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.actionBtn, styles.actionBtnDisabled]} disabled>
              <Text style={styles.actionBtnDisabledText}>Download</Text>
            </TouchableOpacity>
          </View>
        ) : (
          <>
            {record && record.status !== 'idle' ? (
              <View style={styles.downloadStatusBox}>
                {record.status === 'downloading' ? (
                  <>
                    <View style={styles.dlHeader}>
                      <Text style={styles.dlStatusText}>
                        Downloading {QUALITY_LABELS[record.quality]}
                      </Text>
                      <Text style={styles.dlBytesText}>
                        {formatBytes(record.downloadedBytes)} / {formatBytes(record.totalBytes)}
                      </Text>
                    </View>
                    <View style={styles.progressTrack}>
                      <View style={[styles.dlProgressFill, { width: dlBarWidth }]} />
                    </View>
                    <View style={styles.inlineActions}>
                      <TouchableOpacity
                        style={styles.secondarySmallBtn}
                        onPress={() => {
                          void runLectureAction(lecture.id, async () => {
                            await pauseDownload(lecture.id);
                          });
                        }}
                      >
                        <Text style={styles.secondarySmallBtnText}>Pause</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={styles.dangerSmallBtn}
                        onPress={() => confirmDeleteDownload(lecture, false)}
                      >
                        <Text style={styles.dangerSmallBtnText}>Cancel</Text>
                      </TouchableOpacity>
                    </View>
                  </>
                ) : null}

                {record.status === 'paused' ? (
                  <>
                    <Text style={styles.dlStatusText}>
                      Paused ({QUALITY_LABELS[record.quality]}) ·{' '}
                      {formatBytes(record.downloadedBytes)} / {formatBytes(record.totalBytes)}
                    </Text>
                    <View style={styles.inlineActions}>
                      <TouchableOpacity
                        style={[
                          styles.primarySmallBtn,
                          subscriptionLocked && styles.buttonDisabled,
                        ]}
                        disabled={subscriptionLocked}
                        onPress={() => {
                          void runLectureAction(lecture.id, async () => {
                            await resumeDownload(lecture, record.quality);
                          });
                        }}
                      >
                        <Text style={styles.primarySmallBtnText}>Resume</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={styles.dangerSmallBtn}
                        onPress={() => confirmDeleteDownload(lecture, false)}
                      >
                        <Text style={styles.dangerSmallBtnText}>Delete</Text>
                      </TouchableOpacity>
                    </View>
                  </>
                ) : null}

                {record.status === 'completed' ? (
                  <>
                    <Text style={styles.dlCompletedText}>
                      Downloaded ({QUALITY_LABELS[record.quality]}) ·{' '}
                      {formatBytes(record.totalBytes)}
                    </Text>
                  </>
                ) : null}

                {record.status === 'error' ? (
                  <>
                    <Text style={styles.dlErrorText}>
                      {record.errorMessage ?? 'Download failed.'}
                    </Text>
                    <View style={styles.inlineActions}>
                      <TouchableOpacity
                        style={[
                          styles.primarySmallBtn,
                          subscriptionLocked && styles.buttonDisabled,
                        ]}
                        disabled={subscriptionLocked}
                        onPress={() => {
                          void runLectureAction(lecture.id, async () => {
                            await resumeDownload(lecture, record.quality);
                          });
                        }}
                      >
                        <Text style={styles.primarySmallBtnText}>Retry</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={styles.dangerSmallBtn}
                        onPress={() => confirmDeleteDownload(lecture, false)}
                      >
                        <Text style={styles.dangerSmallBtnText}>Delete</Text>
                      </TouchableOpacity>
                    </View>
                  </>
                ) : null}
              </View>
            ) : null}

            {showStorageSaver && record ? (
              <View style={styles.storageSaverCard}>
                <Text style={styles.storageSaverTitle}>Storage Saver</Text>
                <Text style={styles.storageSaverBody}>
                  You have finished this lecture. Delete the offline copy (
                  {formatBytes(record.totalBytes)}) to free space? Your watch progress will be
                  kept.
                </Text>
                <View style={styles.inlineActions}>
                  <TouchableOpacity
                    style={styles.dangerSmallBtn}
                    onPress={() => confirmDeleteDownload(lecture, true)}
                  >
                    <Text style={styles.dangerSmallBtnText}>Delete Copy</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={styles.secondarySmallBtn}
                    onPress={() => {
                      void handleDismissStorageSaver(lecture.id);
                    }}
                  >
                    <Text style={styles.secondarySmallBtnText}>Keep</Text>
                  </TouchableOpacity>
                </View>
              </View>
            ) : null}

            <View style={styles.actionsRow}>
              {record?.status === 'completed' ? (
                <>
                  <TouchableOpacity
                    style={[
                      styles.actionBtn,
                      styles.playOfflineBtn,
                      (subscriptionLocked || !offlineStatus.allowed) && styles.buttonDisabled,
                    ]}
                    disabled={subscriptionLocked}
                    onPress={() => handlePlayOffline(lecture, record)}
                  >
                    <Text style={styles.primaryActionText}>Play Offline</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[
                      styles.actionBtn,
                      styles.secondaryActionBtn,
                      subscriptionLocked && styles.buttonDisabled,
                    ]}
                    disabled={subscriptionLocked}
                    onPress={() => {
                      void openQualitySheet(lecture, 'stream');
                    }}
                  >
                    <Text style={styles.secondaryActionText}>Stream</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={styles.deleteIconBtn}
                    onPress={() => confirmDeleteDownload(lecture, false)}
                  >
                    <Text style={styles.dangerSmallBtnText}>Delete</Text>
                  </TouchableOpacity>
                </>
              ) : (
                <>
                  <TouchableOpacity
                    style={[
                      styles.actionBtn,
                      styles.primaryActionBtn,
                      subscriptionLocked && styles.buttonDisabled,
                    ]}
                    disabled={subscriptionLocked}
                    onPress={() => {
                      void openQualitySheet(lecture, 'stream');
                    }}
                  >
                    <Text style={styles.primaryActionText}>Stream</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[
                      styles.actionBtn,
                      styles.secondaryActionBtn,
                      subscriptionLocked && styles.buttonDisabled,
                    ]}
                    disabled={subscriptionLocked}
                    onPress={() => {
                      void openQualitySheet(lecture, 'download');
                    }}
                  >
                    <Text style={styles.secondaryActionText}>Download</Text>
                  </TouchableOpacity>
                </>
              )}
            </View>
          </>
        )}
      </View>
    );
  };

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'bottom']}>
      <View style={styles.topBar}>
        <View>
          <Text style={styles.headerTitle}>RadiantLearn</Text>
          <Text style={styles.headerMeta}>
            {!isOnline ? 'Offline mode' : isCellular ? 'Connected via Cellular' : 'Connected via Wi-Fi'}
          </Text>
        </View>
        <TouchableOpacity style={styles.settingsButton} onPress={onOpenSettings}>
          <Text style={styles.settingsButtonText}>Settings</Text>
        </TouchableOpacity>
      </View>

      <FlatList
        data={lectures}
        keyExtractor={(item) => item.id}
        renderItem={renderLecture}
        contentContainerStyle={styles.listContent}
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
          <View style={styles.listHeader}>
            {subscriptionLocked ? (
              <View style={styles.lockedBanner}>
                <Text style={styles.lockedTitle}>Subscription Expired — Access Locked</Text>
                <Text style={styles.lockedBody}>
                  {settings.demoSubscriptionExpired && !serverSubExpired
                    ? 'Demo simulation is enabled in Settings. Turn off "Simulate Expired Subscription" in Settings to restore playback.'
                    : 'Your RadiantLearn subscription has expired. Please renew your plan to stream, download, or play offline lectures.'}
                </Text>
              </View>
            ) : null}

            {renderOfflineStatusBanner()}

            {licenseBanner ? (
              <View style={styles.infoBanner}>
                <Text style={styles.infoBannerText}>{licenseBanner}</Text>
              </View>
            ) : null}

            {loadError ? (
              <View style={styles.errorBanner}>
                <Text style={styles.errorBannerText}>{loadError}</Text>
              </View>
            ) : null}
          </View>
        }
        ListEmptyComponent={
          loading ? (
            <View style={styles.emptyState}>
              <ActivityIndicator size="large" color="#38BDF8" />
              <Text style={styles.emptyText}>Loading lectures...</Text>
            </View>
          ) : (
            <View style={styles.emptyState}>
              <Text style={styles.emptyText}>No lectures available yet.</Text>
            </View>
          )
        }
      />

      <QualitySheet
        visible={qualitySheet.visible}
        lecture={qualitySheet.lecture}
        mode={qualitySheet.mode}
        isCellular={isCellular}
        dailyCapMb={settings.dailyCellularCapMb}
        usedTodayBytes={usedTodayBytes}
        onSelect={handleQualitySelected}
        onClose={() => setQualitySheet({ visible: false, lecture: null, mode: 'stream' })}
      />

      <Modal visible={sessionConflictVisible} transparent animationType="fade">
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Session Active Elsewhere</Text>
            <Text style={styles.modalBody}>
              Your RadiantLearn account is currently signed in on another device. Please sign in
              again to move access back to this device.
            </Text>
            <TouchableOpacity
              style={styles.modalButton}
              onPress={() => {
                if (conflictAckRef.current) return;
                conflictAckRef.current = true;
                setSessionConflictVisible(false);
                onSessionConflict();
              }}
            >
              <Text style={styles.modalButtonText}>Sign In Again</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#0F172A',
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#1E293B',
  },
  headerTitle: {
    fontSize: 22,
    fontWeight: '800',
    color: '#F8FAFC',
  },
  headerMeta: {
    marginTop: 2,
    fontSize: 12,
    color: '#94A3B8',
  },
  settingsButton: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 10,
    backgroundColor: '#1E293B',
    borderWidth: 1,
    borderColor: '#334155',
  },
  settingsButtonText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#E2E8F0',
  },
  listContent: {
    padding: 16,
    paddingBottom: 32,
    gap: 12,
  },
  listHeader: {
    gap: 10,
    marginBottom: 4,
  },
  lockedBanner: {
    padding: 14,
    borderRadius: 12,
    backgroundColor: 'rgba(239, 68, 68, 0.16)',
    borderWidth: 1,
    borderColor: 'rgba(239, 68, 68, 0.55)',
  },
  lockedTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: '#FCA5A5',
  },
  lockedBody: {
    marginTop: 4,
    fontSize: 13,
    lineHeight: 18,
    color: '#FECACA',
  },
  offlineBadgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    flexWrap: 'wrap',
  },
  offlineAllowedBadge: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    backgroundColor: 'rgba(34, 197, 94, 0.16)',
    borderWidth: 1,
    borderColor: 'rgba(34, 197, 94, 0.45)',
  },
  offlineAllowedText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#86EFAC',
  },
  refreshLicenseButton: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    backgroundColor: '#38BDF8',
    minWidth: 150,
    alignItems: 'center',
  },
  refreshLicenseButtonWide: {
    marginTop: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: '#38BDF8',
    alignItems: 'center',
  },
  refreshLicenseText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#0F172A',
  },
  offlineWarningCard: {
    padding: 12,
    borderRadius: 12,
    backgroundColor: 'rgba(245, 158, 11, 0.14)',
    borderWidth: 1,
    borderColor: 'rgba(245, 158, 11, 0.5)',
  },
  offlineWarningTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: '#FCD34D',
  },
  offlineWarningBody: {
    marginTop: 3,
    fontSize: 12,
    lineHeight: 17,
    color: '#FDE68A',
  },
  infoBanner: {
    padding: 10,
    borderRadius: 10,
    backgroundColor: 'rgba(56, 189, 248, 0.14)',
    borderWidth: 1,
    borderColor: 'rgba(56, 189, 248, 0.4)',
  },
  infoBannerText: {
    fontSize: 12,
    color: '#BAE6FD',
  },
  errorBanner: {
    padding: 10,
    borderRadius: 10,
    backgroundColor: 'rgba(239, 68, 68, 0.14)',
    borderWidth: 1,
    borderColor: 'rgba(239, 68, 68, 0.45)',
  },
  errorBannerText: {
    fontSize: 12,
    color: '#FCA5A5',
  },
  lectureCard: {
    backgroundColor: '#1E293B',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#334155',
    padding: 14,
  },
  lectureHeaderRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
  },
  lectureTitle: {
    flex: 1,
    fontSize: 16,
    fontWeight: '700',
    color: '#F8FAFC',
  },
  durationText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#94A3B8',
    marginTop: 2,
  },
  comingSoonBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    backgroundColor: 'rgba(148, 163, 184, 0.16)',
    borderWidth: 1,
    borderColor: '#475569',
  },
  comingSoonText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#CBD5E1',
  },
  lectureDescription: {
    marginTop: 6,
    fontSize: 13,
    lineHeight: 18,
    color: '#94A3B8',
  },
  progressSection: {
    marginTop: 10,
  },
  progressTrack: {
    height: 5,
    borderRadius: 999,
    backgroundColor: '#0F172A',
    overflow: 'hidden',
  },
  watchProgressFill: {
    height: '100%',
    backgroundColor: '#38BDF8',
    borderRadius: 999,
  },
  dlProgressFill: {
    height: '100%',
    backgroundColor: '#22C55E',
    borderRadius: 999,
  },
  progressLabel: {
    marginTop: 4,
    fontSize: 11,
    color: '#94A3B8',
  },
  downloadStatusBox: {
    marginTop: 10,
    padding: 10,
    borderRadius: 10,
    backgroundColor: '#0F172A',
    borderWidth: 1,
    borderColor: '#334155',
    gap: 8,
  },
  dlHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  dlStatusText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#E2E8F0',
  },
  dlBytesText: {
    fontSize: 11,
    color: '#94A3B8',
  },
  dlCompletedText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#86EFAC',
  },
  dlErrorText: {
    fontSize: 12,
    color: '#FCA5A5',
  },
  storageSaverCard: {
    marginTop: 10,
    padding: 10,
    borderRadius: 10,
    backgroundColor: 'rgba(56, 189, 248, 0.1)',
    borderWidth: 1,
    borderColor: 'rgba(56, 189, 248, 0.35)',
    gap: 6,
  },
  storageSaverTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#7DD3FC',
  },
  storageSaverBody: {
    fontSize: 12,
    lineHeight: 17,
    color: '#E0F2FE',
  },
  inlineActions: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 2,
  },
  primarySmallBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: '#38BDF8',
  },
  primarySmallBtnText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#0F172A',
  },
  secondarySmallBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: '#1E293B',
    borderWidth: 1,
    borderColor: '#475569',
  },
  secondarySmallBtnText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#E2E8F0',
  },
  dangerSmallBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: 'rgba(239, 68, 68, 0.16)',
    borderWidth: 1,
    borderColor: 'rgba(239, 68, 68, 0.45)',
  },
  dangerSmallBtnText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#FCA5A5',
  },
  actionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 12,
  },
  actionBtn: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryActionBtn: {
    backgroundColor: '#38BDF8',
  },
  playOfflineBtn: {
    backgroundColor: '#22C55E',
  },
  secondaryActionBtn: {
    backgroundColor: '#0F172A',
    borderWidth: 1,
    borderColor: '#475569',
  },
  actionBtnDisabled: {
    backgroundColor: '#0F172A',
    borderWidth: 1,
    borderColor: '#1E293B',
  },
  primaryActionText: {
    fontSize: 13,
    fontWeight: '700',
    color: '#0F172A',
  },
  secondaryActionText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#E2E8F0',
  },
  actionBtnDisabledText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#475569',
  },
  deleteIconBtn: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: 'rgba(239, 68, 68, 0.14)',
    borderWidth: 1,
    borderColor: 'rgba(239, 68, 68, 0.45)',
  },
  buttonDisabled: {
    opacity: 0.45,
  },
  emptyState: {
    paddingVertical: 48,
    alignItems: 'center',
    gap: 12,
  },
  emptyText: {
    fontSize: 14,
    color: '#94A3B8',
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(2, 6, 23, 0.8)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  modalCard: {
    width: '100%',
    backgroundColor: '#1E293B',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#334155',
    padding: 20,
  },
  modalTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: '#F8FAFC',
  },
  modalBody: {
    marginTop: 8,
    fontSize: 14,
    lineHeight: 20,
    color: '#CBD5E1',
  },
  modalButton: {
    marginTop: 18,
    height: 44,
    borderRadius: 10,
    backgroundColor: '#38BDF8',
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalButtonText: {
    fontSize: 15,
    fontWeight: '700',
    color: '#0F172A',
  },
});

export default CourseScreen;
