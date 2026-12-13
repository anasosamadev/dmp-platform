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
const { unzip, zip } = require('./zip');
const installer = require('./installer');
const injector = require('./inject');
const ai = require('./ai');
const {
  db,
  DB_DRIVER,
  ROOT,
  PLATFORM_SHARE_PERCENT,
  UPLOAD_DIR,
  DATA_DIR,
  DB_PATH,
  PLACEMENTS,
  PLATFORMS,
  GENRES,
  ROLE_LABELS,
  GAME_STATUS,
  REQUEST_STATUS,
  PAYMENT_STATUS,
  EARNING_MODES,
  placementByKey,
  genreByKey,
  earningModeByKey,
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
/** الدفع شرط للتوزيع (قرار أنس): 1 = مفيش توزيع غير بعد تأكيد الدفع */
const REQUIRE_PAYMENT = String(process.env.REQUIRE_PAYMENT === undefined ? '1' : process.env.REQUIRE_PAYMENT) === '1';
/** أقل ميزانية لطلب الإعلان بالجنيه */
const MIN_BUDGET_EGP = Number(process.env.MIN_BUDGET_EGP || 100);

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

const baseUrlOf = (req) => baseUrl(req);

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
const DELETE = (p, h) => route('DELETE', p, h);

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
  notifyAdmins(
    'حساب جديد: ' + name,
    (role === 'advertiser' ? 'معلن جديد' + (company ? ' — ' + company : '') : 'صاحب لعبة جديد') + ' — ' + email
  );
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
  if (row.role !== 'admin')
    notifyAdmins(
      'دخول: ' + row.name,
      (row.role === 'advertiser' ? 'معلن' : 'صاحب لعبة') + ' — ' + row.email
    );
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
    genres: GENRES,
    roles: ROLE_LABELS,
    game_status: GAME_STATUS,
    request_status: REQUEST_STATUS,
    payment_status: PAYMENT_STATUS,
    earning_modes: EARNING_MODES,
    platform_share_percent: PLATFORM_SHARE_PERCENT,
    admin_auto_login: ADMIN_AUTO_LOGIN,
    require_payment: REQUIRE_PAYMENT,
    min_budget_egp: MIN_BUDGET_EGP,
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

/** إنشاء إشعار لمستخدم */
function notify(userId, type, title, body, extra) {  extra = extra || {};
  try {
    db.prepare(
      'INSERT INTO notifications (id, user_id, type, title, body, request_id, game_id, created_at) VALUES (?,?,?,?,?,?,?,?)'
    ).run(uid('ntf_'), userId, type, title, body || null, extra.request_id || null, extra.game_id || null, nowISO());
  } catch (e) {}
}

/** إشعار لكل حساب إدارة + ويبهوك اختياري (لو NOTIFY_WEBHOOK_URL مضبوط) */
function notifyAdmins(title, body, extra) {
  let admins = [];
  try {
    admins = db.prepare("SELECT id FROM users WHERE role = 'admin' AND status = 'active'").all();
  } catch (e) {
    admins = [];
  }
  for (const a of admins) notify(a.id, 'admin_alert', title, body, extra || {});
  const hook = String(process.env.NOTIFY_WEBHOOK_URL || '').trim();
  if (!hook) return;
  try {
    fetch(hook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: title + (body ? ' — ' + body : ''), title, body: body || '' }),
      signal: AbortSignal.timeout(8000),
    }).catch(() => {});
  } catch (e) {}
}

/** مبلغ مستحق حي حسب قاعدة أرباح اللعبة (للعرض قبل الاعتماد) */
function liveEarningCents(row) {
  const pool = Math.round(((row.budget_cents || 0) * (100 - PLATFORM_SHARE_PERCENT)) / 100);
  const mode = row.earning_mode || 'percent';
  if (mode === 'fixed_impression') return Math.round(Number(row.earning_rate || 0) * 100 * Number(row.live_impressions || 0));
  if (mode === 'fixed_click') return Math.round(Number(row.earning_rate || 0) * 100 * Number(row.live_clicks || 0));
  return Math.round((pool * Number(row.share_percent || 0)) / 100);
}

const GAME_STATS_SQL = `
  SELECT
    (SELECT COUNT(*) FROM events e WHERE e.game_id = a.id AND e.type = 'impression') AS impressions,
    (SELECT COUNT(*) FROM events e WHERE e.game_id = a.id AND e.type = 'click')      AS clicks,
    (SELECT COUNT(*) FROM ad_placements ca WHERE ca.game_id = a.id AND ca.status='active') AS active_campaigns
  FROM games a WHERE a.id = ?`;

function gameWithStats(gameId) {
  const game = db.prepare('SELECT * FROM games WHERE id = ?').get(gameId);
  if (!game) return null;
  const s = db.prepare(GAME_STATS_SQL).get(gameId);
  const earn = db
    .prepare(
      `SELECT COALESCE(SUM(amount_cents),0) AS total,
              COALESCE(SUM(CASE WHEN status='due'  THEN amount_cents ELSE 0 END),0) AS due,
              COALESCE(SUM(CASE WHEN status='paid' THEN amount_cents ELSE 0 END),0) AS paid
       FROM earnings_ledger WHERE game_id = ?`
    )
    .get(gameId);
  const placements = db
    .prepare('SELECT COUNT(*) AS c FROM ad_placements WHERE game_id = ? AND status = ?')
    .get(gameId, 'active').c;
  return {
    ...game,
    ...s,
    ctr: s.impressions ? +((s.clicks / s.impressions) * 100).toFixed(2) : 0,
    earnings: money(earn.total),
    earnings_due: money(earn.due),
    earnings_paid: money(earn.paid),
    earnings_pending: money(earn.due),
    status_label: (GAME_STATUS[game.status] || {}).label || game.status,
    genre_label: (genreByKey(game.genre) || {}).label || game.genre || null,
    placements_count: placements,
  };
}

function campaignStats(campaignId) {
  const s = db
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM events e WHERE e.request_id=? AND e.type='impression') AS impressions,
        (SELECT COUNT(*) FROM events e WHERE e.request_id=? AND e.type='click') AS clicks`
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
       FROM ad_requests c JOIN users u ON u.id = c.advertiser_id WHERE c.id = ?`
    )
    .get(id);
  if (!c) return null;
  const dist = db
    .prepare(
      `SELECT ca.*, a.name AS game_name, a.platform, a.genre, a.api_key, a.status AS game_status,
              u.name AS publisher_name, u.email AS publisher_email,
              (SELECT COALESCE(SUM(amount_cents),0) FROM earnings_ledger l WHERE l.request_id = ca.request_id AND l.game_id = ca.game_id) AS earn_cents,
              (SELECT COUNT(*) FROM events e WHERE e.request_id = ca.request_id AND e.game_id = ca.game_id AND e.type = 'impression') AS impressions,
              (SELECT COUNT(*) FROM events e WHERE e.request_id = ca.request_id AND e.game_id = ca.game_id AND e.type = 'click') AS clicks
       FROM ad_placements ca
       JOIN games a ON a.id = ca.game_id
       JOIN users u ON u.id = a.user_id
       WHERE ca.request_id = ? ORDER BY ca.created_at`
    )
    .all(id);
  const gamesPool = Math.round((c.budget_cents * (100 - PLATFORM_SHARE_PERCENT)) / 100);
  const allocated = dist
    .filter((d) => (d.earning_mode || 'percent') === 'percent')
    .reduce((s, d) => s + Number(d.share_percent || 0), 0);
  return {
    ...c,
    budget: money(c.budget_cents),
    platform_share_percent: PLATFORM_SHARE_PERCENT,
    admin_auto_login: ADMIN_AUTO_LOGIN,
    platform_cut: money(c.budget_cents - gamesPool),
    games_pool: money(gamesPool),
    allocated_share_percent: +allocated.toFixed(2),
    remaining_share_percent: +Math.max(0, 100 - allocated).toFixed(2),
    status_label: (REQUEST_STATUS[c.status] || {}).label || c.status,
    code: campaignCode(c.id),
    whatsapp: whatsappLink(paymentMessage(c)),
    payment_status_label: (PAYMENT_STATUS[c.payment_status] || {}).label || c.payment_status,
    payment_log: db
      .prepare('SELECT action, method, ref, amount_cents, note, created_at FROM payment_log WHERE request_id = ? ORDER BY created_at')
      .all(id)
      .map((l) => ({ ...l, amount: money(l.amount_cents) })),
    stats: campaignStats(id),
    distribution: dist.map((d) => ({
      ...d,
      earning_mode_label: (earningModeByKey(d.earning_mode) || {}).label || d.earning_mode,
      earn: money(d.earn_cents),
      amount: money(d.earn_cents),
    })),
  };
}

/** إعادة حساب مستحقات التطبيقات من الحملة حسب نسب التوزيع */
/** إعادة حساب سجل الأرباح لطلب: كل لعبة بقاعدة أرباحها (المدفوع ميتغيّرش) */
function refreshLedger(requestId) {
  const c = db.prepare('SELECT * FROM ad_requests WHERE id = ?').get(requestId);
  if (!c) return;
  const gamesPoolCents = Math.round((c.budget_cents * (100 - PLATFORM_SHARE_PERCENT)) / 100);
  const rows = db.prepare('SELECT * FROM ad_placements WHERE request_id = ?').all(requestId);
  const paidGames = new Set(
    db.prepare("SELECT game_id FROM earnings_ledger WHERE request_id = ? AND status = 'paid'").all(requestId).map((r) => r.game_id)
  );
  db.prepare("DELETE FROM earnings_ledger WHERE request_id = ? AND status = 'due'").run(requestId);
  const ins = db.prepare(
    `INSERT INTO earnings_ledger (id, request_id, game_id, publisher_id, amount_cents, impressions, clicks, status, created_at)
     VALUES (?,?,?,?,?,?,?, 'due', ?)`
  );
  const stat = db.prepare(
    `SELECT
       (SELECT COUNT(*) FROM events e WHERE e.request_id=? AND e.game_id=? AND e.type='impression') AS impressions,
       (SELECT COUNT(*) FROM events e WHERE e.request_id=? AND e.game_id=? AND e.type='click') AS clicks`
  );
  for (const d of rows) {
    if (paidGames.has(d.game_id)) continue;
    const game = db.prepare('SELECT * FROM games WHERE id = ?').get(d.game_id);
    if (!game) continue;
    const s = stat.get(requestId, d.game_id, requestId, d.game_id);
    const mode = d.earning_mode || 'percent';
    const rate = Number(d.earning_rate || 0);
    let cents = 0;
    if (mode === 'fixed_impression') cents = Math.round(rate * 100 * s.impressions);
    else if (mode === 'fixed_click') cents = Math.round(rate * 100 * s.clicks);
    else cents = Math.round((gamesPoolCents * Number(d.share_percent || 0)) / 100);
    ins.run(uid('led_'), requestId, d.game_id, game.user_id, cents, s.impressions, s.clicks, nowISO());
  }
}

