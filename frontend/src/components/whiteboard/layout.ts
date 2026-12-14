import type { BinaryConstraint, Student } from '../../lib/types';

/*
 * Card positions on the board. Stored per cohort in this browser only: a layout is not shared
 * data, and the entry holds student ids and coordinates, never names or other student details.
 */

export interface Pos { x: number; y: number }

/** Card size, in board units (matches the CSS). */
export const CARD_W = 156;
export const CARD_H = 48;

const COL_GAP = 210;
const ROW_GAP = 92;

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

/**
 * Where a card goes when nobody has moved it: one tidy grid, students with rules first and the
 * ones without any after a blank row, so the board reads as two groups.
 */
export function defaultPositions(students: Student[], binary: BinaryConstraint[]): Record<string, Pos> {
  const connected = new Set<string>();
  for (const b of binary) { connected.add(b.student_a_id); connected.add(b.student_b_id); }
  const withRules = students.filter((s) => connected.has(s.id));
  const without = students.filter((s) => !connected.has(s.id));
  const cols = Math.max(3, Math.min(8, Math.ceil(Math.sqrt(students.length * 1.8))));
  const out: Record<string, Pos> = {};
  withRules.forEach((s, i) => {
    out[s.id] = { x: (i % cols) * COL_GAP, y: Math.floor(i / cols) * ROW_GAP };
  });
  const startRow = withRules.length ? Math.ceil(withRules.length / cols) + 0.6 : 0;
  without.forEach((s, i) => {
    out[s.id] = { x: (i % cols) * COL_GAP, y: (startRow + Math.floor(i / cols)) * ROW_GAP };
  });
  return out;
}
