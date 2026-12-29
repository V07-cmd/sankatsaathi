'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { lookupAsset } = require('./assets');
const { readComplaints, findMatchingCluster, boostClusterWithSignal } = require('./clustering');

const SIGNALS_PATH = process.env.VERCEL
  ? path.join('/tmp', 'sankatsaathi', 'data', 'signals.json')
  : path.join(__dirname, '..', 'data', 'signals.json');

// Layer 1: Pre-coded ad / spam / promo / irrelevant blocklist (zero tokens)
const SPAM_BLOCKLIST_PATTERNS = [
  { key: 'apparel_ad', regex: /\b(underwear|underwears|innerwear|lingerie|briefs|boxers|vests|tight and bright|t-shirt|jeans|kurti|saree|footwear|sneakers)\b/i },
  { key: 'brand_ad', regex: /\b(rupa|jockey|lux cozi|amul macho|dollar bigboss|amazon|flipkart|myntra|meesho|ajio|swiggy|zomato)\b/i },
  { key: 'promo_cta', regex: /\b(buy now|shop now|order now|limited offer|flash sale|mega sale|discount|cashback|coupon|promo code|free delivery|flat \d+%|%\s*off|use code|click here|subscribe now|sponsored|advertisement|advertorial|paid promotion|brand post)\b/i },
  { key: 'price_promo', regex: /(₹|rs\.?|inr)\s*\d+\s*(only|off|cashback)/i },
  { key: 'entertainment_noise', regex: /\b(box office|movie review|trailer|web series|celebrity|bollywood|tollywood|ipl score|cricket match|dream11|fantasy league|horoscope|zodiac|astrology)\b/i },
  { key: 'spam_finance', regex: /\b(instant loan|personal loan|crypto|bitcoin|casino|betting|rummy|jackpot|earn money|work from home|lottery)\b/i },
  { key: 'jobs_promo', regex: /\b(we are hiring|job opening|apply now|walk-in interview|salary package)\b/i }
];

const LOCATION_STOPWORDS = new Set([
  'near', 'opp', 'opposite', 'road', 'rd', 'street', 'st', 'lane', 'gali', 'cross',
  'area', 'city', 'town', 'india', 'in', 'at', 'of', 'the', 'and', 'for', 'to',
  'by', 'from', 'ward', 'block', 'sector', 'phase', 'new', 'old', 'main', 'gate',
  'station', 'metro', 'bus', 'stop', 'chowk', 'junction', 'crossing'
]);

// Extra strict civic event phrases (extends routing_rules.json safely without guessing)
// Too-generic single words from routing_rules.json that appear in normal addresses/news (e.g., "Station Road", "Park Street")
const GENERIC_NON_ISSUE_TERMS = new Set([
  'road', 'roads', 'sadak', 'rasta', 'lane', 'gali', 'ward', 'park', 'police',
  'crossing', 'intersection', 'chowk', 'junction', 'bus stop', 'auto stand',
  'construction', 'municipality', 'municipal', 'panchayat', 'corporation',
  'pwd', 'nh', 'track', 'meter', 'tap', 'tar', 'bin', 'wire', 'wires', 'cable',
  'pole', 'rice', 'wheat', 'sugar', 'atta', 'chawal', 'gehu', 'current',
  'phase', 'horn', 'dead', 'branch', 'parked', 'school', 'hospital', 'traffic',
  'signal', 'signals', 'water', 'paani', 'pani', 'subsidy', 'dealer', 'ration'
]);

const EXTRA_CIVIC_KEYWORDS = {
  municipal: [
    'lake overflow', 'lake overflowed', 'overflowing lake', 'waterlogged', 'waterlogged street',
    'flooded road', 'drain overflow', 'sewer overflow', 'garbage pile', 'burst pipe',
    'water shortage', 'dirty drinking water', 'streetlight dead', 'streetlights off',
    'street lights not working', 'dark street'
  ],
  electricity: [
    'power outage', 'power failure', 'blackout', 'transformer fire', 'transformer blast',
    'live wire fallen', 'electric shock hazard', 'load shedding', 'no electricity'
  ],
  pwd: [
    'road cave-in', 'road caved in', 'road collapse', 'deep pothole', 'damaged bridge',
    'broken divider', 'washed out road', 'manhole open', 'open manhole', 'sinkhole'
  ],
  traffic: [
    'traffic jam', 'massive gridlock', 'signal malfunction', 'traffic signal dead',
    'traffic light broken', 'ambulance stuck', 'lane blocked', 'pile-up', 'roadblock'
  ],
  ration_pds: [
    'ration fraud', 'underweight ration', 'fps closed', 'fair price shop closed',
    'ration shop closed', 'pds scam', 'rotten rice', 'denied ration'
  ]
};

