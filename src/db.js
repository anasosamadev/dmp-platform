'use strict';
/**
 * «مصمم يبقى مبرمج» — قاعدة البيانات
 *
 * منصة إعلانات وتوزيع داخل الألعاب (In-Game Ad Mediation):
 *   صاحب لعبة يسجّل → يضيف لعبته وياخد مفتاح ربط
 *   معلن يقدّم طلب إعلان → الإدارة تراجعه وتعدّله أو ترفضه → توزّعه على الألعاب
 *   كل لعبة لها قاعدة أرباح (نسبة أو مبلغ ثابت لكل ظهور/نقرة) → سجل أرباح مستحق/مدفوع
 *
 * التخزين: DATABASE_URL (Postgres مستضاف: Neon / Supabase / أي Postgres) —
 * ولو مش موجود، SQLite مدمجة في Node (node:sqlite) للتشغيل المحلي.
 * الاتنين بنفس واجهة الاستعلامات المتزامنة، فباقي الكود ما بيفرقش.
 */
let DatabaseSync;
function loadSqlite() {
  if (DatabaseSync !== undefined) return DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch (err) {
    console.error('\n[node:sqlite] إصدار Node اللي شغال (' + process.version + ') مفيهوش وحدة SQLite المدمجة.');
    console.error('الحل: شغّل المنصة على Node 24 أو أحدث، أو حط DATABASE_URL لـPostgres.\n');
    process.exit(1);
  }
  return DatabaseSync;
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

/** نصيب المنصة من مبلغ طلب الإعلان (بالبالمية) — الباقي بيتوزع على الألعاب */
const PLATFORM_SHARE_PERCENT = Math.max(
  0,
  Math.min(100, Number(process.env.PLATFORM_SHARE_PERCENT === undefined ? 50 : process.env.PLATFORM_SHARE_PERCENT))
);

// مكان البيانات: DB_PATH (ملف القاعدة) أو DATA_DIR (المجلد) أو data/ جوه المشروع.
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

/** رابط Postgres — لو موجود، كل البيانات بتتحفظ في قاعدة مستضافة (مش بتتمسح مع النشر) */
const DATABASE_URL = String(process.env.DATABASE_URL || '').trim();
const DB_DRIVER = DATABASE_URL ? 'postgres' : 'sqlite';

let db;
if (DATABASE_URL) {
  const { createPgSync } = require('./pg-sync');
  db = createPgSync(DATABASE_URL);
} else {
  const SQLite = loadSqlite();
  db = new SQLite(DB_PATH_FILE);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
}

/* ------------------------------------------------------------------ */
/* ترحيل قاعدة بيانات قديمة (تطبيقات/حملات) للشكل الجديد (ألعاب/طلبات) */
/* ------------------------------------------------------------------ */
function tableExists(name) {
  return !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}
function columnNames(name) {
  return db.prepare('PRAGMA table_info(' + name + ')').all().map((c) => c.name);
}
function addColumn(table, column, ddl) {
  if (!columnNames(table).includes(column)) db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + ddl);
}

