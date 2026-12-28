/**
 * backend/jobs/analyticsQueue.js
 *
 * Event queue and retry system for GA4, Meta CAPI and BigQuery.
 *
 * - An event is done on a platform when it succeeded or was intentionally skipped.
 * - Platforms that already succeeded are not re-sent on retry.
 * - BigQuery is best-effort and never blocks completion. The free-tier streaming
 *   restriction is recorded as a skip.
 * - Assumes a single server instance: events left in 'processing' by a previous
 *   process are re-queued on the first sweep.
 */

import AnalyticsEvent from '../models/AnalyticsEvent.js';
import {
  sendGA4Purchase,
  sendGA4Login,
  sendGA4SignUp,
  sendGA4CheckoutStep,
  sendGA4Refund,
  sendGA4AddToWishlist,
} from '../Services/analytics/ga4Service.js';
import {
  sendMetaPurchase,
  sendMetaInitiateCheckout,
  sendMetaCompleteRegistration,
  sendMetaAddPaymentInfo,
} from '../Services/analytics/metaCapiService.js';
import { streamEventToBigQuery }  from '../Services/analytics/bigQueryService.js';
import { sendCronAlert }         from '../utils/cronAlert.js';

// ─── CONFIGURATION ────────────────────────────────────────────────────────────

const MAX_RETRIES  = parseInt(process.env.ANALYTICS_QUEUE_RETRY_MAX)    || 3;
const BASE_BACKOFF = parseInt(process.env.ANALYTICS_QUEUE_BACKOFF_BASE) || 1000;
const CONCURRENCY  = parseInt(process.env.ANALYTICS_QUEUE_CONCURRENCY)  || 5;

// ─── PRIORITY MAP ─────────────────────────────────────────────────────────────

const EVENT_PRIORITY = {
  purchase:         10,
  refund:           9,
  begin_checkout:   8,
  checkout_step:    7,
  checkout_abandon: 6,
  cart_recovery:    6,
  add_to_cart:      5,
  add_to_wishlist:  4,
  login:            3,
  sign_up:          3,
  email_verified:   3,
  view_item:        1,
};

// ─── BACKOFF CALCULATOR ───────────────────────────────────────────────────────

export const getNextRetryDelay = (attempts) =>
  BASE_BACKOFF * Math.pow(2, attempts + 1);

// ─── BIGQUERY SKIP DETECTOR ───────────────────────────────────────────────────

const isBigQueryFreeTierError = (error) => {
  if (!error) return false;
  const msg = typeof error === 'string' ? error : error?.message || '';
  return msg.includes('Streaming insert is not allowed in the free tier') ||
         msg.includes('Access Denied: BigQuery');
};

// ─── PLATFORM DISPATCHER ──────────────────────────────────────────────────────

const sendToGA4 = async (event) => {
  const { eventType, payload } = event;

  const order   = payload?.order   ?? null;
  const product = payload?.product ?? null;
  const context = payload?.context ?? payload ?? {};

  switch (eventType) {
    case 'purchase':
      if (!order) {
        console.warn(`[AnalyticsQueue] Skipping GA4 purchase: no order in payload for eventId: ${event.eventId}`);
        return { success: true, skipped: true, reason: 'no_order_in_payload' };
      }
      return sendGA4Purchase(order, context);

    case 'begin_checkout':
    case 'checkout_step': {
      const resolvedStep = payload.step || context.step || 'shipping_info';
      if (!payload.checkout) {
        return { success: true, skipped: true, reason: 'no_checkout_in_payload' };
      }
      return sendGA4CheckoutStep(resolvedStep, payload.checkout, context);
    }

    case 'login':
      return sendGA4Login(payload.method || 'email', context);

    case 'sign_up':
    case 'email_verified':
      return sendGA4SignUp(payload.method || 'email', context);

    case 'refund':
      if (!order) return { success: true, skipped: true, reason: 'no_order_in_payload' };
      return sendGA4Refund(order, payload.refundAmount, context);

    case 'add_to_wishlist':
      return product
        ? sendGA4AddToWishlist(product, context)
        : { success: true, skipped: true, reason: 'no_product_in_payload' };

    default:
      return { success: true, skipped: true, reason: 'no_ga4_mapping' };
  }
};

