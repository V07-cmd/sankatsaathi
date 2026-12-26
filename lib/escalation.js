'use strict';

const STAGE_META = {
  1: {
    stage: 1,
    name: 'Polite Civic',
    tone: 'polite, factual, cooperative',
    recipient_type: 'primary_officer',
    action_label: 'Standard SLA Notice'
  },
  2: {
    stage: 2,
    name: 'Data-Backed Firm',
    tone: 'firm, evidence-backed, cites traffic count and asset repair history',
    recipient_type: 'primary_officer',
    action_label: 'Data-Backed Follow-up Notice'
  },
  3: {
    stage: 3,
    name: 'Accountability / Pressure',
    tone: 'assertive, cites public safety liability, repeat failures, and inspection accountability',
    recipient_type: 'supervising_officer',
    action_label: 'Supervising Authority Escalation Notice'
  },
  4: {
    stage: 4,
    name: 'Nuclear / RTI + Public Alert',
    tone: 'legal, formal RTI Act 2005 filing requesting contractor/maintenance payment records + public/media alert draft',
    recipient_type: 'supervising_officer',
    action_label: 'RTI Application & Public Alert Draft'
  }
};

function getStageMeta(stage) {
  const num = Math.min(4, Math.max(1, Number(stage) || 1));
  return STAGE_META[num];
}

/**
 * Deterministic 4-stage "Human Sharpness" (Ungli Tedhi) escalation selector.
 */
function selectEscalationStage({
  trafficCount = 1,
  repeatFailureCount = 0,
  priorityLevel = 'LOW',
  emergencyOverride = false,
  currentStage = 0,
  requestedStage = null,
  isManualEscalation = false
}) {
  // Explicit target stage override (1..4)
  if (requestedStage !== null && requestedStage !== undefined) {
    const parsed = Number(requestedStage);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 4) {
      return { stage: parsed, reason: 'requested_stage_override', meta: getStageMeta(parsed) };
    }
  }

  // Manual escalation from /api/escalate advances 1 -> 2 -> 3 -> 4
  if (isManualEscalation) {
    let next = Math.min(4, Math.max(1, (Number(currentStage) || 1) + 1));
    if (emergencyOverride && next < 3) next = 3;
    const reason =
      next === 4
        ? 'ignored_stage_3_nuclear_rti'
        : next === 3
          ? emergencyOverride
            ? 'emergency_escalated_to_supervising_officer'
            : 'ignored_stage_2_accountability_escalation'
          : 'manual_followup_escalation';
    return { stage: next, reason, meta: getStageMeta(next) };
  }

  // Automatic stage selection on initial /api/report intake
  if (trafficCount >= 10) {
    return { stage: 4, reason: 'extreme_traffic_threshold_10_plus', meta: getStageMeta(4) };
  }
  if (emergencyOverride || priorityLevel === 'CRITICAL') {
    return { stage: 3, reason: 'emergency_or_critical_priority', meta: getStageMeta(3) };
  }
  if (trafficCount >= 5 || repeatFailureCount >= 3) {
    return { stage: 3, reason: 'high_traffic_or_repeat_failures', meta: getStageMeta(3) };
  }
  if (trafficCount >= 3 || repeatFailureCount >= 2 || priorityLevel === 'HIGH') {
    return { stage: 2, reason: 'moderate_traffic_or_repeat_history', meta: getStageMeta(2) };
  }

  return { stage: 1, reason: 'standard_first_time_report', meta: getStageMeta(1) };
}

/**
 * Compact ~150-token JSON context sent to sarvam-m (never sends full routing_rules.json).
 */
