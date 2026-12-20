'use strict';
/* Manulife Quiz server
 * Serves index.html + realtime game state (SSE push + 3s polling fallback).
 * Zero runtime deps except `qrcode` (used only to render the join-link QR).
 *
 * API
 *   GET  /                        -> learn.html (MIT self-study, the home app)
 *   GET  /learn                   -> learn.html (kept for old links)
 *   GET  /quiz                    -> index.html (live class quiz, a feature)
 *   GET  /dashboard               -> dashboard.html (trainer view)
 *   GET  /bank.json               -> question bank
 *   GET  /api/health              -> {ok, games}
 *   GET  /api/qr?data=<url>       -> image/svg+xml QR for that URL
 *   GET  /api/stream?pin&token    -> SSE state stream (role-filtered)
 *   GET  /api/state?pin&token     -> same payload, one shot (poll fallback)
 *   POST /api/host/new            -> {pin, token}          (host session)
 *   POST /api/join                {pin, name, token?}      -> {pin, token, name}
 *   POST /api/answer              {pin, token, c}          -> submit answer
 *   POST /api/action              {pin, token, action, ...}-> host controls
 *   POST /api/attempt             {name, examId, mode, ms, answers} -> graded attempt
 *   GET  /api/attempts            -> recent attempts (JSON)
 *   GET  /api/stats               -> aggregate learner analytics
 *   GET  /api/attempts.csv        -> attempts export
 *
 * Security rule: player payloads NEVER contain `correct` while phase=question.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const QRCode = require('qrcode');

const PORT = Number(process.env.QUIZ_PORT || process.env.PORT || 8002);
const QFILE = process.env.QUIZ_QUESTIONS || path.join(__dirname, 'questions.json');
const INDEX = path.join(__dirname, 'index.html');
const LEARN = path.join(__dirname, 'learn.html');
const DASH = path.join(__dirname, 'dashboard.html');
const BANK_FILE = process.env.QUIZ_BANK || path.join(__dirname, 'bank.json');
const DATA_DIR = process.env.QUIZ_DATA || path.join(__dirname, 'data');
const ATTEMPT_FILE = path.join(DATA_DIR, 'attempts.jsonl');
const MAX_PLAYERS = 100;
const MAX_ATTEMPTS = 5000;                // in-memory cap; the log keeps everything
const GAME_TTL_MS = 4 * 60 * 60 * 1000;   // idle games are swept after 4h
const MIN_DUR = 10, MAX_DUR = 90;
const STARTED_AT = Date.now();

const games = new Map();          // pin -> game
const conns = new Map();          // pin -> Set<{res}>
const held = new Map();           // pin -> Set<fn>  parked long-poll requests

const now = () => Date.now();
const tok = () => require('crypto').randomBytes(12).toString('hex');

/* ---------------------------------------------------------------- questions */
function loadQuestions() {
  const raw = JSON.parse(fs.readFileSync(QFILE, 'utf8'));
  const list = Array.isArray(raw) ? raw : raw.questions;
  if (!Array.isArray(list) || list.length === 0) throw new Error('questions.json has no questions');
  return list.map((q, i) => {
    if (!q || typeof q.q !== 'string' || !q.q.trim()) throw new Error('question ' + i + ': missing text');
    if (!Array.isArray(q.a) || q.a.length !== 4) throw new Error('question ' + i + ': needs exactly 4 options');
    const correct = q.correct;
    if (!Number.isInteger(correct) || correct < 0 || correct > 3) throw new Error('question ' + i + ': correct must be 0..3');
    return {
      q: q.q.trim(),
      qEn: (typeof q.qEn === 'string' && q.qEn.trim()) ? q.qEn.trim() : null,
      a: q.a.map(String),
      aEn: (Array.isArray(q.aEn) && q.aEn.length === 4) ? q.aEn.map(String) : null,
      correct,
      time: Number(q.time) > 0 ? Number(q.time) : 0
    };
  });
}

/* -------------------------------------------------------------------- game */
function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = a[i]; a[i] = a[j]; a[j] = tmp;
  }
  return a;
}

function normStem(s) {
  return String(s || '').trim()
    .replace(/^(?:câu\s*)?\d+\s*[.:)\-]\s*/i, '')
    .replace(/[đĐ]/g, 'd').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function normOpt(s) {
  return String(s || '').trim()
    .replace(/^[A-E]\s*[.:)\-]\s*/, '')
    .replace(/[đĐ]/g, 'd').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function dedupeBankQuestions(list) {
  const score = q => (Number.isInteger(q.correct) && q.correct >= 0 ? 100 : 0) +
    (typeof q.id === 'string' && q.id[0] === 'k' ? 20 : (typeof q.id === 'string' && q.id[0] === 'd' ? 10 : 0)) +
    (q.bai > 0 ? 5 : 0) + Math.min(4, (q.explain || '').length / 200);
  const best = new Map();
  for (const q of list) {
    if (!q || typeof q.q !== 'string' || !Array.isArray(q.a)) continue;
    const key = normStem(q.q) + '||' + q.a.map(normOpt).sort().join('|');
    const cur = best.get(key);
    if (!cur || score(q) > score(cur)) best.set(key, q);
  }
  return [...best.values()];
}

function selectBankQuestions(opts) {
  const bank = loadBank();
  if (!bank || !Array.isArray(bank.questions) || bank.questions.length === 0) {
    throw new Error('bank.json not available');
  }
  let pool = dedupeBankQuestions(bank.questions).filter(q =>
    q && typeof q.q === 'string' && q.q.trim() &&
    Array.isArray(q.a) && q.a.length === 4 &&
    Number.isInteger(q.correct) && q.correct >= 0 && q.correct <= 3
  );
  if (opts && opts.bai !== undefined && opts.bai !== null && opts.bai !== '' && opts.bai !== 'all') {
    const bNum = Number(opts.bai);
    if (Number.isInteger(bNum)) pool = pool.filter(q => q.bai === bNum);
  }
  if (opts && typeof opts.topic === 'string' && opts.topic && opts.topic !== 'all') {
    pool = pool.filter(q => q.topic === opts.topic);
  }
  if (pool.length === 0) throw new Error('no questions match filter');

  const official = shuffle(pool.filter(q => typeof q.id === 'string' && (q.id[0] === 'k' || q.id[0] === 'd')));
  const fallback = shuffle(pool.filter(q => !(typeof q.id === 'string' && (q.id[0] === 'k' || q.id[0] === 'd'))));
  const limit = Math.max(1, Math.min(50, Number(opts && opts.count) || 10));
  return official.concat(fallback).slice(0, limit).map(q => ({
    id: q.id || null,
    q: q.q.trim(),
    qEn: null,
    a: q.a.map(String),
    aEn: null,
    correct: q.correct,
    explain: (typeof q.explain === 'string' && q.explain.trim()) ? q.explain.trim() : null,
    src: (typeof q.src === 'string' && q.src.trim()) ? q.src.trim() : null,
    time: 0
  }));
}

