import type { ReactNode } from 'react';
import BackLink from './BackLink';

interface PageHeaderProps {
  title: ReactNode;
  /** One line of help text under the title. */
  subtitle?: ReactNode;
  /** A row of small facts under the title (counts, score, badges). Children are spaced evenly. */
  meta?: ReactNode;
  /** Buttons on the right. They wrap under the title on narrow screens. */
  actions?: ReactNode;
  /** The way back, shown above the title in the fixed .page-back slot. */
  back?: { label: ReactNode; to?: string; onClick?: () => void };
  /** Lays the title out as a flex row, for titles that hold a control (e.g. an inline editor). */
  titleRow?: boolean;
}

/**
 * The header of an inner page: optional back link, title, subtitle or meta row, and actions.
 * Every page uses it, so the title, spacing and buttons line up from page to page.
 */
export default function PageHeader({ title, subtitle, meta, actions, back, titleRow }: PageHeaderProps) {
  return (
    <>
      {back && <BackLink to={back.to} onClick={back.onClick}>{back.label}</BackLink>}
      <div className="page-header">
        <div className="page-header-text">
          <h1 className={`page-title${titleRow ? ' page-title-row' : ''}`}>{title}</h1>
          {subtitle && <p className="page-subtitle">{subtitle}</p>}
          {meta && <div className="page-meta">{meta}</div>}
        </div>
        {actions && <div className="page-actions">{actions}</div>}
      </div>
    </>
  );
}
