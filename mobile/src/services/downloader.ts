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

const ALLOWED_TRANSITIONS: Readonly<Record<DownloadStatus, ReadonlySet<DownloadStatus>>> = {
  idle: new Set<DownloadStatus>(['idle', 'downloading', 'paused', 'completed', 'error']),
  downloading: new Set<DownloadStatus>(['downloading', 'paused', 'completed', 'error']),
  paused: new Set<DownloadStatus>(['paused', 'downloading', 'completed', 'error']),
  completed: new Set<DownloadStatus>(['completed', 'downloading', 'error']),
  error: new Set<DownloadStatus>(['error', 'downloading', 'paused']),
};

type AbortReason = 'pause' | 'abort' | 'wifi_drop' | null;
type QueueItem = { lecture: Lecture; quality: QualityOption };
type Waiter = { resolve: () => void; reject: (error: unknown) => void };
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
const autoPausedByWifi = new Map<string, QueueItem>();
const downloadQueue: QueueItem[] = [];
const queuedIds = new Set<string>();
const waiters = new Map<string, Waiter[]>();

let recordsCache: Record<string, DownloadRecord> = {};
let hydrated = false;
let hydratePromise: Promise<void> | null = null;
let netInfoUnsub: (() => void) | null = null;
let draining = false;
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

function ensureDir(): Directory {
  const dir = lecturesDir();
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  return dir;
}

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
  captionsLocalUri?: string,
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
    ...(captionsLocalUri ? { captionsLocalUri } : {}),
    ...(errorMessage ? { errorMessage } : {}),
  };
}

function safeSize(uri?: string): number {
  if (!uri) return 0;
  try {
    const file = new File(uri);
    return file.exists ? file.size : 0;
  } catch (error) {
    console.warn('[downloader] Failed to inspect file size:', uri, error);
    return 0;
  }
}

