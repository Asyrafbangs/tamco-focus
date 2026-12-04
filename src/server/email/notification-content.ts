import type { EmailBlock, EmailItem } from './layout';

/**
 * v334 — a notification's sentence, laid out.
 *
 * The database writes each notice as one sentence, because the same words
 * appear in the bell, where one sentence is right. An email has room to show
 * the parts: which work, how late, who said what, and what to do. This reads
 * the handful of shapes the database writes (see the cases below, all taken
 * from real notices) and lays each out as blocks. Anything it does not
 * recognise is shown as the sentence it is, so a new or changed notice is
 * never lost, only plainer.
 */

export interface NotificationContentInput {
  kind: string;
  title: string;
  body: string;
  entity_type: string | null;
}

export interface NotificationContent {
  /** The heading inside the email. The subject keeps the full title. */
  heading: string;
  intro?: string;
  blocks: EmailBlock[];
}

const DAY = String.raw`\d{1,2} [A-Z][a-z]{2}`;

/** The closing sentences the database uses to say what to do next. */
const NEXT_STEPS = [
  'If it will not be ready, move the date now and say why.',
  'One line is enough: what changed, and what happens next.',
  'Finish it, or agree a new date and record why.',
  'Ask what is in the way and agree a date.',
  'Accept it, or return it if the work still needs doing.',
];

/** Titles written as "What happened: which work". */
const PREFIXED_TITLE =
  /^(Due date moved|Due date changed|Update requested|Update received|Step completed): (.+)$/;

/** Only where the title does not already say it. */
const LIST_INTRO: Record<string, string> = {
  stale_work: 'Nothing has been posted on these for a while.',
};

function splitNextStep(body: string): { rest: string; next?: string } {
  for (const sentence of NEXT_STEPS) {
    if (body.endsWith(sentence)) {
      return { rest: body.slice(0, -sentence.length).trim(), next: sentence };
    }
  }
  return { rest: body };
}

function plural(count: number, word: string) {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/*
 * A list of work, as the reminders write it:
 *   "Title" is due 4 Dec; "Title" is due 4 Dec; and 1 more.
 *   "Title" (Owner) was due 30 Sep, 64 days ago; … and 23 more.
 *   "Title" was due 30 Sep (64 days ago); …
 *   "Title", last updated 27 Oct; …
 */
const LIST_ITEM = new RegExp(
  String.raw`"([^"]+)"(?: \(([^)]+)\))?(?: (is due|was due) (${DAY})(?:,? \(?(\d+) days? ago\)?)?|, last updated (${DAY}))`,
  'y',
);

function parseList(text: string): { items: EmailItem[]; more: number } | null {
  const items: EmailItem[] = [];
  let at = 0;
  for (;;) {
    LIST_ITEM.lastIndex = at;
    const match = LIST_ITEM.exec(text);
    if (!match) break;
    const [whole, title, owner, verb, day, daysAgo, lastUpdated] = match;
    let tag: EmailItem['tag'];
    const meta: string[] = [];
    if (owner) meta.push(owner);
    if (lastUpdated) {
      tag = { label: `Last update ${lastUpdated}`, tone: 'neutral' };
    } else if (verb === 'is due') {
      tag = { label: `Due ${day}`, tone: 'soon' };
    } else if (daysAgo) {
      tag = { label: `${plural(Number(daysAgo), 'day')} late`, tone: 'late' };
      meta.push(`Was due ${day}`);
    } else {
      tag = { label: `Was due ${day}`, tone: 'late' };
    }
    items.push({ title: title!, meta: meta.join(' · ') || undefined, tag });
    at += whole.length;
    if (text.startsWith('; ', at)) at += 2;
    else break;
  }
  if (items.length === 0) return null;

  const tail = text.slice(at).trim();
  const moreMatch = /^(?:and )?(\d+) more\.?$/.exec(tail);
  if (tail && tail !== '.' && !moreMatch) return null;
  return { items, more: moreMatch ? Number(moreMatch[1]) : 0 };
}

/*
 * One piece of work and what happened to it:
 *   Subject · Part of "Parent". Due 30 Nov. Assigned by X. Ready to start.
 *   Subject · On "Parent". Due 30 Sep. Added by X.
 *   Subject · Waiting on X. Part of "Parent". It was due 30 Nov.
 *   Subject · It was due 2 Dec.
 */
function parseDotted(body: string): { item: EmailItem; sentences: string[] } | null {
  const split = body.indexOf(' · ');
  if (split <= 0) return null;
  const title = body.slice(0, split).trim();
  let rest = body.slice(split + 3).trim();
  const meta: string[] = [];
  let tag: EmailItem['tag'];

  const waiting = /^Waiting on ([^.]+)\.\s*/.exec(rest);
  if (waiting) {
    meta.push(`Waiting on ${waiting[1]}`);
    rest = rest.slice(waiting[0].length);
  }
  const parent = /^(Part of|On) "([^"]+)"\.\s*/.exec(rest);
  if (parent) {
    meta.push(`${parent[1] === 'On' ? 'On' : 'Part of'} ${parent[2]}`);
    rest = rest.slice(parent[0].length);
  }

  const sentences: string[] = [];
  for (const sentence of rest.match(/[^.]+(?:\.(?!\d)|$)/g) ?? []) {
    const clean = sentence.trim();
    if (!clean) continue;
    const late = new RegExp(`^It was due (${DAY})\\.?$`).exec(clean);
    const soon = new RegExp(`^It is due (tomorrow|today), (${DAY})\\.?$`).exec(clean);
    const due = new RegExp(`^Due (${DAY})\\.?$`).exec(clean);
    if (late && !tag) tag = { label: `Was due ${late[1]}`, tone: 'late' };
    else if (soon && !tag) tag = { label: `Due ${soon[1]}, ${soon[2]}`, tone: 'soon' };
    else if (due && !tag) tag = { label: `Due ${due[1]}`, tone: 'info' };
    else sentences.push(clean);
  }
  return { item: { title, meta: meta.join(' · ') || undefined, tag }, sentences };
}

