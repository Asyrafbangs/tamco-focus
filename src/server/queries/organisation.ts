import 'server-only';

import { readAll } from '@/lib/read-all';
import { createSupabaseServerClient } from '@/lib/supabase/server';

export interface DirectoryUser {
  id: string;
  employeeId: string;
  email: string;
  fullName: string;
  /** What the person is called at work (v167). Descriptive; never authority. */
  jobTitle: string | null;
  departmentId: string | null;
  departmentName: string;
  role: 'team_member' | 'manager' | 'administrator';
  /** v203 — the Focus bundle and platform administration are edited separately. */
  focusAccessPreset: 'no_access' | 'team_member' | 'manager';
  platformAdministrator: boolean;
  reportingManagerId: string | null;
  /** The dotted line (v173). Grants no visibility. */
  functionalManagerId: string | null;
  status: 'active' | 'deactivated';
  personalSummaryMode: 'off' | 'focused' | 'standard';
  teamSummaryMode: 'off' | 'leadership' | 'detailed';
  createdAt: string;
}

export interface DirectoryDepartment {
  id: string;
  code: string;
  name: string;
  /** Null at the top of the organisation (v165). */
  parentId: string | null;
  headId: string | null;
  status: 'active' | 'archived';
}

export interface DirectoryData {
  users: DirectoryUser[];
  departments: DirectoryDepartment[];
}

export async function getDirectoryData(): Promise<DirectoryData> {
  const supabase = await createSupabaseServerClient();
  const [usersResult, departmentsResult] = await Promise.all([
    // Everybody, a page at a time. This was `.limit(500)`, so the Directory —
    // and every picker the Organisation screen fills from it — stopped at the
    // five-hundredth name (v175).
    readAll((from, to) =>
      supabase.from('user_profiles').select('*').order('full_name').order('id').range(from, to),
    ),
    supabase.from('departments').select('id,code,name,parent_id,head_id,status').order('name'),
  ]);
  if (usersResult.error) throw new Error('DIRECTORY_UNAVAILABLE');
  const departmentNames = new Map(
    (departmentsResult.data ?? []).map((row) => [row.id as string, row.name as string]),
  );
  return {
    users: usersResult.data.map((row) => ({
      id: row.id as string,
      employeeId: row.employee_id as string,
      email: row.email as string,
      fullName: row.full_name as string,
      jobTitle: (row.job_title as string) ?? null,
      departmentId: (row.department_id as string) ?? null,
      departmentName: row.department_id
        ? (departmentNames.get(row.department_id as string) ?? 'Unknown department')
        : 'Unassigned',
      role: row.role as DirectoryUser['role'],
      focusAccessPreset: row.focus_access_preset as DirectoryUser['focusAccessPreset'],
      platformAdministrator: Boolean(row.platform_administrator),
      reportingManagerId: (row.reporting_manager_id as string) ?? null,
      functionalManagerId: (row.functional_manager_id as string) ?? null,
      status: row.status as DirectoryUser['status'],
      personalSummaryMode: row.personal_summary_mode as DirectoryUser['personalSummaryMode'],
      teamSummaryMode: row.team_summary_mode as DirectoryUser['teamSummaryMode'],
      createdAt: row.created_at as string,
    })),
    departments: (departmentsResult.data ?? []).map((row) => ({
      id: row.id as string,
      code: row.code as string,
      name: row.name as string,
      parentId: (row.parent_id as string) ?? null,
      headId: (row.head_id as string) ?? null,
      status: row.status as DirectoryDepartment['status'],
    })),
  };
}

/* ------------------------------------------------------------------------ */
/* The organisation, as the administrator screens read it (v168)             */
/* ------------------------------------------------------------------------ */

export interface OrganisationDepartment extends DirectoryDepartment {
  headName: string | null;
  /** Active accounts whose department this is. */
  memberCount: number;
}

