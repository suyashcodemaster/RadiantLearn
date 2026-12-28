import NetInfo, { NetInfoStateType, type NetInfoState } from '@react-native-community/netinfo';
import { fetch } from 'expo/fetch';
import { Directory, File, FileMode, Paths } from 'expo-file-system';

import type { DownloadRecord, DownloadStatus, Lecture, QualityOption } from '../../../shared/contracts';
import { FREE_DISK_BUFFER_BYTES, LECTURES_DIR_NAME } from '../config';
import { ApiError, signLectureUrl } from '../lib/api';
import { logDebug } from '../lib/debugLog';
import { getDownloads, getSettings, removeDownload, saveDownload } from '../lib/storage';
import { addDataUsage } from './dataUsage';

const PERSIST_INTERVAL_BYTES = 500 * 1024;
const MAX_AUTH_REFRESHES = 3;
const MAX_STALLS = 3;

type AbortReason = 'pause' | 'abort' | 'wifi_drop' | null;
type ActiveTask = {
  lecture: Lecture;
  quality: QualityOption;
  controller: AbortController;
  reason: AbortReason;
  promise: Promise<void>;
};
type DownloadListener = (records: Record<string, DownloadRecord>) => void;

const listeners = new Set<DownloadListener>();
const activeTasks = new Map<string, ActiveTask>();
const autoPausedByWifi = new Map<string, { lecture: Lecture; quality: QualityOption }>();

let recordsCache: Record<string, DownloadRecord> = {};
let hydrated = false;
let hydratePromise: Promise<void> | null = null;
let netInfoUnsub: (() => void) | null = null;
let isCellular = false;

// Reads mutable abort reason without stale TS control-flow narrowing across awaits.
const getAbortReason = (task: ActiveTask): AbortReason => task.reason;
const sanitize = (v: string) => v.replace(/[^a-zA-Z0-9_-]/g, '_');
const lecturesDir = () => new Directory(Paths.document, LECTURES_DIR_NAME);
const isWifi = (s: NetInfoState) => Boolean(s.isConnected && s.type === NetInfoStateType.wifi);
const isCell = (s: NetInfoState) => Boolean(s.isConnected && s.type === NetInfoStateType.cellular);
const formatMb = (bytes: number) => `${Math.ceil(bytes / (1024 * 1024))} MB`;
const isAbortErr = (e: unknown) =>
  (e instanceof Error && e.name === 'AbortError') ||
  (typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'AbortError');

function lectureFiles(lectureId: string, quality: QualityOption) {
  const dir = lecturesDir();
  const base = `${sanitize(lectureId)}_${quality}.${quality === 'audio' ? 'm4a' : 'mp4'}`;
  return { finalFile: new File(dir, base), partFile: new File(dir, `${base}.part`) };
}

function makeRecord(
  lectureId: string,
  quality: QualityOption,
  status: DownloadStatus,
  downloadedBytes: number,
  totalBytes: number,
  localUri: string,
  partUri: string,
  errorMessage?: string
): DownloadRecord {
  return {
    lectureId,
    quality,
    status,
    downloadedBytes,
    totalBytes,
    localUri,
    partUri,
    ...(errorMessage ? { errorMessage } : {}),
  };
}

function safeSize(uri: string): number {
  try {
    const file = new File(uri);
    return file.exists ? file.size : 0;
  } catch (error) {
    console.warn('[downloader] Failed to inspect file size:', uri, error);
    return 0;
  }
}

function safeDelete(uri: string): void {
  try {
    const file = new File(uri);
    if (file.exists) file.delete();
  } catch (error) {
    console.warn('[downloader] Failed to delete file:', uri, error);
  }
}

function emit(): void {
  const snapshot = { ...recordsCache };
  for (const listener of listeners) listener(snapshot);
}

async function setRecord(record: DownloadRecord): Promise<void> {
  recordsCache[record.lectureId] = record;
  emit();
  await saveDownload(record);
}

async function recordUsage(lectureId: string, bytes: number): Promise<void> {
  if (bytes <= 0) return;
  try {
    await addDataUsage(lectureId, bytes, isCellular);
  } catch (error) {
    console.warn('[downloader] Failed to record download data usage:', lectureId, error);
  }
}

function formatError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403 && error.code === 'SUBSCRIPTION_EXPIRED') {
      return 'Subscription expired — renew to download lectures.';
    }
    if (error.status === 403 && error.code === 'SESSION_ACTIVE_ELSEWHERE') {
      return 'Session active on another device. Please sign in again.';
    }
    return error.message;
  }
  const msg = error instanceof Error ? error.message : String(error);
  if (/ENOSPC|no space|disk full|storage full|not enough space|insufficient storage/i.test(msg)) {
    return 'Storage full — free up device space and try again.';
  }
  return msg || 'Download failed. Please try again.';
}