(function migrateLegacy() {
  try {
    // apps → games
    if (tableExists('apps') && !tableExists('games')) {
      db.exec('ALTER TABLE apps RENAME TO games');
      addColumn('games', 'genre', 'genre TEXT');
      addColumn('games', 'game_uid', 'game_uid TEXT');
      if (columnNames('games').includes('package_id'))
        db.exec('UPDATE games SET game_uid = package_id WHERE game_uid IS NULL');
      db.exec("UPDATE games SET status = 'active' WHERE status IN ('active')");
      db.exec("UPDATE games SET status = 'disabled' WHERE status IN ('paused', 'disabled')");
      console.log('[migrate] apps → games');
    }

    // campaigns → ad_requests
    if (tableExists('campaigns') && !tableExists('ad_requests')) {
      db.exec('ALTER TABLE campaigns RENAME TO ad_requests');
      addColumn('ad_requests', 'duration_days', 'duration_days INTEGER');
      addColumn('ad_requests', 'objective', 'objective TEXT');
      db.exec(
        "UPDATE ad_requests SET status = 'pending_review' WHERE status IN ('pending') " +
          "OR status IS NULL OR status = ''"
      );
      db.exec("UPDATE ad_requests SET status = 'completed' WHERE status IN ('ended')");
      db.exec("UPDATE ad_requests SET status = 'rejected' WHERE status IN ('rejected')");
      if (tableExists('payment_log')) {
        if (!columnNames('payment_log').includes('request_id') && columnNames('payment_log').includes('campaign_id'))
          db.exec('ALTER TABLE payment_log RENAME COLUMN campaign_id TO request_id');
      }
      console.log('[migrate] campaigns → ad_requests');
    }

    // campaign_apps → ad_placements
    if (tableExists('campaign_apps') && !tableExists('ad_placements')) {
      db.exec('ALTER TABLE campaign_apps RENAME TO ad_placements');
      if (columnNames('ad_placements').includes('campaign_id'))
        db.exec('ALTER TABLE ad_placements RENAME COLUMN campaign_id TO request_id');
      if (columnNames('ad_placements').includes('app_id'))
        db.exec('ALTER TABLE ad_placements RENAME COLUMN app_id TO game_id');
      addColumn('ad_placements', 'earning_mode', "earning_mode TEXT DEFAULT 'percent'");
      addColumn('ad_placements', 'earning_rate', 'earning_rate REAL DEFAULT 0');
      console.log('[migrate] campaign_apps → ad_placements');
    }

    // payouts → earnings_ledger
    if (tableExists('payouts') && !tableExists('earnings_ledger')) {
      db.exec('ALTER TABLE payouts RENAME TO earnings_ledger');
      if (columnNames('earnings_ledger').includes('campaign_id'))
        db.exec('ALTER TABLE earnings_ledger RENAME COLUMN campaign_id TO request_id');
      if (columnNames('earnings_ledger').includes('app_id'))
        db.exec('ALTER TABLE earnings_ledger RENAME COLUMN app_id TO game_id');
      db.exec("UPDATE earnings_ledger SET status = 'due' WHERE status = 'pending'");
      console.log('[migrate] payouts → earnings_ledger');
    }

    // events: أعمدة جديدة
    if (tableExists('events')) {
      if (columnNames('events').includes('campaign_id'))
        db.exec('ALTER TABLE events RENAME COLUMN campaign_id TO request_id');
      if (columnNames('events').includes('app_id'))
        db.exec('ALTER TABLE events RENAME COLUMN app_id TO game_id');
    }
  } catch (e) {
    console.error('[migrate] تحذير: الترحيل ما كملش — ' + e.message);
  }
})();

/* ------------------------------------------------------------------ */
/* المخطط                                                              */
/* ------------------------------------------------------------------ */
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

-- الألعاب (تطبيقات وألعاب أصحاب الألعاب) + مفتاح الربط
CREATE TABLE IF NOT EXISTS games (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  name       TEXT NOT NULL,
  genre      TEXT,                             -- نوع اللعبة
  platform   TEXT NOT NULL DEFAULT 'web',
  game_uid   TEXT,                             -- معرف اللعبة عند المطور (package / domain / app id)
  website    TEXT,
  api_key    TEXT NOT NULL UNIQUE,             -- مفتاح الربط (API Key)
  status     TEXT NOT NULL DEFAULT 'pending_review',  -- pending_review | active | disabled
  created_at TEXT NOT NULL
);

-- طلبات الإعلانات
CREATE TABLE IF NOT EXISTS ad_requests (
  id            TEXT PRIMARY KEY,
  advertiser_id TEXT NOT NULL,
  brand         TEXT,                 -- اسم الشركة / العلامة
  title         TEXT NOT NULL,
  body          TEXT,
  image_url     TEXT,
  click_url     TEXT NOT NULL,
  cta           TEXT,
  placement     TEXT NOT NULL DEFAULT 'banner',
  budget_cents  INTEGER NOT NULL DEFAULT 0,   -- الميزانية بالجنيه × 100
  duration_days INTEGER,                      -- مدة العرض بالأيام (اختياري)
  objective     TEXT,                          -- هدف الطلب / ملاحظات المعلن
  contact_name  TEXT,
  contact_phone TEXT,
  contact_email TEXT,
  -- دورة الحالة: قيد المراجعة → مقبول → قيد التوزيع → مكتمل / مرفوض
  status        TEXT NOT NULL DEFAULT 'pending_review',
  admin_note    TEXT,
  -- الدفع (اختياري حسب إعداد REQUIRE_PAYMENT)
  payment_status TEXT NOT NULL DEFAULT 'unpaid',
  payment_method TEXT,
  payment_ref    TEXT,
  payment_proof  TEXT,
  payment_note   TEXT,
  paid_at        TEXT,
  created_at    TEXT NOT NULL,
  decided_at    TEXT
);

-- سجل حركات الدفع
CREATE TABLE IF NOT EXISTS payment_log (
  id           TEXT PRIMARY KEY,
  request_id   TEXT NOT NULL,
  action       TEXT NOT NULL,   -- claim | confirm | reject | refund
  method       TEXT,
  ref          TEXT,
  amount_cents INTEGER NOT NULL DEFAULT 0,
  note         TEXT,
  actor_id     TEXT,
  created_at   TEXT NOT NULL
);

