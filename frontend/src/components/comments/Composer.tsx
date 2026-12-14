import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { CohortMember, CommentSuggestion } from '../../lib/types';
import { COMMENT_MAX_LENGTH, diffSuggestion, mentionIdsIn, type CurrentRule } from '../../lib/comments';
import { displayName } from '../../lib/avatars';
import { useT } from '../../i18n';

const MAX_OPTIONS = 6;

export interface ComposerSubmit {
  body: string;
  mention_ids: string[];
  suggestion?: CommentSuggestion;
}

interface Props {
  label: string;
  placeholder: string;
  submitLabel: string;
  members: CohortMember[];
  compact?: boolean;
  /** Bumped by the parent (e.g. a rule's bubble click) to move the caret here. */
  focusKey?: number;
  /** Rule targets only: offers "Sugerir un cambio" with the rule's current values. */
  suggest?: { kind: 'binary' | 'unary'; current: CurrentRule };
  /** Resolves to null when posted (the composer clears), or to the error to show. */
  onSubmit: (v: ComposerSubmit) => Promise<string | null>;
  onCancel?: () => void;
}

/** Text box for comments and replies, with @-mention autocomplete from the cohort's members. */
export default function Composer({ label, placeholder, submitLabel, members, compact = false, focusKey, suggest, onSubmit, onCancel }: Props) {
  const t = useT();
  const uid = useId();
  const fieldId = `${uid}-text`;
  const listId = `${uid}-mentions`;
  const taRef = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState('');
  // Where the "@" being typed starts, and what has been typed after it.
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [suggestOn, setSuggestOn] = useState(false);
  const [draft, setDraft] = useState<CommentSuggestion>({});
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const options = useMemo(() => {
    if (!mention) return [];
    const q = mention.query.toLowerCase();
    return members
      .filter((m) => displayName(m).toLowerCase().includes(q) || m.email.toLowerCase().includes(q))
      .slice(0, MAX_OPTIONS);
  }, [mention, members]);
  const open = options.length > 0;
  const active = Math.min(activeIndex, Math.max(0, options.length - 1));

  useEffect(() => {
    if (focusKey) taRef.current?.focus();
  }, [focusKey]);

  const suggestion = suggestOn && suggest ? diffSuggestion(draft, suggest.current) : null;
  const suggestionEmpty = suggestion !== null && Object.keys(suggestion).length === 0;
  const trimmed = text.trim();
  const canSend = trimmed.length > 0 && trimmed.length <= COMMENT_MAX_LENGTH && !suggestionEmpty && !sending;

  function onChange(value: string, caret: number) {
    setText(value);
    setError(null);
    // Names can have spaces ("@María José"), so the query runs to the caret, up to the next "@".
    const m = /(?:^|\s)@([^@\n]{0,40})$/.exec(value.slice(0, caret));
    setMention(m ? { start: caret - m[1].length - 1, query: m[1] } : null);
    setActiveIndex(0);
  }

  function pick(m: CohortMember) {
    if (!mention) return;
    const caret = taRef.current?.selectionStart ?? text.length;
    const insert = `@${displayName(m)} `;
    const next = text.slice(0, mention.start) + insert + text.slice(caret);
    const pos = mention.start + insert.length;
    setText(next);
    setMention(null);
    requestAnimationFrame(() => {
      taRef.current?.focus();
      taRef.current?.setSelectionRange(pos, pos);
    });
  }

  async function send() {
    if (!canSend) return;
    setSending(true);
    const result = await onSubmit({
      body: trimmed,
      mention_ids: mentionIdsIn(trimmed, members),
      suggestion: suggestion && Object.keys(suggestion).length > 0 ? suggestion : undefined,
    });
    setSending(false);
    if (result === null) {
      setText('');
      setMention(null);
      setSuggestOn(false);
      setDraft({});
    } else {
      setError(result);
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (open) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setActiveIndex((active + 1) % options.length); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setActiveIndex((active - 1 + options.length) % options.length); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pick(options[active]); return; }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setMention(null); return; }
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); void send(); }
  }

  const draftType = draft.type ?? suggest?.current.type ?? 'together';
  const draftHard = draft.is_hard ?? suggest?.current.is_hard ?? false;
  const draftWeight = draft.weight ?? suggest?.current.weight ?? 5;

  return (
    <form className={`composer${compact ? ' composer-compact' : ''}`} onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <label className="composer-label" htmlFor={fieldId}>{label}</label>
      <div className="composer-field">
        <textarea
          id={fieldId}
          ref={taRef}
          rows={compact ? 2 : 3}
          value={text}
          maxLength={COMMENT_MAX_LENGTH}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value, e.target.selectionStart ?? e.target.value.length)}
          onKeyDown={onKeyDown}
          onBlur={() => setMention(null)}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open ? `${listId}-${active}` : undefined}
        />
        {open && (
          <ul id={listId} role="listbox" className="mention-list" aria-label={t('People in this cohort')}>
            {options.map((m, i) => (
              <li
                key={m.teacher_id}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                className={`mention-option${i === active ? ' active' : ''}`}
                onMouseDown={(e) => { e.preventDefault(); pick(m); }}
                onMouseEnter={() => setActiveIndex(i)}
              >
                <span className="mention-option-name">{displayName(m)}</span>
                <span className="mention-option-email">{m.email}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {suggest && (
        <div className="composer-suggest">
          <label className="comments-check">
            <input type="checkbox" checked={suggestOn} onChange={(e) => setSuggestOn(e.target.checked)} />
            {t('Suggest a change')}
          </label>
          {suggestOn && (
            <fieldset className="suggest-fields">
              <legend className="sr-only">{t('Suggested change')}</legend>
              {suggest.kind === 'binary' && (
                <label className="suggest-field">
                  <span>{t('Type')}</span>
                  <select value={draftType} onChange={(e) => setDraft((d) => ({ ...d, type: e.target.value as 'together' | 'separate' }))}>
                    <option value="together">{t('Together')}</option>
                    <option value="separate">{t('Separate')}</option>
                  </select>
                </label>
              )}
              <label className="comments-check">
                <input type="checkbox" checked={draftHard} onChange={(e) => setDraft((d) => ({ ...d, is_hard: e.target.checked }))} />
                {t('Hard')}
              </label>
              <label className="suggest-field">
                <span>{t('Weight')}</span>
                <input
                  type="range" min={1} max={10} step={1} value={draftWeight} disabled={draftHard}
                  aria-label={t('Weight (1–10)')}
                  onChange={(e) => setDraft((d) => ({ ...d, weight: Number(e.target.value) }))}
                />
                <span className="weight-value" aria-hidden>{draftWeight}</span>
              </label>
              {suggestionEmpty && <p className="form-hint">{t('Change at least one setting to suggest it.')}</p>}
            </fieldset>
          )}
        </div>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="composer-actions">
        {onCancel && <button type="button" className="btn btn-secondary btn-sm" onClick={onCancel}>{t('Cancel')}</button>}
        <button type="submit" className="btn btn-primary btn-sm" disabled={!canSend}>
          {sending ? t('Sending…') : submitLabel}
        </button>
      </div>
    </form>
  );
}
