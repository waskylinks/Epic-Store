/**
 * jobs/checkoutRetentionJob.js
 *
 * Three-pass data lifecycle management for the Checkout collection.
 *
 *  Pass 1 - Warm prune: strips large recovery sub-arrays from checkouts older
 *           than warmTierDays and newer than coldTierDays. Scalar fields used by
 *           analytics queries are preserved.
 *  Pass 2 - Cold archive: copies checkouts older than coldTierDays into
 *           checkouts_archive, then deletes only those confirmed present in the
 *           archive, and expires their open RecoveryEmail records.
 *  Pass 3 - Hard delete (production only): removes non-converted archive
 *           documents archived more than hardDeleteYears ago. Converted records
 *           are left for manual review.
 *
 * Required ordering: recoveryEmail.maxAgeDays < warmTierDays < coldTierDays.
 *
 * Returns { pruned, archived, hardDeleted, errors, skipped }.
 */

import cron          from 'node-cron';
import Checkout      from '../models/checkout-model.js';
import CheckoutArchive from '../models/CheckoutArchive.js';
import { deleteCachePattern } from '../utils/redis.js';
import { runCronJob }  from '../utils/runCronJob.js';
import { cronConfig }  from '../config/cronConfig.js';

let cronJob = null;

// ─────────────────────────────────────────────────────────────────────────────
// CONSTANTS
// ─────────────────────────────────────────────────────────────────────────────

// Fields stripped during warm-tier pruning (only needed during the recovery window)
const WARM_PRUNE_UNSET = {
  'abandonment.recoveryInteractions':    '',
  'abandonment.recoveryCartSnapshot':    '',
  'abandonment.lastRecoveryToken':       '',
  'abandonment.lastRecoveryTokenId':     '',
  stepsCompleted:                        '',
};

// Only fields defined in the CheckoutArchive schema
const ARCHIVE_PROJECTION = {
  _id:                              1,
  user:                             1,
  email:                            1,
  status:                           1,
  'pricing.totalPrice':             1,
  'pricing.currency':               1,
  'pricing.discountCode':           1,
  'pricing.discountAmount':         1,
  'conversion.isConverted':         1,
  'conversion.convertedAt':         1,
  'conversion.orderId':             1,
  'conversion.paymentReference':    1,
  'abandonment.isAbandoned':        1,
  'abandonment.recovered':          1,
  'abandonment.reAbandoned':        1,
  'abandonment.organicRecovery':    1,
  'analytics.source':               1,
  createdAt:                        1,
  updatedAt:                        1,
};

// RecoveryEmail outcomes that may move to 'expired' when a checkout is archived
const RECOVERY_RESOLVABLE_OUTCOMES = ['pending', 'sent', 'clicked', 'exhausted'];

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

/** Projects a lean checkout document into the CheckoutArchive shape. */
function mapToArchive(doc, runId) {
  return {
    _id:               doc._id,
    userId:            doc.user,
    email:             (doc.email ?? '').toLowerCase().trim(),
    status:            doc.status,
    totalPrice:        doc.pricing?.totalPrice        ?? 0,
    currency:          doc.pricing?.currency          ?? 'USD',
    discountCode:      doc.pricing?.discountCode      ?? null,
    discountAmount:    doc.pricing?.discountAmount     ?? 0,
    isConverted:       doc.conversion?.isConverted    ?? false,
    convertedAt:       doc.conversion?.convertedAt    ?? null,
    orderId:           doc.conversion?.orderId        ?? null,
    paymentReference:  doc.conversion?.paymentReference ?? null,
    wasAbandoned:      doc.abandonment?.isAbandoned   ?? false,
    wasRecovered:      doc.abandonment?.recovered     ?? false,
    reAbandoned:       doc.abandonment?.reAbandoned   ?? false,
    organicRecovery:   doc.abandonment?.organicRecovery ?? false,
    analyticsSource:   doc.analytics?.source          ?? null,
    checkoutCreatedAt: doc.createdAt,
    checkoutUpdatedAt: doc.updatedAt ?? null,
    archivedAt:        new Date(),
    archiveRunId:      runId,
  };
}

/** Cache invalidation failure must never fail the job. */
async function invalidateCaches() {
  try {
    await Promise.all([
      deleteCachePattern('checkout_abandonment_*'),
      deleteCachePattern('checkout_recovery_*'),
      deleteCachePattern('abandoned_list:*'),
      deleteCachePattern('admin_stats*'),
      deleteCachePattern('analytics_*'),
      deleteCachePattern('cron_banner'),
    ]);
  } catch (err) {
    console.error('[CheckoutRetention] Cache invalidation failed:', err.message);
  }
}

