import { Directory, Paths } from 'expo-file-system';
import * as ScreenCapture from 'expo-screen-capture';
import { Platform } from 'react-native';

import { CLOCK_SKEW_TOLERANCE_MS, LECTURES_DIR_NAME } from '../config';
import { logDebug } from '../lib/debugLog';
import {
  clearAllLocalData,
  flushStorageWrites,
  getLastVerifiedServerTime,
  getOfflineLease,
  getSettings,
} from '../lib/storage';
import { supabase } from '../lib/supabase';
import { abortAllDownloads } from './downloader';

const PROTECTION_KEY = 'radiantlearn-player';
const SCREENSHOT_BLACKOUT_MS = 4000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

type OfflineAccessResult = {
  allowed: boolean;
  daysLeft: number;
  reason?: 'NO_LEASE' | 'EXPIRED' | 'CLOCK_TAMPERED';
};

async function setProtection(enable: boolean): Promise<void> {
  if (Platform.OS === 'web') return;
  try {
    if (!(await ScreenCapture.isAvailableAsync())) {
      if (enable) logDebug('warn', 'PROTECT', 'ScreenCapture API unavailable');
      return;
    }
    if (enable) {
      await ScreenCapture.preventScreenCaptureAsync(PROTECTION_KEY);
      if (Platform.OS === 'ios') await ScreenCapture.enableAppSwitcherProtectionAsync(1.0);
      logDebug('info', 'PROTECT', 'Screen capture protection enabled');
    } else {
      await ScreenCapture.allowScreenCaptureAsync(PROTECTION_KEY);
      if (Platform.OS === 'ios') await ScreenCapture.disableAppSwitcherProtectionAsync();
      logDebug('info', 'PROTECT', 'Screen capture protection disabled');
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`[protection] Failed to ${enable ? 'enable' : 'disable'} protection:`, error);
    logDebug('warn', 'PROTECT', `${enable ? 'Enable' : 'Disable'} failed: ${msg}`);
  }
}

export const enableScreenProtection = (): Promise<void> => setProtection(true);
export const disableScreenProtection = (): Promise<void> => setProtection(false);

/**
 * Triggers the JS blackout veil + pause on screenshot events.
 * Note: expo-screen-capture SDK 58 handles iOS UIScreen.capturedDidChangeNotification
 * blackout natively inside preventScreenCaptureAsync() (no JS isCaptured getter/event).
 */
export function subscribeScreenCapture(onChange: (captured: boolean) => void): () => void {
  if (Platform.OS === 'web') return () => undefined;

  let clearTimer: ReturnType<typeof setTimeout> | null = null;
  let active = true;
  const stopTimer = () => {
    if (clearTimer !== null) {
      clearTimeout(clearTimer);
      clearTimer = null;
    }
  };

  let sub: ScreenCapture.Subscription | null = null;
  try {
    sub = ScreenCapture.addScreenshotListener(() => {
      if (!active) return;
      stopTimer();
      logDebug('warn', 'PROTECT', 'Screenshot detected — pausing & veiling player');
      onChange(true);
      clearTimer = setTimeout(() => {
        if (active) {
          logDebug('info', 'PROTECT', 'Screenshot blackout cleared');
          onChange(false);
        }
      }, SCREENSHOT_BLACKOUT_MS);
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn('[protection] Failed to subscribe to screenshot events:', error);
    logDebug('warn', 'PROTECT', `Screenshot listener failed: ${msg}`);
  }

  return () => {
    active = false;
    stopTimer();
    sub?.remove();
  };
}

export async function checkOfflineAccess(): Promise<OfflineAccessResult> {
  const [settings, lease, lastVerifiedIso] = await Promise.all([
    getSettings(),
    getOfflineLease(),
    getLastVerifiedServerTime(),
  ]);

  if (settings.demoSubscriptionExpired) {
    logDebug('warn', 'PROTECT', 'Offline check denied: EXPIRED (demo flag)');
    return { allowed: false, daysLeft: 0, reason: 'EXPIRED' };
  }

  const now = Date.now();
  if (lastVerifiedIso) {
    const lastMs = Date.parse(lastVerifiedIso);
    if (Number.isFinite(lastMs) && now < lastMs - CLOCK_SKEW_TOLERANCE_MS) {
      logDebug('error', 'PROTECT', `Clock tamper detected (now=${now}, lastVerified=${lastMs})`);
      return { allowed: false, daysLeft: 0, reason: 'CLOCK_TAMPERED' };
    }
  }

  if (!lease) {
    logDebug('warn', 'PROTECT', 'Offline check denied: NO_LEASE');
    return { allowed: false, daysLeft: 0, reason: 'NO_LEASE' };
  }

  const expiresMs = Date.parse(lease.expiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs <= now) {
    logDebug('warn', 'PROTECT', 'Offline check denied: EXPIRED (lease)');
    return { allowed: false, daysLeft: 0, reason: 'EXPIRED' };
  }

  const daysLeft = Math.max(1, Math.ceil((expiresMs - now) / MS_PER_DAY));
  logDebug('info', 'PROTECT', `Offline check allowed: ${daysLeft}d left`);
  return { allowed: true, daysLeft };
}

export async function secureLogout(): Promise<void> {
  logDebug('info', 'PROTECT', 'secureLogout started');
  const errors: unknown[] = [];
  const runStep = async (label: string, fn: () => Promise<void> | void) => {
    try {
      await fn();
      logDebug('info', 'PROTECT', `secureLogout step ok: ${label}`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`[protection] secureLogout failed (${label}):`, error);
      logDebug('error', 'PROTECT', `secureLogout failed (${label}): ${msg}`);
      errors.push(error);
    }
  };

  await runStep('abortDownloads', () => abortAllDownloads());
  await runStep('flushStorageWrites', () => flushStorageWrites());
  await runStep('deleteLecturesDir', () => {
    const dir = new Directory(Paths.document, LECTURES_DIR_NAME);
    if (dir.exists) dir.delete();
  });
  await runStep('clearLocalData', () => clearAllLocalData());

  try {
    const { error } = await supabase.auth.signOut({ scope: 'local' });
    if (error) {
      console.warn('[protection] Supabase local signOut returned an error:', error);
      logDebug('warn', 'PROTECT', `Local signOut warning: ${error.message}`);
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn('[protection] Failed to sign out locally from Supabase:', error);
    logDebug('warn', 'PROTECT', `Local signOut error: ${msg}`);
  }

  if (errors.length > 0) {
    throw errors[0] instanceof Error
      ? errors[0]
      : new Error('Logout completed with cleanup errors.');
  }
}
