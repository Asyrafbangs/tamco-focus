import { expect, test, type Page } from '@playwright/test';

/**
 * v132 — My Team answers three questions in the order a manager asks them.
 *
 * Who needs me, what is everyone carrying, and what has actually been
 * delivered. Before this the page could answer the first, hinted at the
 * second, and answered the third only as a collapsed list of everything
 * finished in a fixed 31 days — with no way to widen it, so a quarterly
 * conversation had no evidence in the product at all.
 *
 * The other half of the change is what is deliberately NOT here: no score. A
 * single productivity number would have to decide how a Major Project compares
 * with a PPE check, and every answer it could give rewards whoever does the
 * smallest work. Delivery is split by kind so the manager can see what the
 * count is made of.
 */

const PASSWORD = process.env.SEED_USER_PASSWORD ?? 'LocalFocus123!';

async function signIn(page: Page, email: string) {
  await page.goto('/sign-in');
  await page.getByLabel('Email address').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/today$/, { timeout: 30_000 });
  await expect(page.locator('html')).toHaveAttribute('data-app-hydrated', 'true');
}

async function openTeam(page: Page, query = '') {
  await page.goto(`/work?scope=team${query}`);
  await expect(page.locator('html')).toHaveAttribute('data-app-hydrated', 'true');
}