-- توزيع الطلب على الألعاب (Allocations) + قاعدة أرباح كل لعبة
CREATE TABLE IF NOT EXISTS ad_placements (
  id             TEXT PRIMARY KEY,
  request_id     TEXT NOT NULL,
  game_id        TEXT NOT NULL,
  weight         INTEGER NOT NULL DEFAULT 10,   -- وزن الظهور
  share_percent  REAL NOT NULL DEFAULT 0,       -- نصيب اللعبة من مبلغ الطلب (وضع النسبة)
  earning_mode   TEXT NOT NULL DEFAULT 'percent', -- percent | fixed_impression | fixed_click
  earning_rate   REAL NOT NULL DEFAULT 0,       -- النسبة % أو القيمة بالجنيه لكل ظهور/نقرة
  status         TEXT NOT NULL DEFAULT 'active',
  created_at     TEXT NOT NULL,
  UNIQUE (request_id, game_id)
);

-- أحداث الظهور والنقر
CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id  TEXT NOT NULL,
  game_id     TEXT NOT NULL,
  type        TEXT NOT NULL,
  placement   TEXT,
  session_id  TEXT,
  ip_hash     TEXT,
  ua          TEXT,
  created_at  TEXT NOT NULL
);

-- سجل الأرباح (Earnings_Ledger): مستحق / مدفوع
CREATE TABLE IF NOT EXISTS earnings_ledger (
  id            TEXT PRIMARY KEY,
  request_id    TEXT NOT NULL,
  game_id       TEXT NOT NULL,
  publisher_id  TEXT NOT NULL,
  amount_cents  INTEGER NOT NULL DEFAULT 0,
  impressions   INTEGER NOT NULL DEFAULT 0,
  clicks        INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'due',   -- due | paid
  created_at    TEXT NOT NULL,
  paid_at       TEXT,
  UNIQUE (request_id, game_id)
);

