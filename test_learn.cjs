'use strict';
/* test_learn.cjs — end-to-end checks for the MIT learning platform.
 * Run: node test_learn.cjs
 * Covers: page + bank delivery, home, exam start, resume after reload, submit,
 * result review, practice feedback, bank search, mobile overflow, server grading.
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer-core');

const PORT = 8013;
const BASE = 'http://127.0.0.1:' + PORT;
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const SHOTS = path.join(__dirname, 'shots');
const BANK = JSON.parse(fs.readFileSync(path.join(__dirname, 'bank.json'), 'utf8'));
const B1 = BANK.questions.filter(q => q.bai === 1);
const byText = new Map(BANK.questions.map(q => [q.q, q]));
const uniqueCount = (() => {
  const ns = s => String(s || '').trim().replace(/^(?:câu\s*)?\d+\s*[.:)\-]\s*/i, '').replace(/[đĐ]/g, 'd').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const no = s => String(s || '').trim().replace(/^[A-E]\s*[.:)\-]\s*/, '').replace(/[đĐ]/g, 'd').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  return new Set(BANK.questions.map(q => ns(q.q) + '||' + q.a.map(no).sort().join('|'))).size;
})();

const results = [];
let fail = 0;
function ok(name, cond, detail) {
  results.push((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond ? '' : '  -> ' + JSON.stringify(detail)));
  if (!cond) fail++;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

function get(url) {
  return new Promise((resolve, reject) => {
    http.get(url, res => {
      let b = '';
      res.on('data', d => b += d);
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body: b }));
    }).on('error', reject);
  });
}
function post(url, obj) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(obj);
    const u = new URL(url);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, res => {
      let b = '';
      res.on('data', d => b += d);
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
async function waitHealth(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await get(BASE + '/api/health'); if (r.status === 200) return true; } catch (e) {}
    await sleep(200);
  }
  throw new Error('server did not come up');
}
function watch(page, tag, errs) {
  page.on('pageerror', e => errs.push(tag + ' pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error') errs.push(tag + ' console: ' + m.text()); });
}
const qtext = page => page.$eval('.qtext', el => el.textContent.trim());
async function clickOpt(page, i) {
  const b = (await page.$$('#opts .opt'))[i];
  if (!b) throw new Error('option ' + i + ' missing');
  await b.click();
}
async function overflow(page) {
  return page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
}

