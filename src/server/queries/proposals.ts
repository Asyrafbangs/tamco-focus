import 'server-only';

import { createSupabaseServerClient } from '@/lib/supabase/server';

export type WorkProposalStatus =
  'pending' | 'changes_requested' | 'approved' | 'declined' | 'rejected';

export interface MajorProjectProposal {
  id: string;
  title: string;
  rationale: string | null;
  proposedById: string;
  proposedByName: string;
  status: WorkProposalStatus;
  decisionNote: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  createdTaskId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
  lastSubmittedAt: string;
  version: number;
}

export interface MajorProjectProposalDetail extends MajorProjectProposal {
  capabilities: {
    canView: boolean;
    canDecide: boolean;
    canResubmit: boolean;
  };
}

function proposalFromRow(
  row: Record<string, unknown>,
  names: ReadonlyMap<string, string>,
): MajorProjectProposal {
  const proposedById = String(row.proposed_by);
  const decidedBy = row.decided_by ? String(row.decided_by) : null;
  return {
    id: String(row.id),
    title: String(row.title),
    rationale: row.rationale ? String(row.rationale) : null,
    proposedById,
    proposedByName: names.get(proposedById) ?? 'Team member',
    status: String(row.status) as WorkProposalStatus,
    decisionNote: row.decision_note ? String(row.decision_note) : null,
    decidedByName: decidedBy ? (names.get(decidedBy) ?? 'Manager') : null,
    decidedAt: row.decided_at ? String(row.decided_at) : null,
    createdTaskId: row.created_task_id ? String(row.created_task_id) : null,
    payload: (row.payload as Record<string, unknown>) ?? {},
    createdAt: String(row.created_at),
    lastSubmittedAt: String(row.last_submitted_at ?? row.created_at),
    version: Number(row.version ?? 1),
  };
}

/**
 * Visible Major Project proposals. RLS limits this to the proposer, their
 * authorised manager, or an administrator; the list does not reimplement that
 * relationship in application code.
 */
export async function getMajorProjectProposals(): Promise<MajorProjectProposal[]> {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from('work_proposals')
    .select('*')
    .eq('kind', 'major_project')
    .order('last_submitted_at', { ascending: false })
    .limit(100);
  if (error) {
    console.error(`[getMajorProjectProposals] ${error.message}`);
    return [];
  }
  const personIds = Array.from(
    new Set(
      (data ?? []).flatMap((row) =>
        [row.proposed_by, row.decided_by].filter((id): id is string => Boolean(id)),
      ),
    ),
  );
  const { data: people } = personIds.length
    ? await supabase.from('team_directory').select('id,full_name').in('id', personIds)
    : { data: [] };
  const names = new Map((people ?? []).map((person) => [person.id, person.full_name]));
  return (data ?? []).map((row) => proposalFromRow(row as Record<string, unknown>, names));
}

export async function getMajorProjectProposalDetail(
  proposalId: string,
): Promise<MajorProjectProposalDetail | null> {
  const supabase = await createSupabaseServerClient();
  const [proposalResult, capabilityResult] = await Promise.all([
    supabase.from('work_proposals').select('*').eq('id', proposalId).maybeSingle(),
    supabase.rpc('get_work_proposal_capabilities', { p_proposal_id: proposalId }),
  ]);
  if (proposalResult.error || !proposalResult.data) return null;
  const row = proposalResult.data;
  const personIds = [row.proposed_by, row.decided_by].filter((id): id is string => Boolean(id));
  const { data: people } = personIds.length
    ? await supabase.from('team_directory').select('id,full_name').in('id', personIds)
    : { data: [] };
  const names = new Map((people ?? []).map((person) => [person.id, person.full_name]));
  const capabilities = (capabilityResult.data ?? {}) as Record<string, unknown>;
  return {
    ...proposalFromRow(row as Record<string, unknown>, names),
    capabilities: {
      canView: Boolean(capabilities.can_view),
      canDecide: Boolean(capabilities.can_decide),
      canResubmit: Boolean(capabilities.can_resubmit),
    },
  };
}
