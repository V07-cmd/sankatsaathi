'use strict';

const { loadStore, saveStore, transitionCaseStatus } = require('./db');
const { queueTestEmail } = require('./email');

// Find overdue open cases and escalate each EXACTLY ONCE (idempotent via auto_escalated_at).
function runEscalationSweep(nowDate = new Date()) {
  const nowMs = nowDate.getTime();
  const store = loadStore();
  const escalated = [];

  for (const c of store.cases) {
    if (!c.due_at) continue;
    if (c.status === 'verified_fixed' || c.status === 'escalated') continue;
    if (c.auto_escalated_at) continue;
    const dueMs = new Date(c.due_at).getTime();
    if (!Number.isFinite(dueMs) || dueMs >= nowMs) continue;

    transitionCaseStatus(store, {
      caseRow: c,
      toStatus: 'escalated',
      actor: null,
      eventType: 'auto_escalated',
      bypassRole: true,
      details: {
        reason: 'sla_overdue',
        due_at: c.due_at,
        swept_at: nowDate.toISOString(),
        simulated_target: c.escalation_target || 'Supervising Authority (Simulated)'
      }
    });

    const emailRecord = queueTestEmail({
      caseId: c.id,
      recipient: process.env.TEST_ESCALATION_EMAIL || 'escalations@example.com',
      subject: `[TEST] Auto-Escalation: ${c.ticket_code} overdue (${c.department})`,
      body: `Case ${c.ticket_code} (${c.category}) missed its deadline (${c.due_at}) and was escalated once automatically.`
    });

    escalated.push({
      case_id: c.id,
      ticket_code: c.ticket_code,
      status: c.status,
      auto_escalated_at: c.auto_escalated_at,
      email_status: emailRecord.status
    });
  }

  if (escalated.length > 0) {
    saveStore(store);
  }
  return {
    checked: store.cases.length,
    escalated_count: escalated.length,
    escalated,
    swept_at: nowDate.toISOString()
  };
}

function startEscalationScheduler(intervalMs = Number(process.env.ESCALATION_JOB_INTERVAL_MS) || 60 * 1000) {
  const safeInterval = Math.max(5000, intervalMs);
  // Run once on startup (catch up overdue cases after restart)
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
