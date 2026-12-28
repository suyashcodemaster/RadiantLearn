export type DebugLevel = 'info' | 'warn' | 'error';

export interface DebugEntry {
  id: number;
  ts: string;
  level: DebugLevel;
  tag: string;
  message: string;
}

const MAX_ENTRIES = 120;
const MAX_MSG_LEN = 400;

let nextId = 1;
let entries: DebugEntry[] = [];
const listeners = new Set<(entries: DebugEntry[]) => void>();

function sanitize(raw: string): string {
  const cleaned = raw
    .replace(/(https?:\/\/[^\s"'<>?#]+)\?[^\s"'<>#]*/gi, '$1')
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [redacted]')
    .replace(/sb_secret_[^\s"',;)]+/gi, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[jwt-redacted]');
  return cleaned.length > MAX_MSG_LEN ? `${cleaned.slice(0, MAX_MSG_LEN)}...` : cleaned;
}

function emit(): void {
  const snapshot = entries.slice();
  for (const listener of listeners) {
    listener(snapshot);
  }
}

export function logDebug(level: DebugLevel, tag: string, message: string): void {
  const d = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  const ts = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(
    d.getMilliseconds(),
  ).padStart(3, '0')}`;
  entries.push({ id: nextId++, ts, level, tag, message: sanitize(message) });
  if (entries.length > MAX_ENTRIES) {
    entries = entries.slice(entries.length - MAX_ENTRIES);
  }
  emit();
}

export function getDebugLogs(): DebugEntry[] {
  return entries.slice();
}

export function clearDebugLogs(): void {
  entries = [];
  emit();
}

export function subscribeDebugLogs(listener: (entries: DebugEntry[]) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function formatDebugLogs(list: DebugEntry[] = entries): string {
  if (list.length === 0) return '(no debug logs)';
  return list.map((e) => `[${e.ts}] [${e.level.toUpperCase()}] [${e.tag}] ${e.message}`).join('\n');
}
