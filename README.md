> **النموذج الحالي:** 3 أدوار (صاحب لعبة · معلن · إدارة). الجداول: `users` · `games` (اسم، نوع، منصة، معرف اللعبة، مفتاح) · `ad_requests` (قيد المراجعة → مقبول → قيد التوزيع → مكتمل/مرفوض) · `ad_placements` (وزن + قاعدة أرباح لكل لعبة) · `earnings_ledger` (مستحق/مدفوع) · `notifications`.
> قواعد الأرباح: نسبة من مبلغ الطلب، أو مبلغ ثابت لكل ظهور، أو لكل نقرة. الدفع شرط للتوزيع (`REQUIRE_PAYMENT=1`). أي قاعدة قديمة بتتحوّل تلقائي أول تشغيل.

# مصمم يبقى مبرمج — شبكة إعلانات للتطبيقات والألعاب

نسخة أولى شغالة (MVP): موقعين ويب على نفس الـbackend.

| الموقع | المسار | مين بيدخله |
| --- | --- | --- |
| **موقع العملاء** | `/client/` | صاحب التطبيق/اللعبة + المعلن/الشركة |
| **بوابة الإدارة** | `/admin/` | أنس فقط — مراجعة الحملات، التوزيع، المستحقات |
| الموقع التعريفي | `/` | التسويق والشرح |

كل موقع بجلسة وكوكي منفصلين (`dmp_client` و `dmp_admin`)، وحساب الأدمن مش بيدخل من موقع العملاء
والعكس. الصلاحيات متحقق منها على السيرفر مش في الواجهة بس.

**مفيش أي اعتماديات خارجية** غير Node.js نفسه (SQLite مدمجة في Node 22).

---

## التشغيل

```bash
node --version     # 22+
npm start          # http://localhost:8090
```

أول تشغيل بيعمل `data/dmp.db` وحساب الأدمن من `.env`:

```
PORT=8090
BASE_URL=              # فاضي محليًا؛ في الإنتاج https://your-domain.com
ADMIN_EMAIL=admin@dmp.local
ADMIN_PASSWORD=...     # غيّرها قبل النشر
ADMIN_NAME=إدارة المنصة
```

بيانات تجريبية للعرض: `npm run seed:demo` (عميلين، معلنين، حملات، توزيع، وترافيك تجريبي
مزروع للرسوم البيانية — مش ترافيك حقيقي). إعادة ضبط: امسح مجلد `data/` بعد إيقاف السيرفر.

---

## إزاي المنظومة بتشتغل

```
صاحب التطبيق:  سجّل → ضيف تطبيق → خد مفتاح + سطر كود → الإعلانات تظهر جوه تطبيقه
المعلن:        سجّل → اعمل حملة (اسم/محتوى/صورة/لينك/موضع/ميزانية/تواصل) → تروح للإدارة
الإدارة:       تراجع الحملة → تقبلها → توزّعها على التطبيقات بأوزان → النسب والمستحقات تتولد
```

- **الوزن** بيحدد نصيب كل تطبيق من ظهور الحملة (اختيار مرجّح بالوزن عند كل طلب إعلان).
- **نصيب المنصة 50%** من مبلغ الحملة (`PLATFORM_SHARE_PERCENT` في `.env`)، و50% الباقية بتتوزع على التطبيقات.
- **النصيب (%)** بيتحسب من الأوزان تلقائيًا، ونصيب التطبيقات بيتوزع عليهم بنفس النسب.
- **المستحقات**: لكل (حملة × تطبيق) صف في `payouts` بحالته `pending` / `paid`، والأدمن بيسجل التحويل.

### الدفع المقدم (قبل تشغيل الحملة)

1. المعلن بيعمل الحملة → حالتها `pending` والدفع `unpaid`.
2. زرار **ادفع** بيفتح محادثة واتساب مع صاحب المنصة (`PAY_WHATSAPP` في `.env`) برسالة جاهزة فيها رقم الحملة والمبلغ، والحملة تتحول `claimed` (بانتظار تأكيد الدفع).
3. الأدمن بيأكد استلام المبلغ من بوابة الإدارة → `paid`.
4. `/approve` بيرفض أي حملة مش مدفوعة (`payment_required`)، يعني الإعلان مش بيظهر قبل التأكيد.

مثال: حملة بـ5,000 ج.م على 3 تطبيقات بأوزان 50/30/20 → المنصة 2,500 ج.م، والتطبيقات 1,250 / 750 / 500 ج.م.

---

## الهيكل

```
src/
  db.js            المخطط + كتالوج المواضع
  server.js        الراوتر وكل الـendpoints (بدون فريمورك)
public/
  index.html                    الموقع التعريفي
  client/index.html             مدخل موقع العملاء (بيوجّه حسب نوع الحساب)
  client/login.html             دخول العملاء (صاحب تطبيق / معلن)
  client/register.html          تسجيل صاحب تطبيق
  client/register-advertiser.html  تسجيل معلن
  client/dashboard.html         لوحة صاحب التطبيق (تطبيقات + أرباح)
  client/app.html               إدارة تطبيق: المفتاح، المكتبات، الحملات، المستحقات
  client/advertiser.html        لوحة المعلن: الحملات ونتايجها
  admin/index.html              مدخل بوابة الإدارة
  admin/login.html              دخول الإدارة (منفصل)
  admin/dashboard.html          الحملات، التوزيع، المستحقات، العملاء
  demo/app.html                 تطبيق وهمي بيستخدم مكتبة الويب
  css/style.css  js/ui.js
sdk/                            مكتبات التركيب (شوف sdk/README.md)
scripts/seed-demo.js            بيانات تجريبية
tools/                          سكربتات العرض (صور إعلانات + سكرين شوتس + اختبار)
data/                           قاعدة البيانات + الصور المرفوعة
```

