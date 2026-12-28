import { createClient } from '@supabase/supabase-js';
import * as SecureStore from 'expo-secure-store';
import { SUPABASE_ANON_KEY, SUPABASE_URL } from '../config';

const STORE_OPTS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};
const AUTH_STORAGE_KEY = 'rl_supabase_auth';
const AUTH_KEYS_MANIFEST = 'rl_auth_storage_keys';
const DEVICE_ID_KEY = 'rl_device_id';
const MAX_CHUNK_BYTES = 1800; // Margin under SecureStore's 2048-byte limit

const trackedKeys = new Set<string>([AUTH_STORAGE_KEY]);
const keyQueues = new Map<string, Promise<unknown>>();

const sanitizeKey = (k: string): string => k.replace(/[^a-zA-Z0-9._-]/g, '_');
const metaKey = (k: string): string => `${k}.__chunks`;
const chunkKey = (k: string, i: number): string => `${k}.__chunk_${i}`;

function splitByUtf8Bytes(value: string): string[] {
  if (!value) return [''];
  const chunks: string[] = [];
  let buf = '';
  let size = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    const b = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (buf && size + b > MAX_CHUNK_BYTES) {
      chunks.push(buf);
      buf = ch;
      size = b;
    } else {
      buf += ch;
      size += b;
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

function runSerialized<T>(key: string, task: () => Promise<T>): Promise<T> {
  const next = (keyQueues.get(key) ?? Promise.resolve()).catch(() => undefined).then(task);
  keyQueues.set(key, next);
  return next.finally(() => {
    if (keyQueues.get(key) === next) keyQueues.delete(key);
  });
}

async function readManifest(): Promise<string[]> {
  try {
    const raw = await SecureStore.getItemAsync(AUTH_KEYS_MANIFEST, STORE_OPTS);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch (err) {
    console.warn('Failed to read auth key manifest:', err);
    return [];
  }
}

async function updateManifest(key: string, add: boolean): Promise<void> {
  if (add) trackedKeys.add(key);
  else trackedKeys.delete(key);
  const set = new Set(await readManifest());
  const changed = add ? !set.has(key) && (set.add(key), true) : set.delete(key);
  if (!changed) return;
  if (set.size === 0) await SecureStore.deleteItemAsync(AUTH_KEYS_MANIFEST, STORE_OPTS);
  else await SecureStore.setItemAsync(AUTH_KEYS_MANIFEST, JSON.stringify([...set]), STORE_OPTS);
}

async function readChunkCount(safeKey: string): Promise<number> {
  const raw = await SecureStore.getItemAsync(metaKey(safeKey), STORE_OPTS);
  const n = raw ? Number.parseInt(raw, 10) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

const chunkedSecureStoreAdapter = {
  getItem: (key: string): Promise<string | null> =>
    runSerialized(key, async () => {
      const safe = sanitizeKey(key);
      const count = await readChunkCount(safe);
      if (count <= 0) return null;
      const parts: string[] = [];
      for (let i = 0; i < count; i += 1) {
        const part = await SecureStore.getItemAsync(chunkKey(safe, i), STORE_OPTS);
        if (part === null) return null;
        parts.push(part);
      }
      return parts.join('');
    }),

  setItem: (key: string, value: string): Promise<void> =>
    runSerialized(key, async () => {
      const safe = sanitizeKey(key);
      const prevCount = await readChunkCount(safe);
      const chunks = splitByUtf8Bytes(value);
      // Write new chunks & count before deleting stale tail chunks.
      for (let i = 0; i < chunks.length; i += 1) {
        await SecureStore.setItemAsync(chunkKey(safe, i), chunks[i], STORE_OPTS);
      }
      await SecureStore.setItemAsync(metaKey(safe), String(chunks.length), STORE_OPTS);
      for (let i = chunks.length; i < prevCount; i += 1) {
        await SecureStore.deleteItemAsync(chunkKey(safe, i), STORE_OPTS);
      }
      await updateManifest(key, true);
    }),

  removeItem: (key: string): Promise<void> =>
    runSerialized(key, async () => {
      const safe = sanitizeKey(key);
      const count = await readChunkCount(safe);
      for (let i = 0; i < count; i += 1) {
        await SecureStore.deleteItemAsync(chunkKey(safe, i), STORE_OPTS);
      }
      await SecureStore.deleteItemAsync(metaKey(safe), STORE_OPTS);
      await updateManifest(key, false);
    }),
};

export function generateRandomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    let seed = Date.now() ^ Math.floor(Math.random() * 0xffffffff);
    for (let i = 0; i < bytes.length; i += 1) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      bytes[i] = (seed ^ Math.floor(Math.random() * 256)) & 0xff;
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function getOrCreateDeviceId(): Promise<string> {
  const existing = await SecureStore.getItemAsync(DEVICE_ID_KEY, STORE_OPTS);
  if (existing?.trim()) return existing;
  const r = generateRandomHex(16);
  const id = `${r.slice(0, 8)}-${r.slice(8, 12)}-4${r.slice(13, 16)}-${r.slice(16, 20)}-${r.slice(20, 32)}`;
  await SecureStore.setItemAsync(DEVICE_ID_KEY, id, STORE_OPTS);
  return id;
}

export async function clearAuthStorage(): Promise<void> {
  const all = new Set<string>([AUTH_STORAGE_KEY, ...trackedKeys, ...(await readManifest())]);
  let firstError: unknown = null;
  for (const key of all) {
    try {
      await chunkedSecureStoreAdapter.removeItem(key);
    } catch (err) {
      firstError ??= err;
    }
  }
  try {
    await SecureStore.deleteItemAsync(AUTH_KEYS_MANIFEST, STORE_OPTS);
  } catch (err) {
    firstError ??= err;
  }
  trackedKeys.clear();
  trackedKeys.add(AUTH_STORAGE_KEY);
  if (firstError !== null) throw firstError;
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
