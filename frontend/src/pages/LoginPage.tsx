import { useId, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import api from '../lib/api';
import { useAuth } from '../hooks/useAuth';
import { useT } from '../i18n';
import ResendConfirmation from '../components/ResendConfirmation';
import AuthShell from '../components/AuthShell';
import { httpStatus, isNetworkError } from '../lib/errors';
import { EyeIcon, EyeOffIcon } from '../components/Icons';
import { nextQuery, safeNext } from '../lib/next';

export default function LoginPage() {
  const t = useT();
  const id = useId();
  const { teacher, setTeacher } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const next = safeNext(searchParams.get('next'));
  const sessionExpired = !!(location.state as { sessionExpired?: boolean } | null)?.sessionExpired;
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [loading, setLoading] = useState(false);

  if (teacher) return <Navigate to={next} replace />;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setUnconfirmed(false);
    setLoading(true);
    try {
      const res = await api.post('/auth/login', { email, password });
      setTeacher(res.data.teacher); // response is { teacher }
      // replace: the login page should not stay in history behind the page they land on.
      navigate(next, { replace: true });
    } catch (err: unknown) {
      const status = httpStatus(err);
      if (isNetworkError(err)) {
        setError(t('We can’t reach the server. Check your connection.'));
      } else if (status === 401) {
        setError(t('Incorrect email or password.'));
      } else if (status === 403) {
        setError(t('Confirm your email first — check your inbox (and spam) for the link we sent.'));
        setUnconfirmed(true);
      } else if (status === 429) {
        setError(t('Too many attempts. Wait a few minutes and try again.'));
      } else {
        setError(t('Something went wrong. Try again.'));
      }
    } finally {
      setLoading(false);
    }
  }

  return (
    <AuthShell>
      <h1 className="auth-title">{t('Welcome back')}</h1>
      <p className="auth-subtitle">{t('Sign in to your account')}</p>
      {sessionExpired && !error && (
        <div className="warn-banner" role="status" style={{ marginBottom: 16 }}>{t('Your session expired. Please sign in again.')}</div>
      )}
      <form className="auth-form" onSubmit={handleSubmit}>
        <div className="form-field">
          <label className="form-label" htmlFor={`${id}-email`}>{t('Email')}</label>
          <input
            id={`${id}-email`}
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            disabled={loading}
            placeholder={t('you@school.edu')}
          />
        </div>
        <div className="form-field">
          <label className="form-label" htmlFor={`${id}-password`}>{t('Password')}</label>
          <div className="password-input-wrapper">
            <input
              id={`${id}-password`}
              type={showPassword ? 'text' : 'password'}
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={loading}
              placeholder="••••••••"
              aria-invalid={!!error}
              aria-describedby={error ? `${id}-err` : undefined}
            />
            <button
              type="button"
              className="password-toggle"
              onClick={() => setShowPassword(!showPassword)}
              aria-label={t('Show password')}
              aria-pressed={showPassword}
            >
              {showPassword ? <EyeOffIcon /> : <EyeIcon />}
            </button>
          </div>
          {error && <span id={`${id}-err`} className="form-error" role="alert">{error}</span>}
          <Link to="/forgot-password" className="auth-forgot">{t('Forgot your password?')}</Link>
        </div>
        {unconfirmed && <ResendConfirmation email={email} />}
        <button className="btn btn-primary" type="submit" disabled={loading} style={{ width: '100%', marginTop: 4 }}>
          {loading ? t('Signing in…') : t('Sign in')}
        </button>
      </form>
      <p className="auth-link">
        {t('Don\'t have an account?')} <Link to={`/register${nextQuery(searchParams.get('next'))}`}>{t('Sign up')}</Link>
      </p>
    </AuthShell>
  );
}
