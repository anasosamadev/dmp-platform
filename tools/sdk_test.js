const puppeteer = require('/home/sandbox/dmp-platform/node_modules/puppeteer-core');
const fs = require('fs');

const BASE = 'http://127.0.0.1:8099';
const OUT = '/downloads/dmp-static';

(async () => {
  const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox','--font-render-hinting=none','--lang=ar'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 900, height: 1100, deviceScaleFactor: 1.5 });

  const problems = [];
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push('console.error: ' + m.text());
    if (m.type() === 'warning') problems.push('console.warn: ' + m.text());
  });
  page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
  page.on('requestfailed', (r) => problems.push('requestfailed: ' + r.url() + ' ' + (r.failure() || {}).errorText));

  const report = {};

  await page.goto(BASE + '/sdk/demo.html', { waitUntil: 'networkidle2' });
  await page.waitForSelector('[data-dmp-ad]', { timeout: 8000 });
  await new Promise((r) => setTimeout(r, 1500));

  const first = await page.evaluate(() => {
    const box = document.querySelector('[data-dmp-ad]');
    const img = box.querySelector('.dmp-thumb');
    return {
      adId: box.getAttribute('data-dmp-ad'),
      classes: box.className,
      title: (box.querySelector('.dmp-title') || {}).textContent,
      cta: (box.querySelector('.dmp-cta') || {}).textContent,
      ctaHref: (box.querySelector('.dmp-cta') || {}).href,
      imgSrc: img ? img.src : null,
      imgLoaded: img ? (img.complete && img.naturalWidth > 0) : false,
      waHref: (box.querySelector('.dmp-wa') || {}).href || null,
      boxRect: box.getBoundingClientRect().toJSON(),
      stats: window.DMPAds.stats(),
      feedUrl: window.DMPAds.feedUrl()
    };
  });
  report.first = first;
  await page.screenshot({ path: OUT + '/sdk-1-page.png', fullPage: true });

  // باقي المواضع في نفس الصفحة
  await page.evaluate(() => {
    ['card', 'side', 'full'].forEach((id, i) => {
      const d = document.createElement('div');
      d.id = 'slot-' + id;
      d.style.cssText = 'margin:16px 0;max-width:520px';
      document.querySelector('.wrap').appendChild(d);
    });
    return true;
  });
  const placements = [
    ['native_card', 'card'],
    ['sidebar', 'side'],
    ['after_deal', 'full']
  ];
  for (const [placement, id] of placements) {
    await page.evaluate((p, i) => window.DMPAds.mount({ placement: p, slot: '#slot-' + i, force: true }), placement, id);
    await new Promise((r) => setTimeout(r, 700));
    const h = await page.$('#slot-' + id);
    await h.screenshot({ path: OUT + '/sdk-2-' + placement + '.png' });
  }

  // التدوير: إعادة تحميل 8 مرات ومراقبة الإعلان الظاهر
  const seen = [];
  for (let i = 0; i < 8; i++) {
    await page.goto(BASE + '/sdk/demo.html', { waitUntil: 'networkidle2' });
    await page.waitForSelector('[data-dmp-ad]', { timeout: 8000 });
    seen.push(await page.evaluate(() => document.querySelector('[data-dmp-ad]').getAttribute('data-dmp-ad')));
  }
  report.rotation = seen;

  // النقر: نفتح الصفحة، نضغط الزر، ونتأكد إن العدّاد زاد
  await page.goto(BASE + '/sdk/demo.html', { waitUntil: 'networkidle2' });
  await page.waitForSelector('[data-dmp-ad] .dmp-cta', { timeout: 8000 });
  await new Promise((r) => setTimeout(r, 1500));
  const before = await page.evaluate(() => window.DMPAds.stats());
  const [popup] = await Promise.all([
    new Promise((res) => page.once('popup', res)),
    page.click('[data-dmp-ad] .dmp-cta')
  ]);
  const popupUrl = popup ? popup.url() : null;
  if (popup) await popup.close();
  await new Promise((r) => setTimeout(r, 300));
  const after = await page.evaluate(() => window.DMPAds.stats());
  report.click = { before: before.total, after: after.total, popupUrl };

  // الموضع اللي مالوش إعلان: لازم ميبانش حاجة ولا يحصل خطأ
  await page.goto(BASE + '/sdk/demo.html', { waitUntil: 'networkidle2' });
  await new Promise((r) => setTimeout(r, 800));
  const empty = await page.evaluate(async () => {
    const d = document.createElement('div');
    d.id = 'slot-empty';
    document.querySelector('.wrap').appendChild(d);
    const ad = await window.DMPAds.mount({ placement: 'nope_slot', slot: '#slot-empty', force: true });
    return { returned: ad, html: d.innerHTML };
  });
  report.noFill = empty;

  report.problems = problems;
  fs.writeFileSync('/tmp/sdk-report.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  await browser.close();
})().catch((e) => {
  console.error('FAILED', e);
  process.exit(1);
});