function buildCompactLlmPayload({ ticketId, complaintText, location, department, asset, trafficCount, affectedCitizens, priorityScore, priorityLevel, emergencyReasons, stage, languageCode }) {
  const stageMeta = getStageMeta(stage);
  const recipient = stage >= 3 ? asset?.supervising_officer : asset?.primary_officer;

  return {
    ticket_id: ticketId,
    dept: department?.id || 'municipal',
    dept_name: department?.short_name || department?.name || 'Civic Authority',
    sla_hours: department?.sla_hours || 72,
    asset_id: asset?.asset_id || 'UNMAPPED',
    ward: asset?.ward || 'Unspecified',
    locality: asset?.locality || location || 'Unspecified',
    contractor: asset?.built_by_contractor || 'Unknown',
    repeat_failures: asset?.repeat_failure_count || 0,
    recipient_name: recipient?.name || department?.escalation_target || 'Concerned Officer',
    recipient_role: recipient?.role || department?.escalation_target || 'Officer-in-Charge',
    traffic_count: trafficCount,
    affected_citizens: affectedCitizens,
    priority: priorityLevel,
    priority_score: priorityScore,
    emergency_flags: emergencyReasons || [],
    stage,
    stage_name: stageMeta.name,
    tone: stageMeta.tone,
    lang: languageCode || 'hi-IN',
    issue: String(complaintText || '').slice(0, 260)
  };
}

/**
 * Decide whether to spend LLM tokens on this request.
 * Low-traffic, non-emergency Stage 1 complaints use deterministic templates to save tokens.
 */
function shouldInvokeLLM({ stage, priorityLevel, emergencyOverride, forceLlm = false, hasApiKey = false }) {
  if (!hasApiKey) return false;
  if (forceLlm) return true;
  if (emergencyOverride) return true;
  if (priorityLevel === 'CRITICAL' || priorityLevel === 'HIGH') return true;
  if (stage >= 2) return true;
  return false;
}

function getRecipient(asset, department, stage) {
  if (stage >= 3) {
    return (
      asset?.supervising_officer || {
        name: department?.escalation_target || 'Supervising Authority',
        role: department?.escalation_target || 'Supervising Authority',
        email: 'escalation@municipality.gov.in',
        phone: department?.helpline || ''
      }
    );
  }
  return (
    asset?.primary_officer || {
      name: `Duty Officer (${department?.short_name || 'Civic Body'})`,
      role: department?.short_name || 'Civic Authority',
      email: 'grievance@municipality.gov.in',
      phone: department?.helpline || ''
    }
  );
}

/**
 * Zero-token deterministic notice generator (covers Stages 1..4 including RTI + Public Alert).
 */
