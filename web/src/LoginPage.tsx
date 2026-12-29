import type { FormEvent, ReactNode } from 'react';
import './home.css';

interface LoginPageProps {
  brandMark: ReactNode;
  mode: 'signin' | 'signup';
  emailInput: string;
  passwordInput: string;
  loginBusy: boolean;
  loginError: string | null;
  loginNotice: string | null;
  isSupabaseConfigured: boolean;
  supabaseConfigError: string | null;
  onModeChange: (mode: 'signin' | 'signup') => void;
  onEmailChange: (value: string) => void;
  onPasswordChange: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onNavigate: (path: string) => void;
}

export function LoginPage({
  brandMark, mode, emailInput, passwordInput, loginBusy, loginError, loginNotice,
  isSupabaseConfigured, supabaseConfigError, onModeChange, onEmailChange, onPasswordChange,
  onSubmit, onNavigate,
}: LoginPageProps) {
  const isSignup = mode === 'signup';
  return (
    <div className="centered-screen">
      <div className="lp-wrap">
        <a href="/" className="lp-back" onClick={(e) => { e.preventDefault(); onNavigate('/'); }}>
          ← Back to Home
        </a>

        <main className="login-card">
          <div className="login-brand">{brandMark}<span>RadiantLearn</span></div>

          {!isSupabaseConfigured ? (
            <>
              <h1 className="login-title">Configuration required</h1>
              <p className="login-subtitle">{supabaseConfigError}</p>
            </>
          ) : (
            <>
              <div className="lp-tabs" role="tablist" aria-label="Account mode">
                <button type="button" role="tab" aria-selected={!isSignup} className={!isSignup ? 'is-active' : ''} onClick={() => onModeChange('signin')}>
                  Sign In
                </button>
                <button type="button" role="tab" aria-selected={isSignup} className={isSignup ? 'is-active' : ''} onClick={() => onModeChange('signup')}>
                  Create Account
                </button>
              </div>

              <h1 className="login-title">{isSignup ? 'Create your account' : 'Sign in to your courses'}</h1>
              <p className="login-subtitle">
                {isSignup
                  ? 'Start watching lectures with synced captions, personal notes, and saved progress.'
                  : 'Resume your courses with synced captions, personal notes, and saved progress.'}
              </p>

              {loginError && <div className="inline-alert inline-alert--danger" role="alert">{loginError}</div>}
              {loginNotice && <div className="inline-alert inline-alert--info" role="status">{loginNotice}</div>}

              <form className="login-form" onSubmit={onSubmit} noValidate>
                <label className="field">
                  <span className="field-label">Email</span>
                  <input
                    type="email"
                    className="input"
                    autoComplete="email"
                    placeholder="you@example.com"
                    value={emailInput}
                    onChange={(e) => onEmailChange(e.target.value)}
                    disabled={loginBusy}
                    required
                  />
                </label>

                <label className="field">
                  <span className="field-label">Password</span>
                  <input
                    type="password"
                    className="input"
                    autoComplete={isSignup ? 'new-password' : 'current-password'}
                    placeholder={isSignup ? 'Choose a password (6+ characters)' : 'Enter your password'}
                    value={passwordInput}
                    onChange={(e) => onPasswordChange(e.target.value)}
                    disabled={loginBusy}
                    required
                  />
                </label>

                <button type="submit" className="btn btn--primary btn--full" disabled={loginBusy}>
                  {loginBusy ? (isSignup ? 'Creating account…' : 'Signing in…') : (isSignup ? 'Create Account' : 'Sign In')}
                </button>
              </form>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
