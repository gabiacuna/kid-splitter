import { useT } from '../i18n';
import { SUPPORT_URL } from '../lib/support';
import { TipJarIcon } from './Icons';

export default function Footer() {
  const t = useT();
  if (!SUPPORT_URL) return null;

  return (
    <footer className="site-footer">
      <a
        className="tip-btn"
        href={SUPPORT_URL}
        target="_blank"
        rel="noopener noreferrer"
      >
        <TipJarIcon />
        {t('Leave a tip')}
      </a>
      <span className="site-footer-note">{t('kid splitter is free. If it saved you time, you can support it here.')}</span>
    </footer>
  );
}