/**
 * Expires open RecoveryEmail records for archived checkouts. Non-fatal: the
 * monthly recoveryEmailRetentionJob catches anything missed. The model is
 * imported dynamically to avoid a circular dependency.
 */
async function resolveLinkedRecoveryEmails(checkoutIds, results) {
  if (!checkoutIds || checkoutIds.length === 0) return;

  try {
    const { default: RecoveryEmail } = await import('../models/recovery-email-model.js');

    const { modifiedCount } = await RecoveryEmail.updateMany(
      {
        checkout: { $in: checkoutIds },
        outcome:  { $in: RECOVERY_RESOLVABLE_OUTCOMES },
      },
      {
        $set: {
          outcome:    'expired',
          resolvedAt: new Date(),
        },
      }
    );

    if (modifiedCount > 0) {
      console.log(
        `[CheckoutRetention] resolveLinkedRecoveryEmails:` +
        ` ${modifiedCount} RecoveryEmail record(s) transitioned to expired` +
        ` for ${checkoutIds.length} archived checkout(s)`
      );
    }
  } catch (err) {
    results.errors++;
    console.error(
      '[CheckoutRetention] resolveLinkedRecoveryEmails failed:',
      err.message
    );
  }
}

/**
 * Deletes from the hot collection only the checkouts confirmed present in the
 * archive. Returns the confirmed IDs.
 */
async function deleteArchived(ids, extraFilter, results) {
  const confirmed = await CheckoutArchive.distinct('_id', { _id: { $in: ids } });

  if (confirmed.length < ids.length) {
    results.errors++;
    console.error(
      `[CheckoutRetention] ${ids.length - confirmed.length} checkout(s) missing from archive; kept`
    );
  }

  const { deletedCount } = await Checkout.deleteMany({
    ...extraFilter,
    _id: { $in: confirmed },
  });
  results.archived += deletedCount;

  return confirmed;
}

// ─────────────────────────────────────────────────────────────────────────────
// PASS 1 - WARM PRUNE
// ─────────────────────────────────────────────────────────────────────────────

