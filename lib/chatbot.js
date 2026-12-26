'use strict';

const crypto = require('crypto');
const { loadAssets, lookupAsset, getAssetHotspots } = require('./assets');
const {
  readComplaints,
  classifyDepartment,
  detectEmergencyOverride,
  getComplaintById,
  listComplaints
} = require('./clustering');
const { readOutbox, listOutbox } = require('./outbox');
const {
  readSignals,
  scanGoogleNewsSignals,
  ingestCommunitySignals,
  listSignals
} = require('./signals');
const { isApiKeyConfigured, callSarvamChatText } = require('./sarvam');

// Bounded in-memory session store (TTL: 30 minutes)
const SESSION_TTL_MS = 30 * 60 * 1000;
const sessions = new Map();

const SUPPORTED_LANGS = new Set(['en-IN', 'hi-IN', 'bn-IN']);

const HINGLISH_MARKERS = [
  'hamare', 'hamari', 'mere', 'meri', 'yahan', 'wahan', 'hai', 'hain', 'nahi', 'nhi',
  'raha', 'rahi', 'rahe', 'gaya', 'gayi', 'kya', 'kaise', 'karo', 'batao', 'dijiye',
  'bijli', 'paani', 'pani', 'gaddha', 'naali', 'nali', 'sadak', 'chingari', 'taar',
  'dukaan', 'dukan', 'bahut', 'pichle', 'kaam', 'batti', 'andhera', 'khatra', 'shikayat',
  'nikal', 'karwa', 'bhejo', 'dikhao'
];

const RESET_WORDS = /^(reset|new|restart|start over|clear chat|new complaint|naya|नया)$/i;

const GREETINGS = {
  'en-IN':
    'I’m SankatSaathi — an action agent wired directly into your civic asset registry, contractor spend records, traffic clusters, Google News signal scanner, outbox, and 4-stage RTI escalator.\n\nTry asking me to investigate a hotspot, scan nearby news, verify a viral post, file a live complaint, or draft an RTI.',
  'hi-IN':
    'मैं संकटसाथी हूँ — एक एक्शन एजेंट जो सीधे आपकी नागरिक संपत्ति रजिस्ट्री, ठेकेदार खर्च रिकॉर्ड, ट्रैफ़िक क्लस्टर, Google News सिग्नल स्कैनर, आउटबॉक्स और 4-स्टेज RTI एस्केलेटर से जुड़ा है। कोई भी समस्या दर्ज करें, ठेकेदार का रिकॉर्ड जांचें, या आसपास की खबरें स्कैन करें।',
  'bn-IN':
    'আমি সংকটসাথী — একটি অ্যাকশন এজেন্ট যা সরাসরি আপনার নাগরিক সম্পদ রেজিস্ট্রি, ঠিকাদার খরচের রেকর্ড, ট্রাফিক ক্লাস্টার, Google News সিগন্যাল স্ক্যানার, আউটবক্স ও ৪-স্টেজ RTI এসকালেটরের সাথে যুক্ত।'
};

function pruneSessions() {
  const now = Date.now();
  for (const [id, sess] of sessions.entries()) {
    if (now - sess.updated_at > SESSION_TTL_MS) sessions.delete(id);
  }
}

/**
 * Zero-token language detection (defaults cleanly to en-IN).
 */
function detectLanguageFromText(text = '', sttDetectedLang = null) {
  const raw = String(text || '').trim();
  if (raw) {
    if (/[\u0900-\u097F]/.test(raw)) return 'hi-IN';
    if (/[\u0980-\u09FF]/.test(raw)) return 'bn-IN';

    const words = raw.toLowerCase().split(/[^a-z]+/).filter(Boolean);
    let hits = 0;
    for (const w of words) {
      if (HINGLISH_MARKERS.includes(w)) hits += 1;
    }
    if (hits >= 2 || (words.length <= 4 && hits >= 1)) return 'hi-IN';
  }
  if (sttDetectedLang) {
    const code = String(sttDetectedLang).trim();
    if (SUPPORTED_LANGS.has(code)) return code;
    if (code.startsWith('hi')) return 'hi-IN';
    if (code.startsWith('bn')) return 'bn-IN';
  }
  return 'en-IN';
}

function resolveSessionLanguage({ explicitLang, text, sttDetectedLang, currentLang }) {
  if (explicitLang && explicitLang !== 'auto' && SUPPORTED_LANGS.has(explicitLang)) {
    return explicitLang;
  }
  if (text && text.trim()) return detectLanguageFromText(text, sttDetectedLang);
  if (sttDetectedLang) return detectLanguageFromText('', sttDetectedLang);
  return SUPPORTED_LANGS.has(currentLang) ? currentLang : 'en-IN';
}

