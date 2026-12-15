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

/** v2: the board is now laid out by its rules; positions saved for the old grid don't apply. */
export const storageKey = (cohortId: string) => `kid-splitter.board.v2.${cohortId}`;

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

/** Where the unconnected students go: a tidy grid starting at `origin`. */
function grid(ids: string[], origin: Pos, cols: number): Record<string, Pos> {
  const out: Record<string, Pos> = {};
  ids.forEach((id, i) => {
    out[id] = { x: origin.x + (i % cols) * COL_GAP, y: origin.y + Math.floor(i / cols) * ROW_GAP };
  });
  return out;
}

/*
 * Force layout. Students with rules are laid out by their rules: a "together" rule is a spring
 * that pulls the pair close (stronger weight = shorter, stiffer spring; required = strongest), an
 * "apart" rule pushes the pair away until they are far apart. Every card also pushes every other
 * card a little so nothing piles up, and a weak pull to the middle keeps separate groups on screen.
 * Students without rules sit in a grid under the graph.
 *
 * The simulation runs on card centres in a space where x is squeezed by X_STRETCH: cards are wide,
 * so distances are measured as if they were round. It uses no randomness, so the same rules give
 * the same board.
 */

const X_STRETCH = 1.6;
const K = 105;                 // natural spacing between two cards (simulation units)
const APART_DIST = K * 2.6;    // an "apart" rule stops pushing beyond this
const GRAVITY = 0.8;
const HARD_STRENGTH = 1.6;     // a required rule counts a bit more than weight 10
const GAP = 18;                // minimum space between two cards (board units)

/** How strongly a rule acts: weight 0.1–10 mapped to 0.01–1, a required rule above that. */
export function ruleStrength(b: Pick<BinaryConstraint, 'weight' | 'is_hard'>): number {
  if (b.is_hard) return HARD_STRENGTH;
  return Math.min(1, Math.max(0.01, (b.weight ?? 1) / 10));
}

export interface LayoutOptions {
  /** Current positions (top-left): start from them so cards move as little as possible. */
  start?: Record<string, Pos>;
  /** Cards a teacher placed by hand: they stay put, and the rest arrange around them. */
  pinned?: Record<string, Pos>;
}

