'use client';

import { useEffect } from 'react';

/**
 * v332 — registers `public/sw.js`, which shows an offline page when a phone
 * has no connection. It caches nothing else (see the worker for why).
 *
 * Production only: in development a worker would outlive edits and make the
 * dev server's own error pages harder to see.
 */
export function ServiceWorkerRegistration() {
  useEffect(() => {
    if (process.env.NODE_ENV !== 'production') return;
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
      // Installing still works without it; only the offline page is lost.
    });
  }, []);
  return null;
}
