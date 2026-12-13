'use strict';
/**
 * الحقن الذكي لكود الإعلانات.
 *
 * الطبقات:
 *   1. structureOf(code)  — فحص هيكلي للكود (وسوم، مكتبات، canvas، iframe، DOM مبني بالجافاسكريبت).
 *   2. plan(st, aiPlan)   — خطة الحقن: القاعدة الآمنة + اقتراح الذكاء الاصطناعي لو متوافق.
 *   3. inject(code, opts) — تنفيذ الحقن، مع علامات بداية/نهاية عشان يتعرف يتشال أو يتحدّث.
 *   4. validate(...)      — تحقق آلي: الكود القديم بايت ببايت زي ما هو، والسكربت مرة واحدة.
 *
 * القاعدة الأساسية: التحقق هو اللي بيضمن صحّة الحقن، مش الذكاء الاصطناعي.
 */

const SDK_PATH = '/sdk/web/dmp-ads.js';
const SLOT_ID = 'ad-slot';
const MARK_START_HTML = '<!-- DMP Ads:start -->';
const MARK_END_HTML = '<!-- DMP Ads:end -->';
const MARK_START_JS = '/* DMP Ads:start */';
const MARK_END_JS = '/* DMP Ads:end */';

const STRATEGIES = ['before_body_close', 'before_html_close', 'append_html', 'js_bootstrap'];

const STRATEGY_LABELS = {
  before_body_close: 'قبل </body> (بعد كل مكتبات اللعبة)',
  before_html_close: 'قبل </html>',
  append_html: 'آخر الملف (HTML بدون وسوم إغلاق)',
  js_bootstrap: 'سطر تحميل في آخر كود الجافاسكريبت',
};

function needsSlot(placement) {
  return placement === 'native_card' || placement === 'sidebar';
}

function sdkTag(baseUrl, apiKey, placement, withContainer) {
  return (
    '<script src="' + baseUrl + SDK_PATH + '" data-key="' + apiKey +
    '" data-placement="' + placement + '"' +
    (withContainer ? ' data-container="#' + SLOT_ID + '"' : '') +
    '></' + 'script>'
  );
}

