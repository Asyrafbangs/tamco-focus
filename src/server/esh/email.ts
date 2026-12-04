import {
  renderEmailDocument,
  type EmailAction,
  type EmailBlock,
  type EmailDocument,
} from '@/server/email/layout';

/**
 * Finding Management email (v198, §9, §17).
 *
 * Minimal on purpose: what the action is, when it is due, and the links.
 * Detail and evidence stay behind the access check. There is no Create
 * account, Set password or Login button, because there is no account; and
 * because replies to the mailbox are not read, the email says so and points
 * to the conversation instead.
 *
 * v334 - laid out with the shared email layout: the finding as a few labelled
 * facts, the links as buttons, and how long a link works set apart as a note
 * rather than lost in small print. The layout escapes every value it is given.
 */

export interface EshEmailInput {
  eventType:
    | 'owner_assignment'
    | 'esh_reply'
    | 'access_link'
    | 'submission_received'
    | 'submission_withdrawn'
    | 'changes_requested'
    | 'due_changed'
    | 'finding_closed'
    | 'finding_reopened'
    | 'reassigned_away'
    | 'owner_reminder'
    | 'escalation'
    | 'review_reminder'
    | 'effectiveness_due'
    | 'evidence_infected'
    | 'escalation_exhausted'
    | 'owner_reply'
    | 'escalation_reply';
  reference: string | null;
  actionTitle: string | null;
  location: string | null;
  dueLabel: string | null;
  eshContactName: string | null;
  eshContactEmail: string | null;
  actionUrl: string | null;
  inboxUrl: string | null;
  expiresMinutes: number;
  /** v199 - for ESH staff: the finding in the application, and who submitted. */
  findingUrl?: string | null;
  ownerEmail?: string | null;
  submissionVersion?: number | null;
  followupKind?: string | null;
  daysOverdue?: number | null;
  escalationLevel?: number | null;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export interface WeeklyReportEmailInput {
  reportName: string;
  capturedAt: string;
  timeZone: string;
  reportUrl: string;
  expiresMinutes: number;
  counts: { open: number; overdue: number; awaiting: number; closed: number };
  /** v210 - the department summary the letter carries (§34.2). */
  departments?: Array<{
    department: string;
    open: number;
    overdue: number;
    awaiting: number;
    closed: number;
  }>;
  /** How many departments are in scope, so truncation can say so. */
  departmentTotal?: number;
  /** Up to five overdue owner actions, worst first. */
  overdue?: Array<{ reference: string; title: string; owner: string | null; dueLabel: string }>;
  closedFrom?: string | null;
  closedTo?: string | null;
}

const PRODUCT = 'TAMCO ESH';

function oneLine(value: string) {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function lifetime(minutes: number) {
  // A week-long report link reads as "7 days", not "168 hours".
  if (minutes >= 2880 && minutes % 1440 === 0) return `${minutes / 1440} days`;
  if (minutes >= 120 && minutes % 60 === 0) return `${minutes / 60} hours`;
  return `${minutes} minutes`;
}

/** "Due 18 Sept 2026" sits in a row already labelled Due, so the word is not said twice. */
function dueValue(dueLabel: string) {
  return dueLabel.replace(/^Due\s+/, '');
}

function contactLine(name: string | null | undefined, email: string | null | undefined) {
  return name || email ? `ESH contact: ${[name, email].filter(Boolean).join(', ')}.` : '';
}

function rendered(doc: EmailDocument): RenderedEmail {
  const { html, text } = renderEmailDocument(doc);
  return { subject: doc.subject, html, text };
}

export function renderEshEmail(input: EshEmailInput): RenderedEmail {
  const reference = input.reference ? oneLine(input.reference) : '';
  const title = input.actionTitle ? oneLine(input.actionTitle).slice(0, 160) : '';
  const heading = [reference, title].filter(Boolean).join(' · ');
  const location = input.location ? oneLine(input.location) : '';
  const due = input.dueLabel ? oneLine(input.dueLabel) : '';

  let subject: string;
  let headline: string;
  let lead: string;
  let label: EmailDocument['label'];
  const links: EmailAction[] = [];

  switch (input.eventType) {
    case 'owner_assignment':
      subject = `Action assigned: ${heading}`;
      headline = 'You have a new action';
      label = { text: 'Action needed', tone: 'soon' };
      lead = 'Please complete the action below and send your evidence to ESH for review.';
      if (input.actionUrl) links.push({ href: input.actionUrl, label: 'View finding & respond' });
      if (input.inboxUrl) links.push({ href: input.inboxUrl, label: 'View All My Actions' });
      break;
    case 'esh_reply':
      subject = `ESH replied: ${heading}`;
      headline = 'ESH replied about your action';
      lead = 'Open the conversation to read the reply and respond.';
      if (input.actionUrl) links.push({ href: input.actionUrl, label: 'Open the conversation' });
      break;
    case 'owner_reminder': {
      const days = input.daysOverdue ?? 0;
      if (input.followupKind === 'owner_pre_due') {
        subject = `Due soon: ${heading}`;
        headline = 'Your action is due soon';
        label = { text: 'Due soon', tone: 'soon' };
        lead = `A reminder while there is still time.${input.dueLabel ? ` ${input.dueLabel}.` : ''} Send ESH what you have done and they will review it.`;
      } else if (input.followupKind === 'owner_due') {
        subject = `Due today: ${heading}`;
        headline = 'Your action is due today';
        label = { text: 'Due today', tone: 'soon' };
        lead = 'Send ESH what you have done, or tell them in the conversation where it stands.';
      } else {
        subject = `Overdue: ${heading}`;
        headline = days === 1 ? 'Your action is a day overdue' : 'Your action is overdue';
        label = { text: 'Overdue', tone: 'late' };
        lead = `${days > 1 ? `This action passed its due date ${days} days ago. ` : 'This action has passed its due date. '}Send ESH what you have done, or tell them in the conversation what is holding it up.`;
      }
      if (input.actionUrl) links.push({ href: input.actionUrl, label: 'View finding & respond' });
      if (input.inboxUrl) links.push({ href: input.inboxUrl, label: 'View All My Actions' });
      break;
    }
    case 'escalation': {
      const level = input.escalationLevel ?? 1;
      const days = input.daysOverdue ?? 0;
      subject = `Escalation level ${level}: ${heading}`;
      // The level is in the label above the title, so the title does not repeat it.
      headline = 'An overdue action has been escalated to you';
      label = { text: `Escalation level ${level}`, tone: 'late' };
      lead = `${input.ownerEmail ?? 'The Action Owner'} was asked to correct this${days > 0 ? ` and is ${days} ${days === 1 ? 'day' : 'days'} past the due date` : ''}. ESH is asking for your support to get it done. The action stays with its owner: you are not being asked to do the work or to close it.`;
      if (input.actionUrl) links.push({ href: input.actionUrl, label: 'Open the action' });
      break;
    }
    case 'review_reminder':
      subject = `Still waiting for review: ${heading}`;
      headline = 'A submission is still waiting for you';
      label = { text: 'Review needed', tone: 'soon' };
      lead = `${input.ownerEmail ?? 'The Action Owner'} sent version ${input.submissionVersion ?? 1} for verification and nothing has been decided yet. The owner is not being chased while it sits with ESH.`;
      if (input.findingUrl) links.push({ href: input.findingUrl, label: 'Open the finding' });
      break;
    case 'effectiveness_due':
      subject = `Time to check it held: ${heading}`;
      headline = 'An effectiveness check is due';
      label = { text: 'Action needed', tone: 'soon' };
      /*
       * v268 - addressed to ESH, never to the named checker. `checker` is free
       * text, often a supervisor with no contact record, so there is nobody to
       * write to and no entitlement to write with (section 8).
       */
      lead =
        'This finding was closed on the strength of a correction, and somebody said they would go back and confirm it held. Today is that day. If it did not hold, recording the failure raises a linked finding and leaves this one closed.';
      if (input.findingUrl) links.push({ href: input.findingUrl, label: 'Open the finding' });
      break;
    case 'evidence_infected':
      subject = `Evidence quarantined: ${heading}`;
      headline = 'A file was quarantined after scanning';
      label = { text: 'Action needed', tone: 'soon' };
      /*
       * v270 - the owner believes they have submitted evidence. Somebody has
       * to tell them otherwise, and nobody can if ESH is not told first.
       */
      lead =
        'A file attached to this finding was found to be infected and has been quarantined, so it can no longer be opened. The owner has not been told: decide whether to ask them for a clean copy.';
      if (input.findingUrl) links.push({ href: input.findingUrl, label: 'Open the finding' });
      break;
    case 'escalation_exhausted':
      subject = `Escalation exhausted: ${heading}`;
      headline = 'The last escalation level has been reached';
      label = { text: 'Decision needed', tone: 'late' };
      lead = `${input.ownerEmail ?? 'The Action Owner'} is ${(input.daysOverdue ?? 0) > 0 ? `${input.daysOverdue} ${input.daysOverdue === 1 ? 'day' : 'days'} ` : ''}overdue and every configured level has been told. There is no further level: this is now a decision for ESH.`;
      if (input.findingUrl) links.push({ href: input.findingUrl, label: 'Open the finding' });
      break;
    case 'owner_reply':
      subject = `Owner update: ${heading}`;
      headline = 'The Action Owner sent an update';
      lead = `${input.ownerEmail ?? 'The Action Owner'} added a message to the conversation. It is an update, not a submission for verification.`;
      if (input.findingUrl) links.push({ href: input.findingUrl, label: 'Open the finding' });
      break;
    case 'escalation_reply':
      subject = `Escalation response: ${heading}`;
      headline = 'An escalation recipient responded';
      lead = `A person supporting ${input.ownerEmail ?? 'the Action Owner'} added a message to the conversation. The action still belongs to its owner.`;
      if (input.findingUrl) links.push({ href: input.findingUrl, label: 'Open the finding' });
      break;
    case 'changes_requested':
      subject = `More needed: ${heading}`;
      headline = 'ESH needs a little more';
      label = { text: 'Action needed', tone: 'soon' };
      lead =
        'ESH has looked at what you sent and asked for more before this can be closed. The details are in the conversation.';
      if (input.actionUrl) links.push({ href: input.actionUrl, label: 'Open the conversation' });
      break;
    case 'due_changed':
      subject = `New due date: ${heading}`;
      headline = 'Your action has a new due date';
      lead = `ESH changed the due date${input.dueLabel ? `. ${input.dueLabel}` : ''}. The reason is in the conversation.`;
      if (input.actionUrl) links.push({ href: input.actionUrl, label: 'Open the action' });
      break;
    case 'finding_closed':
      subject = `Closed: ${heading}`;
      headline = 'This finding is closed';
      lead =
        'ESH verified the correction and closed the finding. Nothing further is needed from you. Thank you.';
      break;
    case 'finding_reopened':
      subject = `Reopened: ${heading}`;
      headline = 'This finding has been reopened';
      label = { text: 'Action needed', tone: 'soon' };
      lead = 'ESH reopened it, so the action is with you again. The reason is in the conversation.';
      if (input.actionUrl) links.push({ href: input.actionUrl, label: 'View finding & respond' });
      if (input.inboxUrl) links.push({ href: input.inboxUrl, label: 'View All My Actions' });
      break;
    case 'reassigned_away':
      subject = `Handed over: ${heading}`;
      headline = 'This action is now with somebody else';
      lead =
        'ESH has given it to another address. Nothing further is needed from you; what you wrote is kept on the record.';
      break;
    case 'submission_received':
      subject = `Ready for review: ${heading}`;
      headline = 'An action is ready for your review';
      label = { text: 'Review needed', tone: 'soon' };
      lead = `${input.ownerEmail ?? 'The Action Owner'} submitted version ${input.submissionVersion ?? 1} for ESH verification.`;
      if (input.findingUrl) links.push({ href: input.findingUrl, label: 'Open the finding' });
      break;
    case 'submission_withdrawn':
      subject = `Submission withdrawn: ${heading}`;
      headline = 'A submission was withdrawn';
      lead = `${input.ownerEmail ?? 'The Action Owner'} withdrew version ${input.submissionVersion ?? 1} to revise it. Nothing is waiting for review until they submit again.`;
      if (input.findingUrl) links.push({ href: input.findingUrl, label: 'Open the finding' });
      break;
    default:
      subject = 'Your TAMCO ESH link';
      headline = 'Here is your new link';
      lead = input.actionUrl
        ? 'You asked for a new link to your action.'
        : 'You asked for a new link to the actions assigned to your email.';
      if (input.actionUrl) links.push({ href: input.actionUrl, label: 'Open action' });
      if (input.inboxUrl) links.push({ href: input.inboxUrl, label: 'Open my actions' });
      break;
  }
  subject = oneLine(subject).slice(0, 180);

  const forStaff =
    input.eventType === 'submission_received' ||
    input.eventType === 'submission_withdrawn' ||
    input.eventType === 'review_reminder' ||
    input.eventType === 'escalation_exhausted' ||
    input.eventType === 'owner_reply' ||
    input.eventType === 'escalation_reply';
  const noLinks = links.length === 0;
  const validity = noLinks
    ? 'This is for your records; there is nothing to open.'
    : forStaff
      ? 'Sign in to TAMCO Focus as usual to open it.'
      : input.eventType === 'access_link'
        ? `This link works once and for ${lifetime(input.expiresMinutes)}. If it has expired, ask for another from the page it opens.`
        : `Your secure links open ${links.length > 1 ? 'the assigned action or your list of open actions' : 'the assigned action'}. No account creation or password is needed. Each link works once on a device, for ${lifetime(input.expiresMinutes)}; after that the page offers a new one.`;
  const contact = forStaff ? '' : contactLine(input.eshContactName, input.eshContactEmail);
  const verification =
    input.eventType === 'access_link' || forStaff || noLinks
      ? ''
      : input.eventType === 'escalation'
        ? 'You can read the action and reply, or acknowledge that you have seen it. Submitting the evidence and closing the finding stay with the owner and ESH.'
        : 'ESH verifies the correction before the finding is closed.';
  const unmonitored = noLinks
    ? 'This mailbox is not monitored. Contact ESH if anything looks wrong.'
    : forStaff
      ? 'This mailbox is not monitored. Reply in the finding’s conversation.'
      : 'Please respond through the secure link. Email replies are not added to the conversation.';

  const facts = [
    { label: 'Reference', value: reference },
    { label: 'Action', value: title },
    { label: 'Location', value: location },
    { label: 'Due', value: due ? dueValue(due) : '' },
  ].filter((row) => row.value);
  const blocks: EmailBlock[] = [];
  if (facts.length) blocks.push({ kind: 'facts', rows: facts });
  // An escalation recipient is told plainly what is, and is not, theirs to do.
  if (input.eventType === 'escalation' && verification) {
    blocks.push({ kind: 'next', text: verification });
  }

  return rendered({
    product: PRODUCT,
    subject,
    preheader: lead,
    label,
    title: headline,
    intro: lead,
    blocks,
    actions: links,
    notes: [validity, input.eventType === 'escalation' ? '' : verification, contact].filter(
      Boolean,
    ),
    footer: [unmonitored],
    noReferrer: true,
  });
}

/** Concise v204 leadership delivery; all finding detail stays behind the link. */
export function renderWeeklyReportEmail(input: WeeklyReportEmailInput): RenderedEmail {
  const reportName = oneLine(input.reportName).slice(0, 120);
  const subject = oneLine(`Weekly ESH report: ${reportName}`).slice(0, 180);
  const captured = new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: input.timeZone,
  }).format(new Date(input.capturedAt));
  const summary = `${input.counts.open} open · ${input.counts.overdue} overdue · ${input.counts.awaiting} awaiting review · ${input.counts.closed} closed last week`;
  const departments = input.departments ?? [];
  const shown =
    input.departmentTotal && input.departmentTotal > departments.length
      ? `Showing ${departments.length} of ${input.departmentTotal} departments.`
      : '';
  const overdue = input.overdue ?? [];
  const day = (value: string) =>
    new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: input.timeZone }).format(
      new Date(value),
    );
  const closedPeriod =
    input.closedFrom && input.closedTo ? `${day(input.closedFrom)} to ${day(input.closedTo)}` : '';
  const validity = `This individual link works once and for ${lifetime(input.expiresMinutes)}. It opens a read-only report; do not forward it.`;

  const blocks: EmailBlock[] = [
    {
      kind: 'facts',
      rows: [
        { label: 'Open', value: String(input.counts.open) },
        { label: 'Overdue', value: String(input.counts.overdue) },
        { label: 'Awaiting review', value: String(input.counts.awaiting) },
        {
          label: 'Closed last week',
          value: `${input.counts.closed}${closedPeriod ? ` (${closedPeriod})` : ''}`,
        },
      ],
    },
  ];
  if (departments.length) {
    blocks.push({
      kind: 'table',
      heading: 'By department',
      columns: [
        { label: 'Department' },
        { label: 'Open', align: 'right' },
        { label: 'Overdue', align: 'right' },
        { label: 'Review', align: 'right' },
        { label: 'Closed', align: 'right' },
      ],
      rows: departments.map((row) => [
        oneLine(row.department),
        String(row.open),
        String(row.overdue),
        String(row.awaiting),
        String(row.closed),
      ]),
      note: shown || undefined,
    });
  }
  if (overdue.length) {
    blocks.push({
      kind: 'items',
      heading: 'Overdue and waiting on their owner',
      items: overdue.map((row) => ({
        title: oneLine(`${row.reference} · ${row.title}`),
        meta: row.owner ?? undefined,
        tag: row.dueLabel ? { label: row.dueLabel, tone: 'late' as const } : undefined,
      })),
    });
  }

  return rendered({
    product: PRODUCT,
    subject,
    preheader: summary,
    title: reportName,
    intro: `Saved snapshot captured ${captured}.`,
    blocks,
    actions: [{ label: 'Open weekly report', href: input.reportUrl }],
    notes: [validity, 'Restricted findings are excluded.'],
    footer: ['Email replies are not monitored.'],
    noReferrer: true,
  });
}