function quizSourcesInfo() {
  let defaultCount = 0;
  try { defaultCount = loadQuestions().length; } catch (e) {}
  const bank = loadBank();
  if (!bank || !Array.isArray(bank.questions)) {
    return { ok: true, defaultCount, hasBank: false, totalBank: 0, buoiCounts: {}, topics: [] };
  }
  const unique = dedupeBankQuestions(bank.questions);
  const buoiCounts = {};
  const topicCounts = {};
  for (const q of unique) {
    const b = String(q.bai);
    buoiCounts[b] = (buoiCounts[b] || 0) + 1;
    if (q.topic) topicCounts[q.topic] = (topicCounts[q.topic] || 0) + 1;
  }
  const topics = (Array.isArray(bank.topics) ? bank.topics : []).map(t => ({
    slug: t.slug,
    name: t.name,
    bai: t.bai,
    count: topicCounts[t.slug] || 0
  }));
  return {
    ok: true,
    defaultCount,
    hasBank: unique.length > 0,
    totalBank: unique.length,
    buoiCounts,
    topics
  };
}

function makePin() {
  let pin;
  do { pin = String(1000 + Math.floor(Math.random() * 9000)); } while (games.has(pin));
  return pin;
}

function newGame(opts) {
  const useBank = opts && opts.source === 'bank';
  const questions = useBank ? selectBankQuestions(opts) : loadQuestions();
  const meta = useBank
    ? { source: 'bank', bai: (opts.bai !== undefined && opts.bai !== null && opts.bai !== '') ? String(opts.bai) : 'all', topic: opts.topic || 'all' }
    : { source: 'default' };
  const g = {
    pin: makePin(), hostToken: tok(),
    phase: 'lobby', qIndex: -1,
    questions,
    meta,
    duration: 20,
    players: new Map(),            // token -> {name, score, streak, answers:{}}
    qStart: 0, qEnd: 0, submitted: 0, ver: 0,
    timer: null, touched: now()
  };
  games.set(g.pin, g);
  return g;
}

function touch(g) { g.touched = now(); }

/* LAN join links (same Wi-Fi beats any tunnel: sub-10ms vs 1s+). */
let LAN_CACHE = null, LAN_AT = 0;
function lanUrls() {
  if (LAN_CACHE && now() - LAN_AT < 60000) return LAN_CACHE;
  const os = require('os');
  const out = [];
  const ifs = os.networkInterfaces();
  for (const key of Object.keys(ifs)) {
    for (const i of (ifs[key] || [])) {
      if ((i.family === 'IPv4' || i.family === 4) && !i.internal) out.push('http://' + i.address + ':' + PORT);
    }
  }
  LAN_CACHE = out; LAN_AT = now();
  return out;
}

function getGame(pin) {
  if (typeof pin !== 'string' || !/^\d{4}$/.test(pin)) return null;
  return games.get(pin) || null;
}

function roleOf(g, token) {
  if (typeof token === 'string' && token === g.hostToken) return 'host';
  if (typeof token === 'string' && g.players.has(token)) return 'player';
  return null;
}

function startQuestion(g) {
  const q = g.questions[g.qIndex];
  const dur = (q.time > 0 ? q.time : g.duration);
  g.phase = 'question';
  g.qStart = now();
  g.qEnd = g.qStart + dur * 1000;
  g.submitted = 0;
  clearTimeout(g.timer);
  g.timer = setTimeout(() => reveal(g), dur * 1000 + 250);
  touch(g);
  push(g);
}

function reveal(g) {
  if (g.phase !== 'question') return;
  clearTimeout(g.timer);
  g.timer = null;
  for (const p of g.players.values()) {
    if (!Object.prototype.hasOwnProperty.call(p.answers, g.qIndex)) {
      p.answers[g.qIndex] = { c: -1, ok: false, pts: 0 };
    }
  }
  g.phase = 'reveal';
  touch(g);
  push(g);
}

function answer(g, token, c) {
  if (g.phase !== 'question') return { st: 409, err: 'closed' };
  if (!Number.isInteger(c) || c < 0 || c > 3) return { st: 400, err: 'bad' };
  const p = g.players.get(token);
  if (!p) return { st: 401, err: 'player' };
  if (Object.prototype.hasOwnProperty.call(p.answers, g.qIndex)) return { st: 409, err: 'already' };
  const ts = now();
  if (ts > g.qEnd) return { st: 409, err: 'closed' };
  const q = g.questions[g.qIndex];
  const total = g.qEnd - g.qStart;
  const ratio = total > 0 ? Math.max(0, Math.min(1, (g.qEnd - ts) / total)) : 0;
  const ok = c === q.correct;
  let pts = 0;
  if (ok) {
    const streakBonus = Math.min(p.streak, 5) * 100;
    pts = 600 + Math.round(400 * ratio) + streakBonus;
    p.streak += 1;
  } else {
    p.streak = 0;
  }
  p.score += pts;
  p.answers[g.qIndex] = { c, ok, pts };
  g.submitted += 1;
  touch(g);
  return { ok: true, pts };
}

