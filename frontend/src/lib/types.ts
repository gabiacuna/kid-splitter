export interface Teacher {
  id: string;
  email: string;
  /** Short name colleagues see (e.g. "Ana"). Null for accounts that haven't set one yet. */
  display_name: string | null;
  school_name: string;
}

/** Ordered viewer < commenter < editor < owner. */
export type Role = 'owner' | 'editor' | 'commenter' | 'viewer';
/** Roles an invite (or a member change) can grant. */
export type GrantableRole = 'editor' | 'commenter' | 'viewer';

/** What deleting the account would do to one owned cohort (GET /account/summary). */
export interface CohortPlanItem {
  cohort_id: string;
  name: string;
  outcome: 'transfer' | 'delete';
  transfer_to_email: string | null;
  transfer_to_display_name: string | null;
}

/** What deleting the account would remove (GET /account/summary). Counts cover only cohorts that get deleted. */
export interface AccountSummary {
  cohorts: number;
  students: number;
  solutions: number;
  share_links: number;
  cohort_plan: CohortPlanItem[];
  /** Cohorts where I'm an editor or viewer: I'm simply removed from them. */
  shared_memberships: number;
}

export interface Cohort {
  id: string;
  name: string;
  year: number | null;
  num_classes: number;
  balance_gender: boolean;
  student_count: number;
  last_solve_at: string | null;
  created_at: string;
  updated_at: string;
  my_role: Role;
  owner: { email: string; display_name: string | null; school_name: string };
}

export interface CohortMember {
  teacher_id: string;
  email: string;
  display_name: string | null;
  school_name: string;
  role: Role;
  joined_at: string;
}

export interface PendingInvite {
  id: string;
  email: string;
  role: GrantableRole;
  created_at: string;
  expires_at: string;
}

/** Returned by create and renew: the only time the invite_url (with its token) is visible. */
export interface CreatedInvite extends PendingInvite {
  invite_url: string;
}

/** GET /invites/by-token/{token}. */
export interface InvitePreview {
  cohort_id: string;
  cohort_name: string;
  cohort_year: number | null;
  /** Null if the inviter has since deleted their account. */
  inviter_email: string | null;
  inviter_display_name: string | null;
  inviter_school: string | null;
  role: GrantableRole;
  /** Masked address the invite is for, e.g. `a***@x.cl`. */
  email_hint: string;
  /** Whether the signed-in account is the invited address. */
  email_matches: boolean;
  status: 'pending' | 'expired' | 'accepted' | 'revoked';
}

/** An active public link on one of the cohort's class lists (owner only). */
export interface ShareLink {
  solution_id: string;
  label: string;
  share_url: string;
}

/** null = unknown: excluded from gender balancing, placed freely. */
export type Gender = 'boy' | 'girl' | null;

/** Who last wrote a row (null for rows written before tracking, or whose teacher was deleted). */
export interface RowEditor {
  teacher_id: string;
  email: string;
  display_name: string | null;
}

/** Every editable row carries a version (bumped by the DB on each write) and who wrote it last. */
export interface Versioned {
  version: number;
  updated_by: RowEditor | null;
}

export interface Student extends Versioned {
  id: string;
  cohort_id: string;
  first_name: string;
  last_name: string;
  tags: string[];
  gender: Gender;
  import_source: string | null;
  created_at: string;
}

export interface BinaryConstraint extends Versioned {
  id: string;
  student_a_id: string;
  student_b_id: string;
  type: 'together' | 'separate';
  is_hard: boolean;
  weight: number;
  notes?: string;
}

export interface UnaryConstraint extends Versioned {
  id: string;
  student_id: string;
  type: 'small_class' | 'large_class' | 'max_flagged_peers' | 'max_conflict_peers';
  tag?: string | null;
  parameter?: number | null;
  is_hard: boolean;
  weight: number;
}

/** One computed conflict: every rule in it shares the badge number `id`. */
export interface ConflictGroup {
  id: number;
  type: 'direct_conflict' | 'chain_conflict' | 'cluster_overflow' | 'coloring_impossible' | 'soft_warning';
  severity: 'hard' | 'soft';
  constraint_ids: string[];
  student_ids: string[];
  /** English sentence from the backend; the UI phrases its own from `type` + `params`. */
  explanation: string;
  params?: {
    a?: string; b?: string; mid?: string; c?: string;   // student ids
    path?: string[]; students?: string[];               // student ids
    max_size?: number; rules?: number; classes?: number;
  };
}

export interface ValidationResult {
  has_contradictions: boolean;
  conflict_groups: ConflictGroup[];
}


export interface ClassAssignment {
  student_id: string;
  class_number: number;
}

export interface GenderSplit {
  class_number: number;
  boys: number;
  girls: number;
  unknown: number;
}

