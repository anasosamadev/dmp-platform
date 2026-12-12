'use strict';
/**
 * «مصمم يبقى مبرمج» — سيرفر شبكة الإعلانات
 * Node.js خالص، بدون أي مكتبات خارجية (HTTP + crypto + node:sqlite).
 *
 * الأدوار:
 *   publisher  صاحب تطبيق/لعبة → يسجل، يضيف تطبيقه، ياخد مفتاح + كود، ويستلم نصيبه من الأرباح
 *   advertiser معلن/شركة       → يسجل، يعمل حملة إعلانية، ويستنى الموافقة والتوزيع
 *   admin      الإدارة          → تراجع الحملات، تقبلها، وتوزّعها على التطبيقات بأوزان
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  db,
  ROOT,
  PLATFORM_SHARE_PERCENT,
  UPLOAD_DIR,
  DB_PATH,
  PLACEMENTS,
  PLATFORMS,
  ROLE_LABELS,
  CAMPAIGN_STATUS,
  PAYMENT_STATUS,
  placementByKey,
} = require('./db');

/* ------------------------------------------------------------------ */
/* إعدادات                                                             */
/* ------------------------------------------------------------------ */
function loadEnv() {
  const p = path.join(ROOT, '.env');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
    if (/^\s*#/.test(line)) continue;
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    if (process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
loadEnv();

const PORT = Number(process.env.PORT) || 8090;
const HOST = process.env.HOST || '0.0.0.0';
const SESSION_DAYS = 30;
const COOKIES = { client: 'dmp_client', admin: 'dmp_admin' };
/** ديمو فقط: دخول تلقائي لبوابة الإدارة من غير باسورد. اقفله بـ ADMIN_AUTO_LOGIN=0 */
const ADMIN_AUTO_LOGIN = String(process.env.ADMIN_AUTO_LOGIN || '0') === '1';
const MAX_UPLOAD = 3 * 1024 * 1024;

/* ------------------------------------------------------------------ */
/* أدوات                                                               */
/* ------------------------------------------------------------------ */
const nowISO = () => new Date().toISOString();
const uid = (p = '') => p + crypto.randomBytes(12).toString('hex');
const newApiKey = () => 'dmp_live_' + crypto.randomBytes(18).toString('hex');
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function hashPassword(password, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  return { salt, hash: crypto.scryptSync(password, salt, 64).toString('hex') };
}
function checkPassword(password, salt, hash) {
  const a = crypto.scryptSync(password, salt, 64);
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function send(res, status, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  res.writeHead(status, { 'Content-Length': buf.length, ...headers });
  res.end(buf);
}
function sendJSON(res, status, obj, headers = {}) {
  send(res, status, JSON.stringify(obj), {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
}

function readBody(req, limit = MAX_UPLOAD) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('payload_too_large'), { code: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJSON(req, limit = 512 * 1024) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw Object.assign(new Error('bad_json'), { code: 400 });
  }
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function setCookie(res, name, value, opts = {}) {
  const bits = [`${name}=${encodeURIComponent(value)}`, `Path=${opts.path || '/'}`];
  if (opts.maxAge !== undefined) bits.push(`Max-Age=${opts.maxAge}`);
  if (opts.httpOnly !== false) bits.push('HttpOnly');
  bits.push('SameSite=Lax');
  if (opts.secure) bits.push('Secure');
  const prev = res.getHeader('Set-Cookie');
  const list = prev ? (Array.isArray(prev) ? prev.slice() : [prev]) : [];
  list.push(bits.join('; '));
  res.setHeader('Set-Cookie', list);
}

const clearCookie = (res, name) => setCookie(res, name, '', { maxAge: 0 });

function baseUrl(req) {
  if (process.env.BASE_URL) return process.env.BASE_URL.replace(/\/$/, '');
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${req.headers.host || 'localhost:' + PORT}`;
}

function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  if (xf) return String(xf).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function money(cents) {
  return Math.round(Number(cents || 0)) / 100;
}

/* ------------------------------------------------------------------ */
/* حد استخدام                                                          */
/* ------------------------------------------------------------------ */
const buckets = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now();
  const rec = buckets.get(key);
  if (!rec || now > rec.reset) {
    buckets.set(key, { count: 1, reset: now + windowMs });
    return true;
  }
  rec.count += 1;
  return rec.count <= max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of buckets) if (now > v.reset) buckets.delete(k);
}, 60000).unref();

/* ------------------------------------------------------------------ */
/* جلسات                                                               */
/* ------------------------------------------------------------------ */
function createSession(userId, req, res, scope = 'client') {
  const token = crypto.randomBytes(32).toString('hex');
  const csrf = crypto.randomBytes(16).toString('hex');
  const now = new Date();
  const exp = new Date(now.getTime() + SESSION_DAYS * 864e5);
  db.prepare(
    'INSERT INTO sessions (token, user_id, scope, csrf, ip, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(token, userId, scope, csrf, sha(clientIp(req)).slice(0, 16), now.toISOString(), exp.toISOString());
  setCookie(res, COOKIES[scope] || COOKIES.client, token, { maxAge: SESSION_DAYS * 86400 });
  return { token, csrf, scope };
}

function sessionFrom(req) {
  const cookies = parseCookies(req);
  for (const scope of ['admin', 'client']) {
    const token = cookies[COOKIES[scope]];
    if (!token) continue;
    const row = db.prepare('SELECT * FROM sessions WHERE token = ?').get(token);
    if (!row) continue;
    if (new Date(row.expires_at).getTime() < Date.now()) {
      db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
      continue;
    }
    return { ...row, scope: row.scope || scope };
  }
  return null;
}

function userById(id) {
  const u = db
    .prepare('SELECT id, email, name, company, phone, role, status, created_at FROM users WHERE id = ?')
    .get(id);
  return u || null;
}

/* ------------------------------------------------------------------ */
/* مستخدم الأدمن الافتراضي                                             */
/* ------------------------------------------------------------------ */
(function seedAdmin() {
  const email = (process.env.ADMIN_EMAIL || 'admin@dmp.local').toLowerCase();
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(email)) return;
  const password = process.env.ADMIN_PASSWORD || crypto.randomBytes(12).toString('base64url');
  const { salt, hash } = hashPassword(password);
  db.prepare(
    'INSERT INTO users (id, email, name, company, phone, pass_hash, salt, role, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)'
  ).run(
    uid('usr_'),
    email,
    process.env.ADMIN_NAME || 'إدارة المنصة',
    null,
    null,
    hash,
    salt,
    'admin',
    'active',
    nowISO()
  );
  console.log(`[seed] تم إنشاء حساب الأدمن: ${email}`);
})();

/* ------------------------------------------------------------------ */
/* راوتر                                                               */
/* ------------------------------------------------------------------ */
const routes = [];
function route(method, pattern, handler) {
  const keys = [];
  const re = new RegExp(
    '^' +
      pattern
        .split('/')
        .map((seg) => {
          if (seg.startsWith(':')) {
            keys.push(seg.slice(1));
            return '/([^/]+)';
          }
          return seg ? '/' + seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '';
        })
        .join('') +
      '$'
  );
  routes.push({ method, re, keys, handler });
}
const GET = (p, h) => route('GET', p, h);
const POST = (p, h) => route('POST', p, h);
const PATCH = (p, h) => route('PATCH', p, h);

/* ------------------------------------------------------------------ */
/* تسجيل ودخول                                                         */
/* ------------------------------------------------------------------ */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

POST('/api/auth/register', async ({ req, res, body }) => {
  if (!rateLimit('reg:' + clientIp(req), 20, 3600_000))
    return sendJSON(res, 429, { error: 'too_many_requests' });

  const role = body.role === 'advertiser' ? 'advertiser' : 'publisher';
  const name = String(body.name || '').trim();
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  const company = String(body.company || '').trim() || null;
  const phone = String(body.phone || '').trim() || null;

  if (name.length < 2)
    return sendJSON(res, 400, { error: 'name_invalid', message: 'اكتب اسمك (حرفين على الأقل).' });
  if (!EMAIL_RE.test(email))
    return sendJSON(res, 400, { error: 'email_invalid', message: 'الإيميل مش صحيح.' });
  if (password.length < 8)
    return sendJSON(res, 400, { error: 'password_short', message: 'الباسورد لازم 8 حروف على الأقل.' });
  if (role === 'advertiser' && (!company || company.length < 2))
    return sendJSON(res, 400, { error: 'company_required', message: 'اكتب اسم الشركة أو العلامة التجارية.' });
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(email))
    return sendJSON(res, 409, { error: 'email_taken', message: 'الإيميل ده مسجل قبل كده.' });

  const { salt, hash } = hashPassword(password);
  const id = uid('usr_');
  db.prepare(
    'INSERT INTO users (id, email, name, company, phone, pass_hash, salt, role, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)'
  ).run(id, email, name, company, phone, hash, salt, role, 'active', nowISO());

  const { csrf } = createSession(id, req, res, 'client');
  sendJSON(res, 201, { ok: true, user: userById(id), scope: 'client', csrf });
});

POST('/api/auth/login', async ({ req, res, body }) => {
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  const scope = body.scope === 'admin' ? 'admin' : 'client';
  if (!rateLimit('login:' + clientIp(req) + ':' + email, 12, 900_000))
    return sendJSON(res, 429, { error: 'too_many_attempts', message: 'محاولات كتير. جرب بعد ربع ساعة.' });

  const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!row || !checkPassword(password, row.salt, row.pass_hash))
    return sendJSON(res, 401, { error: 'bad_credentials', message: 'الإيميل أو الباسورد غلط.' });
  if (row.status !== 'active')
    return sendJSON(res, 403, { error: 'account_disabled', message: 'الحساب موقوف. كلم الدعم.' });
  if (scope === 'admin' && row.role !== 'admin')
    return sendJSON(res, 403, { error: 'not_admin', message: 'الحساب ده مش حساب إدارة.' });
  if (scope === 'client' && row.role === 'admin')
    return sendJSON(res, 403, { error: 'use_admin_portal', message: 'حساب الإدارة بيدخل من بوابة الإدارة.' });

  const { csrf } = createSession(row.id, req, res, scope);
  sendJSON(res, 200, { ok: true, user: userById(row.id), scope, csrf });
});

POST('/api/auth/logout', async ({ res, session }) => {
  if (session) db.prepare('DELETE FROM sessions WHERE token = ?').run(session.token);
  clearCookie(res, COOKIES.client);
  clearCookie(res, COOKIES.admin);
  sendJSON(res, 200, { ok: true });
});

GET('/api/me', async ({ res, user, session }) => {
  if (!user) return sendJSON(res, 401, { error: 'unauthorized' });
  sendJSON(res, 200, { ok: true, user, scope: session.scope || 'client', csrf: session.csrf });
});

GET('/api/admin/auto-login', async ({ req, res }) => {
  if (!ADMIN_AUTO_LOGIN) return sendJSON(res, 404, { error: 'not_found' });
  const admin = db.prepare("SELECT * FROM users WHERE role = 'admin' AND status = 'active' ORDER BY created_at LIMIT 1").get();
  if (!admin) return sendJSON(res, 404, { error: 'no_admin' });
  const { csrf } = createSession(admin.id, req, res, 'admin');
  sendJSON(res, 200, { ok: true, user: userById(admin.id), scope: 'admin', csrf });
});

GET('/api/meta', async ({ res }) => {
  sendJSON(res, 200, {
    ok: true,
    placements: PLACEMENTS,
    platforms: PLATFORMS,
    roles: ROLE_LABELS,
    campaign_status: CAMPAIGN_STATUS,
    platform_share_percent: PLATFORM_SHARE_PERCENT,
    admin_auto_login: ADMIN_AUTO_LOGIN,
  });
});

/* ------------------------------------------------------------------ */
/* طرق الدفع (دفع مقدم قبل تشغيل الحملة)                                */
/* ------------------------------------------------------------------ */
const PAY_WHATSAPP = String(process.env.PAY_WHATSAPP || '201158501482').replace(/[^0-9]/g, '');

function campaignCode(id) {
  return 'CMP-' + String(id).slice(-6).toUpperCase();
}

/** رسالة واتساب جاهزة لصاحب المنصة */
function paymentMessage(c) {
  return [
    'مرحبًا، عايز أدفع حملة إعلانية على منصة «مصمم يبقى مبرمج».',
    'رقم الحملة: ' + campaignCode(c.id),
    'اسم الحملة: ' + c.title,
    'المبلغ: ' + money(c.budget_cents).toLocaleString('en-US') + ' ج.م',
    'هبعت التحويل وأبعت صورة الإيصال هنا.',
  ].join('\n');
}

function whatsappLink(text) {
  return 'https://wa.me/' + PAY_WHATSAPP + '?text=' + encodeURIComponent(text);
}

GET('/api/payment-info', async ({ res, user }) => {
  if (!requireRole(res, user, 'advertiser')) return;
  sendJSON(res, 200, {
    ok: true,
    whatsapp: PAY_WHATSAPP,
    display: '+' + PAY_WHATSAPP,
  });
});

/* ------------------------------------------------------------------ */
/* أدوات مشتركة                                                        */
/* ------------------------------------------------------------------ */
function requireRole(res, user, role) {
  if (!user) {
    sendJSON(res, 401, { error: 'unauthorized' });
    return false;
  }
  if (role && user.role !== role) {
    sendJSON(res, 403, { error: 'forbidden', message: 'الصلاحية دي مش لحسابك.' });
    return false;
  }
  return true;
}

const APP_STATS_SQL = `
  SELECT
    (SELECT COUNT(*) FROM events e WHERE e.app_id = a.id AND e.type = 'impression') AS impressions,
    (SELECT COUNT(*) FROM events e WHERE e.app_id = a.id AND e.type = 'click')      AS clicks,
    (SELECT COUNT(*) FROM campaign_apps ca WHERE ca.app_id = a.id AND ca.status='active') AS active_campaigns
  FROM apps a WHERE a.id = ?`;

function appWithStats(appId) {
  const app = db.prepare('SELECT * FROM apps WHERE id = ?').get(appId);
  if (!app) return null;
  const s = db.prepare(APP_STATS_SQL).get(appId);
  const earn = db
    .prepare(
      `SELECT COALESCE(SUM(amount_cents),0) AS total,
              COALESCE(SUM(CASE WHEN status='pending' THEN amount_cents ELSE 0 END),0) AS pending
       FROM payouts WHERE app_id = ?`
    )
    .get(appId);
  return {
    ...app,
    ...s,
    ctr: s.impressions ? +((s.clicks / s.impressions) * 100).toFixed(2) : 0,
    earnings: money(earn.total),
    earnings_pending: money(earn.pending),
  };
}

function campaignStats(campaignId) {
  const s = db
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM events e WHERE e.campaign_id=? AND e.type='impression') AS impressions,
        (SELECT COUNT(*) FROM events e WHERE e.campaign_id=? AND e.type='click') AS clicks`
    )
    .get(campaignId, campaignId);
  return {
    ...s,
    ctr: s.impressions ? +((s.clicks / s.impressions) * 100).toFixed(2) : 0,
  };
}

function campaignFull(id) {
  const c = db
    .prepare(
      `SELECT c.*, u.name AS advertiser_name, u.email AS advertiser_email, u.company AS advertiser_company
       FROM campaigns c JOIN users u ON u.id = c.advertiser_id WHERE c.id = ?`
    )
    .get(id);
  if (!c) return null;
  const dist = db
    .prepare(
      `SELECT ca.*, a.name AS app_name, a.platform, a.api_key, u.name AS publisher_name, u.email AS publisher_email
       FROM campaign_apps ca
       JOIN apps a ON a.id = ca.app_id
       JOIN users u ON u.id = a.user_id
       WHERE ca.campaign_id = ? ORDER BY ca.weight DESC`
    )
    .all(id);
  const appPool = Math.round((c.budget_cents * (100 - PLATFORM_SHARE_PERCENT)) / 100);
  return {
    ...c,
    budget: money(c.budget_cents),
    platform_share_percent: PLATFORM_SHARE_PERCENT,
    admin_auto_login: ADMIN_AUTO_LOGIN,
    platform_cut: money(c.budget_cents - appPool),
    apps_pool: money(appPool),
    code: campaignCode(c.id),
    whatsapp: whatsappLink(paymentMessage(c)),
    payment_status_label: (PAYMENT_STATUS[c.payment_status] || {}).label || c.payment_status,
    payment_log: db
      .prepare('SELECT action, method, ref, amount_cents, note, created_at FROM payment_log WHERE campaign_id = ? ORDER BY created_at')
      .all(id)
      .map((l) => ({ ...l, amount: money(l.amount_cents) })),
    stats: campaignStats(id),
    distribution: dist.map((d) => ({
      ...d,
      amount: money(Math.round((appPool * Number(d.share_percent || 0)) / 100)),
    })),
  };
}

/** إعادة حساب مستحقات التطبيقات من الحملة حسب نسب التوزيع */
function recomputePayouts(campaignId) {
  const c = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(campaignId);
  if (!c) return;
  const appPoolCents = Math.round((c.budget_cents * (100 - PLATFORM_SHARE_PERCENT)) / 100);
  const dist = db.prepare('SELECT * FROM campaign_apps WHERE campaign_id = ?').all(campaignId);
  const paid = new Set(
    db.prepare("SELECT app_id FROM payouts WHERE campaign_id = ? AND status = 'paid'").all(campaignId).map((r) => r.app_id)
  );
  db.prepare("DELETE FROM payouts WHERE campaign_id = ? AND status = 'pending'").run(campaignId);

  for (const d of dist) {
    if (paid.has(d.app_id)) continue;
    const app = db.prepare('SELECT * FROM apps WHERE id = ?').get(d.app_id);
    if (!app) continue;
    const amount = Math.round((appPoolCents * Number(d.share_percent || 0)) / 100);
    const stats = db
      .prepare(
        `SELECT
          (SELECT COUNT(*) FROM events e WHERE e.campaign_id=? AND e.app_id=? AND e.type='impression') AS impressions,
          (SELECT COUNT(*) FROM events e WHERE e.campaign_id=? AND e.app_id=? AND e.type='click') AS clicks`
      )
      .get(campaignId, d.app_id, campaignId, d.app_id);
    db.prepare(
      `INSERT INTO payouts (id, campaign_id, app_id, publisher_id, amount_cents, impressions, clicks, status, created_at)
       VALUES (?,?,?,?,?,?,?,'pending',?)`
    ).run(uid('pay_'), campaignId, d.app_id, app.user_id, amount, stats.impressions, stats.clicks, nowISO());
  }
}

/* ------------------------------------------------------------------ */
/* صاحب التطبيق (publisher)                                            */
/* ------------------------------------------------------------------ */
GET('/api/publisher/overview', async ({ res, user }) => {
  if (!requireRole(res, user, 'publisher')) return;
  const apps = db.prepare('SELECT id FROM apps WHERE user_id = ?').all(user.id).map((r) => r.id);
  let impressions = 0, clicks = 0, activeCampaigns = 0;
  for (const id of apps) {
    const s = db.prepare(APP_STATS_SQL).get(id);
    impressions += s.impressions;
    clicks += s.clicks;
    activeCampaigns += s.active_campaigns;
  }
  const earn = db
    .prepare(
      `SELECT COALESCE(SUM(amount_cents),0) AS total,
              COALESCE(SUM(CASE WHEN status='pending' THEN amount_cents ELSE 0 END),0) AS pending,
              COALESCE(SUM(CASE WHEN status='paid' THEN amount_cents ELSE 0 END),0) AS paid
       FROM payouts WHERE publisher_id = ?`
    )
    .get(user.id);
  const series = db
    .prepare(
      `SELECT substr(e.created_at,1,10) AS day,
              SUM(CASE WHEN e.type='impression' THEN 1 ELSE 0 END) AS impressions,
              SUM(CASE WHEN e.type='click' THEN 1 ELSE 0 END) AS clicks
       FROM events e WHERE e.app_id IN (SELECT id FROM apps WHERE user_id = ?) AND e.created_at >= ?
       GROUP BY day ORDER BY day`
    )
    .all(user.id, new Date(Date.now() - 13 * 864e5).toISOString().slice(0, 10));
  sendJSON(res, 200, {
    ok: true,
    totals: {
      apps: apps.length,
      impressions,
      clicks,
      ctr: impressions ? +((clicks / impressions) * 100).toFixed(2) : 0,
      active_campaigns: activeCampaigns,
      earnings: money(earn.total),
      earnings_pending: money(earn.pending),
      earnings_paid: money(earn.paid),
    },
    series,
  });
});

GET('/api/apps', async ({ res, user }) => {
  if (!requireRole(res, user, 'publisher')) return;
  const ids = db.prepare('SELECT id FROM apps WHERE user_id = ? ORDER BY created_at DESC').all(user.id);
  sendJSON(res, 200, { ok: true, apps: ids.map((r) => appWithStats(r.id)) });
});

POST('/api/apps', async ({ res, user, body }) => {
  if (!requireRole(res, user, 'publisher')) return;
  const name = String(body.name || '').trim();
  const platform = String(body.platform || 'web');
  if (name.length < 2) return sendJSON(res, 400, { error: 'name_invalid', message: 'اكتب اسم التطبيق.' });
  if (!PLATFORMS.some((p) => p.key === platform))
    return sendJSON(res, 400, { error: 'platform_invalid', message: 'المنصة مش مدعومة.' });
  const count = db.prepare('SELECT COUNT(*) AS c FROM apps WHERE user_id = ?').get(user.id).c;
  if (count >= 25)
    return sendJSON(res, 400, { error: 'app_limit', message: 'الحد الأقصى 25 تطبيق لكل حساب.' });

  const id = uid('app_');
  db.prepare(
    'INSERT INTO apps (id, user_id, name, platform, package_id, website, api_key, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(
    id,
    user.id,
    name,
    platform,
    String(body.package_id || '').trim() || null,
    String(body.website || '').trim() || null,
    newApiKey(),
    'active',
    nowISO()
  );
  sendJSON(res, 201, { ok: true, app: appWithStats(id) });
});

function ownedApp(user, id) {
  return db.prepare('SELECT * FROM apps WHERE id = ? AND user_id = ?').get(id, user.id) || null;
}

GET('/api/apps/:id', async ({ res, user, params }) => {
  if (!requireRole(res, user, 'publisher')) return;
  const app = ownedApp(user, params.id);
  if (!app) return sendJSON(res, 404, { error: 'not_found' });

  const campaigns = db
    .prepare(
      `SELECT ca.weight, ca.share_percent, ca.status AS dist_status, ca.created_at AS assigned_at,
              c.id, c.title, c.body, c.image_url, c.cta, c.placement, c.status, c.budget_cents,
              u.company AS advertiser_company, u.name AS advertiser_name,
              (SELECT COUNT(*) FROM events e WHERE e.campaign_id=c.id AND e.app_id=ca.app_id AND e.type='impression') AS impressions,
              (SELECT COUNT(*) FROM events e WHERE e.campaign_id=c.id AND e.app_id=ca.app_id AND e.type='click') AS clicks,
              (SELECT COALESCE(SUM(amount_cents),0) FROM payouts p WHERE p.campaign_id=c.id AND p.app_id=ca.app_id) AS earn_cents
       FROM campaign_apps ca JOIN campaigns c ON c.id = ca.campaign_id
       JOIN users u ON u.id = c.advertiser_id
       WHERE ca.app_id = ? ORDER BY ca.created_at DESC`
    )
    .all(app.id);

  const series = db
    .prepare(
      `SELECT substr(created_at,1,10) AS day,
              SUM(CASE WHEN type='impression' THEN 1 ELSE 0 END) AS impressions,
              SUM(CASE WHEN type='click' THEN 1 ELSE 0 END) AS clicks
       FROM events WHERE app_id = ? AND created_at >= ?
       GROUP BY day ORDER BY day`
    )
    .all(app.id, new Date(Date.now() - 13 * 864e5).toISOString().slice(0, 10));

  const payouts = db
    .prepare(
      `SELECT p.*, c.title AS campaign_title FROM payouts p JOIN campaigns c ON c.id=p.campaign_id
       WHERE p.app_id = ? ORDER BY p.created_at DESC`
    )
    .all(app.id);

  sendJSON(res, 200, {
    ok: true,
    app: appWithStats(app.id),
    campaigns: campaigns.map((c) => ({ ...c, budget: money(c.budget_cents), earn: money(c.earn_cents) })),
    series,
    payouts: payouts.map((p) => ({ ...p, amount: money(p.amount_cents) })),
  });
});

PATCH('/api/apps/:id', async ({ res, user, params, body }) => {
  if (!requireRole(res, user, 'publisher')) return;
  const app = ownedApp(user, params.id);
  if (!app) return sendJSON(res, 404, { error: 'not_found' });
  const name = body.name !== undefined ? String(body.name).trim() : app.name;
  const status = ['active', 'paused'].includes(body.status) ? body.status : app.status;
  if (name.length < 2) return sendJSON(res, 400, { error: 'name_invalid' });
  db.prepare('UPDATE apps SET name = ?, status = ? WHERE id = ?').run(name, status, app.id);
  sendJSON(res, 200, { ok: true, app: appWithStats(app.id) });
});

POST('/api/apps/:id/key', async ({ res, user, params }) => {
  if (!requireRole(res, user, 'publisher')) return;
  const app = ownedApp(user, params.id);
  if (!app) return sendJSON(res, 404, { error: 'not_found' });
  const key = newApiKey();
  db.prepare('UPDATE apps SET api_key = ? WHERE id = ?').run(key, app.id);
  sendJSON(res, 200, { ok: true, api_key: key });
});

/* ------------------------------------------------------------------ */
/* المعلن (advertiser)                                                 */
/* ------------------------------------------------------------------ */
GET('/api/advertiser/overview', async ({ res, user }) => {
  if (!requireRole(res, user, 'advertiser')) return;
  const rows = db.prepare('SELECT * FROM campaigns WHERE advertiser_id = ? ORDER BY created_at DESC').all(user.id);
  let impressions = 0, clicks = 0, budget = 0;
  for (const c of rows) {
    const s = campaignStats(c.id);
    impressions += s.impressions;
    clicks += s.clicks;
    budget += c.budget_cents;
  }
  const series = db
    .prepare(
      `SELECT substr(e.created_at,1,10) AS day,
              SUM(CASE WHEN e.type='impression' THEN 1 ELSE 0 END) AS impressions,
              SUM(CASE WHEN e.type='click' THEN 1 ELSE 0 END) AS clicks
       FROM events e JOIN campaigns c ON c.id = e.campaign_id
       WHERE c.advertiser_id = ? AND e.created_at >= ? GROUP BY day ORDER BY day`
    )
    .all(user.id, new Date(Date.now() - 13 * 864e5).toISOString().slice(0, 10));

  sendJSON(res, 200, {
    ok: true,
    totals: {
      campaigns: rows.length,
      pending: rows.filter((c) => c.status === 'pending').length,
      active: rows.filter((c) => c.status === 'approved').length,
      impressions,
      clicks,
      ctr: impressions ? +((clicks / impressions) * 100).toFixed(2) : 0,
      budget: money(budget),
    },
    series,
  });
});

GET('/api/campaigns', async ({ res, user }) => {
  if (!requireRole(res, user, 'advertiser')) return;
  const rows = db
    .prepare('SELECT * FROM campaigns WHERE advertiser_id = ? ORDER BY created_at DESC')
    .all(user.id);
  sendJSON(res, 200, {
    ok: true,
    campaigns: rows.map((c) => ({
      ...c,
      budget: money(c.budget_cents),
      stats: campaignStats(c.id),
      apps: db.prepare('SELECT COUNT(*) AS c FROM campaign_apps WHERE campaign_id = ?').get(c.id).c,
    })),
  });
});

POST('/api/campaigns', async ({ res, user, body }) => {
  if (!requireRole(res, user, 'advertiser')) return;
  const title = String(body.title || '').trim();
  const clickUrl = String(body.click_url || '').trim();
  const placement = String(body.placement || 'banner');
  const budget = Number(body.budget || 0);

  if (title.length < 2)
    return sendJSON(res, 400, { error: 'title_required', message: 'اكتب اسم/عنوان الإعلان.' });
  if (!/^https?:\/\/.+/i.test(clickUrl))
    return sendJSON(res, 400, { error: 'click_url_invalid', message: 'لينك الإعلان لازم يبدأ بـhttp أو https.' });
  if (!placementByKey(placement))
    return sendJSON(res, 400, { error: 'placement_invalid', message: 'اختار موضع إعلاني صحيح.' });
  if (!(budget >= 100) || budget > 10_000_000)
    return sendJSON(res, 400, { error: 'budget_too_low', message: 'أقل ميزانية للحملة 100 جنيه.' });

  const pending = db
    .prepare("SELECT COUNT(*) AS c FROM campaigns WHERE advertiser_id = ? AND status = 'pending'")
    .get(user.id).c;
  if (pending >= 10)
    return sendJSON(res, 400, { error: 'too_many_pending', message: 'عندك 10 حملات معلّقة بالفعل. استنى المراجعة.' });

  const id = uid('cmp_');
  db.prepare(
    `INSERT INTO campaigns (id, advertiser_id, brand, title, body, image_url, click_url, cta, placement,
      budget_cents, contact_name, contact_phone, contact_email, status, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?, 'pending', ?)`
  ).run(
    id,
    user.id,
    String(body.brand || user.company || '').trim() || null,
    title,
    String(body.body || '').trim() || null,
    String(body.image_url || '').trim() || null,
    clickUrl,
    String(body.cta || '').trim() || 'اعرف أكتر',
    placement,
    Math.round(budget * 100),
    String(body.contact_name || user.name || '').trim() || null,
    String(body.contact_phone || user.phone || '').trim() || null,
    String(body.contact_email || user.email || '').trim() || null,
    nowISO()
  );
  sendJSON(res, 201, { ok: true, campaign: campaignFull(id) });
});

GET('/api/campaigns/:id', async ({ res, user, params }) => {
  if (!user) return sendJSON(res, 401, { error: 'unauthorized' });
  const c = campaignFull(params.id);
  if (!c) return sendJSON(res, 404, { error: 'not_found' });
  if (user.role === 'advertiser' && c.advertiser_id !== user.id)
    return sendJSON(res, 403, { error: 'forbidden' });
  if (user.role === 'publisher') return sendJSON(res, 403, { error: 'forbidden' });
  sendJSON(res, 200, { ok: true, campaign: c });
});

PATCH('/api/campaigns/:id', async ({ res, user, params, body }) => {
  if (!requireRole(res, user, 'advertiser')) return;
  const c = db.prepare('SELECT * FROM campaigns WHERE id = ? AND advertiser_id = ?').get(params.id, user.id);
  if (!c) return sendJSON(res, 404, { error: 'not_found' });
  if (c.status !== 'pending')
    return sendJSON(res, 409, { error: 'not_editable', message: 'الحملة اتقررت، مش هينفع تتعدل. كلم الإدارة.' });

  const title = body.title !== undefined ? String(body.title).trim() : c.title;
  const clickUrl = body.click_url !== undefined ? String(body.click_url).trim() : c.click_url;
  if (!/^https?:\/\/.+/i.test(clickUrl)) return sendJSON(res, 400, { error: 'click_url_invalid' });
  const budget = body.budget !== undefined ? Number(body.budget) : money(c.budget_cents);
  if (!(budget >= 100) || budget > 10_000_000)
    return sendJSON(res, 400, { error: 'budget_too_low', message: 'أقل ميزانية للحملة 100 جنيه.' });

  db.prepare(
    'UPDATE campaigns SET title=?, body=?, image_url=?, click_url=?, cta=?, placement=?, budget_cents=?, brand=? WHERE id=?'
  ).run(
    title,
    body.body !== undefined ? String(body.body).trim() || null : c.body,
    body.image_url !== undefined ? String(body.image_url).trim() || null : c.image_url,
    clickUrl,
    body.cta !== undefined ? String(body.cta).trim() || c.cta : c.cta,
    body.placement !== undefined && placementByKey(body.placement) ? body.placement : c.placement,
    Math.round(budget * 100),
    body.brand !== undefined ? String(body.brand).trim() || null : c.brand,
    c.id
  );
  sendJSON(res, 200, { ok: true, campaign: campaignFull(c.id) });
});

/* ------------------------------------------------------------------ */
/* الإدارة (admin)                                                     */
/* ------------------------------------------------------------------ */
GET('/api/admin/overview', async ({ res, user }) => {
  if (!requireRole(res, user, 'admin')) return;
  const today = new Date().toISOString().slice(0, 10);
  const one = (sql, ...a) => db.prepare(sql).get(...a).v;
  const totals = {
    publishers: one("SELECT COUNT(*) AS v FROM users WHERE role='publisher'"),
    advertisers: one("SELECT COUNT(*) AS v FROM users WHERE role='advertiser'"),
    apps: one('SELECT COUNT(*) AS v FROM apps'),
    pending: one("SELECT COUNT(*) AS v FROM campaigns WHERE status='pending'"),
    active_campaigns: one("SELECT COUNT(*) AS v FROM campaigns WHERE status='approved'"),
    impressions_today: one("SELECT COUNT(*) AS v FROM events WHERE type='impression' AND substr(created_at,1,10)=?", today),
    clicks_today: one("SELECT COUNT(*) AS v FROM events WHERE type='click' AND substr(created_at,1,10)=?", today),
    impressions_total: one("SELECT COUNT(*) AS v FROM events WHERE type='impression'"),
    clicks_total: one("SELECT COUNT(*) AS v FROM events WHERE type='click'"),
    budget_total: money(one("SELECT COALESCE(SUM(budget_cents),0) AS v FROM campaigns WHERE status IN ('approved','ended')")),
    payouts_pending: money(one("SELECT COALESCE(SUM(amount_cents),0) AS v FROM payouts WHERE status='pending'")),
    payouts_paid: money(one("SELECT COALESCE(SUM(amount_cents),0) AS v FROM payouts WHERE status='paid'")),
    payments_claimed: one("SELECT COUNT(*) AS v FROM campaigns WHERE payment_status='claimed'"),
    payments_paid_total: money(one("SELECT COALESCE(SUM(budget_cents),0) AS v FROM campaigns WHERE payment_status='paid'")),
    payments_unpaid: one("SELECT COUNT(*) AS v FROM campaigns WHERE payment_status='unpaid' AND status!='rejected'"),
    platform_share_percent: PLATFORM_SHARE_PERCENT,
    admin_auto_login: ADMIN_AUTO_LOGIN,
    platform_revenue: money(
      Math.round(
        (one("SELECT COALESCE(SUM(budget_cents),0) AS v FROM campaigns WHERE status IN ('approved','ended')") *
          PLATFORM_SHARE_PERCENT) / 100
      )
    ),
  };
  const series = db
    .prepare(
      `SELECT substr(created_at,1,10) AS day,
              SUM(CASE WHEN type='impression' THEN 1 ELSE 0 END) AS impressions,
              SUM(CASE WHEN type='click' THEN 1 ELSE 0 END) AS clicks
       FROM events WHERE created_at >= ? GROUP BY day ORDER BY day`
    )
    .all(new Date(Date.now() - 13 * 864e5).toISOString().slice(0, 10));
  const topApps = db
    .prepare(
      `SELECT a.id, a.name, a.platform, u.email,
              (SELECT COUNT(*) FROM events e WHERE e.app_id=a.id AND e.type='impression') AS impressions,
              (SELECT COUNT(*) FROM events e WHERE e.app_id=a.id AND e.type='click') AS clicks,
              (SELECT COALESCE(SUM(amount_cents),0) FROM payouts p WHERE p.app_id=a.id) AS earn_cents
       FROM apps a JOIN users u ON u.id=a.user_id
       ORDER BY impressions DESC LIMIT 8`
    )
    .all();
  sendJSON(res, 200, {
    ok: true,
    totals,
    series,
    topApps: topApps.map((a) => ({ ...a, earn: money(a.earn_cents) })),
  });
});

GET('/api/admin/campaigns', async ({ res, user, query }) => {
  if (!requireRole(res, user, 'admin')) return;
  const status = query.get('status') || 'pending';
  const rows = db
    .prepare(
      `SELECT c.*, u.name AS advertiser_name, u.email AS advertiser_email, u.company AS advertiser_company,
              (SELECT COUNT(*) FROM campaign_apps ca WHERE ca.campaign_id=c.id) AS apps_count,
              (SELECT COUNT(*) FROM events e WHERE e.campaign_id=c.id AND e.type='impression') AS impressions,
              (SELECT COUNT(*) FROM events e WHERE e.campaign_id=c.id AND e.type='click') AS clicks
       FROM campaigns c JOIN users u ON u.id=c.advertiser_id
       WHERE (? = 'all' OR c.status = ?)
       ORDER BY c.created_at DESC LIMIT 200`
    )
    .all(status, status);
  sendJSON(res, 200, {
    ok: true,
    campaigns: rows.map((c) => ({ ...c, budget: money(c.budget_cents) })),
  });
});

GET('/api/admin/campaigns/:id', async ({ res, user, params }) => {
  if (!requireRole(res, user, 'admin')) return;
  const c = campaignFull(params.id);
  if (!c) return sendJSON(res, 404, { error: 'not_found' });
  sendJSON(res, 200, { ok: true, campaign: c });
});

/** المعلن بلّغ إنه بعت الفلوس (بيتحوّل لـ"بانتظار تأكيد الدفع") */
POST('/api/campaigns/:id/pay', async ({ res, user, params, body }) => {
  if (!requireRole(res, user, 'advertiser')) return;
  const c = db.prepare('SELECT * FROM campaigns WHERE id = ? AND advertiser_id = ?').get(params.id, user.id);
  if (!c) return sendJSON(res, 404, { error: 'not_found' });
  if (c.status === 'rejected') return sendJSON(res, 409, { error: 'campaign_rejected' });
  if (c.payment_status === 'paid')
    return sendJSON(res, 409, { error: 'already_paid', message: 'الحملة مدفوعة بالفعل.' });

  db.prepare(
    "UPDATE campaigns SET payment_status='claimed', payment_method='whatsapp', payment_note=? WHERE id=?"
  ).run(String(body.note || '').trim() || null, c.id);
  db.prepare(
    'INSERT INTO payment_log (id, campaign_id, action, method, ref, amount_cents, note, actor_id, created_at) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(
    uid('paylog_'),
    c.id,
    'claim',
    'whatsapp',
    campaignCode(c.id),
    c.budget_cents,
    String(body.note || '').trim() || null,
    user.id,
    nowISO()
  );
  sendJSON(res, 200, {
    ok: true,
    campaign: campaignFull(c.id),
    whatsapp: whatsappLink(paymentMessage(c)),
  });
});

/** الإدارة بتأكد الدفع أو ترفضه */
POST('/api/admin/campaigns/:id/payment', async ({ res, user, params, body }) => {
  if (!requireRole(res, user, 'admin')) return;
  const c = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(params.id);
  if (!c) return sendJSON(res, 404, { error: 'not_found' });
  const action = String(body.action || '');
  if (!['confirm', 'reject'].includes(action)) return sendJSON(res, 400, { error: 'action_invalid' });

  if (action === 'confirm') {
    db.prepare("UPDATE campaigns SET payment_status='paid', paid_at=?, payment_note=? WHERE id=?").run(
      nowISO(),
      String(body.note || '').trim() || c.payment_note || null,
      c.id
    );
  } else {
    db.prepare("UPDATE campaigns SET payment_status='unpaid', payment_note=? WHERE id=?").run(
      String(body.note || '').trim() || null,
      c.id
    );
  }
  db.prepare(
    'INSERT INTO payment_log (id, campaign_id, action, method, ref, amount_cents, note, actor_id, created_at) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(
    uid('paylog_'),
    c.id,
    action === 'confirm' ? 'confirm' : 'reject',
    c.payment_method,
    c.payment_ref,
    c.budget_cents,
    String(body.note || '').trim() || null,
    user.id,
    nowISO()
  );
  sendJSON(res, 200, { ok: true, campaign: campaignFull(c.id) });
});

POST('/api/admin/campaigns/:id/approve', async ({ res, user, params, body }) => {
  if (!requireRole(res, user, 'admin')) return;
  const c = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(params.id);
  if (!c) return sendJSON(res, 404, { error: 'not_found' });
  if (c.status === 'rejected') return sendJSON(res, 409, { error: 'already_rejected' });
  if (c.payment_status !== 'paid')
    return sendJSON(res, 409, {
      error: 'payment_required',
      message: 'الحملة مش مدفوعة. أكّد الدفع الأول قبل ما تشتغل.',
    });

  const hasDist = db.prepare('SELECT COUNT(*) AS c FROM campaign_apps WHERE campaign_id = ?').get(c.id).c > 0;
  db.prepare("UPDATE campaigns SET status='approved', decided_at=?, admin_note=? WHERE id=?").run(
    nowISO(),
    String(body.admin_note || '').trim() || c.admin_note || null,
    c.id
  );
  if (hasDist) recomputePayouts(c.id);
  sendJSON(res, 200, { ok: true, campaign: campaignFull(c.id), distributed: hasDist });
});

POST('/api/admin/campaigns/:id/reject', async ({ res, user, params, body }) => {
  if (!requireRole(res, user, 'admin')) return;
  const c = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(params.id);
  if (!c) return sendJSON(res, 404, { error: 'not_found' });
  db.prepare("UPDATE campaigns SET status='rejected', decided_at=?, admin_note=? WHERE id=?").run(
    nowISO(),
    String(body.admin_note || '').trim() || null,
    c.id
  );
  db.prepare("DELETE FROM payouts WHERE campaign_id = ? AND status='pending'").run(c.id);
  sendJSON(res, 200, { ok: true });
});

POST('/api/admin/campaigns/:id/status', async ({ res, user, params, body }) => {
  if (!requireRole(res, user, 'admin')) return;
  const c = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(params.id);
  if (!c) return sendJSON(res, 404, { error: 'not_found' });
  const status = String(body.status || '');
  if (!['approved', 'paused', 'ended'].includes(status))
    return sendJSON(res, 400, { error: 'status_invalid' });
  db.prepare('UPDATE campaigns SET status = ? WHERE id = ?').run(status, c.id);
  sendJSON(res, 200, { ok: true, campaign: campaignFull(c.id) });
});

/**
 * توزيع الحملة على التطبيقات.
 * body: { items: [{ app_id, weight, share_percent }], admin_note? }
 * لو share_percent مش متحدد، بيتحسب تلقائيًا من الأوزان.
 */
POST('/api/admin/campaigns/:id/distribute', async ({ res, user, params, body }) => {
  if (!requireRole(res, user, 'admin')) return;
  const c = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(params.id);
  if (!c) return sendJSON(res, 404, { error: 'not_found' });
  if (c.status === 'rejected') return sendJSON(res, 409, { error: 'campaign_rejected' });

  const items = Array.isArray(body.items) ? body.items : [];
  const clean = [];
  for (const it of items) {
    const app = db.prepare('SELECT * FROM apps WHERE id = ?').get(String(it.app_id || ''));
    if (!app) continue;
    const weight = Math.max(1, Math.min(1000, Math.round(Number(it.weight) || 1)));
    const share = it.share_percent === undefined || it.share_percent === null || it.share_percent === ''
      ? null
      : Math.max(0, Math.min(100, Number(it.share_percent)));
    clean.push({ app, weight, share });
  }
  if (!clean.length)
    return sendJSON(res, 400, { error: 'no_apps', message: 'اختار تطبيق واحد على الأقل للتوزيع.' });

  const totalWeight = clean.reduce((s, x) => s + x.weight, 0);
  let shares = clean.map((x) =>
    x.share !== null ? x.share : +((x.weight / totalWeight) * 100).toFixed(2)
  );
  // لو فيه نسب متحددة يدويًا، الباقي يتوزع بالنسبة
  const fixedSum = clean.reduce((s, x, i) => s + (x.share !== null ? shares[i] : 0), 0);
  const freeIdx = clean.map((x, i) => (x.share === null ? i : -1)).filter((i) => i >= 0);
  if (freeIdx.length && fixedSum < 100) {
    const rest = 100 - fixedSum;
    const freeWeight = freeIdx.reduce((s, i) => s + clean[i].weight, 0);
    shares = shares.map((v, i) =>
      freeIdx.includes(i) ? +((clean[i].weight / freeWeight) * rest).toFixed(2) : v
    );
  }

  db.prepare('DELETE FROM campaign_apps WHERE campaign_id = ?').run(c.id);
  const ins = db.prepare(
    'INSERT INTO campaign_apps (id, campaign_id, app_id, weight, share_percent, status, created_at) VALUES (?,?,?,?,?,?,?)'
  );
  clean.forEach((x, i) => {
    ins.run(uid('ca_'), c.id, x.app.id, x.weight, shares[i], 'active', nowISO());
  });

  if (body.admin_note !== undefined) {
    db.prepare('UPDATE campaigns SET admin_note = ? WHERE id = ?').run(
      String(body.admin_note || '').trim() || null,
      c.id
    );
  }
  recomputePayouts(c.id);
  sendJSON(res, 200, { ok: true, campaign: campaignFull(c.id) });
});

GET('/api/admin/publishers', async ({ res, user }) => {
  if (!requireRole(res, user, 'admin')) return;
  const rows = db
    .prepare(
      `SELECT u.id, u.name, u.email, u.company, u.phone, u.created_at, u.status,
              (SELECT COUNT(*) FROM apps a WHERE a.user_id=u.id) AS apps,
              (SELECT COUNT(*) FROM events e WHERE e.app_id IN (SELECT id FROM apps WHERE user_id=u.id) AND e.type='impression') AS impressions,
              (SELECT COUNT(*) FROM events e WHERE e.app_id IN (SELECT id FROM apps WHERE user_id=u.id) AND e.type='click') AS clicks,
              (SELECT COALESCE(SUM(amount_cents),0) FROM payouts p WHERE p.publisher_id=u.id) AS earn_cents,
              (SELECT COALESCE(SUM(amount_cents),0) FROM payouts p WHERE p.publisher_id=u.id AND p.status='pending') AS pending_cents
       FROM users u WHERE u.role='publisher' ORDER BY u.created_at DESC LIMIT 200`
    )
    .all();
  sendJSON(res, 200, {
    ok: true,
    publishers: rows.map((r) => ({ ...r, earn: money(r.earn_cents), pending: money(r.pending_cents) })),
  });
});

GET('/api/admin/advertisers', async ({ res, user }) => {
  if (!requireRole(res, user, 'admin')) return;
  const rows = db
    .prepare(
      `SELECT u.id, u.name, u.email, u.company, u.phone, u.created_at, u.status,
              (SELECT COUNT(*) FROM campaigns c WHERE c.advertiser_id=u.id) AS campaigns,
              (SELECT COALESCE(SUM(budget_cents),0) FROM campaigns c WHERE c.advertiser_id=u.id AND c.status IN ('approved','ended')) AS budget_cents,
              (SELECT COUNT(*) FROM events e WHERE e.campaign_id IN (SELECT id FROM campaigns WHERE advertiser_id=u.id) AND e.type='impression') AS impressions
       FROM users u WHERE u.role='advertiser' ORDER BY u.created_at DESC LIMIT 200`
    )
    .all();
  sendJSON(res, 200, {
    ok: true,
    advertisers: rows.map((r) => ({ ...r, budget: money(r.budget_cents) })),
  });
});

GET('/api/admin/apps', async ({ res, user }) => {
  if (!requireRole(res, user, 'admin')) return;
  const rows = db
    .prepare(
      `SELECT a.*, u.name AS publisher_name, u.email AS publisher_email,
              (SELECT COUNT(*) FROM events e WHERE e.app_id=a.id AND e.type='impression') AS impressions,
              (SELECT COUNT(*) FROM events e WHERE e.app_id=a.id AND e.type='click') AS clicks,
              (SELECT COUNT(*) FROM campaign_apps ca WHERE ca.app_id=a.id AND ca.status='active') AS campaigns_count,
              (SELECT COALESCE(SUM(amount_cents),0) FROM payouts p WHERE p.app_id=a.id) AS earn_cents
       FROM apps a JOIN users u ON u.id=a.user_id ORDER BY a.created_at DESC LIMIT 200`
    )
    .all();
  sendJSON(res, 200, {
    ok: true,
    apps: rows.map((r) => ({ ...r, earn: money(r.earn_cents) })),
  });
});

GET('/api/admin/payouts', async ({ res, user, query }) => {
  if (!requireRole(res, user, 'admin')) return;
  const status = query.get('status') || 'all';
  const rows = db
    .prepare(
      `SELECT p.*, c.title AS campaign_title, a.name AS app_name, u.name AS publisher_name, u.email AS publisher_email
       FROM payouts p JOIN campaigns c ON c.id=p.campaign_id
       JOIN apps a ON a.id=p.app_id JOIN users u ON u.id=p.publisher_id
       WHERE (?='all' OR p.status=?) ORDER BY p.created_at DESC LIMIT 300`
    )
    .all(status, status);
  sendJSON(res, 200, { ok: true, payouts: rows.map((r) => ({ ...r, amount: money(r.amount_cents) })) });
});

POST('/api/admin/payouts/recompute', async ({ res, user }) => {
  if (!requireRole(res, user, 'admin')) return;
  const ids = db.prepare("SELECT DISTINCT id FROM campaigns WHERE status IN ('approved','ended','paused')").all();
  for (const r of ids) recomputePayouts(r.id);
  sendJSON(res, 200, { ok: true, campaigns: ids.length });
});

POST('/api/admin/payouts/:id/pay', async ({ res, user, params }) => {
  if (!requireRole(res, user, 'admin')) return;
  const p = db.prepare('SELECT * FROM payouts WHERE id = ?').get(params.id);
  if (!p) return sendJSON(res, 404, { error: 'not_found' });
  db.prepare("UPDATE payouts SET status='paid', paid_at=? WHERE id=?").run(nowISO(), p.id);
  sendJSON(res, 200, { ok: true });
});

/* رفع صورة */
function parseMultipart(buf, boundary) {
  const parts = [];
  const delim = Buffer.from('--' + boundary);
  let idx = buf.indexOf(delim);
  while (idx !== -1) {
    let start = idx + delim.length;
    if (buf.slice(start, start + 2).toString() === '--') break;
    const next = buf.indexOf(delim, start);
    if (next === -1) break;
    let part = buf.slice(start, next);
    if (part.slice(0, 2).toString() === '\r\n') part = part.slice(2);
    if (part.slice(-2).toString() === '\r\n') part = part.slice(0, -2);
    const hEnd = part.indexOf('\r\n\r\n');
    if (hEnd !== -1) {
      const headers = part.slice(0, hEnd).toString('utf8');
      const nameM = /name="([^"]*)"/.exec(headers);
      const fileM = /filename="([^"]*)"/.exec(headers);
      const typeM = /Content-Type:\s*([^\r\n]+)/i.exec(headers);
      parts.push({
        name: nameM ? nameM[1] : '',
        filename: fileM ? fileM[1] : null,
        type: typeM ? typeM[1].trim() : null,
        data: part.slice(hEnd + 4),
      });
    }
    idx = next;
  }
  return parts;
}

POST('/api/upload', async ({ req, res, user }) => {
  if (!user) return sendJSON(res, 401, { error: 'unauthorized' });
  if (!['admin', 'advertiser'].includes(user.role))
    return sendJSON(res, 403, { error: 'forbidden' });

  const ct = req.headers['content-type'] || '';
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct);
  if (!m) return sendJSON(res, 400, { error: 'no_boundary', message: 'ارفع الصورة كـmultipart/form-data.' });
  const raw = await readBody(req, MAX_UPLOAD);
  const parts = parseMultipart(raw, m[1] || m[2]);
  const file = parts.find((p) => p.filename && p.data.length);
  if (!file) return sendJSON(res, 400, { error: 'no_file', message: 'مفيش ملف في الطلب.' });

  const allowed = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
  const ext = allowed[file.type] || (file.filename.match(/\.(png|jpe?g|gif|webp)$/i) || [])[1];
  if (!ext) return sendJSON(res, 415, { error: 'unsupported_type', message: 'الصور المسموحة: PNG, JPG, GIF, WEBP.' });
  if (file.data.length > 2 * 1024 * 1024)
    return sendJSON(res, 413, { error: 'too_large', message: 'أقصى حجم 2 ميجا.' });

  const name = `${crypto.randomBytes(10).toString('hex')}.${ext.toLowerCase()}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), file.data);
  sendJSON(res, 201, { ok: true, url: '/uploads/' + name, bytes: file.data.length });
});

/* ------------------------------------------------------------------ */
/* الـAPI العام (SDK)                                                   */
/* ------------------------------------------------------------------ */
function appByKey(key) {
  if (!key) return null;
  return db.prepare('SELECT * FROM apps WHERE api_key = ?').get(String(key));
}

function absolutize(req, url) {
  if (!url) return null;
  if (/^https?:\/\//i.test(url) || url.startsWith('data:')) return url;
  return baseUrl(req) + (url.startsWith('/') ? url : '/' + url);
}

/**
 * اختيار الحملة: كل الحملات الموزّعة على التطبيق اللي جاهزة،
 * وبعدها اختيار عشوائي مرجّح بالوزن اللي الإدارة حددته.
 */
function pickCampaign(app, placement) {
  const rows = db
    .prepare(
      `SELECT c.*, ca.weight, ca.share_percent
       FROM campaign_apps ca JOIN campaigns c ON c.id = ca.campaign_id
       WHERE ca.app_id = ? AND ca.status = 'active' AND c.status = 'approved'
         AND (? IS NULL OR c.placement = ?)`
    )
    .all(app.id, placement || null, placement || null);
  if (!rows.length) return null;
  const total = rows.reduce((s, r) => s + Math.max(1, Number(r.weight) || 1), 0);
  let r = Math.random() * total;
  for (const row of rows) {
    r -= Math.max(1, Number(row.weight) || 1);
    if (r <= 0) return row;
  }
  return rows[rows.length - 1];
}

function recordEvent(req, campaign, app, type, sessionId) {
  db.prepare(
    'INSERT INTO events (campaign_id, app_id, type, placement, session_id, ip_hash, ua, created_at) VALUES (?,?,?,?,?,?,?,?)'
  ).run(
    campaign.id,
    app.id,
    type,
    campaign.placement,
    sessionId || null,
    sha(clientIp(req)).slice(0, 16),
    String(req.headers['user-agent'] || '').slice(0, 200),
    nowISO()
  );
}

function impressionRecentlyRecorded(campaignId, appId, sessionId) {
  if (!sessionId) return false;
  const since = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  return !!db
    .prepare(
      "SELECT id FROM events WHERE campaign_id=? AND app_id=? AND session_id=? AND type='impression' AND created_at>=? LIMIT 1"
    )
    .get(campaignId, appId, sessionId, since);
}

GET('/api/v1/ping', async ({ res }) => {
  sendJSON(res, 200, { ok: true, service: 'dmp-ads', version: '1.1.0', time: nowISO() });
});

GET('/api/v1/app', async ({ req, res, query }) => {
  const app = appByKey(query.get('key'));
  if (!app) return sendJSON(res, 401, { ok: false, error: 'invalid_key', message: 'مفتاح الـAPI غلط.' });
  if (app.status !== 'active')
    return sendJSON(res, 403, { ok: false, error: 'app_disabled', message: 'التطبيق موقوف مؤقتًا.' });
  sendJSON(res, 200, {
    ok: true,
    app: { name: app.name, platform: app.platform },
    placements: PLACEMENTS.map((p) => ({ key: p.key, label: p.label, format: p.format })),
  });
});

GET('/api/v1/ad', async ({ req, res, query }) => {
  if (!rateLimit('ad:' + clientIp(req), 600, 60_000))
    return sendJSON(res, 429, { ok: false, error: 'rate_limited' });

  const app = appByKey(query.get('key'));
  if (!app) return sendJSON(res, 401, { ok: false, error: 'invalid_key', message: 'مفتاح الـAPI غلط.' });
  if (app.status !== 'active') return sendJSON(res, 403, { ok: false, error: 'app_disabled' });

  const placement = query.get('placement') || null;
  if (placement && !placementByKey(placement))
    return sendJSON(res, 400, { ok: false, error: 'placement_invalid' });

  const sessionId = String(query.get('session') || '').slice(0, 64) || null;
  const c = pickCampaign(app, placement);
  if (!c) return sendJSON(res, 200, { ok: true, ad: null, reason: 'no_fill' });

  const b = baseUrl(req);
  const qs = sessionId ? `?s=${encodeURIComponent(sessionId)}` : '';
  sendJSON(res, 200, {
    ok: true,
    ad: {
      id: c.id,
      placement: c.placement,
      format: (placementByKey(c.placement) || {}).format || 'banner',
      title: c.title,
      body: c.body,
      image_url: absolutize(req, c.image_url),
      click_url: c.click_url,
      cta: c.cta || 'اعرف أكتر',
      brand: c.brand || null,
    },
    track: {
      impression: `${b}/api/v1/i/${c.id}.gif${qs}`,
      click: `${b}/api/v1/c/${c.id}${qs}`,
      event: `${b}/api/v1/events`,
    },
    app: { name: app.name },
    served_at: nowISO(),
  });
});

const GIF_1PX = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

GET('/api/v1/i/:campaignId', async ({ req, res, params, query }) => {
  const id = String(params.campaignId || '').replace(/\.gif$/i, '');
  const key = query.get('key');
  const app = key ? appByKey(key) : null;
  const c = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id);
  if (c) {
    // من غير مفتاح: نسجل على أول تطبيق موزّع عليه الحملة
    let target = app;
    if (!target) {
      const d = db.prepare('SELECT app_id FROM campaign_apps WHERE campaign_id = ? LIMIT 1').get(c.id);
      target = d ? db.prepare('SELECT * FROM apps WHERE id = ?').get(d.app_id) : null;
    }
    const s = query.get('s') || null;
    if (target && !impressionRecentlyRecorded(c.id, target.id, s)) recordEvent(req, c, target, 'impression', s);
  }
  send(res, 200, GIF_1PX, {
    'Content-Type': 'image/gif',
    'Cache-Control': 'no-store, no-cache, must-revalidate, private',
    Pragma: 'no-cache',
  });
});

GET('/api/v1/c/:campaignId', async ({ req, res, params, query }) => {
  const id = String(params.campaignId || '').replace(/\.gif$/i, '');
  const c = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id);
  if (!c) return send(res, 404, 'not found', { 'Content-Type': 'text/plain; charset=utf-8' });
  const key = query.get('key');
  let target = key ? appByKey(key) : null;
  if (!target) {
    const d = db.prepare('SELECT app_id FROM campaign_apps WHERE campaign_id = ? LIMIT 1').get(c.id);
    target = d ? db.prepare('SELECT * FROM apps WHERE id = ?').get(d.app_id) : null;
  }
  if (target) recordEvent(req, c, target, 'click', query.get('s') || null);
  res.writeHead(302, { Location: c.click_url, 'Cache-Control': 'no-store' });
  res.end();
});

POST('/api/v1/events', async ({ req, res, body }) => {
  if (!rateLimit('ev:' + clientIp(req), 600, 60_000))
    return sendJSON(res, 429, { ok: false, error: 'rate_limited' });
  const app = appByKey(body.key);
  if (!app) return sendJSON(res, 401, { ok: false, error: 'invalid_key' });
  const type = body.type === 'click' ? 'click' : body.type === 'impression' ? 'impression' : null;
  if (!type) return sendJSON(res, 400, { ok: false, error: 'type_invalid' });
  const c = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(String(body.campaign_id || body.ad_id || ''));
  if (!c) return sendJSON(res, 404, { ok: false, error: 'campaign_not_found' });
  const sessionId = String(body.session || '').slice(0, 64) || null;
  if (type === 'impression' && impressionRecentlyRecorded(c.id, app.id, sessionId))
    return sendJSON(res, 200, { ok: true, deduped: true });
  recordEvent(req, c, app, type, sessionId);
  sendJSON(res, 200, { ok: true });
});

/* ------------------------------------------------------------------ */
/* ملفات ثابتة                                                         */
/* ------------------------------------------------------------------ */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

const STATIC_ROOTS = [
  ['/uploads/', UPLOAD_DIR],
  ['/sdk/', path.join(ROOT, 'sdk')],
  ['/', path.join(ROOT, 'public')],
];

function serveStatic(req, res, pathname) {
  const rel = pathname.endsWith('/') ? pathname + 'index.html' : pathname;
  for (const [prefix, dir] of STATIC_ROOTS) {
    if (!rel.startsWith(prefix) && prefix !== '/') continue;
    const sub = prefix === '/' ? rel : rel.slice(prefix.length - 1);
    const file = path.resolve(dir, '.' + (sub.startsWith('/') ? sub : '/' + sub));
    if (!file.startsWith(path.resolve(dir))) continue;
    let target = file;
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      // روابط من غير .html:  /client/login  →  /client/login.html
      const withHtml = file + '.html';
      if (fs.existsSync(withHtml) && fs.statSync(withHtml).isFile()) target = withHtml;
      else continue;
    }
    const ext = path.extname(target).toLowerCase();
    const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
    if (prefix === '/uploads/') headers['Cache-Control'] = 'public, max-age=86400';
    if (ext === '.html') headers['Cache-Control'] = 'no-store';
    send(res, 200, fs.readFileSync(target), headers);
    return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* السيرفر                                                             */
/* ------------------------------------------------------------------ */
const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  } catch {
    return send(res, 400, 'bad request');
  }
  const pathname = decodeURIComponent(url.pathname);

  // فحص صحة الخدمة (Render Health Check)
  if (pathname === '/healthz') {
    return sendJSON(res, 200, {
      ok: true,
      uptime_seconds: Math.round(process.uptime()),
      node: process.version,
      db: 'sqlite',
    });
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    if (serveStatic(req, res, pathname)) return;
  }

  const found = routes.find((r) => r.method === req.method && r.re.test(pathname));
  if (!found) {
    if (pathname.startsWith('/api/')) return sendJSON(res, 404, { error: 'not_found' });
    return send(res, 404, 'الصفحة مش موجودة', { 'Content-Type': 'text/html; charset=utf-8' });
  }

  const m = found.re.exec(pathname);
  const params = {};
  found.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));

  try {
    const session = sessionFrom(req);
    const user = session ? userById(session.user_id) : null;

    // بوابة الإدارة منفصلة: لازم جلسة إدارة (كوكي الإدارة) مش جلسة العميل
    if (pathname.startsWith('/api/admin') && user && user.role === 'admin' && session && session.scope !== 'admin')
      return sendJSON(res, 403, { error: 'admin_scope_required', message: 'ادخل من بوابة الإدارة.' });

    const isPublicApi = pathname.startsWith('/api/v1/');
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    const exempt =
      pathname === '/api/auth/login' ||
      pathname === '/api/auth/register' ||
      pathname === '/api/meta';
    if (mutating && !isPublicApi && !exempt) {
      if (!session || req.headers['x-csrf'] !== session.csrf)
        return sendJSON(res, 403, { error: 'csrf_failed', message: 'الصفحة قديمة، اعمل تحديث وجرب تاني.' });
    }

    const hasJsonBody = mutating && String(req.headers['content-type'] || '').includes('application/json');
    const body = hasJsonBody ? await readJSON(req) : {};

    await found.handler({ req, res, params, query: url.searchParams, body, user, session, pathname });
  } catch (err) {
    if (err && err.code === 413) return sendJSON(res, 413, { error: 'payload_too_large' });
    if (err && err.code === 400) return sendJSON(res, 400, { error: 'bad_json' });
    console.error('[error]', req.method, pathname, err);
    if (!res.headersSent) sendJSON(res, 500, { error: 'server_error' });
  }
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  «مصمم يبقى مبرمج» — شبكة الإعلانات شغالة');
  console.log('  الرابط:        http://localhost:' + PORT);
  console.log('  قاعدة البيانات: ' + DB_PATH);
  console.log('  الملفات:        ' + UPLOAD_DIR);
  console.log('  نصيب المنصة:   ' + PLATFORM_SHARE_PERCENT + '%');
  console.log('  واتساب الدفع:  ' + PAY_WHATSAPP);
  console.log('  دخول الأدمن بدون باسورد: ' + (ADMIN_AUTO_LOGIN ? 'مفعّل (ديمو)' : 'مقفول'));
  console.log('');
});

// إغلاق نظيف وقت إعادة النشر (Render بيبعت SIGTERM) عشان قاعدة البيانات تتقفل صح
function shutdown(signal) {
  console.log('[shutdown] ' + signal + ' — بقفل السيرفر...');
  server.close(() => {
    try { db.close(); } catch (e) {}
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 8000).unref();
}
['SIGTERM', 'SIGINT'].forEach((sig) => process.on(sig, () => shutdown(sig)));