function safeDelete(uri?: string): void {
  if (!uri) return;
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

function settleWaiters(lectureId: string, error?: unknown): void {
  const list = waiters.get(lectureId);
  if (!list) return;
  waiters.delete(lectureId);
  for (const w of list) error !== undefined ? w.reject(error) : w.resolve();
}

function removeFromQueue(lectureId: string): void {
  if (!queuedIds.delete(lectureId)) return;
  const idx = downloadQueue.findIndex((item) => item.lecture.id === lectureId);
  if (idx >= 0) downloadQueue.splice(idx, 1);
  settleWaiters(lectureId);
  emit();
}

async function setRecord(record: DownloadRecord): Promise<void> {
  const prevStatus: DownloadStatus = recordsCache[record.lectureId]?.status ?? 'idle';
  if (!ALLOWED_TRANSITIONS[prevStatus].has(record.status)) {
    logDebug('warn', 'DOWNLOAD', `Rejected transition ${record.lectureId}: ${prevStatus} -> ${record.status}`);
    return;
  }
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

async function bundleCaptions(lectureId: string, captionsUrl: string): Promise<string | undefined> {
  try {
    const res = await fetch(captionsUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const srt = await res.text();
    if (!srt.trim()) throw new Error('Empty transcript');
    const file = new File(ensureDir(), `${sanitize(lectureId)}_captions.srt`);
    file.create({ intermediates: true, overwrite: true });
    await file.write(srt);
    logDebug('info', 'DOWNLOAD', `Bundled captions ${lectureId} (${srt.length} chars)`);
    return file.uri;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn('[downloader] Non-fatal caption bundle error:', lectureId, error);
    logDebug('warn', 'DOWNLOAD', `Caption bundle skipped ${lectureId}: ${msg}`);
    return undefined;
  }
}

function isCompletedOnDisk(lecture: Lecture, quality: QualityOption): boolean {
  const variant = lecture.variants.find((v) => v.quality === quality);
  const rec = recordsCache[lecture.id];
  if (!variant || variant.sizeBytes <= 0 || rec?.status !== 'completed' || rec.quality !== quality) return false;
  return safeSize(rec.localUri) === variant.sizeBytes;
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

  if (wifiOnly && !onWifi && (activeTasks.size > 0 || downloadQueue.length > 0)) {
    while (downloadQueue.length > 0) {
      const queued = downloadQueue.shift()!;
      queuedIds.delete(queued.lecture.id);
      autoPausedByWifi.set(queued.lecture.id, queued);
      const { finalFile, partFile } = lectureFiles(queued.lecture.id, queued.quality);
      const size = queued.lecture.variants.find((v) => v.quality === queued.quality)?.sizeBytes ?? 0;
      await setRecord(
        makeRecord(queued.lecture.id, queued.quality, 'paused', safeSize(partFile.uri), size, finalFile.uri, partFile.uri, recordsCache[queued.lecture.id]?.captionsLocalUri, 'Waiting for Wi-Fi to download')
      );
      settleWaiters(queued.lecture.id);
    }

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
    emit();
    return;
  }

  if (onWifi && autoPausedByWifi.size > 0) {
    const queued = Array.from(autoPausedByWifi.values());
    autoPausedByWifi.clear();
    logDebug('info', 'DOWNLOAD', `Wi-Fi restored — re-queueing ${queued.length} download(s)`);
    enqueueDownloads(queued).catch((error) => {
      console.warn('[downloader] Auto-resume on Wi-Fi failed:', error);
      logDebug('error', 'DOWNLOAD', `Auto-resume failed: ${formatError(error)}`);
    });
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
  const counted = new Set<string>();
  for (const r of Object.values(recordsCache)) {
    if (r.lectureId !== excludeId && (r.status === 'downloading' || r.status === 'paused')) {
      sum += Math.max(0, r.totalBytes - r.downloadedBytes);
      counted.add(r.lectureId);
    }
  }
  for (const item of downloadQueue) {
    if (item.lecture.id === excludeId || counted.has(item.lecture.id)) continue;
    const size = item.lecture.variants.find((v) => v.quality === item.quality)?.sizeBytes ?? 0;
    sum += size;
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
  let captionsLocalUri =
    recordsCache[lecture.id]?.captionsLocalUri && safeSize(recordsCache[lecture.id]?.captionsLocalUri) > 0
      ? recordsCache[lecture.id]?.captionsLocalUri
      : undefined;
  let authRefreshes = 0;
  let stalls = 0;
  let resetForRange = false;

  const save = (status: DownloadStatus, bytes = downloaded, msg?: string) =>
    setRecord(makeRecord(lecture.id, quality, status, bytes, total, finalUri, partUri, captionsLocalUri, msg));

  if (getAbortReason(task) === 'abort') return;
  await save('downloading');
  logDebug('info', 'DOWNLOAD', `${initialBytes > 0 ? 'Resume' : 'Start'} ${lecture.id} ${quality} offset=${initialBytes} total=${variantSize}`);

  let signed = await signUrl(lecture.id, quality);
  if (signed.sizeBytes > 0) total = signed.sizeBytes;
  if (lecture.hasCaptions && signed.captionsUrl && !captionsLocalUri) {
    captionsLocalUri = await bundleCaptions(lecture.id, signed.captionsUrl);
  }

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

async function startImmediateDownload(lecture: Lecture, quality: QualityOption): Promise<void> {
  const variant = lecture.variants.find((item) => item.quality === quality);
  if (!variant) throw new Error(`Quality "${quality}" is not available for this lecture.`);

  ensureDir();
  const { finalFile, partFile } = lectureFiles(lecture.id, quality);
  const finalUri = finalFile.uri;
  const partUri = partFile.uri;

  const previous = recordsCache[lecture.id];
  if (previous && previous.quality !== quality) {
    safeDelete(previous.localUri);
    safeDelete(previous.partUri);
  }
  const existingCaptions = previous?.captionsLocalUri;

  let partBytes = safeSize(partUri);
  if (partBytes > variant.sizeBytes) {
    safeDelete(partUri);
    partBytes = 0;
  }

  if (isCompletedOnDisk(lecture, quality)) return;

  const needed = previous?.quality === quality && partBytes > 0 ? Math.max(0, variant.sizeBytes - partBytes) : variant.sizeBytes;
  const required = needed + FREE_DISK_BUFFER_BYTES + queuedRemaining(lecture.id);
  const free = Paths.availableDiskSpace;
  if (Number.isFinite(free) && free < required) {
    const msg = `Not enough storage space. Need ${formatMb(required)} free (includes 150 MB buffer), but only ${formatMb(free)} is available.`;
    logDebug('error', 'DOWNLOAD', `Disk check failed ${lecture.id}: need=${required} free=${free}`);
    await setRecord(makeRecord(lecture.id, quality, 'error', partBytes, variant.sizeBytes, finalUri, partUri, existingCaptions, msg));
    throw new Error(msg);
  }

  const [settings, netState] = await Promise.all([getSettings(), NetInfo.fetch()]);
  isCellular = isCell(netState);
  if (settings.wifiOnlyDownloads && !isWifi(netState)) {
    autoPausedByWifi.set(lecture.id, { lecture, quality });
    logDebug('warn', 'DOWNLOAD', `Waiting for Wi-Fi: ${lecture.id} ${quality}`);
    await setRecord(makeRecord(lecture.id, quality, 'paused', partBytes, variant.sizeBytes, finalUri, partUri, existingCaptions, 'Waiting for Wi-Fi to download'));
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
          makeRecord(lecture.id, quality, 'paused', safeSize(partUri), variant.sizeBytes, finalUri, partUri, recordsCache[lecture.id]?.captionsLocalUri, reason === 'wifi_drop' ? 'Paused — waiting for Wi-Fi' : undefined)
        );
        return;
      }
      const msg = formatError(error);
      logDebug('error', 'DOWNLOAD', `Failed ${lecture.id}: ${msg}`);
      await setRecord(makeRecord(lecture.id, quality, 'error', safeSize(partUri), variant.sizeBytes, finalUri, partUri, recordsCache[lecture.id]?.captionsLocalUri, msg));
      throw error instanceof Error ? error : new Error(msg);
    })
    .finally(() => {
      if (activeTasks.get(lecture.id) === task) activeTasks.delete(lecture.id);
    });

  activeTasks.set(lecture.id, task);
  return task.promise;
}

async function drainQueue(): Promise<void> {
  if (draining || activeTasks.size > 0) return;
  draining = true;
  try {
    while (downloadQueue.length > 0 && activeTasks.size === 0) {
      const [settings, netState] = await Promise.all([getSettings(), NetInfo.fetch()]);
      isCellular = isCell(netState);
      if (settings.wifiOnlyDownloads && !isWifi(netState)) {
        while (downloadQueue.length > 0) {
          const item = downloadQueue.shift()!;
          queuedIds.delete(item.lecture.id);
          autoPausedByWifi.set(item.lecture.id, item);
          const { finalFile, partFile } = lectureFiles(item.lecture.id, item.quality);
          const size = item.lecture.variants.find((v) => v.quality === item.quality)?.sizeBytes ?? 0;
          await setRecord(
            makeRecord(item.lecture.id, item.quality, 'paused', safeSize(partFile.uri), size, finalFile.uri, partFile.uri, recordsCache[item.lecture.id]?.captionsLocalUri, 'Waiting for Wi-Fi to download')
          );
          settleWaiters(item.lecture.id);
        }
        break;
      }

      const next = downloadQueue.shift()!;
      queuedIds.delete(next.lecture.id);
      emit();
      try {
        await startImmediateDownload(next.lecture, next.quality);
        settleWaiters(next.lecture.id);
      } catch (error) {
        settleWaiters(next.lecture.id, error);
      }
    }
  } finally {
    draining = false;
  }
}

export function getQueuedLectureIds(): string[] {
  return Array.from(queuedIds);
}

export async function enqueueDownloads(items: QueueItem[]): Promise<{ queued: number; skipped: number }> {
  await ensureHydrated();
  let queued = 0;
  let skipped = 0;

  const [settings, netState] = await Promise.all([getSettings(), NetInfo.fetch()]);
  isCellular = isCell(netState);
  const waitWifi = settings.wifiOnlyDownloads && !isWifi(netState);

  for (const item of items) {
    const variant = item.lecture.variants.find((v) => v.quality === item.quality);
    if (!variant || isCompletedOnDisk(item.lecture, item.quality) || activeTasks.has(item.lecture.id) || queuedIds.has(item.lecture.id)) {
      skipped += 1;
      continue;
    }

    if (waitWifi) {
      autoPausedByWifi.set(item.lecture.id, item);
      const { finalFile, partFile } = lectureFiles(item.lecture.id, item.quality);
      await setRecord(
        makeRecord(item.lecture.id, item.quality, 'paused', safeSize(partFile.uri), variant.sizeBytes, finalFile.uri, partFile.uri, recordsCache[item.lecture.id]?.captionsLocalUri, 'Waiting for Wi-Fi to download')
      );
      queued += 1;
      continue;
    }

    downloadQueue.push(item);
    queuedIds.add(item.lecture.id);
    queued += 1;
  }

  if (queued > 0) {
    logDebug('info', 'DOWNLOAD', `Enqueued ${queued} lecture(s), skipped ${skipped}${waitWifi ? ' (waiting for Wi-Fi)' : ''}`);
    emit();
    if (!waitWifi) void drainQueue();
  }
  return { queued, skipped };
}

export async function downloadLecture(lecture: Lecture, quality: QualityOption): Promise<void> {
  await ensureHydrated();

  const existingTask = activeTasks.get(lecture.id);
  if (existingTask) {
    if (existingTask.quality === quality) return existingTask.promise;
    await pauseDownload(lecture.id);
  }

  if (activeTasks.size > 0) {
    if (!queuedIds.has(lecture.id)) {
      downloadQueue.push({ lecture, quality });
      queuedIds.add(lecture.id);
      logDebug('info', 'DOWNLOAD', `Queued ${lecture.id} ${quality} behind active download`);
      emit();
    }
    return new Promise<void>((resolve, reject) => {
      const list = waiters.get(lecture.id) ?? [];
      list.push({ resolve, reject });
      waiters.set(lecture.id, list);
      void drainQueue();
    });
  }

  try {
    await startImmediateDownload(lecture, quality);
  } finally {
    void drainQueue();
  }
}

export async function pauseDownload(lectureId: string): Promise<void> {
  await ensureHydrated();
  autoPausedByWifi.delete(lectureId);
  removeFromQueue(lectureId);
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
  removeFromQueue(lectureId);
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
    safeDelete(existing.captionsLocalUri);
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
  downloadQueue.length = 0;
  const pendingIds = Array.from(queuedIds);
  queuedIds.clear();
  for (const id of pendingIds) settleWaiters(id);
  for (const id of Array.from(waiters.keys())) settleWaiters(id);

  const tasks = Array.from(activeTasks.values());
  for (const task of tasks) {
    task.reason = 'abort';
    task.controller.abort();
  }
  await Promise.allSettled(tasks.map((task) => task.promise));
  activeTasks.clear();
  recordsCache = {};
  emit();
  if (tasks.length > 0 || pendingIds.length > 0) {
    logDebug('info', 'DOWNLOAD', `Aborted ${tasks.length} active, cleared ${pendingIds.length} queued`);
  }
}

export function subscribeDownloads(listener: DownloadListener): () => void {
  listeners.add(listener);
  listener({ ...recordsCache });
  ensureHydrated().catch((error) => console.warn('[downloader] Failed to hydrate downloads:', error));
  return () => {
    listeners.delete(listener);
  };
}
