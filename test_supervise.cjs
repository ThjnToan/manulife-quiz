'use strict';
/* test_supervise.cjs — the server must come back by itself after a crash.
 * Starts supervise.js on :8033, kills the child server, waits for a new PID.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const PORT = 8033;
const DATA = path.join(__dirname, 'scratch', 'sup-data');
const results = [];
let fail = 0;
const ok = (n, c, d) => { results.push((c ? 'PASS' : 'FAIL') + '  ' + n + (c ? '' : '  -> ' + JSON.stringify(d))); if (!c) fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function get(urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port: PORT, path: urlPath }, res => {
      let b = '';
      res.on('data', d => b += d);
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (e) {} resolve({ status: res.statusCode, json: j }); });
    });
    req.setTimeout(3000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}
async function waitHealth(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await get('/api/health'); if (r.status === 200) return r.json; } catch (e) {}
    await sleep(200);
  }
  return null;
}
function portOwner() {
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command', '(Get-NetTCPConnection -LocalPort ' + PORT + ' -State Listen -ErrorAction SilentlyContinue).OwningProcess'], { encoding: 'utf8' });
    const n = parseInt(out.trim().split(/\s+/)[0], 10);
    return Number.isInteger(n) ? n : null;
  } catch (e) { return null; }
}
function kill(pid) {
  try { execFileSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore' }); return true; } catch (e) { return false; }
}

(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  const sup = spawn(process.execPath, ['supervise.js'], {
    cwd: __dirname,
    env: Object.assign({}, process.env, { QUIZ_PORT: String(PORT), QUIZ_DATA: DATA }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  sup.stdout.on('data', () => {});
  sup.stderr.on('data', () => {});
  try {
    const h1 = await waitHealth(15000);
    ok('supervisor: server up', !!h1 && h1.ok, h1);
    const pid1 = portOwner();
    ok('supervisor: child pid found', !!pid1, pid1);

    kill(pid1);
    await sleep(300);
    const h2 = await waitHealth(12000);
    ok('supervisor: server recovers after kill', !!h2 && h2.ok, h2);
    const pid2 = portOwner();
    ok('supervisor: new child pid', !!pid2 && pid2 !== pid1, { pid1, pid2 });

    const log = fs.readFileSync(path.join(__dirname, 'logs', 'server.log'), 'utf8');
    ok('supervisor: restart logged', /restarting in \d+ms/.test(log), log.slice(-200));
  } catch (e) {
    ok('fatal', false, e.message);
  } finally {
    try { sup.kill('SIGTERM'); } catch (e) {}
    await sleep(300);
    const pid = portOwner();
    if (pid) kill(pid);
    try { sup.kill('SIGKILL'); } catch (e) {}
  }
  console.log(results.join('\n'));
  console.log('\n' + (fail ? 'FAILED ' + fail : 'ALL PASS') + '  (' + results.length + ' checks)');
  process.exit(fail ? 1 : 0);
})();