/* ------------------------------------------------------------------ */
/* صاحب التطبيق (publisher)                                            */
/* ------------------------------------------------------------------ */
GET('/api/publisher/overview', async ({ res, user }) => {
  if (!requireRole(res, user, 'publisher')) return;
  const games = db.prepare('SELECT id FROM games WHERE user_id = ?').all(user.id).map((r) => r.id);
  let impressions = 0, clicks = 0, activeCampaigns = 0;
  for (const id of games) {
    const s = db.prepare(GAME_STATS_SQL).get(id);
    impressions += s.impressions;
    clicks += s.clicks;
    activeCampaigns += s.active_campaigns;
  }
  const earn = db
    .prepare(
      `SELECT COALESCE(SUM(amount_cents),0) AS total,
              COALESCE(SUM(CASE WHEN status='due' THEN amount_cents ELSE 0 END),0) AS due,
              COALESCE(SUM(CASE WHEN status='paid' THEN amount_cents ELSE 0 END),0) AS paid
       FROM earnings_ledger WHERE publisher_id = ?`
    )
    .get(user.id);
  const series = db
    .prepare(
      `SELECT substr(e.created_at,1,10) AS day,
              SUM(CASE WHEN e.type='impression' THEN 1 ELSE 0 END) AS impressions,
              SUM(CASE WHEN e.type='click' THEN 1 ELSE 0 END) AS clicks
       FROM events e WHERE e.game_id IN (SELECT id FROM games WHERE user_id = ?) AND e.created_at >= ?
       GROUP BY day ORDER BY day`
    )
    .all(user.id, new Date(Date.now() - 13 * 864e5).toISOString().slice(0, 10));
  sendJSON(res, 200, {
    ok: true,
    totals: {
      games: games.length,
      impressions,
      clicks,
      ctr: impressions ? +((clicks / impressions) * 100).toFixed(2) : 0,
      active_campaigns: activeCampaigns,
      earnings: money(earn.total),
      earnings_due: money(earn.due),
      earnings_pending: money(earn.due),
      earnings_paid: money(earn.paid),
    },
    series,
  });
});

GET('/api/games', async ({ res, user }) => {
  if (!requireRole(res, user, 'publisher')) return;
  const ids = db.prepare('SELECT id FROM games WHERE user_id = ? ORDER BY created_at DESC').all(user.id);
  sendJSON(res, 200, { ok: true, games: ids.map((r) => gameWithStats(r.id)) });
});

POST('/api/games', async ({ res, user, body }) => {
  if (!requireRole(res, user, 'publisher')) return;
  const name = String(body.name || '').trim();
  const platform = String(body.platform || 'web');
  const genre = String(body.genre || '').trim() || null;
  const gameUid = String(body.game_uid || body.package_id || '').trim() || null;
  const website = String(body.website || '').trim() || null;

  if (name.length < 2) return sendJSON(res, 400, { error: 'name_invalid', message: 'اكتب اسم اللعبة.' });
  if (!PLATFORMS.some((p) => p.key === platform))
    return sendJSON(res, 400, { error: 'platform_invalid', message: 'المنصة مش مدعومة.' });
  if (genre && !genreByKey(genre))
    return sendJSON(res, 400, { error: 'genre_invalid', message: 'نوع اللعبة مش معروف.' });
  const count = db.prepare('SELECT COUNT(*) AS c FROM games WHERE user_id = ?').get(user.id).c;
  if (count >= 25)
    return sendJSON(res, 400, { error: 'game_limit', message: 'الحد الأقصى 25 لعبة لكل حساب.' });

  const id = uid('game_');
  db.prepare(
    `INSERT INTO games (id, user_id, name, genre, platform, game_uid, website, api_key, status, created_at)
     VALUES (?,?,?,?,?,?,?,?, 'pending_review', ?)`
  ).run(id, user.id, name, genre, platform, gameUid, website, newApiKey(), nowISO());
  sendJSON(res, 201, {
    ok: true,
    game: gameWithStats(id),
    message: 'اللعبة اتضافت وهي بانتظار مراجعة الإدارة قبل ما الإعلانات تشتغل عليها.',
  });
});

function ownedGame(user, id) {
  return db.prepare('SELECT * FROM games WHERE id = ? AND user_id = ?').get(id, user.id) || null;
}

GET('/api/games/:id/snippet', async ({ req, res, user, params }) => {
  if (!requireRole(res, user, 'publisher')) return;
  const game = ownedGame(user, params.id);
  if (!game) return sendJSON(res, 404, { error: 'not_found' });
  const b = baseUrl(req);
  const key = game.api_key;
  const adUrl = b + '/api/v1/ad?key=' + encodeURIComponent(key) + '&placement=banner';
  sendJSON(res, 200, {
    ok: true,
    api_key: key,
    base_url: b,
    endpoints: {
      ad: adUrl,
      game: b + '/api/v1/game?key=' + encodeURIComponent(key),
      events: b + '/api/v1/events',
      impression: b + '/api/v1/i/{requestId}?key=' + encodeURIComponent(key),
      click: b + '/api/v1/c/{requestId}?key=' + encodeURIComponent(key),
    },
    snippets: {
      html:
        '<script src="' + b + '/sdk/web/dmp-ads.js" data-key="' + key + '" data-placement="banner"><' + '/script>\n' +
        '<div id="ad-slot"></div>',
      js:
        "fetch('" + adUrl + "')\n" +
        "  .then(function (r) { return r.json(); })\n" +
        "  .then(function (d) {\n" +
        "    if (!d.ad) return; // مفيش إعلان متاح\n" +
        "    document.getElementById('ad-slot').textContent = d.ad.title;\n" +
        "    new Image().src = d.track.impression;\n" +
        "  });",
      curl: "curl '" + adUrl + "'",
    },
    note: 'المفتاح ده خاص بلعبتك — متشاركهوش مع حد.',
  });
});

GET('/api/games/:id', async ({ res, user, params }) => {
  if (!requireRole(res, user, 'publisher')) return;
  const game = ownedGame(user, params.id);
  if (!game) return sendJSON(res, 404, { error: 'not_found' });

  const rows = db
    .prepare(
      `SELECT ca.id AS placement_id, ca.weight, ca.share_percent, ca.earning_mode, ca.earning_rate,
              ca.status AS placement_status, ca.created_at AS assigned_at,
              c.id, c.title, c.body, c.image_url, c.cta, c.placement, c.status, c.budget_cents,
              u.company AS advertiser_company, u.name AS advertiser_name,
              (SELECT COUNT(*) FROM events e WHERE e.request_id=c.id AND e.game_id=ca.game_id AND e.type='impression') AS impressions,
              (SELECT COUNT(*) FROM events e WHERE e.request_id=c.id AND e.game_id=ca.game_id AND e.type='click') AS clicks,
              (SELECT COALESCE(SUM(amount_cents),0) FROM earnings_ledger l WHERE l.request_id=c.id AND l.game_id=ca.game_id) AS earn_cents
       FROM ad_placements ca JOIN ad_requests c ON c.id = ca.request_id
       JOIN users u ON u.id = c.advertiser_id
       WHERE ca.game_id = ? ORDER BY ca.created_at DESC`
    )
    .all(game.id);

  const series = db
    .prepare(
      `SELECT substr(created_at,1,10) AS day,
              SUM(CASE WHEN type='impression' THEN 1 ELSE 0 END) AS impressions,
              SUM(CASE WHEN type='click' THEN 1 ELSE 0 END) AS clicks
       FROM events WHERE game_id = ? AND created_at >= ?
       GROUP BY day ORDER BY day`
    )
    .all(game.id, new Date(Date.now() - 13 * 864e5).toISOString().slice(0, 10));

  const ledger = db
    .prepare(
      `SELECT l.*, c.title AS request_title, c.budget_cents, pl.earning_mode, pl.earning_rate, pl.share_percent,
              (SELECT COUNT(*) FROM events e WHERE e.request_id=l.request_id AND e.game_id=l.game_id AND e.type='impression') AS live_impressions,
              (SELECT COUNT(*) FROM events e WHERE e.request_id=l.request_id AND e.game_id=l.game_id AND e.type='click') AS live_clicks
       FROM earnings_ledger l JOIN ad_requests c ON c.id = l.request_id
       LEFT JOIN ad_placements pl ON pl.request_id=l.request_id AND pl.game_id=l.game_id
       WHERE l.game_id = ? ORDER BY l.created_at DESC`
    )
    .all(game.id);

  const requests = rows.map((r) => ({
    ...r,
    budget: money(r.budget_cents),
    earn: money(r.earn_cents),
    earning_mode_label: (earningModeByKey(r.earning_mode) || {}).label || r.earning_mode,
    status_label: (REQUEST_STATUS[r.status] || {}).label || r.status,
  }));

  sendJSON(res, 200, {
    ok: true,
    game: gameWithStats(game.id),
    requests,
    campaigns: requests,
    series,
    ledger: ledger.map((l) => ({
      ...l,
      impressions: l.live_impressions,
      clicks: l.live_clicks,
      amount: money(l.status === 'due' ? liveEarningCents(l) : l.amount_cents),
    })),
    payouts: ledger.map((l) => ({
      ...l,
      amount: money(l.status === 'due' ? liveEarningCents(l) : l.amount_cents),
      campaign_title: l.request_title,
      status: l.status === 'due' ? 'pending' : 'paid',
    })),
  });
});

