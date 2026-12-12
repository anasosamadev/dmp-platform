const puppeteer = require('/home/sandbox/dmp-platform/node_modules/puppeteer-core');
const fs = require('fs');

const OUT = '/downloads/dmp-shots';
const B = 'http://localhost:8090';
const KEY = process.env.DMP_KEY;
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function shot(page, name, opts) {
  await sleep(450);
  await page.screenshot({ path: `${OUT}/${name}.png`, ...(opts || {}) });
  console.log('  ✓ ' + name);
}

async function setVal(page, sel, val) {
  await page.waitForSelector(sel, { visible: true });
  await page.$eval(
    sel,
    (el, v) => {
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    },
    val
  );
}

(async () => {
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: true,
    args: ['--no-sandbox', '--font-render-hinting=none', '--lang=ar', '--disable-dev-shm-usage'],
  });

  /* 1 — الموقع التعريفي */
  const ctxL = await browser.createBrowserContext();
  const pL = await ctxL.newPage();
  await pL.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await pL.goto(B + '/', { waitUntil: 'networkidle0' });
  await shot(pL, '01-landing-hero');
  await pL.screenshot({ path: `${OUT}/02-landing-full.png`, fullPage: true });
  console.log('  ✓ 02-landing-full');

  const pM = await ctxL.newPage();
  await pM.setViewport({ width: 390, height: 844, deviceScaleFactor: 2 });
  await pM.goto(B + '/', { waitUntil: 'networkidle0' });
  await shot(pM, '03-landing-mobile');

  /* 2 — تسجيل معلن */
  const ctxAdv = await browser.createBrowserContext();
  const pAdv = await ctxAdv.newPage();
  await pAdv.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await pAdv.goto(B + '/client/register-advertiser.html', { waitUntil: 'networkidle0' });
  await setVal(pAdv, '#name', 'كريم عادل');
  await setVal(pAdv, '#company', 'مطعم بيتزا كريم');
  await setVal(pAdv, '#email', `karim.${Date.now().toString().slice(-6)}@example.com`);
  await setVal(pAdv, '#phone', '01098765432');
  await setVal(pAdv, '#password', 'KarimDemo12345');
  await shot(pAdv, '04-client-register-advertiser');

  /* 3 — لوحة صاحب التطبيق */
  const ctxP = await browser.createBrowserContext();
  const pP = await ctxP.newPage();
  await pP.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await pP.goto(B + '/client/login.html', { waitUntil: 'networkidle0' });
  await setVal(pP, '#email', 'anas.test@example.com');
  await setVal(pP, '#password', 'DemoPass12345');
  await shot(pP, '05-client-login');
  await Promise.all([pP.waitForNavigation({ waitUntil: 'networkidle0' }), pP.click('#submitBtn')]);
  await pP.waitForSelector('.app-card', { timeout: 20000 });
  await sleep(800);
  await shot(pP, '06-publisher-dashboard');

  await Promise.all([pP.waitForNavigation({ waitUntil: 'networkidle0' }), pP.click('.app-card .btn-soft')]);
  await pP.waitForSelector('#langChips');
  await sleep(600);
  await shot(pP, '07-app-overview');

  await pP.click('[data-tab="install"]');
  await sleep(500);
  await shot(pP, '08-app-install');

  await pP.click('[data-tab="campaigns"]');
  await sleep(500);
  await shot(pP, '09-app-campaigns');

  await pP.click('[data-tab="payouts"]');
  await sleep(500);
  await shot(pP, '10-app-payouts');

  /* 4 — لوحة المعلن + الدفع */
  const ctxAd = await browser.createBrowserContext();
  const pAd = await ctxAd.newPage();
  await pAd.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await pAd.goto(B + '/client/login.html', { waitUntil: 'networkidle0' });
  await setVal(pAd, '#email', 'sport@demo.example');
  await setVal(pAd, '#password', 'DemoPass12345');
  await Promise.all([pAd.waitForNavigation({ waitUntil: 'networkidle0' }), pAd.click('#submitBtn')]);
  await pAd.waitForSelector('#campaignsTable table', { timeout: 20000 });
  await sleep(800);
  await shot(pAd, '11-advertiser-dashboard');

  await pAd.click('#newCampaignBtn');
  await pAd.waitForSelector('#cTitle', { visible: true });
  await setVal(pAd, '#cBrand', 'متجر الرياضة');
  await pAd.select('#cPlacement', 'native_card');
  await setVal(pAd, '#cTitle', 'جاكيت شتوي بخصم 30%');
  await setVal(pAd, '#cBody', 'دفا وشياكة، ومقاسات لكل الأعمار.');
  await setVal(pAd, '#cClick', 'https://example.com/jacket');
  await setVal(pAd, '#cCta', 'اتفرج دلوقتي');
  await setVal(pAd, '#cImage', `${B}/uploads/creative-sport.png`);
  await setVal(pAd, '#cBudget', '1500');
  await setVal(pAd, '#cPhone', '01001234567');
  await sleep(600);
  await shot(pAd, '12-advertiser-new-campaign');
  await pAd.evaluate(() => document.querySelector('.modal-back')?.remove());
  await sleep(300);

  // شاشة الدفع (زر "ادفع الآن" في صف الحملة غير المدفوعة)
  await pAd.evaluate(() => {
    const btn = [...document.querySelectorAll('#campaignsTable button')].find((b) => b.textContent.includes('ادفع الآن'));
    if (btn) btn.click();
  });
  await pAd.waitForSelector('#waBtn', { visible: true, timeout: 20000 });
  await sleep(800);
  await shot(pAd, '13-advertiser-payment');

  // تفاصيل حملة مدفوعة
  await pAd.evaluate(() => document.querySelector('.modal-back')?.remove());
  await sleep(300);
  await pAd.evaluate(() => {
    const btn = [...document.querySelectorAll('#campaignsTable .btn-ghost')].pop();
    if (btn) btn.click();
  });
  await pAd.waitForSelector('.modal', { visible: true, timeout: 20000 });
  await sleep(700);
  await shot(pAd, '14-advertiser-campaign-detail');
  await pAd.evaluate(() => document.querySelector('.modal-back')?.remove());

  /* 5 — بوابة الإدارة: تأكيد الدفع ثم التوزيع */
  const ctxM = await browser.createBrowserContext();
  const pM2 = await ctxM.newPage();
  await pM2.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await pM2.goto(B + '/admin/login.html', { waitUntil: 'networkidle0' });
  await setVal(pM2, '#email', 'admin@dmp.local');
  await setVal(pM2, '#password', 'dmp-admin-2026');
  await shot(pM2, '15-admin-login');
  await Promise.all([pM2.waitForNavigation({ waitUntil: 'networkidle0' }), pM2.click('#submitBtn')]);
  await pM2.waitForSelector('#topApps table', { timeout: 20000 });
  await sleep(800);
  await shot(pM2, '16-admin-overview');

  await pM2.click('[data-go="campaigns"]');
  await pM2.waitForSelector('#campTable table');
  await sleep(700);
  await shot(pM2, '17-admin-campaigns-pending');

  // تأكيد الدفع
  await pM2.evaluate(() => {
    const btn = [...document.querySelectorAll('#campTable button')].find((b) => b.textContent.includes('تأكيد الدفع'));
    if (btn) btn.click();
  });
  await pM2.waitForSelector('#payConfirm', { visible: true, timeout: 20000 });
  await sleep(800);
  await shot(pM2, '18-admin-payment-review');

  await pM2.click('#payConfirm');
  await pM2.waitForFunction(() => !document.querySelector('.modal-back'), { timeout: 20000 });
  await sleep(1200);

  // توزيع
  await pM2.evaluate(() => {
    const row = [...document.querySelectorAll('#campTable tbody tr')].find((r) => r.textContent.includes('كورس برمجة'));
    const btn = row && [...row.querySelectorAll('.btn')].find((b) => b.textContent.includes('توزيع'));
    if (btn) btn.click();
  });
  await pM2.waitForSelector('#distBody', { visible: true, timeout: 20000 });
  await sleep(900);
  await pM2.evaluate(() => {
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
  await shot(pM2, '19-admin-distribute-modal');

  await pM2.click('#distSave');
  await pM2.waitForFunction(() => !document.querySelector('.modal-back'), { timeout: 20000 });
  await sleep(1400);
  await shot(pM2, '20-admin-campaigns-after');

  await pM2.click('[data-go="payouts"]');
  await pM2.waitForSelector('#payoutsTable table');
  await sleep(700);
  await shot(pM2, '21-admin-payouts');

  await pM2.click('[data-go="publishers"]');
  await pM2.waitForSelector('#publishersTable table');
  await sleep(500);
  await shot(pM2, '22-admin-publishers');

  await pM2.click('[data-go="advertisers"]');
  await pM2.waitForSelector('#advertisersTable table');
  await sleep(500);
  await shot(pM2, '23-admin-advertisers');

  /* 6 — تسجيل صاحب تطبيق جديد (بعد شاشات الإدارة) */
  const ctxA = await browser.createBrowserContext();
  const pA = await ctxA.newPage();
  await pA.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await pA.goto(B + '/client/register.html', { waitUntil: 'networkidle0' });
  await setVal(pA, '#name', 'سارة محمود');
  await setVal(pA, '#email', `sara.${Date.now().toString().slice(-6)}@example.com`);
  await setVal(pA, '#password', 'SaraDemo12345');
  await shot(pA, '24-client-register-publisher');
  await Promise.all([pA.waitForNavigation({ waitUntil: 'networkidle0' }), pA.click('#submitBtn')]);
  await pA.waitForSelector('#stApps');
  await sleep(700);
  await shot(pA, '25-publisher-dashboard-empty');

  await pA.click('#addAppBtn');
  await pA.waitForSelector('#appName', { visible: true });
  await setVal(pA, '#appName', 'لعبة الذكاء');
  await pA.select('#appPlatform', 'unity');
  await setVal(pA, '#appPkg', 'com.sara.quiz');
  await shot(pA, '26-add-app-modal');
  await Promise.all([pA.waitForNavigation({ waitUntil: 'networkidle0' }), pA.click('#addSubmit')]);
  await pA.waitForFunction(() => document.body.innerText.includes('مفتاح الـAPI'));
  await sleep(600);
  await shot(pA, '27-app-created');

  /* 7 — التطبيق التجريبي */
  const ctxD = await browser.createBrowserContext();
  const pD = await ctxD.newPage();
  await pD.setViewport({ width: 1100, height: 860, deviceScaleFactor: 2 });
  await pD.goto(`${B}/demo/app.html?key=${KEY}`, { waitUntil: 'domcontentloaded' });
  await pD.waitForSelector('.dmp-banner', { timeout: 15000 });
  await sleep(1500);
  await shot(pD, '28-demo-banner');
  const go = await pD.$('.deal .go');
  if (go) await go.click();
  await pD.waitForSelector('.dmp-overlay', { timeout: 15000 });
  await sleep(1000);
  await shot(pD, '29-demo-after-deal');

  await browser.close();
  console.log('done');
})().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