function hostAction(g, action, arg) {
  switch (action) {
    case 'duration': {
      const s = Number(arg);
      if (!(s >= MIN_DUR && s <= MAX_DUR)) return { st: 400, err: 'duration' };
      if (g.phase !== 'lobby') return { st: 409, err: 'phase' };
      g.duration = s;
      break;
    }
    case 'start': {
      if (g.phase !== 'lobby') return { st: 409, err: 'phase' };
      g.qIndex = 0;
      startQuestion(g);
      return null;                       // startQuestion already pushed
    }
    case 'close': {
      if (g.phase !== 'question') return { st: 409, err: 'phase' };
      reveal(g);
      return null;
    }
    case 'board': {
      if (g.phase !== 'reveal') return { st: 409, err: 'phase' };
      g.phase = 'board';
      break;
    }
    case 'next': {
      if (g.phase !== 'board') return { st: 409, err: 'phase' };
      if (g.qIndex + 1 >= g.questions.length) {
        g.phase = 'final';
        g.qIndex = g.questions.length - 1;
      } else {
        g.qIndex += 1;
        startQuestion(g);
        return null;
      }
      break;
    }
    case 'restart': {
      if (g.phase !== 'final' && g.phase !== 'lobby') return { st: 409, err: 'phase' };
      clearTimeout(g.timer);
      g.timer = null;
      g.phase = 'lobby';
      g.qIndex = -1;
      g.submitted = 0;
      for (const p of g.players.values()) { p.score = 0; p.streak = 0; p.answers = {}; }
      break;
    }
    default:
      return { st: 400, err: 'action' };
  }
  touch(g);
  push(g);
  return null;
}

/* --------------------------------------------------------------- state view */
/* Leaderboard rows keyed by token (internal only; tokens are stripped on send). */
function boardRows(g) {
  return [...g.players.entries()]
    .map(([token, p]) => {
      const a = p.answers[g.qIndex];
      return { token, name: p.name, score: p.score, streak: p.streak, gain: a ? a.pts : 0 };
    })
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .map((r, i) => ({ token: r.token, rank: i + 1, name: r.name, score: r.score, streak: r.streak, gain: r.gain }));
}

function publicRows(g, token) {
  const rows = boardRows(g);
  const idx = rows.findIndex(r => r.token === token);
  return {
    rows: rows.map(r => ({ rank: r.rank, name: r.name, score: r.score, streak: r.streak, gain: r.gain })),
    myRank: idx >= 0 ? idx + 1 : null
  };
}

function stateFor(g, role, token) {
  const base = {
    serverNow: now(), role, pin: g.pin, phase: g.phase, ver: g.ver || 0,
    qIndex: g.qIndex, total: g.questions.length, duration: g.duration,
    count: g.players.size
  };
  const qi = g.qIndex;
  if (qi >= 0) base.qTime = g.questions[qi].time || g.duration;

  if (role === 'host') {
    const names = [...g.players.values()].map(p => p.name);
    const host = Object.assign(base, { names });
    if (qi >= 0 && (g.phase === 'question' || g.phase === 'reveal')) {
      const q = g.questions[qi];
      const counts = [0, 0, 0, 0];
      for (const p of g.players.values()) {
        const a = p.answers[qi];
        if (a && a.c >= 0) counts[a.c] += 1;
      }
      host.q = {
        q: q.q, qEn: q.qEn, a: q.a, aEn: q.aEn, correct: q.correct, counts,
        explain: g.phase === 'reveal' ? (q.explain || null) : null,
        src: g.phase === 'reveal' ? (q.src || null) : null
      };
      host.answered = g.submitted;
      host.deadline = g.phase === 'question' ? g.qEnd : null;
    }
    if (g.phase === 'board' || g.phase === 'final') host.board = publicRows(g, token).rows;
    if (g.phase === 'lobby') {
      host.lan = lanUrls();   // same-Wi-Fi join links
      host.meta = g.meta || { source: 'default' };
    }
    return host;
  }

  const p = g.players.get(token);
  const me = { name: p.name, score: p.score, streak: p.streak, answered: Object.prototype.hasOwnProperty.call(p.answers, qi) };
  const out = Object.assign(base, { me });
  if (qi >= 0 && p.answers[qi]) me.last = { pts: p.answers[qi].pts, c: p.answers[qi].c };

  if (qi >= 0 && (g.phase === 'question' || g.phase === 'reveal')) {
    const q = g.questions[qi];
    // `correct` ONLY leaves the server once the question is revealed.
    out.q = {
      q: q.q, qEn: q.qEn, a: q.a, aEn: q.aEn,
      correct: g.phase === 'question' ? null : q.correct,
      explain: g.phase === 'reveal' ? (q.explain || null) : null,
      src: g.phase === 'reveal' ? (q.src || null) : null
    };
    out.deadline = g.phase === 'question' ? g.qEnd : null;
    if (g.phase === 'reveal' && p.answers[qi]) {
      const a = p.answers[qi];
      out.result = { ok: a.ok, pts: a.pts, choice: a.c, timeout: a.c < 0 };
    }
  }
  if (g.phase === 'board' || g.phase === 'final') {
    const pub = publicRows(g, token);
    out.board = pub.rows.slice(0, 10);
    out.myRank = pub.myRank;
  }
  if (g.phase === 'lobby') out.names = [...g.players.values()].map(x => x.name);
  return out;
}

/* ------------------------------------------------------------------- push */
/* Push = one state bump: SSE sockets get it live, parked long-polls get it as
 * a completed response. Long polling is the transport that survives anything
 * (a buffering proxy, a dead EventSource), so it must never lag behind. */
function push(g) {
  g.ver += 1;
  const set = conns.get(g.pin);
  if (set && set.size) {
    for (const c of [...set]) {
      try {
        c.res.write('data: ' + JSON.stringify(stateFor(g, c.role, c.token)) + '\n\n');
      } catch (e) {
        set.delete(c);
        try { c.res.end(); } catch (_) {}
      }
    }
  }
  const h = held.get(g.pin);
  if (h && h.size) {
    for (const f of [...h]) {
      h.delete(f);
      try { f(); } catch (_) {}
    }
    if (h.size === 0) held.delete(g.pin);
  }
}

