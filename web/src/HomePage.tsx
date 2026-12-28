import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { QualityOption } from '../../shared/contracts';
import { QUALITY_ORDER, formatBytes, formatDuration, formatQualityLabel } from './lib';
import './home.css';

export interface PublicNavProps {
  brandMark: ReactNode;
  activeRoute: '/' | '/educators';
  isSignedIn: boolean;
  onNavigate: (path: string) => void;
  scrollProgress: number;
}

interface LectureItem {
  id: string;
  code: string;
  title: string;
  topic: string;
  durationSeconds: number;
  available: boolean;
  hasCaptions?: boolean;
  has1080p?: boolean;
}

const L0_DURATION = 7252; // 2:00:52
const L0_BYTES: Record<QualityOption, number> = {
  audio: 117_299_112,
  '360p': 173_137_367,
  '480p': 211_173_372,
  '720p': 260_471_331,
  '1080p': 681_006_560,
};

const QUALITY_NOTES: Record<QualityOption, string> = {
  audio: 'Audio-Only — soundtrack only, no video — lowest data',
  '360p': 'Light video clarity for slower connections',
  '480p': 'Balanced sharpness — default on cellular',
  '720p': 'Crisp HD video — default on Wi-Fi',
  '1080p': 'Full HD for large screens and Wi-Fi',
};

const PLAYLIST: readonly LectureItem[] = [
  { id: 'intro', code: 'Intro', title: 'This is CS50x', topic: 'Course overview and expectations', durationSeconds: 120, available: true, hasCaptions: true, has1080p: true },
  { id: 'l0', code: 'L0', title: 'Scratch', topic: 'Binary, ASCII, algorithms, and visual programming', durationSeconds: L0_DURATION, available: true, hasCaptions: true, has1080p: true },
  { id: 'l1', code: 'L1', title: 'C', topic: 'Compilers, types, conditionals, loops, and functions', durationSeconds: 9240, available: true, hasCaptions: true, has1080p: true },
  { id: 'l2', code: 'L2', title: 'Arrays', topic: 'Debugging, strings, arrays, and command-line arguments', durationSeconds: 7800, available: true, hasCaptions: true, has1080p: true },
  { id: 'l3', code: 'L3', title: 'Algorithms', topic: 'Searching, sorting, big-O notation, and recursion', durationSeconds: 7560, available: true, hasCaptions: true, has1080p: true },
  { id: 'l4', code: 'L4', title: 'Memory', topic: 'Pointers, hexadecimal, memory allocation, and files', durationSeconds: 8340, available: true, hasCaptions: true, has1080p: true },
  { id: 'l5', code: 'L5', title: 'Data Structures', topic: 'Linked lists, queues, stacks, trees, and hash tables', durationSeconds: 7380, available: true, hasCaptions: true, has1080p: true },
  { id: 'l6', code: 'L6', title: 'Python', topic: 'Python syntax, exceptions, libraries, and objects', durationSeconds: 7560, available: true, hasCaptions: true, has1080p: false },
  { id: 'l7', code: 'L7', title: 'SQL', topic: 'Upcoming lecture — releasing soon', durationSeconds: 10500, available: false },
  { id: 'l8', code: 'L8', title: 'HTML, CSS, JavaScript', topic: 'Upcoming lecture — releasing soon', durationSeconds: 11640, available: false },
  { id: 'l9', code: 'L9', title: 'Flask', topic: 'Upcoming lecture — releasing soon', durationSeconds: 9420, available: false },
  { id: 'l10', code: 'L10', title: 'The End', topic: 'Upcoming lecture — releasing soon', durationSeconds: 3420, available: false },
  { id: 'ai', code: 'AI', title: 'Artificial Intelligence', topic: 'Upcoming lecture — releasing soon', durationSeconds: 3361, available: false },
];

const estimateBytes = (item: LectureItem, q: QualityOption): number =>
  item.id === 'l0' ? L0_BYTES[q] : Math.round((L0_BYTES[q] / L0_DURATION) * item.durationSeconds);

export function useScrollReveal(rootRef: RefObject<HTMLDivElement | null>): number {
  const [progress, setProgress] = useState(0);

  useEffect(() => {
    const onScroll = () => {
      const max = document.documentElement.scrollHeight - window.innerHeight;
      setProgress(max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0);
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
    return () => { window.removeEventListener('scroll', onScroll); window.removeEventListener('resize', onScroll); };
  }, []);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const nodes = Array.from(root.querySelectorAll<HTMLElement>('.hm-reveal'));
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || typeof IntersectionObserver === 'undefined') {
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
  }, [rootRef]);

  return progress;
}

