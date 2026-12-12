'use strict';
/**
 * تركيب كود الإعلانات تلقائيًا في ملفات الألعاب.
 * كل حاجة هنا نصية: تحقق، إصلاح وسوم ناقصة، حقن الكود، وحساب الفرق (diff).
 */

/** كود الإعلان + مكانه */
function snippetFor(baseUrl, apiKey, placement) {
  const tag =
    '<script src="' + baseUrl + '/sdk/web/dmp-ads.js" data-key="' + apiKey +
    '" data-placement="' + placement + '"></' + 'script>';
  const slot = '<div id="ad-slot"></div>';
  return { tag, slot, block: '  ' + tag + '\n  ' + slot + '\n' };
}

function isHtmlName(name) {
  return /\.(html?|xhtml)$/i.test(String(name || ''));
}

/** فحص سريع للملف */
function analyze(html) {
  const sdkRe = /<script\b[^>]*dmp-ads\.js[^>]*>/i;
  return {
    isHtml: /<html[\s>]|<!doctype\s+html|<body[\s>]/i.test(html),
    hasSdk: sdkRe.test(html),
    hasSlot: /id\s*=\s*["']ad-slot["']/i.test(html),
    hasBody: /<\/body\s*>/i.test(html),
  };
}

/**
 * إصلاح وسوم <script> اللي ملهاش قفل.
 * بيدور على كل <script ...> وبيتأكد إن بعده </script> قبل أي <script> تاني.
 */
function fixUnclosedScripts(html) {
  const fixes = [];
  let out = html;
  let guard = 0;

  while (guard++ < 200) {
    const openRe = /<script\b[^>]*>/gi;
    let m;
    let target = null;

    while ((m = openRe.exec(out))) {
      const startEnd = m.index + m[0].length;
      if (/\/>\s*$/.test(m[0])) continue; // وسم مقفول بنفسه
      const nextClose = out.toLowerCase().indexOf('</script', startEnd);
      const nextOpen = out.toLowerCase().indexOf('<script', startEnd);
      const closedBeforeNextOpen = nextClose !== -1 && (nextOpen === -1 || nextClose < nextOpen);
      if (closedBeforeNextOpen) continue;
      // لو الوسم فيه src (سكريبت خارجي) يتقفل فورًا بعد فتحه
      const hasSrc = /\bsrc\s*=/i.test(m[0]);
      target = {
        at: hasSrc ? startEnd : (nextOpen === -1 ? null : nextOpen),
        line: out.slice(0, startEnd).split('\n').length,
        src: hasSrc,
      };
      break;
    }
    if (!target) break;

    let insertAt = target.at;
    if (insertAt === null) {
      const bodyClose = out.toLowerCase().lastIndexOf('</body');
      insertAt = bodyClose === -1 ? out.length : bodyClose;
    }
    out = out.slice(0, insertAt) + '</' + 'script>\n' + out.slice(insertAt);
    fixes.push(
      'اتقفل وسم <script>' + (target.src ? ' خارجي' : '') + ' ناقص عند السطر ' + target.line
    );
  }
  return { html: out, fixes };
}

/**
 * حقن كود الإعلان في صفحة HTML.
 * - بيصلّح الوسوم الناقصة الأول
 * - لو الكود موجود بالفعل بيحدّثه (مش بيكرره)
 * - بيحط الكود قبل </body>
 */
function injectIntoHtml(html, opts) {
  const { tag, slot, block } = snippetFor(opts.baseUrl, opts.apiKey, opts.placement);
  const changes = [];

  let work = html;
  const fixed = fixUnclosedScripts(work);
  if (fixed.fixes.length) {
    work = fixed.html;
    changes.push(...fixed.fixes);
  }

  const existing = /<script\b[^>]*dmp-ads\.js[^>]*><\/script>/i;
  const existingLoose = /<script\b[^>]*dmp-ads\.js[^>]*>/i;

  if (existing.test(work)) {
    work = work.replace(existing, tag);
    changes.push('تم تحديث كود الإعلان الموجود (المفتاح/الموضع)');
  } else if (existingLoose.test(work)) {
    work = work.replace(existingLoose, tag);
    changes.push('تم استبدال كود إعلان ناقص بالكود الصحيح');
  } else {
    const slotHtml = /id\s*=\s*["']ad-slot["']/i.test(work) ? '' : '  ' + slot + '\n';
    const insert = '  ' + tag + '\n' + slotHtml;
    const bodyClose = work.search(/<\/body\s*>/i);
    if (bodyClose !== -1) {
      work = work.slice(0, bodyClose) + insert + work.slice(bodyClose);
      changes.push('تم إضافة كود الإعلان قبل </body> (السطر ' + work.slice(0, bodyClose).split('\n').length + ')');
    } else {
      const htmlClose = work.search(/<\/html\s*>/i);
      if (htmlClose !== -1) {
        work = work.slice(0, htmlClose) + insert + work.slice(htmlClose);
        changes.push('مفيش </body> — تم إضافة الكود قبل </html>');
      } else {
        work = work + '\n' + insert;
        changes.push('مفيش </body> ولا </html> — تم إضافة الكود في آخر الملف');
      }
    }
    if (!/id\s*=\s*["']ad-slot["']/i.test(html)) changes.push('تم إضافة مكان الإعلان <div id="ad-slot">');
  }

  if (!/<\/html\s*>/i.test(work)) changes.push('تنبيه: الملف مش فيه </html> — ممكن يكون HTML ناقص');
  return { html: work, changes };
}

/** فرق سطر بسطر (LCS) — بيرجع عمليات مختصرة */
function diffLines(before, after, maxCells) {
  const A = String(before).split('\n');
  const B = String(after).split('\n');
  const limit = maxCells || 600000;
  if (A.length * B.length > limit) {
    return [{ t: 'info', s: 'الملف كبير — الفرق معروض كملخص بس (' + A.length + ' سطر قبل، ' + B.length + ' سطر بعد)' }];
  }

  const n = A.length;
  const m = B.length;
  const dp = new Uint16Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * (m + 1) + j] =
        A[i] === B[j] ? dp[(i + 1) * (m + 1) + j + 1] + 1 : Math.max(dp[(i + 1) * (m + 1) + j], dp[i * (m + 1) + j + 1]);
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) {
      ops.push({ t: 'same', s: A[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * (m + 1) + j] >= dp[i * (m + 1) + j + 1]) {
      ops.push({ t: 'del', s: A[i] });
      i++;
    } else {
      ops.push({ t: 'add', s: B[j] });
      j++;
    }
  }
  while (i < n) ops.push({ t: 'del', s: A[i++] });
  while (j < m) ops.push({ t: 'add', s: B[j++] });

  return compress(ops);
}

/** نسيب 3 سطور سياق حوالين التغييرات */
function compress(ops) {
  const keep = new Array(ops.length).fill(false);
  ops.forEach((o, idx) => {
    if (o.t === 'same') return;
    for (let k = Math.max(0, idx - 3); k <= Math.min(ops.length - 1, idx + 3); k++) keep[k] = true;
  });
  const out = [];
  let skipped = 0;
  ops.forEach((o, idx) => {
    if (keep[idx]) {
      if (skipped) {
        out.push({ t: 'info', s: '… ' + skipped + ' سطر بدون تغيير …' });
        skipped = 0;
      }
      out.push(o);
    } else skipped++;
  });
  if (skipped) out.push({ t: 'info', s: '… ' + skipped + ' سطر بدون تغيير …' });
  return out.slice(0, 4000);
}

module.exports = { snippetFor, isHtmlName, analyze, fixUnclosedScripts, injectIntoHtml, diffLines };