/* Park a /api/state request until the game state moves (or `wait` elapses). */
function park(g, res, role, token, wait) {
  let done = false, t = null;
  const drop = () => {
    if (done) return false;
    done = true;
    if (t) clearTimeout(t);
    const s = held.get(g.pin);
    if (s) { s.delete(fire); if (s.size === 0) held.delete(g.pin); }
    return true;
  };
  const fire = () => { if (drop()) send(res, 200, stateFor(g, role, token)); };
  t = setTimeout(fire, wait);
  if (!held.has(g.pin)) held.set(g.pin, new Set());
  held.get(g.pin).add(fire);
  res.on('close', () => { if (!done) { done = true; if (t) clearTimeout(t); const s = held.get(g.pin); if (s) { s.delete(fire); if (s.size === 0) held.delete(g.pin); } } });
}

/* --------------------------------------------------------------- http utils */
function send(res, st, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(st, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

const staticCache = new Map();     // file -> {mtime, type, buf, gz}
function sendBuffer(req, res, entry, type) {
  const ae = String(req.headers['accept-encoding'] || '');
  const gz = ae.toLowerCase().includes('gzip');
  const body = gz && entry.gz ? entry.gz : entry.buf;
  const headers = {
    'Content-Type': type,
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'Vary': 'Accept-Encoding'
  };
  if (gz && entry.gz) headers['Content-Encoding'] = 'gzip';
  res.writeHead(200, headers);
  res.end(body);
}
function serveStatic(req, res, file, type) {
  fs.stat(file, (err, st) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('missing'); return; }
    let hit = staticCache.get(file);
    if (!hit || hit.mtime !== st.mtimeMs || hit.type !== type) {
      fs.readFile(file, (err2, buf) => {
        if (err2) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('missing'); return; }
        hit = { mtime: st.mtimeMs, type, buf, gz: zlib.gzipSync(buf, { level: 9 }) };
        staticCache.set(file, hit);
        sendBuffer(req, res, hit, type);
      });
      return;
    }
    sendBuffer(req, res, hit, type);
  });
}

function readBody(req, cb) {
  let buf = '';
  req.on('data', d => {
    buf += d;
    if (buf.length > 8192) { req.destroy(); }
  });
  req.on('end', () => {
    if (!buf) return cb(null, {});
    try { cb(null, JSON.parse(buf)); } catch (e) { cb(e); }
  });
  req.on('error', cb);
}

function normDisplayName(s, maxLen) {
  if (typeof s !== 'string') return '';
  const cleaned = s
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f\u00ad\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return maxLen > 0 ? cleaned.slice(0, maxLen) : cleaned;
}

function learnerKey(s) {
  return normDisplayName(s).toLocaleLowerCase('vi');
}

function pickDisplayName(nameCounts, fallback) {
  let bestName = fallback || 'Khách';
  let bestCount = -1;
  let bestAt = -1;
  for (const [disp, info] of nameCounts) {
    if (info.count > bestCount || (info.count === bestCount && info.lastAt > bestAt)) {
      bestName = disp;
      bestCount = info.count;
      bestAt = info.lastAt;
    }
  }
  return bestName;
}

function buildCanonicalNameMap(rows) {
  const groups = new Map();
  for (const a of rows) {
    const disp = normDisplayName(a.name) || 'Khách';
    const key = learnerKey(disp);
    let ncMap = groups.get(key);
    if (!ncMap) { ncMap = new Map(); groups.set(key, ncMap); }
    const nc = ncMap.get(disp) || { count: 0, lastAt: -1 };
    nc.count += 1;
    if ((a.at || 0) > nc.lastAt) nc.lastAt = a.at || 0;
    ncMap.set(disp, nc);
  }
  const out = new Map();
  for (const [key, ncMap] of groups) {
    out.set(key, pickDisplayName(ncMap));
  }
  return out;
}

function canonicalNameOf(cname, rawName) {
  const disp = normDisplayName(rawName) || 'Khách';
  const key = learnerKey(disp);
  return cname.get(key) || disp;
}

function cleanName(s) {
  return normDisplayName(s, 16);
}

/* ------------------------------------------------------- learning platform */
/* The trainer dashboard and /api/attempt grade against the same bank.json the
 * learn page embeds, so a rebuild of the bank changes both in lockstep. */
let bankCache = { mtime: 0, data: null };
function loadBank() {
  try {
    const st = fs.statSync(BANK_FILE);
    if (bankCache.data && st.mtimeMs === bankCache.mtime) return bankCache.data;
    const data = JSON.parse(fs.readFileSync(BANK_FILE, 'utf8'));
    bankCache = { mtime: st.mtimeMs, data };
    return data;
  } catch (e) {
    return null;
  }
}

/* Attempts live in memory (newest first, capped) and are appended through one
 * write stream. A dashboard poll never reads the log, and a burst of 30
 * submissions never blocks the event loop on fs.appendFileSync. */
let attemptRows = [];
let attemptStream = null;
const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const UPSTASH_KEY = process.env.UPSTASH_ATTEMPTS_KEY || 'manulife_quiz:attempts';
const hasUpstash = Boolean(UPSTASH_URL && UPSTASH_TOKEN);

