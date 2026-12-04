/**
 * v334 — one layout for every email the platform sends.
 *
 * Notification emails, the Monday summary and Finding Management mail had
 * grown three hand-written shells, and each put its information in one run-on
 * paragraph. A person reads an email on a phone between other things; it has
 * to answer three questions in a glance — what is this, what is it about, what
 * do I do — so every email is now built from the same few blocks:
 *
 *   label    "Action needed", only when something is asked of the reader
 *   title    what happened, in a few words
 *   intro    one sentence of context
 *   blocks   the specifics: a list of work, a few facts, a quoted message,
 *            and "What to do" set apart from the rest
 *   actions  one primary button, rarely a secondary
 *   notes    what the reader should still know (a link's lifetime)
 *   footer   why they received it, in small print
 *
 * Email clients are not browsers. Everything is a table with inline styles,
 * colours are also given as `bgcolor` for Outlook, the button is a table cell
 * so it survives Outlook's renderer, and the plain-text part says the same
 * things in the same order.
 */

export type Tone = 'late' | 'soon' | 'done' | 'info' | 'neutral';

export interface EmailItem {
  title: string;
  /** One quiet line under the title: who, which task it belongs to. */
  meta?: string;
  tag?: { label: string; tone: Tone };
  /** Where the item itself opens, when each item has its own page. */
  href?: string;
}

export type EmailBlock =
  | { kind: 'paragraph'; text: string }
  | { kind: 'items'; heading?: string; items: EmailItem[]; more?: string }
  | { kind: 'facts'; rows: Array<{ label: string; value: string }> }
  | { kind: 'quote'; text: string; from?: string }
  | { kind: 'next'; text: string }
  | {
      kind: 'table';
      heading?: string;
      columns: Array<{ label: string; align?: 'left' | 'right' }>;
      rows: string[][];
      note?: string;
    };

export interface EmailAction {
  label: string;
  href: string;
}

export interface EmailDocument {
  product: string;
  subject: string;
  /** Inbox preview text. Defaults to the intro. */
  preheader?: string;
  label?: { text: string; tone: Tone };
  greeting?: string;
  title: string;
  intro?: string;
  blocks: EmailBlock[];
  actions: EmailAction[];
  notes?: string[];
  footer: string[];
  /** Finding Management links carry access tokens and must not leak as referrers. */
  noReferrer?: boolean;
}

const COLOR = {
  page: '#f2f4f7',
  card: '#ffffff',
  line: '#e3e8ee',
  text: '#16202e',
  body: '#2e3a4b',
  muted: '#5b6b7e',
  faint: '#7b8796',
  brand: '#1668e8',
  panel: '#f6f8fa',
} as const;

const TONES: Record<Tone, { fg: string; bg: string }> = {
  late: { fg: '#b4182d', bg: '#fdecee' },
  soon: { fg: '#8a5200', bg: '#fff3dd' },
  done: { fg: '#0f6e45', bg: '#e6f4ec' },
  info: { fg: '#1458c4', bg: '#e9f1fe' },
  neutral: { fg: '#4a5869', bg: '#eef1f5' },
};

const FONT = "'Segoe UI',-apple-system,BlinkMacSystemFont,Roboto,Helvetica,Arial,sans-serif";

export const escapeEmailHtml = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

const e = escapeEmailHtml;

/** Line breaks a person typed survive into the email; nothing else does. */
const multiline = (value: string) => e(value).replace(/\r?\n/g, '<br>');

function tag(label: string, tone: Tone) {
  const colour = TONES[tone];
  return `<span style="display:inline-block;padding:3px 9px;border-radius:999px;background:${colour.bg};color:${colour.fg};font-size:12px;line-height:16px;font-weight:600;white-space:nowrap">${e(label)}</span>`;
}

