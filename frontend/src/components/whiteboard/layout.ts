import type { BinaryConstraint, Student } from '../../lib/types';

/*
 * Card positions on the board. Stored per cohort in this browser only: a layout is not shared
 * data, and the entry holds student ids and coordinates, never names or other student details.
 */

export interface Pos { x: number; y: number }

/** Card size, in board units (matches the CSS). */
export const CARD_W = 176;
export const CARD_H = 64;

const COLS = 4;
const COL_GAP = 240;
const ROW_GAP = 120;
/** Students with no rules sit in one column to the right (design board 2B). */
const SIDE_X = COLS * COL_GAP + 80;

export const storageKey = (cohortId: string) => `kid-splitter.board.${cohortId}`;

export function loadPositions(cohortId: string): Record<string, Pos> {
  try {
    const raw = window.localStorage.getItem(storageKey(cohortId));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, Pos> = {};
    for (const [id, v] of Object.entries(parsed as Record<string, unknown>)) {
      const p = v as Partial<Pos> | null;
      if (p && typeof p.x === 'number' && typeof p.y === 'number') out[id] = { x: p.x, y: p.y };
    }
    return out;
  } catch {
    return {};
  }
}

export function savePositions(cohortId: string, positions: Record<string, Pos>): void {
  try {
    window.localStorage.setItem(storageKey(cohortId), JSON.stringify(positions));
  } catch {
    // Storage full or blocked: the layout just isn't remembered.
  }
}

/** Where a card goes when nobody has moved it: connected students in a grid, the rest in a column. */
export function defaultPositions(students: Student[], binary: BinaryConstraint[]): Record<string, Pos> {
  const connected = new Set<string>();
  for (const b of binary) { connected.add(b.student_a_id); connected.add(b.student_b_id); }
  const out: Record<string, Pos> = {};
  let i = 0;
  let j = 0;
  for (const s of students) {
    if (connected.has(s.id)) {
      out[s.id] = { x: 40 + (i % COLS) * COL_GAP, y: 40 + Math.floor(i / COLS) * ROW_GAP };
      i += 1;
    } else {
      out[s.id] = { x: SIDE_X, y: 40 + j * (CARD_H + 24) };
      j += 1;
    }
  }
  return out;
}