export interface OrganisationPerson {
  id: string;
  fullName: string;
  employeeId: string;
  jobTitle: string | null;
  departmentId: string | null;
  departmentName: string | null;
  reportingManagerId: string | null;
  /** Who they work for on the dotted line (v173). Grants no visibility. */
  functionalManagerName: string | null;
  directReportCount: number;
}

export interface OrganisationOverview {
  departments: OrganisationDepartment[];
  /** The top of the reporting line: nobody left to report to. */
  roots: OrganisationPerson[];
  /** Active accounts with no department, which the Issues panel reports. */
  unassignedCount: number;
}

/*
 * Plain columns, and the dotted-line manager's name looked up separately.
 *
 * The first version embedded it — `functional_manager:user_profiles!…_fkey
 * (full_name)` — which type-checked against the generated types and failed at
 * runtime: PostgREST answered PGRST200, finding no relationship for the second
 * self-reference on `user_profiles`, and the whole Organisation screen went
 * down with it. A lookup by id is how this file already names department heads,
 * and it cannot be tripped up by how relationships happen to be detected.
 */
const ORGANISATION_PERSON_COLUMNS =
  'id,full_name,employee_id,job_title,department_id,reporting_manager_id,functional_manager_id';

/** Names for a handful of people, in one query rather than one each. */
async function namesFor(ids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (wanted.length === 0) return new Map();
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from('user_profiles')
    .select('id,full_name')
    .in('id', wanted);
  if (error) throw new Error('ORGANISATION_UNAVAILABLE');
  return new Map((data ?? []).map((row) => [row.id as string, row.full_name as string]));
}

function toOrganisationPerson(
  row: Record<string, unknown>,
  departmentNames: Map<string, string>,
  reportCounts: Map<string, number>,
  personNames: Map<string, string>,
): OrganisationPerson {
  const departmentId = (row.department_id as string) ?? null;
  const functionalManagerId = (row.functional_manager_id as string) ?? null;
  return {
    id: row.id as string,
    fullName: row.full_name as string,
    employeeId: row.employee_id as string,
    jobTitle: (row.job_title as string) ?? null,
    departmentId,
    departmentName: departmentId ? (departmentNames.get(departmentId) ?? null) : null,
    reportingManagerId: (row.reporting_manager_id as string) ?? null,
    functionalManagerName: functionalManagerId
      ? (personNames.get(functionalManagerId) ?? null)
      : null,
    directReportCount: reportCounts.get(row.id as string) ?? 0,
  };
}

/**
 * One light pass over the active accounts, for both tallies.
 *
 * Three columns per person rather than a count query per manager and per
 * department. The tree needs both numbers before it can draw a single branch —
 * a row says "4 people" and a name says "3 reports" — and asking the database
 * separately for each is what makes an organisation chart slow enough that
 * nobody opens it.
 */
async function loadOrganisationTallies(): Promise<{
  reportCounts: Map<string, number>;
  departmentSizes: Map<string, number>;
  unassignedCount: number;
}> {
  const supabase = await createSupabaseServerClient();
  // A page at a time: `.limit(2000)` asked for more than the API's thousand-row
  // cap returns, so past a thousand people the counts were quietly short (v175).
  const { data, error } = await readAll((from, to) =>
    supabase
      .from('user_profiles')
      .select('id,department_id,reporting_manager_id')
      .eq('status', 'active')
      .order('id')
      .range(from, to),
  );
  if (error) throw new Error('ORGANISATION_UNAVAILABLE');

  const reportCounts = new Map<string, number>();
  const departmentSizes = new Map<string, number>();
  let unassignedCount = 0;
  for (const row of data) {
    const managerId = (row.reporting_manager_id as string) ?? null;
    if (managerId) reportCounts.set(managerId, (reportCounts.get(managerId) ?? 0) + 1);
    const departmentId = (row.department_id as string) ?? null;
    if (departmentId)
      departmentSizes.set(departmentId, (departmentSizes.get(departmentId) ?? 0) + 1);
    else unassignedCount += 1;
  }
  return { reportCounts, departmentSizes, unassignedCount };
}

