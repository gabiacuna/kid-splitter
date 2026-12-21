import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  Background, MiniMap, ReactFlow, ReactFlowProvider, ViewportPortal, useReactFlow,
  type Edge, type EdgeMouseHandler, type NodeMouseHandler, type NodeTypes, type OnNodeDrag,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import './whiteboard.css';
import api from '../../lib/api';
import type { BinaryConstraint, Student } from '../../lib/types';
import { shortNames } from '../../lib/roster';
import { validationKey } from '../../lib/queryKeys';
import { useLive } from '../../hooks/useCohortChannel';
import { errorCode } from '../../lib/errors';
import { useT } from '../../i18n';
import { useToast } from '../Toast';
import { FitViewIcon, MinusIcon, PlusIcon } from '../Icons';
import StudentNode, { type StudentFlowNode } from './StudentNode';
import RulePopover from './RulePopover';
import { CARD_H, CARD_W, forceLayout, loadPositions, savePositions, type Pos } from './layout';

/*
 * The whiteboard (design board 2B): students as cards, rules as lines. Click a student, then a
 * second one, and choose "together" or "apart". Click a line to change or delete its rule.
 * Same rules list as the Lista view; everyone's changes are live.
 *
 * Cards are laid out by their rules (see `forceLayout`): "together" pulls a pair close, harder the
 * heavier the rule; "apart" pushes them away. When the rules change the board settles again from
 * where it is, so cards glide a little instead of jumping. A card dragged by hand stays where it
 * was dropped (in this browser) and the rest arrange around it; "Re-arrange" lets go of all of them.
 *
 * Cards carry a fixed width/height: without it React Flow hides a node until it measures it again,
 * and every name would vanish on each animation frame or drag step.
 */

const nodeTypes: NodeTypes = { student: StudentNode };
const CURSOR_SEND_MS = 50;      // ~20 per second
const CURSOR_STALE_MS = 5_000;
const DEFAULT_WEIGHT = 5;
const MINIMAP_FROM = 40;        // only big cohorts get a minimap
const DRAG_THRESHOLD = 5;       // px: a click with a little wobble is still a click
const SETTLE_MS = 600;          // how long cards take to glide to their new places

interface Props {
  cohortId: string;
  students: Student[];
  binary: BinaryConstraint[];
  canEdit: boolean;
}

/** `pair` = choosing the type for a new rule; `rule` = editing an existing one. */
type PopoverState =
  | { kind: 'pair'; a: string; b: string; x: number; y: number }
  | { kind: 'rule'; ruleId: string; x: number; y: number };

