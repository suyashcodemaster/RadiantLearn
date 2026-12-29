import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { Session } from '@supabase/supabase-js';
import type { BookmarkNote, Lecture, QualityOption, StudyStreakState } from '../../shared/contracts';
import { VideoStage } from './VideoStage';
import {
  ApiError, QUALITY_ORDER, addDailyStreamBytes, clearUserWebData, deleteBookmark,
  exportBookmarksMarkdown, fetchLectures, findActiveCueIndex, flushWebStorage,
  formatBytes, formatDuration, formatQualityLabel, getActiveLectureId, getAllLectureProgress,
  getBookmarks, getDailyUsage, getStudyStreak, getWebSettings, isCellularConnection,
  isSupabaseConfigured, parseSrt, pickDefaultQuality, recordStudyActivity,
  saveActiveLectureId, saveBookmark, saveLectureProgress, saveWebSettings, signLectureUrl,
  supabase, supabaseConfigError,
  type DailyUsageState, type LectureProgress, type TranscriptCue, type WebSettings,
} from './lib';

const HomePage = lazy(() => import('./HomePage').then((m) => ({ default: m.HomePage })));
const EducatorsPage = lazy(() => import('./EducatorsPage').then((m) => ({ default: m.EducatorsPage })));
const LoginPage = lazy(() => import('./LoginPage').then((m) => ({ default: m.LoginPage })));

type AuthGateCode = 'SUBSCRIPTION_EXPIRED' | 'SESSION_ACTIVE_ELSEWHERE' | null;
type AppRoute = '/' | '/educators' | '/login' | '/classroom';
type SidebarTab = 'lectures' | 'transcript' | 'notes';

const ROUTE_SET = new Set<AppRoute>(['/', '/educators', '/login', '/classroom']);
const normalizeRoute = (pathname: string): AppRoute => {
  const clean = pathname.replace(/\/+$/, '') || '/';
  return ROUTE_SET.has(clean as AppRoute) ? (clean as AppRoute) : '/';
};

const BrandMark = () => (
  <span className="brand-mark" aria-hidden="true">
    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M8 5.5v13l10-6.5L8 5.5z" /></svg>
  </span>
);

const PageLoader = () => (
  <div className="centered-screen"><div className="loading-inline"><span className="spinner" aria-hidden="true" /><span>Loading…</span></div></div>
);

