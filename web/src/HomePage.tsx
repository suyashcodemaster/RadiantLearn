import { useMemo, useRef, useState, type ReactNode } from 'react';
import type { QualityOption } from '../../shared/contracts';
import { PublicFooter, PublicNav, useScrollReveal } from './SiteChrome';
import { QUALITY_ORDER, formatBytes, formatDuration, formatQualityLabel } from './lib';

interface PlaylistItem {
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

const STUDENT_FEATURES = [
  {
    title: 'Audio-Only & Exact MB/GB Preview',
    body: 'See the exact file size for every quality before pressing play, and switch to Audio-Only whenever you want the lecture without video.',
    icon: <path d="M9 18V5l12-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm12-2a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z" />,
  },
  {
    title: 'Customizable Defaults & Data Bar',
    body: 'Set separate Wi-Fi and cellular defaults, configure a customizable daily data budget, and toggle the top streaming data bar anytime.',
    icon: <path d="M4 20h16M4 14h6v6H4v-6Zm10-8h6v14h-6V6Z" />,
  },
  {
    title: 'Synced Searchable Transcripts (CC)',
    body: 'Follow optional live captions, search across every cue, and click any timestamp to jump directly to that explanation.',
    icon: <path d="M4 6h16M4 12h10M4 18h14" />,
  },
  {
    title: 'Timestamped Bookmarks & Notes',
    body: 'Press B to pin a personal note to the exact second, revisit notes in chronological order, or export everything to Markdown (.md).',
    icon: <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />,
  },
  {
    title: 'A–B Loop & Sleep Timer',
    body: 'Loop tricky segments between A and B until they click, or set a 15–60 minute sleep timer that pauses playback automatically.',
    icon: <path d="M17 1l4 4-4 4M3 11V9a4 4 0 0 1 4-4h14M7 23l-4-4 4-4m14-2v2a4 4 0 0 1-4 4H3" />,
  },
  {
    title: 'Resume, Streak & Mobile Offline',
    body: 'Continue Watching card, quiet daily study streak, 0.5x–2x speed, smart 5s rewind after breaks, keyboard shortcuts, and offline downloads with Storage Saver on mobile.',
    icon: <path d="M12 8v4l3 2m6-2a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z" />,
  },
] as const;

const PLAYLIST: readonly PlaylistItem[] = [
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

const estimateBytes = (item: PlaylistItem, q: QualityOption): number =>
  item.id === 'l0' ? L0_BYTES[q] : Math.round((L0_BYTES[q] / L0_DURATION) * item.durationSeconds);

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
        {/* Generic multi-course hero */}
        <section className="hm-hero">
          <div className="hm-hero-bg" aria-hidden="true" />
          <div className="hm-container hm-hero-center">
            <span className="hm-badge"><span className="hm-dot" />Multi-Course Classroom • Android &amp; Web</span>
            <h1 className="hm-h1">Courses built for real connections and real study habits.</h1>
            <p className="hm-lead">
              A focused learning player with exact MB/GB size visibility, Audio-Only listening, synced transcripts, timestamped notes, and a customizable daily data budget.
            </p>
            <div className="hm-hero-actions">
              <a href={entryPath} className="btn btn--primary hm-link-btn" onClick={(e) => { e.preventDefault(); onNavigate(entryPath); }}>
                {isSignedIn ? 'Open Classroom' : 'Start Learning'}
              </a>
              <a href="#curriculum" className="btn btn--surface hm-link-btn" onClick={(e) => { e.preventDefault(); onNavigate('/#curriculum'); }}>
                Browse Featured Course
              </a>
            </div>
          </div>
        </section>

        {/* Example Lecture Player Preview */}
        <section className="hm-container hm-section-tight" aria-label="Example lecture player preview">
          <div className="hm-preview-intro hm-reveal">
            <span className="hm-eyebrow">Interactive Preview</span>
            <p>Example lecture preview — see how quality &amp; data controls work</p>
          </div>

          <div className="hm-showcase hm-reveal">
            <a
              href={entryPath}
              className="hm-thumb-card"
              onClick={(e) => { e.preventDefault(); onNavigate(entryPath); }}
              aria-label="Open example lecture preview in classroom"
            >
              <img src="/lecture0-thumb.jpg" alt="Example lecture player preview — CS50x Lecture 0" className="hm-thumb-img" />
              <span className="hm-play-btn" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor"><path d="M8 5.5v13l10-6.5L8 5.5z" /></svg>
              </span>
              <span className="hm-dur-badge tabular-nums">2:00:52</span>
            </a>

            <div className="hm-showcase-bar">
              <div className="hm-showcase-meta">
                <div>
                  <h2 className="hm-showcase-title">Example: Lecture 0 — Scratch</h2>
                  <p className="hm-showcase-sub">{QUALITY_NOTES[heroQuality]}</p>
                </div>
                <span className="hm-showcase-size tabular-nums">
                  {formatQualityLabel(heroQuality)} · <strong>{formatBytes(L0_BYTES[heroQuality])}</strong>
                </span>
              </div>

              <div className="hm-q-pills" role="group" aria-label="Select example quality">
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
              <h3>Customize defaults in Settings</h3>
              <span>Tune playback and data visibility for your phone or laptop.</span>
            </div>
            <div className="hm-customize-grid">
              <div>
                <strong>Smart network defaults</strong>
                <p>Choose separate default qualities for Wi-Fi and cellular—from Audio-Only through 1080p.</p>
              </div>
              <div>
                <strong>Daily data bar</strong>
                <p>Set a customizable daily data budget and toggle the top streaming data bar on or off anytime.</p>
              </div>
              <div>
                <strong>Active study tools</strong>
                <p>Adjust speed from 0.5x to 2x, pin notes to timestamps, loop sections, and jump via clickable captions.</p>
              </div>
            </div>
          </div>
        </section>

        {/* Student Features Grid */}
        <section id="features" className="hm-container hm-section">
          <div className="hm-heading hm-reveal">
            <span className="hm-eyebrow">Built for Learners</span>
            <h2>Everything you need to finish a course comfortably</h2>
          </div>
          <div className="hm-bento">
            {STUDENT_FEATURES.map((f, idx) => (
              <article key={f.title} className="hm-feature hm-reveal" style={{ transitionDelay: `${idx * 45}ms` }}>
                <div className="hm-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">{f.icon}</svg>
                </div>
                <h3>{f.title}</h3>
                <p>{f.body}</p>
              </article>
            ))}
          </div>
        </section>

        {/* Featured Live Course: CS50x */}
        <section id="curriculum" className="hm-container hm-section">
          <div className="hm-curr-head hm-reveal">
            <div className="hm-heading">
              <span className="hm-eyebrow">Featured Live Course</span>
              <h2>CS50x: Introduction to Computer Science</h2>
              <p className="hm-sub">13 lectures covering programming fundamentals, algorithms, memory, web apps, and AI. Preview lecture sizes are exact; remaining lectures are estimated from duration.</p>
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
