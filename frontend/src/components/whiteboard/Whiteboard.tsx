import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  Background, ReactFlow, ReactFlowProvider, ViewportPortal, useReactFlow,
  type Edge, type EdgeMouseHandler, type NodeTypes, type OnNodeDrag,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import api from '../../lib/api';
import type { BinaryConstraint, Student } from '../../lib/types';
import { shortNames } from '../../lib/roster';
import { validationKey } from '../../lib/queryKeys';
import { useLive } from '../../hooks/useCohortChannel';
import { useT } from '../../i18n';
import { useToast } from '../Toast';
import StudentNode, { type StudentFlowNode } from './StudentNode';
import RulePopover from './RulePopover';
import { CARD_H, CARD_W, defaultPositions, loadPositions, savePositions, type Pos } from './layout';

/*
 * The whiteboard (design board 2B): students as cards, rules as lines. Drag a card onto another to
 * create a "together" rule; click a line to change or delete it. Same rules list as the Lista view.
 * Everyone's cards and rules update live; pointers are shared as cursors (see useCohortChannel).
 */

const nodeTypes: NodeTypes = { student: StudentNode };
const CURSOR_SEND_MS = 50;      // ~20 per second
const CURSOR_STALE_MS = 5_000;
const DEFAULT_WEIGHT = 5;

interface Props {
  cohortId: string;
  students: Student[];
  binary: BinaryConstraint[];
  canEdit: boolean;
}

interface PopoverState { ruleId: string; x: number; y: number }

