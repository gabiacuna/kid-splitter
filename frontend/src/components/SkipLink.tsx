import { useT } from '../i18n';

/** First focusable element on the page: jumps keyboard users past the navigation to <main>. */
export default function SkipLink() {
  const t = useT();
  return <a href="#main-content" className="skip-link">{t('Skip to content')}</a>;
}
