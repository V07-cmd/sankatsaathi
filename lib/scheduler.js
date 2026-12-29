'use strict';

const { loadStore, saveStore, transitionCaseStatus } = require('./db');
const { queueTestEmail } = require('./email');

let sweepInFlight = false;

// Find overdue filed/open cases and escalate each EXACTLY ONCE (commits state BEFORE queuing email).
function runEscalationSweep(nowDate = new Date()) {
  const now = nowDate instanceof Date ? nowDate : new Date(nowDate);
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) throw new Error('Invalid nowDate passed to runEscalationSweep');
  if (sweepInFlight) {
    return { checked: 0, escalated_count: 0, escalated: [], skipped_concurrent: true, swept_at: now.toISOString() };
  }
  sweepInFlight = true;
  try {
    const store = loadStore();
    const pendingEmails = [];
    const escalated = [];

    for (const c of store.cases) {
      if (!c.due_at) continue;
      // Never auto-escalate unsubmitted drafts, verified closures, or already-escalated cases
      if (c.status === 'drafted' || c.status === 'verified_fixed' || c.status === 'escalated') continue;
      if (c.auto_escalated_at) continue;
      const dueMs = new Date(c.due_at).getTime();
      if (!Number.isFinite(dueMs) || dueMs > nowMs) continue;

      try {
        transitionCaseStatus(store, {
          caseRow: c,
          toStatus: 'escalated',
          actor: null,
          eventType: 'auto_escalated',
          bypassRole: true,
          details: {
            reason: 'sla_overdue',
            due_at: c.due_at,
            swept_at: now.toISOString(),
            simulated_target: c.escalation_target || 'Supervising Authority (Simulated)'
          }
        });
        pendingEmails.push({
          caseId: c.id,
          ticket_code: c.ticket_code,
          idempotencyKey: `auto-escalation:${c.id}:${c.due_at}`,
          recipient: process.env.TEST_ESCALATION_EMAIL || 'escalations@example.com',
          subject: `[TEST] Auto-Escalation: ${c.ticket_code} overdue (${c.department})`,
          body: `Case ${c.ticket_code} (${c.category}) missed its deadline (${c.due_at}) and was escalated once automatically.`
        });
        escalated.push({
          case_id: c.id,
          ticket_code: c.ticket_code,
          status: c.status,
          auto_escalated_at: c.auto_escalated_at,
          email_status: 'pending'
        });
      } catch (err) {
        console.warn(`[Escalation Scheduler] Skipping case ${c.id}: ${err.message}`);
      }
    }

    // Persist state BEFORE sending/queuing emails so a crash can't cause infinite duplicate emails
    if (escalated.length > 0) {
      saveStore(store);
      for (let i = 0; i < pendingEmails.length; i += 1) {
        try {
          const emailRecord = queueTestEmail(pendingEmails[i]);
          escalated[i].email_status = emailRecord.status;
        } catch (err) {
          escalated[i].email_status = 'queue_failed';
          console.warn(`[Escalation Scheduler] Email queue error for ${pendingEmails[i].ticket_code}: ${err.message}`);
        }
      }
    }
    return {
      checked: store.cases.length,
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
    runEscalationSweep();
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