function buildDeterministicNotice({ ticketId, createdAt, complaintText, location, department, asset, trafficCount, affectedCitizens, priorityLevel, emergencyReasons, stage, languageCode }) {
  const stageMeta = getStageMeta(stage);
  const recipient = getRecipient(asset, department, stage);
  const dateStr = new Date(createdAt || Date.now()).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Kolkata'
  });
  const repeatCount = asset?.repeat_failure_count || 0;
  const totalCost = asset?.total_repair_cost_inr || 0;
  const contractor = asset?.built_by_contractor || 'Not on record';
  const assetLabel = asset ? `${asset.name} (${asset.asset_id}, ${asset.ward})` : location;
  const slaHours = department?.sla_hours || 72;

  let subject = `Civic Grievance [${ticketId}] — ${assetLabel}`;
  let body = '';
  let rtiApplication = null;
  let publicAlert = null;

  if (stage === 1) {
    subject = `Polite Civic Notice [${ticketId}]: ${asset?.asset_type || 'Issue'} at ${location}`;
    body = [
      `Date: ${dateStr}`,
      `Ticket Ref: ${ticketId} | Stage 1 (Polite Civic)`,
      `To: ${recipient.name}, ${recipient.role}`,
      `Department: ${department.name}`,
      '',
      `Subject: ${subject}`,
      '',
      'Respected Sir/Madam,',
      `I am writing to politely bring to your attention a civic issue reported near ${assetLabel}.`,
      `Details: ${complaintText}`,
      '',
      `This issue is currently affecting local residents (reported complaints: ${trafficCount}, estimated affected citizens: ${affectedCitizens}). We kindly request inspection and resolution within the standard ${slaHours}-hour SLA.`,
      '',
      'Thank you for your service.',
      'Submitted via SankatSaathi Civic Registry'
    ].join('\n');
  } else if (stage === 2) {
    subject = `URGENT Follow-Up [${ticketId}]: ${trafficCount} Reports on ${asset?.asset_id || location}`;
    body = [
      `Date: ${dateStr}`,
      `Ticket Ref: ${ticketId} | Stage 2 (Data-Backed Firm)`,
      `To: ${recipient.name}, ${recipient.role}`,
      `Department: ${department.name}`,
      '',
      `Subject: ${subject}`,
      '',
      'Sir/Madam,',
      `This is a data-backed notice regarding ${assetLabel}.`,
      `• Active Clustered Reports: ${trafficCount} (approx. ${affectedCitizens} citizens affected)`,
      `• Asset ID: ${asset?.asset_id || 'Unmapped'} | Ward: ${asset?.ward || 'Unspecified'}`,
      `• Contractor on Record: ${contractor} (Installed: ${asset?.installed_year || 'N/A'})`,
      `• Recorded Maintenance/Failure Count: ${repeatCount} (Past Spend: ₹${totalCost.toLocaleString('en-IN')})`,
      `• Issue: ${complaintText}`,
      '',
      `Given the repeated failure pattern and citizen impact, please ensure permanent corrective action before the ${slaHours}-hour SLA expires and update ticket ${ticketId}.`,
      '',
      'Regards,',
      'SankatSaathi Citizen Collective'
    ].join('\n');
  } else if (stage === 3) {
    subject = `ESCALATION [${ticketId}] (${priorityLevel}): Accountability Notice — ${asset?.asset_id || location}`;
    body = [
      `Date: ${dateStr}`,
      `Ticket Ref: ${ticketId} | Stage 3 (Accountability / Pressure)`,
      `To: ${recipient.name}, ${recipient.role}`,
      `CC: ${asset?.primary_officer?.name || department.short_name} (${asset?.primary_officer?.email || 'ward-office'})`,
      '',
      `Subject: ${subject}`,
      '',
      'Sir/Madam,',
      `This matter is formally escalated to your office due to ${emergencyReasons?.length ? `emergency public-safety risk (${emergencyReasons.join(', ')})` : `repeat failures / unresolved citizen impact`}.`,
      `• Asset: ${assetLabel}`,
      `• Clustered Reports: ${trafficCount} | Affected Citizens: ~${affectedCitizens}`,
      `• Repeat Failures Recorded: ${repeatCount} | Past Repair Expenditure: ₹${totalCost.toLocaleString('en-IN')}`,
      `• Responsible Contractor: ${contractor}`,
      `• Primary Officer: ${asset?.primary_officer?.name || 'N/A'} (${asset?.primary_officer?.email || 'N/A'})`,
      `• Reported Issue: ${complaintText}`,
      '',
      'Under public safety and service-delivery accountability norms, please direct immediate field inspection, interim hazard mitigation, and fix responsibility for prior substandard repairs. Failure to act within 12 hours will trigger a formal RTI filing and public disclosure notice.',
      '',
      'Submitted in Public Interest,',
      'SankatSaathi Escalation Desk'
    ].join('\n');
  } else {
    subject = `STAGE 4 NUCLEAR NOTICE [${ticketId}]: RTI Filing & Public Alert — ${asset?.asset_id || location}`;
    body = [
      `Date: ${dateStr}`,
      `Ticket Ref: ${ticketId} | Stage 4 (Nuclear / RTI + Public Alert)`,
      `To: ${recipient.name}, ${recipient.role}`,
      '',
      `Subject: ${subject}`,
      '',
      'Sir/Madam,',
      `Despite repeated citizen complaints (${trafficCount} reports, ~${affectedCitizens} citizens affected) and ${repeatCount} documented past failures on ${assetLabel}, the issue remains unaddressed.`,
      `Accordingly, citizens are proceeding with: (1) an RTI Act, 2005 application for all work orders, contractor payments (₹${totalCost.toLocaleString('en-IN')}+), and inspection sign-offs involving ${contractor}, and (2) a public/media advisory.`,
      '',
      'Please place an urgent Action Taken Report on record immediately.',
      'SankatSaathi Public Accountability Desk'
    ].join('\n');

    rtiApplication = [
      'APPLICATION UNDER RIGHT TO INFORMATION ACT, 2005 (Section 6(1))',
      `Date: ${dateStr}`,
      `To: The Public Information Officer (PIO), ${department.name}`,
      `Ref Grievance Ticket: ${ticketId}`,
      '',
      `Subject: Request for records regarding asset ${assetLabel}`,
      '',
      'Respected PIO,',
      `Under Section 6(1) of the RTI Act, 2005, please provide certified copies of:`,
      `1. Complete work orders, tender documents, and warranty/defect-liability clauses awarded to "${contractor}" for ${asset?.asset_id || location} (installed ${asset?.installed_year || 'N/A'}).`,
      `2. Itemized bills, payment vouchers, and engineer sign-offs for all ${repeatCount} past maintenance/repair entries (recorded spend ₹${totalCost.toLocaleString('en-IN')}).`,
      `3. Names and designations of inspecting officers who certified completion of previous repairs.`,
      `4. Action Taken Report (ATR) and daily file movement on citizen grievance ${ticketId} (${trafficCount} clustered reports).`,
      '',
      'Applicant Fee: ₹10 (Indian Postal Order / Online Portal).',
      'Signature: Citizen Applicant (via SankatSaathi Draft)'
    ].join('\n');

    publicAlert = [
      `[PUBLIC SAFETY & CIVIC ACCOUNTABILITY ALERT]`,
      `Ward/Area: ${asset?.ward || 'Local Ward'} — ${asset?.locality || location}`,
      `Issue: ${complaintText.slice(0, 180)}`,
      `Scale: ${trafficCount} citizen reports (~${affectedCitizens} affected) | Priority: ${priorityLevel}`,
      `Asset History: ${asset?.asset_id || 'N/A'} has ${repeatCount} prior failure/repair records (Contractor: ${contractor}, Spend: ₹${totalCost.toLocaleString('en-IN')}).`,
      `Status: Escalated to ${recipient.role} (Ticket ${ticketId}). RTI application drafted for public record.`
    ].join('\n');
  }

  const regionalName = department?.regional_names?.[languageCode] || department?.short_name || department?.name;
  const voiceConfirmation =
    languageCode === 'bn-IN'
      ? `আপনার অভিযোগ ${ticketId} স্টেজ ${stage} (${stageMeta.name}) হিসেবে ${regionalName}-এ নথিভুক্ত হয়েছে।`
      : languageCode === 'hi-IN'
        ? `आपकी शिकायत ${ticketId} चरण ${stage} (${stageMeta.name}) के तहत ${regionalName} को दर्ज कर दी गई है।`
        : `Ticket ${ticketId} has been processed at Stage ${stage} (${stageMeta.name}) for ${recipient.name}.`;

  const regionalSummary =
    languageCode === 'bn-IN'
      ? `${ticketId} নথিভুক্ত হয়েছে (${priorityLevel}, ট্রাফিক: ${trafficCount})। স্টেজ ${stage}: ${stageMeta.action_label} → ${recipient.name}।`
      : languageCode === 'hi-IN'
        ? `शिकायत ${ticketId} दर्ज (${priorityLevel}, ट्रैफिक: ${trafficCount})। चरण ${stage}: ${stageMeta.action_label} → ${recipient.name}।`
        : `Ticket ${ticketId} logged as ${priorityLevel} priority (${trafficCount} reports). Stage ${stage} (${stageMeta.action_label}) addressed to ${recipient.name}.`;

  return {
    subject,
    letter: body,
    rti_application: rtiApplication,
    public_alert: publicAlert,
    regional_summary: regionalSummary,
    voice_confirmation: voiceConfirmation,
    recipient,
    stage_meta: stageMeta
  };
}

module.exports = {
  STAGE_META,
  getStageMeta,
  selectEscalationStage,
  buildCompactLlmPayload,
  shouldInvokeLLM,
  getRecipient,
  buildDeterministicNotice
};