export function App() {
  const [route, setRoute] = useState<AppRoute>(() => normalizeRoute(window.location.pathname));
  const [session, setSession] = useState<Session | null>(null);
  const [authReady, setAuthReady] = useState(!isSupabaseConfigured);
  const [authMode, setAuthMode] = useState<'signin' | 'signup'>('signin');
  const [emailInput, setEmailInput] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginNotice, setLoginNotice] = useState<string | null>(null);

  const [lectures, setLectures] = useState<Lecture[]>([]);
  const [lecturesLoading, setLecturesLoading] = useState(false);
  const [lecturesError, setLecturesError] = useState<string | null>(null);
  const [authGateCode, setAuthGateCode] = useState<AuthGateCode>(null);
  const [authGateMessage, setAuthGateMessage] = useState<string | null>(null);

  const [activeLectureId, setActiveLectureId] = useState<string | null>(getActiveLectureId);
  const [selectedQualityState, setSelectedQualityState] = useState<{ lectureId: string; quality: QualityOption } | null>(null);
  const [lastVideoQuality, setLastVideoQuality] = useState<QualityOption | null>(null);

  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [mediaExpiresAt, setMediaExpiresAt] = useState<string | null>(null);
  const [captionsUrl, setCaptionsUrl] = useState<string | null>(null);
  const [urlLoading, setUrlLoading] = useState(false);
  const [urlError, setUrlError] = useState<string | null>(null);

  const [captionsEnabled, setCaptionsEnabled] = useState(false);
  const [cues, setCues] = useState<TranscriptCue[]>([]);
  const [transcriptLoading, setTranscriptLoading] = useState(false);
  const [transcriptError, setTranscriptError] = useState<string | null>(null);
  const [transcriptQuery, setTranscriptQuery] = useState('');

  const [notes, setNotes] = useState<BookmarkNote[]>([]);
  const [noteDraft, setNoteDraft] = useState('');
  const [pinnedNoteTime, setPinnedNoteTime] = useState<number | null>(null);

  const [currentTime, setCurrentTime] = useState(0);
  const [progressMap, setProgressMap] = useState<Record<string, LectureProgress>>(getAllLectureProgress);
  const [settings, setSettings] = useState<WebSettings>(getWebSettings);
  const [dailyUsage, setDailyUsage] = useState<DailyUsageState>(getDailyUsage);
  const [studyStreak, setStudyStreak] = useState<StudyStreakState>(getStudyStreak);
  const [budgetDraft, setBudgetDraft] = useState(() => String(getWebSettings().dailyBudgetMb));
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('lectures');
  const [settingsOpen, setSettingsOpen] = useState(false);

  const skipNextSignedInRef = useRef(false);
  const loginSubmittingRef = useRef(false);
  const seekFnRef = useRef<((seconds: number) => void) | null>(null);
  const lastSavedAtRef = useRef(0);
  const latestProgressRef = useRef<{ lectureId: string; progress: LectureProgress } | null>(null);
  const settingsPanelRef = useRef<HTMLDivElement | null>(null);
  const noteInputRef = useRef<HTMLTextAreaElement | null>(null);
  const captionsRetriedForUrlRef = useRef<string | null>(null);
  const activeCueElRef = useRef<HTMLButtonElement | null>(null);
  const transcriptListRef = useRef<HTMLDivElement | null>(null);
  const signUrlAbortRef = useRef<AbortController | null>(null);
  const signUrlReqIdRef = useRef(0);

  const userEmail = session?.user?.email ?? 'student';
  const accessToken = session?.access_token ?? null;
  const preferredQuality: QualityOption = isCellularConnection() ? settings.defaultCellularQuality : settings.defaultWifiQuality;

  const navigate = useCallback((target: string, replace = false) => {
    const [rawPath = '/', hash] = target.split('#');
    const nextRoute = normalizeRoute(rawPath || '/');
    const nextUrl = hash ? `${nextRoute}#${hash}` : nextRoute;
    if (replace) window.history.replaceState({}, '', nextUrl);
    else if (window.location.pathname + window.location.hash !== nextUrl) window.history.pushState({}, '', nextUrl);
    setRoute(nextRoute);
    if (nextRoute !== '/login') { setLoginError(null); setLoginNotice(null); }
    if (hash) window.setTimeout(() => document.getElementById(hash)?.scrollIntoView({ behavior: 'smooth' }), 55);
    else window.scrollTo({ top: 0, behavior: 'auto' });
  }, []);

  useEffect(() => {
    const onPop = () => setRoute(normalizeRoute(window.location.pathname));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    if (!authReady) return;
    if (!session && route === '/classroom') navigate('/login', true);
    else if (session && route === '/login') navigate('/classroom', true);
  }, [authReady, navigate, route, session]);

  const playableLectures = useMemo(() => lectures.filter((l) => l.variants.length > 0), [lectures]);
  const activeLecture = useMemo(
    () => lectures.find((l) => l.id === activeLectureId && l.variants.length > 0) ?? playableLectures[0] ?? null,
    [activeLectureId, lectures, playableLectures]
  );
  const activeVariant = useMemo(() => {
    if (!activeLecture) return null;
    const explicit = selectedQualityState?.lectureId === activeLecture.id ? selectedQualityState.quality : undefined;
    const saved = progressMap[activeLecture.id]?.lastQuality;
    const byExplicit = explicit && activeLecture.variants.find((v) => v.quality === explicit);
    if (byExplicit) return byExplicit;
    const bySaved = saved && activeLecture.variants.find((v) => v.quality === saved);
    if (bySaved) return bySaved;
    const fallback = pickDefaultQuality(activeLecture.variants, preferredQuality);
    return activeLecture.variants.find((v) => v.quality === fallback) ?? activeLecture.variants[0] ?? null;
  }, [activeLecture, preferredQuality, progressMap, selectedQualityState]);

  const continueWatching = useMemo(() => {
    let best: { lecture: Lecture; progress: LectureProgress; ratio: number } | null = null;
    for (const lecture of playableLectures) {
      const p = progressMap[lecture.id];
      if (!p || p.positionSeconds <= 5) continue;
      const dur = p.durationSeconds > 0 ? p.durationSeconds : lecture.durationSeconds;
      const ratio = dur > 0 ? p.positionSeconds / dur : 0;
      if (ratio >= 0.95) continue;
      if (!best || p.updatedAt > best.progress.updatedAt) best = { lecture, progress: p, ratio };
    }
    return best;
  }, [playableLectures, progressMap]);

  const activeIdx = activeLecture ? playableLectures.findIndex((l) => l.id === activeLecture.id) : -1;
  const prevLecture = activeIdx > 0 ? playableLectures[activeIdx - 1] : null;
  const nextLecture = activeIdx >= 0 && activeIdx < playableLectures.length - 1 ? playableLectures[activeIdx + 1] : null;

  const activeCueIndex = useMemo(() => findActiveCueIndex(cues, currentTime), [cues, currentTime]);
  const activeCue = activeCueIndex >= 0 ? cues[activeCueIndex] : null;
  const filteredCues = useMemo(() => {
    const q = transcriptQuery.trim().toLowerCase();
    return q ? cues.filter((c) => c.text.toLowerCase().includes(q)) : cues;
  }, [cues, transcriptQuery]);

  const isDemoExpired = settings.demoSubscriptionExpired;
  const isSubscriptionBlocked = authGateCode === 'SUBSCRIPTION_EXPIRED' || isDemoExpired;
  const isSessionConflict = authGateCode === 'SESSION_ACTIVE_ELSEWHERE';
  const blockedMessage = isSubscriptionBlocked
    ? isDemoExpired
      ? 'Subscription Expired (simulated). Turn off the option in Developer Options to resume playback.'
      : 'Your subscription has expired. Renew your plan or sign out to switch accounts.'
    : isSessionConflict
      ? 'This account is active in another browser or device. Choose "Use this browser instead" to resume here.'
      : null;

  const cancelPendingSignUrl = useCallback(() => {
    signUrlReqIdRef.current += 1;
    signUrlAbortRef.current?.abort();
    signUrlAbortRef.current = null;
    setUrlLoading(false);
  }, []);

  const clearStreamState = useCallback(() => {
    cancelPendingSignUrl();
    setMediaUrl(null);
    setMediaExpiresAt(null);
    setCaptionsUrl(null);
    setUrlError(null);
    setCues([]);
  }, [cancelPendingSignUrl]);

  const persistProgressNow = useCallback((lectureId: string, progress: LectureProgress) => {
    saveLectureProgress(lectureId, progress);
    setProgressMap((prev) => ({ ...prev, [lectureId]: progress }));
  }, []);

  const flushLatestProgress = useCallback(() => {
    const pending = latestProgressRef.current;
    if (pending) {
      persistProgressNow(pending.lectureId, pending.progress);
      lastSavedAtRef.current = Date.now();
    }
    flushWebStorage();
  }, [persistProgressNow]);

  const applyApiGateError = useCallback((err: unknown): boolean => {
    if (!(err instanceof ApiError)) return false;
    if (err.code === 'SUBSCRIPTION_EXPIRED' || err.code === 'SESSION_ACTIVE_ELSEWHERE') {
      cancelPendingSignUrl();
      setAuthGateCode(err.code);
      setAuthGateMessage(err.message);
      setMediaUrl(null);
      return true;
    }
    return false;
  }, [cancelPendingSignUrl]);

  const loadCourseCatalog = useCallback(async (token: string, claimSession = false): Promise<boolean> => {
    setLecturesLoading(true);
    setLecturesError(null);
    try {
      const res = await fetchLectures(token, claimSession);
      setAuthGateCode(null);
      setAuthGateMessage(null);
      setLectures(res.lectures);
      return true;
    } catch (err) {
      if (!applyApiGateError(err)) setLecturesError(err instanceof Error ? err.message : 'Failed to load lectures.');
      return false;
    } finally {
      setLecturesLoading(false);
    }
  }, [applyApiGateError]);

  useEffect(() => {
    if (!supabase) { setAuthReady(true); return; }
    let mounted = true;
    supabase.auth.getSession()
      .then(({ data }) => {
        if (!mounted) return;
        setSession(data.session);
        setAuthReady(true);
        if (data.session) void loadCourseCatalog(data.session.access_token, false);
      })
      .catch(() => { if (mounted) setAuthReady(true); });

    const { data: sub } = supabase.auth.onAuthStateChange((event, nextSession) => {
      if (!mounted) return;
      setSession(nextSession);
      if (event === 'SIGNED_OUT') {
        clearStreamState();
        setLectures([]);
        setAuthGateCode(null);
        setAuthGateMessage(null);
        return;
      }
      if (event === 'SIGNED_IN' && nextSession) {
        if (skipNextSignedInRef.current) { skipNextSignedInRef.current = false; return; }
        void loadCourseCatalog(nextSession.access_token, false);
      }
    });
    return () => { mounted = false; sub.subscription.unsubscribe(); };
  }, [clearStreamState, loadCourseCatalog]);

  useEffect(() => {
    if (!activeLecture) { setSelectedQualityState(null); setNotes([]); clearStreamState(); return; }
    saveActiveLectureId(activeLecture.id);
    const saved = progressMap[activeLecture.id];
    const chosen = saved && activeLecture.variants.some((v) => v.quality === saved.lastQuality)
      ? saved.lastQuality : pickDefaultQuality(activeLecture.variants, preferredQuality);
    if (chosen) setSelectedQualityState({ lectureId: activeLecture.id, quality: chosen });
    setLastVideoQuality(chosen && chosen !== 'audio' ? chosen : pickDefaultQuality(activeLecture.variants.filter((v) => v.quality !== 'audio'), preferredQuality));
    setCurrentTime(saved?.positionSeconds ?? 0);
    setTranscriptQuery('');
    setTranscriptError(null);
    setCues([]);
    setNotes(getBookmarks(activeLecture.id));
    setNoteDraft('');
    setPinnedNoteTime(null);
    captionsRetriedForUrlRef.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeLecture?.id]);

  const requestSignedStream = useCallback(async (
    lecture: Lecture, quality: QualityOption, token: string, demoTtlSeconds: number | null
  ): Promise<boolean> => {
    signUrlAbortRef.current?.abort();
    const controller = new AbortController();
    signUrlAbortRef.current = controller;
    const requestId = ++signUrlReqIdRef.current;

    setUrlLoading(true);
    setUrlError(null);
    try {
      const res = await signLectureUrl(
        token,
        { lectureId: lecture.id, quality, ...(demoTtlSeconds ? { demoTtlSeconds } : {}) },
        false,
        controller.signal
      );
      if (signUrlReqIdRef.current !== requestId) return false;
      setAuthGateCode((prev) => (prev === 'SESSION_ACTIVE_ELSEWHERE' || prev === 'SUBSCRIPTION_EXPIRED' ? null : prev));
      setMediaUrl(res.url);
      setMediaExpiresAt(res.expiresAt);
      setCaptionsUrl(res.captionsUrl ?? null);
      return true;
    } catch (err) {
      if ((err instanceof DOMException && err.name === 'AbortError') || signUrlReqIdRef.current !== requestId) return false;
      if (!applyApiGateError(err)) setUrlError(err instanceof Error ? err.message : 'Unable to load lecture stream.');
      return false;
    } finally {
      if (signUrlReqIdRef.current === requestId) { signUrlAbortRef.current = null; setUrlLoading(false); }
    }
  }, [applyApiGateError]);

  useEffect(() => {
    if (route !== '/classroom' || !accessToken || !activeLecture || !activeVariant || isSubscriptionBlocked || isSessionConflict) {
      cancelPendingSignUrl();
      return;
    }
    void requestSignedStream(activeLecture, activeVariant.quality, accessToken, settings.demoUrlTtlSeconds);
    return cancelPendingSignUrl;
  }, [route, accessToken, activeLecture?.id, activeVariant?.quality, settings.demoUrlTtlSeconds, isSubscriptionBlocked, isSessionConflict, cancelPendingSignUrl, requestSignedStream]);

  useEffect(() => {
    if (route !== '/classroom' || !activeLecture?.hasCaptions || !captionsUrl || isSubscriptionBlocked) {
      if (!activeLecture?.hasCaptions) { setCues([]); setTranscriptError(null); }
      return;
    }
    const controller = new AbortController();
    let active = true;
    (async () => {
      setTranscriptLoading(true);
      setTranscriptError(null);
      try {
        const res = await fetch(captionsUrl, { signal: controller.signal });
        if ((res.status === 401 || res.status === 403) && accessToken && activeVariant && captionsRetriedForUrlRef.current !== captionsUrl) {
          captionsRetriedForUrlRef.current = captionsUrl;
          const refreshed = await signLectureUrl(
            accessToken,
            { lectureId: activeLecture.id, quality: activeVariant.quality, ...(settings.demoUrlTtlSeconds ? { demoTtlSeconds: settings.demoUrlTtlSeconds } : {}) },
            false,
            controller.signal
          );
          if (active && refreshed.captionsUrl && refreshed.captionsUrl !== captionsUrl) {
            setCaptionsUrl(refreshed.captionsUrl);
            return;
          }
        }
        if (!res.ok) throw new Error(`Transcript unavailable (HTTP ${res.status})`);
        const text = await res.text();
        if (active) setCues(parseSrt(text));
      } catch (err) {
        if ((err instanceof DOMException && err.name === 'AbortError') || !active) return;
        if (!applyApiGateError(err)) setTranscriptError(err instanceof Error ? err.message : 'Failed to load transcript.');
      } finally {
        if (active) setTranscriptLoading(false);
      }
    })();
    return () => { active = false; controller.abort(); };
  }, [route, accessToken, activeLecture?.hasCaptions, activeLecture?.id, activeVariant?.quality, applyApiGateError, captionsUrl, isSubscriptionBlocked, settings.demoUrlTtlSeconds]);

  useEffect(() => {
    if (sidebarOpen && sidebarTab === 'transcript' && !transcriptQuery.trim() && activeCueElRef.current && transcriptListRef.current) {
      activeCueElRef.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [activeCueIndex, sidebarOpen, sidebarTab, transcriptQuery]);

  useEffect(() => {
    window.addEventListener('beforeunload', flushLatestProgress);
    return () => window.removeEventListener('beforeunload', flushLatestProgress);
  }, [flushLatestProgress]);

  useEffect(() => {
    if (!settingsOpen) return;
    const onPointer = (e: globalThis.MouseEvent) => {
      if (settingsPanelRef.current && !settingsPanelRef.current.contains(e.target as Node)) setSettingsOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setSettingsOpen(false); };
    document.addEventListener('mousedown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onPointer); window.removeEventListener('keydown', onKey); };
  }, [settingsOpen]);

  const handleAuthSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!supabase || loginSubmittingRef.current) return;
    const email = emailInput.trim();
    if (!email || !passwordInput) { setLoginError('Enter both email and password.'); return; }
    loginSubmittingRef.current = true;
    setLoginBusy(true);
    setLoginError(null);
    setLoginNotice(null);
    setAuthGateCode(null);
    setAuthGateMessage(null);
    try {
      skipNextSignedInRef.current = true;
      if (authMode === 'signup') {
        const { data, error } = await supabase.auth.signUp({ email, password: passwordInput });
        if (error) { skipNextSignedInRef.current = false; setLoginError(error.message); return; }
        setPasswordInput('');
        if (!data.session) {
          skipNextSignedInRef.current = false;
          setLoginNotice('Account created — check your email to confirm, then sign in.');
          return;
        }
        setSession(data.session);
        await loadCourseCatalog(data.session.access_token, true);
        navigate('/classroom', true);
        return;
      }

      const { data, error } = await supabase.auth.signInWithPassword({ email, password: passwordInput });
      if (error || !data.session) { skipNextSignedInRef.current = false; setLoginError(error?.message ?? 'Invalid email or password.'); return; }
      setSession(data.session);
      setPasswordInput('');
      await loadCourseCatalog(data.session.access_token, true);
      navigate('/classroom', true);
    } catch (err) {
      skipNextSignedInRef.current = false;
      setLoginError(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setLoginBusy(false);
      loginSubmittingRef.current = false;
    }
  };

  const handleLogout = async () => {
    setSettingsOpen(false);
    clearStreamState();
    clearUserWebData();
    const reset = getWebSettings();
    setProgressMap({});
    setSettings(reset);
    setDailyUsage(getDailyUsage());
    setStudyStreak(getStudyStreak());
    setNotes([]);
    setBudgetDraft(String(reset.dailyBudgetMb));
    setActiveLectureId(null);
    setSelectedQualityState(null);
    setLectures([]);
    setAuthGateCode(null);
    setAuthGateMessage(null);
    latestProgressRef.current = null;
    if (supabase) await supabase.auth.signOut({ scope: 'local' });
    setSession(null);
    navigate('/', true);
  };

  const handleSelectLecture = (lecture: Lecture) => {
    if (lecture.variants.length === 0 || lecture.id === activeLecture?.id) return;
    flushLatestProgress();
    setActiveLectureId(lecture.id);
    setUrlError(null);
    setMediaUrl(null);
    setCaptionsUrl(null);
  };

  const handleSelectQuality = useCallback((nextQuality: QualityOption) => {
    if (!activeLecture) return;
    setMediaUrl(null);
    setUrlError(null);
    setSelectedQualityState({ lectureId: activeLecture.id, quality: nextQuality });
    if (nextQuality !== 'audio') setLastVideoQuality(nextQuality);
    if (latestProgressRef.current?.lectureId === activeLecture.id) {
      const updated: LectureProgress = { ...latestProgressRef.current.progress, lastQuality: nextQuality, updatedAt: new Date().toISOString() };
      latestProgressRef.current = { lectureId: activeLecture.id, progress: updated };
      persistProgressNow(activeLecture.id, updated);
    }
  }, [activeLecture, persistProgressNow]);

  const handleToggleAudioOnly = useCallback(() => {
    if (!activeLecture || !activeVariant) return;
    if (activeVariant.quality === 'audio') {
      const target = lastVideoQuality && activeLecture.variants.some((v) => v.quality === lastVideoQuality)
        ? lastVideoQuality : pickDefaultQuality(activeLecture.variants.filter((v) => v.quality !== 'audio'), preferredQuality);
      if (target) handleSelectQuality(target);
    } else if (activeLecture.variants.some((v) => v.quality === 'audio')) {
      handleSelectQuality('audio');
    }
  }, [activeLecture, activeVariant, handleSelectQuality, lastVideoQuality, preferredQuality]);

  const handleTimeUpdate = useCallback((time: number, duration: number, playbackRate: number) => {
    if (!activeLecture || !activeVariant) return;
    setCurrentTime(time);
    const progress: LectureProgress = {
      positionSeconds: Math.max(0, time),
      durationSeconds: Math.max(0, duration || activeLecture.durationSeconds),
      playbackRate,
      lastQuality: activeVariant.quality,
      updatedAt: new Date().toISOString(),
    };
    latestProgressRef.current = { lectureId: activeLecture.id, progress };
    if (Date.now() - lastSavedAtRef.current >= 2000) { persistProgressNow(activeLecture.id, progress); lastSavedAtRef.current = Date.now(); }
  }, [activeLecture, activeVariant, persistProgressNow]);

  const handleStreamBytes = useCallback((deltaBytes: number) => {
    setDailyUsage(addDailyStreamBytes(deltaBytes));
  }, []);

  const handlePlaybackStarted = useCallback(() => {
    setStudyStreak(recordStudyActivity());
  }, []);

  const handleQuickBookmark = useCallback((seconds: number) => {
    setSidebarOpen(true);
    setSidebarTab('notes');
    setPinnedNoteTime(seconds);
    window.setTimeout(() => noteInputRef.current?.focus(), 40);
  }, []);

  const handleSaveNote = (e?: FormEvent) => {
    e?.preventDefault();
    if (!activeLecture || !noteDraft.trim()) return;
    setNotes(saveBookmark(activeLecture.id, pinnedNoteTime ?? currentTime, noteDraft));
    setNoteDraft('');
    setPinnedNoteTime(null);
  };

  const handleExportNotes = () => {
    if (!activeLecture || notes.length === 0) return;
    const md = exportBookmarksMarkdown(activeLecture.title, notes);
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeLecture.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'lecture'}-notes.md`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const refreshActiveStream = useCallback(async () => {
    if (!accessToken || !activeLecture || !activeVariant || isSubscriptionBlocked) return false;
    return requestSignedStream(activeLecture, activeVariant.quality, accessToken, settings.demoUrlTtlSeconds);
  }, [accessToken, activeLecture, activeVariant, isSubscriptionBlocked, requestSignedStream, settings.demoUrlTtlSeconds]);

  const updateSettings = useCallback((patch: Partial<WebSettings>) => {
    setSettings((prev) => { const next = { ...prev, ...patch }; saveWebSettings(next); return next; });
  }, []);

  const handleRegisterSeek = useCallback((fn: ((seconds: number) => void) | null) => { seekFnRef.current = fn; }, []);

  // Lazy public routes
  if (route === '/') {
    return <Suspense fallback={<PageLoader />}><HomePage brandMark={<BrandMark />} isSignedIn={Boolean(session)} onNavigate={navigate} /></Suspense>;
  }
  if (route === '/educators') {
    return <Suspense fallback={<PageLoader />}><EducatorsPage brandMark={<BrandMark />} isSignedIn={Boolean(session)} onNavigate={navigate} /></Suspense>;
  }
  if (!authReady) return <PageLoader />;

  if (!isSupabaseConfigured || !session || route === '/login') {
    return (
      <Suspense fallback={<PageLoader />}>
        <LoginPage
          brandMark={<BrandMark />}
          mode={authMode}
          emailInput={emailInput}
          passwordInput={passwordInput}
          loginBusy={loginBusy}
          loginError={loginError}
          loginNotice={loginNotice}
          isSupabaseConfigured={isSupabaseConfigured}
          supabaseConfigError={supabaseConfigError}
          onModeChange={(m) => { setAuthMode(m); setLoginError(null); setLoginNotice(null); }}
          onEmailChange={setEmailInput}
          onPasswordChange={setPasswordInput}
          onSubmit={handleAuthSubmit}
          onNavigate={navigate}
        />
      </Suspense>
    );
  }

  const activeSaved = activeLecture ? progressMap[activeLecture.id] : undefined;
  const budgetBytes = settings.dailyBudgetMb * 1024 * 1024;
  const dailyRatio = budgetBytes > 0 ? Math.min(1, dailyUsage.usedBytes / budgetBytes) : 0;
  const dailyExceeded = dailyUsage.usedBytes > budgetBytes;
  const noteTargetSec = pinnedNoteTime ?? currentTime;

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="header-left">
          <a href="/" className="header-brand header-brand-link" onClick={(e) => { e.preventDefault(); navigate('/'); }}>
            <BrandMark /><span className="brand-name">RadiantLearn</span>
          </a>
          {activeLecture && <><span className="header-divider" aria-hidden="true" /><span className="header-lecture-title" title={activeLecture.title}>{activeLecture.title}</span></>}
        </div>

        <div className="header-right">
          {studyStreak.currentStreak >= 1 && (
            <span className="streak-pill tabular-nums hide-sm" title={`Longest streak: ${studyStreak.longestStreak} days`}>
              {studyStreak.currentStreak}-day streak
            </span>
          )}

          <button type="button" className={`btn btn--ghost${sidebarOpen ? ' btn--ghost-active' : ''}`} onClick={() => setSidebarOpen((o) => !o)} title={sidebarOpen ? 'Collapse sidebar' : 'Show sidebar'}>
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M15 3v18" /></svg>
            <span className="hide-xs">{sidebarOpen ? 'Hide panel' : 'Panel'}</span>
          </button>

          <div className="settings-wrap" ref={settingsPanelRef}>
            <button type="button" className={`btn btn--ghost${settingsOpen ? ' btn--ghost-active' : ''}`} onClick={() => setSettingsOpen((o) => !o)} aria-expanded={settingsOpen} aria-haspopup="dialog">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" /></svg>
              <span className="hide-xs">Settings</span>
            </button>

            {settingsOpen && (
              <div className="popover" role="dialog" aria-label="Classroom settings">
                <div className="popover-header"><h3>Settings</h3><span className="popover-email">{userEmail}</span></div>

                <div className="popover-grid">
                  <label className="popover-row popover-row--column">
                    <span className="popover-label">Default Wi-Fi quality</span>
                    <select className="control-select" value={settings.defaultWifiQuality} onChange={(e) => updateSettings({ defaultWifiQuality: e.target.value as QualityOption })}>
                      {QUALITY_ORDER.map((q) => <option key={q} value={q}>{formatQualityLabel(q)}</option>)}
                    </select>
                  </label>
                  <label className="popover-row popover-row--column">
                    <span className="popover-label">Default Cellular quality</span>
                    <select className="control-select" value={settings.defaultCellularQuality} onChange={(e) => updateSettings({ defaultCellularQuality: e.target.value as QualityOption })}>
                      {QUALITY_ORDER.map((q) => <option key={q} value={q}>{formatQualityLabel(q)}</option>)}
                    </select>
                  </label>
                </div>

                <label className="popover-row popover-row--column">
                  <span className="popover-label">Daily streaming data budget (MB)</span>
                  <input
                    type="number" min={50} step={50} className="input input--sm tabular-nums" value={budgetDraft}
                    onChange={(e) => { setBudgetDraft(e.target.value); const v = Number(e.target.value); if (Number.isFinite(v) && v >= 50) updateSettings({ dailyBudgetMb: Math.round(v) }); }}
                    onBlur={() => { const v = Number(budgetDraft); const c = Number.isFinite(v) && v >= 50 ? Math.round(v) : settings.dailyBudgetMb; setBudgetDraft(String(c)); updateSettings({ dailyBudgetMb: c }); }}
                  />
                </label>

                <label className="popover-row switch-row">
                  <span><span className="popover-label">Show daily data bar</span><span className="popover-help">Display today’s streaming total above the player</span></span>
                  <input type="checkbox" className="switch-input" checked={settings.showDailyDataBar} onChange={(e) => updateSettings({ showDailyDataBar: e.target.checked })} />
                </label>

                <details className="popover-details">
                  <summary>Developer Options</summary>
                  <div className="popover-details-body">
                    <label className="popover-row switch-row">
                      <span><span className="popover-label">30s URL TTL</span><span className="popover-help">Test mid-stream expiry recovery</span></span>
                      <input type="checkbox" className="switch-input" checked={settings.demoUrlTtlSeconds === 30} onChange={(e) => updateSettings({ demoUrlTtlSeconds: e.target.checked ? 30 : null })} />
                    </label>
                    <label className="popover-row switch-row">
                      <span><span className="popover-label">Simulate Expired Subscription</span><span className="popover-help">Preview the expired access banner locally</span></span>
                      <input type="checkbox" className="switch-input" checked={settings.demoSubscriptionExpired} onChange={(e) => { if (e.target.checked) flushLatestProgress(); updateSettings({ demoSubscriptionExpired: e.target.checked }); }} />
                    </label>
                    <p className="popover-note">Desktop browsers cannot block OS-level screenshots or screen recorders. RadiantLearn traces leaks with a moving viewer watermark and short-lived signed URLs.</p>
                  </div>
                </details>
              </div>
            )}
          </div>

          <span className="user-email hide-sm" title={userEmail}>{userEmail}</span>
          <button type="button" className="btn btn--ghost" onClick={handleLogout}>Log out</button>
        </div>
      </header>

      {settings.showDailyDataBar && (
        <div className={`data-bar${dailyExceeded ? ' data-bar--warn' : ''}`} role="status" aria-live="polite">
          <div className="data-bar-inner">
            <span className="tabular-nums">
              Today&apos;s streaming: <strong>{formatBytes(dailyUsage.usedBytes)}</strong> / {formatBytes(budgetBytes)}
            </span>
            <div className="data-bar-track" aria-hidden="true">
              <div className="data-bar-fill" style={{ width: `${dailyRatio * 100}%` }} />
            </div>
          </div>
        </div>
      )}

      {isSubscriptionBlocked && (
        <div className="gate-banner gate-banner--danger" role="alert">
          <div className="gate-banner-copy">
            <strong>SUBSCRIPTION_EXPIRED</strong>
            <span>{isDemoExpired ? 'Simulated subscription expiry is enabled. Disable it in Developer Options to resume playback.' : (authGateMessage ?? 'Your subscription has expired. Renew your account to keep watching.')}</span>
          </div>
          <div className="gate-banner-actions">
            {isDemoExpired
              ? <button type="button" className="btn btn--primary btn--sm" onClick={() => updateSettings({ demoSubscriptionExpired: false })}>Disable simulation</button>
              : <button type="button" className="btn btn--primary btn--sm" onClick={() => accessToken && void loadCourseCatalog(accessToken, false)}>Recheck access</button>}
            <button type="button" className="btn btn--ghost btn--sm" onClick={handleLogout}>Sign out</button>
          </div>
        </div>
      )}

      {!isSubscriptionBlocked && isSessionConflict && (
        <div className="gate-banner gate-banner--warn" role="alert">
          <div className="gate-banner-copy">
            <strong>SESSION_ACTIVE_ELSEWHERE</strong>
            <span>{authGateMessage ?? 'Your account is currently active on another device or browser.'}</span>
          </div>
          <div className="gate-banner-actions">
            <button type="button" className="btn btn--primary btn--sm" onClick={() => accessToken && void loadCourseCatalog(accessToken, true)}>Use this browser instead</button>
            <button type="button" className="btn btn--ghost btn--sm" onClick={handleLogout}>Sign out</button>
          </div>
        </div>
      )}

      <main className={`classroom${sidebarOpen ? '' : ' classroom--expanded'}`}>
        <div className="classroom-main">
          {lecturesLoading && lectures.length === 0 ? (
            <div className="stage-placeholder"><span className="spinner" aria-hidden="true" /><p>Loading course lectures…</p></div>
          ) : lecturesError && lectures.length === 0 ? (
            <div className="stage-placeholder">
              <p className="stage-overlay-title">Unable to load lectures</p>
              <p className="stage-overlay-text">{lecturesError}</p>
              <button type="button" className="btn btn--primary" onClick={() => accessToken && void loadCourseCatalog(accessToken, false)}>Retry</button>
            </div>
          ) : activeLecture && activeVariant ? (
            <>
              <VideoStage
                lecture={activeLecture} variant={activeVariant} quality={activeVariant.quality}
                mediaUrl={isSubscriptionBlocked || isSessionConflict ? null : mediaUrl}
                isLoadingUrl={urlLoading} urlError={urlError} blockedMessage={blockedMessage}
                initialPosition={activeSaved?.positionSeconds ?? 0} initialPlaybackRate={activeSaved?.playbackRate ?? 1}
                captionsEnabled={captionsEnabled && Boolean(activeLecture.hasCaptions)} hasCaptions={Boolean(activeLecture.hasCaptions)}
                activeCue={activeCue} userEmail={userEmail} dailyBudgetMb={settings.dailyBudgetMb}
                expiresAt={mediaExpiresAt} demoTtlActive={settings.demoUrlTtlSeconds !== null}
                onSelectQuality={handleSelectQuality} onToggleAudioOnly={handleToggleAudioOnly}
                onToggleCaptions={() => setCaptionsEnabled((on) => !on)} onTimeUpdate={handleTimeUpdate}
                onStreamBytes={handleStreamBytes} onPlaybackStarted={handlePlaybackStarted}
                onQuickBookmark={handleQuickBookmark} onRetryUrl={refreshActiveStream} onRegisterSeek={handleRegisterSeek}
              />

              <section className="lecture-details">
                <div className="lecture-details-top">
                  <div>
                    <h1 className="lecture-title">{activeLecture.title}</h1>
                    <div className="lecture-meta tabular-nums">
                      <span>{formatDuration(activeLecture.durationSeconds)}</span>
                      <span className="meta-dot">•</span>
                      <span>{activeLecture.variants.length} {activeLecture.variants.length === 1 ? 'quality' : 'qualities'}</span>
                      {activeLecture.hasCaptions && <><span className="meta-dot">•</span><span className="pill pill--muted">CC</span></>}
                    </div>
                  </div>
                  <div className="lecture-nav">
                    <button type="button" className="btn btn--surface btn--sm" disabled={!prevLecture} onClick={() => prevLecture && handleSelectLecture(prevLecture)}>Previous</button>
                    <button type="button" className="btn btn--surface btn--sm" disabled={!nextLecture} onClick={() => nextLecture && handleSelectLecture(nextLecture)}>Next</button>
                  </div>
                </div>
                {activeLecture.description && <p className="lecture-description">{activeLecture.description}</p>}
                <div className="shortcuts-strip" aria-label="Keyboard shortcuts">
                  <span><kbd>Space</kbd> / <kbd>K</kbd> Play</span>
                  <span><kbd>J</kbd> / <kbd>L</kbd> or <kbd>←</kbd> <kbd>→</kbd> ±10s</span>
                  <span><kbd>M</kbd> Mute</span>
                  <span><kbd>F</kbd> Fullscreen</span>
                  {activeLecture.hasCaptions && <span><kbd>C</kbd> Captions</span>}
                  <span><kbd>B</kbd> Note</span>
                </div>
              </section>
            </>
          ) : (
            <div className="stage-placeholder">
              <p className="stage-overlay-title">No playable lectures yet</p>
              <p className="stage-overlay-text">Upcoming lessons appear in the Lectures panel as soon as they are published.</p>
            </div>
          )}
        </div>

        {sidebarOpen && (
          <aside className="sidebar" aria-label="Course sidebar">
            <div className="sidebar-tabs sidebar-tabs--3" role="tablist">
              <button type="button" role="tab" aria-selected={sidebarTab === 'lectures'} className={`sidebar-tab${sidebarTab === 'lectures' ? ' sidebar-tab--active' : ''}`} onClick={() => setSidebarTab('lectures')}>
                Lectures <span className="tab-count tabular-nums">{lectures.length}</span>
              </button>
              <button type="button" role="tab" aria-selected={sidebarTab === 'transcript'} className={`sidebar-tab${sidebarTab === 'transcript' ? ' sidebar-tab--active' : ''}`} onClick={() => setSidebarTab('transcript')}>
                Transcript {cues.length > 0 && <span className="tab-count tabular-nums">{cues.length}</span>}
              </button>
              <button type="button" role="tab" aria-selected={sidebarTab === 'notes'} className={`sidebar-tab${sidebarTab === 'notes' ? ' sidebar-tab--active' : ''}`} onClick={() => setSidebarTab('notes')}>
                Notes {notes.length > 0 && <span className="tab-count tabular-nums">{notes.length}</span>}
              </button>
            </div>

            {sidebarTab === 'lectures' ? (
              <div className="sidebar-body" role="tabpanel">
                {continueWatching && (
                  <div className="continue-card">
                    <div className="continue-head">
                      <span className="continue-label">Continue Watching</span>
                      <span className="continue-time tabular-nums">{formatDuration(continueWatching.progress.positionSeconds)}</span>
                    </div>
                    <p className="continue-title">{continueWatching.lecture.title}</p>
                    <div className="progress-track" aria-hidden="true">
                      <div className="progress-fill" style={{ width: `${continueWatching.ratio * 100}%` }} />
                    </div>
                    <button
                      type="button"
                      className="btn btn--primary btn--sm continue-btn"
                      onClick={() => {
                        if (activeLecture?.id === continueWatching.lecture.id) seekFnRef.current?.(continueWatching.progress.positionSeconds);
                        else handleSelectLecture(continueWatching.lecture);
                      }}
                    >
                      Resume
                    </button>
                  </div>
                )}

                {lectures.length === 0 ? <div className="sidebar-empty"><p>No lectures available.</p></div> : (
                  <ul className="lecture-list">
                    {lectures.map((lecture, idx) => {
                      const playable = lecture.variants.length > 0;
                      const saved = progressMap[lecture.id];
                      const dur = saved?.durationSeconds && saved.durationSeconds > 0 ? saved.durationSeconds : lecture.durationSeconds;
                      const ratio = saved && dur > 0 ? Math.min(1, Math.max(0, saved.positionSeconds / dur)) : 0;
                      const watched = playable && ratio >= 0.95;

                      const rowQuality = playable
                        ? (lecture.id === activeLecture?.id && activeVariant
                            ? activeVariant.quality
                            : (saved && lecture.variants.some((v) => v.quality === saved.lastQuality)
                                ? saved.lastQuality
                                : pickDefaultQuality(lecture.variants, preferredQuality)))
                        : null;
                      const rowVariant = rowQuality ? lecture.variants.find((v) => v.quality === rowQuality) ?? lecture.variants[0] : null;

                      return (
                        <li key={lecture.id}>
                          {!playable ? (
                            <div className="lecture-item lecture-item--disabled" aria-disabled="true">
                              <div className="lecture-index tabular-nums">{idx + 1}</div>
                              <div className="lecture-item-body">
                                <div className="lecture-item-title-row">
                                  <span className="lecture-item-title">{lecture.title}</span>
                                  <span className="pill pill--muted">Coming soon</span>
                                </div>
                                <p className="lecture-item-desc">Upcoming lecture — releasing soon</p>
                              </div>
                            </div>
                          ) : (
                            <button type="button" className={`lecture-item${activeLecture?.id === lecture.id ? ' lecture-item--active' : ''}`} onClick={() => handleSelectLecture(lecture)}>
                              <div className={`lecture-index tabular-nums${watched ? ' lecture-index--done' : ''}`} aria-label={watched ? 'Completed' : `Lecture ${idx + 1}`}>
                                {watched ? <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg> : idx + 1}
                              </div>
                              <div className="lecture-item-body">
                                <span className="lecture-item-title">{lecture.title}</span>
                                <div className="lecture-item-meta tabular-nums">
                                  <span>{formatDuration(lecture.durationSeconds)}</span>
                                  {rowVariant?.quality === 'audio' && <span className="pill pill--tiny">Audio-Only</span>}
                                  {lecture.hasCaptions && <span className="pill pill--tiny">CC</span>}
                                </div>
                                {ratio > 0 && <div className="progress-track" aria-hidden="true"><div className="progress-fill" style={{ width: `${ratio * 100}%` }} /></div>}
                              </div>
                              {rowVariant && (
                                <div className="lecture-item-right tabular-nums">
                                  <span className="lecture-item-size">{formatBytes(rowVariant.sizeBytes)}</span>
                                  <span className="lecture-item-q">{formatQualityLabel(rowVariant.quality)}</span>
                                </div>
                              )}
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            ) : sidebarTab === 'transcript' ? (
              <div className="sidebar-body sidebar-body--transcript" role="tabpanel">
                {!activeLecture?.hasCaptions ? (
                  <div className="sidebar-empty"><p>No transcript available for this lecture.</p></div>
                ) : (
                  <>
                    <div className="transcript-search-wrap">
                      <input type="search" className="input input--sm" placeholder="Search transcript…" value={transcriptQuery} onChange={(e) => setTranscriptQuery(e.target.value)} aria-label="Search transcript cues" />
                      {transcriptQuery.trim() && <button type="button" className="transcript-clear" onClick={() => setTranscriptQuery('')} aria-label="Clear search">Clear</button>}
                    </div>
                    {transcriptLoading ? (
                      <div className="sidebar-empty"><span className="spinner" aria-hidden="true" /><p>Loading transcript…</p></div>
                    ) : transcriptError ? (
                      <div className="sidebar-empty">
                        <p>{transcriptError}</p>
                        <button type="button" className="btn btn--surface btn--sm" onClick={() => { captionsRetriedForUrlRef.current = null; void refreshActiveStream(); }}>Retry transcript</button>
                      </div>
                    ) : filteredCues.length === 0 ? (
                      <div className="sidebar-empty"><p>{cues.length === 0 ? 'Transcript file has no readable cues.' : 'No cues match your search.'}</p></div>
                    ) : (
                      <div className="transcript-list" ref={transcriptListRef}>
                        {filteredCues.map((cue) => {
                          const current = activeCue?.id === cue.id && activeCue?.start === cue.start;
                          return (
                            <button key={`${cue.id}-${cue.start}`} ref={current ? activeCueElRef : null} type="button" className={`cue-item${current ? ' cue-item--active' : ''}`} onClick={() => seekFnRef.current?.(cue.start)}>
                              <span className="cue-time tabular-nums">{formatDuration(cue.start)}</span>
                              <span className="cue-text">{cue.text}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </>
                )}
              </div>
            ) : (
              <div className="sidebar-body sidebar-body--transcript" role="tabpanel">
                <form className="notes-composer" onSubmit={handleSaveNote}>
                  <div className="notes-composer-head">
                    <span className="pill pill--accent tabular-nums">At {formatDuration(noteTargetSec)}</span>
                    {pinnedNoteTime !== null && (
                      <button type="button" className="notes-link-btn" onClick={() => setPinnedNoteTime(null)}>Use current time</button>
                    )}
                    {notes.length > 0 && (
                      <button type="button" className="notes-link-btn notes-export-btn" onClick={handleExportNotes}>Export .md</button>
                    )}
                  </div>
                  <textarea
                    ref={noteInputRef}
                    rows={2}
                    className="input input--sm notes-textarea"
                    placeholder="Write a note at this timestamp… (Enter to save)"
                    value={noteDraft}
                    onChange={(e) => setNoteDraft(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSaveNote(); } }}
                    disabled={!activeLecture}
                  />
                  <button type="submit" className="btn btn--primary btn--sm" disabled={!activeLecture || !noteDraft.trim()}>
                    Save note
                  </button>
                </form>

                {notes.length === 0 ? (
                  <div className="sidebar-empty"><p>No notes yet for this lecture. Press B during playback to pin one.</p></div>
                ) : (
                  <div className="transcript-list">
                    {notes.map((note) => (
                      <div key={note.id} className="note-item">
                        <button type="button" className="note-jump" onClick={() => seekFnRef.current?.(note.timestampSeconds)}>
                          <span className="cue-time tabular-nums">{formatDuration(note.timestampSeconds)}</span>
                          <span className="cue-text">{note.text}</span>
                        </button>
                        <button
                          type="button"
                          className="note-del"
                          onClick={() => activeLecture && setNotes(deleteBookmark(activeLecture.id, note.id))}
                          aria-label="Delete note"
                          title="Delete note"
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </aside>
        )}
      </main>
    </div>
  );
}