/** "Due 18 Sep 2026", with the time when one was set, in the organisation's zone. */
export function emailDueLabel(
  dueAt: string | null,
  dateOnly: boolean,
  timeZone: string,
): string | null {
  if (!dueAt) return null;
  const due = new Date(dueAt);
  const date = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone,
  }).format(due);
  if (dateOnly) return `Due ${date}`;
  const time = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone,
  }).format(due);
  return `Due ${date}, ${time}`;
}

export interface DigestItem {
  reference: string | null;
  title: string | null;
  dueLabel: string | null;
  escalationLevel?: number | null;
  /** An escalation recipient's own link to this one action. */
  actionUrl?: string | null;
}

export interface EshDigestEmailInput {
  eventType: 'owner_digest' | 'escalation_digest' | 'import_assignment';
  items: DigestItem[];
  inboxUrl: string | null;
  expiresMinutes: number;
  eshContactName?: string | null;
  eshContactEmail?: string | null;
}

/**
 * One letter about several actions (v207, §41).
 *
 * Consolidation is packaging: the list says exactly which actions, each with
 * its own date and its own link where it has one, so nothing is hidden behind
 * "and others". A digest of one reads as the single notice it is.
 */
export function renderEshDigestEmail(input: EshDigestEmailInput): RenderedEmail {
  const count = input.items.length;
  const plural = count === 1 ? 'action' : 'actions';
  const level = input.items.reduce(
    (highest, item) => Math.max(highest, item.escalationLevel ?? 0),
    0,
  );

  const subject = oneLine(
    input.eventType === 'escalation_digest'
      ? `Escalation level ${level}: ${count} overdue ${plural}`
      : input.eventType === 'import_assignment'
        ? `${count} ${plural} assigned to you`
        : `${count} ${plural} need your attention`,
  ).slice(0, 180);

  const headline =
    input.eventType === 'escalation_digest'
      ? `${count} overdue ${plural} escalated to you`
      : input.eventType === 'import_assignment'
        ? `You have ${count} ${plural}`
        : `${count} ${plural} need your attention`;

  const lead =
    input.eventType === 'escalation_digest'
      ? 'ESH is asking for your support on the actions below. Each one stays with its owner: you are not being asked to do the work or to close anything.'
      : input.eventType === 'import_assignment'
        ? 'These are existing findings, now recorded in TAMCO ESH. Their dates are the ones already agreed, so some may already be past due.'
        : 'Here is everything waiting on you today, in one message rather than one each.';

  const items = input.items.map((item) => {
    const heading = oneLine([item.reference, item.title].filter(Boolean).join(' · ')).slice(0, 160);
    const due = item.dueLabel ? oneLine(item.dueLabel) : '';
    const overdue = /^overdue/i.test(due);
    // Escalated actions are overdue by definition, so the level is what sets one apart.
    const tag = item.escalationLevel
      ? { label: `Level ${item.escalationLevel}`, tone: 'late' as const }
      : overdue
        ? { label: due, tone: 'late' as const }
        : undefined;
    const meta = item.escalationLevel || !overdue ? due : '';
    return { title: heading, meta: meta || undefined, tag, href: item.actionUrl || undefined };
  });

  /*
   * An escalation recipient has no list of their own, only one link per action.
   * Each action's title is its link, so a long digest stays a list rather than
   * a wall of buttons; a single action also gets the button.
   */
  const actions: EmailAction[] = [];
  if (input.inboxUrl) {
    actions.push({ label: 'View All My Actions', href: input.inboxUrl });
  } else {
    const linked = input.items.filter((item) => item.actionUrl);
    if (linked.length === 1) {
      const only = linked[0]!;
      const name = only.reference ? oneLine(only.reference) : 'the action';
      actions.push({ label: `Open ${name}`, href: only.actionUrl! });
    }
  }

  const validity = input.inboxUrl
    ? `Your link works once on this device, for ${lifetime(input.expiresMinutes)}; after that the page offers a new one.`
    : `Each link works once on this device, for ${lifetime(input.expiresMinutes)}.`;
  const contact = contactLine(input.eshContactName, input.eshContactEmail);

  return rendered({
    product: PRODUCT,
    subject,
    preheader: lead,
    label:
      input.eventType === 'escalation_digest'
        ? { text: `Escalation level ${level}`, tone: 'late' }
        : { text: 'Action needed', tone: 'soon' },
    title: headline,
    intro: lead,
    blocks: [{ kind: 'items', items }],
    actions,
    notes: [validity, contact].filter(Boolean),
    footer: ['Please respond through the secure link. Email replies are not read.'],
    noReferrer: true,
  });
}