/*
 * A due date moved:
 *   X moved it from 27 Nov to 4 Dec. It was 6 days overdue. Reason: "…".
 *   X changed it from 30 Sep to 31 Oct.
 */
const DATE_MOVE = new RegExp(
  String.raw`^(.+?) (moved|changed) it from (${DAY}) to (${DAY})\.(?: It was (\d+) days? overdue\.)?(?: Reason: "([\s\S]*)"\.?)?$`,
);

function parseDateMove(body: string): EmailBlock[] | null {
  const match = DATE_MOVE.exec(body);
  if (!match) return null;
  const [, who, , from, to, overdueDays, reason] = match;
  const rows = [
    { label: 'Moved by', value: who! },
    { label: 'New due date', value: `${to} (was ${from})` },
  ];
  if (overdueDays) {
    rows.push({ label: 'Overdue when moved', value: plural(Number(overdueDays), 'day') });
  }
  const blocks: EmailBlock[] = [{ kind: 'facts', rows }];
  blocks.push(
    reason
      ? { kind: 'quote', from: 'Reason given', text: reason }
      : { kind: 'paragraph', text: 'No reason was given.' },
  );
  return blocks;
}

/*
 * Somebody said something:
 *   X replied: "…"
 *   X asked you for an update on this step of Parent: "…"
 *   X asked you for an update: "…"
 *   X asked you for an update on this work.
 *   X completed this step of Parent.
 */
function parseSaid(body: string): { intro: string; meta?: string; quote?: EmailBlock } | null {
  const replied = /^(.+?) replied: "([\s\S]*)"$/.exec(body);
  if (replied) {
    return {
      intro: `${replied[1]} replied.`,
      quote: { kind: 'quote', from: replied[1], text: replied[2]! },
    };
  }
  const asked =
    /^(.+?) asked you for an update(?: on this step of (.+?)| on this work)?(?:: "([\s\S]*)"|\.)$/.exec(
      body,
    );
  if (asked) {
    return {
      intro: `${asked[1]} asked you for an update.`,
      meta: asked[2] ? `Step of ${asked[2]}` : undefined,
      quote: asked[3] ? { kind: 'quote', from: asked[1], text: asked[3] } : undefined,
    };
  }
  const completed = /^(.+?) completed this step of (.+?)\.$/.exec(body);
  if (completed) {
    return { intro: `${completed[1]} completed this step.`, meta: `Step of ${completed[2]}` };
  }
  return null;
}