/**
 * The Organisation view's first screen: departments, and the top of the line.
 *
 * Deliberately not the whole company. A chart of six hundred people is a wall
 * of boxes nobody can read and a page nobody waits for, so a branch is opened
 * by asking for one manager's reports (`getOrganisationBranch`).
 */
export async function getOrganisationOverview(): Promise<OrganisationOverview> {
  const supabase = await createSupabaseServerClient();
  const [departmentsResult, rootsResult, tallies] = await Promise.all([
    supabase.from('departments').select('id,code,name,parent_id,head_id,status').order('name'),
    supabase
      .from('user_profiles')
      .select(ORGANISATION_PERSON_COLUMNS)
      .is('reporting_manager_id', null)
      .eq('status', 'active')
      .order('full_name'),
    loadOrganisationTallies(),
  ]);
  if (departmentsResult.error || rootsResult.error) throw new Error('ORGANISATION_UNAVAILABLE');

  const departmentRows = departmentsResult.data ?? [];
  const departmentNames = new Map(
    departmentRows.map((row) => [row.id as string, row.name as string]),
  );

  // Heads and dotted-line managers, by name, in one query between them.
  const rootRows = rootsResult.data ?? [];
  const personNames = await namesFor([
    ...departmentRows.map((row) => row.head_id as string | null),
    ...rootRows.map((row) => row.functional_manager_id as string | null),
  ]);

  return {
    departments: departmentRows.map((row) => ({
      id: row.id as string,
      code: row.code as string,
      name: row.name as string,
      parentId: (row.parent_id as string) ?? null,
      headId: (row.head_id as string) ?? null,
      status: row.status as DirectoryDepartment['status'],
      headName: row.head_id ? (personNames.get(row.head_id as string) ?? null) : null,
      memberCount: tallies.departmentSizes.get(row.id as string) ?? 0,
    })),
    roots: rootRows.map((row) =>
      toOrganisationPerson(row, departmentNames, tallies.reportCounts, personNames),
    ),
    unassignedCount: tallies.unassignedCount,
  };
}

/** One manager's direct reports, for opening a branch of the tree. */
export async function getOrganisationBranch(managerId: string): Promise<OrganisationPerson[]> {
  const supabase = await createSupabaseServerClient();
  const [reportsResult, departmentsResult, tallies] = await Promise.all([
    supabase
      .from('user_profiles')
      .select(ORGANISATION_PERSON_COLUMNS)
      .eq('reporting_manager_id', managerId)
      .eq('status', 'active')
      .order('full_name'),
    supabase.from('departments').select('id,name'),
    loadOrganisationTallies(),
  ]);
  if (reportsResult.error) throw new Error('ORGANISATION_UNAVAILABLE');

  const departmentNames = new Map(
    (departmentsResult.data ?? []).map((row) => [row.id as string, row.name as string]),
  );
  const reportRows = reportsResult.data ?? [];
  const personNames = await namesFor(
    reportRows.map((row) => row.functional_manager_id as string | null),
  );
  return reportRows.map((row) =>
    toOrganisationPerson(row, departmentNames, tallies.reportCounts, personNames),
  );
}

export interface ReportingHistoryEntry {
  id: string;
  relationship: 'primary' | 'functional';
  previousManagerId: string | null;
  previousManagerName: string | null;
  newManagerId: string | null;
  newManagerName: string | null;
  effectiveDate: string;
  changedAt: string;
  changedByName: string | null;
  reason: string | null;
}

/**
 * One person's reporting history, newest first (v176): both lines, with names.
 *
 * Administrators only, as the table's policy already decides; anybody else
 * reads an empty history rather than an error.
 */
