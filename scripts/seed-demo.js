/**
 * بيانات تجريبية للعرض والتطوير.
 *
 *   npm run seed:demo
 *
 * ⚠️ الأرقام اللي بيتعملها هنا (الظهور والنقرات) بيانات مزروعة عشان الرسوم
 * البيانية تبان في العرض — مش ترافيك حقيقي. على سيرفر جديد ابدأ بقاعدة فاضية.
 */
'use strict';
const crypto = require('node:crypto');
const { db, PLATFORM_SHARE_PERCENT } = require('../src/db');

const now = () => new Date().toISOString();
const uid = (p) => p + crypto.randomBytes(12).toString('hex');
const newKey = () => 'dmp_live_' + crypto.randomBytes(18).toString('hex');
const DEMO_PASS = 'DemoPass12345';

function hash(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { salt, hash: crypto.scryptSync(password, salt, 64).toString('hex') };
}

function upsertUser(email, name, role, company, phone) {
  const found = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (found) return found;
  const { salt, hash: h } = hash(DEMO_PASS);
  const id = uid('usr_');
  db.prepare(
    'INSERT INTO users (id, email, name, company, phone, pass_hash, salt, role, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)'
  ).run(id, email, name, company || null, phone || null, h, salt, role, 'active', now());
  console.log('  +', role === 'advertiser' ? 'معلن' : 'صاحب تطبيق', ':', name);
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

function upsertApp(user, name, platform, website) {
  const found = db.prepare('SELECT * FROM apps WHERE user_id = ? AND name = ?').get(user.id, name);
  if (found) return found;
  const id = uid('app_');
  db.prepare(
    'INSERT INTO apps (id, user_id, name, platform, package_id, website, api_key, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(id, user.id, name, platform, null, website || null, newKey(), 'active', now());
  console.log('  + تطبيق:', name, '(' + platform + ')');
  return db.prepare('SELECT * FROM apps WHERE id = ?').get(id);
}

function upsertCampaign(adv, data) {
  const found = db.prepare('SELECT * FROM campaigns WHERE advertiser_id = ? AND title = ?').get(adv.id, data.title);
  if (found) return found;
  const id = uid('cmp_');
  db.prepare(
    `INSERT INTO campaigns (id, advertiser_id, brand, title, body, image_url, click_url, cta, placement,
      budget_cents, contact_name, contact_phone, contact_email, status, admin_note,
      payment_status, payment_method, payment_ref, paid_at, created_at, decided_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    id,
    adv.id,
    data.brand,
    data.title,
    data.body,
    data.image,
    data.click,
    data.cta,
    data.placement,
    Math.round(data.budget * 100),
    adv.name,
    adv.phone || '01000000000',
    adv.email,
    data.status,
    data.admin_note || null,
    data.payment_status || 'unpaid',
    data.payment_method || null,
    data.payment_ref || null,
    data.payment_status === 'paid' ? now() : null,
    now(),
    data.status === 'pending' ? null : now()
  );
  console.log('  + حملة:', data.title, '—', data.status);
  return db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id);
}

function distribute(campaign, apps) {
  const exists = db.prepare('SELECT COUNT(*) AS c FROM campaign_apps WHERE campaign_id = ?').get(campaign.id).c;
  if (exists) return;
  const total = apps.reduce((s, a) => s + a.weight, 0);
  const ins = db.prepare(
    'INSERT INTO campaign_apps (id, campaign_id, app_id, weight, share_percent, status, created_at) VALUES (?,?,?,?,?,?,?)'
  );
  for (const a of apps) {
    const share = +((a.weight / total) * 100).toFixed(2);
    ins.run(uid('ca_'), campaign.id, a.app.id, a.weight, share, 'active', now());
    console.log('    → توزيع:', a.app.name, 'وزن', a.weight, 'نصيب', share + '%');
  }
}

function seedEvents(campaign, app, days, perDay) {
  db.prepare("DELETE FROM events WHERE campaign_id = ? AND app_id = ? AND ua = 'seed'").run(campaign.id, app.id);
  const ins = db.prepare(
    'INSERT INTO events (campaign_id, app_id, type, placement, session_id, ip_hash, ua, created_at) VALUES (?,?,?,?,?,?,?,?)'
  );
  for (let d = days; d >= 0; d--) {
    const base = Date.now() - d * 864e5;
    const imp = Math.max(1, Math.round(perDay * (0.65 + Math.random() * 0.7)));
    for (let i = 0; i < imp; i++) {
      ins.run(campaign.id, app.id, 'impression', campaign.placement, 'seed_' + i, 'seed', 'seed',
        new Date(base - Math.random() * 8 * 3600 * 1000).toISOString());
    }
    const clicks = Math.max(0, Math.round(imp * (0.03 + Math.random() * 0.05)));
    for (let i = 0; i < clicks; i++) {
      ins.run(campaign.id, app.id, 'click', campaign.placement, 'seed_' + i, 'seed', 'seed',
        new Date(base - Math.random() * 8 * 3600 * 1000).toISOString());
    }
  }
}

function rebuildPayouts(campaign) {
  const dist = db.prepare('SELECT * FROM campaign_apps WHERE campaign_id = ?').all(campaign.id);
  const paid = new Set(
    db.prepare("SELECT app_id FROM payouts WHERE campaign_id = ? AND status='paid'").all(campaign.id).map((r) => r.app_id)
  );
  db.prepare("DELETE FROM payouts WHERE campaign_id = ? AND status='pending'").run(campaign.id);
  for (const d of dist) {
    if (paid.has(d.app_id)) continue;
    const app = db.prepare('SELECT * FROM apps WHERE id = ?').get(d.app_id);
    if (!app) continue;
    const appPool = Math.round((campaign.budget_cents * (100 - PLATFORM_SHARE_PERCENT)) / 100);
    const amount = Math.round((appPool * d.share_percent) / 100);
    const stats = db.prepare(
      `SELECT
        (SELECT COUNT(*) FROM events e WHERE e.campaign_id=? AND e.app_id=? AND e.type='impression') AS impressions,
        (SELECT COUNT(*) FROM events e WHERE e.campaign_id=? AND e.app_id=? AND e.type='click') AS clicks`
    ).get(campaign.id, d.app_id, campaign.id, d.app_id);
    db.prepare(
      `INSERT INTO payouts (id, campaign_id, app_id, publisher_id, amount_cents, impressions, clicks, status, created_at)
       VALUES (?,?,?,?,?,?,?,'pending',?)`
    ).run(uid('pay_'), campaign.id, d.app_id, app.user_id, amount, stats.impressions, stats.clicks, now());
  }
}

console.log('بيانات تجريبية...');

/* أصحاب التطبيقات */
const anas = upsertUser('anas.test@example.com', 'أنس أسامة', 'publisher');
const mostafa = upsertUser('mostafa.demo@example.com', 'مصطفى حسن', 'publisher');

const samsar = upsertApp(anas, 'سمسار لعيبة', 'web', 'https://samsartrack.pythonanywhere.com/game');
const blockchain = upsertApp(anas, 'بلوك تشين نيوز', 'android', '');
const kora = upsertApp(mostafa, 'كورة لايف', 'flutter', '');

/* المعلنون */
const sport = upsertUser('sport@demo.example', 'محمد فتحي', 'advertiser', 'متجر الرياضة', '01001234567');
const code = upsertUser('code@demo.example', 'هند سامي', 'advertiser', 'أكاديمية كود', '01109876543');

/* الحملات */
const c1 = upsertCampaign(sport, {
  brand: 'متجر الرياضة',
  title: 'خصم 25% على أحذية الجري',
  body: 'توصيل لكل المحافظات خلال 48 ساعة.',
  image: '/uploads/creative-sport.png',
  click: 'https://example.com/sport',
  cta: 'اتسوّق دلوقتي',
  placement: 'banner',
  budget: 5000,
  status: 'approved',
  admin_note: 'اتوزعت على 3 تطبيقات، هنقيس أسبوع.',
  payment_status: 'paid',
  payment_method: 'whatsapp',
  payment_ref: 'CMP-PAID-1',
});
const c2 = upsertCampaign(code, {
  brand: 'أكاديمية كود',
  title: 'كورس برمجة للأطفال',
  body: 'أونلاين من 8 لـ14 سنة، مجموعات صغيرة.',
  image: '/uploads/creative-code.png',
  click: 'https://example.com/code',
  cta: 'احجز مكان',
  placement: 'native_card',
  budget: 3000,
  status: 'pending',
  payment_status: 'claimed',
  payment_method: 'whatsapp',
  payment_ref: 'CMP-CLAIM',
});
const c3 = upsertCampaign(sport, {
  brand: 'نادي القوة',
  title: 'شهر مجاني لأول 100 مشترك',
  body: 'أقرب فرع ليك على 3 دقايق.',
  image: '/uploads/creative-gym.png',
  click: 'https://example.com/gym',
  cta: 'اشترك دلوقتي',
  placement: 'after_deal',
  budget: 2000,
  status: 'approved',
  payment_status: 'paid',
  payment_method: 'whatsapp',
  payment_ref: 'CMP-PAID-2',
});

const c4 = upsertCampaign(sport, {
  brand: 'متجر الرياضة',
  title: 'عرض الشتاء على الملابس',
  body: 'خصم 20% على كل الجواكيت لحد آخر الشهر.',
  image: '/uploads/creative-sport.png',
  click: 'https://example.com/winter',
  cta: 'اتفرج',
  placement: 'sidebar',
  budget: 1200,
  status: 'pending',
  payment_status: 'unpaid',
});

distribute(c1, [
  { app: samsar, weight: 50 },
  { app: kora, weight: 30 },
  { app: blockchain, weight: 20 },
]);
distribute(c3, [
  { app: samsar, weight: 70 },
  { app: kora, weight: 30 },
]);

seedEvents(c1, samsar, 13, 70);
seedEvents(c1, kora, 13, 28);
seedEvents(c1, blockchain, 13, 14);
seedEvents(c3, samsar, 13, 24);
seedEvents(c3, kora, 13, 10);

rebuildPayouts(c1);
rebuildPayouts(c3);

const total = db.prepare("SELECT COUNT(*) AS c FROM events WHERE type='impression'").get().c;
console.log('خلص ✓ — ظهور تجريبي:', total);
console.log('دخول صاحب تطبيق: anas.test@example.com / ' + DEMO_PASS);
console.log('دخول معلن: sport@demo.example / ' + DEMO_PASS);
console.log('دخول الأدمن: admin@dmp.local / (من ملف .env)');