export interface Solution {
  id: string;
  cohort_id: string;
  label: string;
  score: number;
  hard_violations: number;
  soft_violations: number;
  share_enabled: boolean;
  solver_metadata: {
    status: 'OPTIMAL' | 'FEASIBLE' | 'INFEASIBLE' | 'UNKNOWN';
    wall_time_s: number;
    objective_value: number | null;
  };
  class_assignments: ClassAssignment[];
  gender_split: GenderSplit[];
  created_at: string;
}

/** A student a preference can point at: existing id, or `row:<row_index>` for an upload row. */
export interface ImportCandidate {
  key: string;
  display: string;
  source: 'existing' | 'upload';
  row_index?: number | null;
}

export interface PreferenceMatch {
  name: string;
  status: 'matched' | 'ambiguous' | 'unresolved';
  matched_key?: string | null;
  matched_display?: string | null;
  /** Ambiguous: every student it could be. Unresolved: closest names. */
  suggestions?: ImportCandidate[];
}

export interface ColumnNote {
  column: string;
  action: 'tags' | 'ignored';
  detail: string;
  code?: 'tags' | 'empty' | 'numbers_only' | 'unique_values' | 'too_many_values' | '';
  params?: Record<string, string>;
}

export type ImportStatus = 'ok' | 'duplicate_exact' | 'duplicate_similar' | 'missing_name' | 'invalid_tag' | 'invalid_gender';

export interface PreviewRow {
  row_index: number;
  first_name: string;
  last_name: string;
  tags: string[];
  gender?: Gender;
  /** `gender` was guessed from the first name (the file didn't say); the teacher should check it. */
  gender_guessed?: boolean;
  status: ImportStatus;
  /** Server default for the include checkbox (duplicate_exact starts unticked). */
  importable: boolean;
  status_message?: string | null;
  status_code?: string | null;
  status_params?: Record<string, string>;
  /** duplicate_exact of this cohort student: its new preferences are added to that student. */
  existing_student_id?: string | null;
  preferences: PreferenceMatch[];
}

export interface NameSplit {
  column: string;
  order: 'surname_first' | 'given_first';
  example_full: string;
  example_first: string;
  example_last: string;
}

export interface ImportPreviewResponse {
  rows: PreviewRow[];
  total: number;
  ok_count: number;
  error_count: number;
  preferences_matched: number;
  preferences_unresolved: number;
  column_notes: ColumnNote[];
  name_split?: NameSplit | null;
}

export interface ImportConfirmResponse {
  students: Student[];
  constraints_created: number;
  existing_updated: { student_id: string; display: string; constraints_created: number }[];
  skipped_preferences: { owner: string; target_key: string; reason: 'target_not_imported' | 'unknown_student' }[];
}

export interface PublicStudent {
  first_name: string;
  tags: string[];
}

export interface PublicClass {
  class_number: number;
  students: PublicStudent[];
}

export interface PublicSolutionData {
  solution_id: string;
  cohort_name: string;
  label: string;
  classes: PublicClass[];
}


// ---------------------------------------------------------------------------
// Comments (phase 5): threads on the cohort, a rule, or a student
// ---------------------------------------------------------------------------

export type CommentTargetType = 'cohort' | 'student' | 'binary' | 'unary' | 'solution';

export interface CommentPerson {
  teacher_id: string;
  email: string;
  display_name: string | null;
}

/** Fields a suggestion can change on a rule. Binary rules use type; unary rules use parameter. */
export interface CommentSuggestion {
  type?: BinaryConstraint['type'];
  is_hard?: boolean;
  weight?: number;
  parameter?: number | null;
}

export type SuggestionStatus = 'applied' | 'dismissed' | null;

export interface Comment {
  id: string;
  cohort_id: string;
  target_type: CommentTargetType;
  target_id: string | null;
  /** Human label from the server ("Tomás Rojas y Lucas Muñoz"); null for cohort-level comments and deleted targets. */
  target_label: string | null;
  /** The rule or student this comment was about has since been deleted. */
  target_deleted: boolean;
  parent_id: string | null;
  /** Null when the author's account was deleted. */
  author: CommentPerson | null;
  /** Empty string for a soft-deleted comment. */
  body: string;
  mentions: CommentPerson[];
  suggestion: CommentSuggestion | null;
  suggestion_status: SuggestionStatus;
  resolved_at: string | null;
  resolved_by: CommentPerson | null;
  created_at: string;
  edited_at: string | null;
  deleted: boolean;
}

/** A top-level comment plus its replies (one level deep), oldest reply first. */
export interface CommentThread extends Comment {
  replies: Comment[];
}

/** GET /cohorts/{id}/comments/summary. `by_target` keys look like "binary:<id>", counting open threads. */
export interface CommentSummary {
  open: number;
  by_target: Record<string, number>;
  unread: number;
  unread_mentions: number;
}

/** POST /comments/{id}/suggestion/apply: the comment plus the rule as it now is on the server. */
export interface ApplySuggestionResponse {
  comment: Comment;
  constraint: BinaryConstraint | UnaryConstraint;
}
