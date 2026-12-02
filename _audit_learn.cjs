'use strict';
/* _audit_learn.cjs — layout and typography audit (no vision needed). */
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer-core');
const PORT = 8014;
const BASE = 'http://127.0.0.1:' + PORT;
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const get = url => new Promise((res, rej) => http.get(url, r => { let b = ''; r.on('data', d => b += d); r.on('end', () => res(r.statusCode)); }).on('error', rej));
(async () => {
  const srv = spawn(process.execPath, ['server.js'], { cwd: __dirname, env: Object.assign({}, process.env, { QUIZ_PORT: String(PORT) }), stdio: 'ignore' });
  let browser;
  try {
    for (let i = 0; i < 50; i++) { try { if (await get(BASE + '/api/health') === 200) break; } catch (e) {} await sleep(200); }
    browser = await puppeteer.launch({ executablePath: CHROME, headless: true, protocolTimeout: 45000, args: ['--no-sandbox', '--disable-gpu'] });
    const page = await browser.newPage();
    const errs = [];
    page.on('pageerror', e => errs.push(e.message));

    async function audit(label, url, vw, vh) {
      await page.setViewport({ width: vw, height: vh });
      await page.goto(BASE + url, { waitUntil: 'networkidle0' });
      await sleep(250);
      const out = await page.evaluate(() => {
        const bad = [];
        const doc = document.documentElement;
        for (const el of document.querySelectorAll('body *')) {
          const cs = getComputedStyle(el);
          if (cs.position === 'fixed' || el.closest('.toast') || el.closest('.exams') || el.closest('.rail-track')) continue;
          const r = el.getBoundingClientRect();
          if (r.width < 2 || r.height < 2) continue;
          if (r.right > doc.clientWidth + 1.5 || r.left < -1.5) {
            bad.push({ tag: el.tagName, cls: el.className && String(el.className).slice(0, 40), left: Math.round(r.left), right: Math.round(r.right) });
          }
        }
        const tiny = [];
        for (const sel of ['.opt', '.qtext', '.hint', '.kv', '.exam .sub', '.btn', 'td', 'th', '.rv .ex', '.feedback p', '.qbank summary']) {
          for (const el of document.querySelectorAll(sel)) {
            const fs = parseFloat(getComputedStyle(el).fontSize);
            if (fs < 12.5) tiny.push({ sel, fs });
          }
        }
        const clipped = [];
        for (const el of document.querySelectorAll('.hero h1, .hero p, .qtext, .opt > span:last-child, .exam .sub, .rv .rq')) {
          if (el.scrollHeight > el.clientHeight + 2) clipped.push({ cls: String(el.className), sh: el.scrollHeight, ch: el.clientHeight });
        }
        return { bad: bad.slice(0, 12), badCount: bad.length, docOverflow: doc.scrollWidth - doc.clientWidth, tiny, clipped, header: document.querySelector('.top') ? document.querySelector('.top').getBoundingClientRect().height : 0 };
      });
      console.log(label, JSON.stringify(out));
      return out;
    }

    await audit('home1280', '/learn', 1280, 950);
    await audit('home360', '/learn', 360, 740);
    console.log('phone-home', JSON.stringify(await page.evaluate(() => {
      window.scrollTo(0, document.body.scrollHeight);
      const tb = document.querySelector('.tabbar').getBoundingClientRect();
      const ft = document.querySelector('.foot').getBoundingClientRect();
      return { tabTop: Math.round(tb.top), tabBottom: Math.round(tb.bottom), vh: window.innerHeight, footBottom: Math.round(ft.bottom), clear: ft.bottom <= tb.top + 1 };
    })));
    await audit('intro360', '/learn#/thi/all', 360, 740);
    await page.setViewport({ width: 390, height: 780 });
    await page.goto(BASE + '/learn#/thi/all', { waitUntil: 'networkidle0' });
    await page.type('#enm', 'Audit');
    await page.click('#start');
    await page.waitForSelector('.exambar');
    await audit('exam390', '/learn#/lam-bai/all', 390, 780);
    console.log('phone-exam', JSON.stringify(await page.evaluate(() => {
      window.scrollTo(0, document.body.scrollHeight);
      const qf = document.querySelector('.qfoot').getBoundingClientRect();
      const os = [...document.querySelectorAll('#opts .opt')];
      const last = os[os.length - 1].getBoundingClientRect();
      return { footTop: Math.round(qf.top), footBottom: Math.round(qf.bottom), vh: window.innerHeight, lastBottom: Math.round(last.bottom), clear: last.bottom <= qf.top + 1 };
    })));
    await page.goto(BASE + '/learn#/ket-qua/xyz', { waitUntil: 'networkidle0' });
    await audit('progress390', '/learn#/tien-do', 390, 780);
    await audit('bank390', '/learn#/tra-cuu', 390, 780);
    await page.goto(BASE + '/learn#/luyen/rui-ro', { waitUntil: 'networkidle0' });
    await sleep(200);
    console.log('phone-practice', JSON.stringify(await page.evaluate(() => {
      window.scrollTo(0, document.body.scrollHeight);
      const qf = document.querySelector('.qfoot').getBoundingClientRect();
      const tb = getComputedStyle(document.querySelector('.tabbar')).display;
      return { footTop: Math.round(qf.top), footBottom: Math.round(qf.bottom), vh: window.innerHeight, tabbar: tb, clear: qf.bottom <= window.innerHeight + 1 };
    })));
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(BASE + '/dashboard', { waitUntil: 'networkidle0' });
    await sleep(400);
    const dash = await page.evaluate(async () => {
      const img = document.querySelector('#qr');
      if (img && !img.complete) await new Promise(r => { img.onload = r; img.onerror = r; });
      return {
        kpis: document.querySelectorAll('.kpi').length,
        hasTable: !!document.querySelector('#tbl tbody'),
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        qr: img ? [img.naturalWidth, img.naturalHeight] : null,
        qrbox: document.querySelector('#qrbox') ? getComputedStyle(document.querySelector('#qrbox')).display : null,
        err: document.querySelector('#kpis').textContent.slice(0, 80)
      };
    });
    console.log('dashboard', JSON.stringify(dash));
    console.log('pageerrors', JSON.stringify(errs));
  } finally {
    if (browser) await browser.close().catch(() => {});
    srv.kill();
  }
})();