function parseContentRangeTotal(header: string | null): number {
  const match = header?.match(/\/(\d+)\s*$/);
  const parsed = match ? Number.parseInt(match[1], 10) : 0;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

async function signUrl(lectureId: string, quality: QualityOption) {
  const settings = await getSettings();
  return signLectureUrl({
    lectureId,
    quality,
    ...(settings.demoUrlTtlSeconds != null ? { demoTtlSeconds: settings.demoUrlTtlSeconds } : {}),
  });
}

async function onNetChange(state: NetInfoState): Promise<void> {
  const onWifi = isWifi(state);
  isCellular = isCell(state);
  let wifiOnly = true;
  try {
    wifiOnly = (await getSettings()).wifiOnlyDownloads;
  } catch (error) {
    console.warn('[downloader] Failed to read settings on network change:', error);
    return;
  }

  if (wifiOnly && !onWifi && activeTasks.size > 0) {
    const pauses: Promise<void>[] = [];
    for (const [lectureId, task] of activeTasks.entries()) {
      if (task.reason !== null) continue;
      task.reason = 'wifi_drop';
      autoPausedByWifi.set(lectureId, { lecture: task.lecture, quality: task.quality });
      task.controller.abort();
      pauses.push(task.promise.catch(() => undefined));
      logDebug('warn', 'DOWNLOAD', `Paused ${lectureId} (Wi-Fi dropped)`);
    }
    await Promise.allSettled(pauses);
    return;
  }

  if (onWifi && autoPausedByWifi.size > 0) {
    const queued = Array.from(autoPausedByWifi.values());
    autoPausedByWifi.clear();
    for (const entry of queued) {
      logDebug('info', 'DOWNLOAD', `Auto-resuming ${entry.lecture.id} (Wi-Fi restored)`);
      resumeDownload(entry.lecture, entry.quality).catch((error) => {
        console.warn('[downloader] Auto-resume on Wi-Fi failed:', entry.lecture.id, error);
        logDebug('error', 'DOWNLOAD', `Auto-resume failed ${entry.lecture.id}: ${formatError(error)}`);
      });
    }
  }
}

async function ensureHydrated(): Promise<void> {
  if (!netInfoUnsub) {
    netInfoUnsub = NetInfo.addEventListener((state) => {
      void onNetChange(state);
    });
  }
  if (hydrated) return;
  if (!hydratePromise) {
    hydratePromise = (async () => {
      const stored = await getDownloads();
      const next: Record<string, DownloadRecord> = {};
      for (const [id, rec] of Object.entries(stored)) {
        if (rec.status === 'downloading') {
          const paused: DownloadRecord = { ...rec, status: 'paused', downloadedBytes: safeSize(rec.partUri) };
          next[id] = paused;
          await saveDownload(paused);
        } else {
          next[id] = rec;
        }
      }
      recordsCache = next;
      hydrated = true;
      emit();
    })().catch((error) => {
      hydratePromise = null;
      throw error;
    });
  }
  await hydratePromise;
}

function queuedRemaining(excludeId: string): number {
  let sum = 0;
  for (const r of Object.values(recordsCache)) {
    if (r.lectureId !== excludeId && (r.status === 'downloading' || r.status === 'paused')) {
      sum += Math.max(0, r.totalBytes - r.downloadedBytes);
    }
  }
  return sum;
}

async function runDownload(
  task: ActiveTask,
  variantSize: number,
  finalFile: File,
  partFile: File,
  initialBytes: number
): Promise<void> {
  const { lecture, quality, controller } = task;
  // Capture URIs before partFile.move(), which mutates partFile.uri in SDK 58.
  const finalUri = finalFile.uri;
  const partUri = partFile.uri;
  let downloaded = initialBytes;
  let total = variantSize;
  let authRefreshes = 0;
  let stalls = 0;
  let resetForRange = false;

  const save = (status: DownloadStatus, bytes = downloaded, msg?: string) =>
    setRecord(makeRecord(lecture.id, quality, status, bytes, total, finalUri, partUri, msg));

  if (getAbortReason(task) === 'abort') return;
  await save('downloading');
  logDebug('info', 'DOWNLOAD', `${initialBytes > 0 ? 'Resume' : 'Start'} ${lecture.id} ${quality} offset=${initialBytes} total=${variantSize}`);

  let signed = await signUrl(lecture.id, quality);
  if (signed.sizeBytes > 0) total = signed.sizeBytes;

  while (!controller.signal.aborted) {
    if (total > 0 && downloaded === total && partFile.exists) break;

    const headers: Record<string, string> = downloaded > 0 ? { Range: `bytes=${downloaded}-` } : {};
    const res = await fetch(signed.url, { headers, signal: controller.signal });

    if (res.status === 401 || res.status === 403) {
      authRefreshes += 1;
      logDebug('warn', 'DOWNLOAD', `HTTP ${res.status} on ${lecture.id} refresh #${authRefreshes} offset=${downloaded}`);
      if (authRefreshes > MAX_AUTH_REFRESHES) {
        throw new Error('Download link expired repeatedly. Please try again.');
      }
      signed = await signUrl(lecture.id, quality);
      if (signed.sizeBytes > 0) total = signed.sizeBytes;
      continue;
    }

    if (res.status === 416) {
      const disk = safeSize(partUri);
      if (total > 0 && disk === total) {
        downloaded = disk;
        break;
      }
      if (!resetForRange) {
        resetForRange = true;
        logDebug('warn', 'DOWNLOAD', `HTTP 416 reset .part for ${lecture.id}`);
        safeDelete(partUri);
        downloaded = 0;
        await save('downloading');
        continue;
      }
      throw new Error('Server rejected byte range for download. Please retry.');
    }

    if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}).`);

    if (total <= 0) {
      const fromRange = parseContentRangeTotal(res.headers.get('content-range'));
      const len = Number.parseInt(res.headers.get('content-length') ?? '', 10);
      total = fromRange > 0 ? fromRange : Number.isFinite(len) && len > 0 ? (res.status === 206 ? downloaded + len : len) : 0;
    }

    const appending = downloaded > 0 && res.status === 206;
    if (!appending) downloaded = 0;
    if (!partFile.exists) partFile.create({ intermediates: true, overwrite: true });
    if (!res.body) throw new Error('Download response stream is unavailable.');

    const reader = res.body.getReader();
    const handle = partFile.open(appending ? FileMode.Append : FileMode.Truncate);
    const startBytes = downloaded;
    let pending = 0;

    try {
      while (!controller.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        await handle.writeBytes(value);
        downloaded += value.byteLength;
        pending += value.byteLength;
        authRefreshes = 0;
        stalls = 0;
        if (pending >= PERSIST_INTERVAL_BYTES) {
          const flushed = pending;
          pending = 0;
          if (getAbortReason(task) === 'abort') break;
          await recordUsage(lecture.id, flushed);
          await save('downloading');
        }
      }
    } finally {
      handle.close();
      if (controller.signal.aborted) {
        reader.cancel().catch((err) => console.warn('[downloader] Stream cancel error:', err));
      }
    }

    if (pending > 0 && getAbortReason(task) !== 'abort') {
      await recordUsage(lecture.id, pending);
      await save('downloading');
    }
    if (controller.signal.aborted) break;
    if (total > 0 && downloaded >= total) break;
    if (downloaded === startBytes && (stalls += 1) >= MAX_STALLS) {
      throw new Error('Download interrupted repeatedly before finishing.');
    }
    if (total <= 0) {
      total = safeSize(partUri);
      break;
    }
  }

  if (controller.signal.aborted) {
    const reason = getAbortReason(task);
    if (reason === 'abort') return;
    await save('paused', safeSize(partUri), reason === 'wifi_drop' ? 'Paused — waiting for Wi-Fi' : undefined);
    return;
  }

  const finalSize = safeSize(partUri);
  if (total <= 0 || finalSize !== total) {
    logDebug('error', 'DOWNLOAD', `Size mismatch ${lecture.id}: actual=${finalSize} expected=${total}`);
    await save('error', finalSize, 'Download incomplete or file size mismatch. Tap retry to resume.');
    throw new Error('Download incomplete or file size mismatch.');
  }

  if (finalFile.exists) finalFile.delete();
  await partFile.move(finalFile, { overwrite: true });
  await save('completed', finalSize);
  logDebug('info', 'DOWNLOAD', `Completed ${lecture.id} ${quality} bytes=${finalSize}`);
}

export async function downloadLecture(lecture: Lecture, quality: QualityOption): Promise<void> {
  await ensureHydrated();

  const existingTask = activeTasks.get(lecture.id);
  if (existingTask) {
    if (existingTask.quality === quality) return existingTask.promise;
    await pauseDownload(lecture.id);
  }

  const variant = lecture.variants.find((item) => item.quality === quality);
  if (!variant) throw new Error(`Quality "${quality}" is not available for this lecture.`);

  const dir = lecturesDir();
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  const { finalFile, partFile } = lectureFiles(lecture.id, quality);
  const finalUri = finalFile.uri;
  const partUri = partFile.uri;

  const previous = recordsCache[lecture.id];
  if (previous && previous.quality !== quality) {
    safeDelete(previous.localUri);
    safeDelete(previous.partUri);
  }

  let partBytes = safeSize(partUri);
  if (partBytes > variant.sizeBytes) {
    safeDelete(partUri);
    partBytes = 0;
  }

  if (
    finalFile.exists &&
    finalFile.size === variant.sizeBytes &&
    variant.sizeBytes > 0 &&
    previous?.quality === quality &&
    previous?.status === 'completed'
  ) {
    return;
  }

  const needed = previous?.quality === quality && partBytes > 0 ? Math.max(0, variant.sizeBytes - partBytes) : variant.sizeBytes;
  const required = needed + FREE_DISK_BUFFER_BYTES + queuedRemaining(lecture.id);
  const free = Paths.availableDiskSpace;
  if (Number.isFinite(free) && free < required) {
    const msg = `Not enough storage space. Need ${formatMb(required)} free (includes 150 MB buffer), but only ${formatMb(free)} is available.`;
    logDebug('error', 'DOWNLOAD', `Disk check failed ${lecture.id}: need=${required} free=${free}`);
    await setRecord(makeRecord(lecture.id, quality, 'error', partBytes, variant.sizeBytes, finalUri, partUri, msg));
    throw new Error(msg);
  }

  const [settings, netState] = await Promise.all([getSettings(), NetInfo.fetch()]);
  isCellular = isCell(netState);
  if (settings.wifiOnlyDownloads && !isWifi(netState)) {
    autoPausedByWifi.set(lecture.id, { lecture, quality });
    logDebug('warn', 'DOWNLOAD', `Waiting for Wi-Fi: ${lecture.id} ${quality}`);
    await setRecord(makeRecord(lecture.id, quality, 'paused', partBytes, variant.sizeBytes, finalUri, partUri, 'Waiting for Wi-Fi to download'));
    return;
  }

  autoPausedByWifi.delete(lecture.id);
  const task: ActiveTask = { lecture, quality, controller: new AbortController(), reason: null, promise: Promise.resolve() };
  task.promise = runDownload(task, variant.sizeBytes, finalFile, partFile, partBytes)
    .catch(async (error) => {
      if (isAbortErr(error) || task.controller.signal.aborted) {
        const reason = getAbortReason(task);
        if (reason === 'abort') return;
        await setRecord(
          makeRecord(lecture.id, quality, 'paused', safeSize(partUri), variant.sizeBytes, finalUri, partUri, reason === 'wifi_drop' ? 'Paused — waiting for Wi-Fi' : undefined)
        );
        return;
      }
      const msg = formatError(error);
      logDebug('error', 'DOWNLOAD', `Failed ${lecture.id}: ${msg}`);
      await setRecord(makeRecord(lecture.id, quality, 'error', safeSize(partUri), variant.sizeBytes, finalUri, partUri, msg));
      throw error instanceof Error ? error : new Error(msg);
    })
    .finally(() => {
      if (activeTasks.get(lecture.id) === task) activeTasks.delete(lecture.id);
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
    logDebug('info', 'DOWNLOAD', `Paused ${lectureId}`);
    await task.promise.catch(() => undefined);
    return;
  }
  const existing = recordsCache[lectureId];
  if (existing?.status === 'downloading') {
    await setRecord({ ...existing, status: 'paused', downloadedBytes: safeSize(existing.partUri) });
  }
}

export const resumeDownload = (lecture: Lecture, quality: QualityOption): Promise<void> =>
  downloadLecture(lecture, quality);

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
    safeDelete(existing.localUri);
    safeDelete(existing.partUri);
  }
  try {
    const dir = lecturesDir();
    if (dir.exists) {
      const prefix = `${sanitize(lectureId)}_`;
      for (const entry of dir.list()) {
        if (entry instanceof File && entry.name.startsWith(prefix)) entry.delete();
      }
    }
  } catch (error) {
    console.warn('[downloader] Failed sweeping leftover lecture files:', lectureId, error);
  }
  delete recordsCache[lectureId];
  emit();
  await removeDownload(lectureId);
  logDebug('info', 'DOWNLOAD', `Deleted ${lectureId}`);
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
  if (tasks.length > 0) logDebug('info', 'DOWNLOAD', `Aborted ${tasks.length} active download(s)`);
}

export function subscribeDownloads(listener: DownloadListener): () => void {
  listeners.add(listener);
  listener({ ...recordsCache });
  ensureHydrated().catch((error) => console.warn('[downloader] Failed to hydrate downloads:', error));
  return () => {
    listeners.delete(listener);
  };
}
