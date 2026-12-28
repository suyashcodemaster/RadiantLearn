import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { QualityOption } from '../../shared/contracts';
import { QUALITY_LABELS, formatBytes, formatDuration } from './lib';
import './home.css';

interface HomePageProps {
  brandMark: ReactNode;
  emailInput: string;
  passwordInput: string;
  loginBusy: boolean;
  loginError: string | null;
  isSupabaseConfigured: boolean;
  supabaseConfigError: string | null;
  onEmailChange: (value: string) => void;
  onPasswordChange: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}

interface PreviewVariant { quality: QualityOption; sizeBytes: number }
interface CurriculumItem {
  id: string;
  code: string;
  title: string;
  durationSeconds: number;
  status: 'available' | 'pending';
  qualities: string;
  description: string;
}

const PREVIEW_VARIANTS: readonly PreviewVariant[] = [
  { quality: 'audio', sizeBytes: 117_299_112 },
  { quality: '360p', sizeBytes: 173_137_367 },
  { quality: '480p', sizeBytes: 211_173_372 },
  { quality: '720p', sizeBytes: 260_471_331 },
  { quality: '1080p', sizeBytes: 681_006_560 },
];
const SAMPLE_USED_MB = 1050;
const DAILY_BUDGET_MB = 1500;
const SAMPLE_USED_BYTES = SAMPLE_USED_MB * 1024 * 1024;
const DAILY_BUDGET_BYTES = DAILY_BUDGET_MB * 1024 * 1024;

const SPECS = [
  { value: '480p / 720p', label: 'Cellular / Wi-Fi defaults', detail: 'Reads connection type automatically' },
  { value: '300s', label: 'Presigned R2 URL TTL', detail: 'Demo override clamped 15–3600s' },
  { value: '10 Days', label: 'HMAC-SHA256 offline lease', detail: 'Signed with serverTime tamper check' },
  { value: '95%', label: 'Storage Saver prompt', detail: 'Offers cleanup after finishing a lecture' },
] as const;

const FEATURES = [
  {
    title: 'Private R2 Streaming & Range Resume',
    body: 'Signed GetObject URLs support HTTP Range requests for scrubbing and .part byte-offset downloads that resume across dropped connections.',
    icon: <path d="M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />,
  },
  {
    title: 'Synced Clickable .srt Transcripts',
    body: 'Optional CC overlay and searchable transcript panel auto-highlight the active cue, jump on click, and silently refresh expired caption URLs once.',
    icon: <path d="M4 6h16M4 12h10M4 18h14" />,
  },
  {
    title: 'App-Level Content Protection',
    body: 'Android FLAG_SECURE, iOS recording blackout veil, a 15-second moving viewer watermark, nodownload video attributes, and local-wipe logout.',
    icon: <path d="M12 3 5 6v6c0 4.5 3 8 7 9 4-1 7-4.5 7-9V6l-7-3Z" />,
  },
  {
    title: 'Audio-Only Low-Data Mode',
    body: 'Switch seamlessly between video and Audio-Only while keeping your exact timestamp and playback speed—built for commutes and tight cellular caps.',
    icon: <path d="M9 18V5l12-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm12-2a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z" />,
  },
  {
    title: 'Smart 5-Second Rewind',
    body: 'Returning after an interruption or more than 5 minutes away steps playback back 5 seconds so you regain context without auto-resuming native pauses.',
    icon: <path d="M3 12a9 9 0 1 0 3-6.7L3 8m0-5v5h5m4-1v5l3 2" />,
  },
  {
    title: 'Single-Active-Session Gate',
    body: 'Race-safe active_device_id enforcement deters casual account sharing while letting legitimate learners explicitly claim a new browser or phone.',
    icon: <path d="M12 11V7a4 4 0 0 0-8 0v4m1 0h10a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z" />,
  },
] as const;