async function upstashCall(endpoint, body) {
  const r = await fetch(UPSTASH_URL + endpoint, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + UPSTASH_TOKEN,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  if (!r.ok) throw new Error('upstash HTTP ' + r.status);
  return r.json();
}

async function loadUpstashAttempts() {
  try {
    const res = await upstashCall('', ['LRANGE', UPSTASH_KEY, 0, MAX_ATTEMPTS - 1]);
    const list = Array.isArray(res && res.result) ? res.result : [];
    const seen = new Set(attemptRows.map(r => r.id));
    let added = 0;
    for (const raw of list) {
      try {
        const r = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (r && r.id && typeof r.at === 'number' && typeof r.pct === 'number' && typeof r.name === 'string' && !seen.has(r.id)) {
          seen.add(r.id);
          attemptRows.push(r);
          added++;
        }
      } catch (e) {}
    }
    if (added > 0) {
      attemptRows.sort((a, b) => b.at - a.at);
      if (attemptRows.length > MAX_ATTEMPTS) attemptRows.length = MAX_ATTEMPTS;
    }
    console.log('upstash loaded ' + list.length + ' attempts (merged +' + added + ')');
  } catch (e) {
    console.error('upstash load failed:', e.message);
  }
}

function loadAttemptStore() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) {}
  let raw = '';
  try { raw = fs.readFileSync(ATTEMPT_FILE, 'utf8'); } catch (e) { raw = ''; }
  const rows = [];
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && typeof r.at === 'number' && typeof r.pct === 'number' && typeof r.name === 'string') rows.push(r);
    } catch (e) {}
  }
  rows.sort((a, b) => b.at - a.at);
  attemptRows = rows.slice(0, MAX_ATTEMPTS);
  if (hasUpstash) loadUpstashAttempts();
}
function recordAttempt(rec) {
  attemptRows.unshift(rec);
  if (attemptRows.length > MAX_ATTEMPTS) attemptRows.length = MAX_ATTEMPTS;
  try {
    if (!attemptStream) {
      attemptStream = fs.createWriteStream(ATTEMPT_FILE, { flags: 'a', encoding: 'utf8' });
      attemptStream.on('error', e => {
        console.error('attempt log error:', e.message);
        attemptStream = null;
      });
    }
    attemptStream.write(JSON.stringify(rec) + '\n');
  } catch (e) {
    console.error('attempt write failed:', e.message);
  }
  if (hasUpstash) {
    upstashCall('/pipeline', [
      ['LPUSH', UPSTASH_KEY, JSON.stringify(rec)],
      ['LTRIM', UPSTASH_KEY, 0, MAX_ATTEMPTS - 1]
    ]).catch(e => console.error('upstash write failed:', e.message));
  }
}
function readAttempts(limit) {
  return attemptRows.slice(0, Math.max(1, Math.min(MAX_ATTEMPTS, limit || 500)));
}

function gradeAttempt(body) {
  const bank = loadBank();
  if (!bank) return { st: 503, err: 'bank' };
  if (!body || typeof body !== 'object') return { st: 400, err: 'body' };
  const name = normDisplayName(body.name, 24) || 'Khách';
  const mode = body.mode === 'practice' ? 'practice' : 'exam';
  const examId = String(body.examId || '').slice(0, 20);
  const exam = (bank.exams || []).find(e => e.id === examId);
  if (mode === 'exam' && !exam) return { st: 400, err: 'exam' };
  const ms = Math.max(0, Math.min(3 * 60 * 60 * 1000, Number(body.ms) || 0));
  const qmap = new Map(bank.questions.map(q => [q.id, q]));
  const seen = new Set();
  const rows = [];
  for (const a of (Array.isArray(body.answers) ? body.answers.slice(0, 200) : [])) {
    const id = typeof a === 'string' ? a : (a && a.id);
    if (typeof id !== 'string' || seen.has(id)) continue;
    const q = qmap.get(id);
    if (!q) continue;
    seen.add(id);
    const c = Number.isInteger(a && a.c) ? a.c : -1;
    if (!(c >= 0 && c < q.a.length)) { rows.push({ id, c: -1, correct: q.correct, ok: false, topic: q.topic }); continue; }
    rows.push({ id, c, correct: q.correct, ok: c === q.correct, topic: q.topic });
  }
  if (!rows.length) return { st: 400, err: 'answers' };
  const right = rows.filter(r => r.ok).length;
  const topics = {};
  for (const r of rows) {
    const t = topics[r.topic] || (topics[r.topic] = { ok: 0, total: 0 });
    t.total += 1;
    if (r.ok) t.ok += 1;
  }
  const pct = Math.round(right * 100 / rows.length);
  const rec = {
    id: 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    at: Date.now(), name, examId: mode === 'practice' ? 'practice' : examId, mode,
    ms, right, total: rows.length, pct,
    pass: mode === 'exam' ? pct >= (exam.pass || 80) : false,
    topics, answers: rows.map(r => ({ id: r.id, c: r.c, ok: r.ok }))
  };
  recordAttempt(rec);
  return { st: 200, rec };
}

function makeBankLookups(bank) {
  const qmap = new Map(((bank && bank.questions) || []).map(q => [q.id, q]));
  const emap = new Map(((bank && bank.exams) || []).map(e => [e.id, e.title]));
  const tmap = new Map(((bank && bank.topics) || []).map(t => [t.slug, t.name]));
  const examLabel = e => emap.get(e) || (e === 'practice' ? 'Luyện tập' : e);
  const topicName = slug => tmap.get(slug) || ({ 'de-thi-2024': 'Đề tham khảo 2024' }[slug] || slug);
  return { qmap, examLabel, topicName };
}

function attemptTopics(a, qmap) {
  if (Array.isArray(a.answers) && a.answers.length) {
    const out = {};
    for (const r of a.answers) {
      const q = qmap.get(r.id);
      const slug = q && q.topic;
      if (!slug) continue;
      const t = out[slug] || (out[slug] = { ok: 0, total: 0 });
      t.total += 1;
      if (r.ok) t.ok += 1;
    }
    if (Object.keys(out).length) return out;
  }
  return a.topics || {};
}

