import type { SupabaseClient } from '@supabase/supabase-js';

import type { Database } from '@/lib/database.types';
import { notificationHref } from '@/domain/notification-link';
import { renderEmailDocument } from '@/server/email/layout';
import { notificationContent } from '@/server/email/notification-content';
import { PermanentDeliveryError } from '@/server/workers/smtp-transport';

type Client = SupabaseClient<Database, 'public'>;
type NotificationRow = Database['public']['Tables']['notifications']['Row'];
type DeliveryRow = Database['public']['Tables']['notification_email_deliveries']['Row'];

export interface NotificationEmailWorkerOptions {
  now?: Date;
  limit?: number;
  deliveryIds?: string[];
  appBaseUrl?: string;
  transport?: 'log' | 'inbucket' | 'smtp';
  send?: (delivery: { to: string; subject: string; html: string; text: string }) => Promise<void>;
}

export interface NotificationEmailWorkerResult {
  considered: number;
  sent: number;
  skipped: number;
  failed: number;
  /** Permanently rejected. Counted apart from `failed`, which will retry. */
  undeliverable: number;
}

interface RenderNotificationEmailInput {
  notification: Pick<
    NotificationRow,
    | 'title'
    | 'body'
    | 'kind'
    | 'requires_action'
    | 'task_id'
    | 'goal_id'
    | 'entity_type'
    | 'entity_id'
  >;
  recipientName: string;
  appBaseUrl: string;
}

/** User-entered task and checklist text crosses an HTML boundary in email. */
export const escapeNotificationHtml = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

function firstName(value: string) {
  return value.trim().split(/\s+/)[0] || value;
}