function getOrCreateSession(sessionId, languageMode = 'auto') {
  pruneSessions();
  if (sessionId && sessions.has(sessionId)) {
    const sess = sessions.get(sessionId);
    sess.updated_at = Date.now();
    if (languageMode) sess.language_mode = languageMode;
    return sess;
  }

  const id =
    sessionId && String(sessionId).trim()
      ? String(sessionId).trim().slice(0, 64)
      : `AGENT-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;

  const defaultLang =
    languageMode && languageMode !== 'auto' && SUPPORTED_LANGS.has(languageMode)
      ? languageMode
      : 'en-IN';

  const sess = {
    session_id: id,
    language_mode: languageMode || 'auto',
    language_code: defaultLang,
    issue_text: '',
    location: '',
    geo: null,
    last_ticket_id: null,
    last_asset_id: null,
    history: [],
    llm_calls: 0,
    updated_at: Date.now()
  };
  sessions.set(id, sess);
  return sess;
}

function pushHistory(sess, role, text) {
  const clean = String(text || '').trim().slice(0, 1200);
  if (!clean) return;
  sess.history.push({ role, text: clean });
  if (sess.history.length > 14) sess.history = sess.history.slice(-14);
}

function tryExtractLocationFromText(text) {
  const raw = String(text || '').trim();
  const lower = raw.toLowerCase();
  if (!raw) return null;

  const assets = loadAssets();
  for (const asset of assets) {
    if (asset.asset_id && lower.includes(asset.asset_id.toLowerCase())) {
      return `${asset.locality} (${asset.ward})`;
    }
    if (asset.locality && lower.includes(asset.locality.toLowerCase())) {
      return `${asset.locality}, ${asset.ward}`;
    }
    for (const alias of asset.aliases || []) {
      const a = alias.toLowerCase();
      if (a.length >= 5 && lower.includes(a)) {
        return `${asset.locality}, ${asset.ward}`;
      }
    }
  }

  const m = raw.match(/\b(?:near|at|outside|opposite|in)\s+([A-Z][a-zA-Z0-9\s#-]{2,34})/);
  if (m && m[1]) {
    const candidate = m[1].replace(/[.,!?;:]+$/, '').trim();
    if (candidate.split(/\s+/).length <= 5) return candidate;
  }
  return null;
}

function extractTicketId(text) {
  const m = String(text || '').match(/\b(SS-\d{4}-\d{4})\b/i);
  return m ? m[1].toUpperCase() : null;
}

function extractStageNumber(text) {
  const m = String(text || '').match(/\bstage\s*([1-4])\b/i);
  if (m) return Number(m[1]);
  if (/\b(rti|nuclear|public alert|pio)\b/i.test(String(text || ''))) return 4;
  return null;
}

function buildLiveSnapshot() {
  const complaints = readComplaints();
  const assets = getAssetHotspots();
  const outbox = readOutbox();
  const signals = readSignals();

  return {
    counts: {
      complaints: complaints.length,
      critical: complaints.filter((c) => c.priority_level === 'CRITICAL').length,
      signals: signals.length,
      outbox: outbox.length,
      hotspots: assets.filter((a) => a.is_hotspot).length
    },
    known_assets: assets.map(
      (a) => `${a.asset_id}:${a.locality}/${a.ward}(${a.department_id},${a.repeat_failure_count}f,₹${a.total_repair_cost_inr})`
    ),
    recent_tickets: complaints
      .slice(-5)
      .reverse()
      .map((c) => `${c.ticket_id}:${c.department_id}/${c.asset_id || 'NA'}/${c.priority_level}/S${c.escalation_stage}/t=${c.traffic_count}`)
  };
}

function buildDefaultQuickReplies(sess, lastAction = null) {
  if (lastAction === 'file_complaint' && sess.last_ticket_id) {
    return [
      `Escalate ${sess.last_ticket_id} to Stage 4 (RTI)`,
      'Show outbox',
      'Scan nearby news signals',
      'Show repeat-failure hotspots'
    ];
  }
  if (lastAction === 'escalate_ticket') {
    return ['Show outbox', 'List open complaints', 'Show repeat-failure hotspots'];
  }
  if (lastAction === 'lookup_asset_history') {
    return ['Report a live issue here', 'Scan Kolkata news signals', 'Show outbox'];
  }
  if (sess.issue_text && !sess.location) {
    return ['Park Street', 'Station Road', 'Sector 5', 'Shastri Nagar'];
  }
  return [
    'Show repeat-failure hotspots',
    'Live wire sparking at Park Street school gate',
    'Scan Kolkata news signals',
    'Check outbox'
  ];
}

// ---------------------------------------------------------------------------
// Real Tool Execution (100% grounded in Node.js registries & pipelines)
// ---------------------------------------------------------------------------
function executeAssetLookup({ query = '', location = '', department = '', hotspotOnly = false } = {}) {
  const q = `${query} ${location}`.trim().toLowerCase();
  let results = getAssetHotspots({ department: department || undefined, hotspot: hotspotOnly || undefined });

  if (q && !hotspotOnly) {
    const matched = results.filter(
      (a) =>
        a.asset_id.toLowerCase().includes(q) ||
        a.locality.toLowerCase().includes(q) ||
        a.ward.toLowerCase().includes(q) ||
        a.name.toLowerCase().includes(q) ||
        (a.asset_type || '').replace(/_/g, ' ').toLowerCase().includes(q) ||
        (a.built_by_contractor || '').toLowerCase().includes(q) ||
        (a.aliases || []).some((al) => q.includes(al.toLowerCase()) || al.toLowerCase().includes(q))
    );
    if (matched.length > 0) results = matched;
    else {
      // Fallback to lookupAsset on combined query
      const one = lookupAsset({ departmentId: department || undefined, text: query, location });
      if (one.asset && one.match_method !== 'department_default') results = [one.asset];
    }
  }

  return results.slice(0, 6);
}

function summarizeAssetsText(assets, lang) {
  if (!assets.length) {
    return lang === 'hi-IN'
      ? 'इस खोज से मेल खाने वाली कोई संपत्ति रजिस्ट्री में नहीं मिली।'
      : 'No matching assets found in the civic registry.';
  }
  const top = assets[0];
  if (assets.length === 1) {
    const spent = `₹${Number(top.total_repair_cost_inr || 0).toLocaleString('en-IN')}`;
    return lang === 'hi-IN'
      ? `${top.asset_id} (${top.name}) — ठेकेदार: ${top.built_by_contractor} (स्थापना ${top.installed_year}), ${top.repeat_failure_count} बार खराबी, कुल खर्च ${spent}। प्राथमिक अधिकारी: ${top.primary_officer?.name} (${top.primary_officer?.email}), उच्च अधिकारी: ${top.supervising_officer?.name} (${top.supervising_officer?.email})।`
      : `Found ${top.asset_id} — ${top.name} (${top.ward}). Built by ${top.built_by_contractor} (${top.installed_year}), with ${top.repeat_failure_count} recorded failures totaling ${spent}. Primary: ${top.primary_officer?.name} (${top.primary_officer?.email}) · Supervising: ${top.supervising_officer?.name} (${top.supervising_officer?.email}).`;
  }
  const names = assets.map((a) => `${a.asset_id} (${a.locality}: ${a.repeat_failure_count} failures, ₹${Number(a.total_repair_cost_inr || 0).toLocaleString('en-IN')})`).join('; ');
  return lang === 'hi-IN'
    ? `शीर्ष ${assets.length} रिपीट-फेल्योर हॉटस्पॉट मिल गए: ${names}।`
    : `Pulled ${assets.length} assets from the live registry (sorted by repeat failures & spend): ${names}.`;
}

// ---------------------------------------------------------------------------
// Precision 3-Mode Intent Gate: 'CHAT' | 'DRAFT_COMPLAINT' | 'TASK'
// Defaults to 'CHAT' when ambiguous so natural conversation is NEVER hijacked.
// ---------------------------------------------------------------------------
function isQuestionOrHypothetical(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (/\?\s*$/.test(s)) return true;
  return /^(if\b|what\s+if\b|suppose\b|agar\b|how\s+(do|does|can|to|long|much|would|should)\b|why\b|what\s+(is|are|happens|should|would|does)\b|should\s+i\b|can\s+you\s+explain\b|explain\b|tell\s+me\s+(about|how|why|what)\b|kya\b|kaise\b|kyun\b)/i.test(s);
}

function detectExplicitDraftIntent(text) {
  const s = String(text || '').trim();
  if (!s || isQuestionOrHypothetical(s)) return false;
  return /\b(file|lodge|register|submit|draft|write)\s+(a\s+|an\s+|the\s+|my\s+)?(complaint|grievance|letter|notice|ticket|fir|report)\b|\b(report\s+(this|a|an|the)|complain\s+about|darj\s+karo|shikayat\s+darj|complaint\s+likho|complaint\s+draft)\b/i.test(s);
}

function extractDraftIssueText(text) {
  const s = String(text || '').trim();
  const stripped = s.replace(/^(please\s+)?(file|lodge|register|submit|draft|write|report)\s+(a\s+|an\s+|the\s+|my\s+)?(complaint|grievance|letter|notice|ticket|report)?\s*(about|for|on|regarding)?\s*/i, '').trim();
  return stripped.length >= 6 ? stripped : s;
}

/**
 * Deterministic zero-token TASK router (strictly imperative commands; ignores casual chat & questions).
 */
function detectDirectAction(userText, sess) {
  const s = String(userText || '').trim();
  const lower = s.toLowerCase();
  if (!s) return null;

  if (RESET_WORDS.test(s)) return { mode: 'TASK', action: 'reset', args: {} };

  // Asset/contractor fact lookup (allowed even as a question because it queries real DB!)
  if (
    /\b(who built|contractor\s+(for|of|built)|repair\s+cost|how much was spent|maintenance\s+history|past\s+failures|officer\s+email|repeat[- ]?failure\s+hotspots?|show\s+hotspots?|list\s+hotspots?|all\s+assets|asset\s+registry|show\s+assets)\b/i.test(s)
  ) {
    const loc = tryExtractLocationFromText(s) || '';
    const isHotspotCmd = /\b(hotspots?|all\s+assets|asset\s+registry|show\s+assets)\b/i.test(s);
    return {
      mode: 'TASK',
      action: 'lookup_asset_history',
      args: { query: s, location: loc, hotspot_only: isHotspotCmd || !loc }
    };
  }

  // All remaining TASK triggers MUST NOT be hypotheticals or conceptual questions
  if (isQuestionOrHypothetical(s)) return null;

  // Verify/filter a pasted post or ad
  if (/\b(verify|check|filter|ingest|test)\s+(this\s+)?(post|ad|text|headline|message)\b/i.test(lower) || /:\s*.{12,}/.test(s) && /\b(verify|ingest|filter)\b/i.test(lower)) {
    const quoted = s.match(/:\s*(.+)$/);
    const loc = tryExtractLocationFromText(s) || sess.location || 'Station Road';
    if (quoted && quoted[1]) {
      return { mode: 'TASK', action: 'ingest_signal_post', args: { text: quoted[1].trim(), location: loc } };
    }
  }

  // Imperative escalation / RTI filing
  if (
    /\b(escalat(e|e\s+this|e\s+it)|file\s+(an?\s*)?rti|draft\s+(an?\s*)?rti|send\s*rti|stage\s*[234])\b/i.test(s) &&
    (sess.last_ticket_id || extractTicketId(s) || readComplaints().length > 0)
  ) {
    const tId = extractTicketId(s) || sess.last_ticket_id || readComplaints().slice(-1)[0]?.ticket_id;
    return {
      mode: 'TASK',
      action: 'escalate_ticket',
      args: { ticket_id: tId, target_stage: extractStageNumber(s) }
    };
  }

  // Imperative Google News RSS scan
  if (/^(please\s+)?(scan|fetch|pull)\b/i.test(s) && /\b(news|rss|signals?|headlines?|nearby)\b/i.test(lower)) {
    const cityMatch = s.match(/\b(?:in|for|around|near)\s+([A-Z][a-zA-Z\s]{2,24})/);
    const loc = (cityMatch && cityMatch[1].trim()) || tryExtractLocationFromText(s) || 'Kolkata';
    return { mode: 'TASK', action: 'scan_nearby_signals', args: { location: loc } };
  }

  // Imperative outbox view
  if (/^(please\s+)?(show|check|open|view|list)\s+(the\s+|my\s+)?(outbox|sent\s+emails?|dispatched(\s+notices?)?|notices?\s+sent)\b/i.test(s) || /^(outbox)$/i.test(s)) {
    return { mode: 'TASK', action: 'check_outbox', args: { ticket_id: extractTicketId(s) } };
  }

  // Imperative complaints/tickets list
  if (/^(please\s+)?(show|list|view|get)\s+(all\s+|open\s+|active\s+|critical\s+|high\s+|my\s+)?(complaints?|tickets?|reports?)\b/i.test(s)) {
    const priority = /\bcritical\b/i.test(lower) ? 'CRITICAL' : /\bhigh\b/i.test(lower) ? 'HIGH' : null;
    return { mode: 'TASK', action: 'list_complaints', args: { priority } };
  }
  if (/^(status|check status|track)$/i.test(s) && sess.last_ticket_id) {
    return { mode: 'TASK', action: 'list_complaints', args: { ticket_id: sess.last_ticket_id } };
  }

  // Imperative list verified signals
  if (/^(please\s+)?(show|list|view)\s+(verified\s+|saved\s+)?signals?\b/i.test(s)) {
    return { mode: 'TASK', action: 'list_signals', args: {} };
  }

  return null;
}

/**
 * Classifies turn into 'TASK' | 'DRAFT_COMPLAINT' | 'CHAT' without wasting tokens.
 * Also detects casual civic mentions during CHAT so we can attach a 1-click "Draft Complaint" chip.
 */
function classifyTurnMode({ userText, sess, routingRules, confirm, photoFile }) {
  // 1. Follow-up location answer right after bot asked for location in DRAFT_COMPLAINT flow
  if (sess.issue_text && !sess.location && !isQuestionOrHypothetical(userText) && userText.length >= 2 && userText.length <= 60) {
    const locGuess = tryExtractLocationFromText(userText) || userText;
    return {
      mode: 'DRAFT_COMPLAINT',
      action: 'file_complaint',
      args: { issue_text: sess.issue_text, location: locGuess }
    };
  }

  // 2. Explicit photo/confirm shortcut when slots already exist
  if ((confirm || photoFile) && sess.issue_text && sess.location) {
    return {
      mode: 'DRAFT_COMPLAINT',
      action: 'file_complaint',
      args: { issue_text: sess.issue_text, location: sess.location }
    };
  }

  // 3. Strict imperative TASK check (0 tokens)
  const taskPlan = detectDirectAction(userText, sess);
  if (taskPlan) return taskPlan;

  // 4. Explicit DRAFT_COMPLAINT intent ("file a complaint...", "draft a letter...", "report X at Y")
  if (detectExplicitDraftIntent(userText)) {
    const loc = tryExtractLocationFromText(userText) || sess.location || '';
    const issue = extractDraftIssueText(userText);
    if (loc) {
      return { mode: 'DRAFT_COMPLAINT', action: 'file_complaint', args: { issue_text: issue, location: loc } };
    }
    return { mode: 'DRAFT_COMPLAINT', action: 'ask_location', args: { issue_text: issue } };
  }

  // 5. Default: natural LLM CHAT (never hijack casual conversation!)
  // Check if user mentioned a civic issue passively so we can offer a smart 1-click button
  const cls = routingRules ? classifyDepartment(userText, routingRules) : null;
  const passiveLoc = tryExtractLocationFromText(userText);
  const hasCivicCue = detectEmergencyOverride(userText).is_emergency || (cls?.matched_keywords?.length || 0) >= 1;
  const suggestDraft =
    !isQuestionOrHypothetical(userText) && hasCivicCue
      ? {
          issue_text: userText,
          location: passiveLoc || null,
          chip: passiveLoc
            ? `File complaint: ${userText.slice(0, 42)} at ${passiveLoc}`
            : `Draft complaint about: ${userText.slice(0, 42)}`
        }
      : null;

  return { mode: 'CHAT', action: 'llm_chat', args: {}, suggest_draft: suggestDraft };
}

// ---------------------------------------------------------------------------
// Direct LLM Conversation Messages (no fragile JSON wrapper!)
// ---------------------------------------------------------------------------
function buildDirectLlmMessages({ sess, userText, langMode, snapshot }) {
  const langInstruction =
    langMode === 'hi-IN'
      ? 'Respond in Hindi or Hinglish matching the user.'
      : langMode === 'bn-IN'
        ? 'Respond in Bengali (বাংলা).'
        : langMode === 'en-IN'
          ? 'Respond in clear Indian English.'
          : 'Mirror the user’s exact language and script (if they write English reply in English; if Hinglish in Roman script reply in Roman-script Hinglish; if Devanagari reply in Devanagari; if Bengali reply in Bengali).';

  const systemPrompt = [
    'You are SankatSaathi, a sharp, knowledgeable, practical Indian civic rights and grievance assistant powered directly by Sarvam AI.',
    langInstruction,
    'Answer the user’s question directly, thoughtfully, and accurately — just like a top AI assistant — including Indian laws, practical steps, who to approach (Police, SDM/Tehsildar/DM, Municipality, DISCOM, PWD, Traffic Police, Food & Civil Supplies/PDS, RTI Act 2005, CPGRAMS/112/1912/1095/1967) whenever relevant.',
    'Do NOT output JSON, markdown code fences, or robotic canned menus. Write clear, helpful, well-structured prose or concise bullet points.',
    'Only mention SankatSaathi’s live tools when genuinely helpful (e.g., tell the user they can ask to file/cluster a complaint with a location, look up repeat-failure hotspots, scan news signals, check outbox, or escalate a ticket to Stage 4 RTI). Never invent ticket IDs, rupee figures, or email addresses.',
    '',
    'Live SankatSaathi DB Snapshot (ground truth):',
    `- Open complaints: ${snapshot.counts.complaints} (critical: ${snapshot.counts.critical}) | Dispatched outbox items: ${snapshot.counts.outbox} | Verified signals: ${snapshot.counts.signals} | Repeat-failure hotspots: ${snapshot.counts.hotspots}`,
    `- Mapped assets: ${snapshot.known_assets.join(' | ')}`,
    snapshot.recent_tickets.length ? `- Recent tickets: ${snapshot.recent_tickets.join(' | ')}` : '- Recent tickets: none yet',
    sess.last_ticket_id ? `- Active ticket in this chat: ${sess.last_ticket_id}` : ''
  ]
    .filter(Boolean)
    .join('\n');

  const messages = [{ role: 'system', content: systemPrompt }];

  // Replay real multi-turn conversation history (exclude current user message which is added last)
  const prior = sess.history.slice(0, -1).slice(-10);
  for (const h of prior) {
    messages.push({ role: h.role === 'assistant' ? 'assistant' : 'user', content: h.text });
  }
  messages.push({ role: 'user', content: userText });

  return messages;
}

/**
 * Replaced by classifyTurnMode above.
 */
function shouldAutoFileComplaint() {
  return null;
}

// ---------------------------------------------------------------------------
// Main Entry Point
// ---------------------------------------------------------------------------
async function handleChatTurn({
  sessionId = null,
  message = '',
  location = '',
  geo = null,
  languageCode = 'auto',
  sttDetectedLang = null,
  audioFile = null,
  photoFile = null,
  sttTranscript = '',
  confirm = false,
  useLlmReply = true,
  routingRules = null,
  runReportPipeline,
  runEscalatePipeline
}) {
  const sess = getOrCreateSession(sessionId, languageCode || 'auto');
  const userText = [message, sttTranscript].filter(Boolean).join(' ').trim();
  const providedLocation = String(location || '').trim();
  if (geo) sess.geo = geo;
  if (providedLocation) sess.location = providedLocation;

  const lang = resolveSessionLanguage({
    explicitLang: sess.language_mode,
    text: userText,
    sttDetectedLang,
    currentLang: sess.language_code
  });
  sess.language_code = lang;

  // Empty opener -> concise capability greeting in English (default) or chosen lang
  if (!userText && !photoFile && !audioFile) {
    const greeting = GREETINGS[lang] || GREETINGS['en-IN'];
    pushHistory(sess, 'assistant', greeting);
    return {
      session_id: sess.session_id,
      step: 'ready',
      action_taken: 'greet',
      language_code: lang,
      reply: greeting,
      quick_replies: buildDefaultQuickReplies(sess),
      slots: { issue_text: sess.issue_text, location: sess.location, last_ticket_id: sess.last_ticket_id },
      submitted: false,
      llm_calls: 0
    };
  }

  pushHistory(sess, 'user', userText || '[photo uploaded]');

  // 1. Precision 3-mode intent detection: CHAT | DRAFT_COMPLAINT | TASK (0 extra LLM tokens)
  let plan = classifyTurnMode({ userText, sess, routingRules, confirm, photoFile });
  let llmCalls = 0;

  // 2. Natural CHAT mode -> direct Sarvam LLM completion (with optional 1-click Draft Complaint offer!)
  if (plan.mode === 'CHAT') {
    if (useLlmReply && isApiKeyConfigured()) {
      const snapshot = buildLiveSnapshot();
      const messages = buildDirectLlmMessages({
        sess,
        userText: userText || '[User attached a photo]',
        langMode: sess.language_mode,
        snapshot
      });
      const llmOut = await callSarvamChatText(messages, { temperature: 0.4, maxTokens: 900 });
      llmCalls = 1;
      sess.llm_calls += 1;
      pushHistory(sess, 'assistant', llmOut.text);

      const smartChips = plan.suggest_draft
        ? [plan.suggest_draft.chip, ...buildDefaultQuickReplies(sess).slice(0, 2)]
        : buildDefaultQuickReplies(sess);

      return {
        session_id: sess.session_id,
        mode: 'CHAT',
        step: 'ready',
        action_taken: 'llm_chat',
        language_code: lang,
        reply: llmOut.text,
        suggested_draft: plan.suggest_draft || null,
        quick_replies: smartChips,
        slots: { issue_text: sess.issue_text, location: sess.location, last_ticket_id: sess.last_ticket_id },
        submitted: false,
        llm_calls: llmCalls,
        model: llmOut.model,
        usage: llmOut.usage
      };
    }

    const errReply = 'SARVAM_API_KEY is not configured. Add your key in Dev Keys (top bar) or .env to chat directly with Sarvam AI.';
    pushHistory(sess, 'assistant', errReply);
    return {
      session_id: sess.session_id,
      mode: 'CHAT',
      step: 'ready',
      action_taken: 'config_required',
      language_code: lang,
      reply: errReply,
      quick_replies: buildDefaultQuickReplies(sess),
      submitted: false,
      llm_calls: 0
    };
  }

  // -------------------------------------------------------------------------
  // Execute the Chosen Action (grounded in live data & pipelines)
  // -------------------------------------------------------------------------
  const args = plan.args || {};

  if (plan.action === 'reset') {
    sess.issue_text = '';
    sess.location = '';
    sess.geo = null;
    sess.last_ticket_id = null;
    sess.last_asset_id = null;
    sess.history = [];
    const reply = GREETINGS[lang] || GREETINGS['en-IN'];
    pushHistory(sess, 'assistant', reply);
    return {
      session_id: sess.session_id,
      step: 'ready',
      action_taken: 'reset',
      language_code: lang,
      reply,
      quick_replies: buildDefaultQuickReplies(sess),
      slots: { issue_text: '', location: '', last_ticket_id: null },
      submitted: false,
      llm_calls: llmCalls
    };
  }

  if (plan.action === 'ask_location') {
    sess.issue_text = String(args.issue_text || userText).trim();
    const deptHint = routingRules ? classifyDepartment(sess.issue_text, routingRules).department : null;
    const reply =
      plan.reply ||
      (lang === 'hi-IN'
        ? `यह ${deptHint?.short_name || 'नागरिक विभाग'} का मामला लग रहा है (SLA: ${deptHint?.sla_hours || 72}h)। कृपया इलाका या लैंडमार्क बता दें (जैसे Park Street, Station Road, MG Road) — मैं तुरंत एसेट/ठेकेदार रिकॉर्ड निकालकर शिकायत दर्ज कर दूंगा।`
        : `Got it — looks like ${deptHint?.short_name || 'civic department'} (${deptHint?.sla_hours || 72}h SLA). Which locality or landmark is this? As soon as you tell me, I’ll map the exact asset & contractor record and file it immediately.`);
    pushHistory(sess, 'assistant', reply);
    return {
      session_id: sess.session_id,
      mode: 'DRAFT_COMPLAINT',
      step: 'awaiting_location',
      action_taken: 'ask_location',
      language_code: lang,
      reply,
      quick_replies: buildDefaultQuickReplies(sess),
      slots: { issue_text: sess.issue_text, location: sess.location, last_ticket_id: sess.last_ticket_id },
      submitted: false,
      llm_calls: llmCalls
    };
  }

  if (plan.action === 'file_complaint') {
    const issueText = String(args.issue_text || sess.issue_text || userText).trim();
    const resolvedLoc = String(
      args.location || providedLocation || sess.location || tryExtractLocationFromText(issueText) || ''
    ).trim();

    if (!resolvedLoc) {
      sess.issue_text = issueText;
      const reply =
        lang === 'hi-IN'
          ? 'शिकायत दर्ज करने के लिए बस इलाका या लैंडमार्क बताएं (पूरे घर के पते की ज़रूरत नहीं)।'
          : 'Just drop a locality or landmark (no exact house address needed) and I’ll file it immediately with the mapped officer.';
      pushHistory(sess, 'assistant', reply);
      return {
        session_id: sess.session_id,
        step: 'awaiting_location',
        action_taken: 'ask_location',
        language_code: lang,
        reply,
        quick_replies: buildDefaultQuickReplies(sess),
        slots: { issue_text: sess.issue_text, location: '', last_ticket_id: sess.last_ticket_id },
        submitted: false,
        llm_calls: llmCalls
      };
    }

    const report = await runReportPipeline({
      rawText: issueText,
      location: resolvedLoc,
      geo: sess.geo,
      languageCode: lang,
      photoFile,
      audioFile: null,
      sttTranscript
    });
    const reportLlmCalls = report.pipeline_meta?.llm_used ? 1 : 0;
    sess.llm_calls += reportLlmCalls;
    sess.issue_text = '';
    sess.location = '';
    sess.last_ticket_id = report.ticket_id;
    sess.last_asset_id = report.asset?.asset_id || null;

    const costStr = report.asset
      ? `₹${Number(report.asset.total_repair_cost_inr || 0).toLocaleString('en-IN')}`
      : 'N/A';
    const reply =
      lang === 'hi-IN'
        ? `कर दिया! टिकट ${report.ticket_id} दर्ज होकर आउटबॉक्स में भेज दिया गया है।\n• संपत्ति: ${report.asset?.asset_id || 'Unmapped'} (${report.asset?.built_by_contractor || 'N/A'}, ${report.repeat_failure_count} पुरानी खराबी, खर्च ${costStr})\n• प्राथमिकता: ${report.priority_level} (${report.traffic_count} रिपोर्ट) · स्टेज ${report.escalation_stage} (${report.escalation_stage_name})\n• भेजा गया: ${report.recipient?.name} (${report.recipient?.email || report.routed_authority.short_name})`
        : `Done — filed & dispatched ${report.ticket_id}.\n• Mapped Asset: ${report.asset?.asset_id || 'Unmapped'} — contractor ${report.asset?.built_by_contractor || 'N/A'} (${report.repeat_failure_count} prior failures, ${costStr} spent)\n• Priority: ${report.priority_level} (${report.priority_score}) · Cluster traffic: ${report.traffic_count} · Stage ${report.escalation_stage} (${report.escalation_stage_name})\n• Dispatched to: ${report.recipient?.name} (${report.recipient?.email || report.routed_authority.short_name}) via outbox`;

    pushHistory(sess, 'assistant', reply);
    return {
      session_id: sess.session_id,
      mode: 'DRAFT_COMPLAINT',
      step: 'completed',
      action_taken: 'file_complaint',
      language_code: lang,
      reply,
      quick_replies: buildDefaultQuickReplies(sess, 'file_complaint'),
      slots: { issue_text: '', location: '', last_ticket_id: sess.last_ticket_id },
      submitted: true,
      report,
      llm_calls: llmCalls + reportLlmCalls
    };
  }

  if (plan.action === 'escalate_ticket') {
    const all = readComplaints();
    const targetTicketId =
      args.ticket_id ||
      extractTicketId(userText) ||
      sess.last_ticket_id ||
      all[all.length - 1]?.ticket_id;

    if (!targetTicketId) {
      const reply = 'No stored ticket exists yet to escalate. Report an issue first and I’ll draft & dispatch the notice immediately.';
      pushHistory(sess, 'assistant', reply);
      return {
        session_id: sess.session_id,
        step: 'ready',
        action_taken: 'escalate_ticket',
        language_code: lang,
        reply,
        quick_replies: buildDefaultQuickReplies(sess),
        submitted: false,
        llm_calls: llmCalls
      };
    }

    const esc = await runEscalatePipeline({
      ticket_id: targetTicketId,
      target_stage: args.target_stage || extractStageNumber(userText) || undefined,
      language_code: lang,
      skip_tts: false
    });
    const escLlmCalls = esc?.pipeline_meta?.llm_used ? 1 : 0;
    sess.llm_calls += escLlmCalls;
    sess.last_ticket_id = esc.ticket_id;

    const extras = [
      esc.rti_application ? 'RTI Act 2005 application' : null,
      esc.public_alert ? 'Public/Media alert' : null
    ].filter(Boolean);

    const reply =
      lang === 'hi-IN'
        ? `टिकट ${esc.ticket_id} स्टेज ${esc.previous_stage} → स्टेज ${esc.escalation_stage} (${esc.escalation_stage_name}) पर एस्केलेट होकर आउटबॉक्स में दर्ज हो गया है → ${esc.escalation_target}${extras.length ? ` (शामिल: ${extras.join(' + ')})` : ''}।`
        : `Escalated ${esc.ticket_id} from Stage ${esc.previous_stage} → Stage ${esc.escalation_stage} (${esc.escalation_stage_name}) to ${esc.escalation_target}. Dispatched ${esc.outbox_entries.length} outbox item(s)${extras.length ? ` including ${extras.join(' + ')}` : ''}.`;

    pushHistory(sess, 'assistant', reply);
    return {
      session_id: sess.session_id,
      mode: 'TASK',
      step: 'completed',
      action_taken: 'escalate_ticket',
      language_code: lang,
      reply,
      quick_replies: buildDefaultQuickReplies(sess, 'escalate_ticket'),
      slots: { issue_text: sess.issue_text, location: sess.location, last_ticket_id: sess.last_ticket_id },
      submitted: true,
      escalation: esc,
      llm_calls: llmCalls + escLlmCalls
    };
  }

  if (plan.action === 'lookup_asset_history') {
    const assets = executeAssetLookup({
      query: args.query || userText,
      location: args.location || '',
      department: args.department || '',
      hotspotOnly: Boolean(args.hotspot_only)
    });
    if (assets.length === 1) sess.last_asset_id = assets[0].asset_id;
    const reply = summarizeAssetsText(assets, lang);
    pushHistory(sess, 'assistant', reply);
    return {
      session_id: sess.session_id,
      mode: 'TASK',
      step: 'ready',
      action_taken: 'lookup_asset_history',
      language_code: lang,
      reply,
      quick_replies: buildDefaultQuickReplies(sess, 'lookup_asset_history'),
      data: { type: 'assets', items: assets },
      submitted: false,
      llm_calls: llmCalls
    };
  }

  if (plan.action === 'list_complaints') {
    let items = args.ticket_id
      ? [getComplaintById(args.ticket_id)].filter(Boolean)
      : listComplaints({
          priority: args.priority || undefined,
          department: args.department || undefined,
          status: args.status || undefined
        }).slice(0, 6);

    const reply = items.length
      ? `Found ${items.length} complaint record(s) in live store: ${items.map((c) => `${c.ticket_id} (${c.department_id}, ${c.priority_level}, S${c.escalation_stage}, traffic=${c.traffic_count})`).join('; ')}.`
      : 'No complaints match that filter yet in data/complaints.json. Tell me an issue + location to file one live.';
    pushHistory(sess, 'assistant', reply);
    return {
      session_id: sess.session_id,
      mode: 'TASK',
      step: 'ready',
      action_taken: 'list_complaints',
      language_code: lang,
      reply,
      quick_replies: buildDefaultQuickReplies(sess),
      data: { type: 'complaints', items },
      submitted: false,
      llm_calls: llmCalls
    };
  }

  if (plan.action === 'check_outbox') {
    const items = listOutbox({ ticket_id: args.ticket_id || undefined }).slice(0, 8);
    const reply = items.length
      ? `Live outbox has ${items.length} recent dispatch(es): ${items.slice(0, 4).map((e) => `${e.ticket_id} S${e.stage} [${e.type}] → ${e.recipient_name || e.recipient_email}`).join('; ')}.`
      : 'Outbox is currently empty (data/outbox.json). Filing or escalating a complaint dispatches notices here immediately.';
    pushHistory(sess, 'assistant', reply);
    return {
      session_id: sess.session_id,
      mode: 'TASK',
      step: 'ready',
      action_taken: 'check_outbox',
      language_code: lang,
      reply,
      quick_replies: buildDefaultQuickReplies(sess),
      data: { type: 'outbox', items },
      submitted: false,
      llm_calls: llmCalls
    };
  }

  if (plan.action === 'scan_nearby_signals') {
    const targetLoc = String(args.location || 'Kolkata').trim();
    const scanRes = await scanGoogleNewsSignals({
      location: targetLoc,
      queries: ['waterlogging OR "lake overflow"', 'pothole OR "power cut" OR streetlight'],
      limitPerQuery: 4,
      boostClusters: true,
      routingRules
    });
    const reply = `Scanned live Google News RSS for "${targetLoc}" with 0 LLM tokens: fetched ${scanRes.fetched_count}, verified & saved ${scanRes.accepted_count}, skipped ${scanRes.duplicate_count} duplicate(s), rejected ${scanRes.rejected_count} noise/irrelevant item(s), boosted ${scanRes.boosted_clusters.length} cluster(s).`;
    pushHistory(sess, 'assistant', reply);
    return {
      session_id: sess.session_id,
      mode: 'TASK',
      step: 'ready',
      action_taken: 'scan_nearby_signals',
      language_code: lang,
      reply,
      quick_replies: ['Show verified signals', 'List open complaints', 'Show repeat-failure hotspots'],
      data: { type: 'signal_scan', result: scanRes },
      submitted: false,
      llm_calls: llmCalls
    };
  }

  if (plan.action === 'ingest_signal_post') {
    const postText = String(args.text || userText).trim();
    const loc = String(args.location || sess.location || tryExtractLocationFromText(postText) || 'Station Road').trim();
    const ingRes = ingestCommunitySignals({
      text: postText,
      location: loc,
      city: 'Kolkata',
      source_type: 'community_post',
      boostClusters: true,
      routingRules
    });
    const reply =
      ingRes.accepted_count > 0
        ? `VERIFIED (0 LLM tokens): Saved exact headline quote & mapped to ${ingRes.added[0].department_id} (${ingRes.added[0].matched_keywords.join(', ')})${ingRes.boosted_clusters.length ? ` and boosted cluster ${ingRes.boosted_clusters[0].cluster_id}` : ''}.`
        : ingRes.duplicate_count > 0
          ? 'Duplicate signal — already recorded in data/signals.json.'
          : `REJECTED (0 LLM tokens, ${ingRes.rejected[0]?.rejected_layer}): ${ingRes.rejected[0]?.reason}`;
    pushHistory(sess, 'assistant', reply);
    return {
      session_id: sess.session_id,
      mode: 'TASK',
      step: 'ready',
      action_taken: 'ingest_signal_post',
      language_code: lang,
      reply,
      quick_replies: ['Scan Kolkata news signals', 'Show verified signals', 'Show repeat-failure hotspots'],
      data: { type: 'signal_ingest', result: ingRes },
      submitted: false,
      llm_calls: llmCalls
    };
  }

  if (plan.action === 'list_signals') {
    const items = listSignals({}).slice(0, 8);
    const reply = items.length
      ? `Showing ${items.length} verified grounded signal(s) from data/signals.json (all verified with 0 LLM tokens).`
      : 'No verified civic signals stored yet. Ask me to "Scan Kolkata news signals" to fetch live RSS items.';
    pushHistory(sess, 'assistant', reply);
    return {
      session_id: sess.session_id,
      mode: 'TASK',
      step: 'ready',
      action_taken: 'list_signals',
      language_code: lang,
      reply,
      quick_replies: ['Scan Kolkata news signals', 'Show repeat-failure hotspots'],
      data: { type: 'signals', items },
      submitted: false,
      llm_calls: llmCalls
    };
  }

  // Grounded answer fallback
  const answerReply =
    plan.reply ||
    'I’m wired into live civic assets, contractor spend records, traffic clusters, Google News RSS, outbox dispatch, and RTI escalation. Ask me to act on any of them!';
  pushHistory(sess, 'assistant', answerReply);
  return {
    session_id: sess.session_id,
    step: 'ready',
    action_taken: 'answer',
    language_code: lang,
    reply: answerReply,
    quick_replies: buildDefaultQuickReplies(sess),
    slots: { issue_text: sess.issue_text, location: sess.location, last_ticket_id: sess.last_ticket_id },
    submitted: false,
    llm_calls: llmCalls
  };
}

module.exports = {
  classifyTurnMode,
  detectLanguageFromText,
  resolveSessionLanguage,
  getOrCreateSession,
  tryExtractLocationFromText,
  handleChatTurn
};
