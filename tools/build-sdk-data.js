/**
 * يولّد sdk/dmp-ads.data.js من sdk/ads.json
 *
 *   node tools/build-sdk-data.js
 *
 * ليه؟ لأن المتصفح بيمنع fetch لملف ads.json لو صفحة اللعبة مفتوحة من الجهاز (file://).
 * الملف الناتج بيحط نفس البيانات في window.DMP_ADS_DATA، وتحميله بسكريبت عادي شغال من أي مكان.
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'static-demo', 'sdk', 'ads.json');
const OUT = path.join(__dirname, '..', 'static-demo', 'sdk', 'dmp-ads.data.js');

const feed = JSON.parse(fs.readFileSync(SRC, 'utf8'));

// منع أي </script> جوه النصوص من كسر تاج السكريبت
const json = JSON.stringify(feed, null, 2).replace(/<\//g, '<\\/');

const out = `/*!
 * DMP Ads — بيانات الإعلانات (نسخة مضمّنة)
 * ملف متولّد تلقائيًا من ads.json — متعدّلوش بإيدك.
 * التحديث: node tools/build-sdk-data.js
 *
 * ليه الملف ده؟ لأن المتصفح بيمنع قراءة ads.json بالـfetch لو الصفحة مفتوحة
 * من الجهاز (file://). تحميل البيانات بسكريبت عادي بيشتغل من أي مكان،
 * حتى لو اللعبة ملف على الموبايل مفتوح من غير سيرفر.
 */
window.DMP_ADS_DATA = ${json};

(function () {
  var s = document.currentScript;
  if (s && s.src) {
    try { window.DMP_ADS_DATA.__base = new URL('ads.json', s.src).href; } catch (e) {}
  }
})();
`;

fs.writeFileSync(OUT, out, 'utf8');
const ads = (feed.ads || []).length;
console.log('تم التوليد: ' + OUT);
console.log('عدد الإعلانات: ' + ads + ' — حجم الملف: ' + Math.round(out.length / 1024) + ' كيلو');
