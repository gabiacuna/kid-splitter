import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { useT } from '../../i18n';

export interface StudentNodeData extends Record<string, unknown> {
  label: string;
  tag?: string;
  isNew: boolean;
}
export type StudentFlowNode = Node<StudentNodeData, 'student'>;

/** A student's card on the board. Handles are only there so edges have something to attach to. */
export default function StudentNode({ data }: NodeProps<StudentFlowNode>) {
  const t = useT();
  return (
    <div className={`board-student${data.isNew ? ' is-new' : ''}`}>
      <Handle type="target" position={Position.Left} isConnectable={false} className="board-handle" />
      <span className="board-student-name">{data.label}</span>
      {data.tag && <span className="board-student-tag">{data.tag}</span>}
      {data.isNew && <span className="board-new-badge">{t('new')}</span>}
      <Handle type="source" position={Position.Right} isConnectable={false} className="board-handle" />
    </div>
  );
}
