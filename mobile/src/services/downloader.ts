import NetInfo, { NetInfoStateType, type NetInfoState } from '@react-native-community/netinfo';
import { fetch } from 'expo/fetch';
import { Directory, File, FileMode, Paths } from 'expo-file-system';

import type { DownloadRecord, Lecture, QualityOption } from '../../../shared/contracts';
import { FREE_DISK_BUFFER_BYTES, LECTURES_DIR_NAME } from '../config';
import { ApiError, signLectureUrl } from '../lib/api';
import { getDownloads, getSettings, removeDownload, saveDownload } from '../lib/storage';
import { addDataUsage } from './dataUsage';

const PERSIST_INTERVAL_BYTES = 500 * 1024;
const MAX_CONSECUTIVE_AUTH_REFRESHES = 3;
const MAX_CONSECUTIVE_STALLS = 3;

type AbortReason = 'pause' | 'abort' | 'wifi_drop' | null;

type ActiveTask = {
  lecture: Lecture;
  quality: QualityOption;
  controller: AbortController;
  reason: AbortReason;
  promise: Promise<void>;
};

// Reads mutable abort reason without stale TypeScript control-flow narrowing across awaits.
function getAbortReason(task: ActiveTask): AbortReason {
  return task.reason;
}

type DownloadListener = (records: Record<string, DownloadRecord>) => void;

const listeners = new Set<DownloadListener>();
const activeTasks = new Map<string, ActiveTask>();
const autoPausedByWifi = new Map<string, { lecture: Lecture; quality: QualityOption }>();

let recordsCache: Record<string, DownloadRecord> = {};
let hydrated = false;
let hydratePromise: Promise<void> | null = null;
let netInfoUnsubscribe: (() => void) | null = null;
let currentIsCellular = false;

function sanitizeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function getLecturesDir(): Directory {
  return new Directory(Paths.document, LECTURES_DIR_NAME);
}

function ensureLecturesDir(): Directory {
  const dir = getLecturesDir();
  if (!dir.exists) {
    dir.create({ intermediates: true, idempotent: true });
  }
  return dir;
}

function getLectureFiles(lectureId: string, quality: QualityOption): {
  finalFile: File;
  partFile: File;
} {
  const dir = getLecturesDir();
  const ext = quality === 'audio' ? 'm4a' : 'mp4';
  const baseName = `${sanitizeSegment(lectureId)}_${quality}.${ext}`;
  return {
    finalFile: new File(dir, baseName),
    partFile: new File(dir, `${baseName}.part`),
  };
}

function safeFileSize(uri: string): number {
  try {
    const file = new File(uri);
    return file.exists ? file.size : 0;
  } catch (error) {
    console.warn('[downloader] Failed to inspect file size:', uri, error);
    return 0;
  }
}

function safeDeleteUri(uri: string): void {
  try {
    const file = new File(uri);
    if (file.exists) {
      file.delete();
    }
  } catch (error) {
    console.warn('[downloader] Failed to delete file:', uri, error);
  }
}

function cloneRecords(): Record<string, DownloadRecord> {
  return { ...recordsCache };
}

function emit(): void {
  const snapshot = cloneRecords();
  for (const listener of listeners) {
    listener(snapshot);
  }
}

async function setAndPersistRecord(record: DownloadRecord): Promise<void> {
  recordsCache[record.lectureId] = record;
  emit();
  await saveDownload(record);
}

function isWifiConnected(state: NetInfoState): boolean {
  return Boolean(state.isConnected && state.type === NetInfoStateType.wifi);
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === 'AbortError') ||
    (typeof error === 'object' &&
      error !== null &&
      'name' in error &&
      (error as { name?: unknown }).name === 'AbortError')
  );
}

function formatDownloadError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403 && error.code === 'SUBSCRIPTION_EXPIRED') {
      return 'Subscription expired — renew to download lectures.';
    }
    if (error.status === 403 && error.code === 'SESSION_ACTIVE_ELSEWHERE') {
      return 'Session active on another device. Please sign in again.';
    }
    return error.message;
  }

  const message = error instanceof Error ? error.message : String(error);
  if (/ENOSPC|no space|disk full|storage full|not enough space|insufficient storage/i.test(message)) {
    return 'Storage full — free up device space and try again.';
  }
  return message || 'Download failed. Please try again.';
}

function formatMb(bytes: number): string {
  return `${Math.ceil(bytes / (1024 * 1024))} MB`;
}