---

## جداول قاعدة البيانات

| الجدول | الوظيفة |
| --- | --- |
| `users` | publisher / advertiser / admin (+ الشركة والهاتف للمعلن) |
| `sessions` | جلسات، ولكل جلسة `scope` (client / admin) |
| `apps` | تطبيقات وألعاب أصحاب التطبيقات + مفتاح API |
| `campaigns` | حملات المعلنين: المحتوى، الموضع، الميزانية، بيانات التواصل، الحالة |
| `campaign_apps` | التوزيع: تطبيق + وزن + نصيب % |
| `events` | ظهور ونقرات (لكل حملة ولكل تطبيق) |
| `payouts` | مستحقات كل تطبيق من كل حملة (pending / paid) |

---

## الـAPI العام (SDK)

| الطلب | الوصف |
| --- | --- |
| `GET /api/v1/ad?key=&placement=&session=` | الإعلان النشط (اختيار مرجّح بالوزن) أو `ad:null` |
| `GET /api/v1/i/{campaign_id}.gif` | تسجيل ظهور (بيكسل 1×1، منع تكرار 30 دقيقة لنفس الجلسة) |
| `GET /api/v1/c/{campaign_id}` | تسجيل نقرة + تحويل 302 لصفحة الإعلان |
| `POST /api/v1/events` | `{key, campaign_id, type, session}` تسجيل يدوي |
| `GET /api/v1/app?key=` | التحقق من المفتاح + المواضع المتاحة |
| `GET /api/v1/ping` | حالة الخدمة |

### واجهات المستخدم

```
POST /api/auth/register        {role: publisher|advertiser, name, email, password, company?, phone?}
POST /api/auth/login           {email, password, scope?: client|admin}
POST /api/auth/logout
GET  /api/me                   {user, scope, csrf}

GET  /api/publisher/overview   إجماليات صاحب التطبيق + أرباح
GET  /api/apps                 POST /api/apps
GET  /api/apps/:id             التطبيق + الحملات الموزّعة + المستحقات + الأرقام
PATCH /api/apps/:id            POST /api/apps/:id/key

GET  /api/advertiser/overview
GET  /api/campaigns            POST /api/campaigns
GET  /api/campaigns/:id        PATCH /api/campaigns/:id   (وهي معلّقة بس)

GET  /api/admin/overview
GET  /api/admin/campaigns?status=pending|approved|rejected|all
GET  /api/admin/campaigns/:id
POST /api/admin/campaigns/:id/approve     {admin_note?}
POST /api/admin/campaigns/:id/reject      {admin_note}
POST /api/admin/campaigns/:id/status      {status: approved|paused|ended}
POST /api/admin/campaigns/:id/distribute  {items:[{app_id, weight, share_percent?}], admin_note?}
GET  /api/admin/payouts        POST /api/admin/payouts/:id/pay
GET  /api/admin/publishers | /api/admin/advertisers | /api/admin/apps
POST /api/upload               multipart: file (PNG/JPG/GIF/WEBP ≤ 2MB)
```

---

## المكتبات (SDK)

**النسخة الأولى (المطلوبة):** JavaScript للويب + Unity (C#) + Android (Kotlin/Java) — وكلها موجودة.
زيادة: React، Flutter، Python، PHP.
**الخطة:** Unreal، Godot، iOS (ملفات مبدئية موجودة في `sdk/`).

كل مكتبة بتتكلم نفس الـAPI، فإضافة لغة جديدة = ملف واحد. العقد وخطوات الإضافة في
[`sdk/README.md`](sdk/README.md).

---

## الأمان (الوضع الحالي)

- باسورد scrypt + salt، جلسات بكوكيز `HttpOnly` + `SameSite=Lax`، صلاحية 30 يوم.
- CSRF: هيدر `x-csrf` لازم يطابق توكن الجلسة على كل طلب تعديل.
- فصل بوابتين: جلسة العميل مش بتشتغل على `/api/admin/*` حتى لو الحساب أدمن.
- حدود: تسجيل 20/ساعة لكل IP، دخول 12 محاولة/15 دقيقة، الـAPI العام 600 طلب/دقيقة.
- منع تكرار الظهور لنفس الجلسة 30 دقيقة.

**قبل الإطلاق الحقيقي:** HTTPS + كوكيز `Secure`، تخزين الصور على S3/R2، نسخ احتياطي،
استعادة باسورد بالإيميل، سياسة خصوصية وشروط، وكشف احتيال أدق.

---

## قرارات لسه محتاجة صاحب المنتج

1. **نموذج الفلوس**: المعلن بيدفع ميزانية الحملة قبل التشغيل ولا بعد؟ مين بيحصّل (فودافون كاش/انستاباي/تحويل)؟
2. ~~نصيب المنصة~~ — اتقرر: **50% للمنصة و50% للتطبيقات** (`PLATFORM_SHARE_PERCENT=50` في `.env`، قابل للتغيير من غير كود).
3. **الحد الأدنى**: أقل ميزانية للحملة، وأقل مبلغ تحويل للتطبيق.
4. **سياسة المحتوى**: إيه المرفوض في الإعلانات؟ (محتاج قائمة مكتوبة للأدمن).
5. **الدومين والاستضافة** + إيميل الدعم.
