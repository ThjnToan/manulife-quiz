'use strict';
/* supervise.js — keep server.js alive for a class.
 *
 * Spawns server.js, logs its output to logs/server.log, and restarts it with a
 * short backoff if it ever exits. A crash costs one restart, not the lesson.
 * Stop the whole tree with: taskkill /PID <supervisor pid> /T /F
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const LOG_DIR = path.join(ROOT, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'server.log');
fs.mkdirSync(LOG_DIR, { recursive: true });
const out = fs.createWriteStream(LOG_FILE, { flags: 'a' });

let child = null;
let stopping = false;
let restarts = [];

function stamp() {
  return new Date().toISOString();
}
function log(line) {
  const text = '[' + stamp() + '] ' + line + '\n';
  out.write(text);
  process.stdout.write(text);
}
function start() {
  log('starting server.js');
  child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  child.stdout.on('data', d => { out.write(d); process.stdout.write(d); });
  child.stderr.on('data', d => { out.write(d); process.stderr.write(d); });
  child.on('error', e => log('spawn error: ' + e.message));
  child.on('exit', (code, signal) => {
    log('server exited code=' + code + ' signal=' + signal);
    child = null;
    if (stopping) return;
    const t = Date.now();
    restarts = restarts.filter(x => t - x < 60000);
    restarts.push(t);
    const delay = restarts.length > 5 ? 5000 : 400;
    log('restarting in ' + delay + 'ms (' + restarts.length + ' restarts in the last minute)');
    setTimeout(start, delay);
  });
}

function stop(sig) {
  if (stopping) return;
  stopping = true;
  log('stopping (' + sig + ')');
  try { if (child) child.kill(sig === 'SIGINT' ? 'SIGINT' : 'SIGTERM'); } catch (e) {}
  setTimeout(() => {
    try { if (child) child.kill('SIGKILL'); } catch (e) {}
    try { out.end(); } catch (e) {}
    process.exit(0);
  }, 1500);
}

process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('uncaughtException', e => log('supervisor uncaught: ' + (e && e.stack || e)));
process.on('unhandledRejection', e => log('supervisor rejection: ' + (e && e.stack || e)));

start();
