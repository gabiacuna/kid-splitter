import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

interface BackLinkProps {
  children: ReactNode;
  /** Route to go to. Use this, or `onClick` for a back action that is not a plain route. */
  to?: string;
  onClick?: () => void;
}

/**
 * The one "way back" control on an inner page. It always sits in the same slot (.page-back),
 * so the page title lands at the same height on every page that uses it.
 */
export default function BackLink({ children, to, onClick }: BackLinkProps) {
  const content = (
    <>
      <span className="back-link-arrow" aria-hidden>←</span>
      {children}
    </>
  );
  return (
    <div className="page-back">
      {to ? (
        <Link to={to} className="back-link">{content}</Link>
      ) : (
        <button type="button" className="back-link" onClick={onClick}>{content}</button>
      )}
    </div>
  );
}