export function PublicNav({ brandMark, activeRoute, isSignedIn, onNavigate, scrollProgress }: PublicNavProps) {
  const go = (e: React.MouseEvent<HTMLAnchorElement>, path: string) => {
    e.preventDefault();
    onNavigate(path);
  };
  return (
    <header className="hm-nav">
      <div className="hm-progress" style={{ transform: `scaleX(${scrollProgress})` }} aria-hidden="true" />
      <div className="hm-nav-inner">
        <a href="/" className="hm-brand" onClick={(e) => go(e, '/')}>{brandMark}<span>RadiantLearn</span></a>
        <nav className="hm-links" aria-label="Primary">
          <a href={activeRoute === '/' ? '#curriculum' : '/#curriculum'} onClick={(e) => go(e, '/#curriculum')}>Curriculum</a>
          <a href="/educators" className={activeRoute === '/educators' ? 'is-active' : ''} onClick={(e) => go(e, '/educators')}>For Educators</a>
        </nav>
        <a
          href={isSignedIn ? '/classroom' : '/login'}
          className="btn btn--primary btn--sm hm-link-btn"
          onClick={(e) => go(e, isSignedIn ? '/classroom' : '/login')}
        >
          {isSignedIn ? 'Classroom' : 'Sign In'}
        </a>
      </div>
    </header>
  );
}

export function PublicFooter({ onNavigate }: { onNavigate: (path: string) => void }) {
  const go = (e: React.MouseEvent<HTMLAnchorElement>, path: string) => { e.preventDefault(); onNavigate(path); };
  return (
    <footer className="hm-footer">
      <div className="hm-container hm-footer-inner">
        <span>RadiantLearn • MIT License</span>
        <div className="hm-footer-links">
          <a href="/educators" onClick={(e) => go(e, '/educators')}>For Educators</a>
          <a href="/login" onClick={(e) => go(e, '/login')}>Sign In</a>
          <a href="https://github.com/suyashcodemaster/RadiantLearn" target="_blank" rel="noopener noreferrer">GitHub</a>
          <span>CS50x © Harvard (CC BY-NC-SA 4.0)</span>
        </div>
      </div>
    </footer>
  );
}

