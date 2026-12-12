'use strict';
/**
 * «مصمم يبقى مبرمج» — قاعدة البيانات
 *
 * شبكة إعلانات: معلن بيسجّل حملة → الإدارة بتقبلها وتوزّعها على التطبيقات
 * بأوزان ونسب أرباح → التطبيقات بتعرض الإعلان وبتاخد نصيبها من مبلغ الحملة.
 *
 * SQLite مدمجة في Node (node:sqlite) — مفيش أي اعتماد خارجي.
 */
let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (err) {
  console.error('\n[node:sqlite] إصدار Node اللي شغال (' + process.version + ') مفيهوش وحدة SQLite المدمجة.');
  console.error('الحل: شغّل المنصة على Node 24 أو أحدث (أو Node 22.5+ مع العلم --experimental-sqlite).');
  console.error('على Render: ضيف متغير بيئة NODE_VERSION=24.11.1 وأعد النشر.\n');
  process.exit(1);
}
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

// تحميل .env هنا كمان عشان الإعدادات تكون متاحة قبل السيرفر
(function loadEnv() {
  const p = path.join(ROOT, '.env');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
    if (/^\s*#/.test(line)) continue;
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    if (process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
})();

/** نصيب المنصة من مبلغ كل حملة (بالبالمية) — الباقي بيتوزع على التطبيقات */
const PLATFORM_SHARE_PERCENT = Math.max(
  0,
  Math.min(100, Number(process.env.PLATFORM_SHARE_PERCENT === undefined ? 50 : process.env.PLATFORM_SHARE_PERCENT))
);
// مكان البيانات: DB_PATH (ملف القاعدة) أو DATA_DIR (المجلد) أو data/ جوه المشروع.
// على أي استضافة (Render وغيره) الأفضل تحط DB_PATH على قرص دائم عشان البيانات متضيعش.
function envPath(name) {
  const v = process.env[name];
  return v && String(v).trim() ? path.resolve(String(v).trim()) : null;
}

const DB_FILE = envPath('DB_PATH');
const DATA_DIR = envPath('DATA_DIR') || (DB_FILE ? path.dirname(DB_FILE) : path.join(ROOT, 'data'));
const UPLOAD_DIR = envPath('UPLOAD_DIR') || path.join(DATA_DIR, 'uploads');
const DB_PATH_FILE = DB_FILE || path.join(DATA_DIR, 'dmp.db');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH_FILE);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id         TEXT PRIMARY KEY,
  email      TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL,
  company    TEXT,
  phone      TEXT,
  pass_hash  TEXT NOT NULL,
  salt       TEXT NOT NULL,
  role       TEXT NOT NULL DEFAULT 'publisher',   -- publisher | advertiser | admin
  status     TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  scope      TEXT NOT NULL DEFAULT 'client',   -- client | admin (بوابتين منفصلتين)
  csrf       TEXT NOT NULL,
  ip         TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- تطبيقات وألعاب أصحاب التطبيقات
CREATE TABLE IF NOT EXISTS apps (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  name       TEXT NOT NULL,
  platform   TEXT NOT NULL DEFAULT 'web',
  package_id TEXT,
  website    TEXT,
  api_key    TEXT NOT NULL UNIQUE,
  status     TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);

-- حملات المعلنين
CREATE TABLE IF NOT EXISTS campaigns (
  id            TEXT PRIMARY KEY,
  advertiser_id TEXT NOT NULL,
  brand         TEXT,                -- اسم الشركة / العلامة
  title         TEXT NOT NULL,
  body          TEXT,
  image_url     TEXT,
  click_url     TEXT NOT NULL,
  cta           TEXT,
  placement     TEXT NOT NULL,       -- banner | after_deal | native_card | sidebar | fullscreen
  budget_cents  INTEGER NOT NULL DEFAULT 0,   -- مبلغ الحملة بالجنيه × 100
  contact_name  TEXT,
  contact_phone TEXT,
  contact_email TEXT,
  status        TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected | paused | ended
  admin_note    TEXT,
  -- الدفع المقدم: الحملة مش بتشتغل غير بعد تأكيد الدفع
  payment_status TEXT NOT NULL DEFAULT 'unpaid', -- unpaid | claimed | paid | refunded
  payment_method TEXT,
  payment_ref    TEXT,
  payment_proof  TEXT,
  payment_note   TEXT,
  paid_at        TEXT,
  created_at    TEXT NOT NULL,
  decided_at    TEXT
);

-- سجل حركات الدفع (للمراجعة والمحاسبة)
CREATE TABLE IF NOT EXISTS payment_log (
  id           TEXT PRIMARY KEY,
  campaign_id  TEXT NOT NULL,
  action       TEXT NOT NULL,   -- claim | confirm | reject | refund
  method       TEXT,
  ref          TEXT,
  amount_cents INTEGER NOT NULL DEFAULT 0,
  note         TEXT,
  actor_id     TEXT,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_paylog_campaign ON payment_log (campaign_id, created_at);

-- توزيع الحملة على التطبيقات (وزن + نصيب من الأرباح)
CREATE TABLE IF NOT EXISTS campaign_apps (
  id            TEXT PRIMARY KEY,
  campaign_id   TEXT NOT NULL,
  app_id        TEXT NOT NULL,
  weight        INTEGER NOT NULL DEFAULT 10,
  share_percent REAL NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'active',
  created_at    TEXT NOT NULL,
  UNIQUE (campaign_id, app_id)
);

-- أحداث الظهور والنقر
CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id TEXT NOT NULL,
  app_id      TEXT NOT NULL,
  type        TEXT NOT NULL,
  placement   TEXT,
  session_id  TEXT,
  ip_hash     TEXT,
  ua          TEXT,
  created_at  TEXT NOT NULL
);

-- مستحقات التطبيقات من كل حملة
CREATE TABLE IF NOT EXISTS payouts (
  id            TEXT PRIMARY KEY,
  campaign_id   TEXT NOT NULL,
  app_id        TEXT NOT NULL,
  publisher_id  TEXT NOT NULL,
  amount_cents  INTEGER NOT NULL DEFAULT 0,
  impressions   INTEGER NOT NULL DEFAULT 0,
  clicks        INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'pending',  -- pending | paid
  created_at    TEXT NOT NULL,
  paid_at       TEXT,
  UNIQUE (campaign_id, app_id)
);

CREATE INDEX IF NOT EXISTS idx_events_campaign ON events (campaign_id, created_at);
CREATE INDEX IF NOT EXISTS idx_events_app      ON events (app_id, created_at);
CREATE INDEX IF NOT EXISTS idx_events_type     ON events (type, created_at);
CREATE INDEX IF NOT EXISTS idx_apps_user       ON apps (user_id);
CREATE INDEX IF NOT EXISTS idx_campaigns_adv   ON campaigns (advertiser_id, status);
CREATE INDEX IF NOT EXISTS idx_dist_campaign   ON campaign_apps (campaign_id);
CREATE INDEX IF NOT EXISTS idx_dist_app        ON campaign_apps (app_id, status);
CREATE INDEX IF NOT EXISTS idx_payouts_pub     ON payouts (publisher_id, status);
CREATE INDEX IF NOT EXISTS idx_sessions_exp    ON sessions (expires_at);
`);

/** كتالوج المواضع الإعلانية */
const PLACEMENTS = [
  {
    key: 'banner',
    label: 'شريط (Banner)',
    format: 'banner',
    desc: 'شريط ثابت أسفل الشاشة أو في تذييل الصفحة.',
    size: '320×50 / 728×90',
  },
  {
    key: 'after_deal',
    label: 'بعد كل صفقة (Interstitial)',
    format: 'interstitial',
    desc: 'شاشة تظهر بعد إتمام صفقة أو خطوة مهمة في التطبيق.',
    size: 'شاشة كاملة',
  },
  {
    key: 'native_card',
    label: 'كارت مدمج (Native)',
    format: 'card',
    desc: 'كارت إعلاني بين عناصر قائمة أو نتائج، بشكل طبيعي مع المحتوى.',
    size: 'متجاوب',
  },
  {
    key: 'sidebar',
    label: 'جانبي (Sidebar)',
    format: 'sidebar',
    desc: 'مساحة إعلانية على جانب الصفحة في نسخ الويب.',
    size: '300×250',
  },
  {
    key: 'fullscreen',
    label: 'شاشة كاملة عند الفتح',
    format: 'fullscreen',
    desc: 'إعلان يغطي الشاشة أول ما التطبيق يفتح.',
    size: 'شاشة كاملة',
  },
];

const PLATFORMS = [
  { key: 'web', label: 'موقع / ويب' },
  { key: 'react', label: 'React / Next.js' },
  { key: 'unity', label: 'Unity (C#)' },
  { key: 'android', label: 'Android (Kotlin / Java)' },
  { key: 'flutter', label: 'Flutter' },
  { key: 'reactnative', label: 'React Native' },
  { key: 'python', label: 'Python' },
  { key: 'php', label: 'PHP' },
  { key: 'other', label: 'منصة تانية' },
];

const ROLE_LABELS = {
  publisher: 'صاحب تطبيق',
  advertiser: 'معلن',
  admin: 'إدارة',
};

const PAYMENT_STATUS = {
  unpaid: { label: 'مش مدفوعة', badge: 'badge-danger' },
  claimed: { label: 'بانتظار تأكيد الدفع', badge: 'badge-warn' },
  paid: { label: 'مدفوعة', badge: 'badge-ok' },
  refunded: { label: 'مرتجعة', badge: 'badge' },
};

const CAMPAIGN_STATUS = {
  pending: { label: 'معلّقة', badge: 'badge-warn' },
  approved: { label: 'شغالة', badge: 'badge-ok' },
  rejected: { label: 'مرفوضة', badge: 'badge-danger' },
  paused: { label: 'موقوفة', badge: 'badge' },
  ended: { label: 'خلصت', badge: 'badge' },
};

function placementByKey(key) {
  return PLACEMENTS.find((p) => p.key === key) || null;
}

module.exports = {
  db,
  ROOT,
  PLATFORM_SHARE_PERCENT,
  DATA_DIR,
  UPLOAD_DIR,
  DB_PATH: DB_PATH_FILE,
  PLACEMENTS,
  PLATFORMS,
  ROLE_LABELS,
  CAMPAIGN_STATUS,
  PAYMENT_STATUS,
  placementByKey,
};
