'use strict';
/**
 * تحليل كود اللعبة بالذكاء الاصطناعي (OpenAI أو أي API متوافق معه).
 *
 * المبدأ: الذكاء الاصطناعي بيقرأ شكل الكود ويقترح أفضل مكان للحقن + المخاطر.
 * القرار النهائي والحقن والتحقق كلهم كود حتمي (src/inject.js)، فالغلط في التحليل
 * مش بيخرّب الناتج — أسوأ حالة إننا نرجع للقاعدة الآمنة.
 *
 * المفتاح بيجي من:
 *   1. متغير البيئة OPENAI_API_KEY (الأفضل — بيفضل بعد كل نشر)
 *   2. إعدادات لوحة الإدارة (app_settings) — بيلصقه صاحب المنصة بنفسه
 * لو مفيش مفتاح، الدالة بترجع used=false والسيرفر بيكمّل بالمحلل الهيكلي.
 */

const { db } = require('./db');

const DEFAULT_MODEL = 'gpt-4o-mini';
const DEFAULT_BASE = 'https://api.openai.com/v1';
const TIMEOUT_MS = 25000;

function getSetting(key) {
  try {
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
    return row && row.value ? String(row.value) : null;
  } catch (e) {
    return null;
  }
}

function setSetting(key, value) {
  const now = new Date().toISOString();
  db.prepare(
    'INSERT INTO app_settings (key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
  ).run(key, value == null ? null : String(value), now);
}

function config() {
  const envKey = String(process.env.OPENAI_API_KEY || '').trim();
  const dbKey = String(getSetting('ai_api_key') || '').trim();
  const key = envKey || dbKey;
  return {
    key,
    source: envKey ? 'env' : dbKey ? 'settings' : 'none',
    model: String(process.env.OPENAI_MODEL || getSetting('ai_model') || DEFAULT_MODEL).trim(),
    baseUrl: String(process.env.OPENAI_BASE_URL || DEFAULT_BASE).replace(/\/$/, ''),
  };
}

function publicConfig() {
  const c = config();
  return {
    configured: !!c.key,
    source: c.source,
    model: c.model,
    base_url: c.baseUrl,
    key_hint: c.key ? c.key.slice(0, 3) + '…' + c.key.slice(-4) : null,
  };
}

/** ملخص مضغوط للكود — عشان التحليل يبقى رخيص وسريع حتى لو الملف كبير */
function digest(code, st, extra) {
  extra = extra || {};
  const src = String(code);
  const lines = [
    'اسم اللعبة: ' + (extra.gameName || 'غير معروف'),
    'الموضع الإعلاني المطلوب: ' + (extra.placement || 'banner'),
    'حجم الكود: ' + st.bytes + ' بايت، ' + st.lines + ' سطر، متوسط طول السطر ' + st.avgLineLen,
    'مضغوط (minified): ' + (st.minified ? 'آه' : 'لأ'),
    'فيه doctype: ' + st.hasDoctype + ' | <html>: ' + st.hasHtmlOpen + ' | <body>: ' + st.hasBodyOpen,
    'فيه </body>: ' + st.hasBodyClose + ' | فيه </html>: ' + st.hasHtmlClose,
    'عدد وسوم script: ' + st.scriptOpen + ' | مقفولة: ' + st.scriptClose + ' | متوازنة: ' + st.scriptBalanced,
    'آخر </script> بعد </body>: ' + st.scriptsAfterBodyClose,
    'فيه canvas: ' + st.hasCanvas + ' | iframe: ' + st.hasIframe + ' | type=module: ' + st.hasModuleScript,
    'بيستخدم document.write: ' + st.usesDocumentWrite,
    'بيبني DOM بالجافاسكريبت: ' + st.buildsDomViaJs,
    'مكتبات/فريموركات متعرّفة: ' + (st.frameworks.length ? st.frameworks.join(', ') : 'مفيش'),
    'فيه كود إعلانات DMP قبل كده: ' + st.hasSdk + ' | فيه سلوت ad-slot: ' + st.hasSlot,
    '',
    '--- أول 1200 حرف ---',
    src.slice(0, 1200),
    '',
    '--- آخر 1500 حرف ---',
    src.slice(-1500),
  ];
  return lines.join('\n');
}