function Board({ cohortId, students, binary, canEdit }: Props) {
  const t = useT();
  const qc = useQueryClient();
  const { showToast } = useToast();
  const { onCursor, sendCursor, me: meId, people, recentlyAdded } = useLive();
  const flow = useReactFlow();
  const names = useMemo(() => shortNames(students), [students]);
  const fullName = useCallback((id: string) => {
    const s = students.find((x) => x.id === id);
    return s ? `${s.first_name} ${s.last_name}` : '?';
  }, [students]);
  const ids = useMemo(() => students.map((s) => s.id), [students]);

  // Positions. `pins` are cards a teacher dragged (remembered per cohort in this browser), `shown`
  // is where the cards are drawn now (it glides towards each new layout), `drag` the card in hand.
  const [pins, setPins] = useState<Record<string, Pos>>(() => loadPositions(cohortId));
  const [drag, setDrag] = useState<Record<string, Pos>>({});
  const [shown, setShown] = useState<Record<string, Pos>>(() => forceLayout(students, binary, { pinned: pins }));
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const [fresh, setFresh] = useState(0);         // bumped by "Re-arrange": lay out from scratch
  const fitAfter = useRef(false);

  // Only what moves cards: the students, the rules' ends/type/strength, and the pins.
  const layoutKey = useMemo(() => JSON.stringify([
    ids,
    binary.map((b) => [b.id, b.student_a_id, b.student_b_id, b.type, b.weight, b.is_hard]).sort(),
    pins,
    fresh,
  ]), [ids, binary, pins, fresh]);
  const firstKey = useRef(layoutKey);
  const latest = useRef({ students, binary, pins, fresh });
  latest.current = { students, binary, pins, fresh };
  const lastFresh = useRef(fresh);
  useEffect(() => {
    if (layoutKey === firstKey.current) return;
    firstKey.current = '';
    const { students: st, binary: bin, pins: pn, fresh: fr } = latest.current;
    const scratch = fr !== lastFresh.current;
    lastFresh.current = fr;
    const from = shownRef.current;
    const target = forceLayout(st, bin, { pinned: pn, start: scratch ? undefined : from });
    const done = () => {
      if (!fitAfter.current) return;
      fitAfter.current = false;
      flow.fitView({ padding: 0.15, maxZoom: 1, duration: 250 });
    };
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setShown(target);
      requestAnimationFrame(done);
      return;
    }
    const t0 = performance.now();
    let frame = requestAnimationFrame(function step(now) {
      const k = Math.min(1, (now - t0) / SETTLE_MS);
      const e = 1 - Math.pow(1 - k, 3);          // ease-out
      const next: Record<string, Pos> = {};
      for (const [id, p] of Object.entries(target)) {
        const a = from[id] ?? p;
        next[id] = { x: a.x + (p.x - a.x) * e, y: a.y + (p.y - a.y) * e };
      }
      setShown(next);
      if (k < 1) frame = requestAnimationFrame(step);
      else done();
    });
    return () => cancelAnimationFrame(frame);
  }, [layoutKey, flow]);

  const positions = useMemo(() => ({ ...shown, ...drag }), [shown, drag]);

  function rearrange() {
    setPins({});
    savePositions(cohortId, {});
    fitAfter.current = true;
    setFresh((n) => n + 1);
  }

  const [picked, setPicked] = useState<string | null>(null);
  const [popover, setPopover] = useState<PopoverState | null>(null);
  const [created, setCreated] = useState<BinaryConstraint | null>(null);

  const connected = useMemo(() => {
    const set = new Set<string>();
    for (const b of binary) { set.add(b.student_a_id); set.add(b.student_b_id); }
    return set;
  }, [binary]);

  const openRule = popover?.kind === 'rule'
    ? (binary.find((b) => b.id === popover.ruleId) ?? (created?.id === popover.ruleId ? created : undefined))
    : undefined;
  const inRule = useMemo(() => {
    if (popover?.kind === 'pair') return new Set([popover.a, popover.b]);
    if (openRule) return new Set([openRule.student_a_id, openRule.student_b_id]);
    return new Set<string>();
  }, [popover, openRule]);

  const nodes = useMemo<StudentFlowNode[]>(() => students.map((s) => ({
    id: s.id,
    type: 'student',
    position: positions[s.id] ?? { x: 0, y: 0 },
    // An explicit size means React Flow never has to hide a card while it measures it.
    width: CARD_W,
    height: CARD_H,
    measured: { width: CARD_W, height: CARD_H },
    draggable: canEdit,
    selectable: false,
    focusable: false,
    data: {
      label: names.get(s.id) ?? s.first_name,
      fullName: `${s.first_name} ${s.last_name}`,
      muted: !connected.has(s.id) && picked !== s.id,
      picked: picked === s.id,
      inRule: inRule.has(s.id),
      isNew: recentlyAdded.has(`student:${s.id}`),
    },
  })), [students, positions, canEdit, names, connected, picked, inRule, recentlyAdded]);

  const openRuleId = popover?.kind === 'rule' ? popover.ruleId : null;
  // With a student selected (or a pair/rule open), only the lines that touch it stay strong;
  // the rest fade so a dense board stays readable.
  const pairOpen = popover?.kind === 'pair' ? popover : null;
  const edges = useMemo<Edge[]>(() => {
    const present = new Set(ids);
    const focused = (b: BinaryConstraint) => {
      if (openRuleId) return b.id === openRuleId;
      if (picked) return b.student_a_id === picked || b.student_b_id === picked;
      if (pairOpen) return [b.student_a_id, b.student_b_id].some((s) => s === pairOpen.a || s === pairOpen.b);
      return true;
    };
    return binary
      .filter((b) => present.has(b.student_a_id) && present.has(b.student_b_id))
      .map((b) => {
        const together = b.type === 'together';
        return {
          id: b.id,
          source: b.student_a_id,
          target: b.student_b_id,
          type: 'straight',
          focusable: false,
          selectable: false,
          interactionWidth: 22,
          ariaLabel: `${fullName(b.student_a_id)}, ${fullName(b.student_b_id)}: ${together ? t('together') : t('separate')}`,
          className: `wb-rule ${together ? 'is-together' : 'is-apart'}${b.is_hard ? ' is-hard' : ''}${b.id === openRuleId ? ' is-open' : ''}${focused(b) ? '' : ' is-dim'}`,
        };
      });
  }, [binary, ids, t, fullName, openRuleId, picked, pairOpen]);

  // Live cursors from the other teachers (5 s without a move and they fade out).
  const [cursors, setCursors] = useState<Record<string, { x: number; y: number; at: number }>>({});
  useEffect(() => onCursor((m) => {
    if (m.teacher_id === meId) return;
    setCursors((prev) => ({ ...prev, [m.teacher_id]: { x: m.x, y: m.y, at: Date.now() } }));
  }), [onCursor, meId]);
  useEffect(() => {
    const timer = setInterval(() => {
      const cutoff = Date.now() - CURSOR_STALE_MS;
      setCursors((prev) => {
        const kept = Object.entries(prev).filter(([, c]) => c.at > cutoff);
        return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept);
      });
    }, 1_000);
    return () => clearInterval(timer);
  }, []);

  // Our own pointer, sent at most ~20 times a second (the last position is always sent).
  const lastSent = useRef(0);
  const pending = useRef<{ x: number; y: number } | null>(null);
  const trailing = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (trailing.current) clearTimeout(trailing.current); }, []);
  function onPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const p = flow.screenToFlowPosition({ x: e.clientX, y: e.clientY });
    pending.current = p;
    const wait = CURSOR_SEND_MS - (Date.now() - lastSent.current);
    if (wait <= 0) {
      lastSent.current = Date.now();
      sendCursor(p.x, p.y);
    } else if (!trailing.current) {
      trailing.current = setTimeout(() => {
        trailing.current = null;
        lastSent.current = Date.now();
        if (pending.current) sendCursor(pending.current.x, pending.current.y);
      }, wait);
    }
  }

  // A dragged card follows the pointer; on drop it is pinned there and the rest settle around it.
  const onNodeDrag: OnNodeDrag<StudentFlowNode> = useCallback((_event, node) => {
    setDrag((prev) => ({ ...prev, [node.id]: { x: node.position.x, y: node.position.y } }));
  }, []);

  const onNodeDragStop: OnNodeDrag<StudentFlowNode> = (_event, node) => {
    const at = { x: node.position.x, y: node.position.y };
    setDrag((prev) => { const next = { ...prev }; delete next[node.id]; return next; });
    setShown((prev) => ({ ...prev, [node.id]: at }));
    const next = { ...pins, [node.id]: at };
    setPins(next);
    savePositions(cohortId, Object.fromEntries(ids.filter((id) => next[id]).map((id) => [id, next[id]])));
  };

  const closePopover = useCallback(() => { setPopover(null); setPicked(null); }, []);

  // Esc drops a half-made choice (the popover handles its own Esc).
  useEffect(() => {
    if (!picked || popover) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setPicked(null); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [picked, popover]);

  // Click one student, then another: ask what kind of rule. A pair that already has a rule opens it.
  const onNodeClick: NodeMouseHandler = (event, node) => {
    if (!canEdit) return;
    if (!picked || picked === node.id) {
      setPicked(picked === node.id ? null : node.id);
      return;
    }
    const existing = binary.find((b) =>
      (b.student_a_id === picked && b.student_b_id === node.id) || (b.student_a_id === node.id && b.student_b_id === picked));
    const at = { x: event.clientX, y: event.clientY };
    setPopover(existing ? { kind: 'rule', ruleId: existing.id, ...at } : { kind: 'pair', a: picked, b: node.id, ...at });
    setPicked(null);
  };

  const onEdgeClick: EdgeMouseHandler = (event, edge) => {
    if (!canEdit) return;
    setPicked(null);
    setPopover({ kind: 'rule', ruleId: edge.id, x: event.clientX, y: event.clientY });
  };

  async function createRule(type: BinaryConstraint['type']) {
    if (popover?.kind !== 'pair') return;
    const { a, b, x, y } = popover;
    try {
      const res = await api.post<BinaryConstraint>(`/cohorts/${cohortId}/constraints/binary`, {
        student_a_id: a, student_b_id: b, type, is_hard: false, weight: DEFAULT_WEIGHT,
      });
      setCreated(res.data);
      qc.invalidateQueries({ queryKey: ['constraints', cohortId] });
      qc.invalidateQueries({ queryKey: validationKey(cohortId) });
      // The same popover now lets them make it required or set its weight.
      setPopover({ kind: 'rule', ruleId: res.data.id, x, y });
    } catch (e) {
      showToast(errorCode(e) === 'duplicate_rule' ? t('This preference already exists.') : t('Couldn’t create the preference. Try again.'), 'error');
    }
  }

  if (students.length === 0) {
    return <p className="wb-empty">{t('Add students to see them here.')}</p>;
  }

  const pickedName = picked ? (names.get(picked) ?? fullName(picked)) : '';

  return (
    <div className="wb">
      <div className="wb-top">
        <p className="wb-hint" aria-live="polite">
          {!canEdit && t('View only: you can see the board, but not change the preferences.')}
          {canEdit && picked && (<><b className="wb-chip">{pickedName}</b> {t('Now choose another student')}</>)}
          {canEdit && !picked && t('Click a student to give them a preference. Click a line to change it.')}
          {canEdit && <span className="sr-only"> {t('Keyboard users: use the list view.')}</span>}
        </p>
        <p className="wb-legend" aria-hidden="true">
          <span><i className="wb-key is-together" />{t('together')}</span>
          <span><i className="wb-key is-apart" />{t('separate')}</span>
          <span><i className="wb-key is-hard" />{t('required')}</span>
        </p>
        <button
          type="button"
          className="wb-link-btn"
          onClick={rearrange}
          title={t('Lay the board out again from its preferences, letting go of cards you moved')}
        >
          {t('Re-arrange')}
        </button>
      </div>
      <div
        className={`wb-board${canEdit ? '' : ' is-readonly'}${picked ? ' is-picking' : ''}`}
        role="region"
        tabIndex={-1}
        aria-label={t('Whiteboard: students and their preferences')}
        onPointerMove={onPointerMove}
      >
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodeDrag={onNodeDrag}
          onNodeDragStop={onNodeDragStop}
          onNodeClick={onNodeClick}
          onEdgeClick={onEdgeClick}
          onPaneClick={closePopover}
          fitView
          fitViewOptions={{ padding: 0.15, maxZoom: 1 }}
          minZoom={0.3}
          maxZoom={1.5}
          nodeDragThreshold={DRAG_THRESHOLD}
          nodesDraggable={canEdit}
          nodesConnectable={false}
          nodesFocusable={false}
          edgesFocusable={false}
          elementsSelectable={false}
          selectNodesOnDrag={false}
          disableKeyboardA11y
          panOnDrag
          proOptions={{ hideAttribution: true }}
        >
          <Background gap={28} size={1.5} />
          {students.length > MINIMAP_FROM && <MiniMap pannable zoomable ariaLabel={t('Overview')} />}
          <ViewportPortal>
            {Object.entries(cursors).map(([teacherId, c]) => {
              const person = people.find((p) => p.teacherId === teacherId);
              if (!person) return null;
              return (
                <div key={teacherId} className={`wb-cursor presence-tone-${person.tone}`} style={{ transform: `translate(${c.x}px, ${c.y}px)` }}>
                  <svg width="14" height="14" viewBox="0 0 20 20" aria-hidden="true">
                    <path d="M2 2 L17 9 L10 11 L7 18 Z" stroke="var(--card)" strokeWidth="1.5" strokeLinejoin="round" />
                  </svg>
                  {/* Re-keyed on every move so the name shows while they move, then fades. */}
                  <span key={c.at} className="wb-cursor-name">{person.name}</span>
                </div>
              );
            })}
          </ViewportPortal>
        </ReactFlow>
        <div className="wb-zoom" role="group" aria-label={t('Zoom')}>
          <button type="button" onClick={() => flow.zoomIn({ duration: 150 })} aria-label={t('Zoom in')}>
            <PlusIcon />
          </button>
          <button type="button" onClick={() => flow.zoomOut({ duration: 150 })} aria-label={t('Zoom out')}>
            <MinusIcon />
          </button>
          <button type="button" onClick={() => flow.fitView({ padding: 0.15, maxZoom: 1, duration: 200 })} aria-label={t('Fit all students')}>
            <FitViewIcon />
          </button>
        </div>
      </div>
      {canEdit && popover?.kind === 'pair' && (
        <RulePopover
          key="pair"
          cohortId={cohortId}
          label={t('{a} and {b}', { a: fullName(popover.a), b: fullName(popover.b) })}
          x={popover.x}
          y={popover.y}
          onChoose={createRule}
          onClose={closePopover}
        />
      )}
      {canEdit && openRule && popover?.kind === 'rule' && (
        <RulePopover
          key={`rule-${openRule.id}`}
          cohortId={cohortId}
          rule={openRule}
          label={t('{a} and {b}', { a: fullName(openRule.student_a_id), b: fullName(openRule.student_b_id) })}
          x={popover.x}
          y={popover.y}
          onClose={closePopover}
        />
      )}
    </div>
  );
}

/** The board with its own React Flow context (it needs `useReactFlow`). */
export default function Whiteboard(props: Props) {
  return (
    <ReactFlowProvider>
      <Board {...props} />
    </ReactFlowProvider>
  );
}