function blockHtml(block: EmailBlock): string {
  switch (block.kind) {
    case 'paragraph':
      return `<p style="margin:0 0 16px;font-size:15px;line-height:23px;color:${COLOR.body}">${multiline(block.text)}</p>`;

    case 'items': {
      const heading = block.heading
        ? `<div style="margin:0 0 8px;font-size:13px;line-height:18px;font-weight:700;color:${COLOR.text}">${e(block.heading)}</div>`
        : '';
      const rows = block.items
        .map(
          (item, index) =>
            `<tr><td style="padding:12px 14px;${index > 0 ? `border-top:1px solid ${COLOR.line};` : ''}vertical-align:top"><div style="font-size:15px;line-height:21px;font-weight:600;color:${COLOR.text}">${item.href ? `<a href="${e(item.href)}" style="color:${TONES.info.fg};text-decoration:underline">${e(item.title)}</a>` : e(item.title)}</div>${item.meta ? `<div style="margin-top:2px;font-size:13px;line-height:18px;color:${COLOR.muted}">${e(item.meta)}</div>` : ''}</td>${item.tag ? `<td align="right" style="padding:12px 14px 12px 0;${index > 0 ? `border-top:1px solid ${COLOR.line};` : ''}vertical-align:top;white-space:nowrap">${tag(item.tag.label, item.tag.tone)}</td>` : `<td style="${index > 0 ? `border-top:1px solid ${COLOR.line};` : ''}"></td>`}</tr>`,
        )
        .join('');
      const more = block.more
        ? `<tr><td colspan="2" style="padding:10px 14px;border-top:1px solid ${COLOR.line};font-size:13px;line-height:18px;color:${COLOR.muted}">${e(block.more)}</td></tr>`
        : '';
      return `<div style="margin:0 0 18px">${heading}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate;border-spacing:0;border:1px solid ${COLOR.line};border-radius:10px">${rows}${more}</table></div>`;
    }

    case 'facts': {
      const rows = block.rows
        .map(
          (row, index) =>
            `<tr><td style="padding:9px 14px 9px 0;${index > 0 ? `border-top:1px solid ${COLOR.line};` : ''}width:34%;vertical-align:top;font-size:13px;line-height:20px;color:${COLOR.muted}">${e(row.label)}</td><td style="padding:9px 0;${index > 0 ? `border-top:1px solid ${COLOR.line};` : ''}vertical-align:top;font-size:15px;line-height:20px;font-weight:600;color:${COLOR.text}">${multiline(row.value)}</td></tr>`,
        )
        .join('');
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px;border-collapse:collapse">${rows}</table>`;
    }

    case 'quote':
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px;border-collapse:collapse"><tr><td bgcolor="${COLOR.panel}" style="padding:12px 16px;border-left:3px solid ${COLOR.brand};background:${COLOR.panel};border-radius:0 8px 8px 0">${block.from ? `<div style="margin-bottom:4px;font-size:13px;line-height:18px;color:${COLOR.muted}">${e(block.from)}</div>` : ''}<div style="font-size:15px;line-height:22px;color:${COLOR.text}">${multiline(block.text)}</div></td></tr></table>`;

    case 'next':
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px;border-collapse:collapse"><tr><td bgcolor="${COLOR.panel}" style="padding:12px 16px;background:${COLOR.panel};border-radius:8px"><div style="font-size:13px;line-height:18px;font-weight:700;color:${COLOR.text}">What to do</div><div style="margin-top:2px;font-size:15px;line-height:22px;color:${COLOR.body}">${multiline(block.text)}</div></td></tr></table>`;

    case 'table': {
      const heading = block.heading
        ? `<div style="margin:0 0 8px;font-size:13px;line-height:18px;font-weight:700;color:${COLOR.text}">${e(block.heading)}</div>`
        : '';
      const head = block.columns
        .map(
          (column) =>
            `<th align="${column.align ?? 'left'}" style="padding:6px 8px 6px 0;font-size:12px;line-height:16px;font-weight:600;color:${COLOR.muted};border-bottom:1px solid ${COLOR.line}">${e(column.label)}</th>`,
        )
        .join('');
      const body = block.rows
        .map(
          (row) =>
            `<tr>${row
              .map(
                (cell, index) =>
                  `<td align="${block.columns[index]?.align ?? 'left'}" style="padding:8px 8px 8px 0;font-size:14px;line-height:20px;color:${COLOR.text};border-bottom:1px solid ${COLOR.line}">${e(cell)}</td>`,
              )
              .join('')}</tr>`,
        )
        .join('');
      const note = block.note
        ? `<div style="margin-top:8px;font-size:13px;line-height:18px;color:${COLOR.muted}">${e(block.note)}</div>`
        : '';
      return `<div style="margin:0 0 18px">${heading}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>${head}</tr>${body}</table>${note}</div>`;
    }
  }
}

function blockText(block: EmailBlock): string {
  switch (block.kind) {
    case 'paragraph':
      return block.text;
    case 'items':
      return [
        ...(block.heading ? [block.heading] : []),
        ...block.items.map(
          (item) =>
            `- ${item.title}${item.tag ? ` (${item.tag.label})` : ''}${item.meta ? `\n  ${item.meta}` : ''}${item.href ? `\n  ${item.href}` : ''}`,
        ),
        ...(block.more ? [block.more] : []),
      ].join('\n');
    case 'facts':
      return block.rows.map((row) => `${row.label}: ${row.value}`).join('\n');
    case 'quote':
      return `${block.from ? `${block.from}\n` : ''}"${block.text}"`;
    case 'next':
      return `What to do: ${block.text}`;
    case 'table':
      return [
        ...(block.heading ? [block.heading] : []),
        block.columns.map((column) => column.label).join(' | '),
        ...block.rows.map((row) => row.join(' | ')),
        ...(block.note ? [block.note] : []),
      ].join('\n');
  }
}