export function forceLayout(
  students: Pick<Student, 'id'>[],
  binary: BinaryConstraint[],
  { start = {}, pinned = {} }: LayoutOptions = {},
): Record<string, Pos> {
  const ids = students.map((s) => s.id);
  const present = new Set(ids);
  const rules = binary.filter((b) => b.student_a_id !== b.student_b_id
    && present.has(b.student_a_id) && present.has(b.student_b_id));
  const connected = new Set<string>();
  for (const b of rules) { connected.add(b.student_a_id); connected.add(b.student_b_id); }
  const graphIds = ids.filter((id) => connected.has(id));
  const loose = ids.filter((id) => !connected.has(id));
  const cols = Math.max(4, Math.min(8, Math.ceil(Math.sqrt(ids.length * 1.8))));

  if (graphIds.length === 0) {
    return { ...grid(loose, { x: 0, y: 0 }, cols), ...pinned };
  }

  // Simulation space: card centres, x squeezed.
  const toSim = (p: Pos) => ({ x: (p.x + CARD_W / 2) / X_STRETCH, y: p.y + CARD_H / 2 });
  const n = graphIds.length;
  const index = new Map(graphIds.map((id, i) => [id, i]));
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  const fixed = new Uint8Array(n);
  const placed = new Uint8Array(n);

  graphIds.forEach((id, i) => {
    const from = pinned[id] ?? start[id];
    if (!from) return;
    const p = toSim(from);
    xs[i] = p.x; ys[i] = p.y; placed[i] = 1;
    if (pinned[id]) fixed[i] = 1;
  });
  const warm = placed.reduce((a, v) => a + v, 0) > n / 2;

  // Cards with no position yet: next to a placed partner if they have one, otherwise on a
  // spiral around the middle. Golden-angle steps keep them from landing on each other.
  let cx = 0; let cy = 0; let count = 0;
  for (let i = 0; i < n; i++) if (placed[i]) { cx += xs[i]; cy += ys[i]; count++; }
  if (count) { cx /= count; cy /= count; }
  const GOLDEN = Math.PI * (3 - Math.sqrt(5));
  graphIds.forEach((id, i) => {
    if (placed[i]) return;
    const angle = i * GOLDEN;
    const partner = rules.find((b) => (b.student_a_id === id || b.student_b_id === id)
      && placed[index.get(b.student_a_id === id ? b.student_b_id : b.student_a_id)!]);
    if (partner) {
      const j = index.get(partner.student_a_id === id ? partner.student_b_id : partner.student_a_id)!;
      xs[i] = xs[j] + Math.cos(angle) * K; ys[i] = ys[j] + Math.sin(angle) * K;
    } else {
      const r = K * 0.9 * Math.sqrt(i + 1);
      xs[i] = cx + Math.cos(angle) * r; ys[i] = cy + Math.sin(angle) * r;
    }
    placed[i] = 1;
  });

  // The middle the board is pulled towards: where the cards already are.
  let mx = 0; let my = 0;
  for (let i = 0; i < n; i++) { mx += xs[i] / n; my += ys[i] / n; }

  const springs = rules.map((b) => ({
    i: index.get(b.student_a_id)!, j: index.get(b.student_b_id)!,
    together: b.type === 'together', s: ruleStrength(b),
  }));

  const iterations = warm ? 260 : 420;
  let temperature = warm ? K * 0.7 : K * 1.2;
  const cooling = Math.pow(0.02, 1 / iterations);   // ends at 2% of the start
  const dx = new Float64Array(n);
  const dy = new Float64Array(n);

  for (let it = 0; it < iterations; it++) {
    dx.fill(0); dy.fill(0);
    // Every card pushes every other one a little (K²/d).
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let ex = xs[i] - xs[j]; let ey = ys[i] - ys[j];
        let d2 = ex * ex + ey * ey;
        if (d2 < 0.01) { ex = (i - j) * 0.1 + 0.1; ey = 0.1; d2 = ex * ex + ey * ey; }
        const f = (K * K) / d2;                      // (K²/d) / d, times the unit vector
        dx[i] += ex * f; dy[i] += ey * f;
        dx[j] -= ex * f; dy[j] -= ey * f;
      }
    }
    // Rules.
    for (const { i, j, together, s } of springs) {
      const ex = xs[i] - xs[j]; const ey = ys[i] - ys[j];
      const d = Math.sqrt(ex * ex + ey * ey) || 0.1;
      let f: number;
      if (together) f = -(s * d) / K;               // pull: s·d²/K, as a factor on (ex, ey)
      else if (d < APART_DIST) f = (s * 2.2 * (APART_DIST - d)) / d;
      else continue;
      dx[i] += ex * f; dy[i] += ey * f;
      dx[j] -= ex * f; dy[j] -= ey * f;
    }
    // A weak pull to the middle keeps groups that share no rule from drifting off.
    for (let i = 0; i < n; i++) { dx[i] -= (xs[i] - mx) * GRAVITY; dy[i] -= (ys[i] - my) * GRAVITY; }
    for (let i = 0; i < n; i++) {
      if (fixed[i]) continue;
      const len = Math.sqrt(dx[i] * dx[i] + dy[i] * dy[i]);
      if (len === 0) continue;
      const step = Math.min(len, temperature);
      xs[i] += (dx[i] / len) * step;
      ys[i] += (dy[i] / len) * step;
    }
    temperature *= cooling;
  }

  // Back to board units (top-left corners).
  const out: Record<string, Pos> = {};
  graphIds.forEach((id, i) => {
    out[id] = { x: xs[i] * X_STRETCH - CARD_W / 2, y: ys[i] - CARD_H / 2 };
  });
  // Cards dropped by hand (with rules or without) stay put; the others make room for them.
  const loosePinned = loose.filter((id) => pinned[id]);
  for (const id of loosePinned) out[id] = { ...pinned[id] };
  separate(out, new Set(ids.filter((id) => pinned[id])));

  // Students without rules: a grid under the graph, left-aligned with it.
  const looseFree = loose.filter((id) => !pinned[id]);
  const graph = graphIds.map((id) => out[id]);
  const left = Math.min(...graph.map((p) => p.x));
  const bottom = Math.max(...graph.map((p) => p.y + CARD_H));
  Object.assign(out, grid(looseFree, { x: left, y: bottom + ROW_GAP }, cols));
  return out;
}

/** Push overlapping cards apart (along the shorter axis); pinned cards never move. */
function separate(pos: Record<string, Pos>, pinned: Set<string>): void {
  const ids = Object.keys(pos);
  for (let pass = 0; pass < 40; pass++) {
    let moved = false;
    for (let a = 0; a < ids.length; a++) {
      for (let b = a + 1; b < ids.length; b++) {
        const p = pos[ids[a]]; const q = pos[ids[b]];
        const ox = CARD_W + GAP - Math.abs(p.x - q.x);
        const oy = CARD_H + GAP - Math.abs(p.y - q.y);
        if (ox <= 0 || oy <= 0) continue;
        moved = true;
        const pa = pinned.has(ids[a]); const pb = pinned.has(ids[b]);
        if (pa && pb) continue;
        const share = pa ? [0, 1] : pb ? [1, 0] : [0.5, 0.5];
        if (oy <= ox) {
          const dir = p.y < q.y || (p.y === q.y && a < b) ? -1 : 1;
          p.y += dir * oy * share[0]; q.y -= dir * oy * share[1];
        } else {
          const dir = p.x < q.x || (p.x === q.x && a < b) ? -1 : 1;
          p.x += dir * ox * share[0]; q.x -= dir * ox * share[1];
        }
      }
    }
    if (!moved) break;
  }
}