(async () => {
  if (!fs.existsSync(SHOTS)) fs.mkdirSync(SHOTS);
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: __dirname, env: Object.assign({}, process.env, { QUIZ_PORT: String(PORT), QUIZ_BANK: path.join(__dirname, 'bank.json') }), stdio: 'ignore'
  });
  let browser = null;
  const errs = [];
  try {
    await waitHealth(15000);

    const pageRes = await get(BASE + '/');
    ok('GET / serves the study app', pageRes.status === 200 && /text\/html/.test(pageRes.type) && /MIT · Luyện thi/.test(pageRes.body), pageRes.status);
    const legacy = await get(BASE + '/learn');
    ok('GET /learn still served (old links)', legacy.status === 200 && /MIT · Luyện thi/.test(legacy.body), legacy.status);
    const quizRes = await get(BASE + '/quiz');
    ok('GET /quiz serves the live quiz', quizRes.status === 200 && /Trắc nghiệm tương tác/.test(quizRes.body), quizRes.status);
    ok('learn page has app title', pageRes.body.includes('MIT · Luyện thi'));
    ok('learn page has embedded bank', pageRes.body.includes('const BANK = {'));
    ok('no external script or link', !/(src|href)="https?:\/\//.test(pageRes.body));
    ok('brand font embedded', pageRes.body.includes("@font-face") && pageRes.body.includes("font-family:'Manulife JH Sans'"));
    ok('logo inline', pageRes.body.includes('aria-label="Manulife"'));
    ok('no em-dash', !pageRes.body.includes('\u2014'));
    const bankRes = await get(BASE + '/bank.json');
    ok('GET /bank.json 200', bankRes.status === 200 && JSON.parse(bankRes.body).questions.length === BANK.questions.length, bankRes.status);
    const hasOptPrefix = BANK.questions.some(q => q.a.some(o => /^[A-E]\s*[.:)\-]/.test(o)));
    const q15 = BANK.questions.find(q => q.id === 'd01-15');
    ok('bank: no hardcoded option letter prefixes', !hasOptPrefix);
    ok('bank: official compound option order intact', !!q15 && q15.a[3] === 'A, B đúng.' && q15.a[4] === 'A, B, C đúng.');

    const direct = await post(BASE + '/api/attempt', {
      name: 'Kiểm thử', examId: 'de01', mode: 'exam', ms: 60000,
      answers: B1.slice(0, 4).map((q, i) => ({ id: q.id, c: i === 0 ? q.correct : (q.correct + 1) % 4 }))
    });
    const dj = JSON.parse(direct.body);
    ok('POST /api/attempt grades', direct.status === 200 && dj.ok && dj.total === 4 && dj.score === 1, direct.body.slice(0, 200));

    browser = await puppeteer.launch({
      executablePath: CHROME, headless: true, protocolTimeout: 45000,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage']
    });
    const page = await browser.newPage();
    watch(page, 'learn', errs);
    await page.setViewport({ width: 1280, height: 950 });
    await page.goto(BASE + '/', { waitUntil: 'networkidle0' });
    await page.evaluate(() => localStorage.clear());
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('.exams .exam');

    ok('home: hero count matches bank', (await page.$eval('.hero .fig b', e => e.textContent)) === String(uniqueCount));
    ok('home: four exam cards', (await page.$$('.exams .exam')).length === BANK.exams.length);
    ok('home: topic rows present', (await page.$$('.trow')).length === BANK.topics.length);
    ok('home: no horizontal overflow 1280', (await overflow(page)) <= 1);
    await page.screenshot({ path: path.join(SHOTS, 'learn_home.png'), fullPage: true });

    await page.goto(BASE + '/#/thi/de01', { waitUntil: 'networkidle0' });
    await page.waitForSelector('#enm');
    await page.type('#enm', 'Nguyễn Thiện Toàn');
    await page.click('#start');
    await page.waitForSelector('.exambar');
    ok('exam: starts on first question', (await page.$eval('#pos', e => e.textContent)).startsWith('Câu 1/'));
    ok('exam: clock shows time', /^\d\d:\d\d$/.test(await page.$eval('#clk', e => e.textContent)));
    const de1Ids = new Set(BANK.exams.find(e => e.id === 'de01').fixed || []);
    const byTextDe1 = new Map(BANK.questions.filter(q => de1Ids.has(q.id)).map(q => [q.q, q]));
    const answered = 5;
    for (let i = 0; i < answered; i++) {
      const text = await qtext(page);
      const q = byTextDe1.get(text) || byText.get(text);
      ok('exam: question ' + (i + 1) + ' found in bank', !!q, text.slice(0, 60));
      await clickOpt(page, q ? q.correct : 0);
      ok('exam: pick marked', (await page.$eval('#opts .opt[aria-pressed="true"]', e => e.dataset.i)) === String(q ? q.correct : 0));
      if (i < answered - 1) {
        await page.click('#next');
        await page.waitForFunction(prev => {
          const el = document.querySelector('.qtext');
          return el && el.textContent.trim() !== prev;
        }, { timeout: 5000 }, text);
      }
      await sleep(60);
    }
    ok('exam: progress bar advanced', await page.$eval('#pbar', e => parseFloat(e.style.width) >= 12));
    await page.screenshot({ path: path.join(SHOTS, 'learn_exam.png'), fullPage: true });

    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('.exambar');
    ok('exam: resumes after reload', (await page.$eval('#pos', e => e.textContent)) === 'Câu 5/' + BANK.exams.find(e => e.id === 'de01').actual);
    ok('exam: resumed pick kept', await page.$eval('#opts .opt[aria-pressed="true"]', e => !!e));

    await page.click('#submit');
    await page.waitForSelector('#yes');
    await page.click('#yes');
    await page.waitForSelector('.scorecard');
    await sleep(400);
    const pct = Number(await page.$eval('.scorecard .big', e => e.textContent.replace(/[^0-9]/g, '')));
    const total = BANK.exams.find(e => e.id === 'de01').actual;
    ok('result: score matches five correct', pct === Math.round(answered * 100 / total), { pct, total });
    ok('result: verdict shown', /Đạt yêu cầu|Chưa đạt/.test(await page.$eval('.scorecard h2', e => e.textContent)));
    ok('result: review rows', (await page.$$('.rv')).length === total);
    ok('result: redo wrong offered', !!(await page.$('#redo')));
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('mit.attempts.v1') || '[]'));
    ok('result: attempt stored locally', stored.length === 1 && stored[0].right === answered, stored.length);
    await page.screenshot({ path: path.join(SHOTS, 'learn_result.png'), fullPage: true });

    let synced = null;
    for (let i = 0; i < 15 && !synced; i++) {
      const r = await get(BASE + '/api/attempts?limit=10');
      const j = JSON.parse(r.body);
      synced = j.attempts.find(a => a.name === 'Nguyễn Thiện Toàn' && a.examId === 'de01');
      if (!synced) await sleep(250);
    }
    ok('server: attempt synced', !!synced && synced.right === answered, synced);

    await page.goto(BASE + '/#/luyen/rui-ro', { waitUntil: 'networkidle0' });
    await page.waitForSelector('.qtext');
    const qTxtP = await qtext(page);
    const firstQ = BANK.questions.find(q => q.topic === 'rui-ro' && q.q === qTxtP) || byText.get(qTxtP);
    const wrongIdx = (firstQ.correct + 1) % firstQ.a.length;
    await clickOpt(page, wrongIdx);
    await page.waitForSelector('.feedback');
    ok('practice: wrong feedback shown', (await page.$eval('.feedback h3', e => e.textContent)) === 'Chưa đúng');
    ok('practice: explanation shown', (await page.$eval('.feedback p', e => e.textContent.length)) > 20);
    ok('practice: correct option marked', (await page.$$('.opt.ok')).length === 1);
    await page.click('#next');
    ok('practice: advances', (await page.$eval('.pbar2', e => e.textContent)).includes('2/'));
    await page.screenshot({ path: path.join(SHOTS, 'learn_practice.png'), fullPage: true });

    await page.goto(BASE + '/#/tra-cuu', { waitUntil: 'networkidle0' });
    await page.waitForSelector('.qbank details');
    const all = (await page.$$('.qbank details')).length;
    ok('bank: deduplicated count matches unique questions', all === uniqueCount, { all, uniqueCount });
    await page.type('#term', 'nguyên tắc');
    await sleep(200);
    const filtered = (await page.$$('.qbank details')).length;
    ok('bank: search narrows list', filtered > 0 && filtered < all, { all, filtered });
    await page.$eval('#term', e => { e.value = ''; e.dispatchEvent(new Event('input', {bubbles: true})); });
    await sleep(150);
    await page.click('.fbtn[data-b="2"]');
    await sleep(200);
    const b2 = (await page.$$('.qbank details')).length;
    ok('bank: buổi filter works', b2 > 0 && b2 < all, { all, b2 });

    await page.goto(BASE + '/', { waitUntil: 'networkidle0' });
    await page.setViewport({ width: 360, height: 740, deviceScaleFactor: 2 });
    await page.reload({ waitUntil: 'networkidle0' });
    ok('mobile: home no overflow at 360', (await overflow(page)) <= 1, await overflow(page));
    ok('phone: tabbar visible at 360', (await page.$eval('.tabbar', e => getComputedStyle(e).display)) !== 'none');
    await page.setViewport({ width: 1280, height: 900 });
    await page.reload({ waitUntil: 'networkidle0' });
    ok('desktop: tabbar hidden', (await page.$eval('.tabbar', e => getComputedStyle(e).display)) === 'none');
    await page.setViewport({ width: 360, height: 740, deviceScaleFactor: 2 });
    await page.reload({ waitUntil: 'networkidle0' });
    await page.screenshot({ path: path.join(SHOTS, 'learn_home_360.png'), fullPage: true });
    await page.goto(BASE + '/#/thi/de02', { waitUntil: 'networkidle0' });
    ok('mobile: intro no overflow at 360', (await overflow(page)) <= 1, await overflow(page));
    await page.click('#start');
    await page.waitForSelector('.exambar');
    ok('mobile: runner no overflow at 360', (await overflow(page)) <= 1, await overflow(page));
    await page.screenshot({ path: path.join(SHOTS, 'learn_exam_360.png'), fullPage: true });

    /* ---------- phone shell ---------- */
    await page.setViewport({ width: 390, height: 780, deviceScaleFactor: 2 });
    await page.goto(BASE + '/', { waitUntil: 'networkidle0' });
    await page.waitForSelector('.tabbar');
    ok('phone: tabbar visible', (await page.$eval('.tabbar', e => getComputedStyle(e).display)) === 'grid');
    ok('phone: five tabs', (await page.$$('.tabbar a')).length === 5);
    ok('phone: every tab has an icon', (await page.$$eval('.tabbar a svg', svgs => svgs.length)) === 5);
    const tabH = await page.$$eval('.tabbar a', as => Math.min(...as.map(a => a.getBoundingClientRect().height)));
    ok('phone: tab targets at least 44px', tabH >= 44, tabH);
    ok('phone: home tab active', (await page.$eval('.tabbar a[data-tab="home"]', e => e.getAttribute('aria-current'))) === 'page');
    const car = await page.$eval('.exams', e => ({ sw: e.scrollWidth, cw: e.clientWidth }));
    ok('phone: exam cards scroll horizontally', car.sw > car.cw + 20, car);

    await page.click('.tabbar a[data-tab="practice"]');
    await page.waitForSelector('.topics .trow');
    ok('phone: practice tab route', (await page.$eval('#app h1', e => e.textContent)).includes('Luyện theo chủ đề'));
    ok('phone: practice tab active', (await page.$eval('.tabbar a[data-tab="practice"]', e => e.getAttribute('aria-current'))) === 'page');

    await page.click('.tabbar a[data-tab="exam"]');
    await page.waitForSelector('.exams .exam');
    ok('phone: exam tab route', (await page.$eval('#app h1', e => e.textContent)).includes('Thi thử'));
    ok('phone: exam list shows every paper', (await page.$$('.exams .exam')).length === BANK.exams.length);

    await page.click('.tabbar a[data-tab="home"]');
    await page.waitForSelector('.quick a');
    ok('phone: quick actions rendered', (await page.$$('.quick a')).length === 3);
    const quickH = await page.$$eval('.quick a', as => Math.min(...as.map(a => a.getBoundingClientRect().height)));
    ok('phone: quick actions are tappable', quickH >= 60, quickH);

    await page.goto(BASE + '/#/thi/de01', { waitUntil: 'networkidle0' });
    await page.waitForSelector('#start');
    await page.click('#start');
    await page.waitForSelector('.exambar');
    ok('phone: tabbar hidden in exam', (await page.$eval('.tabbar', e => getComputedStyle(e).display)) === 'none');
    ok('phone: question map button shown', (await page.$eval('#navbtn', e => getComputedStyle(e).display)) !== 'none');
    ok('phone: exam footer is fixed', (await page.$eval('.qfoot', e => getComputedStyle(e).position)) === 'fixed');
    const optH = await page.$$eval('#opts .opt', os => Math.min(...os.map(o => o.getBoundingClientRect().height)));
    ok('phone: answer targets at least 44px', optH >= 44, optH);

    await page.click('#navbtn');
    await sleep(150);
    ok('phone: question map sheet opens', await page.$eval('#npanel', e => e.open));
    ok('phone: sheet backdrop on', await page.evaluate(() => document.body.classList.contains('sheet-open')));
    ok('phone: sheet close button visible', (await page.$eval('.sheet-hd', e => getComputedStyle(e).display)) === 'flex');
    await page.click('#navgrid button[data-i="2"]');
    await sleep(150);
    ok('phone: picking a question closes the sheet', !(await page.$eval('#npanel', e => e.open)));
    ok('phone: picked question is current', (await page.$eval('#pos', e => e.textContent)).startsWith('Câu 3/'));

    await page.goto(BASE + '/#/luyen/rui-ro', { waitUntil: 'networkidle0' });
    await page.waitForSelector('.qtext');
    ok('phone: practice footer is fixed', (await page.$eval('.qfoot', e => getComputedStyle(e).position)) === 'fixed');
    ok('phone: tabbar hidden during practice round', (await page.$eval('.tabbar', e => getComputedStyle(e).display)) === 'none');
    ok('phone: practice next visible', await page.$eval('#next', e => {
      const r = e.getBoundingClientRect();
      return r.width > 60 && r.bottom <= window.innerHeight + 1 && r.top > window.innerHeight - 120;
    }));

    const stats = JSON.parse((await get(BASE + '/api/stats')).body);
    ok('stats: attempts counted', stats.ok && stats.attempts >= 2, stats.attempts);
    ok('stats: topic breakdown present', Array.isArray(stats.byTopic) && stats.byTopic.length > 0);
    ok('stats: item analysis present', Array.isArray(stats.byItem));
    ok('stats: learner includes weakest topic', Array.isArray(stats.byLearner) && stats.byLearner.some(l => l.weakest && l.weakest.name));

    const ld = JSON.parse((await get(BASE + '/api/learner?name=' + encodeURIComponent('Nguyễn Thiện Toàn'))).body);
    ok('learner: detail returns topics and wrongs', ld.ok && ld.byTopic.length > 0 && ld.wrongSummary.length > 0 && !!ld.wrongSummary[0].correctText);

    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(BASE + '/dashboard', { waitUntil: 'networkidle0' });
    await page.waitForSelector('#learners .kvbtn');
    await page.click('#learners .kvbtn');
    await page.waitForSelector('#drawer:not([hidden]) .wcard');
    ok('dashboard: learner drawer opens with weak topics and wrongs',
      (await page.$$('#drawer .kv')).length > 0 && (await page.$$('#drawer .wcard')).length > 0);
    await page.click('#d-close');
    ok('dashboard: learner drawer closes', await page.$eval('#drawer', e => e.hidden));

    ok('no page or console errors', errs.length === 0, errs.slice(0, 4));
  } catch (e) {
    ok('fatal', false, e.message);
  } finally {
    if (browser) await browser.close().catch(() => {});
    srv.kill();
  }
  console.log(results.join('\n'));
  console.log('\n' + (fail ? 'FAILED ' + fail : 'ALL PASS') + '  (' + results.length + ' checks)');
  process.exit(fail ? 1 : 0);
})();