-- إشعارات المستخدمين (المعلن أساسًا)
CREATE TABLE IF NOT EXISTS notifications (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  type       TEXT NOT NULL,      -- request_approved | request_rejected | request_distributed | request_completed | request_edited | payment_confirmed
  title      TEXT NOT NULL,
  body       TEXT,
  request_id TEXT,
  game_id    TEXT,
  read_at    TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_request  ON events (request_id, created_at);
CREATE INDEX IF NOT EXISTS idx_events_game     ON events (game_id, created_at);
CREATE INDEX IF NOT EXISTS idx_events_type     ON events (type, created_at);
CREATE INDEX IF NOT EXISTS idx_games_user      ON games (user_id);
CREATE INDEX IF NOT EXISTS idx_games_status    ON games (status);
CREATE INDEX IF NOT EXISTS idx_requests_adv    ON ad_requests (advertiser_id, status);
CREATE INDEX IF NOT EXISTS idx_requests_status ON ad_requests (status);
CREATE INDEX IF NOT EXISTS idx_placements_req  ON ad_placements (request_id);
CREATE INDEX IF NOT EXISTS idx_placements_game ON ad_placements (game_id, status);
CREATE INDEX IF NOT EXISTS idx_ledger_pub      ON earnings_ledger (publisher_id, status);
CREATE INDEX IF NOT EXISTS idx_ledger_game     ON earnings_ledger (game_id, status);
CREATE INDEX IF NOT EXISTS idx_notif_user      ON notifications (user_id, read_at);
CREATE INDEX IF NOT EXISTS idx_paylog_request  ON payment_log (request_id, created_at);
-- عمليات التركيب التلقائي لكود الإعلانات
CREATE TABLE IF NOT EXISTS install_jobs (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL,
  game_id        TEXT NOT NULL,
  filename       TEXT NOT NULL,
  kind           TEXT NOT NULL,           -- html | zip
  placement      TEXT NOT NULL,
  mode           TEXT NOT NULL,           -- main | all
  status         TEXT NOT NULL DEFAULT 'done',  -- done | rolled_back | failed
  files_count    INTEGER NOT NULL DEFAULT 0,
  injected_count INTEGER NOT NULL DEFAULT 0,
  changes_json   TEXT,
  diff_json      TEXT,
  original_path  TEXT,
  result_path    TEXT,
  created_at     TEXT NOT NULL
);
-- ملفات محفوظة في قاعدة البيانات (صور الإعلانات وملفات التركيب) — عشان تفضل بعد أي إعادة نشر
CREATE TABLE IF NOT EXISTS file_blobs (
  id         TEXT PRIMARY KEY,
  mime       TEXT,
  bytes      BYTEA,
  created_at TEXT NOT NULL
);

-- إعدادات المنصة (مفتاح الذكاء الاصطناعي وغيره) — بيتحفظ هنا لو مش في متغيرات البيئة
CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_install_user ON install_jobs (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_install_game ON install_jobs (game_id, created_at);

CREATE INDEX IF NOT EXISTS idx_sessions_exp    ON sessions (expires_at);
`);

/* ------------------------------------------------------------------ */
/* كتالوجات                                                            */
/* ------------------------------------------------------------------ */
/** كتالوج المواضع الإعلانية */
const PLACEMENTS = [
  {
    key: 'banner',
    label: 'شريط (Banner)',
    format: 'banner',
    desc: 'شريط ثابت أسفل الشاشة أو في تذييل اللعبة.',
    size: '320×50 / 728×90',
  },
  {
    key: 'after_deal',
    label: 'بعد كل صفقة (Interstitial)',
    format: 'interstitial',
    desc: 'شاشة تظهر بعد إتمام صفقة أو خطوة مهمة في اللعبة.',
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
    desc: 'مساحة إعلانية على جانب الشاشة في نسخ الويب.',
    size: '300×250',
  },
  {
    key: 'fullscreen',
    label: 'شاشة كاملة عند الفتح',
    format: 'fullscreen',
    desc: 'إعلان يغطي الشاشة أول ما اللعبة تفتح.',
    size: 'شاشة كاملة',
  },
];

const PLATFORMS = [
  { key: 'web', label: 'HTML / ويب' },
  { key: 'react', label: 'React / Next.js' },
  { key: 'unity', label: 'Unity (C#)' },
  { key: 'android', label: 'Android (Kotlin / Java)' },
  { key: 'flutter', label: 'Flutter' },
  { key: 'reactnative', label: 'React Native' },
  { key: 'python', label: 'Python (Pygame وغيره)' },
  { key: 'godot', label: 'Godot' },
  { key: 'php', label: 'PHP' },
  { key: 'other', label: 'منصة تانية' },
];

/** أنواع الألعاب */
const GENRES = [
  { key: 'action', label: 'أكشن' },
  { key: 'puzzle', label: 'ألغاز / Puzzle' },
  { key: 'racing', label: 'سباق' },
  { key: 'sports', label: 'رياضة' },
  { key: 'strategy', label: 'استراتيجية' },
  { key: 'card', label: 'كروت / طاولة' },
  { key: 'trivia', label: 'أسئلة ومعلومات' },
  { key: 'kids', label: 'أطفال' },
  { key: 'educational', label: 'تعليمي' },
  { key: 'casual', label: 'كاجوال' },
  { key: 'other', label: 'نوع تاني' },
];

const ROLE_LABELS = {
  publisher: 'صاحب لعبة',
  advertiser: 'معلن',
  admin: 'إدارة',
};

/** حالة اللعبة */
const GAME_STATUS = {
  pending_review: { label: 'بانتظار المراجعة', badge: 'badge-warn' },
  active: { label: 'مفعّلة', badge: 'badge-ok' },
  disabled: { label: 'موقوفة', badge: 'badge' },
};

/** دورة حياة طلب الإعلان */
const REQUEST_STATUS = {
  pending_review: { label: 'قيد المراجعة', badge: 'badge-warn' },
  approved: { label: 'مقبول', badge: 'badge-ok' },
  in_distribution: { label: 'قيد التوزيع', badge: 'badge-info' },
  completed: { label: 'مكتمل', badge: 'badge' },
  rejected: { label: 'مرفوض', badge: 'badge-danger' },
};

const PAYMENT_STATUS = {
  unpaid: { label: 'مش مدفوع', badge: 'badge-danger' },
  claimed: { label: 'بانتظار تأكيد الدفع', badge: 'badge-warn' },
  paid: { label: 'مدفوع', badge: 'badge-ok' },
  refunded: { label: 'مرتجع', badge: 'badge' },
};

/** قواعد أرباح اللعبة */
const EARNING_MODES = [
  { key: 'percent', label: 'نسبة من مبلغ الطلب', unit: '%', hint: 'نصيب اللعبة من مبلغ الطلب (مجموع كل الألعاب = 100%)' },
  { key: 'fixed_impression', label: 'مبلغ ثابت لكل ظهور', unit: 'ج.م / ظهور', hint: 'مثال: 0.05 جنيه لكل ظهور' },
  { key: 'fixed_click', label: 'مبلغ ثابت لكل نقرة', unit: 'ج.م / نقرة', hint: 'مثال: 0.50 جنيه لكل نقرة' },
];

function placementByKey(key) {
  return PLACEMENTS.find((p) => p.key === key) || null;
}
function genreByKey(key) {
  return GENRES.find((g) => g.key === key) || null;
}
function earningModeByKey(key) {
  return EARNING_MODES.find((m) => m.key === key) || null;
}

module.exports = {
  db,
  DB_DRIVER,
  ROOT,
  PLATFORM_SHARE_PERCENT,
  DATA_DIR,
  UPLOAD_DIR,
  DB_PATH: DB_PATH_FILE,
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
};
