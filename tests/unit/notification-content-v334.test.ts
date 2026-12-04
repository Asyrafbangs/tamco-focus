import { describe, expect, it } from 'vitest';

import { notificationContent } from '@/server/email/notification-content';
import type { EmailBlock } from '@/server/email/layout';

/**
 * v334 — every shape the database writes a notice in, laid out for email.
 *
 * Each body here is a real notice from production (titles kept, as they are
 * the point), so a change to the wording in SQL that breaks the layout shows
 * up here rather than in somebody's inbox.
 */

function blocksOf<K extends EmailBlock['kind']>(blocks: EmailBlock[], kind: K) {
  return blocks.filter((block): block is Extract<EmailBlock, { kind: K }> => block.kind === kind);
}

describe('lists of work', () => {
  it('lays out a due-soon reminder as a list, with the rest counted and the next step apart', () => {
    const content = notificationContent({
      kind: 'due_soon',
      entity_type: null,
      title: '4 pieces of work due soon',
      body: '"Eric - Crane Proposal R&D area" is due 4 Dec; "Tressure Hunt Action" is due 4 Dec; "Follow up with Fong on Digitalization Initiative" is due 4 Dec; and 1 more. If it will not be ready, move the date now and say why.',
    });
    const [list] = blocksOf(content.blocks, 'items');
    expect(list!.items.map((item) => item.title)).toEqual([
      'Eric - Crane Proposal R&D area',
      'Tressure Hunt Action',
      'Follow up with Fong on Digitalization Initiative',
    ]);
    expect(list!.items[0]!.tag).toEqual({ label: 'Due 4 Dec', tone: 'soon' });
    expect(list!.more).toBe('And 1 more in TAMCO Focus.');
    expect(blocksOf(content.blocks, 'next')[0]!.text).toBe(
      'If it will not be ready, move the date now and say why.',
    );
  });

  it("shows a manager's team list with each owner and how late", () => {
    const content = notificationContent({
      kind: 'work_overdue',
      entity_type: null,
      title: '26 pieces of team work overdue',
      body: '"Contingency Plan ESH" (Amer Syazwan Mansoor) was due 30 Sep, 64 days ago; "HSE Plan 2027" (Amer Syazwan Mansoor) was due 2 Oct, 62 days ago; "Accident Tester Ilham CAPA" (Amer Syazwan Mansoor) was due 10 Oct, 54 days ago; and 23 more. Ask what is in the way and agree a date.',
    });
    const [list] = blocksOf(content.blocks, 'items');
    expect(list!.items[0]).toEqual({
      title: 'Contingency Plan ESH',
      meta: 'Amer Syazwan Mansoor · Was due 30 Sep',
      tag: { label: '64 days late', tone: 'late' },
    });
    expect(list!.more).toBe('And 23 more in TAMCO Focus.');
    expect(content.intro).toBe('This work belongs to people who report to you.');
  });

  it("reads the owner's repeat notice, where the days sit in brackets", () => {
    const content = notificationContent({
      kind: 'work_overdue',
      entity_type: 'task',
      title: 'Still overdue',
      body: '"Ergonomic Risk assessment - Asyraf Service Office" was due 27 Nov (6 days ago). Finish it, or agree a new date and record why.',
    });
    const [list] = blocksOf(content.blocks, 'items');
    expect(list!.items).toHaveLength(1);
    expect(list!.items[0]!.tag).toEqual({ label: '6 days late', tone: 'late' });
    expect(blocksOf(content.blocks, 'next')).toHaveLength(1);
  });

  it('lists quiet work with when it was last updated', () => {
    const content = notificationContent({
      kind: 'stale_work',
      entity_type: null,
      title: '5 pieces of work need an update',
      body: '"Update all SDS for BR1", last updated 27 Oct; "FF equipment signage improvement", last updated 30 Oct; "Lux Assessment - BR2", last updated 11 Nov; and 2 more. One line is enough: what changed, and what happens next.',
    });
    const [list] = blocksOf(content.blocks, 'items');
    expect(list!.items[2]!.tag).toEqual({ label: 'Last update 11 Nov', tone: 'neutral' });
    expect(list!.more).toBe('And 2 more in TAMCO Focus.');
  });
});

