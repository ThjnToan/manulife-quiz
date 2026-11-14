'use strict';
/* test_tunnel.cjs — the same class burst through the public cloudflared URL.
 *
 * 20 phones loading /learn, 20 joining one live quiz, 20 streams, 20 answers
 * and 20 exam submissions. Measures real tunnel latency, not LAN latency.
 *
 * Run: node test_tunnel.cjs
 * Override: TUNNEL=https://... PLAYERS=20 node test_tunnel.cjs
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const zlib = require('zlib');

const TUNNEL = (process.env.TUNNEL || 'https://sees-fairly-addresses-memo.trycloudflare.com').replace(/\/+$/, '');
const HOST = new URL(TUNNEL).hostname;
const PLAYERS = Number(process.env.PLAYERS || 20);
const BANK = JSON.parse(fs.readFileSync(path.join(__dirname, 'bank.json'), 'utf8'));
const QUIZ = JSON.parse(fs.readFileSync(path.join(__dirname, 'questions.json'), 'utf8')).questions;
const agent = new https.Agent({ keepAlive: true, maxSockets: 60 });

const results = [];
let fail = 0;
function ok(name, cond, detail) {
  results.push((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond ? '' : '  -> ' + JSON.stringify(detail)));
  if (!cond) fail++;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.max(0, Math.ceil(p * s.length) - 1)] || 0; };
const round = n => Math.round(n * 10) / 10;

function request(method, urlPath, body, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    const started = process.hrtime.bigint();
    const data = body == null ? null : JSON.stringify(body);
    const headers = Object.assign({}, opts.headers || {});
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    const req = https.request({ hostname: HOST, port: 443, path: urlPath, method, headers, agent }, res => {
      const chunks = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => {
        let raw = Buffer.concat(chunks);
        let decoded = raw;
        if (res.headers['content-encoding'] === 'gzip') {
          try { decoded = zlib.gunzipSync(raw); } catch (e) {}
        }
        let json = null;
        try { json = JSON.parse(decoded.toString('utf8')); } catch (e) {}
        resolve({
          status: res.statusCode, headers: res.headers, bytes: raw.length, decoded: decoded.length,
          json, ms: Number(process.hrtime.bigint() - started) / 1e6
        });
      });
    });
    req.setTimeout(opts.timeout || 60000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function openStream(pin, token) {
  return new Promise(resolve => {
    const req = https.get({ hostname: HOST, port: 443, path: '/api/stream?pin=' + pin + '&token=' + encodeURIComponent(token), headers: { Accept: 'text/event-stream' }, agent }, res => {
      res.on('data', () => {});
      res.on('error', () => {});
      resolve({ req, res, status: res.statusCode });
    });
    req.setTimeout(30000, () => { try { req.destroy(); } catch (e) {} });
    req.on('error', () => resolve(null));
  });
}

(async () => {
  let streams = [];
  try {
    const health = await request('GET', '/api/health', null, { timeout: 30000 });
    ok('tunnel: health 200', health.status === 200 && health.json && health.json.ok, health.json || health.status);

    /* 1. Twenty phones loading the app */
    const assets = await Promise.all(Array.from({ length: PLAYERS }, (_, i) => request('GET', '/learn?t=' + i, null, { headers: { 'Accept-Encoding': 'gzip' } })));
    const aOk = assets.filter(r => r.status === 200 && r.decoded > 200000);
    ok('tunnel: 20 concurrent /learn all 200', aOk.length === PLAYERS, { ok: aOk.length, statuses: assets.map(r => r.status).slice(0, 5) });
    ok('tunnel: gzip served', assets.every(r => r.headers['content-encoding'] === 'gzip'), assets[0] && assets[0].headers['content-encoding']);
    const aMs = assets.map(r => r.ms);
    const aBytes = assets.reduce((n, r) => n + r.bytes, 0);
    ok('tunnel: asset p95 under 20s', pct(aMs, 0.95) < 20000, { p50: round(pct(aMs, 0.5)), p95: round(pct(aMs, 0.95)), max: round(Math.max(...aMs)) });

    /* 2. One live quiz, twenty joins */
    const host = await request('POST', '/api/host/new', {}, { timeout: 30000 });
    const pin = host.json && host.json.pin;
    const hostToken = host.json && host.json.token;
    ok('tunnel: host session', host.status === 200 && !!pin, host.json || host.status);
    const joins = await Promise.all(Array.from({ length: PLAYERS }, (_, i) => request('POST', '/api/join', {
      pin, name: 'T' + String(i + 1).padStart(2, '0')
    }, { timeout: 30000 })));
    const jOk = joins.filter(r => r.status === 200 && r.json && r.json.token);
    ok('tunnel: 20 simultaneous joins all 200', jOk.length === PLAYERS, { ok: jOk.length, statuses: joins.map(r => r.status).slice(0, 5) });
    const jMs = joins.map(r => r.ms);
    ok('tunnel: join p95 under 10s', pct(jMs, 0.95) < 10000, { p50: round(pct(jMs, 0.5)), p95: round(pct(jMs, 0.95)), max: round(Math.max(...jMs)) });
    const tokens = jOk.map(r => r.json.token);

    const hostState = await request('GET', '/api/state?pin=' + pin + '&token=' + encodeURIComponent(hostToken), null, { timeout: 30000 });
    ok('tunnel: lobby count is 20', hostState.json && hostState.json.count === PLAYERS, hostState.json && hostState.json.count);

    /* 3. Twenty streams */
    streams = await Promise.all(tokens.map(t => openStream(pin, t)));
    await sleep(2500);
    const open = streams.filter(s => s && s.res && !s.res.destroyed).length;
    ok('tunnel: 20 SSE streams open', open === PLAYERS, { open, statuses: [...new Set(streams.map(s => s && s.status))] });

    /* 4. Twenty answers for three questions */
    const start = await request('POST', '/api/action', { pin, token: hostToken, action: 'start' }, { timeout: 30000 });
    ok('tunnel: host starts', start.status === 200, start.json || start.status);
    const answerMs = [];
    const answerStatus = [];
    const rounds = Math.min(3, QUIZ.length);
    for (let q = 0; q < rounds; q++) {
      await sleep(150);
      const batch = await Promise.all(tokens.map(t => request('POST', '/api/answer', { pin, token: t, c: QUIZ[q].correct }, { timeout: 30000 })));
      answerStatus.push(...batch.map(r => r.status));
      answerMs.push(...batch.map(r => r.ms));
      await request('POST', '/api/action', { pin, token: hostToken, action: 'close' }, { timeout: 30000 });
      await request('POST', '/api/action', { pin, token: hostToken, action: 'board' }, { timeout: 30000 });
      await request('POST', '/api/action', { pin, token: hostToken, action: 'next' }, { timeout: 30000 });
    }
    const a2Ok = answerStatus.filter(s => s === 200).length;
    ok('tunnel: every answer accepted', a2Ok === PLAYERS * rounds, { ok: a2Ok, total: PLAYERS * rounds, statuses: [...new Set(answerStatus)] });
    ok('tunnel: answer p95 under 5s', pct(answerMs, 0.95) < 5000, { p50: round(pct(answerMs, 0.5)), p95: round(pct(answerMs, 0.95)), max: round(Math.max(...answerMs)) });

    /* 5. Twenty exam submissions */
    const qs = BANK.questions.slice(0, 40);
    const submits = await Promise.all(Array.from({ length: PLAYERS }, (_, i) => request('POST', '/api/attempt', {
      name: 'Tunnel ' + String(i + 1).padStart(2, '0'), examId: 'all', mode: 'exam', ms: 900000,
      answers: qs.map(q => ({ id: q.id, c: q.correct }))
    }, { timeout: 30000 })));
    const sOk = submits.filter(r => r.status === 200 && r.json && r.json.ok);
    ok('tunnel: 20 exam submissions all 200', sOk.length === PLAYERS, { ok: sOk.length, statuses: submits.map(r => r.status).slice(0, 5) });
    const sMs = submits.map(r => r.ms);
    ok('tunnel: submit p95 under 5s', pct(sMs, 0.95) < 5000, { p50: round(pct(sMs, 0.5)), p95: round(pct(sMs, 0.95)), max: round(Math.max(...sMs)) });

    const stats = await request('GET', '/api/stats', null, { timeout: 30000 });
    const allExam = stats.json && (stats.json.byExam || []).find(e => e.examId === 'all');
    ok('tunnel: all 20 submissions counted', !!allExam && allExam.n >= PLAYERS, allExam);

    console.log('TUNNEL', TUNNEL);
    console.log('LATENCY', JSON.stringify({
      assets: { p50: round(pct(aMs, 0.5)), p95: round(pct(aMs, 0.95)), max: round(Math.max(...aMs)), bytes: aBytes, perAsset: assets[0] && assets[0].bytes },
      joins: { p50: round(pct(jMs, 0.5)), p95: round(pct(jMs, 0.95)), max: round(Math.max(...jMs)) },
      answers: { p50: round(pct(answerMs, 0.5)), p95: round(pct(answerMs, 0.95)), max: round(Math.max(...answerMs)) },
      submits: { p50: round(pct(sMs, 0.5)), p95: round(pct(sMs, 0.95)), max: round(Math.max(...sMs)) }
    }));
  } catch (e) {
    ok('fatal', false, e.message);
  } finally {
    streams.forEach(s => { try { s.req.destroy(); } catch (e) {} });
    agent.destroy();
  }
  console.log(results.join('\n'));
  console.log('\n' + (fail ? 'FAILED ' + fail : 'ALL PASS') + '  (' + results.length + ' checks)');
  process.exit(fail ? 1 : 0);
})();