const sendToMeta = async (event) => {
  const { eventType, payload } = event;

  const order   = payload?.order ?? null;
  const user    = payload?.user  ?? null;
  const context = payload?.context ?? payload ?? {};

  switch (eventType) {
    case 'purchase':
      if (!order || !user) {
        console.warn(`[AnalyticsQueue] Skipping Meta purchase: missing order or user for eventId: ${event.eventId}`);
        return { success: true, skipped: true, reason: 'no_order_or_user_in_payload' };
      }
      return sendMetaPurchase(order, user, context);

    case 'begin_checkout':
      if (!payload.checkout || !user) {
        return { success: true, skipped: true, reason: 'no_checkout_or_user_in_payload' };
      }
      return sendMetaInitiateCheckout(payload.checkout, user, context);

    case 'checkout_step': {
      const resolvedStep = payload.step || context.step || null;
      if (resolvedStep === 'payment_selection') {
        if (!payload.checkout) {
          return { success: true, skipped: true, reason: 'no_checkout_in_payload' };
        }
        return sendMetaAddPaymentInfo(payload.checkout, user, context);
      }
      return { success: true, skipped: true, reason: 'no_meta_mapping_for_step' };
    }

    case 'sign_up':
    case 'email_verified':
      if (!user) return { success: true, skipped: true, reason: 'no_user_in_payload' };
      return sendMetaCompleteRegistration(user, context);

    // add_to_wishlist: Meta is fast-path only and never queued
    default:
      return { success: true, skipped: true, reason: 'no_meta_mapping' };
  }
};

const normalize = (settled) => {
  if (settled.status === 'fulfilled') {
    const value   = settled.value;
    const success = value?.success !== false;
    return {
      success,
      skipped: value?.skipped === true,
      // Keep the error when a service resolves with success=false
      error:   success ? null : String(value?.error?.message || value?.error || value?.reason || 'unknown error'),
      sentAt:  success ? new Date() : null,
    };
  }
  return {
    success: false,
    skipped: false,
    error:   settled.reason?.message || String(settled.reason),
    sentAt:  null,
  };
};

const dispatchToPlatforms = async (event) => {
  // Reuse an earlier success so retries do not duplicate conversions
  const attempt = async (name, send) => {
    const previous = event.platforms?.[name];
    if (previous?.success) return { success: true, skipped: previous.skipped === true };
    return send();
  };

  const [ga4Result, metaResult, bqResult] = await Promise.allSettled([
    attempt('ga4',      () => sendToGA4(event)),
    attempt('meta',     () => sendToMeta(event)),
    attempt('bigquery', () => streamEventToBigQuery(event.payload)),
  ]);

  const platforms = {
    ga4:      normalize(ga4Result),
    meta:     normalize(metaResult),
    bigquery: normalize(bqResult),
  };

  platforms.allSucceeded =
    (platforms.ga4.success  || platforms.ga4.skipped) &&
    (platforms.meta.success || platforms.meta.skipped);
  platforms.allSkipped = platforms.ga4.skipped && platforms.meta.skipped;

  if (!platforms.bigquery.success && isBigQueryFreeTierError(platforms.bigquery.error)) {
    platforms.bigquery.skipped = true;
    platforms.bigquery.success = true;
    platforms.bigquery.error   = null;
  } else if (!platforms.bigquery.success && !platforms.bigquery.skipped) {
    console.warn('[AnalyticsQueue] BigQuery dispatch failed (non-fatal):', platforms.bigquery.error);
  }

  return platforms;
};

// ─── ENQUEUE ──────────────────────────────────────────────────────────────────

export const enqueueAnalyticsEvent = async (eventType, payload) => {
  const eventId = payload.event_id || payload.eventId;

  if (!eventId) {
    throw new Error('[AnalyticsQueue] eventId is required: payload must include event_id');
  }

  const existing = await AnalyticsEvent.findOne({ eventId });
  if (existing) {
    console.debug(`[AnalyticsQueue] Event already enqueued: ${eventId} (status: ${existing.status})`);
    return existing;
  }

  try {
    return await AnalyticsEvent.create({
      eventId,
      eventType,
      payload,
      status:      'pending',
      attempts:    0,
      maxAttempts: MAX_RETRIES,
      nextRetryAt: new Date(),
      priority:    EVENT_PRIORITY[eventType] ?? 5,
    });
  } catch (err) {
    // Concurrent enqueue of the same eventId (requires a unique index)
    if (err.code === 11000) return AnalyticsEvent.findOne({ eventId });
    throw err;
  }
};

// ─── QUEUE WORKER ─────────────────────────────────────────────────────────────

let isRunning = false;
let recovered = false;

