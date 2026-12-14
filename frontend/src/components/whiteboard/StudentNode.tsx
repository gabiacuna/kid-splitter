import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { memo } from 'react';
import { useT } from '../../i18n';

export interface StudentNodeData extends Record<string, unknown> {
  label: string;
  fullName: string;
  /** Has no rules yet: drawn a little quieter. */
  muted: boolean;
  /** The first student of a rule being made. */
  picked: boolean;
  /** Part of the rule open in the popover. */
  inRule: boolean;
  isNew: boolean;
}
export type StudentFlowNode = Node<StudentNodeData, 'student'>;

/**
 * A student's card. The two handles are invisible and sit in the middle of the card: they only give
 * the lines something to attach to (the lines pass behind the cards). Nothing here depends on
 * selection or drag state, so the name is always rendered.
 */
function StudentNode({ data }: NodeProps<StudentFlowNode>) {
  const t = useT();
  const cls = ['wb-student'];
  if (data.muted) cls.push('is-muted');
  if (data.picked) cls.push('is-picked');
  if (data.inRule) cls.push('is-in-rule');
  if (data.isNew) cls.push('is-new');
  return (
    <div className={cls.join(' ')} title={data.fullName}>
      <Handle type="target" position={Position.Top} isConnectable={false} className="wb-handle" />
      <span className="wb-student-name">{data.label}</span>
      {data.isNew && <span className="wb-new">{t('new')}</span>}
      <Handle type="source" position={Position.Top} isConnectable={false} className="wb-handle" />
    </div>
  );
}

export default memo(StudentNode);