function safeSubject(value: string) {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

export const notificationPath = notificationHref;

function safeAppLink(base: string, path: string) {
  try {
    const baseUrl = new URL(base);
    if (!['http:', 'https:'].includes(baseUrl.protocol)) return '#';
    const target = new URL(path, baseUrl);
    if (target.origin !== baseUrl.origin) return '#';
    return target.toString();
  } catch {
    return '#';
  }
}

/** The titles of a barrier notice that asks its recipient to act (focus.notify_barrier_action_required). */
const BARRIER_ASKS = new Set([
  'Decision needed',
  'Approval required',
  'Escalation requested',
  'Support requested',
  'Response requested',
]);

function actionLabel(notification: RenderNotificationEmailInput['notification']) {
  switch (notification.entity_type) {
    case 'checklist_item':
      return 'Open contribution';
    case 'task_step':
      return 'Open step';
    case 'barrier':
      // v193 - only the person asked to act responds. The owner told a barrier
      // was raised or resolved, and the raiser told of a reply, open it.
      return notification.requires_action && BARRIER_ASKS.has(notification.title)
        ? 'Respond to request'
        : 'Open request';
    case 'released_task':
      return 'Open My Work';
    case 'released_contribution':
      return 'Open Shared';
    case 'goal':
      return 'Open Goal';
    case 'work_proposal':
      return 'Review proposal';
    case 'task_update_request':
    case 'step_update_request':
      return 'Add your update';
    case 'task_update':
      return 'Read the update';
    case 'task':
      return 'Open task';
    default:
      return notification.task_id
        ? 'Open task'
        : notification.goal_id
          ? 'Open Goal'
          : 'Open My Day';
  }
}

export function renderNotificationEmail(input: RenderNotificationEmailInput) {
  const title = safeSubject(input.notification.title) || 'New notification';
  const subject = `TAMCO Focus — ${title}`;
  const href = safeAppLink(input.appBaseUrl, notificationHref(input.notification));
  const buttonLabel = actionLabel(input.notification);
  const content = notificationContent({
    kind: input.notification.kind,
    title,
    body: input.notification.body,
    entity_type: input.notification.entity_type,
  });

  // v334 - laid out from the notice's parts, not printed as one sentence.
  const { html, text } = renderEmailDocument({
    product: 'TAMCO Focus',
    subject,
    preheader: content.intro ?? input.notification.body.trim(),
    label: input.notification.requires_action ? { text: 'Action needed', tone: 'soon' } : undefined,
    greeting: firstName(input.recipientName),
    title: content.heading,
    intro: content.intro,
    blocks: content.blocks,
    actions: [{ label: buttonLabel, href }],
    footer: [
      'You received this because of your work in TAMCO Focus. The same notice is in the bell in the app.',
      'Opening this email does not complete anything.',
    ],
  });

  return { subject, html, text, href };
}

/**
 * Records a failed attempt, and whether it is worth another one.
 *
 * `failed` schedules a retry; `undeliverable` is terminal, because neither
 * claim function will pick that status up again. The distinction comes from
 * the transport, which is the only layer that can tell "the relay was busy"
 * from "this address cannot receive mail" — a reserved name, or a 5xx from
 * the server on this recipient. Retrying the latter nine more times only
 * delays somebody noticing the address is wrong.
 */
async function markFailed(
  client: Client,
  deliveryId: string,
  attemptCount: number,
  problem: unknown,
  now: Date,
): Promise<'failed' | 'undeliverable'> {
  const message =
    problem instanceof Error ? problem.message.slice(0, 1000) : 'Unknown delivery error';
  const permanent = problem instanceof PermanentDeliveryError;
  const retryMinutes = Math.min(24 * 60, 2 ** Math.min(attemptCount, 10));
  const failure = await client
    .from('notification_email_deliveries')
    .update({
      status: permanent ? 'undeliverable' : 'failed',
      last_error: message,
      next_retry_at: permanent
        ? null
        : new Date(now.getTime() + retryMinutes * 60_000).toISOString(),
      processing_started_at: null,
    })
    .eq('id', deliveryId)
    .eq('status', 'processing');
  if (failure.error) {
    console.error(`[notification-email] could not persist failure: ${failure.error.message}`);
  }
  return permanent ? 'undeliverable' : 'failed';
}

async function deliverOne(
  client: Client,
  deliveryId: string,
  options: Required<Pick<NotificationEmailWorkerOptions, 'appBaseUrl'>> &
    Pick<NotificationEmailWorkerOptions, 'send'> & { now: Date },
) {
  const { data: claimData, error: claimError } = await client.rpc(
    'claim_notification_email_delivery',
    { p_delivery_id: deliveryId },
  );
  const claim = claimData as { ok?: boolean; delivery?: DeliveryRow } | null;
  if (claimError || !claim?.ok || !claim.delivery) return 'skipped' as const;

  const delivery = claim.delivery;
  try {
    const [
      { data: notification, error: notificationError },
      { data: profile, error: profileError },
    ] = await Promise.all([
      client
        .from('notifications')
        .select(
          'id,title,body,kind,requires_action,task_id,goal_id,entity_type,entity_id,recipient_id',
        )
        .eq('id', delivery.notification_id)
        .single(),
      client
        .from('user_profiles')
        .select('id,full_name,status')
        .eq('id', delivery.recipient_id)
        .single(),
    ]);
    if (notificationError) throw notificationError;
    if (profileError) throw profileError;
    if (profile.status !== 'active') throw new Error('Recipient account is not active.');

    const rendered = renderNotificationEmail({
      notification: notification as NotificationRow,
      recipientName: profile.full_name,
      appBaseUrl: options.appBaseUrl,
    });
    const prepared = await client
      .from('notification_email_deliveries')
      .update({
        subject: rendered.subject,
        body_html: rendered.html,
        body_text: rendered.text,
      })
      .eq('id', deliveryId)
      .eq('status', 'processing');
    if (prepared.error) throw prepared.error;

    if (options.send) {
      await options.send({
        to: delivery.recipient_email,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
      });
    }

    const sent = await client
      .from('notification_email_deliveries')
      .update({
        status: 'sent',
        sent_at: options.now.toISOString(),
        processing_started_at: null,
      })
      .eq('id', deliveryId)
      .eq('status', 'processing');
    if (sent.error) throw sent.error;
    return 'sent' as const;
  } catch (problem) {
    return await markFailed(client, deliveryId, delivery.attempt_count, problem, options.now);
  }
}

export async function runNotificationEmailWorker(
  client: Client,
  options: NotificationEmailWorkerOptions = {},
): Promise<NotificationEmailWorkerResult> {
  /*
   * A sending transport with nothing to send through is a programming error,
   * and a silent one: the send below is skipped when `send` is absent, and the
   * row is marked `sent` immediately afterwards regardless. Every notification
   * would be recorded as delivered and thrown away, and `sent` is terminal, so
   * nothing would ever retry it.
   *
   * That is not hypothetical. The weekly summary worker shipped with exactly
   * this shape and ran that way in Production for weeks (v115); only the log
   * transport, which legitimately has no sender, may take the quiet path.
   */
  if ((options.transport === 'smtp' || options.transport === 'inbucket') && !options.send) {
    throw new Error(
      `The ${options.transport} transport was named but no send function was supplied. ` +
        'Every notification would be recorded as sent and discarded.',
    );
  }

  const now = options.now ?? new Date();
  const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
  const result: NotificationEmailWorkerResult = {
    considered: 0,
    sent: 0,
    skipped: 0,
    failed: 0,
    undeliverable: 0,
  };

  const staleBefore = new Date(now.getTime() - 15 * 60_000).toISOString();
  const eligibleLimit = Math.min(500, limit);
  let candidates: Array<{ id: string; queued_at: string }>;
  if (options.deliveryIds?.length) {
    const deliveryIds = [...new Set(options.deliveryIds)].slice(0, eligibleLimit);
    const targeted = await client
      .from('notification_email_deliveries')
      .select('id,queued_at')
      .in('id', deliveryIds);
    if (targeted.error) throw targeted.error;
    candidates = targeted.data ?? [];
  } else {
    const [queued, retryable, abandoned] = await Promise.all([
      client
        .from('notification_email_deliveries')
        .select('id,queued_at')
        .eq('status', 'queued')
        .order('queued_at', { ascending: true })
        .limit(eligibleLimit),
      client
        .from('notification_email_deliveries')
        .select('id,queued_at')
        .eq('status', 'failed')
        .or(`next_retry_at.is.null,next_retry_at.lte.${now.toISOString()}`)
        .order('queued_at', { ascending: true })
        .limit(eligibleLimit),
      client
        .from('notification_email_deliveries')
        .select('id,queued_at')
        .eq('status', 'processing')
        .lt('processing_started_at', staleBefore)
        .order('queued_at', { ascending: true })
        .limit(eligibleLimit),
    ]);
    const queryError = queued.error ?? retryable.error ?? abandoned.error;
    if (queryError) throw queryError;
    candidates = [...(queued.data ?? []), ...(retryable.data ?? []), ...(abandoned.data ?? [])]
      .sort((left, right) => left.queued_at.localeCompare(right.queued_at))
      .slice(0, limit);
  }

  result.considered = candidates.length;
  for (const candidate of candidates) {
    const outcome = await deliverOne(client, candidate.id, {
      now,
      appBaseUrl: options.appBaseUrl ?? 'http://localhost:3000',
      send: options.send,
    });
    result[outcome] += 1;
  }
  return result;
}
