const puppeteer = require('/home/sandbox/dmp-platform/node_modules/puppeteer-core');
const fs = require('fs');
const OUT = '/downloads/dmp-ui2';
const B = 'http://127.0.0.1:8142';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function login(page, email, pass, scope) {
  await page.goto(B + '/client/login.html', { waitUntil: 'networkidle2' });
  return page.evaluate(async (e, p, s) => {
    const res = await fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: e, password: p, scope: s || 'client' }), credentials: 'same-origin' });
    return res.status;
  }, email, pass, scope);
}

(async () => {
  const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox', '--font-render-hinting=none', '--lang=ar'] });
  const rep = { steps: [], problems: [] };
  const watch = (pg, tag) => { pg.on('pageerror', (e) => rep.problems.push(tag + ': ' + e.message)); pg.on('console', (m) => { if (m.type() === 'error') rep.problems.push(tag + ' console: ' + m.text()); }); };

  const c1 = await browser.createBrowserContext();
  const adv = await c1.newPage();
  await adv.setViewport({ width: 1440, height: 950, deviceScaleFactor: 1.4 });
  watch(adv, 'advertiser');
  await login(adv, 'sport@demo.example', 'DemoPass12345');
  await adv.goto(B + '/client/advertiser.html', { waitUntil: 'networkidle2' });
  await sleep(800);
  await adv.evaluate(() => document.getElementById('newBtn').click());
  await sleep(400);
  await adv.evaluate(() => {
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    set('rTitle', 'عرض الجمعة البيضاء على الملابس');
    set('rBrand', 'متجر الرياضة');
    set('rBody', 'خصم 40% على كل الملابس لمدة 3 أيام بس.');
    set('rClick', 'https://example.com/black-friday');
    set('rCta', 'اتسوّق دلوقتي');
    set('rBudget', '800');
    set('rDuration', '5');
    set('rObjective', 'زيادة مبيعات نهاية الأسبوع');
    set('rCName', 'محمد فتحي');
    set('rCPhone', '01001234567');
    set('rCEmail', 'sport@demo.example');
  });
  await adv.screenshot({ path: OUT + '/c1-advertiser-new-request.png', fullPage: true });
  await adv.evaluate(() => document.getElementById('rSave').click());
  await sleep(1200);
  const created = await adv.evaluate(async () => {
    const r = await fetch('/api/requests'); const d = await r.json();
    const list = d.requests || [];
    return list[0] ? { id: list[0].id, title: list[0].title, status: list[0].status, pay: list[0].payment_status, budget: list[0].budget } : null;
  });
  rep.steps.push({ step: 'المعلن أنشأ طلب', created });
  await adv.screenshot({ path: OUT + '/c2-advertiser-after-create.png', fullPage: true });

  await adv.evaluate(() => { const b = [...document.querySelectorAll('#reqTable tbody tr button')].find((x) => x.textContent.trim() === 'ادفع'); if (b) b.click(); });
  await sleep(900);
  await adv.screenshot({ path: OUT + '/c3-advertiser-pay.png', fullPage: false });
  const wa = await adv.evaluate(() => { const k = document.querySelector('.modal .keybox'); return k ? k.textContent.trim() : null; });
  rep.steps.push({ step: 'رابط الواتساب', wa: wa ? wa.slice(0, 70) + '…' : null });
  await adv.evaluate(() => { const b = document.querySelector('.modal [data-close]'); if (b) b.click(); });

  const c2 = await browser.createBrowserContext();
  const adm = await c2.newPage();
  await adm.setViewport({ width: 1500, height: 1000, deviceScaleFactor: 1.4 });
  watch(adm, 'admin');
  await login(adm, 'admin@dmp.local', 'TestPass123456', 'admin');
  await adm.goto(B + '/admin/dashboard.html', { waitUntil: 'networkidle2' });
  await sleep(900);
  await adm.evaluate(() => document.querySelector('[data-nav="req"]').click());
  await sleep(800);
  await adm.evaluate(() => { const b = [...document.querySelectorAll('#reqFilters .chip')].find((x) => x.dataset.st === 'all'); if (b) b.click(); });
  await sleep(800);

  const openRow = async () => {
    await adm.evaluate(() => {
      const rows = [...document.querySelectorAll('#reqTable tbody tr')];
      const row = rows.find((r) => r.textContent.includes('الجمعة البيضاء')) || rows[0];
      const b = row && row.querySelector('button');
      if (b) b.click();
    });
    await sleep(900);
  };
  const clickAct = async (act) => {
    await adm.evaluate((a) => { const b = document.querySelector('.modal [data-act="' + a + '"]'); if (b) b.click(); }, act);
    await sleep(1200);
  };

  await openRow();
  await adm.screenshot({ path: OUT + '/c4-admin-review.png', fullPage: false });
  await clickAct('pay');
  await openRow();
  await clickAct('approve');
  await openRow();
  await adm.screenshot({ path: OUT + '/c5-admin-approved.png', fullPage: false });
  await adm.evaluate(() => {
    const tr = document.querySelector('[data-add]');
    if (!tr) return;
    tr.querySelector('[data-f="pick"]').checked = true;
    tr.querySelector('[data-f="rate"]').value = '100';
    tr.querySelector('[data-f="weight"]').value = '100';
  });
  await adm.evaluate(() => { const m = document.querySelector('.modal'); if (m) m.scrollTop = 1600; });
  await sleep(300);
  await adm.screenshot({ path: OUT + '/c6-admin-distribute-form.png', fullPage: false });
  await adm.evaluate(() => document.getElementById('distGo').click());
  await sleep(1400);
  await adm.screenshot({ path: OUT + '/c7-admin-after-distribute.png', fullPage: false });
  const state = await adm.evaluate(async () => {
    const r = await fetch('/api/admin/requests?status=all'); const d = await r.json();
    const row = (d.requests || []).find((x) => x.title.includes('الجمعة البيضاء'));
    return row ? { status: row.status, pay: row.payment_status, games: row.apps_count, budget: row.budget } : null;
  });
  rep.steps.push({ step: 'الأدمن: دفع + قبول + توزيع', state });

  const api = await adm.evaluate(async () => {
    try {
      const gr = await fetch('/api/admin/games');
      const g = await gr.json();
      const game = (g.games || [])[0];
      const adr = await fetch('/api/v1/ad?key=' + encodeURIComponent(game.api_key) + '&placement=banner');
      const ad = await adr.json();
      return { game: game.name, status: adr.status, ad: ad.ad ? ad.ad.title : null, reason: ad.reason || null };
    } catch (e) { return { error: String(e) }; }
  });
  rep.steps.push({ step: 'الـAPI بيرجع الإعلان للعبة', api });

  const traffic = await adm.evaluate(async () => {
    const out = { imp: 0, clk: 0, errors: [] };
    try {
      const r = await fetch('/api/admin/requests?status=all'); const d = await r.json();
      const row = (d.requests || []).find((x) => x.title.includes('الجمعة البيضاء'));
      const g = await (await fetch('/api/admin/games')).json();
      const game = (g.games || [])[0];
      for (let i = 0; i < 20; i++) {
        try { const res = await fetch('/api/v1/i/' + row.id + '?key=' + encodeURIComponent(game.api_key) + '&s=c' + i); if (res.ok) out.imp++; } catch (e) { out.errors.push('i' + i + ':' + e); }
      }
      for (let i = 0; i < 4; i++) {
        try { const res = await fetch('/api/v1/c/' + row.id + '?key=' + encodeURIComponent(game.api_key) + '&s=c' + i, { redirect: 'manual' }); if (res.ok) out.clk++; } catch (e) { out.errors.push('c' + i + ':' + e); }
      }
    } catch (e) { out.errors.push(String(e)); }
    return out;
  });
  rep.steps.push({ step: 'ترافيك تجريبي', traffic });

  await adm.evaluate(() => document.querySelector('[data-nav="money"]').click());
  await sleep(1000);
  await adm.screenshot({ path: OUT + '/c8-admin-earnings.png', fullPage: true });
  const money = await adm.evaluate(async () => {
    const d = await (await fetch('/api/admin/earnings')).json();
    return (d.earnings || []).filter((r) => (r.request_title || '').includes('الجمعة البيضاء')).map((r) => ({ game: r.game_name, amount: r.amount, status: r.status, imp: r.impressions, clk: r.clicks }));
  });
  rep.steps.push({ step: 'سجل الأرباح', money });

  const c3 = await browser.createBrowserContext();
  const pub = await c3.newPage();
  await pub.setViewport({ width: 1440, height: 950, deviceScaleFactor: 1.4 });
  watch(pub, 'publisher');
  await login(pub, 'anas.test@example.com', 'DemoPass12345');
  const gid = await pub.evaluate(async () => { const d = await (await fetch('/api/games')).json(); return (d.games || [])[0].id; });
  await pub.goto(B + '/client/app.html?id=' + gid, { waitUntil: 'networkidle2' });
  await sleep(900);
  await pub.evaluate(() => document.querySelector('[data-tab="ads"]').click());
  await sleep(500);
  await pub.screenshot({ path: OUT + '/c9-publisher-ads.png', fullPage: true });
  await pub.evaluate(() => document.querySelector('[data-tab="money"]').click());
  await sleep(500);
  await pub.screenshot({ path: OUT + '/c10-publisher-earnings.png', fullPage: true });
  const pubView = await pub.evaluate(async () => (await (await fetch('/api/publisher/overview')).json()).totals);
  rep.steps.push({ step: 'لوحة صاحب اللعبة', pubView });

  fs.writeFileSync('/tmp/cycle-report.json', JSON.stringify(rep, null, 2));
  console.log(JSON.stringify(rep, null, 2));
  await browser.close();
})().catch((e) => { console.error('FAILED', e); process.exit(1); });