test.describe('v132 the snapshot', () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page, 'izzul@tamco.local');
    await openTeam(page);
  });

  test('offers the team views as navigation and no card row above them', async ({ page }) => {
    /*
     * v132 put four figures here — People / Needs attention / Available work /
     * Completed — and section 3 of the change specification supersedes them:
     * that card row became the central navigation, which is a dashboard in
     * front of the list a manager came to read.
     *
     * The invariant is that absence, not the number of views. v232 adds Recent
     * activity as a genuine fourth destination — a list of what the team did,
     * which is a place to go rather than a figure to read. Attention stays a
     * filter inside Team, as the next test insists.
     */
    await expect(page.locator('.team-snapshot')).toHaveCount(0);

    const views = page.getByRole('navigation', { name: 'Team views' });
    // v329 - Follow-through joined as the fifth view.
    await expect(views.getByRole('link')).toHaveCount(5);
    await expect(views.getByRole('link', { name: /Team/ })).toBeVisible();
    await expect(views.getByRole('link', { name: /Waiting/ })).toBeVisible();
    await expect(views.getByRole('link', { name: /Completed/ })).toBeVisible();
    await expect(views.getByRole('link', { name: /Recent activity/ })).toBeVisible();
    await expect(views.getByRole('link', { name: /Follow-through/ })).toBeVisible();
  });

  test('reaches unstarted work as a view, with attention a filter inside Team', async ({
    page,
  }) => {
    // Attention narrows the people list; it is not a fourth destination.
    const filter = page.getByRole('navigation', { name: 'Team filter' });
    await expect(filter.getByRole('link')).toHaveCount(2);
    await expect(filter.getByRole('link', { name: /Waiting/i })).toHaveCount(0);

    await page
      .getByRole('navigation', { name: 'Team views' })
      .getByRole('link', { name: /Waiting/ })
      .click();
    await expect(page).toHaveURL(/filter=available/);
    await expect(page.locator('.focus-panel')).toContainText('Work that has not started yet');
  });

  test('each view replaces the people table rather than stacking on top of it', async ({
    page,
  }) => {
    /*
     * The table was rendered for "every filter except Waiting and Completed",
     * so each view added afterwards inherited it by default: Recent activity
     * showed its cards and then the whole people table underneath, which is
     * two answers to two different questions on one screen. A manager should
     * never have to wonder why they clicked a tab.
     */
    const rows = page.getByTestId('my-team-person-row');
    // Team is the view that is about people, so it is the view that has them.
    expect(await rows.count()).toBeGreaterThan(0);

    for (const filter of ['available', 'delivered', 'updates']) {
      await openTeam(page, `&filter=${filter}`);
      await expect(page.locator('.focus-tab-meaning')).toBeVisible();
      expect(await rows.count(), `${filter} still renders the people table`).toBe(0);
    }

    // And attention is a filter inside Team, so it keeps them.
    await openTeam(page, '&filter=attention');
    await expect(page.getByTestId('my-team-person-row').first()).toBeVisible();
  });

  test('the window is a choice, and it is never all time', async ({ page }) => {
    /*
     * The rule outlives the strip it was written for: a lifetime figure
     * flatters whoever has been here longest and says nothing about now.
     */
    // v233 — Completed is one of the two views read over a period, so it is
    // where the control lives and where this rule is checked.
    await page.goto('/work?scope=team&filter=delivered');
    await expect(page.locator('html')).toHaveAttribute('data-app-hydrated', 'true');
    /*
     * v248 moved the window out of the tab row and into the panel it narrows:
     * beside the tabs it read as a control over the whole of My Team, which is
     * exactly what §20 says it is not.
     */
    const picker = page.locator('.team-list-head .period-picker');
    await expect(picker.getByRole('button')).toContainText('Last 30 days');
    await picker.getByRole('button').click();

    const menu = page.locator('.period-picker-panel');
    await expect(menu.getByRole('link')).toHaveCount(5);
    await expect(menu.getByRole('link', { name: /all time/i })).toHaveCount(0);
    await expect(menu.getByRole('link', { name: 'Last 30 days' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(menu.getByLabel('From')).toBeVisible();
    await expect(menu.getByLabel('To')).toBeVisible();

    await menu.getByRole('link', { name: 'Last 90 days' }).click();
    await expect(page).toHaveURL(/period=90/);
    await expect(page.locator('.team-list-head .period-picker').getByRole('button')).toContainText(
      'Last 90 days',
    );
  });

  test('the chosen window survives opening a person', async ({ page }) => {
    // Widening to ninety days and then opening somebody should not silently
    // put the question back to thirty.
    await openTeam(page, '&period=90');
    await page.getByTestId('my-team-person-row').first().locator('strong').first().click();
    const panel = page.getByTestId('my-team-person-panel');
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('last 90 days');
  });
});

test.describe('v132 the person expansion', () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page, 'izzul@tamco.local');
    await openTeam(page);
    // The name, not the centre of the row: on a phone the row is a tall
    // stack of bands and its middle is not a reliable place to press.
    await page
      .getByTestId('my-team-person-row')
      .filter({ hasText: 'Izzah' })
      .getByText('Izzah Nurul')
      .click();
    await expect(page.getByTestId('my-team-person-panel')).toBeVisible();
  });

  test('reads the week, then the work, then what closed', async ({ page }) => {
    const panel = page.getByTestId('my-team-person-panel');
    const headings = await panel
      .locator('.team-person-section > h4, .team-person-section > summary')
      .allInnerTexts();
    const order = headings.map((text) => text.trim().split('\n')[0]!.trim());

    /*
     * v143 §6 fixes this order, and the reason is the order of the questions:
     * what did the two of them agree, what else is being carried, what has not
     * begun, what is the routine doing, what actually closed — and only then
     * the running commentary. Delivery stays above the update feed because a
     * list of edits says somebody has been busy and what closed says what came
     * of it.
     *
     * "Needs your decision" is not in this list because §6 forbids rendering
     * it for everyone. It appears only when the manager actually owes an
     * answer, so it is dropped here rather than asserted as always-first —
     * which is how the old drawer had it, and why every healthy person carried
     * a panel saying nothing was needed.
     */
    /*
     * v189 — "Needs attention" (what is late or due soon) is conditional in the
     * same way, and comes first when it is there.
     */
    /*
     * v236 made "Current focus" unconditional: what somebody said they are
     * working on is something a manager opens them to read, and "Not set" is a
     * real answer rather than a reason to omit the section. v323 moved it
     * below the two conditional blocks without making it conditional.
     */
    /*
     * v323 reorders the three conditional blocks at the top. The panel sits
     * beside the roster now rather than inside it, and the roster carries the
     * load and the exceptions — so the panel's first screen answers the two
     * questions a roster card cannot: what do I have to decide, and what is
     * late. What somebody is on follows, above the lists it gives meaning to.
     */
    /*
     * Named for whose action it is since v324: a manager asked for the
     * distinction outright, because not every overdue task is theirs to
     * intervene in.
     */
    const withoutDecision = order[0]?.startsWith('Action needed from you') ? order.slice(1) : order;
    const withoutAttention = withoutDecision[0]?.startsWith('Work needs attention')
      ? withoutDecision.slice(1)
      : withoutDecision;
    const rest = withoutAttention[0]?.startsWith('Current focus')
      ? withoutAttention.slice(1)
      : withoutAttention;
    /*
     * v157 puts "Contributions to others" straight after the person's own
     * active work: both answer "what else is being carried", and the steps
     * they owe on somebody else's work are the half their own list cannot show.
     *
     * v236 renamed two of them to what the tabs above have called the same
     * work since v233 and v232: Waiting, and Recent activity.
     */
    const expected = [
      'This week’s priorities',
      'Other active work',
      'Contributions to others',
      'Waiting',
      'Routines',
      'Completed',
      'Recent activity',
    ];
    /*
     * The order, not the roll call.
     *
     * v324 renders no disclosure for a section with nothing in it, so which of
     * the six are on screen depends on the person — but whichever are there
     * must be in this order, and whichever are not must be named in the
     * sentence that replaced them. Asserting the full list by length made the
     * spec a fixture check: it failed on a person who had completed nothing,
     * which is not a defect in the ordering it exists to protect.
     */
    let cursor = 0;
    for (const text of rest) {
      const found = expected.findIndex((name, index) => index >= cursor && text.includes(name));
      expect(
        found,
        `"${text}" is out of order, or is not a section this panel should show`,
      ).toBeGreaterThanOrEqual(0);
      cursor = found + 1;
    }
    const missing = expected.filter((name) => !rest.some((text) => text.includes(name)));
    if (missing.length > 0) {
      await expect(
        panel.getByTestId('team-person-tail-empty'),
        `${missing.join(', ')} is absent without being accounted for`,
      ).toContainText(/\S/);
    }
  });

  test('never renders a null update', async ({ page }) => {
    /*
     * `String(update.body)` turned a null body into the four characters
     * "null", which appeared as somebody's most recent meaningful change.
     * System rows carry no body and belong to the audit trail, not to a list
     * headed "what changed".
     *
     * Counted rather than looked at, so a collapsed section is still covered:
     * the text is in the DOM either way, and §6 collapses this one.
     */
    const panel = page.getByTestId('my-team-person-panel');
    await expect(panel.getByText('null', { exact: true })).toHaveCount(0);
    await expect(panel.getByText('undefined', { exact: true })).toHaveCount(0);
  });

  test('shows load signals without turning them into a score', async ({ page }) => {
    /*
     * The figures moved onto the row itself in v142 §3, where they are read
     * across the whole team rather than one person at a time. Asserted there
     * because the expansion's own signal line is conditional — somebody with
     * nothing overdue and nothing stalled correctly has none, and a test that
     * demanded one would be demanding a problem.
     */
    const row = page.getByTestId('my-team-person-row').filter({ hasText: 'Izzah' });
    await expect(row.locator('[data-cell="person"]')).toContainText(
      /(overdue|active|waiting|Nothing active)/,
    );

    // No percentage, no rating, no "efficiency": every one of those would have
    // to rank a Major Project against a PPE check.
    const panel = page.getByTestId('my-team-person-panel');
    await expect(panel.getByText(/efficiency/i)).toHaveCount(0);
    await expect(panel.getByText(/productivity/i)).toHaveCount(0);
    await expect(panel.getByText(/score/i)).toHaveCount(0);
  });
});

