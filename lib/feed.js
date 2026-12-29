'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readComplaints, classifyDepartment } = require('./clustering');
const { readSignals } = require('./signals');

const FEED_STATE_PATH = process.env.VERCEL
  ? path.join('/tmp', 'sankatsaathi', 'data', 'feed_state.json')
  : path.join(__dirname, '..', 'data', 'feed_state.json');

const QUICK_SPAM_RE = /\b(underwear|underwears|innerwear|rupa|jockey|flat \d+%|%\s*off|buy now|shop now|casino|betting|instant loan|crypto|airdrop|sponsored)\b/i;

function ensureStateFile() {
  const dir = path.dirname(FEED_STATE_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(FEED_STATE_PATH)) {
    fs.writeFileSync(FEED_STATE_PATH, JSON.stringify({ votes: {}, comments: {}, posts: [] }, null, 2) + '\n', 'utf8');
  }
}

function readState() {
  ensureStateFile();
  try {
    const raw = JSON.parse(fs.readFileSync(FEED_STATE_PATH, 'utf8'));
    return {
      votes: raw && typeof raw.votes === 'object' && raw.votes ? raw.votes : {},
      comments: raw && typeof raw.comments === 'object' && raw.comments ? raw.comments : {},
      posts: Array.isArray(raw?.posts) ? raw.posts : []
    };
  } catch {
    return { votes: {}, comments: {}, posts: [] };
  }
}