function aggregateStats(rows, canonicalNames) {
  const bank = loadBank();
  const { qmap, examLabel, topicName } = makeBankLookups(bank);
  const cname = canonicalNames || buildCanonicalNameMap(rows);
  const out = {
    attempts: rows.length, learners: 0, passRate: 0, avg: 0,
    byExam: [], byTopic: [], byItem: [], byLearner: []
  };
  const ex = {}, tp = {}, it = {}, ln = new Map();
  let sum = 0, passed = 0, examN = 0;
  for (const a of rows) {
    const isExam = a.mode !== 'practice';
    if (isExam) {
      sum += a.pct;
      examN += 1;
      if (a.pass) passed += 1;
    }
    const e = ex[a.examId] || (ex[a.examId] = { examId: a.examId, title: examLabel(a.examId), n: 0, sum: 0, passed: 0 });
    e.n += 1; e.sum += a.pct; if (a.pass) e.passed += 1;
    const disp = canonicalNameOf(cname, a.name);
    const key = learnerKey(disp);
    let l = ln.get(key);
    if (!l) {
      l = { name: disp, n: 0, best: 0, hasExam: false, last: 0, sum: 0, tp: {} };
      ln.set(key, l);
    }
    l.n += 1; l.sum += a.pct; l.last = Math.max(l.last, a.at);
    if (isExam) { l.hasExam = true; l.best = Math.max(l.best, a.pct); }
    const topicsMap = attemptTopics(a, qmap);
    for (const t of Object.keys(topicsMap)) {
      const v = topicsMap[t];
      const o = tp[t] || (tp[t] = { topic: t, ok: 0, total: 0 });
      o.ok += v.ok; o.total += v.total;
      const lt = l.tp[t] || (l.tp[t] = { topic: t, ok: 0, total: 0 });
      lt.ok += v.ok; lt.total += v.total;
    }
    for (const r of (a.answers || [])) {
      const o = it[r.id] || (it[r.id] = { id: r.id, ok: 0, total: 0 });
      o.total += 1; if (r.ok) o.ok += 1;
    }
  }
  out.learners = ln.size;
  out.avg = examN ? Math.round(sum / examN) : 0;
  out.passRate = examN ? Math.round(passed * 100 / examN) : 0;
  out.examCount = examN;
  out.byExam = Object.values(ex).map(e => ({ examId: e.examId, title: e.title, n: e.n, avg: Math.round(e.sum / e.n), passRate: Math.round(e.passed * 100 / e.n) })).sort((a, b) => b.n - a.n);
  out.byTopic = Object.values(tp).map(t => ({ topic: t.topic, name: topicName(t.topic), ok: t.ok, total: t.total, pct: Math.round(t.ok * 100 / t.total) })).sort((a, b) => a.pct - b.pct);
  out.byItem = Object.values(it).map(o => {
    const q = qmap.get(o.id);
    return { id: o.id, q: q ? q.q : o.id, src: q ? q.src : '', ok: o.ok, total: o.total, pct: Math.round(o.ok * 100 / o.total), misses: o.total - o.ok };
  }).filter(o => o.total >= 3).sort((a, b) => a.pct - b.pct || b.total - a.total).slice(0, 20);
  out.byLearner = [...ln.values()].map(l => {
    const tlist = Object.values(l.tp).filter(t => t.total > 0)
      .map(t => ({ topic: t.topic, name: topicName(t.topic), ok: t.ok, total: t.total, pct: Math.round(t.ok * 100 / t.total) }))
      .sort((a, b) => a.pct - b.pct || b.total - a.total);
    return { name: l.name, n: l.n, best: l.best, hasExam: l.hasExam, avg: Math.round(l.sum / l.n), last: l.last, weakest: tlist[0] || null };
  }).sort((a, b) => b.best - a.best || b.n - a.n);
  return out;
}

function learnerDetail(rawName) {
  const bank = loadBank();
  const { qmap, examLabel, topicName } = makeBankLookups(bank);
  const allRows = readAttempts(MAX_ATTEMPTS);
  const cname = buildCanonicalNameMap(allRows);
  const target = learnerKey(rawName);
  const rows = allRows.filter(a => (learnerKey(a.name) || 'khách') === target);
  if (!rows.length) {
    return {
      ok: true, name: normDisplayName(rawName) || rawName,
      summary: { attempts: 0, examCount: 0, best: 0, hasExam: false, avg: 0, totalRight: 0, totalQuestions: 0, pct: 0, lastAt: 0 },
      byTopic: [], wrongSummary: [], attempts: []
    };
  }
  const tp = {}, wrongMap = {}, seenMap = {};
  let examCount = 0, examSum = 0, best = 0, totalRight = 0, totalQuestions = 0, lastAt = 0;
  const attempts = rows.map(a => {
    const isExam = a.mode !== 'practice';
    if (isExam) { examCount += 1; examSum += a.pct; best = Math.max(best, a.pct); }
    totalRight += a.right || 0;
    totalQuestions += a.total || 0;
    lastAt = Math.max(lastAt, a.at || 0);
    const topicsMap = attemptTopics(a, qmap);
    const aTopics = Object.keys(topicsMap).map(slug => {
      const v = topicsMap[slug];
      const o = tp[slug] || (tp[slug] = { topic: slug, ok: 0, total: 0 });
      o.ok += v.ok; o.total += v.total;
      return { topic: slug, name: topicName(slug), ok: v.ok, total: v.total, pct: v.total ? Math.round(v.ok * 100 / v.total) : 0 };
    }).sort((x, y) => x.pct - y.pct || y.total - x.total);
    const wrongs = [];
    for (const r of (a.answers || [])) {
      seenMap[r.id] = (seenMap[r.id] || 0) + 1;
      if (r.ok) continue;
      const q = qmap.get(r.id);
      const yourIdx = Number.isInteger(r.c) ? r.c : -1;
      const correctIdx = q && Number.isInteger(q.correct) ? q.correct : -1;
      const item = {
        id: r.id,
        q: q ? q.q : r.id,
        topic: q ? q.topic : '',
        topicName: q ? topicName(q.topic) : '',
        src: q ? (q.src || '') : '',
        yourIdx,
        yourText: q && yourIdx >= 0 && q.a[yourIdx] != null ? q.a[yourIdx] : '',
        correctIdx,
        correctText: q && correctIdx >= 0 && q.a[correctIdx] != null ? q.a[correctIdx] : '',
        explain: q ? (q.explain || '') : ''
      };
      wrongs.push(item);
      const w = wrongMap[r.id];
      if (!w) {
        wrongMap[r.id] = Object.assign({ misses: 1, lastAt: a.at, lastYourIdx: yourIdx, lastYourText: item.yourText }, item);
      } else {
        w.misses += 1;
        if (a.at > w.lastAt) { w.lastAt = a.at; w.lastYourIdx = yourIdx; w.lastYourText = item.yourText; }
      }
    }
    return {
      id: a.id, at: a.at, examId: a.examId, title: examLabel(a.examId), mode: a.mode,
      ms: a.ms || 0, right: a.right, total: a.total, pct: a.pct, pass: !!a.pass,
      byTopic: aTopics, wrongs
    };
  });
  const byTopic = Object.values(tp).filter(t => t.total > 0)
    .map(t => ({ topic: t.topic, name: topicName(t.topic), ok: t.ok, total: t.total, pct: Math.round(t.ok * 100 / t.total) }))
    .sort((a, b) => a.pct - b.pct || b.total - a.total);
  const wrongSummary = Object.values(wrongMap)
    .map(w => Object.assign({}, w, { seen: seenMap[w.id] || w.misses }))
    .sort((a, b) => b.misses - a.misses || b.lastAt - a.lastAt);
  return {
    ok: true,
    name: cname.get(target) || normDisplayName(rawName) || rawName,
    summary: {
      attempts: rows.length, examCount, best, hasExam: examCount > 0,
      avg: examCount ? Math.round(examSum / examCount) : 0,
      totalRight, totalQuestions,
      pct: totalQuestions ? Math.round(totalRight * 100 / totalQuestions) : 0,
      lastAt
    },
    byTopic, wrongSummary, attempts
  };
}

