import { useEffect, useState, type MouseEvent, type ReactNode, type RefObject } from 'react';
import './home.css';

interface PublicNavProps {
  brandMark: ReactNode;
  activeRoute: '/' | '/educators';
  isSignedIn: boolean;
  onNavigate: (path: string) => void;
  scrollProgress: number;
}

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
  const go = (e: MouseEvent<HTMLAnchorElement>, path: string) => { e.preventDefault(); onNavigate(path); };
  return (
    <header className="hm-nav">
      <div className="hm-progress" style={{ transform: `scaleX(${scrollProgress})` }} aria-hidden="true" />
      <div className="hm-nav-inner">
        <a href="/" className="hm-brand" onClick={(e) => go(e, '/')}>{brandMark}<span>RadiantLearn</span></a>
        <nav className="hm-links" aria-label="Primary">
          <a href={activeRoute === '/' ? '#features' : '/#features'} onClick={(e) => go(e, '/#features')}>Features</a>
          <a href={activeRoute === '/' ? '#curriculum' : '/#curriculum'} onClick={(e) => go(e, '/#curriculum')}>Courses</a>
          <a href="/educators" className={activeRoute === '/educators' ? 'is-active' : ''} onClick={(e) => go(e, '/educators')}>For Educators</a>
        </nav>
        <a href={isSignedIn ? '/classroom' : '/login'} className="btn btn--primary btn--sm hm-link-btn" onClick={(e) => go(e, isSignedIn ? '/classroom' : '/login')}>
          {isSignedIn ? 'Classroom' : 'Sign In'}
        </a>
      </div>
    </header>
  );
}

export function PublicFooter({ onNavigate }: { onNavigate: (path: string) => void }) {
  const go = (e: MouseEvent<HTMLAnchorElement>, path: string) => { e.preventDefault(); onNavigate(path); };
  return (
    <footer className="hm-footer">
      <div className="hm-container hm-footer-inner">
        <span>RadiantLearn • MIT License</span>
        <div className="hm-footer-links">
          <a href="/educators" onClick={(e) => go(e, '/educators')}>For Educators</a>
          <a href="/login" onClick={(e) => go(e, '/login')}>Sign In</a>
          <a href="https://github.com/suyashcodemaster/RadiantLearn" target="_blank" rel="noopener noreferrer">GitHub</a>
          <span>Featured course: CS50x © Harvard (CC BY-NC-SA 4.0)</span>
        </div>
      </div>
    </footer>
  );
}