test('v132 delivery is split by kind, not reported as one number', async ({ page }) => {
  await signIn(page, 'izzul@tamco.local');
  // The widest window, so the fixture has something to show.
  await openTeam(page, '&period=this-year');

  const rows = page.getByTestId('my-team-person-row');
  const count = await rows.count();
  for (let index = 0; index < count; index += 1) {
    const row = rows.nth(index);
    await row.locator('strong').first().click();
    const panel = page.getByTestId('my-team-person-panel');
    await expect(panel).toBeVisible();

    // §6 collapses Completed behind its count, so the count is read from the
    // summary and the records are opened only when there is something in them.
    const delivery = panel.locator('.team-person-section[data-section="completed"]');
    /*
     * v324 renders no disclosure where there is nothing to disclose. Nothing
     * completed is a fact this spec cannot test the splitting of, so it says
     * so rather than timing out on a summary that is not there.
     */
    if ((await delivery.count()) === 0) {
      await expect(panel.getByTestId('team-person-tail-empty')).toContainText('nothing completed');
      test.info().annotations.push({
        type: 'note',
        description: 'This person completed nothing in the period, so the split is untestable.',
      });
      return;
    }
    const summary = (await delivery.locator('summary').innerText()).trim();

    if (!/^Completed\s+0\b/.test(summary)) {
      await delivery.locator('summary').click();
      /*
       * The breakdown is the point. Ten routine occurrences are generated by a
       * schedule and closed weekly; one Major Project closes once a quarter; a
       * contribution to somebody else's work never appears in a completion
       * count at all. A bare total ranks the person doing the smallest work
       * highest.
       */
      await expect(delivery.locator('.member-signals-plain')).toBeVisible();
      return;
    }

    // Collapse before moving on: the header is the one control, so clicking it
    // again is how a person closes.
    await row.locator('strong').first().click();
    await expect(page.getByTestId('my-team-person-panel')).toHaveCount(0);
  }
  throw new Error('the seed must carry work completed this year, or this test proves nothing');
});
