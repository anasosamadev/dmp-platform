const puppeteer = require('/home/sandbox/dmp-platform/node_modules/puppeteer-core');
const fs = require('fs');
const OUT = '/downloads/dmp-install';
fs.mkdirSync(OUT, { recursive: true });
const P = 'http://127.0.0.1:8150';
const G = 'http://127.0.0.1:8151';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const b = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox', '--lang=ar', '--font-render-hinting=none'] });
  const rep = { problems: [] };

  // 1) الصفحة المركّبة: الإعلان بيظهر؟
  const c1 = await b.createBrowserContext();
  const g = await c1.newPage();
  await g.setViewport({ width: 900, height: 760, deviceScaleFactor: 1.5 });
  g.on('pageerror', (e) => rep.problems.push('game: ' + e.message));
  g.on('console', (m) => { if (m.type() === 'error') rep.problems.push('game console: ' + m.text()); });
  await g.goto(G + '/index.html', { waitUntil: 'networkidle2' });
  await sleep(2200);
  rep.game = await g.evaluate(() => {
    const box = document.querySelector('.dmp-ad');
    const img = box ? box.querySelector('.dmp-thumb') : null;
    return {
      adShown: !!box,
      adId: box ? (box.getAttribute('data-dmp') || box.getAttribute('data-dmp-ad')) : null,
      title: box ? (box.querySelector('.dmp-title') || {}).textContent : null,
      imgLoaded: img ? img.complete && img.naturalWidth > 0 : false,
      score: (document.getElementById('score') || {}).textContent,
      scriptCount: document.querySelectorAll('script[src*="dmp-ads.js"]').length,
    };
  });
  // اللعبة نفسها شغالة؟
  await g.click('#play');
  await sleep(300);
  rep.game.afterClickScore = await g.evaluate(() => document.getElementById('score').textContent);
  await g.screenshot({ path: OUT + '/i1-installed-game.png', fullPage: true });

  // 2) صفحة التركيب التلقائي في اللوحة
  const c2 = await b.createBrowserContext();
  const p = await c2.newPage();
  await p.setViewport({ width: 1440, height: 980, deviceScaleFactor: 1.4 });
  p.on('pageerror', (e) => rep.problems.push('install: ' + e.message));
  p.on('console', (m) => { if (m.type() === 'error') rep.problems.push('install console: ' + m.text()); });
  await p.goto(P + '/client/login.html', { waitUntil: 'networkidle2' });
  await p.evaluate(async () => {
    await fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'anas.test@example.com', password: 'DemoPass12345' }), credentials: 'same-origin' });
  });
  await p.goto(P + '/client/install.html', { waitUntil: 'networkidle2' });
  await sleep(900);
  await p.screenshot({ path: OUT + '/i2-install-page.png', fullPage: true });

  const input = await p.$('#fileInput');
  await input.uploadFile('/tmp/gamefix/game.zip');
  await sleep(500);
  await p.screenshot({ path: OUT + '/i3-file-selected.png', fullPage: false });
  await p.click('#installBtn');
  await sleep(2500);
  await p.screenshot({ path: OUT + '/i4-install-result.png', fullPage: true });
  rep.ui = await p.evaluate(() => {
    const card = document.querySelector('#resultArea .card');
    const diff = document.querySelectorAll('#resultArea .diff div').length;
    const dl = document.querySelector('#resultArea a.btn');
    return { resultCard: !!card, diffLines: diff, downloadHref: dl ? dl.getAttribute('href') : null };
  });

  // 3) سجل العمليات
  await p.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await sleep(400);
  await p.screenshot({ path: OUT + '/i5-history.png', fullPage: true });

  fs.writeFileSync('/tmp/install-report.json', JSON.stringify(rep, null, 2));
  console.log(JSON.stringify(rep, null, 2));
  await b.close();
})().catch((e) => { console.error('FAILED', e); process.exit(1); });