export async function getReportingHistory(userId: string): Promise<ReportingHistoryEntry[]> {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await readAll((from, to) =>
    supabase
      .from('reporting_assignments')
      .select(
        'id,relationship,previous_manager_id,new_manager_id,effective_date,reason,changed_by,changed_at',
      )
      .eq('subject_id', userId)
      .order('effective_date', { ascending: false })
      .order('changed_at', { ascending: false })
      .order('id')
      .range(from, to),
  );
  if (error) throw new Error('REPORTING_HISTORY_UNAVAILABLE');

  const names = await namesFor(
    data.flatMap((row) => [row.previous_manager_id, row.new_manager_id, row.changed_by]),
  );
  const nameOf = (id: string | null) => (id ? (names.get(id) ?? null) : null);

  return data.map((row) => ({
    id: String(row.id),
    relationship: row.relationship === 'functional' ? 'functional' : 'primary',
    previousManagerId: row.previous_manager_id ?? null,
    previousManagerName: nameOf(row.previous_manager_id),
    newManagerId: row.new_manager_id ?? null,
    newManagerName: nameOf(row.new_manager_id),
    effectiveDate: String(row.effective_date),
    changedAt: String(row.changed_at),
    changedByName: nameOf(row.changed_by),
    reason: row.reason ?? null,
  }));
}

export interface OrganisationMatch extends OrganisationPerson {
  /** Root first, ending with this person's own manager. Empty at the top. */
  chain: Array<{ id: string; fullName: string }>;
}

/**
 * Search that answers "where does this person sit?", not just "who is this?".
 *
 * A name on its own is the least useful half of the answer on an organisation
 * screen, so each match carries the line above it — Director, then Manager,
 * then the person — which is what the tree would have shown had somebody
 * opened every branch down to them.
 */
export async function findOrganisationPeople(
  term: string,
  /**
   * Narrows to one department (v177). Given without a term, it lists the whole
   * department — the answer to "who is in EHS?" — rather than nothing.
   */
  departmentId = '',
): Promise<OrganisationMatch[]> {
  const needle = term.trim();
  if (needle.length === 0 && !departmentId) return [];

  const supabase = await createSupabaseServerClient();
  const pattern = `%${needle.replace(/[%_]/g, (character) => `\\${character}`)}%`;
  // A fresh query for each request: the client's builder is mutable, and
  // reusing one across pages would stack its ordering on every call.
  const people = () => {
    let query = supabase
      .from('user_profiles')
      .select(ORGANISATION_PERSON_COLUMNS)
      .eq('status', 'active');
    if (departmentId) query = query.eq('department_id', departmentId);
    if (needle) {
      query = query.or(
        `full_name.ilike.${pattern},employee_id.ilike.${pattern},job_title.ilike.${pattern}`,
      );
    }
    return query.order('full_name').order('id');
  };
  const [matchesResult, lineageResult, departmentsResult, tallies] = await Promise.all([
    // A search is a handful of names; a department is everybody in it.
    needle ? people().limit(20) : readAll((from, to) => people().range(from, to)),
    // The whole reporting line in one light pass, so walking up to the root
    // costs nothing per match — all of it, a page at a time (v175).
    readAll((from, to) =>
      supabase
        .from('user_profiles')
        .select('id,full_name,reporting_manager_id')
        .order('id')
        .range(from, to),
    ),
    supabase.from('departments').select('id,name'),
    loadOrganisationTallies(),
  ]);
  if (matchesResult.error) throw new Error('ORGANISATION_UNAVAILABLE');

  const managerOf = new Map<string, string | null>();
  const nameOf = new Map<string, string>();
  for (const row of lineageResult.data) {
    managerOf.set(row.id as string, (row.reporting_manager_id as string) ?? null);
    nameOf.set(row.id as string, row.full_name as string);
  }
  const departmentNames = new Map(
    (departmentsResult.data ?? []).map((row) => [row.id as string, row.name as string]),
  );
  const matchRows = matchesResult.data ?? [];
  const personNames = await namesFor(
    matchRows.map((row) => row.functional_manager_id as string | null),
  );

  return matchRows.map((row) => {
    const person = toOrganisationPerson(row, departmentNames, tallies.reportCounts, personNames);
    const chain: Array<{ id: string; fullName: string }> = [];
    const seen = new Set<string>([person.id]);
    let cursor = person.reportingManagerId;
    // The database forbids a reporting cycle; `seen` is here so a screen can
    // never hang on one that somehow exists anyway.
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      chain.unshift({ id: cursor, fullName: nameOf.get(cursor) ?? 'Unknown' });
      cursor = managerOf.get(cursor) ?? null;
    }
    return { ...person, chain };
  });
}

