import { translate } from '../i18n';
import type { BinaryConstraint, ClassAssignment, Student } from './types';

export interface RosterMember { studentId: string; name: string; student?: Student }
export interface RosterClass { classNumber: number; members: RosterMember[] }

export const studentName = (s?: Student) => (s ? `${s.first_name} ${s.last_name}` : translate('[Removed student]'));

/** "Amara O." names, falling back to the full name where two would collide.
 *  Same rule as the backend's short_display_names(), so chips match explanations. */
export function shortNames(students: Student[]): Map<string, string> {
  const short = (s: Student) => (s.last_name ? `${s.first_name} ${s.last_name[0]}.` : s.first_name);
  const counts = new Map<string, number>();
  for (const s of students) counts.set(short(s), (counts.get(short(s)) ?? 0) + 1);
  return new Map(students.map((s) => [s.id, counts.get(short(s))! > 1 ? studentName(s) : short(s)]));
}

/** Classes in order, members sorted by last then first name. */
export function groupByClass(assignments: ClassAssignment[], students: Student[]): RosterClass[] {
  const byId = new Map(students.map((s) => [s.id, s]));
  const groups = new Map<number, RosterMember[]>();
  for (const a of assignments) {
    const student = byId.get(a.student_id);
    const list = groups.get(a.class_number) ?? [];
    list.push({ studentId: a.student_id, name: studentName(student), student });
    groups.set(a.class_number, list);
  }
  const key = (m: RosterMember) => (m.student ? `${m.student.last_name} ${m.student.first_name}` : '');
  return [...groups.entries()]
    .sort(([a], [b]) => a - b)
    .map(([classNumber, members]) => ({ classNumber, members: members.sort((a, b) => key(a).localeCompare(key(b))) }));
}

export interface PreferencePair {
  a: string; b: string; type: BinaryConstraint['type']; met: boolean;
  /** Strongest weight among the rules for this pair (0.1–10). */
  weight: number;
  /** Any rule for this pair is hard. */
  hard: boolean;
}

/** Together/separate pairs where both students are in this roster, deduped per type
 *  (duplicates keep the strongest weight, and count as hard if any is).
 *  `met` is whether this solution honours it (together → same class, separate → different classes). */
export function preferencePairs(binary: BinaryConstraint[], assignments: ClassAssignment[]): PreferencePair[] {
  const classOf = new Map(assignments.map((a) => [a.student_id, a.class_number]));
  const seen = new Map<string, PreferencePair>();
  const out: PreferencePair[] = [];
  for (const c of binary) {
    const ca = classOf.get(c.student_a_id), cb = classOf.get(c.student_b_id);
    if (ca === undefined || cb === undefined) continue;
    const k = `${c.type}|${[c.student_a_id, c.student_b_id].sort().join('|')}`;
    const prev = seen.get(k);
    if (prev) {
      prev.weight = Math.max(prev.weight, c.weight);
      prev.hard ||= c.is_hard;
      continue;
    }
    const pair: PreferencePair = {
      a: c.student_a_id, b: c.student_b_id, type: c.type, met: c.type === 'together' ? ca === cb : ca !== cb,
      weight: c.weight, hard: c.is_hard,
    };
    seen.set(k, pair);
    out.push(pair);
  }
  return out;
}

/** Line thickness (SVG units) for a pair on the preference map: ~1–6.5 by weight, hard rules thickest. */
export function pairStrokeWidth(pair: Pick<PreferencePair, 'weight' | 'hard'>): number {
  if (pair.hard) return 7.5;
  const w = Math.min(10, Math.max(0.1, pair.weight));
  return 0.8 + (w / 10) * 5.7;
}
