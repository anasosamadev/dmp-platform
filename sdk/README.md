# مكتبات التركيب (SDK)

كل المكتبات بتتكلم نفس الـAPI. أي لغة جديدة بتضيف ملف واحد بس، ومفيش أي تغيير في السيرفر.

## النسخة الأولى (مدعومة ومختبرة)

| المنصة | الملف | الحالة |
| --- | --- | --- |
| JavaScript (ويب) | `web/dmp-ads.js` | ✅ متجرب في المتصفح |
| Unity (C#) | `unity/DmpAds.cs` | ✅ جاهزة (UnityWebRequest + Canvas) |
| Android (Kotlin) | `android/DmpAds.kt` | ✅ جاهزة (من غير مكتبات خارجية) |
| Android (Java) | `android/DmpAds.java` | ✅ جاهزة |

## إضافات جاهزة (نفس العقد، أقل استخدامًا)

| المنصة | الملف |
| --- | --- |
| React | `react/AdSlot.jsx` |
| Flutter | `flutter/dmp_ads.dart` |
| Python | `python/dmp_ads.py` |
| PHP | `php/DmpAds.php` |
| Godot (GDScript) | `godot/dmp_ads.gd` |
| iOS (Swift) | `ios/DmpAds.swift` |

## الخطة الجاية

| المنصة | ملاحظات |
| --- | --- |
| Unreal (C++ / Blueprint) | `unreal/DmpAdsComponent.h` مبدئي — بيحتاج مشروع Unreal حقيقي للتجربة |
| Godot | موجود مبدئي، محتاج تجربة على مشروع فعلي |
| iOS (Swift) | موجود مبدئي، محتاج تشغيل على جهاز/Xcode |

---

## العقد اللي أي SDK بيلتزم بيه

1. **طلب الإعلان**
   `GET {base}/api/v1/ad?key={api_key}&placement={placement}&session={session_id}`
   - بيرجع `{ ok: true, ad: {...} }` أو `{ ok: true, ad: null, reason: "no_fill" }`.
   - `401 invalid_key` لو المفتاح غلط، `403 app_disabled` لو التطبيق موقوف، `429` لو تجاوز الحد.

2. **بيانات الإعلان**
   `id, placement, format, title, body, image_url, click_url, cta, brand`

3. **الظهور (Impression)**
   `GET {track.impression}` — بيكسل/طلب فاضي. السيرفر بيرفض التكرار لنفس `session` خلال 30 دقيقة.
   البديل: `POST /api/v1/events` بـ `{ key, campaign_id, type: "impression", session }`.

4. **النقرة (Click)**
   افتح `{track.click}` (هو نفسه بيسجل النقرة ويحوّل لصفحة الإعلان).
   في المنصات اللي مش بتفتح لينكات (زي بعض محركات الألعاب): `POST /api/v1/events` بـ `type: "click"` وبعدها افتح `ad.click_url`.

5. **الجلسة (Session)**
   معرّف عشوائي لكل تشغيل للتطبيق، بيتخزن ويتعاد استخدامه. بيمنع تكرار الظهور وبيساعد في كشف الاحتيال.

6. **الشكل (format)**
   `banner` (شريط) · `card` (كارت مدمج) · `sidebar` · `interstitial` (بعد كل صفقة) · `fullscreen`.
   الـSDK بيختار الشكل من `ad.format`، والتطبيق بيقرر المكان.

---

## إضافة لغة جديدة (خطوات)

1. اعمل ملف جديد في `sdk/<اللغة>/`.
2. نفّذ 4 دوال بس:
   - `init(apiKey, baseUrl)`
   - `load(placement)` → بيرجع الإعلان أو `null`
   - `impression(ad)`
   - `click(ad)`
3. خزّن `session` عشوائي مرة واحدة لكل تشغيل.
4. اتعامل مع الأخطاء بهدوء: مفيش إعلان = ارجع `null` من غير ما تكسر التطبيق.
5. اعرض الشكل المناسب من `ad.format`.
6. ضيف صف في الجدول فوق + مثال في صفحة التركيب (`public/index.html` قسم `#code`).

نموذج مصغّر (pseudo):

```text
init(key, base):
    this.key = key; this.base = base; this.session = random()

load(placement):
    json = GET "{base}/api/v1/ad?key={key}&placement={placement}&session={session}"
    if json.ad == null: return null
    impression(json.ad)
    return json.ad

impression(ad):  GET json.track.impression
click(ad):       open(json.track.click)   // بيسجل النقرة ويحوّل
```