PATCH('/api/games/:id', async ({ res, user, params, body }) => {
  if (!requireRole(res, user, 'publisher')) return;
  const game = ownedGame(user, params.id);
  if (!game) return sendJSON(res, 404, { error: 'not_found' });
  const name = body.name !== undefined ? String(body.name).trim() : game.name;
  if (name.length < 2) return sendJSON(res, 400, { error: 'name_invalid', message: 'اكتب اسم اللعبة.' });
  const genre = body.genre !== undefined ? String(body.genre).trim() || null : game.genre;
  if (genre && !genreByKey(genre)) return sendJSON(res, 400, { error: 'genre_invalid' });
  const gameUid = body.game_uid !== undefined ? String(body.game_uid).trim() || null : game.game_uid;
  const website = body.website !== undefined ? String(body.website).trim() || null : game.website;
  const platform = body.platform && PLATFORMS.some((p) => p.key === body.platform) ? body.platform : game.platform;
  db.prepare('UPDATE games SET name=?, genre=?, game_uid=?, website=?, platform=? WHERE id=?').run(
    name, genre, gameUid, website, platform, game.id
  );
  sendJSON(res, 200, { ok: true, game: gameWithStats(game.id) });
});

POST('/api/games/:id/key', async ({ res, user, params }) => {
  if (!requireRole(res, user, 'publisher')) return;
  const game = ownedGame(user, params.id);
  if (!game) return sendJSON(res, 404, { error: 'not_found' });
  const key = newApiKey();
  db.prepare('UPDATE games SET api_key = ? WHERE id = ?').run(key, game.id);
  sendJSON(res, 200, { ok: true, api_key: key });
});

/* ------------------------------------------------------------------ */
/* المعلن (advertiser)                                                 */
/* ------------------------------------------------------------------ */
GET('/api/advertiser/overview', async ({ res, user }) => {
  if (!requireRole(res, user, 'advertiser')) return;
  const rows = db.prepare('SELECT * FROM ad_requests WHERE advertiser_id = ? ORDER BY created_at DESC').all(user.id);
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
       FROM events e JOIN ad_requests c ON c.id = e.request_id
       WHERE c.advertiser_id = ? AND e.created_at >= ? GROUP BY day ORDER BY day`
    )
    .all(user.id, new Date(Date.now() - 13 * 864e5).toISOString().slice(0, 10));
  const count = (st) => rows.filter((c) => c.status === st).length;
  const unread = db
    .prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read_at IS NULL')
    .get(user.id).c;

  sendJSON(res, 200, {
    ok: true,
    totals: {
      ad_requests: rows.length,
      pending: count('pending_review'),
      approved: count('approved'),
      in_distribution: count('in_distribution'),
      completed: count('completed'),
      rejected: count('rejected'),
      active: count('approved') + count('in_distribution'),
      impressions,
      clicks,
      ctr: impressions ? +((clicks / impressions) * 100).toFixed(2) : 0,
      budget: money(budget),
      unread_notifications: unread,
    },
    recent: rows.slice(0, 5).map((c) => ({
      ...c,
      budget: money(c.budget_cents),
      status_label: (REQUEST_STATUS[c.status] || {}).label || c.status,
    })),
    series,
  });
});

GET('/api/requests', async ({ res, user }) => {
  if (!requireRole(res, user, 'advertiser')) return;
  const rows = db
    .prepare('SELECT * FROM ad_requests WHERE advertiser_id = ? ORDER BY created_at DESC')
    .all(user.id);
  const list = rows.map((c) => ({
    ...c,
    budget: money(c.budget_cents),
    status_label: (REQUEST_STATUS[c.status] || {}).label || c.status,
    stats: campaignStats(c.id),
    games: db.prepare('SELECT COUNT(*) AS c FROM ad_placements WHERE request_id = ?').get(c.id).c,
  }));
  sendJSON(res, 200, { ok: true, requests: list, ad_requests: list, campaigns: list });
});

POST('/api/requests', async ({ res, user, body }) => {
  if (!requireRole(res, user, 'advertiser')) return;
  const title = String(body.title || '').trim();
  const clickUrl = String(body.click_url || '').trim();
  const placement = String(body.placement || 'banner');
  const budget = Number(body.budget || 0);
  const durationDays = body.duration_days === undefined || body.duration_days === '' ? null : Math.max(1, Math.min(365, Math.round(Number(body.duration_days) || 0)));

  if (title.length < 2)
    return sendJSON(res, 400, { error: 'title_required', message: 'اكتب عنوان الإعلان.' });
  if (!/^https?:\/\/.+/i.test(clickUrl))
    return sendJSON(res, 400, { error: 'click_url_invalid', message: 'لينك الوجهة لازم يبدأ بـhttp أو https.' });
  if (!placementByKey(placement))
    return sendJSON(res, 400, { error: 'placement_invalid', message: 'اختار موضع إعلاني صحيح.' });
  if (!(budget >= MIN_BUDGET_EGP) || budget > 10_000_000)
    return sendJSON(res, 400, { error: 'budget_too_low', message: 'أقل ميزانية لطلب الإعلان ' + MIN_BUDGET_EGP + ' جنيه.' });

  const pending = db
    .prepare("SELECT COUNT(*) AS c FROM ad_requests WHERE advertiser_id = ? AND status = 'pending_review'")
    .get(user.id).c;
  if (pending >= 10)
    return sendJSON(res, 400, { error: 'too_many_pending', message: 'عندك 10 طلبات قيد المراجعة بالفعل. استنى المراجعة.' });

  const id = uid('req_');
  db.prepare(
    `INSERT INTO ad_requests (id, advertiser_id, brand, title, body, image_url, click_url, cta, placement,
      budget_cents, duration_days, objective, contact_name, contact_phone, contact_email, status, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'pending_review', ?)`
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
    durationDays,
    String(body.objective || '').trim() || null,
    String(body.contact_name || user.name || '').trim() || null,
    String(body.contact_phone || user.phone || '').trim() || null,
    String(body.contact_email || user.email || '').trim() || null,
    nowISO()
  );
  notify(user.id, 'request_submitted', 'طلب الإعلان وصل للمراجعة', 'الطلب: ' + title, { request_id: id });
  sendJSON(res, 201, { ok: true, request: campaignFull(id), campaign: campaignFull(id) });
});

GET('/api/requests/:id', async ({ res, user, params }) => {
  if (!user) return sendJSON(res, 401, { error: 'unauthorized' });
  const c = campaignFull(params.id);
  if (!c) return sendJSON(res, 404, { error: 'not_found' });
  if (user.role === 'advertiser' && c.advertiser_id !== user.id)
    return sendJSON(res, 403, { error: 'forbidden' });
  if (user.role === 'publisher') return sendJSON(res, 403, { error: 'forbidden' });
  sendJSON(res, 200, { ok: true, campaign: c });
});

PATCH('/api/requests/:id', async ({ res, user, params, body }) => {
  if (!requireRole(res, user, 'advertiser')) return;
  const c = db.prepare('SELECT * FROM ad_requests WHERE id = ? AND advertiser_id = ?').get(params.id, user.id);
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
    'UPDATE ad_requests SET title=?, body=?, image_url=?, click_url=?, cta=?, placement=?, budget_cents=?, brand=? WHERE id=?'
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
GET('/api/notifications', async ({ res, user, query }) => {
  if (!user) return sendJSON(res, 401, { error: 'unauthorized' });
  const onlyUnread = query.get('unread') === '1';
  const rows = db
    .prepare(
      `SELECT * FROM notifications WHERE user_id = ? ${onlyUnread ? 'AND read_at IS NULL' : ''}
       ORDER BY created_at DESC LIMIT 100`
    )
    .all(user.id);
  const unread = db
    .prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read_at IS NULL')
    .get(user.id).c;
  sendJSON(res, 200, { ok: true, notifications: rows, unread });
});

POST('/api/notifications/read', async ({ res, user, body }) => {
  if (!user) return sendJSON(res, 401, { error: 'unauthorized' });
  if (body && body.id) {
    db.prepare('UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ?').run(nowISO(), String(body.id), user.id);
  } else {
    db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL').run(nowISO(), user.id);
  }
  sendJSON(res, 200, { ok: true });
});

/* ------------------------------------------------------------------ */
/* ملفات في قاعدة البيانات (صور + ملفات التركيب) — بتفضل بعد إعادة النشر */
/* ------------------------------------------------------------------ */
function saveBlob(bytes, mime) {
  const id = 'blob_' + crypto.randomBytes(12).toString('hex');
  db.prepare('INSERT INTO file_blobs (id, mime, bytes, created_at) VALUES (?,?,?,?)').run(
    id,
    mime || null,
    Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes),
    nowISO()
  );
  return id;
}

function readBlob(id) {
  if (!id) return null;
  const row = db.prepare('SELECT mime, bytes FROM file_blobs WHERE id = ?').get(String(id));
  if (!row) return null;
  const raw = row.bytes;
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || '');
  return { mime: row.mime || 'application/octet-stream', bytes };
}

/** مسار ملف التركيب: إما db:<blob> (الطبيعي) أو مسار على القرص (نسخ قديمة) */
function readJobBytes(row, which) {
  const p = which === 'original' ? row.original_path : row.result_path;
  if (!p) return null;
  if (String(p).startsWith('db:')) {
    const b = readBlob(String(p).slice(3));
    return b ? b.bytes : null;
  }
  return fs.existsSync(p) ? fs.readFileSync(p) : null;
}

/* ------------------------------------------------------------------ */
/* التركيب التلقائي لكود الإعلانات                                      */
/* ------------------------------------------------------------------ */
const INSTALL_DIR = path.join(DATA_DIR, 'installs');
fs.mkdirSync(INSTALL_DIR, { recursive: true });
const MAX_INSTALL_BYTES = 8 * 1024 * 1024;
/** سقف كود اللصق — لعبة كاملة بملف واحد */
const MAX_PASTE_BYTES = 6 * 1024 * 1024;

function pickMainHtml(names) {
  const lower = names.map((n) => n.toLowerCase());
  const idx = (re) => lower.findIndex((n) => re.test(n));
  let i = idx(/(^|\/)index\.html?$/);
  if (i < 0) i = idx(/(^|\/)main\.html?$/);
  if (i < 0) i = idx(/\.html?$/);
  return i;
}

POST('/api/install', async ({ req, res, user, body }) => {
  if (!requireRole(res, user, 'publisher')) return;
  const game = db.prepare('SELECT * FROM games WHERE id = ? AND user_id = ?').get(String(body.game_id || ''), user.id);
  if (!game) return sendJSON(res, 404, { error: 'game_not_found', message: 'اختار لعبة من ألعابك.' });
  const placement = String(body.placement || 'banner');
  if (!placementByKey(placement)) return sendJSON(res, 400, { error: 'placement_invalid', message: 'الموضع مش معروف.' });
  const mode = body.mode === 'all' ? 'all' : 'main';
  const filename = String(body.filename || '').trim() || 'game.html';
  const raw = String(body.data || '');
  if (!raw) return sendJSON(res, 400, { error: 'file_missing', message: 'ارفع ملف اللعبة الأول (HTML أو ZIP).' });

  let buf;
  try { buf = Buffer.from(raw, 'base64'); } catch { return sendJSON(res, 400, { error: 'file_invalid', message: 'الملف مش مقروء.' }); }
  if (!buf.length) return sendJSON(res, 400, { error: 'file_empty', message: 'الملف فاضي.' });
  if (buf.length > MAX_INSTALL_BYTES)
    return sendJSON(res, 413, { error: 'file_too_large', message: 'أقصى حجم 8 ميجا.' });

  const isZip = /\.zip$/i.test(filename) || (buf[0] === 0x50 && buf[1] === 0x4b);
  const isHtml = installer.isHtmlName(filename) || (!isZip && /<html|<body|<!doctype/i.test(buf.slice(0, 4096).toString('utf8')));
  if (!isZip && !isHtml)
    return sendJSON(res, 400, {
      error: 'unsupported_file',
      message: 'الملف لازم يكون صفحة HTML (.html/.htm) أو ملف ZIP فيه صفحات اللعبة.',
    });

  const id = uid('inst_');
  const dir = path.join(INSTALL_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  const baseUrl = baseUrlOf(req);
  const opts = { baseUrl, apiKey: game.api_key, placement };

  let report = { files: [], changes: [], diff: [], injected: 0, total: 0 };
  let resultName;
  let resultBuf;
  let originalName;
  let originalBuf = buf;

  try {
    if (!isZip) {
      const html = buf.toString('utf8');
      const info = installer.analyze(html);
      if (!info.isHtml)
        return sendJSON(res, 400, { error: 'not_html', message: 'الملف مش صفحة HTML واضحة (مفيش <html> ولا <body>).' });
      const out = installer.injectIntoHtml(html, opts);
      report.files.push({ name: filename, changes: out.changes, injected: true });
      report.changes = out.changes;
      report.diff = installer.diffLines(html, out.html);
      report.injected = 1;
      report.total = 1;
      resultBuf = Buffer.from(out.html, 'utf8');
      resultName = filename.replace(/\.html?$/i, '') + '-with-ads.html';
      originalName = filename;
    } else {
      const files = unzip(buf);
      const htmlNames = files.filter((f) => installer.isHtmlName(f.name)).map((f) => f.name);
      if (!htmlNames.length)
        return sendJSON(res, 400, {
          error: 'no_html_in_zip',
          message: 'مفيش صفحات HTML جوه الـZIP. لازم الملف يكون فيه صفحة اللعبة (.html).',
        });
      const mainIdx = pickMainHtml(htmlNames);
      const targets = mode === 'all' ? htmlNames : [htmlNames[mainIdx < 0 ? 0 : mainIdx]];
      const outFiles = [];
      for (const f of files) {
        if (targets.includes(f.name)) {
          const html = f.data.toString('utf8');
          const out = installer.injectIntoHtml(html, opts);
          outFiles.push({ name: f.name, data: Buffer.from(out.html, 'utf8') });
          report.files.push({ name: f.name, changes: out.changes, injected: true });
          report.injected++;
          if (f.name === targets[0]) {
            report.changes = out.changes;
            report.diff = installer.diffLines(html, out.html);
          }
        } else {
          outFiles.push({ name: f.name, data: f.data });
        }
      }
      report.total = htmlNames.length;
      resultBuf = zip(outFiles);
      resultName = filename.replace(/\.zip$/i, '') + '-with-ads.zip';
      originalName = filename;
    }
  } catch (e) {
    db.prepare(
      `INSERT INTO install_jobs (id, user_id, game_id, filename, kind, placement, mode, status, files_count, injected_count, changes_json, diff_json, created_at)
       VALUES (?,?,?,?,?,?,?, 'failed', 0, 0, ?, ?, ?)`
    ).run(id, user.id, game.id, filename, isZip ? 'zip' : 'html', placement, mode, JSON.stringify([String(e.message || e)]), '[]', nowISO());
    return sendJSON(res, 400, { error: 'install_failed', message: 'التركيب فشل: ' + (e.message || 'ملف غير مدعوم') });
  }

  const originalPath = 'db:' + saveBlob(originalBuf, isZip ? 'application/zip' : 'text/html; charset=utf-8');
  const resultPath = 'db:' + saveBlob(resultBuf, isZip ? 'application/zip' : 'text/html; charset=utf-8');

  db.prepare(
    `INSERT INTO install_jobs (id, user_id, game_id, filename, kind, placement, mode, status, files_count, injected_count, changes_json, diff_json, original_path, result_path, created_at)
     VALUES (?,?,?,?,?,?,?, 'done', ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id, user.id, game.id, filename, isZip ? 'zip' : 'html', placement, mode,
    report.total, report.injected, JSON.stringify(report.changes), JSON.stringify(report.diff),
    originalPath, resultPath, nowISO()
  );

  sendJSON(res, 200, {
    ok: true,
    job: installJobView(db.prepare('SELECT * FROM install_jobs WHERE id = ?').get(id), false),
    game: { id: game.id, name: game.name, status: game.status },
    result_name: resultName,
    download: '/api/install/jobs/' + id + '/download',
    original: '/api/install/jobs/' + id + '/original',
    diff: report.diff,
    changes: report.changes,
    files: report.files,
  });
});