const SYSTEM_PROMPT = [
  'أنت مهندس فرونت-إند متخصص في حقن سكربتات إعلانات داخل ألعاب ويب بدون ما تكسرها.',
  'هتاخد ملخص هيكلي لكود لعبة (HTML/JS) وترجّع قرار واحد: أفضل مكان يتحط فيه سكربت الإعلان.',
  'قواعد:',
  '1) سكربت الإعلان لازم يتحمّل بعد مكتبات اللعبة وبعد ما عناصر الصفحة تتوجد، قبل ما المستخدم يشوف اللعبة.',
  '2) لو فيه </body>: before_body_close. لو مفيش </body> بس فيه </html>: before_html_close.',
  '3) لو الكود HTML ناقص وسوم إغلاق: append_html. لو الكود جافاسكريبت بس (مش صفحة): js_bootstrap.',
  '4) متقترحش تعديل جوه أي كود موجود، ولا تحط السكربت جوه <head>، ولا جوه دالة أو event handler.',
  '5) رجّع JSON بس بالمفاتيح دي بالظبط:',
  '{"code_kind":"html|js","recommended_insert":"before_body_close|before_html_close|append_html|js_bootstrap",',
  ' "libraries_at_end":true|false,"dom_built_by_js":true|false,"slot_ok":true|false,',
  ' "risks":["مخاطر قصيرة بالعربي"],"notes":"ملاحظة قصيرة بالعربي للمطوّر"}',
  'خلي risks و notes قصيرين (سطر واحد لكل واحدة). ممنوع أي كلام خارج JSON.',
].join('\n');

function sanitizePlan(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  if (typeof obj.recommended_insert === 'string') out.recommended_insert = obj.recommended_insert.trim();
  if (typeof obj.code_kind === 'string') out.code_kind = obj.code_kind.trim();
  if (typeof obj.notes === 'string') out.notes = obj.notes.trim().slice(0, 500);
  if (Array.isArray(obj.risks)) out.risks = obj.risks.slice(0, 6).map((r) => String(r).slice(0, 220));
  out.libraries_at_end = !!obj.libraries_at_end;
  out.dom_built_by_js = !!obj.dom_built_by_js;
  out.slot_ok = !!obj.slot_ok;
  return out;
}

async function chat(cfg, messages, opts) {
  opts = opts || {};
  const res = await fetch(cfg.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + cfg.key,
    },
    signal: AbortSignal.timeout(opts.timeout || TIMEOUT_MS),
    body: JSON.stringify({
      model: cfg.model,
      temperature: 0,
      max_tokens: opts.maxTokens || 500,
      response_format: { type: 'json_object' },
      messages,
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = text.slice(0, 300);
    try {
      const j = JSON.parse(text);
      msg = (j.error && (j.error.message || j.error.code)) || msg;
    } catch (e) {}
    const err = new Error('openai_http_' + res.status + ': ' + msg);
    err.status = res.status;
    throw err;
  }
  const data = JSON.parse(text);
  const content = data && data.choices && data.choices[0] && data.choices[0].message
    ? data.choices[0].message.content
    : '';
  return { content: content || '', usage: data.usage || null };
}

/**
 * تحليل الكود. ما بترميش أبدًا: لو المفتاح مش موجود أو الاتصال فشل بترجع used=false.
 */
async function analyze({ code, structure, placement, gameName }) {
  const cfg = config();
  if (!cfg.key) return { used: false, reason: 'no_key', model: cfg.model };
  const started = Date.now();
  try {
    const { content } = await chat(cfg, [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: digest(code, structure, { placement, gameName }) },
    ]);
    let parsed = {};
    try {
      parsed = JSON.parse(content);
    } catch (e) {
      parsed = {};
    }
    const plan = sanitizePlan(parsed);
    return {
      used: true,
      model: cfg.model,
      source: cfg.source,
      ms: Date.now() - started,
      plan,
      empty: Object.keys(plan).length === 0,
    };
  } catch (e) {
    return {
      used: false,
      reason: e && e.status === 401 ? 'bad_key' : e && e.name === 'TimeoutError' ? 'timeout' : 'error',
      error: String((e && e.message) || e).slice(0, 300),
      model: cfg.model,
      source: cfg.source,
      ms: Date.now() - started,
    };
  }
}

/** تجربة مفتاح قبل ما يتحفظ (من لوحة الإدارة) */
async function testKey(key, model) {
  const cfg = {
    key: String(key || '').trim(),
    model: String(model || '').trim() || DEFAULT_MODEL,
    baseUrl: String(process.env.OPENAI_BASE_URL || DEFAULT_BASE).replace(/\/$/, ''),
  };
  if (!cfg.key) return { ok: false, error: 'مفيش مفتاح' };
  try {
    const started = Date.now();
    const { content } = await chat(
      cfg,
      [
        { role: 'system', content: 'رد بـ JSON بس.' },
        { role: 'user', content: 'رجّع {"ok":true}' },
      ],
      { timeout: 15000, maxTokens: 20 }
    );
    return { ok: true, ms: Date.now() - started, model: cfg.model, reply: String(content).slice(0, 80) };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 300) };
  }
}

module.exports = { analyze, testKey, config, publicConfig, getSetting, setSetting, DEFAULT_MODEL };
