import { Directory, Paths } from 'expo-file-system';
import * as ScreenCapture from 'expo-screen-capture';
import { Platform } from 'react-native';

import { CLOCK_SKEW_TOLERANCE_MS, LECTURES_DIR_NAME } from '../config';
import {
  clearAllLocalData,
  getLastVerifiedServerTime,
  getOfflineLease,
  getSettings,
} from '../lib/storage';
import { supabase } from '../lib/supabase';
import { abortAllDownloads } from './downloader';

const PROTECTION_KEY = 'radiantlearn-player';
const SCREENSHOT_BLACKOUT_MS = 4000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type OfflineAccessResult = {
  allowed: boolean;
  daysLeft: number;
  reason?: 'NO_LEASE' | 'EXPIRED' | 'CLOCK_TAMPERED';
};

export async function enableScreenProtection(): Promise<void> {
  if (Platform.OS === 'web') {
    return;
  }

  try {
    const available = await ScreenCapture.isAvailableAsync();
    if (!available) {
      console.warn('[protection] ScreenCapture API is unavailable on this device.');
      return;
    }

    await ScreenCapture.preventScreenCaptureAsync(PROTECTION_KEY);

    if (Platform.OS === 'ios') {
      await ScreenCapture.enableAppSwitcherProtectionAsync(1.0);
    }
  } catch (error) {
    console.warn('[protection] Failed to enable screen protection:', error);
  }
}

export async function disableScreenProtection(): Promise<void> {
  if (Platform.OS === 'web') {
    return;
  }

  try {
    const available = await ScreenCapture.isAvailableAsync();
    if (!available) {
      return;
    }

    await ScreenCapture.allowScreenCaptureAsync(PROTECTION_KEY);

    if (Platform.OS === 'ios') {
      await ScreenCapture.disableAppSwitcherProtectionAsync();
    }
  } catch (error) {
    console.warn('[protection] Failed to disable screen protection:', error);
  }
}

/**
 * Listens for screen capture events to trigger the JS blackout veil and pause.
 * Note: In expo-screen-capture SDK 58, continuous iOS screen recording blackout
 * (UIScreen.capturedDidChangeNotification) is handled natively by
 * preventScreenCaptureAsync(); the JS API only exposes addScreenshotListener.
 */
export function subscribeScreenCapture(onChange: (captured: boolean) => void): () => void {
  if (Platform.OS === 'web') {
    return () => undefined;
  }

  let clearTimer: ReturnType<typeof setTimeout> | null = null;
  let active = true;

  const clearPendingTimer = () => {
    if (clearTimer !== null) {
      clearTimeout(clearTimer);
      clearTimer = null;
    }
  };

  let subscription: ScreenCapture.Subscription | null = null;
  try {
    subscription = ScreenCapture.addScreenshotListener(() => {
      if (!active) {
        return;
      }
      clearPendingTimer();
      onChange(true);
      clearTimer = setTimeout(() => {
        if (active) {
          onChange(false);
        }
      }, SCREENSHOT_BLACKOUT_MS);
    });
  } catch (error) {
    console.warn('[protection] Failed to subscribe to screenshot events:', error);
  }

  return () => {
    active = false;
    clearPendingTimer();
    if (subscription) {
      subscription.remove();
      subscription = null;
    }
  };
}

export async function checkOfflineAccess(): Promise<OfflineAccessResult> {
  const [settings, lease, lastVerifiedIso] = await Promise.all([
    getSettings(),
    getOfflineLease(),
    getLastVerifiedServerTime(),
  ]);

  if (settings.demoSubscriptionExpired) {
    return { allowed: false, daysLeft: 0, reason: 'EXPIRED' };
  }

  const now = Date.now();

  if (lastVerifiedIso) {
    const lastVerifiedMs = Date.parse(lastVerifiedIso);
    if (Number.isFinite(lastVerifiedMs) && now < lastVerifiedMs - CLOCK_SKEW_TOLERANCE_MS) {
      return { allowed: false, daysLeft: 0, reason: 'CLOCK_TAMPERED' };
    }
  }

  if (!lease) {
    return { allowed: false, daysLeft: 0, reason: 'NO_LEASE' };
  }

  const expiresMs = Date.parse(lease.expiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs <= now) {
    return { allowed: false, daysLeft: 0, reason: 'EXPIRED' };
  }

  const daysLeft = Math.max(1, Math.ceil((expiresMs - now) / MS_PER_DAY));
  return { allowed: true, daysLeft };
}

export async function secureLogout(): Promise<void> {
  const errors: unknown[] = [];

  try {
    await abortAllDownloads();
  } catch (error) {
    console.error('[protection] Failed to abort active downloads during logout:', error);
    errors.push(error);
  }

  try {
    const lecturesDir = new Directory(Paths.document, LECTURES_DIR_NAME);
    if (lecturesDir.exists) {
      lecturesDir.delete();
    }
  } catch (error) {
    console.error('[protection] Failed to delete downloaded lectures during logout:', error);
    errors.push(error);
  }

  try {
    await clearAllLocalData();
  } catch (error) {
    console.error('[protection] Failed to clear local storage during logout:', error);
    errors.push(error);
  }

  try {
    const { error } = await supabase.auth.signOut({ scope: 'local' });
    if (error) {
      console.warn('[protection] Supabase local signOut returned an error:', error);
    }
  } catch (error) {
    console.warn('[protection] Failed to sign out locally from Supabase:', error);
  }

  if (errors.length > 0) {
    const first = errors[0];
    throw first instanceof Error
      ? first
      : new Error('Logout completed with cleanup errors.');
  }
}