export function HomePage({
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
  const [heroQuality, setHeroQuality] = useState<QualityOption>('720p');
  const [listQuality, setListQuality] = useState<QualityOption>('720p');
  const [filter, setFilter] = useState<'all' | 'available' | 'pending'>('all');

  const entryPath = isSignedIn ? '/classroom' : '/login';
  const filtered = useMemo(() => (
    filter === 'all' ? PLAYLIST : PLAYLIST.filter((item) => (filter === 'available' ? item.available : !item.available))
  ), [filter]);

  return (
    <div className="hm-page" ref={rootRef}>
      <PublicNav brandMark={brandMark} activeRoute="/" isSignedIn={isSignedIn} onNavigate={onNavigate} scrollProgress={scrollProgress} />

      <main>
        {/* Student Hero */}
        <section className="hm-hero">
          <div className="hm-hero-bg" aria-hidden="true" />
          <div className="hm-container hm-hero-center">
            <span className="hm-badge"><span className="hm-dot" />CS50x • Android &amp; Web Classroom</span>
            <h1 className="hm-h1">Learn CS50x smoothly on any connection.</h1>
            <p className="hm-lead">
              Watch Harvard’s Introduction to Computer Science with synced captions, adjustable playback speed, Audio-Only listening, and exact MB/GB size visibility before every lecture.
            </p>
            <div className="hm-hero-actions">
              <a href={entryPath} className="btn btn--primary hm-link-btn" onClick={(e) => { e.preventDefault(); onNavigate(entryPath); }}>
                {isSignedIn ? 'Open Classroom' : 'Start Learning'}
              </a>
              <a href="#curriculum" className="btn btn--surface hm-link-btn" onClick={(e) => { e.preventDefault(); onNavigate('/#curriculum'); }}>
                Course Playlist
              </a>
            </div>
          </div>
        </section>

        {/* Real Lecture 0 Thumbnail Showcase */}
        <section className="hm-container hm-section-tight" aria-label="Lecture 0 preview">
          <div className="hm-showcase hm-reveal">
            <a
              href={entryPath}
              className="hm-thumb-card"
              onClick={(e) => { e.preventDefault(); onNavigate(entryPath); }}
              aria-label="Open CS50x Lecture 0 — Scratch in classroom"
            >
              <img src="/lecture0-thumb.jpg" alt="CS50x Lecture 0 — Scratch" className="hm-thumb-img" />
              <span className="hm-play-btn" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor"><path d="M8 5.5v13l10-6.5L8 5.5z" /></svg>
              </span>
              <span className="hm-dur-badge tabular-nums">2:00:52</span>
            </a>

            <div className="hm-showcase-bar">
              <div className="hm-showcase-meta">
                <div>
                  <h2 className="hm-showcase-title">Lecture 0 — Scratch</h2>
                  <p className="hm-showcase-sub">{QUALITY_NOTES[heroQuality]}</p>
                </div>
                <span className="hm-showcase-size tabular-nums">
                  {formatQualityLabel(heroQuality)} · <strong>{formatBytes(L0_BYTES[heroQuality])}</strong>
                </span>
              </div>

              <div className="hm-q-pills" role="group" aria-label="Select Lecture 0 quality">
                {QUALITY_ORDER.map((q) => (
                  <button
                    key={q}
                    type="button"
                    className={`hm-q-pill tabular-nums${heroQuality === q ? ' is-active' : ''}`}
                    onClick={() => setHeroQuality(q)}
                  >
                    <span>{formatQualityLabel(q)}</span>
                    <small>{formatBytes(L0_BYTES[q])}</small>
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="hm-customize hm-reveal">
            <div className="hm-customize-head">
              <h3>Customize in Settings</h3>
              <span>Tailor playback and data usage for your phone or laptop.</span>
            </div>
            <div className="hm-customize-grid">
              <div>
                <strong>Smart network defaults</strong>
                <p>Wi-Fi defaults to 720p and cellular defaults to 480p. Pick any quality from Audio-Only to 1080p as your default.</p>
              </div>
              <div>
                <strong>Daily streaming data bar</strong>
                <p>Set a daily streaming data budget in MB and toggle the top daily streaming data bar on or off whenever you like.</p>
              </div>
              <div>
                <strong>Flexible lecture controls</strong>
                <p>Switch playback speed from 0.5x to 2x, jump straight to any moment using clickable captions, or listen Audio-Only.</p>
              </div>
            </div>
          </div>
        </section>

        {/* Vertical CS50x Course Playlist */}
        <section id="curriculum" className="hm-container hm-section">
          <div className="hm-curr-head hm-reveal">
            <div className="hm-heading">
              <span className="hm-eyebrow">CS50x Syllabus</span>
              <h2>Course Playlist</h2>
              <p className="hm-sub">13 lectures covering programming fundamentals, algorithms, memory, web apps, and AI. Lecture 0 sizes are exact; other lectures are estimated from duration.</p>
            </div>
            <div className="hm-seg" role="tablist" aria-label="Filter course playlist">
              <button type="button" role="tab" aria-selected={filter === 'all'} className={filter === 'all' ? 'is-active' : ''} onClick={() => setFilter('all')}>All (13)</button>
              <button type="button" role="tab" aria-selected={filter === 'available'} className={filter === 'available' ? 'is-active' : ''} onClick={() => setFilter('available')}>Available (8)</button>
              <button type="button" role="tab" aria-selected={filter === 'pending'} className={filter === 'pending' ? 'is-active' : ''} onClick={() => setFilter('pending')}>Pending (5)</button>
            </div>
          </div>

          <div className="hm-pl-toolbar hm-reveal">
            <span className="hm-pl-label">Show size for:</span>
            <div className="hm-seg" role="group" aria-label="Playlist size quality">
              {QUALITY_ORDER.map((q) => (
                <button key={q} type="button" className={listQuality === q ? 'is-active' : ''} onClick={() => setListQuality(q)}>
                  {formatQualityLabel(q)}
                </button>
              ))}
            </div>
          </div>

          <ul className="hm-pl-list hm-reveal">
            {filtered.map((item) => {
              const missing1080 = item.available && listQuality === '1080p' && !item.has1080p;
              const rightLabel = !item.available
                ? 'Coming soon'
                : missing1080
                  ? '1080p soon'
                  : `${item.id === 'l0' ? '' : '~'}${formatBytes(estimateBytes(item, listQuality))}`;

              const inner = (
                <>
                  <span className="hm-pl-code tabular-nums">{item.code}</span>
                  <div className="hm-pl-main">
                    <div className="hm-pl-title-row">
                      <span className="hm-pl-title">{item.title}</span>
                      {item.hasCaptions && <span className="pill pill--tiny">CC</span>}
                    </div>
                    <span className="hm-pl-topic">{item.topic}</span>
                  </div>
                  <div className="hm-pl-right tabular-nums">
                    <span className={`hm-pl-size${!item.available || missing1080 ? ' is-muted' : ''}`}>{rightLabel}</span>
                    <span className="hm-pl-dur">{formatDuration(item.durationSeconds)}</span>
                  </div>
                </>
              );

              return (
                <li key={item.id}>
                  {item.available ? (
                    <a href={entryPath} className="hm-pl-row" onClick={(e) => { e.preventDefault(); onNavigate(entryPath); }}>{inner}</a>
                  ) : (
                    <div className="hm-pl-row is-pending" aria-disabled="true">{inner}</div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      </main>

      <PublicFooter onNavigate={onNavigate} />
    </div>
  );
}