function parseTotalFromContentRange(header: string | null): number {
  if (!header) {
    return 0;
  }
  const match = header.match(/\/(\d+)\s*$/);
  if (!match) {
    return 0;
  }
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function ensureNetInfoSubscription(): void {
  if (netInfoUnsubscribe) {
    return;
  }

  netInfoUnsubscribe = NetInfo.addEventListener((state) => {
    void handleNetInfoChange(state);
  });
}

async function recordDownloadedUsage(lectureId: string, bytes: number): Promise<void> {
  if (bytes <= 0) {
    return;
  }
  try {
    await addDataUsage(lectureId, bytes, currentIsCellular);
  } catch (error) {
    console.warn('[downloader] Failed to record download data usage:', lectureId, error);
  }
}

async function handleNetInfoChange(state: NetInfoState): Promise<void> {
  const onWifi = isWifiConnected(state);
  currentIsCellular = Boolean(state.isConnected && state.type === NetInfoStateType.cellular);
  let wifiOnly = true;

  try {
    const settings = await getSettings();
    wifiOnly = settings.wifiOnlyDownloads;
  } catch (error) {
    console.warn('[downloader] Failed to read settings on network change:', error);
    return;
  }

  if (wifiOnly && !onWifi && activeTasks.size > 0) {
    const pausePromises: Promise<void>[] = [];
    for (const [lectureId, task] of activeTasks.entries()) {
      if (task.reason !== null) {
        continue;
      }
      task.reason = 'wifi_drop';
      autoPausedByWifi.set(lectureId, { lecture: task.lecture, quality: task.quality });
      task.controller.abort();
      pausePromises.push(task.promise.catch(() => undefined));
    }
    await Promise.allSettled(pausePromises);
    return;
  }

  if (onWifi && autoPausedByWifi.size > 0) {
    const toResume = Array.from(autoPausedByWifi.values());
    autoPausedByWifi.clear();
    for (const entry of toResume) {
      resumeDownload(entry.lecture, entry.quality).catch((error) => {
        console.warn('[downloader] Auto-resume on Wi-Fi failed:', entry.lecture.id, error);
      });
    }
  }
}

async function ensureHydrated(): Promise<void> {
  ensureNetInfoSubscription();

  if (hydrated) {
    return;
  }

  if (!hydratePromise) {
    hydratePromise = (async () => {
      const stored = await getDownloads();
      const normalized: Record<string, DownloadRecord> = {};

      for (const [lectureId, record] of Object.entries(stored)) {
        if (record.status === 'downloading') {
          const onDisk = safeFileSize(record.partUri);
          const paused: DownloadRecord = {
            ...record,
            status: 'paused',
            downloadedBytes: onDisk,
          };
          normalized[lectureId] = paused;
          await saveDownload(paused);
        } else {
          normalized[lectureId] = record;
        }
      }

      recordsCache = normalized;
      hydrated = true;
      emit();
    })().catch((error) => {
      hydratePromise = null;
      throw error;
    });
  }

  await hydratePromise;
}

function computeQueuedRemainingBytes(excludeLectureId: string): number {
  let remaining = 0;
  for (const record of Object.values(recordsCache)) {
    if (record.lectureId === excludeLectureId) {
      continue;
    }
    if (record.status === 'downloading' || record.status === 'paused') {
      remaining += Math.max(0, record.totalBytes - record.downloadedBytes);
    }
  }
  return remaining;
}

async function requestSignedUrl(lectureId: string, quality: QualityOption) {
  const settings = await getSettings();
  return signLectureUrl({
    lectureId,
    quality,
    ...(settings.demoUrlTtlSeconds != null ? { demoTtlSeconds: settings.demoUrlTtlSeconds } : {}),
  });
}

async function executeDownload(
  task: ActiveTask,
  variantSizeBytes: number,
  initialFinalFile: File,
  initialPartFile: File,
  initialBytes: number
): Promise<void> {
  const { lecture, quality, controller } = task;
  const partFile = initialPartFile;
  const finalFile = initialFinalFile;

  let downloadedBytes = initialBytes;
  let totalBytes = variantSizeBytes;
  let consecutiveAuthRefreshes = 0;
  let consecutiveStalls = 0;
  let didResetForRangeError = false;

  const finalUri = finalFile.uri;
  const partUri = partFile.uri;

  const baseRecord = (): DownloadRecord => ({
    lectureId: lecture.id,
    quality,
    status: 'downloading',
    downloadedBytes,
    totalBytes,
    localUri: finalUri,
    partUri,
  });

  if (getAbortReason(task) === 'abort') {
    return;
  }
  await setAndPersistRecord(baseRecord());

  let signed = await requestSignedUrl(lecture.id, quality);
  if (signed.sizeBytes > 0) {
    totalBytes = signed.sizeBytes;
  }

  while (!controller.signal.aborted) {
    if (totalBytes > 0 && downloadedBytes === totalBytes && partFile.exists) {
      break;
    }

    const headers: Record<string, string> = {};
    if (downloadedBytes > 0) {
      headers.Range = `bytes=${downloadedBytes}-`;
    }

    const response = await fetch(signed.url, {
      headers,
      signal: controller.signal,
    });

    if (response.status === 401 || response.status === 403) {
      consecutiveAuthRefreshes += 1;
      if (consecutiveAuthRefreshes > MAX_CONSECUTIVE_AUTH_REFRESHES) {
        throw new Error('Download link expired repeatedly. Please try again.');
      }
      signed = await requestSignedUrl(lecture.id, quality);
      if (signed.sizeBytes > 0) {
        totalBytes = signed.sizeBytes;
      }
      continue;
    }

    if (response.status === 416) {
      const diskBytes = safeFileSize(partFile.uri);
      if (totalBytes > 0 && diskBytes === totalBytes) {
        downloadedBytes = diskBytes;
        break;
      }
      if (!didResetForRangeError) {
        didResetForRangeError = true;
        safeDeleteUri(partFile.uri);
        downloadedBytes = 0;
        await setAndPersistRecord(baseRecord());
        continue;
      }
      throw new Error('Server rejected byte range for download. Please retry.');
    }

    if (!response.ok) {
      throw new Error(`Download failed (HTTP ${response.status}).`);
    }

    if (totalBytes <= 0) {
      const fromRange = parseTotalFromContentRange(response.headers.get('content-range'));
      const lengthHeader = Number.parseInt(response.headers.get('content-length') ?? '', 10);
      if (fromRange > 0) {
        totalBytes = fromRange;
      } else if (Number.isFinite(lengthHeader) && lengthHeader > 0) {
        totalBytes = response.status === 206 ? downloadedBytes + lengthHeader : lengthHeader;
      }
    }

    const isAppending = downloadedBytes > 0 && response.status === 206;
    if (!isAppending) {
      downloadedBytes = 0;
    }

    if (!partFile.exists) {
      partFile.create({ intermediates: true, overwrite: true });
    }

    const body = response.body;
    if (!body) {
      throw new Error('Download response stream is unavailable.');
    }

    const reader = body.getReader();
    const handle = partFile.open(isAppending ? FileMode.Append : FileMode.Truncate);
    const bytesAtAttemptStart = downloadedBytes;
    let bytesSincePersist = 0;

    try {
      while (!controller.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (!value || value.byteLength === 0) {
          continue;
        }

        await handle.writeBytes(value);
        downloadedBytes += value.byteLength;
        bytesSincePersist += value.byteLength;
        consecutiveAuthRefreshes = 0;
        consecutiveStalls = 0;

        if (bytesSincePersist >= PERSIST_INTERVAL_BYTES) {
          const usageBytes = bytesSincePersist;
          bytesSincePersist = 0;
          if (getAbortReason(task) === 'abort') {
            break;
          }
          await recordDownloadedUsage(lecture.id, usageBytes);
          await setAndPersistRecord(baseRecord());
        }
      }
    } finally {
      handle.close();
      if (controller.signal.aborted) {
        reader.cancel().catch((cancelErr) => {
          console.warn('[downloader] Stream cancel error:', cancelErr);
        });
      }
    }

    if (bytesSincePersist > 0 && getAbortReason(task) !== 'abort') {
      const usageBytes = bytesSincePersist;
      bytesSincePersist = 0;
      await recordDownloadedUsage(lecture.id, usageBytes);
      await setAndPersistRecord(baseRecord());
    }

    if (controller.signal.aborted) {
      break;
    }

    if (totalBytes > 0 && downloadedBytes >= totalBytes) {
      break;
    }

    // If connection closed early without error, check whether progress was made.
    if (downloadedBytes === bytesAtAttemptStart) {
      consecutiveStalls += 1;
      if (consecutiveStalls >= MAX_CONSECUTIVE_STALLS) {
        throw new Error('Download interrupted repeatedly before finishing.');
      }
    }

    if (totalBytes <= 0) {
      // Unknown total size and server closed cleanly.
      totalBytes = safeFileSize(partFile.uri);
      break;
    }
  }

  if (controller.signal.aborted) {
    const actualBytes = safeFileSize(partUri);
    const reason = getAbortReason(task);
    if (reason === 'abort') {
      return;
    }
    await setAndPersistRecord({
      lectureId: lecture.id,
      quality,
      status: 'paused',
      downloadedBytes: actualBytes,
      totalBytes,
      localUri: finalUri,
      partUri,
      ...(reason === 'wifi_drop'
        ? { errorMessage: 'Paused — waiting for Wi-Fi' }
        : {}),
    });
    return;
  }

  const finalSize = safeFileSize(partUri);
  if (totalBytes <= 0 || finalSize !== totalBytes) {
    await setAndPersistRecord({
      lectureId: lecture.id,
      quality,
      status: 'error',
      downloadedBytes: finalSize,
      totalBytes,
      localUri: finalUri,
      partUri,
      errorMessage: 'Download incomplete or file size mismatch. Tap retry to resume.',
    });
    throw new Error('Download incomplete or file size mismatch.');
  }

  if (finalFile.exists) {
    finalFile.delete();
  }
  await partFile.move(finalFile, { overwrite: true });

  await setAndPersistRecord({
    lectureId: lecture.id,
    quality,
    status: 'completed',
    downloadedBytes: finalSize,
    totalBytes,
    localUri: finalUri,
    partUri,
  });
}

export async function downloadLecture(lecture: Lecture, quality: QualityOption): Promise<void> {
  await ensureHydrated();

  const existingTask = activeTasks.get(lecture.id);
  if (existingTask) {
    if (existingTask.quality === quality) {
      return existingTask.promise;
    }
    await pauseDownload(lecture.id);
  }

  const variant = lecture.variants.find((item) => item.quality === quality);
  if (!variant) {
    throw new Error(`Quality "${quality}" is not available for this lecture.`);
  }

  ensureLecturesDir();
  const { finalFile, partFile } = getLectureFiles(lecture.id, quality);

  // If switching quality for the same lecture, remove previous quality artifacts first.
  const previous = recordsCache[lecture.id];
  if (previous && previous.quality !== quality) {
    safeDeleteUri(previous.localUri);
    safeDeleteUri(previous.partUri);
  }

  let existingPartBytes = safeFileSize(partFile.uri);
  if (existingPartBytes > variant.sizeBytes) {
    safeDeleteUri(partFile.uri);
    existingPartBytes = 0;
  }

  // Already downloaded and intact.
  if (
    finalFile.exists &&
    finalFile.size === variant.sizeBytes &&
    variant.sizeBytes > 0 &&
    previous?.quality === quality &&
    previous?.status === 'completed'
  ) {
    return;
  }

  const isResumeSameQuality = previous?.quality === quality && existingPartBytes > 0;
  const neededForThis = isResumeSameQuality
    ? Math.max(0, variant.sizeBytes - existingPartBytes)
    : variant.sizeBytes;
  const queuedRemainingBytes = computeQueuedRemainingBytes(lecture.id);
  const requiredFreeBytes = neededForThis + FREE_DISK_BUFFER_BYTES + queuedRemainingBytes;
  const freeDiskBytes = Paths.availableDiskSpace;

  if (Number.isFinite(freeDiskBytes) && freeDiskBytes < requiredFreeBytes) {
    const message = `Not enough storage space. Need ${formatMb(requiredFreeBytes)} free (includes 150 MB buffer), but only ${formatMb(freeDiskBytes)} is available.`;
    await setAndPersistRecord({
      lectureId: lecture.id,
      quality,
      status: 'error',
      downloadedBytes: existingPartBytes,
      totalBytes: variant.sizeBytes,
      localUri: finalFile.uri,
      partUri: partFile.uri,
      errorMessage: message,
    });
    throw new Error(message);
  }

  const [settings, netState] = await Promise.all([getSettings(), NetInfo.fetch()]);
  currentIsCellular = Boolean(netState.isConnected && netState.type === NetInfoStateType.cellular);
  if (settings.wifiOnlyDownloads && !isWifiConnected(netState)) {
    autoPausedByWifi.set(lecture.id, { lecture, quality });
    await setAndPersistRecord({
      lectureId: lecture.id,
      quality,
      status: 'paused',
      downloadedBytes: existingPartBytes,
      totalBytes: variant.sizeBytes,
      localUri: finalFile.uri,
      partUri: partFile.uri,
      errorMessage: 'Waiting for Wi-Fi to download',
    });
    return;
  }

  autoPausedByWifi.delete(lecture.id);

  const task: ActiveTask = {
    lecture,
    quality,
    controller: new AbortController(),
    reason: null,
    promise: Promise.resolve(),
  };

  task.promise = executeDownload(task, variant.sizeBytes, finalFile, partFile, existingPartBytes)
    .catch(async (error) => {
      if (isAbortError(error) || task.controller.signal.aborted) {
        if (task.reason === 'abort') {
          return;
        }
        const actualBytes = safeFileSize(partFile.uri);
        await setAndPersistRecord({
          lectureId: lecture.id,
          quality,
          status: 'paused',
          downloadedBytes: actualBytes,
          totalBytes: variant.sizeBytes,
          localUri: finalFile.uri,
          partUri: partFile.uri,
          ...(task.reason === 'wifi_drop'
            ? { errorMessage: 'Paused — waiting for Wi-Fi' }
            : {}),
        });
        return;
      }

      const errorMessage = formatDownloadError(error);
      const actualBytes = safeFileSize(partFile.uri);
      await setAndPersistRecord({
        lectureId: lecture.id,
        quality,
        status: 'error',
        downloadedBytes: actualBytes,
        totalBytes: variant.sizeBytes,
        localUri: finalFile.uri,
        partUri: partFile.uri,
        errorMessage,
      });
      throw error instanceof Error ? error : new Error(errorMessage);
    })
    .finally(() => {
      if (activeTasks.get(lecture.id) === task) {
        activeTasks.delete(lecture.id);
      }
    });

  activeTasks.set(lecture.id, task);
  return task.promise;
}

export async function pauseDownload(lectureId: string): Promise<void> {
  await ensureHydrated();
  autoPausedByWifi.delete(lectureId);

  const task = activeTasks.get(lectureId);
  if (task) {
    task.reason = 'pause';
    task.controller.abort();
    await task.promise.catch(() => undefined);
    return;
  }

  const existing = recordsCache[lectureId];
  if (existing && existing.status === 'downloading') {
    const onDisk = safeFileSize(existing.partUri);
    await setAndPersistRecord({
      ...existing,
      status: 'paused',
      downloadedBytes: onDisk,
    });
  }
}

export async function resumeDownload(lecture: Lecture, quality: QualityOption): Promise<void> {
  return downloadLecture(lecture, quality);
}

export async function deleteDownloadedLecture(lectureId: string): Promise<void> {
  await ensureHydrated();
  autoPausedByWifi.delete(lectureId);

  const task = activeTasks.get(lectureId);
  if (task) {
    task.reason = 'abort';
    task.controller.abort();
    await task.promise.catch(() => undefined);
  }

  const existing = recordsCache[lectureId];
  if (existing) {
    safeDeleteUri(existing.localUri);
    safeDeleteUri(existing.partUri);
  }

  // Sweep any leftover artifacts matching this lectureId in lectures/.
  try {
    const dir = getLecturesDir();
    if (dir.exists) {
      const prefix = `${sanitizeSegment(lectureId)}_`;
      for (const entry of dir.list()) {
        if (entry instanceof File && entry.name.startsWith(prefix)) {
          entry.delete();
        }
      }
    }
  } catch (error) {
    console.warn('[downloader] Failed sweeping leftover lecture files:', lectureId, error);
  }

  delete recordsCache[lectureId];
  emit();
  await removeDownload(lectureId);
}

export async function abortAllDownloads(): Promise<void> {
  autoPausedByWifi.clear();

  const tasks = Array.from(activeTasks.values());
  for (const task of tasks) {
    task.reason = 'abort';
    task.controller.abort();
  }

  await Promise.allSettled(tasks.map((task) => task.promise));
  activeTasks.clear();
  recordsCache = {};
  emit();
}

export function subscribeDownloads(listener: DownloadListener): () => void {
  listeners.add(listener);
  listener(cloneRecords());

  ensureHydrated().catch((error) => {
    console.warn('[downloader] Failed to hydrate downloads:', error);
  });

  return () => {
    listeners.delete(listener);
  };
}
