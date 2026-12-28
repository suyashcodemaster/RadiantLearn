import type { LectureVariant, QualityOption } from '../../../shared/contracts';
import { getDataUsage, saveDataUsage, type DataUsageState } from '../lib/storage';

const MB = 1024 * 1024;
const GB = 1024 * 1024 * 1024;

const QUALITY_ORDER: readonly QualityOption[] = ['audio', '360p', '480p', '720p', '1080p'];

let updateQueue: Promise<unknown> = Promise.resolve();

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 MB';
  }
  if (bytes >= GB) {
    return `${(bytes / GB).toFixed(2)} GB`;
  }
  const megabytes = bytes / MB;
  if (megabytes < 0.1) {
    return '< 0.1 MB';
  }
  return `${megabytes.toFixed(1)} MB`;
}

export function pickDefaultQuality(
  variants: LectureVariant[],
  isCellular: boolean,
): QualityOption | null {
  if (variants.length === 0) {
    return null;
  }

  const target: QualityOption = isCellular ? '480p' : '720p';
  if (variants.some((v) => v.quality === target)) {
    return target;
  }

  const targetIndex = QUALITY_ORDER.indexOf(target);
  let best: QualityOption = variants[0].quality;
  let bestDistance = Number.POSITIVE_INFINITY;
  let bestRank = Number.POSITIVE_INFINITY;

  for (const variant of variants) {
    const rank = QUALITY_ORDER.indexOf(variant.quality);
    if (rank === -1) continue;
    const distance = Math.abs(rank - targetIndex);
    if (distance < bestDistance || (distance === bestDistance && rank < bestRank)) {
      best = variant.quality;
      bestDistance = distance;
      bestRank = rank;
    }
  }

  return best;
}

export function addDataUsage(
  lectureId: string,
  bytes: number,
  isCellular: boolean,
): Promise<DataUsageState> {
  const run = async (): Promise<DataUsageState> => {
    const current = await getDataUsage();
    if (!Number.isFinite(bytes) || bytes <= 0) {
      return current;
    }

    const nextByLecture = {
      ...current.byLectureBytes,
      [lectureId]: (current.byLectureBytes[lectureId] ?? 0) + bytes,
    };

    const nextState: DataUsageState = {
      dateKey: current.dateKey,
      dailyCellularBytes: isCellular ? current.dailyCellularBytes + bytes : current.dailyCellularBytes,
      byLectureBytes: nextByLecture,
    };

    await saveDataUsage(nextState);
    return nextState;
  };

  const queued = updateQueue.catch(() => undefined).then(run);
  updateQueue = queued;
  return queued;
}

export function exceedsDailyBudget(
  sizeBytes: number,
  dailyCapMb: number,
  usedTodayBytes = 0,
): boolean {
  if (!Number.isFinite(dailyCapMb) || dailyCapMb <= 0) {
    return false;
  }
  const safeSize = Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : 0;
  const safeUsed = Number.isFinite(usedTodayBytes) && usedTodayBytes > 0 ? usedTodayBytes : 0;
  return safeUsed + safeSize > dailyCapMb * MB;
}