function installJobView(row, withDiff) {
  if (!row) return null;
  const game = db.prepare('SELECT name FROM games WHERE id = ?').get(row.game_id);
  return {
    id: row.id,
    game_id: row.game_id,
    game_name: game ? game.name : null,
    filename: row.filename,
    kind: row.kind,
    placement: row.placement,
    mode: row.mode,
    status: row.status,
    files_count: row.files_count,
    injected_count: row.injected_count,
    changes: JSON.parse(row.changes_json || '[]'),
    diff: withDiff ? JSON.parse(row.diff_json || '[]') : undefined,
    created_at: row.created_at,
    download: row.status === 'failed' ? null : '/api/install/jobs/' + row.id + '/download',
    original: row.original_path ? '/api/install/jobs/' + row.id + '/original' : null,
  };
}

GET('/api/install/jobs', async ({ res, user }) => {
  if (!requireRole(res, user, 'publisher')) return;
  const rows = db.prepare('SELECT * FROM install_jobs WHERE user_id = ? ORDER BY created_at DESC LIMIT 50').all(user.id);
  sendJSON(res, 200, { ok: true, jobs: rows.map((r) => installJobView(r, false)) });
});

GET('/api/install/jobs/:id', async ({ res, user, params }) => {
  if (!requireRole(res, user, 'publisher')) return;
  const row = db.prepare('SELECT * FROM install_jobs WHERE id = ? AND user_id = ?').get(params.id, user.id);
  if (!row) return sendJSON(res, 404, { error: 'not_found' });
  sendJSON(res, 200, { ok: true, job: installJobView(row, true) });
});

function sendJobFile(res, row, which) {
  const p = which === 'original' ? row.original_path : row.result_path;
  const bytes = readJobBytes(row, which);
  if (!bytes) return sendJSON(res, 404, { error: 'file_missing', message: 'الملف مش موجود على السيرفر.' });
  const name = row.filename ? (which === 'original' ? row.filename : 'with-ads-' + row.filename) : path.basename(String(p));
  const type = row.kind === 'zip' ? 'application/zip' : 'text/html; charset=utf-8';
  send(res, 200, bytes, {
    'Content-Type': type,
    'Content-Disposition': 'attachment; filename="' + encodeURIComponent(name) + '"',
    'Cache-Control': 'no-store',
  });
}

GET('/api/install/jobs/:id/download', async ({ res, user, params }) => {
  if (!requireRole(res, user, 'publisher')) return;
  const row = db.prepare('SELECT * FROM install_jobs WHERE id = ? AND user_id = ?').get(params.id, user.id);
  if (!row) return sendJSON(res, 404, { error: 'not_found' });
  sendJobFile(res, row, 'result');
});

GET('/api/install/jobs/:id/original', async ({ res, user, params }) => {
  if (!requireRole(res, user, 'publisher')) return;
  const row = db.prepare('SELECT * FROM install_jobs WHERE id = ? AND user_id = ?').get(params.id, user.id);
  if (!row) return sendJSON(res, 404, { error: 'not_found' });
  sendJobFile(res, row, 'original');
});

POST('/api/install/jobs/:id/rollback', async ({ res, user, params }) => {
  if (!requireRole(res, user, 'publisher')) return;
  const row = db.prepare('SELECT * FROM install_jobs WHERE id = ? AND user_id = ?').get(params.id, user.id);
  if (!row) return sendJSON(res, 404, { error: 'not_found' });
  db.prepare("UPDATE install_jobs SET status = 'rolled_back' WHERE id = ?").run(row.id);
  sendJSON(res, 200, { ok: true, original: '/api/install/jobs/' + row.id + '/original' });
});

/* ------------------------------------------------------------------ */
/* الحقن الذكي بالذكاء الاصطناعي (لصق الكود)                            */
/* ------------------------------------------------------------------ */
function aiSummary(r) {
  return {
    used: !!r.used,
    model: r.model || null,
    source: r.source || null,
    ms: r.ms || null,
    reason: r.reason || null,
    error: r.error || null,
    suggested: (r.plan && r.plan.recommended_insert) || null,
    notes: (r.plan && r.plan.notes) || null,
    risks: (r.plan && r.plan.risks) || [],
  };
}

