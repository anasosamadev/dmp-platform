const puppeteer = require('/home/sandbox/dmp-platform/node_modules/puppeteer-core');
const fs = require('fs');
const OUT = '/downloads/dmp-static';

const pages = [
  ['file:///tmp/filetest/game-local.html', 'file-local'],
  ['file:///tmp/filetest/game-net.html', 'file-net'],
  ['file:///tmp/filetest/game-nodata.html', 'file-nodata']
];

(async () => {
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: true,
    args: ['--no-sandbox', '--font-render-hinting=none', '--lang=ar', '--allow-file-access-from-files=false']
  });
  const report = [];

  for (const [url, name] of pages) {
    const page = await browser.newPage();
    await page.setViewport({ width: 430, height: 760, deviceScaleFactor: 2 });
    const logs = [];
    page.on('console', (m) => logs.push(m.type() + ': ' + m.text()));
    page.on('pageerror', (e) => logs.push('pageerror: ' + e.message));
    page.on('requestfailed', (r) => logs.push('requestfailed: ' + r.url().slice(0, 90)));

    await page.goto(url, { waitUntil: 'networkidle2' });
    await new Promise((r) => setTimeout(r, 1800));

    const info = await page.evaluate(() => {
      const box = document.querySelector('[data-dmp-ad]');
      const img = box ? box.querySelector('.dmp-thumb') : null;
      return {
        hasData: !!(window.DMP_ADS_DATA && window.DMP_ADS_DATA.ads),
        adId: box ? box.getAttribute('data-dmp-ad') : null,
        title: box ? (box.querySelector('.dmp-title') || {}).textContent : null,
        imgSrc: img ? img.src : null,
        imgLoaded: img ? (img.complete && img.naturalWidth > 0) : false,
        source: window.DMPAds ? window.DMPAds.source() : null,
        stats: window.DMPAds ? window.DMPAds.stats().total : null,
        slotHTML: (document.getElementById('ad-slot') || {}).innerHTML ? 'filled' : 'empty'
      };
    });

    await page.screenshot({ path: OUT + '/sdk-file-' + name + '.png' });
    report.push({ name, url, ...info, logs });
    await page.close();
  }

  fs.writeFileSync('/tmp/sdk-file-report.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  await browser.close();
})().catch((e) => { console.error('FAILED', e); process.exit(1); });