describe('one piece of work', () => {
  it('turns a moved date into facts, with the reason quoted', () => {
    const content = notificationContent({
      kind: 'due_date_changed',
      entity_type: 'task',
      title: 'Due date moved: Cotton Box Inspection and disposal',
      body: 'Nagarajan Munusamy moved it from 27 Nov to 4 Dec. It was 6 days overdue. Reason: "Logistics transporter not available".',
    });
    expect(content.heading).toBe('Due date moved');
    expect(blocksOf(content.blocks, 'items')[0]!.items[0]!.title).toBe(
      'Cotton Box Inspection and disposal',
    );
    expect(blocksOf(content.blocks, 'facts')[0]!.rows).toEqual([
      { label: 'Moved by', value: 'Nagarajan Munusamy' },
      { label: 'New due date', value: '4 Dec (was 27 Nov)' },
      { label: 'Overdue when moved', value: '6 days' },
    ]);
    expect(blocksOf(content.blocks, 'quote')[0]).toEqual({
      kind: 'quote',
      from: 'Reason given',
      text: 'Logistics transporter not available',
    });
  });

  it('says plainly when a move had no reason', () => {
    const content = notificationContent({
      kind: 'due_date_changed',
      entity_type: 'task',
      title: 'Due date moved: Hose boxes replacement',
      body: 'Muhammad Syarifuddin Ajmal moved it from 30 Oct to 27 Nov.',
    });
    expect(blocksOf(content.blocks, 'facts')[0]!.rows).toHaveLength(2);
    expect(blocksOf(content.blocks, 'paragraph')[0]!.text).toBe('No reason was given.');
  });

  it('names the work on its own line and keeps the sentence about it', () => {
    const content = notificationContent({
      kind: 'completion_review_assigned',
      entity_type: null,
      title: 'Completion review needed',
      body: '"outsourcing costing  FE services 2027" was completed and needs your review decision.',
    });
    expect(blocksOf(content.blocks, 'items')[0]!.items[0]!.title).toBe(
      'outsourcing costing  FE services 2027',
    );
    expect(blocksOf(content.blocks, 'paragraph')[0]!.text).toBe(
      'This work was completed and needs your review decision.',
    );
  });

  it('quotes the note when a completion is sent back', () => {
    const content = notificationContent({
      kind: 'completion_review_assigned',
      entity_type: null,
      title: 'Changes requested',
      body: '"JIB CRANE TRAINING FOR BR2" needs more work: Mne attachment nyee',
    });
    expect(blocksOf(content.blocks, 'quote')[0]).toMatchObject({
      from: "Reviewer's note",
      text: 'Mne attachment nyee',
    });
  });

  it('splits a contribution into the step, its parent, its date and what else happened', () => {
    const content = notificationContent({
      kind: 'collaboration_handoff',
      entity_type: 'checklist_item',
      title: 'New contribution assigned',
      body: 'Request quotation for fire extinguisher Chimney - Fire vendor · Part of "Spray Booth New System". Due 30 Nov. Assigned by Izzul Asyraf. Ready to start.',
    });
    expect(blocksOf(content.blocks, 'items')[0]!.items[0]).toEqual({
      title: 'Request quotation for fire extinguisher Chimney - Fire vendor',
      meta: 'Part of Spray Booth New System',
      tag: { label: 'Due 30 Nov', tone: 'info' },
    });
    expect(blocksOf(content.blocks, 'paragraph')[0]!.text).toBe(
      'Assigned by Izzul Asyraf. Ready to start.',
    );
  });

  it('keeps who it is waiting on', () => {
    const content = notificationContent({
      kind: 'collaboration_handoff',
      entity_type: 'task_step',
      title: 'Contribution overdue on your work',
      body: 'SPKA Installation · Waiting on Nagarajan Munusamy. Part of "FC Renewal & SPKA Installation". It was due 30 Nov.',
    });
    expect(blocksOf(content.blocks, 'items')[0]!.items[0]).toEqual({
      title: 'SPKA Installation',
      meta: 'Waiting on Nagarajan Munusamy · Part of FC Renewal & SPKA Installation',
      tag: { label: 'Was due 30 Nov', tone: 'late' },
    });
  });
});

describe('somebody said something', () => {
  it('quotes an update request under the step it is about', () => {
    const content = notificationContent({
      kind: 'update_requested',
      entity_type: 'step_update_request',
      title: 'Update requested: Compare SPKA aggrement',
      body: 'Amer Syazwan Mansoor asked you for an update on this step of FC Renewal & SPKA Installation: "Morning Naga , as discussed yesterday please get sign approval for the agreement"',
    });
    expect(content.heading).toBe('Update requested');
    expect(content.intro).toBe('Amer Syazwan Mansoor asked you for an update.');
    expect(blocksOf(content.blocks, 'items')[0]!.items[0]).toEqual({
      title: 'Compare SPKA aggrement',
      meta: 'Step of FC Renewal & SPKA Installation',
    });
    expect(blocksOf(content.blocks, 'quote')[0]!.text).toBe(
      'Morning Naga , as discussed yesterday please get sign approval for the agreement',
    );
  });

  it('keeps the line breaks of a reply', () => {
    const content = notificationContent({
      kind: 'update_request_answered',
      entity_type: 'task_update',
      title: 'Update received: FC Renewal 2026',
      body: 'Amer Syazwan Mansoor replied: "Latest update from FFI\r\nbalance job will be done by fire fighter on Tues"',
    });
    expect(blocksOf(content.blocks, 'quote')[0]!.text).toBe(
      'Latest update from FFI\r\nbalance job will be done by fire fighter on Tues',
    );
  });
});

describe('anything else', () => {
  it('turns an instruction-only notice into What to do', () => {
    const content = notificationContent({
      kind: 'manager_decision_required',
      entity_type: null,
      title: 'Cotton Box Inspection and disposal marked as not required',
      body: 'Accept it, or return it if the work still needs doing.',
    });
    expect(content.blocks).toEqual([
      { kind: 'next', text: 'Accept it, or return it if the work still needs doing.' },
    ]);
  });

  it('shows a sentence it does not recognise as written, so nothing is lost', () => {
    const content = notificationContent({
      kind: 'barrier_raised',
      entity_type: 'barrier',
      title: 'Barrier resolved',
      body: 'done',
    });
    expect(content.blocks).toEqual([{ kind: 'paragraph', text: 'done' }]);
  });
});