POST('/api/install/paste', async ({ req, res, user, body }) => {
  if (!requireRole(res, user, 'publisher')) return;
  if (!rateLimit('paste:' + user.id, 40, 3600_000))
    return sendJSON(res, 429, { error: 'too_many_requests', message: 'عمليات حقن كتير في وقت قصير. جرب بعد شوية.' });

  const game = db.prepare('SELECT * FROM games WHERE id = ? AND user_id = ?').get(String(body.game_id || ''), user.id);
  if (!game) return sendJSON(res, 404, { error: 'game_not_found', message: 'اختار لعبة من ألعابك.' });
  const placement = String(body.placement || 'banner');
  if (!placementByKey(placement)) return sendJSON(res, 400, { error: 'placement_invalid', message: 'الموضع مش معروف.' });

  const code = String(body.code == null ? '' : body.code);
  if (!code.trim()) return sendJSON(res, 400, { error: 'code_missing', message: 'الصق كود لعبتك الأول.' });
  if (Buffer.byteLength(code) > MAX_PASTE_BYTES)
    return sendJSON(res, 413, { error: 'code_too_large', message: 'الكود كبير أوي — الحد 6 ميجا.' });

  const started = Date.now();
  const structure = injector.structureOf(code);
  const aiResult = await ai.analyze({ code, structure, placement, gameName: game.name });
  const plan = injector.plan(structure, aiResult.used ? aiResult.plan : null, aiResult.used);
  const opts = { baseUrl: baseUrlOf(req), apiKey: game.api_key, placement, strategy: plan.strategy };

  let injection;
  try {
    injection = injector.inject(code, opts);
  } catch (e) {
    return sendJSON(res, 500, { error: 'inject_failed', message: 'الحقن فشل: ' + (e.message || 'خطأ غير متوقع') });
  }

  const verification = injector.validate(code, injection.code, injection, opts);
  if (!verification.ok) {
    const failed = verification.checks.filter((c) => !c.ok).map((c) => c.label);
    return sendJSON(res, 422, {
      error: 'verification_failed',
      message: 'التحقق الآلي رفض الناتج فمش هنسلّمه: ' + failed.join('، '),
      verification,
      plan,
      ai: aiSummary(aiResult),
    });
  }

  const filename = String(body.filename || '').trim() || 'game.html';
  const id = uid('inst_');
  const dir = path.join(INSTALL_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  const safeName = filename.replace(/[^\w.\-]+/g, '_').slice(-80) || 'original.html';
  const originalPath = 'db:' + saveBlob(Buffer.from(code, 'utf8'), 'text/html; charset=utf-8');
  const resultPath = 'db:' + saveBlob(Buffer.from(injection.code, 'utf8'), 'text/html; charset=utf-8');

  const diff = installer.diffLines(code, injection.code);
  db.prepare(
    `INSERT INTO install_jobs (id, user_id, game_id, filename, kind, placement, mode, status, files_count, injected_count, changes_json, diff_json, original_path, result_path, created_at)
     VALUES (?,?,?,?, 'paste', ?, 'main', 'done', 1, 1, ?, ?, ?, ?, ?)`
  ).run(
    id, user.id, game.id, filename, placement,
    JSON.stringify(injection.changes), JSON.stringify(diff),
    originalPath, resultPath, nowISO()
  );

  sendJSON(res, 200, {
    ok: true,
    job: installJobView(db.prepare('SELECT * FROM install_jobs WHERE id = ?').get(id), false),
    game: { id: game.id, name: game.name, status: game.status },
    api_key: game.api_key,
    code: injection.code,
    strategy: plan.strategy,
    strategy_label: plan.strategy_label,
    plan,
    ai: aiSummary(aiResult),
    verification,
    changes: injection.changes,
    diff,
    stats: {
      bytes_in: structure.bytes,
      bytes_out: Buffer.byteLength(injection.code),
      added: verification.inserted_bytes,
      lines_in: structure.lines,
      ms: Date.now() - started,
    },
    preview: '/api/install/jobs/' + id + '/preview',
    download: '/api/install/jobs/' + id + '/download',
    original: '/api/install/jobs/' + id + '/original',
  });
});

/** معاينة اللعبة بعد الحقن (HTML متسربل في sandbox عشان مايقدرش يلمس جلسة المنصة) */
GET('/api/install/jobs/:id/preview', async ({ res, user, params }) => {
  if (!requireRole(res, user, 'publisher')) return;
  const row = db.prepare('SELECT * FROM install_jobs WHERE id = ? AND user_id = ?').get(params.id, user.id);
  const bytes = row ? readJobBytes(row, 'result') : null;
  if (!bytes) return sendJSON(res, 404, { error: 'file_missing', message: 'الملف مش موجود.' });
  send(res, 200, bytes, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'SAMEORIGIN',
    'Content-Security-Policy': "sandbox allow-scripts allow-popups allow-forms allow-modals",
  });
});

/* ------------------------------------------------------------------ */
/* إعدادات الذكاء الاصطناعي (لوحة الإدارة)                              */
/* ------------------------------------------------------------------ */
GET('/api/admin/ai-settings', async ({ res, user }) => {
  if (!requireRole(res, user, 'admin')) return;
  sendJSON(res, 200, { ok: true, ai: ai.publicConfig() });
});

POST('/api/admin/ai-settings', async ({ res, user, body }) => {
  if (!requireRole(res, user, 'admin')) return;
  const key = String(body.api_key || '').trim();
  const model = String(body.model || '').trim();
  if (body.clear === true) {
    ai.setSetting('ai_api_key', null);
    return sendJSON(res, 200, { ok: true, ai: ai.publicConfig() });
  }
  if (key) {
    const test = await ai.testKey(key, model || ai.publicConfig().model);
    if (!test.ok)
      return sendJSON(res, 400, {
        error: 'key_test_failed',
        message: 'المفتاح مش شغال فمش هنحفظه: ' + (test.error || 'خطأ غير معروف'),
        test,
      });
  }
  if (key) ai.setSetting('ai_api_key', key);
  if (model) ai.setSetting('ai_model', model);
  sendJSON(res, 200, { ok: true, ai: ai.publicConfig() });
});

/** تغيير باسورد الأدمن (من صفحة الإعدادات) — بيقفل أي جلسات تانية */
POST('/api/admin/password', async ({ res, user, body, session }) => {
  if (!requireRole(res, user, 'admin')) return;
  const pwd = String(body.new_password || '');
  const confirm = String(body.confirm_password === undefined ? pwd : body.confirm_password);
  if (pwd.length < 10)
    return sendJSON(res, 400, { error: 'password_short', message: 'الباسورد لازم ١٠ حروف على الأقل.' });
  if (pwd !== confirm)
    return sendJSON(res, 400, { error: 'password_mismatch', message: 'الباسوردين مش زي بعض.' });
  if (pwd === String(body.current_password || ''))
    return sendJSON(res, 400, { error: 'password_same', message: 'ده نفس الباسورد الحالي.' });
  const { salt, hash } = hashPassword(pwd);
  db.prepare('UPDATE users SET pass_hash = ?, salt = ? WHERE id = ?').run(hash, salt, user.id);
  if (session && session.token)
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(user.id, session.token);
  else db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
  sendJSON(res, 200, { ok: true, message: 'الباسورد اتغير، وأي جلسة تانية اتقفلت.' });
});