/*
 * A sentence about one named piece of work:
 *   "Title" was completed and needs your review decision.
 *   Your completion of "Title" was accepted.
 *   X assigned "Title". It is waiting in Available until you activate it.
 *   "Title" needs more work: note
 */
function parseQuotedSubject(
  body: string,
): { item: EmailItem; sentence?: string; quote?: EmailBlock } | null {
  const needsWork = /^"([^"]+)" needs more work: ([\s\S]+)$/.exec(body);
  if (needsWork) {
    return {
      item: { title: needsWork[1]! },
      sentence: 'It needs more work before it can be accepted.',
      quote: { kind: 'quote', from: "Reviewer's note", text: needsWork[2]! },
    };
  }
  const first = /"([^"]+)"/.exec(body);
  if (!first) return null;
  const atStart = first.index === 0;
  const sentence = (
    body.slice(0, first.index) +
    (atStart ? 'This work' : 'this work') +
    body.slice(first.index + first[0].length)
  ).trim();
  return { item: { title: first[1]! }, sentence };
}

export function notificationContent(input: NotificationContentInput): NotificationContent {
  const body = input.body.trim();
  const prefixed = PREFIXED_TITLE.exec(input.title.trim());
  const heading = prefixed ? prefixed[1]! : input.title.trim();
  const subjectItem: EmailItem | null = prefixed ? { title: prefixed[2]! } : null;

  const { rest, next } = splitNextStep(body);
  const nextBlock: EmailBlock[] = next ? [{ kind: 'next', text: next }] : [];

  // A list of work: reminders, overdue notices, the manager's team list.
  const list = parseList(rest);
  if (list) {
    const team = /team work/.test(input.title);
    return {
      heading,
      intro: team
        ? 'This work belongs to people who report to you.'
        : (LIST_INTRO[input.kind] ?? undefined),
      blocks: [
        {
          kind: 'items',
          items: list.items,
          more: list.more ? `And ${list.more} more in TAMCO Focus.` : undefined,
        },
        ...nextBlock,
      ],
    };
  }

  // A due date moved.
  const moved = parseDateMove(rest);
  if (moved) {
    return {
      heading,
      blocks: [
        ...(subjectItem ? [{ kind: 'items', items: [subjectItem] } as EmailBlock] : []),
        ...moved,
      ],
    };
  }

  // Somebody said something about a piece of work.
  const said = parseSaid(rest);
  if (said) {
    const item = subjectItem ? { ...subjectItem, meta: said.meta } : null;
    return {
      heading,
      intro: said.intro,
      blocks: [
        ...(item ? [{ kind: 'items', items: [item] } as EmailBlock] : []),
        ...(said.quote ? [said.quote] : []),
        ...nextBlock,
      ],
    };
  }

  // One piece of work, "Subject · Part of …".
  const dotted = parseDotted(rest);
  if (dotted) {
    return {
      heading,
      blocks: [
        { kind: 'items', items: [dotted.item] },
        ...(dotted.sentences.length
          ? [{ kind: 'paragraph', text: dotted.sentences.join(' ') } as EmailBlock]
          : []),
        ...nextBlock,
      ],
    };
  }

  // A sentence naming one piece of work in quotes.
  const quoted = subjectItem ? null : parseQuotedSubject(rest);
  if (quoted) {
    return {
      heading,
      blocks: [
        { kind: 'items', items: [quoted.item] },
        ...(quoted.sentence ? [{ kind: 'paragraph', text: quoted.sentence } as EmailBlock] : []),
        ...(quoted.quote ? [quoted.quote] : []),
        ...nextBlock,
      ],
    };
  }

  // Anything else, as written.
  return {
    heading,
    blocks: [
      ...(subjectItem ? [{ kind: 'items', items: [subjectItem] } as EmailBlock] : []),
      ...(rest ? [{ kind: 'paragraph', text: rest } as EmailBlock] : []),
      ...nextBlock,
    ],
  };
}