/* ------------------------------------------------------------------------ */
/* The organisation's gaps, as an administrator should see them (v171)       */
/* ------------------------------------------------------------------------ */

export interface OrganisationIssuePerson {
  id: string;
  fullName: string;
  employeeId: string;
  jobTitle: string | null;
  departmentName: string | null;
  /** Filled for a deactivated manager: whose account is gone. */
  managerName: string | null;
}

export interface OrganisationIssueDepartment {
  id: string;
  name: string;
  code: string;
  /** Filled for a deactivated head. */
  headName: string | null;
}

export interface OrganisationIssues {
  /** Nobody above them and nobody below: somebody nobody placed. */
  unplaced: OrganisationIssuePerson[];
  noDepartment: OrganisationIssuePerson[];
  /** Active people still reporting to an account that has been deactivated. */
  orphanedByDeactivation: OrganisationIssuePerson[];
  noHead: OrganisationIssueDepartment[];
  inactiveHead: OrganisationIssueDepartment[];
  total: number;
}

/**
 * What an administrator opens this screen to find.
 *
 * Each list is a fact the records already hold and nobody was shown. The one
 * judgement in here is "unplaced". Everybody at the top of a reporting line has
 * no manager, so "no manager" alone would name the director as a problem.
 * Somebody with nobody above them who does carry a team is the top of the line;
 * somebody with nobody above and nobody below is somebody nobody put anywhere.
 *
 * One light pass over people and one over departments, rather than a query per
 * question: the five lists share every row they need.
 */
export async function getOrganisationIssues(): Promise<OrganisationIssues> {
  const supabase = await createSupabaseServerClient();
  const [peopleResult, departmentsResult] = await Promise.all([
    // Everybody, a page at a time (v175).
    readAll((from, to) =>
      supabase
        .from('user_profiles')
        .select('id,full_name,employee_id,job_title,department_id,reporting_manager_id,status')
        .order('id')
        .range(from, to),
    ),
    supabase.from('departments').select('id,name,code,head_id,status'),
  ]);
  if (peopleResult.error || departmentsResult.error) throw new Error('ORGANISATION_UNAVAILABLE');

  const people = peopleResult.data;
  const departments = departmentsResult.data ?? [];
  const personById = new Map(people.map((row) => [row.id as string, row]));
  const departmentNames = new Map(departments.map((row) => [row.id as string, row.name as string]));
  const active = people.filter((row) => row.status === 'active');
  const managersOfSomebody = new Set(
    active
      .map((row) => (row.reporting_manager_id as string) ?? null)
      .filter((id): id is string => Boolean(id)),
  );

  const byName = (left: { fullName: string }, right: { fullName: string }) =>
    left.fullName.localeCompare(right.fullName);
  const toPerson = (
    row: (typeof people)[number],
    managerName: string | null = null,
  ): OrganisationIssuePerson => ({
    id: row.id as string,
    fullName: row.full_name as string,
    employeeId: row.employee_id as string,
    jobTitle: (row.job_title as string) ?? null,
    departmentName: row.department_id
      ? (departmentNames.get(row.department_id as string) ?? null)
      : null,
    managerName,
  });

  const unplaced = active
    .filter((row) => !row.reporting_manager_id && !managersOfSomebody.has(row.id as string))
    .map((row) => toPerson(row))
    .sort(byName);

  const noDepartment = active
    .filter((row) => !row.department_id)
    .map((row) => toPerson(row))
    .sort(byName);

  const orphanedByDeactivation = active
    .map((row) => {
      const manager = row.reporting_manager_id
        ? personById.get(row.reporting_manager_id as string)
        : undefined;
      return manager && manager.status !== 'active'
        ? toPerson(row, manager.full_name as string)
        : null;
    })
    .filter((entry): entry is OrganisationIssuePerson => entry !== null)
    .sort(byName);

  const activeDepartments = departments.filter((row) => row.status === 'active');
  const toDepartment = (row: (typeof departments)[number], headName: string | null = null) => ({
    id: row.id as string,
    name: row.name as string,
    code: row.code as string,
    headName,
  });
  const byDepartmentName = (left: { name: string }, right: { name: string }) =>
    left.name.localeCompare(right.name);

  const noHead = activeDepartments
    .filter((row) => !row.head_id)
    .map((row) => toDepartment(row))
    .sort(byDepartmentName);

  const inactiveHead = activeDepartments
    .map((row) => {
      const head = row.head_id ? personById.get(row.head_id as string) : undefined;
      return head && head.status !== 'active' ? toDepartment(row, head.full_name as string) : null;
    })
    .filter((entry): entry is OrganisationIssueDepartment => entry !== null)
    .sort(byDepartmentName);

  return {
    unplaced,
    noDepartment,
    orphanedByDeactivation,
    noHead,
    inactiveHead,
    total:
      unplaced.length +
      noDepartment.length +
      orphanedByDeactivation.length +
      noHead.length +
      inactiveHead.length,
  };
}

