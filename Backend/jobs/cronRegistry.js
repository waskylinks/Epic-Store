/**
 * jobs/cronRegistry.js
 *
 * Single registration point for all cron jobs.
 *
 * Responsibilities:
 *   - Enforces startup ordering (AbandonmentSweep before RecoveryEmailCron)
 *   - Registers each job's schedule metadata in CronJobStatus at boot
 *   - Emits a consolidated registration log on startup
 *   - Exports startAllCronJobs() and stopAllCronJobs() for server.js
 *
 * Schedule labels are built from cronConfig so they always match what runs.
 * CheckoutRetention is expected to run before RecoveryEmailRetention, so that
 * linked recovery records are resolved before the orphan pass.
 */

import { startAbandonmentSweep, stopAbandonmentSweep }       from './abandonmentSweep.js';
import { startDiscountCleanupJob }                            from './discount-cleanup.js';
import { startAuditCleanupJob }                               from './audit-log-cleanup.js';
import { startRecoveryEmailCron, stopRecoveryEmailCron }      from './recoveryEmailCron.js';
import {
  startCheckoutRetentionJob,
  stopCheckoutRetentionJob,
}                                                             from './checkoutRetentionJob.js';
import {
  startRecoveryEmailRetentionJob,
  stopRecoveryEmailRetentionJob,
}                                                             from './recoveryEmailRetentionJob.js';
import { processAnalyticsQueue }                              from './analyticsQueue.js';
import { cronConfig }    from '../config/cronConfig.js';
import CronJobStatus     from '../models/CronJobStatus.js';
import cron              from 'node-cron';

// ─────────────────────────────────────────────────────────────────────────────
// ANALYTICS QUEUE: start/stop wrappers
// analyticsQueue.js exports only the worker function, so wrap it to match the
// startFn/stopFn pattern used by the other jobs.
// ─────────────────────────────────────────────────────────────────────────────

let _analyticsQueueTask = null;

const startAnalyticsQueue = () => {
  _analyticsQueueTask = cron.schedule(
    cronConfig.analyticsQueue.cronExpression,
    () => {
      processAnalyticsQueue().catch(err =>
        console.error('[AnalyticsQueue] Cron error:', err.message)
      );
    }
  );
};

const stopAnalyticsQueue = () => {
  if (_analyticsQueueTask) {
    _analyticsQueueTask.stop();
    _analyticsQueueTask = null;
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// JOB REGISTRY
// The actual cron scheduling lives inside each job's start function.
// ─────────────────────────────────────────────────────────────────────────────

const abandonmentSchedule = process.env.NODE_ENV === 'production'
  ? cronConfig.abandonmentSweep.scheduleProduction
  : cronConfig.abandonmentSweep.scheduleDevelopment;

const { warmTierDays, coldTierDays, hardDeleteYears } = cronConfig.checkoutRetention;

const defineJob = (jobName, schedule, startFn, stopFn = null, note) => ({
  jobName,
  schedule,
  scheduleLabel: `cron: ${schedule}`,
  startFn,
  stopFn,
  note,
});

const JOB_REGISTRY = [
  defineJob(
    'AbandonmentSweep',
    abandonmentSchedule,
    startAbandonmentSweep,
    stopAbandonmentSweep,
    'Must start before RecoveryEmailCron to clear stale pendingAck records'
  ),
  defineJob('DiscountCleanup', cronConfig.discountCleanup.cronExpression, startDiscountCleanupJob),
  defineJob('AuditCleanup', cronConfig.auditCleanup.cronExpression, startAuditCleanupJob),
  defineJob(
    'CheckoutRetention',
    cronConfig.checkoutRetention.cronExpression,
    startCheckoutRetentionJob,
    stopCheckoutRetentionJob,
    `Warm prune (${warmTierDays}d), cold archive (${coldTierDays}d), ` +
    `hard delete (${hardDeleteYears}yr, production only)`
  ),
  defineJob(
    'RecoveryEmailRetention',
    cronConfig.recoveryEmailRetention.cronExpression,
    startRecoveryEmailRetentionJob,
    stopRecoveryEmailRetentionJob,
    'Orphan resolution and snapshot prune, then hard delete (production only)'
  ),
  defineJob(
    'AnalyticsQueue',
    cronConfig.analyticsQueue.cronExpression,
    startAnalyticsQueue,
    stopAnalyticsQueue,
    'Dispatches analytics events to GA4, Meta CAPI, and BigQuery with retry'
  ),
  defineJob(
    'RecoveryEmailCron',
    cronConfig.recoveryEmail.schedule,
    startRecoveryEmailCron,
    stopRecoveryEmailCron
  ),
];

// ─────────────────────────────────────────────────────────────────────────────
// START ALL
// ─────────────────────────────────────────────────────────────────────────────

export async function startAllCronJobs() {
  console.log('\nRegistering scheduled jobs...');

  for (const job of JOB_REGISTRY) {
    try {
      // Seed CronJobStatus document before the job's first run
      await CronJobStatus.registerJob(job.jobName, job.schedule, job.scheduleLabel);

      job.startFn();

      console.log(
        `   ${job.jobName.padEnd(26)} ${job.scheduleLabel}` +
        (job.note ? `\n     ${job.note}` : '')
      );
    } catch (err) {
      console.error(`   ${job.jobName} failed to start: ${err.message}`);
    }
  }

  console.log('');
}

// ─────────────────────────────────────────────────────────────────────────────
// STOP ALL
// ─────────────────────────────────────────────────────────────────────────────

export function stopAllCronJobs() {
  console.log('Stopping scheduled jobs...');

  for (const job of JOB_REGISTRY) {
    if (typeof job.stopFn === 'function') {
      try {
        job.stopFn();
        console.log(`   ${job.jobName} stopped`);
      } catch (err) {
        console.error(`   ${job.jobName} error during stop: ${err.message}`);
      }
    }
  }
}