const CURRICULUM: readonly CurriculumItem[] = [
  { id: 'intro', code: 'Intro', title: 'This is CS50x', durationSeconds: 120, status: 'available', qualities: '5 qualities + CC', description: 'Course orientation overview hosted in all 5 qualities (Audio-Only through 1080p) with synced .srt captions.' },
  { id: 'l0', code: 'L0', title: 'Scratch', durationSeconds: 7136, status: 'available', qualities: '5 qualities + CC', description: 'Binary, ASCII, Unicode, algorithms, pseudocode, and visual programming in Scratch. Uses real byte sizes shown in the hero preview.' },
  { id: 'l1', code: 'L1', title: 'C', durationSeconds: 9240, status: 'available', qualities: '5 qualities + CC', description: 'Compilers, types, conditionals, loops, functions, and integer overflow in C across all 5 qualities with captions.' },
  { id: 'l2', code: 'L2', title: 'Arrays', durationSeconds: 7800, status: 'available', qualities: '5 qualities + CC', description: 'Preprocessing, compiling, assembling, linking, debugging, arrays, strings, and command-line arguments.' },
  { id: 'l3', code: 'L3', title: 'Algorithms', durationSeconds: 7560, status: 'available', qualities: '5 qualities + CC', description: 'Linear and binary search, big-O notation, selection/bubble/merge sort, and recursion.' },
  { id: 'l4', code: 'L4', title: 'Memory', durationSeconds: 8340, status: 'available', qualities: '5 qualities + CC', description: 'Hexadecimal, pointers, dynamic allocation, Valgrind, call stacks, and file I/O.' },
  { id: 'l5', code: 'L5', title: 'Data Structures', durationSeconds: 7380, status: 'available', qualities: '5 qualities + CC', description: 'Queues, stacks, linked lists, trees, hash tables, and tries across all 5 qualities + CC.' },
  { id: 'l6', code: 'L6', title: 'Python', durationSeconds: 7560, status: 'available', qualities: '4 qualities + CC (1080p pending)', description: 'Python syntax, libraries, exceptions, and OOP. Intentionally omits 1080p to stay within Cloudflare R2’s 10 GB decimal free tier (9.48 GB used).' },
  { id: 'l7', code: 'L7', title: 'SQL', durationSeconds: 10500, status: 'pending', qualities: 'Coming soon', description: 'Relational databases, queries, joins, and indexes. Kept as a disabled placeholder due to Cloudflare R2’s 10 GB decimal free-tier cap (9.48 GB currently used).' },
  { id: 'l8', code: 'L8', title: 'HTML, CSS, JavaScript', durationSeconds: 11640, status: 'pending', qualities: 'Coming soon', description: 'HTTP, semantic markup, responsive styling, DOM events, and browser interactivity. Placeholder under the 10 GB R2 free-tier cap.' },
  { id: 'l9', code: 'L9', title: 'Flask', durationSeconds: 9420, status: 'pending', qualities: 'Coming soon', description: 'Server-side routing, templates, forms, sessions, and full-stack web apps. Placeholder under the 10 GB R2 free-tier cap.' },
  { id: 'l10', code: 'L10', title: 'The End', durationSeconds: 3420, status: 'pending', qualities: 'Coming soon', description: 'Course wrap-up, final project guidance, and next steps. Placeholder under the 10 GB R2 free-tier cap.' },
  { id: 'ai', code: 'AI', title: 'Artificial Intelligence', durationSeconds: 3361, status: 'pending', qualities: 'Coming soon', description: 'Prompting, LLMs, and practical AI tooling concepts. Placeholder under the 10 GB R2 free-tier cap.' },
];

const STEPS = [
  { num: '01', title: 'Supabase Auth & Session Claim', body: 'Sign in with a Supabase JWT and device ID. The API checks subscription status and expiry, then enforces a single active session (claimable via x-claim-session: true).' },
  { num: '02', title: 'Vercel + Short-Lived R2 Signing', body: 'Serverless routes verify your profile server-side and presign private Cloudflare R2 media + .srt caption URLs (300s default TTL) without exposing raw object keys.' },
  { num: '03', title: 'Adaptive Playback & Offline Lease', body: 'Clients default to 480p cellular / 720p Wi-Fi, recover silently from 401/403 expiry, and cache HMAC-SHA256 10-day offline leases with serverTime clock checks.' },
] as const;