export interface VisibilityData {
  mode: 'specific_only' | 'direct_reports_plus' | 'none';
  /**
   * False when nobody has chosen this mode and it is the default for their
   * role. The distinction matters to the editor: a default has to be shown as
   * a default, because saving the form is what turns it into a decision.
   */
  configured: boolean;
  selectedSubjectIds: string[];
  effective: Array<{ userId: string; fullName: string; employeeId: string; source: string }>;
}

/**
 * What one person can see, as the database understands it.
 *
 * Read through `get_visibility_state` rather than off the policy table. The
 * table only records a decision somebody made; it says nothing about the
 * people nobody has configured, and reading it directly meant treating "no
 * row" as `specific_only` — which stopped being true for managers at v68 and
 * left this screen quietly describing the wrong rule. The procedure answers
 * with the mode actually in force and says whether it was stored or defaulted.
 */
export async function getVisibilityData(viewerId: string): Promise<VisibilityData> {
  const supabase = await createSupabaseServerClient();
  const [stateResult, previewResult] = await Promise.all([
    supabase.rpc('get_visibility_state', { p_viewer_id: viewerId }),
    supabase.rpc('preview_effective_visibility', { p_viewer_id: viewerId }),
  ]);
  if (previewResult.error) {
    console.error(`[preview_effective_visibility] ${previewResult.error.message}`);
    throw new Error('VISIBILITY_UNAVAILABLE');
  }
  const state = stateResult.data as {
    ok?: boolean;
    mode?: VisibilityData['mode'];
    configured?: boolean;
    subject_ids?: string[];
  } | null;
  if (stateResult.error || !state?.ok) {
    console.error(`[get_visibility_state] ${stateResult.error?.message ?? 'refused'}`);
    throw new Error('VISIBILITY_UNAVAILABLE');
  }
  return {
    mode: state.mode ?? 'specific_only',
    configured: state.configured === true,
    selectedSubjectIds: (state.subject_ids ?? []).map(String),
    effective: (previewResult.data ?? []).map(
      (row: { user_id: string; full_name: string; employee_id: string; source: string }) => ({
        userId: row.user_id as string,
        fullName: row.full_name as string,
        employeeId: row.employee_id as string,
        source: row.source as string,
      }),
    ),
  };
}