/* ------------------------------------------------------------------ */
/* 1) الفحص الهيكلي                                                    */
/* ------------------------------------------------------------------ */
function structureOf(code) {
  const src = String(code == null ? '' : code);
  const lower = src.toLowerCase();
  const lines = src.split('\n');
  const bodyClose = lower.lastIndexOf('</body');
  const htmlClose = lower.lastIndexOf('</html');
  const headClose = lower.lastIndexOf('</head');
  const scriptOpen = (src.match(/<script\b/gi) || []).length;
  const scriptClose = (src.match(/<\/script\s*>/gi) || []).length;
  const lastScriptClose = lower.lastIndexOf('</script');
  const slotRe = new RegExp('id\\s*=\\s*["\']' + SLOT_ID + '["\']', 'i');
  const tagCount = (src.match(/<\s*[a-z][a-z0-9-]*[\s>/]/gi) || []).length;
  const avgLineLen = lines.length ? Math.round(src.length / lines.length) : 0;

  const frameworks = [];
  const fwMap = {
    react: /react(-dom)?(\.production|\.development)?(\.min)?\.js|ReactDOM|__REACT/i,
    vue: /vue(\.global|\.runtime)?(\.min)?\.js|__VUE__/i,
    phaser: /phaser(\.min)?\.js|Phaser\./i,
    three: /three(\.min|\.module)?\.js|THREE\./i,
    pixi: /pixi(\.min)?\.js|PIXI\./i,
    unity: /UnityLoader|unityInstance|createUnityInstance/i,
    godot: /godot|GodotEngine/i,
    construct: /c2runtime|cr_createRuntime/i,
    p5: /p5(\.min)?\.js/i,
    jquery: /jquery(\.min)?\.js|jQuery\(/i,
    cocos: /cocos2d|cc\.game/i,
    kaboom: /kaboom/i,
    matter: /matter(\.min)?\.js|Matter\.Engine/i,
  };
  for (const k in fwMap) if (fwMap[k].test(src)) frameworks.push(k);

  return {
    bytes: Buffer.byteLength(src),
    chars: src.length,
    lines: lines.length,
    avgLineLen,
    minified: avgLineLen > 300,
    hasDoctype: /<!doctype\s+html/i.test(src),
    hasHtmlOpen: /<html[\s>]/i.test(src),
    hasBodyOpen: /<body[\s>]/i.test(src),
    hasBodyClose: bodyClose !== -1,
    hasHtmlClose: htmlClose !== -1,
    hasHeadClose: headClose !== -1,
    bodyCloseIndex: bodyClose,
    htmlCloseIndex: htmlClose,
    scriptOpen,
    scriptClose,
    scriptBalanced: scriptOpen === scriptClose,
    lastScriptCloseIndex: lastScriptClose,
    scriptsAfterBodyClose: bodyClose !== -1 && lastScriptClose > bodyClose,
    tagCount,
    looksLikeHtml: /<!doctype|<html|<body|<head|<div|<script|<canvas|<svg|<style/i.test(src),
    hasSdk: src.indexOf('dmp-ads.js') !== -1,
    hasMarker: src.indexOf(MARK_START_HTML) !== -1 || src.indexOf(MARK_START_JS) !== -1,
    hasSlot: slotRe.test(src),
    frameworks,
    hasCanvas: /<canvas[\s>]/i.test(src),
    hasIframe: /<iframe[\s>]/i.test(src),
    hasModuleScript: /<script\b[^>]*type\s*=\s*["']module["']/i.test(src),
    usesDocumentWrite: /document\.write/i.test(src),
    buildsDomViaJs: /createElement|innerHTML|insertAdjacentHTML|appendChild|document\.body/i.test(src),
    head: src.slice(0, 400),
    tail: src.slice(-400),
  };
}

/* ------------------------------------------------------------------ */
/* 2) الخطة                                                            */
/* ------------------------------------------------------------------ */
function compatible(strategy, st) {
  if (strategy === 'before_body_close') return st.hasBodyClose;
  if (strategy === 'before_html_close') return st.hasHtmlClose;
  if (strategy === 'append_html') return st.looksLikeHtml;
  if (strategy === 'js_bootstrap') return !st.looksLikeHtml;
  return false;
}

function chooseStrategy(st) {
  if (st.hasBodyClose)
    return { strategy: 'before_body_close', reason: 'فيه </body>، فالكود بيتحط قبله — يعني بعد كل مكتبات اللعبة.' };
  if (st.hasHtmlClose)
    return { strategy: 'before_html_close', reason: 'مفيش </body> بس فيه </html>، فالكود بيتحط قبله.' };
  if (st.looksLikeHtml)
    return { strategy: 'append_html', reason: 'الكود HTML بس ناقص وسوم الإغلاق، فالكود بيتضاف في آخر الملف.' };
  return {
    strategy: 'js_bootstrap',
    reason: 'الكود JavaScript مش صفحة HTML، فبنضيف سطر تحميل صغير في آخره بيركّب الإعلان أول ما الصفحة تحمّل.',
  };
}

function plan(st, aiPlan, aiUsed) {
  const base = chooseStrategy(st);
  const out = {
    strategy: base.strategy,
    strategy_label: STRATEGY_LABELS[base.strategy],
    reason: base.reason,
    notes: [],
    risks: [],
    ai_suggested: null,
    ai_used: !!aiUsed,
    code_kind: st.looksLikeHtml ? 'html' : 'js',
    frameworks: st.frameworks,
  };

  if (aiPlan && aiPlan.recommended_insert) {
    out.ai_suggested = String(aiPlan.recommended_insert);
    if (STRATEGIES.includes(out.ai_suggested) && compatible(out.ai_suggested, st)) {
      if (out.ai_suggested !== base.strategy) {
        out.strategy = out.ai_suggested;
        out.strategy_label = STRATEGY_LABELS[out.ai_suggested];
        out.reason = 'تحليل الذكاء الاصطناعي رشّح: ' + out.strategy_label + '.';
        out.notes.push('الذكاء الاصطناعي غيّر مكان الحقن عن القاعدة الافتراضية، والنتيجة اتحققت آليًا.');
      }
    } else if (out.ai_suggested !== base.strategy) {
      out.notes.push('اقتراح الذكاء الاصطناعي (' + out.ai_suggested + ') مش متوافق مع شكل الكود، فاتّبعنا القاعدة الآمنة.');
    }
  }
  if (aiPlan && Array.isArray(aiPlan.risks)) {
    for (const r of aiPlan.risks.slice(0, 6)) {
      const s = String(r || '').trim();
      if (s) out.risks.push(s.slice(0, 220));
    }
  }
  if (aiPlan && aiPlan.notes) {
    const s = String(aiPlan.notes).trim();
    if (s) out.notes.push(s.slice(0, 500));
  }

  if (!st.hasBodyClose) out.risks.push('مفيش </body> في الكود — اتأكد إنك لصقت الملف كامل.');
  if (!st.scriptBalanced)
    out.risks.push('عدد <script> مش متساوي مع </script> — الكود ممكن يكون ناقص أو مقصوص.');
  if (st.hasIframe)
    out.risks.push('فيه iframe: الإعلان هيظهر في الصفحة الأساسية، مش جوه الإطار.');
  if (st.usesDocumentWrite)
    out.risks.push('الكود بيستخدم document.write — ممكن يأثر على ترتيب تحميل السكربتات.');
  return out;
}

/* ------------------------------------------------------------------ */
/* 3) الحقن                                                            */
/* ------------------------------------------------------------------ */
function indentOfLine(code, at) {
  const lineStart = code.lastIndexOf('\n', Math.max(0, at - 1)) + 1;
  const lead = code.slice(lineStart, at);
  const m = lead.match(/^[ \t]*$/);
  return m ? lead : '';
}

function htmlBlock(opts, indent) {
  const withSlot = needsSlot(opts.placement);
  const lines = [
    indent + MARK_START_HTML,
    indent + sdkTag(opts.baseUrl, opts.apiKey, opts.placement, withSlot),
  ];
  if (withSlot) lines.push(indent + '<div id="' + SLOT_ID + '"></div>');
  if (opts.placement === 'after_deal')
    lines.push(indent + '<!-- الإعلان بعد الصفقة: نادي DMPAds.show("after_deal") في اللحظة اللي تحب -->');
  lines.push(indent + MARK_END_HTML);
  return lines.join('\n') + '\n';
}

function jsBlock(opts, indent) {
  return [
    indent + MARK_START_JS,
    indent + ';(function () {',
    indent + '  try {',
    indent + '    var d = document;',
    indent + '    if (d.getElementById("dmp-ads-sdk")) return;',
    indent + '    var s = d.createElement("script");',
    indent + '    s.id = "dmp-ads-sdk";',
    indent + '    s.src = ' + JSON.stringify(opts.baseUrl + SDK_PATH) + ';',
    indent + '    s.setAttribute("data-key", ' + JSON.stringify(opts.apiKey) + ');',
    indent + '    s.setAttribute("data-placement", ' + JSON.stringify(opts.placement) + ');',
    indent + '    (d.head || d.documentElement).appendChild(s);',
    indent + '  } catch (e) {}',
    indent + '})();',
    indent + MARK_END_JS,
    '',
  ].join('\n');
}

function findBlock(src) {
  for (const pair of [
    [MARK_START_HTML, MARK_END_HTML],
    [MARK_START_JS, MARK_END_JS],
  ]) {
    const at = src.indexOf(pair[0]);
    if (at === -1) continue;
    const b = src.indexOf(pair[1], at);
    if (b === -1) continue;
    // نشيل معانا المسافة البادئة والسطر الجديد اللي بعد البلوك، عشان الاستبدال يبقى ثابت
    const lineStart = src.lastIndexOf('\n', Math.max(0, at - 1)) + 1;
    const prefix = src.slice(lineStart, at);
    const from = /^[ \t]*$/.test(prefix) ? lineStart : at;
    let to = b + pair[1].length;
    if (src[to] === '\n') to += 1;
    return { from, to, oldText: src.slice(from, to) };
  }
  return null;
}

/**
 * @param {string} code
 * @param {{baseUrl:string, apiKey:string, placement:string, strategy?:string}} opts
 */
function inject(code, opts) {
  const src = String(code == null ? '' : code);
  const strategy = opts.strategy || chooseStrategy(structureOf(src)).strategy;
  const changes = [];

  // (أ) الكود اتحقن قبل كده بعلاماتنا → نستبدل البلوك في مكانه
  const block = findBlock(src);
  if (block) {
    const indent = (block.oldText.match(/^[ \t]*/) || [''])[0];
    let newText = strategy === 'js_bootstrap' ? jsBlock(opts, indent) : htmlBlock(opts, indent);
    // لو البلوك القديم كان في نص سطر، منضيفش سطر جديد في الآخر
    if (!block.oldText.endsWith('\n')) newText = newText.replace(/\n$/, '');
    if (newText === block.oldText) {
      return { code: src, mode: 'unchanged', changes: ['كود الإعلان موجود صح بالفعل — مفيش تغيير'], inserted: [] };
    }
    const out = src.slice(0, block.from) + newText + src.slice(block.to);
    changes.push('تم تحديث كود الإعلان الموجود (المفتاح/الموضع/المكان)');
    return { code: out, mode: 'replaced', oldText: block.oldText, newText, changes, inserted: [] };
  }

  // (ب) فيه سكربت DMP قديم من غير علامات → نستبدله ونحافظ على مكانه
  const looseRe = /<script\b[^>]*dmp-ads\.js[^>]*>[\s\S]*?<\/script\s*>/i;
  const loose = src.match(looseRe);
  if (loose) {
    const withSlot = needsSlot(opts.placement);
    const newText =
      MARK_START_HTML + '\n' + sdkTag(opts.baseUrl, opts.apiKey, opts.placement, withSlot) + '\n' +
      (withSlot ? '<div id="' + SLOT_ID + '"></div>\n' : '') + MARK_END_HTML;
    const out = src.slice(0, loose.index) + newText + src.slice(loose.index + loose[0].length);
    changes.push('تم استبدال كود إعلان قديم بالكود الجديد');
    return { code: out, mode: 'replaced', oldText: loose[0], newText, changes, inserted: [] };
  }

  // (ج) حقن جديد
  let at;
  let text;
  if (strategy === 'before_body_close') {
    at = src.toLowerCase().lastIndexOf('</body');
    text = htmlBlock(opts, indentOfLine(src, at));
    changes.push('كود الإعلان اتحط قبل </body> — بعد كل مكتبات اللعبة');
  } else if (strategy === 'before_html_close') {
    at = src.toLowerCase().lastIndexOf('</html');
    text = htmlBlock(opts, indentOfLine(src, at));
    changes.push('مفيش </body> — كود الإعلان اتحط قبل </html>');
  } else if (strategy === 'append_html') {
    at = src.length;
    text = '\n' + htmlBlock(opts, '');
    changes.push('كود الإعلان اتحط في آخر الملف (HTML من غير وسوم إغلاق)');
  } else {
    at = src.length;
    text = '\n' + jsBlock(opts, '');
    changes.push('اتضاف سطر تحميل الإعلان في آخر كود الجافاسكريبت');
  }

  // لو السطر اللي فيه وسم الإغلاق فيه محتوى قبله، نضيف سطر جديد قبل الكود
  if (strategy === 'before_body_close' || strategy === 'before_html_close') {
    const lineStart = src.lastIndexOf('\n', Math.max(0, at - 1)) + 1;
    const before = src.slice(lineStart, at).trim();
    if (before) text = '\n' + text;
  }

  const out = src.slice(0, at) + text + src.slice(at);
  if (needsSlot(opts.placement) && !new RegExp('id\\s*=\\s*["\']' + SLOT_ID + '["\']', 'i').test(src))
    changes.push('اتضاف مكان الإعلان <div id="' + SLOT_ID + '">');
  return { code: out, mode: 'inserted', inserted: [{ at, text }], changes };
}

/* ------------------------------------------------------------------ */
/* 4) التحقق الآلي                                                      */
/* ------------------------------------------------------------------ */
const countOf = (s, needle) => (needle ? String(s).split(needle).length - 1 : 0);

function validate(original, result, inj, opts) {
  const checks = [];
  const add = (key, label, ok, detail) =>
    checks.push({ key, label, ok: !!ok, detail: detail == null ? null : String(detail) });

  if (inj.mode === 'inserted') {
    const { at, text } = inj.inserted[0];
    const expect = original.slice(0, at) + text + original.slice(at);
    add('code_preserved', 'كود لعبتك القديم موجود بالكامل زي ما هو (بايت ببايت)', expect === result);
    add('only_addition', 'مفيش أي تغيير غير سطور الإعلان', result.length - original.length === text.length);
  } else if (inj.mode === 'replaced') {
    const back = result.split(inj.newText).join(inj.oldText);
    add('code_preserved', 'كل الكود القديم زي ما هو — اتغيّر سطر كود الإعلان بس', back === original);
    add('only_addition', 'الفرق محصور في سطر الإعلان', true);
  } else {
    add('code_preserved', 'مفيش تغيير في الكود', true);
    add('only_addition', 'مفيش أي إضافة مكررة', true);
  }

  const sdkCount = countOf(result, SDK_PATH);
  add('sdk_once', 'كود الإعلان متحطوط مرة واحدة بس', sdkCount === 1, 'عدد المرات: ' + sdkCount);
  add('key_present', 'مفتاح لعبتك متضمّن جوه الكود', result.indexOf(opts.apiKey) !== -1);
  add('placement_present', 'الموضع الإعلاني متسجل في الكود', result.indexOf(opts.placement) !== -1);
  if (needsSlot(opts.placement))
    add(
      'slot_once',
      'مكان الإعلان <div id="' + SLOT_ID + '"> موجود مرة واحدة',
      new RegExp('id\\s*=\\s*["\']' + SLOT_ID + '["\']', 'gi').test(result) &&
        (result.match(new RegExp('id\\s*=\\s*["\']' + SLOT_ID + '["\']', 'gi')) || []).length === 1
    );
  const openBefore = (original.match(/<script\b/gi) || []).length;
  const closeBefore = (original.match(/<\/script\s*>/gi) || []).length;
  const openAfter = (result.match(/<script\b/gi) || []).length;
  const closeAfter = (result.match(/<\/script\s*>/gi) || []).length;
  add(
    'script_balanced',
    'وسوم <script> زي ما كانت — الحقن مغيرش توازنها',
    openAfter - openBefore === closeAfter - closeBefore,
    openBefore === closeBefore ? null : 'الأصل نفسه فيه ' + (openBefore - closeBefore) + ' وسم مفتوح من غير قفل'
  );
  add(
    'shell_intact',
    'وسوم إغلاق الصفحة زي ما هي',
    countOf(result, '</body') === countOf(original, '</body') &&
      countOf(result, '</html') === countOf(original, '</html')
  );

  let idem = null;
  try {
    idem = inject(result, opts);
  } catch (e) {
    idem = null;
  }
  add('idempotent', 'لو اتحقن تاني مش هيتكرر', !!idem && idem.code === result);

  return {
    ok: checks.every((c) => c.ok),
    checks,
    inserted_bytes: inj.mode === 'inserted' ? inj.inserted[0].text.length : inj.newText ? inj.newText.length : 0,
    mode: inj.mode,
  };
}

module.exports = {
  SDK_PATH,
  SLOT_ID,
  STRATEGIES,
  STRATEGY_LABELS,
  needsSlot,
  sdkTag,
  structureOf,
  chooseStrategy,
  plan,
  inject,
  validate,
};
