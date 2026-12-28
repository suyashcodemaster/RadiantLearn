import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import type { Session } from '@supabase/supabase-js';
import type { Lecture, QualityOption } from '../../shared/contracts';
import { VideoStage } from './VideoStage';
import {
  ApiError,
  clearUserWebData,
  fetchLectures,
  findActiveCueIndex,
  formatDuration,
  getActiveLectureId,
  getAllLectureProgress,
  getWebSettings,
  isSupabaseConfigured,
  parseSrt,
  pickDefaultQuality,
  saveActiveLectureId,
  saveLectureProgress,
  saveWebSettings,
  signLectureUrl,
  supabase,
  supabaseConfigError,
  type LectureProgress,
  type TranscriptCue,
  type WebSettings,
} from './lib';

type AuthErrorCode = 'SUBSCRIPTION_EXPIRED' | 'SESSION_ACTIVE_ELSEWHERE' | null;
type SidebarTab = 'lectures' | 'transcript';

function BrandMark() {
  return (
    <span className="brand-mark" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
        <path d="M8 5.5v13l10-6.5L8 5.5z" />
      </svg>
    </span>
  );
}

export function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [authReady, setAuthReady] = useState<boolean>(!isSupabaseConfigured);
  const [emailInput, setEmailInput] = useState<string>('');
  const [passwordInput, setPasswordInput] = useState<string>('');
  const [loginBusy, setLoginBusy] = useState<boolean>(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  const [lectures, setLectures] = useState<Lecture[]>([]);
  const [lecturesLoading, setLecturesLoading] = useState<boolean>(false);
  const [lecturesError, setLecturesError] = useState<string | null>(null);
  const [authGateCode, setAuthGateCode] = useState<AuthErrorCode>(null);
  const [authGateMessage, setAuthGateMessage] = useState<string | null>(null);

  const [activeLectureId, setActiveLectureId] = useState<string | null>(() =>
    getActiveLectureId()
  );
  const [selectedQualityState, setSelectedQualityState] = useState<{
    lectureId: string;
    quality: QualityOption;
  } | null>(null);
  const [lastVideoQuality, setLastVideoQuality] = useState<QualityOption | null>(null);

  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [mediaExpiresAt, setMediaExpiresAt] = useState<string | null>(null);
  const [captionsUrl, setCaptionsUrl] = useState<string | null>(null);
  const [urlLoading, setUrlLoading] = useState<boolean>(false);
  const [urlError, setUrlError] = useState<string | null>(null);

  const [captionsEnabled, setCaptionsEnabled] = useState<boolean>(false);
  const [cues, setCues] = useState<TranscriptCue[]>([]);
  const [transcriptLoading, setTranscriptLoading] = useState<boolean>(false);
  const [transcriptError, setTranscriptError] = useState<string | null>(null);
  const [transcriptQuery, setTranscriptQuery] = useState<string>('');

  const [currentTime, setCurrentTime] = useState<number>(0);
  const [progressMap, setProgressMap] = useState<Record<string, LectureProgress>>(
    () => getAllLectureProgress()
  );
  const [settings, setSettings] = useState<WebSettings>(() => getWebSettings());

  const [sidebarOpen, setSidebarOpen] = useState<boolean>(true);
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('lectures');
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [budgetDraft, setBudgetDraft] = useState<string>(() =>
    String(getWebSettings().dailyBudgetMb)
  );

  const skipNextSignedInRef = useRef<boolean>(false);
  const loginSubmittingRef = useRef<boolean>(false);
  const seekFnRef = useRef<((seconds: number) => void) | null>(null);
  const lastSavedAtRef = useRef<number>(0);
  const latestProgressRef = useRef<{
    lectureId: string;
    progress: LectureProgress;
  } | null>(null);
  const settingsPanelRef = useRef<HTMLDivElement | null>(null);
  const captionsRetriedForUrlRef = useRef<string | null>(null);
  const activeCueElRef = useRef<HTMLButtonElement | null>(null);
  const transcriptListRef = useRef<HTMLDivElement | null>(null);
  const signUrlAbortRef = useRef<AbortController | null>(null);
  const signUrlReqIdRef = useRef<number>(0);

  const userEmail = session?.user?.email ?? 'student';
  const accessToken = session?.access_token ?? null;

  const playableLectures = useMemo(
    () => lectures.filter((l) => l.variants.length > 0),
    [lectures]
  );

  const activeLecture = useMemo(() => {
    if (!lectures.length) {
      return null;
    }
    const found = lectures.find(
      (l) => l.id === activeLectureId && l.variants.length > 0
    );
    return found ?? playableLectures[0] ?? null;
  }, [activeLectureId, lectures, playableLectures]);

  const activeVariant = useMemo(() => {
    if (!activeLecture) {
      return null;
    }
    const explicitQuality =
      selectedQualityState?.lectureId === activeLecture.id
        ? selectedQualityState.quality
        : undefined;
    if (explicitQuality) {
      const match = activeLecture.variants.find((v) => v.quality === explicitQuality);
      if (match) {
        return match;
      }
    }
    const saved = progressMap[activeLecture.id];
    if (saved) {
      const savedMatch = activeLecture.variants.find(
        (v) => v.quality === saved.lastQuality
      );
      if (savedMatch) {
        return savedMatch;
      }
    }
    const fallback = pickDefaultQuality(activeLecture.variants);
    return (
      activeLecture.variants.find((v) => v.quality === fallback) ??
      activeLecture.variants[0] ??
      null
    );
  }, [activeLecture, progressMap, selectedQualityState]);

  const activeLectureIndex = useMemo(() => {
    if (!activeLecture) {
      return -1;
    }
    return playableLectures.findIndex((l) => l.id === activeLecture.id);
  }, [activeLecture, playableLectures]);

  const prevLecture =
    activeLectureIndex > 0 ? playableLectures[activeLectureIndex - 1] : null;
  const nextLecture =
    activeLectureIndex >= 0 && activeLectureIndex < playableLectures.length - 1
      ? playableLectures[activeLectureIndex + 1]
      : null;

  const activeCueIndex = useMemo(
    () => findActiveCueIndex(cues, currentTime),
    [cues, currentTime]
  );
  const activeCue = activeCueIndex >= 0 ? cues[activeCueIndex] : null;

  const filteredCues = useMemo(() => {
    const trimmed = transcriptQuery.trim().toLowerCase();
    if (!trimmed) {
      return cues;
    }
    return cues.filter((cue) => cue.text.toLowerCase().includes(trimmed));
  }, [cues, transcriptQuery]);

  const isDemoExpired = settings.demoSubscriptionExpired;
  const isSubscriptionBlocked =
    authGateCode === 'SUBSCRIPTION_EXPIRED' || isDemoExpired;
  const isSessionConflict = authGateCode === 'SESSION_ACTIVE_ELSEWHERE';

  const blockedMessage = isSubscriptionBlocked
    ? isDemoExpired
      ? 'Subscription Expired (simulated). Turn off the demo toggle in Settings to resume playback.'
      : 'Your subscription has expired. Renew your plan or sign out to switch accounts.'
    : isSessionConflict
      ? 'This account is active in another browser or device. Choose "Use this browser instead" to resume here.'
      : null;

  const persistProgressNow = useCallback((lectureId: string, progress: LectureProgress) => {
    saveLectureProgress(lectureId, progress);
    setProgressMap((prev) => ({
      ...prev,
      [lectureId]: progress,
    }));
  }, []);

  const flushLatestProgress = useCallback(() => {
    const pending = latestProgressRef.current;
    if (!pending) {
      return;
    }
    persistProgressNow(pending.lectureId, pending.progress);
    lastSavedAtRef.current = Date.now();
  }, [persistProgressNow]);

  const cancelPendingSignUrl = useCallback(() => {
    signUrlReqIdRef.current += 1;
    if (signUrlAbortRef.current) {
      signUrlAbortRef.current.abort();
      signUrlAbortRef.current = null;
    }
    setUrlLoading(false);
  }, []);

  const applyApiGateError = useCallback((err: unknown): boolean => {
    if (!(err instanceof ApiError)) {
      return false;
    }
    if (err.code === 'SUBSCRIPTION_EXPIRED') {
      cancelPendingSignUrl();
      setAuthGateCode('SUBSCRIPTION_EXPIRED');
      setAuthGateMessage(err.message);
      setMediaUrl(null);
      return true;
    }
    if (err.code === 'SESSION_ACTIVE_ELSEWHERE') {
      cancelPendingSignUrl();
      setAuthGateCode('SESSION_ACTIVE_ELSEWHERE');
      setAuthGateMessage(err.message);
      setMediaUrl(null);
      return true;
    }
    return false;
  }, [cancelPendingSignUrl]);

  const loadCourseCatalog = useCallback(
    async (token: string, claimSession = false): Promise<boolean> => {
      setLecturesLoading(true);
      setLecturesError(null);
      try {
        const res = await fetchLectures(token, claimSession);
        setAuthGateCode(null);
        setAuthGateMessage(null);
        setLectures(res.lectures);
        return true;
      } catch (err) {
        if (applyApiGateError(err)) {
          return false;
        }
        const msg =
          err instanceof Error ? err.message : 'Failed to load lectures.';
        setLecturesError(msg);
        return false;
      } finally {
        setLecturesLoading(false);
      }
    },
    [applyApiGateError]
  );

  // Hydrate Supabase session & subscribe to auth state updates
  useEffect(() => {
    if (!supabase) {
      setAuthReady(true);
      return;
    }

    let mounted = true;
    supabase.auth
      .getSession()
      .then(({ data }) => {
        if (!mounted) {
          return;
        }
        setSession(data.session);
        setAuthReady(true);
        if (data.session) {
          void loadCourseCatalog(data.session.access_token, false);
        }
      })
      .catch(() => {
        if (mounted) {
          setAuthReady(true);
        }
      });

    const { data: subscriptionData } = supabase.auth.onAuthStateChange(
      (event, nextSession) => {
        if (!mounted) {
          return;
        }
        setSession(nextSession);
        if (event === 'SIGNED_OUT') {
          cancelPendingSignUrl();
          setLectures([]);
          setMediaUrl(null);
          setMediaExpiresAt(null);
          setCaptionsUrl(null);
          setUrlError(null);
          setCues([]);
          setAuthGateCode(null);
          setAuthGateMessage(null);
          return;
        }
        if (event === 'SIGNED_IN' && nextSession) {
          if (skipNextSignedInRef.current) {
            skipNextSignedInRef.current = false;
            return;
          }
          void loadCourseCatalog(nextSession.access_token, false);
        }
      }
    );

    return () => {
      mounted = false;
      subscriptionData.subscription.unsubscribe();
    };
  }, [cancelPendingSignUrl, loadCourseCatalog]);

  // Select initial quality whenever active lecture changes
  useEffect(() => {
    if (!activeLecture) {
      setSelectedQualityState(null);
      setMediaUrl(null);
      setCaptionsUrl(null);
      setCues([]);
      return;
    }

    saveActiveLectureId(activeLecture.id);
    const saved = progressMap[activeLecture.id];
    const hasSavedQuality =
      saved && activeLecture.variants.some((v) => v.quality === saved.lastQuality);
    const chosen = hasSavedQuality
      ? saved.lastQuality
      : pickDefaultQuality(activeLecture.variants);

    if (chosen) {
      setSelectedQualityState({ lectureId: activeLecture.id, quality: chosen });
    }
    if (chosen && chosen !== 'audio') {
      setLastVideoQuality(chosen);
    } else {
      const videoFallback = pickDefaultQuality(
        activeLecture.variants.filter((v) => v.quality !== 'audio')
      );
      setLastVideoQuality(videoFallback);
    }
    setCurrentTime(saved?.positionSeconds ?? 0);
    setTranscriptQuery('');
    setTranscriptError(null);
    setCues([]);
    captionsRetriedForUrlRef.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeLecture?.id]);

  // Request signed stream + captions URL whenever active lecture, quality, or demo TTL changes
  const requestSignedStream = useCallback(
    async (
      lecture: Lecture,
      quality: QualityOption,
      token: string,
      demoTtlSeconds: number | null,
      claimSession = false
    ): Promise<boolean> => {
      if (signUrlAbortRef.current) {
        signUrlAbortRef.current.abort();
      }
      const controller = new AbortController();
      signUrlAbortRef.current = controller;
      const requestId = ++signUrlReqIdRef.current;

      setUrlLoading(true);
      setUrlError(null);
      try {
        const res = await signLectureUrl(
          token,
          {
            lectureId: lecture.id,
            quality,
            ...(demoTtlSeconds ? { demoTtlSeconds } : {}),
          },
          claimSession,
          controller.signal
        );
        if (signUrlReqIdRef.current !== requestId) {
          return false;
        }
        setAuthGateCode((prev) =>
          prev === 'SESSION_ACTIVE_ELSEWHERE' || prev === 'SUBSCRIPTION_EXPIRED'
            ? null
            : prev
        );
        setMediaUrl(res.url);
        setMediaExpiresAt(res.expiresAt);
        setCaptionsUrl(res.captionsUrl ?? null);
        return true;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return false;
        }
        if (signUrlReqIdRef.current !== requestId) {
          return false;
        }
        if (applyApiGateError(err)) {
          return false;
        }
        const msg =
          err instanceof Error ? err.message : 'Unable to sign lecture stream URL.';
        setUrlError(msg);
        return false;
      } finally {
        if (signUrlReqIdRef.current === requestId) {
          signUrlAbortRef.current = null;
          setUrlLoading(false);
        }
      }
    },
    [applyApiGateError]
  );

  useEffect(() => {
    if (
      !accessToken ||
      !activeLecture ||
      !activeVariant ||
      isSubscriptionBlocked ||
      isSessionConflict
    ) {
      cancelPendingSignUrl();
      return;
    }
    void requestSignedStream(
      activeLecture,
      activeVariant.quality,
      accessToken,
      settings.demoUrlTtlSeconds
    );
    return () => {
      cancelPendingSignUrl();
    };
  }, [
    accessToken,
    activeLecture?.id,
    activeVariant?.quality,
    settings.demoUrlTtlSeconds,
    isSubscriptionBlocked,
    isSessionConflict,
    cancelPendingSignUrl,
    requestSignedStream,
  ]);

  // Fetch & parse .srt transcript when captionsUrl changes
  useEffect(() => {
    if (!activeLecture?.hasCaptions || !captionsUrl || isSubscriptionBlocked) {
      if (!activeLecture?.hasCaptions) {
        setCues([]);
        setTranscriptError(null);
      }
      return;
    }

    const controller = new AbortController();
    let active = true;

    const loadTranscript = async () => {
      setTranscriptLoading(true);
      setTranscriptError(null);
      try {
        const res = await fetch(captionsUrl, { signal: controller.signal });
        if ((res.status === 401 || res.status === 403) && accessToken && activeVariant) {
          if (captionsRetriedForUrlRef.current !== captionsUrl) {
            captionsRetriedForUrlRef.current = captionsUrl;
            const refreshed = await signLectureUrl(
              accessToken,
              {
                lectureId: activeLecture.id,
                quality: activeVariant.quality,
                ...(settings.demoUrlTtlSeconds
                  ? { demoTtlSeconds: settings.demoUrlTtlSeconds }
                  : {}),
              },
              false,
              controller.signal
            );
            if (active && refreshed.captionsUrl && refreshed.captionsUrl !== captionsUrl) {
              setCaptionsUrl(refreshed.captionsUrl);
              return;
            }
          }
        }
        if (!res.ok) {
          throw new Error(`Transcript unavailable (HTTP ${res.status})`);
        }
        const text = await res.text();
        if (!active) {
          return;
        }
        setCues(parseSrt(text));
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        if (!active) {
          return;
        }
        if (applyApiGateError(err)) {
          return;
        }
        setTranscriptError(
          err instanceof Error ? err.message : 'Failed to load transcript.'
        );
      } finally {
        if (active) {
          setTranscriptLoading(false);
        }
      }
    };

    void loadTranscript();
    return () => {
      active = false;
      controller.abort();
    };
  }, [
    accessToken,
    activeLecture?.hasCaptions,
    activeLecture?.id,
    activeVariant?.quality,
    applyApiGateError,
    captionsUrl,
    isSubscriptionBlocked,
    settings.demoUrlTtlSeconds,
  ]);

  // Keep active transcript cue scrolled comfortably into view inside sidebar container
  useEffect(() => {
    if (
      !sidebarOpen ||
      sidebarTab !== 'transcript' ||
      transcriptQuery.trim().length > 0 ||
      !activeCueElRef.current ||
      !transcriptListRef.current
    ) {
      return;
    }
    activeCueElRef.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [activeCueIndex, sidebarOpen, sidebarTab, transcriptQuery]);

  // Persist progress before page unload
  useEffect(() => {
    const onBeforeUnload = () => flushLatestProgress();
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [flushLatestProgress]);

  // Close settings popover on outside click or Escape
  useEffect(() => {
    if (!settingsOpen) {
      return;
    }
    const handlePointer = (event: globalThis.MouseEvent) => {
      if (
        settingsPanelRef.current &&
        !settingsPanelRef.current.contains(event.target as Node)
      ) {
        setSettingsOpen(false);
      }
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setSettingsOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointer);
    window.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handlePointer);
      window.removeEventListener('keydown', handleKey);
    };
  }, [settingsOpen]);

  const handleLoginSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!supabase || loginSubmittingRef.current) {
      return;
    }
    const trimmedEmail = emailInput.trim();
    if (!trimmedEmail || !passwordInput) {
      setLoginError('Enter both email and password.');
      return;
    }

    loginSubmittingRef.current = true;
    setLoginBusy(true);
    setLoginError(null);
    setAuthGateCode(null);
    setAuthGateMessage(null);

    try {
      skipNextSignedInRef.current = true;
      const { data, error } = await supabase.auth.signInWithPassword({
        email: trimmedEmail,
        password: passwordInput,
      });
      if (error || !data.session) {
        skipNextSignedInRef.current = false;
        setLoginError(error?.message ?? 'Invalid email or password.');
        return;
      }
      setSession(data.session);
      setPasswordInput('');
      await loadCourseCatalog(data.session.access_token, true);
    } catch (err) {
      skipNextSignedInRef.current = false;
      setLoginError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setLoginBusy(false);
      loginSubmittingRef.current = false;
    }
  };

  const handleLogout = async () => {
    setSettingsOpen(false);
    cancelPendingSignUrl();
    clearUserWebData();
    const resetSettings = getWebSettings();
    setProgressMap({});
    setSettings(resetSettings);
    setBudgetDraft(String(resetSettings.dailyBudgetMb));
    setActiveLectureId(null);
    setSelectedQualityState(null);
    setMediaUrl(null);
    setMediaExpiresAt(null);
    setCaptionsUrl(null);
    setUrlError(null);
    setCues([]);
    setLectures([]);
    setAuthGateCode(null);
    setAuthGateMessage(null);
    latestProgressRef.current = null;
    if (supabase) {
      await supabase.auth.signOut({ scope: 'local' });
    }
    setSession(null);
  };

  const handleClaimSessionHere = async () => {
    if (!accessToken) {
      return;
    }
    await loadCourseCatalog(accessToken, true);
  };

  const handleSelectLecture = (lecture: Lecture) => {
    if (lecture.variants.length === 0 || lecture.id === activeLecture?.id) {
      return;
    }
    flushLatestProgress();
    setActiveLectureId(lecture.id);
    setUrlError(null);
    setMediaUrl(null);
    setCaptionsUrl(null);
  };

  const handleSelectQuality = useCallback(
    (nextQuality: QualityOption) => {
      if (!activeLecture) {
        return;
      }
      setMediaUrl(null);
      setUrlError(null);
      setSelectedQualityState({ lectureId: activeLecture.id, quality: nextQuality });
      if (nextQuality !== 'audio') {
        setLastVideoQuality(nextQuality);
      }
      const existing = latestProgressRef.current?.progress;
      if (existing && latestProgressRef.current?.lectureId === activeLecture.id) {
        const updated: LectureProgress = {
          ...existing,
          lastQuality: nextQuality,
          updatedAt: new Date().toISOString(),
        };
        latestProgressRef.current = { lectureId: activeLecture.id, progress: updated };
        persistProgressNow(activeLecture.id, updated);
      }
    },
    [activeLecture, persistProgressNow]
  );

  const handleToggleAudioOnly = useCallback(() => {
    if (!activeLecture || !activeVariant) {
      return;
    }
    if (activeVariant.quality === 'audio') {
      const target =
        lastVideoQuality &&
        activeLecture.variants.some((v) => v.quality === lastVideoQuality)
          ? lastVideoQuality
          : pickDefaultQuality(
              activeLecture.variants.filter((v) => v.quality !== 'audio')
            );
      if (target) {
        handleSelectQuality(target);
      }
    } else if (activeLecture.variants.some((v) => v.quality === 'audio')) {
      handleSelectQuality('audio');
    }
  }, [activeLecture, activeVariant, handleSelectQuality, lastVideoQuality]);

  const handleTimeUpdate = useCallback(
    (time: number, duration: number, playbackRate: number) => {
      if (!activeLecture || !activeVariant) {
        return;
      }
      setCurrentTime(time);
      const progress: LectureProgress = {
        positionSeconds: Math.max(0, time),
        durationSeconds: Math.max(0, duration || activeLecture.durationSeconds),
        playbackRate,
        lastQuality: activeVariant.quality,
        updatedAt: new Date().toISOString(),
      };
      latestProgressRef.current = { lectureId: activeLecture.id, progress };

      const now = Date.now();
      if (now - lastSavedAtRef.current >= 2000) {
        persistProgressNow(activeLecture.id, progress);
        lastSavedAtRef.current = now;
      }
    },
    [activeLecture, activeVariant, persistProgressNow]
  );

  const handleRetryUrl = useCallback(async (): Promise<boolean> => {
    if (!accessToken || !activeLecture || !activeVariant || isSubscriptionBlocked) {
      return false;
    }
    return requestSignedStream(
      activeLecture,
      activeVariant.quality,
      accessToken,
      settings.demoUrlTtlSeconds
    );
  }, [
    accessToken,
    activeLecture,
    activeVariant,
    isSubscriptionBlocked,
    requestSignedStream,
    settings.demoUrlTtlSeconds,
  ]);

  const updateSettings = useCallback((patch: Partial<WebSettings>) => {
    setSettings((prev) => {
      const next: WebSettings = { ...prev, ...patch };
      saveWebSettings(next);
      return next;
    });
  }, []);

  const handleRetryTranscript = useCallback(async () => {
    if (!accessToken || !activeLecture || !activeVariant) {
      return;
    }
    captionsRetriedForUrlRef.current = null;
    await requestSignedStream(
      activeLecture,
      activeVariant.quality,
      accessToken,
      settings.demoUrlTtlSeconds
    );
  }, [
    accessToken,
    activeLecture,
    activeVariant,
    requestSignedStream,
    settings.demoUrlTtlSeconds,
  ]);

  const handleRegisterSeek = useCallback((fn: ((seconds: number) => void) | null) => {
    seekFnRef.current = fn;
  }, []);

  // Missing public config screen
  if (!isSupabaseConfigured) {
    return (
      <div className="centered-screen">
        <div className="login-card">
          <div className="login-brand">
            <BrandMark />
            <span>RadiantLearn</span>
          </div>
          <h1 className="login-title">Configuration required</h1>
          <p className="login-subtitle">{supabaseConfigError}</p>
        </div>
      </div>
    );
  }

  // Initial auth hydration
  if (!authReady) {
    return (
      <div className="centered-screen">
        <div className="loading-inline">
          <span className="spinner" aria-hidden="true" />
          <span>Loading RadiantLearn…</span>
        </div>
      </div>
    );
  }

  // Unauthenticated login screen
  if (!session) {
    return (
      <div className="centered-screen">
        <main className="login-card">
          <div className="login-brand">
            <BrandMark />
            <span>RadiantLearn</span>
          </div>
          <h1 className="login-title">Sign in to your classroom</h1>
          <p className="login-subtitle">
            Stream recorded lectures with transcripts, adaptive defaults, and saved progress.
          </p>

          {loginError && (
            <div className="inline-alert inline-alert--danger" role="alert">
              {loginError}
            </div>
          )}

          <form className="login-form" onSubmit={handleLoginSubmit} noValidate>
            <label className="field">
              <span className="field-label">Email</span>
              <input
                type="email"
                className="input"
                autoComplete="email"
                placeholder="you@example.com"
                value={emailInput}
                onChange={(e) => setEmailInput(e.target.value)}
                disabled={loginBusy}
                required
              />
            </label>

            <label className="field">
              <span className="field-label">Password</span>
              <input
                type="password"
                className="input"
                autoComplete="current-password"
                placeholder="Enter your password"
                value={passwordInput}
                onChange={(e) => setPasswordInput(e.target.value)}
                disabled={loginBusy}
                required
              />
            </label>

            <button
              type="submit"
              className="btn btn--primary btn--full"
              disabled={loginBusy}
            >
              {loginBusy ? 'Signing in…' : 'Sign in'}
            </button>
          </form>
        </main>
      </div>
    );
  }

  const activeSaved = activeLecture ? progressMap[activeLecture.id] : undefined;

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="header-left">
          <div className="header-brand">
            <BrandMark />
            <span className="brand-name">RadiantLearn</span>
          </div>
          {activeLecture && (
            <>
              <span className="header-divider" aria-hidden="true" />
              <span className="header-lecture-title" title={activeLecture.title}>
                {activeLecture.title}
              </span>
            </>
          )}
        </div>

        <div className="header-right">
          <button
            type="button"
            className={`btn btn--ghost${sidebarOpen ? ' btn--ghost-active' : ''}`}
            onClick={() => setSidebarOpen((open) => !open)}
            title={sidebarOpen ? 'Collapse sidebar' : 'Show sidebar'}
          >
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <path d="M15 3v18" />
            </svg>
            <span className="hide-xs">{sidebarOpen ? 'Hide panel' : 'Panel'}</span>
          </button>

          <div className="settings-wrap" ref={settingsPanelRef}>
            <button
              type="button"
              className={`btn btn--ghost${settingsOpen ? ' btn--ghost-active' : ''}`}
              onClick={() => setSettingsOpen((open) => !open)}
              aria-expanded={settingsOpen}
              aria-haspopup="dialog"
            >
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
              </svg>
              <span className="hide-xs">Settings</span>
            </button>

            {settingsOpen && (
              <div className="popover" role="dialog" aria-label="Settings and demo controls">
                <div className="popover-header">
                  <h3>Settings &amp; Demo Controls</h3>
                  <span className="popover-email">{userEmail}</span>
                </div>

                <label className="popover-row popover-row--column">
                  <span className="popover-label">Daily data budget (MB)</span>
                  <input
                    type="number"
                    min={50}
                    step={50}
                    className="input input--sm tabular-nums"
                    value={budgetDraft}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setBudgetDraft(raw);
                      const val = Number(raw);
                      if (Number.isFinite(val) && val >= 50) {
                        updateSettings({ dailyBudgetMb: Math.round(val) });
                      }
                    }}
                    onBlur={() => {
                      const val = Number(budgetDraft);
                      const clamped =
                        Number.isFinite(val) && val >= 50
                          ? Math.round(val)
                          : settings.dailyBudgetMb;
                      setBudgetDraft(String(clamped));
                      updateSettings({ dailyBudgetMb: clamped });
                    }}
                  />
                </label>

                <label className="popover-row switch-row">
                  <span>
                    <span className="popover-label">30s Demo URL TTL</span>
                    <span className="popover-help">
                      Sign streams with a 30-second expiry to test mid-stream recovery
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    className="switch-input"
                    checked={settings.demoUrlTtlSeconds === 30}
                    onChange={(e) =>
                      updateSettings({
                        demoUrlTtlSeconds: e.target.checked ? 30 : null,
                      })
                    }
                  />
                </label>

                <label className="popover-row switch-row">
                  <span>
                    <span className="popover-label">Simulate Expired Subscription</span>
                    <span className="popover-help">
                      Client-side demo flag showing the expired access banner
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    className="switch-input"
                    checked={settings.demoSubscriptionExpired}
                    onChange={(e) => {
                      if (e.target.checked) {
                        flushLatestProgress();
                      }
                      updateSettings({
                        demoSubscriptionExpired: e.target.checked,
                      });
                    }}
                  />
                </label>

                <p className="popover-note">
                  Note: Desktop browsers cannot block OS-level screenshots or screen recorders. RadiantLearn traces leaks with a moving user watermark and short-lived signed URLs.
                </p>
              </div>
            )}
          </div>

          <span className="user-email hide-sm" title={userEmail}>
            {userEmail}
          </span>

          <button type="button" className="btn btn--ghost" onClick={handleLogout}>
            Log out
          </button>
        </div>
      </header>

      {/* Account & session status banners */}
      {isSubscriptionBlocked && (
        <div className="gate-banner gate-banner--danger" role="alert">
          <div className="gate-banner-copy">
            <strong>SUBSCRIPTION_EXPIRED</strong>
            <span>
              {isDemoExpired
                ? 'Simulated subscription expiry is enabled. Disable the demo toggle to resume playback.'
                : (authGateMessage ?? 'Your subscription has expired. Renew your account to keep watching.')}
            </span>
          </div>
          <div className="gate-banner-actions">
            {isDemoExpired ? (
              <button
                type="button"
                className="btn btn--primary btn--sm"
                onClick={() => updateSettings({ demoSubscriptionExpired: false })}
              >
                Disable simulation
              </button>
            ) : (
              <button
                type="button"
                className="btn btn--primary btn--sm"
                onClick={() => accessToken && void loadCourseCatalog(accessToken, false)}
              >
                Recheck access
              </button>
            )}
            <button type="button" className="btn btn--ghost btn--sm" onClick={handleLogout}>
              Sign out
            </button>
          </div>
        </div>
      )}

      {!isSubscriptionBlocked && isSessionConflict && (
        <div className="gate-banner gate-banner--warn" role="alert">
          <div className="gate-banner-copy">
            <strong>SESSION_ACTIVE_ELSEWHERE</strong>
            <span>
              {authGateMessage ??
                'Your account is currently active on another device or browser.'}
            </span>
          </div>
          <div className="gate-banner-actions">
            <button
              type="button"
              className="btn btn--primary btn--sm"
              onClick={handleClaimSessionHere}
            >
              Use this browser instead
            </button>
            <button type="button" className="btn btn--ghost btn--sm" onClick={handleLogout}>
              Sign out
            </button>
          </div>
        </div>
      )}

      <main className={`classroom${sidebarOpen ? '' : ' classroom--expanded'}`}>
        <div className="classroom-main">
          {lecturesLoading && lectures.length === 0 ? (
            <div className="stage-placeholder">
              <span className="spinner" aria-hidden="true" />
              <p>Loading course lectures…</p>
            </div>
          ) : lecturesError && lectures.length === 0 ? (
            <div className="stage-placeholder">
              <p className="stage-overlay-title">Unable to load lectures</p>
              <p className="stage-overlay-text">{lecturesError}</p>
              <button
                type="button"
                className="btn btn--primary"
                onClick={() => accessToken && void loadCourseCatalog(accessToken, false)}
              >
                Retry
              </button>
            </div>
          ) : activeLecture && activeVariant ? (
            <>
              <VideoStage
                lecture={activeLecture}
                variant={activeVariant}
                quality={activeVariant.quality}
                mediaUrl={isSubscriptionBlocked || isSessionConflict ? null : mediaUrl}
                isLoadingUrl={urlLoading}
                urlError={urlError}
                blockedMessage={blockedMessage}
                initialPosition={activeSaved?.positionSeconds ?? 0}
                initialPlaybackRate={activeSaved?.playbackRate ?? 1}
                captionsEnabled={captionsEnabled && Boolean(activeLecture.hasCaptions)}
                hasCaptions={Boolean(activeLecture.hasCaptions)}
                activeCue={activeCue}
                userEmail={userEmail}
                dailyBudgetMb={settings.dailyBudgetMb}
                expiresAt={mediaExpiresAt}
                demoTtlActive={settings.demoUrlTtlSeconds !== null}
                onSelectQuality={handleSelectQuality}
                onToggleAudioOnly={handleToggleAudioOnly}
                onToggleCaptions={() => setCaptionsEnabled((on) => !on)}
                onTimeUpdate={handleTimeUpdate}
                onRetryUrl={handleRetryUrl}
                onRegisterSeek={handleRegisterSeek}
              />

              <section className="lecture-details">
                <div className="lecture-details-top">
                  <div>
                    <h1 className="lecture-title">{activeLecture.title}</h1>
                    <div className="lecture-meta tabular-nums">
                      <span>{formatDuration(activeLecture.durationSeconds)}</span>
                      <span className="meta-dot">•</span>
                      <span>
                        {activeLecture.variants.length}{' '}
                        {activeLecture.variants.length === 1 ? 'quality' : 'qualities'}
                      </span>
                      {activeLecture.hasCaptions && (
                        <>
                          <span className="meta-dot">•</span>
                          <span className="pill pill--muted">CC</span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="lecture-nav">
                    <button
                      type="button"
                      className="btn btn--surface btn--sm"
                      disabled={!prevLecture}
                      onClick={() => prevLecture && handleSelectLecture(prevLecture)}
                    >
                      Previous
                    </button>
                    <button
                      type="button"
                      className="btn btn--surface btn--sm"
                      disabled={!nextLecture}
                      onClick={() => nextLecture && handleSelectLecture(nextLecture)}
                    >
                      Next
                    </button>
                  </div>
                </div>

                {activeLecture.description && (
                  <p className="lecture-description">{activeLecture.description}</p>
                )}

                <div className="shortcuts-strip" aria-label="Keyboard shortcuts">
                  <span><kbd>Space</kbd> / <kbd>K</kbd> Play</span>
                  <span><kbd>J</kbd> / <kbd>L</kbd> or <kbd>←</kbd> <kbd>→</kbd> ±10s</span>
                  <span><kbd>M</kbd> Mute</span>
                  <span><kbd>F</kbd> Fullscreen</span>
                  {activeLecture.hasCaptions && (
                    <span><kbd>C</kbd> Captions</span>
                  )}
                </div>
              </section>
            </>
          ) : (
            <div className="stage-placeholder">
              <p className="stage-overlay-title">No playable lectures yet</p>
              <p className="stage-overlay-text">
                Upcoming lessons appear in the Lectures panel as soon as they are published.
              </p>
            </div>
          )}
        </div>

        {sidebarOpen && (
          <aside className="sidebar" aria-label="Course sidebar">
            <div className="sidebar-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={sidebarTab === 'lectures'}
                className={`sidebar-tab${sidebarTab === 'lectures' ? ' sidebar-tab--active' : ''}`}
                onClick={() => setSidebarTab('lectures')}
              >
                Lectures
                <span className="tab-count tabular-nums">{lectures.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sidebarTab === 'transcript'}
                className={`sidebar-tab${sidebarTab === 'transcript' ? ' sidebar-tab--active' : ''}`}
                onClick={() => setSidebarTab('transcript')}
              >
                Transcript
                {cues.length > 0 && (
                  <span className="tab-count tabular-nums">{cues.length}</span>
                )}
              </button>
            </div>

            {sidebarTab === 'lectures' ? (
              <div className="sidebar-body" role="tabpanel">
                {lectures.length === 0 ? (
                  <div className="sidebar-empty">
                    <p>No lectures available.</p>
                  </div>
                ) : (
                  <ul className="lecture-list">
                    {lectures.map((lecture, idx) => {
                      const isPlayable = lecture.variants.length > 0;
                      const isActive = activeLecture?.id === lecture.id;
                      const saved = progressMap[lecture.id];
                      const durationRef =
                        saved?.durationSeconds && saved.durationSeconds > 0
                          ? saved.durationSeconds
                          : lecture.durationSeconds;
                      const ratio =
                        saved && durationRef > 0
                          ? Math.min(1, Math.max(0, saved.positionSeconds / durationRef))
                          : 0;
                      const isWatched = isPlayable && ratio >= 0.95;

                      if (!isPlayable) {
                        return (
                          <li key={lecture.id}>
                            <div
                              className="lecture-item lecture-item--disabled"
                              aria-disabled="true"
                            >
                              <div className="lecture-index tabular-nums">{idx + 1}</div>
                              <div className="lecture-item-body">
                                <div className="lecture-item-title-row">
                                  <span className="lecture-item-title">{lecture.title}</span>
                                  <span className="pill pill--muted">Coming soon</span>
                                </div>
                                {lecture.description && (
                                  <p className="lecture-item-desc">{lecture.description}</p>
                                )}
                              </div>
                            </div>
                          </li>
                        );
                      }

                      return (
                        <li key={lecture.id}>
                          <button
                            type="button"
                            className={`lecture-item${isActive ? ' lecture-item--active' : ''}`}
                            onClick={() => handleSelectLecture(lecture)}
                          >
                            <div
                              className={`lecture-index tabular-nums${isWatched ? ' lecture-index--done' : ''}`}
                              aria-label={isWatched ? 'Completed' : `Lecture ${idx + 1}`}
                            >
                              {isWatched ? (
                                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M20 6 9 17l-5-5" />
                                </svg>
                              ) : (
                                idx + 1
                              )}
                            </div>

                            <div className="lecture-item-body">
                              <span className="lecture-item-title">{lecture.title}</span>
                              <div className="lecture-item-meta tabular-nums">
                                <span>{formatDuration(lecture.durationSeconds)}</span>
                                <span className="meta-dot">•</span>
                                <span>{lecture.variants.length} Q</span>
                                {lecture.hasCaptions && (
                                  <span className="pill pill--tiny">CC</span>
                                )}
                              </div>
                              {ratio > 0 && (
                                <div className="progress-track" aria-hidden="true">
                                  <div
                                    className="progress-fill"
                                    style={{ width: `${ratio * 100}%` }}
                                  />
                                </div>
                              )}
                            </div>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            ) : (
              <div className="sidebar-body sidebar-body--transcript" role="tabpanel">
                {!activeLecture?.hasCaptions ? (
                  <div className="sidebar-empty">
                    <p>No transcript available for this lecture.</p>
                  </div>
                ) : (
                  <>
                    <div className="transcript-search-wrap">
                      <input
                        type="search"
                        className="input input--sm"
                        placeholder="Search transcript…"
                        value={transcriptQuery}
                        onChange={(e) => setTranscriptQuery(e.target.value)}
                        aria-label="Search transcript cues"
                      />
                      {transcriptQuery.trim() && (
                        <button
                          type="button"
                          className="transcript-clear"
                          onClick={() => setTranscriptQuery('')}
                          aria-label="Clear search"
                        >
                          Clear
                        </button>
                      )}
                    </div>

                    {transcriptLoading ? (
                      <div className="sidebar-empty">
                        <span className="spinner" aria-hidden="true" />
                        <p>Loading transcript…</p>
                      </div>
                    ) : transcriptError ? (
                      <div className="sidebar-empty">
                        <p>{transcriptError}</p>
                        <button
                          type="button"
                          className="btn btn--surface btn--sm"
                          onClick={() => void handleRetryTranscript()}
                        >
                          Retry transcript
                        </button>
                      </div>
                    ) : filteredCues.length === 0 ? (
                      <div className="sidebar-empty">
                        <p>
                          {cues.length === 0
                            ? 'Transcript file has no readable cues.'
                            : 'No cues match your search.'}
                        </p>
                      </div>
                    ) : (
                      <div className="transcript-list" ref={transcriptListRef}>
                        {filteredCues.map((cue) => {
                          const isCurrent = activeCue?.id === cue.id && activeCue?.start === cue.start;
                          return (
                            <button
                              key={`${cue.id}-${cue.start}`}
                              ref={isCurrent ? activeCueElRef : null}
                              type="button"
                              className={`cue-item${isCurrent ? ' cue-item--active' : ''}`}
                              onClick={() => seekFnRef.current?.(cue.start)}
                            >
                              <span className="cue-time tabular-nums">
                                {formatDuration(cue.start)}
                              </span>
                              <span className="cue-text">{cue.text}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </aside>
        )}
      </main>
    </div>
  );
}