const DEFAULT_RSS_QUERIES = [
  'waterlogging OR "lake overflow" OR drain',
  'streetlight OR "water leak" OR garbage',
  'pothole OR "road cave-in" OR PWD',
  '"power cut" OR transformer OR "live wire"',
  '"traffic jam" OR "traffic signal"',
  'ration OR "fair price shop" OR PDS'
];

function ensureSignalsFile() {
  const dir = path.dirname(SIGNALS_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(SIGNALS_PATH)) fs.writeFileSync(SIGNALS_PATH, '[]\n', 'utf8');
}

function readSignals() {
  ensureSignalsFile();
  try {
    const raw = fs.readFileSync(SIGNALS_PATH, 'utf8').trim();
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeSignals(signals) {
  ensureSignalsFile();
  fs.writeFileSync(SIGNALS_PATH, JSON.stringify(signals, null, 2) + '\n', 'utf8');
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesKeywordStrict(textLower, keyword) {
  const kw = String(keyword || '').trim().toLowerCase();
  if (!kw || kw.length < 2) return false;
  // ASCII words use word boundaries to prevent substring hallucinations (e.g., "bin" in "combined")
  if (/^[\x00-\x7F]+$/.test(kw)) {
    const pattern = kw.includes(' ')
      ? new RegExp(`\\b${kw.split(/\s+/).map(escapeRegExp).join('\\s+')}\\b`, 'i')
      : new RegExp(`\\b${escapeRegExp(kw)}\\b`, 'i');
    return pattern.test(textLower);
  }
  // Devanagari / Bengali scripts use direct substring match
  return textLower.includes(kw);
}

function extractLocationTerms(location = '', city = '') {
  const inputs = [String(location || '').trim(), String(city || '').trim()].filter(Boolean);
  if (inputs.length === 0) return [];

  const terms = new Set();
  for (const raw of inputs) {
    const parts = raw
      .split(/[,;/|\-–—()]+/)
      .map((part) => part.trim())
      .filter(Boolean);

    for (const part of parts) {
      const lower = part.toLowerCase();
      // Always preserve meaningful multi-word locality phrases (e.g., "station road", "mg road")
      if (lower.length >= 3 && (lower.includes(' ') || !LOCATION_STOPWORDS.has(lower))) {
        terms.add(lower);
      }
      for (const word of lower.split(/\s+/)) {
        const cleaned = word.replace(/[^a-z0-9\u0900-\u09FF]+/gi, '');
        if (cleaned.length >= 3 && !LOCATION_STOPWORDS.has(cleaned)) {
          terms.add(cleaned);
        }
      }
    }
  }
  return Array.from(terms);
}

function checkSpamBlocklist(text) {
  const src = String(text || '');
  for (const entry of SPAM_BLOCKLIST_PATTERNS) {
    const match = src.match(entry.regex);
    if (match) {
      return {
        blocked: true,
        rule: entry.key,
        matched_term: match[0]
      };
    }
  }
  return { blocked: false, rule: null, matched_term: null };
}

function findCivicKeywordMatches(text, routingRules) {
  const lower = String(text || '').toLowerCase();
  const departments = routingRules?.departments || [];

  let bestDept = null;
  let bestScore = 0;
  let bestMatched = [];

  for (const dept of departments) {
    const pool = new Set([
      ...(dept.keywords || []),
      ...(dept.high_urgency_keywords || []),
      ...(EXTRA_CIVIC_KEYWORDS[dept.id] || [])
    ]);

    const matched = [];
    let score = 0;
    for (const kw of pool) {
      if (GENERIC_NON_ISSUE_TERMS.has(String(kw || '').trim().toLowerCase())) continue;
      if (matchesKeywordStrict(lower, kw)) {
        matched.push(kw);
        score += kw.includes(' ') ? 3 : 2;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      bestDept = dept;
      bestMatched = matched;
    }
  }

  // Deduplicate case-insensitively
  const uniqueMatched = [];
  const seen = new Set();
  for (const kw of bestMatched) {
    const k = kw.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      uniqueMatched.push(kw);
    }
  }

  return {
    department: bestDept,
    matched_keywords: uniqueMatched.slice(0, 8),
    score: bestScore
  };
}

function computeSignalId(evidenceQuote, location) {
  const normalized = `${String(evidenceQuote || '').toLowerCase().replace(/\s+/g, ' ').trim()}|${String(location || '').toLowerCase().trim()}`;
  return `SIG-${crypto.createHash('sha1').update(normalized).digest('hex').slice(0, 12).toUpperCase()}`;
}

/**
 * Strict 3-layer zero-token anti-hallucination filter.
 * Layer 1: Ad / spam / promo blocklist rejection
 * Layer 2: Mandatory BOTH location/locality match AND strict civic keyword match
 * Layer 3: Grounded evidence extraction (exact headline/snippet, source URL, matched keywords, department_id)
 */
function evaluateSignalCandidate({
  title = '',
  snippet = '',
  text = '',
  location = '',
  city = '',
  source_url = null,
  source_type = 'community_post',
  published_at = null,
  routingRules
}) {
  const primaryText = String(title || text || snippet || '').trim();
  const fullText = [title, snippet, text].filter(Boolean).join(' ').trim();

  if (!fullText || fullText.length < 10) {
    return {
      accepted: false,
      rejected_layer: 'layer1_empty_or_short',
      reason: 'Text too short to be a verifiable civic signal.',
      evidence_preview: primaryText.slice(0, 120),
      llm_calls: 0
    };
  }

  // LAYER 1: Blocklist ads, spam, promos, irrelevant commercial noise
  const spamCheck = checkSpamBlocklist(fullText);
  if (spamCheck.blocked) {
    return {
      accepted: false,
      rejected_layer: 'layer1_blocklist',
      reason: `Rejected by anti-spam blocklist (${spamCheck.rule}: "${spamCheck.matched_term}")`,
      evidence_preview: primaryText.slice(0, 120),
      llm_calls: 0
    };
  }

  // LAYER 2A: Require location/locality match
  const locationTerms = extractLocationTerms(location, city);
  if (locationTerms.length === 0) {
    return {
      accepted: false,
      rejected_layer: 'layer2_missing_location_filter',
      reason: 'Target location or city is required for grounded verification.',
      evidence_preview: primaryText.slice(0, 120),
      llm_calls: 0
    };
  }

  const matchedLocationTerms = locationTerms.filter((term) => matchesKeywordStrict(fullText.toLowerCase(), term));
  if (matchedLocationTerms.length === 0) {
    return {
      accepted: false,
      rejected_layer: 'layer2_location_mismatch',
      reason: `No match for target location terms (${locationTerms.slice(0, 4).join(', ')}).`,
      evidence_preview: primaryText.slice(0, 120),
      llm_calls: 0
    };
  }

  // LAYER 2B: Require strict civic keyword match from routing_rules.json (+ strict civic phrases)
  const civicMatch = findCivicKeywordMatches(fullText, routingRules);
  if (!civicMatch.department || civicMatch.matched_keywords.length === 0) {
    return {
      accepted: false,
      rejected_layer: 'layer2_no_civic_keyword',
      reason: 'No strict civic keyword match from routing_rules.json.',
      evidence_preview: primaryText.slice(0, 120),
      llm_calls: 0
    };
  }

  // LAYER 3: Save grounded evidence record (zero paraphrasing, zero LLM calls)
  const evidenceQuote = primaryText.slice(0, 280);
  const resolvedLocation = String(location || city).trim();
  const signalId = computeSignalId(evidenceQuote, resolvedLocation);

  const assetLookup = lookupAsset({
    departmentId: civicMatch.department.id,
    text: fullText,
    location: resolvedLocation
  });

  const signal = {
    signal_id: signalId,
    source_type,
    location: resolvedLocation,
    city: city ? String(city).trim() : null,
    ward: assetLookup.asset?.ward || null,
    asset_id: assetLookup.match_method !== 'department_default' ? assetLookup.asset?.asset_id || null : null,
    department_id: civicMatch.department.id,
    department_name: civicMatch.department.short_name || civicMatch.department.name,
    matched_keywords: civicMatch.matched_keywords,
    matched_location_terms: matchedLocationTerms,
    evidence_quote: evidenceQuote,
    source_url: source_url ? String(source_url).trim() : null,
    published_at: published_at || null,
    ingested_at: new Date().toISOString(),
    verification_status: 'verified_deterministic',
    llm_calls: 0
  };

  return {
    accepted: true,
    signal,
    llm_calls: 0
  };
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTag(block, tagName) {
  const re = new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const m = block.match(re);
  return m ? decodeXmlEntities(m[1]) : '';
}

function parseGoogleNewsRss(xmlText) {
  const items = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRegex.exec(String(xmlText || ''))) !== null) {
    const block = match[1];
    const title = extractTag(block, 'title');
    const link = extractTag(block, 'link');
    const pubDate = extractTag(block, 'pubDate');
    const description = extractTag(block, 'description');
    if (title || description) {
      items.push({
        title,
        snippet: description,
        source_url: link || null,
        published_at: pubDate || null
      });
    }
  }
  return items;
}

function persistAndBoostSignals(evaluatedResults, { boostClusters = true } = {}) {
  const existing = readSignals();
  const seenIds = new Set(existing.map((s) => s.signal_id));
  const seenQuotes = new Set(existing.map((s) => String(s.evidence_quote || '').toLowerCase().trim()));

  const added = [];
  const duplicates = [];
  const rejected = [];
  const boostedTickets = [];

  for (const res of evaluatedResults) {
    if (!res.accepted) {
      rejected.push(res);
      continue;
    }

    const sig = res.signal;
    const normQuote = sig.evidence_quote.toLowerCase().trim();
    if (seenIds.has(sig.signal_id) || seenQuotes.has(normQuote)) {
      duplicates.push({
        signal_id: sig.signal_id,
        evidence_quote: sig.evidence_quote,
        reason: 'duplicate_signal'
      });
      continue;
    }

    seenIds.add(sig.signal_id);
    seenQuotes.add(normQuote);

    if (boostClusters) {
      const complaints = readComplaints();
      const clusterMatch = findMatchingCluster(complaints, {
        departmentId: sig.department_id,
        assetId: sig.asset_id,
        locality: sig.location,
        ward: sig.ward
      });
      if (clusterMatch.cluster_root) {
        const updated = boostClusterWithSignal(clusterMatch.cluster_root.cluster_id, sig.signal_id);
        if (updated) {
          sig.boosted_cluster_id = clusterMatch.cluster_root.cluster_id;
          boostedTickets.push({
            cluster_id: clusterMatch.cluster_root.cluster_id,
            signal_id: sig.signal_id,
            new_traffic_count: updated.traffic_count,
            new_external_signal_count: updated.external_signal_count,
            priority_level: updated.priority_level
          });
        }
      }
    }

    existing.push(sig);
    added.push(sig);
  }

  if (added.length > 0) {
    writeSignals(existing);
  }

  return {
    added,
    duplicates,
    rejected,
    boosted_clusters: boostedTickets,
    llm_calls: 0
  };
}

/**
 * Scan Google News RSS for nearby civic issues, apply 3-layer zero-token filter, dedupe & boost clusters.
 */
async function scanGoogleNewsSignals({
  location = '',
  city = '',
  queries = null,
  limitPerQuery = 8,
  boostClusters = true,
  routingRules
}) {
  const targetPlace = String(location || city).trim();
  if (!targetPlace) {
    const err = new Error('location or city is required for /api/signals/scan.');
    err.statusCode = 400;
    throw err;
  }

  const activeQueries = Array.isArray(queries) && queries.length > 0 ? queries : DEFAULT_RSS_QUERIES;
  const fetchedItems = [];
  const fetchErrors = [];

  for (const q of activeQueries) {
    const fullQuery = `${targetPlace} (${q})`;
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(fullQuery)}&hl=en-IN&gl=IN&ceid=IN:en`;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 7000);
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': 'SankatSaathi-SignalScanner/1.0' }
      });
      clearTimeout(timeout);

      if (!response.ok) {
        fetchErrors.push({ query: q, status: response.status });
        continue;
      }

      const xml = await response.text();
      const items = parseGoogleNewsRss(xml).slice(0, Math.max(1, Number(limitPerQuery) || 8));
      fetchedItems.push(...items);
    } catch (err) {
      fetchErrors.push({ query: q, error: err.message });
    }
  }

  const evaluated = fetchedItems.map((item) =>
    evaluateSignalCandidate({
      title: item.title,
      snippet: item.snippet,
      location: targetPlace,
      city: city || targetPlace,
      source_url: item.source_url,
      source_type: 'google_news_rss',
      published_at: item.published_at,
      routingRules
    })
  );

  const summary = persistAndBoostSignals(evaluated, { boostClusters });
  return {
    target_location: targetPlace,
    queries_run: activeQueries.length,
    fetched_count: fetchedItems.length,
    fetch_errors: fetchErrors,
    accepted_count: summary.added.length,
    duplicate_count: summary.duplicates.length,
    rejected_count: summary.rejected.length,
    llm_calls: 0,
    ...summary
  };
}

/**
 * Safely ingest community/Facebook post text(s) through the exact same 3-layer zero-token filter.
 */
function ingestCommunitySignals({
  text = '',
  posts = null,
  location = '',
  city = '',
  source_url = null,
  source_type = 'community_post',
  boostClusters = true,
  routingRules
}) {
  const candidates = [];

  if (Array.isArray(posts) && posts.length > 0) {
    for (const p of posts) {
      if (typeof p === 'string') {
        candidates.push({ text: p, source_url, source_type });
      } else if (p && typeof p === 'object') {
        candidates.push({
          title: p.title || '',
          snippet: p.snippet || '',
          text: p.text || p.body || '',
          location: p.location || location,
          city: p.city || city,
          source_url: p.source_url || p.url || source_url,
          source_type: p.source_type || source_type,
          published_at: p.published_at || null
        });
      }
    }
  } else if (String(text || '').trim()) {
    candidates.push({
      text: String(text).trim(),
      location,
      city,
      source_url,
      source_type
    });
  }

  if (candidates.length === 0) {
    const err = new Error('Provide either "text" or a non-empty "posts" array to ingest.');
    err.statusCode = 400;
    throw err;
  }

  const evaluated = candidates.map((c) =>
    evaluateSignalCandidate({
      title: c.title || '',
      snippet: c.snippet || '',
      text: c.text || '',
      location: c.location || location,
      city: c.city || city,
      source_url: c.source_url || null,
      source_type: c.source_type || source_type,
      published_at: c.published_at || null,
      routingRules
    })
  );

  const summary = persistAndBoostSignals(evaluated, { boostClusters });
  return {
    submitted_count: candidates.length,
    accepted_count: summary.added.length,
    duplicate_count: summary.duplicates.length,
    rejected_count: summary.rejected.length,
    llm_calls: 0,
    ...summary
  };
}

function listSignals(filters = {}) {
  let list = readSignals();
  if (filters.department) {
    const d = String(filters.department).trim().toLowerCase();
    list = list.filter((s) => String(s.department_id || '').toLowerCase() === d);
  }
  if (filters.location) {
    const loc = String(filters.location).trim().toLowerCase();
    list = list.filter(
      (s) =>
        String(s.location || '').toLowerCase().includes(loc) ||
        String(s.city || '').toLowerCase().includes(loc) ||
        String(s.ward || '').toLowerCase().includes(loc)
    );
  }
  if (filters.source_type) {
    const st = String(filters.source_type).trim().toLowerCase();
    list = list.filter((s) => String(s.source_type || '').toLowerCase() === st);
  }

  return list.sort((a, b) => String(b.ingested_at || '').localeCompare(String(a.ingested_at || '')));
}

module.exports = {
  SIGNALS_PATH,
  DEFAULT_RSS_QUERIES,
  readSignals,
  writeSignals,
  evaluateSignalCandidate,
  parseGoogleNewsRss,
  scanGoogleNewsSignals,
  ingestCommunitySignals,
  listSignals
};
