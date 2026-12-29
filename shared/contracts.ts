export type QualityOption = 'audio' | '360p' | '480p' | '720p' | '1080p';

export interface LectureVariant {
  quality: QualityOption;
  r2Key: string;
  sizeBytes: number;
}

export interface Course {
  id: string;
  slug: string;
  title: string;
  description: string;
  instructorName: string;
  thumbnailUrl?: string;
  isPublished: boolean;
}

export interface Lecture {
  id: string;
  title: string;
  description: string;
  durationSeconds: number;
  sortOrder: number;
  variants: LectureVariant[];
  hasCaptions?: boolean; // Optional .srt transcript available in R2
  courseId?: string;
  chapter?: string;
}

export interface BookmarkNote {
  id: string;
  lectureId: string;
  timestampSeconds: number;
  text: string;
  createdAt: string;
}

export interface StudyStreakState {
  currentStreak: number;
  longestStreak: number;
  lastStudyDateKey: string | null;
}

export interface SignUrlRequest {
  lectureId: string;
  quality: QualityOption;
  demoTtlSeconds?: number; // Optional override from Demo Controls (min 15, max 3600)
}

export interface SignUrlResponse {
  url: string;
  expiresAt: string; // ISO timestamp
  sizeBytes: number;
  serverTime: string; // ISO timestamp for clock-tamper detection
  captionsUrl?: string; // Short-lived signed URL to .srt transcript, if available
}

export interface OfflineLease {
  userId: string;
  deviceId: string;
  issuedAt: string;
  expiresAt: string; // Default: issuedAt + 10 days
  signature: string; // HMAC-SHA256
}

export interface RefreshLeaseRequest {
  demoLeaseMinutes?: number; // Optional override from Demo Controls
}

export interface RefreshLeaseResponse {
  lease: OfflineLease;
  serverTime: string;
}

export type DownloadStatus = 'idle' | 'downloading' | 'paused' | 'completed' | 'error';

export interface DownloadRecord {
  lectureId: string;
  quality: QualityOption;
  status: DownloadStatus;
  downloadedBytes: number;
  totalBytes: number;
  localUri: string; // Final path inside FileSystem.documentDirectory
  partUri: string; // Temporary .part path
  captionsLocalUri?: string; // Bundled offline .srt transcript, if available
  errorMessage?: string;
}