function csvCell(v) {
  const s = String(v == null ? '' : v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/* ----------------------------------------------------------------- routes */
function handle(req, res) {
  const u = new URL(req.url, 'http://x');
  const q = u.searchParams;

  if (req.method === 'GET') {
    if (u.pathname === '/' || u.pathname === '/index.html') {
      serveStatic(req, res, LEARN, 'text/html; charset=utf-8');
      return;
    }
    if (u.pathname === '/learn' || u.pathname === '/learn.html') {
      serveStatic(req, res, LEARN, 'text/html; charset=utf-8');
      return;
    }
    if (u.pathname === '/quiz' || u.pathname === '/quiz.html') {
      serveStatic(req, res, INDEX, 'text/html; charset=utf-8');
      return;
    }
    if (u.pathname === '/dashboard' || u.pathname === '/dashboard.html') {
      serveStatic(req, res, DASH, 'text/html; charset=utf-8');
      return;
    }
    if (u.pathname === '/bank.json') {
      serveStatic(req, res, BANK_FILE, 'application/json; charset=utf-8');
      return;
    }
    if (u.pathname === '/api/attempts') {
      const exam = q.get('exam') || '';
      const limit = Number(q.get('limit')) || 500;
      const cname = buildCanonicalNameMap(readAttempts(MAX_ATTEMPTS));
      let rows = readAttempts(limit);
      if (exam) rows = rows.filter(a => a.examId === exam);
      send(res, 200, { ok: true, attempts: rows.map(a => ({
        id: a.id, at: a.at, name: canonicalNameOf(cname, a.name), examId: a.examId, mode: a.mode,
        ms: a.ms, right: a.right, total: a.total, pct: a.pct, pass: a.pass
      })) });
      return;
    }
    if (u.pathname === '/api/my-attempts') {
      const rawName = normDisplayName(q.get('name'), 24);
      if (!rawName) { send(res, 400, { ok: false, err: 'name' }); return; }
      const target = learnerKey(rawName);
      const limit = Math.min(200, Math.max(1, Number(q.get('limit')) || 100));
      const rows = readAttempts(MAX_ATTEMPTS).filter(a => (learnerKey(a.name) || 'khách') === target).slice(0, limit);
      send(res, 200, { ok: true, name: rawName, attempts: rows });
      return;
    }
    if (u.pathname === '/api/learner') {
      const rawName = normDisplayName(q.get('name'), 24);
      if (!rawName) { send(res, 400, { ok: false, err: 'name' }); return; }
      send(res, 200, learnerDetail(rawName));
      return;
    }
    if (u.pathname === '/api/stats') {
      const exam = q.get('exam') || '';
      const cname = buildCanonicalNameMap(readAttempts(MAX_ATTEMPTS));
      let rows = readAttempts(Number(q.get('limit')) || 2000);
      if (exam) rows = rows.filter(a => a.examId === exam);
      send(res, 200, Object.assign({ ok: true }, aggregateStats(rows, cname)));
      return;
    }
    if (u.pathname === '/api/attempts.csv') {
      const rows = readAttempts(5000);
      const cname = buildCanonicalNameMap(rows);
      const head = ['Thoi gian', 'Ten', 'De', 'Che do', 'Diem', 'Dat', 'Dung', 'Tong', 'Giay'];
      const lines = [head.join(',')];
      for (const a of rows) {
        lines.push([new Date(a.at).toISOString(), canonicalNameOf(cname, a.name), a.examId, a.mode, a.pct, a.pass ? 'dat' : 'khong', a.right, a.total, Math.round((a.ms || 0) / 1000)].map(csvCell).join(','));
      }
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="mit-attempts.csv"' });
      res.end('\ufeff' + lines.join('\r\n'));
      return;
    }
    if (u.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    if (u.pathname === '/api/health') { send(res, 200, { ok: true, storage: hasUpstash ? 'upstash' : 'file', games: games.size, players: [...games.values()].reduce((n, g) => n + g.players.size, 0), attempts: attemptRows.length, uptime: Math.round((now() - STARTED_AT) / 1000), rss: Math.round(process.memoryUsage().rss / 1048576), time: now() }); return; }
    if (u.pathname === '/api/quiz/sources') { send(res, 200, quizSourcesInfo()); return; }
    if (u.pathname === '/api/qr') {
      const data = q.get('data') || '';
      if (!/^https?:\/\//.test(data) || data.length > 400) { send(res, 400, { ok: false, err: 'data' }); return; }
      QRCode.toString(data, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' })
        .then(svg => {
          res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(svg);
        })
        .catch(() => send(res, 500, { ok: false, err: 'qr' }));
      return;
    }
    if (u.pathname === '/api/state' || u.pathname === '/api/stream') {
      const g = getGame(q.get('pin'));
      const role = g ? roleOf(g, q.get('token')) : null;
      if (!g || !role) { send(res, 404, { ok: false, err: 'session' }); return; }
      touch(g);
      if (u.pathname === '/api/state') {
        // Long poll: ?v=<last ver>&wait=<ms> parks until the state moves.
        const wait = Math.max(0, Math.min(30000, Number(q.get('wait')) || 0));
        const v = Number(q.get('v'));
        if (wait >= 250 && Number.isFinite(v) && (g.ver || 0) === v) {
          park(g, res, role, q.get('token'), wait);
          return;
        }
        send(res, 200, stateFor(g, role, q.get('token')));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write('retry: 2000\n\n');
      res.write('data: ' + JSON.stringify(stateFor(g, role, q.get('token'))) + '\n\n');
      const c = { res, role, token: q.get('token') };
      if (!conns.has(g.pin)) conns.set(g.pin, new Set());
      conns.get(g.pin).add(c);
      const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch (e) {} }, 15000);
      const drop = () => {
        clearInterval(hb);
        const set = conns.get(g.pin);
        if (set) { set.delete(c); if (set.size === 0) conns.delete(g.pin); }
      };
      req.on('close', drop);
      res.on('close', drop);
      res.on('error', drop);
      return;
    }
    send(res, 404, { ok: false, err: 'no route' });
    return;
  }

  if (req.method === 'POST') {
    readBody(req, (err, b) => {
      if (err) { send(res, 400, { ok: false, err: 'json' }); return; }

      if (u.pathname === '/api/attempt') {
        const r = gradeAttempt(b);
        if (r.st !== 200) { send(res, r.st, { ok: false, err: r.err }); return; }
        send(res, 200, {
          ok: true, id: r.rec.id, score: r.rec.right, total: r.rec.total,
          pct: r.rec.pct, pass: r.rec.pass, topics: r.rec.topics
        });
        return;
      }

      if (u.pathname === '/api/host/new') {
        try {
          const g = newGame({ source: b.source, bai: b.bai, topic: b.topic, count: b.count });
          send(res, 200, { ok: true, pin: g.pin, token: g.hostToken, total: g.questions.length, duration: g.duration, meta: g.meta });
        } catch (e) {
          send(res, 400, { ok: false, err: 'questions: ' + e.message });
        }
        return;
      }

      if (u.pathname === '/api/join') {
        const g = getGame(b.pin);
        if (!g) { send(res, 404, { ok: false, err: 'pin' }); return; }
        // Rejoin with an existing token keeps identity across refresh.
        if (typeof b.token === 'string' && g.players.has(b.token)) {
          const p = g.players.get(b.token);
          push(g);
          send(res, 200, { ok: true, pin: g.pin, token: b.token, name: p.name, rejoined: true });
          return;
        }
        if (g.phase !== 'lobby') { send(res, 409, { ok: false, err: 'started' }); return; }
        const name = cleanName(b.name);
        if (name.length < 1) { send(res, 400, { ok: false, err: 'name' }); return; }
        if (g.players.size >= MAX_PLAYERS) { send(res, 409, { ok: false, err: 'full' }); return; }
        let final = name, n = 2;
        const taken = new Set([...g.players.values()].map(p => learnerKey(p.name)));
        while (taken.has(learnerKey(final))) { final = name.slice(0, 13) + ' ' + n; n += 1; if (n > 20) break; }
        const token = tok();
        g.players.set(token, { name: final, score: 0, streak: 0, answers: {} });
        touch(g);
        push(g);
        send(res, 200, { ok: true, pin: g.pin, token, name: final });
        return;
      }

      if (u.pathname === '/api/answer') {
        const g = getGame(b.pin);
        if (!g) { send(res, 404, { ok: false, err: 'pin' }); return; }
        const r = answer(g, b.token, b.c);
        if (r && r.ok) push(g);
        if (r && r.ok) send(res, 200, r);
        else send(res, r ? r.st : 500, { ok: false, err: r ? r.err : 'x' });
        return;
      }

      if (u.pathname === '/api/action') {
        const g = getGame(b.pin);
        if (!g) { send(res, 404, { ok: false, err: 'pin' }); return; }
        if (roleOf(g, b.token) !== 'host') { send(res, 401, { ok: false, err: 'host' }); return; }
        const r = hostAction(g, b.action, b.seconds);
        if (r) { send(res, r.st, { ok: false, err: r.err }); return; }
        send(res, 200, { ok: true });
        return;
      }

      send(res, 404, { ok: false, err: 'no route' });
    });
    return;
  }

  send(res, 405, { ok: false, err: 'method' });
}

/* A malformed request must never take the class down. */
const server = http.createServer((req, res) => {
  try { handle(req, res); }
  catch (e) {
    console.error('request failed:', e && e.stack || e);
    try {
      if (!res.headersSent) send(res, 500, { ok: false, err: 'server' });
      else res.end();
    } catch (_) {}
  }
});
server.on('clientError', (err, socket) => {
  try { socket.end('HTTP/1.1 400 Bad Request' + String.fromCharCode(13, 10, 13, 10)); } catch (_) {}
});
const recentErrors = [];
function fatalGuard(kind, e) {
  console.error(kind, e && e.stack || e);
  const t = Date.now();
  recentErrors.push(t);
  while (recentErrors.length && t - recentErrors[0] > 10000) recentErrors.shift();
  if (recentErrors.length >= 3) {
    console.error('crash loop guard: exiting so the supervisor can restart cleanly');
    process.exit(1);
  }
}
process.on('uncaughtException', e => fatalGuard('uncaught:', e));
process.on('unhandledRejection', e => fatalGuard('unhandled rejection:', e));
process.on('exit', () => { try { if (attemptStream) attemptStream.end(); } catch (_) {} });

// SSE lives longer than Node's default request timeout: disable it.
server.requestTimeout = 0;
server.headersTimeout = 0;
server.timeout = 0;
loadAttemptStore();
server.listen(PORT, '0.0.0.0', () => {
  console.log('manulife-quiz on :' + PORT + '  players max ' + MAX_PLAYERS + '  attempts ' + attemptRows.length);
});

// Idle game sweep.
setInterval(() => {
  const t = now();
  for (const [pin, g] of [...games]) {
    const busy = g.phase === 'question' || g.phase === 'reveal' || g.phase === 'board';
    if (!busy && t - g.touched > GAME_TTL_MS) {
      clearTimeout(g.timer);
      games.delete(pin);
      conns.delete(pin);
      const h = held.get(pin);
      if (h) { for (const f of [...h]) { try { f(); } catch (_) {} } held.delete(pin); }
    }
  }
}, 5 * 60 * 1000);