const MATRIX = [
  { feature: 'Streaming & quality picker', android: 'All 5 qualities + exact MB/GB', ios: 'All 5 qualities + exact MB/GB', web: 'All 5 qualities + exact MB/GB' },
  { feature: 'Resumable offline downloads', android: '.part Range + Wi-Fi-only guard', ios: '.part Range (native build)', web: 'Streaming only (no disk cache)' },
  { feature: 'Background / shortcuts', android: 'Lock-screen & Now Playing controls', ios: 'Lock-screen (native build)', web: 'Space/K, J/L, M, F, C shortcuts' },
  { feature: 'Screen-capture protection', android: 'FLAG_SECURE blocks screenshots', ios: 'Recording blackout; no still block', web: 'Watermark only (no OS block)' },
  { feature: 'Watermark & session gate', android: '15s moving + single device', ios: '15s moving + single device', web: '15s moving + single browser' },
] as const;

const formatClock = () => {
  const d = new Date();
  return `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
};

export function HomePage({
  brandMark, emailInput, passwordInput, loginBusy, loginError,
  isSupabaseConfigured, supabaseConfigError, onEmailChange, onPasswordChange, onSubmit,
}: HomePageProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [scrollProgress, setScrollProgress] = useState(0);
  const [network, setNetwork] = useState<'cellular' | 'wifi'>('cellular');
  const [previewQuality, setPreviewQuality] = useState<QualityOption>('480p');
  const [watermarkPos, setWatermarkPos] = useState(() => ({ top: 22, left: 14, clock: formatClock() }));
  const [filter, setFilter] = useState<'all' | 'available' | 'pending'>('all');
  const [openId, setOpenId] = useState<string | null>('l0');

  const activeVariant = PREVIEW_VARIANTS.find((v) => v.quality === previewQuality) ?? PREVIEW_VARIANTS[2];
  const recommendedQuality: QualityOption = network === 'cellular' ? '480p' : '720p';
  const projectedBytes = SAMPLE_USED_BYTES + activeVariant.sizeBytes;
  const exceedsBudget = projectedBytes > DAILY_BUDGET_BYTES;

  const filteredCurriculum = useMemo(
    () => (filter === 'all' ? CURRICULUM : CURRICULUM.filter((item) => item.status === filter)),
    [filter]
  );

  // Scroll hairline progress bar
  useEffect(() => {
    const onScroll = () => {
      const max = document.documentElement.scrollHeight - window.innerHeight;
      setScrollProgress(max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0);
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
    return () => { window.removeEventListener('scroll', onScroll); window.removeEventListener('resize', onScroll); };
  }, []);

  // Drift preview watermark inside hero mockup
  useEffect(() => {
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced) return;
    const id = window.setInterval(() => {
      setWatermarkPos({
        top: Math.round(14 + Math.random() * 44),
        left: Math.round(8 + Math.random() * 38),
        clock: formatClock(),
      });
    }, 4500);
    return () => window.clearInterval(id);
  }, []);

  // Staggered IntersectionObserver reveal for below-the-fold sections
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const nodes = Array.from(root.querySelectorAll<HTMLElement>('.hm-reveal'));
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced || typeof IntersectionObserver === 'undefined') {
      nodes.forEach((n) => n.classList.add('is-visible'));
      return;
    }
    const obs = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        entry.target.classList.add('is-visible');
        obs.unobserve(entry.target);
      });
    }, { threshold: 0.08, rootMargin: '0px 0px -30px 0px' });
    nodes.forEach((n) => obs.observe(n));
    return () => obs.disconnect();
  }, []);

  const selectNetwork = (next: 'cellular' | 'wifi') => {
    setNetwork(next);
    setPreviewQuality(next === 'cellular' ? '480p' : '720p');
  };

  const scrollToSignin = () => {
    document.getElementById('signin')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    window.setTimeout(() => document.getElementById('signin-email')?.focus({ preventScroll: true }), 420);
  };

  return (
    <div className="hm-page" ref={rootRef}>
      <header className="hm-nav">
        <div className="hm-progress" style={{ transform: `scaleX(${scrollProgress})` }} aria-hidden="true" />
        <div className="hm-nav-inner">
          <a href="#top" className="hm-brand">{brandMark}<span>RadiantLearn</span></a>
          <nav className="hm-links" aria-label="Primary">
            <a href="#features">Features</a>
            <a href="#curriculum">Curriculum</a>
            <a href="#architecture">Architecture</a>
            <a href="#platforms">Platforms</a>
          </nav>
          <button type="button" className="btn btn--primary btn--sm" onClick={scrollToSignin}>Sign In</button>
        </div>
      </header>

      <main id="top">
        {/* Hero */}
        <section className="hm-hero">
          <div className="hm-hero-bg" aria-hidden="true" />
          <div className="hm-container hm-hero-grid">
            <div className="hm-hero-copy">
              <span className="hm-badge"><span className="hm-dot" />Android APK &amp; Web • CS50x Demo</span>
              <h1 className="hm-h1">Built for real courses and real mobile data plans.</h1>
              <p className="hm-lead">
                Stream or download gated lectures with exact MB/GB costs, synced transcripts, resumable offline leases, and app-level content protection.
              </p>
              <div className="hm-hero-actions">
                <button type="button" className="btn btn--primary" onClick={scrollToSignin}>Sign In to Classroom</button>
                <a href="#curriculum" className="btn btn--surface hm-link-btn">Explore Curriculum</a>
              </div>
              <p className="hm-footnote">9.48 GB decimal hosted on Cloudflare R2 free tier • MIT open source</p>
            </div>

            <div className="hm-preview" aria-label="Interactive Lecture 0 quality preview">
              <div className="hm-preview-bar">
                <div className="hm-win-dots" aria-hidden="true"><span /><span /><span /></div>
                <span className="hm-preview-title">Lecture 0 — Scratch</span>
                <span className="pill pill--muted tabular-nums">1:58:56</span>
              </div>

              <div className={`hm-preview-stage${previewQuality === 'audio' ? ' hm-preview-stage--audio' : ''}`}>
                {previewQuality === 'audio' ? (
                  <div className="hm-eq" aria-hidden="true"><span /><span /><span /><span /><span /><span /><span /></div>
                ) : (
                  <svg className="hm-wireframe" viewBox="0 0 360 150" aria-hidden="true">
                    <rect x="24" y="20" width="118" height="22" rx="6" fill="rgba(99,102,241,0.28)" stroke="rgba(129,140,248,0.5)" />
                    <rect x="38" y="50" width="146" height="22" rx="6" fill="rgba(56,189,248,0.18)" stroke="rgba(56,189,248,0.45)" />
                    <rect x="38" y="80" width="112" height="22" rx="6" fill="rgba(99,102,241,0.22)" stroke="rgba(129,140,248,0.38)" />
                    <rect x="218" y="26" width="118" height="82" rx="8" fill="rgba(15,23,42,0.8)" stroke="rgba(45,60,86,0.9)" />
                    <path d="M236 86l24-28 22 18 20-26 18 36" fill="none" stroke="rgba(56,189,248,0.75)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                )}

                <span className="hm-watermark" style={{ top: `${watermarkPos.top}%`, left: `${watermarkPos.left}%` }} aria-hidden="true">
                  student@demo.local • {watermarkPos.clock}
                </span>

                <div className="hm-preview-caption tabular-nums">
                  <span className="pill pill--tiny">CC</span>
                  <span>00:14:22 — Inputs, outputs, and binary representation.</span>
                </div>
                <div className="hm-playhead" aria-hidden="true"><span /></div>
              </div>

              <div className="hm-preview-controls">
                <div className="hm-preview-row">
                  <div className="hm-seg" role="group" aria-label="Network type">
                    <button type="button" className={network === 'cellular' ? 'is-active' : ''} onClick={() => selectNetwork('cellular')}>Cellular</button>
                    <button type="button" className={network === 'wifi' ? 'is-active' : ''} onClick={() => selectNetwork('wifi')}>Wi-Fi</button>
                  </div>
                  <span className="hm-preview-size tabular-nums">
                    {QUALITY_LABELS[previewQuality]} · <strong>{formatBytes(activeVariant.sizeBytes)}</strong>
                  </span>
                </div>

                <div className="hm-q-pills" role="group" aria-label="Preview stream quality">
                  {PREVIEW_VARIANTS.map((v) => {
                    const isDef = v.quality === recommendedQuality;
                    return (
                      <button
                        key={v.quality}
                        type="button"
                        className={`hm-q-pill tabular-nums${previewQuality === v.quality ? ' is-active' : ''}`}
                        onClick={() => setPreviewQuality(v.quality)}
                      >
                        <span>{v.quality === 'audio' ? 'Audio' : v.quality}{isDef ? ' *' : ''}</span>
                        <small>{formatBytes(v.sizeBytes)}</small>
                      </button>
                    );
                  })}
                </div>

                <div className={`hm-budget-note tabular-nums${exceedsBudget ? ' is-warn' : ''}`} role="status">
                  {exceedsBudget
                    ? `Sample day: ${formatBytes(SAMPLE_USED_BYTES)} used + ${formatBytes(activeVariant.sizeBytes)} = ${formatBytes(projectedBytes)} (exceeds ${formatBytes(DAILY_BUDGET_BYTES)} cap; warning only, never blocked).`
                    : `Sample day: ${formatBytes(SAMPLE_USED_BYTES)} used + ${formatBytes(activeVariant.sizeBytes)} = ${formatBytes(projectedBytes)} of ${formatBytes(DAILY_BUDGET_BYTES)} budget. (* = ${network} default)`}
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Real Specs Strip */}
        <section className="hm-container hm-section-tight" aria-label="Engineering specifications">
          <div className="hm-specs">
            {SPECS.map((s, idx) => (
              <div key={s.value} className="hm-spec-card hm-reveal" style={{ transitionDelay: `${idx * 55}ms` }}>
                <span className="hm-spec-value tabular-nums">{s.value}</span>
                <span className="hm-spec-label">{s.label}</span>
                <span className="hm-spec-detail">{s.detail}</span>
              </div>
            ))}
          </div>
        </section>

        {/* Features Bento */}
        <section id="features" className="hm-container hm-section">
          <div className="hm-heading hm-reveal">
            <span className="hm-eyebrow">Engineering Features</span>
            <h2>Everything required for gated video courses—nothing bolted on.</h2>
          </div>
          <div className="hm-bento">
            {FEATURES.map((f, idx) => (
              <article key={f.title} className="hm-feature hm-reveal" style={{ transitionDelay: `${idx * 50}ms` }}>
                <div className="hm-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">{f.icon}</svg>
                </div>
                <h3>{f.title}</h3>
                <p>{f.body}</p>
              </article>
            ))}
          </div>
        </section>

        {/* Interactive CS50x Curriculum */}
        <section id="curriculum" className="hm-container hm-section">
          <div className="hm-curr-head hm-reveal">
            <div className="hm-heading">
              <span className="hm-eyebrow">Demo Syllabus</span>
              <h2>CS50x Curriculum</h2>
              <p className="hm-sub">13 real CS50x lectures hosted on a 10 GB decimal Cloudflare R2 free tier (9.48 GB used). Durations reflect the CS50x syllabus.</p>
            </div>
            <div className="hm-seg" role="tablist" aria-label="Filter curriculum">
              <button type="button" role="tab" aria-selected={filter === 'all'} className={filter === 'all' ? 'is-active' : ''} onClick={() => setFilter('all')}>All (13)</button>
              <button type="button" role="tab" aria-selected={filter === 'available'} className={filter === 'available' ? 'is-active' : ''} onClick={() => setFilter('available')}>Available (8)</button>
              <button type="button" role="tab" aria-selected={filter === 'pending'} className={filter === 'pending' ? 'is-active' : ''} onClick={() => setFilter('pending')}>Pending (5)</button>
            </div>
          </div>

          <div className="hm-accordion hm-reveal">
            {filteredCurriculum.map((item) => {
              const isOpen = openId === item.id;
              return (
                <div key={item.id} className={`hm-acc-item${item.status === 'pending' ? ' is-pending' : ''}`}>
                  <button
                    type="button"
                    className="hm-acc-trigger"
                    aria-expanded={isOpen}
                    onClick={() => setOpenId(isOpen ? null : item.id)}
                  >
                    <span className="hm-acc-code tabular-nums">{item.code}</span>
                    <span className="hm-acc-title">{item.title}</span>
                    <span className={`pill ${item.status === 'available' ? 'pill--accent' : 'pill--muted'}`}>{item.qualities}</span>
                    <span className="hm-acc-dur tabular-nums">{formatDuration(item.durationSeconds)}</span>
                    <svg className={`hm-chev${isOpen ? ' is-open' : ''}`} viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
                  </button>
                  {isOpen && <div className="hm-acc-body"><p>{item.description}</p></div>}
                </div>
              );
            })}
          </div>
        </section>

        {/* Architecture Flow */}
        <section id="architecture" className="hm-container hm-section">
          <div className="hm-heading hm-reveal">
            <span className="hm-eyebrow">Architecture</span>
            <h2>How playback &amp; access control work</h2>
          </div>
          <div className="hm-steps">
            {STEPS.map((step, idx) => (
              <div key={step.num} className="hm-step hm-reveal" style={{ transitionDelay: `${idx * 70}ms` }}>
                <span className="hm-step-num tabular-nums">{step.num}</span>
                <h3>{step.title}</h3>
                <p>{step.body}</p>
              </div>
            ))}
          </div>
        </section>

        {/* Honest Platform Matrix */}
        <section id="platforms" className="hm-container hm-section">
          <div className="hm-heading hm-reveal">
            <span className="hm-eyebrow">Platforms</span>
            <h2>Honest capability matrix</h2>
            <p className="hm-sub">No over-claiming: browser sandboxes and iOS still-screenshot rules differ from Android FLAG_SECURE.</p>
          </div>
          <div className="hm-table-wrap hm-reveal">
            <table className="hm-table">
              <thead>
                <tr>
                  <th>Capability</th>
                  <th>Android (Expo Dev Client / APK)</th>
                  <th>iOS (Native / Browser)</th>
                  <th>Windows &amp; macOS (Web)</th>
                </tr>
              </thead>
              <tbody>
                {MATRIX.map((row) => (
                  <tr key={row.feature}>
                    <td className="hm-td-key">{row.feature}</td>
                    <td>{row.android}</td>
                    <td>{row.ios}</td>
                    <td>{row.web}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {/* Embedded Sign-In */}
        <section id="signin" className="hm-container hm-section">
          <div className="hm-signin-wrap hm-reveal">
            <div className="hm-signin-copy">
              <span className="hm-eyebrow">Classroom Access</span>
              <h2>Sign in to start watching</h2>
              <p className="hm-sub">Uses your Supabase account with single-session enforcement. Signing in here claims your active browser session explicitly.</p>
            </div>

            <div className="login-card">
              <div className="login-brand">{brandMark}<span>RadiantLearn</span></div>
              {!isSupabaseConfigured ? (
                <>
                  <h3 className="login-title">Configuration required</h3>
                  <p className="login-subtitle">{supabaseConfigError}</p>
                </>
              ) : (
                <>
                  <h3 className="login-title">Sign in to your classroom</h3>
                  <p className="login-subtitle">Stream recorded lectures with transcripts and saved progress.</p>
                  {loginError && <div className="inline-alert inline-alert--danger" role="alert">{loginError}</div>}
                  <form className="login-form" onSubmit={onSubmit} noValidate>
                    <label className="field"><span className="field-label">Email</span>
                      <input id="signin-email" type="email" className="input" autoComplete="email" placeholder="you@example.com" value={emailInput} onChange={(e) => onEmailChange(e.target.value)} disabled={loginBusy} required />
                    </label>
                    <label className="field"><span className="field-label">Password</span>
                      <input type="password" className="input" autoComplete="current-password" placeholder="Enter your password" value={passwordInput} onChange={(e) => onPasswordChange(e.target.value)} disabled={loginBusy} required />
                    </label>
                    <button type="submit" className="btn btn--primary btn--full" disabled={loginBusy}>{loginBusy ? 'Signing in…' : 'Sign in'}</button>
                  </form>
                </>
              )}
            </div>
          </div>
        </section>
      </main>

      <footer className="hm-footer">
        <div className="hm-container hm-footer-inner">
          <span>RadiantLearn • MIT License</span>
          <div className="hm-footer-links">
            <a href="https://github.com/suyashcodemaster/RadiantLearn" target="_blank" rel="noopener noreferrer">GitHub</a>
            <span>CS50x © Harvard (CC BY-NC-SA 4.0)</span>
          </div>
        </div>
      </footer>
    </div>
  );
}
