import { config } from 'dotenv';
import { expect, test, type Page } from '@playwright/test';

config({ path: '.env.local', quiet: true });

/**
 * v332 — install to the home screen, and fields a phone does not zoom into.
 *
 * A phone fetches the manifest, icons, service worker and offline page
 * before anybody signs in, so each must be served to a request with no
 * session rather than sent to /sign-in. And an iPhone zooms the page in when
 * a field under 16px is tapped, so on a touch screen none may be.
 */

const PASSWORD = process.env.SEED_USER_PASSWORD ?? 'LocalFocus123!';

async function signIn(page: Page, email: string) {
  await page.context().clearCookies();
  await page.goto('/sign-in');
  await page.getByLabel('Email address').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/(today|work|goals)/, { timeout: 30_000 });
  await expect(page.locator('html')).toHaveAttribute('data-app-hydrated', 'true');
}

test.describe('install to the home screen', () => {
  test('the install files are served without signing in', async ({ request }) => {
    const manifest = await request.get('/manifest.webmanifest', { maxRedirects: 0 });
    expect(manifest.status()).toBe(200);
    const body = await manifest.json();
    expect(body).toMatchObject({
      name: 'TAMCO Focus',
      start_url: '/today',
      display: 'standalone',
    });
    expect(body.icons.map((icon: { purpose: string }) => icon.purpose)).toContain('maskable');

    for (const icon of body.icons as Array<{ src: string }>) {
      const response = await request.get(icon.src, { maxRedirects: 0 });
      expect(response.status(), icon.src).toBe(200);
      expect(response.headers()['content-type']).toContain('image/png');
    }

    const worker = await request.get('/sw.js', { maxRedirects: 0 });
    expect(worker.status()).toBe(200);
    expect(worker.headers()['cache-control']).toContain('no-store');

    const offline = await request.get('/offline.html', { maxRedirects: 0 });
    expect(offline.status()).toBe(200);
    expect(await offline.text()).toContain('No connection');
  });

  test('every page links the manifest and the home-screen icon', async ({ page }) => {
    await page.goto('/sign-in');
    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute(
      'href',
      '/manifest.webmanifest',
    );
    await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveCount(1);
    await expect(page.locator('meta[name="apple-mobile-web-app-title"]')).toHaveAttribute(
      'content',
      'TAMCO Focus',
    );
  });
});

test.describe('fields on a phone', () => {
  test('no field is small enough to make a phone zoom in', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'mobile', 'Touch screens only.');
    await signIn(page, 'izzul@tamco.local');

    const tooSmall: string[] = [];
    for (const path of ['/today?capture=1', '/log', '/more/settings', '/more/records']) {
      await page.goto(path);
      await expect(page.locator('html')).toHaveAttribute('data-app-hydrated', 'true');
      await expect(page.locator('.loading-skeleton')).toHaveCount(0, { timeout: 30_000 });
      const found = await page.evaluate(() =>
        [
          ...document.querySelectorAll<HTMLElement>(
            'input:not([type=checkbox]):not([type=radio]):not([type=hidden]):not([type=file]), select, textarea',
          ),
        ]
          .filter((field) => field.offsetParent !== null)
          .map((field) => ({
            name: field.getAttribute('name') ?? field.id,
            size: Number.parseFloat(getComputedStyle(field).fontSize),
          }))
          .filter((field) => field.size < 16),
      );
      for (const field of found) tooSmall.push(`${path} · ${field.name} at ${field.size}px`);
    }
    expect(tooSmall, 'fields under 16px on a phone').toEqual([]);
  });
});
