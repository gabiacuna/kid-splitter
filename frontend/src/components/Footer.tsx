import { useT } from '../i18n';
import { SUPPORT_URL } from '../lib/support';

export default function Footer() {
  const t = useT();
  if (!SUPPORT_URL) return null;

  return (
    <footer className="site-footer">
      <a
        className="coffee-btn"
        href={SUPPORT_URL}
        target="_blank"
        rel="noopener noreferrer"
      >
        <span className="material-symbols-outlined" aria-hidden>local_cafe</span>
        {t('Buy me a coffee')}
      </a>
      <span className="site-footer-note">{t('kid splitter is free. If it saved you time, you can support it here.')}</span>
    </footer>
  );
}