function buttonHtml(action: EmailAction, primary: boolean) {
  const background = primary ? COLOR.brand : COLOR.card;
  const colour = primary ? '#ffffff' : COLOR.brand;
  const border = primary ? COLOR.brand : '#c9d3df';
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="display:inline-table;margin:0 8px 8px 0;border-collapse:separate"><tr><td bgcolor="${background}" style="border-radius:8px;background:${background};border:1px solid ${border}"><a href="${e(action.href)}" style="display:inline-block;padding:12px 20px;font-family:${FONT};font-size:15px;line-height:20px;font-weight:600;color:${colour};text-decoration:none">${e(action.label)}</a></td></tr></table>`;
}

export function renderEmailDocument(doc: EmailDocument): { html: string; text: string } {
  const preheader = doc.preheader ?? doc.intro ?? doc.title;
  const label = doc.label
    ? `<div style="margin:0 0 10px">${tag(doc.label.text, doc.label.tone)}</div>`
    : '';
  const greeting = doc.greeting
    ? `<p style="margin:0 0 6px;font-size:15px;line-height:22px;color:${COLOR.muted}">Hello ${e(doc.greeting)},</p>`
    : '';
  const intro = doc.intro
    ? `<p style="margin:8px 0 0;font-size:15px;line-height:23px;color:${COLOR.body}">${multiline(doc.intro)}</p>`
    : '';
  const blocks = doc.blocks.map(blockHtml).join('');
  const actions = doc.actions.length
    ? `<tr><td style="padding:4px 32px 16px">${doc.actions.map((action, index) => buttonHtml(action, index === 0)).join('')}</td></tr>`
    : '';
  const notes = doc.notes?.length
    ? `<tr><td style="padding:0 32px 8px">${doc.notes.map((note) => `<p style="margin:0 0 8px;font-size:14px;line-height:21px;color:${COLOR.muted}">${multiline(note)}</p>`).join('')}</td></tr>`
    : '';
  const footer = doc.footer.length
    ? `<tr><td style="padding:16px 32px 28px"><div style="padding-top:16px;border-top:1px solid ${COLOR.line}">${doc.footer.map((line) => `<p style="margin:0 0 6px;font-size:12px;line-height:18px;color:${COLOR.faint}">${e(line)}</p>`).join('')}</div></td></tr>`
    : '';

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light">${doc.noReferrer ? '<meta name="referrer" content="no-referrer">' : ''}<title>${e(doc.subject)}</title></head><body style="margin:0;padding:0;background:${COLOR.page};color:${COLOR.text};font-family:${FONT}"><div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all">${e(preheader.slice(0, 180))}</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${COLOR.page}" style="border-collapse:collapse;background:${COLOR.page}"><tr><td align="center" style="padding:28px 12px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;max-width:560px;border-collapse:collapse"><tr><td style="padding:0 4px 12px;font-family:${FONT};font-size:14px;line-height:20px;font-weight:700;color:${COLOR.brand}">${e(doc.product)}</td></tr><tr><td bgcolor="${COLOR.card}" style="background:${COLOR.card};border:1px solid ${COLOR.line};border-radius:12px;font-family:${FONT}"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr><td style="padding:28px 32px 20px">${label}${greeting}<h1 style="margin:0;font-size:21px;line-height:28px;font-weight:700;color:${COLOR.text}">${e(doc.title)}</h1>${intro}</td></tr>${blocks ? `<tr><td style="padding:4px 32px 2px">${blocks}</td></tr>` : ''}${actions}${notes}${footer}</table></td></tr></table></td></tr></table></body></html>`;

  const text = [
    ...(doc.label ? [`[${doc.label.text}]`] : []),
    ...(doc.greeting ? [`Hello ${doc.greeting},`, ''] : []),
    doc.title,
    ...(doc.intro ? [doc.intro] : []),
    '',
    ...doc.blocks.flatMap((block) => [blockText(block), '']),
    ...doc.actions.map((action) => `${action.label}: ${action.href}`),
    ...(doc.notes?.length ? ['', ...doc.notes] : []),
    ...(doc.footer.length ? ['', '--', ...doc.footer] : []),
  ].join('\n');

  return { html, text };
}
