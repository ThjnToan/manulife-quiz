'use strict';
/* test_load.cjs — 30 simultaneous learners against the real server.
 *
 * Covers the three bursts a class actually produces:
 *   1. 30 phones loading /learn at once
 *   2. 30 mock exams submitted at once
 *   3. 30 players joining one live quiz, opening a stream and answering
 *
 * Run: node test_load.cjs
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const PORT = 8022;
const BASE = 'http://127.0.0.1:' + PORT;
const PLAYERS = 30;
const ATTEMPTS = 30;
const DATA = path.join(__dirname, 'scratch', 'load-data');
const BANK = JSON.parse(fs.readFileSync(path.join(__dirname, 'bank.json'), 'utf8'));
const QUIZ = JSON.parse(fs.readFileSync(path.join(__dirname, 'questions.json'), 'utf8')).questions;
const agent = new http.Agent({ keepAlive: true, maxSockets: 200 });

const results = [];
let fail = 0;
function ok(name, cond, detail) {
  results.push((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond ? '' : '  -> ' + JSON.stringify(detail)));
  if (!cond) fail++;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.max(0, Math.ceil(p * s.length) - 1)] || 0; };
const round = n => Math.round(n * 10) / 10;

function request(method, urlPath, body, timeout) {
  return new Promise((resolve, reject) => {
    const started = process.hrtime.bigint();
    const data = body == null ? null : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1', port: PORT, path: urlPath, method, agent,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}
    }, res => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', d => b += d);
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(b); } catch (e) {}
        resolve({ status: res.statusCode, body: b, json, bytes: Buffer.byteLength(b), ms: Number(process.hrtime.bigint() - started) / 1e6 });
      });
    });
    req.setTimeout(timeout || 15000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function rawRequest(urlPath, body) {
  return new Promise(resolve => {
    const req = http.request({ hostname: '127.0.0.1', port: PORT, path: urlPath, method: 'POST', agent,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, res => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode }));
    });
    req.on('error', e => resolve({ error: e.code || e.message }));
    req.write(body);
    req.end();
  });
}

function openStream(pin, token) {
  return new Promise(resolve => {
    const req = http.get({ hostname: '127.0.0.1', port: PORT, path: '/api/stream?pin=' + pin + '&token=' + encodeURIComponent(token) }, res => {
      res.on('data', () => {});
      res.on('error', () => {});
      resolve({ req, res });
    });
    req.setTimeout(15000, () => { try { req.destroy(); } catch (e) {} });
    req.on('error', () => resolve(null));
  });
}

async function waitHealth(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await request('GET', '/api/health'); if (r.status === 200) return r.json; } catch (e) {}
    await sleep(200);
  }
  throw new Error('server did not start');
}

(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: __dirname,
    env: Object.assign({}, process.env, {
      QUIZ_PORT: String(PORT),
      QUIZ_BANK: path.join(__dirname, 'bank.json'),
      QUIZ_DATA: DATA
    }),
    stdio: 'ignore'
  });
  let streams = [];
  try {
    const health0 = await waitHealth(15000);
    ok('server: health', health0 && health0.ok === true, health0);

    /* 1. Thirty phones pulling the app at once */
    const assets = await Promise.all(Array.from({ length: PLAYERS }, (_, i) => request('GET', '/learn?load=' + i)));
    const aOk = assets.filter(r => r.status === 200 && r.bytes > 200000);
    ok('assets: 30 concurrent /learn all 200', aOk.length === PLAYERS, { ok: aOk.length, statuses: assets.map(r => r.status).slice(0, 5) });
    const aMs = assets.map(r => r.ms);
    ok('assets: p95 under 1500ms', pct(aMs, 0.95) < 1500, { p50: round(pct(aMs, 0.5)), p95: round(pct(aMs, 0.95)), max: round(Math.max(...aMs)) });

    /* 2. Thirty mock exams submitted at once */
    const qs = BANK.questions.slice(0, 40);
    const submits = await Promise.all(Array.from({ length: ATTEMPTS }, (_, i) => request('POST', '/api/attempt', {
      name: 'Load ' + String(i + 1).padStart(2, '0'), examId: 'all', mode: 'exam', ms: 900000,
      answers: qs.map(q => ({ id: q.id, c: q.correct }))
    })));
    const sOk = submits.filter(r => r.status === 200 && r.json && r.json.ok);
    ok('attempts: 30 concurrent submissions all 200', sOk.length === ATTEMPTS, { ok: sOk.length, statuses: submits.map(r => r.status).slice(0, 5) });
    const sMs = submits.map(r => r.ms);
    ok('attempts: p95 under 500ms', pct(sMs, 0.95) < 500, { p50: round(pct(sMs, 0.5)), p95: round(pct(sMs, 0.95)), max: round(Math.max(...sMs)) });
    const stats = await request('GET', '/api/stats');
    const allExam = stats.json && (stats.json.byExam || []).find(e => e.examId === 'all');
    ok('stats: all 30 counted', !!allExam && allExam.n >= ATTEMPTS, allExam);
    ok('stats: not blocking', stats.ms < 800, round(stats.ms));
    await sleep(250);
    let persisted = 0;
    try { persisted = fs.readFileSync(path.join(DATA, 'attempts.jsonl'), 'utf8').split(String.fromCharCode(10)).filter(Boolean).length; } catch (e) {}
    ok('attempts: log persisted each record', persisted >= ATTEMPTS, persisted);

    /* 3. One live quiz, thirty players joining together */
    const host = await request('POST', '/api/host/new', {});
    const pin = host.json && host.json.pin;
    const hostToken = host.json && host.json.token;
    ok('quiz: host session', host.status === 200 && !!pin, host.json);
    const joins = await Promise.all(Array.from({ length: PLAYERS }, (_, i) => request('POST', '/api/join', {
      pin, name: 'P' + String(i + 1).padStart(2, '0')
    })));
    const jOk = joins.filter(r => r.status === 200 && r.json && r.json.token);
    ok('quiz: 30 simultaneous joins all 200', jOk.length === PLAYERS, { ok: jOk.length, statuses: joins.map(r => r.status).slice(0, 5) });
    const jMs = joins.map(r => r.ms);
    ok('quiz: join p95 under 1000ms', pct(jMs, 0.95) < 1000, { p50: round(pct(jMs, 0.5)), p95: round(pct(jMs, 0.95)), max: round(Math.max(...jMs)) });
    const tokens = jOk.map(r => r.json.token);

    const hostState = await request('GET', '/api/state?pin=' + pin + '&token=' + encodeURIComponent(hostToken));
    ok('quiz: lobby count is 30', hostState.json && hostState.json.count === PLAYERS, hostState.json && hostState.json.count);

    const streamStart = Date.now();
    streams = await Promise.all(tokens.map(t => openStream(pin, t)));
    await sleep(600);
    const open = streams.filter(s => s && s.res && !s.res.destroyed).length;
    ok('quiz: 30 streams open', open === PLAYERS, { open, ms: Date.now() - streamStart });

    const start = await request('POST', '/api/action', { pin, token: hostToken, action: 'start' });
    ok('quiz: host starts', start.status === 200, start.json);
    let answers = [];
    let answerStatus = [];
    for (let q = 0; q < QUIZ.length; q++) {
      await sleep(80);
      const correct = QUIZ[q].correct;
      const batch = await Promise.all(tokens.map(t => request('POST', '/api/answer', { pin, token: t, c: correct })));
      answerStatus.push(...batch.map(r => r.status));
      answers.push(...batch.map(r => r.ms));
      await request('POST', '/api/action', { pin, token: hostToken, action: 'close' });
      await request('POST', '/api/action', { pin, token: hostToken, action: 'board' });
      await request('POST', '/api/action', { pin, token: hostToken, action: 'next' });
    }
    const a2Ok = answerStatus.filter(s => s === 200).length;
    ok('quiz: every answer accepted', a2Ok === PLAYERS * QUIZ.length, { ok: a2Ok, total: PLAYERS * QUIZ.length, statuses: [...new Set(answerStatus)] });
    ok('quiz: answer p95 under 500ms', pct(answers, 0.95) < 500, { p50: round(pct(answers, 0.5)), p95: round(pct(answers, 0.95)), max: round(Math.max(...answers)) });

    const finalState = await request('GET', '/api/state?pin=' + pin + '&token=' + encodeURIComponent(hostToken));
    ok('quiz: reaches final', finalState.json && finalState.json.phase === 'final', finalState.json && finalState.json.phase);
    ok('quiz: final board has 30 players', finalState.json && Array.isArray(finalState.json.board) && finalState.json.board.length === PLAYERS, finalState.json && finalState.json.board && finalState.json.board.length);

    const bad = await Promise.all(Array.from({ length: 8 }, () => rawRequest('/api/attempt', '{bad json')));
    ok('robust: malformed bodies do not kill the server', bad.every(x => x.status === 400 || x.error), bad);
    const health = await request('GET', '/api/health');
    ok('server: still healthy after load and bad input', health.status === 200 && health.json.ok, health.json);
    console.log('SERVER', JSON.stringify(health.json));
    console.log('LATENCY', JSON.stringify({
      assets: { p50: round(pct(aMs, 0.5)), p95: round(pct(aMs, 0.95)), max: round(Math.max(...aMs)) },
      submits: { p50: round(pct(sMs, 0.5)), p95: round(pct(sMs, 0.95)), max: round(Math.max(...sMs)) },
      joins: { p50: round(pct(jMs, 0.5)), p95: round(pct(jMs, 0.95)), max: round(Math.max(...jMs)) },
      answers: { p50: round(pct(answers, 0.5)), p95: round(pct(answers, 0.95)), max: round(Math.max(...answers)) }
    }));
  } catch (e) {
    ok('fatal', false, e.message);
  } finally {
    streams.forEach(s => { try { s.req.destroy(); } catch (e) {} });
    srv.kill();
    agent.destroy();
    await sleep(300);
  }
  console.log(results.join('\n'));
  console.log('\n' + (fail ? 'FAILED ' + fail : 'ALL PASS') + '  (' + results.length + ' checks)');
  process.exit(fail ? 1 : 0);
})();
