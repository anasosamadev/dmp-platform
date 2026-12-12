/**
 * بينشئ صور إعلانات تجريبية (للعرض والتطوير) جوه data/uploads.
 *   node tools/creatives.js
 */
const puppeteer = require('/home/sandbox/dmp-platform/node_modules/puppeteer-core');
const fs = require('fs');
const path = require('path');

const OUT = '/home/sandbox/dmp-platform/data/uploads';
fs.mkdirSync(OUT, { recursive: true });

const CREATIVES = [
  {
    file: 'creative-sport.png',
    tag: 'متجر الرياضة',
    h1: 'خصم 25%<br><em>على أحذية الجري</em>',
    p: 'توصيل لكل المحافظات خلال 48 ساعة.',
    btn: 'اتسوّق دلوقتي',
    bg: 'radial-gradient(500px 300px at 85% 10%,rgba(255,122,69,.55),transparent 65%),radial-gradient(400px 300px at 10% 100%,rgba(255,196,0,.35),transparent 60%),linear-gradient(160deg,#1a0f08,#2b1608)',
    em: '#ffc46b',
    icon: '👟',
  },
  {
    file: 'creative-code.png',
    tag: 'أكاديمية كود',
    h1: 'علّم ابنك<br><em>البرمجة</em>',
    p: 'كورس أونلاين للأطفال من 8 لـ14 سنة.',
    btn: 'احجز مكان',
    bg: 'radial-gradient(500px 300px at 85% 10%,rgba(139,107,255,.55),transparent 65%),radial-gradient(400px 300px at 10% 100%,rgba(0,184,148,.4),transparent 60%),linear-gradient(160deg,#0b1020,#1a2140)',
    em: '#6ee7d0',
    icon: '💻',
  },
  {
    file: 'creative-gym.png',
    tag: 'نادي القوة',
    h1: 'شهر مجاني<br><em>لأول 100 مشترك</em>',
    p: 'أقرب فرع ليك على 3 دقايق.',
    btn: 'اشترك دلوقتي',
    bg: 'radial-gradient(500px 300px at 85% 10%,rgba(0,184,148,.45),transparent 65%),radial-gradient(400px 300px at 10% 100%,rgba(91,75,255,.35),transparent 60%),linear-gradient(160deg,#06120f,#0d2a24)',
    em: '#8ef0d6',
    icon: '🏋️',
  },
];

function html(c) {
  return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{width:600px;height:400px;overflow:hidden;font-family:'Noto Sans Arabic',sans-serif;background:${c.bg};color:#fff;display:flex;flex-direction:column;justify-content:center;padding:44px;position:relative}
  .tag{display:inline-block;background:rgba(255,255,255,.12);border:1px solid rgba(255,255,255,.2);padding:6px 14px;border-radius:999px;font-size:14px;font-weight:700;color:#e6e8ff;width:fit-content}
  h1{font-size:44px;line-height:1.25;margin:18px 0 10px;letter-spacing:-1px}
  h1 em{font-style:normal;color:${c.em}}
  p{font-size:17px;color:#c9cfe6;line-height:1.6}
  .btn{margin-top:22px;background:#fff;color:#0b1020;width:fit-content;padding:12px 26px;border-radius:12px;font-weight:800;font-size:16px}
  .ic{position:absolute;inset-inline-end:30px;bottom:-14px;font-size:130px;opacity:.16}
  </style></head><body>
  <span class="tag">${c.tag}</span>
  <h1>${c.h1}</h1>
  <p>${c.p}</p>
  <div class="btn">${c.btn}</div>
  <div class="ic">${c.icon}</div>
  </body></html>`;
}

(async () => {
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: true,
    args: ['--no-sandbox', '--font-render-hinting=none'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 600, height: 400, deviceScaleFactor: 2 });
  for (const c of CREATIVES) {
    const tmp = path.join('/tmp', c.file.replace('.png', '.html'));
    fs.writeFileSync(tmp, html(c));
    await page.goto('file://' + tmp, { waitUntil: 'networkidle0' });
    await page.screenshot({ path: path.join(OUT, c.file) });
    console.log('  ✓', c.file);
  }
  await browser.close();
})();