GET('/api/admin/overview', async ({ res, user }) => {
  if (!requireRole(res, user, 'admin')) return;
  const today = new Date().toISOString().slice(0, 10);
  const one = (sql, ...a) => db.prepare(sql).get(...a).v;
  const totals = {
    publishers: one("SELECT COUNT(*) AS v FROM users WHERE role='publisher'"),
    advertisers: one("SELECT COUNT(*) AS v FROM users WHERE role='advertiser'"),
    games: one('SELECT COUNT(*) AS v FROM games'),
    pending: one("SELECT COUNT(*) AS v FROM ad_requests WHERE status='pending_review'"),
    approved: one("SELECT COUNT(*) AS v FROM ad_requests WHERE status='approved'"),
    in_distribution: one("SELECT COUNT(*) AS v FROM ad_requests WHERE status='in_distribution'"),
    completed: one("SELECT COUNT(*) AS v FROM ad_requests WHERE status='completed'"),
    rejected: one("SELECT COUNT(*) AS v FROM ad_requests WHERE status='rejected'"),
    games_pending: one("SELECT COUNT(*) AS v FROM games WHERE status='pending_review'"),
    active_campaigns: one("SELECT COUNT(*) AS v FROM ad_requests WHERE status IN ('approved','in_distribution')"),
    impressions_today: one("SELECT COUNT(*) AS v FROM events WHERE type='impression' AND substr(created_at,1,10)=?", today),
    clicks_today: one("SELECT COUNT(*) AS v FROM events WHERE type='click' AND substr(created_at,1,10)=?", today),
    impressions_total: one("SELECT COUNT(*) AS v FROM events WHERE type='impression'"),
    clicks_total: one("SELECT COUNT(*) AS v FROM events WHERE type='click'"),
    budget_total: money(one("SELECT COALESCE(SUM(budget_cents),0) AS v FROM ad_requests WHERE status IN ('approved','in_distribution','completed')")),
    payouts_pending: money(one("SELECT COALESCE(SUM(amount_cents),0) AS v FROM earnings_ledger WHERE status='due'")),
    earnings_due: money(one("SELECT COALESCE(SUM(amount_cents),0) AS v FROM earnings_ledger WHERE status='due'")),
    earnings_paid: money(one("SELECT COALESCE(SUM(amount_cents),0) AS v FROM earnings_ledger WHERE status='paid'")),
    payouts_paid: money(one("SELECT COALESCE(SUM(amount_cents),0) AS v FROM earnings_ledger WHERE status='paid'")),
    payments_claimed: one("SELECT COUNT(*) AS v FROM ad_requests WHERE payment_status='claimed'"),
    payments_paid_total: money(one("SELECT COALESCE(SUM(budget_cents),0) AS v FROM ad_requests WHERE payment_status='paid'")),
    payments_unpaid: one("SELECT COUNT(*) AS v FROM ad_requests WHERE payment_status='unpaid' AND status!='rejected'"),
    platform_share_percent: PLATFORM_SHARE_PERCENT,
    admin_auto_login: ADMIN_AUTO_LOGIN,
    platform_revenue: money(
      Math.round(
        (one("SELECT COALESCE(SUM(budget_cents),0) AS v FROM ad_requests WHERE status IN ('approved','in_distribution','completed')") *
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
              (SELECT COUNT(*) FROM events e WHERE e.game_id=a.id AND e.type='impression') AS impressions,
              (SELECT COUNT(*) FROM events e WHERE e.game_id=a.id AND e.type='click') AS clicks,
              (SELECT COALESCE(SUM(amount_cents),0) FROM earnings_ledger p WHERE p.game_id=a.id) AS earn_cents
       FROM games a JOIN users u ON u.id=a.user_id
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

GET('/api/admin/requests', async ({ res, user, query }) => {
  if (!requireRole(res, user, 'admin')) return;
  const status = query.get('status') || 'pending_review';
  const rows = db
    .prepare(
      `SELECT c.*, u.name AS advertiser_name, u.email AS advertiser_email, u.company AS advertiser_company,
              (SELECT COUNT(*) FROM ad_placements ca WHERE ca.request_id=c.id) AS apps_count,
              (SELECT COUNT(*) FROM events e WHERE e.request_id=c.id AND e.type='impression') AS impressions,
              (SELECT COUNT(*) FROM events e WHERE e.request_id=c.id AND e.type='click') AS clicks
       FROM ad_requests c JOIN users u ON u.id=c.advertiser_id
       WHERE (? = 'all' OR c.status = ?)
       ORDER BY c.created_at DESC LIMIT 200`
    )
    .all(status, status);
  sendJSON(res, 200, {
    ok: true,
    requests: rows.map((c) => ({
      ...c,
      budget: money(c.budget_cents),
      status_label: (REQUEST_STATUS[c.status] || {}).label || c.status,
    })),
    ad_requests: rows.map((c) => ({ ...c, budget: money(c.budget_cents) })),
  });
});

GET('/api/admin/requests/:id', async ({ res, user, params }) => {
  if (!requireRole(res, user, 'admin')) return;
  const c = campaignFull(params.id);
  if (!c) return sendJSON(res, 404, { error: 'not_found' });
  sendJSON(res, 200, { ok: true, campaign: c });
});

/** المعلن بلّغ إنه بعت الفلوس (بيتحوّل لـ"بانتظار تأكيد الدفع") */
POST('/api/requests/:id/pay', async ({ res, user, params, body }) => {
  if (!requireRole(res, user, 'advertiser')) return;
  const c = db.prepare('SELECT * FROM ad_requests WHERE id = ? AND advertiser_id = ?').get(params.id, user.id);
  if (!c) return sendJSON(res, 404, { error: 'not_found' });
  if (c.status === 'rejected') return sendJSON(res, 409, { error: 'campaign_rejected' });
  if (c.payment_status === 'paid')
    return sendJSON(res, 409, { error: 'already_paid', message: 'الحملة مدفوعة بالفعل.' });

  db.prepare(
    "UPDATE ad_requests SET payment_status='claimed', payment_method='whatsapp', payment_note=? WHERE id=?"
  ).run(String(body.note || '').trim() || null, c.id);
  db.prepare(
    'INSERT INTO payment_log (id, request_id, action, method, ref, amount_cents, note, actor_id, created_at) VALUES (?,?,?,?,?,?,?,?,?)'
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
POST('/api/admin/requests/:id/payment', async ({ res, user, params, body }) => {
  if (!requireRole(res, user, 'admin')) return;
  const c = db.prepare('SELECT * FROM ad_requests WHERE id = ?').get(params.id);
  if (!c) return sendJSON(res, 404, { error: 'not_found' });
  const action = String(body.action || '');
  if (!['confirm', 'reject'].includes(action)) return sendJSON(res, 400, { error: 'action_invalid' });

  if (action === 'confirm') {
    db.prepare("UPDATE ad_requests SET payment_status='paid', paid_at=?, payment_note=? WHERE id=?").run(
      nowISO(),
      String(body.note || '').trim() || c.payment_note || null,
      c.id
    );
  } else {
    db.prepare("UPDATE ad_requests SET payment_status='unpaid', payment_note=? WHERE id=?").run(
      String(body.note || '').trim() || null,
      c.id
    );
  }
  db.prepare(
    'INSERT INTO payment_log (id, request_id, action, method, ref, amount_cents, note, actor_id, created_at) VALUES (?,?,?,?,?,?,?,?,?)'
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

POST('/api/admin/requests/:id/approve', async ({ res, user, params, body }) => {
  if (!requireRole(res, user, 'admin')) return;
  const c = db.prepare('SELECT * FROM ad_requests WHERE id = ?').get(params.id);
  if (!c) return sendJSON(res, 404, { error: 'not_found' });
  if (c.status === 'rejected') return sendJSON(res, 409, { error: 'already_rejected' });
  if (REQUIRE_PAYMENT && c.payment_status !== 'paid')
    return sendJSON(res, 409, { error: 'payment_required', message: 'الطلب مش مدفوع. أكّد الدفع الأول.' });

  const hasDist = db.prepare('SELECT COUNT(*) AS c FROM ad_placements WHERE request_id = ?').get(c.id).c > 0;
  const nextStatus = hasDist ? 'in_distribution' : 'approved';
  db.prepare('UPDATE ad_requests SET status = ?, decided_at = ?, admin_note = ? WHERE id = ?').run(
    nextStatus,
    nowISO(),
    String(body.admin_note || '').trim() || c.admin_note || null,
    c.id
  );
  if (hasDist) refreshLedger(c.id);
  notify(c.advertiser_id, 'request_approved', 'تم قبول طلب الإعلان', 'الطلب: ' + c.title, { request_id: c.id });
  sendJSON(res, 200, { ok: true, request: campaignFull(c.id), campaign: campaignFull(c.id), distributed: hasDist });
});

POST('/api/admin/requests/:id/reject', async ({ res, user, params, body }) => {
  if (!requireRole(res, user, 'admin')) return;
  const c = db.prepare('SELECT * FROM ad_requests WHERE id = ?').get(params.id);
  if (!c) return sendJSON(res, 404, { error: 'not_found' });
  const reason = String(body.admin_note || body.reason || '').trim() || null;
  db.prepare("UPDATE ad_requests SET status = 'rejected', decided_at = ?, admin_note = ? WHERE id = ?").run(
    nowISO(),
    reason,
    c.id
  );
  db.prepare('UPDATE ad_placements SET status = ? WHERE request_id = ?').run('paused', c.id);
  db.prepare("DELETE FROM earnings_ledger WHERE request_id = ? AND status = 'due'").run(c.id);
  notify(c.advertiser_id, 'request_rejected', 'تم رفض طلب الإعلان', 'الطلب: ' + c.title + (reason ? '\nالسبب: ' + reason : ''), {
    request_id: c.id,
  });
  sendJSON(res, 200, { ok: true });
});

POST('/api/admin/requests/:id/status', async ({ res, user, params, body }) => {
  if (!requireRole(res, user, 'admin')) return;
  const c = db.prepare('SELECT * FROM ad_requests WHERE id = ?').get(params.id);
  if (!c) return sendJSON(res, 404, { error: 'not_found' });
  const status = String(body.status || '');
  if (!REQUEST_STATUS[status]) return sendJSON(res, 400, { error: 'status_invalid', message: 'حالة الطلب مش معروفة.' });
  db.prepare('UPDATE ad_requests SET status = ? WHERE id = ?').run(status, c.id);
  const label = (REQUEST_STATUS[status] || {}).label || status;
  notify(c.advertiser_id, 'request_status', 'تحديث حالة طلبك: ' + label, 'الطلب: ' + c.title, { request_id: c.id });
  sendJSON(res, 200, { ok: true, request: campaignFull(c.id), campaign: campaignFull(c.id) });
});

/**
 * توزيع الحملة على التطبيقات.
 * body: { items: [{ game_id, weight, share_percent }], admin_note? }
 * لو share_percent مش متحدد، بيتحسب تلقائيًا من الأوزان.
 */
POST('/api/admin/requests/:id/distribute', async ({ res, user, params, body }) => {
  if (!requireRole(res, user, 'admin')) return;
  const c = db.prepare('SELECT * FROM ad_requests WHERE id = ?').get(params.id);
  if (!c) return sendJSON(res, 404, { error: 'not_found' });
  if (c.status === 'rejected') return sendJSON(res, 409, { error: 'request_rejected', message: 'الطلب مرفوض.' });
  if (!['approved', 'in_distribution'].includes(c.status))
    return sendJSON(res, 409, {
      error: 'not_approved',
      message: 'لازم تقبل الطلب الأول، وبعدها توزّعه على الألعاب.',
    });

  const items = Array.isArray(body.items)
    ? body.items
    : body.game_id
    ? [body]
    : [];
  if (!items.length) return sendJSON(res, 400, { error: 'no_games', message: 'اختار لعبة واحدة على الأقل.' });

  const clean = [];
  for (const it of items) {
    const game = db.prepare('SELECT * FROM games WHERE id = ?').get(String(it.game_id || ''));
    if (!game) continue;
    const weight = Math.max(1, Math.min(1000, Math.round(Number(it.weight) || 10)));
    const mode = earningModeByKey(String(it.earning_mode || 'percent')) ? String(it.earning_mode || 'percent') : 'percent';
    const rate = Math.max(0, Number(it.earning_rate === undefined ? it.share_percent : it.earning_rate) || 0);
    let share = mode === 'percent' ? Math.min(100, rate) : 0;
    if (it.share_percent !== undefined && it.share_percent !== null && it.share_percent !== '' && mode === 'percent')
      share = Math.max(0, Math.min(100, Number(it.share_percent) || 0));
    clean.push({ game, weight, mode, rate: mode === 'percent' ? share : rate, share });
  }
  if (!clean.length) return sendJSON(res, 400, { error: 'no_games', message: 'مفيش لعبة صحيحة في التوزيع.' });

  // مجموع النسب (وضع النسبة) مينفعش يعدي 100% مع باقي التوزيعات
  const others = db
    .prepare(
      `SELECT COALESCE(SUM(share_percent),0) AS s FROM ad_placements
       WHERE request_id = ? AND earning_mode = 'percent' AND status = 'active'
         AND game_id NOT IN (${clean.map(() => '?').join(',') || "''"})`
    )
    .get(c.id, ...clean.map((x) => x.game.id)).s;
  const totalShare = others + clean.filter((x) => x.mode === 'percent').reduce((s, x) => s + x.share, 0);
  if (totalShare > 100.01)
    return sendJSON(res, 400, {
      error: 'share_over_100',
      message: 'مجموع نسب الألعاب ' + Math.round(totalShare * 100) / 100 + '% — لازم يفضل 100% أو أقل.',
    });

  const up = db.prepare(
    `INSERT INTO ad_placements (id, request_id, game_id, weight, share_percent, earning_mode, earning_rate, status, created_at)
     VALUES (?,?,?,?,?,?,?, 'active', ?)
     ON CONFLICT(request_id, game_id) DO UPDATE SET
       weight = excluded.weight, share_percent = excluded.share_percent,
       earning_mode = excluded.earning_mode, earning_rate = excluded.earning_rate, status = 'active'`
  );
  clean.forEach((x) => {
    up.run(uid('plc_'), c.id, x.game.id, x.weight, x.share, x.mode, x.rate, nowISO());
  });

  if (body.admin_note !== undefined) {
    db.prepare('UPDATE ad_requests SET admin_note = ? WHERE id = ?').run(
      String(body.admin_note || '').trim() || null,
      c.id
    );
  }
  db.prepare("UPDATE ad_requests SET status = 'in_distribution' WHERE id = ? AND status = 'approved'").run(c.id);
  refreshLedger(c.id);

  const names = clean.map((x) => x.game.name).join('، ');
  notify(c.advertiser_id, 'request_distributed', 'تم توزيع طلبك على ' + clean.length + ' لعبة', 'الطلب: ' + c.title + '\nالألعاب: ' + names, {
    request_id: c.id,
  });
  sendJSON(res, 200, { ok: true, request: campaignFull(c.id), campaign: campaignFull(c.id) });
});

PATCH('/api/admin/requests/:id/placements/:gameId', async ({ res, user, params, body }) => {
  if (!requireRole(res, user, 'admin')) return;
  const c = db.prepare('SELECT * FROM ad_requests WHERE id = ?').get(params.id);
  if (!c) return sendJSON(res, 404, { error: 'not_found' });
  const row = db
    .prepare('SELECT * FROM ad_placements WHERE request_id = ? AND game_id = ?')
    .get(c.id, params.gameId);
  if (!row) return sendJSON(res, 404, { error: 'placement_not_found' });

  const weight = body.weight !== undefined ? Math.max(1, Math.min(1000, Math.round(Number(body.weight) || row.weight))) : row.weight;
  const mode = body.earning_mode !== undefined ? String(body.earning_mode) : row.earning_mode || 'percent';
  if (!earningModeByKey(mode)) return sendJSON(res, 400, { error: 'earning_mode_invalid' });
  const rate =
    body.earning_rate !== undefined
      ? Math.max(0, Number(body.earning_rate) || 0)
      : body.share_percent !== undefined
      ? Math.max(0, Number(body.share_percent) || 0)
      : Number(row.earning_rate || row.share_percent || 0);
  const share = mode === 'percent' ? Math.min(100, rate) : 0;
  const status = ['active', 'paused'].includes(body.status) ? body.status : row.status;

  db.prepare(
    'UPDATE ad_placements SET weight = ?, share_percent = ?, earning_mode = ?, earning_rate = ?, status = ? WHERE id = ?'
  ).run(weight, share, mode, mode === 'percent' ? share : rate, status, row.id);
  refreshLedger(c.id);
  sendJSON(res, 200, { ok: true, request: campaignFull(c.id) });
});

DELETE('/api/admin/requests/:id/placements/:gameId', async ({ res, user, params }) => {
  if (!requireRole(res, user, 'admin')) return;
  const c = db.prepare('SELECT * FROM ad_requests WHERE id = ?').get(params.id);
  if (!c) return sendJSON(res, 404, { error: 'not_found' });
  db.prepare('DELETE FROM ad_placements WHERE request_id = ? AND game_id = ?').run(c.id, params.gameId);
  db.prepare("DELETE FROM earnings_ledger WHERE request_id = ? AND game_id = ? AND status = 'due'").run(c.id, params.gameId);
  refreshLedger(c.id);
  sendJSON(res, 200, { ok: true, request: campaignFull(c.id) });
});

/** تعديل بيانات الطلب أو صورته قبل/بعد القبول */
PATCH('/api/admin/requests/:id', async ({ res, user, params, body }) => {
  if (!requireRole(res, user, 'admin')) return;
  const c = db.prepare('SELECT * FROM ad_requests WHERE id = ?').get(params.id);
  if (!c) return sendJSON(res, 404, { error: 'not_found' });
  const pick = (k, fallback) => (body[k] === undefined ? fallback : String(body[k]).trim() || null);
  const title = pick('title', c.title);
  if (!title || title.length < 2) return sendJSON(res, 400, { error: 'title_required', message: 'عنوان الإعلان مطلوب.' });
  const clickUrl = pick('click_url', c.click_url);
  if (!/^https?:\/\/.+/i.test(clickUrl || ''))
    return sendJSON(res, 400, { error: 'click_url_invalid', message: 'لينك الوجهة لازم يبدأ بـhttp أو https.' });
  const placement = body.placement !== undefined ? String(body.placement) : c.placement;
  if (!placementByKey(placement)) return sendJSON(res, 400, { error: 'placement_invalid' });
  const budget = body.budget === undefined ? c.budget_cents / 100 : Number(body.budget);
  if (!(budget >= MIN_BUDGET_EGP)) return sendJSON(res, 400, { error: 'budget_too_low' });
  const duration =
    body.duration_days === undefined
      ? c.duration_days
      : body.duration_days === '' || body.duration_days === null
      ? null
      : Math.max(1, Math.min(365, Math.round(Number(body.duration_days) || 0)));

  db.prepare(
    `UPDATE ad_requests SET brand = ?, title = ?, body = ?, image_url = ?, click_url = ?, cta = ?,
       placement = ?, budget_cents = ?, duration_days = ?, objective = ?, admin_note = ?,
       contact_name = ?, contact_phone = ?, contact_email = ? WHERE id = ?`
  ).run(
    pick('brand', c.brand),
    title,
    pick('body', c.body),
    pick('image_url', c.image_url),
    clickUrl,
    pick('cta', c.cta),
    placement,
    Math.round(budget * 100),
    duration,
    pick('objective', c.objective),
    pick('admin_note', c.admin_note),
    pick('contact_name', c.contact_name),
    pick('contact_phone', c.contact_phone),
    pick('contact_email', c.contact_email),
    c.id
  );
  refreshLedger(c.id);
  notify(c.advertiser_id, 'request_edited', 'الإدارة عدّلت بيانات طلبك', 'الطلب: ' + title, { request_id: c.id });
  sendJSON(res, 200, { ok: true, request: campaignFull(c.id), campaign: campaignFull(c.id) });
});

POST('/api/admin/games/:id/status', async ({ res, user, params, body }) => {
  if (!requireRole(res, user, 'admin')) return;
  const g = db.prepare('SELECT * FROM games WHERE id = ?').get(params.id);
  if (!g) return sendJSON(res, 404, { error: 'not_found' });
  const status = String(body.status || '');
  if (!GAME_STATUS[status]) return sendJSON(res, 400, { error: 'status_invalid', message: 'حالة اللعبة مش معروفة.' });
  db.prepare('UPDATE games SET status = ? WHERE id = ?').run(status, g.id);
  notify(g.user_id, 'game_' + status, 'حالة لعبتك اتغيّرت: ' + ((GAME_STATUS[status] || {}).label || status), 'اللعبة: ' + g.name, {
    game_id: g.id,
  });
  sendJSON(res, 200, { ok: true, game: gameWithStats(g.id) });
});

GET('/api/admin/publishers', async ({ res, user }) => {
  if (!requireRole(res, user, 'admin')) return;
  const rows = db
    .prepare(
      `SELECT u.id, u.name, u.email, u.company, u.phone, u.created_at, u.status,
              (SELECT COUNT(*) FROM games a WHERE a.user_id=u.id) AS games,
              (SELECT COUNT(*) FROM events e WHERE e.game_id IN (SELECT id FROM games WHERE user_id=u.id) AND e.type='impression') AS impressions,
              (SELECT COUNT(*) FROM events e WHERE e.game_id IN (SELECT id FROM games WHERE user_id=u.id) AND e.type='click') AS clicks,
              (SELECT COALESCE(SUM(amount_cents),0) FROM earnings_ledger p WHERE p.publisher_id=u.id) AS earn_cents,
              (SELECT COALESCE(SUM(amount_cents),0) FROM earnings_ledger p WHERE p.publisher_id=u.id AND p.status='pending') AS pending_cents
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
              (SELECT COUNT(*) FROM ad_requests c WHERE c.advertiser_id=u.id) AS ad_requests,
              (SELECT COALESCE(SUM(budget_cents),0) FROM ad_requests c WHERE c.advertiser_id=u.id AND c.status IN ('approved','ended')) AS budget_cents,
              (SELECT COUNT(*) FROM events e WHERE e.request_id IN (SELECT id FROM ad_requests WHERE advertiser_id=u.id) AND e.type='impression') AS impressions
       FROM users u WHERE u.role='advertiser' ORDER BY u.created_at DESC LIMIT 200`
    )
    .all();
  sendJSON(res, 200, {
    ok: true,
    advertisers: rows.map((r) => ({ ...r, budget: money(r.budget_cents) })),
  });
});

GET('/api/admin/games', async ({ res, user }) => {
  if (!requireRole(res, user, 'admin')) return;
  const rows = db
    .prepare(
      `SELECT a.*, u.name AS publisher_name, u.email AS publisher_email,
              (SELECT COUNT(*) FROM events e WHERE e.game_id=a.id AND e.type='impression') AS impressions,
              (SELECT COUNT(*) FROM events e WHERE e.game_id=a.id AND e.type='click') AS clicks,
              (SELECT COUNT(*) FROM ad_placements ca WHERE ca.game_id=a.id AND ca.status='active') AS campaigns_count,
              (SELECT COALESCE(SUM(amount_cents),0) FROM earnings_ledger p WHERE p.game_id=a.id) AS earn_cents
       FROM games a JOIN users u ON u.id=a.user_id ORDER BY a.created_at DESC LIMIT 200`
    )
    .all();
  sendJSON(res, 200, {
    ok: true,
    games: rows.map((r) => ({ ...r, earn: money(r.earn_cents) })),
  });
});

GET('/api/admin/earnings', async ({ res, user, query }) => {
  if (!requireRole(res, user, 'admin')) return;
  const status = query.get('status') || 'all';
  const rows = db
    .prepare(
      `SELECT p.*, c.title AS request_title, c.title AS campaign_title, c.budget_cents,
              a.name AS game_name, a.name AS app_name, u.name AS publisher_name, u.email AS publisher_email,
              pl.earning_mode, pl.earning_rate, pl.share_percent,
              (SELECT COUNT(*) FROM events e WHERE e.request_id=p.request_id AND e.game_id=p.game_id AND e.type='impression') AS live_impressions,
              (SELECT COUNT(*) FROM events e WHERE e.request_id=p.request_id AND e.game_id=p.game_id AND e.type='click') AS live_clicks
       FROM earnings_ledger p JOIN ad_requests c ON c.id=p.request_id
       JOIN games a ON a.id=p.game_id JOIN users u ON u.id=p.publisher_id
       LEFT JOIN ad_placements pl ON pl.request_id=p.request_id AND pl.game_id=p.game_id
       WHERE (?='all' OR p.status=?) ORDER BY p.created_at DESC LIMIT 300`
    )
    .all(status, status);
  const list = rows.map((r) => ({
    ...r,
    impressions: r.live_impressions,
    clicks: r.live_clicks,
    amount: money(r.status === 'due' ? liveEarningCents(r) : r.amount_cents),
  }));
  sendJSON(res, 200, { ok: true, payouts: list, earnings: list });
});

POST('/api/admin/earnings/recompute', async ({ res, user }) => {
  if (!requireRole(res, user, 'admin')) return;
  const ids = db.prepare("SELECT DISTINCT id FROM ad_requests WHERE status IN ('approved','in_distribution','completed')").all();
  for (const r of ids) refreshLedger(r.id);
  sendJSON(res, 200, { ok: true, ad_requests: ids.length });
});

POST('/api/admin/earnings/:id/pay', async ({ res, user, params }) => {
  if (!requireRole(res, user, 'admin')) return;
  const p = db.prepare('SELECT * FROM earnings_ledger WHERE id = ?').get(params.id);
  if (!p) return sendJSON(res, 404, { error: 'not_found' });
  // نحسب المبلغ النهائي قبل الاعتماد
  const c = db.prepare('SELECT * FROM ad_requests WHERE id = ?').get(p.request_id);
  const pl = db.prepare('SELECT * FROM ad_placements WHERE request_id = ? AND game_id = ?').get(p.request_id, p.game_id);
  if (c && pl) {
    const s = db
      .prepare(
        `SELECT
          (SELECT COUNT(*) FROM events e WHERE e.request_id=? AND e.game_id=? AND e.type='impression') AS live_impressions,
          (SELECT COUNT(*) FROM events e WHERE e.request_id=? AND e.game_id=? AND e.type='click') AS live_clicks`
      )
      .get(p.request_id, p.game_id, p.request_id, p.game_id);
    const cents = liveEarningCents({ ...pl, ...s, budget_cents: c.budget_cents });
    db.prepare('UPDATE earnings_ledger SET amount_cents = ?, impressions = ?, clicks = ? WHERE id = ?').run(
      cents, s.live_impressions, s.live_clicks, p.id
    );
  }
  db.prepare("UPDATE earnings_ledger SET status='paid', paid_at=? WHERE id=?").run(nowISO(), p.id);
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

  const blobId = saveBlob(file.data, file.type || 'image/' + ext.toLowerCase());
  const name = `${blobId}.${ext.toLowerCase()}`;
  sendJSON(res, 201, { ok: true, url: '/uploads/' + name, bytes: file.data.length, blob: blobId });
});

/* ------------------------------------------------------------------ */
/* الـAPI العام (SDK)                                                   */
/* ------------------------------------------------------------------ */
function appByKey(key) {
  if (!key) return null;
  return db.prepare('SELECT * FROM games WHERE api_key = ?').get(String(key));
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
function pickCampaign(game, placement) {
  // (Postgres مش بيعرف يستنتج نوع البارامتر في "? IS NULL"، فبنبني الشرط على حسب الطلب)
  let sql =
    `SELECT ca.id AS placement_id, ca.weight, c.*
     FROM ad_placements ca JOIN ad_requests c ON c.id = ca.request_id
     WHERE ca.game_id = ? AND ca.status = 'active'
       AND c.status IN ('approved','in_distribution')`;
  const args = [game.id];
  if (placement) {
    sql += ' AND c.placement = ?';
    args.push(placement);
  }
  const rows = db.prepare(sql).all(...args);
  if (!rows.length) return null;
  const total = rows.reduce((s, r) => s + Math.max(1, Number(r.weight) || 1), 0);
  let r = Math.random() * total;
  let picked = rows[rows.length - 1];
  for (const row of rows) {
    r -= Math.max(1, Number(row.weight) || 1);
    if (r <= 0) {
      picked = row;
      break;
    }
  }
  return picked;
}

function recordEvent(req, campaign, game, type, sessionId) {
  db.prepare(
    'INSERT INTO events (request_id, game_id, type, placement, session_id, ip_hash, ua, created_at) VALUES (?,?,?,?,?,?,?,?)'
  ).run(
    campaign.id,
    game.id,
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
      "SELECT id FROM events WHERE request_id=? AND game_id=? AND session_id=? AND type='impression' AND created_at>=? LIMIT 1"
    )
    .get(campaignId, appId, sessionId, since);
}

GET('/api/v1/ping', async ({ res }) => {
  sendJSON(res, 200, { ok: true, service: 'dmp-ads', version: '1.1.0', time: nowISO() });
});

GET('/api/v1/game', async ({ req, res, query }) => {
  const game = appByKey(query.get('key'));
  if (!game) return sendJSON(res, 401, { ok: false, error: 'invalid_key', message: 'مفتاح الـAPI غلط.' });
  if (game.status === 'pending_review')
    return sendJSON(res, 403, { ok: false, error: 'game_pending', message: 'اللعبة لسه بانتظار مراجعة الإدارة.' });
  if (game.status !== 'active')
    return sendJSON(res, 403, { ok: false, error: 'game_disabled', message: 'اللعبة موقوفة مؤقتًا.' });
  sendJSON(res, 200, {
    ok: true,
    game: { name: game.name, platform: game.platform },
    placements: PLACEMENTS.map((p) => ({ key: p.key, label: p.label, format: p.format })),
  });
});

GET('/api/v1/ad', async ({ req, res, query }) => {
  if (!rateLimit('ad:' + clientIp(req), 600, 60_000))
    return sendJSON(res, 429, { ok: false, error: 'rate_limited' });

  const game = appByKey(query.get('key'));
  if (!game) return sendJSON(res, 401, { ok: false, error: 'invalid_key', message: 'مفتاح الـAPI غلط.' });
  if (game.status === 'pending_review')
    return sendJSON(res, 403, { ok: false, error: 'game_pending', message: 'اللعبة لسه بانتظار مراجعة الإدارة.' });
  if (game.status !== 'active') return sendJSON(res, 403, { ok: false, error: 'game_disabled' });

  const placement = query.get('placement') || null;
  if (placement && !placementByKey(placement))
    return sendJSON(res, 400, { ok: false, error: 'placement_invalid' });

  const sessionId = String(query.get('session') || '').slice(0, 64) || null;
  const c = pickCampaign(game, placement);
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
    game: { name: game.name },
    served_at: nowISO(),
  });
});

const GIF_1PX = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

GET('/api/v1/i/:campaignId', async ({ req, res, params, query }) => {
  const id = String(params.campaignId || '').replace(/\.gif$/i, '');
  const key = query.get('key');
  const game = key ? appByKey(key) : null;
  const c = db.prepare('SELECT * FROM ad_requests WHERE id = ?').get(id);
  if (c) {
    // من غير مفتاح: نسجل على أول تطبيق موزّع عليه الحملة
    let target = game;
    if (!target) {
      const d = db.prepare('SELECT game_id FROM ad_placements WHERE request_id = ? LIMIT 1').get(c.id);
      target = d ? db.prepare('SELECT * FROM games WHERE id = ?').get(d.game_id) : null;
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
  const c = db.prepare('SELECT * FROM ad_requests WHERE id = ?').get(id);
  if (!c) return send(res, 404, 'not found', { 'Content-Type': 'text/plain; charset=utf-8' });
  const key = query.get('key');
  let target = key ? appByKey(key) : null;
  if (!target) {
    const d = db.prepare('SELECT game_id FROM ad_placements WHERE request_id = ? LIMIT 1').get(c.id);
    target = d ? db.prepare('SELECT * FROM games WHERE id = ?').get(d.game_id) : null;
  }
  if (target) recordEvent(req, c, target, 'click', query.get('s') || null);
  res.writeHead(302, { Location: c.click_url, 'Cache-Control': 'no-store' });
  res.end();
});

POST('/api/v1/events', async ({ req, res, body }) => {
  if (!rateLimit('ev:' + clientIp(req), 600, 60_000))
    return sendJSON(res, 429, { ok: false, error: 'rate_limited' });
  const game = appByKey(body.key);
  if (!game) return sendJSON(res, 401, { ok: false, error: 'invalid_key' });
  const type = body.type === 'click' ? 'click' : body.type === 'impression' ? 'impression' : null;
  if (!type) return sendJSON(res, 400, { ok: false, error: 'type_invalid' });
  const c = db.prepare('SELECT * FROM ad_requests WHERE id = ?').get(String(body.request_id || body.ad_id || ''));
  if (!c) return sendJSON(res, 404, { ok: false, error: 'campaign_not_found' });
  const sessionId = String(body.session || '').slice(0, 64) || null;
  if (type === 'impression' && impressionRecentlyRecorded(c.id, game.id, sessionId))
    return sendJSON(res, 200, { ok: true, deduped: true });
  recordEvent(req, c, game, type, sessionId);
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
    // صور الإعلانات محفوظة في قاعدة البيانات: /uploads/<blob>.<ext>
    if (prefix === '/uploads/') {
      const base = path.basename(rel).replace(/\.[a-z0-9]+$/i, '');
      const blob = readBlob(base);
      if (blob) {
        send(res, 200, blob.bytes, {
          'Content-Type': blob.mime,
          'Cache-Control': 'public, max-age=86400',
        });
        return true;
      }
    }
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

  // CORS للـAPI العام: كود الإعلان بيتحمل من أي لعبة على أي دومين
  if (pathname.startsWith('/api/v1/')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '86400');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
  }

  // فحص صحة الخدمة (Render Health Check)
  if (pathname === '/healthz') {
    return sendJSON(res, 200, {
      ok: true,
      uptime_seconds: Math.round(process.uptime()),
      node: process.version,
      db: DB_DRIVER,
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
    // الحقن باللصق: الكود ممكن يكون كبير (لعبة كاملة)، فالسقف أعلى على المسار ده بس
    const jsonLimit = pathname === '/api/install/paste' ? MAX_PASTE_BYTES : 512 * 1024;
    const body = hasJsonBody ? await readJSON(req, jsonLimit) : {};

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
