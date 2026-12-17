import { Link } from 'react-router-dom';
import { useT } from '../i18n';
import AuthShell from '../components/AuthShell';

/** Unknown address: say so, and give a way back instead of silently redirecting. */
export default function NotFoundPage() {
  const t = useT();
  return (
    <AuthShell center>
      <h1 className="auth-title">{t('Page not found')}</h1>
      <p style={{ color: 'var(--text2)', marginTop: 8 }}>
        {t('This page doesn’t exist or may have moved.')}
      </p>
      <p className="auth-link" style={{ marginTop: 20 }}>
        <Link to="/cohorts">{t('Go to your cohorts')}</Link>
      </p>
    </AuthShell>
  );
}
