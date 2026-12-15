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
import { CARD_H, CARD_W, defaultPositions, loadPositions, savePositions, type Pos } from './layout';

/*
 * The whiteboard (design board 2B): students as cards, rules as lines. Click a student, then a
 * second one, and choose "together" or "apart". Click a line to change or delete its rule.
 * Dragging a card only moves it. Same rules list as the Lista view; everyone's changes are live.
 *
 * Two things kept the old board from behaving: nodes were rebuilt without their measured size on
 * every drag step (React Flow then hides a node until it measures it again, so every name vanished
 * while a card moved), and cards without a saved position were re-laid-out whenever the rules
 * changed. Cards now carry a fixed width/height, and a card's first position is remembered.
 */

const nodeTypes: NodeTypes = { student: StudentNode };
const CURSOR_SEND_MS = 50;      // ~20 per second
const CURSOR_STALE_MS = 5_000;
const DEFAULT_WEIGHT = 5;
const MINIMAP_FROM = 40;        // only big cohorts get a minimap
const DRAG_THRESHOLD = 5;       // px: a click with a little wobble is still a click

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

  // Positions: remembered per cohort in this browser; `drag` holds the card being moved. A card's
  // first (default) position is kept, so adding or removing rules never makes cards jump.
  const [saved, setSaved] = useState<Record<string, Pos>>(() => loadPositions(cohortId));
  const [drag, setDrag] = useState<Record<string, Pos>>({});
  const [base, setBase] = useState<Record<string, Pos>>(() => defaultPositions(students, binary));
  if (students.some((s) => !base[s.id])) {
    // New students (added while the board is open) go in a fresh row under everything else.
    const next = { ...base };
    let row = Math.max(0, ...Object.values(base).map((p) => p.y)) + 92;
    let col = 0;
    for (const s of students) {
      if (next[s.id]) continue;
      next[s.id] = { x: col * 210, y: row };
      col += 1;
      if (col >= 4) { col = 0; row += 92; }
    }
    setBase(next);
  }
  const positions = useMemo(() => ({ ...base, ...saved, ...drag }), [base, saved, drag]);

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
          ariaLabel: `${fullName(b.student_a_id)}, ${fullName(b.student_b_id)}: ${together ? t('together') : t('apart')}`,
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

  // Dragging only moves a card: it follows the pointer, and the layout is saved on drop.
  const onNodeDrag: OnNodeDrag<StudentFlowNode> = useCallback((_event, node) => {
    setDrag((prev) => ({ ...prev, [node.id]: { x: node.position.x, y: node.position.y } }));
  }, []);

  const onNodeDragStop: OnNodeDrag<StudentFlowNode> = (_event, node) => {
    const at = { x: node.position.x, y: node.position.y };
    setDrag((prev) => { const next = { ...prev }; delete next[node.id]; return next; });
    const next = { ...saved, [node.id]: at };
    setSaved(next);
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
      showToast(errorCode(e) === 'duplicate_rule' ? t('This rule already exists.') : t('Couldn’t create the rule. Try again.'), 'error');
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
          {!canEdit && t('View only: you can see the board, but not change the rules.')}
          {canEdit && picked && (<><b className="wb-chip">{pickedName}</b> {t('Now choose another student')}</>)}
          {canEdit && !picked && t('Click a student to give them a rule. Click a line to change it.')}
          {canEdit && <span className="sr-only"> {t('Keyboard users: use the list view.')}</span>}
        </p>
        <p className="wb-legend" aria-hidden="true">
          <span><i className="wb-key is-together" />{t('together')}</span>
          <span><i className="wb-key is-apart" />{t('apart')}</span>
          <span><i className="wb-key is-hard" />{t('required')}</span>
        </p>
      </div>
      <div
        className={`wb-board${canEdit ? '' : ' is-readonly'}${picked ? ' is-picking' : ''}`}
        role="region"
        tabIndex={-1}
        aria-label={t('Whiteboard: students and their rules')}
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
