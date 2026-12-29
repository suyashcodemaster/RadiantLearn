import { useRef, type ReactNode } from 'react';
import { PublicFooter, PublicNav, useScrollReveal } from './SiteChrome';

const SPECS = [
  { value: '480p / 720p', label: 'Cellular / Wi-Fi defaults', detail: 'Customizable per student network' },
  { value: '300s', label: 'Presigned R2 URL TTL', detail: 'Short-lived; override 15–3600s' },
  { value: '10 Days', label: 'HMAC-SHA256 offline lease', detail: 'Verified with serverTime check' },
  { value: '95%', label: 'Storage Saver prompt', detail: 'Offers cleanup when lecture completes' },
] as const;

const FEATURES = [
  {
    title: 'Content Protection',
    body: 'Android FLAG_SECURE blocks OS screenshots, iOS blacks out recording/mirroring, a 15s moving viewer watermark traces leaks, and logout wipes local files.',
    icon: <path d="M12 3 5 6v6c0 4.5 3 8 7 9 4-1 7-4.5 7-9V6l-7-3Z" />,
  },
  {
    title: 'Private R2 Streaming & Range Resume',
    body: 'Presigned GetObject URLs support HTTP Range scrubbing and .part byte-offset downloads that resume across dropped connections without exposing object keys.',
    icon: <path d="M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />,
  },
  {
    title: 'HMAC Offline Leases & Clock Guard',
    body: 'Signed 10-day offline leases use timing-safe verification alongside serverTime comparisons to detect clock rollbacks on downloaded courses.',
    icon: <path d="M12 8v4l3 2m6-2a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z" />,
  },
  {
    title: 'Single-Active-Session Enforcement',
    body: 'Race-safe active_device_id checks deter casual credential sharing while letting legitimate learners explicitly claim a new phone or browser.',
    icon: <path d="M12 11V7a4 4 0 0 0-8 0v4m1 0h10a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z" />,
  },
  {
    title: 'Audio-Only & MB/GB Transparency',
    body: 'Students see exact MB/GB costs before every stream or download, toggle a live daily streaming data bar, and get non-blocking budget alerts for their customizable daily data budget.',
    icon: <path d="M9 18V5l12-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm12-2a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z" />,
  },
  {
    title: 'Synced .srt Transcripts & Storage Saver',
    body: 'Searchable clickable cues auto-refresh expired caption URLs once, while Storage Saver prompts cleanup after lectures reach 95% watched.',
    icon: <path d="M4 6h16M4 12h10M4 18h14" />,
  },
] as const;

const STEPS = [
  { num: '01', title: 'Supabase Auth & Session Claim', body: 'Clients authenticate with a JWT and device ID. Backend routes verify subscription status and expiry, then enforce a single active device (claimable via x-claim-session: true).' },
  { num: '02', title: 'Vercel + Short-Lived R2 Signing', body: 'Serverless functions presign private Cloudflare R2 media and .srt caption URLs (300s default TTL) with ETag/TtlCache support and zero raw bucket keys exposed.' },
  { num: '03', title: 'Adaptive Playback & Offline Lease', body: 'Players respect network defaults, silently recover from 401/403 expiry, rewind 5s after breaks, and store HMAC-SHA256 10-day offline leases on native devices.' },
] as const;

const MATRIX = [
  { feature: 'Streaming & quality picker', android: 'All 5 qualities + exact MB/GB', ios: 'All 5 qualities + exact MB/GB', web: 'All 5 qualities + exact MB/GB' },
  { feature: 'Resumable offline downloads', android: '.part Range + FIFO queue + Wi-Fi guard', ios: '.part Range (native build)', web: 'Streaming only (no disk cache)' },
  { feature: 'Background / study tools', android: 'Now Playing, Notes, A–B loop, Sleep timer', ios: 'Lock-screen (native build)', web: 'Notes (.md), A–B loop, Sleep timer, shortcuts' },
  { feature: 'Screen-capture protection', android: 'FLAG_SECURE blocks screenshots', ios: 'Recording blackout; no still block', web: 'Watermark only (no OS block)' },
  { feature: 'Watermark & session gate', android: '15s moving + single device', ios: '15s moving + single device', web: '15s moving + single browser' },
] as const;

export function EducatorsPage({
  brandMark,
  isSignedIn,
  onNavigate,
}: {
  brandMark: ReactNode;
  isSignedIn: boolean;
  onNavigate: (path: string) => void;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const scrollProgress = useScrollReveal(rootRef);
  const entryPath = isSignedIn ? '/classroom' : '/login';

  return (
    <div className="hm-page" ref={rootRef}>
      <PublicNav brandMark={brandMark} activeRoute="/educators" isSignedIn={isSignedIn} onNavigate={onNavigate} scrollProgress={scrollProgress} />

      <main>
        <section className="hm-hero">
          <div className="hm-hero-bg" aria-hidden="true" />
          <div className="hm-container hm-hero-center">
            <span className="hm-badge"><span className="hm-dot" />For Course Creators &amp; Educators</span>
            <h1 className="hm-h1">Built to protect paid courses and respect student bandwidth.</h1>
            <p className="hm-lead">
              A multi-course classroom platform combining private R2 signing, app-level content protection, offline leases, and customizable data controls—without enterprise DRM contracts.
            </p>
            <div className="hm-hero-actions">
              <a href={entryPath} className="btn btn--primary hm-link-btn" onClick={(e) => { e.preventDefault(); onNavigate(entryPath); }}>
                {isSignedIn ? 'Open Classroom' : 'Try the Classroom'}
              </a>
              <a href="/" className="btn btn--surface hm-link-btn" onClick={(e) => { e.preventDefault(); onNavigate('/'); }}>
                Back to Home
              </a>
            </div>
          </div>
        </section>

        <section className="hm-container hm-section-tight" aria-label="System specifications">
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

        <section className="hm-container hm-section">
          <div className="hm-heading hm-reveal">
            <span className="hm-eyebrow">Engineering &amp; Protection</span>
            <h2>Designed around the hard edge cases</h2>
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

        <section className="hm-container hm-section">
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

        <section className="hm-container hm-section">
          <div className="hm-heading hm-reveal">
            <span className="hm-eyebrow">Platforms &amp; Roadmap</span>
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

          <div className="hm-roadmap hm-reveal">
            <span className="hm-eyebrow">Multi-Course Roadmap</span>
            <h3>Ready to host multiple instructors and paid cohorts</h3>
            <p>
              The relational <code>courses</code> and <code>enrollments</code> schema migration (<code>001_multi_course.sql</code>) and optional <code>?courseId=</code> API filtering are ready today, with backward-compatible pre-migration support. Self-serve creator uploads, cohort management, and checkout payments are planned next.
            </p>
          </div>

          <div className="hm-callout hm-reveal">
            <strong>App-level protection vs. hardware DRM:</strong> RadiantLearn intentionally uses FLAG_SECURE, iOS recording blackout, moving watermarks, short-lived signed URLs, and app-private storage instead of paid Widevine/FairPlay licensing. The featured CS50x catalog keeps total media at 9.48 GB decimal to stay within Cloudflare R2’s 10 GB free tier (Lecture 6 omits 1080p; Lectures 7–10 and AI are placeholders).
          </div>
        </section>
      </main>

      <PublicFooter onNavigate={onNavigate} />
    </div>
  );
}
