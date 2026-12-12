// DMP Ads — Android (Kotlin)
// منصة «مصمم يبقى مبرمج»
//
// ضيف الملف في app/src/main/java/<package>/dmp/DmpAds.kt
// مفيش أي مكتبات خارجية: HttpURLConnection + JSONObject بس.
//
// الاستخدام:
//   DmpAds.init(applicationContext, "dmp_live_xxx", "https://your-domain.com")
//   DmpAds.load("banner") { ad -> if (ad != null) { title.text = ad.title } }

package com.example.dmp

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import java.util.concurrent.Executors

object DmpAds {

    data class Ad(
        val id: String,
        val placement: String,
        val format: String,
        val title: String,
        val body: String?,
        val imageUrl: String?,
        val clickUrl: String,
        val cta: String,
        val impressionUrl: String,
        val clickTrackUrl: String
    )

    private var apiKey: String = ""
    private var baseUrl: String = ""
    private var session: String = "a_" + UUID.randomUUID().toString().take(12)

    private val pool = Executors.newFixedThreadPool(2)
    private val main = Handler(Looper.getMainLooper())

    fun init(context: Context, key: String, base: String) {
        apiKey = key
        baseUrl = base.trimEnd('/')
        val prefs = context.getSharedPreferences("dmp_ads", Context.MODE_PRIVATE)
        session = prefs.getString("session", null) ?: session.also {
            prefs.edit().putString("session", it).apply()
        }
    }

    /** بيحمّل الإعلان النشط للموضع، وبيرجع null لو مفيش إعلان. */
    fun load(placement: String, callback: (Ad?) -> Unit) {
        if (apiKey.isEmpty()) {
            callback(null)
            return
        }
        pool.execute {
            val ad = try {
                val url = "$baseUrl/api/v1/ad?key=${enc(apiKey)}&placement=${enc(placement)}&session=$session"
                val json = JSONObject(get(url))
                if (!json.optBoolean("ok") || json.isNull("ad")) null
                else {
                    val a = json.getJSONObject("ad")
                    val track = json.optJSONObject("track")
                    val ad = Ad(
                        id = a.getString("id"),
                        placement = a.optString("placement", placement),
                        format = a.optString("format", "banner"),
                        title = a.optString("title", ""),
                        body = a.optString("body", "").ifEmpty { null },
                        imageUrl = a.optString("image_url", "").ifEmpty { null },
                        clickUrl = a.optString("click_url", ""),
                        cta = a.optString("cta", "اعرف أكتر"),
                        impressionUrl = track?.optString("impression", "") ?: "",
                        clickTrackUrl = track?.optString("click", "") ?: ""
                    )
                    impression(ad)
                    ad
                }
            } catch (e: Exception) {
                null
            }
            main.post { callback(ad) }
        }
    }

    /** تسجيل الظهور (مرة واحدة لكل إعلان في الجلسة عندنا هنا). */
    fun impression(ad: Ad) {
        if (ad.impressionUrl.isEmpty()) return
        pool.execute { runCatching { get(ad.impressionUrl) } }
    }

    /** بيسجل النقرة ويفتح لينك الإعلان في المتصفح. */
    fun click(context: Context, ad: Ad) {
        pool.execute { runCatching { get(ad.clickTrackUrl) } }
        runCatching {
            context.startActivity(
                Intent(Intent.ACTION_VIEW, Uri.parse(ad.clickUrl))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            )
        }
    }

    private fun enc(s: String) = Uri.encode(s)

    private fun get(url: String): String {
        val conn = URL(url).openConnection() as HttpURLConnection
        conn.connectTimeout = 8000
        conn.readTimeout = 8000
        conn.requestMethod = "GET"
        conn.setRequestProperty("User-Agent", "DMP-Android/1.0")
        return try {
            if (conn.responseCode in 200..299) conn.inputStream.bufferedReader().use { it.readText() }
            else ""
        } finally {
            conn.disconnect()
        }
    }
}