const sweep = async () => {
  const summary = { processed: 0, succeeded: 0, failed: 0, deadLettered: 0, skipped: 0 };

  if (!recovered) {
    await AnalyticsEvent.updateMany(
      { status: 'processing' },
      { $set: { status: 'failed', nextRetryAt: new Date() } }
    );
    recovered = true;
  }

  const events = await AnalyticsEvent.findEligible(CONCURRENCY);
  if (events.length === 0) return summary;

  console.debug(`[AnalyticsQueue] Processing ${events.length} event(s)`);

  const eventIds = events.map(e => e._id);
  await AnalyticsEvent.updateMany(
    { _id: { $in: eventIds } },
    { $set: { status: 'processing' } }
  );

  const tasks = events.map(async (event) => {
    const newAttempts = event.attempts + 1;

    try {
      const platforms = await dispatchToPlatforms(event);

      if (platforms.allSucceeded) {
        await AnalyticsEvent.findByIdAndUpdate(event._id, {
          $set: {
            status:      'completed',
            attempts:    newAttempts,
            platforms,
            completedAt: new Date(),
            lastError:   null,
          },
        });

        return platforms.allSkipped ? 'skipped' : 'succeeded';
      }

      const isDead    = newAttempts >= MAX_RETRIES;
      const lastError = JSON.stringify({
        ga4:      platforms.ga4.error,
        meta:     platforms.meta.error,
        bigquery: platforms.bigquery.error,
      });

      await AnalyticsEvent.findByIdAndUpdate(event._id, {
        $set: {
          status:   isDead ? 'dead_letter' : 'failed',
          attempts: newAttempts,
          platforms,
          lastError,
          ...(!isDead && { nextRetryAt: new Date(Date.now() + getNextRetryDelay(event.attempts)) }),
        },
      });

      if (!isDead) return 'failed';

      await sendDeadLetterAlert(event, platforms).catch(err =>
        console.error('[AnalyticsQueue] Dead-letter Slack alert failed:', err.message)
      );
      return 'deadLettered';

    } catch (unexpectedError) {
      console.error('[AnalyticsQueue] Unexpected error processing event:', {
        eventId:   event.eventId,
        eventType: event.eventType,
        error:     unexpectedError.message,
      });

      const isDead = newAttempts >= MAX_RETRIES;

      await AnalyticsEvent.findByIdAndUpdate(event._id, {
        $set: {
          status:    isDead ? 'dead_letter' : 'failed',
          attempts:  newAttempts,
          lastError: unexpectedError.message,
          ...(!isDead && { nextRetryAt: new Date(Date.now() + getNextRetryDelay(event.attempts)) }),
        },
      });

      return isDead ? 'deadLettered' : 'failed';
    }
  });

  const results = await Promise.allSettled(tasks);

  for (const result of results) {
    summary.processed++;
    if (result.status === 'fulfilled') {
      if (result.value in summary) summary[result.value]++;
    } else {
      summary.failed++;
      console.error('[AnalyticsQueue] Task promise rejected unexpectedly:', result.reason);
    }
  }

  console.debug('[AnalyticsQueue] Sweep complete:', summary);
  return summary;
};

export const processAnalyticsQueue = async () => {
  // Skip if the previous sweep is still running
  if (isRunning) {
    return { processed: 0, succeeded: 0, failed: 0, deadLettered: 0, skipped: 0 };
  }

  isRunning = true;
  try {
    return await sweep();
  } finally {
    isRunning = false;
  }
};

// ─── DEAD-LETTER ALERT ────────────────────────────────────────────────────────

const sendDeadLetterAlert = async (event, platforms) => {
  const failedPlatforms = Object.entries(platforms)
    .filter(([key, val]) => key !== 'allSucceeded' && key !== 'allSkipped' && !val.success && !val.skipped)
    .map(([key, val]) => `${key}: ${val.error}`)
    .join('\n');

  await sendCronAlert({
    jobName: 'AnalyticsQueue',
    status:  'dead_letter',
    message: `Analytics event moved to dead_letter after ${MAX_RETRIES} attempts`,
    details: {
      eventId:   event.eventId,
      eventType: event.eventType,
      attempts:  event.attempts + 1,
      failures:  failedPlatforms,
    },
  });
};

// ─── QUEUE MANAGEMENT UTILITIES ───────────────────────────────────────────────

export const retryDeadLetterEvents = async (eventType = null) => {
  const filter = { status: 'dead_letter' };
  if (eventType) filter.eventType = eventType;

  const result = await AnalyticsEvent.updateMany(filter, {
    $set: { status: 'pending', attempts: 0, nextRetryAt: new Date(), lastError: null },
  });

  console.info(`[AnalyticsQueue] Reset ${result.modifiedCount} dead-letter event(s) to pending`);
  return result.modifiedCount;
};

export const purgeCompletedEvents = async (olderThanDays = 30) => {
  const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000);

  const result = await AnalyticsEvent.deleteMany({
    status:      'completed',
    completedAt: { $lt: cutoff },
  });

  console.info(`[AnalyticsQueue] Purged ${result.deletedCount} completed event(s)`);
  return result.deletedCount;
};