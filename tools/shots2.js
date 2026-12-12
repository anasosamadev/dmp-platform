const puppeteer = require('/home/sandbox/dmp-platform/node_modules/puppeteer-core');
const fs = require('fs');
const OUT = '/downloads/dmp-shots';
const B = 'http://localhost:8090';
const KEY = process.env.DMP_KEY;
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function shot(page, name) {
  await sleep(450);
  await page.screenshot({ path: `${OUT}/${name}.png` });
  console.log('  ✓ ' + name);
}
async function setVal(page, sel, val) {
  await page.waitForSelector(sel, { visible: true });
  await page.$eval(sel, (el, v) => {
    el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, val);
}

(async () => {
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: true,
    args: ['--no-sandbox', '--font-render-hinting=none', '--lang=ar', '--disable-dev-shm-usage'],
  });

  const ctxM = await browser.createBrowserContext();
  const p = await ctxM.newPage();
  await p.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  const errs = [];
  p.on('pageerror', (e) => errs.push(e.message));

  await p.goto(B + '/admin/login.html', { waitUntil: 'networkidle0' });
  await setVal(p, '#email', 'admin@dmp.local');
  await setVal(p, '#password', 'dmp-admin-2026');
  await Promise.all([p.waitForNavigation({ waitUntil: 'networkidle0' }), p.click('#submitBtn')]);
  await p.waitForSelector('#topApps table', { timeout: 20000 });

  await p.click('[data-go="campaigns"]');
  await p.waitForSelector('#campTable table');
  await sleep(600);
  await shot(p, '22-admin-campaigns-pending');

  await p.evaluate(() => {
    const btn = [...document.querySelectorAll('#campTable .btn')].find((b) => b.textContent.includes('توزيع'));
    if (btn) btn.click();
  });
  await p.waitForSelector('#distBody', { visible: true, timeout: 20000 });
  await sleep(900);
  await p.evaluate(() => {
    [...document.querySelectorAll('.dist-check')].forEach((b) => (b.checked = true));
    const vals = [60, 25, 15];
    [...document.querySelectorAll('.dist-weight')].forEach((w, i) => {
      w.value = vals[i] !== undefined ? vals[i] : 10;
      w.dispatchEvent(new Event('input', { bubbles: true }));
    });
    document.querySelector('#distBody').dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#dNote').value = 'اتوزعت على 3 تطبيقات، هنقيس أول أسبوع.';
  });
  await sleep(900);
  await shot(p, '23-admin-distribute-modal');

  await p.click('#distSave');
  await p.waitForFunction(() => !document.querySelector('.modal-back'), { timeout: 20000 });
  await sleep(1500);
  await shot(p, '24-admin-campaigns-after');

  await p.click('[data-go="payouts"]');
  await p.waitForSelector('#payoutsTable table');
  await sleep(700);
  await shot(p, '25-admin-payouts');

  await p.click('[data-go="publishers"]');
  await p.waitForSelector('#publishersTable table');
  await sleep(500);
  await shot(p, '26-admin-publishers');

  await p.click('[data-go="advertisers"]');
  await p.waitForSelector('#advertisersTable table');
  await sleep(500);
  await shot(p, '27-admin-advertisers');

  const ctxD = await browser.createBrowserContext();
  const pD = await ctxD.newPage();
  await pD.setViewport({ width: 1100, height: 860, deviceScaleFactor: 2 });
  await pD.goto(`${B}/demo/app.html?key=${KEY}`, { waitUntil: 'networkidle0' });
  await pD.waitForSelector('.dmp-banner', { timeout: 15000 });
  await sleep(1500);
  await shot(pD, '28-demo-banner');
  const go = await pD.$('.deal .go');
  if (go) await go.click();
  await pD.waitForSelector('.dmp-overlay', { timeout: 15000 });
  await sleep(1000);
  await shot(pD, '29-demo-after-deal');

  console.log('errors:', errs);
  await browser.close();
  console.log('done');
})().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
