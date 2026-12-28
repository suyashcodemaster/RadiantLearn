export const API_BASE_URL = (process.env.EXPO_PUBLIC_API_BASE_URL ?? '').replace(/\/+$/, '');
export const SUPABASE_URL = process.env.EXPO_PUBLIC_SUPABASE_URL ?? '';
export const SUPABASE_ANON_KEY = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ?? '';

export const DEFAULT_DAILY_CAP_MB = 1500;
export const FREE_DISK_BUFFER_BYTES = 150 * 1024 * 1024;
export const STORAGE_SAVER_THRESHOLD = 0.95;
export const REWIND_AWAY_MS = 5 * 60 * 1000;
export const REWIND_SECONDS = 5;
export const CLOCK_SKEW_TOLERANCE_MS = 60_000;
export const LECTURES_DIR_NAME = 'lectures';