function writeState(state) {
  ensureStateFile();
  fs.writeFileSync(FEED_STATE_PATH, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

function recencyBonus(isoDate) {
  const ts = Date.parse(isoDate || '');
  if (!Number.isFinite(ts)) return 0;
  const ageHrs = Math.max(0, (Date.now() - ts) / 3600000);
  if (ageHrs <= 6) return 6;
  if (ageHrs <= 24) return 3;
  if (ageHrs <= 72) return 1;
  return 0;
}

/**
 * Zero-token Reddit-style feed aggregator across complaints, verified signals, and community posts.
 */
function buildFeed({ sort = 'hot', community = 'all' } = {}) {
  const state = readState();
  const complaints = readComplaints();
  const signals = readSignals();

  const items = [];

  for (const c of complaints) {
    const id = c.ticket_id;
    const baseScore = Math.max(1, Number(c.traffic_count) || 1);
    const votes = baseScore + (Number(state.votes[id]) || 0);
    const comments = Array.isArray(state.comments[id]) ? state.comments[id] : [];
    const critBoost = c.priority_level === 'CRITICAL' ? 10 : c.priority_level === 'HIGH' ? 5 : 0;

    items.push({
      id,
      kind: 'complaint',
      community: `c/${c.department_id || 'municipal'}`,
      department_id: c.department_id || 'municipal',
      author: 'u/citizen',
      title: c.subject || `${c.department_id} issue at ${c.locality || c.location}`,
      body: [c.raw_text, c.transcript].filter(Boolean).join(' ').slice(0, 320),
      location: c.locality || c.location || 'Unspecified',
      ward: c.ward || null,
      asset_id: c.asset_id || null,
      tags: [
        c.priority_level || 'LOW',
        `S${c.escalation_stage || 1}`,
        `${c.traffic_count || 1} report${(c.traffic_count || 1) === 1 ? '' : 's'}`
      ],
      status: c.status || 'Submitted',
      escalation_stage: Number(c.escalation_stage) || 1,
      traffic_count: Number(c.traffic_count) || 1,
      source_url: null,
      created_at: c.created_at || new Date(0).toISOString(),
      votes,
      hot_score: votes * 2 + (Number(c.traffic_count) || 1) * 3 + critBoost + recencyBonus(c.created_at),
      comment_count: comments.length,
      comments
    });
  }

  for (const s of signals) {
    const id = s.signal_id;
    const votes = 1 + (Number(state.votes[id]) || 0);
    const comments = Array.isArray(state.comments[id]) ? state.comments[id] : [];

    items.push({
      id,
      kind: 'signal',
      community: `c/${s.department_id || 'municipal'}`,
      department_id: s.department_id || 'municipal',
      author: s.source_type === 'google_news_rss' ? 'u/news-rss' : 'u/community-signal',
      title: s.evidence_quote || 'Verified civic signal',
      body: `Matched: ${(s.matched_keywords || []).join(', ') || 'civic'} · Verified with 0 LLM tokens.`,
      location: s.location || s.city || 'Nearby',
      ward: s.ward || null,
      asset_id: s.asset_id || null,
      tags: ['VERIFIED', '0-TOKEN', s.source_type === 'google_news_rss' ? 'RSS' : 'POST'],
      status: 'Verified',
      escalation_stage: null,
      traffic_count: 1,
      source_url: s.source_url || null,
      created_at: s.ingested_at || s.published_at || new Date(0).toISOString(),
      votes,
      hot_score: votes * 2 + 2 + recencyBonus(s.ingested_at),
      comment_count: comments.length,
      comments
    });
  }

  for (const p of state.posts) {
    const id = p.id;
    const votes = 1 + (Number(state.votes[id]) || 0);
    const comments = Array.isArray(state.comments[id]) ? state.comments[id] : [];

    items.push({
      id,
      kind: 'post',
      community: `c/${p.department_id || 'general'}`,
      department_id: p.department_id || 'general',
      author: p.author || 'u/neighbor',
      title: p.title,
      body: p.body || '',
      location: p.location || '',
      ward: null,
      asset_id: null,
      tags: ['LOCAL POST'],
      status: 'Open',
      escalation_stage: null,
      traffic_count: 1,
      source_url: null,
      created_at: p.created_at,
      votes,
      hot_score: votes * 2 + recencyBonus(p.created_at),
      comment_count: comments.length,
      comments
    });
  }

  const commFilter = String(community || 'all').trim().toLowerCase().replace(/^c\//, '');
  let filtered = items;
  if (commFilter && commFilter !== 'all') {
    if (commFilter === 'signals') {
      filtered = items.filter((i) => i.kind === 'signal');
    } else if (commFilter === 'complaints') {
      filtered = items.filter((i) => i.kind === 'complaint');
    } else {
      filtered = items.filter((i) => String(i.department_id || '').toLowerCase() === commFilter);
    }
  }

  const mode = String(sort || 'hot').toLowerCase();
  if (mode === 'new') {
    filtered.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  } else if (mode === 'top') {
    filtered.sort((a, b) => b.votes - a.votes || String(b.created_at).localeCompare(String(a.created_at)));
  } else {
    filtered.sort((a, b) => b.hot_score - a.hot_score || String(b.created_at).localeCompare(String(a.created_at)));
  }

  return {
    count: filtered.length,
    sort: mode,
    community: commFilter || 'all',
    llm_calls: 0,
    posts: filtered
  };
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SAFE_IMAGE_RE = /^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/i;
const MAX_FEED_POSTS = 200;

function isSafeKey(id) {
  return Boolean(id) && id.length <= 80 && !FORBIDDEN_KEYS.has(id);
}

function voteFeedItem(itemId, delta = 1) {
  const id = String(itemId || '').trim();
  if (!isSafeKey(id)) {
    const err = new Error('Valid feed item id is required.');
    err.statusCode = 400;
    throw err;
  }
  const step = Number(delta) < 0 ? -1 : 1;
  const state = readState();
  const prev = Object.prototype.hasOwnProperty.call(state.votes, id) ? (Number(state.votes[id]) || 0) : 0;
  state.votes[id] = prev + step;
  writeState(state);
  return { id, vote_delta: state.votes[id], llm_calls: 0 };
}

function addFeedComment(itemId, { author = 'u/citizen', text = '' } = {}) {
  const id = String(itemId || '').trim();
  const cleanText = String(text || '').trim().slice(0, 500);
  if (!isSafeKey(id) || !cleanText) {
    const err = new Error('Both valid item id and non-empty comment text are required.');
    err.statusCode = 400;
    throw err;
  }
  if (QUICK_SPAM_RE.test(cleanText)) {
    const err = new Error('Comment rejected by zero-token spam filter.');
    err.statusCode = 400;
    throw err;
  }

  const state = readState();
  if (!Object.prototype.hasOwnProperty.call(state.comments, id) || !Array.isArray(state.comments[id])) {
    state.comments[id] = [];
  }
  const comment = {
    comment_id: `CMT-${crypto.randomInt(10000, 99999)}`,
    author: String(author || 'u/citizen').trim().slice(0, 32),
    text: cleanText,
    created_at: new Date().toISOString()
  };
  state.comments[id].push(comment);
  if (state.comments[id].length > 100) state.comments[id] = state.comments[id].slice(-100);
  writeState(state);
  return { id, comment, comment_count: state.comments[id].length, llm_calls: 0 };
}

function createFeedPost({ title = '', body = '', location = '', department = 'auto', author = 'u/citizen', image_data_url = null } = {}, routingRules) {
  const cleanTitle = String(title || '').trim().slice(0, 180);
  const cleanBody = String(body || '').trim().slice(0, 600);
  const cleanLoc = String(location || '').trim().slice(0, 100);
  let cleanImage = null;
  if (typeof image_data_url === 'string' && image_data_url.trim()) {
    const candidate = image_data_url.trim();
    if (candidate.length <= 2_000_000 && SAFE_IMAGE_RE.test(candidate)) {
      cleanImage = candidate;
    }
  }

  if (!cleanTitle || cleanTitle.length < 5) {
    const err = new Error('Post title must be at least 5 characters.');
    err.statusCode = 400;
    throw err;
  }
  if (QUICK_SPAM_RE.test(`${cleanTitle} ${cleanBody}`)) {
    const err = new Error('Post rejected by zero-token spam/ad filter.');
    err.statusCode = 400;
    throw err;
  }

  let deptId = String(department || 'auto').trim().toLowerCase().replace(/^c\//, '');
  if (!deptId || deptId === 'auto') {
    deptId = routingRules
      ? classifyDepartment(`${cleanTitle} ${cleanBody} ${cleanLoc}`, routingRules).department.id
      : 'municipal';
  }

  const post = {
    id: `POST-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
    department_id: deptId,
    author: String(author || 'u/citizen').trim().slice(0, 32),
    title: cleanTitle,
    body: cleanBody,
    location: cleanLoc,
    image_data_url: cleanImage,
    created_at: new Date().toISOString()
  };

  const state = readState();
  state.posts.unshift(post);
  if (state.posts.length > MAX_FEED_POSTS) state.posts = state.posts.slice(0, MAX_FEED_POSTS);
  writeState(state);
  return { ok: true, post, llm_calls: 0 };
}

module.exports = {
  FEED_STATE_PATH,
  buildFeed,
  voteFeedItem,
  addFeedComment,
  createFeedPost
};