/** Which card the dragged one was dropped on, if any (centre of the dragged card inside another card). */
function dropTarget(dragged: Pos, id: string, positions: Record<string, Pos>, ids: string[]): string | null {
  const cx = dragged.x + CARD_W / 2;
  const cy = dragged.y + CARD_H / 2;
  for (const other of ids) {
    if (other === id) continue;
    const p = positions[other];
    if (!p) continue;
    if (cx >= p.x && cx <= p.x + CARD_W && cy >= p.y && cy <= p.y + CARD_H) return other;
  }
  return null;
}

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

  // Positions: remembered per cohort in this browser; `drag` holds cards mid-drag.
  const [saved, setSaved] = useState<Record<string, Pos>>(() => loadPositions(cohortId));
  const [drag, setDrag] = useState<Record<string, Pos>>({});
  const [popover, setPopover] = useState<PopoverState | null>(null);
  const defaults = useMemo(() => defaultPositions(students, binary), [students, binary]);
  const positions = useMemo(() => ({ ...defaults, ...saved, ...drag }), [defaults, saved, drag]);
  const ids = useMemo(() => students.map((s) => s.id), [students]);

  const nodes = useMemo<StudentFlowNode[]>(() => students.map((s) => ({
    id: s.id,
    type: 'student',
    position: positions[s.id] ?? { x: 0, y: 0 },
    draggable: canEdit,
    selectable: false,
    data: {
      label: names.get(s.id) ?? s.first_name,
      tag: s.tags[0],
      isNew: recentlyAdded.has(`student:${s.id}`),
    },
  })), [students, positions, canEdit, names, recentlyAdded]);

  const edges = useMemo<Edge[]>(() => {
    const present = new Set(ids);
    return binary
      .filter((b) => present.has(b.student_a_id) && present.has(b.student_b_id))
      .map((b) => {
        const together = b.type === 'together';
        return {
          id: b.id,
          source: b.student_a_id,
          target: b.student_b_id,
          type: 'straight',
          label: together ? t('together') : t('apart'),
          className: `board-rule ${together ? 'is-together' : 'is-apart'}${b.is_hard ? ' is-hard' : ''}`,
          interactionWidth: 24,
          labelStyle: { fill: together ? 'var(--board-together)' : 'var(--board-apart)', fontWeight: 600 },
          labelBgStyle: { fill: 'var(--card)' },
        };
      });
  }, [binary, ids, t]);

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

  // Mid-drag positions: the card follows the pointer, and the layout is saved on drop.
  const onNodeDrag: OnNodeDrag<StudentFlowNode> = useCallback((_event, node) => {
    setDrag((prev) => ({ ...prev, [node.id]: { x: node.position.x, y: node.position.y } }));
  }, []);

  const onNodeDragStop: OnNodeDrag<StudentFlowNode> = (event, node) => {
    const at = { x: node.position.x, y: node.position.y };
    setDrag((prev) => { const next = { ...prev }; delete next[node.id]; return next; });
    const target = dropTarget(at, node.id, positions, ids);
    if (target) {
      // Dropped on another card: that makes a rule, and the card goes back to where it was.
      void createTogether(node.id, target, event);
      return;
    }
    const next = { ...saved, [node.id]: at };
    setSaved(next);
    savePositions(cohortId, Object.fromEntries(ids.filter((id) => next[id]).map((id) => [id, next[id]])));
  };

  async function createTogether(a: string, b: string, event: MouseEvent | TouchEvent) {
    try {
      const res = await api.post<BinaryConstraint>(`/cohorts/${cohortId}/constraints/binary`, {
        student_a_id: a, student_b_id: b, type: 'together', is_hard: false, weight: DEFAULT_WEIGHT,
      });
      qc.invalidateQueries({ queryKey: ['constraints', cohortId] });
      qc.invalidateQueries({ queryKey: validationKey(cohortId) });
      const at = 'clientX' in event ? { x: event.clientX, y: event.clientY } : { x: 160, y: 160 };
      setPopover({ ruleId: res.data.id, x: at.x, y: at.y });
    } catch {
      showToast(t('Couldn’t create the rule. Try again.'), 'error');
    }
  }

  const onEdgeClick: EdgeMouseHandler = useCallback((event, edge) => {
    if (!canEdit) return;
    setPopover({ ruleId: edge.id, x: event.clientX, y: event.clientY });
  }, [canEdit]);

  const openRule = popover ? binary.find((b) => b.id === popover.ruleId) : undefined;
  const closePopover = useCallback(() => setPopover(null), []);

  if (students.length === 0) {
    return <p className="board-empty">{t('Add students to see them here.')}</p>;
  }

  return (
    <div className="board-wrap">
      <div className="board-legend">
        <span><b className="legend-together">{t('Green line')}</b> = {t('together')}</span>
        <span><b className="legend-apart">{t('red dashed line')}</b> = {t('apart')}</span>
        <span>{t('thicker = required')}</span>
      </div>
      <p className="board-help">
        {canEdit
          ? t('Drag a student onto another to create a rule. Click a line to change or delete it. Everyone’s changes appear instantly and save to the same rules list. Keyboard users: use the list view.')
          : t('View only: you can see the board, but not change the rules.')}
      </p>
      <div
        className="board"
        role="region"
        aria-label={t('Whiteboard: students and their rules')}
        onPointerMove={onPointerMove}
      >
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodeDrag={onNodeDrag}
          onNodeDragStop={onNodeDragStop}
          onEdgeClick={onEdgeClick}
          fitView
          fitViewOptions={{ padding: 0.2 }}
          minZoom={0.4}
          maxZoom={1.5}
          nodesConnectable={false}
          nodesFocusable={false}
          edgesFocusable={false}
          disableKeyboardA11y
          elementsSelectable={canEdit}
          panOnDrag
          proOptions={{ hideAttribution: false }}
        >
          <Background gap={24} />
          <ViewportPortal>
            {Object.entries(cursors).map(([teacherId, c]) => {
              const person = people.find((p) => p.teacherId === teacherId);
              if (!person) return null;
              return (
                <div key={teacherId} className={`board-cursor presence-tone-${person.tone}`} style={{ transform: `translate(${c.x}px, ${c.y}px)` }}>
                  <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
                    <path d="M2 2 L17 9 L10 11 L7 18 Z" stroke="var(--card)" strokeWidth="1.5" strokeLinejoin="round" />
                  </svg>
                  <span className="board-cursor-name">{person.name}</span>
                </div>
              );
            })}
          </ViewportPortal>
        </ReactFlow>
      </div>
      {canEdit && popover && openRule && (
        <RulePopover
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
