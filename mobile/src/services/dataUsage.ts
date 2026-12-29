import type { LectureVariant, QualityOption } from '../../../shared/contracts';
import { getDataUsage, saveDataUsage, type DataUsageState } from '../lib/storage';

const MB = 1024 * 1024;
const GB = 1024 * 1024 * 1024;
const QUALITY_RANK = new Map<QualityOption, number>([
  ['audio', 0],
  ['360p', 1],
  ['480p', 2],
  ['720p', 3],
  ['1080p', 4],
]);

let updateQueue: Promise<unknown> = Promise.resolve();
const dataUsageListeners = new Set<(state: DataUsageState) => void>();

export function subscribeDataUsage(listener: (state: DataUsageState) => void): () => void {
  dataUsageListeners.add(listener);
  return () => {
    dataUsageListeners.delete(listener);
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  if (bytes >= GB) return `${(bytes / GB).toFixed(2)} GB`;
  const mb = bytes / MB;
  return mb < 0.1 ? '< 0.1 MB' : `${mb.toFixed(1)} MB`;
}

export function pickDefaultQuality(
  variants: LectureVariant[],
  isCellular: boolean,
  preferred?: QualityOption,
): QualityOption | null {
  if (variants.length === 0) return null;
  const available = new Set(variants.map((v) => v.quality));
  if (preferred && available.has(preferred)) return preferred;

  const targetRank = QUALITY_RANK.get(isCellular ? '480p' : '720p') ?? 2;
  const ranked = variants
    .map((v) => ({ quality: v.quality, rank: QUALITY_RANK.get(v.quality) ?? Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => Math.abs(a.rank - targetRank) - Math.abs(b.rank - targetRank) || a.rank - b.rank);
  return ranked[0]?.quality ?? variants[0].quality;
}

export function addDataUsage(lectureId: string, bytes: number, isCellular: boolean): Promise<DataUsageState> {
  const next = updateQueue
    .catch(() => undefined)
    .then(async (): Promise<DataUsageState> => {
      const current = await getDataUsage();
      if (!Number.isFinite(bytes) || bytes <= 0) return current;
      const updated: DataUsageState = {
        dateKey: current.dateKey,
        dailyCellularBytes: isCellular ? current.dailyCellularBytes + bytes : current.dailyCellularBytes,
        byLectureBytes: { ...current.byLectureBytes, [lectureId]: (current.byLectureBytes[lectureId] ?? 0) + bytes },
      };
      await saveDataUsage(updated);
      for (const listener of dataUsageListeners) listener(updated);
      return updated;
    });
  updateQueue = next;
  return next;
}

export function exceedsDailyBudget(sizeBytes: number, dailyCapMb: number, usedTodayBytes = 0): boolean {
  if (!Number.isFinite(dailyCapMb) || dailyCapMb <= 0) return false;
  const safeSize = Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : 0;
  const safeUsed = Number.isFinite(usedTodayBytes) && usedTodayBytes > 0 ? usedTodayBytes : 0;
  return safeUsed + safeSize > dailyCapMb * MB;
}
