import AxeBuilder from '@axe-core/playwright';
import { createClient } from '@supabase/supabase-js';
import { config } from 'dotenv';
import { expect, test, type Page } from '@playwright/test';

config({ path: '.env.local', quiet: true });

/**
 * v329 — Follow-through, in the browser.
 *
 * The three screens the audit of 2 December 2026 asked for, end to end:
 *   - Log done work: small finished work goes on the record, and the manager
 *     sees it under My Team › Follow-through;
 *   - My Day lists quiet work with a one-line update box beside each item;
 *   - Start work on undated work asks for the date in place, then starts it.
 *
 * Lim owns the fixtures because he has no other work, and Izzul is his
 * reporting manager.
 */

const PASSWORD = process.env.SEED_USER_PASSWORD ?? 'LocalFocus123!';
const ZONE = 'Asia/Kuala_Lumpur';
const LIM = 'f0c05000-0000-4000-a000-000000000006';

function service() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
}

function localDate(days: number) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(
    new Date(Date.now() + days * 86_400_000),
  );
}

function endOfDay(days: number) {
  return new Date(`${localDate(days)}T23:59:59.999+08:00`).toISOString();
}

async function signIn(page: Page, email: string) {
  await page.context().clearCookies();
  await page.goto('/sign-in');
  await page.getByLabel('Email address').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/(today|work|goals)/, { timeout: 30_000 });
  await expect(page.locator('html')).toHaveAttribute('data-app-hydrated', 'true');
}

async function visit(page: Page, path: string) {
  await page.goto(path);
  await expect(page.locator('html')).toHaveAttribute('data-app-hydrated', 'true');
}

async function limTask(overrides: Record<string, unknown>) {
  const { data, error } = await service()
    .from('tasks')
    .insert({
      title: `v329 fixture ${crypto.randomUUID().slice(0, 8)}`,
      status: 'active',
      work_class: 'operational_action',
      focus_bucket: 'operational',
      origin: 'self_initiated',
      urgency: 'normal',
      primary_owner_id: LIM,
      created_by: LIM,
      ...overrides,
    })
    .select('id, title')
    .single();
  if (error) throw error;
  return data as { id: string; title: string };
}

async function removeTask(id: string) {
  const admin = service();
  await admin.from('notifications').delete().eq('task_id', id);
  const { error } = await admin.from('tasks').delete().eq('id', id);
  if (error) {
    await admin
      .from('tasks')
      .update({ deleted_at: new Date().toISOString(), deleted_by: LIM })
      .eq('id', id);
  }
}

test.describe('v329 follow-through', () => {
  test('small finished work is logged, and the manager sees it', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'The mutation runs once.');
    const title = `v329 helped Production ${crypto.randomUUID().slice(0, 8)}`;

    try {
      await signIn(page, 'lim@tamco.local');
      await visit(page, '/log');

      const scan = await new AxeBuilder({ page })
        .include('main')
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .analyze();
      expect(scan.violations).toEqual([]);

      // v331: an empty entry is stopped beside the field, with focus on it.
      await page.getByRole('button', { name: 'Log it' }).click();
      await expect(page.getByText('Say what you did.')).toBeVisible();
      await expect(page.getByLabel('What did you do?')).toBeFocused();

      await page.getByLabel('What did you do?').fill(title);
      await page.getByRole('radio', { name: '1 hour' }).check();
      await page.getByLabel('Who asked').fill('Line 3 supervisor');
      await page.getByRole('button', { name: 'Log it' }).click();
      await expect(page.getByRole('status')).toContainText('Logged');

      const row = page.locator('.log-row', { hasText: title });
      await expect(row).toBeVisible();
      await expect(row).toContainText('1 h');
      await expect(row).toContainText('Line 3 supervisor');

      await signIn(page, 'izzul@tamco.local');
      await visit(page, '/work?scope=team&filter=follow-through');
      await expect(
        page.getByRole('heading', { name: /Follow-through, last 90 days/ }),
      ).toBeVisible();
      await expect(page.locator('.log-row', { hasText: title })).toContainText('Lim Wei Sheng');
    } finally {
      await service().from('work_log_entries').delete().eq('title', title);
    }
  });

  test('quiet work is listed on My Day and updated in one line', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'The mutation runs once.');
    const task = await limTask({
      due_at: endOfDay(10),
      due_is_date_only: true,
      last_meaningful_update_at: new Date(Date.now() - 10 * 86_400_000).toISOString(),
    });

    try {
      await signIn(page, 'lim@tamco.local');
      await visit(page, '/today');

      const section = page.locator('#day-stale');
      await expect(section.getByRole('heading', { name: /Needs an update/ })).toBeVisible();
      const box = section.getByLabel(`Update on ${task.title}`);
      await box.fill('Quotes received, choosing a contractor on Friday.');
      await section.getByRole('button', { name: 'Post' }).first().click();
      /*
       * The confirmation is the work leaving the list: the update makes it no
       * longer quiet, and My Day refreshes without it. "Update posted." shows
       * only until that refresh lands, and when this is the only quiet work
       * the whole section goes with it, so it is not something to wait for
       * (it raced on CI, where the refresh is faster).
       */
      await expect(page.locator('#day-stale', { hasText: task.title })).toHaveCount(0);

      await expect
        .poll(async () => {
          const { data } = await service()
            .from('task_updates')
            .select('body')
            .eq('task_id', task.id);
          return (data ?? []).map((row) => row.body);
        })
        .toContain('Quotes received, choosing a contractor on Friday.');
    } finally {
      await removeTask(task.id);
    }
  });

  test('Start work on undated work asks for the date, then starts it', async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'The mutation runs once.');
    const task = await limTask({ status: 'backlog', due_at: null });

    try {
      await signIn(page, 'lim@tamco.local');
      await visit(page, '/work?tab=available');

      const row = page.locator('.task-row', { hasText: task.title });
      await row.getByRole('button', { name: 'Start work' }).click();
      const prompt = row.locator('.row-due-prompt');
      await expect(prompt).toContainText('When will it be done?');

      await prompt.getByLabel(/When will it be done/).fill(localDate(6));
      await prompt.getByRole('button', { name: 'Set date and start' }).click();

      await expect
        .poll(async () => {
          const { data } = await service()
            .from('tasks')
            .select('status, due_at')
            .eq('id', task.id)
            .single();
          return data?.status;
        })
        .toBe('active');
    } finally {
      await removeTask(task.id);
    }
  });
});