async function runWarmPrune(results, { warmTierDays, coldTierDays, batchSize }) {
  const warmCutoff = new Date(Date.now() - warmTierDays * 24 * 60 * 60 * 1000);
  const coldCutoff = new Date(Date.now() - coldTierDays * 24 * 60 * 60 * 1000);

  console.log(
    `[CheckoutRetention] Pass 1 (warm prune): targeting ${warmTierDays}-${coldTierDays} day docs` +
    ` | window: ${coldCutoff.toISOString()} to ${warmCutoff.toISOString()}`
  );

  // Only documents that still have a target field, so re-runs are idempotent
  const filter = {
    createdAt: { $gte: coldCutoff, $lt: warmCutoff },
    $or: [
      { 'abandonment.recoveryInteractions': { $exists: true } },
      { 'abandonment.recoveryCartSnapshot': { $exists: true } },
      { 'abandonment.lastRecoveryToken':    { $exists: true } },
      { stepsCompleted:                     { $exists: true } },
    ],
  };

  let lastId  = null;
  let hasMore = true;
  let batches = 0;

  while (hasMore) {
    batches++;

    const batchFilter = { ...filter };
    if (lastId) batchFilter._id = { $gt: lastId };

    const batch = await Checkout.find(batchFilter, { _id: 1 })
      .sort({ _id: 1 })
      .limit(batchSize)
      .lean();

    if (batch.length === 0) { hasMore = false; break; }

    lastId = batch[batch.length - 1]._id;
    const ids = batch.map((d) => d._id);

    try {
      const { modifiedCount } = await Checkout.updateMany(
        { _id: { $in: ids } },
        { $unset: WARM_PRUNE_UNSET }
      );
      results.pruned += modifiedCount;
    } catch (err) {
      results.errors++;
      console.error(`[CheckoutRetention] Warm prune batch ${batches} error:`, err.message);
    }

    if (batch.length < batchSize) hasMore = false;

    // Yield between batches to avoid starving the event loop
    await new Promise((resolve) => setImmediate(resolve));
  }

  console.log(
    `[CheckoutRetention] Pass 1 complete: pruned=${results.pruned} | batches=${batches} | errors=${results.errors}`
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// PASS 2 - COLD ARCHIVE
// ─────────────────────────────────────────────────────────────────────────────

/** Archives matching checkouts in batches. Returns the number of batches. */
async function archiveMatching(filter, deleteGuard, label, results, { archiveBatchSize, runId }) {
  let lastId  = null;
  let hasMore = true;
  let batches = 0;

  while (hasMore) {
    const batchFilter = { ...filter };
    if (lastId) batchFilter._id = { $gt: lastId };

    const docs = await Checkout.find(batchFilter, ARCHIVE_PROJECTION)
      .sort({ _id: 1 })
      .limit(archiveBatchSize)
      .lean();

    if (docs.length === 0) break;

    batches++;
    lastId  = docs[docs.length - 1]._id;
    hasMore = docs.length === archiveBatchSize;

    try {
      // Insert before delete: the core safety invariant
      const insertResult = await CheckoutArchive.archiveCheckouts(
        docs.map((d) => mapToArchive(d, runId))
      );
      results.skipped += insertResult.duplicates ?? 0;

      const deletedIds = await deleteArchived(docs.map((d) => d._id), deleteGuard, results);
      await resolveLinkedRecoveryEmails(deletedIds, results);
    } catch (err) {
      // Documents stay in the hot collection and are retried next run
      results.errors++;
      console.error(`[CheckoutRetention] ${label} batch ${batches} failed:`, err.message);
    }

    await new Promise((resolve) => setImmediate(resolve));
  }

  return batches;
}

async function runColdArchive(results, options) {
  const coldCutoff = new Date(Date.now() - options.coldTierDays * 24 * 60 * 60 * 1000);

  console.log(
    `[CheckoutRetention] Pass 2 (cold archive): targeting docs older than ${options.coldTierDays} days` +
    ` | cutoff: ${coldCutoff.toISOString()}`
  );

  const unconvertedBatches = await archiveMatching(
    { createdAt: { $lt: coldCutoff }, 'conversion.isConverted': false },
    { 'conversion.isConverted': false },
    'Archive',
    results,
    options
  );

  // Converted checkouts are archived separately and require an order ID
  const convertedBatches = await archiveMatching(
    {
      createdAt:                { $lt: coldCutoff },
      'conversion.isConverted': true,
      'conversion.orderId':     { $exists: true, $ne: null },
    },
    { 'conversion.isConverted': true },
    'Converted archive',
    results,
    options
  );

  console.log(
    `[CheckoutRetention] Pass 2 complete:` +
    ` archived=${results.archived}` +
    ` | skipped(dups)=${results.skipped}` +
    ` | batches=${unconvertedBatches + convertedBatches}` +
    ` | errors=${results.errors}`
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// PASS 3 - HARD DELETE (archive collection)
// ─────────────────────────────────────────────────────────────────────────────

async function runHardDelete(results, { hardDeleteYears, archiveBatchSize }) {
  if (process.env.NODE_ENV !== 'production') {
    console.log('[CheckoutRetention] Pass 3 skipped: hard delete only runs in production');
    return;
  }

  const cutoff = new Date();
  cutoff.setFullYear(cutoff.getFullYear() - hardDeleteYears);

  const eligible = await CheckoutArchive.countEligibleForHardDelete(cutoff);

  if (eligible === 0) {
    console.log(`[CheckoutRetention] Pass 3: no archive docs older than ${hardDeleteYears} years`);
    return;
  }

  console.log(
    `[CheckoutRetention] Pass 3 (hard delete): ${eligible} archive docs older than` +
    ` ${hardDeleteYears} years | cutoff: ${cutoff.toISOString()}`
  );

  const convertedCount = await CheckoutArchive.countDocuments({
    archivedAt:  { $lt: cutoff },
    isConverted: true,
  });

  if (convertedCount > 0) {
    console.warn(
      `[CheckoutRetention] Pass 3: ${convertedCount} CONVERTED archive doc(s) exceed` +
      ` ${hardDeleteYears} years. These require manual review and are NOT auto-deleted.`
    );
    results.skipped += convertedCount;
  }

  let lastId  = null;
  let hasMore = true;
  let batches = 0;

  while (hasMore) {
    batches++;

    const filter = {
      archivedAt:  { $lt: cutoff },
      isConverted: false,
      ...(lastId && { _id: { $gt: lastId } }),
    };

    const batch = await CheckoutArchive.find(filter, { _id: 1 })
      .sort({ _id: 1 })
      .limit(archiveBatchSize)
      .lean();

    if (batch.length === 0) { hasMore = false; break; }

    lastId = batch[batch.length - 1]._id;
    const ids = batch.map((d) => d._id);

    try {
      const { deletedCount } = await CheckoutArchive.deleteMany({
        _id:         { $in: ids },
        isConverted: false, // re-assert guard at delete time
      });
      results.hardDeleted += deletedCount;
    } catch (err) {
      results.errors++;
      console.error(`[CheckoutRetention] Hard delete batch ${batches} error:`, err.message);
    }

    if (batch.length < archiveBatchSize) hasMore = false;
    await new Promise((resolve) => setImmediate(resolve));
  }

  console.log(
    `[CheckoutRetention] Pass 3 complete:` +
    ` hardDeleted=${results.hardDeleted}` +
    ` | batches=${batches}` +
    ` | errors=${results.errors}`
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// CORE JOB FUNCTION
// ─────────────────────────────────────────────────────────────────────────────

export async function runCheckoutRetention() {
  const {
    warmTierDays,
    coldTierDays,
    hardDeleteYears,
    batchSize,
    archiveBatchSize,
  } = cronConfig.checkoutRetention;
  const { maxAgeDays } = cronConfig.recoveryEmail;

  // Refuse to run with tiers that would archive carts still being recovered
  if (!(warmTierDays > maxAgeDays && coldTierDays > warmTierDays)) {
    throw new Error(
      `[CheckoutRetention] Unsafe config: need recovery maxAge (${maxAgeDays})` +
      ` < warm (${warmTierDays}) < cold (${coldTierDays})`
    );
  }

  const start = Date.now();
  console.log(`[CheckoutRetention] Starting: ${new Date().toISOString()}`);

  const results = {
    pruned:      0,
    archived:    0,
    hardDeleted: 0,
    errors:      0,
    skipped:     0,
  };

  // Stamped onto archive documents for traceability
  const runId = `checkout_retention_${Date.now()}`;

  try {
    await runWarmPrune(results, { warmTierDays, coldTierDays, batchSize });
  } catch (err) {
    results.errors++;
    console.error('[CheckoutRetention] Pass 1 threw unexpectedly:', err.message);
  }

  try {
    await runColdArchive(results, { coldTierDays, archiveBatchSize, runId });
  } catch (err) {
    results.errors++;
    console.error('[CheckoutRetention] Pass 2 threw unexpectedly:', err.message);
  }

  try {
    await runHardDelete(results, { hardDeleteYears, archiveBatchSize });
  } catch (err) {
    results.errors++;
    console.error('[CheckoutRetention] Pass 3 threw unexpectedly:', err.message);
  }

  const anyDataChanged = results.pruned > 0 || results.archived > 0 || results.hardDeleted > 0;
  if (anyDataChanged) {
    await invalidateCaches();
  }

  const elapsedMs = Date.now() - start;
  console.log(
    `[CheckoutRetention] Done in ${elapsedMs}ms:` +
    ` pruned=${results.pruned}` +
    ` | archived=${results.archived}` +
    ` | hardDeleted=${results.hardDeleted}` +
    ` | skipped=${results.skipped}` +
    ` | errors=${results.errors}`
  );

  return results;
}

// ─────────────────────────────────────────────────────────────────────────────
// START / STOP
// ─────────────────────────────────────────────────────────────────────────────

export function startCheckoutRetentionJob() {
  const { cronExpression } = cronConfig.checkoutRetention;

  if (!cron.validate(cronExpression)) {
    console.error(
      `[CheckoutRetention] Invalid cron expression: "${cronExpression}". Job not started`
    );
    return;
  }

  const wrappedFn = runCronJob({
    jobName:     'CheckoutRetention',
    jobFn:       runCheckoutRetention,
    alertOnFail: true,
  });

  cronJob = cron.schedule(cronExpression, wrappedFn, {
    scheduled: true,
    timezone:  cronConfig.global.timezone,
  });

  console.log(
    `[CheckoutRetention] Started | schedule="${cronExpression}"` +
    ` | warmTierDays=${cronConfig.checkoutRetention.warmTierDays}` +
    ` | coldTierDays=${cronConfig.checkoutRetention.coldTierDays}` +
    ` | hardDeleteYears=${cronConfig.checkoutRetention.hardDeleteYears}`
  );
}

export function stopCheckoutRetentionJob() {
  if (cronJob) {
    cronJob.stop();
    cronJob = null;
    console.log('[CheckoutRetention] Stopped');
  }
}

export default startCheckoutRetentionJob;