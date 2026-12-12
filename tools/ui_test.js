const puppeteer = require('/home/sandbox/dmp-platform/node_modules/puppeteer-core');
const fs = require('fs');
const OUT = '/downloads/dmp-ui2';
fs.mkdirSync(OUT, { recursive: true });
const B = 'http://127.0.0.1:8140';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function login(page, email, pass, scope) {
  await page.goto(B + '/client/login.html', { waitUntil: 'networkidle2' });
  const r = await page.evaluate(async (e, p, s) => {
    const res = await fetch('/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: e, password: p, scope: s }), credentials: 'same-origin',
    });
    return { status: res.status, body: await res.json() };
  }, email, pass, scope || 'client');
  return r;
}

(async () => {
  const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox', '--font-render-hinting=none', '--lang=ar'] });
  const problems = [];
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width: 1440, height: 950, deviceScaleFactor: 1.4 });
  page.on('console', (m) => { if (m.type() === 'error') problems.push('console: ' + m.text()); });
  page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));

  const rep = {};

  // publisher
  rep.pubLogin = await login(page, 'anas.test@example.com', 'DemoPass12345');
  await page.goto(B + '/client/dashboard.html', { waitUntil: 'networkidle2' });
  await sleep(900);
  await page.screenshot({ path: OUT + '/u1-publisher-games.png', fullPage: true });
  rep.pubGames = await page.evaluate(() => document.querySelectorAll('.app-card').length);

  const href = await page.evaluate(() => { const a = document.querySelector('.app-card a.btn'); return a ? a.getAttribute('href') : null; });
  if (href) {
    await page.goto(B + href, { waitUntil: 'networkidle2' });
    await sleep(900);
    await page.screenshot({ path: OUT + '/u2-game-overview.png', fullPage: true });
    // tab install
    await page.evaluate(() => document.querySelector('[data-tab="install"]').click());
    await sleep(500);
    await page.screenshot({ path: OUT + '/u3-game-install.png', fullPage: true });
    await page.evaluate(() => document.querySelector('[data-tab="ads"]').click());
    await sleep(400);
    await page.screenshot({ path: OUT + '/u4-game-ads.png', fullPage: true });
    await page.evaluate(() => document.querySelector('[data-tab="money"]').click());
    await sleep(400);
    await page.screenshot({ path: OUT + '/u5-game-money.png', fullPage: true });
  }
  rep.href = href;

  // advertiser
  const ctx2 = await browser.createBrowserContext();
  const p2 = await ctx2.newPage();
  await p2.setViewport({ width: 1440, height: 950, deviceScaleFactor: 1.4 });
  p2.on('pageerror', (e) => problems.push('adv pageerror: ' + e.message));
  rep.advLogin = await login(p2, 'sport@demo.example', 'DemoPass12345');
  await p2.goto(B + '/client/advertiser.html', { waitUntil: 'networkidle2' });
  await sleep(900);
  await p2.screenshot({ path: OUT + '/u6-advertiser.png', fullPage: true });
  rep.advRows = await p2.evaluate(() => document.querySelectorAll('#reqTable tbody tr').length);
  await p2.evaluate(() => document.getElementById('newBtn').click());
  await sleep(400);
  await p2.screenshot({ path: OUT + '/u7-new-request.png', fullPage: true });

  // admin
  const ctx3 = await browser.createBrowserContext();
  const p3 = await ctx3.newPage();
  await p3.setViewport({ width: 1500, height: 1000, deviceScaleFactor: 1.4 });
  p3.on('pageerror', (e) => problems.push('admin pageerror: ' + e.message));
  rep.adminLogin = await login(p3, 'admin@dmp.local', 'TestPass123456', 'admin');
  await p3.goto(B + '/admin/dashboard.html', { waitUntil: 'networkidle2' });
  await sleep(1000);
  await p3.screenshot({ path: OUT + '/u8-admin-overview.png', fullPage: true });
  await p3.evaluate(() => document.querySelector('[data-nav="req"]').click());
  await sleep(900);
  await p3.screenshot({ path: OUT + '/u9-admin-requests.png', fullPage: true });
  rep.adminRows = await p3.evaluate(() => document.querySelectorAll('#reqTable tbody tr').length);
  // open first request
  const opened = await p3.evaluate(() => { const b = document.querySelector('#reqTable tbody tr button'); if (b) { b.click(); return true; } return false; });
  await sleep(900);
  if (opened) {
    await p3.screenshot({ path: OUT + '/u10-admin-request-modal.png', fullPage: false });
    await p3.evaluate(() => { const m = document.querySelector('.modal'); if (m) m.scrollTop = 1200; });
    await sleep(400);
    await p3.screenshot({ path: OUT + '/u11-admin-distribute.png', fullPage: false });
    await p3.evaluate(() => { const b = document.querySelector('.modal [data-close]'); if (b) b.click(); });
    await sleep(300);
  }
  await p3.evaluate(() => document.querySelector('[data-nav="games"]').click());
  await sleep(800);
  await p3.screenshot({ path: OUT + '/u12-admin-games.png', fullPage: true });
  await p3.evaluate(() => document.querySelector('[data-nav="money"]').click());
  await sleep(800);
  await p3.screenshot({ path: OUT + '/u13-admin-money.png', fullPage: true });

  rep.problems = problems;
  fs.writeFileSync('/tmp/ui2-report.json', JSON.stringify(rep, null, 2));
  console.log(JSON.stringify(rep, null, 2));
  await browser.close();
})().catch((e) => { console.error('FAILED', e); process.exit(1); });
