import { createClient } from '@supabase/supabase-js';
import * as SecureStore from 'expo-secure-store';
import { SUPABASE_ANON_KEY, SUPABASE_URL } from '../config';

const SECURE_STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

const AUTH_STORAGE_KEY = 'rl_supabase_auth';
const AUTH_KEYS_MANIFEST = 'rl_auth_storage_keys';
const DEVICE_ID_KEY = 'rl_device_id';
const MAX_CHUNK_UTF8_BYTES = 1800; // Safe margin below SecureStore's 2048-byte entry limit

const trackedAuthKeys = new Set<string>([AUTH_STORAGE_KEY]);
const keyOperationQueues = new Map<string, Promise<unknown>>();

function sanitizeKey(rawKey: string): string {
  return rawKey.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function metaKey(safeKey: string): string {
  return `${safeKey}.__chunks`;
}

function chunkKey(safeKey: string, index: number): string {
  return `${safeKey}.__chunk_${index}`;
}

function utf8ByteLengthOfCodePoint(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

function splitByUtf8Bytes(value: string, maxBytes: number): string[] {
  if (value.length === 0) return [''];
  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;

  for (const ch of value) {
    const codePoint = ch.codePointAt(0) ?? 0;
    const chBytes = utf8ByteLengthOfCodePoint(codePoint);
    if (current.length > 0 && currentBytes + chBytes > maxBytes) {
      chunks.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

function runSerialized<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = keyOperationQueues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  keyOperationQueues.set(key, next);
  return next.finally(() => {
    if (keyOperationQueues.get(key) === next) {
      keyOperationQueues.delete(key);
    }
  });
}

async function readManifest(): Promise<string[]> {
  try {
    const raw = await SecureStore.getItemAsync(AUTH_KEYS_MANIFEST, SECURE_STORE_OPTIONS);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch (err) {
    console.warn('Failed to read auth key manifest from SecureStore:', err);
    return [];
  }
}

async function writeManifest(keys: string[]): Promise<void> {
  if (keys.length === 0) {
    await SecureStore.deleteItemAsync(AUTH_KEYS_MANIFEST, SECURE_STORE_OPTIONS);
    return;
  }
  await SecureStore.setItemAsync(AUTH_KEYS_MANIFEST, JSON.stringify(keys), SECURE_STORE_OPTIONS);
}

async function recordTrackedKey(key: string): Promise<void> {
  trackedAuthKeys.add(key);
  const existing = new Set(await readManifest());
  if (!existing.has(key)) {
    existing.add(key);
    await writeManifest(Array.from(existing));
  }
}

async function forgetTrackedKey(key: string): Promise<void> {
  trackedAuthKeys.delete(key);
  const existing = new Set(await readManifest());
  if (existing.delete(key)) {
    await writeManifest(Array.from(existing));
  }
}

async function readChunkCount(safeKey: string): Promise<number> {
  const rawCount = await SecureStore.getItemAsync(metaKey(safeKey), SECURE_STORE_OPTIONS);
  if (!rawCount) return 0;
  const count = Number.parseInt(rawCount, 10);
  if (!Number.isFinite(count) || count <= 0) return 0;
  return count;
}

const chunkedSecureStoreAdapter = {
  getItem(key: string): Promise<string | null> {
    return runSerialized(key, async () => {
      const safeKey = sanitizeKey(key);
      const count = await readChunkCount(safeKey);
      if (count <= 0) return null;

      const parts: string[] = [];
      for (let i = 0; i < count; i += 1) {
        const part = await SecureStore.getItemAsync(chunkKey(safeKey, i), SECURE_STORE_OPTIONS);
        if (part === null) {
          return null;
        }
        parts.push(part);
      }
      return parts.join('');
    });
  },

  setItem(key: string, value: string): Promise<void> {
    return runSerialized(key, async () => {
      const safeKey = sanitizeKey(key);
      const previousCount = await readChunkCount(safeKey);
      const chunks = splitByUtf8Bytes(value, MAX_CHUNK_UTF8_BYTES);

      // Write new chunks and count before pruning old tail chunks so an interruption never leaves gaps.
      for (let i = 0; i < chunks.length; i += 1) {
        await SecureStore.setItemAsync(chunkKey(safeKey, i), chunks[i], SECURE_STORE_OPTIONS);
      }
      await SecureStore.setItemAsync(metaKey(safeKey), String(chunks.length), SECURE_STORE_OPTIONS);

      for (let i = chunks.length; i < previousCount; i += 1) {
        await SecureStore.deleteItemAsync(chunkKey(safeKey, i), SECURE_STORE_OPTIONS);
      }

      await recordTrackedKey(key);
    });
  },

  removeItem(key: string): Promise<void> {
    return runSerialized(key, async () => {
      const safeKey = sanitizeKey(key);
      const count = await readChunkCount(safeKey);
      for (let i = 0; i < count; i += 1) {
        await SecureStore.deleteItemAsync(chunkKey(safeKey, i), SECURE_STORE_OPTIONS);
      }
      await SecureStore.deleteItemAsync(metaKey(safeKey), SECURE_STORE_OPTIONS);
      await forgetTrackedKey(key);
    });
  },
};

export function generateRandomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
  } else {
    // Fallback for runtimes without WebCrypto (consider adding expo-crypto for hardware CSPRNG).
    let seed = Date.now() ^ Math.floor(Math.random() * 0xffffffff);
    for (let i = 0; i < bytes.length; i += 1) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      bytes[i] = (seed ^ Math.floor(Math.random() * 256)) & 0xff;
    }
  }

  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export async function getOrCreateDeviceId(): Promise<string> {
  const existing = await SecureStore.getItemAsync(DEVICE_ID_KEY, SECURE_STORE_OPTIONS);
  if (existing && existing.trim().length > 0) {
    return existing;
  }

  const raw = generateRandomHex(16);
  const deviceId = `${raw.slice(0, 8)}-${raw.slice(8, 12)}-4${raw.slice(13, 16)}-${raw.slice(16, 20)}-${raw.slice(20, 32)}`;
  await SecureStore.setItemAsync(DEVICE_ID_KEY, deviceId, SECURE_STORE_OPTIONS);
  return deviceId;
}

export async function clearAuthStorage(): Promise<void> {
  const manifestKeys = await readManifest();
  const keysToClear = new Set<string>([AUTH_STORAGE_KEY, ...trackedAuthKeys, ...manifestKeys]);
  let firstError: unknown = null;

  for (const key of keysToClear) {
    try {
      await chunkedSecureStoreAdapter.removeItem(key);
    } catch (err) {
      if (firstError === null) firstError = err;
    }
  }

  try {
    await SecureStore.deleteItemAsync(AUTH_KEYS_MANIFEST, SECURE_STORE_OPTIONS);
  } catch (err) {
    if (firstError === null) firstError = err;
  }

  trackedAuthKeys.clear();
  trackedAuthKeys.add(AUTH_STORAGE_KEY);

  if (firstError !== null) {
    throw firstError;
  }
}

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    storageKey: AUTH_STORAGE_KEY,
    storage: chunkedSecureStoreAdapter,
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false,
  },
});
