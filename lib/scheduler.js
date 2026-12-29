'use strict';

const crypto = require('crypto');
const clock = require('./clock');
const { loadStore, saveStore, transitionCaseStatus, publishDailyFingerprint } = require('./db');
const { queueTestEmail } = require('./email');

const JOB_LEASE_MS = 30 * 1000;
let sweepInFlight = false;

// Crash-safe durable escalation runner (mirrors pg-boss semantics in store.escalation_jobs + idempotency_key).
function runEscalationSweep(nowDate = clock.nowDate(), options = {}) {
  const now = nowDate instanceof Date ? nowDate : new Date(nowDate);
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) throw new Error('Invalid nowDate passed to runEscalationSweep');
  if (sweepInFlight) {
    return { checked: 0, recovered_jobs: 0, escalated_count: 0, escalated: [], skipped_concurrent: true, swept_at: now.toISOString() };
  }
  sweepInFlight = true;
  try {
    const store = loadStore();
    if (!Array.isArray(store.escalation_jobs)) store.escalation_jobs = [];
    const escalated = [];
    const recovered = [];
    let dirty = false;

    // Phase 1: Recover any stuck 'in_flight' jobs whose lease expired (or forceRecover=true after restart)
    for (const job of store.escalation_jobs) {
      if (job.status === 'in_flight') {
        const leaseExpired = !job.lease_until || new Date(job.lease_until).getTime() <= nowMs;
        if (leaseExpired || options.forceRecover) {
          job.status = 'queued';
          job.lease_until = null;
          job.updated_at = now.toISOString();
          recovered.push(job.id);
          dirty = true;
        }
      }
    }

    // Phase 2: Enqueue durable jobs for overdue filed/open cases (NEVER unsubmitted drafts!)
    for (const c of store.cases) {
      if (!c.due_at) continue;
      if (c.status === 'drafted' || c.status === 'verified_fixed' || c.status === 'escalated') continue;
      if (c.auto_escalated_at) continue;
      const dueMs = new Date(c.due_at).getTime();
      if (!Number.isFinite(dueMs) || dueMs > nowMs) continue;

      const idempotencyKey = `escalate:${c.id}:${c.due_at}`;
      if (!store.escalation_jobs.some((j) => j.idempotency_key === idempotencyKey)) {
        store.escalation_jobs.push({
          id: crypto.randomUUID(),
          case_id: c.id,
          idempotency_key: idempotencyKey,
          status: 'queued',
          attempts: 0,
          lease_until: null,
          last_error: null,
          created_at: now.toISOString(),
          updated_at: now.toISOString()
        });
        dirty = true;
      }
    }

    if (dirty) saveStore(store);

    // Phase 3: Claim & process queued jobs one by one (per-case error isolation)
    for (const job of store.escalation_jobs) {
      if (job.status !== 'queued') continue;
      const c = store.cases.find((x) => x.id === job.case_id);
      if (!c || c.status === 'drafted' || c.status === 'verified_fixed' || c.status === 'escalated' || c.auto_escalated_at) {
        job.status = 'completed';
        job.updated_at = now.toISOString();
        dirty = true;
        continue;
      }

      job.status = 'in_flight';
      job.attempts += 1;
      job.lease_until = new Date(nowMs + JOB_LEASE_MS).toISOString();
      job.updated_at = now.toISOString();
      saveStore(store);

      if (options.simulateCrashAfterClaim) {
        const err = new Error('Simulated crash after claiming escalation job.');
        err.simulatedCrash = true;
        throw err;
      }

      try {
        // Persist transition BEFORE dispatching email (idempotency_key protects crash retries either way)
        transitionCaseStatus(store, {
          caseRow: c,
          toStatus: 'escalated',
          actor: null,
          eventType: 'auto_escalated',
          bypassRole: true,
          details: {
            reason: 'sla_overdue',
            job_id: job.id,
            idempotency_key: job.idempotency_key,
            due_at: c.due_at,
            swept_at: now.toISOString(),
            simulated_target: c.escalation_target || 'Supervising Authority (Simulated)'
          }
        });

        job.status = 'completed';
        job.lease_until = null;
        job.updated_at = now.toISOString();
        saveStore(store);

        const emailRecord = queueTestEmail({
          caseId: c.id,
          idempotencyKey: job.idempotency_key,
          recipient: process.env.TEST_ESCALATION_EMAIL || 'escalations@example.com',
          subject: `[TEST] Auto-Escalation: ${c.ticket_code} overdue (${c.department})`,
          body: `Case ${c.ticket_code} (${c.category}) missed its deadline (${c.due_at}) and was escalated once automatically.`
        });

        escalated.push({
          case_id: c.id,
          ticket_code: c.ticket_code,
          job_id: job.id,
          idempotency_key: job.idempotency_key,
          status: c.status,
          auto_escalated_at: c.auto_escalated_at,
          email_status: emailRecord.status,
          email_duplicate_prevented: Boolean(emailRecord.duplicate_prevented)
        });
      } catch (err) {
        job.status = 'failed';
        job.last_error = String(err.message || err).slice(0, 300);
        job.lease_until = null;
        job.updated_at = now.toISOString();
        saveStore(store);
        console.warn(`[Escalation Scheduler] Failed job ${job.id}: ${err.message}`);
      }
    }

    if (dirty && escalated.length === 0) saveStore(store);
    if (escalated.length > 0) publishDailyFingerprint(store);

    return {
      checked: store.cases.length,
      recovered_jobs: recovered.length,
      escalated_count: escalated.length,
      escalated,
      swept_at: now.toISOString()
    };
  } finally {
    sweepInFlight = false;
  }
}

function startEscalationScheduler(intervalMs = Number(process.env.ESCALATION_JOB_INTERVAL_MS) || 60 * 1000) {
  const raw = Number.isFinite(intervalMs) ? intervalMs : 60 * 1000;
  const safeInterval = Math.min(2147483647, Math.max(5000, raw));
  try {
    runEscalationSweep(clock.nowDate(), { forceRecover: true });
  } catch (err) {
    console.warn(`[Escalation Scheduler] Initial sweep error: ${err.message}`);
  }
  const timer = setInterval(() => {
    try {
      const res = runEscalationSweep();
      if (res.escalated_count > 0) {
        console.log(`[Escalation Scheduler] Escalated ${res.escalated_count} overdue case(s).`);
      }
    } catch (err) {
      console.warn(`[Escalation Scheduler] Sweep error: ${err.message}`);
    }
  }, safeInterval);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

module.exports = { runEscalationSweep, startEscalationScheduler };
