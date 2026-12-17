import { flushSync } from 'react-dom';

/** Timing for layout switches: a touch above the usual 150–300ms for UI moves, so a big shift reads calmly. */
export const FLIP_MS = 320;
export const FLIP_EASE = 'cubic-bezier(0.25, 0, 0, 1)';
const EASE = FLIP_EASE;

/** False when the user asked for reduced motion or the browser cannot animate: switch instantly then. */
export function canAnimate() {
  return !window.matchMedia('(prefers-reduced-motion: reduce)').matches && typeof Element.prototype.animate === 'function';
}

/**
 * Animates a React state change that moves things around (FLIP: First, Last, Invert, Play).
 * Records where each element matching `selector` inside `root` is, applies the change synchronously, then
 * slides each element from its old place to its new one and grows or shrinks it from its old size.
 * Real elements move (no snapshots), so text never stretches and nothing is clipped.
 *
 * Elements matching `nestedIn` are positioned relative to their nearest `nestedIn` ancestor, since that
 * ancestor moves too. Elements that were hidden or new fade in. Elements off screen both before and
 * after are left alone, so a long list costs no more than a screenful.
 */
export function flip(root: HTMLElement | null, selector: string, apply: () => void, { nestedIn = '' } = {}) {
  if (!root || !canAnimate()) { apply(); return; }

  const els = [...root.querySelectorAll<HTMLElement>(selector)];
  // A second switch mid-animation starts from where things are drawn now: finish the old one first.
  for (const el of els) for (const a of el.getAnimations()) a.cancel();
  const first = new Map(els.map((el) => [el, el.getBoundingClientRect()]));

  flushSync(apply);

  const vh = window.innerHeight;
  const offScreen = (r: DOMRect) => r.bottom < 0 || r.top > vh;
  const parentOf = (el: HTMLElement) => (nestedIn ? el.parentElement?.closest<HTMLElement>(nestedIn) ?? null : null);
  const last = new Map<HTMLElement, DOMRect>();
  for (const el of root.querySelectorAll<HTMLElement>(selector)) last.set(el, el.getBoundingClientRect());

  for (const [el, b] of last) {
    if (b.width === 0 && b.height === 0) continue; // hidden now
    const a = first.get(el);
    if (!a || (a.width === 0 && a.height === 0)) { // new, or shown again
      if (!offScreen(b)) el.animate({ opacity: [0, 1] }, { duration: FLIP_MS, easing: 'ease-out', delay: FLIP_MS / 2, fill: 'backwards' });
      continue;
    }
    if (offScreen(a) && offScreen(b)) continue;
    const p = parentOf(el);
    const pa = p && first.get(p), pb = p && last.get(p);
    const dx = (a.left - (pa ? pa.left : 0)) - (b.left - (pb ? pb.left : 0));
    const dy = (a.top - (pa ? pa.top : 0)) - (b.top - (pb ? pb.top : 0));
    const dw = Math.abs(a.width - b.width) >= 1, dh = Math.abs(a.height - b.height) >= 1;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1 && !dw && !dh) continue;
    const from: Keyframe = { transform: `translate(${dx}px, ${dy}px)` }, to: Keyframe = { transform: 'none' };
    // Width and height are animated for real (box-sizing is border-box everywhere), so contents never distort.
    // A card's width is left to the layout: its children are laid out from it and animate on their own.
    if (dw && !el.matches(nestedIn || ':not(*)')) { from.width = `${a.width}px`; to.width = `${b.width}px`; }
    // While a grid's height is pinned, its rows must not stretch to fill it, or its children would drift.
    if (dh) {
      Object.assign(from, { height: `${a.height}px`, alignContent: 'start' });
      Object.assign(to, { height: `${b.height}px`, alignContent: 'start' });
    }
    el.animate([from, to], { duration: FLIP_MS, easing: EASE });
  }
}

/**
 * Slides a side panel out from behind (or back behind) a fixed edge: the panel's right edge when it is open.
 * `offset` is how far right of its open place the panel is when tucked away; the part past the edge is clipped,
 * so the panel seems to come out of the side. Same timing as flip(), so a matching offset makes it push the content.
 */
export function slidePanel(panel: HTMLElement, offset: number, dir: 'in' | 'out') {
  const tucked: Keyframe = { transform: `translateX(${offset}px)`, clipPath: `inset(0 ${offset}px 0 0)` };
  const shown: Keyframe = { transform: 'none', clipPath: 'inset(0 0 0 0)' };
  return panel.animate(dir === 'in' ? [tucked, shown] : [shown, tucked], { duration: FLIP_MS, easing: EASE, fill: dir === 'out' ? 'forwards' : 'none' });
}
